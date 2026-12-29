import { beforeEach, describe, expect, it, vi } from 'vitest';

// Every lazy expiry site must rewrite the "approve me" messages it just killed.

const h = vi.hoisted(() => ({
  after: [] as Array<() => unknown>,
  sql: { marker: 'sql' },
  clear: vi.fn(async () => {}),
  sweep: vi.fn(),
  expire: vi.fn(),
  withRelations: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  after: (work: () => unknown) => { h.after.push(work); },
}));
vi.mock('../../app/lib/db', () => ({ getSql: () => h.sql }));
vi.mock('../../app/lib/org', () => ({ getOrgId: () => 'org1', getOrgRole: () => 'admin', getUserId: () => 'user1' }));
vi.mock('../../app/lib/events', () => ({ EVENTS: { ACTION_UPDATED: 'action.updated' }, publishOrgEvent: vi.fn(async () => {}) }));
vi.mock('../../app/lib/audit', () => ({ logActivity: vi.fn(), logActivityStrict: vi.fn() }));
vi.mock('../../app/lib/approvalNotifications', () => ({ clearApprovalNotifications: h.clear, recordSentApprovalNotification: vi.fn() }));
vi.mock('../../app/lib/repositories/guardrails.repository', () => ({ getPolicyById: async () => ({ id: 'gp', name: 'p' }) }));
vi.mock('../../app/lib/repositories/plan-deviations.repository', () => ({ listDeviationsForAction: async () => [] }));
vi.mock('../../app/lib/repositories/actions.repository', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sweepExpiredApprovals: h.sweep,
  expireOverdueApproval: h.expire,
  getActionWithRelations: h.withRelations,
  maybeSweepLostOutcomes: async () => [],
  getGuardContextsByIds: async () => new Map(),
  listActions: async () => ({ actions: [], total: 0, stats: {} }),
  listPendingApprovalIdsByPolicy: async () => [],
  recordBulkApprovals: async () => [],
}));

import { GET as listGET } from '../../app/api/actions/route';
import { GET as detailGET } from '../../app/api/actions/[actionId]/route';
import { POST as bulkPOST } from '../../app/api/approvals/bulk/route';

const flush = async () => { for (const work of h.after.splice(0)) await work(); };
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ action_id: `act_${i}` }));
const expiry = (actionId: string) => ({
  orgId: 'org1', actionId, decision: 'expire', resolvedBy: 'system:expiry', resolvedVia: 'expiry',
});

const sweepSites: Array<[string, () => Promise<Response>]> = [
  ['GET /api/actions?status=pending_approval', () => listGET(new Request('http://x/api/actions?status=pending_approval'))],
  ['POST /api/approvals/bulk', () => bulkPOST(new Request('http://x/api/approvals/bulk', {
    method: 'POST', body: JSON.stringify({ decision: 'deny', filter: { policy_id: 'gp' } }),
  }))],
];

beforeEach(() => {
  vi.clearAllMocks();
  h.after.length = 0;
});

describe.each(sweepSites)('%s', (_name, call) => {
  it('clears the messages of every row it expired, after the response', async () => {
    h.sweep.mockResolvedValue(rows(2));
    expect((await call()).status).toBe(200);
    expect(h.clear).not.toHaveBeenCalled();
    await flush();
    expect(h.clear.mock.calls).toEqual([[h.sql, expiry('act_0')], [h.sql, expiry('act_1')]]);
  });

  it('caps the fan-out at 25 actions', async () => {
    h.sweep.mockResolvedValue(rows(40));
    await call();
    await flush();
    expect(h.clear).toHaveBeenCalledTimes(25);
  });

  it.each([
    ['nothing expired', () => h.sweep.mockResolvedValue([])],
    ['the sweep failed', () => h.sweep.mockRejectedValue(new Error('db down'))],
  ])('clears nothing when %s', async (_case, arrange) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    arrange();
    expect((await call()).status).toBe(200);
    await flush();
    expect(h.clear).not.toHaveBeenCalled();
  });
});

describe('GET /api/actions/[actionId]', () => {
  const get = () => detailGET(new Request('http://x/api/actions/act_1'), { params: Promise.resolve({ actionId: 'act_1' }) });
  const pendingUntil = (ms: number) => ({
    action: { action_id: 'act_1', status: 'pending_approval', approval_expires_at: new Date(Date.now() + ms).toISOString() },
  });

  it('clears the messages when this read expired the approval', async () => {
    h.withRelations.mockResolvedValue(pendingUntil(-60_000));
    h.expire.mockResolvedValue({ action_id: 'act_1', status: 'expired' });
    const res = await get();
    expect((await res.json()).action.status).toBe('expired');
    expect(h.clear).not.toHaveBeenCalled();
    await flush();
    expect(h.clear.mock.calls).toEqual([[h.sql, expiry('act_1')]]);
  });

  it('clears nothing while the approval is still live', async () => {
    h.withRelations.mockResolvedValue(pendingUntil(60_000));
    await get();
    expect(h.after).toHaveLength(0);
  });

  it('clears nothing when another resolver won the race', async () => {
    h.withRelations.mockResolvedValue(pendingUntil(-60_000));
    h.expire.mockResolvedValue(null);
    await get();
    expect(h.after).toHaveLength(0);
  });
});
