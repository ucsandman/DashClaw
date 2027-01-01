import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRequest } from '../helpers.js';

const { sql, listActions, loadPack } = vi.hoisted(() => ({
  sql: Object.assign(vi.fn(async () => []), { query: vi.fn(async () => []) }),
  listActions: vi.fn(),
  loadPack: vi.fn(),
}));
vi.mock('@/lib/db.js', () => ({ getSql: () => sql }));
vi.mock('@/lib/repositories/actions.repository.js', () => ({ listActionsForSimulation: listActions }));
vi.mock('@/lib/guardrails/import-pack.js', () => ({ loadPackPolicies: loadPack }));

import { POST } from '@/api/policies/simulate/route.js';

const rules = { threshold: 0, action: 'require_approval', only_evidence_flags: ['whereless'] };
const actions = [
  { action_id: 'hit', action_type: 'security', risk_score: 100, systems_touched: [], evidence_flags: ['whereless'] },
  { action_id: 'no-match', action_type: 'security', risk_score: 100, systems_touched: [], evidence_flags: [] },
  { action_id: 'unknown', action_type: 'security', risk_score: 100, systems_touched: [] },
];
const request = body => makeRequest('http://localhost/api/policies/simulate', { headers: { 'x-org-id': 'org_1' }, body });

beforeEach(() => {
  listActions.mockResolvedValue(actions);
  loadPack.mockResolvedValue([{ id: 'hold', policy_type: 'risk_threshold', rules }]);
});
describe('evidence-gated simulation', () => {
  it('does not count absent evidence as allow, or suppress a confirmed match', async () => {
    const data = await (await POST(request({ policy_type: 'risk_threshold', rules }))).json();
    expect(data.summary).toMatchObject({ total: 3, matches: 1, require_approval: 1, allow: 1, inconclusive: 1 });
    expect(data.evidence_missing).toBe(1);
    expect(data.matches.map(m => m.action_id)).toEqual(['hit']);
  });
  it('carries uncertainty into pack previews', async () => {
    const data = await (await POST(request({ pack: 'catastrophe-only' }))).json();
    expect(data.summary).toMatchObject({ total: 3, matches: 1, require_approval: 1, allow: 1, inconclusive: 1 });
    expect(data.evidence_missing).toBe(1);
    expect(data.per_policy[0].inconclusive).toBe(1);
  });
});

describe('mixed preview coverage', () => {
  it('retains a known independent block while flagging missing evidence for another rule', async () => {
    loadPack.mockResolvedValue([
      { id: 'hold', policy_type: 'risk_threshold', rules },
      { id: 'block', policy_type: 'risk_threshold', rules: { threshold: 100, action: 'block' } },
    ]);
    const data = await (await POST(request({ pack: 'catastrophe-only' }))).json();
    expect(data.summary).toMatchObject({ total: 3, matches: 3, block: 3, allow: 0, inconclusive: 0 });
    expect(data.evidence_missing).toBe(1);
    expect(data.per_policy[0].inconclusive).toBe(1);
  });

  it('does not claim reliable friction estimates for evidence-dependent rules with missing classifications', async () => {
    const { previewModeFriction } = await import('@/lib/policy-modes/friction');
    const result = await previewModeFriction(sql, 'org_1', [{ name: 'hold', policy_type: 'risk_threshold', rules, active: 1 }]);
    expect(result.available).toBe(false);
    expect(result.reason).toContain('lack server-classified evidence');
  });
});
