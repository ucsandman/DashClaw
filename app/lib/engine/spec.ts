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
import { HANDLERS, deleteVerdict, flowIntoSink, pathClass, sayV, secretSource, writeVerdict } from './handlers';
import { classifyEnv } from './paths';
import { analyzeMongo, analyzeRedis, analyzeSql } from './sql';
import type { Effect, EffectKind, Level, SpecCondition, SpecEntry, SqlFinding, ToolSpec } from './types';
import type { Arg, Flow, Inv, Opt, Walk } from './util';
import {
  addOnce, emit, fill, fx, has, joinShow, mergeFlow, mkArg, optHas, optValue, optValues, own, passFlow, showTarget, splitArgs, mkFlow,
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

const SUB_WORD_RE = /^[A-Za-z][A-Za-z0-9:_-]*$/;
const VERSION_TAIL_RE = /-?[0-9][0-9.]*$/;
const PATHISH_RE = /[/.~$*\\]/;
const SECRETISH_RE = /(?:\.env|id_[a-z0-9]+|\.pem|\.key|\.p12|\.pfx|\.ppk|\.jks|\.kdbx|keystore|secret|credential|\.ssh|\.aws|\.kube|\.npmrc|\.netrc|\.pgpass|\.pypirc|token|tfvars|tfstate|htpasswd|\.docker\/config)/;
const DROP_ROLE_RE = /[Dd][Rr][Oo][Pp][ \t\r\n]+(?:[Uu][Ss][Ee][Rr]|[Rr][Oo][Ll][Ee]|[Ll][Oo][Gg][Ii][Nn])[ \t\r\n]/;
const ENV_WORD_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const AWK_KEYS_RE = /^\{[ ]*print \$1;?[ ]*\}$/;
const GREP_KEYS_RE = /^\^[^.=]*=?$/;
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
  /** Every word after the subcommand, flags and flag values included. */
  words: string[];
  env: Record<string, Arg>;
  /** Environment class once computed, '' before. */
  envClass: string;
}

function envWordsOf(m: MatchCtx): string[] {
  const out: string[] = [];
  const env = m.spec.env;
  if (env === undefined) return out;
  if (env.flags !== undefined) {
    for (const v of optValues(m.opts, env.flags)) out.push(v.text);
  }
  if (env.vars !== undefined) {
    for (const name of env.vars) {
      const local = own(m.env, name);
      const value = local !== null ? local : own(m.w.vars, name);
      if (value !== null) out.push(value.text);
    }
  }
  if (env.positional === true) {
    for (const p of m.pos) out.push(p.text);
  }
  return out;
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
    if (words.length >= 4 || p.dyn || !SUB_WORD_RE.test(p.text)) break;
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

/** Effects of SQL, Mongo or Redis findings against the target named by envWords. */
export function sqlEffects(w: Walk, findings: SqlFinding[], text: string, envWords: string[], tool: string): void {
  for (const f of findings) {
    let env = 'test';
    const names = f.object === '' ? [''] : f.object.split(', ');
    for (const name of names) {
      const one = classifyEnv(name === '' ? envWords : envWords.concat([name]));
      env = worstEnv(env, one);
    }
    if (f.op === 'other' && SQL_SHELL_RE.test(f.object)) {
      const m = SQL_SHELL_RE.exec(f.object);
      const cmd = m === null ? '' : f.object.slice(m[0].length);
      w.api.runText(w, cmd, 'posix', null, 'tty');
      continue;
    }
    const pair = own(SQL_SAY, f.op);
    const phrases = pair === null ? ['runs a database command on {target}', 'runs a database command'] : pair;
    let say = f.object === '' ? (phrases[1] as string) : fill(phrases[0] as string, { target: showTarget(f.object) });
    let kind: EffectKind = 'change';
    if (f.op === 'select' || f.op === 'copy_out') kind = 'read';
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
  if (t.rest === true && m.pos.length > 0) {
    const joined = mkArg(joinShow(m.pos));
    for (const p of m.pos) {
      if (p.dyn) joined.dyn = true;
    }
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
    return d !== null && f !== null && d.text === '=' && f.text === '1';
  }
  const program = m.pos.length > 0 ? (m.pos[0] as Arg).text : '';
  if (spec.tool === 'awk') {
    const d = optValue(m.opts, ['-F', '--field-separator']);
    return d !== null && d.text === '=' && AWK_KEYS_RE.test(program);
  }
  if (spec.tool === 'grep' || spec.tool === 'rg') {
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
    if (kind === 'change' && !PATHISH_RE.test(t)) continue;
    const cls = pathClass(w, p);
    const v = kind === 'destroy' ? deleteVerdict(cls, true, true, p.glob, t) : writeVerdict(cls);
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
    if (t === '' || t.charAt(0) === '-' || !SECRETISH_RE.test(t)) continue;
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
  if (list.length === 1 && !first.dyn && (first.text.indexOf(' ') >= 0 || first.text.indexOf(';') >= 0 || first.text.indexOf('|') >= 0)) {
    // one word that holds a whole command line
    flow = w.api.runText(w, first.text, 'posix', stdin, out);
  } else {
    flow = w.api.runArgs(w, list, stdin, out);
  }
  w.remote = wasRemote;
  w.cwd = wasCwd;
  return flow;
}

/** Run the nested command an entry names. Returns true when one was found. */
function runExec(w: Walk, entry: SpecEntry, m: MatchCtx, inv: Inv): boolean {
  const ex = entry.exec;
  if (ex === undefined) return false;
  const remote = ex.remote === true;
  let found = false;
  if (ex.flag !== undefined) {
    for (const v of optValues(m.opts, ex.flag)) {
      found = true;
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
        w.api.runText(w, v.text, 'posix', inv.stdin, inv.out);
      }
      w.remote = wasRemote;
      w.cwd = wasCwd;
    }
  }
  if (ex.eachArg === true) {
    for (const p of m.pos) {
      found = true;
      w.api.runText(w, p.text, 'posix', null, inv.out);
    }
    return found;
  }
  if (ex.afterDashes === true && inv.dashed !== null && inv.dashed.length > 0) {
    nestedWords(w, inv.dashed, ex.prefix, remote, inv.stdin, inv.out);
    return true;
  }
  if (ex.fromPos !== undefined) {
    let from = ex.fromPos;
    // NAME=value words in front of the nested command are its environment
    while (from < m.pos.length && ENV_WORD_RE.test((m.pos[from] as Arg).text)) from += 1;
    // the nested command keeps its own flags, so take the words as written
    const at = from < m.pos.length ? inv.args.indexOf(m.pos[from] as Arg) : -1;
    if (at >= 0) {
      nestedWords(w, inv.args.slice(at), ex.prefix, remote, inv.stdin, inv.out);
      return true;
    }
  }
  return found;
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
      const body = w.ctx.files === undefined ? null : own(w.ctx.files, v.text);
      if (body !== null) {
        found = true;
        addOnce(w.flags, 'script_content');
        runSqlText(w, body, envWords, inv.tool, dialect);
      }
    }
  }
  if (q.stdin === true && inv.stdin !== null && !found) {
    if (inv.stdin.text !== null) {
      found = true;
      runSqlText(w, inv.stdin.text, envWords, inv.tool, dialect);
    } else {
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
  const m: MatchCtx = { w: w, spec: spec, opts: split.opts, pos: rest, words: wordsAfter(args, subWords), env: w.env, envClass: '' };
  if (hit.entry === null) {
    notUnderstood(w, spec, hit.sub);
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
  if (entry.handler !== undefined) {
    const handler = own(HANDLERS, entry.handler);
    if (handler !== null) return handler(w, inv);
  }
  const mark = w.effects.length;
  const hadSql = runEntrySql(w, entry, m, inv);
  const hadExec = runExec(w, entry, m, inv);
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
  const slots: Record<string, string> = { noun: spec.noun, sub: hit.sub === '' ? spec.tool : hit.sub, tool: spec.tool, target: 'an unnamed target' };
  let say = entry.say === undefined ? '' : entry.say;
  if (target === null || target.dyn || target.show === '') {
    if (entry.sayNoTarget !== undefined) say = entry.sayNoTarget;
  } else {
    slots.target = showTarget(target.show);
  }
  say = fill(say, slots);
  const e = fx(kind, spec.tool + (hit.sub === '' ? '' : '.' + hit.sub.split(' ').join('.')), spec.tool, target === null ? '' : target.show, targetClass, level, rule, say);
  let flow: Flow | null = null;
  if (has(PATH_DOMAINS, spec.domain)) flow = pathRule(w, spec, m, e, inv);
  sendRule(w, spec, m, e, inv, hit.sub);
  if (out !== 'tty' && kind === 'read' && (e.rule.startsWith('H5.') || e.rule === 'G.env_dump') && e.kind === 'read' && flow === null) {
    // a secret that is not printed: what matters is where it goes next
    flow = mkFlow();
    flow.secret = spec.tool;
    flow.secretKind = e.rule === 'G.env_dump' ? 'env' : 'cred';
    flow.rule = e.rule;
    flow.say = e.say;
    flow.fx = e;
    e.level = 0;
    e.rule = '';
    e.say = flow.secretKind === 'env' ? 'reads every environment variable' : 'reads a credential with ' + spec.tool;
    if (out === 'null') flow = null;
  }
  // a wrapper whose nested command was analysed keeps quiet unless it has something of its own to say
  if (!(hadExec && e.level === 0 && e.say === '') && !(e.say === '' && e.level === 0 && flow !== null)) {
    // effects of the nested command were pushed first: keep source order, wrapper before what it runs
    w.effects.splice(mark, 0, e);
  }
  return flow;
}
