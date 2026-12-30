/**
 * Approval channel core: what the middleware lets through without a session
 * or an API key. The five callback paths authenticate themselves in the route;
 * everything else under /api/approval-channels stays default deny, and the
 * /approve page renders for a signed out visitor only in link mode.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next-auth/jwt', () => ({ getToken: vi.fn(async () => null) }));
const sqlMock = vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
vi.mock('@neondatabase/serverless', () => ({ neon: vi.fn(() => sqlMock) }));

interface MiddlewareResponse {
  status: number;
  headers: Headers;
}
type Middleware = (request: unknown) => Promise<MiddlewareResponse>;

// middleware.js is plain JavaScript: give its two exports a shape here.
const mod = (await import('../../middleware.js')) as unknown as {
  middleware: Middleware;
  config: { matcher: string[] };
};
const { middleware, config } = mod;

let ipCounter = 0;

/** A request the way the edge runtime hands it over. Each one gets its own client IP so rate limits never interfere. */
function req(pathAndQuery: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  const url = `http://localhost:3000${pathAndQuery}`;
  ipCounter += 1;
  return {
    url,
    method: init.method ?? 'GET',
    nextUrl: new URL(url),
    headers: new Headers({ 'x-forwarded-for': `203.0.113.${(ipCounter % 250) + 1}`, ...(init.headers ?? {}) }),
    cookies: { get: () => undefined, getAll: () => [] },
    ip: `203.0.113.${(ipCounter % 250) + 1}`,
  };
}

const CROSS_ORIGIN = { origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' };

beforeEach(() => {
  sqlMock.mockReset();
  sqlMock.mockResolvedValue([]);
  vi.stubEnv('DATABASE_URL', 'postgres://fake');
  vi.stubEnv('DASHCLAW_API_KEY', 'oc_live_core_channels_key');
  vi.stubEnv('DASHCLAW_API_KEY_ORG', 'org_default');
  vi.stubEnv('NEXTAUTH_SECRET', 'core-middleware-test-secret-0123456789');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('middleware: approval channel callback paths', () => {
  it.each(['slack', 'teams', 'sms', 'pagerduty', 'link'])(
    'POST /api/approval-channels/%s reaches the route with no API key and no session',
    async (channel) => {
      const res = await middleware(req(`/api/approval-channels/${channel}`, { method: 'POST', headers: CROSS_ORIGIN }));
      expect(res.status).toBe(200);
    },
  );

  it.each(['slack', 'sms', 'pagerduty', 'teams'])(
    'the %s callback stays public with the org selector on the URL',
    async (channel) => {
      const res = await middleware(req(`/api/approval-channels/${channel}?org=org_acme`, { method: 'POST', headers: CROSS_ORIGIN }));
      expect(res.status).toBe(200);
    },
  );

  it('the bare /api/approval-channels path is NOT public', async () => {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const res = await middleware(req('/api/approval-channels', { method, headers: CROSS_ORIGIN }));
      expect(res.status).toBe(401);
    }
    const slash = await middleware(req('/api/approval-channels/', { method: 'POST', headers: CROSS_ORIGIN }));
    expect(slash.status).toBe(401);
  });

  it.each([
    'email', 'push', 'telegram', 'discord', 'status', 'config', 'test', 'tokens',
    'linkx', 'links', 'slack2', 'slack-admin', 'smsx', 'teams_v2', 'pagerdutyx', 'Slack', 'LINK', 'SMS',
    'slack%2Fadmin', '.', '..%2Fapproval-channels',
  ])('a sibling path /api/approval-channels/%s is NOT public', async (segment) => {
    const res = await middleware(req(`/api/approval-channels/${segment}`, { method: 'POST', headers: CROSS_ORIGIN }));
    expect(res.status).toBe(401);
  });

  it('a look alike of the prefix is NOT public', async () => {
    for (const path of ['/api/approval-channelsx/slack', '/api/approval-channel/slack', '/api/approval-channels-admin', '/api/approval_channels/slack']) {
      const res = await middleware(req(path, { method: 'POST', headers: CROSS_ORIGIN }));
      expect(res.status).toBe(401);
    }
  });

  it('a callback path does not make the rest of the approvals API public', async () => {
    for (const path of ['/api/approvals', '/api/approvals/act_1', '/api/actions', '/api/settings']) {
      const res = await middleware(req(path, { method: 'POST', headers: CROSS_ORIGIN }));
      expect(res.status).toBe(401);
    }
  });

  it('a public callback never carries a caller supplied identity into the route', async () => {
    // The route trusts nothing from the caller, but the middleware must not
    // let a forged org or user header ride along either.
    const res = await middleware(req('/api/approval-channels/slack', {
      method: 'POST',
      headers: { ...CROSS_ORIGIN, 'x-org-id': 'org_victim', 'x-user-id': 'operator', 'x-org-role': 'admin' },
    }));
    expect(res.status).toBe(200);
    // NextResponse.next({ request: { headers } }) lists the headers the route will see.
    const forwarded = res.headers.get('x-middleware-override-headers');
    expect(forwarded).not.toBeNull();
    const names = String(forwarded).split(',');
    for (const name of ['x-org-id', 'x-user-id', 'x-org-role']) {
      expect(names).not.toContain(name);
      expect(res.headers.get(`x-middleware-request-${name}`)).toBeNull();
    }
  });
});

describe('middleware: the /approve page in link mode', () => {
  it('is covered by the matcher, so the session gate runs', () => {
    expect(config.matcher).toContain('/approve');
    expect(config.matcher).toContain('/approve/:path*');
    expect(config.matcher).toContain('/api/:path*');
  });

  it('renders without a session when ?link is present', async () => {
    const res = await middleware(req('/approve?link=dcl1.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA'));
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('redirects to /login without a session when ?link is absent', async () => {
    const res = await middleware(req('/approve'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it.each([
    '/approve?Link=x',
    '/approve?token=x',
    '/approve?linkx=x',
    '/approve?xlink=x',
    '/approve?next=%3Flink%3Dx',
    '/approve#link=x',
  ])('redirects to /login for %s (not the link parameter)', async (path) => {
    const res = await middleware(req(path));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it.each([
    '/approve/anything?link=x',
    '/approve/act_1?link=x',
    '/approvals?link=x',
    '/approvals/act_1?link=x',
    '/decisions?link=x',
    '/integrations?link=x',
    '/policies?link=x',
    '/api-keys?link=x',
    '/webhooks?link=x',
  ])('?link opens no other page: %s still needs a session', async (path) => {
    const res = await middleware(req(path));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it('?link on an API path grants nothing', async () => {
    for (const path of ['/api/approvals?link=x', '/api/approval-channels?link=x', '/api/actions?link=x']) {
      const res = await middleware(req(path, { headers: CROSS_ORIGIN }));
      expect(res.status).toBe(401);
    }
  });
});
