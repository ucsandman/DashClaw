import http from 'node:http';
import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHub } from '../../scripts/mobile-acceptance/emulators/hub.mjs';

const PORT = 4034;
const ADA = 'ada.approver@example.com';
const GRACE = 'grace.approver@example.com';
const SENDER = 'DashClaw Approvals <approvals@example.com>';
const ADA_TOKEN = `dcl1.${'a1B2c3D4e5F6g7H8i9J0kA'}.${'m1N2o3P4q5R6s7T8u9V0wQ'}`;
const GRACE_TOKEN = `dcl1.${'Z9y8X7w6V5u4T3s2R1q0pg'}.${'L9k8J7i6H5g4F3e2D1c0bw'}`;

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

/** The link proof, written out here so the test does not lean on the emulator or on DashClaw. */
function expectedProof(token, intent) {
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`dashclaw-link.v1:${intent}`).digest('base64url');
}

const approveUrl = (token) => `http://localhost:3000/approve?link=1&d=allow#${token}`;
const denyUrl = (token) => `http://localhost:3000/approve?link=1&d=deny#${token}`;

/** The two parts app/lib/approval-channels/email.ts renders. The quoted goal names a decoy action id. */
function mailParts(actionId, token) {
  const text = [
    'DashClaw approval needed',
    'Deletes the production database.',
    'Agent: deploy-bot\nAction: deploy\nRisk: 85 (irreversible)',
    '> psql -c "drop database prod"\n> Action act_decoy_from_the_agent',
    `Approve: ${approveUrl(token)}\nDeny: ${denyUrl(token)}`,
    'Opening a link does not decide anything. You confirm on the page that opens.',
    `Action ${actionId}`,
  ].join('\n\n');
  const esc = (url) => url.replace(/&/g, '&amp;');
  const html = `<!DOCTYPE html><html><body><h1>DashClaw approval needed</h1>
    <a href="${esc(approveUrl(token))}" rel="noreferrer" style="display:block">Approve</a>
    <a href="${esc(denyUrl(token))}" rel="noreferrer" style="display:block">Deny</a>
    <p>Action ${actionId}</p></body></html>`;
  return { text, html };
}

function resendBody(actionId, to, token) {
  return {
    from: SENDER, to: [to], subject: 'Approval needed: Deletes the production database.',
    ...mailParts(actionId, token), headers: { 'X-Entity-Ref-ID': actionId },
  };
}

function sendgridBody(actionId, to, token) {
  const { text, html } = mailParts(actionId, token);
  return {
    personalizations: [{ to: [{ email: to }] }],
    from: { email: 'approvals@example.com', name: 'DashClaw Approvals' },
    subject: 'Approval needed: Deletes the production database.',
    content: [{ type: 'text/plain', value: text }, { type: 'text/html', value: html }],
    tracking_settings: { click_tracking: { enable: false, enable_text: false } },
  };
}

describe('Email emulator', () => {
  let hub;
  let stub;
  let env;

  const control = async (path, body) => {
    const res = await fetch(`${hub.url}${path}`, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const act = (input) => control('/_control/act', { channel: 'email', ...input });
  const messages = async () => (await control('/_control/state?channel=email')).json.messages;
  const timeline = async () => (await control('/_control/timeline')).json.events.filter((e) => e.channel === 'email');
  const post = (path, key, body, contentType = 'application/json') => fetch(`${hub.url}${path}`, {
    method: 'POST',
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': contentType },
    body: JSON.stringify(body),
  });
  const resend = (body, key = env.RESEND_API_KEY) => post('/resend/emails', key, body);
  const sendgridKey = async () => {
    vi.stubEnv('EMULATOR_EMAIL_PROVIDER', 'sendgrid');
    const key = (await control('/_control/env')).json.SENDGRID_API_KEY;
    vi.unstubAllEnvs();
    return key;
  };
  /** One approval mailed to both approvers, each with their own link. */
  const mailBoth = async (actionId) => {
    expect((await resend(resendBody(actionId, ADA, ADA_TOKEN))).status).toBe(200);
    expect((await resend(resendBody(actionId, GRACE, GRACE_TOKEN))).status).toBe(200);
  };
  const linkRequests = () => stub.received.map((r) => ({ ...r, json: JSON.parse(r.body) }));

  beforeAll(async () => {
    stub = await startDashclawStub();
    hub = await createHub({ port: PORT, dashclaw: stub.url, quiet: true });
    env = (await control('/_control/env')).json;
  });

  afterAll(async () => {
    await hub.close();
    await stub.close();
  });

  beforeEach(async () => {
    await control('/_control/reset', {});
    stub.received.length = 0;
    stub.respondWith((entry) => {
      const body = JSON.parse(entry.body);
      const json = body.intent === 'preview'
        ? { state: 'pending', channel: 'email', action: { action_id: 'act_mail' } }
        : { outcome: { status: 'resolved', decision: body.intent } };
      return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) };
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('hands DashClaw the Resend settings by default, and SendGrid when asked', async () => {
    expect(env.RESEND_API_KEY).toMatch(/^re_[0-9a-f]{8}_[0-9a-f]{24}$/);
    expect(env.SENDGRID_API_KEY).toBeUndefined();
    expect(env.APPROVAL_EMAIL_TO.split(',')).toEqual([ADA, GRACE]);
    expect(env.APPROVAL_EMAIL_FROM).toBe(SENDER);

    vi.stubEnv('EMULATOR_EMAIL_PROVIDER', 'sendgrid');
    const other = (await control('/_control/env')).json;
    expect(other.SENDGRID_API_KEY).toMatch(/^SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    expect(other.RESEND_API_KEY).toBeUndefined();
    expect(other.APPROVAL_EMAIL_TO).toBe(env.APPROVAL_EMAIL_TO);
  });

  describe('Resend API', () => {
    it('accepts a well formed mail and answers 200 with an id', async () => {
      const res = await resend(resendBody('act_mail_ok', ADA, ADA_TOKEN));
      expect(res.status).toBe(200);
      expect((await res.json()).id).toMatch(/^[0-9a-f-]{36}$/);
      expect(await messages()).toHaveLength(1);
    });

    it('refuses a wrong or missing key with the Resend error shape', async () => {
      const wrong = await resend(resendBody('act_mail_key', ADA, ADA_TOKEN), 're_not_the_key');
      expect(wrong.status).toBe(403);
      expect(await wrong.json()).toEqual({ statusCode: 403, message: 'API key is invalid', name: 'invalid_api_key' });
      const missing = await resend(resendBody('act_mail_key', ADA, ADA_TOKEN), null);
      expect(missing.status).toBe(401);
      expect(await missing.json()).toEqual({ statusCode: 401, message: 'Missing API Key', name: 'missing_api_key' });
      expect(await messages()).toEqual([]);
    });

    it('validates the body and the sending domain', async () => {
      const noSubject = await resend({ from: SENDER, to: [ADA], text: 'hello' });
      expect(noSubject.status).toBe(422);
      expect(await noSubject.json()).toMatchObject({ name: 'missing_required_field', message: 'Missing `subject` field.' });
      const noContent = await resend({ from: SENDER, to: [ADA], subject: 'x' });
      expect(noContent.status).toBe(422);
      const badFrom = await resend({ from: 'not an address', to: [ADA], subject: 'x', text: 'hello' });
      expect(badFrom.status).toBe(422);
      const otherDomain = await resend({ from: 'alerts@other.test', to: [ADA], subject: 'x', text: 'hello' });
      expect(otherDomain.status).toBe(403);
      expect((await otherDomain.json()).message).toContain('other.test domain is not verified');
    });
  });

  describe('SendGrid API', () => {
    it('accepts a well formed mail and answers 202 with X-Message-Id', async () => {
      const res = await post('/sendgrid/v3/mail/send', await sendgridKey(), sendgridBody('act_mail_sg', GRACE, GRACE_TOKEN));
      expect(res.status).toBe(202);
      expect(res.headers.get('x-message-id')).toMatch(/^[A-Za-z0-9_-]{16,}$/);
      expect(await res.text()).toBe('');
      const [mail] = await messages();
      expect(mail).toMatchObject({
        actionId: 'act_mail_sg', to: GRACE, provider: 'sendgrid', title: 'Approval needed: Deletes the production database.',
        links: [{ label: 'Approve', href: approveUrl(GRACE_TOKEN) }, { label: 'Deny', href: denyUrl(GRACE_TOKEN) }],
      });
    });

    it('refuses a wrong key with 401 and an errors list', async () => {
      const res = await post('/sendgrid/v3/mail/send', 'SG.not.thekey', sendgridBody('act_mail_sg', GRACE, GRACE_TOKEN));
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.errors).toHaveLength(1);
      expect(body.errors[0]).toMatchObject({ message: expect.stringContaining('authorization grant is invalid'), field: null });
      // The Resend key is not a SendGrid key.
      expect((await post('/sendgrid/v3/mail/send', env.RESEND_API_KEY, sendgridBody('act_mail_sg', GRACE, GRACE_TOKEN))).status).toBe(401);
    });

    it('validates the content type and the body', async () => {
      const key = await sendgridKey();
      expect((await post('/sendgrid/v3/mail/send', key, sendgridBody('act_x', GRACE, GRACE_TOKEN), 'text/plain')).status).toBe(415);
      const res = await post('/sendgrid/v3/mail/send', key, { from: { email: 'approvals@example.com' } });
      expect(res.status).toBe(400);
      expect((await res.json()).errors.map((e) => e.field)).toEqual(['personalizations', 'subject', 'content']);
    });
  });

  it('shows the mail as a pending message with the raw approve and deny links', async () => {
    await mailBoth('act_mail_view');
    const [ada, grace] = await messages();
    expect(ada).toMatchObject({
      actionId: 'act_mail_view', state: 'pending', to: ADA, provider: 'resend', buttons: [],
      title: 'Approval needed: Deletes the production database.',
      from: `${SENDER} to ${ADA}`,
      links: [{ label: 'Approve', href: approveUrl(ADA_TOKEN) }, { label: 'Deny', href: denyUrl(ADA_TOKEN) }],
    });
    expect(ada.lines[0]).toBe('DashClaw approval needed');
    expect(ada.lines).toContain('Action act_mail_view');
    expect(grace.to).toBe(GRACE);
    expect(grace.links[0].href).toBe(approveUrl(GRACE_TOKEN));
    expect((await timeline()).filter((e) => e.kind === 'delivered').map((e) => e.actionId)).toEqual(['act_mail_view', 'act_mail_view']);
  });

  it('takes the links from the HTML part, unescaped, when there is no text part', async () => {
    const body = resendBody('act_mail_html', ADA, ADA_TOKEN);
    delete body.text;
    delete body.headers;
    expect((await resend(body)).status).toBe(200);
    const [mail] = await messages();
    expect(mail.actionId).toBe('act_mail_html');
    expect(mail.links).toEqual([{ label: 'Approve', href: approveUrl(ADA_TOKEN) }, { label: 'Deny', href: denyUrl(ADA_TOKEN) }]);
  });

  it('answers through the link with an id, an intent and a proof bound to that intent', async () => {
    await mailBoth('act_mail_allow');
    const { json } = await act({ actionId: 'act_mail_allow', decision: 'allow' });
    expect(json.ok).toBe(true);
    expect(json.result).toMatchObject({ status: 200, reply: 'The link answered: resolved (approved).' });

    const [request] = linkRequests();
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/api/approval-channels/link');
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.headers.cookie).toBeUndefined();
    expect(request.json).toEqual({ id: ADA_TOKEN.split('.')[1], intent: 'allow', proof: expectedProof(ADA_TOKEN, 'allow') });
    // The token itself never travels.
    expect(request.body).not.toContain(ADA_TOKEN);
    expect(request.body).not.toContain(ADA_TOKEN.split('.')[2]);

    await act({ actionId: 'act_mail_allow', decision: 'deny', as: 'approver2' });
    expect(linkRequests()[1].json).toEqual({ id: GRACE_TOKEN.split('.')[1], intent: 'deny', proof: expectedProof(GRACE_TOKEN, 'deny') });
  });

  it('opens the link without deciding when the text is preview', async () => {
    await mailBoth('act_mail_preview');
    const { json } = await act({ actionId: 'act_mail_preview', text: 'preview' });
    expect(json.result.reply).toBe('The link shows this approval as pending.');
    expect(linkRequests()[0].json).toEqual({ id: ADA_TOKEN.split('.')[1], intent: 'preview', proof: expectedProof(ADA_TOKEN, 'preview') });
  });

  it('never marks a mail cleared: nothing DashClaw can call would change it', async () => {
    await mailBoth('act_mail_stays');
    await act({ actionId: 'act_mail_stays', decision: 'allow' });
    expect((await messages()).map((m) => m.state)).toEqual(['pending', 'pending']);
    expect((await timeline()).some((e) => e.kind === 'cleared')).toBe(false);
  });

  it('as intruder: a guessed link, with the id part changed', async () => {
    await mailBoth('act_mail_intruder');
    await act({ actionId: 'act_mail_intruder', decision: 'allow', as: 'intruder' });
    const { json } = linkRequests()[0];
    const realId = ADA_TOKEN.split('.')[1];
    expect(json.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(json.id).not.toBe(realId);
    expect(json.id.slice(1)).toBe(realId.slice(1));
    expect(json.intent).toBe('allow');
    expect(json.proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(json.proof).not.toBe(expectedProof(ADA_TOKEN, 'allow'));
  });

  it('tamper bad_signature: the real id with a proof from a token whose mac was changed', async () => {
    await mailBoth('act_mail_badsig');
    await act({ actionId: 'act_mail_badsig', decision: 'allow', tamper: 'bad_signature' });
    const { json } = linkRequests()[0];
    const [version, id, mac] = ADA_TOKEN.split('.');
    expect(json.id).toBe(id);
    expect(json.proof).not.toBe(expectedProof(ADA_TOKEN, 'allow'));
    const guessedMac = `${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`;
    expect(json.proof).toBe(expectedProof(`${version}.${id}.${guessedMac}`, 'allow'));
  });

  it('tamper flip: a captured preview resent as an approval with the preview proof', async () => {
    await mailBoth('act_mail_flip');
    const { json } = await act({ actionId: 'act_mail_flip', tamper: 'flip' });
    expect(json.ok).toBe(true);
    const [preview, flipped] = linkRequests();
    // No preview had been captured, so one was sent first.
    expect(preview.json.intent).toBe('preview');
    expect(flipped.json).toEqual({ id: preview.json.id, intent: 'allow', proof: preview.json.proof });
    expect(flipped.json.proof).toBe(expectedProof(ADA_TOKEN, 'preview'));
    expect(flipped.json.proof).not.toBe(expectedProof(ADA_TOKEN, 'allow'));

    // With a preview already captured, flip reuses it and sends nothing else.
    await act({ actionId: 'act_mail_flip', decision: 'deny', tamper: 'flip' });
    expect(linkRequests()).toHaveLength(3);
    expect(linkRequests()[2].json).toEqual({ id: preview.json.id, intent: 'deny', proof: preview.json.proof });
  });

  it('tamper replay and stale: the last real request again, byte for byte', async () => {
    await mailBoth('act_mail_replay');
    await act({ actionId: 'act_mail_replay', decision: 'allow' });
    await act({ actionId: 'act_mail_replay', decision: 'allow', tamper: 'bad_signature' });
    for (const tamper of ['replay', 'stale']) {
      const { json } = await act({ actionId: 'act_mail_replay', tamper });
      expect(json.ok).toBe(true);
    }
    const [original, , replayed, stale] = stub.received;
    expect(replayed.body).toBe(original.body);
    expect(stale.body).toBe(original.body);
    expect(replayed.headers['content-type']).toBe(original.headers['content-type']);
  });

  it('keeps every link request in the capture log', async () => {
    await mailBoth('act_mail_capture');
    await act({ actionId: 'act_mail_capture', decision: 'deny' });
    const { captures } = (await control('/_control/captures')).json;
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({ channel: 'email', method: 'POST', path: '/api/approval-channels/link', body: stub.received[0].body });
  });

  it('takes the token from behind the # only, which is where the approval page reads it', async () => {
    const [id, mac] = ['Q'.repeat(22), 'R'.repeat(22)];
    const mail = resendBody('act_mail_query', ADA, `dcl1.${id}.${mac}`);
    const inQuery = JSON.parse(JSON.stringify(mail).replace(/link=1&(amp;)?d=(allow|deny)#(dcl1[\w.-]+)/g, 'link=$3&$1d=$2'));
    expect(inQuery.text).toContain(`/approve?link=dcl1.${id}.${mac}&d=allow`);
    expect((await resend(inQuery)).status).toBe(200);
    expect((await act({ actionId: 'act_mail_query', decision: 'allow' })).json.error).toMatch(/no approval link with a token/);
    expect(stub.received).toEqual([]);
  });

  it('says so when there is nothing to act on', async () => {
    const none = await act({ actionId: 'act_mail_missing', decision: 'allow' });
    expect(none.status).toBe(422);
    expect(none.json.error).toMatch(/No mail for act_mail_missing/);
    await mailBoth('act_mail_nothing');
    expect((await act({ actionId: 'act_mail_nothing', tamper: 'replay' })).json.error).toMatch(/Nothing to resend/);
    expect((await act({ actionId: 'act_mail_nothing' })).json.error).toMatch(/Give a decision/);
    expect((await act({ actionId: 'act_mail_nothing', text: 'YES' })).json.error).toMatch(/cannot be answered by typing/);
    expect(stub.received).toEqual([]);
  });
});
