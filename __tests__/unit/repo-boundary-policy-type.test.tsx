import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { validatePolicy, REPO_BOUNDARIES, REPO_TARGET_KINDS } from '@/lib/validate.js';
import { BOUNDARIES, TARGET_KINDS } from '@/lib/guard/repo-boundary';
import { buildContract, describePolicyScope } from '@/lib/policy-modes/contract';
import { isShortListLine, shortListTier, toWatchTier } from '@/lib/guardrails/short-list';
import {
  buildPolicySummary,
  compilePolicyPayload,
  decompilePolicyForm,
} from '@/policies/lib/policyFormModel';

const { default: PolicyRuleBuilderSection } = await import(
  '@/policies/components/PolicyRuleBuilderSection'
);

const validate = (rules: Record<string, unknown>) =>
  validatePolicy({ name: 'Boundary', policy_type: 'repo_boundary', rules: JSON.stringify(rules) });

const row = (rules: Record<string, unknown>) => ({
  id: 'gp_rb',
  name: 'Boundary',
  policy_type: 'repo_boundary',
  rules: JSON.stringify(rules),
});

const production = {
  boundary: 'production',
  action: 'require_approval',
  targets: { host: ['orders-db.internal'], namespace: ['live'], app: ['a', 'b', 'c'] },
  safe: { stage: ['staging'] },
  unscoped: ['fly'],
  _repo: 'acme/orders',
};

describe('repo_boundary validation', () => {
  it.each([
    { boundary: 'production', targets: { host: ['db.internal'] } },
    { boundary: 'deploy', commands: ['npm run deploy'] },
    { boundary: 'irreplaceable', paths: ['data/**'] },
    { boundary: 'secret_egress', vars: ['STRIPE_KEY'] },
    { boundary: 'machine_trust', paths: ['~/.ssh/**'] },
  ])('accepts a $boundary rule', (rules) => {
    expect(validate(rules).errors).toEqual([]);
  });

  it.each([
    ['an unknown boundary', { boundary: 'staging', paths: ['x'] }],
    ['an unknown target kind', { boundary: 'production', targets: { server: ['x'] } }],
    ['an empty production rule', { boundary: 'production' }],
    ["action 'allow'", { boundary: 'irreplaceable', paths: ['x'], action: 'allow' }],
  ])('rejects %s', (_label, rules) => {
    expect(validate(rules).valid).toBe(false);
  });

  it('keeps its constant lists equal to the evaluator', () => {
    expect(REPO_BOUNDARIES).toEqual([...BOUNDARIES]);
    expect(REPO_TARGET_KINDS).toEqual([...TARGET_KINDS]);
  });
});

describe('repo_boundary sentence and short list tier', () => {
  it('names a few production names', () => {
    expect(describePolicyScope(row(production))).toBe(
      'changes to production: orders-db.internal, namespace live (+3 more)',
    );
  });

  it('uses the plain sentence when the rule carries no names to show', () => {
    expect(describePolicyScope(row({ boundary: 'irreplaceable' }))).toBe(
      'a delete reaches files git cannot bring back',
    );
  });

  it.each([
    [undefined, 'interrupts', 'HOLD'],
    ['block', 'blocks', 'BLOCK'],
    ['warn', 'silent', 'WATCH'],
  ] as const)('files action %s under %s as %s', (action, group, tier) => {
    const rules = { ...production, action };
    expect(buildContract([row(rules)], {})[group]).toHaveLength(1);
    expect(shortListTier('repo_boundary', rules)).toBe(tier);
    expect(isShortListLine('repo_boundary', rules)).toBe(tier !== 'WATCH');
  });

  it('can be demoted to Watch', () => {
    expect(toWatchTier(production, 'repo_boundary').action).toBe('warn');
  });
});

describe('repo_boundary form', () => {
  const stored = { ...production, short_list: true };
  const form = decompilePolicyForm(row(stored));

  it('round-trips every stored field, including ones with no control', () => {
    const payload = compilePolicyPayload(form);
    expect(JSON.parse(payload.rules)).toEqual(stored);
    expect(validatePolicy(payload).valid).toBe(true);
  });

  it('keeps every field the generator writes', () => {
    for (const rules of [
      {
        ...production, budget_exempt: true, common_forms: true, proof_from: 100, unproven_db: true, scoped: ['npm run migrate'], local_config: ['.env'],
        reads: [{ run: 'make logs' }, { run: 'npm run tidy', only_with: ['--count'] }, { run: './scripts/tf.sh', as: 'terraform', skip: 1 }],
        safe_default: [{ run: 'serverless deploy', unless: ['--stage'] }],
      },
      { boundary: 'deploy', action: 'require_approval', common_forms: true, commands: ['npm run ship'], branches: [], tags: ['v*'], merges: false },
      { boundary: 'irreplaceable', action: 'require_approval', proof_from: 100, paths: ['data/'], free: ['dist'], tracked: ['src/'], unsorted: ['results/'] },
      { boundary: 'machine_trust', action: 'require_approval', also: ['spend'], paths: ['~/.ssh/**'] },
    ]) {
      const payload = compilePolicyPayload(decompilePolicyForm(row({ ...rules, short_list: true })));
      expect(JSON.parse(payload.rules)).toEqual({ ...rules, short_list: true });
      expect(validatePolicy(payload)).toMatchObject({ valid: true });
    }
  });

  it('says each line of a row that draws two', () => {
    const merged = decompilePolicyForm(row({ boundary: 'machine_trust', also: ['spend'], paths: ['~/.ssh/**'], action: 'require_approval' }));
    const one = decompilePolicyForm(row({ boundary: 'machine_trust', paths: ['~/.ssh/**'], action: 'require_approval' }));
    expect(buildPolicySummary(merged)).not.toBe(buildPolicySummary(one));
    expect(buildPolicySummary(merged)).toContain(', or ');
  });

  it('shows the commands a rule lets through, each with a button that takes it off', () => {
    const onChange = vi.fn();
    const repoRules = { ...form.repoRules, reads: [{ run: 'make logs' }], safe_default: [{ run: 'serverless deploy', unless: ['--stage'] }, { run: 'make deploy' }] };
    render(<PolicyRuleBuilderSection form={{ ...form, repoRules }} actionOptions={[]} onChange={onChange} />);
    expect(screen.getByText('make logs changes nothing')).toBeTruthy();
    expect(screen.getByText('serverless deploy goes to a test target until it is given --stage, or names another')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Remove serverless deploy'));
    expect(onChange).toHaveBeenCalledWith('repoRules', { ...repoRules, safe_default: [{ run: 'make deploy' }] });
  });

  it('drops blank lines on save', () => {
    const payload = compilePolicyPayload({
      ...form,
      repoRules: { ...form.repoRules, unscoped: ['fly', ' ', ''], scoped: [''] },
    });
    const rules = JSON.parse(payload.rules);
    expect(rules.unscoped).toEqual(['fly']);
    expect(rules).not.toHaveProperty('scoped');
  });

  it('summarizes in plain language', () => {
    expect(buildPolicySummary(form)).toBe(
      'Require approval for changes to production: orders-db.internal, namespace live (+3 more).',
    );
  });

  it('edits a name list without losing the other fields', () => {
    const onChange = vi.fn();
    render(<PolicyRuleBuilderSection form={form} actionOptions={[]} onChange={onChange} />);
    expect((screen.getByLabelText('Repository boundary') as HTMLSelectElement).value).toBe('production');
    fireEvent.change(screen.getByLabelText('Production names: host'), {
      target: { value: 'orders-db.internal\nbilling-db.internal' },
    });
    expect(onChange).toHaveBeenCalledWith('repoRules', {
      ...form.repoRules,
      targets: { ...production.targets, host: ['orders-db.internal', 'billing-db.internal'] },
    });
  });
});
