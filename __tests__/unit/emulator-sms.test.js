import http from 'node:http';
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHub } from '../../scripts/mobile-acceptance/emulators/hub.mjs';

const PORT = 4032;
// The origin DashClaw believes it is served from. Twilio signs this URL, not the one the request travels to.
const PUBLIC_URL = 'https://approvals.example.test';
const CALLBACK_URL = `${PUBLIC_URL}/api/approval-channels/sms`;
const TWILIO_NUMBER = '+14155550100';
const PHONE_1 = '+14155550101';
const PHONE_2 = '+14155550102';

const TWILIO_INBOUND_FIELDS = [
  'ToCountry', 'ToState', 'SmsMessageSid', 'NumMedia', 'ToCity', 'FromZip', 'SmsSid', 'FromState', 'SmsStatus',
  'FromCity', 'Body', 'FromCountry', 'To', 'ToZip', 'NumSegments', 'MessageSid', 'AccountSid', 'From', 'ApiVersion',
];

/** A stand in for DashClaw that keeps what the emulator sends it. */
function startDashclawStub() {
  const received = [];
  let respond = () => ({ status: 200, body: '' });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      received.push(entry);
      const out = await respond(entry);
      res.writeHead(out.status ?? 200, out.headers ?? {});
      res.end(out.body ?? '');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      received,
      url: `http://127.0.0.1:${server.address().port}`,
      respondWith(fn) { respond = fn; },
      close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
    }));
  });
}

/** Twilio's scheme, written out here so the test does not lean on the emulator or on DashClaw. */
function expectedSignature(authToken, url, formBody) {
  const fields = [...new URLSearchParams(formBody).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return crypto.createHmac('sha1', authToken).update(url + fields.map(([name, value]) => name + value).join('')).digest('base64');
}

function linkToken(n) {
  return `dcl1.${String(n).padStart(22, 'A')}.${'B'.repeat(21)}A`;
}

function requestText(code, token) {
  return `DashClaw: deploy-bot wants to: Deploy the billing service (risk 80, cannot be undone). Reply YES ${code} to approve or NO ${code} to deny. http://localhost:3000/approve?link=1#${token}`;
}

const twiml = (text) => ({
  status: 200,
  headers: { 'Content-Type': 'text/xml' },
  body: `<?xml version="1.0" encoding="UTF-8"?>${text ? `<Response><Message>${text}</Message></Response>` : '<Response/>'}`,
});

describe('SMS (Twilio) emulator', () => {
  let hub;
  let stub;
  let env;
  /** link token -> action id, for the stub's answer to a link preview. */
  let actionsByToken;
  let smsAnswer;

  const control = async (path, body) => {
    const res = await fetch(`${hub.url}${path}`, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const act = (input) => control('/_control/act', { channel: 'sms', ...input });
  const messages = async () => (await control('/_control/state?channel=sms')).json.messages;
  const timeline = async () => (await control('/_control/timeline')).json.events.filter((e) => e.channel === 'sms');
  const smsPosts = () => stub.received.filter((r) => r.url.startsWith('/api/approval-channels/sms'));

  const send = (fields, auth = `${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`, sid = env.TWILIO_ACCOUNT_SID) => fetch(
    `${hub.url}/twilio/2010-04-01/Accounts/${sid}/Messages.json`,
    {
      method: 'POST',
      headers: {
        ...(auth ? { Authorization: `Basic ${Buffer.from(auth).toString('base64')}` } : {}),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields).toString(),
    },
  );

  /** DashClaw texts one request and the emulator learns its action id from the link. */
  const deliver = async (to, code, actionId, n) => {
    const token = linkToken(n);
    actionsByToken.set(token, actionId);
    const res = await send({ To: to, From: TWILIO_NUMBER, Body: requestText(code, token) });
    expect(res.status).toBe(201);
    const { sid } = await res.json();
    await expect.poll(async () => (await messages()).find((m) => m.id === sid)?.actionId).toBe(actionId);
    return sid;
  };

  beforeAll(async () => {
    stub = await startDashclawStub();
    hub = await createHub({ port: PORT, dashclaw: stub.url, publicUrl: PUBLIC_URL, quiet: true });
    env = (await control('/_control/env')).json;
  });

  afterAll(async () => {
    await hub.close();
    await stub.close();
  });

  beforeEach(async () => {
    await control('/_control/reset', {});
    stub.received.length = 0;
    actionsByToken = new Map();
    smsAnswer = () => twiml('Approved. The agent may proceed.');
    stub.respondWith((entry) => {
      if (entry.url.startsWith('/api/approval-channels/link')) {
        const body = JSON.parse(entry.body);
        const match = [...actionsByToken.entries()].find(([token]) => token.split('.')[1] === body.id);
        const proof = match && crypto.createHmac('sha256', match[0]).update('dashclaw-link.v1:preview').digest('base64url');
        if (!match || body.intent !== 'preview' || body.proof !== proof) return { status: 404, body: '{"state":"invalid"}' };
        return {
          status: 200, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state: 'pending', channel: 'sms', action: { action_id: match[1] } }),
        };
      }
      return smsAnswer(entry);
    });
  });

  it('hands DashClaw the Twilio settings it needs', () => {
    expect(env.TWILIO_ACCOUNT_SID).toMatch(/^AC[0-9a-f]{32}$/);
    expect(env.TWILIO_AUTH_TOKEN).toMatch(/^[0-9a-f]{32}$/);
    expect(env.TWILIO_PHONE_NUMBER).toBe(TWILIO_NUMBER);
    expect(env.SMS_APPROVER_NUMBERS.split(',')).toEqual([PHONE_1, PHONE_2]);
  });

  describe('Messages API', () => {
    it('queues a well formed text and answers like Twilio', async () => {
      const res = await send({ To: PHONE_1, From: TWILIO_NUMBER, Body: requestText('K7FMQ3', linkToken(1)) });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.sid).toMatch(/^SM[0-9a-f]{32}$/);
      expect(body).toMatchObject({
        status: 'queued', to: PHONE_1, from: TWILIO_NUMBER, account_sid: env.TWILIO_ACCOUNT_SID, direction: 'outbound-api',
      });
    });

    it('refuses wrong credentials with error 20003', async () => {
      for (const auth of [`${env.TWILIO_ACCOUNT_SID}:not-the-token`, `AC${'0'.repeat(32)}:${env.TWILIO_AUTH_TOKEN}`, null]) {
        const res = await send({ To: PHONE_1, From: TWILIO_NUMBER, Body: 'hello' }, auth);
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ code: 20003, status: 401, more_info: 'https://www.twilio.com/docs/errors/20003' });
      }
      expect(await messages()).toEqual([]);
    });

    it('refuses a number that is not an emulated phone with error 21211', async () => {
      const res = await send({ To: '+14155559999', From: TWILIO_NUMBER, Body: 'hello' });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 21211, status: 400 });
    });

    it('validates the sender number and the required fields', async () => {
      const cases = [
        [{ To: PHONE_1, From: '+14155550111', Body: 'hello' }, 21606],
        [{ From: TWILIO_NUMBER, Body: 'hello' }, 21604],
        [{ To: PHONE_1, Body: 'hello' }, 21603],
        [{ To: PHONE_1, From: TWILIO_NUMBER }, 21602],
        [{ To: PHONE_1, From: TWILIO_NUMBER, Body: 'x'.repeat(1601) }, 21617],
      ];
      for (const [fields, code] of cases) {
        const res = await send(fields);
        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe(code);
      }
    });
  });

  it('shows the request as a pending message with its link, code and action id', async () => {
    const sid = await deliver(PHONE_1, 'K7FMQ3', 'act_sms_view', 1);
    const [message] = await messages();
    expect(message).toMatchObject({
      id: sid, actionId: 'act_sms_view', state: 'pending', to: PHONE_1, replyCode: 'K7FMQ3', buttons: [],
      links: [{ label: 'Open approval page', href: `http://localhost:3000/approve?link=1#${linkToken(1)}` }],
    });
    expect(message.lines[0]).toContain('Reply YES K7FMQ3');
    expect(await timeline()).toContainEqual(expect.objectContaining({ kind: 'delivered', actionId: 'act_sms_view', messageId: sid }));
  });

  it('answers with the code from the text, signed the way Twilio signs', async () => {
    await deliver(PHONE_1, 'K7FMQ3', 'act_sms_allow', 1);
    const { json } = await act({ actionId: 'act_sms_allow', decision: 'allow' });
    expect(json.ok).toBe(true);
    expect(json.result).toMatchObject({ status: 200, reply: 'Approved. The agent may proceed.' });

    const [post] = smsPosts();
    expect(post.method).toBe('POST');
    expect(post.headers['content-type']).toMatch(/^application\/x-www-form-urlencoded/);
    const params = new URLSearchParams(post.body);
    expect([...params.keys()]).toEqual(TWILIO_INBOUND_FIELDS);
    for (const name of params.keys()) expect(name).toMatch(/^[A-Za-z0-9_]+$/);
    expect(Object.fromEntries(params)).toMatchObject({
      Body: 'YES K7FMQ3', From: PHONE_1, To: TWILIO_NUMBER, AccountSid: env.TWILIO_ACCOUNT_SID,
      SmsStatus: 'received', ApiVersion: '2010-04-01', NumMedia: '0', FromCountry: 'US',
    });
    expect(params.get('MessageSid')).toMatch(/^SM[0-9a-f]{32}$/);
    expect(params.get('SmsSid')).toBe(params.get('MessageSid'));
    expect(post.headers['x-twilio-signature']).toBe(expectedSignature(env.TWILIO_AUTH_TOKEN, CALLBACK_URL, post.body));
  });

  it('reads a code of any length and sends NO for a denial', async () => {
    await deliver(PHONE_1, 'K7FM', 'act_sms_short', 1);
    await act({ actionId: 'act_sms_short', decision: 'deny' });
    expect(new URLSearchParams(smsPosts()[0].body).get('Body')).toBe('NO K7FM');
  });

  it('marks the request cleared only when DashClaw answers with an outcome', async () => {
    const sid = await deliver(PHONE_1, 'K7FMQ3', 'act_sms_clear', 1);
    smsAnswer = () => twiml('That approval was not found or the code is no longer valid. Nothing was changed.');
    await act({ actionId: 'act_sms_clear', decision: 'allow' });
    expect((await messages()).find((m) => m.id === sid).state).toBe('pending');

    smsAnswer = () => ({ status: 401, body: '{"error":"Unauthorized"}' });
    const refused = await act({ actionId: 'act_sms_clear', decision: 'allow' });
    expect(refused.json.result).toMatchObject({ status: 401, reply: null });
    expect((await messages()).find((m) => m.id === sid).state).toBe('pending');

    smsAnswer = () => twiml('Approved. The agent may proceed.');
    await act({ actionId: 'act_sms_clear', decision: 'allow' });
    const thread = await messages();
    expect(thread.find((m) => m.id === sid)).toMatchObject({ state: 'cleared', resolvedText: 'Approved. The agent may proceed.' });
    // The phone shows DashClaw's answer as an incoming text.
    expect(thread.at(-1)).toMatchObject({ state: 'info', lines: ['Approved. The agent may proceed.'], to: PHONE_1 });
    expect(await timeline()).toContainEqual(expect.objectContaining({ kind: 'cleared', actionId: 'act_sms_clear', messageId: sid }));
  });

  it('clears the other phone when DashClaw texts it that the request was answered', async () => {
    const first = await deliver(PHONE_1, 'K7FMQ3', 'act_sms_both', 1);
    const second = await deliver(PHONE_2, 'W4XHT9', 'act_sms_both', 2);
    await act({ actionId: 'act_sms_both', decision: 'allow' });
    let thread = await messages();
    expect(thread.find((m) => m.id === first).state).toBe('cleared');
    expect(thread.find((m) => m.id === second).state).toBe('pending');

    const followUp = 'DashClaw: Approved by a phone ending 0101 (text message). No action needed here.';
    expect((await send({ To: PHONE_2, From: TWILIO_NUMBER, Body: followUp })).status).toBe(201);
    thread = await messages();
    expect(thread.find((m) => m.id === second)).toMatchObject({ state: 'cleared', resolvedText: followUp });
  });

  it('leaves two waiting requests alone when a follow up text names neither', async () => {
    const one = await deliver(PHONE_1, 'K7FMQ3', 'act_sms_one', 1);
    const two = await deliver(PHONE_1, 'W4XHT9', 'act_sms_two', 2);
    await send({ To: PHONE_1, From: TWILIO_NUMBER, Body: 'DashClaw: Denied by an operator. No action needed here.' });
    let thread = await messages();
    expect(thread.filter((m) => m.state === 'pending').map((m) => m.id)).toEqual([one, two]);

    // A follow up that names the code is not ambiguous.
    await send({ To: PHONE_1, From: TWILIO_NUMBER, Body: 'DashClaw: W4XHT9 was denied by an operator.' });
    thread = await messages();
    expect(thread.find((m) => m.id === one).state).toBe('pending');
    expect(thread.find((m) => m.id === two).state).toBe('cleared');
  });

  it('sends a typed text as is, from the phone that holds the code', async () => {
    await deliver(PHONE_2, 'W4XHT9', 'act_sms_typed', 1);
    await act({ text: 'no W4XHT9' });
    const params = new URLSearchParams(smsPosts()[0].body);
    expect(params.get('Body')).toBe('no W4XHT9');
    expect(params.get('From')).toBe(PHONE_2);
  });

  it('as intruder: a correctly signed reply from a number that is not an approver', async () => {
    await deliver(PHONE_1, 'K7FMQ3', 'act_sms_intruder', 1);
    await act({ actionId: 'act_sms_intruder', decision: 'allow', as: 'intruder' });
    const [post] = smsPosts();
    const params = new URLSearchParams(post.body);
    expect(env.SMS_APPROVER_NUMBERS.split(',')).not.toContain(params.get('From'));
    expect(params.get('Body')).toBe('YES K7FMQ3');
    expect(post.headers['x-twilio-signature']).toBe(expectedSignature(env.TWILIO_AUTH_TOKEN, CALLBACK_URL, post.body));
  });

  it('tamper wrong_phone: the code texted to one approver, sent from the other', async () => {
    await deliver(PHONE_1, 'K7FMQ3', 'act_sms_cross', 1);
    await deliver(PHONE_2, 'W4XHT9', 'act_sms_cross', 2);
    await act({ actionId: 'act_sms_cross', decision: 'allow', tamper: 'wrong_phone' });
    const [post] = smsPosts();
    const params = new URLSearchParams(post.body);
    expect(params.get('Body')).toBe('YES K7FMQ3');
    expect(params.get('From')).toBe(PHONE_2);
    expect(post.headers['x-twilio-signature']).toBe(expectedSignature(env.TWILIO_AUTH_TOKEN, CALLBACK_URL, post.body));
  });

  it('tamper bad_signature: signed with a different auth token', async () => {
    await deliver(PHONE_1, 'K7FMQ3', 'act_sms_badsig', 1);
    await act({ actionId: 'act_sms_badsig', decision: 'allow', tamper: 'bad_signature' });
    const [post] = smsPosts();
    expect(post.headers['x-twilio-signature']).toMatch(/^[A-Za-z0-9+/]{27}=$/);
    expect(post.headers['x-twilio-signature']).not.toBe(expectedSignature(env.TWILIO_AUTH_TOKEN, CALLBACK_URL, post.body));
  });

  it('tamper replay: the last real reply again, byte for byte', async () => {
    await deliver(PHONE_1, 'K7FMQ3', 'act_sms_replay', 1);
    await act({ actionId: 'act_sms_replay', decision: 'allow' });
    await act({ actionId: 'act_sms_replay', decision: 'deny', tamper: 'bad_signature' });
    const { json } = await act({ actionId: 'act_sms_replay', tamper: 'replay' });
    expect(json.ok).toBe(true);
    const [original, , replayed] = smsPosts();
    expect(replayed.body).toBe(original.body);
    expect(replayed.headers['x-twilio-signature']).toBe(original.headers['x-twilio-signature']);
    expect(replayed.headers['i-twilio-idempotency-token']).toBe(original.headers['i-twilio-idempotency-token']);
  });

  it('tamper stale: a MessageSid that was already used, correctly signed', async () => {
    await deliver(PHONE_1, 'K7FMQ3', 'act_sms_stale', 1);
    const early = await act({ actionId: 'act_sms_stale', decision: 'allow', tamper: 'stale' });
    expect(early.status).toBe(422);
    expect(early.json.error).toMatch(/no timestamp/);

    await act({ actionId: 'act_sms_stale', decision: 'allow' });
    const { json } = await act({ actionId: 'act_sms_stale', decision: 'deny', tamper: 'stale' });
    expect(json.result.note).toMatch(/no timestamp/);
    const [original, stale] = smsPosts();
    const sid = new URLSearchParams(original.body).get('MessageSid');
    const params = new URLSearchParams(stale.body);
    expect(params.get('MessageSid')).toBe(sid);
    expect(params.get('SmsSid')).toBe(sid);
    expect(params.get('Body')).toBe('NO K7FMQ3');
    expect(stale.headers['x-twilio-signature']).toBe(expectedSignature(env.TWILIO_AUTH_TOKEN, CALLBACK_URL, stale.body));
    expect(stale.headers['i-twilio-idempotency-token']).not.toBe(original.headers['i-twilio-idempotency-token']);
  });

  it('keeps every reply in the capture log', async () => {
    await deliver(PHONE_1, 'K7FMQ3', 'act_sms_capture', 1);
    await act({ actionId: 'act_sms_capture', decision: 'allow' });
    const { captures } = (await control('/_control/captures')).json;
    const reply = captures.find((c) => c.path === '/api/approval-channels/sms');
    expect(reply).toMatchObject({ channel: 'sms', method: 'POST', body: smsPosts()[0].body });
    expect(reply.headers['X-Twilio-Signature']).toBe(smsPosts()[0].headers['x-twilio-signature']);
  });

  it('says so when there is nothing to act on', async () => {
    const missing = await act({ actionId: 'act_sms_missing', decision: 'allow' });
    expect(missing.status).toBe(422);
    expect(missing.json.error).toMatch(/No text for act_sms_missing/);
    expect((await act({ decision: 'allow' })).json.error).toMatch(/No approval request is waiting/);
    expect((await act({})).json.error).toMatch(/Give a decision/);
    expect((await act({ tamper: 'replay' })).json.error).toMatch(/Nothing to replay/);
    expect(smsPosts()).toEqual([]);
  });
});
