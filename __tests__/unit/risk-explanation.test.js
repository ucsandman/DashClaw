import { beforeEach, describe, expect, it } from 'vitest';
import { explainRiskBreakdown, summarizeRiskBreakdown } from '@/lib/risk-explanation';
import { evaluateGuard, __resetGuardCaches } from '@/lib/guard.js';

// The panel's arithmetic must hold for every record it prints. These cases
// cover the ways a score can be reached, then real guard output.

const base = (over = {}) => ({
  base: { action_type: 'research', score: 10 },
  modifiers: [],
  server_total: 10,
  template: null,
  client_reported: null,
  effective: 10,
  predictive: null,
  evidence_derived: null,
  final: 10,
  ...over,
});
const history = (adjustment, over = {}) => ({
  adjustment, statistical_adjustment: adjustment, llm: null, basis: 'history',
  failure_rate: 0.3, total_actions: 12, velocity: 2, ...over,
});
const winners = (r) => r.scores.filter((s) => s.highest).map((s) => s.key);

describe('explainRiskBreakdown', () => {
  it('takes the highest of three scores, then adds 5 for no history', () => {
    const r = explainRiskBreakdown(base({
      template: { id: 'rt', name: 'Production Safety', score: 15 },
      client_reported: 10,
      effective: 15,
      predictive: { adjustment: 5, statistical_adjustment: 5, llm: null, basis: 'no_history', total_actions: 0, failure_rate: 0, velocity: 0 },
      final: 20,
    }));
    expect(r.scores.map((s) => s.score)).toEqual([10, 15, 10]);
    expect(winners(r)).toEqual(['template']);
    expect(r.adjustments).toMatchObject([{ label: 'No history yet', amount: '+5' }]);
    expect(r.how).toBe('15 + 5 = 20');
    expect(r.gaps).toEqual([]);
  });

  it('explains the points inside the own score instead of listing them as rivals', () => {
    const r = explainRiskBreakdown(base({
      base: { action_type: 'deploy', score: 75 },
      modifiers: [{ factor: 'irreversible', delta: 15 }, { factor: 'systems:production', delta: 10 }, { factor: 'goal:secret-pattern', delta: 15 }],
      server_total: 100, effective: 100, final: 100,
    }));
    expect(r.scores).toHaveLength(1);
    expect(r.scores[0].detail).toBe(
      'deploy starts at 75, +15 cannot be undone, +10 touches production, +15 the goal mentions a secret or key, capped at 100',
    );
    expect(r.how).toBe('the starting score, with nothing added');
  });

  it('shows the score read from the call itself when that one is the highest', () => {
    const r = explainRiskBreakdown(base({
      evidence_derived: {
        derived_action_type: 'security', base_risk: 60, total: 90, mismatch: true, flags: [],
        modifiers: [
          { reason: 'UPDATE/DELETE without WHERE', delta: 20 },
          { reason: 'declared/derived mismatch (declared research → derived security)', delta: 10 },
        ],
      },
      effective: 90, final: 90,
    }));
    expect(winners(r)).toEqual(['evidence']);
    expect(r.scores[1].detail).toBe(
      'read as security, which starts at 60, +20 UPDATE/DELETE without WHERE, +10 not what the agent said it was',
    );
    expect(r.gaps).toEqual([]);
  });

  it('marks every score in a tie', () => {
    const r = explainRiskBreakdown(base({ client_reported: 10 }));
    expect(winners(r)).toEqual(['server', 'agent']);
    expect(r.tied).toBe(true);
  });

  it.each([
    ['a negative adjustment', 70, history(0, { adjustment: -12, llm: { adjustment: -12, model: 'm', reasoning: 'clean' } }), 58, '70 - 12 = 58'],
    ['a score capped at 100', 95, history(10), 100, '95 + 10 = 105, capped at 100'],
    ['a score raised to 0', 5, history(0, { adjustment: -20, llm: { adjustment: -20, model: 'm', reasoning: '' } }), 0, '5 - 20 = -15, raised to 0'],
    ['a fraction the agent sent', 22.5, history(10), 33, '22.5 + 10 = 32.5, rounded to 33'],
    ['history that changes nothing', 40, history(0), 40, 'the highest score, with nothing added'],
  ])('%s', (_name, effective, predictive, final, how) => {
    const r = explainRiskBreakdown(base({ client_reported: effective, server_total: Math.min(10, effective), effective, predictive, final }));
    expect(r.how).toBe(how);
    expect(r.gaps).toEqual([]);
  });

  it('keeps the AI review as its own line, with its reason', () => {
    const r = explainRiskBreakdown(base({
      base: { action_type: 'apply', score: 60 }, server_total: 60, effective: 60,
      predictive: history(10, { adjustment: 18, llm: { adjustment: 8, model: 'some-model', reasoning: 'Two failed writes' } }),
      final: 78,
    }));
    expect(r.adjustments.map((a) => [a.label, a.amount])).toEqual([['History', '+10'], ['AI review of recent actions', '+8']]);
    expect(r.adjustments[1].detail).toBe('some-model: Two failed writes');
    expect(r.how).toBe('60 + 10 + 8 = 78');
  });

  it('shows one line for an older record that kept only the total', () => {
    const r = explainRiskBreakdown(base({ predictive: { adjustment: 15, basis: 'history', total_actions: 8, failure_rate: 0.75 }, final: 25 }));
    expect(r.adjustments).toEqual([{ label: 'History', detail: '8 actions of this kind in 30 days, 75% failed, not counting ordinary command errors', amount: '+15' }]);
    expect(r.how).toBe('10 + 15 = 25');
  });

  it('has no adjustment line when none was made', () => {
    expect(explainRiskBreakdown(base({ predictive: { adjustment: 0, llm: null } })).adjustments).toEqual([]);
  });

  it('says so instead of printing a sum that does not hold', () => {
    const wrongFinal = explainRiskBreakdown(base({ predictive: history(5), final: 44 }));
    expect(wrongFinal.how).toBe('');
    expect(wrongFinal.gaps[0]).toContain('come to 15, but the saved score is 44');

    const unknownStart = explainRiskBreakdown(base({ effective: 40, final: 40 }));
    expect(winners(unknownStart)).toEqual([]);
    expect(unknownStart.gaps[0]).toContain('started from 40');

    const wrongPoints = explainRiskBreakdown(base({ base: { action_type: 'fix', score: 20 }, server_total: 35, effective: 35, final: 35 }));
    expect(wrongPoints.scores[0].detail).toBe('fix starts at 20, saved as 35');

    expect(explainRiskBreakdown({ final: 30 }).gaps[0]).toContain('Only the final score of 30 was saved');
  });

  it.each([[null], [undefined], ['x'], [[]], [{}], [{ final: '20' }]])('returns null for %j', (value) => {
    expect(explainRiskBreakdown(value)).toBeNull();
  });

  it('survives malformed parts', () => {
    const r = explainRiskBreakdown({ final: 10, effective: 10, base: { score: 10 }, modifiers: [null, { factor: 'x' }], template: 'no', evidence_derived: 3, predictive: [] });
    expect(r.how).toBe('the starting score, with nothing added');
  });
});

describe('summarizeRiskBreakdown', () => {
  const noHistory = { adjustment: 5, statistical_adjustment: 5, llm: null, basis: 'no_history' };

  it('says which score won, then the sum', () => {
    expect(summarizeRiskBreakdown(base({ template: { name: 'Private name', score: 15 }, client_reported: 10, effective: 15, predictive: noHistory, final: 20 })))
      .toBe('Highest of DashClaw 10, risk template 15, agent 10 is 15. No history yet: 15 + 5 = 20.');
  });

  it.each([
    ['one score', {}, 'Starting score: DashClaw 10. Nothing added.'],
    ['a capped result', { client_reported: 95, effective: 95, predictive: history(10), final: 100 },
      'Highest of DashClaw 10, agent 95 is 95. History: 95 + 10 = 105, capped at 100.'],
    ['a rounded score', { client_reported: 22.4, effective: 22.4, final: 22 },
      'Highest of DashClaw 10, agent 22.4 is 22.4. Nothing added, rounded to 22.'],
    ['the call itself winning', { evidence_derived: { derived_action_type: 'security', base_risk: 60, modifiers: [], total: 60 }, effective: 60, final: 60 },
      'Highest of DashClaw 10, the call itself 60 is 60. Nothing added.'],
  ])('%s', (_name, over, line) => {
    expect(summarizeRiskBreakdown(base(over))).toBe(line);
  });

  it('shows no sum for a record that does not add up', () => {
    const line = summarizeRiskBreakdown(base({ predictive: noHistory, final: 60 }));
    expect(line).not.toContain('=');
    expect(line).toContain('the saved score is 60');
  });

  it('keeps the template name and the model output off a page made to be shared', () => {
    const line = summarizeRiskBreakdown(base({
      template: { name: 'Private name', score: 15 }, effective: 15,
      predictive: history(0, { adjustment: 8, llm: { adjustment: 8, model: 'some-model', reasoning: 'Private reason' } }), final: 23,
    }));
    expect(line).toBe('Highest of DashClaw 10, risk template 15 is 15. AI review of recent actions: 15 + 8 = 23.');
  });

  it('returns null when there is nothing to explain', () => {
    expect(summarizeRiskBreakdown(null)).toBeNull();
    expect(summarizeRiskBreakdown({})).toBeNull();
  });
});

describe('explainRiskBreakdown on real guard output', () => {
  beforeEach(() => __resetGuardCaches());

  const sqlFor = ({ template, stats }) => Object.assign(
    async (strings) => {
      const q = Array.isArray(strings) ? strings.join(' ') : '';
      if (q.includes('FROM settings')) return [{ key: 'PREDICTIVE_RISK_ENABLED', value: 'true' }];
      if (q.includes('FROM risk_templates')) return template ? [{ id: 'rt', name: 'T', status: 'active', action_type: null, base_risk: template, rules: [] }] : [];
      return [];
    },
    { query: async (q) => (stats && String(q).includes('FROM action_records') ? [stats] : []) },
  );

  it('always reaches the saved score, with no gap', async () => {
    const calls = [
      { action_type: 'research', declared_goal: 'read the docs' },
      { action_type: 'deploy', declared_goal: 'deploy with the api key', systems_touched: ['production', 'shell'], reversible: false },
      { action_type: 'test', act: { kind: 'sql', statement: 'DELETE FROM users' } },
      { action_type: 'research', act: { kind: 'http', request: { method: 'GET', url: 'http://localhost/health' } } },
      { action_type: 'other', act: { kind: 'shell', command: 'rm -rf / && git push --force' } },
    ];
    const statsList = [
      null,
      { total: '10', failures: '8', avg_risk: '60', recent_count: '8' },
      { total: '50', failures: '0', avg_risk: '10', recent_count: '1' },
    ];
    let n = 0;
    for (const call of calls) for (const template of [0, 15, 97]) for (const risk_score of [undefined, 10, 22.5, 250]) for (const stats of statsList) {
      __resetGuardCaches();
      const result = await evaluateGuard(`org_${n += 1}`, { agent_id: 'a', ...call, ...(risk_score === undefined ? {} : { risk_score }) }, sqlFor({ template, stats }));
      const r = explainRiskBreakdown(JSON.parse(JSON.stringify(result.risk_breakdown)));
      const label = JSON.stringify({ call, template, risk_score, stats });
      expect(r.gaps, label).toEqual([]);
      expect(r.final, label).toBe(result.risk_score);
      expect(winners(r).length, label).toBeGreaterThan(0);
      for (const s of r.scores) expect(s.detail, label).not.toContain('saved as');
    }
  });
});
