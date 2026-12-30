/**
 * POST /api/hosted/exit: the anonymous trial exit answer.
 * 404 unless hosted, 403 on a cross site browser request, 415 unless JSON,
 * a body capped before and while it is read, allowlisted reason, optional
 * comment handed to the repository, per IP daily limit, one generic accepted
 * response, and no IP or user agent ever reaching storage.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockIsHostedMode, mockRecord, sqlSentinel } = vi.hoisted(() => ({
  mockIsHostedMode: vi.fn(),
  mockRecord: vi.fn(),
  sqlSentinel: { sql: true },
}));
vi.mock('@/lib/hosted/flag', () => ({ isHostedMode: mockIsHostedMode }));
vi.mock('@/lib/db', () => ({ getSql: () => sqlSentinel }));
vi.mock('@/lib/repositories/trial-exit.repository.js', async () => {
  const real = await vi.importActual<typeof import('../../app/lib/repositories/trial-exit.repository.js')>(
    '../../app/lib/repositories/trial-exit.repository.js',
  );
  return { ...real, recordTrialExit: mockRecord };
});

import { POST, _resetLimiterForTests } from '../../app/api/hosted/exit/route';
import * as route from '../../app/api/hosted/exit/route';

function exitRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost:3000/api/hosted/exit', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-ip': '198.51.100.7', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

// A body with no declared length, delivered in chunks, like a chunked upload.
// `pulled` counts how many chunks the route actually took from the stream.
function chunkedRequest(chunks: string[], headers: Record<string, string> = {}) {
  const state = { pulled: 0, cancelled: false };
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[state.pulled];
      if (next === undefined) {
        controller.close();
        return;
      }
      state.pulled += 1;
      controller.enqueue(encoder.encode(next));
    },
    cancel() {
      state.cancelled = true;
    },
  }, { highWaterMark: 0 });
  const request = new Request('http://localhost:3000/api/hosted/exit', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-ip': '198.51.100.7', ...headers },
    body: stream,
    duplex: 'half',
  } as RequestInit);
  return { request, state };
}

let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  _resetLimiterForTests();
  mockIsHostedMode.mockReturnValue(true);
  mockRecord.mockResolvedValue({ stored: true });
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  errorSpy.mockRestore();
  warnSpy.mockRestore();
});

describe('POST /api/hosted/exit', () => {
  it('404s when hosted mode is off, before reading the body or the database', async () => {
    mockIsHostedMode.mockReturnValue(false);
    const res = await POST(exitRequest({ reason: 'other' }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('stores an allowlisted reason and answers with the generic accepted body', async () => {
    const res = await POST(exitRequest({ reason: 'setup_too_hard', comment: 'the hook install lost me' }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledWith(sqlSentinel, {
      reason: 'setup_too_hard',
      comment: 'the hook install lost me',
    });
  });

  it('accepts every allowlisted reason with no comment', async () => {
    for (const reason of ['just_looking', 'setup_too_hard', 'did_not_catch', 'too_noisy', 'self_hosting']) {
      const res = await POST(exitRequest({ reason }));
      expect(res.status).toBe(202);
      expect(mockRecord).toHaveBeenLastCalledWith(sqlSentinel, { reason, comment: null });
    }
  });

  it('rejects a reason outside the allowlist with a generic 400 that echoes nothing', async () => {
    for (const reason of ['because', 'OTHER', '', 7, null, undefined, { code: 'other' }, ['other']]) {
      const res = await POST(exitRequest({ reason, comment: 'x' }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_request' });
    }
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('rejects malformed bodies: not JSON, not an object, a comment that is not text, an empty body', async () => {
    const bodies: unknown[] = [
      'not json',
      '"other"',
      '[]',
      'null',
      '',
      { reason: 'other', comment: { text: 'x' } },
      { reason: 'other', comment: 42 },
    ];
    for (const body of bodies) {
      const res = await POST(exitRequest(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_request' });
    }
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('rejects a body that is not valid UTF-8', async () => {
    const res = await POST(new Request('http://localhost:3000/api/hosted/exit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]),
    }));
    expect(res.status).toBe(400);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  describe('content type', () => {
    it('415s anything that is not application/json, before reading the body', async () => {
      for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx', 'text/json', '']) {
        const { request, state } = chunkedRequest([JSON.stringify({ reason: 'other' })], { 'content-type': contentType });
        const res = await POST(request);
        expect(res.status, contentType).toBe(415);
        expect(await res.json()).toEqual({ error: 'unsupported_media_type' });
        expect(state.pulled, contentType).toBe(0);
      }
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it('415s a request with no content type at all', async () => {
      const request = new Request('http://localhost:3000/api/hosted/exit', { method: 'POST' });
      expect(request.headers.get('content-type')).toBeNull();
      expect((await POST(request)).status).toBe(415);
    });

    it('accepts application/json with parameters and in any letter case', async () => {
      for (const contentType of ['application/json; charset=utf-8', 'application/json;charset=UTF-8', 'Application/JSON', ' application/json ; charset=utf-8']) {
        const res = await POST(exitRequest({ reason: 'other' }, { 'content-type': contentType }));
        expect(res.status, contentType).toBe(202);
      }
    });
  });

  describe('cross site requests', () => {
    it('403s a request the browser marks cross-site, before reading the body', async () => {
      for (const value of ['cross-site', 'Cross-Site', ' cross-site ']) {
        const { request, state } = chunkedRequest([JSON.stringify({ reason: 'other' })], { 'sec-fetch-site': value });
        const res = await POST(request);
        expect(res.status, value).toBe(403);
        expect(await res.json()).toEqual({ error: 'cross_site_request' });
        expect(state.pulled, value).toBe(0);
      }
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it('lets same-origin, same-site, none and an absent header through', async () => {
      for (const value of ['same-origin', 'same-site', 'none']) {
        const res = await POST(exitRequest({ reason: 'other' }, { 'sec-fetch-site': value }));
        expect(res.status, value).toBe(202);
      }
      const bare = exitRequest({ reason: 'other' });
      expect(bare.headers.get('sec-fetch-site')).toBeNull();
      expect((await POST(bare)).status).toBe(202);
    });

    it('a refused cross site request does not spend the daily allowance', async () => {
      for (let i = 0; i < 8; i += 1) {
        expect((await POST(exitRequest({ reason: 'other' }, { 'sec-fetch-site': 'cross-site' }))).status).toBe(403);
      }
      expect((await POST(exitRequest({ reason: 'other' }))).status).toBe(202);
      expect(mockRecord).toHaveBeenCalledTimes(1);
    });
  });

  describe('body cap (8192 bytes)', () => {
    it('refuses a declared content-length over the cap without reading a byte', async () => {
      const { request, state } = chunkedRequest([JSON.stringify({ reason: 'other' })], { 'content-length': '8193' });
      const res = await POST(request);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'payload_too_large' });
      expect(state.pulled).toBe(0);
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it('refuses a content-length that is not a number', async () => {
      for (const value of ['abc', '-1', 'Infinity']) {
        const { request, state } = chunkedRequest([JSON.stringify({ reason: 'other' })], { 'content-length': value });
        expect((await POST(request)).status, value).toBe(400);
        expect(state.pulled, value).toBe(0);
      }
    });

    it('stops reading a chunked body the moment it passes the cap, and never buffers the rest', async () => {
      // 100 chunks of 1 KiB with no declared length: 100 KiB in total.
      const chunk = 'x'.repeat(1024);
      const { request, state } = chunkedRequest(Array.from({ length: 100 }, () => chunk));
      expect(request.headers.get('content-length')).toBeNull();
      const res = await POST(request);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'payload_too_large' });
      // 8 chunks fit exactly. The 9th crosses the cap and ends the read.
      expect(state.pulled).toBeLessThanOrEqual(10);
      expect(state.cancelled).toBe(true);
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it('a content-length that understates the body does not get past the stream cap', async () => {
      const { request } = chunkedRequest(Array.from({ length: 20 }, () => 'x'.repeat(1024)), { 'content-length': '10' });
      expect((await POST(request)).status).toBe(413);
    });

    it('counts bytes, not characters', async () => {
      // 3000 three byte characters: 3000 characters, 9000 bytes.
      const res = await POST(exitRequest({ reason: 'other', comment: '\u20ac'.repeat(3000) }));
      expect(res.status).toBe(413);
    });

    it('accepts a body of exactly the cap, delivered in chunks', async () => {
      const head = '{"reason":"other","comment":"';
      const tail = '"}';
      const body = head + 'y'.repeat(8192 - head.length - tail.length) + tail;
      expect(new TextEncoder().encode(body).byteLength).toBe(8192);
      const { request } = chunkedRequest([body.slice(0, 3000), body.slice(3000, 6000), body.slice(6000)]);
      const res = await POST(request);
      expect(res.status).toBe(202);
      expect(mockRecord).toHaveBeenCalledTimes(1);
    });

    it('the largest answer the form can send fits under the cap', async () => {
      // The textarea stops at 500 UTF-16 units. Worst case per unit after JSON
      // escaping is a control character written as six bytes.
      const request = exitRequest({ reason: 'setup_too_hard', comment: '\u0001'.repeat(500) });
      expect(new TextEncoder().encode(await request.clone().text()).byteLength).toBeGreaterThan(3000);
      expect((await POST(request)).status).toBe(202);
    });
  });

  it('never hands the IP, the user agent, a cookie or any other header to storage', async () => {
    await POST(
      exitRequest(
        { reason: 'did_not_catch', comment: 'missed a force push', ip: '198.51.100.7', email: 'a@b.c', workspace_id: 'org_x' },
        { 'user-agent': 'Mozilla/5.0 (exit-test)', cookie: 'dashclaw-trial-session=tok', 'x-forwarded-for': '203.0.113.5' },
      ),
    );
    expect(mockRecord).toHaveBeenCalledTimes(1);
    const args = mockRecord.mock.calls[0]!;
    expect(args[1]).toEqual({ reason: 'did_not_catch', comment: 'missed a force push' });
    expect(JSON.stringify(args[1])).not.toMatch(/198\.51\.100\.7|203\.0\.113\.5|Mozilla|trial-session|a@b\.c|org_x/);
  });

  it('limits each IP to 5 stored answers a day, and the 6th gets the same accepted response', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await POST(exitRequest({ reason: 'other' }));
      expect(res.status).toBe(202);
    }
    expect(mockRecord).toHaveBeenCalledTimes(5);

    const sixth = await POST(exitRequest({ reason: 'other', comment: 'spam' }));
    expect(sixth.status).toBe(202);
    expect(await sixth.json()).toEqual({ ok: true });
    expect(mockRecord).toHaveBeenCalledTimes(5);

    // A different IP still gets through.
    await POST(exitRequest({ reason: 'other' }, { 'x-client-ip': '198.51.100.8' }));
    expect(mockRecord).toHaveBeenCalledTimes(6);
  });

  it('shares one bucket between callers with no resolvable IP instead of going unlimited', async () => {
    const anonymous = () =>
      new Request('http://localhost:3000/api/hosted/exit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'other' }),
      });
    for (let i = 0; i < 8; i += 1) await POST(anonymous());
    expect(mockRecord).toHaveBeenCalledTimes(5);
  });

  it('invalid requests do not spend the daily allowance', async () => {
    for (let i = 0; i < 10; i += 1) await POST(exitRequest({ reason: 'nope' }));
    const res = await POST(exitRequest({ reason: 'other' }));
    expect(res.status).toBe(202);
    expect(mockRecord).toHaveBeenCalledTimes(1);
  });

  it('answers the same accepted body when the write fails, and logs without the comment', async () => {
    mockRecord.mockRejectedValue(new Error('relation "feedback" does not exist'));
    const res = await POST(exitRequest({ reason: 'other', comment: 'private words' }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toMatch(/private words|198\.51\.100\.7/);
  });

  it('answers the same accepted body when the daily ceiling drops the answer, and logs the reason only', async () => {
    mockRecord.mockResolvedValue({ stored: false });
    const res = await POST(exitRequest(
      { reason: 'too_noisy', comment: 'private words' },
      { 'user-agent': 'SecretAgent/1.0' },
    ));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]).toEqual(['[HOSTED] trial exit answer dropped, daily ceiling reached: reason=too_noisy']);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toMatch(/private words|198\.51\.100\.7|SecretAgent/);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('logs nothing when the answer was stored', async () => {
    await POST(exitRequest({ reason: 'other', comment: 'private words' }));
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('is write only: the route exports no GET, so the text has no public read', () => {
    expect(Object.keys(route).filter((k) => /^(GET|PUT|PATCH|DELETE|HEAD)$/.test(k))).toEqual([]);
  });
});
