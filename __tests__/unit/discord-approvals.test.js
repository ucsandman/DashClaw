import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeActContentHash } from '../../app/lib/act-content-hash';

// The real gate runs here. Only what it reads from the database is faked, so
// these tests prove the rule and not which helper the sender called.
const db = vi.hoisted(() => ({ action: vi.fn(), settings: vi.fn(), guard: vi.fn(), team: vi.fn(), track: vi.fn() }));
vi.mock('../../app/lib/repositories/actions.repository', () => ({ getActionRecord: db.action }));
vi.mock('../../app/lib/repositories/settings.repository', () => ({ getSettings: db.settings }));
vi.mock('../../app/lib/repositories/guardrails.repository', () => ({ getGuardDecisionById: db.guard }));
vi.mock('../../app/lib/repositories/orgsTeam.repository', () => ({ getTeamOrgAndMembers: db.team }));
vi.mock('../../app/lib/approvalNotifications', () => ({ recordSentApprovalNotification: db.track }));

const transport = vi.fn();
const sql = {};
const action = {
  action_id: 'act_abc12345', status: 'pending_approval', agent_id: 'my-agent', action_type: 'deploy',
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
const answerAny = () => setting('DASHCLAW_APPROVALS_ANY_DISCORD', 'true');
const linkAdmin = (role = 'admin') => {
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', 'usr_admin');
  db.team.mockResolvedValue({ org: null, members: [{ id: 'usr_admin', role }] });
};
const lastMessage = () => JSON.parse(transport.mock.calls.at(-1)[1].body);
const styles = (message) => (message.components[0]?.components ?? []).map((button) => button.style);

let send;

beforeEach(async () => {
  vi.resetAllMocks();
  // A fresh module per test empties its DM channel cache.
  vi.resetModules();
  ({ fireDiscordApproval: send } = await import('../../app/lib/discordApprovals'));
  vi.stubGlobal('fetch', transport);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('DISCORD_BOT_TOKEN', '<bot-proof>');
  vi.stubEnv('DISCORD_APPROVER_USER_ID', '42');
  vi.stubEnv('DISCORD_APPROVER_ORG_ID', 'org_1');
  vi.stubEnv('DISCORD_PUBLIC_KEY', '<public-key>');
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', undefined);
  vi.stubEnv('TELEGRAM_APPROVER_DASHCLAW_USER_ID', undefined);
  vi.stubEnv('DASHCLAW_ALERTS_DISCORD', 'true');
  vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', undefined);
  vi.stubEnv('DASHCLAW_LOCAL_ADMIN_PASSWORD', undefined);
  vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
  stored(action);
  db.settings.mockResolvedValue([]);
  db.guard.mockResolvedValue({ decision: 'require_approval', agent_id: 'codex', context: { act } });
  db.team.mockResolvedValue({ org: null, members: [] });
  transport.mockImplementation(async (url) => ({
    ok: true, json: async () => ({ id: url.endsWith('/users/@me/channels') ? '200' : '300' }),
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('where a request may go', () => {
  it.each([
    ['DISCORD_BOT_TOKEN', undefined], ['DISCORD_APPROVER_USER_ID', undefined], ['DISCORD_APPROVER_USER_ID', 'ann'],
    ['DISCORD_APPROVER_ORG_ID', undefined], ['DISCORD_APPROVER_ORG_ID', 'org_other'],
    ['DASHCLAW_ALERTS_DISCORD', 'false'],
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
    setting('REMOTE_APPROVAL_ROUTING', JSON.stringify([{ category: 'deploy', destination: 'telegram' }]));
    await send(action, sql, 'org_1');
    expect(transport).not.toHaveBeenCalled();
  });

  it('sends nothing when the policy cannot be read', async () => {
    db.settings.mockRejectedValue(new Error('db down'));
    await expect(send(action, sql, 'org_1')).resolves.toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ['', 'https://discord.com/api/v10'],
    ['http://127.0.0.1:4010', 'http://127.0.0.1:4010/discord/api/v10'],
    ['http://evil.example:4010', 'https://discord.com/api/v10'],
  ])('with emulator URL "%s" opens a DM and posts at %s', async (emulator, base) => {
    vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', emulator);
    await send(action, sql, 'org_1');
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      `${base}/users/@me/channels`, `${base}/channels/200/messages`,
    ]);
    for (const [, init] of transport.mock.calls) {
      expect(init.method).toBe('POST');
      expect(init.headers.Authorization).toBe('Bot <bot-proof>');
      // Discord may block requests without a User-Agent in this form.
      expect(init.headers['User-Agent']).toMatch(/^DiscordBot \(https:\/\/\S+, \S+\)$/);
    }
  });
});

describe('strict, the default', () => {
  it('uses the configured direct destination and tracks the delivered message', async () => {
    await send(action, sql, 'org_1');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[0][0]).toContain('/users/@me/channels');
    expect(JSON.parse(transport.mock.calls[0][1].body)).toEqual({ recipient_id: '42' });
    const [url, request] = transport.mock.calls[1];
    expect(url).toContain('/channels/200/messages');
    const message = JSON.parse(request.body);
    expect(message.embeds[0].description).toContain('Full review required');
    expect(styles(message)).toEqual([5]);
    expect(request.body).not.toContain(action.declared_goal);
    expect(request.body).not.toContain(action.agent_id);
    expect(db.track).toHaveBeenCalledWith(sql, {
      orgId: 'org_1', actionId: action.action_id, messageId: '300', channel: 'discord', channelRef: '200',
    });
  });

  it('gives a linked admin buttons for an eligible request, without any agent text', async () => {
    stored(eligible);
    linkAdmin();
    await send(eligible, sql, 'org_1');
    const message = lastMessage();
    expect(message.components[0].components).toEqual([
      { type: 2, style: 3, label: 'Approve', custom_id: 'ap:' + eligible.action_id },
      { type: 2, style: 4, label: 'Deny', custom_id: 'dn:' + eligible.action_id },
      { type: 2, style: 5, label: 'Review in DashClaw', url: 'https://dashclaw.example/approvals#approval-' + eligible.action_id },
    ]);
    expect(message.embeds[0].description).toBe('Print the current directory');
    expect(JSON.stringify(message)).not.toContain(eligible.declared_goal);
  });

  it.each([
    ['nobody is linked', () => {}, {}],
    ['the linked person is no longer an admin', () => linkAdmin('member'), {}],
    ['the linked admin created the request', () => linkAdmin(), { created_by: 'usr_admin' }],
    ['the creator is unknown', () => linkAdmin(), { created_by: null }],
    ['the request is not low risk', () => linkAdmin(), { risk_score: 40 }],
    ['a press could not be verified', () => { linkAdmin(); vi.stubEnv('DISCORD_PUBLIC_KEY', undefined); }, {}],
  ])('has only the review button when %s', async (_name, arrange, over) => {
    stored({ ...eligible, ...over });
    arrange();
    await send(eligible, sql, 'org_1');
    expect(styles(lastMessage())).toEqual([5]);
    expect(lastMessage().embeds[0].description).toContain('Full review required');
  });

  it('shows the test approval in full and answerable, whatever the routing says', async () => {
    stored({ ...action, created_by: 'system:approval-channel-test', agent_id: 'dashclaw-channel-test' });
    setting('REMOTE_APPROVAL_ROUTING', '[]');
    await send(action, sql, 'org_1');
    expect(lastMessage().embeds[0].fields.at(-1)).toMatchObject({ name: 'Request', value: action.declared_goal });
    expect(styles(lastMessage())).toEqual([3, 4, 5]);
  });

  it('ignores a switch set in the environment or for another channel', async () => {
    vi.stubEnv('DASHCLAW_APPROVALS_ANY_DISCORD', 'true');
    setting('DASHCLAW_APPROVALS_ANY_TELEGRAM', 'true');
    await send(action, sql, 'org_1');
    expect(styles(lastMessage())).toEqual([5]);
    expect(JSON.stringify(lastMessage())).not.toContain(action.declared_goal);
  });
});

describe('with the switch on', () => {
  beforeEach(answerAny);

  it('shows the full request with buttons to an approver who is not linked to anyone', async () => {
    stored({ ...action, created_by: 'key_requester' });
    await send(action, sql, 'org_1');
    const message = lastMessage();
    expect(message.embeds[0].fields.map((field) => field.value)).toEqual(['my-agent', 'deploy', '80, irreversible', action.declared_goal]);
    expect(message.components[0].components.map((button) => button.custom_id ?? button.url)).toEqual([
      'ap:' + action.action_id, 'dn:' + action.action_id, 'https://dashclaw.example/approvals#approval-' + action.action_id,
    ]);
  });

  it.each([
    ['the linked person is no longer an admin', () => linkAdmin('member'), {}],
    ['the linked admin created the request', () => linkAdmin(), { created_by: 'usr_admin' }],
    ['the approver created the request', () => {}, { created_by: 'discord:42' }],
    ['a person created it and nothing says who is answering', () => {}, { created_by: 'usr_requester' }],
  ])('shows the full request with only the review button when %s', async (_name, arrange, over) => {
    arrange();
    stored({ ...action, ...over });
    await send(action, sql, 'org_1');
    expect(styles(lastMessage())).toEqual([5]);
    expect(lastMessage().embeds[0].fields.at(-1).value).toBe(action.declared_goal);
    expect(lastMessage().embeds[0].description).toContain('Full review required');
  });
});

it('leaves a failed delivery available in the inbox and omits provider details from logs', async () => {
  transport.mockResolvedValueOnce({ ok: false, status: 503 });
  transport.mockRejectedValueOnce(new Error('request failed with <bot-proof>'));
  transport.mockRejectedValueOnce(new DOMException('timed out', 'AbortError'));
  for (let attempt = 0; attempt < 3; attempt += 1) await expect(send(action, sql, 'org_1')).resolves.toBeUndefined();
  expect(transport).toHaveBeenCalledTimes(3);
  expect(db.track).not.toHaveBeenCalled();
  expect(JSON.stringify(console.warn.mock.calls)).not.toContain('<bot-proof>');
});

it('reuses the DM channel until Discord rejects delivery, then reopens it for the next reminder', async () => {
  await send(action, sql, 'org_1');
  await send(action, sql, 'org_1');
  transport.mockResolvedValueOnce({ ok: false, status: 403 });
  await send(action, sql, 'org_1');
  await send(action, sql, 'org_1', true);
  const urls = transport.mock.calls.map(([url]) => url);
  expect(urls.filter((url) => url.endsWith('/users/@me/channels'))).toHaveLength(2);
  expect(lastMessage().embeds[0].title).toBe('DashClaw approval reminder');
  expect(db.track).toHaveBeenCalledTimes(3);
});
