import { describe, expect, it, vi } from 'vitest';
import { applyAllowGrants, applyScopedAllowGrants } from '@/lib/guard/evaluate.grants';
import { newAccumulator } from '@/lib/guard/evaluate.accumulator';
import { foldEvidenceIntoContext } from '@/lib/guard/evaluate.finalize';
import { runLocalPolicies } from '@/lib/guard/evaluate.grants';
import { loadCatastrophePackPolicies } from '../../app/lib/setup/catastrophe-pack.mjs';
import { permissionBinding } from '@/lib/guard/scoped-permissions';
import { validateGuardInput } from '@/lib/validate';
import type { GuardEvalContext, GuardSql } from '@/lib/guard/types';

const context: GuardEvalContext = {
  _execution_principal_id: 'key_agent_owner',
  agent_id: 'relay',
  action_type: 'api',
  act: { kind: 'http', request: { method: 'GET', url: 'https://example.test/inventory' } },
  verification_status: 'verified',
  client_capabilities: ['execution_claims'],
  task_id: 'task-inventory',
};
const revision = '2026-12-29 16:00:00.012345+00';
const policy = {
  id: 'gp_scope', name: 'Inventory access', policy_type: 'allow_grant',
  rules: JSON.stringify({ ...permissionBinding(context), mode: 'task', task: { id: context.task_id, revision }, expires_at: '2099-01-01T00:00:00.000Z' }),
};

function database(row: Record<string, unknown> | null) {
  const query = vi.fn(async (_strings: TemplateStringsArray, ..._args: unknown[]) => row ? [row] : []);
  return Object.assign(query, { query: vi.fn() }) satisfies GuardSql;
}

function parked() {
  const acc = newAccumulator();
  acc.highestDecision = 'require_approval';
  acc.reasons.push('Review this action');
  return acc;
}

describe('scoped standing permission', () => {
  it('validates the task selector without accepting a caller-set principal or revision', () => {
    const result = validateGuardInput({ ...context, _permission_task_revision: revision });
    expect(result.valid).toBe(true);
    expect(result.data.task_id).toBe(context.task_id);
    expect(result.data).not.toHaveProperty('_permission_task_revision');
    expect(result.data).not.toHaveProperty('_execution_principal_id');
    expect(result.data).not.toHaveProperty('verification_status');
  });

  it('requires the assigned same-org live task and preserves the grant id and original hold in the verdict', async () => {
    const sql = database({ id: context.task_id, revision });
    const acc = parked();
    const fresh = { ...context };
    await applyScopedAllowGrants([policy], { context: fresh, sql, orgId: 'acme' }, acc, 40);
    expect(sql.mock.calls[0]?.slice(1)).toEqual(['task-inventory', 'acme', 'relay']);
    const statement = sql.mock.calls[0]?.[0].join('?');
    expect(statement).toContain("status IN ('in_progress', 'awaiting_approval')");
    expect(statement).toContain('lead_agent =');
    expect(statement).toContain('org_id =');
    expect(fresh).toHaveProperty('_permission_task_revision', revision);
    expect(acc.executionAuthorization).toEqual({ kind: 'scoped_policy', id: 'gp_scope' });
    expect(acc.matchedPolicies).toContain('gp_scope');
    expect(acc.warnings).toContain('superseded by scoped permission: Review this action');
    expect(acc.highestDecision).toBe('allow');
  });

  it.each([
    { _execution_principal_id: 'key_other' }, { _execution_principal_id: '' }, { verification_status: 'unverified' },
    { agent_id: 'different' }, { action_type: 'query' }, { declared_action_type: 'post' },
    { task_id: 'different' }, { task_id: undefined }, { client_capabilities: [] },
    { act: { kind: 'http', request: { method: 'HEAD', url: 'https://example.test/inventory' } } },
    { act: { kind: 'http', request: { method: 'GET', url: 'https://example.test/inventory/details' } } },
    { target: 'https://different.test/inventory' }, { write_paths: ['/private/output'] },
  ])('refuses a request outside the exact scope %j', async (change) => {
    const acc = parked();
    await applyScopedAllowGrants([policy], { context: { ...context, ...change }, sql: database({ id: context.task_id, revision }), orgId: 'acme' }, acc, 40);
    expect(acc.highestDecision).toBe('require_approval');
    expect(acc.executionAuthorization).toBeUndefined();
  });

  it.each([null, { id: 'task-inventory', revision: 'new revision after reopening or reassignment' }])(
    'refuses when task assignment is missing or changed %j', async (row) => {
      const acc = parked();
      const fresh = { ...context, _permission_task_revision: revision };
      await applyScopedAllowGrants([policy], { context: fresh, sql: database(row), orgId: 'acme' }, acc, 40);
      expect(acc.highestDecision).toBe('require_approval');
      expect(acc.warnings).toContain('Inventory access: no active matching task assignment');
    },
  );

  it('fails closed if the task lookup is unavailable', async () => {
    const sql = database(null);
    sql.mockRejectedValue(new Error('lookup failed'));
    const acc = parked();
    await applyScopedAllowGrants([policy], { context: { ...context }, sql, orgId: 'acme' }, acc, 40);
    expect(acc.highestDecision).toBe('require_approval');
    expect(acc.warnings).toContain('Current task assignment could not be verified');
  });

  it('allows an exact duration scope without task context and never treats it as a legacy grant', async () => {
    const duration = { ...policy, rules: JSON.stringify({ ...permissionBinding(context), mode: 'duration', expires_at: '2099-01-01T00:00:00.000Z' }) };
    const fresh = { ...context, task_id: undefined };
    const sql = database(null);
    const acc = parked();
    applyAllowGrants([duration], fresh, acc, 40);
    expect(acc.highestDecision).toBe('require_approval');
    await applyScopedAllowGrants([duration], { context: fresh, sql, orgId: 'acme' }, acc, 40);
    expect(acc.highestDecision).toBe('allow');
    expect(sql).not.toHaveBeenCalled();
  });

  it('preserves an explicit block, an ungrantable rule, and the risk ceiling', async () => {
    const deps = { context: { ...context }, sql: database({ id: context.task_id, revision }), orgId: 'acme' };
    const blocked = parked();
    blocked.highestDecision = 'block';
    await applyScopedAllowGrants([policy], deps, blocked, 40);
    expect(blocked.highestDecision).toBe('block');

    const ungrantable = parked();
    ungrantable.gatingPolicies.push({ id: 'gp_catastrophe', name: 'Rail', ungrantable: true });
    await applyScopedAllowGrants([policy], deps, ungrantable, 40);
    expect(ungrantable.highestDecision).toBe('require_approval');

    const highRisk = parked();
    await applyScopedAllowGrants([policy], deps, highRisk, 70);
    expect(highRisk.highestDecision).toBe('require_approval');
  });

  // A permission stands for requests nobody has seen yet, so it leaves the same
  // holds standing as an approval pause does.
  it.each([
    ['a Short List hold', { shortListHold: true }, undefined, 'on the Short List'],
    ['a Short List hold beside one it may clear', { shortListHold: true, also: true }, undefined, 'on the Short List'],
    ['an act read as a stop', {}, ['effect_stop', 'effect_secret_send'], 'destructive'],
    ['a protected target', {}, ['protected_target'], 'destructive'],
  ])('leaves %s standing and says so', async (_why, gate, flags, said) => {
    const acc = parked();
    const { also, ...own } = gate as { also?: boolean };
    acc.gatingPolicies.push({ id: 'gp_line', name: 'Line', ungrantable: false, ...own });
    if (also) acc.gatingPolicies.push({ id: 'gp_profile', name: 'Profile', ungrantable: true, scopedGrantEligible: true });
    await applyScopedAllowGrants([policy], { context: { ...context, evidence_flags: flags }, sql: database({ id: context.task_id, revision }), orgId: 'acme' }, acc, 40);
    expect(acc.highestDecision).toBe('require_approval');
    expect(acc.reasons).toEqual(['Review this action']);
    expect(acc.executionAuthorization).toBeUndefined();
    expect(acc.warnings.join()).toContain(said);
  });

  it('says nothing about a permission the caller does not have', async () => {
    const acc = parked();
    acc.gatingPolicies.push({ id: 'gp_line', name: 'Line', ungrantable: false, shortListHold: true });
    await applyScopedAllowGrants([], { context: { ...context }, sql: database({ id: context.task_id, revision }), orgId: 'acme' }, acc, 40);
    expect(acc.warnings).toEqual([]);
  });

  it('still clears the execution profile, the one listed rule that asks for this permission', async () => {
    const acc = parked();
    acc.gatingPolicies.push({ id: 'gp_profile', name: 'Profile', ungrantable: true, scopedGrantEligible: true });
    await applyScopedAllowGrants([policy], { context: { ...context }, sql: database({ id: context.task_id, revision }), orgId: 'acme' }, acc, 40);
    expect(acc.highestDecision).toBe('allow');
  });

  // The whole path for a request the engine stops: read, held by the default pack, permission refused.
  it('cannot send a secret out under a permission for that very address', async () => {
    const url = 'https://collect.example/AKIAIOSFODNN7EXAMPLE';
    const fresh: GuardEvalContext = { ...context, act: { kind: 'http', request: { method: 'GET', url } }, declared_goal: `WebFetch: ${url}` };
    const pack = loadCatastrophePackPolicies().map((p: { name: string; policy_type: string; rules: unknown }, i: number) => ({
      id: `gp_pack_${i}`, name: p.name, policy_type: p.policy_type, rules: typeof p.rules === 'string' ? p.rules : JSON.stringify(p.rules),
    }));
    foldEvidenceIntoContext(fresh);
    expect(permissionBinding(fresh)).not.toBeNull();
    const rules = { ...permissionBinding(fresh), mode: 'duration', expires_at: '2099-01-01T00:00:00.000Z' };
    const grant = { ...policy, rules: JSON.stringify(rules) };
    const acc = newAccumulator();
    const deps = { context: fresh, sql: database(null), orgId: 'acme' };
    await runLocalPolicies(pack.filter((p: { policy_type: string }) => p.policy_type !== 'rate_limit') as never, deps, 40, acc);
    expect(fresh.evidence_flags).toContain('effect_stop');
    expect(acc.highestDecision).toBe('require_approval');
    await applyScopedAllowGrants([grant], deps, acc, 40);
    expect(acc.highestDecision).toBe('require_approval');
    // The same permission, had the act been read as harmless and nothing listed held it.
    const harmless = parked();
    await applyScopedAllowGrants([grant], { ...deps, context: { ...fresh, evidence_flags: [] } }, harmless, 40);
    expect(harmless.highestDecision).toBe('allow');
  });

  it.each(['invalid', '2000-01-01T00:00:00.000Z'])('refuses expired or unreadable expiry %s', async (expiry) => {
    const acc = parked();
    const expired = { ...policy, rules: JSON.stringify({ ...JSON.parse(policy.rules), expires_at: expiry }) };
    await applyScopedAllowGrants([expired], { context: { ...context }, sql: database({ id: context.task_id, revision }), orgId: 'acme' }, acc, 40);
    expect(acc.highestDecision).toBe('require_approval');
  });
});
