/**
 * Binds an approval to the one call it was given for.
 *
 * The hook masks secrets before it sends a call, so `token=~; rm -rf $token` and
 * `token=.; rm -rf $token` arrive as the same act with the same act hash. The
 * hook therefore also sends `call_fingerprint`: an HMAC-SHA256 of the unmasked
 * call, keyed with the caller's API key.
 *
 * The value is caller supplied. It can only refuse a release. It never grants
 * one, and every other check on an approval still applies.
 *
 * Only a seal of it is stored: a second HMAC, with a key that stays on the
 * server. Whoever reads a stored decision and holds the API key can then not
 * test guesses of a masked secret against it. The seal lives in the decision's
 * context as `_call_seal`, and withoutCallSeal keeps it out of what is handed on.
 */
import { createHmac } from 'node:crypto';

const FINGERPRINT_RE = /^[0-9a-f]{64}$/;

/** The stored form of a fingerprint, or null when the caller sent none. */
export function sealFingerprint(orgId: string, fingerprint: unknown): string | null {
  if (typeof fingerprint !== 'string' || !FINGERPRINT_RE.test(fingerprint)) return null;
  // ENCRYPTION_KEY is required in production. Changing it makes open approvals
  // fail to match, which holds those calls again.
  return createHmac('sha256', process.env.ENCRYPTION_KEY || '')
    .update(`dashclaw:call-seal:v1:${orgId}:${fingerprint}`)
    .digest('hex');
}

/**
 * Replaces the fingerprint on a validated request with its seal, so the value
 * itself goes no further than the route. Returns the seal.
 */
export function takeCallSeal(data: Record<string, unknown>, orgId: string): string | null {
  const seal = sealFingerprint(orgId, data.call_fingerprint);
  delete data.call_fingerprint;
  delete data._call_seal;
  if (seal) data._call_seal = seal;
  return seal;
}

export function withoutCallSeal<T>(context: T): T {
  if (!context || typeof context !== 'object' || Array.isArray(context) || !('_call_seal' in context)) return context;
  const { _call_seal: _seal, ...rest } = context as Record<string, unknown>;
  return rest as T;
}

/**
 * The seal in a stored decision context: null when that call had no
 * fingerprint, undefined when the context cannot be read.
 */
export function storedCallSeal(context: unknown): string | null | undefined {
  let value = context;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const seal = (value as Record<string, unknown>)._call_seal;
  return typeof seal === 'string' && seal ? seal : null;
}

/** Whether an approval given for `approved` may release the call sealed as `sent`. */
export function sealAllows(approved: string | null | undefined, sent: string | null): boolean {
  // An approval from a hook that sends no fingerprint works as it always did.
  // One whose call cannot be read back proves nothing, so it releases nothing.
  if (approved === undefined) return false;
  return approved === null || approved === sent;
}
