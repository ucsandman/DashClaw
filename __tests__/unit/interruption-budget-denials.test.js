/**
 * An ask a person denied never counts toward the interruption limit
 * (docs/DECISIONS.md, 2026-12-30), seen from the guard's own verdict. The SQL
 * itself runs against a real Postgres in scripts/policy-smoke.mjs, check T2.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetGuardCaches, evaluateGuard } from '@/lib/guard';
import { getInterruptVolumeByPolicy, getRecentInterruptGoals } from '@/lib/repositories/loosening.repository';

const COMMAND = 'Bash: git push --force origin main';
const RULE = {
  id: 'gp_push', name: 'Hold force push', policy_type: 'risk_threshold', active: 1,
  rules: JSON.stringify({ threshold: 70, action: 'require_approval' }),
};

function makeSql({ goals = [], volume = [] }) {
  const respond = (text) => {
    if (text.includes('AS denied') && text.includes('AS created_at')) return goals;
    if (text.includes('AS example_decision_ids')) return volume;
    if (text.includes('FROM guard_policies')) return [RULE];
    return [];
  };
  const sql = (strings) => {
    const p = Promise.resolve(respond(strings.join('?')));
    p.catch = (fn) => p.then(undefined, fn);
    return p;
  };
  sql.query = vi.fn(async (text) => respond(text));
  return sql;
}

const asks = (n, denied) => Array.from({ length: n }, () => ({
  declared_goal: COMMAND, matched_policies: '["gp_push"]', created_at: new Date().toISOString(), denied,
}));

let n = 0;
const verdict = (sql) => evaluateGuard(`org_denials_${++n}`, {
  action_type: 'deploy', agent_id: 'agent_1', declared_goal: COMMAND, client_capabilities: ['execution_claims'],
}, sql);

describe('the guard and asks a person denied', () => {
  beforeEach(() => __resetGuardCaches());

  it('still holds a command that was denied far more often than the limit', async () => {
    const result = await verdict(makeSql({ goals: asks(200, true) }));
    expect(result.decision).toBe('require_approval');
    expect(result.matched_policies).not.toContain('builtin:shape_budget');
  });

  it('still falls back to a warning when nobody answered, and says why', async () => {
    const result = await verdict(makeSql({ goals: asks(11, false) }));
    expect(result.decision).toBe('warn');
    expect(result.matched_policies).toContain('builtin:shape_budget');
    expect(result.warnings.join(' ')).toContain('without being denied');
  });

  it('still falls back for a whole rule over its own limit', async () => {
    const result = await verdict(makeSql({ volume: [{ policy_id: 'gp_push', fired: 51 }] }));
    expect(result.decision).toBe('warn');
    expect(result.matched_policies).toContain('builtin:interruption_budget');
  });

  it.each([
    ['the rule count', getInterruptVolumeByPolicy],
    ['the command count', getRecentInterruptGoals],
  ])('%s reads the answer, also for a decision row without its own action', async (_name, load) => {
    const sql = makeSql({});
    await load(sql, 'org_1', 24);
    const [text] = sql.query.mock.calls[0];
    expect(text).toContain('ar.guard_decision_id = gd.id');
    expect(text).toContain('[HITL Decision: DENY');
    expect(text).toContain('NOT a.linked');
    // An approval on the same row wins over an older denial mark.
    expect(text).toContain('ar.approved_by IS NULL');
  });
});
