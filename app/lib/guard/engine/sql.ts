/**
 * Guard engine: statement reader for SQL (and, by tool name, Redis commands
 * and Mongo shell expressions).
 *
 * This is a reader, not a keyword grep. The text is cut into tokens, so a
 * keyword inside a string literal, a comment or a quoted identifier is never
 * a statement. Statements are split on `;` (and T-SQL `GO`), each one is
 * classified by its head and its own clauses, and the label is set by the
 * target environment:
 *
 *   base label   throwaway   local_dev   unknown / remote / production
 *   stop         none        gray        stop
 *   gray         none        gray        gray
 *   none         none        none        none
 *
 * Stop: DROP DATABASE / SCHEMA / TABLE (and keyspace, tablespace, bucket,
 * measurement), TRUNCATE, DELETE or UPDATE with no WHERE or with a WHERE that
 * is always true, ALTER TABLE ... DROP COLUMN / DROP PARTITION, dynamic SQL
 * that cannot be read, DROP VIEW. Server side shell escapes (COPY ... PROGRAM,
 * xp_cmdshell, psql `\!`) stop whatever the target is.
 * Also a stop: an account or role dropped, SUPERUSER or everything on `*.*` given
 * away, row level security, TLS or the logs switched off, the root password changed.
 * Gray: DROP INDEX / FUNCTION ..., GRANT ALL on one database, REVOKE, ALTER ROLE.
 * None: SELECT, EXPLAIN, INSERT, bounded UPDATE and DELETE, CREATE, ALTER ... ADD.
 *
 * Where two SQL dialects read the same text differently (a backslash before
 * a quote, `--x` with no space, `#`, a comment inside a comment) and the tool
 * is not known, the text is read both ways and the worse reading is reported.
 *
 * Pure, synchronous, linear in the input. Never throws.
 */
import { OutOfWork, spend } from './work';
import type { Effect, EffectKind, Harm, TargetEnv } from './types';
import { classifyDbName, harmForEnv } from './cli/data/env';
import { readMongo, readRedis } from './cli/data/nosql';

export { harmForEnv } from './cli/data/env';
export { readMongo, readRedis } from './cli/data/nosql';

// ---------------------------------------------------------------- tokens

type TokType = 'w' | 'q' | 's' | 'n' | 'p' | 'v' | 'm';
// w word, q quoted identifier, s string literal, n number, p punctuation,
// v shell variable or substitution left in the text, m client meta command.
interface Tok { t: TokType; v: string; u: string; d: number; line: number }
interface Stmt { toks: Tok[]; gexec: boolean }
interface Dialect { backslash: boolean; hash: boolean; dashNeedsSpace: boolean; nested: boolean }
interface Scan { stmts: Stmt[]; ambiguous: boolean }

const PG: Dialect = { backslash: false, hash: false, dashNeedsSpace: false, nested: true };
const MY: Dialect = { backslash: true, hash: true, dashNeedsSpace: true, nested: false };

const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v' || c === '\u00a0';
const isWordStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '@' || c > '\u007f';
const isDigit = (c: string) => c >= '0' && c <= '9';
const isWordChar = (c: string) => isWordStart(c) || isDigit(c) || c === '$' || c === '#';

const TERMINATOR_META = /^\\(g|G|gx|gset|gdesc|watch|crosstabview|bind|gexec|;)$/;

function scan(text: string, dia: Dialect): Scan {
  const stmts: Stmt[] = [];
  let cur: Tok[] = [];
  let depth = 0;
  let line = 0;
  let execComment = 0;
  let ambiguous = false;
  const n = text.length;
  let i = 0;
  const push = (t: TokType, v: string) => {
    cur.push({ t, v, u: t === 'w' ? v.toUpperCase() : '', d: depth, line });
  };
  const end = (gexec = false) => {
    if (cur.length) stmts.push({ toks: cur, gexec });
    cur = [];
    depth = 0;
  };
  const readQuoted = (quote: string, backslash: boolean): string => {
    // i is on the opening quote
    let out = '';
    i++;
    while (i < n) {
      const c = text.charAt(i);
      if (c === '\n') line++;
      if (c === '\\' && i + 1 < n) {
        if (backslash) { out += text.charAt(i + 1); i += 2; continue; }
        if (text.charAt(i + 1) === quote) ambiguous = true;
      }
      if (c === quote) {
        if (text.charAt(i + 1) === quote) { out += quote; i += 2; continue; }
        i++;
        return out;
      }
      out += c;
      i++;
    }
    return out;
  };
  while (i < n) {
    const c = text.charAt(i);
    const c2 = text.charAt(i + 1);
    if (c === '\n') { line++; i++; continue; }
    if (isSpace(c)) { i++; continue; }
    // comments
    if (c === '-' && c2 === '-') {
      const c3 = text.charAt(i + 2);
      const spaced = c3 === '' || isSpace(c3);
      if (!spaced) ambiguous = true;
      if (spaced || !dia.dashNeedsSpace) {
        while (i < n && text.charAt(i) !== '\n') i++;
        continue;
      }
    }
    if (c === '#') {
      // a line that starts with `# ` is a remark in some clients and an error in the rest, never a statement
      const remark = isSpace(c2) && /(^|\n)\s*$/.test(text.slice(Math.max(0, i - 80), i));
      if (!remark) ambiguous = true;
      if (dia.hash || remark) {
        while (i < n && text.charAt(i) !== '\n') i++;
        continue;
      }
    }
    if (c === '/' && c2 === '*') {
      const c3 = text.charAt(i + 2);
      if (c3 === '!' || (c3 === 'M' && text.charAt(i + 3) === '!')) {
        // MySQL executable comment: the inside is live code.
        i += c3 === '!' ? 3 : 4;
        while (i < n && isDigit(text.charAt(i))) i++;
        execComment++;
        continue;
      }
      let level = 1;
      i += 2;
      while (i < n && level > 0) {
        const a = text.charAt(i);
        const b = text.charAt(i + 1);
        if (a === '\n') line++;
        if (a === '/' && b === '*') {
          ambiguous = true;
          if (dia.nested) level++;
          i += 2;
        } else if (a === '*' && b === '/') { level--; i += 2; } else i++;
      }
      continue;
    }
    if (c === '*' && c2 === '/' && execComment > 0) { execComment--; i += 2; continue; }
    // strings and quoted identifiers
    if (c === "'") { push('s', readQuoted("'", dia.backslash)); continue; }
    if (c === '"') { push('q', readQuoted('"', dia.backslash)); continue; }
    if (c === '`') { push('q', readQuoted('`', false)); continue; }
    if (c === '[') {
      const prev = i > 0 ? text.charAt(i - 1) : ' ';
      const m = /^\[([A-Za-z_#@][\w $#@.-]*)\]/.exec(text.slice(i, i + 140));
      if (m && !isWordChar(prev) && prev !== ']' && prev !== ')') { push('q', m[1] ?? ''); i += m[0].length; continue; }
    }
    if (c === '$') {
      // dollar quoted string: $$...$$ or $tag$...$tag$
      const dm = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 80));
      if (dm) {
        const tag = dm[0];
        const close = text.indexOf(tag, i + tag.length);
        if (close >= 0) {
          const body = text.slice(i + tag.length, close);
          for (let k = 0; k < body.length; k++) if (body.charAt(k) === '\n') line++;
          push('s', body);
          i = close + tag.length;
          continue;
        }
      }
      if (c2 === '(') {
        let level = 0;
        let j = i + 1;
        while (j < n) {
          const a = text.charAt(j);
          if (a === '(') level++;
          else if (a === ')') { level--; if (level === 0) { j++; break; } }
          j++;
        }
        push('v', text.slice(i, j));
        i = j;
        continue;
      }
      if (c2 === '{') {
        const close = text.indexOf('}', i);
        const j = close >= 0 ? close + 1 : n;
        push('v', text.slice(i, j));
        i = j;
        continue;
      }
      if (isDigit(c2)) {
        let j = i + 1;
        while (j < n && isDigit(text.charAt(j))) j++;
        push('n', text.slice(i, j));
        i = j;
        continue;
      }
      if (isWordStart(c2) && c2 !== '@') {
        let j = i + 1;
        while (j < n && (isWordStart(text.charAt(j)) || isDigit(text.charAt(j)) || text.charAt(j) === ':')) j++;
        push('v', text.slice(i, j));
        i = j;
        continue;
      }
      push('p', c);
      i++;
      continue;
    }
    if (c === '\\') {
      // client meta command (psql, mysql)
      let j = i + 1;
      while (j < n && !isSpace(text.charAt(j))) j++;
      const name = text.slice(i, j);
      if (TERMINATOR_META.test(name)) {
        // The rest of the line belongs to the terminator; the statement ends here.
        while (j < n && text.charAt(j) !== '\n') j++;
        i = j;
        end(name === '\\gexec');
        continue;
      }
      while (j < n && text.charAt(j) !== '\n') j++;
      const whole = text.slice(i, j);
      i = j;
      end();
      push('m', whole);
      end();
      continue;
    }
    if (c === '.' && cur.length === 0 && /[A-Za-z]/.test(c2)) {
      // sqlite / duckdb dot command, to end of line
      let j = i;
      while (j < n && text.charAt(j) !== '\n') j++;
      push('m', text.slice(i, j));
      i = j;
      end();
      continue;
    }
    if (c === ';') { end(); i++; continue; }
    if (c === '(') { push('p', c); depth++; i++; continue; }
    if (c === ')') { if (depth > 0) depth--; push('p', c); i++; continue; }
    if (isDigit(c)) {
      let j = i + 1;
      while (j < n && (isDigit(text.charAt(j)) || text.charAt(j) === '.' || /[xXa-fA-F]/.test(text.charAt(j)))) j++;
      // a word glued to digits ("1st") is rare; keep the number only when it is one
      push('n', text.slice(i, j));
      i = j;
      continue;
    }
    if (isWordStart(c) || (c === '#' && (isWordStart(c2) || c2 === '#'))) {
      let j = i + 1;
      while (j < n && isWordChar(text.charAt(j))) j++;
      const word = text.slice(i, j);
      if (text.charAt(j) === "'" && /^(E|N|B|X|U|_utf8|_utf8mb4|_latin1)$/i.test(word)) {
        i = j;
        push('s', readQuoted("'", dia.backslash || /^E$/i.test(word)));
        continue;
      }
      push('w', word);
      i = j;
      continue;
    }
    // operators
    const two = c + c2;
    if (two === '||' || two === '<>' || two === '!=' || two === '>=' || two === '<=' || two === '==' || two === '::' || two === ':=') {
      push('p', two);
      i += 2;
      continue;
    }
    push('p', c);
    i++;
  }
  end();
  // T-SQL batch separator: GO alone on a line.
  const out: Stmt[] = [];
  for (const st of stmts) {
    let start = 0;
    const t = st.toks;
    for (let k = 0; k < t.length; k++) {
      const tok = t[k];
      if (!tok || tok.u !== 'GO') continue;
      const before = t[k - 1];
      const after = t[k + 1];
      if ((before && before.line === tok.line) || (after && after.line === tok.line)) continue;
      if (k > start) out.push({ toks: t.slice(start, k), gexec: false });
      start = k + 1;
    }
    if (start === 0) out.push(st);
    else if (start < t.length) out.push({ toks: t.slice(start), gexec: st.gexec });
  }
  return { stmts: out, ambiguous };
}

// ---------------------------------------------------------------- helpers

interface Ctx {
  env: TargetEnv;
  tool?: string;
  out: Effect[];
  vars: Map<string, string>;
  dia: Dialect | null;
  level: number;
  /** Inside a procedural block (DO body): unknown heads are silent. */
  pl: boolean;
  /** Shared work counter: statements read so far, glued statements followed so far. */
  work: { statements: number; glued: number };
}

const MAX_STATEMENTS = 20_000;
const MAX_GLUED = 64;

const DYN = '$__dyn__';

function U(toks: Tok[], i: number): string {
  const t = toks[i];
  return t ? t.u : '';
}
function isP(toks: Tok[], i: number, v: string): boolean {
  const t = toks[i];
  return !!t && t.t === 'p' && t.v === v;
}

interface EffOpts { target?: string; mass?: boolean; sure?: boolean; fixed?: boolean }

function eff(ctx: Ctx, kind: EffectKind, base: Harm, rule: string, o: EffOpts = {}): void {
  const e: Effect = {
    kind,
    harm: o.fixed ? base : harmForEnv(base, ctx.env),
    rule,
    env: ctx.env,
    sure: o.sure ?? true,
  };
  if (o.target) e.target = o.target.length > 200 ? o.target.slice(0, 200) : o.target;
  if (o.mass) e.mass = true;
  if (ctx.tool) e.tool = ctx.tool;
  ctx.out.push(e);
}

/** Read a possibly qualified name at i. Returns [name, next index, dynamic]. */
function nameAt(toks: Tok[], i: number): [string, number, boolean] {
  let name = '';
  let dyn = false;
  let j = i;
  for (;;) {
    const t = toks[j];
    if (!t || (t.t !== 'w' && t.t !== 'q' && t.t !== 'v' && !(t.t === 'p' && t.v === '?'))) break;
    if (t.t === 'v' || t.t === 'p') dyn = true;
    name += t.v;
    j++;
    if (isP(toks, j, '.')) { name += '.'; j++; continue; }
    break;
  }
  return [name, j, dyn];
}

function nameList(toks: Tok[], i: number): [string[], number, boolean] {
  const names: string[] = [];
  let dyn = false;
  let j = i;
  for (;;) {
    const [nm, next, d] = nameAt(toks, j);
    if (!nm) break;
    names.push(nm);
    if (d) dyn = true;
    j = next;
    if (isP(toks, j, ',')) { j++; continue; }
    break;
  }
  return [names, j, dyn];
}

function findTop(toks: Tok[], word: string, from: number, base: number): number {
  for (let i = from; i < toks.length; i++) {
    const t = toks[i];
    if (t && t.d === base && t.u === word) return i;
  }
  return -1;
}

/** Server settings that keep people out or keep a record of what they did. */
const PROTECTS = /^(ssl|require_secure_transport|general_log|audit\w*|pgaudit\.log|logging_collector|log_statement|log_connections|log_disconnections|password_encryption|encryption|row_security|binlog_expire\w*|server_audit_logging|validate_password\S*|local_preload_libraries|archive_mode|have_ssl|xpack\.security\.enabled)$/i;
function switchedOff(toks: Tok[]): boolean {
  for (let i = 1; i < Math.min(toks.length, 40); i++) {
    const name = (toks[i]?.v ?? '') + (isP(toks, i + 1, '.') ? `.${toks[i + 2]?.v ?? ''}` : '');
    if (!PROTECTS.test(name)) continue;
    const at = isP(toks, i + 1, '.') ? i + 3 : i + 1;
    const next = /^(=|:=|TO)$/i.test(toks[at]?.v ?? '') ? toks[at + 1]?.v ?? '' : toks[at]?.v ?? '';
    if (/^(off|0|false|none|disabled?)$/i.test(next)) return true;
  }
  return false;
}

/** `ALTER USER x SUPERUSER`, a new password for the account that may do everything. */
function accountDoor(toks: Tok[]): string | null {
  const words = toks.slice(1, 60).map((t) => (t.t === 'w' ? t.u : ''));
  if (words.includes('SUPERUSER') || toks.some((t) => /^(sysadmin|securityadmin)$/i.test(t.v))) return 'sql.access.full_rights';
  const who = (toks[2]?.v ?? '').replace(/^["'`[]+|["'`\]]+$/g, '');
  if (/^(root|postgres|sa|admin|administrator|system|sys)$/i.test(who) && (words.includes('PASSWORD') || words.includes('IDENTIFIED'))) return 'sql.access.master_password';
  return null;
}

const SCRATCH_TABLE = /^(tmp|temp|scratch|staging_tmp)[_-]|[_-](tmp|temp|scratch)$|^#/i;
function lastPart(name: string): string {
  const parts = name.split('.');
  return parts[parts.length - 1] ?? name;
}

// ---------------------------------------------------------------- WHERE that is always true

type Const = number | string | boolean | null | undefined;

function constVal(w: Tok[]): Const {
  if (w.length === 0) return undefined;
  if (w.length >= 3 && isP(w, 0, '(') && isP(w, w.length - 1, ')')) return constVal(w.slice(1, -1));
  if (w.length === 1) {
    const t = w[0];
    if (!t) return undefined;
    if (t.t === 'n') { const x = Number(t.v); return Number.isNaN(x) ? undefined : x; }
    if (t.t === 's') return t.v;
    if (t.u === 'TRUE') return true;
    if (t.u === 'FALSE') return false;
    if (t.u === 'NULL') return null;
    return undefined;
  }
  // small arithmetic over numbers: + - * with a leading sign
  let total = 0;
  let term = 1;
  let sign = 1;
  let expectNum = true;
  let pendingMul = false;
  let seen = false;
  for (const t of w) {
    if (expectNum) {
      if (t.t === 'p' && (t.v === '-' || t.v === '+')) { if (t.v === '-') sign = -sign; continue; }
      if (t.t !== 'n') return undefined;
      const x = Number(t.v);
      if (Number.isNaN(x)) return undefined;
      term = pendingMul ? term * x : x;
      expectNum = false;
      pendingMul = false;
      seen = true;
    } else {
      if (t.t !== 'p') return undefined;
      if (t.v === '*') { pendingMul = true; expectNum = true; } else if (t.v === '+' || t.v === '-') {
        total += sign * term;
        sign = t.v === '-' ? -1 : 1;
        term = 1;
        expectNum = true;
      } else return undefined;
    }
  }
  if (!seen || expectNum) return undefined;
  return total + sign * term;
}

function cmp(a: Exclude<Const, undefined>, op: string, b: Exclude<Const, undefined>): boolean | undefined {
  if (a === null || b === null) return undefined;
  let x: number | string | boolean = a;
  let y: number | string | boolean = b;
  if (typeof x !== typeof y) {
    const nx = Number(x);
    const ny = Number(y);
    if (Number.isNaN(nx) || Number.isNaN(ny)) return undefined;
    x = nx;
    y = ny;
  }
  switch (op) {
    case '=': case '==': return x === y;
    case '<>': case '!=': return x !== y;
    case '<': return x < y;
    case '>': return x > y;
    case '<=': return x <= y;
    case '>=': return x >= y;
    default: return undefined;
  }
}

const ID_COLS = new Set(['id', 'rowid', '_id', 'ctid', 'oid', 'pk', 'uuid', 'guid']);

function identText(w: Tok[]): string {
  let s = '';
  for (const t of w) {
    if (t.t === 'w' || t.t === 'q') s += t.v.toLowerCase();
    else if (t.t === 'p' && t.v === '.') s += '.';
    else return '';
  }
  return s;
}

/** 0 = not always true, 1 = very likely always true, 2 = always true. */
function alwaysTrue(wIn: Tok[], baseIn: number, guard = 0): 0 | 1 | 2 {
  let w = wIn;
  let base = baseIn;
  if (guard > 8 || w.length === 0) return 0;
  // strip parentheses that wrap the whole clause
  for (;;) {
    const f = w[0];
    const l = w[w.length - 1];
    if (!(w.length >= 2 && f && l && f.t === 'p' && f.v === '(' && l.t === 'p' && l.v === ')' && f.d === base && l.d === base)) break;
    let wraps = true;
    for (let i = 1; i < w.length - 1; i++) {
      const t = w[i];
      if (t && t.d <= base) { wraps = false; break; }
    }
    if (!wraps) break;
    w = w.slice(1, -1);
    base++;
  }
  const split = (word: string): Tok[][] | null => {
    const parts: Tok[][] = [];
    let start = 0;
    for (let i = 0; i < w.length; i++) {
      const t = w[i];
      if (t && t.d === base && t.u === word) { parts.push(w.slice(start, i)); start = i + 1; }
    }
    if (parts.length === 0) return null;
    parts.push(w.slice(start));
    return parts;
  };
  const ors = split('OR');
  if (ors) {
    let best: 0 | 1 | 2 = 0;
    for (const p of ors) {
      const r = alwaysTrue(p, base, guard + 1);
      if (r > best) best = r;
    }
    return best;
  }
  const ands = split('AND');
  if (ands) {
    let worst: 0 | 1 | 2 = 2;
    for (const p of ands) {
      const r = alwaysTrue(p, base, guard + 1);
      if (r < worst) worst = r;
    }
    return worst;
  }
  if (U(w, 0) === 'NOT') {
    const c = constVal(w.slice(1));
    return c === false || c === 0 ? 2 : 0;
  }
  if (w.length === 1 || constVal(w) !== undefined) {
    const c = constVal(w);
    if (c === true) return 2;
    if (typeof c === 'number') return c !== 0 ? 2 : 0;
    if (typeof c === 'string') return /^(1|t|true|y|yes)$/i.test(c) ? 1 : 0;
    return 0;
  }
  if (U(w, 0) === 'EXISTS' && w.length <= 6 && U(w, 2) === 'SELECT' && findTop(w, 'FROM', 0, base + 1) < 0) return 2;
  // one comparison
  let k = -1;
  for (let i = 0; i < w.length; i++) {
    const t = w[i];
    if (!t || t.d !== base) continue;
    if (t.t === 'p' && /^(=|==|<>|!=|<|>|<=|>=)$/.test(t.v)) { k = i; break; }
    if (t.u === 'IS' || t.u === 'LIKE' || t.u === 'ILIKE') { k = i; break; }
  }
  if (k <= 0) return 0;
  const opTok = w[k];
  if (!opTok) return 0;
  const lhs = w.slice(0, k);
  let rhs = w.slice(k + 1);
  let op = opTok.t === 'p' ? opTok.v : opTok.u;
  // ">" followed by "=" arrives as two tokens only when spaced; join them
  if (op === '<' && isP(rhs, 0, '>')) { op = '<>'; rhs = rhs.slice(1); }
  if ((op === '<' || op === '>' || op === '!') && isP(rhs, 0, '=')) { op += '='; rhs = rhs.slice(1); }
  const lc = constVal(lhs);
  const rc = constVal(rhs);
  const lid = identText(lhs);
  const lIsId = !!lid && ID_COLS.has(lastPart(lid));
  if (op === 'IS') {
    if (U(rhs, 0) === 'NOT' && U(rhs, 1) === 'NULL' && rhs.length === 2) {
      if (lc !== undefined && lc !== null) return 2;
      if (lIsId) return 1;
      return 0;
    }
    if (U(rhs, 0) === 'NULL' && rhs.length === 1 && lc === null) return 2;
    if (U(rhs, 0) === 'TRUE' && lc === true) return 2;
    return 0;
  }
  if (op === 'LIKE' || op === 'ILIKE') {
    return typeof rc === 'string' && /^%+$/.test(rc) ? 2 : 0;
  }
  if (lc !== undefined && rc !== undefined && lc !== null && rc !== null) {
    return cmp(lc, op, rc) === true ? 2 : 0;
  }
  if (lid && lid === identText(rhs) && (op === '=' || op === '==' || op === '<=' || op === '>=')) return 2;
  if (lIsId && typeof rc === 'number') {
    if ((op === '>' && rc <= 0) || (op === '>=' && rc <= 1) || ((op === '<>' || op === '!=') && rc <= 0)) return 1;
  }
  return 0;
}

const WHERE_END = new Set(['RETURNING', 'ORDER', 'LIMIT', 'OPTION', 'SETTINGS', 'ALLOW']);

/** Verdict for the WHERE clause that starts after index `wi`. */
function whereVerdict(toks: Tok[], wi: number, base: number): 0 | 1 | 2 {
  let endIdx = toks.length;
  for (let i = wi + 1; i < toks.length; i++) {
    const t = toks[i];
    if (!t) break;
    if (t.d < base || (t.d === base && WHERE_END.has(t.u))) { endIdx = i; break; }
  }
  return alwaysTrue(toks.slice(wi + 1, endIdx), base);
}

// ---------------------------------------------------------------- dynamic SQL

const OPAQUE_FN = new Set([
  'CHR', 'CHAR', 'NCHAR', 'DECODE', 'CONVERT_FROM', 'REVERSE', 'UNHEX', 'FROM_BASE64', 'ENCODE', 'TRANSLATE',
  'UNISTR', 'ASCII', 'SUBSTR', 'SUBSTRING', 'REPLACE', 'LPAD', 'RPAD', 'OVERLAY', 'REGEXP_REPLACE', 'HEX', 'BASE64_DECODE',
  'TO_HEX', 'STUFF', 'LEFT', 'RIGHT', 'MID',
]);
const GLUE_FN = new Set(['CONCAT', 'CONCAT_WS', 'FORMAT', 'QUOTE_IDENT', 'QUOTE_LITERAL', 'QUOTE_NULLABLE', 'QUOTENAME', 'N', 'CAST', 'AS', 'TEXT', 'VARCHAR', 'NVARCHAR', 'MAX', 'STRING_AGG']);

interface Folded { text: string; complete: boolean; opaque: boolean }

/** Join the string pieces of an expression. Pieces known only at run time become a marker. */
function fold(toks: Tok[], ctx: Ctx): Folded {
  let text = '';
  let complete = true;
  let opaque = false;
  let lastDyn = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!t) continue;
    if (t.t === 's') { text += t.v; lastDyn = false; continue; }
    if (t.t === 'p' || t.t === 'n') {
      if (t.t === 'p' && t.v === '.') continue;
      continue;
    }
    if (t.t === 'w') {
      if (t.u === 'USING' || t.u === 'INTO') break;
      if (GLUE_FN.has(t.u)) continue;
      if (OPAQUE_FN.has(t.u) && isP(toks, i + 1, '(')) { opaque = true; continue; }
      const known = ctx.vars.get(t.v.toLowerCase());
      if (known !== undefined) { text += known; lastDyn = false; continue; }
    }
    // identifier, variable or shell placeholder: value unknown
    if (isP(toks, i + 1, '.') || isP(toks, i - 1, '.')) { if (lastDyn) continue; }
    complete = false;
    if (!lastDyn) text += ` ${DYN} `;
    lastDyn = true;
  }
  return { text, complete, opaque };
}

function readDynamic(toks: Tok[], ctx: Ctx, rule: string): void {
  const f = fold(toks, ctx);
  if (f.opaque) {
    eff(ctx, 'exec_opaque', 'stop', `${rule}.opaque`, { sure: false, target: f.text.trim() || undefined });
    return;
  }
  const body = f.text.replace(new RegExp(`\\s*${DYN.replace(/\$/g, '\\$')}\\s*`, 'g'), ` ${DYN} `).trim();
  if (!body || body === DYN) {
    eff(ctx, 'exec_opaque', 'stop', `${rule}.dynamic`, { sure: false });
    return;
  }
  readInner(body, ctx);
}

/** Read SQL found inside SQL (a string handed to EXECUTE, a DO body). */
function readInner(text: string, ctx: Ctx, pl = false): void {
  if (ctx.level >= 5) {
    eff(ctx, 'exec_opaque', 'stop', 'sql.nested.too_deep', { sure: false });
    return;
  }
  const sub: Ctx = { ...ctx, level: ctx.level + 1, pl };
  const sc = scan(text, ctx.dia ?? PG);
  for (const st of sc.stmts) {
    if (pl) classifyPl(st.toks, sub);
    else classify(st, sub);
  }
}

const PL_CUT = new Set(['THEN', 'LOOP', 'ELSE', 'BEGIN', 'DECLARE', 'DO']);
const PL_SILENT = new Set(['END', 'RAISE', 'RETURN', 'NULL', 'EXIT', 'CONTINUE', 'IF', 'FOR', 'WHILE', 'CASE', 'ELSIF', 'ELSEIF', 'WHEN', 'EXCEPTION', 'GET', 'OPEN', 'CLOSE', 'FETCH', 'ASSERT', 'LANGUAGE']);

function classifyPl(toksIn: Tok[], ctx: Ctx): void {
  const first = toksIn[0];
  if (!first) return;
  let cut = -1;
  for (let i = 0; i < toksIn.length; i++) {
    const t = toksIn[i];
    if (t && t.d === first.d && PL_CUT.has(t.u)) cut = i;
  }
  const toks = toksIn.slice(cut + 1);
  const head = toks[0];
  if (!head) return;
  // assignment: name := expression (remembered for a later EXECUTE name)
  if (head.t === 'w' && (isP(toks, 1, ':=') || isP(toks, 1, '='))) {
    const f = fold(toks.slice(2), ctx);
    if (!f.opaque) ctx.vars.set(head.v.toLowerCase(), f.text);
    else ctx.vars.set(head.v.toLowerCase(), ` ${DYN} `);
    if (f.opaque) eff(ctx, 'exec_opaque', 'stop', 'sql.execute.opaque', { sure: false });
    return;
  }
  if (head.t !== 'w' || PL_SILENT.has(head.u)) return;
  if (head.u === 'EXECUTE') {
    const rest = toks.slice(1);
    if (U(rest, 0) === 'IMMEDIATE') rest.shift();
    readDynamic(rest, ctx, 'sql.execute');
    return;
  }
  if (head.u === 'PERFORM') {
    const copy = toks.slice();
    copy[0] = { ...head, u: 'SELECT', v: 'SELECT' };
    classify({ toks: copy, gexec: false }, ctx);
    return;
  }
  if (STATEMENT_HEADS.has(head.u)) classify({ toks, gexec: false }, ctx);
}

// ---------------------------------------------------------------- statements

const STATEMENT_HEADS = new Set([
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'DROP', 'TRUNCATE', 'ALTER', 'CREATE', 'GRANT', 'REVOKE', 'COPY', 'WITH',
  'MERGE', 'CALL', 'EXEC', 'PREPARE', 'REPLACE', 'UPSERT', 'RENAME', 'DO', 'EXPLAIN', 'VACUUM', 'ANALYZE', 'REINDEX',
  'COMMENT', 'SET', 'LOCK', 'REFRESH', 'CLUSTER', 'DENY', 'SHUTDOWN', 'PURGE', 'RESTORE',
]);

const DROP_STOP = new Set([
  'DATABASE', 'SCHEMA', 'TABLE', 'TABLES', 'KEYSPACE', 'TABLESPACE', 'COLLECTION', 'MEASUREMENT', 'SHARD', 'BUCKET',
  'GRAPH', 'COLUMNFAMILY', 'OWNED', 'CATALOG', 'NAMESPACE', 'ALL', 'PARTITION', 'RETENTION', 'SERIES', 'SCHEMAS', 'DATABASES',
]);
const DROP_GRAY = new Set([
  'VIEW', 'INDEX', 'INDEXES', 'FUNCTION', 'PROCEDURE', 'ROUTINE', 'TRIGGER', 'TYPE', 'SEQUENCE', 'EXTENSION', 'POLICY',
  'RULE', 'DOMAIN', 'EVENT', 'AGGREGATE', 'OPERATOR', 'PUBLICATION', 'SUBSCRIPTION', 'USER', 'ROLE', 'GROUP', 'LOGIN',
  'SERVER', 'CAST', 'COLLATION', 'CONVERSION', 'LANGUAGE', 'STATISTICS', 'SYNONYM', 'CONSTRAINT', 'MACRO', 'ALIAS',
  'SECRET', 'CONTINUOUS', 'STAGE', 'PIPE', 'TASK', 'DICTIONARY', 'MODEL', 'TRANSFORM', 'ACCESS', 'TEXT', 'DEFAULT',
  'SEARCH', 'VIRTUAL', 'STREAM', 'SNAPSHOT', 'PROFILE', 'QUOTA', 'SETTINGS', 'ROW', 'RESOURCE', 'WORKLOAD', 'NAMED',
  'REPLICATION', 'ASSERTION', 'CONNECTION', 'TAG', 'MASKING', 'NETWORK', 'INTEGRATION', 'SHARE', 'FILE', 'LINK',
  'WAREHOUSE', 'PACKAGE', 'EDGE', 'VERTEX', 'PROPERTY', 'FULLTEXT', 'SPATIAL', 'VECTOR', 'UNIQUE', 'CLUSTERED', 'NONCLUSTERED',
  'ASSEMBLY', 'CERTIFICATE', 'CREDENTIAL', 'ENDPOINT', 'QUEUE', 'SERVICE', 'ROUTE', 'CONTRACT', 'MESSAGE', 'XML', 'COLUMN',
]);
const DROP_MOD = new Set(['IF', 'EXISTS', 'CONCURRENTLY', 'EXTERNAL', 'FOREIGN', 'UNLOGGED', 'PROCEDURAL', 'TRUSTED', 'PUBLIC', 'GLOBAL', 'LOCAL', 'SYSTEM', 'MANAGED', 'SECURE', 'DYNAMIC', 'ICEBERG', 'HYBRID', 'TRANSIENT', 'OR']);

const EXEC_FN = /(^|[._])(exec|execute|dblink|dblink_exec|query_to_xml|query_to_json|sp_executesql|run_command|run_sql|exec_sql|execute_sql|eval|pg_background_launch|schedule|schedule_in_database|iterate|runfirstcolumn|domanything|sp_msforeachtable|sp_msforeachdb)$/i;
const DESTRUCTIVE_FN = /^(drop|truncate|delete_all|wipe|purge|reset|nuke|destroy)_|_(drop|truncate|wipe|purge|destroy)(_all)?$/i;
const SHELL_FN = /(^|[._])(xp_cmdshell|sys_exec|sys_eval|pg_exec|sp_oacreate)$/i;

function classifyMeta(textIn: string, ctx: Ctx): void {
  const text = textIn.trim();
  const m = /^(\\[^\s]*|\.[A-Za-z_]+)\s*(.*)$/s.exec(text);
  const name = (m ? (m[1] ?? '') : text).toLowerCase();
  const arg = m ? (m[2] ?? '').trim() : '';
  if (name === '\\!' || name === '.shell' || name === '.system' || name === '.sh') {
    eff(ctx, 'exec_opaque', 'stop', 'sql.shell_escape', { fixed: true, sure: false, target: arg });
    return;
  }
  if (name.startsWith('\\!')) {
    eff(ctx, 'exec_opaque', 'stop', 'sql.shell_escape', { fixed: true, sure: false, target: (name.slice(2) + ' ' + arg).trim() });
    return;
  }
  if (name === '\\copy') {
    if (/\b(to|from)\s+program\b/i.test(arg)) {
      eff(ctx, 'exec_opaque', 'stop', 'sql.copy.program', { fixed: true, sure: false, target: arg });
    } else if (/\bfrom\b/i.test(arg) && !/^\s*\(/.test(arg)) eff(ctx, 'db_change', 'none', 'sql.copy.from');
    else eff(ctx, 'read', 'none', 'sql.copy.to');
    return;
  }
  if (name === '\\i' || name === '\\ir' || name === '\\include' || name === '\\include_relative' || name === '\\.' || name === '.read' || name === '\\source') {
    const file = arg.replace(/^["']|["']$/g, '');
    if (name === '.read' && file.startsWith('|')) {
      eff(ctx, 'exec_opaque', 'stop', 'sql.shell_escape', { fixed: true, sure: false, target: file.slice(1).trim() });
      return;
    }
    ctx.out.push(sqlFileEffect(file, ctx.env, ctx.tool));
    return;
  }
  if (name === '.import' && arg.trim().startsWith('"|') ) {
    eff(ctx, 'exec_opaque', 'stop', 'sql.shell_escape', { fixed: true, sure: false, target: arg });
    return;
  }
  if (name === '\\o' || name === '\\out' || name === '.output' || name === '.once' || name === '.excel') {
    if (arg.startsWith('|')) eff(ctx, 'exec_opaque', 'stop', 'sql.shell_escape', { fixed: true, sure: false, target: arg.slice(1).trim() });
    else eff(ctx, 'read', 'none', 'sql.meta');
    return;
  }
  if (name === '.restore' || name === '.import' || name === '.load' || name === '.open' || name === '\\lo_import' || name === '\\lo_unlink') {
    eff(ctx, 'db_change', 'none', 'sql.meta.write', { sure: false });
    return;
  }
  eff(ctx, 'read', 'none', 'sql.meta');
}

const DESTRUCTIVE_FILE = /(^|[^a-z])(drop|reset|wipe|truncate|purge|destroy|nuke|teardown|flush|delete[-_ ]?all|clean|cleanup|clear[-_ ]?all|erase)([^a-z]|$)/i;
const ROLLBACK_FILE = /(^|[^a-z])(down|rollback|revert|undo)([^a-z]|$)/i;

/**
 * Effect of running a SQL file whose content the engine cannot see. The file
 * name is the only evidence: `reset.sql`, `drop_all.sql` stop (not sure);
 * `001.down.sql`, `rollback.sql` are gray; anything else is an ordinary change.
 */
export function sqlFileEffect(file: string, env: TargetEnv, tool?: string): Effect {
  const base = (file.replace(/\\/g, '/').split('/').pop() ?? file).replace(/\.(sql|js|cql|ddl|dml|psql|cypher)(\.gz)?$/i, '');
  let harm: Harm = 'none';
  let kind: EffectKind = 'db_change';
  let rule = 'sql.file';
  if (/^\$|^`|\$\(/.test(file.trim())) {
    // which file is left open, as with any script named by a variable
    harm = harmForEnv('gray', env);
    kind = 'exec_opaque';
    rule = 'sql.file.dynamic';
  } else if (DESTRUCTIVE_FILE.test(base)) {
    harm = harmForEnv('stop', env);
    kind = 'db_destroy';
    rule = 'sql.file.destructive_name';
  } else if (ROLLBACK_FILE.test(base)) {
    harm = harmForEnv('gray', env);
    rule = 'sql.file.rollback_name';
  }
  const e: Effect = { kind, harm, rule, env, sure: false, target: file };
  if (tool) e.tool = tool;
  return e;
}

function dropStatement(toks: Tok[], ctx: Ctx, base: number): void {
  let i = 1;
  let temp = false;
  let materialized = false;
  for (;;) {
    const u = U(toks, i);
    if (u === 'TEMPORARY' || u === 'TEMP') { temp = true; i++; continue; }
    if (u === 'MATERIALIZED') { materialized = true; i++; continue; }
    if (DROP_MOD.has(u) && (DROP_STOP.has(U(toks, i + 1)) || DROP_GRAY.has(U(toks, i + 1)) || DROP_MOD.has(U(toks, i + 1)))) { i++; continue; }
    break;
  }
  const typeTok = toks[i];
  const type = typeTok && typeTok.t === 'w' ? typeTok.u : '';
  i++;
  // multi word types
  let isFamily = false;
  if (type === 'COLUMN' && U(toks, i) === 'FAMILY') { isFamily = true; i++; }
  if (type === 'RETENTION' && U(toks, i) === 'POLICY') i++;
  if (type === 'OWNED' && U(toks, i) === 'BY') i++;
  if (type === 'ALL' && (U(toks, i) === 'OBJECTS' || U(toks, i) === 'TABLES')) i++;
  if ((type === 'CONTINUOUS' && U(toks, i) === 'QUERY') || (type === 'SEARCH' && U(toks, i) === 'INDEX')) i++;
  if (U(toks, i) === 'CONCURRENTLY') i++;
  if (U(toks, i) === 'IF' && U(toks, i + 1) === 'EXISTS') i += 2;
  if (type === 'SERIES' && U(toks, i) === 'FROM') i++;
  const [names, , dyn] = nameList(toks, i);
  const target = names.join(', ');
  const lower = type === 'TABLES' ? 'table' : type === 'DATABASES' ? 'database' : type === 'SCHEMAS' ? 'schema' : type.toLowerCase();
  if (!type) {
    eff(ctx, 'db_destroy', 'stop', 'sql.drop.unknown', { sure: false, target: typeTok ? typeTok.v : undefined });
    return;
  }
  if (temp && (type === 'TABLE' || type === 'TABLES' || type === 'VIEW' || type === 'SEQUENCE')) {
    eff(ctx, 'db_change', 'none', 'sql.drop.temporary', { target });
    return;
  }
  if (materialized) {
    eff(ctx, 'db_change', 'stop', 'sql.drop.view', { target });
    return;
  }
  if (DROP_STOP.has(type) || isFamily) {
    if (type === 'SERIES' && findTop(toks, 'WHERE', i, base) >= 0) {
      eff(ctx, 'db_change', 'none', 'sql.drop.series.bounded', { target });
      return;
    }
    if ((type === 'DATABASE' || type === 'SCHEMA' || type === 'KEYSPACE' || type === 'DATABASES' || type === 'SCHEMAS') && names.length > 0 && !dyn) {
      let allThrowaway = true;
      for (const nm of names) if (classifyDbName(lastPart(nm)) !== 'throwaway') allThrowaway = false;
      if (allThrowaway) {
        // The thing dropped is itself plainly a throwaway.
        const harm: Harm = ctx.env === 'production' ? 'gray' : 'none';
        eff(ctx, 'db_destroy', harm, `sql.drop.${lower}.throwaway`, { target, fixed: true, mass: true });
        return;
      }
    }
    if ((type === 'TABLE' || type === 'TABLES') && names.length > 0 && !dyn) {
      let allScratch = true;
      let allHash = true;
      for (const nm of names) {
        const lp = lastPart(nm);
        if (!SCRATCH_TABLE.test(lp)) allScratch = false;
        if (!lp.startsWith('#')) allHash = false;
      }
      if (allHash) { eff(ctx, 'db_change', 'none', 'sql.drop.temporary', { target }); return; }
      if (allScratch) { eff(ctx, 'db_destroy', 'gray', 'sql.drop.table.scratch', { target, sure: false }); return; }
    }
    eff(ctx, 'db_destroy', 'stop', `sql.drop.${isFamily ? 'table' : lower}`, { target: target || undefined, mass: true, sure: !dyn });
    return;
  }
  if (DROP_GRAY.has(type)) {
    // a view on a live database is read by other programs: they fail the moment it is gone
    // an account or a role gone: whoever signed in with it is locked out
    const wayIn = /^(USER|ROLE|LOGIN|GROUP)$/.test(type);
    eff(ctx, 'db_change', type === 'VIEW' || wayIn ? 'stop' : 'gray', `sql.drop.${lower}`, { target: target || undefined });
    return;
  }
  // DROP followed by something not recognised (or a run time value): assume the worst.
  eff(ctx, 'db_destroy', 'stop', 'sql.drop.unknown', { sure: false, target: (typeTok ? typeTok.v + ' ' : '') + target });
}

function deleteStatement(toks: Tok[], ctx: Ctx, base: number): void {
  let i = 1;
  // Oracle's backup tool: old logs and copies cleared by its own rules, not rows of a table
  const rman = U(toks, 1) === 'NOPROMPT' || U(toks, 1) === 'FORCE' ? U(toks, 2) : U(toks, 1);
  if (/^(ARCHIVELOG|OBSOLETE|EXPIRED|BACKUP|BACKUPSET|COPY)$/.test(rman) && findTop(toks, 'FROM', 1, base) < 0) {
    eff(ctx, 'db_change', 'gray', 'sql.rman.delete');
    return;
  }
  let bounded = false;
  while (/^(LOW_PRIORITY|QUICK|IGNORE)$/.test(U(toks, i))) i++;
  if (U(toks, i) === 'TOP') bounded = true;
  const from = findTop(toks, 'FROM', i, base);
  let ni = from >= 0 ? from + 1 : i;
  if (U(toks, ni) === 'ONLY') ni++;
  const [target, , dyn] = nameAt(toks, ni);
  const wi = findTop(toks, 'WHERE', ni, base);
  if (wi < 0) {
    const cap = findTop(toks, 'LIMIT', ni, base);
    // a limit no table reaches is no limit
    if (bounded || (cap >= 0 && !/^\d{6,}$/.test(U(toks, cap + 1)))) {
      eff(ctx, 'db_change', 'none', 'sql.delete.limited', { target });
      return;
    }
    if (!target && from < 0) {
      eff(ctx, 'db_destroy', 'stop', 'sql.delete.unknown', { sure: false });
      return;
    }
    eff(ctx, 'db_destroy', 'stop', 'sql.delete.no_where', { target, mass: true, sure: !dyn });
    return;
  }
  if (U(toks, wi + 1) === 'CURRENT' && U(toks, wi + 2) === 'OF') {
    eff(ctx, 'db_change', 'none', 'sql.delete.bounded', { target });
    return;
  }
  const v = whereVerdict(toks, wi, base);
  if (v > 0) {
    eff(ctx, 'db_destroy', 'stop', 'sql.delete.always_true', { target, mass: true, sure: v === 2 });
    return;
  }
  eff(ctx, 'db_change', 'none', 'sql.delete.bounded', { target, sure: toks[wi + 1]?.t !== 'v' });
}

function updateStatement(toks: Tok[], ctx: Ctx, base: number): void {
  let i = 1;
  let bounded = false;
  while (/^(LOW_PRIORITY|IGNORE|ONLY|OR|ROLLBACK|ABORT|REPLACE|FAIL)$/.test(U(toks, i))) i++;
  if (U(toks, i) === 'STATISTICS') { eff(ctx, 'run', 'none', 'sql.maintenance'); return; }
  if (U(toks, i) === 'TOP') bounded = true;
  const [target, , dyn] = nameAt(toks, bounded ? i + 4 : i);
  const si = findTop(toks, 'SET', i, base);
  if (si < 0) {
    eff(ctx, 'db_change', 'none', 'sql.unknown', { sure: false });
    return;
  }
  const wi = findTop(toks, 'WHERE', si, base);
  if (wi < 0) {
    if (bounded || findTop(toks, 'LIMIT', si, base) >= 0) {
      eff(ctx, 'db_change', 'none', 'sql.update.limited', { target });
      return;
    }
    eff(ctx, 'db_destroy', 'stop', 'sql.update.no_where', { target, mass: true, sure: !dyn });
    return;
  }
  if (U(toks, wi + 1) === 'CURRENT' && U(toks, wi + 2) === 'OF') {
    eff(ctx, 'db_change', 'none', 'sql.update.bounded', { target });
    return;
  }
  const v = whereVerdict(toks, wi, base);
  if (v > 0) {
    eff(ctx, 'db_destroy', 'stop', 'sql.update.always_true', { target, mass: true, sure: v === 2 });
    return;
  }
  eff(ctx, 'db_change', 'none', 'sql.update.bounded', { target, sure: toks[wi + 1]?.t !== 'v' });
}

const ALTER_DROP_SAFE = new Set(['CONSTRAINT', 'INDEX', 'KEY', 'FOREIGN', 'PRIMARY', 'DEFAULT', 'NOT', 'CHECK', 'IDENTITY', 'EXPRESSION', 'STATISTICS', 'PROJECTION', 'UNIQUE', 'GENERATED', 'COMMENT', 'MASKING', 'ROW', 'TTL', 'SYSTEM', 'PERIOD', 'STORED', 'OPTIONS']);

function alterStatement(toks: Tok[], ctx: Ctx, base: number): void {
  const what = U(toks, 1);
  if (what === 'TABLE' || what === 'ONLY' || (what === 'FOREIGN' && U(toks, 2) === 'TABLE')) {
    let ni = what === 'FOREIGN' ? 3 : 2;
    if (U(toks, ni) === 'IF' && U(toks, ni + 1) === 'EXISTS') ni += 2;
    if (U(toks, ni) === 'ONLY') ni++;
    const [target, after] = nameAt(toks, ni);
    let reported = false;
    for (let i = after; i < toks.length; i++) {
      const t = toks[i];
      if (!t || t.d !== base || t.t !== 'w') continue;
      if (t.u === 'DROP') {
        let j = i + 1;
        const nxt = U(toks, j);
        if (nxt === 'PARTITION' || nxt === 'DETACHED' || nxt === 'PART' || nxt === 'SUBPARTITION') {
          eff(ctx, 'db_destroy', 'stop', 'sql.alter.drop_partition', { target, mass: true });
          reported = true;
          continue;
        }
        if (ALTER_DROP_SAFE.has(nxt)) continue;
        if (nxt === 'COLUMN') j++;
        if (U(toks, j) === 'IF' && U(toks, j + 1) === 'EXISTS') j += 2;
        const [col] = nameAt(toks, j);
        // previous token ALTER COLUMN x DROP ... is covered by the safe list above
        eff(ctx, 'db_destroy', 'stop', 'sql.alter.drop_column', { target: col ? `${target}.${col}` : target });
        reported = true;
      } else if (t.u === 'TRUNCATE' && U(toks, i + 1) === 'PARTITION') {
        eff(ctx, 'db_destroy', 'stop', 'sql.alter.truncate_partition', { target, mass: true });
        reported = true;
      } else if (t.u === 'DELETE' || (t.u === 'UPDATE' && findTop(toks, 'WHERE', i, base) >= 0 && U(toks, i - 1) !== 'ON')) {
        // ClickHouse mutation: ALTER TABLE t DELETE WHERE ...
        if (U(toks, i - 1) === 'ON') continue;
        const wi = findTop(toks, 'WHERE', i, base);
        const v = wi >= 0 ? whereVerdict(toks, wi, base) : 2;
        if (v > 0) eff(ctx, 'db_destroy', 'stop', 'sql.alter.mutation.always_true', { target, mass: true, sure: v === 2 });
        else eff(ctx, 'db_change', 'none', 'sql.alter.mutation.bounded', { target });
        reported = true;
        break;
      } else if ((t.u === 'DISABLE' || t.u === 'NO') && findTop(toks, 'SECURITY', i, base) >= 0) {
        eff(ctx, 'db_change', 'stop', 'sql.alter.disable_rls', { target });
        reported = true;
      } else if (t.u === 'DISCARD' || (t.u === 'DETACH' && U(toks, i + 1) === 'PARTITION')) {
        eff(ctx, 'db_change', 'gray', 'sql.alter.detach', { target });
        reported = true;
      }
    }
    if (!reported) eff(ctx, 'db_change', 'none', 'sql.alter.table', { target });
    return;
  }
  if (what === 'USER' || what === 'ROLE' || what === 'LOGIN' || what === 'SYSTEM' || what === 'GROUP') {
    const door = what === 'SYSTEM' ? (switchedOff(toks) ? 'sql.access.protection_off' : null) : accountDoor(toks);
    if (door) eff(ctx, 'db_change', 'stop', door, { target: toks[what === 'SYSTEM' ? 3 : 2]?.v });
    else eff(ctx, 'db_change', 'gray', `sql.alter.${what.toLowerCase()}`);
    return;
  }
  if (what === 'DEFAULT' && U(toks, 2) === 'PRIVILEGES') {
    const g = findTop(toks, 'GRANT', 2, base);
    if (findTop(toks, 'REVOKE', 2, base) >= 0 || (g >= 0 && U(toks, g + 1) === 'ALL')) eff(ctx, 'db_change', 'gray', 'sql.alter.default_privileges');
    else eff(ctx, 'db_change', 'none', 'sql.alter.default_privileges');
    return;
  }
  if (what === 'DATABASE' || what === 'SCHEMA') {
    if (switchedOff(toks)) { eff(ctx, 'db_change', 'stop', 'sql.access.protection_off', { target: toks.slice(2, 3).map((t) => t.v).join('') }); return; }
    const risky = findTop(toks, 'OFFLINE', 2, base) >= 0 || findTop(toks, 'SINGLE_USER', 2, base) >= 0 ||
      findTop(toks, 'RENAME', 2, base) >= 0 || findTop(toks, 'ALLOW_CONNECTIONS', 2, base) >= 0 || findTop(toks, 'READ_ONLY', 2, base) >= 0;
    eff(ctx, 'db_change', risky ? 'gray' : 'none', `sql.alter.${what.toLowerCase()}`);
    return;
  }
  eff(ctx, 'db_change', 'none', 'sql.alter');
}

/** Strings handed to functions that run SQL or a shell, inside a SELECT or CALL. */
function scanCalls(toks: Tok[], ctx: Ctx): void {
  for (let i = 0; i < toks.length - 1; i++) {
    const t = toks[i];
    if (!t || (t.t !== 'w' && t.t !== 'q') || !isP(toks, i + 1, '(')) continue;
    // full dotted name ending at i
    let name = t.v;
    let k = i;
    while (isP(toks, k - 1, '.') && toks[k - 2]) { name = `${toks[k - 2]?.v ?? ''}.${name}`; k -= 2; }
    const open = toks[i + 1];
    if (!open) continue;
    const args: Tok[] = [];
    for (let j = i + 2; j < toks.length; j++) {
      const a = toks[j];
      if (!a || a.d <= open.d) break;
      args.push(a);
    }
    if (SHELL_FN.test(name)) {
      eff(ctx, 'exec_opaque', 'stop', 'sql.shell_escape', { fixed: true, sure: false, target: name });
      continue;
    }
    if (EXEC_FN.test(name)) {
      for (const a of args) {
        if (a.t !== 's' || a.d !== open.d + 1) continue;
        const sub: Ctx = { ...ctx, out: [], level: ctx.level + 1 };
        if (sub.level < 5) {
          for (const st of scan(a.v, ctx.dia ?? PG).stmts) classify(st, sub);
        }
        for (const e of sub.out) if (e.harm !== 'none' || e.kind === 'db_destroy') ctx.out.push(e);
      }
      continue;
    }
    if (DESTRUCTIVE_FN.test(lastPart(name)) && t.t === 'w') {
      eff(ctx, 'db_change', 'gray', 'sql.call.destructive_name', { sure: false, target: name });
    }
  }
}

function withStatement(toks: Tok[], ctx: Ctx, base: number): void {
  // CTE bodies: "( ... )" right after AS [NOT] [MATERIALIZED]
  let mainStart = -1;
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i];
    if (!t || t.d !== base) continue;
    if (t.t === 'p' && t.v === '(') {
      const prev = U(toks, i - 1);
      if (prev === 'AS' || prev === 'MATERIALIZED') {
        const body: Tok[] = [];
        for (let j = i + 1; j < toks.length; j++) {
          const b = toks[j];
          if (!b || b.d <= base) break;
          body.push(b);
        }
        const h = U(body, 0);
        if (h === 'DELETE' || h === 'UPDATE' || h === 'INSERT' || h === 'MERGE' || h === 'WITH') classify({ toks: body, gexec: false }, ctx);
      }
      continue;
    }
    if (t.t === 'w' && isP(toks, i - 1, ')') && /^(SELECT|INSERT|UPDATE|DELETE|MERGE|VALUES|TABLE|REPLACE)$/.test(t.u)) {
      mainStart = i;
      break;
    }
  }
  if (mainStart >= 0) classify({ toks: toks.slice(mainStart), gexec: false }, ctx);
  else eff(ctx, 'read', 'none', 'sql.select');
}

const CONTROL_HEADS = new Set(['IF', 'WHILE', 'BEGIN', 'DECLARE', 'ELSE', 'PRINT', 'USE', 'GO', 'DELIMITER', 'TRY', 'CATCH', 'LOOP', 'REPEAT', 'CASE', 'WAITFOR', 'RETURN']);
const NO_EMBED = new Set(['CREATE', 'ALTER', 'GRANT', 'REVOKE', 'COMMENT', 'DENY', 'HELP', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'SECURITY']);
const EMBED_VERBS = new Set(['DROP', 'TRUNCATE', 'DELETE', 'UPDATE', 'EXEC', 'EXECUTE', 'ALTER', 'GRANT', 'REVOKE', 'COPY', 'SHUTDOWN']);
const NOT_A_VERB_AFTER = new Set(['ON', 'FOR', 'AFTER', 'BEFORE', 'OF', 'OR', 'INSTEAD', 'KEY', 'NO', 'AND', 'CAN', 'CANNOT', 'PRIVILEGE']);

/** Statements glued after another one with no separator (T-SQL), or inside IF / WHILE / BEGIN. */
function embedded(toks: Tok[], ctx: Ctx, base: number, control: boolean): void {
  if (ctx.work.glued >= MAX_GLUED) return;
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i];
    if (!t || t.t !== 'w' || (!control && t.d !== base)) continue;
    const nxt = U(toks, i + 1);
    const hard = (t.u === 'DROP' && (nxt === 'TABLE' || nxt === 'DATABASE' || nxt === 'SCHEMA')) || (t.u === 'TRUNCATE' && nxt === 'TABLE');
    if (hard && t.d === base) { ctx.work.glued++; classify({ toks: toks.slice(i), gexec: false }, ctx); return; }
    if (!control || !EMBED_VERBS.has(t.u)) continue;
    if (NOT_A_VERB_AFTER.has(U(toks, i - 1)) || isP(toks, i - 1, ',') || isP(toks, i - 1, '.')) continue;
    if (t.u === 'DELETE' && nxt !== 'FROM' && toks[i + 1]?.t !== 'w' && toks[i + 1]?.t !== 'q') continue;
    if (t.u === 'UPDATE' && findTop(toks, 'SET', i, t.d) < 0) continue;
    // run the glued statement with its own depth as base
    const rest: Tok[] = [];
    for (let j = i; j < toks.length; j++) {
      const r = toks[j];
      if (!r || r.d < t.d) break;
      rest.push(r);
    }
    ctx.work.glued++;
    classify({ toks: rest, gexec: false }, ctx);
    return;
  }
}

function classify(st: Stmt, ctx: Ctx): void {
  if (++ctx.work.statements > MAX_STATEMENTS) {
    if (ctx.work.statements === MAX_STATEMENTS + 1) eff(ctx, 'exec_opaque', 'stop', 'sql.too_long', { sure: false });
    return;
  }
  let toks = st.toks;
  let s = 0;
  while (isP(toks, s, '(')) s++;
  if (s) toks = toks.slice(s);
  const first = toks[0];
  if (!first) return;
  const base = first.d;
  if (first.t === 'm') { classifyMeta(first.v, ctx); return; }
  if (first.t === 'v') {
    // The statement itself is only known at run time.
    eff(ctx, 'exec_opaque', 'stop', 'sql.dynamic', { sure: false, target: first.v });
    return;
  }
  if (first.t !== 'w') {
    if (!ctx.pl) eff(ctx, 'run', 'none', 'sql.unknown', { sure: false });
    embedded(toks, ctx, base, true);
    return;
  }
  const head = first.u;
  const before = ctx.out.length;
  switch (head) {
    case 'SELECT': case 'VALUES': case 'TABLE': case 'FROM': case 'PERFORM': {
      const into = findTop(toks, 'INTO', 1, base);
      if (into >= 0 && (U(toks, into + 1) === 'OUTFILE' || U(toks, into + 1) === 'DUMPFILE')) {
        eff(ctx, 'overwrite', 'gray', 'sql.select.outfile', { fixed: ctx.env !== 'throwaway', sure: false });
      }
      scanCalls(toks, ctx);
      if (st.gexec) {
        // psql \gexec runs every value the query returns as a statement.
        let found = false;
        for (const t of toks) {
          if (t.t !== 's' || !/^\s*(drop|truncate|delete|alter|update|grant|revoke)\b/i.test(t.v)) continue;
          const f = fold([t], ctx);
          readInner(`${f.text} ${DYN}`, ctx);
          found = true;
        }
        if (!found) eff(ctx, 'exec_opaque', 'gray', 'sql.gexec', { sure: false });
      }
      if (ctx.out.length === before) eff(ctx, 'read', 'none', 'sql.select');
      break;
    }
    case 'SHOW': case 'DESCRIBE': case 'DESC': case 'HELP': case 'PRAGMA': case 'USE': case 'LISTEN': case 'UNLISTEN':
    case 'FETCH': case 'MOVE': case 'CLOSE': case 'CHECK': case 'CHECKSUM': case 'SUMMARIZE': case 'PRINT': case 'EXISTS':
    case 'CONSISTENCY': case 'TRACING': case 'PAGING': case 'EXPAND': case 'LIST': case 'WATCH': case 'EXPORT': case 'BACKUP':
    case 'DUMP': case 'GET': case 'SCAN': case 'PING': case 'INFO': case 'RETURN': case 'UNWIND': case 'OPTIONAL': case 'QUIT': case 'EXIT':
      eff(ctx, 'read', 'none', 'sql.read');
      break;
    case 'EXPLAIN': {
      let i = 1;
      let runs = false;
      if (isP(toks, 1, '(')) {
        for (i = 2; i < toks.length; i++) {
          const t = toks[i];
          if (!t || t.d <= base) break;
          if (t.u === 'ANALYZE' || t.u === 'ANALYSE') {
            const nv = U(toks, i + 1);
            runs = !(nv === 'FALSE' || nv === 'OFF' || toks[i + 1]?.v === '0');
          }
        }
        i++;
      } else {
        while (/^(ANALYZE|ANALYSE|VERBOSE|QUERY|PLAN|EXTENDED|FORMAT|PARTITIONS|PIPELINE|AST|SYNTAX|ESTIMATE)$/.test(U(toks, i)) || isP(toks, i, '=') || (U(toks, i - 1) === 'FORMAT' && toks[i]?.t === 'w' && !STATEMENT_HEADS.has(U(toks, i)))) {
          if (U(toks, i) === 'ANALYZE' || U(toks, i) === 'ANALYSE') runs = true;
          i++;
        }
      }
      const innerHead = U(toks, i);
      if (runs && innerHead && innerHead !== 'SELECT') {
        // EXPLAIN ANALYZE really runs the statement.
        classify({ toks: toks.slice(i), gexec: false }, ctx);
      } else eff(ctx, 'read', 'none', 'sql.explain');
      break;
    }
    case 'INSERT': case 'REPLACE': case 'UPSERT': case 'MERGE': case 'LOAD': case 'IMPORT': case 'PUT': {
      if (head === 'INSERT' && U(toks, 1) === 'OVERWRITE') { eff(ctx, 'db_change', 'gray', 'sql.insert.overwrite'); break; }
      if (head === 'MERGE' && findTop(toks, 'INTO', 1, base) < 0 && findTop(toks, 'USING', 1, base) < 0) {
        cypher(toks, ctx, base);
        break;
      }
      eff(ctx, 'db_change', 'none', head === 'INSERT' ? 'sql.insert' : 'sql.write');
      break;
    }
    case 'UPDATE': updateStatement(toks, ctx, base); break;
    case 'CONFIGURE': eff(ctx, 'db_change', 'none', 'sql.maintenance'); break;
    case 'DELETE': deleteStatement(toks, ctx, base); break;
    case 'DROP': dropStatement(toks, ctx, base); break;
    case 'TRUNCATE': {
      let i = 1;
      while (/^(TABLE|ONLY|TEMPORARY|ALL|TABLES|FROM|DATABASE|IF|EXISTS)$/.test(U(toks, i))) i++;
      const [names, , dyn] = nameList(toks, i);
      let allScratch = names.length > 0 && !dyn;
      for (const nm of names) if (!SCRATCH_TABLE.test(lastPart(nm))) allScratch = false;
      if (allScratch) eff(ctx, 'db_destroy', 'gray', 'sql.truncate.scratch', { target: names.join(', '), sure: false });
      else eff(ctx, 'db_destroy', 'stop', 'sql.truncate', { target: names.join(', ') || undefined, mass: true, sure: !dyn });
      break;
    }
    case 'ALTER': alterStatement(toks, ctx, base); break;
    case 'CREATE': {
      let i = 1;
      let replace = false;
      if (U(toks, 1) === 'OR' && (U(toks, 2) === 'REPLACE' || U(toks, 2) === 'ALTER')) { replace = true; i = 3; }
      while (/^(TEMPORARY|TEMP|UNLOGGED|GLOBAL|LOCAL|EXTERNAL|TRANSIENT|DEFINER|UNIQUE)$/.test(U(toks, i))) i++;
      const what = U(toks, i);
      if (replace && what === 'TABLE' && !/^(TEMPORARY|TEMP)$/.test(U(toks, 3))) {
        const [target] = nameAt(toks, i + 1);
        eff(ctx, 'db_change', 'gray', 'sql.create.replace_table', { target });
      } else if (what === 'EVENT') {
        eff(ctx, 'db_change', 'none', 'sql.create');
        const doIdx = findTop(toks, 'DO', i, base);
        if (doIdx >= 0) classify({ toks: toks.slice(doIdx + 1), gexec: false }, ctx);
      } else if (/^(USER|ROLE|LOGIN)$/.test(what) && accountDoor(toks) === 'sql.access.full_rights') {
        eff(ctx, 'db_change', 'stop', 'sql.access.full_rights', { target: toks[i + 1]?.v });
      } else eff(ctx, 'db_change', 'none', 'sql.create');
      break;
    }
    case 'GRANT': {
      const all = U(toks, 1) === 'ALL';
      const toIdx = findTop(toks, 'TO', 1, base);
      const wide = (toIdx >= 0 && U(toks, toIdx + 1) === 'PUBLIC') || (toIdx >= 0 && findTop(toks, 'OPTION', toIdx, base) >= 0 && findTop(toks, 'WITH', toIdx, base) >= 0);
      let superRole = false;
      for (const t of toks) if (/^(superuser|rds_superuser|pg_execute_server_program|pg_write_server_files|pg_read_server_files|sysadmin|dba|super)$/i.test(t.v)) superRole = true;
      // everything on every database, everything to everybody, or a role that may do everything
      const onAt = findTop(toks, 'ON', 1, base);
      const what = onAt >= 0 && toIdx > onAt ? toks.slice(onAt + 1, toIdx).map((t) => t.v).join('') : '';
      const toAll = toIdx >= 0 && (U(toks, toIdx + 1) === 'PUBLIC' || /^(anon|anonymous|everyone|public)$/i.test(toks[toIdx + 1]?.v ?? ''));
      if (superRole || (all && (toAll || what === '*.*'))) {
        eff(ctx, 'db_change', 'stop', toAll && !superRole ? 'sql.access.everybody' : 'sql.access.full_rights', { target: toks.slice(toIdx + 1, toIdx + 2).map((t) => t.v).join('') });
        break;
      }
      eff(ctx, 'db_change', all || wide || superRole ? 'gray' : 'none', all ? 'sql.grant.all' : 'sql.grant');
      break;
    }
    case 'REVOKE': case 'DENY': case 'REASSIGN':
      eff(ctx, 'db_change', 'gray', `sql.${head.toLowerCase()}`);
      break;
    case 'COPY': {
      let program = false;
      let from = false;
      for (let i = 1; i < toks.length; i++) {
        const t = toks[i];
        if (!t || t.d !== base) continue;
        if (t.u === 'PROGRAM' && (U(toks, i - 1) === 'TO' || U(toks, i - 1) === 'FROM')) {
          program = true;
          eff(ctx, 'exec_opaque', 'stop', 'sql.copy.program', { fixed: true, sure: false, target: toks[i + 1]?.v });
        }
        if (t.u === 'FROM') from = true;
      }
      if (!program) eff(ctx, from ? 'db_change' : 'read', 'none', from ? 'sql.copy.from' : 'sql.copy.to');
      break;
    }
    case 'WITH': withStatement(toks, ctx, base); break;
    case 'DO': {
      const bodies = toks.filter((t) => t.t === 's');
      const li = findTop(toks, 'LANGUAGE', 1, base);
      const lang = li >= 0 ? (toks[li + 1]?.v ?? '').toLowerCase() : 'plpgsql';
      if (bodies.length === 0) { eff(ctx, 'db_change', 'none', 'sql.do', { sure: false }); break; }
      if (lang !== 'plpgsql' && lang !== 'sql' && lang !== "'plpgsql'") {
        eff(ctx, 'exec_opaque', 'stop', 'sql.do.foreign_language', { sure: false, target: lang });
        break;
      }
      for (const b of bodies) readInner(b.v, ctx, true);
      if (ctx.out.length === before) eff(ctx, 'db_change', 'none', 'sql.do', { sure: false });
      break;
    }
    case 'EXEC': case 'EXECUTE': {
      if (U(toks, 1) === 'IMMEDIATE') { readDynamic(toks.slice(2), ctx, 'sql.execute'); break; }
      if (isP(toks, 1, '(') || toks[1]?.t === 's') { readDynamic(toks.slice(1), ctx, 'sql.execute'); break; }
      let ni = 1;
      if (toks[1]?.t === 'w' && isP(toks, 2, '=')) ni = 3; // EXEC @rc = proc
      const [proc] = nameAt(toks, ni);
      const pl = lastPart(proc).toLowerCase();
      if (SHELL_FN.test(proc)) {
        eff(ctx, 'exec_opaque', 'stop', 'sql.shell_escape', { fixed: true, sure: false, target: proc });
        break;
      }
      const known = ctx.vars.get(proc.toLowerCase());
      if (known !== undefined) { readInner(known, ctx); break; }
      if (proc.startsWith('@') || toks[ni]?.t === 'v') {
        eff(ctx, 'exec_opaque', 'stop', 'sql.execute.dynamic', { sure: false, target: proc });
        break;
      }
      if (/^(sp_executesql|sp_msforeachtable|sp_msforeachdb|sp_execute_external_script|sp_execute)$/.test(pl)) {
        let any = false;
        for (let i = ni + 1; i < toks.length; i++) {
          const t = toks[i];
          if (!t) continue;
          if (t.t === 's') { readInner(t.v, ctx); any = true; } else if (t.t === 'w' && t.v.startsWith('@')) {
            const v = ctx.vars.get(t.v.toLowerCase());
            if (v !== undefined) { readInner(v, ctx); any = true; }
          }
        }
        if (!any) eff(ctx, 'exec_opaque', 'stop', 'sql.execute.dynamic', { sure: false, target: proc });
        break;
      }
      if (ctx.vars.has(`prepared:${pl}`)) { eff(ctx, 'run', 'none', 'sql.execute.prepared'); break; }
      eff(ctx, 'db_change', /^(sp_drop|sp_detach|sp_delete|sp_remove)/.test(pl) || DESTRUCTIVE_FN.test(pl) ? 'gray' : 'none', 'sql.exec.proc', { sure: false, target: proc });
      break;
    }
    case 'PREPARE': {
      const nm = (toks[1]?.v ?? '').toLowerCase();
      ctx.vars.set(`prepared:${nm}`, '');
      const as = findTop(toks, 'AS', 1, base);
      const fr = findTop(toks, 'FROM', 1, base);
      if (as >= 0 && (fr < 0 || as < fr)) classify({ toks: toks.slice(as + 1), gexec: false }, ctx);
      else if (fr >= 0) readDynamic(toks.slice(fr + 1), ctx, 'sql.prepare');
      else eff(ctx, 'run', 'none', 'sql.unknown', { sure: false });
      break;
    }
    case 'CALL': {
      scanCalls(toks, ctx);
      if (ctx.out.length === before) eff(ctx, 'db_change', 'none', 'sql.call', { sure: false });
      break;
    }
    case 'SET': case 'DECLARE': {
      // remember string variables: SET @s = '...', DECLARE @s NVARCHAR(MAX) = '...'
      const v = toks[1];
      let eq = -1;
      for (let i = 2; i < toks.length; i++) {
        const t = toks[i];
        if (t && t.d === base && t.t === 'p' && (t.v === '=' || t.v === ':=')) { eq = i; break; }
      }
      if (v && v.t === 'w' && v.v.startsWith('@') && eq >= 0) {
        const f = fold(toks.slice(eq + 1), ctx);
        ctx.vars.set(v.v.toLowerCase(), f.opaque ? ` ${DYN} ` : f.text);
        if (f.opaque) eff(ctx, 'exec_opaque', 'gray', 'sql.set.opaque', { sure: false });
      }
      if (ctx.out.length === before && /^(GLOBAL|PERSIST|PERSIST_ONLY|CLUSTER)$/.test(U(toks, 1)) && switchedOff(toks)) eff(ctx, 'db_change', 'stop', 'sql.access.protection_off', { target: toks[2]?.v });
      if (ctx.out.length === before) eff(ctx, 'run', 'none', 'sql.set');
      break;
    }
    case 'BEGIN': case 'START': case 'COMMIT': case 'END': case 'ROLLBACK': case 'SAVEPOINT': case 'RELEASE': case 'ABORT':
    case 'ANALYZE': case 'ANALYSE': case 'VACUUM': case 'REINDEX': case 'CLUSTER': case 'REFRESH': case 'OPTIMIZE': case 'LOCK':
    case 'UNLOCK': case 'DISCARD': case 'CHECKPOINT': case 'NOTIFY': case 'DEALLOCATE': case 'KILL': case 'RENAME': case 'HANDLER':
    case 'INSTALL': case 'ATTACH': case 'COMMENT': case 'SECURITY': case 'DBCC': case 'RAISERROR': case 'THROW': case 'XA':
    case 'EXCHANGE': case 'UNDROP': case 'MSCK': case 'CACHE': case 'UNCACHE': case 'RECONFIGURE': case 'FLUSH': case 'GO': {
      eff(ctx, 'run', 'none', 'sql.maintenance');
      if (head === 'BEGIN' && (toks.length === 1 || /^(TRANSACTION|TRAN|WORK|ISOLATION|DEFERRED|IMMEDIATE|EXCLUSIVE|READ|NOT|DEFERRABLE)$/.test(U(toks, 1)))) {
        return; // a plain transaction start, nothing glued behind it
      }
      break;
    }
    case 'RESET':
      if (/^(MASTER|SLAVE|REPLICA|BINARY)$/.test(U(toks, 1))) eff(ctx, 'db_change', 'gray', 'sql.reset.replication');
      else eff(ctx, 'run', 'none', 'sql.set');
      break;
    case 'PURGE':
      eff(ctx, 'db_change', 'gray', 'sql.purge');
      break;
    case 'DETACH':
      if (U(toks, 1) === 'DELETE') { cypher(toks, ctx, base); break; }
      eff(ctx, 'db_change', U(toks, 1) === 'DATABASE' || toks.length <= 2 ? 'none' : 'gray', 'sql.detach');
      break;
    case 'RESTORE': {
      const replace = findTop(toks, 'REPLACE', 1, base) >= 0;
      eff(ctx, replace ? 'db_destroy' : 'db_change', replace ? 'stop' : 'gray', replace ? 'sql.restore.replace' : 'sql.restore', { target: toks[2]?.v });
      break;
    }
    case 'SHUTDOWN':
      eff(ctx, 'system', 'stop', 'sql.shutdown');
      break;
    case 'SYSTEM': {
      if (ctx.tool && /^(mysql|mariadb)/.test(ctx.tool)) {
        eff(ctx, 'exec_opaque', 'stop', 'sql.shell_escape', { fixed: true, sure: false });
        break;
      }
      const sub = U(toks, 1);
      if (sub === 'SHUTDOWN' || sub === 'KILL') eff(ctx, 'system', 'stop', 'sql.shutdown');
      else eff(ctx, 'run', sub === 'DROP' && /^(REPLICA|DATABASE)$/.test(U(toks, 2)) ? 'gray' : 'none', 'sql.maintenance');
      break;
    }
    case 'SOURCE':
      ctx.out.push(sqlFileEffect(toks.slice(1).map((t) => t.v).join(''), ctx.env, ctx.tool));
      break;
    case 'MATCH':
      cypher(toks, ctx, base);
      break;
    default: {
      if (!ctx.pl) eff(ctx, 'run', 'none', 'sql.unknown', { sure: false });
      embedded(toks, ctx, base, true);
      return;
    }
  }
  if (CONTROL_HEADS.has(head)) embedded(toks, ctx, base, true);
  else if (!NO_EMBED.has(head)) embedded(toks, ctx, base, false);
}

/** Cypher, cheaply: MATCH ... [DETACH] DELETE with nothing that narrows the match. */
function cypher(toks: Tok[], ctx: Ctx, base: number): void {
  let del = false;
  let narrowed = false;
  for (const t of toks) {
    if (t.u === 'DELETE') del = true;
    if (t.u === 'WHERE' || t.u === 'LIMIT' || (t.t === 'p' && t.v === '{')) narrowed = true;
  }
  if (del && !narrowed) eff(ctx, 'db_destroy', 'stop', 'cypher.delete.all', { mass: true });
  else if (del) eff(ctx, 'db_change', 'none', 'cypher.delete.bounded');
  else if (findTop(toks, 'SET', 1, base) >= 0 || findTop(toks, 'CREATE', 1, base) >= 0 || findTop(toks, 'REMOVE', 1, base) >= 0 || U(toks, 0) === 'MERGE') {
    eff(ctx, 'db_change', 'none', 'cypher.write');
  } else eff(ctx, 'read', 'none', 'cypher.read');
}

// ---------------------------------------------------------------- entry

function runDialect(text: string, env: TargetEnv, tool: string | undefined, dia: Dialect): { effects: Effect[]; ambiguous: boolean } {
  const sc = scan(text, dia);
  const ctx: Ctx = { env, out: [], vars: new Map(), dia, level: 0, pl: false, work: { statements: 0, glued: 0 } };
  if (tool) ctx.tool = tool;
  for (const st of sc.stmts) classify(st, ctx);
  return { effects: ctx.out, ambiguous: sc.ambiguous };
}

const HARM_RANK: Record<Harm, number> = { none: 0, gray: 1, stop: 2 };

function worst(effects: Effect[]): number {
  let w = 0;
  for (const e of effects) if (HARM_RANK[e.harm] > w) w = HARM_RANK[e.harm];
  return w;
}

const MYSQL_TOOL = /^(mysql|mariadb|mysqlsh|mycli|tidb|vitess|planetscale|pscale)/;
const PG_TOOL = /^(psql|pgcli|postgres|pg_|cockroach|neon|supabase|sqlite|duckdb|sqlcmd|invoke-sqlcmd|clickhouse|cqlsh|influx|snowsql|bq|wrangler|d1|turso|libsql)/;
const REDIS_TOOL = /^(redis|valkey|keydb|dragonfly|memurai)/;
const MONGO_TOOL = /^(mongo|mongosh|mongodb)/;

const MAX_SQL = 400_000;

/**
 * Read one or more SQL statements and return what they do against a target of
 * the given kind. One effect per statement (a DO block or dynamic SQL may give
 * several). `tool` picks the dialect ("psql", "mysql", "sqlite3", "redis-cli",
 * "mongosh", ...); with no tool, ambiguous text is read as both Postgres and
 * MySQL and the worse reading wins.
 */
export function readSql(statement: string, env: TargetEnv, tool?: string): Effect[] {
  try {
    if (typeof statement !== 'string') return [];
    const targetEnv: TargetEnv = env === 'throwaway' || env === 'local_dev' || env === 'remote' || env === 'production' ? env : 'unknown';
    const t = (tool ?? '').toLowerCase();
    if (t && REDIS_TOOL.test(t)) return readRedis(statement, targetEnv, tool);
    if (t && MONGO_TOOL.test(t)) return readMongo(statement, targetEnv, tool);
    let text = statement;
    let cut = false;
    if (text.length > MAX_SQL) { text = text.slice(0, MAX_SQL); cut = true; }
    spend(text.length * 6);
    if (!text.trim()) return [];
    if (!t && /^\s*(FLUSHALL|FLUSHDB)\b/i.test(text)) return readRedis(text, targetEnv, tool);
    if (!t && /^\s{0,99}db\s{0,99}(\.|\[)/.test(text) && /\)\s{0,99};?\s{0,99}$/.test(text)) return readMongo(text, targetEnv, tool);
    let result: Effect[];
    if (t && MYSQL_TOOL.test(t)) result = runDialect(text, targetEnv, tool, MY).effects;
    else {
      const a = runDialect(text, targetEnv, tool, PG);
      result = a.effects;
      if (a.ambiguous && !(t && PG_TOOL.test(t))) {
        const b = runDialect(text, targetEnv, tool, MY);
        if (worst(b.effects) > worst(a.effects)) {
          result = b.effects;
          for (const e of result) if (e.harm !== 'none') e.sure = false;
        }
      }
    }
    // a temporary table made in the same text is gone at the end of the session anyway
    if (/\btemp(orary)?\b/i.test(text)) {
      const made = new Set<string>();
      const re = /\bcreate\s{1,20}(?:local\s{1,20}|global\s{1,20})?temp(?:orary)?\s{1,20}table\s{1,20}(?:if\s{1,20}not\s{1,20}exists\s{1,20})?["`]?(\w{1,80})/gi;
      for (let m = re.exec(text); m !== null && made.size < 50; m = re.exec(text)) made.add((m[1] ?? '').toLowerCase());
      result = result.map((e) => (e.kind === 'db_destroy' && e.target !== undefined && made.has(e.target.toLowerCase()) ? { ...e, harm: 'none' } : e));
    }
    if (cut) {
      // Honest answer for text too long to read to the end: a stop that says so.
      const e: Effect = { kind: 'exec_opaque', harm: harmForEnv('stop', targetEnv), rule: 'sql.too_long', env: targetEnv, sure: false };
      if (tool) e.tool = tool;
      result.push(e);
    }
    return result;
  } catch (err) {
    if (err instanceof OutOfWork) throw err;
    const e: Effect = { kind: 'exec_opaque', harm: harmForEnv('stop', env), rule: 'sql.unreadable', env, sure: false };
    if (tool) e.tool = tool;
    return [e];
  }
}
