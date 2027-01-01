import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { hostedConfig, trialSignupsPaused } from '../../../app/lib/hosted/flag';
import { createSharedRateLimiter } from '../../../app/lib/hosted/rate-limit';

const DAY = 86_400_000;

vi.mock('../../../app/lib/setup/catastrophe-pack.mjs', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  seedCatastrophePack: vi.fn(async () => ({ imported: 0, skipped: 0 })),
}));

const { POST, _resetLimiterForTests } = await import('../../../app/api/hosted/workspaces/route');

/** Counts per key like the real store, shared by everything in one test. */
function fakeStore() {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  const handler = async (_url: unknown, init?: RequestInit) => {
    const [, , , key, windowMs] = JSON.parse(String(init?.body));
    keys.push(key);
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return new Response(JSON.stringify({ result: [n, Number(windowMs)] }));
  };
  return { handler, keys };
}

describe('trial signup limits', () => {
  const original = { ...process.env };
  const fetchMock = vi.fn();

  beforeEach(() => {
    process.env = { ...original, DASHCLAW_HOSTED: 'true', NEXTAUTH_SECRET: 'x'.repeat(32), TRUST_PROXY: 'true' };
    for (const k of Object.keys(process.env)) if (/^(HOSTED_|UPSTASH_|TURNSTILE_)/.test(k)) delete process.env[k];
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    _resetLimiterForTests();
  });
  afterEach(() => {
    process.env = { ...original };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (globalThis as { __dashclaw_sql?: unknown }).__dashclaw_sql;
  });

  const withStore = () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://store.example/';
    process.env.UPSTASH_REDIS_REST_TOKEN = 't';
  };
  const useDb = ({ active = 0, lastHour = 0 } = {}) => {
    const sql = vi.fn(async (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      if (text.includes("INTERVAL '1 hour'")) return [{ count: lastHour }];
      if (text.includes('COUNT(*)')) return [{ count: active }];
      return [];
    });
    (globalThis as { __dashclaw_sql?: unknown }).__dashclaw_sql = sql;
    return sql;
  };
  const mint = (ip = '203.0.113.7') => POST(new Request('http://localhost/api/hosted/workspaces', {
    method: 'POST', headers: { 'x-forwarded-for': ip }, body: '{}',
  }));

  it('reads 0 active trials as paused, and falls back only on a missing or unreadable value', () => {
    process.env.HOSTED_MAX_ACTIVE_TRIALS = '0';
    expect(trialSignupsPaused()).toBe(true);
    for (const bad of ['', 'many', '-1']) {
      process.env.HOSTED_MAX_ACTIVE_TRIALS = bad;
      expect(hostedConfig().maxActiveTrials).toBe(500);
    }
  });

  it('paused: refuses before the human check and before the database', async () => {
    process.env.HOSTED_MAX_ACTIVE_TRIALS = '0';
    process.env.TURNSTILE_SECRET_KEY = 's';
    const sql = useDb();
    const res = await mint();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ paused: true });
    expect(sql).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('holds new trials at the hourly limit, and does not ask for the count when there is none', async () => {
    useDb({ lastHour: 99 });
    expect((await mint()).status).toBe(200);
    process.env.HOSTED_MAX_TRIALS_PER_HOUR = '100';
    expect((await mint()).status).toBe(200);
    useDb({ lastHour: 100 });
    const res = await mint();
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('900');
    expect(await res.json()).toMatchObject({ busy: true });
  });

  it('a visitor turned away because places are full uses up nothing for their address', async () => {
    process.env.HOSTED_PROVISION_MAX_PER_IP_PER_DAY = '1';
    useDb({ active: 500 });
    for (let i = 0; i < 3; i += 1) expect((await mint()).status).toBe(503);
    useDb({ active: 0 });
    expect((await mint()).status).toBe(200);
    expect((await mint()).status).toBe(429);
  });

  it('keeps the address limit in the shared store, and never stores the address', async () => {
    withStore();
    const store = fakeStore();
    fetchMock.mockImplementation(store.handler);
    const a = createSharedRateLimiter({ name: 'trial-mint', max: 3, windowMs: DAY });
    const b = createSharedRateLimiter({ name: 'trial-mint', max: 3, windowMs: DAY });
    expect((await a.take('203.0.113.7')).ok).toBe(true);
    expect((await b.take('203.0.113.7')).ok).toBe(true);
    expect(await a.take('203.0.113.7')).toEqual({ ok: true, remaining: 0 });
    expect(await b.take('203.0.113.7')).toEqual({ ok: false, retryAfterMs: DAY });
    expect((await b.take('203.0.113.8')).ok).toBe(true);
    expect(store.keys.join(' ')).not.toContain('203.0.113');
  });

  it.each([
    ['fails', async () => new Response('no', { status: 500 })],
    ['cannot be reached', async () => { throw new TypeError('fetch failed'); }],
    ['answers nonsense', async () => new Response('{"result":"OK"}')],
  ])('counts on this server when the store %s', async (_name, answer) => {
    withStore();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockImplementation(answer);
    const limiter = createSharedRateLimiter({ name: 'trial-mint', max: 1, windowMs: DAY });
    expect((await limiter.take('203.0.113.7')).ok).toBe(true);
    expect((await limiter.take('203.0.113.7')).ok).toBe(false);
  });

  it('gives the human check a time limit', async () => {
    process.env.TURNSTILE_SECRET_KEY = 's';
    useDb();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    fetchMock.mockImplementation(async (_u: unknown, init?: RequestInit) => { init?.signal?.throwIfAborted(); });
    const res = await POST(new Request('http://localhost/api/hosted/workspaces', {
      method: 'POST', body: JSON.stringify({ turnstile_token: 't' }),
    }));
    expect(timeout).toHaveBeenCalledWith(5000);
    expect(res.status).toBe(400);
  });
});
