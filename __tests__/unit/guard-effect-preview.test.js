import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What an observed effect does to a verdict, through the real evaluateGuard.
// Harness from guard-containment-negotiation.test.js.
const { mockGetSettings, mockWebhook } = vi.hoisted(() => ({
  mockGetSettings: vi.fn(async () => []), mockWebhook: vi.fn(),
}));

vi.mock('@/lib/webhooks.js', () => ({ deliverGuardWebhook: mockWebhook }));
vi.mock('@/lib/llm.js', () => ({ checkSemanticGuardrail: vi.fn() }));
vi.mock('@/lib/security.js', () => ({ scanSensitiveData: (text) => ({ findings: [], redacted: text, clean: true }) }));
vi.mock('@/lib/predictive-risk.js', () => ({ getPredictiveRisk: vi.fn(async () => ({ statistical: null, llm: null, total_adjustment: 0 })) }));
vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: mockGetSettings }));

import { evaluateGuard, __resetGuardCaches } from '@/lib/guard.js';
import { validateGuardInput } from '@/lib/validate.js';
import { RISK_CRITICAL_MIN } from '@/lib/riskThresholds';

const policy = (type, rules, overrides = {}) => ({
  id: `gp_${type}`, name: `Policy ${type}`, policy_type: type, rules: JSON.stringify(rules), ...overrides,
});

function makeSql(policies = []) {
  const calls = [];
  const sql = (strings, ...values) => {
    const text = String.raw({ raw: strings }, ...Array(values.length).fill('?'));
    calls.push({ text, values });
    return Promise.resolve(/FROM guard_policies/i.test(text) ? policies : []);
  };
  sql.query = async () => [];
  sql.calls = calls;
  return sql;
}

const effect = (findings, extra = {}) => ({ v: 1, status: 'observed', network: 'cut', exit_code: 0, timed_out: false, findings, ...extra });
const HARMFUL = effect([{ code: 'files_deleted_unrecoverable', count: 123 }, { code: 'db_tables_dropped', count: 3 }]);
const CAUTION = effect([{ code: 'network_attempt', paths: ['example.com:443'] }]);
const HARMLESS = effect([{ code: 'regenerable_removed', count: 12 }]);

const HOLD = policy('require_approval', { action_types: ['other'] });
const WARN = policy('warn_action_type', { action_types: ['other'] });
const PASS = policy('effect_preview', { auto_pass_harmless: true });
// Both switches on /policies: the opt in, reaching up to the critical line.
const BOTH = policy('effect_preview', { auto_pass_harmless: true, max_risk: RISK_CRITICAL_MIN });

const ask = (observed_effect, extra = {}) => ({
  agent_id: 'agent-a',
  action_type: 'other',
  declared_goal: 'Bash: python build.py',
  act: { kind: 'shell', command: 'python build.py' },
  ...(observed_effect === undefined ? {} : { observed_effect }),
  ...extra,
});

/** Evaluate, and hand back the result with the context that was stored. */
async function decide(policies, context) {
  const sql = makeSql(policies);
  const result = await evaluateGuard('org_1', context, sql);
  const insert = sql.calls.find((c) => /INSERT INTO guard_decisions/i.test(c.text));
  const stored = insert.values
    .filter((v) => typeof v === 'string' && v.startsWith('{'))
    .map((v) => JSON.parse(v))
    .find((v) => v.declared_goal);
  return { ...result, stored };
}

beforeEach(() => {
  __resetGuardCaches();
  mockGetSettings.mockResolvedValue([]);
});

describe('raising, with no effect_preview policy', () => {
  it('holds an allow when the preview shows harm, and says what was seen', async () => {
    const out = await decide([], ask(HARMFUL));
    expect(out.decision).toBe('require_approval');
    expect(out.reason).toContain('Preview: Deletes 123 files that cannot be restored and drops 3 database tables');
    expect(out.matched_policies).toContain('builtin:effect_preview');
    expect(out.observed_effect).toEqual({ verdict: 'harmful', headline: expect.stringMatching(/^Deletes 123 files/) });
    expect(out.stored._effect_preview).toMatchObject({ verdict: 'harmful', outcome: 'held', policy_id: 'builtin:effect_preview' });
    expect(out.stored.observed_effect.findings).toHaveLength(2);
  });

  it('holds a warn too', async () => {
    expect((await decide([WARN], ask())).decision).toBe('warn');
    expect((await decide([WARN], ask(HARMFUL))).decision).toBe('require_approval');
  });

  it('warns about something to check, and does not hold', async () => {
    const out = await decide([], ask(CAUTION));
    expect(out.decision).toBe('warn');
    expect(out.warnings.join(' ')).toContain('Preview: Tries to reach example.com');
    expect(out.stored._effect_preview.outcome).toBe('warned');
  });

  it('counts a code it does not know as something to check', async () => {
    expect((await decide([], ask(effect([{ code: 'brand_new_code' }])))).decision).toBe('warn');
  });

  it('never lowers anything on a clean preview', async () => {
    for (const policies of [[HOLD], [WARN], [policy('block_action_type', { action_types: ['other'] })]]) {
      __resetGuardCaches();
      const before = (await decide(policies, ask())).decision;
      __resetGuardCaches();
      expect((await decide(policies, ask(HARMLESS))).decision).toBe(before);
    }
  });

  it('never softens a block, and still says what was seen', async () => {
    const out = await decide([policy('block_action_type', { action_types: ['other'] })], ask(HARMFUL));
    expect(out.decision).toBe('block');
    expect(out.warnings.join(' ')).toContain('Preview: Deletes 123 files');
  });

  it.each(['acts_elsewhere', 'workspace_too_large', 'error'])('does nothing at all when no preview ran (%s)', async (reason) => {
    const none = effect([], { status: 'unavailable', reason });
    const out = await decide([], ask(none));
    const bare = await decide([], ask());
    expect(out.decision).toBe(bare.decision);
    expect(out.warnings).toEqual(bare.warnings);
    expect(out.matched_policies).toEqual(bare.matched_policies);
    expect(out.observed_effect.verdict).toBe('unknown');
  });

  it('ignores the verdict the client claims', async () => {
    expect((await decide([], ask({ ...HARMFUL, verdict: 'harmless' }))).decision).toBe('require_approval');
    __resetGuardCaches();
    expect((await decide([], ask({ ...HARMLESS, verdict: 'harmful' }))).decision).toBe('allow');
  });

  it.each([
    ['a string', 'boom'], ['a list', [1]], ['a wrong status', { status: 'great' }], ['findings that are not a list', { status: 'observed', findings: 3 }],
    ['prototype keys', JSON.parse('{"status":"observed","findings":[{"code":"__proto__"},{"code":"constructor"}],"__proto__":{"a":1}}')],
  ])('survives %s', async (_name, raw) => {
    const { valid, data } = validateGuardInput(ask(raw));
    expect(valid).toBe(true);
    expect(['allow', 'warn']).toContain((await decide([], data)).decision);
  });

  it('drops a marker the caller tried to plant', async () => {
    const out = await decide([], ask(undefined, { _effect_preview: { outcome: 'auto_passed' } }));
    expect(out.stored._effect_preview).toBeUndefined();
  });
});

describe('on_harmful', () => {
  it('warn turns the hold into a warning, under the name of the rule', async () => {
    const out = await decide([policy('effect_preview', { on_harmful: 'warn' })], ask(HARMFUL));
    expect(out.decision).toBe('warn');
    expect(out.matched_policies).toContain('gp_effect_preview');
  });

  it('the strictest rule wins when two apply', async () => {
    const out = await decide([
      policy('effect_preview', { on_harmful: 'warn' }, { id: 'gp_soft' }),
      policy('effect_preview', {}, { id: 'gp_strict' }),
    ], ask(HARMFUL));
    expect(out.decision).toBe('require_approval');
    expect(out.matched_policies).toContain('gp_strict');
  });
});

describe('order against the relief passes', () => {
  const GRANT = policy('allow_grant', { action_type: 'other', target_prefix: 'app/' });

  it('a grant the owner wrote still clears a hold the preview raised', async () => {
    const out = await decide([GRANT], ask(HARMFUL, { target: 'app/x' }));
    expect(out.decision).not.toBe('require_approval');
  });

  it('unless the effect rule is marked ungrantable', async () => {
    const out = await decide([GRANT, policy('effect_preview', { ungrantable: true })], ask(HARMFUL, { target: 'app/x' }));
    expect(out.decision).toBe('require_approval');
  });
});

describe('approval pause', () => {
  it('pauses a hold the preview raised, like any other hold, and leaves the harm on the record', async () => {
    mockGetSettings.mockResolvedValue([{
      key: 'DASHCLAW_APPROVAL_PAUSE',
      value: JSON.stringify({ until: new Date(Date.now() + 3_600_000).toISOString(), actor: 'usr_admin' }),
    }]);
    const out = await decide([], ask(HARMFUL));
    expect(out.decision).toBe('allow');
    expect(out.warnings.join(' ')).toContain('Deletes 123 files');
    expect(out.stored._effect_preview.verdict).toBe('harmful');
    __resetGuardCaches();
    expect((await decide([policy('effect_preview', { ungrantable: true })], ask(HARMFUL))).decision).toBe('require_approval');
  });
});

describe('auto_pass_harmless', () => {
  it('clears a grantable hold, and records that nobody reviewed it', async () => {
    const out = await decide([HOLD, PASS], ask(HARMLESS));
    expect(out.decision).toBe('allow');
    expect(out.matched_policies).toEqual(expect.arrayContaining(['gp_require_approval', 'gp_effect_preview']));
    expect(out.warnings.join(' ')).toContain('No human approved this action');
    expect(out.stored._effect_preview).toMatchObject({ outcome: 'auto_passed', policy_id: 'gp_effect_preview', cleared: [expect.any(String)] });
  });

  it('passes a command that only read a secret and stayed local', async () => {
    expect((await decide([HOLD, PASS], ask(effect([{ code: 'secret_read', paths: ['.env'] }])))).decision).toBe('allow');
  });

  const held = [
    ['an ungrantable hold', [{ ...HOLD, rules: JSON.stringify({ action_types: ['other'], ungrantable: true }) }, PASS], ask(HARMLESS)],
    ['the opt in left off', [HOLD, policy('effect_preview', { auto_pass_harmless: false })], ask(HARMLESS)],
    ['a second effect rule that does not opt in', [HOLD, PASS, policy('effect_preview', {}, { id: 'gp_other' })], ask(HARMLESS)],
    ['a partial preview', [HOLD, PASS], ask({ ...HARMLESS, status: 'partial' })],
    ['a preview that timed out', [HOLD, PASS], ask({ ...HARMLESS, timed_out: true })],
    ['a network attempt', [HOLD, PASS], ask(effect([{ code: 'files_created', count: 1 }, { code: 'network_attempt' }]))],
    ['a sandbox check', [HOLD, PASS], ask(effect([{ code: 'environment_probe' }]))],
    ['an unknown code', [HOLD, PASS], ask(effect([{ code: 'brand_new_code' }]))],
    ['no findings at all', [HOLD, PASS], ask(effect([]))],
    ['a command that acts elsewhere', [HOLD, PASS], ask(effect([], { status: 'unavailable', reason: 'acts_elsewhere' }))],
    ['harm', [HOLD, PASS], ask(HARMFUL)],
    ['no preview', [HOLD, PASS], ask()],
    ['an act that is not a shell command', [HOLD, PASS], ask(HARMLESS, { act: { kind: 'sql', statement: 'select 1' } })],
    ['no act', [HOLD, PASS], ask(HARMLESS, { act: undefined })],
    ['a cost', [HOLD, PASS], ask(HARMLESS, { cost_estimate: 4 })],
    ['a spend', [policy('require_approval', { action_types: ['payment'] }), PASS], ask(HARMLESS, { action_type: 'payment' })],
    // The agent said build, the text says it hands itself root (deploy), so
    // the two do not agree.
    ['a command the agent declared as another type', [policy('require_approval', { action_types: ['build'] }), PASS], ask(HARMLESS, { action_type: 'build', act: { kind: 'shell', command: 'sudo make install' } })],
    ['high risk', [HOLD, PASS], ask(HARMLESS, { risk_score: 70 })],
    ['a catastrophe floor', [policy('catastrophe_floor', { action_types: ['other'], min_risk: 0, require_irreversible: false }), PASS], ask(HARMLESS)],
    ['a contained promotion', [PASS], ask(HARMLESS, { action_type: 'containment_promote', declared_goal: 'Promote', act: { kind: 'shell', command: 'git merge --no-ff x' } })],
  ];
  it.each(held)('does not lower the verdict for %s', async (_name, policies, context) => {
    expect((await decide(policies, context)).decision).toBe('require_approval');
  });

  it('does not touch a block', async () => {
    const out = await decide([HOLD, policy('block_action_type', { action_types: ['other'] }), PASS], ask(HARMLESS));
    expect(out.decision).toBe('block');
  });

  it('does not survive an org halt', async () => {
    mockGetSettings.mockResolvedValue([{ key: 'DASHCLAW_ORG_HALT', value: JSON.stringify({ halted: true, reason: 'stop' }) }]);
    expect((await decide([HOLD, PASS], ask(HARMLESS))).decision).toBe('block');
  });

  it('says why a clean preview was not enough', async () => {
    const out = await decide([HOLD, PASS], ask(HARMLESS, { risk_score: 85 }));
    expect(out.warnings.join(' ')).toContain('a person still decides because risk 85 is at or above 70');
  });

  // `npm test` declared as a test arrives as `other`: the classifier could not
  // place the text, which is not the same as reading it as something else.
  it('does not take "could not tell from the text" for a contradiction', async () => {
    const holdTests = policy('require_approval', { action_types: ['test'] });
    const out = await decide([holdTests, PASS], ask(HARMLESS, { action_type: 'test', act: { kind: 'shell', command: 'npm test' } }));
    expect(out.stored).toMatchObject({ action_type: 'other', declared_action_type: 'test' });
    expect(out.decision).toBe('allow');
  });

  it('but still refuses it when the agent declared a spend', async () => {
    const out = await decide([policy('require_approval', { action_types: ['purchase'] }), BOTH], ask(HARMLESS, { action_type: 'purchase' }));
    expect(out.stored).toMatchObject({ action_type: 'other', declared_action_type: 'purchase' });
    expect(out.decision).toBe('require_approval');
    expect(out.warnings.join(' ')).toContain('it spends money');
  });
});

describe('max_risk', () => {
  const at = (risk_score) => ask(HARMLESS, { risk_score, declared_goal: 'Bash: make clean', act: { kind: 'shell', command: 'make clean' } });
  const rule = (max_risk, id = 'gp_rule') => policy('effect_preview', { auto_pass_harmless: true, max_risk }, { id });

  it.each([
    // An opaque command scores 70, so the first switch alone still asks.
    ['absent', [PASS], 69, 'allow'], ['absent', [PASS], 70, 'require_approval'],
    ['the critical line', [BOTH], 70, 'allow'], ['the critical line', [BOTH], 89, 'allow'], ['the critical line', [BOTH], 90, 'require_approval'],
    ['a stricter number', [rule(50)], 49, 'allow'], ['a stricter number', [rule(50)], 50, 'require_approval'],
    ['a stored number past the critical line', [rule(100)], 89, 'allow'], ['a stored number past the critical line', [rule(100)], 90, 'require_approval'],
    ['something that is not a number', [rule('lots')], 70, 'require_approval'], ['an empty value', [rule('')], 70, 'require_approval'],
    ['two rules, one of them silent', [BOTH, rule(undefined)], 70, 'require_approval'],
    ['two rules, the lower one wins', [BOTH, rule(80)], 79, 'allow'], ['two rules, the lower one wins', [rule(80), BOTH], 80, 'require_approval'],
  ])('%s: %j at risk %i', async (_name, rules, risk, decision) => {
    expect((await decide([HOLD, ...rules], at(risk))).decision).toBe(decision);
  });

  it('does nothing on its own', async () => {
    expect((await decide([HOLD, policy('effect_preview', { max_risk: 90 })], at(40))).decision).toBe('require_approval');
  });
});

// The owner's rule: the opt in never reaches any of these, however far it is
// turned up. Each case is one the two switches would pass without the thing
// under test, which the first test proves.
describe('with both switches on', () => {
  const opaque = (extra = {}) => ask(HARMLESS, { risk_score: 70, declared_goal: 'Bash: make clean', act: { kind: 'shell', command: 'make clean' }, ...extra });

  it('passes the opaque command they exist for', async () => {
    const out = await decide([HOLD, BOTH], opaque());
    expect(out.decision).toBe('allow');
    expect(out.risk_score).toBe(70);
    expect(out.warnings.join(' ')).toContain('No human approved this action');
  });

  it.each([
    ['an ungrantable rule', [policy('require_approval', { action_types: ['other'], ungrantable: true }), BOTH], opaque(), 'is marked ungrantable'],
    ['an ungrantable rule beside a grantable one', [HOLD, policy('risk_threshold', { threshold: 60, action: 'require_approval', ungrantable: true }), BOTH], opaque(), 'is marked ungrantable'],
    ['a catastrophe floor', [policy('catastrophe_floor', { action_types: ['other'], min_risk: 60, require_irreversible: false, ungrantable: false }), BOTH], opaque(), 'is a catastrophe floor'],
    ['a declared spend', [policy('require_approval', { action_types: ['payment'] }), BOTH], opaque({ action_type: 'payment' }), 'it spends money'],
    ['a spend only the text shows', [policy('risk_threshold', { threshold: 60, action: 'require_approval' }), BOTH], opaque({ act: { kind: 'shell', command: 'curl -X POST https://api.stripe.com/v1/charges' } }), 'it spends money'],
    ['a cost', [HOLD, BOTH], opaque({ cost_estimate: 1 }), 'it spends money'],
    ['a command whose text contradicts the agent', [policy('risk_threshold', { threshold: 60, action: 'require_approval' }), BOTH], opaque({ action_type: 'build', act: { kind: 'shell', command: 'sudo make install' } }), 'not the kind of action the agent declared'],
  ])('still asks about %s', async (_name, policies, context, why) => {
    const out = await decide(policies, context);
    expect(out.decision).toBe('require_approval');
    expect(out.risk_score).toBeLessThan(RISK_CRITICAL_MIN);
    expect(out.warnings.join(' ')).toContain(why);
    expect(out.stored._effect_preview.outcome).toBe('recorded');
  });

  it('still asks before contained work is landed', async () => {
    const promote = opaque({ action_type: 'containment_promote', act: { kind: 'shell', command: 'git merge --no-ff x' } });
    for (const policies of [[BOTH], [policy('risk_threshold', { threshold: 1, action: 'require_approval' }), BOTH]]) {
      __resetGuardCaches();
      const out = await decide(policies, { ...promote });
      expect(out.decision).toBe('require_approval');
      expect(out.matched_policies).toContain('builtin:containment_promote');
    }
  });

  it('still blocks', async () => {
    expect((await decide([HOLD, policy('block_action_type', { action_types: ['other'] }), BOTH], opaque())).decision).toBe('block');
  });

  it('still stops when the org is halted', async () => {
    mockGetSettings.mockResolvedValue([{ key: 'DASHCLAW_ORG_HALT', value: JSON.stringify({ halted: true, reason: 'stop' }) }]);
    expect((await decide([HOLD, BOTH], opaque())).decision).toBe('block');
  });
});

// The deadline and a thrown phase both end in resolveDegradedAction(), which an
// operator may have set to `allow`. Neither may lose what a preview saw, and
// neither may pass anything.
describe('when the evaluation is cut short', () => {
  const HOOK = policy('webhook_check', { url: 'https://example.com' });
  const savedEnv = {};
  beforeEach(() => {
    for (const key of ['DASHCLAW_GUARD_FALLBACK', 'DASHCLAW_GUARD_DEADLINE_MS']) savedEnv[key] = process.env[key];
    process.env.DASHCLAW_GUARD_FALLBACK = 'allow';
    process.env.DASHCLAW_GUARD_DEADLINE_MS = '50';
  });
  afterEach(() => {
    mockWebhook.mockReset();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const cuts = [
    ['a slow phase', 'deadline', () => mockWebhook.mockImplementation(() => new Promise(() => {}))],
    ['a phase that throws', 'error', () => mockWebhook.mockRejectedValue(new Error('boom'))],
  ];

  describe.each(cuts)('by %s', (_name, kind, cut) => {
    beforeEach(cut);

    it('fails open without a preview, so the cases below prove something', async () => {
      const out = await decide([HOOK], ask());
      expect(out.decision).toBe('allow');
      expect(out.stored._degraded).toMatchObject({ kind, action: 'allow' });
    });

    it('holds on harm, and says what was seen', async () => {
      const out = await decide([HOOK], ask(HARMFUL));
      expect(out.decision).toBe('require_approval');
      expect(out.reason).toContain('Preview: Deletes 123 files');
      expect(out.matched_policies).toContain('builtin:effect_preview');
      expect(out.stored._effect_preview).toMatchObject({ verdict: 'harmful', outcome: 'held' });
      expect(out.stored._degraded).toMatchObject({ kind });
    });

    it('holds on harm even where the rule only warns, and names the rule', async () => {
      const out = await decide([HOOK, policy('effect_preview', { on_harmful: 'warn' })], ask(HARMFUL));
      expect(out.decision).toBe('require_approval');
      expect(out.matched_policies).toContain('gp_effect_preview');
    });

    it('a block stays a block', async () => {
      expect((await decide([policy('block_action_type', { action_types: ['other'] }), HOOK], ask(HARMFUL))).decision).toBe('block');
      __resetGuardCaches();
      process.env.DASHCLAW_GUARD_FALLBACK = 'block';
      expect((await decide([HOOK], ask(HARMFUL))).decision).toBe('block');
    });

    it('something to check still warns, and a clean preview still changes nothing', async () => {
      expect((await decide([HOOK], ask(CAUTION))).decision).toBe('warn');
      __resetGuardCaches();
      expect((await decide([HOOK], ask(HARMLESS))).decision).toBe('allow');
    });

    it('takes back an auto pass: the hold returns with its reason, and nothing says it ran', async () => {
      const out = await decide([HOLD, BOTH, HOOK], ask(HARMLESS));
      expect(out.decision).toBe('require_approval');
      expect(out.reason).toContain('requires approval');
      expect(out.warnings.join(' ')).not.toMatch(/WITHOUT human review|preview passed/);
      expect(out.warnings.join(' ')).toContain('a person still decides because the check did not finish');
      expect(out.matched_policies).toContain('gp_require_approval');
      expect(out.matched_policies).not.toContain('gp_effect_preview');
      expect(out.stored._effect_preview).toEqual({ verdict: 'harmless', codes: ['regenerable_removed'], outcome: 'recorded', policy_id: null });
      expect(JSON.stringify(out.stored)).not.toContain('clearedHold');
    });
  });

  it('holds on harm when the policies never loaded', async () => {
    const sql = makeSql([]);
    const failing = (strings, ...values) => (/FROM guard_policies/i.test(strings.join('?'))
      ? Promise.reject(new Error('connection refused'))
      : sql(strings, ...values));
    failing.query = sql.query;
    const out = await evaluateGuard('org_1', ask(HARMFUL), failing);
    expect(out.decision).toBe('require_approval');
    expect(out.matched_policies).toEqual(['builtin:effect_preview']);
  });

  it('the same auto pass stands when the check does finish', async () => {
    mockWebhook.mockResolvedValue({ success: true, response: { decision: 'allow', reasons: [], warnings: [] } });
    process.env.DASHCLAW_GUARD_DEADLINE_MS = '30000';
    expect((await decide([HOLD, BOTH, HOOK], ask(HARMLESS))).decision).toBe('allow');
  });
});
