/**
 * Replay guard for inbound channel callbacks.
 *
 * A provider signature proves who sent a request, not that it is being sent
 * for the first time. Twilio and PagerDuty signatures carry no timestamp at
 * all, so a captured callback would verify forever. Every verified callback
 * therefore names a nonce covered by the provider's signature, and the first
 * delivery of that nonce wins. Stored in Postgres (the existing replay log),
 * so it holds across serverless instances and restarts.
 */
import crypto from 'node:crypto';
import { checkAndRecord } from '../repositories/jti-replay.repository';
import type { SqlTag } from '../types/db';

const MAX_TTL_SECONDS = 10 * 365 * 86_400;

export type NonceClaim = 'unique' | 'replayed' | 'unavailable';

export async function claimCallbackNonce(
  sql: SqlTag,
  input: { orgId: string; channel: string; nonce: string; ttlSeconds: number },
): Promise<NonceClaim> {
  if (!input.nonce) return 'unavailable';
  // Hash so an attacker-sized value can never bloat the store, and so nothing
  // sensitive (a signature, a phone number) is kept in the clear.
  const jti = crypto.createHash('sha256').update(input.nonce).digest('hex');
  // No upper cap: a scheme without a timestamp (Twilio) needs its nonces
  // remembered for as long as a captured request could still verify.
  const ttl = Math.min(Math.max(Math.round(input.ttlSeconds) || 0, 60), MAX_TTL_SECONDS);
  try {
    return await checkAndRecord(sql, {
      jti,
      issuer: `approval-channel:${input.channel}:${input.orgId}`,
      expiresAt: Math.floor(Date.now() / 1000) + ttl,
    });
  } catch {
    return 'unavailable';
  }
}
