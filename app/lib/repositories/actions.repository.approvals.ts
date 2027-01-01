import { DEMO_HOLD_ACTION_TYPE, DEMO_HOLD_AGENT_ID, DEMO_HOLD_OUTPUT, DEMO_HOLD_PRINCIPAL } from '../first-hold.js';
import { buildPromotionGoal } from '../guard/containment';
import { invalidateGuardPolicyCache } from '../guard';
import { assertTransition } from '../action-lifecycle';
import { DURABLE_APPROVAL_PROTOCOL } from '../guard/durable-approval';
import { APPROVAL_HOLD_SECONDS } from '../guard/approval-window';
import type { Row, SqlClient } from './actions.repository.shared';

// ── Approvals lifecycle hygiene (roadmap v2.3, drizzle/0039) ────────────────
// An unanswered request waits in the inbox for APPROVAL_HOLD_SECONDS (days),
// however soon the asking client stops polling: the agent acts on a late
// answer by retrying the identical call (guard/approval-window.ts).
// The declared poll window (approval_wait_seconds) plus this grace sets the
// expiry only when no agent is held by the request (see computeApprovalExpiry).
export const APPROVAL_RETRY_GRACE_SECONDS = 15 * 60;
// Conservative default for clients that don't declare a window — matches the
// widest shipped client default (MCP/SDK waitForApproval: 300s).
export const DEFAULT_APPROVAL_WAIT_SECONDS = 300;
const APPROVAL_WAIT_MIN_SECONDS = 5;
const APPROVAL_WAIT_MAX_SECONDS = 86_400;
// Legacy rows (created before drizzle/0039) have no expiry stamp; the sweep
// treats them as expired 24h after creation, clearing the historical backlog.
export const LEGACY_APPROVAL_TTL_HOURS = 24;

export const APPROVAL_EXPIRED_ERROR =
  'Approval expired: nobody answered before the request ran out of time';
const DURABLE_APPROVAL_EXPIRED_ERROR = 'Approval expired: no reviewer decided before the approval deadline';

/**
 * ISO expiry stamp for a new pending_approval row.
 *
 * `noAgentHeld` marks a request whose answer releases nothing: an observe mode
 * hook already ran the call, and a self test has no agent behind it. Those keep
 * the short expiry, so they do not pile up in the inbox for days.
 */
export function computeApprovalExpiry(
  waitSeconds?: unknown,
  nowMs: number = Date.now(),
  durableWindow?: number,
  noAgentHeld = false,
): string {
  if (durableWindow !== undefined) return new Date(nowMs + durableWindow * 1000).toISOString();
  if (!noAgentHeld) return new Date(nowMs + APPROVAL_HOLD_SECONDS * 1000).toISOString();
  const parsed = Number(waitSeconds);
  const wait = Number.isFinite(parsed)
    ? Math.min(Math.max(Math.round(parsed), APPROVAL_WAIT_MIN_SECONDS), APPROVAL_WAIT_MAX_SECONDS)
    : DEFAULT_APPROVAL_WAIT_SECONDS;
  return new Date(nowMs + (wait + APPROVAL_RETRY_GRACE_SECONDS) * 1000).toISOString();
}

/** JS-side overdue check (rows read before flipping — keeps hot reads free). */
export function isApprovalOverdue(
  row: { approval_expires_at?: unknown; created_at?: unknown },
  nowMs: number = Date.now(),
): boolean {
  const exp = row.approval_expires_at ? new Date(String(row.approval_expires_at)).getTime() : NaN;
  if (Number.isFinite(exp)) return exp < nowMs;
  const created = row.created_at ? new Date(String(row.created_at)).getTime() : NaN;
  return Number.isFinite(created) ? created < nowMs - LEGACY_APPROVAL_TTL_HOURS * 3_600_000 : false;
}

/**
 * The approval request already waiting on a human for this exact ask, or null.
 *
 * "Same ask" is the tuple the operator-approval grant matches on (agent,
 * action type, declared goal, act content hash: evaluate.grants.ts) plus the
 * principal that created the row. The act hash keeps a request for one command
 * from being handed to a different command that shares its goal text. The
 * principal keeps separation of duties intact: a second caller can never pick
 * up a request it would then be allowed to approve. Only a pending, unexpired
 * row matches, so a request stops being reusable at the moment it stops being
 * approvable.
 *
 * `folder`, when given (null included), must equal the folder recorded with the
 * request: the same command in another folder is another ask. `sessionId`, when
 * given, limits the match to requests of that harness session.
 */
export async function findOpenApprovalRequest(
  sql: SqlClient,
  orgId: string,
  ask: { agentId?: unknown; actionType?: unknown; declaredGoal?: unknown; actContentHash?: string | null; createdBy?: string | null; folder?: string | null; sessionId?: string },
): Promise<Row | null> {
  const { agentId, actionType, declaredGoal } = ask;
  if (typeof agentId !== 'string' || !agentId) return null;
  if (typeof actionType !== 'string' || !actionType) return null;
  if (typeof declaredGoal !== 'string' || !declaredGoal) return null;
  const rows = await sql`
    SELECT * FROM action_records
    WHERE org_id = ${orgId}
      AND agent_id = ${agentId}
      AND action_type = ${actionType}
      AND declared_goal = ${declaredGoal}
      AND act_content_hash IS NOT DISTINCT FROM ${ask.actContentHash ?? null}::text
      AND created_by IS NOT DISTINCT FROM ${ask.createdBy ?? null}::text
      AND status = 'pending_approval'
      AND (execution_protocol IS NULL OR execution_protocol = 1)
      AND approval_expires_at > NOW()
      AND (${ask.folder === undefined}::boolean OR (
        SELECT gd.context::jsonb ->> 'cwd' FROM guard_decisions gd
        WHERE gd.id = action_records.guard_decision_id AND gd.org_id = action_records.org_id
      ) IS NOT DISTINCT FROM ${ask.folder ?? null}::text)
      AND (${ask.sessionId ?? null}::text IS NULL OR harness_session_id = ${ask.sessionId ?? null}::text)
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return rows[0] || null;
}

/**
 * Flip ONE overdue pending_approval row to expired. The WHERE clause re-checks
 * both the status and the overdue condition, so a concurrent approve/deny (or
 * a not-actually-overdue caller) safely returns null.
 */
export async function expireOverdueApproval(sql: SqlClient, orgId: string, actionId: string): Promise<Row | null> {
  const rows = await sql`
    UPDATE action_records
    SET status = 'expired',
        error_message = CASE WHEN execution_protocol = ${DURABLE_APPROVAL_PROTOCOL}
          THEN ${DURABLE_APPROVAL_EXPIRED_ERROR} ELSE ${APPROVAL_EXPIRED_ERROR} END,
        updated_at = CURRENT_TIMESTAMP
    WHERE action_id = ${actionId}
      AND org_id = ${orgId}
      AND status = 'pending_approval'
      AND (approval_expires_at < NOW()
           OR (approval_expires_at IS NULL AND created_at < NOW() - make_interval(hours => ${LEGACY_APPROVAL_TTL_HOURS})))
    RETURNING *
  `;
  return rows[0] || null;
}

/**
 * Bounded lazy sweep: flip every overdue pending_approval row for the org.
 * Runs opportunistically where operators look at the queue (the
 * status=pending_approval list, the bulk-approval route) — no cron on the
 * free tier. The partial index idx_action_records_pending_expiry keeps this
 * a candidates-only scan.
 */
export async function sweepExpiredApprovals(sql: SqlClient, orgId: string, limit = 200): Promise<Row[]> {
  const cap = Math.min(Math.max(1, limit), 500);
  const rows = await sql`
    UPDATE action_records
    SET status = 'expired',
        error_message = CASE WHEN execution_protocol = ${DURABLE_APPROVAL_PROTOCOL}
          THEN ${DURABLE_APPROVAL_EXPIRED_ERROR} ELSE ${APPROVAL_EXPIRED_ERROR} END,
        updated_at = CURRENT_TIMESTAMP
    WHERE org_id = ${orgId}
      AND action_id IN (
        SELECT action_id FROM action_records
        WHERE org_id = ${orgId}
          AND status = 'pending_approval'
          AND (approval_expires_at < NOW()
               OR (approval_expires_at IS NULL AND created_at < NOW() - make_interval(hours => ${LEGACY_APPROVAL_TTL_HOURS})))
        LIMIT ${cap}
      )
      AND status = 'pending_approval'
    RETURNING action_id, agent_id, action_type
  `;
  return rows;
}

/** Sweep unattended durable requests even when no worker or inbox is polling. */
export async function sweepDueDurableApprovals(sql: SqlClient): Promise<Row[]> {
  return sql`
    WITH due AS (
      SELECT org_id, action_id FROM action_records
      WHERE execution_protocol = ${DURABLE_APPROVAL_PROTOCOL} AND status = 'pending_approval'
        AND approval_expires_at < NOW()
      ORDER BY approval_expires_at LIMIT 100
      FOR UPDATE SKIP LOCKED
    )
    UPDATE action_records a
    SET status = 'expired', error_message = ${DURABLE_APPROVAL_EXPIRED_ERROR}, updated_at = CURRENT_TIMESTAMP
    FROM due WHERE a.org_id = due.org_id AND a.action_id = due.action_id
    RETURNING a.org_id, a.action_id, a.agent_id, a.action_type, a.status
  `;
}

/** At most one reminder attempt per request, shared by concurrent sweepers.
 * The delivered reminders themselves are tracked per provider as usual. The
 * cleared internal receipt reserves the send without appearing as a message
 * that needs editing when a reviewer makes a decision. */
export async function claimDueApprovalReminders(sql: SqlClient): Promise<Row[]> {
  return sql`
    WITH due AS (
      SELECT a.*, 'apn_reminder:' || a.action_id AS reminder_id
      FROM action_records a
      WHERE a.execution_protocol = ${DURABLE_APPROVAL_PROTOCOL} AND a.status = 'pending_approval'
        AND a.approval_expires_at >= NOW()
        AND a.created_at + (a.approval_expires_at - a.created_at) / 2 <= NOW()
        AND NOT EXISTS (
          SELECT 1 FROM approval_notifications n WHERE n.id = 'apn_reminder:' || a.action_id
        )
      ORDER BY a.approval_expires_at LIMIT 20
      FOR UPDATE OF a SKIP LOCKED
    ), claimed AS (
      INSERT INTO approval_notifications (id, org_id, action_id, channel, message_id, cleared_at)
      SELECT reminder_id, org_id, action_id, 'internal:reminder', reminder_id, NOW() FROM due
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    )
    SELECT due.* FROM due JOIN claimed ON due.reminder_id = claimed.id
  `;
}

export async function hasAction(sql: SqlClient, orgId: string, actionId: string): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM action_records WHERE action_id = ${actionId} AND org_id = ${orgId} LIMIT 1
  `;
  return rows.length > 0;
}

/**
 * Bare full action row (no relations). The containment route's re-issue path
 * uses this so every containment verdict response carries the same full-row
 * `action` shape resolveContainment's RETURNING * produces on the other paths.
 */
export async function getActionRecord(sql: SqlClient, orgId: string, actionId: string): Promise<Row | null> {
  const rows = await sql`
    SELECT * FROM action_records
    WHERE action_id = ${actionId} AND org_id = ${orgId}
    LIMIT 1
  `;
  return rows[0] || null;
}

export async function getActionStatus(sql: SqlClient, orgId: string, actionId: string): Promise<Row | null> {
  const rows = await sql`
    SELECT status, agent_id, model, action_type, approval_expires_at, created_at, created_by, execution_protocol,
           containment_status, containment_ref
    FROM action_records
    WHERE action_id = ${actionId} AND org_id = ${orgId}
    LIMIT 1
  `;
  return rows[0] || null;
}

export async function getActionSummary(sql: SqlClient, orgId: string, actionId: string): Promise<Row | null> {
  const rows = await sql`
    SELECT action_id, agent_id, action_type, declared_goal, risk_score, status
    FROM action_records
    WHERE action_id = ${actionId} AND org_id = ${orgId}
    LIMIT 1
  `;
  return rows[0] || null;
}

/** Calibration-feedback facts for a set of resolved approvals (bulk route). */
export async function listActionApprovalFacts(
  sql: SqlClient,
  orgId: string,
  actionIds: string[],
): Promise<Array<{ action_id: string; agent_id: string | null; action_type: string | null; created_by: string | null; risk_score: number }>> {
  if (actionIds.length === 0) return [];
  const rows = await sql.query(
    `SELECT action_id, agent_id, action_type, created_by, risk_score
     FROM action_records
     WHERE org_id = $1 AND action_id = ANY($2)`,
    [orgId, actionIds],
  );
  return rows.map((r: Row) => ({
    action_id: String(r.action_id ?? ''),
    agent_id: (r.agent_id as string | null) ?? null,
    action_type: (r.action_type as string | null) ?? null,
    created_by: (r.created_by as string | null) ?? null,
    risk_score: Number(r.risk_score) || 0,
  }));
}

interface RecordApprovalData {
  newStatus: string;
  errorMessage: string | null;
  decision: string;
  userId: string;
  /** Full identity for the "nobody approves their own request" check, when `userId` is a masked form of it. */
  separationId?: string;
  safeReasoning?: string;
  [field: string]: unknown;
}

export async function recordApproval(
  sql: SqlClient,
  orgId: string,
  actionId: string,
  data: RecordApprovalData,
): Promise<Row | null> {
  // Lifecycle backstop: an approval decision is the pending_approval -> X
  // edge; a newStatus the table does not allow there throws before any SQL.
  assertTransition('pending_approval', data.newStatus, 'user');
  const { newStatus, errorMessage, decision, userId } = data;
  const separationId = data.separationId || userId;
  // safeReasoning is optional; an approval without reasoning must bind '' —
  // the self-host postgres.js driver rejects undefined params outright
  // (UNDEFINED_VALUE), while Neon's HTTP driver silently tolerates them.
  // Caught live by policy-smoke T1 in CI (2026-07-01).
  const safeReasoning = data.safeReasoning || '';

  // Use the same database instant for expiry and approval, after the row lock.
  const result = await sql`
    WITH candidate AS MATERIALIZED (
      SELECT action_id, org_id, approval_expires_at, created_at
      FROM action_records
      WHERE action_id = ${actionId} AND org_id = ${orgId} AND status = 'pending_approval'
        AND (${userId} = 'operator' OR ${userId} = 'trial:' || org_id OR created_by IS DISTINCT FROM ${separationId})
      FOR UPDATE OF action_records
    ), decision_clock AS MATERIALIZED (
      SELECT candidate.*, clock_timestamp() AS decided_at FROM candidate
    )
    UPDATE action_records a
    SET status = ${newStatus},
        error_message = ${errorMessage},
        approved_by = ${decision.toUpperCase() === 'ALLOW' ? userId : null},
        approved_at = CASE WHEN ${decision.toUpperCase() === 'ALLOW'} THEN source.decided_at ELSE NULL END,
        reasoning = COALESCE(a.reasoning, '') || '

[HITL Decision: ' || ${decision.toUpperCase()} || ' by ' || ${userId} || ']' ||
                    CASE WHEN ${safeReasoning} != '' THEN '
Reason: ' || ${safeReasoning} ELSE '' END
    FROM decision_clock source
    WHERE a.action_id = source.action_id AND a.org_id = source.org_id
      AND (source.approval_expires_at >= source.decided_at
           OR (source.approval_expires_at IS NULL AND source.created_at >= source.decided_at - interval '24 hours'))
    RETURNING a.*
  `;
  return result[0] || null;
}

// ── Containment Verdicts (RFC 2026-07-06, drizzle/0064) ─────────────────────
// Staged-effect lifecycle: contained -> awaiting_promotion -> promoted|discarded.
// Same WHERE-gate-as-legality-check pattern as recordApproval above: the
// prior-status condition in the WHERE clause IS the legality check — an
// illegal or racing transition simply returns no rows (null), never an error.

/**
 * Agent/hook-side flip: a contained action becomes awaiting_promotion once the
 * staged diff is ready for operator review.
 *
 * SECURITY (IMPORTANT 5, final fix wave 2026-07-27): `agentId` is the
 * caller's own resolved identity (verified JWT, or self-asserted body
 * agent_id — same identity contract every action-creating route uses) and is
 * part of the WHERE gate, same as org_id. Without it, any caller holding the
 * org's shared API key could race this flip on ANOTHER agent's action and
 * stamp an arbitrary ref onto it — the WHERE-gate-as-legality-check pattern
 * (like every other transition in this module) simply returns no rows for a
 * mismatched agent, indistinguishable from "not found", so this never leaks
 * whether a differently-owned action_id exists.
 *
 * SECURITY (server-stamped ref, security follow-up to RFC 2026-07-06): the
 * guard route stamps containment_ref at ?record=true time, so the row's
 * existing ref is authoritative — COALESCE(containment_ref, client) means a
 * client value can only FILL a missing ref (rows recorded before the stamp
 * existed), never overwrite one. A client ref that CONFLICTS with the stamp
 * fails the WHERE gate (no rows, null) instead of being silently ignored:
 * both implementations derive the ref from the same harness session id, so a
 * mismatch is version skew or a forged merge target, and skew only tightens.
 */
export async function setContainmentAwaiting(
  sql: SqlClient,
  orgId: string,
  actionId: string,
  agentId: string,
  containmentRef?: string | null,
): Promise<Row | null> {
  const ref = containmentRef ?? null;
  const rows = await sql`
    UPDATE action_records
    SET containment_status = 'awaiting_promotion',
        containment_ref = COALESCE(containment_ref, ${ref})
    WHERE action_id = ${actionId}
      AND org_id = ${orgId}
      AND agent_id = ${agentId}
      AND containment_status = 'contained'
      AND (containment_ref IS NULL OR ${ref}::text IS NULL OR containment_ref = ${ref})
    RETURNING *
  `;
  return rows[0] || null;
}

/**
 * Enforcement visibility (F0, drizzle/0066): PostToolUse witnessed a gated
 * action execute anyway — the pretool verdict was block/require_approval but
 * the tool ran (observe mode, or a bypass). Single-statement WHERE gate: only
 * a row that IS gated (blocked / pending_approval) and not already stamped
 * takes the stamp, so a stray or replayed call cannot mark an ordinary allow
 * row as an enforcement failure. First writer wins; the stamp never clears.
 */
export async function stampExecutedDespite(
  sql: SqlClient,
  orgId: string,
  actionId: string,
  verdict: 'block' | 'require_approval',
): Promise<Row | null> {
  const rows = await sql`
    UPDATE action_records
    SET executed_despite = ${verdict}
    WHERE action_id = ${actionId}
      AND org_id = ${orgId}
      AND status IN ('blocked', 'pending_approval')
      AND executed_despite IS NULL
    RETURNING *
  `;
  return rows[0] || null;
}

interface ResolveContainmentData {
  verdict: 'promote' | 'discard';
  resolvedBy: string;
}

/**
 * Operator-side flip: an awaiting_promotion action is resolved to promoted
 * (the staged diff lands) or discarded (thrown away). Admin-gated at the route.
 */
export async function resolveContainment(
  sql: SqlClient,
  orgId: string,
  actionId: string,
  data: ResolveContainmentData,
): Promise<Row | null> {
  const { verdict, resolvedBy } = data;
  const next = verdict === 'promote' ? 'promoted' : 'discarded';
  const rows = await sql`
    UPDATE action_records
    SET containment_status = ${next},
        containment_resolved_by = ${resolvedBy},
        containment_resolved_at = CURRENT_TIMESTAMP
    WHERE action_id = ${actionId}
      AND org_id = ${orgId}
      AND containment_status = 'awaiting_promotion'
    RETURNING *
  `;
  return rows[0] || null;
}

/**
 * Stamp operator-approval fields on the synthetic `containment_promote` grant
 * row created by POST /api/actions/[actionId]/containment. createActionRecord
 * intentionally has no approved-fields insert path (never client-settable at
 * creation, drizzle/0055 precedent) — this is the dedicated post-insert stamp,
 * scoped by org_id + action_id like every other write in this module.
 */
export async function stampPromotionApproval(
  sql: SqlClient,
  orgId: string,
  actionId: string,
  userId: string,
): Promise<Row | null> {
  const rows = await sql`
    UPDATE action_records
    SET approved_by = ${userId},
        approved_at = CURRENT_TIMESTAMP,
        approval_expires_at = CURRENT_TIMESTAMP + interval '15 minutes'
    WHERE action_id = ${actionId}
      AND org_id = ${orgId}
    RETURNING *
  `;
  return rows[0] || null;
}

/**
 * Final fix-wave CRITICAL 1 (2026-07-27): the synthetic containment_promote
 * grant row minted by a promote verdict expires in 15 minutes and is
 * single-use — with no re-issue path, every promote-to-merge gap wider than
 * that window (or a merge conflict that already consumed the grant) leaves
 * the ledger stuck at `promoted` with nothing able to ever merge. Look up
 * whether an UNCONSUMED grant still exists for this contained action so the
 * route can re-stamp its approval window instead of minting a duplicate row.
 * Matches on the canonical declared_goal (buildPromotionGoal) the same way
 * the grant itself is built — action_type + goal is the tuple that
 * identifies "the promotion grant for THIS contained action", exactly as
 * applyOperatorApprovalGrant matches it during consumption.
 *
 * SECURITY fix-wave (2026-07-27, grant laundering): action_type + declared_goal
 * alone is a tuple any org API key can plant via POST /api/actions (a row with
 * an ARBITRARY act) — a later re-issue would find that planted row and
 * `stampPromotionApproval` would stamp a real operator signature onto an
 * attacker-chosen act. Narrow the lookup to rows THIS flow could actually have
 * minted: the same agent_id the contained action carries, the exact act
 * content hash `mintPromotionGrant` would have produced for this
 * containment_ref (computeActContentHash(buildPromotionAct(...))), and a row
 * that has already been through the create+stamp path (approved_by IS NOT
 * NULL) — a freshly planted row is never pre-approved. (POST /api/actions also
 * now rejects a client-supplied action_type of 'containment_promote' outright,
 * so this is defense in depth, not the only gate.)
 */
export async function findUnconsumedPromotionGrant(
  sql: SqlClient,
  orgId: string,
  containedActionId: string,
  agentId: string | null | undefined,
  actContentHash: string | null,
): Promise<Row | null> {
  const declaredGoal = buildPromotionGoal(containedActionId);
  const rows = await sql`
    SELECT * FROM action_records
    WHERE org_id = ${orgId}
      AND action_type = 'containment_promote'
      AND declared_goal = ${declaredGoal}
      AND agent_id IS NOT DISTINCT FROM ${agentId ?? null}
      AND act_content_hash IS NOT DISTINCT FROM ${actContentHash}
      AND approved_by IS NOT NULL
      AND approval_grant_used_at IS NULL
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return rows[0] || null;
}

interface RecordBulkApprovalsData {
  newStatus: string;
  errorMessage: string | null;
  decision: string;
  userId: string;
  safeReasoning: string;
}

/**
 * Bulk variant of recordApproval: one UPDATE over many ids. The same
 * status='pending_approval' WHERE guard applies per row, so racing
 * resolutions are simply not returned (callers count them as failed).
 * Separation of duties (drizzle/0055): rows the approver's own principal
 * created are excluded the same way (reported as failed, never resolved);
 * the 'operator' root principal is exempt. Returns the action_ids resolved.
 */
export async function recordBulkApprovals(
  sql: SqlClient,
  orgId: string,
  actionIds: string[],
  data: RecordBulkApprovalsData,
): Promise<string[]> {
  // Lifecycle backstop, same edge as recordApproval.
  assertTransition('pending_approval', data.newStatus, 'user');
  if (!actionIds.length) return [];
  const { newStatus, errorMessage, decision, userId, safeReasoning } = data;
  const decisionUpper = decision.toUpperCase();
  const approvedBy = decisionUpper === 'ALLOW' ? userId : null;
  const reasoningAppend =
    `\n\n[HITL Decision: ${decisionUpper} by ${userId}]` +
    (safeReasoning ? `\nReason: ${safeReasoning}` : '');
  const rows = await sql.query(
    `WITH candidate AS MATERIALIZED (
       SELECT action_id, org_id, approval_expires_at, created_at
       FROM action_records
       WHERE org_id = $6 AND action_id = ANY($7) AND status = 'pending_approval'
         AND ($8 = 'operator' OR $8 = 'trial:' || org_id OR created_by IS DISTINCT FROM $8)
       ORDER BY action_id
       FOR UPDATE OF action_records
     ), decision_clock AS MATERIALIZED (
       SELECT candidate.*, clock_timestamp() AS decided_at FROM candidate
     )
     UPDATE action_records a
     SET status = $1,
         error_message = $2,
         approved_by = $3,
         approved_at = CASE WHEN $4 THEN source.decided_at ELSE NULL END,
         reasoning = COALESCE(a.reasoning, '') || $5
     FROM decision_clock source
     WHERE a.action_id = source.action_id AND a.org_id = source.org_id
       AND (source.approval_expires_at >= source.decided_at
            OR (source.approval_expires_at IS NULL AND source.created_at >= source.decided_at - interval '24 hours'))
     RETURNING a.action_id`,
    [newStatus, errorMessage, approvedBy, decisionUpper === 'ALLOW', reasoningAppend, orgId, actionIds, userId],
  );
  return rows.map((r) => r.action_id as string);
}

/**
 * Pending approvals THIS policy actually caused, resolved through the guard
 * decision that held them (action_records.guard_decision_id ->
 * guard_decisions.matched_policies).
 *
 * Replaces matching by the policy's declared action_types, which was wrong in
 * both directions. Too narrow: a policy whose rules carry no action_types at
 * all — rate_limit, protected_path — yielded an empty set, so the approval-flood
 * banner's "Approve all" was a guaranteed 400 and the operator had no way to
 * clear the flood the banner existed to clear (field report 2026-08-11,
 * "[Claude Code Mode] Warn on action bursts"). Too broad: for a policy that DID
 * declare `action_types: ['api']`, it resolved every pending `api` approval in
 * the window — including ones a DIFFERENT policy was holding.
 *
 * matched_policies is JSON-array text; a plain quoted-substring test avoids a
 * ::jsonb cast that would throw on any legacy row holding non-JSON.
 */
export async function listPendingApprovalIdsByPolicy(
  sql: SqlClient,
  orgId: string,
  policyId: string,
  sinceIso: string,
  limit = 500,
): Promise<string[]> {
  if (!policyId) return [];
  const rows = await sql.query(
    `SELECT ar.action_id FROM action_records ar
     JOIN guard_decisions gd
       ON gd.id = ar.guard_decision_id AND gd.org_id = ar.org_id
     WHERE ar.org_id = $1 AND ar.status = 'pending_approval'
       AND ar.created_at::timestamptz >= $3::timestamptz
       AND (ar.approval_expires_at >= NOW()
            OR (ar.approval_expires_at IS NULL AND ar.created_at >= NOW() - interval '24 hours'))
       AND gd.matched_policies IS NOT NULL
       AND position('"' || $2 || '"' in gd.matched_policies) > 0
     ORDER BY ar.created_at ASC
     LIMIT $4`,
    [orgId, policyId, sinceIso, Math.min(Math.max(1, limit), 500)],
  );
  return (rows as Array<{ action_id: string }>).map((r) => r.action_id);
}

export interface PendingApprovalForGrant {
  action_id: string;
  action_type: string;
  risk_score: number;
  context: string | null;
  created_by: string | null;
  approval_expires_at: string | null;
  agent_id: string | null;
  act_content_hash: string | null;
  decision: unknown;
  matched_policies: unknown;
}

function serializedContext(value: unknown): string | null {
  if (value == null) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * One action with everything the grant route needs to decide whether it may be
 * granted away: status, the risk score for the ceiling, the context the shape
 * is derived from, and the guard decision whose matched_policies carry the
 * ungrantable check. getActionSummary returns none of the last three.
 */
export async function getActionForGrant(
  sql: SqlClient,
  orgId: string,
  actionId: string,
): Promise<(PendingApprovalForGrant & { status: string; guard_decision_id: string | null; created_at: string | null }) | null> {
  const rows = await sql`
    SELECT ar.action_id, ar.action_type, ar.status, ar.risk_score, gd.context,
           ar.guard_decision_id, ar.created_by, ar.approval_expires_at, ar.created_at,
           ar.agent_id, ar.act_content_hash, gd.decision, gd.matched_policies
    FROM action_records ar
    LEFT JOIN guard_decisions gd
      ON gd.id = ar.guard_decision_id AND gd.org_id = ar.org_id
    WHERE ar.action_id = ${actionId} AND ar.org_id = ${orgId}
    LIMIT 1
  `;
  const r = rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    action_id: String(r.action_id),
    action_type: String(r.action_type ?? ''),
    status: String(r.status ?? ''),
    risk_score: r.risk_score == null ? NaN : Number(r.risk_score),
    context: serializedContext(r.context),
    guard_decision_id: r.guard_decision_id == null ? null : String(r.guard_decision_id),
    created_by: r.created_by == null ? null : String(r.created_by),
    approval_expires_at: r.approval_expires_at == null ? null : String(r.approval_expires_at),
    created_at: r.created_at == null ? null : String(r.created_at),
    agent_id: r.agent_id == null ? null : String(r.agent_id),
    act_content_hash: r.act_content_hash == null ? null : String(r.act_content_hash),
    decision: r.decision,
    matched_policies: r.matched_policies,
  };
}

/**
 * Pending approvals of one action_type, carrying the fields a grant needs to
 * decide coverage: the context (target + write_paths) and the risk score.
 *
 * SQL bounds the queue scan. The caller uses the guard's exact binding and
 * risk predicates to count covered requests.
 *
 * Overdue rows are excluded on the same predicate as other approval reads: a
 * sweep must never "approve" a request that already ran out of time
 * (roadmap v2.3).
 */
export async function listPendingApprovalsForGrant(
  sql: SqlClient,
  orgId: string,
  actionType: string,
  limit = 200,
): Promise<{ rows: PendingApprovalForGrant[]; truncated: boolean }> {
  if (!actionType) return { rows: [], truncated: false };
  const cap = Math.min(Math.max(1, limit), 200);
  const rows = await sql.query(
    `SELECT ar.action_id, ar.action_type, ar.risk_score, gd.context,
            ar.created_by, ar.approval_expires_at, ar.agent_id, ar.act_content_hash,
            gd.decision, gd.matched_policies, COUNT(*) OVER() AS total_candidates
     FROM action_records ar
     LEFT JOIN guard_decisions gd
       ON gd.id = ar.guard_decision_id AND gd.org_id = ar.org_id
     WHERE ar.org_id = $1 AND ar.status = 'pending_approval'
       AND ar.action_type = $2
       AND (ar.approval_expires_at >= NOW()
            OR (ar.approval_expires_at IS NULL AND ar.created_at >= NOW() - interval '24 hours'))
     ORDER BY ar.created_at ASC
     LIMIT $3`,
    [orgId, actionType, cap],
  );
  const mapped = (rows as Array<Record<string, unknown>>).map((r) => ({
    action_id: String(r.action_id),
    action_type: String(r.action_type),
    risk_score: r.risk_score == null ? NaN : Number(r.risk_score),
    context: serializedContext(r.context),
    created_by: r.created_by == null ? null : String(r.created_by),
    approval_expires_at: r.approval_expires_at == null ? null : String(r.approval_expires_at),
    agent_id: r.agent_id == null ? null : String(r.agent_id),
    act_content_hash: r.act_content_hash == null ? null : String(r.act_content_hash),
    decision: r.decision,
    matched_policies: r.matched_policies,
  }));
  const totalCandidates = Number((rows[0] as Record<string, unknown> | undefined)?.total_candidates);
  return { rows: mapped, truncated: Number.isFinite(totalCandidates) && totalCandidates > cap };
}

/** Atomically re-check source eligibility while persisting its standing grant. */
export async function createApprovalGrant(
  sql: SqlClient,
  orgId: string,
  actionId: string,
  actorId: string,
  data: { id: string; name: string; rules: string },
): Promise<Row | null> {
  const rows = await sql`
    WITH eligible AS (
      SELECT 1 FROM action_records
      WHERE action_id = ${actionId}
        AND org_id = ${orgId}
        AND status = 'pending_approval'
        AND (approval_expires_at >= NOW()
             OR (approval_expires_at IS NULL AND created_at >= NOW() - interval '24 hours'))
        AND (${actorId} = 'operator' OR ${actorId} = 'trial:' || org_id OR created_by IS DISTINCT FROM ${actorId})
      FOR SHARE
    )
    INSERT INTO guard_policies
      (id, org_id, name, policy_type, rules, active, created_by, created_at, updated_at)
    SELECT ${data.id}, ${orgId}, ${data.name}, 'allow_grant', ${data.rules}, 1,
           ${actorId}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    FROM eligible
    ON CONFLICT (org_id, name) DO UPDATE
      SET rules = EXCLUDED.rules, active = 1, created_by = EXCLUDED.created_by,
          updated_at = CURRENT_TIMESTAMP
    WHERE NOT (guard_policies.rules::jsonb ? 'mode')
    RETURNING *
  `;
  if (rows[0]) invalidateGuardPolicyCache(orgId);
  return rows[0] || null;
}

/**
 * Close approved demo holds (app/lib/first-hold.js). No agent is waiting on a
 * demo, so nothing would ever report its outcome and the row would sit in
 * 'running' forever. No-op for every other row: the creating principal, which
 * no request body can set, is matched along with agent id and action type.
 */
export async function settleApprovedDemoHolds(sql: SqlClient, orgId: string): Promise<Row[]> {
  const rows = await sql`
    UPDATE action_records
    SET status = 'completed',
        outcome_status = 'completed',
        outcome_at = NOW(),
        output_summary = ${DEMO_HOLD_OUTPUT},
        timestamp_end = ${new Date().toISOString()},
        updated_at = CURRENT_TIMESTAMP
    WHERE org_id = ${orgId}
      AND created_by = ${DEMO_HOLD_PRINCIPAL}
      AND agent_id = ${DEMO_HOLD_AGENT_ID}
      AND action_type = ${DEMO_HOLD_ACTION_TYPE}
      AND status = 'running'
      AND approved_by IS NOT NULL
    RETURNING *
  `;
  return rows;
}

/** Lock the pending source before minting, then commit its approval with the new grant. */
export async function approveWithScopedGrant(
  sql: SqlClient,
  orgId: string,
  actionId: string,
  actorId: string,
  data: {
    id: string; name: string; rules: string; maxRisk: number;
    binding: { principal_id: string; agent_id: string; action_type: string; act_content_hash: string };
    task: { id: string; revision: string } | null;
  },
): Promise<{ action: Row; policy: Row } | null> {
  assertTransition('pending_approval', 'running', 'user');
  const rows = await sql`
    WITH current_task AS MATERIALIZED (
      SELECT 1 FROM team_tasks t
      WHERE t.org_id = ${orgId} AND t.id = ${data.task?.id ?? null}
        AND t.lead_agent = ${data.binding.agent_id}
        AND t.status IN ('in_progress', 'awaiting_approval')
        AND t.updated_at::text = ${data.task?.revision ?? null}
      FOR SHARE OF t
    ), eligible AS MATERIALIZED (
      SELECT a.action_id, a.org_id, a.approval_expires_at, a.created_at
      FROM action_records a
      WHERE action_id = ${actionId}
        AND org_id = ${orgId}
        AND status = 'pending_approval'
        AND risk_score < ${data.maxRisk}
        AND created_by = ${data.binding.principal_id}
        AND agent_id = ${data.binding.agent_id}
        AND action_type = ${data.binding.action_type}
        AND act_content_hash = ${data.binding.act_content_hash}
        AND (${data.task?.id ?? null}::text IS NULL OR EXISTS (SELECT 1 FROM current_task))
        AND created_by IS DISTINCT FROM ${actorId}
      FOR UPDATE OF a
    ), decision_clock AS MATERIALIZED (
      SELECT eligible.*, clock_timestamp() AS approved_at FROM eligible
    ), inserted_grant AS (
      INSERT INTO guard_policies
        (id, org_id, name, policy_type, rules, active, created_by, created_at, updated_at)
      SELECT ${data.id}, org_id, ${data.name}, 'allow_grant', ${data.rules}, 1,
             ${actorId}, approved_at, approved_at
      FROM decision_clock
      WHERE approval_expires_at >= approved_at
         OR (approval_expires_at IS NULL AND created_at >= approved_at - interval '24 hours')
      ON CONFLICT (org_id, name) DO NOTHING
      RETURNING *
    ), approved_source AS (
      UPDATE action_records a
      SET status = 'running', error_message = NULL,
          approved_by = ${actorId}, approved_at = source.approved_at,
          reasoning = COALESCE(a.reasoning, '') || '

[HITL Decision: ALLOW by ' || ${actorId} || ']'
      FROM decision_clock source, inserted_grant grant_row
      WHERE a.action_id = source.action_id AND a.org_id = source.org_id
        AND a.org_id = grant_row.org_id
      RETURNING a.*
    )
    SELECT row_to_json(a) AS action, row_to_json(g) AS policy
    FROM approved_source a, inserted_grant g
  `;
  if (!rows[0]) return null;
  invalidateGuardPolicyCache(orgId);
  return rows[0] as { action: Row; policy: Row };
}
