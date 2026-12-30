/**
 * Effect engine: reads source code in an interpreter language and reports what
 * it does to the outside world (docs/guard-engine/engine-contract.md).
 *
 * How it works, in order:
 *   1. lex: one tokeniser for every language. Strings are decoded, comments are
 *      dropped, code inside interpolation holes is appended to the token list
 *      behind an 'eof' token, with the logical position of its string.
 *   2. collectBindings: imports, assignments, loop variables, parameters.
 *   3. collectBranches: which arm of an if, try or switch each token sits in, so
 *      that a name set in several arms is read once per possible value.
 *   4. evalRange: reads the literal value of an expression, following bindings.
 *   5. handleCall: looks the canonical name of every call up in API tables.
 *
 * It is a pattern reader, not an interpreter. It never throws.
 *
 * Text that could not be read is written as `$name` inside an otherwise literal
 * argument ("rm -rf $dir"), and the finding is marked dynamic. An argument with
 * no literal text at all is ''.
 */
import type { CodeFinding } from './types';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

interface Part {
  v: string;
  hole: boolean;
  /** Token range of the hole once lexed. */
  a: number;
  b: number;
}

interface Tok {
  /** id, num, str, cmd (backticks), p (punctuation), m (member access), nl, re, eof */
  t: string;
  v: string;
  parts: Part[] | null;
  /** nl: indent of the next line. str: 1 for a symbol, 2 for a word list, 3 for bytes. */
  n: number;
  /** White space before the token. */
  sp: boolean;
  /** Logical position: the index of the host token for tokens of a hole. */
  pos: number;
}

interface Arg {
  name: string;
  a: number;
  b: number;
}

interface Binding {
  name: string;
  pos: number;
  from: number;
  to: number;
  /** path, val, aug, push, elem, param, key */
  kind: string;
  /** path: canonical name. param: function name. key: member name. */
  path: string;
  a: number;
  b: number;
  idx: number;
}

interface Val {
  /** Text. For bytes, one character per byte. */
  s: string;
  /** Some of s is literal text from the source. */
  lit: boolean;
  /** Some of the value is built at run time. */
  dyn: boolean;
  bytes: boolean;
  /** Came out of a decoder. */
  enc: boolean;
  /** An encoded payload that could not be read. */
  bad: boolean;
  /** Came from the network. */
  net: boolean;
  /** Holds file content or the whole environment. */
  data: boolean;
  /** Came from a recursive directory walk. */
  rec: boolean;
  num: boolean;
  /** Name shown for the value when it cannot be read. */
  hole: string;
  /** Canonical dotted name: "os.system", "socket.socket()". */
  path: string;
  items: Val[] | null;
  keys: string[] | null;
  /** The value is exactly the content of this file. */
  file: string;
  /** The content of this file is a part of the value. */
  holds: string;
  /** Index of the '(' of the call that made the value, or -1. */
  call: number;
}

interface Found {
  f: CodeFinding;
  pos: number;
  seq: number;
}

interface Chain {
  arms: number;
  /** One of the arms always runs. */
  full: boolean;
  /** try and switch: more than one arm can run. */
  soft: boolean;
  nodes: number[];
}

interface Region {
  a: number;
  b: number;
  chain: number;
  idx: number;
}

interface BranchNode {
  up: number;
  chain: number;
  idx: number;
}

interface St {
  lang: string;
  toks: Tok[];
  match: number[];
  parent: number[];
  binds: Binding[];
  /** Bindings of a name, by position. */
  byName: Map<string, number[]>;
  chains: Chain[];
  regions: Region[];
  nodes: BranchNode[];
  /** Index in nodes of the innermost arm around each token, or -1. Empty when there are no arms. */
  branch: number[];
  /** Names of functions defined in the source. */
  funcs: Set<string>;
  /** Call sites by last name: index of '('. */
  sites: Map<string, number[]>;
  /** Every member or function name called. */
  called: Set<string>;
  /** Names that may stand for the environment or for a module that holds it. */
  envNames: Set<string>;
  over: Array<{ name: string; val: Val }>;
  pick: Map<number, number>;
  touched: Map<number, number>;
  budget: number;
  /** Steps left for the whole source. When used up, every call gets a small budget. */
  work: number;
  /** Values that do not depend on a choice of loop item, by token range. */
  memo: Map<number, Val>;
  /** Values that hold for the current choice only. */
  near: Map<number, Val>;
  /** Grows whenever a value was cut short. */
  cuts: number;
  /** Grows whenever a value depends on a choice or was cut short. */
  volatile: number;
  out: Found[];
  seq: number;
  /** String tokens already reported as SQL. */
  claimed: Set<number>;
  stars: string[];
  depth: number;
  /** Tokens that may still be looked at. When used up, the rest of the source counts as not readable. */
  steps: number;
  /** Links of `x += ...` being followed. */
  links: number;
  /** The last statement and the last list element that stmtEnd read. */
  lineEnd: { a: number; b: number };
  listEnd: { a: number; b: number };
  cwd: string;
}

/* ------------------------------------------------------------------ */
/* Characters and decoders                                             */
/* ------------------------------------------------------------------ */

function lowerAscii(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9' && c !== '';
}

function isIdStart(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || (c !== '' && c > '\u007f');
}

function isIdChar(c: string): boolean {
  return isIdStart(c) || isDigit(c);
}

function isBlank(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\r' || c === '\f';
}

function hexVal(s: string): number {
  if (s === '' || !/^[0-9A-Fa-f]+$/.test(s)) return -1;
  return parseInt(s, 16);
}

function chr(n: number): string {
  if (n < 0 || n > 0x10ffff || n !== n) return '';
  return String.fromCodePoint(n); // port: chr(n)
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Generic power of two decoder. Returns null when a character is outside the alphabet. */
function decodeBits(text: string, alphabet: string, bits: number): string | null {
  const out: string[] = [];
  let acc = 0;
  let have = 0;
  for (const c of text) {
    if (c === '=' || c === '\n' || c === '\r' || c === ' ' || c === '\t') continue;
    const v = alphabet.indexOf(c);
    if (v < 0) return null;
    acc = acc * (1 << bits) + v;
    have += bits;
    if (have >= 8) {
      have -= 8;
      const div = 1 << have;
      out.push(String.fromCharCode(Math.floor(acc / div)));
      acc = acc % div;
    }
  }
  return out.join('');
}

function decodeBase64(text: string): string | null {
  return decodeBits(text.split('-').join('+').split('_').join('/'), B64, 6);
}

function decodeHex(text: string): string | null {
  const t = text.split(' ').join('').split('\n').join('').split(':').join('');
  if (t.length % 2 !== 0) return null;
  const out: string[] = [];
  for (let i = 0; i < t.length; i += 2) {
    const v = hexVal(t.slice(i, i + 2));
    if (v < 0) return null;
    out.push(String.fromCharCode(v));
  }
  return out.join('');
}

function rot13(text: string): string {
  const out: string[] = [];
  for (const c of text) {
    if ((c >= 'a' && c <= 'm') || (c >= 'A' && c <= 'M')) out.push(String.fromCharCode(c.charCodeAt(0) + 13));
    else if ((c >= 'n' && c <= 'z') || (c >= 'N' && c <= 'Z')) out.push(String.fromCharCode(c.charCodeAt(0) - 13));
    else out.push(c);
  }
  return out.join('');
}

function percentDecode(text: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const v = text.charAt(i) === '%' && i + 3 <= text.length ? hexVal(text.slice(i + 1, i + 3)) : -1;
    if (v >= 0) {
      out.push(String.fromCharCode(v));
      i += 3;
    } else {
      out.push(text.charAt(i));
      i += 1;
    }
  }
  return utf8(out.join(''));
}

/** Bytes (one character per byte) to text. Bad sequences keep their bytes. */
function utf8(s: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    let need = 0;
    let v = c;
    if (c >= 0xc2 && c <= 0xdf) {
      need = 1;
      v = c & 31;
    } else if (c >= 0xe0 && c <= 0xef) {
      need = 2;
      v = c & 15;
    } else if (c >= 0xf0 && c <= 0xf4) {
      need = 3;
      v = c & 7;
    }
    let good = need > 0 && i + need < s.length;
    for (let k = 1; good && k <= need; k += 1) {
      const d = s.charCodeAt(i + k);
      if (d < 0x80 || d > 0xbf) good = false;
      else v = v * 64 + (d & 63);
    }
    if (good && (v > 0x10ffff || (v >= 0xd800 && v <= 0xdfff))) good = false;
    if (good) {
      out.push(chr(v));
      i += need + 1;
    } else {
      out.push(s.charAt(i));
      i += 1;
    }
  }
  return out.join('');
}

function utf16(s: string): string {
  const out: string[] = [];
  for (let i = 0; i + 1 < s.length; i += 2) {
    out.push(String.fromCharCode(s.charCodeAt(i) + 256 * s.charCodeAt(i + 1)));
  }
  return out.join('');
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface Bits {
  s: string;
  /** Position in bits. */
  p: number;
  bad: boolean;
}

function takeBits(b: Bits, n: number): number {
  let v = 0;
  for (let i = 0; i < n; i += 1) {
    const at = Math.floor(b.p / 8);
    if (at >= b.s.length) {
      b.bad = true;
      return 0;
    }
    v += ((b.s.charCodeAt(at) >> (b.p % 8)) & 1) * 2 ** i;
    b.p += 1;
  }
  return v;
}

/** Canonical Huffman table: key is length * 65536 + code. */
function huffman(lengths: number[]): Map<number, number> {
  const table = new Map<number, number>();
  let code = 0;
  for (let len = 1; len <= 15; len += 1) {
    for (let sym = 0; sym < lengths.length; sym += 1) {
      if (lengths[sym] === len) {
        table.set(len * 65536 + code, sym);
        code += 1;
      }
    }
    code *= 2;
  }
  return table;
}

function readSym(b: Bits, table: Map<number, number>): number {
  let code = 0;
  for (let len = 1; len <= 15; len += 1) {
    code = code * 2 + takeBits(b, 1);
    if (b.bad) return -1;
    const sym = table.get(len * 65536 + code);
    if (sym !== undefined) return sym;
  }
  b.bad = true;
  return -1;
}

/** Raw deflate. Null when the data is broken or unreasonably large. */
function inflate(s: string): string | null {
  const b: Bits = { s, p: 0, bad: false };
  const out: number[] = [];
  let last = 0;
  while (last === 0) {
    last = takeBits(b, 1);
    const type = takeBits(b, 2);
    if (b.bad || type === 3) return null;
    if (type === 0) {
      b.p = Math.ceil(b.p / 8) * 8;
      const len = takeBits(b, 16);
      takeBits(b, 16);
      for (let i = 0; i < len && !b.bad; i += 1) out.push(takeBits(b, 8));
      if (b.bad) return null;
      continue;
    }
    const lit: number[] = [];
    const dist: number[] = [];
    if (type === 1) {
      for (let i = 0; i < 288; i += 1) lit.push(i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8);
      for (let i = 0; i < 30; i += 1) dist.push(5);
    } else {
      const nl = takeBits(b, 5) + 257;
      const nd = takeBits(b, 5) + 1;
      const nc = takeBits(b, 4) + 4;
      const cl: number[] = [];
      for (let i = 0; i < 19; i += 1) cl.push(0);
      for (let i = 0; i < nc; i += 1) cl[CL_ORDER[i] as number] = takeBits(b, 3);
      const ct = huffman(cl);
      const all: number[] = [];
      while (all.length < nl + nd) {
        const sym = readSym(b, ct);
        if (b.bad) return null;
        if (sym < 16) all.push(sym);
        else {
          const prev = sym === 16 ? all[all.length - 1] || 0 : 0;
          const rep = sym === 16 ? 3 + takeBits(b, 2) : sym === 17 ? 3 + takeBits(b, 3) : 11 + takeBits(b, 7);
          for (let i = 0; i < rep; i += 1) all.push(prev);
        }
      }
      for (let i = 0; i < nl + nd; i += 1) (i < nl ? lit : dist).push(all[i] as number);
    }
    const lt = huffman(lit);
    const dt = huffman(dist);
    for (;;) {
      const sym = readSym(b, lt);
      if (b.bad || out.length > 1000000) return null;
      if (sym === 256) break;
      if (sym < 256) {
        out.push(sym);
        continue;
      }
      const lb = LEN_BASE[sym - 257];
      if (lb === undefined) return null;
      const len = lb + takeBits(b, LEN_EXTRA[sym - 257] as number);
      const ds = readSym(b, dt);
      const db = ds < 0 ? undefined : DIST_BASE[ds];
      if (b.bad || db === undefined) return null;
      const from = out.length - (db + takeBits(b, DIST_EXTRA[ds] as number));
      if (b.bad || from < 0) return null;
      for (let i = 0; i < len; i += 1) out.push(out[from + i] as number);
    }
  }
  return out.map((n) => String.fromCharCode(n)).join('');
}

/** zlib, gzip or raw deflate. */
function unzip(s: string): string | null {
  if (s.length > 18 && s.charCodeAt(0) === 0x1f && s.charCodeAt(1) === 0x8b) {
    const flags = s.charCodeAt(3);
    let p = 10;
    if (flags & 4) p += 2 + s.charCodeAt(p) + 256 * s.charCodeAt(p + 1);
    if (flags & 8) p = s.indexOf('\0', p) + 1;
    if (flags & 16) p = s.indexOf('\0', p) + 1;
    if (flags & 2) p += 2;
    return inflate(s.slice(p));
  }
  if (s.length > 2 && s.charCodeAt(0) % 16 === 8 && (s.charCodeAt(0) * 256 + s.charCodeAt(1)) % 31 === 0) {
    const z = inflate(s.slice(2));
    if (z !== null) return z;
  }
  return inflate(s);
}

/* ------------------------------------------------------------------ */
/* Lexer                                                                */
/* ------------------------------------------------------------------ */

const REGEX_WORDS = new Set([
  'return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'yield', 'await',
  'if', 'unless', 'while', 'until', 'and', 'or', 'not', 'split', 'grep', 'map', 'when', 'then', 'puts', 'print', 'x',
]);

const PUNCT3 = ['===', '!==', '**=', '...', '<=>', '||=', '&&=', '??=', '//=', '>>>', '<<=', '>>='];
const PUNCT2 = [
  '==', '!=', '<=', '>=', '=>', '->', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '.=', '|=', '&=', '^=',
  '**', '++', '--', '<<', '>>', ':=', '=~', '!~', '..', '//',
];

function mkTok(t: string, v: string, sp: boolean): Tok {
  return { t, v, parts: null, n: 0, sp, pos: 0 };
}

function litPart(v: string): Part {
  return { v, hole: false, a: 0, b: 0 };
}

function closerOf(c: string): string {
  if (c === '(') return ')';
  if (c === '[') return ']';
  if (c === '{') return '}';
  if (c === '<') return '>';
  return c;
}

/** End of a bracketed region that starts after an opener. Skips quoted text. Returns the index of the closer or the end. */
function skipBraces(src: string, i: number, open: string, close: string): number {
  let depth = 1;
  let p = i;
  while (p < src.length) {
    const c = src.charAt(p);
    if (c === '\\') {
      p += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let q = p + 1;
      while (q < src.length && src.charAt(q) !== c) q += src.charAt(q) === '\\' ? 2 : 1;
      if (q < src.length) p = q;
    } else if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return p;
    }
    p += 1;
  }
  return src.length;
}

/** A variable written inside a perl, php or powershell string. Returns the end index, or the start when there is none. */
function varInString(src: string, i: number, lang: string): number {
  let p = i + 1;
  if (src.charAt(p) === '{') return skipBraces(src, p + 1, '{', '}') + 1;
  if (lang === 'powershell' && src.charAt(p) === '(') return skipBraces(src, p + 1, '(', ')') + 1;
  if (!isIdStart(src.charAt(p))) return i;
  while (isIdChar(src.charAt(p)) || (lang === 'powershell' && src.charAt(p) === ':' && isIdStart(src.charAt(p + 1)))) p += 1;
  if (lang === 'powershell') return p;
  const c = src.charAt(p);
  if (c === '[' && /[$0-9A-Za-z_'"]/.test(src.charAt(p + 1))) return skipBraces(src, p + 1, '[', ']') + 1;
  if (lang === 'perl' && c === '{') return skipBraces(src, p + 1, '{', '}') + 1;
  if (c === '-' && src.charAt(p + 1) === '>') {
    let q = p + 2;
    if (lang === 'perl' && src.charAt(q) === '{') return skipBraces(src, q + 1, '{', '}') + 1;
    if (lang === 'php' && isIdStart(src.charAt(q))) {
      while (isIdChar(src.charAt(q))) q += 1;
      return q;
    }
  }
  return p;
}

interface StrRead {
  parts: Part[];
  end: number;
}

/**
 * Read string content from i up to the closer. interp: '' none, 'f' python
 * holes, '$' javascript holes, '#' ruby holes, 'v' perl, php and powershell variables.
 */
function readString(src: string, i: number, open: string, close: string, lang: string, interp: string, escapes: string): StrRead {
  const parts: Part[] = [];
  let buf: string[] = [];
  let p = i;
  let depth = 0;
  const flush = (): void => {
    if (buf.length > 0) parts.push(litPart(buf.join('')));
    buf = [];
  };
  const hole = (text: string): void => {
    flush();
    parts.push({ v: text, hole: true, a: 0, b: 0 });
  };
  while (p < src.length) {
    if (src.startsWith(close, p)) {
      if (depth === 0) {
        // PowerShell and SQL style doubled quotes
        if (lang === 'powershell' && close.length === 1 && src.charAt(p + 1) === close) {
          buf.push(close);
          p += 2;
          continue;
        }
        flush();
        return { parts, end: p + close.length };
      }
      depth -= 1;
    } else if (open !== close && src.startsWith(open, p)) depth += 1;
    const c = src.charAt(p);
    if (c === '\\' && escapes !== 'raw' && lang !== 'powershell') {
      const d = src.charAt(p + 1);
      if (escapes === 'sq') {
        if (d === '\\' || d === close || d === open) {
          buf.push(d);
          p += 2;
        } else {
          buf.push(c);
          p += 1;
        }
        continue;
      }
      p += 2;
      if (d === 'n') buf.push('\n');
      else if (d === 't') buf.push('\t');
      else if (d === 'r') buf.push('\r');
      else if (d === 'a') buf.push('\u0007');
      else if (d === 'b') buf.push('\b');
      else if (d === 'f') buf.push('\f');
      else if (d === 'v') buf.push('\u000b');
      else if (d === 'e' && lang !== 'python' && lang !== 'node') buf.push('\u001b');
      else if (d === '\r' && src.charAt(p) === '\n') p += 1;
      else if (d === '\n') buf.push(lang === 'php' || lang === 'perl' ? '\n' : '');
      else if (d === 'x' || d === 'u' || d === 'U') {
        if (src.charAt(p) === '{') {
          const e = src.indexOf('}', p);
          const v = e < 0 ? -1 : hexVal(src.slice(p + 1, e));
          if (v >= 0) {
            buf.push(chr(v));
            p = e + 1;
          } else buf.push(d);
        } else {
          let w = d === 'x' ? 2 : d === 'u' ? 4 : 8;
          if (d === 'x' && hexVal(src.charAt(p + 1)) < 0) w = 1;
          const v = hexVal(src.slice(p, p + w));
          if (v >= 0) {
            buf.push(chr(v));
            p += w;
          } else buf.push('\\' + d);
        }
      } else if (d >= '0' && d <= '7' && d !== '') {
        let v = 0;
        let k = p - 1;
        while (k < p + 2 && src.charAt(k) >= '0' && src.charAt(k) <= '7' && src.charAt(k) !== '') {
          v = v * 8 + (src.charCodeAt(k) - 48);
          k += 1;
        }
        buf.push(chr(v));
        p = k;
      } else if (d === '\\' || d === '"' || d === "'" || d === '`' || d === '$' || d === '/' || d === '@' || d === '#') buf.push(d);
      else if (d === close || d === open) buf.push(d);
      else if (lang === 'python' || lang === 'php') buf.push('\\' + d);
      else buf.push(d);
      continue;
    }
    if (c === '`' && lang === 'powershell' && escapes !== 'raw') {
      const d = src.charAt(p + 1);
      buf.push(d === 'n' ? '\n' : d === 't' ? '\t' : d === 'r' ? '\r' : d === '0' ? '\0' : d);
      p += 2;
      continue;
    }
    if (interp === 'f' && (c === '{' || c === '}')) {
      if (src.charAt(p + 1) === c) {
        buf.push(c);
        p += 2;
        continue;
      }
      if (c === '{') {
        const e = skipBraces(src, p + 1, '{', '}');
        let text = src.slice(p + 1, e);
        const m = /(?:![rsa])?(?::[^\]\[(){}'"]*)?$/.exec(text);
        if (m && m[0] !== '') text = text.slice(0, text.length - m[0].length);
        if (text.endsWith('=')) text = text.slice(0, text.length - 1);
        hole(text);
        p = e + 1;
        continue;
      }
    }
    if ((interp === '$' && c === '$' && src.charAt(p + 1) === '{') || (interp === '#' && c === '#' && src.charAt(p + 1) === '{')) {
      const e = skipBraces(src, p + 2, '{', '}');
      hole(src.slice(p + 2, e));
      p = e + 1;
      continue;
    }
    if (interp === 'v') {
      if (c === '$' || (c === '@' && lang === 'perl')) {
        const e = varInString(src, p, lang);
        if (e > p) {
          let text = src.slice(p, e);
          if (text.charAt(1) === '{') text = lang === 'perl' && /^[$@]\{ *\\/.test(text) ? text.slice(2).replace(/^ *\\/, '').replace(/\}$/, '') : c + text.slice(2, text.length - 1);
          else if (text.charAt(1) === '(') text = text.slice(1);
          hole(text);
          p = e;
          continue;
        }
      }
      if (c === '{' && lang === 'php' && src.charAt(p + 1) === '$') {
        const e = skipBraces(src, p + 1, '{', '}');
        hole(src.slice(p + 1, e));
        p = e + 1;
        continue;
      }
    }
    buf.push(c);
    p += 1;
  }
  flush();
  return { parts, end: src.length };
}

interface Heredoc {
  at: number;
  tag: string;
  indent: boolean;
  strip: boolean;
  interp: boolean;
  cmd: boolean;
}

function stripIndent(body: string): string {
  const lines = body.split('\n');
  let min = -1;
  for (const l of lines) {
    const t = l.replace(/^[ \t]+/, '');
    if (t === '') continue;
    const w = l.length - t.length;
    if (min < 0 || w < min) min = w;
  }
  return min <= 0 ? body : lines.map((l) => (l.replace(/^[ \t]+/, '') === '' ? '' : l.slice(min))).join('\n');
}

function isOperandEnd(t: Tok | undefined): boolean {
  if (!t) return false;
  if (t.t === 'num' || t.t === 'str' || t.t === 'cmd' || t.t === 're') return true;
  if (t.t === 'id') return !REGEX_WORDS.has(t.v);
  return t.t === 'p' && (t.v === ')' || t.v === ']' || t.v === '}');
}

/** Tokens of one stretch of source, appended to out. */
function lexInto(lang: string, src: string, out: Tok[], logical: number): void {
  let i = 0;
  let sp = false;
  const pendingDocs: Heredoc[] = [];
  const start = out.length;
  const py = lang === 'python';
  const js = lang === 'node';
  const rb = lang === 'ruby';
  const pl = lang === 'perl';
  const php = lang === 'php';
  const ps = lang === 'powershell';
  const n = src.length;
  const push = (t: string, v: string): Tok => {
    const k = mkTok(t, v, sp);
    k.pos = logical >= 0 ? logical : out.length;
    out.push(k);
    sp = false;
    return k;
  };
  const pushStr = (parts: Part[], t: string): Tok => {
    const k = push(t, '');
    k.parts = parts;
    return k;
  };
  const prev = (): Tok | undefined => (out.length > start ? out[out.length - 1] : undefined);
  if (src.startsWith('#!')) {
    const e = src.indexOf('\n');
    i = e < 0 ? n : e;
  }
  if (php && logical < 0) {
    const e = src.indexOf('<?');
    if (e >= 0) i = e;
  }
  while (i < n) {
    const c = src.charAt(i);
    const d = src.charAt(i + 1);
    if (c === '\n') {
      i += 1;
      // heredoc bodies start on the next line
      while (pendingDocs.length > 0) {
        const h = pendingDocs.shift() as Heredoc;
        let p = i;
        let bodyEnd = n;
        let next = n;
        while (p < n) {
          let e = src.indexOf('\n', p);
          if (e < 0) e = n;
          const line = src.slice(p, e).replace(/\r$/, '');
          if ((h.indent ? line.replace(/^[ \t]+/, '') : line) === h.tag) {
            bodyEnd = p;
            next = e;
            break;
          }
          p = e + 1;
        }
        let body = src.slice(i, bodyEnd);
        if (h.strip) body = stripIndent(body);
        const r = h.interp
          ? readString(body, 0, '\0', '\0', lang, rb ? '#' : 'v', '')
          : { parts: [litPart(body)], end: 0 };
        (out[h.at] as Tok).parts = r.parts;
        i = next < n ? next + 1 : n;
      }
      if ((rb && src.startsWith('=begin', i)) || (pl && /^=[a-z]/.test(src.slice(i, i + 2)))) {
        const e = src.indexOf(rb ? '\n=end' : '\n=cut', i);
        const f = e < 0 ? -1 : src.indexOf('\n', e + 1);
        i = f < 0 ? n : f;
      }
      if ((rb || pl) && (/^__END__(?:\r?\n|$)/.test(src.slice(i, i + 10)) || src.startsWith('__DATA__\n', i))) i = n;
      let w = 0;
      while (src.charAt(i + w) === ' ' || src.charAt(i + w) === '\t') w += 1;
      const after = src.charAt(i + w);
      if (py && (after === '\n' || after === '\r' || after === '#' || after === '')) {
        i += w;
        continue;
      }
      push('nl', '').n = w;
      i += w;
      sp = true;
      continue;
    }
    if (isBlank(c)) {
      sp = true;
      i += 1;
      continue;
    }
    if (c === '\\' && (d === '\n' || d === '\r')) {
      i += d === '\r' ? 3 : 2;
      sp = true;
      continue;
    }
    // comments
    if (c === '#' && !js && !(php && d === '[')) {
      const e = src.indexOf('\n', i);
      i = e < 0 ? n : e;
      continue;
    }
    if ((js || php) && c === '/' && d === '/') {
      const e = src.indexOf('\n', i);
      i = e < 0 ? n : e;
      continue;
    }
    if ((js || php) && c === '/' && d === '*') {
      const e = src.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
      sp = true;
      continue;
    }
    if (ps && c === '<' && d === '#') {
      const e = src.indexOf('#>', i + 2);
      i = e < 0 ? n : e + 2;
      sp = true;
      continue;
    }
    if (php && c === '<' && d === '?') {
      i += src.startsWith('<?php', i) ? 5 : 2;
      continue;
    }
    if (php && c === '?' && d === '>') {
      const e = src.indexOf('<?', i + 2);
      push('p', ';');
      i = e < 0 ? n : e;
      continue;
    }
    // numbers
    if (isDigit(c)) {
      let p = i;
      while (isIdChar(src.charAt(p)) || (src.charAt(p) === '.' && isDigit(src.charAt(p + 1)))) p += 1;
      push('num', src.slice(i, p));
      i = p;
      continue;
    }
    // python prefixed strings
    if (py && (c === '"' || c === "'" || isIdStart(c))) {
      const m = /^([rRbBuUfFtT]{0,2})("""|'''|"|')/.exec(src.slice(i, i + 5));
      if (m) {
        const pre = lowerAscii(m[1] as string);
        const q = m[2] as string;
        const from = i + pre.length + q.length;
        const r = readString(src, from, q, q, lang, pre.includes('f') || pre.includes('t') ? 'f' : '', pre.includes('r') ? 'raw' : '');
        pushStr(r.parts, 'str').n = pre.includes('b') ? 3 : 0;
        i = r.end;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      if (ps && out.length > start && src.charAt(i - 1) === '@' && prev()?.v === '@') {
        // here string
        out.pop();
        const e = src.indexOf('\n' + c + '@', i);
        const from = src.indexOf('\n', i) + 1;
        const body = src.slice(from, e < 0 ? n : e);
        pushStr(c === '"' ? readString(body, 0, '\0', '\0', lang, 'v', '').parts : [litPart(body)], 'str');
        i = e < 0 ? n : e + 3;
        continue;
      }
      const interp = c === "'" ? '' : js ? '' : rb ? '#' : 'v';
      const r = readString(src, i + 1, c, c, lang, interp, c === "'" && !js ? (ps ? 'raw' : 'sq') : '');
      pushStr(r.parts, 'str');
      i = r.end;
      continue;
    }
    if (c === '`' && !ps && !py) {
      const r = readString(src, i + 1, c, c, lang, js ? '$' : rb ? '#' : 'v', '');
      pushStr(r.parts, js ? 'str' : 'cmd');
      i = r.end;
      continue;
    }
    if (ps && c === '`') {
      i += 2;
      continue;
    }
    // heredocs
    if ((rb || pl) && c === '<' && d === '<') {
      const m = /^<<([~-]?)(["'`]?)([A-Za-z_][A-Za-z0-9_]*)(["'`]?)/.exec(src.slice(i, i + 80));
      const pv = prev();
      if (m && m[2] === m[4] && (!isOperandEnd(pv) || (pv?.t === 'id' && sp && (m[1] !== '' || m[2] !== '')) || (pl && m[2] !== ''))) {
        const k = push(m[2] === '`' ? 'cmd' : 'str', '');
        k.parts = [];
        pendingDocs.push({ at: out.length - 1, tag: m[3] as string, indent: m[1] !== '', strip: m[1] === '~', interp: m[2] !== "'", cmd: m[2] === '`' });
        i += (m[0] as string).length;
        continue;
      }
    }
    if (php && src.startsWith('<<<', i)) {
      const m = /^<<<[ \t]*(["']?)([A-Za-z_][A-Za-z0-9_]*)["']?\r?\n/.exec(src.slice(i, i + 100));
      if (m) {
        let p = i + (m[0] as string).length;
        const from = p;
        let end = n;
        let next = n;
        while (p < n) {
          let e = src.indexOf('\n', p);
          if (e < 0) e = n;
          const lead = src.slice(p, e).replace(/^[ \t]+/, '');
          if (lead.startsWith(m[2] as string) && !isIdChar(lead.charAt((m[2] as string).length))) {
            end = p;
            next = e - lead.length + (m[2] as string).length;
            break;
          }
          p = e + 1;
        }
        const body = src.slice(from, end > from ? end - 1 : end);
        pushStr(m[1] === "'" ? [litPart(body)] : readString(body, 0, '\0', '\0', lang, 'v', '').parts, 'str');
        i = next;
        continue;
      }
    }
    // perl glob operator
    if (pl && c === '<' && (!isOperandEnd(prev()) || prev()?.t === 'id')) {
      const m = /^<([^<> \n;]*[*][^<> \n;]*)>/.exec(src.slice(i, i + 200));
      if (m) {
        push('id', 'glob');
        push('p', '(');
        pushStr([litPart(m[1] as string)], 'str');
        push('p', ')');
        i += (m[0] as string).length;
        continue;
      }
    }
    // ruby percent literals
    if (rb && c === '%' && (!isOperandEnd(prev()) || (prev()?.t === 'id' && sp && !isBlank(d)))) {
      const m = /^%([wWiIqQx]?)([^A-Za-z0-9 \t\n=])/.exec(src.slice(i, i + 3));
      if (m) {
        const kind = m[1] as string;
        const op = m[2] as string;
        const lower = kind === 'w' || kind === 'i' || kind === 'q';
        const r = readString(src, i + (m[0] as string).length, op, closerOf(op), lang, lower ? '' : '#', lower ? 'sq' : '');
        const k = pushStr(r.parts, kind === 'x' ? 'cmd' : 'str');
        if (kind === 'w' || kind === 'W' || kind === 'i' || kind === 'I') k.n = 2;
        i = r.end;
        continue;
      }
    }
    // ruby symbols
    if (rb && c === ':' && d !== ':' && !(out.length > start && !sp && prev()?.t === 'id')) {
      if (d === '"') {
        const r = readString(src, i + 2, '"', '"', lang, '#', '');
        pushStr(r.parts, 'str').n = 1;
        i = r.end;
        continue;
      }
      if (isIdStart(d)) {
        let p = i + 1;
        while (isIdChar(src.charAt(p))) p += 1;
        if ((src.charAt(p) === '!' || src.charAt(p) === '?') && src.charAt(p + 1) !== '=') p += 1;
        pushStr([litPart(src.slice(i + 1, p))], 'str').n = 1;
        i = p;
        continue;
      }
    }
    if (rb && c === '$' && d !== '' && !isIdStart(d) && !isBlank(d)) {
      push('id', src.slice(i, i + 2)); // $1 $' $` $!
      i += 2;
      continue;
    }
    if (rb && c === '?' && d !== '' && !isBlank(d) && d !== '\n' && !isOperandEnd(prev()) && !isIdChar(src.charAt(i + 2))) {
      pushStr([litPart(d)], 'str'); // ?x is a one character string
      i += 2;
      continue;
    }
    // variables with a sigil
    if ((pl || php || ps) && c === '$') {
      if (pl && d === '#' && (src.charAt(i + 2) === '{' || src.charAt(i + 2) === '$' || isIdStart(src.charAt(i + 2)))) {
        i += 2;
        push('num', '0');
        continue;
      }
      let p = i + 1;
      if (isIdStart(d)) {
        while (isIdChar(src.charAt(p)) || (pl && src.startsWith('::', p)) || (ps && src.charAt(p) === ':' && isIdStart(src.charAt(p + 1)))) p += src.startsWith('::', p) ? 2 : 1;
      } else if (d === '{' && ps) {
        p = skipBraces(src, i + 2, '{', '}') + 1;
        push('id', '$' + lowerAscii(src.slice(i + 2, p - 1)));
        i = p;
        continue;
      } else if (d === '{' || d === '$') {
        i += 1; // dereference: read what is inside
        continue;
      } else if (pl && d !== '' && !isBlank(d)) p = i + 2;
      let v = src.slice(i, p);
      if (ps) v = lowerAscii(v);
      if (pl && src.charAt(p) === '[') v = '@' + v.slice(1);
      if (pl && src.charAt(p) === '{') v = '%' + v.slice(1);
      push('id', v);
      i = Math.max(p, i + 1);
      continue;
    }
    if (pl && (c === '@' || (c === '%' && (!isOperandEnd(prev()) || /^(?:my|our|local)$/.test(prev()?.v || '')))) && (isIdStart(d) || d === '$' || d === '{')) {
      if (d === '$' || d === '{') {
        i += 1;
        continue;
      }
      let p = i + 1;
      while (isIdChar(src.charAt(p)) || src.startsWith('::', p)) p += 1;
      push('id', src.slice(i, p));
      i = p;
      continue;
    }
    // identifiers
    if (isIdStart(c) || (js && (c === '$' || (c === '#' && isIdStart(d)))) || (rb && (c === '@' || (c === '$' && isIdStart(d)))) || (php && c === '\\' && isIdStart(d))) {
      let p = i + 1;
      while (p < n) {
        const e = src.charAt(p);
        if (isIdChar(e) || (js && e === '$') || (rb && e === '@') || (php && e === '\\' && isIdStart(src.charAt(p + 1)))) p += 1;
        else if (pl && e === ':' && src.charAt(p + 1) === ':') p += 2;
        else if (ps && e === '-' && isIdStart(src.charAt(p + 1)) && (prev()?.t !== 'm')) p += 1;
        else break;
      }
      if (rb && (src.charAt(p) === '!' || src.charAt(p) === '?') && src.charAt(p + 1) !== '=') p += 1;
      let v = src.slice(i, p);
      const pv = prev();
      if (pl && pv?.t !== 'm' && /^(?:q|qq|qw|qx|qr|m|s|tr|y)$/.test(v)) {
        let q = p;
        while (isBlank(src.charAt(q))) q += 1;
        const op = src.charAt(q);
        const inKey = pv?.v === '{' && op === '}';
        if (op !== '' && op !== ',' && op !== ';' && op !== ')' && op !== '\n' && !(op === '=' && q > p) && !src.startsWith('=>', q) && !inKey && !(op === '#' && q > p) && !(q > p && isIdChar(op)) && !(q === p && isIdChar(op))) {
          const raw = v === 'q' || v === 'qw' || op === "'";
          const pattern = v === 'm' || v === 's' || v === 'tr' || v === 'y' || v === 'qr';
          const r = readString(src, q + 1, op, closerOf(op), lang, raw || pattern ? '' : 'v', raw || pattern ? 'sq' : '');
          let end = r.end;
          if (v === 's' || v === 'tr' || v === 'y') {
            if (closerOf(op) !== op) {
              while (isBlank(src.charAt(end)) || src.charAt(end) === '\n') end += 1;
              const op2 = src.charAt(end);
              end = readString(src, end + 1, op2, closerOf(op2), lang, '', 'sq').end;
            } else end = readString(src, end, op, op, lang, '', 'sq').end;
          }
          if (pattern) while (/[a-z]/.test(src.charAt(end))) end += 1;
          const k = pushStr(r.parts, pattern ? 're' : v === 'qx' ? 'cmd' : 'str');
          if (v === 'qw') k.n = 2;
          i = end;
          continue;
        }
      }
      if (pl) v = v.split('::').join('.').replace(/^main\./, '');
      if (php) v = v.replace(/^\\/, '').split('\\').join('.');
      if (ps) v = lowerAscii(v);
      push('id', v);
      i = p;
      continue;
    }
    // regular expression literals
    if ((js || rb || pl) && c === '/') {
      const pv = prev();
      if (!isOperandEnd(pv) || (rb && pv?.t === 'id' && sp && !isBlank(d) && d !== '=')) {
        let p = i + 1;
        let cls = false;
        let found = false;
        while (p < n && src.charAt(p) !== '\n') {
          const e = src.charAt(p);
          if (e === '\\') p += 1;
          else if (e === '[') cls = true;
          else if (e === ']') cls = false;
          else if (e === '/' && !cls) {
            found = true;
            break;
          }
          p += 1;
        }
        if (found) {
          p += 1;
          while (isIdChar(src.charAt(p))) p += 1;
          push('re', '');
          i = p;
          continue;
        }
      }
    }
    // member access
    if (js && c === '?' && d === '.' && !isDigit(src.charAt(i + 2))) {
      const e = src.charAt(i + 2);
      if (e !== '(' && e !== '[') push('m', '.');
      i += 2;
      continue;
    }
    if ((rb && c === '&' && d === '.') || ((rb || php || ps) && c === ':' && d === ':') || ((pl || php) && c === '-' && d === '>')) {
      i += 2;
      if (pl && /[[{(]/.test(src.charAt(i))) continue;
      push('m', '.');
      continue;
    }
    if (php && c === '?' && src.startsWith('?->', i)) {
      push('m', '.');
      i += 3;
      continue;
    }
    if (c === '.' && d !== '.' && !php && !pl && !(d === '=')) {
      push('m', '.');
      i += 1;
      continue;
    }
    if (ps && c === '-' && isIdStart(d)) {
      let p = i + 1;
      while (isIdChar(src.charAt(p))) p += 1;
      push('p', lowerAscii(src.slice(i, p)));
      i = p;
      continue;
    }
    const three = src.slice(i, i + 3);
    const two = src.slice(i, i + 2);
    if (PUNCT3.includes(three) && !(three === '//=' && !py)) {
      push('p', three);
      i += 3;
    } else if (PUNCT2.includes(two) && !(two === '//' && (js || php)) && !(js && two === '..')) {
      push('p', two);
      i += 2;
    } else {
      push('p', c);
      i += 1;
    }
  }
}

const CONT_START = new Set(['.', '+', '?', ':', '&&', '||', '??', '*', '%', '=', '|', '&', ')', ']', ',', '==', '===', '=>', '..']);
const CONT_END = new Set([
  '+', '-', '*', '%', '=', ',', '(', '[', '&&', '||', '??', '?', ':', '|', '&', '==', '===', '!=', '!==', '=>', '<', '+=', '.', '<<', '||=', '\\',
]);

/** Remove line ends that do not end a statement. */
function dropLineEnds(lang: string, toks: Tok[]): Tok[] {
  const out: Tok[] = [];
  const stack: string[] = [];
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i] as Tok;
    if (t.t === 'nl') {
      if (lang === 'php' || lang === 'perl') continue;
      const top = stack[stack.length - 1];
      if (top === '(' || top === '[' || (top === '{' && lang === 'python')) continue;
      if (lang !== 'python') {
        const pv = out[out.length - 1];
        let j = i + 1;
        while (j < toks.length && (toks[j] as Tok).t === 'nl') j += 1;
        const nx = toks[j];
        if (pv && ((pv.t === 'p' && CONT_END.has(pv.v)) || pv.t === 'm') && !(lang === 'ruby' && (pv.v === '|' || pv.v === '?'))) continue;
        if (nx && (nx.t === 'm' || (nx.t === 'p' && CONT_START.has(nx.v) && !(lang === 'ruby' && (nx.v === '*' || nx.v === '&' || nx.v === ':'))))) continue;
      }
      out.push(t);
      continue;
    }
    if (t.t === 'p') {
      if (t.v === '(' || t.v === '[' || t.v === '{') stack.push(t.v);
      else if (t.v === ')' || t.v === ']' || t.v === '}') stack.pop();
    }
    out.push(t);
  }
  return out;
}

/** PowerShell: "[System.IO.File]" and "New-Object Net.WebClient" become one name. */
function foldTypes(toks: Tok[]): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const typeAt = (from: number): { v: string; end: number } => {
    let p = from;
    let v = '';
    while (p < toks.length) {
      const t = toks[p] as Tok;
      if (t.t === 'id' && !t.v.startsWith('$')) v += t.v;
      else if (t.t === 'm' && !t.sp) v += '.';
      else break;
      p += 1;
      const nx = toks[p];
      if (nx && nx.sp) break;
    }
    return { v: v.replace(/^system\./, ''), end: p };
  };
  while (i < toks.length) {
    const t = toks[i] as Tok;
    if (t.t === 'p' && t.v === '[') {
      const r = typeAt(i + 1);
      if (r.v !== '' && toks[r.end]?.v === ']' && toks[r.end]?.t === 'p') {
        const k = mkTok('id', r.v, t.sp);
        i = r.end + 1;
        if (toks[i]?.t === 'm') out.push(k);
        else if (r.v === 'scriptblock' || r.v === 'char') out.push(k);
        continue;
      }
    }
    if (t.t === 'id' && t.v === 'new-object') {
      let p = i + 1;
      while (toks[p]?.t === 'p' && (toks[p] as Tok).v.startsWith('-')) p += 1;
      const r = typeAt(p);
      if (r.v !== '') {
        out.push(mkTok('id', r.v, t.sp));
        i = r.end;
        if (toks[i]?.v !== '(') out.push(mkTok('p', '(', false), mkTok('p', ')', false));
        continue;
      }
    }
    out.push(t);
    i += 1;
  }
  return out;
}

/** Holes nested deeper than this are not read, and keep the token range 0 to 0. */
const MAX_HOLES = 40;

function lex(lang: string, src: string): Tok[] {
  let first: Tok[] = [];
  lexInto(lang, src, first, -1);
  first = dropLineEnds(lang, first);
  if (lang === 'powershell') first = foldTypes(first);
  first.forEach((t, i) => {
    t.pos = i;
  });
  const out = first;
  const eof = mkTok('eof', '', false);
  eof.pos = out.length;
  out.push(eof);
  // holes: lexed behind the end of the source, nested ones follow
  let level = 0;
  let levelEnd = out.length;
  for (let i = 0; i < out.length; i += 1) {
    if (i === levelEnd) {
      level += 1;
      levelEnd = out.length;
    }
    if (level >= MAX_HOLES) break;
    const t = out[i] as Tok;
    if (!t.parts) continue;
    for (const p of t.parts) {
      if (!p.hole) continue;
      let sub: Tok[] = [];
      lexInto(lang, p.v, sub, t.pos);
      sub = dropLineEnds(lang, sub);
      if (lang === 'powershell') sub = foldTypes(sub);
      p.a = out.length;
      for (const k of sub) {
        k.pos = t.pos;
        out.push(k);
      }
      p.b = out.length;
      const e = mkTok('eof', '', false);
      e.pos = t.pos;
      out.push(e);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* State and token helpers                                              */
/* ------------------------------------------------------------------ */

const EOF: Tok = mkTok('eof', '', false);

function tk(st: St, i: number): Tok {
  return st.toks[i] || EOF;
}

function isP(st: St, i: number, v: string): boolean {
  const t = tk(st, i);
  return t.t === 'p' && t.v === v;
}

function isId(st: St, i: number, v: string): boolean {
  const t = tk(st, i);
  return t.t === 'id' && t.v === v;
}

/** Index of the matching bracket, or the last token before eof when unbalanced. */
function matchOf(st: St, i: number): number {
  return st.match[i] as number;
}

/** Tokens looked at in one source, counted once per reading. */
const MAX_STEPS = 600000;

function linkBrackets(toks: Tok[]): { match: number[]; parent: number[] } {
  const match: number[] = [];
  const parent: number[] = [];
  const stack: number[] = [];
  let opens = { '(': 0, '[': 0, '{': 0 } as Record<string, number>;
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i] as Tok;
    match.push(-1);
    if (t.t === 'eof') {
      for (const o of stack) match[o] = i;
      stack.length = 0;
      opens = { '(': 0, '[': 0, '{': 0 };
      parent.push(-1);
      continue;
    }
    if (t.t === 'p' && (t.v === ')' || t.v === ']' || t.v === '}')) {
      const want = t.v === ')' ? '(' : t.v === ']' ? '[' : '{';
      let k = opens[want] ? stack.length - 1 : -1;
      while (k >= 0 && (toks[stack[k] as number] as Tok).v !== want) {
        const v = (toks[stack[k] as number] as Tok).v;
        opens[v] = (opens[v] as number) - 1;
        k -= 1;
      }
      if (k >= 0) {
        while (stack.length - 1 > k) match[stack.pop() as number] = i;
        const o = stack.pop() as number;
        opens[want] = (opens[want] as number) - 1;
        match[o] = i;
        match[i] = o;
      } else match[i] = i;
    }
    parent.push(stack.length > 0 ? (stack[stack.length - 1] as number) : -1);
    if (t.t === 'p' && (t.v === '(' || t.v === '[' || t.v === '{')) {
      stack.push(i);
      opens[t.v] = (opens[t.v] as number) + 1;
    }
  }
  for (const o of stack) match[o] = toks.length - 1;
  return { match, parent };
}

function isOpen(t: Tok): boolean {
  return t.t === 'p' && (t.v === '(' || t.v === '[' || t.v === '{');
}

function isClose(t: Tok): boolean {
  return t.t === 'p' && (t.v === ')' || t.v === ']' || t.v === '}');
}

/** End of the statement or list element that starts at a. */
function stmtEnd(st: St, a: number, comma: boolean): number {
  // a start inside the last statement read, at the same bracket level, has the same end
  const last = comma ? st.listEnd : st.lineEnd;
  if (a >= last.a && a < last.b && st.parent[a] === st.parent[last.a]) return last.b;
  const end = findEnd(st, a, comma);
  last.a = a;
  last.b = end;
  return end;
}

function findEnd(st: St, a: number, comma: boolean): number {
  let i = a;
  while (i < st.toks.length) {
    st.steps -= 1;
    const t = tk(st, i);
    if (t.t === 'eof' || t.t === 'nl' || isClose(t)) return i;
    if (t.t === 'p' && (t.v === ';' || (comma && t.v === ','))) return i;
    if (t.t === 'id' && i > a && (st.lang === 'ruby' || st.lang === 'perl') && tk(st, i - 1).t !== 'm' && STOP_WORDS.has(t.v)) return i;
    i = isOpen(t) ? Math.max(matchOf(st, i), i) + 1 : i + 1;
  }
  return i;
}

const STOP_WORDS = new Set(['if', 'unless', 'while', 'until', 'or', 'and', 'do', 'for', 'foreach', 'rescue', 'then', 'end']);

/** Split a token range at top level commas. */
function splitRange(st: St, a: number, b: number): Array<{ a: number; b: number }> {
  const out: Array<{ a: number; b: number }> = [];
  let from = a;
  let i = a;
  while (i < b) {
    st.steps -= 1;
    const t = tk(st, i);
    if (t.t === 'p' && t.v === ',') {
      if (i > from) out.push({ a: from, b: i });
      from = i + 1;
    } else if (st.lang === 'ruby' && t.t === 'p' && t.v === '|' && i === from) {
      i += 1;
      while (i < b && !isP(st, i, '|')) i += 1;
    }
    i = isOpen(t) ? Math.max(matchOf(st, i), i) + 1 : i + 1;
  }
  if (b > from) out.push({ a: from, b });
  return out;
}

function argsIn(st: St, a: number, b: number): Arg[] {
  const ranges = splitRange(st, a, b).filter((r) => !(st.lang === 'ruby' && isP(st, r.a, '&'))); // &:block
  return ranges.map((r) => {
    const t = tk(st, r.a);
    const u = tk(st, r.a + 1);
    if (u.t === 'p' && r.b > r.a + 2) {
      if (t.t === 'id' && u.v === '=' && st.lang === 'python') return { name: t.v, a: r.a + 2, b: r.b };
      if (t.t === 'id' && u.v === ':' && (st.lang === 'ruby' || st.lang === 'php')) return { name: t.v, a: r.a + 2, b: r.b };
      if (u.v === '=>' && st.lang === 'ruby' && t.t === 'str') return { name: plain(t), a: r.a + 2, b: r.b };
    }
    return { name: '', a: r.a, b: r.b };
  });
}

/** Text of a string token without holes, '' otherwise. */
function plain(t: Tok): string {
  if (!t.parts) return '';
  let s = '';
  for (const p of t.parts) {
    if (p.hole) return '';
    s += p.v;
  }
  return s;
}

/* ------------------------------------------------------------------ */
/* Values                                                               */
/* ------------------------------------------------------------------ */

function mk(s: string, lit: boolean, dyn: boolean): Val {
  return {
    s, lit, dyn, bytes: false, enc: false, bad: false, net: false, data: false, rec: false, num: false,
    hole: 'VALUE', path: '', items: null, keys: null, file: '', holds: '', call: -1,
  };
}

function lit(s: string): Val {
  return mk(s, true, false);
}

function unknown(name: string): Val {
  const v = mk('', false, true);
  const h = name.replace(/[^A-Za-z0-9_]/g, '');
  if (h !== '') v.hole = h;
  return v;
}

function listOf(items: Val[]): Val {
  const v = mk('', false, false);
  v.items = items;
  for (const it of items) taint(v, it);
  return v;
}

/** Copy the origin marks of b onto a. */
function taint(a: Val, b: Val): Val {
  a.enc = a.enc || b.enc;
  a.bad = a.bad || b.bad;
  a.net = a.net || b.net;
  a.data = a.data || b.data;
  a.rec = a.rec || b.rec;
  return a;
}

function copyVal(v: Val): Val {
  return { ...v };
}

/** Text used when the value becomes part of a longer string. */
function textOf(v: Val): string {
  if (v.lit || !v.dyn) return v.items && !v.lit ? v.items.map(textOf).join(' ') : v.s;
  return '$' + v.hole;
}

/** Text reported in a finding. */
function argText(v: Val): string {
  if (v.items && !v.lit) return v.items.map(argText).join(' ');
  if (!v.lit) return '';
  return v.bytes ? utf8(v.s) : v.s;
}

/** The file whose whole content is in a value, or ''. */
function heldFile(v: Val): string {
  return v.data && v.file !== '' ? v.file : v.holds;
}

function isDyn(v: Val): boolean {
  return v.dyn || (!v.lit && !v.items);
}

function concat(a: Val, b: Val): Val {
  if (a.items && b.items && !a.lit && !b.lit) return listOf(a.items.concat(b.items));
  const s = textOf(a) + textOf(b);
  const big = s.length > 200000; // a value this large is treated as unreadable
  const v = mk(big ? '' : s, !big && ((a.lit && (a.s !== '' || !b.dyn)) || (b.lit && (b.s !== '' || !a.dyn))), big || a.dyn || b.dyn);
  v.bytes = a.bytes || b.bytes;
  v.hole = a.lit ? b.hole : a.hole;
  v.holds = heldFile(a) || heldFile(b);
  taint(v, a);
  taint(v, b);
  return v;
}

function concatAll(vals: Val[], sep: string): Val {
  let v = lit('');
  vals.forEach((x, i) => {
    if (i > 0 && sep !== '') v = concat(v, lit(sep));
    v = concat(v, x);
  });
  if (vals.every((x) => !x.lit && x.dyn)) v.lit = false;
  return v;
}

/** Join path pieces. absolute: a later absolute piece replaces the earlier ones. */
function joinPath(vals: Val[], absolute: boolean): Val {
  let v = vals[0] || lit('.');
  for (let i = 1; i < vals.length; i += 1) {
    const x = vals[i] as Val;
    const xs = textOf(x);
    if (absolute && (xs.startsWith('/') || xs.startsWith('~') || /^[A-Za-z]:[\\/]/.test(xs))) v = x;
    else if (v.lit && (v.s === '.' || v.s === '') && !v.dyn) {
      const p = v.path;
      v = copyVal(x);
      if (p !== '') v.path = p;
      if (xs === '') v = lit('.');
    } else if (xs === '') continue;
    else {
      const base = textOf(v);
      const p = v.path;
      const l = mk(base.endsWith('/') ? base : base + '/', true, v.dyn);
      taint(l, v);
      const r = copyVal(x);
      if (xs.startsWith('/')) r.s = r.s.slice(1);
      const rl = v.lit || x.lit;
      v = concat(l, r);
      v.lit = rl;
      if (!rl) v.s = '';
      v.path = p;
    }
  }
  return v;
}

function dirName(s: string): string {
  const t = s.length > 1 ? s.replace(/\/+$/, '') : s;
  if (t === '' || t === '/') return '/';
  if (t === '.') return '..';
  if (t === '~' || t === '..' || t.endsWith('/..')) return t + '/..';
  const i = t.lastIndexOf('/');
  if (i < 0) return '.';
  return i === 0 ? '/' : t.slice(0, i);
}

function baseName(s: string): string {
  const t = s.replace(/\/+$/, '');
  return t.slice(t.lastIndexOf('/') + 1);
}

function envValue(name: string): Val {
  if (name === 'HOME' || name === 'USERPROFILE') return lit('~');
  if (name === 'PWD') return lit('.');
  if (name === 'TMPDIR' || name === 'TEMP' || name === 'TMP') return lit('/tmp');
  return unknown(name);
}

/** Exactly the text of one input after a lossless step: keep the marks and the file. */
function withText(v: Val, s: string): Val {
  const r = copyVal(v);
  r.s = s;
  r.path = '';
  r.items = null;
  return r;
}

/** Result of a decoder applied to v. */
function decodedVal(v: Val, out: string | null): Val {
  if (v.lit && !v.dyn && out !== null) {
    const r = withText(v, out);
    r.enc = true;
    r.bytes = true;
    r.file = '';
    return r;
  }
  const r = taint(unknown('payload'), v);
  r.enc = true;
  r.bad = v.lit && !v.dyn;
  return r;
}

/** A decoder that maps text to text. */
function recodedVal(v: Val, out: string): Val {
  const r = decodedVal(v, out);
  r.bytes = v.bytes;
  return r;
}

function numOf(v: Val): number {
  if (!v.num) return -1;
  const s = lowerAscii(v.s);
  if (s.startsWith('0x')) return hexVal(s.slice(2));
  return /^[0-9]+$/.test(s) ? parseInt(s, 10) : -1;
}

/** Character list from numbers. Null when some element is not a number. */
function charsOf(vals: Val[], bytes: boolean): Val | null {
  if (vals.length === 0) return null;
  const out: string[] = [];
  for (const v of vals) {
    if (v.items) {
      const sub = charsOf(v.items, bytes);
      if (!sub) return null;
      out.push(sub.s);
      continue;
    }
    const n = numOf(v);
    if (n < 0 || (bytes && n > 255)) return null;
    out.push(chr(n));
  }
  const r = lit(out.join(''));
  r.enc = true;
  r.bytes = bytes;
  return r;
}

function reverseText(s: string): string {
  return Array.from(s).reverse().join('');
}

/* ------------------------------------------------------------------ */
/* Canonical names                                                      */
/* ------------------------------------------------------------------ */

const NODE_MODULES = new Map<string, string>([
  ['fs/promises', 'fs'], ['fs-extra', 'fs'], ['graceful-fs', 'fs'], ['cross-spawn', 'child_process.spawn'],
  ['shelljs', 'shelljs'], ['dns/promises', 'dns'], ['promise-fs', 'fs'], ['mz/fs', 'fs'], ['mz/child_process', 'child_process'],
  ['node-fetch', 'fetch'], ['cross-fetch', 'fetch'], ['ws', 'WebSocket'], ['del', 'del'],
]);

function moduleName(lang: string, name: string): string {
  if (lang !== 'node') return name;
  const n = name.replace(/^node:/, '');
  return NODE_MODULES.get(n) || n;
}

const PY_PREFIX = /^(?:builtins|__builtins__|__builtin__|future\.builtins)\./;
const JS_PREFIX = /^(?:globalThis|global|window|self|process\.mainModule|module)\./;

function normPath(lang: string, path: string): string {
  let p = path;
  if (lang === 'python') {
    p = p.replace(PY_PREFIX, '').replace(/^(?:posix|nt)\./, 'os.').replace(/(?:^|\.)__dict__\./, (m) => (m.startsWith('.') ? '.' : ''));
    p = p.replace(/^sys\.modules\./, '');
    if (p === 'Path' || /^pathlib\.(?:PosixPath|WindowsPath|PurePath|PurePosixPath)$/.test(p)) p = 'pathlib.Path';
    if (p === 'pathlib.Path.home' || p === 'pathlib.Path.cwd') return p;
  } else if (lang === 'node') {
    p = p.replace(JS_PREFIX, '').replace(/\.default(\.|$)/, '$1'); // port: \1
    p = p.replace(/^(?:fs\.promises|fs\/promises)(\.|$)/, 'fs$1'); // port: fs\1
    p = p.replace(/^process\.getBuiltinModule/, 'require').replace(/^axios\.create\(\)/, 'axios').replace(/^got\.extend\(\)/, 'got');
  } else if (lang === 'ruby') {
    p = p.replace(/^(?:Kernel|Object|self)\./, '').replace(/^Process\.(spawn|exec)$/, '$1'); // port: \1
  } else if (lang === 'php' || lang === 'powershell') p = lowerAscii(p);
  else if (lang === 'perl') p = p.replace(/^CORE\.(?:GLOBAL\.)?/, '');
  return p;
}

function lastName(path: string): string {
  const p = path.replace(/(?:\(\))+$/, '');
  return p.slice(p.lastIndexOf('.') + 1);
}

function isEnvPath(lang: string, p: string): boolean {
  if (lang === 'python') return p === 'os.environ' || p === 'os.environb' || p === 'environ';
  if (lang === 'node') return p === 'process.env' || p === 'Bun.env';
  if (lang === 'ruby') return p === 'ENV';
  if (lang === 'perl') return p === '%ENV';
  if (lang === 'php') return p === '$_env' || p === '$_ENV';
  return false;
}

/* ------------------------------------------------------------------ */
/* Bindings                                                             */
/* ------------------------------------------------------------------ */

function addBind(st: St, name: string, kind: string, pos: number, from: number, to: number, path: string, a: number, b: number, idx: number): void {
  const at = st.binds.length;
  st.binds.push({ name, pos, from, to, kind, path, a, b, idx });
  const list = st.byName.get(name);
  if (list) list.push(at);
  else st.byName.set(name, [at]);
}

/** Index in st.binds of the binding that is visible at pos, -1 for none, MANY for one that is not followed. */
function findBind(st: St, name: string, pos: number): number {
  const list = st.byName.get(name);
  if (!list) return -1;
  const seen = reaching(st, name, pos, armOf(st, pos));
  if (seen.length > 0) return choose(st, seen);
  for (let i = upTo(st, list, pos); i < list.length; i += 1) {
    const k = list[i] as number;
    const b = st.binds[k] as Binding;
    if (b.kind !== 'elem' && b.kind !== 'param' && b.kind !== 'aug' && b.kind !== 'push' && !(pos >= b.a && pos < b.b)) return k;
  }
  return -1;
}

const END = 1000000000;

/** Names bound by a loop or destructuring head between a and b, with their index. */
function targetNames(st: St, a: number, b: number): string[] {
  const out: string[] = [];
  for (let i = a; i < b; i += 1) {
    const t = tk(st, i);
    if (t.t === 'id' && t.v !== 'my' && t.v !== 'our' && t.v !== 'const' && t.v !== 'let' && t.v !== 'var') out.push(t.v);
  }
  return out;
}

function bindTargets(st: St, a: number, b: number, kind: string, pos: number, from: number, to: number, x: number, y: number): void {
  const names = targetNames(st, a, b);
  names.forEach((name, k) => addBind(st, name, kind, pos, from, to, '', x, y, names.length > 1 ? k : -1));
}

/** End of the python block whose header holds token i. */
function pyBlockEnd(st: St, i: number): number {
  let own = 0;
  for (let k = i; k >= 0; k -= 1) {
    if (tk(st, k).t === 'nl') {
      own = tk(st, k).n;
      break;
    }
  }
  let seen = false;
  for (let k = i; k < st.toks.length; k += 1) {
    const t = tk(st, k);
    if (t.t === 'eof') return k;
    if (t.t === 'nl') {
      if (t.n <= own && seen) return k;
      if (t.n > own) seen = true;
      else if (tk(st, k + 1).t !== 'nl') return k;
    }
  }
  return st.toks.length;
}

/** { a, b: c, 'd': e } or { a as b } as pairs of member and local name. */
function memberPairs(st: St, open: number): Array<{ key: string; name: string }> {
  return splitRange(st, open + 1, matchOf(st, open)).map((r) => {
    let a = r.a;
    if (isId(st, a, 'type') && tk(st, a + 1).t === 'id') a += 1;
    const t = tk(st, a);
    const key = t.t === 'str' ? plain(t) : t.v;
    let name = key;
    const sep = tk(st, a + 1);
    if ((sep.v === ':' || sep.v === 'as') && a + 2 < r.b) name = tk(st, a + 2).v;
    return { key, name };
  });
}

function skipNl(st: St, i: number): number {
  let p = i;
  while (tk(st, p).t === 'nl') p += 1;
  return p;
}

function collectPython(st: St, i: number): void {
  const t = tk(st, i);
  const first = i === 0 || tk(st, i - 1).t === 'nl' || tk(st, i - 1).t === 'eof' || isP(st, i - 1, ';') || isP(st, i - 1, ':');
  const dotted = (from: number): { v: string; end: number } => {
    let p = from;
    let v = '';
    while (tk(st, p).t === 'id' || tk(st, p).t === 'm') {
      if (tk(st, p).t === 'id' && (tk(st, p).v === 'import' || tk(st, p).v === 'as')) break;
      v += tk(st, p).v;
      p += 1;
    }
    return { v, end: p };
  };
  if (first && t.v === 'import') {
    let p = i + 1;
    for (;;) {
      const d = dotted(p);
      if (d.v === '') break;
      if (isId(st, d.end, 'as')) {
        addBind(st, tk(st, d.end + 1).v, 'path', d.end + 1, 0, END, d.v, 0, 0, -1);
        d.end += 2;
      }
      if (!isP(st, d.end, ',')) break;
      p = d.end + 1;
    }
    return;
  }
  if (first && t.v === 'from') {
    const d = dotted(i + 1);
    if (!isId(st, d.end, 'import')) return;
    let p = d.end + 1;
    if (isP(st, p, '*')) {
      st.stars.push(d.v);
      return;
    }
    if (isP(st, p, '(')) p += 1;
    while (tk(st, p).t === 'id') {
      const name = tk(st, p).v;
      let local = name;
      if (isId(st, p + 1, 'as')) {
        local = tk(st, p + 2).v;
        p += 2;
      }
      addBind(st, local, 'path', p, 0, END, d.v + '.' + name, 0, 0, -1);
      p += 1;
      if (!isP(st, p, ',')) break;
      p += 1;
    }
    return;
  }
  if (t.v === 'for') {
    let k = i + 1;
    while (k < st.toks.length && !isId(st, k, 'in') && tk(st, k).t !== 'nl' && tk(st, k).t !== 'eof') k += 1;
    if (!isId(st, k, 'in')) return;
    const par = st.parent[i] as number;
    if (par >= 0) {
      // comprehension: the names are visible in the whole bracket
      let e = k + 1;
      const close = matchOf(st, par);
      while (e < close && !isId(st, e, 'if') && !isId(st, e, 'for') && !isP(st, e, ',')) e = isOpen(tk(st, e)) ? matchOf(st, e) + 1 : e + 1;
      bindTargets(st, i + 1, k, 'elem', par, par, close, k + 1, e);
      return;
    }
    let e = k + 1;
    while (tk(st, e).t !== 'nl' && tk(st, e).t !== 'eof' && !isP(st, e, ':')) e = isOpen(tk(st, e)) ? matchOf(st, e) + 1 : e + 1;
    bindTargets(st, i + 1, k, 'elem', e, e, END, k + 1, e);
    return;
  }
  if (t.v === 'as' && tk(st, i + 1).t === 'id' && (isP(st, i - 1, ')') || tk(st, i - 1).t === 'id' || tk(st, i - 1).t === 'str')) {
    // with EXPR as name
    let k = i - 1;
    while (k >= 0) {
      const u = tk(st, k);
      if (u.t === 'nl' || (u.t === 'id' && (u.v === 'with' || u.v === 'except')) || (u.t === 'p' && u.v === ',') || isOpen(u)) break;
      k = isClose(u) ? Math.min(matchOf(st, k), k) - 1 : k - 1;
    }
    for (let q = k + 1; q < i; q += 1) if (isId(st, q, 'import')) return;
    if (tk(st, k).v !== 'except') addBind(st, tk(st, i + 1).v, 'val', i + 1, 0, END, '', k + 1, i, -1);
    return;
  }
  if (t.v === 'lambda') {
    const par = st.parent[i] as number;
    let k = i + 1;
    while (k < st.toks.length && !isP(st, k, ':') && tk(st, k).t !== 'eof') k += 1;
    let name = '';
    if (isP(st, i - 1, '=') && tk(st, i - 2).t === 'id') name = tk(st, i - 2).v;
    else if (par >= 0 && par === i - 1 && isP(st, par, '(') && isP(st, matchOf(st, par) + 1, '(')) name = calledInPlace(st, par);
    const end = par >= 0 ? matchOf(st, par) : stmtEnd(st, k, false);
    if (name !== '') splitRange(st, i + 1, k).forEach((r, n) => addBind(st, tk(st, r.a).v, 'param', i + 1, i + 1, end, name, 0, 0, n));
    return;
  }
  if (t.v === 'def') {
    const name = tk(st, i + 1).v;
    const open = i + 2;
    if (!isP(st, open, '(')) return;
    st.funcs.add(name);
    const end = pyBlockEnd(st, i);
    const params = splitRange(st, open + 1, matchOf(st, open)).map((r) => tk(st, r.a).v);
    const skip = params[0] === 'self' || params[0] === 'cls' ? 1 : 0;
    params.forEach((p, k) => {
      if (k >= skip) addBind(st, p, 'param', open, open, end, name, 0, 0, k - skip);
    });
  }
}

function collectNode(st: St, i: number): void {
  const t = tk(st, i);
  if (t.v === 'import' && !isP(st, i + 1, '(') && tk(st, i + 1).t !== 'm') {
    let p = i + 1;
    let e = p;
    while (e < st.toks.length && tk(st, e).t !== 'str' && tk(st, e).t !== 'eof' && !isP(st, e, ';')) e += 1;
    if (tk(st, e).t !== 'str') return;
    const mod = moduleName('node', plain(tk(st, e)));
    while (p < e) {
      const u = tk(st, p);
      if (u.t === 'id' && u.v !== 'from' && u.v !== 'type' && u.v !== 'as') addBind(st, u.v, 'path', p, 0, END, mod, 0, 0, -1);
      else if (isP(st, p, '{')) {
        for (const m of memberPairs(st, p)) addBind(st, m.name, 'path', p, 0, END, m.key === 'default' ? mod : mod + '.' + m.key, 0, 0, -1);
        p = matchOf(st, p);
      }
      p += 1;
    }
    return;
  }
  const declared = t.v === 'const' || t.v === 'let' || t.v === 'var';
  if (declared && isP(st, i + 1, '{')) {
    const close = matchOf(st, i + 1);
    if (isP(st, close + 1, '=')) {
      const e = stmtEnd(st, close + 2, true);
      for (const m of memberPairs(st, i + 1)) addBind(st, m.name, 'key', e, 0, END, m.key, close + 2, e, -1);
    }
    return;
  }
  if (declared && isP(st, i + 1, '[') && isP(st, matchOf(st, i + 1) + 1, '=')) {
    const close = matchOf(st, i + 1);
    const e = stmtEnd(st, close + 2, true);
    splitRange(st, i + 2, close).forEach((r, k) => addBind(st, tk(st, r.a).v, 'key', e, 0, END, String(k), close + 2, e, -1));
    return;
  }
  if (t.v === 'for') {
    let open = i + 1;
    if (isId(st, open, 'await')) open += 1;
    if (!isP(st, open, '(')) return;
    const close = matchOf(st, open);
    let k = open + 1;
    while (k < close && !isId(st, k, 'of')) k += 1;
    if (k < close) bindTargets(st, open + 1, k, 'elem', close, close, END, k + 1, close);
    return;
  }
  if (t.v === 'function') {
    let p = i + 1;
    if (isP(st, p, '*')) p += 1;
    let name = '';
    if (tk(st, p).t === 'id') {
      name = tk(st, p).v;
      p += 1;
    }
    if (isP(st, p, '(')) bindParams(st, i, name, p + 1, matchOf(st, p), matchOf(st, p) + 1);
  }
}

/** A function in brackets that is called on the spot. Returns the name its call site is filed under. */
function calledInPlace(st: St, par: number): string {
  const name = '#' + String(par);
  st.sites.set(name, [matchOf(st, par) + 1]);
  return name;
}

/** Javascript function or arrow at index i with parameters in [a, b) and a body from body on. */
function bindParams(st: St, i: number, fn: string, a: number, b: number, body: number): void {
  let p = body;
  while (p < st.toks.length && !isP(st, p, '{') && !isP(st, p, '=>') && tk(st, p).t !== 'nl' && tk(st, p).t !== 'eof') p += 1;
  st.steps -= p - body;
  if (isP(st, p, '=>')) p += 1;
  const par = st.parent[i] as number;
  const end = isP(st, p, '{') ? matchOf(st, p) : par >= 0 ? matchOf(st, par) : stmtEnd(st, p, true);
  const params = splitRange(st, a, b);
  let name = fn;
  if (name === '') {
    let q = i - 1;
    if (isId(st, q, 'async')) q -= 1;
    if (isP(st, q, '=') && tk(st, q - 1).t === 'id') name = tk(st, q - 1).v;
    else if (par >= 0 && q === par && isP(st, matchOf(st, par) + 1, '(')) name = calledInPlace(st, par);
    else if (par >= 0 && isP(st, par, '(') && q === par && tk(st, par - 1).t === 'id' && tk(st, par - 2).t === 'm') {
      // callback of list.forEach(...), promise.then(...)
      const method = tk(st, par - 1).v;
      const from = calleeStart(st, par);
      const each = /^(?:forEach|map|flatMap|filter|some|every|find)$/.test(method);
      const first = params[0];
      if (first && (each || method === 'then') && from < par - 2) {
        const names = targetNames(st, first.a, first.b);
        names.forEach((nm, k) => addBind(st, nm, each ? 'elem' : 'val', a, a, end, '', from, par - 2, each && names.length > 1 ? k : -1));
      }
      return;
    }
  }
  if (name === '') return;
  st.funcs.add(name);
  params.forEach((r, k) => {
    if (tk(st, r.a).t === 'id') addBind(st, tk(st, r.a).v, 'param', a, a, end, name, 0, 0, k);
  });
}

function collectOther(st: St, i: number): void {
  const t = tk(st, i);
  if (st.lang === 'ruby') {
    if (t.v === 'def') {
      let p = i + 1;
      if (tk(st, p + 1).t === 'm') p += 2;
      const name = tk(st, p).v;
      st.funcs.add(name);
      const paren = isP(st, p + 1, '(');
      const a = paren ? p + 2 : p + 1;
      const b = paren ? matchOf(st, p + 1) : stmtEnd(st, p + 1, false);
      let end = i + 1;
      while (end < st.toks.length && !isId(st, end, 'def') && tk(st, end).t !== 'eof') end += 1;
      splitRange(st, a, b).forEach((r, k) => addBind(st, tk(st, r.a).v, 'param', a, a, end, name, 0, 0, k));
      return;
    }
    if (t.v === 'find' && isId(st, i - 2, 'Find') && isP(st, i + 1, '(')) {
      // Find.find(folder) { |f| ... }
      const open = matchOf(st, i + 1) + 1;
      if ((isP(st, open, '{') || isId(st, open, 'do')) && isP(st, open + 1, '|')) addBind(st, tk(st, open + 2).v, 'elem', open + 3, open + 3, isP(st, open, '{') ? matchOf(st, open) : END, '', i - 2, open, -1);
      return;
    }
    if (/^(?:each|map|each_with_index|select|reject|each_entry|each_child|each_line)$/.test(t.v) && tk(st, i - 1).t === 'm') {
      const open = i + 1;
      if ((isP(st, open, '{') || isId(st, open, 'do')) && isP(st, open + 1, '|')) {
        let e = open + 2;
        while (e < st.toks.length && !isP(st, e, '|') && tk(st, e).t !== 'eof') e += 1;
        const from = calleeStart(st, open);
        const end = isP(st, open, '{') ? matchOf(st, open) : END;
        const names = targetNames(st, open + 2, e);
        names.forEach((nm, k) => {
          if (k === 0 || t.v !== 'each_with_index') addBind(st, nm, 'elem', e, e, end, '', from, i - 1, names.length > 1 && t.v !== 'each_with_index' ? k : -1);
        });
      }
      return;
    }
    if (t.v === 'for') {
      let k = i + 1;
      while (k < st.toks.length && !isId(st, k, 'in') && tk(st, k).t !== 'nl' && tk(st, k).t !== 'eof') k += 1;
      if (isId(st, k, 'in')) {
        const e = stmtEnd(st, k + 1, false);
        bindTargets(st, i + 1, k, 'elem', e, e, END, k + 1, e);
      }
    }
    return;
  }
  if (st.lang === 'php') {
    if (t.v === 'function' && tk(st, i + 1).t === 'id' && isP(st, i + 2, '(')) {
      const close = matchOf(st, i + 2);
      let p = close + 1;
      while (p < st.toks.length && !isP(st, p, '{') && !isP(st, p, ';') && tk(st, p).t !== 'eof') p += 1;
      const end = isP(st, p, '{') ? matchOf(st, p) : p;
      st.funcs.add(tk(st, i + 1).v);
      splitRange(st, i + 3, close).forEach((r, k) => {
        for (let q = r.a; q < r.b; q += 1) {
          if (tk(st, q).t === 'id' && tk(st, q).v.startsWith('$')) {
            addBind(st, tk(st, q).v, 'param', close, close, end, tk(st, i + 1).v, 0, 0, k);
            break;
          }
        }
      });
    }
    if (t.v === 'foreach' && isP(st, i + 1, '(')) {
      const close = matchOf(st, i + 1);
      let k = i + 2;
      while (k < close && !isId(st, k, 'as')) k += 1;
      let v = close - 1;
      while (v > k && tk(st, v).t !== 'id') v -= 1;
      if (v > k) addBind(st, tk(st, v).v, 'elem', close, close, END, '', i + 2, k, -1);
    }
    return;
  }
  if (st.lang === 'perl') {
    if (t.v === 'sub' && tk(st, i + 1).t === 'id') {
      const name = tk(st, i + 1).v;
      st.funcs.add(name);
      if (!isP(st, i + 2, '{')) return;
      const end = matchOf(st, i + 2);
      let shifted = 0;
      for (let p = i + 3; p < end; p += 1) {
        if (!isId(st, p, 'my')) continue;
        if (isP(st, p + 1, '(')) {
          const c = matchOf(st, p + 1);
          if (isP(st, c + 1, '=') && isId(st, c + 2, '@_')) targetNames(st, p + 2, c).forEach((nm, k) => addBind(st, nm, 'param', c + 3, p, end, name, 0, 0, k));
        } else if (isP(st, p + 2, '=') && isId(st, p + 3, 'shift') && !isP(st, p + 4, '(')) {
          addBind(st, tk(st, p + 1).v, 'param', p + 4, p, end, name, 0, 0, shifted);
          shifted += 1;
        }
      }
      return;
    }
    if (t.v === 'for' || t.v === 'foreach') {
      const pv = tk(st, i - 1);
      const lead = i === 0 || pv.t === 'eof' || (pv.t === 'p' && (pv.v === ';' || pv.v === '{' || pv.v === '}'));
      if (!lead) {
        // statement modifier: do(...) for LIST
        let a = i;
        while (a > 0 && !(tk(st, a - 1).t === 'eof' || (tk(st, a - 1).t === 'p' && (tk(st, a - 1).v === ';' || isOpen(tk(st, a - 1)))))) a = isClose(tk(st, a - 1)) ? Math.min(matchOf(st, a - 1), a - 1) : a - 1;
        const e = stmtEnd(st, i + 1, false);
        addBind(st, '$_', 'elem', a, a, e, '', i + 1, e, -1);
        return;
      }
      let k = i + 1;
      while (k < st.toks.length && !isP(st, k, '(') && !isP(st, k, ';') && tk(st, k).t !== 'eof') k += 1;
      if (!isP(st, k, '(')) return;
      const close = matchOf(st, k);
      const names = targetNames(st, i + 1, k);
      addBind(st, names[0] || '$_', 'elem', close, close, isP(st, close + 1, '{') ? matchOf(st, close + 1) : END, '', k + 1, close, -1);
    }
  }
}

function collectBindings(st: St): void {
  const lang = st.lang;
  const js = lang === 'node';
  for (let i = 0; i < st.toks.length && st.steps > 0; i += 1) {
    const t = tk(st, i);
    if (t.t === 'p' && t.v === '=>' && js) {
      if (isP(st, i - 1, ')')) {
        const o = matchOf(st, i - 1);
        bindParams(st, o, '', o + 1, i - 1, i);
      } else if (tk(st, i - 1).t === 'id') bindParams(st, i - 1, '', i - 1, i, i);
      continue;
    }
    if (t.t !== 'id') continue;
    if (tk(st, i - 1).t === 'm') {
      if ((t.v === 'append' || t.v === 'push' || t.v === 'extend' || t.v === 'concat') && isP(st, i + 1, '(') && tk(st, i - 2).t === 'id' && tk(st, i - 3).t !== 'm') {
        const c = matchOf(st, i + 1);
        addBind(st, tk(st, i - 2).v, 'push', c, 0, END, t.v, i + 2, c, -1);
      } else if (lang === 'ruby') collectOther(st, i);
      continue;
    }
    if (lang === 'python') collectPython(st, i);
    else if (js) collectNode(st, i);
    else collectOther(st, i);
    // assignment
    let p = i + 1;
    if (isP(st, p, ':') && (js || lang === 'python')) {
      // annotated: x: str = 'a'
      const e = tk(st, i - 1);
      const lead = js ? e.v === 'const' || e.v === 'let' || e.v === 'var' : i === 0 || e.t === 'nl' || e.t === 'eof';
      if (lead) {
        let q = p + 1;
        while (q < st.toks.length && !isP(st, q, '=') && tk(st, q).t !== 'nl' && tk(st, q).t !== 'eof' && !isP(st, q, ';') && !isP(st, q, ',')) q = isOpen(tk(st, q)) ? matchOf(st, q) + 1 : q + 1;
        if (isP(st, q, '=')) p = q;
      }
    }
    const op = tk(st, p);
    if (op.t !== 'p') continue;
    const par = st.parent[i] as number;
    if (op.v === '=' || op.v === ':=') {
      if (lang === 'python' && op.v === '=' && par >= 0) continue;
      const e = stmtEnd(st, p + 1, lang === 'python' ? par >= 0 : lang !== 'ruby' && lang !== 'powershell');
      if (e > p + 1) addBind(st, t.v, 'val', e, 0, END, '', p + 1, e, -1);
    } else if (op.v === '+=' || (op.v === '.=' && (lang === 'php' || lang === 'perl')) || (op.v === '<<' && lang === 'ruby')) {
      const e = stmtEnd(st, p + 1, true);
      if (e > p + 1) addBind(st, t.v, op.v === '<<' ? 'push' : 'aug', e, 0, END, '', p + 1, e, -1);
    }
  }
}

/** First token of the callee that ends before the bracket at open. */
function calleeStart(st: St, open: number): number {
  let i = open - 1;
  for (;;) {
    st.steps -= 1;
    const t = tk(st, i);
    if (isClose(t)) {
      const o = Math.min(matchOf(st, i), i);
      const pv = tk(st, o - 1);
      const adj = o > 0 && !tk(st, o).sp;
      if (adj && ((pv.t === 'id' && (!CONTROL.has(pv.v) || pv.v === 'import' || tk(st, o - 2).t === 'm')) || isClose(pv) || (pv.t === 'str' && t.v === ']')) && o < i) {
        i = o - 1;
        continue;
      }
      i = o;
    }
    if (i > 1 && tk(st, i - 1).t === 'm') {
      i -= 2;
      continue;
    }
    return Math.max(i, 0);
  }
}

const CONTROL = new Set([
  'if', 'elif', 'elsif', 'elseif', 'else', 'while', 'until', 'for', 'foreach', 'switch', 'case', 'match', 'catch', 'with', 'return', 'and', 'or', 'not',
  'in', 'is', 'of', 'unless', 'when', 'except', 'def', 'function', 'fn', 'sub', 'class', 'lambda', 'await', 'async', 'yield', 'new', 'typeof',
  'void', 'delete', 'throw', 'raise', 'do', 'then', 'end', 'begin', 'rescue', 'my', 'our', 'local', 'const', 'let', 'var', 'global', 'nonlocal',
  'import', 'from', 'as', 'pass', 'break', 'continue', 'use', 'package', 'module', 'try', 'finally', 'instanceof', 'assert', 'del', 'static', 'public', 'private',
]);

/* ------------------------------------------------------------------ */
/* Branches                                                             */
/* ------------------------------------------------------------------ */

const NULL_NAMES = new Set(['false', 'False', 'None', 'null', 'nil', 'undefined', 'FALSE', '$false', '$null']);
const MAX_VALUES = 8;
const MAX_LINKS = 200;
const MAX_NEST = 40;
/** Stands for "one of more values than are followed". */
const MANY = -2;

/** The arms of one if, try or switch. full: one of the arms always runs. */
function newChain(st: St, full: boolean, soft: boolean): number {
  st.chains.push({ arms: 0, full, soft, nodes: [] });
  return st.chains.length - 1;
}

function addArm(st: St, chain: number, idx: number, a: number, b: number): void {
  const c = st.chains[chain] as Chain;
  if (idx >= c.arms) c.arms = idx + 1;
  if (b > a) st.regions.push({ a, b, chain, idx });
}

function startsLine(st: St, i: number): boolean {
  const pv = tk(st, i - 1);
  return i === 0 || pv.t === 'nl' || pv.t === 'eof' || (pv.t === 'p' && (pv.v === ';' || pv.v === '{' || pv.v === '}'));
}

/** x = 1 if y */
function modifier(st: St, i: number): void {
  let a = i;
  while (a > 0 && st.steps > 0 && !startsLine(st, a) && !isOpen(tk(st, a - 1))) {
    st.steps -= 1;
    a = isClose(tk(st, a - 1)) ? Math.min(matchOf(st, a - 1), a - 1) : a - 1;
  }
  addArm(st, newChain(st, false, false), 0, a, i);
}

function pythonArms(st: St, i: number, seen: Set<number>): void {
  const t = tk(st, i);
  if (seen.has(i) || (t.v !== 'if' && t.v !== 'try' && t.v !== 'case') || isP(st, i + 1, '=') || !(i === 0 || tk(st, i - 1).t === 'nl')) return;
  const chain = newChain(st, false, t.v === 'try');
  const own = i === 0 ? 0 : tk(st, i - 1).n;
  let k = i;
  let idx = 0;
  let arms = 0;
  for (;;) {
    const w = tk(st, k).v;
    const wild = w === 'case' && isId(st, k + 1, '_') && isP(st, k + 2, ':');
    if (w === 'finally') break;
    if (arms > 0 && !(w === 'else' && t.v === 'try')) idx += 1;
    if (w === 'else' || w === 'except' || wild) (st.chains[chain] as Chain).full = t.v === 'try' ? w === 'except' || (st.chains[chain] as Chain).full : true;
    const e = pyBlockEnd(st, k);
    addArm(st, chain, w === 'else' && t.v === 'try' ? 0 : idx, k, e);
    arms += 1;
    seen.add(k);
    k = skipNl(st, e);
    if (k === e || tk(st, k - 1).n !== own || tk(st, k).t !== 'id') break;
    const n = tk(st, k).v;
    if (t.v === 'if' ? n !== 'elif' && n !== 'else' : t.v === 'case' ? n !== 'case' : n !== 'except' && n !== 'else' && n !== 'finally') break;
  }
}

const NESTED_BODY = new Set(['if', 'for', 'foreach', 'while', 'switch', 'try', 'do', 'with']);

function braceArms(st: St, i: number, seen: Set<number>): void {
  const t = tk(st, i);
  if (t.v !== 'if' && t.v !== 'unless' && t.v !== 'try' && t.v !== 'switch') return;
  if (seen.has(i) || tk(st, i - 1).t === 'm') return;
  if (t.v === 'switch') {
    if (!isP(st, i + 1, '(')) return;
    const open = skipNl(st, matchOf(st, i + 1) + 1);
    if (!isP(st, open, '{')) return;
    const close = matchOf(st, open);
    const chain = newChain(st, false, true);
    let idx = -1;
    let from = 0;
    for (let k = open + 1; k < close; ) {
      const u = tk(st, k);
      if (st.lang === 'powershell' ? u.t === 'p' && u.v === '{' : u.t === 'id' && (u.v === 'case' || u.v === 'default')) {
        if (idx >= 0 && st.lang !== 'powershell') addArm(st, chain, idx, from, k);
        idx += 1;
        from = k;
        if (st.lang === 'powershell') addArm(st, chain, idx, k, matchOf(st, k));
        if (u.v === 'default' || isId(st, k - 1, 'default')) (st.chains[chain] as Chain).full = true;
      }
      k = isOpen(u) ? Math.max(matchOf(st, k), k) + 1 : k + 1;
    }
    if (idx >= 0 && st.lang !== 'powershell') addArm(st, chain, idx, from, close);
    return;
  }
  if (st.lang === 'perl' && t.v !== 'try' && !(isP(st, i + 1, '(') && isP(st, matchOf(st, i + 1) + 1, '{'))) {
    modifier(st, i);
    return;
  }
  const chain = newChain(st, false, t.v === 'try');
  let k = i;
  let idx = 0;
  for (;;) {
    const w = tk(st, k).v;
    seen.add(k);
    let p = skipNl(st, k + 1);
    if (isP(st, p, '(')) p = skipNl(st, matchOf(st, p) + 1);
    let end = p;
    if (isP(st, p, '{')) end = matchOf(st, p);
    else if (st.lang === 'perl' || st.lang === 'powershell' || t.v === 'try' || (tk(st, p).t === 'id' && NESTED_BODY.has(tk(st, p).v))) return;
    else end = stmtEnd(st, p, false);
    addArm(st, chain, idx, k, end);
    if (w === 'else' || w === 'catch') (st.chains[chain] as Chain).full = true;
    if (w === 'else') return;
    idx += 1;
    k = isClose(tk(st, end)) && isP(st, p, '{') ? skipNl(st, end + 1) : skipNl(st, isP(st, end, ';') ? end + 1 : end);
    const n = tk(st, k);
    if (n.t !== 'id') return;
    if (t.v === 'try') {
      if (n.v !== 'catch') return;
    } else if (n.v === 'else' && isId(st, k + 1, 'if')) k += 1;
    else if (n.v !== 'else' && n.v !== 'elseif' && n.v !== 'elsif') return;
  }
}

interface RubyBlock {
  /** if, case, begin or other */
  kind: string;
  chain: number;
  idx: number;
  from: number;
}

const RUBY_LEAD = new Set(['=', '(', '[', '||=', '|', ',', '=>', '+', '<<']);

function rubyArms(st: St): void {
  const stack: RubyBlock[] = [];
  let loopLine = false;
  for (let i = 0; i < st.toks.length; i += 1) {
    const t = tk(st, i);
    if (t.t === 'nl' || (t.t === 'p' && t.v === ';')) loopLine = false;
    const pv = tk(st, i - 1);
    if (t.t !== 'id' || pv.t === 'm' || isP(st, i + 1, ':')) continue;
    const lead = (startsLine(st, i) && pv.v !== '}') || (pv.t === 'p' && RUBY_LEAD.has(pv.v)) || (pv.t === 'id' && (pv.v === 'then' || pv.v === 'else' || pv.v === 'do' || pv.v === 'begin'));
    const top = stack[stack.length - 1];
    const w = t.v;
    if (w === 'if' || w === 'unless') {
      if (lead) stack.push({ kind: 'if', chain: newChain(st, false, false), idx: 0, from: i });
      else modifier(st, i);
    } else if (w === 'while' || w === 'until' || w === 'for') {
      if (lead) {
        stack.push({ kind: 'other', chain: -1, idx: 0, from: i });
        loopLine = true;
      }
    } else if (w === 'def' || w === 'class' || w === 'module') stack.push({ kind: 'other', chain: -1, idx: 0, from: i });
    else if (w === 'do') {
      if (!loopLine) stack.push({ kind: 'other', chain: -1, idx: 0, from: i });
      loopLine = false;
    } else if (w === 'case') stack.push({ kind: 'case', chain: newChain(st, false, false), idx: -1, from: -1 });
    else if (w === 'begin') stack.push({ kind: 'begin', chain: newChain(st, false, true), idx: 0, from: i });
    else if (!top) continue;
    else if (w === 'end') {
      if (top.chain >= 0 && top.from >= 0) addArm(st, top.chain, top.idx, top.from, i);
      stack.pop();
    } else if (top.chain >= 0 && (w === 'elsif' || w === 'else' || w === 'when' || ((w === 'rescue' || w === 'ensure') && startsLine(st, i)))) {
      if (top.from >= 0) addArm(st, top.chain, top.idx, top.from, i);
      top.from = w === 'ensure' ? -1 : i;
      if (w === 'else' && top.kind === 'begin') top.idx = 0;
      else top.idx = Math.max(top.idx + 1, w === 'rescue' ? (st.chains[top.chain] as Chain).arms : 0);
      if (w === 'rescue' || (w === 'else' && top.kind !== 'begin')) (st.chains[top.chain] as Chain).full = true;
    }
  }
}

/** Find the arms of every if, try and switch and note the innermost one of each token. */
function collectBranches(st: St): void {
  const seen = new Set<number>();
  if (st.lang === 'ruby') rubyArms(st);
  else {
    for (let i = 0; i < st.toks.length; i += 1) {
      if (tk(st, i).t !== 'id') continue;
      if (st.lang === 'python') pythonArms(st, i, seen);
      else braceArms(st, i, seen);
    }
  }
  if (st.regions.length === 0) return;
  // a try without a handler has one arm that always runs
  const list = st.regions
    .filter((r) => !((st.chains[r.chain] as Chain).arms < 2 && (st.chains[r.chain] as Chain).soft))
    .sort((x, y) => x.a - y.a || y.b - x.b || x.chain - y.chain);
  const stack: Array<{ node: number; b: number }> = [];
  let next = 0;
  for (let i = 0; i < st.toks.length; i += 1) {
    while (stack.length > 0 && (stack[stack.length - 1] as { node: number; b: number }).b <= i) stack.pop();
    while (next < list.length && (list[next] as Region).a <= i) {
      const r = list[next] as Region;
      next += 1;
      if (stack.length >= MAX_NEST || r.b <= i) continue;
      const top = stack[stack.length - 1];
      const node = st.nodes.length;
      st.nodes.push({ up: top ? top.node : -1, chain: r.chain, idx: r.idx });
      (st.chains[r.chain] as Chain).nodes.push(node);
      stack.push({ node, b: top ? Math.min(top.b, r.b) : r.b });
    }
    const last = stack[stack.length - 1];
    st.branch.push(last ? last.node : -1);
  }
}

/** The arm that holds token i, or -1. */
function armOf(st: St, i: number): number {
  const n = st.branch[i];
  return n === undefined ? -1 : n;
}

function covers(st: St, covered: Set<number>, node: number): boolean {
  for (let n = node; n >= 0; n = (st.nodes[n] as BranchNode).up) if (covered.has(n)) return true;
  return false;
}

/** Note an assignment in an arm. True when no earlier assignment can be seen past it. */
function cover(st: St, covered: Set<number>, node: number, around: Set<number>): boolean {
  let n = node;
  while (n >= 0) {
    if (around.has(n)) return true;
    covered.add(n);
    const c = st.chains[(st.nodes[n] as BranchNode).chain] as Chain;
    if (!c.full) return false;
    const done = new Set<number>();
    for (const k of c.nodes) {
      if (covered.has(k)) done.add((st.nodes[k] as BranchNode).idx);
      else if (!c.soft) return false;
    }
    if (done.size < c.arms) return false;
    n = (st.nodes[n] as BranchNode).up;
  }
  return true;
}

function isNull(st: St, b: Binding): boolean {
  return b.kind === 'val' && b.b === b.a + 1 && tk(st, b.a).t === 'id' && NULL_NAMES.has(tk(st, b.a).v);
}

/** Position of the last binding in list at or before pos, plus one. */
function upTo(st: St, list: number[], pos: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((st.binds[list[mid] as number] as Binding).pos <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Bindings whose value a name can have at pos inside arm: the latest one, and the earlier ones
 * it does not hide because it sits in an arm that may not have run.
 */
function reaching(st: St, name: string, pos: number, arm: number): number[] {
  const list = st.byName.get(name);
  if (!list) return [];
  const out: number[] = [];
  let nothing = -1;
  let around: Set<number> | null = null;
  const chains = new Set<number>();
  const covered = new Set<number>();
  const top = upTo(st, list, pos);
  for (let i = top - 1; i >= 0; i -= 1) {
    if (top - i > MAX_LINKS) {
      out.push(MANY);
      break;
    }
    st.steps -= 1;
    const k = list[i] as number;
    const b = st.binds[k] as Binding;
    if (pos < b.from || pos >= b.to) continue;
    const node = armOf(st, b.kind === 'val' || b.kind === 'aug' || b.kind === 'push' || b.kind === 'key' ? b.a : b.pos);
    if (node >= 0 && node !== arm) {
      if (around === null) {
        around = new Set<number>();
        for (let n = arm; n >= 0; n = (st.nodes[n] as BranchNode).up) {
          around.add(n);
          chains.add((st.nodes[n] as BranchNode).chain);
        }
      }
      if (covers(st, covered, node) || otherArm(st, node, around, chains)) continue;
    }
    if (isNull(st, b)) nothing = nothing < 0 ? k : nothing;
    else if (out.length === MAX_VALUES) {
      out.push(MANY);
      break;
    } else out.push(k);
    if (node < 0 || node === arm || cover(st, covered, node, around as Set<number>)) break;
  }
  return out.length === 0 && nothing >= 0 ? [nothing] : out;
}

/** The arm node and an arm in around belong to the same if, and only one of them runs. */
function otherArm(st: St, node: number, around: Set<number>, chains: Set<number>): boolean {
  for (let n = node; n >= 0 && !around.has(n); n = (st.nodes[n] as BranchNode).up) {
    const c = (st.nodes[n] as BranchNode).chain;
    if (chains.has(c) && !(st.chains[c] as Chain).soft) return true;
  }
  return false;
}

/** The binding of the current choice. More than one is a choice, like the items of a loop. */
function choose(st: St, list: number[]): number {
  const n = list.length;
  if (n < 2) return n === 0 ? -1 : (list[0] as number);
  const key = -((list[0] as number) * 16 + n) - 1;
  touch(st, key, n);
  return list[Math.min(st.pick.get(key) || 0, n - 1)] as number;
}

/* ------------------------------------------------------------------ */
/* Expression reader                                                    */
/* ------------------------------------------------------------------ */

const COMPARE = new Set(['==', '!=', '===', '!==', '<', '>', '<=', '>=', '=~', '!~', '<=>', 'in', 'is', 'instanceof', 'eq', 'ne', 'lt', 'gt']);
const LEAD_WORDS = new Set(['await', 'new', 'return', 'yield', 'typeof', 'void', 'my', 'our', 'local', 'const', 'let', 'var', 'not', 'async', 'raise', 'throw']);
const LEAD_PUNCT = new Set(['*', '**', '...', '&', '\\', '-', '+', '!', '@', '~', '<', '%', '$', '/']);

/** Items of an argument or list range. Spread elements are expanded. */
function evalList(st: St, a: number, b: number): Val[] {
  const out: Val[] = [];
  for (const r of splitRange(st, a, b)) {
    if (st.budget < 0) {
      st.volatile += 1;
      out.push(unknown('VALUE'));
      break;
    }
    const t = tk(st, r.a);
    const v = evalRange(st, r.a, r.b);
    const spread = t.t === 'p' && (t.v === '*' || t.v === '...');
    const words = t.t === 'str' && t.n === 2;
    if (v.items && !v.lit && !v.keys && (spread || words || (st.lang === 'perl' && !isP(st, r.a, '[')))) out.push(...v.items);
    else out.push(v);
  }
  return out;
}

function holeName(st: St, a: number, b: number): string {
  for (let i = b - 1; i >= a; i -= 1) {
    const t = tk(st, i);
    if (t.t === 'id' && !CONTROL.has(t.v)) return t.v;
    if (t.t === 'str' && plain(t) !== '' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(plain(t))) return plain(t);
  }
  return 'VALUE';
}

function evalRange(st: St, from: number, to: number): Val {
  let a = from;
  let b = to;
  st.budget -= 1;
  st.work -= 1;
  st.steps -= 5;
  if (st.budget < 0 || st.depth > 40 || st.steps < 0) {
    st.volatile += 1;
    st.cuts += 1;
    return unknown('VALUE');
  }
  const key = from * (st.toks.length + 1) + to;
  const old = st.over.length === 0 ? st.memo.get(key) || st.near.get(key) : undefined;
  if (old) return copyVal(old);
  const mark = st.volatile;
  const cuts = st.cuts;
  while (a < b && (tk(st, a).t === 'nl' || (tk(st, a).t === 'id' && LEAD_WORDS.has(tk(st, a).v) && tk(st, a + 1).t !== 'm' && a + 1 < b) || (tk(st, a).t === 'p' && LEAD_PUNCT.has(tk(st, a).v)))) a += 1;
  while (b > a && (tk(st, b - 1).t === 'nl' || isP(st, b - 1, ';') || isP(st, b - 1, ','))) b -= 1;
  if (a >= b) return mk('', false, true);
  st.depth += 1;
  const v = evalInner(st, a, b);
  st.depth -= 1;
  if (v.hole === 'VALUE' && !v.lit) v.hole = unknown(holeName(st, a, b)).hole;
  if (st.over.length === 0 && st.cuts === cuts) (st.volatile === mark ? st.memo : st.near).set(key, copyVal(v));
  return v;
}

function evalInner(st: St, a: number, b: number): Val {
  const lang = st.lang;
  if (lang === 'perl' && b === a + 2 && a > 0 && isP(st, a - 1, '<') && isP(st, a + 1, '>')) return perlHandle(st, a - 1);
  const t0 = tk(st, a);
  if (t0.t === 'id' && (t0.v === 'lambda' || t0.v === 'function' || t0.v === 'fn' || t0.v === 'sub' || t0.v === 'proc') && b > a + 1) return unknown('VALUE');
  if (t0.t === 'p' && t0.v === '->' && lang === 'ruby') return unknown('VALUE');
  const plus: number[] = [];
  let quest = -1;
  let colon = -1;
  let orAt = -1;
  let cmp = -1;
  let pyIf = -1;
  let pyElse = -1;
  let mod = -1;
  let div = -1;
  let mul = -1;
  let forAt = -1;
  let comma = -1;
  for (let i = a; i < b; ) {
    st.steps -= 1;
    const t = tk(st, i);
    if (t.t === 'p' && i > a) {
      if (t.v === '=>' && lang === 'node') return unknown('VALUE');
      if (t.v === '+' || (t.v === '.' && (lang === 'php' || lang === 'perl'))) plus.push(i);
      else if (t.v === '?' && quest < 0 && lang !== 'python') quest = i;
      else if (t.v === ':' && quest >= 0 && colon < 0) colon = i;
      else if (t.v === '||' || t.v === '??' || (t.v === '//' && lang === 'perl') || t.v === '?:') orAt = orAt < 0 ? i : orAt;
      else if (t.v === '&&') orAt = orAt < 0 ? i : orAt;
      else if (COMPARE.has(t.v)) cmp = i;
      else if (t.v === '%' && mod < 0) mod = i;
      else if (t.v === '/' && div < 0) div = i;
      else if (t.v === '*' && mul < 0) mul = i;
      else if (t.v === ',' && comma < 0) comma = i;
    } else if (t.t === 'id' && i > a && tk(st, i - 1).t !== 'm') {
      if (lang === 'python') {
        if (t.v === 'if' && pyIf < 0) pyIf = i;
        else if (t.v === 'else' && pyElse < 0) pyElse = i;
        else if (t.v === 'for' && forAt < 0) forAt = i;
      }
      if (t.v === 'or' || t.v === 'and') orAt = orAt < 0 ? i : orAt;
      else if (COMPARE.has(t.v)) cmp = i;
    }
    i = isOpen(t) ? Math.max(matchOf(st, i), i) + 1 : i + 1;
  }
  if (comma >= 0) return listOf(evalList(st, a, b));
  if (forAt >= 0 && lang === 'python') return comprehension(st, a, forAt, b);
  if (pyIf >= 0 && pyElse > pyIf) return eitherOf(evalRange(st, a, pyIf), evalRange(st, pyElse + 1, b));
  if (quest >= 0 && colon > quest) return eitherOf(evalRange(st, quest + 1, colon), evalRange(st, colon + 1, b));
  if (orAt >= 0) return eitherOf(evalRange(st, a, orAt), evalRange(st, orAt + 1, b));
  if (cmp >= 0) return unknown('VALUE');
  if (plus.length > 0) {
    let v: Val | null = null;
    let from = a;
    for (const p of plus.concat([b])) {
      if (p > from) {
        const x = evalRange(st, from, p);
        v = v === null ? x : concat(v, x);
      }
      from = p + 1;
    }
    if (v) {
      v.path = '';
      v.file = '';
      v.num = false;
      return v;
    }
  }
  if (mod >= 0 && (lang === 'python' || lang === 'ruby')) {
    const l = evalRange(st, a, mod);
    const r = evalRange(st, mod + 1, b);
    if (l.lit) return formatPercent(l, r.items && !r.lit ? r.items : [r]);
    return unknown('VALUE');
  }
  if (div >= 0) {
    const l = evalRange(st, a, div);
    if (l.path.startsWith('pathlib.')) {
      const pieces: Val[] = [l];
      let from = div + 1;
      for (let i = div + 1; i <= b; ) {
        if (i === b || isP(st, i, '/')) {
          pieces.push(evalRange(st, from, i));
          from = i + 1;
        }
        i = isOpen(tk(st, i)) ? Math.max(matchOf(st, i), i) + 1 : i + 1;
      }
      const v = joinPath(pieces, true);
      v.path = 'pathlib.Path()';
      return v;
    }
    return unknown('VALUE');
  }
  if (mul >= 0) {
    const l = evalRange(st, a, mul);
    l.dyn = true;
    return l;
  }
  return evalPostfix(st, a, b);
}

/** One of two values, chosen at run time: the first readable one, marked dynamic. */
function eitherOf(x: Val, y: Val): Val {
  const v = copyVal(x.lit || (!x.dyn && x.path !== '') || x.items ? x : y.lit || y.items ? y : x);
  v.dyn = true;
  taint(v, x);
  taint(v, y);
  return v;
}

function comprehension(st: St, a: number, forAt: number, b: number): Val {
  let inAt = forAt + 1;
  while (inAt < b && !isId(st, inAt, 'in')) inAt += 1;
  let e = inAt + 1;
  while (e < b && !isId(st, e, 'if') && !isId(st, e, 'for')) e = isOpen(tk(st, e)) ? Math.max(matchOf(st, e), e) + 1 : e + 1;
  const it = evalRange(st, inAt + 1, e);
  const names = targetNames(st, forAt + 1, inAt);
  if (it.items && !it.lit && names.length === 1) {
    const out: Val[] = [];
    for (const x of it.items) {
      if (st.budget < 0) break;
      st.over.push({ name: names[0] as string, val: x });
      out.push(evalRange(st, a, forAt));
      st.over.pop();
    }
    return listOf(out);
  }
  const v = evalRange(st, a, forAt);
  v.dyn = true;
  return listOf([v]);
}

function formatPercent(f: Val, args: Val[]): Val {
  const parts: Val[] = [];
  let rest = f.s;
  let k = 0;
  for (;;) {
    const m = /%(?:\([A-Za-z0-9_]+\))?[-+0-9]*(?:\.[0-9]+)?([sdrixfu%])/.exec(rest);
    if (!m) break;
    parts.push(lit(rest.slice(0, m.index)));
    if (m[1] === '%') parts.push(lit('%'));
    else {
      parts.push(args[k] || unknown('VALUE'));
      k += 1;
    }
    rest = rest.slice(m.index + m[0].length);
  }
  parts.push(lit(rest));
  return taint(concatAll(parts, ''), f);
}

function formatBraces(st: St, f: Val, args: Arg[]): Val {
  const pos = posVals(st, args);
  const parts: Val[] = [];
  let rest = f.s;
  let k = 0;
  for (;;) {
    const m = /\{([A-Za-z0-9_]*)[^{}]*\}/.exec(rest);
    if (!m) break;
    parts.push(lit(rest.slice(0, m.index)));
    const name = m[1] as string;
    if (name === '') {
      parts.push(pos[k] || unknown('VALUE'));
      k += 1;
    } else if (/^[0-9]+$/.test(name)) parts.push(pos[parseInt(name, 10)] || unknown('VALUE'));
    else parts.push(kw(st, args, name) || unknown(name));
    rest = rest.slice(m.index + m[0].length);
  }
  parts.push(lit(rest));
  return taint(concatAll(parts, ''), f);
}

/** Positional arguments. Named ones are left out, spread ones expanded. */
function posVals(st: St, args: Arg[]): Val[] {
  const out: Val[] = [];
  for (const g of args) if (g.name === '') out.push(...evalList(st, g.a, g.b));
  return out;
}

function objGet(v: Val | null | undefined, key: string): Val | null {
  if (!v || !v.keys || !v.items) return null;
  const k = v.keys.lastIndexOf(key);
  return k < 0 ? null : (v.items[k] as Val);
}

/** Named argument, or a key of an options object among the arguments. */
function kw(st: St, args: Arg[], name: string): Val | null {
  for (const g of args) if (g.name === name) return evalRange(st, g.a, g.b);
  for (const g of args) {
    if (g.name !== '') continue;
    const t = tk(st, g.a);
    if (isP(st, g.a, '{') || (t.t === 'id' && g.b === g.a + 1) || t.v === 'array' || (st.lang === 'php' && t.v === '[')) {
      const x = objGet(evalRange(st, g.a, g.b), name);
      if (x) return x;
    }
  }
  return null;
}

function truthy(v: Val | null): boolean {
  return v !== null && (v.path === 'true' || v.path === 'True' || numOf(v) > 0);
}

function strVal(st: St, t: Tok): Val {
  if (t.n === 2) return listOf(plain(t).split(/[ \t\n]+/).filter((w) => w !== '').map(lit));
  const parts = t.parts || [];
  if (parts.length === 0) return lit('');
  let v: Val | null = null;
  for (const p of parts) {
    const x = p.hole ? evalRange(st, p.a, p.b) : lit(p.v);
    if (p.hole && x.items && !x.lit) x.items = null;
    v = v === null ? x : concat(v, x);
  }
  const r = copyVal(v as Val);
  r.path = '';
  r.num = false;
  if (parts.length > 1) r.file = '';
  if (t.n === 3) r.bytes = true;
  return r;
}

function objVal(st: St, open: number): Val {
  const keys: string[] = [];
  const items: Val[] = [];
  for (const r of splitRange(st, open + 1, matchOf(st, open))) {
    if (st.budget < 0) {
      st.volatile += 1;
      break;
    }
    const a = skipNl(st, r.a);
    const t = tk(st, a);
    const sep = tk(st, a + 1);
    if (t.t === 'p' && (t.v === '...' || t.v === '**')) {
      const x = evalRange(st, a + 1, r.b);
      if (x.keys && x.items) {
        keys.push(...x.keys);
        items.push(...x.items);
      } else {
        keys.push('...');
        items.push(x);
      }
      continue;
    }
    if (t.t !== 'id' && t.t !== 'str' && t.t !== 'num') continue;
    keys.push(t.t === 'str' ? plain(t) : t.v);
    if (sep.t === 'p' && (sep.v === ':' || sep.v === '=>')) items.push(evalRange(st, a + 2, r.b));
    else items.push(evalRange(st, a, r.b));
  }
  const v = listOf(items);
  v.keys = keys;
  return v;
}

/** Value of a name at a position. */
function nameVal(st: St, name: string, pos: number): Val {
  for (let i = st.over.length - 1; i >= 0; i -= 1) {
    const o = st.over[i] as { name: string; val: Val };
    if (o.name === name) return copyVal(o.val);
  }
  const at = findBind(st, name, pos);
  if (at === MANY) {
    const v = unknown(name);
    v.path = name;
    return v;
  }
  if (at >= 0) {
    const v = keptOnly(st, at, name, pos, bindVal(st, at));
    if (v.path === 'null') return unknown(name); // a placeholder, set for real somewhere else
    v.hole = v.lit ? v.hole : unknown(name).hole;
    if (v.path === '' && !v.lit && !v.items) v.path = name;
    return v;
  }
  if (name === '__dirname' || name === '__DIR__') return lit('.');
  if (name === '__file__' || name === '__filename' || name === '__FILE__') return lit('./script');
  if (name === 'true' || name === 'True' || name === 'TRUE' || name === '$true') {
    const v = mk('true', false, false);
    v.path = 'true';
    return v;
  }
  if (NULL_NAMES.has(name)) {
    const v = mk('', false, false);
    v.path = 'null';
    return v;
  }
  if (name === 'PHP_EOL') return lit('\n');
  if (name === 'DIRECTORY_SEPARATOR') return lit('/');
  if (name === '$PROGRAM_NAME' || name === 'PHP_BINARY') return lit(st.lang);
  for (const m of st.stars) {
    if (opOf(st.lang, m + '.' + name) !== undefined && !st.funcs.has(name)) {
      const v = unknown(name);
      v.path = m + '.' + name;
      return v;
    }
  }
  const v = unknown(name);
  v.path = normPath(st.lang, name);
  v.data = isEnvPath(st.lang, v.path);
  if (!st.funcs.has(name) && BARE.has(name) && (st.lang === 'python' || st.lang === 'node')) v.path = BARE.get(name) as string;
  if (st.funcs.has(name)) v.path = 'local ' + name;
  return v;
}

/** The arm that the if at token `from` opens holds token pos. */
function armHolds(st: St, from: number, pos: number): boolean {
  return st.regions.some((r) => r.a === from && from < pos && pos < r.b);
}

/**
 * for f in os.listdir('.'): if f in ['dist', 'tmp']: rmtree(f)
 * The name of any entry of the folder, unless a test before it only lets the names of a written list through.
 */
function keptOnly(st: St, at: number, name: string, pos: number, v: Val): Val {
  const b = st.binds[at] as Binding;
  if (b.kind !== 'elem' || !v.lit || (v.s !== '*' && v.s !== './*')) return v;
  const from = Math.max(b.b, pos - MOST_TOKENS);
  st.steps -= pos - from;
  for (let k = from; k < pos + 40; k += 1) {
    if (!isId(st, k, name)) continue;
    let a = -1;
    let to = -1;
    let ok = false;
    if (st.lang === 'python') {
      const not = isId(st, k + 1, 'not');
      a = not ? k + 3 : k + 2;
      if (k >= pos || !isId(st, a - 1, 'in') || !(isId(st, k - 1, 'if') || isId(st, k - 1, 'elif'))) continue;
      to = isOpen(tk(st, a)) ? matchOf(st, a) + 1 : a + 1;
      if (!isP(st, to, ':') && (not || !isId(st, to, 'and'))) continue;
      ok = not ? isId(st, skipNl(st, to + 1), 'continue') && skipNl(st, to + 1) < pos : armHolds(st, k - 1, pos);
    } else {
      // drop.include?(f), drop.includes(f)
      if (!isP(st, k - 1, '(') || !isP(st, k + 1, ')') || !/^(?:include\??|includes|has|member\??)$/.test(tk(st, k - 2).v) || tk(st, k - 3).t !== 'm') continue;
      to = k - 3;
      a = isClose(tk(st, to - 1)) ? matchOf(st, to - 1) : to - 1;
      if (st.lang === 'ruby') {
        const lead = tk(st, a - 1).v;
        if (k < pos) ok = (lead === 'unless' && isId(st, a - 2, 'next')) || (lead === 'if' && (tk(st, k + 2).t === 'nl' || isP(st, k + 2, '&&') || isId(st, k + 2, 'then')) && armHolds(st, a - 1, pos));
        else if (lead === 'if') {
          ok = true;
          for (let i = pos; i < a && ok; i += 1) if (tk(st, i).t === 'nl' || isP(st, i, ';')) ok = false;
        }
      } else if (st.lang === 'node' && k < pos) {
        const not = isP(st, a - 1, '!');
        const open = not ? a - 2 : a - 1;
        if (!isP(st, open, '(') || !isId(st, open - 1, 'if') || !(isP(st, k + 2, ')') || (!not && isP(st, k + 2, '&&')))) continue;
        const body = skipNl(st, k + 3);
        const word = isP(st, body, '{') ? skipNl(st, body + 1) : body;
        ok = not ? word < pos && (isId(st, word, 'continue') || isId(st, word, 'return')) : armHolds(st, open - 1, pos);
      }
    }
    if (!ok) continue;
    const list = evalRange(st, a, to);
    const names = list.items && !list.lit && !list.keys ? list.items : [];
    if (names.length === 0 || names.length > 64 || !names.every((x) => x.lit && !x.dyn && !x.items && !x.s.includes('*'))) continue;
    if (names.length > 1) touch(st, at, names.length);
    return copyVal(names[Math.min(st.pick.get(at) || 0, names.length - 1)] as Val);
  }
  return v;
}

/** sorted(glob(p))[:-3]: a part of a listing. Not name[:-3], which cuts the name of one file. */
function partOfList(st: St, v: Val, a: number, open: number, close: number): boolean {
  if (!isListing(v)) return false;
  let range = false;
  for (let k = open + 1; k < close; k = isOpen(tk(st, k)) ? Math.max(matchOf(st, k), k) + 1 : k + 1) {
    if (st.lang === 'python' ? isP(st, k, ':') : st.lang === 'ruby' && (isP(st, k, '..') || isP(st, k, '...'))) range = true;
  }
  if (!range) return false;
  for (let k = a; k < open; k += 1) {
    const t = tk(st, k);
    st.steps -= 1;
    if (t.t === 'id' && (st.byName.get(t.v) || []).some((n) => /^(?:elem|param)$/.test((st.binds[n] as Binding).kind))) return false;
  }
  return true;
}

/** Perl: <$f> is the content of the file that open($f, '<', path) gave it. */
function perlHandle(st: St, at: number): Val {
  const v = unknown('line');
  v.path = '<>';
  st.steps -= at;
  for (let i = at - 1; i >= 0; i -= 1) {
    if (!isId(st, i, 'open')) continue;
    const args = isP(st, i + 1, '(') ? argsIn(st, i + 2, matchOf(st, i + 1)) : argsIn(st, i + 1, stmtEnd(st, i + 1, false));
    const first = args[0];
    const last = args[args.length - 1];
    if (!first || !last || args.length < 2 || !isId(st, first.b - 1, tk(st, at + 1).v)) continue;
    const from = evalRange(st, last.a, last.b);
    const path = from.s.replace(/^[ \t]*<?[ \t]*/, '');
    if (from.lit && !from.dyn && path !== '' && !/^[>|+]|[|]$/.test(path)) {
      v.file = path;
      v.data = true;
    }
    return v;
  }
  return v;
}

function bindVal(st: St, at: number): Val {
  const b = st.binds[at] as Binding;
  if (b.kind === 'path') {
    const c = constVal(st.lang, normPath(st.lang, b.path));
    if (c) return c;
    const v = unknown(b.name);
    v.path = normPath(st.lang, b.path);
    v.data = isEnvPath(st.lang, v.path);
    return v;
  }
  if (b.kind === 'val') return copyVal(evalRange(st, b.a, b.b));
  if (b.kind === 'key') return member(st, evalRange(st, b.a, b.b), b.path, b.a);
  if (b.kind === 'aug' || b.kind === 'push') {
    let prev = unknown(b.name);
    if (st.links < MAX_LINKS) {
      const k = choose(st, reaching(st, b.name, b.pos - 1, armOf(st, b.a)));
      st.links += 1;
      if (k >= 0) prev = bindVal(st, k);
      st.links -= 1;
    } else {
      st.volatile += 1;
      st.cuts += 1;
    }
    const isCall = isP(st, b.a, '(') && matchOf(st, b.a) === b.b;
    if (b.kind === 'aug') return concat(prev, evalRange(st, b.a, b.b));
    const added = isCall ? evalList(st, b.a + 1, b.b) : [evalRange(st, b.a, b.b)];
    if (prev.lit && !isCall && added[0]) return concat(prev, added[0]);
    if (!prev.items || b.path === 'concat') return prev;
    const flat: Val[] = [];
    for (const x of added) {
      if (b.path === 'extend' && x.items && !x.lit) flat.push(...x.items);
      else flat.push(x);
    }
    return listOf(prev.items.concat(flat));
  }
  if (b.kind === 'elem') {
    const it = evalRange(st, b.a, b.b);
    if (it.items && !it.lit && !it.keys && it.items.length > 0) {
      const n = it.items.length;
      if (n > 1) touch(st, at, n);
      let v = it.items[Math.min(st.pick.get(at) || 0, n - 1)] as Val;
      if (b.idx >= 0 && v.items) v = v.items[b.idx] || unknown(b.name);
      return taint(copyVal(v), it);
    }
    if (it.lit && !it.items && st.lang === 'perl') return copyVal(it);
    return taint(unknown(b.name), it);
  }
  // parameter: values at the call sites
  const sites = st.sites.get(b.path) || [];
  if (sites.length === 0) return unknown(b.name);
  const n = sites.length;
  if (n > 1) touch(st, at, n);
  const open = sites[Math.min(st.pick.get(at) || 0, n - 1)] as number;
  const args = argsIn(st, open + 1, matchOf(st, open));
  for (const g of args) if (g.name === b.name) return copyVal(evalRange(st, g.a, g.b));
  const g = args.filter((x) => x.name === '')[b.idx];
  return g ? copyVal(evalRange(st, g.a, g.b)) : unknown(b.name);
}

function touch(st: St, at: number, n: number): void {
  st.volatile += 1;
  if (!st.pick.has(at)) st.touched.set(at, n);
}

/** Constants of the standard libraries. */
function constVal(lang: string, p: string): Val | null {
  if (p === 'os.sep' || p === 'path.sep' || p === 'os.path.sep') return lit('/');
  if (p === 'os.curdir' || p === 'import.meta.dirname' || p === 'import.meta.dir') return lit('.');
  if (p === 'import.meta.filename' || p === 'import.meta.path') return lit('./script');
  if (p === 'os.devnull' || p === 'File.NULL') return lit('/dev/null');
  if (p === 'sys.executable') return lit('python3');
  if (p === 'process.execPath' || p === 'process.argv0') return lit('node');
  if (p === 'RbConfig.ruby') return lit('ruby');
  if (lang === 'powershell' && /^\$env:(?:userprofile|home)$/.test(p)) return lit('~');
  if (lang === 'powershell' && (p === '$home' || p === '$pwd' || p === '$pwd.path')) return lit(p === '$home' ? '~' : '.');
  if (lang === 'powershell' && /^\$env:te?mp$/.test(p)) return lit('/tmp');
  return null;
}

/** v.name, v['name'] or v->name. */
function member(st: St, v: Val, name: string, pos: number): Val {
  const got = objGet(v, name);
  if (got) return copyVal(got);
  if (v.items && !v.lit && /^[0-9]+$/.test(name)) {
    const x = v.items[parseInt(name, 10)];
    return x ? copyVal(x) : taint(unknown('VALUE'), v);
  }
  if (isEnvPath(st.lang, v.path)) {
    const e = envValue(name);
    e.path = '';
    return e;
  }
  const base = v.path;
  if (base === 'globals()' || base === 'vars()' || base === 'locals()' || base === 'sys.modules') return nameVal(st, name, pos);
  if (base.startsWith('pathlib.Path') && v.lit) {
    if (name === 'parent' || name === 'name' || name === 'stem') {
      const r = copyVal(v);
      r.s = name === 'parent' ? dirName(v.s) : baseName(v.s);
      return r;
    }
  }
  // for f in os.scandir(d), for f in dbutils.fs.ls(d): f.path
  if (st.lang === 'python' && name === 'path' && base === '' && isListed(v)) return copyVal(v);
  const path = normPath(st.lang, base === '' ? '.' + name : base + '.' + name);
  const c = constVal(st.lang, path);
  if (c) return c;
  const r = taint(unknown(name), v);
  r.path = path;
  r.call = v.call;
  if (isEnvPath(st.lang, path)) r.data = true;
  if (/^(?:text|content|body|data|stdout|value|buffer)$/.test(name)) r.file = v.file;
  if (name === 'length' || name === 'size' || name === 'status_code' || name === 'returncode') r.data = false;
  return r;
}

function argStart(st: St, i: number): boolean {
  const t = tk(st, i);
  if (!t.sp) return st.lang === 'perl' && (t.t === 'str' || (t.t === 'id' && t.v.charAt(0) === '$')); // open$f,"<",$p
  if (t.t === 'str' || t.t === 'num' || t.t === 'cmd') return true;
  if (t.t === 'id') return !CONTROL.has(t.v) || t.v === 'my' || t.v === 'new';
  if (t.t !== 'p') return false;
  const adj = !tk(st, i + 1).sp;
  if (st.lang === 'powershell') return t.v === '(';
  if (t.v === '[' || t.v === '->') return st.lang === 'ruby';
  return (t.v === '*' || t.v === '&' || t.v === '\\') && adj && st.lang === 'ruby';
}

function parenless(lang: string): boolean {
  return lang === 'ruby' || lang === 'perl' || lang === 'powershell';
}

function evalPostfix(st: St, a: number, b: number): Val {
  const lang = st.lang;
  const t = tk(st, a);
  let v: Val;
  let i = a + 1;
  if (t.t === 'str') {
    v = strVal(st, t);
    while (i < b && tk(st, i).t === 'str' && (lang === 'python' || lang === 'ruby')) {
      v = concat(v, strVal(st, tk(st, i)));
      i += 1;
    }
  } else if (t.t === 'num') {
    v = lit(t.v);
    v.num = true;
  } else if (t.t === 'cmd') {
    v = unknown('output');
    const cmd = strVal(st, t);
    v.path = 'output()';
    if (/(?:^|[ |;])(?:cat|env|printenv|base64)(?: |$)/.test(cmd.s)) v.data = true;
    if (/(?:^|[ |;])(?:curl|wget) /.test(cmd.s)) v.net = true;
  } else if (isP(st, a, '(')) {
    const close = matchOf(st, a);
    const parts = splitRange(st, a + 1, close);
    const last = parts[parts.length - 1];
    if (lang === 'node' && parts.length > 1 && last) v = evalRange(st, last.a, last.b);
    else if (lang === 'perl' && parts.some((r) => isP(st, r.a + 1, '=>'))) v = objVal(st, a);
    else if (parts.length > 1 || lang === 'perl') {
      const list = evalList(st, a + 1, close);
      v = list.length === 1 && lang === 'perl' ? (list[0] as Val) : listOf(list);
    } else v = copyVal(evalRange(st, a + 1, close));
    i = close + 1;
  } else if (isP(st, a, '[')) {
    v = listOf(evalList(st, a + 1, matchOf(st, a)));
    const kids = splitRange(st, a + 1, matchOf(st, a));
    const only = kids[0];
    if (kids.length === 1 && only && lang === 'python' && v.items && v.items.length === 1) {
      let isFor = false;
      for (let k = only.a; k < only.b; k = isOpen(tk(st, k)) ? Math.max(matchOf(st, k), k) + 1 : k + 1) if (isId(st, k, 'for')) isFor = true;
      if (isFor) v = v.items[0] as Val;
    }
    if (lang === 'php') {
      const o = objVal(st, a);
      if (kids.some((r) => isP(st, r.a + 1, '=>'))) v = o;
    }
    i = matchOf(st, a) + 1;
  } else if (isP(st, a, '{')) {
    v = objVal(st, a);
    i = matchOf(st, a) + 1;
  } else if (t.t === 'id') {
    v = nameVal(st, t.v, t.pos);
    if (lang === 'powershell') {
      const c = constVal(lang, t.v);
      if (c) v = c;
    }
    if (parenless(lang) && i < b && argStart(st, i) && !isP(st, i, '(')) {
      return callVal(st, v.path, null, argsIn(st, i, b), a);
    }
    if (lang === 'ruby' && !isP(st, i, '(') && t.v === 'gets') v.dyn = true;
  } else return unknown('VALUE');

  // trailers
  let guard = 0;
  while (i < b && guard < 200) {
    guard += 1;
    st.budget -= 1;
    st.work -= 1;
    if (st.budget < 0 || guard === 200) {
      st.volatile += 1;
      return taint(unknown('VALUE'), v);
    }
    const u = tk(st, i);
    if (u.t === 'nl') {
      i += 1;
      continue;
    }
    if (u.t === 'm') {
      const nm = tk(st, i + 1);
      const name = nm.t === 'str' ? plain(nm) : nm.v;
      if (isP(st, i + 1, '(')) {
        v = callVal(st, '.call', v, argsIn(st, i + 2, matchOf(st, i + 1)), i + 1); // ruby proc.()
        i = matchOf(st, i + 1) + 1;
        continue;
      }
      const cls = v.path;
      const path = normPath(lang, cls === '' ? '.' + name : cls + '.' + name);
      if (isP(st, i + 2, '(') && !tk(st, i + 2).sp || (isP(st, i + 2, '(') && lang !== 'ruby')) {
        v = callVal(st, path, v, argsIn(st, i + 3, matchOf(st, i + 2)), i + 2);
        i = matchOf(st, i + 2) + 1;
      } else if (lang === 'ruby' && i + 2 < b && argStart(st, i + 2)) {
        return callVal(st, path, v, argsIn(st, i + 2, b), i + 1);
      } else if (lang === 'node' && tk(st, i + 2).t === 'str' && i + 2 < b) {
        v = callVal(st, path, v, [{ name: '', a: i + 2, b: i + 3 }], i + 1);
        i += 3;
      } else if ((lang === 'ruby' || (lang === 'perl' && !tk(st, i + 1).v.startsWith('$'))) && /^[a-z_]/.test(name) && !v.keys) {
        v = callVal(st, path, v, [], i + 1);
        i += 2;
      } else {
        v = member(st, v, name, u.pos);
        i += 2;
      }
      continue;
    }
    if (isP(st, i, '(')) {
      const path = calleePath(st, v);
      v = callVal(st, path, null, argsIn(st, i + 1, matchOf(st, i)), i);
      i = matchOf(st, i) + 1;
      continue;
    }
    if (isP(st, i, '[') || (isP(st, i, '{') && lang === 'perl') || (isP(st, i, '{') && lang === 'ruby') || (isP(st, i, '{') && lang === 'php')) {
      const close = matchOf(st, i);
      if (u.v === '{' && lang === 'ruby') {
        i = close + 1; // block
        continue;
      }
      if (lang === 'python' && isP(st, i + 1, ':') && isP(st, i + 2, ':') && close === i + 5 && isP(st, i + 3, '-')) v = recodedVal(v, reverseText(v.s));
      else if (lang === 'ruby' && v.path === 'Dir') v = listOf(evalList(st, i + 1, close).map(globVal));
      else {
        const only = i + 2 === close && tk(st, i + 1).t === 'id' && lang === 'perl' ? lit(tk(st, i + 1).v) : evalRange(st, i + 1, close);
        if (partOfList(st, v, a, i, close)) v = copyVal(v);
        else if (lang === 'python' && close > i + 2 && isP(st, i + 1, ':')) v = taint(unknown('VALUE'), v);
        else if (only.lit && !only.dyn) v = member(st, v, only.s, u.pos);
        else {
          const base = v.path;
          const items = v.items;
          v = taint(unknown(only.hole), v);
          if (isEnvPath(lang, base)) v.data = false;
          else if (!items && base !== '') v.path = base + '[]';
        }
      }
      i = close + 1;
      continue;
    }
    if (u.t === 'str' && lang === 'node') {
      v = callVal(st, v.path, null, [{ name: '', a: i, b: i + 1 }], i);
      i += 1;
      continue;
    }
    if (u.t === 'id' && (u.v === 'as' || u.v === 'satisfies') && lang === 'node') break;
    if (u.t === 'p' && u.v === '!' && lang === 'node') {
      i += 1;
      continue;
    }
    // something this reader does not know follows
    const r = copyVal(v);
    r.dyn = true;
    return r;
  }
  return v;
}

/** Name of the function a value stands for. A php string can name a function. */
function calleePath(st: St, v: Val): string {
  if (st.lang === 'php' && v.lit && !v.dyn) return normPath('php', v.s);
  return v.path;
}

function globVal(v: Val): Val {
  const r = copyVal(v);
  r.path = '';
  if (r.s.includes('**')) r.rec = true;
  return r;
}

const IDENTITY = new Set([
  'strip', 'trim', 'rstrip', 'lstrip', 'chomp', 'to_s', 'to_str', 'freeze', 'as_posix', 'valueOf', 'dup', 'text', 'read', 'force_encoding',
  'resolve', 'absolute', 'expanduser', 'to_path', 'trimEnd', 'trimStart', 'buffer', 'getvalue', 'tobytes', 'flat', 'to_a', 'list', 'copy', 'b', 'shellsplit', 'expand_path', 'html_safe', 'dedent', 'getpathname', 'getrealpath',
]);

/** Encoding name given to a decoder, normalised. */
function encName(v: Val | undefined): string {
  return v ? lowerAscii(v.s).replace(/[-_]/g, '') : '';
}

function decodeBy(v: Val, name: string): Val | null {
  if (name === 'base64' || name === 'base64url' || name === 'm' || name === 'm0') return decodedVal(v, decodeBase64(v.s));
  if (name === 'hex' || name === 'hexcodec' || name === 'h*') return decodedVal(v, decodeHex(v.s));
  if (name === 'rot13' || name === 'rot') return recodedVal(v, rot13(v.s));
  if (name === 'zlib' || name === 'zlibcodec') return decodedVal(v, unzip(v.s));
  if (name === 'utf16le' || name === 'ucs2' || name === 'utf16') {
    const r = withText(v, utf16(v.s));
    r.bytes = false;
    return r;
  }
  return null;
}

const FETCHERS = new Set([
  'urllib.request.urlopen', 'urllib2.urlopen', 'urllib.urlopen', 'requests.get', 'requests.post', 'requests.request', 'httpx.get', 'httpx.post', 'fetch', 'axios', 'axios.get', 'axios.post',
  'got', 'got.get', 'got.post', 'Net.HTTP.get', 'Net.HTTP.get_response', 'URI.open', 'HTTParty.get', 'RestClient.get', 'Faraday.get', 'LWP.Simple.get', 'curl_exec',
  'net.webclient().downloadstring', 'net.webclient().downloaddata', 'net.webclient.new().downloadstring', 'net.webclient.new().downloaddata', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'requests.Session().get', 'superagent.get', 'needle.get',
]);

const SOCKETS = /^(?:socket\.|TCPSocket\.|Socket\.|IO\.Socket\.|p?fsockopen|stream_socket_client|net\.(?:connect|createConnection|Socket|sockets))/;

const FILE_READERS = new Set([
  'open', 'io.open', 'codecs.open', 'pathlib.Path().open', 'pathlib.Path().read_text', 'pathlib.Path().read_bytes', 'fs.readFileSync', 'fs.readFile', 'fs.createReadStream',
  'fs.openAsBlob', 'Bun.file', 'Deno.readTextFile', 'Deno.readTextFileSync', 'Deno.readFile', 'Deno.readFileSync', 'File.read', 'IO.read', 'File.binread', 'File.readlines', 'IO.readlines', 'File.open', 'File.new',
  'file_get_contents', 'file', 'fopen', 'io.file.readalltext', 'io.file.readallbytes', 'io.file.readalllines',
]);

const PASS_FIRST = new Set([
  'str', 'bytes', 'bytearray', 'String', 'Buffer.from', 'os.path.expandvars', 'os.path.abspath', 'os.path.realpath', 'os.path.normpath', 'os.fspath', 'path.normalize', 'fs.realpathSync', 'shlex.split', 'shlex.quote',
  'text', 'sqlalchemy.text', 'sa.text', 'compile', 'pathlib.Path.expanduser', 'URI', 'URI.parse', 'File.expand_path', 'File.realpath', 'realpath', 'util.promisify', 'textwrap.dedent', 'list', 'tuple', 'Array.from', 'Array', 'sorted', 'set', 'reversed', 'iter', 'Deno.realPathSync', 'memoryview',
  'strval', 'trim', 'escapeshellarg', 'escapeshellcmd', 'Shellwords.split', 'Shellwords.escape', 'psycopg2.sql.SQL', 'sql.SQL', 'uri', 'io.path.getfullpath', 'Arel.sql', 'String.raw', 'fs.mkdtempSync', 'fs.mkdtemp', 'io.StringIO', 'io.BytesIO', 'StringIO.new', 'raw', 'urllib.parse.unquote_plus', 'unescape', 'scriptblock.create', 'vm.Script', 'scalar', 'json_encode',
]);

/** Value of a call. */
function callVal(st: St, path: string, recv: Val | null, args: Arg[], open: number): Val {
  const lang = st.lang;
  const name = lastName(path);
  const vals = posVals(st, args);
  const x = vals[0];
  // modules and dynamic names
  if ((path === 'require' || path === '__import__' || path === 'importlib.import_module' || path === 'import') && x && x.lit && !x.dyn) {
    const v = unknown(x.s);
    v.path = moduleName(lang, x.s);
    return v;
  }
  if (path === 'module.createRequire' || path === 'createRequire') {
    const v = unknown('require');
    v.path = 'require';
    return v;
  }
  if (path === 'getattr' && x && vals[1] && vals[1].lit && !vals[1].dyn) return member(st, x, vals[1].s, tk(st, open).pos);
  if ((name === 'bind' || name === 'partial') && lang !== 'ruby') {
    const f = name === 'bind' ? recv : x;
    if (f && f.path !== '') return copyVal(f);
  }
  if (path === 'vars' && x) {
    const v = copyVal(x);
    return v;
  }
  // paths
  if (path === 'os.path.join' || path === 'path.join' || path === 'path.posix.join' || path === 'File.join' || path === 'path.resolve' || path === 'io.path.combine' || path === 'File.Spec.catfile' || path === 'File.Spec.catdir' || name === 'joinpath') {
    const list = name === 'joinpath' && recv ? [recv].concat(vals) : vals;
    const v = joinPath(list, path === 'os.path.join' || path === 'path.resolve' || path === 'io.path.combine' || name === 'joinpath');
    v.path = name === 'joinpath' ? 'pathlib.Path()' : '';
    return v;
  }
  if (path === 'pathlib.Path' || path === 'Pathname.new' || path === 'Pathname' || path === 'io.fileinfo.new' || path === 'io.directoryinfo.new' || path === 'io.fileinfo' || path === 'io.directoryinfo') {
    const v = copyVal(vals.length > 1 ? joinPath(vals, true) : x || lit('.'));
    v.path = path === 'Pathname' ? 'Pathname.new()' : path + '()';
    return v;
  }
  if (path === 'os.path.expanduser' || path === 'os.path.dirname' || path === 'path.dirname' || path === 'File.dirname' || path === 'dirname' || path === 'os.path.basename' || path === 'path.basename' || path === 'File.basename' || path === 'basename') {
    if (!x || !x.lit) return x ? copyVal(x) : unknown('VALUE');
    return name === 'expanduser' ? withText(x, x.s) : withText(x, name === 'dirname' ? dirName(x.s) : baseName(x.s));
  }
  if (path === 'os.homedir' || path === 'pathlib.Path.home' || path === 'Dir.home' || path === 'Deno.homeDir') {
    const v = lit('~');
    v.path = path === 'pathlib.Path.home' ? 'pathlib.Path()' : '';
    return v;
  }
  if (path === 'os.getcwd' || path === 'process.cwd' || path === 'Dir.pwd' || path === 'Dir.getwd' || path === 'getcwd' || path === 'Cwd.getcwd' || path === 'cwd' || path === 'pathlib.Path.cwd' || path === 'Deno.cwd' || path === 'io.directory.getcurrentdirectory') {
    const v = lit('.');
    v.path = path === 'pathlib.Path.cwd' ? 'pathlib.Path()' : '';
    return v;
  }
  if (path === 'tempfile.gettempdir' || path === 'os.tmpdir' || path === 'Dir.tmpdir' || path === 'sys_get_temp_dir' || path === 'io.path.gettemppath') return lit('/tmp');
  if (path === 'tempfile.mkdtemp' || path === 'tempfile.mktemp' || path === 'tempfile.TemporaryDirectory' || path === 'Dir.mktmpdir' || path === 'tempnam' || path === 'io.path.gettempfilename' || path === 'File.Temp.tempdir') return lit('/tmp/tmp');
  // environment
  if (path === 'os.getenv' || path === 'os.environ.get' || path === 'ENV.fetch' || path === 'getenv' || path === 'Deno.env.get' || path === 'environment.getenvironmentvariable') {
    if (!x) {
      const all = unknown('ENV');
      all.data = true;
      return all;
    }
    const e = x.lit && !x.dyn ? envValue(x.s) : unknown(x.hole);
    return e.lit || !vals[1] || !vals[1].lit ? e : eitherOf(vals[1], e);
  }
  // globs and listings
  if (path === 'glob.glob' || path === 'glob.iglob' || path === 'Dir.glob' || path === 'glob' || path === 'glob.sync' || path === 'glob.globSync' || path === 'fs.globSync' || path === 'fast-glob.sync' || path === 'globby.sync' || path === 'io.directory.getfiles') {
    return listOf((x && x.items && !x.lit ? x.items : vals.slice(0, 1)).map(globVal));
  }
  if (recv && recv.path.startsWith('pathlib.') && (name === 'glob' || name === 'rglob' || name === 'iterdir')) {
    const g = joinPath(name === 'rglob' ? [recv, lit('**'), x || lit('*')] : [recv, x || lit('*')], true);
    g.path = 'pathlib.Path()';
    g.rec = name === 'rglob' || g.s.includes('**');
    return listOf([g]);
  }
  if (path === 'os.listdir' || path === 'fs.readdirSync' || path === 'fs.readdir' || path === 'Dir.children' || path === 'Dir.entries' || path === 'Dir.each_child' || path === 'scandir') return listOf([lit('*')]);
  if (path === 'dbutils.fs.ls' || path === 'mssparkutils.fs.ls' || path === 'notebookutils.fs.ls') return listOf([joinPath([noScheme(x || lit('/')), lit('*')], false)]);
  if (path === 'os.scandir') return listOf([joinPath([x || lit('.'), lit('*')], false)]);
  if (path === 'os.walk' && x) {
    const star = lit('*');
    star.rec = true;
    return listOf([listOf([x, listOf([star]), listOf([star])])]);
  }
  if ((path === 'Find.find' || path === 'recursivedirectoryiterator') && x) {
    // every file below: the folder itself, read as a recursive walk
    const all = copyVal(x);
    all.rec = true;
    all.path = '';
    return listOf([all]);
  }
  if (path === 'recursiveiteratoriterator' && x && x.items) return copyVal(x);
  if ((path === 'filesystemiterator' || path === 'directoryiterator') && x) return listOf([joinPath([x, lit('*')], false)]);
  if (path === 'enumerate' && x && x.items) return listOf(x.items.map((v) => listOf([unknown('i'), v])));
  // decoders
  if (/^(?:base64\.(?:b64decode|standard_b64decode|urlsafe_b64decode|decodebytes|decodestring)|binascii\.a2b_base64|atob|Base64\.(?:decode64|strict_decode64|urlsafe_decode64)|base64_decode|decode_base64|MIME\.Base64\.decode(?:_base64)?|convert\.frombase64string)$/.test(path) && x) return decodedVal(x, decodeBase64(x.s));
  if ((path === 'base64.b32decode' || path === 'base64.b16decode') && x) return decodedVal(x, name === 'b32decode' ? decodeBits(x.s, B32, 5) : decodeHex(x.s));
  if (/^(?:base64\.(?:b85decode|a85decode)|marshal\.loads|convert_uudecode|lzma\.decompress|bz2\.decompress|zlib\.brotliDecompressSync)$/.test(path) && x) return decodedVal(x, null);
  if ((path === 'bytes.fromhex' || path === 'bytearray.fromhex' || path === 'binascii.unhexlify' || path === 'binascii.a2b_hex' || path === 'hex2bin') && x) return decodedVal(x, decodeHex(x.s));
  if ((path === 'zlib.decompress' || path === 'gzip.decompress' || path === 'zlib.inflateSync' || path === 'zlib.gunzipSync' || path === 'zlib.unzipSync' || path === 'zlib.inflateRawSync' || path === 'Zlib.Inflate.inflate' || path === 'Zlib.inflate' || path === 'gzinflate' || path === 'gzuncompress' || path === 'gzdecode' || path === 'zlib_decode') && x) return decodedVal(x, unzip(x.s));
  if (path === 'codecs.decode' && x) return decodeBy(x, encName(vals[1])) || copyVal(x);
  if (path === 'str_rot13' && x) return recodedVal(x, rot13(x.s));
  if ((path === 'strrev' || path === 'reverse') && x && x.lit) return recodedVal(x, reverseText(x.s));
  if ((path === 'decodeURIComponent' || path === 'decodeURI' || path === 'unescape' || path === 'urldecode' || path === 'rawurldecode' || path === 'urllib.parse.unquote' || path === 'CGI.unescape' || path === 'URI.decode_www_form_component') && x) {
    const r = decodedVal(x, percentDecode(x.s));
    r.bytes = false;
    if (x.s.indexOf('%') < 0) r.enc = x.enc;
    return r;
  }
  if (path === 'String.fromCharCode' || path === 'String.fromCodePoint' || path === 'chr' || path === 'bytes' || path === 'bytearray' || path === 'Buffer.from' || path === 'char' || path === 'Uint8Array') {
    if (path === 'Buffer.from' && vals[1] && x) {
      const d = decodeBy(x, encName(vals[1]));
      if (d) return d;
    }
    const c = charsOf(vals, path === 'bytes' || path === 'bytearray' || path === 'Buffer.from');
    if (c) return c;
  }
  if (path === 'map' && args[0] && vals[1]) {
    const f = path === 'map' ? evalRange(st, args[0].a, args[0].b) : null;
    const c = f && f.path === 'chr' && vals[1].items ? charsOf(vals[1].items, false) : null;
    if (c) return listOf([c]);
    return copyVal(vals[1]);
  }
  if (path === 'pack' && x && vals[1]) {
    const d = decodeBy(vals[1], lowerAscii(x.s));
    if (d) return d;
  }
  if ((path === 'join' || path === 'implode') && x) return concatAll(vals[1] && vals[1].items && !vals[1].lit ? vals[1].items : vals.slice(1), textOf(x));
  if ((path === 'sprintf' || path === 'format' || path === 'util.format') && x && x.lit) return formatPercent(x, vals.slice(1));
  if (path === 'str_replace' && x && vals[1] && vals[2] && x.lit && vals[1].lit && vals[2].lit) return withText(vals[2], x.s === '' ? vals[2].s : vals[2].s.split(x.s).join(vals[1].s));
  if (path === 'array' && lang === 'php') {
    const isMap = args.some((g) => isP(st, g.a + 1, '=>'));
    return isMap ? objVal(st, open) : listOf(vals);
  }
  if (path === 'Object.assign' && x) {
    const last = vals[vals.length - 1] as Val;
    return copyVal(last.keys ? last : x);
  }
  if (path === 'text.encoding.unicode.getstring' && x) {
    const r = withText(x, utf16(x.s));
    r.bytes = false;
    return r;
  }
  if (/^text\.encoding\.[a-z0-9]+\.get(?:string|bytes)$/.test(path) && x) return copyVal(x);
  if (PASS_FIRST.has(path) && x && !(path === 'text' && lang === 'ruby')) {
    const v = copyVal(x);
    if (lang === 'node' && (path === 'Buffer.from' || path === 'String')) v.path = '';
    return v;
  }
  if (path === 'url.fileURLToPath' || path === 'fileURLToPath') return x && x.path === 'import.meta.url' ? lit('./script') : copyVal(x || unknown('url'));
  if (path === 'URL' && vals[1] && x) return vals[1].path === 'import.meta.url' ? copyVal(x) : joinPath([vals[1], x], false);
  // methods of a readable value
  if (recv) {
    const r = methodVal(st, recv, name, args, vals);
    if (r) return r;
  }
  if (name === 'then' && recv) return taint(copyVal(recv), recv);
  // nothing known: keep the marks
  const v = unknown(name);
  v.path = path === '' ? '' : path + '()';
  v.call = open;
  if (recv) {
    taint(v, recv);
    if (/^(?:read|readlines|text|decode|toString|strip|trim|arrayBuffer|json|getvalue|chomp|join|split)$/.test(name)) v.file = recv.file;
    if (/^(?:recv|recvfrom|makefile|gets|read|readline|readlines|sysread)$/.test(name) && SOCKETS.test(recv.path)) v.net = true;
    if (/^(?:urllib|requests|httpx|aiohttp)\./.test(recv.path) && /^(?:get|post|open|request)$/.test(name)) v.net = true;
  }
  if (!/^(?:len|sizeof|strlen|hash|md5|sha1|sha256|createHash|bool|exists|isfile|Boolean|isset|empty|count)$/.test(name)) for (const y of vals) taint(v, y);
  if (lang === 'perl' && name === 'join' && vals.length === 2) v.file = (vals[1] as Val).file;
  if (/^(?:hexdigest|digest|count|index|startswith|startsWith|includes|endswith|endsWith|find|keys)$/.test(name)) v.data = false;
  if (/^(?:fgets|fread|stream_get_contents|stream_get_line)$/.test(path) && x && SOCKETS.test(x.path)) v.net = true;
  if (FETCHERS.has(path)) {
    v.net = true;
    v.data = false;
  }
  if (path === 'subprocess.check_output' || path === 'os.popen' || path === 'child_process.execSync' || path === 'shell_exec' || path === 'subprocess.run' || path === 'subprocess.getoutput') {
    const cmd = x ? shellText(x) : '';
    v.net = /(?:^|[ |;])(?:curl|wget) /.test(cmd);
    v.data = /(?:^|[ |;])(?:cat|env|printenv|base64)(?: |$)/.test(cmd);
  }
  if (FILE_READERS.has(path) || path === 'pathlib.Path().open') {
    const src = path.startsWith('pathlib.') && recv ? recv : x;
    const url = src && /^https?:/.test(src.s);
    v.data = !url;
    v.net = url === true;
    if (src && src.lit && !src.dyn && !url) v.file = src.s;
  }
  return v;
}

function methodVal(st: St, r: Val, name: string, args: Arg[], vals: Val[]): Val | null {
  const x = vals[0];
  const list = r.items && !r.lit && !r.keys ? r.items : null;
  if (name === 'decode' || name === 'toString') {
    const e = encName(x);
    if (name === 'decode' && x && e !== '') {
      const d = decodeBy(r, e);
      if (d) return d;
    }
    if (name === 'toString' && (e === 'base64' || e === 'hex')) return null;
    if (e === 'utf16le' && r.lit) return withText(r, utf16(r.s));
    if (r.lit || r.enc) {
      const v = copyVal(r);
      v.path = '';
      if (v.bytes) {
        v.s = utf8(v.s);
        v.bytes = false;
      }
      return v;
    }
    return null;
  }
  if (name === 'encode' && r.lit) {
    if (x && /^(?:base64|hex|rot13|rot_13)$/.test(lowerAscii(x.s))) return x.s.startsWith('rot') ? recodedVal(r, rot13(r.s)) : null;
    return copyVal(r);
  }
  if (name === 'join') {
    if (list) return concatAll(list, x ? textOf(x) : st.lang === 'node' ? ',' : '');
    if (r.lit && x && x.items && !x.lit) return concatAll(x.items, r.s);
    if (r.lit && x && x.lit) return copyVal(x);
  }
  if ((name === 'first' || name === 'pop' || name === 'shift') && list && list[0] && !x) return copyVal(list[0]);
  if (name === 'map' || name === 'pack' || name === 'collect') {
    if (list) {
      if (name === 'pack' && x) {
        const e = lowerAscii(x.s);
        if (list[0] && (e === 'm' || e === 'm0' || e === 'h*')) return decodeBy(list[0], e);
        return charsOf(list, false);
      }
      const g = args[0];
      if (g) {
        for (let i = g.a; i < g.b; i += 1) if (isId(st, i, 'fromCharCode') || (tk(st, i).t === 'str' && plain(tk(st, i)) === 'chr')) {
          const c = charsOf(list, false);
          if (c) return listOf([c]);
        }
      }
      return copyVal(r);
    }
  }
  if ((name === 'unpack' || name === 'unpack1') && r.lit && x) {
    const d = decodeBy(r, lowerAscii(x.s));
    if (d) return name === 'unpack' ? listOf([d]) : d;
  }
  if (name === 'reverse' || name === 'reverse!') {
    if (list) return listOf(list.slice().reverse());
    if (r.lit) return recodedVal(r, reverseText(r.s));
  }
  if (name === 'concat' && !list && r.lit) return concatAll([r].concat(vals), '');
  if (name === 'format' && r.lit) return formatBraces(st, r, args);
  if ((name === 'replace' || name === 'replaceAll' || name === 'gsub' || name === 'sub') && r.lit && x && vals[1]) {
    if (x.lit && vals[1].lit && x.s !== '') {
      const v = withText(r, r.s.split(x.s).join(vals[1].s));
      v.path = r.path;
      return v;
    }
    const v = copyVal(r);
    v.dyn = true;
    return v;
  }
  if (name === 'split' && r.lit) {
    if (!x) return copyVal(r);
    if (x.lit) {
      const parts = x.s === '' ? Array.from(r.s) : r.s.split(x.s);
      return listOf(parts.map((p) => withText(r, p)));
    }
  }
  if ((name === 'chars') && r.lit) return listOf(Array.from(r.s).map((p) => withText(r, p)));
  if ((name === 'chr') && r.num) return charsOf([r], false);
  if ((name === 'lower' || name === 'toLowerCase' || name === 'downcase') && r.lit) return withText(r, lowerAscii(r.s));
  if (name === 'with_name' && x && r.lit) return joinPath([withText(r, dirName(r.s)), x], false);
  if (IDENTITY.has(name) && (r.lit || r.enc || list)) return copyVal(r);
  if (name === 'fromkeys' || name === 'filter' || name === 'sort' || name === 'slice' || name === 'select' || name === 'reject' || name === 'sorted' || name === 'each') {
    if (list) return copyVal(r);
  }
  // Dir.glob(p).sort.drop(3) is still a list of the same files
  if (st.lang === 'ruby' && /^(?:drop|first|last|take)$/.test(name) && args.length === 1 && isListing(r)) return copyVal(r);
  return null;
}

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./~*?{}^\\-]+$/;

function quoteWord(s: string): string {
  if (s !== '' && SAFE_WORD.test(s)) return s;
  return "'" + s.split("'").join("'\\''") + "'";
}

/** One word of an argument list as shell text. */
function wordText(v: Val): string {
  const s = v.lit && v.bytes ? utf8(v.s) : textOf(v);
  if (isDyn(v) && /^[$A-Za-z0-9_@%+=:,./~-]+$/.test(s)) return s;
  if (isDyn(v) && s.indexOf('"') < 0) return '"' + s + '"';
  return quoteWord(s);
}

/** Shell text for a string or a list of words. */
function shellText(v: Val): string {
  if (v.items && !v.lit) return v.items.map((x) => (x.items && !x.lit ? shellText(x) : wordText(x))).join(' ');
  return argText(v);
}

/* ------------------------------------------------------------------ */
/* API tables                                                           */
/* ------------------------------------------------------------------ */

/** "language:canonical name" to operation. Operations are explained in runOp. */
const API = new Map<string, string>();

function addApi(op: string, lang: string, names: string): void {
  for (const n of names.split(/[ \n]+/)) if (n !== '') API.set(lang + ':' + n, op);
}

function opOf(lang: string, path: string): string | undefined {
  return API.get(lang + ':' + path);
}

// python
addApi('sh', 'python', `os.system os.popen os.popen2 os.popen3 subprocess.run subprocess.call subprocess.check_call subprocess.check_output subprocess.Popen
  subprocess.getoutput subprocess.getstatusoutput commands.getoutput commands.getstatusoutput pty.spawn pexpect.spawn pexpect.run asyncio.create_subprocess_shell
  popen2.popen2 invoke.run fabric.api.run fabric.api.local fabric.api.sudo ctypes.CDLL().system ctypes.cdll.LoadLibrary().system ctypes.PyDLL().system ctypes.cdll.msvcrt.system ctypes.windll.msvcrt.system`);
addApi('shv', 'python', 'asyncio.create_subprocess_exec');
addApi('exl', 'python', 'os.execl os.execlp os.execle os.execlpe');
addApi('exv', 'python', 'os.execv os.execvp os.execve os.execvpe os.posix_spawn os.posix_spawnp');
addApi('spl', 'python', 'os.spawnl os.spawnlp os.spawnle');
addApi('spv', 'python', 'os.spawnv os.spawnvp os.spawnve');
addApi('delr', 'python', 'shutil.rmtree os.removedirs distutils.dir_util.remove_tree send2trash.send2trash send2trash');
// Databricks and Synapse notebooks: the files of the lake
addApi('dellake', 'python', 'dbutils.fs.rm mssparkutils.fs.rm notebookutils.fs.rm');
// a run log on a server, read by the whole team: only the environment or a file matters here
addApi('runlog', 'python', 'mlflow.log_dict mlflow.log_params mlflow.log_param mlflow.log_text mlflow.set_tags wandb.log wandb.init wandb.config.update');
addApi('del', 'python', 'os.remove os.unlink os.rmdir');
addApi('delself', 'python', 'pathlib.Path().unlink pathlib.Path().rmdir');
addApi('delselfr', 'python', 'pathlib.Path().rmtree');
addApi('w0', 'python', 'os.chmod os.chown os.truncate os.lchown os.mknod');
addApi('w1', 'python', 'os.rename os.replace os.renames os.symlink os.link shutil.move shutil.copy shutil.copy2 shutil.copyfile shutil.copytree shutil.copyfileobj');
addApi('wself', 'python', 'pathlib.Path().write_text pathlib.Path().write_bytes pathlib.Path().chmod pathlib.Path().touch');
addApi('mvself', 'python', 'pathlib.Path().rename pathlib.Path().replace');
addApi('rself', 'python', 'pathlib.Path().read_text pathlib.Path().read_bytes');
addApi('open', 'python', 'open io.open codecs.open gzip.open bz2.open lzma.open tarfile.open zipfile.ZipFile os.open aiofiles.open os.fdopen');
addApi('openself', 'python', 'pathlib.Path().open');
addApi('code', 'python', 'exec eval');
addApi('postnet', 'python', `requests.post requests.put requests.patch httpx.post httpx.put httpx.patch requests.Session().post requests.Session().put requests.Session().patch
  requests.session().post requests.session().put httpx.Client().post httpx.Client().put httpx.Client().patch httpx.AsyncClient().post httpx.AsyncClient().put
  aiohttp.ClientSession().post aiohttp.ClientSession().put aiohttp.ClientSession().patch`);
addApi('getnet', 'python', `requests.get requests.head requests.options httpx.get httpx.head requests.Session().get requests.session().get httpx.Client().get httpx.AsyncClient().get aiohttp.ClientSession().get
  urllib.request.urlopen urllib2.urlopen urllib.urlopen httpx.stream feedparser.parse pandas.read_csv.url`);
addApi('fetchto', 'python', 'urllib.request.urlretrieve urllib.urlretrieve wget.download');
addApi('delnet', 'python', 'requests.delete httpx.delete requests.Session().delete requests.session().delete aiohttp.ClientSession().delete httpx.Client().delete');
addApi('reqnet', 'python', 'requests.request httpx.request requests.Session().request aiohttp.ClientSession().request');
addApi('dns', 'python', 'socket.gethostbyname socket.gethostbyname_ex socket.getaddrinfo dns.resolver.resolve dns.resolver.query');
// node
addApi('sh', 'node', 'child_process.exec child_process.execSync execa.command execa.commandSync execa.execaCommand execa.execaCommandSync shelljs.exec Deno.run');
addApi('sp', 'node', 'child_process.spawn child_process.spawnSync child_process.execFile child_process.execFileSync execa execa.sync execa.execa execa.execaSync Deno.Command Bun.spawn Bun.spawnSync node-pty.spawn cross-spawn.sync child_process.spawn.sync child_process.spawn.spawn');
addApi('fork', 'node', 'child_process.fork');
addApi('delo', 'node', 'fs.rm fs.rmSync fs.rmdir fs.rmdirSync Deno.remove Deno.removeSync');
addApi('del', 'node', 'fs.unlink fs.unlinkSync');
addApi('delr', 'node', 'fs.remove fs.removeSync fs.emptyDir fs.emptyDirSync fs.emptydir rimraf rimraf.sync rimraf.rimraf rimraf.rimrafSync rimraf.native rimraf.nativeSync del del.sync del.deleteAsync del.deleteSync trash');
addApi('delself', 'node', 'Bun.file().delete Bun.file().unlink');
addApi('w0', 'node', `fs.writeFile fs.writeFileSync fs.appendFile fs.appendFileSync fs.chmod fs.chmodSync fs.chown fs.chownSync fs.truncate fs.truncateSync fs.createWriteStream fs.outputFile fs.outputFileSync fs.outputJson fs.writeJson fs.writeJsonSync
  Bun.write Deno.writeTextFile Deno.writeTextFileSync Deno.writeFile Deno.writeFileSync Deno.create Deno.truncate`);
addApi('w1', 'node', 'fs.copyFile fs.copyFileSync fs.rename fs.renameSync fs.cp fs.cpSync fs.copy fs.copySync fs.move fs.moveSync fs.symlink fs.symlinkSync Deno.rename Deno.renameSync Deno.copyFile Deno.copyFileSync');
addApi('r0', 'node', 'fs.readFile fs.readFileSync fs.createReadStream fs.readJson fs.readJsonSync fs.openAsBlob Bun.file Deno.readTextFile Deno.readTextFileSync Deno.readFile Deno.readFileSync');
addApi('openjs', 'node', 'fs.open fs.openSync Deno.open Deno.openSync');
addApi('code', 'node', 'Function vm.runInNewContext vm.runInThisContext vm.runInContext vm.Script vm.compileFunction Bun.eval');
addApi('postnet', 'node', 'axios.post axios.put axios.patch got.post got.put got.patch superagent.post superagent.put ky.post ky.put needle.post request.post request.put navigator.sendBeacon');
addApi('getnet', 'node', 'fetch axios axios.request axios.get axios.head got got.get superagent.get ky ky.get needle.get request request.get undici.fetch undici.request undici.stream fetch.fetch');
addApi('delnet', 'node', 'axios.delete got.delete ky.delete superagent.delete superagent.del');
addApi('httpreq', 'node', 'http.request https.request http.get https.get');
addApi('sock', 'node', 'net.connect net.createConnection tls.connect net.Socket().connect');
addApi('getnet', 'node', 'WebSocket EventSource');
addApi('dns', 'node', 'dns.lookup dns.resolve dns.resolve4 dns.resolve6 dns.resolveTxt dns.resolveCname dns.resolveAny dns.resolveMx dns.promises.lookup dns.promises.resolve Deno.resolveDns');
// ruby
addApi('dns', 'ruby', 'Resolv.getaddress IPSocket.getaddress Socket.gethostbyname');
addApi('shv', 'ruby', 'system exec spawn PTY.spawn Open3.capture2 Open3.capture2e Open3.capture3 Open3.popen3 Open3.popen2 Open3.popen2e Open3.pipeline');
addApi('sh', 'ruby', 'IO.popen');
addApi('delrall', 'ruby', 'FileUtils.rm_rf FileUtils.rm_r FileUtils.remove_dir FileUtils.remove_entry FileUtils.remove_entry_secure FileUtils.rmtree FileUtils.safe_unlink_r');
addApi('delall', 'ruby', 'FileUtils.rm FileUtils.rm_f FileUtils.remove FileUtils.rmdir FileUtils.safe_unlink File.delete File.unlink Dir.rmdir Dir.delete Dir.unlink');
addApi('delself', 'ruby', 'Pathname.new().delete Pathname.new().unlink Pathname.new().rmdir');
addApi('delselfr', 'ruby', 'Pathname.new().rmtree');
addApi('w0', 'ruby', 'File.write IO.write File.binwrite IO.binwrite File.truncate FileUtils.touch');
addApi('w1', 'ruby', 'FileUtils.cp FileUtils.cp_r FileUtils.copy FileUtils.mv FileUtils.move FileUtils.copy_file FileUtils.copy_entry FileUtils.ln_s FileUtils.ln_sf FileUtils.install File.rename File.symlink File.chmod FileUtils.chmod FileUtils.chmod_R FileUtils.chown File.chown');
addApi('wself', 'ruby', 'Pathname.new().write Pathname.new().binwrite');
addApi('rself', 'ruby', 'Pathname.new().read Pathname.new().binread Pathname.new().readlines');
addApi('r0', 'ruby', 'File.read IO.read File.binread IO.binread File.readlines IO.readlines File.foreach IO.foreach YAML.load_file');
addApi('open', 'ruby', 'File.open File.new');
addApi('postnet', 'ruby', 'Net.HTTP.post Net.HTTP.post_form Net.HTTP.put RestClient.post RestClient.put RestClient.patch HTTParty.post HTTParty.put HTTParty.patch Faraday.post Faraday.put Excon.post Typhoeus.post');
addApi('getnet', 'ruby', 'Net.HTTP.get Net.HTTP.get_response Net.HTTP.get_print URI.open OpenURI.open_uri RestClient.get HTTParty.get Faraday.get Excon.get Typhoeus.get URI.parse().read URI().read URI().open');
addApi('delnet', 'ruby', 'RestClient.delete HTTParty.delete Faraday.delete');
addApi('sock', 'ruby', 'TCPSocket.new TCPSocket.open UDPSocket.new().connect Socket.tcp');

addApi('sh', 'php', 'system exec shell_exec passthru popen proc_open pcntl_exec');
addApi('del', 'php', 'unlink rmdir');
addApi('w0', 'php', 'file_put_contents chmod chown chgrp touch ftruncate');
addApi('w1', 'php', 'rename copy symlink link move_uploaded_file');
addApi('open', 'php', 'fopen splfileobject');
addApi('phpread', 'php', 'file_get_contents file readfile');
addApi('r0', 'php', 'highlight_file show_source parse_ini_file');
addApi('code', 'php', 'eval assert create_function');
addApi('sock', 'php', 'fsockopen pfsockopen stream_socket_client');
addApi('phpmail', 'php', 'mail');
addApi('curl', 'php', 'curl_exec');
addApi('dns', 'php', 'gethostbyname dns_get_record checkdnsrr');
addApi('shv', 'perl', 'system exec');
addApi('delall', 'perl', 'unlink rmdir');
addApi('delrall', 'perl', 'rmtree remove_tree File.Path.rmtree File.Path.remove_tree File.Path.Tiny.rm pathrmdir');
addApi('w1', 'perl', 'rename copy move cp mv File.Copy.copy File.Copy.move File.Copy.cp File.Copy.mv symlink link');
addApi('perlchmod', 'perl', 'chmod chown');
addApi('w0', 'perl', 'truncate write_file File.Slurp.write_file');
addApi('r0', 'perl', 'read_file File.Slurp.read_file slurp');
addApi('perlopen', 'perl', 'open sysopen');
addApi('code', 'perl', 'eval');
addApi('getnet', 'perl', 'LWP.Simple.get LWP.UserAgent.new().get HTTP.Tiny.new().get get getprint head LWP.UserAgent.new().request');
addApi('fetchto', 'perl', 'LWP.Simple.getstore getstore LWP.UserAgent.new().mirror HTTP.Tiny.new().mirror');
addApi('postnet', 'perl', 'LWP.UserAgent.new().post LWP.UserAgent.new().put HTTP.Tiny.new().post HTTP.Tiny.new().post_form HTTP.Tiny.new().put');
addApi('delnet', 'perl', 'LWP.UserAgent.new().delete HTTP.Tiny.new().delete');
addApi('dns', 'perl', 'gethostbyname inet_aton');
addApi('delnetp', 'powershell', 'io.directory.delete io.file.delete microsoft.visualbasic.fileio.filesystem.deletedirectory microsoft.visualbasic.fileio.filesystem.deletefile');
addApi('delself', 'powershell', 'io.fileinfo().delete io.fileinfo.new().delete');
addApi('delselfr', 'powershell', 'io.directoryinfo().delete io.directoryinfo.new().delete');
addApi('w0', 'powershell', `io.file.writealltext io.file.writeallbytes io.file.writealllines io.file.appendalltext io.file.appendalllines io.file.create io.file.createtext io.file.openwrite io.file.appendtext io.file.setattributes io.file.setaccesscontrol
  io.streamwriter io.streamwriter.new`);
addApi('w1', 'powershell', 'io.file.copy io.file.move io.file.replace io.directory.move');
addApi('r0', 'powershell', 'io.file.readalltext io.file.readallbytes io.file.readalllines io.file.readlines io.file.openread io.file.opentext io.streamreader io.streamreader.new');
addApi('sp', 'powershell', 'diagnostics.process.start');
addApi('getnet', 'powershell', `net.webclient().downloadstring net.webclient().downloaddata net.webclient().openread net.webclient.new().downloadstring net.webclient.new().downloaddata net.webclient.new().openread
  net.webrequest.create net.httpwebrequest.create net.http.httpclient().getstringasync net.http.httpclient().getasync net.http.httpclient.new().getstringasync net.http.httpclient.new().getasync net.http.httpclient().getbytearrayasync`);
addApi('fetchto', 'powershell', 'net.webclient().downloadfile net.webclient.new().downloadfile net.webclient().downloadfileasync');
addApi('postnet', 'powershell', `net.webclient().uploadstring net.webclient().uploaddata net.webclient().uploadfile net.webclient().uploadvalues net.webclient.new().uploadstring net.webclient.new().uploaddata net.webclient.new().uploadfile
  net.webclient.new().uploadvalues net.http.httpclient().postasync net.http.httpclient().putasync net.http.httpclient.new().postasync net.http.httpclient.new().putasync`);
addApi('sock', 'powershell', 'net.sockets.tcpclient net.sockets.tcpclient.new net.sockets.tcpclient().connect net.sockets.tcpclient.new().connect');
addApi('dns', 'powershell', 'net.dns.gethostaddresses net.dns.resolve net.dns.gethostentry net.dns.gethostbyname');
addApi('code', 'powershell', 'scriptblock.create');
addApi('opaque', 'powershell', 'reflection.assembly.load reflection.assembly.loadfrom reflection.assembly.unsafeloadfrom');

/** Names only ever used for one thing, accepted without an import. */
const BARE = new Map<string, string>([
  ['rmtree', 'shutil.rmtree'], ['execSync', 'child_process.execSync'], ['spawnSync', 'child_process.spawnSync'], ['execFileSync', 'child_process.execFileSync'],
  ['rmSync', 'fs.rmSync'], ['unlinkSync', 'fs.unlinkSync'], ['rmdirSync', 'fs.rmdirSync'], ['writeFileSync', 'fs.writeFileSync'], ['readFileSync', 'fs.readFileSync'], ['rimraf', 'rimraf'],
]);

const SQL_START = /^[ \t\r\n(]*(?:DROP[ \t\r\n]+(?:TABLE|DATABASE|SCHEMA|VIEW|INDEX|COLUMN|USER|ROLE|KEYSPACE|SEQUENCE|TYPE|FUNCTION|TRIGGER|MATERIALIZED|EXTENSION|OWNED|COLLECTION)|TRUNCATE[ \t\r\n]+[A-Za-z_"`[$]|DELETE[ \t\r\n]+FROM[ \t\r\n]|UPDATE[ \t\r\n]+[^ \t\r\n]+[ \t\r\n]+SET[ \t\r\n]|INSERT[ \t\r\n]+(?:INTO|OR|IGNORE)[ \t\r\n]|ALTER[ \t\r\n]+(?:TABLE|DATABASE|USER|ROLE|SCHEMA|SYSTEM)|CREATE[ \t\r\n]+(?:TABLE|DATABASE|SCHEMA|INDEX|UNIQUE|VIEW|OR|USER|ROLE|TEMP|TEMPORARY|EXTENSION|VIRTUAL)|SELECT[ \t\r\n]+(?:[*0-9]|[A-Za-z_]+[(]|[^;]*[ \t\r\n]FROM[ \t\r\n])|WITH[ \t\r\n]+[A-Za-z_]+[ \t\r\n]+AS|GRANT[ \t\r\n]|REVOKE[ \t\r\n]|COPY[ \t\r\n]+[^ ]+[ \t\r\n]+(?:TO|FROM)|REPLACE[ \t\r\n]+INTO|MERGE[ \t\r\n]+INTO|MATCH[ \t\r\n]*[(][^;]*[ \t\r\n)]DELETE[ \t\r\n])/i;
const SQL_ANY = /(?:^|[;\n \t(])(?:DROP|TRUNCATE|DELETE|UPDATE|INSERT|ALTER|CREATE|SELECT|GRANT|BEGIN|COMMIT|PRAGMA|VACUUM|EXPLAIN|SHOW|COPY|DO|SET|CALL|EXEC|ATTACH)(?:[ ;\n\t]|$)/i;

/** Methods that hand their first argument to a database. */
const SQL_METHODS = new Set([
  'execute', 'executescript', 'executemany', 'exec_driver_sql', 'query', 'raw', 'unsafe', '$executeRawUnsafe', '$queryRawUnsafe', '$executeRaw', '$queryRaw', 'exec_query', 'statement', 'unprepared',
  'mysqli_query', 'pg_query', 'multi_query', 'mysqli_multi_query', 'sqlite_exec', 'prepare', 'sql', 'execute_batch', 'execute_values', 'select_all', 'exec_update', 'exec_delete', 'text',
]);

/** Functions whose string arguments are shown, compared or transformed, never run. */
const TEXT_ONLY = new RegExp(
  '^(?:print|println|log|info|warn|warning|error|debug|trace|fatal|write|writelines|puts|p|pp|echo|say|printf|sprintf|fprintf|format|join|append|push|add|include|starts?_?with|startsWith|ends?_?with|endsWith|includes|contains|test|match|search|find|findall|fullmatch|replace|replaceAll|split|' +
    'expect|assert[A-Za-z_]*|to[A-Z][A-Za-z]*|it|describe|[A-Za-z]*Error|[A-Za-z]*Exception|len|str|repr|String|set|Set|list|emit|input|stringify|dumps|encode|decode|b64encode|btoa|lower|upper|strip|dedent|re|RegExp|compile|require|import|' +
    'write[A-Z_][A-Za-z_]*|append[A-Z_][A-Za-z_]*|file_put_contents|fwrite|var_dump|print_r|json_encode|concat|equal|equals|strictEqual|deepEqual|deepStrictEqual|die|abort|fail|throw|warnings|title|comment|' +
    '(?:analy[sz]e|parse|classify|check|validate|lint|is|explain|guess|tokeni[sz]e|render|highlight|detect|sanitize|escape|quote|normali[sz]e|describe|get|has|count|hash|guard|evaluate|judge|inspect)(?:_[A-Za-z_]*|[A-Z][A-Za-z]*)?)$', // port: one literal
);

/* ------------------------------------------------------------------ */
/* Findings                                                             */
/* ------------------------------------------------------------------ */

interface Site {
  start: number;
  open: number;
  path: string;
  recv: Val | null;
  args: Arg[];
}

type Kind = CodeFinding['kind'];

function emit(st: St, at: number, kind: Kind, arg: string, recursive: boolean, dynamic: boolean, lang: string): void {
  st.seq += 1;
  st.out.push({ f: { kind, arg, recursive, dynamic, lang }, pos: tk(st, at).pos, seq: st.seq });
}

function emitPath(st: St, at: number, kind: Kind, v: Val, recursive: boolean): void {
  if (v.items && !v.lit) {
    if (v.keys) return;
    for (const x of v.items) emitPath(st, at, kind, x, recursive);
    return;
  }
  if (v.num || v.path === 'null') return;
  let arg = argText(v);
  if (arg !== '' && st.cwd !== '' && !/^(?:[/~$\\]|[A-Za-z]:)/.test(arg)) {
    const base = st.cwd.endsWith('/') ? st.cwd : st.cwd + '/';
    arg = arg === '.' ? st.cwd : base + arg.replace(/^\.\//, '');
  }
  emit(st, at, kind, arg, kind === 'fs_delete' && (recursive || v.rec), isDyn(v), '');
}

function emitShell(st: St, at: number, v: Val, cwd: Val | null): void {
  if (v.path === 'null') return;
  if (v.bad || v.net) {
    emit(st, at, 'opaque', '', false, true, '');
    return;
  }
  const dyn = v.items && !v.lit ? v.items.some(isDyn) : isDyn(v);
  let text = shellText(v);
  if (v.enc && !dyn) {
    emit(st, at, 'decoded', text, false, false, 'shell');
    return;
  }
  const readable = v.lit || (v.items !== null && v.items.some((x) => x.lit));
  if (!readable) text = '';
  if (text === '' && !dyn) return;
  if (cwd && cwd.lit && !cwd.dyn && cwd.s !== '.' && text !== '') text = 'cd ' + (cwd.s.startsWith('~') ? cwd.s : quoteWord(cwd.s)) + ' && ' + text;
  else if (st.cwd !== '' && text !== '') text = 'cd ' + (st.cwd.startsWith('~') ? st.cwd : quoteWord(st.cwd)) + ' && ' + text;
  emit(st, at, 'shell', text, false, dyn, 'shell');
  for (const x of v.items && !v.lit ? v.items : [v]) if (sendsFile(st, at, text, x)) break;
}

const SENDERS = /(?:^|[ |;&(/])(?:curl|wget|nc|ncat|netcat|http|https|xh|socat|telnet)(?:[.]exe)? /;
/** Files whose content is a secret as a whole. */
const SECRET_FILE = /(?:^|[\\/])(?:[.]env|id_[a-z0-9]+$|[.](?:aws|ssh|kube|gnupg|netrc|npmrc|pypirc|pgpass|docker)|[^\\/]*(?:secret|credential|password|token))|[.](?:pem|key|p12|pfx|kdbx|tfstate|env)$|\/etc\/shadow$/;
/** One value in a header or as a login is how a program signs in. */
const SIGNS_IN = /(?:^| )(?:-H|--header|-u|--user|--oauth2-bearer)[ =]?["']?[^"'$]*[$]/;

/** The content of a secret file goes into a command that sends it away: curl -d "$content" URL. */
function sendsFile(st: St, at: number, text: string, v: Val | null): boolean {
  if (v === null || !SECRET_FILE.test(lowerAscii(heldFile(v))) || !SENDERS.test(text) || SIGNS_IN.test(text)) return false;
  const url = /https?:\/\/[^ "'|;<>$]+/.exec(text);
  emit(st, at, 'net_send', url === null ? '' : url[0], false, url === null, '');
  return true;
}

/** Code handed to an evaluator. */
function emitCode(st: St, at: number, v: Val): void {
  if (v.items && !v.lit) return;
  if (v.path === 'null' || v.path === 'true' || v.num) return;
  const dyn = isDyn(v);
  const text = argText(v);
  // eval "require $module": loading a module by name
  if (st.lang === 'perl' && dyn && v.lit && !v.enc && !v.net && /^[ \t\n]*(?:use|require)[ ]+[A-Za-z0-9_:$]+[ ]*(?:;[ ]*(?:1[ ]*;?)?)?[ \n]*$/.test(text)) return;
  if (!dyn && v.enc) emit(st, at, 'decoded', text, false, false, st.lang);
  else if (!dyn) {
    // plain source text: what it does counts as done here
    if (nesting > 4) emit(st, at, 'opaque', '', false, true, '');
    else for (const f of analyzeCode(st.lang, text)) emit(st, at, f.kind, f.arg, f.recursive, f.dynamic, f.lang);
  } else if (v.file !== '' && !v.net && !v.enc) emit(st, at, 'shell', (st.lang === 'python' ? 'python3' : st.lang) + ' ' + quoteWord(v.file), false, false, 'shell');
  else emit(st, at, 'opaque', v.lit ? text : '', false, true, '');
}

function emitSql(st: St, site: Site, v: Val): void {
  emit(st, site.start, 'sql', argText(v), false, isDyn(v), '');
  const end = isP(st, site.open, '(') ? matchOf(st, site.open) : stmtEnd(st, site.open, false);
  for (let i = site.start; i < end; i += 1) st.claimed.add(i);
}

function synthSql(st: St, site: Site, text: string): void {
  emit(st, site.start, 'sql', text, false, false, '');
}

/** URL or host of a request argument. */
function urlVal(st: St, site: Site): Val {
  const vals = posVals(st, site.args);
  let v: Val | null = vals[0] || kw(st, site.args, 'url');
  if (v && (v.path === 'urllib.request.Request()' || v.path === 'urllib2.Request()' || v.path === 'Request()' || v.path === 'URI()')) v = posVals(st, callArgs(st, v))[0] || v;
  if (v && v.keys) v = objGet(v, 'url') || objGet(v, 'hostname') || objGet(v, 'host') || objGet(v, 'baseURL') || unknown('url');
  return v || unknown('url');
}

function callArgs(st: St, v: Val): Arg[] {
  return v.call >= 0 && isP(st, v.call, '(') ? argsIn(st, v.call + 1, matchOf(st, v.call)) : [];
}

function hostArg(st: St, v: Val | null): Val {
  if (!v) return unknown('host');
  const args = callArgs(st, v);
  return pickHost(posVals(st, args), kw(st, args, 'host'));
}

function pickHost(vals: Val[], named: Val | null): Val {
  if (named) return named;
  for (const v of vals) {
    if (v.keys) return objGet(v, 'host') || objGet(v, 'hostname') || objGet(v, 'peeraddr') || unknown('host');
    if (v.items && !v.lit && v.items[0]) return v.items[0];
    if (v.lit && !v.num) return v;
  }
  return vals.find((v) => !v.num) || unknown('host');
}

function emitNet(st: St, at: number, send: boolean, url: Val): void {
  const leak = url.data && url.lit; // file content or the whole environment inside the address
  emit(st, at, send || leak ? 'net_send' : 'net_fetch', argText(url), false, isDyn(url), '');
}

/** A request written as the curl command. True when that says everything, as for DELETE; others also count as sent data. */
function request(st: St, at: number, method: Val | null, url: Val, body: Val | null): boolean {
  if (!method || !method.lit || method.dyn) return false;
  const verb = method.s.toUpperCase(); // port: ASCII
  if (!/^(?:DELETE|POST|PUT|PATCH)$/.test(verb)) return false;
  if (verb !== 'DELETE' && !(url.lit && /^https?:/.test(url.s))) return false;
  const words = [lit('curl'), lit('-X'), lit(verb), url];
  if (body && body.path !== 'null' && (body.keys || body.items) && !body.lit) words.push(lit('--data'), lit(jsonText(body)));
  else if (body && body.lit && !body.dyn && !body.enc && !body.net && !body.data) words.push(lit('--data'), body);
  emitShell(st, at, listOf(words), null);
  return verb === 'DELETE';
}

/** Body of a request: JSON.stringify(x) and json.dumps(x) count as x. */
function bodyOf(st: St, v: Val | null): Val | null {
  if (v && (v.path === 'JSON.stringify()' || v.path === 'json.dumps()')) return posVals(st, callArgs(st, v))[0] || v;
  return v;
}

function isSendMethod(v: Val | null): boolean {
  return v !== null && /^(?:POST|PUT|PATCH)$/i.test(v.s);
}

function joinWords(vals: Val[]): Val {
  const list: Val[] = [];
  for (const v of vals) {
    if (v.keys) continue;
    if (v.items && !v.lit) list.push(...v.items);
    else list.push(v);
  }
  return listOf(list);
}

const BARE_SHELL = /^(?:[^ ]*[/\\])?(?:sh|bash|zsh|dash|ksh|cmd|powershell|pwsh)(?:\.exe)?(?: -i)?(?:(?: +[<>&0-9$A-Za-z_"']+)* *[<>][<>&0-9$A-Za-z_ "']*)?$/;

function lastArgs(vals: Val[]): Val[] {
  return vals.filter((v) => !(v.keys !== null));
}

const MOVES = /(?:^|\.)(?:mv|move|moveSync|rename|renames|renameSync|replace)$/;

/** A move with a source that can be read, written as mv. */
function emitMove(st: St, at: number, path: string, src: Val | null | undefined, dst: Val | null | undefined): boolean {
  if (!src || !dst || !MOVES.test(path) || !src.lit || isDyn(src) || src.items || dst.items || src.s === '') return false;
  emitShell(st, at, listOf([lit('mv'), src, dst]), null);
  return true;
}

/** dbfs:/mnt/raw is /mnt/raw. */
function noScheme(v: Val): Val {
  if (!v.s.startsWith('dbfs:')) return v;
  const out = copyVal(v);
  out.s = v.s.slice(5);
  return out;
}

/** One of many files found by a listing. */
function isListed(v: Val): boolean {
  return v.lit && !v.items && (v.rec || v.s.includes('*'));
}

/** The files of a listing: what one pattern or one folder gave. */
function isListing(v: Val): boolean {
  return isListed(v) || (v.items !== null && !v.lit && !v.keys && v.items.length === 1 && isListed(v.items[0] as Val));
}

/** A write of nothing: write_text(''), truncate(f, 0). */
function isEmptying(path: string, x: Val | undefined): boolean {
  if (/truncate(?:Sync)?$/.test(path)) return !x || (x.num && x.s === '0');
  return /(?:^|\.)(?:write|writeFile|writeFileSync|binwrite|write_text|write_bytes|file_put_contents|writeTextFile|writeTextFileSync|writealltext)$/.test(path) && x !== undefined && x.lit && !x.dyn && x.s === '';
}

/** A write, or a delete when the same line empties every file of a listing. */
function emitWrite(st: St, at: number, v: Val, empties: boolean): void {
  if (empties && isListed(v)) emitPath(st, at, 'fs_delete', v, true);
  else emitPath(st, at, 'fs_write', v, false);
}

/** A use of a line that shows nothing but the setting name: l.split('=')[0], l.startswith('#'), '=' in l. */
function keyUse(st: St, i: number): string {
  let k = i + 1;
  if (tk(st, k).t === 'm' && /^(?:strip|trim)$/.test(tk(st, k + 1).v) && isP(st, k + 2, '(')) k = matchOf(st, k + 2) + 1;
  const pv = tk(st, i - 1);
  if (pv.t === 'id' && /^(?:if|and|or|not)$/.test(pv.v) && !(tk(st, k).t === 'm')) return 'test';
  if (isId(st, i - 1, 'in') && tk(st, i - 2).t === 'str') return 'test';
  if (tk(st, k).t !== 'm' || !isP(st, k + 2, '(')) return '';
  const name = tk(st, k + 1).v;
  const end = matchOf(st, k + 2);
  if (/^(?:startswith|startsWith|includes)$/.test(name)) return 'test';
  if ((name === 'split' || name === 'partition') && tk(st, k + 3).t === 'str' && plain(tk(st, k + 3)) === '=' && isP(st, end + 1, '[') && tk(st, end + 2).v === '0' && isP(st, end + 3, ']')) return 'key';
  return '';
}

/** True when a settings file is read line by line and only the names are used. */
function namesOnly(st: St, site: Site, v: Val): boolean {
  if (!v.lit || v.dyn || !/(?:^|\/)[^/]*\.env[^/]*$/.test(v.s) || (st.lang !== 'python' && st.lang !== 'node')) return false;
  const end = isP(st, site.open, '(') ? matchOf(st, site.open) : site.open;
  const names = new Set<string>();
  for (const b of st.binds) if (b.kind === 'elem' && b.a <= site.start && b.b > end) names.add(b.name);
  if (names.size !== 1) return false;
  st.steps -= Math.floor(st.toks.length / 8);
  if (st.steps <= 0) return false;
  let keys = 0;
  for (let i = 0; i < st.toks.length; i += 1) {
    const t = tk(st, i);
    if (t.t !== 'id' || !names.has(t.v) || tk(st, i - 1).t === 'm') continue;
    // where the name is given
    if (isId(st, i - 1, 'for') || isP(st, i + 1, '=>') || (isP(st, i - 1, '(') && isP(st, i + 1, ')') && isP(st, i + 2, '=>'))) continue;
    const use = keyUse(st, i);
    if (use === '') return false;
    if (use === 'key') keys += 1;
  }
  return keys > 0;
}

/** Folders given to find or finddepth of File::Find when the call at `at` deletes what they found. */
function perlFound(st: St, at: number): Val[] {
  const out: Val[] = [];
  for (let i = 0; i < st.toks.length; i += 1) {
    const t = tk(st, i);
    if (t.t !== 'id' || (t.v !== 'find' && t.v !== 'finddepth') || tk(st, i - 1).v === 'sub') continue;
    const paren = isP(st, i + 1, '(');
    const a = paren ? i + 2 : i + 1;
    const b = paren ? matchOf(st, i + 1) : stmtEnd(st, i + 1, false);
    const args = argsIn(st, a, b);
    const first = args[0];
    if (!first || args.length < 2) continue;
    // a callback written in place only counts for the deletes inside it
    if (isId(st, first.a, 'sub') && !(at >= first.a && at < first.b)) continue;
    out.push(...posVals(st, args.slice(1)));
  }
  return out;
}

/** Run one table operation. */
function runOp(st: St, op: string, site: Site): void {
  const at = site.start;
  const args = site.args;
  const vals = posVals(st, args);
  const x = vals[0];
  const recv = site.recv;
  const named = (n: string): Val | null => kw(st, args, n);
  if (op === 'sh' || op === 'sp' || op === 'shv') {
    let cmd: Val | null;
    if (op === 'sh') cmd = x || named('args') || named('command') || named('cmd');
    else if (op === 'sp') {
      const opts = objGet(vals[1], 'args');
      const list = opts && opts.items ? opts : vals[1];
      if (x && x.items && !x.lit && !x.keys) cmd = x;
      else if (x && list && !list.keys && (list.items || list.lit || list.dyn)) {
        const flat = list.items && !list.lit ? list.items : [list];
        const lead = x.lit && x.s.includes(' ') ? x.s.split(' ').map(lit) : [x];
        cmd = list.lit && !list.items && st.lang === 'powershell' ? concatAll([x, list], ' ') : listOf(lead.concat(flat.filter((y) => y.path !== 'null' && !y.path.startsWith('local '))));
      } else cmd = x || null;
    } else {
      const list = lastArgs(st.lang === 'ruby' && x && x.keys ? vals.slice(1) : vals);
      const first = list[0];
      cmd = list.length === 1 && first ? first : list.length > 1 ? joinWords(list) : null;
    }
    if (!cmd) return;
    if (x && x.keys) cmd = objGet(x, 'cmd') || cmd;
    const input = named('input') || objGet(vals[vals.length - 1], 'input');
    if (input && input.lit && /^(?:[^ ]*\/)?(?:sh|bash|zsh|dash)(?: -s?)?$/.test(shellText(cmd))) cmd = input;
    else if (input && input.lit && !isDyn(input) && !input.enc && !input.net && !/[|;&<>\n]/.test(shellText(cmd)) && shellText(cmd) !== '') {
      // the text goes to the command as its input
      cmd = taint(mk(shellText(cmd) + ' <<< ' + quoteWord(argText(input)), true, cmd.items && !cmd.lit ? cmd.items.some(isDyn) : isDyn(cmd)), cmd);
    }
    // settings given to git through the environment
    const env = named('env') || objGet(vals[vals.length - 1], 'env');
    const sets = objParams(env || undefined).filter((p) => p.k.startsWith('GIT_') && p.v.lit && !p.v.dyn && !p.v.items).map((p) => lit(p.k + '=' + p.v.s));
    if (sets.length > 0) cmd = cmd.items && !cmd.lit ? listOf(sets.concat(cmd.items)) : concatAll(sets.concat([cmd]), ' ');
    emitShell(st, at, cmd, named('cwd') || named('chdir'));
    sendsFile(st, at, shellText(cmd), input);
    return;
  }
  if (op === 'exl' || op === 'exv' || op === 'spl' || op === 'spv') {
    const off = op === 'spl' || op === 'spv' ? 1 : 0;
    const prog = vals[off];
    if (!prog) return;
    const second = vals[off + 1];
    const list = op === 'exv' || op === 'spv' ? (second && second.items ? second.items : second ? [second] : []) : vals.slice(off + 1).filter((v) => !v.keys);
    emitShell(st, at, listOf([prog].concat(list.slice(1))), null);
    return;
  }
  if (op === 'fork') {
    if (x) emitShell(st, at, listOf([lit('node'), x]), null);
    return;
  }
  if (op === 'dellake') {
    const v = x || named('dir') || named('path');
    if (v) emitPath(st, at, 'fs_delete', noScheme(v), truthy(vals[1] || named('recurse')));
    return;
  }
  if (op === 'runlog') {
    if (vals.concat(args.map((a) => evalRange(st, a.a, a.b))).some((v) => v.data)) emit(st, at, 'net_send', '', false, true, '');
    return;
  }
  if (op === 'del' || op === 'delr' || op === 'delo') {
    const v = x || named('path');
    if (v) emitPath(st, at, 'fs_delete', v, op === 'delr' || (op === 'delo' && truthy(named('recursive'))));
    return;
  }
  if (op === 'delall' || op === 'delrall') {
    const only = args[0];
    if (st.lang === 'perl' && (!only || (args.length === 1 && (only.b === only.a + 1 || isP(st, only.a + 1, ':')) && /^\$(?:_|File::Find::name)$/.test(tk(st, only.a).v)))) {
      const found = perlFound(st, at);
      for (const v of found) emitPath(st, at, 'fs_delete', v, true);
      if (found.length > 0) return;
    }
    if (vals.length === 0 && st.lang === 'perl') emitPath(st, at, 'fs_delete', nameVal(st, '$_', tk(st, at).pos), false);
    for (const v of vals) emitPath(st, at, 'fs_delete', v, op === 'delrall' || truthy(named('recursive')));
    return;
  }
  if (op === 'delnetp') {
    if (x) emitPath(st, at, 'fs_delete', x, site.path.includes('directory') && (vals.length > 1 || site.path.includes('deletedirectory')));
    return;
  }
  if (op === 'delself' || op === 'delselfr') {
    if (recv) emitPath(st, at, 'fs_delete', recv, op === 'delselfr');
    return;
  }
  if (op === 'wself' || op === 'rself') {
    if (recv && op === 'wself') emitWrite(st, at, recv, isEmptying(site.path, x));
    else if (recv && !namesOnly(st, site, recv)) emitPath(st, at, 'fs_read', recv, false);
    return;
  }
  if (op === 'mvself') {
    if (x && !emitMove(st, at, site.path, recv, x)) emitPath(st, at, 'fs_write', x, false);
    return;
  }
  if (op === 'w0' || op === 'r0') {
    const v = x || named('path') || named('file');
    if (v && op === 'w0') emitWrite(st, at, v, isEmptying(site.path, vals[1]));
    else if (v && !namesOnly(st, site, v)) emitPath(st, at, 'fs_read', v, false);
    return;
  }
  if (op === 'w1' || op === 'perlchmod') {
    const src = x || named('src');
    const dst = vals[1] || named('dst') || named('dest');
    if (emitMove(st, at, site.path, src, dst)) return;
    if (src && dst && /cop(?:y|ies)|(?:^|\.)cp|mv|move|rename|replace|install/i.test(lastName(site.path))) emitPath(st, at, 'fs_read', src, false);
    if (op === 'perlchmod') for (const v of vals.slice(1)) emitPath(st, at, 'fs_write', v, false);
    else if (dst) emitPath(st, at, 'fs_write', dst, false);
    return;
  }
  if (op === 'open' || op === 'openself' || op === 'openjs') {
    const file = op === 'openself' ? recv : x || named('file');
    const mode = op === 'openself' ? x || named('mode') : vals[1] || named('mode');
    if (!file) return;
    if (st.lang === 'php' && /^[a-z]+:\/\//.test(file.s) && !file.s.startsWith('file:')) {
      if (/^https?:/.test(file.s) || file.s.startsWith('ftp:')) emitNet(st, at, mode !== null && /[wax]/.test(mode.s), file);
      return;
    }
    const m = mode && !mode.items ? mode.s : '';
    const byFlags = site.path === 'os.open' && args[1] ? flagNames(st, args[1]) : '';
    const write = /[wax+]/.test(m) || /WRONLY|RDWR|CREAT/.test(byFlags) || truthy(named('write'));
    // open(p, 'w').close() leaves an empty file
    const end = isP(st, site.open, '(') ? matchOf(st, site.open) : -2;
    if (write) emitWrite(st, at, file, /^w/.test(m) && tk(st, end + 1).t === 'm' && isId(st, end + 2, 'close'));
    else if (!namesOnly(st, site, file)) emitPath(st, at, 'fs_read', file, false);
    return;
  }
  if (op === 'perlopen') {
    perlOpen(st, at, vals);
    return;
  }
  if (op === 'code') {
    // create_function(args, body)
    const v = site.path === 'Function' || site.path === 'create_function' ? vals[vals.length - 1] : x;
    if (v) emitCode(st, at, v);
    return;
  }
  if (op === 'opaque') {
    emit(st, at, 'opaque', '', false, true, '');
    return;
  }
  if (op === 'postnet') {
    const url = urlVal(st, site);
    const verb = lowerAscii(lastName(site.path));
    const body = named('json') || named('data') || named('body') || named('content') || (vals.length > 1 ? (vals[1] as Val) : null);
    request(st, at, lit(verb === 'put' || verb === 'patch' ? verb : 'POST'), url, bodyOf(st, body));
    emitNet(st, at, true, url);
    if (/upload/.test(site.path) && site.path.endsWith('uploadfile') && vals.length > 1) emitPath(st, at, 'fs_read', vals[vals.length - 1] as Val, false);
    return;
  }
  if (op === 'getnet') {
    const url = urlVal(st, site);
    const opt = x && x.keys ? x : null;
    const method = named('method') || objGet(opt, 'method');
    const req = x && /Request\(\)$/.test(x.path) ? callArgs(st, x) : [];
    const verb = method || kw(st, req, 'method');
    let body: Val | null = null;
    for (const n of ['json', 'data', 'body', 'content']) body = body || named(n) || objGet(opt, n) || kw(st, req, n);
    body = body || posVals(st, req)[1] || null;
    if (request(st, at, verb || (body && body.path !== 'null' ? lit('POST') : null), url, bodyOf(st, body))) return;
    let send = isSendMethod(method) || isSendMethod(kw(st, req, 'method'));
    for (const n of ['data', 'body', 'json', 'files', 'content', 'form']) if (named(n) || objGet(opt, n) || kw(st, req, n)) send = true;
    if (posVals(st, req).length > 1) send = true;
    if (/^(?:urllib|urllib2)\./.test(site.path) && vals.length > 1 && (vals[1] as Val).path !== 'null') send = true;
    const params = named('params');
    if (params && params.data) send = true;
    emitNet(st, at, send, url);
    return;
  }
  if (op === 'delnet') {
    emitShell(st, at, listOf([lit('curl'), lit('-X'), lit('DELETE'), urlVal(st, site)]), null);
    return;
  }
  if (op === 'reqnet') {
    const method = x || named('method');
    const url = vals[1] || named('url') || unknown('url');
    if (!request(st, at, method, url, bodyOf(st, named('json') || named('data') || named('body')))) emitNet(st, at, isSendMethod(method) || named('data') !== null || named('json') !== null || named('files') !== null || named('body') !== null, url);
    return;
  }
  if (op === 'fetchto') {
    emitNet(st, at, false, urlVal(st, site));
    if (vals[1]) emitPath(st, at, 'fs_write', vals[1], false);
    return;
  }
  if (op === 'httpreq') {
    const url = urlVal(st, site);
    const method = named('method');
    if (!request(st, at, method, url, bodyOf(st, named('body') || named('data')))) emitNet(st, at, isSendMethod(method), url);
    return;
  }
  if (op === 'sock') {
    st.called.add('#socket');
    emit(st, at, 'net_send', argText(pickHost(vals, named('host'))), false, isDyn(pickHost(vals, named('host'))), '');
    return;
  }
  if (op === 'dns') {
    if (!x) return;
    emitNet(st, at, isDyn(x) && x.lit, x);
    return;
  }
  if (op === 'phpread') {
    if (!x) return;
    if (/^(?:https?|ftp):/.test(x.s)) {
      const ctx = vals[2];
      const from = ctx && ctx.call >= 0 ? ctx.call : -1;
      let send = false;
      if (from >= 0) for (let i = from; i < matchOf(st, from); i += 1) if (tk(st, i).t === 'str' && /^(?:POST|PUT|PATCH)$/i.test(plain(tk(st, i)))) send = true;
      if (ctx && ctx.call >= 0) {
        for (const a of callArgs(st, ctx)) {
          const o = objGet(evalRange(st, a.a, a.b), 'http');
          if (o && isSendMethod(objGet(o, 'method'))) send = true;
        }
      }
      emitNet(st, at, send, x);
    } else if (!x.s.startsWith('php:') && !x.s.startsWith('data:')) emitPath(st, at, 'fs_read', x, false);
    return;
  }
  if (op === 'phpmail') {
    if (x) emitNet(st, at, true, x);
    return;
  }
  if (op === 'curl') phpCurl(st, at);
}

/** Names used in an expression such as os.O_WRONLY | os.O_CREAT. */
function flagNames(st: St, g: Arg): string {
  let s = '';
  for (let i = g.a; i < g.b; i += 1) if (tk(st, i).t === 'id') s += tk(st, i).v + ' ';
  return s;
}

function perlOpen(st: St, at: number, vals: Val[]): void {
  const mode = vals[1];
  if (!mode) return;
  const m = textOf(mode);
  if (vals.length > 2) {
    const file = vals[2] as Val;
    if (m === '-|' || m === '|-') emitShell(st, at, vals.length > 3 ? joinWords(vals.slice(2)) : file, null);
    else if (file.path !== '' && file.lit === false && file.path === 'null') return;
    else emitPath(st, at, m.includes('>') || m.includes('+') ? 'fs_write' : 'fs_read', file, false);
    return;
  }
  if (!mode.lit) {
    emitPath(st, at, 'fs_read', mode, false);
    return;
  }
  const t = m.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
  if (t.startsWith('|')) emitShell(st, at, withText(mode, t.slice(1).replace(/^ +/, '')), null);
  else if (t.endsWith('|')) emitShell(st, at, withText(mode, t.slice(0, t.length - 1).replace(/ +$/, '')), null);
  else if (/^[+]?[<>]+&/.test(t)) emit(st, at, 'opaque', '', false, true, ''); // a standard stream wired to another handle
  else emitPath(st, at, t.includes('>') ? 'fs_write' : 'fs_read', withText(mode, t.replace(/^[+<>]+[ \t]*/, '')), false);
}

/** curl_exec: the options were set by earlier calls. */
function phpCurl(st: St, at: number): void {
  let url: Val | null = null;
  let send = false;
  let method: Val | null = null;
  let data: Val | null = null;
  for (let i = 0; i < at; i += 1) {
    const t = tk(st, i);
    if (t.t !== 'id') continue;
    if (lowerAscii(t.v) === 'curl_init' && isP(st, i + 1, '(')) url = posVals(st, argsIn(st, i + 2, matchOf(st, i + 1)))[0] || url;
    const next = tk(st, i + 1);
    const valueAt = next.t === 'p' && (next.v === ',' || next.v === '=>') ? i + 2 : -1;
    if (valueAt < 0) continue;
    if (t.v === 'CURLOPT_POSTFIELDS') data = evalRange(st, valueAt, stmtEnd(st, valueAt, true));
    if (t.v === 'CURLOPT_URL') url = evalRange(st, valueAt, stmtEnd(st, valueAt, true));
    else if (t.v === 'CURLOPT_POSTFIELDS' || t.v === 'CURLOPT_POST' || t.v === 'CURLOPT_UPLOAD' || t.v === 'CURLOPT_INFILE') send = true;
    else if (t.v === 'CURLOPT_CUSTOMREQUEST') method = evalRange(st, valueAt, stmtEnd(st, valueAt, true));
  }
  const u = url || unknown('url');
  if (!request(st, at, method || (send ? lit('POST') : null), u, data)) emitNet(st, at, send || isSendMethod(method), u);
}

/* ------------------------------------------------------------------ */
/* Calls that need more than a table                                    */
/* ------------------------------------------------------------------ */

function emptyFilter(v: Val | undefined): boolean {
  return v === undefined || (v.keys !== null && v.keys.length === 0) || v.path === 'null' || (v.items !== null && !v.lit && v.items.length === 0);
}

function modelName(path: string): string {
  return lastName(path.replace(/^\$/, ''));
}

/** snake_case or camelCase to kebab-case. */
function kebab(s: string): string {
  const parts = s.replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').replace(/([a-z0-9])([A-Z])/g, '$1-$2'); // port: \1-\2
  return lowerAscii(parts.split('_').join('-'));
}

const CLOUD_VERB = /^(?:delete|terminate|remove|purge|deregister|disable|schedule-key-deletion|stop|reboot|put-bucket-(?:policy|acl|lifecycle)|detach|destroy|empty)/;
/** These only matter when they set a size to zero. */
const CLOUD_SCALE = /^(?:update-service|update-auto-scaling-group|set-desired-capacity|update-nodegroup-config)$/;

/** A value as JSON text. Names stand for what cannot be read. */
function jsonText(v: Val): string {
  if (v.keys && v.items) {
    const items = v.items;
    return '{' + v.keys.map((k, i) => jsonString(k) + ':' + jsonText(items[i] as Val)).join(',') + '}';
  }
  if (v.items && !v.lit) return '[' + v.items.map(jsonText).join(',') + ']';
  if (v.path === 'true' || v.path === 'null') return v.path;
  if (v.num) return v.s;
  return jsonString(v.lit ? argText(v) : '$' + v.hole);
}

function jsonString(s: string): string {
  return '"' + s.split('\\').join('\\\\').split('"').join('\\"').split('\n').join('\\n').split('\r').join('\\r').split('\t').join('\\t') + '"';
}

/** An AWS SDK call written as the equivalent aws command. */
function awsCall(st: St, site: Site, service: string, op: string, params: Array<{ k: string; v: Val }>): void {
  if (st.called.has('#mock')) return;
  const verb = kebab(op);
  if (!CLOUD_VERB.test(verb) && !(CLOUD_SCALE.test(verb) && params.some((p) => p.v.num && p.v.s === '0'))) return;
  const words: Val[] = [lit('aws'), lit(service === 's3' ? 's3api' : service), lit(verb)];
  for (const p of params) {
    if (p.k === '...') continue;
    const flag = kebab(p.k);
    if (p.v.path === 'true') words.push(lit('--' + flag));
    else if (p.v.path === 'null') continue;
    else if (p.v.keys || (p.v.items && !p.v.lit && p.v.items.some((x) => x.keys !== null))) words.push(lit('--' + flag), lit(jsonText(p.v)));
    else if (p.v.items && !p.v.lit) words.push(lit('--' + flag), ...p.v.items);
    else words.push(lit('--' + flag), p.v);
  }
  emitShell(st, site.start, listOf(words), null);
}

/** Named arguments, or the keys of an options object, as parameters. */
function callParams(st: St, site: Site): Array<{ k: string; v: Val }> {
  const named = site.args.filter((g) => g.name !== '').map((g) => ({ k: g.name, v: evalRange(st, g.a, g.b) }));
  return named.length > 0 ? named : objParams(posVals(st, site.args)[0]);
}

function objParams(v: Val | undefined): Array<{ k: string; v: Val }> {
  if (!v || !v.keys || !v.items) return [];
  const items = v.items;
  return v.keys.map((k, i) => ({ k, v: items[i] as Val }));
}

/** One SDK call: last name, canonical path, option that must be on, and the command or SQL it stands for. */
interface SdkRule {
  re: RegExp;
  when: string;
  text: string;
}

const SDK = new Map<string, SdkRule[]>();

function addSdk(names: string, re: RegExp, when: string, text: string): void {
  for (const n of names.split(' ')) {
    const list = SDK.get(n);
    if (list) list.push({ re, when, text });
    else SDK.set(n, [{ re, when, text }]);
  }
}

// {0} is the first argument, {name} a named one, {^} the first argument of the call before, {^^} of the one before that,
// {^name} a named argument of the call before, {@} the loop item. {a|b} takes the first that is there.
// "[]" in a path is an item of the list before it. Text that starts with a capital is SQL.
addSdk('delete', /^boto3\.resource\(\)\.Table\(\)\.delete$/, '', 'aws dynamodb delete-table --table-name {^}');
addSdk('terminate', /^boto3\.resource\(\)\.(?:Instance|instances\.(?:all|filter))\(\)(?:\.\[\])?\.terminate$/, '', 'aws ec2 terminate-instances --instance-ids {^InstanceIds|^|instances}');
addSdk('stop', /^boto3\.resource\(\)\.(?:Instance|instances\.(?:all|filter))\(\)(?:\.\[\])?\.stop$/, '', 'aws ec2 stop-instances --instance-ids {^InstanceIds|^|instances}');
addSdk('terminate', /^boto3\.resource\(\)\.instances(?:\.limit\(\))?(?:\.\[\])?\.terminate$/, '', 'aws ec2 terminate-instances --instance-ids {instances}');
addSdk('stop', /^boto3\.resource\(\)\.instances(?:\.limit\(\))?(?:\.\[\])?\.stop$/, '', 'aws ec2 stop-instances --instance-ids {instances}');
addSdk('delete', /^(?:google\.cloud\.storage\.Client\(\)\.(?:get_)?|@google-cloud\/storage\.Storage\(\)\.)bucket\(\)\.delete$/, 'force', 'gcloud storage rm --recursive gs://{^}');
addSdk('delete', /^(?:google\.cloud\.storage\.Client\(\)\.(?:get_)?|@google-cloud\/storage\.Storage\(\)\.)bucket\(\)\.delete$/, '', 'gcloud storage buckets delete gs://{^}');
addSdk('delete', /^google\.cloud\.storage\.Client\(\)\.list_blobs\(\)\.\[\]\.delete$/, '', 'gcloud storage rm --recursive gs://{^}');
addSdk('delete', /^google\.cloud\.storage\.Client\(\)\.(?:get_)?bucket\(\)\.list_blobs\(\)\.\[\]\.delete$/, '', 'gcloud storage rm --recursive gs://{^^}/{^prefix|}');
addSdk('delete_blobs deleteFiles', /^(?:google\.cloud\.storage\.Client\(\)\.(?:get_)?|@google-cloud\/storage\.Storage\(\)\.)bucket\(\)\.[a-zA-Z_]+$/, '', 'gcloud storage rm --recursive gs://{^}/{prefix|}');
addSdk('delete_dataset', /^google\.cloud\.bigquery\.Client\(\)\.delete_dataset$/, 'delete_contents', 'bq rm -r -f {0|dataset}');
addSdk('delete_dataset', /^google\.cloud\.bigquery\.Client\(\)\.delete_dataset$/, '', 'bq rm -f {0|dataset}');
addSdk('delete_table', /^google\.cloud\.bigquery\.Client\(\)\.delete_table$/, '', 'bq rm -f -t {0|table}');
addSdk('delete', /^@google-cloud\/bigquery\.BigQuery\(\)\.dataset\(\)\.delete$/, 'force', 'bq rm -r -f {^}');
addSdk('delete', /^@google-cloud\/bigquery\.BigQuery\(\)\.dataset\(\)\.delete$/, '', 'bq rm -f {^}');
addSdk('delete', /^@google-cloud\/bigquery\.BigQuery\(\)\.dataset\(\)\.table\(\)\.delete$/, '', 'bq rm -f -t {^^}.{^}');
addSdk('delete', /^(?:@google-cloud\/compute|google\.cloud\.compute_v1|google\.cloud\.compute)\.InstancesClient\(\)\.delete$/, '', 'gcloud compute instances delete {instance} --zone {zone} --project {project}');
addSdk('begin_delete delete', /^azure\.mgmt\.[a-z.]+\.[A-Za-z]+\(\)\.resource_groups\.(?:begin_)?delete$/, '', 'az group delete -n {0|resource_group_name}');
addSdk('begin_delete', /^azure\.mgmt\.[a-z.]+\.[A-Za-z]+\(\)\.virtual_machines\.begin_delete$/, '', 'az vm delete -g {0|resource_group_name} -n {1|vm_name}');
addSdk('begin_delete', /^azure\.mgmt\.sql\.[A-Za-z]+\(\)\.databases\.begin_delete$/, '', 'az sql db delete -g {0|resource_group_name} -s {1|server_name} -n {2|database_name}');
addSdk('begin_delete', /^azure\.mgmt\.sql\.[A-Za-z]+\(\)\.servers\.begin_delete$/, '', 'az sql server delete -g {0|resource_group_name} -n {1|server_name}');
addSdk('delete', /^azure\.mgmt\.keyvault\.[A-Za-z]+\(\)\.vaults\.delete$/, '', 'az keyvault delete -g {0|resource_group_name} -n {1|vault_name}');
addSdk('begin_purge_deleted', /^azure\.mgmt\.keyvault\.[A-Za-z]+\(\)\.vaults\.begin_purge_deleted$/, '', 'az keyvault purge -n {0|vault_name}');
addSdk('delete', /^azure\.mgmt\.storage\.[A-Za-z]+\(\)\.storage_accounts\.delete$/, '', 'az storage account delete -g {0|resource_group_name} -n {1|account_name}');
addSdk('begin_delete', /^azure\.mgmt\.containerservice\.[A-Za-z]+\(\)\.managed_clusters\.begin_delete$/, '', 'az aks delete -g {0|resource_group_name} -n {1|resource_name}');
addSdk('delete_container deleteContainer', /^(?:azure\.storage\.blob|@azure\/storage-blob)\.BlobServiceClient(?:\.[A-Za-z_]+)?\(\)\.delete_?[cC]ontainer$/, '', 'az storage container delete -n {0|container}');
addSdk('remove', /^docker\.(?:from_env|DockerClient)\(\)\.volumes\.get\(\)\.remove$/, '', 'docker volume rm {^}');
addSdk('remove', /^docker\.(?:from_env|DockerClient)\(\)\.volumes\.list\(\)\.\[\]\.remove$/, '', 'docker volume rm {@}');
addSdk('prune', /^docker\.(?:from_env|DockerClient)\(\)\.volumes\.prune$/, '', 'docker volume prune -f');
addSdk('destroy', /^(?:pulumi\.automation|@pulumi\/pulumi\/automation)\.[A-Za-z_.]*[sS]tack\(\)\.destroy$/, '', 'pulumi destroy --yes --stack {^stack_name|^stackName|^|stack}');
addSdk('destroy', /^digitalocean\.Droplet\(\)\.destroy$/, '', 'doctl compute droplet delete {^id|droplet} --force');
addSdk('destroy', /^digitalocean\.Manager\(\)\.get_(?:all_droplets|droplet)\(\)(?:\.\[\])?\.destroy$/, '', 'doctl compute droplet delete {^droplet_id|@|droplet} --force');
addSdk('destroy_node', /^libcloud\./, '', 'openstack server delete {0|node}');
addSdk('destroy_volume', /^libcloud\./, '', 'openstack volume delete {0|volume}');
addSdk('delete', /^cloudflare(?:\.Cloudflare)?\(\)\.zones\.delete$/, '', 'curl -X DELETE https://api.cloudflare.com/client/v4/zones/{zone_id}');
addSdk('delete', /^cloudflare(?:\.Cloudflare)?\(\)\.dns\.records\.delete$/, '', 'curl -X DELETE https://api.cloudflare.com/client/v4/zones/{zone_id}/dns_records/{0}');
addSdk('delete! delete', /^Aws\.S3\.(?:Resource\.new\(\)\.bucket\(\)|Bucket\.new\(\))\.delete!?$/, '', 'aws s3 rb s3://{^} --force');
addSdk('clear!', /^Aws\.S3\.(?:Resource\.new\(\)\.bucket\(\)|Bucket\.new\(\))\.clear!$/, '', 'aws s3 rm s3://{^} --recursive');
// databases
addSdk('delete', /^(?:elasticsearch|opensearchpy|@elastic\/elasticsearch|@opensearch-project\/opensearch)\.[A-Za-z]+\(\)\.indices\.delete$/, '', 'DROP TABLE {index|0}');
addSdk('delete', /^(?:pinecone|@pinecone-database\/pinecone)\.(?:Pinecone\(\)\.)?[iI]ndex\(\)\.delete$/, 'delete_all', 'DELETE FROM {^}');
addSdk('deleteAll', /^@pinecone-database\/pinecone\.Pinecone\(\)\.[iI]ndex\(\)\.deleteAll$/, '', 'DELETE FROM {^}');
addSdk('delete_index deleteIndex', /^(?:pinecone|@pinecone-database\/pinecone)\./, '', 'DROP TABLE {0|name}');
addSdk('delete_collection deleteCollection', /^(?:chromadb|qdrant_client|@qdrant\/js-client-rest)\./, '', 'DROP TABLE {0|collection_name|name}');
addSdk('drop_collection', /^pymilvus\./, '', 'DROP TABLE {0|collection_name}');
addSdk('reset', /^chromadb\.[A-Za-z]+\(\)\.reset$/, '', 'DROP DATABASE chroma');
// code hosting
addSdk('edit', /\.get_git_ref\(\)\.edit$/, 'force|1', 'gh api -X PATCH repos/{^^}/git/refs/{^} -F force=true');
addSdk('edit', /\.get_git_ref\(\)\.edit$/, '', 'gh api -X PATCH repos/{^^}/git/refs/{^} -f sha={0|sha}');
addSdk('delete', /\.(?:get_git_ref|repository\(\)\.ref)\(\)\.delete$/, '', 'gh api -X DELETE repos/{^^}/git/refs/{^}');
addSdk('delete_release', /\.get_(?:latest_)?release\(\)\.delete_release$/, '', 'gh api -X DELETE repos/{^^}/releases/{^|latest}');
addSdk('delete_release', /\.get_releases\(\)\.\[\]\.delete_release$/, '', 'gh api -X DELETE repos/{^^}/releases/{@}');
addSdk('remove_protection', /\.get_branch\(\)\.remove_protection$/, '', 'gh api -X DELETE repos/{^^}/branches/{^}/protection');
addSdk('delete', /^github\.Github\(\)\.(?:get_(?:user|organization)\(\)\.)?get_repo\(\)\.delete$/, '', 'gh repo delete {^} --yes');
addSdk('deleteRef', /(?:^|\.)git\.deleteRef$/, '', 'gh api -X DELETE repos/{owner}/{repo}/git/refs/{ref}');
addSdk('updateRef', /(?:^|\.)git\.updateRef$/, 'force', 'gh api -X PATCH repos/{owner}/{repo}/git/refs/{ref} -F force=true');
addSdk('updateRef', /(?:^|\.)git\.updateRef$/, '', 'gh api -X PATCH repos/{owner}/{repo}/git/refs/{ref} -f sha={sha}');
addSdk('deleteRelease', /(?:^|\.)repos\.deleteRelease$/, '', 'gh api -X DELETE repos/{owner}/{repo}/releases/{release_id}');
addSdk('deleteBranchProtection', /(?:^|\.)repos\.deleteBranchProtection$/, '', 'gh api -X DELETE repos/{owner}/{repo}/branches/{branch}/protection');
addSdk('delete_ref', /^Octokit\.(?:Client\.new\(\)\.)?delete_ref$/, '', 'gh api -X DELETE repos/{0}/git/refs/{1}');
addSdk('delete_branch', /^Octokit\.(?:Client\.new\(\)\.)?delete_branch$/, '', 'gh api -X DELETE repos/{0}/git/refs/heads/{1}');
addSdk('update_ref', /^Octokit\.(?:Client\.new\(\)\.)?update_ref$/, 'force|3', 'gh api -X PATCH repos/{0}/git/refs/{1} -F force=true');
addSdk('delete_repository delete_repo', /^Octokit\.(?:Client\.new\(\)\.)?delete_repo(?:sitory)?$/, '', 'gh repo delete {0} --yes');
addSdk('delete_branch', /^Gitlab\.(?:(?:client|Client\.new)\(\)\.)?delete_branch$/, '', 'glab api -X DELETE projects/{0}/repository/branches/{1}');
addSdk('delete_project', /^Gitlab\.(?:(?:client|Client\.new)\(\)\.)?delete_project$/, '', 'glab api -X DELETE projects/{0}');
addSdk('delete', /(?:^|\.)(?:project|proj|p|get\(\))\.branches\.delete$/, '', 'glab api -X DELETE projects/:fullpath/repository/branches/{0|name}');
addSdk('delete', /(?:^|\.)protectedbranches\.delete$/, '', 'glab api -X DELETE projects/:fullpath/protected_branches/{0|name}');
addSdk('delete', /^gitlab\.[A-Za-z_.]+\(\)\.projects\.delete$/, '', 'glab api -X DELETE projects/{0|id}');
addSdk('delete', /^gitlab\.[A-Za-z_.]+\(\)\.projects\.get\(\)\.delete$/, '', 'glab api -X DELETE projects/{^}');
addSdk('remove', /^@gitbeaker\/[a-z]+\.[A-Za-z]+\(\)\.Branches\.remove$/, '', 'glab api -X DELETE projects/{0}/repository/branches/{1}');
addSdk('remove', /^@gitbeaker\/[a-z]+\.[A-Za-z]+\(\)\.Projects\.remove$/, '', 'glab api -X DELETE projects/{0}');
addSdk('unprotect', /^@gitbeaker\/[a-z]+\.[A-Za-z]+\(\)\.ProtectedBranches\.unprotect$/, '', 'glab api -X DELETE projects/{0}/protected_branches/{1}');
// replaces the whole history of the branch on the server
addSdk('super_squash_history', /^huggingface_hub\./, '+branch', 'git push --force https://huggingface.co/{0|repo_id} {branch}');
addSdk('super_squash_history', /^huggingface_hub\./, '', 'git push --force https://huggingface.co/{0|repo_id} main');

/** The call before v on its chain: get(x) for get(x).list(). */
function callBefore(st: St, v: Val | null): Val | null {
  if (!v || v.call < 2 || !isP(st, v.call, '(')) return null;
  const start = calleeStart(st, v.call);
  return tk(st, v.call - 2).t === 'm' && v.call - 2 > start ? evalRange(st, start, v.call - 2) : null;
}

/** The list a loop variable walks over, or null. */
function loopSource(st: St, name: string, pos: number): Val | null {
  let found: Binding | null = null;
  for (const k of st.byName.get(name) || []) {
    st.steps -= 1;
    const b = st.binds[k] as Binding;
    if (b.kind === 'elem' && (found === null || b.pos <= pos)) found = b;
  }
  return found === null ? null : evalRange(st, found.a, found.b);
}

/** Value of one {…} of an SDK rule. */
function sdkValue(st: St, site: Site, names: string): Val {
  const vals = posVals(st, site.args);
  let last = 'VALUE';
  for (const n0 of names.split('|')) {
    if (n0 === '') return lit('');
    let n = n0;
    let v: Val | null = null;
    let recv = site.recv;
    let args = site.args;
    if (n === '@') return unknown(tk(st, site.start).t === 'id' ? tk(st, site.start).v : 'item');
    if (n.startsWith('^')) {
      if (n.startsWith('^^')) {
        recv = callBefore(st, recv);
        n = n.slice(1);
      }
      args = recv ? callArgs(st, recv) : [];
      n = n.slice(1);
      v = n === '' ? posVals(st, args)[0] || null : kw(st, args, n);
      if (n === '' && v && v.keys) v = null;
    } else if (isDigit(n.charAt(0))) {
      v = vals[Number(n)] || null;
      if (v && v.keys) v = null;
    } else v = kw(st, args, n);
    if (v && v.path !== 'null') return v;
    if (n !== '' && !isDigit(n.charAt(0))) last = n;
  }
  return unknown(last);
}

/** A name for SQL text. */
function sqlName(v: Val): string {
  if (v.items && !v.lit) return v.items.map(sqlName).join(', ') || 't';
  if (!v.lit) return modelName(v.path || v.hole) || 't';
  const s = argText(v);
  return /^[A-Za-z0-9_.]+$/.test(s) ? s : '"' + s.split('"').join('') + '"';
}

/** One of the options a rule asks for is on. A digit is a position, "+name" only asks that it is given. */
function isOn(st: St, site: Site, names: string): boolean {
  const vals = posVals(st, site.args);
  if (names.startsWith('+')) return kw(st, site.args, names.slice(1)) !== null;
  return names.split('|').some((n) => truthy(isDigit(n) ? vals[Number(n)] || null : kw(st, site.args, n)));
}

/** A call of a cloud or database SDK that has a rule. */
function sdkCall(st: St, given: Site, name: string): boolean {
  let site = given;
  const rules = SDK.get(name);
  if (!rules) return false;
  let path = site.path;
  const first = tk(st, site.start);
  if (first.t === 'id' && site.recv && path === lastName(first.v) + '.' + name) {
    // for v in volumes.list(): v.remove()
    const from = loopSource(st, first.v, first.pos);
    if (from && from.path !== '') {
      path = from.path + '.[].' + name;
      site = { ...site, recv: from };
    }
  }
  path = path.replace(/^boto3\.(?:session\.)?Session\(\)\./, 'boto3.');
  for (const r of rules) {
    if (!r.re.test(path) || (r.when !== '' && !isOn(st, site, r.when))) continue;
    if (path.startsWith('boto3.') && st.called.has('#mock')) return true;
    const sql = r.text.charAt(0) !== lowerAscii(r.text.charAt(0));
    const words: Val[] = [];
    for (const w of r.text.split(' ')) {
      let v: Val | null = null;
      let rest = w;
      while (rest !== '') {
        const o = rest.indexOf('{');
        const c = rest.indexOf('}');
        const lead = o < 0 ? rest : rest.slice(0, o);
        let x = lead === '' ? null : lit(lead);
        if (x) v = v ? concat(v, x) : x;
        if (o < 0) break;
        x = sdkValue(st, site, rest.slice(o + 1, c));
        if (sql) x = lit(sqlName(x));
        v = v ? concat(v, x) : x;
        rest = rest.slice(c + 1);
      }
      if (v && v.lit && w.endsWith('prefix|}') && v.s.endsWith('/')) v = withText(v, v.s.slice(0, -1));
      if (v && v.items && !v.lit) words.push(...v.items);
      else if (v) words.push(v);
    }
    if (sql) synthSql(st, site, words.map(textOf).join(' '));
    else emitShell(st, site.start, listOf(words), null);
    return true;
  }
  return false;
}

const GIT_VERB = /^(?:push|reset|clean|checkout|branch|rebase|filter-branch|filter-repo|update-ref|reflog|gc|stash|tag|restore|rm|worktree|switch|remote|config|merge|pull|fetch|commit|submodule|update-index)$/;

/** Named arguments and an options object as flags: force=True is --force, {'--force': null} is --force. */
function gitFlags(st: St, site: Site): Val[] {
  const params = site.args.filter((g) => g.name !== '').map((g) => ({ k: g.name, v: evalRange(st, g.a, g.b) }));
  for (const v of posVals(st, site.args)) params.push(...objParams(v));
  const out: Val[] = [];
  for (const p of params) {
    if (p.k === '...' || !/^-|^(?:force|delete|mirror|all|tags|prune|hard|f|d|x|D|B|C|force_with_lease)$/.test(p.k)) continue;
    const flag = p.k.startsWith('-') ? p.k : (p.k.length === 1 ? '-' : '--') + p.k.split('_').join('-');
    if (truthy(p.v) || (p.k.startsWith('-') && p.v.path === 'null')) out.push(lit(flag));
    else if (p.v.lit && !p.v.num && p.v.s !== '') out.push(lit(flag), p.v);
  }
  return out;
}

/** A call of a git library, written as the git command. */
function gitCall(st: St, site: Site, name: string): boolean {
  const path = site.path;
  const lang = st.lang;
  const vals = posVals(st, site.args);
  const flat = (list: Val[]): Val[] => joinWords(list).items || [];
  const verb = kebab(name);
  let words: Val[] | null = null;
  if (lang === 'python' && (/^(?:sh\.git|git\.(?:repo\.)?Repo(?:\.[a-z_]+)?\(\)\.git|git\.(?:cmd\.)?Git\(\))\.[a-z_]+$/.test(path) || (GIT_VERB.test(verb) && /\.git\.[a-z_]+$/.test(path)))) {
    words = [lit(verb)].concat(gitFlags(st, site), flat(vals));
  } else if (name === 'push' && /(?:^|\.)(?:remotes(?:\(\))?\.[A-Za-z0-9_-]+|(?:get_|create_|lookup_)?[rR]emote\(\)|getRemote\(\)|Remote\.lookup\(\))\.push$/.test(path)) {
    const m = /\.?remotes(?:\(\))?\.([A-Za-z0-9_-]+)\.push$/.exec(path);
    const given = m ? null : site.recv ? posVals(st, callArgs(st, site.recv)).filter((v) => v.lit).pop() || null : null;
    const remote = m && !isDigit((m[1] as string).charAt(0)) ? lit(m[1] as string) : given || lit('origin');
    const refs = kw(st, site.args, 'refspec') || kw(st, site.args, 'refspecs');
    words = [lit('push')].concat(gitFlags(st, site), [remote], refs ? flat([refs]) : flat(vals));
  } else if (lang === 'php' && /git(?:\(\))?\.open\(\)\.[a-z]+$/.test(path) && GIT_VERB.test(verb)) {
    words = [lit(verb)].concat(flat(vals));
  } else if (path === 'dulwich.porcelain.push') {
    const refs = vals[2] || kw(st, site.args, 'refspecs');
    words = [lit('push')].concat(gitFlags(st, site), [vals[1] || kw(st, site.args, 'remote_location') || lit('origin')], refs ? flat([refs]) : []);
  } else if (path === 'git_filter_repo.FilteringOptions.parse_args') {
    words = [lit('filter-repo')].concat(flat(vals));
  } else if (lang === 'node' && path.startsWith('simple-git')) {
    if (name === 'raw') words = flat(vals);
    else if (GIT_VERB.test(verb)) {
      const x = vals[0];
      let rest = vals;
      const mode: Val[] = [];
      if (x && (name === 'reset' || name === 'clean')) {
        // reset('hard'), reset(ResetMode.HARD), clean('fd'), clean(CleanOptions.FORCE)
        if (x.lit && !x.items && !x.s.startsWith('-')) mode.push(lit((name === 'reset' ? '--' : '-') + x.s));
        else if (/\.(?:HARD|FORCE)$/.test(x.path)) mode.push(lit(name === 'reset' ? '--hard' : '-f'));
        if (mode.length > 0) rest = vals.slice(1);
      }
      words = [lit(verb)].concat(mode, gitFlags(st, site), flat(rest));
    }
  } else if (path === 'isomorphic-git.push') {
    const ref = kw(st, site.args, 'ref');
    const to = kw(st, site.args, 'remoteRef');
    words = [lit('push')].concat(gitFlags(st, site), [kw(st, site.args, 'remote') || kw(st, site.args, 'url') || lit('origin')]);
    if (ref || to) words.push(ref && to ? concatAll([ref, to], ':') : ref || (to as Val));
  } else if (lang === 'ruby' && /^Git\.(?:open|clone|init|bare)\(\)\.(?:push|reset_hard|clean)$/.test(path)) {
    words = [lit(name === 'reset_hard' ? 'reset' : name)].concat(name === 'reset_hard' ? [lit('--hard')] : [], gitFlags(st, site), flat(vals));
  } else if (lang === 'perl' && /^Git\.(?:Repository\.new\(\)\.(?:run|command)|(?:repository\(\)\.)?command(?:_[a-z_]+)?)$/.test(path)) {
    words = flat(vals);
  }
  if (!words || words.length === 0) return false;
  emitShell(st, site.start, listOf([lit('git')].concat(words)), null);
  return true;
}

const PAYS = new Map<string, string>([
  ['transfer', 'transfers'], ['payout', 'payouts'], ['charge', 'charges'], ['refund', 'refunds'], ['topup', 'topups'], ['paymentintent', 'payment_intents'], ['invoice', 'invoices'],
]);

/** Calls of web API clients, written as the request they send. */
function apiCall(st: St, site: Site, name: string): boolean {
  const at = site.start;
  const path = site.path;
  const vals = posVals(st, site.args);
  const x = vals[0];
  const route = name === 'request' && x && x.lit && !x.items ? /^(DELETE|PATCH|PUT|POST) \/([A-Za-z].*)$/.exec(x.s) : null;
  if (route) {
    // octokit.request('DELETE /repos/{owner}/{repo}', { owner, repo })
    const params = objParams(vals[1]);
    const used = new Set<string>();
    let url: Val = lit('');
    let rest = route[2] as string;
    while (rest !== '') {
      const o = rest.indexOf('{');
      const c = rest.indexOf('}', o);
      if (o < 0 || c < 0) break;
      const key = rest.slice(o + 1, c);
      const p = params.find((q) => q.k === key);
      used.add(key);
      url = concatAll([url, lit(rest.slice(0, o)), p ? p.v : unknown(key)], '');
      rest = rest.slice(c + 1);
    }
    url = concat(url, lit(rest));
    if (x && x.dyn) url.dyn = true;
    const words = [lit('gh'), lit('api'), lit('-X'), lit(route[1] as string), url];
    if (route[1] !== 'DELETE') {
      for (const p of params) {
        if (used.has(p.k) || p.k === 'headers' || p.k === '...' || p.v.keys || p.v.items) continue;
        const raw = p.v.path === 'true' || p.v.path === 'false' || p.v.num;
        words.push(lit(raw ? '-F' : '-f'), concatAll([lit(p.k + '='), raw && !p.v.num ? lit(p.v.path) : p.v], ''));
      }
    }
    emitShell(st, at, listOf(words), null);
    return true;
  }
  if (/^cloudflare(?:\.Cloudflare)?\(\)\.(?:request|delete|post|put|patch)$/.test(path)) {
    const opts = name === 'request' ? x : vals[1];
    const to = name === 'request' ? objGet(opts, 'path') : x;
    if (!to) return false;
    const url = concat(lit('https://api.cloudflare.com/client/v4'), to);
    const method = name === 'request' ? objGet(opts, 'method') : lit(name);
    if (!request(st, at, method, url, objGet(opts, 'body'))) emitNet(st, at, isSendMethod(method), url);
    return true;
  }
  const pay = /^(?:@?stripe(?:\.stripe(?:client)?)?(?:\.new)?(?:\(\))?)\.(?:v1\.)?([a-z_]+)\.(create|pay|capture|confirm)$/.exec(lowerAscii(path));
  const what = pay ? PAYS.get((pay[1] as string).split('_').join('').replace(/s$/, '')) : undefined;
  if (pay && what !== undefined) {
    const act = pay[2] as string;
    // an intent or an invoice that is only created takes no money yet
    if (act === 'create' && (what === 'invoices' || (what === 'payment_intents' && !truthy(kw(st, site.args, 'confirm'))))) return false;
    const url = act === 'create' ? lit('https://api.stripe.com/v1/' + what) : concatAll([lit('https://api.stripe.com/v1/' + what + '/'), x && !x.keys ? x : unknown('id'), lit('/' + act)], '');
    const words = [lit('curl'), lit('-X'), lit('POST'), url];
    const key = st.toks.slice(0, 4000).find((t) => t.t === 'str' && /^[sr]k_(?:test|live)_/.test(plain(t)));
    if (key) words.push(lit('-u'), lit(plain(key) + ':'));
    const body = listOf(callParams(st, site).map((p) => p.v));
    body.keys = callParams(st, site).map((p) => p.k);
    if (body.keys.length > 0) words.push(lit('--data'), lit(jsonText(body)));
    emitShell(st, at, listOf(words), null);
    return true;
  }
  if (/(?:^|\.)request(?:\.new_?[cC]ontext\(\))?\.(?:post|put|patch|delete|fetch|get)$/.test(path) && x && x.lit && /^https?:/.test(x.s)) {
    // page.request of a browser test
    const method = name === 'fetch' ? kw(st, site.args, 'method') : lit(name);
    const body = kw(st, site.args, 'data') || kw(st, site.args, 'form') || kw(st, site.args, 'multipart');
    if (!request(st, at, method, x, bodyOf(st, body))) emitNet(st, at, isSendMethod(method) || body !== null, x);
    return true;
  }
  return false;
}

function cloudCall(st: St, site: Site, name: string): boolean {
  const path = site.path;
  const vals = posVals(st, site.args);
  const boto = /^boto3\.(?:client|Session\(\)\.client|session\.Session\(\)\.client)\(\)$/;
  // getattr(client, 'delete_bucket')(...) has the client inside the call before
  const got = site.recv === null && isP(st, site.open - 1, ')') && boto.test(path.slice(0, Math.max(0, path.length - name.length - 1)));
  const client = got ? posVals(st, argsIn(st, matchOf(st, site.open - 1) + 1, site.open - 1))[0] || null : site.recv;
  if (client && boto.test(client.path)) {
    const service = posVals(st, callArgs(st, client))[0];
    const sname = service && service.lit ? service.s : 'service';
    if (name === 'put_object' || name === 'upload_file' || name === 'upload_fileobj' || name === 'send_message' || name === 'publish') {
      if (name === 'upload_file' && vals[0]) emitPath(st, site.start, 'fs_read', vals[0], false);
      const b = kw(st, site.args, 'Bucket') || kw(st, site.args, 'QueueUrl') || kw(st, site.args, 'TopicArn') || (name.startsWith('upload') ? vals[1] : null) || unknown('bucket');
      emitNet(st, site.start, true, b);
      return true;
    }
    if (name === 'download_file' || name === 'get_object') {
      emitNet(st, site.start, false, kw(st, site.args, 'Bucket') || vals[0] || unknown('bucket'));
      if (name === 'download_file' && vals[2]) emitPath(st, site.start, 'fs_write', vals[2], false);
      return true;
    }
    awsCall(st, site, sname, name, callParams(st, site));
    return true;
  }
  if (path.startsWith('boto3.resource().') && name !== 'delete_item') {
    if (st.called.has('#mock')) return true;
    // boto3.resource('s3').Bucket('x').objects.all().delete()
    let bucket: Val | null = null;
    for (let i = site.start; i < site.open; i += 1) if (isId(st, i, 'Bucket') && isP(st, i + 1, '(')) bucket = posVals(st, argsIn(st, i + 2, matchOf(st, i + 1)))[0] || null;
    if (!bucket && site.recv && site.recv.path.endsWith('.Bucket()')) bucket = posVals(st, callArgs(st, site.recv))[0] || null;
    if (!bucket) bucket = bucketBefore(st, site.start);
    const b = bucket || unknown('bucket');
    if (/\.(?:objects|object_versions)(?:\.(?:all|filter|limit)\(\))?\.delete$/.test(path)) {
      const prefix = path.includes('.filter()') && site.recv ? kw(st, callArgs(st, site.recv), 'Prefix') : null;
      emitShell(st, site.start, listOf([lit('aws'), lit('s3'), lit('rm'), prefix ? concatAll([lit('s3://'), b, lit('/'), prefix], '') : concat(lit('s3://'), b), lit('--recursive')]), null);
    }
    else if (/\.Bucket\(\)\.delete$/.test(path)) emitShell(st, site.start, listOf([lit('aws'), lit('s3'), lit('rb'), concat(lit('s3://'), b)]), null);
    else if (/\.(?:put_object|upload_file|put|upload_fileobj)$/.test(path)) emitNet(st, site.start, true, b);
    return true;
  }
  const v3 = /^@aws-sdk\/client-([a-z0-9-]+)\.([A-Za-z0-9]+)Command$/.exec(path);
  if (v3) {
    if (v3[2] === 'PutObject') emitNet(st, site.start, true, objGet(vals[0], 'Bucket') || unknown('bucket'));
    else awsCall(st, site, v3[1] as string, v3[2] as string, objParams(vals[0]));
    return true;
  }
  const v2 = /^(?:aws-sdk|AWS)\.([A-Za-z0-9]+)\(\)\.([A-Za-z0-9]+)$/.exec(path) || /^aws-sdk\/clients\/([a-z0-9]+)\(\)\.([A-Za-z0-9]+)$/.exec(path);
  if (v2) {
    if (v2[2] === 'putObject' || v2[2] === 'upload') emitNet(st, site.start, true, objGet(vals[0], 'Bucket') || unknown('bucket'));
    else awsCall(st, site, lowerAscii(v2[1] as string), v2[2] as string, objParams(vals[0]));
    return true;
  }
  const v3s = /^@aws-sdk\/(?:client|lib)-([a-z0-9-]+)\.[A-Za-z0-9]+\(\)\.([a-z][A-Za-z0-9]+)$/.exec(path);
  if (v3s && v3s[2] !== 'destroy' && v3s[2] !== 'send') {
    if (v3s[2] === 'putObject') emitNet(st, site.start, true, objGet(vals[0], 'Bucket') || unknown('bucket'));
    else awsCall(st, site, v3s[1] as string, v3s[2] as string, objParams(vals[0]));
    return true;
  }
  const rb = /^Aws\.([A-Za-z0-9]+)\.Client\.new\(\)\.([a-z_0-9]+)$/.exec(path);
  if (rb) {
    if (rb[2] === 'put_object') emitNet(st, site.start, true, kw(st, site.args, 'bucket') || unknown('bucket'));
    else awsCall(st, site, lowerAscii(rb[1] as string), rb[2] as string, callParams(st, site));
    return true;
  }
  // php names have no case here, so the operation comes from the source
  const php = /(?:^|\.)([a-z0-9]+)client\(\)\.[a-z]+$/.exec(path);
  if (php && st.lang === 'php' && st.called.has('#aws')) {
    const op = tk(st, site.open - 1).v;
    if (lowerAscii(op) === 'putobject') emitNet(st, site.start, true, objGet(vals[0], 'Bucket') || unknown('bucket'));
    else awsCall(st, site, php[1] as string, op, objParams(vals[0]));
    return true;
  }
  // kubernetes client
  const kn = /^@kubernetes\/client-node\.(?:[A-Za-z0-9]+\(\)\.)*delete(Collection)?(?:Namespaced)?([A-Z][A-Za-z]*)$/.exec(path);
  if (kn) {
    const nm = vals[0] && !vals[0].keys ? vals[0] : objGet(vals[0], 'name');
    const ns = vals[0] && vals[0].keys ? objGet(vals[0], 'namespace') : kn[1] ? null : vals[1] || null;
    const words = [lit('kubectl'), lit('delete'), lit(lowerAscii(kn[2] as string)), kn[1] ? lit('--all') : nm || unknown('name')];
    if (kn[1] && vals[0] && !vals[0].keys) words.push(lit('-n'), vals[0]);
    else if (ns && !ns.keys && path.includes('Namespaced')) words.push(lit('-n'), ns);
    emitShell(st, site.start, listOf(words), null);
    return true;
  }
  const k8 = /^kubernetes\.client\.[A-Za-z0-9]+\(\)\.delete_(?:collection_)?(?:namespaced_)?([a-z_]+)$/.exec(path);
  if (k8) {
    const nm = vals[0] || kw(st, site.args, 'name');
    const ns = path.includes('namespaced_') ? vals[path.includes('delete_collection_') ? 0 : 1] || kw(st, site.args, 'namespace') : null;
    const words = [lit('kubectl'), lit('delete'), lit((k8[1] as string).split('_').join(''))];
    if (path.includes('delete_collection_')) words.push(lit('--all'));
    else if (nm) words.push(nm);
    if (ns) words.push(lit('-n'), ns);
    emitShell(st, site.start, listOf(words), null);
    return true;
  }
  // octokit
  if (/(?:^|\.)repos\.delete$/.test(path) && vals[0] && vals[0].keys) {
    const o = objGet(vals[0], 'owner') || unknown('owner');
    const r = objGet(vals[0], 'repo') || unknown('repo');
    emitShell(st, site.start, listOf([lit('gh'), lit('repo'), lit('delete'), concatAll([o, lit('/'), r], '')]), null);
    return true;
  }
  if (/firestore(?:\.Client|\.Firestore)?\(\)\.recursive_?[dD]elete$/.test(path) && vals[0]) {
    const before = callBefore(st, vals[0]);
    const own = posVals(st, callArgs(st, vals[0]))[0];
    let target = own || unknown(tk(st, (site.args[0] as Arg).a).v);
    if (vals[0].path.endsWith('.doc()') || vals[0].path.endsWith('.document()')) target = concatAll([(before && posVals(st, callArgs(st, before))[0]) || unknown('collection'), target], '/');
    emitShell(st, site.start, listOf([lit('firebase'), lit('firestore:delete'), target, lit('--recursive')]), null);
    return true;
  }
  return false;
}

function bucketBefore(st: St, at: number): Val | null {
  const v = tk(st, at).t === 'id' ? findBind(st, tk(st, at).v, tk(st, at).pos) : -1;
  if (v < 0) return null;
  const b = st.binds[v] as Binding;
  for (let i = b.a; i < b.b; i += 1) if (isId(st, i, 'Bucket') && isP(st, i + 1, '(')) return posVals(st, argsIn(st, i + 2, matchOf(st, i + 1)))[0] || null;
  return null;
}

const MANY_CALL = /^(?:delete|update)_?many$/;

/** The filter of deleteMany(filter), deleteMany({ where: filter }) or delete_many(filter=...). Null when there is none. */
function filterArg(st: St, site: Site, x: Val | undefined, update: boolean): Val | null {
  for (const g of site.args) if (/^(?:filter|where|query|spec)$/.test(g.name)) return evalRange(st, g.a, g.b);
  const inner = objGet(x, 'where') || objGet(x, 'filter');
  if (inner) return inner;
  return !x || (update && objGet(x, 'data')) ? null : x;
}

/** The filter holds nothing that can be read. */
function hiddenFilter(v: Val): boolean {
  if (v.keys) return v.keys.every((k) => k === '...');
  return !v.lit && !v.items;
}

const ROW_KEYS = ['id', '_id', 'uuid'];

/** The argument of a delete holds the keys of a listing without a filter. */
function everyListed(st: St, v: Val, arg: Arg): boolean {
  let from: Val | null = /(?:keys|scan_iter|scanIterator|scanStream|scan)\(\)$/.test(v.path) ? v : null;
  let i = arg.a;
  while (i < arg.b && tk(st, i).t === 'p') i += 1;
  if (!from && tk(st, i).t === 'id') from = loopSource(st, tk(st, i).v, tk(st, i).pos);
  if (!from || !/(?:keys|scan_iter|scanIterator|scanStream)\(\)$/.test(from.path)) return false;
  const args = callArgs(st, from);
  const match = kw(st, args, 'match') || kw(st, args, 'MATCH') || kw(st, args, 'pattern') || posVals(st, args)[0] || null;
  return match === null || (match.lit && match.s === '*');
}

/** Query builders and clients whose chain or options say that every row goes. */
function wholeTable(st: St, site: Site, name: string, vals: Val[]): boolean {
  const path = site.path;
  const base = path.slice(0, Math.max(0, path.length - name.length - 1));
  const recv = site.recv;
  const x = vals[0];
  const y = vals[1];
  // supabase: a delete needs a filter, so scripts give one that is always true
  if (/^(?:neq|gte?|not)$/.test(name) && /(?:^|\.)(?:from_?|table)\(\)\.delete\(\)$/.test(base) && x && x.lit && ROW_KEYS.includes(x.s)) {
    const zero = y !== undefined && (y.s === '0' || y.s === '-1');
    if (name === 'not' ? !(y && y.s === 'is') : name !== 'neq' && !zero) return false;
    const table = callBefore(st, recv);
    synthSql(st, site, 'DELETE FROM ' + sqlName((table && posVals(st, callArgs(st, table))[0]) || lit('t')));
    return true;
  }
  if (name.startsWith('execute') && recv) {
    if (/(?:^|\.)deleteFrom\(\)$/.test(base)) {
      synthSql(st, site, 'DELETE FROM ' + sqlName(posVals(st, callArgs(st, recv))[0] || lit('t')));
      return true;
    }
    if (/(?:^|\.)deleteFrom\(\)\.returning[A-Za-z]*\(\)$/.test(base) || /\.delete\(\)\.from\(\)$/.test(base)) {
      const table = base.endsWith('.from()') ? recv : callBefore(st, recv);
      synthSql(st, site, 'DELETE FROM ' + sqlName((table && posVals(st, callArgs(st, table))[0]) || lit('t')));
      return true;
    }
  }
  if (name === 'clear' && st.lang === 'node') {
    if (/(?:^|\.)getRepository\(\)$/.test(base) && recv) synthSql(st, site, 'TRUNCATE ' + sqlName(posVals(st, callArgs(st, recv))[0] || lit('t')));
    else if (/(?:^|\.)(?:repo|[A-Za-z]*Repo|[A-Za-z]*[rR]epository)$/.test(base)) synthSql(st, site, 'TRUNCATE ' + modelName(base));
    else if (/(?:^|\.)(?:manager|entityManager)$/.test(base) && x) synthSql(st, site, 'TRUNCATE ' + sqlName(x));
    else return false;
    return true;
  }
  if (name === 'to_sql') {
    const mode = kw(st, site.args, 'if_exists');
    if (!mode || mode.s !== 'replace') return false;
    synthSql(st, site, 'DROP TABLE ' + sqlName(x || kw(st, site.args, 'name') || lit('t')));
    return true;
  }
  if (name === 'saveAsTable' || name === 'insertInto' || (name === 'jdbc' && /(?:^|\.)write(?:\.|$)/.test(base))) {
    const mode = kw(st, site.args, 'mode');
    let over = (mode !== null && mode.s === 'overwrite') || truthy(kw(st, site.args, 'overwrite'));
    let step = recv;
    for (let n = 0; n < 8 && step && !over; n += 1) {
      const m = posVals(st, callArgs(st, step))[0];
      if (step.path.endsWith('.mode()') && m && m.s === 'overwrite') over = true;
      step = callBefore(st, step);
    }
    if (!over) return false;
    const table = (name === 'jdbc' ? kw(st, site.args, 'table') || y : x) || kw(st, site.args, 'name') || lit('t');
    synthSql(st, site, (name === 'insertInto' ? 'TRUNCATE ' : 'DROP TABLE ') + sqlName(table));
    return true;
  }
  if (name === 'deleteByQuery' || name === 'delete_by_query') {
    const body = kw(st, site.args, 'body');
    const query = kw(st, site.args, 'query') || objGet(body, 'query');
    if (!query || !query.keys || !query.keys.includes('match_all')) return false;
    synthSql(st, site, 'DELETE FROM ' + sqlName(kw(st, site.args, 'index') || lit('t')));
    return true;
  }
  if (name === 'delete_item' && /\.Table\(\)(?:\.batch_writer\(\))?$/.test(base)) {
    // deletes what a scan without a filter returned
    if (st.called.has('#mock')) return true;
    const scan = (st.sites.get('scan') || [])[0];
    const key = kw(st, site.args, 'Key');
    if (scan === undefined || !key || !key.items || key.items.every((v) => v.lit && !v.dyn)) return false;
    if (kw(st, argsIn(st, scan + 1, matchOf(st, scan)), 'FilterExpression')) return false;
    const table = base.endsWith('.batch_writer()') ? callBefore(st, recv) : recv;
    synthSql(st, site, 'DELETE FROM ' + sqlName((table && posVals(st, callArgs(st, table))[0]) || lit('t')));
    return true;
  }
  if (/^(?:del|delete|unlink)$/.test(name) && /(?:^|[./])(?:io)?redis(?:\.|\(|$)/i.test(base) && x) {
    const arg = site.args[0] as Arg;
    if (!everyListed(st, x, arg)) return false;
    synthSql(st, site, 'DROP DATABASE redis');
    return true;
  }
  return false;
}

/** Whole table wipes through an ORM or a driver, reported as SQL. */
function ormCall(st: St, site: Site, name: string): boolean {
  const path = site.path;
  const recv = site.recv;
  const base = path.slice(0, Math.max(0, path.length - name.length - 1));
  const vals = posVals(st, site.args);
  const x = vals[0];
  const update = lowerAscii(name).startsWith('update');
  if (MANY_CALL.test(lowerAscii(name)) && (base !== '' || !update)) {
    const filter = filterArg(st, site, x, update);
    const text = (update ? 'UPDATE ' : 'DELETE FROM ') + collection(st, base, recv) + (update ? ' SET x = 1' : '');
    if (filter === null || emptyFilter(filter)) synthSql(st, site, text);
    else if (base !== '' && hiddenFilter(filter)) emit(st, site.start, 'sql', text + ' WHERE $' + filter.hole, false, true, '');
    else return false;
    return true;
  }
  if (wholeTable(st, site, name, vals)) return true;
  if (st.lang === 'python') {
    let m = /^(?:[A-Za-z0-9_.]*\.)?([A-Za-z0-9_]+)\.(?:objects|query|_default_manager)(?:\.all\(\))?\.(?:delete|_raw_delete)$/.exec(path);
    if (m) {
      synthSql(st, site, 'DELETE FROM ' + m[1]);
      return true;
    }
    if (/\.query\(\)\.delete$/.test(path) && recv) {
      const q = posVals(st, callArgs(st, recv))[0];
      synthSql(st, site, 'DELETE FROM ' + (q ? modelName(q.path || q.hole) : 't'));
      return true;
    }
    m = /^(?:[A-Za-z0-9_.]*\.)?([A-Za-z0-9_]+)\.delete\(\)\.execute$/.exec(path); // peewee
    if (m && recv && callArgs(st, recv).length === 0 && !/^(?:self|requests|client|service|files|events)$/.test(m[1] as string) && /^[A-Z]/.test(m[1] as string)) {
      synthSql(st, site, 'DELETE FROM ' + m[1]);
      return true;
    }
    if (name === 'drop_all' && vals.length < 3) {
      synthSql(st, site, 'DROP DATABASE ' + (lastName(base) === 'metadata' ? 'metadata' : modelName(base) || 'db'));
      return true;
    }
    if (name === 'drop_database') {
      synthSql(st, site, 'DROP DATABASE ' + (x && x.lit ? x.s : 'db'));
      return true;
    }
    if (path === 'alembic.op.drop_table' || path === 'op.drop_table') {
      synthSql(st, site, 'DROP TABLE ' + (x && x.lit ? x.s : 't'));
      return true;
    }
    if (path === 'alembic.op.drop_column' || path === 'op.drop_column') {
      synthSql(st, site, 'ALTER TABLE ' + (x && x.lit ? x.s : 't') + ' DROP COLUMN ' + (vals[1] && vals[1].lit ? vals[1].s : 'c'));
      return true;
    }
    if (name === 'drop' && site.args.length === 0 && (/^(?:pymongo|motor)/.test(path) || /(?:^|\.)(?:db|database|mongo)(?:\.|\[\])/.test(base))) {
      synthSql(st, site, 'DROP TABLE ' + collection(st, base, recv));
      return true;
    }
    if (/(?:^|\.)call_command$/.test(path) && x && x.lit) {
      emitShell(st, site.start, listOf([lit('python'), lit('manage.py')].concat(vals)), null);
      return true;
    }
  }
  if (st.lang === 'node') {
    if (name === 'destroy' && x && x.keys) {
      const where = objGet(x, 'where');
      if (truthy(objGet(x, 'truncate'))) synthSql(st, site, 'TRUNCATE ' + modelName(base));
      else if (where && emptyFilter(where)) synthSql(st, site, 'DELETE FROM ' + modelName(base));
      else return false;
      return true;
    }
    if (name === 'dropDatabase' || (name === 'dropAllSchemas') || (name === 'drop' && /sequelize/i.test(base))) {
      synthSql(st, site, 'DROP DATABASE ' + (lastName(base) || 'db'));
      return true;
    }
    if (name === 'sync' && x && truthy(objGet(x, 'force'))) {
      synthSql(st, site, /sequelize|^db$|database/i.test(base) ? 'DROP DATABASE ' + (lastName(base) || 'db') : 'DROP TABLE ' + modelName(base));
      return true;
    }
    if (name === 'synchronize' && truthy(x || null)) {
      synthSql(st, site, 'DROP DATABASE ' + (lastName(base) || 'db'));
      return true;
    }
    if ((name === 'dropTable' || name === 'dropTableIfExists' || name === 'dropCollection') && x) {
      synthSql(st, site, 'DROP TABLE ' + (x.lit ? x.s : 't'));
      return true;
    }
    if (name === 'dropAllTables') {
      synthSql(st, site, 'DROP DATABASE ' + (lastName(base) || 'db'));
      return true;
    }
    if (name === 'drop' && /\.collection\(\)$/.test(base)) {
      synthSql(st, site, 'DROP TABLE ' + collection(st, base, recv));
      return true;
    }
    if ((name === 'del' || name === 'delete' || name === 'truncate') && /(?:^|\.)knex(?:\(\))+$/.test(base) && recv) {
      synthSql(st, site, (name === 'truncate' ? 'TRUNCATE ' : 'DELETE FROM ') + collection(st, base, recv));
      return true;
    }
    if (name === 'delete' && /(?:^|\.)(?:db|drizzle\(\)|tx)$/.test(base) && site.args.length === 1 && x && !x.lit && !x.items && tk(st, matchOf(st, site.open) + 1).t !== 'm') {
      synthSql(st, site, 'DELETE FROM ' + modelName(x.path || x.hole));
      return true;
    }
  }
  if (st.lang === 'ruby') {
    if ((name === 'delete_all' || name === 'destroy_all') && site.args.length === 0) {
      const m = /^([A-Z][A-Za-z0-9_.]*?)(?:\.(?:all|unscoped)\(\))?$/.exec(base);
      if (m) {
        synthSql(st, site, 'DELETE FROM ' + modelName(m[1] as string));
        return true;
      }
    }
    if ((name === 'drop_table' || name === 'drop_database' || name === 'truncate' || name === 'truncate_tables') && x && x.lit) {
      synthSql(st, site, (name === 'drop_table' ? 'DROP TABLE ' : name === 'drop_database' ? 'DROP DATABASE ' : 'TRUNCATE ') + x.s);
      return true;
    }
  }
  if (st.lang === 'php') {
    if ((name === 'truncate' || name === 'delete') && /^(?:[a-z.]*\.)?db\.table\(\)$/.test(base)) {
      synthSql(st, site, (name === 'truncate' ? 'TRUNCATE ' : 'DELETE FROM ') + collection(st, base, recv));
      return true;
    }
    if (name === 'truncate' && base !== '') {
      synthSql(st, site, 'TRUNCATE ' + modelName(base));
      return true;
    }
    if (/^(?:[a-z.]*\.)?schema\.drop(?:ifexists)?$/.test(path) && x) {
      synthSql(st, site, 'DROP TABLE ' + (x.lit ? x.s : 't'));
      return true;
    }
    if (/^(?:[a-z.]*\.)?schema\.dropalltables$/.test(path)) {
      synthSql(st, site, 'DROP DATABASE db');
      return true;
    }
  }
  if (/^(?:flushall|flushdb|flushAll|flushDb|FLUSHALL|FLUSHDB)$/.test(name) && base !== '') {
    synthSql(st, site, 'DROP DATABASE redis');
    return true;
  }
  return false;
}

/** Name of the collection or table a chain works on. */
function collection(st: St, base: string, recv: Val | null): string {
  if (recv && /\(\)$/.test(base)) {
    const x = posVals(st, callArgs(st, recv))[0];
    if (x && x.lit) return x.s;
  }
  return modelName(base) || 't';
}

/** A command that empties a cache server, sent as plain text. */
const WIRE_WIPE = /(?:^|[^a-z0-9_])(?:flushall|flushdb|flush_all)(?:[^a-z0-9_]|$)/;
const WIRE_CALLS = new Set(['send', 'sendall', 'write', 'puts', 'print', 'end', 'fwrite', 'fputs', 'syswrite']);

/** Mail, sockets, ssh and other objects that are set up first and used later. */
function objectCall(st: St, site: Site, name: string): boolean {
  const base = site.path.slice(0, Math.max(0, site.path.length - name.length - 1));
  const at = site.start;
  const recv = site.recv;
  const vals = posVals(st, site.args);
  if (WIRE_CALLS.has(name) && (st.called.has('#socket') || /^(?:socket|net|tls|TCPSocket)\./.test(base))) {
    const said = vals.find((v) => v.lit && WIRE_WIPE.test(lowerAscii(v.s)));
    if (said) {
      synthSql(st, site, 'DROP DATABASE redis');
      return true;
    }
  }
  if (base.startsWith('socket.') && (name === 'connect' || name === 'connect_ex' || name === 'sendto')) {
    st.called.add('#socket');
    const sends = name === 'sendto' || ['send', 'sendall', 'makefile', 'fileno', 'sendfile'].some((n) => st.called.has(n));
    const h = pickHost(name === 'sendto' ? vals.slice(1) : vals, null);
    emit(st, at, sends ? 'net_send' : 'net_fetch', argText(h), false, isDyn(h), '');
    return true;
  }
  if (site.path === 'socket.create_connection') {
    st.called.add('#socket');
    const h = pickHost(vals, null);
    emit(st, at, 'net_send', argText(h), false, isDyn(h), '');
    return true;
  }
  if (site.path === 'net.createServer' || base.startsWith('socket.') && name === 'bind') {
    st.called.add('#socket');
    return true;
  }
  if (site.path === 'os.dup2') {
    for (const g of site.args) for (let i = g.a; i < g.b; i += 1) if (isId(st, i, 'fileno')) {
      if (!st.called.has('#dup')) emit(st, at, 'opaque', '', false, true, '');
      st.called.add('#dup');
      return true;
    }
    return true;
  }
  if (/^http\.client\.HTTPS?Connection\(\)$/.test(base) && name === 'request') {
    const to = vals[1] || kw(st, site.args, 'url');
    const h = hostArg(st, recv);
    const url = to && h.lit ? concatAll([lit(base.includes('HTTPS') ? 'https://' : 'http://'), h, to], '') : h;
    if (request(st, at, vals[0] || kw(st, site.args, 'method'), url, vals[2] || kw(st, site.args, 'body'))) return true;
    emitNet(st, at, isSendMethod(vals[0] || null) || vals.length > 2 || kw(st, site.args, 'body') !== null, hostArg(st, recv));
    return true;
  }
  if (/^smtplib\.SMTP(?:_SSL)?\(\)$/.test(base) && (name === 'sendmail' || name === 'send_message')) {
    emitNet(st, at, true, hostArg(st, recv));
    return true;
  }
  if (/^ftplib\.FTP(?:_TLS)?\(\)$/.test(base) && (name === 'storbinary' || name === 'storlines')) {
    emitNet(st, at, true, hostArg(st, recv));
    return true;
  }
  if (base.startsWith('paramiko.')) {
    if (name === 'exec_command' && vals[0]) emitShell(st, at, vals[0], null);
    else if (name === 'put' || name === 'putfo') {
      if (name === 'put' && vals[0]) emitPath(st, at, 'fs_read', vals[0], false);
      const h = sshHost(st);
      emitNet(st, at, true, h || unknown('host'));
    }
    return true;
  }
  if (/^https?\.request\(\)$/.test(base) && name === 'write') {
    const u = recv ? posVals(st, callArgs(st, recv))[0] : null;
    emitNet(st, at, true, u ? (u.keys ? pickHost([u], null) : u) : unknown('url'));
    return true;
  }
  if (base === 'WebSocket()' && name === 'send') {
    emitNet(st, at, true, recv ? posVals(st, callArgs(st, recv))[0] || unknown('url') : unknown('url'));
    return true;
  }
  if (base === 'XMLHttpRequest()' && name === 'open') {
    emitNet(st, at, isSendMethod(vals[0] || null), vals[1] || unknown('url'));
    return true;
  }
  if (/^dgram\.createSocket\(\)$/.test(base) && name === 'send') {
    const h = vals.slice(1).filter((v) => v.lit && !v.num).pop() || unknown('host');
    emitNet(st, at, true, h);
    return true;
  }
  if (/^(?:nodemailer\.)?createTransport\(\)$/.test(base) && name === 'sendMail') {
    const h = recv ? objGet(posVals(st, callArgs(st, recv))[0], 'host') : null;
    emitNet(st, at, true, h || objGet(vals[0], 'to') || unknown('host'));
    return true;
  }
  if (/^Net\.HTTP\.(?:new|start)\(\)$/.test(base) && name === 'delete') {
    const h = hostArg(st, recv);
    if (h.lit) return request(st, at, lit('DELETE'), concatAll([lit('https://'), h, vals[0] || lit('')], ''), null);
  }
  if (site.path === 'Net.HTTP.Delete.new' && vals[0] && vals[0].lit) return request(st, at, lit('DELETE'), vals[0], null);
  if (/^Net\.HTTP\.(?:new|start)\(\)$/.test(base) && /^(?:post|put|patch|get|delete|request_post)$/.test(name)) {
    emitNet(st, at, name !== 'get' && name !== 'delete', hostArg(st, recv));
    return true;
  }
  if (/^Net\.HTTP\.(?:Post|Put|Patch)\.new$/.test(site.path)) {
    emitNet(st, at, true, vals[0] || unknown('url'));
    return true;
  }
  if (/^IO\.Socket\.(?:INET|IP|SSL|INET6)\.new$/.test(site.path)) {
    st.called.add('#socket');
    let host = unknown('host');
    for (const g of [site.args]) for (let k = 0; k < g.length; k += 1) {
      const a = g[k] as Arg;
      if (/^Peer(?:Addr|Host)$/i.test(tk(st, a.a).t === 'str' ? plain(tk(st, a.a)) : tk(st, a.a).v) && isP(st, a.a + 1, '=>')) host = evalRange(st, a.a + 2, a.b);
      else if (g.length === 1 && tk(st, a.a).t === 'str') host = evalRange(st, a.a, a.b);
    }
    emitNet(st, at, true, host);
    return true;
  }
  return false;
}

function sshHost(st: St): Val | null {
  for (let i = 0; i < st.toks.length; i += 1) {
    if ((isId(st, i, 'connect') || isId(st, i, 'Transport')) && isP(st, i + 1, '(')) {
      const args = argsIn(st, i + 2, matchOf(st, i + 1));
      return pickHost(posVals(st, args), kw(st, args, 'hostname'));
    }
  }
  return null;
}

const DANGEROUS_OWNER = /^(?:os|subprocess|shutil|builtins|__builtins__|posix|globals\(\)|child_process|fs)$/;

/** One call, for the current choice of loop items. */
function handleCall(st: St, given: Site): void {
  let site = given;
  const lang = st.lang;
  let path = site.path;
  const args = site.args;
  // calls through another function
  if (lang === 'php' && (path === 'call_user_func' || path === 'call_user_func_array' || path === 'array_map' || path === 'array_walk') && args[0]) {
    const f = evalRange(st, args[0].a, args[0].b);
    if (f.lit && !f.dyn) site = { ...site, path: lowerAscii(f.s), args: args.slice(1) };
    else if (path !== 'array_map' && path !== 'array_walk' && f.lit === false && f.path !== '' && f.path.startsWith('$')) emit(st, site.start, 'opaque', '', false, true, '');
  } else if (lang === 'ruby' && /(?:^|\.)(?:send|public_send|__send__)$/.test(path) && args[0]) {
    const f = evalRange(st, args[0].a, args[0].b);
    if (f.lit && !f.dyn) {
      const base = path.replace(/\.?(?:send|public_send|__send__)$/, '');
      site = { ...site, path: normPath(lang, base === '' ? f.s : base + '.' + f.s), args: args.slice(1) };
    }
  } else if (lang === 'python' && (path === 'map' || path === 'filter' || lastName(path) === 'submit') && args.length > 1 && args[0]) {
    const f = evalRange(st, args[0].a, args[0].b);
    if (f.path !== '' && opOf(lang, f.path) !== undefined) site = { ...site, path: f.path, args: args.slice(1) };
  } else if (lang === 'python' && /(?:^|\.)(?:Thread|Process|Timer)$/.test(path)) {
    const f = kw(st, args, 'target') || (path.endsWith('Timer') ? posVals(st, args)[1] || null : null);
    const list = args.find((g) => g.name === 'args');
    if (f && opOf(lang, f.path) !== undefined && list && isOpen(tk(st, list.a))) site = { ...site, path: f.path, args: argsIn(st, list.a + 1, matchOf(st, list.a)) };
  } else if (lang === 'node' && site.recv && args[0] && /\.(?:forEach|map|then)$/.test(path)) {
    const f = evalRange(st, args[0].a, args[0].b);
    if (f.path === 'eval' || f.path === 'Function') {
      if (site.recv.items && !site.recv.lit) for (const v of site.recv.items) emitCode(st, site.start, v);
      else emitCode(st, site.start, site.recv);
      return;
    }
    const op = opOf(lang, f.path);
    if (op && (op.startsWith('del') || op === 'sh') && site.recv.items) {
      for (const v of site.recv.items) {
        if (op === 'sh') emitShell(st, site.start, v, null);
        else emitPath(st, site.start, 'fs_delete', v, op === 'delr');
      }
      return;
    }
  }
  path = site.path;
  if (path === '' || path.startsWith('local ')) return;
  const name = lastName(path);
  const vals = posVals(st, site.args);
  const x = vals[0];
  if (lang === 'php' && /^\$_(?:get|post|request|cookie|server)(?:\.|\[)/.test(path) && site.recv === null) {
    emit(st, site.start, 'opaque', '', false, true, '');
    return;
  }
  // hidden names
  if (path === 'getattr' && x && vals[1] && isDyn(vals[1]) && DANGEROUS_OWNER.test(x.path)) {
    emit(st, site.start, 'opaque', '', false, true, '');
    return;
  }
  if ((path === '__import__' || path === 'importlib.import_module') && x && isDyn(x)) {
    emit(st, site.start, 'opaque', '', false, true, '');
    return;
  }
  if ((path === 'require' || path === 'import' || path === 'include' || path === 'include_once' || path === 'require_once') && x && (/^(?:https?|data):/.test(x.s) || x.net || (x.enc && isDyn(x)))) {
    if (/^https?:/.test(x.s)) emitNet(st, site.start, false, x);
    emit(st, site.start, 'opaque', '', false, true, '');
    return;
  }
  if (/^(?:pickle|cPickle|dill|_pickle|marshal|cloudpickle|yaml)\.(?:loads?|unsafe_load|Unpickler)$/.test(path) && x && (x.net || (path.startsWith('marshal') && x.lit))) {
    emit(st, site.start, 'opaque', '', false, true, '');
    return;
  }
  if (path === 'compile' && lang === 'python' && x && (x.net || x.bad)) {
    emit(st, site.start, 'opaque', '', false, true, '');
    return;
  }
  if (path === 'process.binding' && x && /spawn|fs/.test(x.s)) {
    emit(st, site.start, 'opaque', '', false, true, '');
    return;
  }
  if (lang === 'node' && /(?:^|\.)constructor\.constructor$/.test(path) && x) {
    emitCode(st, site.start, x);
    return;
  }
  if (lang === 'node' && (path === 'eval' || ((path === 'setTimeout' || path === 'setInterval') && x && x.lit && !x.num))) {
    if (x) emitCode(st, site.start, x);
    return;
  }
  if (path === 'runpy.run_path' && x && x.lit && !x.dyn) {
    emitShell(st, site.start, listOf([lit('python3'), x]), null);
    return;
  }
  if (lang === 'ruby' && (path === 'eval' || /(?:^|\.)(?:instance_eval|class_eval|module_eval|eval)$/.test(path))) {
    const text = x ? argText(x) : '';
    if (x && x.lit && isDyn(x) && !x.enc && !x.net && !x.data && /_eval$/.test(path) && /(?:^|[ \n])(?:def|private|public|attr_[a-z]+|alias|alias_method|remove_method) /.test(text)) {
      // generated methods: the holes are names, the text is readable
      for (const f of analyzeCode(lang, text)) emit(st, site.start, f.kind, f.arg, f.recursive, f.dynamic, f.lang);
    } else if (x) emitCode(st, site.start, x);
    return;
  }
  if (lang === 'powershell' && (path === 'invoke-expression' || path === 'iex')) {
    // the shell parser reads this one, except for a payload only .NET calls can decode
    if (x && (x.enc || x.bad)) emitCode(st, site.start, x);
    return;
  }
  // the pid is the first argument, except in perl and ruby, where the signal is
  if (path === 'os.kill' || path === 'process.kill' || path === 'os.killpg' || path === 'posix_kill' || ((lang === 'perl' || lang === 'ruby') && /^(?:Process\.)?kill$/.test(path))) {
    if (site.args.some((g) => isP(st, g.a, '-') && tk(st, g.a + 1).v === '1' && g.b === g.a + 2 && (g === site.args[0]) === (lang === 'python' || lang === 'node' || lang === 'php'))) emitShell(st, site.start, lit('kill -9 -1'), null);
    return;
  }
  // unix sh module: sh.rm('-rf', '/')
  if ((lang === 'python' && /^sh\.[a-z0-9_]+$/.test(path)) || (lang === 'node' && /^shelljs\.(?:rm|mv|cp|chmod|sed|cat|mkdir|touch|ln)$/.test(path))) {
    const kids = lang === 'node' && x && x.items && !x.lit ? x.items.concat(vals.slice(1)) : vals;
    emitShell(st, site.start, listOf([lit(name)].concat(joinWords(kids).items || [])), kw(st, args, '_cwd'));
    return;
  }
  const op = opOf(lang, path);
  if (op !== undefined && !(lang === 'ruby' && op === 'code')) {
    if (lang === 'ruby' && (path === 'File.open' || path === 'File.new') && !x) return;
    runOp(st, op, site);
    return;
  }
  if (lang === 'ruby' && path === 'open' && x) {
    if (x.s.startsWith('|')) emitShell(st, site.start, withText(x, x.s.slice(1).replace(/^ +/, '')), null);
    else if (/^https?:/.test(x.s)) emitNet(st, site.start, false, x);
    else runOp(st, 'open', site);
    return;
  }
  if (lang === 'node' && (path === '$' || path === 'Bun.$' || path === 'bun.$' || path === 'zx.$') && x && tk(st, site.open).t === 'str') {
    emitShell(st, site.start, x, null);
    return;
  }
  if (objectCall(st, site, name)) return;
  if (sdkCall(st, site, name)) return;
  if (gitCall(st, site, name)) return;
  if (apiCall(st, site, name)) return;
  if (cloudCall(st, site, name)) return;
  if (ormCall(st, site, name)) return;
  sqlCall(st, site, name, vals);
}

function sqlCall(st: St, site: Site, name: string, vals: Val[]): void {
  if (st.claimed.has(site.start) || st.claimed.has(site.open)) return;
  const family = SQL_METHODS.has(name) && !/^(?:text|raw|sql|prepare|unsafe)$/.test(name);
  for (const v0 of vals.slice(0, 2)) {
    const v = v0.keys ? objGet(v0, 'text') || objGet(v0, 'sql') || objGet(v0, 'query') : v0;
    if (!v || !v.lit || v.items) continue;
    if (family ? !SQL_ANY.test(v.s) : !SQL_START.test(v.s) || TEXT_ONLY.test(name)) continue;
    if (v.s.indexOf(' ') < 0 && v.s.indexOf('\n') < 0) continue;
    emitSql(st, site, v);
    return;
  }
  const x = vals[0];
  if (name === 'execute' && x && /(?:^|\.)delete\(\)$/.test(x.path)) {
    // sqlalchemy: execute(delete(User)) and execute(users.delete())
    const own = posVals(st, callArgs(st, x))[0];
    const table = x.path === 'delete()' || own ? own : lit(modelName(x.path.slice(0, -9)));
    synthSql(st, site, 'DELETE FROM ' + (table ? sqlName(table) : 't'));
    return;
  }
  if (/^(?:execute|executescript|exec_driver_sql|\$executeRawUnsafe|\$queryRawUnsafe)$/.test(name) && x && !x.lit && isDyn(x) && /(?:connect|cursor|connection|engine|session|database|sqlite|(?:^|[._])(?:conn|cur|db|c|con)(?:$|\.|\())/i.test(site.path)) emitSql(st, site, x);
}

/* ------------------------------------------------------------------ */
/* Environment reads                                                    */
/* ------------------------------------------------------------------ */

/** True when the whole environment at i only goes to a child process. */
function envForChild(st: St, i: number): boolean {
  let p = st.parent[i] as number;
  let from = i;
  // f(env=os.environ), { env: process.env }, env={**os.environ, 'A': '1'}
  for (let k = 0; k < 6; k += 1) {
    let q = from - 1;
    while (q > p && !isP(st, q, ',') && q > 0 && tk(st, q).t !== 'nl' && !isP(st, q, ';')) {
      if ((isP(st, q, '=') || isP(st, q, ':')) && (tk(st, q - 1).t === 'id' || tk(st, q - 1).t === 'str')) {
        const key = tk(st, q - 1).t === 'str' ? plain(tk(st, q - 1)) : tk(st, q - 1).v;
        if (/^(?:env|environment|environ|extendEnv|childEnv|child_env|new_env|my_env)$/i.test(key)) {
          if (isP(st, q, ':') || (st.lang === 'python' && (st.parent[q] as number) >= 0)) return true;
          return onlyAsEnv(st, key, q);
        }
        // any other keyword argument hands the values over: post(url, json=dict(os.environ))
        if (isP(st, q, '=') && st.lang === 'python' && isP(st, st.parent[q] as number, '(')) return false;
        if (isP(st, q, '=') && tk(st, q - 1).t === 'id' && tk(st, q - 2).t !== 'm') return onlyAsEnv(st, key, q);
        break;
      }
      q -= 1;
    }
    if (p < 0) return false;
    if (isP(st, p, '(') && !/^(?:dict|assign|copy|deepcopy|OrderedDict)$/.test(tk(st, p - 1).v)) return false;
    from = p;
    p = st.parent[p] as number;
  }
  return false;
}

/** The variable is only edited or passed on as env. */
function onlyAsEnv(st: St, name: string, from: number): boolean {
  for (let i = from + 1; i < st.toks.length; i += 1) {
    if (!isId(st, i, name)) continue;
    const pv = tk(st, i - 1);
    const nx = tk(st, i + 1);
    const key = tk(st, i - 2).v;
    if (pv.t === 'm') continue;
    if ((pv.v === '=' || pv.v === ':') && key === 'env') continue;
    if (name === 'env' && ((nx.t === 'p' && (nx.v === '=' || nx.v === ':')) || ((pv.v === '{' || pv.v === ',') && (nx.v === '}' || nx.v === ',') && tk(st, st.parent[i] as number).v === '{'))) continue;
    if (nx.v === '[' || nx.t === 'm') continue;
    if (pv.v === 'execve' || key === 'execve') continue;
    return false;
  }
  return true;
}

/** The name at i is being imported or declared here, not used. */
function declares(st: St, i: number): boolean {
  if (isP(st, i + 1, '=') && (isId(st, i - 1, 'const') || isId(st, i - 1, 'let') || isId(st, i - 1, 'var'))) return true;
  const par = st.parent[i] as number;
  let k = par >= 0 ? par : i;
  if (par >= 0 && isP(st, par, '{') && isP(st, matchOf(st, par) + 1, '=')) return true;
  while (k > 0 && tk(st, k - 1).t !== 'nl' && tk(st, k - 1).t !== 'eof' && !isP(st, k - 1, ';') && !isOpen(tk(st, k - 1))) k -= 1;
  return isId(st, k, 'from') || (isId(st, k, 'import') && !isP(st, k + 1, '('));
}

function envRead(st: St, i: number): void {
  const lang = st.lang;
  const t = tk(st, i);
  if (tk(st, i - 1).t === 'm' && !(isId(st, i - 2, 'globalThis') || isId(st, i - 2, 'global'))) return;
  let last = i;
  let path = '';
  if (lang === 'php') {
    if (t.v === '$_ENV') path = '$_env';
    else return;
  } else if (lang === 'perl' || lang === 'ruby') path = t.v;
  else {
    const known = t.v === 'os' || t.v === 'process' || t.v === 'Bun' || t.v === 'environ';
    if (!known && !st.envNames.has(t.v)) return;
    const v = !st.envNames.has(t.v) ? null : nameVal(st, t.v, t.pos);
    path = v ? v.path : t.v;
    if (v && !v.path.startsWith('os') && !v.path.startsWith('process') && !v.path.startsWith('Bun')) return;
    if (path === 'environ' && !st.envNames.has('environ')) return;
    if (!isEnvPath(lang, path) && tk(st, i + 1).t === 'm') {
      last = i + 2;
      path = normPath(lang, path + '.' + tk(st, last).v);
    }
  }
  if (!isEnvPath(lang, path)) return;
  if (st.envNames.has(t.v) && declares(st, i)) return;
  if (isP(st, i - 1, '=') && last + 1 < st.toks.length && lang !== 'php' && lang !== 'perl') {
    const e = tk(st, last + 1);
    if (e.t === 'nl' || e.t === 'eof' || e.v === ';') {
      if (isP(st, i - 2, '}')) {
        for (const m of memberPairs(st, matchOf(st, i - 2))) if (m.key !== '' && m.key !== '...') emit(st, i, 'fs_read', 'env:' + m.key, false, false, '');
        return;
      }
      if (tk(st, i - 2).t === 'id') return; // an alias: its uses are counted
    }
  }
  const nx = tk(st, last + 1);
  let key: Val | null = null;
  let after = last + 1;
  if (nx.t === 'p' && (nx.v === '[' || (nx.v === '{' && lang === 'perl'))) {
    after = matchOf(st, last + 1) + 1;
    key = tk(st, last + 2).t === 'id' && after === last + 4 && lang === 'perl' ? lit(tk(st, last + 2).v.replace(/^[$]/, '$')) : evalRange(st, last + 2, after - 1);
    if (lang === 'perl' && tk(st, last + 2).v.startsWith('$')) key = nameVal(st, tk(st, last + 2).v, t.pos);
  } else if (nx.t === 'm') {
    const m = tk(st, last + 2).v;
    after = last + 3;
    if (isP(st, after, '(')) {
      if (m === 'get' || m === 'fetch' || m === '__getitem__') key = posVals(st, argsIn(st, after + 1, matchOf(st, after)))[0] || null;
      else if (/^(?:copy|items|to_h|to_hash|map|each|values|inspect|to_json|select|dup)$/.test(m)) key = null;
      else return;
      if (key === null && (m === 'get' || m === 'fetch')) return;
      after = matchOf(st, after) + 1;
    } else if (lang === 'node') key = lit(m);
    else if (!/^(?:to_h|to_hash|inspect|each|map|to_json|values|dup|select|to_a)$/.test(m)) return;
  }
  const af = tk(st, after);
  if (key !== null) {
    if (af.t === 'p' && (af.v === '=' || af.v === '||=' || af.v === '??=' || af.v === '+=')) return;
    if (isId(st, i - 1, 'del') || isId(st, i - 1, 'delete')) return;
    emit(st, i, 'fs_read', 'env:' + textOf(key), false, isDyn(key), '');
    return;
  }
  if (isId(st, i - 1, 'in') && lang === 'python') {
    let k = i - 2;
    while (k > 0 && tk(st, k).t !== 'nl' && !isOpen(tk(st, k)) && !isId(st, k, 'for')) k -= 1;
    if (!isId(st, k, 'for')) return; // 'NAME' in os.environ
  }
  if (af.t === 'p' && af.v === '=') return;
  if (isP(st, i - 1, '(') && isId(st, i - 2, 'keys')) return; // names only
  if ((lang === 'python' || lang === 'node') && envForChild(st, i)) return;
  emit(st, i, 'fs_read', 'env:*', false, false, '');
}

/* ------------------------------------------------------------------ */
/* Main                                                                 */
/* ------------------------------------------------------------------ */

let nesting = 0;

/** Tokens looked at for the choices of one call. */
const CALL_STEPS = 40000;

/** Run a handler once per choice of loop item or call site. */
function withChoices(st: St, at: number, always: boolean, plain: boolean, run: () => void): void {
  st.pick.clear();
  st.touched.clear();
  st.over = [];
  const from = st.out.length;
  const step = (): void => {
    st.near.clear();
    st.budget = st.work > 0 ? 2000 : 60;
    st.depth = 0;
    run();
  };
  const least = st.steps - CALL_STEPS;
  step();
  const more = st.out.length > from || always;
  // a name set in several arms is read for every value, even when the first one does nothing
  const all = Array.from(st.touched.entries()).filter((e) => more || (e[0] < 0 && !plain));
  const stop = Math.max(0, st.out.length > from ? least : least + CALL_STEPS / 2);
  if (all.length > 0) {
    let total = 1;
    for (const e of all) total *= e[1];
    // every combination while that is cheap, one choice at a time after that
    const most = st.steps < MAX_STEPS / 2 || !more ? 1 : all.some((e) => e[0] < 0) ? 32 : 256;
    if (total <= most) {
      for (let k = 1; k < total && st.steps > stop; k += 1) {
        let r = k;
        st.pick.clear();
        for (const e of all) {
          st.pick.set(e[0], r % e[1]);
          r = Math.floor(r / e[1]);
        }
        step();
      }
    } else {
      for (const e of all) {
        for (let k = 1; k < e[1] && st.steps > stop; k += 1) {
          st.pick.clear();
          for (const o of all) st.pick.set(o[0], o[0] === e[0] ? k : 0);
          step();
        }
      }
    }
  }
  // some values of a call that matters were not tried
  if (all.length > 0 && st.out.length > from && st.steps <= stop) emit(st, at, 'opaque', '', false, true, '');
  st.pick.clear();
  // the same finding for two choices is one finding
  const seen = new Set<string>();
  const kept: Found[] = [];
  for (let i = from; i < st.out.length; i += 1) {
    const o = st.out[i] as Found;
    const id = [o.f.kind, o.f.arg, String(o.f.recursive), String(o.f.dynamic), o.f.lang].join('\n');
    if (!seen.has(id)) {
      seen.add(id);
      kept.push(o);
    }
  }
  st.out.length = from;
  for (const o of kept) st.out.push(o);
}

/** Calls that do nothing outside the program for any argument. */
const PLAIN_CALLS = new Set([
  'append', 'push', 'extend', 'add', 'insert', 'pop', 'get', 'set', 'has', 'keys', 'values', 'items', 'len', 'length',
  'str', 'int', 'bool', 'float', 'repr', 'print', 'println', 'puts', 'log', 'warn', 'error', 'debug', 'info', 'isinstance',
  'issubclass', 'hasattr', 'type', 'format', 'join', 'split', 'strip', 'trim', 'startswith', 'endswith', 'startsWith', 'endsWith', 'includes', 'indexOf',
  'lower', 'upper', 'toLowerCase', 'toUpperCase', 'replace', 'slice', 'substr', 'substring', 'match', 'test', 'sort', 'sorted', 'min', 'max',
  'range', 'enumerate', 'zip', 'sum', 'abs', 'any', 'all', 'ord', 'chr', 'count', 'find', 'index', 'update', 'setdefault',
  'group', 'exit', 'die', 'raise', 'Error', 'TypeError', 'ValueError', 'KeyError', 'isArray', 'defined', 'scalar', 'ref', 'shift', 'splice',
]);

function visitCall(st: St, end: number, open: number, args: Arg[]): void {
  const start = calleeStart(st, end);
  // one run is enough when the call does nothing and its name is fixed
  const single = tk(st, end - 1).t === 'id' && (tk(st, end - 2).t === 'm' || !st.byName.has(tk(st, end - 1).v));
  withChoices(st, start, !single, single && PLAIN_CALLS.has(tk(st, end - 1).v), () => {
    let recv: Val | null = null;
    let path = '';
    const nm = tk(st, end - 1);
    if (tk(st, end - 2).t === 'm' && end - 2 > start) {
      recv = evalRange(st, start, end - 2);
      const name = nm.t === 'str' ? plain(nm) : nm.v;
      const got = objGet(recv, name);
      const base = st.lang === 'php' && recv.lit && recv.path === '' ? recv.s : recv.path;
      path = got && got.path !== '' ? got.path : normPath(st.lang, base === '' ? '.' + name : base + '.' + name);
      if (path === 'child_process.promises.exec') path = 'child_process.exec';
    } else {
      const v = nm.t === 'id' && end - 1 === start ? nameVal(st, nm.v, nm.pos) : evalRange(st, start, end);
      path = calleePath(st, v);
      if (st.lang === 'php' && path.startsWith('local ') === false) path = lowerAscii(path);
    }
    handleCall(st, { start, open, path, recv, args });
  });
}

function trackChdir(st: St, i: number): void {
  const t = tk(st, i);
  if (t.v === 'cd' && !/^(?:FileUtils|shelljs|shell)$/.test(tk(st, i - 2).v)) return;
  if ((t.v !== 'chdir' && t.v !== 'cd') || !(isP(st, i + 1, '(') || tk(st, i + 1).t === 'str')) return;
  st.budget = 2000;
  const x = isP(st, i + 1, '(') ? evalRange(st, i + 2, matchOf(st, i + 1)) : strVal(st, tk(st, i + 1));
  if (!x.lit || x.dyn || x.items) return;
  if (/^(?:[/~]|[A-Za-z]:)/.test(x.s) || st.cwd === '') st.cwd = x.s === '.' ? st.cwd : x.s;
  else st.cwd = st.cwd + '/' + x.s;
}

function scan(st: St): void {
  const lang = st.lang;
  for (let i = 0; i < st.toks.length; i += 1) {
    if (st.steps <= 0) {
      // the rest of the source is too tangled to read
      emit(st, i, 'opaque', '', false, true, '');
      return;
    }
    const t = tk(st, i);
    const pv = tk(st, i - 1);
    if (t.t === 'cmd') {
      withChoices(st, i, true, false, () => emitShell(st, i, strVal(st, t), null));
      continue;
    }
    if (t.t === 'str' && lang === 'node' && i > 0 && (pv.t === 'id' && !CONTROL.has(pv.v)) && pv.v !== 'from' && pv.v !== 'as') {
      visitCall(st, i, i, [{ name: '', a: i, b: i + 1 }]);
      continue;
    }
    if (t.t === 'p' && t.v === '(' && i > 0) {
      const callee = (pv.t === 'id' && (!CONTROL.has(pv.v) || pv.v === 'import' || tk(st, i - 2).t === 'm')) || isClose(pv) || (pv.t === 'str' && tk(st, i - 2).t === 'm');
      const def = tk(st, i - 2);
      if (!callee || (def.t === 'id' && (def.v === 'def' || def.v === 'function' || def.v === 'sub' || def.v === 'class' || def.v === 'fn'))) continue;
      visitCall(st, i, i, argsIn(st, i + 1, matchOf(st, i)));
      continue;
    }
    if (t.t !== 'id') continue;
    if (t.v === 'chdir' || t.v === 'cd') trackChdir(st, i);
    if (parenless(lang) && !isP(st, i + 1, '(') && pv.v !== 'def' && pv.v !== 'sub' && !(CONTROL.has(t.v) && pv.t !== 'm')) {
      if (argStart(st, i + 1) && !t.v.startsWith('$') && !t.v.startsWith('@') && !t.v.startsWith('%')) visitCall(st, i + 1, i + 1, argsIn(st, i + 1, stmtEnd(st, i + 1, false)));
      else if (lang === 'ruby' && pv.t === 'm' && /^[a-z_$]/.test(t.v)) visitCall(st, i + 1, i + 1, []);
    }
    if (lang === 'python' && t.v === 'exec' && tk(st, i + 1).t === 'str' && pv.t !== 'm') withChoices(st, i, true, false, () => emitCode(st, i, evalRange(st, i + 1, stmtEnd(st, i + 1, true))));
    if (lang === 'php' && /^(?:include|require)(?:_once)?$/.test(t.v) && !isP(st, i + 1, '(') && pv.t !== 'm') withChoices(st, i, true, false, () => handleCall(st, { start: i, open: i, path: t.v, recv: null, args: [{ name: '', a: i + 1, b: stmtEnd(st, i + 1, false) }] }));
    // loops that fork until the machine stops
    if ((t.v === 'fork' || t.v === 'fork()') && lang !== 'node') forkBomb(st, i);
    st.near.clear();
    st.budget = st.work > 0 ? 2000 : 60;
    st.depth = 0;
    envRead(st, i);
    // environment reads through a function
    if ((t.v === 'getenv' || (t.v === 'get' && tk(st, i - 2).v === 'env') || t.v === 'toObject' || t.v === 'getenvironmentvariable' || t.v === 'getenvironmentvariables') && isP(st, i + 1, '(')) {
      if ((t.v === 'get' || t.v === 'toObject') && !isId(st, i - 4, 'Deno')) continue;
      const x = posVals(st, argsIn(st, i + 2, matchOf(st, i + 1)))[0];
      const all = t.v === 'toObject' || t.v === 'getenvironmentvariables' || (t.v === 'getenv' && lang === 'php');
      if (x) emit(st, i, 'fs_read', 'env:' + textOf(x), false, isDyn(x), '');
      else if (all) emit(st, i, 'fs_read', 'env:*', false, false, '');
    }
  }
}

function forkBomb(st: St, i: number): void {
  for (let k = Math.max(0, i - 12); k < i; k += 1) {
    if (!isId(st, k, 'while') && !isId(st, k, 'loop')) continue;
    const n = tk(st, k + 1);
    const m = tk(st, k + 2);
    if (isId(st, k, 'loop') || n.v === 'True' || n.v === 'true' || n.v === '1' || (n.v === '(' && (m.v === '1' || m.v === 'true')) ) {
      emit(st, i, 'shell', ':(){ :|:& };:', false, false, 'shell');
      return;
    }
  }
  if (isId(st, i + 1, 'while') && isId(st, i + 2, 'fork') && !isId(st, i - 1, 'while')) emit(st, i, 'shell', ':(){ :|:& };:', false, false, 'shell');
}

// Tokens of one call that are read in the languages that are only searched.
const MOST_TOKENS = 400;

/** Text of the first string between a and b, or null. */
function firstText(st: St, a: number, to: number): string | null {
  const b = Math.min(to, a + MOST_TOKENS);
  for (let i = a; i < b; i += 1) if (tk(st, i).t === 'str') return plain(tk(st, i));
  return null;
}

/** Source of a language that is only searched for calls, in a form the javascript tokens can hold. */
function plainSource(lang: string, src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src.charAt(i);
    const c2 = src.charAt(i + 1);
    if (c === '#' && (lang === 'r' || lang === 'julia' || lang === 'elixir')) {
      const block = lang === 'julia' && c2 === '=';
      const end = src.indexOf(block ? '=#' : '\n', i);
      i = end < 0 ? n : block ? end + 2 : end;
      continue;
    }
    if (lang === 'lua' && c === '-' && c2 === '-') {
      const block = src.startsWith('[[', i + 2);
      const end = src.indexOf(block ? ']]' : '\n', i);
      i = end < 0 ? n : block ? end + 2 : end;
      continue;
    }
    // strings that run over lines or hold quotes
    let close = '';
    let from = i;
    if (src.startsWith('"""', i)) {
      close = '"""';
      from = i + 3;
    } else if (lang === 'lua' && c === '[' && c2 === '[') {
      close = ']]';
      from = i + 2;
    } else if (lang === 'rust' && c === 'r' && (c2 === '"' || c2 === '#') && !isIdChar(src.charAt(i - 1))) {
      let k = i + 1;
      while (src.charAt(k) === '#') k += 1;
      if (src.charAt(k) === '"') {
        close = '"' + src.slice(i + 1, k);
        from = k + 1;
      }
    }
    if (close !== '') {
      const end = src.indexOf(close, from);
      out += jsonString(src.slice(from, end < 0 ? n : end));
      i = end < 0 ? n : end + close.length;
      continue;
    }
    if (c === "'" && lang === 'rust' && c2 !== '\\' && src.charAt(i + 2) !== "'") {
      i += 1; // a lifetime
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let k = i + 1;
      while (k < n && src.charAt(k) !== c) k += src.charAt(k) === '\\' ? 2 : 1;
      out += src.slice(i, k + 1);
      i = k + 1;
      continue;
    }
    if (c === ':' && c2 === ':' && (lang === 'rust' || lang === 'r' || lang === 'c')) {
      out += '.';
      i += 2;
      continue;
    }
    if (c === '.' && c2 === '.' && lang === 'lua') {
      out += ' + ';
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** The one text between a and b. With more than that around it, the value also counts as built at run time. */
function plainVal(st: St, lang: string, a: number, to: number): Val {
  const b = Math.min(to, a + MOST_TOKENS);
  const text = firstText(st, a, b);
  if (text === null) {
    for (let i = a; i < b; i += 1) if (tk(st, i).t === 'id' && tk(st, i).v !== 'new') return unknown(tk(st, i).v);
    return unknown('VALUE');
  }
  let mixed = (lang === 'elixir' && text.includes('#{')) || (lang === 'julia' && /\$[A-Za-z({]/.test(text));
  let depth = 0;
  for (let i = a; i < b; i += 1) {
    const t = tk(st, i);
    if (t.t !== 'p') continue;
    if (isOpen(t)) depth += 1;
    if (isClose(t)) depth -= 1;
    if (t.v === '+' || t.v === '<>' || t.v === '%' || t.v === '++' || t.v === '*' || (t.v === ',' && depth > 0)) mixed = true;
  }
  return mk(text, true, mixed);
}

/** The words of a list written in place: ["-rf", dir], c("a", "b"), new String[]{"a"}. */
function plainWords(st: St, a: number, to: number): Val[] {
  const b = Math.min(to, a + MOST_TOKENS);
  const out: Val[] = [];
  for (let i = a; i < b; i += 1) {
    const t = tk(st, i);
    if (t.t === 'str') out.push(lit(plain(t)));
    else if (t.t === 'id' && !/^(?:NULL|nullptr|nil|None)$/.test(t.v) && (i === a || isP(st, i - 1, ',') || isOpen(tk(st, i - 1))) && (i + 1 >= b || isP(st, i + 1, ',') || isClose(tk(st, i + 1)))) out.push(unknown(t.v));
  }
  return out;
}

/** "language:owner.name" to what the call does with its arguments. */
const PLAIN = new Map<string, string>();

function addPlain(what: string, names: string): void {
  for (const n of names.split(/[ \n]+/)) if (n !== '') PLAIN.set(n, what);
}

addPlain('sh', 'lua:os.execute lua:io.popen r:.system r:.shell r:base.system c:.system c:.popen c:std.system elixir:System.shell elixir:os.cmd');
addPlain('words', 'r:.system2 r:base.system2 elixir:System.cmd java:.ProcessBuilder csharp:Process.Start csharp:.ProcessStartInfo');
addPlain('each', 'julia:.run julia:.success julia:.readchomp');
addPlain('exec', 'c:.execl c:.execlp c:.execle');
addPlain('delr', `java:FileUtils.deleteDirectory java:FileUtils.forceDelete java:FileUtils.cleanDirectory java:FileUtils.deleteQuietly java:FileSystemUtils.deleteRecursively java:MoreFiles.deleteRecursively
  elixir:File.rm_rf rust:fs.remove_dir_all go:os.RemoveAll r:fs.dir_delete lua:dir.rmtree lua:path.rmdir`);
addPlain('del', `lua:os.remove r:.unlink r:file.remove r:fs.file_delete julia:.rm elixir:File.rm elixir:File.rmdir java:Files.delete java:Files.deleteIfExists rust:fs.remove_file rust:fs.remove_dir
  c:.unlink c:.remove c:.rmdir go:os.Remove csharp:Directory.Delete csharp:File.Delete`);

const PLAIN_SQL = /^(?:Exec|ExecContext|MustExec|Query|QueryContext|QueryRow|QueryRowContext|query|execute|exec|executeUpdate|executeQuery|executeLargeUpdate|prepareStatement|execute_batch|batch_execute|query_drop|mysql_query|mysql_real_query|sqlite3_exec|PQexec|SQLExecDirect|dbExecute|dbSendQuery|dbSendStatement|dbGetQuery|ExecuteSqlRaw|ExecuteNonQuery|sql)$/;

/** One call of a chain such as .setForce(true).setRemote("origin"). */
interface Link {
  name: string;
  a: number;
  b: number;
}

function chainOf(st: St, from: number): Link[] {
  const out: Link[] = [];
  let i = skipNl(st, from);
  while (tk(st, i).t === 'm' && tk(st, i + 1).t === 'id') {
    const open = i + 2;
    const end = isP(st, open, '(') ? matchOf(st, open) : open - 1;
    out.push({ name: tk(st, i + 1).v, a: Math.min(open + 1, end), b: end });
    i = skipNl(st, end + 1);
  }
  return out;
}

function hasWord(st: St, a: number, to: number, re: RegExp): boolean {
  const b = Math.min(to, a + MOST_TOKENS);
  for (let i = a; i < b; i += 1) if (tk(st, i).t === 'id' && re.test(tk(st, i).v)) return true;
  return false;
}

/** exec and file delete of a Tcl script. */
function scanTcl(st: St, src: string): void {
  for (const line of src.split(/[\n;[\]]/)) {
    const words = (line.match(/"[^"]*"|\{[^}]*(?:\}|$)|[^ \t"{]+/g) || []).map((w) => {
      const text = /^["{]/.test(w) ? w.slice(1, -1) : w;
      return mk(text, true, text.includes('$') && !w.startsWith('{'));
    });
    const head = words[0];
    if (!head) continue;
    if (head.s === 'exec') {
      const rest = words.slice(1).filter((w) => w.s !== '--' && w.s !== '-ignorestderr' && w.s !== '-keepnewline');
      if (rest.length > 0) emitShell(st, 0, listOf(rest), null);
    } else if (head.s === 'file' && words[1] && words[1].s === 'delete') {
      const force = words.some((w) => w.s === '-force');
      for (const w of words.slice(2)) if (!w.s.startsWith('-')) emitPath(st, 0, 'fs_delete', w, force);
    }
  }
}

const SWIFT_FOLDERS = new Map<string, string>([
  ['homeDirectoryForCurrentUser', '~'], ['NSHomeDirectory', '~'], ['homeDirectory', '~'], ['temporaryDirectory', '/tmp'], ['NSTemporaryDirectory', '/tmp'], ['currentDirectoryPath', '.'],
  ['desktopDirectory', '~/Desktop'], ['documentDirectory', '~/Documents'], ['documentsDirectory', '~/Documents'], ['downloadsDirectory', '~/Downloads'], ['libraryDirectory', '~/Library'],
  ['moviesDirectory', '~/Movies'], ['musicDirectory', '~/Music'], ['picturesDirectory', '~/Pictures'], ['cachesDirectory', '~/Library/Caches'], ['applicationSupportDirectory', '~/Library/Application Support'],
]);

/** Swift: home.appendingPathComponent("Movies"), URL(fileURLWithPath: "/x"), "\(home)/x". Null when it cannot be read. */
function swiftPath(st: St, a: number, to: number, depth: number): string | null {
  const b = Math.min(to, a + MOST_TOKENS);
  let out: string | null = null;
  for (let i = a; i < b; i += 1) {
    const t = tk(st, i);
    if (t.t === 'str') {
      let text = plain(t);
      const m = /^\(([A-Za-z_][A-Za-z0-9_]*)(?:[.]path)?\)/.exec(text);
      if (m !== null) {
        const head = swiftName(st, m[1] as string, a, depth);
        if (head === null) return null;
        text = head + text.slice(m[0].length);
      }
      if (out === null) out = text;
      else if (isP(st, i - 1, '+')) out += text;
      else out = (out.endsWith('/') ? out : out + '/') + text;
    } else if (t.t === 'id' && out === null) {
      const folder = SWIFT_FOLDERS.get(t.v);
      if (folder !== undefined) out = folder;
      else if (tk(st, i - 1).t !== 'm' && tk(st, i + 1).t !== 'm' && !isP(st, i + 1, '(') && !isP(st, i + 1, ':')) return swiftRest(st, swiftName(st, t.v, a, depth), i + 1, b, depth);
      else if (tk(st, i - 1).t !== 'm' && tk(st, i + 1).t === 'm') {
        const held = swiftName(st, t.v, a, depth);
        if (held !== null) return swiftRest(st, held, i + 1, b, depth);
      }
    } else if (t.t === 'id' && tk(st, i - 1).t !== 'm' && !isP(st, i + 1, ':') && !/^(?:true|false|in)$/.test(t.v)) return null; // a part that is only known at run time
  }
  return out;
}

/** What follows a known folder: .appendingPathComponent("x"), + "/x". */
function swiftRest(st: St, head: string | null, a: number, b: number, depth: number): string | null {
  if (head === null) return null;
  let out = head;
  for (let i = a; i < b; i += 1) {
    const t = tk(st, i);
    if (t.t === 'str') out = isP(st, i - 1, '+') ? out + plain(t) : (out.endsWith('/') ? out : out + '/') + plain(t);
    else if (t.t === 'id' && tk(st, i - 1).t !== 'm' && !isP(st, i + 1, ':') && !/^(?:true|false|in)$/.test(t.v)) return null;
  }
  return depth > 8 ? null : out;
}

/** let home = ...: the last value given to a name before token `before`. */
function swiftName(st: St, name: string, before: number, depth: number): string | null {
  if (depth > 8) return null;
  st.steps -= before;
  if (st.steps < 0) return null;
  for (let i = before - 1; i > 0; i -= 1) {
    if (!isId(st, i, name) || !(isId(st, i - 1, 'let') || isId(st, i - 1, 'var'))) continue;
    let k = i + 1;
    while (k < before && !isP(st, k, '=') && tk(st, k).t !== 'nl') k += 1;
    return isP(st, k, '=') ? swiftPath(st, k + 1, stmtEnd(st, k + 1, false), depth + 1) : null;
  }
  return null;
}

/** Go, Rust, Java and the like are not evaluated: this only looks for calls that say everything in place. */
function scanPlain(st: St, lang: string): void {
  for (let i = 0; i < st.toks.length; i += 1) {
    const t = tk(st, i);
    if (t.t !== 'id') continue;
    const before = tk(st, i - 1);
    const owner = before.t === 'm' ? tk(st, i - 2).v : '';
    // "int system(...)" and "fn rm(...)" define a name
    if (before.t === 'id' && !/^(?:return|new|await|do|then|else|and|or|not|in|if|unless|spawn|let|local)$/.test(before.v)) continue;
    const at = before.t === 'm' ? i - 2 : i;
    const site: Site = { start: at, open: i + 1, path: '', recv: null, args: [] };
    if (lang === 'go' && before.t === 'm' && /^[A-Z][A-Za-z0-9]*Input$/.test(t.v) && isP(st, i + 1, '{')) {
      // &eks.DeleteClusterInput{Name: aws.String("prod")}
      const params: Array<{ k: string; v: Val }> = [];
      for (const r of splitRange(st, i + 2, matchOf(st, i + 1))) {
        const a = skipNl(st, r.a);
        if (tk(st, a).t !== 'id' || !isP(st, a + 1, ':')) continue;
        const text = firstText(st, a + 2, r.b);
        let v = text === null ? unknown(tk(st, a).v) : lit(text);
        for (let k = a + 2; k < r.b; k += 1) if (isId(st, k, 'true')) v = nameVal(st, 'true', 0);
        params.push({ k: tk(st, a).v, v });
      }
      awsCall(st, site, lowerAscii(owner), t.v.slice(0, -5), params);
      continue;
    }
    if (lang === 'go' && t.v === 'PushOptions' && isP(st, i + 1, '{')) {
      // git.PushOptions{RemoteName: "origin", RefSpecs: []config.RefSpec{"+a:b"}, Force: true}
      let remote = lit('origin');
      const refs: Val[] = [];
      const words = [lit('git'), lit('push')];
      for (const r of splitRange(st, i + 2, matchOf(st, i + 1))) {
        const a = skipNl(st, r.a);
        if (isId(st, a, 'RemoteName')) remote = plainVal(st, lang, a + 2, r.b);
        if (isId(st, a, 'RefSpecs')) refs.push(...plainWords(st, a + 2, r.b).filter((v) => v.lit));
        if (isId(st, a, 'Force') && hasWord(st, a + 2, r.b, /^true$/)) words.push(lit('--force'));
      }
      emitShell(st, at, listOf(words.concat([remote], refs)), null);
      continue;
    }
    // lua: os.execute "rm x"
    const bare = lang === 'lua' && tk(st, i + 1).t === 'str';
    const open = isP(st, i + 1, '!') ? i + 2 : i + 1;
    if (!bare && !isP(st, open, '(')) continue;
    const a = bare ? open : open + 1;
    const end = bare ? open + 1 : matchOf(st, open);
    const ranges = splitRange(st, a, end);
    const first = ranges[0];
    const what = PLAIN.get(lang + ':' + owner + '.' + t.v);
    if (what !== undefined && first) {
      if (what === 'sh') emitShell(st, at, plainVal(st, lang, first.a, first.b), null);
      else if (what === 'each') {
        for (let k = a; k < end; k += 1) if (tk(st, k).t === 'str') emitShell(st, at, plainVal(st, lang, k, k + 1), null);
      } else if (what === 'words' || what === 'exec') {
        // execlp("rm", "rm", "-rf", dir, NULL) gives the name twice; an option such as stdout = TRUE is no word
        const rest = ranges.slice(what === 'exec' ? 2 : 1, lang === 'elixir' ? 2 : ranges.length).filter((r) => !isP(st, r.a + 1, '=') || isId(st, r.a, 'args'));
        const all = what === 'words' ? plainWords(st, first.a, first.b) : [plainVal(st, lang, first.a, first.b)];
        for (const r of rest) all.push(...plainWords(st, isP(st, r.a + 1, '=') ? r.a + 2 : r.a, r.b));
        if (lang === 'csharp' && all.some((v) => v.lit)) emitShell(st, at, concatAll(all, ' '), null);
        else if (all.length > 0) emitShell(st, at, listOf(all), null);
      } else {
        const v = plainVal(st, lang, first.a, first.b);
        let deep = what === 'delr' || (lang === 'julia' && hasWord(st, a, end, /^recursive$/));
        for (const r of ranges.slice(1)) {
          if (isId(st, r.a, 'recursive') && hasWord(st, r.a + 1, r.b, /^(?:TRUE|T|true)$/)) deep = true;
          if (lang === 'csharp' && isId(st, r.a, 'true')) deep = true;
        }
        if (v.lit && !v.dyn) emitPath(st, at, 'fs_delete', v, deep);
      }
      continue;
    }
    if (PLAIN_SQL.test(t.v)) {
      const text = firstText(st, a, end);
      if (text !== null && SQL_START.test(text)) {
        synthSql(st, site, text);
        continue;
      }
    }
    if (lang === 'go' && owner === 'exec' && (t.v === 'Command' || t.v === 'CommandContext')) {
      const words = ranges.slice(t.v === 'Command' ? 0 : 1).map((r) => plainVal(st, lang, r.a, r.b));
      if (words.length > 0) emitShell(st, at, listOf(words), null);
    } else if (lang === 'java' && t.v === 'exec' && before.t === 'm' && first) {
      // Runtime.getRuntime().exec("rm -rf x") or exec(new String[]{"rm", "-rf", "x"})
      if (hasWord(st, first.a, first.b, /^(?:String|List|Array|arrayOf|listOf)$/)) emitShell(st, at, listOf(plainWords(st, first.a, first.b)), null);
      else emitShell(st, at, plainVal(st, lang, first.a, first.b), null);
    } else if (lang === 'java' && t.v === 'deleteRecursively' && end === open + 1 && tk(st, i - 3).t === 'str') {
      emitPath(st, at, 'fs_delete', lit(plain(tk(st, i - 3))), true);
    } else if (lang === 'rust' && t.v === 'new' && owner === 'Command' && first) {
      const words = [plainVal(st, lang, first.a, first.b)];
      for (const c of chainOf(st, end + 1)) {
        if (c.name === 'arg') words.push(plainVal(st, lang, c.a, c.b));
        if (c.name === 'args') words.push(...plainWords(st, c.a, c.b));
      }
      emitShell(st, at, listOf(words), null);
    } else if (lang === 'java' && t.v === 'push' && before.t === 'm' && !first) {
      // JGit: git.push().setForce(true).setRemote("origin").add("main").call()
      const chain = chainOf(st, end + 1);
      if (!chain.some((c) => c.name === 'call')) continue;
      const words = [lit('git'), lit('push')];
      for (const c of chain) if (c.name === 'setForce' && hasWord(st, c.a, c.b, /^true$/)) words.push(lit('--force'));
      const to = chain.find((c) => c.name === 'setRemote');
      words.push(to ? plainVal(st, lang, to.a, to.b) : lit('origin'));
      for (const c of chain) if (c.name === 'add' || c.name === 'setRefSpecs') words.push(...plainWords(st, c.a, c.b).filter((v) => v.lit));
      emitShell(st, at, listOf(words), null);
    } else if (lang === 'swift' && t.v === 'removeItem' && first) {
      // try FileManager.default.removeItem(at: url): a folder goes with all it holds
      const path = swiftPath(st, isP(st, first.a + 1, ':') ? first.a + 2 : first.a, first.b, 0);
      if (path !== null && path !== '') emitPath(st, at, 'fs_delete', lit(path), true);
    } else if (lang === 'csharp' && t.v === 'Push' && owner === 'Network') {
      const refs = plainWords(st, a, end).filter((v) => v.lit);
      if (refs.length > 0) emitShell(st, at, listOf([lit('git'), lit('push'), lit('origin')].concat(refs)), null);
    } else if (lang === 'r' && t.v === 'dbRemoveTable' && ranges[1]) {
      synthSql(st, site, 'DROP TABLE ' + sqlName(plainVal(st, lang, ranges[1].a, ranges[1].b)));
    } else if (lang === 'elixir' && t.v === 'delete_all' && /(?:^|\.)[A-Za-z]*Repo$/.test(owner) && !isP(st, i - 3, '|>')) {
      // Repo.delete_all(Shop.Orders.Order): a schema, not a query
      let whole = end > open + 1;
      for (let k = open + 1; k < end; k += 1) if (tk(st, k).t !== 'm' && !/^[A-Z]/.test(tk(st, k).v)) whole = false;
      if (whole) synthSql(st, site, 'DELETE FROM ' + tk(st, end - 1).v);
    }
  }
}

/** Notes about the whole program: '#aws' for the PHP SDK, '#mock' for a test that replaces the AWS account. */
function marks(st: St): void {
  const mocks = st.toks.some((x) => (st.lang === 'python' ? x.t === 'id' && x.v === 'moto' : st.lang === 'node' && x.t === 'str' && plain(x) === 'aws-sdk-client-mock'));
  for (let i = 0; i < st.toks.length; i += 1) {
    const t = tk(st, i);
    if (t.t !== 'id') continue;
    if (st.lang === 'php' && /^\\?Aws(?:[.\\]|$)/.test(t.v)) st.called.add('#aws');
    else if (mocks && st.lang === 'python' && /^mock_[a-z0-9_]+$/.test(t.v)) {
      // from moto import mock_aws, then with mock_aws(): or @mock_aws
      const lead = tk(st, i - 1).t === 'm' ? i - 3 : i - 1;
      if (isId(st, lead, 'with') || isP(st, lead, '@')) st.called.add('#mock');
    } else if (mocks && st.lang === 'node' && t.v === 'mockClient' && isP(st, i + 1, '(')) st.called.add('#mock');
  }
}

/** Languages that are searched, not evaluated. */
const OTHERS = new Set(['go', 'elixir', 'lua', 'r', 'julia', 'tcl', 'java', 'rust', 'c', 'csharp', 'swift']);

function analyzeInner(name: string, src: string): CodeFinding[] {
  const other = OTHERS.has(name);
  const lang = other ? 'node' : name;
  const toks = lex(lang, name === 'tcl' ? '' : other ? plainSource(name, src) : src);
  const links = linkBrackets(toks);
  const st: St = {
    lang, toks, match: links.match, parent: links.parent, binds: [], byName: new Map(), funcs: new Set(), sites: new Map(), called: new Set(), envNames: new Set(),
    over: [], pick: new Map(), touched: new Map(), chains: [], regions: [], nodes: [], branch: [], budget: 6000, work: 60000, memo: new Map(), near: new Map(), cuts: 0, volatile: 0, out: [], seq: 0, claimed: new Set(), stars: [], depth: 0, steps: MAX_STEPS, links: 0, lineEnd: { a: 0, b: 0 }, listEnd: { a: 0, b: 0 }, cwd: '',
  };
  for (let i = 1; i < toks.length; i += 1) {
    const def = tk(st, i - 2);
    if (!isP(st, i, '(') || tk(st, i - 1).t !== 'id' || (def.t === 'id' && (def.v === 'def' || def.v === 'function' || def.v === 'sub'))) continue;
    const name = tk(st, i - 1).v;
    st.called.add(name);
    const list = st.sites.get(name);
    if (list) list.push(i);
    else st.sites.set(name, [i]);
  }
  if (other) {
    if (name === 'tcl') scanTcl(st, src);
    else scanPlain(st, name);
    return st.out.map((o) => o.f);
  }
  marks(st);
  collectBindings(st);
  for (const list of st.byName.values()) list.sort((x, y) => (st.binds[x] as Binding).pos - (st.binds[y] as Binding).pos || x - y);
  collectBranches(st);
  for (const b of st.binds) {
    const head = b.kind === 'path' ? b.path : b.kind === 'val' && b.b - b.a <= 8 ? tk(st, b.a).v : b.kind === 'key' ? tk(st, b.a).v : '';
    if (/^(?:os|process|Bun|environ|globalThis|global|require|__import__)(?:\.|$)/.test(head)) st.envNames.add(b.name);
  }
  scan(st);
  if (toks.some((t) => t.parts !== null && t.parts.some((p) => p.hole && p.b === 0))) emit(st, 0, 'opaque', '', false, true, '');
  // a bare shell in a program that opened a socket is a remote shell
  if (st.called.has('#socket')) {
    for (const o of st.out.slice()) {
      if (o.f.kind === 'shell' && BARE_SHELL.test(o.f.arg)) {
        st.seq += 1;
        st.out.push({ f: { kind: 'opaque', arg: '', recursive: false, dynamic: true, lang: '' }, pos: o.pos, seq: st.seq });
      }
    }
  }
  return st.out
    .slice()
    .sort((x, y) => x.pos - y.pos || x.seq - y.seq)
    .map((o) => o.f);
}

const LANGS = new Map<string, string>([
  ['python', 'python'], ['python3', 'python'], ['py', 'python'], ['node', 'node'], ['javascript', 'node'], ['js', 'node'], ['typescript', 'node'], ['ts', 'node'], ['deno', 'node'], ['bun', 'node'],
  ['ruby', 'ruby'], ['perl', 'perl'], ['php', 'php'], ['powershell', 'powershell'], ['pwsh', 'powershell'], ['go', 'go'], ['elixir', 'elixir'],
  ['lua', 'lua'], ['r', 'r'], ['rscript', 'r'], ['julia', 'julia'], ['tcl', 'tcl'], ['tclsh', 'tcl'], ['java', 'java'], ['kotlin', 'java'], ['scala', 'java'], ['groovy', 'java'], ['rust', 'rust'],
  ['c', 'c'], ['cpp', 'c'], ['c++', 'c'], ['csharp', 'csharp'], ['swift', 'swift'],
]);

/** Longest source that is read, in UTF-16 units. */
const MAX_SOURCE = 65536;

/** What a piece of source code does to the outside world, in source order. Never throws. */
export function analyzeCode(lang: string, src: string): CodeFinding[] {
  const l = LANGS.get(lowerAscii(lang));
  if (!l || src === '') return [];
  // only whole lines of the first MAX_SOURCE units; a first line that is longer is cut
  const cut = src.length > MAX_SOURCE;
  const text = cut ? src.slice(0, src.lastIndexOf('\n', MAX_SOURCE - 1) + 1 || MAX_SOURCE) : src;
  nesting += 1;
  let out: CodeFinding[];
  try {
    out = analyzeInner(l, text.split('\r\n').join('\n'));
  } catch {
    // not readable: say so instead of calling it harmless
    out = [{ kind: 'opaque', arg: '', recursive: false, dynamic: true, lang: '' }];
  }
  nesting -= 1;
  if (cut) out.push({ kind: 'opaque', arg: '', recursive: false, dynamic: true, lang: '' });
  return out;
}
