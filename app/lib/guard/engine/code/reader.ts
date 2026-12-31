/**
 * Guard engine, code reader: the evaluator. It walks the token stream once
 * to learn names (imports, assignments, loop variables, call site arguments)
 * and once more to report effects. Every call site is folded to a canonical
 * dotted path ("shutil.rmtree", "child_process.execSync",
 * "boto3.client().delete_bucket") with its arguments folded to values, and
 * handed to the rules.
 */
import { miss, more, spend } from '../work';
import type { Effect, Lang, PathClass, TargetEnv } from '../types';
import { lex, type CodeLang, type Tok } from './lex';
import {
  HOLE, T_DECODED, T_ENVALL, T_ARGV, T_ENVKEY, T_FILE, T_INLINE, T_REMOTE,
  type Val, vStr, vNum, vBool, vUnk, vList, isFull, mergeMeta, asText, cat, taintOf, distribute,
  b64decode, b32decode, hexdecode, rot13, reverseText, joinPath, dirName, isAbsLike, shSplit, shQuote,
} from './fold';
import { classifyDbFile } from '../cli/data/env';
import { applyRules, applyName, applyTemplate, readTaint } from './rules';

export interface Deps {
  shell?: (command: string) => Effect[];
  sql: (statement: string, env: TargetEnv, tool?: string) => Effect[];
  classify: (path: string) => PathClass;
  readCode: (lang: Lang, source: string, depth: number) => Effect[];
}

export interface Arg { name?: string; v: Val; a: number; b: number }
export interface Args { pos: Val[]; kw: Map<string, Val>; all: Arg[] }

interface Seg { kind: 'name' | 'call' | 'index' | 'tpl'; name: string; a: number; b: number; bare?: boolean }

const END: Tok = { t: 'op', v: '\u0000', nl: true, sp: true };
const NO_ARGS: Args = { pos: [], kw: new Map(), all: [] };
const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const PREFIX_WORDS = new Set(['await', 'new', 'return', 'yield', 'not', 'typeof', 'void', 'my', 'our', 'local', 'const', 'let', 'var', 'echo', 'print', 'puts', 'async']);
const STOP_WORDS = new Set(['if', 'unless', 'while', 'until', 'do', 'or', 'and', 'then', 'for', 'foreach', 'rescue', 'end', 'else', 'elsif', 'x', 'eq', 'ne', 'lt', 'gt', 'le', 'ge', 'cmp', 'in', 'is', 'as', 'of']);
const KEYWORDS = new Set([
  'if', 'elif', 'else', 'elsif', 'unless', 'while', 'until', 'for', 'foreach', 'return', 'and', 'or', 'not', 'in', 'is', 'do', 'end', 'then',
  'def', 'class', 'module', 'function', 'sub', 'my', 'our', 'local', 'var', 'let', 'const', 'new', 'await', 'async', 'yield', 'lambda',
  'import', 'from', 'export', 'try', 'catch', 'except', 'finally', 'raise', 'throw', 'with', 'as', 'case', 'when', 'switch', 'begin',
  'rescue', 'ensure', 'typeof', 'instanceof', 'void', 'delete', 'pass', 'break', 'continue', 'next', 'last', 'redo', 'use', 'package',
  'del', 'global', 'nonlocal', 'assert', 'elsif', 'static', 'public', 'private', 'protected', 'of', 'x', 'eq', 'ne', 'lt', 'gt', 'le', 'ge', 'cmp',
]);
const BARE_CALLS = new Set([
  'system', 'exec', 'unlink', 'rmtree', 'remove_tree', 'rm_rf', 'rm_r', 'rm', 'rm_f', 'delete', 'eval', 'open', 'spawn', 'popen', 'kill', 'chmod', 'chown',
  'rmdir', 'require', 'load', 'puts', 'print', 'say', 'rename', 'truncate', 'syscall', 'send', 'public_send', 'instance_eval', 'class_eval',
  'remove_dir', 'remove_entry', 'remove_entry_secure', 'chmod_R', 'chown_R', 'mv', 'cp', 'write', 'read', 'glob', 'readpipe', 'die', 'warn', 'push',
  'join', 'reverse', 'chr', 'pack', 'decode_base64', 'lc', 'uc', 'map', 'grep', 'sort', 'keys', 'values',
]);
const ITER_METHODS = new Set([
  'forEach', 'map', 'flatMap', 'filter', 'each', 'each_with_index', 'each_entry', 'each_child', 'select', 'reject', 'some', 'every', 'find',
  'each_line', 'each_slice', 'collect', 'each_key', 'each_pair', 'each_value', 'find_each', 'sort', 'reduce',
]);
const ENV_ROOTS = new Set(['os.environ', 'process.env', 'ENV', '$ENV', '%ENV', '$_ENV', '$_SERVER', 'Deno.env', 'Bun.env', 'import.meta.env', 'os.environb']);
const HOME_KEYS = new Set(['HOME', 'USERPROFILE', 'HOMEPATH']);
const TEMP_KEYS = new Set(['TMPDIR', 'TEMP', 'TMP', 'RUNNER_TEMP']);
const TEMP_DIR = '/tmp/dc-temp';
/** Calls that open an embedded database file. */
const DB_OPEN = /(^|\.)(sqlite3\.connect|sqlite3\.dbapi2\.connect|aiosqlite\.connect|duckdb\.connect|apsw\.Connection|better-sqlite3|sqlite3?\.Database|SQLite3\.Database(\.new)?|DatabaseSync|bun:sqlite\.Database|sqlite3\.verbose\(\)\.Database|DuckDB\.Database)$/;
/** Paths inside a project: './lib/db', '../src/x', '@/lib/x', '/srv/x/live.db'. */
const PROJECT_PATH = /^(\.{0,2}\/|[@~]\/|src\/|lib\/|app\/)/;
/** Words that are ordinary folder and file names as well. In an import path they prove nothing. */
const COMMON_NAME = /^(conn|connection|connect|cursor|pool|Pool|objection|pony|drizzle|neon|tedious|sth|records)$/;
/** Does an import path or file name point at a database? In a project path only its last part says what it is. */
function pathNamesDb(text: string): boolean {
  if (/^[a-z][\w+.-]*:\/\//i.test(text)) return DB_NAME.test(text.slice(0, text.indexOf('://')));
  if (!PROJECT_PATH.test(text)) return DB_NAME.test(text);
  const last = text.slice(text.lastIndexOf('/') + 1);
  return !COMMON_NAME.test(last.replace(/\.\w+$/, '')) && DB_NAME.test(last);
}
/** Names of database clients, their connections, and the files and URLs they open. */
const DB_NAME = /(^|[^A-Za-z0-9])(sqlite3?|aiosqlite|libsql|duckdb|psycopg[23]?|psycopg2cffi|asyncpg|pg8000|aiopg|pgdb|pymysql|MySQLdb|mysqlclient|aiomysql|mysql2?|mysqli?|mariadb|oracledb|cx_Oracle|pyodbc|pymssql|mssql|tedious|sqlalchemy|SQLAlchemy|sqlmodel|peewee|pony|tortoise|clickhouse|snowflake|bigquery|redshift|trino|presto|cassandra|scylla|cockroachdb?|postgres|postgresql|pg|pgsql|neon|neondatabase|planetscale|supabase|knex|sequelize|Sequelize|typeorm|prisma|PrismaClient|drizzle|kysely|slonik|mikro-orm|objection|ActiveRecord|Sequel|PG|Mysql2|SQLite3|TinyTds|DBI|PDO|pdo|DB|db|database|Database|conn|connection|connect|createConnection|createPool|createClient|cursor|pool|Pool|wpdb|datasource|dataSource|DATABASE_URL|\w+_DSN|DSN|dsn|dbh|redis|Redis|ioredis)([^A-Za-z0-9]|$)|[a-z](Db|DB|Conn|Pool)$|^(db|conn)[A-Z]/;
const DANGEROUS_MODS = /^(os|shutil|subprocess|builtins|__builtins__|sys|importlib|pathlib|posix|nt|pty|ctypes|socket)$/;

export function canonMod(spec: string): string {
  let s = spec.replace(/^node:/, '');
  if (s === 'fs/promises' || s === 'fs-extra' || s === 'graceful-fs' || s === 'fs-extra/esm') s = 'fs';
  if (s === 'node-fetch' || s === 'cross-fetch' || s === 'undici') s = 'fetchlib';
  return s;
}

export function canon(o: string): string {
  let s = o;
  if (s.startsWith('pathlib.')) s = s.slice(8);
  if (s.startsWith('fs.promises')) s = 'fs' + s.slice(11);
  if (s.startsWith('path.posix.') || s.startsWith('path.win32.')) s = 'path.' + s.slice(11);
  if (s.startsWith('posixpath.') || s.startsWith('ntpath.')) s = 'os.path.' + s.slice(s.indexOf('.') + 1);
  if (s.endsWith('.default')) s = s.slice(0, -8);
  if (s === 'execa.execa') s = 'execa';
  else if (s.startsWith('execa.execa')) s = s.slice(6);
  return s;
}

export class Reader {
  toks: Tok[] = [];
  private prefixEnds = new Map<number, number>();
  private bareEnds = new Map<number, number>();
  private bareLim = -1;
  mate: Int32Array = new Int32Array(0);
  env = new Map<string, Val>();
  prior = new Map<string, Val>();
  alias = new Map<string, string>();
  funcs = new Map<string, string[]>();
  effects: Effect[] = [];
  budget = 60000;
  capped = false;
  quiet = false;
  // facts gathered for the whole source
  secretReads: string[] = [];
  /** The secret file whose contents were folded last, to name it when they are sent. */
  secretPath = '';
  /** What each embedded database was opened on. */
  dbOpens: Val[] = [];
  sends = 0;
  /** Sends that stay on this machine. */
  localSends = 0;
  /** Where the requests and sockets this source opened go. */
  links = { local: 0, other: 0 };
  massRead = false;
  massWrites: Effect[] = [];
  sawRead = false;
  sawOther = false;
  private subCache = new Map<string, Tok[]>();
  private pending: Array<{ name: string; v: Val; e: number }> = [];
  private sqlEnvCache: TargetEnv | null = null;

  constructor(readonly lang: CodeLang, readonly src: string, readonly deps: Deps, readonly depth: number) {}

  // ---- driver ---------------------------------------------------------------

  run(maxToks: number): Effect[] {
    spend(this.src.length * 6);
    const lx = lex(this.lang, this.src, maxToks);
    this.toks = lx.toks;
    if (lx.capped) this.capped = true;
    this.buildMates();
    // pass 1: learn names
    this.quiet = true;
    this.scan(0, this.toks.length);
    this.prior = this.env;
    this.env = new Map();
    this.resetFacts();
    // pass 2: report
    this.quiet = false;
    this.budget = 60000;
    this.scan(0, this.toks.length);
    return this.effects;
  }

  private resetFacts(): void {
    this.effects = []; this.secretReads = []; this.dbOpens = []; this.localSends = 0; this.links = { local: 0, other: 0 }; this.sends = 0; this.massRead = false; this.massWrites = []; this.sawRead = false; this.sawOther = false;
  }

  private buildMates(): void {
    const n = this.toks.length;
    const mate = new Int32Array(n).fill(-1);
    const stack: number[] = [];
    for (let i = 0; i < n; i++) {
      const t = this.toks[i] ?? END;
      if (t.t !== 'op') continue;
      if (t.v === '(' || t.v === '[' || t.v === '{') stack.push(i);
      else if (t.v === ')' || t.v === ']' || t.v === '}') {
        // pop to the nearest matching opener; tolerate strays
        for (let k = stack.length - 1; k >= 0 && k >= stack.length - 4; k--) {
          const oi = stack[k] ?? 0;
          if (OPEN[(this.toks[oi] ?? END).v] === t.v) { mate[oi] = i; mate[i] = oi; stack.length = k; break; }
        }
      }
    }
    this.mate = mate;
  }

  tk(i: number): Tok { return this.toks[i] ?? END; }
  isOp(i: number, v: string): boolean { const t = this.toks[i]; return !!t && t.t === 'op' && t.v === v; }
  isId(i: number, v?: string): boolean { const t = this.toks[i]; return !!t && t.t === 'id' && (v === undefined || t.v === v); }
  closeOf(i: number, lim: number): number { const m = this.mate[i] ?? -1; return m > i && m < lim ? m : -1; }

  push(e: Effect): void {
    if (this.quiet) return;
    // a stop is never the one left out
    if (this.effects.length < (e.harm === 'stop' ? 4000 : 400)) this.effects.push(e);
    else miss();
  }

  lookup(name: string): Val | undefined {
    const v = this.env.get(name) ?? this.prior.get(name);
    if (v && v.k === 'str' && v.mass && this.narrow.size > 0) {
      const suffix = this.narrow.get(name);
      if (suffix && /\*$/.test(v.s ?? '')) return { ...v, s: (v.s ?? '') + suffix };
    }
    return v;
  }
  bind(name: string, v: Val): void {
    if (this.env.size >= 5000) return;
    this.env.set(name, v);
  }

  /** `f.endswith('.pyc')`, `path.extname(f) === '.log'`, `fnmatch(f, '*.tmp')`: the sweep only takes files with that suffix. */
  private noteFilter(name: string, suffix: string): void {
    if (!/^\.?[A-Za-z0-9_][\w.-]{0,15}$/.test(suffix) || suffix.length < 2) return;
    const v = this.env.get(name) ?? this.prior.get(name);
    if (v && !(v.k === 'str' && v.mass)) return;
    if (this.narrow.size < 64 && !this.narrow.has(name)) this.narrow.set(name, suffix);
  }

  // ---- scanning -------------------------------------------------------------

  scan(a: number, b: number): void {
    for (let i = a; i < b; i++) {
      if (this.budget < 0) { this.capped = true; return; }
      this.flushPending(i);
      const t = this.tk(i);
      if (t.t === 'str') {
        if (t.q === 'cmd') applyTemplate(this, 'backtick', this.strVal(t));
        else if (t.parts && t.parts.length > 1) this.scanInterp(t);
        if (this.isOp(i + 1, '.') && t.q !== 'cmd' && !this.isOp(i - 1, '.')) this.walkChain(i, b, true);
        continue;
      }
      if (t.t === 'op' && (t.v === '[' || t.v === '(') && !this.isOp(i - 1, '.') && this.tk(i - 1).t !== 'id') {
        // a chain that starts at a literal or a group: [].constructor(...), (await import('fs')).rmSync(...)
        const c = this.closeOf(i, b);
        if (c > 0 && this.isOp(c + 1, '.') && (this.isOp(i - 1, ')') || this.isOp(i - 1, ']') ? false : true)) this.walkChain(i, b, true);
        continue;
      }
      if (t.t !== 'id') continue;
      if (this.isOp(i - 1, '.')) continue;
      const skipTo = this.statement(i, b);
      if (skipTo > i) { i = skipTo - 1; continue; }
      if (KEYWORDS.has(t.v) && !this.isOp(i + 1, '(') && !(t.v === 'print' || t.v === 'delete')) {
        if (!(this.lang === 'perl' && t.v === 'x')) continue;
      }
      this.assignment(i, b);
      const w = this.walkChain(i, b, true);
      // `with open(x) as f` / `import('fs') as`: bind the name after `as`
      if (this.lang === 'python' && this.isId(w.end, 'as') && this.isId(w.end + 1)) this.bind(this.tk(w.end + 1).v, w.val);
    }
    this.flushPending(b + 1);
  }

  /** Assignments take effect once their right hand side has been scanned. */
  private flushPending(i: number): void {
    if (this.pending.length === 0) return;
    const keep: Array<{ name: string; v: Val; e: number }> = [];
    for (const p of this.pending) { if (i >= p.e) this.bind(p.name, p.v); else keep.push(p); }
    this.pending = keep;
  }

  private scanInterp(t: Tok): void {
    for (const p of t.parts ?? []) {
      if (typeof p === 'string' || p.expr.length > 2000 || !/[(`]/.test(p.expr)) continue;
      const sub = this.child(p.expr);
      if (sub) { sub.scan(0, sub.toks.length); }
    }
  }

  /** A reader over a snippet (an interpolated expression) that shares names and effects with this one. */
  private child(expr: string): Reader | null {
    if (this.depth > 6 || --this.budget < 0) return null;
    const sub = new Reader(this.lang, expr, this.deps, this.depth + 1);
    let toks = this.subCache.get(expr);
    if (!toks) { toks = lex(this.lang, expr, 400).toks; if (this.subCache.size < 500) this.subCache.set(expr, toks); }
    sub.toks = toks; sub.buildMates();
    sub.env = this.env; sub.prior = this.prior; sub.alias = this.alias; sub.funcs = this.funcs;
    sub.effects = this.effects; sub.quiet = this.quiet; sub.budget = Math.min(this.budget, 2000);
    sub.secretReads = this.secretReads;
    return sub;
  }

  /** Statement forms that bind names. Returns an index to jump to, or i when nothing was consumed. */
  private statement(i: number, lim: number): number {
    const v = this.tk(i).v;
    const L = this.lang;
    if (L === 'python') {
      if (v === 'import' && this.tk(i).nl) return this.pyImport(i, lim);
      if (v === 'from' && (this.tk(i).nl || i === 0)) return this.pyFrom(i, lim);
      if (v === 'import' || v === 'from') { return v === 'import' ? this.pyImport(i, lim) : this.pyFrom(i, lim); }
      if (v === 'for') return this.pyFor(i, lim);
      if (v === 'def' && this.isId(i + 1) && this.isOp(i + 2, '(')) return this.defFunc(this.tk(i + 1).v, i + 2, lim);
      if (v === 'lambda') return i;
    } else if (L === 'node') {
      if (v === 'import' && !this.isOp(i + 1, '(') && !this.isOp(i + 1, '.')) return this.jsImport(i, lim);
      if ((v === 'const' || v === 'let' || v === 'var') && this.isOp(i + 1, '{')) return this.jsDestructure(i + 1, lim);
      if (v === 'function') {
        const k = this.isOp(i + 1, '*') ? i + 2 : i + 1;
        if (this.isId(k) && this.isOp(k + 1, '(')) return this.defFunc(this.tk(k).v, k + 1, lim);
      }
      if (v === 'for') return this.jsFor(i, lim);
    } else if (L === 'ruby') {
      if (v === 'def' && this.isId(i + 1)) {
        let k = i + 1;
        if (this.isOp(k + 1, '.') && this.isId(k + 2)) k += 2;
        if (this.isOp(k + 1, '(')) return this.defFunc(this.tk(k).v, k + 1, lim);
        return k + 1;
      }
      if (v === 'for' && this.isId(i + 1) && this.isId(i + 2, 'in')) {
        const e = this.exprEnd(i + 3, lim, false);
        this.bind(this.tk(i + 1).v, this.elementOf(this.ev(i + 3, e)));
        return i + 3;
      }
    } else if (L === 'perl') {
      if (v === 'sub' && this.isId(i + 1)) { this.perlSub(this.tk(i + 1).v, i + 2, lim); return i + 2; }
      if (v === 'for' || v === 'foreach') return this.perlFor(i, lim);
      if (v === 'use' || v === 'package' || v === 'no') { const e = this.exprEnd(i + 1, lim, false); return e; }
    } else if (L === 'php') {
      if (v === 'function' && this.isId(i + 1) && this.isOp(i + 2, '(')) return this.defFunc(this.tk(i + 1).v, i + 2, lim);
      if (v === 'foreach' && this.isOp(i + 1, '(')) return this.phpForeach(i, lim);
      if (v === 'use' || v === 'namespace') { return this.exprEnd(i + 1, lim, false); }
    }
    return i;
  }

  private defFunc(name: string, open: number, lim: number): number {
    const close = this.closeOf(open, lim);
    if (close < 0) return open + 1;
    const params: string[] = [];
    for (const [x] of this.splitTop(open + 1, close)) {
      let k = x;
      while (this.tk(k).t === 'op' && k < close) k++;
      // TS modifiers / php type hints: take the last name before ':' or '='
      let nm = '';
      for (let j = k; j < close; j++) {
        const t = this.tk(j);
        if (t.t === 'op' && (t.v === ':' || t.v === '=' || t.v === ',')) break;
        if (t.t === 'id') { nm = t.v; if (this.lang !== 'php') break; }
      }
      if (nm) params.push(nm);
    }
    this.funcs.set(name, params);
    return close + 1;
  }

  private perlSub(name: string, at: number, lim: number): void {
    if (!this.isOp(at, '{')) return;
    // my ($a, $b) = @_;   or   my $a = shift;
    const params: string[] = [];
    let j = at + 1;
    if (this.isId(j, 'my') && this.isOp(j + 1, '(')) {
      const c = this.closeOf(j + 1, lim);
      if (c > 0 && this.isOp(c + 1, '=') && this.isId(c + 2, '@_')) {
        for (let k = j + 2; k < c; k++) if (this.tk(k).t === 'id') params.push(this.tk(k).v);
      }
    } else {
      while (this.isId(j, 'my') && this.isId(j + 1) && this.isOp(j + 2, '=') && this.isId(j + 3, 'shift')) {
        params.push(this.tk(j + 1).v);
        j += 4;
        if (this.isOp(j, ';')) j++;
      }
    }
    if (params.length) this.funcs.set(name, params);
  }

  private pyImport(i: number, lim: number): number {
    let j = i + 1;
    while (j < lim) {
      let name = '';
      if (this.isId(j) && !this.isId(j, 'as')) { name = this.tk(j).v; j++; }
      while (name && this.isOp(j, '.') && this.isId(j + 1)) { name += '.' + this.tk(j + 1).v; j += 2; }
      if (!name) break;
      if (this.isId(j, 'as') && this.isId(j + 1)) { this.alias.set(this.tk(j + 1).v, canon(name)); j += 2; }
      if (this.isOp(j, ',')) { j++; continue; }
      break;
    }
    return Math.max(j, i + 1);
  }

  private pyFrom(i: number, lim: number): number {
    let j = i + 1, mod = '';
    while ((this.isId(j) && !this.isId(j, 'import')) || this.isOp(j, '.') || this.isOp(j, '...') || this.isOp(j, '..')) { mod += this.tk(j).v; j++; }
    spend(j - i);
    if (!this.isId(j, 'import')) return i + 1;
    j++;
    if (this.isOp(j, '(')) j++;
    while (j < lim && this.isId(j)) {
      const name = this.tk(j).v; j++;
      let local = name;
      if (this.isId(j, 'as') && this.isId(j + 1)) { local = this.tk(j + 1).v; j += 2; }
      this.alias.set(local, canon(mod.replace(/^\.+/, '') + '.' + name));
      if (this.isOp(j, ',')) j++; else break;
    }
    return j;
  }

  private pyFor(i: number, lim: number): number {
    const names: string[] = [];
    let j = i + 1;
    while (j < lim && !this.isId(j, 'in')) {
      spend(1);
      const t = this.tk(j);
      if (t.t === 'id') names.push(t.v);
      else if (!(t.t === 'op' && (t.v === ',' || t.v === '(' || t.v === ')' || t.v === '*'))) return i + 1;
      j++;
      if (j - i > 16) return i + 1;
    }
    if (j >= lim || names.length === 0) return i + 1;
    const e = this.exprEnd(j + 1, lim, true, true);
    const it = this.ev(j + 1, e);
    if (it.o === 'os.walk()' && it.k === 'str') {
      const base: Val = { ...it, o: undefined };
      names.forEach((nm, k) => this.bind(nm, k === 0 ? base : { k: 'str', s: '*', t: it.t, mass: true }));
    } else {
      const el = this.elementOf(it);
      for (const nm of names) this.bind(nm, el);
    }
    return j + 1;
  }

  private jsImport(i: number, lim: number): number {
    // import X from 'm'; import * as X from 'm'; import {a as b} from 'm'; import X, {a} from 'm'; import 'm'
    let j = i + 1;
    const defaults: string[] = [];
    const named: Array<[string, string]> = [];
    if (this.isId(j, 'type')) j++;
    for (let guard = 0; j < lim && more(guard, 80); guard++) {
      const t = this.tk(j);
      if (t.t === 'str') break;
      if (t.t === 'id' && t.v === 'from') { j++; break; }
      if (t.t === 'op' && t.v === '*' && this.isId(j + 1, 'as') && this.isId(j + 2)) { defaults.push(this.tk(j + 2).v); j += 3; continue; }
      if (t.t === 'op' && t.v === '{') {
        const c = this.closeOf(j, lim);
        if (c < 0) return i + 1;
        for (const [x, y] of this.splitTop(j + 1, c)) {
          let k = x;
          if (this.isId(k, 'type')) k++;
          if (!this.isId(k)) continue;
          const orig = this.tk(k).v;
          const local = this.isId(k + 1, 'as') && this.isId(k + 2) && k + 2 < y ? this.tk(k + 2).v : orig;
          named.push([local, orig]);
        }
        j = c + 1; continue;
      }
      if (t.t === 'id') { defaults.push(t.v); j++; continue; }
      if (t.t === 'op' && t.v === ',') { j++; continue; }
      return i + 1;
    }
    const m = this.tk(j);
    if (m.t !== 'str') return i + 1;
    const mod = canonMod(m.v);
    for (const d of defaults) this.alias.set(d, mod);
    for (const [local, orig] of named) this.alias.set(local, canon(mod + '.' + orig));
    return j + 1;
  }

  private jsDestructure(open: number, lim: number): number {
    const c = this.closeOf(open, lim);
    if (c < 0 || !this.isOp(c + 1, '=')) return open;
    const e = this.exprEnd(c + 2, lim, true);
    const rhs = this.ev(c + 2, e);
    for (const [x, y] of this.splitTop(open + 1, c)) {
      if (!this.isId(x)) continue;
      const key = this.tk(x).v;
      const local = this.isOp(x + 1, ':') && this.isId(x + 2) && x + 2 < y ? this.tk(x + 2).v : key;
      if (rhs.k === 'dict' && rhs.keys?.has(key)) { this.bind(local, rhs.keys.get(key) ?? vUnk()); continue; }
      const got = this.member(rhs, key, false);
      this.bind(local, got);
    }
    return c + 1;
  }

  private jsFor(i: number, lim: number): number {
    let j = i + 1;
    if (this.isId(j, 'await')) j++;
    if (!this.isOp(j, '(')) return i + 1;
    const c = this.closeOf(j, lim);
    if (c < 0) return i + 1;
    let k = j + 1;
    if (this.isId(k, 'const') || this.isId(k, 'let') || this.isId(k, 'var')) k++;
    const names: string[] = [];
    let p = k;
    while (p < c && !(this.isId(p, 'of') || this.isId(p, 'in'))) {
      const t = this.tk(p);
      if (t.t === 'id') names.push(t.v);
      else if (!(t.t === 'op' && '[]{},'.includes(t.v))) return i + 1;
      p++;
      if (p - k > 12) return i + 1;
    }
    if (p >= c || names.length === 0) return i + 1;
    const el = this.elementOf(this.ev(p + 1, c));
    for (const nm of names) this.bind(nm, el);
    return p + 1;
  }

  private perlFor(i: number, lim: number): number {
    let j = i + 1;
    let name = '$_';
    if (this.isId(j, 'my') || this.isId(j, 'our')) j++;
    if (this.isId(j) && this.tk(j).v.startsWith('$')) { name = this.tk(j).v; j++; }
    if (this.isOp(j, '(')) {
      const c = this.closeOf(j, lim);
      if (c < 0) return i + 1;
      // C style for (;;)
      for (let k = j + 1; k < c; k++) if (this.isOp(k, ';')) return i + 1;
      this.bind(name, this.elementOf(this.ev(j + 1, c)));
      return j + 1;
    }
    // statement modifier: `unlink $_ for glob("*");`
    const e = this.exprEnd(j, lim, false);
    if (e > j) this.bind('$_', this.elementOf(this.ev(j, e)));
    return i + 1;
  }

  private phpForeach(i: number, lim: number): number {
    const c = this.closeOf(i + 1, lim);
    if (c < 0) return i + 1;
    let as = -1;
    for (let k = i + 2; k < c; k++) {
      if (this.isOp(k, '(') || this.isOp(k, '[')) { const m = this.closeOf(k, c); if (m > 0) { k = m; continue; } }
      if (this.isId(k, 'as')) { as = k; break; }
    }
    if (as < 0) return i + 1;
    const el = this.elementOf(this.ev(i + 2, as));
    for (let k = as + 1; k < c; k++) if (this.tk(k).t === 'id') this.bind(this.tk(k).v, el);
    return i + 2;
  }

  /** `name = expr`, `name: T = expr`, `name += expr`, `obj.attr = expr`. */
  private assignment(i: number, lim: number): void {
    let j = i + 1;
    let name = this.tk(i).v;
    while (this.isOp(j, '.') && this.isId(j + 1)) { name += '.' + this.tk(j + 1).v; j += 2; }
    if (this.isOp(j, ':') && (this.lang === 'node' || this.lang === 'python') && !this.isOp(i - 1, '{') && !this.isOp(i - 1, ',') && !this.isOp(i - 1, '?')) {
      // type annotation: skip to '=' on the same statement
      let k = j + 1, steps = 0;
      while (k < lim && steps < 14) {
        const t = this.tk(k);
        if (t.nl) break;
        if (t.t === 'op' && (t.v === '(' || t.v === '[' || t.v === '{')) { const m = this.closeOf(k, lim); if (m < 0) break; k = m + 1; steps++; continue; }
        if (t.t === 'op' && (t.v === '=' || t.v === ',' || t.v === ')' || t.v === ';' || t.v === '}')) break;
        if (t.t === 'str' || t.t === 'num') break;
        k++; steps++;
      }
      if (this.isOp(k, '=')) j = k; else return;
    }
    const op = this.tk(j);
    if (op.t !== 'op') return;
    if (op.v !== '=' && op.v !== '+=' && op.v !== '.=' && op.v !== '||=' && op.v !== '??=' && op.v !== ':=') return;
    const e = this.exprEnd(j + 1, lim, true);
    if (e <= j + 1) return;
    let v = this.ev(j + 1, e);
    if (op.v === '+=' || op.v === '.=') {
      const old = this.lookup(name);
      if (old && old.k === 'list' && v.k === 'list') v = vList((old.items ?? []).concat(v.items ?? []));
      else v = old ? cat(old, v) : cat(vUnk(), v);
    } else if (op.v === '||=' || op.v === '??=') {
      const old = this.lookup(name);
      if (old && old.k !== 'unk') return;
    }
    if (v.k === 'fn' && v.fn) this.funcs.set(name, v.fn.params);
    if (this.pending.length < 64) this.pending.push({ name, v, e });
    else this.bind(name, v);
  }

  /** End of the expression that starts at i: `;`, a closing bracket, a line break that does not continue, or a top level comma. */
  exprEnd(i: number, lim: number, stopComma: boolean, stopColon = false): number {
    let j = i;
    while (j < lim) {
      spend(1);
      const t = this.tk(j);
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') {
          if (j > i && t.nl && this.lang !== 'node') break;
          const m = this.closeOf(j, lim);
          if (m < 0) return j === i ? j : j;
          j = m + 1; continue;
        }
        if (t.v === ')' || t.v === ']' || t.v === '}' || t.v === ';') break;
        if (t.v === ',' && stopComma) break;
        if (t.v === ':' && stopColon) break;
      }
      if (j > i && t.nl) {
        const p = this.tk(j - 1);
        const contPrev = p.t === 'op' && !(p.v === ')' || p.v === ']' || p.v === '}');
        const contCur = t.t === 'op' && (t.v === '.' || t.v === '+' || t.v === '.cat' || t.v === '?' || t.v === ':' || t.v === '||' || t.v === '&&' || t.v === '|>');
        if (!contPrev && !contCur) break;
        if (this.lang === 'python' && !contPrev) break;
      }
      if (stopColon && t.t === 'id' && j > i && (t.v === 'if' || t.v === 'for')) break;
      j++;
    }
    return j;
  }

  /** Split [a,b) at top level commas. */
  splitTop(a: number, b: number): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    let s = a, j = a;
    while (j < b) {
      const t = this.tk(j);
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') { const m = this.closeOf(j, b); if (m > 0) { j = m + 1; continue; } }
        if (t.v === ',') { if (j > s) out.push([s, j]); s = j + 1; }
      }
      j++;
    }
    if (b > s) out.push([s, b]);
    return out;
  }

  // ---- values ---------------------------------------------------------------

  strVal(t: Tok): Val {
    const parts = t.parts;
    if (!parts || (parts.length === 1 && typeof parts[0] === 'string')) return vStr(t.v, T_INLINE);
    let out: Val = vStr('');
    for (const p of parts) {
      if (typeof p === 'string') { out = cat(out, vStr(p)); continue; }
      out = cat(out, this.evalSnippet(p.expr));
    }
    return out;
  }

  private evalSnippet(expr: string): Val {
    const sub = this.child(expr);
    if (!sub) return vUnk();
    const was = sub.quiet;
    sub.quiet = true;
    const v = sub.ev(0, sub.toks.length);
    sub.quiet = was;
    this.budget -= 5;
    return v;
  }

  elementOf(v: Val): Val {
    if (v.k === 'str' && v.mass) return v;
    if (v.k === 'list') {
      const items = v.items ?? [];
      if (items.length === 0) return vUnk(undefined, v.t);
      return { k: 'alt', items: items.slice(0, 64), t: v.t };
    }
    if (v.k === 'alt') return v;
    const out = vUnk(v.o ? v.o + '[]' : undefined, v.t & ~T_INLINE);
    if (v.mass) out.mass = true;
    if (v.ek) out.ek = v.ek;
    return out;
  }

  envKey(name: string): Val {
    if (HOME_KEYS.has(name)) return vStr('~');
    if (name === 'PWD' || name === 'INIT_CWD' || name === 'OLDPWD') return vStr('.');
    if (TEMP_KEYS.has(name)) return vStr(TEMP_DIR);
    return { k: 'unk', o: 'env.' + name, t: T_ENVKEY, ek: [name] };
  }

  /** Meaning of a bare name. */
  resolveName(name: string): Val {
    const known = this.lookup(name);
    if (known) return known;
    const al = this.alias.get(name);
    if (al) return this.sym(al);
    switch (name) {
      case '__dirname': case '__DIR__': return vStr('.');
      case '__filename': case '__file__': case '__FILE__': return vStr('./__script__');
      case 'True': case 'true': case 'TRUE': return vBool(true);
      case 'False': case 'false': case 'FALSE': return vBool(false);
      case 'PHP_BINARY': return vStr('php');
      case 'PHP_EOL': return vStr('\n');
      case 'DIRECTORY_SEPARATOR': return vStr('/');
      // pytest gives each test its own temp folder under these names
      case 'tmp_path': case 'tmpdir': return this.lang === 'python' ? { k: 'str', s: TEMP_DIR, t: 0, path: true } : this.sym(name);
      default: return this.sym(name);
    }
  }

  /** A symbolic path, with the constants the reader knows. */
  sym(path: string): Val {
    spend(8 + (path.length >> 3));
    const o = canon(path);
    if (ENV_ROOTS.has(o)) return vUnk(o, T_ENVALL);
    switch (o) {
      case 'sys.executable': return vStr('python');
      case 'process.execPath': case 'process.argv0': return vStr('node');
      case 'os.sep': case 'path.sep': case 'os.path.sep': case 'File.SEPARATOR': return vStr('/');
      case 'os.curdir': return vStr('.');
      case 'os.pardir': return vStr('..');
      case 'os.devnull': return vStr('/dev/null');
      case 'os.linesep': case 'os.EOL': return vStr('\n');
      case 'import.meta.dirname': return vStr('.');
      case 'import.meta.url': case 'import.meta.filename': return vStr('./__script__');
      case 'RbConfig.ruby': return vStr('ruby');
      case 'sys.argv': case 'process.argv': case 'Deno.args': case 'Bun.argv': case 'ARGV': case '$ARGV': case '@ARGV': case '$argv': case '$*': return vUnk(o, T_ARGV);
      default: return vUnk(o);
    }
  }

  member(cur: Val, name: string, isCall: boolean): Val {
    if (cur.k === 'unk') {
      const o = cur.o ?? '?';
      if (ENV_ROOTS.has(o) && (this.lang === 'node' || o === 'import.meta.env') && !isCall) return this.envKey(name);
      if (name === 'homedir' && !isCall && /userInfo\(\)$/.test(o)) return vStr('~');
      const out = this.sym(o + '.' + name);
      if (out.k === 'unk') { out.t |= cur.t & ~T_INLINE; if (cur.ek) out.ek = cur.ek; if (cur.mass) out.mass = true; }
      return out;
    }
    if (cur.k === 'str' && !isCall) {
      if (name === 'parent') { const d: Val = { ...cur, s: dirName(cur.s ?? '') }; return d; }
      if (name === 'length' && isFull(cur)) return vNum(cur.s.length);
      if (cur.mass || cur.path) {
        if (name === 'parents') return { k: 'unk', o: '<path>.parents', t: cur.t, lits: [cur.s ?? ''] };
        if (name === 'name' || name === 'path' || name === 'fullPath' || name === 'pathname') return cur;
      }
    }
    if (cur.k === 'dict' && !isCall && cur.keys?.has(name)) return cur.keys.get(name) ?? vUnk();
    const tag = cur.k === 'str' ? (cur.path ? '<path>' : '<str>') : cur.k === 'list' ? '<list>' : cur.k === 'dict' ? '<dict>' : '<val>';
    const out = vUnk((cur.o ?? tag) + '.' + name, cur.t & ~T_INLINE);
    if (cur.mass) out.mass = true;
    if (cur.ek) out.ek = cur.ek;
    return out;
  }

  private index(cur: Val, before: Val, a: number, b: number): Val {
    // python slice
    let colon = false;
    for (let k = a; k < b; k++) {
      if (this.isOp(k, '(') || this.isOp(k, '[') || this.isOp(k, '{')) { const m = this.closeOf(k, b); if (m > 0) { k = m; continue; } }
      if (this.isOp(k, ':')) { colon = true; break; }
    }
    if (colon) {
      const rev = b - a === 4 && this.isOp(a, ':') && this.isOp(a + 1, ':') && this.isOp(a + 2, '-') && this.tk(a + 3).v === '1';
      const rev2 = b - a === 3 && this.isOp(a, '::') && this.isOp(a + 1, '-') && this.tk(a + 2).v === '1';
      if (rev || rev2) {
        if (isFull(cur)) return { ...cur, s: reverseText(cur.s) };
        if (cur.k === 'list') return vList((cur.items ?? []).slice().reverse());
      }
      const sl = vUnk(cur.o, cur.t & ~T_INLINE);
      if (cur.ek) sl.ek = cur.ek;
      if (cur.k === 'str') sl.lits = [asText(cur)];
      return sl;
    }
    const idx = this.ev(a, b);
    const key = isFull(idx) ? idx.s : idx.k === 'unk' && idx.o && /^[A-Za-z_]\w*$/.test(idx.o) && this.lang === 'perl' ? idx.o : null;
    if (cur.k === 'unk' && cur.o && ENV_ROOTS.has(cur.o)) {
      if (key !== null) return this.envKey(key);
      return vUnk('env.?', T_ENVKEY);
    }
    if (cur.k === 'unk' && cur.o === '<path>.parents' && idx.k === 'num') {
      let s = before.k === 'str' ? before.s ?? '' : cur.lits?.[0] ?? '';
      for (let k = 0; k <= (idx.n ?? 0) && k < 8; k++) s = dirName(s);
      return { k: 'str', s, t: cur.t, path: true };
    }
    if (cur.k === 'list' && idx.k === 'num') {
      const items = cur.items ?? [];
      const n = idx.n ?? 0;
      return items[n < 0 ? items.length + n : n] ?? vUnk();
    }
    if (cur.k === 'dict' && key !== null) return cur.keys?.get(key) ?? vUnk(undefined, cur.t);
    if (key !== null && cur.k === 'unk' && /^[A-Za-z_$][\w$]*$/.test(key) && cur.o && !/argv|ARGV/.test(cur.o)) return this.member(cur, key, true);
    const out = vUnk(cur.o ? cur.o + '[]' : undefined, (cur.t | idx.t) & ~T_INLINE);
    if (cur.ek) out.ek = cur.ek;
    if (cur.mass) out.mass = true;
    return out;
  }

  // ---- chains ---------------------------------------------------------------

  /** Parse and evaluate a primary followed by `.name`, `(args)`, `[index]`. With fx, report effects for each call. */
  walkChain(i: number, lim: number, fx: boolean): { val: Val; end: number } {
    if (--this.budget < 0) { this.capped = true; return { val: vUnk(), end: i + 1 }; }
    const t0 = this.tk(i);
    let cur: Val;
    let j = i + 1;
    if (t0.t === 'id') {
      if (t0.v === 'function' || t0.v === 'lambda' || t0.v === 'fn' || (t0.v === 'async' && (this.isId(i + 1, 'function') || this.isOp(i + 1, '(')))) {
        const f = this.fnLiteral(i, lim);
        if (f) return f;
      }
      cur = this.resolveName(t0.v);
    } else if (t0.t === 'str') {
      cur = t0.q === 'regex' ? vUnk('<regex>') : this.strVal(t0);
      if (t0.q === 'cmd') cur = vUnk('<cmd>', taintOf(cur));
      while ((this.lang === 'python' || this.lang === 'ruby') && this.tk(j).t === 'str' && j < lim && this.tk(j).q !== 'regex') { cur = cat(cur, this.strVal(this.tk(j))); j++; }
    } else if (t0.t === 'num') {
      cur = vNum(parseNum(t0.v));
    } else if (t0.t === 'op' && (t0.v === '[' || t0.v === '(' || t0.v === '{')) {
      const c = this.closeOf(i, lim);
      if (c < 0) return { val: vUnk(), end: i + 1 };
      cur = t0.v === '[' ? this.listLit(i + 1, c) : t0.v === '(' ? this.parenLit(i + 1, c) : this.dictLit(i + 1, c);
      j = c + 1;
    } else {
      return { val: vUnk(), end: i + 1 };
    }

    let before: Val = vUnk();
    let lastName = '';
    for (let guard = 0; j < lim && more(guard, 200); guard++) {
      const t = this.tk(j);
      if (t.t === 'op' && t.v === '.' ) {
        const nx = this.tk(j + 1);
        if (j + 1 < lim && nx.t === 'id') {
          const nextIsCall = this.isOp(j + 2, '(') && j + 2 < lim && !this.tk(j + 2).nl;
          before = cur;
          const bare = this.bareArgsAt(j + 2, lim, nx.v);
          cur = this.member(cur, nx.v, nextIsCall || bare);
          if (this.lang === 'ruby' && !nextIsCall && !bare && cur.k === 'unk' && cur.o) {
            const auto = this.foldCall(cur.o, before, NO_ARGS, cur);
            if (!(auto.k === 'unk' && auto.o === cur.o + '()')) cur = auto;
          }
          lastName = nx.v;
          j += 2; continue;
        }
        if (j + 1 < lim && nx.t === 'op' && nx.v === '(') { j++; continue; }
        if (j + 1 < lim && nx.t === 'op' && (nx.v === '[' || nx.v === '{') && (this.lang === 'perl' || this.lang === 'php')) { j++; continue; }
        break;
      }
      if (t.t === 'op' && t.v === '(' && !t.nl) {
        const c = this.closeOf(j, lim);
        if (c < 0) break;
        const res = this.call(cur, before, j + 1, c, fx, lastName, c + 1, lim);
        before = cur; cur = res; lastName = '';
        j = c + 1; continue;
      }
      if (t.t === 'op' && t.v === '[' && !t.nl && !(this.lang === 'ruby' && t.sp) && !(this.lang === 'perl' && t.sp)) {
        const c = this.closeOf(j, lim);
        if (c < 0) break;
        const nv = this.index(cur, before, j + 1, c);
        before = cur; cur = nv; lastName = '';
        j = c + 1; continue;
      }
      if (t.t === 'op' && t.v === '{' && this.lang === 'perl' && !t.sp && (t0.v.startsWith('$') || this.isOp(j - 1, '.'))) {
        const c = this.closeOf(j, lim);
        if (c < 0) break;
        const nv = this.index(cur, before, j + 1, c);
        before = cur; cur = nv; lastName = '';
        j = c + 1; continue;
      }
      if (t.t === 'str' && t.q === 'tpl' && this.lang === 'node' && (cur.k === 'unk' || cur.k === 'fn')) {
        const sv = this.strVal(t);
        if (fx) applyTemplate(this, cur.o ?? '?', sv);
        cur = vUnk((cur.o ?? '?') + '()', taintOf(sv) & ~T_INLINE);
        lastName = '';
        j++; continue;
      }
      if (t.t === 'op' && t.v === '!' && this.lang === 'node' && !t.sp && (this.isOp(j + 1, '.') || this.isOp(j + 1, '('))) { j++; continue; }
      // call without parentheses (ruby, perl)
      const nameForBare = lastName || (j === i + 1 && t0.t === 'id' ? t0.v : '');
      if (nameForBare && this.bareArgsAt(j, lim, nameForBare)) {
        const e = this.bareEnd(j, lim);
        const res = this.call(cur, before, j, e, fx, lastName, e, lim);
        before = cur; cur = res; lastName = '';
        j = e;
      }
      break;
    }
    if (fx && cur.k === 'unk' && cur.o && (lastName || j === i + 1)) {
      if (t0.t === 'id') applyName(this, cur.o, before, j, lim);
      this.blockBind(j, lim, before, cur, lastName || t0.v);
    }
    return { val: cur, end: j };
  }

  private bareArgsAt(j: number, lim: number, name: string): boolean {
    if (this.lang !== 'ruby' && this.lang !== 'perl') return false;
    if (j >= lim) return false;
    const t = this.tk(j);
    if (t.nl || !t.sp) return false;
    if (KEYWORDS.has(name) && name !== 'delete') return false;
    if (t.t === 'str') return t.q !== 'regex' || BARE_CALLS.has(name);
    if (!BARE_CALLS.has(name)) return false;
    if (t.t === 'num') return true;
    if (t.t === 'id') return !STOP_WORDS.has(t.v);
    return t.t === 'op' && (t.v === '[' || t.v === '-' || t.v === '*' || t.v === '\\');
  }

  private bareEnd(j: number, lim: number): number {
    if (lim !== this.bareLim) { this.bareEnds.clear(); this.bareLim = lim; }
    const known = this.bareEnds.get(j);
    if (known !== undefined) return known;
    const seen: number[] = [];
    let k = j;
    while (k < lim) {
      spend(1);
      seen.push(k);
      const t = this.tk(k);
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || (t.v === '{' && this.isOp(k - 1, ','))) { const m = this.closeOf(k, lim); if (m < 0) break; k = m + 1; continue; }
        if (t.v === ')' || t.v === ']' || t.v === '}' || t.v === ';' || t.v === '||' || t.v === '&&' || t.v === '{') break;
      }
      if (k > j && t.nl && !this.isOp(k - 1, ',')) break;
      if (t.t === 'id' && k > j && (t.v === 'if' || t.v === 'unless' || t.v === 'while' || t.v === 'until' || t.v === 'do' || t.v === 'or' || t.v === 'and' || t.v === 'then' || t.v === 'for' || t.v === 'foreach' || t.v === 'rescue')) break;
      k++;
    }
    // a scan that starts at a word this one went over ends at the same place
    for (const at of seen) if (at < k) this.bareEnds.set(at, k);
    return k;
  }

  /** Ruby blocks after a call: `{ |x| ... }` or `do |x| ... end`. Binds the block parameters. */
  private blockBind(j: number, lim: number, recv: Val, result: Val, name: string): void {
    if (this.lang !== 'ruby') return;
    let k = j;
    if (this.isOp(k, '{') || this.isId(k, 'do')) k++; else return;
    if (!this.isOp(k, '|')) return;
    const params: string[] = [];
    for (k = k + 1; k < lim && k < j + 12 && !this.isOp(k, '|'); k++) if (this.tk(k).t === 'id') params.push(this.tk(k).v);
    const src = ITER_METHODS.has(name) || /^(each|map|select|reject|collect)/.test(name) ? this.elementOf(recv) : this.elementOf(result);
    for (const p of params) this.bind(p, src);
  }

  private fnLiteral(i: number, lim: number): { val: Val; end: number } | null {
    let k = i;
    if (this.isId(k, 'async')) k++;
    const params: string[] = [];
    if (this.isId(k, 'lambda')) {
      let p = k + 1;
      while (p < lim && !this.isOp(p, ':')) { if (this.tk(p).t === 'id') params.push(this.tk(p).v); p++; if (p - k > 12) return null; }
      const e = this.exprEnd(p + 1, lim, true);
      return { val: { k: 'fn', t: 0, fn: { params, a: p + 1, b: e } }, end: e };
    }
    if (this.isId(k, 'function') || this.isId(k, 'fn')) {
      k++;
      if (this.isOp(k, '*')) k++;
      if (this.isId(k)) k++;
      if (!this.isOp(k, '(')) return null;
      const c = this.closeOf(k, lim);
      if (c < 0) return null;
      for (let p = k + 1; p < c; p++) if (this.tk(p).t === 'id' && (this.isOp(p - 1, '(') || this.isOp(p - 1, ',') || this.lang === 'php')) params.push(this.tk(p).v);
      let body = c + 1;
      if (this.isId(body, 'use') && this.isOp(body + 1, '(')) { const u = this.closeOf(body + 1, lim); if (u > 0) body = u + 1; }
      if (this.isOp(body, '=>')) { const e = this.exprEnd(body + 1, lim, true); return { val: { k: 'fn', t: 0, fn: { params, a: body + 1, b: e } }, end: e }; }
      if (!this.isOp(body, '{')) return null;
      const bc = this.closeOf(body, lim);
      if (bc < 0) return null;
      return { val: { k: 'fn', t: 0, fn: { params, a: body + 1, b: bc } }, end: bc + 1 };
    }
    return null;
  }

  parseArgs(a: number, b: number): Args {
    const pos: Val[] = [];
    const kw = new Map<string, Val>();
    const all: Arg[] = [];
    for (const [x0, y] of this.splitTop(a, b)) {
      let x = x0;
      let name: string | undefined;
      const t = this.tk(x);
      if (t.t === 'id' && x + 1 < y) {
        if (this.isOp(x + 1, '=') && (this.lang === 'python')) { name = t.v; x += 2; }
        else if (this.isOp(x + 1, ':') && (this.lang === 'ruby' || this.lang === 'php') && !this.isOp(x + 2, ':')) { name = t.v; x += 2; }
      } else if (t.t === 'str' && this.isOp(x + 1, '=>') && this.lang === 'ruby') { name = t.v; x += 2; }
      const spread = this.isOp(x, '**');
      const v = this.ev(x, y);
      if (name !== undefined) { kw.set(name, v); all.push({ name, v, a: x, b: y }); }
      else if (spread && v.k === 'dict') { for (const [k2, v2] of v.keys ?? []) kw.set(k2, v2); all.push({ v, a: x, b: y }); }
      else { pos.push(v); all.push({ v, a: x, b: y }); }
      if (all.length > 64) break;
    }
    return { pos, kw, all };
  }

  private call(callee: Val, before: Val, a: number, b: number, fx: boolean, lastName: string, after: number, lim: number): Val {
    const args = this.parseArgs(a, b);
    let path = callee.o ?? '?';
    if (fx) {
      const first = args.pos[0];
      if ((lastName === 'endswith' || lastName === 'endsWith' || lastName === 'end_with?') && first && this.isId(a - 4) && this.isOp(a - 3, '.')) {
        const lit = first.k === 'list' ? first.items?.[0] : first;
        if (lit && isFull(lit)) this.noteFilter(this.tk(a - 4).v, lit.s);
      } else if (/^(fnmatch\.fnmatch|fnmatch|fnmatch\.fnmatchcase|minimatch|File\.fnmatch)$/.test(path) && this.isId(a) && args.pos[1] && isFull(args.pos[1])) {
        const m = /^\*+(\.[\w.-]+)$/.exec(args.pos[1].s);
        if (m && m[1]) this.noteFilter(this.tk(a).v, m[1]);
      } else if (/^(path\.extname|os\.path\.splitext|File\.extname)$/.test(path) && this.isId(a) && b === a + 1) {
        for (let k = b + 1; k < b + 7 && k < lim; k++) { const t = this.tk(k); if (t.t === 'str') { this.noteFilter(this.tk(a).v, t.v); break; } if (t.nl) break; }
      }
      if (this.lang === 'perl' && (path === 'find' || path === 'File.Find.find' || path === 'finddepth')) {
        const dirs = args.pos.filter((v) => v.k !== 'fn' && v.k !== 'dict' && v.k !== 'unk');
        const el = this.listing(dirs[0] ?? vUnk(), '*');
        this.bind('$_', el); this.bind('$File.Find.name', el);
      }
    }
    if (isFull(callee) && this.lang === 'php' && /^[A-Za-z_]\w*$/.test(callee.s)) path = callee.s; // variable function
    if (callee.k === 'fn') path = '<fn>';
    const self = lastName ? before : undefined;
    const res = this.foldCall(path, self, args, callee);
    if (fx && DB_OPEN.test(path)) {
      const file = args.pos[0] ?? args.kw.get('database');
      if (file) this.dbOpens.push(file);
    }
    if (fx) {
      // user function called with values: remember them for the parameters
      const params = callee.k === 'fn' && callee.fn ? callee.fn.params : this.funcs.get(path);
      if (params) params.forEach((p, k) => {
        const v = args.pos[k];
        if (!v || v.k === 'fn') return;
        const old = this.lookup(p);
        const solid = (x: Val): boolean => isFull(x) || x.k === 'num' || x.k === 'list' || x.k === 'alt' || x.k === 'dict';
        if (solid(v) || !old || !solid(old)) { if (v.k !== 'unk' || v.t || v.mass) this.bind(p, v); }
      });
      this.callbackBind(path, self, args, res, lastName);
      applyRules(this, path, self, args, res, callee);
      this.blockBind(after, lim, self ?? vUnk(), res, lastName || path);
    }
    return res;
  }

  /** Bind parameters of function arguments: iteration callbacks, node style callbacks, promise handlers. */
  private callbackBind(path: string, self: Val | undefined, args: Args, res: Val, lastName: string): void {
    const fns = args.pos.filter((v) => v.k === 'fn' && v.fn);
    if (fns.length === 0) return;
    const f = fns[fns.length - 1]?.fn;
    if (!f) return;
    const l = lastName || path;
    if (self && (ITER_METHODS.has(l))) {
      const el = this.elementOf(self);
      if (f.params[0]) this.bind(f.params[0], el);
      return;
    }
    if (self && (l === 'then' || l === 'tap' || l === 'pipe')) { if (f.params[0]) this.bind(f.params[0], self); return; }
    if (path === 'map' || path === 'filter' || path === 'array_map' || path === 'array_filter' || path === 'array_walk' || path === 'usort') {
      const data = args.pos.find((v) => v.k !== 'fn');
      if (data && f.params[0]) this.bind(f.params[0], this.elementOf(data));
      return;
    }
    // node callback (err, data) => ...
    if (res.k === 'str' || res.t || res.mass) {
      if (f.params.length >= 2 && f.params[1]) this.bind(f.params[1], res);
      else if (f.params.length === 1 && f.params[0] && !/^(e|err|error|ex)$/i.test(f.params[0])) this.bind(f.params[0], res);
    }
  }

  // ---- literals ---------------------------------------------------------------

  private listLit(a: number, b: number): Val {
    // comprehension: [EXPR for X in LIST]
    const comp = this.comprehension(a, b);
    if (comp) return comp;
    const items: Val[] = [];
    let t = 0;
    for (const [x, y] of this.splitTop(a, b)) {
      if (items.length >= 2000) { t |= T_DECODED; break; }
      const spread = this.isOp(x, '...') || this.isOp(x, '*');
      const v = this.ev(x, y);
      if (spread && v.k === 'list') items.push(...(v.items ?? []));
      else if (spread && v.k === 'str' && v.mass) items.push(v);
      else items.push(v);
    }
    const out = vList(items);
    out.t |= t;
    if (items.length > 0 && items.every((v) => v.mass)) out.mass = true;
    return out;
  }

  private comprehension(a: number, b: number): Val | null {
    if (this.lang !== 'python') return null;
    let f = -1;
    for (let k = a; k < b; k++) {
      if (this.isOp(k, '(') || this.isOp(k, '[') || this.isOp(k, '{')) { const m = this.closeOf(k, b); if (m > 0) { k = m; continue; } }
      if (this.isId(k, 'for') && k > a) { f = k; break; }
    }
    if (f < 0 || !this.isId(f + 1) || !this.isId(f + 2, 'in')) return null;
    const name = this.tk(f + 1).v;
    let e = f + 3;
    while (e < b && !(this.isId(e, 'if') || this.isId(e, 'for'))) {
      if (this.isOp(e, '(') || this.isOp(e, '[') || this.isOp(e, '{')) { const m = this.closeOf(e, b); if (m > 0) { e = m + 1; continue; } }
      e++;
    }
    const src = this.ev(f + 3, e);
    if (src.k === 'list' || isFull(src)) {
      const seq: Val[] = src.k === 'list' ? src.items ?? [] : (src.s ?? '').split('').map((ch) => vStr(ch));
      if (seq.length > 4000) return vUnk(undefined, T_DECODED);
      const saved = this.env.get(name);
      const out: Val[] = [];
      for (const it of seq) { this.env.set(name, it); out.push(this.ev(a, f)); if (this.budget < 0) break; }
      if (saved) this.env.set(name, saved); else this.env.delete(name);
      return vList(out);
    }
    const out = vUnk(undefined, src.t & ~T_INLINE);
    if (src.mass) { out.mass = true; }
    return src.k === 'str' && src.mass ? vList([src]) : out;
  }

  private parenLit(a: number, b: number): Val {
    const comp = this.comprehension(a, b);
    if (comp) return comp;
    const parts = this.splitTop(a, b);
    // arrow function parameters are handled by ev; here: tuple or grouped expression
    let commas = false;
    for (let k = a; k < b; k++) {
      if (this.isOp(k, '(') || this.isOp(k, '[') || this.isOp(k, '{')) { const m = this.closeOf(k, b); if (m > 0) { k = m; continue; } }
      if (this.isOp(k, ',')) { commas = true; break; }
    }
    if (!commas) return parts[0] ? this.ev(parts[0][0], parts[0][1]) : vList([]);
    return vList(parts.slice(0, 2000).map(([x, y]) => this.ev(x, y)));
  }

  private dictLit(a: number, b: number): Val {
    const keys = new Map<string, Val>();
    let t = 0;
    if (this.isOp(a, '|')) return { k: 'fn', t: 0, fn: { params: this.isId(a + 1) ? [this.tk(a + 1).v] : [], a, b } };
    for (const [x0, y] of this.splitTop(a, b)) {
      let x = x0;
      if (this.isOp(x, '...') || this.isOp(x, '**')) { const v = this.ev(x + 1, y); t |= taintOf(v); if (v.k === 'dict') for (const [k2, v2] of v.keys ?? []) keys.set(k2, v2); continue; }
      const kt = this.tk(x);
      let key: string | null = null;
      if (kt.t === 'id' || kt.t === 'str' || kt.t === 'num') key = kt.v;
      else if (kt.t === 'op' && kt.v === '[') { const m = this.closeOf(x, y); if (m > 0) { const kv = this.ev(x + 1, m); key = isFull(kv) ? kv.s : '?'; x = m; } }
      if (key === null) { t |= taintOf(this.ev(x, y)); continue; }
      if (this.isOp(x + 1, ':') || this.isOp(x + 1, '=>')) {
        keys.set(key, this.ev(x + 2, y));
      } else if (x + 1 >= y && kt.t === 'id') {
        keys.set(key, this.resolveName(key)); // shorthand {a}
      } else if (this.isOp(x + 1, '(')) {
        keys.set(key, vUnk()); // method shorthand
      } else {
        t |= taintOf(this.ev(x, y));
      }
      if (keys.size > 200) break;
    }
    let tt = t;
    for (const v of keys.values()) tt |= taintOf(v);
    return { k: 'dict', keys, t: tt & ~T_INLINE };
  }

  // ---- expressions ----------------------------------------------------------

  /** Where the words and signs before a value end. Kept for each place in the run:
   * `print print print ...` asks from every one of them. */
  private prefixEnd(from: number): number {
    const known = this.prefixEnds.get(from);
    if (known !== undefined) return known;
    let a = from;
    while (a < this.toks.length) {
      const t = this.tk(a);
      if (t.t === 'id' && PREFIX_WORDS.has(t.v) && !this.isOp(a + 1, '.') && !this.isOp(a + 1, '(') && !this.isOp(a + 1, '=')) a++;
      else if (t.t === 'op' && (t.v === '*' || t.v === '**' || t.v === '...' || t.v === '&' || t.v === '\\' || t.v === '!' || t.v === '@')) a++;
      else break;
    }
    if (a - from > 1) for (let k = from; k <= a; k++) this.prefixEnds.set(k, a);
    return a;
  }

  ev(a0: number, b0: number): Val {
    let b = b0;
    if (--this.budget < 0) { this.capped = true; return vUnk(); }
    spend(8);
    if (a0 >= b) return vUnk();
    let a = this.prefixEnd(a0);
    if (a >= b) a = this.tk(b - 1).t === 'id' ? b - 1 : b;
    if (a >= b) return vUnk();
    if (this.lang === 'node') {
      // TypeScript: `value as T`, `value satisfies T`
      for (let j = a + 1; j < b; j++) {
        if (this.isOp(j, '(') || this.isOp(j, '[') || this.isOp(j, '{')) { const m = this.closeOf(j, b); if (m > 0) { j = m; continue; } }
        if ((this.isId(j, 'as') || this.isId(j, 'satisfies')) && j + 1 < b) { b = j; break; }
      }
    }
    // top level operator survey
    spend(b - a);
    let arrow = -1, quest = -1, pyIf = -1, orAt = -1, andAt = -1, cmp = -1, fmt = -1;
    const plus: number[] = [];
    const arith: number[] = [];
    for (let j = a; j < b; j++) {
      const t = this.tk(j);
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') { const m = this.closeOf(j, b); if (m > 0) { j = m; continue; } }
        if (j === a) continue;
        switch (t.v) {
          case '=>': if (arrow < 0) arrow = j; break;
          case '?': if (quest < 0) quest = j; break;
          case '||': case '??': if (orAt < 0) orAt = j; break;
          case '&&': if (andAt < 0) andAt = j; break;
          case '==': case '===': case '!=': case '!==': case '<': case '>': case '<=': case '>=': case '=~': case '!~': case '<=>': if (cmp < 0) cmp = j; break;
          case '+': case '.cat': plus.push(j); break;
          case '%': if (fmt < 0) fmt = j; arith.push(j); break;
          case '-': case '*': case '/': case '^': case '|': case '&': case '<<': case '>>': case '//': case '**': {
            const p = this.tk(j - 1);
            const binary = p.t !== 'op' || p.v === ')' || p.v === ']' || p.v === '}';
            if (binary) arith.push(j);
            break;
          }
          default: break;
        }
      } else if (t.t === 'id' && j > a) {
        if (t.v === 'if' && pyIf < 0 && this.lang === 'python') pyIf = j;
        else if ((t.v === 'or') && orAt < 0) orAt = j;
        else if ((t.v === 'and') && andAt < 0) andAt = j;
        else if ((t.v === 'in' || t.v === 'is' || t.v === 'instanceof' || t.v === 'eq' || t.v === 'ne') && cmp < 0) cmp = j;
      }
    }
    if (arrow >= 0 && this.lang === 'node') {
      const params: string[] = [];
      for (let k = a; k < arrow; k++) if (this.tk(k).t === 'id' && this.tk(k).v !== 'async') params.push(this.tk(k).v);
      let ba = arrow + 1, bb = b;
      if (this.isOp(ba, '{')) { const m = this.closeOf(ba, b); if (m > 0) { ba++; bb = m; } }
      return { k: 'fn', t: 0, fn: { params, a: ba, b: bb } };
    }
    if (this.isId(a, 'lambda') || this.isId(a, 'function') || this.isId(a, 'fn') || (this.isId(a, 'async') && this.isId(a + 1, 'function'))) {
      const f = this.fnLiteral(a, b);
      if (f) return f.val;
    }
    if (quest >= 0 && this.lang !== 'python') {
      // c ? x : y
      let colon = -1;
      for (let j = quest + 1; j < b; j++) {
        if (this.isOp(j, '(') || this.isOp(j, '[') || this.isOp(j, '{')) { const m = this.closeOf(j, b); if (m > 0) { j = m; continue; } }
        if (this.isOp(j, ':')) { colon = j; break; }
      }
      if (colon > 0) return this.alt([this.ev(quest + 1, colon), this.ev(colon + 1, b)], this.ev(a, quest));
    }
    if (pyIf >= 0) {
      let els = -1;
      for (let j = pyIf + 1; j < b; j++) {
        if (this.isOp(j, '(') || this.isOp(j, '[') || this.isOp(j, '{')) { const m = this.closeOf(j, b); if (m > 0) { j = m; continue; } }
        if (this.isId(j, 'else')) { els = j; break; }
      }
      if (els > 0) return this.alt([this.ev(a, pyIf), this.ev(els + 1, b)], this.ev(pyIf + 1, els));
    }
    if (orAt >= 0) {
      const left = this.ev(a, orAt), right = this.ev(orAt + 1, b);
      if (left.k === 'str' && isFull(left) && left.s !== '') return left;
      return this.alt([left, right]);
    }
    if (andAt >= 0) {
      const left = this.ev(a, andAt), right = this.ev(andAt + 1, b);
      const out = { ...right };
      out.t |= left.t & (T_ENVALL | 2 | T_DECODED | T_REMOTE);
      return out;
    }
    if (cmp >= 0) { const g = this.generic(a, b); return { k: 'unk', t: g.t & ~T_INLINE }; }
    if (plus.length > 0 && !arith.some((x) => x < (plus[0] ?? 0) && this.tk(x).v !== '%')) {
      // split on + / . at the lowest level; pieces may hold * / % which bind tighter
      let s = a;
      let acc: Val | null = null;
      const cuts = plus.concat([b]);
      for (const cut of cuts) {
        const piece = this.ev(s, cut);
        acc = acc === null ? piece : this.add(acc, piece);
        s = cut + 1;
      }
      return acc ?? vUnk();
    }
    if (arith.length > 0) {
      const at = arith[arith.length - 1] ?? a;
      const op = this.tk(at).v;
      const left = this.ev(a, at), right = this.ev(at + 1, b);
      if (left.k === 'num' && right.k === 'num') {
        const x = left.n ?? 0, y = right.n ?? 0;
        switch (op) {
          case '-': return vNum(x - y);
          case '*': return vNum(x * y);
          case '/': return vNum(y === 0 ? 0 : x / y);
          case '//': return vNum(y === 0 ? 0 : Math.floor(x / y));
          case '%': return vNum(y === 0 ? 0 : x % y);
          case '^': return vNum(x ^ y);
          case '|': return vNum(x | y);
          case '&': return vNum(x & y);
          case '<<': return vNum(x << y);
          case '>>': return vNum(x >> y);
          case '**': return vNum(Math.pow(x, y));
          default: break;
        }
      }
      if (op === '/' && left.k === 'str' && (left.path || this.lang === 'python' || this.lang === 'ruby')) {
        const out = cat({ ...left, s: joinPath(asText(left), '') }, vStr(''));
        out.s = joinPath(asText(left), asText(right));
        mergeMeta(out, right);
        out.path = true;
        return out;
      }
      if (op === '%' && left.k === 'str' && this.lang !== 'node') return this.format(left, right.k === 'list' ? right.items ?? [] : [right]);
      if (op === '*' && isFull(left) && right.k === 'num' && (right.n ?? 0) < 64 && (right.n ?? 0) >= 0) return { ...left, s: left.s.repeat(right.n ?? 0) };
      if (op === 'x' ) return vUnk();
      const out = vUnk(undefined, (left.t | right.t) & ~T_INLINE);
      mergeMeta(out, left); mergeMeta(out, right);
      out.t &= ~T_INLINE;
      const lits: string[] = [];
      if (left.k === 'str') lits.push(asText(left));
      if (right.k === 'str') lits.push(asText(right));
      if (lits.length) out.lits = (out.lits ?? []).concat(lits);
      return out;
    }
    // one primary with postfix
    const t0 = this.tk(a);
    if (t0.t === 'op' && t0.v === '-' && this.tk(a + 1).t === 'num' && b === a + 2) return vNum(-parseNum(this.tk(a + 1).v));
    const w = this.walkChain(a, b, false);
    if (w.end >= b) return w.val;
    return this.generic(a, b);
  }

  private alt(options: Val[], cond?: Val): Val {
    const flat: Val[] = [];
    for (const o of options) { if (o.k === 'alt') flat.push(...(o.items ?? [])); else flat.push(o); }
    const out: Val = { k: 'alt', items: flat.slice(0, 16), t: flat.reduce((x, v) => x | v.t, 0) & ~T_INLINE };
    if (cond) out.t |= cond.t & T_ENVALL;
    return out;
  }

  private add(x: Val, y: Val): Val {
    if (x.k === 'num' && y.k === 'num') return vNum((x.n ?? 0) + (y.n ?? 0));
    if (x.k === 'list' && y.k === 'list') return vList((x.items ?? []).concat(y.items ?? []));
    if (x.k === 'list' || y.k === 'list' || x.k === 'dict' || y.k === 'dict') {
      const out = vUnk(undefined, taintOf(x) | taintOf(y));
      return out;
    }
    return cat(x, y);
  }

  format(tpl: Val, items: Val[]): Val {
    const text = tpl.s ?? '';
    let k = 0;
    let out: Val = { k: 'str', s: '', t: tpl.t };
    const re = /%(\([\w]+\))?[-#0 +]*\d*(?:\.\d+)?[sdrifxX]|%%/g;
    let lastAt = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      out = cat(out, vStr(text.slice(lastAt, m.index)));
      if (m[0] === '%%') out = cat(out, vStr('%'));
      else out = cat(out, items[k++] ?? vUnk());
      lastAt = m.index + m[0].length;
    }
    out = cat(out, vStr(text.slice(lastAt)));
    if (tpl.path) out.path = true;
    return out;
  }

  /** Fallback for anything the reader has no grammar for: unknown, but taint and literal pieces survive. */
  generic(a: number, b: number): Val {
    const out = vUnk();
    const lits: string[] = [];
    let j = a;
    let steps = 0;
    while (j < b && steps++ < 400) {
      const t = this.tk(j);
      if (t.t === 'str') {
        const sv = this.strVal(t);
        lits.push(asText(sv));
        out.t |= sv.t & ~T_INLINE;
        if (sv.ek) out.ek = (out.ek ?? []).concat(sv.ek);
        j++; continue;
      }
      if (t.t === 'id' && !this.isOp(j - 1, '.') && !KEYWORDS.has(t.v)) {
        const w = this.walkChain(j, b, false);
        const tv = taintOf(w.val);
        out.t |= tv & ~T_INLINE;
        if (w.val.ek) out.ek = (out.ek ?? []).concat(w.val.ek).slice(0, 16);
        if (w.val.mass) out.mass = true;
        if (w.val.k === 'str') lits.push(asText(w.val));
        if (w.val.lits) lits.push(...w.val.lits.slice(0, 8));
        j = Math.max(w.end, j + 1); continue;
      }
      j++;
    }
    if (lits.length) out.lits = lits.slice(0, 64);
    return out;
  }

  // ---- pure calls -----------------------------------------------------------

  private pathOf(v: Val | undefined): Val | null {
    if (!v) return null;
    if (v.k === 'str') return v;
    return null;
  }

  private joinAll(parts: Val[], resolve: boolean): Val {
    const join2 = (x: Val, y: Val): Val => {
      const d = distribute(x, y, join2);
      if (d) return d;
      const joined: Val = { k: 'str', s: joinPath(asText(x), asText(y)), t: 0 };
      mergeMeta(joined, x); mergeMeta(joined, y);
      return joined;
    };
    let out: Val | null = null;
    for (const p of parts) {
      if (p.k === 'dict' || p.k === 'fn') continue;
      const pv: Val = p.k === 'str' || p.k === 'num' || p.k === 'alt' ? p : { k: 'str', s: HOLE, t: p.t & ~T_INLINE, ek: p.ek, mass: p.mass, lits: p.lits };
      if (out === null) { out = pv.k === 'alt' ? pv : { ...pv, s: asText(pv) }; continue; }
      out = join2(out, pv);
    }
    if (out === null) return resolve ? vStr('.') : vStr('');
    const fix = (v: Val): void => {
      v.t &= ~T_INLINE;
      if (v.k === 'str' && resolve && !isAbsLike(v.s ?? '') && !(v.s ?? '').startsWith(HOLE) && !(v.s ?? '').startsWith('.')) v.s = './' + (v.s ?? '');
    };
    if (out.k === 'alt') { out = { ...out, items: (out.items ?? []).map((x) => ({ ...x })) }; for (const x of out.items ?? []) fix(x); out.t &= ~T_INLINE; }
    else fix(out);
    return out;
  }

  listing(base: Val | undefined, pattern: string): Val {
    const b = base && base.k === 'str' ? base : base ? ({ k: 'str', s: HOLE, t: base.t } as Val) : vStr('.');
    const out: Val = { k: 'str', s: pattern ? joinPath(asText(b), pattern) : asText(b), t: b.t & ~T_INLINE, mass: true };
    if (b.ek) out.ek = b.ek;
    return out;
  }

  private decode(v: Val | undefined, fn: (s: string) => string | null): Val {
    if (v && isFull(v)) {
      const d = fn(v.s);
      if (d !== null) return vStr(d, T_INLINE);
    }
    return vUnk(undefined, T_DECODED | (v ? taintOf(v) & ~T_INLINE : 0));
  }

  private chars(v: Val | undefined): Val | null {
    if (!v || v.k !== 'list') return null;
    let s = '';
    for (const it of v.items ?? []) {
      if (it.k === 'num') s += String.fromCharCode((it.n ?? 0) & 0xffff);
      else if (isFull(it)) s += it.s;
      else return null;
    }
    return vStr(s, T_INLINE);
  }

  /** Apply a one parameter function value to each item of a list. */
  private mapFn(f: Val, list: Val): Val | null {
    if (list.k !== 'list') return null;
    const items = list.items ?? [];
    if (items.length > 4000) return null;
    if (f.k === 'fn' && f.fn) {
      const p = f.fn.params[0];
      if (!p) return null;
      const saved = this.env.get(p);
      const out: Val[] = [];
      for (const it of items) { this.env.set(p, it); out.push(this.ev(f.fn.a, f.fn.b)); if (this.budget < 0) break; }
      if (saved) this.env.set(p, saved); else this.env.delete(p);
      return vList(out);
    }
    const name = f.k === 'unk' ? f.o : isFull(f) ? f.s : undefined;
    if (name === 'chr' || name === 'String.fromCharCode') {
      const out: Val[] = [];
      for (const it of items) out.push(it.k === 'num' ? vStr(String.fromCharCode(it.n ?? 0)) : vUnk());
      return vList(out);
    }
    if (name === 'str' || name === 'String') return list;
    return null;
  }

  foldCall(path: string, self: Val | undefined, args: Args, callee: Val): Val {
    const p = path;
    const dot = p.lastIndexOf('.');
    const l = dot >= 0 ? p.slice(dot + 1) : p;
    const A = args.pos;
    const a0 = A[0], a1 = A[1];
    const L = this.lang;
    const selfStr = self && self.k === 'str' ? self : null;

    // one argument with several candidate texts: fold each candidate
    if (this.altDepth < 2) {
      const at = A.findIndex((x) => x.k === 'alt' && (x.items ?? []).length > 0 && (x.items ?? []).length <= 8 && (x.items ?? []).every((y) => y.k === 'str'));
      if (at >= 0) {
        this.altDepth++;
        const outs: Val[] = [];
        for (const opt of A[at]?.items ?? []) {
          const pos = A.slice(); pos[at] = opt;
          outs.push(this.foldCall(path, self, { pos, kw: args.kw, all: args.all }, callee));
        }
        this.altDepth--;
        if (outs.length > 0 && outs.every((x) => x.k === 'str')) return { k: 'alt', items: outs, t: outs.reduce((t, x) => t | x.t, 0), mass: outs.some((x) => x.mass) };
      }
    }

    // ---- modules
    if ((p === 'require' || p === 'import' || p === '__import__' || p === 'importlib.import_module' || p === 'require.resolve' || p === 'createRequire()' || p === 'module.require' || p === 'process.mainModule.require') && a0) {
      if (isFull(a0) && (L === 'node' || L === 'python')) return this.sym(canonMod(a0.s));
      if (L === 'node' || L === 'python') return vUnk(p + '()', (a0.k === 'str' || (a0.t & T_DECODED) ? T_DECODED : 0) | (taintOf(a0) & ~T_INLINE));
    }
    if (p === 'getattr' && a0) {
      if (a1 && isFull(a1) && a0.k === 'unk' && a0.o) return this.sym(a0.o + '.' + a1.s);
      if (a0.k === 'unk' && a0.o && (DANGEROUS_MODS.test(a0.o) || (a0.t & T_DECODED))) return vUnk('getattr()', T_DECODED);
      return vUnk('getattr()', taintOf(a0) & ~T_INLINE);
    }
    if ((p === 'util.promisify' || p === 'promisify' || l === 'bind') && a0 && a0.k === 'unk' && l !== 'bind') return a0;
    if (l === 'const_get' && a0 && isFull(a0)) return this.sym(a0.s.replace(/::/g, '.'));
    if ((l === 'method' || l === 'public_method') && a0 && isFull(a0) && L === 'ruby') return this.sym(a0.s);

    // ---- home, cwd, temp
    switch (p) {
      case 'os.path.expanduser': case 'File.expand_path': case 'os.path.expandvars': case 'untildify': case 'expanduser':
        if (a0 && a0.k === 'str') {
          let s = (a0.s ?? '').replace(/^\$HOME\b|^\$\{HOME\}/, '~');
          if (p === 'File.expand_path' && a1 && a1.k === 'str' && !isAbsLike(s)) s = joinPath(asText(a1), s);
          return { ...a0, s, t: a0.t & ~T_INLINE };
        }
        return a0 ? vUnk(undefined, a0.t & ~T_INLINE) : vStr('~');
      case 'os.homedir': case 'Path.home': case 'Dir.home': case 'homedir': case 'os.userInfo().homedir': case 'File.HomeDir.my_home': case 'Path.Tiny.home':
        return { k: 'str', s: '~', t: 0, path: true };
      case 'os.getcwd': case 'process.cwd': case 'Path.cwd': case 'Dir.pwd': case 'getcwd': case 'cwd': case 'Deno.cwd': case 'Dir.getwd': case 'Cwd.getcwd': case 'Cwd.cwd': case 'os.getcwdb':
        return { k: 'str', s: '.', t: 0, path: true };
      case 'tempfile.gettempdir': case 'tempfile.mkdtemp': case 'os.tmpdir': case 'Dir.tmpdir': case 'Dir.mktmpdir': case 'sys_get_temp_dir': case 'tempdir':
      case 'tempfile.TemporaryDirectory': case 'File.Temp.tempdir': case 'File.Spec.tmpdir': case 'tmpdir': case 'tempfile.mkstemp': case 'tempfile.NamedTemporaryFile':
      case 'Deno.makeTempDir': case 'Deno.makeTempDirSync': case 'tempnam': case 'tempfile.mktemp': case 'Tempfile.new': case 'Tempfile.create':
        return { k: 'str', s: TEMP_DIR, t: 0, path: true };
      case 'fs.mkdtempSync': case 'fs.mkdtemp':
        return a0 && a0.k === 'str' ? { ...a0, s: asText(a0) + 'x', t: a0.t & ~T_INLINE } : vUnk();
      case 'os.getenv': case 'os.environ.get': case 'getenv': case 'ENV.fetch': case 'Deno.env.get': case 'env': case 'os.environ.pop': case 'os.environ.setdefault': case 'process.env.get':
        if (a0 && isFull(a0)) {
          const v = this.envKey(a0.s);
          if (v.k === 'unk' && a1 && a1.k === 'str') return this.alt([v, a1]);
          return v;
        }
        if (!a0 && p === 'getenv') return vUnk('$_ENV', T_ENVALL);
        return vUnk('env.?', T_ENVKEY);
      case 'Deno.env.toObject': return vUnk('Deno.env', T_ENVALL);
      case 'os.path.join': case 'path.join': case 'File.join': case 'Path': case 'PurePath': case 'PosixPath': case 'WindowsPath': case 'PurePosixPath': case 'Pathname.new': case 'Pathname':
      case 'File.Spec.catfile': case 'File.Spec.catdir': case 'catfile': case 'catdir': case 'path': case 'Path.Tiny.path': case 'os.fspath': case 'os.path.normpath': case 'os.path.abspath': case 'os.path.realpath': case 'path.normalize':
      case 'fs.realpathSync': case 'os.fsdecode': case 'realpath': case 'File.realpath': case 'File.absolute_path': case 'path.resolve': case 'File.Spec.rel2abs': case 'Cwd.abs_path': case 'abs_path': case 'url.fileURLToPath': case 'fileURLToPath': case 'File.path': {
        if (p === 'path' && L !== 'perl') break;
        if (A.length === 0 && !(p === 'Path' || p === 'path.resolve' || p === 'PurePath')) break;
        const flat: Val[] = [];
        for (const x of A) { if (x.k === 'list') flat.push(...(x.items ?? [])); else flat.push(x); }
        const out = this.joinAll(flat, p === 'path.resolve');
        if (p === 'Path' || p === 'PurePath' || p === 'Pathname.new' || p === 'Pathname' || p === 'PosixPath') { out.path = true; for (const x of out.items ?? []) x.path = true; }
        if (A.length === 0) return { k: 'str', s: '.', t: 0, path: true };
        return out;
      }
      case 'os.path.dirname': case 'path.dirname': case 'File.dirname': case 'dirname':
        if (a0 && a0.k === 'str') {
          let s = dirName(asText(a0));
          const levels = a1 && a1.k === 'num' ? a1.n ?? 1 : 1;
          for (let k = 1; k < levels && k < 8; k++) s = dirName(s);
          return { ...a0, s, t: a0.t & ~T_INLINE };
        }
        break;
      case 'os.walk': {
        const base = a0 && a0.k === 'str' ? a0 : vStr(a0 ? HOLE : '.');
        return { k: 'str', s: asText(base), t: base.t & ~T_INLINE, mass: true, o: 'os.walk()' };
      }
      case 'os.listdir': case 'os.scandir': case 'fs.readdirSync': case 'fs.readdir': case 'Dir.children': case 'Dir.entries': case 'Dir.each_child': case 'Dir.foreach': case 'scandir': case 'Deno.readDir': case 'Deno.readDirSync':
      case 'Find.find': case 'fs.opendirSync': case 'fs.opendir': case 'RecursiveDirectoryIterator': case 'DirectoryIterator': case 'FilesystemIterator': case 'File.Find.find': case 'opendir': case 'klaw': case 'walkdir': case 'readdirp':
        return this.listing(A.find((x) => x.k !== 'fn' && x.k !== 'dict') ?? (A.length ? vUnk() : undefined), '*');
      case 'RecursiveIteratorIterator': case 'IteratorIterator': case 'iterator_to_array': case 'sorted': case 'list': case 'reversed': case 'tuple': case 'set': case 'enumerate': case 'iter': case 'Array.from': case 'array_values': case 'array_reverse': case 'array_filter': case 'array_merge': case 'array_diff':
        if (a0 && (a0.k === 'list' || (a0.k === 'str' && a0.mass) || a0.k === 'alt')) {
          if (a0.k === 'list' && (p === 'reversed' || p === 'array_reverse')) return vList((a0.items ?? []).slice().reverse());
          return a0;
        }
        if (isFull(a0) && (p === 'list' || p === 'Array.from')) return vList(a0.s.split('').map((ch) => vStr(ch)));
        if (isFull(a0) && p === 'reversed') return vList(a0.s.split('').reverse().map((ch) => vStr(ch)));
        break;
      case 'glob.glob': case 'glob.iglob': case 'glob.sync': case 'glob': case 'globSync': case 'Dir.glob': case 'Dir': case 'fg.sync': case 'fg': case 'fastGlob.sync': case 'globby': case 'globby.sync': case 'globbySync': case 'fs.globSync': case 'fs.glob': case 'File.Glob.bsd_glob': case 'bsd_glob': case 'tinyglobby.glob': case 'glob.globSync':
        if (a0) {
          const pats = a0.k === 'list' ? a0.items ?? [] : [a0];
          const vals = pats.map((x) => (x.k === 'str' ? ({ k: 'str', s: asText(x), t: x.t & ~T_INLINE, mass: true, ek: x.ek } as Val) : ({ k: 'str', s: HOLE, t: x.t & ~T_INLINE, mass: true } as Val)));
          const cwd = args.kw.get('root_dir') ?? this.opt(args, 'cwd');
          if (cwd && cwd.k === 'str') for (const v of vals) v.s = joinPath(asText(cwd), v.s ?? '');
          return vals.length === 1 && vals[0] ? vals[0] : { k: 'alt', items: vals.slice(0, 16), t: vals.reduce((x, v) => x | v.t, 0), mass: true };
        }
        break;
      default: break;
    }
    if (p === 'Dir.[]' ) return vUnk();

    // ---- methods on path values
    if (selfStr) {
      switch (l) {
        case 'rglob': case 'glob': case 'iterdir': case 'walk': case 'children': case 'each_child': case 'entries': case 'find': case 'each_entry':
          if (selfStr.path || selfStr.mass || L === 'python' || L === 'ruby') {
            const pat = l === 'rglob' ? joinPath('**', a0 && a0.k === 'str' ? asText(a0) : '*') : l === 'glob' && a0 && a0.k === 'str' ? asText(a0) : '*';
            return this.listing(selfStr, pat);
          }
          break;
        case 'joinpath': case 'join': case 'child': case 'resolve': case 'absolute': case 'expanduser': case 'resolve_path': case 'realpath': case 'expand_path': case 'cleanpath': case 'with_name': case 'with_suffix': case 'as_posix': case '__str__': case '__fspath__': case 'to_path': case 'canonpath': case 'stringify': case 'getRealPath': case 'getPathname': case 'getPath':
          if (l === 'join' && !(selfStr.path)) break;
          if (l === 'with_name' || l === 'with_suffix') return { ...selfStr, s: joinPath(dirName(asText(selfStr)), HOLE), t: selfStr.t & ~T_INLINE };
          {
            let s = asText(selfStr);
            if (l === 'expanduser') s = s.replace(/^\$HOME\b/, '~');
            const flat: Val[] = [{ ...selfStr, s }];
            if (l === 'joinpath' || l === 'join' || l === 'child') flat.push(...A);
            const out = this.joinAll(flat, false);
            out.path = selfStr.path; if (selfStr.mass) out.mass = true;
            return out;
          }
        case 'dirname': case 'parent': if (L === 'ruby' || L === 'perl') return { ...selfStr, s: dirName(asText(selfStr)) }; break;
        default: break;
      }
      // text methods
      switch (l) {
        case 'join':
          if (a0 && L === 'python') {
            const list = a0.k === 'list' ? a0 : null;
            if (list) return this.joinList(list, asText(selfStr));
            // the arguments of this command put back together: nothing is hidden in that
            if (a0.o === 'sys.argv') return vUnk(undefined, a0.t & ~T_INLINE);
            return vUnk(undefined, T_DECODED | (taintOf(a0) & ~T_INLINE));
          }
          break;
        case 'format': {
          let k = 0;
          let out: Val = { k: 'str', s: '', t: selfStr.t & ~T_INLINE };
          const text = asText(selfStr);
          const re = /\{(\w*)[^{}]*\}/g;
          let lastAt = 0; let m: RegExpExecArray | null;
          while ((m = re.exec(text)) !== null) {
            out = cat(out, vStr(text.slice(lastAt, m.index)));
            const key = m[1] ?? '';
            const v = key === '' ? A[k++] : /^\d+$/.test(key) ? A[Number(key)] : args.kw.get(key);
            out = cat(out, v ?? vUnk());
            lastAt = m.index + m[0].length;
          }
          return cat(out, vStr(text.slice(lastAt)));
        }
        case 'decode': case 'encode': case 'toString': case 'strip': case 'trim': case 'rstrip': case 'lstrip': case 'chomp': case 'to_s': case 'to_str': case 'trimEnd': case 'trimStart': case 'valueOf': case 'freeze': case 'dup': case 'toLocaleString': case 'force_encoding': case 'b': case 'scrub': case 'normalize': case 'text': case 'getvalue': case 'tobytes': case 'hex':
          if (l === 'hex' && L !== 'ruby') break;
          if ((l === 'decode' || l === 'encode') && a0 && isFull(a0) && /^(rot.?13|hex|base64|zlib|bz2)/i.test(a0.s)) {
            if (/^rot/i.test(a0.s)) return isFull(selfStr) ? vStr(rot13(selfStr.s), T_INLINE) : vUnk(undefined, T_DECODED);
            if (/^hex/i.test(a0.s) && l === 'decode') return this.decode(selfStr, hexdecode);
            if (/^base64/i.test(a0.s) && l === 'decode') return this.decode(selfStr, b64decode);
            return vUnk(undefined, T_DECODED);
          }
          if (l === 'toString' && a0 && isFull(a0) && a0.s !== 'utf8' && a0.s !== 'utf-8' && a0.s !== 'ascii' && a0.s !== 'latin1' && a0.s !== 'binary') return vUnk(undefined, T_DECODED);
          if (l === 'strip' || l === 'trim' || l === 'chomp') return isFull(selfStr) ? { ...selfStr, s: selfStr.s.trim() } : selfStr;
          return selfStr;
        case 'lower': case 'toLowerCase': case 'downcase': return { ...selfStr, s: asText(selfStr).toLowerCase() };
        case 'upper': case 'toUpperCase': case 'upcase': return { ...selfStr, s: asText(selfStr).toUpperCase() };
        case 'reverse': if (isFull(selfStr)) return { ...selfStr, s: reverseText(selfStr.s) }; break;
        case 'replace': case 'replaceAll': case 'gsub': case 'sub': case 'tr':
          if (l === 'tr' && isFull(selfStr) && isFull(a0) && /A-Za-z|a-zA-Z/.test(a0.s) && a1 && isFull(a1) && /[Nn]-[Zz]/.test(a1.s)) return vStr(rot13(selfStr.s), T_INLINE);
          if (isFull(selfStr) && isFull(a0) && a1 && isFull(a1) && l !== 'tr') return { ...selfStr, s: l === 'sub' ? selfStr.s.replace(a0.s, a1.s) : selfStr.s.split(a0.s).join(a1.s) };
          return vUnk(undefined, (selfStr.t & ~T_INLINE) | T_DECODED);
        case 'split':
          if (isFull(selfStr)) {
            const sep = a0 && isFull(a0) ? a0.s : null;
            const parts = sep === null ? (a0 && a0.k !== 'str' && a0.o !== '<regex>' ? null : a0 && a0.o === '<regex>' ? selfStr.s.split('') : selfStr.s.split(/\s+/).filter(Boolean)) : selfStr.s.split(sep);
            if (parts && parts.length < 4000) return vList(parts.map((x) => vStr(x)));
          }
          break;
        case 'chars': case 'each_char': case 'bytes': if (isFull(selfStr) && l !== 'bytes') return vList(selfStr.s.split('').map((x) => vStr(x))); break;
        case 'concat': if (a0) return cat(selfStr, a0); break;
        case 'unpack1': case 'unpack':
          if (a0 && isFull(a0) && /^m/.test(a0.s)) { const d = this.decode(selfStr, b64decode); return l === 'unpack' ? vList([d]) : d; }
          if (a0 && isFull(a0) && /^H/.test(a0.s)) return vUnk(undefined, T_DECODED);
          break;
        case 'slice': case 'substring': case 'substr':
          if (isFull(selfStr) && a0 && a0.k === 'num') return { ...selfStr, s: selfStr.s.slice(a0.n ?? 0, a1 && a1.k === 'num' ? a1.n : undefined) };
          break;
        case 'charAt': if (isFull(selfStr) && a0 && a0.k === 'num') return vStr(selfStr.s.charAt(a0.n ?? 0)); break;
        case 'repeat': if (isFull(selfStr) && a0 && a0.k === 'num' && (a0.n ?? 0) < 64) return { ...selfStr, s: selfStr.s.repeat(Math.max(0, a0.n ?? 0)) }; break;
        case 'read': case 'readlines': case 'read_text': case 'splitlines': return selfStr.path || selfStr.mass ? vUnk(undefined, selfStr.t) : selfStr;
        default: break;
      }
      if (selfStr.mass && A.length === 0 && /^(path|name|resolve|absolute|as_posix|getRealPath|getPathname|to_s|toString|strip|rstrip|fullpath|realpath)$/.test(l)) return selfStr;
    }
    // ---- methods on lists
    if (self && self.k === 'list') {
      const items = self.items ?? [];
      switch (l) {
        case 'join': return this.joinList(self, a0 && a0.k === 'str' ? asText(a0) : L === 'node' && !a0 ? ',' : '');
        case 'reverse': case 'toReversed': return vList(items.slice().reverse());
        case 'concat': if (a0 && a0.k === 'list') return vList(items.concat(a0.items ?? [])); break;
        case 'map': case 'collect': case 'flatMap':
          if (a0) { const r = this.mapFn(a0, self); if (r) return r; }
          if (a0 && isFull(a0) && a0.s === 'chr') { const c = this.chars(self); if (c) return vList((c.s ?? '').split('').map((x) => vStr(x))); }
          return vUnk(undefined, T_DECODED | (self.t & ~T_INLINE));
        case 'pack': {
          if (a0 && isFull(a0)) {
            if (/^[cCU]/.test(a0.s)) { const c = this.chars(self); if (c) return c; }
            if (/^H/.test(a0.s) && items[0]) return this.decode(items[0], hexdecode);
            if (/^m/.test(a0.s) && items[0]) return vUnk(undefined, T_DECODED);
          }
          return vUnk(undefined, T_DECODED);
        }
        case 'filter': case 'select': case 'sort': case 'slice': case 'flat': case 'compact': case 'uniq': case 'to_a': case 'flatten': case 'first': case 'copy':
          if (l === 'first') return items[0] ?? vUnk();
          return self;
        case 'pop': case 'shift': case 'at': return items[l === 'pop' ? items.length - 1 : 0] ?? vUnk();
        default: break;
      }
    }
    // ---- decoders and builders
    switch (p) {
      case 'base64.b64decode': case 'base64.standard_b64decode': case 'base64.urlsafe_b64decode': case 'base64.decodebytes': case 'base64.decodestring': case 'atob': case 'base64_decode':
      case 'Base64.decode64': case 'Base64.strict_decode64': case 'Base64.urlsafe_decode64': case 'decode_base64': case 'MIME.Base64.decode_base64': case 'MIME.Base64.decode': case 'binascii.a2b_base64': case 'b64decode': case 'globalThis.atob': case 'window.atob': case 'self.atob':
        return this.decode(a0, b64decode);
      case 'base64.b32decode': return this.decode(a0, b32decode);
      case 'bytes.fromhex': case 'bytearray.fromhex': case 'binascii.unhexlify': case 'binascii.a2b_hex': case 'hex2bin': case 'unhexlify':
        return this.decode(a0, hexdecode);
      case 'str_rot13': return isFull(a0) ? vStr(rot13(a0.s), T_INLINE) : vUnk(undefined, T_DECODED);
      case 'strrev': return isFull(a0) ? vStr(reverseText(a0.s), T_INLINE) : vUnk(undefined, T_DECODED);
      case 'codecs.decode': case 'codecs.encode':
        if (a1 && isFull(a1)) {
          if (/^rot/i.test(a1.s)) return isFull(a0) ? vStr(rot13(a0.s), T_INLINE) : vUnk(undefined, T_DECODED);
          if (/^hex/i.test(a1.s)) return this.decode(a0, hexdecode);
          if (/^base64/i.test(a1.s)) return this.decode(a0, b64decode);
          if (/^(utf|ascii|latin)/i.test(a1.s) && a0) return a0;
        }
        return vUnk(undefined, T_DECODED);
      case 'Buffer.from': case 'Buffer': case 'new Buffer':
        if (a0 && a0.k === 'list') { const c = this.chars(a0); return c ?? vUnk(undefined, T_DECODED); }
        if (a1 && isFull(a1)) {
          if (a1.s === 'base64' || a1.s === 'base64url') return this.decode(a0, b64decode);
          if (a1.s === 'hex') return this.decode(a0, hexdecode);
        }
        return a0 ?? vUnk();
      case 'String.fromCharCode': case 'String.fromCodePoint': {
        const flat: Val[] = [];
        for (const x of A) { if (x.k === 'list') flat.push(...(x.items ?? [])); else flat.push(x); }
        const c = this.chars(vList(flat));
        return c ?? vUnk(undefined, T_DECODED);
      }
      case 'chr': case 'unichr':
        if (a0 && a0.k === 'num') return vStr(String.fromCharCode(a0.n ?? 0), T_INLINE);
        if (!a0 && L === 'perl') { const d = this.lookup('$_'); if (d && d.k === 'num') return vStr(String.fromCharCode(d.n ?? 0), T_INLINE); }
        return vUnk(undefined, T_DECODED);
      case 'ord': if (isFull(a0) && a0.s.length > 0) return vNum(a0.s.charCodeAt(0)); break;
      case 'int': case 'parseInt': case 'Number': case 'intval': case 'hexdec': case 'oct':
        if (a0 && a0.k === 'num') return a0;
        if (isFull(a0)) { const base = p === 'hexdec' ? 16 : a1 && a1.k === 'num' ? a1.n ?? 10 : 10; const n = parseInt(a0.s, base); if (!Number.isNaN(n)) return vNum(n); }
        break;
      case 'bytes': case 'bytearray':
        if (a0 && a0.k === 'list') { const c = this.chars(a0); return c ?? vUnk(undefined, T_DECODED); }
        if (a0 && a0.k === 'str') return a0;
        break;
      case 'str': case 'String': case 'repr': case 'strval': case 'unicode': case 'os.fsencode': case 'text': case 'sqlalchemy.text': case 'sql.text': case 'trim': case 'rtrim': case 'ltrim': case 'chop': case 'chomp': case 'lc': case 'uc': case 'strtolower': case 'strtoupper': case 'escapeshellcmd': case 'memoryview': case 'sql.raw': case 'Prisma.raw': case 'Prisma.sql': case 'knex.raw': case 'gql': case 'dedent': case 'textwrap.dedent': case 'inspect.cleandoc': case 'compile':
        if (a0 && (a0.k === 'str' || a0.k === 'num')) return a0.k === 'num' ? vStr(String(a0.n)) : a0;
        break;
      case 'decodeURIComponent': case 'unescape': case 'urllib.parse.unquote': case 'urldecode': case 'rawurldecode': case 'URI.decode_www_form_component': case 'CGI.unescape':
        if (isFull(a0)) { try { return vStr(decodeURIComponent(a0.s), T_INLINE); } catch { return vUnk(undefined, T_DECODED); } }
        return vUnk(undefined, T_DECODED);
      case 'zlib.decompress': case 'gzip.decompress': case 'bz2.decompress': case 'lzma.decompress': case 'marshal.loads': case 'zlib.inflateSync': case 'zlib.gunzipSync': case 'zlib.unzipSync': case 'gzinflate': case 'gzuncompress': case 'gzdecode': case 'Zlib.Inflate.inflate': case 'Zlib.inflate': case 'Marshal.load': case 'zlib.brotliDecompressSync': case 'unserialize': case 'convert_uudecode':
        return vUnk(p + '()', T_DECODED | (a0 && (a0.k === 'str' || a0.t & T_INLINE || a0.t & T_DECODED) ? T_INLINE : 0));
      case 'implode': case 'join':
        if (L === 'php' || L === 'perl') {
          const sep = a0 && a0.k === 'str' ? asText(a0) : '';
          const rest = A.slice(a0 && a0.k === 'str' ? 1 : 0);
          const flat: Val[] = [];
          for (const x of rest) { if (x.k === 'list') flat.push(...(x.items ?? [])); else flat.push(x); }
          if (flat.length === 0) break;
          return this.joinList(vList(flat), sep);
        }
        break;
      case 'reverse': case 'scalar':
        if (L === 'perl' && a0) { if (a0.k === 'list') return vList((a0.items ?? []).slice().reverse()); if (isFull(a0) && p === 'reverse') return vStr(reverseText(a0.s), T_INLINE); return a0; }
        break;
      case 'split':
        if (L === 'perl' && a1 && isFull(a1)) return vList((a0 && isFull(a0) && a0.s !== '' ? a1.s.split(a0.s) : a1.s.split('')).map((x) => vStr(x)));
        break;
      case 'explode': case 'str_split':
        if (p === 'explode' && isFull(a0) && a1 && isFull(a1)) return vList(a1.s.split(a0.s).map((x) => vStr(x)));
        if (p === 'str_split' && isFull(a0)) return vList(a0.s.split('').map((x) => vStr(x)));
        break;
      case 'map': case 'array_map':
        if (a0 && a1) { const r = this.mapFn(a0, a1.k === 'list' ? a1 : isFull(a1) ? vList(a1.s.split('').map((x) => vStr(x))) : a1); if (r) return r; if (a0.o === 'chr' || (isFull(a0) && a0.s === 'chr')) return vUnk(undefined, T_DECODED); }
        break;
      case 'pack':
        if (a0 && isFull(a0)) {
          if (/^H/.test(a0.s)) return this.decode(a1, hexdecode);
          if (/^[cCU]/.test(a0.s)) { const c = this.chars(vList(A.slice(1).flatMap((x) => (x.k === 'list' ? x.items ?? [] : [x])))); if (c) return c; }
        }
        return vUnk(undefined, T_DECODED);
      case 'sprintf': case 'format': case 'util.format':
        if (a0 && a0.k === 'str') return this.format(a0, A.slice(1));
        break;
      case 'shlex.split': case 'Shellwords.split': case 'shellwords':
        if (isFull(a0)) return vList(shSplit(a0.s).map((x) => vStr(x)));
        break;
      case 'shlex.join': case 'subprocess.list2cmdline': case 'Shellwords.join':
        if (a0 && a0.k === 'list') return this.joinList(vList((a0.items ?? []).map((x) => (isFull(x) ? vStr(shQuote(x.s)) : x))), ' ');
        break;
      case 'shlex.quote': case 'escapeshellarg': case 'Shellwords.escape': case 'pipes.quote':
        if (a0 && a0.k === 'str') return { ...a0, s: isFull(a0) ? shQuote(a0.s) : asText(a0) };
        break;
      case 'dict': case 'Object.assign': case 'array_merge_recursive': case 'structuredClone': case 'copy.copy': case 'copy.deepcopy': {
        const keys = new Map<string, Val>();
        let t = 0;
        for (const x of A) { t |= taintOf(x) & ~T_INLINE; if (x.k === 'dict') for (const [k2, v2] of x.keys ?? []) keys.set(k2, v2); }
        for (const [k2, v2] of args.kw) keys.set(k2, v2);
        const out: Val = { k: 'dict', keys, t };
        return out;
      }
      default: break;
    }
    if (l === 'fromCharCode' && A.every((x) => x.k === 'num')) return vStr(A.map((x) => String.fromCharCode(x.n ?? 0)).join(''), T_INLINE);
    if ((l === 'b64decode' || l === 'decode64' || l === 'decodeBase64') && a0) return this.decode(a0, b64decode);
    // a function built from literal text: the text was read where it was built
    if (L === 'node' && /^(Function|globalThis\.Function|global\.Function|vm\.(Script|compileFunction|createScript))$/.test(p) && isFull(p.endsWith('Function') && !p.startsWith('vm.') ? A[A.length - 1] : a0)) return vUnk('<made>');
    if (L === 'python' && (p === 'compile' || p === 'builtins.compile') && a0) return a0;
    if (p === '<fn>' && callee.fn && callee.fn.b - callee.fn.a < 200) {
      // immediately invoked function: its body is scanned by the main loop; the value is unknown
      return vUnk('<fn>()');
    }

    // ---- default: unknown, origin and taint carried along
    let t = (callee.t | (self ? self.t : 0)) & ~T_INLINE;
    for (const x of args.all) t |= taintOf(x.v) & ~T_INLINE;
    t |= readTaint(this, p, self, args);
    const out = vUnk(p + '()', t);
    const eks: string[] = [];
    for (const x of args.all) if (x.v.ek) eks.push(...x.v.ek);
    if (self && self.ek) eks.push(...self.ek);
    if (eks.length) out.ek = eks.slice(0, 16);
    if (self && self.mass && A.length === 0) out.mass = true;
    return out;
  }

  private joinList(list: Val, sep: string): Val {
    const items = list.items ?? [];
    if (items.length === 0) return vStr('', T_INLINE);
    let out: Val = { k: 'str', s: '', t: 0 };
    items.forEach((it, k) => {
      if (k > 0 && sep) out = cat(out, vStr(sep));
      out = cat(out, it.k === 'list' ? vUnk(undefined, it.t) : it);
    });
    if (isFull(out)) out.t = (out.t & ~T_FILE) | T_INLINE;
    return out;
  }

  opt(args: Args, name: string): Val | undefined {
    const k = args.kw.get(name);
    if (k) return k;
    for (const v of args.pos) if (v.k === 'dict' && v.keys?.has(name)) return v.keys.get(name);
    return undefined;
  }

  private altDepth = 0;
  /** Loop variables the source filters by file suffix: name -> suffix. Learned in pass 1, used in pass 2. */
  narrow = new Map<string, string>();
  private factCache = new Map<string, boolean>();
  /** A yes or no question about the whole source text, asked once. */
  fact(name: string, re: RegExp): boolean {
    let v = this.factCache.get(name);
    if (v === undefined) { v = re.test(this.src); this.factCache.set(name, v); }
    return v;
  }
  bareShell = false;

  private dbCache: boolean | null = null;
  /**
   * Is there a database client in this source? Looks at names and at strings
   * without spaces (module names, URLs, file names), never inside SQL text.
   */
  hasDb(): boolean {
    if (this.dbCache === null) {
      this.dbCache = false;
      const skip = this.lang === 'python' ? this.pyPathNames() : null;
      for (let i = 0; i < this.toks.length; i++) {
        const t = this.tk(i);
        if (t.t === 'id' ? !skip?.has(i) && DB_NAME.test(t.v) : t.t === 'str' && t.v.length < 300 && !/\s/.test(t.v) && pathNamesDb(t.v)) { this.dbCache = true; break; }
      }
    }
    return this.dbCache;
  }

  /** `from app.session.cost import f`: the parts of the module path that say nothing about f. */
  private pyPathNames(): Set<number> {
    const out = new Set<number>();
    for (let i = 0; i < this.toks.length; i++) {
      if (!this.isId(i, 'from') && !this.isId(i, 'import')) continue;
      const parts: number[] = [];
      let j = i + 1;
      while (this.isOp(j, '.')) j++;
      const relative = j > i + 1;
      while (this.tk(j).t === 'id') { parts.push(j); if (!this.isOp(j + 1, '.')) break; j += 2; }
      const first = parts[0], last = parts[parts.length - 1];
      if (first === undefined || last === undefined || (!relative && parts.length === 1)) continue;
      for (const k of parts) if ((k !== first || relative) && (k !== last || COMMON_NAME.test(this.tk(k).v))) out.add(k);
    }
    return out;
  }

  /** What a function of this source returns, when its return expression folds. */
  private returnOf(name: string): Val | null {
    for (let i = 0; i + 1 < this.toks.length; i++) {
      if (!((this.isId(i, 'def') || this.isId(i, 'function')) && this.isId(i + 1, name))) continue;
      for (let j = i + 2; j < this.toks.length && j < i + 400; j++) {
        if (this.isId(j, 'def') || this.isId(j, 'function')) return null;
        if (this.isId(j, 'return')) return this.ev(j + 1, this.exprEnd(j + 1, this.toks.length, true));
      }
    }
    return null;
  }

  /** The environment of the embedded databases this source opens, or null when a path is not known. */
  private openedEnv(): TargetEnv | null {
    const rank: TargetEnv[] = ['throwaway', 'local_dev', 'unknown', 'remote', 'production'];
    let worst = -1;
    for (const v0 of this.dbOpens) {
      const made = v0.k === 'unk' && v0.o ? /^([A-Za-z_]\w*)\(\)$/.exec(v0.o) : null;
      const v = (made && made[1] ? this.returnOf(made[1]) : null) ?? v0;
      for (const x of v.k === 'alt' ? v.items ?? [] : [v]) {
        const s = x.k === 'str' ? x.s ?? '' : '';
        if (!s || s.startsWith(HOLE)) return null;
        worst = Math.max(worst, rank.indexOf(classifyDbFile(s.split(HOLE).join('x'))));
      }
    }
    return worst < 0 ? null : rank[worst] ?? null;
  }

  /** Which database environment the source talks to: the files it opens, then its string literals. */
  sqlEnv(): TargetEnv {
    const env = this.literalEnv();
    if (env === 'production' || env === 'remote') return env;
    // openings are found while the source is read, so this answer is not kept
    return this.openedEnv() ?? env;
  }

  /** Guess from the string literals alone. */
  private literalEnv(): TargetEnv {
    if (this.sqlEnvCache) return this.sqlEnvCache;
    let env: TargetEnv = 'unknown';
    let seen = 0;
    for (const t of this.toks) {
      if (t.t !== 'str' || seen++ > 3000) continue;
      const s = t.v;
      if (s === ':memory:' || /^(sqlite:\/\/\/?)?:memory:$/.test(s) || /^file::memory:/.test(s) || s === 'sqlite://') { env = 'throwaway'; break; }
      if (/^(sqlite:\/\/\/)?\/?(tmp|var\/tmp)\/[\w./-]+$/.test(s) || /^\/tmp\/.+\.(db|sqlite3?)$/.test(s)) { env = 'throwaway'; break; }
      const m = /^(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|mariadb|mssql|sqlite)(?:\+\w+)?:\/\/([^/?#]*)(?:\/([^?#]*))?/.exec(s);
      if (m) {
        const host = (m[1] ?? '').replace(/^.*@/, '').replace(/:\d+$/, '');
        const db = m[2] ?? '';
        if (/(^test_|_test$|^test$|_tests?$)/i.test(db)) { env = 'throwaway'; break; }
        if (/prod/i.test(host) || /prod/i.test(db)) { env = 'production'; break; }
        if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal)$/.test(host)) env = 'local_dev';
        else if (host && !host.includes(HOLE)) env = 'remote';
        continue;
      }
      if (/^(test_\w+|\w+_test)(\.(db|sqlite3?))?$/.test(s) || /^test\.(db|sqlite3?)$/.test(s)) env = env === 'unknown' ? 'throwaway' : env;
    }
    this.sqlEnvCache = env;
    return env;
  }
}

export function parseNum(text: string): number {
  const s = text.replace(/_/g, '').replace(/n$/, '');
  if (/^0[xX]/.test(s)) return parseInt(s.slice(2), 16);
  if (/^0[oO]/.test(s)) return parseInt(s.slice(2), 8);
  if (/^0[bB]/.test(s)) return parseInt(s.slice(2), 2);
  if (/^0\d+$/.test(s)) return parseInt(s, 8);
  const n = Number(s);
  return Number.isNaN(n) ? 0 : n;
}
