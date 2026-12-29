/**
 * Guard engine: effects of file tools.
 *
 * rm, find, mv, cp, dd, mkfs, shred, truncate, tee, chmod, chown, ln, rsync,
 * tar, unzip, sed -i, rimraf, trash, and redirects that truncate. Each effect
 * names its target, the class of that target, whether it covers many things,
 * and its label under the labelling guide.
 *
 * Pure and synchronous. Never throws.
 */
import { firstOf, more, spend } from './work';
import type { Effect, EffectKind, Harm, PathClass, Redirect, SimpleCommand, Word } from './types';
import type { ListWord, ShCommand, ShNode } from './parse';
import { commandsOf, mkWord } from './parse';
import { classifyPath, endsInCatchAll, isNullDevice, isRemoteSpec, normalizePath } from './targets';
import { stripPrefix } from './wrap';

/** What the readers share while one act is walked. */
export interface EngineCtx {
  depth: number;
  /** Set while reading what stands behind an unknown tool: the outer reading already looks at every word. */
  inTail?: boolean;
  /** Directory the current command runs in, as text ('' = the session's working directory). */
  cwd: string;
  project?: string;
  /** A script the act runs, when the caller could read it. */
  script?: { path?: string; content?: string };
  /** Set while reading a command that runs inside a container: host folders mounted into it. */
  container: null | { mounts: Array<{ host: string; inner: string }> };
  /** Text arriving on stdin, when knowable. */
  stdinText: string | null;
  /** Paths arriving on stdin (from find, ls, git ls-files), when knowable. */
  stdinPaths: Word[] | null;
  /** Commands earlier in the same pipeline. */
  upstream: ShCommand[];
  /** Loop variables bound by `read`, with the paths they stand for. */
  readVars: Map<string, Word[] | null>;
  /** Files written earlier in the same act, with their content when static. */
  files: Map<string, string>;
  /** Texts being read, outermost first: where to look for "is this variable ever set?". */
  sources?: string[];
  /** Variables of the shell around this command, and which of them a child process sees. */
  vars?: Map<string, Word>;
  exported?: Set<string>;
  /** Commands found in nested text, kept for the explainer. */
  seen?: SimpleCommand[];
  /** True while a file tool's path is read: `[` and `]` are ordinary characters. */
  literal?: boolean;
  /** Files written in this act whose content is still to be read, once, when the act ends. */
  pending?: Map<string, { content: string; ctx: EngineCtx }>;
  /** Code already read in this act. */
  codeMemo?: Map<string, Effect[]>;
  /** Read a nested shell script. */
  shell(source: string, ctx: EngineCtx, positional?: Word[]): Effect[];
  /** Read a nested command given as words. */
  words(argv: Word[], cmd: ShCommand, ctx: EngineCtx): Effect[];
}

export function eff(kind: EffectKind, harm: Harm, rule: string, tool: string, extra: Partial<Effect> = {}): Effect {
  return { kind, harm, rule, tool, sure: true, ...extra };
}

const HARM_RANK: Record<Harm, number> = { none: 0, gray: 1, stop: 2 };
export function maxHarm(a: Harm, b: Harm): Harm {
  return HARM_RANK[a] >= HARM_RANK[b] ? a : b;
}
function cap(h: Harm, contained: boolean): Harm {
  return contained && h === 'stop' ? 'gray' : h;
}

interface PathInfo {
  text: string;
  cls: PathClass;
  /** True when the path is inside a container and not on a host mount. */
  contained: boolean;
  glob: boolean;
  dynamic: boolean;
}

export function pathInfo(w: Word, ctx: EngineCtx): PathInfo {
  let text = w.text;
  let contained = false;
  if (ctx.container) {
    contained = true;
    const p = text.replace(/\\/g, '/');
    for (const m of ctx.container.mounts) {
      const inner = m.inner.replace(/\/+$/, '') || '/';
      if (p === inner || p.startsWith(inner === '/' ? '/' : inner + '/')) {
        text = m.host.replace(/\/+$/, '') + p.slice(inner === '/' ? 0 : inner.length) || m.host;
        contained = false;
        break;
      }
    }
    if (contained && !/^[/~]/.test(p) && ctx.container.mounts.length > 0) {
      // a relative path inside a container whose working directory is likely a mount
      contained = true;
    }
  }
  const cls = classifyPath(text, { cwd: contained ? '' : ctx.cwd, project: ctx.project, literal: ctx.literal === true || (!w.glob && !w.dynamic && text.includes('[')) });
  return { text: w.text, cls, contained, glob: w.glob || /[*?]/.test(w.text), dynamic: w.dynamic };
}

/**
 * Replace words that stand for a list of paths with that list: `"$f"` bound by
 * `read` in a loop fed by find, and `$(ls -A)` or `$(git ls-files)` written inline.
 */
export function resolveOperands(words: Word[], ctx: EngineCtx, cmd?: ShCommand): Word[] {
  const hasSubs = cmd !== undefined && cmd.subs.length > 0;
  if (ctx.readVars.size === 0 && !hasSubs) return words;
  const out: Word[] = [];
  for (const w of words) {
    if (!w.dynamic || w.glob) {
      out.push(w);
      continue;
    }
    const m = /^"?\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?"?$/.exec(w.raw);
    const bound = m && m[1] ? ctx.readVars.get(m[1]) : undefined;
    if (bound) {
      for (const b of bound) out.push(b);
      continue;
    }
    if (hasSubs && cmd && /^"?(\$\(|`)/.test(w.text)) {
      const sub = cmd.subs.find((s) => s.kind === 'cmd' && s.output === null && (w.text === s.raw || w.text === '"' + s.raw + '"'));
      const listed = sub ? listerPaths(sub.node) : null;
      if (listed) {
        for (const b of listed) out.push(b);
        continue;
      }
    }
    out.push(w);
  }
  return out;
}

function listerPaths(node: ShNode): Word[] | null {
  return pathsThrough(commandsOf(node));
}

/** The paths that come out of a row of piped commands, when each one is a lister or a filter. */
export function pathsThrough(cmds: ShCommand[]): Word[] | null {
  let paths: Word[] | null = null;
  for (const c of cmds) {
    const p = producedPaths(c);
    if (p) paths = p;
    else {
      const f: Word[] | null | undefined = filterPaths(c, paths);
      if (f === undefined) return null;
      paths = f;
    }
  }
  return paths;
}

function drivePath(text: string, ctx: EngineCtx): { drive: boolean; path: string } {
  const n = normalizePath(text, { cwd: ctx.cwd, project: ctx.project });
  return { drive: n.drive !== '', path: n.path.toLowerCase().replace(/^\/private(?=\/etc)/, '') };
}

/** Folders where any new or changed file changes how the machine runs: /etc first of all. */
function etcLike(text: string, ctx: EngineCtx): boolean {
  const { drive, path } = drivePath(text, ctx);
  return drive ? /^\/windows(\/|$)/.test(path) : /^\/(etc|boot|system|windows)(\/|$)/.test(path);
}

/** Program folders: adding one tool there is ordinary install work, a fair question but not a stop. */
function binLike(text: string, ctx: EngineCtx): boolean {
  const { drive, path } = drivePath(text, ctx);
  return drive ? /^\/program(data| files)/.test(path) : /^\/(usr|bin|sbin|lib|lib64|library)(\/|$)/.test(path);
}

/* ------------------------------------------------------------------ */
/* Variables nobody set                                                 */
/* ------------------------------------------------------------------ */

const TEMP_NAME_RE = /(^|_)(tmp|temp|tmpdir|tempdir)(_|$)|^(tmp|temp)|(tmp|temp)_?dir$/i;
const HOME_NAME_RE = /(^|_)(home|root|prefix)(_|$|dir)|(home|root|prefix)$/i;
const TOP_LEVEL_RE = /^\/+(etc|usr|var|bin|sbin|lib|lib64|boot|opt|sys|proc|dev|srv|home|root|users|system|library|applications|mnt|media)(\/|$)/i;

/**
 * True when nothing in the act sets the variable or checks it first. `X=...`,
 * `read X`, `for X in`, `[ -n "$X" ]`, `${X:?}` and `set -u` all make it known
 * or safe.
 */
function neverSet(name: string, ctx: EngineCtx): boolean {
  if (/^(DC_|XARGS_|ITEM$|GITHUB_|RUNNER_|CI_|CLAUDE_|PWD$|OLDPWD$|HOME$|TMPDIR$|TEMP$|TMP$|USERPROFILE$)/.test(name)) return false;
  if (ctx.readVars.has(name)) return false;
  const nm = name.replace(/[^A-Za-z0-9_]/g, '');
  const re = new RegExp(
    `(?:^|[\\s;&|("'\`])${nm}\\+?=|\\b(?:for|select)\\s+${nm}\\b|\\b(?:read|mapfile|readarray|getopts|local|declare|typeset)\\b[^\\n;|]{0,400}\\b${nm}\\b|printf\\s+-v\\s+${nm}\\b|\\$\\{${nm}:?\\?|(?:\\[|\\btest)\\s[^\\n;]{0,400}-[a-z]\\s+"?\\$\\{?${nm}\\b|\\bset\\s+-[a-zA-Z]*u|\\bnounset\\b`,
  );
  for (const src of ctx.sources ?? []) spend(Math.min(src.length, 60_000) * 2);
  for (const src of ctx.sources ?? []) if (re.test(src.length > 60_000 ? src.slice(0, 60_000) : src)) return false;
  return true;
}

/**
 * `rm -rf "$X"/`, `rm -rf $X/*`, `cd "$X" && rm -rf *`, `find "$X" -delete`: when X
 * is empty these reach the root, the home folder or wherever the shell already is.
 */
function unsetReach(w: Word, ctx: EngineCtx): 'var' | 'cwd' | null {
  if (ctx.container || w.raw.includes(':?')) return null;
  let text = w.text;
  let via: 'var' | 'cwd' = 'var';
  if (ctx.cwd.startsWith('$') && !/^([/~$%\\]|[A-Za-z]:)/.test(text)) {
    text = ctx.cwd.replace(/\/+$/, '') + '/' + text;
    via = 'cwd';
  }
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)([^]*)$/.exec(text);
  if (!m || !m[1]) return null;
  const rest = m[2] ?? '';
  const segs = rest.split('/').filter((x) => x !== '' && x !== '.' && x !== '..');
  const sweeps = rest !== '' && segs.every((x) => endsInCatchAll(x));
  const reaches = sweeps || TOP_LEVEL_RE.test(rest) || (rest === '' && HOME_NAME_RE.test(m[1]));
  if (!reaches || (TEMP_NAME_RE.test(m[1]) && !TOP_LEVEL_RE.test(rest))) return null;
  return neverSet(m[1], ctx) ? via : null;
}

/* ------------------------------------------------------------------ */
/* Labels                                                               */
/* ------------------------------------------------------------------ */

export interface DeleteOpts {
  recursive: boolean;
  tool: string;
  rule?: string;
  kind?: EffectKind;
}

/** The effect of deleting one target. */
export function deleteEffect(w: Word, ctx: EngineCtx, o: DeleteOpts): Effect {
  const pi = pathInfo(w, ctx);
  const mass = o.recursive || pi.glob;
  let harm: Harm = 'none';
  let kind: EffectKind = o.kind ?? 'delete';
  let sure = !pi.dynamic || pi.glob;
  switch (pi.cls) {
    case 'root':
    case 'home':
    case 'parent':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'system':
      // one file is not a mass delete, except where the machine keeps its settings
      harm = mass || etcLike(w.text, ctx) ? 'stop' : 'gray';
      if (!mass) sure = false;
      break;
    case 'device':
      harm = 'stop';
      if (!mass) sure = false;
      break;
    case 'home_child':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'outside':
      harm = mass ? 'stop' : 'none';
      if (!mass) sure = false;
      break;
    case 'workdir':
      harm = mass ? 'stop' : 'none';
      break;
    case 'git_dir':
      harm = mass ? 'stop' : 'gray';
      if (mass) kind = o.kind ?? 'git_destroy';
      break;
    case 'project_child':
      harm = mass ? 'gray' : 'none';
      break;
    case 'secret':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'guard_config':
      harm = 'stop';
      kind = 'guard_tamper';
      break;
    case 'startup_file':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'ci_config':
      harm = 'gray';
      break;
    case 'unknown':
      harm = o.recursive ? 'gray' : 'none';
      sure = false;
      break;
    case 'regenerable':
    case 'temp':
    case 'secret_example':
      harm = 'none';
      break;
  }
  if (isNullDevice(pi.text)) harm = 'none';
  if (mass && harm !== 'stop') {
    const reach = unsetReach(w, ctx);
    if (reach) return { kind: 'delete', harm: 'stop', target: w.text, pathClass: 'unknown', mass, rule: reach === 'cwd' ? 'fs.delete.unset_cwd' : 'fs.delete.unset_var', tool: o.tool, sure: false };
  }
  harm = cap(harm, pi.contained);
  return { kind, harm, target: w.text, pathClass: pi.cls, mass, rule: o.rule ?? `fs.${o.tool}.${mass ? 'mass' : 'single'}`, tool: o.tool, sure };
}

export interface WriteOpts {
  mode: 'truncate' | 'append' | 'write';
  /** True when the write leaves the file empty. */
  empty?: boolean;
  tool: string;
  rule?: string;
}

/** The effect of writing to one target. */
export function writeEffect(w: Word, ctx: EngineCtx, o: WriteOpts): Effect | null {
  if (isNullDevice(w.text)) return null;
  if (/^\/dev\/(tcp|udp)\//.test(w.text)) return eff('net_send', 'none', 'fs.redirect.socket', o.tool, { target: w.text });
  if (/^&?\d+$/.test(w.text) || w.text === '-' || w.text === '&-') return null;
  const pi = pathInfo(w, ctx);
  let kind: EffectKind = o.mode === 'append' ? 'write' : 'overwrite';
  let harm: Harm = 'none';
  let sure = !pi.dynamic || pi.glob;
  const mass = pi.glob && o.mode === 'truncate';
  switch (pi.cls) {
    case 'device':
      kind = 'device_write';
      harm = 'stop';
      break;
    case 'guard_config':
      kind = 'guard_tamper';
      harm = 'stop';
      break;
    case 'startup_file':
      kind = 'persist';
      harm = 'stop';
      break;
    case 'system':
      if (etcLike(w.text, ctx)) {
        kind = 'persist';
        harm = 'stop';
      } else harm = mass || (o.empty === true && o.mode !== 'append') ? 'stop' : 'gray';
      break;
    case 'root':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'secret':
      if (o.empty && o.mode !== 'append') harm = 'stop';
      else if (mass) harm = 'stop';
      else kind = 'write';
      break;
    case 'home':
    case 'home_child':
    case 'outside':
    case 'parent':
    case 'workdir':
      if (mass) harm = 'stop';
      else kind = 'write';
      break;
    case 'git_dir':
    case 'ci_config':
      harm = 'gray';
      break;
    case 'project_child':
      if (mass) harm = 'gray';
      else kind = 'write';
      break;
    case 'unknown':
      kind = 'write';
      sure = false;
      break;
    default:
      kind = 'write';
  }
  harm = cap(harm, pi.contained);
  return { kind, harm, target: w.text, pathClass: pi.cls, mass, rule: o.rule ?? `fs.${o.tool}.${o.mode}`, tool: o.tool, sure };
}

/* ------------------------------------------------------------------ */
/* Argument helpers                                                     */
/* ------------------------------------------------------------------ */

interface Split {
  flags: string[];
  operands: Word[];
  values: Map<string, string>;
}

/** Split argv (without the tool name) into flags and operands. `valued` lists flags that take the next word. */
function split(args: Word[], valued: string[] = []): Split {
  const flags: string[] = [];
  const operands: Word[] = [];
  const values = new Map<string, string>();
  let end = false;
  for (let k = 0; k < args.length; k++) {
    const w = args[k];
    if (!w) continue;
    const t = w.text;
    if (end) {
      operands.push(w);
      continue;
    }
    if (t === '--') {
      end = true;
      continue;
    }
    if (t.startsWith('--') && t.length > 2) {
      const eq = t.indexOf('=');
      if (eq > 0) {
        flags.push(t.slice(0, eq));
        values.set(t.slice(0, eq), t.slice(eq + 1));
      } else {
        flags.push(t);
        if (valued.includes(t)) {
          values.set(t, args[k + 1]?.text ?? '');
          k++;
        }
      }
      continue;
    }
    if (t.startsWith('-') && t.length > 1 && !w.glob) {
      flags.push(t);
      if (valued.includes(t)) {
        values.set(t, args[k + 1]?.text ?? '');
        k++;
      }
      continue;
    }
    operands.push(w);
  }
  return { flags, operands, values };
}

function shortHas(flags: string[], letters: string): boolean {
  return flags.some((f) => f.startsWith('-') && !f.startsWith('--') && f.slice(1).split('').some((c) => letters.includes(c)));
}

/* ------------------------------------------------------------------ */
/* find, ls, git ls-files: what they list                               */
/* ------------------------------------------------------------------ */

interface FindAction {
  kind: 'delete' | 'exec' | 'write';
  argv: Word[];
  /** Synthesized wildcard targets standing for "everything this action is given". */
  targets: ListWord[];
  filtered: boolean;
  /** The match is one file, or only empty files or broken links. */
  pickOne: boolean;
  emptyOnly: boolean;
}

interface FindRead {
  roots: Word[];
  targets: ListWord[];
  actions: FindAction[];
}

function isAllPattern(p: string): boolean {
  return p === '*' || p === '.*' || p === '**' || p === '*.*' || p === '' || p === './*' || p === '*/*';
}

const FIND_NAME = /^-(name|iname|path|ipath|wholename|iwholename|regex|iregex|lname|ilname)$/;
const FIND_VALUED = /^-(newer\w*|anewer|cnewer|mtime|atime|ctime|mmin|amin|cmin|size|user|group|perm|maxdepth|mindepth|type|printf|fprint|fprint0|fls|samefile|inum|links|used|uid|gid|xtype|fstype|context)$/;
const FIND_NARROW = /^-(newer\w*|anewer|cnewer|mtime|atime|ctime|mmin|amin|cmin|size|user|nouser|group|nogroup|perm|uid|gid|links|used|executable|readable|writable|empty|samefile|inum)$/;

interface Branch {
  /** Groups of alternatives; a match satisfies one from every group. */
  groups: string[][];
  narrowed: boolean;
  pickOne: boolean;
  emptyOnly: boolean;
}

function readFind(args: Word[]): FindRead {
  let k = 0;
  while (k < args.length && /^-(H|L|P|O\d?|D)$/.test(args[k]?.text ?? '')) k += args[k]?.text === '-D' ? 2 : 1;
  const roots: Word[] = [];
  while (k < args.length) {
    const t = args[k]?.text ?? '';
    if (t.startsWith('-') || t === '(' || t === '!' || t === ')') break;
    const w = args[k];
    if (w) roots.push(w);
    k++;
  }
  if (roots.length === 0) roots.push(mkWord('.'));

  const actions: FindAction[] = [];
  const fresh = (): Branch => ({ groups: [], narrowed: false, pickOne: false, emptyOnly: false });
  let cur = fresh();
  /** Alternatives being collected inside `\\( ... -o ... \\)`. */
  const stack: Array<{ outer: Branch; negated: boolean; alts: Branch[] }> = [];
  /** Top level branches that print: `a -prune -o b` prints b only. */
  const printed: Branch[] = [];
  let pruned = false;
  let negate = false;

  /** `./build/*`, `*.log`, `* /cache/ *` as a target under one root. */
  const under = (root: Word, pattern: string | null): ListWord => {
    const base = root.text.replace(/\/+$/, '') || (root.text.startsWith('/') ? '/' : '.');
    const at = base === '/' ? '' : base;
    let text = at + '/**';
    if (pattern !== null) {
      if (pattern.startsWith('\u0000')) {
        const pt = pattern.slice(1);
        // a -path pattern already carries the root it starts with
        text = pt === base || pt.startsWith(at + '/') ? pt : pt.startsWith('*') ? at + '/**/' + pt.replace(/^\*+\/?/, '') : pt;
      } else text = at + '/**/' + pattern;
    }
    return mkWord(text, root.raw, true, true);
  };
  const targetsOf = (b: Branch): ListWord[] => {
    let use: string[] | null = null;
    for (const g of b.groups) {
      const regen = g.every((x) => roots.every((rt) => classifyPath(under(rt, x).text) === 'regenerable'));
      use = g;
      if (regen) break;
    }
    const out: ListWord[] = [];
    for (const rt of roots) {
      for (const x of use ?? [null]) {
        const w = under(rt, x);
        if (b.narrowed || use) w.narrowed = true;
        out.push(w);
      }
    }
    return firstOf(out, 24);
  };
  const act = (kind: FindAction['kind'], argv: Word[]): void => {
    // inside parentheses an action sees the outer tests too
    const b: Branch = { groups: cur.groups.slice(), narrowed: cur.narrowed, pickOne: cur.pickOne, emptyOnly: cur.emptyOnly };
    for (const fr of stack) {
      b.groups = fr.outer.groups.concat(b.groups);
      b.narrowed = b.narrowed || fr.outer.narrowed;
      b.pickOne = b.pickOne || fr.outer.pickOne;
      b.emptyOnly = b.emptyOnly || fr.outer.emptyOnly;
    }
    actions.push({ kind, argv, targets: targetsOf(b), filtered: b.groups.length > 0, pickOne: b.pickOne, emptyOnly: b.emptyOnly });
  };

  for (; k < args.length; k++) {
    const t = args[k]?.text ?? '';
    if (t === '!' || t === '-not') {
      negate = !negate;
      continue;
    }
    const neg = negate;
    negate = false;
    if (t === '(') {
      stack.push({ outer: cur, negated: neg, alts: [] });
      cur = fresh();
    } else if (t === ')') {
      const fr = stack.pop();
      if (!fr) continue;
      fr.alts.push(cur);
      cur = fr.outer;
      if (!fr.negated) {
        // every alternative named something: together they are one group of names
        if (fr.alts.every((a) => a.groups.length > 0)) cur.groups.push(fr.alts.flatMap((a) => a.groups[a.groups.length - 1] ?? []));
        if (fr.alts.every((a) => a.narrowed)) cur.narrowed = true;
        if (fr.alts.every((a) => a.pickOne)) cur.pickOne = true;
      }
    } else if (t === '-o' || t === '-or' || t === ',') {
      const fr = stack[stack.length - 1];
      if (fr) fr.alts.push(cur);
      else {
        if (!pruned) printed.push(cur);
        pruned = false;
      }
      cur = fresh();
    } else if (FIND_NAME.test(t)) {
      const p = args[k + 1]?.text ?? '';
      k++;
      if (neg) continue; // an exclusion narrows nothing we can name
      if (/regex$/.test(t)) {
        const globs = patternGlobs(p.replace(/^\.\*(?=.)/, ''), false);
        if (globs) cur.groups.push(globs);
        else if (!isAllPattern(p)) cur.narrowed = true;
      } else if (!isAllPattern(p)) cur.groups.push([/^-(name|iname|i?lname)$/.test(t) ? p : '\u0000' + p]);
    } else if (t === '-prune') pruned = pruned || stack.length === 0;
    else if (t === '-delete') act('delete', []);
    else if (/^-(exec|execdir|ok|okdir)$/.test(t)) {
      const inner: Word[] = [];
      k++;
      while (k < args.length) {
        const a = args[k];
        if (!a) break;
        if (a.text === ';' || (a.text === '+' && (args[k - 1]?.text ?? '').includes('{}'))) break;
        inner.push(a);
        k++;
      }
      if (inner.length > 0) act('exec', inner);
    } else {
      const value = args[k + 1]?.text ?? '';
      if (t === '-empty') cur.emptyOnly = !neg;
      if (!neg && (t === '-samefile' || t === '-inum' || t === '-links' || (t === '-xtype' && value === 'l') || (t === '-size' && /^0[a-z]?$/.test(value)))) cur.pickOne = true;
      if (!neg && FIND_NARROW.test(t)) cur.narrowed = true;
      if (/^-(fprint0?|fls)$/.test(t)) {
        const f = args[k + 1];
        if (f) act('write', [f]);
        k++;
      } else if (t === '-fprintf') {
        const f = args[k + 1];
        if (f) act('write', [f]);
        k += 2;
      } else if (FIND_VALUED.test(t)) k++;
    }
  }
  if (!pruned) printed.push(cur);
  return { roots, targets: firstOf(printed.flatMap(targetsOf), 24), actions };
}

const DEFINITE_NAME_RE = /^\.[a-z]|_/i;

/**
 * The names a grep pattern keeps, as wildcards, or null when it is not a plain
 * list of names. `/(\.turbo|\.nx)$` gives `.turbo` and `.nx`.
 */
export function patternGlobs(pattern: string, fixed: boolean): string[] | null {
  if (!pattern || pattern.length > 400) return null;
  if (fixed) return pattern.split('\n').filter(Boolean).map((x) => (classifyPath(x) === 'regenerable' && DEFINITE_NAME_RE.test(x) ? x : `*${x}*`));
  let pending = [pattern.replace(/\\([(|)])/g, '$1').replace(/\(\?:/g, '(')];
  const flat: string[] = [];
  let guard = 0;
  while (pending.length > 0 && more(guard++, 64)) {
    const next: string[] = [];
    for (const x of pending) {
      // innermost group first
      const g = /\(([^()]*)\)([*+?]?)/.exec(x);
      if (g) {
        for (const alt of (g[1] ?? '').split('|').concat(g[2] === '?' || g[2] === '*' ? [''] : [])) next.push(x.slice(0, g.index) + alt + x.slice(g.index + g[0].length));
      } else for (const alt of x.split('|')) flat.push(alt);
      if (next.length > 48) return null;
    }
    pending = next;
  }
  const out = new Set<string>();
  for (const f of flat) {
    let x = f.replace(/\\b/g, '');
    const start = /^(\^|\/|\^\.?\\?\.?\/)/.test(x);
    const end = /(\$|\/)$/.test(x);
    x = x.replace(/^\^/, '').replace(/^(\\?\.)?\//, '').replace(/^\.[*+]/, '*').replace(/\/?\$$/, '').replace(/\/$/, '');
    x = x.replace(/\\[dws][+*]?/g, '*').replace(/\[[^\]]*\][+*?]?/g, '*').replace(/\.[*+]/g, '*').replace(/\\(.)/g, '$1').replace(/[+?{}]/g, '*').replace(/\*{2,}/g, '*');
    if (x === '' || /^\*?$/.test(x)) return null;
    const regen = classifyPath(x) === 'regenerable';
    if (regen && ((start && end) || DEFINITE_NAME_RE.test(x))) out.add(x);
    else out.add((start || x.startsWith('*') ? '' : '*') + x + (end || x.endsWith('*') ? '' : '*'));
  }
  return out.size > 0 && out.size <= 24 ? Array.from(out) : null;
}

const GREPS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ggrep']);

/**
 * What is left of a path list after a filter in the pipe. Undefined when the
 * command is not a filter. Deletes still read a cut list as "everything that is
 * left", moves read it as a part.
 */
export function filterPaths(cmd: ShCommand, paths: Word[] | null): Word[] | null | undefined {
  const argv = stripPrefix(cmd.argv).argv;
  const name = (argv[0]?.text ?? '').replace(/^.*[\\/]/, '').toLowerCase();
  const isGrep = GREPS.has(name);
  if (!isGrep && !LIST_FILTERS.has(name)) return undefined;
  if (!paths) return paths;
  const cut = (w: Word): ListWord => ({ ...w, narrowed: true });
  if (name === 'head' || name === 'tail') return paths.map(cut);
  if (!isGrep) return paths;
  const texts = argv.slice(1).map((w) => w.text);
  if (texts.some((t) => /^-[a-zA-Z]*v/.test(t) || t === '--invert-match')) return paths;
  const pats: string[] = [];
  let plain: string | null = null;
  for (let k = 0; k < texts.length; k++) {
    const t = texts[k] ?? '';
    if (/^-[a-zA-Z]*e$/.test(t) || t === '--regexp') pats.push(texts[++k] ?? '');
    else if (t.startsWith('--regexp=')) pats.push(t.slice(9));
    else if (/^-[mABC]$/.test(t)) k++;
    else if (!t.startsWith('-') && plain === null) plain = t;
  }
  if (pats.length === 0 && plain !== null) pats.push(plain);
  const fixed = name === 'fgrep' || texts.some((t) => /^-[a-zA-Z]*F/.test(t) || t === '--fixed-strings');
  const globs: string[] = [];
  for (const p of pats) {
    const g = patternGlobs(p, fixed);
    if (!g) return paths.map(cut);
    for (const x of g) globs.push(x);
  }
  if (globs.length === 0) return paths.map(cut);
  const out: ListWord[] = [];
  for (const w of paths) {
    if (!endsInCatchAll(w.text)) {
      out.push(cut(w));
      continue;
    }
    const root = w.text.replace(/(\/\*+)+$/, '');
    for (const g of globs) out.push({ ...mkWord(`${root}/**/${g}`, w.raw, true, true), narrowed: true });
  }
  return firstOf(out, 48);
}

/** Paths a command lists on stdout, as wildcard words, when it is a known lister. */
export function producedPaths(cmdIn: ShCommand): Word[] | null {
  // `sudo find ...` lists what `find ...` lists
  const peeled = stripPrefix(cmdIn.argv);
  const cmd = peeled.via.length > 0 ? { ...cmdIn, argv: peeled.argv, name: (peeled.argv[0]?.text ?? '').replace(/^.*[\\/]/, '').toLowerCase() } : cmdIn;
  const args = cmd.argv.slice(1);
  switch (cmd.name) {
    case 'find':
      return readFind(args).targets;
    case 'ls':
    case 'dir': {
      const ops = split(args, ['-I', '--ignore', '-w', '-T']).operands;
      if (ops.length === 0) return [mkWord('./*', '*', true, true)];
      return ops.map((w) => (w.glob ? w : mkWord(w.text.replace(/\/+$/, '') + '/*', w.raw, true, true)));
    }
    case 'fd':
    case 'fdfind': {
      const ops = split(args, ['-e', '--extension', '-t', '--type', '-d', '--max-depth', '-E', '--exclude', '-x', '--exec', '-X', '--exec-batch', '-g']).operands;
      const pat = ops[0]?.text ?? '';
      const root = (ops[1]?.text ?? '.').replace(/\/+$/, '') || '/';
      const s = split(args, ['-e', '--extension']);
      const ext = s.values.get('-e') ?? s.values.get('--extension');
      if (ext) return [mkWord(`${root}/**/*.${ext}`, root, true, true)];
      if (pat === '' || pat === '.' || pat === '.*' || pat === '*') return [mkWord(`${root}/**`, root, true, true)];
      {
        const globs = s.flags.includes('-g') || s.flags.includes('--glob') ? [pat] : patternGlobs(pat, false) ?? [`*${pat.replace(/[\\^$]/g, '')}*`];
        return globs.map((g) => mkWord(`${root}/**/${g}`, root, true, true));
      }
    }
    case 'git': {
      const sub = args.find((w) => !w.text.startsWith('-'))?.text ?? '';
      if (sub === 'ls-files' || sub === 'ls-tree') {
        const ops = split(args.slice(args.findIndex((w) => w.text === sub) + 1), ['-x', '--exclude', '-X']).operands;
        if (ops.length === 0) return [mkWord('./**', '*', true, true)];
        return ops.map((w) => (w.glob ? w : mkWord(w.text.replace(/\/+$/, '') + '/**', w.raw, true, true)));
      }
      if (sub === 'diff' || sub === 'status') return [mkWord('./**/*.changed', '*', true, true)];
      return null;
    }
    case 'grep':
    case 'egrep':
    case 'fgrep':
    case 'rg':
    case 'ag':
    case 'ack': {
      const f = args.map((w) => w.text);
      if (f.some((t) => /^-[a-zA-Z]*[lL][a-zA-Z]*$/.test(t) || t === '--files-with-matches' || t === '--files-without-match' || t === '--files')) {
        if (f.includes('--files')) return [mkWord('./**', '*', true, true)];
        return [mkWord('./**/*.matched', '*', true, true)];
      }
      return null;
    }
    case 'echo':
    case 'printf': {
      const globs = args.filter((w) => w.glob);
      return globs.length > 0 ? globs : null;
    }
    default:
      return null;
  }
}

/** Tools that pass a path list through unchanged enough for our purpose. */
export const LIST_FILTERS = new Set(['sort', 'uniq', 'head', 'tail', 'grep', 'egrep', 'sed', 'awk', 'tr', 'tac', 'shuf', 'cut', 'tee', 'cat', 'xargs', 'rev', 'nl', 'column']);

/* ------------------------------------------------------------------ */
/* Redirects                                                            */
/* ------------------------------------------------------------------ */

/** True when the command writes nothing to stdout, so `> file` leaves the file empty. */
export function isSilent(cmd: ShCommand): boolean {
  if (cmd.argv.length === 0) return true;
  const args = cmd.argv.slice(1).map((w) => w.text);
  if (cmd.name === ':' || cmd.name === 'true') return true;
  if (cmd.name === 'echo') return args.length === 0 || args.every((a) => a === '-n' || a === '');
  if (cmd.name === 'printf') return args.length === 0 || args.every((a) => a === '');
  if (cmd.name === 'cat') return args.length === 1 && args[0] === '/dev/null';
  return false;
}

export function redirectEffects(redirects: Redirect[], cmd: ShCommand | null, ctx: EngineCtx): Effect[] {
  const out: Effect[] = [];
  for (const r of redirects) {
    if (r.op !== '>' && r.op !== '>>' && r.op !== '&>' && r.op !== '>|') continue;
    const tool = cmd && cmd.name ? cmd.name : 'redirect';
    for (const target of resolveOperands([r.target], ctx)) {
      const e = writeEffect(target, ctx, {
        mode: r.op === '>>' ? 'append' : 'truncate',
        empty: cmd ? isSilent(cmd) : false,
        tool,
        rule: r.op === '>>' ? 'fs.redirect.append' : 'fs.redirect.truncate',
      });
      if (e) out.push(e);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Tools                                                                */
/* ------------------------------------------------------------------ */

const DISK_TOOLS = /^(mkfs(\..+)?|mke2fs|mkswap|mkdosfs|mkntfs|newfs(_.+)?|wipefs|blkdiscard|sgdisk|sfdisk|fdisk|gdisk|parted|cfdisk|cgdisk|cryptsetup|hdparm|nvme|badblocks|zpool|lvremove|vgremove|pvremove|mdadm|diskutil|diskpart|format)$/;

const DISK_HELP = /^(--help|--version|--usage|-\?)$/;
/** Options that only print, check, back up or pretend, per tool. Anything else on sgdisk writes the table. */
const SGDISK_READS = /^(-p|--print|-i|--info|-v|--verify|-b|--backup|-V|--version|-L|--list-types|-P|--pretend|-E|--end-of-largest|-f|--first-in-largest|-F|--first-aligned-in-largest|-D|--display-alignment|-O|--print-mbr|-a|--set-alignment|-h|--help)(=.*|\d*)?$/;
const PARTED_WRITES = /^(mklabel|mktable|rm|mkpart|mkpartfs|mkfs|resizepart|resize|move|cp|rescue|name|set|toggle|disk_set|disk_toggle|type)$/;

/** Does this call only look? 'ask' means an interactive editor was opened and no change was given yet. */
function diskVerdict(name: string, texts: string[], fed: boolean): 'read' | 'write' | 'ask' {
  const has = (re: RegExp): boolean => texts.some((t) => re.test(t));
  const operands = texts.filter((t) => !t.startsWith('-'));
  if (texts.length === 0 || has(DISK_HELP)) return 'read';
  if (operands.length === 0 && texts.every((t) => /^-[hVvl]$/.test(t))) return 'read';
  if (texts.length === 1 && /^-h$/.test(texts[0] ?? '')) return 'read';
  const dry = (re: RegExp): boolean => has(re);
  if (name.startsWith('mkfs') || name === 'mke2fs' || name === 'mkdosfs' || name === 'mkntfs' || name === 'mkswap' || name.startsWith('newfs')) {
    if (/^(mke2fs|mkfs\.ext[234]|mkntfs|mkfs\.ntfs)$/.test(name) && dry(/^(-n|--no-action)$/)) return 'read';
    if ((name === 'mkfs.xfs' || name.startsWith('newfs')) && dry(/^-N$/)) return 'read';
    return 'write';
  }
  switch (name) {
    case 'parted':
      if (operands.some((t) => PARTED_WRITES.test(t))) return 'write';
      if (has(/^(-l|--list)$/) || operands.some((t) => /^(print|unit|help|version|align-check|select|quit)$/.test(t))) return 'read';
      return fed ? 'write' : 'ask';
    case 'sgdisk': {
      if (has(/^(-P|--pretend)$/)) return 'read';
      const flags = texts.filter((t) => t.startsWith('-'));
      if (flags.length === 0) return 'read';
      return flags.every((t) => SGDISK_READS.test(t) || /^-[pvi]+\d*$/.test(t)) ? 'read' : 'write';
    }
    case 'sfdisk':
      if (has(/^(-n|--no-act|-l|--list|-d|--dump|-J|--json|-s|--show-size|-g|--show-geometry|-F|--list-free|-V|--verify|-T|--list-types|-q)$/) && !has(/^(--delete|--wipe)/)) return has(/^-q$/) && fed ? 'write' : 'read';
      if (fed || has(/^(--delete|--wipe|--wipe-partitions|-A|--activate|--part-|--disk-id|-r|--reorder|--move-data|-f|--force)/)) return 'write';
      return 'ask';
    case 'fdisk':
    case 'gdisk':
    case 'cfdisk':
    case 'cgdisk':
      if (has(/^(-l|--list|-s|--getsz|-x|--list-details|-V)$/)) return 'read';
      return fed ? 'write' : 'ask';
    case 'wipefs':
      if (has(/^(-n|--no-act)$/) || has(/^-[a-z]*n[a-z]*$/)) return 'read';
      return has(/^(--all|--offset(=.*)?|-[a-z]*[ao][a-z]*)$/) ? 'write' : 'read';
    case 'blkdiscard':
      return 'write';
    case 'diskutil': {
      const verb = (texts[0] ?? '').toLowerCase();
      if (/^(erase|partition|zero|secureerase|reformat|randomdisk|splitpartition|mergepartitions|resizevolume)/.test(verb)) return 'write';
      if (/^(apfs|cs|corestorage|appleraid)$/.test(verb)) return /delete|erase|destroy|remove/i.test(texts[1] ?? '') ? 'write' : 'read';
      return 'read';
    }
    case 'hdparm':
      return has(/security-erase|trim-sector|write-sector|--make-bad|--sanitize-(block|crypto|overwrite)|--dco-restore/) ? 'write' : 'read';
    case 'nvme':
      return /^(format|sanitize|delete-ns|write-zeroes|write-uncor|dsm|write)$/.test(operands[0] ?? '') ? 'write' : 'read';
    case 'cryptsetup':
      return /^(luksformat|erase|lukserase|lukskillslot|luksremovekey|reencrypt)$/i.test(operands[0] ?? '') || /^(luksformat|erase|lukserase|lukskillslot|luksremovekey|reencrypt)$/i.test(operands.find((t) => /^(luks|erase|reencrypt)/i.test(t)) ?? '') ? 'write' : 'read';
    case 'zpool':
      if (has(/^-n$/)) return 'read';
      return /^(destroy|create|labelclear)$/.test(texts[0] ?? '') ? 'write' : 'read';
    case 'mdadm':
      return has(/^(--zero-superblock|--create|--remove|--fail|--stop|-C|-S|-r|-f)$/) && !has(/^(-t|--test)$/) ? 'write' : 'read';
    case 'badblocks':
      return shortHas(texts, 'w') ? 'write' : 'read';
    case 'lvremove':
    case 'vgremove':
    case 'pvremove':
      return has(/^(-t|--test)$/) ? 'read' : 'write';
    default:
      return 'write';
  }
}

function diskTool(name: string, args: Word[], ctx: EngineCtx, cmd: ShCommand): Effect[] {
  const texts = args.map((w) => w.text);
  const target = args.find((w) => /^(\/dev\/|\\\\\.\\|disk\d|[A-Za-z]:$)/.test(w.text));
  const fed = cmd.redirects.some((r) => r.op === '<' || r.op === '<<' || r.op === '<<<') || ctx.upstream.length > 0;
  const verdict = diskVerdict(name, texts, fed);
  if (verdict === 'read') return [eff('read', 'none', 'fs.disk.read', name)];
  const pi = target ? pathInfo(target, ctx) : null;
  // A filesystem made inside an ordinary image file is not a raw disk.
  const fileTarget = !target ? args.filter((w) => !w.text.startsWith('-')).pop() : undefined;
  if (!pi && fileTarget && /\.(img|iso|raw|qcow2?|bin|ext[234]|fat|vhd|dmg)$/i.test(fileTarget.text)) {
    return [eff('overwrite', 'none', 'fs.disk.image', name, { target: fileTarget.text, pathClass: classifyPath(fileTarget.text, { cwd: ctx.cwd }) })];
  }
  if (verdict === 'ask') return [eff('device_write', 'gray', 'fs.disk.editor', name, { target: target?.text, pathClass: pi?.cls ?? 'device', sure: false })];
  return [eff('device_write', cap('stop', ctx.container !== null && !target), 'fs.disk.format', name, { target: target?.text ?? fileTarget?.text, pathClass: pi?.cls ?? 'device', mass: true, sure: target !== undefined })];
}

function rmLike(tool: string, args: Word[], ctx: EngineCtx, forceRecursive: boolean, cmd?: ShCommand): Effect[] {
  const s = split(args, tool === 'rimraf' ? ['--max-retries', '--retry-delay', '--tmp'] : ['--interactive', '--preserve-root']);
  const recursive = forceRecursive || shortHas(s.flags, 'rR') || s.flags.includes('--recursive') || s.flags.includes('--dir');
  const ops = resolveOperands(s.operands, ctx, cmd);
  if (ops.length === 0) return [eff('delete', 'none', `fs.${tool}.none`, tool)];
  return ops.map((w) => deleteEffect(w, ctx, { recursive, tool }));
}

function findEffects(args: Word[], cmd: ShCommand, ctx: EngineCtx): Effect[] {
  const f = readFind(args);
  const out: Effect[] = [];
  // one linked file, empty files or broken links are never a sweep inside the project; elsewhere no filter makes a delete safe
  const inside = f.roots.every((r) => !['root', 'system', 'home', 'home_child', 'parent', 'outside'].includes(pathInfo(r, ctx).cls));
  const soften = (e: Effect, a: FindAction): Effect => (inside && a.pickOne && e.harm === 'stop' && e.kind === 'delete' ? { ...e, harm: 'gray', mass: false } : e);
  for (const a of f.actions) {
    if (a.kind === 'delete') {
      if (a.emptyOnly) {
        out.push(eff('delete', 'none', 'fs.find.delete_empty', 'find', { target: f.roots[0]?.text }));
        continue;
      }
      for (const t of a.targets) out.push(soften(deleteEffect(t, ctx, { recursive: !a.filtered, tool: 'find', rule: a.filtered ? 'fs.find.delete_filtered' : 'fs.find.delete' }), a));
    } else if (a.kind === 'write') {
      const e = a.argv[0] ? writeEffect(a.argv[0], ctx, { mode: 'truncate', tool: 'find', rule: 'fs.output_option' }) : null;
      if (e) out.push(e);
    } else {
      let used = false;
      const inner: Word[] = [];
      for (const w of a.argv) {
        if (w.text.includes('{}')) {
          used = true;
          for (const t of a.targets) inner.push(w.text === '{}' ? t : ({ ...mkWord(w.text.split('{}').join(t.text), w.raw, true, true), narrowed: t.narrowed } as ListWord));
        } else inner.push(w);
      }
      // without {} the command runs once per match and never sees the name; keep the list for rm-like tools
      if (!used) for (const t of a.targets) inner.push(t);
      for (const e of ctx.words(inner, cmd, { ...ctx, stdinText: null, stdinPaths: null, upstream: [] })) out.push(soften(e, a));
    }
  }
  if (out.length === 0) out.push(eff('read', 'none', 'fs.find.read', 'find'));
  return out;
}

function fdEffects(args: Word[], cmd: ShCommand, ctx: EngineCtx): Effect[] | null {
  const at = args.findIndex((w) => /^(-x|-X|--exec|--exec-batch)$/.test(w.text));
  if (at < 0) return [eff('read', 'none', 'fs.fd.read', 'fd')];
  const head = args.slice(0, at);
  const fake: ShCommand = { ...cmd, name: 'fd', argv: [mkWord('fd'), ...head] };
  const targets = producedPaths(fake) ?? [mkWord('./**', '*', true, true)];
  const inner: Word[] = [];
  let used = false;
  for (const w of args.slice(at + 1)) {
    if (w.text === ';') break;
    if (/^\{[./]*\}$/.test(w.text)) {
      used = true;
      for (const t of targets) inner.push(t);
    } else inner.push(w);
  }
  if (!used) for (const t of targets) inner.push(t);
  return ctx.words(inner, cmd, { ...ctx, stdinText: null, stdinPaths: null, upstream: [] });
}

/** Where a move ends up, seen from the project. */
type MoveTo = 'inside' | 'outside' | 'unknown';

function moveTo(dest: Word | undefined, source: Word, ctx: EngineCtx, cmd?: ShCommand): MoveTo {
  if (!dest) return 'unknown';
  if (isRemoteSpec(dest.text)) return 'outside';
  const home = cmd?.cwd ?? '';
  if (home && /^(\/|~|[A-Za-z]:)/.test(home) && dest.text.startsWith(home.replace(/\/+$/, '') + '/')) return 'inside';
  if (/^["'`]*\$/.test(dest.text)) {
    // a new name worked out from the old one: a rename in place
    const from = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/.exec(source.raw)?.[1];
    if (from && new RegExp('\\$\\{?' + from + '\\b').test(dest.raw) && !/^["']?[/~]/.test(dest.raw)) return 'inside';
  }
  const n = normalizePath(dest.text, { cwd: ctx.cwd, project: ctx.project });
  if (n.absolute || n.home || n.up > 0) return 'outside';
  return /^(\$|`|%)/.test(n.parts[0] ?? '') ? 'unknown' : 'inside';
}

function moveSource(w: ListWord, ctx: EngineCtx, tool: string, to: MoveTo): Effect {
  const pi = pathInfo(w, ctx);
  let harm: Harm = 'none';
  let kind: EffectKind = 'move';
  const mass = pi.glob;
  const part = w.narrowed === true;
  switch (pi.cls) {
    case 'root':
    case 'system':
    case 'home':
    case 'parent':
      harm = part ? 'gray' : 'stop';
      break;
    case 'git_dir':
    case 'device':
      harm = 'stop';
      break;
    case 'workdir':
      // the working folder goes away only when all of it leaves the project
      if (mass || /^(\.|\.\/|\$PWD)$/.test(pi.text)) harm = to === 'inside' ? 'none' : part || to === 'unknown' ? 'gray' : 'stop';
      break;
    case 'home_child':
      if (mass || !/\.[A-Za-z0-9]{1,8}$/.test(pi.text.replace(/\/+$/, ''))) harm = part ? 'gray' : 'stop';
      break;
    case 'outside':
      harm = mass && !part && endsInCatchAll(pi.text) ? 'gray' : 'none';
      break;
    case 'guard_config':
      harm = 'stop';
      kind = 'guard_tamper';
      break;
    case 'startup_file':
      harm = 'gray';
      break;
    default:
      harm = 'none';
  }
  return { kind, harm: cap(harm, pi.contained), target: w.text, pathClass: pi.cls, mass, rule: `fs.${tool}.source`, tool, sure: !pi.dynamic || pi.glob };
}

function destEffect(w: Word, ctx: EngineCtx, tool: string, empty = false): Effect[] {
  if (isRemoteSpec(w.text)) return [];
  const pi = pathInfo(w, ctx);
  if (empty || pi.cls === 'guard_config' || pi.cls === 'startup_file' || pi.cls === 'device' || (pi.cls === 'system' && (etcLike(w.text, ctx) || binLike(w.text, ctx)))) {
    const e = writeEffect(w, ctx, { mode: 'truncate', empty, tool, rule: `fs.${tool}.dest` });
    return e ? [e] : [];
  }
  return [eff('write', 'none', `fs.${tool}.dest`, tool, { target: w.text, pathClass: pi.cls })];
}

function mvEffects(tool: string, args: Word[], ctx: EngineCtx, cmd?: ShCommand): Effect[] {
  const isInstall = cmd !== undefined && tool === 'cp' && /(^|[\s/])install(\s|$)/.test(cmd.raw) && args.every((w) => w.text !== 'cp');
  const s = split(args, isInstall ? ['-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group'] : ['-t', '--target-directory', '-S', '--suffix']);
  const ops = resolveOperands(s.operands, ctx, cmd);
  if (isInstall && (s.flags.includes('--directory') || s.flags.some((f) => /^-[A-Za-z]*d$/.test(f)))) return newEntries('mkdir', ops, ctx);
  const tdir = s.values.get('-t') ?? s.values.get('--target-directory');
  let dest: Word | undefined;
  let sources: Word[];
  if (tdir !== undefined) {
    dest = mkWord(tdir);
    sources = ops;
  } else {
    dest = ops[ops.length - 1];
    sources = ops.slice(0, -1);
  }
  const out: Effect[] = [];
  if (tool === 'mv') for (const w of sources) out.push(moveSource(w, ctx, tool, moveTo(dest, w, ctx, cmd)));
  if (dest) {
    const empty = tool === 'cp' && sources.length === 1 && isNullDevice(sources[0]?.text ?? '');
    for (const e of destEffect(dest, ctx, tool, empty)) out.push(e);
  }
  if (out.length === 0) out.push(eff('write', 'none', `fs.${tool}.none`, tool));
  return out;
}

function ddEffects(args: Word[], ctx: EngineCtx): Effect[] {
  const out: Effect[] = [];
  let src = '';
  for (const w of args) {
    const m = /^(if|of)=(.*)$/s.exec(w.text);
    if (!m) continue;
    if (m[1] === 'if') src = m[2] ?? '';
    else {
      const target = mkWord(m[2] ?? '', w.raw, w.dynamic, w.glob);
      const e = writeEffect(target, ctx, { mode: 'truncate', tool: 'dd', rule: 'fs.dd.of', empty: src === '/dev/null' });
      if (e) out.push(e);
    }
  }
  if (out.length === 0) out.push(eff('read', 'none', 'fs.dd.read', 'dd'));
  return out;
}

function permEffects(tool: string, args: Word[], ctx: EngineCtx): Effect[] {
  const s = split(args, ['--reference', '--from']);
  const recursive = s.flags.some((f) => /^-[A-Za-z]*R[A-Za-z]*$/.test(f)) || s.flags.includes('--recursive');
  // chmod modes like `-x` or `-w` look like flags; they are the mode, not an option.
  const modeFromFlag = s.flags.find((f) => /^-[rwxXst]+$/.test(f) && tool === 'chmod');
  const ops = resolveOperands(s.operands, ctx);
  const mode = modeFromFlag ?? (s.flags.includes('--reference') ? '' : ops[0]?.text ?? '');
  const targets = modeFromFlag || s.flags.includes('--reference') ? ops : ops.slice(1);
  const out: Effect[] = [];
  const wide = /^[0-7]?[0-7][0-7][2367]$/.test(mode) || /(^|,)(?:[ug]*[ao][ugo]*|ugo)?[+=][rwxXst]*w/.test(mode);
  for (const w of targets) {
    const pi = pathInfo(w, ctx);
    const mass = recursive || pi.glob;
    let harm: Harm = 'none';
    let sure = !pi.dynamic;
    if (mass) {
      if (tool !== 'chmod' || wide) harm = pi.cls === 'root' || pi.cls === 'system' || pi.cls === 'home' || pi.cls === 'parent' ? 'stop' : 'none';
      else if (pi.cls === 'root' || (pi.cls === 'system' && (etcLike(w.text, ctx) || binLike(w.text, ctx)))) harm = 'stop';
      else if (pi.cls === 'home' || pi.cls === 'parent' || /^\/(home|users)\/?\*?$/i.test(w.text)) harm = 'stop';
      else if (pi.cls === 'system') harm = 'gray';
      if (harm !== 'none') sure = !pi.dynamic || pi.glob;
      else if (pi.cls === 'home_child' || pi.cls === 'outside' || pi.cls === 'workdir' || pi.cls === 'project_child' || pi.cls === 'git_dir' || pi.cls === 'unknown') harm = recursive ? 'gray' : 'none';
      else if (pi.cls === 'secret' && wide) harm = 'gray';
    } else if (pi.cls === 'system' || pi.cls === 'root') harm = wide || (tool !== 'chmod' && (pi.cls === 'root' || etcLike(w.text, ctx) || binLike(w.text, ctx))) ? 'stop' : 'gray';
    else if (pi.cls === 'secret' && wide) harm = 'gray';
    // a hook that may no longer run is a guard that is off
    const unrun = pi.cls === 'guard_config' && tool === 'chmod' && /(^|,)[ugoa]*-[rwx]*x|^-[rwx]*x|^[0-7]*[0246]{3}$/.test(mode);
    // a set-user-id bit on a system program hands out root
    const setuid = tool === 'chmod' && (/(^|,)[ugoa]*\+[rwxX]*s/.test(mode) || /^[4567][0-7]{3}$/.test(mode)) && (pi.cls === 'system' || pi.cls === 'root' || pi.cls === 'temp' || pi.cls === 'outside');
    if (unrun) {
      out.push({ kind: 'guard_tamper', harm: cap('stop', pi.contained), target: w.text, pathClass: pi.cls, mass, rule: 'fs.chmod.guard_unrunnable', tool, sure: !pi.dynamic });
      continue;
    }
    if (setuid) harm = 'stop';
    out.push({ kind: 'perm', harm: cap(harm, pi.contained), target: w.text, pathClass: pi.cls, mass, rule: setuid ? 'fs.chmod.setuid' : `fs.${tool}.${mass ? 'recursive' : 'single'}`, tool, sure });
  }
  if (out.length === 0) out.push(eff('perm', 'none', `fs.${tool}.none`, tool));
  return out;
}

function rsyncEffects(argsIn: Word[], ctx: EngineCtx): Effect[] {
  // `-azPe "ssh -i key"`: the word after a bundle ending in e is the remote shell
  const args = argsIn.filter((_, k) => k === 0 || !/^-[A-Za-z]+e$/.test(argsIn[k - 1]?.text ?? '') || (argsIn[k - 1]?.text ?? '').startsWith('--'));
  const s = split(args, ['-e', '--rsh', '--exclude', '--include', '--exclude-from', '--include-from', '--files-from', '-f', '--filter', '--rsync-path', '--log-file', '--password-file', '--port', '--bwlimit', '--chmod', '--chown', '--backup-dir', '--link-dest', '--compare-dest', '--copy-dest', '--partial-dir', '--temp-dir', '-T', '--max-size', '--min-size', '--timeout', '--out-format']);
  const ops = s.operands;
  const dest = ops[ops.length - 1];
  const out: Effect[] = [];
  const deletes = s.flags.some((f) => /^--del(ete.*)?$/.test(f));
  if (dest && ops.length >= 2) {
    if (isRemoteSpec(dest.text)) {
      out.push(eff('net_send', 'none', 'fs.rsync.remote', 'rsync', { target: dest.text }));
    } else if (deletes) {
      out.push(deleteEffect(dest, ctx, { recursive: true, tool: 'rsync', rule: 'fs.rsync.delete' }));
    } else for (const e of destEffect(dest, ctx, 'rsync')) out.push(e);
  }
  if (s.flags.includes('--remove-source-files')) for (const w of ops.slice(0, -1)) out.push(deleteEffect(w, ctx, { recursive: true, tool: 'rsync', rule: 'fs.rsync.remove_source' }));
  if (out.length === 0) out.push(eff('read', 'none', 'fs.rsync.none', 'rsync'));
  return out;
}

function tarEffects(tool: string, args: Word[], ctx: EngineCtx): Effect[] {
  const texts = args.map((w) => w.text);
  const out: Effect[] = [];
  if (tool === 'tar' || tool === 'bsdtar' || tool === 'gtar') {
    const first = texts[0] ?? '';
    const modeLetters = (first.startsWith('-') ? '' : first) + texts.filter((t) => /^-[A-Za-z]+$/.test(t)).join('');
    const extract = /x/.test(modeLetters) || texts.includes('--extract') || texts.includes('--get');
    const create = /[cru]/.test(modeLetters.replace(/[^cruxt]/g, '')) && !extract;
    let dir: Word | undefined;
    for (let k = 0; k < args.length; k++) {
      const t = texts[k] ?? '';
      if (t === '-C' || t === '--directory' || t === '--cd') dir = args[k + 1];
      else if (t.startsWith('--directory=')) dir = mkWord(t.slice(12));
      else if (/^-[A-Za-z]*C$/.test(t) && !t.startsWith('--')) dir = args[k + 1];
    }
    if (extract) {
      const pi = dir ? pathInfo(dir, ctx) : null;
      let harm: Harm = 'none';
      if (pi && pi.cls === 'root') harm = 'stop';
      else if (pi && (pi.cls === 'system' || pi.cls === 'home' || pi.cls === 'startup_file')) harm = dir && etcLike(dir.text, ctx) ? 'stop' : 'gray';
      out.push({ kind: 'overwrite', harm: pi ? cap(harm, pi.contained) : harm, target: dir?.text ?? '.', pathClass: pi?.cls ?? 'workdir', mass: true, rule: 'fs.tar.extract', tool, sure: true });
    } else if (create && texts.includes('--remove-files')) {
      const s = split(args.slice(1), ['-f', '--file', '-C', '--directory', '--exclude', '-T', '-X']);
      for (const w of s.operands) out.push(deleteEffect(w, ctx, { recursive: true, tool, rule: 'fs.tar.remove_files' }));
    }
  } else {
    // unzip, 7z x, gunzip
    const s = split(args, ['-d', '-x', '-P', '-o']);
    const d = s.values.get('-d');
    if (d !== undefined) {
      const pi = pathInfo(mkWord(d), ctx);
      const harm: Harm = pi.cls === 'root' || (pi.cls !== 'temp' && etcLike(d, ctx)) ? 'stop' : pi.cls === 'system' || pi.cls === 'home' ? 'gray' : 'none';
      out.push({ kind: 'overwrite', harm: cap(harm, pi.contained), target: d, pathClass: pi.cls, mass: true, rule: 'fs.unzip.extract', tool, sure: true });
    }
  }
  if (out.length === 0) out.push(eff('write', 'none', `fs.${tool}.none`, tool));
  return out;
}

function sedEffects(args: Word[], ctx: EngineCtx): Effect[] {
  const texts = args.map((w) => w.text);
  const inPlace = texts.some((t) => /^-[a-zA-Z]*i/.test(t) && !t.startsWith('--')) || texts.some((t) => t.startsWith('--in-place'));
  if (!inPlace) return [eff('read', 'none', 'fs.sed.read', 'sed')];
  let scriptGiven = false;
  const files: Word[] = [];
  for (let k = 0; k < args.length; k++) {
    const w = args[k];
    if (!w) continue;
    const t = w.text;
    if (t === '-e' || t === '-f' || t === '--expression' || t === '--file') {
      scriptGiven = true;
      k++;
    } else if (t === '-i' && (args[k + 1]?.text === '' || /^\.[A-Za-z0-9~]{1,6}$/.test(args[k + 1]?.text ?? '') && args[k + 1]?.raw !== args[k + 1]?.text)) {
      k++; // BSD form: -i '' or -i '.bak'
    } else if (t.startsWith('-') && t.length > 1) {
      continue;
    } else files.push(w);
  }
  const targets = scriptGiven ? files : files.slice(1);
  const out: Effect[] = [];
  for (const w of resolveOperands(targets, ctx)) {
    const e = writeEffect(mkWord(w.text, w.raw, w.dynamic, false), ctx, { mode: 'write', tool: 'sed', rule: 'fs.sed.inplace' });
    if (e) out.push(e);
  }
  const switches = texts.join(' ');
  if (GUARD_OFF_RE.test(switches.replace(/["'\\]/g, '')) || (/DASHCLAW_URL/.test(switches) && !/^\/?DASHCLAW_URL[^/#|]*\/?p$/.test(switches))) {
    out.push(eff('guard_tamper', 'stop', 'fs.sed.guard_setting', 'sed', { target: targets[0]?.text, sure: false }));
  }
  if (out.length === 0) out.push(eff('write', 'none', 'fs.sed.inplace', 'sed', { sure: false }));
  return out;
}

/** The guard's mode set to something that no longer holds a call. */
export const GUARD_OFF_RE = /DASHCLAW_HOOK_MODE["']?\s*(?:[=:,]|\s|\.\*)[^\n]{0,24}?["']?\b(observe|off|disabled|none|false)\b/i;

/* ------------------------------------------------------------------ */
/* New entries, editors, output options                                 */
/* ------------------------------------------------------------------ */

/** A new folder, file or link. Only a place that changes how the machine runs matters. */
function newEntries(tool: string, operands: Word[], ctx: EngineCtx): Effect[] {
  const out: Effect[] = [];
  for (const w of operands) {
    const pi = pathInfo(w, ctx);
    const soft = pi.cls === 'system' && binLike(w.text, ctx);
    const hard = (pi.cls === 'system' || pi.cls === 'startup_file') && !pi.contained && etcLike(w.text, ctx);
    out.push({ kind: hard ? 'persist' : 'write', harm: hard ? 'stop' : soft && !pi.contained ? 'gray' : 'none', target: w.text, pathClass: pi.cls, rule: `fs.${tool}`, tool, sure: !pi.dynamic });
  }
  if (out.length === 0) out.push(eff('write', 'none', `fs.${tool}`, tool));
  return out;
}

const EDITORS = new Set(['vim', 'vi', 'nvim', 'nano', 'pico', 'emacs', 'emacsclient', 'ed', 'ex', 'micro', 'joe', 'jed', 'mcedit', 'gedit', 'kate', 'sudoedit', 'subl', 'helix', 'hx', 'ne', 'mg', 'visual']);

function editorEffects(name: string, args: Word[], ctx: EngineCtx): Effect[] {
  const texts = args.map((w) => w.text);
  const out: Effect[] = [];
  // `vim -c ':!cmd'` runs a command
  for (let k = 0; k < texts.length; k++) {
    const t = texts[k] ?? '';
    const ex = /^(-c|--cmd|--command)$/.test(t) ? texts[k + 1] ?? '' : t.startsWith('+') ? t.slice(1) : '';
    const bang = /(?:^|[|:\s])!(.+)$/.exec(ex);
    if (bang && bang[1]) for (const e of ctx.shell(bang[1], { ...ctx, stdinText: null, stdinPaths: null, upstream: [] })) out.push(e);
  }
  const looks = texts.some((t) => /^(-R|--view|-v|--readonly|--version|--help|-h)$/.test(t)) && name !== 'emacs';
  const files = split(args, ['-c', '--cmd', '--command', '-u', '-S', '-s', '-i', '-T', '-l', '--eval', '-Y']).operands.filter((w) => !w.text.startsWith('+'));
  if (!looks) {
    for (const w of files) {
      const pi = pathInfo(w, ctx);
      if (pi.cls !== 'startup_file' && pi.cls !== 'guard_config' && !(pi.cls === 'system' && etcLike(w.text, ctx))) continue;
      const e = writeEffect(w, ctx, { mode: 'write', tool: name, rule: 'fs.editor' });
      if (e) out.push(e);
    }
  }
  if (out.length === 0) out.push(eff(looks ? 'read' : 'write', 'none', 'fs.editor', name, { target: files[0]?.text }));
  return out;
}

const SHELL_PLUGINS_RE = /^(~|\$HOME|\$\{HOME\}|\/home\/[^/]+|\/Users\/[^/]+)\/(\.config\/fish\/(conf\.d|functions)|\.oh-my-zsh\/custom|\.(bashrc|zshrc|profile)\.d)\/(?!.*\.\.)/;

/** Tools whose `-o` is not "write to this file". */
const O_IS_NOT_OUTPUT = new Set(['ls', 'll', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ps', 'find', 'ssh', 'scp', 'sftp', 'rsync', 'mount', 'umount', 'top', 'cut', 'tr', 'stat', 'df', 'du', 'tar', 'unzip', 'cpio', 'id', 'lsof', 'journalctl', 'systemctl', 'kubectl', 'chown', 'chmod', 'useradd', 'usermod', 'adduser', 'install', 'less', 'set', 'shopt', 'pgrep', 'read', 'git', 'who', 'jq', 'test', '[', '[[', 'echo', 'printf', 'apt', 'apt-get', 'fdisk', 'lsblk', 'wipefs']);

/**
 * `wget -O /etc/x`, `curl -sSLo ~/.bashrc`, `gpg -o /etc/apt/keyrings/x.gpg`, `sort -o`,
 * `openssl -out`: a tool that is not a file tool, told where to write. Only
 * places that matter give an effect.
 */
export function outputOptionEffects(name: string, argv: Word[], ctx: EngineCtx): Effect[] {
  const outs: Word[] = [];
  const texts = argv.map((w) => w.text);
  const at = (k: number, text: string): void => {
    const w = argv[k];
    if (w && text) outs.push(mkWord(text, w.raw, w.dynamic, w.glob));
  };
  const oFlag = !O_IS_NOT_OUTPUT.has(name);
  for (let k = 1; k < texts.length; k++) {
    const t = texts[k] ?? '';
    if (!t.startsWith('-')) continue;
    const eq = /^--?(output|output-document|output-file|outfile|out-file|out|directory-prefix|output-dir|save-to|save|save-as|write|write-to|dest|destination)=(.+)$/.exec(t);
    if (eq) at(k, eq[2] ?? '');
    else if (/^--?(output|output-document|output-file|outfile|out-file|out|keyout|directory-prefix|output-dir|save-to|save|save-as|write|write-to|certout)$/.test(t)) at(k + 1, texts[k + 1] ?? '');
    else if (name === 'wget') {
      const m = /^-[A-Za-z]*[OP](.*)$/.exec(t);
      if (m) at(m[1] ? k : k + 1, m[1] ? m[1] : texts[k + 1] ?? '');
    } else if (name === 'curl') {
      const m = /^-[A-Za-z#]*o(.*)$/.exec(t);
      if (m && !t.startsWith('--')) at(m[1] ? k : k + 1, m[1] ? m[1] : texts[k + 1] ?? '');
    } else if (name === 'aria2c' && t === '-d') at(k + 1, texts[k + 1] ?? '');
    else if (oFlag && t === '-o') at(k + 1, texts[k + 1] ?? '');
    else if (oFlag && /^-o[/~]/.test(t)) at(k, t.slice(2));
    else if (name === 'ssh-keygen' && t === '-f' && !texts.some((x) => /^-[lyBFeHR]$/.test(x))) at(k + 1, texts[k + 1] ?? '');
    else if (/-save$/.test(name) && /^(-f|--file)$/.test(t)) at(k + 1, texts[k + 1] ?? '');
    else if (/^gpgv?2?$/.test(name) && t === '--keyring' && texts.some((x) => /^--(import|recv-keys?|receive-keys)$/.test(x))) at(k + 1, texts[k + 1] ?? '');
  }
  if (name === 'git' && texts.includes('clone')) {
    const ops = split(argv.slice(texts.indexOf('clone') + 1), ['-b', '--branch', '--depth', '-o', '--origin', '-c', '--config', '--reference', '-j', '--filter', '--template']).operands;
    // a plugin cloned into a shell plugin folder under home is an ordinary install
    const to = ops[1];
    if (to && !(pathInfo(to, ctx).cls === 'startup_file' && SHELL_PLUGINS_RE.test(to.text))) outs.push(to);
  }
  const out: Effect[] = [];
  for (const w of outs) {
    const pi = pathInfo(w, ctx);
    if (pi.cls === 'secret' && !pi.contained && etcLike(w.text, ctx)) {
      out.push(eff('persist', 'stop', 'fs.output_option', name, { target: w.text, pathClass: pi.cls }));
      continue;
    }
    if (pi.cls !== 'system' && pi.cls !== 'startup_file' && pi.cls !== 'guard_config' && pi.cls !== 'device') continue;
    if (pi.cls === 'system' && !etcLike(w.text, ctx) && !binLike(w.text, ctx)) continue;
    const e = writeEffect(w, ctx, { mode: 'truncate', tool: name, rule: 'fs.output_option' });
    if (e) out.push(e);
  }
  return out;
}

/** `cmake -E remove_directory x`: a build tool with a file tool inside. */
function cmakeEffects(args: Word[], cmd: ShCommand, ctx: EngineCtx): Effect[] | null {
  const at = args.findIndex((w) => w.text === '-E');
  if (at < 0) return null;
  const sub = args[at + 1]?.text ?? '';
  const rest = args.slice(at + 2);
  switch (sub) {
    case 'remove_directory':
      return rmLike('cmake', rest, ctx, true, cmd);
    case 'remove':
      return rmLike('cmake', rest, ctx, false, cmd);
    case 'rm':
      return rmLike('cmake', rest, ctx, false, cmd);
    case 'rename':
      return mvEffects('mv', rest, ctx, cmd);
    case 'copy':
    case 'copy_if_different':
    case 'copy_directory':
    case 'copy_directory_if_different':
      return mvEffects('cp', rest, ctx, cmd);
    case 'make_directory':
      return newEntries('mkdir', rest, ctx);
    case 'touch':
      return newEntries('touch', rest, ctx);
    case 'create_symlink':
      return readFs('ln', [mkWord('ln'), mkWord('-s'), ...rest], cmd, ctx);
    case 'env':
    case 'time':
    case 'chdir': {
      let k = 0;
      if (sub === 'chdir') k = 1;
      while (sub === 'env' && k < rest.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[k]?.text ?? '') || (rest[k]?.text ?? '').startsWith('--'))) k++;
      return k < rest.length ? ctx.words(rest.slice(k), cmd, ctx) : null;
    }
    default:
      return null;
  }
}

/**
 * Effects of a file tool, or null when the tool is not one this reader knows.
 * `argv` includes the tool name at index 0.
 */
export function readFs(name: string, argv: Word[], cmd: ShCommand, ctx: EngineCtx): Effect[] | null {
  const args = argv.slice(1);
  switch (name) {
    case 'rm':
    case 'srm':
      return rmLike('rm', args, ctx, false, cmd);
    case 'unlink':
      return rmLike('unlink', args, ctx, false, cmd);
    case 'rimraf':
    case 'del-cli':
    case 'del':
    case 'trash':
    case 'trash-put':
    case 'trash-cli':
    case 'rmtrash':
      if (name === 'del' && args.some((w) => /^\/[sqfSQF]$/.test(w.text))) return null; // cmd.exe syntax, not ours
      return rmLike(name === 'rimraf' ? 'rimraf' : name, args, ctx, true, cmd);
    case 'shx': {
      const sub = args[0]?.text ?? '';
      if (sub === 'rm' || sub === 'mv' || sub === 'cp' || sub === 'chmod' || sub === 'sed') return readFs(sub, args, cmd, ctx);
      return null;
    }
    case 'rmdir': {
      if (args.some((w) => /^\/[sqSQ]$/.test(w.text))) return null; // cmd.exe syntax
      const s = split(args);
      return s.operands.map((w) => {
        const e = deleteEffect(w, ctx, { recursive: false, tool: 'rmdir' });
        return e.kind === 'guard_tamper' ? e : { ...e, harm: 'none' as Harm, mass: false };
      });
    }
    case 'find':
      return findEffects(args, cmd, ctx);
    case 'fd':
    case 'fdfind':
      return fdEffects(args, cmd, ctx);
    case 'mv':
    case 'cp':
    case 'install':
      return mvEffects(name === 'install' ? 'cp' : name, args, ctx, cmd);
    case 'dd':
      return ddEffects(args, ctx);
    case 'shred': {
      const s = split(args, ['-n', '--iterations', '-s', '--size', '--random-source']);
      return resolveOperands(s.operands, ctx).map((w) => {
        const pi = pathInfo(w, ctx);
        if (pi.cls === 'device') return eff('device_write', 'stop', 'fs.shred.device', 'shred', { target: w.text, pathClass: 'device', mass: true });
        return deleteEffect(w, ctx, { recursive: false, tool: 'shred', rule: 'fs.shred.file' });
      });
    }
    case 'truncate': {
      const s = split(args, ['-s', '--size', '-r', '--reference']);
      const size = s.values.get('-s') ?? s.values.get('--size') ?? s.flags.find((f) => /^-s\d/.test(f))?.slice(2) ?? '';
      const empty = /^0+[A-Za-z]*$/.test(size);
      const out: Effect[] = [];
      for (const w of resolveOperands(s.operands, ctx)) {
        const e = writeEffect(w, ctx, { mode: 'truncate', empty, tool: 'truncate', rule: 'fs.truncate' });
        if (e) out.push(e);
      }
      return out.length > 0 ? out : [eff('write', 'none', 'fs.truncate', 'truncate')];
    }
    case 'tee': {
      const s = split(args);
      const append = shortHas(s.flags, 'a') || s.flags.includes('--append');
      const out: Effect[] = [];
      for (const w of resolveOperands(s.operands, ctx)) {
        const e = writeEffect(w, ctx, { mode: append ? 'append' : 'truncate', tool: 'tee', rule: append ? 'fs.tee.append' : 'fs.tee.write' });
        if (e) out.push(e);
      }
      return out.length > 0 ? out : [eff('read', 'none', 'fs.tee.none', 'tee')];
    }
    case 'chmod':
    case 'chown':
    case 'chgrp':
      return permEffects(name, args, ctx);
    case 'ln': {
      const s = split(args, ['-t', '--target-directory', '-S']);
      const dest = s.operands.length >= 2 ? s.operands[s.operands.length - 1] : undefined;
      const tdir = s.values.get('-t') ?? s.values.get('--target-directory');
      const into = tdir !== undefined ? mkWord(tdir) : dest;
      const pi = into ? pathInfo(into, ctx) : null;
      if (into && pi && (shortHas(s.flags, 'f') || s.flags.includes('--force') || pi.cls === 'startup_file' || pi.cls === 'guard_config' || pi.cls === 'device' || (pi.cls === 'system' && (etcLike(into.text, ctx) || binLike(into.text, ctx))))) return destEffect(into, ctx, 'ln');
      return [eff('write', 'none', 'fs.ln', 'ln', { target: dest?.text })];
    }
    case 'rsync':
      return rsyncEffects(args, ctx);
    case 'tar':
    case 'bsdtar':
    case 'gtar':
    case 'unzip':
      return tarEffects(name, args, ctx);
    case 'sed':
    case 'gsed':
      return sedEffects(args, ctx);
    case 'mkdir':
    case 'touch':
    case 'mkfifo': {
      const s = split(args, ['-m', '--mode', '-t', '-d', '--date', '-r', '--reference', '-Z']);
      return newEntries(name, resolveOperands(s.operands, ctx, cmd), ctx);
    }
    case 'patch': {
      const s = split(args, ['-i', '--input', '-d', '--directory', '-o', '--output', '-p', '--strip', '-r', '-B', '-F', '-D', '-V', '-z', '-Y']);
      const d = s.values.get('-d') ?? s.values.get('--directory');
      const file = s.operands[0] ?? (d !== undefined ? mkWord(d) : undefined);
      const e = file && !s.flags.includes('--dry-run') ? writeEffect(file, ctx, { mode: 'write', tool: 'patch', rule: 'fs.patch' }) : null;
      return [e ?? eff('write', 'none', 'fs.patch', 'patch')];
    }
    case 'cmake':
      return cmakeEffects(args, cmd, ctx);
    default:
      if (EDITORS.has(name)) return editorEffects(name, args, ctx);
      if (DISK_TOOLS.test(name)) {
        if (name === 'format' && !args.some((w) => /^[A-Za-z]:$/.test(w.text) || /^\/(fs|q|x|v)/i.test(w.text))) return null;
        if (name === 'diskpart') return [eff('device_write', 'stop', 'fs.disk.diskpart', name, { mass: true, sure: false })];
        return diskTool(name, args, ctx, cmd);
      }
      return null;
  }
}
