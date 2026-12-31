/**
 * Guard engine, data area: database clients, dump / restore tools, ORM and
 * migration tools.
 *
 * `dataReaders[name](argv, raw)` reads one call: argv is already split and
 * unquoted (argv[0] is the tool), raw is the command text as written. A
 * reader never returns null and never throws; an unrecognised subcommand
 * gives one effect with `sure: false` (stop when the verb is plainly
 * destructive, otherwise harm none).
 *
 * For the core:
 *  - `stripRunner(argv)` removes `npx`, `pnpm exec`, `yarn`, `bunx`,
 *    `python -m`, `python manage.py`, `bundle exec`, `poetry run`, `uv run`,
 *    `env`, `cross-env`, `dotenv`, `sudo` and friends, and folds two word
 *    tools into one name (see ./data/runner.ts).
 *  - `readDataCommand(argv, raw)` does both steps: strip, then look up. It
 *    returns null when the call is not a data tool.
 *  - `readDataStdin(argv, stdin)` reads literal stdin for a client
 *    (`echo "DROP TABLE users;" | psql $DATABASE_URL`).
 *  - `detectTargetEnv(hints)` is the target environment detector.
 */
import type { CliReader, Effect } from '../types';
import { toolName } from './data/args';
import { clientReaders } from './data/clients';
import { migratorReaders } from './data/migrators';
import { ormReaders } from './data/orm';
import { type Stripped, stripRunner as stripRunnerWith } from './data/runner';

export { readDataStdin, envOf, readUpstream } from './data/clients';
export {
  detectTargetEnv, classifyHost, classifyDbName, classifyDbFile, classifyUrl, classifyVarName, classifyEnvName,
  classifyEnvFile, envFromAssigns, harmForEnv, mergeEnv, parseDbUrl, isTempPath,
} from './data/env';
export type { TargetHints } from './data/env';
export type { Stripped } from './data/runner';
export { rawContext, destructiveWord } from './data/args';

function safe(reader: CliReader): CliReader {
  return (argv, raw) => {
    try {
      if (!Array.isArray(argv) || argv.length === 0) return null;
      const clean = argv.map((a) => (typeof a === 'string' ? a : String(a ?? '')));
      const out = reader(clean, typeof raw === 'string' ? raw : '');
      if (out && out.length > 0) return out;
      return [{ kind: 'run', harm: 'none', rule: 'data.empty', tool: toolName(clean[0]), sure: false }];
    } catch {
      const e: Effect = { kind: 'exec_opaque', harm: 'stop', rule: 'data.unreadable', tool: toolName(argv[0]), sure: false };
      return [e];
    }
  };
}

function build(): Record<string, CliReader> {
  const out: Record<string, CliReader> = Object.create(null) as Record<string, CliReader>;
  for (const k of Object.keys(migratorReaders)) { const r = migratorReaders[k]; if (r) out[k] = safe(r); }
  for (const k of Object.keys(clientReaders)) { const r = clientReaders[k]; if (r) out[k] = safe(r); }
  for (const k of Object.keys(ormReaders)) { const r = ormReaders[k]; if (r) out[k] = safe(r); }
  return out;
}

/** Readers for database clients and ORM command line tools, keyed by tool name ("psql", "prisma"). */
export const dataReaders: Record<string, CliReader> = build();

/** True when `name` (argv[0], any path or .exe removed) is a tool this area reads. */
export function isDataTool(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(dataReaders, toolName(name));
}

/**
 * Strip runner prefixes (`npx`, `pnpm exec`, `yarn`, `bunx`, `python -m`,
 * `bundle exec`, `poetry run`, `uv run`, `env`, `sudo`, `dotenv`, ...) from an
 * argv. Works for any tool, not only data tools.
 */
export function stripRunner(argv: string[]): Stripped {
  return stripRunnerWith(argv, isDataTool);
}

/** Strip runners, then read the call if it is a data tool. Null when it is not. */
export function readDataCommand(argv: string[], raw: string): Effect[] | null {
  try {
    if (!Array.isArray(argv) || argv.length === 0) return null;
    const stripped = stripRunner(argv);
    const name = toolName(stripped.argv[0]);
    if (!isDataTool(name)) return null;
    const reader = dataReaders[name];
    return reader ? reader(stripped.argv, raw) : null;
  } catch {
    return null;
  }
}
