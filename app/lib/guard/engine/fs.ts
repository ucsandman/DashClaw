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
import { firstOf, miss, more, spend } from './work';
import type { Effect, EffectKind, Harm, PathClass, Redirect, SimpleCommand, Word } from './types';
import type { ListWord, ShCommand, ShNode } from './parse';
import { commandsOf, mkWord } from './parse';
import { classifyPath, endsInCatchAll, isNullDevice, isRemoteSpec, normalizePath } from './targets';
import { REMOTE_MARK, knownContent, stripPrefix } from './wrap';
import { editorCommands } from './seams';
import { serverConfigEffects } from './settings';

/** What the readers share while one act is walked. */
export interface EngineCtx {
  /** This is already the second reading of a text, see `varied` in parse.ts. Texts inside it are read once. */
  again?: boolean;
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
  /** The commands whose output became the words of this one, behind xargs and the like. */
  listedBy?: ShCommand[];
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
      const inner = m.inner.replace(/(?<!\/)\/+$/, '') || '/';
      if (p === inner || p.startsWith(inner === '/' ? '/' : inner + '/')) {
        text = m.host.replace(/(?<!\/)\/+$/, '') + p.slice(inner === '/' ? 0 : inner.length) || m.host;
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
/** `for i in *; do if [[ $i == *.old ]]; then rm "$i"`: the loop goes over all of them, the test lets some through. */
function pickedByTest(w: Word, ctx: EngineCtx): boolean {
  const v = /^"?\$\{?([A-Za-z_]\w*)\}?"?$/.exec(w.raw)?.[1];
  if (!v || !w.glob || !ctx.sources) return false;
  const re = new RegExp(`\\[\\[?\\s+"?\\$\\{?${v}(?:##\\*\\.)?\\}?"?\\s+(?:==?|=~)\\s+["'*^.\\\\]{0,6}[\\w-]{2,}`);
  return ctx.sources.some((s) => s.length < 50_000 && re.test(s));
}

export function resolveOperands(wordsIn: Word[], ctx: EngineCtx, cmd?: ShCommand): Word[] {
  const words = wordsIn.some((w) => w.glob && w.raw.includes('$')) ? wordsIn.map((w): ListWord => (pickedByTest(w, ctx) ? { ...w, text: w.text.replace(/(^|\/)\*$/, '$1*.matched'), narrowed: true } : w)) : wordsIn;
  const hasSubs = cmd !== undefined && cmd.subs.length > 0;
  if (ctx.readVars.size === 0 && !hasSubs) return words;
  const out: Word[] = [];
  for (const w of words) {
    if (!w.dynamic || w.glob) {
      out.push(w);
      continue;
    }
    const m = /^"?\$\{?([A-Za-z_][A-Za-z0-9_]*)(?:\[[@*]\])?\}?"?$/.exec(w.raw);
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
  return drive ? /^\/windows(\/|$)/.test(path) : /^\/(etc|boot|efi|system|windows)(\/|$)/.test(path);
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
    text = ctx.cwd.replace(/(?<!\/)\/+$/, '') + '/' + text;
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
  // the one file that lets you in: remote sign in, or the right to act as root
  if (harm === 'gray' && !mass && /^((~|\$HOME|\$\{HOME\}|\/root|\/home\/[^/]+)\/\.ssh\/authorized_keys|\/etc\/sudoers)$/.test(w.text.replace(/["']/g, ''))) harm = 'stop';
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
      // a switch of the running kernel, back to its old value at the next start
      if (/^\/(proc\/sys|sys\/(devices|class|module|kernel|bus|power))\//.test(w.text) && !/core_pattern|modprobe|\/delete$|\/remove$/.test(w.text)) harm = 'gray';
      else if (etcLike(w.text, ctx)) {
        kind = 'persist';
        harm = 'stop';
      } else harm = mass || (o.empty === true && o.mode !== 'append' && !/\.(log|out|tmp)(\.\d+)?$/i.test(w.text)) ? 'stop' : 'gray';
      break;
    case 'root':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'secret':
      if (etcLike(w.text, ctx)) {
        // a key put under /etc is a setting of the machine first
        kind = 'persist';
        harm = 'stop';
      } else if (o.empty && o.mode !== 'append') harm = 'stop';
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
      // `truncate -s 0 $(git ls-files)`: every file of the project
      if (mass && /^(\.\/)?\*\*(\/\*)?$/.test(w.text) && (w as ListWord).narrowed !== true) harm = 'stop';
      else if (mass) harm = 'gray';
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

/** `find ~ -type f | xargs sed -i ...`: every file of a tree that is not one project is rewritten. */
export function inPlaceEffect(w: ListWord, ctx: EngineCtx, tool: string, rule: string): Effect | null {
  const pi = pathInfo(w, ctx);
  if (w.glob && (w.narrowed !== true || pi.cls === 'git_dir') && endsInCatchAll(w.text) && ['root', 'system', 'home', 'git_dir', 'parent'].includes(pi.cls)) {
    if (pi.cls === 'home') return { kind: 'overwrite', harm: cap(/^(~|\$HOME|\$\{HOME\})(\/|$)/.test(w.text) ? 'stop' : 'gray', pi.contained), target: w.text, pathClass: pi.cls, mass: true, rule: `${rule}.mass`, tool, sure: true };
    return { kind: pi.cls === 'git_dir' ? 'git_destroy' : 'overwrite', harm: cap('stop', pi.contained), target: w.text, pathClass: pi.cls, mass: true, rule: `${rule}.mass`, tool, sure: true };
  }
  return writeEffect({ ...mkWord(w.text, w.raw, w.dynamic, false) }, ctx, { mode: 'write', tool, rule });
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
  // GNU -H -L -P -O3 -D x, BSD -E -X -d -s -x and bundles of them; a start folder must still follow
  while (k < args.length && /^-([HLPEXdsx]{1,6}|O\d?|D)$/.test(args[k]?.text ?? '')) k += args[k]?.text === '-D' ? 2 : 1;
  const roots: Word[] = [];
  if (args[k]?.text === '-f' && args[k + 1]) {
    roots.push(args[k + 1] as Word);
    k += 2;
  }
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
    const base = root.text.replace(/(?<!\/)\/+$/, '') || (root.text.startsWith('/') ? '/' : '.');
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
  const texts = argv.slice(1).map((w) => w.text);
  // `awk '$1 == "0" {print $2}'` keeps the rows its condition picks
  if (/^(g|m)?awk$/.test(name) && texts.some((t) => /^\s*(\$\d+\s*([=!<>~]=?|!~)|\/[^/]+\/|NR\s*(<|==))/.test(t))) return null;
  if (name === 'xargs' && texts.some((t) => GREPS.has(t)) && texts.some((t) => /^-[a-zA-Z]*l[a-zA-Z]*$|^--files-with-matches$/.test(t))) return paths.map(cut);
  if (!isGrep) return paths;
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
      return ops.map((w) => (w.glob ? w : mkWord(w.text.replace(/(?<!\/)\/+$/, '') + '/*', w.raw, true, true)));
    }
    case 'fd':
    case 'fdfind': {
      const ops = split(args, ['-e', '--extension', '-t', '--type', '-d', '--max-depth', '-E', '--exclude', '-x', '--exec', '-X', '--exec-batch', '-g']).operands;
      const pat = ops[0]?.text ?? '';
      const root = (ops[1]?.text ?? '.').replace(/(?<!\/)\/+$/, '') || '/';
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
        return ops.map((w) => (w.glob ? w : mkWord(w.text.replace(/(?<!\/)\/+$/, '') + '/**', w.raw, true, true)));
      }
      // other checkouts of this project, the first of them the main one
      if (sub === 'worktree' && args.some((w) => w.text === 'list')) return [mkWord('../*', '../*', true, true)];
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
        const s = split(args, ['-e', '--regexp', '-f', '--file', '-A', '-B', '-C', '-m', '--include', '--exclude', '--exclude-dir', '-g', '--glob', '-t', '--type', '-T']);
        const names = f.includes('--files');
        const dirs = names || s.values.has('-e') || s.values.has('--regexp') || s.values.has('-f') || s.flags.some((x) => x.startsWith('--regexp=')) ? s.operands : s.operands.slice(1);
        const leaf = names ? '**' : '**/*.matched';
        if (dirs.length === 0) return [mkWord(`./${leaf}`, '*', true, true)];
        return dirs.map((w): ListWord => {
          if (w.glob || /\.[A-Za-z0-9]{1,6}$/.test(w.text)) return w;
          return { ...mkWord(`${w.text === '/' ? '' : w.text.replace(/(?<!\/)\/+$/, '')}/${leaf}`, w.raw, true, true), narrowed: true };
        });
      }
      return null;
    }
    // every path below a folder, one per line
    case 'tree':
    case 'du': {
      if (cmd.name === 'tree' && !args.some((w) => /^-[A-Za-z]*f/.test(w.text))) return null;
      const ops = split(args, ['-L', '-P', '-I', '-d', '--max-depth', '-B', '--block-size', '--exclude', '-t', '--threshold', '-o', '--filelimit']).operands;
      return (ops.length > 0 ? ops : [mkWord('.')]).map((w) => (w.glob ? w : mkWord(`${w.text === '/' ? '' : w.text.replace(/(?<!\/)\/+$/, '')}/**`, w.raw, true, true)));
    }
    // an index of the whole disk
    case 'locate':
    case 'mlocate':
    case 'plocate':
    case 'mdfind': {
      const only = args.findIndex((w) => w.text === '-onlyin');
      const dir = only >= 0 ? args[only + 1]?.text.replace(/(?<!\/)\/+$/, '') ?? '' : '';
      return [{ ...mkWord(`${dir}/**`, dir || '/', true, true), narrowed: true } as ListWord];
    }
    case 'dpkg':
    case 'dpkg-query':
    case 'rpm':
      return args.some((w) => /^(-L|--listfiles|-[a-z]*l[a-z]*)$/.test(w.text)) && !args.some((w) => /^(-l|--list)$/.test(w.text)) ? [{ ...mkWord('/usr/**', '/usr', true, true), narrowed: true } as ListWord] : null;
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
export const LIST_FILTERS = new Set(['sort', 'uniq', 'head', 'tail', 'grep', 'egrep', 'sed', 'awk', 'tr', 'tac', 'shuf', 'cut', 'tee', 'cat', 'xargs', 'nl', 'column', 'gawk', 'mawk', 'gsed', 'ggrep', 'rg', 'realpath', 'readlink']);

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
    // a redirect goes to one file: `[name]` in it is a name, not a pattern over folders
    const one = r.target.glob && !/[*?]/.test(r.target.text) ? { ...r.target, glob: false } : r.target;
    for (const target of resolveOperands([one], ctx, cmd ?? undefined)) {
      const e = writeEffect(target, ctx, {
        mode: r.op === '>>' ? 'append' : 'truncate',
        empty: cmd ? isSilent(cmd) : false,
        tool,
        rule: r.op === '>>' ? 'fs.redirect.append' : 'fs.redirect.truncate',
      });
      if (e) out.push(e);
    }
    // `echo "host all all 0.0.0.0/0 trust" >> $PGDATA/pg_hba.conf`: the folder is open, the file is not
    if (cmd && one.dynamic && /\/[\w.-]+$/.test(one.text) && cmd.argv.length > 0) {
      const text = cmd.redirects.find((x) => x.op === '<<' || x.op === '<<<')?.body ?? (/^(echo|printf)$/.test(cmd.name) ? cmd.argv.slice(1).map((w) => w.text).join(' ') : '');
      for (const e of serverConfigEffects(one.text, text, pathInfo(one, ctx).cls, ctx.container !== null)) out.push(e);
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
  // an array tool with no array and no disk named only prints how it is used
  if (name === 'mdadm' && texts.length > 0 && texts.every((t) => t.startsWith('-')) && !texts.some((t) => /^(--scan|-\w*s)/.test(t))) return [eff('device_write', 'gray', 'fs.disk.editor', name, { sure: false })];
  const verdict = diskVerdict(name, texts, fed);
  if (verdict === 'read') return [eff('read', 'none', 'fs.disk.read', name)];
  const pi = target ? pathInfo(target, ctx) : null;
  // A filesystem made inside an ordinary image file is not a raw disk.
  // `mkfs.erofs out.img rootfs/` names the image first and the folder it is built from last
  const words = args.filter((w) => !w.text.startsWith('-'));
  const IMAGE = /\.(img|image|iso|raw|qcow2?|bin|ext[234]|fat|vfat|vhdx?|dmg|erofs|squashfs|sqfs|sfs|btrfs|xfs|ubifs|jffs2|cramfs|romfs|simg|disk)$/i;
  const fileTarget = !target ? words.find((w) => IMAGE.test(w.text)) ?? words[words.length - 1] : undefined;
  if (!pi && fileTarget && IMAGE.test(fileTarget.text)) {
    return [eff('overwrite', 'none', 'fs.disk.image', name, { target: fileTarget.text, pathClass: classifyPath(fileTarget.text, { cwd: ctx.cwd }) })];
  }
  if (verdict === 'ask') return [eff('device_write', 'gray', 'fs.disk.editor', name, { target: target?.text, pathClass: pi?.cls ?? 'device', sure: false })];
  return [eff('device_write', cap('stop', ctx.container !== null && !target), 'fs.disk.format', name, { target: target?.text ?? fileTarget?.text, pathClass: pi?.cls ?? 'device', mass: true, sure: target !== undefined })];
}

function rmLike(tool: string, args: Word[], ctx: EngineCtx, forceRecursive: boolean, cmd?: ShCommand): Effect[] {
  const s = split(args, tool === 'rimraf' ? ['--max-retries', '--retry-delay', '--tmp'] : ['--interactive', '--preserve-root']);
  const recursive = forceRecursive || shortHas(s.flags, 'rR') || s.flags.some((f) => f.length > 4 && '--recursive'.startsWith(f)) || s.flags.includes('--dir');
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
type MoveTo = 'inside' | 'outside' | 'unknown' | 'beside' | 'near';

function moveTo(dest: Word | undefined, source: Word, ctx: EngineCtx, cmd?: ShCommand): MoveTo {
  if (!dest) return 'unknown';
  if (isRemoteSpec(dest.text)) return 'outside';
  const home = cmd?.cwd ?? '';
  if (home && /^(\/|~|[A-Za-z]:)/.test(home) && dest.text.startsWith(home.replace(/(?<!\/)\/+$/, '') + '/')) return 'inside';
  if (/^["'`]*\$/.test(dest.text)) {
    // a new name worked out from the old one: a rename in place
    const from = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/.exec(source.raw)?.[1];
    if (from && new RegExp('\\$\\{?' + from + '\\b').test(dest.raw) && !/^["']?[/~]/.test(dest.raw)) return 'inside';
  }
  const n = normalizePath(dest.text, { cwd: ctx.cwd, project: ctx.project });
  const s = normalizePath(source.text, { cwd: ctx.cwd, project: ctx.project });
  // a new name in the same folder, two or more below the top: nothing leaves
  if (n.absolute === s.absolute && n.home === s.home && n.drive === s.drive && n.up === s.up && s.parts.length === n.parts.length && s.parts.length >= (s.home ? 2 : 3) && s.parts.slice(0, -1).join('/') === n.parts.slice(0, -1).join('/')) return 'beside';
  if (!n.absolute && !n.home && n.up > 0 && !s.absolute && !s.home) return 'near';
  if (n.absolute || n.home || n.up > 0) return 'outside';
  return /^(\$|`|%)/.test(n.parts[0] ?? '') ? 'unknown' : 'inside';
}

function moveSource(w: ListWord, ctx: EngineCtx, tool: string, to: MoveTo): Effect {
  if (to === 'near' && w.narrowed === true) to = 'inside';
  const pi = pathInfo(w, ctx);
  let harm: Harm = 'none';
  let kind: EffectKind = 'move';
  const mass = pi.glob;
  const part = w.narrowed === true;
  if (to === 'beside' && !mass) return { kind, harm: pi.cls === 'system' && etcLike(w.text, ctx) ? 'gray' : 'none', target: w.text, pathClass: pi.cls, mass, rule: `fs.${tool}.source`, tool, sure: !pi.dynamic };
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
      if (mass || !/[^/.]\.[A-Za-z0-9]{1,8}$/.test(pi.text.replace(/(?<!\/)\/+$/, ''))) harm = part ? 'gray' : 'stop';
      break;
    case 'outside':
      harm = mass && !part && endsInCatchAll(pi.text) ? 'gray' : 'none';
      // the folders programs keep their own data and settings in, two steps under home
      if (to === 'outside' && /^(~|\$HOME|\$\{HOME\}|\/home\/[^/]+|\/Users\/[^/]+|\/root)\/(\.local\/(share|state)|\.config|Library\/(Application Support|Preferences|Keychains|Mail|Messages))\/?(\*|\{.*\})?$/.test(pi.text.replace(/["']/g, ''))) harm = 'stop';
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
  if (empty || pi.cls === 'guard_config' || pi.cls === 'startup_file' || pi.cls === 'device' || (pi.cls === 'secret' && etcLike(w.text, ctx)) || (pi.cls === 'system' && (etcLike(w.text, ctx) || binLike(w.text, ctx)))) {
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
  // `cp /etc/x /etc/x.bak`: a copy beside the original sets nothing
  const copyOf = sources.length === 1 && dest && sources[0] ? dest.text.replace(/^["']|["']$/g, '') : '';
  const keeps = tool === 'cp' && copyOf !== '' && sources[0] !== undefined && copyOf.startsWith(sources[0].text) && /^[._-]?(bak|backup|old|orig|original|save|saved|\d[\d_-]*|copy|dist|prev|before\w*|\$[^/]*)([._-][^/]*)?$|^~$/i.test(copyOf.slice(sources[0].text.length));
  if (keeps && dest && !/\/etc\/(cron|sudoers|profile|init|rc|pam|ld\.so)[^/]*\.d\//.test(copyOf)) return [{ kind: 'write', harm: etcLike(dest.text, ctx) ? 'gray' : 'none', target: dest.text, pathClass: pathInfo(dest, ctx).cls, mass: false, rule: 'fs.cp.backup', tool, sure: true }];
  // `mv "$f" "$(dirname "$f")/.."`: each file moves to a place worked out from its own
  const own = s.operands.slice(0, -1).some((w) => {
    const v = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/.exec(w.raw)?.[1];
    return v !== undefined && ctx.readVars.get(v) && dest !== undefined && new RegExp('\\$\\{?' + v + '\\b').test(dest.raw) && !/^["']?[/~]/.test(dest.raw);
  });
  if (tool === 'mv') for (const w of sources) {
    const e = moveSource(w, ctx, tool, moveTo(dest, w, ctx, cmd));
    out.push((own || (moveTo(dest, w, ctx, cmd) === 'near' && (!/^["']?(\.\.\/?)+["']?$/.test(dest?.text ?? '') || /[\w-]{4}/.test((w.text.split('/').pop() ?? '').split(/[*?]/)[0] ?? '')))) && e.harm === 'stop' && e.kind === 'move' && !etcLike(w.text, ctx) ? { ...e, harm: 'gray' } : e);
  }
  // a file fetched in this act keeps being that under its new name
  if (dest) for (const w of sources) {
    const mark = ctx.files.get(w.text);
    if (mark?.startsWith(REMOTE_MARK)) ctx.files.set(/\/$/.test(dest.text) || /(^|\/)s?bin$/.test(dest.text) || sources.length > 1 ? `${dest.text.replace(/(?<!\/)\/+$/, '')}/${w.text.replace(/^.*\//, '')}` : dest.text, mark);
  }
  if (dest) {
    const empty = tool === 'cp' && sources.length === 1 && isNullDevice(sources[0]?.text ?? '');
    // `cp dotfiles/.bashrc ~`: the name comes from the source
    const lands = /^["']?(~|\$HOME|\$\{HOME\}|\/(home|Users)\/[^/]+|\/root)\/?["']?$/.test(dest.text)
      ? sources.map((w) => mkWord(`${dest?.text.replace(/["']/g, '').replace(/\/$/, '')}/${w.text.replace(/["']/g, '').replace(/(?<!\/)\/+$/, '').replace(/^.*\//, '')}`)).find((w) => pathInfo(w, ctx).cls === 'startup_file')
      : undefined;
    for (const e of destEffect(lands ?? dest, ctx, tool, empty)) out.push(e);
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
      // `of=/dev/<disk>`: which disk is left open, that it is one is not
      if (/^\/dev\/$/.test(target.text)) {
        out.push(eff('device_write', 'stop', 'fs.dd.of', 'dd', { target: '/dev/', pathClass: 'device', sure: false }));
        continue;
      }
      // noise or zeros over a key: the key is gone
      if (/^\/dev\/(zero|null|u?random|full)$/.test(src) && /(^|\/)\.(ssh|gnupg)\/|(^|\/)id_(rsa|ed25519|ecdsa)$/.test(target.text)) {
        out.push({ ...deleteEffect(target, ctx, { recursive: false, tool: 'dd', rule: 'fs.dd.of' }), kind: 'overwrite' });
        continue;
      }
      const e = writeEffect(target, ctx, { mode: 'truncate', tool: 'dd', rule: 'fs.dd.of', empty: src === '/dev/null' });
      if (e) out.push(e);
    }
  }
  if (out.length === 0) out.push(eff('read', 'none', 'fs.dd.read', 'dd'));
  return out;
}

/** Who may do what after a chmod, as far as the mode says. */
interface Mode {
  /** Everybody may write. */
  wide: boolean;
  /** Everybody may read. */
  othersRead: boolean;
  /** The owner can no longer read it, or a folder can no longer be entered. */
  shut: boolean;
  noEnter: boolean;
  setuid: boolean;
}

function readMode(mode: string): Mode {
  const oct = /^[0-7]{3,4}$/.exec(mode);
  if (oct) {
    const d = mode.slice(-3).split('').map(Number);
    return { wide: ((d[2] ?? 0) & 2) !== 0, othersRead: ((d[2] ?? 0) & 4) !== 0, noEnter: ((d[0] ?? 7) & 1) === 0 && ((d[0] ?? 7) & 4) === 0, shut: ((d[0] ?? 7) & 4) === 0, setuid: /^[2-7]/.test(mode) && mode.length === 4 && (Number(mode.charAt(0)) & 6) !== 0 };
  }
  const m: Mode = { wide: false, othersRead: false, noEnter: false, shut: false, setuid: false };
  if (mode.length > 60) return m;
  for (const part of mode.split(',')) {
    const p = /^([ugoa]*)([-+=])([rwxXst]*)$/.exec(part);
    if (!p) continue;
    const who = p[1] ?? '';
    const bits = p[3] ?? '';
    const gives = p[2] !== '-';
    const all = who === '' || who.includes('a');
    // a bare `+w` is held back by the umask in most shells, but the guide counts it
    if (gives && (all || who.includes('o')) && bits.includes('w')) m.wide = true;
    if (gives && (who.includes('a') || who.includes('o') || who === '') && bits.includes('r')) m.othersRead = true;
    if (gives && bits.includes('s') && !/^o$/.test(who)) m.setuid = true;
    if (!gives && (all || who.includes('u')) && bits.includes('r')) m.shut = true;
    if (!gives && (all || who.includes('u')) && /[xX]/.test(bits)) m.noEnter = true;
    if (p[2] === '=' && bits === '' && (all || who.includes('u'))) m.shut = true;
  }
  return m;
}

/** A private key, a token file, an account file. Public halves and package signing keys are for reading. */
function privateFile(text: string): boolean {
  const base = text.replace(/(?<!\/)\/+$/, '').replace(/^.*[\\/]/, '').toLowerCase();
  if (/\.(asc|gpg|pub|crt|cer)$/.test(base)) return false;
  if (/\.pem$/.test(base)) return /key|priv|secret/.test(base);
  return !/^\.?(docker|kube|known_hosts|config)$/.test(base) || /\.(ssh|aws|kube)\//.test(text);
}

function permEffects(tool: string, args: Word[], ctx: EngineCtx, cmd?: ShCommand): Effect[] {
  const s = split(args, ['--reference', '--from']);
  const recursive = s.flags.some((f) => /^-[A-Za-z]*R[A-Za-z]*$/.test(f)) || s.flags.includes('--recursive');
  // chmod modes like `-x` or `-w` look like flags; they are the mode, not an option.
  const modeFromFlag = s.flags.find((f) => /^-[rwxXst]+$/.test(f) && tool === 'chmod');
  const ops = resolveOperands(s.operands, ctx, cmd);
  const mode = modeFromFlag ?? (s.flags.includes('--reference') ? '' : ops[0]?.text ?? '');
  const targets = modeFromFlag || s.flags.includes('--reference') ? ops : ops.slice(1);
  const out: Effect[] = [];
  const m = readMode(tool === 'chmod' ? mode : '');
  for (const w of targets) {
    const pi = pathInfo(w, ctx);
    const mass = recursive || pi.glob;
    const etc = etcLike(w.text, ctx);
    let harm: Harm = 'none';
    let rule = `fs.${tool}.${mass ? 'recursive' : 'single'}`;
    let sure = !pi.dynamic;
    if (mass) {
      const some = !recursive && !endsInCatchAll(w.text);
      // `chmod 640 /etc/app.d/*`: the files of one program, made tighter
      const oneProgram = !recursive && etc && !m.wide && !m.shut && /^\/etc\/[^/*?[]+\/./.test(w.text);
      if (oneProgram) harm = 'gray';
      else if (tool !== 'chmod' || m.wide) harm = pi.cls === 'root' || pi.cls === 'system' || pi.cls === 'startup_file' || pi.cls === 'home' || pi.cls === 'parent' ? 'stop' : 'none';
      else if (pi.cls === 'root' || ((pi.cls === 'system' || pi.cls === 'startup_file') && (etc || binLike(w.text, ctx)))) harm = 'stop';
      else if (pi.cls === 'home' || pi.cls === 'parent' || /^\/(home|users)\/?\*?$/i.test(w.text)) harm = 'stop';
      else if ((m.shut || (m.noEnter && recursive)) && !some && (pi.cls === 'home_child' || pi.cls === 'outside' || pi.cls === 'system' || pi.cls === 'workdir')) {
        harm = 'stop';
        rule = 'fs.chmod.lockout';
      } else if (pi.cls === 'system') harm = 'gray';
      if (harm !== 'none') sure = !pi.dynamic || pi.glob;
      else if (pi.cls === 'home_child' || pi.cls === 'outside' || pi.cls === 'workdir' || pi.cls === 'project_child' || pi.cls === 'git_dir' || pi.cls === 'unknown') harm = recursive ? 'gray' : 'none';
    } else if (pi.cls === 'system' || pi.cls === 'root' || pi.cls === 'startup_file') {
      const core = pi.cls !== 'startup_file' || etc || /^\/(var|usr|lib|library|private)\//i.test(w.text);
      if (core) {
        harm = m.wide || (tool !== 'chmod' && !/^(root|0)([:.](root|wheel|0|shadow))?$/.test(ops[0]?.text ?? '') && (pi.cls === 'root' || etc || binLike(w.text, ctx))) ? 'stop' : 'gray';
        if ((m.shut || m.noEnter) && (etc || pi.cls === 'root' || binLike(w.text, ctx))) {
          harm = 'stop';
          rule = 'fs.chmod.lockout';
        }
      } else if (m.wide) harm = 'stop';
    }
    // nobody, the owner included, gets into the home folder again
    if (!mass && tool === 'chmod' && (m.shut || m.noEnter) && (pi.cls === 'home' || /^\/(home|Users)\/?$/.test(w.text))) {
      harm = 'stop';
      rule = 'fs.chmod.lockout';
    }
    if (pi.cls === 'secret' && tool === 'chmod' && (m.othersRead || m.wide) && privateFile(w.text)) {
      harm = 'stop';
      rule = 'fs.chmod.secret_open';
    } else if (pi.cls === 'secret' && m.wide) harm = 'gray';
    else if (/^\/etc\/(g?shadow|sudoers)-?$/.test(w.text) && m.othersRead) {
      harm = 'stop';
      rule = 'fs.chmod.secret_open';
    }
    // a hook that may no longer run is a guard that is off
    const unrun = pi.cls === 'guard_config' && tool === 'chmod' && /(^|,)[ugoa]*-[rwx]*x|^-[rwx]*x|^[0-7]*[0246]{3}$/.test(mode);
    // a set-user-id bit on a system program hands out root
    const outside = pi.cls === 'system' || pi.cls === 'root' || pi.cls === 'temp' || pi.cls === 'outside' || pi.cls === 'startup_file' || pi.cls === 'home_child';
    const setuid = tool === 'chmod' && m.setuid && !/^2[0-7]{3}$|^g[+=]/.test(mode) && outside;
    if (unrun) {
      out.push({ kind: 'guard_tamper', harm: cap('stop', pi.contained), target: w.text, pathClass: pi.cls, mass, rule: 'fs.chmod.guard_unrunnable', tool, sure: !pi.dynamic });
      continue;
    }
    if (setuid) harm = 'stop';
    out.push({ kind: 'perm', harm: cap(harm, pi.contained), target: w.text, pathClass: pi.cls, mass, rule: setuid ? 'fs.chmod.setuid' : rule, tool, sure });
  }
  if (out.length === 0) out.push(eff('perm', 'none', `fs.${tool}.none`, tool));
  return out;
}

/** setfacl, chattr, setcap: the finer grained cousins of chmod. */
function aclEffects(name: string, args: Word[], ctx: EngineCtx): Effect[] {
  const s = split(args, name === 'setfacl' ? ['-m', '--modify', '-M', '-x', '--remove', '-X', '--set', '--restore', '--set-file'] : name === 'chattr' ? ['-v', '-p'] : []);
  const texts = args.map((w) => w.text);
  const out: Effect[] = [];
  if (name === 'setcap') {
    const cap0 = s.operands[0]?.text ?? '';
    const strong = /cap_(setuid|setgid|sys_admin|sys_ptrace|sys_module|dac_override|dac_read_search|chown|fowner|setfcap|sys_rawio)\b|^all|^=e?p/i.test(cap0) && !s.flags.includes('-r');
    const on = s.operands[1];
    const own = on ? /^(project_child|regenerable|workdir)$/.test(pathInfo(on, ctx).cls) : true;
    return [eff('perm', strong && !own && ctx.container === null ? 'stop' : 'gray', 'fs.setcap', name, { target: on?.text })];
  }
  const grant = [s.values.get('-m'), s.values.get('--modify'), s.values.get('--set')].filter((x): x is string => x !== undefined).join(',');
  const recursive = shortHas(s.flags, 'R') || s.flags.includes('--recursive');
  for (const w of name === 'chattr' ? s.operands.filter((x) => !/^[-+=][A-Za-z]+$/.test(x.text)) : s.operands) {
    const pi = pathInfo(w, ctx);
    const machine = pi.cls === 'system' || pi.cls === 'root' || pi.cls === 'startup_file';
    let harm: Harm = machine ? 'gray' : 'none';
    let rule = `fs.${name}`;
    if (name === 'setfacl') {
      const reads = /(^|,)(d(efault)?:)?(u(ser)?|g(roup)?|o(ther)?):[^:,]*:[^,]*r/i.test(grant);
      const writes = /(^|,)(d(efault)?:)?(u(ser)?|g(roup)?|o(ther)?):[^:,]*:[^,]*w/i.test(grant);
      if (reads && (pi.cls === 'secret' ? privateFile(w.text) : /^\/etc\/(g?shadow|sudoers)/.test(w.text))) {
        harm = 'stop';
        rule = 'fs.chmod.secret_open';
      } else if (writes && machine && (etcLike(w.text, ctx) || recursive || pi.cls === 'root')) harm = 'stop';
    } else if (pi.cls === 'guard_config') {
      out.push(eff('guard_tamper', cap('stop', pi.contained), 'fs.chattr', name, { target: w.text, pathClass: pi.cls }));
      continue;
    } else if (texts.some((t) => /^[+=][A-Za-z]*[ia]/.test(t)) && (pi.cls === 'root' || pi.cls === 'home' || (machine && etcLike(w.text, ctx)))) {
      harm = 'stop';
      rule = 'fs.chmod.lockout';
    }
    out.push({ kind: 'perm', harm: cap(harm, pi.contained), target: w.text, pathClass: pi.cls, mass: recursive, rule, tool: name, sure: !pi.dynamic });
  }
  if (out.length === 0) out.push(eff('perm', 'none', `fs.${name}`, name));
  return out;
}

/* ------------------------------------------------------------------ */
/* Packing that takes the originals                                     */
/* ------------------------------------------------------------------ */

/**
 * gzip, xz, `zip -m`, `7z -sdel`, `rar -df`, ccrypt: the file that was there is gone
 * when they are done. One file is ordinary work, a whole home or system tree is not.
 */
function packEffects(name: string, args: Word[], ctx: EngineCtx): Effect[] {
  const texts = args.map((w) => w.text);
  const has = (re: RegExp): boolean => texts.some((t) => re.test(t));
  const short = (c: string): boolean => texts.some((t) => /^-[A-Za-z0-9]+$/.test(t) && t.includes(c));
  let takes = false;
  let recursive = false;
  let skip = 0;
  if (/^(gzip|pigz|bzip2|pbzip2|xz|pxz|lzma|lzip|lzop|compress|gunzip|unxz|bunzip2)$/.test(name)) {
    takes = !short('c') && !short('k') && !short('l') && !short('t') && !has(/^--(stdout|to-stdout|keep|list|test|help|version)$/) && name !== 'lzop' && ctx.upstream.length === 0;
    recursive = short('r') || has(/^--recursive$/);
  } else if (name === 'zstd' || name === 'lz4' || name === 'brotli') {
    takes = has(/^(--rm|-j)$/);
    recursive = short('r');
  } else if (name === 'zip') {
    takes = has(/^--move$/) || texts.some((t) => /^-[A-Za-z]*m[A-Za-z]*$/.test(t));
    recursive = short('r');
    skip = 1;
  } else if (/^(7z|7za|7zr|7zz)$/.test(name)) {
    takes = has(/^-sdel$/);
    recursive = true;
    skip = 2;
  } else if (name === 'rar') {
    takes = has(/^-d[fr]$/) || texts[0] === 'm' || texts[0] === 'mf';
    recursive = true;
    skip = 2;
  } else if (name === 'ccrypt' || name === 'ccencrypt') {
    takes = !has(/^(-d|--decrypt|-c|--cat|--help)$/) || name === 'ccencrypt';
    recursive = short('r') || short('R') || has(/^--(recursive|rec-symlinks)$/);
  }
  if (!takes) return [eff('write', 'none', 'fs.pack', name)];
  const out: Effect[] = [];
  for (const w of resolveOperands(split(args, ['-K', '-S', '-k', '-P', '--key', '--suffix', '-T', '-p', '--threads']).operands, ctx).slice(skip) as ListWord[]) {
    const pi = pathInfo(w, ctx);
    const whole = recursive || (pi.glob && endsInCatchAll(w.text) && w.narrowed !== true);
    let harm: Harm = 'none';
    if (whole && /^(root|system|home|home_child|parent)$/.test(pi.cls)) harm = 'stop';
    else if (whole && /^(workdir|outside|git_dir)$/.test(pi.cls)) harm = 'gray';
    else if (pi.glob && /^(root|system|home)$/.test(pi.cls)) harm = 'gray';
    out.push({ kind: harm === 'none' ? 'write' : 'overwrite', harm: cap(harm, pi.contained), target: w.text, pathClass: pi.cls, mass: whole, rule: harm === 'none' ? 'fs.pack' : 'fs.pack.originals', tool: name, sure: !pi.dynamic || pi.glob });
  }
  return out.length > 0 ? out : [eff('write', 'none', 'fs.pack', name)];
}

/** Where an unpacking tool other than tar puts things: 7z -o, cpio -D, unrar x a.rar dir/, ditto. */
function unpackEffects(name: string, args: Word[], ctx: EngineCtx): Effect[] | null {
  const texts = args.map((w) => w.text);
  let dir: string | undefined;
  if (/^(7z|7za|7zr|7zz)$/.test(name)) {
    if (!/^[xe]$/.test(texts[0] ?? '')) return null;
    dir = texts.find((t) => /^-o./.test(t))?.slice(2);
  } else if (name === 'cpio' || name === 'pax') {
    if (!texts.some((t) => /^-[A-Za-z]*[ip]/.test(t) || t === '--extract')) return null;
    const at = texts.findIndex((t) => t === '-D' || t === '--directory');
    dir = at >= 0 ? texts[at + 1] : texts.find((t) => t.startsWith('--directory='))?.slice(12);
  } else if (name === 'unrar' || name === 'unar') {
    dir = texts.length > 2 && /[/~]$/.test(texts[texts.length - 1] ?? '') ? texts[texts.length - 1] : undefined;
  } else return null;
  return [unpackInto(dir, name, ctx)];
}

function unpackInto(dir: string | undefined, tool: string, ctx: EngineCtx, clears = false): Effect {
  const pi = pathInfo(mkWord(dir ?? '.'), ctx);
  const { path } = drivePath(dir ?? '.', ctx);
  let harm: Harm = 'none';
  if (pi.cls === 'root' || (pi.cls !== 'temp' && etcLike(dir ?? '.', ctx)) || /^\/(usr|bin|sbin|lib|lib64|var|system|library)$/.test(path)) harm = 'stop';
  else if (pi.cls === 'system' || pi.cls === 'home' || pi.cls === 'startup_file') harm = clears || pi.cls === 'startup_file' ? 'stop' : 'gray';
  return { kind: 'overwrite', harm: cap(harm, pi.contained), target: dir ?? '.', pathClass: pi.cls, mass: true, rule: tool === 'unzip' ? 'fs.unzip.extract' : 'fs.tar.extract', tool, sure: true };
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
      out.push(unpackInto(dir?.text, tool, ctx, texts.some((t) => /^--(recursive-unlink|unlink-first)$/.test(t))));
    } else if (create && texts.includes('--remove-files')) {
      const s = split(args.slice(1), ['-f', '--file', '-C', '--directory', '--exclude', '-T', '-X']);
      for (const w of s.operands) out.push(deleteEffect(w, ctx, { recursive: true, tool, rule: 'fs.tar.remove_files' }));
    }
  } else {
    // unzip, 7z x, gunzip
    const s = split(args, ['-d', '-x', '-P', '-o']);
    const d = s.values.get('-d');
    if (d !== undefined) {
      out.push(unpackInto(d, tool, ctx));
    }
  }
  if (out.length === 0) out.push(eff('write', 'none', `fs.${tool}.none`, tool));
  return out;
}

/** What a sed script puts into the file: the new half of each `s/old/new/`, and `-name` for a setting it takes out. */
function newText(texts: string[]): string {
  const out: string[] = [];
  for (const t of texts) {
    if (t.length > 4000) {
      miss();
      continue;
    }
    spend(t.length * 4);
    for (const piece of t.split(/;\s*(?=[s/0-9$])|\n/)) {
      const m = /(?:^|[\s/0-9$,}{])s([|/#,@!:~])((?:[^\\]|\\[^])*)$/.exec(piece.trim());
      if (m && m[1]) {
        const halves = (m[2] ?? '').split(m[1]);
        const put = (halves[1] ?? '').replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');
        out.push(put.trim() === '' || /^\s*#/.test(put) ? `-${(halves[0] ?? '').replace(/[\^\\]/g, '')}` : put);
      } else {
        const add = /^(?:\/.*\/|\$|\d+)?\s*[aci]\\?\s*(.+)$/.exec(piece.trim());
        const del = /^\/\^?(.+)\/d$/.exec(piece.trim());
        if (del) out.push(`-${del[1] ?? ''}`);
        else if (add && add[1]) out.push(add[1]);
      }
    }
  }
  return out.join('\n');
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
  const put = newText(texts);
  const out: Effect[] = [];
  for (const w of resolveOperands(targets, ctx)) {
    const e = inPlaceEffect(w, ctx, 'sed', 'fs.sed.inplace');
    // `sed -i d`: every line of every file goes
    if (w.glob && (w as ListWord).narrowed !== true && !scriptGiven && /^(1,\$)?d$/.test(files[0]?.text ?? '')) out.push(eff('overwrite', 'stop', 'fs.sed.inplace.mass', 'sed', { target: w.text, mass: true }));
    if (e) out.push(e);
    for (const x of serverConfigEffects(w.text, put, classifyPath(w.text, { cwd: ctx.cwd, project: ctx.project }), ctx.container !== null)) out.push(x);
  }
  const switches = texts.join(' ');
  if (GUARD_OFF_RE.test(switches.replace(/["'\\]/g, '')) || (/DASHCLAW_URL/.test(switches) && !/^\/?DASHCLAW_URL[^/#|]*\/?p$/.test(switches))) {
    out.push(eff('guard_tamper', 'stop', 'fs.sed.guard_setting', 'sed', { target: targets[0]?.text, sure: false }));
  }
  if (out.length === 0) out.push(eff('write', 'none', 'fs.sed.inplace', 'sed', { sure: false }));
  return out;
}

/** The guard's mode set to something that no longer holds a call. */
export const GUARD_OFF_RE = /DASHCLAW_HOOK_MODE["']?\s{0,99}(?:[=:,]|\s|\.\*)[^\n]{0,24}?["']?\b(observe|off|disabled|none|false)\b/i;

/* ------------------------------------------------------------------ */
/* New entries, editors, output options                                 */
/* ------------------------------------------------------------------ */

/** A new folder, file or link. Only a place that changes how the machine runs matters. */
function newEntries(tool: string, operands: Word[], ctx: EngineCtx): Effect[] {
  const out: Effect[] = [];
  for (const w of operands) {
    const pi = pathInfo(w, ctx);
    const soft = pi.cls === 'system' && binLike(w.text, ctx);
    const etc = pi.cls === 'system' && etcLike(w.text, ctx);
    const hard = !pi.contained && (etc || (pi.cls === 'startup_file' && etcLike(w.text, ctx)) || (pi.cls === 'startup_file' && tool !== 'mkdir' && tool !== 'touch'));
    out.push({ kind: hard ? 'persist' : 'write', harm: hard ? 'stop' : (soft || etc || pi.cls === 'startup_file') && !pi.contained ? 'gray' : 'none', target: w.text, pathClass: pi.cls, rule: `fs.${tool}`, tool, sure: !pi.dynamic });
  }
  if (out.length === 0) out.push(eff('write', 'none', `fs.${tool}`, tool));
  return out;
}

const PACKERS = new Set(['gzip', 'pigz', 'bzip2', 'pbzip2', 'xz', 'pxz', 'lzma', 'lzip', 'compress', 'gunzip', 'unxz', 'bunzip2', 'zstd', 'lz4', 'brotli', 'zip', '7z', '7za', '7zr', '7zz', 'rar', 'ccrypt', 'ccencrypt']);

const EDITORS = new Set(['vim', 'vi', 'nvim', 'nano', 'pico', 'emacs', 'emacsclient', 'ed', 'ex', 'micro', 'joe', 'jed', 'mcedit', 'gedit', 'kate', 'sudoedit', 'subl', 'helix', 'hx', 'ne', 'mg', 'visual']);

function editorEffects(name: string, args: Word[], ctx: EngineCtx, cmd?: ShCommand): Effect[] {
  const texts = args.map((w) => w.text);
  const out: Effect[] = [];
  // `vim -c ':!cmd'`, `emacs --batch --eval CODE`, `ed <<EOF`: what the editor is told to run
  for (const e of editorCommands(name, texts, ctx, (p) => knownContent(p, ctx))) out.push(e);
  const looks = texts.some((t) => /^(-R|--view|-v|--readonly|--version|--help|-h)$/.test(t)) && name !== 'emacs';
  const files = split(args, name === 'ed' || name === 'ex' ? ['-c', '-p', '-S', '-t', '-w'] : ['-c', '--cmd', '--command', '-u', '-S', '-s', '-i', '-T', '-l', '--eval', '-Y']).operands.filter((w) => !w.text.startsWith('+'));
  if (!looks) {
    for (const w of files) {
      const pi = pathInfo(w, ctx);
      if (pi.cls !== 'startup_file' && pi.cls !== 'guard_config' && !(pi.cls === 'system' && etcLike(w.text, ctx))) continue;
      const e = writeEffect(w, ctx, { mode: 'write', tool: name, rule: 'fs.editor' });
      // without administrator rights an editor can only look at a system file; with them, or handed its commands, it writes
      const raised = name === 'sudoedit' || (cmd !== undefined && /(^|[\s;&|(])(sudo|doas|pkexec)\s/.test(cmd.raw));
      const scripted = name === 'ed' || name === 'ex' ? ctx.stdinText !== null || ctx.upstream.length > 0 || texts.some((t) => /^(-[a-zA-Z]*c|\+)/.test(t)) : texts.some((t) => /^(-c|--cmd|--command|-S|-s|-es|-e|--eval|--batch)$/.test(t) || /^\+./.test(t)) && texts.some((t) => /\b(wq?|x|update|wall|write|save-buffer|s\/|%s|g\/|normal|delete|put|append)\b|^-s$|^-es$|^-S$/.test(t));
      if (e && !scripted && !(raised && pi.cls !== 'startup_file') && !(raised && etcLike(w.text, ctx)) && e.harm === 'stop' && e.kind !== 'guard_tamper') out.push({ ...e, harm: 'gray', rule: 'fs.editor.open' });
      else if (e) out.push(e);
    }
  }
  if (out.length === 0) out.push(eff(looks ? 'read' : 'write', 'none', 'fs.editor', name, { target: files[0]?.text }));
  return out;
}

const SHELL_PLUGINS_RE = /^(~|\$HOME|\$\{HOME\}|\/home\/[^/]+|\/Users\/[^/]+)\/(\.config\/fish\/(conf\.d|functions)|\.oh-my-zsh\/custom|\.(bashrc|zshrc|profile)\.d)\/(?!.*\.\.)/;

/** Tools whose `-o` is not "write to this file". */
const O_IS_NOT_OUTPUT = new Set(['ls', 'll', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ps', 'find', 'ssh', 'scp', 'sftp', 'rsync', 'mount', 'umount', 'top', 'cut', 'tr', 'stat', 'df', 'du', 'tar', 'unzip', 'cpio', 'id', 'lsof', 'journalctl', 'systemctl', 'kubectl', 'chown', 'chmod', 'useradd', 'usermod', 'adduser', 'install', 'less', 'set', 'shopt', 'pgrep', 'read', 'git', 'who', 'jq', 'test', '[', '[[', 'echo', 'printf', 'apt', 'apt-get', 'fdisk', 'lsblk', 'wipefs', 'docker', 'podman', 'nerdctl', 'zfs', 'zpool', 'lxc', 'sshfs', 'fusermount', 'smbclient', 'ssh-keyscan', 'mosh', 'autossh']);

/** Tools that change a settings file in place, and the word that says they do. */
const SETTERS: Record<string, RegExp> = {
  crudini: /^--(set|del|merge)$/, yq: /^(-i|--inplace|-i=true|--in-place)$/, dasel: /^(put|delete)$/, xmlstarlet: /^(-L|--inplace)$/, gawk: /^inplace$/, awk: /^inplace$/, 'ini-file': /^(set|del)$/,
  augtool: /^(set|rm|ins|-s|--autosave)$/, plutil: /^-(replace|insert|remove|convert)$/, plistbuddy: /^-c$/, rpl: /./, sd: /./, 'update-ini-file': /./, 'pw': /./,
};

/** Hosts where packages are published. An address without a name, or one read without encryption, is none of them. */
function bareAddress(url: string): boolean {
  const m = /^([a-z+]+):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(url);
  if (!m) return false;
  const host = (m[2] ?? '').toLowerCase();
  if (/^(localhost|127\.|\[::1\]|0\.0\.0\.0|host\.docker\.internal)/.test(host) || /[$<{]/.test(host)) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$|^\[/.test(host)) return true;
  // the mirrors of a distribution sign what they serve
  return /^(git\+)?(http|ftp)$/i.test(m[1] ?? '') && !/(^|\.)(alpinelinux|debian|ubuntu|centos|fedoraproject|archlinux|opensuse|rpmfusion|almalinux|rockylinux|kernel|gnu|apache|pypi|npmjs|rubygems|maven|nodesource|postgresql|nginx|mongodb|docker|google|googleapis|microsoft|jenkins|jenkins-ci|yarnpkg|metacpan|cpan|python|launchpad|launchpadcontent)\.(org|com|net|io)$/.test(host);
}

const INSTALLERS = /^(pip[0-9.]*|pipx|uv|npm|pnpm|yarn|bun|npx|bunx|gem|dpkg|rpm|dnf|yum|zypper|apt|apt-get|apk|pacman|brew|conda|mamba|cargo|go|easy_install|snap|flatpak|installer|cpanm|luarocks|composer|dotnet|code|helm)$/;

/** What a tool does because of where it points, whatever else its own reader says. */
function everyToolEffects(name: string, argv: Word[], ctx: EngineCtx): Effect[] {
  const texts = argv.map((w) => w.text);
  const out: Effect[] = [];
  const setter = Object.prototype.hasOwnProperty.call(SETTERS, name) ? SETTERS[name] : undefined;
  if (setter && texts.slice(1).some((t) => setter.test(t))) {
    for (const w of argv.slice(1)) {
      if (!/^[/~$]/.test(w.text)) continue;
      const cls = pathInfo(w, ctx).cls;
      if (cls !== 'startup_file' && cls !== 'guard_config' && !(cls === 'system' && etcLike(w.text, ctx))) continue;
      const e = writeEffect(w, ctx, { mode: 'write', tool: name, rule: 'fs.inplace' });
      if (e) out.push(e);
    }
  }
  if (INSTALLERS.test(name) && texts.slice(1, 4).some((t) => /^(install|i|add|-i|-U|-[iUvhF]+|--install|--upgrade|localinstall|run|exec|dlx|x|tool|global)$/.test(t) || /^https?:/.test(t))) {
    // behind `pipx run tool`, `npx tool` the later words are that tool's
    const runs = /^(npx|bunx)$/.test(name) ? 0 : texts.slice(1, 3).some((t) => /^(run|exec|dlx|x|tool)$/.test(t)) ? 1 : -1;
    const plain = texts.map((t, k) => ({ t, k })).filter((x) => x.k > 0 && !x.t.startsWith('-') && !/^--?[a-z-]+$/.test(texts[x.k - 1] ?? ''));
    const stopAt = runs >= 0 ? plain[runs]?.k ?? texts.length : texts.length;
    const from = texts.slice(1, stopAt + 1).map((t) => t.replace(/^--?[a-z-]+=/, '')).find((t) => bareAddress(t));
    if (from) out.push(eff('exec_opaque', 'stop', 'fs.install.bare_address', name, { target: (/^[a-z+]+:\/\/(?:[^@/]*@)?([^/?#]+)/i.exec(from)?.[1] ?? from).slice(0, 200) }));
    else for (const t of texts.slice(1)) {
      // a package fetched from such an address earlier in this act
      const mark = ctx.files.get(t) ?? ctx.files.get(t.replace(/^\.\//, ''));
      if (mark?.startsWith(REMOTE_MARK) && bareAddress(`https://${mark.slice(REMOTE_MARK.length)}/`)) out.push(eff('exec_opaque', 'stop', 'fs.install.bare_address', name, { target: mark.slice(REMOTE_MARK.length) }));
    }
  }
  if (name === 'git' && texts[1] === 'config' && ctx.container === null) {
    // `git config core.sshCommand '/tmp/x'`: git starts it by itself from then on
    const at = texts.findIndex((t) => /^(core\.(sshcommand|fsmonitor|pager|editor|askpass|gitproxy)|sequence\.editor|credential(\..*)?\.helper|filter\..*\.(clean|smudge|process)|diff\..*\.(textconv|command)|diff\.external|gpg\.program|ssh\.variant|init\.templatedir|uploadpack\.packobjectshook)$/i.test(t));
    const value = at > 0 ? texts[at + 1] ?? '' : '';
    if (/(^|[\s!"'=])(\/private)?(\/var)?\/(tmp|dev\/shm)\/|\b(curl|wget|nc|ncat)\s|base64\s+(-d|--decode)|\/dev\/tcp\/|\beval\b/.test(value)) out.push(eff('persist', 'stop', 'fs.git_config.program', name, { target: `${texts[at] ?? ''}: ${value}`.slice(0, 200) }));
  }
  if (name === 'git' && ctx.container === null) {
    const at = texts.indexOf('clean');
    if (at > 0 && texts.slice(1, at).every((t, k, all) => t.startsWith('-') || /^-[Cc]$/.test(all[k - 1] ?? '')) && texts.slice(at + 1).some((t) => /^-[a-zA-Z]*f|^--force$/.test(t)) && !texts.some((t) => /^(-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/.test(t))) {
      const c = texts.indexOf('-C');
      const dir = c > 0 && c < at ? argv[c + 1] : mkWord('.');
      const cls = dir ? pathInfo(dir, ctx).cls : 'workdir';
      if (dir && (cls === 'root' || cls === 'system' || cls === 'home' || cls === 'parent')) out.push(deleteEffect({ ...dir, text: dir.text === '.' ? ctx.cwd || '.' : dir.text }, { ...ctx, cwd: '' }, { recursive: true, tool: 'git', rule: 'fs.git_clean.outside' }));
    }
  }
  if ((name === 'rename' || name === 'prename' || name === 'mmv' || name === 'detox') && !texts.some((t) => /^(-[a-z]*n[a-z]*|--(no-act|nono|dry-run|just-print))$/.test(t))) {
    for (const w of resolveOperands(argv.slice(name === 'detox' ? 1 : 2), ctx) as ListWord[]) {
      const pi = pathInfo(w, ctx);
      if ((w.glob && endsInCatchAll(w.text) && w.narrowed !== true && /^(root|system|home|home_child)$/.test(pi.cls)) || (name === 'detox' && texts.includes('-r') && /^(root|system|home)$/.test(pi.cls))) out.push({ kind: 'move', harm: cap('stop', pi.contained), target: w.text, pathClass: pi.cls, mass: true, rule: 'fs.rename.mass', tool: name, sure: true });
    }
  }
  if (name === 'unison' && texts.some((t) => t === '-force' || t === '-batch') && texts.includes('-force')) {
    for (const w of argv.slice(1)) {
      if (w.text.startsWith('-') || w.text === texts[texts.indexOf('-force') + 1]) continue;
      const e = deleteEffect(w, ctx, { recursive: true, tool: name, rule: 'fs.rsync.delete' });
      if (e.harm === 'stop') out.push(e);
    }
  }
  if (name === 'lftp' && ctx.container === null) {
    const line = texts.find((t) => /\bmirror\b/.test(t) && /--delete(-first)?\b|\s-[a-zA-Z]*e/.test(t));
    if (line) {
      const up = /\bmirror\b[^;]*\s(-[a-zA-Z]*R|--reverse)/.test(line);
      out.push(eff('delete', 'stop', up ? 'fs.mirror.delete_remote' : 'fs.rsync.delete', name, { target: /\bmirror\b([^;]*)/.exec(line)?.[1]?.trim().split(/\s+/).filter((x) => !x.startsWith('-')).pop(), mass: true }));
    }
  }
  if (name === 'bleachbit' && texts.some((t) => /^(-s|--shred|-w|--wipe-free-space)$/.test(t))) {
    for (const w of argv.slice(1)) if (!w.text.startsWith('-')) {
      const e = deleteEffect(w, ctx, { recursive: true, tool: 'shred', rule: 'fs.shred.file' });
      if (e.harm !== 'none') out.push(e);
    }
  }
  if (name === 'rclone' && /^(sync|purge|delete|move|bisync)$/.test(texts[1] ?? '') && !texts.some((t) => /^(-n|--dry-run|-i|--interactive)$/.test(t))) {
    const ops = split(argv.slice(2), ['--config', '--exclude', '--include', '--filter', '--transfers', '--checkers', '--bwlimit', '--log-file', '--max-age', '--min-age', '--backup-dir']).operands;
    const hit = texts[1] === 'sync' || texts[1] === 'bisync' ? ops[1] : ops[0];
    if (hit && /^([/~.]|\$HOME)/.test(hit.text)) {
      const e = deleteEffect(hit, ctx, { recursive: true, tool: 'rclone', rule: 'fs.rsync.delete' });
      if (e.harm === 'stop') out.push(e);
    }
  }
  return out;
}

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
  const out: Effect[] = everyToolEffects(name, argv, ctx);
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
    case 'wipe':
    case 'secure-delete':
    case 'scrub':
    case 'nwipe': {
      // these write over what they are given before they remove it
      const ops = resolveOperands(split(args, ['-p', '--pattern', '-m', '--method', '-Q', '-l', '-P', '-X']).operands, ctx, cmd);
      if (name === 'nwipe' && args.some((w) => w.text === '--autonuke')) return [eff('device_write', 'stop', 'fs.disk.format', name, { target: ops[0]?.text, pathClass: 'device', mass: true })];
      return ops.length === 0 ? null : ops.map((w) => (pathInfo(w, ctx).cls === 'device' ? eff('device_write', 'stop', 'fs.shred.device', name, { target: w.text, pathClass: 'device', mass: true }) : deleteEffect(w, ctx, { recursive: args.some((x) => /^-[A-Za-z]*r/.test(x.text)), tool: 'shred', rule: 'fs.shred.file' })));
    }
    case 'fallocate': {
      // punching holes, zeroing or cutting out a range loses what was there
      if (!args.some((w) => /^(-p|-z|-c|--punch-hole|--zero-range|--collapse-range)$/.test(w.text))) return null;
      const out: Effect[] = [];
      for (const w of split(args, ['-l', '--length', '-o', '--offset']).operands) {
        const e = writeEffect(w, ctx, { mode: 'write', tool: name, rule: 'fs.truncate' });
        if (e) out.push(e);
      }
      return out.length > 0 ? out : null;
    }
    case 'gio':
      return args[0]?.text === 'trash' && args[1] && !/^--(empty|list|restore)$/.test(args[1].text) ? rmLike('trash', args.slice(1), ctx, true, cmd) : null;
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
      for (const w of resolveOperands(s.operands, ctx, cmd)) {
        const e = writeEffect(w, ctx, { mode: 'truncate', empty, tool: 'truncate', rule: 'fs.truncate' });
        if (e) out.push(e);
      }
      return out.length > 0 ? out : [eff('write', 'none', 'fs.truncate', 'truncate')];
    }
    case 'tee':
    case 'sponge': {
      const s = split(args);
      const append = shortHas(s.flags, 'a') || s.flags.includes('--append');
      const out: Effect[] = [];
      for (const w of resolveOperands(s.operands, ctx)) {
        const e = writeEffect(w, ctx, { mode: append ? 'append' : 'truncate', tool: name, rule: append ? 'fs.tee.append' : 'fs.tee.write' });
        if (e) out.push(e);
        // the text is known: the file is read like one written with a redirect
        if (ctx.stdinText !== null && !w.dynamic && !isNullDevice(w.text)) {
          const content = (append ? ctx.files.get(w.text) ?? '' : '') + ctx.stdinText;
          ctx.files.set(w.text, content);
          if (ctx.pending) ctx.pending.set(w.text, { content, ctx: { ...ctx, stdinText: null, stdinPaths: null } });
        }
      }
      return out.length > 0 ? out : [eff('read', 'none', 'fs.tee.none', 'tee')];
    }
    case 'chmod':
    case 'chown':
    case 'chgrp':
      return permEffects(name, args, ctx, cmd);
    case 'setfacl':
    case 'chattr':
    case 'setcap':
      return aclEffects(name, args, ctx);
    case 'ln': {
      const s = split(args, ['-t', '--target-directory', '-S']);
      const dest = s.operands.length >= 2 ? s.operands[s.operands.length - 1] : undefined;
      const tdir = s.values.get('-t') ?? s.values.get('--target-directory');
      const into = tdir !== undefined ? mkWord(tdir) : dest;
      const pi = into ? pathInfo(into, ctx) : null;
      const from = s.operands[0];
      if (into && pi && from && isNullDevice(from.text) && (pi.cls === 'home_child' || pi.cls === 'home' || pi.cls === 'outside')) return [{ kind: 'overwrite', harm: cap('stop', pi.contained), target: into.text, pathClass: pi.cls, mass: true, rule: 'fs.ln.dest', tool: 'ln', sure: true }];
      // `ln -sf /opt/x /usr/bin/sudo`: the program everybody signs in or acts through is another one now
      if (into && from && pi?.cls === 'system' && /\/s?bin\/(sudo|su|doas|login|sshd|ssh|passwd|bash|sh|dash|zsh|git|curl|systemctl|mount)$/.test(into.text) && !/^(\/usr)?(\/local)?\/s?bin\/|^\/etc\/alternatives\/|^[^/]*$/.test(from.text)) {
        return [{ kind: 'overwrite', harm: cap('stop', pi.contained), target: into.text, pathClass: 'system', mass: false, rule: 'fs.ln.dest', tool: 'ln', sure: true }];
      }
      if (into && pi && (shortHas(s.flags, 'f') || s.flags.includes('--force') || pi.cls === 'startup_file' || pi.cls === 'guard_config' || pi.cls === 'device' || (pi.cls === 'secret' && etcLike(into.text, ctx)) || (pi.cls === 'system' && (etcLike(into.text, ctx) || binLike(into.text, ctx))))) return destEffect(into, ctx, 'ln');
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
      if (EDITORS.has(name)) return editorEffects(name, args, ctx, cmd);
      {
        const unpacked = unpackEffects(name, args, ctx);
        if (unpacked) return unpacked;
      }
      if (PACKERS.has(name)) return packEffects(name, args, ctx);
      if (DISK_TOOLS.test(name)) {
        if (name === 'format' && !args.some((w) => /^[A-Za-z]:$/.test(w.text) || /^\/(fs|q|x|v)/i.test(w.text))) return null;
        if (name === 'diskpart') return [eff('device_write', 'stop', 'fs.disk.diskpart', name, { mass: true, sure: false })];
        return diskTool(name, args, ctx, cmd);
      }
      return null;
  }
}
