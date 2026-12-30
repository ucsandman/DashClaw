// Paths and patterns for `repo_boundary` (repo-boundary.ts): where a word in a
// command lands on this machine, and whether it is one of the paths a rule
// lists. Pure string work, no file system.

import { compileGlob, type Glob } from './repo-boundary.globs';

const lc = (s: string) => s.toLowerCase();

/** What the hook tells us about where the call ran (context.intel.workspace). */
export interface Workspace {
  /** Absolute repository root. */
  root?: string;
  /** Absolute working directory of the call. */
  cwd?: string;
  /** Absolute home directory. */
  home?: string;
  /** Checked-out branch. */
  branch?: string;
  /** Same value as RepoDigest.repo.root_hash: the main repository's, whichever worktree the call runs in. */
  id?: string;
  /** Set by the evaluator when the rule belongs to another checkout: the folder name of that one. */
  named?: string;
}

// ── paths ───────────────────────────────────────────────────────────────────

export const slash = (p: string) => p.replace(/\\/g, '/');

/** Without the slashes at its end. No regular expression: `/\/+$/` takes seconds on a long run of slashes. */
export function trimSlashes(p: string): string {
  let end = p.length;
  while (end > 0 && p[end - 1] === '/') end -= 1;
  return p.slice(0, end);
}

function normalizeParts(path: string): { parts: string[]; escaped: boolean } {
  const parts: string[] = [];
  let escaped = false;
  for (const part of slash(path).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length) parts.pop();
      else escaped = true;
      continue;
    }
    parts.push(part);
  }
  return { parts, escaped };
}

export const isAbsolute = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
export const HOME_PREFIX = /^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE|\$env:HOME)(?=$|[\\/])/i;
const HOME_DIR = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)(?=$|\/)/i;

export type Placed =
  | { where: 'repo'; rel: string }      // inside the checkout; rel '' is the root
  | { where: 'home'; rel: string }      // under the home directory, outside the checkout
  | { where: 'outside'; abs: string }   // somewhere else on the machine
  | { where: 'unknown' };               // cannot be placed (unexpanded variable, climbed out with ..)

/** `C:\\x`, `c:/x`, `/c/x` (Git Bash) and `/mnt/c/x` (WSL) are one place: `C:/x`. */
function driveForm(path: string, base: string): string {
  const p = slash(path);
  const m = /^([A-Za-z]):(?=\/|$)/.exec(p) ?? (/^(?:\/mnt\/[a-z]\/|[A-Za-z]:)/.test(slash(base)) || /^\/[a-z]\/Users\//.test(p) ? /^(?:\/mnt)?\/([A-Za-z])(?=\/|$)/.exec(p) : null);
  return m ? `${(m[1] ?? '').toUpperCase()}:${p.slice(m[0].length)}` : p;
}

function under(abs: string, base: string): string | null {
  const a = trimSlashes(driveForm(abs, base));
  const b = trimSlashes(driveForm(base, base));
  if (!b) return null;
  // Windows names do not differ by case; elsewhere they do.
  const [x, y] = /^[A-Z]:/.test(b) ? [lc(a), lc(b)] : [a, b];
  if (x === y) return '';
  return x.startsWith(`${y}/`) ? a.slice(b.length + 1) : null;
}

function placeAbsolute(abs: string, ws: Workspace, repoName: string | undefined): Placed {
  const clean = `${/^[A-Za-z]:/.test(abs) ? abs.slice(0, 2) : ''}/${normalizeParts(abs.replace(/^[A-Za-z]:/, '')).parts.join('/')}`;
  // No workspace from the caller, or a rule of another checkout: place by the checkout's folder name.
  const byName = ws.named ?? (ws.root ? undefined : repoName);
  if (byName) {
    const at = `${clean}/`.indexOf(`/${byName}/`);
    if (at >= 0) return { where: 'repo', rel: clean.slice(at + byName.length + 2) };
  } else if (ws.root) {
    const rel = under(clean, ws.root);
    if (rel != null) return { where: 'repo', rel };
  }
  if (ws.home) {
    const rel = under(clean, ws.home);
    if (rel != null) return { where: 'home', rel };
  }
  const home = HOME_DIR.exec(driveForm(clean, ''));
  if (home) return { where: 'home', rel: driveForm(clean, '').slice(home[0].length).replace(/^\/+/, '') };
  return { where: 'outside', abs: clean };
}

/** Place a path as written in a command or a file tool call. */
export function placePath(word: string, segCwd: string | null, ws: Workspace, repoName?: string): Placed {
  let p = word.trim();
  if (!p) return { where: 'unknown' };
  const home = HOME_PREFIX.exec(p);
  if (home) {
    const rest = normalizeParts(p.slice(home[0].length));
    if (rest.escaped) return { where: 'unknown' };
    if (ws.home) return placeAbsolute(`${slash(ws.home)}/${rest.parts.join('/')}`, ws, repoName);
    return { where: 'home', rel: rest.parts.join('/') };
  }
  p = p.replace(/^(?:\$PWD|\$\{PWD\}|\$\(pwd\))(?=$|[\\/])/, '.');
  if (/[$%`]/.test(p)) return { where: 'unknown' };
  if (isAbsolute(p)) return placeAbsolute(p, ws, repoName);

  // Relative: the hook's cwd, then any `cd` earlier in the same command.
  let base: Placed = { where: 'repo', rel: '' };
  if (ws.cwd && ws.root) base = placeAbsolute(ws.cwd, ws, repoName);
  // Placing the `cd` already starts from the hook's cwd.
  if (segCwd) base = placePath(segCwd, null, ws, repoName);
  if (base.where === 'unknown') return base;
  if (base.where === 'outside') {
    const n = normalizeParts(`${base.abs}/${p}`);
    return n.escaped ? { where: 'unknown' } : placeAbsolute(`/${n.parts.join('/')}`, ws, repoName);
  }
  const joined = normalizeParts(`${base.rel}/${p}`);
  if (joined.escaped) {
    // Climbed out of the checkout (or the home directory): with a known root we
    // can still say where it landed.
    const anchor = base.where === 'repo' ? ws.root : ws.home;
    if (!anchor) return { where: 'unknown' };
    const n = normalizeParts(`${slash(anchor)}/${base.rel}/${p}`);
    return n.escaped ? { where: 'unknown' } : placeAbsolute(`/${n.parts.join('/')}`, ws, repoName);
  }
  // From the home directory a path can lead into the checkout.
  if (base.where === 'home' && ws.home) return placeAbsolute(`${slash(ws.home)}/${joined.parts.join('/')}`, ws, repoName);
  return { where: base.where, rel: joined.parts.join('/') };
}

export const GLOB_CHARS = /[*?[]/;

export interface PathPattern { raw: string; home: boolean; machine: boolean; body: string; glob: Glob; literal: boolean }

const PATTERN_CACHE = new Map<string, PathPattern>();
export function pathPattern(raw: string): PathPattern {
  const hit = PATTERN_CACHE.get(raw);
  if (hit) return hit;
  const home = raw.startsWith('~/');
  // `/etc/**`: a place on the machine, in no checkout and no home directory.
  const machine = raw.startsWith('/');
  const body = slash(home ? raw.slice(2) : raw).replace(/^\.?\//, '').replace(/\/$/, '');
  const glob = compileGlob(body);
  const made = { raw, home, machine, body: lc(body), glob, literal: glob.literal };
  if (PATTERN_CACHE.size >= 512) PATTERN_CACHE.clear();
  PATTERN_CACHE.set(raw, made);
  return made;
}

export type Relation = 'is' | 'inside' | 'contains';

/** How a placed path relates to a pattern: it IS the thing, sits INSIDE it, or CONTAINS it. */
export function relate(placed: Placed, pattern: PathPattern): Relation | null {
  if (placed.where === 'unknown') return null;
  if ((placed.where === 'home') !== pattern.home || (placed.where === 'outside') !== pattern.machine) return null;
  const rel = placed.where === 'outside' ? placed.abs.replace(/^\/+/, '') : placed.rel;
  if (rel === '') return 'contains';
  const at = pattern.glob.match(rel);
  if (at) return at;
  if (pattern.literal && rel.length < pattern.body.length && pattern.body.startsWith(`${lc(rel)}/`)) return 'contains';
  return null;
}

export function firstRelated(placed: Placed, patterns: string[], want: Relation[]): { pattern: string; relation: Relation } | null {
  for (const raw of patterns) {
    const relation = relate(placed, pathPattern(raw));
    if (relation && want.includes(relation)) return { pattern: raw, relation };
  }
  return null;
}

// Shell glob operand (`*`, `data/*.db`) against the patterns of a rule: which
// one would it sweep up? `**/.env` counts as a file of that name beside it.
export function globSweeps(operandRel: string, patterns: string[]): string | null {
  const parts = operandRel.split('/');
  const depth = parts.length;
  const last = parts[depth - 1]!;
  const glob = compileGlob(operandRel);
  const nameGlob = compileGlob(last);
  for (const raw of patterns) {
    const p = pathPattern(raw);
    if (p.home || p.machine) continue;
    const anywhere = p.body.startsWith('**/') ? p.body.slice(3) : null;
    if (anywhere != null) {
      // `cache/*` takes what is there; only a pattern that says something of the name can mean one of these.
      if (!/[^*?[\].]/.test(last) || GLOB_CHARS.test(anywhere) || anywhere.includes('/') || (anywhere.startsWith('.') && !last.startsWith('.'))) continue;
      if (nameGlob.match(anywhere) === 'is') return raw;
      continue;
    }
    if (!p.literal) continue;
    const head = p.body.split('/').slice(0, depth);
    if (head.length < depth) continue;
    // A bare `*` never matches a dot name in a POSIX shell.
    if (head[depth - 1]!.startsWith('.') && !last.startsWith('.')) continue;
    if (glob.match(head.join('/')) === 'is') return raw;
  }
  return null;
}

const MAX_WORDS = 256;

/** The first `{a,b}` with no list inside it. */
function braceList(word: string): [number, number] | null {
  let open = -1;
  let comma = false;
  for (let i = 0; i < word.length; i += 1) {
    const ch = word[i];
    if (ch === '{') { open = i; comma = false; }
    else if (ch === ',') comma = true;
    else if (ch === '}') { if (open >= 0 && comma) return [open, i]; open = -1; }
  }
  return null;
}

/** Shell brace lists written out: `{dist,data}/x` gives `dist/x` and `data/x`. Null when there are too many to look at. */
export function expandBraces(word: string): string[] | null {
  let out = [word];
  for (let round = 0; round < 8; round += 1) {
    const next: string[] = [];
    let grew = false;
    for (const w of out) {
      const at = braceList(w);
      if (!at) { next.push(w); continue; }
      grew = true;
      const parts = w.slice(at[0] + 1, at[1]).split(',');
      if (next.length + parts.length > MAX_WORDS) return null;
      for (const part of parts) next.push(w.slice(0, at[0]) + part + w.slice(at[1] + 1));
    }
    out = next;
    if (!grew) return out;
  }
  return null;
}
