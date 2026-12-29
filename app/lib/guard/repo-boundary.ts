// `repo_boundary`: a boundary one repository draws, with the names that belong
// to it. The static packs match shapes ("anything that looks like a deploy");
// this type matches NAMES the repository's own files gave us: its production
// hosts, namespaces, apps and buckets, its ship commands, the files git cannot
// bring back, its real secret files.
//
// Every decision runs on the shared command analyzer (command-analysis.ts), so
// the understanding that WROTE a rule (app/lib/repo-pack/) is the understanding
// that ENFORCES it. Pure and synchronous: no I/O, no queries.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import { analyzeCommand, gradeSql } from './command-analysis';
import type { CommandAnalysis, CommandSegment } from './command-analysis.types';

export const BOUNDARIES = ['production', 'deploy', 'irreplaceable', 'secret_egress', 'machine_trust', 'spend'] as const;
export type Boundary = (typeof BOUNDARIES)[number];

/** Where a named thing can appear in a command. */
export const TARGET_KINDS = [
  'host',       // hostname: in a URL, DSN, ssh target or host option
  'db',         // database name
  'var',        // NAME of an environment variable that holds a production address or credential
  'namespace',  // kubernetes namespace
  'context',    // kube context or cluster name
  'app',        // PaaS app, service, function or site name
  'project',    // cloud project, account, subscription or profile
  'stage',      // environment or stage NAME (`--stage live`, `RAILS_ENV=production`, `-e prod`)
  'bucket',     // object storage bucket
  'path',       // repository path that holds production config (`envs/production`, `.env.production`)
  'remote',     // git remote a push to which deploys
  'dataset',    // warehouse dataset or schema
] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];
export type TargetSet = Partial<Record<TargetKind, string[]>>;

/** `make logs`; `npx tsx scripts/backfill.ts` until `--apply`. */
export interface ReadOnlyRun {
  run: string;
  /** Flags (`--apply`), variable names (`APPLY`) or words (`apply`) that make it act. Empty: it never writes. */
  unless?: string[];
  /** The script hands its arguments to this tool (`terraform`, `psql`), after the first `skip` of them: judge those. */
  as?: string;
  skip?: number;
}

export interface RepoBoundaryRules {
  action?: string;
  boundary?: string;
  /** production: names that ARE production here. */
  targets?: TargetSet;
  /** production, deploy: names proven local, test, dev or staging. */
  safe?: TargetSet;
  /** production: command signatures whose changes reach production when nothing else is named (`fly`, `prisma`, `vercel --prod`). */
  unscoped?: string[];
  /** production: scripts and tasks that act on whichever environment is selected (`npm run migrate`). */
  scoped?: string[];
  /** production, deploy: this repository's scripts and tasks that change nothing, or nothing until a flag is given. */
  reads?: ReadOnlyRun[];
  /** production: the database behind the usual variables could be production; hold deletes that name no safe target. */
  unproven_db?: boolean;
  /** production: local files whose edit can repoint local runs at production (`.env`). */
  local_config?: string[];
  /** deploy: this repository's ship commands (`npm run deploy`, `make ship`, `./scripts/release.sh`). */
  commands?: string[];
  /** deploy: branches a push to which ships. */
  branches?: string[];
  /** deploy: tag patterns a push of which ships (`v*`). */
  tags?: string[];
  /** deploy: a merged pull request lands on a branch that ships. */
  merges?: boolean;
  /** irreplaceable, secret_egress, machine_trust: path patterns. `~/` is the home directory. */
  paths?: string[];
  /** irreplaceable: build output and caches, free to delete. */
  free?: string[];
  /** secret_egress: names of variables that hold secrets. */
  vars?: string[];
  /** Checkout this rule was written for (RepoDigest.repo.root_hash). */
  _repo?: string;
  /** Basename of that checkout, used to place absolute paths when the caller sends no workspace. */
  _repo_name?: string;
}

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
  /** Same value as RepoDigest.repo.root_hash. */
  id?: string;
}

export interface BoundaryInput {
  /** Shell command text; '' when the call is not a shell call. */
  command: string;
  /** File written by a file tool, else null. */
  file: { path: string; content: string } | null;
  /** Body of the local script the command runs, when the hook attached it. */
  script: { path: string; content: string } | null;
  /** An MCP tool call: the tool's full name and its arguments as scrubbed JSON text. */
  mcp: { tool: string; input: string } | null;
  workspace: Workspace;
}

export interface BoundaryHit {
  boundary: Boundary;
  /** One plain sentence, no trailing period. */
  reason: string;
}

// ── small helpers ───────────────────────────────────────────────────────────

const lc = (s: string) => s.toLowerCase();
const isStr = (v: unknown): v is string => typeof v === 'string';
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isStr) : []);

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function trimTo(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Read the shell command, file write and workspace out of a guard context. */
export function boundaryInputOf(context: {
  act?: unknown; declared_goal?: unknown; target?: unknown; intel?: unknown; tool?: unknown;
}): BoundaryInput {
  const act = asRecord(context.act);
  let command = '';
  let file: BoundaryInput['file'] = null;
  let script: BoundaryInput['script'] = null;
  if (act && act.kind === 'shell' && isStr(act.command)) {
    command = act.command;
    const s = asRecord(act.script);
    if (s && isStr(s.path) && isStr(s.content_excerpt)) script = { path: s.path, content: s.content_excerpt };
  } else if (act && act.kind === 'file') {
    const f = asRecord(act.file);
    if (f && isStr(f.path)) file = { path: f.path, content: isStr(f.content_excerpt) ? f.content_excerpt : '' };
  } else if (isStr(context.declared_goal)) {
    // Older hooks send no act; the command rides in declared_goal as "Bash: …".
    const m = /^(?:Bash|PowerShell|Shell): ([\s\S]*)$/.exec(context.declared_goal);
    if (m) command = m[1] ?? '';
  }
  const intel = asRecord(context.intel);
  const toolName = asRecord(context.tool)?.name;
  const mcpIntel = asRecord(intel?.mcp);
  const mcp = isStr(toolName) && toolName.startsWith('mcp__')
    ? { tool: toolName, input: isStr(mcpIntel?.input) ? mcpIntel.input : '' }
    : null;
  const ws = asRecord(intel?.workspace) ?? {};
  const pick = (k: string) => (isStr(ws[k]) && (ws[k] as string).length <= 1024 ? (ws[k] as string) : undefined);
  return {
    command,
    file,
    script,
    mcp,
    workspace: { root: pick('root'), cwd: pick('cwd'), home: pick('home'), branch: pick('branch'), id: pick('id') },
  };
}

// One command is evaluated by several rows in a row; analyze it once.
const ANALYSIS_CACHE = new Map<string, CommandAnalysis>();
function analyze(command: string): CommandAnalysis {
  const hit = ANALYSIS_CACHE.get(command);
  if (hit) return hit;
  const fresh = analyzeCommand(command);
  if (ANALYSIS_CACHE.size >= 32) ANALYSIS_CACHE.clear();
  ANALYSIS_CACHE.set(command, fresh);
  return fresh;
}

// ── paths ───────────────────────────────────────────────────────────────────

const slash = (p: string) => p.replace(/\\/g, '/');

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

const isAbsolute = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
const HOME_PREFIX = /^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE|\$env:HOME)(?=$|[\\/])/i;
const HOME_DIR = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)(?=$|\/)/;

export type Placed =
  | { where: 'repo'; rel: string }      // inside the checkout; rel '' is the root
  | { where: 'home'; rel: string }      // under the home directory, outside the checkout
  | { where: 'outside'; abs: string }   // somewhere else on the machine
  | { where: 'unknown' };               // cannot be placed (unexpanded variable, climbed out with ..)

function under(abs: string, base: string): string | null {
  const a = slash(abs).replace(/\/+$/, '');
  const b = slash(base).replace(/\/+$/, '');
  if (!b) return null;
  if (a === b) return '';
  return a.startsWith(`${b}/`) ? a.slice(b.length + 1) : null;
}

function placeAbsolute(abs: string, ws: Workspace, repoName: string | undefined): Placed {
  const clean = `${/^[A-Za-z]:/.test(abs) ? abs.slice(0, 2) : ''}/${normalizeParts(abs.replace(/^[A-Za-z]:/, '')).parts.join('/')}`;
  if (ws.root) {
    const rel = under(clean, ws.root);
    if (rel != null) return { where: 'repo', rel };
  } else if (repoName) {
    // No workspace from the caller: place by the checkout's folder name.
    const at = `${clean}/`.indexOf(`/${repoName}/`);
    if (at >= 0) return { where: 'repo', rel: clean.slice(at + repoName.length + 2).replace(/\/+$/, '') };
  }
  if (ws.home) {
    const rel = under(clean, ws.home);
    if (rel != null) return { where: 'home', rel };
  }
  const home = HOME_DIR.exec(clean);
  if (home) return { where: 'home', rel: clean.slice(home[0].length).replace(/^\/+/, '') };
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
  if (segCwd) {
    const cd = placePath(segCwd, null, ws, repoName);
    if (isAbsolute(segCwd) || HOME_PREFIX.test(segCwd) || cd.where !== 'repo') base = cd;
    else if (base.where === 'repo') {
      const joined = normalizeParts(`${base.rel}/${cd.rel}`);
      base = joined.escaped ? { where: 'unknown' } : { where: 'repo', rel: joined.parts.join('/') };
    }
  }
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
  return { where: base.where, rel: joined.parts.join('/') };
}

const GLOB_CHARS = /[*?[]/;

/** Anchored regex for a path pattern: `**` any depth, `*` within one name, `?` one character. Linear. */
function patternRegex(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') { i += 1; out += '(?:[^/]+/)*'; } else out += '.*';
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}

interface PathPattern { raw: string; home: boolean; body: string; regex: RegExp; literal: boolean }

const PATTERN_CACHE = new Map<string, PathPattern>();
function pathPattern(raw: string): PathPattern {
  const hit = PATTERN_CACHE.get(raw);
  if (hit) return hit;
  const home = raw.startsWith('~/');
  const body = slash(home ? raw.slice(2) : raw).replace(/^\.\//, '').replace(/\/+$/, '');
  const made = { raw, home, body, regex: patternRegex(body), literal: !GLOB_CHARS.test(body) };
  if (PATTERN_CACHE.size >= 512) PATTERN_CACHE.clear();
  PATTERN_CACHE.set(raw, made);
  return made;
}

type Relation = 'is' | 'inside' | 'contains';

/** How a placed path relates to a pattern: it IS the thing, sits INSIDE it, or CONTAINS it. */
function relate(placed: Placed, pattern: PathPattern): Relation | null {
  if (placed.where !== 'repo' && placed.where !== 'home') return null;
  if ((placed.where === 'home') !== pattern.home) return null;
  const rel = placed.rel;
  if (rel === '') return 'contains';
  if (pattern.regex.test(rel)) return 'is';
  const parts = rel.split('/');
  for (let i = parts.length - 1; i >= 1; i -= 1) {
    if (pattern.regex.test(parts.slice(0, i).join('/'))) return 'inside';
  }
  if (pattern.literal && lc(pattern.body).startsWith(`${lc(rel)}/`)) return 'contains';
  return null;
}

function firstRelated(placed: Placed, patterns: string[], want: Relation[]): { pattern: string; relation: Relation } | null {
  for (const raw of patterns) {
    const relation = relate(placed, pathPattern(raw));
    if (relation && want.includes(relation)) return { pattern: raw, relation };
  }
  return null;
}

/** Shell glob operand (`*`, `data/*.db`) against literal patterns: which one would it sweep up? */
function globSweeps(operandRel: string, patterns: string[]): string | null {
  const parts = operandRel.split('/');
  const depth = parts.length;
  const regex = patternRegex(operandRel);
  for (const raw of patterns) {
    const p = pathPattern(raw);
    if (p.home || !p.literal) continue;
    const head = p.body.split('/').slice(0, depth);
    if (head.length < depth) continue;
    const name = head[depth - 1]!;
    // A bare `*` never matches a dot name in a POSIX shell.
    if (name.startsWith('.') && !parts[depth - 1]!.startsWith('.')) continue;
    if (regex.test(head.join('/'))) return raw;
  }
  return null;
}

// ── what a segment names ────────────────────────────────────────────────────

const WORD_SPLIT = /[/\\:@=,;]+/;

interface Named { slots: Set<string>; raw: string[] }

// Who a command runs as is not where it lands.
const USER_FLAGS = new Set(['-U', '--username', '-u', '--user']);

const NAMED_CACHE = new WeakMap<CommandSegment, Named>();

/**
 * The single-token arguments of a segment, broken into the pieces a name can
 * hide in: `-var-file=envs/production.tfvars` gives `envs`, `production.tfvars`,
 * `production`, `tfvars`. Arguments with whitespace (messages, titles, SQL) are
 * prose, not names, and are left out.
 */
function namedBy(seg: CommandSegment): Named {
  const hit = NAMED_CACHE.get(seg);
  if (hit) return hit;
  const raw: string[] = [];
  for (const [flag, values] of Object.entries(seg.options)) if (!USER_FLAGS.has(flag)) raw.push(...values);
  raw.push(...Object.values(seg.env), ...seg.positionals);
  if (seg.cwd) raw.push(seg.cwd);
  const slots = new Set<string>();
  const kept: string[] = [];
  for (const word of raw) {
    if (!word || /\s/.test(word)) continue;
    kept.push(word);
    addSlots(slots, word);
  }
  const made = { slots, raw: kept };
  NAMED_CACHE.set(seg, made);
  return made;
}

function addSlots(slots: Set<string>, word: string): void {
  const w = lc(word);
  slots.add(w);
  for (const piece of w.split(WORD_SPLIT)) {
    if (!piece) continue;
    slots.add(piece);
    if (piece.includes('.')) for (const part of piece.split('.')) if (part) slots.add(part);
  }
}

/** A name specific enough to trust wherever it appears in a segment. */
function distinctive(value: string): boolean {
  return value.length >= 5 && /[-_.\d]/.test(value);
}

function pathNamed(words: string[], value: string): boolean {
  const v = lc(slash(value)).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!v) return false;
  for (const word of words) {
    const w = lc(slash(word)).replace(/^\.\//, '').replace(/\/+$/, '');
    if (w === v || w.startsWith(`${v}/`) || w.endsWith(`/${v}`) || w.includes(`/${v}/`)) return true;
    // `-var-file=envs/production.tfvars`, `file=@.env.production`
    const tail = w.split(/[=@:]/).pop() ?? '';
    if (tail !== w && (tail === v || tail.startsWith(`${v}/`) || tail.endsWith(`/${v}`))) return true;
  }
  return false;
}

interface Ambient { slots: Set<string>; raw: string[]; vars: string[] }

/** A plain word (`routing`, `api`) counts only as a whole argument, never as a piece of a host or a path. */
function wholeWord(words: string[], v: string): boolean {
  return words.some((word) => {
    const w = lc(word);
    if (w === v) return true;
    const tail = w.slice(w.lastIndexOf('=') + 1);
    return tail === v || (/^[a-z]+\/[^/]+$/.test(w) && w.endsWith(`/${v}`)) || w.split(',').includes(v);
  });
}

function namespaceNamed(seg: CommandSegment, v: string): boolean {
  const given = [...(seg.options['-n'] ?? []), ...(seg.options['--namespace'] ?? [])];
  for (const [key, value] of Object.entries(seg.env)) if (/(?:^|_)(?:NAMESPACE|NS)$/i.test(key)) given.push(value);
  return given.some((g) => lc(g) === v) || seg.positionals.some((p) => /^(?:ns|namespaces?)\//i.test(p) && lc(p).endsWith(`/${v}`))
    || (seg.positionals.some((p) => /^(?:ns|namespaces?)$/i.test(p)) && wholeWord(seg.positionals, v));
}

const LOOPBACK_PORT = /^(?:localhost|127\.0\.0\.1):(\d{2,5})$/;

/** A tunnel or proxy to production listens on this machine: `127.0.0.1:6544`. */
function namesTunnel(seg: CommandSegment, value: string): boolean {
  const port = LOOPBACK_PORT.exec(value)?.[1];
  if (!port || !seg.atoms.includes(port)) return false;
  if (seg.hosts.length > 0 && !allHostsLocal(seg)) return false;
  const given = ['-p', '-P', '--port'].flatMap((f) => seg.options[f] ?? []);
  return given.includes(port) || new RegExp(`(?::|port=)${port}(?!\\d)`, 'i').test(seg.raw)
    || Object.entries(seg.env).some(([k, v]) => /PORT$/i.test(k) && v === port);
}

function namesTarget(seg: CommandSegment, kind: TargetKind, value: string, ambient: Ambient): boolean {
  if (!value) return false;
  const v = lc(value);
  const named = namedBy(seg);
  const inSlots = () => named.slots.has(v) || ambient.slots.has(v);
  const inAtoms = () => seg.atoms.includes(v);
  switch (kind) {
    case 'host':
      if (LOOPBACK_PORT.test(v)) return namesTunnel(seg, v);
      return seg.hosts.some((h) => h === v || h.endsWith(`.${v}`)) || inAtoms() || inSlots();
    case 'bucket':
      return inAtoms() || seg.hosts.some((h) => h.startsWith(`${v}.`)) || inSlots();
    case 'db':
      return distinctive(v) ? inAtoms() || inSlots() : inSlots();
    case 'dataset':
      return inSlots() || (distinctive(v) && (inAtoms() || seg.atoms.some((a) => a.startsWith(`${v}.`))));
    case 'var': {
      const up = value.toUpperCase();
      return seg.vars.some((n) => n.toUpperCase() === up) || ambient.vars.includes(up);
    }
    case 'path': {
      if (pathNamed(named.raw, value) || pathNamed(ambient.raw, value)) return true;
      // Inside a substitution (`env $(grep -v '^#' .env.eu | xargs) …`): a dot file's own name.
      const base = v.split('/').pop() ?? '';
      return base.startsWith('.') && base.length >= 5 && inAtoms();
    }
    case 'remote':
      return seg.program === 'git' && seg.subcommand[0] === 'push' && lc(seg.positionals[0] ?? '') === v;
    case 'stage':
      return inSlots() || (distinctive(v) && inAtoms());
    case 'namespace':
      return distinctive(v) ? inSlots() || inAtoms() : namespaceNamed(seg, v) || ambient.slots.has(v);
    default:
      // context, app, project
      return distinctive(v) ? inSlots() || inAtoms() : wholeWord(named.raw, v) || ambient.slots.has(v);
  }
}

function firstTarget(seg: CommandSegment, set: TargetSet | undefined, ambient: Ambient): { kind: TargetKind; value: string } | null {
  if (!set) return null;
  // git is judged by where it pushes (remote, branches), never by words in a ref name.
  const kinds = seg.program === 'git' ? (['remote'] as const) : TARGET_KINDS;
  for (const kind of kinds) {
    for (const value of strList(set[kind])) {
      if (namesTarget(seg, kind, value, ambient)) return { kind, value };
    }
  }
  return null;
}

// Names that are never production, whatever the repository.
const LOCAL_NAME = /^(?:kind-.*|k3d-.*|minikube|docker-desktop|docker-for-desktop|rancher-desktop|orbstack|colima|localstack|localhost|local|test|testing|dev|develop|development|ci|sandbox|preview|staging|stage|stg|qa|uat)$/;
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|::1|\[::1\]|host\.docker\.internal|.*\.localhost|.*\.local|.*\.test)$/;

function allHostsLocal(seg: CommandSegment): boolean {
  return seg.hosts.length > 0 && seg.hosts.every((h) => LOCAL_HOST.test(h));
}

function namesSafe(seg: CommandSegment, rules: RepoBoundaryRules, ambient: Ambient): string | null {
  const hit = firstTarget(seg, rules.safe, ambient);
  if (hit) return hit.value;
  if (allHostsLocal(seg)) return seg.hosts[0]!;
  if ('--local' in seg.options) return '--local';
  for (const slot of namedBy(seg).slots) if (LOCAL_NAME.test(slot)) return slot;
  for (const slot of ambient.slots) if (LOCAL_NAME.test(slot)) return slot;
  return null;
}

const KIND_LABEL: Record<TargetKind, string> = {
  host: 'host', db: 'database', var: 'variable', namespace: 'namespace', context: 'cluster', app: 'app',
  project: 'project', stage: 'environment', bucket: 'bucket', path: 'config', remote: 'git remote', dataset: 'dataset',
};

// ── command signatures ──────────────────────────────────────────────────────

const PKG_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
// Words after a package manager that are its own verbs, not a script name.
const PKG_VERBS = new Set([
  'install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'outdated', 'audit', 'ls',
  'list', 'why', 'pack', 'publish', 'unpublish', 'link', 'unlink', 'init', 'create', 'exec', 'dlx', 'x', 'config',
  'cache', 'login', 'logout', 'whoami', 'version', 'view', 'info', 'prune', 'dedupe', 'rebuild', 'store', 'import',
  'set', 'get', 'pm', 'workspace', 'workspaces', 'run', 'run-script', 'help', 'bin', 'root', 'prefix', 'doctor',
  'fund', 'search', 'token', 'owner', 'access', 'dist-tag', 'deprecate', 'patch', 'fetch', 'approve-builds',
]);
const FAMILY: Record<string, string> = {
  flyctl: 'fly', tofu: 'terraform', gmake: 'make', sls: 'serverless', 'docker-compose': 'docker',
  python3: 'python', py: 'python', pip3: 'pip', nodejs: 'node', podman: 'docker', 'go-task': 'task',
  pwsh: 'powershell', bundler: 'bundle', mongo: 'mongosh',
};
const family = (program: string) => FAMILY[program] ?? program;
const SCRIPT_FILE = /\.(?:sh|bash|zsh|ps1|py|js|mjs|cjs|ts|mts|rb|php|pl)$/i;

function normScriptPath(p: string): string {
  return lc(slash(p)).replace(/^\.\//, '');
}

/** Canonical keys a segment can be recognized by, so `yarn ship`, `npm run ship` and `pnpm ship` are one command. */
function runKeys(seg: CommandSegment): string[] {
  const keys: string[] = [];
  const program = family(seg.program);
  if (PKG_RUNNERS.has(program)) {
    const sub = seg.subcommand;
    let name: string | undefined;
    if (sub[0] === 'run' || sub[0] === 'run-script') name = sub[1] ?? seg.positionals[0];
    else if (sub[0] && !PKG_VERBS.has(sub[0])) name = sub[0];
    else if (!sub[0] && seg.positionals[0] && !PKG_VERBS.has(seg.positionals[0])) name = seg.positionals[0];
    if (name) keys.push(`script:${lc(name)}`);
  }
  if (program === 'make' || program === 'just' || program === 'task' || program === 'rake' || program === 'invoke'
    || program === 'fab' || program === 'mix' || program === 'composer' || program === 'nx' || program === 'turbo') {
    for (const word of [...seg.subcommand, ...seg.positionals]) {
      if (!word.includes('=') && !word.startsWith('-')) keys.push(`${program}:${lc(word)}`);
    }
  }
  // Framework commands are known by their subcommand: `manage.py migrate` is not `manage.py flush`.
  if (program !== 'manage.py' && program !== 'artisan' && program !== 'rails' && (seg.effect === 'run' || SCRIPT_FILE.test(seg.program))) {
    const file = [...seg.positionals, ...seg.words].find((w) => SCRIPT_FILE.test(w) || w.startsWith('./') || w.startsWith('bin/') || w.startsWith('scripts/'));
    if (file) keys.push(`file:${normScriptPath(file)}`);
  }
  return keys;
}

interface Signature { raw: string; seg: CommandSegment; keys: string[] }

const SIGNATURE_CACHE = new Map<string, Signature | null>();
function signature(raw: string): Signature | null {
  if (SIGNATURE_CACHE.has(raw)) return SIGNATURE_CACHE.get(raw) ?? null;
  const seg = analyzeCommand(raw).segments.find((s) => s.parent == null && s.program) ?? null;
  const made = seg ? { raw, seg, keys: runKeys(seg) } : null;
  if (SIGNATURE_CACHE.size >= 512) SIGNATURE_CACHE.clear();
  SIGNATURE_CACHE.set(raw, made);
  return made;
}

/** Does this segment run the command a signature names? */
function matchesSignature(seg: CommandSegment, sig: Signature): boolean {
  if (sig.keys.length > 0) {
    const mine = runKeys(seg);
    return sig.keys.every((k) => mine.includes(k));
  }
  if (family(seg.program) !== family(sig.seg.program)) return false;
  const want = sig.seg.subcommand;
  if (want.length > seg.subcommand.length) return false;
  for (let i = 0; i < want.length; i += 1) if (seg.subcommand[i] !== want[i]) return false;
  const have = seg.positionals.map(lc);
  if (!sig.seg.positionals.every((p) => have.includes(lc(p)))) return false;
  for (const [flag, values] of Object.entries(sig.seg.options)) {
    const mine = seg.options[flag];
    if (!mine) return false;
    if (!values.every((v) => mine.includes(v))) return false;
  }
  return true;
}

function firstSignature(seg: CommandSegment, list: string[] | undefined): string | null {
  for (const raw of strList(list)) {
    const sig = signature(raw);
    if (sig && matchesSignature(seg, sig)) return raw;
  }
  return null;
}

/** Is this one of the repository's own commands that, as invoked, changes nothing? */
function readOnlyRun(seg: CommandSegment, reads: ReadOnlyRun[]): boolean {
  if (seg.redirects.length > 0 && seg.scope === 'remote') return false;
  const acts = (rule: ReadOnlyRun) => strList(rule.unless).some((u) => {
    if (u.startsWith('-')) return Object.hasOwn(seg.options, u) || seg.positionals.includes(u);
    if (/^[A-Z][A-Z0-9_]*$/.test(u)) return Object.hasOwn(seg.env, u) && !/^(?:0|false|no|)$/i.test(seg.env[u]!);
    return seg.positionals.includes(u) || seg.subcommand.includes(u);
  });
  const mine = runKeys(seg);
  if (mine.length > 0) {
    if (mine.some((key) => reads.some((r) => r.as && (signature(r.run)?.keys ?? []).includes(key) && passedRead(seg, r)))) return true;
    if (argumentsRead(seg)) return true;
    // `make logs deploy` runs both: every target must be a read.
    return mine.every((key) => reads.some((r) => !r.as && (signature(r.run)?.keys ?? []).includes(key) && !acts(r))) || (seg.effect === 'run' && mine.every(readName));
  }
  return reads.some((r) => { const sig = signature(r.run); return sig != null && matchesSignature(seg, sig) && !acts(r); });
}

const plainArg = (w: string) => (/^[\w./:=@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/** Words given to a script, after the script itself. */
function scriptArgs(seg: CommandSegment): string[] {
  const at = seg.words.findIndex((w) => SCRIPT_FILE.test(w) || w.startsWith('./') || w.startsWith('bin/') || w.startsWith('scripts/'));
  return at < 0 ? [] : seg.words.slice(at + 1);
}

/** `./scripts/tf.sh live plan` is `terraform plan`: judge the tool behind the script. */
function passedRead(seg: CommandSegment, rule: ReadOnlyRun): boolean {
  const args = scriptArgs(seg).slice(Math.max(0, rule.skip ?? 0));
  if (args.length === 0) return false;
  const behind = analyzeCommand(`${rule.as} ${args.map(plainArg).join(' ')}`).segments;
  // Local work of the tool itself (`terraform init`, `terraform fmt`) reaches nothing.
  return behind.length > 0 && behind.every((s) => s.inert || s.effect === 'read' || (s.scope === 'local' && s.effect === 'change'));
}

const READ_ARG = new Set(['plan', 'status', 'validate', 'show', 'list', 'ls', 'diff', 'get', 'describe', 'logs', 'log', 'version', 'current', 'history', 'output', 'info', 'help', 'check', 'tail', 'ps', 'verify']);
const SQL_ARG = /^\s*(?:select|with|show|explain|describe|insert|update|delete|drop|truncate|alter|create|grant|revoke|merge|call|vacuum|begin|set)\b/i;

/** What the arguments of a script say on their own: a select, or a read verb first or right after the environment. */
function argumentsRead(seg: CommandSegment): boolean {
  if (seg.effect !== 'run' || seg.scope !== 'unknown') return false;
  const words = scriptArgs(seg);
  const sql = words.filter((w) => /\s/.test(w) && SQL_ARG.test(w));
  if (sql.length > 0) return sql.every((w) => gradeSql(w) === 'read');
  const plain = words.filter((w) => !w.startsWith('-')).slice(0, 2).map(lc);
  return plain.length > 0 && (READ_ARG.has(plain[0]!) || (plain.length > 1 && READ_ARG.has(plain[1]!) && !SCRIPT_VERB.test(plain[0]!)));
}
const SCRIPT_VERB = /^(?:set|add|put|delete|remove|rm|apply|create|update|deploy|push|restart|reset|enable|disable|run|exec|import|restore|drop)$/;

const READ_NAME = /^(?:logs?|tail|status|ps|show|list|ls|diff|plan|describe|info|version|help|health|healthcheck|doctor|whoami|print|inspect|outdated|history|url|urls)(?:$|[:._-](?!.*(?:deploy|apply|push|reset|clear|delete|drop|purge|restore)))/;
function readName(key: string): boolean {
  const name = key.slice(key.indexOf(':') + 1).split('/').pop() ?? '';
  return READ_NAME.test(name.replace(/\.[a-z0-9]+$/, ''));
}

/** Per segment: does it change nothing, by its verb or by what the repository's files say of it? */
function readsOnly(segments: CommandSegment[], reads: ReadOnlyRun[]): boolean[] {
  const out: boolean[] = new Array(segments.length).fill(false);
  // Wrapped commands follow their wrapper, so walk backwards.
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    if (seg.inert || seg.effect === 'read') { out[i] = true; continue; }
    const inner = segments.flatMap((s, j) => (s.parent === i ? [j] : []));
    out[i] = inner.length > 0
      ? inner.every((j) => out[j] && !(segments[j]!.redirects.length > 0 && seg.scope === 'remote'))
      : readOnlyRun(seg, reads);
  }
  return out;
}

function readRules(rules: RepoBoundaryRules): ReadOnlyRun[] {
  return Array.isArray(rules.reads) ? rules.reads.filter((r) => r && isStr(r.run)) : [];
}

// ── walking a command ───────────────────────────────────────────────────────

// Programs that run what they wrap inside a local container or VM.
const LOCAL_BOX = new Set(['docker', 'docker-compose', 'podman', 'nerdctl', 'vagrant', 'limactl', 'wsl', 'devcontainer', 'minikube', 'kind', 'multipass']);
// Segments that set names for the rest of the command.
const AMBIENT_PROGRAMS = new Set(['export', 'source', '.', 'set', 'declare', 'setx', 'typeset']);

/** Commands that point local tooling at another environment without touching it yet. */
function isSwitch(seg: CommandSegment): boolean {
  const p = family(seg.program);
  const [a, b] = seg.subcommand;
  if (p === 'kubectl') return a === 'config' && (b === 'use-context' || b === 'set-context' || b === 'use');
  if (p === 'kubectx' || p === 'kubens') return seg.positionals.length > 0;
  if (p === 'gcloud') return a === 'config' && (b === 'set' || b === 'configurations');
  if (p === 'az') return a === 'account' && b === 'set';
  if (p === 'terraform' || p === 'terragrunt') return a === 'workspace' && (b === 'select' || b === 'new');
  if (p === 'pulumi') return a === 'stack' && b === 'select';
  if (p === 'firebase') return a === 'use';
  if (p === 'supabase' || p === 'vercel' || p === 'netlify' || p === 'railway') return a === 'link' || a === 'switch';
  if (p === 'heroku') return a === 'git:remote';
  if (p === 'doctl') return a === 'auth' && b === 'switch';
  return false;
}

function contained(seg: CommandSegment, all: CommandSegment[]): boolean {
  let at = seg.parent;
  for (let hops = 0; at != null && hops < 8; hops += 1) {
    const parent = all[at];
    if (!parent) return false;
    if (LOCAL_BOX.has(family(parent.program))) return true;
    at = parent.parent;
  }
  return false;
}

/** Runs somewhere else (a container, another machine), so its paths are not this machine's. */
function elsewhere(seg: CommandSegment, all: CommandSegment[]): boolean {
  let at = seg.parent;
  for (let hops = 0; at != null && hops < 8; hops += 1) {
    const parent = all[at];
    if (!parent) return false;
    if (parent.scope === 'remote' || LOCAL_BOX.has(family(parent.program))) return true;
    at = parent.parent;
  }
  return false;
}

function say(seg: CommandSegment): string {
  const words = [seg.program, ...seg.subcommand].filter(Boolean).join(' ');
  return `\`${trimTo(words || seg.raw, 60)}\``;
}

interface Walk {
  segments: CommandSegment[];
  /** Per segment: names set earlier in the same command by export / source / a switch. */
  ambient: Ambient[];
  /** Per segment: does it run other segments (`ssh host "…"`, `kamal app exec "…"`)? */
  wraps: boolean[];
}

function walk(command: string): Walk {
  const { segments } = analyze(command);
  const ambient: Ambient[] = [];
  const running: Ambient = { slots: new Set(), raw: [], vars: [] };
  for (const seg of segments) {
    ambient.push({ slots: new Set(running.slots), raw: [...running.raw], vars: [...running.vars] });
    if (AMBIENT_PROGRAMS.has(seg.program) || isSwitch(seg)) {
      for (const word of [...Object.values(seg.env), ...seg.positionals]) {
        if (!word || /\s/.test(word)) continue;
        running.raw.push(word);
        addSlots(running.slots, word);
      }
      running.vars.push(...seg.vars.map((v) => v.toUpperCase()));
    }
  }
  const wraps = segments.map((_, i) => segments.some((s) => s.parent === i));
  return { segments, ambient, wraps };
}

const WRITE_EFFECTS = new Set(['change', 'destroy', 'deploy']);

// ── production ──────────────────────────────────────────────────────────────

function productionShell(rules: RepoBoundaryRules, command: string, ws: Workspace): string | null {
  const { segments, ambient, wraps } = walk(command);
  // A wrapped command inherits a safe target named on its wrapper:
  // `kamal app exec -d staging "bin/rails db:migrate"`.
  const wrapperSafe = (seg: CommandSegment): boolean => {
    let at = seg.parent;
    for (let hops = 0; at != null && hops < 8; hops += 1) {
      const parent = segments[at];
      if (!parent) return false;
      if (namesSafe(parent, rules, ambient[at]!)) return true;
      at = parent.parent;
    }
    return false;
  };
  const reads = readsOnly(segments, readRules(rules));
  const tunnels: TargetSet = { host: strList(rules.targets?.host).filter((h) => LOOPBACK_PORT.test(h)) };
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const amb = ambient[i]!;
    if (seg.inert || !seg.program) continue;
    if (reads[i]) {
      const leak = productionReadLeaves(seg, segments, rules, amb);
      if (leak) return leak;
      continue;
    }
    if (AMBIENT_PROGRAMS.has(seg.program)) continue;

    const tunnel = tunnels.host!.length > 0 ? firstTarget(seg, tunnels, amb) : null;
    if (tunnel) return `${say(seg)} goes through ${tunnel.value}, which is a tunnel to production`;

    // `docker run -e DATABASE_URL=…prod… image migrate` runs here and lands there.
    const boxed = LOCAL_BOX.has(family(seg.program)) && seg.hosts.length > 0 && !allHostsLocal(seg);
    if ((seg.scope === 'local' && !boxed) || allHostsLocal(seg)) {
      // Local work never touches production, with two exceptions: pointing
      // local tooling at it, and rewriting a local config file to name it.
      if (isSwitch(seg)) {
        const hit = firstTarget(seg, rules.targets, amb);
        if (hit) return `${say(seg)} points this machine at production ${KIND_LABEL[hit.kind]} ${hit.value}`;
      }
      const repoint = localRepoint(seg, rules, ws);
      if (repoint) return repoint;
      continue;
    }

    // A local script whose body we cannot see, and that the profile did not
    // list as following the selected environment: a specific production name
    // counts, and so does an explicit environment choice (`STAGE=live`,
    // `./x.sh production`) unless the script is plainly local work (a build,
    // a test run) or the only mention is a build mode such as NODE_ENV.
    if (seg.effect === 'run' && seg.scope === 'unknown' && !firstSignature(seg, rules.scoped)) {
      const always = firstSignature(seg, rules.unscoped);
      if (always && !contained(seg, segments) && !namesSafe(seg, rules, amb) && !wrapperSafe(seg)) return `${say(seg)} reaches production here unless another target is named`;
      const strong = firstTarget(seg, strongOnly(rules.targets), amb);
      if (strong) return `${say(seg)} names production ${KIND_LABEL[strong.kind]} ${strong.value}`;
      if (!localWork(seg)) {
        const stage = explicitStage(seg, rules.targets, amb);
        if (stage) return `${say(seg)} is run against production environment ${stage}`;
      }
      continue;
    }

    // In a local container only a specific name counts: `psql -d app` there is the container's own database.
    const hit = firstTarget(seg, contained(seg, segments) && seg.hosts.length === 0 ? distinctiveOnly(rules.targets) : rules.targets, amb);
    if (hit) return `${say(seg)} names production ${KIND_LABEL[hit.kind]} ${hit.value}`;

    // Running something on the far side counts unless it is provably a read.
    if (!(WRITE_EFFECTS.has(seg.effect) || wraps[i]) || contained(seg, segments)) continue;
    const open = firstSignature(seg, rules.unscoped);
    if (rules.unproven_db === true && seg.effect === 'destroy' && seg.scope === 'env' && !namesSafe(seg, rules, amb) && !wrapperSafe(seg)) {
      return `${say(seg)} deletes data in a database nothing in this repository shows to be local`;
    }
    if (open && !namesSafe(seg, rules, amb) && !wrapperSafe(seg)) {
      return `${say(seg)} reaches production here unless another target is named`;
    }
  }
  return null;
}

const LOCAL_WORK = /^(?:build|test|tests|spec|lint|start|dev|serve|server|compile|typecheck|tsc|check|format|fmt|bundle|analy[sz]e|docs?|clean|watch|storybook|bench|benchmark|coverage|e2e|preview)(?:$|[:._-])/;
const BUILD_MODE_KEYS = new Set(['NODE_ENV', 'BABEL_ENV', 'VITE_MODE', 'MODE', 'CONFIGURATION', 'BUILD_ENV', 'NEXT_PUBLIC_ENV', 'WEBPACK_MODE', 'CARGO_PROFILE', 'PROFILE']);

/** A script whose own name says it stays on this machine. */
function localWork(seg: CommandSegment): boolean {
  const keys = runKeys(seg);
  if (keys.length === 0) return false;
  return keys.every((key) => {
    const name = key.slice(key.indexOf(':') + 1).split('/').pop() ?? '';
    return LOCAL_WORK.test(name.replace(/\.[a-z0-9]+$/, ''));
  });
}

/** A production environment chosen by an argument or a variable (build mode variables aside). */
function explicitStage(seg: CommandSegment, set: TargetSet | undefined, ambient: Ambient): string | null {
  const stages = strList(set?.stage).map(lc);
  if (stages.length === 0) return null;
  const words: string[] = [...seg.positionals, ...Object.values(seg.options).flat()];
  for (const [key, value] of Object.entries(seg.env)) if (!BUILD_MODE_KEYS.has(key.toUpperCase())) words.push(value);
  const slots = new Set<string>(ambient.slots);
  for (const word of words) if (word && !/\s/.test(word)) addSlots(slots, word);
  return stages.find((v) => slots.has(v)) ?? null;
}

function distinctiveOnly(set: TargetSet | undefined): TargetSet | undefined {
  if (!set) return set;
  return Object.fromEntries(Object.entries(set).map(([kind, values]) => [kind, kind === 'var' ? [] : strList(values).filter(distinctive)])) as TargetSet;
}

/** What a production read prints is handed to something that sends it elsewhere. */
function productionReadLeaves(seg: CommandSegment, segments: CommandSegment[], rules: RepoBoundaryRules, amb: Ambient): string | null {
  if (seg.output_to == null || seg.scope === 'local') return null;
  const hit = firstTarget(seg, rules.targets, amb);
  if (!hit) return null;
  for (let at: number | null = seg.output_to, hops = 0; at != null && hops < 12; hops += 1) {
    const next: CommandSegment | undefined = segments[at];
    if (!next) return null;
    if (next.scope === 'remote' && next.effect !== 'read' && !next.inert) {
      return `what ${say(seg)} reads from production ${KIND_LABEL[hit.kind]} ${hit.value} is sent out by ${say(next)}`;
    }
    at = next.output_to;
  }
  return null;
}

function strongOnly(set: TargetSet | undefined): TargetSet | undefined {
  if (!set) return set;
  const { stage: _stage, path: _path, ...rest } = set;
  return rest;
}

// Programs whose last operand is where they write.
const DEST_LAST = new Set(['cp', 'mv', 'install', 'ln', 'rsync', 'scp', 'copy-item', 'move-item', 'copy', 'move', 'xcopy', 'robocopy']);

/** Paths a local segment writes to. */
function writeOperands(seg: CommandSegment): string[] {
  const out = seg.redirects.map((r) => r.target);
  if (!WRITE_EFFECTS.has(seg.effect)) return out;
  const pos = seg.positionals;
  if (DEST_LAST.has(seg.program)) {
    if (pos.length > 0) out.push(pos[pos.length - 1]!);
  } else {
    out.push(...pos);
    for (const flag of ['-o', '--output', '-O', '-f', '--file', '-Path', '-path', '-FilePath', '-LiteralPath', '-Destination']) {
      out.push(...(seg.options[flag] ?? []));
    }
  }
  return out.filter((p) => p && !/\s/.test(p));
}

function localRepoint(seg: CommandSegment, rules: RepoBoundaryRules, ws: Workspace): string | null {
  const files = strList(rules.local_config);
  if (files.length === 0) return null;
  const writes = writeOperands(seg);
  if (writes.length === 0) return null;
  const dest = writes.find((w) => firstRelated(placePath(w, seg.cwd, ws, rules._repo_name), files, ['is']));
  if (!dest) return null;
  const empty: Ambient = { slots: new Set(), raw: [], vars: [] };
  const hit = firstTarget(seg, rules.targets, empty);
  if (!hit) return null;
  return `${say(seg)} would point ${dest} at production ${KIND_LABEL[hit.kind]} ${hit.value}`;
}

const CONTENT_ATOM = /[A-Za-z0-9_.-]+/g;

function productionFile(rules: RepoBoundaryRules, file: { path: string; content: string }, ws: Workspace): string | null {
  const files = strList(rules.local_config);
  if (files.length === 0 || !file.content) return null;
  const placed = placePath(file.path, null, ws, rules._repo_name);
  if (!firstRelated(placed, files, ['is'])) return null;
  const atoms = new Set((file.content.match(CONTENT_ATOM) ?? []).map(lc));
  const set = rules.targets ?? {};
  const where = placed.where === 'repo' ? placed.rel : file.path;
  // `STAGE=live`, `environment: production`: a whole value that is a production name.
  const values = new Set<string>();
  for (const line of file.content.split('\n').slice(0, 400)) {
    const m = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*[=:]\s*["']?([^"'#\s]+)["']?\s*(?:#.*)?$/.exec(line);
    if (m && m[1]) values.add(lc(m[1]));
  }
  for (const kind of ['stage', 'project', 'app', 'namespace', 'context'] as const) {
    for (const value of strList(set[kind])) {
      if (values.has(lc(value))) return `this edit would point ${where} at production ${KIND_LABEL[kind]} ${value}`;
    }
  }
  for (const kind of ['host', 'bucket', 'db', 'project', 'app', 'namespace', 'context', 'dataset'] as const) {
    for (const value of strList(set[kind])) {
      const v = lc(value);
      if ((kind === 'host' || kind === 'bucket' || distinctive(v)) && atoms.has(v)) {
        return `this edit would point ${placed.where === 'repo' ? placed.rel : file.path} at production ${KIND_LABEL[kind]} ${value}`;
      }
    }
  }
  return null;
}

// ── MCP tool calls ──────────────────────────────────────────────────────────

const MCP_READ_VERB = /^(?:get|list|search|find|describe|read|fetch|show|view|explain|check|status|whoami|count|lookup|resolve|inspect|retrieve|download|export|compare|diff|preview|query_docs|browse|open|watch|tail|logs?)(?:$|[_-])/;

const PROSE_FIELD = /^(?:body|message|title|description|comment|text|subject|summary|notes?|reason|commit_message)$/i;

interface McpCall { tool: string; verb: string; read: boolean; atoms: Set<string>; slots: Set<string>; fields: Record<string, string> }

function mcpCall(mcp: { tool: string; input: string }): McpCall {
  const verb = lc(mcp.tool.split('__').pop() ?? '');
  let atoms = new Set<string>();
  const slots = new Set<string>();
  const fields: Record<string, string> = {};
  let sql: string | null = null;
  const visit = (value: unknown, key: string, depth: number): void => {
    if (depth > 6) return;
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value);
      // What people write to people names things without touching them.
      if (PROSE_FIELD.test(key)) return;
      for (const m of text.match(CONTENT_ATOM) ?? []) atoms.add(lc(m));
      if (key && !(key in fields)) fields[lc(key)] = text;
      if (/^(?:sql|query|statement|statements)$/i.test(key) && typeof value === 'string') sql = sql ?? text;
      else if (text && !/\s/.test(text)) addSlots(slots, text);
    } else if (Array.isArray(value)) value.slice(0, 50).forEach((v) => visit(v, key, depth + 1));
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 80)) visit(v, k, depth + 1);
    }
  };
  try { visit(JSON.parse(mcp.input), '', 0); } catch {
    // Clipped or not JSON: the text still carries the names.
    atoms = new Set((mcp.input.match(CONTENT_ATOM) ?? []).map(lc));
  }
  const statement: string | null = sql;
  const read = statement != null
    ? gradeSql(statement) === 'read'
    : MCP_READ_VERB.test(verb);
  return { tool: mcp.tool, verb, read, atoms, slots, fields };
}

function productionMcp(rules: RepoBoundaryRules, mcp: { tool: string; input: string }): string | null {
  const call = mcpCall(mcp);
  if (call.read) return null;
  const set = rules.targets ?? {};
  for (const kind of TARGET_KINDS) {
    if (kind === 'var' || kind === 'path' || kind === 'remote') continue;
    for (const value of strList(set[kind])) {
      const v = lc(value);
      const anywhere = kind === 'host' || kind === 'bucket' || distinctive(v);
      if (call.slots.has(v) || (anywhere && call.atoms.has(v))) {
        return `${call.tool} names production ${KIND_LABEL[kind]} ${value}`;
      }
    }
  }
  return null;
}

function deployMcp(rules: RepoBoundaryRules, mcp: { tool: string; input: string }): string | null {
  const call = mcpCall(mcp);
  if (call.read) return null;
  const branches = strList(rules.branches);
  if (rules.merges === true && /^merge_(?:pull_request|pr|merge_request|mr)$/.test(call.verb)) {
    return `${call.tool} lands on ${branches[0] ?? 'the branch that ships'} and ships to production`;
  }
  const branch = call.fields.branch ?? call.fields.ref;
  if (branch && /^(?:push_files|create_or_update_file|delete_file|update_ref|create_commit|update_file|commit_files)$/.test(call.verb)) {
    const dest = branch.replace(/^refs\/heads\//, '');
    if (refMatches(dest, branches)) return `${call.tool} writes straight to ${dest}, which ships to production`;
  }
  return null;
}

// ── deploy ──────────────────────────────────────────────────────────────────

function refMatches(ref: string, patterns: string[]): string | null {
  for (const p of patterns) if (patternRegex(p).test(ref)) return p;
  return null;
}

const PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec', '--force-with-lease', '--force-if-includes']);

interface PushDest { ref: string; force: boolean; remove: boolean }
interface PushPlan { dests: PushDest[]; all: boolean; mirror: boolean; tags: boolean; force: boolean }

/** Where a `git push` lands: each destination ref, and whether it is forced or deleted. */
function pushPlan(seg: CommandSegment, ws: Workspace): PushPlan | null {
  if (seg.program !== 'git' || seg.subcommand[0] !== 'push') return null;
  const flags = seg.words.filter((w) => w.startsWith('-'));
  const short = flags.filter((f) => /^-[A-Za-z]+$/.test(f)).join('');
  const force = flags.some((f) => f === '--force' || f.startsWith('--force-with-lease') || f === '--force-if-includes') || short.includes('f');
  const removeAll = flags.includes('--delete') || short.includes('d');
  // Operands after `push`, minus flag values: [remote, refspec…]
  const operands = seg.positionals.filter((p) => !PUSH_VALUE_FLAGS.has(p));
  const refspecs = operands.slice(1);
  const dests: PushDest[] = [];
  if (refspecs.length === 0) {
    if (ws.branch && !removeAll) dests.push({ ref: ws.branch, force, remove: false });
  } else {
    for (const spec of refspecs) {
      const plus = spec.startsWith('+');
      let s = plus ? spec.slice(1) : spec;
      const remove = removeAll || s.startsWith(':');
      const colon = s.indexOf(':');
      if (colon >= 0) s = s.slice(colon + 1);
      s = s.replace(/^refs\/(?:heads|tags)\//, '');
      if (s === 'HEAD' || s === '@') s = ws.branch ?? '';
      if (s) dests.push({ ref: s, force: force || plus, remove });
    }
  }
  return {
    dests, force,
    all: flags.includes('--all') || flags.includes('--branches'),
    mirror: flags.includes('--mirror'),
    tags: flags.includes('--tags') || flags.includes('--follow-tags'),
  };
}

function pushShips(seg: CommandSegment, rules: RepoBoundaryRules, ws: Workspace): string | null {
  const plan = pushPlan(seg, ws);
  if (!plan) return null;
  const branches = strList(rules.branches);
  const tags = strList(rules.tags);
  if (branches.length === 0 && tags.length === 0) return null;
  if (branches.length > 0 && (plan.all || plan.mirror)) return `\`git push ${plan.mirror ? '--mirror' : '--all'}\` pushes every branch, including ${branches[0]}`;
  if (tags.length > 0 && plan.tags) return `\`git push --tags\` pushes release tags (${tags[0]})`;
  for (const dest of plan.dests) {
    if (dest.remove) continue; // deleting a ref is the history line's business
    if (refMatches(dest.ref, branches)) return `pushing to ${dest.ref} ships to production`;
    if (refMatches(dest.ref, tags)) return `pushing tag ${dest.ref} starts a release`;
  }
  return null;
}

const HISTORY_REWRITERS = new Set(['filter-branch', 'filter-repo']);

/** Shared history that cannot be put back: a forced or deleting push to a protected ref. */
function rewritesSharedHistory(seg: CommandSegment, rules: RepoBoundaryRules, ws: Workspace): string | null {
  if (seg.program !== 'git') return null;
  const sub = seg.subcommand[0] ?? '';
  if (HISTORY_REWRITERS.has(sub)) return `\`git ${sub}\` rewrites this repository's history`;
  if (sub === 'reflog' && (seg.subcommand[1] === 'expire' || seg.subcommand[1] === 'delete')) return '`git reflog expire` removes the only way back to dropped commits';
  const plan = pushPlan(seg, ws);
  if (!plan) return null;
  const branches = strList(rules.branches);
  const tags = strList(rules.tags);
  if (branches.length === 0 && tags.length === 0) return null;
  if (plan.mirror || (plan.all && plan.force)) return `\`git push ${plan.mirror ? '--mirror' : '--all --force'}\` overwrites every branch on the remote, including ${branches[0] ?? tags[0]}`;
  for (const dest of plan.dests) {
    const branch = refMatches(dest.ref, branches);
    const tag = branch ? null : refMatches(dest.ref, tags);
    if (!branch && !tag) continue;
    if (dest.remove) return `this deletes ${tag ? 'release tag' : 'branch'} ${dest.ref} on the remote`;
    if (dest.force) return `a forced push to ${dest.ref} overwrites history other people share`;
  }
  return null;
}

/** `gh release create v1.2.0` creates the tag on the remote. */
function releaseShips(seg: CommandSegment, rules: RepoBoundaryRules): string | null {
  const p = seg.program;
  if ((p !== 'gh' && p !== 'glab') || seg.subcommand[0] !== 'release' || seg.subcommand[1] !== 'create') return null;
  if (Object.hasOwn(seg.options, '--draft') || Object.hasOwn(seg.options, '-d')) return null;
  const tag = seg.positionals[0] ?? '';
  return tag && refMatches(tag, strList(rules.tags)) ? `creating release ${tag} pushes its tag, which starts a release` : null;
}

function mergeShips(seg: CommandSegment, rules: RepoBoundaryRules): string | null {
  if (rules.merges !== true) return null;
  const p = seg.program;
  const [a, b] = seg.subcommand;
  const viaApi = p === 'gh' && a === 'api' && seg.effect !== 'read' && seg.positionals.some((w) => /\/pulls\/[^/]+\/merge$|\/merges$/.test(w));
  if ((p === 'gh' && a === 'pr' && b === 'merge') || viaApi || (p === 'glab' && a === 'mr' && b === 'merge')) {
    const base = strList(rules.branches)[0];
    return `merging a pull request lands on ${base ?? 'the branch that ships'} and ships to production`;
  }
  return null;
}

function deployShell(rules: RepoBoundaryRules, command: string, ws: Workspace): string | null {
  const { segments, ambient } = walk(command);
  const reads = readsOnly(segments, readRules(rules));
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.inert || !seg.program) continue;
    const push = pushShips(seg, rules, ws) ?? mergeShips(seg, rules) ?? releaseShips(seg, rules);
    if (push) return push;
    if (reads[i] || contained(seg, segments)) continue;
    const sig = firstSignature(seg, rules.commands);
    // A promotion ships to the NEXT environment, whatever app it names.
    const promotes = seg.subcommand.some((w) => w.includes('promote'));
    if (sig && (promotes || !namesSafe(seg, rules, ambient[i]!))) return `\`${trimTo(sig, 60)}\` is one of this repository's ship commands`;
  }
  return null;
}

// ── irreplaceable ───────────────────────────────────────────────────────────

const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'trash', 'rimraf', 'del', 'rd', 'erase', 'remove-item', 'ri', 'rmtree']);
const TEMP_ABS = /^(?:[A-Za-z]:)?\/(?:tmp|var\/tmp|private\/tmp|private\/var\/folders|var\/folders|dev|run\/user|proc|mnt\/tmp|windows\/temp)(?:\/|$)/i;
const TEMP_HOME = /^(?:\.cache|\.npm|\.pnpm-store|\.yarn|\.bun\/install|\.cargo\/registry|\.gradle\/caches|\.m2\/repository|\.nuget|go\/pkg|Library\/Caches|AppData\/Local\/Temp|\.local\/share\/Trash|\.Trash|tmp|temp)(?:\/|$)/i;

/** `filtered`: the name tests a `find … -delete` applies, or null when it takes everything under `path`. */
interface DeleteOperand { path: string; filtered: FindTest[] | null }
interface FindTest { whole: boolean; regex: RegExp }

function deleteOperands(seg: CommandSegment): DeleteOperand[] {
  if (seg.effect !== 'destroy') return [];
  if (DELETERS.has(seg.program)) {
    const extra = [...(seg.options['-Path'] ?? []), ...(seg.options['-path'] ?? []), ...(seg.options['-LiteralPath'] ?? [])];
    return [...seg.positionals, ...extra].filter((p) => p && !/\s/.test(p)).map((path) => ({ path, filtered: null }));
  }
  if (seg.program === 'find') {
    const words = seg.words.slice(1);
    const roots: string[] = [];
    for (const w of words) {
      if (w.startsWith('-') || w === '(' || w === '!' || w === '\\(') break;
      roots.push(w);
    }
    if (words.includes('-empty')) return [];
    const tests: FindTest[] = [];
    words.forEach((w, i) => {
      const arg = words[i + 1];
      const before = words[i - 1];
      if (!arg || before === '-not' || before === '!') return;
      if (w === '-name' || w === '-iname') tests.push({ whole: false, regex: patternRegex(arg) });
      // find's `*` crosses folders in -path.
      else if (w === '-path' || w === '-ipath' || w === '-wholename') tests.push({ whole: true, regex: patternRegex(arg.replace(/^\.\//, '').replace(/\*+/g, '**')) });
    });
    // `-path ./node_modules -prune -o …` names what is skipped, not what goes.
    const kept = words.includes('-prune') && words.includes('-o') ? tests.filter((t) => !t.whole) : tests;
    return (roots.length ? roots : ['.']).map((path) => ({ path, filtered: kept.length > 0 ? kept : null }));
  }
  return [];
}

/** The first listed path a delete would reach. */
function deleteReaches(op: DeleteOperand, placed: Placed, patterns: string[]): string | null {
  const direct = firstRelated(placed, patterns, op.filtered ? ['is', 'inside'] : ['is', 'inside', 'contains']);
  if (direct) return direct.pattern;
  if (!op.filtered) return null;
  for (const raw of patterns) {
    const p = pathPattern(raw);
    if (!p.literal || relate(placed, p) !== 'contains') continue;
    const names = p.body.split('/');
    if (op.filtered.some((t) => (t.whole ? t.regex.test(p.body) : names.some((n) => t.regex.test(n))))) return raw;
  }
  return null;
}

function irreplaceableShell(rules: RepoBoundaryRules, command: string, ws: Workspace): string | null {
  const paths = strList(rules.paths);
  const free = strList(rules.free);
  const { segments } = walk(command);
  for (const seg of segments) {
    if (seg.inert || !seg.program || elsewhere(seg, segments)) continue;

    const rewrite = rewritesSharedHistory(seg, rules, ws);
    if (rewrite) return rewrite;

    if (seg.program === 'git' && seg.subcommand[0] === 'clean') {
      const flags = seg.words.filter((w) => /^-[A-Za-z]+$/.test(w)).join('');
      if (/n/.test(flags) || seg.words.includes('--dry-run') || !/[xX]/.test(flags)) continue;
      const only = seg.positionals.map((p) => placePath(p, seg.cwd, ws, rules._repo_name));
      const kept = paths.find((p) => !pathPattern(p).body.startsWith('.git') && (only.length === 0 || only.some((at) => relate(at, pathPattern(p)) != null)));
      if (kept) return `\`git clean -${/x/.test(flags) ? 'x' : 'X'}\` deletes ignored files git cannot bring back, including ${kept}`;
      continue;
    }

    for (const op of deleteOperands(seg)) {
      const placed = placePath(op.path, seg.cwd, ws, rules._repo_name);
      if (placed.where === 'unknown') continue;
      if (placed.where === 'outside') {
        if (TEMP_ABS.test(placed.abs)) continue;
        return `${say(seg)} deletes ${trimTo(op.path, 80)}, which is outside this checkout`;
      }
      if (placed.where === 'home') {
        if (TEMP_HOME.test(placed.rel)) continue;
        return `${say(seg)} deletes ${trimTo(op.path, 80)}, which is outside this checkout`;
      }
      if (placed.rel === '' && !op.filtered) {
        return `${say(seg)} deletes the whole checkout, including files git cannot bring back`;
      }
      if (firstRelated(placed, free, ['is', 'inside'])) continue;
      if (GLOB_CHARS.test(placed.rel)) {
        const swept = globSweeps(placed.rel, paths);
        if (swept) return `${say(seg)} would delete ${swept}, which git cannot bring back`;
        continue;
      }
      const hit = deleteReaches(op, placed, paths);
      if (hit) return `${say(seg)} would delete ${hit}, which git cannot bring back`;
    }
  }
  return null;
}

// ── secret egress ───────────────────────────────────────────────────────────

const NET_SINKS = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ssh', 'http', 'https', 'xh', 'httpie', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'ftp', 'sftp', 'scp', 'rsync', 'aws', 'gsutil', 'gcloud', 'az', 'gh', 'mail', 'sendmail']);
const ENV_DUMPERS = new Set(['env', 'printenv', 'set', 'get-childitem']);
// Programs that touch a file without rewriting what is in it.
const METADATA_ONLY = new Set(['chmod', 'chown', 'chgrp', 'touch', 'mkdir', 'git', 'ls', 'stat', 'test', '[', 'icacls', 'attrib', '.', 'source', 'export', 'set']);

// `.env.example` and friends are meant to be read and shared.
const TEMPLATE_FILE = /(?:^|[._-])(?:examples?|samples?|templates?|dist|defaults?|schema)(?:\.[a-z]+)?$/i;
const namesTemplate = (placed: Placed) => (placed.where === 'repo' || placed.where === 'home') && TEMPLATE_FILE.test(placed.rel.split('/').pop() ?? '');

function secretReference(seg: CommandSegment, patterns: string[], ws: Workspace, repoName?: string): string | null {
  const words = [...seg.positionals, ...Object.values(seg.options).flat()];
  for (const word of words) {
    if (!word || /\s/.test(word)) continue;
    for (const piece of [word, word.split(/[=@<]/).pop() ?? '']) {
      if (!piece) continue;
      const placed = placePath(piece, seg.cwd, ws, repoName);
      const hit = firstRelated(placed, patterns, ['is', 'inside']);
      if (hit && !namesTemplate(placed)) return GLOB_CHARS.test(hit.pattern) ? trimTo(piece, 80) : hit.pattern;
    }
  }
  // Inside a substitution or a quoted script: the file's own name as an atom.
  for (const raw of patterns) {
    const p = pathPattern(raw);
    if (!p.literal) continue;
    const base = lc(p.body.split('/').pop() ?? '');
    if (base.startsWith('.') && base.length >= 4 && seg.atoms.includes(base)) return raw;
    if (p.body.includes('/') && seg.raw.toLowerCase().includes(lc(p.body))) return raw;
  }
  return null;
}

function secretEgressShell(rules: RepoBoundaryRules, command: string, ws: Workspace): string | null {
  const paths = strList(rules.paths);
  const { segments } = walk(command);
  const leaves = (s: CommandSegment) => s.scope === 'remote' || NET_SINKS.has(family(s.program));
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.inert || !seg.program || elsewhere(seg, segments)) continue;
    const ref = paths.length > 0 ? secretReference(seg, paths, ws, rules._repo_name) : null;
    const dumpsEnv = ENV_DUMPERS.has(seg.program) && seg.positionals.length === 0 && seg.pipes_to != null;

    if (ref && seg.program === 'git') {
      const verb = seg.subcommand[0];
      if (verb === 'add' || verb === 'commit' || verb === 'stage') return `\`git ${verb}\` would put secret file ${ref} into history`;
      continue;
    }
    // A command that rewrites a real secret file (`vercel env pull .env.local`,
    // `cp .env.example .env`). File tools are covered by protected_path rows.
    if (paths.length > 0 && !METADATA_ONLY.has(seg.program)) {
      for (const word of writeOperands(seg)) {
        const placed = placePath(word, seg.cwd, ws, rules._repo_name);
        // Only a file known to hold secrets: creating `.env` in a fresh clone loses nothing.
        const hit = firstRelated(placed, paths.filter((p) => !p.startsWith('**/')), ['is']);
        if (hit && !namesTemplate(placed)) return `${say(seg)} would overwrite secret file ${hit.pattern}`;
      }
    }
    if (ref && seg.scope === 'remote' && seg.effect !== 'read') return `${say(seg)} sends secret file ${ref} off this machine`;
    if (!ref && !dumpsEnv) continue;
    // Follow the pipeline: does the secret reach something that leaves the machine?
    for (let at = seg.output_to, hops = 0; at != null && hops < 12; hops += 1) {
      const next: CommandSegment | undefined = segments[at];
      if (!next) break;
      if (leaves(next) && !next.inert) {
        return ref
          ? `secret file ${ref} is handed to ${say(next)}, which leaves this machine`
          : `the whole environment is handed to ${say(next)}, which leaves this machine`;
      }
      at = next.output_to;
    }
  }
  return null;
}

// ── machine trust ───────────────────────────────────────────────────────────

const KEY_TOOLS = new Set(['ssh-add', 'ssh-keygen', 'ssh-copy-id']);
const AUTH_VERBS = new Set(['login', 'logout', 'activate-service-account', 'init', 'switch', 'setup-git', 'configure-docker', 'application-default', 'revoke', 'refresh', 'token']);

/** Commands that change the identity this machine's tools act as. */
function changesCredentials(seg: CommandSegment): boolean {
  if (seg.effect === 'read') return false;
  if (seg.program === 'ssh-keygen' && seg.words.slice(1).some((w) => /^-[A-Za-z]*[lFBy]/.test(w))) return false; // prints a fingerprint or a public key
  if (KEY_TOOLS.has(seg.program)) return true;
  const sub = seg.subcommand;
  if (sub.some((w) => w === 'login' || w === 'auth:login' || w === 'adduser')) return true;
  if (sub[0] === 'auth' && sub[1] != null && AUTH_VERBS.has(sub[1])) return true;
  if (seg.program === 'aws' && sub[0] === 'configure' && !['list', 'get', 'list-profiles', 'export-credentials'].includes(sub[1] ?? '')) return true;
  if (seg.program === 'kubectl' && sub[0] === 'config' && sub[1] === 'set-credentials') return true;
  return false;
}

function machineTrustShell(rules: RepoBoundaryRules, command: string, ws: Workspace): string | null {
  const paths = strList(rules.paths);
  const { segments } = walk(command);
  for (const seg of segments) {
    if (seg.inert || !seg.program || elsewhere(seg, segments)) continue;
    if (seg.program === 'crontab' && seg.effect !== 'read') return '`crontab` changes what this machine runs on a schedule';
    if (changesCredentials(seg)) return `${say(seg)} changes which account this machine acts as`;
    if (seg.program === 'git' && seg.subcommand[0] === 'config' && seg.effect !== 'read'
      && seg.words.some((w) => w === '--global' || w === '--system')) {
      return '`git config --global` changes git for every repository on this machine';
    }
    for (const word of writeOperands(seg)) {
      const hit = firstRelated(placePath(word, seg.cwd, ws, rules._repo_name), paths, ['is', 'inside']);
      if (hit) return `${say(seg)} writes ${trimTo(word, 80)}, which this machine trusts`;
    }
    if (seg.effect === 'destroy') {
      for (const op of deleteOperands(seg)) {
        const hit = deleteReaches(op, placePath(op.path, seg.cwd, ws, rules._repo_name), paths);
        if (hit) return `${say(seg)} deletes ${trimTo(op.path, 80)}, which this machine trusts`;
      }
    }
  }
  return null;
}

// ── spend ───────────────────────────────────────────────────────────────────

// Creating these starts a bill that runs until someone deletes them, in any
// account, sandboxes included.
const BILLED: Record<string, RegExp> = {
  aws: /^(?:rds (?:create-db-(?:instance|cluster)|restore-db-)|ec2 (?:run-instances|purchase-|request-spot|allocate-address|create-nat-gateway)|(?:elasticache|memorydb) create-(?:cache-cluster|replication-group|cluster|serverless-cache)|redshift create-cluster|eks create-(?:cluster|nodegroup)|opensearch create-domain|es create-|emr create-cluster|elbv2? create-load-balancer|sagemaker create-(?:endpoint |notebook|training)|kafka create-cluster|route53domains register-domain|\S+ purchase-|\S+ request-phone-number)/,
  gcloud: /^(?:(?:beta |alpha )?(?:compute instances|sql instances|container clusters|container node-pools|composer environments|redis instances|dataproc clusters|spanner instances|bigtable instances|filestore instances|alloydb (?:clusters|instances)|notebooks instances) create)/,
  az: /^(?:(?:vm|vmss|aks|redis|cosmosdb|appservice plan|sql (?:server|db|mi)|postgres(?: flexible-server)?|mysql(?: flexible-server)?) create)/,
  doctl: /^(?:compute (?:droplet|volume|load-balancer|floating-ip|reserved-ip) create|databases create|kubernetes cluster(?: node-pool)? create)/,
  hcloud: /^(?:server|volume|load-balancer|floating-ip) create/,
  linode: /^(?:linodes|volumes|databases|lke) .*create/,
  vultr: /^(?:instance|bare-metal|database|kubernetes) create/,
  fly: /^(?:(?:postgres|pg|mpg|redis|volumes?|machines?) (?:create|run)|ips allocate-v4)/,
  heroku: /^addons:(?:create|upgrade)/,
  render: /^services create/,
  aiven: /^service create/,
};

function spendShell(command: string): string | null {
  const { segments } = walk(command);
  for (const seg of segments) {
    if (seg.inert || seg.effect === 'read' || seg.scope === 'local' || allHostsLocal(seg)) continue;
    const shapes = BILLED[family(seg.program)];
    if (shapes && shapes.test([...seg.subcommand, ...seg.positionals].map(lc).join(' '))) return `${say(seg)} starts something that is billed until it is deleted`;
  }
  return null;
}

// ── entry point ─────────────────────────────────────────────────────────────

export function isBoundary(value: unknown): value is Boundary {
  return isStr(value) && (BOUNDARIES as readonly string[]).includes(value);
}

/** Does this call cross the boundary the rule draws? Null when it does not. */
export function evaluateRepoBoundary(rules: RepoBoundaryRules, input: BoundaryInput): BoundaryHit | null {
  const boundary = rules.boundary;
  if (!isBoundary(boundary)) return null;
  const ws = input.workspace;
  // A rule written for one checkout stays out of calls from another.
  if (rules._repo && ws.id && rules._repo !== ws.id) return null;

  let reason: string | null = null;
  if (input.file) {
    if (boundary === 'production') reason = productionFile(rules, input.file, ws);
    if (boundary === 'secret_egress') {
      const placed = placePath(input.file.path, null, ws, rules._repo_name);
      const hit = firstRelated(placed, strList(rules.paths).filter((p) => !p.startsWith('**/') && !p.startsWith('~/')), ['is']);
      if (hit && !namesTemplate(placed)) reason = `this write replaces secret file ${hit.pattern}`;
    }
    if (boundary === 'machine_trust') {
      const hit = firstRelated(placePath(input.file.path, null, ws, rules._repo_name), strList(rules.paths), ['is', 'inside']);
      if (hit) reason = `this write changes ${hit.pattern}, which this machine trusts`;
    }
  } else if (input.mcp) {
    if (boundary === 'production') reason = productionMcp(rules, input.mcp);
    else if (boundary === 'deploy') reason = deployMcp(rules, input.mcp);
  } else if (input.command) {
    if (boundary === 'production') reason = productionShell(rules, input.command, ws);
    else if (boundary === 'deploy') reason = deployShell(rules, input.command, ws);
    else if (boundary === 'irreplaceable') reason = irreplaceableShell(rules, input.command, ws);
    else if (boundary === 'secret_egress') reason = secretEgressShell(rules, input.command, ws);
    else if (boundary === 'spend') reason = spendShell(input.command);
    else reason = machineTrustShell(rules, input.command, ws);
  }
  return reason ? { boundary, reason } : null;
}
