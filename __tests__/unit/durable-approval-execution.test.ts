import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqlTag } from '../../app/lib/types/db';
import { durableIntentDigest, attachRecordedApproval } from '../../app/lib/guard/durable-approval';
import { computeApprovalExpiry } from '../../app/lib/repositories/actions.repository.approvals';
import { authorizeActionExecutionDetailed } from '../../app/lib/guard/execution';

const { evaluateGuard, getExecutionCandidate, claimActionExecution, getActionCancelFacts } = vi.hoisted(() => ({
  evaluateGuard: vi.fn(), getExecutionCandidate: vi.fn(), claimActionExecution: vi.fn(), getActionCancelFacts: vi.fn(),
}));

vi.mock('../../app/lib/guard/evaluate', () => ({ evaluateGuard }));
vi.mock('../../app/lib/repositories/actions.repository.execution', () => ({
  getExecutionCandidate, claimActionExecution, getActionCancelFacts,
}));

const sql = vi.fn() as unknown as SqlTag;
const act = { kind: 'shell', command: 'publish --staging' };
const intent = { act, action_type: 'deploy', declared_goal: 'Publish staging', risk_score: 65 };
const claim = {
  orgId: 'org', actionId: 'act_approval', principalId: 'key_requester', attemptId: 'attempt_000000001', act,
  identity: { agent_id: 'agent', verified: true, verification_status: 'verified' },
};
const liveClaim = { ...claim, liveContext: intent };

describe('durable approval authority', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getExecutionCandidate.mockResolvedValue({
      execution_protocol: 2, identity_verified: true, action_type: 'deploy',
      guard_context: JSON.stringify({
        _durable_approval_context_digest: durableIntentDigest(intent),
        _durable_review_scope: 'original-review-scope',
        replay_status: 'old', risk_score: 10,
      }),
    });
  });

  it('sets a human deadline independently of the legacy worker polling window', () => {
    expect(computeApprovalExpiry(5, 0, 86_400)).toBe('1970-01-02T00:00:00.000Z');
    expect(computeApprovalExpiry(5, 0)).toBe('1970-01-01T00:15:05.000Z');
  });

  it('keeps durable retries bound to the held row without masking a new block', () => {
    const pending = { decision: 'allow' };
    attachRecordedApproval(pending, { approvalExpiresAt: '2026-12-29T00:00:00.000Z' });
    expect(pending).toMatchObject({ decision: 'require_approval', approval_mode: 'durable', strict_execution_claim: true });
    const blocked = { decision: 'block' };
    attachRecordedApproval(blocked, { approvalExpiresAt: '2026-12-29T00:00:00.000Z' });
    expect(blocked.decision).toBe('block');
  });

  it('rejects a missing or changed live context before inspecting grant authority', async () => {
    await expect(authorizeActionExecutionDetailed(sql, claim)).resolves.toMatchObject({
      claim: null, reason: 'fresh_context_required', strict: true,
    });
    await expect(authorizeActionExecutionDetailed(sql, {
      ...liveClaim, liveContext: { ...intent, declared_goal: 'Publish production' },
    })).resolves.toMatchObject({ claim: null, reason: 'intent_changed', strict: true });
    expect(evaluateGuard).not.toHaveBeenCalled();
    expect(claimActionExecution).not.toHaveBeenCalled();
  });

  it('honors a current block, even when older context and human approval would allow', async () => {
    evaluateGuard.mockResolvedValue({ decision: 'block', decision_id: 'new-block' });
    await expect(authorizeActionExecutionDetailed(sql, liveClaim)).resolves.toMatchObject({
      claim: null, reason: 'decision_not_permissive', strict: true,
    });
    expect(evaluateGuard).toHaveBeenCalledWith('org', expect.objectContaining({
      action_id: 'act_approval', _durable_approval_action_id: 'act_approval',
      _durable_review_scope: 'original-review-scope', _execution_principal_id: 'key_requester',
      risk_score: 65,
    }), sql);
    expect(evaluateGuard.mock.calls[0]?.[1]).not.toHaveProperty('replay_status');
    expect(claimActionExecution).not.toHaveBeenCalled();
  });

  it('refuses a durable task request without an original verified task revision', async () => {
    const taskIntent = { ...intent, task_id: 'task_1' };
    getExecutionCandidate.mockResolvedValue({
      execution_protocol: 2, identity_verified: true,
      guard_context: { task_id: 'task_1', _durable_approval_context_digest: durableIntentDigest(taskIntent) },
    });
    await expect(authorizeActionExecutionDetailed(sql, { ...claim, liveContext: taskIntent })).resolves.toMatchObject({
      claim: null, reason: 'task_changed', strict: true,
    });
    expect(evaluateGuard).not.toHaveBeenCalled();
    expect(claimActionExecution).not.toHaveBeenCalled();
  });

  it('refuses to continue when the atomic claim finds the reviewed task revision changed', async () => {
    const taskIntent = { ...intent, task_id: 'task_1' };
    getExecutionCandidate.mockResolvedValue({
      execution_protocol: 2, identity_verified: true,
      guard_context: { task_id: 'task_1', _permission_task_revision: '2026-12-28 12:00:03+00',
        _durable_approval_context_digest: durableIntentDigest(taskIntent) },
    });
    evaluateGuard.mockResolvedValue({ decision: 'allow', decision_id: 'new-allow' });
    claimActionExecution.mockResolvedValue(null);
    await expect(authorizeActionExecutionDetailed(sql, { ...claim, liveContext: taskIntent })).resolves.toMatchObject({
      claim: null, reason: 'decision_not_permissive', strict: true,
    });
    expect(claimActionExecution).toHaveBeenCalledOnce();
  });

  it('claims exactly the live decision under the durable protocol', async () => {
    evaluateGuard.mockResolvedValue({ decision: 'allow', decision_id: 'new-allow' });
    claimActionExecution.mockResolvedValue({ execution_claimed_at: new Date(0) });
    await expect(authorizeActionExecutionDetailed(sql, liveClaim)).resolves.toMatchObject({ durable: true, reason: null });
    expect(claimActionExecution).toHaveBeenCalledWith(sql, expect.objectContaining({
      attemptId: claim.attemptId, decisionId: 'new-allow', durable: true,
      orgId: 'org', actionId: claim.actionId, principalId: claim.principalId,
    }));
  });

  // The guard copies an http act's URL into `target` when it decides. Given back
  // as if the caller had named it, a file rule such as **/*.pem would hold a
  // claim the guard had already cleared.
  it('does not hand a target the server copied back as one the caller named', async () => {
    const http = { kind: 'http', request: { method: 'GET', url: 'https://docs.example.com/key.pem' } };
    const stored = { act: http, action_type: 'api', target: http.request.url };
    evaluateGuard.mockResolvedValue({ decision: 'allow', decision_id: 'new-allow' });
    claimActionExecution.mockResolvedValue({ execution_claimed_at: new Date(0) });
    for (const copied of [true, false]) {
      getExecutionCandidate.mockResolvedValue({ execution_protocol: 1, guard_context: { ...stored, ...(copied && { target_from_act: true }) } });
      await authorizeActionExecutionDetailed(sql, { ...claim, act: http });
      const context = evaluateGuard.mock.lastCall?.[1];
      expect(context).not.toHaveProperty('target_from_act');
      expect(context.target).toBe(copied ? undefined : http.request.url);
    }
  });

  it('blocks legacy fail-open when reevaluation discovers a strict decision', async () => {
    getExecutionCandidate.mockResolvedValue({ execution_protocol: 1, guard_context: intent });
    evaluateGuard.mockResolvedValue({ decision: 'require_approval', decision_id: 'new-hold', strict_execution_claim: true });
    await expect(authorizeActionExecutionDetailed(sql, claim)).resolves.toMatchObject({
      claim: null, reason: 'decision_not_permissive', strict: true,
    });
    expect(claimActionExecution).not.toHaveBeenCalled();
  });
});
