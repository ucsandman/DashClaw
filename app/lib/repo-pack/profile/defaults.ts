// What a tool does here when a command names no target. A tool is listed as
// reaching production by default only when the repository's own files make that
// so: fly.toml names the production app, or `.env` points at the production
// database.

import type { CommandSegment } from '../../guard/command-analysis.types';
import type { Evidence, ProfileCommand } from '../types';
import { family, type ToolDefault } from './commands';
import type { EnvFinding, EnvResult } from './env';
import type { Tier } from './labels';
import type { Resolved } from './resolve';
import type { Scan } from './scan';
import { segmentsOf } from './shell';

const signatureCache = new Map<string, CommandSegment | null>();
function signatureOf(text: string): CommandSegment | null {
  const hit = signatureCache.get(text);
  if (hit !== undefined) return hit;
  const made = segmentsOf(text).find((s) => s.program) ?? null;
  if (signatureCache.size > 400) signatureCache.clear();
  signatureCache.set(text, made);
  return made;
}

/** Does a command fall under a signature, the way the enforcer matches one? */
function covers(signature: string, seg: CommandSegment): boolean {
  const sig = signatureOf(signature);
  if (!sig || family(sig.program) !== family(seg.program)) return false;
  if (sig.subcommand.some((s, i) => seg.subcommand[i] !== s)) return false;
  const have = seg.positionals.map((p) => p.toLowerCase());
  if (!sig.positionals.every((p) => have.includes(p.toLowerCase()))) return false;
  return Object.keys(sig.options).every((flag) => flag in seg.options);
}

function settled(d: ToolDefault, resolved: Resolved): Tier | null {
  return d.tier ?? (d.target ? resolved.tierOf(d.target.value, d.target.kind) : null);
}

/** The default that applies to a command, the narrowest first. */
export function toolDefaults(scan: Scan, resolved: Resolved, seg: CommandSegment): { tier: Tier | null; rule: ToolDefault } | null {
  let best: ToolDefault | null = null;
  for (const d of scan.defaults) {
    if (!covers(d.signature, seg)) continue;
    if (!best || d.signature.length > best.signature.length) best = d;
  }
  return best ? { tier: settled(best, resolved), rule: best } : null;
}

// Tools that take their database from the environment.
const ENV_TOOLS: Array<[tool: string, signature: string, uses: RegExp]> = [
  ['prisma', 'prisma', /(?:^|\/)schema\.prisma$|"prisma"\s*:/],
  ['drizzle-kit', 'drizzle-kit', /(?:^|\/)drizzle\.config\.|"drizzle-kit"\s*:/],
  ['knex', 'knex', /(?:^|\/)knexfile\.|"knex"\s*:/],
  ['sequelize', 'sequelize', /(?:^|\/)\.sequelizerc$|"sequelize-cli"\s*:/],
  ['typeorm', 'typeorm', /"typeorm"\s*:/],
  ['alembic', 'alembic', /(?:^|\/)alembic\.ini$/],
  ['manage.py', 'python manage.py', /(?:^|\/)manage\.py$/],
  ['rails', 'rails', /(?:^|\/)bin\/rails$/],
  ['rake', 'rake', /(?:^|\/)Rakefile$/],
  ['artisan', 'php artisan', /(?:^|\/)artisan$/],
  ['dbmate', 'dbmate', /\bdbmate\b/],
  ['goose', 'goose', /\bgoose\b/],
  ['atlas', 'atlas', /(?:^|\/)atlas\.hcl$/],
  ['flyway', 'flyway', /(?:^|\/)flyway\.(?:conf|toml)$/],
  ['mix', 'mix ecto.migrate', /(?:^|\/)mix\.exs$/],
];

function detect(scan: Scan, re: RegExp, tool: string): boolean {
  if (scan.tools.has(tool)) return true;
  return scan.files.some((f) => re.test(f.path) || (/(?:package\.json|Makefile|\.sh)$/.test(f.path) && re.test(f.content)));
}

/** The production address the plain `.env` points local tools at, when it does. */
export function productionInDefaultEnv(scan: Scan, resolved: Resolved, env: EnvResult): EnvFinding | null {
  for (const f of env.findings) {
    if (f.template || f.tier != null || f.local || !f.data || (f.kind !== 'host' && f.kind !== 'db')) continue;
    if (resolved.tierOf(f.value, f.kind) === 'prod') return f;
  }
  return null;
}

export function unscopedCommands(scan: Scan, resolved: Resolved, env: EnvResult): ProfileCommand[] {
  const out: ProfileCommand[] = [];
  const add = (command: string, ev: Evidence) => {
    if (!out.some((c) => c.command === command)) out.push({ command, evidence: [ev] });
  };
  for (const d of scan.defaults) if (settled(d, resolved) === 'prod') add(d.signature, d.evidence);
  const hit = productionInDefaultEnv(scan, resolved, env);
  if (hit) {
    const ev: Evidence = { file: hit.file, note: `${hit.key} in ${hit.file} points at production (${hit.value}), so commands that read it act on production.` };
    for (const [tool, signature, re] of ENV_TOOLS) if (detect(scan, re, tool)) add(signature, ev);
  } else {
    const unknown = env.findings.find((f) => !f.template && f.tier == null && !f.local && f.data && f.kind === 'host' && resolved.tierOf(f.value, 'host') == null);
    if (unknown) scan.ask(`${unknown.key} in ${unknown.file} points at ${unknown.value}, and nothing says whether that is production.`);
  }
  return out.slice(0, 30);
}
