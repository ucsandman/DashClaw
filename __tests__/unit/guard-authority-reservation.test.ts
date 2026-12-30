import { describe, it, expect, vi } from 'vitest';
import { applyOperatorApprovalGrant } from '../../app/lib/guard/evaluate.grants';
import { newAccumulator } from '../../app/lib/guard/evaluate.accumulator';

describe('approval authority is not spent by evaluation', () => {
  it('finds a matching grant without mutating it before a durable execution claim', async () => {
    const statements: string[] = [];
    const sql = Object.assign(vi.fn(async (parts: TemplateStringsArray) => {
      statements.push(parts.join('?'));
      return [{ action_id: 'act_approved', approved_by: 'operator', act_content_hash: null }];
    }), { query: vi.fn() });
    const acc = newAccumulator();
    acc.highestDecision = 'require_approval';
    await applyOperatorApprovalGrant({ sql, orgId: 'org_test', context: {
      agent_id: 'agent', action_type: 'write', declared_goal: 'write a fixture',
      client_capabilities: ['execution_claims'],
    } } as never, acc);
    expect(acc.highestDecision).toBe('allow');
    expect(statements).toHaveLength(1);
    expect(statements[0]).not.toMatch(/\bUPDATE\b/i);
    expect(acc).toHaveProperty('executionAuthorization', { kind: 'operator', id: 'act_approved' });
  });

  it.each([
    { mode: 'an ordinary protocol-1 retry', restrictive: false, reviewScope: undefined, approvalId: 'act_source' },
    { mode: 'a current restrictive gate', restrictive: true, reviewScope: undefined, approvalId: 'act_retry' },
    { mode: 'a previously bound review', restrictive: false, reviewScope: 'scope-original', approvalId: 'act_retry' },
  ])('selects the permitted operator-approval source for $mode', async ({ restrictive, reviewScope, approvalId }) => {
    const sql = Object.assign(vi.fn(async (_parts: TemplateStringsArray, ...values: unknown[]) => [{
      action_id: values.includes('act_retry') ? 'act_retry' : 'act_source', approved_by: 'reviewer',
    }]), { query: vi.fn() });
    const acc = newAccumulator();
    acc.highestDecision = 'require_approval';
    if (restrictive) {
      acc.gatingPolicies.push({ id: 'profile', name: 'Execution profile', ungrantable: true, scopedGrantEligible: true });
    }
    await applyOperatorApprovalGrant({ sql, orgId: 'org_test', context: {
      agent_id: 'agent', action_type: 'api', declared_goal: 'Read a test resource',
      act: { kind: 'http', request: { method: 'GET', url: 'https://example.test/' } },
      client_capabilities: ['execution_claims'], _execution_principal_id: 'requester',
      _strict_approval_action_id: 'act_retry', _durable_review_scope: reviewScope,
    } } as never, acc);
    expect(acc.executionAuthorization).toEqual({ kind: 'operator', id: approvalId });
  });

  it('does not issue deferred grant authority to clients that cannot claim it', async () => {
    const sql = Object.assign(vi.fn(async () => [{ action_id: 'act_approved' }]), { query: vi.fn() });
    const acc = newAccumulator();
    acc.highestDecision = 'require_approval';
    await applyOperatorApprovalGrant({ sql, orgId: 'org_test', context: {
      agent_id: 'agent', action_type: 'write', declared_goal: 'write a fixture',
    } } as never, acc);
    expect(acc.highestDecision).toBe('require_approval');
    expect(sql).not.toHaveBeenCalled();
  });
});
