import { createHash } from 'node:crypto';

type AskRow = Record<string, unknown>;

/** True when the run of an approved record without a protocol was claimed, or the record is closed. */
export function approvedRunIsOver(row: AskRow): boolean {
  return Boolean(row.execution_claimed_at || row.approval_grant_used_at)
    || (Boolean(row.approved_by) && (row.status !== 'running' || (row.outcome_status ?? 'pending') !== 'pending'));
}

/**
 * The request that a repeated ask belongs to. An MCP client builds its key from
 * the ask and the hour, so the same ask finds its earlier request. When that
 * request cannot answer this ask (`fits` is false: its one run is over, or it
 * is somebody else's), the ask is a new request. It gets the next key in a fixed
 * chain, so a retry of it still finds it.
 */
export async function findRequestForAsk<T extends AskRow>(
  askKey: string, found: T | null, lookup: (key: string) => Promise<T | null>, fits: (row: T) => boolean,
): Promise<{ key: string | undefined; existing: T | null }> {
  let key = askKey;
  let existing = found;
  for (let i = 0; i < 25; i++) {
    // A row with a protocol keeps its key: its client chose it for one call.
    if (!existing || existing.execution_protocol != null || fits(existing)) return { key, existing };
    key = createHash('sha256').update(`${key}|after=${String(existing.action_id)}`).digest('hex');
    existing = await lookup(key);
  }
  return { key: undefined, existing: null };
}
