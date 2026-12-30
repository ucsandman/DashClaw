import http from 'node:http';
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHub } from '../../scripts/mobile-acceptance/emulators/hub.mjs';

const PORT = 4021;
const ACTION = 'act_3f0c1c1e-5b1a-4f6e-9a57-0c8a1f6f2d11';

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

/** The card app/lib/approval-channels/slack.ts posts for an irreversible action. */
function approvalBlocks(actionId = ACTION) {
  const plain = (text) => ({ type: 'plain_text', text });
  const mrkdwn = (text) => ({ type: 'mrkdwn', text, verbatim: true });
  return [
    { type: 'header', text: plain('DashClaw approval needed') },
    { type: 'section', text: mrkdwn('Deletes the production database.') },
    { type: 'section', fields: [mrkdwn('*Agent*\ndeploy-bot'), mrkdwn('*Action*\ndeploy'), mrkdwn('*Risk*\n85 (irreversible)')] },
    { type: 'section', text: mrkdwn('```\npsql -c "drop database prod" &amp;&amp; rm *.log *.tmp\n```') },
    {
      type: 'actions',
      elements: [
        {
          type: 'button', action_id: 'dashclaw_approve', style: 'primary', text: plain('Approve'), value: `ap:${actionId}`,
          confirm: { title: plain('Approve this action?'), text: plain('This action cannot be undone once the agent runs it.'), confirm: plain('Approve'), deny: plain('Cancel') },
        },
        { type: 'button', action_id: 'dashclaw_deny', style: 'danger', text: plain('Deny'), value: `dn:${actionId}` },
      ],
    },
    { type: 'context', elements: [mrkdwn(actionId)] },
  ];
}

describe('Slack emulator', () => {
  let hub;
  let stub;
  let env;

  const slack = async (method, body, { token = env.SLACK_BOT_TOKEN, contentType = 'application/json; charset=utf-8' } = {}) => {
    const res = await fetch(`${hub.url}/slack/api/${method}`, {
      method: 'POST',
      headers: { connection: 'close', 'content-type': contentType, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const control = async (path, body) => {
    const res = await fetch(`${hub.url}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() };
  };
  const post = (actionId = ACTION) => slack('chat.postMessage', {
    channel: env.SLACK_APPROVAL_CHANNEL_ID, text: 'DashClaw approval needed: deploy', blocks: approvalBlocks(actionId),
  });
  const messages = async () => (await control('/_control/state?channel=slack')).data.messages;
  const expectedSignature = (entry, secret = env.SLACK_SIGNING_SECRET) => `v0=${crypto.createHmac('sha256', secret)
    .update(`v0:${entry.headers['x-slack-request-timestamp']}:${entry.body}`, 'utf8').digest('hex')}`;
  const payloadOf = (entry) => JSON.parse(new URLSearchParams(entry.body).get('payload'));

  beforeAll(async () => {
    stub = await startDashclawStub();
    hub = await createHub({ port: PORT, dashclaw: stub.url, quiet: true });
    env = (await control('/_control/env')).data;
  });

  afterAll(async () => {
    await hub.close();
    await stub.close();
  });

  beforeEach(async () => {
    await control('/_control/reset', {});
    stub.received.length = 0;
    stub.respondWith(() => ({ status: 200, body: '' }));
  });

  it('hands DashClaw the settings the Slack adapter reads', () => {
    expect(env.SLACK_BOT_TOKEN).toMatch(/^xoxb-\d+-\d+-[0-9a-f]{24}$/);
    expect(env.SLACK_SIGNING_SECRET).toMatch(/^[0-9a-f]{32}$/);
    expect(env.SLACK_APPROVAL_CHANNEL_ID).toMatch(/^C0[0-9A-F]{9}$/);
    expect(env.SLACK_TEAM_ID).toMatch(/^T0[0-9A-F]{9}$/);
    expect(env.SLACK_APPROVER_USER_IDS.split(',')).toHaveLength(2);
    expect(env.DASHCLAW_APPROVAL_CHANNEL_ORG_ID).toBe('org_default');
  });

  it('hold builds and signs the callback without delivering it, and leaves the capture log alone', async () => {
    await post();
    const { data } = await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow', hold: true });
    expect(data).toMatchObject({ ok: true, held: [{ channel: 'slack', method: 'POST' }] });
    expect(stub.received).toHaveLength(0);
    expect((await control('/_control/captures')).data.captures).toHaveLength(0);
    const [held] = data.held;
    const expected = crypto.createHmac('sha256', env.SLACK_SIGNING_SECRET)
      .update(`v0:${held.headers['X-Slack-Request-Timestamp']}:${held.body}`).digest('hex');
    expect(held.headers['X-Slack-Signature']).toBe(`v0=${expected}`);
    // The next press is delivered as usual.
    await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow' });
    expect(stub.received).toHaveLength(1);
  });

  it('accepts chat.postMessage and answers the way the Web API does', async () => {
    const { status, data } = await post();
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.channel).toBe(env.SLACK_APPROVAL_CHANNEL_ID);
    expect(data.ts).toMatch(/^\d{10}\.\d{6}$/);
    expect(data.message).toMatchObject({ type: 'message', ts: data.ts, text: 'DashClaw approval needed: deploy' });
    // Slack gives every block an id, and the click names the actions block by it.
    expect(data.message.blocks.every((block) => typeof block.block_id === 'string' && block.block_id.length > 0)).toBe(true);
    expect(data.warning).toBeUndefined();

    const timeline = (await control('/_control/timeline')).data.events;
    expect(timeline).toContainEqual(expect.objectContaining({ channel: 'slack', kind: 'delivered', actionId: ACTION, messageId: data.ts }));
  });

  it('refuses wrong credentials and bad requests with HTTP 200 and Slack error codes', async () => {
    const body = { channel: env.SLACK_APPROVAL_CHANNEL_ID, text: 'hi', blocks: approvalBlocks() };
    expect((await slack('chat.postMessage', body, { token: 'xoxb-1-2-wrong' })).data).toEqual({ ok: false, error: 'invalid_auth' });
    expect((await slack('chat.postMessage', body, { token: null })).data).toEqual({ ok: false, error: 'not_authed' });
    // The signing secret is not a bot token.
    expect((await slack('chat.postMessage', body, { token: env.SLACK_SIGNING_SECRET })).data.error).toBe('invalid_auth');
    expect((await slack('chat.postMessage', { ...body, channel: 'C0NOSUCH000' })).data).toEqual({ ok: false, error: 'channel_not_found' });
    expect((await slack('chat.postMessage', { channel: env.SLACK_APPROVAL_CHANNEL_ID })).data).toEqual({ ok: false, error: 'no_text' });
    expect((await slack('chat.postMessage', '{not json')).data).toEqual({ ok: false, error: 'invalid_json' });
    expect((await slack('chat.postMessage', body, { contentType: 'text/xml' })).data).toEqual({ ok: false, error: 'invalid_post_type' });
    expect((await slack('chat.delete', body)).data).toMatchObject({ ok: false, error: 'unknown_method' });
    expect((await slack('chat.update', { channel: env.SLACK_APPROVAL_CHANNEL_ID, ts: '1700000000.000100', text: 'x' })).data)
      .toEqual({ ok: false, error: 'message_not_found' });
    expect((await slack('chat.update', { channel: '#dashclaw-approvals', ts: '1700000000.000100', text: 'x' })).data)
      .toEqual({ ok: false, error: 'channel_not_found' });
    expect(await messages()).toEqual([]);
  });

  it('enforces the Block Kit limits a real workspace enforces', async () => {
    const tooLong = approvalBlocks();
    tooLong[3].text.text = `\`\`\`\n${'x'.repeat(3001)}\n\`\`\``;
    const { data } = await slack('chat.postMessage', { channel: env.SLACK_APPROVAL_CHANNEL_ID, text: 'x', blocks: tooLong });
    expect(data.ok).toBe(false);
    expect(data.error).toBe('invalid_blocks');
    expect(data.response_metadata.messages[0]).toContain('/blocks/3/text/text');

    const twins = approvalBlocks();
    twins[4].elements[1].action_id = 'dashclaw_approve';
    expect((await slack('chat.postMessage', { channel: env.SLACK_APPROVAL_CHANNEL_ID, text: 'x', blocks: twins })).data.error).toBe('invalid_blocks');
  });

  it('shows the message as a phone would', async () => {
    const { data } = await post();
    const [view] = await messages();
    expect(view).toMatchObject({
      id: data.ts,
      actionId: ACTION,
      state: 'pending',
      title: 'DashClaw approval needed',
      footer: ACTION,
      // The exact command, with Slack's escapes undone and nothing else touched.
      code: 'psql -c "drop database prod" && rm *.log *.tmp',
      resolvedText: null,
      clearedAt: null,
    });
    expect(view.from).toContain('#dashclaw-approvals');
    expect(view.lines).toEqual(['Deletes the production database.', 'Agent: deploy-bot', 'Action: deploy', 'Risk: 85 (irreversible)']);
    expect(view.buttons).toEqual([
      { label: 'Approve', decision: 'allow', style: 'primary', confirm: 'This action cannot be undone once the agent runs it.' },
      { label: 'Deny', decision: 'deny', style: 'danger' },
    ]);
  });

  it('sends a click as a signed block_actions request and does not clear the message itself', async () => {
    const posted = (await post()).data;
    const { status, data } = await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow' });
    expect(status).toBe(200);
    expect(data.result.status).toBe(200);

    expect(stub.received).toHaveLength(1);
    const [entry] = stub.received;
    expect(entry.method).toBe('POST');
    expect(entry.url).toBe('/api/approval-channels/slack');
    expect(entry.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(entry.body.startsWith('payload=%7B')).toBe(true);

    // Slack's scheme, checked here without any DashClaw code.
    expect(entry.headers['x-slack-signature']).toBe(expectedSignature(entry));
    expect(Math.abs(Date.now() / 1000 - Number(entry.headers['x-slack-request-timestamp']))).toBeLessThan(5);

    const payload = payloadOf(entry);
    expect(payload.type).toBe('block_actions');
    expect(payload.team.id).toBe(env.SLACK_TEAM_ID);
    expect(env.SLACK_APPROVER_USER_IDS.split(',')[0]).toBe(payload.user.id);
    expect(payload.user).toMatchObject({ username: 'ann', name: 'ann' });
    expect(payload.container).toMatchObject({ type: 'message', message_ts: posted.ts, channel_id: env.SLACK_APPROVAL_CHANNEL_ID });
    expect(payload.channel.id).toBe(env.SLACK_APPROVAL_CHANNEL_ID);
    expect(payload.message.ts).toBe(posted.ts);
    expect(payload.message.blocks).toEqual(posted.message.blocks);
    expect(typeof payload.trigger_id).toBe('string');
    expect(typeof payload.response_url).toBe('string');
    expect(typeof payload.api_app_id).toBe('string');
    // The button is the one stored in the message, value included.
    const actionsBlock = posted.message.blocks.find((block) => block.type === 'actions');
    expect(payload.actions).toHaveLength(1);
    expect(payload.actions[0]).toMatchObject({
      type: 'button', action_id: 'dashclaw_approve', value: `ap:${ACTION}`, block_id: actionsBlock.block_id,
    });
    expect(payload.actions[0].action_ts).toMatch(/^\d{10}\.\d{6}$/);

    // Only DashClaw's own chat.update may change what the person sees.
    expect((await messages())[0].state).toBe('pending');
    const captures = (await control('/_control/captures')).data.captures;
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({ channel: 'slack', path: '/api/approval-channels/slack', body: entry.body });
  });

  it('clicks Deny with the deny button, and as the second approver when asked', async () => {
    await post();
    await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'deny', as: 'bo' });
    const payload = payloadOf(stub.received[0]);
    expect(payload.actions[0]).toMatchObject({ action_id: 'dashclaw_deny', value: `dn:${ACTION}` });
    expect(payload.user.id).toBe(env.SLACK_APPROVER_USER_IDS.split(',')[1]);
  });

  it('clears the message only when DashClaw calls chat.update', async () => {
    const posted = (await post()).data;
    const approver = env.SLACK_APPROVER_USER_IDS.split(',')[0];
    const update = await slack('chat.update', {
      channel: posted.channel,
      ts: posted.ts,
      text: `Approved by <@${approver}>`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*Approved by <@${approver}>*` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: ACTION }] },
      ],
    });
    expect(update.data).toMatchObject({ ok: true, channel: posted.channel, ts: posted.ts, text: `Approved by <@${approver}>` });

    const [view] = await messages();
    expect(view).toMatchObject({ state: 'cleared', actionId: ACTION, resolvedText: 'Approved by @Ann Approver', buttons: [], title: null });
    expect(view.clearedAt).toBeGreaterThan(0);
    const kinds = (await control('/_control/timeline')).data.events.map((event) => event.kind);
    expect(kinds).toEqual(['delivered', 'cleared']);

    // The buttons are gone, so there is nothing left to tap.
    const again = await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow' });
    expect(again.status).toBe(422);
    expect(again.data.error).toContain('no pending approval message');
  });

  it('keeps a message pending when an update keeps its buttons', async () => {
    const posted = (await post()).data;
    const blocks = [...posted.message.blocks, { type: 'section', block_id: 'dashclaw_notice', text: { type: 'mrkdwn', text: 'Something went wrong.' } }];
    expect((await slack('chat.update', { channel: posted.channel, ts: posted.ts, text: 'Something went wrong.', blocks })).data.ok).toBe(true);
    const [view] = await messages();
    expect(view.state).toBe('pending');
    expect(view.lines).toContain('Something went wrong.');
  });

  it("as: 'intruder' sends a correctly signed click from someone who is not an approver", async () => {
    await post();
    await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow', as: 'intruder' });
    const [entry] = stub.received;
    expect(entry.headers['x-slack-signature']).toBe(expectedSignature(entry));
    const payload = payloadOf(entry);
    expect(payload.user.id).toMatch(/^U0[0-9A-F]{9}$/);
    expect(env.SLACK_APPROVER_USER_IDS.split(',')).not.toContain(payload.user.id);
    expect(payload.actions[0].value).toBe(`ap:${ACTION}`);
  });

  it("tamper: 'bad_signature' signs with a secret that is not the signing secret", async () => {
    await post();
    stub.respondWith(() => ({ status: 401, body: '{"error":"Unauthorized"}' }));
    const { data } = await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow', tamper: 'bad_signature' });
    const [entry] = stub.received;
    expect(entry.headers['x-slack-signature']).toMatch(/^v0=[0-9a-f]{64}$/);
    expect(entry.headers['x-slack-signature']).not.toBe(expectedSignature(entry));
    expect(data.result.status).toBe(401);
    expect(data.result.reply).toContain('HTTP 401');
  });

  it("tamper: 'stale' sends a two hour old timestamp under a valid signature", async () => {
    await post();
    await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow', tamper: 'stale' });
    const [entry] = stub.received;
    const age = Date.now() / 1000 - Number(entry.headers['x-slack-request-timestamp']);
    expect(age).toBeGreaterThan(7190);
    expect(age).toBeLessThan(7210);
    expect(entry.headers['x-slack-signature']).toBe(expectedSignature(entry));
  });

  it("tamper: 'replay' resends the last callback for the action byte for byte", async () => {
    await post();
    const nothing = await control('/_control/act', { channel: 'slack', actionId: ACTION, tamper: 'replay' });
    expect(nothing.status).toBe(422);
    expect(nothing.data.error).toContain('nothing to replay');

    await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow' });
    await control('/_control/act', { channel: 'slack', actionId: ACTION, tamper: 'replay' });
    expect(stub.received).toHaveLength(2);
    const [first, second] = stub.received;
    expect(second.body).toBe(first.body);
    expect(second.headers['x-slack-signature']).toBe(first.headers['x-slack-signature']);
    expect(second.headers['x-slack-request-timestamp']).toBe(first.headers['x-slack-request-timestamp']);
    const captures = (await control('/_control/captures')).data.captures;
    expect(captures[1].headers).toEqual(captures[0].headers);
  });

  it('signs a press on something else than the card that was sent, one difference at a time', async () => {
    const other = 'act_another_request';
    const { data: { ts } } = await post();
    const { data: { ts: otherTs } } = await post(other);
    const press = async (tamper, more = {}) => {
      stub.received.length = 0;
      expect((await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow', tamper, ...more })).status).toBe(200);
      const [entry] = stub.received;
      expect(entry.headers['x-slack-signature']).toBe(expectedSignature(entry));
      const payload = payloadOf(entry);
      expect(payload.actions[0]).toMatchObject({ action_id: 'dashclaw_approve', value: `ap:${ACTION}` });
      expect(env.SLACK_APPROVER_USER_IDS).toContain(payload.user.id);
      return payload;
    };
    const channel = env.SLACK_APPROVAL_CHANNEL_ID;

    const unsent = await press('other_message');
    expect([ts, otherTs]).not.toContain(unsent.container.message_ts);
    expect(unsent.message.ts).toBe(unsent.container.message_ts);
    expect(unsent.container.channel_id).toBe(channel);

    const elsewhere = await press('other_channel');
    expect(elsewhere.container.message_ts).toBe(ts);
    expect(elsewhere.container.channel_id).not.toBe(channel);
    expect(elsewhere.channel.id).toBe(elsewhere.container.channel_id);

    expect((await press('other_card', { card: other })).container).toMatchObject({ message_ts: otherTs, channel_id: channel });
    expect((await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow', tamper: 'other_card' })).status).toBe(422);

    const bare = await press('no_container');
    expect([bare.container, bare.message, bare.channel]).toEqual([undefined, undefined, undefined]);
  });

  it("tamper: 'missing_button' presses a button the card does not show", async () => {
    const { data: { ts } } = await slack('chat.postMessage', {
      channel: env.SLACK_APPROVAL_CHANNEL_ID, text: `Full review required: ${ACTION}`,
      blocks: approvalBlocks(ACTION).filter((block) => block.type !== 'actions'),
    });
    expect((await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow' })).status).toBe(422);
    await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow', tamper: 'missing_button' });
    const [entry] = stub.received;
    expect(entry.headers['x-slack-signature']).toBe(expectedSignature(entry));
    expect(payloadOf(entry)).toMatchObject({ container: { message_ts: ts }, actions: [{ value: `ap:${ACTION}` }] });
  });

  it('says so when there is nothing to act on or the request makes no sense', async () => {
    const empty = await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow' });
    expect(empty.status).toBe(422);
    expect(empty.data.error).toContain(`no pending approval message for action ${ACTION}`);
    await post();
    expect((await control('/_control/act', { channel: 'slack', actionId: ACTION })).data.error).toContain('decision must be');
    expect((await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow', tamper: 'nope' })).data.error).toContain('tamper mode');
    expect((await control('/_control/act', { channel: 'slack', actionId: ACTION, decision: 'allow', as: 'nobody' })).data.error).toContain('no member');
    expect(stub.received).toHaveLength(0);
  });
});
