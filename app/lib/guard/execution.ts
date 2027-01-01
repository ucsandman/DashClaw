import { computeActContentHash } from '../act-content-hash';
import { cancelAction, claimActionExecution, decisionUsesApproval, ExecutionPolicyChangedError, getActionCancelFacts, getExecutionCandidate } from '../repositories/actions.repository.execution';
import type { SqlTag } from '../types/db';
import { evaluateGuard } from './evaluate';
import { invalidateGuardPolicyCache, invalidateGuardSettingsCache, invalidateGuardRiskTemplateCache } from './caches';
import type { GuardEvalContext } from './types';
import { durableIntentDigest, DURABLE_APPROVAL_PROTOCOL } from './durable-approval';
import { scanSensitiveData } from '../security';
import { getSettings } from '../repositories/settings.repository';

/** Current-policy authority for a recorded attempt. The database claim is the
 * only execution permission; the preceding reads never consume approval. */
/** A verdict the calling request computed for this same act moments ago
 * (the folded claim in POST /api/guard?record=true). Reused instead of a
 * second evaluation on the ordinary folded path. The atomic claim verifies
 * that execution policies still match the decision's snapshot. */
export type FreshDecision = { decision: string; decision_id?: string; degraded?: boolean; containment?: { ref?: string } | null; strict_execution_claim?: boolean };

/** Why a claim did not happen. Exactly one of these — `claim_conflict` — means
 * another attempt already holds this action's one execution slot; that is the
 * only outcome where letting the tool call proceed could double-execute.
 * Every other reason is the governance runtime failing to stamp a verdict it
 * already rendered, which is a ledger fault, not a policy hold. The folded
 * claim reports the distinction so a caller can tell the two apart instead of
 * treating every refusal as a conflict (2026-09-15: five blocked tool calls
 * across a day, all reported as EXECUTION_CLAIM_CONFLICT, none of them one).
 *
 * A call that runs on an approval (a person's answer or an approved plan step)
 * needs a confirmed claim, because the claim is what uses the approval. So every
 * refusal is strict there. */
export type ClaimRefusalReason =
  | 'missing_principal'
  | 'no_candidate'
  | 'identity_unverified'
  | 'fresh_context_required'
  | 'intent_changed'
  | 'task_changed'
  | 'no_decision'
  | 'degraded_decision'
  | 'decision_not_permissive'
  | 'approval_unavailable'
  | 'execution_policy_changed'
  | 'execution_policy_unavailable'
  | 'containment_mismatch'
  | 'no_decision_id'
  | 'claim_conflict';

export type ClaimOutcome =
  | { claim: NonNullable<Awaited<ReturnType<typeof claimActionExecution>>>; reason: null; durable?: true; strict?: true }
  | { claim: null; reason: ClaimRefusalReason; strict?: true };

function executionPolicyUnavailable(): ClaimOutcome {
  console.warn('[Guard] execution claim could not verify current policy');
  return { claim: null, reason: 'execution_policy_unavailable', strict: true };
}

export async function authorizeActionExecutionDetailed(sql: SqlTag, input: {
  orgId: string; actionId: string; principalId: string; attemptId: string; act: unknown;
  identity: { agent_id: string | null; verified: boolean; verification_status: string };
  freshDecision?: FreshDecision;
  liveContext?: GuardEvalContext;
}): Promise<ClaimOutcome> {
  if (!input.principalId || !input.identity.agent_id) return { claim: null, reason: 'missing_principal' };
  const binding = { orgId: input.orgId, actionId: input.actionId, principalId: input.principalId,
    agentId: input.identity.agent_id, actHash: computeActContentHash(input.act) };
  let candidate: Awaited<ReturnType<typeof getExecutionCandidate>>;
  try {
    candidate = await getExecutionCandidate(sql, binding);
    if (!candidate) {
      // An already-claimed record never reaches the atomic claim statement.
      const facts = await getActionCancelFacts(sql, input.orgId, input.actionId);
      // Not strict when claimed: after a lost response the caller reads the row
      // to see whether the claim on it is its own.
      if (facts?.claimed === true) return { claim: null, reason: 'claim_conflict' };
      return { claim: null, reason: 'no_candidate', ...(facts?.approved === true && { strict: true }) };
    }
  } catch {
    return executionPolicyUnavailable();
  }
  const approvedRow = typeof candidate.approved_by === 'string' && candidate.approved_by !== '';
  if (candidate.identity_verified === true && !input.identity.verified) {
    return { claim: null, reason: 'identity_unverified', ...(approvedRow && { strict: true }) };
  }
  const durable = candidate.execution_protocol === DURABLE_APPROVAL_PROTOCOL;
  let context: GuardEvalContext | undefined;
  if (durable) {
    if (!input.liveContext || input.freshDecision) {
      return { claim: null, reason: 'fresh_context_required', strict: true };
    }
    const original = readGuardContext(candidate.guard_context);
    if (!original || original._durable_approval_context_digest !== durableIntentDigest(input.liveContext)) {
      return { claim: null, reason: 'intent_changed', strict: true };
    }
    if (input.liveContext.task_id && (original.task_id !== input.liveContext.task_id
      || typeof original._permission_task_revision !== 'string' || !original._permission_task_revision
      || !input.identity.verified)) {
      return { claim: null, reason: 'task_changed', strict: true };
    }
    if (typeof input.liveContext.content === 'string' && !scanSensitiveData(input.liveContext.content).clean) {
      const settings = await getSettings(sql, input.orgId, { key: 'DASHCLAW_AUTOSCAN_BLOCK', category: 'general' });
      if (settings.some((s: Record<string, unknown>) => String(s.value).toLowerCase() === 'true')) {
        return { claim: null, reason: 'decision_not_permissive', strict: true };
      }
    }
    context = { ...input.liveContext, _durable_approval_action_id: input.actionId,
      _durable_approval_context_digest: original._durable_approval_context_digest,
      _durable_review_scope: original._durable_review_scope };
  }
  let decision: FreshDecision | null;
  try {
    decision = input.freshDecision ?? await reevaluateForClaim(sql, input, candidate, context);
  } catch {
    return executionPolicyUnavailable();
  }
  const reportStrict = durable || decision?.strict_execution_claim === true;
  const strict = reportStrict || approvedRow;
  const refuse = (reason: ClaimRefusalReason): ClaimOutcome => ({ claim: null, reason, ...(strict && { strict: true }) });
  if (!decision) return refuse('no_decision');
  if (decision.degraded) return refuse('degraded_decision');
  if (!['allow', 'warn', 'allow_contained'].includes(decision.decision)) {
    return refuse('decision_not_permissive');
  }
  if (decision.decision === 'allow_contained' && (candidate.containment_status !== 'contained'
    || !decision.containment?.ref || candidate.containment_ref !== decision.containment.ref)) {
    return refuse('containment_mismatch');
  }
  // A claim is bound to the decision that authorized it; no id, no claim.
  if (typeof decision.decision_id !== 'string' || !decision.decision_id) {
    return refuse('no_decision_id');
  }
  let claim: Awaited<ReturnType<typeof claimActionExecution>>;
  try {
    claim = await claimActionExecution(sql, { ...binding, attemptId: input.attemptId,
      decisionId: decision.decision_id, identityVerified: input.identity.verified,
      ...(durable && { durable }) });
  } catch (error) {
    if (error instanceof ExecutionPolicyChangedError) {
      invalidateGuardPolicyCache(input.orgId);
      // The candidate lookup bound this action to the caller. Cancel only
      // while it remains unclaimed, in case another attempt raced the refusal.
      try {
        await cancelAction(sql, { orgId: input.orgId, actionId: input.actionId,
          reason: 'Execution policies changed before the action could be claimed' });
      } catch {
        console.warn('[Guard] could not close the unclaimed action after an execution policy change');
      }
      return { claim: null, reason: 'execution_policy_changed', strict: true };
    }
    return executionPolicyUnavailable();
  }
  // The claim UPDATE gates on execution_claimed_at IS NULL, so a null here is
  // the one genuine lost race.
  if (claim) return { claim, reason: null, ...(durable && { durable }), ...(reportStrict && { strict: true }) };
  try {
    // The claim also fails when the approval behind this call was used or ran
    // out after the guard selected it. That is not a fault of the ledger.
    const usesApproval = approvedRow || await decisionUsesApproval(sql, input.orgId, decision.decision_id);
    if (!strict && !usesApproval) return refuse('claim_conflict');
    const facts = await getActionCancelFacts(sql, input.orgId, input.actionId);
    if (facts?.claimed) return { claim: null, reason: 'claim_conflict', ...(reportStrict && { strict: true }) };
    return { claim: null, reason: usesApproval && !durable ? 'approval_unavailable' : 'decision_not_permissive', strict: true };
  } catch {
    return executionPolicyUnavailable();
  }
}

export async function authorizeActionExecution(sql: SqlTag, input: {
  orgId: string; actionId: string; principalId: string; attemptId: string; act: unknown;
  identity: { agent_id: string | null; verified: boolean; verification_status: string };
  freshDecision?: FreshDecision;
}) {
  return (await authorizeActionExecutionDetailed(sql, input)).claim;
}

/** The PATCH path: a claim may arrive long after the guard verdict, so it is
 * a new policy checkpoint against the current policies, never a cached
 * pre-approval receipt. Returns null when the recorded context is unusable. */
async function reevaluateForClaim(
  sql: SqlTag,
  input: { orgId: string; actionId: string; principalId: string; act: unknown; identity: { agent_id: string | null; verification_status: string } },
  candidate: Record<string, unknown>,
  liveContext?: GuardEvalContext,
) {
  const context = liveContext ?? readGuardContext(candidate.guard_context);
  if (!context) return null;
  // The approval is on this row, or on the earlier request that the guard chose
  // for it. The guard looks at that one alone and applies every check again.
  if (!liveContext) context._strict_approval_action_id = chosenApproval(candidate, context) ?? input.actionId;
  Object.assign(context, { action_id: input.actionId, agent_id: input.identity.agent_id,
    _execution_principal_id: input.principalId,
    ...(liveContext ? {} : { action_type: candidate.action_type, declared_goal: candidate.declared_goal }),
    act: input.act, verification_status: input.identity.verification_status,
    client_capabilities: Array.from(new Set([...(Array.isArray(context.client_capabilities) ? context.client_capabilities : []), 'execution_claims'])) });
  // Avoid replay-counting this internal evaluation as another client request.
  delete context.idempotency_key;
  invalidateGuardPolicyCache(input.orgId);
  invalidateGuardSettingsCache(input.orgId);
  invalidateGuardRiskTemplateCache(input.orgId);
  return evaluateGuard(input.orgId, context as GuardEvalContext, sql);
}

/** The earlier request whose approval the recorded decision selected. That field
 * is written by the server only (evaluate.finalize.ts). */
function chosenApproval(candidate: Record<string, unknown>, context: Record<string, unknown>): string | null {
  if (candidate.approved_by || context._durable_approval_context_digest) return null;
  const chosen = context._execution_authorization as { kind?: unknown; id?: unknown } | null | undefined;
  return chosen?.kind === 'operator' && typeof chosen.id === 'string' ? chosen.id : null;
}

function readGuardContext(raw: unknown): GuardEvalContext | null {
  try {
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { ...parsed } as GuardEvalContext;
  } catch { return null; }
}
