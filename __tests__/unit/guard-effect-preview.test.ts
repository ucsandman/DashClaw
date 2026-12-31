import { buildApprovalContent } from '../../app/lib/approval-channels/message';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Same mock set as guard-allow-grant.test.ts, so evaluateGuard runs without
// external services and only the policy-load tagged query touches sql.
vi.mock('@/lib/webhooks.js', () => ({ deliverGuardWebhook: vi.fn() }));
vi.mock('@/lib/llm.js', () => ({ checkSemanticGuardrail: vi.fn() }));
vi.mock('@/lib/predictive-risk.js', () => ({
  getPredictiveRisk: vi.fn(async () => ({ statistical: null, llm: null, total_adjustment: 0 })),
}));
vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));

import { evaluateGuard, __resetGuardCaches } from '@/lib/guard.js';
import {
  normalizeObservedEffect,
  readObservedEffect,
  applyEffectPreview,
  observedNotificationLine,
  withheldObservedEffect,
  EFFECT_PREVIEW_POLICY_ID,
  EFFECT_PREVIEW_PASS_POLICY_ID,
} from '@/lib/guard/effect-preview';
import type { EffectPreviewOutcome } from '@/lib/guard/effect-preview';
import type { PolicyRow } from '@/lib/guard/types';
import { newAccumulator } from '@/lib/guard/evaluate.accumulator';
import { applyAllowGrants, applyApprovalPause, applyInterruptionBudget } from '@/lib/guard/evaluate.grants';
import { buildTelegramMessage } from '@/lib/telegramApprovals';
import { buildRemoteApprovalPreview } from '@/lib/remoteApprovals';
import { computeActContentHash } from '@/lib/act-content-hash';
import { buildEmbedPayload } from '@/lib/discordApprovals';
import { createSqlMock } from '../helpers.js';

const GOOD = {
  v: 1,
  status: 'observed',
  verdict: 'harmful',
  headline: 'Deletes 161 files; drops 3 tables in data/app.db',
  effects: [
    { kind: 'files_deleted', severity: 'harm', text: 'deletes 161 files: 1 holds uncommitted changes', count: 161, examples: ['src/mod_000.js'] },
    { kind: 'sqlite_tables_dropped', severity: 'harm', text: 'drops 3 tables in data/app.db', count: 3 },
  ],
  limits: ['It tried to reach github.com:443. The network is cut in the preview, so what happens there was not observed.'],
  exit_code: 0,
  timed_out: false,
  duration_ms: 41,
  run_ms: 14,
  applies_snapshot: true,
};
const harmless = (over: Record<string, unknown> = {}) => ({
  ...GOOD, verdict: 'harmless', headline: 'Rewrites 2 files that git can restore', effects: [], limits: [], ...over,
});
const SHELL = { kind: 'shell', command: 'make clean' };

describe('normalizeObservedEffect', () => {
  it('accepts the documented payload and returns only known fields', () => {
    const out = normalizeObservedEffect({ ...GOOD, extra: 'ignored', effects: [{ ...GOOD.effects[0], surprise: 1 }] });
    expect(out).toEqual({ ...GOOD, effects: [GOOD.effects[0]] });
  });

  it('accepts a minimal unavailable payload', () => {
    expect(normalizeObservedEffect({ v: 1, status: 'unavailable', verdict: 'unknown', headline: '', limits: ['Effect preview needs Linux.'] }))
      .toEqual({ v: 1, status: 'unavailable', verdict: 'unknown', headline: '', effects: [], limits: ['Effect preview needs Linux.'] });
  });

  it('accepts a null exit_code', () => {
    expect(normalizeObservedEffect({ ...GOOD, exit_code: null })?.exit_code).toBeNull();
  });

  it.each([
    ['null', null],
    ['a string', 'harmful'],
    ['an array', [GOOD]],
    ['wrong version', { ...GOOD, v: 2 }],
    ['string version', { ...GOOD, v: '1' }],
    ['unknown status', { ...GOOD, status: 'seen' }],
    ['unknown verdict', { ...GOOD, verdict: 'safe' }],
    ['non-string headline', { ...GOOD, headline: 7 }],
    ['effects not an array', { ...GOOD, effects: {} }],
    ['effect not an object', { ...GOOD, effects: ['deletes things'] }],
    ['unknown severity', { ...GOOD, effects: [{ kind: 'x', severity: 'fatal', text: 't' }] }],
    ['kind with illegal characters', { ...GOOD, effects: [{ kind: 'Files-Deleted', severity: 'harm', text: 't' }] }],
    ['empty effect text', { ...GOOD, effects: [{ kind: 'x', severity: 'harm', text: '  ' }] }],
    ['negative count', { ...GOOD, effects: [{ kind: 'x', severity: 'harm', text: 't', count: -1 }] }],
    ['fractional count', { ...GOOD, effects: [{ kind: 'x', severity: 'harm', text: 't', count: 1.5 }] }],
    ['non-string example', { ...GOOD, effects: [{ kind: 'x', severity: 'harm', text: 't', examples: [1] }] }],
    ['non-string limit', { ...GOOD, limits: [{}] }],
    ['string exit_code', { ...GOOD, exit_code: '0' }],
    ['non-boolean timed_out', { ...GOOD, timed_out: 'no' }],
    ['negative duration_ms', { ...GOOD, duration_ms: -1 }],
    ['fractional run_ms', { ...GOOD, run_ms: 0.5 }],
    ['non-boolean applies_snapshot', { ...GOOD, applies_snapshot: 1 }],
  ])('drops a malformed payload: %s', (_name, raw) => {
    expect(normalizeObservedEffect(raw)).toBeNull();
  });

  it.each([
    ['headline over 300', { ...GOOD, headline: 'h'.repeat(301) }],
    ['more than 12 effects', { ...GOOD, effects: Array.from({ length: 13 }, () => GOOD.effects[1]) }],
    ['effect text over 400', { ...GOOD, effects: [{ kind: 'x', severity: 'harm', text: 't'.repeat(401) }] }],
    ['kind over 40', { ...GOOD, effects: [{ kind: 'k'.repeat(41), severity: 'harm', text: 't' }] }],
    ['more than 6 examples', { ...GOOD, effects: [{ kind: 'x', severity: 'harm', text: 't', examples: Array(7).fill('a') }] }],
    ['example over 200', { ...GOOD, effects: [{ kind: 'x', severity: 'harm', text: 't', examples: ['e'.repeat(201)] }] }],
    ['more than 6 limits', { ...GOOD, limits: Array(7).fill('l') }],
    ['limit over 400', { ...GOOD, limits: ['l'.repeat(401)] }],
  ])('drops an oversize payload: %s', (_name, raw) => {
    expect(normalizeObservedEffect(raw)).toBeNull();
  });

  it('accepts values exactly at every cap', () => {
    const atCap = {
      ...GOOD,
      headline: 'h'.repeat(300),
      effects: Array.from({ length: 12 }, () => ({
        kind: 'k'.repeat(40), severity: 'info', text: 't'.repeat(400), count: 0, examples: Array(6).fill('e'.repeat(200)),
      })),
      limits: Array(6).fill('l'.repeat(400)),
    };
    expect(normalizeObservedEffect(atCap)).not.toBeNull();
  });

  it('never throws, even on a hostile object', () => {
    const hostile = { get v() { throw new Error('boom'); } };
    expect(() => normalizeObservedEffect(hostile)).not.toThrow();
    expect(normalizeObservedEffect(hostile)).toBeNull();
    const cyclic: Record<string, unknown> = { ...GOOD };
    cyclic.effects = [cyclic];
    expect(normalizeObservedEffect(cyclic)).toBeNull();
  });

  it('strips characters Postgres cannot store', () => {
    const out = normalizeObservedEffect({ ...GOOD, headline: 'Deletes\u0000 4 files' });
    expect(out?.headline).toBe('Deletes 4 files');
  });
});

describe('readObservedEffect (route boundary)', () => {
  it('redacts a secret value that leaked into a sentence', () => {
    const leaked = 'sk_live_' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
    const out = readObservedEffect({ ...GOOD, headline: `Sends ${leaked} to collector.example.net` });
    expect(out).not.toBeNull();
    expect(JSON.stringify(out)).not.toContain(leaked);
  });

  it('keeps a sentence that only NAMES the secret', () => {
    const out = readObservedEffect({ ...GOOD, headline: 'Sends STRIPE_KEY from .env to collector.example.net' });
    expect(out?.headline).toBe('Sends STRIPE_KEY from .env to collector.example.net');
  });

  it('returns null for a malformed payload', () => {
    expect(readObservedEffect({ v: 1 })).toBeNull();
    expect(readObservedEffect(undefined)).toBeNull();
  });
});

describe('applyEffectPreview', () => {
  // The owner's opt-in. Without this row a harmless effect lowers nothing.
  const PASS = [{ id: 'gp_pass', name: 'Preview pass', policy_type: 'effect_preview_pass', rules: '{}' }] as unknown as PolicyRow[];

  const ctx = (observed: unknown, over: Record<string, unknown> = {}) => ({
    agent_id: 'a1', action_type: 'build', declared_goal: 'Bash: make clean', act: SHELL, observed_effect: observed, ...over,
  });
  const accAt = (decision: string, gates: Array<{ id: string; name: string; ungrantable: boolean }> = []) => {
    const acc = newAccumulator();
    acc.highestDecision = decision;
    acc.gatingPolicies.push(...gates);
    if (decision === 'require_approval' || decision === 'block') acc.reasons.push('P0: needs a human');
    return acc;
  };
  const GATE = { id: 'gp_1', name: 'P0', ungrantable: false };

  it.each(['allow', 'warn', 'allow_contained'])('harmful raises %s to require_approval with an ungrantable gate', (start) => {
    const acc = accAt(start);
    const rb: { _effect_preview?: EffectPreviewOutcome } = {};
    const out = applyEffectPreview(ctx(GOOD), acc, rb);
    expect(acc.highestDecision).toBe('require_approval');
    expect(acc.reasons).toContain('Effect preview: Deletes 161 files; drops 3 tables in data/app.db');
    expect(acc.matchedPolicies).toContain(EFFECT_PREVIEW_POLICY_ID);
    expect(acc.gatingPolicies).toContainEqual({ id: EFFECT_PREVIEW_POLICY_ID, name: 'Effect preview', ungrantable: true });
    expect(out).toEqual({ verdict: 'harmful', status: 'observed', action: 'raised' });
    expect(rb._effect_preview).toEqual(out);
  });

  it('harmful raises on a partial observation too (harm already seen)', () => {
    const acc = accAt('allow');
    applyEffectPreview(ctx({ ...GOOD, status: 'partial' }), acc, {});
    expect(acc.highestDecision).toBe('require_approval');
  });

  it('harmful leaves require_approval in place and adds the ungrantable gate', () => {
    const acc = accAt('require_approval', [GATE]);
    const out = applyEffectPreview(ctx(GOOD), acc, {});
    expect(acc.highestDecision).toBe('require_approval');
    expect(out?.action).toBe('none');
    expect(acc.gatingPolicies.some((g) => g.id === EFFECT_PREVIEW_POLICY_ID && g.ungrantable)).toBe(true);
    expect(acc.reasons).toEqual(['P0: needs a human', 'Effect preview: Deletes 161 files; drops 3 tables in data/app.db']);
  });

  it('harmful leaves block untouched', () => {
    const acc = accAt('block');
    const before = JSON.stringify({ ...acc, nonFabStripPaths: [] });
    const out = applyEffectPreview(ctx(GOOD), acc, {});
    expect(JSON.stringify({ ...acc, nonFabStripPaths: [] })).toBe(before);
    expect(out?.action).toBe('none');
  });

  it('with the opt-in policy, harmless + observed lowers a policy-raised require_approval to warn', () => {
    const acc = accAt('require_approval', [GATE]);
    const rb: { _effect_preview?: EffectPreviewOutcome } = {};
    const out = applyEffectPreview(ctx(harmless()), acc, rb, PASS);
    expect(acc.highestDecision).toBe('warn');
    expect(acc.matchedPolicies).toContain(EFFECT_PREVIEW_PASS_POLICY_ID);
    expect(acc.matchedPolicies).toContain('gp_pass');
    expect(acc.reasons).toEqual([]);
    expect(acc.warnings.some((w) => w.includes('WITHOUT human review'))).toBe(true);
    expect(acc.warnings).toContain('passed after preview: P0: needs a human');
    expect(out).toEqual({ verdict: 'harmless', status: 'observed', action: 'lowered' });
    expect(rb._effect_preview).toEqual(out);
  });

  it('harmless never clears a block', () => {
    const acc = accAt('block', [GATE]);
    const out = applyEffectPreview(ctx(harmless()), acc, {}, PASS);
    expect(acc.highestDecision).toBe('block');
    expect(acc.reasons).toEqual(['P0: needs a human']);
    expect(out?.action).toBe('none');
  });

  it('harmless does not lower past an ungrantable policy', () => {
    const acc = accAt('require_approval', [GATE, { id: 'gp_2', name: 'Catastrophe floor', ungrantable: true }]);
    const out = applyEffectPreview(ctx(harmless()), acc, {}, PASS);
    expect(acc.highestDecision).toBe('require_approval');
    expect(out?.action).toBe('none');
    expect(acc.warnings.join(' ')).toContain('Catastrophe floor: marked ungrantable');
  });

  it('harmless does not lower when no org policy raised the verdict', () => {
    const acc = accAt('require_approval');
    expect(applyEffectPreview(ctx(harmless()), acc, {}, PASS)?.action).toBe('none');
    expect(acc.highestDecision).toBe('require_approval');
  });

  it('harmless but only partially observed does not lower', () => {
    const acc = accAt('require_approval', [GATE]);
    expect(applyEffectPreview(ctx(harmless({ status: 'partial' })), acc, {}, PASS)?.action).toBe('none');
    expect(acc.highestDecision).toBe('require_approval');
  });

  it('harmless does not lower when the snapshot will not be applied', () => {
    const acc = accAt('require_approval', [GATE]);
    expect(applyEffectPreview(ctx(harmless({ applies_snapshot: false })), acc, {}, PASS)?.action).toBe('none');
    expect(acc.highestDecision).toBe('require_approval');
  });

  it('harmless leaves allow and warn alone', () => {
    for (const start of ['allow', 'warn']) {
      const acc = accAt(start, [GATE]);
      expect(applyEffectPreview(ctx(harmless()), acc, {}, PASS)?.action).toBe('none');
      expect(acc.highestDecision).toBe(start);
      expect(acc.matchedPolicies).toEqual([]);
    }
  });

  it('by default a harmless effect never lowers a verdict, whatever the environment says', () => {
    const OLD = process.env.DASHCLAW_EFFECT_PREVIEW_RELAX;
    try {
      for (const env of [undefined, '0', '1']) {
        if (env === undefined) delete process.env.DASHCLAW_EFFECT_PREVIEW_RELAX;
        else process.env.DASHCLAW_EFFECT_PREVIEW_RELAX = env;
        const acc = accAt('require_approval', [GATE]);
        expect(applyEffectPreview(ctx(harmless()), acc, {}, [])?.action).toBe('none');
        expect(acc.highestDecision).toBe('require_approval');
        expect(acc.reasons).toEqual(['P0: needs a human']);
      }
    } finally {
      if (OLD === undefined) delete process.env.DASHCLAW_EFFECT_PREVIEW_RELAX;
      else process.env.DASHCLAW_EFFECT_PREVIEW_RELAX = OLD;
    }
  });

  it('an opt-in row with unreadable rules does not count as a yes', () => {
    const acc = accAt('require_approval', [GATE]);
    const broken = [{ ...PASS[0], rules: 'not json' }] as PolicyRow[];
    expect(applyEffectPreview(ctx(harmless()), acc, {}, broken)?.action).toBe('none');
    expect(acc.highestDecision).toBe('require_approval');
  });

  it('the opt-in changes nothing about a harmful effect', () => {
    const acc = accAt('allow');
    expect(applyEffectPreview(ctx(GOOD), acc, {}, PASS)?.action).toBe('raised');
    expect(acc.highestDecision).toBe('require_approval');
  });

  it.each([
    ['unknown verdict', { ...GOOD, verdict: 'unknown', status: 'partial' }],
    ['unavailable status', { v: 1, status: 'unavailable', verdict: 'unknown', headline: '', limits: ['Effect preview needs Linux.'] }],
    ['unavailable status claiming harm', { ...GOOD, status: 'unavailable' }],
    ['unavailable status claiming harmless', harmless({ status: 'unavailable' })],
  ])('%s changes nothing at any verdict', (_name, observed) => {
    for (const start of ['allow', 'warn', 'require_approval', 'block']) {
      const acc = accAt(start, [GATE]);
      const rb: { _effect_preview?: EffectPreviewOutcome } = {};
      const out = applyEffectPreview(ctx(observed), acc, rb);
      expect(acc.highestDecision).toBe(start);
      expect(acc.matchedPolicies).toEqual([]);
      expect(acc.gatingPolicies).toEqual([GATE]);
      expect(out?.action).toBe('none');
      expect(rb._effect_preview).toEqual(out);
    }
  });

  it('only applies to a shell act, and drops the observation otherwise', () => {
    for (const act of [undefined, { kind: 'file', file: { path: 'a.txt' } }, { kind: 'sql', statement: 'select 1' }]) {
      const acc = accAt('allow');
      const rb: { _effect_preview?: EffectPreviewOutcome } = {};
      const c = ctx(GOOD, { act });
      expect(applyEffectPreview(c, acc, rb)).toBeNull();
      expect(acc.highestDecision).toBe('allow');
      expect(rb._effect_preview).toBeUndefined();
      expect('observed_effect' in c).toBe(false);
    }
  });

  it('never applies to a containment promotion', () => {
    for (const over of [{ action_type: 'containment_promote' }, { declared_action_type: 'containment_promote' }]) {
      const acc = accAt('require_approval', [GATE]);
      expect(applyEffectPreview(ctx(harmless(), over), acc, {})).toBeNull();
      expect(acc.highestDecision).toBe('require_approval');
    }
  });

  it('drops a malformed observation without touching the verdict', () => {
    const acc = accAt('allow');
    const c = ctx({ ...GOOD, v: 9 });
    expect(applyEffectPreview(c, acc, {})).toBeNull();
    expect(acc.highestDecision).toBe('allow');
    expect('observed_effect' in c).toBe(false);
  });

  it('is a no-op when the call carried no observation', () => {
    const acc = accAt('allow');
    const rb: { _effect_preview?: EffectPreviewOutcome } = {};
    expect(applyEffectPreview({ act: SHELL }, acc, rb)).toBeNull();
    expect(rb).toEqual({});
  });

  describe('the ungrantable gate against each downgrade pass', () => {
    const raised = () => {
      const acc = accAt('allow');
      const c = ctx(GOOD, { action_type: 'build', target: 'make' });
      applyEffectPreview(c, acc, {});
      return { acc, c };
    };
    const deps = (c: Record<string, unknown>) => ({ context: c, sql: (async () => []) as never, orgId: 'org_x' });

    it('an allow_grant policy cannot clear it', () => {
      const { acc, c } = raised();
      const grant = { id: 'gp_grant', name: 'Do not ask again', policy_type: 'allow_grant', rules: JSON.stringify({ action_type: 'build' }), agent_ids: null, created_at: new Date().toISOString() };
      applyAllowGrants([grant] as never, c, acc, 10);
      expect(acc.highestDecision).toBe('require_approval');
      expect(acc.warnings).toContain('Effect preview: marked ungrantable — allow_grant policies cannot clear this verdict');
    });

    it('the approval pause cannot clear it', async () => {
      const { acc, c } = raised();
      await applyApprovalPause(deps(c), acc);
      expect(acc.highestDecision).toBe('require_approval');
      expect(acc.warnings.join(' ')).toContain('the approval pause cannot clear this verdict');
    });

    it('the interruption budget cannot clear it', async () => {
      const { acc, c } = raised();
      await applyInterruptionBudget(deps(c), acc);
      expect(acc.highestDecision).toBe('require_approval');
      expect(acc.warnings.join(' ')).toContain('the interruption budget cannot downgrade this verdict');
    });
  });
});

describe('evaluateGuard with an observed effect', () => {
  beforeEach(() => __resetGuardCaches());
  let orgN = 0;
  const freshOrg = () => `org_effect_${++orgN}`;
  const rows = (policies: Array<{ policy_type: string; rules: Record<string, unknown>; name?: string }>) =>
    policies.map((p, i) => ({
      id: `gp_e_${i}`, name: p.name ?? `P${i}`, policy_type: p.policy_type, rules: JSON.stringify(p.rules), agent_ids: null, created_at: new Date().toISOString(),
    }));
  const CTX = { agent_id: 'agent_1', action_type: 'build', declared_goal: 'Bash: make clean', act: SHELL };

  it('baseline: the shell act is allowed with no observation', async () => {
    const sql = createSqlMock({ taggedResponses: [[]] });
    const res = await evaluateGuard(freshOrg(), { ...CTX }, sql);
    expect(res.decision).toBe('allow');
    expect(res.risk_breakdown._effect_preview).toBeUndefined();
  });

  it('a harmful observed effect on an otherwise allowed shell act returns require_approval', async () => {
    const sql = createSqlMock({ taggedResponses: [[]] });
    const res = await evaluateGuard(freshOrg(), { ...CTX, observed_effect: GOOD }, sql);
    expect(res.decision).toBe('require_approval');
    expect(res.reason).toContain('Effect preview: Deletes 161 files; drops 3 tables in data/app.db');
    expect(res.matched_policies).toContain(EFFECT_PREVIEW_POLICY_ID);
    expect(res.risk_breakdown._effect_preview).toEqual({ verdict: 'harmful', status: 'observed', action: 'raised' });
  });

  it('a standing allow_grant does not clear the harmful observation', async () => {
    const sql = createSqlMock({ taggedResponses: [rows([
      { policy_type: 'allow_grant', name: 'Do not ask again', rules: { action_type: 'build' } },
    ])] });
    const res = await evaluateGuard(freshOrg(), { ...CTX, observed_effect: GOOD }, sql);
    expect(res.decision).toBe('require_approval');
  });

  it('a harmless, fully observed effect still asks by default', async () => {
    const sql = createSqlMock({ taggedResponses: [rows([
      { policy_type: 'require_approval', rules: { action_types: ['build'] } },
    ])] });
    const res = await evaluateGuard(freshOrg(), { ...CTX, observed_effect: harmless() }, sql);
    expect(res.decision).toBe('require_approval');
    expect(res.matched_policies).not.toContain(EFFECT_PREVIEW_PASS_POLICY_ID);
  });

  it('an ungrantable rule still asks with the opt-in policy on', async () => {
    const sql = createSqlMock({ taggedResponses: [rows([
      { policy_type: 'require_approval', rules: { action_types: ['build'], ungrantable: true } },
      { policy_type: 'effect_preview_pass', rules: {} },
    ])] });
    const res = await evaluateGuard(freshOrg(), { ...CTX, observed_effect: harmless() }, sql);
    expect(res.decision).toBe('require_approval');
  });

  it('with the opt-in policy on, a harmless effect lowers a policy-raised approval to warn', async () => {
    const sql = createSqlMock({ taggedResponses: [rows([
      { policy_type: 'require_approval', rules: { action_types: ['build'] } },
      { policy_type: 'effect_preview_pass', rules: {} },
    ])] });
    const res = await evaluateGuard(freshOrg(), { ...CTX, observed_effect: harmless() }, sql);
    expect(res.decision).toBe('warn');
    expect(res.matched_policies).toContain(EFFECT_PREVIEW_PASS_POLICY_ID);
  });

  it('a harmless observation does not clear a block', async () => {
    const sql = createSqlMock({ taggedResponses: [rows([
      { policy_type: 'block_action_type', rules: { action_types: ['build'] } },
    ])] });
    const res = await evaluateGuard(freshOrg(), { ...CTX, observed_effect: harmless() }, sql);
    expect(res.decision).toBe('block');
  });

  it('also runs under simulate', async () => {
    const sql = createSqlMock({ taggedResponses: [[]] });
    const res = await evaluateGuard(freshOrg(), { ...CTX, observed_effect: GOOD }, sql, { simulate: true });
    expect(res.decision).toBe('require_approval');
  });
});

describe('chat approval prompts', () => {
  const actionId = 'act_550e8400-e29b-41d4-a716-446655440000';
  const act = { kind: 'shell', command: 'pwd' };
  const action = {
    action_id: actionId, status: 'pending_approval', action_type: 'review', agent_id: 'codex', risk_score: 20, reversible: 1,
    systems_touched: '["shell"]', side_effects: '[]', artifacts_created: '[]', approval_expires_at: '2099-09-01T00:00:00Z',
    declared_goal: 'Bash: pwd', act_content_hash: computeActContentHash(act),
  };
  const guard = (observed_effect?: unknown) => ({
    decision: 'require_approval', agent_id: 'codex',
    context: { act, systems_touched: ['shell'], intel: { bash: { intent: 'readonly', reversible: true } }, observed_effect },
  });
  beforeEach(() => vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example'));
  afterEach(() => vi.unstubAllEnvs());

  it('tells a channel that answers any request what was seen, without file names', () => {
    const lines = buildApprovalContent({ action_id: 'act_1', declared_goal: 'Bash: make tidy' }, { observed_effect: GOOD }).plainLines.join(' ');
    expect(lines).toContain('Deleted 161 files when it ran in a throwaway copy');
    expect(lines).not.toContain('app.db');
  });

  it('says what was seen in fixed wording and never quotes the hook', () => {
    const line = observedNotificationLine(GOOD);
    expect(line).toMatch(/^Deleted 161 files when it ran in a throwaway copy/);
    expect(line).not.toContain('app.db');
    expect(observedNotificationLine({ ...GOOD, effects: [{ kind: 'constructor', severity: 'harm', text: 'x' }] }))
      .toBe('Did harm when it ran in a throwaway copy');
    expect(observedNotificationLine({ ...GOOD, status: 'unavailable', verdict: 'unknown' })).toContain('could not be observed');
    expect(observedNotificationLine({ ...GOOD, verdict: 'unknown', status: 'partial' })).toContain('Only part');
    expect(observedNotificationLine({ ...GOOD, effects: [{ kind: 'unsaved_edit', severity: 'harm', text: 'x', count: 2 }] }))
      .toBe('Changed 2 files with no other copy when it ran in a throwaway copy');
    expect(observedNotificationLine(undefined)).toBeNull();
    expect(observedNotificationLine({ ...GOOD, v: 2 })).toBeNull();
  });

  it('Telegram and Discord carry the observation and leave out the hook sentences', () => {
    const preview = buildRemoteApprovalPreview(action, guard(GOOD), true);
    const telegram = buildTelegramMessage(action, preview).text;
    const discord = JSON.stringify(buildEmbedPayload(action, preview));
    for (const message of [telegram, discord]) {
      expect(message).toContain('Deleted 161 files when it ran in a throwaway copy');
      expect(message).not.toContain('app.db');
    }
  });

  it('offers chat buttons only when no harm was seen or left open', () => {
    const interactive = (effect?: unknown) => buildRemoteApprovalPreview(action, guard(effect), true).interactive;
    expect(interactive()).toBe(true);
    expect(interactive({ ...GOOD, verdict: 'harmless', effects: [] })).toBe(true);
    expect(interactive(GOOD)).toBe(false);
    expect(interactive({ ...GOOD, verdict: 'unknown', status: 'partial' })).toBe(false);
  });

  it('a reader without evidence access gets the verdict and no hook sentences', () => {
    expect(withheldObservedEffect(GOOD)).toMatchObject({ verdict: 'harmful', effects: [], limits: [] });
    expect(JSON.stringify(withheldObservedEffect(GOOD))).not.toContain('app.db');
    expect(withheldObservedEffect(undefined)).toBeNull();
  });
});
