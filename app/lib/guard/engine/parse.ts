/**
 * Guard engine: shell grammar reader (sh, bash, zsh as agents emit them).
 *
 * A recursive descent reader, not a pattern matcher. It turns a command line
 * into a tree of simple commands with their words already expanded as far as
 * text alone allows: quotes removed, variables assigned earlier resolved,
 * literal substitutions (`$(echo rm)`, `$(pwd)`) evaluated, brace and field
 * splitting applied. What it cannot know stays verbatim and is marked dynamic.
 *
 * Pure and synchronous. Never throws, never hangs: every loop advances and a
 * shared step budget bounds the whole read. On garbage it returns what it
 * could read and reports the rest as unread.
 */
import { cutTo, miss, spend, tooDeep } from './work';
import type { Redirect, SimpleCommand, Word } from './types';

/** A command or process substitution found inside a word. */
export interface ShSub {
  kind: 'cmd' | 'proc';
  node: ShNode;
  raw: string;
  /** The text it prints, when that is knowable without running it. */
  output: string | null;
  /** True when the substitution reached this command through a variable assigned earlier. */
  inherited: boolean;
  /** Index of the argv word that holds it, -1 for assignments and redirects. */
  argIndex: number;
}

/** A simple command plus what the tree walk needs. */
export interface ShCommand extends SimpleCommand {
  subs: ShSub[];
  /** Directory the command runs in, as text, when a `cd` earlier in the act moved it ('' = unchanged). */
  cwd: string;
  background: boolean;
  /** True when the tool is a function defined earlier in the act: its body is read as the next command. */
  called?: boolean;
}

export type ShNode =
  | { t: 'cmd'; cmd: ShCommand }
  | { t: 'pipe'; items: ShNode[] }
  | { t: 'seq'; items: ShNode[] }
  | { t: 'group'; body: ShNode; redirects: Redirect[]; subshell: boolean }
  | { t: 'loop'; kind: 'for' | 'while'; head: ShNode | null; body: ShNode; redirects: Redirect[]; varName: string; items?: Word[] };

/** A redirect plus the name in `{name}>file`, when the shell picks the number itself. */
export interface ShRedirect extends Redirect {
  fdName?: string;
}

/** A word that stands for a list of paths, and whether a filter already took most of them out. */
export interface ListWord extends Word {
  narrowed?: boolean;
}

export interface ParseResult {
  root: ShNode;
  /** Every simple command in reading order, including those inside substitutions. */
  commands: ShCommand[];
  /** False when part of the text could not be read. */
  complete: boolean;
  /** The part that was not read, when any. */
  unread: string;
  /** Variables as they stand at the end, for commands nested in this one. */
  vars: Map<string, Word>;
  /** Names a child process sees. */
  exported: Set<string>;
  /** A part that may not run, or an alias, changed what follows. Read it again with `skipping`. */
  varied: boolean;
}

export interface ParseOptions {
  /** Positional parameters ($1, $2, ...) for the script. */
  positional?: Word[];
  /** Starting directory, as text. */
  cwd?: string;
  /** Variables set by the command around this one. */
  vars?: Map<string, Word>;
  /** Read it the other way, see `varied`. */
  skipping?: boolean;
}

interface Val {
  text: string;
  dynamic: boolean;
  glob: boolean;
  subs: ShSub[];
  fields?: Val[];
}

interface Env {
  vars: Map<string, Val>;
  funcs: Map<string, string>;
  aliases: Map<string, string>;
  positional: Val[];
  cwd: string;
  exported: Set<string>;
  /** Every change to the four collections, so that a subshell can end and take its changes with it. */
  log: Change[];
  /** Read the other way: a part that may be skipped is skipped, and an alias is not applied. */
  skipping: boolean;
  /** Something above made a difference: the text has a second reading. */
  varied: boolean;
}

interface Change {
  undo: () => void;
  redo: () => void;
}

/** The shell's state at one point. */
interface Mark {
  at: number;
  cwd: string;
  positional: Val[];
}

/** What a part of the text changed: enough to apply it again. */
interface Changes {
  made: Change[];
  cwd: string;
  positional: Val[];
}

class LoggedMap<V> extends Map<string, V> {
  private readonly log: Change[] | undefined;
  constructor(log: Change[]) {
    super();
    this.log = log;
  }
  override set(key: string, value: V): this {
    const had = super.has(key);
    const old = super.get(key);
    this.log?.push({ undo: () => (had ? super.set(key, old as V) : super.delete(key)), redo: () => super.set(key, value) });
    return super.set(key, value);
  }
  override delete(key: string): boolean {
    const old = super.get(key);
    if (super.has(key)) this.log?.push({ undo: () => super.set(key, old as V), redo: () => super.delete(key) });
    return super.delete(key);
  }
}

/**
 * Commands that work out unless something is badly wrong. What follows them
 * after `&&` counts as done: `mkdir -p x && cd x`, then the next line.
 */
const SETS_UP = /^(mkdir|cd|pushd|popd|echo|printf|export|set|unset|true|:|source|\.|git|gh|touch|cp|mv|ln|rm|rmdir|install|sleep|chmod|chown|tar|unzip|curl|wget|python3?|node|npm|npx|pnpm|yarn|pip3?|uv|sudo|cat|ls|pwd|docker|make)$/;

interface Budget {
  steps: number;
  max: number;
  blown: boolean;
}

const MAX_DEPTH = 24;
const RESERVED_STOP = new Set(['then', 'else', 'elif', 'fi', 'do', 'done', 'esac', '}']);
const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

export function mkWord(text: string, raw?: string, dynamic = false, glob = false): Word {
  return { text, raw: raw ?? text, dynamic, glob };
}

function valOf(text: string, dynamic = false, glob = false, subs: ShSub[] = []): Val {
  return { text, dynamic, glob, subs };
}

function baseName(text: string): string {
  let t = text.replace(/\\/g, '/');
  const slash = t.lastIndexOf('/');
  if (slash >= 0 && slash < t.length - 1) t = t.slice(slash + 1);
  t = t.toLowerCase();
  if (t.endsWith('.exe')) t = t.slice(0, -4);
  return t;
}

/** Just past the `)` that matches the `(` at `at`, quotes ignored. The end of the text when none does. */
function closeParen(s: string, at: number): number {
  let depth = 0;
  for (let k = at; k < s.length; k++) {
    const c = s.charAt(k);
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return k + 1;
    }
  }
  return s.length;
}

export function joinCwd(cwd: string, dir: string): string {
  if (!dir) return cwd;
  if (/^(\/|~|\$|%|[A-Za-z]:)/.test(dir)) return dir;
  if (!cwd) return dir;
  return cwd.replace(/(?<!\/)\/+$/, '') + '/' + dir;
}

/* ------------------------------------------------------------------ */
/* Decoders shared with the wrapper reader                              */
/* ------------------------------------------------------------------ */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decode base64 to bytes. Returns null when the text is not base64. */
export function base64Bytes(input: string): number[] | null {
  const s = input.replace(/[\s=]+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!s || /[^A-Za-z0-9+/]/.test(s)) return null;
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let k = 0; k < s.length; k++) {
    const v = B64.indexOf(s.charAt(k));
    if (v < 0) return null;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return out;
}

export function bytesToText(bytes: number[]): string {
  // UTF-16LE (PowerShell -EncodedCommand) shows as every second byte zero.
  if (bytes.length >= 4 && bytes.length % 2 === 0) {
    let zeros = 0;
    for (let k = 1; k < bytes.length; k += 2) if (bytes[k] === 0) zeros++;
    if (zeros >= bytes.length / 2 - 1) {
      let s = '';
      for (let k = 0; k + 1 < bytes.length; k += 2) s += String.fromCharCode((bytes[k] ?? 0) | ((bytes[k + 1] ?? 0) << 8));
      return s;
    }
  }
  let s = '';
  for (let k = 0; k < bytes.length; k++) {
    const b = bytes[k] ?? 0;
    if (b < 0x80) s += String.fromCharCode(b);
    else if (b >= 0xc0 && b < 0xe0 && k + 1 < bytes.length) {
      s += String.fromCharCode(((b & 0x1f) << 6) | ((bytes[k + 1] ?? 0) & 0x3f));
      k += 1;
    } else if (b >= 0xe0 && b < 0xf0 && k + 2 < bytes.length) {
      s += String.fromCharCode(((b & 0x0f) << 12) | (((bytes[k + 1] ?? 0) & 0x3f) << 6) | ((bytes[k + 2] ?? 0) & 0x3f));
      k += 2;
    } else s += String.fromCharCode(b);
  }
  return s;
}

export function decodeBase64(input: string): string | null {
  const bytes = base64Bytes(input);
  return bytes ? bytesToText(bytes) : null;
}

export function decodeHex(input: string): string | null {
  const s = input.replace(/\s+/g, '').replace(/^0x/i, '');
  if (!s || s.length % 2 !== 0 || /[^0-9a-fA-F]/.test(s)) return null;
  const bytes: number[] = [];
  for (let k = 0; k < s.length; k += 2) bytes.push(parseInt(s.slice(k, k + 2), 16));
  return bytesToText(bytes);
}

/** Backslash escapes as `echo -e`, `printf` and `$'...'` read them. */
export function decodeEscapes(s: string): string {
  let out = '';
  for (let k = 0; k < s.length; k++) {
    const c = s.charAt(k);
    if (c !== '\\' || k === s.length - 1) {
      out += c;
      continue;
    }
    const n = s.charAt(k + 1);
    k++;
    if (n === 'n') out += '\n';
    else if (n === 't') out += '\t';
    else if (n === 'r') out += '\r';
    else if (n === 'e' || n === 'E') out += '\x1b';
    else if (n === 'a' || n === 'b' || n === 'f' || n === 'v') out += ' ';
    else if (n === 'x') {
      const m = /^[0-9a-fA-F]{1,2}/.exec(s.slice(k + 1));
      if (m) {
        out += String.fromCharCode(parseInt(m[0], 16));
        k += m[0].length;
      } else out += '\\x';
    } else if (n === 'u' || n === 'U') {
      const m = /^[0-9a-fA-F]{1,8}/.exec(s.slice(k + 1));
      if (m) {
        const cp = parseInt(m[0].slice(0, n === 'u' ? 4 : 8), 16);
        out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '?';
        k += Math.min(m[0].length, n === 'u' ? 4 : 8);
      } else out += '\\' + n;
    } else if (n >= '0' && n <= '7') {
      const m = /^[0-7]{1,4}/.exec(s.slice(k));
      const digits = m ? m[0] : n;
      const use = digits.length === 4 && digits.charAt(0) === '0' ? digits : digits.slice(0, 3);
      out += String.fromCharCode(parseInt(use, 8) & 0xff);
      k += use.length - 1;
    } else if (n === 'c') {
      break;
    } else out += n === '\\' || n === "'" || n === '"' ? n : '\\' + n;
  }
  return out;
}

function expandTrSet(set: string): string {
  const s = decodeEscapes(set);
  let out = '';
  for (let k = 0; k < s.length; k++) {
    const a = s.charCodeAt(k);
    if (s.charAt(k + 1) === '-' && k + 2 < s.length) {
      const b = s.charCodeAt(k + 2);
      if (b >= a && b - a < 256) {
        for (let c = a; c <= b; c++) out += String.fromCharCode(c);
        k += 2;
        continue;
      }
    }
    out += s.charAt(k);
  }
  return out;
}

function runPrintf(args: string[]): string {
  const fmt = args[0] ?? '';
  const rest = args.slice(1);
  let out = '';
  let used = 0;
  let rounds = 0;
  do {
    let consumed = false;
    const body = fmt.replace(/%(-?\d*(?:\.\d+)?)([sdbcxiq%])/g, (_m: string, _w: string, spec: string) => {
      if (spec === '%') return '%';
      const a = rest[used];
      used++;
      consumed = true;
      if (a === undefined) return '';
      if (spec === 'b') return decodeEscapes(a);
      if (spec === 'c') return a.charAt(0);
      return a;
    });
    out += decodeEscapes(body);
    rounds++;
    if (!consumed) break;
  } while (used < rest.length && rounds < 64);
  return out;
}

/**
 * What a command prints, when that can be known from its text alone. Covers
 * the tools agents use to build or decode a command line (echo, printf,
 * base64 -d, xxd -r, rev, tr, pwd, which, dirname). Null means "not knowable".
 */
export function staticOutput(node: ShNode, stdin: string | null = null): string | null {
  if (node.t === 'cmd') return staticCommand(node.cmd, stdin);
  if (node.t === 'pipe') {
    let cur: string | null = stdin;
    for (let k = 0; k < node.items.length; k++) {
      const item = node.items[k];
      if (!item) return null;
      cur = staticOutput(item, k === 0 ? stdin : cur);
      if (cur === null) return null;
    }
    return cur;
  }
  if (node.t === 'seq' && node.items.length === 1 && node.items[0]) return staticOutput(node.items[0], stdin);
  if (node.t === 'group') return staticOutput(node.body, stdin);
  return null;
}

function staticCommand(cmd: ShCommand, piped: string | null): string | null {
  let stdin = piped;
  for (const r of cmd.redirects) {
    if (r.op === '<<<' || r.op === '<<') stdin = r.body ?? '';
    else if (r.op === '<') stdin = null;
    else if (r.op === '>' || r.op === '>>' || r.op === '&>' || r.op === '>|') {
      if ((r.fd ?? 1) === 1 || r.op === '&>') return null;
    }
  }
  if (cmd.argv.length === 0) return null;
  for (const w of cmd.argv) if (w.dynamic) return null;
  const args = cmd.argv.slice(1).map((w) => w.text);
  const has = (...flags: string[]): boolean => args.some((a) => flags.includes(a));
  switch (cmd.name) {
    case 'echo': {
      let k = 0;
      let nl = true;
      let esc = false;
      while (k < args.length && /^-[neE]+$/.test(args[k] ?? '')) {
        const f = args[k] ?? '';
        if (f.includes('n')) nl = false;
        if (f.includes('e')) esc = true;
        k++;
      }
      const body = args.slice(k).join(' ');
      return (esc ? decodeEscapes(body) : body) + (nl ? '\n' : '');
    }
    case 'printf':
      if (args[0] === '--') args.shift();
      return runPrintf(args);
    case 'cat': {
      const files = args.filter((a) => !a.startsWith('-') || a === '-');
      if (files.length === 0 || (files.length === 1 && files[0] === '-')) return stdin;
      return null;
    }
    case 'base64': {
      if (stdin === null) return null;
      if (!args.some((a) => /^(-d|-D|--decode|-di|-id)$/.test(a))) return null;
      if (args.some((a) => !a.startsWith('-'))) return null;
      return decodeBase64(stdin);
    }
    case 'base32':
      return null;
    case 'openssl': {
      if (stdin === null) return null;
      const dec = has('-d');
      const b64 = has('-base64', '-a', '-A') || args[0] === 'base64';
      if (dec && b64 && !has('-in')) return decodeBase64(stdin);
      return null;
    }
    case 'xxd': {
      if (stdin === null) return null;
      const flags = args.filter((a) => a.startsWith('-')).join('');
      if (flags.includes('r') && flags.includes('p') && !args.some((a) => !a.startsWith('-'))) return decodeHex(stdin);
      return null;
    }
    case 'rev':
      if (stdin === null || args.length > 0) return null;
      return stdin
        .split('\n')
        .map((l) => l.split('').reverse().join(''))
        .join('\n');
    case 'tr': {
      if (stdin === null) return null;
      if (args[0] === '-d' && args[1] !== undefined) {
        const del = expandTrSet(args[1]);
        return stdin
          .split('')
          .filter((c) => !del.includes(c))
          .join('');
      }
      if (args.length === 2 && !(args[0] ?? '').startsWith('-')) {
        const a = expandTrSet(args[0] ?? '');
        let b = expandTrSet(args[1] ?? '');
        if (!a || !b) return null;
        while (b.length < a.length) b += b.charAt(b.length - 1);
        return stdin
          .split('')
          .map((c) => {
            const at = a.lastIndexOf(c);
            return at >= 0 ? b.charAt(at) : c;
          })
          .join('');
      }
      return null;
    }
    case 'pwd':
      return '$PWD\n';
    case 'which':
    case 'type':
    case 'command': {
      if (cmd.name === 'command' && args[0] !== '-v' && args[0] !== '-V') return null;
      const names = args.filter((a) => !a.startsWith('-'));
      return names.length === 1 ? baseName(names[0] ?? '') + '\n' : null;
    }
    case 'dirname': {
      const p = args.filter((a) => !a.startsWith('-'))[0];
      if (p === undefined) return null;
      if (p === '$PWD' || p === '~') return p + '/..\n';
      const t = p.replace(/(?<!\/)\/+$/, '');
      const at = t.lastIndexOf('/');
      if (at < 0) return '.\n';
      return (at === 0 ? '/' : t.slice(0, at)) + '\n';
    }
    case 'basename': {
      const p = args.filter((a) => !a.startsWith('-'))[0];
      if (p === undefined || p.startsWith('$')) return null;
      const t = p.replace(/(?<!\/)\/+$/, '');
      return t.slice(t.lastIndexOf('/') + 1) + '\n';
    }
    case 'realpath':
    case 'readlink': {
      const p = args.filter((a) => !a.startsWith('-'))[0];
      return p === undefined ? null : p + '\n';
    }
    case 'git':
      if (args[0] === 'rev-parse' && has('--show-toplevel')) return '$PWD\n';
      return null;
    case 'mktemp':
      return '/tmp/tmp.dashclaw\n';
    case 'head':
    case 'tail': {
      if (stdin === null) return null;
      if (args.some((a) => !a.startsWith('-') && !/^\d+$/.test(a))) return null;
      return stdin;
    }
    case 'true':
    case ':':
      return '';
    default:
      return null;
  }
}

/** `$(...)` and backtick parts of an unquoted heredoc body. */
function bodySubstitutions(body: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length && out.length < 24; i++) {
    const c = body.charAt(i);
    if (c === '\\') i++;
    else if (c === '`') {
      let end = i + 1;
      while (end < body.length && body.charAt(end) !== '`') end += body.charAt(end) === '\\' ? 2 : 1;
      if (end >= body.length) break;
      out.push(body.slice(i, end + 1));
      i = end;
    } else if (c === '$' && body.charAt(i + 1) === '(' && body.charAt(i + 2) !== '(') {
      let depth = 0;
      let end = i + 1;
      for (; end < body.length; end++) {
        const d = body.charAt(end);
        if (d === '\\') end++;
        else if (d === '(') depth++;
        else if (d === ')' && --depth === 0) break;
      }
      if (end >= body.length) break;
      out.push(body.slice(i, end + 1));
      i = end;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* The reader                                                           */
/* ------------------------------------------------------------------ */

class Reader {
  private i = 0;
  private readonly n: number;
  private pending: Array<{ r: Redirect; delim: string; strip: boolean; subs: ShSub[] | null }> = [];
  complete = true;

  constructor(
    private readonly src: string,
    private readonly env: Env,
    private readonly budget: Budget,
    private readonly depth: number,
    private readonly commands: ShCommand[],
  ) {
    this.n = src.length;
  }

  get pos(): number {
    return this.i;
  }

  /** One more round of a loop with a cap. Reaching the cap leaves something unread. */
  private within(round: number, cap: number): boolean {
    if (round < cap) return this.tick();
    miss();
    return false;
  }

  private tick(): boolean {
    spend(4);
    this.budget.steps++;
    if (this.budget.steps > this.budget.max) {
      this.budget.blown = true;
      tooDeep();
      this.complete = false;
      return false;
    }
    return true;
  }

  /* ---------------- scanning ---------------- */

  private skipBlanks(): void {
    while (this.i < this.n) {
      const c = this.src.charAt(this.i);
      if (c === ' ' || c === '\t' || c === '\r') this.i++;
      else if (c === '\\' && this.src.charAt(this.i + 1) === '\n') this.i += 2;
      else if (c === '\\' && this.src.charAt(this.i + 1) === '\r' && this.src.charAt(this.i + 2) === '\n') this.i += 3;
      else if (c === '#' && this.atTokenStart()) {
        while (this.i < this.n && this.src.charAt(this.i) !== '\n') this.i++;
      } else break;
    }
  }

  private atTokenStart(): boolean {
    if (this.i === 0) return true;
    const p = this.src.charAt(this.i - 1);
    // not a carriage return: to a shell that is a letter, and `a\\r# b; c` runs c
    return p === ' ' || p === '\t' || p === '\n' || p === ';' || p === '&' || p === '|' || p === '(';
  }

  private newline(): void {
    this.i++;
    if (this.pending.length === 0) return;
    const list = this.pending;
    this.pending = [];
    for (const h of list) {
      let body = '';
      let closed = false;
      while (this.i < this.n) {
        let end = this.src.indexOf('\n', this.i);
        if (end < 0) end = this.n;
        const line = this.src.slice(this.i, end);
        this.i = Math.min(end + 1, this.n);
        const cmp = h.strip ? line.replace(/^\t+/, '') : line;
        if (cmp.replace(/\r$/, '') === h.delim) {
          closed = true;
          break;
        }
        body += line + '\n';
      }
      h.r.body = body;
      if (h.subs && /\$\(|`/.test(body)) for (const raw of bodySubstitutions(body)) this.expandOne(raw, h.subs);
      if (!closed && this.i < this.n) this.complete = false;
    }
  }

  /** Blanks, newlines, comments and single `;` separators. Stops at `;;`. */
  private skipSeparators(): void {
    while (this.i < this.n && this.tick()) {
      this.skipBlanks();
      const c = this.src.charAt(this.i);
      if (c === '\n') this.newline();
      else if (c === ';' && this.src.charAt(this.i + 1) !== ';' && this.src.charAt(this.i + 1) !== '&') this.i++;
      else break;
    }
  }

  private skipNewlines(): void {
    while (this.i < this.n && this.tick()) {
      this.skipBlanks();
      if (this.src.charAt(this.i) === '\n') this.newline();
      else break;
    }
  }

  /** A quote, brace or bracket that never closes: the text is cut short. */
  private open(): number {
    this.complete = false;
    return this.n;
  }

  private skipSingle(at: number): number {
    const end = this.src.indexOf("'", at + 1);
    if (end < 0) this.complete = false;
    return end < 0 ? this.n : end + 1;
  }

  private skipAnsi(at: number): number {
    // at points to the opening quote of $'...'
    let k = at + 1;
    while (k < this.n) {
      const c = this.src.charAt(k);
      if (c === '\\') k += 2;
      else if (c === "'") return k + 1;
      else k++;
    }
    return this.open();
  }

  private skipDouble(at: number): number {
    let k = at + 1;
    while (k < this.n) {
      const c = this.src.charAt(k);
      if (c === '\\') k += 2;
      else if (c === '"') return k + 1;
      else if (c === '$' && this.src.charAt(k + 1) === '(') k = this.skipParen(k + 1);
      else if (c === '$' && this.src.charAt(k + 1) === '{') k = this.skipBrace(k + 1);
      else if (c === '`') k = this.skipBacktick(k);
      else k++;
    }
    return this.open();
  }

  private skipBacktick(at: number): number {
    let k = at + 1;
    while (k < this.n) {
      const c = this.src.charAt(k);
      if (c === '\\') k += 2;
      else if (c === '`') return k + 1;
      else k++;
    }
    return this.open();
  }

  private skipBrace(at: number): number {
    // at points to `{` of ${...}
    let k = at + 1;
    let depth = 1;
    while (k < this.n) {
      const c = this.src.charAt(k);
      if (c === '\\') k += 2;
      else if (c === "'") k = this.skipSingle(k);
      else if (c === '"') k = this.skipDouble(k);
      else if (c === '`') k = this.skipBacktick(k);
      else if (c === '$' && this.src.charAt(k + 1) === '(') k = this.skipParen(k + 1);
      else if (c === '$' && this.src.charAt(k + 1) === '{') {
        depth++;
        k += 2;
      } else if (c === '}') {
        depth--;
        k++;
        if (depth === 0) return k;
      } else k++;
    }
    return this.open();
  }

  /** From an opening `(` to just past its matching `)`, aware of quotes, comments and heredoc bodies. */
  private skipParen(at: number): number {
    let k = at + 1;
    let depth = 1;
    const docs: Array<{ delim: string; strip: boolean }> = [];
    while (k < this.n) {
      if (!this.tick()) return this.n;
      const c = this.src.charAt(k);
      if (c === '\\') k += 2;
      else if (c === "'") k = this.skipSingle(k);
      else if (c === '"') k = this.skipDouble(k);
      else if (c === '`') k = this.skipBacktick(k);
      else if (c === '$' && this.src.charAt(k + 1) === "'") k = this.skipAnsi(k + 1);
      else if (c === '$' && this.src.charAt(k + 1) === '{') k = this.skipBrace(k + 1);
      else if (c === '(') {
        depth++;
        k++;
      } else if (c === ')') {
        depth--;
        k++;
        if (depth === 0) return k;
      } else if (c === '#' && k > 0 && /[\s;&|(]/.test(this.src.charAt(k - 1))) {
        while (k < this.n && this.src.charAt(k) !== '\n') k++;
      } else if (c === '<' && this.src.charAt(k + 1) === '<' && this.src.charAt(k + 2) !== '<') {
        k += 2;
        let strip = false;
        if (this.src.charAt(k) === '-') {
          strip = true;
          k++;
        }
        while (this.src.charAt(k) === ' ' || this.src.charAt(k) === '\t') k++;
        const m = /^(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z0-9_.-]+))/.exec(this.src.slice(k, k + 200));
        if (m) {
          docs.push({ delim: m[1] ?? m[2] ?? m[3] ?? '', strip });
          k += m[0].length;
        }
      } else if (c === '<' && this.src.charAt(k + 1) === '<' && this.src.charAt(k + 2) === '<') {
        k += 3;
      } else if (c === '\n' && docs.length > 0) {
        k++;
        for (const d of docs.splice(0, docs.length)) {
          while (k < this.n) {
            let end = this.src.indexOf('\n', k);
            if (end < 0) end = this.n;
            const line = this.src.slice(k, end);
            const cmp = (d.strip ? line.replace(/^\t+/, '') : line).replace(/\r$/, '');
            if (cmp === d.delim) {
              k = end; // leave the newline for the loop
              break;
            }
            // A closing paren glued to the delimiter line ends the body too.
            if (cmp.startsWith(d.delim) && /^\s*\)/.test(cmp.slice(d.delim.length))) {
              k = k + line.indexOf(d.delim) + d.delim.length;
              break;
            }
            k = Math.min(end + 1, this.n);
          }
        }
      } else k++;
    }
    return this.open();
  }

  /** Read one raw word starting at the cursor. Empty when the cursor is on a metacharacter. */
  private readRawWord(): string {
    const start = this.i;
    let k = this.i;
    while (k < this.n) {
      const c = this.src.charAt(k);
      if (c === '\\') {
        k += 2;
      } else if (c === "'") k = this.skipSingle(k);
      else if (c === '"') k = this.skipDouble(k);
      else if (c === '`') k = this.skipBacktick(k);
      else if (c === '$') {
        const nx = this.src.charAt(k + 1);
        if (nx === '(') k = this.skipParen(k + 1);
        else if (nx === '{') k = this.skipBrace(k + 1);
        else if (nx === "'") k = this.skipAnsi(k + 1);
        else if (nx === '"') k = this.skipDouble(k + 1);
        else k++;
      } else if ((c === '<' || c === '>') && this.src.charAt(k + 1) === '(') {
        k = this.skipParen(k + 1);
      } else if (c === '(') {
        const sofar = this.src.slice(start, k);
        if (/^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(sofar) || /[@?*+!]$/.test(sofar)) k = this.skipParen(k);
        else break;
      } else if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ';' || c === '&' || c === '|' || c === '<' || c === '>' || c === ')') {
        break;
      } else k++;
    }
    if (k > this.n) k = this.n;
    this.i = k;
    return this.src.slice(start, k);
  }

  private peekRawWord(): string {
    const save = this.i;
    const w = this.readRawWord();
    this.i = save;
    return w;
  }

  private consumeWord(expected: string): boolean {
    this.skipBlanks();
    if (this.peekRawWord() === expected) {
      this.i += expected.length;
      return true;
    }
    return false;
  }

  /* ---------------- expansion ---------------- */

  private ifs(): string {
    const v = this.env.vars.get('IFS');
    return v ? v.text : ' \t\n';
  }

  private lookup(name: string): Val | null {
    if (/^\d+$/.test(name)) {
      const k = parseInt(name, 10);
      if (k === 0) return valOf('sh');
      return this.env.positional[k - 1] ?? null;
    }
    if (name === 'HOME') return this.env.vars.get('HOME') ?? valOf('~');
    if (name === 'PWD') return valOf('$PWD');
    if (name === 'IFS') return this.env.vars.get('IFS') ?? valOf(' \t\n');
    if (name === 'TMPDIR') return this.env.vars.get('TMPDIR') ?? valOf('$TMPDIR');
    return this.env.vars.get(name) ?? null;
  }

  private braceExpand(raw: string, depth = 0): string[] {
    if (raw.indexOf('{') < 0) return [raw];
    if (depth > 6) {
      if (/\{[^{}]*,/.test(raw)) miss();
      return [raw];
    }
    spend(raw.length);
    let k = 0;
    while (k < raw.length) {
      const c = raw.charAt(k);
      if (c === '\\') k += 2;
      else if (c === "'") {
        const e = raw.indexOf("'", k + 1);
        k = e < 0 ? raw.length : e + 1;
      } else if (c === '"') {
        k++;
        while (k < raw.length && raw.charAt(k) !== '"') k += raw.charAt(k) === '\\' ? 2 : 1;
        k++;
      } else if (c === '$' && (raw.charAt(k + 1) === '{' || raw.charAt(k + 1) === '(')) {
        const open = raw.charAt(k + 1);
        const close = open === '{' ? '}' : ')';
        let d = 0;
        k++;
        while (k < raw.length) {
          const ch = raw.charAt(k);
          if (ch === open) d++;
          else if (ch === close) {
            d--;
            if (d === 0) {
              k++;
              break;
            }
          }
          k++;
        }
      } else if (c === '`') {
        const e = raw.indexOf('`', k + 1);
        k = e < 0 ? raw.length : e + 1;
      } else if (c === '{') {
        // find the matching brace and the top level commas
        let d = 1;
        let j = k + 1;
        const cuts: number[] = [];
        while (j < raw.length && d > 0) {
          const ch = raw.charAt(j);
          if (ch === '\\') j++;
          else if (ch === "'" || ch === '"' || ch === '$' || ch === '`') break;
          else if (ch === '{') d++;
          else if (ch === '}') d--;
          else if (ch === ',' && d === 1) cuts.push(j);
          if (d > 0) j++;
        }
        spend(j - k);
        if (d !== 0) {
          k++;
          continue;
        }
        const pre = raw.slice(0, k);
        const post = raw.slice(j + 1);
        const inner = raw.slice(k + 1, j);
        let alts: string[] | null = null;
        if (cuts.length > 0) {
          alts = [];
          let from = k + 1;
          for (const cut of cuts) {
            alts.push(raw.slice(from, cut));
            from = cut + 1;
          }
          alts.push(raw.slice(from, j));
        } else {
          const m = /^(-?\d+)\.\.(-?\d+)$/.exec(inner);
          const mc = /^([A-Za-z])\.\.([A-Za-z])$/.exec(inner);
          if (m) {
            const a = parseInt(m[1] ?? '0', 10);
            const b = parseInt(m[2] ?? '0', 10);
            if (Math.abs(b - a) <= 32) {
              alts = [];
              for (let v = a; a <= b ? v <= b : v >= b; v += a <= b ? 1 : -1) alts.push(String(v));
            }
          } else if (mc) {
            const a = (mc[1] ?? 'a').charCodeAt(0);
            const b = (mc[2] ?? 'a').charCodeAt(0);
            alts = [];
            for (let v = a; a <= b ? v <= b : v >= b; v += a <= b ? 1 : -1) alts.push(String.fromCharCode(v));
          }
        }
        if (!alts) {
          k++;
          continue;
        }
        const out: string[] = [];
        for (const alt of alts) {
          for (const r of this.braceExpand(pre + alt + post, depth + 1)) {
            out.push(r);
            if (out.length >= 256) {
              miss();
              return out;
            }
          }
        }
        return out;
      } else k++;
    }
    return [raw];
  }

  private subParse(source: string, kind: 'cmd' | 'proc', raw: string, argIndex: number): ShSub {
    if (this.depth >= MAX_DEPTH) {
      tooDeep();
      this.complete = false;
      return { kind, node: { t: 'seq', items: [] }, raw, output: null, inherited: false, argIndex };
    }
    const before = this.mark();
    const sub = new Reader(source, this.env, this.budget, this.depth + 1, this.commands);
    const node = sub.readScript();
    if (!sub.complete) this.complete = false;
    this.rollback(before);
    let output: string | null = null;
    if (kind === 'cmd') {
      output = staticOutput(node);
      if (output !== null) output = output.replace(/\n+$/, '');
    }
    return { kind, node, raw, output, inherited: false, argIndex };
  }

  /**
   * Expand one raw word to zero or more fields.
   * noSplit: assignment right hand side or redirect target (no field splitting).
   */
  private expandWord(raw: string, subs: ShSub[], argIndex: number, noSplit = false): Word[] {
    const out: Word[] = [];
    let text = '';
    let dyn = false;
    let glob = false;
    let started = false;
    const flush = (): void => {
      if (started) out.push({ text, raw, dynamic: dyn, glob });
      text = '';
      dyn = false;
      glob = false;
      started = false;
    };
    const add = (s: string, d = false, g = false): void => {
      text += s;
      started = true;
      if (d) dyn = true;
      if (g) {
        glob = true;
        dyn = true;
      }
    };
    const addSplit = (s: string, d: boolean, g: boolean): void => {
      if (noSplit) {
        add(s, d, g);
        return;
      }
      const ifs = this.ifs();
      let piece = '';
      let any = false;
      for (let k = 0; k < s.length; k++) {
        const ch = s.charAt(k);
        if (d && (ch === '`' || (ch === '$' && s.charAt(k + 1) === '('))) {
          // an unread substitution inside a value stays one piece: its own spaces are not ours
          const end = ch === '`' ? s.indexOf('`', k + 1) + 1 || s.length : closeParen(s, k + 1);
          piece += s.slice(k, end);
          k = end - 1;
          continue;
        }
        if (ifs.includes(ch)) {
          if (piece) add(piece, d, g);
          piece = '';
          flush();
          any = true;
        } else piece += ch;
      }
      if (piece) add(piece, d, g);
      else if (!any && s === '' && d) {
        /* empty unquoted expansion vanishes */
      }
    };
    const addVal = (v: Val, quoted: boolean): void => {
      for (const s of v.subs) subs.push({ ...s, inherited: true, argIndex });
      if (v.fields) {
        v.fields.forEach((f, idx) => {
          if (idx > 0) flush();
          for (const s of f.subs) subs.push({ ...s, inherited: true, argIndex });
          if (quoted) add(f.text, f.dynamic, f.glob);
          else addSplit(f.text, f.dynamic, f.glob);
        });
        return;
      }
      if (quoted) add(v.text, v.dynamic, v.glob);
      else addSplit(v.text, v.dynamic, v.glob);
    };
    const param = (k0: number, quoted: boolean): number => {
      // raw[k0] === '$'
      const nx = raw.charAt(k0 + 1);
      if (nx === '(') {
        const end = this.endParenIn(raw, k0 + 1);
        const piece = raw.slice(k0, end);
        if (raw.charAt(k0 + 2) === '(' && piece.endsWith('))')) {
          add(piece, true);
          return end;
        }
        const inner = raw.slice(k0 + 2, Math.max(k0 + 2, end - 1));
        const sub = this.subParse(inner, 'cmd', piece, argIndex);
        subs.push(sub);
        if (sub.output !== null) {
          if (quoted) add(sub.output);
          else addSplit(sub.output, false, false);
          if (sub.output === '' && quoted) started = true;
        } else add(piece, true);
        return end;
      }
      if (nx === '{') {
        const end = this.endBraceIn(raw, k0 + 1);
        const inner = raw.slice(k0 + 2, Math.max(k0 + 2, end - 1));
        this.expandBraced(inner, quoted, add, addVal, raw.slice(k0, end), subs, argIndex);
        return end;
      }
      const m = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]|[@*#?$!-])/.exec(raw.slice(k0 + 1, k0 + 80));
      if (!m) {
        add('$');
        return k0 + 1;
      }
      const name = m[0];
      const end = k0 + 1 + name.length;
      if (name === '@' || name === '*') {
        if (this.env.positional.length > 0) addVal({ text: '', dynamic: false, glob: false, subs: [], fields: this.env.positional }, quoted);
        else add('$' + name, true);
        return end;
      }
      const v = this.lookup(name);
      if (v) addVal(v, quoted);
      else add('$' + name, true);
      return end;
    };

    let k = 0;
    const n = raw.length;
    while (k < n) {
      if (!this.tick()) break;
      const c = raw.charAt(k);
      if (c === '\\') {
        const nx = raw.charAt(k + 1);
        if (nx === '\n') k += 2;
        else if (nx === '') {
          k++;
        } else {
          add(nx);
          k += 2;
        }
      } else if (c === "'") {
        const end = raw.indexOf("'", k + 1);
        add(raw.slice(k + 1, end < 0 ? n : end));
        started = true;
        k = end < 0 ? n : end + 1;
      } else if (c === '"') {
        started = true;
        k++;
        while (k < n && raw.charAt(k) !== '"') {
          if (!this.tick()) break;
          const d = raw.charAt(k);
          if (d === '\\') {
            const nx = raw.charAt(k + 1);
            if (nx === '$' || nx === '`' || nx === '"' || nx === '\\') add(nx);
            else if (nx !== '\n') add('\\' + nx);
            k += 2;
          } else if (d === '$') {
            k = param(k, true);
          } else if (d === '`') {
            k = this.backtick(raw, k, true, add, addSplit, subs, argIndex);
          } else {
            add(d);
            k++;
          }
        }
        k++;
      } else if (c === '$') {
        const nx = raw.charAt(k + 1);
        if (nx === "'") {
          let j = k + 2;
          while (j < n && raw.charAt(j) !== "'") j += raw.charAt(j) === '\\' ? 2 : 1;
          add(decodeEscapes(raw.slice(k + 2, Math.min(j, n))));
          started = true;
          k = j + 1;
        } else if (nx === '"') {
          k++;
        } else k = param(k, false);
      } else if (c === '`') {
        k = this.backtick(raw, k, false, add, addSplit, subs, argIndex);
      } else if ((c === '<' || c === '>') && raw.charAt(k + 1) === '(') {
        const end = this.endParenIn(raw, k + 1);
        const piece = raw.slice(k, end);
        const sub = this.subParse(raw.slice(k + 2, Math.max(k + 2, end - 1)), 'proc', piece, argIndex);
        subs.push(sub);
        add(piece, true);
        k = end;
      } else if (c === '*' || c === '?') {
        add(c, false, true);
        k++;
      } else if ((c === '!' || c === '@' || c === '+') && raw.charAt(k + 1) === '(') {
        // bash patterns: !(a|b) is everything except a and b
        const end = Math.min(closeParen(raw, k + 1), n);
        add(raw.slice(k, end), false, true);
        k = end;
      } else if (c === '[' && raw.indexOf(']', k + 2) > 0 && raw !== '[' && raw !== '[[') {
        add(c, false, true);
        k++;
      } else {
        add(c);
        k++;
      }
    }
    flush();
    return out;
  }

  private endParenIn(raw: string, at: number): number {
    // Same walk as skipParen but over an arbitrary string.
    const r = new Reader(raw, this.env, this.budget, this.depth, []);
    return Math.min(r.skipParen(at), raw.length);
  }

  private endBraceIn(raw: string, at: number): number {
    const r = new Reader(raw, this.env, this.budget, this.depth, []);
    return Math.min(r.skipBrace(at), raw.length);
  }

  private backtick(
    raw: string,
    k: number,
    quoted: boolean,
    add: (s: string, d?: boolean, g?: boolean) => void,
    addSplit: (s: string, d: boolean, g: boolean) => void,
    subs: ShSub[],
    argIndex: number,
  ): number {
    let j = k + 1;
    let inner = '';
    while (j < raw.length && raw.charAt(j) !== '`') {
      if (raw.charAt(j) === '\\' && (raw.charAt(j + 1) === '`' || raw.charAt(j + 1) === '\\' || raw.charAt(j + 1) === '$')) {
        inner += raw.charAt(j + 1);
        j += 2;
      } else {
        inner += raw.charAt(j);
        j++;
      }
    }
    const piece = raw.slice(k, Math.min(j + 1, raw.length));
    const sub = this.subParse(inner, 'cmd', piece, argIndex);
    subs.push(sub);
    if (sub.output !== null) {
      if (quoted) add(sub.output);
      else addSplit(sub.output, false, false);
    } else add(piece, true);
    return j + 1;
  }

  private expandBraced(
    inner: string,
    quoted: boolean,
    add: (s: string, d?: boolean, g?: boolean) => void,
    addVal: (v: Val, quoted: boolean) => void,
    piece: string,
    subs: ShSub[],
    argIndex: number,
  ): void {
    if (inner.startsWith('#') || inner.startsWith('!')) {
      add(piece, true);
      return;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*])(\[[^\]]*\])?(.*)$/s.exec(inner);
    if (!m) {
      add(piece, true);
      return;
    }
    const name = m[1] ?? '';
    const index = m[2] ?? '';
    const op = m[3] ?? '';
    let v: Val | null;
    if (name === '@' || name === '*') {
      v = this.env.positional.length > 0 ? { text: '', dynamic: false, glob: false, subs: [], fields: this.env.positional } : null;
    } else v = this.lookup(name);
    if (v && index) {
      if (index === '[@]' || index === '[*]') {
        if (!v.fields) v = { ...v, fields: [v] };
      } else {
        const at = parseInt(index.slice(1, -1), 10);
        const f = v.fields ? v.fields[Number.isNaN(at) ? 0 : at] : at === 0 ? v : undefined;
        v = f ?? null;
      }
    } else if (v && v.fields && !index) {
      v = v.fields[0] ?? null;
    }
    const defaultOf = (rawDefault: string): Val => {
      const words = this.expandWord(rawDefault, subs, argIndex, true);
      const w = words[0];
      return valOf(w ? w.text : '', true, w ? w.glob : false);
    };
    if (!op) {
      if (v) addVal(v, quoted);
      else add('$' + name + index, true);
      return;
    }
    const om = /^(:?[-=?+])(.*)$/s.exec(op);
    if (om) {
      const kind = (om[1] ?? '').replace(':', '');
      const arg = om[2] ?? '';
      if (kind === '+') {
        if (v) addVal(defaultOf(arg), quoted);
        else add('', true);
        return;
      }
      if (v && name === 'TMPDIR' && !this.env.vars.has('TMPDIR') && (kind === '-' || kind === '=')) {
        // TMPDIR is often unset: a fallback outside the temp folders is what runs
        const dv = defaultOf(arg);
        addVal(dv.text === '' || /^(\/tmp|\/var\/tmp|\/private\/tmp|\$\{?(TMP|TEMP|RUNNER_TEMP)\b)/.test(dv.text) ? v : dv, quoted);
        return;
      }
      if (v) {
        addVal(v, quoted);
        return;
      }
      if (kind === '-' || kind === '=') {
        const dv = defaultOf(arg);
        addVal(dv, quoted);
        return;
      }
      add('$' + name, true);
      return;
    }
    // Trimming, replacement, case change, substring: the value is only roughly known.
    if (v) addVal({ ...v, dynamic: true }, quoted);
    else add('$' + name, true);
  }

  private expandOne(raw: string, subs: ShSub[]): Word {
    const words = this.expandWord(raw, subs, -1, true);
    return words[0] ?? { text: '', raw, dynamic: false, glob: false };
  }

  /* ---------------- grammar ---------------- */

  readScript(): ShNode {
    const node = this.readList(null, '');
    if (this.i < this.n) {
      // A stray closer. Step over it and keep reading so nothing after it hides.
      const items: ShNode[] = [node];
      let guard = 0;
      while (this.i < this.n && this.within(guard, 64)) {
        guard++;
        this.complete = false;
        this.i++;
        items.push(this.readList(null, ''));
      }
      return { t: 'seq', items };
    }
    return node;
  }

  private readList(stop: Set<string> | null, closer: '' | ')' | '}'): ShNode {
    const items: ShNode[] = [];
    while (this.i < this.n && this.tick()) {
      this.skipSeparators();
      if (this.i >= this.n) break;
      const c = this.src.charAt(this.i);
      if (c === ')') break;
      if (c === ';') break; // `;;` or `;&`
      const w = this.peekRawWord();
      if (stop && stop.has(w)) break;
      if (w === '}' && closer === '}') break;
      const before = this.i;
      const node = this.readAndOr();
      if (node) items.push(node);
      if (this.i === before) this.i++;
    }
    return items.length === 1 && items[0] ? items[0] : { t: 'seq', items };
  }

  private readAndOr(): ShNode | null {
    const items: ShNode[] = [];
    const start = this.mark();
    const first = this.readPipeline();
    if (first) items.push(first);
    // up to here everything runs for certain
    let sure: Mark | null = null;
    while (this.i < this.n && this.tick()) {
      this.skipBlanks();
      const two = this.src.substr(this.i, 2);
      if (two === '&&' || two === '||') {
        this.i += 2;
        this.skipNewlines();
        if (!sure && (two === '||' || !setsUp(items[items.length - 1]))) sure = this.mark();
        const next = this.readPipeline();
        if (next) items.push(next);
      } else if (this.src.charAt(this.i) === '&' && this.src.charAt(this.i + 1) !== '>') {
        this.i++;
        // the whole list runs in a shell of its own
        this.rollback(start);
        const last = items[items.length - 1];
        if (last && last.t === 'cmd') last.cmd.background = true;
        break;
      } else break;
    }
    if (sure) this.maySkip(sure);
    if (items.length === 0) return null;
    return items.length === 1 && items[0] ? items[0] : { t: 'seq', items };
  }

  private mark(): Mark {
    return { at: this.env.log.length, cwd: this.env.cwd, positional: this.env.positional };
  }

  /** Back to the state at `m`. Returns what was taken back. */
  private rollback(m: Mark): Changes {
    const { env } = this;
    const made = env.log.slice(m.at);
    for (let k = made.length - 1; k >= 0; k--) made[k]?.undo();
    env.log.length = m.at;
    const changes = { made, cwd: env.cwd, positional: env.positional };
    env.cwd = m.cwd;
    env.positional = m.positional;
    return changes;
  }

  private apply(c: Changes): void {
    for (const change of c.made) {
      change.redo();
      this.env.log.push(change);
    }
    this.env.cwd = c.cwd;
    this.env.positional = c.positional;
  }

  private changedSince(m: Mark): boolean {
    return this.env.log.length > m.at || this.env.cwd !== m.cwd || this.env.positional !== m.positional;
  }

  /** What was read since `m` may not run at all. */
  private maySkip(m: Mark): void {
    if (!this.changedSince(m)) return;
    this.env.varied = true;
    if (this.env.skipping) this.rollback(m);
  }

  /** One of several branches runs, and each starts from the same state. */
  private endBranch(from: Mark, kept: Changes[]): void {
    const changed = this.changedSince(from);
    const changes = this.rollback(from);
    if (changed) kept.push(changes);
  }

  /**
   * After the branches. One reading goes on with the last branch that changed
   * something, the other with the first, or with none when all may be skipped.
   */
  private goOnAfter(kept: Changes[], oneRuns: boolean): void {
    if (kept.length === 0) return;
    this.env.varied = true;
    const go = this.env.skipping ? (oneRuns ? kept[0] : undefined) : kept[kept.length - 1];
    if (go) this.apply(go);
  }

  private readPipeline(): ShNode | null {
    this.skipBlanks();
    while (this.peekRawWord() === '!') {
      this.i++;
      this.skipBlanks();
    }
    const items: ShNode[] = [];
    const start = this.mark();
    const first = this.readCommand();
    if (first) items.push(first);
    while (this.i < this.n && this.tick()) {
      this.skipBlanks();
      if (this.src.charAt(this.i) === '|' && this.src.charAt(this.i + 1) !== '|') {
        this.i++;
        if (this.src.charAt(this.i) === '&') this.i++;
        this.skipNewlines();
        // every command of a pipe has a shell of its own
        this.rollback(start);
        const next = this.readCommand();
        this.rollback(start);
        if (next) items.push(next);
        else break;
      } else break;
    }
    if (items.length === 0) return null;
    if (items.length === 1 && items[0]) return items[0];
    items.forEach((it, idx) => {
      if (it.t === 'cmd') {
        it.cmd.pipeIndex = idx;
        it.cmd.pipeLength = items.length;
      }
    });
    return { t: 'pipe', items };
  }

  /** The process substitution behind `< <(cmd)`: what it prints is what the reader before it is fed. */
  private fedBy(redirects: Redirect[], subs: ShSub[]): ShSub | null {
    for (const r of redirects) {
      if (r.op !== '<' || (r.fd !== undefined && r.fd !== 0)) continue;
      const s = subs.find((x) => x.kind === 'proc' && x.raw !== '' && r.target.raw === x.raw);
      if (s) return s;
    }
    return null;
  }

  private readTrailingRedirects(subs: ShSub[] = []): Redirect[] {
    const out: Redirect[] = [];
    while (this.i < this.n && this.tick()) {
      this.skipBlanks();
      const r = this.readRedirect(subs);
      if (!r) break;
      out.push(r);
    }
    return out;
  }

  private readRedirect(subs: ShSub[]): Redirect | null {
    const c0 = this.src.charCodeAt(this.i);
    // a digit, `&`, `<`, `>` or `{` can start a redirect; nothing else can
    if (!((c0 >= 48 && c0 <= 57) || c0 === 38 || c0 === 60 || c0 === 62 || c0 === 123)) return null;
    const m = /^(\d*|\{[A-Za-z_][A-Za-z0-9_]*\})(&>>|&>|>>|>\||>&|<<<|<<-|<<|<&|<>|>|<)/.exec(this.src.slice(this.i, this.i + (c0 === 123 ? 60 : 8)));
    if (!m) return null;
    const fdName = m[1] && m[1].startsWith('{') ? m[1].slice(1, -1) : undefined;
    const opText = m[2] ?? '>';
    if ((opText === '<' || opText === '>') && this.src.charAt(this.i + m[0].length) === '(') return null;
    this.i += m[0].length;
    const fd = m[1] && fdName === undefined ? parseInt(m[1], 10) : undefined;
    this.skipBlanks();
    const rawTarget = this.readRawWord();
    if (opText === '<<' || opText === '<<-') {
      const delim = rawTarget.replace(/\\(.)/g, '$1').replace(/['"]/g, '');
      const r: Redirect = { op: '<<', target: mkWord(delim, rawTarget), body: '' };
      if (fd !== undefined) r.fd = fd;
      // `<<EOF` runs the substitutions in its text, `<<'EOF'` does not
      this.pending.push({ r, delim, strip: opText === '<<-', subs: /['"\\]/.test(rawTarget) ? null : subs });
      return r;
    }
    const target = this.expandOne(rawTarget, subs);
    let op: Redirect['op'];
    if (opText === '&>>') op = '>>';
    else if (opText === '<>') op = '<';
    else op = opText as Redirect['op'];
    const r: ShRedirect = { op, target };
    if (fd !== undefined) r.fd = fd;
    if (fdName !== undefined) r.fdName = fdName;
    if (op === '<<<') r.body = target.text + '\n';
    return r;
  }

  private readCommand(): ShNode | null {
    this.skipBlanks();
    if (this.i >= this.n) return null;
    if (this.depth >= MAX_DEPTH) {
      tooDeep();
      this.complete = false;
      this.i = this.n;
      return null;
    }
    const c = this.src.charAt(this.i);
    if (c === '(') {
      if (this.src.charAt(this.i + 1) === '(') {
        const end = this.src.indexOf('))', this.i + 2);
        this.i = end < 0 ? this.n : end + 2;
        return { t: 'seq', items: [] };
      }
      this.i++;
      const before = this.mark();
      const body = this.readList(null, ')');
      this.rollback(before);
      if (this.src.charAt(this.i) === ')') this.i++;
      else this.complete = false;
      const redirects = this.readTrailingRedirects();
      return { t: 'group', body, redirects, subshell: true };
    }
    const w = this.peekRawWord();
    // `coproc rm -rf x`, `coproc NAME { ...; }`: the command runs in the background
    if (w === 'coproc') {
      this.i += 6;
      this.skipBlanks();
      if (/^[A-Za-z_]\w*[ \t]+([{(]|(while|until|for|if|case|select)[ \t])/.test(this.src.slice(this.i, this.i + 200))) {
        this.i += this.peekRawWord().length;
        this.skipBlanks();
      }
      return this.readCommand();
    }
    switch (w) {
      case '{': {
        this.i += 1;
        const body = this.readList(null, '}');
        if (!this.consumeWord('}')) this.complete = this.complete && this.i >= this.n ? false : this.complete;
        const redirects = this.readTrailingRedirects();
        return { t: 'group', body, redirects, subshell: false };
      }
      case 'if': {
        this.i += 2;
        const items: ShNode[] = [];
        items.push(this.readList(new Set(['then']), ''));
        this.consumeAfterSep('then');
        const from = this.mark();
        const kept: Changes[] = [];
        let hasElse = false;
        const branch = (stop: string[]): void => {
          items.push(this.readList(new Set(stop), ''));
          this.endBranch(from, kept);
        };
        branch(['elif', 'else', 'fi']);
        let guard = 0;
        while (this.within(guard++, 64)) {
          this.skipSeparators();
          const nx = this.peekRawWord();
          if (nx === 'elif') {
            this.i += 4;
            items.push(this.readList(new Set(['then']), ''));
            this.consumeAfterSep('then');
            branch(['elif', 'else', 'fi']);
          } else if (nx === 'else') {
            this.i += 4;
            hasElse = true;
            branch(['fi']);
          } else break;
        }
        this.goOnAfter(kept, hasElse);
        if (!this.consumeAfterSep('fi')) this.complete = false;
        const redirects = this.readTrailingRedirects();
        return { t: 'group', body: { t: 'seq', items }, redirects, subshell: false };
      }
      case 'while':
      case 'until': {
        this.i += 5;
        const head = this.readList(new Set(['do']), '');
        this.consumeAfterSep('do');
        const before = this.mark();
        const body = this.readList(new Set(['done']), '');
        this.maySkip(before);
        if (!this.consumeAfterSep('done')) this.complete = false;
        const subs: ShSub[] = [];
        const all = this.readTrailingRedirects(subs);
        const fed = this.fedBy(all, subs);
        const redirects = fed ? all.filter((r) => r.target.raw !== fed.raw) : all;
        const loop: ShNode = { t: 'loop', kind: 'while', head, body, redirects, varName: '' };
        // `while read f; do ...; done < <(find ...)` is the same as `find ... | while read f; ...`
        return fed ? { t: 'pipe', items: [fed.node, loop] } : loop;
      }
      case 'for':
      case 'select':
        return this.readFor(w.length);
      case 'case':
        return this.readCase();
      case 'function': {
        this.i += 8;
        this.skipBlanks();
        const name = this.readRawWord();
        this.skipBlanks();
        if (this.src.substr(this.i, 2) === '()') this.i += 2;
        return this.readFunctionBody(name);
      }
      case '[[': {
        const start = this.i;
        const end = this.src.indexOf(']]', this.i + 2);
        this.i = end < 0 ? this.n : end + 2;
        const subs: ShSub[] = [];
        const argv: Word[] = [mkWord('[[')];
        const inner = new Reader(this.src.slice(start + 2, end < 0 ? this.n : end), this.env, this.budget, this.depth + 1, this.commands);
        let guard = 0;
        while (inner.i < inner.n && this.within(guard++, 2000)) {
          inner.skipBlanks();
          if (inner.src.charAt(inner.i) === '\n') {
            inner.i++;
            continue;
          }
          const rw = inner.readRawWord();
          if (!rw) {
            inner.i++;
            continue;
          }
          for (const x of this.expandWord(rw, subs, argv.length, true)) argv.push({ ...x, glob: false });
        }
        const cmd = this.makeCommand('[[', argv, [], [], subs, this.src.slice(start, this.i));
        return { t: 'cmd', cmd };
      }
      default:
        return this.readSimple();
    }
  }

  private consumeAfterSep(word: string): boolean {
    this.skipSeparators();
    return this.consumeWord(word);
  }

  private readFunctionBody(name: string): ShNode | null {
    this.skipNewlines();
    const start = this.i;
    // read once here, where nothing runs yet
    const before = this.mark();
    const body = this.readCommand();
    this.rollback(before);
    const text = this.src.slice(start, this.i);
    if (name) this.env.funcs.set(name, text);
    return body;
  }

  private readFor(kwLen: number): ShNode {
    this.i += kwLen;
    this.skipBlanks();
    const subs: ShSub[] = [];
    let name = '';
    let values: Val[] | null = null;
    if (this.src.substr(this.i, 2) === '((') {
      const end = this.src.indexOf('))', this.i + 2);
      this.i = end < 0 ? this.n : end + 2;
    } else {
      name = this.readRawWord();
      this.skipBlanks();
      if (this.peekRawWord() === 'in') {
        this.i += 2;
        values = [];
        let guard = 0;
        while (this.i < this.n && this.within(guard++, 2000)) {
          this.skipBlanks();
          const ch = this.src.charAt(this.i);
          if (ch === ';' || ch === '\n' || ch === '') break;
          const rw = this.readRawWord();
          if (!rw) {
            this.i++;
            continue;
          }
          for (const r of this.braceExpand(rw)) {
            for (const x of this.expandWord(r, subs, -1)) values.push(valOf(x.text, x.dynamic, x.glob, subs.slice()));
          }
        }
      } else if (this.env.positional.length > 0) values = this.env.positional.slice();
    }
    this.skipSeparators();
    // `for x in y:` of another language has no `do`: its lines are read once, not as rounds
    const opened = this.consumeWord('do') || this.consumeWord('{');
    const bodyStart = this.i;
    const first = values && values[0] ? values[0] : valOf('$' + name, true);
    if (name) this.env.vars.set(name, first);
    const before = this.mark();
    const bodies: ShNode[] = [this.readList(new Set(['done']), '}')];
    const bodyEnd = this.i;
    if (!this.consumeAfterSep('done')) {
      if (!this.consumeWord('}')) this.complete = false;
    }
    if (opened && /^\w+$/.test(name) && values && values.length > 1 && this.depth < MAX_DEPTH) {
      const bodyText = this.src.slice(bodyStart, bodyEnd);
      // a round that never looks at the loop's name, or a bare counter, is the same round again
      const looks = this.env.funcs.size > 0 || /(^|[;&|\n{(])\s{0,99}eval\s/.test(bodyText) || new RegExp('\\$[({]*[#!]?' + name + '\\b|\\b' + name + '\\b[^\\n]*\\)\\)').test(bodyText);
      const counts = values.every((v) => /^\d+$/.test(v.text));
      const limit = Math.min(values.length, looks ? (counts ? 2 : 48) : 1);
      if (looks && !counts && limit < values.length) miss();
      for (let k = 1; k < limit; k++) {
        const v = values[k];
        if (!v) continue;
        this.env.vars.set(name, v);
        const sub = new Reader(bodyText, this.env, this.budget, this.depth + 1, this.commands);
        bodies.push(sub.readList(new Set(['done']), '}'));
      }
    }
    this.maySkip(before);
    const redirects = this.readTrailingRedirects();
    const head: ShNode | null = subs.length > 0 ? { t: 'seq', items: subs.map((s) => s.node) } : null;
    const items = values ? values.slice(0, 64).map((v) => mkWord(v.text, v.text, v.dynamic, v.glob)) : [];
    return { t: 'loop', kind: 'for', head, body: bodies.length === 1 && bodies[0] ? bodies[0] : { t: 'seq', items: bodies }, redirects, varName: name, items };
  }

  private readCase(): ShNode {
    this.i += 4;
    this.skipBlanks();
    const subs: ShSub[] = [];
    const subject = this.readRawWord();
    if (subject) this.expandWord(subject, subs, -1, true);
    this.skipNewlines();
    this.consumeWord('in');
    const items: ShNode[] = subs.map((s) => s.node);
    const from = this.mark();
    const kept: Changes[] = [];
    let guard = 0;
    while (this.i < this.n && this.within(guard++, 2000)) {
      this.skipSeparators();
      while (this.src.charAt(this.i) === ';') this.i++;
      this.skipSeparators();
      if (this.i >= this.n) break;
      if (this.peekRawWord() === 'esac') {
        this.i += 4;
        break;
      }
      // pattern list up to the closing paren
      if (this.src.charAt(this.i) === '(') this.i++;
      let pg = 0;
      while (this.i < this.n && this.src.charAt(this.i) !== ')' && pg++ < 128) {
        this.skipBlanks();
        const before = this.i;
        this.readRawWord();
        this.skipBlanks();
        if (this.src.charAt(this.i) === '|') this.i++;
        if (this.i === before) this.i++;
      }
      if (pg > 128) miss();
      if (this.src.charAt(this.i) === ')') this.i++;
      items.push(this.readList(new Set(['esac']), ''));
      this.endBranch(from, kept);
      if (this.src.substr(this.i, 3) === ';;&') this.i += 3;
      else if (this.src.substr(this.i, 2) === ';;' || this.src.substr(this.i, 2) === ';&') this.i += 2;
    }
    this.goOnAfter(kept, kept.length > 1);
    const redirects = this.readTrailingRedirects();
    return { t: 'group', body: { t: 'seq', items }, redirects, subshell: false };
  }

  private makeCommand(nameText: string, argv: Word[], assigns: Array<{ name: string; value: Word }>, redirects: Redirect[], subs: ShSub[], raw: string): ShCommand {
    const cmd: ShCommand = {
      name: argv.length > 0 ? baseName(nameText) : '',
      argv,
      assigns,
      redirects,
      pipeIndex: 0,
      pipeLength: 1,
      raw,
      subs,
      cwd: this.env.cwd,
      background: false,
    };
    this.commands.push(cmd);
    return cmd;
  }

  private parseAssign(raw: string, subs: ShSub[]): { name: string; value: Word; val: Val } | null {
    const m = ASSIGN_RE.exec(raw);
    if (!m) return null;
    const name = (/^[A-Za-z_][A-Za-z0-9_]*/.exec(raw) ?? [''])[0];
    const rhs = raw.slice(m[0].length);
    const mySubs: ShSub[] = [];
    if (rhs.startsWith('(') && rhs.endsWith(')')) {
      const inner = new Reader(rhs.slice(1, -1), this.env, this.budget, this.depth + 1, this.commands);
      const fields: Val[] = [];
      let guard = 0;
      while (inner.i < inner.n && this.within(guard++, 2000)) {
        inner.skipBlanks();
        if (inner.src.charAt(inner.i) === '\n') {
          inner.i++;
          continue;
        }
        const rw = inner.readRawWord();
        if (!rw) {
          inner.i++;
          continue;
        }
        for (const x of this.expandWord(rw, mySubs, -1)) fields.push(valOf(x.text, x.dynamic, x.glob));
      }
      for (const s of mySubs) subs.push(s);
      const joined = fields.map((f) => f.text).join(' ');
      return { name, value: mkWord(joined, rhs), val: { text: fields[0]?.text ?? '', dynamic: fields.some((f) => f.dynamic), glob: false, subs: mySubs, fields } };
    }
    const value = this.expandOne(rhs, mySubs);
    for (const s of mySubs) subs.push(s);
    return { name, value, val: valOf(value.text, value.dynamic, value.glob, mySubs) };
  }

  private readSimple(): ShNode | null {
    const start = this.i;
    const assigns: Array<{ name: string; value: Word }> = [];
    const assignVals: Array<{ name: string; val: Val }> = [];
    const argv: Word[] = [];
    const redirects: Redirect[] = [];
    const subs: ShSub[] = [];
    let firstRawEnd = -1;
    let firstRaw = '';
    while (this.i < this.n) {
      if (!this.tick()) break;
      this.skipBlanks();
      if (this.i >= this.n) break;
      const c = this.src.charAt(this.i);
      if (c === '\n' || c === ';' || c === '|' || c === ')') break;
      if (c === '&' && this.src.charAt(this.i + 1) !== '>') break;
      if (c === '(') {
        // name() { ... }
        const m = /^\(\s*\)/.exec(this.src.slice(this.i, this.i + 16));
        if (m && argv.length === 1 && assigns.length === 0) {
          this.i += m[0].length;
          return this.readFunctionBody(argv[0]?.text ?? '');
        }
        break;
      }
      const r = this.readRedirect(subs);
      if (r) {
        redirects.push(r);
        continue;
      }
      const raw = this.readRawWord();
      if (!raw) {
        this.i++;
        continue;
      }
      if (argv.length === 0 && ASSIGN_RE.test(raw)) {
        const a = this.parseAssign(raw, subs);
        if (a) {
          assigns.push({ name: a.name, value: a.value });
          assignVals.push({ name: a.name, val: a.val });
          continue;
        }
      }
      const wasEmpty = argv.length === 0;
      for (const piece of this.braceExpand(raw)) {
        for (const w of this.expandWord(piece, subs, argv.length)) argv.push(w);
      }
      if (wasEmpty && argv.length > 0) {
        firstRaw = raw;
        firstRawEnd = this.i;
      }
    }
    const rawText = this.src.slice(start, this.i);
    if (argv.length === 0 && assigns.length === 0 && redirects.length === 0) return null;

    // alias used as the command word. A shell applies it only from the next line on, and a script not at all.
    if (argv.length > 0 && firstRawEnd >= 0 && this.env.aliases.has(firstRaw)) this.env.varied = true;
    if (argv.length > 0 && firstRawEnd >= 0 && !this.env.skipping && this.env.aliases.has(firstRaw) && this.depth < MAX_DEPTH) {
      const body = this.env.aliases.get(firstRaw) ?? '';
      const rest = this.src.slice(firstRawEnd, this.i);
      this.env.aliases.delete(firstRaw);
      const sub = new Reader(body + ' ' + rest, this.env, this.budget, this.depth + 1, this.commands);
      const node = sub.readScript();
      this.env.aliases.set(firstRaw, body);
      return node;
    }

    const fed = argv.length > 0 ? this.fedBy(redirects, subs) : null;
    const cmd = this.makeCommand(argv[0]?.text ?? '', argv, assigns, fed ? redirects.filter((r) => r.target.raw !== fed.raw) : redirects, fed ? subs.filter((x) => x !== fed) : subs, rawText);
    const node: ShNode = fed ? { t: 'pipe', items: [fed.node, { t: 'cmd', cmd }] } : { t: 'cmd', cmd };
    if (argv.length === 0) {
      for (const a of assignVals) this.env.vars.set(a.name, a.val);
      return node;
    }
    return this.applyBuiltin(cmd, node);
  }

  private applyBuiltin(cmd: ShCommand, node: ShNode): ShNode {
    const args = cmd.argv.slice(1);
    switch (cmd.name) {
      case 'export':
      case 'declare':
      case 'local':
      case 'readonly':
      case 'typeset':
        args.forEach((w, idx) => {
          const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w.text);
          if (cmd.name === 'export' || args.some((x) => /^-[A-Za-z]*x/.test(x.text))) this.env.exported.add(m && m[1] ? m[1] : w.text);
          if (m && m[1]) {
            const mine = cmd.subs.filter((s) => s.argIndex === idx + 1);
            this.env.vars.set(m[1], valOf(m[2] ?? '', w.dynamic, w.glob, mine));
          }
        });
        break;
      case 'set': {
        const at = args.findIndex((w) => w.text === '--');
        if (at >= 0) this.env.positional = args.slice(at + 1).map((w) => valOf(w.text, w.dynamic, w.glob));
        break;
      }
      case 'shift':
        this.env.positional = this.env.positional.slice(1);
        break;
      case 'alias':
        for (const w of args) {
          const m = /^([^=\s]+)=(.*)$/s.exec(w.text);
          if (m && m[1]) this.env.aliases.set(m[1], m[2] ?? '');
        }
        break;
      case 'unset':
        for (const w of args) this.env.vars.delete(w.text);
        break;
      case 'read':
        for (const w of args) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(w.text)) this.env.vars.set(w.text, valOf('$' + w.text, true));
        }
        break;
      case 'cd':
      case 'pushd': {
        const target = args.filter((w) => !/^-[LPe@]+$/.test(w.text) && w.text !== '--')[0];
        if (!target) this.env.cwd = '~';
        else if (target.text === '-') this.env.cwd = '';
        else if (/^"?\$\{[A-Za-z_][A-Za-z0-9_]*:?\?/.test(target.raw) && /^\$[A-Za-z_]/.test(target.text)) {
          // `cd "${X:?}"` stops the script when X is empty: keep that visible
          this.env.cwd = target.text.replace(/^\$([A-Za-z_][A-Za-z0-9_]*)/, '${$1:?}');
        }
        else this.env.cwd = joinCwd(this.env.cwd, target.text);
        break;
      }
      default: {
        const fname = cmd.argv[0]?.text ?? '';
        const body = this.env.funcs.get(fname);
        if (body !== undefined && this.depth < MAX_DEPTH) {
          cmd.called = true;
          const saved = this.env.positional;
          this.env.positional = args.map((w) => valOf(w.text, w.dynamic, w.glob));
          this.env.funcs.delete(fname);
          const sub = new Reader(body, this.env, this.budget, this.depth + 1, this.commands);
          const called = sub.readScript();
          this.env.funcs.set(fname, body);
          this.env.positional = saved;
          return { t: 'seq', items: [node, called] };
        }
      }
    }
    return node;
  }
}

/** Read a shell command line. Never throws. */
export function parseShell(source: string, opts: ParseOptions = {}): ParseResult {
  const commands: ShCommand[] = [];
  const empty: ShNode = { t: 'seq', items: [] };
  if (typeof source !== 'string') return { root: empty, commands, complete: false, unread: '', vars: new Map(), exported: new Set(), varied: false };
  const src = cutTo(source, 200_000);
  spend(src.length * 6);
  const log: Change[] = [];
  const env: Env = {
    log,
    skipping: opts.skipping === true,
    varied: false,
    vars: new LoggedMap(log),
    funcs: new LoggedMap(log),
    aliases: new LoggedMap(log),
    positional: (opts.positional ?? []).map((w) => valOf(w.text, w.dynamic, w.glob)),
    cwd: opts.cwd ?? '',
    exported: new Set(),
  };
  if (opts.vars) for (const [k, w] of opts.vars) env.vars.set(k, valOf(w.text, w.dynamic, w.glob));
  const outVars = (): Map<string, Word> => {
    const out = new Map<string, Word>();
    for (const [k, v] of env.vars) if (v.text.length >= 4000) miss();
    else out.set(k, mkWord(v.fields ? v.fields.map((f) => f.text).join(' ') : v.text, v.text, v.dynamic, v.glob));
    return out;
  };
  const budget: Budget = { steps: 0, max: 40_000 + src.length * 40, blown: false };
  try {
    const reader = new Reader(src, env, budget, 0, commands);
    const root = reader.readScript();
    const complete = reader.complete && !budget.blown && src.length === source.length;
    const unread = complete ? '' : src.slice(Math.min(reader.pos, src.length)) || (src.length < source.length ? source.slice(src.length, src.length + 200) : '');
    return { root, commands, complete, unread, vars: outVars(), exported: env.exported, varied: env.varied };
  } catch {
    return { root: empty, commands, complete: false, unread: src, vars: new Map(), exported: new Set(), varied: false };
  }
}

/** Does this step always work, so that what follows it after `&&` runs too? */
function setsUp(node: ShNode | undefined): boolean {
  return node?.t === 'cmd' && (node.cmd.name === '' || SETS_UP.test(node.cmd.name));
}

/** Every simple command under a node, in reading order (substitutions excluded). */
export function commandsOf(node: ShNode | null, out: ShCommand[] = []): ShCommand[] {
  if (!node) return out;
  switch (node.t) {
    case 'cmd':
      out.push(node.cmd);
      break;
    case 'pipe':
    case 'seq':
      for (const it of node.items) commandsOf(it, out);
      break;
    case 'group':
      commandsOf(node.body, out);
      break;
    case 'loop':
      commandsOf(node.head, out);
      commandsOf(node.body, out);
      break;
  }
  return out;
}
