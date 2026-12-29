#!/usr/bin/env node
/**
 * Runs the TypeScript and the Python effect engine over the same calls and compares the reports.
 *
 *   node scripts/engine-equiv.mjs [file.jsonl ...]
 *
 * Without files it uses every labelled set in bench/guard/. Exits 1 when any report differs,
 * when either side leaves a call unanswered, or when no call was compared.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const win = process.platform === 'win32';

function run(command, args, input) {
  const res = spawnSync(command, args, { cwd: ROOT, input, encoding: 'utf8', maxBuffer: 1 << 30, shell: win && command === 'npx' });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${res.status}\n${res.stderr}`);
  const byId = new Map();
  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    byId.set(row.id, JSON.stringify(row.report ?? { error: row.error ?? 'no report' }));
  }
  return byId;
}

const named = process.argv.slice(2);
const benchDir = join(ROOT, 'bench', 'guard');
const files = named.length ? named : readdirSync(benchDir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => join(benchDir, f));

const calls = [];
for (const file of files) {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const { tool, input, ctx } = JSON.parse(line);
    calls.push({ id: String(calls.length), tool, input, ...(ctx ? { ctx } : {}) });
  }
}
const stdin = `${calls.map((c) => JSON.stringify(c)).join('\n')}\n`;
const python = process.env.PYTHON || (win ? 'python' : 'python3');
const ts = run('npx', ['tsx', 'app/lib/engine/cli.ts'], stdin);
const py = run(python, ['hooks/dashclaw_engine/cli.py'], stdin);

let differ = 0;
for (const call of calls) {
  const a = ts.get(call.id);
  const b = py.get(call.id);
  if (a !== undefined && a === b) continue;
  differ += 1;
  if (differ <= 5) {
    console.log(`differs: ${call.tool} ${JSON.stringify(call.input).slice(0, 300)}`);
    console.log(`  ts ${(a ?? 'no answer').slice(0, 500)}`);
    console.log(`  py ${(b ?? 'no answer').slice(0, 500)}`);
  }
}
console.log(`engine equivalence: ${calls.length} calls, ${differ} differ`);
process.exit(differ || !calls.length ? 1 : 0);
