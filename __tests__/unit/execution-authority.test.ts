import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ candidate: vi.fn(), claim: vi.fn(), evaluate: vi.fn(), invalidate: vi.fn(), cancel: vi.fn(), cancelFacts: vi.fn(), usesApproval: vi.fn(), PolicyChanged: class extends Error {} }));
vi.mock('@/lib/repositories/actions.repository.execution', () => ({ getExecutionCandidate: mocks.candidate, claimActionExecution: mocks.claim, cancelAction: mocks.cancel, getActionCancelFacts: mocks.cancelFacts, decisionUsesApproval: mocks.usesApproval, ExecutionPolicyChangedError: mocks.PolicyChanged }));
vi.mock('@/lib/guard/evaluate', () => ({ evaluateGuard: mocks.evaluate }));
vi.mock('@/lib/guard/caches', () => ({ invalidateGuardPolicyCache: mocks.invalidate, invalidateGuardSettingsCache: mocks.invalidate, invalidateGuardRiskTemplateCache: mocks.invalidate }));
import { authorizeActionExecution, authorizeActionExecutionDetailed } from '@/lib/guard/execution';

const input = { orgId: 'org_1', actionId: 'act_1', principalId: 'key_1', attemptId: 'attempt_123456789',
  act: { kind: 'shell', command: 'echo fixture' },
  identity: { agent_id: 'agent_1', verified: false, verification_status: 'unverified' } };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.candidate.mockResolvedValue({ action_id: 'act_1', action_type: 'read', declared_goal: 'fixture',
    guard_context: JSON.stringify({ action_type: 'read', declared_goal: 'fixture', verification_status: 'verified' }) });
  mocks.evaluate.mockResolvedValue({ decision: 'allow', decision_id: 'fresh_decision' });
  mocks.claim.mockResolvedValue({ action_id: 'act_1', execution_attempt_id: input.attemptId });
  mocks.cancelFacts.mockResolvedValue({ action_id: 'act_1', claimed: false });
  mocks.usesApproval.mockResolvedValue(false);
});
it('a fresh block cannot be bypassed by a previously allowed action', async () => {
  mocks.evaluate.mockResolvedValue({ decision: 'block', decision_id: 'fresh_block' });
  expect(await authorizeActionExecution({} as never, input)).toBeNull();
  expect(mocks.claim).not.toHaveBeenCalled();
});
it('claim uses fresh persisted policy authority and current identity', async () => {
  expect(await authorizeActionExecution({} as never, input)).toBeTruthy();
  expect(mocks.evaluate.mock.calls[0]?.[1]).toMatchObject({ verification_status: 'unverified', action_id: 'act_1', act: input.act });
  expect(mocks.claim).toHaveBeenCalledWith({}, expect.objectContaining({ decisionId: 'fresh_decision', principalId: 'key_1' }));
  expect(mocks.invalidate).toHaveBeenCalledWith('org_1');
});
it('a claim looks only at the approval that the guard chose for this row', async () => {
  const lookedAt = async (row: Record<string, unknown>, context: Record<string, unknown>) => {
    mocks.evaluate.mockClear();
    mocks.candidate.mockResolvedValueOnce({ action_id: 'act_1', action_type: 'read', declared_goal: 'fixture', ...row,
      guard_context: JSON.stringify({ action_type: 'read', ...context }) });
    await authorizeActionExecution({} as never, input);
    return (mocks.evaluate.mock.calls[0]?.[1] as { _strict_approval_action_id?: string })._strict_approval_action_id;
  };
  const chosen = { _execution_authorization: { kind: 'operator', id: 'act_source' } };
  expect(await lookedAt({}, chosen)).toBe('act_source');
  expect(await lookedAt({}, {})).toBe('act_1');
  expect(await lookedAt({ approved_by: 'operator' }, chosen)).toBe('act_1');
  expect(await lookedAt({}, { _execution_authorization: { kind: 'plan', id: 'step_1' } })).toBe('act_1');
  expect(await lookedAt({}, { ...chosen, _durable_approval_context_digest: 'parked' })).toBe('act_1');
});
it('verified-subject continuity and eligible record are required', async () => {
  mocks.candidate.mockResolvedValueOnce({ identity_verified: true });
  expect(await authorizeActionExecution({} as never, input)).toBeNull();
  mocks.candidate.mockResolvedValueOnce(null);
  expect(await authorizeActionExecution({} as never, input)).toBeNull();
  expect(mocks.evaluate).not.toHaveBeenCalled();
  expect(mocks.claim).not.toHaveBeenCalled();
});
it('an unfinished policy evaluation cannot grant execution', async () => {
  mocks.evaluate.mockResolvedValue({ decision: 'allow', decision_id: 'degraded', degraded: true });
  expect(await authorizeActionExecution({} as never, input)).toBeNull();
  expect(mocks.claim).not.toHaveBeenCalled();
});
it('a new containment requirement cannot authorize an old direct execution', async () => {
  mocks.evaluate.mockResolvedValue({ decision: 'allow_contained', decision_id: 'new_containment',
    containment: { status: 'contained', ref: 'dashclaw/contained-fixture' } });
  expect(await authorizeActionExecution({} as never, input)).toBeNull();
  expect(mocks.claim).not.toHaveBeenCalled();
});
it('an originally contained action claims only its original containment target', async () => {
  mocks.candidate.mockResolvedValue({ action_type: 'read', declared_goal: 'fixture', guard_context: '{}',
    containment_status: 'contained', containment_ref: 'dashclaw/contained-fixture' });
  mocks.evaluate.mockResolvedValue({ decision: 'allow_contained', decision_id: 'same_containment',
    containment: { status: 'contained', ref: 'dashclaw/contained-fixture' } });
  expect(await authorizeActionExecution({} as never, input)).toBeTruthy();
  mocks.evaluate.mockResolvedValue({ decision: 'allow_contained', decision_id: 'changed_containment',
    containment: { status: 'contained', ref: 'dashclaw/contained-other' } });
  expect(await authorizeActionExecution({} as never, input)).toBeNull();
  expect(mocks.claim).toHaveBeenCalledTimes(1);
});

// --- folded claim (POST /api/guard?record=true passes the verdict it just computed) ---
it('a fresh decision from the same request is reused: no second evaluation, no cache flush', async () => {
  const fresh = { decision: 'allow', decision_id: 'gd_same_request', degraded: false, containment: null };
  expect(await authorizeActionExecution({} as never, { ...input, freshDecision: fresh })).toBeTruthy();
  expect(mocks.evaluate).not.toHaveBeenCalled();
  expect(mocks.invalidate).not.toHaveBeenCalled();
  expect(mocks.claim).toHaveBeenCalledWith({}, expect.objectContaining({ decisionId: 'gd_same_request', attemptId: input.attemptId }));
});

it('an atomic policy-snapshot refusal becomes strict and invalidates the stale cache', async () => {
  const fresh = { decision: 'allow', decision_id: 'gd_old_allow' };
  mocks.claim.mockRejectedValueOnce(new mocks.PolicyChanged());
  expect(await authorizeActionExecutionDetailed({} as never, { ...input, freshDecision: fresh }))
    .toEqual({ claim: null, reason: 'execution_policy_changed', strict: true });
  expect(mocks.invalidate).toHaveBeenCalledWith(input.orgId);
  expect(mocks.cancel).toHaveBeenCalledWith({}, expect.objectContaining({ orgId: input.orgId, actionId: input.actionId }));
  expect(mocks.evaluate).not.toHaveBeenCalled();
});

it('fails closed if an initially permissive claim cannot read its candidate', async () => {
  const fresh = { decision: 'allow', decision_id: 'gd_old_allow' };
  mocks.candidate.mockRejectedValueOnce(new Error('database unavailable'));
  expect(await authorizeActionExecutionDetailed({} as never, { ...input, freshDecision: fresh }))
    .toEqual({ claim: null, reason: 'execution_policy_unavailable', strict: true });
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.cancel).not.toHaveBeenCalled();
});
it('a fresh decision still needs an eligible, identity-continuous record', async () => {
  const fresh = { decision: 'allow', decision_id: 'gd_same_request' };
  mocks.candidate.mockResolvedValueOnce(null);
  expect(await authorizeActionExecution({} as never, { ...input, freshDecision: fresh })).toBeNull();
  mocks.candidate.mockResolvedValueOnce({ identity_verified: true });
  expect(await authorizeActionExecution({} as never, { ...input, freshDecision: fresh })).toBeNull();
  expect(mocks.claim).not.toHaveBeenCalled();
});
it('a fresh decision that is not permissive, is degraded, or lacks an id cannot claim', async () => {
  for (const fresh of [
    { decision: 'block', decision_id: 'gd_1' },
    { decision: 'require_approval', decision_id: 'gd_2' },
    { decision: 'allow', decision_id: 'gd_3', degraded: true },
    { decision: 'allow' },
  ]) {
    expect(await authorizeActionExecution({} as never, { ...input, freshDecision: fresh })).toBeNull();
  }
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.evaluate).not.toHaveBeenCalled();
});
it('a fresh allow_contained verdict is held to the same containment binding as a re-evaluation', async () => {
  const fresh = { decision: 'allow_contained', decision_id: 'gd_c', containment: { ref: 'dashclaw/contained-fixture' } };
  // recorded row is not contained -> no claim
  expect(await authorizeActionExecution({} as never, { ...input, freshDecision: fresh })).toBeNull();
  mocks.candidate.mockResolvedValueOnce({ action_id: 'act_1', containment_status: 'contained', containment_ref: 'dashclaw/contained-fixture' });
  expect(await authorizeActionExecution({} as never, { ...input, freshDecision: fresh })).toBeTruthy();
});

// --- why a claim was refused (2026-09-15) ------------------------------------
//
// Only a lost race for the one execution slot is a conflict; everything else
// is the runtime unable to stamp a verdict it already rendered. The caller
// blocks the tool call on the first and proceeds on the second, so mislabelling
// one as the other either takes work away for nothing or lets a second
// executor through.

it('an already-claimed row is a conflict even though the candidate query skips it', async () => {
  // getExecutionCandidate filters on execution_claimed_at IS NULL, so a second
  // claim never reaches claimActionExecution and arrives here as "no candidate".
  mocks.candidate.mockResolvedValue(null);
  mocks.cancelFacts.mockResolvedValue({ action_id: 'act_1', claimed: true });
  const out = await authorizeActionExecutionDetailed({} as never, input);
  expect(out).toEqual({ claim: null, reason: 'claim_conflict' });
  expect(mocks.claim).not.toHaveBeenCalled();
});

it('a row this caller never had is not a conflict', async () => {
  mocks.candidate.mockResolvedValue(null);
  mocks.cancelFacts.mockResolvedValue(null);
  expect(await authorizeActionExecutionDetailed({} as never, input))
    .toEqual({ claim: null, reason: 'no_candidate' });
});

it('names each non-conflict refusal so a caller can tell them apart', async () => {
  mocks.candidate.mockResolvedValueOnce({ identity_verified: true });
  expect((await authorizeActionExecutionDetailed({} as never, input)).reason).toBe('identity_unverified');

  mocks.evaluate.mockResolvedValueOnce({ decision: 'allow', decision_id: 'd', degraded: true });
  expect((await authorizeActionExecutionDetailed({} as never, input)).reason).toBe('degraded_decision');

  mocks.evaluate.mockResolvedValueOnce({ decision: 'block', decision_id: 'd' });
  expect((await authorizeActionExecutionDetailed({} as never, input)).reason).toBe('decision_not_permissive');

  mocks.evaluate.mockResolvedValueOnce({ decision: 'allow' });
  expect((await authorizeActionExecutionDetailed({} as never, input)).reason).toBe('no_decision_id');
});

it('a lost race on the claim UPDATE itself is the conflict', async () => {
  mocks.claim.mockResolvedValueOnce(null);
  expect((await authorizeActionExecutionDetailed({} as never, input)).reason).toBe('claim_conflict');
});

// --- a call that runs on an approval -----------------------------------------
//
// The claim is what uses a person's answer or an approved plan step, so such a
// call needs a confirmed claim and every refusal is strict.

it('refuses strictly when the approval behind a fresh allow was used by another call', async () => {
  const fresh = { decision: 'allow', decision_id: 'gd_on_approval' };
  mocks.claim.mockResolvedValueOnce(null);
  mocks.usesApproval.mockResolvedValueOnce(true);
  expect(await authorizeActionExecutionDetailed({} as never, { ...input, freshDecision: fresh }))
    .toEqual({ claim: null, reason: 'approval_unavailable', strict: true });
  expect(mocks.usesApproval).toHaveBeenCalledWith({}, 'org_1', 'gd_on_approval');
});

it('refuses strictly when it cannot tell whether an approval was behind the call', async () => {
  mocks.claim.mockResolvedValueOnce(null);
  mocks.usesApproval.mockRejectedValueOnce(new Error('database unavailable'));
  expect(await authorizeActionExecutionDetailed({} as never, input))
    .toEqual({ claim: null, reason: 'execution_policy_unavailable', strict: true });
});

it('reports every refused claim of an approved row as strict', async () => {
  const approved = { action_id: 'act_1', approved_by: 'operator', action_type: 'read', declared_goal: 'fixture', guard_context: '{}' };
  mocks.candidate.mockResolvedValue(approved);
  mocks.evaluate.mockResolvedValueOnce({ decision: 'require_approval', decision_id: 'd' });
  expect(await authorizeActionExecutionDetailed({} as never, input)).toMatchObject({ reason: 'decision_not_permissive', strict: true });
  mocks.evaluate.mockResolvedValueOnce({ decision: 'block', decision_id: 'd' });
  expect(await authorizeActionExecutionDetailed({} as never, input)).toMatchObject({ reason: 'decision_not_permissive', strict: true });
  mocks.evaluate.mockResolvedValueOnce({ decision: 'allow', decision_id: 'd', degraded: true });
  expect(await authorizeActionExecutionDetailed({} as never, input)).toMatchObject({ reason: 'degraded_decision', strict: true });
  mocks.claim.mockResolvedValueOnce(null);
  expect(await authorizeActionExecutionDetailed({} as never, input)).toMatchObject({ reason: 'approval_unavailable', strict: true });
  mocks.candidate.mockResolvedValueOnce({ ...approved, identity_verified: true });
  expect(await authorizeActionExecutionDetailed({} as never, input)).toMatchObject({ reason: 'identity_unverified', strict: true });
  mocks.candidate.mockResolvedValueOnce(null);
  mocks.cancelFacts.mockResolvedValueOnce({ action_id: 'act_1', claimed: false, approved: true });
  expect(await authorizeActionExecutionDetailed({} as never, input)).toMatchObject({ reason: 'no_candidate', strict: true });
});

it('leaves a claimed row to the caller, which may find its own lost claim on it', async () => {
  mocks.candidate.mockResolvedValue(null);
  mocks.cancelFacts.mockResolvedValue({ action_id: 'act_1', claimed: true, approved: true });
  expect(await authorizeActionExecutionDetailed({} as never, input)).toEqual({ claim: null, reason: 'claim_conflict' });
});

it('does not call an ordinary approved claim strict', async () => {
  mocks.candidate.mockResolvedValue({ action_id: 'act_1', approved_by: 'operator', guard_context: '{}' });
  const out = await authorizeActionExecutionDetailed({} as never, input);
  expect(out.claim).toBeTruthy();
  expect('strict' in out).toBe(false);
});
