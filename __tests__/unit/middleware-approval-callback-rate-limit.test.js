/**
 * Without TRUST_PROXY, production cannot tell callers apart and they all share
 * one rate limit bucket per path. On an approval callback that bucket would let
 * anyone lock every approver out, so it must not apply there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next-auth/jwt', () => ({ getToken: vi.fn(async () => null) }));
vi.mock('@neondatabase/serverless', () => ({ neon: vi.fn(() => vi.fn(async () => [])) }));

const load = async (env = {}) => {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('TRUST_PROXY', '');
  vi.stubEnv('VERCEL', '');
  vi.stubEnv('DASHCLAW_RATE_LIMIT_MAX', '5');
  vi.stubEnv('DATABASE_URL', 'postgres://fake');
  vi.stubEnv('DASHCLAW_API_KEY', 'oc_live_rate_limit_key');
  vi.stubEnv('NEXTAUTH_SECRET', 'rate-limit-test-secret-0123456789abcdef');
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return (await import('../../middleware.js')).middleware;
};
const req = (path, ip = '198.51.100.7') => {
  const url = `https://dash.example.com${path}`;
  return {
    url, method: 'POST', nextUrl: new URL(url), headers: new Headers({ 'x-forwarded-for': ip }),
    cookies: { get: () => undefined, getAll: () => [] },
  };
};
const flood = async (middleware, path, n = 12, ip) => {
  const out = [];
  for (let i = 0; i < n; i += 1) out.push((await middleware(req(path, ip))).status);
  return out;
};

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('rate limiting on approval callbacks', () => {
  it.each([
    '/api/approval-channels/slack', '/api/approval-channels/teams', '/api/approval-channels/sms',
    '/api/approval-channels/pagerduty', '/api/approval-channels/link',
    '/api/telegram/webhook', '/api/discord/interactions',
  ])('a flood by strangers does not lock approvers out of %s', async (path) => {
    expect(await flood(await load(), path)).not.toContain(429);
  });

  it('every other public path keeps the shared limit', async () => {
    expect(await flood(await load(), '/api/health')).toContain(429);
  });

  it.each(['slack', 'sms', 'pagerduty', 'teams'])('a flood through the addresses of the provider does not lock approvers out of %s', async (channel) => {
    const middleware = await load({ TRUST_PROXY: 'true' });
    expect(await flood(middleware, `/api/approval-channels/${channel}`, 12, '198.51.100.7')).not.toContain(429);
  });

  it('a link opener that can be told apart is still limited, and only that caller', async () => {
    const middleware = await load({ TRUST_PROXY: 'true' });
    expect(await flood(middleware, '/api/approval-channels/link', 12, '198.51.100.7')).toContain(429);
    expect((await middleware(req('/api/approval-channels/link', '203.0.113.9'))).status).toBe(200);
  });

  it('a path that merely looks similar is not exempt', async () => {
    expect(await flood(await load(), '/api/approval-channels/link/extra')).toContain(429);
  });
});
