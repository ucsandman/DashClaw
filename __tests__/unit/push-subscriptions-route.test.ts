import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { text: string; values: unknown[] };
const h = vi.hoisted(() => ({ calls: [] as Call[], count: 0, upsertRefused: false, missing: false }));

// The real repository runs, against a recording sql tag.
vi.mock('../../app/lib/db', () => ({
  getSql: () => async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    h.calls.push({ text, values });
    if (text.includes('COUNT(*)')) return [{ count: h.count }];
    // The conditional upsert returns nothing when the row belongs to someone else.
    if (text.startsWith('INSERT INTO push_subscriptions') && h.upsertRefused) return [];
    if (text.startsWith('DELETE FROM push_subscriptions WHERE id') && h.missing) return [];
    return [{ id: 'psub_1' }];
  },
}));
vi.mock('../../app/lib/approval-channels/config', () => ({ loadChannelConfig: vi.fn(async () => ({})) }));
vi.mock('../../app/lib/approval-channels/push', async (original) => ({
  ...(await original<typeof import('../../app/lib/approval-channels/push')>()),
  ensureVapid: vi.fn(async () => ({ subject: 'mailto:a@b.co', publicKey: 'PUBLIC', privateKey: 'PRIVATE' })),
}));

import { DELETE, GET, POST } from '../../app/api/push/subscriptions/route';

const point = Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]);
const keys = { p256dh: point.toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';

function request(method: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request('https://dash.test/api/push/subscriptions', {
    method,
    headers: {
      'x-org-id': 'org_1', 'x-org-role': 'admin', 'x-user-id': 'usr_1', 'user-agent': 'U'.repeat(500), ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => { h.calls = []; h.count = 0; h.upsertRefused = false; h.missing = false; });

describe('/api/push/subscriptions', () => {
  it.each([
    ['GET', GET, undefined],
    ['POST', POST, { subscription: { endpoint, keys } }],
    ['DELETE', DELETE, { endpoint }],
  ] as const)('%s is refused for a non admin and for an unnamed principal', async (method, handler, body) => {
    expect((await handler(request(method, body, { 'x-org-role': 'member' }))).status).toBe(403);
    expect((await handler(request(method, body, { 'x-user-id': '' }))).status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it.each(['api-key', 'operator-key', 'oauth'])(
    'a machine credential (%s) cannot subscribe, list or remove devices',
    async (kind) => {
      const machine = { 'x-auth-kind': kind, 'x-user-id': 'key_123' };
      expect((await GET(request('GET', undefined, machine))).status).toBe(403);
      expect((await POST(request('POST', { subscription: { endpoint, keys } }, machine))).status).toBe(403);
      expect((await DELETE(request('DELETE', { endpoint }, machine))).status).toBe(403);
      expect(h.calls).toEqual([]);
    },
  );

  it.each(['session', 'local-admin', 'trial', 'development'])('a signed in person (%s) can subscribe', async (kind) => {
    const res = await POST(request('POST', { subscription: { endpoint, keys } }, { 'x-auth-kind': kind }));
    expect(res.status).toBe(200);
  });

  it('GET returns the public key and this user\'s device count, never the private key', async () => {
    h.count = 2;
    const res = await GET(request('GET'));
    expect(await res.json()).toEqual({ publicKey: 'PUBLIC', subscribed: 2 });
    expect(h.calls[0]!.values).toEqual(['org_1', 'usr_1']);
  });

  it('POST stores the subscription for this org and user, then caps the user at 10', async () => {
    const res = await POST(request('POST', { subscription: { endpoint, keys, orgId: 'org_evil' } }));
    expect(await res.json()).toEqual({ ok: true });
    const [insert, prune] = h.calls;
    expect(insert!.text).toContain('ON CONFLICT (endpoint) DO UPDATE SET org_id = EXCLUDED.org_id, user_id = EXCLUDED.user_id');
    expect(insert!.values.slice(1)).toEqual(['org_1', 'usr_1', endpoint, keys.p256dh, keys.auth, 'U'.repeat(300)]);
    expect(prune!.text).toMatch(/^DELETE FROM push_subscriptions .*ORDER BY created_at DESC/);
    expect(prune!.values).toEqual(['org_1', 'usr_1', 10]);
    // An existing row only changes hands for its owner or for the same browser secret.
    expect(insert!.text).toContain(
      'WHERE (push_subscriptions.org_id = EXCLUDED.org_id AND push_subscriptions.user_id = EXCLUDED.user_id) OR push_subscriptions.auth = EXCLUDED.auth',
    );
  });

  it('POST answers 409 and prunes nothing when the endpoint belongs to someone else', async () => {
    h.upsertRefused = true;
    const res = await POST(request('POST', { subscription: { endpoint, keys } }));
    expect(res.status).toBe(409);
    expect(h.calls).toHaveLength(1);
  });

  const sub = (over: object) => ({ subscription: { endpoint, keys, ...over } });
  it.each([
    ['unknown host', sub({ endpoint: 'https://evil.test/push' })],
    ['internal address', sub({ endpoint: 'http://169.254.169.254/latest/meta-data' })],
    ['loopback without the emulator', sub({ endpoint: 'http://127.0.0.1:4599/push/1' })],
    ['plain http', sub({ endpoint: 'http://fcm.googleapis.com/x' })],
    ['lookalike host', sub({ endpoint: 'https://fcm.googleapis.com.evil.test/x' })],
    ['very long endpoint', sub({ endpoint: `${endpoint}${'a'.repeat(2048)}` })],
    ['endpoint that is not text', sub({ endpoint: { href: endpoint } })],
    ['short p256dh', sub({ keys: { ...keys, p256dh: point.subarray(0, 64).toString('base64url') } })],
    ['compressed point', sub({ keys: { ...keys, p256dh: Buffer.concat([Buffer.from([2]), point.subarray(1)]).toString('base64url') } })],
    ['p256dh with stray characters', sub({ keys: { ...keys, p256dh: `${keys.p256dh}!!` } })],
    ['short auth', sub({ keys: { ...keys, auth: crypto.randomBytes(15).toString('base64url') } })],
    ['long auth', sub({ keys: { ...keys, auth: crypto.randomBytes(17).toString('base64url') } })],
    ['missing keys', sub({ keys: undefined })],
    ['missing subscription', {}],
    ['null body', null],
    ['invalid JSON', '{nope'],
  ])('POST rejects %s', async (_name, body) => {
    expect((await POST(request('POST', body))).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it('DELETE only removes the caller\'s own device inside the caller\'s org', async () => {
    const res = await DELETE(request('DELETE', { endpoint }));
    expect(await res.json()).toEqual({ ok: true });
    expect(h.calls).toEqual([{
      text: 'DELETE FROM push_subscriptions WHERE endpoint = ? AND org_id = ? AND user_id = ?',
      values: [endpoint, 'org_1', 'usr_1'],
    }]);
  });

  it('DELETE by id removes any phone of the org, for one that was lost, and records who did it', async () => {
    const res = await DELETE(request('DELETE', { id: 'psub_lost' }));
    expect(await res.json()).toEqual({ ok: true });
    expect(h.calls[0]).toEqual({
      text: 'DELETE FROM push_subscriptions WHERE id = ? AND org_id = ? RETURNING id', values: ['psub_lost', 'org_1'],
    });
    await vi.waitFor(() => expect(h.calls.some((c) => c.text.includes('activity_log') && c.values.includes('push_device.removed'))).toBe(true));
  });

  it('DELETE by id is refused for everybody but a signed in admin, and says when there is no such phone', async () => {
    const others: Array<Record<string, string>> = [{ 'x-org-role': 'member' }, { 'x-user-id': '' }, { 'x-auth-kind': 'api-key', 'x-user-id': 'key_1' }];
    for (const headers of others) {
      expect((await DELETE(request('DELETE', { id: 'psub_1' }, headers))).status).toBe(403);
    }
    expect(h.calls).toEqual([]);
    h.missing = true;
    expect((await DELETE(request('DELETE', { id: 'psub_1' }))).status).toBe(404);
  });

  it('DELETE needs an endpoint', async () => {
    expect((await DELETE(request('DELETE', {}))).status).toBe(400);
    expect((await DELETE(request('DELETE', '{nope'))).status).toBe(400);
  });
});
