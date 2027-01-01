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
