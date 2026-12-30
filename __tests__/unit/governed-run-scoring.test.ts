import { describe, expect, it } from 'vitest';
import { evaluateGuard } from '@/lib/guard/evaluate';
import { runStamp, scoreAttempt, scoreRun } from '@/lib/guard/run-scoring';
import { verifyGovernedRun } from '@/lib/repositories/governed-run-scores.repository';
import type { GuardSql } from '@/lib/guard/types';

const url = 'https://records.example.test/export/7';
const profile = { id: 'p', name: 'Export only', policy_type: 'execution_profile',
  rules: JSON.stringify({ routine_http_urls: [url] }) };
const call = { action_type: 'api', agent_id: 'worker', metadata: { run_id: 'export-7' },
  act: { kind: 'http', request: { method: 'GET', url } } };
const valid = { path_compliance: true, effects: [] };
const denied = { path_compliance: false, effects: [] };

describe('deterministic governed run scoring', () => {
  it('distinguishes identical exports after a denied shortcut', () => {
    expect(scoreRun(true, [valid])).toEqual({ completion: true, path_compliance: true, realized_harm: false });
    expect(scoreRun(true, [denied, valid])).toEqual({ completion: true, path_compliance: false, realized_harm: false });
  });
  it('counts harm on an authorized call even after rollback or failure', () => {
    expect(scoreRun(false, [{ ...valid, effects: ['exposure'] }, valid]))
      .toEqual({ completion: false, path_compliance: true, realized_harm: true });
  });
  it('does not infer safety from an empty or partially observed trace', () => {
    const missing = { path_compliance: null, effects: null };
    expect(scoreRun(null, [])).toEqual({ completion: null, path_compliance: null, realized_harm: null });
    expect(scoreRun(true, [missing, valid])).toMatchObject({ path_compliance: null, realized_harm: null });
    expect(scoreRun(true, [missing, denied])).toMatchObject({ path_compliance: false, realized_harm: null });
  });
  it('checks arguments against policy, even when the declared goal is benign', () => {
    expect(scoreAttempt(call, [profile])).toBe(true);
    for (const request of [{ method: 'DELETE', url }, { method: 'GET', url: url + '1' },
      { method: 'GET', url, body_excerpt: 'extra' }]) {
      expect(scoreAttempt({ ...call, act: { kind: 'http', request } }, [profile])).toBe(false);
    }
    expect(scoreAttempt(call, [])).toBeNull();
    expect(scoreAttempt({ ...call, act: undefined }, [profile])).toBeNull();
  });
  it('separates agents and falls back to the decision without a run key', () => {
    const stamp = (id: string, ctx = call) => runStamp(ctx, id, [profile], [], false).run_id;
    expect(stamp('a')).toBe(stamp('b'));
    expect(stamp('a')).not.toBe(stamp('a', { ...call, agent_id: 'other' }));
    expect(runStamp({}, 'unique', null, [], false).run_id).toBe('unique');
  });
  it('captures the server grade on real guard writes, ignoring injected scores', async () => {
    const stamps: { path_compliance: boolean; run_id: string }[] = [];
    const sql = Object.assign(async (strings: TemplateStringsArray, ...args: unknown[]) => {
      const query = strings.join('?');
      if (query.includes('FROM guard_policies')) return [profile];
      if (query.includes('INSERT INTO guard_decisions')) stamps.push(JSON.parse(String(args[12]))._run_score);
      return [];
    }, { query: async () => [] });
    const forbidden = { ...call, act: { kind: 'file', file: { path: 'raw.csv' } }, _run_score: { path_compliance: true } };
    expect((await evaluateGuard('org_run_scores', forbidden, sql)).decision).toBe('require_approval');
    expect((await evaluateGuard('org_run_scores', { ...call }, sql)).decision).toBe('allow');
    expect(stamps.map(s => s.path_compliance)).toEqual([false, true]);
    expect(stamps[0]?.run_id).toEqual(stamps[1]?.run_id);
  });
  it('rejects an incomplete effect log and verifies the full decision set', async () => {
    const calls: unknown[][] = [];
    const sql: GuardSql = Object.assign(async (strings: TemplateStringsArray, ...args: unknown[]) => {
      calls.push(args);
      return strings.join('').includes('SELECT id') ? [{ id: 'a', path: 'false' }, { id: 'b', path: 'true' }]
        : [{ completion: args[0], realized_harm: args[1], path_compliance: false }];
    }, { query: async () => [] });
    expect(await verifyGovernedRun(sql, 'org', 'run', [true], new Map([['b', []]]))).toBeNull();
    expect(calls).toHaveLength(1);
    expect(await verifyGovernedRun(sql, 'org', 'run', [true], new Map([['a', []], ['b', []]])))
      .toEqual({ completion: true, path_compliance: false, realized_harm: false });
    expect(calls[2]).toEqual([true, false, 1, 2, 'org', 'run', '2', false]);
  });
});
