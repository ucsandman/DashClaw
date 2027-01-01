/**
 * Real PostgreSQL coverage for how a hook's close is stored and counted: a
 * failed call, and a call whose end nobody saw. The CASE expressions, the
 * history queries and the counters only mean something against a database.
 *
 * Needs a migrated database (CI: hosted-integration). It writes only under one
 * random org id and deletes those rows in teardown.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { makeRequest } from '../helpers.js';
import type { SqlTag } from '../../app/lib/types/db';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;

type Row = Record<string, unknown>;
type AppGlobal = { __dashclaw_sql?: { end?: (opts?: unknown) => Promise<unknown> } };

describe.runIf(Boolean(DATABASE_URL))('hook outcomes (PostgreSQL)', () => {
  const run = randomUUID().replaceAll('-', '').slice(0, 12);
  const orgId = `org_outcomes_${run}`;
  let db: ReturnType<typeof postgres>;
  let sql: SqlTag;
  let patchRoute: (request: Request, ctx: { params: Promise<{ actionId: string }> }) => Promise<Response>;
  let sequence = 0;

  const insert = async (fields: Row = {}) => {
    const row = {
      org_id: orgId, action_id: `act_${run}_${sequence++}`, agent_id: 'coder', action_type: 'test',
      declared_goal: 'npm test', status: 'running', confidence: 80, harness_session_id: 'session',
      timestamp_start: new Date().toISOString(), ...fields,
    };
    await db`INSERT INTO action_records ${db(row)}`;
    return row.action_id;
  };
  const patch = async (id: string, body: Row) => {
    const request = makeRequest('http://localhost/api/test', { headers: { 'x-org-id': orgId, 'x-org-role': 'admin' }, body });
    const res = await patchRoute(request as unknown as Request, { params: Promise.resolve({ actionId: id }) });
    const [stored] = await db`
      SELECT status, outcome_status, outcome_at IS NOT NULL AS timed, close_source, tokens_in
      FROM action_records WHERE action_id = ${id}`;
    return { code: res.status, ...stored };
  };

  beforeAll(async () => {
    db = postgres(DATABASE_URL!, { max: 1 });
    vi.stubEnv('DATABASE_URL', DATABASE_URL!);
    vi.stubEnv('DASHCLAW_DB_DRIVER', 'postgres');
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    const { getSql } = await import('../../app/lib/db');
    sql = getSql();
    ({ PATCH: patchRoute } = await import('../../app/api/actions/[actionId]/route') as unknown as { PATCH: typeof patchRoute });
    await db`INSERT INTO organizations (id, name, slug) VALUES (${orgId}, 'outcome fixture', ${orgId})`;
  });

  afterAll(async () => {
    await db`DELETE FROM action_records WHERE org_id = ${orgId}`;
    await db`DELETE FROM organizations WHERE id = ${orgId}`;
    await (globalThis as AppGlobal).__dashclaw_sql?.end?.({ timeout: 5 });
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    await db.end({ timeout: 5 });
    vi.unstubAllEnvs();
  });

  it('stores an unconfirmed close as unknown, from the outcome hook and from the Stop hook', async () => {
    expect(await patch(await insert(), { status: 'completed', unconfirmed: true })).toEqual({
      code: 200, status: 'unknown', outcome_status: 'lost_confirmation', timed: true, close_source: 'outcome', tokens_in: 0,
    });
    expect(await patch(await insert(), { status: 'completed', unconfirmed: true, close_if_running: true, tokens_in: 7 })).toEqual({
      code: 200, status: 'unknown', outcome_status: 'lost_confirmation', timed: true, close_source: 'stop_autoclose', tokens_in: 7,
    });
  });

  it('keeps the first outcome when the Stop hook closes the same call later', async () => {
    const id = await insert();
    expect(await patch(id, { status: 'failed' })).toMatchObject({ status: 'failed', outcome_status: 'failed' });
    expect(await patch(id, { status: 'completed', unconfirmed: true, close_if_running: true, tokens_in: 5 }))
      .toMatchObject({ code: 200, status: 'failed', outcome_status: 'failed', close_source: 'outcome', tokens_in: 5 });
  });

  it('refuses unknown when an agent sends it as a status', async () => {
    expect(await patch(await insert(), { status: 'unknown' })).toMatchObject({ code: 400, status: 'running' });
  });

  it('counts: scoring and history leave out what they should', async () => {
    const agent = `counts-${run}`;
    const close = async (body: Row) => patch(await insert({ agent_id: agent }), body);
    await close({ status: 'completed' });
    await close({ status: 'completed', unconfirmed: true });
    for (let i = 0; i < 6; i++) await close({ status: 'failed' });

    const { getConfidenceCalibration, listActions } = await import('../../app/lib/repositories/actions.repository');
    const { buckets } = await getConfidenceCalibration(sql as never, orgId, agent);
    expect(buckets).toMatchObject([{ n: 7, completed: 1 }]);

    const { stats } = await listActions(sql as never, orgId, { agent_id: agent });
    expect([stats.total, stats.completed, stats.failed, stats.unknown].map(Number)).toEqual([8, 1, 6, 1]);

    const { getPredictiveRisk } = await import('../../app/lib/predictive-risk');
    const { computeSignals } = await import('../../app/lib/signals');
    const repeated = async () => (await computeSignals(orgId, agent, sql as never)).filter((s) => s.type === 'repeated_failures');
    expect((await getPredictiveRisk(sql, orgId, agent, 'test', 10)).statistical).toMatchObject({ total_actions: 8, failure_rate: 0 });
    expect(await repeated()).toEqual([]);

    // Denied approvals never ran, so their outcome stays pending, and they still count.
    for (let i = 0; i < 4; i++) await insert({ agent_id: agent, status: 'failed' });
    expect((await getPredictiveRisk(sql, orgId, agent, 'test', 10)).statistical).toMatchObject({ total_actions: 12, failure_rate: 0.33 });
    expect(await repeated()).toMatchObject([{ severity: 'amber', agent_id: agent }]);
  });

  it('the risk history counts the last 30 days and nothing older', async () => {
    const agent = `window-${run}`;
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    for (const days of [0, 29.9, 30.1, 31.9, 33, 400]) await insert({ agent_id: agent, timestamp_start: daysAgo(days) });
    const { getPredictiveRisk } = await import('../../app/lib/predictive-risk');
    expect((await getPredictiveRisk(sql, orgId, agent, 'test', 10)).statistical).toMatchObject({ total_actions: 2, velocity: 1 });
  });
});
