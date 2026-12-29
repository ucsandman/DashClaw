import { describe, expect, it } from 'vitest';
import { validatePolicy } from '@/lib/validate.js';

const base = (policy_type, rules) => ({
  name: 'T',
  policy_type,
  rules: JSON.stringify(rules),
});

describe('validatePolicy — warn_action_type', () => {
  it('accepts a valid action_types array', () => {
    const r = validatePolicy(base('warn_action_type', { action_types: ['api', 'sync'] }));
    expect(r.valid).toBe(true);
  });
  it('rejects a missing action_types array', () => {
    const r = validatePolicy(base('warn_action_type', {}));
    expect(r.valid).toBe(false);
  });
});

describe('validatePolicy — allow_grant', () => {
  it('accepts action_type with target_prefix', () => {
    const r = validatePolicy(base('allow_grant', { action_type: 'api', target_prefix: 'stripe.com' }));
    expect(r.valid).toBe(true);
  });
  // F1 (governance gap audit 2026-08-05): an unscoped grant silently nullifies
  // every require_approval policy for its action type — 19 had accumulated on
  // the audited instance. A grant must name WHAT it covers.
  it('REJECTS action_type without target_prefix (unscoped blanket grant)', () => {
    const r = validatePolicy(base('allow_grant', { action_type: 'sync' }));
    expect(r.valid).toBe(false);
    expect(r.errors.join(' ')).toContain('target_prefix');
  });
  it('accepts an optional ISO expires_at, rejects a malformed one', () => {
    expect(validatePolicy(base('allow_grant', {
      action_type: 'api', target_prefix: 'stripe.com', expires_at: '2026-09-01T00:00:00.000Z',
    })).valid).toBe(true);
    expect(validatePolicy(base('allow_grant', {
      action_type: 'api', target_prefix: 'stripe.com', expires_at: 'next tuesday',
    })).valid).toBe(false);
  });
  it('rejects missing action_type', () => {
    const r = validatePolicy(base('allow_grant', { target_prefix: 'x' }));
    expect(r.valid).toBe(false);
  });
  it('rejects empty target_prefix', () => {
    const r = validatePolicy(base('allow_grant', { action_type: 'api', target_prefix: '' }));
    expect(r.valid).toBe(false);
  });
  it('REJECTS null target_prefix (absent scope is the blanket-grant shape)', () => {
    const r = validatePolicy(base('allow_grant', { action_type: 'api', target_prefix: null }));
    expect(r.valid).toBe(false);
  });
});

// Regression: the policy_type chooses a validator via POLICY_TYPE_VALIDATORS[key]
// (CodeQL js/unvalidated-dynamic-method-call). An inherited Object/Function
// property name must never be invoked as a validator; such a policy_type is
// rejected as invalid and must not throw. (Defense-in-depth: the schema enum
// also rejects these; the own-property guard ensures the dynamic call is safe
// even if a non-enum value ever reached it.)
describe('validatePolicy — dynamic validator key allow-list', () => {
  for (const protoKey of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
    it(`rejects inherited property key "${protoKey}" without invoking it`, () => {
      let r;
      expect(() => { r = validatePolicy(base(protoKey, {})); }).not.toThrow();
      expect(r.valid).toBe(false);
    });
  }
});

// Wire-format tolerance (2026-07-01): raw-HTTP integrators send the natural
// JSON shapes; the validator normalizes them to the stored forms instead of
// rejecting with "rules must be a string" / "active must be an integer".
describe('validatePolicy — wire-format tolerance', () => {
  it('accepts rules as a plain object and normalizes it to a JSON string', () => {
    const r = validatePolicy({
      name: 'T', policy_type: 'block_action_type',
      rules: { action_types: ['deploy'] },
    });
    expect(r.valid).toBe(true);
    expect(typeof r.data.rules).toBe('string');
    expect(JSON.parse(r.data.rules)).toEqual({ action_types: ['deploy'] });
  });

  it('accepts active as a boolean and normalizes to 0/1', () => {
    const on = validatePolicy({ name: 'T', policy_type: 'block_action_type', rules: '{"action_types":["x"]}', active: true });
    const off = validatePolicy({ name: 'T', policy_type: 'block_action_type', rules: '{"action_types":["x"]}', active: false });
    expect(on.valid).toBe(true);
    expect(on.data.active).toBe(1);
    expect(off.valid).toBe(true);
    expect(off.data.active).toBe(0);
  });

  it('accepts agent_ids as an array and normalizes to a JSON string', () => {
    const r = validatePolicy({
      name: 'T', policy_type: 'block_action_type',
      rules: { action_types: ['x'] }, agent_ids: ['agent-1', 'agent-2'],
    });
    expect(r.valid).toBe(true);
    expect(JSON.parse(r.data.agent_ids)).toEqual(['agent-1', 'agent-2']);
  });

  it('legacy string/integer forms still validate unchanged', () => {
    const r = validatePolicy({
      name: 'T', policy_type: 'block_action_type',
      rules: '{"action_types":["x"]}', active: 1, agent_ids: '["agent-1"]',
    });
    expect(r.valid).toBe(true);
    expect(r.data.rules).toBe('{"action_types":["x"]}');
    expect(r.data.active).toBe(1);
  });

  it('still rejects genuinely wrong types (rules as number, active as string)', () => {
    expect(validatePolicy({ name: 'T', policy_type: 'block_action_type', rules: 42 }).valid).toBe(false);
    expect(validatePolicy({ name: 'T', policy_type: 'block_action_type', rules: '{"action_types":["x"]}', active: 'yes' }).valid).toBe(false);
  });

  it('object rules still hit the per-type validators (bad shape rejected)', () => {
    const r = validatePolicy({ name: 'T', policy_type: 'block_action_type', rules: {} });
    expect(r.valid).toBe(false);
  });
});

describe('validatePolicy — delegation_constraint', () => {
  it('accepts a full valid rules object', () => {
    const r = validatePolicy(base('delegation_constraint', {
      parent: 'claude-code',
      child_types: ['explore', 'builder'],
      max_risk_score: 60,
      allowed_action_types: ['read'],
      blocked_action_types: ['deploy'],
      blocked_path_globs: ['**/.env*', 'prod/**'],
      max_depth: 2,
      escalate_action: 'require_approval',
      require_verified_parent: true,
    }));
    expect(r.valid).toBe(true);
  });

  it('accepts an empty rules object (every field optional)', () => {
    const r = validatePolicy(base('delegation_constraint', {}));
    expect(r.valid).toBe(true);
  });

  it('rejects escalate_action: allow (attenuation only tightens)', () => {
    const r = validatePolicy(base('delegation_constraint', { escalate_action: 'allow' }));
    expect(r.valid).toBe(false);
  });

  it('rejects a composed parent (contains ":") — it could never match, so the policy would silently govern nothing', () => {
    const r = validatePolicy(base('delegation_constraint', { parent: 'claude-code:explore' }));
    expect(r.valid).toBe(false);
    expect(r.errors.join(' ')).toMatch(/base agent id/);
  });

  it('rejects max_risk_score above 100', () => {
    const r = validatePolicy(base('delegation_constraint', { max_risk_score: 101 }));
    expect(r.valid).toBe(false);
  });

  it('rejects max_risk_score below 0', () => {
    const r = validatePolicy(base('delegation_constraint', { max_risk_score: -1 }));
    expect(r.valid).toBe(false);
  });

  it('rejects blocked_path_globs containing a non-string', () => {
    const r = validatePolicy(base('delegation_constraint', { blocked_path_globs: ['prod/**', 123] }));
    expect(r.valid).toBe(false);
  });

  it('rejects blocked_path_globs above 50 entries', () => {
    const r = validatePolicy(base('delegation_constraint', {
      blocked_path_globs: Array.from({ length: 51 }, (_, i) => `path-${i}/**`),
    }));
    expect(r.valid).toBe(false);
  });

  it('accepts blocked_path_globs at exactly 50 entries', () => {
    const r = validatePolicy(base('delegation_constraint', {
      blocked_path_globs: Array.from({ length: 50 }, (_, i) => `path-${i}/**`),
    }));
    expect(r.valid).toBe(true);
  });

  it('rejects allowed_action_types above 50 entries', () => {
    const r = validatePolicy(base('delegation_constraint', {
      allowed_action_types: Array.from({ length: 51 }, (_, i) => `action-${i}`),
    }));
    expect(r.valid).toBe(false);
  });

  it('rejects blocked_action_types above 50 entries', () => {
    const r = validatePolicy(base('delegation_constraint', {
      blocked_action_types: Array.from({ length: 51 }, (_, i) => `action-${i}`),
    }));
    expect(r.valid).toBe(false);
  });

  it('rejects child_types: [] (must be non-empty when present)', () => {
    const r = validatePolicy(base('delegation_constraint', { child_types: [] }));
    expect(r.valid).toBe(false);
  });

  it('leaves unknown-type behavior unchanged (a genuinely unknown policy_type still 400s)', () => {
    const r = validatePolicy(base('not_a_real_policy_type', { parent: '*' }));
    expect(r.valid).toBe(false);
  });
});

// RFC 2026-07-06-containment-verdicts, Task 4: contain_above must sit strictly
// below threshold and only ever pair with rules.action 'require_approval' —
// containment sits below the interrupt rail, never the block rail.
describe('validatePolicy — risk_threshold contain_above', () => {
  it('rejects contain_above at/above threshold (90 vs threshold 80)', () => {
    const r = validatePolicy(base('risk_threshold', { threshold: 80, action: 'require_approval', contain_above: 90 }));
    expect(r.valid).toBe(false);
  });

  it('rejects contain_above paired with rules.action "block"', () => {
    const r = validatePolicy(base('risk_threshold', { threshold: 80, action: 'block', contain_above: 50 }));
    expect(r.valid).toBe(false);
  });

  it('accepts a valid combo (threshold 80, action require_approval, contain_above 50)', () => {
    const r = validatePolicy(base('risk_threshold', { threshold: 80, action: 'require_approval', contain_above: 50 }));
    expect(r.valid).toBe(true);
  });

  it('rejects a non-integer contain_above', () => {
    const r = validatePolicy(base('risk_threshold', { threshold: 80, action: 'require_approval', contain_above: 50.5 }));
    expect(r.valid).toBe(false);
  });
});

describe('validatePolicy — role_constraint', () => {
  it('accepts a full valid rules object', () => {
    const r = validatePolicy(base('role_constraint', {
      allowed_action_types: ['file_read', 'code_review'],
      blocked_action_types: ['deploy'],
      max_risk_score: 50,
      blocked_path_globs: ['infra/**', '**/.env*'],
      escalate_action: 'require_approval',
    }));
    expect(r.valid).toBe(true);
  });

  it('accepts an empty rules object (every field optional)', () => {
    const r = validatePolicy(base('role_constraint', {}));
    expect(r.valid).toBe(true);
  });

  it('rejects escalate_action: allow (roles only tighten)', () => {
    const r = validatePolicy(base('role_constraint', { escalate_action: 'allow' }));
    expect(r.valid).toBe(false);
  });

  it('rejects max_risk_score outside 0-100', () => {
    expect(validatePolicy(base('role_constraint', { max_risk_score: 101 })).valid).toBe(false);
    expect(validatePolicy(base('role_constraint', { max_risk_score: -1 })).valid).toBe(false);
  });

  it('rejects allowed_action_types containing a non-string', () => {
    const r = validatePolicy(base('role_constraint', { allowed_action_types: ['read', 7] }));
    expect(r.valid).toBe(false);
  });

  it('rejects blocked_path_globs above 50 entries', () => {
    const r = validatePolicy(base('role_constraint', {
      blocked_path_globs: Array.from({ length: 51 }, (_, i) => `path-${i}/**`),
    }));
    expect(r.valid).toBe(false);
  });

  it('accepts valid allowed_tools and blocked_tools', () => {
    const r = validatePolicy(base('role_constraint', {
      allowed_tools: ['Read', 'Grep', 'Glob', 'mcp__github__*'],
      blocked_tools: ['mcp__xapi__*', 'Write', 'Bash'],
    }));
    expect(r.valid).toBe(true);
  });

  it('rejects a blocked_tools pattern containing **', () => {
    const r = validatePolicy(base('role_constraint', { blocked_tools: ['mcp__**__deploy'] }));
    expect(r.valid).toBe(false);
  });

  it('rejects an allowed_tools pattern containing ?', () => {
    const r = validatePolicy(base('role_constraint', { allowed_tools: ['Bash?'] }));
    expect(r.valid).toBe(false);
  });

  it('rejects allowed_tools above 50 entries', () => {
    const r = validatePolicy(base('role_constraint', {
      allowed_tools: Array.from({ length: 51 }, (_, i) => `Tool${i}`),
    }));
    expect(r.valid).toBe(false);
  });

  it('rejects a blocked_tools entry over 128 chars', () => {
    const r = validatePolicy(base('role_constraint', { blocked_tools: ['x'.repeat(129)] }));
    expect(r.valid).toBe(false);
  });

  it('rejects allowed_tools containing a non-string', () => {
    const r = validatePolicy(base('role_constraint', { allowed_tools: ['Read', 7] }));
    expect(r.valid).toBe(false);
  });
});

describe('validatePolicy — catastrophe_floor', () => {
  it('accepts a valid floor definition', () => {
    const r = validatePolicy(base('catastrophe_floor', {
      action_types: ['delete', 'destroy'],
      min_risk: 85,
      require_irreversible: true,
      action: 'require_approval',
      ungrantable: true,
    }));
    expect(r.valid).toBe(true);
  });
  it('rejects a missing action_types array', () => {
    const r = validatePolicy(base('catastrophe_floor', { min_risk: 85 }));
    expect(r.valid).toBe(false);
    expect(r.errors.join(' ')).toContain('action_types');
  });
  it('rejects out-of-range min_risk', () => {
    expect(validatePolicy(base('catastrophe_floor', { action_types: ['delete'], min_risk: 101 })).valid).toBe(false);
    expect(validatePolicy(base('catastrophe_floor', { action_types: ['delete'], min_risk: -1 })).valid).toBe(false);
  });
  it('rejects a non-require_approval/block action', () => {
    const r = validatePolicy(base('catastrophe_floor', { action_types: ['delete'], action: 'warn' }));
    expect(r.valid).toBe(false);
  });
  it('rejects a non-boolean ungrantable', () => {
    const r = validatePolicy(base('catastrophe_floor', { action_types: ['delete'], ungrantable: 'yes' }));
    expect(r.valid).toBe(false);
  });
});

describe('validatePolicy — effect_preview', () => {
  it.each([
    {}, { on_harmful: 'warn' }, { on_harmful: 'require_approval', auto_pass_harmless: true, ungrantable: true },
    { auto_pass_harmless: true, max_risk: 90 }, { auto_pass_harmless: true, max_risk: 0 },
  ])('accepts %j', (rules) => {
    expect(validatePolicy(base('effect_preview', rules)).valid).toBe(true);
  });
  // A preview is a report from the agent's machine: it may ask a person, it may
  // not decide. And the opt in has to be a real true, not something truthy.
  it.each([
    { on_harmful: 'block' }, { on_harmful: 'allow' }, { auto_pass_harmless: 'true' }, { auto_pass_harmless: 1 }, { ungrantable: 'yes' },
    // Never above the critical line, and a number or nothing.
    { max_risk: 91 }, { max_risk: 100 }, { max_risk: -1 }, { max_risk: '90' }, { max_risk: null }, { max_risk: NaN },
  ])('rejects %j', (rules) => {
    expect(validatePolicy(base('effect_preview', rules)).valid).toBe(false);
  });
});
