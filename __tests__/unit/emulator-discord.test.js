import http from 'node:http';
import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApprovalContent } from '../../app/lib/approval-channels/message';
import { buildEmbedPayload } from '../../app/lib/discordApprovals';
import { createHub } from '../../scripts/mobile-acceptance/emulators/hub.mjs';

const PORT = 4024;
const ACTION = 'act_2a4c6e8f-1b3d-4f5a-8c7e-9d0b1a2c3e4f';
const UNAUTHORIZED = { message: '401: Unauthorized', code: 0 };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A stand in for DashClaw that keeps what the emulator sends it. */
function startDashclawStub() {
  const received = [];
  let respond = () => ({ status: 200, body: '{"type":6}' });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      received.push(entry);
      const out = await respond(entry);
      res.writeHead(out.status ?? 200, out.headers ?? { 'content-type': 'application/json' });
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

/** The DM app/lib/discordApprovals.ts sends, built by it, so the emulator is held to the real wording. */
function approvalMessage(actionId = ACTION, { full = true } = {}) {
  const action = {
    action_id: actionId, agent_id: 'deploy-bot', action_type: 'deploy', risk_score: 85, reversible: 0,
    declared_goal: 'Bash: rm -rf /tmp/build',
  };
  return buildEmbedPayload(action, undefined, full ? { full: { content: buildApprovalContent(action), answerable: true } } : {});
}

describe('Discord emulator', () => {
  let hub;
  let stub;
  let env;
  let dmChannel;

  const rest = async (method, path, body, { authorization = `Bot ${env.DISCORD_BOT_TOKEN}` } = {}) => {
    const res = await fetch(`${hub.url}/discord/api/v10${path}`, {
      method,
      headers: { connection: 'close', 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  };
  const control = async (path, body) => {
    const res = await fetch(`${hub.url}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() };
  };
  const send = (actionId = ACTION, options) => rest('POST', `/channels/${dmChannel}/messages`, approvalMessage(actionId, options));
  const messages = async () => (await control('/_control/state?channel=discord')).data.messages;
  const click = (extra = {}) => control('/_control/act', { channel: 'discord', actionId: ACTION, decision: 'allow', ...extra });
  const editOriginal = (interaction, body) => rest(
    'PATCH', `/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, body, { authorization: null },
  );

  /** Ed25519 over timestamp + raw body, checked with node:crypto and the public key from env. No DashClaw code involved. */
  const signatureValid = (entry) => {
    const key = crypto.createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(env.DISCORD_PUBLIC_KEY, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(
      null,
      Buffer.from(entry.headers['x-signature-timestamp'] + entry.body, 'utf8'),
      key,
      Buffer.from(entry.headers['x-signature-ed25519'], 'hex'),
    );
  };

  beforeAll(async () => {
    stub = await startDashclawStub();
    hub = await createHub({ port: PORT, dashclaw: stub.url, quiet: true });
    env = (await control('/_control/env')).data;
    dmChannel = (await rest('POST', '/users/@me/channels', { recipient_id: env.DISCORD_APPROVER_USER_ID })).data.id;
  });

  afterAll(async () => {
    await hub.close();
    await stub.close();
  });

  beforeEach(async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
    await control('/_control/reset', {});
    stub.received.length = 0;
    stub.respondWith(() => ({ status: 200, body: '{"type":6}' }));
  });

  afterEach(() => {
    delete process.env.EMULATOR_DISCORD_ACK_DEADLINE_MS;
  });

  it('hands DashClaw the env the sender and the interactions route read', () => {
    expect(env.DISCORD_PUBLIC_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(env.DISCORD_BOT_TOKEN).toMatch(/^[A-Za-z0-9+/]+\.[A-Za-z0-9]{6}\.[0-9a-f]{38}$/);
    expect(env.DISCORD_APPROVER_USER_ID).toMatch(/^\d{17,20}$/);
    expect(env.DISCORD_APPROVER_ORG_ID).toBe('org_default');
  });

  it('opens a DM with the approver and refuses a wrong bot token', async () => {
    const dm = await rest('POST', '/users/@me/channels', { recipient_id: env.DISCORD_APPROVER_USER_ID });
    expect(dm.status).toBe(200);
    expect(dm.data).toMatchObject({ id: dmChannel, type: 1, recipients: [{ id: env.DISCORD_APPROVER_USER_ID }] });

    for (const authorization of [null, 'Bot wrong.token.value', `Bearer ${env.DISCORD_BOT_TOKEN}`, env.DISCORD_BOT_TOKEN]) {
      const refused = await rest('POST', '/users/@me/channels', { recipient_id: env.DISCORD_APPROVER_USER_ID }, { authorization });
      expect(refused.status).toBe(401);
      expect(refused.data).toEqual(UNAUTHORIZED);
    }
    expect((await rest('POST', `/channels/${dmChannel}/messages`, approvalMessage(), { authorization: 'Bot nope' })).data).toEqual(UNAUTHORIZED);

    const stranger = await rest('POST', '/users/@me/channels', { recipient_id: '123456789012345678' });
    expect(stranger.status).toBe(400);
    expect(stranger.data).toEqual({ message: 'Invalid Recipient(s)', code: 50033 });
    const malformed = await rest('POST', '/users/@me/channels', { recipient_id: 'ann' });
    expect(malformed.data).toMatchObject({ message: 'Invalid Form Body', code: 50035 });
    expect(malformed.data.errors.recipient_id._errors[0].code).toBe('NUMBER_TYPE_COERCE');
  });

  it('creates a message and returns the Message object Discord returns', async () => {
    const { status, data } = await send();
    expect(status).toBe(200);
    expect(data.id).toMatch(/^\d{17,20}$/);
    expect(data).toMatchObject({ channel_id: dmChannel, content: '', author: { bot: true }, edited_timestamp: null });
    expect(data.embeds[0]).toMatchObject({ type: 'rich', title: 'DashClaw approval needed', footer: { text: ACTION } });
    expect(data.components[0].components.map((button) => button.custom_id)).toEqual([`ap:${ACTION}`, `dn:${ACTION}`, undefined]);
    // Discord numbers the components of a message.
    expect(data.components[0].components.every((button) => Number.isInteger(button.id))).toBe(true);

    const timeline = (await control('/_control/timeline')).data.events;
    expect(timeline).toContainEqual(expect.objectContaining({ channel: 'discord', kind: 'delivered', actionId: ACTION, messageId: data.id }));
  });

  it('refuses messages Discord refuses, with its error shapes', async () => {
    expect((await rest('POST', '/channels/123456789012345678/messages', approvalMessage())).data).toEqual({ message: 'Unknown Channel', code: 10003 });
    expect((await rest('POST', `/channels/${dmChannel}/messages`, {})).data).toEqual({ message: 'Cannot send an empty message', code: 50006 });
    expect((await rest('POST', `/channels/${dmChannel}/messages`, '{nope')).data).toEqual({ message: 'The request body contains invalid JSON.', code: 50109 });

    const long = approvalMessage();
    long.embeds[0].fields[3].value = 'x'.repeat(1025);
    const tooLong = await rest('POST', `/channels/${dmChannel}/messages`, long);
    expect(tooLong.status).toBe(400);
    expect(tooLong.data).toMatchObject({ message: 'Invalid Form Body', code: 50035 });
    expect(tooLong.data.errors.embeds['0'].fields['3'].value._errors[0]).toEqual({ code: 'BASE_TYPE_MAX_LENGTH', message: 'Must be 1024 or fewer in length.' });

    // Each part fits, the embed as a whole does not.
    const heavy = approvalMessage();
    heavy.embeds[0].description = 'd'.repeat(4096);
    heavy.embeds[0].fields = [1, 2].map((n) => ({ name: `Part ${n}`, value: 'v'.repeat(1024), inline: false }));
    expect((await rest('POST', `/channels/${dmChannel}/messages`, heavy)).data.errors.embeds._errors[0].code).toBe('MAX_EMBED_SIZE_EXCEEDED');

    const twins = approvalMessage();
    twins.components[0].components[1].custom_id = `ap:${ACTION}`;
    expect((await rest('POST', `/channels/${dmChannel}/messages`, twins)).data.code).toBe(50035);

    expect((await rest('PATCH', `/channels/${dmChannel}/messages/123456789012345678`, { content: 'x' })).data).toEqual({ message: 'Unknown Message', code: 10008 });
    expect(await messages()).toEqual([]);
  });

  it('shows the message as a phone would', async () => {
    const { data } = await send();
    const [view] = await messages();
    expect(view).toMatchObject({
      id: data.id,
      actionId: ACTION,
      state: 'pending',
      title: 'DashClaw approval needed',
      lines: ['Removes "/tmp/build" in a temporary folder and everything in it (rm).', 'Deleted files do not go to the Recycle Bin.', 'This is the agent\'s own description. No command was recorded.', 'Agent: deploy-bot', 'Action: deploy', 'Risk score: 85, irreversible'],
      code: 'Bash: rm -rf /tmp/build',
      footer: ACTION,
      buttons: [{ label: 'Approve', decision: 'allow', style: 'primary' }, { label: 'Deny', decision: 'deny', style: 'danger' }],
      links: [{ label: 'Review in DashClaw', href: `https://dashclaw.example/approvals#approval-${ACTION}` }],
      resolvedText: null,
    });
    expect(view.from).toBe('Direct message from DashClaw to Ann Approver');
  });

  it('shows a request that needs a full review as a notice with a link and nothing to click', async () => {
    await send(ACTION, { full: false });
    const [view] = await messages();
    expect(view).toMatchObject({
      actionId: ACTION, state: 'info', title: 'DashClaw approval needed', code: null, footer: ACTION, buttons: [],
      links: [{ label: 'Review in DashClaw', href: `https://dashclaw.example/approvals#approval-${ACTION}` }],
    });
    expect(view.lines).toContain('Full review required in DashClaw.');
    expect((await click()).status).toBe(422);
    expect(stub.received).toHaveLength(0);
  });

  it('sends a click as a signed type 3 interaction', async () => {
    const sent = (await send()).data;
    const first = await click();
    expect(first.data.result).toMatchObject({ status: 200 });
    expect(first.data.result.reply).toBeUndefined();

    const [entry] = stub.received;
    expect(entry.method).toBe('POST');
    expect(entry.url).toBe('/api/discord/interactions');
    expect(entry.headers['x-signature-ed25519']).toMatch(/^[0-9a-f]{128}$/);
    expect(Math.abs(Date.now() / 1000 - Number(entry.headers['x-signature-timestamp']))).toBeLessThan(5);
    expect(signatureValid(entry)).toBe(true);

    const interaction = JSON.parse(entry.body);
    expect(interaction).toMatchObject({
      type: 3,
      version: 1,
      channel_id: dmChannel,
      // A click in a DM names the person in `user`, not in `member`.
      user: { id: env.DISCORD_APPROVER_USER_ID },
      message: { id: sent.id, channel_id: dmChannel },
      // Exactly the custom_id of the stored button.
      data: { custom_id: `ap:${ACTION}`, component_type: 2 },
    });
    expect(interaction.member).toBeUndefined();
    expect(interaction.id).toMatch(/^\d{17,20}$/);
    expect(interaction.application_id).toMatch(/^\d{17,20}$/);
    expect(interaction.token.length).toBeGreaterThan(40);
    expect(interaction.message.components).toEqual(sent.components);

    await control('/_control/act', { channel: 'discord', messageId: sent.id, decision: 'deny' });
    const second = JSON.parse(stub.received[1].body);
    expect(second.data.custom_id).toBe(`dn:${ACTION}`);
    expect(second.id).not.toBe(interaction.id);
    expect(second.token).not.toBe(interaction.token);

    // A type 6 answer acknowledges and changes nothing on screen.
    expect((await messages())[0].state).toBe('pending');
  });

  it('applies the @original edit DashClaw sends after a type 6 answer', async () => {
    await send();
    await click();
    const interaction = JSON.parse(stub.received[0].body);
    const edit = await editOriginal(interaction, { content: 'This approval is closed. View the outcome in DashClaw.', components: [] });
    expect(edit.status).toBe(200);
    expect(edit.data.components).toEqual([]);
    // Fields left out of a PATCH stay as they were.
    expect(edit.data.embeds).toHaveLength(1);

    const [view] = await messages();
    expect(view).toMatchObject({ state: 'cleared', actionId: ACTION, resolvedText: 'This approval is closed. View the outcome in DashClaw.', buttons: [], title: null });
    expect(view.clearedAt).toBeGreaterThan(0);
    expect((await control('/_control/timeline')).data.events.map((event) => event.kind)).toEqual(['delivered', 'callback', 'cleared']);

    expect((await editOriginal({ ...interaction, token: 'made-up' }, { content: 'x' })).data).toEqual({ message: 'Invalid Webhook Token', code: 50027 });
    expect((await editOriginal({ ...interaction, application_id: '1' }, { content: 'x' })).data).toEqual({ message: 'Unknown Webhook', code: 10015 });
    const again = await click();
    expect(again.status).toBe(422);
    expect(again.data.error).toContain('no pending approval message');
  });

  it('lets an @original edit that races the answer wait for it', async () => {
    await send();
    let early;
    stub.respondWith(async (entry) => {
      // DashClaw's follow up leaves before the emulator has read the answer to the click.
      early = editOriginal(JSON.parse(entry.body), { content: 'DENIED', components: [] });
      await sleep(60);
      return { status: 200, body: '{"type":6}' };
    });
    await click({ decision: 'deny' });
    expect((await early).status).toBe(200);
    expect((await messages())[0]).toMatchObject({ state: 'cleared', resolvedText: 'DENIED' });
  });

  it('applies a type 7 answer to the message and a type 4 answer as a reply', async () => {
    await send();
    await send('act_second');
    stub.respondWith(() => ({ status: 200, body: JSON.stringify({ type: 7, data: { content: 'Approved by Ann', embeds: [], components: [] } }) }));
    await click();
    stub.respondWith(() => ({ status: 200, body: JSON.stringify({ type: 4, data: { content: 'That approval already expired.', flags: 64 } }) }));
    await click({ actionId: 'act_second' });

    const views = await messages();
    expect(views.map((view) => [view.actionId, view.state])).toEqual([[ACTION, 'cleared'], ['act_second', 'pending'], ['act_second', 'info']]);
    expect(views[0].resolvedText).toBe('Approved by Ann');
    expect(views[2]).toMatchObject({ title: 'That approval already expired.', buttons: [] });
    expect(views[2].from).toContain('only you can see this');
  });

  it('shows "This interaction failed" for a refusal, a wrong answer or a slow one, and kills the token', async () => {
    await send();
    stub.respondWith(() => ({ status: 401, body: '{"error":"invalid request signature"}' }));
    const refused = await click();
    expect(refused.data.result).toMatchObject({ status: 401, reply: 'This interaction failed' });
    expect(refused.data.result.failure).toContain('HTTP 401');
    expect((await editOriginal(JSON.parse(stub.received[0].body), { content: 'x' })).data).toEqual({ message: 'Unknown Webhook', code: 10015 });

    // A PONG only answers a PING.
    stub.respondWith(() => ({ status: 200, body: '{"type":1}' }));
    expect((await click()).data.result.reply).toBe('This interaction failed');
    stub.respondWith(() => ({ status: 200, body: 'ok' }));
    expect((await click()).data.result.reply).toBe('This interaction failed');

    process.env.EMULATOR_DISCORD_ACK_DEADLINE_MS = '40';
    stub.respondWith(async () => { await sleep(120); return { status: 200, body: '{"type":6}' }; });
    const slow = await click();
    expect(slow.data.result.reply).toBe('This interaction failed');
    expect(slow.data.result.failure).toContain('Discord allows 40 ms');
    expect((await editOriginal(JSON.parse(stub.received.at(-1).body), { content: 'x', components: [] })).status).toBe(404);
    expect((await messages())[0].state).toBe('pending');
  });

  it('clears the message when DashClaw edits it by channel and message id', async () => {
    const sent = (await send()).data;
    const text = 'Approved in DashClaw.';
    const edit = await rest('PATCH', `/channels/${dmChannel}/messages/${sent.id}`, { content: text, embeds: [], components: [] });
    expect(edit.status).toBe(200);
    expect(edit.data).toMatchObject({ id: sent.id, content: text, embeds: [], components: [] });
    expect(edit.data.edited_timestamp).not.toBeNull();
    expect((await messages())[0]).toMatchObject({ state: 'cleared', resolvedText: text, lines: [], buttons: [] });
    expect((await rest('PATCH', `/channels/${dmChannel}/messages/${sent.id}`, { content: '', embeds: [], components: [] })).data.code).toBe(50006);
  });

  it("as: 'intruder' sends a correctly signed click from another user", async () => {
    await send();
    stub.respondWith(() => ({ status: 401, body: '{}' }));
    await click({ as: 'intruder' });
    const [entry] = stub.received;
    expect(signatureValid(entry)).toBe(true);
    const interaction = JSON.parse(entry.body);
    expect(interaction.user.id).toMatch(/^\d{17,20}$/);
    expect(interaction.user.id).not.toBe(env.DISCORD_APPROVER_USER_ID);
    expect(interaction.data.custom_id).toBe(`ap:${ACTION}`);
  });

  it("tamper: 'bad_signature' signs with a key that is not the application key", async () => {
    await send();
    stub.respondWith(() => ({ status: 401, body: '{}' }));
    await click({ tamper: 'bad_signature' });
    const [entry] = stub.received;
    expect(entry.headers['x-signature-ed25519']).toMatch(/^[0-9a-f]{128}$/);
    expect(signatureValid(entry)).toBe(false);
    expect(JSON.parse(entry.body).user.id).toBe(env.DISCORD_APPROVER_USER_ID);
  });

  it("tamper: 'stale' sends a two hour old timestamp under a valid signature", async () => {
    await send();
    await click({ tamper: 'stale' });
    const [entry] = stub.received;
    const age = Date.now() / 1000 - Number(entry.headers['x-signature-timestamp']);
    expect(age).toBeGreaterThan(7190);
    expect(age).toBeLessThan(7210);
    expect(signatureValid(entry)).toBe(true);
  });

  it("tamper: 'missing_button' signs a click on a button the message does not show", async () => {
    await send(ACTION, { full: false });
    expect((await click()).status).toBe(422);
    await click({ tamper: 'missing_button' });
    const [entry] = stub.received;
    expect(signatureValid(entry)).toBe(true);
    expect(JSON.parse(entry.body)).toMatchObject({ user: { id: env.DISCORD_APPROVER_USER_ID }, data: { custom_id: `ap:${ACTION}` } });
  });

  it("tamper: 'replay' resends the last callback for the action byte for byte", async () => {
    await send();
    const nothing = await click({ decision: undefined, tamper: 'replay' });
    expect(nothing.status).toBe(422);
    expect(nothing.data.error).toContain('nothing to replay');

    await click();
    await click({ decision: undefined, tamper: 'replay' });
    expect(stub.received).toHaveLength(2);
    expect(stub.received[1].body).toBe(stub.received[0].body);
    expect(stub.received[1].headers['x-signature-ed25519']).toBe(stub.received[0].headers['x-signature-ed25519']);
    expect(stub.received[1].headers['x-signature-timestamp']).toBe(stub.received[0].headers['x-signature-timestamp']);
  });

  it('prepare() runs the PING check Discord runs before it saves an endpoint URL', async () => {
    const discord = hub.modules.find((mod) => mod.id === 'discord');
    stub.respondWith((entry) => (signatureValid(entry) && JSON.parse(entry.body).type === 1
      ? { status: 200, body: '{"type":1}' }
      : { status: 401, body: '{"error":"invalid request signature"}' }));
    expect(await discord.prepare(hub)).toEqual({ ping: 200, forgedPing: 401 });
    expect(stub.received).toHaveLength(2);
    expect(stub.received.map(signatureValid)).toEqual([true, false]);

    // An endpoint that does not check signatures is one Discord refuses to save.
    stub.respondWith(() => ({ status: 200, body: '{"type":1}' }));
    await expect(discord.prepare(hub)).rejects.toThrow('a PING with a bad signature was answered HTTP 200 instead of 401');
  });

  it('says so when there is nothing to act on or the request makes no sense', async () => {
    const empty = await click();
    expect(empty.status).toBe(422);
    expect(empty.data.error).toContain(`no pending approval message for action ${ACTION}`);
    await send();
    expect((await click({ decision: undefined })).data.error).toContain('decision must be');
    expect((await click({ tamper: 'nope' })).data.error).toContain('tamper mode');
    expect((await click({ as: 'nobody' })).data.error).toContain('no user');
    expect(stub.received).toHaveLength(0);
  });
});
