import crypto from 'node:crypto';
import webpush from 'web-push';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHub } from '../../scripts/mobile-acceptance/emulators/hub.mjs';

const PORT = 4036;
const DASHCLAW = 'http://127.0.0.1:1';

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

/** A VAPID token made by hand, so each claim and the signing key can be chosen. */
function vapidJwt({ privateKey, publicKey }, claims) {
  const point = Buffer.from(publicKey, 'base64url');
  const key = crypto.createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC', crv: 'P-256', d: privateKey,
      x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
    },
  });
  const signed = `${b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64url(JSON.stringify(claims))}`;
  const signature = crypto.sign('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' });
  return `${signed}.${signature.toString('base64url')}`;
}

describe('Web Push emulator', () => {
  let hub;
  let env;
  let vapid;
  let subscription;

  const control = async (path, body) => {
    const res = await fetch(`${hub.url}${path}`, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const act = (input) => control('/_control/act', { channel: 'push', ...input });
  const messages = async () => (await control('/_control/state?channel=push')).json.messages;
  const timeline = async () => (await control('/_control/timeline')).json.events.filter((e) => e.channel === 'push');
  const fetchSubscription = async () => (await fetch(`${hub.url}/push/subscription`)).json();

  /**
   * Encrypt and sign with web-push, exactly as app/lib/approval-channels/push.ts
   * does for an http endpoint, then post it. `change` may edit the headers or
   * return a different body.
   */
  const push = async (payload, { to = subscription, details = vapid, change } = {}) => {
    const request = webpush.generateRequestDetails(to, typeof payload === 'string' ? payload : JSON.stringify(payload), {
      vapidDetails: details, TTL: 600, urgency: 'high', topic: 'dGVzdC10b3BpYw',
    });
    const headers = Object.fromEntries(
      Object.entries(request.headers)
        .filter(([name]) => name.toLowerCase() !== 'content-length')
        .map(([name, value]) => [name, String(value)]),
    );
    let body = new Uint8Array(request.body);
    if (change) body = change(headers, body) ?? body;
    return fetch(request.endpoint, { method: 'POST', headers, body });
  };
  const withToken = (jwt, key = vapid.publicKey) => (headers) => { headers.Authorization = `vapid t=${jwt}, k=${key}`; };
  const claims = (over = {}) => ({
    aud: hub.url, exp: Math.floor(Date.now() / 1000) + 3600, sub: 'mailto:push-emulator@example.com', ...over,
  });

  const approval = (actionId, over = {}) => ({
    type: 'approval',
    actionId,
    title: 'DashClaw approval needed',
    body: 'Deletes the production database.\nAgent: deploy-bot. Risk 85.',
    risk: 85,
    reviewFirst: false,
    answerable: true,
    url: `/approve?focus=${actionId}`,
    ...over,
  });

  beforeAll(async () => {
    hub = await createHub({ port: PORT, dashclaw: DASHCLAW, quiet: true });
    env = (await control('/_control/env')).json;
    vapid = { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  });

  afterAll(async () => {
    await hub.close();
  });

  beforeEach(async () => {
    await control('/_control/reset', {});
    subscription = await fetchSubscription();
  });

  it('hands DashClaw a VAPID pair in the form web-push uses', () => {
    const privateKey = Buffer.from(env.VAPID_PRIVATE_KEY, 'base64url');
    expect(env.VAPID_PRIVATE_KEY).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(privateKey).toHaveLength(32);
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privateKey);
    expect(ecdh.getPublicKey().toString('base64url')).toBe(env.VAPID_PUBLIC_KEY);
    expect(env.VAPID_SUBJECT).toMatch(/^mailto:\S+@\S+$/);
  });

  it('offers the phone subscription in the shape a browser reports it', () => {
    expect(Object.keys(subscription).sort()).toEqual(['endpoint', 'expirationTime', 'keys']);
    const endpoint = new URL(subscription.endpoint);
    // DashClaw accepts a push endpoint in emulator mode only on the emulator's own origin, in canonical form.
    expect(endpoint.origin).toBe(env.DASHCLAW_CHANNEL_EMULATOR_URL);
    expect(endpoint.href).toBe(subscription.endpoint);
    const point = Buffer.from(subscription.keys.p256dh, 'base64url');
    expect(point).toHaveLength(65);
    expect(point[0]).toBe(0x04);
    expect(Buffer.from(subscription.keys.auth, 'base64url')).toHaveLength(16);
    expect(subscription.expirationTime).toBeNull();
  });

  it('accepts a push made by web-push, decrypts it and shows the notification', async () => {
    const res = await push(approval('act_push_ok'));
    expect(res.status).toBe(201);
    expect(res.headers.get('location')).toMatch(new RegExp(`^${hub.url}/push/message/`));
    expect(res.headers.get('ttl')).toBe('600');

    const [notification] = await messages();
    expect(notification).toMatchObject({
      actionId: 'act_push_ok',
      state: 'pending',
      title: 'DashClaw approval needed',
      lines: ['Deletes the production database.', 'Agent: deploy-bot. Risk 85.'],
      tag: 'dashclaw-approval-act_push_ok',
      links: [{ label: 'Open approval page', href: `${DASHCLAW}/approve?focus=act_push_ok` }],
    });
    // What the notification offers, and the signed in request each tap stands for.
    expect(notification.buttons).toEqual([
      {
        label: 'Approve', decision: 'allow', style: 'primary', action: 'approve',
        request: {
          method: 'POST', path: '/api/approvals/act_push_ok', auth: 'signed in session',
          body: { decision: 'allow', reasoning: 'Answered from the phone notification', via: 'push' },
        },
      },
      {
        label: 'Deny', decision: 'deny', style: 'danger', action: 'deny',
        request: {
          method: 'POST', path: '/api/approvals/act_push_ok', auth: 'signed in session',
          body: { decision: 'deny', reasoning: 'Answered from the phone notification', via: 'push' },
        },
      },
    ]);
    expect(await timeline()).toContainEqual(expect.objectContaining({ kind: 'delivered', actionId: 'act_push_ok', messageId: notification.id }));
  });

  it('decrypts a payload near the size limit and one with text outside ASCII', async () => {
    const long = approval('act_push_long', { body: `${'Ünïcödé and a long line. '.repeat(60)}\nEnd` });
    expect((await push(long)).status).toBe(201);
    const [notification] = await messages();
    expect(notification.lines).toEqual(long.body.split('\n'));
  });

  it('offers Review in place of Approve when the notification asks for a review first', async () => {
    await push(approval('act_push_review_first', { reviewFirst: true }));
    const [notification] = await messages();
    expect(notification.buttons.map((b) => [b.label, b.action, b.decision])).toEqual([
      ['Review', 'review', null],
      ['Deny', 'deny', 'deny'],
    ]);
    expect(notification.buttons[0].opens).toBe(`${DASHCLAW}/approve?focus=act_push_review_first`);
  });

  it('closes the notification when DashClaw pushes the resolved message', async () => {
    await push(approval('act_push_clear'));
    await push(approval('act_push_other'));
    const res = await push({ type: 'resolved', actionId: 'act_push_clear', text: 'Approved by an operator. No action needed here.', decision: 'allow' });
    expect(res.status).toBe(201);
    const [cleared, other] = await messages();
    expect(cleared).toMatchObject({ actionId: 'act_push_clear', state: 'cleared', resolvedText: 'Approved by an operator. No action needed here.' });
    expect(cleared.clearedAt).toBeGreaterThan(0);
    expect(other).toMatchObject({ actionId: 'act_push_other', state: 'pending' });
    expect(await timeline()).toContainEqual(expect.objectContaining({ kind: 'cleared', actionId: 'act_push_clear', messageId: cleared.id }));
  });

  it('replaces a showing notification when the same approval is pushed again', async () => {
    await push(approval('act_push_again'));
    await push(approval('act_push_again', { body: 'Second notice.' }));
    const tray = await messages();
    expect(tray).toHaveLength(1);
    expect(tray[0].lines).toEqual(['Second notice.']);
  });

  it('shows nothing for a message the service worker ignores', async () => {
    expect((await push('not json at all')).status).toBe(201);
    expect((await push({ type: 'approval' })).status).toBe(201);
    expect((await push({ type: 'something-else', actionId: 'act_push_ignored' })).status).toBe(201);
    expect(await messages()).toEqual([]);
  });

  describe('VAPID', () => {
    it('accepts a hand made token that meets every rule', async () => {
      const res = await push(approval('act_push_jwt'), { change: withToken(vapidJwt(vapid, claims())) });
      expect(res.status).toBe(201);
    });

    it('refuses a token signed by another key', async () => {
      const other = webpush.generateVAPIDKeys();
      // Signed by a stranger, presented under the real public key.
      const forged = await push(approval('act_push_forged'), { change: withToken(vapidJwt(other, claims())) });
      expect(forged.status).toBe(403);
      expect((await forged.json()).message).toMatch(/does not verify/);
      // Signed by a stranger and presented under the stranger's own key.
      const stranger = await push(approval('act_push_forged'), { details: { ...vapid, ...other } });
      expect(stranger.status).toBe(403);
      expect((await stranger.json()).message).toMatch(/not the application server key/);
      expect(await messages()).toEqual([]);
    });

    it('refuses a wrong audience', async () => {
      const res = await push(approval('act_push_aud'), { change: withToken(vapidJwt(vapid, claims({ aud: 'https://fcm.googleapis.com' }))) });
      expect(res.status).toBe(403);
      expect((await res.json()).message).toMatch(/aud must be/);
      // The same host under its other name is a different origin.
      const alias = hub.url.replace('127.0.0.1', 'localhost');
      expect((await push(approval('act_push_aud'), { change: withToken(vapidJwt(vapid, claims({ aud: alias }))) })).status).toBe(403);
    });

    it('refuses an expired token and one that lives longer than 24 hours', async () => {
      const now = Math.floor(Date.now() / 1000);
      const expired = await push(approval('act_push_exp'), { change: withToken(vapidJwt(vapid, claims({ exp: now - 5 }))) });
      expect(expired.status).toBe(403);
      const tooLong = await push(approval('act_push_exp'), { change: withToken(vapidJwt(vapid, claims({ exp: now + 25 * 3600 }))) });
      expect(tooLong.status).toBe(403);
      expect((await tooLong.json()).message).toMatch(/24 hours/);
      const noContact = await push(approval('act_push_exp'), { change: withToken(vapidJwt(vapid, claims({ sub: undefined }))) });
      expect(noContact.status).toBe(403);
    });

    it('refuses a missing or malformed Authorization header', async () => {
      const missing = await push(approval('act_push_auth'), { change: (headers) => { delete headers.Authorization; } });
      expect(missing.status).toBe(401);
      const bearer = await push(approval('act_push_auth'), { change: (headers) => { headers.Authorization = 'Bearer abc'; } });
      expect(bearer.status).toBe(403);
      expect(await messages()).toEqual([]);
    });
  });

  it('requires a TTL header and the aes128gcm encoding', async () => {
    const noTtl = await push(approval('act_push_headers'), { change: (headers) => { delete headers.TTL; } });
    expect(noTtl.status).toBe(400);
    expect((await noTtl.json()).message).toMatch(/TTL/);
    const encoding = await push(approval('act_push_headers'), { change: (headers) => { headers['Content-Encoding'] = 'aesgcm'; } });
    expect(encoding.status).toBe(400);
    expect((await encoding.json()).message).toMatch(/aes128gcm/);
  });

  it('answers 400 for a body that does not decrypt', async () => {
    const flipped = await push(approval('act_push_corrupt'), { change: (headers, body) => { body[body.length - 1] ^= 0x01; return body; } });
    expect(flipped.status).toBe(400);
    expect((await flipped.json()).message).toMatch(/does not decrypt/);

    // Encrypted for some other phone's keys.
    const stranger = crypto.createECDH('prime256v1');
    stranger.generateKeys();
    const wrongKeys = { ...subscription, keys: { p256dh: stranger.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
    expect((await push(approval('act_push_corrupt'), { to: wrongKeys })).status).toBe(400);
    expect(await messages()).toEqual([]);
  });

  it('keeps the exact decrypted messages for the real service worker, and only the ones it accepted', async () => {
    const first = approval('act_inbox_1');
    await push(first);
    const inbox = (await (await fetch(`${hub.url}/push/inbox`)).json()).messages;
    expect(inbox).toHaveLength(1);
    expect(JSON.parse(inbox[0].data)).toEqual(first);
    expect((await push(approval('act_inbox_2'), { change: (headers) => { headers.Authorization = 'vapid t=x, k=y'; } })).status).toBe(403);
    expect((await (await fetch(`${hub.url}/push/inbox`)).json()).messages).toHaveLength(1);
  });

  it('answers 404 for a subscription it never issued', async () => {
    const res = await push(approval('act_push_unknown'), { to: { ...subscription, endpoint: `${hub.url}/push/send/${'0'.repeat(32)}` } });
    expect(res.status).toBe(404);
  });

  it('answers 410 once the subscription was told to expire, and a renewed one works', async () => {
    expect((await push(approval('act_push_before'))).status).toBe(201);
    const expired = await act({ text: 'expire-subscription' });
    expect(expired.json).toMatchObject({ ok: true, result: { status: 200 } });
    expect((await control('/_control/state?channel=push')).json.subscription).toEqual({ endpoint: subscription.endpoint, expired: true });

    const gone = await push(approval('act_push_after'));
    expect(gone.status).toBe(410);
    expect((await messages()).map((m) => m.actionId)).toEqual(['act_push_before']);

    await act({ text: 'renew-subscription' });
    const renewed = await fetchSubscription();
    expect(renewed.endpoint).not.toBe(subscription.endpoint);
    expect(renewed.keys.p256dh).not.toBe(subscription.keys.p256dh);
    expect((await push(approval('act_push_renewed'), { to: renewed })).status).toBe(201);
    // The endpoint the phone gave up stays gone.
    expect((await push(approval('act_push_after'))).status).toBe(410);
  });

  it('cannot answer an approval: act says a push decision goes through the signed in page', async () => {
    await push(approval('act_push_act'));
    for (const input of [{ actionId: 'act_push_act', decision: 'allow' }, { actionId: 'act_push_act', decision: 'deny', tamper: 'replay' }, {}]) {
      const { status, json } = await act(input);
      expect(status).toBe(422);
      expect(json.ok).toBe(false);
      expect(json.error).toMatch(/must be driven through the signed in \/approve page/);
    }
    expect((await messages())[0].state).toBe('pending');
    expect((await control('/_control/captures')).json.captures).toEqual([]);
  });

  it('says where the subscription is when the hub is prepared', async () => {
    const { json } = await control('/_control/prepare', {});
    expect(json.results.push).toMatchObject({ ok: true, detail: { subscription: `${hub.url}/push/subscription` } });
  });
});
