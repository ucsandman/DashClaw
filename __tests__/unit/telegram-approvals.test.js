import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeActContentHash } from '../../app/lib/act-content-hash';
import { verifyButtonToken } from '../../app/lib/approval-channels/tokens';

// The real gate runs here. Only what it reads from the database is faked, so
// these tests prove the rule and not which helper the sender called.
const db = vi.hoisted(() => ({
  action: vi.fn(), settings: vi.fn(), guard: vi.fn(), team: vi.fn(), insertToken: vi.fn(), track: vi.fn(),
}));
vi.mock('../../app/lib/repositories/actions.repository', () => ({ getActionRecord: db.action }));
vi.mock('../../app/lib/repositories/settings.repository', () => ({ getSettings: db.settings }));
vi.mock('../../app/lib/repositories/guardrails.repository', () => ({ getGuardDecisionById: db.guard }));
vi.mock('../../app/lib/repositories/orgsTeam.repository', () => ({ getTeamOrgAndMembers: db.team }));
vi.mock('../../app/lib/repositories/approval-channel-tokens.repository', () => ({ insertChannelToken: db.insertToken }));
vi.mock('../../app/lib/approvalNotifications', () => ({ recordSentApprovalNotification: db.track }));

const { fireTelegramApproval: send } = await import('../../app/lib/telegramApprovals');

const transport = vi.fn();
const sql = {};
const action = {
  action_id: 'act_abc12345', status: 'pending_approval', agent_id: 'openclaw-telegram', action_type: 'deploy',
  risk_score: 80, reversible: false, declared_goal: 'Private deploy example', created_by: 'usr_requester',
};

const act = { kind: 'shell', command: 'pwd' };
/** A request the strict rule lets a linked admin answer from a chat. */
const eligible = {
  ...action, action_type: 'review', agent_id: 'codex', risk_score: 10, reversible: 1,
  declared_goal: 'Bash: pwd', act_content_hash: computeActContentHash(act),
  guard_decision_id: 'gd_1', approval_expires_at: '2099-09-01T00:00:00Z',
};

const stored = (row) => db.action.mockResolvedValue(row);
const setting = (key, value) => db.settings.mockResolvedValue([{ key, value }]);
const answerAny = () => setting('DASHCLAW_APPROVALS_ANY_TELEGRAM', 'true');
const linkAdmin = (role = 'admin') => {
  vi.stubEnv('TELEGRAM_APPROVER_DASHCLAW_USER_ID', 'usr_admin');
  db.team.mockResolvedValue({ org: null, members: [{ id: 'usr_admin', role }] });
};
const sent = (call = 0) => JSON.parse(transport.mock.calls[call][1].body);
const buttons = (message) => message.reply_markup.inline_keyboard.flat();
const answerButtons = (message) => buttons(message).filter((button) => button.callback_data);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', transport);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '<bot-proof>');
  vi.stubEnv('TELEGRAM_ADMIN_CHAT_ID', '42');
  vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', 'org_1');
  vi.stubEnv('TELEGRAM_WEBHOOK_SECRET', '<webhook-proof>');
  vi.stubEnv('TELEGRAM_APPROVER_DASHCLAW_USER_ID', undefined);
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', undefined);
  vi.stubEnv('DASHCLAW_ALERTS_TELEGRAM', 'true');
  vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', undefined);
  vi.stubEnv('DASHCLAW_LOCAL_ADMIN_PASSWORD', undefined);
  vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
  vi.stubEnv('NEXTAUTH_SECRET', 'test-secret-with-enough-length');
  stored(action);
  db.settings.mockResolvedValue([]);
  db.guard.mockResolvedValue({ decision: 'require_approval', agent_id: 'codex', context: { act } });
  db.team.mockResolvedValue({ org: null, members: [] });
  db.insertToken.mockResolvedValue(true);
  transport.mockResolvedValue({ ok: true, json: async () => ({ result: { message_id: 300 } }) });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('where a request may go', () => {
  it.each([
    ['TELEGRAM_BOT_TOKEN', undefined], ['TELEGRAM_ADMIN_CHAT_ID', undefined], ['TELEGRAM_ADMIN_CHAT_ID', '@a_channel'],
    ['TELEGRAM_APPROVER_ORG_ID', undefined], ['TELEGRAM_APPROVER_ORG_ID', 'org_other'],
    ['DASHCLAW_ALERTS_TELEGRAM', 'false'],
  ])('does not send when %s is %s', async (name, value) => {
    vi.stubEnv(name, value);
    await send(action, sql, 'org_1');
    expect(db.action).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('leaves non-pending, untracked, and excluded actions in the dashboard', async () => {
    await send({ ...action, status: 'running' }, sql, 'org_1');
    await send(action, null, 'org_1');
    await send(action, sql);
    stored(null);
    await send(action, sql, 'org_1');
    stored({ ...action, status: 'running' });
    await send(action, sql, 'org_1');
    stored(action);
    setting('REMOTE_APPROVAL_ROUTING', JSON.stringify([{ category: 'deploy', destination: 'discord' }]));
    await send(action, sql, 'org_1');
    expect(transport).not.toHaveBeenCalled();
  });

  it('sends nothing when the policy cannot be read', async () => {
    db.settings.mockRejectedValue(new Error('db down'));
    await expect(send(action, sql, 'org_1')).resolves.toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ['', 'https://api.telegram.org'],
    ['http://127.0.0.1:4010', 'http://127.0.0.1:4010/telegram'],
    ['http://evil.example:4010', 'https://api.telegram.org'],
  ])('with emulator URL "%s" posts to %s', async (emulator, base) => {
    vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', emulator);
    await send(action, sql, 'org_1');
    expect(transport.mock.calls.map(([url]) => url)).toEqual([`${base}/bot<bot-proof>/sendMessage`]);
  });
});

describe('strict, the default', () => {
  it('uses the configured direct destination and tracks the delivered message', async () => {
    await send(action, sql, 'org_1');
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, request] = transport.mock.calls[0];
    expect(url).toContain('/sendMessage');
    expect(request.method).toBe('POST');
    expect(request.headers['Content-Type']).toBe('application/json');
    expect(sent()).toMatchObject({
      chat_id: '42', text: expect.stringContaining('Full review required'),
      reply_markup: { inline_keyboard: [[{ text: 'Review in DashClaw', url: expect.stringContaining('/approvals') }]] },
    });
    expect(request.body).not.toContain(action.declared_goal);
    expect(request.body).not.toContain(action.agent_id);
    expect(db.insertToken).not.toHaveBeenCalled();
    expect(db.track).toHaveBeenCalledWith(sql, {
      orgId: 'org_1', actionId: action.action_id, messageId: '300', channel: 'telegram', channelRef: '42',
    });
  });

  it('gives a linked admin one-time buttons for an eligible request, without any agent text', async () => {
    stored(eligible);
    linkAdmin();
    await send(eligible, sql, 'org_1');
    const message = sent();
    const [approve, deny] = answerButtons(message);
    const token = db.insertToken.mock.calls[0][1];
    expect(token).toMatchObject({ orgId: 'org_1', actionId: eligible.action_id, channel: 'telegram', recipient: '42' });
    expect(verifyButtonToken(approve.callback_data.slice(3), 'allow')).toEqual({ rowId: token.id });
    expect(verifyButtonToken(deny.callback_data.slice(3), 'deny')).toEqual({ rowId: token.id });
    expect(buttons(message).at(-1)).toEqual({
      text: 'Review in DashClaw', url: 'https://dashclaw.example/approvals#approval-' + eligible.action_id,
    });
    expect(message.text).toContain('Operation: Print the current directory');
    expect(message.text).not.toContain('Full review required');
    expect(message.text).not.toContain(eligible.declared_goal);
  });

  it.each([
    ['nobody is linked', () => {}, {}],
    ['the linked person is no longer an admin', () => linkAdmin('member'), {}],
    ['the linked admin created the request', () => linkAdmin(), { created_by: 'usr_admin' }],
    ['the creator is unknown', () => linkAdmin(), { created_by: null }],
    ['the request is not low risk', () => linkAdmin(), { risk_score: 40 }],
    ['a press could not be verified', () => { linkAdmin(); vi.stubEnv('TELEGRAM_WEBHOOK_SECRET', undefined); }, {}],
  ])('has only the review button when %s', async (_name, arrange, over) => {
    stored({ ...eligible, ...over });
    arrange();
    await send(eligible, sql, 'org_1');
    expect(buttons(sent()).map((button) => button.text)).toEqual(['Review in DashClaw']);
    expect(sent().text).toContain('Full review required');
    expect(db.insertToken).not.toHaveBeenCalled();
  });

  it('shows the test approval in full and answerable, whatever the routing says', async () => {
    stored({ ...action, created_by: 'system:approval-channel-test', agent_id: 'dashclaw-channel-test' });
    setting('REMOTE_APPROVAL_ROUTING', '[]');
    await send(action, sql, 'org_1');
    expect(sent().text).toContain('Request: ' + action.declared_goal);
    expect(answerButtons(sent())).toHaveLength(2);
  });

  it.each(['false', 'TRUE', '1'])('stays strict when the switch is "%s"', async (value) => {
    setting('DASHCLAW_APPROVALS_ANY_TELEGRAM', value);
    await send(action, sql, 'org_1');
    expect(buttons(sent()).map((button) => button.text)).toEqual(['Review in DashClaw']);
    expect(sent().text).not.toContain(action.declared_goal);
  });

  it('ignores a switch set in the environment or for another channel', async () => {
    vi.stubEnv('DASHCLAW_APPROVALS_ANY_TELEGRAM', 'true');
    setting('DASHCLAW_APPROVALS_ANY_DISCORD', 'true');
    await send(action, sql, 'org_1');
    expect(answerButtons(sent())).toEqual([]);
    expect(sent().text).not.toContain(action.declared_goal);
  });
});

describe('with the switch on', () => {
  beforeEach(answerAny);

  const sendRow = async (over) => {
    const row = { ...action, created_by: 'key_requester', ...over };
    stored(row);
    await send(row, sql, 'org_1');
    return sent();
  };

  it('shows the full request with buttons to an approver who is not linked to anyone', async () => {
    const message = await sendRow({ declared_goal: 'Push release/v0.4.2 to production' });
    expect(message.chat_id).toBe('42');
    for (const part of ['openclaw-telegram', 'deploy', '80', 'irreversible', 'Push release/v0.4.2 to production', action.action_id]) {
      expect(message.text).toContain(part);
    }

    // The buttons carry one-time tokens bound to this row, never the action id.
    const token = db.insertToken.mock.calls[0][1];
    expect(token).toMatchObject({ orgId: 'org_1', actionId: action.action_id, channel: 'telegram', recipient: '42' });
    const [approve, deny] = answerButtons(message);
    expect([approve.text, deny.text]).toEqual(['Approve', 'Deny']);
    expect([approve, deny].map((button) => button.callback_data.slice(0, 3))).toEqual(['ap:', 'dn:']);
    expect(verifyButtonToken(approve.callback_data.slice(3), 'allow')).toEqual({ rowId: token.id });
    expect(verifyButtonToken(deny.callback_data.slice(3), 'deny')).toEqual({ rowId: token.id });
    for (const button of [approve, deny]) {
      expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
      expect(button.callback_data).not.toContain('act_');
    }
  });

  it.each([
    ['there is no signing secret', () => vi.stubEnv('NEXTAUTH_SECRET', undefined), {}],
    ['the approval is already past its expiry', () => {}, { approval_expires_at: new Date(Date.now() - 1000).toISOString() }],
    ['the token store is down', () => db.insertToken.mockRejectedValue(new Error('db down')), {}],
    ['the linked person is no longer an admin', () => linkAdmin('member'), {}],
    ['the linked admin created the request', () => linkAdmin(), { created_by: 'usr_admin' }],
    ['the chat itself created the request', () => {}, { created_by: 'telegram:42' }],
    ['a person created it and nothing says who is answering', () => {}, { created_by: 'usr_requester' }],
  ])('still sends the full request, without answer buttons, when %s', async (_name, arrange, over) => {
    arrange();
    const message = await sendRow({ declared_goal: 'x'.repeat(6000), ...over });
    expect(answerButtons(message)).toEqual([]);
    expect(buttons(message).map((button) => button.text)).toEqual(['Review in DashClaw']);
    expect(message.text).toContain('Open DashClaw to answer this request.');
    expect(message.text).toContain('Request: xxx');
    expect(message.text.length).toBeLessThanOrEqual(4096);
  });

  it('does not take the agent\'s word that an action can be undone', async () => {
    const { text } = await sendRow({ risk_score: 10, reversible: true, declared_goal: 'read files' });
    expect(text).toContain('Risk: 10, reversibility not confirmed');
    expect(text).not.toContain('irreversible');
  });

  it('puts the plain-language sentence and its warnings before the Request line, exact command still present', async () => {
    const { text } = await sendRow({ declared_goal: 'Bash: rm -rf /tmp/build' });
    const at = ['Removes "/tmp/build" in a temporary folder and everything in it (rm).', 'Deleted files do not go to the Recycle Bin.', 'Request: Bash: rm -rf /tmp/build']
      .map((line) => text.indexOf(line));
    expect(at[0]).toBeGreaterThan(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it('adds nothing when the translator has no confident read', async () => {
    const { text } = await sendRow({ agent_id: 'a', risk_score: 50, declared_goal: 'Bash: some-tool --mystery-flag' });
    expect(text).toBe([
      'DashClaw approval needed',
      '',
      'Agent: a',
      'Action: deploy',
      'Risk: 50, irreversible',
      '',
      'This is the agent\'s own description. No command was recorded.',
      '',
      'Request: Bash: some-tool --mystery-flag',
      '',
      action.action_id,
    ].join('\n'));
  });

  it('keeps the headline intact even when the raw command is long enough to be truncated (field report 2026-08-07)', async () => {
    const { text } = await sendRow({ declared_goal: `Bash: rm -rf /tmp/${'a'.repeat(5000)}` });
    const headline = `Removes "/tmp/${'a'.repeat(54)}…" in a temporary folder and everything in it (rm).`;
    expect(text.indexOf(headline)).toBeGreaterThan(-1);
    expect(text.indexOf(headline)).toBeLessThan(text.indexOf('Request: '));
    // The cut is named, the id after it survives, and Telegram's limit is used in full.
    expect(text).toMatch(/\(\+\d+ more chars, open the approval for the rest\)/);
    expect(text.endsWith('\n' + action.action_id)).toBe(true);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text.length).toBeGreaterThan(4090);
  });
});

it('leaves a failed delivery available in the inbox and omits provider details from logs', async () => {
  transport.mockResolvedValueOnce({ ok: false, status: 503 });
  transport.mockRejectedValueOnce(new Error('request failed with <bot-proof>'));
  transport.mockRejectedValueOnce(new DOMException('timed out', 'AbortError'));
  for (let attempt = 0; attempt < 3; attempt += 1) await expect(send(action, sql, 'org_1')).resolves.toBeUndefined();
  expect(transport).toHaveBeenCalledTimes(3);
  expect(db.track).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(console.warn.mock.calls)).not.toContain('<bot-proof>');
});

it('labels reminder messages, strict and full', async () => {
  await send(action, sql, 'org_1', true);
  answerAny();
  stored({ ...action, created_by: 'key_requester' });
  await send(action, sql, 'org_1', true);
  for (const call of [0, 1]) expect(sent(call).text).toMatch(/^DashClaw approval reminder\n/);
  expect(answerButtons(sent(1))).toHaveLength(2);
});
