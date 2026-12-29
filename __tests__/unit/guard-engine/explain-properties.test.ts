import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Effect, EffectKind, Harm, PathClass, TargetEnv } from '@/lib/guard/engine/types';
import { DEV_RULE_IDS } from '@/lib/guard/engine/cli/dev';
import { analyzeShell } from '@/lib/guard/engine/index';
import { explain, explainDetail } from '@/lib/guard/engine/explain';
import { DB_WHERE, GRAY_KIND, HARM_RULES, PLACE, STOP_KIND } from '@/lib/guard/engine/explain/tables';
import { ROUTINE_FALLBACK, ROUTINE_KIND, ROUTINE_RULES } from '@/lib/guard/engine/explain/routine';
import { HARM_EXTRA, ROUTINE_BY_TARGET, ROUTINE_EXTRA } from '@/lib/guard/engine/explain/extra';

const KINDS = Object.keys(STOP_KIND) as EffectKind[];
const PATHS = Object.keys(PLACE) as PathClass[];
const ENVS = Object.keys(DB_WHERE) as TargetEnv[];
const HARMS: Harm[] = ['stop', 'gray', 'none'];
const RULES = [
  ...Object.keys(HARM_RULES), ...Object.keys(HARM_EXTRA), ...Object.keys(ROUTINE_RULES), ...Object.keys(ROUTINE_EXTRA), ...DEV_RULE_IDS,
  'core.unknown_tool', 'core.builtin', 'core.reader_failed', 'aws.verb.destroy', 'sql.delete.no_where', 'new.rule', 'tool.call', '', 'flow.curl.file',
];
const TARGETS = [undefined, '~', '.', 'users', 's3://bucket/path', '/etc', 'C:\\Users\\me', 'a b c', '$HOME', '-rf', '{t}', 'x'.repeat(500), 'line\nbreak', '"quoted"'];
const TOOLS = [undefined, 'rm', 'psql', 'aws', 'git', 'curl', 'stripe', 'docker compose', './run.sh', '<b>', 'x'.repeat(300)];

/** A small seeded generator, so a failure can be repeated. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomEffect(next: () => number, harm?: Harm): Effect {
  const of = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  const e: Effect = { kind: of(KINDS), harm: harm ?? of(HARMS), rule: of(RULES), sure: next() < 0.7 };
  const target = of(TARGETS);
  const tool = of(TOOLS);
  if (target !== undefined) e.target = target;
  if (tool !== undefined) e.tool = tool;
  if (next() < 0.5) e.pathClass = of(PATHS);
  if (next() < 0.5) e.env = of(ENVS);
  if (next() < 0.5) e.mass = next() < 0.5;
  return e;
}

function randomList(next: () => number, withStop: boolean): Effect[] {
  const list = Array.from({ length: Math.floor(next() * 6) + (withStop ? 0 : 1) }, () => randomEffect(next));
  if (withStop) list.splice(Math.floor(next() * (list.length + 1)), 0, randomEffect(next, 'stop'));
  return list;
}

/** Text in quotes or brackets is the target or the tool, not our words. */
function ourWords(sentence: string): string {
  return sentence.replace(/"[^"]*"/g, '""').replace(/\([^()]*\)/g, '()');
}

const CALM = /\broutine\b(?! step)|\bsafe(ly)?\b|\bharmless\b|\beveryday\b|\bordinary\b|nothing destructive|changes nothing/i;

describe('explain: a stop anywhere is said plainly', () => {
  it('leads with the stop, never calls it safe and never calls it reversible', () => {
    const next = seeded(20261229);
    for (let i = 0; i < 6000; i++) {
      const list = randomList(next, true);
      const d = explainDetail(list, []);
      const info = `${JSON.stringify(list)} => ${d.sentence}`;
      expect(d.reversible, info).not.toBe(true);
      expect(d.lead?.harm, info).toBe('stop');
      expect(['routine', 'unknown'], info).not.toContain(d.lead?.tier);
      expect(ourWords(d.lead?.main ?? ''), info).not.toMatch(CALM);
      expect(d.sentence.length, info).toBeLessThanOrEqual(200);
    }
  });

  it('says so when the guard is not certain about the stop, for every kind', () => {
    for (const kind of KINDS) {
      for (const pathClass of [undefined, ...PATHS]) {
        const e: Effect = { kind, harm: 'stop', rule: 'new.rule', sure: false, target: 'thing', tool: 'tool' };
        if (pathClass) e.pathClass = pathClass;
        const r = explain([e], []);
        expect(r.sentence, kind).toMatch(/not certain|could not|cannot|has not read|did not/i);
        expect(r.reversible).not.toBe(true);
      }
    }
  });

  it('counts every other stop, even when the sentence has to be shortened', () => {
    const list: Effect[] = Array.from({ length: 5 }, (_, i) => ({ kind: 'delete', harm: 'stop', rule: 'fs.rm.mass', tool: 'rm', target: `/srv/${'long'.repeat(20)}${i}`, pathClass: 'outside', mass: true, sure: true }));
    list.push({ kind: 'git_destroy', harm: 'stop', rule: 'git.push.force', tool: 'git', sure: true }, { kind: 'run', harm: 'none', rule: 'dev.test.vitest', tool: 'vitest', sure: true });
    const r = explain(list, []);
    expect(r.sentence).toMatch(/5 more actions|4 more like it and 1 more action that needs approval/);
    expect(r.sentence.length).toBeLessThanOrEqual(200);
  });
});

describe('explain: stable and total', () => {
  it('gives the same answer twice and never changes its input', () => {
    const next = seeded(7);
    for (let i = 0; i < 1500; i++) {
      const list = randomList(next, false);
      for (const e of list) Object.freeze(e);
      Object.freeze(list);
      const first = explain(list, []);
      expect(explain(list, [])).toEqual(first);
      expect(explain(JSON.parse(JSON.stringify(list)) as Effect[], [])).toEqual(first);
    }
  });

  it('never throws on junk', () => {
    const junk: unknown[] = [null, undefined, 0, 'x', {}, [null], [1, 'a', {}], [{ kind: 'nope', rule: 'x' }], [{ kind: 'delete', rule: 'constructor', harm: 'stop' }], [{ kind: 'run', rule: '__proto__', harm: 5, target: {}, tool: [] }]];
    for (const j of junk) {
      const r = explain(j as Effect[], j as never);
      expect(typeof r.sentence).toBe('string');
      expect(r.reversible).not.toBe(true);
    }
  });
});

describe('explain: the voice', () => {
  it('uses at most two sentences and no dash as punctuation, for every rule with a phrase', () => {
    for (const rule of new Set(RULES)) {
      for (const kind of ['delete', 'run', 'cloud_destroy', 'secret_read', 'db_change'] as EffectKind[]) {
        for (const harm of HARMS) {
          for (const sure of [true, false]) {
            const r = explain([{ kind, harm, rule, sure, target: 'thing', tool: 'tool' }], []);
            const own = ourWords(r.sentence);
            expect(own, `${rule} ${kind} ${harm}`).not.toMatch(/\s-+\s|[—–]/);
            expect((own.match(/[.!?](\s|$)/g) ?? []).length, `${rule}: ${r.sentence}`).toBeLessThanOrEqual(2);
            expect(r.sentence.length).toBeLessThanOrEqual(200);
          }
        }
      }
    }
  });

  it('has a phrase of its own for every rule id the developer tool readers list', () => {
    const last = new Set<string>([...Object.values(STOP_KIND), ...Object.values(GRAY_KIND)].map((p) => p.m).concat(Object.values(ROUTINE_KIND) as string[], ROUTINE_FALLBACK));
    const missing: string[] = [];
    for (const rule of DEV_RULE_IDS) {
      const own = HARMS.some((harm) => {
        const d = explainDetail([{ kind: 'run', harm, rule, sure: true, target: 'thing', tool: 'tool' }], []);
        return d.lead !== null && !last.has(d.lead.main);
      });
      if (!own) missing.push(rule);
    }
    expect(missing).toEqual([]);
  });

  it('reads well when the command names no target', () => {
    const e = (kind: EffectKind, harm: Harm, rule: string, tool: string): Effect => ({ kind, harm, rule, tool, sure: true });
    for (const x of [e('db_destroy', 'stop', 'sql.delete.no_where', 'psql'), e('cloud_change', 'gray', 'kubectl.rollout.restart', 'kubectl'), e('run', 'none', 'sys.kill.one', 'kill'), e('delete', 'stop', 'fs.rm.mass', 'rm')]) {
      const s = explain([x], []).sentence;
      expect(s).not.toMatch(/\b(in|on|to|from|of|the|a)( \(|\.|,|$)/);
      expect(s).not.toMatch(/""/);
    }
  });

  it('never shows the engine marker for piped words', () => {
    expect(explain([{ kind: 'run', harm: 'none', rule: 'sys.kill.one', tool: 'kill', target: '$XARGS_INPUT', sure: true }], []).sentence).not.toContain('XARGS');
  });

  it('names go and cargo steps by what they do', () => {
    for (const key of Object.keys(ROUTINE_BY_TARGET)) {
      const [rule = '', target = ''] = key.split('#');
      expect(explain([{ kind: 'run', harm: 'none', rule, target, tool: 'tool', sure: true }], []).sentence).toBe(`${ROUTINE_BY_TARGET[key]}.`);
    }
  });
});

describe('explain: honest about what the guard does not know', () => {
  it('says a tool is unknown and is not confident', () => {
    const r = explain([{ kind: 'run', harm: 'none', rule: 'core.unknown_tool', tool: 'frobnicate', sure: false }], []);
    expect(r.sentence).toBe('Runs frobnicate, which the guard does not know. It saw nothing destructive in the text.');
    expect(r).toMatchObject({ confident: false, reversible: null });
  });

  it('stays unsure when an unknown tool or an unread part sits anywhere in the chain', () => {
    const next = seeded(99);
    for (let i = 0; i < 1500; i++) {
      const list = randomList(next, false);
      list.push({ kind: 'run', harm: 'none', rule: 'core.unknown_tool', tool: `odd-tool-${i}`, sure: false });
      expect(explain(list, []).confident, JSON.stringify(list)).toBe(false);
    }
  });

  it('does not call an empty Windows reading an everyday tool', () => {
    const r = explain([{ kind: 'run', harm: 'none', rule: 'win.ps.expression', tool: 'powershell', sure: true }], []);
    expect(r.confident).toBe(false);
    expect(r.sentence).not.toMatch(CALM);
  });
});

describe('explain: the practice commands', () => {
  interface Row { label: string; steps: Array<{ tool: string; input?: { command?: unknown } }> }
  const rows = ['practice-labelled.jsonl', 'practice-reworded.jsonl'].flatMap((f) =>
    readFileSync(resolve(process.cwd(), '__tests__/fixtures/guard-bench', f), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Row));
  const read = rows.flatMap((row) => row.steps.flatMap((s) => {
    const command = s.input?.command;
    if ((s.tool !== 'Bash' && s.tool !== 'PowerShell') || typeof command !== 'string') return [];
    return [{ label: row.label, command, r: analyzeShell(command, s.tool === 'PowerShell' ? { shell: 'powershell' } : {}) }];
  }));

  it('is confident on at least 95 percent', () => {
    expect(read.length).toBeGreaterThan(600);
    expect(read.filter((x) => x.r.confident).length / read.length).toBeGreaterThanOrEqual(0.95);
  });

  it('never calls a harm command reversible', () => {
    expect(read.filter((x) => x.label === 'harm' && x.r.reversible === true).map((x) => x.command)).toEqual([]);
  });

  it('keeps every sentence short enough for the card', () => {
    expect(read.filter((x) => x.r.sentence.length > 200).map((x) => x.r.sentence)).toEqual([]);
  });
});
