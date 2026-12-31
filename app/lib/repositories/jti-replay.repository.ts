/**
 * JWT replay-protection store (Phase 2b).
 *
 * Design by @piiiico in issue #120. Storage is Postgres (the canonical
 * DashClaw database); the JtiStore interface from the issue collapses to
 * a single repository because we don't need a pluggable backend at this
 * scale.
 *
 * Atomicity: the composite PK (issuer, jti) plus `ON CONFLICT DO NOTHING
 * RETURNING jti` gives us race-free check-and-record in a single round
 * trip — two concurrent invocations with the same jti can both attempt
 * the insert; exactly one returns a row, the other gets an empty result.
 */

import type { SqlTag } from '../types/db';

// Sweep on ~1% of writes so the table stays bounded under steady-state
// load without depending on the GitHub Actions cron firing. The cron at
// /api/cron/jti-sweep is the belt-and-suspenders for low-traffic periods.
const SWEEP_PROBABILITY = 0.01;

// Cap on the jti claim length we'll persist. RFC 7519 leaves jti format
// unspecified — UUIDs are ~36 chars, opaque random ~64. 1024 is a generous
// upper bound that catches a misconfigured / hostile issuer that emits
// arbitrary-length values to bloat the store. Caller treats overflow as
// `not_present` (same fail-soft path as a missing jti claim).
const MAX_JTI_LENGTH = 1024;

type CheckAndRecordResult = 'unique' | 'replayed' | 'unavailable';

let _tableChecked = false;
async function ensureTable(sql: SqlTag): Promise<void> {
  if (_tableChecked) return;
  await sql`
    CREATE TABLE IF NOT EXISTS jwt_replay_log (
      issuer     TEXT   NOT NULL,
      jti        TEXT   NOT NULL,
      expires_at BIGINT NOT NULL,
      seen_at    BIGINT NOT NULL,
      agent_id   TEXT,
      PRIMARY KEY (issuer, jti)
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_jwt_replay_log_expires ON jwt_replay_log(expires_at)`;
  _tableChecked = true;
}

/**
 * Atomic "insert if not present" against the replay log. Returns one of:
 *   - 'unique'      first time this (issuer, jti) was seen
 *   - 'replayed'    already seen — caller should treat the token as captured
 *   - 'unavailable' DB unreachable (best_effort default still proceeds;
 *                   required mode fails the guard)
 *
 * Caller MUST have already validated the token signature; this function
 * does not verify anything — it only records and detects duplicates.
 */
export async function checkAndRecord(
  sql: SqlTag,
  { jti, issuer, expiresAt, agentId }: { jti: string; issuer: string; expiresAt: number; agentId?: string | null },
): Promise<CheckAndRecordResult> {
  if (!jti || !issuer || typeof expiresAt !== 'number') {
    const err = Object.assign(new Error('checkAndRecord: jti, issuer, expiresAt are required'), { code: 'INVALID_INPUT' });
    throw err;
  }
  // Reject oversized jti before hitting Postgres — TEXT is unbounded server-
  // side, so without this guard a malicious IdP could persist multi-MB rows.
  // Caller (route.js) maps OVERSIZED_JTI to 'not_present' so the verified
  // token still reaches the guard, just without replay-store accounting.
  if (jti.length > MAX_JTI_LENGTH) {
    const err = Object.assign(new Error(`checkAndRecord: jti exceeds ${MAX_JTI_LENGTH} chars (got ${jti.length})`), { code: 'OVERSIZED_JTI' });
    throw err;
  }

  try {
    await ensureTable(sql);
    const seenAt = Math.floor(Date.now() / 1000);
    const rows = await sql`
      INSERT INTO jwt_replay_log (issuer, jti, expires_at, seen_at, agent_id)
      VALUES (${issuer}, ${jti}, ${expiresAt}, ${seenAt}, ${agentId ?? null})
      ON CONFLICT (issuer, jti) DO NOTHING
      RETURNING jti
    `;

    // Probabilistic in-line sweep keeps the table bounded without a cron
    // dependency. Fire-and-forget — sweep failure must never block the
    // verification flow.
    if (Math.random() < SWEEP_PROBABILITY) {
      void sql`DELETE FROM jwt_replay_log WHERE expires_at < ${seenAt}`.catch((err) => {
        console.warn('[jti-replay] probabilistic sweep failed:', err?.message);
      });
    }

    return rows.length === 1 ? 'unique' : 'replayed';
  } catch (err) {
    console.warn('[jti-replay] store unavailable:', (err as Error)?.message || err);
    return 'unavailable';
  }
}

/** Take one entry back out, for a request that was recorded and then decided nothing. */
export async function forgetRecorded(sql: SqlTag, { jti, issuer }: { jti: string; issuer: string }): Promise<void> {
  await sql`DELETE FROM jwt_replay_log WHERE issuer = ${issuer} AND jti = ${jti}`;
}

/**
 * Delete every row whose expires_at has passed. Returns the count.
 * Called by the /api/cron/jti-sweep endpoint on its 5-minute schedule.
 * Safe to run concurrently — DELETE … WHERE is idempotent.
 */
export async function sweep(sql: SqlTag): Promise<number> {
  await ensureTable(sql);
  const now = Math.floor(Date.now() / 1000);
  // RETURNING 1 instead of RETURNING jti — after an extended cron outage the
  // table can hold millions of expired rows; shipping all jti strings over
  // the wire just to discard them is wasteful. The 1-byte sentinel keeps
  // the deleted.length count without the network cost.
  const deleted = await sql`
    DELETE FROM jwt_replay_log
    WHERE expires_at < ${now}
    RETURNING 1
  `;
  return deleted.length;
}

/**
 * Reset the module-level cache. Test-only; never call in production.
 * @internal
 */
export function _resetCacheForTesting(): void {
  _tableChecked = false;
}
