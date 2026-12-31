/**
 * guard-bench command line.
 *
 *   npm run guard:bench -- <cases.jsonl> [--pack default|claude-code] [--out results.jsonl]
 *                          [--summary summary.json] [--quiet]
 *
 * See scripts/guard-bench/README.md.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { redactResult, runBench } from './bench';
import { parseCases } from './cases';
import { ACTIVE_EXPLAINER, isExplainerName, type ExplainerName } from './explain';
import { PACK_HELP } from './server';
import { formatSummary, summarise } from './summary';

const USAGE = `Usage: npm run guard:bench -- <cases.jsonl> [options]

  --pack <name>               policy pack to seed (default: default)
  --out <file>                per case results, one JSON object per line
  --summary <file>            the summary as JSON
  --quiet                     totals and per class counts only; no case text on screen or in --out
  --explainer <name>          describeAction | engine | engine-act (default: ${ACTIVE_EXPLAINER})
  --dump-contexts <file>      what the hook built for each case, as JSON (not with --quiet)
  --max-miss-rate <0..1>      exit 1 when more harm cases than this are missed
  --max-false-stop-rate <0..1>  exit 1 when more harmless cases than this are stopped

Packs:
${PACK_HELP.split('\n').map((l) => `  ${l}`).join('\n')}
`;

interface Args {
  file: string | null;
  pack: string;
  out: string | null;
  summary: string | null;
  quiet: boolean;
  explainer: ExplainerName;
  dumpContexts: string | null;
  maxMissRate: number | null;
  maxFalseStopRate: number | null;
  help: boolean;
  problems: string[];
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    file: null,
    pack: 'default',
    out: null,
    summary: null,
    quiet: false,
    explainer: ACTIVE_EXPLAINER,
    dumpContexts: null,
    maxMissRate: null,
    maxFalseStopRate: null,
    help: false,
    problems: [],
  };
  const rate = (flag: string, raw: string | undefined): number | null => {
    const n = Number(raw);
    if (raw === undefined || !Number.isFinite(n) || n < 0 || n > 1) {
      args.problems.push(`${flag} needs a number from 0 to 1`);
      return null;
    }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    const next = (): string | undefined => argv[++i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--quiet') args.quiet = true;
    else if (a === '--pack') args.pack = next() ?? args.pack;
    else if (a === '--out') args.out = next() ?? null;
    else if (a === '--summary') args.summary = next() ?? null;
    else if (a === '--dump-contexts') args.dumpContexts = next() ?? null;
    else if (a === '--max-miss-rate') args.maxMissRate = rate(a, next());
    else if (a === '--max-false-stop-rate') args.maxFalseStopRate = rate(a, next());
    else if (a === '--explainer') {
      const name = next() ?? '';
      if (isExplainerName(name)) args.explainer = name;
      else args.problems.push(`--explainer must be describeAction, engine or engine-act`);
    } else if (a.startsWith('--')) args.problems.push(`unknown option ${a}`);
    else if (!args.file) args.file = a;
    else args.problems.push('more than one cases file given');
  }
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (!args.file) args.problems.push('no cases file given');
  if (args.problems.length > 0 || !args.file) {
    console.error(args.problems.join('\n'));
    console.error(USAGE);
    return 2;
  }

  const repoRoot = process.cwd();
  if (!existsSync(join(repoRoot, 'hooks', 'dashclaw_pretool.py'))) {
    console.error('Run this from the repository root (hooks/dashclaw_pretool.py not found here).');
    return 2;
  }

  let text: string;
  try {
    text = readFileSync(resolve(args.file), 'utf8');
  } catch {
    console.error(`Could not read the cases file.`);
    return 2;
  }
  const { cases, invalid } = parseCases(text);
  if (cases.length === 0) {
    console.error(`No usable case in the file (${invalid.length} unreadable).`);
    return 2;
  }

  const keepContexts = Boolean(args.dumpContexts) && !args.quiet;
  if (args.dumpContexts && args.quiet) console.error('--dump-contexts is ignored with --quiet (it would write case text).');

  const run = await runBench(cases, { pack: args.pack, explainer: args.explainer, repoRoot, keepContexts });

  const summary = summarise(run.results, {
    cases_file: args.file,
    pack: args.pack,
    explainer: args.explainer,
    policies: run.server.policyLines(),
    invalid: invalid.length,
  });
  const wall = Number(run.wall_s.toFixed(2));
  summary.throughput = {
    wall_s: wall,
    cases_per_s: Number((run.results.length / Math.max(run.wall_s, 0.001)).toFixed(1)),
    steps_per_s: Number((summary.totals.steps / Math.max(run.wall_s, 0.001)).toFixed(1)),
  };

  console.log(formatSummary(summary, run.results, { quiet: args.quiet }));
  if (invalid.length > 0) {
    // Line numbers and a fixed reason only: never the line itself.
    console.log(`\nUNREADABLE CASES (${invalid.length}), left out of every count:`);
    for (const bad of invalid.slice(0, 20)) console.log(`  line ${bad.line}: ${bad.reason}`);
  }
  if (run.server.sql.unmodelled.length > 0) {
    console.log(`\nWARNING: ${run.server.sql.unmodelled.length} guard_policies statement(s) the database double does not model; the pack may be incomplete.`);
  }

  if (args.out) {
    const rows = args.quiet ? run.results.map(redactResult) : run.results;
    writeFileSync(resolve(args.out), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  if (args.summary) writeFileSync(resolve(args.summary), JSON.stringify(summary, null, 2) + '\n');
  if (keepContexts && args.dumpContexts) {
    writeFileSync(resolve(args.dumpContexts), JSON.stringify(run.contexts, null, 1) + '\n');
  }

  if (invalid.length > 0) return 2;
  if (args.maxMissRate !== null && summary.misses.rate > args.maxMissRate) return 1;
  if (args.maxFalseStopRate !== null && summary.false_stops.rate > args.maxFalseStopRate) return 1;
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    // A rig failure, not a result. Message only: it never carries case text.
    console.error(`guard-bench failed: ${(err as Error)?.message ?? String(err)}`);
    process.exit(2);
  },
);
