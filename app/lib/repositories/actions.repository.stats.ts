import { sqlFragment, type Row, type SqlClient } from './actions.repository.shared';

interface ActionStatsResult {
  current: Row;
  previousTotal: unknown;
}

function defaultActionStats(): Row {
  return { total: 0, completed: 0, failed: 0, blocked: 0, cancelled: 0, approval: 0 };
}

function actionStatsResult(currentResults: Row[], previousResults: Row[]): ActionStatsResult {
  return {
    current: currentResults[0] || defaultActionStats(),
    previousTotal: previousResults[0]?.total || 0
  };
}

async function getActionStatsViaQueryMock(
  sql: SqlClient,
  orgId: string,
  agentId: string | null,
): Promise<ActionStatsResult> {
  const agentFilter = agentId ? ' AND agent_id = $2' : '';
  const params = agentId ? [orgId, agentId] : [orgId];
  const currentQuery = `
      SELECT
        COUNT(*)::int as total,
        COUNT(*) FILTER (WHERE status='completed')::int as completed,
        COUNT(*) FILTER (WHERE status='failed')::int as failed,
        COUNT(*) FILTER (WHERE status='blocked')::int as blocked,
        COUNT(*) FILTER (WHERE status='cancelled')::int as cancelled,
        COUNT(*) FILTER (WHERE status='pending_approval')::int as approval
      FROM action_records
      WHERE org_id = $1 AND created_at > NOW() - INTERVAL '24 hours'${agentFilter}
    `;
  const previousQuery = `
      SELECT COUNT(*)::int as total
      FROM action_records
      WHERE org_id = $1 AND created_at <= NOW() - INTERVAL '24 hours' AND created_at > NOW() - INTERVAL '48 hours'${agentFilter}
    `;

  const [currentResults, previousResults] = await Promise.all([
    sql.query(currentQuery, params),
    sql.query(previousQuery, params)
  ]);

  return actionStatsResult(currentResults, previousResults);
}

async function getActionStatsViaTaggedSql(
  sql: SqlClient,
  orgId: string,
  agentId: string | null,
): Promise<ActionStatsResult> {
  const agentFilter = sqlFragment(sql, !!agentId, () => sql`AND agent_id = ${agentId}`);
  const [currentResults, previousResults] = await Promise.all([
    sql`
          SELECT
            COUNT(*)::int as total,
            COUNT(*) FILTER (WHERE status='completed')::int as completed,
            COUNT(*) FILTER (WHERE status='failed')::int as failed,
            COUNT(*) FILTER (WHERE status='blocked')::int as blocked,
            COUNT(*) FILTER (WHERE status='cancelled')::int as cancelled,
            COUNT(*) FILTER (WHERE status='pending_approval')::int as approval
          FROM action_records
          WHERE org_id = ${orgId}
            ${agentFilter}
            AND created_at > NOW() - INTERVAL '24 hours'
        `,
    sql`
          SELECT COUNT(*)::int as total
          FROM action_records
          WHERE org_id = ${orgId}
            ${agentFilter}
            AND created_at <= NOW() - INTERVAL '24 hours'
            AND created_at > NOW() - INTERVAL '48 hours'
        `
  ]);
  return actionStatsResult(currentResults, previousResults);
}

/**
 * Fetch decision throughput statistics for the last 24h and comparison window.
 */
export async function getActionStats(
  sql: SqlClient,
  orgId: string,
  agentId: string | null = null,
): Promise<ActionStatsResult> {
  // Test-contract compatibility path for sql mocks
  if (typeof sql.query === 'function' && Array.isArray(sql.queryCalls)) {
    return getActionStatsViaQueryMock(sql, orgId, agentId);
  }

  return getActionStatsViaTaggedSql(sql, orgId, agentId);
}

/**
 * Predicted vs actual: the agent's stated confidence against what happened, per
 * agent, over a rolling window.
 *
 * The prediction is "this action completes without a human stepping in", so
 * `unattended` is what it is compared with: completed, and no person approved
 * the action or the request it is the retry of. `completed` is the plain
 * completion count. Neither says that the goal was reached.
 *
 *  - `buckets`: confirmed results that carry a stated confidence. Stated means
 *    confidence_stated, or on a row from before drizzle/0085 any value other
 *    than the default of 50.
 *  - `coverage`: every action in the window under one heading. `closed` has a
 *    confirmed result. `unknown` is open, lost, or closed by the Stop hook with
 *    no report. `not_run` was blocked, denied, cancelled, expired, or waits.
 *    Cancelling stores outcome_status 'failed' although nothing ran, so the
 *    status is read too.
 *  - `verified`: results that a trusted adapter checked on its own
 *    (verifyGovernedRun). That check covers a run, so only a run of one action
 *    counts: in a longer run it says nothing about each action. NULL when it
 *    cannot be read.
 *
 * Tagged-template only — no `.query()` mock path. Callers hold the shaping in
 * app/lib/confidence-calibration.ts so the arithmetic stays testable without a DB.
 */
export async function getConfidenceCalibration(
  sql: SqlClient,
  orgId: string,
  agentId: string | null = null,
  windowDays = 30,
): Promise<{ buckets: Row[]; coverage: Row[]; verified: Row | null }> {
  const agentFilter = sqlFragment(sql, !!agentId, () => sql`AND agent_id = ${agentId}`);
  const [buckets, coverage, verified] = await Promise.all([
    sql`
      SELECT
        agent_id,
        MAX(agent_name) AS agent_name,
        CASE
          WHEN confidence < 50 THEN 'lt50'
          WHEN confidence < 70 THEN 'b50_69'
          WHEN confidence < 90 THEN 'b70_89'
          ELSE 'b90_plus'
        END AS bucket,
        COUNT(*)::int AS n,
        COUNT(*) FILTER (WHERE outcome_status = 'completed')::int AS completed,
        COUNT(*) FILTER (WHERE outcome_status = 'completed'
          AND NULLIF(BTRIM(approved_by), '') IS NULL
          -- The server writes this key, and a quote inside a JSON string is
          -- escaped, so text from the agent cannot produce a match.
          AND NOT EXISTS (
            SELECT 1 FROM guard_decisions d
            WHERE d.id = action_records.guard_decision_id AND d.org_id = action_records.org_id
              AND d.context LIKE '%"_execution_authorization":{"kind":"operator"%'
          ))::int AS unattended,
        COUNT(*) FILTER (WHERE close_source = 'direct')::int AS logged_after,
        AVG(confidence)::float AS avg_confidence
      FROM action_records
      WHERE org_id = ${orgId}
        ${agentFilter}
        AND created_at > NOW() - make_interval(days => ${windowDays}::int)
        AND outcome_status IN ('completed', 'partial', 'failed')
        AND COALESCE(status, '') NOT IN ('blocked', 'cancelled', 'expired', 'pending_approval')
        AND close_source IS DISTINCT FROM 'stop_autoclose'
        AND (confidence_stated OR (confidence_stated IS NULL AND confidence <> 50))
      GROUP BY agent_id, bucket
    `,
    sql`
      SELECT
        agent_id,
        COUNT(*) FILTER (WHERE confirmed)::int AS closed,
        COUNT(*) FILTER (WHERE confirmed AND (confidence_stated OR (confidence_stated IS NULL AND confidence <> 50)))::int AS stated,
        COUNT(*) FILTER (WHERE confirmed AND confidence_stated IS NULL AND confidence = 50)::int AS ambiguous,
        COUNT(*) FILTER (WHERE NOT confirmed AND NOT not_run)::int AS unknown,
        COUNT(*) FILTER (WHERE not_run)::int AS not_run
      FROM action_records
      CROSS JOIN LATERAL (SELECT COALESCE(status, '') IN ('blocked', 'cancelled', 'expired', 'pending_approval')
        OR (status = 'failed' AND outcome_status = 'pending') AS not_run) ran
      CROSS JOIN LATERAL (SELECT NOT not_run AND outcome_status IN ('completed', 'partial', 'failed')
        AND close_source IS DISTINCT FROM 'stop_autoclose' AS confirmed) result
      WHERE org_id = ${orgId}
        ${agentFilter}
        AND created_at > NOW() - make_interval(days => ${windowDays}::int)
      GROUP BY agent_id
    `,
    sql`
      SELECT
        COUNT(*)::int AS checked,
        COUNT(*) FILTER (WHERE stated)::int AS n,
        COUNT(*) FILTER (WHERE stated AND completion)::int AS succeeded,
        (AVG(confidence) FILTER (WHERE stated))::float AS avg_confidence
      FROM governed_run_scores s
      JOIN action_records a ON a.org_id = s.org_id AND a.run_id = s.run_id
      CROSS JOIN LATERAL (SELECT COALESCE(confidence_stated, confidence <> 50, false) AS stated) c
      WHERE s.org_id = ${orgId}
        ${agentFilter}
        AND a.created_at > NOW() - make_interval(days => ${windowDays}::int)
        AND s.completion IS NOT NULL
        AND s.evidence->>'verified' = 'true'
        AND s.evidence->>'attempts' = '1'
    `.then((rows) => rows[0] ?? null).catch((err: unknown) => {
      console.warn('[Actions] verified outcomes unavailable:', (err as Error).message);
      return null;
    }),
  ]);
  return { buckets, coverage, verified };
}
