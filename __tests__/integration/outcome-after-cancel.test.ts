/**
 * Real PostgreSQL coverage for a result that is reported while the action is
 * being cancelled. The outcome route reads the status first and writes later,
 * so only the database can say which of the two came first.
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
type Tagged = (strings: TemplateStringsArray, ...values: never[]) => Promise<Row[]>;
type Connection = { unsafe: (text: string, params?: never[]) => Promise<unknown> };

// Runs once, after the route has read the status and before it writes.
const gap = vi.hoisted(() => ({ step: null as null | (() => Promise<unknown>) }));
vi.mock('../../app/lib/repositories/actions.repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../app/lib/repositories/actions.repository')>();
  return {
    ...actual,
    getActionStatus: async (...args: Parameters<typeof actual.getActionStatus>) => {
      const row = await actual.getActionStatus(...args);
      const { step } = gap;
      gap.step = null;
      await step?.();
      return row;
    },
  };
});

describe.runIf(Boolean(DATABASE_URL))('an outcome reported around a cancel (PostgreSQL)', () => {
  const run = randomUUID().replaceAll('-', '').slice(0, 12);
  const orgId = `org_late_outcome_${run}`;
  let db: ReturnType<typeof postgres>;
  let postOutcome: (request: Request, ctx: { params: Promise<{ actionId: string }> }) => Promise<Response>;
  let cancelAction: typeof import('../../app/lib/repositories/actions.repository.execution')['cancelAction'];
  let sequence = 0;

  const insert = async () => {
    const actionId = `act_${run}_${sequence++}`;
    await db`INSERT INTO action_records ${db({
      org_id: orgId, action_id: actionId, agent_id: 'coder', action_type: 'test', declared_goal: 'npm test',
      status: 'running', confidence: 80, harness_session_id: 'session', timestamp_start: new Date().toISOString(),
    })}`;
    return actionId;
  };
  const stored = async (actionId: string) => {
    const [row] = await db`
      SELECT status, outcome_status, outcome_at, outcome_summary, outcome_error, outcome_progress,
             error_message, close_source, timestamp_end, updated_at
      FROM action_records WHERE action_id = ${actionId}`;
    return row as Row;
  };
  const report = async (actionId: string, body: Row) => {
    const request = makeRequest('http://localhost/api/test', { headers: { 'x-org-id': orgId, 'x-org-role': 'admin' }, body });
    const res = await postOutcome(request as unknown as Request, { params: Promise.resolve({ actionId }) });
    return { code: res.status, body: await res.json() as Row };
  };
  const cancel = (actionId: string, connection: unknown = db) => {
    const tagged = connection as Tagged;
    const sql = Object.assign((strings: TemplateStringsArray, ...values: never[]) => tagged(strings, ...values), {
      query: (text: string, params: never[] = []) => (connection as Connection).unsafe(text, params),
    }) as unknown as SqlTag;
    return cancelAction(sql, { orgId, actionId, reason: 'no longer needed' });
  };
  const REFUSED = {
    code: 409,
    body: { error: "Cannot report an outcome for an action in status 'cancelled'", current_status: 'cancelled' },
  };

  beforeAll(async () => {
    db = postgres(DATABASE_URL!, { max: 4 });
    vi.stubEnv('DATABASE_URL', DATABASE_URL!);
    vi.stubEnv('DASHCLAW_DB_DRIVER', 'postgres');
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    ({ cancelAction } = await import('../../app/lib/repositories/actions.repository.execution'));
    ({ POST: postOutcome } = await import('../../app/api/actions/[actionId]/outcome/route') as unknown as { POST: typeof postOutcome });
    await db`INSERT INTO organizations (id, name, slug) VALUES (${orgId}, 'late outcome fixture', ${orgId})`;
  });

  afterAll(async () => {
    await db`DELETE FROM action_records WHERE org_id = ${orgId}`;
    await db`DELETE FROM organizations WHERE id = ${orgId}`;
    await (globalThis as AppGlobal).__dashclaw_sql?.end?.({ timeout: 5 });
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    await db.end({ timeout: 5 });
    vi.unstubAllEnvs();
  });

  it.each([
    { status: 'completed', summary: 'late result' },
    { status: 'partial', summary: 'late result', progress: { step: 2 } },
    { status: 'failed', error_message: 'late error' },
  ])('refuses a late $status report when the cancel lands between the check and the write', async (body) => {
    const actionId = await insert();
    let cancelled: Row = {};
    gap.step = async () => {
      expect(await cancel(actionId)).toMatchObject({ ok: true, status: 'cancelled' });
      cancelled = await stored(actionId);
    };
    expect(await report(actionId, body)).toEqual(REFUSED);
    expect(cancelled).toMatchObject({ status: 'cancelled', outcome_status: 'pending', outcome_at: null });
    expect(await stored(actionId)).toEqual(cancelled);
  });

  it('refuses a report whose write was already waiting for the cancel to commit', async () => {
    const actionId = await insert();
    let late: ReturnType<typeof report> | undefined;
    await db.begin(async (tx) => {
      const [holder] = await tx`SELECT pg_backend_pid() AS pid`;
      expect(await cancel(actionId, tx)).toMatchObject({ ok: true, status: 'cancelled' });
      // Not committed yet, so the route still reads 'running' and goes on to write.
      late = report(actionId, { status: 'completed', summary: 'late result' });
      await vi.waitFor(async () => {
        const [row] = await db`
          SELECT COUNT(*)::int AS waiting FROM pg_stat_activity
          WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))`;
        expect(row!.waiting).toBe(1);
      }, { timeout: 5000, interval: 20 });
    });
    expect(await late).toEqual(REFUSED);
    expect(await stored(actionId)).toMatchObject({
      status: 'cancelled', outcome_status: 'pending', outcome_at: null,
      outcome_summary: 'Deliberately not executed: no longer needed',
    });
  });

  it('lets exactly one of a cancel and a report win, over 30 actions', async () => {
    for (let i = 0; i < 30; i++) {
      const actionId = await insert();
      const [cancelled, reported] = await Promise.all([
        cancel(actionId), report(actionId, { status: 'completed', summary: 'result' }),
      ]);
      const row = await stored(actionId);
      if (cancelled.ok) {
        expect(reported).toEqual(REFUSED);
        expect(row).toMatchObject({ status: 'cancelled', outcome_status: 'pending', outcome_at: null });
      } else {
        expect(reported.code).toBe(200);
        expect(row).toMatchObject({ status: 'completed', outcome_status: 'completed', outcome_summary: 'result' });
      }
    }
  });

  it('still answers a genuine second report with "outcome already set" and keeps the first', async () => {
    const actionId = await insert();
    expect((await report(actionId, { status: 'completed', summary: 'first' })).code).toBe(200);
    const first = await stored(actionId);
    expect(first).toMatchObject({ status: 'completed', outcome_status: 'completed', outcome_summary: 'first' });
    for (const body of [{ status: 'completed', summary: 'second' }, { status: 'failed', error_message: 'second' }]) {
      expect(await report(actionId, body)).toEqual({
        code: 409, body: { error: 'outcome already set', current_status: 'completed' },
      });
    }
    expect(await stored(actionId)).toEqual(first);
  });

  it('accepts one of two simultaneous reports and tells the other it is already set, over 20 actions', async () => {
    for (let i = 0; i < 20; i++) {
      const actionId = await insert();
      const replies = await Promise.all([
        report(actionId, { status: 'completed', summary: 'a' }),
        report(actionId, { status: 'completed', summary: 'b' }),
      ]);
      const winner = replies[0]!.code === 200 ? 0 : 1;
      const row = await stored(actionId);
      expect(replies[winner]!.code).toBe(200);
      expect(row).toMatchObject({ outcome_status: 'completed', outcome_summary: ['a', 'b'][winner] });
      expect(replies[1 - winner]).toEqual({
        code: 409, body: { error: 'outcome already set', current_status: 'completed' },
      });
    }
  });
});
