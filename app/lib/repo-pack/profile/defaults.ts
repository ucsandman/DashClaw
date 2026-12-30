// What a tool does here when a command names no target. A tool is listed as
// reaching production by default only when the repository's own files make that
// so: fly.toml names the production app, or `.env` points at the production
// database.

import type { CommandSegment } from '../../guard/command-analysis.types';
import type { Evidence, ProfileCommand } from '../types';
import { family, type ToolDefault } from './commands';
import { narrowed } from './context';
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
export function toolDefaults(scan: Scan, resolved: Resolved, seg: CommandSegment, held: ToolDefault[] = []): { tier: Tier | null; rule: ToolDefault } | null {
  let best: ToolDefault | null = null;
  for (const d of scan.defaults) {
    if (!covers(d.signature, seg)) continue;
    if (!best || d.signature.length > best.signature.length) best = d;
  }
  if (best) return { tier: settled(best, resolved), rule: best };
  const known = held.find((d) => covers(d.signature, seg));
  return known ? { tier: 'prod', rule: known } : null;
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
    // `.env.eu` is read when somebody asks for it; `.env` is read every time.
    if (!/(?:^|\/)(?:\.env(?:\.local)?|\.flaskenv|\.envrc|\.dev\.vars|local\.settings\.json)$/.test(f.file)) continue;
    if (f.template || (f.tier != null && !f.told) || f.local || !f.data || (f.kind !== 'host' && f.kind !== 'db')) continue;
    if (resolved.tierOf(f.value, f.kind) === 'prod') return f;
  }
  return null;
}

const DB_CLIENT = /@prisma\/client|"(?:pg|postgres|mysql2?|mongoose|mongodb|drizzle-orm|knex|sequelize|typeorm|ioredis|redis|@neondatabase\/serverless|@planetscale\/database|@vercel\/postgres|kysely)"\s*:|\b(?:psycopg2?|sqlalchemy|asyncpg|pymongo|django|mysqlclient|aiomysql|tortoise-orm|peewee|sqlmodel)\b|\bgem\s+["'](?:pg|mysql2|mongoid|sequel|activerecord)["']|jackc\/pgx|lib\/pq|go-sql-driver\/mysql|gorm\.io|\b(?:sqlx|diesel|sea-orm|tokio-postgres)\b|:(?:postgrex|myxql|ecto_sql)\b|spring\.datasource|laravel\/framework|doctrine\/|Npgsql|EntityFrameworkCore/i;
const DB_ENV_NAME = /\b(?:[A-Z][A-Z0-9_]*_)?(?:DATABASE|DB|POSTGRES|PG|MYSQL|MONGO(?:DB)?|REDIS)_?(?:URL|URI|DSN|HOST|CONNECTION(?:_STRING)?)\b|\bPGHOST\b|SPRING_DATASOURCE_URL|ConnectionStrings__\w+/;
const DB_KEY = /^(?:[A-Z0-9_]*_)?(?:DATABASE|DB|POSTGRES|PG|MYSQL|MONGO(?:DB)?)_?(?:URL|URI|DSN|HOST|CONNECTION(?:_STRING)?)$|^PGHOST$|^SPRING_DATASOURCE_URL$/i;
// A default written into the code or a framework's development section.
const LOCAL_FALLBACK = /(?:postgres(?:ql)?|mysql2?|mongodb|mariadb):\/\/[^\s"'`]*(?:localhost|127\.0\.0\.1|@(?:db|postgres|mysql|mongo|database)\b)|sqlite|\b(?:DB_)?host(?:name)?["']?\s*(?:=>|[:=,])\s*(?:env\(\s*["']\w+["']\s*,\s*)?["']?(?:localhost|127\.0\.0\.1)\b/i;

/**
 * Does the repository reach a database through a variable, with nothing here to
 * show that the variable points at a local one? Adds the question for the owner.
 */
export function unprovenDatabase(scan: Scan, resolved: Resolved, env: EnvResult): boolean {
  const manifests = scan.files.filter((f) => !/\.(?:md|rst|txt|mdx)$/i.test(f.path) || /requirements[\w-]*\.txt$/i.test(f.path));
  const client = manifests.find((f) => DB_CLIENT.test(f.content));
  if (!client) return false;
  const templates = env.findings.filter((f) => f.template && DB_KEY.test(f.key));
  const named = templates[0]?.key ?? manifests.map((f) => DB_ENV_NAME.exec(f.content)?.[0]).find(Boolean)
    ?? (scan.digest.env_files ?? []).flatMap((f) => f.vars).find((v) => DB_KEY.test(v.key))?.key ?? null;
  if (!named) return false;
  const real = (scan.digest.env_files ?? []).filter((f) => !/example|sample|template|dist\b/i.test(f.path));
  const values = env.findings.filter((f) => !f.template && f.tier !== 'prod' && DB_KEY.test(f.key) && (f.kind === 'host' || f.kind === 'db'));
  if (values.some((f) => f.local)) return false;
  if (values.some((f) => { const t = resolved.tierOf(f.value, f.kind); return t === 'staging' || t === 'dev'; })) return false;
  // The production case has its own rules; this one is about not knowing.
  if (productionInDefaultEnv(scan, resolved, env)) return false;
  const file = real.find((f) => f.vars.some((v) => DB_KEY.test(v.key)));
  if (!file && !values.length) {
    // The development section of a framework's own database file is local unless it reads the variable.
    const yml = scan.match(/(?:^|\/)config\/database\.ya?ml$/)[0];
    if (yml && /^development:/m.test(yml.content) && !/ENV\[?\.?(?:fetch)?/.test(yml.content.split(/^production:/m)[0] ?? '')) return false;
    const code = manifests.find((f) => /(?:settings|config|database|db|drizzle|knexfile|alembic|ormconfig|application)[\w./-]*$/i.test(f.path) && !/compose|\.github|\.gitlab|\.circleci|\bci\b|example/i.test(f.path) && LOCAL_FALLBACK.test(f.content));
    if (code) return false;
  }
  scan.ask(file
    ? `${named} is set in ${file.path}, and its value does not show whether that database is local. Deletes that name no database are held.`
    : `No local env file is in this checkout, so nothing shows where ${named} points. Deletes that name no database are held. Is it a local or a throwaway database?`);
  return true;
}

/** Tools that read the plain `.env`, when it points at production. */
export function toolsOnEnv(scan: Scan, resolved: Resolved, env: EnvResult): ProfileCommand[] {
  const hit = productionInDefaultEnv(scan, resolved, env);
  if (!hit) return [];
  const ev: Evidence = { file: hit.file, note: `${hit.key} in ${hit.file} points at production (${hit.value}), so commands that read it act on production.` };
  return ENV_TOOLS.flatMap(([tool, signature, re]) => (detect(scan, re, tool) ? narrowed(signature).map((command) => ({ command, evidence: [ev] })) : []));
}

export function unscopedCommands(scan: Scan, resolved: Resolved, env: EnvResult): ProfileCommand[] {
  const out: ProfileCommand[] = [];
  const add = (command: string, ev: Evidence) => {
    if (!out.some((c) => c.command === command)) out.push({ command, evidence: [ev] });
  };
  for (const d of scan.defaults) if (settled(d, resolved) === 'prod') for (const c of narrowed(d.signature)) add(c, d.evidence);
  const hit = productionInDefaultEnv(scan, resolved, env);
  if (hit) {
    for (const c of toolsOnEnv(scan, resolved, env)) if (c.evidence[0]) add(c.command, c.evidence[0]);
  } else {
    const unknown = env.findings.find((f) => !f.template && f.tier == null && !f.local && f.data && f.kind === 'host' && resolved.tierOf(f.value, 'host') == null);
    if (unknown) scan.ask(`${unknown.key} in ${unknown.file} points at ${unknown.value}, and nothing says whether that is production.`);
  }
  return out;
}
