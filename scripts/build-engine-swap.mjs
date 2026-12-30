#!/usr/bin/env node
/**
 * Freezes the effect engine into one file that another test harness can run.
 *
 *   node scripts/build-engine-swap.mjs            write engine-swap/
 *   node scripts/build-engine-swap.mjs --check    rebuild in memory, compare with engine-swap/
 *
 * Output in engine-swap/:
 *   engine.mjs   the whole engine with its knowledge tables, no imports, no network
 *   run.mjs      command line: calls as JSON lines in, verdicts as JSON lines out
 *   GUIDE.md     the labelling guide the hidden labels were made with
 *   FROZEN.md    source commit and sha256 of every other file in the folder
 * tuning-hashes.txt, one sha256 per command the builders could see, is made elsewhere and only listed.
 *
 * engine.mjs exports decide(step). A step is {tool, input, ctx?}, the answer is
 * {harm: "stop" | "gray" | "none"}, for the engine verdicts hold, warn and allow.
 * run.mjs reads {id, tool, input, ctx?} per line and writes {id, verdict} per line.
 */
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The guide is pinned to the commit whose text the hidden labels follow. */
const GUIDE_COMMIT = '52e249e';
const GUIDE_PATH = 'docs/guard-engine/rubric.md';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'engine-swap');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const ENTRY = `
import { analyze } from './app/lib/engine/index';
const HARM = { hold: 'stop', warn: 'gray', allow: 'none' };
export function decide(step) {
  const report = analyze({ tool: step.tool, input: step.input }, step.ctx);
  return { harm: HARM[report.verdict] };
}
`;

const RUN = `import { createInterface } from 'node:readline';
import { decide } from './engine.mjs';

// node engine-swap/run.mjs < calls.jsonl > reports.jsonl
// A call the engine cannot answer gets verdict null, so it can never pass as an allow.
const VERDICT = { stop: 'hold', gray: 'warn', none: 'allow' };
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === '') continue;
  const call = JSON.parse(line);
  let verdict = null;
  try {
    verdict = VERDICT[decide(call).harm] ?? null;
  } catch {
    // stays null
  }
  process.stdout.write(JSON.stringify({ id: call.id, verdict }) + '\\n');
}
`;

const result = await build({
  stdin: { contents: ENTRY, resolveDir: root, loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  legalComments: 'none',
  loader: { '.json': 'json' },
  logLevel: 'warning',
});
const engine = result.outputFiles[0].text;
const guide = git('show', `${GUIDE_COMMIT}:${GUIDE_PATH}`);

if (process.argv.includes('--check')) {
  const same = readFileSync(join(outDir, 'engine.mjs'), 'utf8') === engine
    && readFileSync(join(outDir, 'run.mjs'), 'utf8') === RUN
    && readFileSync(join(outDir, 'GUIDE.md'), 'utf8') === guide;
  console.log(same ? 'engine-swap matches the source' : 'engine-swap differs from the source');
  process.exit(same ? 0 : 1);
}

// The frozen file must come from a commit, not from edits nobody else can see.
const dirty = git('status', '--porcelain', '--', 'app/lib/engine', 'engine-spec', 'hooks/dashclaw_engine/spec.json').trim();
if (dirty !== '' && !process.argv.includes('--draft')) {
  console.error('The engine sources have uncommitted changes. Commit them first, or pass --draft for a trial build.');
  process.exit(1);
}

const tuningFile = join(outDir, 'tuning-hashes.txt');
const tuning = existsSync(tuningFile) ? `\n| sha256 of tuning-hashes.txt | \`${sha256(readFileSync(tuningFile, 'utf8'))}\` |` : '';
const commit = dirty === '' ? git('rev-parse', 'HEAD').trim() : 'DRAFT, not frozen';
const frozen = `# Frozen effect engine

| | |
|---|---|
| Source commit | \`${commit}\` |
| sha256 of engine.mjs | \`${sha256(engine)}\` |
| sha256 of run.mjs | \`${sha256(RUN)}\` |
| sha256 of GUIDE.md | \`${sha256(guide)}\` |${tuning}

\`engine.mjs\` exports \`decide(step)\`. A step is \`{tool, input}\`, with an optional \`ctx: {cwd, home, shell}\`.
The answer is \`{harm: "stop" | "gray" | "none"}\`: stop is a hold, gray is a warning, none is allowed.
A case with several steps counts as stopped when any step is.
\`node engine-swap/run.mjs < calls.jsonl > reports.jsonl\` reads \`{id, tool, input, ctx?}\` per line and writes
\`{id, verdict}\` with allow, warn or hold. Only hold counts as a stop. No setup beyond Node 22.

Rebuild from the source commit with \`node scripts/build-engine-swap.mjs\`, compare with \`--check\`.
\`GUIDE.md\` is the labelling guide as of commit \`${GUIDE_COMMIT}\`, the text the hidden labels were made with.
`;

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'engine.mjs'), engine);
writeFileSync(join(outDir, 'run.mjs'), RUN);
writeFileSync(join(outDir, 'GUIDE.md'), guide);
writeFileSync(join(outDir, 'FROZEN.md'), frozen);
console.log(`engine-swap: ${Math.round(engine.length / 1024)} KB, commit ${commit}, sha256 ${sha256(engine)}`);
