/**
 * POST /api/hosted/exit
 *
 * The hosted trial's one exit question, "What stopped you?". A visitor whose
 * trial ended, or who chose to leave it, may send one reason code and an
 * optional short comment. Anonymous by construction: no account, no email, no
 * cookie read, and nothing that identifies the sender is stored.
 *
 * Reachability: public. middleware.js isHostedPublicRequest allows POST on
 * this exact path, because the sender is anonymous once the trial cookie has
 * expired. The route protects itself:
 * - 404 unless DASHCLAW_HOSTED (same gate as /api/hosted/funnel).
 * - 403 when the browser says the request is cross site (Sec-Fetch-Site).
 *   The form only ever posts from this origin. An absent header is allowed,
 *   so non browser clients and older browsers are not locked out.
 * - 415 unless the content type is application/json. A cross site HTML form
 *   cannot send that type without a CORS preflight.
 * - The body is capped twice: a declared content-length over the cap is
 *   refused before anything is read, and the stream is read with a byte cap,
 *   so a chunked body with no declared length is never buffered whole.
 * - `reason` must be in the allowlist. Anything else is a generic 400.
 * - `comment` is optional, sanitized and capped in the repository.
 * - A per IP daily limit. The IP keys the in memory limiter and is never
 *   stored or logged. The repository adds an instance wide daily ceiling.
 * - The accepted response is always the same `{ ok: true }` with 202,
 *   whether the answer was stored, rate limited, dropped by the ceiling, or
 *   the write failed, so the route says nothing about server state. A drop by
 *   the ceiling is logged with the reason code only, so the operator can see
 *   that the counts are incomplete.
 *
 * The comment is untrusted text from a stranger. See the header of
 * app/lib/repositories/trial-exit.repository.js for the handling rules.
 */
export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse } from 'next/server';
import { isHostedMode } from '../../../lib/hosted/flag';
import { createRateLimiter } from '../../../lib/hosted/rate-limit';
import { getSql } from '../../../lib/db';
import { isTrialExitReason, recordTrialExit } from '../../../lib/repositories/trial-exit.repository.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ANSWERS_PER_IP_PER_DAY = 5;
// 500 characters of comment is at most 2000 bytes of UTF-8, and JSON escaping
// can multiply that. Anything past this is not from the form.
const MAX_BODY_BYTES = 8192;

let limiter = createRateLimiter({ max: MAX_ANSWERS_PER_IP_PER_DAY, windowMs: DAY_MS });

export function _resetLimiterForTests() {
  limiter = createRateLimiter({ max: MAX_ANSWERS_PER_IP_PER_DAY, windowMs: DAY_MS });
}

const accepted = () => NextResponse.json({ ok: true }, { status: 202 });
const invalid = () => NextResponse.json({ error: 'invalid_request' }, { status: 400 });
const crossSite = () => NextResponse.json({ error: 'cross_site_request' }, { status: 403 });
const tooLarge = () => NextResponse.json({ error: 'payload_too_large' }, { status: 413 });
const notJson = () => NextResponse.json({ error: 'unsupported_media_type' }, { status: 415 });

// Sec-Fetch-Site is set by the browser and cannot be changed by page script.
// Only an explicit cross-site value is refused: same-origin, same-site, none
// (a user typed navigation) and an absent header all pass.
function isCrossSite(request: Request): boolean {
  return (request.headers.get('sec-fetch-site') || '').trim().toLowerCase() === 'cross-site';
}

// application/json, with or without parameters such as a charset.
function isJsonContentType(request: Request): boolean {
  const mediaType = (request.headers.get('content-type') || '').split(';')[0] ?? '';
  return mediaType.trim().toLowerCase() === 'application/json';
}

type CappedBody = { ok: true; text: string } | { ok: false; reason: 'too_large' | 'unreadable' };

/**
 * Read the request body as UTF-8 text without ever holding more than
 * `maxBytes` of it. Two checks, because either alone can be skipped by the
 * sender: a declared content-length over the cap is refused before reading,
 * and the stream itself is counted and cancelled the moment it passes the
 * cap, which covers a chunked body and a content-length that lies.
 */
async function readBodyCapped(request: Request, maxBytes: number): Promise<CappedBody> {
  const declared = request.headers.get('content-length');
  if (declared !== null && declared.trim() !== '') {
    const length = Number(declared);
    if (!Number.isFinite(length) || length < 0) return { ok: false, reason: 'unreadable' };
    if (length > maxBytes) return { ok: false, reason: 'too_large' };
  }
  if (!request.body) return { ok: true, text: '' };

  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  let overflowed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        overflowed = true;
        break;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } catch {
    // best-effort: a body that cannot be read is a bad request, nothing more
    return { ok: false, reason: 'unreadable' };
  }
  if (overflowed) {
    try {
      // Tell the sender to stop. The rest of the body is never pulled.
      await reader.cancel();
    } catch {
      // best-effort: the stream is being abandoned either way
    }
    return { ok: false, reason: 'too_large' };
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)) };
  } catch {
    // best-effort: bytes that are not UTF-8 are a bad request, nothing more
    return { ok: false, reason: 'unreadable' };
  }
}

// middleware.js strips any inbound x-client-ip and sets its own on public
// forwards. The sentinel matters: the limiter passes falsy keys through, so
// callers with no resolvable IP share one bucket instead of going unlimited.
function limiterKey(request: Request): string {
  return request.headers.get('x-client-ip') || 'unknown';
}

export async function POST(request: Request) {
  if (!isHostedMode()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (isCrossSite(request)) return crossSite();
  if (!isJsonContentType(request)) return notJson();

  const raw = await readBodyCapped(request, MAX_BODY_BYTES);
  if (!raw.ok) return raw.reason === 'too_large' ? tooLarge() : invalid();

  let body: unknown;
  try {
    body = JSON.parse(raw.text);
  } catch {
    return invalid();
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid();

  const { reason, comment } = body as { reason?: unknown; comment?: unknown };
  if (!isTrialExitReason(reason)) return invalid();
  if (comment !== undefined && comment !== null && typeof comment !== 'string') return invalid();

  if (!limiter.take(limiterKey(request)).ok) return accepted();

  try {
    const { stored } = await recordTrialExit(getSql(), { reason, comment: typeof comment === 'string' ? comment : null });
    if (!stored) {
      // The instance wide daily ceiling dropped this answer. The reason code
      // only (it is from the allowlist). Never the comment, never the caller.
      console.warn(`[HOSTED] trial exit answer dropped, daily ceiling reached: reason=${reason}`);
    }
  } catch (err) {
    // The error message only. Never the comment, never the caller.
    console.error('[HOSTED] trial exit answer was not stored:', (err as Error)?.message);
  }
  return accepted();
}
