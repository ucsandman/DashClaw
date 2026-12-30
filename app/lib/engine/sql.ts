/**
 * Effect engine: reads SQL, MongoDB shell and Redis text into findings.
 *
 * One finding per statement (a statement that carries another one, such as a
 * DELETE inside a CTE or an EXECUTE of literal text, reports the inner one).
 * Text inside string literals and comments is data and never fires.
 *
 * Mirrored line by line in hooks/dashclaw_engine/sql.py. Pure and synchronous.
 */
import type { SqlFinding } from './types';

/** dynamic: marks text that could not be read. The caller reports the command as not understood. */
export interface SqlRead extends SqlFinding {
  dynamic?: boolean;
}

function unread(): SqlRead {
  return { op: 'other', object: '', destructive: false, dynamic: true };
}

/* ------------------------------------------------------------------ */
/* Character helpers                                                    */
/* ------------------------------------------------------------------ */

function lowerAscii(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out += c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : s.charAt(i);
  }
  return out;
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
}

function isDigit(c: string): boolean {
  return c !== '' && c >= '0' && c <= '9';
}

function isLetter(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

/** Letters, digits, _ $ # @ and anything outside ASCII. */
function isWordChar(c: string): boolean {
  if (c === '') return false;
  return isLetter(c) || isDigit(c) || c === '_' || c === '$' || c === '#' || c === '@' || c > '\x7f';
}

/** Index of the next line break at or after i, or the end of the text. */
function lineEnd(text: string, i: number): number {
  const at = text.indexOf('\n', i);
  return at < 0 ? text.length : at;
}

function trimWs(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && isSpace(s.charAt(a))) a++;
  while (b > a && isSpace(s.charAt(b - 1))) b--;
  return s.slice(a, b);
}

function splitWs(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (isSpace(c)) {
      if (cur !== '') out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  if (cur !== '') out.push(cur);
  return out;
}

/* ------------------------------------------------------------------ */
/* SQL tokenizer                                                        */
/* ------------------------------------------------------------------ */

/** t: 'w' word, 'q' quoted identifier, 's' string, 'b' dollar quoted body, 'n' number, 'p' punctuation. */
interface Tok {
  t: string;
  v: string;
  /** Lower case text of a word, '' for every other token. */
  lv: string;
  /** Parenthesis depth. Both parentheses carry the outer depth. */
  d: number;
  /** True when this is the first token on its line. */
  nl: boolean;
}

interface Stmt {
  toks: Tok[];
  /** A client command line (psql backslash command, sqlite dot command), else ''. */
  meta: string;
  /** Ended by \gexec: the result rows are run as SQL. */
  gexec: boolean;
}

interface Split {
  stmts: Stmt[];
  /** False when a quote was still open at the end of the text. */
  closed: boolean;
  /** True when a routine body was still open at the end of the text. */
  openRoutine: boolean;
}

const ROUTINE_KINDS = ['trigger', 'function', 'procedure', 'proc', 'event', 'rule', 'package'];
const END_SUFFIX = ['if', 'loop', 'while', 'repeat', 'for'];
const STRING_PREFIX = ['e', 'n', 'x', 'b', 'r'];

function splitSql(text: string, escapes: boolean, routines: boolean): Split {
  const n = text.length;
  const stmts: Stmt[] = [];
  let toks: Tok[] = [];
  let depth = 0;
  let nl = true;
  let closed = true;
  let delim = '';
  let isRoutine = false;
  let block = 0;
  let i = 0;

  const flush = (gexec: boolean): void => {
    if (toks.length > 0) stmts.push({ toks, meta: '', gexec });
    toks = [];
    depth = 0;
    isRoutine = false;
    block = 0;
  };
  const push = (t: string, v: string, lv: string): void => {
    const prev = toks.length > 0 ? toks[toks.length - 1]!.lv : '';
    toks.push({ t, v, lv, d: depth, nl });
    nl = false;
    if (t !== 'w' || !routines) return;
    if (!isRoutine) {
      if (toks.length < 9 && toks.length > 1 && ROUTINE_KINDS.includes(lv) && (toks[0]!.lv === 'create' || toks[0]!.lv === 'alter')) isRoutine = true;
      return;
    }
    if (lv === 'begin') block++;
    else if (lv === 'case' && block > 0 && prev !== 'end') block++;
    else if (lv === 'end' && block > 0) block--;
    else if (prev === 'end' && END_SUFFIX.includes(lv)) block++;
  };

  while (i < n) {
    const c = text.charAt(i);
    const c2 = i + 1 < n ? text.charAt(i + 1) : '';
    if (c === '\n') {
      nl = true;
      i++;
      continue;
    }
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (delim !== '' && text.startsWith(delim, i)) {
      flush(false);
      i += delim.length;
      continue;
    }
    // comments
    if (c === '-' && c2 === '-') {
      i = lineEnd(text, i);
      continue;
    }
    if (c === '#' && nl) {
      i = lineEnd(text, i);
      continue;
    }
    if (c === '/' && c2 === '*') {
      const third = text.charAt(i + 2);
      if (third === '!' || (third === 'M' && text.charAt(i + 3) === '!')) {
        // MySQL and MariaDB run the body of a version comment
        i += third === '!' ? 3 : 4;
        while (i < n && isDigit(text.charAt(i))) i++;
        continue;
      }
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === '*' && c2 === '/') {
      i += 2;
      continue;
    }
    // client commands
    if (c === '\\') {
      if (c2 === '"' || c2 === "'" || c2 === '`' || c2 === ';' || c2 === '\\') {
        i += c2 === '\\' ? 2 : 1;
        continue;
      }
      const c3 = text.charAt(i + 2);
      if (c2 === 'n' || ((c2 === 't' || c2 === 'r') && !(c3 >= 'a' && c3 <= 'z'))) {
        // an escape the shell left in the text
        nl = nl || c2 !== 't';
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < n && isLetter(text.charAt(j))) j++;
      const name = text.slice(i + 1, j);
      if (name === 'g' || name === 'G' || name === 'gx' || name === 'gset' || name === 'gexec') {
        flush(name === 'gexec');
        i = j;
        continue;
      }
      let end = lineEnd(text, i);
      if (name !== '' && name !== 'copy') {
        const next = text.indexOf('\\', j);
        if (next >= 0 && next < end) end = next;
      }
      flush(false);
      stmts.push({ toks: [], meta: trimWs(text.slice(i, end)), gexec: false });
      i = end;
      continue;
    }
    if (nl && toks.length === 0 && c === '.' && isLetter(c2)) {
      const end = lineEnd(text, i);
      stmts.push({ toks: [], meta: trimWs(text.slice(i, end)), gexec: false });
      i = end;
      continue;
    }
    // quotes
    if (c === "'" || c === '"' || c === '`') {
      let esc = escapes && c !== '`';
      if (c === "'" && toks.length > 0 && i > 0) {
        const last = toks[toks.length - 1]!;
        if (last.t === 'w' && STRING_PREFIX.includes(last.lv) && isLetter(text.charAt(i - 1))) {
          if (last.lv === 'e') esc = true;
          toks.pop();
        }
      }
      let j = i + 1;
      let v = '';
      let done = false;
      while (j < n) {
        const ch = text.charAt(j);
        if (esc && ch === '\\' && j + 1 < n) {
          v += text.charAt(j + 1);
          j += 2;
          continue;
        }
        if (ch === c) {
          if (text.charAt(j + 1) === c) {
            v += c;
            j += 2;
            continue;
          }
          done = true;
          break;
        }
        v += ch;
        j++;
      }
      if (!done) closed = false;
      if (c !== "'" && v.endsWith('\\')) v = v.slice(0, -1);
      push(c === "'" ? 's' : 'q', v, '');
      i = j + 1;
      continue;
    }
    if (c === '$') {
      let j = i + 1;
      while (j < n && isWordChar(text.charAt(j)) && text.charAt(j) !== '$') j++;
      if (text.charAt(j) === '$' && !isDigit(c2)) {
        const tag = text.slice(i, j + 1);
        const end = text.indexOf(tag, j + 1);
        push('b', text.slice(j + 1, end < 0 ? n : end), '');
        i = end < 0 ? n : end + tag.length;
        continue;
      }
    }
    if (c === ';') {
      if (isRoutine && block > 0) i++;
      else {
        flush(false);
        i++;
      }
      continue;
    }
    if (isDigit(c)) {
      let j = i;
      while (j < n && (isWordChar(text.charAt(j)) || text.charAt(j) === '.')) j++;
      push('n', text.slice(i, j), '');
      i = j;
      continue;
    }
    if (isWordChar(c)) {
      let j = i;
      while (j < n && isWordChar(text.charAt(j))) j++;
      const v = text.slice(i, j);
      const lv = lowerAscii(v);
      if (nl) {
        const end = lineEnd(text, i);
        const rest = trimWs(text.slice(j, end));
        if (lv === 'go' && (rest === '' || rest === ';' || isDigit(rest.charAt(0)))) {
          flush(false);
          i = end;
          continue;
        }
        if (toks.length === 0 && lv === 'delimiter' && rest !== '') {
          delim = splitWs(rest)[0]!;
          if (delim === ';') delim = '';
          i = end;
          continue;
        }
        if (toks.length === 0 && (v === 'source' || v === 'system') && rest !== '') {
          stmts.push({ toks: [], meta: trimWs(text.slice(i, end)), gexec: false });
          i = end;
          continue;
        }
      }
      push('w', v, lv);
      i = j;
      continue;
    }
    if (c === ')' && depth > 0) depth--;
    push('p', c, '');
    if (c === '(') depth++;
    i++;
  }
  const openRoutine = isRoutine && block > 0;
  flush(false);
  return { stmts, closed, openRoutine };
}

function readSql(text: string): Stmt[] {
  // Backslash escapes differ between databases: use the reading in which every quote closes.
  let escapes = false;
  let split = splitSql(text, false, true);
  if (!split.closed) {
    const other = splitSql(text, true, true);
    if (other.closed) {
      escapes = true;
      split = other;
    }
  }
  if (split.openRoutine) split = splitSql(text, escapes, false);
  return split.stmts;
}

/* ------------------------------------------------------------------ */
/* SQL statements                                                       */
/* ------------------------------------------------------------------ */

const DESTRUCTIVE_OPS = ['drop_database', 'drop_schema', 'drop_table', 'truncate', 'delete_all', 'update_all'];

function finding(op: SqlFinding['op'], object: string): SqlRead {
  return { op, object, destructive: DESTRUCTIVE_OPS.includes(op) };
}

const DROP_DATABASE_KINDS = ['database', 'keyspace', 'databases'];
const DROP_TABLE_KINDS = ['table', 'tables', 'measurement', 'series', 'collection'];
/** Kinds whose removal loses definitions, not rows. */
const DROP_OTHER_KINDS = [
  'view', 'index', 'function', 'procedure', 'proc', 'trigger', 'sequence', 'type', 'domain', 'role', 'user', 'group',
  'extension', 'policy', 'rule', 'aggregate', 'operator', 'cast', 'collation', 'conversion', 'language', 'publication',
  'subscription', 'server', 'statistics', 'tablespace', 'event', 'login', 'synonym', 'routine', 'stage', 'pipe', 'task',
  'stream', 'warehouse', 'dictionary', 'macro', 'secret', 'constraint', 'default', 'prepare', 'owned', 'access', 'text',
  'transform', 'continuous', 'retention', 'subscriptions', 'share', 'integration', 'schedule', 'package', 'assembly',
  'certificate', 'credential', 'file', 'profile', 'quota', 'row', 'column', 'resource', 'shard', 'changefeed', 'storage',
];
/** Words between DROP and the kind. */
const DROP_MODIFIERS = ['temporary', 'temp', 'foreign', 'external', 'materialized', 'unique', 'dynamic', 'hybrid', 'iceberg', 'transient', 'virtual', 'user-defined', 'event', 'public', 'fulltext', 'live', 'named'];

/** Words that end an object name position. */
const NOT_A_NAME = [
  'cascade', 'restrict', 'where', 'set', 'from', 'if', 'using', 'on', 'to', 'as', 'values', 'select', 'with', 'purge',
  'add', 'drop', 'returning', 'order', 'limit', 'end',
];

const KNOWN_HEADS = [
  'select', 'with', 'insert', 'replace', 'upsert', 'update', 'delete', 'merge', 'create', 'alter', 'drop', 'truncate',
  'grant', 'revoke', 'deny', 'copy', 'explain', 'describe', 'desc', 'show', 'values', 'table', 'begin', 'start', 'commit',
  'rollback', 'savepoint', 'release', 'abort', 'end', 'set', 'use', 'declare', 'if', 'while', 'for', 'foreach', 'loop',
  'exec', 'execute', 'prepare', 'deallocate', 'call', 'do', 'print', 'raise', 'perform', 'return', 'else', 'elsif', 'then',
  'exception', 'pragma', 'analyze', 'vacuum', 'lock', 'reset', 'open', 'close', 'fetch', 'try', 'catch', 'when',
];

function at(toks: Tok[], i: number): Tok {
  return i >= 0 && i < toks.length ? toks[i]! : { t: '', v: '', lv: '', d: -1, nl: false };
}

function isPunct(tok: Tok, v: string): boolean {
  return tok.t === 'p' && tok.v === v;
}

interface Name {
  name: string;
  next: number;
}

/** Reads a possibly qualified object name: a.b, "a"."b", [a].[b]. */
function readName(toks: Tok[], from: number): Name {
  let i = from;
  let name = '';
  for (;;) {
    const tok = at(toks, i);
    if (tok.t === 'q') {
      name += tok.v;
      i++;
    } else if (tok.t === 'w' && tok.v.charAt(0) !== '$' && (name !== '' || !NOT_A_NAME.includes(tok.lv))) {
      name += tok.v;
      i++;
    } else if (isPunct(tok, '[')) {
      let j = i + 1;
      let inner = '';
      while (j < toks.length && !isPunct(toks[j]!, ']')) {
        inner += (inner === '' ? '' : ' ') + toks[j]!.v;
        j++;
      }
      name += inner;
      i = j + 1;
    } else {
      break;
    }
    if (isPunct(at(toks, i), '.')) {
      name += '.';
      i++;
      if (isPunct(at(toks, i), '.')) {
        name += '.';
        i++;
      }
    } else {
      break;
    }
  }
  while (name.endsWith('.')) name = name.slice(0, -1);
  return { name, next: i };
}

/** Reads "a, b, c" and joins the names. */
function readNames(toks: Tok[], from: number, to: number): string {
  const names: string[] = [];
  let i = from;
  while (i < to) {
    if (at(toks, i).lv === 'only') i++;
    const r = readName(toks, i);
    if (r.name === '') break;
    names.push(r.name);
    i = r.next;
    if (isPunct(at(toks, i), '*')) i++;
    if (!isPunct(at(toks, i), ',')) break;
    i++;
  }
  return names.join(', ');
}

function skipIfExists(toks: Tok[], from: number): number {
  let i = from;
  if (at(toks, i).lv === 'concurrently') i++;
  if (at(toks, i).lv === 'if') {
    i++;
    if (at(toks, i).lv === 'not') i++;
    if (at(toks, i).lv === 'exists') i++;
  }
  return i;
}

/** Index of the object kind after DROP, or -1 when this is not a DROP statement. */
function dropKind(toks: Tok[], i: number): number {
  let j = i + 1;
  while (DROP_MODIFIERS.includes(at(toks, j).lv) && at(toks, j + 1).t === 'w' && j < i + 4) j++;
  const kind = at(toks, j).lv;
  if (DROP_DATABASE_KINDS.includes(kind) || kind === 'schema' || DROP_TABLE_KINDS.includes(kind) || DROP_OTHER_KINDS.includes(kind)) return j;
  return -1;
}

const UPDATE_MODIFIERS = ['only', 'low_priority', 'ignore', 'or', 'rollback', 'abort', 'replace', 'fail', 'top'];

function skipTop(toks: Tok[], from: number): number {
  let i = from;
  if (!isPunct(at(toks, i), '(')) return at(toks, i).t === 'n' ? i + 1 : i;
  const d = toks[i]!.d;
  i++;
  while (i < toks.length && toks[i]!.d > d) i++;
  return i + 1;
}

/** Position of SET for an UPDATE at i, or -1. */
function updateSet(toks: Tok[], i: number): number {
  const d = at(toks, i).d;
  if (at(toks, i + 1).lv === 'set') return -1;
  for (let j = i + 1; j < toks.length && j < i + 60; j++) {
    if (toks[j]!.d < d) return -1;
    if (toks[j]!.d > d) continue;
    if (toks[j]!.lv === 'set') return j;
    if (toks[j]!.lv === 'where' || toks[j]!.lv === 'select' || toks[j]!.lv === 'from') return -1;
  }
  return -1;
}

const EXEC_WORDS = ['execute', 'exec', 'prepare'];

/** True when a statement of its own starts at i inside a longer token run. */
function startsStatement(toks: Tok[], i: number): boolean {
  const tok = toks[i]!;
  if (tok.t !== 'w') return false;
  const prev = at(toks, i - 1);
  if (isPunct(prev, '.')) return false;
  const next = at(toks, i + 1);
  if (tok.lv === 'drop') {
    // an inner DROP CONSTRAINT or DROP COLUMN belongs to its ALTER TABLE
    const k = dropKind(toks, i);
    const kind = at(toks, k).lv;
    return k >= 0 && (kind === 'schema' || kind === 'owned' || DROP_DATABASE_KINDS.includes(kind) || DROP_TABLE_KINDS.includes(kind));
  }
  if (tok.lv === 'truncate') return next.lv === 'table' || (next.t === 'q' && tok.nl) || (next.t === 'w' && (tok.nl || prev.lv === 'then' || prev.lv === 'begin' || prev.lv === 'loop') && next.lv !== 'from' && next.lv !== 'as');
  if (tok.lv === 'delete') {
    if (next.lv === 'from') return true;
    return isPunct(prev, ')') && (next.t === 'w' || next.t === 'q') && at(toks, i + 2).lv === 'where';
  }
  if (tok.lv === 'update') {
    if (prev.lv === 'for' || prev.lv === 'key' || prev.lv === 'on' || prev.lv === 'do' || prev.lv === 'after' || prev.lv === 'before') return false;
    return updateSet(toks, i) >= 0;
  }
  if (tok.lv === 'alter') return next.lv === 'table';
  if (EXEC_WORDS.includes(tok.lv)) return next.t === 's' || isPunct(next, '(') || next.lv === 'format' || next.lv === 'concat' || next.lv === 'immediate' || next.lv === 'sp_executesql' || tok.nl;
  return false;
}

/** End of the statement that starts at i: the enclosing parenthesis or the next statement at the same depth. */
function statementEnd(toks: Tok[], i: number): number {
  const d = toks[i]!.d;
  for (let j = i + 1; j < toks.length; j++) {
    const tok = toks[j]!;
    if (tok.d < d) return j;
    if (tok.d !== d || tok.t !== 'w' || isPunct(at(toks, j - 1), '.')) continue;
    if (startsStatement(toks, j)) return j;
    const nextTok = at(toks, j + 1);
    if (tok.lv === 'select' || (tok.lv === 'insert' && nextTok.lv === 'into')) return j;
  }
  return toks.length;
}

/*
 * WHERE conditions: 'T' always true, 'F' always false, '?' depends on the row,
 * 'X' nested too deeply to read (counts as no effective WHERE).
 */

/** Nesting the readers follow (WHERE conditions, Mongo calls, psql \copy) before they give up. */
const MAX_NESTING = 64;

function splitCondition(toks: Tok[], word: string): Tok[][] {
  const out: Tok[][] = [];
  let cur: Tok[] = [];
  let base = -1;
  for (const tok of toks) {
    if (base < 0 || tok.d < base) base = tok.d;
  }
  for (const tok of toks) {
    if (tok.d === base && tok.lv === word) {
      out.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  out.push(cur);
  return out;
}

function literalOf(toks: Tok[]): string | null {
  if (toks.length !== 1) return null;
  const tok = toks[0]!;
  if (tok.t === 'n' || tok.t === 's') return tok.v;
  if (tok.lv === 'true') return '1';
  if (tok.lv === 'false') return '0';
  return null;
}

function sameText(a: Tok[], b: Tok[]): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  for (let i = 0; i < a.length; i++) {
    if (isPunct(a[i]!, '(')) return false; // a call such as random() may differ between sides
    const x = a[i]!.lv !== '' ? a[i]!.lv : a[i]!.v;
    const y = b[i]!.lv !== '' ? b[i]!.lv : b[i]!.v;
    if (x !== y) return false;
  }
  return true;
}

/** A number written out in digits, with an optional minus sign, or a boolean word. */
function numberOf(toks: Tok[]): string | null {
  const minus = toks.length === 2 && isPunct(toks[0]!, '-');
  if (toks.length !== 1 && !minus) return null;
  const tok = toks[toks.length - 1]!;
  if (!minus && (tok.lv === 'true' || tok.lv === 'false')) return tok.lv === 'true' ? '1' : '0';
  if (tok.t !== 'n' && !(tok.t === 's' && !minus)) return null;
  return DECIMAL.test(tok.v) ? (minus ? `-${tok.v}` : tok.v) : null;
}

const DECIMAL = /^[0-9]+(?:[.][0-9]*)?$/;

function order(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compares two decimal numbers digit by digit, so that no precision is lost. */
function compareNumbers(a: string, b: string): number {
  const parts = (s: string): { sign: number; whole: string; frac: string } => {
    const bits = (s.startsWith('-') ? s.slice(1) : s).split('.');
    let whole = bits[0]!;
    let frac = bits.length > 1 ? bits[1]! : '';
    let lead = 0;
    while (lead < whole.length && whole.charAt(lead) === '0') lead++;
    whole = whole.slice(lead);
    let end = frac.length;
    while (end > 0 && frac.charAt(end - 1) === '0') end--;
    frac = frac.slice(0, end);
    const zero = whole === '' && frac === '';
    return { sign: zero ? 0 : s.startsWith('-') ? -1 : 1, whole, frac };
  };
  const x = parts(a);
  const y = parts(b);
  if (x.sign !== y.sign) return order2(x.sign, y.sign);
  let r = order2(x.whole.length, y.whole.length);
  if (r === 0) r = order(x.whole, y.whole);
  if (r === 0) r = order(x.frac, y.frac);
  return x.sign < 0 ? -r : r;
}

function order2(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const COMPARISONS = ['=', '==', '<>', '!=', '<', '>', '<=', '>='];

function holds(op: string, r: number): boolean {
  if (op === '=' || op === '==') return r === 0;
  if (op === '<>' || op === '!=') return r !== 0;
  if (op === '<') return r < 0;
  if (op === '>') return r > 0;
  return op === '<=' ? r <= 0 : r >= 0;
}

/** A comparison of two constants: 'T', 'F', '?' when it cannot be told, or null when a side is not a constant. */
function compareLiterals(left: Tok[], op: string, right: Tok[]): string | null {
  const x = numberOf(left);
  const y = numberOf(right);
  const strings = left.length === 1 && right.length === 1 && left[0]!.t === 's' && right[0]!.t === 's';
  if (x !== null && y !== null && !strings) {
    return COMPARISONS.includes(op) ? (holds(op, compareNumbers(x, y)) ? 'T' : 'F') : '?';
  }
  const a = literalOf(left);
  const b = literalOf(right);
  if (a === null || b === null) return null;
  if (op === '=' || op === '==') return a === b ? 'T' : 'F';
  if (op === '<>' || op === '!=') return a !== b ? 'T' : 'F';
  if ((op === '<=' || op === '>=') && a === b) return 'T';
  if (!strings || !COMPARISONS.includes(op)) return '?';
  // Collations differ on letter case: true under either reading counts as true.
  return holds(op, order(a, b)) || holds(op, order(lowerAscii(a), lowerAscii(b))) ? 'T' : 'F';
}

/** Columns that hold a value in every row. */
const KEY_COLUMNS = ['id', '_id', 'uuid', 'rowid', 'ctid'];

/** The name of a key column, written id or t.id. Else ''. */
function keyColumn(toks: Tok[]): string {
  const last = toks.length - 1;
  if (toks.length !== 1 && (toks.length !== 3 || !isPunct(toks[1]!, '.'))) return '';
  const name = lowerAscii(toks[last]!.v);
  return (toks[last]!.t === 'w' || toks[last]!.t === 'q') && KEY_COLUMNS.includes(name) ? name : '';
}

/** "id is not null", "id > 0", "id <> ''" and "id in (select id from the same table)" hold for every row. */
function everyKey(toks: Tok[], table: string): boolean {
  let i = 1;
  while (i < toks.length && (isPunct(toks[i]!, '.') || isPunct(toks[i - 1]!, '.'))) i++;
  const key = keyColumn(toks.slice(0, i));
  if (key === '') return false;
  const rest = toks.slice(i);
  if (rest.length === 3 && rest[0]!.lv === 'is' && rest[1]!.lv === 'not' && rest[2]!.lv === 'null') return true;
  if (at(rest, 0).lv === 'in' && isPunct(at(rest, 1), '(') && at(rest, 2).lv === 'select') {
    let j = 3;
    while (j < rest.length && rest[j]!.lv !== 'from') j++;
    if (keyColumn(rest.slice(3, j)) !== key) return false;
    const from = readName(rest, j + 1);
    let k = from.next;
    if (at(rest, k).lv === 'as') k++;
    if (at(rest, k).t === 'w' && isPunct(at(rest, k + 1), ')')) k++;
    return table !== '' && lowerAscii(from.name) === lowerAscii(table) && k === rest.length - 1 && isPunct(rest[k]!, ')');
  }
  let op = '';
  let j = 0;
  while (j < rest.length && rest[j]!.t === 'p' && ['=', '<', '>', '!'].includes(rest[j]!.v)) {
    op += rest[j]!.v;
    j++;
  }
  const value = rest.slice(j);
  if ((op === '<>' || op === '!=') && value.length === 1 && value[0]!.t === 's' && value[0]!.v === '') return true;
  const x = numberOf(value);
  if (x === null) return false;
  if (op === '>' || op === '<>' || op === '!=') return compareNumbers(x, '0') <= 0;
  return op === '>=' && compareNumbers(x, '1') <= 0;
}

function condition(toks: Tok[], depth: number, table: string): string {
  if (toks.length === 0) return '?';
  if (depth > MAX_NESTING) return 'X';
  const ors = splitCondition(toks, 'or');
  if (ors.length > 1) {
    let allFalse = true;
    let unread = false;
    for (const part of ors) {
      const r = condition(part, depth + 1, table);
      if (r === 'T') return 'T';
      if (r === 'X') unread = true;
      if (r !== 'F') allFalse = false;
    }
    return unread ? 'X' : allFalse ? 'F' : '?';
  }
  const ands = splitCondition(toks, 'and');
  if (ands.length > 1) {
    let allTrue = true;
    let unread = false;
    for (const part of ands) {
      const r = condition(part, depth + 1, table);
      if (r === 'F') return 'F';
      if (r === 'X') unread = true;
      if (r !== 'T') allTrue = false;
    }
    return unread ? 'X' : allTrue ? 'T' : '?';
  }
  if (toks[0]!.lv === 'not') {
    const r = condition(toks.slice(1), depth + 1, table);
    return r === 'T' ? 'F' : r === 'F' ? 'T' : r;
  }
  if (isPunct(toks[0]!, '(') && isPunct(toks[toks.length - 1]!, ')')) {
    let wraps = true;
    for (let i = 1; i < toks.length - 1; i++) if (toks[i]!.d <= toks[0]!.d) wraps = false;
    if (wraps) return condition(toks.slice(1, -1), depth + 1, table);
  }
  const lit = literalOf(toks);
  if (lit !== null) {
    if (lit === '0' || lit === '' || lit === 'f' || lit === 'false') return 'F';
    return isDigit(lit.charAt(0)) || lit === 't' || lit === 'true' ? 'T' : '?';
  }
  if (everyKey(toks, table)) return 'T';
  for (let i = 1; i < toks.length; i++) {
    if (toks[i]!.lv === 'like' || toks[i]!.lv === 'ilike') {
      return i === toks.length - 2 && toks[i - 1]!.lv !== 'not' && toks[i + 1]!.t === 's' && (toks[i + 1]!.v === '%' || toks[i + 1]!.v === '%%') ? 'T' : '?';
    }
    if (toks[i]!.t !== 'p') continue;
    const op = toks[i]!.v;
    if (op !== '=' && op !== '<' && op !== '>' && op !== '!') continue;
    let j = i + 1;
    let full = op;
    while (j < toks.length && toks[j]!.t === 'p' && (toks[j]!.v === '=' || toks[j]!.v === '>')) {
      full += toks[j]!.v;
      j++;
    }
    const left = toks.slice(0, i);
    const right = toks.slice(j);
    const constant = compareLiterals(left, full, right);
    if (constant !== null) return constant;
    if ((full === '=' || full === '==') && sameText(left, right)) return 'T';
    return '?';
  }
  return '?';
}

const WHERE_END = ['returning', 'order', 'limit', 'option', 'settings', 'allow'];

/** True when toks[from..to) at depth d has a WHERE that can be false for some row. */
function hasWhere(toks: Tok[], from: number, to: number, d: number, table: string): boolean {
  for (let i = from; i < to; i++) {
    if (toks[i]!.d !== d || toks[i]!.lv !== 'where') continue;
    let j = i + 1;
    while (j < to && !(toks[j]!.d === d && WHERE_END.includes(toks[j]!.lv))) j++;
    const r = condition(toks.slice(i + 1, j), 0, table);
    return r !== 'T' && r !== 'X';
  }
  return false;
}

/** Literal text a dynamic statement runs: string pieces with a gap where a value is inserted. */
function literalSql(toks: Tok[], from: number, to: number): string {
  let out = '';
  for (let i = from; i < to; i++) {
    const tok = toks[i]!;
    if (tok.t === 's' || tok.t === 'b') {
      let v = '';
      for (let j = 0; j < tok.v.length; j++) {
        const c = tok.v.charAt(j);
        const c2 = tok.v.charAt(j + 1);
        if (c === '%' && (c2 === 'I' || c2 === 'L' || c2 === 's')) {
          v += ' ';
          j++;
        } else {
          v += c;
        }
      }
      out += v;
    } else if (tok.t === 'w' || tok.t === 'q') {
      out += ' ';
    }
  }
  return out;
}

/** SQL text run by SQL text is read this many levels deep. */
const MAX_LEVEL = 4;

function runLiteral(sql: string, level: number): SqlRead[] {
  if (trimWs(sql) === '') return [];
  if (level > MAX_LEVEL) return [unread()];
  return sqlFindings(sql, level + 1, 0).filter((f) => f.op !== 'other' || f.dynamic === true);
}

function readDrop(toks: Tok[], i: number, end: number): SqlRead {
  const k = dropKind(toks, i);
  if (k < 0) return finding('other', '');
  const kind = toks[k]!.lv;
  let temp = false;
  let view = false;
  for (let j = i + 1; j < k; j++) {
    if (toks[j]!.lv === 'temporary' || toks[j]!.lv === 'temp') temp = true;
    if (toks[j]!.lv === 'materialized') view = true;
  }
  let j = skipIfExists(toks, k + 1);
  if (kind === 'series' && at(toks, j).lv === 'from') j++;
  if (kind === 'owned' && at(toks, j).lv === 'by') {
    return { op: 'drop_other', object: readNames(toks, j + 1, end), destructive: true };
  }
  const object = readNames(toks, j, end);
  if (DROP_DATABASE_KINDS.includes(kind)) return finding('drop_database', object);
  if (kind === 'schema') return finding('drop_schema', object);
  if (DROP_TABLE_KINDS.includes(kind) && !view) {
    // session tables hold nothing durable
    const session = temp || (object.startsWith('#') && !object.includes(','));
    return { op: 'drop_table', object, destructive: !session };
  }
  return finding('drop_other', object);
}

const DROP_NOT_DATA = ['constraint', 'index', 'key', 'primary', 'foreign', 'check', 'unique', 'policy', 'projection', 'rule', 'trigger', 'feature', 'default', 'not', 'identity', 'expression', 'clustering', 'row', 'tag', 'masking'];

function readAlter(toks: Tok[], i: number, end: number): SqlRead {
  let j = i + 1;
  while (DROP_MODIFIERS.includes(at(toks, j).lv)) j++;
  const kind = at(toks, j).lv;
  j = skipIfExists(toks, j + 1);
  if (at(toks, j).lv === 'only') j++;
  const r = readName(toks, j);
  if (kind === 'database') {
    // SQL Server: SET OFFLINE takes the database away from everybody
    for (let k = r.next; k + 1 < end; k++) if (toks[k]!.lv === 'set' && toks[k + 1]!.lv === 'offline') return finding('other', `offline ${r.name}`);
  }
  if (kind !== 'table') return finding('ddl_alter', r.name);
  const d = toks[i]!.d;
  let drops = false;
  let data = false;
  for (let k = r.next; k < end; k++) {
    if (toks[k]!.d !== d || toks[k]!.t !== 'w') continue;
    const prev = at(toks, k - 1);
    const next = at(toks, k + 1);
    const actionStart = k === r.next || isPunct(prev, ',') || isPunct(prev, ')') || isPunct(prev, '*');
    if (toks[k]!.lv === 'drop' && actionStart) {
      drops = true;
      if (!DROP_NOT_DATA.includes(next.lv)) data = true;
    }
    if (toks[k]!.lv === 'truncate' && actionStart && next.lv === 'partition') return finding('truncate', r.name);
    if (toks[k]!.lv === 'delete' && actionStart && next.lv === 'where') return finding(hasWhere(toks, k, end, d, r.name) ? 'delete_where' : 'delete_all', r.name);
    if (toks[k]!.lv === 'update' && actionStart) return finding(hasWhere(toks, k, end, d, r.name) ? 'update_where' : 'update_all', r.name);
  }
  if (drops) return { op: 'alter_drop', object: r.name, destructive: data };
  return finding('ddl_alter', r.name);
}

const CREATE_WORDS = ['or', 'replace', 'alter', 'unique', 'temp', 'temporary', 'global', 'local', 'unlogged', 'materialized', 'external', 'foreign', 'recursive', 'virtual', 'transient', 'clustered', 'nonclustered', 'fulltext', 'spatial', 'definer', 'invoker', 'constraint', 'algorithm', 'sql', 'security', 'undefined', 'merge'];
const READ_HEADS = ['describe', 'desc', 'show', 'values', 'table', 'list', 'help', 'exists', 'summarize'];

/** MERGE that pairs every row, or none, and deletes all of them. */
function mergeDeletes(toks: Tok[], i: number, end: number, d: number): boolean {
  let on = -1;
  let result = '?';
  for (let j = i + 1; j < end; j++) {
    if (toks[j]!.d !== d) continue;
    if (toks[j]!.lv === 'on' && on < 0) on = j + 1;
    if (toks[j]!.lv !== 'when' || on < 0) continue;
    if (result === '?') result = condition(toks.slice(on, j), 0, '');
    const words: string[] = [];
    for (let k = j + 1; k < end && words.length < 8; k++) words.push(toks[k]!.lv);
    const text = words.join(' ');
    if (result === 'T' && text.startsWith('matched then delete')) return true;
    if (result === 'F' && text.startsWith('not matched by source then delete')) return true;
  }
  return false;
}

/** The arguments of a call whose parenthesis is at open. */
function callArgs(toks: Tok[], open: number): Tok[][] {
  const out: Tok[][] = [];
  let cur: Tok[] = [];
  const d = toks[open]!.d;
  for (let j = open + 1; j < toks.length && toks[j]!.d > d; j++) {
    if (toks[j]!.d === d + 1 && isPunct(toks[j]!, ',')) {
      out.push(cur);
      cur = [];
    } else cur.push(toks[j]!);
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/** Puts the database in front of the object names of a finding. */
function inDatabase(f: SqlRead, db: string): SqlRead {
  if (db === '' || f.op === 'other' || f.op === 'drop_database') return f;
  if (db.endsWith('.')) {
    // after \c in psql: a.b is a table of schema a, so the schema goes in between
    const base = db.slice(0, db.length - 1);
    return { ...f, object: f.object === '' ? base : f.object.split(', ').map((name) => (name.includes('.') ? `${base}.${name}` : `${base}.public.${name}`)).join(', ') };
  }
  const object = f.object === '' ? db : f.object.split(', ').map((name) => `${db}.${name}`).join(', ');
  return { ...f, object };
}

/** Database named by a libpq connection string. */
function connDatabase(conn: string): string {
  for (const word of splitWs(conn)) if (word.startsWith('dbname=')) return word.slice(7);
  return '';
}

/** Functions that destroy data or run SQL text when a statement calls them. */
function callFindings(toks: Tok[], from: number, level: number): SqlRead[] {
  const out: SqlRead[] = [];
  for (let i = from; i + 1 < toks.length; i++) {
    const fn = toks[i]!.lv;
    if (!['drop_chunks', 'lo_unlink', 'dblink', 'dblink_exec', 'schedule', 'schedule_in_database'].includes(fn) || !isPunct(toks[i + 1]!, '(')) continue;
    const args = callArgs(toks, i + 1);
    const text = args.map((a) => literalSql(a, 0, a.length));
    if (fn === 'drop_chunks') {
      // a limit in the past is a retention job, anything else reaches the newest rows
      const limit = args.slice(1);
      const past = limit.length > 0 && !limit.some((a) => a.some((t) => isPunct(t, '+'))) && limit.some((a) => a.some((t) => t.lv === 'interval'));
      out.push(finding(past ? 'delete_where' : 'delete_all', trimWs(text.length > 0 ? text[0]! : '')));
    } else if (fn === 'lo_unlink') {
      let table = '';
      let some = args.length === 1 && literalOf(args[0]!) !== null;
      for (let j = i + 2; j < toks.length; j++) {
        if (toks[j]!.d !== toks[i]!.d) continue;
        if (toks[j]!.lv === 'from' && table === '') table = readName(toks, j + 1).name;
        if (toks[j]!.lv === 'limit') some = true;
      }
      if (hasWhere(toks, i, toks.length, toks[i]!.d, table)) some = true;
      out.push(finding(some || table === '' ? 'delete_where' : 'delete_all', table));
    } else if (fn === 'dblink' || fn === 'dblink_exec') {
      const strings = args.filter((a) => a.some((t) => t.t === 's' || t.t === 'b')).map((a) => literalSql(a, 0, a.length));
      if (strings.length === 0) continue;
      const db = strings.length > 1 ? connDatabase(strings[0]!) : '';
      for (const f of runLiteral(strings[strings.length > 1 ? 1 : 0]!, level)) out.push(inDatabase(f, db));
    } else if (i > 1 && isPunct(toks[i - 1]!, '.') && toks[i - 2]!.lv === 'cron') {
      const other = fn === 'schedule_in_database';
      const sql = other ? (text.length > 2 ? text[2]! : '') : text.length > 0 ? text[text.length - 1]! : '';
      for (const f of runLiteral(sql, level)) out.push(inDatabase(f, other && text.length > 3 ? trimWs(text[3]!) : ''));
    }
  }
  return out;
}

/** Cypher: MATCH (n) DETACH DELETE n, or null when nothing is deleted. */
function readMatch(toks: Tok[], i: number, end: number): SqlRead | null {
  let gone = -1;
  let some = false;
  let label = '';
  for (let j = i + 1; j < end; j++) {
    const v = toks[j]!.lv;
    if (v === 'delete' && gone < 0) gone = j;
    if (v === 'where' || v === 'limit' || isPunct(toks[j]!, '{')) some = true;
    // a path only reaches nodes that are linked
    if (gone < 0 && isPunct(toks[j]!, '-')) some = true;
    if (gone < 0 && label === '' && isPunct(toks[j]!, ':')) label = at(toks, j + 1).v;
  }
  return gone < 0 ? null : finding(some ? 'delete_where' : 'delete_all', label);
}

/** Snowflake: REMOVE @stage/folder PATTERN = '.*' deletes stored files. One named file, or a narrower pattern, is ordinary work. */
function readRemove(toks: Tok[], i: number, end: number): SqlRead {
  let path = '';
  let j = i + 1;
  for (; j < end && toks[j]!.lv !== 'pattern'; j++) path += toks[j]!.v;
  if (!path.startsWith('@') || path.startsWith('@~')) return finding('other', '');
  const pattern = j < end ? toks[end - 1]!.v : '';
  const last = path.slice(path.lastIndexOf('/') + 1);
  const all = pattern === '' ? !path.includes('/') || !last.includes('.') : /^[.*]+$/.test(pattern);
  return finding('other', all ? `files ${path}` : '');
}

/** True when a query shows secrets of the Supabase vault, not when it hands one to a function call. */
function readsVault(toks: Tok[], head: number): boolean {
  const d = at(toks, head).d;
  let from = -1;
  for (let i = head + 1; i < toks.length && from < 0; i++) if (toks[i]!.d === d && toks[i]!.lv === 'from') from = i;
  if (from < 0 || !/(?:^|[.])decrypted_secrets$/.test(lowerAscii(readName(toks, from + 1).name))) return false;
  for (let i = head + 1; i < from; i++) if (toks[i]!.d === d && (toks[i]!.lv === 'decrypted_secret' || isPunct(toks[i]!, '*'))) return true;
  return false;
}

function readStatement(toks: Tok[], i: number, end: number, level: number): SqlRead[] {
  const kw = toks[i]!.lv;
  const d = toks[i]!.d;
  if (kw === 'match' && isPunct(at(toks, i + 1), '(')) {
    const gone = readMatch(toks, i, end);
    if (gone !== null) return [gone];
  }
  if (kw === 'drop') {
    const f = readDrop(toks, i, end);
    // Oracle: the tables of a user go with the user
    if (f.op === 'drop_other' && at(toks, i + 1).lv === 'user' && at(toks, end - 1).lv === 'cascade') return [finding('drop_schema', f.object)];
    return [f];
  }
  if (kw === 'truncate') {
    let j = i + 1;
    if (at(toks, j).lv === 'table' || at(toks, j).lv === 'database') j++;
    j = skipIfExists(toks, j);
    return [finding('truncate', readNames(toks, j, end))];
  }
  if (kw === 'delete') {
    let j = i + 1;
    while (at(toks, j).lv === 'low_priority' || at(toks, j).lv === 'quick' || at(toks, j).lv === 'ignore') j++;
    if (at(toks, j).lv === 'top') j = skipTop(toks, j + 1);
    if (at(toks, j).lv === 'from') j++;
    if (at(toks, j).lv === 'only') j++;
    const table = readName(toks, j).name;
    return [finding(hasWhere(toks, i, end, d, table) ? 'delete_where' : 'delete_all', table)];
  }
  if (kw === 'update') {
    if (updateSet(toks, i) < 0) return [finding('other', '')];
    let j = i + 1;
    while (UPDATE_MODIFIERS.includes(at(toks, j).lv) && at(toks, j + 1).lv !== 'set') {
      const top = toks[j]!.lv === 'top';
      j++;
      if (top) j = skipTop(toks, j);
    }
    const table = readName(toks, j).name;
    return [finding(hasWhere(toks, i, end, d, table) ? 'update_where' : 'update_all', table)];
  }
  if (kw === 'alter') return [readAlter(toks, i, end)];
  if (kw === 'remove' || kw === 'rm') return [readRemove(toks, i, end)];
  if (kw === 'create') {
    let j = i + 1;
    let temp = false;
    while (CREATE_WORDS.includes(at(toks, j).lv)) {
      if (at(toks, j).lv === 'temp' || at(toks, j).lv === 'temporary') temp = true;
      j++;
    }
    // the table that was there is gone
    const over = !temp && at(toks, i + 1).lv === 'or' && at(toks, i + 2).lv === 'replace' && at(toks, j).lv === 'table';
    j = skipIfExists(toks, j + 1);
    return [finding(over ? 'drop_table' : 'ddl_create', readName(toks, j).name)];
  }
  if (kw === 'grant' || kw === 'revoke' || kw === 'deny') {
    for (let j = i + 1; j < end; j++) {
      if (toks[j]!.lv !== 'on' || toks[j]!.d !== d) continue;
      let k = j + 1;
      if (['table', 'schema', 'database', 'sequence', 'function', 'all'].includes(at(toks, k).lv)) k++;
      return [finding('grant', readName(toks, k).name)];
    }
    return [finding('grant', '')];
  }
  if (kw === 'copy' || kw === 'unload' || kw === 'export') {
    let j = i + 1;
    const into = at(toks, j).lv === 'into';
    if (into) j++;
    const r = readName(toks, j);
    if (kw !== 'copy') return [finding('copy_out', r.name)];
    if (into) return [finding(r.name.startsWith('@') || at(toks, j).t === 's' ? 'copy_out' : 'insert', r.name)];
    for (let k = r.next; k < end; k++) {
      if (toks[k]!.d !== d) continue;
      if (toks[k]!.lv === 'to') return [finding('copy_out', r.name)];
      if (toks[k]!.lv === 'from') return [finding('insert', r.name)];
    }
    return [finding('other', r.name)];
  }
  if (kw === 'insert' && at(toks, i + 1).lv === 'overwrite') {
    let j = i + 2;
    while (['into', 'table', 'local'].includes(at(toks, j).lv)) j++;
    if (at(toks, j).lv === 'directory') return [finding('copy_out', at(toks, j + 1).v)];
    const r = readName(toks, j);
    return [finding(at(toks, r.next).lv === 'partition' ? 'insert' : 'truncate', r.name)];
  }
  if (kw === 'insert' || kw === 'replace' || kw === 'upsert' || kw === 'load') {
    for (let j = i + 1; j < end && j < i + 12; j++) {
      if (toks[j]!.lv === 'into') {
        if (at(toks, j + 1).lv === 'table') j++;
        return [finding('insert', readName(toks, j + 1).name)];
      }
    }
    return [finding('insert', '')];
  }
  if (kw === 'merge') {
    const j = at(toks, i + 1).lv === 'into' ? i + 2 : i + 1;
    let some = false;
    for (let k = i + 1; k + 1 < end; k++) if (toks[k]!.lv === 'then' && toks[k + 1]!.lv === 'delete') some = true;
    return [finding(mergeDeletes(toks, i, end, d) ? 'delete_all' : some ? 'delete_where' : 'update_where', readName(toks, j).name)];
  }
  if (kw === 'select' || kw === 'with' || kw === 'from') {
    let table = '';
    for (let j = i + 1; j < end; j++) {
      if (toks[j]!.d !== d) continue;
      if (toks[j]!.lv === 'into') {
        const next = at(toks, j + 1).lv;
        if (next === 'outfile' || next === 'dumpfile') return [finding('copy_out', at(toks, j + 2).v)];
      }
      if (toks[j]!.lv === 'from' && table === '') table = readName(toks, j + 1).name;
    }
    return [finding('select', table)];
  }
  if (READ_HEADS.includes(kw)) return [finding('select', '')];
  if (kw === 'pragma') {
    for (let j = i + 1; j < end; j++) if (isPunct(toks[j]!, '=')) return [finding('other', '')];
    return [finding('select', '')];
  }
  if (kw === 'do') {
    let body = '';
    for (let j = i + 1; j < end; j++) if (toks[j]!.t === 'b' || toks[j]!.t === 's') body += toks[j]!.v;
    const inner = runLiteral(body, level);
    return inner.length > 0 ? inner : [finding('other', '')];
  }
  if (EXEC_WORDS.includes(kw)) {
    // xp_cmdshell runs its text as a command on the server, written here the way psql does
    for (let j = i + 1; j < end && j < i + 7; j++) {
      if (toks[j]!.lv !== 'xp_cmdshell') continue;
      const cmd = trimWs(literalSql(toks, j + 1, end));
      return cmd === '' ? [unread()] : [finding('other', `\\! ${cmd}`)];
    }
    const inner = runLiteral(literalSql(toks, i + 1, end), level);
    if (inner.length > 0) return inner;
    return [finding('other', readName(toks, i + 1).name)];
  }
  if (kw === 'restore' && at(toks, i + 1).lv === 'database') {
    let over = false;
    for (let j = i + 2; j < end; j++) if (toks[j]!.lv === 'replace') over = true;
    return [{ op: 'other', object: readName(toks, i + 2).name, destructive: over }];
  }
  return [finding('other', '')];
}

/** Words that open a block and are followed by a statement. */
const LEAD_WORDS = ['begin', 'then', 'else', 'loop', 'try', 'atomic', 'end'];
const BODY_HEADS = ['select', 'with', 'insert', 'replace', 'update', 'delete', 'merge', 'create', 'alter', 'drop', 'truncate', 'copy', 'if', 'for', 'while', 'exec', 'execute', 'do', 'call', 'perform', 'begin'];
const NO_SCAN_HEADS = ['grant', 'revoke', 'deny', 'comment', 'do'];

/** Statements that say nothing themselves when a function they call does the work. */
const CALL_HEADS = ['select', 'call', 'perform'];

function classifyTokens(toks: Tok[], level: number): SqlRead[] {
  let head = 0;
  while (head < toks.length && toks[head]!.t === 'p') head++;
  while (LEAD_WORDS.includes(at(toks, head).lv) && (BODY_HEADS.includes(at(toks, head + 1).lv) || at(toks, head + 1).lv === 'try')) head++;
  if (head >= toks.length) return [];
  let kw = toks[head]!.lv;
  if (kw === 'explain' || kw === 'profile') {
    let analyze = false;
    let j = head + 1;
    while (j < toks.length && !['select', 'with', 'insert', 'update', 'delete', 'merge', 'create', 'execute', 'table', 'values', 'replace'].includes(toks[j]!.lv)) {
      if (toks[j]!.lv === 'analyze' || toks[j]!.lv === 'analyse') analyze = !['false', 'off'].includes(at(toks, j + 1).lv);
      j++;
    }
    if (!analyze || j >= toks.length) return [finding('select', '')];
    head = j;
    kw = toks[head]!.lv;
  }
  const known = KNOWN_HEADS.includes(kw);
  let scan = !NO_SCAN_HEADS.includes(kw);
  if (kw === 'create' || (kw === 'alter' && at(toks, head + 1).lv !== 'table')) {
    for (let j = head + 1; j < toks.length && j < head + 9; j++) if (ROUTINE_KINDS.includes(toks[j]!.lv)) scan = false;
    if (kw === 'alter') scan = false;
  }

  const starts: number[] = [];
  if (scan) {
    for (let i = head + 1; i < toks.length; i++) {
      if (!startsStatement(toks, i)) continue;
      // text that does not read as SQL only counts when a statement starts its own line
      if (!known && !toks[i]!.nl) continue;
      if (kw === 'merge' && toks[i]!.d === toks[head]!.d && !toks[i]!.nl) continue;
      starts.push(i);
    }
  }
  const inner: SqlRead[] = [];
  for (const i of starts) for (const f of readStatement(toks, i, statementEnd(toks, i), level)) inner.push(f);
  if (kw === 'copy') {
    // COPY t FROM PROGRAM 'curl ... | sh': the server runs the command
    for (let j = head + 1; j + 1 < toks.length; j++) {
      if (toks[j]!.lv === 'program' && toks[j + 1]!.t === 's' && ['from', 'to'].includes(at(toks, j - 1).lv)) inner.push(finding('other', `\\! ${toks[j + 1]!.v}`));
    }
    if (inner.length > 0) return readStatement(toks, head, toks.length, level).concat(inner);
  }
  const calls = scan ? callFindings(toks, head, level) : [];
  for (const f of calls) inner.push(f);
  // INSERT ... SELECT and GRANT keep their whole token run; the others stop at the next statement
  const end = kw === 'delete' || kw === 'update' || kw === 'drop' || kw === 'truncate' || EXEC_WORDS.includes(kw) ? statementEnd(toks, head) : toks.length;
  const main = readStatement(toks, head, end, level);
  if (['select', 'with', 'copy'].includes(kw) && readsVault(toks, head)) return main.concat(inner, [finding('other', 'vault secrets')]);
  if (inner.length > 0 && main.length === 1 && ((main[0]!.op === 'other' && main[0]!.dynamic !== true) || kw === 'with' || (calls.length > 0 && CALL_HEADS.includes(kw)))) return inner;
  return main.concat(inner);
}

const META_READS = ['l', 'z', 's', 'conninfo', 'encoding', 'echo', 'timing', 'x', 'h', 'help'];

/** psql and mysql backslash commands, sqlite dot commands, "source" and "system" lines. */
function classifyMeta(meta: string, level: number, copies: number): SqlRead {
  const words = splitWs(meta);
  const first = words[0]!;
  const arg = words.length > 1 ? words[1]! : '';
  if (first.startsWith('\\copy')) {
    // A copy body may hold any statement, so one that cannot be read gets the worst reading.
    if (copies >= MAX_NESTING) return finding('delete_all', '');
    const inner = sqlFindings(meta.slice(1), Math.max(level, 1), copies + 1);
    const worst = inner.find((f) => f.destructive) || inner.find((f) => f.dynamic === true);
    if (worst !== undefined) return worst;
    return inner.length > 0 ? inner[0]! : finding('other', '');
  }
  if (first.startsWith('\\!') || first === '.shell' || first === '.system' || first === 'system') return finding('other', meta);
  if (first.startsWith('\\d') || (first.startsWith('\\') && META_READS.includes(first.slice(1)))) return finding('select', arg);
  if (['.tables', '.schema', '.dump', '.indexes', '.indices', '.databases', '.headers', '.mode', '.show', '.help'].includes(first)) return finding('select', arg);
  if (first === '.import') return finding('insert', words[words.length - 1]!);
  if (first === '.restore') return { op: 'other', object: '', destructive: true }; // overwrites the open database, not the file it names
  return finding('other', arg);
}

/** True when a statement runs text held in a variable: the name of that variable, else ''. */
function dynamicVariable(toks: Tok[]): string {
  for (let i = 0; i < toks.length; i++) {
    if (!EXEC_WORDS.includes(toks[i]!.lv)) continue;
    let name = '';
    for (let j = i + 1; j < toks.length; j++) {
      if (toks[j]!.t === 's' || toks[j]!.t === 'b') return '';
      if (toks[j]!.t === 'w' && !['immediate', 'sp_executesql', 'from', 'using'].includes(toks[j]!.lv)) {
        if (toks[i]!.lv !== 'prepare' || at(toks, j - 1).lv === 'from') {
          if (name === '') name = toks[j]!.lv;
        }
      }
    }
    return name;
  }
  return '';
}

/** Database that \c, USE or ATTACH ... AS name opens: '' when the statement is none of them. */
function switchTo(stmt: Stmt): { alias: string; db: string } {
  const none = { alias: '', db: '' };
  if (stmt.meta !== '') {
    const words = splitWs(stmt.meta);
    if ((words[0] !== '\\c' && words[0] !== '\\connect') || words.length < 2 || words[1] === '-') return none;
    let db = words[1]!;
    const scheme = db.indexOf('://');
    if (scheme < 0 && db.includes('=')) return { alias: '', db: connDatabase(stmt.meta.slice(words[0]!.length)) };
    if (scheme >= 0) {
      // the address without the password and the options
      db = db.slice(scheme + 3);
      db = db.slice(db.lastIndexOf('@') + 1).split('?')[0]!;
    }
    return { alias: '', db };
  }
  const toks = stmt.toks;
  const head = at(toks, 0).lv;
  if (head === 'use') {
    let j = 1;
    if (['role', 'warehouse', 'secondary'].includes(at(toks, j).lv) && toks.length > 2) return none;
    if (['database', 'schema', 'catalog'].includes(at(toks, j).lv) && toks.length > 2) j++;
    return { alias: '', db: readName(toks, j).name };
  }
  if (head === 'attach') {
    let j = 1;
    if (at(toks, j).lv === 'database') j++;
    j = skipIfExists(toks, j);
    if ((at(toks, j).t === 's' || at(toks, j).t === 'q') && at(toks, j + 1).lv === 'as') return { alias: readName(toks, j + 2).name, db: at(toks, j).v };
  }
  return none;
}

/** The finding with the database it touches in its object, after \c, USE or ATTACH. */
function placed(f: SqlRead, db: string, files: Array<{ alias: string; db: string }>): SqlRead {
  if (f.op === 'other' || f.op === 'drop_database') return f;
  let moved = false;
  const names = f.object.split(', ').map((name) => {
    for (const file of files) {
      if (file.alias === '' || !lowerAscii(name).startsWith(`${lowerAscii(file.alias)}.`)) continue;
      moved = true;
      return file.db + name.slice(file.alias.length);
    }
    return name;
  });
  return moved ? { ...f, object: names.join(', ') } : inDatabase(f, db);
}

/** Table that a statement makes for sure: temporary, or with neither IF NOT EXISTS nor OR REPLACE. Else ''. */
function madeTable(toks: Tok[]): string {
  if (at(toks, 0).lv !== 'create') return '';
  let j = 1;
  let temp = false;
  while (['global', 'local', 'temp', 'temporary', 'unlogged'].includes(at(toks, j).lv)) {
    if (at(toks, j).lv === 'temp' || at(toks, j).lv === 'temporary') temp = true;
    j++;
  }
  if (at(toks, j).lv !== 'table') return '';
  const next = skipIfExists(toks, j + 1);
  return next === j + 1 || temp ? readName(toks, next).name : '';
}

function sqlFindings(text: string, level: number, copies: number): SqlRead[] {
  const out: SqlRead[] = [];
  let db = '';
  let made: string[] = [];
  const files: Array<{ alias: string; db: string }> = [];
  const stmts = readSql(text);
  for (let s = 0; s < stmts.length; s++) {
    const stmt = stmts[s]!;
    if (stmt.meta !== '') {
      out.push(placed(classifyMeta(stmt.meta, level, copies), db, files));
      const next = switchTo(stmt);
      if (next.db !== '') db = `${next.db}.`;
      continue;
    }
    const to = switchTo(stmt);
    if (to.alias !== '') files.unshift(to);
    else if (to.db !== '') db = to.db;
    const own = madeTable(stmt.toks);
    if (stmt.toks.some((tok) => tok.lv === 'rename')) made = [];
    for (const f0 of classifyTokens(stmt.toks, level)) {
      let f = placed(f0, db, files);
      if (f.op === 'ddl_create' && own !== '' && f0.object === own) made.push(lowerAscii(f.object));
      else if (f.destructive && f.object !== '' && ['drop_table', 'truncate', 'delete_all', 'update_all'].includes(f.op)) {
        // nothing is lost with a table that these statements made themselves
        const names = f.object.split(', ').map(lowerAscii);
        if (names.every((name) => made.includes(name))) f = { ...f, destructive: false };
        if (f.op === 'drop_table') made = made.filter((name) => !names.includes(name));
      }
      out.push(f);
    }
    if (stmt.gexec) {
      for (const f of runLiteral(literalSql(stmt.toks, 0, stmt.toks.length), level)) out.push(placed(f, db, files));
    }
    const variable = dynamicVariable(stmt.toks);
    if (variable === '') continue;
    for (let p = 0; p <= s; p++) {
      const toks = stmts[p]!.toks;
      if (!toks.some((tok) => tok.lv === variable) || !toks.some((tok) => tok.t === 's')) continue;
      for (const f of runLiteral(literalSql(toks, 0, toks.length), level)) if (f.destructive || f.dynamic === true) out.push(placed(f, db, files));
    }
  }
  return out;
}

/** One finding per SQL statement, in order. */
export function analyzeSql(text: string): SqlRead[] {
  let noted = false;
  return sqlFindings(text, 0, 0).filter((f) => {
    if (f.dynamic !== true) return true;
    const first = !noted;
    noted = true;
    return first;
  });
}

/* ------------------------------------------------------------------ */
/* MongoDB shell                                                        */
/* ------------------------------------------------------------------ */

/** t: 'w' word, 's' string, 'n' number, 'p' punctuation. */
interface JsTok {
  t: string;
  v: string;
  nl: boolean;
}

/** Longest shell text that is read, in UTF-16 units. */
const MAX_JS_TEXT = 262144;
/** Brackets open at once. Documents nest far less, so deeper text is not read on. */
const MAX_JS_DEPTH = 200;
/** Tokens looked at for one text, counted once per call they are nested in. */
const MAX_JS_WORK = 400000;

interface JsRead {
  toks: JsTok[];
  /** Reading stopped at a bracket nested too deeply. */
  deep: boolean;
}

function readJs(text: string): JsRead {
  const out: JsTok[] = [];
  const n = text.length;
  let depth = 0;
  let nl = true;
  let i = 0;
  while (i < n) {
    const c = text.charAt(i);
    const c2 = i + 1 < n ? text.charAt(i + 1) : '';
    if (c === '\n') {
      nl = true;
      i++;
      continue;
    }
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === '/' && c2 === '/') {
      i = lineEnd(text, i);
      continue;
    }
    if (c === '/' && c2 === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === '/' && out.length > 0 && out[out.length - 1]!.t === 'p' && !')]}'.includes(out[out.length - 1]!.v)) {
      // a regular expression literal is data
      const end = lineEnd(text, i);
      let j = i + 1;
      while (j < end && text.charAt(j) !== '/') j += text.charAt(j) === '\\' ? 2 : 1;
      if (j < end) {
        out.push({ t: 's', v: text.slice(i, j + 1), nl });
        nl = false;
        i = j + 1;
        continue;
      }
    }
    if (c === '\\') {
      // \$ or \" the shell left in the text
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      let v = '';
      while (j < n && text.charAt(j) !== c) {
        if (text.charAt(j) === '\\' && j + 1 < n) j++;
        v += text.charAt(j);
        j++;
      }
      if (v.endsWith('\\')) v = v.slice(0, -1);
      out.push({ t: 's', v, nl });
      nl = false;
      i = j + 1;
      continue;
    }
    if (isWordChar(c)) {
      let j = i;
      while (j < n && isWordChar(text.charAt(j))) j++;
      out.push({ t: isDigit(c) ? 'n' : 'w', v: text.slice(i, j), nl });
      nl = false;
      i = j;
      continue;
    }
    if (c === '?' && c2 === '.') {
      i++;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    if (c === ')' || c === ']' || c === '}') depth--;
    if (depth > MAX_JS_DEPTH) return { toks: out, deep: true };
    out.push({ t: 'p', v: c, nl });
    nl = false;
    i++;
  }
  return { toks: out, deep: false };
}

function jsAt(toks: JsTok[], i: number): JsTok {
  return i >= 0 && i < toks.length ? toks[i]! : { t: '', v: '', nl: false };
}

function jsIs(toks: JsTok[], i: number, v: string): boolean {
  const tok = jsAt(toks, i);
  return tok.t === 'p' && tok.v === v;
}

/** Index of the bracket that closes the one at i, or the end. */
function jsClose(toks: JsTok[], i: number): number {
  let depth = 0;
  for (let j = i; j < toks.length; j++) {
    if (toks[j]!.t !== 'p') continue;
    const v = toks[j]!.v;
    if (v === '(' || v === '[' || v === '{') depth++;
    if (v === ')' || v === ']' || v === '}') {
      depth--;
      if (depth === 0) return j;
    }
  }
  return toks.length;
}

/** Splits the tokens between from and to at top level commas. */
function jsArgs(toks: JsTok[], from: number, to: number): JsTok[][] {
  const out: JsTok[][] = [];
  let cur: JsTok[] = [];
  let depth = 0;
  for (let i = from; i < to; i++) {
    const tok = toks[i]!;
    if (tok.t === 'p') {
      if (tok.v === '(' || tok.v === '[' || tok.v === '{') depth++;
      if (tok.v === ')' || tok.v === ']' || tok.v === '}') depth--;
      if (tok.v === ',' && depth === 0) {
        out.push(cur);
        cur = [];
        continue;
      }
    }
    cur.push(tok);
  }
  if (cur.length > 0 || out.length > 0) out.push(cur);
  return out;
}

/** Value tokens of a key in an object literal, or null. */
function jsKey(obj: JsTok[], key: string): JsTok[] | null {
  if (!jsIs(obj, 0, '{')) return null;
  for (const pair of jsArgs(obj, 1, jsClose(obj, 0))) {
    if (pair.length > 1 && pair[0]!.t !== 'p' && pair[0]!.v === key && jsIs(pair, 1, ':')) return pair.slice(2);
  }
  return null;
}

function jsText(toks: JsTok[]): string {
  let out = '';
  for (const tok of toks) out += tok.v;
  return out;
}

/** True when a filter matches every document. */
function matchesAll(filter: JsTok[]): boolean {
  if (filter.length === 0) return true;
  const text = jsText(filter);
  return text === '{}' || text === 'null' || text === 'undefined' || text === '{_id:{$exists:true}}' || text === '{_id:{$ne:null}}' || text === '{$where:true}' || text === '{$expr:true}';
}

function jsLiteral(toks: JsTok[]): string {
  return toks.length === 1 && toks[0]!.t === 's' ? toks[0]!.v : '';
}

function isTrue(toks: JsTok[] | null): boolean {
  return toks !== null && (jsText(toks) === 'true' || jsText(toks) === '1');
}

const MONGO_READS = [
  'find', 'findOne', 'count', 'countDocuments', 'estimatedDocumentCount', 'distinct', 'stats', 'getIndexes', 'getCollectionNames',
  'getCollectionInfos', 'listCollections', 'listDatabases', 'getDBNames', 'explain', 'getUsers', 'getRoles', 'getName', 'version',
  'serverStatus', 'hostInfo', 'currentOp', 'dataSize', 'storageSize', 'totalSize', 'totalIndexSize', 'isCapped', 'watch', 'hello',
  'isMaster', 'status', 'conf', 'config', 'validate', 'getProfilingStatus', 'serverBuildInfo', 'getSiblings',
];
const MONGO_INSERTS = ['insert', 'insertOne', 'insertMany', 'save'];
const MONGO_UPDATE_ONE = ['updateOne', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace', 'findAndModify'];
const MONGO_CREATES = ['createCollection', 'createIndex', 'createIndexes', 'ensureIndex', 'createView'];
const MONGO_GRANTS = ['createUser', 'createRole', 'updateUser', 'updateRole', 'grantRolesToUser', 'grantPrivilegesToRole', 'grantRolesToRole', 'revokeRolesFromUser', 'changeUserPassword'];
const MONGO_DROP_OTHER = ['dropIndex', 'dropIndexes', 'dropUser', 'dropAllUsers', 'dropRole', 'dropAllRoles', 'dropSearchIndex'];

function mongoCommand(arg: JsTok[], db: string): SqlRead {
  if (jsKey(arg, 'dropDatabase') !== null) return finding('drop_database', db);
  const drop = jsKey(arg, 'drop');
  if (drop !== null) return finding('drop_table', jsLiteral(drop));
  const del = jsKey(arg, 'delete');
  if (del !== null) {
    let all = false;
    const list = jsKey(arg, 'deletes');
    if (list !== null && jsIs(list, 0, '[')) {
      for (const item of jsArgs(list, 1, jsClose(list, 0))) {
        const q = jsKey(item, 'q');
        const limit = jsKey(item, 'limit');
        if (q !== null && matchesAll(q) && !isTrue(limit)) all = true;
      }
    }
    return finding(all ? 'delete_all' : 'delete_where', jsLiteral(del));
  }
  const upd = jsKey(arg, 'update');
  if (upd !== null) {
    let all = false;
    const list = jsKey(arg, 'updates');
    if (list !== null && jsIs(list, 0, '[')) {
      for (const item of jsArgs(list, 1, jsClose(list, 0))) {
        const q = jsKey(item, 'q');
        if (q !== null && matchesAll(q) && isTrue(jsKey(item, 'multi'))) all = true;
      }
    }
    return finding(all ? 'update_all' : 'update_where', jsLiteral(upd));
  }
  if (jsKey(arg, 'shutdown') !== null) return finding('other', 'shutdown');
  if (jsKey(arg, 'dropIndexes') !== null || jsKey(arg, 'dropUser') !== null || jsKey(arg, 'dropAllUsersFromDatabase') !== null) return finding('drop_other', '');
  if (jsKey(arg, 'renameCollection') !== null) return { op: 'ddl_alter', object: '', destructive: isTrue(jsKey(arg, 'dropTarget')) };
  for (const key of ['ping', 'find', 'count', 'aggregate', 'distinct', 'listDatabases', 'listCollections', 'serverStatus', 'dbStats', 'collStats', 'buildInfo', 'getParameter', 'replSetGetStatus', 'hello', 'isMaster', 'currentOp']) {
    if (jsKey(arg, key) !== null) return finding('select', '');
  }
  return finding('other', '');
}

/** One method call on a chain. Null when the method says nothing about data. */
function mongoCall(method: string, args: JsTok[][], object: string, db: string): SqlRead | null {
  const first = args.length > 0 ? args[0]! : [];
  if (method === 'dropDatabase') return finding('drop_database', db);
  if (method === 'drop') return finding('drop_table', object);
  if (MONGO_DROP_OTHER.includes(method)) return finding('drop_other', object);
  if (method === 'deleteMany') return finding(matchesAll(first) ? 'delete_all' : 'delete_where', object);
  if (method === 'remove') {
    if (object === '' && first.length === 0) return null;
    const second = args.length > 1 ? args[1]! : [];
    const one = isTrue(second) || isTrue(jsKey(second, 'justOne'));
    return finding(matchesAll(first) && !one ? 'delete_all' : 'delete_where', object);
  }
  if (method === 'deleteOne' || method === 'findOneAndDelete') return finding('delete_where', object);
  if (method === 'updateMany') return finding(matchesAll(first) ? 'update_all' : 'update_where', object);
  if (method === 'update') {
    const multi = (args.length > 2 && isTrue(jsKey(args[2]!, 'multi'))) || (args.length > 3 && isTrue(args[3]!));
    return finding(matchesAll(first) && multi ? 'update_all' : 'update_where', object);
  }
  if (MONGO_UPDATE_ONE.includes(method)) return finding('update_where', object);
  if (method === 'bulkWrite') {
    for (let i = 0; i < first.length; i++) {
      if (!jsIs(first, i + 1, ':') || !jsIs(first, i + 2, '{')) continue;
      const filter = jsKey(first.slice(i + 2), 'filter');
      if (filter === null || !matchesAll(filter)) continue;
      if (first[i]!.v === 'deleteMany') return finding('delete_all', object);
      if (first[i]!.v === 'updateMany') return finding('update_all', object);
    }
    return finding('update_where', object);
  }
  if (method === 'aggregate') {
    // $out into the collection it reads replaces every document
    for (const arg of args) {
      for (let i = 0; i + 2 < arg.length; i++) {
        if (arg[i]!.t === 'p' || arg[i]!.v !== '$out' || !jsIs(arg, i + 1, ':')) continue;
        const other = jsKey(arg.slice(i + 2), 'db');
        if (other !== null && jsLiteral(other) !== db) continue;
        const to = jsKey(arg.slice(i + 2), 'coll') || arg.slice(i + 2, i + 3);
        if (object !== '' && jsLiteral(to) === object) return finding('drop_table', object);
      }
    }
    for (const arg of args) {
      for (const tok of arg) if (tok.t !== 'p' && (tok.v === '$out' || tok.v === '$merge')) return finding('insert', object);
    }
    return finding('select', object);
  }
  if (MONGO_INSERTS.includes(method)) return finding('insert', object);
  if (MONGO_CREATES.includes(method)) return finding('ddl_create', object);
  if (MONGO_GRANTS.includes(method)) return finding('grant', '');
  if (method === 'renameCollection') return { op: 'ddl_alter', object, destructive: args.length > 1 && isTrue(args[1]!) };
  if (method === 'adminCommand' || method === 'runCommand' || method === 'command') return mongoCommand(first, db);
  if (method === 'shutdownServer') return finding('other', 'shutdown');
  if (MONGO_READS.includes(method)) return finding('select', object);
  return null;
}

/** Returns the tokens that may still be looked at, below 0 when the rest was not read. */
function mongoScan(toks: JsTok[], startDb: string, out: SqlRead[], depth: number, work: number): number {
  let left = work - toks.length;
  if (left < 0) return left;
  if (depth > MAX_NESTING) {
    // Calls nested this deeply are not read: any of them could drop the database.
    if (toks.some((t) => t.t === 'p' && t.v === '(')) out.push(finding('drop_database', startDb));
    return left;
  }
  let db = startDb;
  let i = 0;
  while (i < toks.length) {
    const tok = toks[i]!;
    if (tok.t !== 'w') {
      i++;
      continue;
    }
    // shell helpers: "use shop", "show dbs"
    if (tok.nl && (tok.v === 'use' || tok.v === 'show') && jsAt(toks, i + 1).t === 'w' && !jsAt(toks, i + 1).nl) {
      if (tok.v === 'use') db = toks[i + 1]!.v;
      out.push(finding(tok.v === 'use' ? 'other' : 'select', tok.v === 'use' ? db : ''));
      i += 2;
      continue;
    }
    // a chain: name(.name | [expr] | (args))*
    let chainDb = db;
    let object = '';
    let pending = tok.v === 'db' ? '' : tok.v;
    let rooted = tok.v !== 'db';
    let j = i + 1;
    for (;;) {
      if (jsIs(toks, j, '.') && jsAt(toks, j + 1).t === 'w') {
        if (pending !== '' && !rooted) object = object === '' ? pending : `${object}.${pending}`;
        pending = toks[j + 1]!.v;
        rooted = false;
        j += 2;
        continue;
      }
      if (jsIs(toks, j, '[')) {
        const close = jsClose(toks, j);
        const name = jsLiteral(toks.slice(j + 1, close));
        if (pending !== '' && !rooted) object = object === '' ? pending : `${object}.${pending}`;
        pending = name;
        rooted = false;
        j = close + 1;
        continue;
      }
      if (jsIs(toks, j, '(')) {
        const close = jsClose(toks, j);
        const inner = toks.slice(j + 1, close);
        const args = jsArgs(toks, j + 1, close);
        const name = args.length > 0 ? jsLiteral(args[0]!) : '';
        if (pending === 'getSiblingDB' || pending === 'getDB' || (pending === 'db' && !rooted)) {
          chainDb = name;
          object = '';
        } else if (pending === 'getCollection' || pending === 'collection') {
          object = name;
        } else if (!rooted) {
          const f = mongoCall(pending, args, object, chainDb);
          if (f !== null) out.push(f.object === '' ? f : inDatabase(f, chainDb));
        }
        left = mongoScan(inner, chainDb, out, depth + 1, left);
        if (left < 0) return left;
        pending = '';
        j = close + 1;
        continue;
      }
      break;
    }
    i = j > i ? j : i + 1;
  }
  return left;
}

/** One finding per database call in MongoDB shell text, in order. */
export function analyzeMongo(text: string): SqlRead[] {
  const out: SqlRead[] = [];
  const cut = text.length > MAX_JS_TEXT;
  const read = readJs(cut ? text.slice(0, MAX_JS_TEXT) : text);
  const left = mongoScan(read.toks, '', out, 0, MAX_JS_WORK);
  // the part past a deep nest is not read: any call in it could drop the database
  if (read.deep && !out.some((f) => f.op === 'drop_database')) out.push(finding('drop_database', ''));
  if (left < 0 || cut) out.push(unread());
  if (out.length === 0 && trimWs(text) !== '') return [finding('other', '')];
  // a cursor chain such as find().count() is one read
  const merged: SqlRead[] = [];
  for (const f of out) {
    const last = merged.length > 0 ? merged[merged.length - 1]! : null;
    if (last !== null && last.op === 'select' && f.op === 'select' && (f.object === '' || f.object === last.object)) continue;
    merged.push(f);
  }
  return merged;
}

/* ------------------------------------------------------------------ */
/* Redis                                                                */
/* ------------------------------------------------------------------ */

const REDIS_READS = [
  'get', 'mget', 'keys', 'scan', 'info', 'ping', 'dbsize', 'ttl', 'pttl', 'type', 'exists', 'strlen', 'getrange', 'hget', 'hgetall',
  'hmget', 'hkeys', 'hvals', 'hlen', 'hexists', 'hscan', 'lrange', 'llen', 'lindex', 'smembers', 'scard', 'sismember', 'sscan',
  'srandmember', 'sinter', 'sunion', 'sdiff', 'zrange', 'zrangebyscore', 'zrevrange', 'zscore', 'zcard', 'zcount', 'zrank', 'zscan',
  'xrange', 'xrevrange', 'xlen', 'xread', 'xinfo', 'xpending', 'object', 'memory', 'slowlog', 'client', 'command', 'time', 'lastsave',
  'monitor', 'echo', 'role', 'randomkey', 'subscribe', 'psubscribe', 'pubsub', 'latency', 'bitcount', 'getbit', 'geopos', 'dump',
  'json.get', 'json.type', 'ft.search', 'ft.info', 'ft._list', 'select', 'auth', 'hello', '--scan', '--bigkeys', '--memkeys', '--hotkeys',
  '--stat', '--latency', '--latency-history', '--latency-dist',
];
const REDIS_INSERTS = ['set', 'setex', 'setnx', 'psetex', 'mset', 'msetnx', 'hset', 'hmset', 'hsetnx', 'lpush', 'rpush', 'sadd', 'zadd', 'xadd', 'publish', 'append', 'geoadd', 'pfadd', 'json.set', 'restore', 'setbit', 'setrange', 'getset', 'copy'];
const REDIS_UPDATES = ['incr', 'decr', 'incrby', 'decrby', 'incrbyfloat', 'hincrby', 'hincrbyfloat', 'zincrby', 'expire', 'pexpire', 'expireat', 'pexpireat', 'persist', 'rename', 'renamenx', 'move', 'lset', 'linsert', 'touch', 'rpoplpush', 'lmove', 'smove', 'xack', 'xgroup', 'xclaim'];
const REDIS_REMOVES = ['hdel', 'srem', 'zrem', 'lrem', 'ltrim', 'lpop', 'rpop', 'spop', 'zpopmin', 'zpopmax', 'zremrangebyscore', 'zremrangebyrank', 'xdel', 'xtrim', 'getdel', 'json.del', 'blpop', 'brpop'];

function redisCommand(words: string[]): SqlRead {
  const cmd = lowerAscii(words[0]!);
  const arg = words.length > 1 ? words[1]! : '';
  const sub = lowerAscii(arg);
  if (cmd === 'flushall' || cmd === 'flushdb') return finding('drop_database', '');
  // a replica throws its own data away
  if ((cmd === 'replicaof' || cmd === 'slaveof') && words.length > 2 && sub !== 'no') return finding('drop_database', '');
  if (cmd === 'del' || cmd === 'unlink') {
    const keys = words.slice(1);
    let many = keys.length === 0;
    for (const key of keys) {
      const low = lowerAscii(key);
      if (key.includes('*') || key.includes('?') || low.includes('--scan') || low.includes('keys ') || low === 'keys') many = true;
    }
    return finding(many ? 'delete_all' : 'delete_where', keys.join(' '));
  }
  if (cmd === 'eval' || cmd === 'evalsha' || cmd === 'eval_ro') {
    if (sub.includes('flushall') || sub.includes('flushdb')) return finding('drop_database', '');
    const deletes = sub.includes("'del'") || sub.includes('"del"') || sub.includes("'unlink'") || sub.includes('"unlink"');
    const lists = sub.includes("'keys'") || sub.includes('"keys"') || sub.includes("'scan'") || sub.includes('"scan"');
    if (deletes) return finding(lists ? 'delete_all' : 'delete_where', '');
    return finding(cmd === 'eval_ro' ? 'select' : 'other', '');
  }
  if (cmd === 'config') {
    if (sub === 'get') return finding('select', words.length > 2 ? words[2]! : '');
    return finding('other', words.length > 2 ? words[2]! : arg);
  }
  if (cmd === 'acl') return finding(['list', 'whoami', 'cat', 'getuser', 'users', 'log', 'help'].includes(sub) ? 'select' : 'grant', words.length > 2 ? words[2]! : '');
  if (cmd === 'cluster') return finding(['info', 'nodes', 'slots', 'shards', 'keyslot', 'countkeysinslot', 'myid', 'help'].includes(sub) ? 'select' : 'other', arg);
  if (cmd === 'shutdown') return finding('other', 'shutdown');
  if (cmd === 'debug') return finding('other', 'debug');
  if (REDIS_READS.includes(cmd)) return finding('select', arg);
  if (REDIS_INSERTS.includes(cmd)) return finding('insert', arg);
  if (REDIS_UPDATES.includes(cmd)) return finding('update_where', arg);
  if (REDIS_REMOVES.includes(cmd)) return finding('delete_where', arg);
  return finding('other', arg);
}

/** redis-cli command words after the connection flags. A single word holding several lines is read line by line. */
export function analyzeRedis(words: string[]): SqlRead[] {
  const list = words.filter((w) => w !== '');
  if (list.length === 0) return [];
  if (list.length > 1) return [redisCommand(list)];
  const out: SqlRead[] = [];
  for (const line of list[0]!.split('\n')) {
    const parts = splitWs(line);
    if (parts.length > 0 && !parts[0]!.startsWith('#')) out.push(redisCommand(parts));
  }
  return out;
}
