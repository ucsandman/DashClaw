/**
 * postgres.js JSON-encodes a parameter the server reports as jsonb, so
 * `${JSON.stringify(x)}::jsonb` stores or compares a JSON string. The proof on
 * a real server, for both drivers, is __tests__/integration/jsonb-encoding.test.ts.
 * This suite runs without a database: it pins the cast, and the handling of
 * rows that older releases already stored as strings.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { freshCalibrationState } from '../../app/lib/guard/calibration';
import { decodeJsonColumns, decodeStoredJson, toJsonbText } from '../../app/lib/jsonb';
import { generatePolicySuggestions } from '../../app/lib/policy-suggestions';
import { getActionOutcome, setActionOutcome, updateActionOutcome } from '../../app/lib/repositories/actions.repository';
import { getCalibrationState, saveCalibrationState } from '../../app/lib/repositories/calibration-state.repository';
import { upsertProposalDecision } from '../../app/lib/repositories/calibration.repository';
import { provisionHostedWorkspace } from '../../app/lib/repositories/hosted-workspace.repository';
import { insertLiveCanaryRun } from '../../app/lib/repositories/live-canary.repository';
import { upsertLooseningDecision } from '../../app/lib/repositories/loosening.repository';
import { insertPlanDeviation } from '../../app/lib/repositories/plan-deviations.repository';
import { stampStepPreview } from '../../app/lib/repositories/plans.repository';
import { insertPostureSnapshot } from '../../app/lib/repositories/posture.repository';
import { insertScan } from '../../app/lib/repositories/promptInjection.repository';
import { upsertTighteningDecision } from '../../app/lib/repositories/tightening.repository';
import { importWorkspaceBundle } from '../../app/lib/repositories/workspace-bundle.repository';
import type { SqlTag } from '../../app/lib/types/db';

type Row = Record<string, unknown>;

/** Records each statement and answers by the first matching fragment. */
function fakeSql(answers: Array<[fragment: string, rows: Row[]]>) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    calls.push({ text, values });
    return answers.find(([fragment]) => text.includes(fragment))?.[1] ?? [];
  }) as unknown as SqlTag;
  sql.query = async (text: string, values: unknown[] = []) => {
    calls.push({ text, values });
    return [];
  };
  return { sql, find: (fragment: string) => calls.find((c) => c.text.includes(fragment)) };
}

describe('a bound JSON text is never cast straight to jsonb', () => {
  it('holds everywhere under app/', () => {
    const files = (readdirSync('app', { recursive: true }) as string[]).filter((f) => /\.(ts|tsx|js|jsx|mjs)$/.test(f));
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.filter((f) => /\}::jsonb\b/.test(readFileSync(path.join('app', f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('holds for the policy lookup', async () => {
    const { sql, find } = fakeSql([['FROM feedback', [{ agent_id: 'a', action_type: 'deploy', negative_count: 3, avg_rating: 1 }]]]);
    await generatePolicySuggestions(sql, 'org_1');
    expect(find('FROM guard_policies')!.text).toContain('rules::jsonb @> ?::text::jsonb');
  });

  it('holds for outcome progress', async () => {
    const { sql, find } = fakeSql([]);
    await setActionOutcome(sql as never, 'org_1', 'act_1', { status: 'partial', progress: { step: 1 } });
    expect(find('UPDATE action_records')!.text).toMatch(/outcome_progress = \?::text::jsonb/);
  });

  it('holds for every calibration write, which has no cast to fall back on', async () => {
    const state = freshCalibrationState();
    for (const expected of [undefined, null, state]) {
      const { sql, find } = fakeSql([['SELECT state', [{ state }]]]);
      await saveCalibrationState(sql, 'org_1', state, expected);
      const write = find(expected ? 'UPDATE guard_calibration_state' : 'INSERT INTO guard_calibration_state')!;
      expect(write.text.match(/\?::text::jsonb/g)).toHaveLength(expected ? 2 : 1);
    }
  });
});

describe('every repository that fills a jsonb column casts through text', () => {
  const marker = { marker: 1 };
  const decision = { proposalId: 'p', rule: 'r', decision: 'dismissed', snapshot: marker, representative: marker };
  const writers: Array<[string, number, (sql: SqlTag) => Promise<unknown>]> = [
    ['INSERT INTO calibration_proposal_decisions', 1, (sql) => upsertProposalDecision(sql, 'o', decision as never)],
    ['INSERT INTO tightening_proposal_decisions', 1, (sql) => upsertTighteningDecision(sql, 'o', decision as never)],
    ['INSERT INTO loosening_proposal_decisions', 1, (sql) => upsertLooseningDecision(sql, 'o', decision as never)],
    ['INSERT INTO live_canary_runs', 1, (sql) => insertLiveCanaryRun(sql, 'o', { checks: [marker] } as never)],
    ['INSERT INTO posture_snapshots', 1, (sql) => insertPostureSnapshot(sql, 'o', 1, [marker] as never)],
    ['INSERT INTO prompt_injection_scans', 1, (sql) => insertScan(sql, 'o', { categories: [marker] } as never)],
    ['INSERT INTO plan_deviations', 2, (sql) => insertPlanDeviation(sql, 'o', { declared: marker, observed: marker } as never)],
    ['UPDATE plan_authorization_steps', 1, (sql) => stampStepPreview(sql, 'o', 's', { decision: 'allow', riskScore: 1, reasons: [marker] })],
    ['INSERT INTO organizations', 1, (sql) => provisionHostedWorkspace(sql, { trialDays: 1, trialActionCap: 1, mintSourceRaw: marker as never })],
    ['INSERT INTO action_records', 1, (sql) => importWorkspaceBundle(sql, 'o', { format: 'dashclaw-workspace-bundle', version: 1, tables: { action_records: [{ action_id: 'a', outcome_progress: marker }] } } as never)],
  ];
  it.each(writers)('%s', async (statement, count, write) => {
    const { sql, find } = fakeSql([]);
    await write(sql);
    const call = find(statement)!;
    expect(call.values.filter((v) => typeof v === 'string' && v.includes('"marker":1'))).toHaveLength(count);
    expect(call.text.match(/(\?|\$\d+)::text::jsonb/g)).toHaveLength(count);
    expect(call.text).not.toMatch(/(\?|\$\d+)::jsonb/);
  });
});

describe('jsonb helpers', () => {
  it('drops characters jsonb rejects and keeps null as SQL NULL', () => {
    expect(toJsonbText({ a: `x${String.fromCharCode(0)}y` })).toBe('{"a":"xy"}');
    expect(toJsonbText(null)).toBeNull();
    expect(toJsonbText(undefined)).toBeNull();
    expect(toJsonbText([])).toBe('[]');
  });

  it('decodes only text that holds an object or an array', () => {
    expect(decodeStoredJson('{"a":1}')).toEqual({ a: 1 });
    expect(decodeStoredJson('[1]')).toEqual([1]);
    for (const same of ['plain', '42', 'null', '{bad', '', 7, null, undefined]) expect(decodeStoredJson(same)).toBe(same);
  });

  it('touches only the named columns, and returns the same row when there is nothing to do', () => {
    const row = { a: '{"x":1}', b: '{"x":1}' };
    expect(decodeJsonColumns(row, ['a'])).toEqual({ a: { x: 1 }, b: '{"x":1}' });
    const fine = { a: { x: 1 } };
    expect(decodeJsonColumns(fine, ['a'])).toBe(fine);
  });
});

describe('rows already stored as a JSON string', () => {
  it('compares calibration state with the stored value, not with its decoded form', async () => {
    const stored = JSON.stringify({ theta: 80, labeledTotal: 1, agents: {} }); // also lacks newer fields
    const { sql, find } = fakeSql([['SELECT state', [{ state: stored }]], ['UPDATE', [{ org_id: 'org_1' }]]]);
    const read = await getCalibrationState(sql, 'org_1');
    expect(read!.labeledTotal).toBe(1);
    expect(await saveCalibrationState(sql, 'org_1', freshCalibrationState(), read)).toBe(true);
    expect(find('UPDATE guard_calibration_state')!.values).toContain(JSON.stringify(stored));
  });

  it('refuses the write when the row changed or vanished since it was read', async () => {
    const read = freshCalibrationState();
    for (const rows of [[{ state: { ...read, theta: 61 } }], []]) {
      const { sql, find } = fakeSql([['SELECT state', rows]]);
      expect(await saveCalibrationState(sql, 'org_1', read, read)).toBe(false);
      expect(find('UPDATE')).toBeUndefined();
    }
  });

  it('ignores the order of agents when comparing', async () => {
    const entry = { e: 1, n: 1, denied: 0, alarmed_at: null };
    const { sql } = fakeSql([
      ['SELECT state', [{ state: { ...freshCalibrationState(), agents: { b: entry, a: entry } } }]],
      ['UPDATE', [{ org_id: 'org_1' }]],
    ]);
    const read = { ...freshCalibrationState(), agents: { a: entry, b: entry } };
    expect(await saveCalibrationState(sql, 'org_1', read, read)).toBe(true);
  });

  it.each([
    ['an object', { step: 2 }, { step: 2 }],
    ['the object as text', '{"step":2}', { step: 2 }],
    ['the array the spawn merge built from text', ['{"step":2}', { spawned_agent_uuid: 'u1' }], { step: 2, spawned_agent_uuid: 'u1' }],
    ['a plain text', 'halfway', 'halfway'],
    ['a number as text', '42', '42'],
    ['an ordinary list', ['{"step":2}', { other: 1 }], ['{"step":2}', { other: 1 }]],
    ['nothing', null, null],
  ])('reads progress stored as %s', async (_label, stored, expected) => {
    const { sql } = fakeSql([['outcome_progress', [{ action_id: 'act_1', outcome_progress: stored }]]]);
    expect((await getActionOutcome(sql as never, 'org_1', 'act_1'))!.progress).toEqual(expected);
  });

  it('hands the spawn merge the decoded object, and nothing when the row is fine', async () => {
    for (const [stored, bound] of [['{"step":2}', true], [{ step: 2 }, false]] as const) {
      const { sql, find } = fakeSql([['SELECT', [{ action_id: 'act_1', outcome_progress: stored }]]]);
      await updateActionOutcome(sql as never, 'org_1', 'act_1', {}, { spawnedAgentUuid: 'u1' });
      expect(find('UPDATE action_records')!.values.includes('{"step":2}')).toBe(bound);
    }
  });
});
