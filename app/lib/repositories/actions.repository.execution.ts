import type { SqlTag } from '../types/db';
import { DURABLE_APPROVAL_PROTOCOL } from '../guard/durable-approval';
import { approvalUseWindowSql, BOUND_APPROVAL_USE_MINUTES, UNBOUND_APPROVAL_USE_MINUTES } from '../guard/approval-window';

export class ExecutionPolicyChangedError extends Error {
  constructor() {
    super('Execution policies changed after the guard evaluation');
  }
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
 * nonce never grants execution again: a lost response must be reconciled.
 * Approval windows use the database clock after the relevant row lock. */
export async function claimActionExecution(sql: SqlTag, input: {
  orgId: string; actionId: string; agentId: string; attemptId: string; actHash: string | null;
  decisionId: string; principalId: string; identityVerified: boolean; durable?: boolean;
}) {
  const rows = await sql.query(`
    WITH decision_snapshot AS MATERIALIZED (
      SELECT d.org_id, d.agent_id, d.action_type, d.decision, d.context,
        COALESCE(d.context::jsonb -> '_execution_policy_versions', '[]'::jsonb) = to_jsonb(ARRAY(
          SELECT encode(sha256(convert_to(jsonb_build_array(p.id, p.policy_type, p.rules, p.agent_ids)::text, 'UTF8')), 'hex') COLLATE "C" AS version
          FROM guard_policies p
          WHERE p.org_id = d.org_id AND p.active = 1 AND p.policy_type IN ('hard_deny', 'execution_profile')
          ORDER BY version
        )) AS policy_snapshot_current
      FROM guard_decisions d
      WHERE d.id = $6 AND d.org_id = $1
    ), locked_candidate AS MATERIALIZED (
      SELECT a.*, d.context::jsonb -> '_execution_authorization' AS authority,
        d.context::jsonb ->> 'task_id' AS decision_task_id,
        d.context::jsonb ->> '_durable_review_scope' AS decision_review_scope
      FROM action_records a
      LEFT JOIN guard_decisions original ON original.id = a.guard_decision_id AND original.org_id = a.org_id
      JOIN decision_snapshot d ON d.org_id = a.org_id AND d.policy_snapshot_current
        AND d.agent_id = a.agent_id AND d.action_type = a.action_type
        AND (d.context::jsonb ->> '_execution_act_content_hash') IS NOT DISTINCT FROM a.act_content_hash
      WHERE a.org_id = $1 AND a.action_id = $2 AND a.agent_id = $3
        AND a.created_by = $7
        AND (a.identity_verified IS DISTINCT FROM TRUE OR $8::boolean)
        AND a.act_content_hash IS NOT DISTINCT FROM $5::text
        AND a.status = 'running' AND a.outcome_status = 'pending'
        AND a.execution_claimed_at IS NULL
        AND a.execution_protocol = $9::integer
        AND (
          (original.context::jsonb ->> '_permission_task_revision' IS NULL
            AND (a.execution_protocol = 1 OR d.context::jsonb ->> 'task_id' IS NULL))
          OR ($8::boolean AND EXISTS (
            SELECT 1 FROM team_tasks t
            WHERE t.org_id = a.org_id AND t.lead_agent = a.agent_id
              AND t.id = original.context::jsonb ->> 'task_id'
              AND t.id = d.context::jsonb ->> 'task_id'
              AND t.status IN ('in_progress', 'awaiting_approval')
              AND t.updated_at::text = original.context::jsonb ->> '_permission_task_revision'
            FOR SHARE OF t
          ))
        )
        AND (a.execution_protocol = 1 OR (
          d.context::jsonb ->> '_durable_approval_action_id' = a.action_id
          AND NULLIF(a.approved_by, '') IS NOT NULL
          AND a.approved_at <= a.approval_expires_at
        ))
        AND (a.approved_by IS NULL OR a.approved_by = '' OR (
          a.approval_grant_used_at IS NULL AND a.approved_at + ${approvalUseWindowSql('a')} > NOW()
        ))
        AND d.decision IN ('allow', 'warn', 'allow_contained')
        AND (d.decision <> 'allow_contained' OR (a.containment_status = 'contained'
          AND a.containment_ref = d.context::jsonb -> '_execution_containment' ->> 'ref'))
      FOR UPDATE OF a
    ), candidate AS MATERIALIZED (
      SELECT * FROM locked_candidate held
      WHERE NULLIF(held.approved_by, '') IS NULL OR held.approved_at + ${approvalUseWindowSql('held')} > clock_timestamp()
    ), locked_operator_source AS MATERIALIZED (
      SELECT source.org_id, source.action_id AS source_id, c.action_id AS target_id,
        source.approved_at + ${approvalUseWindowSql('source')} AS usable_until,
        CASE WHEN NULLIF(c.approved_by, '') IS NOT NULL THEN c.approved_at + ${approvalUseWindowSql('c')} END AS target_usable_until
      FROM candidate c JOIN action_records source ON source.org_id = c.org_id
      WHERE c.authority ->> 'kind' = 'operator' AND source.action_id = c.authority ->> 'id'
        AND source.action_id <> c.action_id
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
        AND source.approved_at + ${approvalUseWindowSql('source')} > NOW()
        AND source.approval_grant_used_at IS NULL AND source.execution_claimed_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM guard_decisions original
          WHERE original.id = source.guard_decision_id AND original.org_id = source.org_id
            AND ((original.context::jsonb ->> '_durable_review_scope' IS NOT NULL AND (
                original.context::jsonb ->> '_durable_review_scope' IS DISTINCT FROM c.decision_review_scope
                OR source.act_content_hash IS NULL
                OR (source.identity_verified IS TRUE AND NOT $8::boolean)))
              OR (original.context::jsonb ->> '_permission_task_revision' IS NOT NULL
                AND NOT ($8::boolean AND EXISTS (
                  SELECT 1 FROM team_tasks t
                  WHERE t.org_id = source.org_id AND t.lead_agent = source.agent_id
                    AND t.id = original.context::jsonb ->> 'task_id' AND t.id = c.decision_task_id
                    AND t.status IN ('in_progress', 'awaiting_approval')
                    AND t.updated_at::text = original.context::jsonb ->> '_permission_task_revision'
                  FOR SHARE OF t
                ))))
        )
      FOR UPDATE OF source
    ), operator_authority AS (
      UPDATE action_records source SET approval_grant_used_at = clock_timestamp()
      FROM locked_operator_source locked
      WHERE source.org_id = locked.org_id AND source.action_id = locked.source_id
        AND locked.usable_until > clock_timestamp()
        AND (locked.target_usable_until IS NULL OR locked.target_usable_until > clock_timestamp())
      RETURNING locked.target_id AS action_id
    ), locked_plan_authority AS MATERIALIZED (
      SELECT s.step_id, s.org_id, c.action_id, p.expires_at,
        CASE WHEN NULLIF(c.approved_by, '') IS NOT NULL THEN c.approved_at + ${approvalUseWindowSql('c')} END AS target_usable_until
      FROM candidate c, plan_authorizations p
      JOIN plan_authorization_steps s ON s.org_id = p.org_id AND s.plan_id = p.plan_id
      WHERE c.authority ->> 'kind' = 'plan' AND s.step_id = c.authority ->> 'id'
        AND s.org_id = c.org_id
        AND p.agent_id = c.agent_id AND p.status IN ('approved', 'partially_approved')
        AND p.expires_at > NOW() AND s.grant_status = 'approved' AND s.grant_used_at IS NULL
        AND s.action_type = c.action_type AND s.step_goal = c.declared_goal
        AND (s.act_content_hash IS NULL OR s.act_content_hash = c.act_content_hash)
      FOR UPDATE OF s FOR SHARE OF p
    ), plan_authority AS (
      UPDATE plan_authorization_steps s SET grant_used_at = clock_timestamp(), matched_action_id = locked.action_id
      FROM locked_plan_authority locked
      WHERE s.org_id = locked.org_id AND s.step_id = locked.step_id AND locked.expires_at > clock_timestamp()
        AND (locked.target_usable_until IS NULL OR locked.target_usable_until > clock_timestamp())
      RETURNING locked.action_id
    ), scoped_policy AS MATERIALIZED (
      SELECT c.action_id, c.org_id, c.agent_id, c.decision_task_id, p.rules::jsonb AS rule,
        (p.rules::jsonb ->> 'expires_at')::timestamptz AS expires_at,
        CASE WHEN NULLIF(c.approved_by, '') IS NOT NULL THEN c.approved_at + ${approvalUseWindowSql('c')} END AS target_usable_until
      FROM candidate c JOIN guard_policies p ON p.id = c.authority ->> 'id' AND p.org_id = c.org_id
      WHERE c.authority ->> 'kind' = 'scoped_policy' AND p.policy_type = 'allow_grant' AND p.active = 1 AND $8::boolean
        AND p.rules::jsonb ->> 'principal_id' = c.created_by
        AND p.rules::jsonb ->> 'agent_id' = c.agent_id
        AND p.rules::jsonb ->> 'action_type' = c.action_type
        AND p.rules::jsonb ->> 'act_content_hash' = c.act_content_hash
        AND (p.rules::jsonb ->> 'expires_at')::timestamptz > NOW()
      FOR SHARE OF p
    ), scoped_task AS MATERIALIZED (
      SELECT p.action_id, p.expires_at, p.target_usable_until FROM scoped_policy p
      JOIN team_tasks t ON t.id = p.rule -> 'task' ->> 'id' AND t.org_id = p.org_id
      WHERE p.rule ->> 'mode' = 'task' AND p.decision_task_id = t.id
        AND t.lead_agent = p.agent_id AND t.status IN ('in_progress', 'awaiting_approval')
        AND t.updated_at::text = p.rule -> 'task' ->> 'revision'
      FOR SHARE OF t
    ), claimed AS (
    UPDATE action_records a SET execution_claimed_at = clock_timestamp(), execution_attempt_id = $4,
      execution_guard_decision_id = $6,
      approval_grant_used_at = CASE WHEN NULLIF(a.approved_by, '') IS NOT NULL
        THEN clock_timestamp() ELSE a.approval_grant_used_at END
    FROM candidate c
    WHERE a.action_id = c.action_id AND a.org_id = c.org_id
      AND (c.authority IS NULL OR c.authority = 'null'::jsonb
        OR (c.authority ->> 'kind' = 'operator' AND c.authority ->> 'id' = c.action_id
          AND NULLIF(c.approved_by, '') IS NOT NULL)
        OR EXISTS (SELECT 1 FROM operator_authority o WHERE o.action_id = c.action_id)
        OR EXISTS (SELECT 1 FROM plan_authority p WHERE p.action_id = c.action_id)
        OR EXISTS (SELECT 1 FROM scoped_policy p WHERE p.action_id = c.action_id
          AND p.rule ->> 'mode' = 'duration' AND p.expires_at > clock_timestamp()
          AND (p.target_usable_until IS NULL OR p.target_usable_until > clock_timestamp()))
        OR EXISTS (SELECT 1 FROM scoped_task t WHERE t.action_id = c.action_id AND t.expires_at > clock_timestamp()
          AND (t.target_usable_until IS NULL OR t.target_usable_until > clock_timestamp())))
    RETURNING a.action_id, a.execution_attempt_id, a.execution_claimed_at
    )
    SELECT *, false AS policy_snapshot_changed FROM claimed
    UNION ALL
    SELECT NULL, NULL, NULL, true FROM decision_snapshot WHERE NOT policy_snapshot_current
  `, [input.orgId, input.actionId, input.agentId, input.attemptId, input.actHash, input.decisionId,
    input.principalId, input.identityVerified, input.durable ? DURABLE_APPROVAL_PROTOCOL : 1]);
  if (!rows[0]) return null;
  const { policy_snapshot_changed: changed, ...claim } = rows[0];
  if (changed === true) throw new ExecutionPolicyChangedError();
  return claim;
}

/** What a caller that wants to use a recorded approval needs to know about the row. */
export type RecordedApprovalRefusal = 'not_found' | 'claimed_by_the_call' | 'not_approved' | 'other_principal' | 'already_used';

/**
 * Claim the one run of an approved request whose client does not claim its own
 * execution (execution_protocol NULL: dashclaw_guard or dashclaw_record over
 * MCP, then dashclaw_wait_for_approval). One UPDATE, so one caller gets it.
 * A row with a protocol is claimed by the call itself, never here. A legacy row
 * that names no creator stays open to any caller in the org. As with
 * every claim, a repeated attempt ID does not grant the run again: after a lost
 * response the caller reads the row and compares execution_attempt_id.
 */
export async function claimRecordedApproval(sql: SqlTag, input: {
  orgId: string; actionId: string; principalId: string; attemptId: string;
}): Promise<{ claimedAt: unknown; refusal: null } | { claimedAt: null; refusal: RecordedApprovalRefusal }> {
  const claimed = await sql.query(
    `UPDATE action_records
     SET execution_claimed_at = clock_timestamp(), execution_attempt_id = $4, approval_grant_used_at = clock_timestamp()
     WHERE org_id = $1 AND action_id = $2 AND (created_by IS NULL OR created_by = $3)
       AND execution_protocol IS NULL
       AND status = 'running' AND outcome_status = 'pending'
       AND NULLIF(approved_by, '') IS NOT NULL
       AND execution_claimed_at IS NULL AND approval_grant_used_at IS NULL
     RETURNING execution_claimed_at`,
    [input.orgId, input.actionId, input.principalId, input.attemptId],
  );
  if (claimed[0]) return { claimedAt: claimed[0].execution_claimed_at, refusal: null };
  const rows = await sql.query(
    `SELECT (execution_protocol IS NOT NULL) AS has_protocol, (NULLIF(approved_by, '') IS NOT NULL) AS approved,
            (created_by IS NULL OR created_by = $3) AS same_principal
     FROM action_records WHERE org_id = $1 AND action_id = $2`,
    [input.orgId, input.actionId, input.principalId],
  );
  const row = rows[0];
  const refusal: RecordedApprovalRefusal = !row ? 'not_found'
    : row.has_protocol ? 'claimed_by_the_call'
    : !row.approved ? 'not_approved'
    : !row.same_principal ? 'other_principal'
    : 'already_used';
  return { claimedAt: null, refusal };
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
      AND a.execution_claimed_at IS NULL
      AND (a.execution_protocol = 1 OR (
        a.execution_protocol = ${DURABLE_APPROVAL_PROTOCOL} AND d.decision = 'require_approval'
        AND NULLIF(a.approved_by, '') IS NOT NULL AND a.approved_at <= a.approval_expires_at
        AND a.approved_at > NOW() - make_interval(mins => CASE WHEN a.act_content_hash IS NOT NULL
          THEN ${BOUND_APPROVAL_USE_MINUTES}::int ELSE ${UNBOUND_APPROVAL_USE_MINUTES}::int END)
        AND a.approval_grant_used_at IS NULL
      ))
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
  /** A person approved this row, so running it spends that approval. */
  approved: boolean;
}

/** True when the decision lets its call run on a person's approval or an
 * approved plan step: the same field the claim statement spends. */
export async function decisionUsesApproval(sql: SqlTag, orgId: string, decisionId: string): Promise<boolean> {
  const rows = await sql`
    SELECT COALESCE(context::jsonb -> '_execution_authorization', 'null'::jsonb) <> 'null'::jsonb AS uses_approval
    FROM guard_decisions WHERE id = ${decisionId} AND org_id = ${orgId}
  `;
  return rows[0]?.uses_approval === true;
}

/** Pre-execution lifecycle facts needed to authorize and attempt a cancel. */
export async function getActionCancelFacts(
  sql: SqlTag,
  orgId: string,
  actionId: string,
): Promise<ActionCancelFacts | null> {
  const rows = await sql.query(
    `SELECT action_id, agent_id, created_by, status, outcome_status,
            (execution_claimed_at IS NOT NULL) AS claimed,
            (COALESCE(approved_by, '') <> '') AS approved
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
  /** Leave a row with an approval on it open: that approval may still be good. */
  keepApproved?: boolean;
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
       AND (NOT $4::boolean OR COALESCE(approved_by, '') = '')
     RETURNING action_id, agent_id`,
    [input.orgId, input.actionId, reason, input.keepApproved === true],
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
