import { describe, it, expect, vi, beforeEach } from 'vitest';

// The landing-page guard playground must work for a stranger: no API key, no
// session. Its route lives under /api/marketing, which middleware.js already
// lists in PUBLIC_ROUTES and which the demo-mode dispatch (the public site IS
// the demo deployment) forwards to the real handler. These tests pin both
// facts for the playground path, and pin that nothing next to it opened up.
vi.mock('next-auth/jwt', () => ({ getToken: vi.fn(async () => null) }));
const sqlMock = vi.fn(async () => []);
vi.mock('@neondatabase/serverless', () => ({ neon: vi.fn(() => sqlMock) }));

const { middleware } = await import('../../middleware.js');

const PLAYGROUND = '/api/marketing/guard-playground';

function req(pathname, { method = 'POST', headers = {}, body = { command: 'ls' } } = {}) {
  const url = `http://localhost:3000${pathname}`;
  return {
    url,
    method,
    nextUrl: new URL(url),
    headers: new Headers({ host: 'localhost:3000', ...headers }),
    cookies: { get: () => undefined },
    ip: '10.20.30.40',
    text: async () => JSON.stringify(body),
  };
}

// A pass-through to the real route handler is NextResponse.next(): status 200,
// the x-middleware-next marker, and no JSON body of the middleware's own.
function expectForwardedToHandler(res) {
  expect(res.status).toBe(200);
  expect(res.headers.get('x-middleware-next')).toBe('1');
  expect(res.headers.get('content-type') || '').not.toContain('application/json');
}

describe('guard playground route is public (real flow)', () => {
  beforeEach(() => {
    sqlMock.mockReset();
    sqlMock.mockResolvedValue([]);
    vi.stubEnv('DASHCLAW_MODE', '');
    vi.stubEnv('DATABASE_URL', 'postgres://fake');
    vi.stubEnv('DASHCLAW_API_KEY', 'oc_live_playground_access_key');
    vi.stubEnv('DASHCLAW_API_KEY_ORG', 'org_default');
  });

  it('a visitor with no API key reaches the handler', async () => {
    expectForwardedToHandler(await middleware(req(PLAYGROUND)));
  });

  it('a cross-origin caller with no API key reaches the handler too (it is a public read)', async () => {
    expectForwardedToHandler(
      await middleware(req(PLAYGROUND, { headers: { origin: 'https://other.example' } })),
    );
  });

  it('never touches the database on the way in', async () => {
    await middleware(req(PLAYGROUND));
    expect(sqlMock).not.toHaveBeenCalled();
  });

  it('a caller-supplied x-client-ip is replaced before the handler sees the request', async () => {
    const res = await middleware(req(PLAYGROUND, { headers: { 'x-client-ip': '6.6.6.6' } }));
    expect(res.headers.get('x-middleware-request-x-client-ip')).toBe('10.20.30.40');
  });

  it('the real guard route next to it still requires a key', async () => {
    const res = await middleware(req('/api/guard', { headers: { origin: 'https://other.example' } }));
    expect(res.status).toBe(401);
  });

  it('a sibling that only shares the prefix is not public', async () => {
    const res = await middleware(
      req('/api/marketing-guard-playground', { headers: { origin: 'https://other.example' } }),
    );
    expect(res.status).toBe(401);
  });
});

describe('guard playground route is live on the public demo site (demo flow)', () => {
  beforeEach(() => {
    sqlMock.mockReset();
    sqlMock.mockResolvedValue([]);
    vi.stubEnv('DATABASE_URL', 'postgres://fake');
    vi.stubEnv('NEXTAUTH_SECRET', 'test-secret-1234567890');
    vi.stubEnv('DASHCLAW_MODE', 'demo');
  });

  it('is forwarded to the real handler, not answered with fixtures or the demo write block', async () => {
    expectForwardedToHandler(await middleware(req(PLAYGROUND)));
  });

  it('other writes on the demo site stay blocked', async () => {
    const res = await middleware(req('/api/policies', { body: { name: 'x' } }));
    expect(res.status).toBe(403);
  });
});
