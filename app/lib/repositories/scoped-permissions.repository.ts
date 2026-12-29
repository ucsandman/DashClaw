import type { GuardSql } from '../guard/types';
import type { TaskRevision } from '../guard/scoped-permissions';

export async function getActivePermissionTask(
  sql: GuardSql,
  orgId: string,
  taskId: string,
  agentId: string,
): Promise<TaskRevision | null> {
  const [row] = await sql`
    SELECT id, updated_at::text AS revision FROM team_tasks
    WHERE id = ${taskId} AND org_id = ${orgId} AND lead_agent = ${agentId}
      AND status IN ('in_progress', 'awaiting_approval')
  `;
  return typeof row?.id === 'string' && typeof row.revision === 'string'
    ? { id: row.id, revision: row.revision }
    : null;
}
