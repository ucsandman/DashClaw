import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockExecuteCompletion } = vi.hoisted(() => ({
  mockExecuteCompletion: vi.fn(),
}));

vi.mock('@/lib/providers.js', () => ({
  executeCompletion: mockExecuteCompletion,
}));

import {
  computeStatisticalAdjustment,
  assessRiskWithLLM,
  getPredictiveRisk,
} from '@/lib/predictive-risk.js';
import { createSqlMock } from '../helpers.js';

describe('predictive-risk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('computeStatisticalAdjustment', () => {
    it('returns +15 for >50% failure rate', () => {
      const stats = { total: 10, failures: 6, avg_risk: 50, recent_count: 1 };
      const adj = computeStatisticalAdjustment(stats);
      expect(adj.adjustment).toBe(15);
    });

    it('returns +10 for 25-50% failure rate', () => {
      const stats = { total: 10, failures: 3, avg_risk: 50, recent_count: 1 };
      const adj = computeStatisticalAdjustment(stats);
      expect(adj.adjustment).toBe(10);
    });

    it('charges NO velocity tax to a clean high-velocity agent (item 5 decision a)', () => {
      // June "risk 100" specimens: thousands of actions, failure_rate 0, high
      // velocity — the old flat +5 taxed exactly the healthiest agents.
      const stats = { total: 5000, failures: 0, avg_risk: 20, recent_count: 50 };
      const adj = computeStatisticalAdjustment(stats);
      expect(adj.adjustment).toBe(0);
      expect(adj.velocity).toBe(50);
    });

    it('adds +5 velocity only as an amplifier of demonstrated failure', () => {
      const stats = { total: 10, failures: 3, avg_risk: 50, recent_count: 8 };
      const adj = computeStatisticalAdjustment(stats);
      expect(adj.adjustment).toBe(15); // failure prior +10, velocity amplifier +5
    });

    it('returns +5 for zero history (unknown territory) flagged basis=no_history', () => {
      const stats = { total: 0, failures: 0, avg_risk: null, recent_count: 0 };
      const adj = computeStatisticalAdjustment(stats);
      expect(adj.adjustment).toBe(5);
      expect(adj.basis).toBe('no_history');
    });

    it('returns 0 for healthy agent with low failure rate', () => {
      const stats = { total: 50, failures: 2, avg_risk: 30, recent_count: 2 };
      const adj = computeStatisticalAdjustment(stats);
      expect(adj.adjustment).toBe(0);
      expect(adj.basis).toBe('history');
    });

    it('stacks failure rate and velocity adjustments', () => {
      const stats = { total: 10, failures: 6, avg_risk: 70, recent_count: 8 };
      const adj = computeStatisticalAdjustment(stats);
      expect(adj.adjustment).toBe(20);
    });
  });

  describe('assessRiskWithLLM', () => {
    it('returns adjustment and reasoning from LLM', async () => {
      mockExecuteCompletion.mockResolvedValue({
        content: JSON.stringify({ adjustment: 12, reasoning: 'High failure rate after hours' }),
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { input_tokens: 300, output_tokens: 50 },
        cost_usd: 0.001,
      });

      const sql = createSqlMock({
        taggedResponses: [
          [
            { action_type: 'deploy', status: 'failed', risk_score: 70, created_at: '2026-04-07T01:00:00Z' },
            { action_type: 'deploy', status: 'completed', risk_score: 50, created_at: '2026-04-07T00:00:00Z' },
          ],
          [{ key: 'OPENAI_API_KEY', value: 'sk-test', encrypted: false }],
        ],
      });

      const result = await assessRiskWithLLM(sql, 'org_1', 'agent-1', 'deploy');
      expect(result.adjustment).toBe(12);
      expect(result.reasoning).toBe('High failure rate after hours');
      expect(mockExecuteCompletion.mock.calls[0][2]).toEqual({
        primary: { provider: 'openai', model: 'gpt-4.1-mini' },
        fallback: [{ provider: 'anthropic', model: 'claude-haiku-4-5' }],
        maxRetries: 1,
        maxBudgetUsd: 0.05,
      });
    });

    it('clamps adjustment to [-20, +20]', async () => {
      mockExecuteCompletion.mockResolvedValue({
        content: JSON.stringify({ adjustment: 50, reasoning: 'Very risky' }),
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { input_tokens: 300, output_tokens: 50 },
        cost_usd: 0.001,
      });

      const sql = createSqlMock({
        taggedResponses: [
          [{ action_type: 'deploy', status: 'failed', risk_score: 70, created_at: '2026-04-07T01:00:00Z' }],
          [{ key: 'OPENAI_API_KEY', value: 'sk-test', encrypted: false }],
        ],
      });

      const result = await assessRiskWithLLM(sql, 'org_1', 'agent-1', 'deploy');
      expect(result.adjustment).toBe(20);
    });

    it('returns null on LLM failure (fail-open)', async () => {
      mockExecuteCompletion.mockRejectedValue(new Error('Provider timeout'));

      const sql = createSqlMock({
        taggedResponses: [
          [{ action_type: 'deploy', status: 'failed', risk_score: 70, created_at: '2026-04-07T01:00:00Z' }],
          [{ key: 'OPENAI_API_KEY', value: 'sk-test', encrypted: false }],
        ],
      });

      const result = await assessRiskWithLLM(sql, 'org_1', 'agent-1', 'deploy');
      expect(result).toBeNull();
    });
  });

  // F6 (governance gap audit 2026-08-05): the predictive basis is EXECUTED
  // behavior. Blocked / never-approved / cancelled rows that never ran are
  // verdicts, not conduct — counting them made the layer self-referential
  // (every block fed the next evaluation's "consistent high-risk pattern").
  // A row carrying the executed_despite witness DID run and stays in.
  describe('executed-behavior basis (F6)', () => {
    it('the stats query excludes verdict-only rows but keeps executed_despite witnesses', async () => {
      const sql = createSqlMock({ queryResponses: [[{ total: '3', failures: '1', avg_risk: '40', recent_count: '1' }]] });
      await getPredictiveRisk(sql, 'org_1', 'agent-1', 'deploy', 10, {});
      const text = sql.queryCalls[0].text;
      expect(text).toContain("status NOT IN ('blocked', 'pending_approval', 'cancelled')");
      expect(text).toContain('OR executed_despite IS NOT NULL');
    });

    it('the LLM history query carries the same predicate and annotates witnesses', async () => {
      mockExecuteCompletion.mockResolvedValue({
        content: JSON.stringify({ adjustment: 0, reasoning: 'ok' }),
        provider: 'openai', model: 'gpt-4.1-mini',
        usage: { input_tokens: 1, output_tokens: 1 }, cost_usd: 0,
      });
      const sql = createSqlMock({
        taggedResponses: [
          [{ action_type: 'security', status: 'blocked', risk_score: 100, executed_despite: 'block', created_at: '2026-08-06T00:00:00Z' }],
          [{ key: 'OPENAI_API_KEY', value: 'sk-test', encrypted: false }],
        ],
      });
      await assessRiskWithLLM(sql, 'org_1', 'agent-1', 'security');
      const historyQuery = sql.taggedCalls[0].text;
      expect(historyQuery).toContain("status NOT IN ('blocked', 'pending_approval', 'cancelled')");
      expect(historyQuery).toContain('OR executed_despite IS NOT NULL');
      // The witness row is real behavior and must be labeled as such for the model.
      const userMsg = mockExecuteCompletion.mock.calls[0][3].find((m) => m.role === 'user').content;
      expect(userMsg).toContain('EXECUTED DESPITE BLOCK');
    });

    it('an agent with only blocked-verdict history is cold-start, not high-risk', async () => {
      // The predicate makes the DB return zero rows for a verdict-only history:
      // basis=no_history (+5 prior), and the LLM is skipped — nothing behavioral
      // to reason over. This is the exact anti-spiral property.
      const sql = createSqlMock({ queryResponses: [[{ total: '0', failures: '0', avg_risk: null, recent_count: '0' }]] });
      const result = await getPredictiveRisk(sql, 'org_1', 'agent-1', 'security', 90, { enabled: true, threshold: 60 });
      expect(result.statistical.basis).toBe('no_history');
      expect(result.statistical.adjustment).toBe(5);
      expect(result.llm).toBeNull();
      expect(result.llm_skipped).toBe('no_history');
    });
  });

  // timestamp_start is TEXT: only a plain text comparison can use the
  // (org, agent, type, timestamp_start) index. Without one, each check read
  // every action the agent ever took.
  describe('the history count reads only its window', () => {
    const daysAgo = (floor) => (Date.now() - Date.parse(floor)) / 86_400_000;

    it('bounds the stats query by text, a little wider than the exact 30 days', async () => {
      const sql = createSqlMock({ queryResponses: [[{ total: '3', failures: '0', avg_risk: '40', recent_count: '1' }]] });
      await getPredictiveRisk(sql, 'org_1', 'agent-1', 'deploy', 10, {});
      const { text, params } = sql.queryCalls[0];
      expect(text).toContain('AND timestamp_start >= $4');
      expect(text).toContain("timestamp_start::timestamptz > NOW() - INTERVAL '30 days'");
      expect(params[3]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(daysAgo(params[3])).toBeGreaterThan(31);
      expect(daysAgo(params[3])).toBeLessThan(34);
    });
  });

  describe('getPredictiveRisk', () => {
    it('returns statistical-only when score is below threshold', async () => {
      const sql = createSqlMock({
        queryResponses: [
          [{ total: '20', failures: '2', avg_risk: '30', recent_count: '1' }],
        ],
      });

      const result = await getPredictiveRisk(sql, 'org_1', 'agent-1', 'test', 30, { enabled: true, threshold: 60 });
      expect(result.statistical).toBeDefined();
      expect(result.llm).toBeNull();
      expect(mockExecuteCompletion).not.toHaveBeenCalled();
    });

    it('does not consult the LLM on server evidence below threshold — June specimen shape (item 5 decision b)', async () => {
      // The caller passes server evidence only (max(server, template)); a
      // client-70 fallback can no longer recruit the ±20 amplifier. Clean
      // high-velocity history also contributes 0 under decision (a).
      const sql = createSqlMock({
        queryResponses: [
          [{ total: '5000', failures: '0', avg_risk: '20', recent_count: '50' }],
        ],
      });

      const result = await getPredictiveRisk(sql, 'org_1', 'agent-1', 'review', 15, { enabled: true, threshold: 60 });
      expect(result.statistical.adjustment).toBe(0);
      expect(result.llm).toBeNull();
      expect(result.total_adjustment).toBe(0);
      expect(mockExecuteCompletion).not.toHaveBeenCalled();
    });

    it('consults the LLM when server evidence crosses the threshold', async () => {
      mockExecuteCompletion.mockResolvedValue({
        content: JSON.stringify({ adjustment: 10, reasoning: 'Repeated failures on this action type' }),
        provider: 'openai',
        model: 'gpt-4.1-mini',
        usage: { input_tokens: 300, output_tokens: 50 },
        cost_usd: 0.001,
      });

      const sql = createSqlMock({
        queryResponses: [
          [{ total: '10', failures: '6', avg_risk: '70', recent_count: '2' }],
        ],
        taggedResponses: [
          [{ action_type: 'deploy', status: 'failed', risk_score: 70, created_at: '2026-07-01T01:00:00Z' }],
          [{ key: 'OPENAI_API_KEY', value: 'sk-test', encrypted: false }],
        ],
      });

      const result = await getPredictiveRisk(sql, 'org_1', 'agent-1', 'deploy', 60, { enabled: true, threshold: 60 });
      expect(result.statistical.adjustment).toBe(15);
      expect(result.llm).toEqual({ adjustment: 10, reasoning: 'Repeated failures on this action type', model: 'gpt-4.1-mini' });
      expect(result.total_adjustment).toBe(25);
      expect(mockExecuteCompletion).toHaveBeenCalledTimes(1);
    });

    // v2.1 deadline fix (docs/plans/2026-07-02-guard-deadline-noise.md): the
    // measured 1.2–3s LLM call was the dominant cause of guard-deadline
    // degradations — it must never run without signal or without budget.
    describe('LLM amplifier skip/budget (v2.1)', () => {
      it('skips the LLM entirely when the agent has no history (nothing to reason over)', async () => {
        const sql = createSqlMock({
          queryResponses: [
            [{ total: '0', failures: '0', avg_risk: null, recent_count: '0' }],
          ],
        });

        // no_history statistical +5 on top of 60 crosses the threshold — the
        // exact live specimen: mundane apply, brand-new agent.
        const result = await getPredictiveRisk(sql, 'org_1', 'agent-new', 'apply', 60, { enabled: true, threshold: 60 });
        expect(result.llm).toBeNull();
        expect(result.llm_skipped).toBe('no_history');
        expect(result.total_adjustment).toBe(5);
        expect(mockExecuteCompletion).not.toHaveBeenCalled();
      });

      it('skips the LLM when the remaining guard budget is below MIN_LLM_BUDGET_MS', async () => {
        const sql = createSqlMock({
          queryResponses: [
            [{ total: '10', failures: '6', avg_risk: '70', recent_count: '2' }],
          ],
        });

        const result = await getPredictiveRisk(sql, 'org_1', 'agent-1', 'deploy', 60, { enabled: true, threshold: 60, llmBudgetMs: 200 });
        expect(result.llm).toBeNull();
        expect(result.llm_skipped).toBe('budget');
        expect(result.total_adjustment).toBe(15); // statistical survives
        expect(mockExecuteCompletion).not.toHaveBeenCalled();
      });

      it('a slow LLM yields llm_skipped=timeout instead of blowing the budget', async () => {
        mockExecuteCompletion.mockImplementation(() => new Promise(() => {})); // hangs
        const sql = createSqlMock({
          queryResponses: [
            [{ total: '10', failures: '6', avg_risk: '70', recent_count: '2' }],
          ],
          taggedResponses: [
            [{ action_type: 'deploy', status: 'failed', risk_score: 70, created_at: '2026-07-01T01:00:00Z' }],
            [{ key: 'OPENAI_API_KEY', value: 'sk-test', encrypted: false }],
          ],
        });

        const started = Date.now();
        const result = await getPredictiveRisk(sql, 'org_1', 'agent-1', 'deploy', 60, { enabled: true, threshold: 60, llmBudgetMs: 1500 });
        expect(Date.now() - started).toBeLessThan(3000);
        expect(result.llm).toBeNull();
        expect(result.llm_skipped).toBe('timeout');
        expect(result.total_adjustment).toBe(15);
      });

      it('a fast LLM inside the budget still lands its adjustment', async () => {
        mockExecuteCompletion.mockResolvedValue({
          content: JSON.stringify({ adjustment: 10, reasoning: 'Repeated failures' }),
          provider: 'openai',
          model: 'gpt-4.1-mini',
          usage: { input_tokens: 300, output_tokens: 50 },
          cost_usd: 0.001,
        });
        const sql = createSqlMock({
          queryResponses: [
            [{ total: '10', failures: '6', avg_risk: '70', recent_count: '2' }],
          ],
          taggedResponses: [
            [{ action_type: 'deploy', status: 'failed', risk_score: 70, created_at: '2026-07-01T01:00:00Z' }],
            [{ key: 'OPENAI_API_KEY', value: 'sk-test', encrypted: false }],
          ],
        });

        const result = await getPredictiveRisk(sql, 'org_1', 'agent-1', 'deploy', 60, { enabled: true, threshold: 60, llmBudgetMs: 5000 });
        expect(result.llm?.adjustment).toBe(10);
        expect(result.llm_skipped).toBeUndefined();
        expect(result.total_adjustment).toBe(25);
      });
    });
  });
});
