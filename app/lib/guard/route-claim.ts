// Folded execution claim for POST /api/guard?record=true.
//
// The governed hook used to make two round trips per tool call: the guard
// evaluation (which also records the running action) and then a PATCH
// /api/actions/<id> carrying { claim_execution, attempt_id } to claim the one
// execution attempt. Measured from a Windows workstation on 2026-09-06 the two
// HTTPS calls were 610 of the hook's 694 ms. When the guard body itself carries
// { claim_execution: true, attempt_id }, this module performs the identical
// claim (same authority, authorizeActionExecution, same eligibility rules,
// same one-attempt guarantee) inside the guard request and echoes
// { claimed, attempt_id, action_id, claimed_at } in the response, so the hook
// skips the PATCH. A server without this module ignores the two body fields
// and answers with no `claimed` key; the hook then falls back to the PATCH.
//
// Only an immediately permissive decision (allow, warn) is claimed here. A
// require_approval decision is claimed by the hook after the approval, a block
// is never claimed, and allow_contained keeps the PATCH because the hook sets
// up the containment worktree between the guard verdict and the claim.
import { authorizeActionExecutionDetailed } from './execution';
import { cancelAction } from '../repositories/actions.repository.execution';
import type { GuardData, GuardSql } from './route-record';

// Same shape PATCH /api/actions/[actionId] enforces for a claim.
export const ATTEMPT_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const FOLDABLE_DECISIONS = new Set(['allow', 'warn']);

function blockUnclaimedExecution(result: Record<string, unknown>, reason: string): void {
  // Old hooks may ignore an unfamiliar claim error. A folded reply must
  // carry a block whenever strict enforcement could not claim the action.
  result.decision = 'block';
  result.reason = reason;
  result.reasons = [reason];
}

/** The attempt_id when the guard body asks for a folded claim, else null. */
export function requestedAttemptId(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (b.claim_execution !== true) return null;
  return typeof b.attempt_id === 'string' && ATTEMPT_ID_RE.test(b.attempt_id) ? b.attempt_id : null;
}

/**
 * Claim the just-recorded action and stamp the outcome on `result`.
 * Leaves `result` untouched (no `claimed` key) when the claim cannot be
 * attempted here, so the hook's PATCH fallback keeps today's behaviour.
 */
export async function attachExecutionClaim(
  sql: GuardSql,
  orgId: string,
  input: { attemptId: string; principalId: string; act: unknown },
  data: GuardData,
  result: Record<string, unknown>,
): Promise<void> {
  if (result.recorded !== true || typeof result.action_id !== 'string' || !result.action_id) return;
  if (!FOLDABLE_DECISIONS.has(String(result.decision))) return;
  const agentId = typeof data.agent_id === 'string' && data.agent_id ? data.agent_id : null;
  if (!agentId || !input.principalId) return;
  const verificationStatus = typeof data.verification_status === 'string' ? data.verification_status : 'unverified';
  try {
    const outcome = await authorizeActionExecutionDetailed(sql, {
      orgId,
      actionId: result.action_id,
      principalId: input.principalId,
      attemptId: input.attemptId,
      act: input.act,
      identity: { agent_id: agentId, verified: verificationStatus === 'verified', verification_status: verificationStatus },
      // Strict enforcement re-reads current policies at the claim boundary.
      // Ordinary calls keep the existing same-request fast path.
      freshDecision: result.strict_execution_claim === true ? undefined : {
        decision: String(result.decision),
        decision_id: typeof result.decision_id === 'string' ? result.decision_id : undefined,
        degraded: result.degraded === true,
        containment: (result.containment as { ref?: string } | null | undefined) ?? null,
      },
    });
    const { claim: claimed, reason } = outcome;
    if ('strict' in outcome && outcome.strict) result.strict_execution_claim = true;
    if (!claimed && result.strict_execution_claim === true) {
      blockUnclaimedExecution(result, reason === 'execution_policy_changed'
        ? 'Execution policies changed before the action could be claimed'
        : reason === 'approval_unavailable'
        ? 'The approval for this action was already used by another call or has run out. Ask again if it should run once more'
        : 'Current policy requires a confirmed execution claim');
    }
    if (!claimed && reason === 'approval_unavailable') {
      // Nothing ran. Left open, this row would later read as a lost outcome.
      // The cancel refuses a row that was claimed meanwhile, and a retry with
      // its own key can land on an approved row, which stays open.
      await cancelAction(sql, { orgId, actionId: result.action_id, keepApproved: true,
        reason: 'The approval was already used or had run out' }).catch(() => {
        console.warn('[Guard] could not close an action whose approval was no longer available');
      });
    }
    result.attempt_id = input.attemptId;
    if (claimed) {
      result.claimed = true;
      result.claimed_at = (claimed as { execution_claimed_at?: unknown }).execution_claimed_at ?? null;
    } else {
      // Only a lost race for the one execution slot is a conflict. Every other
      // reason is the runtime failing to stamp a verdict it already rendered —
      // reporting those as EXECUTION_CLAIM_CONFLICT told the hook to block a
      // tool call that nothing was competing for.
      result.claimed = false;
      result.claim_error = reason === 'claim_conflict'
        ? 'EXECUTION_CLAIM_CONFLICT'
        : result.strict_execution_claim === true ? 'STRICT_EXECUTION_CLAIM_REFUSED' : 'EXECUTION_CLAIM_UNAVAILABLE';
      result.claim_reason = reason;
    }
  } catch (err) {
    console.error('[Guard] folded execution claim failed:', (err as Error).message);
    if (result.strict_execution_claim === true) {
      result.claimed = false;
      result.attempt_id = input.attemptId;
      result.claim_error = 'STRICT_EXECUTION_CLAIM_REFUSED';
      blockUnclaimedExecution(result, 'Current policy requires a confirmed execution claim');
      return;
    }
    delete result.claimed;
    delete result.attempt_id;
  }
}
