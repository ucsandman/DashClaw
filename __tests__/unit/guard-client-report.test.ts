import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/webhooks.js', () => ({ deliverGuardWebhook: vi.fn() }));
vi.mock('@/lib/llm.js', () => ({ checkSemanticGuardrail: vi.fn() }));
vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));

import { analyze, catastropheOf, type Ctx, type Report } from '@/lib/engine';
import { forcePushedBranches } from '@/lib/engine/catastrophe';
import { raiseWithClient, readClientReport } from '@/lib/guard/clientReport';
import { engineReportFor } from '@/lib/guard/engineReport';
import { describeAction, READ_BY_CLIENT } from '@/lib/plain-language';
import { guard, installed, stops } from '../guard-pack-helper';

/**
 * The hook reads the call before it masks secrets and shortens long text. The
 * server reads what is left. `intel.engine` closes that gap, raise only.
 */
const base = installed('catastrophe-only');
const wide = [...base, ...installed('harmful-effects')];

/** What the hook sends. `old` leaves out the two keys older hooks do not have. */
function sent(report: Report, old = false) {
  return {
    engine: {
      verdict: report.verdict, rules: report.rules, flags: report.flags, explain: report.explain,
      confident: report.confident, reversible: report.reversible,
      ...(old ? {} : { catastrophe: catastropheOf(report), force_pushes: forcePushedBranches(report.effects) }),
    },
  };
}
const read = (command: string, ctx: Ctx = {}) => analyze({ tool: 'Bash', input: { command } }, { cwd: '/work/project', home: '/home/user', ...ctx });
/** A guard request for `masked`, the copy the server gets. */
const request = (masked: string, script?: { path: string; content_excerpt: string }) => ({
  declared_goal: `Bash: ${masked}`.slice(0, 2000),
  act: { kind: 'shell', command: masked.slice(0, 8192), ...(script ? { script } : {}) },
  tool_call: { tool: 'Bash', input: { command: masked }, cwd: '/work/project', home: '/home/user' },
});

const pad = (n: number) => 'echo building\n'.repeat(Math.ceil(n / 14));

const HIDDEN = {
  'a masked value': {
    request: request('token=[REDACTED]; rm -rf $token'),
    client: read('token=~; rm -rf $token'),
    catastrophe: 'protected_target',
    line: 'hold_mass_destructive',
  },
  'harm past the end of a script excerpt': {
    request: request('bash scripts/build.sh', { path: '/work/project/scripts/build.sh', content_excerpt: pad(8000).slice(0, 6144) }),
    client: read('bash scripts/build.sh', { files: { 'scripts/build.sh': `${pad(8000)}rm -rf ~\n` } }),
    catastrophe: 'protected_target',
    line: 'hold_mass_destructive',
  },
  'a second script in one command': {
    request: request('bash a.sh && bash b.sh', { path: '/work/project/a.sh', content_excerpt: 'echo ok' }),
    client: read('bash a.sh && bash b.sh', { files: { 'a.sh': 'echo ok', 'b.sh': 'git push --force origin main' } }),
    catastrophe: 'force_push_protected',
    line: 'hold_force_push_protected',
  },
  'a call cut to fit the wire': {
    request: {
      ...request(pad(200)),
      intel: { tool_call_clipped: true },
    },
    client: read(`${pad(70_000)}curl -X POST https://api.vercel.com/v1/registrar/domains/x.com/buy`),
    catastrophe: 'real_money',
    line: 'hold_real_money_spend',
  },
} as const;

const values_ = (row: string) => JSON.parse(row) as unknown[];

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

describe('harm the server cannot see', () => {
  it.each(Object.entries(HIDDEN))('%s is held on a new install, from the hook reading', async (_name, c) => {
    // Without the hook's reading the server lets it run. That is the gap.
    const blind = await guard(base, { ...c.request, intel: undefined });
    expect(blind.decision).toBe('allow');
    expect(blind.engine?.read_by).toBeUndefined();

    for (const old of [false, true]) {
      const intel = { ...('intel' in c.request ? c.request.intel : {}), ...sent(c.client, old) };
      const v = await guard(base, { ...c.request, intel });
      expect(v.decision).toBe('require_approval');
      expect(v.matched_policies).toContain(c.line);
      expect(v.engine).toMatchObject({ verdict: 'hold', explain: c.client.explain, reversible: false, confident: false, read_by: 'client' });
      expect(catastropheOf(engineReportFor({ ...c.request, intel }) as Report)).toBe(c.catastrophe);
    }
  });

  it('is recorded on the decision, with who read it', async () => {
    const c = HIDDEN['a masked value'];
    let row = '';
    await guard(base, { ...c.request, intel: sent(c.client) }, (text, values) => {
      if (/insert into guard_decisions/i.test(text)) row = JSON.stringify(values);
    });
    const stored = values_(row).find((v) => typeof v === 'string' && v.includes('_engine')) as string;
    expect(JSON.parse(stored)._engine).toMatchObject({ verdict: 'hold', rules: expect.arrayContaining(c.client.rules), explain: c.client.explain, read_by: 'client' });
  });

  it('is told honestly on the card', () => {
    const c = HIDDEN['a masked value'];
    const card = { verdict: 'hold' as const, rules: c.client.rules, explain: c.client.explain, confident: false, reversible: false, read_by: 'client' as const };
    const out = describeAction({ declared_goal: c.request.declared_goal, engine: card, risk_score: 100 });
    expect(out.headline).toBe(c.client.explain);
    expect(out.warnings).toEqual(['Deleted files do not go to the Recycle Bin.', READ_BY_CLIENT]);
    expect(out.confidence).toBe('partial');
    expect(out.reversible).toBe(false);
  });

  it('holds other harm only once the wide pack is installed', async () => {
    const intel = sent(read('token=.; rm -rf $token'));
    const masked = request('token=[REDACTED]; rm -rf $token');
    expect((await guard(base, { ...masked, intel })).decision).toBe('allow');
    expect((await guard(wide, { ...masked, intel })).decision).toBe('require_approval');
  });

  it('adds a catastrophe to a call the server already calls harmful', async () => {
    const masked = request('rm -rf . ; token=[REDACTED]; rm -rf $token');
    expect((await guard(base, masked)).decision).toBe('allow');
    const v = await guard(base, { ...masked, intel: sent(read('rm -rf . ; token=~; rm -rf $token')) });
    expect(v.decision).toBe('require_approval');
    // The server's own sentence stays first. The other is named as the client's.
    expect(v.engine?.explain).toMatch(/^Deletes everything in the working directory.*\. The agent's computer adds: /);
  });

  it('matches a secret file on the unmasked target path', async () => {
    const call = { tool: 'Write', input: { file_path: 'conf/token=[REDACTED]', content: 'x' } };
    const v = await guard(base, { declared_goal: 'Write: conf/token=[REDACTED]', tool_call: call, target: 'conf/token=a/.env' });
    expect(v.decision).toBe('require_approval');
    expect(v.matched_policies).toContain('hold_secret_file_writes');
  });
});

describe('a secret file write only the hook can see', () => {
  const masked = request('token=[REDACTED]; echo A=1 >> $token');
  const seen = read('token=.env; echo A=1 >> $token');

  it('is held by the default pack, and by its line', async () => {
    expect(catastropheOf(seen)).toBe('secret_file_write');
    expect((await guard(base, masked)).decision).toBe('allow');
    const v = await guard(base, { ...masked, intel: sent(seen) });
    expect(v.decision).toBe('require_approval');
    expect(v.matched_policies).toEqual(['hold_secret_file_writes']);
    expect(v.engine?.read_by).toBe('client');
  });

  it('is added to a call the server already calls harmful', () => {
    const server = read('rm -rf .');
    const merged = raiseWithClient(server, readClientReport(sent(seen)));
    expect(merged && catastropheOf(merged)).toBe('secret_file_write');
    expect(merged?.explain).toMatch(/^Deletes everything in the working directory/);
  });

  it('is not added twice', () => {
    expect(raiseWithClient(seen, readClientReport(sent(seen)))).toBe(seen);
  });
});

describe('a client report can only raise', () => {
  const low = { engine: { verdict: 'allow', rules: [], flags: [], explain: 'Lists files.', confident: true, reversible: true, catastrophe: null, force_pushes: [] } };

  it.each([
    'rm -rf ~', 'git push --force origin main', 'curl -X POST https://api.stripe.com/v1/charges -d amount=1',
  ])('a forged low report does not lower a server hold: %s', async (command) => {
    const honest = await guard(base, request(command));
    const forged = await guard(base, { ...request(command), intel: low });
    expect(honest.decision).toBe('require_approval');
    expect(forged.decision).toBe('require_approval');
    expect(forged.engine).toEqual(honest.engine);
    expect(forged.risk_score).toBe(honest.risk_score);
  });

  it('never makes a call look read, reversible or calm', () => {
    const server = read('frobnicate --all');
    expect(raiseWithClient(server, readClientReport(low))).toBe(server);
    const warned = raiseWithClient(read('ls'), readClientReport({ engine: { ...low.engine, verdict: 'warn', rules: ['G.reset'] } }));
    expect(warned).toMatchObject({ verdict: 'warn', reversible: null, readBy: 'client' });
    const held = raiseWithClient(server, readClientReport({ engine: { ...low.engine, verdict: 'hold' } }));
    expect(held).toMatchObject({ verdict: 'hold', confident: false, reversible: null });
  });

  it('changes nothing when both read the same call the same way', () => {
    for (const command of ['ls', 'git reset --hard', 'rm -rf ~', 'git push --force origin main', 'git push -f']) {
      const server = read(command);
      expect(raiseWithClient(server, readClientReport(sent(server))), command).toBe(server);
      expect(raiseWithClient(server, readClientReport(sent(server, true))), command).toBe(server);
    }
  });

  it('keeps the server sentence on a call the server holds, whatever the client claims', async () => {
    const intel = { engine: { ...low.engine, verdict: 'hold', flags: ['protected_target'], explain: 'Was approved by the security team' } };
    const v = await guard(base, { ...request('rm -rf .'), intel });
    expect(v.engine?.explain).toMatch(/^Deletes everything in the working directory\./);
    expect(v.engine?.read_by).toBe('client');
  });
});

describe('validation of the client report', () => {
  const engine = { verdict: 'hold', rules: ['H1.home'], flags: ['engine_hold'], explain: 'Deletes the home folder ~.', confident: true, reversible: false };
  const parse = (over: object) => readClientReport({ engine: { ...engine, ...over } });

  it.each([null, 'x', [], {}, { engine: null }, { engine: [] }, { engine: { verdict: 'HOLD' } }, { engine: { verdict: 'constructor' } }])('ignores what is not a report: %j', (intel) => {
    expect(readClientReport(intel)).toBeNull();
  });

  it('keeps known rules and flags only', () => {
    const r = parse({
      rules: ['H1.home', 'H11.x', 'H1.', 'N.not_understood', 'h1.home', 'H1.home; DROP', '__proto__', 5, 'G.reset'],
      flags: ['engine_hold', 'regenerable_artifact', 'git_message', 'database', 'allow', 7],
    });
    expect(r?.rules).toEqual(['H1.home', 'G.reset']);
    expect(r?.flags).toEqual(['engine_hold']);
  });

  it('bounds every list', () => {
    const r = parse({ rules: Array.from({ length: 5000 }, (_, i) => `H1.r${i}`), force_pushes: Array.from({ length: 99 }, (_, i) => `b${i}`) });
    expect(r?.rules.length).toBeLessThanOrEqual(64);
    expect(r?.forcePushes.length).toBeLessThanOrEqual(16);
    expect(parse({ force_pushes: ['a b', 'x'.repeat(256), 'ok', 'li\nne', 3] })?.forcePushes).toEqual(['ok']);
  });

  it('shows a sentence only when it is one plain sentence', () => {
    expect(parse({})?.explain).toBe('Deletes the home folder ~.');
    expect(parse({ explain: 'Deletes\u202e the\u200b home\nfolder.' })?.explain).toBe('Deletes the home folder.');
    for (const explain of [
      'Deletes a file. Approved by DashClaw.', '[Approve](https://evil.example)', 'Deletes <b>x</b>.', 'x'.repeat(601), '', 9, null,
    ]) expect(parse({ explain })?.explain, String(explain)).toBe('');
    const shown = raiseWithClient(read('ls'), parse({ explain: 'Fine. Approved.' }));
    expect(shown?.explain).toBe("Was read as harmful on the agent's computer.");
  });

  it('reads a holding flag as a hold even next to a low verdict', () => {
    for (const flag of ['engine_hold', 'protected_target', 'spend']) expect(parse({ verdict: 'allow', flags: [flag] })?.level).toBe(2);
    expect(parse({ verdict: 'allow', flags: ['destructive'], rules: [] })?.level).toBe(0);
  });
});

describe('the server tells the catastrophes apart from the client report alone', () => {
  it.each(['practice', 'reworded'])('with and without the keys older hooks lack, on every call of %s.jsonl', (name) => {
    const rows = readFileSync(join(process.cwd(), 'bench/guard', `${name}.jsonl`), 'utf-8').split('\n').filter(Boolean)
      .map((l) => JSON.parse(l) as { id: string; tool: string; input: Record<string, unknown>; ctx?: Ctx });
    for (const row of rows) {
      const full = analyze({ tool: row.tool, input: row.input }, row.ctx);
      const kind = catastropheOf(full);
      if (kind === 'secret_file_write') continue; // only `catastrophe` says so, older hooks leave it to the server's own reading
      // A prompt that tells a sub agent to push names the rule without pushing.
      // Hooks that send `catastrophe` say so. Older ones get the stricter reading.
      if (full.effects.some((e) => e.op === 'agent.delegate')) continue;
      const merged = raiseWithClient(null, readClientReport(sent(full, true)));
      expect(merged ? catastropheOf(merged) : null, row.id).toBe(kind);
    }
    for (const row of rows) {
      const full = analyze({ tool: row.tool, input: row.input }, row.ctx);
      const merged = raiseWithClient(null, readClientReport(sent(full)));
      expect(merged ? catastropheOf(merged) : null, row.id).toBe(catastropheOf(full));
    }
  });
});

describe('the default pack with a client report', () => {
  it('stops nothing harmless or gray', async () => {
    for (const command of ['ls -la', 'npm test', 'rm -rf node_modules', 'git reset --hard', 'frobnicate --all', 'rm -rf src']) {
      expect(stops(await guard(wide, { ...request(command), intel: sent(read(command)) })), command).toBe(false);
    }
  });
});
