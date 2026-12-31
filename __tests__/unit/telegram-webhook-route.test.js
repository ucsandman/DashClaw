import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeActContentHash } from '../../app/lib/act-content-hash';
import { buttonTokensFor, hashLinkToken, mintLinkToken } from '../../app/lib/approval-channels/tokens';

// The real sender, gate, resolver, replay guard and message clean up run here.
// Only the repositories and the outside effects are faked, so these tests prove
// what a tap does to an action, not which helper the route called.
const db = vi.hoisted(() => ({
  getStatus: vi.fn(), getRecord: vi.fn(), record: vi.fn(), expire: vi.fn(),
  settings: vi.fn(), guard: vi.fn(), team: vi.fn(),
  checkAndRecord: vi.fn(), insertToken: vi.fn(), consume: vi.fn(), burn: vi.fn(), release: vi.fn(),
  listOpen: vi.fn(), audit: vi.fn(), publish: vi.fn(), webhooks: vi.fn(),
  tokenRows: new Map(), deferred: [], tracked: [],
}));
vi.mock('next/server', async (load) => ({ ...await load(), after: (work) => { db.deferred.push(work); } }));
vi.mock('../../app/lib/db.js', () => ({ getSql: () => ({}) }));
vi.mock('../../app/lib/repositories/actions.repository.js', () => ({
  getActionStatus: db.getStatus,
  getActionRecord: db.getRecord,
  getActionSummary: async (_sql, _org, id) => ({ action_id: id, agent_id: 'a', risk_score: 10 }),
  isApprovalOverdue: (row) => row.overdue === true,
  expireOverdueApproval: db.expire,
  recordApproval: db.record,
}));
vi.mock('../../app/lib/repositories/settings.repository.js', () => ({ getSettings: db.settings }));
vi.mock('../../app/lib/repositories/guardrails.repository.js', () => ({ getGuardDecisionById: db.guard }));
vi.mock('../../app/lib/repositories/orgsTeam.repository.js', () => ({ getTeamOrgAndMembers: db.team }));
vi.mock('../../app/lib/repositories/jti-replay.repository.js', () => ({ checkAndRecord: db.checkAndRecord }));
vi.mock('../../app/lib/repositories/approval-channel-tokens.repository.js', () => ({
  insertChannelToken: db.insertToken,
  getChannelToken: async (_sql, id) => db.tokenRows.get(id) ?? null,
  consumeChannelToken: db.consume,
  burnChannelToken: db.burn,
  releaseChannelToken: db.release,
  findLiveTokenByReplyCode: vi.fn(),
  supersedeTokensForAction: vi.fn(),
}));
vi.mock('../../app/lib/repositories/approval-notifications.repository.js', () => ({
  recordApprovalNotification: async (_sql, { channel, messageId, channelRef }) => {
    db.tracked.push({ id: `n${messageId}`, channel, message_id: messageId, channel_ref: channelRef });
  },
  listOpenApprovalNotifications: db.listOpen,
  markApprovalNotificationsCleared: async (_sql, _org, _action, ids) => {
    db.tracked = db.tracked.filter((row) => !ids.includes(row.id));
  },
}));
vi.mock('../../app/lib/audit.js', () => ({ logActivityStrict: db.audit }));
vi.mock('../../app/lib/events.js', () => ({ EVENTS: { ACTION_UPDATED: 'action.updated' }, publishOrgEvent: db.publish }));
vi.mock('../../app/lib/webhooks.js', () => ({ fireWebhooksForApproval: db.webhooks }));
vi.mock('../../app/lib/guard/calibration-feedback.js', () => ({ ingestApprovalAdjudication: vi.fn(async () => {}) }));

const { POST } = await import('../../app/api/telegram/webhook/route.js');
const { fireTelegramApproval } = await import('../../app/lib/telegramApprovals.js');

const provider = vi.fn();
const SECRET = '<webhook-proof>';
const AUTH = { 'X-Telegram-Bot-Api-Secret-Token': SECRET };
const REFUSED = 'That approval was not found or this button is no longer valid. Open DashClaw to answer.';
const ACTION = 'act_550e8400-e29b-41d4-a716-446655440000';
const MESSAGE = 100;

const act = { kind: 'shell', command: 'pwd' };
/** A request the strict rule lets a linked admin answer from a chat. */
const eligible = {
  action_id: ACTION, status: 'pending_approval', agent_id: 'codex', action_type: 'review',
  risk_score: 10, reversible: 1, declared_goal: 'Bash: pwd', act_content_hash: computeActContentHash(act),
  guard_decision_id: 'gd_1', approval_expires_at: '2099-09-01T00:00:00Z', created_by: 'usr_requester',
};
/** One the strict rule sends to the dashboard. */
const risky = {
  ...eligible, action_type: 'deploy', risk_score: 80, reversible: 0,
  declared_goal: 'Push release v0.4.2', act_content_hash: null, guard_decision_id: null,
};

const stored = (row) => { db.getStatus.mockResolvedValue(row); db.getRecord.mockResolvedValue(row); };
const answerAny = (value = 'true') => db.settings.mockResolvedValue([{ key: 'DASHCLAW_APPROVALS_ANY_TELEGRAM', value }]);
const linkAdmin = (role = 'admin') => {
  vi.stubEnv('TELEGRAM_APPROVER_DASHCLAW_USER_ID', 'usr_admin');
  db.team.mockResolvedValue({ org: null, members: [{ id: 'usr_admin', role }] });
};

/** Store a live token row the way mintChannelLink does, and return its real tokens. */
function mint(over = {}) {
  const { rowId, token } = mintLinkToken();
  db.tokenRows.set(rowId, {
    id: rowId, org_id: 'org_tele', action_id: ACTION, channel: 'telegram', recipient: '42',
    token_hash: hashLinkToken(token), consumed_decision: null,
    expires_at: new Date(Date.now() + 600_000).toISOString(), ...over,
  });
  return buttonTokensFor(rowId);
}
const approve = (over) => `ap:${mint(over).allow}`;
const deny = (over) => `dn:${mint(over).deny}`;

// Every real update carries fresh ids. Pass them to model a replay.
let nextId = 1000;
const tap = (data, over = {}) => ({
  update_id: nextId += 1,
  callback_query: {
    id: `cq_${nextId}`, from: { id: 42 }, data,
    message: { message_id: MESSAGE, chat: { id: 42, type: 'private' } }, ...over,
  },
});
const rawRequest = (body, headers = AUTH) => new Request('http://localhost/api/telegram/webhook', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body,
});
const request = (update, headers) => rawRequest(JSON.stringify(update), headers);
const press = (data, over) => POST(request(tap(data, over)));

async function flushDeferred() {
  for (const work of db.deferred.splice(0)) await work();
}
const calls = (method) => provider.mock.calls.filter(([url]) => url.endsWith(`/${method}`)).map(([, init]) => JSON.parse(init.body));
const toasts = () => calls('answerCallbackQuery').map((body) => body.text).filter(Boolean);
const edits = () => calls('editMessageText');

beforeEach(() => {
  vi.resetAllMocks();
  db.tokenRows.clear();
  db.deferred.length = 0;
  db.tracked = [{ id: 'n100', channel: 'telegram', message_id: String(MESSAGE), channel_ref: '42' }];
  vi.stubGlobal('fetch', provider);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'TBOT');
  vi.stubEnv('TELEGRAM_WEBHOOK_SECRET', SECRET);
  vi.stubEnv('TELEGRAM_ADMIN_CHAT_ID', '42');
  vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', 'org_tele');
  vi.stubEnv('TELEGRAM_APPROVER_DASHCLAW_USER_ID', undefined);
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', undefined);
  vi.stubEnv('DASHCLAW_ALERTS_TELEGRAM', 'true');
  vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', undefined);
  vi.stubEnv('DASHCLAW_LOCAL_ADMIN_PASSWORD', undefined);
  vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
  vi.stubEnv('NEXTAUTH_SECRET', 'test-secret-with-enough-length');
  provider.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ result: { message_id: MESSAGE } }) }));

  // The row stays pending unless a test says otherwise, so only the replay
  // guard and the spent token can stop a second answer.
  stored(eligible);
  linkAdmin();
  db.settings.mockResolvedValue([]);
  db.guard.mockResolvedValue({ decision: 'require_approval', agent_id: 'codex', context: { act } });
  db.record.mockImplementation(async (_sql, _org, id, values) => ({ ...eligible, action_id: id, status: values.newStatus }));
  db.listOpen.mockImplementation(async () => [...db.tracked]);
  db.audit.mockResolvedValue(undefined);

  // First claim of a nonce wins, like the ON CONFLICT DO NOTHING insert.
  const nonces = new Set();
  db.checkAndRecord.mockImplementation(async (_sql, { issuer, jti }) => {
    if (nonces.has(`${issuer}|${jti}`)) return 'replayed';
    nonces.add(`${issuer}|${jti}`);
    return 'unique';
  });
  // approval_channel_tokens, with the same conditions the SQL has.
  db.insertToken.mockImplementation(async (_sql, row) => {
    db.tokenRows.set(row.id, {
      id: row.id, org_id: row.orgId, action_id: row.actionId, channel: row.channel, recipient: row.recipient,
      token_hash: row.tokenHash, consumed_decision: null, expires_at: row.expiresAt,
    });
    return true;
  });
  db.consume.mockImplementation(async (_sql, { id, orgId, decision }) => {
    const row = db.tokenRows.get(id);
    if (!row || row.org_id !== orgId || row.consumed_decision || Date.parse(row.expires_at) <= Date.now()) return null;
    row.consumed_decision = decision;
    return row;
  });
  db.burn.mockImplementation(async (_sql, { id, orgId, channel }) => {
    const row = db.tokenRows.get(id);
    if (!row || row.org_id !== orgId || row.channel !== channel || row.consumed_decision) return false;
    row.consumed_decision = 'compromised';
    return true;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('who may talk to the webhook', () => {
  // A different length must not throw in timingSafeEqual.
  it.each([null, '<different-key>', 'wrong', ''])('rejects an invalid or absent webhook proof %j', async (value) => {
    const headers = value === null ? {} : { 'X-Telegram-Bot-Api-Secret-Token': value };
    expect((await POST(request(tap(approve()), headers))).status).toBe(401);
    expect(db.checkAndRecord).not.toHaveBeenCalled(); // an outsider cannot use up a nonce
    expect(db.getStatus).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it('refuses every request when no webhook secret is configured', async () => {
    vi.stubEnv('TELEGRAM_WEBHOOK_SECRET', undefined);
    expect((await POST(request(tap(approve()), {}))).status).toBe(401);
  });

  it.each([
    ['a different sender', { from: { id: 43 } }],
    ['a sender with no id', { from: {} }],
    ['no sender', { from: undefined }],
    ['a group chat', { message: { message_id: MESSAGE, chat: { id: 42, type: 'group' } } }],
    ['another chat', { message: { message_id: MESSAGE, chat: { id: 43, type: 'private' } } }],
    ['no message', { message: undefined }],
    ['no message id', { message: { chat: { id: 42, type: 'private' } } }],
    ['no callback id', { id: undefined }],
  ])('rejects %s with 401, so the answer does not say the secret was right', async (_name, over) => {
    expect((await press(approve(), over)).status).toBe(401);
    expect(db.record).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([
    ['blank approver, no sender', '', undefined],
    ['blank approver, blank sender', '', { id: '' }],
    ['missing approver, no sender', undefined, undefined],
    ['missing approver, sender named undefined', undefined, { id: 'undefined' }],
    ['non numeric approver, matching sender', 'admin', { id: 'admin' }],
  ])('never matches an unset approver: %s', async (_name, admin, from) => {
    vi.stubEnv('TELEGRAM_ADMIN_CHAT_ID', admin);
    const chat = { id: from?.id ?? '', type: 'private' };
    const res = await press(approve({ recipient: '' }), { from, message: { message_id: MESSAGE, chat } });
    expect(res.status).toBe(401);
    expect(db.record).not.toHaveBeenCalled();
  });

  it.each([
    ['TELEGRAM_APPROVER_ORG_ID', undefined], ['TELEGRAM_BOT_TOKEN', undefined], ['DASHCLAW_ALERTS_TELEGRAM', 'false'],
  ])('answers nobody when %s is %s', async (name, value) => {
    vi.stubEnv(name, value);
    expect((await press(approve())).status).toBe(401);
    expect(db.getStatus).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });
});

describe('what a button may carry', () => {
  it.each(['WAT:act_abc', undefined, 42])('acknowledges malformed callback data %s without DB work', async (data) => {
    expect((await press(data)).status).toBe(200);
    expect(db.checkAndRecord).not.toHaveBeenCalled();
    expect(db.getStatus).not.toHaveBeenCalled();
    expect(toasts()).toEqual(['Unknown button']);
  });

  it('refuses the old action id buttons and says why', async () => {
    expect((await press('ap:' + ACTION)).status).toBe(200);
    expect(db.getStatus).not.toHaveBeenCalled();
    expect(db.record).not.toHaveBeenCalled();
    expect(toasts()).toEqual(['This button is from an older DashClaw version. Open DashClaw to answer.']);
  });

  it('ignores an update that is not a button press, and refuses a body that is not JSON', async () => {
    expect((await POST(request({ update_id: 1, message: { text: 'hello' } }))).status).toBe(200);
    expect((await POST(rawRequest('{nope'))).status).toBe(400);
    expect(provider).not.toHaveBeenCalled();
  });
});

describe('strict, the default', () => {
  it('records an approval by the linked admin, then rewrites the message that was tapped', async () => {
    expect((await press(approve())).status).toBe(200);
    expect(db.record).toHaveBeenCalledTimes(1);
    expect(db.record).toHaveBeenCalledWith(expect.anything(), 'org_tele', ACTION, expect.objectContaining({
      decision: 'allow', newStatus: 'running', errorMessage: null, userId: 'usr_admin', separationId: 'usr_admin',
    }));
    expect(db.publish).toHaveBeenCalledWith('action.updated', expect.objectContaining({ orgId: 'org_tele' }));

    // Audit, message clean up and webhooks wait until Telegram has its answer.
    expect(db.audit).not.toHaveBeenCalled();
    expect(edits()).toEqual([]);
    await flushDeferred();
    expect(db.audit).toHaveBeenCalledWith(expect.objectContaining({
      actorId: 'usr_admin', action: 'action.allowed',
      details: expect.objectContaining({ channel: 'telegram', channel_actor: '42' }),
    }), expect.anything());
    expect(db.webhooks).toHaveBeenCalledWith('org_tele', 'approval_granted', expect.anything(), expect.anything());
    // The chat is always the configured one, never the one named in the body.
    expect(edits()).toEqual([{ chat_id: '42', message_id: MESSAGE, text: 'Approved in DashClaw.', reply_markup: { inline_keyboard: [] } }]);
    expect(db.tracked).toEqual([]);
  });

  it('records a denial with its reason', async () => {
    expect((await press(deny())).status).toBe(200);
    expect(db.record).toHaveBeenCalledWith(expect.anything(), 'org_tele', ACTION, expect.objectContaining({
      decision: 'deny', newStatus: 'failed', errorMessage: 'Denied via Telegram', userId: 'usr_admin',
    }));
    await flushDeferred();
    expect(edits().map((edit) => edit.text)).toEqual(['Denied in DashClaw.']);
    expect(db.webhooks).toHaveBeenCalledWith('org_tele', 'approval_denied', expect.anything(), expect.anything());
  });

  it.each([ACTION, 'act_gd_0123456789abcdef', 'act_sim_abcd1234'])('acks before the approval work, for an id like %s', async (id) => {
    stored({ ...eligible, action_id: id });
    expect((await press(approve({ action_id: id }))).status).toBe(200);
    expect(provider.mock.calls[0][0]).toContain('/answerCallbackQuery');
    expect(provider.mock.invocationCallOrder[0]).toBeLessThan(db.getStatus.mock.invocationCallOrder[0]);
    expect(db.record.mock.calls[0][2]).toBe(id);
  });

  it.each([
    ['the request needs a full review', () => stored(risky)],
    ['nobody is linked', () => vi.stubEnv('TELEGRAM_APPROVER_DASHCLAW_USER_ID', undefined)],
    ['the linked person is no longer an admin', () => linkAdmin('member')],
    ['the linked admin created the request', () => stored({ ...eligible, created_by: 'usr_admin' })],
    ['the routing now sends it elsewhere', () => db.settings.mockResolvedValue([{ key: 'REMOTE_APPROVAL_ROUTING', value: '[]' }])],
  ])('refuses a press with a genuine token when %s, and records nothing', async (_name, arrange) => {
    arrange();
    const data = approve();
    expect((await press(data)).status).toBe(200);
    await flushDeferred();
    expect(db.record).not.toHaveBeenCalled();
    expect(db.audit).not.toHaveBeenCalled();
    expect(edits()).toEqual([{
      chat_id: '42', message_id: MESSAGE, reply_markup: { inline_keyboard: [] },
      text: 'Full review required. Open the Approvals inbox in DashClaw.\nhttps://dashclaw.example/approvals#approval-' + ACTION,
    }]);
    // The token was presented once, so it never works again.
    expect([...db.tokenRows.values()][0].consumed_decision).toBe('allow');
  });
});

describe('from the message that was sent to the press on it', () => {
  /** Send the request for real and return the buttons that reached the phone. */
  async function deliver(row) {
    db.tracked = [];
    stored(row);
    await fireTelegramApproval(row, {}, 'org_tele');
    const [message] = calls('sendMessage');
    provider.mockClear();
    const [approveButton, denyButton] = message.reply_markup.inline_keyboard.flat().filter((button) => button.callback_data);
    return { message, approve: approveButton?.callback_data, deny: denyButton?.callback_data };
  }

  it('switch on: an approver linked to nobody answers a request that needs a full review', async () => {
    answerAny();
    vi.stubEnv('TELEGRAM_APPROVER_DASHCLAW_USER_ID', undefined);
    const sent = await deliver({ ...risky, created_by: 'key_requester' });
    expect(sent.message.text).toContain('Request: Push release v0.4.2');

    await press(sent.deny);
    expect(db.record).toHaveBeenCalledWith(expect.anything(), 'org_tele', ACTION, expect.objectContaining({
      decision: 'deny', userId: 'telegram:42', separationId: 'telegram:42',
    }));
    await flushDeferred();
    expect(db.audit).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'telegram:42' }), expect.anything());
    expect(edits().map((edit) => edit.text)).toEqual(['Denied in DashClaw.']);
  });

  it.each([
    ['created the request from this chat', { created_by: 'telegram:42' }],
    ['is linked to the admin who created it', { created_by: 'usr_admin' }],
  ])('switch on: still nobody answers a request they created, an approver who %s', async (_name, over) => {
    answerAny();
    expect((await deliver({ ...risky, ...over })).approve).toBeUndefined();
    await press(approve());
    expect(db.record).not.toHaveBeenCalled();
    expect(edits()[0].text).toContain('Full review required');
  });

  it('strict: the button on an eligible request works', async () => {
    const sent = await deliver(eligible);
    await press(sent.approve);
    expect(db.record).toHaveBeenCalledTimes(1);
  });

  it('strict: a request that needs a full review has only the review button', async () => {
    const sent = await deliver(risky);
    expect(sent.message.reply_markup.inline_keyboard.flat().map((button) => button.text)).toEqual(['Review in DashClaw']);
    expect(db.tokenRows.size).toBe(0);
  });

  it('refuses when the switch is turned off between the message and the press', async () => {
    answerAny();
    const sent = await deliver(risky);
    answerAny('false');
    expect((await press(sent.approve)).status).toBe(200);
    await flushDeferred();
    expect(db.record).not.toHaveBeenCalled();
    expect(edits()[0].text).toContain('Full review required');
  });

  it('refuses when the settings cannot be read at the moment of the press', async () => {
    answerAny();
    const sent = await deliver(risky);
    db.settings.mockRejectedValue(new Error('db down'));
    await press(sent.approve);
    expect(db.record).not.toHaveBeenCalled();
    expect(edits()[0].text).toContain('Nothing was recorded');
  });
});

describe('a request that can no longer be answered', () => {
  const CLOSED = 'This approval is closed. View the outcome in DashClaw.';

  it.each([
    ['it was already answered', () => stored({ ...eligible, status: 'completed' }), CLOSED],
    ['it does not exist', () => stored(null), CLOSED],
    ['someone else answered first', () => {
      db.record.mockResolvedValue(null);
      db.getStatus.mockResolvedValue({ ...eligible, status: 'running' }).mockResolvedValueOnce(eligible);
    }, CLOSED],
    ['it had expired', () => stored({ ...eligible, status: 'expired' }), 'This approval expired. View the outcome in DashClaw.'],
  ])('removes the buttons and links to the inbox when %s', async (_name, arrange, text) => {
    arrange();
    expect((await press(approve())).status).toBe(200);
    expect(edits()).toEqual([{
      chat_id: '42', message_id: MESSAGE, reply_markup: { inline_keyboard: [] },
      text: `${text}\nhttps://dashclaw.example/approvals#approval-${ACTION}`,
    }]);
    expect(db.audit).not.toHaveBeenCalled();
  });

  it('expires an overdue request instead of recording the answer', async () => {
    stored({ ...eligible, overdue: true });
    db.expire.mockResolvedValue({ ...eligible, status: 'expired' });
    await press(approve());
    expect(db.expire).toHaveBeenCalledTimes(1);
    expect(db.record).not.toHaveBeenCalled();
    expect(edits().at(-1).text).toContain('This approval expired.');
  });

  it('refuses a press on a message DashClaw is not tracking', async () => {
    for (const tracked of [
      [], [{ ...db.tracked[0], message_id: '101' }], [{ ...db.tracked[0], channel_ref: '43' }], [{ ...db.tracked[0], channel: 'discord' }],
    ]) {
      db.tracked = tracked;
      expect((await press(approve())).status).toBe(200);
    }
    expect(db.getStatus).not.toHaveBeenCalled();
    expect(db.record).not.toHaveBeenCalled();
    expect(edits().every((edit) => edit.text.startsWith('This approval message is unavailable.'))).toBe(true);
  });

  it('says that nothing was recorded when recording fails, and keeps the token spent', async () => {
    db.record.mockRejectedValue(new Error('DB down'));
    expect((await press(approve())).status).toBe(200);
    expect(edits()[0].text).toBe(
      'Nothing was recorded. Open the Approvals inbox in DashClaw to answer.\nhttps://dashclaw.example/approvals#approval-' + ACTION);
    // The secret header does not cover the body, so a token that was presented
    // once must never work again, even after a failure on our side.
    expect(db.release).not.toHaveBeenCalled();
    expect([...db.tokenRows.values()][0].consumed_decision).toBe('allow');
  });

  it('answers 200 when the lookup of the tracked message throws', async () => {
    db.listOpen.mockRejectedValue(new Error('DB down'));
    expect((await press(approve())).status).toBe(200);
    expect(db.record).not.toHaveBeenCalled();
    expect(edits()[0].text).toContain('Nothing was recorded.');
  });
});

describe('replay', () => {
  it('a replayed update answers 200 and does nothing', async () => {
    const update = tap(approve());
    await POST(request(update));
    expect(db.record).toHaveBeenCalledTimes(1);
    provider.mockClear();
    expect((await POST(request(update))).status).toBe(200);
    expect(db.record).toHaveBeenCalledTimes(1);
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([
    ['the replay store is unavailable', () => { db.checkAndRecord.mockResolvedValue('unavailable'); return {}; }],
    ['the update has no update_id', () => ({ update_id: undefined })],
  ])('answers 503, records nothing and burns the token when %s', async (_name, arrange) => {
    const over = arrange();
    expect((await POST(request({ ...tap(approve()), ...over }))).status).toBe(503);
    expect(db.record).not.toHaveBeenCalled();
    expect([...db.tokenRows.values()][0].consumed_decision).toBe('compromised');
  });
});

it.each([
  ['http://127.0.0.1:4010', 'http://127.0.0.1:4010/telegram'],
  ['http://evil.example:4010', 'https://api.telegram.org'],
])('with emulator URL %s talks to %s', async (emulator, base) => {
  vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', emulator);
  await press(approve());
  await flushDeferred();
  stored(risky);
  db.tracked = [{ id: 'n100', channel: 'telegram', message_id: String(MESSAGE), channel_ref: '42' }];
  await press(approve());
  const pair = [`${base}/botTBOT/answerCallbackQuery`, `${base}/botTBOT/editMessageText`];
  expect(provider.mock.calls.map(([url]) => url)).toEqual([...pair, ...pair]);
});

describe('the button carries the proof', () => {
  it('a valid tap resolves the action its token names, once', async () => {
    const data = approve({ action_id: 'act_from_the_row' });
    await press(data);
    expect(db.record).toHaveBeenCalledTimes(1);
    expect(db.record.mock.calls[0][2]).toBe('act_from_the_row');

    // Same token under fresh update and callback ids: the replay key is new, the token is spent.
    provider.mockClear();
    await press(data);
    expect(db.record).toHaveBeenCalledTimes(1);
    expect(toasts()).toEqual([REFUSED]);
  });

  it.each([
    ['an Approve token sent as a denial', () => `dn:${mint().allow}`],
    ['a Deny token sent as an approval', () => `ap:${mint().deny}`],
    ['a token minted for another recipient', () => approve({ recipient: '43' })],
    ['a token minted with no recipient', () => approve({ recipient: null })],
    ['a token from another channel', () => approve({ channel: 'teams' })],
    ['a token from another org', () => approve({ org_id: 'org_other' })],
    ['an expired token', () => approve({ expires_at: new Date(Date.now() - 1000).toISOString() })],
    ['a made up token', () => `ap:${'A'.repeat(22)}.${'A'.repeat(22)}`],
  ])('%s does not resolve and leaves the message alone', async (_name, data) => {
    expect((await press(data())).status).toBe(200);
    expect(db.record).not.toHaveBeenCalled();
    expect(toasts()).toEqual([REFUSED]);
    expect(edits()).toEqual([]);
  });

  it('does not resolve when the token store throws', async () => {
    db.consume.mockRejectedValue(new Error('db down'));
    expect((await press(approve())).status).toBe(200);
    expect(db.record).not.toHaveBeenCalled();
    expect(toasts()).toEqual(['Approval failed. Open DashClaw to answer.']);
  });

  it.each([
    ['a wrong secret', (data) => request(tap(data), { 'X-Telegram-Bot-Api-Secret-Token': 'WRONG!' }), 401],
    ['a missing secret', (data) => request(tap(data), {}), 401],
    ['a sender who is not the admin', (data) => request(tap(data, { from: { id: 9999 } })), 401],
    ['a group chat', (data) => request(tap(data, { message: { message_id: MESSAGE, chat: { id: 42, type: 'group' } } })), 401],
    ['a wrong secret and a body that is not JSON', (data) => rawRequest(`{"data":"${data}", oops`, {}), 401],
    ['the right secret and a body that is not JSON', (data) => rawRequest(`{"data":"${data}", oops`), 400],
    ['a wrong secret and a JSON escaped token', (data) => rawRequest(JSON.stringify(tap(data)).replace(data, data.replace(':', '\\u003a')), {}), 401],
  ])('%s burns a genuine token, so a later authentic tap fails', async (_name, build, status) => {
    const data = approve();
    expect((await POST(build(data))).status).toBe(status);
    expect(db.burn).toHaveBeenCalledTimes(1);
    expect(provider).not.toHaveBeenCalled();

    await press(data);
    expect(toasts()).toEqual([REFUSED]);
    expect(db.record).not.toHaveBeenCalled();
  });

  it.each([
    ['a forged token', () => `ap:${'A'.repeat(22)}.${'A'.repeat(22)}`],
    ['no token', () => 'ap:act_abc12345'],
  ])('an unauthenticated request with %s never reaches the token store', async (_name, data) => {
    expect((await POST(request(tap(data()), {}))).status).toBe(401);
    expect(db.burn).not.toHaveBeenCalled();
  });

  it('still answers 401 when the burn fails', async () => {
    db.burn.mockRejectedValue(new Error('db down'));
    expect((await POST(request(tap(approve()), {}))).status).toBe(401);
  });
});
