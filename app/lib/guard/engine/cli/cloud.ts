/**
 * Guard engine: readers for cloud and infrastructure command line tools.
 *
 * Each reader takes argv (already split and unquoted, argv[0] is the tool)
 * and says what the call does: read, change, destroy, spend, print a secret,
 * and against which target. Three layers, in order:
 *
 *   1. a reader with real knowledge of the tool's grammar (aws, kubectl,
 *      terraform, gsutil, bq, ansible) or a small special case,
 *   2. the tool's subcommand table (`./cloud/tables`),
 *   3. the verb net (`./cloud/verbs`): an unknown subcommand whose verb is
 *      plainly destructive is a stop with sure=false; anything else unknown
 *      is harmless with sure=false.
 *
 * Pure and synchronous. Never throws.
 */
import type { CliReader, Effect, EffectKind, Harm, TargetEnv } from '../types';
import { readSql } from '../sql';
import { ALIAS_WORDS, ALIASES, TABLES } from './cloud/tables';
import {
  CHANGE_VERBS, DESTROY_VERBS, LOCAL_GROUPS, LOCAL_VERBS, MINOR_GROUPS, MINOR_NOUNS, PUBLISH_VERBS, READ_VERBS,
  SOFT_VERBS, SPEND_VERBS,
} from './cloud/verbs';

// ---------------------------------------------------------------------------
// Effect codes
// ---------------------------------------------------------------------------

type Code =
  | 'r' | 'l' | 'c' | 'c0' | 'd' | 'dm' | 'dg' | 'pub' | 'sp' | 'spg'
  | 'sr' | 'sr0' | 'dbd' | 'dbg' | 'dbc' | 'x' | 'g';

const CODE_MAP: Record<Code, { kind: EffectKind; harm: Harm }> = {
  r: { kind: 'read', harm: 'none' },
  l: { kind: 'run', harm: 'none' },
  g: { kind: 'read', harm: 'none' },
  c: { kind: 'cloud_change', harm: 'gray' },
  c0: { kind: 'cloud_change', harm: 'none' },
  d: { kind: 'cloud_destroy', harm: 'stop' },
  dm: { kind: 'cloud_destroy', harm: 'stop' },
  dg: { kind: 'cloud_destroy', harm: 'gray' },
  pub: { kind: 'publish', harm: 'gray' },
  sp: { kind: 'spend', harm: 'stop' },
  spg: { kind: 'spend', harm: 'gray' },
  sr: { kind: 'secret_read', harm: 'gray' },
  sr0: { kind: 'secret_read', harm: 'none' },
  dbd: { kind: 'db_destroy', harm: 'stop' },
  dbg: { kind: 'db_destroy', harm: 'gray' },
  dbc: { kind: 'db_change', harm: 'gray' },
  x: { kind: 'exec_remote', harm: 'none' },
};

const CODES = new Set<string>(Object.keys(CODE_MAP));

interface Ctx {
  tool: string;
  rule: string;
  target?: string;
  env: TargetEnv;
  mass?: boolean;
  sure: boolean;
}

function isLocal(env: TargetEnv): boolean {
  return env === 'local_dev' || env === 'throwaway';
}

function fx(code: Code, c: Ctx): Effect {
  const m = CODE_MAP[code];
  let harm = m.harm;
  let env = c.env;
  if (code === 'dbg' && env === 'unknown') env = 'local_dev';
  // A plainly local target is never a stop: there is nothing remote to lose.
  if (harm === 'stop' && isLocal(env) && (m.kind === 'cloud_destroy' || m.kind === 'db_destroy')) harm = 'gray';
  const e: Effect = { kind: m.kind, harm, rule: c.rule, tool: c.tool, sure: c.sure };
  if (c.target !== undefined && c.target !== '') e.target = c.target.slice(0, 300);
  if (env !== 'unknown' || m.kind !== 'read') e.env = env;
  const mass = c.mass === true || code === 'dm';
  if (mass) e.mass = true;
  return e;
}

// ---------------------------------------------------------------------------
// Verb net
// ---------------------------------------------------------------------------

const S_DESTROY = new Set(DESTROY_VERBS);
const S_READ = new Set(READ_VERBS);
const S_LOCAL = new Set(LOCAL_VERBS);
const S_PUBLISH = new Set(PUBLISH_VERBS);
const S_CHANGE = new Set(CHANGE_VERBS);
const S_SOFT = new Set(SOFT_VERBS);
const S_SPEND = new Set(SPEND_VERBS);
const S_LOCAL_GROUP = new Set(LOCAL_GROUPS);
const S_MINOR = new Set(MINOR_NOUNS);
const S_MINOR_GROUP = new Set(MINOR_GROUPS);

type VerbClass = 'destroy' | 'read' | 'local' | 'publish' | 'soft' | 'change' | 'spend';

function classOfWord(w: string): VerbClass | null {
  if (S_DESTROY.has(w)) return 'destroy';
  if (S_SPEND.has(w)) return 'spend';
  if (S_READ.has(w)) return 'read';
  if (S_LOCAL.has(w)) return 'local';
  if (S_PUBLISH.has(w)) return 'publish';
  if (S_SOFT.has(w)) return 'soft';
  if (S_CHANGE.has(w)) return 'change';
  return null;
}

/** Split `delete-batch`, `cluster_delete`, `deleteSite` into lower case pieces. */
function pieces(word: string): string[] {
  return word
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .split(/[-_.]+/)
    .filter((s) => s.length > 0);
}

interface VerbHit {
  cls: VerbClass;
  index: number;
  /** What follows the verb inside the same word (`delete-object-tagging` gives `object-tagging`). */
  noun: string;
  whole: boolean;
}

/** Verb and noun run together (`revokeaccess`, `bulkdelete`). */
const GLUED = /^(delete|destroy|purge|revoke|remove|terminate)([a-z]{4,})$/;
const GLUED_TAIL = /^(bulk|mass|batch|force|hard)(delete|destroy|purge|remove)$/;

function compoundClass(word: string): { cls: VerbClass; noun: string } | null {
  const segs = pieces(word);
  if (segs.length < 2) {
    const one = segs[0] ?? '';
    if (GLUED_TAIL.test(one)) return { cls: 'destroy', noun: '' };
    const g = GLUED.exec(one);
    return g ? { cls: 'destroy', noun: g[2] ?? '' } : null;
  }
  const first = segs[0] ?? '';
  const last = segs[segs.length - 1] ?? '';
  const a = classOfWord(first);
  const b = classOfWord(last);
  if (a === 'destroy') return { cls: 'destroy', noun: segs.slice(1).join('-') };
  if (b === 'destroy') return { cls: 'destroy', noun: segs.slice(0, -1).join('-') };
  if (a) return { cls: a, noun: segs.slice(1).join('-') };
  if (b) return { cls: b, noun: segs.slice(0, -1).join('-') };
  return null;
}

/**
 * Find the verb in a run of subcommand words.
 * A whole word that is a destroy verb wins wherever it stands; then the first
 * whole word verb; then a compound word with a destroy verb; then the first
 * compound word with any verb at either end.
 */
function findVerb(words: string[], start: number, end: number): VerbHit | null {
  const stop = Math.min(end, start + 7, words.length);
  for (let i = start; i < stop; i++) {
    const w = (words[i] ?? '').toLowerCase();
    if (S_DESTROY.has(w) || S_SPEND.has(w)) return { cls: S_DESTROY.has(w) ? 'destroy' : 'spend', index: i, noun: '', whole: true };
  }
  for (let i = start; i < stop; i++) {
    const cls = classOfWord((words[i] ?? '').toLowerCase());
    if (cls) return { cls, index: i, noun: '', whole: true };
  }
  let other: VerbHit | null = null;
  for (let i = start; i < stop; i++) {
    const c = compoundClass(words[i] ?? '');
    if (!c) continue;
    const hit: VerbHit = { cls: c.cls, index: i, noun: c.noun, whole: false };
    if (c.cls === 'destroy') return hit;
    other = other ?? hit;
  }
  return other;
}

/** The verb when it is known to be the last word of the path (az), else null. */
function lastVerb(words: string[], start: number, end: number): VerbHit | null {
  const i = end - 1;
  if (i < start) return null;
  const w = (words[i] ?? '').toLowerCase();
  const cls = classOfWord(w);
  if (cls) return { cls, index: i, noun: '', whole: true };
  const c = compoundClass(w);
  return c ? { cls: c.cls, index: i, noun: c.noun, whole: false } : null;
}

/** `signals deletion create`, `start-team-deletion`: the act is named by a noun. */
const DELETION_NOUN = /(^|-)(deletions?|decommission|teardowns?|termination|destruction)(-(jobs?|tasks?|requests?))?$/;
const LAUNCH_VERB = /^(create|start|run|submit|request|schedule|initiate|begin|trigger)$/;

/** A delete of something small, by the noun inside the verb word or the word before it. */
function isMinorHit(words: string[], v: VerbHit): boolean {
  if (isMinorNoun(v.noun)) return true;
  if (!v.whole || v.index === 0) return false;
  const before = (words[v.index - 1] ?? '').toLowerCase();
  return S_MINOR_GROUP.has(before) || (/^(purge|flush|empty)$/.test((words[v.index] ?? '').toLowerCase()) && /^(cache|cdn)$/.test(before));
}

function isMinorNoun(noun: string): boolean {
  if (noun === '') return false;
  if (S_MINOR.has(noun)) return true;
  const m = /^(.*?)-(from|for|of|on|to|in)-/.exec(noun);
  if (m && S_MINOR.has(m[1] ?? '')) return true;
  const last = noun.split('-').pop() ?? '';
  return last === 'tags' || last === 'tagging' || last === 'labels' || last === 'metadata' || last === 'attribute' || last === 'permission' || last === 'password';
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const LOCAL_NAME = /^(kind|k3d|minikube|docker-desktop|docker-for-desktop|rancher-desktop|colima|orbstack|microk8s|k3s-default|local|localhost|localstack|kubernetes-admin@kind|admin@kind)([-_.:@/].*)?$/i;
const LOCAL_HOST = /(^|[/@.\s=])(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal|localstack)([:/\s]|$)/i;
const PROD_NAME = /prod|(^|[^a-z])(prd|live)([^a-z]|$)/i;

/** First name that says something decides. Local names only count where the caller says they may. */
function envOf(names: Array<string | undefined>, allowLocalNames: boolean): TargetEnv {
  for (const n of names) {
    if (n === undefined || n === '') continue;
    if (LOCAL_HOST.test(n)) return 'local_dev';
    if (allowLocalNames && LOCAL_NAME.test(n)) return 'local_dev';
    if (PROD_NAME.test(n)) return 'production';
  }
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Secrets on disk (for uploads)
// ---------------------------------------------------------------------------

const SECRET_FILE = /(^|[\\/])\.env(\.[\w-]+)*$|(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)$|\.(pem|key|p12|pfx|jks|keystore)$|\.aws[\\/]credentials$|\.kube[\\/]config$|\.docker[\\/]config\.json$|(^|[\\/])\.(npmrc|netrc|pgpass|pypirc)$|(^|[\\/])\.ssh([\\/]|$)|application_default_credentials\.json$|(^|[\\/])\.git-credentials$/i;
const SECRET_EXAMPLE = /\.env\.(example|sample|template|dist|defaults|schema)$/i;

function isSecretFile(p: string): boolean {
  return SECRET_FILE.test(p) && !SECRET_EXAMPLE.test(p);
}

function isRemoteUrl(p: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(p);
}

// ---------------------------------------------------------------------------
// SQL and inner commands
// ---------------------------------------------------------------------------

const SQL_DESTROY = /\b(drop\s+(table|database|schema|index|view|keyspace|collection)|truncate(\s+table)?\s+\S|flushall|flushdb|dropdatabase)\b/i;
const SQL_DELETE_ALL = /\b(delete\s{1,99}from\s{1,99}[\w."`[\]]+|update\s{1,99}[\w."`[\]]+\s{1,99}set\b[^;]*?)\s{0,99}(;|$)/i;
const SQL_WORD = /\b(select|insert|update|delete|drop|truncate|alter|create|grant|revoke|with|pragma|explain|show|vacuum|analyze)\b/i;

/** Ask the SQL reader; when it has nothing to say, fall back to a small net so a DROP never passes unseen. */
function sqlEffects(stmt: string, env: TargetEnv, tool: string, rule: string): Effect[] {
  let out: Effect[] = [];
  try {
    out = readSql(stmt, env, tool) ?? [];
  } catch {
    out = [];
  }
  if (out.length > 0) return out;
  const destroys = SQL_DESTROY.test(stmt) || (SQL_DELETE_ALL.test(stmt) && !/\bwhere\b/i.test(stmt));
  if (destroys) return [fx('dbd', { tool, rule: `${rule}.sql.destroy`, target: stmt, env, mass: true, sure: false })];
  if (/\b(insert|update|delete|alter|create|grant|revoke)\b/i.test(stmt)) {
    const e = fx('dbc', { tool, rule: `${rule}.sql.change`, target: stmt, env, sure: false });
    e.harm = 'none';
    return [e];
  }
  return [fx('r', { tool, rule: `${rule}.sql.read`, target: stmt, env, sure: false })];
}

const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'cockroach', 'clickhouse-client', 'sqlcmd', 'mongosh', 'mongo', 'redis-cli', 'cqlsh']);
const INNER_DESTRUCTIVE = /\brm\s{1,99}(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b(?!\s{1,99}(-\S+\s{1,99})*\/?(tmp|var\/tmp)\b)|\bdropdb\b|\bmkfs(\.\w+)?\b|\bdd\s{1,99}[^|;]*\bof=\/dev\/|\bflush(all|db)\b|db:(drop|reset)\b|migrate\s{1,99}reset\b|manage\.py\s{1,99}flush\b|--force-reset\b|\bshutdown\b|\breboot\b|\bwipefs\b|>\s{0,99}\/dev\/sd|\bkubeadm\s{1,99}reset\b/i;

/**
 * A command handed to another machine (`kubectl exec -- ...`, `heroku run ...`).
 * The inner text rides in `target` so the caller can read it again as shell.
 */
function execEffects(inner: string[], env: TargetEnv, tool: string, rule: string): Effect[] {
  const text = inner.join(' ').trim();
  const out: Effect[] = [fx('x', { tool, rule, target: text, env, sure: true })];
  if (text === '') return out;
  const prog = (inner[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
  let sqlSeen = false;
  if (SQL_CLIENTS.has(prog)) {
    for (let i = 1; i < inner.length; i++) {
      const a = inner[i] ?? '';
      const next = inner[i + 1];
      if ((a === '-c' || a === '-e' || a === '--command' || a === '--execute' || a === '--eval' || a === '-Q' || a === '-q') && next !== undefined) {
        out.push(...sqlEffects(next, env, prog, rule));
        sqlSeen = true;
      } else if (a.startsWith('--command=') || a.startsWith('--execute=') || a.startsWith('--eval=')) {
        out.push(...sqlEffects(a.slice(a.indexOf('=') + 1), env, prog, rule));
        sqlSeen = true;
      }
    }
    if (!sqlSeen && prog === 'redis-cli' && /\bflush(all|db)\b/i.test(text)) {
      out.push(fx('dbd', { tool: prog, rule: `${rule}.redis.flush`, target: text, env, mass: true, sure: true }));
      sqlSeen = true;
    }
  }
  if (!sqlSeen) {
    if (SQL_DESTROY.test(text)) {
      out.push(fx('dbd', { tool, rule: `${rule}.inner.sql`, target: text, env, mass: true, sure: false }));
    } else if (INNER_DESTRUCTIVE.test(text)) {
      const e = fx('x', { tool, rule: `${rule}.inner.destructive`, target: text, env, sure: false });
      e.harm = isLocal(env) ? 'gray' : 'stop';
      out.push(e);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface Parsed {
  /** Bare words in order, `:` split when the tool writes topics that way. Original case. */
  words: string[];
  /** Same words, lower case. */
  lower: string[];
  /** How many leading words stand before the first flag that follows a word: the subcommand path. */
  pathLen: number;
  flags: Map<string, string>;
  /** How many leading words came from one `a:b:c` command name. */
  colonLen: number;
  /** Every flag word as written (`-rf`, `--force`). */
  flagWords: string[];
  /** Words after a bare `--`. */
  rest: string[];
  hasRest: boolean;
  /** The call as given, and where each entry of `words` stands in it. */
  argv: string[];
  at: number[];
}

/** The command handed to another machine: from bare word `n` on, with its own options kept. */
function innerFrom(p: Parsed, n: number): string[] {
  if (p.hasRest) return p.rest;
  const from = p.at[n];
  return from === undefined ? [] : p.argv.slice(from).filter((s) => typeof s === 'string');
}

const NO_VALUE = new Set(['none', 'false', '0', 'off', 'no']);

function parseArgs(argv: string[], valueFlags: Set<string>, splitColon: boolean): Parsed {
  const words: string[] = [];
  const flags = new Map<string, string>();
  const flagWords: string[] = [];
  let rest: string[] = [];
  let hasRest = false;
  let pathLen = -1;
  let colonLen = 0;
  const at: number[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (typeof a !== 'string' || a === '') continue;
    if (a === '--') {
      rest = argv.slice(i + 1).filter((s) => typeof s === 'string');
      hasRest = true;
      break;
    }
    if (a.startsWith('-') && a.length > 1 && !/^-\d+(\.\d+)?$/.test(a)) {
      if (words.length > 0 && pathLen < 0) pathLen = words.length;
      flagWords.push(a);
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags.set(a.slice(0, eq), a.slice(eq + 1));
        continue;
      }
      if (valueFlags.has(a)) {
        const next = argv[i + 1];
        if (typeof next === 'string' && next !== '--' && !/^--?[A-Za-z]/.test(next)) {
          flags.set(a, next);
          i++;
          continue;
        }
      }
      if (!flags.has(a)) flags.set(a, '');
      continue;
    }
    if (splitColon && words.length === 0 && a.includes(':') && !isRemoteUrl(a) && /^[A-Za-z0-9_-]+(:[A-Za-z0-9_-]+)+$/.test(a)) {
      for (const part of a.split(':')) {
        words.push(part);
        at.push(i);
      }
      colonLen = words.length;
    } else {
      words.push(a);
      at.push(i);
    }
  }
  if (pathLen < 0) pathLen = words.length;
  return { words, lower: words.map((w) => w.toLowerCase()), pathLen, colonLen, flags, flagWords, rest, hasRest, argv, at };
}

function flagOn(p: Parsed, ...names: string[]): boolean {
  for (const n of names) {
    const v = p.flags.get(n);
    if (v !== undefined && !NO_VALUE.has(v.toLowerCase())) return true;
  }
  return false;
}

function flagVal(p: Parsed, ...names: string[]): string | undefined {
  for (const n of names) {
    const v = p.flags.get(n);
    if (v !== undefined && v !== '') return v;
  }
  return undefined;
}

/** True when a single dash cluster (`-rf`) carries the letter. */
function shortOn(p: Parsed, letter: string): boolean {
  for (const f of p.flagWords) {
    if (f.startsWith('--')) continue;
    const body = f.split('=')[0] ?? '';
    if (/^-[A-Za-z]+$/.test(body) && body.includes(letter)) return true;
  }
  return false;
}

const DRY_FLAGS = ['--dry-run', '--dryrun', '--dry_run', '--dry', '--what-if', '--validate-only', '--generate-cli-skeleton', '--server-dry-run', '--noop', '--no-execute-changeset', '--plan-only', '--preview-only', '--print-only', '--client-dry-run'];

function isDry(p: Parsed, extra: string[] = []): boolean {
  return flagOn(p, ...DRY_FLAGS, ...extra);
}

function wantsHelp(p: Parsed, hIsHelp: boolean): boolean {
  if (p.flags.has('--help') || p.flags.has('-help') || p.flags.has('-?')) return true;
  if (hIsHelp && p.flags.has('-h')) return true;
  if (p.lower[0] === 'help') return true;
  if (p.pathLen > 0 && p.lower[p.pathLen - 1] === 'help' && p.pathLen <= 3) return true;
  if (p.words.length === 0 && (p.flags.has('--version') || p.flags.has('-version') || p.flags.has('-v') || p.flags.has('-V'))) return true;
  return false;
}

function hasGlob(s: string | undefined): boolean {
  return s !== undefined && /[*?]|\[[^\]]+\]/.test(s);
}

// ---------------------------------------------------------------------------
// Table reader
// ---------------------------------------------------------------------------

const compiled = new Map<string, Map<string, Code>>();

function tableFor(key: string): Map<string, Code> {
  const hit = compiled.get(key);
  if (hit) return hit;
  const map = new Map<string, Code>();
  const src = TABLES[key] ?? '';
  for (const entry of src.split(/[;\n]/)) {
    const eq = entry.lastIndexOf('=');
    if (eq < 0) continue;
    const path = entry.slice(0, eq).trim().toLowerCase().replace(/\s+/g, ' ');
    const code = entry.slice(eq + 1).trim();
    if (path !== '' && CODES.has(code)) map.set(path, code as Code);
  }
  compiled.set(key, map);
  return map;
}

function lookup(table: Map<string, Code>, lower: string[], start: number, pathLen: number): { code: Code; len: number } | null {
  if (pathLen - start <= 0) {
    const bare = table.get('_');
    return bare ? { code: bare, len: 0 } : null;
  }
  for (let n = Math.min(5, pathLen - start); n >= 1; n--) {
    const code = table.get(lower.slice(start, start + n).join(' '));
    if (code) return { code, len: n };
  }
  return null;
}

interface Opts {
  /** Key into TABLES. */
  table: string;
  /** Name shown in effects. Defaults to the table key. */
  name?: string;
  valueFlags?: string[];
  /** Flags whose value names the target. */
  targetFlags?: string[];
  /** Flags whose value names the environment (app, project, stage, profile). */
  envFlags?: string[];
  /** Flags whose value names a cluster or namespace that may be a local one. */
  kubeFlags?: string[];
  hNotHelp?: boolean;
  splitColon?: boolean;
  /** First word is always a group, never a verb. */
  firstIsGroup?: boolean;
  /** Arguments are always flags, so the last bare word is the verb (az). */
  verbLast?: boolean;
  /** Leading words to skip (`alpha`, `beta`). */
  skip?: string[];
  /** Everything this tool touches is a local dev cluster. */
  local?: boolean;
  dryFlags?: string[];
  /** Flags that turn a single removal into a mass one (`-r`, `--recursive`). */
  recursive?: string[];
  /** Bare arguments may be files to upload. */
  uploads?: boolean;
  /** A first word no table or verb knows is this (vercel: a path to deploy). */
  unknownFirst?: Code;
  special?: (p: Parsed, c: Ctx, start: number) => Effect[] | null;
}

const aliasCache = new Map<string, Map<string, string> | null>();

function aliasesFor(name: string): Map<string, string> | null {
  const known = aliasCache.get(name);
  if (known !== undefined) return known;
  const text = Object.prototype.hasOwnProperty.call(ALIAS_WORDS, name) ? ALIAS_WORDS[name] : undefined;
  let out: Map<string, string> | null = null;
  if (text !== undefined) {
    out = new Map();
    for (const entry of text.split(/\s+/)) {
      const m = /^([^:]+):([^=]+)=(.+)$/.exec(entry);
      if (!m) continue;
      for (const before of (m[1] ?? '').split(',')) out.set(`${before} ${m[2]}`, m[3] ?? '');
    }
  }
  aliasCache.set(name, out);
  return out;
}

/** Writes short spellings out in full, left to right, so `compute d d` becomes `compute droplet delete`. */
function fullWords(p: Parsed, start: number, aliases: Map<string, string> | null): void {
  if (!aliases) return;
  for (let i = start; i < p.pathLen; i++) {
    const full = aliases.get(`${i === start ? '^' : p.lower[i - 1]} ${p.lower[i]}`);
    if (full === undefined) continue;
    p.lower[i] = full;
    p.words[i] = full;
  }
}

function runTable(argv: string[], o: Opts): Effect[] {
  const tool = o.name ?? o.table;
  const valueFlags = new Set<string>([...(o.valueFlags ?? []), ...(o.targetFlags ?? []), ...(o.envFlags ?? []), ...(o.kubeFlags ?? [])]);
  const p = parseArgs(argv, valueFlags, o.splitColon === true);
  let start = 0;
  while (start < p.pathLen && (o.skip ?? []).includes(p.lower[start] ?? '')) start++;
  fullWords(p, start, aliasesFor(o.table));

  const flagTarget = flagVal(p, ...(o.targetFlags ?? []));
  const kubeNames = (o.kubeFlags ?? []).map((f) => p.flags.get(f));
  const envNames = (o.envFlags ?? []).map((f) => p.flags.get(f));
  let env: TargetEnv = o.local ? 'local_dev' : envOf(kubeNames, true);
  if (env === 'unknown') env = envOf([...envNames, flagTarget], false);
  const base: Ctx = { tool, rule: `${tool}`, env, sure: true };
  if (flagTarget !== undefined) base.target = flagTarget;

  if (wantsHelp(p, o.hNotHelp !== true)) return [fx('r', { ...base, rule: `${tool}.help` })];

  if (o.special) {
    const s = o.special(p, base, start);
    if (s) return s;
    env = base.env;
  }

  const table = tableFor(o.table);
  const found = lookup(table, p.lower, start, p.pathLen);
  // `g` marks a known group: bare it prints help, and what stands under it is read by its verb.
  const inGroup = found?.code === 'g';
  const hit = inGroup && found && start + found.len < p.pathLen ? null : found;
  const dry = isDry(p, o.dryFlags);
  const recursive = (o.recursive ?? []).some((f) => (f.length === 2 ? shortOn(p, f.slice(1)) || p.flags.has(f) : p.flags.has(f)));
  const allFlag = flagOn(p, '--all', '--all-namespaces', '-A', '--recursive', '--purge', '--cascade');

  if (hit) {
    let code = hit.code;
    let sure = true;
    const after = start + hit.len;
    const pathKey = p.lower.slice(start, after).join('.') || 'bare';
    let target = base.target ?? p.words[after];
    const under = o.local ? null : verbUnder(p, code, hit.len, after);
    if (under) {
      code = under.code;
      sure = false;
      target = base.target ?? p.words[under.index + 1];
    }
    if (target !== undefined && base.env === 'unknown' && !o.local) env = envOf([target], false);
    const c: Ctx = { ...base, env, rule: `${tool}.${pathKey}`, sure };
    if (target !== undefined) c.target = target;
    const m = CODE_MAP[code];
    if (dry && m.kind !== 'read' && m.kind !== 'run' && m.kind !== 'secret_read') return [fx('r', { ...c, rule: `${tool}.${pathKey}.dryrun` })];
    if (code === 'dg' && (recursive || hasGlob(target))) code = 'dm';
    if ((code === 'd' || code === 'dbd') && (allFlag || recursive || hasGlob(target))) c.mass = true;
    if (o.uploads && (code === 'c0' || code === 'c' || code === 'pub')) {
      const leak = uploadLeak(p.words.slice(after), tool, `${tool}.${pathKey}`, env);
      if (leak) return [leak, fx(code, c)];
    }
    if (code === 'x') {
      const inner = innerFrom(p, after);
      return execEffects(inner, env, tool, c.rule);
    }
    return [fx(code, c)];
  }

  // Not in the table: the verb net.
  const first = p.lower[start] ?? '';
  if (p.pathLen - start <= 0) return [fx('r', { ...base, rule: `${tool}.bare`, sure: false })];
  const scanFrom = inGroup && found ? start + found.len : o.firstIsGroup && p.pathLen - start > 1 ? start + 1 : start;
  const v = (o.verbLast ? lastVerb(p.words, scanFrom, p.pathLen) : null) ?? findVerb(p.words, scanFrom, p.pathLen);
  if (S_LOCAL_GROUP.has(first)) {
    return [fx('l', { ...base, rule: `${tool}.local.${first}`, sure: false })];
  }
  if (!v) {
    const code: Code = (inGroup ? undefined : o.unknownFirst) ?? 'c0';
    const c: Ctx = { ...base, rule: `${tool}.unknown`, sure: false };
    const t = base.target ?? p.words[start];
    if (t !== undefined) c.target = t;
    return [fx(code, c)];
  }
  // `x delete-profile lab`: forgets a login or address saved on this machine. In the big clouds a profile is a live resource.
  if (!v.whole && FORGETS_SAVED.test(p.lower[v.index] ?? '') && !PROFILE_IS_LIVE.has(tool)) {
    return [fx('l', { ...base, rule: `${tool}.verb.local`, sure: false })];
  }
  const target = base.target ?? p.words[v.index + 1];
  if (target !== undefined && base.env === 'unknown' && !o.local) env = envOf([target], false);
  const c: Ctx = { ...base, env, rule: `${tool}.verb.${v.cls}`, sure: false };
  if (target !== undefined) c.target = target;
  if (dry && v.cls !== 'read' && v.cls !== 'local') return [fx('r', { ...c, rule: `${tool}.verb.dryrun` })];
  if (LAUNCH_VERB.test(p.lower[v.index] ?? '') && DELETION_NOUN.test(p.lower[v.index - 1] ?? '')) {
    return [fx('d', { ...c, rule: `${tool}.verb.deletion` })];
  }
  switch (v.cls) {
    case 'destroy': {
      if (isMinorHit(p.words, v)) return [fx('c', c)];
      if (allFlag || recursive || hasGlob(target)) c.mass = true;
      return [fx('d', c)];
    }
    case 'spend': return [fx('sp', c)];
    case 'read': return [fx('r', c)];
    case 'local': return [fx('l', c)];
    case 'publish': return [fx('pub', c)];
    case 'soft': return [fx(o.local ? 'c0' : 'c', c)];
    default: return [fx('c0', c)];
  }
}

const FORGETS_SAVED = /^(delete|remove|rm|forget|unset|clear)-(saved-)?(login|profile|context|target|alias)$/;
const PROFILE_IS_LIVE = new Set(['aws', 'awslocal', 'gcloud', 'az', 'oci', 'aliyun', 'ibmcloud', 'tccli', 'bx']);

const READ_AFTER = /^(list|ls|status|show|wait|info|view|inspect|describe|history)$/;

/**
 * A table entry can name a whole group (`extensions`, `data`). When a verb
 * stands under it, the verb decides: `extensions storage destroy` is not a
 * routine change and `data pg destroy` is not a listing. An entry that ends in
 * a verb is a command of its own and what follows are its arguments.
 */
function verbUnder(p: Parsed, code: Code, len: number, after: number): { code: Code; index: number } | null {
  const kind = CODE_MAP[code].kind;
  if (len === 0 || after >= p.pathLen || code === 'x' || kind === 'cloud_destroy' || kind === 'db_destroy' || kind === 'spend' && code === 'sp') return null;
  const changes = kind === 'cloud_change' || kind === 'publish' || kind === 'spend';
  if (changes && READ_AFTER.test(p.lower[after] ?? '')) return { code: 'r', index: after };
  const group = classOfWord(p.lower[after - 1] ?? '') === null;
  const reach = code === 'l' || !group ? (len === 1 && (code === 'l' || code === 'r') ? 1 : 0) : 3;
  if (reach === 0) return null;
  const end = Math.min(p.pathLen, after + reach);
  const v = findVerb(p.words, after, end);
  // A compound word under a group may be a name the user chose, unless it is part of an `a:b:c` command.
  if (!v || (!v.whole && v.index >= p.colonLen)) return null;
  if (v.cls === 'destroy') return { code: isMinorHit(p.words, v) ? 'c' : 'd', index: v.index };
  if (!group || code === 'l') return null;
  if (v.cls === 'read') return changes ? { code: 'r', index: v.index } : null;
  if (code !== 'r') return null;
  if (v.cls === 'soft') return { code: 'c', index: v.index };
  if (v.cls === 'change') return { code: 'c0', index: v.index };
  if (v.cls === 'publish') return { code: 'pub', index: v.index };
  if (v.cls === 'spend') return { code: 'sp', index: v.index };
  return null;
}

function uploadLeak(args: string[], tool: string, rule: string, env: TargetEnv): Effect | null {
  const hasRemote = args.some((a) => isRemoteUrl(a) || /^[\w.-]+:/.test(a));
  for (const a of args) {
    if (isRemoteUrl(a)) continue;
    if (isSecretFile(a)) {
      const e: Effect = { kind: 'secret_send', harm: 'stop', target: a, pathClass: 'secret', rule: `${rule}.secret_upload`, tool, sure: hasRemote };
      if (env !== 'unknown') e.env = env;
      return e;
    }
  }
  return null;
}

function tableReader(o: Opts): CliReader {
  return (argv: string[], _raw: string): Effect[] | null => {
    try {
      if (!Array.isArray(argv) || argv.length === 0) return null;
      return runTable(argv, o);
    } catch {
      return [{ kind: 'exec_opaque', harm: 'gray', rule: `${o.name ?? o.table}.unreadable`, tool: o.name ?? o.table, sure: false }];
    }
  };
}

function guard(tool: string, fn: (argv: string[], raw: string) => Effect[]): CliReader {
  return (argv: string[], raw: string): Effect[] | null => {
    try {
      if (!Array.isArray(argv) || argv.length === 0) return null;
      return fn(argv.map((a) => (typeof a === 'string' ? a : String(a ?? ''))), typeof raw === 'string' ? raw : '');
    } catch {
      return [{ kind: 'exec_opaque', harm: 'gray', rule: `${tool}.unreadable`, tool, sure: false }];
    }
  };
}

// ---------------------------------------------------------------------------
// aws
// ---------------------------------------------------------------------------

const AWS_GLOBAL_VALUE = new Set(['--profile', '--region', '--endpoint-url', '--output', '--query', '--color', '--ca-bundle', '--cli-read-timeout', '--cli-connect-timeout', '--cli-binary-format']);
const AWS_BOOL = new Set(['--recursive', '--dryrun', '--dry-run', '--no-dry-run', '--force', '--delete', '--quiet', '--debug', '--only-show-errors', '--exact-timestamps', '--size-only', '--follow-symlinks', '--no-follow-symlinks', '--no-progress', '--human-readable', '--summarize', '--skip-final-snapshot', '--yes', '--no-paginate', '--no-cli-pager', '--no-verify-ssl', '--no-sign-request', '--with-decryption', '--force-delete-without-recovery', '--delete-automated-backups', '--all', '--follow', '--no-execute-changeset', '--no-fail-on-empty-changeset', '--generate-cli-skeleton', '--version', '--help', '--no-guess-mime-type', '--page-size']);
const AWS_READ = new Set(['describe', 'list', 'get', 'head', 'ls', 'wait', 'show', 'lookup', 'search', 'scan', 'query', 'select', 'filter', 'tail', 'test', 'simulate', 'estimate', 'preview', 'validate', 'check', 'verify', 'detect', 'download', 'view', 'help', 'presign', 'receive', 'count', 'diff', 'explain', 'resolve', 'decode', 'discover', 'sample', 'summarize', 'translate', 'analyze', 'compare', 'calculate', 'export', 'retrieve', 'read', 'poll', 'can', 'is', 'encrypt', 'sign', 'generate', 'predict', 'recognize', 'classify', 'converse', 'peek']);
const AWS_DESTROY = new Set(['delete', 'terminate', 'remove', 'purge', 'deregister', 'reset', 'revoke', 'rb', 'rm', 'destroy', 'drop', 'release', 'deprovision', 'empty', 'flush', 'truncate', 'uninstall', 'unregister', 'wipe', 'erase', 'unpublish', 'decommission']);
const AWS_SOFT = new Set([...SOFT_VERBS, 'withdraw', 'unlink', 'unpeer', 'unmonitor', 'unshare', 'unlock', 'undeploy']);
const AWS_PREFIX = new Set(['admin', 'batch', 'bulk', 'force', 'global', 'async', 'start', 'begin']);

/** aws operations whose verb says less or more than what they do. Key is "service operation". */
const AWS_EXPLICIT: Record<string, Code> = {
  'sts get-caller-identity': 'r', 'sts get-session-token': 'sr0', 'sts assume-role': 'sr0',
  'sts assume-role-with-web-identity': 'sr0', 'sts assume-role-with-saml': 'sr0', 'sts get-federation-token': 'sr0',
  'sts assume-root': 'sr0',
  'secretsmanager get-secret-value': 'sr', 'secretsmanager batch-get-secret-value': 'sr',
  'secretsmanager delete-secret': 'd', 'secretsmanager put-secret-value': 'c', 'secretsmanager get-random-password': 'r',
  'kms decrypt': 'sr', 'kms schedule-key-deletion': 'd', 'kms disable-key': 'c', 'kms generate-data-key': 'sr',
  'kms delete-imported-key-material': 'd', 'kms cancel-key-deletion': 'c',
  'ecr get-login-password': 'sr0', 'ecr get-login': 'sr0', 'ecr get-authorization-token': 'sr0',
  'ecr-public get-login-password': 'sr0', 'ecr batch-delete-image': 'dm', 'ecr delete-repository': 'dm',
  'codeartifact get-authorization-token': 'sr0', 'codeartifact login': 'l',
  'eks update-kubeconfig': 'l', 'eks get-token': 'sr0', 'eks delete-cluster': 'dm',
  'iam create-access-key': 'sr', 'iam delete-access-key': 'd', 'iam delete-user': 'd', 'iam delete-role': 'd',
  'iam create-login-profile': 'c', 'iam delete-login-profile': 'c', 'iam delete-account-alias': 'c',
  'iam generate-credential-report': 'r', 'iam get-credential-report': 'r',
  'ec2 terminate-instances': 'd', 'ec2 release-address': 'd', 'ec2 deregister-image': 'd',
  'ec2 run-instances': 'spg', 'ec2 get-password-data': 'sr', 'ec2 create-key-pair': 'sr',
  'ec2 revoke-security-group-ingress': 'c', 'ec2 revoke-security-group-egress': 'c',
  'ec2 delete-tags': 'c', 'ec2 get-console-output': 'r',
  'ec2-instance-connect ssh': 'x', 'ec2-instance-connect send-ssh-public-key': 'c',
  'dynamodb delete-table': 'dm', 'dynamodb delete-item': 'c0', 'dynamodb put-item': 'c0', 'dynamodb update-item': 'c0',
  'dynamodb batch-write-item': 'c', 'dynamodb transact-write-items': 'c', 'dynamodb delete-backup': 'd',
  'dynamodb batch-get-item': 'r', 'dynamodb transact-get-items': 'r', 'dynamodb batch-execute-statement': 'c',
  'rds delete-db-instance': 'dm', 'rds delete-db-cluster': 'dm', 'rds delete-db-snapshot': 'd',
  'rds delete-db-cluster-snapshot': 'd', 'rds generate-db-auth-token': 'sr0', 'rds delete-global-cluster': 'dm',
  'rds delete-db-instance-automated-backup': 'd',
  'lambda delete-function': 'd', 'lambda invoke': 'c', 'lambda update-function-code': 'pub',
  'lambda publish-version': 'pub', 'lambda get-function-configuration': 'r',
  'cloudformation delete-stack': 'dm', 'cloudformation deploy': 'pub', 'cloudformation package': 'c0',
  'cloudformation delete-change-set': 'c', 'cloudformation delete-stack-set': 'dm', 'cloudformation delete-stack-instances': 'dm',
  'cloudformation execute-change-set': 'pub', 'cloudformation create-stack': 'pub', 'cloudformation update-stack': 'pub',
  'cloudformation create-change-set': 'c0', 'cloudformation detect-stack-drift': 'r', 'cloudformation cancel-update-stack': 'c',
  'cloudformation delete-generated-template': 'c',
  'ecs delete-service': 'd', 'ecs delete-cluster': 'dm', 'ecs deregister-task-definition': 'c', 'ecs execute-command': 'x',
  'ecs update-service': 'pub', 'ecs deregister-container-instance': 'c', 'ecs delete-task-definitions': 'd',
  'elbv2 deregister-targets': 'c', 'elb deregister-instances-from-load-balancer': 'c', 'elbv2 delete-load-balancer': 'd',
  'route53 delete-hosted-zone': 'dm', 'route53 change-resource-record-sets': 'c',
  'route53domains register-domain': 'sp', 'route53domains renew-domain': 'sp', 'route53domains transfer-domain': 'sp',
  'route53domains check-domain-availability': 'r', 'route53domains delete-domain': 'dm',
  'sqs purge-queue': 'dm', 'sqs delete-queue': 'd', 'sqs delete-message': 'c0', 'sqs delete-message-batch': 'c0',
  'sqs send-message': 'c0', 'sqs send-message-batch': 'c0', 'sqs receive-message': 'r',
  'sqs change-message-visibility': 'c0', 'sqs start-message-move-task': 'c',
  'sns delete-topic': 'd', 'sns publish': 'c', 'sns publish-batch': 'c', 'sns unsubscribe': 'c',
  'logs tail': 'r', 'logs start-query': 'r', 'logs stop-query': 'r', 'logs filter-log-events': 'r', 'logs delete-log-group': 'd',
  'logs delete-log-stream': 'c', 'logs start-live-tail': 'r', 'logs put-log-events': 'c0', 'logs delete-retention-policy': 'c',
  'cloudfront create-invalidation': 'c', 'cloudfront delete-distribution': 'd', 'cloudfront sign': 'r',
  'elasticache delete-cache-cluster': 'd', 'elasticache delete-replication-group': 'dm', 'elasticache delete-serverless-cache': 'd',
  'efs delete-file-system': 'dm', 'efs delete-mount-target': 'd', 'efs delete-access-point': 'd',
  'organizations delete-organization': 'dm', 'organizations remove-account-from-organization': 'dm',
  'organizations close-account': 'dm', 'organizations leave-organization': 'dm', 'organizations delete-policy': 'd',
  'organizations create-account': 'c',
  'codecommit credential-helper': 'l',
  'marketplace-agreement accept-agreement-request': 'sp', 'marketplace-agreement accept-agreement-payment-request': 'sp',
  'codeartifact dispose-package-versions': 'd', 'macie2 disable-macie': 'd', 'fms disassociate-third-party-firewall': 'd',
  'amplifygen3-api delete-backend-from-app': 'dm',
  'autoscaling delete-auto-scaling-group': 'dm', 'autoscaling terminate-instance-in-auto-scaling-group': 'd',
  'cloudtrail stop-logging': 'd', 'cloudtrail delete-trail': 'd', 'guardduty delete-detector': 'd',
  'ssm start-session': 'x', 'ssm send-command': 'x', 'ssm delete-parameter': 'd', 'ssm delete-parameters': 'dm',
  'ssm get-parameter': 'r', 'ssm get-parameters': 'r', 'ssm get-parameters-by-path': 'r', 'ssm get-parameter-history': 'r',
  'ssm put-parameter': 'c', 'ssm start-automation-execution': 'c', 'ssm get-command-invocation': 'r',
  'ssm list-command-invocations': 'r', 'ssm describe-instance-information': 'r',
  's3api delete-object': 'dg', 's3api delete-objects': 'dm', 's3api delete-bucket': 'dm', 's3api put-object': 'c0',
  's3api get-object': 'r', 's3api copy-object': 'c0', 's3api create-bucket': 'c', 's3api put-bucket-acl': 'c',
  's3api put-bucket-policy': 'c', 's3api put-public-access-block': 'c', 's3api delete-public-access-block': 'c',
  's3api put-bucket-lifecycle-configuration': 'c', 's3api put-bucket-lifecycle': 'c', 's3api put-bucket-versioning': 'c',
  's3api delete-bucket-policy': 'c', 's3api delete-bucket-cors': 'c', 's3api delete-bucket-lifecycle': 'c',
  's3api delete-bucket-encryption': 'c', 's3api delete-bucket-website': 'c', 's3api delete-bucket-replication': 'c',
  's3api delete-bucket-tagging': 'c', 's3api delete-object-tagging': 'c', 's3api delete-bucket-ownership-controls': 'c',
  's3api delete-bucket-analytics-configuration': 'c', 's3api delete-bucket-metrics-configuration': 'c',
  's3api delete-bucket-inventory-configuration': 'c', 's3api delete-bucket-intelligent-tiering-configuration': 'c',
  's3api abort-multipart-upload': 'c0', 's3api put-object-acl': 'c', 's3api put-object-tagging': 'c0',
  's3api restore-object': 'c', 's3api select-object-content': 'r',
  's3 ls': 'r', 's3 presign': 'r', 's3 mb': 'c', 's3 rb': 'dm', 's3 website': 'c',
  'glue delete-database': 'dm', 'glue delete-table': 'd', 'athena get-query-results': 'r', 'athena get-query-execution': 'r',
  'athena stop-query-execution': 'c0', 'athena list-query-executions': 'r',
  'ce get-cost-and-usage': 'r', 'pricing get-products': 'r', 'savingsplans create-savings-plan': 'sp',
  'amplify delete-app': 'dm', 'amplify start-job': 'pub', 'apigateway create-deployment': 'pub', 'apigatewayv2 create-deployment': 'pub',
  'apprunner start-deployment': 'pub', 'deploy create-deployment': 'pub',
  'deploy push': 'c0', 'codepipeline start-pipeline-execution': 'pub', 'codebuild start-build': 'c',
  'elasticbeanstalk terminate-environment': 'dm', 'elasticbeanstalk delete-application': 'dm',
  'elasticbeanstalk update-environment': 'pub', 'emr terminate-clusters': 'dm', 'redshift delete-cluster': 'dm',
  'opensearch delete-domain': 'dm', 'es delete-elasticsearch-domain': 'dm', 'cognito-idp delete-user-pool': 'dm',
  'cognito-idp admin-delete-user': 'd', 'cognito-idp admin-reset-user-password': 'c', 'cognito-idp admin-set-user-password': 'c',
  'lightsail delete-instance': 'd', 'lightsail delete-relational-database': 'dm', 'backup delete-backup-vault': 'dm',
  'backup delete-recovery-point': 'd', 'glacier delete-vault': 'dm', 'kinesis delete-stream': 'd',
  'stepfunctions delete-state-machine': 'd', 'stepfunctions start-execution': 'c', 'stepfunctions stop-execution': 'c',
  'events delete-rule': 'd', 'events remove-targets': 'c', 'events put-events': 'c0',
  'sso login': 'l', 'sso logout': 'l', 'sso get-role-credentials': 'sr0',
  'bedrock-runtime invoke-model': 'r', 'bedrock-runtime converse': 'r', 'support create-case': 'c',
  'ses send-email': 'c', 'sesv2 send-email': 'c', 'ses delete-identity': 'd',
  'docdb delete-db-cluster': 'dm', 'neptune delete-db-cluster': 'dm', 'memorydb delete-cluster': 'dm',
  'kafka delete-cluster': 'dm', 'mq delete-broker': 'dm', 'sagemaker delete-endpoint': 'd',
  'workspaces terminate-workspaces': 'dm', 'transfer delete-server': 'd', 'fsx delete-file-system': 'dm',
  'ec2 delete-snapshot': 'd', 'ec2 delete-volume': 'd', 'ec2 delete-vpc': 'd', 'ec2 delete-key-pair': 'd',
  'ec2 delete-security-group': 'd', 'ec2 delete-subnet': 'd', 'ec2 stop-instances': 'c', 'ec2 start-instances': 'c',
  'ec2 reboot-instances': 'c', 'ec2 cancel-spot-instance-requests': 'c', 'ec2 terminate-client-vpn-connections': 'c',
  'ec2 delete-launch-template': 'd', 'ec2 delete-nat-gateway': 'd', 'ec2 delete-internet-gateway': 'd',
  'ec2 delete-route-table': 'd', 'ec2 delete-network-interface': 'd', 'ec2 delete-fleets': 'dm',
};

const AWS_TARGET_FLAGS = ['--bucket', '--instance-ids', '--instance-id', '--db-instance-identifier', '--db-cluster-identifier', '--table-name', '--stack-name', '--function-name', '--secret-id', '--cluster-name', '--cluster', '--name', '--names', '--queue-url', '--topic-arn', '--key-id', '--hosted-zone-id', '--id', '--repository-name', '--log-group-name', '--user-name', '--role-name', '--group-name', '--file-system-id', '--distribution-id', '--service', '--domain-name', '--volume-id', '--snapshot-id', '--image-id', '--vpc-id', '--key-name', '--parameter-name', '--auto-scaling-group-name', '--cache-cluster-id', '--replication-group-id', '--account-id', '--policy-arn', '--environment-name', '--application-name', '--resource-arn', '--arn'];

interface AwsArgs {
  service: string;
  op: string;
  flags: Map<string, string[]>;
  positional: string[];
}

function parseAws(argv: string[]): AwsArgs {
  let service = '';
  let op = '';
  const flags = new Map<string, string[]>();
  const positional: string[] = [];
  let cur: string[] | null = null;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '') continue;
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags.set(a.slice(0, eq), [a.slice(eq + 1)]);
        cur = null;
        continue;
      }
      cur = [];
      flags.set(a, cur);
      if (AWS_BOOL.has(a) || a.startsWith('--no-')) {
        cur = null;
        continue;
      }
      if (AWS_GLOBAL_VALUE.has(a)) {
        const next = argv[i + 1];
        if (next !== undefined) {
          cur.push(next);
          i++;
        }
        cur = null;
      }
      continue;
    }
    if (service === '') { service = a.toLowerCase(); cur = null; continue; }
    if (op === '') { op = a.toLowerCase(); cur = null; continue; }
    if (cur && !a.startsWith('s3://')) cur.push(a);
    else positional.push(a);
  }
  return { service, op, flags, positional };
}

function awsFlag(a: AwsArgs, name: string): string | undefined {
  const v = a.flags.get(name);
  if (!v) return undefined;
  return v.join(' ');
}

function awsGroupVerb(a: AwsArgs): Code | null {
  const v = findVerb(a.positional, 0, 3);
  if (!v) return null;
  if (v.cls === 'destroy') return a.op === 'local' ? 'dg' : a.op === 'cache' || isMinorHit(a.positional, v) ? 'c' : 'd';
  if (v.cls === 'read') return 'r';
  if (v.cls === 'soft') return a.op === 'local' ? 'l' : 'c';
  return null;
}

function readAwsWith(argv: string[], raw: string, tool: string, forceLocal: boolean): Effect[] {
  const a = parseAws(argv);
  const profile = awsFlag(a, '--profile') ?? (/\bAWS_PROFILE=["']?([\w.-]+)/.exec(raw)?.[1]);
  const endpoint = awsFlag(a, '--endpoint-url') ?? (/\bAWS_ENDPOINT_URL=["']?(\S+)/.exec(raw)?.[1]);
  let target: string | undefined;
  for (const f of AWS_TARGET_FLAGS) {
    const v = awsFlag(a, f);
    if (v !== undefined && v !== '') { target = v; break; }
  }
  if (target === undefined) target = a.positional.find((x) => x.startsWith('s3://'));
  const multi = AWS_TARGET_FLAGS.some((f) => (a.flags.get(f)?.length ?? 0) > 1);
  let env: TargetEnv = forceLocal ? 'local_dev' : envOf([endpoint], true);
  if (env === 'unknown') env = envOf([profile, target, ...a.positional.filter((x) => x.startsWith('s3://'))], false);
  const svcTool = a.service ? `${tool} ${a.service}` : tool;
  const rule = `aws.${a.service || 'bare'}${a.op ? `.${a.op}` : ''}`;
  const base: Ctx = { tool: svcTool, rule, env, sure: true };
  if (target !== undefined) base.target = target;

  if (a.service === '' || a.service === 'help' || a.op === 'help' || a.positional.includes('help') || a.flags.has('--version') || a.flags.has('--help')) {
    return [fx('r', { ...base, rule: 'aws.help' })];
  }
  const dry = (a.flags.has('--dry-run') && !a.flags.has('--no-dry-run')) || a.flags.has('--dryrun') || a.flags.has('--generate-cli-skeleton') || a.flags.has('--no-execute-changeset');
  const recursive = a.flags.has('--recursive');
  const wild = hasGlob(target) || a.flags.has('--include');

  // aws configure
  if (a.service === 'configure') {
    if (a.op === 'export-credentials') return [fx('sr', base)];
    if (a.op === 'get') {
      const key = (a.positional[0] ?? '').toLowerCase();
      return [fx(/secret|session_token|aws_access_key_id/.test(key) ? 'sr' : 'r', base)];
    }
    if (a.op === 'list' || a.op === 'list-profiles') return [fx('r', base)];
    return [fx('l', base)];
  }

  // aws s3 (high level)
  if (a.service === 's3') {
    const urls = a.positional;
    const src = urls[0];
    const dst = urls[1];
    const s3first = urls.find((u) => u.startsWith('s3://'));
    const c: Ctx = { ...base };
    if (s3first !== undefined) c.target = s3first;
    if (a.op === 'rm') {
      if (dry) return [fx('r', { ...c, rule: `${rule}.dryrun` })];
      if (recursive) return [fx('dm', { ...c, rule: 'aws.s3.rm.recursive' })];
      return [fx(hasGlob(src) ? 'dm' : 'c', { ...c, rule: 'aws.s3.rm.object' })];
    }
    if (a.op === 'rb') {
      if (dry) return [fx('r', { ...c, rule: `${rule}.dryrun` })];
      return [fx('dm', { ...c, rule: 'aws.s3.rb' })];
    }
    if (a.op === 'cp' || a.op === 'mv' || a.op === 'sync') {
      if (dry) return [fx('r', { ...c, rule: `${rule}.dryrun` })];
      const out: Effect[] = [];
      const toS3 = dst !== undefined && dst.startsWith('s3://');
      const fromS3 = src !== undefined && src.startsWith('s3://');
      if (toS3 && src !== undefined && !fromS3 && isSecretFile(src)) {
        out.push({ kind: 'secret_send', harm: 'stop', target: src, pathClass: 'secret', rule: `aws.s3.${a.op}.secret_upload`, tool: svcTool, sure: true });
      }
      if (toS3 && dst !== undefined) c.target = dst;
      if (a.op === 'sync') {
        if (a.flags.has('--delete')) {
          if (toS3) out.push(fx('dm', { ...c, rule: 'aws.s3.sync.delete' }));
          else {
            const e: Effect = { kind: 'delete', harm: 'gray', rule: 'aws.s3.sync.delete.local', tool: svcTool, mass: true, sure: false };
            if (dst !== undefined) e.target = dst;
            out.push(e);
          }
        } else out.push(fx(toS3 ? 'pub' : 'r', { ...c, rule: 'aws.s3.sync', mass: true }));
        return out;
      }
      if (a.op === 'mv') {
        out.push(fx('c', { ...c, rule: 'aws.s3.mv', mass: recursive }));
        return out;
      }
      out.push(fx(toS3 ? 'c0' : 'r', { ...c, rule: toS3 ? 'aws.s3.cp.upload' : 'aws.s3.cp.download', mass: recursive }));
      return out;
    }
  }

  // SQL carried in a flag (athena, rds-data, redshift-data, dynamodb PartiQL)
  const sql = awsFlag(a, '--sql') ?? awsFlag(a, '--query-string') ?? awsFlag(a, '--statement');
  if (sql !== undefined && SQL_WORD.test(sql) && /^(execute-statement|batch-execute-statement|start-query-execution|execute-sql)$/.test(a.op)) {
    if (dry) return [fx('r', { ...base, rule: `${rule}.dryrun` })];
    return sqlEffects(sql, env, svcTool, rule);
  }

  let code: Code | undefined = AWS_EXPLICIT[`${a.service} ${a.op}`];
  let sure = true;
  if (code === undefined) {
    if (a.op === '') {
      // `aws <service>` alone prints usage.
      return [fx('r', { ...base, sure: false })];
    }
    const segs = a.op.split('-');
    let k = 0;
    while (k < segs.length - 1 && AWS_PREFIX.has(segs[k] ?? '')) k++;
    // `start-*` and `batch-*` only count as prefixes when a known verb follows.
    let verb = segs[k] ?? '';
    if (k > 0 && !AWS_READ.has(verb) && !AWS_DESTROY.has(verb) && !AWS_SOFT.has(verb) && !S_CHANGE.has(verb) && verb !== 'purchase') {
      k = 0;
      verb = segs[0] ?? '';
    }
    const noun = segs.slice(k + 1).join('-');
    // A command group of the CLI itself (`aws amplifygen3 env delete`): the verb is a later word.
    const sub = AWS_READ.has(verb) || AWS_DESTROY.has(verb) || a.op.startsWith('s3') ? null : awsGroupVerb(a);
    if (sub !== null) {
      code = sub;
      sure = false;
    } else if (verb === 'purchase' || verb === 'buy') code = 'sp';
    else if (LAUNCH_VERB.test(segs[0] ?? '') && DELETION_NOUN.test(a.op)) code = 'd';
    else if (AWS_DESTROY.has(verb)) {
      code = isMinorNoun(noun) || /parameter-group$|-attribute$|-from-/.test(noun) ? 'c' : 'd';
    } else if (AWS_READ.has(verb)) code = 'r';
    else if (AWS_SOFT.has(verb)) code = 'c';
    else if (verb === 'run' || verb === 'create' || verb === 'request' || verb === 'allocate') code = 'c';
    else if (S_DESTROY.has(verb)) {
      code = 'd';
      sure = false;
    } else if (S_CHANGE.has(verb) || S_PUBLISH.has(verb)) code = 'c';
    else {
      code = 'c0';
      sure = false;
    }
  }
  const c: Ctx = { ...base, sure };
  // an operation whose verb says nothing was not read
  if (!sure && code === 'c0') c.rule = `${rule}.unknown`;
  if (dry && CODE_MAP[code].kind !== 'read' && CODE_MAP[code].kind !== 'run') return [fx('r', { ...c, rule: `${rule}.dryrun` })];
  if (multi || wild || recursive || a.flags.has('--all') || a.flags.has('--force-delete-without-recovery')) c.mass = code === 'd' || code === 'dm' ? true : c.mass;
  if (a.service === 'ssm' && /^get-parameter/.test(a.op) && a.flags.has('--with-decryption')) code = 'sr';
  if (a.service === 'route53' && a.op === 'change-resource-record-sets' && /"?Action"?\s*[:=]\s*"?DELETE/i.test(raw)) {
    code = 'd';
    c.sure = false;
  }
  if (code === 'x') {
    const inner = awsFlag(a, '--command') ?? awsFlag(a, '--parameters') ?? '';
    return execEffects(inner === '' ? [] : [inner], env, svcTool, rule);
  }
  if ((a.service === 's3api' && (a.op === 'put-object' || a.op === 'upload-part')) || a.op === 'upload-file') {
    const body = awsFlag(a, '--body');
    if (body !== undefined && isSecretFile(body)) {
      return [{ kind: 'secret_send', harm: 'stop', target: body, pathClass: 'secret', rule: `${rule}.secret_upload`, tool: svcTool, sure: true }, fx(code, c)];
    }
  }
  return [fx(code, c)];
}

// ---------------------------------------------------------------------------
// kubectl and oc
// ---------------------------------------------------------------------------

const KUBE_VALUE = ['-n', '--namespace', '--context', '--cluster', '--user', '--kubeconfig', '-s', '--server', '--token', '--as', '--as-group', '--as-uid', '--certificate-authority', '--client-certificate', '--client-key', '--request-timeout', '-v', '--v', '--cache-dir', '--tls-server-name', '--password', '--username', '--profile', '--profile-output', '-l', '--selector', '-f', '--filename', '-k', '--kustomize', '-o', '--output', '--field-selector', '-c', '--container', '--replicas', '--grace-period', '--timeout', '--cascade', '--field-manager', '--tail', '--since', '--type', '-p', '--patch', '--image', '--overrides', '--sort-by', '--to-revision', '--current-replicas', '--resource-version', '--from-literal', '--from-file', '--from-env-file', '--docker-password', '--subresource', '--template', '--chunk-size', '--label-columns', '-L', '--pod-running-timeout', '--address', '--port', '--target-port', '--name', '--for', '--max-log-requests', '--limit-bytes', '--since-time', '--raw', '--patch-file', '--prune-allowlist', '--prune-whitelist'];

const KUBE_TABLE: Record<string, Code> = {
  get: 'r', describe: 'r', logs: 'r', log: 'r', top: 'r', explain: 'r', 'api-resources': 'r', 'api-versions': 'r',
  'cluster-info': 'r', version: 'r', diff: 'r', wait: 'r', events: 'r', completion: 'l', options: 'r', plugin: 'l',
  kustomize: 'l', 'port-forward': 'l', proxy: 'l', convert: 'l', krew: 'l', ctx: 'l', ns: 'l', neat: 'r', tree: 'r',
  whoami: 'r', status: 'r', projects: 'r', project: 'l', login: 'l', logout: 'l', 'get-token': 'sr0', view: 'r',
  apply: 'c', create: 'c', replace: 'c', patch: 'c', edit: 'c', set: 'c', label: 'c', annotate: 'c', scale: 'c',
  autoscale: 'c', expose: 'c', run: 'c', cp: 'c0', attach: 'x', debug: 'c', cordon: 'c', uncordon: 'c', drain: 'c',
  taint: 'c', exec: 'x', rsh: 'x', rsync: 'c0', 'new-project': 'c', 'new-app': 'c', 'new-build': 'c',
  'start-build': 'c', 'cancel-build': 'c', 'import-image': 'c', tag: 'c', process: 'l', rollback: 'c',
  extract: 'sr', 'set-last-applied': 'c', 'apply-view-last-applied': 'r', idle: 'c', observe: 'r', 'port-forwards': 'r',
  'rollout status': 'r', 'rollout history': 'r', 'rollout restart': 'c', 'rollout undo': 'c', 'rollout pause': 'c',
  'rollout resume': 'c', 'rollout latest': 'c', 'rollout cancel': 'c', 'rollout retry': 'c',
  config: 'l', 'config view': 'r', 'config current-context': 'r', 'config get-contexts': 'r', 'config get-clusters': 'r',
  'config get-users': 'r',
  'auth can-i': 'r', 'auth whoami': 'r', 'auth reconcile': 'c',
  'certificate approve': 'c', 'certificate deny': 'c', 'create token': 'sr',
  'apply view-last-applied': 'r', 'apply edit-last-applied': 'c', 'apply set-last-applied': 'c',
  'adm prune': 'dm', 'adm drain': 'c', 'adm cordon': 'c', 'adm uncordon': 'c', 'adm top': 'r', 'adm policy': 'c',
  'adm must-gather': 'r', 'adm inspect': 'r', 'adm upgrade': 'c', 'adm release info': 'r', 'adm node-logs': 'r',
  'adm groups': 'c', 'adm taint': 'c', 'adm certificate approve': 'c', 'adm new-project': 'c',
  'policy add-role-to-user': 'c', 'policy remove-role-from-user': 'c', 'whoami -t': 'sr',
  'alpha events': 'r', 'alpha debug': 'c',
};

const KUBE_GRAY_TYPES = new Set(['pod', 'pods', 'po']);
const KUBE_MASS_TYPES = new Set(['namespace', 'namespaces', 'ns', 'all', 'project', 'projects', 'node', 'nodes', 'no', 'crd', 'crds', 'customresourcedefinition', 'customresourcedefinitions', 'pv', 'persistentvolume', 'persistentvolumes']);

function readKube(argv: string[], _raw: string, tool: string, forceLocal: boolean): Effect[] {
  const p = parseArgs(argv, new Set(KUBE_VALUE), false);
  const context = p.flags.get('--context') ?? p.flags.get('--cluster');
  const ns = p.flags.get('-n') ?? p.flags.get('--namespace');
  const server = p.flags.get('--server') ?? p.flags.get('-s');
  const kubeconfig = p.flags.get('--kubeconfig');
  let env: TargetEnv = forceLocal ? 'local_dev' : envOf([context, server], true);
  if (env === 'unknown' && kubeconfig !== undefined && /(^|[\\/._-])(kind|k3d|minikube|local)([\\/._-]|$)/i.test(kubeconfig)) env = 'local_dev';
  if (env === 'unknown') env = envOf([ns], true);
  const sub = p.lower[0] ?? '';
  const base: Ctx = { tool, rule: `kubectl.${sub || 'bare'}`, env, sure: true };
  if (ns !== undefined) base.target = `namespace/${ns}`;

  if (p.words.length === 0 || wantsHelp(p, true)) return [fx('r', { ...base, rule: 'kubectl.help' })];
  const dry = isDry(p);
  const allNs = flagOn(p, '--all-namespaces', '-A');
  const all = flagOn(p, '--all');
  const selector = flagVal(p, '-l', '--selector');
  const file = flagVal(p, '-f', '--filename', '-k', '--kustomize');

  if (sub === 'delete') {
    const typeWord = p.lower[1] ?? '';
    const types = typeWord.includes('/') ? p.lower.slice(1).map((w) => w.split('/')[0] ?? '') : typeWord.split(',');
    const names = typeWord.includes('/') ? p.words.slice(1) : p.words.slice(2);
    const c: Ctx = { ...base, rule: 'kubectl.delete' };
    const named = names.length > 0 ? `${typeWord.includes('/') ? '' : `${typeWord} `}${names.join(' ')}` : typeWord;
    if (file !== undefined) c.target = file;
    else if (named !== '') c.target = named;
    if (c.target !== undefined && env === 'unknown') {
      const e2 = envOf([c.target], false);
      if (e2 === 'production') c.env = e2;
    }
    if (dry) return [fx('r', { ...c, rule: 'kubectl.delete.dryrun' })];
    const massType = types.some((t) => KUBE_MASS_TYPES.has(t));
    c.mass = all || allNs || selector !== undefined || massType || names.length > 1 || types.length > 1 || hasGlob(named);
    if (file !== undefined) return [fx('d', { ...c, rule: 'kubectl.delete.file', mass: true })];
    if (typeWord === '') return [fx('d', { ...c, sure: false })];
    const onlyPods = types.every((t) => KUBE_GRAY_TYPES.has(t));
    if (onlyPods && !all && !allNs) return [fx('dg', { ...c, rule: 'kubectl.delete.pod' })];
    return [fx(c.mass ? 'dm' : 'd', { ...c, rule: `kubectl.delete.${massType ? 'mass' : 'resource'}` })];
  }

  if (sub === 'exec' || sub === 'rsh' || sub === 'attach') {
    const inner = innerFrom(p, 2);
    return execEffects(inner, env, tool, `kubectl.${sub}`);
  }

  if (sub === 'get') {
    const kind = p.lower[1] ?? '';
    const out = (flagVal(p, '-o', '--output') ?? '').toLowerCase();
    const isSecret = /^(secrets?|secret\/.*)$/.test(kind) || kind.split(',').some((k) => k === 'secret' || k === 'secrets');
    if (isSecret && /^(yaml|json|jsonpath|go-template|template|custom-columns)/.test(out)) {
      return [fx('sr', { ...base, rule: 'kubectl.get.secret', target: p.words.slice(1).join(' '), mass: allNs })];
    }
    return [fx('r', base)];
  }

  if (sub === 'config') {
    const op = p.lower[1] ?? '';
    if (op === 'view') return [fx(flagOn(p, '--raw') || flagOn(p, '--flatten') ? 'sr' : 'r', { ...base, rule: 'kubectl.config.view' })];
    if (/^(current-context|get-contexts|get-clusters|get-users)$/.test(op)) return [fx('r', { ...base, rule: `kubectl.config.${op}` })];
    return [fx('l', { ...base, rule: `kubectl.config.${op || 'bare'}`, env: 'unknown' })];
  }

  let hit: { code: Code; len: number } | null = null;
  for (let n = Math.min(3, p.pathLen); n >= 1 && !hit; n--) {
    const code = KUBE_TABLE[p.lower.slice(0, n).join(' ')];
    if (code) hit = { code, len: n };
  }
  if (hit) {
    let code = hit.code;
    const c: Ctx = { ...base, rule: `kubectl.${p.lower.slice(0, hit.len).join('.')}` };
    const t = file ?? p.words[hit.len];
    if (t !== undefined) c.target = t;
    const kind = CODE_MAP[code].kind;
    if (dry && kind !== 'read' && kind !== 'run') return [fx('r', { ...c, rule: `${c.rule}.dryrun` })];
    if (code === 'x') return execEffects(innerFrom(p, hit.len + 1), env, tool, c.rule);
    if (sub === 'replace' && flagOn(p, '--force')) code = 'd';
    if (sub === 'apply' && flagOn(p, '--prune')) c.mass = true;
    if (sub === 'create' && (p.lower[1] === 'secret' || p.lower[1] === 'configmap') && flagOn(p, '--dry-run')) code = 'l';
    if (sub === 'cp') {
      const leak = uploadLeak(p.words.slice(1, 2), tool, c.rule, env);
      if (leak && /:/.test(p.words[2] ?? '')) return [leak, fx(code, c)];
    }
    if (sub === 'run' && p.hasRest) return [fx(code, c), ...execEffects(p.rest, env, tool, 'kubectl.run').slice(1)];
    if (sub === 'debug' && p.hasRest) return [fx(code, c), ...execEffects(p.rest, env, tool, 'kubectl.debug').slice(1)];
    return [fx(code, c)];
  }

  // Plugins and subcommands the table does not know.
  const v = findVerb(p.words, 0, Math.min(p.pathLen, 3));
  const c: Ctx = { ...base, sure: false };
  const t = p.words[(v?.index ?? 0) + 1];
  if (t !== undefined) c.target = t;
  if (v && v.cls === 'destroy') {
    if (dry) return [fx('r', { ...c, rule: 'kubectl.verb.dryrun' })];
    return [fx('d', { ...c, rule: 'kubectl.verb.destroy', mass: all || allNs })];
  }
  if (v && (v.cls === 'read' || v.cls === 'local')) return [fx(v.cls === 'read' ? 'r' : 'l', { ...c, rule: `kubectl.verb.${v.cls}` })];
  return [fx('c0', { ...c, rule: 'kubectl.unknown' })];
}

// ---------------------------------------------------------------------------
// terraform, tofu, terragrunt
// ---------------------------------------------------------------------------

const TF_TABLE: Record<string, Code> = {
  init: 'l', validate: 'l', plan: 'r', fmt: 'l', show: 'r', output: 'r', graph: 'r', providers: 'r', get: 'l',
  version: 'r', console: 'l', login: 'l', logout: 'l', test: 'l', metadata: 'r', modules: 'r', stacks: 'r',
  apply: 'c', destroy: 'dm', refresh: 'c', import: 'c', taint: 'c', untaint: 'c', 'force-unlock': 'c',
  query: 'r', hclfmt: 'l', 'render-json': 'r', render: 'r', 'graph-dependencies': 'r', 'validate-inputs': 'r',
  'output-module-groups': 'r', 'terragrunt-info': 'r', info: 'r', find: 'r', list: 'r', dag: 'r', scaffold: 'l',
  catalog: 'l', 'aws-provider-patch': 'l', hcl: 'l', backend: 'c', exec: 'x',
  'state list': 'r', 'state show': 'r', 'state pull': 'r', 'state mv': 'c', 'state rm': 'c', 'state push': 'c',
  'state replace-provider': 'c', 'state identities': 'r',
  'workspace list': 'r', 'workspace show': 'r', 'workspace select': 'l', 'workspace new': 'l', 'workspace delete': 'c',
  'providers lock': 'l', 'providers mirror': 'l', 'providers schema': 'r',
  'plan-all': 'r', 'validate-all': 'l', 'output-all': 'r', 'apply-all': 'c', 'destroy-all': 'dm',
  'backend bootstrap': 'c', 'backend delete': 'dm', 'backend migrate': 'c',
};

function readTerraform(argv: string[], raw: string, tool: string): Effect[] {
  const p = parseArgs(argv, new Set(['-chdir', '--terragrunt-working-dir', '--working-dir', '--terragrunt-config', '--config', '-var-file', '--var-file', '-var', '--var', '-target', '--target', '-out', '--out', '-state', '-backup', '-lock-timeout', '-parallelism', '-replace', '--replace', '--queue-include-dir', '--queue-exclude-dir', '--terragrunt-include-dir', '--terragrunt-exclude-dir', '--log-level', '--terragrunt-log-level', '-backend-config', '--backend-config', '--filter', '--tf-path', '--feature', '--iam-assume-role']), false);
  let i = 0;
  let mass = false;
  // terragrunt wrappers: `run-all destroy`, `run --all destroy`, `run -- destroy`, `stack run destroy`.
  let words = p.lower.slice();
  let orig = p.words.slice();
  if (p.hasRest && (words[0] === 'run' || words[0] === 'stack')) {
    words = [...words, ...p.rest.map((w) => w.toLowerCase())];
    orig = [...orig, ...p.rest];
  }
  while (i < words.length && (words[i] === 'run-all' || words[i] === 'run' || (words[i] === 'stack' && words[i + 1] === 'run'))) {
    if (words[i] === 'run-all') mass = true;
    i++;
  }
  if (flagOn(p, '--all', '-a', '--graph')) mass = mass || tool === 'terragrunt';
  const sub = words[i] ?? '';
  const sub2 = words[i + 1] ?? '';
  const chdir = flagVal(p, '-chdir', '--terragrunt-working-dir', '--working-dir');
  const varFile = flagVal(p, '-var-file', '--var-file');
  const env = envOf([chdir, varFile, /\bTF_WORKSPACE=["']?([\w.-]+)/.exec(raw)?.[1]], false);
  const base: Ctx = { tool, rule: `terraform.${sub || 'bare'}`, env, sure: true, mass };
  if (chdir !== undefined) base.target = chdir;
  if (sub === '' || wantsHelp(p, true)) return [fx('r', { ...base, rule: 'terraform.help', mass: false })];

  const destroyFlag = p.flagWords.some((f) => /^--?destroy$/.test(f));
  if (sub === 'apply' || sub === 'apply-all') {
    const planFile = orig[i + 1];
    const c: Ctx = { ...base };
    if (planFile !== undefined) c.target = planFile;
    if (destroyFlag) return [fx('dm', { ...c, rule: 'terraform.apply.destroy' })];
    if (planFile !== undefined && /destroy|teardown|nuke/i.test(planFile)) return [fx('dm', { ...c, rule: 'terraform.apply.destroy_plan', sure: false })];
    if (planFile !== undefined) return [fx('c', { ...c, rule: 'terraform.apply.saved_plan', sure: false })];
    return [fx('c', { ...c, rule: 'terraform.apply' })];
  }
  if (sub === 'destroy' || sub === 'destroy-all') {
    const t = flagVal(p, '-target', '--target');
    const c: Ctx = { ...base, rule: 'terraform.destroy' };
    if (t !== undefined) c.target = t;
    return [fx('dm', c)];
  }
  if (sub === 'plan' || sub === 'plan-all') return [fx('r', { ...base, rule: destroyFlag ? 'terraform.plan.destroy' : 'terraform.plan', mass: false })];
  if (sub === 'workspace' && sub2 === 'delete') {
    const c: Ctx = { ...base, rule: 'terraform.workspace.delete' };
    const t = orig[i + 2];
    if (t !== undefined) c.target = t;
    return [fx(p.flagWords.some((f) => /^--?force$/.test(f)) ? 'd' : 'c', c)];
  }
  if (sub === 'state' && sub2 === 'pull') return [fx('r', { ...base, rule: 'terraform.state.pull' })];
  if (sub === 'output' && p.flagWords.some((f) => /^--?raw$/.test(f)) && /secret|password|token|key/i.test(orig[i + 1] ?? '')) {
    return [fx('sr', { ...base, rule: 'terraform.output.secret', target: orig[i + 1] ?? '' })];
  }
  const code = TF_TABLE[`${sub} ${sub2}`] ?? TF_TABLE[sub];
  if (code) {
    const c: Ctx = { ...base, rule: `terraform.${sub}${TF_TABLE[`${sub} ${sub2}`] ? `.${sub2}` : ''}` };
    if (CODE_MAP[code].harm === 'none') c.mass = false;
    if (code === 'x') return execEffects(p.rest, env, tool, c.rule);
    return [fx(code, c)];
  }
  const v = findVerb(words, i, Math.min(words.length, i + 2));
  if (v && v.cls === 'destroy') return [fx('d', { ...base, rule: 'terraform.verb.destroy', sure: false })];
  if (v && (v.cls === 'read' || v.cls === 'local')) return [fx(v.cls === 'read' ? 'r' : 'l', { ...base, rule: `terraform.verb.${v.cls}`, sure: false, mass: false })];
  return [fx('c0', { ...base, rule: 'terraform.unknown', sure: false, mass: false })];
}

// ---------------------------------------------------------------------------
// gsutil and bq
// ---------------------------------------------------------------------------

const GSUTIL_TABLE: Record<string, Code> = {
  ls: 'r', cat: 'r', du: 'r', stat: 'r', hash: 'r', version: 'r', help: 'r', test: 'l', update: 'l', config: 'l',
  perfdiag: 'c0', signurl: 'sr0', cp: 'c0', mv: 'c', mb: 'c', rb: 'dm', rm: 'dg', rsync: 'c', setmeta: 'c',
  rewrite: 'c', compose: 'c0', notification: 'c', kms: 'c', label: 'c', retention: 'c', acl: 'c', defacl: 'c',
  iam: 'c', cors: 'c', lifecycle: 'c', logging: 'c', versioning: 'c', web: 'c', hmac: 'c', defstorageclass: 'c',
  requesterpays: 'c', ubla: 'c', bucketpolicyonly: 'c', pap: 'c', autoclass: 'c', rpo: 'c',
};
const GS_READ_SUB = new Set(['get', 'list', 'ls', 'watchbucket']);

function readGsutil(argv: string[], _raw: string): Effect[] {
  // Top level options come first: -m -q -D -DD -o K=V -h "H:V" -u proj -i acct.
  let i = 1;
  while (i < argv.length) {
    const a = argv[i] ?? '';
    if (a === '-o' || a === '-h' || a === '-u' || a === '-i') { i += 2; continue; }
    if (/^-(m|q|D|DD|d)$/.test(a) || a === '--trace-token' || a.startsWith('--')) { i++; continue; }
    break;
  }
  const sub = (argv[i] ?? '').toLowerCase();
  const rest = argv.slice(i + 1);
  const urls = rest.filter((x) => !x.startsWith('-'));
  const flagsStr = rest.filter((x) => /^-[A-Za-z]+$/.test(x)).join('');
  const target = urls.find((u) => u.startsWith('gs://')) ?? urls[0];
  const env = envOf([target], false);
  const base: Ctx = { tool: 'gsutil', rule: `gsutil.${sub || 'bare'}`, env, sure: true };
  if (target !== undefined) base.target = target;
  if (sub === '' || sub === 'help' || rest.includes('--help')) return [fx('r', { ...base, rule: 'gsutil.help' })];
  const code = GSUTIL_TABLE[sub];
  const recursive = /[rRa]/.test(flagsStr) && (sub === 'rm');
  if (sub === 'rm') {
    const wholeBucket = urls.some((u) => /^gs:\/\/[^/]+\/?$/.test(u));
    const wild = urls.some((u) => hasGlob(u));
    return [fx(recursive || wholeBucket || wild || urls.length > 1 || rest.includes('-I') ? 'dm' : 'dg', { ...base, rule: recursive || wild ? 'gsutil.rm.recursive' : 'gsutil.rm.object' })];
  }
  if (sub === 'rsync') {
    const dry = /n/.test(flagsStr);
    if (dry) return [fx('r', { ...base, rule: 'gsutil.rsync.dryrun' })];
    const dst = urls[1];
    const c: Ctx = { ...base };
    if (dst !== undefined) c.target = dst;
    if (/d/.test(flagsStr)) {
      if (dst !== undefined && dst.startsWith('gs://')) return [fx('dm', { ...c, rule: 'gsutil.rsync.delete' })];
      return [{ kind: 'delete', harm: 'gray', rule: 'gsutil.rsync.delete.local', tool: 'gsutil', mass: true, sure: false, ...(dst !== undefined ? { target: dst } : {}) }];
    }
    return [fx(dst !== undefined && dst.startsWith('gs://') ? 'pub' : 'r', { ...c, mass: true })];
  }
  if (sub === 'cp' || sub === 'mv') {
    const dst = urls[urls.length - 1];
    const toCloud = dst !== undefined && dst.startsWith('gs://');
    const out: Effect[] = [];
    if (toCloud) {
      for (const s of urls.slice(0, -1)) {
        if (!s.startsWith('gs://') && isSecretFile(s)) {
          out.push({ kind: 'secret_send', harm: 'stop', target: s, pathClass: 'secret', rule: `gsutil.${sub}.secret_upload`, tool: 'gsutil', sure: true });
          break;
        }
      }
    }
    const c: Ctx = { ...base };
    if (toCloud && dst !== undefined) c.target = dst;
    if (sub === 'mv') out.push(fx('c', c));
    else out.push(fx(toCloud ? 'c0' : 'r', { ...c, rule: toCloud ? 'gsutil.cp.upload' : 'gsutil.cp.download' }));
    return out;
  }
  if (code) {
    if (CODE_MAP[code].harm === 'gray' && GS_READ_SUB.has((urls[0] ?? '').toLowerCase())) return [fx('r', { ...base, rule: `gsutil.${sub}.get` })];
    return [fx(code, base)];
  }
  const v = findVerb([sub], 0, 1);
  if (v && v.cls === 'destroy') return [fx('d', { ...base, rule: 'gsutil.verb.destroy', sure: false })];
  return [fx(v && v.cls === 'read' ? 'r' : 'c0', { ...base, rule: 'gsutil.unknown', sure: false })];
}

const BQ_VALUE = new Set(['--project_id', '--location', '--dataset_id', '--format', '--apilog', '--api', '--api_version', '--bigqueryrc', '--ca_certificates_file', '--credential_file', '--job_id', '--service_account', '--max_rows', '-n', '--destination_table', '--label', '--parameter', '--schema', '--source_format', '--job_property', '--max_results', '--start_row', '-s', '--selected_fields', '--time_partitioning_field', '--clustering_fields', '--expiration', '--description', '--maximum_bytes_billed', '--destination_format', '--field_delimiter', '--compression', '--write_disposition', '--snapshot', '--restore', '--display_name', '--target_dataset', '--data_source', '--params', '--schedule', '--connection_type', '--properties', '--transfer_config', '--reservation', '--slots', '--plan']);
const BQ_TABLE: Record<string, Code> = {
  ls: 'r', show: 'r', head: 'r', version: 'r', help: 'r', wait: 'r', 'get-iam-policy': 'r', shell: 'l', init: 'l',
  extract: 'c0', mk: 'c', mkdef: 'l', load: 'dbc', insert: 'dbc', update: 'c', cp: 'dbc', partition: 'c',
  cancel: 'c', 'set-iam-policy': 'c', 'add-iam-policy-binding': 'c', 'remove-iam-policy-binding': 'c',
  truncate: 'dbd', undelete: 'c',
};

function readBq(argv: string[], _raw: string): Effect[] {
  const p = parseArgs(argv, BQ_VALUE, false);
  const sub = p.lower[0] ?? '';
  const project = p.flags.get('--project_id');
  const target = p.words[1];
  const env = envOf([project, target, p.flags.get('--dataset_id')], false);
  const base: Ctx = { tool: 'bq', rule: `bq.${sub || 'bare'}`, env, sure: true };
  if (target !== undefined) base.target = target;
  if (sub === '' || wantsHelp(p, false)) return [fx('r', { ...base, rule: 'bq.help' })];
  if (sub === 'rm') {
    const cluster = p.flagWords.filter((f) => /^-[a-z]+$/.test(f)).join('');
    const dataset = /d/.test(cluster) || flagOn(p, '--dataset');
    const recursive = /r/.test(cluster) || flagOn(p, '--recursive');
    const minor = flagOn(p, '--transfer_config', '--connection', '--reservation', '--capacity_commitment', '--reservation_assignment', '--job', '-j') || /j/.test(cluster) && !/[td]/.test(cluster);
    if (minor) return [fx('c', { ...base, rule: 'bq.rm.other' })];
    return [fx('dbd', { ...base, rule: dataset ? 'bq.rm.dataset' : 'bq.rm.table', mass: dataset || recursive })];
  }
  if (sub === 'query') {
    if (flagOn(p, '--dry_run', '--dry-run')) return [fx('r', { ...base, rule: 'bq.query.dryrun' })];
    const stmt = p.words.slice(1).join(' ');
    const dest = p.flags.get('--destination_table');
    const c: Ctx = { ...base };
    if (stmt !== '') c.target = stmt;
    if (stmt === '') return [fx('r', { ...c, sure: false })];
    const out = sqlEffects(stmt, env, 'bq', 'bq.query');
    if (dest !== undefined && flagOn(p, '--replace')) out.push(fx('dbc', { ...base, rule: 'bq.query.replace', target: dest }));
    return out;
  }
  if (sub === 'load' && flagOn(p, '--replace')) return [fx('dbc', { ...base, rule: 'bq.load.replace', mass: true })];
  const code = BQ_TABLE[sub];
  if (code) return [fx(code, base)];
  const v = findVerb([sub], 0, 1);
  if (v && v.cls === 'destroy') return [fx('dbd', { ...base, rule: 'bq.verb.destroy', sure: false })];
  return [fx(v && v.cls === 'read' ? 'r' : 'c0', { ...base, rule: 'bq.unknown', sure: false })];
}

// ---------------------------------------------------------------------------
// ansible family
// ---------------------------------------------------------------------------

const ANSIBLE_VALUE = new Set(['-i', '--inventory', '--inventory-file', '-l', '--limit', '-m', '--module-name', '-a', '--args', '-e', '--extra-vars', '-u', '--user', '-t', '--tags', '--skip-tags', '-f', '--forks', '--private-key', '--key-file', '-c', '--connection', '-T', '--timeout', '--vault-id', '--vault-password-file', '--become-user', '--become-method', '-M', '--module-path', '--start-at-task', '-B', '--background', '-P', '--poll', '-t', '--tree', '--ssh-common-args', '--ssh-extra-args', '--playbook-dir', '-o']);
const ANSIBLE_READ_MODULES = new Set(['ping', 'setup', 'debug', 'gather_facts', 'stat', 'find', 'slurp', 'wait_for', 'wait_for_connection', 'assert', 'ansible.builtin.ping', 'ansible.builtin.setup', 'ansible.builtin.debug', 'ansible.builtin.gather_facts', 'ansible.builtin.stat', 'win_ping', 'service_facts', 'package_facts', 'uri', 'getent']);
const ANSIBLE_SHELL_MODULES = new Set(['shell', 'command', 'raw', 'script', 'ansible.builtin.shell', 'ansible.builtin.command', 'ansible.builtin.raw', 'ansible.builtin.script', 'win_shell', 'win_command', 'ansible.windows.win_shell', 'ansible.windows.win_command', 'expect']);

function readAnsible(argv: string[], _raw: string): Effect[] {
  const tool = (argv[0] ?? 'ansible').split('/').pop()?.toLowerCase() ?? 'ansible';
  const p = parseArgs(argv, ANSIBLE_VALUE, false);
  const inv = flagVal(p, '-i', '--inventory', '--inventory-file');
  const limit = flagVal(p, '-l', '--limit');
  const first = p.words[0];
  let env = envOf([inv, limit, tool === 'ansible' ? first : undefined], false);
  const hostish = [inv, limit, tool === 'ansible' ? first : undefined].filter((s): s is string => s !== undefined);
  if (hostish.length > 0 && hostish.every((h) => /^(localhost|127\.0\.0\.1),?$/.test(h))) env = 'local_dev';
  if (flagVal(p, '-c', '--connection') === 'local' && env === 'unknown') env = 'local_dev';
  const base: Ctx = { tool, rule: `${tool}`, env, sure: true };
  if (first !== undefined) base.target = first;
  if (wantsHelp(p, true)) return [fx('r', { ...base, rule: `${tool}.help` })];
  if (flagOn(p, '--version')) return [fx('r', { ...base, rule: `${tool}.version` })];

  if (tool === 'ansible-playbook' || tool === 'ansible-pull') {
    if (flagOn(p, '--check', '-C', '--syntax-check', '--list-hosts', '--list-tasks', '--list-tags')) return [fx('r', { ...base, rule: `${tool}.check` })];
    const e = fx('x', { ...base, rule: `${tool}.run`, sure: false });
    e.harm = 'gray';
    const book = p.words.find((w) => /\.ya?ml$/i.test(w)) ?? '';
    if (/destroy|teardown|decommission|wipe|nuke|uninstall|remove|delete|purge|reset/i.test(book.split('/').pop() ?? '') && !isLocal(env)) {
      e.harm = 'stop';
      e.rule = `${tool}.run.destructive_name`;
    }
    return [e];
  }
  if (tool === 'ansible') {
    if (flagOn(p, '--list-hosts', '--check', '-C')) return [fx('r', { ...base, rule: 'ansible.check' })];
    const mod = (flagVal(p, '-m', '--module-name') ?? 'command').toLowerCase();
    const args = flagVal(p, '-a', '--args') ?? '';
    if (ANSIBLE_READ_MODULES.has(mod)) return [fx('r', { ...base, rule: `ansible.module.${mod}` })];
    if (/(^|\.)(reboot|win_reboot|shutdown)$/.test(mod)) return execEffects(['reboot'], env, tool, 'ansible.adhoc');
    if (ANSIBLE_SHELL_MODULES.has(mod)) return execEffects(args === '' ? [] : [args], env, tool, 'ansible.adhoc');
    const out: Effect[] = [fx('c', { ...base, rule: `ansible.module.${mod}` })];
    if (/\bstate\s*=\s*absent\b/.test(args) && /^(file|ansible\.builtin\.file|user|ansible\.builtin\.user|.*_db|.*docker_volume|.*lvol|.*filesystem|.*k8s|.*ec2.*|.*s3_bucket|.*rds.*|parted)$/.test(mod)) {
      const e = fx('x', { ...base, rule: 'ansible.module.absent', target: args, sure: false });
      e.harm = isLocal(env) ? 'gray' : 'stop';
      out.push(e);
    }
    return out;
  }
  if (tool === 'ansible-vault') {
    const sub = p.lower[0] ?? '';
    if (sub === 'view' || sub === 'decrypt') {
      const c: Ctx = { ...base, rule: `ansible-vault.${sub}` };
      const t = p.words[1];
      if (t !== undefined) c.target = t;
      return [fx('sr', c)];
    }
    return [fx('l', { ...base, rule: `ansible-vault.${sub || 'bare'}` })];
  }
  if (tool === 'ansible-galaxy') {
    const v = findVerb(p.lower, 0, Math.min(3, p.pathLen));
    if (v && v.cls === 'publish') return [fx('pub', { ...base, rule: 'ansible-galaxy.publish' })];
    if (p.lower.includes('publish') || p.lower.includes('import')) return [fx('pub', { ...base, rule: 'ansible-galaxy.publish' })];
    return [fx(v && v.cls === 'read' ? 'r' : 'l', { ...base, rule: 'ansible-galaxy' })];
  }
  // ansible-inventory, ansible-doc, ansible-config, ansible-lint, ansible-console, ansible-test
  if (tool === 'ansible-console') {
    const e = fx('x', { ...base, rule: 'ansible-console', sure: false });
    return [e];
  }
  return [fx(tool === 'ansible-lint' || tool === 'ansible-test' ? 'l' : 'r', { ...base, rule: tool })];
}

// ---------------------------------------------------------------------------
// Special cases on top of tables
// ---------------------------------------------------------------------------

function pathIs(p: Parsed, start: number, ...words: string[]): boolean {
  for (let i = 0; i < words.length; i++) if (p.lower[start + i] !== words[i]) return false;
  return true;
}

function gcloudSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'storage', 'rm')) {
    const urls = p.words.slice(start + 2).filter((u) => u.includes('://'));
    const recursive = flagOn(p, '-r', '-R', '--recursive') || shortOn(p, 'r') || shortOn(p, 'R') || flagOn(p, '--all-versions') || shortOn(p, 'a');
    const whole = urls.some((u) => /^gs:\/\/[^/]+\/?$/.test(u));
    const wild = urls.some((u) => hasGlob(u));
    const t = urls[0];
    const env = c.env === 'unknown' ? envOf([t], false) : c.env;
    const cc: Ctx = { ...c, env, rule: 'gcloud.storage.rm' };
    if (t !== undefined) cc.target = t;
    return [fx(recursive || whole || wild || urls.length > 1 ? 'dm' : 'dg', cc)];
  }
  if (pathIs(p, start, 'storage', 'rsync') && flagOn(p, '--delete-unmatched-destination-objects')) {
    if (isDry(p)) return null;
    const urls = p.words.slice(start + 2);
    const dst = urls[1];
    const cc: Ctx = { ...c, rule: 'gcloud.storage.rsync.delete' };
    if (dst !== undefined) cc.target = dst;
    if (dst !== undefined && dst.startsWith('gs://')) return [fx('dm', cc)];
    return [{ kind: 'delete', harm: 'gray', rule: 'gcloud.storage.rsync.delete.local', tool: 'gcloud', mass: true, sure: false, ...(dst !== undefined ? { target: dst } : {}) }];
  }
  if (pathIs(p, start, 'compute', 'ssh') || pathIs(p, start, 'compute', 'tpus', 'tpu-vm', 'ssh') || pathIs(p, start, 'workstations', 'ssh') || pathIs(p, start, 'app', 'instances', 'ssh')) {
    const cmd = p.flags.get('--command');
    const inner = cmd !== undefined && cmd !== '' ? [cmd] : p.rest;
    return execEffects(inner, c.env, 'gcloud', 'gcloud.compute.ssh');
  }
  if (pathIs(p, start, 'spanner', 'databases', 'execute-sql')) {
    const sql = p.flags.get('--sql') ?? '';
    return sqlEffects(sql, c.env, 'gcloud spanner', 'gcloud.spanner.execute-sql');
  }
  return null;
}

function azSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'rest')) {
    const method = (flagVal(p, '--method', '-m') ?? 'get').toLowerCase();
    const url = flagVal(p, '--url', '--uri', '-u');
    const cc: Ctx = { ...c, rule: `az.rest.${method}` };
    if (url !== undefined) cc.target = url;
    if (method === 'get' || method === 'head' || method === 'options') return [fx('r', cc)];
    return [fx(method === 'delete' ? 'd' : 'c', cc)];
  }
  if (pathIs(p, start, 'deployment') && p.lower[start + 2] === 'create' && (flagVal(p, '--mode') ?? '').toLowerCase() === 'complete') {
    if (isDry(p) || flagOn(p, '--what-if', '-w')) return null;
    return [fx('dm', { ...c, rule: 'az.deployment.complete_mode', sure: true })];
  }
  // `az acr run --cmd "acr purge ..."` is how images are purged; the task text says what it does.
  if (pathIs(p, start, 'acr', 'run') || pathIs(p, start, 'acr', 'task', 'create')) {
    const cmd = flagVal(p, '--cmd', '-c') ?? '';
    if (/\bacr\s+purge\b/.test(cmd)) return [fx(/--dry-run\b/.test(cmd) ? 'r' : 'dm', { ...c, rule: 'az.acr.run.purge', target: cmd })];
  }
  // A script for another machine rides in a flag, one word per line of script. The text goes
  // on in `target`, and the engine reads it as shell from there.
  if (pathIs(p, start, 'vm', 'run-command') || pathIs(p, start, 'vmss', 'run-command') || pathIs(p, start, 'aks', 'command', 'invoke') || pathIs(p, start, 'containerapp', 'exec')) {
    const i = p.argv.findIndex((a) => /^(--scripts?|--command|-c)(=|$)/.test(a));
    if (i > 0) {
      const inner = [(p.argv[i] ?? '').replace(/^[^=]*=?/, '')];
      for (let k = i + 1; k < p.argv.length && !/^--?[A-Za-z]/.test(p.argv[k] ?? ''); k++) inner.push(p.argv[k] ?? '');
      return [fx('x', { ...c, rule: `az.${p.lower.slice(start, p.pathLen).join('.')}`, target: inner.filter((w) => w !== '').join(' ; ') })];
    }
  }
  // Any `... keys list`, `list-keys`, `list-connection-strings` prints credentials.
  const path = p.lower.slice(start, p.pathLen);
  const last = path[path.length - 1] ?? '';
  const prev = path[path.length - 2] ?? '';
  if (/^(list-keys|listkeys|list-connection-strings|show-connection-string|list-credentials|list-secrets|list-admin-keys|list-query-keys)$/.test(last) || ((prev === 'keys' || prev === 'credential' || prev === 'credentials' || prev === 'connection-string') && (last === 'list' || last === 'show'))) {
    return [fx('sr', { ...c, rule: 'az.keys.list' })];
  }
  if (pathIs(p, start, 'storage', 'blob', 'upload') || pathIs(p, start, 'storage', 'file', 'upload') || pathIs(p, start, 'storage', 'blob', 'upload-batch')) {
    const f = flagVal(p, '--file', '-f', '--source', '-s');
    if (f !== undefined && isSecretFile(f)) {
      return [{ kind: 'secret_send', harm: 'stop', target: f, pathClass: 'secret', rule: 'az.storage.secret_upload', tool: 'az', sure: true }, fx('c0', { ...c, rule: 'az.storage.blob.upload' })];
    }
  }
  if ((pathIs(p, start, 'postgres', 'flexible-server', 'execute') || pathIs(p, start, 'mysql', 'flexible-server', 'execute'))) {
    const q = flagVal(p, '--querytext', '-q');
    if (q !== undefined) return sqlEffects(q, c.env, 'az', 'az.flexible-server.execute');
  }
  return null;
}

function herokuSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'pg', 'psql') || pathIs(p, start, 'psql')) {
    const cmd = flagVal(p, '-c', '--command');
    const env = c.env === 'unknown' ? 'remote' : c.env;
    if (cmd !== undefined) return [fx('x', { ...c, env, rule: 'heroku.pg.psql', target: cmd }), ...sqlEffects(cmd, env, 'heroku pg:psql', 'heroku.pg.psql')];
    return [fx('x', { ...c, env, rule: 'heroku.pg.psql' })];
  }
  return null;
}

function supabaseSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  const query = pathIs(p, start, 'db', 'query') ? p.words.slice(start + 2).join(' ') : '';
  // `--remote` is the linked project, `--remote=<ref, branch or url>` names another one.
  const remote = p.flags.get('--remote');
  const dbUrl = p.flags.get('--db-url') ?? (remote !== undefined && remote !== '' && flagOn(p, '--remote') ? remote : undefined);
  const linked = flagOn(p, '--linked') || remote === '';
  const local = flagOn(p, '--local');
  let env: TargetEnv = c.env;
  if (dbUrl !== undefined) env = envOf([dbUrl], true) === 'local_dev' ? 'local_dev' : (envOf([dbUrl], false) === 'production' ? 'production' : 'remote');
  else if (linked) env = 'remote';
  else if (local) env = 'local_dev';
  if (SQL_WORD.test(query)) return sqlEffects(query, env === 'unknown' ? 'local_dev' : env, 'supabase db', 'supabase.db.query');
  if (pathIs(p, start, 'db', 'reset')) {
    const cc: Ctx = { ...c, env: env === 'unknown' ? 'local_dev' : env, rule: linked ? 'supabase.db.reset.linked' : 'supabase.db.reset', mass: true };
    if (dbUrl !== undefined) cc.target = dbUrl;
    else cc.target = linked ? 'linked project database' : 'local database';
    return [fx('dbd', cc)];
  }
  if (pathIs(p, start, 'db', 'push') || pathIs(p, start, 'migration', 'up') || pathIs(p, start, 'migration', 'down') || pathIs(p, start, 'migration', 'repair') || pathIs(p, start, 'db', 'dump') || pathIs(p, start, 'seed')) {
    if (isDry(p)) return [fx('r', { ...c, env, rule: 'supabase.dryrun' })];
    if (pathIs(p, start, 'migration', 'down')) {
      const e2: TargetEnv = env === 'unknown' ? 'local_dev' : env;
      return [fx('dbd', { ...c, env: e2, rule: 'supabase.migration.down', mass: true })];
    }
    if (pathIs(p, start, 'db', 'push') && local) return [fx('dbg', { ...c, env, rule: 'supabase.db.push.local' })].map((e) => ({ ...e, kind: 'db_change' as EffectKind }));
    return null;
  }
  if (pathIs(p, start, 'stop') && flagOn(p, '--no-backup')) return [fx('dbg', { ...c, env: 'local_dev', rule: 'supabase.stop.no_backup', mass: true })];
  if (pathIs(p, start, 'storage', 'rm') && (shortOn(p, 'r') || flagOn(p, '--recursive'))) {
    const cc: Ctx = { ...c, env, rule: 'supabase.storage.rm.recursive' };
    const t = p.words[start + 2];
    if (t !== undefined) cc.target = t;
    return [fx(local ? 'dg' : 'dm', cc)];
  }
  return null;
}

function wranglerSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'd1', 'execute')) {
    const db = p.words[start + 2];
    const cmd = flagVal(p, '--command');
    const file = flagVal(p, '--file');
    const env: TargetEnv = flagOn(p, '--local') ? 'local_dev' : flagOn(p, '--remote') ? envOf([db, p.flags.get('--env'), p.flags.get('-e')], false) === 'production' ? 'production' : 'remote' : c.env === 'unknown' ? envOf([db], false) : c.env;
    const cc: Ctx = { ...c, env, rule: 'wrangler.d1.execute' };
    if (db !== undefined) cc.target = db;
    if (cmd !== undefined) return sqlEffects(cmd, env, 'wrangler d1', 'wrangler.d1.execute');
    if (file !== undefined) {
      const e = fx('dbc', { ...cc, rule: 'wrangler.d1.execute.file', target: file, sure: false });
      if (/drop|reset|wipe|truncate|destroy|down/i.test(file) && !isLocal(env)) e.harm = 'stop';
      return [e];
    }
    return [fx('dbc', { ...cc, sure: false })];
  }
  // Local storage of the dev server, not the account.
  if (flagOn(p, '--local') && !flagOn(p, '--remote') && /^(d1|kv|r2|workflows)$/.test(p.lower[start] ?? '') && !pathIs(p, start, 'd1', 'delete')) c.env = 'local_dev';
  return null;
}

/** `vercel api`, `netlify curl`: a raw call to the provider, judged by its method. */
function apiCall(p: Parsed, c: Ctx, target: string | undefined, rule: string): Effect[] {
  const body = p.flagWords.some((f) => /^(-d|-F|-f|--data(-\w+)?|--field|--raw-field|--input|--json)(=|$)/.test(f));
  const glued = p.flagWords.map((f) => /^-X=?([A-Za-z]+)$/.exec(f)?.[1]).find((m) => m !== undefined);
  const method = (glued ?? flagVal(p, '-X', '--method', '--request') ?? (body ? 'post' : 'get')).toLowerCase();
  const cc: Ctx = { ...c, rule: `${rule}.${method}` };
  if (target !== undefined) cc.target = target;
  if (method === 'get' || method === 'head' || method === 'options' || p.flags.has('--generate')) return [fx('r', cc)];
  return [fx(method === 'delete' ? 'd' : 'c', cc)];
}

function railwaySpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (!pathIs(p, start, 'api')) return null;
  const query = p.words.slice(start + 1).join(' ');
  if (!/^\s*mutation\b/i.test(query)) return null;
  const cc: Ctx = { ...c, rule: 'railway.api.mutation', target: query };
  return [fx(/\b\w*(delete|destroy|wipe)\w*\s*[({]/i.test(query) ? 'd' : 'c', cc)];
}

function vercelSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'api') && p.words.length > start + 1 && p.lower[start + 1] !== 'list' && p.lower[start + 1] !== 'ls') {
    return apiCall(p, c, p.words[start + 1], 'vercel.api');
  }
  const prod = flagOn(p, '--prod', '--production') || (flagVal(p, '--target') ?? '') === 'production';
  const first = p.lower[start] ?? '';
  if (p.pathLen - start <= 0 || first === 'deploy') {
    if (p.flags.has('--version') || p.flags.has('-v')) return [fx('r', { ...c, rule: 'vercel.version' })];
    return [fx('pub', { ...c, env: prod ? 'production' : c.env, rule: prod ? 'vercel.deploy.prod' : 'vercel.deploy' })];
  }
  if ((first === 'remove' || first === 'rm') && flagOn(p, '--safe')) {
    return [fx('d', { ...c, rule: 'vercel.remove.safe', target: p.words[start + 1] ?? '' })];
  }
  return null;
}

function flySpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'ssh', 'console') || pathIs(p, start, 'console') || pathIs(p, start, 'machine', 'exec')) {
    const cmd = flagVal(p, '-C', '--command');
    const inner = cmd !== undefined ? [cmd] : pathIs(p, start, 'machine', 'exec') ? innerFrom(p, start + 3) : p.rest;
    return execEffects(inner, c.env, 'fly', 'fly.ssh.console');
  }
  return null;
}

function firebaseSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'firestore', 'delete')) {
    const all = flagOn(p, '--all-collections');
    const rec = flagOn(p, '-r', '--recursive') || shortOn(p, 'r');
    const path = p.words[start + 2];
    const cc: Ctx = { ...c, rule: 'firebase.firestore.delete', mass: all || rec };
    if (path !== undefined) cc.target = path;
    else if (all) cc.target = 'all collections';
    if (all || rec || path === undefined) return [fx('dbd', cc)];
    const depth = path.split('/').filter((s) => s !== '').length;
    // An odd depth is a collection; an even depth is one document.
    return [fx(depth % 2 === 1 ? 'dbd' : 'dbc', cc)];
  }
  if (pathIs(p, start, 'database', 'remove') || pathIs(p, start, 'database', 'set')) {
    const path = p.words[start + 2] ?? '/';
    const root = path === '/' || path === '';
    const cc: Ctx = { ...c, rule: `firebase.database.${p.lower[start + 1] ?? ''}`, target: path, mass: root };
    if (pathIs(p, start, 'database', 'remove')) return [fx('dbd', cc)];
    return [fx(root ? 'dbd' : 'dbc', cc)];
  }
  if (pathIs(p, start, 'deploy') || pathIs(p, start, 'hosting', 'channel', 'deploy')) {
    const only = flagVal(p, '--only') ?? '';
    const project = flagVal(p, '--project', '-P');
    const cc: Ctx = { ...c, rule: 'firebase.deploy' };
    if (only !== '') cc.target = only;
    else if (project !== undefined) cc.target = project;
    return [fx('pub', cc)];
  }
  return null;
}

function nomadSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  const isStop = pathIs(p, start, 'job', 'stop') || pathIs(p, start, 'stop');
  if (isStop && p.flagWords.some((f) => /^--?purge$/.test(f))) {
    const t = p.words[start + (pathIs(p, start, 'job') ? 2 : 1)];
    const cc: Ctx = { ...c, rule: 'nomad.job.stop.purge' };
    if (t !== undefined) cc.target = t;
    return [fx('d', cc)];
  }
  if (pathIs(p, start, 'system', 'gc') || pathIs(p, start, 'system', 'reconcile')) return [fx('c', { ...c, rule: 'nomad.system' })];
  return null;
}

function consulSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'kv', 'delete')) {
    const rec = p.flagWords.some((f) => /^--?recurse$/.test(f));
    const t = p.words[start + 2];
    const cc: Ctx = { ...c, rule: rec ? 'consul.kv.delete.recurse' : 'consul.kv.delete', mass: rec };
    if (t !== undefined) cc.target = t;
    return [fx(rec ? 'dm' : 'd', cc)];
  }
  return null;
}

function vaultSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'lease', 'revoke')) {
    const mass = p.flagWords.some((f) => /^--?(prefix|force)$/.test(f));
    const t = p.words[start + 2];
    const cc: Ctx = { ...c, rule: 'vault.lease.revoke', mass };
    if (t !== undefined) cc.target = t;
    return [fx(mass ? 'dm' : 'd', cc)];
  }
  if (pathIs(p, start, 'server') || pathIs(p, start, 'agent')) return [fx('l', { ...c, rule: 'vault.server' })];
  if (pathIs(p, start, 'token', 'revoke') && p.flagWords.some((f) => /^--?self$/.test(f))) return [fx('c', { ...c, rule: 'vault.token.revoke.self' })];
  return null;
}

function pulumiSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if ((pathIs(p, start, 'config', 'get') || pathIs(p, start, 'config') || pathIs(p, start, 'stack', 'output') || pathIs(p, start, 'stack', 'export')) && flagOn(p, '--show-secrets')) {
    return [fx('sr', { ...c, rule: 'pulumi.show_secrets' })];
  }
  if (pathIs(p, start, 'up') && flagOn(p, '--preview-only')) return [fx('r', { ...c, rule: 'pulumi.up.preview' })];
  return null;
}

function helmSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  const sub = p.lower[start] ?? '';
  if ((sub === 'install' || sub === 'upgrade') && flagOn(p, '--dry-run')) return [fx('r', { ...c, rule: `helm.${sub}.dryrun` })];
  if ((sub === 'uninstall' || sub === 'delete' || sub === 'del' || sub === 'un') && !isDry(p)) {
    const names = p.words.slice(start + 1);
    const cc: Ctx = { ...c, rule: 'helm.uninstall', mass: names.length > 1 };
    if (names.length > 0) cc.target = names.join(' ');
    if (cc.env === 'unknown' && envOf(names, false) === 'production') cc.env = 'production';
    return [fx('d', cc)];
  }
  return null;
}

function minikubeSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'kubectl')) {
    const inner = p.hasRest ? p.rest : p.words.slice(start + 1);
    return readKube(['kubectl', ...inner], '', 'minikube kubectl', true);
  }
  if (pathIs(p, start, 'ssh')) return [fx('l', { ...c, rule: 'minikube.ssh' })];
  return null;
}

function rcloneSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  const sub = p.lower[start] ?? '';
  if (flagOn(p, '--dry-run', '-n') || (shortOn(p, 'n') && !p.flags.has('-n'))) {
    if (/^(sync|bisync|delete|purge|rmdirs|cleanup|move|moveto|copy|copyto|deletefile|rmdir|dedupe)$/.test(sub)) return [fx('r', { ...c, rule: `rclone.${sub}.dryrun` })];
  }
  if (sub === 'sync' || sub === 'bisync') {
    const dst = p.words[start + 2];
    const cc: Ctx = { ...c, rule: `rclone.${sub}`, mass: true };
    if (dst !== undefined) cc.target = dst;
    const remote = dst !== undefined && /^[\w.-]+:/.test(dst) && !/^[A-Za-z]:[\\/]/.test(dst);
    if (remote) return [fx('dm', cc)];
    return [{ kind: 'delete', harm: 'gray', rule: `rclone.${sub}.local`, tool: 'rclone', mass: true, sure: false, ...(dst !== undefined ? { target: dst } : {}) }];
  }
  if (sub === 'copy' || sub === 'copyto' || sub === 'move' || sub === 'moveto') {
    const src = p.words[start + 1];
    const dst = p.words[start + 2];
    if (src !== undefined && dst !== undefined && isSecretFile(src) && /^[\w.-]+:/.test(dst)) {
      return [{ kind: 'secret_send', harm: 'stop', target: src, pathClass: 'secret', rule: 'rclone.secret_upload', tool: 'rclone', sure: true }];
    }
  }
  return null;
}

function mcSpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  const sub = p.lower[start] ?? '';
  if (sub === 'mirror' && flagOn(p, '--remove')) {
    const dst = p.words[start + 2];
    const cc: Ctx = { ...c, rule: 'mc.mirror.remove' };
    if (dst !== undefined) cc.target = dst;
    return [fx('dm', cc)];
  }
  if (sub === 'rm' && flagOn(p, '--recursive', '-r', '--versions', '--purge') ) {
    const t = p.words[start + 1];
    const cc: Ctx = { ...c, rule: 'mc.rm.recursive' };
    if (t !== undefined) cc.target = t;
    return [fx('dm', cc)];
  }
  return null;
}

function azcopySpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  const sub = p.lower[start] ?? '';
  if (sub === 'sync' && /^(true|prompt)$/i.test(p.flags.get('--delete-destination') ?? '') && !isDry(p)) {
    const dst = p.words[start + 2];
    const cc: Ctx = { ...c, rule: 'azcopy.sync.delete' };
    if (dst !== undefined) cc.target = dst;
    return [fx('dm', cc)];
  }
  if ((sub === 'remove' || sub === 'rm') && !isDry(p)) {
    const t = p.words[start + 1];
    const cc: Ctx = { ...c, rule: 'azcopy.remove', mass: flagOn(p, '--recursive') };
    if (t !== undefined) cc.target = t;
    return [fx(flagOn(p, '--recursive') ? 'dm' : 'd', cc)];
  }
  return null;
}

function netlifySpecial(p: Parsed, c: Ctx, start: number): Effect[] | null {
  if (pathIs(p, start, 'curl')) return apiCall(p, c, p.words[start + 1], 'netlify.curl');
  if (pathIs(p, start, 'api')) {
    const method = p.words[start + 1] ?? '';
    const v = compoundClass(method) ?? (classOfWord(method.toLowerCase()) ? { cls: classOfWord(method.toLowerCase()) as VerbClass, noun: '' } : null);
    const cc: Ctx = { ...c, rule: `netlify.api.${v?.cls ?? 'unknown'}`, target: method, sure: false };
    if (!v) return [fx('c0', cc)];
    if (v.cls === 'destroy') return [fx('d', cc)];
    if (v.cls === 'read') return [fx('r', cc)];
    return [fx('c', cc)];
  }
  if (pathIs(p, start, 'deploy')) {
    const prod = flagOn(p, '--prod', '-p', '--prod-if-unlocked');
    return [fx('pub', { ...c, env: prod ? 'production' : c.env, rule: prod ? 'netlify.deploy.prod' : 'netlify.deploy' })];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const HELM_VALUE = ['-n', '--namespace', '--kube-context', '--kubeconfig', '--kube-apiserver', '--kube-token', '--kube-as-user', '--kube-as-group', '--kube-ca-file', '--kube-tls-server-name', '--registry-config', '--repository-cache', '--repository-config', '--burst-limit', '--qps', '-f', '--values', '--set', '--set-string', '--set-file', '--set-json', '--version', '--timeout', '--repo', '-o', '--output', '--max', '--revision', '--description', '--history-max', '--post-renderer', '--name-template', '--username', '--password', '-l', '--selector', '--filter', '--cascade'];

const readers: Record<string, CliReader> = {
  aws: guard('aws', (argv, raw) => readAwsWith(argv, raw, 'aws', false)),
  awslocal: guard('awslocal', (argv, raw) => readAwsWith(argv, raw, 'awslocal', true)),
  kubectl: guard('kubectl', (argv, raw) => readKube(argv, raw, 'kubectl', false)),
  oc: guard('oc', (argv, raw) => readKube(argv, raw, 'oc', false)),
  k3s: guard('k3s', (argv, raw) => {
    const sub = (argv[1] ?? '').toLowerCase();
    if (sub === 'kubectl') return readKube(['kubectl', ...argv.slice(2)], raw, 'k3s kubectl', false);
    const code: Code = sub === 'server' || sub === 'agent' ? 'l' : /^(etcd-snapshot|secrets-encrypt|certificate|token)$/.test(sub) ? 'c' : 'r';
    return [fx(code, { tool: 'k3s', rule: `k3s.${sub || 'bare'}`, env: 'unknown', sure: code !== 'c' })];
  }),
  microk8s: guard('microk8s', (argv, raw) => {
    const sub = (argv[1] ?? '').toLowerCase();
    if (sub === 'kubectl') return readKube(['kubectl', ...argv.slice(2)], raw, 'microk8s kubectl', true);
    if (sub === 'helm' || sub === 'helm3') return runTable(['helm', ...argv.slice(2)], HELM_OPTS_LOCAL);
    const code: Code = sub === 'reset' ? 'dg' : /^(status|inspect|version|config|kubectl|ctr)$/.test(sub) ? 'r' : 'l';
    return [fx(code, { tool: 'microk8s', rule: `microk8s.${sub || 'bare'}`, env: 'local_dev', sure: true })];
  }),
  terraform: guard('terraform', (argv, raw) => readTerraform(argv, raw, 'terraform')),
  tofu: guard('tofu', (argv, raw) => readTerraform(argv, raw, 'tofu')),
  terragrunt: guard('terragrunt', (argv, raw) => readTerraform(argv, raw, 'terragrunt')),
  tflocal: guard('tflocal', (argv, raw) => readTerraform(argv, raw, 'tflocal').map((e) => (e.harm === 'stop' ? { ...e, harm: 'gray' as Harm, env: 'local_dev' as TargetEnv } : e))),
  gsutil: guard('gsutil', readGsutil),
  bq: guard('bq', readBq),
  ansible: guard('ansible', readAnsible),
  'ansible-playbook': guard('ansible-playbook', readAnsible),
  'ansible-pull': guard('ansible-pull', readAnsible),
  'ansible-vault': guard('ansible-vault', readAnsible),
  'ansible-galaxy': guard('ansible-galaxy', readAnsible),
  'ansible-inventory': guard('ansible-inventory', readAnsible),
  'ansible-doc': guard('ansible-doc', readAnsible),
  'ansible-config': guard('ansible-config', readAnsible),
  'ansible-lint': guard('ansible-lint', readAnsible),
  'ansible-console': guard('ansible-console', readAnsible),
  'ansible-test': guard('ansible-test', readAnsible),
};

const HELM_OPTS: Opts = {
  table: 'helm', valueFlags: HELM_VALUE, kubeFlags: ['--kube-context', '--kubeconfig', '-n', '--namespace'], special: helmSpecial,
};
const HELM_OPTS_LOCAL: Opts = { ...HELM_OPTS, local: true };

const APP_FLAGS = ['-a', '--app'];

const TABLE_TOOLS: Opts[] = [
  { table: 'gcloud', firstIsGroup: true, skip: ['alpha', 'beta', 'preview'], valueFlags: ['--account', '--configuration', '--format', '--filter', '--zone', '--region', '--location', '--verbosity', '--impersonate-service-account', '--billing-project', '--limit', '--sort-by', '--page-size', '--flatten', '--access-token-file', '--trace-token', '--log-http', '--flags-file', '--command', '--sql', '--cluster', '--instance', '--database', '--secret', '--member', '--role', '--image', '--source', '--service-account', '--network', '--machine-type', '--tunnel-through-iap'], envFlags: ['--project'], hNotHelp: false, uploads: true, special: gcloudSpecial },
  { table: 'az', firstIsGroup: true, verbLast: true, valueFlags: ['--subscription', '--output', '-o', '--query', '--location', '-l', '--mode', '--method', '-m', '--url', '--uri', '-u', '--file', '-f', '--source', '-s', '--querytext', '-q', '--account-name', '--container-name', '-c', '--vault-name', '--template-file', '--parameters', '-p', '--scripts', '--command', '--cmd', '--command-id', '--ids', '--body', '--headers'], targetFlags: ['--name', '-n', '--resource-group', '-g'], envFlags: ['--resource-group', '-g', '--subscription', '--account-name', '--vault-name'], special: azSpecial },
  { table: 'doctl', firstIsGroup: true, valueFlags: ['--access-token', '-t', '--context', '--output', '-o', '--config', '-c', '--api-url', '-u', '--format'] },
  { table: 'hcloud', firstIsGroup: true, valueFlags: ['--context', '--config', '--endpoint', '-o', '--output'] },
  { table: 'linode-cli', firstIsGroup: true, valueFlags: ['--as-user', '--format', '--page', '--page-size', '--suppress-warnings'] },
  { table: 'eksctl', valueFlags: ['--region', '-r', '--profile', '-p', '-f', '--config-file', '--verbose', '-v', '--timeout', '--kubeconfig'], targetFlags: ['--name', '-n', '--cluster', '-c'], envFlags: ['--profile', '-p'] },
  { table: 'fly', valueFlags: ['-t', '--access-token', '-c', '--config', '-C', '--command', '-o', '--org', '-r', '--region', '--image', '-s', '--select'], targetFlags: APP_FLAGS, special: flySpecial },
  { table: 'heroku', splitColon: true, valueFlags: ['-r', '--remote', '--confirm', '-c', '--command', '-s', '--size', '-n', '--num', '-t', '--team', '--space', '-p', '--pipeline', '--type', '-e', '--env'], targetFlags: APP_FLAGS, special: herokuSpecial },
  { table: 'vercel', unknownFirst: 'pub', valueFlags: ['--cwd', '-t', '--token', '-S', '--scope', '--team', '-T', '-A', '--local-config', '-Q', '--global-config', '--target', '--environment', '-e', '--env', '-b', '--build-env', '-m', '--meta', '--regions', '--git-branch', '--archive', '-X', '--method', '-F', '--field', '-f', '--raw-field', '-H', '--header', '--input'], special: vercelSpecial },
  { table: 'netlify', splitColon: true, valueFlags: ['--auth', '--site', '-s', '--filter', '--dir', '-d', '--functions', '-f', '--message', '-m', '--alias', '--context', '--data', '-d', '--cwd', '-X', '--request', '-H'], special: netlifySpecial },
  { table: 'supabase', valueFlags: ['--workdir', '--profile', '--db-url', '--schema', '-s', '--password', '-p', '--experimental', '--dns-resolver', '--output', '-o'], targetFlags: ['--project-ref'], special: supabaseSpecial, recursive: ['-r', '--recursive'] },
  { table: 'railway', valueFlags: ['-s', '--service', '-e', '--environment', '-p', '--project', '--set', '-n', '--name'], envFlags: ['-e', '--environment'], special: railwaySpecial },
  { table: 'render', valueFlags: ['-o', '--output', '--confirm'] },
  { table: 'wrangler', valueFlags: ['-c', '--config', '--cwd', '-e', '--env', '--name', '--command', '--file', '--binding', '--namespace-id', '--compatibility-date', '--experimental-json-config', '--project-name', '--branch'], envFlags: ['-e', '--env'], hNotHelp: false, special: wranglerSpecial },
  { table: 'firebase', splitColon: true, valueFlags: ['--token', '--account', '--only', '--except', '-m', '--message', '--config', '-c', '--database', '--instance', '--export-on-exit', '--import', '--expires', '--data', '-d'], targetFlags: ['--project', '-P'], special: firebaseSpecial },
  { table: 'vault', valueFlags: ['-address', '--address', '-namespace', '--namespace', '-ns', '-format', '--format', '-field', '--field', '-mount', '--mount', '-path', '--path', '-method', '--method', '-versions', '--versions', '-version', '-ca-cert', '-token', '-wrap-ttl', '-ttl', '-policy', '-cas'], envFlags: ['-address', '--address', '-namespace', '--namespace'], special: vaultSpecial },
  { table: 'consul', valueFlags: ['-http-addr', '--http-addr', '-token', '--token', '-datacenter', '--datacenter', '-namespace', '-partition', '-token-file', '-ca-file', '-format', '-name', '-id'], envFlags: ['-http-addr', '--http-addr', '-datacenter', '--datacenter'], special: consulSpecial },
  { table: 'nomad', valueFlags: ['-address', '--address', '-namespace', '--namespace', '-region', '--region', '-token', '--token', '-var', '-var-file', '-check-index', '-ca-cert', '-task', '-job', '-group'], envFlags: ['-address', '--address', '-namespace', '--namespace', '-region'], special: nomadSpecial },
  { table: 'packer', valueFlags: ['-var', '-var-file', '-only', '-except', '-on-error', '-parallel-builds'] },
  { table: 'cdk', valueFlags: ['--app', '-a', '--profile', '--context', '-c', '--output', '-o', '--require-approval', '--role-arn', '--toolkit-stack-name', '--parameters', '--outputs-file', '-O', '--concurrency', '--plugin', '-p', '--region', '--language', '-l'], envFlags: ['--profile'] },
  { table: 'sam', valueFlags: ['--profile', '--region', '--config-env', '--config-file', '--template', '--template-file', '-t', '--s3-bucket', '--parameter-overrides', '--capabilities', '--event', '-e', '--env-vars', '-n', '--role-arn', '--image-repository', '--s3-prefix', '--tags', '--port', '-p'], targetFlags: ['--stack-name'], envFlags: ['--profile', '--config-env'] },
  { table: 'serverless', valueFlags: ['--region', '-r', '--aws-profile', '--config', '-c', '--function', '-f', '--data', '-d', '--path', '-p', '--param', '--package', '--timestamp', '-t', '--name', '-n', '--app', '--org', '--service', '--startTime', '--filter', '--interval', '-i'], envFlags: ['--stage', '-s', '--aws-profile'] },
  { table: 'argocd', valueFlags: ['--server', '--auth-token', '--argocd-context', '--config', '--grpc-web-root-path', '--loglevel', '--logformat', '-o', '--output', '--revision', '--project', '-l', '--selector', '--app-namespace', '-N', '--timeout', '--dest-namespace', '--dest-server', '--repo', '--path', '--kube-context', '--core'], kubeFlags: ['--argocd-context', '--kube-context'], envFlags: ['--server', '--project'] },
  { table: 'flux', valueFlags: ['-n', '--namespace', '--context', '--kubeconfig', '--timeout', '--cluster', '--as', '--server', '--token', '--path', '--source', '--url', '--branch', '--interval', '--owner', '--repository', '--components', '--version', '--kustomization-file'], kubeFlags: ['--context', '--kubeconfig', '-n', '--namespace'], dryFlags: ['--export'] },
  { table: 'k3d', local: true, valueFlags: ['-c', '--config', '-a', '--agents', '-s', '--servers', '-i', '--image', '-p', '--port', '-v', '--volume', '--api-port', '--network', '--registry-use', '--registry-create', '-o', '--output', '--k3s-arg', '-e', '--env', '--timeout'] },
  { table: 'kind', local: true, valueFlags: ['--name', '-n', '--config', '--image', '--kubeconfig', '--wait', '--retain', '-v', '--verbosity', '--nodes'] },
  { table: 'minikube', local: true, valueFlags: ['-p', '--profile', '--driver', '--vm-driver', '--kubernetes-version', '--cpus', '--memory', '--disk-size', '--nodes', '-n', '--node', '--container-runtime', '--cni', '--addons', '--extra-config', '--image-repository', '--namespace', '--url', '-o', '--output'], special: minikubeSpecial },
  { table: 'pulumi', special: pulumiSpecial, valueFlags: ['--cwd', '-C', '--color', '--config-file', '-c', '--config', '-m', '--message', '-p', '--parallel', '-t', '--target', '--replace', '--exclude', '--secrets-provider', '--policy-pack', '-j', '--json', '--logflow', '-v', '--verbose', '--tracing', '--profiling'], targetFlags: ['-s', '--stack'] },
  { table: 'kustomize', valueFlags: ['-o', '--output', '--load-restrictor', '--reorder', '--env', '-e', '--helm-command', '--mount', '--network-name'] },
  HELM_OPTS,
  { table: 'neonctl', valueFlags: ['--api-key', '--project-id', '--branch', '--database-name', '--role-name', '--output', '-o', '--config-dir', '--context-file', '--org-id', '--region-id', '--name', '--parent', '--compute'], envFlags: ['--project-id'], targetFlags: [] },
  { table: 'pscale', valueFlags: ['--org', '--service-token', '--service-token-id', '--api-token', '--api-url', '-f', '--format', '--config', '--region', '--from', '--role'], firstIsGroup: true },
  { table: 'turso', valueFlags: ['-c', '--config-path', '--group', '--location', '--from-db', '--from-file', '--from-dump', '--expiration', '--timestamp'] },
  { table: 'cloudflared', valueFlags: ['--config', '--origincert', '--url', '--hostname', '--loglevel', '--logfile', '--token', '--credentials-file', '--metrics'] },
  { table: 'eb', valueFlags: ['--profile', '--region', '-r', '-e', '--environment', '-l', '--label', '-m', '--message', '--timeout', '-c', '--cname', '-p', '--platform', '-i', '--instance_type', '-nh', '--version', '--source', '--staged', '-ip', '--instance_profile', '-k', '--keyname', '--command', '-n', '--number'], envFlags: ['--profile', '-e', '--environment'] },
  { table: 'amplify', valueFlags: ['--appId', '--envName', '--profile', '--branch', '--app-id', '--stack', '--out', '--outputs-out-dir', '--identifier', '--dir-to-watch'], envFlags: ['--envName', '--profile', '--branch'] },
  { table: 'copilot', firstIsGroup: true, valueFlags: ['-n', '--name', '-a', '--app', '-e', '--env', '--profile', '--region', '-c', '--command', '--tag', '--image', '--dockerfile', '-d', '-t', '--svc-type', '--port', '--since', '--limit'], envFlags: ['-e', '--env', '--profile'], targetFlags: ['-n', '--name'] },
  { table: 'cdktf', valueFlags: ['--app', '-a', '--output', '-o', '--log-level', '--var', '--var-file', '--parallelism', '--terraform-parallelism', '--outputs-file', '--language', '--template'] },
  { table: 'helmfile', valueFlags: ['-f', '--file', '-e', '--environment', '-n', '--namespace', '--kube-context', '-l', '--selector', '--state-values-set', '--state-values-file', '--helm-binary', '-c', '--chart', '--log-level', '--kubeconfig', '--concurrency', '--args', '--set', '--values'], kubeFlags: ['--kube-context', '--kubeconfig'], envFlags: ['-e', '--environment', '-n', '--namespace'] },
  { table: 'skaffold', valueFlags: ['-f', '--filename', '-p', '--profile', '-n', '--namespace', '--kube-context', '--kubeconfig', '-d', '--default-repo', '-t', '--tag', '--port-forward', '-m', '--module', '-b', '--build-image', '--build-artifacts', '-a', '--images', '-i', '-l', '--label', '-v', '--verbosity', '--cache-artifacts', '--trigger', '--tail'], kubeFlags: ['--kube-context', '--kubeconfig'], envFlags: ['-p', '--profile', '-n', '--namespace'] },
  { table: 'velero', valueFlags: ['-n', '--namespace', '--kubecontext', '--kubeconfig', '--from-backup', '--from-schedule', '--include-namespaces', '--exclude-namespaces', '-l', '--selector', '--ttl', '--schedule', '--provider', '--bucket', '--plugins', '--secret-file', '-o', '--output', '--storage-location'], kubeFlags: ['--kubecontext', '--kubeconfig'] },
  { table: 'istioctl', valueFlags: ['-n', '--namespace', '--context', '-c', '--kubeconfig', '-i', '--istioNamespace', '-f', '--filename', '--set', '-s', '-r', '--revision', '-o', '--output', '--manifests', '-d', '--log_output_level', '--vklog'], kubeFlags: ['--context', '--kubeconfig', '-c'] },
  { table: 'kops', valueFlags: ['--name', '--state', '--config', '-v', '-o', '--output', '-f', '--filename', '--zones', '--node-count', '--node-size', '--control-plane-size', '--cloud', '--kubernetes-version', '--networking', '--ssh-public-key', '--cluster', '--instance-group', '--admin', '--kubeconfig'], targetFlags: ['--name'] },
  { table: 'kubeadm', valueFlags: ['--config', '--kubeconfig', '--cri-socket', '--cert-dir', '--rootfs', '-v', '--token', '--discovery-token-ca-cert-hash', '--pod-network-cidr', '--apiserver-advertise-address', '--control-plane-endpoint', '--node-name', '--kubernetes-version', '--ttl', '--description', '--usages', '--groups', '--certificate-key', '--ignore-preflight-errors', '--skip-phases', '--image-repository', '--service-cidr', '--upload-certs'] },
  { table: 'talosctl', valueFlags: ['-n', '--nodes', '-e', '--endpoints', '--context', '--talosconfig', '--cluster', '-f', '--file', '--image', '-p', '--patch', '--mode', '-m', '--from', '--to', '-o', '--output', '--name', '--config-patch', '--kubernetes-version', '--wait-timeout', '--system-labels-to-wipe', '--user-disks-to-wipe', '--workers', '--controlplanes', '--provisioner', '--state', '-k', '--tail', '-c', '--namespace'], envFlags: ['--context', '--cluster', '-n', '--nodes'] },
  { table: 'azd', valueFlags: ['-e', '--environment', '-C', '--cwd', '--subscription', '-l', '--location', '-t', '--template', '-b', '--branch', '--from-package', '--output', '-o', '--provider', '--scope', '--tenant-id'], envFlags: ['-e', '--environment'] },
  { table: 's3cmd', valueFlags: ['-c', '--config', '--access_key', '--secret_key', '--host', '--host-bucket', '--region', '--bucket-location', '--exclude', '--include', '--rexclude', '--rinclude', '--exclude-from', '--include-from', '--acl-grant', '--acl-revoke', '--mime-type', '-m', '--add-header', '--remove-header', '--storage-class', '-S', '--limit', '--limit-rate', '--expiry-days', '--expiry-date', '--expiry-prefix', '--server-side-encryption-kms-id', '--cf-default-root-object', '--multipart-chunk-size-mb', '--access_token', '--signature-v2', '--ws-index', '--ws-error', '--cache-file', '--encoding', '--add-encoding-exts', '--files-from', '--restore-days', '--restore-priority', '--stats', '-D'], dryFlags: ['-n'], recursive: ['-r', '--recursive', '--force'], uploads: true },
  { table: 's5cmd', valueFlags: ['--endpoint-url', '--profile', '--credentials-file', '--log', '--numworkers', '--retry-count', '--request-payer', '--stat', '--exclude', '--include', '--size-only', '--concurrency', '-c', '--part-size', '-p', '--sse', '--sse-kms-key-id', '--acl', '--cache-control', '--expires', '--storage-class', '--content-type', '--content-encoding', '--destination-region', '--source-region', '--raw', '--version-id', '--expire', '-e'], envFlags: ['--endpoint-url', '--profile'], uploads: true },
  { table: 'mc', valueFlags: ['-C', '--config-dir', '--limit-upload', '--limit-download', '--older-than', '--newer-than', '--attr', '--tags', '--storage-class', '--encrypt-key', '--enc-kms', '--enc-s3', '--enc-c', '--rewind', '--version-id', '--exclude', '--region', '--expire', '--custom-header', '-H', '--max-workers', '--md5', '--checksum', '--retention-mode', '--retention-duration', '--api', '--path'], uploads: true, special: mcSpecial },
  { table: 'azcopy', valueFlags: ['--delete-destination', '--include-pattern', '--exclude-pattern', '--include-path', '--exclude-path', '--log-level', '--output-type', '--cap-mbps', '--from-to', '--overwrite', '--block-size-mb', '--block-blob-tier', '--put-md5', '--check-md5', '--list-of-files', '--include-after', '--include-before', '--trusted-microsoft-suffixes', '--output-level', '--tenant-id', '--application-id', '--certificate-path', '--identity-client-id', '--login-type'], uploads: true, special: azcopySpecial },
  { table: 'rclone', valueFlags: ['--config', '--include', '--exclude', '--filter', '--include-from', '--exclude-from', '--filter-from', '--files-from', '--min-age', '--max-age', '--min-size', '--max-size', '--transfers', '--checkers', '--bwlimit', '--log-file', '--log-level', '--backup-dir', '--suffix', '--max-delete', '--max-transfer', '--retries', '--low-level-retries', '--stats', '--user-agent', '--tpslimit', '--compare-dest', '--copy-dest', '--drive-root-folder-id', '--s3-endpoint', '--header', '--header-upload', '--header-download', '--max-depth', '--order-by', '--buffer-size', '--password-command', '--timeout', '--contimeout', '--rc-addr', '--addr', '--vfs-cache-mode', '--cache-dir', '--temp-dir'], special: rcloneSpecial },
  { table: 'openstack', firstIsGroup: true, valueFlags: ['--os-cloud', '--os-region-name', '--os-auth-url', '--os-project-name', '--os-username', '--os-password', '--os-project-id', '-f', '--format', '-c', '--column', '--flavor', '--image', '--network', '--key-name', '--name', '--limit', '--marker', '--sort', '--long', '--os-compute-api-version'], envFlags: ['--os-cloud', '--os-project-name'] },
  { table: 'aws-nuke', valueFlags: ['-c', '--config', '--profile', '--access-key-id', '--secret-access-key', '--session-token', '--assume-role-arn', '--default-region', '--target', '--exclude', '--cloud-control', '--max-wait-retries', '--force-sleep', '--log-level', '-l'], dryFlags: [] },
  { table: 'cloud-nuke', valueFlags: ['--region', '--exclude-region', '--resource-type', '--exclude-resource-type', '--older-than', '--newer-than', '--log-level', '--config', '--project-id', '--timeout'] },
  // Image registries.
  { table: 'skopeo', valueFlags: ['--authfile', '--creds', '--src-creds', '--dest-creds', '--registries-conf', '--registries.d', '--policy', '--tmpdir', '--command-timeout', '--override-arch', '--override-os', '--format', '-f', '--src', '-s', '--dest', '-d', '--retry-times', '--cert-dir'] },
  { table: 'crane', valueFlags: ['--platform', '--format', '-f', '-b', '--base', '-t', '--new_tag', '-o', '--output', '-u', '--username', '-p', '--password'] },
  { table: 'regctl', valueFlags: ['--host', '--logopt', '--user-agent', '-v', '--verbosity', '--format', '--platform', '-p'] },
  { table: 'oras', valueFlags: ['-u', '--username', '-p', '--password', '--registry-config', '--to-registry-config', '--from-registry-config', '-a', '--annotation', '--artifact-type', '--platform', '-o', '--output', '--format', '--config'] },
  // Virtual clusters and cluster life cycle.
  { table: 'vcluster', valueFlags: ['-n', '--namespace', '--context', '--config', '--driver', '--log-output', '--project', '-f', '--values', '--server', '--chart-version', '-o', '--output'], kubeFlags: ['--context', '-n', '--namespace'] },
  { table: 'k0sctl', valueFlags: ['-c', '--config', '--kubeconfig-out'] },
  { table: 'k0s', valueFlags: ['--config', '-c', '--data-dir', '--debugListenOn'] },
  { table: 'rke', valueFlags: ['--config', '--name', '--ssh-agent-auth'], envFlags: ['--config'] },
  { table: 'clusterctl', valueFlags: ['--config', '-v', '--v', '--kubeconfig', '--kubeconfig-context', '-n', '--namespace', '-i', '--infrastructure', '-b', '--bootstrap', '-c', '--control-plane', '--core', '--to-kubeconfig'], kubeFlags: ['--kubeconfig-context', '--kubeconfig'] },
  { table: 'kwokctl', local: true, valueFlags: ['--name', '-c', '--config', '-v'] },
  { table: 'ctlptl', local: true, valueFlags: ['--name', '-f', '--filename', '-o', '--output', '--registry'] },
  { table: 'linkerd', valueFlags: ['--context', '--kubeconfig', '-n', '--namespace', '-L', '--linkerd-namespace', '--as', '--api-addr'], kubeFlags: ['--context', '--kubeconfig'] },
  { table: 'cilium', valueFlags: ['--context', '-n', '--namespace', '--helm-release-name', '--version', '--set', '--values', '-f'], kubeFlags: ['--context'] },
  { table: 'argo', recursive: ['--all', '--completed', '--older', '--prefix', '-l', '--selector'], valueFlags: ['--context', '--kubeconfig', '-n', '--namespace', '-s', '--argo-server', '--token', '--cluster', '--user', '-o', '--output', '-l', '--selector', '-p', '--parameter', '-f', '--parameter-file', '--older', '--prefix', '--status'], kubeFlags: ['--context', '--kubeconfig', '-n', '--namespace'] },
  { table: 'tkn', valueFlags: ['-c', '--context', '-k', '--kubeconfig', '-n', '--namespace', '-o', '--output', '-p', '--param', '-s', '--serviceaccount', '--label', '--keep'], kubeFlags: ['-c', '--context', '-k', '--kubeconfig', '-n', '--namespace'] },
  { table: 'virtctl', valueFlags: ['--context', '--kubeconfig', '-n', '--namespace', '-i', '--identity-file', '-c', '--command', '-l', '--username'], kubeFlags: ['--context', '--kubeconfig', '-n', '--namespace'] },
  { table: 'kubectx' }, { table: 'kubens' },
  { table: 'flarectl', valueFlags: ['--zone', '--id', '--name', '--content', '--type', '--ttl', '--account-id'], targetFlags: ['--zone'] },
  { table: 'stern', valueFlags: ['-n', '--namespace', '--context', '--kubeconfig', '-c', '--container', '-l', '--selector', '-s', '--since', '--tail', '-o', '--output', '-e', '--exclude', '-i', '--include', '--template', '--field-selector', '--max-log-requests'] },
  { table: 'k9s', valueFlags: ['-n', '--namespace', '--context', '--kubeconfig', '-c', '--command', '-l', '--logLevel', '-r', '--refresh', '--cluster', '--user', '--token', '--as'] },
  { table: 'openshift-install', valueFlags: ['--dir', '--log-level'] },
  { table: 'rosa', valueFlags: ['-c', '--cluster', '--profile', '--region', '-o', '--output', '--machinepool', '--replicas', '--instance-type', '--version', '--mode', '-m', '--role-arn', '--token'], targetFlags: ['-c', '--cluster'], envFlags: ['--profile'] },
  { table: 'sst', valueFlags: ['--config', '--region', '--profile', '--role-arn', '--target', '--print-logs', '--fallback'], envFlags: ['--stage', '--profile'] },
  { table: 'cf', valueFlags: ['-o', '-s', '-u', '-p', '-a', '-f', '-b', '-c', '-i', '-m', '-k', '-n', '-d', '--hostname', '--path', '--strategy', '--vars-file', '--var', '--docker-image', '--docker-username', '--buildpack', '--command', '--stack', '--health-check-type', '--origin', '--sso-passcode', '-t', '-X', '-H'] },
  { table: 'dokku', splitColon: true, valueFlags: ['--app'] },
  { table: 'scw', firstIsGroup: true, valueFlags: ['-p', '--profile', '-c', '--config', '-o', '--output', '-D'], envFlags: ['-p', '--profile'] },
  { table: 'civo', firstIsGroup: true, valueFlags: ['--region', '--config', '-o', '--output', '-f', '--fields'] },
  { table: 'vultr-cli', firstIsGroup: true, valueFlags: ['--config', '-o', '--output'] },
  { table: 'upctl', firstIsGroup: true, valueFlags: ['--config', '-o', '--output', '-t', '--client-timeout'] },
  { table: 'exo', firstIsGroup: true, valueFlags: ['-C', '--config', '-A', '--use-account', '-O', '--output-format', '-z', '--zone'] },
  { table: 'ibmcloud', firstIsGroup: true, valueFlags: ['-r', '-g', '-c', '-o', '-s', '--apikey', '-a', '--output', '-q'] },
  { table: 'oci', firstIsGroup: true, valueFlags: ['--profile', '--config-file', '--region', '--auth', '--output', '--query', '--endpoint', '--compartment-id', '-c', '--namespace', '-ns', '--bucket-name', '-bn', '--file', '--name', '--prefix'], envFlags: ['--profile'], targetFlags: ['--bucket-name', '-bn'] },
  { table: 'aliyun', firstIsGroup: true, valueFlags: ['--profile', '-p', '--region', '--endpoint', '--mode', '--access-key-id', '--access-key-secret', '-e', '-i', '-k', '--include', '--exclude'], envFlags: ['--profile', '-p'], recursive: ['-r', '--recursive'], uploads: true },
  { table: 'koyeb', firstIsGroup: true, valueFlags: ['--config', '-c', '--token', '--url', '-o', '--output', '--organization'] },
];

for (const o of TABLE_TOOLS) readers[o.name ?? o.table] = tableReader(o);
for (const alias of Object.keys(ALIASES)) {
  const to = ALIASES[alias];
  const src = to !== undefined ? TABLE_TOOLS.find((o) => o.table === to) : undefined;
  if (src) readers[alias] = tableReader({ ...src, name: alias });
}

/** Readers for cloud and infrastructure command line tools, keyed by tool name ("aws", "kubectl"). */
export const cloudReaders: Record<string, CliReader> = readers;

/** How many subcommands each tool's table names (for reports and tests). */
export function cloudTableSizes(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of Object.keys(TABLES)) out[key] = tableFor(key).size;
  out['aws'] = Object.keys(AWS_EXPLICIT).length;
  out['kubectl'] = Object.keys(KUBE_TABLE).length + 4;
  out['terraform'] = Object.keys(TF_TABLE).length;
  out['gsutil'] = Object.keys(GSUTIL_TABLE).length;
  out['bq'] = Object.keys(BQ_TABLE).length + 2;
  return out;
}
