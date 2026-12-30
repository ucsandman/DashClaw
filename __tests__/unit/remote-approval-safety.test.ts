import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computeActContentHash } from '../../app/lib/act-content-hash';
import { buildRemoteApprovalPreview, remoteApprovalChannels, remoteApprovalOperator } from '../../app/lib/remoteApprovals';
import type { SqlTag } from '../../app/lib/types/db';
import { buildTelegramMessage } from '../../app/lib/telegramApprovals';
import { buildEmbedPayload } from '../../app/lib/discordApprovals';
import { parseRemoteApprovalRouting, selectRemoteApprovalDestination } from '../../app/lib/remoteApprovalRouting';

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

beforeEach(() => vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example'));
afterEach(() => vi.unstubAllEnvs());

it.each(['pwd', 'ls', 'ls -a', 'ls -l'])('enables buttons for a complete bound read-only operation %s', (command) => {
  const bound = boundShell(command);
  const preview = buildRemoteApprovalPreview(bound.action, bound.guard, true);
  expect(preview).toMatchObject({ interactive: true, target: 'Current directory', agent: 'codex' });
  expect(buildTelegramMessage(bound.action, preview).reply_markup.inline_keyboard.flat()).toEqual([
    { text: 'Approve', callback_data: 'ap:' + action.action_id },
    { text: 'Deny', callback_data: 'dn:' + action.action_id },
    { text: 'Review in DashClaw', url: 'https://dashclaw.example/approvals#approval-' + action.action_id },
  ]);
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
  const telegram = buildTelegramMessage(entry, preview);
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
  vi.stubEnv('DISCORD_BOT_TOKEN', undefined);
  const sql = vi.fn().mockResolvedValue([{
    value: JSON.stringify([{ category: 'review', destination: 'discord', environment: 'production' }]),
  }]);
  expect(await remoteApprovalChannels(sql as unknown as SqlTag, 'org_1', action, null)).toEqual([]);
  expect(await remoteApprovalChannels(sql as unknown as SqlTag, 'org_other', action, null)).toEqual([]);
  expect(sql).toHaveBeenCalledTimes(1);
});

it('permits only a current, linked admin whose DashClaw identity differs from the requester', async () => {
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', 'usr_admin');
  vi.stubEnv('DISCORD_PUBLIC_KEY', '<application-public-key>');
  vi.stubEnv('DISCORD_BOT_TOKEN', '<bot-proof>');
  vi.stubEnv('DISCORD_APPROVER_USER_ID', '42');
  vi.stubEnv('DISCORD_APPROVER_ORG_ID', 'org_1');
  const sql = vi.fn((query: TemplateStringsArray) => Promise.resolve(
    query.join('').includes('FROM users') ? [{ id: 'usr_admin', role: 'admin' }] : [{ id: 'org_1' }],
  ));
  const check = (requester: string) => remoteApprovalOperator(sql as unknown as SqlTag, 'org_1', 'discord', { created_by: requester });
  expect(await check('usr_admin')).toBeNull();
  expect(await check('discord:42')).toBeNull();
  expect(sql).not.toHaveBeenCalled();
  expect(await check('usr_requester')).toBe('usr_admin');
  sql.mockResolvedValue([{ id: 'usr_admin', role: 'member' }]);
  expect(await check('usr_requester')).toBeNull();
  vi.stubEnv('DISCORD_PUBLIC_KEY', undefined);
  expect(await check('usr_requester')).toBeNull();
});
