import { SYNTHETIC_AGENT_LIKE_PATTERNS, SYNTHETIC_ACTION_TYPE_LIKE_PATTERNS } from '../synthetic-agents';
import type { Row, SqlClient } from './actions.repository.shared';
import { getGuardContextsByIds } from './actions.repository.create';

/**
 * Fetch historical actions for policy simulation.
 */
/**
 * A Neon HTTP driver batches its delete statements into one atomic
 * `.transaction()` call so a mid-sequence failure can't tear the audit trail
 * (children gone, action_records rows still present and visible to a
 * concurrent reader). The local/self-host `postgres`-package driver
 * (app/lib/db.ts) exposes no such primitive on the `SqlClient` surface this
 * repository is written against, so it's detected at call time and, when
 * absent, falls back to the original sequential order — which is already
 * children-first/parent-last, so a partial failure there leaves a
 * child-less parent (recoverable by re-running the same filter/id list)
 * rather than an orphaned child.
 */
type TxnQuery = {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<Row[]>;
  query: (text: string, params?: unknown[]) => Promise<Row[]>;
};
type TransactableSql = SqlClient & {
  transaction?: (fn: (txn: TxnQuery) => Array<Promise<Row[]>>) => Promise<Row[][]>;
};

/**
 * Delete actions by a list of specific action IDs, including related loops and assumptions.
 *
 * The sent approval messages and their one time tokens go too. A caller may
 * choose its own action id, so without this an old message could answer a new
 * request that was given the id of a deleted one.
 */
export async function deleteActionsByIds(sql: SqlClient, orgId: string, idList: string[]): Promise<Row[]> {
  const txSql = sql as TransactableSql;
  if (typeof txSql.transaction === 'function') {
    const results = await txSql.transaction((txn) => [
      txn`DELETE FROM open_loops WHERE action_id = ANY(${idList}) AND org_id = ${orgId}`,
      txn`DELETE FROM assumptions WHERE action_id = ANY(${idList}) AND org_id = ${orgId}`,
      txn`DELETE FROM approval_channel_tokens WHERE action_id = ANY(${idList}) AND org_id = ${orgId}`,
      txn`DELETE FROM approval_notifications WHERE action_id = ANY(${idList}) AND org_id = ${orgId}`,
      txn`DELETE FROM action_records WHERE action_id = ANY(${idList}) AND org_id = ${orgId} RETURNING action_id`,
    ]);
    return results[4] ?? [];
  }
  await sql`DELETE FROM open_loops WHERE action_id = ANY(${idList}) AND org_id = ${orgId}`;
  await sql`DELETE FROM assumptions WHERE action_id = ANY(${idList}) AND org_id = ${orgId}`;
  await sql`DELETE FROM approval_channel_tokens WHERE action_id = ANY(${idList}) AND org_id = ${orgId}`;
  await sql`DELETE FROM approval_notifications WHERE action_id = ANY(${idList}) AND org_id = ${orgId}`;
  return sql`DELETE FROM action_records WHERE action_id = ANY(${idList}) AND org_id = ${orgId} RETURNING action_id`;
}

type ActionDeleteFilter = {
  before?: string | null; agentId?: string | null; status?: string | null;
  agentIds?: string[] | null; synthetic?: boolean;
};

/**
 * One WHERE builder shared by the filtered-delete read (audit target set) and
 * the delete itself, so the two can never diverge on filter semantics.
 */
function buildActionFilterWhere(orgId: string, { before, agentId, status, agentIds, synthetic }: ActionDeleteFilter): { where: string; params: unknown[] } {
  const conditions = ['org_id = $1'];
  const params: unknown[] = [orgId];
  let paramIdx = 2;
  if (before) {
    conditions.push(`timestamp_start::timestamptz < $${paramIdx++}::timestamptz`);
    params.push(before);
  }
  if (agentId) {
    conditions.push(`agent_id = $${paramIdx++}`);
    params.push(agentId);
  }
  if (status) {
    conditions.push(`status = $${paramIdx++}`);
    params.push(status);
  }
  if (agentIds && agentIds.length > 0) {
    conditions.push(`agent_id = ANY($${paramIdx++})`);
    params.push(agentIds);
  }
  if (synthetic) {
    // Test traffic: agent-name families OR synthetic action-type families
    // (some liveproof.* rows ride real agent ids).
    conditions.push(`(agent_id LIKE ANY($${paramIdx}) OR action_type LIKE ANY($${paramIdx + 1}))`);
    params.push(SYNTHETIC_AGENT_LIKE_PATTERNS, SYNTHETIC_ACTION_TYPE_LIKE_PATTERNS);
    paramIdx += 2;
  }
  return { where: `WHERE ${conditions.join(' AND ')}`, params };
}

/**
 * Resolve the action_ids a filtered bulk delete would remove, so the erasure
 * audit row can be written (and awaited) BEFORE any row is deleted. Mirrors
 * the filter semantics of DELETE /api/actions exactly.
 */
export async function listActionIdsByFilter(
  sql: SqlClient,
  orgId: string,
  filter: ActionDeleteFilter,
  limit?: number,
): Promise<string[]> {
  const { where, params } = buildActionFilterWhere(orgId, filter);
  const limitClause = Number.isInteger(limit) && (limit as number) > 0 ? ` LIMIT ${limit}` : '';
  const rows = await sql.query(
    `SELECT action_id FROM action_records ${where}${limitClause}`,
    params
  );
  return rows.map((r: Row) => String(r.action_id));
}

/**
 * Filtered bulk delete mirroring DELETE /api/actions semantics: related rows
 * go first (loops, assumptions, approval messages and their tokens), then the
 * action rows themselves.
 * Uses the same WHERE builder as listActionIdsByFilter, so the write-ahead
 * audit's target set and the deletion always agree on what the filter means.
 */
export async function deleteActionsByFilter(sql: SqlClient, orgId: string, filter: ActionDeleteFilter): Promise<Row[]> {
  const { where, params } = buildActionFilterWhere(orgId, filter);
  const statements = [
    ...['open_loops', 'assumptions', 'approval_channel_tokens', 'approval_notifications'].map((table) => (
      `DELETE FROM ${table} WHERE org_id = $1 AND action_id IN (SELECT action_id FROM action_records ${where})`
    )),
    `DELETE FROM action_records ${where} RETURNING action_id`,
  ];
  const txSql = sql as TransactableSql;
  if (typeof txSql.transaction === 'function') {
    const results = await txSql.transaction((txn) => statements.map((statement) => txn.query(statement, params)));
    return results[statements.length - 1] ?? [];
  }
  let deleted: Row[] = [];
  for (const statement of statements) deleted = await sql.query(statement, params);
  return deleted;
}

/**
 * Fetch historical actions for policy simulation.
 */
export async function listActionsForSimulation(
  sql: SqlClient,
  orgId: string,
  days: number | string = 7,
  limit: number | string = 200,
): Promise<Row[]> {
  const actions = await sql`
    SELECT action_id, agent_id, agent_name, action_type, declared_goal, risk_score,
           systems_touched, reversible, timestamp_start, status, guard_decision_id
    FROM action_records
    WHERE org_id = ${orgId}
      AND timestamp_start::timestamptz > NOW() - INTERVAL '1 day' * ${parseInt(days as string, 10)}
    ORDER BY timestamp_start DESC
    LIMIT ${parseInt(limit as string, 10)}
  `;
  // Replay the original server classification, not the potentially truncated
  // agent goal. Batch the exact same-org guard IDs; never return raw context.
  const ids = actions.flatMap((a) => typeof a.guard_decision_id === 'string' ? [a.guard_decision_id] : []);
  const contexts = await getGuardContextsByIds(sql, orgId, ids).catch(() => new Map<string, Record<string, unknown>>());
  return actions.map((a) => {
    const context = typeof a.guard_decision_id === 'string' ? contexts.get(a.guard_decision_id) : undefined;
    const flags = context?.evidence_flags;
    if (!Array.isArray(flags) || !flags.every((f) => typeof f === 'string')) return a;
    const types = context?.evidence_action_types;
    const implied = context?.evidence_implied_types;
    return {
      ...a,
      evidence_flags: flags,
      ...(Array.isArray(types) && types.every((t) => typeof t === 'string') ? { evidence_action_types: types } : {}),
      ...(Array.isArray(implied) && implied.every((t) => typeof t === 'string') ? { evidence_implied_types: implied } : {}),
      ...(typeof context?.declared_action_type === 'string' ? { declared_action_type: context.declared_action_type } : {}),
    };
  });
}
