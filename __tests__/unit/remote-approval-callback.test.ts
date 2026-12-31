import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computeActContentHash } from '../../app/lib/act-content-hash';
import type { SqlTag } from '../../app/lib/types/db';

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  record: vi.fn(),
  expire: vi.fn(),
  overdue: vi.fn(),
  action: vi.fn(),
  settings: vi.fn(),
  guard: vi.fn(),
  team: vi.fn(),
  supersede: vi.fn(),
  open: vi.fn(),
  cleared: vi.fn(),
  sent: vi.fn(),
  audit: vi.fn(),
  event: vi.fn(),
  webhook: vi.fn(),
  calibration: vi.fn(),
}));

// The real gate runs here: only what it reads from the database is faked.
vi.mock('../../app/lib/repositories/settings.repository', () => ({ getSettings: mocks.settings }));
vi.mock('../../app/lib/repositories/guardrails.repository', () => ({ getGuardDecisionById: mocks.guard }));
vi.mock('../../app/lib/repositories/orgsTeam.repository', () => ({ getTeamOrgAndMembers: mocks.team }));
vi.mock('../../app/lib/repositories/approval-channel-tokens.repository', () => ({ supersedeTokensForAction: mocks.supersede }));
vi.mock('../../app/lib/repositories/actions.repository', () => ({
  getActionStatus: mocks.status,
  getActionRecord: mocks.action,
  getActionSummary: async () => ({ action_id: 'act_1', agent_id: 'codex', risk_score: 10 }),
  recordApproval: mocks.record,
  expireOverdueApproval: mocks.expire,
  isApprovalOverdue: mocks.overdue,
}));
vi.mock('../../app/lib/repositories/approval-notifications.repository', () => ({
  listOpenApprovalNotifications: mocks.open,
  markApprovalNotificationsCleared: mocks.cleared,
  recordApprovalNotification: mocks.sent,
}));
vi.mock('../../app/lib/audit', () => ({ logActivityStrict: mocks.audit }));
vi.mock('../../app/lib/events', () => ({ EVENTS: { ACTION_UPDATED: 'action.updated' }, publishOrgEvent: mocks.event }));
vi.mock('../../app/lib/webhooks', () => ({ fireWebhooksForApproval: mocks.webhook }));
vi.mock('../../app/lib/guard/calibration-feedback', () => ({ ingestApprovalAdjudication: mocks.calibration }));

const { resolveRemoteApproval } = await import('../../app/lib/remoteApprovalCallback');
const { clearApprovalNotifications, recordSentApprovalNotification } = await import('../../app/lib/approvalNotifications');
const sql = vi.fn() as unknown as SqlTag;
const fetchMock = vi.fn();
const tracked = [
  { id: 'first', channel: 'discord', message_id: '100', channel_ref: '200' },
  { id: 'second', channel: 'telegram', message_id: '300', channel_ref: '400' },
  { id: 'reminder', channel: 'discord', message_id: '101', channel_ref: '200' },
];
const act = { kind: 'shell', command: 'pwd' };
const eligible = {
  action_id: 'act_1', status: 'pending_approval', action_type: 'review', agent_id: 'codex', risk_score: 10, reversible: 1,
  declared_goal: 'Bash: pwd', act_content_hash: computeActContentHash(act), guard_decision_id: 'gd_1',
  approval_expires_at: '2099-09-01T00:00:00Z', created_by: 'usr_requester',
};
const input = {
  orgId: 'org_1', actionId: 'act_1', channel: 'discord', messageId: '100',
  channelRef: '200', providerUserId: '12', decision: 'allow',
} as const;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('DISCORD_BOT_TOKEN', '<discord-token>');
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '<telegram-token>');
  vi.stubEnv('DISCORD_APPROVER_USER_ID', '12');
  vi.stubEnv('DISCORD_APPROVER_ORG_ID', 'org_1');
  vi.stubEnv('DISCORD_PUBLIC_KEY', '<public-key>');
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', 'usr_admin');
  vi.stubEnv('DASHCLAW_ALERTS_DISCORD', 'true');
  vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocks.open.mockResolvedValue(tracked);
  mocks.status.mockResolvedValue({ status: 'pending_approval' });
  mocks.action.mockResolvedValue(eligible);
  mocks.settings.mockResolvedValue([]);
  mocks.guard.mockResolvedValue({ decision: 'require_approval', agent_id: 'codex', context: { act } });
  mocks.team.mockResolvedValue({ org: null, members: [{ id: 'usr_admin', role: 'admin' }] });
  mocks.audit.mockResolvedValue(undefined);
  mocks.record.mockResolvedValue({ status: 'running' });
  fetchMock.mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('requires both the configured provider identity and a tracked org, channel, and message', async () => {
  expect(await resolveRemoteApproval(sql, { ...input, providerUserId: '13' })).toBe('untracked');
  expect(await resolveRemoteApproval(sql, { ...input, orgId: 'org_other' })).toBe('untracked');
  expect(await resolveRemoteApproval(sql, { ...input, channelRef: '199' })).toBe('untracked');
  expect(await resolveRemoteApproval(sql, { ...input, messageId: '199' })).toBe('untracked');
  expect(mocks.record).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('requires current remote eligibility and a DashClaw operator', async () => {
  mocks.action.mockResolvedValueOnce({ ...eligible, risk_score: 40 });
  expect(await resolveRemoteApproval(sql, input)).toBe('review');
  mocks.team.mockResolvedValueOnce({ org: null, members: [{ id: 'usr_admin', role: 'member' }] });
  expect(await resolveRemoteApproval(sql, input)).toBe('review');
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', undefined);
  expect(await resolveRemoteApproval(sql, input)).toBe('review');
  expect(mocks.record).not.toHaveBeenCalled();
});

it('records nothing while the policy cannot be read', async () => {
  mocks.settings.mockRejectedValue(new Error('db down'));
  expect(await resolveRemoteApproval(sql, input)).toBe('failed');
  expect(mocks.record).not.toHaveBeenCalled();
});

it('takes the answer from a reminder copy, and from an unlinked approver once the switch is on', async () => {
  expect(await resolveRemoteApproval(sql, { ...input, messageId: '101' })).toBe('approved');
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', undefined);
  mocks.action.mockResolvedValue({ ...eligible, risk_score: 95, action_type: 'deploy', created_by: 'key_requester' });
  mocks.settings.mockResolvedValue([{ key: 'DASHCLAW_APPROVALS_ANY_DISCORD', value: 'true' }]);
  expect(await resolveRemoteApproval(sql, { ...input, decision: 'deny' })).toBe('denied');
  expect(mocks.record.mock.calls.map((call) => call[3].userId)).toEqual(['usr_admin', 'discord:12']);
});

it('records one winner, emits one audit and webhook, and clears every tracked copy', async () => {
  mocks.record.mockImplementation(async (_sql, _org, _id, values) => {
    if (values.decision !== 'allow') return null;
    mocks.status.mockResolvedValue({ status: 'running' });
    return { status: 'running' };
  });
  const result = await Promise.all([
    resolveRemoteApproval(sql, input),
    resolveRemoteApproval(sql, { ...input, decision: 'deny' }),
  ]);
  expect(result).toEqual(['approved', 'closed']);
  expect(mocks.record).toHaveBeenCalledWith(sql, input.orgId, input.actionId,
    expect.objectContaining({ userId: 'usr_admin', decision: 'allow' }));
  expect(mocks.audit).toHaveBeenCalledTimes(1);
  expect(mocks.webhook).toHaveBeenCalledTimes(1);
  expect(mocks.cleared).toHaveBeenCalledWith(sql, input.orgId, input.actionId, ['first', 'second', 'reminder']);
  expect(mocks.supersede).toHaveBeenCalledWith(sql, input.orgId, input.actionId);
  const edits = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(edits.map((edit) => edit.content ?? edit.text)).toEqual(Array(3).fill('Approved in DashClaw.'));
});

it('expires a tracked overdue action without recording a decision', async () => {
  mocks.overdue.mockReturnValue(true);
  mocks.expire.mockResolvedValue({ status: 'expired' });
  expect(await resolveRemoteApproval(sql, input)).toBe('expired');
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.cleared).toHaveBeenCalledTimes(1);
});

it('leaves a timed-out message open for a later cleanup attempt', async () => {
  fetchMock.mockRejectedValueOnce(new Error('timeout'));
  await clearApprovalNotifications(sql, { ...input, resolvedBy: 'usr_admin' });
  expect(mocks.cleared).toHaveBeenCalledWith(sql, input.orgId, input.actionId, ['second', 'reminder']);
});

it('clears a message that arrives after the action has already resolved', async () => {
  mocks.status.mockResolvedValue({ status: 'running' });
  await recordSentApprovalNotification(sql, { ...input, channel: 'discord' });
  expect(mocks.sent).toHaveBeenCalled();
  expect(mocks.cleared).toHaveBeenCalledTimes(1);
});

it.each([
  ['running', 'Approved in DashClaw.'],
  ['failed', 'Denied in DashClaw.'],
  ['expired', 'Expired'],
  ['cancelled', 'This approval is closed.'],
])('a message tracked after the request was already %s says what happened, on every channel', async (status, text) => {
  mocks.status.mockResolvedValue({ status });
  mocks.open.mockResolvedValue(tracked);
  await recordSentApprovalNotification(sql, { orgId: 'org_1', actionId: 'act_1', channel: 'discord', messageId: '100', channelRef: '200' });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  for (const [, init] of fetchMock.mock.calls) {
    const body = JSON.parse(init.body);
    expect(body.content ?? body.text).toContain(text);
  }
});
