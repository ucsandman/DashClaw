/**
 * Per-visitor limit for the public guard playground.
 *
 * Reuses the per-IP limiter the other anonymous route already uses
 * (app/lib/hosted/rate-limit.ts, behind POST /api/hosted/workspaces) and the
 * middleware's own client-IP resolution, so the trust-proxy rule lives in one
 * place. The middleware's per-IP limiter still runs in front of this route;
 * this is the tighter, playground-specific budget.
 */

import { createRateLimiter } from '../hosted/rate-limit';
import { getClientIp } from '../../../middleware.shared.js';
import { PLAYGROUND_RATE_LIMIT_MAX, PLAYGROUND_RATE_LIMIT_WINDOW_MS } from './shared';

const newLimiter = () =>
  createRateLimiter({ max: PLAYGROUND_RATE_LIMIT_MAX, windowMs: PLAYGROUND_RATE_LIMIT_WINDOW_MS });

let limiter = newLimiter();

/**
 * The caller's address as the middleware resolves it. Deliberately NOT the
 * x-client-ip request header: the demo-mode dispatch forwards
 * /api/marketing/* with the caller's own headers, so that header is
 * attacker-controlled exactly on the public site. getClientIp reads proxy
 * headers only when the deployment trusts its proxy, and otherwise returns the
 * shared 'unknown' key: one bucket for everyone, which limits abuse instead
 * of waving it through.
 */
export function playgroundClientKey(request: Request): string {
  return getClientIp(request) || 'unknown';
}

/** Count one playground call against `key`. */
export function takePlaygroundSlot(key: string) {
  return limiter.take(key);
}

/** Test helper: forget every counter. */
export function __resetPlaygroundRateLimit(): void {
  limiter = newLimiter();
}
