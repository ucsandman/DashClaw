/**
 * Real PostgreSQL coverage for JSON that was encoded twice on its way into a
 * jsonb value: calibration state, the policy-suggestion lookup, outcome
 * progress, and every other repository that writes a jsonb column. A mocked driver cannot show this fault, because the second encode
 * happens inside postgres.js once the server says a parameter is jsonb.
 *
 * Every behaviour runs on both drivers the app supports, each picked by the
 * app's own getSql(): postgres.js over TCP, and @neondatabase/serverless over
 * a local HTTP proxy (see fixtures/neon-http-proxy.ts).
 *
 * Needs a migrated database. Every row belongs to an org made for this run and
 * is deleted at the end, but the repair migration under test runs as shipped,
 * on every org, so point this at a test database.
 *
 * PowerShell: $env:INTEGRATION_DATABASE_URL = 'postgresql://...'; npx vitest run __tests__/integration/jsonb-encoding.test.ts
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { neonConfig } from '@neondatabase/serverless';
import postgres from 'postgres';
import { getSql } from '../../app/lib/db';
import { ingestApprovalAdjudication, ingestApprovalAdjudicationBatch } from '../../app/lib/guard/calibration-feedback';
import { freshCalibrationState } from '../../app/lib/guard/calibration';
import type { CalibrationState } from '../../app/lib/guard/calibration';
import type { GuardSql } from '../../app/lib/guard/types';
import { generatePolicySuggestions } from '../../app/lib/policy-suggestions';
import { getActionOutcome, setActionOutcome, updateActionOutcome } from '../../app/lib/repositories/actions.repository';
import { getCalibrationState, resetAgentAlarm, resetCalibrationState, saveCalibrationState } from '../../app/lib/repositories/calibration-state.repository';
import { getProposalDecisions, upsertProposalDecision } from '../../app/lib/repositories/calibration.repository';
import { provisionHostedWorkspace, snapshotTrialFunnelFacts } from '../../app/lib/repositories/hosted-workspace.repository';
import { getLatestLiveCanaryRunForOrg, insertLiveCanaryRun, listLiveCanaryRunsForOrg } from '../../app/lib/repositories/live-canary.repository';
import { deleteLooseningDecision, getLooseningDecisions, upsertLooseningDecision } from '../../app/lib/repositories/loosening.repository';
import {
  insertPlanDeviation, listDeviationsForAction, listDeviationsForPlan, listDeviationsForPlans, listDeviationsForSession, resolveDeviation,
} from '../../app/lib/repositories/plan-deviations.repository';
import { amendPlanFromDeviation, getPlanWithSteps, listStepsForPlans, reviewPlan, stampStepPreview } from '../../app/lib/repositories/plans.repository';
import { insertPostureSnapshot, listPostureSnapshots } from '../../app/lib/repositories/posture.repository';
import { insertScan, listScans } from '../../app/lib/repositories/promptInjection.repository';
import { deleteTighteningDecision, getTighteningDecisions, upsertTighteningDecision } from '../../app/lib/repositories/tightening.repository';
import { importWorkspaceBundle } from '../../app/lib/repositories/workspace-bundle.repository';
import { splitSqlStatements } from '../../app/lib/setup/sql-statements.mjs';
import type { SqlTag } from '../../app/lib/types/db';
import { startNeonHttpProxy } from '../fixtures/neon-http-proxy';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const MIGRATION = path.resolve('drizzle/0081_repair_double_encoded_jsonb.sql');
const MIGRATION_OTHERS = path.resolve('drizzle/0082_repair_double_encoded_jsonb_others.sql');

/** Every other jsonb column the app writes from JSON text. */
const OTHER_COLUMNS = [
  ['calibration_proposal_decisions', 'representative'],
  ['hosted_trial_snapshots', 'mint_source_raw'],
  ['live_canary_runs', 'checks'],
  ['loosening_proposal_decisions', 'snapshot'],
  ['organizations', 'trial_mint_source_raw'],
  ['plan_authorization_steps', 'preview_reasons'],
  ['plan_deviations', 'declared'],
  ['plan_deviations', 'observed'],
  ['posture_snapshots', 'dimensions'],
  ['prompt_injection_scans', 'categories'],
  ['tightening_proposal_decisions', 'snapshot'],
] as const;

type Db = ReturnType<typeof postgres>;
type AppGlobal = { __dashclaw_sql?: { end?: (opts?: unknown) => Promise<unknown> } };

describe.runIf(Boolean(DATABASE_URL)).each(['postgres', 'neon'])('jsonb encoding on the %s driver', (driver) => {
  const run = randomUUID().replaceAll('-', '').slice(0, 12);
  const orgs: string[] = [];
  let db: Db;
  let sql: SqlTag;
  let proxy: Awaited<ReturnType<typeof startNeonHttpProxy>> | undefined;
  let previousEndpoint: typeof neonConfig.fetchEndpoint;

  const newOrg = async () => {
    const id = `org_jsonb_${driver}_${run}_${orgs.length}`;
    orgs.push(id);
    await db`INSERT INTO organizations (id, name, slug) VALUES (${id}, 'jsonb fixture', ${id})`;
    return id;
  };

  beforeAll(async () => {
    // Checks and legacy rows go through this connection, never the one under test.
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
  });

  afterAll(async () => {
    for (const org of orgs) {
      for (const table of ['plan_deviations', 'plan_authorization_steps', 'plan_authorizations', 'calibration_proposal_decisions',
        'hosted_trial_snapshots', 'live_canary_runs', 'loosening_proposal_decisions', 'posture_snapshots',
        'prompt_injection_scans', 'tightening_proposal_decisions', 'api_keys']) {
        await db`DELETE FROM ${db(table)} WHERE org_id = ${org}`;
      }
      await db`DELETE FROM guard_calibration_events WHERE org_id = ${org}`;
      await db`DELETE FROM guard_calibration_state WHERE org_id = ${org}`;
      await db`DELETE FROM feedback WHERE org_id = ${org}`;
      await db`DELETE FROM guard_policies WHERE org_id = ${org}`;
      await db`DELETE FROM action_records WHERE org_id = ${org}`;
      await db`DELETE FROM organizations WHERE id = ${org}`;
    }
    await (globalThis as AppGlobal).__dashclaw_sql?.end?.({ timeout: 5 });
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    if (proxy) {
      neonConfig.fetchEndpoint = previousEndpoint;
      await proxy.close();
    }
    await db.end({ timeout: 5 });
    vi.unstubAllEnvs();
  });

  /** Run the shipped repair migration the way the migration runner does. */
  async function repair(file = MIGRATION) {
    for (const statement of splitSqlStatements(readFileSync(file, 'utf8'))) await db.unsafe(statement);
  }

  it('is really the driver it says it is', async () => {
    // The fault itself, as a control: a bare ::jsonb cast encodes twice on
    // postgres.js and once on Neon. If this ever changes, so does the rest.
    const rows = await sql`SELECT jsonb_typeof(${'{"a":1}'}::jsonb) AS bare, jsonb_typeof(${'{"a":1}'}::text::jsonb) AS via_text`;
    expect(rows[0]).toEqual({ bare: driver === 'postgres' ? 'string' : 'object', via_text: 'object' });
  });

  describe('calibration state', () => {
    const approval = (n: number) => ({
      actionId: `act_${n}`, agentId: 'agent_a', riskScore: 85, approved: n % 2 === 0, source: 'approval' as const,
    });
    const storedType = async (org: string) =>
      (await db`SELECT jsonb_typeof(state) AS t FROM guard_calibration_state WHERE org_id = ${org}`)[0]?.t;
    const eventCount = async (org: string) =>
      Number((await db`SELECT count(*) AS n FROM guard_calibration_events WHERE org_id = ${org}`)[0]?.n);
    const seedText = (org: string, text: string) =>
      db`INSERT INTO guard_calibration_state (org_id, state) VALUES (${org}, to_jsonb(${text}::text))`;
    const seedObject = (org: string, text: string) =>
      db`INSERT INTO guard_calibration_state (org_id, state) VALUES (${org}, ${text}::text::jsonb)`;

    it('stores an object on every write path', async () => {
      const org = await newOrg();
      expect(await saveCalibrationState(sql, org, freshCalibrationState(), null)).toBe(true); // first write
      expect(await storedType(org)).toBe('object');
      const read = await getCalibrationState(sql, org);
      expect(await saveCalibrationState(sql, org, { ...read!, theta: 70 }, read)).toBe(true); // compare and save
      expect(await storedType(org)).toBe('object');
      await resetCalibrationState(sql, org); // plain upsert
      expect(await storedType(org)).toBe('object');
      expect(await getCalibrationState(sql, org)).toEqual(freshCalibrationState());
    });

    it('counts every approval verdict, not only the first', async () => {
      const org = await newOrg();
      for (let n = 0; n < 4; n++) {
        expect(await ingestApprovalAdjudication(sql as GuardSql, org, approval(n))).not.toBeNull();
      }
      expect(await ingestApprovalAdjudicationBatch(sql as GuardSql, org, [approval(4), approval(5)])).toBe(2);
      const state = await getCalibrationState(sql, org);
      expect(state).toMatchObject({ labeledTotal: 6, labeledBenign: 3, labeledDenied: 3 });
      expect(state!.agents.agent_a!.n).toBe(6);
      expect(await eventCount(org)).toBe(6);
    });

    it('still refuses a write based on a state somebody else has replaced', async () => {
      const org = await newOrg();
      await saveCalibrationState(sql, org, freshCalibrationState(), null);
      const read = await getCalibrationState(sql, org);
      expect(await saveCalibrationState(sql, org, { ...read!, theta: 60 }, read)).toBe(true);
      expect(await saveCalibrationState(sql, org, { ...read!, theta: 90 }, read)).toBe(false);
      expect((await getCalibrationState(sql, org))!.theta).toBe(60);
    });

    it('lets exactly one of several simultaneous writers win', async () => {
      const org = await newOrg();
      await saveCalibrationState(sql, org, freshCalibrationState(), null);
      const read = await getCalibrationState(sql, org);
      const wins = await Promise.all([51, 52, 53, 54].map((theta) =>
        saveCalibrationState(sql, org, { ...read!, theta }, read)));
      expect(wins.filter(Boolean)).toHaveLength(1);
    });

    // Rows as older releases left them. Before labeledLive and reliefCeiling
    // existed the stored object was smaller than what reading it returns.
    const current: CalibrationState = { ...freshCalibrationState(), labeledTotal: 1, labeledBenign: 1, labeledLive: 1 };
    const older = JSON.stringify({ theta: 80, labeledTotal: 1, labeledBenign: 1, labeledDenied: 0, lossSum: 0, agents: {} });
    it.each([
      ['stored as a string', seedText, JSON.stringify(current)],
      ['stored as a string by an older release', seedText, older],
      ['stored as an object by an older release', seedObject, older],
    ])('keeps learning from a row %s, without the migration', async (_label, seed, text) => {
      const org = await newOrg();
      await seed(org, text);
      expect((await getCalibrationState(sql, org))!.labeledTotal).toBe(1);
      expect(await ingestApprovalAdjudication(sql as GuardSql, org, approval(1))).not.toBeNull();
      expect((await getCalibrationState(sql, org))!.labeledTotal).toBe(2);
      expect(await storedType(org)).toBe('object');
    });

    it('resets an agent alarm on a row stored as a string', async () => {
      const org = await newOrg();
      const alarmed = { ...current, agents: { agent_a: { e: 40, n: 9, denied: 7, alarmed_at: '2026-12-01T00:00:00.000Z' } } };
      await seedText(org, JSON.stringify(alarmed));
      expect(await resetAgentAlarm(sql, org, 'agent_a')).toBe(true);
      expect((await getCalibrationState(sql, org))!.agents.agent_a).toEqual({ e: 1, n: 9, denied: 7, alarmed_at: null });
      expect(await storedType(org)).toBe('object');
    });
  });

  describe('policy suggestions', () => {
    async function negativeTrend(org: string, actionType: string) {
      for (let i = 0; i < 3; i++) {
        const id = `${org}_${actionType}_${i}`;
        await db`INSERT INTO action_records (org_id, action_id, agent_id, action_type, declared_goal)
          VALUES (${org}, ${id}, 'agent_a', ${actionType}, 'fixture')`;
        await db`INSERT INTO feedback (id, org_id, action_id, agent_id, rating, sentiment)
          VALUES (${`fb_${id}`}, ${org}, ${id}, 'agent_a', 1, 'negative')`;
      }
    }

    it('skips an action type the org already has a policy for, and only that one', async () => {
      const org = await newOrg();
      await negativeTrend(org, 'deploy');
      await negativeTrend(org, 'email');
      const now = new Date().toISOString();
      await db`INSERT INTO guard_policies (id, org_id, name, policy_type, rules, active, created_at, updated_at)
        VALUES (${`gp_${org}`}, ${org}, 'Review deploys', 'require_approval',
          ${JSON.stringify({ action_types: ['deploy', 'migrate'], reason: 'fixture' })}, 1, ${now}, ${now})`;
      expect((await generatePolicySuggestions(sql, org)).map((s) => s.action_type)).toEqual(['email']);

      await db`UPDATE guard_policies SET active = 0 WHERE org_id = ${org}`;
      expect((await generatePolicySuggestions(sql, org)).map((s) => s.action_type).sort()).toEqual(['deploy', 'email']);
    });
  });

  describe('outcome progress', () => {
    let seq = 0;
    async function newAction(org: string, progressText?: string, terminal = false) {
      const id = `${org}_act_${seq++}`;
      await db`INSERT INTO action_records (org_id, action_id, agent_id, action_type, declared_goal, status, outcome_status)
        VALUES (${org}, ${id}, 'agent_a', 'deploy', 'fixture', ${terminal ? 'completed' : 'running'}, ${terminal ? 'completed' : 'pending'})`;
      if (progressText !== undefined) {
        await db`UPDATE action_records SET outcome_progress = ${progressText}::text::jsonb WHERE action_id = ${id}`;
      }
      return id;
    }
    /** What an older release left behind: the JSON text as one jsonb string. */
    const asString = (value: unknown) => JSON.stringify(JSON.stringify(value));
    const progressOf = async (id: string) =>
      (await db`SELECT outcome_progress AS p FROM action_records WHERE action_id = ${id}`)[0]?.p;

    it('stores an object, returns an object, and is readable with ->>', async () => {
      const org = await newOrg();
      const id = await newAction(org);
      const progress = { step: 2, of: 5, nested: { note: 'half "done"' } };
      const result = await setActionOutcome(sql as never, org, id, { status: 'partial', progress });
      expect(result).toMatchObject({ ok: true, outcome: { progress } });
      expect((await getActionOutcome(sql as never, org, id))!.progress).toEqual(progress);
      const [row] = await db`SELECT jsonb_typeof(outcome_progress) AS t, outcome_progress->>'step' AS step FROM action_records WHERE action_id = ${id}`;
      expect(row).toEqual({ t: 'object', step: '2' });
    });

    it('keeps SQL NULL when there is no progress', async () => {
      const org = await newOrg();
      const id = await newAction(org);
      await setActionOutcome(sql as never, org, id, { status: 'completed' });
      const [row] = await db`SELECT outcome_progress IS NULL AS empty FROM action_records WHERE action_id = ${id}`;
      expect(row!.empty).toBe(true);
    });

    it('accepts progress holding characters jsonb cannot store', async () => {
      const org = await newOrg();
      const id = await newAction(org);
      const result = await setActionOutcome(sql as never, org, id, {
        status: 'completed', progress: { file: `a${String.fromCharCode(0)}b` },
      });
      expect(result).toMatchObject({ ok: true, outcome: { progress: { file: 'ab' } } });
    });

    it('reads both stored shapes as an object, without the migration', async () => {
      const org = await newOrg();
      const before = await newAction(org, asString({ step: 2 }), true);
      const after = await newAction(org, JSON.stringify({ step: 2 }), true);
      expect((await getActionOutcome(sql as never, org, before))!.progress).toEqual({ step: 2 });
      expect((await getActionOutcome(sql as never, org, after))!.progress).toEqual({ step: 2 });
    });

    it('merges the spawned agent id into a row stored as a string', async () => {
      const org = await newOrg();
      const id = await newAction(org, asString({ step: 2 }), true);
      await updateActionOutcome(sql as never, org, id, {}, { spawnedAgentUuid: 'uuid_1' });
      expect(await progressOf(id)).toEqual({ step: 2, spawned_agent_uuid: 'uuid_1' });
    });

    it('repairs stored rows once, leaves real values alone, and can run again', async () => {
      expect(existsSync(MIGRATION)).toBe(true);
      const org = await newOrg();
      const text = await newAction(org, asString({ step: 2 }), true);
      const list = await newAction(org, asString([1, 2]), true);
      // string || object is an array: what the spawn merge made of a string row.
      const merged = await newAction(org, JSON.stringify([JSON.stringify({ step: 2 }), { spawned_agent_uuid: 'u1' }, { spawned_agent_uuid: 'u2' }]), true);
      const untouched: Array<[string, unknown]> = [];
      for (const value of [{ step: 1 }, 'halfway', '{not json', '42', '{"a":"\\u0000"}', [1, 2], ['{"a":1}'], ['{"a":1}', { b: 2 }], ['x', { spawned_agent_uuid: 'u' }]]) {
        untouched.push([await newAction(org, JSON.stringify(value), true), value]);
      }
      const calibrationOrg = await newOrg();
      await db`INSERT INTO guard_calibration_state (org_id, state) VALUES (${calibrationOrg}, to_jsonb(${JSON.stringify(freshCalibrationState())}::text))`;

      for (let pass = 0; pass < 2; pass++) {
        await repair();
        expect(await progressOf(text)).toEqual({ step: 2 });
        expect(await progressOf(list)).toEqual([1, 2]);
        expect(await progressOf(merged)).toEqual({ step: 2, spawned_agent_uuid: 'u2' });
        for (const [id, value] of untouched) expect(await progressOf(id)).toEqual(value);
        const [row] = await db`SELECT state FROM guard_calibration_state WHERE org_id = ${calibrationOrg}`;
        expect(row!.state).toEqual(freshCalibrationState());
      }
    });
  });

  describe('every other jsonb writer', () => {
    const nul = String.fromCharCode(0);
    const at = '2026-12-01T00:00:00.000Z';
    const check = { id: 'c1', title: `pro${nul}be`, status: 'pass' as const };
    const cleanCheck = { ...check, title: 'probe' };
    const observed = { action_type: 'deploy', declared_goal: 'ship it', act_content_hash: 'h1' };
    const decision = { proposalId: 'p1', rule: 'r1', decision: 'dismissed' as const, reason: null, decidedBy: 'tester' };

    async function newPlan(org: string) {
      const planId = `pa_${org}`;
      const stepId = `ps_${org}`;
      await db`INSERT INTO plan_authorizations (plan_id, org_id, agent_id, declared_goal, status, ttl_minutes, expires_at)
        VALUES (${planId}, ${org}, 'agent_a', 'fixture', 'approved', 60, now() + interval '1 hour')`;
      await db`INSERT INTO plan_authorization_steps (step_id, plan_id, org_id, seq, action_type, step_goal, grant_status)
        VALUES (${stepId}, ${planId}, ${org}, 1, 'deploy', 'fixture', 'approved')`;
      return { planId, stepId };
    }

    /** Write one row through every repository. Returns the ids the reads need. */
    async function writeAll(org: string) {
      const { planId, stepId } = await newPlan(org);
      await stampStepPreview(sql, org, stepId, { decision: 'allow', riskScore: 1, reasons: ['because'] });
      const deviation = await insertPlanDeviation(sql, org, {
        orgId: org, agentId: 'agent_a', planId, actionId: 'act_dev', sessionId: 'ses_dev',
        kind: 'unplanned_action', dimension: 'existence', severity: 'low', declared: { seq: 1 }, observed,
      });
      await insertPostureSnapshot(sql, org, 50, [{ key: 'd1' }] as never);
      await insertLiveCanaryRun(sql, org, { source: 'test', status: 'pass', checks: [check], startedAt: at, finishedAt: at });
      await insertScan(sql, org, {
        content_hash: 'h', findings_count: 1, critical_count: 0, categories: ['override'], risk_level: 'low', recommendation: 'allow',
      });
      await upsertTighteningDecision(sql, org, {
        ...decision, actionType: null, riskLevel: null, findingKey: null, snapshot: { count: 3 }, policyId: null,
      });
      await upsertLooseningDecision(sql, org, { ...decision, actionType: null, policyId: null, snapshot: { count: 4 } } as never);
      await upsertProposalDecision(sql, org, {
        ...decision, suggestedLabel: null, suggestedName: null, provenance: null, ratifyCommand: null, representative: { action_type: 'deploy' },
      } as never);
      return { planId, stepId, deviationId: String(deviation!.deviation_id) };
    }

    /** jsonb_typeof of every listed column that holds a value for this org. */
    async function storedTypes(org: string) {
      const types: Record<string, unknown> = {};
      for (const [table, column] of OTHER_COLUMNS) {
        const rows = await db`SELECT jsonb_typeof(${db(column)}) AS t FROM ${db(table)}
          WHERE ${db(table === 'organizations' ? 'id' : 'org_id')} = ${org} AND ${db(column)} IS NOT NULL`;
        if (rows[0]) types[`${table}.${column}`] = rows[0].t;
      }
      return types;
    }

    /** Turn this org's values into what an older release left behind. */
    async function encodeTwice(org: string) {
      for (const [table, column] of OTHER_COLUMNS) {
        await db`UPDATE ${db(table)} SET ${db(column)} = to_jsonb(${db(column)}::text)
          WHERE ${db(table === 'organizations' ? 'id' : 'org_id')} = ${org} AND jsonb_typeof(${db(column)}) IN ('object', 'array')`;
      }
    }

    async function expectReadsDecoded(org: string, ids: { planId: string }) {
      for (const list of [
        await listDeviationsForPlan(sql, org, ids.planId), await listDeviationsForPlans(sql, org, [ids.planId]),
        await listDeviationsForAction(sql, org, 'act_dev'), await listDeviationsForSession(sql, org, 'ses_dev'),
      ]) expect(list).toMatchObject([{ declared: { seq: 1 }, observed }]);
      expect((await getPlanWithSteps(sql, org, ids.planId))!.steps).toMatchObject([{ preview_reasons: ['because'] }]);
      expect(await listStepsForPlans(sql, org, [ids.planId])).toMatchObject([{ preview_reasons: ['because'] }]);
      expect((await listPostureSnapshots(sql, org))[0]!.dimensions).toEqual([{ key: 'd1' }]);
      expect((await getLatestLiveCanaryRunForOrg(sql, org))!.checks).toEqual([cleanCheck]);
      expect((await listLiveCanaryRunsForOrg(sql, org, 5))[0]!.checks).toEqual([cleanCheck]);
      expect((await listScans(sql, org)).scans[0]!.categories).toEqual(['override']);
      expect((await getTighteningDecisions(sql, org))[0]!.snapshot).toEqual({ count: 3 });
      expect((await getLooseningDecisions(sql, org))[0]!.snapshot).toEqual({ count: 4 });
      expect((await getProposalDecisions(sql, org))[0]!.representative).toEqual({ action_type: 'deploy' });
    }

    it('knows every jsonb column these repositories fill', async () => {
      const org = await newOrg();
      const ids = await writeAll(org);
      const types = await storedTypes(org);
      expect(types).toEqual({
        'calibration_proposal_decisions.representative': 'object',
        'live_canary_runs.checks': 'array',
        'loosening_proposal_decisions.snapshot': 'object',
        'plan_authorization_steps.preview_reasons': 'array',
        'plan_deviations.declared': 'object',
        'plan_deviations.observed': 'object',
        'posture_snapshots.dimensions': 'array',
        'prompt_injection_scans.categories': 'array',
        'tightening_proposal_decisions.snapshot': 'object',
      });
      await expectReadsDecoded(org, ids);
    });

    it('reads rows an older release encoded twice, without the migration', async () => {
      const org = await newOrg();
      const ids = await writeAll(org);
      await encodeTwice(org);
      expect(new Set(Object.values(await storedTypes(org)))).toEqual(new Set(['string']));
      await expectReadsDecoded(org, ids);
      expect((await deleteTighteningDecision(sql, org, 'p1'))!.snapshot).toEqual({ count: 3 });
      expect((await deleteLooseningDecision(sql, org, 'p1'))!.snapshot).toEqual({ count: 4 });
      const revoked = await reviewPlan(sql, org, ids.planId, { verdict: 'revoke', reviewedBy: 'operator', ttlClampMinutes: 60 });
      expect(revoked!.steps).toMatchObject([{ preview_reasons: ['because'] }]);
    });

    it.each(['approve', 'deny'] as const)('returns decoded preview reasons from the %s verdict', async (verdict) => {
      const org = await newOrg();
      const { planId } = await writeAll(org);
      await encodeTwice(org);
      await db`UPDATE plan_authorizations SET status = 'pending' WHERE plan_id = ${planId}`;
      const reviewed = await reviewPlan(sql, org, planId, { verdict, reviewedBy: 'operator', ttlClampMinutes: 60 });
      expect(reviewed!.steps).toMatchObject([{ preview_reasons: ['because'] }]);
    });

    it.each([['written now', false], ['stored by an older release', true]])(
      'adds the observed action to the plan when a deviation %s is accepted', async (_label, legacy) => {
        const org = await newOrg();
        const { planId, deviationId } = await writeAll(org);
        if (legacy) await encodeTwice(org);
        const resolved = await resolveDeviation(sql, org, deviationId, { resolution: 'accepted', resolvedBy: 'operator', planId });
        expect(resolved!.observed).toEqual(observed);
        expect(await amendPlanFromDeviation(sql, org, planId, resolved!)).toMatchObject({
          action_type: 'deploy', step_goal: 'ship it', act_content_hash: 'h1', seq: 2, grant_status: 'approved',
        });
      });

    it.each([['written now', false], ['stored by an older release', true]])(
      'keeps the raw trial source of a workspace %s when the trial is snapshotted', async (_label, legacy) => {
        const { orgId } = await provisionHostedWorkspace(sql, {
          trialDays: 7, trialActionCap: 10, mintSource: 'hn', mintSourceRaw: { utm_source: 'hn' },
        });
        orgs.push(orgId);
        expect(await storedTypes(orgId)).toEqual({ 'organizations.trial_mint_source_raw': 'object' });
        if (legacy) await encodeTwice(orgId);
        expect(await snapshotTrialFunnelFacts(sql, orgId)).toEqual({ snapshotted: true });
        const [row] = await db`SELECT mint_source_raw AS raw FROM hosted_trial_snapshots WHERE org_id = ${orgId}`;
        expect(row!.raw).toEqual({ utm_source: 'hn' });
      });

    it.each([
      ['an object', { step: 2 }, { step: 2 }],
      ['the text an older instance exported', '{"step":2}', { step: 2 }],
      ['the array an older instance exported', ['{"step":2}', { spawned_agent_uuid: 'u1' }], { step: 2, spawned_agent_uuid: 'u1' }],
      ['an object with a character jsonb cannot store', { note: `a${nul}b` }, { note: 'ab' }],
      ['a plain text', 'halfway', 'halfway'],
      ['nothing', null, null],
    ])('imports outcome progress that is %s', async (_label, progress, expected) => {
      const org = await newOrg();
      const id = `${org}_import`;
      const { counts } = await importWorkspaceBundle(sql, org, {
        format: 'dashclaw-workspace-bundle', version: 1, exported_at: at, org: { id: 'elsewhere', name: null }, counts: {},
        tables: { action_records: [{ action_id: id, agent_id: 'a', action_type: 'deploy', declared_goal: 'g', status: 'completed', outcome_progress: progress }] },
      } as never);
      expect(counts.action_records).toEqual({ imported: 1, skipped: 0 });
      const [row] = await db`SELECT outcome_progress AS p FROM action_records WHERE action_id = ${id}`;
      expect(row!.p).toEqual(expected);
    });

    it('repairs every column once, leaves real values alone, and can run again', async () => {
      const org = await newOrg();
      await writeAll(org);
      await db`UPDATE organizations SET trial_mint_source_raw = '{"utm_source":"hn"}' WHERE id = ${org}`;
      await db`INSERT INTO hosted_trial_snapshots (org_id, minted_at, key_used, action_count, retained_week1, mint_source_raw)
        VALUES (${org}, now(), false, 0, false, '{"utm_source":"hn"}')`;
      const before = await storedTypes(org);
      expect(Object.keys(before).sort()).toEqual(OTHER_COLUMNS.map((c) => c.join('.')).sort());

      const plain = await newOrg();
      const plainPlan = await newPlan(plain);
      const values = ['halfway', '{not json', '42', '{"a":"\\u0000"}', { a: 1 }];
      for (const [i, value] of values.entries()) {
        await db`INSERT INTO plan_deviations (deviation_id, org_id, agent_id, plan_id, kind, dimension, severity, observed)
          VALUES (${`${plain}_${i}`}, ${plain}, 'a', ${plainPlan.planId}, 'goal_drift', 'goal', 'low', ${JSON.stringify(value)}::text::jsonb)`;
      }

      await encodeTwice(org);
      for (let pass = 0; pass < 2; pass++) {
        await repair(MIGRATION_OTHERS);
        expect(await storedTypes(org)).toEqual(before);
        const kept = await db`SELECT observed FROM plan_deviations WHERE org_id = ${plain} ORDER BY deviation_id`;
        expect(kept.map((r) => r.observed)).toEqual(values);
      }
    });
  });
});
