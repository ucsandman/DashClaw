/**
 * Every rule id a reader emits has a sentence of its own.
 *
 * The ids are not listed here. They are collected by running the readers over
 * the public practice sets and over every string in the guard engine tests, so
 * a new rule with a test case and no phrase fails this file. To fix a failure
 * add a phrase under app/lib/guard/engine/explain (names.ts holds one line per
 * id). GENERIC_ON_PURPOSE is for ids where nothing truer can be said.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Effect } from '@/lib/guard/engine/types';
import { analyzeFileWrite, analyzeShell } from '@/lib/guard/engine/index';
import { analyzeToolAct } from '@/lib/guard/engine/tool';
import { readCode } from '@/lib/guard/engine/code';
import { readMongo, readRedis, readSql } from '@/lib/guard/engine/sql';
import { explainDetail } from '@/lib/guard/engine/explain';

/** Ids that keep the general phrase of their effect kind, each with the reason. */
const GENERIC_ON_PURPOSE: Array<{ ids: RegExp; reason: string }> = [
  { ids: /^[a-z][\w-]*\.verb\.(destroy|read)$/, reason: 'The cloud reader knows the verb and not the thing it acts on. The sentence says it is going by the verb alone.' },
  { ids: /^aws\.somenewservice\./, reason: 'A made up AWS service in cloud-aws.test.ts that stands for services the reader has no table for.' },
];

const TESTS = resolve(process.cwd(), '__tests__');
const HERE = resolve(TESTS, 'unit/guard-engine');

/** The strings written in the other guard engine tests, most of which are commands. */
function testStrings(): string[] {
  const out = new Set<string>();
  for (const file of readdirSync(HERE)) {
    if (file.startsWith('explain-') || !file.endsWith('.ts')) continue;
    const source = readFileSync(resolve(HERE, file), 'utf8');
    for (const m of source.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
      const text = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');
      if (text.length > 1 && text.length < 2000) out.add(text);
    }
  }
  return [...out];
}

interface Step { tool: string; input?: Record<string, unknown> }
function practiceSteps(): Step[] {
  return ['practice-labelled.jsonl', 'practice-reworded.jsonl'].flatMap((file) =>
    readFileSync(resolve(TESTS, 'fixtures/guard-bench', file), 'utf8').split('\n').filter((l) => l.trim()).flatMap((l) => (JSON.parse(l) as { steps: Step[] }).steps));
}

const toolAct = (name: string, input: unknown, secrets = 0) => ({ kind: 'tool', tool: { name, input_excerpt: JSON.stringify(input), secrets_found: secrets } });
const TOOL_INPUTS = [{}, { id: 'x1' }, { branch: 'main' }, { path: '/etc/x', content: 'y' }, { url: 'https://x.example', all: true }, { sql: 'DROP TABLE users' }, { command: 'rm -rf ~' }];

/** One effect per rule, kind and harm, with and without a path class and a target. */
function collect(): Map<string, { effect: Effect; from: string }> {
  const seen = new Map<string, { effect: Effect; from: string }>();
  const add = (effects: Effect[] | null | undefined, from: string): void => {
    for (const effect of effects ?? []) {
      const key = [effect.rule, effect.kind, effect.harm, effect.pathClass ? 'path' : '', effect.target ? 'target' : ''].join('|');
      if (!seen.has(key)) seen.set(key, { effect, from });
    }
  };
  const inner = (command: string): Effect[] => analyzeShell(command).effects;
  for (const text of testStrings()) {
    add(analyzeShell(text).effects, text);
    add(analyzeShell(text, { shell: 'powershell' }).effects, text);
    add(analyzeShell(text, { shell: 'cmd' }).effects, text);
    if (/[(.]/.test(text)) for (const lang of ['python', 'node', 'ruby', 'perl', 'php'] as const) add(readCode(lang, text, inner), text);
    add(readSql(text, 'unknown', 'psql'), text);
    add(readSql(text, 'production', 'mysql'), text);
    add(readMongo(text, 'unknown'), text);
    add(readRedis(text.split(' '), 'unknown'), text);
    if (/^[A-Za-z_]\w*$/.test(text)) {
      for (const input of TOOL_INPUTS) for (const secrets of [0, 1]) add(analyzeToolAct(toolAct(text, input, secrets))?.effects, text);
    } else {
      add(analyzeFileWrite('src/a.sh', text).effects, text);
      if (/^[~./\\\w:-]+$/.test(text)) add(analyzeFileWrite(text, 'text').effects, text);
    }
  }
  for (const { tool, input = {} } of practiceSteps()) {
    const path = input.file_path ?? input.notebook_path;
    const content = input.content ?? input.new_string;
    if (typeof input.command === 'string') add(analyzeShell(input.command, tool === 'PowerShell' ? { shell: 'powershell' } : {}).effects, input.command);
    if (typeof path === 'string') add(analyzeFileWrite(path, typeof content === 'string' ? content : undefined).effects, path);
    add(analyzeToolAct(toolAct(tool, input))?.effects, tool);
  }
  return seen;
}

describe('explain: every rule id the readers emit', () => {
  const seen = [...collect().values()];
  const allowed = (rule: string): boolean => GENERIC_ON_PURPOSE.some((row) => row.ids.test(rule));
  const generic = seen.filter((x) => explainDetail([x.effect], []).lead?.generic === true);

  it('collects ids from every reader', () => {
    const rules = new Set(seen.map((x) => x.effect.rule));
    expect(rules.size).toBeGreaterThan(1500);
    for (const family of ['aws.', 'kubectl.', 'terraform.', 'sql.', 'orm.', 'redis.', 'mongo.', 'code.', 'git.', 'pkg.', 'docker.', 'sys.', 'fs.', 'wrap.', 'flow.', 'tool.', 'win.ps.', 'win.cmd.']) {
      expect([...rules].some((r) => r.startsWith(family)), family).toBe(true);
    }
  });

  it('has a phrase for each of them, or a reason not to', () => {
    const missing = generic.filter((x) => !allowed(x.effect.rule)).map((x) => `${x.effect.rule} (${x.effect.kind}, ${x.effect.harm}) from: ${x.from.slice(0, 80)}`);
    expect(missing, 'add a phrase in app/lib/guard/engine/explain/names.ts').toEqual([]);
  });

  it('keeps no reason that is no longer needed', () => {
    for (const row of GENERIC_ON_PURPOSE) {
      expect(row.reason.length).toBeGreaterThan(20);
      expect(generic.some((x) => row.ids.test(x.effect.rule)), String(row.ids)).toBe(true);
    }
  });

  it('writes a finished sentence for each of them', () => {
    for (const { effect, from } of seen) {
      const d = explainDetail([effect], []);
      const info = `${effect.rule} from ${from.slice(0, 80)}: ${d.sentence}`;
      expect(d.sentence.length, info).toBeLessThanOrEqual(200);
      expect(d.sentence, info).toMatch(/^[A-Z].*[.…]$/);
      expect(d.lead?.main, info).not.toMatch(/undefined|null|\{(?!t\}|T\}|tool\}|to\}|in\})|\s-+\s|[—–]/);
      if (effect.harm === 'stop') expect(d.reversible, info).not.toBe(true);
    }
  });

  it('marks a rule id nobody has written a phrase for', () => {
    for (const harm of ['stop', 'gray', 'none'] as const) {
      expect(explainDetail([{ kind: 'run', harm, rule: 'brand.new.rule', tool: 'x', sure: true }], []).lead?.generic).toBe(true);
    }
  });
});
