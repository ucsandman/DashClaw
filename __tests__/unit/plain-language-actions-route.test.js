import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockListActions, mockGetContexts, mockSweep, mockMaybeSweep } = vi.hoisted(() => ({
  mockListActions: vi.fn(),
  mockGetContexts: vi.fn(async () => new Map()),
  mockSweep: vi.fn(async () => []),
  mockMaybeSweep: vi.fn(async () => []),
}));

vi.mock('@/lib/repositories/actions.repository', () => ({
  listActions: mockListActions,
  getGuardContextsByIds: mockGetContexts,
  sweepExpiredApprovals: mockSweep,
  maybeSweepLostOutcomes: mockMaybeSweep,
}));

const { mockPolicies } = vi.hoisted(() => ({ mockPolicies: vi.fn(async () => []) }));
vi.mock('@/lib/repositories/guardrails.repository', () => ({ getActivePolicies: mockPolicies }));

import { enrichWithPlainLanguage } from '@/api/actions/route';

describe('enrichWithPlainLanguage', () => {
  beforeEach(() => vi.clearAllMocks());

  it('attaches a plain description built from the joined guard context', async () => {
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Bash: rm -rf build/', risk_score: 85 }];
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { intel: { bash: { intent: 'destructive', reversible: false } } }]]));

    const out = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out[0].plain.headline).toContain('build/');
    expect(out[0].plain.reversible).toBe(false);
  });

  // An MCP call and a held script write have goal lines that name nothing.
  it('reads the stored act, so a held MCP call says what it does', async () => {
    const act = { kind: 'tool', tool: { name: 'mcp__postgres__query', input_excerpt: '{"sql":"DROP TABLE users"}' } };
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', action_type: 'api', declared_goal: 'MCP: postgres/query', risk_score: 80 }];
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { act, evidence_flags: ['effect_stop', 'effect_db_destroy'] }]]));
    const [out] = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out.plain.headline).toContain('Deletes the table "users"');
    expect(out.plain.reversible).not.toBe(true);
  });

  it('falls back to the stored tags when the act cannot be read', async () => {
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', action_type: 'apply', declared_goal: 'Write: cleanup.sh', risk_score: 60 }];
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { evidence_flags: ['effect_stop', 'effect_delete'] }]]));
    const [out] = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out.plain.reversible).not.toBe(true);
    expect(out.plain.warnings).toContain('Deletes files or folders in bulk.');
  });

  it('returns the act only where it always was, in the redacted context, and quotes no secret from it', async () => {
    const secret = `sk_live_${'a1b2c3d4'.repeat(4)}`;
    const act = { kind: 'shell', command: `rm -rf ~/${secret}` };
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Bash: rm', risk_score: 80 }];
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { act, evidence_flags: ['effect_stop', 'effect_delete'] }]]));
    const [out] = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(Object.keys(out).sort()).toEqual(['action_id', 'context', 'declared_goal', 'gating_reason', 'grantable', 'guard_decision_id', 'plain', 'provenance', 'risk_score']);
    expect(out.context.act.kind).toBe('shell');
    expect(out.plain.headline).toContain('Deletes');
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  describe('grantable', () => {
    const line = (id, rules, policy_type = 'risk_threshold') => ({ id, policy_type, rules: JSON.stringify(rules) });
    const policies = [line('gp_never', { ungrantable: true }), line('gp_ok', {}), line('gp_grant', { ungrantable: true }, 'allow_grant')];
    const one = async (matched) => {
      mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { _matched_policies: matched }]]));
      return (await enrichWithPlainLanguage({}, 'org_1', [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Bash: ls', risk_score: 5 }]))[0];
    };

    it('is false only when an ungrantable rule held the action, as the grant route decides', async () => {
      mockPolicies.mockResolvedValue(policies);
      expect((await one('["gp_never"]')).grantable).toBe(false);
      expect((await one('["gp_ok","gp_never"]')).grantable).toBe(false);
      expect((await one(['gp_never'])).grantable).toBe(false);
      expect((await one('["gp_ok"]')).grantable).toBe(true);
      expect((await one('["gp_grant"]')).grantable).toBe(true);
      expect((await one(null)).grantable).toBe(true);
    });

    it('keeps the button when the policy read fails, and never returns the matched ids', async () => {
      mockPolicies.mockRejectedValueOnce(new Error('db down'));
      const out = await one('["gp_never"]');
      expect(out.grantable).toBe(true);
      expect(JSON.stringify(out)).not.toContain('gp_never');
    });
  });

  it('exposes the guard reason as gating_reason, distinct from the agent’s own reasoning', async () => {
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Deploy to production', reasoning: 'shipping the fix', risk_score: 70 }];
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', {
      intel: {},
      _gating_reason: 'assumption "staging is a copy of prod" was invalidated 4 min ago (reseeded) — "Stale Assumption" holds this action until a human confirms',
    }]]));

    const out = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out[0].gating_reason).toContain('Stale Assumption');
    expect(out[0].reasoning).toBe('shipping the fix');
  });

  it('gating_reason is null when the decision carried no reason', async () => {
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Deploy to production', risk_score: 70 }];
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { intel: {}, _gating_reason: null }]]));
    const out = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out[0].gating_reason).toBeNull();
  });

  it('still attaches a description when the row has no guard decision', async () => {
    const rows = [{ action_id: 'a1', guard_decision_id: null, declared_goal: 'Write: app/page.tsx', target: 'app/page.tsx', risk_score: 10 }];
    const out = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out[0].plain.confidence).toBe('high');
    expect(mockGetContexts).toHaveBeenCalledWith({}, 'org_1', []);
  });

  it('degrades to an untranslated card when the context read fails', async () => {
    mockGetContexts.mockRejectedValueOnce(new Error('db down'));
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Bash: rm -rf build/', risk_score: 85 }];
    const out = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out[0].plain).toBeDefined();
    expect(out[0].action_id).toBe('a1');
  });

  it('makes exactly one context query for a whole page', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ action_id: `a${i}`, guard_decision_id: `gd_${i}`, declared_goal: 'Bash: ls', risk_score: 5 }));
    await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(mockGetContexts).toHaveBeenCalledTimes(1);
  });

  // RFC 2026-08-13 §6 posture visibility: /approvals rows surface WHICH
  // regime produced the verdict, read-time from the guard context sibling.
  it('surfaces a compact external_verdict regime from the guard context', async () => {
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Bash: ls', risk_score: 5 }];
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', {
      _external_verdict: {
        provider_id: 'agent-memory-pama', status: 'ok', regime: 'external+local',
        raw_verdict: 'escalate', mapped_verdict: 'require_approval', posture: 'fail_closed', latency_ms: 42,
      },
    }]]));
    const out = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out[0].external_verdict).toEqual({
      regime: 'external+local', raw_verdict: 'escalate', provider_id: 'agent-memory-pama',
    });
  });

  it('leaves external_verdict undefined for local-only decisions', async () => {
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Bash: ls', risk_score: 5 }];
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { target: 'x' }]]));
    const out = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out[0].external_verdict).toBeUndefined();
  });
});
