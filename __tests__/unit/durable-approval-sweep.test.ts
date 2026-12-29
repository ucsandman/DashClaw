import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../../app/api/cron/outcome-sweep/route';

const { sql, sendApprovalReminder, clearApprovalNotifications, publishOrgEvent } = vi.hoisted(() => ({
  sql: vi.fn(), sendApprovalReminder: vi.fn(), clearApprovalNotifications: vi.fn(), publishOrgEvent: vi.fn(),
}));

vi.mock('../../app/lib/db', () => ({ getSql: () => sql }));
vi.mock('../../app/lib/approvalSurfaces', () => ({ sendApprovalReminder }));
vi.mock('../../app/lib/approvalNotifications', () => ({ clearApprovalNotifications }));
vi.mock('../../app/lib/events', () => ({ EVENTS: { ACTION_UPDATED: 'action.updated' }, publishOrgEvent }));
vi.mock('../../app/lib/sessions', () => ({ sweepAbandonedSessions: vi.fn().mockResolvedValue([]) }));
vi.mock('../../app/lib/repositories/actions.repository', () => ({ listOrgsWithStaleOutcomes: vi.fn().mockResolvedValue([]) }));

describe('scheduled durable approval maintenance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('CRON_SECRET', 'unit-cron-token');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('dispatches only the reminders reserved by this sweep and clears expired messages', async () => {
    const expired = { org_id: 'org', action_id: 'expired', status: 'expired' };
    const pending = { org_id: 'org', action_id: 'pending', status: 'pending_approval' };
    sql.mockResolvedValueOnce([expired]).mockResolvedValueOnce([pending]).mockResolvedValue([]);
    const request = new Request('http://localhost/api/cron/outcome-sweep', {
      headers: { Authorization: 'Bearer unit-cron-token' },
    });

    const first = await GET(request);
    const second = await GET(request);
    expect(first.status).toBe(200);
    expect(first.headers.get('X-DashClaw-Approvals-Expired')).toBe('1');
    expect(first.headers.get('X-DashClaw-Approval-Reminder-Attempts')).toBe('1');
    expect(second.headers.get('X-DashClaw-Approval-Reminder-Attempts')).toBe('0');
    expect(clearApprovalNotifications).toHaveBeenCalledWith(sql, expect.objectContaining({
      orgId: 'org', actionId: 'expired', decision: 'expire',
    }));
    expect(sendApprovalReminder).toHaveBeenCalledExactlyOnceWith(pending, sql, 'org');

    const expiryQuery = sql.mock.calls[0]?.[0] as TemplateStringsArray | undefined;
    const reminderQuery = sql.mock.calls[1]?.[0] as TemplateStringsArray | undefined;
    expect(expiryQuery?.join('')).toContain('FOR UPDATE SKIP LOCKED');
    expect(reminderQuery?.join('')).toContain("a.status = 'pending_approval'");
    expect(reminderQuery?.join('')).toContain('ON CONFLICT (id) DO NOTHING');
  });
});
