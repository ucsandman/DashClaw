import { createHmac } from 'node:crypto';

interface RateLimiterOptions {
  max: number;
  windowMs: number;
  /** Oldest callers are forgotten past this many. Default 50,000. */
  maxEntries?: number;
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

type TakeResult =
  | { ok: true; remaining: number }
  | { ok: false; retryAfterMs: number };

export interface RateLimiter {
  take(ip: string | null | undefined): TakeResult;
}

// The most callers remembered at once, the same cap the middleware's own
// limiter uses. A caller that rotates its address can otherwise grow the map
// for a whole window.
const DEFAULT_MAX_ENTRIES = 50_000;

export function createRateLimiter({ max, windowMs, maxEntries = DEFAULT_MAX_ENTRIES }: RateLimiterOptions): RateLimiter {
  // Insertion order is expiry order: every entry lives one fixed window and is
  // only ever inserted fresh, so expired entries are always at the front.
  const hits = new Map<string, RateLimitEntry>();

  function prune(now: number): void {
    for (const [key, entry] of hits) {
      if (entry.resetAt > now) return;
      hits.delete(key);
    }
  }

  function makeRoom(): void {
    for (const key of hits.keys()) {
      if (hits.size < maxEntries) return;
      hits.delete(key);
    }
  }

  return {
    take(ip) {
      if (!ip) return { ok: true, remaining: max };
      const now = Date.now();
      prune(now);
      const known = hits.get(ip);
      const entry = known ?? { count: 0, resetAt: now + windowMs };
      if (entry.count >= max) {
        return { ok: false, retryAfterMs: Math.max(0, entry.resetAt - now) };
      }
      entry.count += 1;
      if (!known) {
        makeRoom();
        hits.set(ip, entry);
      }
      return { ok: true, remaining: max - entry.count };
    },
  };
}

export interface SharedRateLimiter {
  take(ip: string | null | undefined): Promise<TakeResult>;
}

// One atomic round trip: count, start the window on the first hit, and say how
// long is left. Same fixed window as the in-memory limiter above.
const SHARED_TAKE_SCRIPT =
  "local n = redis.call('INCR', KEYS[1]) if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end return {n, redis.call('PTTL', KEYS[1])}";
const SHARED_TIMEOUT_MS = 500;

/**
 * The limiter above, kept in the shared store the middleware limiter already
 * uses (UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN). Falls back to
 * memory when the store is not set or does not answer in time, so a store
 * outage never blocks a visitor.
 *
 * The stored key is an HMAC of the address, never the address.
 */
export function createSharedRateLimiter(
  { name, ...options }: RateLimiterOptions & { name: string },
): SharedRateLimiter {
  const local = createRateLimiter(options);

  async function takeShared(ip: string): Promise<TakeResult | null> {
    const baseUrl = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
    const token = process.env.UPSTASH_REDIS_REST_TOKEN || '';
    const secret = process.env.NEXTAUTH_SECRET || '';
    if (!baseUrl || !token || !secret) return null;
    const id = createHmac('sha256', secret).update(`${name}:${ip}`).digest('hex').slice(0, 32);
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['EVAL', SHARED_TAKE_SCRIPT, 1, `dashclaw:${name}:${id}`, String(options.windowMs)]),
      signal: AbortSignal.timeout(SHARED_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`upstash ${res.status}`);
    const { result } = (await res.json()) as { result?: unknown };
    const [count, ttl] = Array.isArray(result) ? result.map(Number) : [];
    if (count === undefined || !Number.isFinite(count)) return null;
    if (count <= options.max) return { ok: true, remaining: options.max - count };
    return { ok: false, retryAfterMs: Math.max(0, ttl ?? options.windowMs) };
  }

  return {
    async take(ip) {
      if (ip) {
        try {
          const shared = await takeShared(ip);
          if (shared) return shared;
        } catch {
          console.warn(`[HOSTED] shared ${name} limit unavailable, counting on this server only.`);
        }
      }
      return local.take(ip);
    },
  };
}
