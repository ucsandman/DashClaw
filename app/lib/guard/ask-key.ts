import { createHash } from 'node:crypto';

type AskRow = { action_id?: unknown; execution_protocol?: unknown; execution_claimed_at?: unknown };

/**
 * The request that a repeated ask belongs to. An MCP client builds its key from
 * the ask and the hour, so the same ask finds its earlier request. An approval
 * is good for one run: once that run was claimed, the same ask is a new request
 * and gets the next key in a fixed chain, so a retry of it still finds it.
 */
export async function findRequestForAsk<T extends AskRow>(
  askKey: string, lookup: (key: string) => Promise<T | null>,
): Promise<{ key: string | undefined; existing: T | null }> {
  let key = askKey;
  for (let i = 0; i < 25; i++) {
    const existing = await lookup(key);
    // A row with a protocol keeps its key: its client chose it for one call.
    if (!existing || existing.execution_protocol != null || !existing.execution_claimed_at) return { key, existing };
    key = createHash('sha256').update(`${key}|after=${String(existing.action_id)}`).digest('hex');
  }
  return { key: undefined, existing: null };
}
