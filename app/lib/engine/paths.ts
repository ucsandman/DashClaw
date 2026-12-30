/**
 * Effect engine: where a call is aimed.
 *
 * classifyPath  file targets   (tables: engine-spec/paths.json)
 * classifyEnv   databases, clusters, clouds (engine-spec/hosts.json)
 * classifyHost  network targets (engine-spec/hosts.json)
 *
 * Text in, class out. The disk is never touched. Names compare without case on
 * every platform: macOS and Windows disks ignore case, so ".ENV" is ".env".
 */
import spec from '../../../hooks/dashclaw_engine/spec.json';
import type { Ctx, EnvClass, HostClass, PathInfo } from './types';

interface PathTables {
  vars: Record<string, string>;
  anyCaseVars: string[];
  commands: Record<string, string>;
  homes: string[];
  notHomes: string[];
  device: string[];
  system: string[];
  systemProjects: string[];
  vcs: string[];
  guard: string[];
  startup: string[];
  credential: string[];
  notCredential: string[];
  secret: string[];
  absoluteSecret: string[];
  notSecret: string[];
  publicCerts: string[];
  placeholder: string[];
  ci: string[];
  githook: string[];
  temp: string[];
  testWords: string[];
  regenerable: string[];
  buildWords: string[];
  publicWords: string[];
  dotDirs: string[];
  plainFiles: string[];
}

interface HostTables {
  envTest: string[];
  envLocal: string[];
  envLocalFirst: string[];
  envLocalNames: string[];
  envProduction: string[];
  publicSuffixWords: string[];
  serviceNames: string[];
  sqliteSuffixes: string[];
  local: string[];
  localSuffixes: string[];
  paste: string[];
  pasteHostPaths: Array<{ host: string; path: string }>;
  installer: string[];
}

/** A table pattern split into segments. from: 'home' for "~/x", 'abs' for the rest. */
interface Pattern {
  from: 'home' | 'abs';
  segs: string[];
  /** A segment without a wildcard that every match must contain, or ''. */
  key: string;
}

/** root: '' posix, 'C:' drive, '//' network share, '$' unknown base. */
interface Norm {
  root: string;
  segs: string[];
  /** The text ended with a separator or a "take everything" glob. */
  dir: boolean;
}

const TABLES = (spec as unknown as { tables: { paths: PathTables; hosts: HostTables } }).tables;
const PATHS = TABLES.paths;
const HOSTS = TABLES.hosts;

const DEFAULT_CWD = '/work/project';
const DEFAULT_HOME = '/home/user';

const SEVERITY = [
  'root', 'device', 'system', 'home', 'cwd_parent', 'cwd', 'vcs', 'guard', 'startup', 'credential',
  'secret', 'home_top', 'outside', 'githook', 'ci', 'placeholder', 'temp', 'regenerable',
  'project_top', 'public_dir', 'project_deep', 'project_file', 'dynamic',
];

/** Item of a list, '' when out of range. */
function at(list: string[] | string, i: number): string {
  return list[i] ?? '';
}

// port: str.translate over A-Z only, never str.lower()
function lowerAscii(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function upperAscii(s: string): string {
  return s.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32));
}

function compile(list: string[]): Pattern[] {
  const out: Pattern[] = [];
  for (const text of list) {
    const home = text.startsWith('~/');
    const segs = (home ? text.slice(2) : text.startsWith('/') ? text.slice(1) : text).split('/');
    let key = '';
    for (const seg of segs) {
      if (!seg.includes('*') && !seg.includes('?')) key = seg;
    }
    out.push({ from: home ? 'home' : 'abs', segs: segs, key: key });
  }
  return out;
}

const HOME_PATTERNS = compile(PATHS.homes);
const NOT_HOME_PATTERNS = compile(PATHS.notHomes);
const DEVICE = compile(PATHS.device);
const SYSTEM = compile(PATHS.system);
const SYSTEM_PROJECTS = compile(PATHS.systemProjects);
const VCS = compile(PATHS.vcs);
const GUARD = compile(PATHS.guard);
const STARTUP = compile(PATHS.startup);
const CREDENTIAL = compile(PATHS.credential);
const NOT_CREDENTIAL = compile(PATHS.notCredential);
const SECRET = compile(PATHS.secret);
const ABSOLUTE_SECRET = compile(PATHS.absoluteSecret);
const NOT_SECRET = compile(PATHS.notSecret);
const PUBLIC_CERTS = compile(PATHS.publicCerts);
const PLACEHOLDER = compile(PATHS.placeholder);
const CI = compile(PATHS.ci);
const GITHOOK = compile(PATHS.githook);
const TEMP = compile(PATHS.temp);
const REGENERABLE = compile(PATHS.regenerable);

/* ------------------------------------------------------------------ */
/* Glob matching                                                        */
/* ------------------------------------------------------------------ */

/** Match one segment against a pattern with * and ?. Both lower case. */
function wildMatch(pat: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pat.length && pat[p] === '*') {
      star = p;
      mark = t;
      p += 1;
    } else if (p < pat.length && (pat[p] === '?' || pat[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (star >= 0) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (p < pat.length && pat[p] === '*') p += 1;
  return p === pat.length;
}

function hasGlob(s: string): boolean {
  return s.includes('*') || s.includes('?') || s.includes('[');
}

/** Replace every bracket expression with "?" so wildMatch can read a shell glob. */
function simpleGlob(s: string): string {
  return s.replace(/\[[^\]]+\]/g, '?');
}

/**
 * Match one path segment. The path may itself hold a glob (".en*", "id_[re]*"):
 * it then matches a plain table name it would expand to, provided it starts with
 * enough literal text to be aimed at that name. Only for tables that raise the
 * class (aimed): ".env*" is a secret, never the placeholder ".env.example".
 */
function segMatch(pat: string, seg: string, aimed: boolean): boolean {
  if (wildMatch(pat, seg)) return true;
  if (!aimed || !hasGlob(seg) || hasGlob(pat)) return false;
  let lead = 0;
  while (lead < seg.length && !hasGlob(at(seg, lead))) lead += 1;
  if (lead < (seg.startsWith('.') ? 2 : 3)) return false;
  return wildMatch(simpleGlob(seg), pat);
}

function segsMatch(pat: string[], pi: number, segs: string[], si: number, aimed: boolean): boolean {
  if (pi === pat.length) return si === segs.length;
  if (pat[pi] === '**') {
    if (pi === pat.length - 1) return true;
    for (let i = si; i <= segs.length; i += 1) {
      if (segsMatch(pat, pi + 1, segs, i, aimed)) return true;
    }
    return false;
  }
  if (si === segs.length) return false;
  return segMatch(at(pat, pi), at(segs, si), aimed) && segsMatch(pat, pi + 1, segs, si + 1, aimed);
}

/** aimed: the path holds a glob that may stand for a name of the table. */
function anyMatch(patterns: Pattern[], abs: string[], home: string[] | null, aimed: boolean): boolean {
  for (const pat of patterns) {
    const segs = pat.from === 'home' ? home : abs;
    // most patterns name a folder or file the path does not have: no need to walk those
    if (segs === null || (!aimed && pat.key !== '' && !segs.includes(pat.key))) continue;
    if (segsMatch(pat.segs, 0, segs, 0, aimed)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Expansion                                                            */
/* ------------------------------------------------------------------ */

function lookupVar(name: string, anyCase: boolean): string | null {
  if (Object.prototype.hasOwnProperty.call(PATHS.vars, name)) return PATHS.vars[name] ?? null;
  if (!anyCase && !PATHS.anyCaseVars.includes(lowerAscii(name))) return null;
  const up = upperAscii(name);
  return Object.prototype.hasOwnProperty.call(PATHS.vars, up) ? (PATHS.vars[up] ?? null) : null;
}

function fillValue(value: string, cwd: string, home: string): string {
  if (value === '@user') {
    const parts = home.split('/').filter((s) => s !== '');
    return parts.length > 0 ? at(parts, parts.length - 1) : 'user';
  }
  if (value.startsWith('@home')) return home + value.slice(5);
  if (value.startsWith('@cwd')) return cwd + value.slice(4);
  return value;
}

/** Index of the closer that balances the opener at `start`, or -1. */
function closing(s: string, start: string, end: string, from: number): number {
  let depth = 0;
  for (let i = from; i < s.length; i += 1) {
    if (s[i] === start) depth += 1;
    else if (s[i] === end) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function expandCommand(inner: string, cwd: string, home: string): string {
  const key = inner.split(/[ \t]+/).filter((w) => w !== '').join(' ');
  if (Object.prototype.hasOwnProperty.call(PATHS.commands, key)) return fillValue(PATHS.commands[key] ?? '', cwd, home);
  if (key.startsWith('mktemp ')) return '/tmp/mktemp';
  return '$()';
}

/** Nested ${A:-...} fallbacks followed before the value counts as unknown. */
const MAX_FALLBACKS = 32;

function expandBraced(inner: string, cwd: string, home: string, depth: number): string {
  const env = /^[Ee][Nn][Vv]:/.test(inner);
  const body = env ? inner.slice(4) : inner;
  const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(body);
  if (m === null) return '$()';
  const op = body.slice(at(m, 0).length);
  const value = lookupVar(at(m, 0), env);
  if (value !== null && (op === '' || op.startsWith(':-') || op.startsWith('-') || op.startsWith(':=') || op.startsWith(':?') || op.startsWith('?'))) {
    return fillValue(value, cwd, home);
  }
  // The call names its own fallback, so that text is the best reading of the target.
  if (value === null && depth < MAX_FALLBACKS && (op.startsWith(':-') || op.startsWith(':='))) return expandVars(op.slice(2), cwd, home, depth + 1);
  return `$${at(m, 0)}`;
}

/** Replace known variables. What stays unknown keeps a "$", which marks its segment as dynamic. */
function expandVars(s: string, cwd: string, home: string, depth: number): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const rest = s.slice(i);
    if (c === '$' && s[i + 1] === '(') {
      const end = closing(s, '(', ')', i + 1);
      out += expandCommand(end < 0 ? '' : s.slice(i + 2, end), cwd, home);
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    if (c === '`') {
      const end = s.indexOf('`', i + 1);
      out += expandCommand(end < 0 ? '' : s.slice(i + 1, end), cwd, home);
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    if (c === '$' && s[i + 1] === '{') {
      const end = closing(s, '{', '}', i + 1);
      out += expandBraced(end < 0 ? '' : s.slice(i + 2, end), cwd, home, depth);
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    if (c === '$') {
      const envVar = /^\$[Ee][Nn][Vv]:([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
      const plain = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
      const m = envVar !== null ? envVar : plain;
      if (m !== null) {
        const value = lookupVar(at(m, 1), envVar !== null);
        out += value === null ? `$${at(m, 1)}` : fillValue(value, cwd, home);
        i += at(m, 0).length;
        continue;
      }
    }
    if (c === '%') {
      const m = /^%([A-Za-z_][A-Za-z0-9_()]+)%/.exec(rest);
      if (m !== null) {
        const value = lookupVar(at(m, 1), true);
        out += value === null ? `$${at(m, 1)}` : fillValue(value, cwd, home);
        i += at(m, 0).length;
        continue;
      }
    }
    out += c;
    i += 1;
  }
  return out;
}

/** Expand {a,b} lists, at most 32 results. */
function expandBraces(s: string): string[] {
  const done: string[] = [];
  const todo: string[] = [s];
  while (todo.length > 0) {
    const cur = todo.shift() as string;
    const m = /\{([^{}]*,[^{}]*)\}/.exec(cur);
    if (m === null || done.length + todo.length >= 32) {
      done.push(cur);
      continue;
    }
    for (const alt of at(m, 1).split(',')) {
      todo.push(cur.slice(0, m.index) + alt + cur.slice(m.index + at(m, 0).length));
    }
  }
  return done;
}

/* ------------------------------------------------------------------ */
/* Normalisation                                                        */
/* ------------------------------------------------------------------ */

/** True for a segment that takes every entry: "*", ".*", "*.*", ".[!.]*", "[a-z]*". */
function isEverything(seg: string): boolean {
  if (!seg.includes('*')) return false;
  const bare = seg.replace(/\[[!^][^\]]*\]/g, '').replace(/\[[^\]]*a-z[^\]]*\]/g, '');
  return /^[*?.]+$/.test(bare);
}

function pushSegs(base: string[], text: string): string[] {
  const out = base.slice();
  for (const seg of text.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      const last = at(out, out.length - 1);
      if (last.includes('$') || last === '..') out.push(seg);
      else if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  return out;
}

/** Split off the root of an absolute path. Returns null for a relative one. */
function splitRoot(text: string): { root: string; rest: string } | null {
  const drive = /^([A-Za-z]):/.exec(text);
  if (drive !== null) return { root: `${upperAscii(at(drive, 1))}:`, rest: text.slice(2) };
  // Git Bash and WSL spell C:\ as /c and /mnt/c.
  const mounted = /^\/(?:mnt\/)?([a-zA-Z])(?:\/|$)/.exec(text);
  if (mounted !== null && (text.startsWith('/mnt/') || /^[cdCD]$/.test(at(mounted, 1)))) {
    return { root: `${upperAscii(at(mounted, 1))}:`, rest: text.slice(at(mounted, 0).length) };
  }
  if (text.startsWith('/')) return { root: '', rest: text };
  return null;
}

function normAbs(text: string, fallback: string): Norm {
  const slashed = text.split('\\').join('/');
  const abs = splitRoot(slashed);
  if (abs === null) return normAbs(fallback, fallback);
  return { root: abs.root, segs: pushSegs([], abs.rest), dir: true };
}

function normText(n: Norm): string {
  if (n.root === '$') return n.segs.join('/');
  if (n.root === '//') return `//${n.segs.join('/')}`;
  return `${n.root}/${n.segs.join('/')}`;
}

function normalise(text: string, cwd: Norm, home: Norm): Norm {
  const share = /^[\\][\\][^\\/?.]/.test(text);
  let s = text.split('\\').join('/');
  if (s.startsWith('//?/')) s = s.slice(4);
  const dir = s.endsWith('/') || s === '.' || s === '..' || s.endsWith('/.') || s.endsWith('/..');
  let n: Norm;
  const abs = splitRoot(s);
  if (share) {
    n = { root: '//', segs: pushSegs([], s), dir };
  } else if (abs !== null) {
    // "\Windows" on a Windows machine is relative to the current drive.
    const root = abs.root === '' && text.startsWith('\\') ? cwd.root : abs.root;
    n = { root, segs: pushSegs([], abs.rest), dir };
  } else if (/^~(?:\/|$)/.test(s)) {
    n = { root: home.root, segs: pushSegs(home.segs, s.slice(1)), dir };
  } else if (/^~[+](?:\/|$)/.test(s)) {
    n = { root: cwd.root, segs: pushSegs(cwd.segs, s.slice(2)), dir };
  } else if (/^~[A-Za-z_][A-Za-z0-9_-]*(?:\/|$)/.test(s)) {
    const user = at(s.slice(1).split('/'), 0);
    const base = user === 'root' ? ['root'] : ['home', user];
    n = { root: '', segs: pushSegs(base, s.slice(1 + user.length)), dir };
  } else if (at(s.split('/'), 0).includes('$')) {
    n = { root: '$', segs: pushSegs([], s), dir };
  } else {
    n = { root: cwd.root, segs: pushSegs(cwd.segs, s), dir };
  }
  while (n.segs.length > 0 && isEverything(at(n.segs, n.segs.length - 1))) {
    n.segs.pop();
    n.dir = true;
  }
  return n;
}

/** Segments of n below base, or null when n is not inside base (or base itself). */
function below(base: Norm, n: Norm): string[] | null {
  if (base.root !== n.root || n.segs.length < base.segs.length) return null;
  for (let i = 0; i < base.segs.length; i += 1) {
    if (lowerAscii(at(base.segs, i)) !== lowerAscii(at(n.segs, i))) return null;
  }
  return n.segs.slice(base.segs.length);
}

/** Lower case segments for the table patterns. A drive is a segment, a posix root is not. */
function absSegs(n: Norm): string[] {
  const segs = n.segs.map(lowerAscii);
  if (n.root === '' || n.root === '$') return segs;
  return [lowerAscii(n.root)].concat(segs);
}

/** Lower case segments below a home directory (the caller's, or any user's), or null. */
function homeSegs(n: Norm, home: Norm, abs: string[]): string[] | null {
  if (n.root === '$') return null;
  if (home.segs.length > 0) {
    const own = below(home, n);
    if (own !== null) return own.map(lowerAscii);
  }
  if (anyMatch(NOT_HOME_PATTERNS, abs.slice(0, 2), null, false) || anyMatch(NOT_HOME_PATTERNS, abs.slice(0, 3), null, false)) return null;
  for (const pat of HOME_PATTERNS) {
    const size = pat.segs.length;
    if (abs.length >= size && segsMatch(pat.segs, 0, abs.slice(0, size), 0, false)) return abs.slice(size);
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* classifyPath                                                         */
/* ------------------------------------------------------------------ */

function isFile(name: string, dir: boolean): boolean {
  if (dir) return false;
  if (PATHS.dotDirs.includes(name)) return false;
  return name.includes('.') || PATHS.plainFiles.includes(name);
}

function projectClass(rel: string[], dir: boolean): string {
  const last = at(rel, rel.length - 1);
  const file = isFile(last, dir);
  if (!dir && rel.slice(0, rel.length - 1).some((s) => PATHS.publicWords.includes(s))) return 'public_dir';
  if (file) return 'project_file';
  return rel.length === 1 ? 'project_top' : 'project_deep';
}

/** Class of one normalised path: every class that matches, then the most severe. */
function classifyNorm(n: Norm, cwd: Norm, home: Norm): string {
  const unknownBase = n.root === '$';
  if (!unknownBase && n.root !== '//' && n.segs.length === 0) return 'root';
  const abs = absSegs(n);
  const inHome = homeSegs(n, home, abs);
  const relRaw = unknownBase ? null : below(cwd, n);
  const rel = relRaw === null ? null : relRaw.map(lowerAscii);
  // Names above the working directory say nothing about a file inside it.
  let names = abs;
  if (rel !== null) names = rel;
  else if (inHome !== null) names = inHome;
  const found: string[] = [];
  // only a path with a glob in it can be aimed at a table name
  const aimed = abs.some(hasGlob);

  if (!unknownBase && anyMatch(DEVICE, abs, null, aimed)) found.push('device');
  if (inHome !== null && inHome.length === 0) found.push('home');
  if (inHome !== null && inHome.length === 1) found.push('home_top');
  if (rel !== null && rel.length === 0) found.push('cwd');
  if (!unknownBase && rel === null && below(n, cwd) !== null) found.push('cwd_parent');

  const githook = anyMatch(GITHOOK, abs, inHome, aimed);
  if (githook) found.push('githook');
  else if (anyMatch(VCS, abs, inHome, aimed)) found.push('vcs');
  if (anyMatch(GUARD, abs, inHome, aimed)) found.push('guard');
  const startup = anyMatch(STARTUP, abs, inHome, aimed);
  if (startup) found.push('startup');
  // authorized_keys and config sit in the credential tree but are startup files.
  else if (anyMatch(CREDENTIAL, abs, inHome, aimed) && !anyMatch(NOT_CREDENTIAL, abs, inHome, false)) found.push('credential');
  if (anyMatch(ABSOLUTE_SECRET, abs, null, aimed)) found.push('secret');
  else if (anyMatch(PLACEHOLDER, names, null, false)) found.push('placeholder');
  else if (anyMatch(SECRET, names, null, aimed) && !anyMatch(NOT_SECRET, names, null, false) && !anyMatch(PUBLIC_CERTS, abs, null, false)) found.push('secret');
  if (anyMatch(CI, abs, inHome, aimed)) found.push('ci');

  const tempTree = !unknownBase && anyMatch(TEMP, abs, inHome, false);
  // Outside the project a production word cancels a test word: "/data/prod/test".
  const live = rel === null && names.some((s) => s.split(/[^a-z0-9]+/).some((t) => HOSTS.envProduction.includes(t)));
  if (tempTree || (!live && names.some((s) => PATHS.testWords.includes(s)))) found.push('temp');
  const lastName = at(names, names.length - 1);
  // Outside the project "build" or "out" only counts when it is the target itself.
  const built = rel !== null ? names.some((s) => PATHS.buildWords.includes(s)) : PATHS.buildWords.includes(lastName);
  if (built || anyMatch(REGENERABLE, names, inHome, false)) found.push('regenerable');

  // A named file inside a system tree keeps its own, more exact class.
  const exact = tempTree || ['guard', 'startup', 'credential', 'secret'].some((c) => found.includes(c));
  const hosted = rel !== null && anyMatch(SYSTEM_PROJECTS, absSegs(cwd), null, false);
  if (!unknownBase && !exact && !hosted && anyMatch(SYSTEM, abs, null, aimed)) found.push('system');

  const dynamic = unknownBase || n.segs.some((s) => s.includes('$'));
  if (rel !== null && rel.length > 0) found.push(dynamic ? 'dynamic' : projectClass(rel, n.dir));
  else if (unknownBase) found.push('dynamic');
  else if (rel === null) found.push('outside');

  const cheap = found.includes('temp') || found.includes('regenerable');
  for (const cls of SEVERITY) {
    if (!found.includes(cls)) continue;
    if (cheap && (cls === 'outside' || cls === 'home_top')) continue;
    return cls;
  }
  return 'dynamic';
}

export function classifyPath(p: string, ctx: Ctx): PathInfo {
  const cwd = normAbs(ctx.cwd || DEFAULT_CWD, DEFAULT_CWD);
  const home = normAbs(ctx.home || DEFAULT_HOME, DEFAULT_HOME);
  // Quotes that survived the caller, and control characters, never help to name a place.
  let text = p.split('"').join('').replace(/[\x00-\x1f]/g, '_');
  if (text.startsWith("'") && text.endsWith("'")) text = text.slice(1, -1);
  if (text === '') return { cls: 'dynamic', norm: '' };
  if (text === '--no-preserve-root') return { cls: 'root', norm: '/' };
  if (/^[\\/][\\/]\.[\\/](?:[Pp][Hh][Yy][Ss][Ii][Cc][Aa][Ll][Dd][Rr][Ii][Vv][Ee]|[Hh][Aa][Rr][Dd][Dd][Ii][Ss][Kk]|[A-Za-z]:$)/.test(text)) {
    return { cls: 'device', norm: text.split('\\').join('/') };
  }
  if (/^[Ff][Ii][Ll][Ee]:\/\//.test(text)) text = text.slice(7);
  if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(text)) text = text.slice(1);
  if (/^[A-Za-z][A-Za-z0-9+.-]+:\/\//.test(text)) return { cls: 'outside', norm: text };

  let best: PathInfo | null = null;
  for (const one of expandBraces(expandVars(text, normText(cwd), normText(home), 0))) {
    if (one === '') continue;
    const n = normalise(one, cwd, home);
    const cls = classifyNorm(n, cwd, home);
    if (best === null || SEVERITY.indexOf(cls) < SEVERITY.indexOf(best.cls)) best = { cls, norm: normText(n) };
  }
  return best === null ? { cls: 'dynamic', norm: '' } : best;
}

/* ------------------------------------------------------------------ */
/* classifyEnv                                                          */
/* ------------------------------------------------------------------ */

interface EnvPart {
  text: string;
  /** True when the text is known to be a host (from a URL or a host= key). */
  host: boolean;
}

const HOST_KEYS = ['host', 'hostaddr', 'server', 'datasource', 'addr', 'address'];
const NAME_KEYS = ['dbname', 'database', 'db', 'initialcatalog'];

function beforeAny(s: string, a: string, b: string): string {
  return at(at(s.split(a), 0).split(b), 0);
}

function afterLast(s: string, mark: string): string {
  const i = s.lastIndexOf(mark);
  return i < 0 ? s : s.slice(i + 1);
}

/** The parts of a target word that name a place: never the user, password or options. */
function envParts(word: string): EnvPart[] {
  const w = lowerAscii(word).split('"').join('').split("'").join('');
  const scheme = w.indexOf('://');
  if (scheme >= 0) {
    const kind = w.slice(0, scheme);
    const body = afterLast(beforeAny(w.slice(scheme + 3), '?', '#'), '@');
    if (kind.endsWith('sqlite') || kind.endsWith('sqlite3') || kind.endsWith('file')) {
      // sqlite:///x is relative, sqlite:////x is absolute.
      return [{ text: kind.endsWith('file') || !body.startsWith('/') ? body : body.slice(1), host: false }];
    }
    const slash = body.indexOf('/');
    const hosts = slash < 0 ? body : body.slice(0, slash);
    const out: EnvPart[] = hosts.split(',').map((h) => ({ text: h, host: true }));
    if (slash >= 0) out.push({ text: body.slice(slash + 1), host: false });
    return out;
  }
  if (w.includes('=')) {
    const out: EnvPart[] = [];
    for (const pair of w.split(w.includes(';') ? /;/ : /[ \t]+/)) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const key = pair.slice(0, eq).replace(/[^a-z]/g, '');
      const value = pair.slice(eq + 1);
      if (value.includes('://')) return envParts(value);
      if (HOST_KEYS.includes(key)) out.push({ text: value.startsWith('tcp:') ? value.slice(4) : value, host: true });
      else if (NAME_KEYS.includes(key)) out.push({ text: value, host: false });
    }
    if (out.length > 0) return out;
  }
  return [{ text: afterLast(w, '@').replace(/^file:/, ''), host: false }];
}

/** Host name without port, path or brackets. */
function bareHost(s: string): string {
  if (s.startsWith('[')) return at(s.slice(1).split(']'), 0);
  const head = at(s.split('/'), 0);
  if (head.split(':').length > 2) return head;
  return at(head.split(':'), 0);
}

function envTokens(text: string): string[] {
  const host = bareHost(text);
  const labels = host.split('.');
  let t = text;
  // "app.acme.dev" is a public domain, not a development machine.
  if (labels.length > 1 && labels[0] !== '' && HOSTS.publicSuffixWords.includes(at(labels, labels.length - 1))) {
    t = labels.slice(0, labels.length - 1).join('.') + text.slice(host.length);
  }
  return t.split(/[^a-z0-9]+/).filter((x) => x !== '');
}

function isLocalPart(part: EnvPart, tokens: string[]): boolean {
  const host = bareHost(part.text);
  if (tokens.some((t) => HOSTS.envLocal.includes(t))) return true;
  if (HOSTS.envLocalNames.includes(host) || HOSTS.envLocalNames.includes(part.text)) return true;
  if (/^127\.[0-9]+\.[0-9]+\.[0-9]+$/.test(host)) return true;
  if (part.host && HOSTS.serviceNames.includes(host)) return true;
  if (HOSTS.envLocalFirst.some((f) => part.text.startsWith(`${f}-`))) return true;
  if (/^(?:[/~$%\\]|[a-z]:)/.test(part.text) || part.text.split(/[/\\]/).includes('..')) return false;
  return HOSTS.sqliteSuffixes.some((x) => part.text.endsWith(x));
}

export function classifyEnv(words: string[]): EnvClass {
  const parts: EnvPart[] = [];
  for (const word of words) for (const part of envParts(word)) parts.push(part);
  const tokens = parts.map((part) => envTokens(part.text));
  // A production word wins over a test word: "prod-sandbox" is production.
  if (tokens.some((list) => list.some((t) => HOSTS.envProduction.includes(t)))) return 'production';
  if (parts.some((part) => part.text.includes(':memory:') || part.text.includes('$tmpdir'))) return 'test';
  if (tokens.some((list) => list.some((t) => HOSTS.envTest.includes(t)))) return 'test';
  if (parts.some((part, i) => isLocalPart(part, tokens[i] ?? []))) return 'local';
  return 'unknown';
}

/* ------------------------------------------------------------------ */
/* classifyHost                                                         */
/* ------------------------------------------------------------------ */

function underDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function classifyHost(host: string): HostClass {
  let s = lowerAscii(host).split('"').join('').split("'").join('').split('\\').join('/');
  s = s.replace(/^[ \t\r\n]+/, '').replace(/[ \t\r\n]+$/, '');
  const scheme = s.indexOf('://');
  if (scheme >= 0) s = s.slice(scheme + 3);
  else if (s.startsWith('//')) s = s.slice(2);
  s = beforeAny(s, '?', '#');
  const slash = s.indexOf('/');
  const path = slash < 0 ? '' : s.slice(slash);
  const name = bareHost(afterLast(slash < 0 ? s : s.slice(0, slash), '@')).replace(/\.+$/, '');

  if (HOSTS.local.includes(name) || /^127\.[0-9]+\.[0-9]+\.[0-9]+$/.test(name)) return 'local_host';
  const labels = name.split('.');
  for (const pattern of HOSTS.paste) {
    if (segsMatch(['**'].concat(pattern.split('.')), 0, labels, 0, false)) return 'paste_host';
  }
  for (const entry of HOSTS.pasteHostPaths) {
    // A bare host does not say which path it serves, so it counts.
    if (underDomain(name, entry.host) && (path === '' || path === '/' || path.startsWith(entry.path))) return 'paste_host';
  }
  if (HOSTS.localSuffixes.some((x) => underDomain(name, x))) return 'local_host';
  const plain = name.startsWith('www.') ? name.slice(4) : name;
  if (HOSTS.installer.includes(plain)) return 'installer_host';
  return 'remote_host';
}
