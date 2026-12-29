import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateLimiter } from '../../app/lib/hosted/rate-limit';

describe('createRateLimiter', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => { vi.useRealTimers(); });

  it('allows max calls per window and then says how long to wait', () => {
    const limiter = createRateLimiter({ max: 2, windowMs: 1000 });
    expect(limiter.take('a')).toEqual({ ok: true, remaining: 1 });
    vi.setSystemTime(400);
    expect(limiter.take('a')).toEqual({ ok: true, remaining: 0 });
    expect(limiter.take('a')).toEqual({ ok: false, retryAfterMs: 600 });
    expect(limiter.take('b')).toEqual({ ok: true, remaining: 1 });
  });

  it('starts a fresh window once the old one has passed', () => {
    const limiter = createRateLimiter({ max: 1, windowMs: 1000 });
    limiter.take('a');
    vi.setSystemTime(500);
    limiter.take('b');
    vi.setSystemTime(1000);
    expect(limiter.take('a')).toEqual({ ok: true, remaining: 0 });
    // b is still inside its own window, behind a in the map now.
    expect(limiter.take('b').ok).toBe(false);
    vi.setSystemTime(1500);
    expect(limiter.take('b').ok).toBe(true);
  });

  it('forgets the oldest caller instead of growing past its cap', () => {
    const limiter = createRateLimiter({ max: 1, windowMs: 1000, maxEntries: 2 });
    limiter.take('a');
    limiter.take('b');
    limiter.take('c');
    expect(limiter.take('c').ok).toBe(false);
    expect(limiter.take('b').ok).toBe(false);
    // a was dropped to make room, so it is a new caller again.
    expect(limiter.take('a').ok).toBe(true);
  });
});
