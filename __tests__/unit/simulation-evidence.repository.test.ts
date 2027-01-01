import { describe, expect, it, vi } from 'vitest';
import { listActionsForSimulation } from '@/lib/repositories/actions.repository';

describe('policy simulation evidence', () => {
  it('uses linked org-scoped server classification, preserves known-empty and omits private context', async () => {
    const q = vi.fn()
      .mockResolvedValueOnce([
        { action_id: 'a1', guard_decision_id: 'g1', risk_score: 100 },
        { action_id: 'a2', guard_decision_id: 'g2', risk_score: 100 },
        { action_id: 'a3', guard_decision_id: 'missing', risk_score: 100 },
        { action_id: 'a4', guard_decision_id: 'bad', risk_score: 100 },
      ])
      .mockResolvedValueOnce([
        { id: 'g1', context: JSON.stringify({ evidence_flags: ['whereless'], evidence_action_types: ['security'], act: { command: 'PRIVATE_SYNTHETIC_COMMAND' } }) },
        { id: 'g2', context: JSON.stringify({ evidence_flags: [] }) },
        { id: 'bad', context: 'not json' },
      ]);
    const rows = await listActionsForSimulation(q as never, 'org_1', 1);
    expect(q).toHaveBeenCalledTimes(2);
    expect(q.mock.calls[1]?.[0].join(' ')).toMatch(/WHERE org_id = .* AND id = ANY/);
    expect(q.mock.calls[1]?.[1]).toBe('org_1');
    expect(rows[0]).toMatchObject({ evidence_flags: ['whereless'], evidence_action_types: ['security'] });
    expect(rows[1]).toMatchObject({ evidence_flags: [] });
    expect(rows[2]).not.toHaveProperty('evidence_flags');
    expect(rows[3]).not.toHaveProperty('evidence_flags');
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_SYNTHETIC_COMMAND');
  });

  it('does not pretend a failed linked-context read is a known no-match', async () => {
    const q = vi.fn()
      .mockResolvedValueOnce([{ action_id: 'a1', guard_decision_id: 'g1' }])
      .mockRejectedValueOnce(new Error('fixture'));
    const rows = await listActionsForSimulation(q as never, 'org_1');
    expect(rows[0]).not.toHaveProperty('evidence_flags');
  });
});
