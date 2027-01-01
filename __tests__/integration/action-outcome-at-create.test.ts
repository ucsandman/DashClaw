/**
 * Real PostgreSQL coverage for records created already finished: the stored
 * outcome, the outcome filter over rows stored before the fix, and Predicted vs
 * actual. The column default and the CASE expressions exist only in the
 * database, so a mocked driver cannot prove them. Runs on both drivers the app
 * supports, each picked by the app's own getSql() (see jsonb-encoding.test.ts).
 *
 * Needs a migrated database. Every row belongs to an org made for this run and
 * is deleted at the end.
 *
 * PowerShell: $env:INTEGRATION_DATABASE_URL = 'postgresql://...'; npx vitest run __tests__/integration/action-outcome-at-create.test.ts
 */
import { randomUUID } from 'node:crypto';
import { neonConfig } from '@neondatabase/serverless';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSql } from '../../app/lib/db';
import {
  createActionRecord, getActionOutcome, getConfidenceCalibration, listActions, setActionOutcome, sweepLostOutcomesForOrg,
} from '../../app/lib/repositories/actions.repository';
import type { SqlTag } from '../../app/lib/types/db';
import { startNeonHttpProxy } from '../fixtures/neon-http-proxy';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
type AppGlobal = { __dashclaw_sql?: { end?: (opts?: unknown) => Promise<unknown> } };

describe.runIf(Boolean(DATABASE_URL)).each(['postgres', 'neon'])('records created already finished, on the %s driver', (driver) => {
  const run = randomUUID().replaceAll('-', '').slice(0, 12);
  const org = `org_outcome_${run}`;
  let db: ReturnType<typeof postgres>;
  let sql: SqlTag;
  let proxy: Awaited<ReturnType<typeof startNeonHttpProxy>> | undefined;
  let previousEndpoint: typeof neonConfig.fetchEndpoint;

  const record = (suffix: string, actionStatus: string, data: Record<string, unknown> = {}) => createActionRecord(sql, {
    orgId: org,
    action_id: `act_${run}_${suffix}`,
    data: { agent_id: 'agent_a', action_type: 'research', declared_goal: 'read the docs', ...data },
    actionStatus,
    signature: null,
    verified: false,
    timestamp_start: new Date().toISOString(),
  });

  beforeAll(async () => {
    db = postgres(DATABASE_URL!, { max: 1 });
    vi.stubEnv('DATABASE_URL', DATABASE_URL!);
    vi.stubEnv('DASHCLAW_DB_DRIVER', driver);
    if (driver === 'neon') {
      proxy = await startNeonHttpProxy(DATABASE_URL!);
      previousEndpoint = neonConfig.fetchEndpoint;
      neonConfig.fetchEndpoint = proxy.endpoint;
    }
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    sql = getSql();
    await db`INSERT INTO organizations (id, name, slug) VALUES (${org}, 'outcome fixture', ${org})`;
  });

  afterAll(async () => {
    await db`DELETE FROM action_records WHERE org_id = ${org}`;
    await db`DELETE FROM usage_rollups WHERE org_id = ${org}`.catch(() => {});
    await db`DELETE FROM organizations WHERE id = ${org}`;
    await (globalThis as AppGlobal).__dashclaw_sql?.end?.({ timeout: 5 });
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    if (proxy) {
      neonConfig.fetchEndpoint = previousEndpoint;
      await proxy.close();
    }
    await db.end({ timeout: 5 });
    vi.unstubAllEnvs();
  });

  it('stores the outcome, its time and an end, but no duration', async () => {
    const row = await record('done', 'completed');
    expect(row).toMatchObject({ status: 'completed', outcome_status: 'completed', duration_ms: null });
    expect(row?.outcome_at).toBeTruthy();
    expect(row?.timestamp_end).toBeTruthy();
    expect(await getActionOutcome(sql, org, `act_${run}_done`)).toMatchObject({ status: 'completed' });
  });

  it('keeps a running record open for its one outcome report, and a finished one closed', async () => {
    const running = await record('running', 'running');
    expect(running).toMatchObject({ outcome_status: 'pending', outcome_at: null, timestamp_end: null });
    expect((await setActionOutcome(sql, org, `act_${run}_running`, { status: 'completed' })).ok).toBe(true);
    expect(await setActionOutcome(sql, org, `act_${run}_done`, { status: 'failed', error_message: 'late' }))
      .toEqual({ ok: false, reason: 'conflict', current_status: 'completed' });
  });

  it('counts a finished record with a stated confidence in Predicted vs actual, and leaves 50 out', async () => {
    await record('sure', 'completed', { agent_id: 'agent_b', confidence: 90 });
    await record('unsure', 'failed', { agent_id: 'agent_b', confidence: 92 });
    await record('unstated', 'completed', { agent_id: 'agent_b' });
    const { buckets, coverage } = await getConfidenceCalibration(sql, org, 'agent_b');
    expect(buckets).toEqual([expect.objectContaining({ bucket: 'b90_plus', n: 2, completed: 1, avg_confidence: 91 })]);
    expect(coverage).toEqual([expect.objectContaining({ closed: 3, stated: 2 })]);
  });

  it('filters rows stored before the fix by the outcome they report', async () => {
    await record('old', 'completed', { agent_id: 'agent_c' });
    await db`UPDATE action_records SET outcome_status = 'pending', outcome_at = NULL WHERE action_id = ${`act_${run}_old`}`;
    const completed = await listActions(sql, org, { agent_id: 'agent_c', outcome_status: 'completed' });
    expect(completed.total).toBe(1);
    expect(completed.actions[0]?.outcome_status).toBe('completed');
    expect((await listActions(sql, org, { agent_id: 'agent_c', outcome_status: 'pending' })).total).toBe(0);
  });

  it('times the lost-outcome sweep of an approved action from its approval, and leaves waiting requests alone', async () => {
    // Every row was asked for two days ago. `hours` are hours before now.
    type Seed = { status?: string; approved?: number; claimed?: number; used?: number; act?: string | null; protocol?: number | null };
    const seeds: Record<string, Seed> = {
      waiting: { status: 'pending_approval' },
      ran_out: { status: 'expired' },
      approved_not_picked_up: { approved: 1 },
      approved_for_a_cooperative_agent: { approved: 1, protocol: null, act: null },
      picked_up_by_a_cooperative_agent: { approved: 3, claimed: 2, used: 2, protocol: null },
      cooperative_agent_silent_for_a_day: { approved: 30, claimed: 25, used: 25, protocol: null },
      just_picked_up: { approved: 20, claimed: 0 },
      never_approved: {},
      approved_too_long_ago: { approved: 25 },
      approved_without_an_act: { approved: 1, act: null },
      picked_up_and_silent: { approved: 2, claimed: 1 },
      used_by_a_retry: { approved: 2, used: 1 },
    };
    const ago = (hours?: number) => (hours === undefined ? null : new Date(Date.now() - hours * 3_600_000 - 60_000).toISOString());
    for (const [name, seed] of Object.entries(seeds)) {
      const id = `act_${run}_sweep_${name}`;
      await record(`sweep_${name}`, 'pending_approval', { agent_id: 'agent_d' });
      await db`
        UPDATE action_records SET created_at = NOW() - interval '2 days', status = ${seed.status ?? 'running'},
          approved_by = ${seed.approved === undefined ? null : 'operator'},
          approved_at = (${ago(seed.approved)}::text)::timestamptz,
          execution_claimed_at = (${ago(seed.claimed)}::text)::timestamptz,
          approval_grant_used_at = (${ago(seed.used)}::text)::timestamptz,
          act_content_hash = ${seed.act === undefined ? 'hash' : seed.act},
          execution_protocol = ${seed.protocol === undefined ? 1 : seed.protocol}
        WHERE action_id = ${id}`;
    }
    const swept = (await sweepLostOutcomesForOrg(sql, org, 15))
      .map((row) => String(row.action_id)).filter((id) => id.includes('_sweep_')).map((id) => id.split('_sweep_')[1]);
    expect(swept.sort()).toEqual([
      'approved_too_long_ago', 'approved_without_an_act', 'cooperative_agent_silent_for_a_day', 'never_approved', 'picked_up_and_silent', 'used_by_a_retry',
    ]);
  });
});
