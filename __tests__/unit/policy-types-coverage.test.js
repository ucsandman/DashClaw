import { describe, expect, it } from 'vitest';
import {
  compilePolicyPayload,
  decompilePolicyForm,
  buildPolicySummary,
  createDefaultPolicyFormState,
  POLICY_TYPE_OPTIONS,
} from '../../app/policies/lib/policyFormModel.js';
import { validatePolicy, POLICY_TYPES } from '../../app/lib/validate.js';

// Representative authoring-form state for every backend-enforced policy type.
// Each must compile to a payload that passes the real backend validator.
const FORMS = {
  risk_threshold: { name: 'Risk', type: 'risk_threshold', threshold: 80, action: 'block', agentIds: [] },
  require_approval: { name: 'Approve', type: 'require_approval', actionTypes: ['deploy'], agentIds: [] },
  block_action_type: { name: 'Block', type: 'block_action_type', actionTypes: ['cleanup'], agentIds: [] },
  warn_action_type: { name: 'Warn', type: 'warn_action_type', actionTypes: ['api'], agentIds: [] },
  allow_grant: { name: 'Allow', type: 'allow_grant', actionType: 'api', targetPrefix: 'stripe.com', agentIds: [] },
  rate_limit: { name: 'Rate', type: 'rate_limit', maxActions: 50, windowMinutes: 60, action: 'warn', agentIds: [] },
  webhook_check: { name: 'Webhook', type: 'webhook_check', webhookUrl: 'https://guard.example.com/check', webhookTimeout: 5000, webhookOnTimeout: 'allow', agentIds: [] },
  permission_escalation: { name: 'Perm', type: 'permission_escalation', enforce: true, action: 'block', agentIds: [] },
  green_contract: { name: 'Green', type: 'green_contract', actionTypes: ['deploy'], requiredLevel: 'workspace', action: 'block', agentIds: [] },
  branch_freshness: { name: 'Branch', type: 'branch_freshness', actionTypes: ['deploy'], freshness: ['stale', 'diverged'], maxCommitsBehind: 0, action: 'block', agentIds: [] },
  non_fabrication: { name: 'NF', type: 'non_fabrication', actionTypes: ['message'], onViolation: 'block', agentIds: [] },
  protected_path: { name: 'PP', type: 'protected_path', protectedPaths: ['**/auth/**', '**/secrets/**'], action: 'require_approval', agentIds: [] },
  execution_profile: { name: 'Production', type: 'execution_profile', routineHttpUrls: ['https://status.example.com/health'], agentIds: ['production-agent'] },
  hard_deny: { name: 'Production exclusions', type: 'hard_deny', actionTypes: ['migrate'], protectedPaths: ['**/private/**'], agentIds: ['production-agent'] },
  agent_allowlist: { name: 'Envelope', type: 'agent_allowlist', allowedActionTypes: ['read', 'search'], action: 'warn', agentIds: [] },
  require_evidence: { name: 'Evidence', type: 'require_evidence', actionTypes: ['deploy'], enforcement: 'require_approval', agentIds: [] },
  delegation_constraint: { name: 'Subagent', type: 'delegation_constraint', parent: '*', childTypes: ['*'], maxRiskScore: 60, escalateAction: 'require_approval', agentIds: [] },
  role_constraint: { name: 'Reviewer', type: 'role_constraint', allowedActionTypes: ['file_read', 'code_review'], allowedTools: ['Read', 'Grep'], blockedTools: ['mcp__xapi__*'], maxRiskScore: 50, escalateAction: 'require_approval', agentIds: ['agent-1'] },
  deviation_response: { name: 'Deviation', type: 'deviation_response', deviationOnKind: { act_substitution: 'require_approval', goal_drift: 'warn' }, deviationMinSeverity: 'low', escalateAction: 'require_approval', agentIds: ['agent-1'] },
  assumption_hold: { name: 'Stale Assumption', type: 'assumption_hold', windowMinutes: 120, minRiskScore: 40, escalateAction: 'require_approval', agentIds: ['agent-1'] },
  catastrophe_floor: { name: 'Floor', type: 'catastrophe_floor', actionTypes: ['delete', 'destroy'], floorMinRisk: 85, floorRequireIrreversible: true, action: 'require_approval', ungrantable: true, agentIds: [] },
  verification_contract: { name: 'Contract', type: 'verification_contract', actionTypes: ['deploy'], floorMinRisk: 0, requireContract: false, onViolation: 'block', onUncheckedTestTier: 'block', onInsufficientSpec: 'require_approval', escalateAction: 'require_approval', agentIds: [] },
  effect_preview: { name: 'Preview', type: 'effect_preview', onHarmful: 'require_approval', autoPassHarmless: true, previewMaxRisk: 90, ungrantable: true, agentIds: [] },
};

describe('policy type coverage (UI ↔ backend contract)', () => {
  it('offers every backend POLICY_TYPE in the authoring picker', () => {
    const offered = POLICY_TYPE_OPTIONS.map((o) => o.value).sort();
    expect(offered).toEqual([...POLICY_TYPES].sort());
  });

  it('gives every picker option a label and a description', () => {
    for (const opt of POLICY_TYPE_OPTIONS) {
      expect(opt.label, `${opt.value} label`).toBeTruthy();
      expect(opt.desc, `${opt.value} desc`).toBeTruthy();
    }
  });

  it('compiles a valid payload for every policy type that the backend accepts', () => {
    for (const type of POLICY_TYPES) {
      expect(FORMS[type], `missing test form for ${type}`).toBeTruthy();
      const payload = compilePolicyPayload(FORMS[type]);
      expect(payload.policy_type).toBe(type);
      const result = validatePolicy(payload);
      expect(result.valid, `${type} validation errors: ${JSON.stringify(result.errors)}`).toBe(true);
    }
  });

  it('produces the exact rule shapes the guard engine reads for the added types', () => {
    expect(JSON.parse(compilePolicyPayload(FORMS.permission_escalation).rules)).toEqual({
      enforce: true, action: 'block',
    });
    expect(JSON.parse(compilePolicyPayload(FORMS.green_contract).rules)).toEqual({
      action_types: ['deploy'], required_level: 'workspace', action: 'block',
    });
    expect(JSON.parse(compilePolicyPayload(FORMS.branch_freshness).rules)).toEqual({
      action_types: ['deploy'], freshness: ['stale', 'diverged'], max_commits_behind: 0, action: 'block',
    });
    expect(JSON.parse(compilePolicyPayload({ ...FORMS.allow_grant, actionType: 'api', targetPrefix: 'api.stripe.com' }).rules)).toEqual({
      action_type: 'api', target_prefix: 'api.stripe.com',
    });
    expect(JSON.parse(compilePolicyPayload(FORMS.warn_action_type).rules)).toEqual({
      action_types: ['api'],
    });
  });

  it('round-trips the added types through decompile', () => {
    for (const type of ['permission_escalation', 'green_contract', 'branch_freshness', 'allow_grant', 'warn_action_type', 'execution_profile', 'hard_deny', 'effect_preview']) {
      const payload = compilePolicyPayload(FORMS[type]);
      const form = decompilePolicyForm({ ...payload, rules: payload.rules });
      expect(form.type).toBe(type);
      // recompiling the decompiled form yields the same rules
      expect(JSON.parse(compilePolicyPayload(form).rules)).toEqual(JSON.parse(payload.rules));
    }
  });

  it('summarizes the added types in plain language', () => {
    expect(buildPolicySummary(FORMS.permission_escalation)).toMatch(/permission/i);
    expect(buildPolicySummary({ ...FORMS.permission_escalation, enforce: false })).toMatch(/disabled/i);
    expect(buildPolicySummary(FORMS.green_contract)).toMatch(/workspace/i);
    expect(buildPolicySummary(FORMS.branch_freshness)).toMatch(/commits behind/i);
  });

  it('effect_preview starts with the opt in off and says so', () => {
    const blank = { ...createDefaultPolicyFormState(), type: 'effect_preview' };
    expect(JSON.parse(compilePolicyPayload(blank).rules)).toEqual({ on_harmful: 'require_approval', auto_pass_harmless: false });
    expect(buildPolicySummary(blank)).toBe('When a preview of a shell command shows harm, ask for approval. When it shows no harm, nothing changes.');
    expect(buildPolicySummary({ ...blank, autoPassHarmless: true })).toContain('skip the question below risk 70');
    expect(buildPolicySummary({ ...blank, autoPassHarmless: true, previewMaxRisk: 90 })).toContain('skip the question below risk 90');
  });

  it('effect_preview writes a risk limit only while the opt in is on', () => {
    const rulesOf = (form) => JSON.parse(compilePolicyPayload({ ...createDefaultPolicyFormState(), type: 'effect_preview', ...form }).rules);
    expect(rulesOf({ autoPassHarmless: true })).toEqual({ on_harmful: 'require_approval', auto_pass_harmless: true });
    expect(rulesOf({ autoPassHarmless: true, previewMaxRisk: 90 }).max_risk).toBe(90);
    expect(rulesOf({ autoPassHarmless: true, previewMaxRisk: 0 }).max_risk).toBe(0);
    expect(rulesOf({ autoPassHarmless: false, previewMaxRisk: 90 })).not.toHaveProperty('max_risk');
  });

  it('rejects a catastrophe_floor with no action types (the 2026-09-08 authoring gap)', () => {
    // The rule builder once rendered no fields for this type, so actionTypes
    // stayed empty and the server rejected the save. The contract: the backend
    // must keep rejecting the empty shape with a message the UI surfaces.
    const payload = compilePolicyPayload({ ...FORMS.catastrophe_floor, actionTypes: [] });
    const result = validatePolicy(payload);
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toMatch(/catastrophe_floor policy requires rules\.action_types array/);
  });
});
