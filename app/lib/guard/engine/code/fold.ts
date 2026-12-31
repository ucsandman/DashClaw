/**
 * Guard engine, code reader: the value model used for constant folding, plus
 * the pure decoders (base64, hex, rot13, char codes) and path joins.
 */

/** Marks a run time gap inside a partly known string. */
export const HOLE = '\u0001';

/** Taint bits: where a value came from. */
export const T_ENVALL = 1;   // the whole environment
export const T_SECRET = 2;   // contents of a secret file
export const T_DECODED = 4;  // output of a decode or built by a trick the reader could not fold
export const T_REMOTE = 8;   // fetched from the network
export const T_ENVKEY = 16;  // one named environment key
export const T_FILE = 32;    // contents of an ordinary local file
export const T_INLINE = 64;  // literal bytes written in the source
export const T_STDIN = 128;  // typed in or piped in: no file on disk to look at
export const T_ARGV = 256;   // an argument of the command that runs this source

export interface FnInfo { params: string[]; a: number; b: number }

export interface Val {
  k: 'str' | 'num' | 'bool' | 'list' | 'dict' | 'alt' | 'unk' | 'fn';
  s?: string;
  n?: number;
  b?: boolean;
  items?: Val[];
  keys?: Map<string, Val>;
  /** Origin path for dispatch: "os.environ", "boto3.client().delete_bucket". */
  o?: string;
  /** Taint bits. */
  t: number;
  /** Names of environment keys the value came from. */
  ek?: string[];
  /** The value stands for many filesystem entries (a listing, a glob, a walk). */
  mass?: boolean;
  /** The value is a path object (pathlib), so `/` joins. */
  path?: boolean;
  /** Literal fragments seen in an expression that could not be folded. */
  lits?: string[];
  fn?: FnInfo;
}

export const vStr = (s: string, t = 0): Val => ({ k: 'str', s, t });
export const vNum = (n: number): Val => ({ k: 'num', n, t: 0 });
export const vBool = (b: boolean): Val => ({ k: 'bool', b, t: 0 });
export const vUnk = (o?: string, t = 0): Val => (o === undefined ? { k: 'unk', t } : { k: 'unk', t, o: o.length > 240 ? o.slice(o.length - 240) : o });
export const vList = (items: Val[]): Val => ({ k: 'list', items, t: items.reduce((a, x) => a | x.t, 0) });

export function isFull(v: Val | undefined): v is Val & { s: string } {
  return !!v && v.k === 'str' && v.s !== undefined && v.s.indexOf(HOLE) < 0;
}

export function mergeMeta(into: Val, from: Val | undefined): Val {
  if (!from) return into;
  into.t |= from.t;
  if (from.ek) into.ek = (into.ek ?? []).concat(from.ek).slice(0, 16);
  if (from.mass) into.mass = true;
  if (from.lits) into.lits = (into.lits ?? []).concat(from.lits).slice(0, 64);
  return into;
}

/** Text form of a value for concatenation. Unknown parts become a HOLE. */
export function asText(v: Val): string {
  if (v.k === 'str') return v.s ?? '';
  if (v.k === 'num') return String(v.n);
  if (v.k === 'bool') return String(v.b);
  return HOLE;
}

/** Options of an `alt` whose every option is plain text, or null. */
function textOptions(v: Val): Val[] | null {
  if (v.k !== 'alt') return null;
  const items = v.items ?? [];
  if (items.length === 0 || items.length > 8) return null;
  return items.every((x) => x.k === 'str' || x.k === 'num') ? items : null;
}

/** Apply a two value text operation over the options of an `alt`, so `join(dir, name)` keeps every candidate. */
export function distribute(a: Val, b: Val, f: (x: Val, y: Val) => Val): Val | null {
  const ao = textOptions(a), bo = textOptions(b);
  if (!ao && !bo) return null;
  const xs = ao ?? [a], ys = bo ?? [b];
  if (xs.length * ys.length > 16) return null;
  const items: Val[] = [];
  for (const x of xs) for (const y of ys) items.push(f(x, y));
  return { k: 'alt', items, t: items.reduce((t, v) => t | v.t, 0) };
}

export function cat(a: Val, b: Val): Val {
  const d = distribute(a, b, cat);
  if (d) return d;
  const out: Val = { k: 'str', s: (asText(a) + asText(b)).replace(/\u0001{2,}/g, HOLE), t: 0 };
  mergeMeta(out, a); mergeMeta(out, b);
  if (a.path || b.path) out.path = true;
  return out;
}

/** Every literal piece of a value, for marker checks. */
export function allText(v: Val | undefined, depth = 0): string {
  if (!v || depth > 4) return '';
  let s = '';
  if (v.k === 'str') s = (v.s ?? '').split(HOLE).join(' ');
  else if (v.k === 'num') s = String(v.n);
  if (v.items) for (const it of v.items.slice(0, 200)) s += ' ' + allText(it, depth + 1);
  if (v.keys) for (const it of v.keys.values()) s += ' ' + allText(it, depth + 1);
  if (v.lits) s += ' ' + v.lits.join(' ');
  return s;
}

export function taintOf(v: Val | undefined, depth = 0): number {
  if (!v || depth > 4) return 0;
  let t = v.t;
  if (v.items) for (const it of v.items) t |= taintOf(it, depth + 1);
  if (v.keys) for (const it of v.keys.values()) t |= taintOf(it, depth + 1);
  return t;
}

// ---- decoders -------------------------------------------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decode base64 (standard or url safe) to a binary string, or null when it is not base64. */
export function b64decode(input: string): string | null {
  const s = input.replace(/[\s=]+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (s.length === 0 || /[^A-Za-z0-9+/]/.test(s) || s.length % 4 === 1) return null;
  let out = '', bits = 0, acc = 0;
  for (let i = 0; i < s.length; i++) {
    acc = (acc << 6) | B64.indexOf(s.charAt(i)); bits += 6;
    if (bits >= 8) { bits -= 8; out += String.fromCharCode((acc >> bits) & 0xff); }
  }
  return utf8(out);
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function b32decode(input: string): string | null {
  const s = input.replace(/[\s=]+/g, '').toUpperCase();
  if (s.length === 0 || /[^A-Z2-7]/.test(s)) return null;
  let out = '', bits = 0, acc = 0;
  for (let i = 0; i < s.length; i++) {
    acc = ((acc << 5) | B32.indexOf(s.charAt(i))) & 0xffff; bits += 5;
    if (bits >= 8) { bits -= 8; out += String.fromCharCode((acc >> bits) & 0xff); }
  }
  return utf8(out);
}

export function hexdecode(input: string): string | null {
  const s = input.replace(/\s+/g, '').replace(/^0x/i, '');
  if (s.length === 0 || s.length % 2 !== 0 || /[^0-9a-fA-F]/.test(s)) return null;
  let out = '';
  for (let i = 0; i < s.length; i += 2) out += String.fromCharCode(parseInt(s.substr(i, 2), 16));
  return utf8(out);
}

export function rot13(s: string): string {
  return s.replace(/[A-Za-z]/g, (ch) => {
    const base = ch <= 'Z' ? 65 : 97;
    return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
  });
}

/** Turn a binary string into text, reading UTF-8 when it is valid. */
function utf8(bin: string): string {
  try {
    let esc = '';
    let high = false;
    for (let i = 0; i < bin.length; i++) {
      const c = bin.charCodeAt(i);
      if (c > 0x7f) high = true;
      esc += '%' + (c < 16 ? '0' : '') + c.toString(16);
    }
    return high ? decodeURIComponent(esc) : bin;
  } catch {
    return bin;
  }
}

export function reverseText(s: string): string {
  return s.split('').reverse().join('');
}

// ---- paths ----------------------------------------------------------------

export function isAbsLike(p: string): boolean {
  return p.startsWith('/') || p.startsWith('~') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

export function joinPath(a: string, b: string): string {
  if (b === '') return a;
  if (a === '' || isAbsLike(b)) return b;
  if (a === '/' ) return '/' + b.replace(/^\.\//, '');
  if (b === '.') return a;
  return a.replace(/[\\/]+$/, '') + '/' + b.replace(/^\.\//, '');
}

export function dirName(p: string): string {
  const s = p.replace(/[\\/]+$/, '');
  if (s === '' ) return p.startsWith('/') ? '/' : '..';
  if (s === '.' ) return '..';
  if (s === '..' || s.endsWith('/..')) return s + '/..';
  if (s === '~') return '/home';
  const k = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  if (k < 0) return '.';
  if (k === 0) return '/';
  return s.slice(0, k);
}

/** Quote one argv item so a shell reader sees it as one word. `~`, `*` and `$` stay live on purpose. */
export function shQuote(arg: string): string {
  if (arg === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./~*?$\u0001{}\[\]^!-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

/** Split a command string into words the way shlex does, roughly. */
export function shSplit(s: string): string[] {
  const out: string[] = [];
  let cur = '', has = false, q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (q) { if (c === q) q = ''; else cur += c; continue; }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (/\s/.test(c)) { if (has || cur) { out.push(cur); cur = ''; has = false; } continue; }
    cur += c;
  }
  if (has || cur) out.push(cur);
  return out;
}
