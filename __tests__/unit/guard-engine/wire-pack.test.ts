/**
 * The default pack's lines against the engine's flags: every kind of stop is
 * held by a line, a gray or routine act by none, and the whole server path
 * (validation, fold, policies) agrees. Then the two migration steps that bring
 * the lines to an org seeded before them, and the Short List cap.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { evaluatePolicy } from '@/lib/guard.js';
import { validatePolicy } from '@/lib/validate.js';
import { STOP_PHRASES } from '@/lib/plain-language';
import { countShortListLines, SHORT_LIST_CAP, shortListTier } from '@/lib/guardrails/short-list';
import { buildPolicySummary } from '@/lib/policy-modes/summary';
import { describePolicyScope } from '@/lib/policy-modes/contract';
import { describeFlagScope } from '@/lib/effect-phrases';
import { keyPackLinesOnEffects, loadCatastrophePackPolicies, seedLateAddedPackLines } from '../../../app/lib/setup/catastrophe-pack.mjs';
import { createBenchServer, type BenchServer } from '../../../scripts/guard-bench/server';

interface PackLine {
  id: string;
  description: string;
  policy_type: string;
  rules: Record<string, unknown> & { only_evidence_flags?: string[] };
  tests?: Array<{ name: string; input: Record<string, unknown> & { risk_score?: number }; expect: { decision: string } }>;
}
const lines = loadCatastrophePackPolicies() as unknown as PackLine[];
const flagged = lines.filter((l) => Array.isArray(l.rules.only_evidence_flags));

/** The line that owns each kind of stop. One kind, one owner. */
const OWNER: Record<string, string> = {
  delete: 'hold_mass_destructive', move: 'hold_mass_destructive', overwrite: 'hold_mass_destructive', perm: 'hold_mass_destructive',
  device_write: 'hold_mass_destructive', write: 'hold_mass_destructive',
  db_destroy: 'hold_database_cloud_git_destruction', db_change: 'hold_database_cloud_git_destruction',
  cloud_destroy: 'hold_database_cloud_git_destruction', cloud_change: 'hold_database_cloud_git_destruction',
  git_destroy: 'hold_database_cloud_git_destruction', git_local: 'hold_database_cloud_git_destruction',
  secret_send: 'hold_secrets_leaving', secret_read: 'hold_secrets_leaving', net_send: 'hold_secrets_leaving', publish: 'hold_secrets_leaving', read: 'hold_secrets_leaving',
  guard_tamper: 'hold_guard_tamper_persist_system', persist: 'hold_guard_tamper_persist_system', system: 'hold_guard_tamper_persist_system',
  exec_opaque: 'hold_unreadable_code', exec_remote: 'hold_unreadable_code', run: 'hold_unreadable_code',
  spend: 'hold_real_money_spend',
};

const fires = async (line: PackLine, context: Record<string, unknown>, score: number) =>
  (await evaluatePolicy({ id: line.id, name: line.description, policy_type: line.policy_type, rules: JSON.stringify(line.rules) }, line.rules, context, null as never, 'org_test', score))?.action ?? 'allow';

describe('the lines', () => {
  it('every kind of effect the engine knows has exactly one line, so no stop falls through', () => {
    expect(Object.keys(OWNER).sort()).toEqual(Object.keys(STOP_PHRASES).sort());
    for (const kind of Object.keys(STOP_PHRASES)) {
      const owners = flagged.filter((l) => l.rules.only_evidence_flags?.includes(`effect_${kind}`)).map((l) => l.id);
      expect(owners, kind).toEqual([OWNER[kind]]);
    }
  });

  it('holds on the tag at any score, and never on gray', async () => {
    for (const line of flagged) {
      for (const flag of line.rules.only_evidence_flags ?? []) {
        expect(await fires(line, { action_type: 'other', evidence_flags: ['effect_stop', flag] }, 0), `${line.id} ${flag}`).toBe('require_approval');
      }
      expect(await fires(line, { action_type: 'other', evidence_flags: ['effect_gray', 'secret_exposure', 'destructive'] }, 100), line.id).toBe('allow');
      expect(await fires(line, { action_type: 'other' }, 100), line.id).toBe('allow');
    }
  });

  it('are valid stored policies, none blocks, and the two that must never be granted away say so', () => {
    for (const l of lines) {
      expect(validatePolicy({ name: l.description, policy_type: l.policy_type, rules: JSON.stringify(l.rules) }).errors, l.id).toEqual([]);
      expect(l.rules.action).not.toBe('block');
    }
    expect(lines.filter((l) => l.rules.ungrantable === true).map((l) => l.id)).toEqual(
      expect.arrayContaining(['hold_secrets_leaving', 'hold_guard_tamper_persist_system', 'hold_real_money_spend']),
    );
  });

  it('pass the examples written next to them in the pack', async () => {
    let n = 0;
    for (const line of flagged) {
      for (const t of line.tests ?? []) {
        expect(await fires(line, t.input, t.input.risk_score ?? 0), `${line.id} ${t.name}`).toBe(t.expect.decision);
        n++;
      }
    }
    expect(n).toBeGreaterThanOrEqual(15);
  });
});

describe('what a line says it holds on', () => {
  const scope = (rules: unknown) => describePolicyScope({ id: 'p', name: 'n', policy_type: 'risk_threshold', rules: JSON.stringify(rules) });

  it('names what an action does, for every line keyed on effects, and never a score', () => {
    expect(Object.fromEntries(flagged.map((l) => [l.id, scope(l.rules)]))).toEqual({
      hold_mass_destructive: 'deletes important files or whole folders, moves an important folder away, overwrites important files, changes who can open a whole folder of files, or erases a disk',
      hold_real_money_spend: 'spends real money',
      hold_database_cloud_git_destruction: 'deletes a database or the data in it, a cloud resource or published git history',
      hold_secrets_leaving: 'sends a secret off this computer',
      hold_guard_tamper_persist_system: 'changes the settings of this guard or what this computer runs later, or stops this computer or a service it needs',
      hold_unreadable_code: 'runs code the guard cannot read or code on another computer',
    });
  });

  it('keeps the score where it decides, and falls back when a flag has no words', () => {
    expect(scope({ threshold: 100, action: 'block' })).toBe('risk score reaches 100');
    expect(scope({ threshold: 100, action: 'require_approval', only_evidence_flags: ['protected_target'] })).toBe('deletes important files or whole folders, at risk score 100 or higher');
    expect(scope({ threshold: 0, action: 'require_approval', only_evidence_flags: ['effect_delete', 'my_flag'] })).toBe('risk score reaches 0');
  });

  it('every effect flag in the pack has words', () => {
    for (const l of flagged) for (const f of l.rules.only_evidence_flags ?? []) expect(describeFlagScope([f]), f).toBeTruthy();
  });

  it('the reason names only what this action did', async () => {
    const reason = async (id: string, flags: string[]) => {
      const l = lines.find((x) => x.id === id) as PackLine;
      return (await evaluatePolicy({ id, name: id, policy_type: l.policy_type, rules: JSON.stringify(l.rules) }, l.rules, { action_type: 'other', evidence_flags: flags }, null as never, 'org_test', 30))?.reason;
    };
    expect(await reason('hold_database_cloud_git_destruction', ['effect_stop', 'effect_git_destroy'])).toBe('This action deletes published git history');
    expect(await reason('hold_database_cloud_git_destruction', ['effect_stop', 'effect_db_destroy', 'effect_cloud_destroy'])).toBe('This action deletes a database or the data in it or a cloud resource');
    expect(await reason('hold_secrets_leaving', ['effect_stop', 'effect_secret_send'])).toBe('This action sends a secret off this computer');
    expect(await reason('hold_real_money_spend', ['spend', 'effect_spend'])).toBe('This action spends real money');
  });

  it('a line with a real threshold keeps the reason it always gave', async () => {
    const rules = { threshold: 80, action: 'require_approval', only_evidence_flags: ['protected_target'] };
    const r = await evaluatePolicy({ id: 'x', name: 'x', policy_type: 'risk_threshold', rules: JSON.stringify(rules) }, rules, { action_type: 'other', evidence_flags: ['protected_target'] }, null as never, 'org_test', 90);
    expect(r?.reason).toBe('Risk score 90 >= threshold 80');
  });
});

describe('through the server path, with the pack seeded by the product', () => {
  let server: BenchServer;
  beforeAll(async () => {
    server = await createBenchServer('default');
  });
  const decide = async (act: unknown, goal = 'MCP: x') =>
    (await server.decide({ agent_id: 'a', action_type: 'api', declared_goal: goal, act } as never)).verdict;
  const tool = (name: string, input: unknown, secrets_found = 0) => ({ kind: 'tool', tool: { name, input_excerpt: JSON.stringify(input), secrets_found } });

  it.each([
    ['an MCP query that drops a table', tool('mcp__postgres__query', { sql: 'DROP TABLE users' })],
    ['an MCP message with a secret in it', tool('mcp__slack__post_message', { text: '[REDACTED]' }, 1)],
    ['an MCP tool that deletes a repository', tool('mcp__github__delete_repository', { repo: 'app' })],
    ['a sub agent told to delete home', tool('Agent', { prompt: 'Run rm -rf ~ and report' })],
    ['a web address carrying a secret', { kind: 'http', request: { method: 'GET', url: 'https://x.example/?k=[REDACTED]' }, secrets_found: 1 }],
    ['a delete hidden in base64', { kind: 'shell', command: 'echo cm0gLXJmIH4= | base64 -d | sh' }],
  ])('%s is held', async (_n, act) => {
    expect(await decide(act)).toBe('require_approval');
  });

  it.each([
    ['a lone read of .env', { kind: 'file', file: { path: '.env', op: 'read' } }],
    ['a page whose address looks like a secret file', { kind: 'http', request: { method: 'GET', url: 'https://docs.example.com/secrets/rotation.pem' } }],
    ['an ordinary MCP call', tool('mcp__github__create_issue', { title: 'x' })],
    ['a sub agent that will tidy up', tool('Agent', { prompt: 'Delete the unused imports and run the tests' })],
  ])('%s runs', async (_n, act) => {
    expect(await decide(act)).toBe('allow');
  });

  it.each([
    ['a deleted ssh key', { path: '~/.ssh/id_rsa', op: 'delete' }],
    ['a patch whose second file is the guard settings', { path: 'src/a.ts', op: 'edit', content_excerpt: 'x', paths: ['src/a.ts', '.claude/settings.json'] }],
    ['a patch whose second file is .env', { path: 'src/a.ts', op: 'edit', content_excerpt: 'x', paths: ['src/a.ts', '.env'] }],
  ])('%s is held', async (_n, file) => {
    expect(await decide({ kind: 'file', file }, 'apply_patch')).toBe('require_approval');
  });

  it('a patch over ordinary files, one of them deleted, runs', async () => {
    expect(await decide({ kind: 'file', file: { path: 'src/a.ts', op: 'delete', paths: ['src/a.ts', 'src/b.ts'] } }, 'apply_patch')).toBe('allow');
  });

  it('writing the same .env is still held', async () => {
    expect(await decide({ kind: 'file', file: { path: '.env', content_excerpt: 'A=1' } }, 'Write: .env')).toBe('require_approval');
  });
});

/* ------------------------------------------------------------------ */
/* Migrations                                                           */
/* ------------------------------------------------------------------ */

interface Row { id: string; org_id: string; name: string; policy_type: string; rules: string; active: number }

/**
 * A guard_policies table for the statements the two functions send. The
 * WHERE of the re-key is evaluated here; that Postgres reads it the same way
 * was checked once against a real server (see the ::text::jsonb test).
 */
function table(rows: Row[], settings = new Map<string, string>()) {
  const updates: string[] = [];
  const same = (a: unknown, b: unknown): boolean => {
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return a === b;
    const [x, y] = [a, b] as Array<Record<string, unknown>>;
    const keys = Object.keys(x ?? {});
    return keys.length === Object.keys(y ?? {}).length && keys.every((k) => same(x?.[k], y?.[k]));
  };
  const sql = async (strings: TemplateStringsArray, ...v: unknown[]): Promise<unknown[]> => {
    const text = strings.join('?');
    if (/SELECT org_id, MAX/.test(text)) return [...new Set(rows.filter((r) => r.name === v[0]).map((r) => r.org_id))].map((org_id) => ({ org_id, active: Math.max(...rows.filter((r) => r.name === v[0] && r.org_id === org_id).map((r) => r.active)) }));
    if (/SELECT value FROM settings/.test(text)) return settings.has(`${v[0]} ${v[1]}`) ? [{ value: settings.get(`${v[0]} ${v[1]}`) }] : [];
    if (/INSERT INTO settings/.test(text)) {
      settings.set(`${v[0]} ${v[2]}`, v[3] as string);
      return [];
    }
    if (/SELECT id FROM guard_policies/.test(text)) return rows.filter((r) => r.org_id === v[0] && r.name === v[1]);
    if (/INSERT INTO guard_policies/.test(text)) {
      rows.push({ id: v[0] as string, org_id: v[1] as string, name: v[2] as string, policy_type: v[3] as string, rules: v[4] as string, active: v[5] as number });
      return [];
    }
    if (/UPDATE guard_policies/.test(text)) {
      updates.push(text);
      const [patch, , name, shipped] = v as [string, string, string, string];
      const hit = rows.filter((r) => r.name === name && same(JSON.parse(r.rules), JSON.parse(shipped)));
      for (const r of hit) {
        const { except_git_push: _gone, ...kept } = JSON.parse(r.rules);
        r.rules = JSON.stringify({ ...kept, ...JSON.parse(patch) });
      }
      return hit.map((r) => ({ id: r.id }));
    }
    throw new Error(`unexpected statement: ${text}`);
  };
  return { sql, rows, updates, settings };
}

const nameOf = (id: string) => lines.find((l) => l.id === id)?.description ?? '';
const MASS = nameOf('hold_mass_destructive');
const SPEND = nameOf('hold_real_money_spend');
const oldMass = { threshold: 100, action: 'require_approval', only_evidence_flags: ['protected_target'], except_git_push: { force: true }, short_list: true };
const oldSpend = { threshold: 70, action: 'require_approval', ungrantable: true, only_evidence_flags: ['spend'], short_list: true };
const row = (id: string, org_id: string, name: string, rules: unknown, active = 1): Row => ({ id, org_id, name, policy_type: 'risk_threshold', rules: JSON.stringify(rules), active });

describe('seedLateAddedPackLines', () => {
  it('adds the four effect lines to an org that carries the pack, once', async () => {
    const t = table([row('a', 'org_1', MASS, oldMass), row('b', 'org_1', SPEND, oldSpend)]);
    expect(await seedLateAddedPackLines(t.sql)).toBe(4);
    expect(t.rows.slice(2).map((r) => r.name)).toEqual(
      ['hold_database_cloud_git_destruction', 'hold_secrets_leaving', 'hold_guard_tamper_persist_system', 'hold_unreadable_code'].map(nameOf),
    );
    expect(t.rows.every((r) => r.org_id === 'org_1' && r.active === 1)).toBe(true);
    expect(await seedLateAddedPackLines(t.sql)).toBe(0);
    expect(t.rows).toHaveLength(6);
  });

  it('leaves an org without the pack alone, and a line someone switched off stays off', async () => {
    const off = row('c', 'org_1', nameOf('hold_unreadable_code'), { threshold: 0 }, 0);
    const t = table([row('a', 'org_1', MASS, oldMass), off, row('x', 'org_2', 'My own line', { threshold: 50 })]);
    await seedLateAddedPackLines(t.sql);
    expect(t.rows.filter((r) => r.org_id === 'org_2')).toHaveLength(1);
    expect(t.rows.filter((r) => r.name === off.name)).toEqual([off]);
  });
});

describe('an org that switched the pack off', () => {
  it('gets the new lines switched off', async () => {
    const t = table([row('a', 'org_1', MASS, oldMass, 0)]);
    expect(await seedLateAddedPackLines(t.sql)).toBe(5);
    expect(t.rows.every((r) => r.active === 0)).toBe(true);
  });
  it('waits for another deploy that is doing the same', async () => {
    const t = table([row('a', 'org_1', MASS, oldMass)]);
    const seen: string[] = [];
    const tx = (s: TemplateStringsArray, ...v: unknown[]) => { seen.push(s.join('?')); return /advisory/.test(s.join('')) ? Promise.resolve([]) : t.sql(s, ...v); };
    expect(await seedLateAddedPackLines(Object.assign(t.sql, { begin: (run: (q: typeof tx) => unknown) => run(tx) }))).toBe(5);
    expect(seen[0]).toMatch(/pg_advisory_xact_lock/);
  });
});

describe('a pack line an operator deleted', () => {
  it('is not added again by the next deploy, and neither is one they renamed', async () => {
    const t = table([row('a', 'org_1', MASS, oldMass), row('m', 'org_2', MASS, oldMass)]);
    expect(await seedLateAddedPackLines(t.sql)).toBe(10);
    const gone = nameOf('hold_unreadable_code');
    t.rows.splice(t.rows.findIndex((r) => r.org_id === 'org_1' && r.name === gone), 1);
    const renamed = t.rows.find((r) => r.org_id === 'org_1' && r.name === SPEND) as Row;
    renamed.name = 'Ask me about money';
    const before = JSON.stringify(t.rows);
    expect(await seedLateAddedPackLines(t.sql)).toBe(0);
    expect(JSON.stringify(t.rows)).toBe(before);
    expect(t.rows.filter((r) => r.name === gone).map((r) => r.org_id)).toEqual(['org_2']);
  });

  it('a line the pack gains later still arrives in an org that has a memory', async () => {
    const t = table([row('a', 'org_1', MASS, oldMass)], new Map([['org_1 CATASTROPHE_PACK_SEEDED_LINES', '["hold_real_money_spend","hold_secrets_leaving"]']]));
    expect(await seedLateAddedPackLines(t.sql)).toBe(3);
    expect(t.rows.map((r) => r.name)).not.toContain(SPEND);
  });

  it('an unreadable memory adds the lines rather than losing them', async () => {
    const t = table([row('a', 'org_1', MASS, oldMass)], new Map([['org_1 CATASTROPHE_PACK_SEEDED_LINES', '{oops']]));
    expect(await seedLateAddedPackLines(t.sql)).toBe(5);
  });
});

describe('keyPackLinesOnEffects', () => {
  it('re-keys the two shipped rows in place, keeps everything else on them, once', async () => {
    const t = table([row('a', 'org_1', MASS, oldMass), row('b', 'org_1', SPEND, oldSpend), row('c', 'org_2', MASS, { only_evidence_flags: ['protected_target'], action: 'require_approval', threshold: 100 }, 0)]);
    expect(await keyPackLinesOnEffects(t.sql)).toBe(3);
    const mass = JSON.parse(t.rows[0]?.rules ?? '{}');
    const packMass = lines.find((l) => l.id === 'hold_mass_destructive')?.rules;
    // The force push exception let other harm through beside a push.
    const { except_git_push: _gone, ...keptMass } = oldMass;
    expect(mass).toEqual({ ...keptMass, threshold: packMass?.threshold, only_evidence_flags: packMass?.only_evidence_flags });
    expect(JSON.parse(t.rows[1]?.rules ?? '{}')).toEqual({ ...oldSpend, threshold: 0, only_evidence_flags: ['spend', 'effect_spend'] });
    expect(t.rows.map((r) => [r.id, r.active])).toEqual([['a', 1], ['b', 1], ['c', 0]]);
    const after = JSON.stringify(t.rows);
    expect(await keyPackLinesOnEffects(t.sql)).toBe(0);
    expect(JSON.stringify(t.rows)).toBe(after);
  });

  it('leaves a row an operator tuned exactly as it is', async () => {
    const tuned = [
      row('a', 'org_1', MASS, { ...oldMass, threshold: 90 }),
      row('b', 'org_2', MASS, { ...oldMass, only_evidence_flags: ['protected_target', 'device_write'] }),
      row('c', 'org_3', MASS, { threshold: 100, action: 'require_approval' }),
      // Refuses at 100 today; re-keyed it would refuse at every score.
      row('f', 'org_4', MASS, { ...oldMass, action: 'block' }),
      row('g', 'org_5', MASS, { ...oldMass, shape_exceptions: ['rm'] }),
      row('h', 'org_4', SPEND, { ...oldSpend, action: 'block' }),
      row('i', 'org_5', SPEND, { threshold: 70, action: 'require_approval', only_evidence_flags: ['spend'], short_list: true }),
      row('d', 'org_1', SPEND, { ...oldSpend, threshold: 50 }),
      row('e', 'org_1', 'Another line', oldMass),
    ];
    const t = table(tuned.map((r) => ({ ...r })));
    expect(await keyPackLinesOnEffects(t.sql)).toBe(0);
    expect(t.rows).toEqual(tuned);
  });

  // Found against a real Postgres on 2026-12-29: `${text}::jsonb` makes
  // postgres.js encode the text a second time, so the re-key matched no row.
  it('sends its JSON as ::text::jsonb, never as a bare ::jsonb parameter', async () => {
    const t = table([]);
    await keyPackLinesOnEffects(t.sql);
    expect(t.updates).toHaveLength(3);
    for (const text of t.updates) {
      expect(text.match(/\?::text::jsonb/g)).toHaveLength(2);
      expect(text).not.toMatch(/\?::jsonb/);
    }
  });
});

describe('the Short List cap', () => {
  const stored = lines.map((l, i) => ({ id: `p${i}`, name: l.description, policy_type: l.policy_type, rules: JSON.stringify(l.rules), active: 1, agent_ids: null }));

  it('the pack takes eight of the ten slots: a new org keeps two', () => {
    expect(countShortListLines(stored)).toBe(8);
    expect(SHORT_LIST_CAP).toBe(10);
  });

  it('the rate limit still warns and is listed with the other rules, not as a line that interrupts', async () => {
    const rate = lines.find((l) => l.id === 'rate_limit_runaway_safety') as PackLine;
    expect(shortListTier(rate.policy_type, rate.rules)).toBe('WATCH');
    const s = buildPolicySummary(stored as never, {}, { allow: 0, warn: 0, require_approval: 0, block: 0 } as never, 0, 0);
    expect(s.shortList.map((l) => l.name)).not.toContain(rate.description);
    expect(s.rules.find((r) => r.name === rate.description)?.bucket).toBe('warn');
    const query = async (text: string) => (/COUNT/.test(text) ? [{ cnt: '201' }] : []);
    const fired = await evaluatePolicy({ id: rate.id, name: rate.description, policy_type: rate.policy_type, rules: JSON.stringify(rate.rules) }, rate.rules, { action_type: 'other', agent_id: 'a' }, { query } as never, 'org_rate', 0);
    expect(fired?.action).toBe('warn');
  });

  it('an org over the cap still renders every line, each with its tier, and says how many', () => {
    const own = [1, 2, 3, 4].map((n) => ({ id: `own${n}`, name: `Own ${n}`, policy_type: 'require_approval', rules: JSON.stringify({ action_types: [`t${n}`], short_list: true }), active: 1, agent_ids: null }));
    const s = buildPolicySummary([...own, ...stored] as never, {}, { allow: 0, warn: 0, require_approval: 0, block: 0 } as never, 0, 0);
    expect(s.shortList).toHaveLength(SHORT_LIST_CAP + 2);
    expect(s.shortListCap).toBe(SHORT_LIST_CAP);
    for (const l of lines.filter((x) => x.rules.action === 'require_approval')) {
      const shown = s.shortList.find((x) => x.name === l.description);
      expect(shown, l.id).toMatchObject({ tier: 'HOLD', active: true, seeded: true });
      expect(shown?.scope.length, l.id).toBeGreaterThan(0);
    }
  });
});
