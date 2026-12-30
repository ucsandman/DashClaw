/**
 * Effect engine: posix shell parser.
 *
 * parsePosix(src) reads sh / bash / zsh text into the shared syntax tree of
 * types.ts. It is a recursive descent parser working straight on characters,
 * because shell tokens depend on where they stand. It never throws: on syntax
 * it cannot read it skips forward and sets ok to false.
 *
 * Written to be ported line by line to Python (hooks/dashclaw_engine/posix.py):
 * plain functions, one mutable state object, no regex.
 */

import type { Assign, Command, Compound, ListItem, Pipeline, Redirect, Script, Simple, Word, WordPart } from './types';

interface Pending {
  r: Redirect;
  delim: string;
  strip: boolean;
}

interface PState {
  s: string;
  i: number;
  n: number;
  ok: boolean;
  pending: Pending[];
  depth: number;
}

const STOP_PAREN = 1;
const STOP_BRACE = 2;
const STOP_THEN = 4;
const STOP_ELIF = 8;
const STOP_ELSE = 16;
const STOP_FI = 32;
const STOP_DO = 64;
const STOP_DONE = 128;
const STOP_ESAC = 256;
const STOP_CASE = 512;

const MAX_DEPTH = 40;

const CLOSERS: Record<string, number> = {
  '}': STOP_BRACE,
  then: STOP_THEN,
  elif: STOP_ELIF,
  else: STOP_ELSE,
  fi: STOP_FI,
  do: STOP_DO,
  done: STOP_DONE,
  esac: STOP_ESAC,
};

function isBlank(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\r';
}

function isMeta(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === ';' || c === '&' || c === '|' || c === '<' || c === '>' || c === '(' || c === ')';
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9';
}

function isNameStart(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
}

function isNameChar(c: string): boolean {
  return isNameStart(c) || isDigit(c);
}

function isHex(c: string): boolean {
  return isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

function isOctal(c: string): boolean {
  return c >= '0' && c <= '7';
}

function at(st: PState, k: number): string {
  // port: return '' past the end, exactly like charAt
  return st.s.charAt(st.i + k);
}

function startsAt(st: PState, text: string): boolean {
  return st.s.startsWith(text, st.i);
}

function emptyScript(ok: boolean): Script {
  return { items: [], ok: ok };
}

function pushLit(parts: WordPart[], v: string, q: 0 | 1 | 2): void {
  if (parts.length > 0) {
    const last = parts[parts.length - 1];
    if (last !== undefined && last.t === 'lit' && last.q === q) {
      last.v = last.v + v;
      return;
    }
  }
  parts.push({ t: 'lit', v: v, q: q });
}

/** Quote removed text of a word, with expansions left as their source form. */
export function wordLiteral(w: Word): string {
  let out = '';
  for (const p of w.parts) {
    if (p.t === 'lit') out += p.v;
    else if (p.t === 'var') out += '$' + p.name;
    else if (p.t === 'tilde') out += '~' + p.v;
    else if (p.t === 'arith') out += p.v;
  }
  return out;
}

/** True when the word is one plain unquoted literal. */
function plainText(w: Word): string {
  if (w.parts.length !== 1) return '';
  const p = w.parts[0];
  if (p === undefined || p.t !== 'lit' || p.q !== 0) return '';
  return p.v;
}

/* ------------------------------------------------------------------ */
/* Blanks, comments, newlines, heredoc bodies                           */
/* ------------------------------------------------------------------ */

function skipBlanks(st: PState): void {
  while (st.i < st.n) {
    const c = at(st, 0);
    if (isBlank(c)) {
      st.i += 1;
    } else if (c === '\\' && at(st, 1) === '\n') {
      st.i += 2;
    } else if (c === '\\' && at(st, 1) === '\r' && at(st, 2) === '\n') {
      st.i += 3;
    } else if (c === '#') {
      while (st.i < st.n && at(st, 0) !== '\n') st.i += 1;
    } else {
      break;
    }
  }
}

function readHeredocs(st: PState): void {
  const list = st.pending;
  st.pending = [];
  for (const p of list) {
    let body = '';
    let closed = false;
    while (st.i < st.n) {
      let end = st.s.indexOf('\n', st.i);
      if (end < 0) end = st.n;
      let line = st.s.slice(st.i, end);
      st.i = end < st.n ? end + 1 : end;
      if (line.endsWith('\r')) line = line.slice(0, line.length - 1);
      let probe = line;
      if (p.strip) {
        while (probe.startsWith('\t')) probe = probe.slice(1);
      }
      if (probe === p.delim) {
        closed = true;
        break;
      }
      body += (p.strip ? probe : line) + '\n';
    }
    void closed;
    p.r.heredoc = body;
  }
}

/** Skip blanks, comments and newlines. A newline hands pending heredocs their bodies. */
function skipNewlines(st: PState): void {
  while (st.i < st.n) {
    skipBlanks(st);
    if (at(st, 0) === '\n') {
      st.i += 1;
      if (st.pending.length > 0) readHeredocs(st);
    } else {
      break;
    }
  }
}

/** The run of non meta characters at the cursor, used to spot reserved words. */
function peekToken(st: PState): string {
  let j = st.i;
  while (j < st.n && !isMeta(st.s.charAt(j))) j += 1;
  return st.s.slice(st.i, j);
}

/* ------------------------------------------------------------------ */
/* Words                                                                */
/* ------------------------------------------------------------------ */

function parseSingle(st: PState, parts: WordPart[]): void {
  // cursor on the opening quote
  const end = st.s.indexOf("'", st.i + 1);
  if (end < 0) {
    pushLit(parts, st.s.slice(st.i + 1), 1);
    st.i = st.n;
    st.ok = false;
    return;
  }
  pushLit(parts, st.s.slice(st.i + 1, end), 1);
  st.i = end + 1;
}

function parseAnsi(st: PState, parts: WordPart[]): void {
  // cursor on the quote after the dollar
  st.i += 1;
  let out = '';
  let closed = false;
  while (st.i < st.n) {
    const c = at(st, 0);
    if (c === "'") {
      st.i += 1;
      closed = true;
      break;
    }
    if (c !== '\\') {
      out += c;
      st.i += 1;
      continue;
    }
    const d = at(st, 1);
    st.i += 2;
    if (d === 'n') out += '\n';
    else if (d === 't') out += '\t';
    else if (d === 'r') out += '\r';
    else if (d === 'a') out += String.fromCharCode(7);
    else if (d === 'b') out += String.fromCharCode(8);
    else if (d === 'e' || d === 'E') out += String.fromCharCode(27);
    else if (d === 'f') out += String.fromCharCode(12);
    else if (d === 'v') out += String.fromCharCode(11);
    else if (d === 'x') {
      let hex = '';
      while (hex.length < 2 && isHex(at(st, 0))) {
        hex += at(st, 0);
        st.i += 1;
      }
      if (hex === '') out += '\\x';
      else out += String.fromCharCode(parseInt(hex, 16));
    } else if (d === 'u' || d === 'U') {
      const max = d === 'u' ? 4 : 8;
      let hex = '';
      while (hex.length < max && isHex(at(st, 0))) {
        hex += at(st, 0);
        st.i += 1;
      }
      const code = hex === '' ? -1 : parseInt(hex, 16);
      if (code < 0 || code > 0x10ffff) out += '\\' + d + hex;
      else out += String.fromCodePoint(code); // port: chr(code)
    } else if (isOctal(d)) {
      let oct = d;
      while (oct.length < 3 && isOctal(at(st, 0))) {
        oct += at(st, 0);
        st.i += 1;
      }
      out += String.fromCharCode(parseInt(oct, 8) % 256);
    } else if (d === 'c') {
      if (st.i < st.n) st.i += 1;
    } else if (d === '') {
      out += '\\';
    } else {
      out += d;
    }
  }
  if (!closed) st.ok = false;
  pushLit(parts, out, 1);
}

/** Text of a balanced region ending at close, starting after an opener already consumed. Returns null when unbalanced. */
function scanBalanced(st: PState, open: string, close: string): string | null {
  let depth = 1;
  let j = st.i;
  while (j < st.n) {
    const c = st.s.charAt(j);
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === "'") {
      const e = st.s.indexOf("'", j + 1);
      if (e < 0) return null;
      j = e + 1;
      continue;
    }
    if (c === '"') {
      let k = j + 1;
      while (k < st.n && st.s.charAt(k) !== '"') {
        if (st.s.charAt(k) === '\\') k += 1;
        k += 1;
      }
      if (k >= st.n) return null;
      j = k + 1;
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) {
        const text = st.s.slice(st.i, j);
        st.i = j + 1;
        return text;
      }
    }
    j += 1;
  }
  return null;
}

function parseSubstitution(st: PState): Script {
  // cursor after the opening parenthesis
  if (st.depth >= MAX_DEPTH) {
    st.ok = false;
    const skipped = scanBalanced(st, '(', ')');
    if (skipped === null) st.i = st.n;
    return emptyScript(false);
  }
  st.depth += 1;
  const script = parseList(st, STOP_PAREN);
  st.depth -= 1;
  if (at(st, 0) === ')') {
    st.i += 1;
  } else {
    st.ok = false;
    script.ok = false;
  }
  return script;
}

function parseBacktick(st: PState, parts: WordPart[], q: 0 | 2): void {
  // cursor on the opening backtick
  st.i += 1;
  let inner = '';
  let closed = false;
  while (st.i < st.n) {
    const c = at(st, 0);
    if (c === '`') {
      st.i += 1;
      closed = true;
      break;
    }
    if (c === '\\') {
      const d = at(st, 1);
      if (d === '`' || d === '\\' || d === '$' || (q === 2 && d === '"')) {
        inner += d;
        st.i += 2;
        continue;
      }
    }
    inner += c;
    st.i += 1;
  }
  if (!closed) st.ok = false;
  let script: Script;
  if (st.depth >= MAX_DEPTH) {
    script = emptyScript(false);
  } else {
    const sub: PState = { s: inner, i: 0, n: inner.length, ok: true, pending: [], depth: st.depth + 1 };
    script = parseList(sub, 0);
    if (!sub.ok) script.ok = false;
  }
  if (!script.ok) st.ok = false;
  parts.push({ t: 'cmd', script: script, q: q });
}

function parseBraceVar(st: PState, parts: WordPart[], q: 0 | 2): void {
  // cursor on the opening brace after the dollar
  st.i += 1;
  const body = scanBalanced(st, '{', '}');
  if (body === null) {
    pushLit(parts, '${' + st.s.slice(st.i), q);
    st.i = st.n;
    st.ok = false;
    return;
  }
  let k = 0;
  let prefix = '';
  const first = body.charAt(0);
  if ((first === '#' || first === '!') && body.length > 1) {
    prefix = first;
    k = 1;
  }
  let name = '';
  if (isNameStart(body.charAt(k))) {
    while (k < body.length && isNameChar(body.charAt(k))) {
      name += body.charAt(k);
      k += 1;
    }
  } else if (k < body.length) {
    name = body.charAt(k);
    k += 1;
    while (isDigit(name) && k < body.length && isDigit(body.charAt(k))) {
      name += body.charAt(k);
      k += 1;
    }
  }
  if (name === '') {
    st.ok = false;
  }
  parts.push({ t: 'var', name: name, op: prefix + body.slice(k), q: q });
}

function parseDollar(st: PState, parts: WordPart[], q: 0 | 2): void {
  // cursor on the dollar
  const d = at(st, 1);
  if (d === '(') {
    if (at(st, 2) === '(') {
      const save = st.i;
      st.i += 3;
      const text = scanBalanced(st, '(', ')');
      if (text !== null && at(st, 0) === ')') {
        st.i += 1;
        parts.push({ t: 'arith', v: text });
        return;
      }
      st.i = save;
    }
    st.i += 2;
    const script = parseSubstitution(st);
    parts.push({ t: 'cmd', script: script, q: q });
    return;
  }
  if (d === '{') {
    st.i += 1;
    parseBraceVar(st, parts, q);
    return;
  }
  if (d === "'" && q === 0) {
    st.i += 1;
    parseAnsi(st, parts);
    return;
  }
  if (d === '"' && q === 0) {
    st.i += 1;
    parseDouble(st, parts);
    return;
  }
  if (isNameStart(d)) {
    let j = st.i + 1;
    while (j < st.n && isNameChar(st.s.charAt(j))) j += 1;
    parts.push({ t: 'var', name: st.s.slice(st.i + 1, j), op: '', q: q });
    st.i = j;
    return;
  }
  if (isDigit(d) || d === '@' || d === '*' || d === '#' || d === '?' || d === '$' || d === '!' || d === '-') {
    parts.push({ t: 'var', name: d, op: '', q: q });
    st.i += 2;
    return;
  }
  pushLit(parts, '$', q);
  st.i += 1;
}

function parseDouble(st: PState, parts: WordPart[]): void {
  // cursor on the opening quote
  st.i += 1;
  let any = false;
  let closed = false;
  while (st.i < st.n) {
    const c = at(st, 0);
    if (c === '"') {
      st.i += 1;
      closed = true;
      break;
    }
    any = true;
    if (c === '\\') {
      const d = at(st, 1);
      if (d === '$' || d === '`' || d === '"' || d === '\\') {
        pushLit(parts, d, 2);
        st.i += 2;
      } else if (d === '\n') {
        st.i += 2;
      } else {
        pushLit(parts, '\\', 2);
        st.i += 1;
      }
    } else if (c === '$') {
      parseDollar(st, parts, 2);
    } else if (c === '`') {
      parseBacktick(st, parts, 2);
    } else {
      pushLit(parts, c, 2);
      st.i += 1;
    }
  }
  if (!closed) st.ok = false;
  if (!any) pushLit(parts, '', 2);
}

function tildeAllowed(parts: WordPart[]): boolean {
  if (parts.length === 0) return true;
  if (parts.length !== 1) return false;
  const p = parts[0];
  if (p === undefined || p.t !== 'lit' || p.q !== 0) return false;
  // NAME=~ and NAME=a:~ in an assignment
  const v = p.v;
  const last = v.charAt(v.length - 1);
  if (last !== '=' && last !== ':') return false;
  const eq = v.indexOf('=');
  if (eq <= 0 || !isNameStart(v.charAt(0))) return false;
  for (let k = 1; k < eq; k += 1) {
    if (!isNameChar(v.charAt(k))) return false;
  }
  return true;
}

/** Read one word at the cursor. Returns null when the cursor is on a meta character. */
const EXTGLOB_RE = /^\([A-Za-z0-9_.,|*?\/-]+\)/;

function parseWord(st: PState): Word | null {
  const start = st.i;
  const parts: WordPart[] = [];
  while (st.i < st.n) {
    const c = at(st, 0);
    if (isMeta(c)) {
      if ((c === '<' || c === '>') && at(st, 1) === '(') {
        st.i += 2;
        const script = parseSubstitution(st);
        parts.push({ t: 'proc', script: script, dir: c });
        continue;
      }
      if (c === '(') {
        // rm !(keep.txt): a pattern of extglob, never the start of a subshell
        const group = EXTGLOB_RE.exec(st.s.slice(st.i, st.i + 200));
        const last = parts[parts.length - 1];
        if (group !== null && last !== undefined && last.t === 'lit' && last.q === 0 && '!?*+@'.indexOf(last.v.charAt(last.v.length - 1)) >= 0) {
          pushLit(parts, group[0], 0);
          st.i += group[0].length;
          continue;
        }
      }
      break;
    }
    if (c === '\\') {
      const d = at(st, 1);
      if (d === '') {
        pushLit(parts, '\\', 0);
        st.i += 1;
      } else if (d === '\n') {
        st.i += 2;
      } else {
        pushLit(parts, d, 1);
        st.i += 2;
      }
    } else if (c === "'") {
      parseSingle(st, parts);
    } else if (c === '"') {
      parseDouble(st, parts);
    } else if (c === '$') {
      parseDollar(st, parts, 0);
    } else if (c === '`') {
      parseBacktick(st, parts, 0);
    } else if (c === '~' && tildeAllowed(parts)) {
      let j = st.i + 1;
      while (j < st.n) {
        const u = st.s.charAt(j);
        if (isNameChar(u) || u === '.' || u === '-') j += 1;
        else break;
      }
      const after = st.s.charAt(j);
      if (after === '' || after === '/' || isMeta(after) || after === ':') {
        parts.push({ t: 'tilde', v: st.s.slice(st.i + 1, j) });
        st.i = j;
      } else {
        pushLit(parts, '~', 0);
        st.i += 1;
      }
    } else {
      // plain run
      let j = st.i + 1;
      while (j < st.n) {
        const u = st.s.charAt(j);
        if (isMeta(u) || u === '\\' || u === "'" || u === '"' || u === '$' || u === '`' || u === '~') break;
        j += 1;
      }
      pushLit(parts, st.s.slice(st.i, j), 0);
      st.i = j;
    }
  }
  if (st.i === start) return null;
  return { raw: st.s.slice(start, st.i), parts: parts };
}

/* ------------------------------------------------------------------ */
/* Redirections                                                         */
/* ------------------------------------------------------------------ */

const REDIR_OPS = ['<<<', '<<-', '&>>', '<<', '<&', '<>', '>>', '>&', '>|', '&>', '<', '>'];

/** Length of the fd digits when a redirect starts at the cursor, -1 when none does. */
function redirectAhead(st: PState): number {
  let j = st.i;
  while (j < st.n && isDigit(st.s.charAt(j))) j += 1;
  const c = st.s.charAt(j);
  const fdLen = j - st.i;
  if (c === '<' || c === '>') {
    if (st.s.charAt(j + 1) === '(' && fdLen === 0) return -1;
    return fdLen;
  }
  if (fdLen === 0 && c === '&' && st.s.charAt(j + 1) === '>') return 0;
  return -1;
}

function parseRedirect(st: PState, fdLen: number): Redirect {
  let fd: number | null = null;
  if (fdLen > 0) {
    fd = parseInt(st.s.slice(st.i, st.i + fdLen), 10);
    st.i += fdLen;
  }
  let op = '';
  for (const cand of REDIR_OPS) {
    if (startsAt(st, cand)) {
      op = cand;
      break;
    }
  }
  st.i += op.length;
  skipBlanks(st);
  let target = parseWord(st);
  if (target === null) {
    st.ok = false;
    target = { raw: '', parts: [] };
  }
  const r: Redirect = { fd: fd, op: op, target: target, heredoc: null, heredocQuoted: false };
  if (op === '<<' || op === '<<-') {
    let quoted = false;
    for (const p of target.parts) {
      if (p.t === 'lit' && p.q !== 0) quoted = true;
    }
    r.heredocQuoted = quoted;
    r.heredoc = '';
    st.pending.push({ r: r, delim: wordLiteral(target), strip: op === '<<-' });
  }
  return r;
}

function parseRedirects(st: PState): Redirect[] {
  const out: Redirect[] = [];
  while (st.i < st.n) {
    skipBlanks(st);
    const fdLen = redirectAhead(st);
    if (fdLen < 0) break;
    out.push(parseRedirect(st, fdLen));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Simple commands                                                      */
/* ------------------------------------------------------------------ */

/** Split NAME=value into an Assign, or return null. */
function asAssign(w: Word): Assign | null {
  const p = w.parts[0];
  if (p === undefined || p.t !== 'lit' || p.q !== 0) return null;
  const v = p.v;
  if (!isNameStart(v.charAt(0))) return null;
  let k = 1;
  while (k < v.length && isNameChar(v.charAt(k))) k += 1;
  // NAME[index]=value
  if (v.charAt(k) === '[') {
    const close = v.indexOf(']', k);
    if (close < 0) return null;
    k = close + 1;
  }
  const append = v.charAt(k) === '+';
  if (append) k += 1;
  if (v.charAt(k) !== '=') return null;
  let nameEnd = 1;
  while (nameEnd < v.length && isNameChar(v.charAt(nameEnd))) nameEnd += 1;
  const name = v.slice(0, nameEnd);
  const rest = v.slice(k + 1);
  const parts: WordPart[] = [];
  if (rest !== '') parts.push({ t: 'lit', v: rest, q: 0 });
  for (let j = 1; j < w.parts.length; j += 1) {
    const part = w.parts[j];
    if (part !== undefined) parts.push(part);
  }
  const eq = w.raw.indexOf('=');
  const a: Assign & { append?: boolean } = { name: name, value: { raw: w.raw.slice(eq + 1), parts: parts } };
  if (append) a.append = true; // NAME+=value
  return a;
}

function parseArrayValue(st: PState, a: Assign): void {
  // cursor on the opening parenthesis of NAME=( ... )
  const start = st.i;
  st.i += 1;
  const parts: WordPart[] = [];
  let closed = false;
  while (st.i < st.n) {
    skipNewlines(st);
    if (at(st, 0) === ')') {
      st.i += 1;
      closed = true;
      break;
    }
    const w = parseWord(st);
    if (w === null) {
      if (st.i < st.n) st.i += 1;
      st.ok = false;
      continue;
    }
    if (parts.length > 0) parts.push({ t: 'lit', v: ' ', q: 0 });
    for (const p of w.parts) parts.push(p);
  }
  if (!closed) st.ok = false;
  a.value = { raw: st.s.slice(start, st.i), parts: parts };
}

function parseSimple(st: PState): Simple {
  const cmd: Simple = { k: 'simple', assigns: [], words: [], redirects: [] };
  while (st.i < st.n) {
    skipBlanks(st);
    if (st.i >= st.n) break;
    const fdLen = redirectAhead(st);
    if (fdLen >= 0) {
      cmd.redirects.push(parseRedirect(st, fdLen));
      continue;
    }
    const w = parseWord(st);
    if (w === null) break;
    if (cmd.words.length === 0) {
      const a = asAssign(w);
      if (a !== null) {
        if (a.value.parts.length === 0 && at(st, 0) === '(') parseArrayValue(st, a);
        cmd.assigns.push(a);
        continue;
      }
    }
    cmd.words.push(w);
  }
  return cmd;
}

/* ------------------------------------------------------------------ */
/* Compound commands                                                    */
/* ------------------------------------------------------------------ */

function compound(k: Compound['k'], bodies: Script[], name: string, items: Word[]): Compound {
  return { k: k, bodies: bodies, name: name, items: items, redirects: [] };
}

function expectWord(st: PState, word: string): boolean {
  skipNewlines(st);
  if (peekToken(st) === word) {
    st.i += word.length;
    return true;
  }
  // "do" and "then" may follow a semicolon the list parser already consumed
  st.ok = false;
  return false;
}

function parseIf(st: PState): Compound {
  st.i += 2;
  const bodies: Script[] = [];
  bodies.push(parseList(st, STOP_THEN));
  expectWord(st, 'then');
  bodies.push(parseList(st, STOP_ELIF | STOP_ELSE | STOP_FI));
  while (st.i < st.n) {
    const tok = peekToken(st);
    if (tok === 'elif') {
      st.i += 4;
      bodies.push(parseList(st, STOP_THEN));
      expectWord(st, 'then');
      bodies.push(parseList(st, STOP_ELIF | STOP_ELSE | STOP_FI));
    } else if (tok === 'else') {
      st.i += 4;
      bodies.push(parseList(st, STOP_FI));
    } else {
      break;
    }
  }
  expectWord(st, 'fi');
  return compound('if', bodies, '', []);
}

function parseLoop(st: PState, wordLen: number): Compound {
  st.i += wordLen;
  const bodies: Script[] = [];
  bodies.push(parseList(st, STOP_DO));
  expectWord(st, 'do');
  bodies.push(parseList(st, STOP_DONE));
  expectWord(st, 'done');
  return compound('loop', bodies, '', []);
}

function parseFor(st: PState, wordLen: number): Compound {
  st.i += wordLen;
  skipBlanks(st);
  let name = '';
  const items: Word[] = [];
  if (startsAt(st, '((')) {
    st.i += 2;
    const text = scanBalanced(st, '(', ')');
    if (text === null || at(st, 0) !== ')') {
      st.ok = false;
    } else {
      st.i += 1;
      // no loop variable: the header itself, so a walker can tell "for ((;;))" from a counted loop
      name = '((' + text + '))';
    }
  } else {
    const w = parseWord(st);
    if (w === null) st.ok = false;
    else name = wordLiteral(w);
    skipNewlines(st);
    if (peekToken(st) === 'in') {
      st.i += 2;
      while (st.i < st.n) {
        skipBlanks(st);
        const item = parseWord(st);
        if (item === null) break;
        items.push(item);
      }
    }
  }
  skipBlanks(st);
  if (at(st, 0) === ';') st.i += 1;
  const bodies: Script[] = [];
  skipNewlines(st);
  if (peekToken(st) === '{') {
    st.i += 1;
    bodies.push(parseList(st, STOP_BRACE));
    expectWord(st, '}');
  } else {
    expectWord(st, 'do');
    bodies.push(parseList(st, STOP_DONE));
    expectWord(st, 'done');
  }
  return compound('for', bodies, name, items);
}

function parseCase(st: PState): Compound {
  st.i += 4;
  skipBlanks(st);
  const items: Word[] = [];
  const subject = parseWord(st);
  if (subject === null) st.ok = false;
  else items.push(subject);
  expectWord(st, 'in');
  const bodies: Script[] = [];
  while (st.i < st.n) {
    skipNewlines(st);
    if (st.i >= st.n) {
      st.ok = false;
      break;
    }
    if (peekToken(st) === 'esac') break;
    const before = st.i;
    // the patterns of an arm follow the subject as one word for each body
    let patterns = '';
    if (at(st, 0) === '(') st.i += 1;
    // patterns up to the closing parenthesis
    while (st.i < st.n) {
      skipBlanks(st);
      const c = at(st, 0);
      if (c === ')' || c === '\n' || c === '') break;
      if (c === '|') {
        st.i += 1;
        continue;
      }
      const pat = parseWord(st);
      if (pat === null) {
        st.i += 1;
        st.ok = false;
      } else patterns += (patterns === '' ? '' : '|') + pat.raw;
    }
    if (at(st, 0) === ')') st.i += 1;
    else st.ok = false;
    items.push({ raw: patterns, parts: [{ t: 'lit', v: patterns, q: 1 }] });
    bodies.push(parseList(st, STOP_ESAC | STOP_CASE));
    skipBlanks(st);
    if (startsAt(st, ';;&')) st.i += 3;
    else if (startsAt(st, ';;')) st.i += 2;
    else if (startsAt(st, ';&')) st.i += 2;
    if (st.i === before) {
      st.i += 1;
      st.ok = false;
    }
  }
  expectWord(st, 'esac');
  return compound('case', bodies, '', items);
}

function parseCond(st: PState): Simple {
  // [[ ... ]]: operators inside are plain words
  const cmd: Simple = { k: 'simple', assigns: [], words: [], redirects: [] };
  cmd.words.push({ raw: '[[', parts: [{ t: 'lit', v: '[[', q: 0 }] });
  st.i += 2;
  let closed = false;
  while (st.i < st.n) {
    skipNewlines(st);
    if (st.i >= st.n) break;
    if (peekToken(st) === ']]') {
      st.i += 2;
      cmd.words.push({ raw: ']]', parts: [{ t: 'lit', v: ']]', q: 0 }] });
      closed = true;
      break;
    }
    const c = at(st, 0);
    if (isMeta(c) && !((c === '<' || c === '>') && at(st, 1) === '(')) {
      let j = st.i;
      while (j < st.n && isMeta(st.s.charAt(j)) && !isBlank(st.s.charAt(j)) && st.s.charAt(j) !== '\n') j += 1;
      const op = st.s.slice(st.i, j);
      cmd.words.push({ raw: op, parts: [{ t: 'lit', v: op, q: 0 }] });
      st.i = j;
      continue;
    }
    const w = parseWord(st);
    if (w === null) {
      st.i += 1;
      st.ok = false;
    } else {
      cmd.words.push(w);
    }
  }
  if (!closed) st.ok = false;
  cmd.redirects = parseRedirects(st);
  return cmd;
}

function parseArithCommand(st: PState): Simple | null {
  // cursor on "((": returns null when it is really a nested subshell
  const save = st.i;
  st.i += 2;
  const text = scanBalanced(st, '(', ')');
  if (text === null || at(st, 0) !== ')') {
    st.i = save;
    return null;
  }
  st.i += 1;
  const raw = st.s.slice(save, st.i);
  const cmd: Simple = { k: 'simple', assigns: [], words: [{ raw: raw, parts: [{ t: 'lit', v: raw, q: 0 }] }], redirects: [] };
  cmd.redirects = parseRedirects(st);
  return cmd;
}

function funcBody(st: PState, name: string): Compound {
  skipNewlines(st);
  const body = parseCommand(st);
  const script: Script = { items: [{ pipeline: { cmds: [body], bang: false }, sep: '' }], ok: true };
  return compound('func', [script], name, []);
}

function parseCommand(st: PState): Command {
  skipBlanks(st);
  if (st.depth >= MAX_DEPTH) {
    st.ok = false;
    st.i = st.n;
    return { k: 'simple', assigns: [], words: [], redirects: [] };
  }
  const c = at(st, 0);
  if (c === '(') {
    if (at(st, 1) === '(') {
      const arith = parseArithCommand(st);
      if (arith !== null) return arith;
    }
    st.i += 1;
    st.depth += 1;
    const body = parseList(st, STOP_PAREN);
    st.depth -= 1;
    if (at(st, 0) === ')') st.i += 1;
    else st.ok = false;
    const sub = compound('subshell', [body], '', []);
    sub.redirects = parseRedirects(st);
    return sub;
  }
  let tok = peekToken(st);
  if (tok === 'coproc') {
    // coproc [NAME] command: the command runs in the background
    st.i += 6;
    skipBlanks(st);
    const save = st.i;
    const name = peekToken(st);
    if (name !== '' && name !== '{' && name !== '(') {
      st.i += name.length;
      skipBlanks(st);
      if (peekToken(st) !== '{' && at(st, 0) !== '(') st.i = save;
    }
    if (at(st, 0) === '(') {
      st.depth += 1;
      const run = parseCommand(st);
      st.depth -= 1;
      return run;
    }
    tok = peekToken(st);
  }
  let out: Compound | null = null;
  st.depth += 1;
  if (tok === '{') {
    st.i += 1;
    const body = parseList(st, STOP_BRACE);
    expectWord(st, '}');
    out = compound('group', [body], '', []);
  } else if (tok === 'if') {
    out = parseIf(st);
  } else if (tok === 'while') {
    out = parseLoop(st, 5);
  } else if (tok === 'until') {
    out = parseLoop(st, 5);
  } else if (tok === 'for') {
    out = parseFor(st, 3);
  } else if (tok === 'select') {
    out = parseFor(st, 6);
  } else if (tok === 'case') {
    out = parseCase(st);
  } else if (tok === 'function') {
    st.i += 8;
    skipBlanks(st);
    const w = parseWord(st);
    const name = w === null ? '' : wordLiteral(w);
    if (w === null) st.ok = false;
    skipBlanks(st);
    if (at(st, 0) === '(') {
      st.i += 1;
      skipBlanks(st);
      if (at(st, 0) === ')') st.i += 1;
      else st.ok = false;
    }
    out = funcBody(st, name);
  } else if (tok === '[[') {
    st.depth -= 1;
    return parseCond(st);
  }
  if (out !== null) {
    st.depth -= 1;
    const more = parseRedirects(st);
    for (const r of more) out.redirects.push(r);
    return out;
  }
  const simple = parseSimple(st);
  st.depth -= 1;
  if (at(st, 0) === '(' && simple.words.length === 1 && simple.assigns.length === 0 && simple.redirects.length === 0) {
    // name() body
    let j = st.i + 1;
    while (j < st.n && isBlank(st.s.charAt(j))) j += 1;
    if (st.s.charAt(j) === ')') {
      const first = simple.words[0];
      const name = first === undefined ? '' : wordLiteral(first);
      st.i = j + 1;
      st.depth += 1;
      const fn = funcBody(st, name);
      st.depth -= 1;
      return fn;
    }
  }
  return simple;
}

/* ------------------------------------------------------------------ */
/* Pipelines and lists                                                  */
/* ------------------------------------------------------------------ */

function parsePipeline(st: PState): Pipeline {
  const pipe: Pipeline = { cmds: [], bang: false };
  skipBlanks(st);
  while (peekToken(st) === '!') {
    pipe.bang = !pipe.bang;
    st.i += 1;
    skipBlanks(st);
  }
  pipe.cmds.push(parseCommand(st));
  while (st.i < st.n) {
    skipBlanks(st);
    if (at(st, 0) !== '|' || at(st, 1) === '|') break;
    st.i += 1;
    if (at(st, 0) === '&') st.i += 1;
    skipNewlines(st);
    if (st.i >= st.n) {
      st.ok = false;
      break;
    }
    pipe.cmds.push(parseCommand(st));
  }
  return pipe;
}

function isEmptyCommand(c: Command | undefined): boolean {
  if (c === undefined) return true;
  if (c.k !== 'simple') return false;
  return c.words.length === 0 && c.assigns.length === 0 && c.redirects.length === 0;
}

function parseList(st: PState, stop: number): Script {
  const items: ListItem[] = [];
  while (st.i < st.n) {
    skipNewlines(st);
    if (st.i >= st.n) break;
    const c = at(st, 0);
    if (c === ')') {
      if ((stop & STOP_PAREN) !== 0) break;
      st.ok = false;
      st.i += 1;
      continue;
    }
    if (c === ';') {
      if ((at(st, 1) === ';' || at(st, 1) === '&') && (stop & STOP_CASE) !== 0) break;
      st.ok = false;
      st.i += 1;
      continue;
    }
    if ((c === '&' && at(st, 1) !== '>') || c === '|') {
      st.ok = false;
      st.i += 1;
      continue;
    }
    const tok = peekToken(st);
    const closer = CLOSERS[tok];
    if (closer !== undefined && Object.prototype.hasOwnProperty.call(CLOSERS, tok)) {
      // port: plain dict lookup
      if ((stop & closer) !== 0) break;
      st.ok = false;
    }
    const before = st.i;
    const pipeline = parsePipeline(st);
    skipBlanks(st);
    let sep: ListItem['sep'] = '';
    const d = at(st, 0);
    if (d === '\n') {
      sep = ';';
    } else if (startsAt(st, '&&')) {
      sep = '&&';
      st.i += 2;
    } else if (startsAt(st, '||')) {
      sep = '||';
      st.i += 2;
    } else if (d === ';') {
      if (at(st, 1) !== ';' && at(st, 1) !== '&') {
        sep = ';';
        st.i += 1;
      } else if ((stop & STOP_CASE) === 0) {
        sep = ';';
        st.i += 2;
        st.ok = false;
      }
    } else if (d === '&' && at(st, 1) !== '>') {
      sep = '&';
      st.i += 1;
    }
    if (st.i === before) {
      // nothing was read: skip one character so the loop always advances
      st.i += 1;
      st.ok = false;
      continue;
    }
    if (pipeline.cmds.length === 1 && isEmptyCommand(pipeline.cmds[0])) {
      st.ok = false;
      continue;
    }
    items.push({ pipeline: pipeline, sep: sep });
  }
  const last = items[items.length - 1];
  if (last !== undefined && last.sep === ';' ) {
    // a trailing newline or semicolon is not an operator
    let trailing = true;
    let j = st.i;
    while (j < st.n) {
      const ch = st.s.charAt(j);
      if (!isBlank(ch) && ch !== '\n') {
        trailing = false;
        break;
      }
      j += 1;
    }
    if (trailing || st.i >= st.n) last.sep = '';
  }
  return { items: items, ok: true };
}

/** Parse posix shell text. Never throws. */
export function parsePosix(src: string): Script {
  const st: PState = { s: src, i: 0, n: src.length, ok: true, pending: [], depth: 0 };
  let script: Script;
  try {
    script = parseList(st, 0);
    if (st.pending.length > 0) readHeredocs(st);
  } catch {
    // port: except Exception (RecursionError included)
    return emptyScript(false);
  }
  script.ok = st.ok && script.ok;
  return script;
}
