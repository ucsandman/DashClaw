// Shell command analyzer.
//
// Splits a command into segments in execution order and says, for each, what
// program runs, with which verb, against what, and whether it is a read. It
// reports what the TEXT names and never guesses a target. Two consumers: the
// `repo_boundary` evaluator (repo-boundary.ts) and the repository pack
// generator (app/lib/repo-pack/), so the understanding that writes a rule is
// the understanding that enforces it.
//
// Pure, synchronous, never throws. What each tool's verbs do lives in
// command-analysis.tables.ts; this file reads the text.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import type { CommandAnalysis, CommandEffect, CommandScope, CommandSegment } from './command-analysis.types';
import { EFFECT_STRENGTH } from './command-analysis.types';
import {
  ALIASES, BOOLEAN_FLAGS, COPY_TOOLS, DB_CLIENTS, DB_TOOLS, FRAMEWORK_TASKS, GENERIC_VERBS, HTTP_CLIENTS, INERT_FLAGS,
  INTERPRETERS, LOCAL_FRAMEWORK_TASKS, LOCAL_PYTHON_MODULES, NOT_VERBS, NOUNISH, PKG_CHANGE, PKG_MANAGERS, PKG_READ,
  PKG_REMOTE, POWERSHELLS, PYTHON_MODULES, REDIS_DESTROY, REDIS_READ, SHELLS, TASK_RUNNERS, TOOLS,
} from './command-analysis.tables';
import type { ToolSpec } from './command-analysis.tables';

const MAX_LENGTH = 16_000;
const MAX_SEGMENTS = 240;
const MAX_DEPTH = 6;

const lc = (s: string) => s.toLowerCase();

// ── hosts ───────────────────────────────────────────────────────────────────

const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|::1|\[::1\]|host\.docker\.internal|[a-z0-9.-]{1,200}\.localhost|[a-z0-9.-]{1,200}\.local)$/;

export function isLocalHost(host: string): boolean {
  return LOCAL_HOST.test(lc(host)) || host.startsWith('/');
}

// Schemes whose "host" part is a bucket, a registry name or a file, not a machine.
const NOT_A_HOST_SCHEME = new Set(['s3', 'gs', 'file', 'npm', 'docker', 'oci', 'arn', 'az', 'r2', 'data', 'secret', 'op', 'jdbc', 'sqlite', 'gcr', 'abfss', 'wasbs', 'hdfs']);
const URL_IN_TEXT = /([a-z][a-z0-9+.-]{0,20}):\/\/([^\s/'"`<>\\|;()?#,]{1,300})/gi;

function urlHosts(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_IN_TEXT)) {
    if (NOT_A_HOST_SCHEME.has(lc(m[1]!))) continue;
    let host = m[2]!;
    const at = host.lastIndexOf('@');
    if (at >= 0) host = host.slice(at + 1);
    if (host.startsWith('[')) host = host.slice(0, host.indexOf(']') + 1);
    else host = host.replace(/:.*$/, '');
    if (host && !host.includes('$')) out.push(lc(host));
  }
  return out;
}

// ── SQL and inline code ─────────────────────────────────────────────────────

const SQL_DESTROY = new Set(['drop', 'truncate', 'delete']);
const SQL_CHANGE = new Set(['insert', 'update', 'create', 'alter', 'grant', 'revoke', 'merge', 'replace', 'upsert', 'refresh', 'reindex', 'vacuum', 'cluster', 'comment', 'call', 'do', 'exec', 'execute', 'lock', 'notify', 'load', 'rename', 'optimize', 'repair', 'kill', 'import', 'attach', 'detach', 'reassign', 'security']);
const SQL_WRITES_INSIDE = /\b(?:insert\s+into|update\s+[\w."`[\]]+\s+set|delete\s+from|drop\s+(?:table|database|schema|index|view)|truncate|pg_terminate_backend|pg_cancel_backend|setval|nextval|select\s[^;]*\sinto\s+(?!@))/i;

/** What inline SQL does: the strongest of its statements. */
export function gradeSql(sql: string): 'read' | 'change' | 'destroy' {
  const text = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
  let worst: 'read' | 'change' | 'destroy' = 'read';
  const raise = (g: 'change' | 'destroy') => { if (g === 'destroy' || worst === 'read') worst = g; };
  for (const part of text.split(';')) {
    const stmt = part.trim();
    if (!stmt) continue;
    if (stmt.startsWith('\\')) {
      if (/^\\copy\b/i.test(stmt) && /\bfrom\b/i.test(stmt)) raise('change');
      else if (/^\\(?:i|ir|include)\b/i.test(stmt)) raise('change');
      continue;
    }
    const first = lc(/^[({\s]*([A-Za-z]+)/.exec(stmt)?.[1] ?? '');
    if (SQL_DESTROY.has(first)) raise('destroy');
    else if (first === 'alter' && /\bdrop\b/i.test(stmt)) raise('destroy');
    else if (first === 'create' && /\bor\s+replace\s+table\b/i.test(stmt)) raise('destroy');
    else if (first === 'copy') { if (/\bfrom\b/i.test(stmt.replace(/\([^)]*\)/g, ''))) raise('change'); }
    else if (SQL_CHANGE.has(first)) raise('change');
    else if ((first === 'with' || first === 'select' || first === 'explain') && SQL_WRITES_INSIDE.test(stmt)) {
      if (first === 'explain' && !/\banaly[sz]e\b/i.test(stmt)) continue;
      raise(/\b(?:delete\s+from|truncate|drop\s)/i.test(stmt) ? 'destroy' : 'change');
    }
  }
  return worst;
}

const CODE_DESTROY = /\b(?:delete_all|destroy_all|delete_many|deleteMany|drop_table|drop_all|dropDatabase|drop_collection|truncate|rmtree|rmSync|rmdirSync|unlinkSync|rimraf|flushall|flushdb|remove_all|purge)\b|\bos\.(?:remove|unlink|rmdir)\b|\bfs\.(?:rm|unlink|rmdir)\b|\bFileUtils\.rm|\bFile\.delete\b|\.(?:destroy|delete)!?(?=[\s;)'"(]|$)/;
const CODE_CHANGE = /\b(?:update_all|update_columns?|insert_all|upsert(?:_all)?|bulk_create|bulk_update|createMany|updateMany|perform_later|perform_now|perform_async|perform_in|deliver_now|deliver_later|apply_async|writeFile(?:Sync)?|appendFile(?:Sync)?|put_object|send_message|get_or_create|update_or_create|find_or_create_by)\b|\.(?:update|save|create|insert|touch|increment|decrement|toggle|enqueue|publish|write|write_text|write_bytes|commit|post|put|patch|invoke|send|send_later|delay)!?(?=\s*\(|[\s;)'"]|$)|\bopen\([^)]{0,200}['"][wax]b?\+?['"]/;
const CODE_SQL = /["'`]{1,3}\s*((?:insert|update|delete|drop|truncate|alter|create|grant|merge|select|with)\b[^"`]{0,2000})/gi;
const CODE_REMOTE = /\b(?:boto3|google\.cloud|aws-sdk|@aws-sdk|stripe|twilio|sendgrid|requests\.|httpx\.|urllib|fetch\(|axios|Net::HTTP|HTTParty|Faraday)\b/;
const CODE_DB = /\b(?:psycopg2?|pymysql|mysql\.connector|sqlalchemy|create_engine|MongoClient|PrismaClient|asyncpg|django|ActiveRecord|redis|knex|sequelize|createPool|new\s+(?:Pool|Client)\b|DATABASE_URL|createClient)\b/;

/** What inline code does, judged by the calls it makes. */
export function gradeCode(code: string): 'read' | 'change' | 'destroy' {
  let sqlGrade: 'read' | 'change' | 'destroy' | null = null;
  for (const m of code.matchAll(CODE_SQL)) {
    const g = gradeSql(m[1]!);
    if (sqlGrade == null || EFFECT_STRENGTH[g] > EFFECT_STRENGTH[sqlGrade]) sqlGrade = g;
  }
  if (sqlGrade === 'destroy' || CODE_DESTROY.test(code)) return 'destroy';
  if (sqlGrade === 'change' || CODE_CHANGE.test(code)) return 'change';
  return 'read';
}

function codeScope(code: string, hosts: string[]): CommandScope {
  if (hosts.some((h) => !isLocalHost(h))) return 'remote';
  if (hosts.length > 0) return 'local';
  if (CODE_REMOTE.test(code)) return 'remote';
  return CODE_DB.test(code) ? 'env' : 'local';
}

// ── lexer ───────────────────────────────────────────────────────────────────

interface Tok { text: string; quoted: boolean; subs: string[] }
interface Lexed {
  raw: string;
  toks: Tok[];
  redirects: Array<{ op: string; target: string }>;
  inputs: string[];
  heredoc: string | null;
  /** Operator after the segment: '|', '&&', '||', ';', '&', '\n' or ''. */
  op: string;
  /** Subshell depth changes applied before / after the segment. */
  opens: number;
  closes: number;
}

const WS = /[ \t\r]/;

/** Index just past the `)` matching the `(` at `start`, quotes respected. */
function matchParen(s: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '\\') { i += 2; continue; }
    if (c === "'") { const e = s.indexOf("'", i + 1); i = e < 0 ? s.length : e + 1; continue; }
    if (c === '"') {
      i += 1;
      while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
      i += 1;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return i + 1; }
    i += 1;
  }
  return s.length;
}

function lex(s: string): Lexed[] {
  const out: Lexed[] = [];
  const blank = (at: number): Lexed & { start: number } => ({ raw: '', toks: [], redirects: [], inputs: [], heredoc: null, op: '', opens: 0, closes: 0, start: at });
  let seg = blank(0);
  let text = '';
  let inTok = false;
  let quoted = false;
  let subs: string[] = [];
  let parens = 0;
  let redirect: string | null = null;
  const pending: Array<{ tag: string; strip: boolean; seg: Lexed }> = [];

  const endTok = () => {
    if (!inTok) return;
    if (redirect != null) {
      if (redirect === '<') seg.inputs.push(text);
      else if (redirect === '<<<') seg.heredoc = `${seg.heredoc ?? ''}${text}\n`;
      else if (redirect.startsWith('<<')) pending.push({ tag: text, strip: redirect === '<<-', seg });
      else if (!/^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$|^\$null$|^NUL$/i.test(text)) seg.redirects.push({ op: redirect, target: text });
      if (subs.length > 0) seg.toks.push({ text: '', quoted: true, subs });
      redirect = null;
    } else {
      seg.toks.push({ text, quoted, subs });
    }
    text = '';
    inTok = false;
    quoted = false;
    subs = [];
  };
  const endSeg = (op: string, at: number) => {
    endTok();
    redirect = null;
    seg.raw = s.slice(seg.start, at).trim();
    seg.op = op;
    if (seg.toks.length > 0 || seg.redirects.length > 0 || seg.opens > 0 || seg.closes > 0) out.push(seg);
    seg = blank(at + op.length);
    parens = 0;
  };

  let i = 0;
  while (i < s.length && out.length < MAX_SEGMENTS) {
    const c = s[i]!;
    const n = s[i + 1];
    if (c === '\\') {
      if (n === '\n') { i += 2; continue; }
      if (n === '\r' && s[i + 2] === '\n') { i += 3; continue; }
      inTok = true;
      // A Windows path (`.\scripts\ship.ps1`) keeps its separators; anything else is an escape.
      if (n !== undefined && (/[A-Za-z0-9_]/.test(n) || (n === '.' && /[A-Za-z0-9_]$/.test(text)))) { text += '\\'; i += 1; } else { text += n ?? ''; quoted = true; i += 2; }
      continue;
    }
    if (c === "'" || (c === '$' && n === "'")) {
      const from = c === '$' ? i + 2 : i + 1;
      const e = s.indexOf("'", from);
      inTok = true;
      quoted = true;
      text += s.slice(from, e < 0 ? s.length : e);
      i = e < 0 ? s.length : e + 1;
      continue;
    }
    if (c === '"') {
      inTok = true;
      quoted = true;
      i += 1;
      while (i < s.length && s[i] !== '"') {
        const q = s[i]!;
        if (q === '\\') {
          const e = s[i + 1];
          if (e === '\n') i += 2;
          else if (e === '"' || e === '\\' || e === '$' || e === '`') { text += e; i += 2; } else { text += q; i += 1; }
        } else if (q === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
          const e = matchParen(s, i + 1);
          subs.push(s.slice(i + 2, e - 1));
          text += s.slice(i, e);
          i = e;
        } else if (q === '`') {
          const e = s.indexOf('`', i + 1);
          const stop = e < 0 ? s.length : e;
          subs.push(s.slice(i + 1, stop));
          text += s.slice(i, stop + 1);
          i = stop + 1;
        } else { text += q; i += 1; }
      }
      i += 1;
      continue;
    }
    if (c === '$' && n === '(') {
      const e = matchParen(s, i + 1);
      inTok = true;
      if (s[i + 2] !== '(') subs.push(s.slice(i + 2, e - 1));
      text += s.slice(i, e);
      i = e;
      continue;
    }
    if (c === '`') {
      const e = s.indexOf('`', i + 1);
      // PowerShell line continuation: a backtick at the end of a line.
      if (n === '\n' || (n === '\r' && s[i + 2] === '\n')) { i += n === '\n' ? 2 : 3; continue; }
      const stop = e < 0 ? s.length : e;
      inTok = true;
      subs.push(s.slice(i + 1, stop));
      text += s.slice(i, stop + 1);
      i = stop + 1;
      continue;
    }
    if (WS.test(c)) { endTok(); i += 1; continue; }
    if (c === '#' && !inTok) {
      const e = s.indexOf('\n', i);
      i = e < 0 ? s.length : e;
      continue;
    }
    if (c === '\n') {
      endSeg('\n', i);
      i += 1;
      for (const doc of pending.splice(0)) {
        const body: string[] = [];
        while (i < s.length) {
          const e = s.indexOf('\n', i);
          const line = s.slice(i, e < 0 ? s.length : e);
          i = e < 0 ? s.length : e + 1;
          if ((doc.strip ? line.trim() : line.replace(/\r$/, '')) === doc.tag) break;
          body.push(line);
        }
        doc.seg.heredoc = `${doc.seg.heredoc ?? ''}${body.join('\n')}\n`;
      }
      seg.op = '';
      (seg as Lexed & { start: number }).start = i;
      continue;
    }
    if (c === '<' || c === '>') {
      if (n === '(') {
        const e = matchParen(s, i + 1);
        inTok = true;
        subs.push(s.slice(i + 2, e - 1));
        text += s.slice(i, e);
        i = e;
        continue;
      }
      // `2>` and `1>>`: the digit is a file descriptor, not an argument.
      if (inTok && !quoted && /^\d$/.test(text)) { text = ''; inTok = false; } else endTok();
      let op = c;
      i += 1;
      if (c === '>') {
        if (s[i] === '>') { op = '>>'; i += 1; } else if (s[i] === '|') i += 1;
        if (s[i] === '&') {
          i += 1;
          const m = /^(?:\d+|-)/.exec(s.slice(i, i + 4));
          if (m) { i += m[0].length; continue; }
        }
      } else if (s[i] === '<') {
        op = '<<';
        i += 1;
        if (s[i] === '<') { op = '<<<'; i += 1; } else if (s[i] === '-') { op = '<<-'; i += 1; }
      } else if (s[i] === '&') { i += 2; continue; }
      redirect = op;
      continue;
    }
    if (c === '&') {
      if (n === '&') { endSeg('&&', i); i += 2; continue; }
      if (n === '>') { endTok(); i += 1; continue; }
      if (inTok && !quoted && /^https?:/i.test(text)) { text += c; i += 1; continue; }
      endSeg('&', i);
      i += 1;
      continue;
    }
    if (c === '|') {
      if (n === '|') { endSeg('||', i); i += 2; continue; }
      endSeg('|', i);
      i += n === '&' ? 2 : 1;
      continue;
    }
    if (c === ';') { endSeg(';', i); i += 1; while (s[i] === ';') i += 1; continue; }
    if (c === '(') {
      if (inTok) {
        if (n === ')') { text = ''; inTok = false; seg.toks.length = 0; i += 2; continue; } // `name()` definition
        parens += 1;
        text += c;
        i += 1;
        continue;
      }
      if (seg.toks.length === 0) { seg.opens += 1; i += 1; continue; }
      const e = matchParen(s, i);
      seg.toks.push({ text: s.slice(i, e), quoted: false, subs: [s.slice(i + 1, e - 1)] });
      i = e;
      continue;
    }
    if (c === ')') {
      if (parens > 0) { parens -= 1; text += c; inTok = true; i += 1; continue; }
      if (inTok && seg.toks.length === 0 && !quoted) { text = ''; inTok = false; i += 1; continue; } // `prod)` case arm
      endTok();
      seg.closes += 1;
      i += 1;
      continue;
    }
    inTok = true;
    text += c;
    i += 1;
  }
  endSeg('', s.length);
  return out;
}

// ── reading one segment ─────────────────────────────────────────────────────

const SYNTAX = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}', 'time', 'coproc', 'fi', 'done', 'esac', 'in']);
const SYNTAX_HEADS = new Set(['for', 'case', 'select', 'function', 'foreach']);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=([\s\S]*)$/;

interface VerbTable { map: Map<string, CommandEffect>; local: Set<string>; remote: Set<string>; env: Set<string>; value: Set<string>; twins: Map<string, string>; dry: Set<string>; depth: number }
const VERBS = new Map<string, VerbTable>();

function verbTable(program: string, spec: ToolSpec): VerbTable {
  const hit = VERBS.get(program);
  if (hit) return hit;
  const map = new Map<string, CommandEffect>();
  let depth = 1;
  const add = (effect: CommandEffect, list: string | undefined) => {
    for (const path of (list ?? '').split(',')) {
      const p = path.trim();
      if (!p) continue;
      map.set(lc(p), effect);
      depth = Math.max(depth, p.split(' ').length);
    }
  };
  add('read', spec.read);
  add('change', spec.change);
  add('deploy', spec.deploy);
  add('destroy', spec.destroy);
  const set = (list: string | undefined, sep: string) => new Set((list ?? '').split(sep).map((p) => p.trim()).filter(Boolean).map(sep === ',' ? lc : (p) => p));
  const twins = new Map<string, string>();
  for (const pair of (spec.twins ?? '').split(' ').filter(Boolean)) {
    const [short, long] = pair.split('=');
    twins.set(`-${short}`, `--${long}`);
    twins.set(`--${long}`, `-${short}`);
  }
  const made = { map, local: set(spec.local, ','), remote: set(spec.remote, ','), env: set(spec.env, ','), value: set(spec.value, ' '), twins, dry: set(spec.dry, ' '), depth };
  VERBS.set(program, made);
  return made;
}

function specOf(program: string): ToolSpec | undefined {
  return Object.hasOwn(TOOLS, program) ? TOOLS[program] : undefined;
}

interface Parsed { options: Record<string, string[]>; words: string[]; rest: string[] | null }

/** Split arguments into options and plain words. `rest` is what follows a bare `--`. */
function parseArgs(args: Tok[], value: Set<string>, twins: Map<string, string>, isVerb: (w: string) => boolean): Parsed {
  const options: Record<string, string[]> = {};
  const words: string[] = [];
  let rest: string[] | null = null;
  const put = (flag: string, v: string | null) => {
    for (const f of twins.has(flag) ? [flag, twins.get(flag)!] : [flag]) {
      const list = Object.hasOwn(options, f) ? options[f]! : (options[f] = []);
      if (v != null) list.push(v);
    }
  };
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (t === '--') { rest = args.slice(i + 1).map((a) => a.text); break; }
    if (t.length < 2 || t[0] !== '-' || (args[i]!.quoted && /\s/.test(t)) || /^-\d/.test(t)) { words.push(t); continue; }
    const eq = t.indexOf('=');
    if (eq > 0) { put(t.slice(0, eq), t.slice(eq + 1)); continue; }
    const next = args[i + 1];
    const nextIsValue = next !== undefined && (next.text === '-' || next.quoted || !/^-[^\d]/.test(next.text)) && next.text !== '--';
    if (value.has(t)) { if (nextIsValue) { put(t, next.text); i += 1; } else put(t, null); continue; }
    // `-nlive`: a value stuck to a one letter flag.
    if (t[1] !== '-' && t.length > 2 && value.has(t.slice(0, 2)) && !value.has(t)) { put(t.slice(0, 2), t.slice(2)); continue; }
    if (BOOLEAN_FLAGS.has(t) || !nextIsValue) { put(t, null); continue; }
    if (t[1] !== '-' && t.length > 2 && (/^-[a-z]+$/.test(t) || /^-[a-z][A-Za-z]{1,4}$/.test(t))) { put(t, null); continue; } // `-rf dir`
    if (isVerb(next.text) && words.length === 0) { put(t, null); continue; }
    if (t[1] !== '-' && t.length === 2) { put(t, null); continue; } // unknown short flag: keep the next word visible as an argument
    put(t, next.text);
    i += 1;
  }
  return { options, words, rest };
}

function verbEffect(word: string): CommandEffect | null {
  const w = lc(word);
  if (NOT_VERBS.has(w)) return null;
  if (Object.hasOwn(GENERIC_VERBS, w)) return GENERIC_VERBS[w]!;
  if (w.includes(':')) {
    const last = w.split(':').pop()!;
    if (Object.hasOwn(GENERIC_VERBS, last)) return GENERIC_VERBS[last]!;
  }
  if (w.includes('-') || w.includes('_')) {
    const first = w.split(/[-_]/)[0]!;
    if (Object.hasOwn(GENERIC_VERBS, first)) return GENERIC_VERBS[first]!;
  }
  return null;
}

/** Find the verb path in leading words with no table to go by. */
function genericPath(words: string[]): { length: number; effect: CommandEffect } | null {
  let candidate: { length: number; effect: CommandEffect } | null = null;
  for (let i = 0; i < Math.min(words.length, 5); i += 1) {
    const w = words[i]!;
    if (!/^[A-Za-z][A-Za-z0-9:_-]{0,60}$/.test(w)) break;
    const effect = verbEffect(w);
    if (!effect) continue;
    candidate = { length: i + 1, effect };
    if (!NOUNISH.has(lc(w))) break;
  }
  return candidate;
}

// Values written for people, by program and first verb.
const PROSE: Record<string, { verbs: Set<string> | null; flags: Set<string> }> = {
  git: { verbs: null, flags: new Set(['-m', '--message', '-F']) },
  gh: { verbs: new Set(['pr', 'issue', 'release', 'repo', 'gist', 'label']), flags: new Set(['-t', '--title', '-b', '--body', '-n', '--notes', '-d', '--description', '--desc', '-m', '--message', '-c', '--comment', '--subject']) },
  glab: { verbs: new Set(['mr', 'issue', 'release']), flags: new Set(['-t', '--title', '-d', '--description', '-m', '--message', '-n', '--notes']) },
  alembic: { verbs: null, flags: new Set(['-m', '--message']) },
  vercel: { verbs: null, flags: new Set(['-m', '--meta']) },
  firebase: { verbs: null, flags: new Set(['-m', '--message']) },
  netlify: { verbs: null, flags: new Set(['-m', '--message']) },
};

const ATOM = /[A-Za-z0-9_.-]+/g;
const VAR = /\$\{?(?:env:)?([A-Za-z_][A-Za-z0-9_]*)|%([A-Za-z_][A-Za-z0-9_]*)%/g;

/** Pieces of a segment before its verdict is known. */
interface Draft extends CommandSegment { tail: string[] | null }

interface Ctx { segments: Draft[]; depth: number }

function baseName(word: string): string {
  const w = word.replace(/\\/g, '/').replace(/\/+$/, '');
  return lc(w.slice(w.lastIndexOf('/') + 1)).replace(/\.(?:exe|cmd|bat)$/, '');
}

const joinCwd = (from: string | null, to: string): string | null => {
  if (!to || to === '-') return null;
  if (/^(?:[\\/~$%]|[A-Za-z]:)/.test(to) || !from) return to;
  return `${from.replace(/[\\/]+$/, '')}/${to}`;
};

// Launchers that run the rest of the line unchanged. The set lists their flags that take a value.
const LAUNCHERS: Record<string, Set<string>> = {
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-U', '-r', '-t', '--user', '--group']), doas: new Set(['-u', '-C']),
  nohup: new Set(), nice: new Set(['-n']), ionice: new Set(['-c', '-n', '-p']), time: new Set(['-f', '-o']), command: new Set(), builtin: new Set(), exec: new Set(['-a']),
  stdbuf: new Set(['-i', '-o', '-e']), caffeinate: new Set(['-t', '-w']), rtk: new Set(), setsid: new Set(), chronic: new Set(), unbuffer: new Set(), 'xvfb-run': new Set(['-s', '-n']), winpty: new Set(), strace: new Set(['-e', '-o', '-p']),
  'cross-env': new Set(), 'cross-env-shell': new Set(), busybox: new Set(), noglob: new Set(), gtimeout: new Set(['-s', '-k']), timeout: new Set(['-s', '-k', '--signal', '--kill-after']), watch: new Set(['-n', '--interval']),
};
/** Runners with a verb: `poetry run x`, `bundle exec x`, `doppler run -- x`. */
const VERB_RUNNERS: Record<string, { verbs: string[]; value: string[]; keep?: Record<string, string> }> = {
  poetry: { verbs: ['run'], value: ['-C', '--directory', '-P'] }, uv: { verbs: ['run'], value: ['--with', '--python', '-p', '--extra', '--group', '--directory', '--project', '--package', '--env-file', '--index-url'] },
  pipenv: { verbs: ['run'], value: [] }, pdm: { verbs: ['run'], value: ['-p'] }, rye: { verbs: ['run'], value: [] }, hatch: { verbs: ['run'], value: ['-e'] }, pipx: { verbs: ['run'], value: ['--spec', '--python'] },
  bundle: { verbs: ['exec'], value: ['--gemfile'] }, conda: { verbs: ['run'], value: ['-n', '-p', '--name', '--prefix'] }, mamba: { verbs: ['run'], value: ['-n', '-p'] }, mise: { verbs: ['exec', 'x'], value: ['-C'] }, asdf: { verbs: ['exec'], value: [] }, rbenv: { verbs: ['exec'], value: [] }, pyenv: { verbs: ['exec'], value: [] },
  doppler: { verbs: ['run'], value: ['-c', '--config', '-p', '--project', '-t', '--token', '--command'], keep: { '-c': '--config', '--config': '--config', '-p': '--project', '--project': '--project' } },
  op: { verbs: ['run'], value: ['--env-file', '--account'], keep: { '--env-file': '--env-file' } }, infisical: { verbs: ['run'], value: ['--env', '--path', '--projectId'], keep: { '--env': '--env' } },
  dotenvx: { verbs: ['run'], value: ['-f', '--env-file', '-e', '--env'], keep: { '-f': '--env-file', '--env-file': '--env-file' } }, 'aws-vault': { verbs: ['exec'], value: ['-d', '--duration', '--region', '--mfa-token'] }, chamber: { verbs: ['exec'], value: [] }, direnv: { verbs: ['exec'], value: [] },
  pnpm: { verbs: ['exec', 'dlx'], value: ['--filter', '-F', '--dir', '-C', '--package'] }, yarn: { verbs: ['exec', 'dlx'], value: ['-p', '--package'] }, npm: { verbs: ['exec', 'x'], value: ['-p', '--package', '-w', '--workspace', '--prefix'] }, bun: { verbs: ['x'], value: ['-p', '--package'] },
};
/** The word after the verb names an account or a folder, not the command. */
const TAKES_NAME: Record<string, string> = { 'aws-vault': '--profile', chamber: '--service', direnv: '--cwd' };
/** Tools a package manager may be asked to run by name: `yarn prisma migrate deploy`. */
const BIN_VIA_PM = new Set('prisma drizzle-kit knex sequelize sequelize-cli typeorm vercel netlify wrangler firebase serverless sst cdk tsx ts-node jest vitest eslint prettier tsc playwright cypress next vite turbo nx supabase eas changeset lerna rimraf webpack rollup esbuild mocha biome dotenv cross-env env-cmd'.split(' '));

function stripVersion(name: string): string {
  const at = name.lastIndexOf('@');
  return at > 0 ? name.slice(0, at) : name;
}

function canonical(word: string): string {
  const bare = lc(stripVersion(word));
  if (Object.hasOwn(ALIASES, bare)) return ALIASES[bare]!;
  const base = stripVersion(baseName(word));
  return Object.hasOwn(ALIASES, base) ? ALIASES[base]! : base;
}

/** Skip leading flags; returns the index of the first word that is not one. */
function skipFlags(toks: Tok[], from: number, value: Set<string>, seen?: (flag: string, v: string) => void): number {
  let i = from;
  while (i < toks.length) {
    const t = toks[i]!.text;
    if (t === '--') return i + 1;
    if (!t.startsWith('-') || t.length < 2) return i;
    const eq = t.indexOf('=');
    const flag = eq > 0 ? t.slice(0, eq) : t;
    if (eq > 0) seen?.(flag, t.slice(eq + 1));
    else if (value.has(flag) && i + 1 < toks.length) { seen?.(flag, toks[i + 1]!.text); i += 1; }
    i += 1;
  }
  return i;
}

interface Launched { toks: Tok[]; env: Record<string, string>; carried: Record<string, string[]>; cwd: string | null }

/** Peel env assignments, launchers and package runners off the front. */
function unwrap(input: Tok[]): Launched {
  let toks = input;
  const env: Record<string, string> = {};
  const carried: Record<string, string[]> = {};
  let cwd: string | null = null;
  const carry = (flag: string, v: string) => { (carried[flag] ??= []).push(v); };
  for (let guard = 0; guard < 12 && toks.length > 0; guard += 1) {
    const head = toks[0]!;
    const assign = !head.quoted || ASSIGNMENT.test(head.text) ? ASSIGNMENT.exec(head.text) : null;
    if (assign && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(head.text)) { env[assign[1]!] = assign[2]!; toks = toks.slice(1); continue; }
    if (head.quoted && /\s/.test(head.text)) break;
    const p = baseName(head.text);
    if (p === 'env') {
      let i = skipFlags(toks, 1, new Set(['-u', '--unset', '-C', '--chdir', '-S']));
      // `env $(grep -v '^#' .env | xargs) cmd`: the substitution stands for assignments.
      while (i < toks.length && (ASSIGNMENT.test(toks[i]!.text) || /^(?:\$\(|`)/.test(toks[i]!.text))) {
        const m = ASSIGNMENT.exec(toks[i]!.text);
        if (m) env[m[1]!] = m[2]!;
        else carry('$()', toks[i]!.text);
        i += 1;
      }
      if (i >= toks.length) break;
      toks = toks.slice(i);
      continue;
    }
    if (Object.hasOwn(LAUNCHERS, p)) {
      let i = skipFlags(toks, 1, LAUNCHERS[p]!);
      if ((p === 'timeout' || p === 'gtimeout') && i < toks.length) i += 1;
      if (i >= toks.length) break;
      toks = toks.slice(i);
      continue;
    }
    if (p === 'npx' || p === 'bunx' || p === 'pnpx' || p === 'uvx') {
      let inline: string | null = null;
      const i = skipFlags(toks, 1, new Set(['-p', '--package', '-c', '--call', '--from', '--with', '--python', '-w', '--workspace']), (f, v) => { if (f === '-c' || f === '--call') inline = v; });
      if (inline != null) { toks = [{ text: 'sh', quoted: false, subs: [] }, { text: '-c', quoted: false, subs: [] }, { text: inline, quoted: true, subs: [] }]; continue; }
      if (i >= toks.length) break;
      toks = toks.slice(i);
      continue;
    }
    if (p === 'dotenv' || p === 'env-cmd' || p === 'with-env') {
      const i = skipFlags(toks, 1, new Set(['-e', '-f', '--file', '-p', '-c', '--environments', '-r', '-v']), (f, v) => {
        if (f === '-e' || f === '-f' || f === '--file') carry('--env-file', v);
        else if (f === '-c' || f === '--environments') carry('--environment', v);
      });
      if (i >= toks.length) break;
      toks = toks.slice(i);
      continue;
    }
    if (Object.hasOwn(VERB_RUNNERS, p)) {
      const runner = VERB_RUNNERS[p]!;
      const value = new Set(runner.value);
      const note = (f: string, v: string) => {
        const as = runner.keep?.[f];
        if (as) carry(as, v);
        if (f === '-C' || f === '--directory' || f === '--dir' || f === '--prefix') cwd = v;
      };
      const at = skipFlags(toks, 1, value, note);
      const verb = lc(toks[at]?.text ?? '');
      if (runner.verbs.includes(verb)) {
        let i = skipFlags(toks, at + 1, value, note);
        if (Object.hasOwn(TAKES_NAME, p) && i < toks.length && toks[i - 1]!.text !== '--') {
          carry(TAKES_NAME[p]!, toks[i]!.text);
          i = skipFlags(toks, i + 1, value, note);
        }
        if (i >= toks.length) break;
        toks = toks.slice(i);
        // `uv run script.py`, `poetry run python x`
        if (/\.py$/.test(toks[0]!.text)) toks = [{ text: 'python', quoted: false, subs: [] }, ...toks];
        continue;
      }
      if (PKG_MANAGERS.has(p) && BIN_VIA_PM.has(verb)) { toks = toks.slice(at); continue; }
    }
    break;
  }
  return { toks, env, carried, cwd };
}

const SSH_VALUE = new Set('-i -p -l -o -F -J -L -R -D -W -b -c -m -S -E -e -B -I -O -Q -w'.split(' '));
const DB_VALUE = new Set('-h --host -p --port -U --username --user -d --dbname --database -c --command -f --file -v --set --variable -o --output -F -P --pset -L -D -e --execute -S --server -Q -q --query -i --input --eval -u --uri --url --socket -t --table'.split(' '));
const MYSQL_VALUE = new Set('-h --host -P --port -u --user -D --database -e --execute -S --socket --defaults-file --defaults-extra-file --login-path'.split(' '));
const CURL_VALUE = new Set('-H --header -X --request -d --data --data-raw --data-binary --data-urlencode --data-ascii --json -F --form --form-string -T --upload-file -o --output -u --user -A --user-agent -b --cookie -c --cookie-jar -e --referer -w --write-out -x --proxy -m --max-time --retry --retry-delay --connect-timeout --cacert --cert --key --url --resolve -K --config --method --body-data --body-file --post-data --post-file -P -O --output-document --limit-rate -C --interface --aws-sigv4 -Method -Uri -Body -Headers -ContentType -OutFile -InFile'.split(' '));
const CURL_BODY = ['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json', '-F', '--form', '--form-string', '-T', '--upload-file', '--post-data', '--post-file', '--body-data', '--body-file', '-Body', '-InFile'];
const MAKE_VALUE = new Set('-C --directory -f --file --makefile -I -j --jobs -o -W --set --justfile --working-directory -d --dir -t --taskfile -p --project --projects --target --targets --filter --configuration --scope'.split(' '));
const PKG_VALUE = new Set('--filter -F --workspace --prefix --dir -C --cwd --registry --tag --otp --access --loglevel --reporter --userconfig --config --concurrency --workspace-concurrency --scope'.split(' '));
const REDIS_VALUE = new Set('-h -p -a -n -u -r -i -s --user --pass'.split(' '));

const strongest = (effects: CommandEffect[]): CommandEffect | null => {
  let best: CommandEffect | null = null;
  for (const e of effects) if (best == null || EFFECT_STRENGTH[e] > EFFECT_STRENGTH[best]) best = e;
  return best;
};

const has = (seg: CommandSegment, ...flags: string[]) => flags.some((f) => Object.hasOwn(seg.options, f));
const vals = (seg: CommandSegment, ...flags: string[]) => flags.flatMap((f) => (Object.hasOwn(seg.options, f) ? seg.options[f]! : []));

function quoteJoin(words: string[]): string {
  // One word is a whole command line (`ssh host "a && b"`); several are argv.
  if (words.length === 1) return words[0]!;
  return words.map((w) => (/^[\w./:=@%+,~$*?[\]{}-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(' ');
}

/** Read `toks` as one command and append its segment (and what it runs) to `ctx`. Returns its index, or null for pure syntax. */
function readCommand(ctx: Ctx, input: Tok[], lexed: Lexed, cwd: string | null, parent: number | null): number | null {
  let toks = input;
  while (toks.length > 0 && !toks[0]!.quoted && SYNTAX.has(toks[0]!.text)) toks = toks.slice(1);
  if (toks.length === 0 && lexed.redirects.length === 0) return null;
  if (toks.length > 0 && !toks[0]!.quoted && SYNTAX_HEADS.has(toks[0]!.text)) return null;

  // PowerShell: `$env:NAME = "value"`, `$x = Get-Thing …`
  const presetEnv: Record<string, string> = {};
  const ps = /^\$(env:)?([A-Za-z_]\w*)(=.*)?$/i.exec(toks[0]?.text ?? '');
  if (ps && (ps[3] || toks[1]?.text === '=' || toks[1]?.text.startsWith('='))) {
    const inlineValue = ps[3] ? ps[3].slice(1) : toks[1]!.text.slice(1);
    const rest = ps[3] ? toks.slice(1) : toks.slice(2);
    if (ps[1]) { presetEnv[ps[2]!] = inlineValue || rest.map((t) => t.text).join(' '); toks = []; } else toks = rest;
  }

  const launched = unwrap(toks);
  toks = launched.toks;
  const seg: Draft = {
    raw: lexed.raw, program: '', subcommand: [], effect: 'unknown', scope: 'unknown', words: [], options: { ...launched.carried }, positionals: [],
    env: { ...presetEnv, ...launched.env }, cwd: launched.cwd ? joinCwd(cwd, launched.cwd) : cwd, hosts: [], atoms: [], vars: [], sql: null, pipes_to: null, output_to: null,
    redirects: lexed.redirects, inert: false, parent, tail: null,
  };
  const index = ctx.segments.length;
  ctx.segments.push(seg);
  if (lexed.inputs.length > 0) seg.options['<'] = [...lexed.inputs];

  if (toks.length === 0) {
    // Only assignments or a bare redirect.
    seg.program = Object.keys(seg.env).length > 0 ? 'export' : ':';
    seg.effect = 'change';
    seg.scope = 'local';
    finish(seg, input, lexed);
    return index;
  }

  const head = toks[0]!;
  const args = toks.slice(1);
  seg.words = toks.map((t) => t.text);
  readProgram(ctx, index, head, args, lexed);
  finish(seg, input, lexed);
  return index;
}

/** Atoms, variables, hosts and the inert test, which only need the text. */
function finish(seg: Draft, input: Tok[], lexed: Lexed): void {
  const prose = Object.hasOwn(PROSE, seg.program) ? PROSE[seg.program]! : null;
  const skip = new Set<number>();
  if (prose && (!prose.verbs || prose.verbs.has(seg.subcommand[0] ?? ''))) {
    input.forEach((t, i) => {
      const eq = t.text.indexOf('=');
      if (prose.flags.has(t.text)) skip.add(i + 1);
      else if (eq > 0 && prose.flags.has(t.text.slice(0, eq))) skip.add(i);
    });
  }
  const parts = input.filter((_, i) => !skip.has(i)).map((t) => t.text);
  for (const r of seg.redirects) parts.push(r.target);
  parts.push(...lexed.inputs);
  if (lexed.heredoc) parts.push(lexed.heredoc);
  const text = parts.join('\n');
  seg.atoms = [...new Set([...text.matchAll(ATOM)].map((m) => lc(m[0])))];
  seg.vars = [...new Set([...text.matchAll(VAR)].map((m) => m[1] ?? m[2]!))];
  seg.hosts = [...new Set([...seg.hosts, ...urlHosts(text)])];
  if (!seg.inert) {
    // `helm upgrade --version 1.2.3` picks a version; a bare `--version` prints one.
    const flags = input.filter((t, i) => !t.quoted && !(t.text === '--version' && input[i + 1] && !input[i + 1]!.text.startsWith('-'))).map((t) => t.text);
    seg.inert = flags.some((f) => INERT_FLAGS.has(lc(f)) || (/^--dry-run=/.test(f) && !/=(?:none|false)$/.test(f)))
      || (input.length === 2 && (flags[1] === '-h' || flags[1] === 'help'));
  }
}

function inner(ctx: Ctx, index: number, command: string, fallback: CommandEffect): void {
  const seg = ctx.segments[index]!;
  if (!command.trim() || ctx.depth >= MAX_DEPTH) { seg.effect = fallback; return; }
  const from = ctx.segments.length;
  analyzeInto({ segments: ctx.segments, depth: ctx.depth + 1 }, command, index, null);
  const run = ctx.segments.slice(from).filter((s) => s.parent === index);
  // A command the inner machine runs from its own files is `run`; the wrapper repeats the strongest.
  const effects = run.map((s) => {
    if (s.inert) return 'read' as const;
    // Writing a file on the far side is a change there even when the program only prints.
    return s.redirects.length > 0 && s.effect === 'read' ? ('change' as const) : s.effect;
  });
  seg.effect = strongest(effects) ?? fallback;
}

function plain(seg: Draft, args: Tok[], value: Set<string>, twins = new Map<string, string>()): Parsed {
  const parsed = parseArgs(args, value, twins, () => false);
  for (const [k, v] of Object.entries(parsed.options)) seg.options[k] = [...(Object.hasOwn(seg.options, k) ? seg.options[k]! : []), ...v];
  return parsed;
}

const SCRIPT_EXT = /\.(?:sh|bash|zsh|ps1|psm1|py|js|mjs|cjs|jsx|ts|mts|tsx|rb|php|pl|lua|r|groovy)$/i;

function readProgram(ctx: Ctx, index: number, head: Tok, args: Tok[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const word = head.text;
  let program = canonical(word);
  const isPath = /[\\/]/.test(word) && !word.startsWith('@');
  const known = specOf(program) || SHELLS.has(program) || POWERSHELLS.has(program) || Object.hasOwn(INTERPRETERS, program) || TASK_RUNNERS.has(program)
    || PKG_MANAGERS.has(program) || DB_CLIENTS.has(program) || Object.hasOwn(DB_TOOLS, program) || HTTP_CLIENTS.has(program) || COPY_TOOLS.has(program)
    || ['rails', 'rake', 'artisan', 'manage.py', 'ssh', 'eval', 'cmd', 'docker-compose', 'java'].includes(program);
  seg.program = program;
  const heredoc = lexed.heredoc;

  // A variable or a substitution as the program: nothing can be said about it.
  if (/^[$`(]/.test(word)) { seg.positionals = args.map((a) => a.text); return; }

  // ── a script file, or a project's own binary ──────────────────────────────
  if ((isPath && !known) || (SCRIPT_EXT.test(program) && program !== 'manage.py')) {
    runScript(seg, word, args);
    return;
  }

  // ── shells ────────────────────────────────────────────────────────────────
  if (SHELLS.has(program)) {
    seg.scope = 'local';
    const at = args.findIndex((a) => /^-[a-z]*c$/.test(a.text) && !a.quoted);
    if (at >= 0 && args[at + 1]) { inner(ctx, index, args[at + 1]!.text, 'run'); return; }
    if (args.some((a) => a.text === '-n')) { seg.effect = 'read'; return; }
    if (heredoc) { inner(ctx, index, heredoc, 'run'); return; }
    const i = skipFlags(args, 0, new Set(['-o', '-O', '--rcfile', '--init-file']));
    if (args[i] && !/^[<$]/.test(args[i]!.text)) { runScript(seg, args[i]!.text, args.slice(i + 1)); return; }
    seg.effect = 'run';
    seg.scope = 'unknown';
    return;
  }
  if (POWERSHELLS.has(program)) {
    const at = args.findIndex((a) => /^-(?:c|command)$/i.test(a.text));
    seg.scope = 'local';
    if (at >= 0 && args[at + 1]) { inner(ctx, index, quoteJoin(args.slice(at + 1).map((a) => a.text)), 'run'); return; }
    const file = args.findIndex((a) => /^-(?:f|file)$/i.test(a.text));
    const i = file >= 0 ? file + 1 : skipFlags(args, 0, new Set(['-ExecutionPolicy', '-ep', '-ex', '-Version', '-WorkingDirectory', '-InputFormat', '-OutputFormat']));
    if (args[i]) runScript(seg, args[i]!.text, args.slice(i + 1));
    else { seg.effect = 'run'; seg.scope = 'unknown'; }
    return;
  }
  if (program === 'cmd') {
    const at = args.findIndex((a) => /^\/[ck]$/i.test(a.text));
    seg.scope = 'local';
    inner(ctx, index, at >= 0 ? quoteJoin(args.slice(at + 1).map((a) => a.text)) : '', 'run');
    return;
  }
  if (program === 'eval') { seg.scope = 'local'; inner(ctx, index, args.map((a) => a.text).join(' '), 'run'); return; }

  // ── other machines ────────────────────────────────────────────────────────
  if (program === 'ssh') {
    seg.scope = 'remote';
    const i = skipFlags(args, 0, SSH_VALUE, (f, v) => { (seg.options[f] ??= []).push(v); });
    const host = args[i]?.text;
    if (host) { seg.positionals = [host]; seg.hosts.push(lc(host.slice(host.lastIndexOf('@') + 1).replace(/^ssh:\/\//, ''))); }
    const command = quoteJoin(args.slice(i + 1).map((a) => a.text)) || heredoc || '';
    inner(ctx, index, command, 'unknown');
    return;
  }
  if (COPY_TOOLS.has(program)) { readCopy(seg, args); return; }

  // ── interpreters ──────────────────────────────────────────────────────────
  if (Object.hasOwn(INTERPRETERS, program)) { readInterpreter(ctx, index, program, args, lexed); return; }
  if (program === 'java') { runScript(seg, args.find((a) => /\.jar$/.test(a.text))?.text ?? 'java', args); return; }
  if (program === 'rails' || program === 'rake' || program === 'artisan' || program === 'manage.py') { readFramework(seg, program, args, heredoc); return; }
  if (program === 'tsx' || program === 'ts-node') {
    const i = skipFlags(args, 0, new Set(['-e', '--eval', '--tsconfig', '-P', '-r', '--require', '--env-file']), (f, v) => { (seg.options[f] ??= []).push(v); });
    const file = args[i]?.text === 'watch' ? args[i + 1] : args[i];
    if (file) runScript(seg, file.text, args.slice(args.indexOf(file) + 1));
    else { seg.effect = 'run'; seg.scope = 'unknown'; }
    return;
  }

  // ── task runners and package managers ─────────────────────────────────────
  if (TASK_RUNNERS.has(program) && !specOf(program)) {
    const parsed = plain(seg, args, MAKE_VALUE);
    seg.effect = 'run';
    seg.scope = 'unknown';
    const dir = vals(seg, '-C', '--directory', '--working-directory', '--dir')[0];
    if (dir) seg.cwd = joinCwd(seg.cwd, dir);
    for (const w of [...parsed.words, ...(parsed.rest ?? [])]) {
      const m = ASSIGNMENT.exec(w);
      if (m) seg.env[m[1]!] = m[2]!;
      else seg.positionals.push(w);
    }
    if (has(seg, '-n', '--just-print', '--dry', '--list', '-l', '--summary', '-p') && !vals(seg, '-p').length) seg.inert = true;
    if (program === 'nx' || program === 'turbo') {
      // `nx run web:build`, `turbo run build --filter web`: the task is the word after `run`.
      if (seg.positionals[0] === 'run') seg.positionals = seg.positionals.slice(1);
      if (/^(?:affected|run-many|graph|show|ls|daemon|prune|login|link)$/.test(seg.positionals[0] ?? '')) { seg.effect = 'read'; seg.scope = 'local'; }
    }
    return;
  }
  if (PKG_MANAGERS.has(program)) { readPackageManager(seg, program, args); return; }

  // ── databases ─────────────────────────────────────────────────────────────
  if (DB_CLIENTS.has(program) || Object.hasOwn(DB_TOOLS, program)) { readDatabase(seg, program, args, lexed); return; }
  if (HTTP_CLIENTS.has(program)) { readHttp(seg, program, args); return; }

  // ── runners that carry another command ───────────────────────────────────
  if (program === 'xargs') {
    const i = skipFlags(args, 0, new Set(['-I', '-n', '-P', '-L', '-d', '-s', '-a', '-E', '--max-args', '--max-procs', '--replace']));
    seg.scope = 'local';
    if (args[i]) inner(ctx, index, quoteJoin([...args.slice(i).map((a) => a.text), '']).replace(/ ''$/, ''), 'read');
    else seg.effect = 'read';
    return;
  }
  if (program === 'find') {
    seg.scope = 'local';
    const roots = args.findIndex((a) => a.text.startsWith('-') || a.text === '(' || a.text === '!');
    seg.positionals = (roots < 0 ? args : args.slice(0, roots)).map((a) => a.text);
    seg.effect = 'read';
    const at = args.findIndex((a) => /^-(?:exec|execdir|ok)$/.test(a.text));
    if (at >= 0) {
      const body = args.slice(at + 1).map((a) => a.text);
      const stop = body.findIndex((t) => t === ';' || t === '+' || t === '\\;');
      const argv = stop >= 0 ? body.slice(0, stop) : body;
      if (argv.length > 0) inner(ctx, index, argv.length === 1 ? `${argv[0]} {}` : quoteJoin(argv), 'read');
    }
    if (args.some((a) => a.text === '-delete')) seg.effect = 'destroy';
    return;
  }

  if (program === 'docker-compose') {
    program = 'docker';
    readTool(ctx, index, program, [{ text: 'compose', quoted: false, subs: [] }, ...args], lexed);
    return;
  }
  readTool(ctx, index, program, args, lexed);
}

function runScript(seg: Draft, path: string, args: Tok[]): void {
  seg.effect = 'run';
  seg.scope = 'unknown';
  const parsed = plain(seg, args, new Set());
  seg.positionals = [path, ...parsed.words, ...(parsed.rest ?? [])];
}

function readCopy(seg: Draft, args: Tok[]): void {
  const value = seg.program === 'rsync'
    ? new Set(['-e', '--rsh', '--exclude', '--include', '--exclude-from', '--files-from', '--rsync-path', '--filter', '--chmod', '--chown', '--bwlimit', '--port', '--password-file', '--log-file', '--out-format'])
    : new Set(['-i', '-P', '-o', '-F', '-J', '-S', '-c', '-l', '-b']);
  const parsed = plain(seg, args, value);
  seg.positionals = [...parsed.words, ...(parsed.rest ?? [])];
  const isRemote = (p: string) => /^[^\\/\s]+:/.test(p) && !/^[A-Za-z]:[\\/]/.test(p);
  for (const p of seg.positionals) if (isRemote(p) && !p.includes('://')) seg.hosts.push(lc(p.slice(0, p.indexOf(':')).replace(/^.*@/, '')));
  if (seg.program === 'rclone') {
    const verb = genericPath(seg.positionals);
    seg.subcommand = seg.positionals.slice(0, 1);
    seg.positionals = seg.positionals.slice(1);
    seg.effect = verb?.effect ?? 'unknown';
    seg.scope = 'remote';
    return;
  }
  if (seg.program === 'rsync' && has(seg, '-n')) seg.inert = true;
  if (seg.program === 'rsync' && Object.keys(seg.options).some((f) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(f))) seg.inert = true;
  const last = seg.positionals[seg.positionals.length - 1] ?? '';
  const anyRemote = seg.positionals.some(isRemote);
  if (!anyRemote) {
    seg.scope = seg.program === 'scp' || seg.program === 'rsync' ? 'local' : 'remote';
    seg.effect = 'change';
  } else {
    seg.scope = 'remote';
    seg.effect = isRemote(last) ? (has(seg, '--delete', '--delete-after', '--delete-excluded', '--del') ? 'destroy' : 'change') : 'read';
  }
}

function readInterpreter(ctx: Ctx, index: number, program: string, args: Tok[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const grade = (code: string) => {
    seg.effect = gradeCode(code);
    seg.scope = codeScope(code, urlHosts(code));
  };
  const flag = INTERPRETERS[program]!;
  const at = args.findIndex((a) => a.text === flag || (program === 'node' && (a.text === '-p' || a.text === '--eval' || a.text === '--print' || a.text === '-pe')) || (program === 'ruby' && /^-[a-z]*e$/.test(a.text)) || (program === 'perl' && /^-[a-z]*e$/i.test(a.text)));
  if (at >= 0 && args[at + 1]) {
    grade(args[at + 1]!.text);
    seg.positionals = args.slice(at + 2).map((a) => a.text);
    if (program === 'perl' && args.some((a) => /^-[a-z]*i/.test(a.text))) { seg.effect = 'change'; seg.scope = 'local'; }
    return;
  }
  if (args.length === 1 && /^(?:-V|-v|--version)$/.test(args[0]!.text)) { seg.effect = 'read'; seg.scope = 'local'; return; }
  if (program === 'python') {
    const m = args.findIndex((a) => a.text === '-m');
    const module = m >= 0 ? args[m + 1] : undefined;
    if (module) {
      if (PYTHON_MODULES.has(module.text)) {
        if (LOCAL_PYTHON_MODULES.has(module.text)) {
          seg.effect = module.text === 'venv' || module.text === 'build' || module.text === 'virtualenv' ? 'change' : 'read';
          seg.scope = 'local';
          seg.subcommand = ['-m', module.text];
          seg.positionals = args.slice(m + 2).map((a) => a.text);
          return;
        }
        readProgram(ctx, index, module, args.slice(m + 2), lexed);
        return;
      }
      runScript(seg, module.text, args.slice(m + 2));
      return;
    }
  }
  if (program === 'php' && args[0]?.text === 'artisan') { seg.program = 'artisan'; readFramework(seg, 'artisan', args.slice(1), lexed.heredoc); return; }
  if (program === 'php' && args[0]?.text === '-l') { seg.effect = 'read'; seg.scope = 'local'; return; }
  let rest = args;
  if (program === 'deno') {
    const verb = args[0]?.text ?? '';
    if (/^(?:test|fmt|lint|check|info|doc|bench|types|--version)$/.test(verb)) { seg.effect = 'read'; seg.scope = 'local'; seg.subcommand = [verb]; return; }
    if (/^(?:deploy|publish)$/.test(verb)) { seg.effect = 'deploy'; seg.scope = 'remote'; seg.subcommand = [verb]; return; }
    if (verb === 'task') { seg.effect = 'run'; seg.positionals = args.slice(1).map((a) => a.text); seg.subcommand = ['task']; return; }
    if (verb === 'run') rest = args.slice(1);
    else if (verb && !SCRIPT_EXT.test(verb)) { seg.effect = 'change'; seg.scope = 'local'; seg.subcommand = [verb]; return; }
  }
  const i = skipFlags(rest, 0, new Set(['-r', '--require', '--loader', '--import', '--env-file', '--config', '-W', '-X', '-I', '--conditions', '--max-old-space-size']), (f, v) => { (seg.options[f] ??= []).push(v); });
  if (program === 'node' && rest.some((a) => a.text === '--test' || a.text === '--check')) { seg.effect = 'read'; seg.scope = 'local'; return; }
  const file = rest[i];
  if (file && file.text !== '-') {
    const base = baseName(file.text);
    if (base === 'manage.py') { seg.program = 'manage.py'; readFramework(seg, 'manage.py', rest.slice(i + 1), lexed.heredoc); return; }
    if (base === 'artisan') { seg.program = 'artisan'; readFramework(seg, 'artisan', rest.slice(i + 1), lexed.heredoc); return; }
    runScript(seg, file.text, rest.slice(i + 1));
    return;
  }
  if (lexed.heredoc) { grade(lexed.heredoc); return; }
  seg.effect = 'run';
}

function readFramework(seg: Draft, program: string, args: Tok[], heredoc: string | null): void {
  const parsed = plain(seg, args, new Set(['-c', '--command', '-e', '--environment', '--env', '--settings', '--execute', '--database', '-d', '--path', '--class', '--seeder', '--app', '--fixture']));
  const words = [...parsed.words, ...(parsed.rest ?? [])];
  // `rake db:migrate RAILS_ENV=production`
  const plainWords: string[] = [];
  for (const w of words) {
    const m = ASSIGNMENT.exec(w);
    if (m && !/\s/.test(m[1]!)) seg.env[m[1]!] = m[2]!;
    else plainWords.push(w);
  }
  const task = plainWords[0] ?? (has(seg, '-T', '--tasks') ? '-T' : '');
  seg.subcommand = task ? [lc(task)] : [];
  seg.positionals = plainWords.slice(1);
  seg.scope = LOCAL_FRAMEWORK_TASKS.has(lc(task)) ? 'local' : 'env';
  const code = task === 'runner' || task === 'r' ? plainWords[1]
    : (task === 'shell' || task === 'shell_plus' ? vals(seg, '-c', '--command')[0] ?? heredoc : task === 'tinker' ? vals(seg, '--execute')[0] : null);
  if (code && !SCRIPT_EXT.test(code)) { seg.effect = gradeCode(code); return; }
  if (code) { seg.effect = 'run'; return; }
  if (task === 'dbshell') { const sql = vals(seg, '-c')[0]; seg.sql = sql ?? null; seg.effect = sql ? gradeSql(sql) : 'read'; return; }
  if (has(seg, '--plan', '--check', '--pretend')) { seg.effect = 'read'; return; }
  if (!task) { seg.effect = 'read'; seg.scope = 'local'; return; }
  const bare = lc(task).replace(/\[.*$/, '');
  if (Object.hasOwn(FRAMEWORK_TASKS, bare)) { seg.effect = FRAMEWORK_TASKS[bare]!; return; }
  if (/^db:(?:migrate|rollback|seed|schema|structure|setup|create|prepare)/.test(bare)) { seg.effect = 'change'; return; }
  if (/^make:/.test(bare)) { seg.effect = 'change'; seg.scope = 'local'; return; }
  // The project's own task: what it does is not in the text.
  seg.effect = 'run';
}

function readPackageManager(seg: Draft, program: string, args: Tok[]): void {
  const value = new Set(PKG_VALUE);
  if (program === 'npm') value.add('-w');
  const parsed = parseArgs(args, value, new Map(), (w) => PKG_CHANGE.has(w) || PKG_READ.has(w));
  for (const [k, v] of Object.entries(parsed.options)) seg.options[k] = [...(Object.hasOwn(seg.options, k) ? seg.options[k]! : []), ...v];
  const dir = vals(seg, '--prefix', '--dir', '-C', '--cwd')[0];
  if (dir) seg.cwd = joinCwd(seg.cwd, dir);
  let words = parsed.words;
  if (program === 'yarn' && words[0] === 'workspace') { if (words[1]) seg.options['--workspace'] = [words[1]]; words = words.slice(2); }
  if (words[0] === 'workspaces' || words[0] === 'recursive') words = words.slice(1).filter((w) => w !== 'foreach');
  const verb = lc(words[0] ?? '');
  const extra = parsed.rest ?? [];
  if (!verb) {
    seg.scope = 'local';
    seg.effect = program === 'yarn' ? 'change' : 'read';
    return;
  }
  const isRun = verb === 'run' || verb === 'run-script' || verb === 'rum' || verb === 'urn';
  const alias = program === 'npm' && (verb === 't' || verb === 'tst') ? 'test' : verb;
  const lifecycle = ['test', 'start', 'stop', 'restart'].includes(alias);
  if (isRun || lifecycle || !(PKG_CHANGE.has(verb) || PKG_READ.has(verb) || Object.hasOwn(PKG_REMOTE, verb))) {
    const name = isRun ? words[1] : lifecycle ? alias : words[0];
    if (!name) { seg.effect = 'read'; seg.scope = 'local'; seg.subcommand = ['run']; return; }
    if (program === 'bun' && SCRIPT_EXT.test(name)) { runScript(seg, name, []); seg.positionals.push(...words.slice(isRun ? 2 : 1), ...extra); return; }
    seg.effect = 'run';
    seg.scope = 'unknown';
    seg.subcommand = ['run', name];
    seg.positionals = [...words.slice(isRun ? 2 : 1), ...extra];
    // Arguments after `--` belong to the script: read their options too.
    if (extra.length > 0) {
      const more = parseArgs(extra.map((text) => ({ text, quoted: /\s/.test(text), subs: [] })), new Set(), new Map(), () => false);
      for (const [k, v] of Object.entries(more.options)) seg.options[k] = [...(Object.hasOwn(seg.options, k) ? seg.options[k]! : []), ...v];
    }
    return;
  }
  seg.subcommand = [verb];
  seg.positionals = words.slice(1);
  if (Object.hasOwn(PKG_REMOTE, verb)) { seg.effect = PKG_REMOTE[verb]!; seg.scope = 'remote'; return; }
  seg.scope = 'local';
  seg.effect = PKG_READ.has(verb) ? 'read' : 'change';
  if ((verb === 'config' || verb === 'cache' || verb === 'pkg') && /^(?:get|list|ls|verify|dir)$/.test(words[1] ?? 'list')) seg.effect = 'read';
}

const FILE_DB = new Set(['sqlite3', 'litecli', 'duckdb']);

function readDatabase(seg: Draft, program: string, args: Tok[], lexed: Lexed): void {
  const mysqlish = /^(?:mysql|mycli|mysqldump|mysqladmin|mysqlimport|mysqlcheck)$/.test(program);
  const redis = program === 'redis-cli';
  const value = mysqlish ? MYSQL_VALUE : redis ? REDIS_VALUE : DB_VALUE;
  const parsed = plain(seg, args, value);
  const words = [...parsed.words, ...(parsed.rest ?? [])];
  if (redis) {
    seg.subcommand = words[0] ? [lc(words[0])] : [];
    seg.positionals = words.slice(1);
    seg.effect = words.length > 0 ? gradeRedis(words.join(' ')) : lexed.heredoc ? gradeRedis(lexed.heredoc) : has(seg, '--scan', '--stat', '--bigkeys', '--latency', '--memkeys', '--hotkeys') ? 'read' : 'unknown';
  } else seg.positionals = words;

  for (const h of vals(seg, '-h', '--host', '-S', '--server')) if (h && !h.startsWith('/') && !h.includes('$') && !h.includes('.sock')) seg.hosts.push(lc(h.replace(/^tcp:/, '').replace(/[,:].*$/, '')));
  for (const w of words) for (const m of w.matchAll(/(?:^|[\s;])(?:host|hostaddr|server|data source)=([^\s;]+)/gi)) seg.hosts.push(lc(m[1]!));
  for (const [k, v] of Object.entries(seg.env)) if (/^(?:PGHOST|MYSQL_HOST|REDIS_HOST)$/.test(k) && !v.includes('$')) seg.hosts.push(lc(v));
  const hosts = [...seg.hosts, ...urlHosts(args.map((a) => a.text).join('\n'))];
  seg.scope = FILE_DB.has(program) ? 'local' : hosts.length === 0 ? 'env' : hosts.every(isLocalHost) ? 'local' : 'remote';
  if (redis) return;

  if (Object.hasOwn(DB_TOOLS, program) && DB_TOOLS[program] !== 'unknown') { seg.effect = DB_TOOLS[program]!; return; }
  if (program === 'mongosh') {
    const code = vals(seg, '--eval')[0] ?? lexed.heredoc;
    seg.effect = code ? gradeMongo(code) : words.some((w) => /\.js$/.test(w)) || lexed.inputs.length > 0 ? 'change' : 'unknown';
    return;
  }
  const inline = vals(seg, '-c', '--command', '-e', '--execute', '-Q', '-q', '--query');
  if (FILE_DB.has(program)) inline.push(...words.slice(1));
  if (lexed.heredoc) inline.push(lexed.heredoc);
  if (inline.length > 0) { seg.sql = inline.join(';\n'); seg.effect = gradeInlineSql(seg.sql, program); return; }
  if (has(seg, '-l', '--list')) { seg.effect = 'read'; return; }
  if (vals(seg, '-f', '--file', '-i', '--input').length > 0 || lexed.inputs.length > 0) { seg.effect = 'change'; return; }
  seg.effect = 'unknown';
}

/** The strongest of a list of Redis commands, one a line. */
function gradeRedis(text: string): CommandEffect {
  let worst: CommandEffect = 'read';
  for (const line of text.split('\n')) {
    const [verb, sub] = lc(line.trim()).split(/\s+/);
    if (!verb) continue;
    const e: CommandEffect = REDIS_DESTROY.has(verb) ? 'destroy' : REDIS_READ.has(verb) && !(verb === 'config' && sub === 'set') && !(verb === 'client' && sub === 'kill') ? 'read' : 'change';
    if (EFFECT_STRENGTH[e] > EFFECT_STRENGTH[worst]) worst = e;
  }
  return worst;
}

function gradeInlineSql(sql: string, program: string): CommandEffect {
  if (program === 'sqlite3' && /^\s*\.(?!import|restore|read)/.test(sql)) return 'read';
  return gradeSql(sql);
}

function gradeMongo(code: string): CommandEffect {
  if (/\b(?:drop|dropDatabase|deleteMany|deleteOne|remove|dropIndex|dropIndexes)\s*\(/.test(code)) return 'destroy';
  if (/\b(?:insert(?:One|Many)?|update(?:One|Many)?|replaceOne|bulkWrite|create(?:Index|Collection|User)|findOneAndUpdate|findOneAndReplace|findAndModify|renameCollection|grantRolesToUser|\$out|\$merge)\b/.test(code)) return 'change';
  return 'read';
}

function readHttp(seg: Draft, program: string, args: Tok[]): void {
  const parsed = plain(seg, args, CURL_VALUE);
  seg.positionals = [...parsed.words, ...(parsed.rest ?? [])];
  let method = (vals(seg, '-X', '--request', '--method', '-Method')[0] ?? '').toUpperCase();
  for (const f of Object.keys(seg.options)) {
    const m = /^-[a-zA-Z]*X([A-Z]+)$/.exec(f);
    if (m) method = m[1]!;
  }
  if (program === 'http' || program === 'https' || program === 'xh' || program === 'httpie') {
    const first = seg.positionals[0] ?? '';
    if (/^[A-Z]{3,7}$/.test(first)) method = first;
    else if (seg.positionals.slice(1).some((w) => /[^=:]:?=/.test(w) && !/==/.test(w))) method = 'POST';
  }
  const body = has(seg, ...CURL_BODY) || Object.keys(seg.options).some((f) => /^-[a-zA-Z]*d$/.test(f) && f.length > 2);
  if (!method) method = body && !has(seg, '-G', '--get') ? 'POST' : 'GET';
  seg.effect = method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : method === 'DELETE' ? 'destroy' : 'change';
  const hosts = urlHosts(args.map((a) => a.text).join('\n'));
  for (const w of [...seg.positionals, ...vals(seg, '--url', '-Uri')]) {
    // `curl localhost:3000/health`, `curl api.acme.com/x`
    const m = /^([a-z0-9][a-z0-9.-]*\.[a-z]{2,}|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.exec(w);
    if (m) hosts.push(lc(m[1]!));
    if (/^:\d+(?:\/|$)/.test(w)) hosts.push('localhost');
  }
  seg.hosts.push(...hosts);
  seg.scope = hosts.length > 0 && hosts.every(isLocalHost) ? 'local' : 'remote';
}

/** Everything described by a table row, plus the tools whose flags change the verdict. */
function readTool(ctx: Ctx, index: number, program: string, args: Tok[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const spec = specOf(program);
  const table = spec ? verbTable(program, spec) : null;
  const value = table?.value ?? new Set<string>();
  const twins = table?.twins ?? new Map<string, string>();
  const isVerb = (w: string) => (table ? table.map.has(lc(w)) || verbEffect(w) != null : verbEffect(w) != null);

  // Local file tools have no verbs: every word is an operand.
  const simple = !!spec?.fallback && !spec.read && !spec.change && !spec.destroy && !spec.deploy && spec.scope === 'local';
  const parsed = parseArgs(args, value, twins, simple ? () => false : isVerb);
  for (const [k, v] of Object.entries(parsed.options)) seg.options[k] = [...(Object.hasOwn(seg.options, k) ? seg.options[k]! : []), ...v];
  const words = parsed.words;
  seg.tail = parsed.rest;

  if (simple) {
    seg.positionals = [...words, ...(parsed.rest ?? [])];
    seg.effect = spec!.fallback!;
    seg.scope = 'local';
    if (program === 'source' || program === '.') seg.effect = 'change';
    if (program === 'export' || program === 'set' || program === 'declare' || program === 'typeset' || program === 'setx') {
      for (const w of seg.positionals) { const m = ASSIGNMENT.exec(w); if (m) seg.env[m[1]!] = m[2]!; }
      if (program === 'setx' && words.length >= 2) seg.env[words[0]!] = words[1]!;
    }
    if (program === 'sed' && Object.keys(seg.options).some((f) => /^-[a-zA-Z]*i/.test(f) || f.startsWith('--in-place'))) seg.effect = 'change';
    if (program === 'crontab') seg.effect = has(seg, '-l') ? 'read' : has(seg, '-r') ? 'destroy' : 'change';
    if (program === 'systemctl' || program === 'service' || program === 'launchctl') {
      const verb = genericPath(program === 'service' ? words.slice(1) : words);
      if (verb) seg.effect = verb.effect;
    }
    if (program === 'tar' && args.some((a) => /^-?[a-zA-Z]*t[a-zA-Z]*$/.test(a.text) && !/[cxru]/.test(a.text))) seg.effect = 'read';
    return;
  }

  // ── the verb ──────────────────────────────────────────────────────────────
  let length = 0;
  let effect: CommandEffect | null = null;
  if (table) {
    for (let k = Math.min(table.depth, words.length); k >= 1 && effect == null; k -= 1) {
      const found = table.map.get(words.slice(0, k).map(lc).join(' '));
      if (found) { effect = found; length = k; }
    }
    // The table may know only the family (`kubectl get`), the words more (`gcloud run services list`).
    if (effect == null || (program === 'gcloud' || program === 'aws' || program === 'az') && length < 2) {
      const generic = genericPath(words);
      if (generic && generic.length > length) { effect = generic.effect; length = generic.length; }
    }
  } else {
    const generic = genericPath(words);
    if (generic) { effect = generic.effect; length = generic.length; }
  }
  if (effect == null && words.length === 0 && spec?.bare) effect = spec.bare;
  if (effect == null && words.length === 0 && Object.keys(parsed.options).some((f) => /^--?[vV](?:ersion)?$/.test(f))) effect = 'read';
  if (effect == null) effect = spec?.fallback ?? 'unknown';
  if (length === 0 && program === 'aws') length = Math.min(2, words.length);
  seg.subcommand = words.slice(0, length).map(lc);
  seg.positionals = [...words.slice(length), ...(parsed.rest ?? [])];
  seg.effect = effect;
  seg.scope = spec?.scope ?? 'unknown';
  if (table) {
    const under = (set: Set<string>) => { for (let k = seg.subcommand.length; k >= 1; k -= 1) if (set.has(seg.subcommand.slice(0, k).join(' '))) return true; return false; };
    if (under(table.local)) seg.scope = 'local';
    if (under(table.remote)) seg.scope = 'remote';
    if (under(table.env)) seg.scope = 'env';
    if ([...table.dry].some((f) => has(seg, f))) seg.inert = true;
  }
  if (seg.subcommand[0] === 'help' || seg.subcommand[0] === 'version') seg.inert = true;

  adjust(ctx, index, program, args, words, lexed);
}

const DOCKER_VALUE = new Set('-e --env --env-file -u --user -w --workdir -v --volume --mount -p --publish --name --network --entrypoint --platform --add-host --memory -m --cpus --index --label -l --hostname --restart --detach-keys --gpus --link --cap-add --shm-size --pull'.split(' '));

/** The command a container or remote session runs: words after its target. */
function carriedCommand(args: Tok[], after: string, value: Set<string>, targets: number): { target: string | null; command: string } {
  const at = args.findIndex((a) => a.text === after);
  let i = skipFlags(args, at + 1, value);
  let target: string | null = null;
  for (let k = 0; k < targets && i < args.length; k += 1) {
    if (args[i - 1]?.text === '--') break;
    target = args[i]!.text;
    i = skipFlags(args, i + 1, value);
  }
  return { target, command: quoteJoin(args.slice(i).map((a) => a.text)) };
}

function adjust(ctx: Ctx, index: number, program: string, args: Tok[], words: string[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const [a, b] = seg.subcommand;
  const flags = Object.keys(seg.options);
  const short = flags.filter((f) => /^-[A-Za-z]+$/.test(f)).join('');

  switch (program) {
    case 'git': {
      const dir = vals(seg, '-C')[0];
      if (dir) seg.cwd = joinCwd(seg.cwd, dir);
      if (a === 'push') {
        if (has(seg, '-n')) seg.inert = true;
        const refs = seg.positionals.slice(1);
        if (has(seg, '--force', '-f', '--force-with-lease', '--delete', '-d', '--mirror', '--prune') || refs.some((r) => r.startsWith('+') || r.startsWith(':'))) seg.effect = 'destroy';
      } else if (a === 'branch' || a === 'tag') {
        if (has(seg, '-D', '-d', '--delete')) seg.effect = 'destroy';
        else if (seg.positionals.length === 0 || has(seg, '-l', '--list', '--contains', '--points-at', '--merged', '--no-merged', '--show-current')) seg.effect = 'read';
      } else if (a === 'remote' && seg.positionals.length === 0) seg.effect = 'read';
      else if (a === 'config' && (has(seg, '--get', '--get-all', '--get-regexp', '--list', '-l') || (seg.positionals.length < 2 && !has(seg, '--unset', '--unset-all', '--add', '-e', '--edit')))) seg.effect = 'read';
      else if (a === 'reset' && has(seg, '--hard')) seg.effect = 'destroy';
      else if (a === 'reset') seg.effect = 'change';
      else if (a === 'clean' && (has(seg, '-n', '--dry-run') || /n/.test(short))) seg.inert = true;
      else if ((a === 'add' || a === 'rm' || a === 'mv') && has(seg, '-n')) seg.inert = true;
      else if (a === 'reflog' && seg.subcommand.length === 1) seg.effect = 'read';
      return;
    }
    case 'gh': {
      if (a !== 'api') return;
      const method = (vals(seg, '-X', '--method')[0] ?? '').toUpperCase();
      const fields = has(seg, '-f', '-F', '--field', '--raw-field', '--input');
      if (method === 'DELETE') seg.effect = 'destroy';
      else if (method && method !== 'GET' && method !== 'HEAD') seg.effect = 'change';
      else if (words.includes('graphql')) seg.effect = args.some((t) => /\bmutation\b/.test(t.text)) ? 'change' : 'read';
      else seg.effect = fields && !method ? 'change' : 'read';
      return;
    }
    case 'docker': {
      const at = a === 'compose' ? words[1] : a === 'container' ? words[1] : words[0];
      if (at === 'exec' || at === 'run') {
        const { target, command } = carriedCommand(args, at, DOCKER_VALUE, 1);
        seg.subcommand = a === 'compose' ? ['compose', at] : [at];
        seg.positionals = target ? [target] : [];
        seg.scope = 'local';
        inner(ctx, index, command || (lexed.heredoc ?? ''), at === 'run' ? 'run' : 'unknown');
      }
      const host = vals(seg, '-H', '--host')[0];
      if (host || vals(seg, '--context').some((c) => !/^(?:default|desktop-.*|orbstack|colima|rootless)$/.test(c))) {
        seg.scope = 'remote';
        if (host) seg.hosts.push(lc(host.replace(/^[a-z]+:\/\//, '').replace(/^.*@/, '').replace(/[:/].*$/, '')));
      }
      return;
    }
    case 'kubectl': {
      if (words[0] === 'exec') {
        const { target, command } = carriedCommand(args, 'exec', new Set('-n --namespace -c --container --context --kubeconfig -f --cluster'.split(' ')), 1);
        seg.subcommand = ['exec'];
        seg.positionals = target ? [target] : [];
        inner(ctx, index, command, 'unknown');
        return;
      }
      if (a === 'config' && (b === 'use-context' || b === 'use' || b === 'set-context')) seg.effect = 'change';
      if (words[0] === 'rollout' && !b) seg.effect = 'read';
      if (words[0] === 'cp' && /^[\w.-]+(?:\/[\w.-]+)?:/.test(seg.positionals[0] ?? '')) seg.effect = 'read';
      return;
    }
    case 'terraform': case 'terragrunt': {
      const dir = vals(seg, '-chdir', '--terragrunt-working-dir', '--working-dir')[0];
      if (dir) seg.cwd = joinCwd(seg.cwd, dir);
      if ((a === 'apply') && has(seg, '-destroy')) seg.effect = 'destroy';
      return;
    }
    case 'aws': {
      if (a === 's3' && (b === 'cp' || b === 'mv' || b === 'sync')) {
        const dest = seg.positionals[seg.positionals.length - 1] ?? '';
        const src = seg.positionals[0] ?? '';
        if (b === 'sync' && has(seg, '--delete') && dest.startsWith('s3://')) seg.effect = 'destroy';
        else if (!dest.startsWith('s3://')) seg.effect = b === 'mv' && src.startsWith('s3://') ? 'destroy' : 'read';
      }
      if (a === 'ecs' && words[1] === 'execute-command') inner(ctx, index, vals(seg, '--command')[0] ?? '', 'unknown');
      if (vals(seg, '--endpoint-url').some((u) => urlHosts(u).every(isLocalHost) && urlHosts(u).length > 0)) seg.scope = 'local';
      if (words[1] === 'wait' || words[0] === 'help') seg.effect = 'read';
      return;
    }
    case 'gsutil': case 'gcloud': {
      const copy = program === 'gsutil' ? a : a === 'storage' ? words[1] : null;
      if (copy === 'cp' || copy === 'rsync' || copy === 'mv') {
        const ops = program === 'gsutil' ? seg.positionals : words.slice(2);
        const dest = ops[ops.length - 1] ?? '';
        if (!dest.startsWith('gs://')) seg.effect = copy === 'mv' ? 'destroy' : 'read';
        else if (copy === 'rsync' && /d/.test(short)) seg.effect = 'destroy';
        else seg.effect = 'change';
      }
      if (copy === 'cat' || copy === 'ls' || copy === 'du') seg.effect = 'read';
      if (program === 'gcloud' && a === 'composer' && words[1] === 'environments' && words[2] === 'run') {
        // The words after the environment are an Airflow command.
        const verb = lc(words[5] ?? '');
        seg.effect = /^(?:list|state|show|report|next|details|info|version)/.test(verb) || /^(?:version|info|cheat-sheet)$/.test(words[4] ?? '') ? 'read' : /^(?:delete|clear)$/.test(verb) ? 'destroy' : 'change';
        seg.positionals = words.slice(3);
      }
      if (program === 'gcloud' && words.includes('ssh')) {
        const command = vals(seg, '--command')[0] ?? quoteJoin(seg.tail ?? []);
        inner(ctx, index, command, 'unknown');
      }
      return;
    }
    case 'bq':
      if (a === 'query') {
        const sql = seg.positionals.join(' ') || lexed.heredoc || '';
        seg.sql = sql || null;
        seg.effect = sql ? gradeSql(sql) : 'change';
        if (seg.effect === 'read' && has(seg, '--destination_table', '--replace')) seg.effect = 'change';
        if (has(seg, '--dry_run')) seg.inert = true;
      } else if (a === 'extract') seg.effect = 'change';
      return;
    case 'heroku': {
      if (words[0] === 'run' || words[0] === 'run:detached') {
        const { command } = carriedCommand(args, words[0]!, new Set('-a --app -s --size -r --remote -e --env --type --exit-code'.split(' ')), 0);
        seg.subcommand = ['run'];
        seg.positionals = [];
        inner(ctx, index, command, 'unknown');
        return;
      }
      if (words[0] === 'redis:cli') seg.effect = lexed.heredoc ? gradeRedis(lexed.heredoc) : 'unknown';
      if (words[0] === 'pg:psql' || words[0] === 'psql') {
        const sql = vals(seg, '-c', '--command')[0] ?? lexed.heredoc;
        seg.sql = sql ?? null;
        seg.effect = sql ? gradeSql(sql) : lexed.inputs.length > 0 ? 'change' : 'unknown';
      }
      return;
    }
    case 'fly': {
      const command = vals(seg, '-C', '--command')[0];
      if ((words[0] === 'ssh' && words[1] === 'console') || words[0] === 'console' || (words[0] === 'machine' && words[1] === 'exec')) inner(ctx, index, command ?? (words[0] === 'machine' ? words.slice(3).join(' ') : ''), 'unknown');
      return;
    }
    case 'kamal': {
      if (words[1] === 'exec') {
        const skip = words[0] === 'accessory' ? 3 : 2;
        const { command } = carriedCommand(args, 'exec', new Set('-d --destination -h --hosts -r --roles -c --config-file --version -e --env'.split(' ')), skip - 2);
        seg.subcommand = [words[0]!, 'exec'];
        seg.positionals = words.slice(2, skip);
        inner(ctx, index, command, 'unknown');
      }
      return;
    }
    case 'railway':
      if (words[0] === 'run') inner(ctx, index, carriedCommand(args, 'run', new Set('-s --service -e --environment -p --project'.split(' ')), 0).command, 'run');
      return;
    case 'eb':
      if (words[0] === 'ssh') inner(ctx, index, vals(seg, '-c', '--command')[0] ?? '', 'unknown');
      return;
    case 'ansible': {
      const command = vals(seg, '-a', '--args')[0];
      const mod = vals(seg, '-m', '--module-name')[0] ?? 'command';
      if (/^(?:ping|setup|debug|stat|gather_facts)$/.test(mod)) seg.effect = 'read';
      else if (command && /^(?:command|shell|raw)$/.test(mod)) inner(ctx, index, command, 'change');
      return;
    }
    case 'supabase':
      if (has(seg, '--linked', '--db-url', '--project-ref') && (a === 'db' || a === 'migration')) seg.scope = 'remote';
      if (has(seg, '--local')) seg.scope = 'local';
      return;
    case 'wrangler': {
      if (a === 'd1' || a === 'kv' || a === 'r2' || a?.startsWith('kv:')) {
        if (has(seg, '--local') || (a === 'd1' && !has(seg, '--remote'))) seg.scope = 'local';
        if (a === 'd1' && b === 'execute') {
          const sql = vals(seg, '--command')[0];
          seg.sql = sql ?? null;
          if (sql) seg.effect = gradeSql(sql);
        }
      }
      return;
    }
    case 'vercel':
      if (seg.subcommand.length === 0 && seg.effect === 'unknown') seg.effect = 'deploy';
      return;
    case 'cargo':
      if (words[0] === 'run' || words[0] === 'r') { runScript(seg, vals(seg, '--bin', '--example', '-p', '--package')[0] ?? 'cargo-run', (seg.tail ?? []).map((text) => ({ text, quoted: /\s/.test(text), subs: [] }))); seg.subcommand = ['run']; }
      return;
    case 'go':
      if (words[0] === 'run') { runScript(seg, words[1] ?? '.', words.slice(2).map((text) => ({ text, quoted: /\s/.test(text), subs: [] }))); seg.subcommand = ['run']; }
      return;
    case 'dotnet':
      if (words[0] === 'run' || words[0] === 'watch') { runScript(seg, vals(seg, '--project')[0] ?? 'dotnet-run', (seg.tail ?? []).map((text) => ({ text, quoted: /\s/.test(text), subs: [] }))); seg.subcommand = ['run']; }
      return;
    case 'vagrant':
      if (words[0] === 'ssh') inner(ctx, index, vals(seg, '-c')[0] ?? '', 'unknown');
      seg.scope = 'local';
      return;
    case 'wsl': case 'multipass': case 'limactl': case 'devcontainer': {
      seg.scope = 'local';
      const command = seg.tail ? quoteJoin(seg.tail) : program === 'wsl' ? quoteJoin(words) : quoteJoin(words.slice(2));
      if (command && (program === 'wsl' || words[0] === 'exec' || words[0] === 'shell')) inner(ctx, index, command, 'unknown');
      return;
    }
    default:
      return;
  }
}

// ── the whole command ───────────────────────────────────────────────────────

function analyzeInto(ctx: Ctx, command: string, parent: number | null, startCwd: string | null): number[] {
  const lexed = lex(command);
  let cwd = startCwd;
  const saved: Array<string | null> = [];
  const own: number[] = [];
  let pipedFrom: number | null = null;
  for (const part of lexed) {
    if (ctx.segments.length >= MAX_SEGMENTS) break;
    for (let k = 0; k < part.opens; k += 1) saved.push(cwd);
    // Substitutions run before the command that uses them.
    const feeders: number[] = [];
    if (ctx.depth < MAX_DEPTH) {
      for (const tok of part.toks) {
        for (const sub of tok.subs) {
          const made = analyzeInto({ segments: ctx.segments, depth: ctx.depth + 1 }, sub, parent, cwd);
          const last = made[made.length - 1];
          if (last !== undefined) feeders.push(last);
        }
      }
    }
    const at = readCommand(ctx, part.toks, part, cwd, parent);
    if (at != null) {
      own.push(at);
      const seg = ctx.segments[at]!;
      for (const f of feeders) if (ctx.segments[f]!.output_to == null) ctx.segments[f]!.output_to = at;
      if (pipedFrom != null) {
        const from = ctx.segments[pipedFrom]!;
        from.pipes_to = seg.program;
        from.output_to = at;
        fedByPipe(from, seg);
      }
      if ((seg.program === 'cd' || seg.program === 'pushd' || seg.program === 'set-location') && seg.positionals[0] !== undefined) cwd = joinCwd(cwd, seg.positionals[0]);
      else if (seg.program === 'cd' && seg.positionals.length === 0) cwd = '~';
      else if (seg.program === 'popd') cwd = null;
      pipedFrom = part.op === '|' ? at : null;
    } else if (part.op !== '|') pipedFrom = null;
    for (let k = 0; k < part.closes; k += 1) if (saved.length > 0) cwd = saved.pop() ?? null;
  }
  return own;
}

/** `echo "DROP TABLE x" | psql …`: the statement arrives through the pipe. */
function fedByPipe(from: Draft, to: Draft): void {
  if (!DB_CLIENTS.has(to.program) || to.sql != null || to.effect !== 'unknown') return;
  if (to.program === 'redis-cli') to.effect = from.program === 'echo' || from.program === 'printf' ? gradeRedis(from.positionals.join('\n')) : 'change';
  else if (from.program === 'echo' || from.program === 'printf') {
    to.sql = from.positionals.join(' ');
    to.effect = gradeSql(to.sql);
  } else to.effect = 'change';
}

export function analyzeCommand(command: string): CommandAnalysis {
  const ctx: Ctx = { segments: [], depth: 0 };
  const text = typeof command === 'string' ? command.slice(0, MAX_LENGTH) : '';
  if (text.trim()) {
    try {
      analyzeInto(ctx, text, null, null);
    } catch {
      // Unreadable text is an empty analysis, never an exception in the guard path.
    }
  }
  return { segments: ctx.segments.map(({ tail: _tail, ...seg }) => seg) };
}
