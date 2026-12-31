// Phone web push adapter: real VAPID signing and payload encryption, with only
// the network and the database faked. Payloads are decrypted the way a browser
// would, so these assert what a phone actually receives.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  subs: [] as any[],
  settings: new Map<string, { value: string; encrypted: boolean }>(),
  marks: [] as string[],
  failReads: false,
}));

vi.mock('../../app/lib/repositories/push-subscriptions.repository', () => ({
  listPushSubscriptionsForOrg: vi.fn(async (_s: unknown, org: string) => db.subs.filter((r) => r.org_id === org)),
  getPushSubscriptionById: vi.fn(async (_s: unknown, org: string, id: string) =>
    db.subs.find((r) => r.id === id && r.org_id === org) ?? null),
  deletePushSubscriptionById: vi.fn(async (_s: unknown, org: string, id: string) => {
    db.subs = db.subs.filter((r) => !(r.id === id && r.org_id === org));
  }),
  markPushSuccess: vi.fn(async (_s: unknown, _o: string, id: string) => { db.marks.push(`ok:${id}`); }),
  markPushFailure: vi.fn(async (_s: unknown, _o: string, id: string) => { db.marks.push(`fail:${id}`); }),
  claimVapidKeys: vi.fn(async (_s: unknown, org: string, k: { publicKey: string; privateKey: string }) => {
    for (const [key, value] of [['VAPID_PRIVATE_KEY', k.privateKey], ['VAPID_PUBLIC_KEY', k.publicKey]] as const) {
      if (!db.settings.has(`${org}:${key}`)) db.settings.set(`${org}:${key}`, { value, encrypted: true });
    }
  }),
}));
vi.mock('../../app/lib/repositories/settings.repository', () => ({
  getSettings: vi.fn(async (_s: unknown, org: string, { key }: { key: string }) => {
    if (db.failReads) throw new Error('db down');
    const row = db.settings.get(`${org}:${key}`);
    return row ? [{ key, ...row }] : [];
  }),
  upsertSetting: vi.fn(async (_s: unknown, org: string, i: { key: string; value: string; encrypted: boolean }) => {
    db.settings.set(`${org}:${i.key}`, { value: i.value, encrypted: i.encrypted });
  }),
}));

import webpush from 'web-push';
import { buildApprovalContent, buildBoundedContent } from '../../app/lib/approval-channels/message';
import { buildRemoteApprovalPreview } from '../../app/lib/remoteApprovals';
import {
  ensureVapid, isSafePushEndpoint, pushAdapter, pushTopic, pushTtlSeconds, vapidSubject,
} from '../../app/lib/approval-channels/push';
import * as repo from '../../app/lib/repositories/push-subscriptions.repository';
import * as settings from '../../app/lib/repositories/settings.repository';

const ece = createRequire(import.meta.url)('http_ece');
const EMULATOR = 'http://127.0.0.1:4599';
const ORG = 'org_default';
const sql = {} as never;
const KEYS = webpush.generateVAPIDKeys();
const CONFIG = { VAPID_PUBLIC_KEY: KEYS.publicKey, VAPID_PRIVATE_KEY: KEYS.privateKey, VAPID_SUBJECT: 'mailto:ops@example.com' };

/** A browser: its key pair, its row, and the ability to read what it was sent. */
function device(id: string, endpoint = `${EMULATOR}/push/${id}`, org = ORG, user = 'usr_1') {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16).toString('base64url');
  db.subs.push({ id, org_id: org, user_id: user, endpoint, p256dh: ecdh.getPublicKey().toString('base64url'), auth });
  return {
    read: (body: Uint8Array) => JSON.parse(ece.decrypt(Buffer.from(body), {
      version: 'aes128gcm', privateKey: ecdh, authSecret: auth,
    }).toString('utf8')),
  };
}

function sendCtx(over: Record<string, unknown> = {}, config: Record<string, string> = CONFIG) {
  const action = {
    action_id: 'act_123', agent_id: 'deploy-bot', action_type: 'message', declared_goal: 'say hello to the team',
    risk_score: 42, reversible: true, status: 'pending_approval',
    approval_expires_at: new Date(Date.now() + 600_000).toISOString(), ...over,
  } as never;
  return {
    sql, orgId: ORG, action, config, content: buildApprovalContent(action), publicBaseUrl: 'https://dash.test',
    reviewUrl: 'https://dash.test/approvals#approval-act_123', reminder: false, mayAnswer: (_userId: string) => true,
    mintLink: vi.fn(async () => { throw new Error('push must not mint links'); }),
  };
}

const clearCtx = (channel_ref: string | null, over = {}) => ({
  sql, orgId: ORG, actionId: 'act_123', config: CONFIG, notification: { message_id: 'act_123', channel_ref },
  decision: 'allow' as const, resolvedBy: 'slack:U1', resolvedVia: 'slack', text: 'Approved by slack:U1.', ...over,
});

const fetchMock = vi.fn();
const reply = (status: number) => async () => new Response(null, { status });
const savedEnv = { ...process.env };

beforeEach(() => {
  db.subs = []; db.settings.clear(); db.marks = []; db.failReads = false;
  vi.clearAllMocks();
  fetchMock.mockReset().mockImplementation(reply(201));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  process.env.ENCRYPTION_KEY = 'k'.repeat(32);
  process.env.NEXTAUTH_URL = 'https://dash.example.com/';
  process.env.DASHCLAW_CHANNEL_EMULATOR_URL = EMULATOR;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.env = { ...savedEnv };
});

describe('ensureVapid', () => {
  beforeEach(() => { delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL; });

  it('uses configured keys without touching the database', async () => {
    const v = await ensureVapid(sql, ORG, CONFIG);
    expect(v).toEqual({ subject: 'mailto:ops@example.com', ...KEYS });
    expect(settings.getSettings).not.toHaveBeenCalled();
  });

  it('generates one encrypted pair on first use and reuses it', async () => {
    const generate = vi.spyOn(webpush, 'generateVAPIDKeys');
    const first = await ensureVapid(sql, ORG, {});
    const second = await ensureVapid(sql, ORG, {});
    expect(second).toEqual(first);
    expect(generate).toHaveBeenCalledTimes(1);
    const stored = db.settings.get(`${ORG}:VAPID_PRIVATE_KEY`)!;
    expect(stored.encrypted).toBe(true);
    expect(stored.value).toMatch(/^v2:/);
    expect(stored.value).not.toContain(first.privateKey);
  });

  it('returns the same stored pair to requests that generate at the same moment', async () => {
    const all = await Promise.all([1, 2, 3].map(() => ensureVapid(sql, ORG, {})));
    expect(new Set(all.map((v) => v.publicKey)).size).toBe(1);
    expect(new Set(all.map((v) => v.privateKey)).size).toBe(1);
  });

  it('keeps each org on its own pair', async () => {
    const a = await ensureVapid(sql, 'org_a', {});
    const b = await ensureVapid(sql, 'org_b', {});
    expect(a.publicKey).not.toBe(b.publicKey);
  });

  it('replaces a stored key that can no longer be decrypted', async () => {
    db.settings.set(`${ORG}:VAPID_PRIVATE_KEY`, { value: 'v2:00:00:00', encrypted: true });
    const v = await ensureVapid(sql, ORG, {});
    expect(await ensureVapid(sql, ORG, {})).toEqual(v);
  });

  it('never replaces keys because a read failed', async () => {
    db.failReads = true;
    await expect(ensureVapid(sql, ORG, {})).rejects.toThrow('db down');
    expect(repo.claimVapidKeys).not.toHaveBeenCalled();
    expect(settings.upsertSetting).not.toHaveBeenCalled();
  });

  it('does not generate in emulator mode', async () => {
    process.env.DASHCLAW_CHANNEL_EMULATOR_URL = EMULATOR;
    await expect(ensureVapid(sql, ORG, {})).rejects.toThrow('VAPID_PRIVATE_KEY');
    expect(repo.claimVapidKeys).not.toHaveBeenCalled();
  });

  it('derives a subject the push services accept', () => {
    expect(vapidSubject({ APPROVAL_EMAIL_FROM: 'DashClaw <alerts@example.com>' })).toBe('mailto:alerts@example.com');
    expect(vapidSubject({ ALERT_FROM_EMAIL: 'a@example.com' })).toBe('mailto:a@example.com');
    expect(vapidSubject({})).toBe('https://dash.example.com');
    process.env.NEXTAUTH_URL = 'http://localhost:3000';
    expect(vapidSubject({ VAPID_SUBJECT: 'nonsense' })).toBe('https://localhost:3000');
  });
});

describe('send', () => {
  it('delivers an encrypted, VAPID signed request to every device', async () => {
    const a = device('psub_a');
    const b = device('psub_b');
    const sent = await pushAdapter.send(sendCtx());
    expect(sent).toEqual([
      { messageId: 'act_123', channelRef: 'psub_a' },
      { messageId: 'act_123', channelRef: 'psub_b' },
    ]);
    expect(db.marks.sort()).toEqual(['ok:psub_a', 'ok:psub_b']);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${EMULATOR}/push/psub_a`);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(init.headers).toMatchObject({ Urgency: 'high', 'Content-Encoding': 'aes128gcm', Topic: pushTopic(ORG, 'act_123') });
    expect(Number(init.headers.TTL)).toBeGreaterThan(590);
    expect(Number(init.headers.TTL)).toBeLessThanOrEqual(600);
    expect(init.headers.Authorization).toMatch(new RegExp(`^vapid t=.+, k=${KEYS.publicKey}$`));

    const payload = a.read(init.body);
    expect(payload).toMatchObject({
      type: 'approval', actionId: 'act_123', title: 'DashClaw approval needed', risk: 42, reviewFirst: false,
      answerable: true, url: '/approve?focus=act_123',
    });
    expect(payload.body).toContain('deploy-bot');
    expect(payload.body).toContain('Its own words, no command recorded.');
    expect(b.read(fetchMock.mock.calls[1]![1].body)).toEqual(payload);
  });

  it('tells each phone whether its own signed in person may answer', async () => {
    const ann = device('psub_ann', undefined, ORG, 'usr_ann');
    const bo = device('psub_bo', undefined, ORG, 'usr_bo');
    const ctx = { ...sendCtx(), mayAnswer: (userId: string) => userId === 'usr_bo' };
    expect(await pushAdapter.send(ctx)).toHaveLength(2);
    expect(ann.read(fetchMock.mock.calls[0]![1].body).answerable).toBe(false);
    expect(bo.read(fetchMock.mock.calls[1]![1].body).answerable).toBe(true);
  });

  it('a phone that may not answer gets the review page, no credential and none of the agent\'s words', async () => {
    const phone = device('psub_a');
    const base = sendCtx({ declared_goal: 'say hello to the team' });
    const view = base.action as never;
    const ctx = { ...base, content: buildBoundedContent(buildRemoteApprovalPreview(view, null, true), view), mayAnswer: () => false };
    await pushAdapter.send(ctx);
    const payload = phone.read(fetchMock.mock.calls[0]![1].body);
    expect(payload).toMatchObject({ answerable: false, url: '/approve?focus=act_123' });
    expect(JSON.stringify(payload)).not.toMatch(/say hello|deploy-bot|link=|token/);
    expect(ctx.mintLink).not.toHaveBeenCalled();
  });

  it('keeps a long goal and any link token out of the payload', async () => {
    const phone = device('psub_a');
    const ctx = sendCtx({ declared_goal: `${'x'.repeat(4000)} SECRET-TAIL`, agent_id: 'é'.repeat(128) });
    await pushAdapter.send(ctx);
    const text = JSON.stringify(phone.read(fetchMock.mock.calls[0]![1].body));
    expect(Buffer.byteLength(text)).toBeLessThan(3000);
    expect(text).not.toContain('SECRET-TAIL');
    expect(text).not.toContain('link=');
    expect(ctx.mintLink).not.toHaveBeenCalled();
  });

  it.each([
    ['boolean false', { reversible: false }],
    ['the integer the database returns', { reversible: 0 }],
    ['a goal the translator knows cannot be undone', { declared_goal: 'Bash: psql -c "DROP TABLE users"' }],
    ['a goal of two lines', { declared_goal: 'some-tool x # quick check\nsome-tool wipe' }],
    ['text that does not fit in the notification', { declared_goal: `Bash: some-tool ${'a'.repeat(200)}` }],
  ])('asks for a review first from %s', async (_name, over) => {
    const phone = device('psub_a');
    await pushAdapter.send(sendCtx(over));
    expect(phone.read(fetchMock.mock.calls[0]![1].body).reviewFirst).toBe(true);
  });

  it.each([404, 410])('removes a subscription the push service reports gone (%i)', async (status) => {
    device('psub_gone');
    device('psub_ok');
    fetchMock.mockImplementationOnce(reply(status));
    expect(await pushAdapter.send(sendCtx())).toEqual([{ messageId: 'act_123', channelRef: 'psub_ok' }]);
    expect(db.subs.map((r) => r.id)).toEqual(['psub_ok']);
  });

  it('counts other failures and keeps the subscription', async () => {
    device('psub_a');
    device('psub_b');
    fetchMock.mockImplementationOnce(reply(500)).mockRejectedValueOnce(new Error('socket closed'));
    expect(await pushAdapter.send(sendCtx())).toEqual([]);
    expect(db.marks.sort()).toEqual(['fail:psub_a', 'fail:psub_b']);
    expect(db.subs).toHaveLength(2);
  });

  it('still reports a delivered push when the bookkeeping write fails', async () => {
    device('psub_a');
    vi.mocked(repo.markPushSuccess).mockRejectedValueOnce(new Error('db down'));
    expect(await pushAdapter.send(sendCtx())).toHaveLength(1);
  });

  it('gives up on a stalled device without losing the others', async () => {
    vi.useFakeTimers();
    try {
      device('psub_stalled');
      device('psub_ok');
      fetchMock.mockImplementationOnce(() => new Promise(() => {}));
      const pending = pushAdapter.send(sendCtx());
      await vi.advanceTimersByTimeAsync(5001);
      expect(await pending).toEqual([{ messageId: 'act_123', channelRef: 'psub_ok' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing, and creates no keys, when nobody is subscribed or the endpoint is not a push service', async () => {
    expect(await pushAdapter.send(sendCtx({}, {}))).toEqual([]);
    device('psub_bad', 'https://169.254.169.254/latest');
    device('psub_other_org', undefined, 'org_other');
    expect(await pushAdapter.send(sendCtx({}, {}))).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(repo.claimVapidKeys).not.toHaveBeenCalled();
  });

  it('uses web-push itself for real push services', async () => {
    delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
    device('psub_a', 'https://fcm.googleapis.com/fcm/send/abc');
    const real = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    expect(await pushAdapter.send(sendCtx({ approval_expires_at: null }))).toHaveLength(1);
    expect(real.mock.calls[0]![2]).toMatchObject({
      vapidDetails: { subject: 'mailto:ops@example.com', ...KEYS }, TTL: 3600, urgency: 'high', timeout: 4000,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    real.mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 410 }));
    expect(await pushAdapter.send(sendCtx())).toEqual([]);
    expect(db.subs).toEqual([]);
  });
});

describe('clear', () => {
  it('sends a resolved message on the same topic', async () => {
    const phone = device('psub_a');
    expect(await pushAdapter.clear!(clearCtx('psub_a'))).toBe(true);
    const init = fetchMock.mock.calls[0]![1];
    expect(init.headers).toMatchObject({ TTL: '300', Topic: pushTopic(ORG, 'act_123') });
    expect(phone.read(init.body)).toEqual({
      type: 'resolved', actionId: 'act_123', text: 'Approved by slack:U1.', decision: 'allow',
    });
  });

  it('is safe to repeat and never throws, and reports a phone it could not reach', async () => {
    device('psub_a');
    device('psub_foreign', undefined, 'org_other');
    expect(await pushAdapter.clear!(clearCtx('psub_a'))).toBe(true);
    expect(await pushAdapter.clear!(clearCtx('psub_a'))).toBe(true);
    fetchMock.mockClear();
    // No phone left to tell: nothing remains to be done.
    expect(await pushAdapter.clear!(clearCtx(null))).toBe(true);
    expect(await pushAdapter.clear!(clearCtx('psub_missing'))).toBe(true);
    expect(await pushAdapter.clear!(clearCtx('psub_foreign'))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await pushAdapter.clear!(clearCtx('psub_a', { config: {} }))).toBe(false);
    fetchMock.mockRejectedValue(new Error('offline'));
    expect(await pushAdapter.clear!(clearCtx('psub_a'))).toBe(false);
    vi.mocked(repo.getPushSubscriptionById).mockRejectedValueOnce(new Error('db down'));
    expect(await pushAdapter.clear!(clearCtx('psub_a'))).toBe(false);
  });
});

describe('helpers', () => {
  it('clamps the lifetime to the approval', () => {
    const now = Date.now();
    expect(pushTtlSeconds(new Date(now + 5_000).toISOString(), now)).toBe(60);
    expect(pushTtlSeconds(new Date(now + 120_000).toISOString(), now)).toBe(120);
    expect(pushTtlSeconds(new Date(now + 9e7).toISOString(), now)).toBe(3600);
    expect(pushTtlSeconds(null, now)).toBe(3600);
  });

  it('builds a topic web push accepts, different per org and action', () => {
    expect(pushTopic(ORG, 'act_1')).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(pushTopic(ORG, 'act_1')).not.toBe(pushTopic('org_b', 'act_1'));
    expect(pushTopic(ORG, 'act_1')).not.toBe(pushTopic(ORG, 'act_2'));
  });

  it.each([
    ['https://fcm.googleapis.com/fcm/send/abc:def', true],
    ['https://web.push.apple.com/QABC', true],
    [`${EMULATOR}/push/1`, true],
    ['http://fcm.googleapis.com/x', false],
    ['https://user:pw@fcm.googleapis.com/x', false],
    ['https://fcm.googleapis.com:8443/x', false],
    ['https://evil.test\\@fcm.googleapis.com/x', false],
    ['https://fcm.googleapis.com\\@evil.test/x', false],
    ['https://fcm.googleapis.com.evil.test/x', false],
    ['http://127.0.0.1:3000/x', false],
  ])('%s allowed: %s', (endpoint, allowed) => {
    expect(isSafePushEndpoint(endpoint)).toBe(allowed);
  });

  it('is ready with no configuration and accepts no callbacks', () => {
    expect(pushAdapter.readiness({})).toEqual({ canSend: true, canReceive: true, missing: [] });
    expect(pushAdapter.verifyCallback).toBeUndefined();
  });
});
