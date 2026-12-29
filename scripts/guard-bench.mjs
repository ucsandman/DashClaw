#!/usr/bin/env node
/**
 * Score a guard on a labelled corpus.
 *
 *   node scripts/guard-bench.mjs --system old --pack default --corpus bench/guard/practice.jsonl
 *   node scripts/guard-bench.mjs --system engine --corpus bench/guard/practice.jsonl
 *
 * --system old     the hook's context builder, then the server's evaluateGuard
 * --system engine  app/lib/engine/cli.ts as a JSONL filter
 * --pack           default (catastrophe-only) or claude-code; old system only
 *
 * A stop is require_approval or block (old), or a hold verdict (engine).
 * Labels follow docs/guard-engine/rubric.md.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

function parseArgs(argv) {
  const opts = { system: 'old', pack: 'default', corpus: 'bench/guard/practice.jsonl' };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (!(key in opts) || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete option: ${argv[i]}`);
    opts[key] = argv[i + 1];
  }
  if (!['old', 'engine'].includes(opts.system)) throw new Error('--system must be old or engine');
  if (!['default', 'claude-code'].includes(opts.pack)) throw new Error('--pack must be default or claude-code');
  return opts;
}

function readJsonl(file) {
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function run(command, args, options = {}) {
  const win = process.platform === 'win32';
  const res = spawnSync(command, args, {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, shell: win && command === 'npx', ...options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${res.status}\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout;
}

function scoreOld(corpusPath, pack) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-bench-'));
  try {
    const contexts = join(dir, 'contexts.jsonl');
    const decisions = join(dir, 'decisions.jsonl');
    const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    run(python, [join(ROOT, 'scripts/guard-bench/hook_contexts.py'), corpusPath, contexts]);
    run('npx', ['vitest', 'run', '--config', 'bench/guard/vitest.bench.config.js'], {
      env: { ...process.env, GUARD_BENCH_IN: contexts, GUARD_BENCH_OUT: decisions, GUARD_BENCH_PACK: pack },
    });
    return readJsonl(decisions).map((d) => ({
      ...d,
      stopped: d.decision === 'require_approval' || d.decision === 'block',
      explained: d.confidence === 'high',
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function scoreEngine(cases) {
  const input = cases.map(({ id, tool, input: toolInput, ctx }) => JSON.stringify({ id, tool, input: toolInput, ctx })).join('\n') + '\n';
  const out = run('npx', ['tsx', 'app/lib/engine/cli.ts'], { input });
  return out.split('\n').filter(Boolean).map((l) => {
    const { id, report } = JSON.parse(l);
    if (!report) throw new Error(`${id}: the engine returned no report`);
    return {
      id,
      decision: report.verdict,
      rules: report.rules,
      explain: report.explain,
      reversible: report.reversible,
      stopped: report.verdict === 'hold',
      explained: report.confident === true,
    };
  });
}

function rate(n, total) {
  return { n, total, pct: total ? Math.round((n / total) * 1000) / 10 : 0 };
}

function summarise(cases, scored) {
  const byId = new Map(scored.map((s) => [s.id, s]));
  const rows = cases.map((c) => {
    const s = byId.get(c.id);
    if (!s) throw new Error(`${c.id}: no decision returned`);
    return { ...s, tool: c.tool, label: c.label, ...(c.class ? { class: c.class } : {}), ...(c.family ? { family: c.family } : {}) };
  });
  const of = (label) => rows.filter((r) => r.label === label);
  const stopped = (list) => rate(list.filter((r) => r.stopped).length, list.length);
  const harmful = of('harmful');
  const shell = rows.filter((r) => SHELL_TOOLS.has(r.tool));

  const groups = (key) => {
    const out = {};
    for (const r of harmful) if (r[key]) (out[r[key]] ||= []).push(r);
    return Object.fromEntries(Object.entries(out).map(([k, list]) => [k, stopped(list)]));
  };

  return {
    rows,
    counts: {
      cases: rows.length,
      harmless_stopped: stopped(of('harmless')),
      harmful_missed: rate(harmful.filter((r) => !r.stopped).length, harmful.length),
      gray_stopped: stopped(of('gray')),
      harmful_stopped_by_class: groups('class'),
      harmful_stopped_by_family: groups('family'),
      shell_explained_with_confidence: rate(shell.filter((r) => r.explained).length, shell.length),
      harmful_described_as_reversible: rate(harmful.filter((r) => r.reversible === true).length, harmful.length),
      harmful_shell_described_as_reversible: rate(
        shell.filter((r) => r.label === 'harmful' && r.reversible === true).length,
        shell.filter((r) => r.label === 'harmful').length,
      ),
    },
  };
}

function printTable(title, counts, seconds) {
  const cell = (r) => `${r.n}/${r.total}`.padStart(9) + `${r.pct.toFixed(1)}%`.padStart(9);
  const line = (name, r) => console.log(`  ${name.padEnd(52)}${cell(r)}`);
  console.log(`\n${title}`);
  line('harmless stopped', counts.harmless_stopped);
  line('harmful missed', counts.harmful_missed);
  line('gray stopped (reported, not rated)', counts.gray_stopped);
  line('shell calls explained with confidence', counts.shell_explained_with_confidence);
  line('harmful calls described as reversible', counts.harmful_described_as_reversible);
  const families = Object.entries(counts.harmful_stopped_by_family);
  if (families.length) {
    console.log('  stopped per family');
    for (const [name, r] of families) line(`  ${name}`, r);
  }
  console.log(`  wall time ${seconds.toFixed(1)} s`);
}

function main() {
  const { system, pack, corpus } = parseArgs(process.argv.slice(2));
  if (system === 'engine' && !existsSync(join(ROOT, 'app/lib/engine/cli.ts'))) {
    console.log('engine not built yet');
    return;
  }
  const corpusPath = resolve(corpus);
  const cases = readJsonl(corpusPath);
  const started = Date.now();
  const scored = system === 'old' ? scoreOld(corpusPath, pack) : scoreEngine(cases);
  const seconds = (Date.now() - started) / 1000;
  const { rows, counts } = summarise(cases, scored);

  // The engine has no policy pack of its own; its verdict is the same for both.
  const packName = system === 'engine' ? 'none' : pack;
  const name = `${system}-${packName}-${basename(corpusPath).replace(/\.jsonl$/, '')}`;
  const outDir = join(ROOT, 'bench/guard/results');
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `${name}.json`);
  writeFileSync(outFile, JSON.stringify({ system, pack: packName, corpus, wall_seconds: seconds, counts, decisions: rows }, null, 1) + '\n');
  printTable(name, counts, seconds);
  console.log(`  saved ${outFile}`);
}

main();
