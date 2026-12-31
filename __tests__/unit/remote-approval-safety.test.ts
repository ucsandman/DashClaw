import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computeActContentHash } from '../../app/lib/act-content-hash';
import { loadApprovalGate } from '../../app/lib/approval-channels/policy';
import { buildRemoteApprovalPreview } from '../../app/lib/remoteApprovals';
import type { SqlTag } from '../../app/lib/types/db';
import { buildTelegramMessage, fireTelegramApproval } from '../../app/lib/telegramApprovals';
import { buildEmbedPayload, fireDiscordApproval } from '../../app/lib/discordApprovals';
import { parseRemoteApprovalRouting, selectRemoteApprovalDestination } from '../../app/lib/remoteApprovalRouting';

const db = vi.hoisted(() => ({ action: vi.fn(), settings: vi.fn(), guard: vi.fn(), team: vi.fn() }));
vi.mock('../../app/lib/repositories/actions.repository', () => ({ getActionRecord: db.action }));
vi.mock('../../app/lib/repositories/settings.repository', () => ({ getSettings: db.settings }));
vi.mock('../../app/lib/repositories/guardrails.repository', () => ({ getGuardDecisionById: db.guard }));
vi.mock('../../app/lib/repositories/orgsTeam.repository', () => ({ getTeamOrgAndMembers: db.team }));

const sql = {} as SqlTag;
const buttons = { allow: 'one-time-allow', deny: 'one-time-deny' };

const action = {
  action_id: 'act_550e8400-e29b-41d4-a716-446655440000',
  status: 'pending_approval',
  action_type: 'review',
  agent_id: 'codex',
  risk_score: '20',
  reversible: 1,
  systems_touched: '["shell"]',
  side_effects: '[]',
  artifacts_created: '[]',
  approval_expires_at: '2099-09-01T00:00:00Z',
};

const boundShell = (command: string) => {
  const act = { kind: 'shell', command };
  return {
    action: { ...action, declared_goal: 'Bash: ' + command, act_content_hash: computeActContentHash(act) },
    guard: {
      decision: 'require_approval', agent_id: action.agent_id,
      context: JSON.stringify({
        act, tool: { name: 'Bash', category: 'execution', required_permission: 'execute' },
        systems_touched: ['shell'], intel: { bash: { intent: 'readonly', reversible: true } },
      }),
    },
  };
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
  vi.stubEnv('TELEGRAM_APPROVER_DASHCLAW_USER_ID', undefined);
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', undefined);
  vi.stubEnv('DASHCLAW_LOCAL_ADMIN_PASSWORD', undefined);
  db.settings.mockResolvedValue([]);
  db.team.mockResolvedValue({ org: null, members: [] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(['pwd', 'ls', 'ls -a', 'ls -l'])('enables buttons for a complete bound read-only operation %s', (command) => {
  const bound = boundShell(command);
  const preview = buildRemoteApprovalPreview(bound.action, bound.guard, true);
  expect(preview).toMatchObject({ interactive: true, target: 'Current directory', agent: 'codex' });
  const review = { text: 'Review in DashClaw', url: 'https://dashclaw.example/approvals#approval-' + action.action_id };
  // Telegram does not sign the update body, so a button carries a one-time token and never the action id.
  expect(buildTelegramMessage(bound.action, preview, { buttons }).reply_markup.inline_keyboard.flat()).toEqual([
    { text: 'Approve', callback_data: 'ap:' + buttons.allow },
    { text: 'Deny', callback_data: 'dn:' + buttons.deny },
    review,
  ]);
  const withoutTokens = buildTelegramMessage(bound.action, preview);
  expect(withoutTokens.reply_markup.inline_keyboard.flat()).toEqual([review]);
  expect(withoutTokens.text).toContain('Full review required');
  const payload = buildEmbedPayload(bound.action, preview);
  expect(payload.components[0]?.components.map((button) => button.style)).toEqual([3, 4, 5]);
  expect(payload.allowed_mentions.parse).toEqual([]);
});

it('withholds arbitrary goal, agent attribution, target and policy text', () => {
  const privateValue = 'sample-private-value';
  const entry = {
    ...action, agent_id: privateValue, action_type: 'api', declared_goal: 'HTTP: ' + privateValue.repeat(200),
  };
  const guard = {
    decision: 'require_approval', reason: privateValue, matched_policies: [privateValue],
    context: { act: { kind: 'http', request: { url: 'https://example.test/' + privateValue, headers: { Authorization: privateValue } } } },
  };
  const preview = buildRemoteApprovalPreview(entry, guard, true);
  expect(preview).toMatchObject({ interactive: false, summary: 'HTTP request', target: 'Endpoint in DashClaw', policyCount: 1 });
  // Tokens alone do not make a request answerable.
  const telegram = buildTelegramMessage(entry, preview, { buttons });
  const discord = buildEmbedPayload(entry, preview);
  expect(JSON.stringify([telegram, discord])).not.toContain(privateValue);
  expect(telegram.reply_markup.inline_keyboard.flat().every((button) => !button.callback_data)).toBe(true);
  expect(discord.components[0]?.components.map((button) => button.style)).toEqual([5]);
});

it('requires review when binding or conflicting evidence prevents a complete safe preview', () => {
  const bound = boundShell('pwd');
  const contexts = [
    { act: { kind: 'shell', command: 'pwd', cwd: '/private' } },
    { act: { kind: 'shell', command: 'pwd' }, write_paths: ['/private'] },
    { act: { kind: 'shell', command: 'pwd' }, act_truncated: true },
    { act: { kind: 'shell', command: 'pwd' }, intel: { bash: { intent: 'write' } } },
    { act: { kind: 'shell', command: 'pwd' }, tool: { name: 'Write', category: 'file_io' } },
    { act: { kind: 'shell', command: 'pwd' }, systems_touched: ['database'] },
  ];
  for (const context of contexts) {
    const actionWithHash = { ...bound.action, act_content_hash: computeActContentHash(context.act) };
    expect(buildRemoteApprovalPreview(actionWithHash, { ...bound.guard, context }, true).interactive).toBe(false);
  }
  expect(buildRemoteApprovalPreview({ ...bound.action, act_content_hash: null }, bound.guard, true).interactive).toBe(false);
  expect(buildRemoteApprovalPreview({ ...bound.action, risk_score: '40' }, bound.guard, true).interactive).toBe(false);
  expect(buildRemoteApprovalPreview(bound.action, bound.guard, false).interactive).toBe(false);
});

it('uses the first matching routing rule and sends unmatched requests to the inbox', () => {
  const rules = parseRemoteApprovalRouting(JSON.stringify([
    { agent: 'codex', environment: 'production', category: 'review', risk: 'high', policy: 'pol_abc', destination: 'discord' },
    { category: 'deploy', destination: 'telegram' },
  ]));
  expect(rules).toHaveLength(2);
  const facts = { agent: 'codex', environment: 'production', category: 'review', riskScore: 70, policies: ['pol_abc'] };
  expect(selectRemoteApprovalDestination(rules!, facts)).toBe('discord');
  expect(selectRemoteApprovalDestination(rules!, { ...facts, riskScore: 69 })).toBe('dashboard');
  expect(selectRemoteApprovalDestination(rules!, { ...facts, environment: 'preview' })).toBe('dashboard');
  expect(parseRemoteApprovalRouting('[{"destination":"another_org"}]')).toBeNull();
});

it('keeps requests in the dashboard when an explicitly selected destination is missing', async () => {
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('TELEGRAM_ADMIN_CHAT_ID', '42');
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '<bot-proof>');
  vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', 'org_1');
  vi.stubEnv('DASHCLAW_ALERTS_TELEGRAM', 'true');
  vi.stubEnv('DISCORD_APPROVER_USER_ID', '42');
  vi.stubEnv('DISCORD_APPROVER_ORG_ID', 'org_1');
  vi.stubEnv('DISCORD_BOT_TOKEN', undefined);
  const transport = vi.fn(async (_url: string) => ({ ok: false, status: 503 }));
  vi.stubGlobal('fetch', transport);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  db.action.mockResolvedValue(action);
  const route = (destination: string) => db.settings.mockResolvedValue([{
    key: 'REMOTE_APPROVAL_ROUTING', value: JSON.stringify([{ category: 'review', destination, environment: 'production' }]),
  }]);
  const sendAll = async (orgId: string) => {
    await fireTelegramApproval(action, sql, orgId);
    await fireDiscordApproval(action, sql, orgId);
  };

  route('discord');
  const gate = await loadApprovalGate(sql, 'org_1', action.action_id);
  expect([gate!.routedTo('telegram'), gate!.routedTo('discord'), gate!.routedTo('slack')]).toEqual([false, true, false]);
  await sendAll('org_1');
  expect(transport).not.toHaveBeenCalled();

  // The same request does go out once the rule names a destination that is set up.
  route('telegram');
  await sendAll('org_1');
  expect(transport.mock.calls.map(([url]) => url)).toEqual(['https://api.telegram.org/bot<bot-proof>/sendMessage']);

  // Another org never reaches the configured chat, nor even has its policy read for it.
  vi.clearAllMocks();
  await sendAll('org_other');
  expect(transport).not.toHaveBeenCalled();
  expect(db.action).not.toHaveBeenCalled();
  expect(db.settings).not.toHaveBeenCalled();
});

it.each([
  ['discord', 'DISCORD_APPROVER_USER_ID', 'DISCORD_PUBLIC_KEY'],
  ['telegram', 'TELEGRAM_ADMIN_CHAT_ID', 'TELEGRAM_WEBHOOK_SECRET'],
] as const)('permits only a current, linked admin whose DashClaw identity differs from the requester on %s', async (channel, approverKey, receiveKey) => {
  const prefix = channel.toUpperCase();
  vi.stubEnv(`${prefix}_APPROVER_DASHCLAW_USER_ID`, 'usr_admin');
  vi.stubEnv(receiveKey, '<receive-proof>');
  vi.stubEnv(`${prefix}_BOT_TOKEN`, '<bot-proof>');
  vi.stubEnv(approverKey, '42');
  vi.stubEnv(`${prefix}_APPROVER_ORG_ID`, 'org_1');
  vi.stubEnv(`DASHCLAW_ALERTS_${prefix}`, 'true');
  const bound = boundShell('pwd');
  db.guard.mockResolvedValue(bound.guard);
  const members = (role: string) => db.team.mockResolvedValue({ org: null, members: [{ id: 'usr_admin', role }] });
  const check = async (requester: string | null, { actor = `${channel}:42`, orgId = 'org_1' } = {}) => {
    db.action.mockResolvedValue({ ...bound.action, guard_decision_id: 'gd_1', created_by: requester });
    const gate = await loadApprovalGate(sql, orgId, action.action_id);
    const approver = gate!.approver(channel, actor);
    expect(gate!.preview(channel, actor).choices).toEqual(approver ? ['allow', 'deny'] : []);
    return approver;
  };

  members('admin');
  expect(await check('usr_requester')).toEqual({ recordedAs: 'usr_admin', adminId: 'usr_admin' });
  expect(db.team).toHaveBeenCalledWith(sql, 'org_1');
  expect(await check('usr_admin')).toBeNull();
  expect(await check(`${channel}:42`)).toBeNull();
  // Without a known requester nobody can be shown to be somebody else.
  expect(await check(null)).toBeNull();
  expect(await check('usr_requester', { actor: `${channel}:43` })).toBeNull();
  expect(await check('usr_requester', { orgId: 'org_other' })).toBeNull();

  members('member');
  expect(await check('usr_requester')).toBeNull();
  members('admin');
  vi.stubEnv(`${prefix}_APPROVER_DASHCLAW_USER_ID`, undefined);
  expect(await check('usr_requester')).toBeNull();
  vi.stubEnv(`${prefix}_APPROVER_DASHCLAW_USER_ID`, 'usr_admin');
  vi.stubEnv(receiveKey, undefined);
  expect(await check('usr_requester')).toBeNull();
});
