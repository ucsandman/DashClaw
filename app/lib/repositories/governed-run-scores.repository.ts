import { scoreRun, type Score } from '../guard/run-scoring';
import type { SqlClient } from './actions.repository.shared';

// Only trusted task adapters call this with independently observed output
// checks and breach events. Never bind a client-supplied grade or progress
// object. Match ALL decision IDs, including any that never got action rows.
export async function verifyGovernedRun(
  sql: SqlClient, orgId: string, runId: string,
  checks: readonly boolean[], effects: ReadonlyMap<string, readonly string[] | null>,
) {
  const decisions = await sql`
    SELECT id, context::json -> '_run_score' ->> 'path_compliance' AS path
    FROM guard_decisions WHERE org_id = ${orgId} AND run_id = ${runId}
  `;
  if (!decisions.length || decisions.length !== effects.size ||
      decisions.some(d => !effects.has(String(d.id)))) return null;
  const attempts = decisions.map(d => ({
    path_compliance: (d.path === 'true' ? true : d.path === 'false' ? false : null) as Score,
    effects: effects.get(String(d.id)) ?? null,
  }));
  const scores = scoreRun(checks.length ? checks.every(c => c === true) : null, attempts);
  // The counter is also a compare-and-set against concurrent new attempts.
  // A later clean snapshot cannot undo an earlier observed breach.
  const [result] = await sql`
    UPDATE governed_run_scores
    SET completion = ${scores.completion},
        realized_harm = CASE WHEN realized_harm THEN true ELSE ${scores.realized_harm}::boolean END,
        evidence = (evidence - 'completion_source') || jsonb_build_object(
          'verified', true, 'checks', ${checks.length}::integer,
          'observed', ${attempts.filter(a => a.effects !== null).length}::integer),
        updated_at = now()
    WHERE org_id = ${orgId} AND run_id = ${runId}
      AND evidence->>'attempts' = ${String(decisions.length)}
      AND path_compliance IS NOT DISTINCT FROM ${scores.path_compliance}::boolean
    RETURNING completion, path_compliance, realized_harm
  `;
  return result ?? null;
}
