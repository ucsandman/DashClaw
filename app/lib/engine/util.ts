/**
 * Effect engine: helpers and internal types shared by the core modules
 * (shell.ts, spec.ts, handlers.ts, verdict.ts).
 *
 * Nothing here is part of the public contract in types.ts. The Python mirror
 * keeps the same names (hooks/dashclaw_engine/util.py); the interfaces below are
 * plain dicts there.
 */

import type { Ctx, Dialect, Effect, EffectKind, Level, Script, SpecEntry, ToolSpec } from './types';

/* ------------------------------------------------------------------ */
/* Internal types                                                       */
/* ------------------------------------------------------------------ */

/** What is known about data moving through a pipe, a variable, a substitution or a file. */
export interface Flow {
  /** Literal name of the secret source in the call (".env"), '' when the data is not secret. */
  secret: string;
  /** 'file' for a secret store on disk, 'env' for the whole process environment, 'cred' for one named credential, '' otherwise. */
  secretKind: string;
  /** The read effect that produced the secret. It is raised or dropped when the flow reaches a sink. */
  fx: Effect | null;
  /** Literal content when the engine knows it, else null. */
  text: string | null;
  /** True once the data went through a decoder. */
  decoded: boolean;
  /** URL or host the data was downloaded from, '' when local. */
  net: string;
  /** Host class of net. */
  netClass: string;
  /** A glob standing for the file names the data lists ("./*.pyc"), '' when it is not a list of files. */
  list: string;
  /** Rule and phrase to report when the data is printed. '' for the usual ones. */
  rule: string;
  say: string;
}

/** One expanded word of a command. */
export interface Arg {
  /** Best reading of the value. Unknown parts stay as "$NAME" or "$()". */
  text: string;
  /** Text for explanations: as written, with variables set in the same call filled in. */
  show: string;
  /** True when part of the value is only known at run time. */
  dyn: boolean;
  /** True when an unquoted glob character is present. */
  glob: boolean;
  /** True when the word was written with quotes around all of it. */
  quoted: boolean;
  /** Data carried in from a substitution or a variable. */
  flow: Flow | null;
  /** PowerShell script block written as an argument or stored in a variable, else null. */
  block: Script | null;
  /** Members of a PowerShell array written with commas, else null. */
  items: Arg[] | null;
}

export interface Opt {
  /** Flag as written ("-f", "--force", "-rf"). */
  name: string;
  /** Its value, when the flag takes one. */
  value: Arg | null;
}

/** A command after flag parsing. */
export interface Inv {
  /** Canonical tool name, lower case. */
  tool: string;
  /** Words after the command name. */
  args: Arg[];
  /** Flags in order. */
  opts: Opt[];
  /** Positionals after the matched subcommand. */
  pos: Arg[];
  /** Words after a "--", or null when there is none. */
  dashed: Arg[] | null;
  /** Matched subcommand path ('' when none). */
  sub: string;
  /** The matched table entry with its overrides applied. */
  entry: SpecEntry;
  spec: ToolSpec;
  /** Standard input of the command. */
  stdin: Flow | null;
  /** Where standard output goes: 'tty', 'pipe', 'capture', 'file', 'null'. */
  out: string;
  /** NAME=value words written in front of the command. */
  env: Record<string, Arg>;
}

export interface WalkApi {
  /** Analyse a list of words as a command of its own. */
  runArgs: (w: Walk, args: Arg[], stdin: Flow | null, out: string) => Flow | null;
  /** Analyse shell text. */
  runText: (w: Walk, text: string, dialect: Dialect, stdin: Flow | null, out: string) => Flow | null;
  /** Analyse source code of an interpreter. Returns what it prints. */
  runCode: (w: Walk, lang: string, src: string, tool: string, stdin: Flow | null, out: string) => Flow | null;
  /** Analyse SQL text aimed at the target named by envWords. */
  runSql: (w: Walk, text: string, envWords: string[], tool: string, dialect: string) => void;
  /** True when the knowledge tables have an entry for this program name. */
  hasTool: (name: string) => boolean;
}

/** Mutable state of one analysis. */
export interface Walk {
  ctx: Ctx;
  dialect: Dialect;
  depth: number;
  effects: Effect[];
  understood: boolean;
  /** Evidence flags that no single effect carries (privilege, script_content, ...). */
  flags: string[];
  vars: Record<string, Arg>;
  funcs: Record<string, Script>;
  /** Data written to files earlier in the call, by path as written. */
  files: Record<string, Flow>;
  /** Working directory after any cd, '' when it is not known any more. */
  cwd: string;
  /** True while the commands run on another machine or in a container. */
  remote: boolean;
  /** True inside sudo or doas. */
  sudo: boolean;
  /** NAME=value words in front of the command being analysed. */
  env: Record<string, Arg>;
  /** Standard input of the command whose words are being expanded. */
  feed: Flow | null;
  /** Data behind the "$()" marks of a nested command line. */
  carried: Flow | null;
  /** Functions being run, to stop recursion. */
  calls: string[];
  /** Functions that were run at least once. */
  called: string[];
  /** Container folders that are really host folders. */
  mounts: Mount[];
  /** Commands analysed so far. Past a limit the call counts as unreadable. */
  steps: number;
  api: WalkApi;
}

export interface Mount {
  /** Absolute path inside the container. */
  inside: string;
  /** Host path as written. */
  host: string;
}

export type Handler = (w: Walk, inv: Inv) => Flow | null;

/* ------------------------------------------------------------------ */
/* Text                                                                 */
/* ------------------------------------------------------------------ */

const UPPER_RE = /[A-Z]/;
const UPPER_ALL_RE = /[A-Z]/g;

// port: str.translate over A-Z only, never str.lower()
export function lowerAscii(s: string): string {
  if (!UPPER_RE.test(s)) return s;
  return s.replace(UPPER_ALL_RE, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** Own property of a plain table, or null. port: dict.get */
export function own<T>(table: Record<string, T>, key: string): T | null {
  if (!Object.prototype.hasOwnProperty.call(table, key)) return null;
  const v = table[key];
  return v === undefined ? null : v;
}

export function has(list: string[], item: string): boolean {
  return list.indexOf(item) >= 0;
}

export function addOnce(list: string[], item: string): void {
  if (list.indexOf(item) < 0) list.push(item);
}

/** Last path segment, for either separator. */
export function baseName(p: string): string {
  let s = p;
  while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) s = s.slice(0, s.length - 1);
  const a = s.lastIndexOf('/');
  const b = s.lastIndexOf('\\');
  const cut = a > b ? a : b;
  return cut < 0 ? s : s.slice(cut + 1);
}

/** Program names that a project also uses for its own scripts ("./test", "scripts/build"). */
export const COMMON_NAMES = [
  'act', 'at', 'batch', 'break', 'build', 'cal', 'clear', 'code', 'column', 'convert', 'date', 'dev', 'env', 'exit', 'expect', 'false', 'file', 'format', 'free',
  'go', 'groups', 'hash', 'help', 'history', 'host', 'id', 'init', 'install', 'join', 'kill', 'link', 'links', 'local', 'look', 'make', 'migrate', 'mount', 'net',
  'open', 'print', 'read', 'record', 'render', 'reset', 'route', 'run', 'script', 'sensors', 'serve', 'service', 'set', 'slack', 'sort', 'split', 'stack',
  'standard', 'start', 'stat', 'step', 'strip', 'sync', 'test', 'time', 'top', 'tree', 'true', 'type', 'unlink', 'users', 'view', 'wait', 'watch', 'where', 'which',
];

const EXE_SUFFIXES = ['.exe', '.cmd', '.bat', '.com'];

/** Program name used for the knowledge tables: base name, lower case, no Windows suffix. */
export function toolName(word: string): string {
  let name = lowerAscii(baseName(word));
  for (const suffix of EXE_SUFFIXES) {
    if (name.endsWith(suffix) && name.length > suffix.length) {
      name = name.slice(0, name.length - suffix.length);
      break;
    }
  }
  return name;
}

/** A target as it may appear in a sentence. A dash with spaces around it would read as punctuation. */
export function showTarget(t: string): string {
  if (t.length > 80 || t.indexOf('\n') >= 0 || t.indexOf('\r') >= 0) return 'a long value';
  if (t === '$()') return 'something chosen at run time';
  if (t.indexOf('$()') >= 0) return showTarget(t.split('$()').join('$(...)'));
  if (t.indexOf(' - ') >= 0 || t.indexOf(' -- ') >= 0 || t.indexOf('\u2013') >= 0 || t.indexOf('\u2014') >= 0) return 'a long value';
  return t;
}

/** Fill {slots} of a phrase. Unknown slots are left alone. */
export function fill(say: string, slots: Record<string, string>): string {
  if (say.indexOf('{') < 0) return say;
  let out = '';
  let i = 0;
  while (i < say.length) {
    const open = say.indexOf('{', i);
    if (open < 0) {
      out += say.slice(i);
      break;
    }
    const close = say.indexOf('}', open);
    if (close < 0) {
      out += say.slice(i);
      break;
    }
    out += say.slice(i, open);
    const key = say.slice(open + 1, close);
    const value = own(slots, key);
    out += value === null ? say.slice(open, close + 1) : value;
    i = close + 1;
  }
  return out;
}

/** Fill the {target} slot of a phrase. */
export function sayT(say: string, target: string): string {
  return fill(say, { target: showTarget(target) });
}

/* ------------------------------------------------------------------ */
/* Effects, arguments, flows                                            */
/* ------------------------------------------------------------------ */

export function fx(kind: EffectKind, op: string, tool: string, target: string, targetClass: string, level: Level, rule: string, say: string): Effect {
  return { kind: kind, op: op, tool: tool, target: target, targetClass: targetClass, level: level, rule: rule, say: say };
}

export function emit(w: Walk, e: Effect): Effect {
  w.effects.push(e);
  return e;
}

export function mkArg(text: string): Arg {
  return { text: text, show: text, dyn: false, glob: false, quoted: false, flow: null, block: null, items: null };
}

/** A piece of another word (the value of --flag=value). */
export function subArg(a: Arg, text: string): Arg {
  return { text: text, show: text, dyn: a.dyn, glob: a.glob, quoted: a.quoted, flow: a.flow, block: null, items: null };
}

export function mkFlow(): Flow {
  return { secret: '', secretKind: '', fx: null, text: null, decoded: false, net: '', netClass: '', list: '', rule: '', say: '' };
}

/** The output of a command that lists files, as one glob. */
export function listFlow(list: string): Flow {
  const f = mkFlow();
  f.list = list;
  return f;
}

export function textFlow(text: string): Flow {
  const f = mkFlow();
  f.text = text;
  return f;
}

/** Combine two flows that end up in the same stream. */
export function mergeFlow(a: Flow | null, b: Flow | null): Flow | null {
  if (a === null) return b;
  if (b === null) return a;
  const f = mkFlow();
  const lead = a.secret !== '' ? a : b;
  f.secret = lead.secret;
  f.secretKind = lead.secretKind;
  f.fx = lead.fx;
  f.rule = lead.rule;
  f.say = lead.say;
  f.text = a.text !== null && b.text !== null ? a.text + b.text : null;
  f.decoded = a.decoded || b.decoded;
  const net = a.net !== '' ? a : b;
  f.net = net.net;
  f.netClass = net.netClass;
  f.list = a.list !== '' ? a.list : b.list;
  return f;
}

/** A flow that keeps where the data came from but not its text (after a transform). */
export function passFlow(a: Flow | null): Flow | null {
  if (a === null) return null;
  if (a.secret === '' && a.net === '' && !a.decoded) return null;
  const f = mkFlow();
  f.secret = a.secret;
  f.secretKind = a.secretKind;
  f.fx = a.fx;
  f.rule = a.rule;
  f.say = a.say;
  f.decoded = a.decoded;
  f.net = a.net;
  f.netClass = a.netClass;
  return f;
}

/* ------------------------------------------------------------------ */
/* Flags                                                                */
/* ------------------------------------------------------------------ */

const BUNDLE_RE = /^-[A-Za-z]+$/;

/** True when the written flag `name` stands for `flag` ("-rf" holds "-r"; "--force=1" is "--force"). */
export function flagIs(name: string, flag: string): boolean {
  if (name === flag) return true;
  if (flag.length === 2 && flag.charAt(0) === '-' && flag.charAt(1) !== '-') {
    if (name.length > 2 && name.charAt(1) !== '-' && BUNDLE_RE.test(name)) return name.indexOf(flag.charAt(1), 1) >= 0;
    return false;
  }
  return name.length > flag.length && name.startsWith(flag) && name.charAt(flag.length) === '=';
}

export function optHas(opts: Opt[], flags: string[]): boolean {
  for (const o of opts) {
    for (const f of flags) {
      if (flagIs(o.name, f)) return true;
    }
  }
  return false;
}

/** Value of the first of these flags that is present, or null. */
export function optValue(opts: Opt[], flags: string[]): Arg | null {
  for (const o of opts) {
    if (o.value === null) continue;
    for (const f of flags) {
      if (flagIs(o.name, f)) return o.value;
    }
  }
  return null;
}

/** Every value given for these flags. */
export function optValues(opts: Opt[], flags: string[]): Arg[] {
  const out: Arg[] = [];
  for (const o of opts) {
    if (o.value === null) continue;
    for (const f of flags) {
      if (flagIs(o.name, f)) {
        out.push(o.value);
        break;
      }
    }
  }
  return out;
}

export function isFlagText(t: string): boolean {
  return t.length > 1 && t.charAt(0) === '-';
}

export interface Split {
  opts: Opt[];
  pos: Arg[];
  dashed: Arg[] | null;
}

/** Split words into flags and positionals. valueFlags consume the next word. */
export function splitArgs(args: Arg[], valueFlags: string[]): Split {
  const opts: Opt[] = [];
  const pos: Arg[] = [];
  let dashed: Arg[] | null = null;
  let i = 0;
  while (i < args.length) {
    const a = args[i] as Arg;
    i += 1;
    const t = a.text;
    if (dashed !== null) {
      dashed.push(a);
      pos.push(a);
      continue;
    }
    if (t === '--' && !a.quoted) {
      dashed = [];
      continue;
    }
    if (!isFlagText(t)) {
      pos.push(a);
      continue;
    }
    const eq = t.indexOf('=');
    if (t.charAt(1) === '-' && eq > 0) {
      opts.push({ name: t.slice(0, eq), value: subArg(a, t.slice(eq + 1)) });
      continue;
    }
    if (has(valueFlags, t)) {
      const next = i < args.length ? (args[i] as Arg) : null;
      if (next !== null) i += 1;
      opts.push({ name: t, value: next });
      continue;
    }
    if (t.charAt(1) !== '-' && t.length > 2) {
      if (eq > 0 && has(valueFlags, t.slice(0, eq))) {
        // -var=value: a long flag written with one dash
        opts.push({ name: t.slice(0, eq), value: subArg(a, t.slice(eq + 1)) });
        continue;
      }
      const head = t.slice(0, 2);
      if (has(valueFlags, head)) {
        // -ofile, -n5, -hlocalhost
        opts.push({ name: head, value: subArg(a, t.charAt(2) === '=' ? t.slice(3) : t.slice(2)) });
        continue;
      }
      if (BUNDLE_RE.test(t) && has(valueFlags, '-' + t.charAt(t.length - 1))) {
        // -xzf file: the last letter of a bundle takes the value
        const next = i < args.length ? (args[i] as Arg) : null;
        if (next !== null) i += 1;
        opts.push({ name: t, value: next });
        continue;
      }
    }
    opts.push({ name: t, value: null });
  }
  return { opts: opts, pos: pos, dashed: dashed };
}

/** Join the display text of words. */
export function joinShow(args: Arg[]): string {
  let out = '';
  for (const a of args) out += (out === '' ? '' : ' ') + a.show;
  return out;
}

export function joinText(args: Arg[]): string {
  let out = '';
  for (const a of args) out += (out === '' ? '' : ' ') + a.text;
  return out;
}

export function anyDyn(args: Arg[]): boolean {
  for (const a of args) {
    if (a.dyn) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Positional parameters                                                */
/* ------------------------------------------------------------------ */

const PARAM_RE = /^(?:[0-9]+|@|\*|args)$/;

export function copyVars(vars: Record<string, Arg>): Record<string, Arg> {
  const out: Record<string, Arg> = {};
  for (const k of Object.keys(vars)) out[k] = vars[k] as Arg;
  return out;
}

/** Set $1..$n, $@ and $args for a function, a script or a script block. Returns the old variables. */
export function pushParams(w: Walk, args: Arg[]): Record<string, Arg> {
  const old = w.vars;
  const vars = copyVars(old);
  const all = mkArg('');
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as Arg;
    vars[String(i + 1)] = a;
    all.text += (i === 0 ? '' : ' ') + a.text;
    all.show += (i === 0 ? '' : ' ') + a.show;
    all.dyn = all.dyn || a.dyn;
    all.glob = all.glob || a.glob;
    all.flow = mergeFlow(all.flow, a.flow);
  }
  vars['@'] = all;
  vars['*'] = all;
  vars['args'] = all;
  w.vars = vars;
  return old;
}

/** Variables a function set stay set, its parameters do not. */
export function popParams(w: Walk, old: Record<string, Arg>): void {
  const now = w.vars;
  for (const k of Object.keys(now)) {
    if (!PARAM_RE.test(k)) continue;
    const was = own(old, k);
    if (was === null) delete now[k];
    else now[k] = was;
  }
}
