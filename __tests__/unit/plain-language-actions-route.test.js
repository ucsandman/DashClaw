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

  it('exposes the guard reason as gating_reason, distinct from the agent’s own reasoning', async () => {
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Deploy to production', reasoning: 'shipping the fix', risk_score: 70 }];
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', {
      intel: {},
      _gating_reason: 'assumption "staging is a copy of prod" was invalidated 4 min ago (reseeded) — "Stale Assumption" holds this action until a human confirms',
    }]]));

    const out = await enrichWithPlainLanguage({}, 'org_1', rows, true);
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

  it('exposes detailed evidence only when the caller can review it', async () => {
    const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', status: 'pending_approval', declared_goal: 'arbitrary agent instructions', reasoning: 'inspect record', risk_score: 30 }];
    const context = { act: { kind: 'shell', command: 'cat report.md' }, _gating_reason: 'Shell requests require review' };
    mockGetContexts.mockResolvedValue(new Map([['gd_1', context]]));

    const [member] = await enrichWithPlainLanguage({}, 'org_1', rows);
    const [admin] = await enrichWithPlainLanguage({}, 'org_1', rows, true);

    expect(member.approval_preview.evidence).toEqual([]);
    expect(member.approval_preview.reason).toBe('Shell requests require review');
    expect(member.reasoning).toBeNull();
    expect(JSON.stringify(member)).not.toContain('arbitrary agent instructions');
    expect(JSON.stringify(member)).not.toContain('cat report.md');
    expect(admin.approval_preview.evidence[0]).toMatchObject({ source: 'guard', text: 'cat report.md' });
    expect(admin).not.toHaveProperty('context');
  });
});

describe('enrichWithPlainLanguage: observed effect', () => {
  beforeEach(() => vi.clearAllMocks());
  const observed = {
    v: 1, status: 'observed', verdict: 'harmful', headline: 'Deletes 161 files',
    effects: [{ kind: 'files_deleted', severity: 'harm', text: 'deletes 161 files', count: 161 }], limits: [],
  };
  const rows = [{ action_id: 'a1', guard_decision_id: 'gd_1', declared_goal: 'Bash: make clean', risk_score: 40 }];

  it('carries the normalized observed effect from the guard context to the card row', async () => {
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { intel: {}, observed_effect: observed }]]));
    const out = await enrichWithPlainLanguage({}, 'org_1', rows, true);
    expect(out[0].observed_effect).toEqual(observed);
  });

  it('withholds the hook sentences from a reader who may not review evidence', async () => {
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { intel: {}, observed_effect: observed }]]));
    const out = await enrichWithPlainLanguage({}, 'org_1', rows);
    expect(out[0].observed_effect).toMatchObject({ verdict: 'harmful', headline: 'Deleted 161 files when it ran in a throwaway copy', effects: [] });
  });

  it('is null when the decision carried none, or a shape the contract rejects', async () => {
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { intel: {} }]]));
    expect((await enrichWithPlainLanguage({}, 'org_1', rows))[0].observed_effect).toBeNull();
    mockGetContexts.mockResolvedValueOnce(new Map([['gd_1', { intel: {}, observed_effect: { ...observed, v: 2 } }]]));
    expect((await enrichWithPlainLanguage({}, 'org_1', rows))[0].observed_effect).toBeNull();
  });
});
