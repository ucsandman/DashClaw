/**
 * Real PostgreSQL coverage for what the Decisions Ledger claims about an agent:
 * the activity signal, the "ran without clearance" signal, and Predicted vs
 * actual. The classification lives in SQL (joins, CASE, FILTER), so a mock
 * cannot prove it.
 *
 * Needs a migrated database (CI: hosted-integration). Every scenario gets its
 * own random org, and teardown deletes those rows.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { makeRequest } from '../helpers.js';
import type { SqlTag } from '../../app/lib/types/db';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;

type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type AppGlobal = { __dashclaw_sql?: { end?: (opts?: unknown) => Promise<unknown> } };
type SeedOptions = Row & { decision?: string | null; recordsPerDecision?: number; risk?: number };

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

describe.runIf(Boolean(DATABASE_URL))('ledger evidence (PostgreSQL)', () => {
  const run = randomUUID().replaceAll('-', '').slice(0, 12);
  const orgs: string[] = [];
  let db: ReturnType<typeof postgres>;
  let sql: SqlTag;
  let sequence = 0;
  let computeSignals: (org: string, agent: string | null, sql: never) => Promise<Json[]>;
  let statsRoute: (request: Request) => Promise<Response>;

  const newOrg = async () => {
    const id = `org_ledger_${run}_${orgs.length}`;
    orgs.push(id);
    await db`INSERT INTO organizations (id, name, slug) VALUES (${id}, 'ledger fixture', ${id})`;
    return id;
  };

  /** n actions, each with its own recorded policy decision unless told otherwise. */
  const seed = async (org: string, n: number, options: SeedOptions = {}) => {
    const { decision = 'allow', recordsPerDecision = 1, risk = 5, ...fields } = options;
    const decisions: Row[] = [];
    const actions: Row[] = [];
    for (let i = 0; i < n; i += 1) {
      const key = `${run}_${sequence++}`;
      const agent = (fields.agent_id as string) ?? 'coder';
      if (decision) {
        decisions.push({
          id: `gd_${key}`, org_id: org, agent_id: agent, action_type: 'file_read', decision, risk_score: risk,
          context: '{}', created_at: minutesAgo(10).toISOString(),
        });
      }
      for (let r = 0; r < recordsPerDecision; r += 1) {
        actions.push({
          org_id: org, action_id: `act_${key}_${r}`, agent_id: agent, action_type: 'file_read',
          declared_goal: 'Read a file', status: 'completed', outcome_status: 'completed', outcome_at: minutesAgo(9),
          reversible: 1, risk_score: risk, timestamp_start: minutesAgo(10).toISOString(),
          guard_decision_id: decision ? `gd_${key}` : null, ...fields,
        });
      }
    }
    for (let i = 0; i < decisions.length; i += 500) await db`INSERT INTO guard_decisions ${db(decisions.slice(i, i + 500))}`;
    for (let i = 0; i < actions.length; i += 500) await db`INSERT INTO action_records ${db(actions.slice(i, i + 500))}`;
    return actions.map((a) => a.action_id as string);
  };

  const signals = (org: string, agent: string | null = null) => computeSignals(org, agent, sql as never);
  const volume = async (org: string, agent: string | null = null) =>
    (await signals(org, agent)).filter((s) => s.type === 'autonomy_spike');
  const gaps = async (org: string) => (await signals(org)).filter((s) => s.type === 'executed_despite_block');
  const calibration = async (org: string, agent?: string): Promise<Json> => {
    const url = `http://localhost/api/actions/stats${agent ? `?agent_id=${agent}` : ''}`;
    const res = await statsRoute(makeRequest(url, { headers: { 'x-org-id': org } }) as unknown as Request);
    expect(res.status).toBe(200);
    return (await res.json()).confidence;
  };

  beforeAll(async () => {
    db = postgres(DATABASE_URL!, { max: 1 });
    vi.stubEnv('DATABASE_URL', DATABASE_URL!);
    vi.stubEnv('DASHCLAW_DB_DRIVER', 'postgres');
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    const { getSql } = await import('../../app/lib/db');
    sql = getSql();
    ({ computeSignals } = await import('../../app/lib/signals') as unknown as { computeSignals: typeof computeSignals });
    ({ GET: statsRoute } = await import('../../app/api/actions/stats/route') as unknown as { GET: typeof statsRoute });
  });

  afterAll(async () => {
    const drop = async (table: string) => {
      try {
        await db`DELETE FROM ${db(table)} WHERE org_id = ANY(${orgs})`;
      } catch (e) {
        if ((e as { code?: string }).code !== '42P01') throw e; // the table is optional
      }
    };
    for (const table of ['action_records', 'guard_decisions', 'governed_run_scores', 'settings', 'signal_dismissals', 'usage_rollups']) {
      await drop(table);
    }
    await db`DELETE FROM organizations WHERE id = ANY(${orgs})`;
    await (globalThis as AppGlobal).__dashclaw_sql?.end?.({ timeout: 5 });
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    await db.end({ timeout: 5 });
    vi.unstubAllEnvs();
  });

  describe('activity volume', () => {
    it('108 harmless reads are activity, not a governance problem', async () => {
      const org = await newOrg();
      await seed(org, 108);
      const all = await signals(org);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        type: 'autonomy_spike', severity: 'info', agent_id: 'coder',
        evidence: { evaluations: 108, allowed: 108, approved: 0, held: 0, gaps: 0, unknown: 0, threshold: 100 },
      });
      expect(`${all[0].label} ${all[0].detail} ${all[0].help}`).not.toMatch(/ungoverned|without .*oversight|throttl/i);
    });

    it('correctly approved actions at high volume are not a gap', async () => {
      const org = await newOrg();
      await seed(org, 120, {
        decision: 'require_approval', risk: 90, reversible: 0,
        approved_by: 'user_owner', approved_at: minutesAgo(9.5), execution_claimed_at: minutesAgo(9.3),
      });
      const all = await signals(org);
      expect(all.map((s) => s.severity)).toEqual(['info']);
      expect(all[0].evidence).toMatchObject({ evaluations: 120, approved: 120, gaps: 0, unknown: 0 });
    });

    it('a missing decision is unknown, never allowed, whatever the agent claims', async () => {
      const org = await newOrg();
      await seed(org, 108, { decision: null, authorization_scope: 'approved by the owner' });
      const [signal] = await volume(org);
      expect(signal).toMatchObject({ severity: 'info', evidence: { evaluations: 108, allowed: 0, approved: 0, gaps: 0, unknown: 108 } });
      expect(signal.detail).toMatch(/108 .*unclear/i);
    });

    it('does not read a decision that belongs to another workspace', async () => {
      const [org, other] = [await newOrg(), await newOrg()];
      await seed(other, 1);
      const [decision] = await db`SELECT id FROM guard_decisions WHERE org_id = ${other}`;
      const [id] = await seed(org, 101, { decision: null });
      await db`UPDATE action_records SET guard_decision_id = ${decision!.id as string} WHERE action_id = ${id!}`;
      expect((await volume(org))[0].evidence).toMatchObject({ allowed: 0, unknown: 101 });
    });

    it('counts a retried decision once', async () => {
      const org = await newOrg();
      await seed(org, 60, { recordsPerDecision: 2 });
      expect(await volume(org)).toEqual([]);
      await seed(org, 41, { recordsPerDecision: 2 });
      expect((await volume(org))[0].evidence).toMatchObject({ evaluations: 101, records: 202, allowed: 101 });
    });

    it('fires strictly above the threshold, and volume never raises the severity', async () => {
      const org = await newOrg();
      await seed(org, 100);
      expect(await volume(org)).toEqual([]);
      await seed(org, 1);
      expect((await volume(org)).map((s) => s.severity)).toEqual(['info']);
      await seed(org, 400);
      expect((await volume(org)).map((s) => s.severity)).toEqual(['info']);
    });

    it('keeps the workspace threshold setting', async () => {
      const org = await newOrg();
      await db`INSERT INTO settings (org_id, key, value) VALUES (${org}, 'DASHCLAW_AUTONOMY_SPIKE_THRESHOLD', '25')`;
      await seed(org, 25);
      expect(await volume(org)).toEqual([]);
      await seed(org, 1);
      const [signal] = await volume(org);
      expect(signal.evidence.threshold).toBe(25);
      expect(signal.detail).toContain('threshold of 25');
    });

    it('separates agents and workspaces, and joins one agent that reports two names', async () => {
      const [org, other] = [await newOrg(), await newOrg()];
      await seed(org, 60, { agent_id: 'busy', agent_name: 'Busy' });
      await seed(org, 60, { agent_id: 'busy', agent_name: 'Busy (subagent)' });
      await seed(org, 60, { agent_id: 'quiet' });
      await seed(other, 300, { agent_id: 'quiet' });
      expect((await volume(org)).map((s) => [s.agent_id, s.evidence.evaluations])).toEqual([['busy', 120]]);
      expect(await volume(org, 'quiet')).toEqual([]);
    });

    it('keeps its dismissal key while activity continues', async () => {
      const { signalDismissKey } = await import('../../app/lib/signal-hash');
      const org = await newOrg();
      await seed(org, 101);
      const before = signalDismissKey((await volume(org))[0]);
      await seed(org, 20, { timestamp_start: minutesAgo(1).toISOString() });
      expect(signalDismissKey((await volume(org))[0])).toBe(before);
      expect(before).toBe('autonomy_spike:coder::::');
    });
  });

  describe('actions that ran without clearance', () => {
    const irreversible = { risk: 90, reversible: 0, declared_goal: 'Drop the production table' };

    it('one blocked irreversible action that ran is critical, at any volume', async () => {
      const org = await newOrg();
      const [id] = await seed(org, 1, { ...irreversible, decision: 'block', authorization_scope: 'owner said yes' });
      const found = await gaps(org);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ severity: 'red', action_id: id, agent_id: 'coder' });
      expect(found[0].detail).toMatch(/block/i);
    });

    it('a held action that ran is critical without an approval, and when the approval came later', async () => {
      const org = await newOrg();
      const held = { ...irreversible, decision: 'require_approval' };
      const ids = [
        ...await seed(org, 1, held),
        ...await seed(org, 1, { ...held, approved_by: '  ', approved_at: minutesAgo(9.5) }),
        ...await seed(org, 1, { ...held, approved_by: 'user_owner', approved_at: minutesAgo(5), execution_claimed_at: minutesAgo(8) }),
      ];
      await seed(org, 1, { ...held, approved_by: 'user_owner', approved_at: minutesAgo(9.5) });
      expect((await gaps(org)).map((s) => s.action_id).sort()).toEqual(ids.sort());
    });

    it('an approval with no time is unclear, so it is neither approved nor a gap', async () => {
      const org = await newOrg();
      await seed(org, 101, { decision: 'require_approval', approved_by: 'user_owner' });
      expect(await gaps(org)).toEqual([]);
      expect((await volume(org))[0].evidence).toMatchObject({ approved: 0, gaps: 0, unknown: 101 });
    });

    it('a stop that held is not a gap: blocked, waiting, denied, cancelled, or closed by the Stop hook', async () => {
      const org = await newOrg();
      const open = { outcome_status: 'pending', outcome_at: null };
      await seed(org, 30, { decision: 'block', status: 'blocked', ...open });
      await seed(org, 30, { decision: 'require_approval', status: 'pending_approval', ...open });
      await seed(org, 30, { decision: 'require_approval', status: 'failed', ...open });
      // Cancelling stores outcome_status 'failed' although nothing ran.
      await seed(org, 30, { decision: 'require_approval', status: 'cancelled', outcome_status: 'failed' });
      // Nobody reported that this one ran: the Stop hook closed what was open.
      await seed(org, 30, { decision: 'require_approval', close_source: 'stop_autoclose' });
      expect(await gaps(org)).toEqual([]);
      expect((await volume(org))[0]).toMatchObject({ severity: 'info', evidence: { evaluations: 150, held: 120, gaps: 0, unknown: 30 } });
    });

    it('gaps inside high volume raise the activity signal and carry the reasons', async () => {
      const org = await newOrg();
      await seed(org, 101);
      await seed(org, 2, { ...irreversible, decision: 'block' });
      await seed(org, 1, { ...irreversible, decision: 'require_approval' });
      const [signal] = await volume(org);
      expect(signal).toMatchObject({ severity: 'red', evidence: { evaluations: 104, allowed: 101, gaps: 3 } });
      expect(signal.label).toContain('3');
      expect(signal.detail).toMatch(/2 .*blocked/i);
      expect(signal.detail).toMatch(/1 .*approval/i);
    });

    it('still reports what the hook witnessed, once per action', async () => {
      const org = await newOrg();
      const open = { outcome_status: 'pending', outcome_at: null };
      const ids = [
        ...await seed(org, 1, { decision: 'block', status: 'blocked', ...open, executed_despite: 'block' }),
        ...await seed(org, 1, { decision: 'block', executed_despite: 'block' }),
      ];
      expect((await gaps(org)).map((s) => s.action_id).sort()).toEqual(ids.sort());
    });

    it('muting ordinary activity hides neither a gap nor the critical signal it raises', async () => {
      const { signalDismissKey } = await import('../../app/lib/signal-hash');
      const org = await newOrg();
      await seed(org, 101);
      await db`INSERT INTO signal_dismissals (org_id, dismiss_key) VALUES (${org}, 'autonomy_spike:coder::::')`;
      await seed(org, 1, { ...irreversible, decision: 'block' });
      const first = await signals(org);
      expect(first.map((s) => [s.type, s.severity]).sort()).toEqual([['autonomy_spike', 'red'], ['executed_despite_block', 'red']]);

      // The same gap stays dismissed while ordinary activity goes on. A new one comes back.
      for (const s of first) await db`INSERT INTO signal_dismissals (org_id, dismiss_key) VALUES (${org}, ${signalDismissKey(s)})`;
      await seed(org, 20, { timestamp_start: minutesAgo(1).toISOString() });
      expect(await signals(org)).toEqual([]);
      await seed(org, 1, { ...irreversible, decision: 'block', timestamp_start: minutesAgo(2).toISOString() });
      expect((await signals(org)).map((s) => s.type).sort()).toEqual(['autonomy_spike', 'executed_despite_block']);
    });

    it('goes by the clock of the server, so a wrong client clock neither hides a gap nor keeps old activity alive', async () => {
      const org = await newOrg();
      const gap = { ...irreversible, decision: 'block' };
      const day = 24 * 60;
      const [early] = await seed(org, 1, { ...gap, timestamp_start: minutesAgo(40 * day).toISOString() });
      const [late] = await seed(org, 1, { ...gap, timestamp_start: minutesAgo(-400 * day).toISOString() });
      expect((await gaps(org)).map((s) => s.action_id).sort()).toEqual([early, late].sort());

      // Recorded long ago with a date in the future: not the last hour, and not the last day.
      const old = { timestamp_start: minutesAgo(-400 * day).toISOString(), created_at: minutesAgo(30 * day), outcome_at: minutesAgo(30 * day) };
      const other = await newOrg();
      await seed(other, 150, old);
      await seed(other, 1, { ...gap, ...old });
      expect(await signals(other)).toEqual([]);
    });

    it('a blocked action that reports a result is a gap even when its record has no status', async () => {
      const org = await newOrg();
      const [id] = await seed(org, 1, { ...irreversible, decision: 'block', status: null });
      await seed(org, 100);
      expect((await gaps(org)).map((s) => s.action_id)).toEqual([id]);
      expect((await volume(org))[0]).toMatchObject({ severity: 'red', evidence: { gaps: 1, unknown: 0 } });
    });

    it('a result without a time on record still shows that it ran', async () => {
      const org = await newOrg();
      const ids = [
        ...await seed(org, 1, { ...irreversible, decision: 'block', outcome_at: null }),
        ...await seed(org, 1, { ...irreversible, decision: 'require_approval', outcome_at: null }),
      ];
      expect((await gaps(org)).map((s) => s.action_id).sort()).toEqual(ids.sort());
    });

    it('a request held days ago that runs today without an approval is reported', async () => {
      const org = await newOrg();
      const asked = minutesAgo(3 * 24 * 60);
      const [id] = await seed(org, 1, { ...irreversible, decision: 'require_approval', timestamp_start: asked.toISOString(), created_at: asked });
      await db`UPDATE guard_decisions SET created_at = ${asked.toISOString()} WHERE org_id = ${org}`;
      expect((await gaps(org)).map((s) => s.action_id)).toEqual([id]);
    });

    it('lists more than ten, so dismissing the newest cannot hide the rest', async () => {
      const org = await newOrg();
      await seed(org, 25, { ...irreversible, decision: 'block' });
      expect(await gaps(org)).toHaveLength(25);
    });
  });

  describe('Predicted vs actual', () => {
    const stated = (confidence: number) => ({ confidence, confidence_stated: true });
    const unstated = { confidence: 50, confidence_stated: false };

    it('53 stated of 19,547 closed gives no verdict about the agent', async () => {
      const org = await newOrg();
      await db`
        INSERT INTO action_records (org_id, action_id, agent_id, action_type, declared_goal, status, outcome_status, outcome_at, timestamp_start, confidence)
        SELECT ${org}, 'act_' || ${run}::text || '_cov_' || g, 'coder', 'file_read', 'Read a file', 'completed', 'completed', NOW(), NOW()::text,
               CASE WHEN g <= 53 THEN 70 ELSE 50 END
        FROM generate_series(1, 19547) g`;
      const c = await calibration(org);
      for (const row of [c.overall, c.agents[0]]) expect(row).toMatchObject({ n: 53, stated_avg: 70, verdict: 'insufficient' });
      expect(c.overall).toMatchObject({ observed_rate: 100, verdict_reason: 'low_coverage' });
      expect(c.coverage).toMatchObject({ closed: 19547, stated: 53, pct: 0.27, ambiguous: 19494 });
    });

    it('stores 0, 50 and 100 as stated, and an absent confidence as not stated', async () => {
      const { createActionRecord } = await import('../../app/lib/repositories/actions.repository');
      const org = await newOrg();
      const create = async (confidence?: number | null) => {
        const row = await createActionRecord(sql as never, {
          orgId: org, action_id: `act_${run}_${sequence++}`, actionStatus: 'completed', signature: null, verified: false,
          timestamp_start: new Date().toISOString(),
          data: {
            agent_id: 'coder', action_type: 'file_read', declared_goal: 'Read',
            // Sent by a client it is ignored: the server decides it.
            confidence_stated: confidence == null,
            ...(confidence !== undefined && { confidence }),
          } as never,
        });
        return [row!.confidence, row!.confidence_stated];
      };
      expect(await create(0)).toEqual([0, true]);
      expect(await create(50)).toEqual([50, true]);
      expect(await create(100)).toEqual([100, true]);
      expect(await create()).toEqual([50, false]);
      expect(await create(null)).toEqual([50, false]);
      const c = await calibration(org);
      expect(c.coverage).toMatchObject({ closed: 5, stated: 3, ambiguous: 0 });
      expect(c.overall).toMatchObject({ n: 3, stated_avg: 50 });
    });

    it('reads older rows without the mark: a 50 is unclear, anything else was stated', async () => {
      const org = await newOrg();
      await seed(org, 4, { confidence: 50 });
      await seed(org, 1, { confidence: 0 });
      await seed(org, 2, { confidence: 80 });
      expect((await calibration(org)).coverage).toMatchObject({ closed: 7, stated: 3, ambiguous: 4 });
    });

    it('a completed action that a person had to approve did not complete without a human', async () => {
      const org = await newOrg();
      await seed(org, 12, { ...stated(95), approved_by: 'user_owner', approved_at: minutesAgo(9.5) });
      // The retry a hook makes after an approval is a new record, allowed on the strength of that approval.
      await seed(org, 8, stated(95));
      await db`UPDATE guard_decisions SET context = ${JSON.stringify({ _execution_authorization: { kind: 'operator', id: 'act_x' } })}
        WHERE org_id = ${org} AND id IN (SELECT guard_decision_id FROM action_records WHERE org_id = ${org} AND approved_by IS NULL)`;
      expect((await calibration(org)).overall).toMatchObject({
        n: 20, observed_rate: 100, gap: -5, unattended_rate: 0, unattended_gap: 95, verdict: 'overconfident',
      });
    });

    it('scores only confirmed results; unknown and not run stay out', async () => {
      const org = await newOrg();
      await seed(org, 3, stated(90));
      await seed(org, 1, { ...stated(90), outcome_status: 'partial' });
      await seed(org, 1, { ...stated(90), status: 'failed', outcome_status: 'failed' });
      // Unknown: still open, lost, or closed by the Stop hook without a report.
      await seed(org, 2, { ...stated(90), status: 'running', outcome_status: 'pending', outcome_at: null });
      await seed(org, 1, { ...stated(90), status: 'unknown', outcome_status: 'lost_confirmation' });
      await seed(org, 1, { ...stated(90), close_source: 'stop_autoclose' });
      // Not run.
      await seed(org, 1, { ...stated(90), status: 'cancelled', outcome_status: 'failed' });
      await seed(org, 1, { ...stated(90), decision: 'block', status: 'blocked', outcome_status: 'pending', outcome_at: null });
      // Outside the window.
      await seed(org, 5, { ...stated(90), created_at: minutesAgo(31 * 24 * 60) });
      const c = await calibration(org);
      expect(c.coverage).toMatchObject({ closed: 5, stated: 5, unknown: 4, not_run: 2 });
      expect(c.overall).toMatchObject({ n: 5, completed: 3, observed_rate: 60 });
    });

    it('a completed action is not proof of its goal: only an independent check is', async () => {
      const { verifyGovernedRun } = await import('../../app/lib/repositories/governed-run-scores.repository');
      const org = await newOrg();
      await seed(org, 10, stated(90));
      expect((await calibration(org)).verified).toMatchObject({ n: 0, succeeded: 0 });

      const governed = async (checks: boolean[], actions = 1) => {
        const runId = `run_${run}_${sequence++}`;
        const ids: string[] = [];
        for (let i = 0; i < actions; i += 1) {
          const id = `gd_${runId}_${i}`;
          await db`INSERT INTO guard_decisions (id, org_id, agent_id, action_type, decision, context, created_at)
            VALUES (${id}, ${org}, 'coder', 'file_read', 'allow', ${JSON.stringify({ _run_score: { run_id: runId, path_compliance: true } })}, NOW())`;
          await seed(org, 1, { ...stated(80), decision: null, guard_decision_id: id });
          ids.push(id);
        }
        expect(await verifyGovernedRun(sql as never, org, runId, checks, new Map(ids.map((id) => [id, []])))).not.toBeNull();
      };
      await governed([true, true]);
      await governed([true, false]);
      // Two actions in one run: the check covers the run, so it says nothing about either one alone.
      await governed([true], 2);
      const c = await calibration(org);
      expect(c.verified).toMatchObject({ n: 2, succeeded: 1, success_rate: 50, stated_avg: 80 });
      // Every one of them "completed". The two numbers stay apart.
      expect(c.overall).toMatchObject({ n: 14, observed_rate: 100 });
    });

    it('gives a verdict when most actions stated one and the sample supports it', async () => {
      const org = await newOrg();
      await seed(org, 20, stated(95));
      await seed(org, 20, { ...stated(95), status: 'failed', outcome_status: 'failed' });
      await seed(org, 10, unstated);
      const c = await calibration(org);
      expect(c.coverage).toMatchObject({ closed: 50, stated: 40, pct: 80 });
      expect(c.overall).toMatchObject({ n: 40, observed_rate: 50, gap: 45, verdict: 'overconfident', verdict_reason: null });
    });

    it('separates agents and workspaces', async () => {
      const [org, other] = [await newOrg(), await newOrg()];
      await seed(org, 12, { ...stated(90), agent_id: 'one' });
      await seed(org, 3, { ...stated(20), agent_id: 'two' });
      await seed(other, 50, { ...stated(10), agent_id: 'one' });
      const c = await calibration(org);
      expect(c.agents.map((a: Json) => [a.agent_id, a.n, a.stated_avg])).toEqual([['one', 12, 90], ['two', 3, 20]]);
      expect((await calibration(org, 'two')).overall.n).toBe(3);
    });
  });
});
