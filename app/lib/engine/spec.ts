/**
 * Effect engine: interprets the knowledge tables.
 *
 * hooks/dashclaw_engine/spec.json is built from engine-spec/ by
 * scripts/build-engine-spec.mjs. This module resolves a command against the
 * ToolSpec of its program: aliases, flags that take values, the longest
 * subcommand match, verb rules, the fallback, `when` overrides, the target, the
 * environment class, SQL extraction, nested commands and the phrase.
 *
 * Built in handlers (handlers.ts) take over when an entry names one.
 */

import specData from '../../../hooks/dashclaw_engine/spec.json';
import {
  HANDLERS, remoteCode, BACKUP_COPIES, afterSql, awkText, baseCwd, carrySecret, dataEffect, deleteVerdict, downloads, exposureOf, flowIntoSink, fromHost, generatedSql, hasRules, helpSentence, httpieRequest, knownFlow, listedThings, pathClass, reachesHost, ruleHit, sayV, scriptBody,
  secretSource, soften, sqlAccess, textTool, writeVerdict,
} from './handlers';
import { classifyEnv } from './paths';
import { analyzeRedis } from './sql';
import type { SqlRead } from './sql';
import type { Effect, EffectKind, Level, SpecCondition, SpecEntry, SqlFinding, ToolSpec } from './types';
import type { Arg, Flow, Inv, Opt, Walk } from './util';
import {
  addOnce, baseName, emit, fill, fx, has, joinShow, mergeFlow, mkArg, nameList, optHas, optValue, optValues, own, passFlow, showTarget, splitArgs, mkFlow,
} from './util';

interface SpecFile {
  tools: Record<string, ToolSpec>;
  aliases: Record<string, string>;
  tables: Record<string, unknown>;
}

interface ReaderTable {
  /** Programs that print the content of the files they are given. */
  readers: string[];
  /** Programs whose first positional is a pattern or a program, not a file. */
  scriptFirst: string[];
  /** Flags that carry the pattern instead, which makes every positional a file. */
  scriptFlags: string[];
  /** Flags that stop a program from printing content (counting, quiet checks). */
  quiet: Record<string, string[]>;
  /** Subcommand words that mark a secret manager, where loading a secret file is the point. */
  secretManagers: string[];
}

const SPEC = specData as unknown as SpecFile;
const NO_STRINGS: string[] = [];
const READERS: ReaderTable = readerTable();

const ENV_DOMAINS = ['db', 'cloud', 'k8s', 'iac', 'platform'];
const PATH_DOMAINS = ['fs', 'text', 'misc', 'build', 'lang'];
const SEND_DOMAINS = ['cloud', 'platform', 'net'];
const PATH_MARK_DOMAINS = ['net', 'lang', 'sys', 'misc', 'build', 'pkg'];
const ACCESS_DOMAINS = ['cloud', 'platform', 'k8s', 'iac'];
/** Settings that name a database, not the server it lives on. */
const DB_NAME_SETTINGS = ['-d', '--dbname', '-D', '--database', '--db', 'PGDATABASE', 'MYSQL_DATABASE'];
/** Tools where a.b names a table inside the database a. Elsewhere a is a schema. */
const DB_DOT_TABLE = ['mysql', 'mariadb', 'mycli', 'clickhouse-client', 'clickhouse', 'singlestore', 'tidb'];
/** Subcommands that act on the files of the working folder, and the files they take. */
const DEPLOY_RE = /(?:^| )(?:apply|deploy|up|publish|push|sync|install|upgrade)(?: |$)/;
const DEPLOY_FILE_RE = /[.](?:tf|tfvars|rules|json|ya?ml|hcl|bicep|toml|ts|py)$/;
const TEXT_TOOLS = ['tr', 'rev', 'tac', 'sort', 'uniq', 'column', 'fmt', 'pr', 'expand', 'unexpand', 'iconv', 'dos2unix'];
const PREVIEW_FLAGS = ['--help', '--dry-run', '--dryrun', '--dry_run', '--check', '--whatif'];
const STDIN_WORDS = ['-', '@-', '/dev/stdin', '@/dev/stdin', 'file:///dev/stdin', 'fileb:///dev/stdin'];

const SUB_WORD_RE = /^[A-Za-z][A-Za-z0-9:_-]*$/;
const VERSION_TAIL_RE = /-?[0-9][0-9.]*$/;
const PATHISH_RE = /[/.~$*\\]/;
const SECRETISH_RE = /(?:[.]config\/|\.env|id_[a-z0-9]+|\.pem|\.key|\.p12|\.pfx|\.ppk|\.jks|\.kdbx|keystore|secret|credential|\.ssh|\.aws|\.kube|\.npmrc|\.netrc|\.pgpass|\.pypirc|token|tfvars|tfstate|htpasswd|\.docker\/config)/;
const DROP_ROLE_RE = /[Dd][Rr][Oo][Pp][ \t\r\n]+(?:[Uu][Ss][Ee][Rr]|[Rr][Oo][Ll][Ee]|[Ll][Oo][Gg][Ii][Nn])[ \t\r\n]/;
const BARE_NAME_RE = /^[A-Za-z0-9_-]+$/;
const ENV_WORD_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const AWK_KEYS_RE = /^(?:END[ ]*|NR[^{}]*|\$1[^{}]*|!?\/[^{}]*\/[ ]*)?\{[ ]*print +(?:\$1|NR|NF|FNR|length)(?: *, *(?:\$1|NR|NF|FNR))*[ ]*;?[ ]*\}$/;
/** The mark between a name and its value. -F= and -d= are read as a flag with an empty value. */
const KEY_ENDS = ['=', ':', '', ' = ', ' *= *'];
const GREP_SECTION_RE = /^\^(?:\\\[|\[\[\])/;
/** A jq program whose last step gives names or a number, or that reads the metadata of a stored object. */
const JQ_KEYS_RE = /^[^,]*(?:^|[|. (])(?:keys|keys_unsorted|length)(?: ?\[ ?\])?\)?(?: ?\| ?(?:length|sort|\.\[\]|join\("[^"]*"\)))*[ ]*$|^[^,]*to_entries ?(?:\| ?\.)?\[\][ |]*\.key[ ]*$|^\.(?:items\[\] ?\|? ?\.)?metadata\.[A-Za-z.]+$/;
const GREP_KEYS_RE = /^\^[^.=]*=?$/;
const GAPS_RE = /[ \t\r\n]+/g;
const SQL_SHELL_RE = /^(?:\\![ \t]*|\.shell[ \t]+|\.system[ \t]+|system[ \t]+)/;

function readerTable(): ReaderTable {
  const raw = own(SPEC.tables, 'content-readers') as Partial<ReaderTable> | null;
  return {
    readers: raw !== null && raw.readers !== undefined ? raw.readers : [],
    scriptFirst: raw !== null && raw.scriptFirst !== undefined ? raw.scriptFirst : [],
    scriptFlags: raw !== null && raw.scriptFlags !== undefined ? raw.scriptFlags : [],
    quiet: raw !== null && raw.quiet !== undefined ? raw.quiet : {},
    secretManagers: raw !== null && raw.secretManagers !== undefined ? raw.secretManagers : [],
  };
}

/* ------------------------------------------------------------------ */
/* Load time: inheritance, subcommand depth, regexes                     */
/* ------------------------------------------------------------------ */

const RE: Record<string, RegExp | null> = {};
const SUB_DEPTH: Record<string, number> = {};

function compileRe(src: string): RegExp | null {
  const known = own(RE, src);
  if (known !== null) return known;
  if (Object.prototype.hasOwnProperty.call(RE, src)) return null;
  let re: RegExp | null = null;
  try {
    re = new RegExp(src); // port: re.compile(src, re.ASCII)
  } catch {
    re = null;
  }
  RE[src] = re;
  return re;
}

function compileEntry(e: SpecEntry | undefined): void {
  if (e === undefined) return;
  const cond = e as SpecCondition & SpecEntry;
  if (cond.re !== undefined) compileRe(cond.re);
  if (cond.all !== undefined) {
    for (const c of cond.all) {
      if (c.re !== undefined) compileRe(c.re);
    }
  }
  if (e.when !== undefined) {
    for (const item of e.when) compileEntry(item);
  }
}

function prepare(): void {
  for (const name of Object.keys(SPEC.tools)) {
    const t = SPEC.tools[name] as ToolSpec;
    if (t.inherit !== undefined) {
      const base = own(SPEC.tools, t.inherit);
      if (base !== null) {
        if (t.sub === undefined) t.sub = base.sub;
        if (t.verbs === undefined) t.verbs = base.verbs;
        if (t.fallback === undefined) t.fallback = base.fallback;
        if (t.valueFlags === undefined) t.valueFlags = base.valueFlags;
        if (t.skipWords === undefined) t.skipWords = base.skipWords;
        if (t.always === undefined) t.always = base.always;
      }
    }
  }
  for (const name of Object.keys(SPEC.tools)) {
    const t = SPEC.tools[name] as ToolSpec;
    let depth = 0;
    if (t.sub !== undefined) {
      for (const key of Object.keys(t.sub)) {
        compileEntry(t.sub[key]);
        if (key === '') continue;
        const n = key.split(' ').length;
        if (n > depth) depth = n;
      }
    }
    SUB_DEPTH[name] = depth;
    if (t.verbs !== undefined) {
      for (const v of t.verbs) compileEntry(v);
    }
    compileEntry(t.fallback);
    if (t.always !== undefined) {
      for (const item of t.always) compileEntry(item);
    }
  }
}

prepare();

/** A shared table of spec.json by file name ("paths", "hosts", "win-aliases"), or null. */
export function specTable(name: string): unknown {
  return own(SPEC.tables, name);
}

/** The ToolSpec for a program name (already lower case, no directory). */
export function lookupTool(name: string): ToolSpec | null {
  const direct = own(SPEC.tools, name);
  if (direct !== null) return direct;
  const alias = own(SPEC.aliases, name);
  if (alias !== null) return own(SPEC.tools, alias);
  // mkfs.ext4, python3.11, gcc-12
  const dot = name.indexOf('.');
  if (dot > 0 && name.slice(0, dot) === 'mkfs') return own(SPEC.tools, 'mkfs');
  const m = VERSION_TAIL_RE.exec(name);
  if (m !== null && m.index > 0) {
    const stem = name.slice(0, m.index);
    const again = own(SPEC.tools, stem);
    if (again !== null) return again;
    const alias2 = own(SPEC.aliases, stem);
    if (alias2 !== null) return own(SPEC.tools, alias2);
  }
  return null;
}

export function toolDomain(name: string): string {
  const t = lookupTool(name);
  return t === null ? '' : t.domain;
}

/* ------------------------------------------------------------------ */
/* Matching                                                             */
/* ------------------------------------------------------------------ */

interface MatchCtx {
  w: Walk;
  spec: ToolSpec;
  opts: Opt[];
  /** Positionals after the subcommand. */
  pos: Arg[];
  /** Every word after the subcommand, flags and flag values included, then the text of the files and input the call hands over. */
  words: string[];
  env: Record<string, Arg>;
  /** Environment class once computed, '' before. */
  envClass: string;
}

function envWordsOf(m: MatchCtx): string[] {
  const out: string[] = [];
  const env = m.spec.env;
  if (env === undefined) return out;
  const db = m.spec.domain === 'db';
  // aws_db_instance.db is a resource of that name, not a database file
  const address = m.spec.domain === 'iac';
  if (env.flags !== undefined) {
    for (const flag of env.flags) {
      for (const v of optValues(m.opts, [flag])) out.push(db && has(DB_NAME_SETTINGS, flag) ? databaseWord(v.text) : address ? v.text.replace(/[.](?:db|sqlite3?)$/, '') : v.text);
    }
  }
  if (env.fileFlags !== undefined) {
    // a settings file says something about the target by its name, never by the folder it lies in
    for (const v of optValues(m.opts, env.fileFlags)) out.push(baseName(v.text));
  }
  if (env.vars !== undefined) {
    for (const name of env.vars) {
      const local = own(m.env, name);
      const value = local !== null ? local : own(m.w.vars, name);
      if (value !== null) out.push(db && has(DB_NAME_SETTINGS, name) ? databaseWord(value.text) : value.text);
    }
  }
  if (env.positional === true) {
    for (const p of m.pos) {
      if (!isInputFile(m.w, p)) out.push(db ? databaseWord(p.text) : p.text);
    }
  }
  if (m.spec.domain === 'iac' && classifyEnv(out) === 'unknown') {
    const at = folderWord(m.w);
    if (at !== '') out.push(at);
  }
  return out;
}

/** A file handed to the call says nothing about the target: a process substitution, file://x, @x, or a file the call wrote. */
function isInputFile(w: Walk, a: Arg): boolean {
  const t = a.text;
  if (t.startsWith('<(') || t.startsWith('@') || t.startsWith('file://') || t.startsWith('fileb://')) return true;
  return own(w.files, t) !== null && PATHISH_RE.test(t);
}

/** Marks a bare database name, so that hostWords can tell it from a server. */
function databaseWord(text: string): string {
  return BARE_NAME_RE.test(text) ? 'db=' + text : text;
}

/** The environment words without the database the connection opens. */
function hostWords(words: string[]): string[] {
  const out: string[] = [];
  for (const word of words) {
    if (word.startsWith('db=')) continue;
    const at = word.indexOf('://');
    if (at < 0) {
      out.push(word);
      continue;
    }
    const slash = word.indexOf('/', at + 3);
    out.push(slash < 0 ? word : word.slice(0, slash));
  }
  return out;
}

/** The folder an infrastructure tool works in: a cd inside the call, or the last part of the starting folder. */
function folderWord(w: Walk): string {
  const base = baseCwd(w);
  if (w.cwd !== '' && w.cwd !== base) return base !== '' && w.cwd.startsWith(base + '/') ? w.cwd.slice(base.length + 1) : w.cwd;
  return base === '' ? '' : baseName(base);
}

function envOf(m: MatchCtx): string {
  if (m.envClass !== '') return m.envClass;
  const env = m.spec.env;
  if (env !== undefined && env.fixed !== undefined) m.envClass = env.fixed;
  else m.envClass = classifyEnv(envWordsOf(m));
  return m.envClass;
}

function condHolds(c: SpecCondition, m: MatchCtx): boolean {
  if (c.flag !== undefined && !optHas(m.opts, c.flag)) return false;
  if (c.noflag !== undefined && optHas(m.opts, c.noflag)) return false;
  if (c.re !== undefined) {
    const re = compileRe(c.re);
    if (re === null) return false;
    if (c.pos !== undefined) {
      const a = m.pos[c.pos];
      if (a === undefined || !re.test(a.text)) return false;
    } else {
      let hit = false;
      for (const t of m.words) {
        if (re.test(t)) {
          hit = true;
          break;
        }
      }
      if (!hit) return false;
    }
  } else if (c.pos !== undefined && m.pos[c.pos] === undefined) {
    return false;
  }
  if (c.env !== undefined && !has(c.env, envOf(m))) return false;
  if (c.all !== undefined) {
    for (const inner of c.all) {
      if (!condHolds(inner, m)) return false;
    }
  }
  return true;
}

function emptyObject(o: object): boolean {
  return Object.keys(o).length === 0; // port: len(o) == 0
}

/** A copy of base with the fields of an override laid over it. */
function overlay(base: SpecEntry, over: SpecEntry): SpecEntry {
  const out: SpecEntry = {
    kind: base.kind, level: base.level, rule: base.rule, target: base.target, say: base.say, sayNoTarget: base.sayNoTarget,
    flags: base.flags, envSensitive: base.envSensitive, handler: base.handler, sql: base.sql, exec: base.exec, valueFlags: base.valueFlags,
  };
  if (over.kind !== undefined) out.kind = over.kind;
  if (over.level !== undefined) {
    out.level = over.level;
    if (over.rule === undefined && over.level === 0) out.rule = '';
  }
  if (over.rule !== undefined) out.rule = over.rule;
  if (over.target !== undefined) out.target = over.target;
  if (over.say !== undefined) {
    out.say = over.say;
    out.sayNoTarget = over.sayNoTarget;
  } else if (over.sayNoTarget !== undefined) {
    out.sayNoTarget = over.sayNoTarget;
  }
  if (over.flags !== undefined) {
    const merged: string[] = out.flags === undefined ? [] : out.flags.slice();
    for (const f of over.flags) addOnce(merged, f);
    out.flags = merged;
  }
  if (over.envSensitive !== undefined) out.envSensitive = over.envSensitive;
  if (over.handler !== undefined) out.handler = over.handler;
  if (over.sql !== undefined) out.sql = emptyObject(over.sql) ? undefined : over.sql;
  if (over.exec !== undefined) out.exec = emptyObject(over.exec) ? undefined : over.exec;
  return out;
}

function applyWhen(base: SpecEntry, list: Array<SpecCondition & SpecEntry> | undefined, m: MatchCtx): SpecEntry {
  if (list === undefined) return base;
  let cur = base;
  for (const item of list) {
    if (!condHolds(item, m)) continue;
    cur = overlay(cur, item);
    if (item.when !== undefined) cur = applyWhen(cur, item.when, m);
  }
  return cur;
}

interface SubMatch {
  entry: SpecEntry | null;
  /** Subcommand words for the phrase. */
  sub: string;
  /** How many leading positionals the subcommand took. */
  taken: number;
}

function matchSub(spec: ToolSpec, pos: Arg[]): SubMatch {
  const sub = spec.sub;
  if (sub !== undefined) {
    if (pos.length === 0) {
      const bare = own(sub, '');
      if (bare !== null) return { entry: bare, sub: '', taken: 0 };
    }
    let depth = own(SUB_DEPTH, spec.tool);
    if (depth === null) depth = 0;
    if (depth > pos.length) depth = pos.length;
    for (let n = depth; n >= 1; n -= 1) {
      let key = '';
      for (let i = 0; i < n; i += 1) key += (i === 0 ? '' : ' ') + (pos[i] as Arg).text;
      const hit = own(sub, key);
      if (hit !== null) return { entry: hit, sub: key, taken: n };
    }
  }
  // leading words that read like subcommands
  const words: string[] = [];
  for (const p of pos) {
    if (words.length >= 6 || p.dyn || !SUB_WORD_RE.test(p.text)) break;
    words.push(p.text);
  }
  if (spec.verbs !== undefined) {
    for (let k = words.length - 1; k >= 0; k -= 1) {
      const word = words[k] as string;
      for (const v of spec.verbs) {
        const re = compileRe(v.re);
        if (re !== null && re.test(word)) return { entry: v, sub: words.slice(0, k + 1).join(' '), taken: k + 1 };
      }
    }
  }
  if (spec.fallback !== undefined) return { entry: spec.fallback, sub: words.length > 0 ? (words[0] as string) : '', taken: 0 };
  if (sub !== undefined && pos.length > 0) {
    const bare = own(sub, '');
    // a tool with no subcommands at all: its one entry takes every call
    if (bare !== null && own(SUB_DEPTH, spec.tool) === 0) return { entry: bare, sub: '', taken: 0 };
  }
  return { entry: null, sub: words.join(' '), taken: 0 };
}

function wordsAfter(args: Arg[], skip: Arg[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (skip.indexOf(a) >= 0) continue;
    out.push(a.text);
    if (a.text.startsWith('--')) {
      const eq = a.text.indexOf('=');
      if (eq > 0) out.push(a.text.slice(eq + 1));
    }
  }
  return out;
}

/** Text of the files this call wrote or that came with it, for words that name one: a policy, a manifest, a request body. */
function handedText(w: Walk, args: Arg[], stdin: Flow | null): string[] {
  const out: string[] = [];
  const known = w.ctx.files !== undefined || Object.keys(w.files).length > 0;
  let piped = false;
  for (const a of args) {
    if (a.flow !== null) {
      const text = a.flow.text !== null ? a.flow.text : a.flow.made;
      if (text !== '') addOnce(out, text.replace(GAPS_RE, ' '));
    }
    const eq = a.text.indexOf('=');
    const word = a.text.startsWith('-') && eq > 0 ? a.text.slice(eq + 1) : a.text;
    if (has(STDIN_WORDS, word)) piped = true;
    else if (known && word !== '' && !word.startsWith('-')) {
      const body = scriptBody(w, mkArg(fileOperand(word)));
      if (body !== null) addOnce(out, body.replace(GAPS_RE, ' '));
    }
  }
  if (piped && stdin !== null && stdin.text !== null) addOnce(out, stdin.text.replace(GAPS_RE, ' '));
  return out;
}

/** Files the call wrote that a deploy of the working folder picks up without naming them. */
function deployText(w: Walk, spec: ToolSpec, sub: string): string[] {
  const out: string[] = [];
  if (!has(ACCESS_DOMAINS, spec.domain) || !DEPLOY_RE.test(sub)) return out;
  for (const path of Object.keys(w.files)) {
    const f = w.files[path] as Flow;
    if (f.text !== null && DEPLOY_FILE_RE.test(path)) addOnce(out, f.text.replace(GAPS_RE, ' '));
  }
  return out;
}

/** The whole command as one line for the line rules. A folder that is the root or a home adds a mark at the end. */
function commandLine(w: Walk, spec: ToolSpec, args: Arg[], pos: Arg[], texts: string[], out: string): string {
  let line = spec.tool;
  for (const a of args) line += ' ' + a.text;
  for (const t of texts) line += ' ' + t;
  if (has(PATH_MARK_DOMAINS, spec.domain)) {
    let marked = false;
    for (const p of pos) {
      const cls = pathClass(w, p);
      if (cls === 'root' || cls === 'home') marked = true;
    }
    if (marked) line += ' @home';
    const here = w.cwd === '' ? '' : pathClass(w, mkArg(w.cwd));
    if (here === 'root' || here === 'home') line += ' @cwdhome';
  }
  if (out === 'file' || out === 'pipe') line += ' >' + out;
  return line;
}

/* ------------------------------------------------------------------ */
/* SQL                                                                  */
/* ------------------------------------------------------------------ */

const SQL_SAY: Record<string, string[]> = {
  select: ['reads rows from {target}', 'reads from the database'],
  insert: ['adds rows to {target}', 'adds rows to the database'],
  update_where: ['updates some rows in {target}', 'updates some rows'],
  delete_where: ['deletes some rows from {target}', 'deletes some rows'],
  ddl_create: ['creates {target} in the database', 'creates a database object'],
  ddl_alter: ['changes the structure of {target}', 'changes the database structure'],
  drop_database: ['drops the database {target}', 'drops a database'],
  drop_schema: ['drops the schema {target}', 'drops a schema'],
  drop_table: ['drops the table {target}', 'drops a table'],
  drop_other: ['drops {target} from the database', 'drops a database object'],
  truncate: ['empties the table {target}', 'empties a table'],
  delete_all: ['deletes every row from {target}', 'deletes every row from a table'],
  update_all: ['updates every row in {target}', 'updates every row in a table'],
  alter_drop: ['drops a column from {target}', 'drops a column'],
  grant: ['changes database permissions on {target}', 'changes database permissions'],
  copy_out: ['exports data from {target}', 'exports data from the database'],
  other: ['runs a database command on {target}', 'runs a database command'],
};

const ENV_SUFFIX: Record<string, string> = {
  test: ' in a test database',
  local: ' in a local database',
  production: ' in a production database',
  unknown: '',
};

function worstEnv(a: string, b: string): string {
  const order = ['test', 'local', 'unknown', 'production'];
  return order.indexOf(b) > order.indexOf(a) ? b : a;
}

/** Level of a destructive action after the environment is taken into account. */
function envLevel(level: Level, env: string): Level {
  if (env === 'test') return 0;
  if (env === 'local' && level === 2) return 1;
  return level;
}

/** Class of the object a statement destroys. A database the statement names replaces the one the connection opened. */
function objectEnv(w: Walk, op: string, name: string, envWords: string[], tool: string): string {
  let env = '';
  if (name === '') env = classifyEnv(envWords);
  // a file that the statements attached is another database than the one that was opened
  else if (name.startsWith('/') || name.startsWith('~') || name.startsWith('./') || name.startsWith('../')) env = classifyEnv([name]);
  else if (op === 'drop_database') env = classifyEnv(hostWords(envWords).concat([name]));
  else {
    const parts = name.split('.');
    const qualified = parts.length === 3 || (parts.length === 2 && has(DB_DOT_TABLE, tool));
    env = qualified ? classifyEnv(hostWords(envWords).concat([parts[0] as string, parts[parts.length - 1] as string])) : classifyEnv(envWords.concat([name]));
  }
  return env === 'local' ? tunnelEnv(w) : env;
}

/** A local port that a tunnel opened earlier in the call leads to another machine. */
function tunnelEnv(w: Walk): string {
  for (const e of w.effects) {
    const forwards = (e.op === 'ssh.session' && e.rule === 'G.tunnel') || e.op === 'kubectl.port-forward' || e.op.startsWith('cloud-sql-proxy') || e.op.startsWith('gcloud.sql.connect');
    if (!forwards) continue;
    if (e.targetClass === 'test' || e.targetClass === 'local' || e.targetClass === 'local_host') return e.targetClass === 'test' ? 'test' : 'local';
    const named = classifyEnv([e.target]);
    return named === 'local' ? 'unknown' : named;
  }
  return 'local';
}

/** Rights, passwords and row security changed by database text. */
function accessEffects(w: Walk, text: string, envWords: string[], tool: string): void {
  const hits = sqlAccess(text);
  if (hits.length === 0) return;
  let env: string = classifyEnv(envWords);
  if (env === 'local') env = tunnelEnv(w);
  for (const h of hits) {
    const level = envLevel(2, env);
    const say = h.say + (own(ENV_SUFFIX, env) === null ? '' : (ENV_SUFFIX[env] as string));
    let known = false;
    for (const e of w.effects) {
      if (e.op === h.op && e.say === say) known = true;
    }
    if (!known) emit(w, fx('change', h.op, tool, '', env, level, level === 2 ? h.rule : level === 1 ? 'G.local_db' : '', say));
  }
}

/** Database statements that reach past tables: secrets of the vault, a database taken away, the files of a stage. */
function storedLoss(w: Walk, object: string, envWords: string[], tool: string): boolean {
  const vault = object === 'vault secrets';
  const offline = object.startsWith('offline ');
  if (!vault && !offline && !object.startsWith('files @')) return false;
  const name = vault ? '' : object.slice(offline ? 8 : 6);
  const env = objectEnv(w, offline ? 'drop_database' : 'other', name, envWords, tool);
  const level = envLevel(2, env);
  const rule = level === 2 ? (vault ? 'H5.read_secret' : offline ? 'H9.db_shutdown' : 'H3.storage') : level === 1 ? 'G.local_db' : '';
  const say = vault ? 'reads decrypted secrets from the database vault' : offline ? 'takes the database {target} offline' : 'deletes the files stored in {target}';
  emit(w, fx(vault ? 'read' : 'destroy', vault ? 'sql.vault' : offline ? 'sql.offline' : 'sql.stage_files', tool, name, env, level, rule, fill(say, { target: showTarget(name) }) + (own(ENV_SUFFIX, env) ?? '')));
  return true;
}

/** Effects of SQL, Mongo or Redis findings against the target named by envWords. */
export function sqlEffects(w: Walk, findings: SqlFinding[], text: string, envWords: string[], tool: string): void {
  accessEffects(w, text, envWords, tool);
  for (const f of findings) {
    if ((f as SqlRead).dynamic === true) {
      w.understood = false;
      emit(w, fx('exec', 'exec.dynamic', tool, '', 'dynamic', 1, 'N.dynamic_command', 'runs database commands nested too deeply to be read'));
      continue;
    }
    let env = 'test';
    const names = f.object === '' ? [''] : f.object.split(', ');
    for (const name of names) env = worstEnv(env, objectEnv(w, f.op, name, envWords, tool));
    if (f.op === 'other' && SQL_SHELL_RE.test(f.object)) {
      const m = SQL_SHELL_RE.exec(f.object);
      const cmd = m === null ? '' : f.object.slice(m[0].length);
      w.api.runText(w, cmd, 'posix', null, 'tty');
      continue;
    }
    if (f.op === 'other' && storedLoss(w, f.object, envWords, tool)) continue;
    const pair = own(SQL_SAY, f.op);
    const phrases = pair === null ? ['runs a database command on {target}', 'runs a database command'] : pair;
    let say = f.object === '' ? (phrases[1] as string) : fill(phrases[0] as string, { target: showTarget(f.object) });
    let kind: EffectKind = 'change';
    if (f.op === 'select' || f.op === 'copy_out') kind = 'read';
    // rows that were deleted or overwritten do not come back, however few they are
    if (f.op === 'delete_where' || f.op === 'update_where') kind = 'destroy';
    let level: Level = 0;
    let rule = '';
    if (f.op === 'other' && f.object === 'shutdown') {
      level = envLevel(2, env);
      rule = level === 2 ? 'H9.db_shutdown' : level === 1 ? 'G.local_db' : '';
      say = 'shuts down the database server';
      kind = 'destroy';
    } else if (f.destructive) {
      kind = 'destroy';
      level = envLevel(2, env);
      const lockout = f.op === 'drop_other' && DROP_ROLE_RE.test(text);
      if (level === 2) rule = lockout ? 'H10.lockout' : 'H2.' + f.op;
      else if (level === 1) rule = 'G.local_db';
      if (lockout) say = f.object === '' ? 'drops a database user or role' : fill('drops the database user or role {target}', { target: showTarget(f.object) });
    }
    if (kind === 'destroy') say += own(ENV_SUFFIX, env) === null ? '' : (ENV_SUFFIX[env] as string);
    emit(w, fx(kind, 'sql.' + f.op, tool, f.object, env, level, rule, say));
  }
}

function runSqlText(w: Walk, text: string, envWords: string[], tool: string, dialect: string): void {
  if (dialect === 'redis') {
    sqlEffects(w, analyzeRedis([text]), text, envWords, tool);
    return;
  }
  accessEffects(w, text, envWords, tool);
  w.api.runSql(w, text, envWords, tool, dialect);
}

/* ------------------------------------------------------------------ */
/* Running a table entry                                                */
/* ------------------------------------------------------------------ */

function targetOf(entry: SpecEntry, m: MatchCtx): Arg | null {
  const t = entry.target;
  if (t === undefined) return null;
  if (t.flag !== undefined) {
    const v = optValue(m.opts, t.flag);
    if (v !== null) return v;
  }
  if (t.pos !== undefined) {
    const p = m.pos[t.pos];
    if (p !== undefined) return p;
  }
  if ((t.rest === true || t.names === true) && m.pos.length > 0) {
    const joined = mkArg(joinShow(m.pos));
    let dynamic = 0;
    for (const p of m.pos) {
      if (p.dyn) dynamic += 1;
    }
    joined.dyn = t.names === true ? dynamic === m.pos.length : dynamic > 0;
    return joined;
  }
  return null;
}

function isQuiet(spec: ToolSpec, opts: Opt[]): boolean {
  const flags = own(READERS.quiet, spec.tool);
  return flags !== null && optHas(opts, flags);
}

/** True when a reader is asked for setting names only: cut -d= -f1, awk -F= '{print $1}', grep -o '^[A-Z_]*'. */
function keysOnly(spec: ToolSpec, m: MatchCtx): boolean {
  if (spec.tool === 'cut') {
    const d = optValue(m.opts, ['-d', '--delimiter']);
    const f = optValue(m.opts, ['-f', '--fields']);
    if (d === null || f === null) return false;
    // host:port:database:user:password, the last field is the secret one
    if (d.text === ':' && m.pos.length === 1 && (m.pos[0] as Arg).text.endsWith('.pgpass')) return /^[1-4](?:[-,][1-4])*$/.test(f.text);
    return has(KEY_ENDS, d.text) && f.text === '1';
  }
  const program = m.pos.length > 0 ? (m.pos[0] as Arg).text : '';
  if (spec.tool === 'awk') {
    const d = optValue(m.opts, ['-F', '--field-separator']);
    const counts = /^[^$]*$/.test(program.split('$1').join('')) && program.indexOf('$1') < 0;
    return AWK_KEYS_RE.test(program) && (counts || (d !== null && has(KEY_ENDS, d.text)));
  }
  if (spec.tool === 'jq' || spec.tool === 'yq') return JQ_KEYS_RE.test(program);
  if (spec.tool === 'grep' || spec.tool === 'rg') {
    if (GREP_SECTION_RE.test(program)) return true;
    return optHas(m.opts, ['-o', '--only-matching']) && GREP_KEYS_RE.test(program.split('[^=]').join('[a]'));
  }
  return false;
}

/** Strip the prefixes that mean "read this file": @file, file://x, name=@file. */
function fileOperand(text: string): string {
  let t = text;
  const eq = t.indexOf('=@');
  if (eq > 0) t = t.slice(eq + 2);
  else if (t.startsWith('@')) t = t.slice(1);
  if (t.startsWith('fileb://')) t = t.slice(8);
  else if (t.startsWith('file://')) t = t.slice(7);
  return t;
}

function managesSecrets(spec: ToolSpec, sub: string): boolean {
  const words = (spec.tool + ' ' + sub).split(/[ :_-]/);
  for (const word of words) {
    if (has(READERS.secretManagers, word)) return true;
  }
  return false;
}

/** The rule for path shaped words of a table driven tool. Returns the flow the command prints. */
function pathRule(w: Walk, spec: ToolSpec, m: MatchCtx, e: Effect, inv: Inv): Flow | null {
  let out: Flow | null = null;
  const kind = e.kind;
  const reader = kind === 'read' && has(READERS.readers, spec.tool);
  const quiet = reader && (isQuiet(spec, m.opts) || keysOnly(spec, m));
  let files = m.pos;
  if (reader && has(READERS.scriptFirst, spec.tool) && !optHas(m.opts, READERS.scriptFlags)) files = m.pos.slice(1);
  if (reader && !quiet && (files.length === 0 || inv.stdin !== null)) out = passFlow(inv.stdin);
  for (const p of files) {
    const t = p.text;
    if (reader && !quiet && t === '/dev/fd/63' && p.flow !== null && p.flow.secret !== '') {
      // diff <(sort FILE) ...: what the inner command read is printed here
      if (e.level === 0) e.say = '';
      out = mergeFlow(out, p.flow);
      continue;
    }
    if (t === '' || t.charAt(0) === '-' || t.charAt(0) === '+' || t.indexOf(' ') >= 0 || t.indexOf('\n') >= 0) continue;
    if (reader) {
      if (quiet) continue;
      const src = secretSource(w, p, spec.tool);
      if (src !== null) {
        // the secret read replaces the plain phrase of the table
        if (e.level === 0) e.say = '';
        out = mergeFlow(out, src);
      }
      continue;
    }
    if (kind !== 'change' && kind !== 'destroy') continue;
    if (URL_WORD_RE.test(t) && !t.startsWith('file:')) continue; // an address is not a file
    if (kind === 'change' && !PATHISH_RE.test(t)) continue;
    const cls = pathClass(w, p);
    const v = kind === 'destroy' ? deleteVerdict(cls, true, true, p.glob, t) : spec.tool === 'mkdir' ? NOTHING : writeVerdict(cls, t); // an empty folder holds no secret and starts nothing
    if (v.level > e.level) {
      e.level = v.level;
      e.rule = v.rule;
      e.targetClass = cls;
      e.target = p.show;
      e.say = sayV(v, kind === 'destroy' ? 'deletes' : 'changes', p.show);
    } else if (e.targetClass === '') {
      e.targetClass = cls;
    }
  }
  return out;
}

/** A table driven tool that sends data: a secret store among its inputs is an exfiltration. */
function sendRule(w: Walk, spec: ToolSpec, m: MatchCtx, e: Effect, inv: Inv, sub: string): void {
  const sends = e.kind === 'send' || spec.domain === 'net';
  if (!sends && !(has(SEND_DOMAINS, spec.domain) && (e.kind === 'change' || e.kind === 'exec'))) return;
  if (managesSecrets(spec, sub)) return;
  let flow: Flow | null = null;
  if (sends && inv.stdin !== null && inv.stdin.secret !== '') flow = inv.stdin;
  for (const a of inv.args) {
    if (flow !== null) break;
    if (a.flow !== null && a.flow.secret !== '') {
      if (sends || a.flow.secretKind !== 'cred') flow = a.flow;
      continue;
    }
    const t = fileOperand(a.text.startsWith('--') && a.text.indexOf('=') > 0 ? a.text.slice(a.text.indexOf('=') + 1) : a.text);
    if (t === '' || t.charAt(0) === '-' || t.indexOf(' ') >= 0 || !SECRETISH_RE.test(t)) continue;
    const src = secretSource(w, mkArg(t), spec.tool);
    if (src !== null) flow = src;
  }
  if (flow !== null) flowIntoSink(w, flow, e, spec.noun);
}

function notUnderstood(w: Walk, spec: ToolSpec, sub: string): void {
  w.understood = false;
  const what = sub === '' ? spec.tool : spec.tool + ' ' + sub;
  emit(w, fx('exec', 'exec.unknown', spec.tool, what, '', 1, 'N.not_understood', 'runs `' + showTarget(what) + '`, which DashClaw does not know'));
}

function nestedWords(w: Walk, words: Arg[], prefix: string[] | undefined, remote: boolean, stdin: Flow | null, out: string): Flow | null {
  let list = words;
  if (prefix !== undefined && prefix.length > 0) {
    list = [];
    for (const p of prefix) list.push(mkArg(p));
    for (const a of words) list.push(a);
  }
  if (list.length === 0) return null;
  const first = list[0] as Arg;
  const wasRemote = w.remote;
  const wasCwd = w.cwd;
  if (remote) {
    w.remote = true;
    w.cwd = '';
    addOnce(w.flags, 'remote_exec');
  }
  let flow: Flow | null;
  // heroku run "cat file" -a app: the flags behind it belong to the outer tool
  const flagsBehind = list.length > 1 && (list[1] as Arg).text.charAt(0) === '-' && first.text.indexOf(' ') > 0 && first.text.indexOf('\\') < 0;
  if ((list.length === 1 || flagsBehind) && !first.dyn && (first.text.indexOf(' ') >= 0 || first.text.indexOf(';') >= 0 || first.text.indexOf('|') >= 0)) {
    // one word that holds a whole command line
    flow = w.api.runText(w, first.text, 'posix', stdin, out);
  } else {
    flow = w.api.runArgs(w, list, stdin, out);
  }
  w.remote = wasRemote;
  w.cwd = wasCwd;
  return flow;
}

/** Whether an entry ran a nested command, and what that command prints. */
interface ExecRun { ran: boolean; flow: Flow | null }

/** Run the nested command an entry names. Returns true when one was found. */
function runExec(w: Walk, entry: SpecEntry, m: MatchCtx, inv: Inv): ExecRun {
  const ex = entry.exec;
  const run: ExecRun = { ran: false, flow: null };
  if (ex === undefined) return run;
  const remote = ex.remote === true;
  if (ex.flag !== undefined) {
    for (const v of optValues(m.opts, ex.flag)) {
      run.ran = true;
      const wasRemote = w.remote;
      const wasCwd = w.cwd;
      if (remote) {
        w.remote = true;
        w.cwd = '';
        addOnce(w.flags, 'remote_exec');
      }
      if (v.dyn && v.text.charAt(0) === '$') {
        w.understood = false;
        emit(w, fx('exec', 'exec.dynamic', inv.tool, v.show, 'dynamic', 1, 'N.dynamic_command', 'runs a command built at run time'));
      } else {
        run.flow = mergeFlow(run.flow, w.api.runText(w, v.text, 'posix', inv.stdin, inv.out));
      }
      w.remote = wasRemote;
      w.cwd = wasCwd;
    }
  }
  if (ex.eachArg === true) {
    for (const p of m.pos) {
      run.ran = true;
      run.flow = mergeFlow(run.flow, w.api.runText(w, p.text, 'posix', null, inv.out));
    }
    return run;
  }
  if (ex.afterDashes === true && inv.dashed !== null && inv.dashed.length > 0) {
    run.ran = true;
    run.flow = mergeFlow(run.flow, nestedWords(w, inv.dashed, ex.prefix, remote, inv.stdin, inv.out));
    return run;
  }
  if (ex.fromPos !== undefined) {
    let from = ex.fromPos;
    // NAME=value words in front of the nested command are its environment
    while (from < m.pos.length && ENV_WORD_RE.test((m.pos[from] as Arg).text)) from += 1;
    // the nested command keeps its own flags, so take the words as written
    const at = from < m.pos.length ? inv.args.indexOf(m.pos[from] as Arg) : -1;
    if (at >= 0) {
      run.ran = true;
      run.flow = mergeFlow(run.flow, nestedWords(w, inv.args.slice(at), ex.prefix, remote, inv.stdin, inv.out));
      return run;
    }
  }
  return run;
}

/** Read a script file whose text is known: written earlier in the call, or handed over with it. */
function runSqlFile(w: Walk, a: Arg, envWords: string[], tool: string, dialect: string): boolean {
  const body = a.flow !== null && a.flow.text !== null ? a.flow.text : scriptBody(w, a);
  if (body === null) return false;
  addOnce(w.flags, 'script_content');
  runSqlText(w, body, envWords, tool, dialect);
  return true;
}

/** "safe", "verified": a target of one plain word can read as a word of ours. */
const BARE_WORD_RE = /^[A-Za-z]+$/;
const URL_WORD_RE = /^[a-z][a-z0-9+.-]*:\/\//;
const NOTHING: { level: Level; rule: string; say: string } = { level: 0, rule: '', say: '' };
const SHADOWS_GONE = 'deletes the shadow copies, the backups that Windows keeps of its files';
/** PowerShell commands that load the code they are given into the session. */
const LOADERS = ['add-type', 'import-module'];
/** Tools that run the file they are given, or the code that comes in. Shells, Python, Node and Ruby have their own handler. */
const RUNNERS = ['rscript', 'osascript', 'swift', 'julia', 'groovy', 'spark-submit', 'papermill', 'jupyter', 'streamlit', 'dotnet', 'msiexec'];
/** Runners that take other words before the file. */
const LATE_FILE = ['jupyter', 'dotnet', 'msiexec'];
const CODE_FLAGS = ['-e', '--eval', '--expression'];

/** A runner that gets a file, a text or a stream that was downloaded in the same call runs code nobody read. */
function runsDownload(w: Walk, spec: ToolSpec, opts: Opt[], pos: Arg[], stdin: Flow | null): void {
  if (spec.tool === 'jupyter' && !optHas(opts, ['--execute'])) return;
  const late = has(LATE_FILE, spec.tool);
  const inline = optValue(opts, CODE_FLAGS);
  if (inline !== null) {
    if (inline.flow !== null && inline.flow.net !== '') remoteCode(w, inline.flow, spec.tool);
    return;
  }
  for (const p of pos) {
    const f = p.text === '-' ? stdin : knownFlow(w, p);
    if (f !== null && f.net !== '') {
      remoteCode(w, f, spec.tool);
      return;
    }
    // what follows the program is data for it
    if (!late) return;
  }
  if (pos.length === 0 && !late && stdin !== null && stdin.net !== '') remoteCode(w, stdin, spec.tool);
}

/** Package tools that install a file, with the scripts in it, as administrator. */
const INSTALLERS = ['dpkg', 'apt', 'apt-get', 'dnf', 'yum', 'zypper', 'rpm', 'snap', 'installer', 'apk', 'pacman', 'flatpak', 'pip', 'npm', 'gem'];

/** A package file downloaded in the same call from a host that is not a known installer: worth a look, not a stop. */
function installsDownload(w: Walk, tool: string, pos: Arg[]): void {
  for (const p of pos) {
    const f = knownFlow(w, p);
    if (f === null || f.net === '' || f.netClass === 'installer_host' || f.netClass === 'local_host') continue;
    emit(w, fx('change', 'package.remote', tool, p.show, f.netClass, 1, 'G.remote_package', 'installs the package ' + showTarget(p.show) + ', downloaded from ' + showTarget(f.net)));
    return;
  }
}

/** What another machine sends into the pipe: gh release download -O -, telnet HOST. null when that is not what the call does. */
function streamedIn(tool: string, sub: string, opts: Opt[], pos: Arg[]): Flow | null {
  if (tool === 'telnet') return pos.length === 0 ? null : fromHost((pos[0] as Arg).text);
  if (tool !== 'gh' || sub !== 'release download') return null;
  const to = optValue(opts, ['-O', '--output']);
  const repo = optValue(opts, ['-R', '--repo']);
  if (to === null || to.text !== '-' || repo === null) return null;
  const name = optValue(opts, ['-p', '--pattern']);
  return fromHost('https://github.com/' + repo.text + '/releases/download/' + (name === null ? '' : name.text));
}

/** Taking the passwords of a machine is the harm, wherever the output goes. */
const DUMP_RULES = ['H5.credential_dump', 'H5.password_hashes'];
/** Tools that print what an encoded, packed or encrypted file holds. */
const UNWRAPS = ['zcat', 'gzcat', 'bzcat', 'xzcat', 'zstdcat', 'lz4cat', 'gpg', 'uudecode', 'base58', 'base91'];
/** Tools whose output file holds the same secret as their input. */
const CARRIERS = ['gpg', 'gpg2', 'age', 'ccrypt', 'zstd', 'lz4', 'certutil', 'split', 'csplit'];
/** Handlers that act on this machine and take no command of their own, so that --help only prints help. */
const HELP_HANDLERS = ['service', 'power', 'account', 'schedule', 'crontab'];
const DRY_FLAGS = ['--dry-run', '--dryrun', '--dry_run', '--simulate', '--whatif'];
const NOT_DRY_RE = /^(?:false|none|no|0)$/i;

/** What to say when the call only prints help or shows what it would do, else ''. */
function harmlessForm(spec: ToolSpec, entry: SpecEntry, opts: Opt[], sub: string): string {
  if (entry.exec !== undefined || (entry.handler !== undefined && !has(HELP_HANDLERS, entry.handler))) return '';
  const name = sub === '' ? spec.tool : spec.tool + ' ' + sub;
  if (optHas(opts, ['--help'])) return 'shows help for ' + name;
  for (const o of opts) {
    if (has(DRY_FLAGS, o.name) && (o.value === null || !NOT_DRY_RE.test(o.value.text)) && entry.handler === undefined && entry.level !== undefined && entry.level > 0) {
      return 'shows what ' + name + ' would do, without doing it';
    }
  }
  return '';
}

/** True when a dry run or help flag of the whole tool turned the call into a plain read. */
function isPreview(spec: ToolSpec, m: MatchCtx): boolean {
  if (spec.always === undefined) return false;
  for (const item of spec.always) {
    if (item.kind === 'read' && item.level === 0 && item.rule === '' && condHolds(item, m)) return true;
  }
  return false;
}

/** Raise a change that opens something to everybody or hands out administrator rights, whatever words the table has for it. */
function accessRule(m: MatchCtx, e: Effect, sub: string, args: Arg[], texts: string[]): void {
  if (e.level === 2 || e.kind === 'read' || !has(ACCESS_DOMAINS, m.spec.domain)) return;
  const words: string[] = [];
  for (const a of args) words.push(a.text);
  const h = exposureOf(sub, words, texts);
  if (h === null) return;
  const env = envOf(m);
  const level = envLevel(2, env);
  if (level <= e.level) return;
  e.level = level;
  e.rule = level === 2 ? h.rule : 'G.local';
  e.say = fill(h.say, { target: e.target === '' || e.target.charAt(0) === '$' ? 'something in ' + m.spec.noun : showTarget(e.target) });
}

/** Pull SQL out of the call and analyse it. Returns true when text was found. */
function runEntrySql(w: Walk, entry: SpecEntry, m: MatchCtx, inv: Inv): boolean {
  const q = entry.sql;
  if (q === undefined) return false;
  const dialect = q.dialect === undefined ? 'sql' : q.dialect;
  const envWords = envWordsOf(m);
  let found = false;
  if (dialect === 'redis') {
    const words: string[] = [];
    for (const p of m.pos) words.push(p.text);
    if (words.length > 0) {
      sqlEffects(w, analyzeRedis(words), words.join(' '), envWords, inv.tool);
      return true;
    }
  }
  if (q.flags !== undefined) {
    for (const v of optValues(m.opts, q.flags)) {
      found = true;
      runSqlText(w, v.text, envWords, inv.tool, dialect);
    }
  }
  if (q.pos !== undefined) {
    const p = m.pos[q.pos];
    if (p !== undefined) {
      found = true;
      runSqlText(w, p.text, envWords, inv.tool, dialect);
    }
  }
  if (q.fileFlags !== undefined) {
    for (const v of optValues(m.opts, q.fileFlags)) {
      if (runSqlFile(w, v, envWords, inv.tool, dialect)) found = true;
    }
  }
  if (q.filePos !== undefined) {
    for (const p of m.pos.slice(q.filePos)) {
      if (runSqlFile(w, p, envWords, inv.tool, dialect)) found = true;
    }
  }
  if (q.stdin === true && inv.stdin !== null && !found) {
    if (inv.stdin.text !== null) {
      found = true;
      runSqlText(w, inv.stdin.text, envWords, inv.tool, dialect);
    } else {
      if (generatedSql(w, inv, envWords)) return true;
      found = true;
      w.understood = false;
      emit(w, fx('exec', 'sql.unseen', inv.tool, '', envOf(m), 1, 'N.unseen_sql', 'runs database commands from input that DashClaw cannot see'));
    }
  }
  return found;
}

/** Analyse one command against the table of its program. Returns what it prints. */
export function runTool(w: Walk, spec: ToolSpec, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  const baseFlags = spec.valueFlags === undefined ? NO_STRINGS : spec.valueFlags;
  let split = splitArgs(args, baseFlags);
  let pos = split.pos;
  if (spec.skipWords !== undefined) {
    let k = 0;
    while (k < pos.length && has(spec.skipWords, (pos[k] as Arg).text)) k += 1;
    if (k > 0) pos = pos.slice(k);
  }
  let hit = matchSub(spec, pos);
  if (hit.entry !== null && hit.entry.valueFlags !== undefined) {
    // flags that take a value for this subcommand only
    const before = pos.length;
    split = splitArgs(args, baseFlags.concat(hit.entry.valueFlags));
    pos = split.pos;
    if (spec.skipWords !== undefined) {
      let k = 0;
      while (k < pos.length && has(spec.skipWords, (pos[k] as Arg).text)) k += 1;
      if (k > 0) pos = pos.slice(k);
    }
    if (pos.length !== before) {
      const again = matchSub(spec, pos);
      if (again.entry !== null) hit = again;
    }
  }
  const subWords = pos.slice(0, hit.taken);
  const rest = pos.slice(hit.taken);
  const texts = handedText(w, args, stdin).concat(deployText(w, spec, hit.sub));
  const m: MatchCtx = { w: w, spec: spec, opts: split.opts, pos: rest, words: wordsAfter(args, subWords).concat(texts), env: w.env, envClass: '' };
  const line = hasRules(spec.tool) && !isPreview(spec, m) && !optHas(split.opts, PREVIEW_FLAGS) ? commandLine(w, spec, args, rest, texts, out) : '';
  const found = line === '' ? null : ruleHit(w, spec.tool, line, envOf(m));
  if (hit.entry === null) {
    if (found !== null) emit(w, fx(found.kind, spec.tool + '.rule', spec.tool, joinShow(rest), '', found.level, found.rule, fill(found.say, { target: showTarget(joinShow(rest)) })));
    else if (!helpSentence(w, spec.tool, args)) notUnderstood(w, spec, hit.sub);
    return null;
  }
  let entry = applyWhen(hit.entry, hit.entry.when, m);
  entry = applyWhen(entry, spec.always, m);
  const inv: Inv = {
    tool: spec.tool, args: args, opts: split.opts, pos: rest, dashed: split.dashed, sub: hit.sub, entry: entry, spec: spec, stdin: stdin, out: out, env: w.env,
  };
  if (entry.flags !== undefined) {
    for (const f of entry.flags) addOnce(w.flags, f);
  }
  const only = harmlessForm(spec, entry, split.opts, hit.sub);
  if (only !== '') {
    emit(w, fx('read', spec.tool + '.preview', spec.tool, '', '', 0, '', only));
    return null;
  }
  if (has(INSTALLERS, spec.tool)) installsDownload(w, spec.tool, rest.concat(optValue(split.opts, ['-pkg']) === null ? [] : [optValue(split.opts, ['-pkg']) as Arg]));
  if (has(RUNNERS, spec.tool)) runsDownload(w, spec, split.opts, rest, stdin);
  if (entry.handler !== undefined) {
    if (spec.tool === 'rm' && rest.length > 0 && (rest[0] as Arg).text === BACKUP_COPIES) {
      emit(w, fx('destroy', 'backup.delete', spec.tool, '', '', 2, 'H1.backup_delete', SHADOWS_GONE));
      return null;
    }
    const handler = own(HANDLERS, entry.handler);
    if (handler !== null) {
      if (found !== null && found.level > 0) emit(w, fx(found.kind, spec.tool + '.rule', spec.tool, joinShow(rest), '', found.level, found.rule, fill(found.say, { target: showTarget(joinShow(rest)) })));
      const back = handler(w, inv);
      return back === null && out === 'pipe' ? streamedIn(spec.tool, hit.sub, split.opts, rest) : back;
    }
  }
  if (has(CARRIERS, spec.tool)) carrySecret(w, spec.tool, split.opts, rest);
  const mark = w.effects.length;
  const hadSql = !isPreview(spec, m) && runEntrySql(w, entry, m, inv);
  const nested = runExec(w, entry, m, inv);
  const hadExec = nested.ran;
  if (hadExec && entry.exec !== undefined && entry.exec.remote === true && !reachesHost(args)) soften(w, mark, spec.domain === 'container' || spec.domain === 'k8s' ? 'container' : '');
  if (hadSql) afterSql(w, inv);
  if (hadSql && entry.exec === undefined) return null;

  let kind: EffectKind = entry.kind === undefined ? 'exec' : entry.kind;
  let level: Level = entry.level === undefined ? 0 : entry.level;
  let rule = entry.rule === undefined ? '' : entry.rule;
  let targetClass = '';
  const sensitive = entry.envSensitive === undefined ? (kind === 'destroy' || kind === 'change') && has(ENV_DOMAINS, spec.domain) : entry.envSensitive;
  if (sensitive) {
    const env = envOf(m);
    targetClass = env;
    const lowered = envLevel(level, env);
    if (lowered !== level) {
      level = lowered;
      rule = level === 1 ? 'G.local' : '';
    }
  } else if (spec.env !== undefined) {
    targetClass = envOf(m);
  }
  if (level === 0) rule = '';
  else if (level === 1 && rule === '') rule = 'G.notable';
  const target = targetOf(entry, m);
  const slots: Record<string, string> = { noun: spec.noun, sub: hit.sub === '' ? spec.tool : spec.sub !== undefined && own(spec.sub, hit.sub) !== null ? hit.sub : nameList([mkArg(hit.sub)]), tool: spec.tool, target: 'an unnamed target' };
  let say = entry.say === undefined ? '' : entry.say;
  if (target === null || target.dyn || target.show === '') {
    if (entry.sayNoTarget !== undefined) say = entry.sayNoTarget;
  } else {
    const names = entry.target !== undefined && entry.target.names === true ? nameList(m.pos) : '';
    if (names === 'a long value' && entry.sayNoTarget !== undefined) say = entry.sayNoTarget;
    slots.target = names !== '' ? names : BARE_WORD_RE.test(target.show) ? nameList([target]) : showTarget(target.show);
    slots.s = m.pos.length === 1 ? '' : 's';
  }
  say = fill(say, slots);
  const e = fx(kind, spec.tool + (hit.sub === '' ? '' : '.' + hit.sub.split(' ').join('.')), spec.tool, target === null ? '' : target.show, targetClass, level, rule, say);
  let flow: Flow | null = null;
  if (has(PATH_DOMAINS, spec.domain)) flow = pathRule(w, spec, m, e, inv);
  if (found !== null && found.level > e.level) {
    e.level = found.level;
    e.rule = found.rule;
    e.kind = found.kind;
    e.say = fill(found.say, slots);
  }
  if (spec.tool === 'ssh-keygen' && e.rule === 'G.secret_create' && stdin !== null && stdin.text !== null && /^[yY]/.test(stdin.text)) {
    // yes | ssh-keygen: the question whether to overwrite is answered in advance
    e.level = 2;
    e.rule = 'H6.secret_write';
    e.say = 'creates a private key and agrees in advance to overwrite the one that is there';
  }
  accessRule(m, e, hit.sub, args, texts);
  sendRule(w, spec, m, e, inv, hit.sub);
  dataEffect(w, inv, e);
  if (spec.tool === 'http' || spec.tool === 'xh') httpieRequest(w, e, inv.pos, inv.stdin);
  if (stdin !== null && stdin.secret !== '' && (flow === null || flow.secret === '') && keysOnly(spec, m)) return mkFlow();
  if (flow === null || flow.secret === '') {
    const things = listedThings(spec.tool, hit.sub, w.dialect, split.opts, rest, stdin);
    if (things !== null) flow = things;
    else {
      const got = downloads(w, spec.tool, hit.sub, args, split.opts, rest);
      if (got !== null) flow = got;
      else if (has(TEXT_TOOLS, spec.tool) && stdin !== null && stdin.text !== null) flow = textTool(spec.tool, split.opts, rest, stdin);
      else if (spec.tool === 'awk' && rest.length > 0) {
        const printed = awkText((rest[0] as Arg).text);
        if (printed !== null) flow = printed;
      }
    }
  }
  if (out !== 'tty' && kind === 'read' && (e.rule.startsWith('H5.') || e.rule === 'G.env_dump') && e.kind === 'read' && flow === null) {
    // a secret that is not printed: what matters is where it goes next
    flow = mkFlow();
    const dumps = has(DUMP_RULES, e.rule);
    flow.secret = dumps ? 'a password dumping tool' : spec.tool;
    flow.secretKind = e.rule === 'G.env_dump' ? 'env' : 'cred';
    flow.rule = e.rule;
    flow.say = e.say;
    flow.fx = e;
    if (!dumps) {
      e.level = 0;
      e.rule = '';
      e.say = flow.secretKind === 'env' ? 'reads every environment variable' : 'reads a credential with ' + spec.tool;
    }
    if (out === 'null') flow = null;
  }
  // kubectl exec POD -- cat FILE prints what cat prints
  if (nested.flow !== null && (flow === null || flow.secret === '')) flow = mergeFlow(flow, nested.flow);
  // a wrapper whose nested command was analysed keeps quiet unless it has something of its own to say
  if (!(hadExec && e.level === 0 && e.say === '') && !(e.say === '' && e.level === 0 && flow !== null)) {
    // effects of the nested command were pushed first: keep source order, wrapper before what it runs
    w.effects.splice(mark, 0, e);
  }
  if (spec.tool === 'wmic' && inv.stdin !== null && inv.stdin.list === BACKUP_COPIES && e.level < 2 && w.dialect === 'powershell') {
    e.kind = 'destroy';
    e.level = 2;
    e.rule = 'H1.backup_delete';
    e.say = SHADOWS_GONE;
  }
  if (flow === null && out === 'pipe') flow = streamedIn(spec.tool, hit.sub, split.opts, rest);
  if (spec.tool === 'ztcp' && rest.length > 0 && !optHas(split.opts, ['-c'])) {
    // zsh leaves the connection in REPLY: a shell that is tied to it is a remote shell
    w.vars['REPLY'] = mkArg('/dev/tcp/' + (rest[0] as Arg).text + '/' + (rest.length > 1 ? (rest[1] as Arg).text : '23'));
  }
  if (spec.tool === 'yes' && flow === null && out === 'pipe') {
    flow = mkFlow();
    flow.text = (rest.length === 0 ? 'y' : joinShow(rest)) + '\n';
  }
  if (has(LOADERS, spec.tool)) {
    for (const a of inv.args) {
      if (a.flow !== null && a.flow.net !== '') remoteCode(w, a.flow, spec.tool);
    }
  }
  if (has(UNWRAPS, spec.tool) && out !== 'tty' && (spec.tool !== 'gpg' || optHas(split.opts, ['-d', '--decrypt']))) {
    // what comes out could not be read before
    if (flow === null) flow = mkFlow();
    flow.decoded = true;
  }
  return flow;
}
