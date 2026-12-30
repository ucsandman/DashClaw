import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SqlTag } from '../../app/lib/types/db';

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  record: vi.fn(),
  expire: vi.fn(),
  overdue: vi.fn(),
  prepared: vi.fn(),
  open: vi.fn(),
  cleared: vi.fn(),
  sent: vi.fn(),
  audit: vi.fn(),
  event: vi.fn(),
  webhook: vi.fn(),
  calibration: vi.fn(),
}));

vi.mock('../../app/lib/remoteApprovals', async (load) => ({
  ...await load<typeof import('../../app/lib/remoteApprovals')>(),
  prepareRemoteApproval: mocks.prepared,
}));
vi.mock('../../app/lib/repositories/actions.repository', () => ({
  getActionStatus: mocks.status,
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
  vi.stubEnv('DASHCLAW_ALERTS_DISCORD', 'true');
  mocks.open.mockResolvedValue(tracked);
  mocks.status.mockResolvedValue({ status: 'pending_approval' });
  mocks.prepared.mockResolvedValue({ operatorId: 'usr_admin', preview: { choices: ['allow', 'deny'] } });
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
  mocks.prepared.mockResolvedValueOnce({ operatorId: 'usr_admin', preview: { choices: [] } });
  mocks.prepared.mockResolvedValueOnce({ operatorId: null, preview: { choices: ['allow', 'deny'] } });
  expect(await resolveRemoteApproval(sql, input)).toBe('review');
  expect(await resolveRemoteApproval(sql, input)).toBe('review');
  expect(mocks.record).not.toHaveBeenCalled();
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
  expect(fetchMock).toHaveBeenCalledTimes(3);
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
