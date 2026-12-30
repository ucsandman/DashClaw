import type { SqlTag } from '../types/db';
import { sealAllows, storedCallSeal } from '../guard/call-fingerprint';

/** Approvals of look-alike calls to compare. Past it the call is held again. */
const GRANT_CANDIDATES = 20;

/**
 * The unused operator approval that covers this call, or undefined. Read only.
 * `callSeal` narrows it further: masking can make two calls share an act hash,
 * so an approval whose own call was sealed covers that call alone.
 */
export async function findOperatorApprovalGrant(sql: SqlTag, orgId: string, input: {
  agentId: string; actionType: string | null; declaredGoal: string; actHash: string | null;
  principalId: string | null; actionId: string | null; windowMinutes: number; callSeal: string | null;
}) {
  const rows = await sql`
    SELECT approval.action_id, approval.approved_by, approval.act_content_hash, approval.guard_decision_id,
      held.context AS held_context
    FROM action_records AS approval
    LEFT JOIN guard_decisions held ON held.id = approval.guard_decision_id AND held.org_id = approval.org_id
    WHERE approval.org_id = ${orgId}
      AND approval.agent_id = ${input.agentId}
      AND approval.declared_goal = ${input.declaredGoal}
      AND (${input.actionType}::text IS NULL OR approval.action_type = ${input.actionType})
      AND approval.act_content_hash IS NOT DISTINCT FROM ${input.actHash}::text
      AND approval.execution_protocol = 1
      AND (${input.principalId}::text IS NULL
        OR approval.created_by = ${input.principalId}
        OR (approval.action_type = 'containment_promote' AND EXISTS (
          SELECT 1 FROM action_records origin WHERE origin.action_id = approval.parent_action_id
            AND origin.org_id = approval.org_id AND origin.agent_id = approval.agent_id
            AND origin.created_by = ${input.principalId}
        )))
      AND approval.approved_by IS NOT NULL
      AND approval.approved_by <> ''
      AND approval.approved_at > NOW() - make_interval(mins => ${input.windowMinutes})
      AND approval.approval_grant_used_at IS NULL
      AND approval.execution_claimed_at IS NULL
      AND approval.status = 'running' AND approval.outcome_status = 'pending'
    ORDER BY (approval.action_id = ${input.actionId}) DESC NULLS LAST, approval.approved_at DESC
    LIMIT ${GRANT_CANDIDATES}
  ` as Array<{ action_id: string; approved_by: string; act_content_hash: string | null;
    guard_decision_id?: string | null; held_context?: unknown }>;
  // A row with no decision link predates the link and has no seal to compare.
  return rows.find((r) => sealAllows(r.guard_decision_id ? storedCallSeal(r.held_context) : null, input.callSeal));
}

export async function findPlanExecutionAuthority(sql: SqlTag, orgId: string, input: {
  agentId: string; actionType: string; declaredGoal: string; actHash: string | null;
}) {
  const rows = await sql`
    SELECT s.step_id, s.plan_id, s.seq, s.act_content_hash, s.preview_decision, p.reviewed_by,
      (SELECT COUNT(*)::int FROM plan_authorization_steps WHERE plan_id = p.plan_id AND org_id = p.org_id) AS total_steps
    FROM plan_authorization_steps s JOIN plan_authorizations p ON p.plan_id = s.plan_id AND p.org_id = s.org_id
    WHERE s.org_id = ${orgId} AND p.agent_id = ${input.agentId}
      AND s.action_type = ${input.actionType} AND s.step_goal = ${input.declaredGoal}
      AND (s.act_content_hash IS NULL OR s.act_content_hash = ${input.actHash})
      AND p.status IN ('approved', 'partially_approved') AND p.expires_at > NOW()
      AND s.grant_status = 'approved' AND s.grant_used_at IS NULL
    ORDER BY s.seq ASC LIMIT 1
  `;
  return rows[0] as { step_id: string; plan_id: string; seq: number; act_content_hash: string | null;
    preview_decision: string | null; reviewed_by: string | null; total_steps: number } | undefined;
}

/** One SQL statement locks the candidate, consumes optional authority, and
 * claims the attempt. Any write failure rolls back all three. A repeated
 * nonce never grants execution again: a lost response must be reconciled. */
export async function claimActionExecution(sql: SqlTag, input: {
  orgId: string; actionId: string; agentId: string; attemptId: string; actHash: string | null;
  decisionId: string; principalId: string; identityVerified: boolean;
}) {
  const rows = await sql.query(`
    WITH candidate AS MATERIALIZED (
      SELECT a.*, d.context::jsonb -> '_execution_authorization' AS authority
      FROM action_records a
      JOIN guard_decisions d ON d.id = $6 AND d.org_id = a.org_id
        AND d.agent_id = a.agent_id AND d.action_type = a.action_type
        AND (d.context::jsonb ->> '_execution_act_content_hash') IS NOT DISTINCT FROM a.act_content_hash
      WHERE a.org_id = $1 AND a.action_id = $2 AND a.agent_id = $3
        AND a.created_by = $7
        AND (a.identity_verified IS DISTINCT FROM TRUE OR $8::boolean)
        AND a.act_content_hash IS NOT DISTINCT FROM $5::text
        AND a.status = 'running' AND a.outcome_status = 'pending'
        AND a.execution_claimed_at IS NULL
        AND a.execution_protocol = 1
        AND (a.approved_by IS NULL OR a.approved_by = '' OR (
          a.approval_grant_used_at IS NULL AND a.approved_at > NOW() - interval '15 minutes'
        ))
        AND d.decision IN ('allow', 'warn', 'allow_contained')
        AND (d.decision <> 'allow_contained' OR (a.containment_status = 'contained'
          AND a.containment_ref = d.context::jsonb -> '_execution_containment' ->> 'ref'))
      FOR UPDATE OF a
    ), operator_authority AS (
      UPDATE action_records source SET approval_grant_used_at = NOW()
      FROM candidate c
      WHERE c.authority ->> 'kind' = 'operator' AND source.action_id = c.authority ->> 'id'
        AND source.action_id <> c.action_id AND source.org_id = c.org_id
        AND source.execution_protocol = 1
        AND (source.created_by = c.created_by OR (
          source.action_type = 'containment_promote' AND EXISTS (
            SELECT 1 FROM action_records origin WHERE origin.action_id = source.parent_action_id
              AND origin.org_id = source.org_id AND origin.agent_id = source.agent_id
              AND origin.created_by = c.created_by
          )
        ))
        AND source.agent_id = c.agent_id AND source.action_type = c.action_type
        AND source.declared_goal = c.declared_goal
        AND source.act_content_hash IS NOT DISTINCT FROM c.act_content_hash
        AND source.status = 'running' AND source.outcome_status = 'pending'
        AND NULLIF(source.approved_by, '') IS NOT NULL
        AND source.approved_at > NOW() - interval '15 minutes'
        AND source.approval_grant_used_at IS NULL AND source.execution_claimed_at IS NULL
      RETURNING c.action_id
    ), plan_authority AS (
      UPDATE plan_authorization_steps s SET grant_used_at = NOW(), matched_action_id = c.action_id
      FROM candidate c, plan_authorizations p
      WHERE c.authority ->> 'kind' = 'plan' AND s.step_id = c.authority ->> 'id'
        AND s.org_id = c.org_id AND p.org_id = s.org_id AND p.plan_id = s.plan_id
        AND p.agent_id = c.agent_id AND p.status IN ('approved', 'partially_approved')
        AND p.expires_at > NOW() AND s.grant_status = 'approved' AND s.grant_used_at IS NULL
        AND s.action_type = c.action_type AND s.step_goal = c.declared_goal
        AND (s.act_content_hash IS NULL OR s.act_content_hash = c.act_content_hash)
      RETURNING c.action_id
    )
    UPDATE action_records a SET execution_claimed_at = NOW(), execution_attempt_id = $4,
      execution_guard_decision_id = $6,
      approval_grant_used_at = CASE WHEN NULLIF(a.approved_by, '') IS NOT NULL
        THEN NOW() ELSE a.approval_grant_used_at END
    FROM candidate c
    WHERE a.action_id = c.action_id AND a.org_id = c.org_id
      AND (c.authority IS NULL OR c.authority = 'null'::jsonb
        OR (c.authority ->> 'kind' = 'operator' AND c.authority ->> 'id' = c.action_id
          AND NULLIF(c.approved_by, '') IS NOT NULL)
        OR EXISTS (SELECT 1 FROM operator_authority o WHERE o.action_id = c.action_id)
        OR EXISTS (SELECT 1 FROM plan_authority p WHERE p.action_id = c.action_id))
    RETURNING a.action_id, a.execution_attempt_id, a.execution_claimed_at
  `, [input.orgId, input.actionId, input.agentId, input.attemptId, input.actHash, input.decisionId, input.principalId, input.identityVerified]);
  return rows[0] ?? null;
}

export async function getExecutionCandidate(sql: SqlTag, input: {
  orgId: string; actionId: string; agentId: string; principalId: string; actHash: string | null;
}) {
  const rows = await sql`
    SELECT a.*, d.context AS guard_context
    FROM action_records a JOIN guard_decisions d ON d.id = a.guard_decision_id AND d.org_id = a.org_id
    WHERE a.org_id = ${input.orgId} AND a.action_id = ${input.actionId}
      AND a.agent_id = ${input.agentId} AND a.created_by = ${input.principalId}
      AND a.act_content_hash IS NOT DISTINCT FROM ${input.actHash}::text
      AND a.execution_protocol = 1 AND a.execution_claimed_at IS NULL
      AND a.status = 'running' AND a.outcome_status = 'pending'
      AND d.decision <> 'block'
  `;
  return rows[0] ?? null;
}

export interface ActionCancelFacts {
  action_id: string;
  agent_id: string | null;
  /** Middleware-attributed principal of the request that CREATED the row —
   * the API key id for a hook or SDK caller. The cancel route authorizes on
   * it, because an agent key's x-user-id is its key id, never the agent_id. */
  created_by: string | null;
  status: string | null;
  outcome_status: string | null;
  claimed: boolean;
}

/** Pre-execution lifecycle facts needed to authorize and attempt a cancel. */
export async function getActionCancelFacts(
  sql: SqlTag,
  orgId: string,
  actionId: string,
): Promise<ActionCancelFacts | null> {
  const rows = await sql.query(
    `SELECT action_id, agent_id, created_by, status, outcome_status,
            (execution_claimed_at IS NOT NULL) AS claimed
     FROM action_records
     WHERE org_id = $1 AND action_id = $2
     LIMIT 1`,
    [orgId, actionId],
  );
  const row = rows[0] as ActionCancelFacts | undefined;
  return row ?? null;
}

export type CancelActionErrorCode = 'NOT_FOUND' | 'NOT_CANCELLABLE' | 'REASON_REQUIRED';

export interface CancelActionInput {
  orgId: string;
  actionId: string;
  /** Why the action was deliberately never executed. Recorded on the row. */
  reason: string;
}

export interface CancelActionResult {
  ok: boolean;
  code?: CancelActionErrorCode;
  action_id?: string;
  agent_id?: string | null;
  status?: string | null;
  outcome_status?: string | null;
  claimed?: boolean;
}

/**
 * Deliberately close an allowed-but-never-executed action as cancelled —
 * without inventing an outcome. A cancel is only valid while the action is
 * still in its pre-execution state (status 'running', outcome pending,
 * execution never claimed): once an execution claim exists, the row is no
 * longer cancellable and must report its real outcome instead.
 *
 * The lost-outcome sweep and the outcome route both treat status 'cancelled'
 * as terminal, so a cancelled row is never reconciled to lost_confirmation
 * and never accepts a later outcome report.
 */
export async function cancelAction(
  sql: SqlTag,
  input: CancelActionInput,
): Promise<CancelActionResult> {
  const reason = input.reason.trim().slice(0, 4000);
  // Repository-level callers cannot provide a blank reason either — the
  // route validates first, but this is the invariant's true home.
  if (reason.length === 0) return { ok: false, code: 'REASON_REQUIRED' };
  const cancelled = await sql.query(
    `UPDATE action_records
     SET status = 'cancelled',
         close_source = 'direct',
         outcome_summary = 'Deliberately not executed: ' || $3,
         updated_at = CURRENT_TIMESTAMP
     WHERE org_id = $1 AND action_id = $2
       AND status = 'running'
       AND outcome_status = 'pending'
       AND execution_claimed_at IS NULL
     RETURNING action_id, agent_id`,
    [input.orgId, input.actionId, reason],
  );
  if (cancelled.length > 0) {
    const row = cancelled[0] as { action_id: string; agent_id: string | null };
    return { ok: true, action_id: row.action_id, agent_id: row.agent_id, status: 'cancelled' };
  }
  const existing = await getActionCancelFacts(sql, input.orgId, input.actionId);
  if (!existing) return { ok: false, code: 'NOT_FOUND' };
  return {
    ok: false,
    code: 'NOT_CANCELLABLE',
    action_id: existing.action_id,
    agent_id: existing.agent_id,
    status: existing.status,
    outcome_status: existing.outcome_status,
    claimed: existing.claimed,
  };
}
