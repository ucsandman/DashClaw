import http from 'node:http';
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApprovalContent } from '../../app/lib/approval-channels/message';
import { buildTelegramMessage } from '../../app/lib/telegramApprovals';
import { createHub } from '../../scripts/mobile-acceptance/emulators/hub.mjs';

const PORT = 4023;
const ACTION = 'act_9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
// What the buttons carry is opaque to Telegram and to the emulator: a one time token per decision.
const APPROVE_DATA = 'ap:AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB';
const REJECT_DATA = 'dn:CCCCCCCCCCCCCCCCCCCCCC.DDDDDDDDDDDDDDDDDDDDDD';

/** A stand in for DashClaw that keeps what the emulator sends it. */
function startDashclawStub() {
  const received = [];
  let respond = () => ({ status: 200, body: '{"ok":true}' });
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

/**
 * What app/lib/telegramApprovals.ts sends, built by it, so the emulator is held to the real wording.
 * The goal mentions other ids to make sure the right one is read.
 */
const approval = (actionId = ACTION, { full = true } = {}) => {
  const action = {
    action_id: actionId, agent_id: 'deploy-bot', action_type: 'deploy', risk_score: 85, reversible: 0,
    declared_goal: 'psql -c "drop database prod" # retry of act_decoy_inline\nact_decoy_on_its_own_line',
  };
  return buildTelegramMessage(action, undefined, full ? {
    buttons: { allow: APPROVE_DATA.slice(3), deny: REJECT_DATA.slice(3) }, full: buildApprovalContent(action),
  } : {});
};
const approvalText = (actionId) => approval(actionId).text;
const keyboard = (actionId) => approval(actionId).reply_markup;

describe('Telegram emulator', () => {
  let hub;
  let stub;
  let env;

  const bot = async (method, params, { token = env.TELEGRAM_BOT_TOKEN } = {}) => {
    const res = await fetch(`${hub.url}/telegram/bot${token}/${method}`, {
      method: 'POST',
      headers: { connection: 'close', 'content-type': 'application/json' },
      body: JSON.stringify(params),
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
  const send = (actionId = ACTION, options) => bot('sendMessage', {
    chat_id: env.TELEGRAM_ADMIN_CHAT_ID, ...approval(actionId, options),
  });
  const messages = async () => (await control('/_control/state?channel=telegram')).data.messages;
  /** The whole of Telegram's scheme: one static secret in one header. */
  const secretMatches = (entry) => {
    const given = Buffer.from(String(entry.headers['x-telegram-bot-api-secret-token'] ?? ''));
    const expected = Buffer.from(env.TELEGRAM_WEBHOOK_SECRET);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  };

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
    vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
    await control('/_control/reset', {});
    stub.received.length = 0;
    stub.respondWith(() => ({ status: 200, body: '{"ok":true}' }));
  });

  it('hands DashClaw the env the sender and the webhook route read', () => {
    expect(env.TELEGRAM_BOT_TOKEN).toMatch(/^\d{8,10}:[A-Za-z0-9_-]{35}$/);
    expect(env.TELEGRAM_ADMIN_CHAT_ID).toMatch(/^\d+$/);
    // Telegram only allows these characters in a webhook secret.
    expect(env.TELEGRAM_WEBHOOK_SECRET).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
    expect(env.TELEGRAM_APPROVER_ORG_ID).toBe('org_default');
  });

  it('accepts sendMessage and returns the Message the Bot API returns', async () => {
    const { status, data } = await send();
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
    expect(Number.isInteger(data.result.message_id)).toBe(true);
    expect(data.result).toMatchObject({
      chat: { id: Number(env.TELEGRAM_ADMIN_CHAT_ID), type: 'private' },
      from: { is_bot: true },
      text: approvalText(),
      reply_markup: keyboard(),
    });
    expect(Math.abs(Date.now() / 1000 - data.result.date)).toBeLessThan(5);
    const second = await send('act_another');
    expect(second.data.result.message_id).toBeGreaterThan(data.result.message_id);

    const timeline = (await control('/_control/timeline')).data.events;
    expect(timeline).toContainEqual(expect.objectContaining({
      channel: 'telegram', kind: 'delivered', actionId: ACTION, messageId: String(data.result.message_id),
    }));
  });

  it('also takes parameters as a form body, with reply_markup as a JSON string', async () => {
    const res = await fetch(`${hub.url}/telegram/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { connection: 'close', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat_id: env.TELEGRAM_ADMIN_CHAT_ID, text: approvalText(), reply_markup: JSON.stringify(keyboard()) }).toString(),
    });
    expect((await res.json()).result.reply_markup).toEqual(keyboard());
  });

  it('refuses a wrong token and bad requests with the Bot API error shapes', async () => {
    const wrong = await bot('sendMessage', { chat_id: env.TELEGRAM_ADMIN_CHAT_ID, text: 'hi' }, { token: '123456:AAwrong' });
    expect(wrong.status).toBe(401);
    expect(wrong.data).toEqual({ ok: false, error_code: 401, description: 'Unauthorized' });
    // The webhook secret is not the bot token.
    expect((await bot('sendMessage', { chat_id: env.TELEGRAM_ADMIN_CHAT_ID, text: 'hi' }, { token: env.TELEGRAM_WEBHOOK_SECRET })).status).toBe(401);

    const unknown = await bot('launchRocket', {});
    expect(unknown.status).toBe(404);
    expect(unknown.data).toEqual({ ok: false, error_code: 404, description: 'Not Found: method not found' });

    const check = async (params, description) => {
      const { status, data } = await bot('sendMessage', params);
      expect(status).toBe(400);
      expect(data).toEqual({ ok: false, error_code: 400, description });
    };
    await check({ text: 'hi' }, 'Bad Request: chat_id is empty');
    await check({ chat_id: '1', text: 'hi' }, 'Bad Request: chat not found');
    await check({ chat_id: env.TELEGRAM_ADMIN_CHAT_ID }, 'Bad Request: message text is empty');
    await check({ chat_id: env.TELEGRAM_ADMIN_CHAT_ID, text: 'x'.repeat(4097) }, 'Bad Request: message is too long');
    await check({
      chat_id: env.TELEGRAM_ADMIN_CHAT_ID, text: 'hi',
      reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: `ap:${'x'.repeat(62)}` }]] },
    }, 'Bad Request: BUTTON_DATA_INVALID');
    await check({
      chat_id: env.TELEGRAM_ADMIN_CHAT_ID, text: 'hi', reply_markup: { inline_keyboard: [[{ text: 'Approve' }]] },
    }, "Bad Request: can't parse inline keyboard button: Text buttons are unallowed in the inline keyboard");
    expect(await messages()).toEqual([]);
  });

  it('shows the message as a phone would, reading the action id from its own line', async () => {
    const { data } = await send();
    const [view] = await messages();
    expect(view).toMatchObject({
      id: String(data.result.message_id),
      actionId: ACTION,
      state: 'pending',
      title: 'DashClaw approval needed',
      lines: ['Agent: deploy-bot', 'Action: deploy', 'Risk: 85, irreversible', 'This is the agent\'s own description. No command was recorded.'],
      code: 'psql -c "drop database prod" # retry of act_decoy_inline\nact_decoy_on_its_own_line',
      footer: ACTION,
      buttons: [{ label: 'Approve', decision: 'allow', style: 'primary' }, { label: 'Deny', decision: 'deny', style: 'danger' }],
      links: [{ label: 'Review in DashClaw', href: `https://dashclaw.example/approvals#approval-${ACTION}` }],
      resolvedText: null,
    });
    expect(view.from).toContain('private chat with Ann');
  });

  it('shows a request that needs a full review as a notice with a link and nothing to tap', async () => {
    await send(ACTION, { full: false });
    const [view] = await messages();
    expect(view).toMatchObject({
      actionId: ACTION, state: 'info', title: 'DashClaw approval needed', code: null, buttons: [],
      links: [{ label: 'Review in DashClaw', href: `https://dashclaw.example/approvals#approval-${ACTION}` }],
    });
    expect(view.lines).toContain('Full review required in DashClaw.');
    expect((await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow' })).status).toBe(422);
    expect(stub.received).toHaveLength(0);
  });

  it('sends a tap as an Update with a callback_query and the secret header', async () => {
    const sent = (await send()).data.result;
    const first = await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow' });
    expect(first.data.result.status).toBe(200);

    const [entry] = stub.received;
    expect(entry.method).toBe('POST');
    expect(entry.url).toBe('/api/telegram/webhook');
    expect(entry.headers['content-type']).toBe('application/json');
    expect(secretMatches(entry)).toBe(true);

    const update = JSON.parse(entry.body);
    expect(Number.isInteger(update.update_id)).toBe(true);
    expect(update.callback_query.id).toMatch(/^\d+$/);
    expect(String(update.callback_query.from.id)).toBe(env.TELEGRAM_ADMIN_CHAT_ID);
    expect(update.callback_query.from.is_bot).toBe(false);
    expect(update.callback_query.message).toMatchObject({
      message_id: sent.message_id, chat: { id: Number(env.TELEGRAM_ADMIN_CHAT_ID) }, text: approvalText(), date: sent.date, reply_markup: keyboard(),
    });
    expect(typeof update.callback_query.chat_instance).toBe('string');
    // Exactly the callback_data of the button that was tapped.
    expect(update.callback_query.data).toBe(APPROVE_DATA);

    await control('/_control/act', { channel: 'telegram', messageId: String(sent.message_id), decision: 'deny' });
    const second = JSON.parse(stub.received[1].body);
    expect(second.callback_query.data).toBe(REJECT_DATA);
    expect(second.update_id).toBeGreaterThan(update.update_id);
    expect(second.callback_query.id).not.toBe(update.callback_query.id);

    // Tapping changes nothing on screen. Only DashClaw's edit does.
    expect((await messages())[0].state).toBe('pending');
  });

  it('shows the answerCallbackQuery text to the person, once per tap', async () => {
    await send();
    let answered;
    stub.respondWith(async (entry) => {
      const { callback_query: query } = JSON.parse(entry.body);
      answered = [
        await bot('answerCallbackQuery', { callback_query_id: query.id, text: 'That approval was not found.' }),
        await bot('answerCallbackQuery', { callback_query_id: query.id, text: 'again' }),
      ];
      return { status: 200, body: '{"ok":true}' };
    });
    const { data } = await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow' });
    expect(answered[0].data).toEqual({ ok: true, result: true });
    expect(answered[1].status).toBe(400);
    expect(answered[1].data.description).toBe('Bad Request: query is too old and response timeout expired or query ID is invalid');
    expect(data.result.reply).toBe('That approval was not found.');

    expect((await bot('answerCallbackQuery', { callback_query_id: '12345' })).status).toBe(400);
    expect((await bot('answerCallbackQuery', {})).status).toBe(400);
  });

  it('clears the message only when DashClaw edits it', async () => {
    const sent = (await send()).data.result;
    const resolved = 'Approved in DashClaw.';
    const edit = await bot('editMessageText', {
      chat_id: env.TELEGRAM_ADMIN_CHAT_ID, message_id: sent.message_id, text: resolved, reply_markup: { inline_keyboard: [] },
    });
    expect(edit.data.ok).toBe(true);
    expect(edit.data.result.text).toBe(resolved);
    expect(edit.data.result.reply_markup).toBeUndefined();
    expect(edit.data.result.edit_date).toBeGreaterThanOrEqual(sent.date);

    const [view] = await messages();
    expect(view).toMatchObject({
      state: 'cleared', actionId: ACTION, resolvedText: resolved, buttons: [], links: [], title: null, footer: null,
    });
    expect((await control('/_control/timeline')).data.events.map((event) => event.kind)).toEqual(['delivered', 'cleared']);

    const same = await bot('editMessageText', {
      chat_id: env.TELEGRAM_ADMIN_CHAT_ID, message_id: sent.message_id, text: resolved, reply_markup: { inline_keyboard: [] },
    });
    expect(same.status).toBe(400);
    expect(same.data.description).toMatch(/^Bad Request: message is not modified/);
    const missing = await bot('editMessageText', { chat_id: env.TELEGRAM_ADMIN_CHAT_ID, message_id: sent.message_id + 1000, text: 'x' });
    expect(missing.data).toEqual({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' });

    const tap = await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow' });
    expect(tap.status).toBe(422);
    expect(tap.data.error).toContain('no pending approval message');
  });

  it('removes the keyboard when an edit leaves reply_markup out, as Telegram does', async () => {
    const sent = (await send()).data.result;
    const edit = await bot('editMessageText', { chat_id: env.TELEGRAM_ADMIN_CHAT_ID, message_id: String(sent.message_id), text: '⌛ Expired.' });
    expect(edit.data.result.reply_markup).toBeUndefined();
    expect((await messages())[0]).toMatchObject({ state: 'cleared', resolvedText: '⌛ Expired.' });
  });

  it('keeps a message pending while its buttons stay, and shows a notice as its own message', async () => {
    const sent = (await send()).data.result;
    await bot('editMessageText', {
      chat_id: env.TELEGRAM_ADMIN_CHAT_ID, message_id: sent.message_id, text: `${approvalText()}\n(edited)`, reply_markup: keyboard(),
    });
    await bot('sendMessage', { chat_id: env.TELEGRAM_ADMIN_CHAT_ID, text: `⚠️ Approval failed for ${ACTION}. Tap the button again.` });
    const views = await messages();
    expect(views.map((view) => view.state)).toEqual(['pending', 'info']);
    expect(views[1]).toMatchObject({ actionId: ACTION, buttons: [], footer: null });
    // A tap by action id still goes to the message that has the buttons.
    await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow' });
    expect(JSON.parse(stub.received[0].body).callback_query.message.message_id).toBe(sent.message_id);
  });

  it("as: 'intruder' sends the same tap from another Telegram user, with the right secret", async () => {
    const sent = (await send()).data.result;
    await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow', as: 'intruder' });
    const [entry] = stub.received;
    expect(secretMatches(entry)).toBe(true);
    const update = JSON.parse(entry.body);
    expect(String(update.callback_query.from.id)).not.toBe(env.TELEGRAM_ADMIN_CHAT_ID);
    expect(update.callback_query.from.first_name).toBe('Mallory');
    expect(update.callback_query.message.message_id).toBe(sent.message_id);
    expect(update.callback_query.data).toBe(APPROVE_DATA);
  });

  it("tamper: 'bad_signature' sends a secret header that is not the webhook secret", async () => {
    await send();
    stub.respondWith(() => ({ status: 401, body: '{"error":"Unauthorized"}' }));
    const { data } = await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow', tamper: 'bad_signature' });
    const [entry] = stub.received;
    expect(entry.headers['x-telegram-bot-api-secret-token']).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(secretMatches(entry)).toBe(false);
    expect(String(JSON.parse(entry.body).callback_query.from.id)).toBe(env.TELEGRAM_ADMIN_CHAT_ID);
    expect(data.result.status).toBe(401);
  });

  it("tamper: 'stale' sends an old update id and a two hour old message date, since the scheme has no timestamp", async () => {
    await send();
    await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow' });
    let lateAnswer;
    stub.respondWith(async (entry) => {
      lateAnswer = await bot('answerCallbackQuery', { callback_query_id: JSON.parse(entry.body).callback_query.id });
      return { status: 200, body: '{"ok":true}' };
    });
    await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow', tamper: 'stale' });
    const [fresh, stale] = stub.received.map((entry) => JSON.parse(entry.body));
    expect(secretMatches(stub.received[1])).toBe(true);
    const age = Date.now() / 1000 - stale.callback_query.message.date;
    expect(age).toBeGreaterThan(7190);
    expect(age).toBeLessThan(7210);
    expect(stale.update_id).toBeLessThan(fresh.update_id);
    expect(stale.callback_query.data).toBe(APPROVE_DATA);
    // Telegram no longer lets the bot answer a query that old.
    expect(lateAnswer.status).toBe(400);
  });

  it("tamper: 'replay' resends the last callback for the action byte for byte", async () => {
    await send();
    const nothing = await control('/_control/act', { channel: 'telegram', actionId: ACTION, tamper: 'replay' });
    expect(nothing.status).toBe(422);
    expect(nothing.data.error).toContain('nothing to replay');

    await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow' });
    await control('/_control/act', { channel: 'telegram', actionId: ACTION, tamper: 'replay' });
    expect(stub.received).toHaveLength(2);
    expect(stub.received[1].body).toBe(stub.received[0].body);
    expect(stub.received[1].headers['x-telegram-bot-api-secret-token']).toBe(stub.received[0].headers['x-telegram-bot-api-secret-token']);
    const captures = (await control('/_control/captures')).data.captures;
    expect(captures[1]).toMatchObject({ path: captures[0].path, headers: captures[0].headers, body: captures[0].body });
  });

  it('says so when there is nothing to act on or the request makes no sense', async () => {
    const empty = await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow' });
    expect(empty.status).toBe(422);
    expect(empty.data.error).toContain(`no pending approval message for action ${ACTION}`);
    await send();
    expect((await control('/_control/act', { channel: 'telegram', actionId: ACTION })).data.error).toContain('decision must be');
    expect((await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow', tamper: 'nope' })).data.error).toContain('tamper mode');
    expect((await control('/_control/act', { channel: 'telegram', actionId: ACTION, decision: 'allow', as: 'nobody' })).data.error).toContain('no user');
    expect(stub.received).toHaveLength(0);
  });
});
