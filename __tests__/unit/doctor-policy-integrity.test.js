import { afterEach, describe, expect, it, vi } from 'vitest';

const policies = vi.hoisted(() => ({ rows: [] }));
vi.mock('@/lib/db', () => ({
  getSql: () => async (strings) => (strings.join('?').includes('FROM guard_policies') ? policies.rows : []),
}));

vi.mock('@/lib/setupStatus.mjs', () => ({ getSetupStatus: async () => ({ configured: true }) }));

const { runChecks } = await import('@/lib/doctor/checks/governance.mjs');

const rule = (id, target_prefix) => ({
  id, name: id, policy_type: 'require_approval', agent_ids: null,
  rules: JSON.stringify({ action_types: ['api'], target_prefix }),
});

describe('doctor: rules that are on but can never fire', () => {
  afterEach(() => { policies.rows = []; });

  it('names a rule whose host cannot be read, and no other', async () => {
    policies.rows = [rule('gp_star', 'pay.*.com'), rule('gp_fine', '*.example.com')];
    const checks = await runChecks({ orgId: 'org_x', env: {} });
    const integrity = checks.find((c) => c.id === 'gov_policy_integrity');
    expect(integrity.status).not.toBe('pass');
    expect(JSON.stringify(integrity)).toContain('gp_star');
    expect(JSON.stringify(integrity)).not.toContain('gp_fine');
  });
});
