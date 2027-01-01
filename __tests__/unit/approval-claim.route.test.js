// PATCH /api/actions/:id { claim_approval } and the field that announces it.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRequest } from '../helpers.js';

const { mockSql, mockGetActionWithRelations } = vi.hoisted(() => ({
  mockSql: Object.assign(vi.fn(async () => []), { query: vi.fn(async () => []) }),
  mockGetActionWithRelations: vi.fn(),
}));
vi.mock('@/lib/db.js', () => ({ getSql: () => mockSql }));
vi.mock('@/lib/repositories/actions.repository.js', () => ({
  getActionWithRelations: mockGetActionWithRelations,
  isApprovalOverdue: () => false,
}));

import { GET, PATCH } from '@/api/actions/[actionId]/route.js';

const ATTEMPT = 'attempt-0123456789';
const ctx = { params: Promise.resolve({ actionId: 'act_1' }) };
const patch = async (body) => {
  const res = await PATCH(makeRequest('http://localhost/api/actions/act_1', { headers: { 'x-org-id': 'org_1', 'x-user-id': 'key_1' }, body }), ctx);
  return { status: res.status, body: await res.json() };
};

describe('approval claim route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSql.query.mockReset();
    mockSql.query.mockResolvedValue([]);
  });

  it('claims for the authenticated caller', async () => {
    mockSql.query.mockResolvedValueOnce([{ execution_claimed_at: '2027-01-01T00:00:00Z' }]);
    expect(await patch({ claim_approval: true, attempt_id: ATTEMPT })).toEqual({
      status: 200,
      body: { claimed: true, action_id: 'act_1', attempt_id: ATTEMPT, claimed_at: '2027-01-01T00:00:00Z' },
    });
    expect(mockSql.query.mock.calls[0][1]).toEqual(['org_1', 'act_1', 'key_1', ATTEMPT]);
  });

  it.each([
    [{ has_protocol: true, approved: true, same_principal: true }, 'claimed_by_the_call'],
    [{ has_protocol: false, approved: false, same_principal: true }, 'not_approved'],
    [{ has_protocol: false, approved: true, same_principal: false }, 'other_principal'],
    [{ has_protocol: false, approved: true, same_principal: true }, 'already_used'],
  ])('refuses with a reason: %j', async (facts, claim_reason) => {
    mockSql.query.mockResolvedValueOnce([]).mockResolvedValueOnce([facts]);
    const out = await patch({ claim_approval: true, attempt_id: ATTEMPT });
    expect(out.status).toBe(409);
    expect(out.body).toMatchObject({ code: 'APPROVAL_CLAIM_REFUSED', claim_reason });
  });

  it('answers 404 for an unknown action and 500 when the claim cannot be stored', async () => {
    expect((await patch({ claim_approval: true, attempt_id: ATTEMPT })).status).toBe(404);
    mockSql.query.mockRejectedValueOnce(new Error('database unavailable'));
    expect((await patch({ claim_approval: true, attempt_id: ATTEMPT })).status).toBeGreaterThanOrEqual(500);
  });

  it('accepts no other field and no loose value', async () => {
    for (const body of [{ claim_approval: true }, { claim_approval: 'true', attempt_id: ATTEMPT },
      { claim_approval: true, attempt_id: 'short' }, { claim_approval: true, attempt_id: ATTEMPT, status: 'completed' }]) {
      expect(await patch(body)).toMatchObject({ status: 400, body: { code: 'INVALID_APPROVAL_CLAIM' } });
    }
    expect(mockSql.query).not.toHaveBeenCalled();
  });

  it('announces the claim only on a record whose client does not claim its own execution', async () => {
    const read = async (execution_protocol) => {
      mockGetActionWithRelations.mockResolvedValueOnce({ action: { action_id: 'act_1', status: 'running', execution_protocol } });
      return (await GET(makeRequest('http://localhost/api/actions/act_1', { headers: { 'x-org-id': 'org_1' } }), ctx)).json();
    };
    expect((await read(null)).approval_claim_required).toBe(true);
    expect('approval_claim_required' in (await read(1))).toBe(false);
    expect('approval_claim_required' in (await read(2))).toBe(false);
  });
});
