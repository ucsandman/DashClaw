import { describe, it, expect, vi, beforeEach } from 'vitest';

// The one middleware change for the trial exit question: POST /api/hosted/exit
// joins the hosted public allowlist, by exact method and exact path. Anything
// near it (another method, a subpath, a sibling) stays default deny. Harness
// mirrors middleware-auth.test.js.
const sqlMock = vi.fn();
vi.mock('@neondatabase/serverless', () => ({ neon: vi.fn(() => sqlMock) }));

const { middleware } = await import('../../middleware.js');

function req(pathname, { method = 'GET', headers = {} } = {}) {
  const url = `http://localhost:3000${pathname}`;
  return {
    url,
    method,
    nextUrl: new URL(url),
    headers: new Headers(headers),
    cookies: { get: () => undefined },
    ip: '127.0.0.1',
  };
}

const CROSS_ORIGIN = { origin: 'https://other.example' };

describe('middleware: POST /api/hosted/exit is public by exact method and path', () => {
  beforeEach(() => {
    sqlMock.mockReset();
    sqlMock.mockResolvedValue([]);
    vi.stubEnv('DATABASE_URL', 'postgres://fake');
    vi.stubEnv('DASHCLAW_API_KEY', 'oc_live_master_cov_key');
    vi.stubEnv('DASHCLAW_API_KEY_ORG', 'org_default');
  });

  it('POST /api/hosted/exit needs no key (the leaving visitor is anonymous)', async () => {
    const res = await middleware(req('/api/hosted/exit', { method: 'POST', headers: CROSS_ORIGIN }));
    expect(res.status).toBe(200);
  });

  it('method gate holds: GET, PUT, PATCH and DELETE on the same path are 401 without a key', async () => {
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const res = await middleware(req('/api/hosted/exit', { method, headers: CROSS_ORIGIN }));
      expect(res.status, method).toBe(401);
    }
  });

  it('path gate holds: subpaths and siblings are 401 without a key', async () => {
    for (const pathname of ['/api/hosted/exit/comments', '/api/hosted/exit/', '/api/hosted/exits', '/api/hosted/exit-answers']) {
      const res = await middleware(req(pathname, { method: 'POST', headers: CROSS_ORIGIN }));
      expect(res.status, pathname).toBe(401);
    }
  });

  it('forwards with principal headers stripped and its own x-client-ip, never the caller-supplied one', async () => {
    const res = await middleware(req('/api/hosted/exit', {
      method: 'POST',
      headers: { ...CROSS_ORIGIN, 'x-client-ip': '203.0.113.99', 'x-org-id': 'org_default', 'x-org-role': 'admin' },
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-request-x-client-ip')).toBe('127.0.0.1');
    expect(res.headers.get('x-middleware-request-x-org-id')).toBeNull();
    expect(res.headers.get('x-middleware-request-x-org-role')).toBeNull();
  });
});
