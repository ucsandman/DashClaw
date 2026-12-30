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

import { repoDefaultProblem } from '../validate.js';
import { analyzeCommand, gradeSql } from './command-analysis';
import type { CommandEffect, CommandScope, CommandSegment } from './command-analysis.types';
import {
  atomsIn, bareHost, collect, distinctive, envWords, FILE_FLAG, LOCAL_HOST, isBuildModeKey, isSelectorKey, isTalk, isWideKey, namesTarget, piecesOf, strengthOf, swapsText, tierOfMention, tierOfName, tierOfVariable,
  type Mention, type NamedTarget, type Site, type Strength,
} from './repo-boundary.names';
import { compileGlob, outOfWork, startWork, type Glob } from './repo-boundary.globs';
import {
  expandBraces, firstRelated, GLOB_CHARS, globSweeps, pathPattern, placePath, relate, slash, trimSlashes, type Placed, type Workspace,
} from './repo-boundary.paths';

export { placePath, type Placed, type Workspace } from './repo-boundary.paths';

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
  /** Flags the script's own text knows (`--count`, `--dry-run`) and with which it only prints. Given none of them, it acts. */
  only_with?: string[];
  /** The script hands its arguments to this tool (`terraform`, `psql`), after the first `skip` of them: judge those. */
  as?: string;
  skip?: number;
}

/** `serverless deploy`, whose file says `stage: ${opt:stage, 'proof'}`; until `--stage`. */
export interface SafeDefaultRun {
  run: string;
  /** Flags (`--stage`) and variable names (`NAME`) that choose another target. Every other target ends it as well. */
  unless?: string[];
}

export interface RepoBoundaryRules {
  action?: string;
  boundary?: string;
  /** More boundaries this one row draws, for lines that belong together and take no names (`spend`). */
  also?: string[];
  /**
   * production, deploy: also hold the forms every repository shares. Names made
   * of the usual words (`--env production`, `acme-prod`, `$PROD_DATABASE_URL`),
   * changes by a cloud, hosting or server tool that name nothing shown to be
   * test or staging, package publishing, and scripts whose name says they ship.
   */
  common_forms?: boolean;
  /** production: names that ARE production here. */
  targets?: TargetSet;
  /** production, deploy: names proven local, test, dev or staging. */
  safe?: TargetSet;
  /** production: command signatures whose changes reach production when nothing else is named (`fly`, `prisma`, `vercel --prod`). */
  unscoped?: string[];
  /** production: scripts and tasks that act on whichever environment is selected (`npm run migrate`). */
  scoped?: string[];
  /**
   * production, deploy: the mirror of `unscoped`. Commands that land on a test
   * target when nothing else is named. It answers only the holds that say so
   * ("nothing in it names a test target"), never one for a production name.
   */
  safe_default?: SafeDefaultRun[];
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
  /**
   * production, irreplaceable: from this risk score on, a call passes only when
   * something shows it is harmless: it reads, it is a dry run, it stays on this
   * machine and takes files git holds or a tool writes again, or it names a
   * target known to be test or staging. Without the field nothing changes.
   */
  proof_from?: number;
  /** irreplaceable: top level files and folders git holds (`src/`). What is deleted there can be brought back. */
  tracked?: string[];
  /** irreplaceable: here, not in git, and nothing says whether it can be made again. */
  unsorted?: string[];
  /** secret_egress: names of variables that hold secrets. */
  vars?: string[];
  /** Main repository this rule was written for (RepoDigest.repo.root_hash); a linked worktree sends the same id. */
  _repo?: string;
  /** Basename of that checkout, used to place absolute paths when the caller sends no workspace. */
  _repo_name?: string;
}

export interface BoundaryInput {
  /** Shell command text; '' when the call is not a shell call. */
  command: string;
  /** File written by a file tool, else null. */
  file: { path: string; content: string; /** An edit of part of the file, not a whole new one. */ partial?: boolean } | null;
  /** Body of the local script the command runs, when the hook attached it. */
  script: { path: string; content: string } | null;
  /** An MCP tool call: the tool's full name and its arguments as scrubbed JSON text. */
  mcp: { tool: string; input: string } | null;
  workspace: Workspace;
  /** How dangerous the guard's own grading takes this call to be, 0 to 100. */
  risk?: number;
  /** Part of the command was too long to send, so nobody has read its end. */
  cut?: boolean;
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
/** The hook sends at most this much of a command (_ACT_COMMAND_CAP in hooks/dashclaw_pretool.py, act.command in validate.js). */
const COMMAND_CAP = 8192;

export function boundaryInputOf(context: {
  act?: unknown; declared_goal?: unknown; target?: unknown; intel?: unknown; tool?: unknown;
}, risk?: number): BoundaryInput {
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
    const tool = asRecord(context.tool)?.name;
    if (f && isStr(f.path)) file = { path: f.path, content: isStr(f.content_excerpt) ? f.content_excerpt : '', ...(tool === 'Edit' || tool === 'MultiEdit' ? { partial: true } : {}) };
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
    ...(command && (intel?.command_cut === true || command.length >= COMMAND_CAP - 1) ? { cut: true } : {}),
    ...(typeof risk === 'number' && Number.isFinite(risk) ? { risk } : {}),
  };
}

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
  pwsh: 'powershell', bundler: 'bundle', mongo: 'mongosh', oc: 'kubectl',
};
const family = (program: string) => FAMILY[program] ?? program;
const SCRIPT_FILE = /\.(?:sh|bash|zsh|ps1|cmd|bat|py|js|mjs|cjs|ts|mts|rb|php|pl)$/i;
const looksLikeScript = (w: string) => SCRIPT_FILE.test(w) || /^(?:\.\.?\/|bin\/|scripts?\/|tools?\/|ops\/)/.test(w);
const TASK_FILES = new Set(['make', 'just', 'task', 'rake', 'invoke', 'fab', 'mix', 'composer', 'nx', 'turbo']);
// What follows an option of the first task is an argument of it, never a second task.
const ONE_TASK = new Set(['just', 'composer', 'mix', 'nx']);
// Framework commands are known by their subcommand: `manage.py migrate` is not `manage.py flush`.
const FRAMEWORKS = new Set(['manage.py', 'artisan', 'rails']);

const normScriptPath = (p: string) => lc(slash(p)).replace(/^\.\//, '');

/** One thing a segment runs, under every name it can be known by. */
type RunKey = string[];

/** The script file a segment runs, as written: `./scripts/deploy.sh`, `bash ops/x.sh`, `. ./x.sh`. */
function scriptWord(seg: CommandSegment): string | null {
  if (FRAMEWORKS.has(seg.program)) return null;
  const sourced = seg.program === 'source' || seg.program === '.';
  if (!sourced && seg.effect !== 'run' && !SCRIPT_FILE.test(seg.program)) return null;
  if (PKG_RUNNERS.has(seg.program) || TASK_FILES.has(family(seg.program))) return null;
  const word = [...seg.positionals, ...seg.words].find((w) => (sourced ? SCRIPT_FILE.test(w) : looksLikeScript(w)));
  // `vendor/bin/dep`, `node_modules/.bin/tsc`: a tool somebody installed.
  if (seg.words.slice(0, 3).some((w) => INSTALLED.test(slash(w)) && lc(slash(w)).endsWith(`/${seg.program}`))) return null;
  if (word) return word;
  // `/srv/acme/scripts/deploy.sh`, `tools\deploy.cmd`
  return seg.positionals.find((w) => /[/\\]/.test(w) && lc(slash(w)).endsWith(`/${seg.program}`)) ?? null;
}

const INSTALLED = /(?:^|\/)(?:vendor\/bin|node_modules\/\.bin|\.?venv\/(?:bin|Scripts))\//i;

/** Names of the scripts and tasks a segment runs: `migrate:prod`, `deploy-staging`, `scripts/ship.sh`. */
function taskNames(seg: CommandSegment): string[] {
  const program = family(seg.program);
  if (PKG_RUNNERS.has(program)) {
    const sub = seg.subcommand;
    let name: string | undefined;
    if (sub[0] === 'run' || sub[0] === 'run-script') name = sub[1] ?? seg.positionals[0];
    else if (sub[0] && !PKG_VERBS.has(sub[0])) name = sub[0];
    else if (!sub[0] && seg.positionals[0] && !PKG_VERBS.has(seg.positionals[0])) name = seg.positionals[0];
    return name ? [name] : [];
  }
  if (TASK_FILES.has(program)) {
    const names = [...seg.subcommand, ...seg.positionals].filter((w) => !w.includes('=') && !w.startsWith('-'));
    // `just converge --check --tags docker`, `task lint -- --fix src`: past an option of its own, or past `--`,
    // the words belong to the first task. make and rake run every word that is no option.
    if (names.length < 2 || program === 'make' || program === 'rake') return names;
    const after = seg.words.indexOf(names[0]!);
    const end = seg.words.findIndex((w, i) => i > after && (w === '--' || (w.startsWith('-') && ONE_TASK.has(program))));
    if (after < 0 || end < 0) return names;
    const own = seg.words.slice(after, end);
    return names.filter((name) => own.includes(name));
  }
  const script = scriptWord(seg);
  return script ? [script] : [];
}

/** Canonical keys a segment can be recognized by, so `yarn ship`, `npm run ship` and `pnpm ship` are one command. */
function runKeys(seg: CommandSegment, at?: { ws: Workspace; repoName?: string }): RunKey[] {
  const program = family(seg.program);
  if (PKG_RUNNERS.has(program)) return taskNames(seg).map((n) => [`script:${lc(n)}`]);
  if (TASK_FILES.has(program)) return taskNames(seg).map((n) => [`${program}:${lc(n)}`]);
  const script = scriptWord(seg);
  if (!script) return [];
  const key = [`file:${normScriptPath(script)}`];
  // The same file from another folder: `cd scripts && ./deploy.sh`, `../scripts/deploy.sh`, a full path.
  if (at) {
    const placed = placePath(script, seg.cwd, at.ws, at.repoName);
    if (placed.where === 'repo' && placed.rel) key.push(`file:${normScriptPath(placed.rel)}`);
  }
  return [key];
}

const ownRun = (seg: CommandSegment): boolean => runKeys(seg).length > 0;
const sameRun = (a: RunKey, b: RunKey) => a.some((k) => b.includes(k));

interface Signature { raw: string; seg: CommandSegment; keys: RunKey[] }

const SIGNATURE_CACHE = new Map<string, Signature | null>();
function signature(raw: string): Signature | null {
  if (SIGNATURE_CACHE.has(raw)) return SIGNATURE_CACHE.get(raw) ?? null;
  const seg = analyzeCommand(raw).segments.find((s) => s.parent == null && s.program) ?? null;
  const made = seg ? { raw, seg, keys: runKeys(seg) } : null;
  if (SIGNATURE_CACHE.size >= 512) SIGNATURE_CACHE.clear();
  SIGNATURE_CACHE.set(raw, made);
  return made;
}

const PROD_VALUE = /^(?:production|prod)$/i;

/** Does this segment run the command a signature names? */
function matchesSignature(seg: CommandSegment, keys: RunKey[], sig: Signature): boolean {
  if (sig.keys.length > 0) {
    if (!sig.keys.every((k) => keys.some((mine) => sameRun(mine, k)))) return false;
    // `./infra.sh apply` is not `./infra.sh status`: words the signature carries must be there too.
    const script = scriptWord(sig.seg);
    if (script == null) return true;
    const have = [...seg.positionals, ...seg.subcommand].map(lc);
    return sig.seg.positionals.filter((p) => p !== script).every((p) => have.includes(lc(p)));
  }
  if (family(seg.program) !== family(sig.seg.program)) return false;
  const want = sig.seg.subcommand;
  if (want.length > seg.subcommand.length) return false;
  for (let i = 0; i < want.length; i += 1) if (seg.subcommand[i] !== want[i]) return false;
  const have = seg.positionals.map(lc);
  if (!sig.seg.positionals.every((p) => have.includes(lc(p)))) return false;
  for (const [flag, values] of Object.entries(sig.seg.options)) {
    const mine = seg.options[flag];
    if (!mine) {
      // `vercel --target production` is `vercel --prod`.
      if (/^--prod(?:uction)?$/.test(flag) && ['--target', '--env', '--environment', '-e'].some((f) => seg.options[f]?.some((v) => PROD_VALUE.test(v)))) continue;
      return false;
    }
    if (!values.every((v) => mine.includes(v))) return false;
  }
  return true;
}

function firstSignature(seg: CommandSegment, keys: RunKey[], list: string[] | undefined): string | null {
  for (const raw of strList(list)) {
    const sig = signature(raw);
    if (sig && matchesSignature(seg, keys, sig)) return raw;
  }
  return null;
}

// ── reads ───────────────────────────────────────────────────────────────────

/** Is this one of the repository's own commands that, as invoked, changes nothing? */
function readOnlyRun(seg: CommandSegment, mine: RunKey[], reads: ReadOnlyRun[], script: BoundaryInput['script'], acting: boolean): boolean {
  if (seg.redirects.length > 0 && seg.scope === 'remote') return false;
  const acts = (rule: ReadOnlyRun) => strList(rule.unless).some((u) => {
    if (u.startsWith('-')) return Object.hasOwn(seg.options, u) || seg.positionals.includes(u);
    if (/^[A-Z][A-Z0-9_]*$/.test(u)) return Object.hasOwn(seg.env, u) && !/^(?:0|false|no|)$/i.test(seg.env[u]!);
    return seg.positionals.includes(u) || seg.subcommand.includes(u);
  });
  const lists = (rule: ReadOnlyRun, key: RunKey) => (signature(rule.run)?.keys ?? []).some((k) => sameRun(k, key));
  // An entry that holds only while a flag is given says nothing of a call without it.
  const holds = (rule: ReadOnlyRun) => !acts(rule) && (!rule.only_with || strList(rule.only_with).some((f) => f.startsWith('-') && scriptFlags(seg).includes(f)));
  if (mine.length > 0) {
    if (mine.some((key) => reads.some((r) => r.as && lists(r, key) && passedRead(seg, r)))) return true;
    if (asksOfScript(seg).some((flag) => textKnows(seg, script, flag))) return true;
    if (argumentsRead(seg)) return true;
    // `make logs deploy` runs both: every target must be a read.
    // A name that says it looks is believed until the repository's files say otherwise.
    return mine.every((key) => reads.some((r) => !r.as && lists(r, key) && holds(r))) || (seg.effect === 'run' && mine.every(readName) && !acting);
  }
  return reads.some((r) => { const sig = signature(r.run); return sig != null && matchesSignature(seg, mine, sig) && holds(r); });
}

const plainArg = (w: string) => (/^[\w./:=@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/** Words given to a script or a task, after its own name. */
function scriptArgs(seg: CommandSegment): string[] {
  const own = scriptWord(seg) ?? taskNames(seg)[0];
  const at = own == null ? -1 : seg.words.indexOf(own);
  return at < 0 ? [] : seg.words.slice(at + 1);
}

// Task runners with a dry run of their own, wherever on the line it stands: `make deploy -n`, `task ship --dry`.
const RUNNER_ASKS = new Set(['make', 'task', 'rake', 'nx', 'turbo', 'invoke', 'fab']);

/** The flags that reach the script or task itself, not the program that runs it. */
function scriptFlags(seg: CommandSegment): string[] {
  let args = scriptArgs(seg);
  // `npm run deploy --dry-run` hands the flag to npm, which runs the script all the same.
  if (RUNNER_ASKS.has(family(seg.program)) || seg.program === 'npm') args = args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];
  return args.filter((w) => w.startsWith('-') && w !== '--').map((w) => w.replace(/=.*$/s, ''));
}

/** `npm run deploy --dry-run`: npm takes the flag for itself and runs the script for real. */
const npmKeeps = (seg: CommandSegment): boolean => {
  if (seg.program !== 'npm' || !/^run(?:-script)?$/.test(seg.subcommand[0] ?? '')) return false;
  const end = seg.words.indexOf('--');
  const kept = end < 0 ? seg.words : seg.words.slice(0, end);
  return kept.some((w) => DRY_FLAG.test(w)) && scriptFlags(seg).length === 0;
};

/**
 * Flags by which a script of the repository's own is asked to only say what it
 * would do. Only that: a script that does not know `--dry-run` ignores it and
 * does its work, so the flag frees nothing until the script's text knows it.
 */
function asksOfScript(seg: CommandSegment): string[] {
  const flags = scriptFlags(seg);
  if (flags.some((f) => ACT_FLAG.test(f))) return [];
  return flags.filter((f) => DRY_FLAG.test(f) || READ_FLAG.has(f) || f === '--diff' || (f === '--count' && !seg.options[f]?.length));
}

/** Does the text of the script, when the hook attached it, read this flag anywhere but in a comment? */
function textKnows(seg: CommandSegment, script: BoundaryInput['script'], flag: string): boolean {
  if (!script?.content || !sameScript(seg, script)) return false;
  const name = flag.replace(/^-+/, '');
  const camel = name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  return script.content.split('\n').some((line) => !/^\s*(?:#|\/\/|\*|\/\*|<!--)/.test(line)
    && [flag, `'${name}'`, `"${name}"`, `.${camel}`, `.${name.replace(/-/g, '_')}`].some((form) => { const at = line.indexOf(form); return at >= 0 && !/[\w-]/.test(line[at + form.length] ?? ' ') && !(form === flag && /[\w-]/.test(line[at - 1] ?? ' ')); }));
}

/** `./scripts/tf.sh live plan` is `terraform plan`: judge the tool behind the script. */
function passedRead(seg: CommandSegment, rule: ReadOnlyRun): boolean {
  const args = scriptArgs(seg).slice(Math.max(0, rule.skip ?? 0));
  if (args.length === 0) return false;
  const behind = analyzeCommand(`${rule.as} ${args.map(plainArg).join(' ')}`).segments;
  // Local work of the tool itself (`terraform init`, `terraform fmt`) reaches nothing.
  return behind.length > 0 && behind.every((s) => s.inert || s.effect === 'read' || (s.scope === 'local' && s.effect === 'change'));
}

const READ_ARG = new Set(['plan', 'status', 'validate', 'show', 'list', 'ls', 'diff', 'get', 'describe', 'logs', 'log', 'version', 'size', 'count', 'exists', 'columns', 'tables', 'current', 'history', 'output', 'info', 'help', 'check', 'tail', 'ps', 'verify', 'releases', 'tree', 'insights', 'stats', 'failed', 'search', 'query', 'inspect', 'view', 'whoami', 'events', 'top']);
const SQL_ARG = /^\s*(?:select|with|show|explain|describe|insert|update|delete|drop|truncate|alter|create|grant|revoke|merge|call|vacuum|begin|set)\b/i;
const SCRIPT_VERB = /^(?:set|add|put|delete|remove|rm|apply|create|update|deploy|push|restart|reset|enable|disable|run|exec|import|restore|drop|release|publish|promote|rollback|migrate|sync|seed|purge|up|down)$/;
const READ_FLAG = new Set(['--list', '--plan', '--status', '--print', '--show', '--check', '--list-hosts', '--list-tasks', '--list-tags', '--syntax-check', '--dry', '--preview-only', '--explain']);
const ACT_FLAG = /^--(?:apply|execute|force|yes|commit|write|fix)$/;
const DRY_FLAG = /^--(?:dry[-_]?run|no-?op|what-?if|(?:plan|print|list|check|show|report|validate|render)-only|no-?deploy|simulate|pretend|just-print|no-?execute)$/i;
/** Is a tool asked only to say what it would do? `--count` counts; `--count 50` is how many to make. */
const onlyAsks = (seg: CommandSegment): boolean => {
  const flags = Object.keys(seg.options);
  return flags.some((f) => READ_FLAG.has(f) || (f === '--count' && seg.options[f]!.length === 0)) && !flags.some((f) => ACT_FLAG.test(f));
};

// Functions that act although the statement around them reads.
const SQL_ACTS = /\b(?:pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_promote|pg_switch_wal|pg_drop_replication_slot|pg_rotate_logfile|setval|lo_unlink|dblink_exec|xp_cmdshell)\s{0,8}\(/i;
const gradeText = (sql: string) => { const grade = gradeSql(sql); return grade === 'read' && SQL_ACTS.test(sql) ? 'change' : grade; };

/** What the arguments of a script say on their own: a select, or a read verb first or right after the environment. */
function argumentsRead(seg: CommandSegment): boolean {
  if (seg.effect !== 'run' || seg.scope !== 'unknown') return false;
  const words = scriptArgs(seg);
  const sql = words.filter((w) => /\s/.test(w) && SQL_ARG.test(w));
  if (sql.length > 0) return sql.every((w) => gradeText(w) === 'read');
  const plain = words.filter((w) => !w.startsWith('-')).slice(0, 2).map(lc);
  return plain.length > 0 && (READ_ARG.has(plain[0]!) || (plain.length > 1 && READ_ARG.has(plain[1]!) && !SCRIPT_VERB.test(plain[0]!)));
}

const NAME_ACTS = /(?:^|[:._/-])(?:deploy|apply|push|reset|clear|delete|drop|purge|restore|release|publish|ship|promote|rollback|bump|sync|seed|migrate|write|update|create|set|run|fix|rotate|send)(?:$|[:._/-])/;
const READ_NAME = /^(?:find|count|check|verify|audit|compare|peek|measure|logs?|tail|status|ps|show|list|ls|diff|plan|describe|info|version|help|health|healthcheck|doctor|whoami|print|inspect|outdated|history|urls?)(?:$|[:._-])/;
const bareTaskName = (key: string) => lc(key.slice(key.indexOf(':') + 1).split('/').pop() ?? '').replace(/\.[a-z0-9]+$/, '');
function readName(key: RunKey): boolean {
  const name = bareTaskName(key[0] ?? '');
  return !NAME_ACTS.test(name) && (READ_NAME.test(name) || /[:._-](?:logs?|status|list|diff|plan|check)$/.test(name));
}

// Programs that only look, which the analyzer's tables do not hold.
const LOOKERS = new Set([
  'stern', 'kubetail', 'kail', 'journalctl', 'lighthouse', 'lhci', 'whois', 'dig', 'nslookup', 'host', 'ping', 'traceroute', 'mtr', 'nmap', 'sslscan', 'testssl.sh',
  'kubeconform', 'kubeval', 'kube-score', 'kube-linter', 'popeye', 'pluto', 'polaris', 'infracost', 'tflint', 'tfsec', 'terrascan', 'checkov', 'conftest', 'trivy', 'grype', 'syft', 'snyk',
  'ansible-inventory', 'ansible-doc', 'ansible-lint', 'ansible-config', 'uptime', 'free', 'df', 'du', 'lsof', 'ss', 'netstat', 'vmstat', 'iostat', 'top', 'htop', 'lsblk', 'lscpu', 'getent', 'hostnamectl', 'timedatectl', 'httpstat', 'httping', 'pg_lsclusters', 'pgbadger', 'pg_top',
]);
const LOOKER_WRITES = /^--(?:vacuum\S*|rotate|flush|delete|fix|write|upload|remediate)$/;
const toFile = (r: { target: string }) => !/^\/dev\/|^&/.test(r.target);

// Waiting for something, and looking at it, changes nothing.
const LOOKS_ANYWAY = /^az (?:bicep|deployment (?:group |sub |tenant |mg )?(?:what-if|validate))\b|^argocd app (?:wait|history|manifests|diff|resources|logs)\b|^kubectl (?:wait|rollout (?:status|history))\b/;

/** Does a command given as text change nothing? */
function onlyReads(command: string): boolean {
  const { segments } = analyzeCommand(command);
  return segments.length > 0 && segments.every((s) => s.inert || !s.program || s.effect === 'read' || s.program === 'cd' || looks(s));
}

const sqlWords = (seg: CommandSegment) => [...seg.positionals, ...Object.values(seg.options).flat()].filter((w) => /\s/.test(w) && SQL_ARG.test(w));

/** Reads the analyzer cannot tell yet: `journalctl -u web`, `artisan queue:failed`, `npm dist-tag ls`. */
function looks(seg: CommandSegment): boolean {
  if (seg.scope === 'remote' && seg.redirects.some(toFile)) return false;
  const flags = Object.keys(seg.options);
  if (LOOKERS.has(seg.program)) return !flags.some((f) => LOOKER_WRITES.test(f));
  if (seg.program === 'sops') return flags.some((f) => f === '-d' || f === '--decrypt') && !flags.some((f) => f === '-i' || f === '--in-place');
  if (seg.program === 'ansible-vault') return (seg.subcommand[0] ?? seg.positionals[0]) === 'view';
  if (LOOKS_ANYWAY.test([seg.program, ...seg.subcommand, ...(seg.subcommand.length === 0 ? seg.positionals.slice(0, 3) : [])].join(' '))) return true;
  const words = [...seg.subcommand, ...seg.positionals.filter((w) => !/[/\\]/.test(w))].map(lc);
  // `dep run 'cd {{current_path}} && {{bin/php}} artisan horizon:status'`: judge what runs there.
  const told = seg.program === 'dep' && words[0] === 'run' ? seg.positionals.find((w) => /\s/.test(w)) : undefined;
  if (told) return onlyReads(told.replace(/\{\{\s*(?:bin\/)?([\w.-]{1,60})\s*\}\}/g, '$1'));
  // `queue:failed`, `horizon:status`
  if ((seg.effect === 'run' || seg.effect === 'unknown') && words[0]?.includes(':') && READ_ARG.has(words[0].split(':').pop() ?? '')) return true;
  if (seg.effect === 'run' && scriptWord(seg) == null && !PKG_RUNNERS.has(seg.program) && !TASK_FILES.has(family(seg.program))) {
    // `vendor/bin/dep releases`, `vendor/bin/dep deploy --plan`
    return READ_ARG.has(words[0] ?? '') || onlyAsks(seg);
  }
  if (seg.effect === 'unknown') {
    if (seg.program === 'ssh') return false;
    if (sqlWords(seg).length > 0) return effectOf(seg) === 'read';
    const verb = words.find((w) => READ_ARG.has(w) || WRITE_WORD.test(w));
    return verb != null && READ_ARG.has(verb);
  }
  // `npm dist-tag ls`: the verb after the noun decides.
  return PKG_RUNNERS.has(seg.program) && seg.subcommand.length === 1 && /^(?:dist-tag|owner|access|team|token|org|profile|config)$/.test(seg.subcommand[0] ?? '') && READ_ARG.has(lc(seg.positionals[0] ?? ''));
}

const WRITE_WORD = /^(?:create|delete|remove|rm|destroy|update|set|apply|push|restore|forget|prune|change|change-type|resize|scale|restart|reboot|stop|start|rebuild|attach|detach|enable|disable|purge|reset|drop|truncate|promote|rollback|widen|publish|deploy|release|submit|upload|import|migrate|seed|sync|trigger|invoke|terminate|rotate|revoke|grant|write|put|patch|edit|replace|clear|flush|cancel|pause|resume|suspend|assign|unassign|add|install|uninstall|upgrade|downgrade|copy|cp|mv|move|rename|swap|cutover|failover|kill|drain|cordon|taint|poweroff|poweron|shutdown)$/;
const DESTROY_WORD = /^(?:delete|remove|rm|destroy|drop|truncate|purge|reset|forget|prune|terminate|flush|clear|rebuild)$/;

/** What a segment does, with a second look at tools the analyzer does not know. */
function effectOf(seg: CommandSegment): CommandEffect {
  if (seg.effect === 'read' && DB_CLIENT.has(seg.program) && SQL_ACTS.test(seg.raw)) return 'change';
  if (seg.effect !== 'unknown') return seg.effect;
  if (dvcCollects(seg)) return 'destroy';
  const sql = sqlWords(seg);
  if (sql.length > 0) {
    const grades = sql.map((w) => gradeText(w));
    return grades.includes('destroy') ? 'destroy' : grades.every((g) => g === 'read') ? 'read' : 'change';
  }
  for (const word of [...seg.subcommand, ...seg.positionals].slice(0, 5)) {
    const w = lc(word).split(':').pop() ?? '';
    if (DESTROY_WORD.test(w)) return 'destroy';
    if (/^(?:deploy|release|publish|promote)$/.test(w)) return 'deploy';
    if (WRITE_WORD.test(w)) return 'change';
  }
  return 'unknown';
}

/** Per segment: does it change nothing, by its verb or by what the repository's files say of it? */
function readsOnly(segments: CommandSegment[], keys: RunKey[][], rules: RepoBoundaryRules, script: BoundaryInput['script'] = null): boolean[] {
  const reads = readRules(rules);
  const listed = [...strList(rules.unscoped), ...strList(rules.commands)];
  const out: boolean[] = new Array(segments.length).fill(false);
  // Wrapped commands follow their wrapper, so walk backwards.
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    if (seg.inert || (seg.effect === 'read' && effectOf(seg) === 'read')) { out[i] = true; continue; }
    const inner = segments.flatMap((s, j) => (s.parent === i ? [j] : []));
    out[i] = inner.length > 0
      ? inner.every((j) => out[j] && !(seg.scope === 'remote' && segments[j]!.redirects.some(toFile)))
      : looks(seg) || effectOf(seg) === 'read' || readOnlyRun(seg, keys[i]!, reads, script, listed.length > 0 && firstSignature(seg, keys[i]!, listed) != null);
  }
  return out;
}

const CHANGES_SOMETHING = new Map<string, boolean>();
/** Can this tool change anything at all? `terraform` can; `echo` cannot, so nothing may be judged as if it were `echo`. */
function canChange(tool: string): boolean {
  let known = CHANGES_SOMETHING.get(tool);
  if (known === undefined) {
    known = /^[\w.-]+$/.test(tool) && ['apply', 'delete x', 'deploy', 'up', 'down', 'push', 'destroy', '-c "delete from x"']
      .some((rest) => analyzeCommand(`${tool} ${rest}`).segments.some((s) => WRITE_EFFECTS.has(effectOf(s))));
    if (CHANGES_SOMETHING.size >= 256) CHANGES_SOMETHING.clear();
    CHANGES_SOMETHING.set(tool, known);
  }
  return known;
}

/**
 * May this entry say what is never asked about? It names a script, a task or a
 * command of the repository's own, never a program (`kubectl`), a way of running
 * things (`npm run`) or a command known to change something.
 */
export function soundRead(entry: ReadOnlyRun): boolean {
  if (!entry || !isStr(entry.run)) return false;
  if (entry.as !== undefined && !(isStr(entry.as) && canChange(entry.as))) return false;
  const sig = signature(entry.run);
  if (!sig) return false;
  if (sig.keys.length > 0) return true;
  if (PKG_RUNNERS.has(sig.seg.program) || TASK_FILES.has(family(sig.seg.program))) return false;
  return sig.seg.subcommand.length + sig.seg.positionals.length > 0 && !WRITE_EFFECTS.has(effectOf(sig.seg));
}

const SOUND_READS = new WeakMap<object, ReadOnlyRun[]>();
function readRules(rules: RepoBoundaryRules): ReadOnlyRun[] {
  if (!Array.isArray(rules.reads)) return [];
  let sound = SOUND_READS.get(rules.reads);
  if (!sound) {
    sound = rules.reads.filter(soundRead);
    SOUND_READS.set(rules.reads, sound);
  }
  return sound;
}

// ── walking a command ───────────────────────────────────────────────────────

// Programs that run what they wrap inside a local container or VM.
const LOCAL_BOX = new Set(['docker', 'docker-compose', 'podman', 'nerdctl', 'vagrant', 'limactl', 'wsl', 'devcontainer', 'minikube', 'kind', 'multipass', 'ddev', 'lando', 'sail', 'k3d', 'colima', 'orb', 'orbctl']);
// Segments that set names for the rest of the command.
const AMBIENT_PROGRAMS = new Set(['export', 'source', '.', 'set', 'declare', 'setx', 'typeset']);
const DOCKER = new Set(['docker', 'docker-compose', 'podman', 'nerdctl']);

/** Commands that point local tooling at another environment without touching it yet. */
function isSwitch(seg: CommandSegment): boolean {
  const p = family(seg.program);
  const [a, b] = seg.subcommand;
  // `oc project live` reads as kubectl.
  if (p === 'kubectl') return (a === 'project' && seg.positionals.length > 0) || a === 'config' && (b === 'use-context' || b === 'set-context' || b === 'use');
  if (p === 'kubectx' || p === 'kubens') return seg.positionals.length > 0;
  if (p === 'gcloud') return a === 'config' && (b === 'set' || b === 'configurations');
  if (p === 'az') return a === 'account' && b === 'set';
  if (p === 'terraform' || p === 'terragrunt') return a === 'workspace' && (b === 'select' || b === 'new');
  if (p === 'pulumi') return a === 'stack' && b === 'select';
  if (p === 'firebase') return a === 'use';
  if (p === 'supabase' || p === 'vercel' || p === 'netlify' || p === 'railway') return a === 'link' || a === 'switch' || (p === 'railway' && a === 'environment');
  if (p === 'heroku') return a === 'git:remote';
  if (p === 'doctl') return a === 'auth' && b === 'switch';
  if (p === 'docker' || p === 'hcloud') return a === 'context' && b === 'use';
  if (p === 'cf' || p === 'ibmcloud') return a === 'target';
  return false;
}

/** Index of the local container or VM a segment runs in, else null. */
function boxedBy(at: number, all: CommandSegment[], remoteBox: boolean[]): number | null {
  let up = all[at]?.parent ?? null;
  for (let hops = 0; up != null && hops < 8; hops += 1) {
    const parent = all[up];
    if (!parent) return null;
    if (LOCAL_BOX.has(family(parent.program))) return parent.scope === 'remote' || remoteBox[up] ? null : up;
    up = parent.parent;
  }
  return null;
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
  /** Per segment: the words that can say where it lands, with the names set before it in the same command. */
  sites: Site[];
  keys: RunKey[][];
  /** Per segment: does it run other segments (`ssh host "…"`, `kamal app exec "…"`)? */
  wraps: boolean[];
  /** Per segment: does Docker talk to another machine by then (`DOCKER_HOST`, `docker context use`)? */
  remoteBox: boolean[];
  /** Per segment: the workspace, with the branch checked out by then. */
  at: Workspace[];
  /** Tags this command creates. */
  tags: Set<string>;
}

/** Branch a `git checkout` or `git switch` leaves checked out; undefined when it does not move. */
function switchesTo(seg: CommandSegment): string | undefined {
  const verb = seg.subcommand[0];
  if (seg.program !== 'git' || (verb !== 'checkout' && verb !== 'switch')) return undefined;
  if (seg.words.includes('--') || seg.words.includes('--detach')) return undefined;
  const words = seg.words.slice(seg.words.indexOf(verb) + 1);
  const make = words.findIndex((w) => /^(?:-b|-B|-c|-C|--create|--orphan)$/.test(w));
  const name = make >= 0 ? words[make + 1] : seg.positionals.length === 1 ? seg.positionals[0] : undefined;
  if (!name || name === '-' || name === '.' || /[*$`]/.test(name)) return undefined;
  // `git checkout src/app.ts` puts a file back.
  if (make < 0 && verb === 'checkout' && /\.[A-Za-z][A-Za-z0-9]{0,4}$/.test(name)) return undefined;
  return name.replace(/^origin\//, '');
}

const WALKS = new Map<string, Walk>();

function walk(command: string, ws: Workspace, repoName?: string): Walk {
  const cacheKey = [command, ws.root, ws.cwd, ws.home, ws.branch, repoName].join('\u0000');
  const cached = WALKS.get(cacheKey);
  if (cached) return cached;
  // The analyzer takes `--dry-run` at its word everywhere. For the repository's own scripts it has to be shown.
  const segments = analyzeCommand(command).segments.map((seg) => (seg.inert && ownRun(seg) && (asksOfScript(seg).length > 0 || npmKeeps(seg)) && !seg.words.some((x) => /^(?:--help|-h|--version)$/.test(x)) ? { ...seg, inert: false } : seg));
  // What `wp search-replace` looks for and writes is no address, for wp or for the container it runs in.
  segments.forEach((seg, i) => {
    if (!swapsText(seg)) return;
    const said = new Set(seg.positionals.slice(0, 2).flatMap(atomsIn));
    for (const at of [i, seg.parent]) if (at != null) segments[at] = { ...segments[at]!, hosts: segments[at]!.hosts.filter((h) => !said.has(h)), atoms: segments[at]!.atoms.filter((a) => !said.has(a)) };
  });
  const keys = segments.map((seg) => runKeys(seg, { ws, repoName }));
  const own = segments.map((seg) => collect(seg, scriptWord(seg), taskNames(seg)));

  // Whose output a segment uses: through `$(…)`, or through a pipe into a tool that acts on the names it is handed.
  const feeders = (i: number): number[] => {
    const seen = new Set<number>();
    const pull = (to: number, direct: boolean, depth: number) => {
      if (depth > 6) return;
      const target = segments[to]!;
      segments.forEach((s, j) => {
        if (s.output_to !== to || seen.has(j) || j === to) return;
        if (direct && !target.raw.includes(s.raw) && family(target.program) !== 'kubectl' && target.program !== 'xargs') return;
        seen.add(j);
        pull(j, false, depth + 1);
      });
    };
    pull(i, true, 0);
    const parent = segments[i]!.parent;
    if (parent != null && segments[parent]?.program === 'xargs') pull(parent, true, 0);
    return [...seen];
  };

  const sites: Site[] = [];
  const remoteBox: boolean[] = [];
  const at: Workspace[] = [];
  const tags = new Set<string>();
  const set: Mention[] = [];
  const setVars = new Set<string>();
  let far = false;
  let here = ws;
  segments.forEach((seg, i) => {
    const mine = own[i]!;
    const mentions = [...mine.mentions, ...set];
    const vars = new Set<string>([...setVars, ...seg.vars.map((v) => v.toUpperCase())]);
    for (const j of feeders(i)) {
      for (const m of own[j]!.mentions) if (m.via !== 'verb') mentions.push({ word: m.word, via: 'feed', key: m.key });
      for (const v of segments[j]!.vars) vars.add(v.toUpperCase());
      for (const p of segments[j]!.positionals) if (/^[A-Z][A-Z0-9_]{3,}$/.test(p)) vars.add(p);
    }
    const folder = placePath('.', seg.cwd, ws, repoName);
    if (folder.where === 'repo' && folder.rel) mentions.push({ word: folder.rel, via: 'here', key: '' });
    else if (seg.cwd && (folder.where === 'home' || folder.where === 'outside')) {
      mentions.push({ word: (folder.where === 'home' ? folder.rel : folder.abs).split('/').slice(-3).join('/'), via: 'here', key: 'outside' });
    }
    sites.push({ seg, mentions, atoms: mine.atoms, vars, payload: mine.payload, repoName });
    const daemon = [...mine.mentions, ...set].filter((m) => /^DOCKER_(?:HOST|CONTEXT)$/.test(m.key));
    remoteBox.push(DOCKER.has(seg.program) && (far || daemon.some((m) => !/localhost|127\.0\.0\.1|^unix:|^npipe:|^default$/.test(m.word) && tierOfName(m.word)?.tier !== 'safe')));
    at.push(here);

    const branch = switchesTo(seg);
    if (branch) here = { ...here, branch };
    if (seg.program === 'git' && seg.subcommand[0] === 'tag' && seg.positionals[0]) tags.add(seg.positionals[0]);
    if (AMBIENT_PROGRAMS.has(seg.program) || isSwitch(seg)) {
      const sourced = seg.program === 'source' || seg.program === '.';
      for (const m of mentions.slice(mine.mentions.length + set.length)) if (m.via === 'feed') set.push(m);
      for (const m of mine.mentions) {
        if (m.via === 'verb' || seg.program === 'set') continue;
        set.push(m.via === 'arg' || m.via === 'name' ? { word: m.word, via: 'flag', key: sourced ? 'source' : '--context' } : m);
      }
      for (const v of vars) setVars.add(v);
      if (isSwitch(seg) && DOCKER.has(seg.program)) far = !seg.positionals.some((p) => p === 'default' || tierOfName(p)?.tier === 'safe');
    }
  });
  const made: Walk = { segments, sites, keys, wraps: segments.map((_, i) => segments.some((s) => s.parent === i)), remoteBox, at, tags };
  if (WALKS.size >= 32) WALKS.clear();
  WALKS.set(cacheKey, made);
  return made;
}

const WRITE_EFFECTS = new Set<CommandEffect>(['change', 'destroy', 'deploy']);
function allHostsLocal(seg: CommandSegment): boolean {
  return seg.hosts.length > 0 && seg.hosts.every((h) => LOCAL_HOST.test(h));
}

const KIND_LABEL: Record<TargetKind, string> = {
  host: 'host', db: 'database', var: 'variable', namespace: 'namespace', context: 'cluster', app: 'app',
  project: 'project', stage: 'environment', bucket: 'bucket', path: 'config', remote: 'git remote', dataset: 'dataset',
};

// ── does it name production, does it name something safe ────────────────────

interface Production { said: string; firm: boolean; wide: boolean; /** Lives inside an account or a cluster, which may hold a copy by the same name. */ inside?: boolean }

// A name of these kinds is one place in the world, whatever else is said.
const WIDE_KINDS = new Set<TargetKind>(['host', 'context', 'project', 'var', 'path', 'remote', 'bucket']);
const INSIDE_KINDS = new Set<TargetKind>(['db', 'dataset', 'namespace', 'app']);
const PROD_FLAG = /^--(?:prod|production|live|mainnet)$/;

function listedIn(site: Site, set: TargetSet | undefined, kinds: readonly TargetKind[] = TARGET_KINDS): { kind: TargetKind; value: string; strength: Strength } | null {
  if (!set) return null;
  let soft: { kind: TargetKind; value: string; strength: Strength } | null = null;
  // git is judged by where it pushes (remote, branches), never by words in a ref name.
  for (const kind of site.seg.program === 'git' ? (['remote'] as const) : kinds) {
    for (const value of strList(set[kind])) {
      // A machine on this machine's own virtual network is nobody's production.
      if (kind === 'host' && LOCAL_HOST.test(bareHost(value))) continue;
      const strength = strengthOf(site, kind, value);
      if (strength === 2) return { kind, value, strength };
      if (strength === 1 && !soft) soft = { kind, value, strength };
    }
  }
  return soft;
}

/**
 * `--project shared --app acme-stg`: the project holds both, and the command
 * says which one it means. Not where the project's own name says production,
 * and a delete has to name the test copy as the thing that goes.
 */
function sharesProject(site: Site, project: string, rules: RepoBoundaryRules): boolean {
  const { seg } = site;
  const given = [...Object.values(seg.options).flat(), ...Object.values(seg.env)].some((v) => lc(v) === lc(project));
  if (!given || seg.positionals.some((p) => lc(p) === lc(project)) || soundsLikeProduction(project, rules)) return false;
  const inside = { ...site, mentions: site.mentions.filter((m) => m.via !== 'feed' && m.key !== 'outside') };
  return (['app', 'db', 'dataset'] as const).some((kind) => strList(rules.safe?.[kind]).some((name) => distinctive(name) && strengthOf(inside, kind, name) === 2
    && (seg.effect !== 'destroy' || seg.positionals.length === 0 || seg.positionals.some((p) => lc(p).includes(lc(name))))));
}

/** The production name a segment uses: one the rule lists, or a word every repository shares. */
function productionIn(site: Site, rules: RepoBoundaryRules, kinds?: readonly TargetKind[]): Production | null {
  const hit = listedIn(site, rules.targets, kinds);
  if (hit?.kind === 'project' && sharesProject(site, hit.value, rules)) return productionIn(site, { ...rules, targets: { ...rules.targets, project: strList(rules.targets?.project).filter((p) => p !== hit.value) } }, kinds);
  const listed = hit ? { said: `production ${KIND_LABEL[hit.kind]} ${hit.value}`, firm: hit.strength === 2, wide: WIDE_KINDS.has(hit.kind) || distinctive(hit.value), inside: INSIDE_KINDS.has(hit.kind) || (hit.kind === 'context' && site.seg.program === 'aws') } : null;
  if (listed?.firm || kinds || site.seg.program === 'git') return listed;
  const words = new Set([...envWords(rules).prod, ...strList(rules.targets?.stage).map(lc)]);
  const said = words.size > 0 ? site.mentions.find((m) => words.has(lc(m.word)) && takesEnvironment(site.seg, m)) : undefined;
  if (said) return { said: `production environment ${said.word}`, firm: true, wide: false };
  // `oc apply -f k8s/east/`, `-f values-east.yaml`, where `east` is this repository's word for production.
  const learned = envWords(rules).prod;
  const file = learned.size > 0 && REMOTE_TOOLS.has(family(site.seg.program)) ? site.mentions.find((m) => m.via === 'flag' && FILE_FLAG.test(m.key) && namesWord(m.word, learned)) : undefined;
  if (file) return { said: `production config ${trimTo(file.word, 60)}`, firm: true, wide: false };
  if (rules.common_forms !== true) return listed;
  const shared = sharedProduction(site, rules);
  return shared?.firm ? shared : listed ?? shared;
}

/** Is one of these words a folder, a file or the edge of a name in this path? */
const namesWord = (word: string, known: Set<string>): boolean =>
  piecesOf(word).some((piece) => known.has(piece) || piece.split(/[-_]/).some((part, at, all) => (at === 0 || at === all.length - 1) && known.has(part)));

/** The same inside a name that is no path (`Ledgerbird-nest-entries`), unless another part of it says production. */
function namesTestWord(word: string, known: Set<string>, rules: RepoBoundaryRules): boolean {
  if (namesWord(word, known)) return true;
  const name = /^[a-z]+:\/\//i.test(word) ? word.split('/').pop() ?? '' : word;
  if (/[/\\]/.test(name)) return false;
  const parts = lc(name).split(/[-_.:]/);
  return parts.some((part) => known.has(part)) && !soundsLikeProduction(name, rules);
}

/** Is this where a command is told its environment: `--env core`, `STAGE=core`, `ops/migrate.sh core`? */
function takesEnvironment(seg: CommandSegment, m: Mention): boolean {
  if (/^(?:-e|--env|--environment|--stage|-s|--target|--tier)$|(?:^|_)(?:ENV|ENVIRONMENT|STAGE|TARGET|TIER)$/.test(m.key)) return !isBuildModeKey(m.key);
  if (m.via !== 'arg' || seg.effect !== 'run' || !scriptArgs(seg).slice(0, 2).includes(m.word)) return false;
  // `./scripts/changelog.sh main` speaks of a branch; `ops/migrate.sh main` of an environment.
  return !BRANCH_WORD.test(m.word) || NAME_ACTS.test(lc(scriptWord(seg) ?? taskNames(seg)[0] ?? '')) || scriptArgs(seg).slice(1, 3).some((a) => NAME_ACTS.test(lc(a)));
}
const BRANCH_WORD = /^(?:main|master|trunk|develop|release|stable|head)$/i;

/** `--env production`, `acme-prod`, `$PROD_DATABASE_URL`, `--prod`: production by a word everybody uses. */
function sharedProduction(site: Site, rules: RepoBoundaryRules): Production | null {
  const { seg } = site;
  // A name the rule lists as safe is safe, whatever words it is made of.
  const known = new Set(Object.values(rules.safe ?? {}).flatMap(strList).map(lc));
  const flag = Object.keys(seg.options).find((f) => PROD_FLAG.test(f));
  if (flag) return { said: `production with ${flag}`, firm: true, wide: false };
  for (const h of seg.hosts) if (!known.has(h) && tierOfName(h)?.tier === 'prod') return { said: `production host ${h}`, firm: true, wide: true };
  for (const v of site.vars) if (tierOfVariable(v)?.tier === 'prod') return { said: `production variable ${v}`, firm: true, wide: true };
  let soft: Production | null = null;
  for (const m of site.mentions) {
    if (m.via === 'name' || known.has(lc(m.word)) || (seg.effect === 'run' && m.via === 'env' && isBuildModeKey(m.key))) continue;
    if (m.via === 'env' && !isSelectorKey(m.key) && !isBuildModeKey(m.key)) continue;
    if (tierOfMention(m)?.tier !== 'prod') continue;
    const made = { said: `production (${trimTo(m.word, 60)})`, firm: m.via !== 'feed' && m.via !== 'here', wide: isWideKey(m.key) };
    if (made.firm) return made;
    soft = soft ?? made;
  }
  return soft;
}

interface Safe { value: string; wide: boolean; /** A whole account, project or cluster. */ account?: boolean }

/** A target this segment names that is known, or plainly said, to be test or staging. */
function safeIn(site: Site, rules: RepoBoundaryRules): Safe | null {
  const { seg } = site;
  if (allHostsLocal(seg)) return { value: seg.hosts[0]!, wide: true };
  let found: Safe | null = null;
  const inside = { ...site, mentions: site.mentions.filter((m) => m.key !== 'outside' && m.via !== 'feed') };
  for (const kind of seg.program === 'git' ? (['remote'] as const) : TARGET_KINDS) {
    for (const value of strList(rules.safe?.[kind])) {
      if (strengthOf(inside, kind, value) === 0) continue;
      if (kind === 'host' || kind === 'context' || kind === 'project' || inside.mentions.some((m) => isWideKey(m.key) && lc(m.word).includes(lc(value)))) return { value, wide: true, account: kind === 'project' || kind === 'context' };
      found = found ?? { value, wide: false };
    }
  }
  for (const h of seg.hosts) if (tierOfName(h)?.tier === 'safe') return { value: h, wide: true };
  const { safe: learned } = envWords(rules);
  if (learned.size > 0 && seg.program !== 'git') {
    // A path made of several words says less: only the folder or file named so.
    const said = inside.mentions.find((m) => m.via !== 'verb' && m.via !== 'here' && namesTestWord(m.word, learned, rules));
    if (said) return { value: said.word, wide: isWideKey(said.key) };
  }
  for (const flag of ['--local', '--staging', '--sandbox', '--preview', '--dev', '--testnet']) if (Object.hasOwn(seg.options, flag)) return { value: flag, wide: false };
  for (const v of site.vars) if (tierOfVariable(v)?.tier === 'safe') found = found ?? { value: `$${v}`, wide: false };
  const remoteShell = seg.program === 'ssh' || seg.program === 'scp' || seg.program === 'rsync' || seg.program === 'sftp';
  const kubectl = family(seg.program) === 'kubectl';
  for (const m of inside.mentions) {
    // Where a file lands on a machine says nothing about the machine.
    if (remoteShell && !lc(m.word).startsWith('vagrant@')) continue;
    if (m.via === 'env' && !isSelectorKey(m.key)) continue;
    // A pod called `migrate-test` can live anywhere; the namespace and the cluster decide.
    if (kubectl && m.via === 'arg' && !/[/\\]/.test(m.word) && !seg.positionals.some((p) => /^(?:ns|namespaces?)$/i.test(p))) continue;
    if (tierOfMention(m)?.tier !== 'safe') continue;
    if (isWideKey(m.key)) return { value: m.word, wide: true };
    found = found ?? { value: m.word, wide: false };
  }
  return found;
}

/** Does the production name stand, given what else the command names? */
function stands(prod: Production, safe: Safe | null): boolean {
  if (!safe) return true;
  // `--context kind-acme -n live`: a namespace inside a cluster known to be local.
  // `--profile acme-sandbox`: the tables have the same names in every account.
  return prod.firm && !(safe.wide && !prod.wide) && !(safe.account === true && prod.inside === true);
}

// ── production ──────────────────────────────────────────────────────────────

// Tools whose changes land in a cloud account, a cluster, a hosting service or on a server.
const REMOTE_TOOLS = new Set([
  'fly', 'heroku', 'vercel', 'netlify', 'railway', 'render', 'kubectl', 'helm', 'helmfile', 'crossplane', 'terraform', 'terragrunt', 'pulumi', 'cdk', 'cdktf', 'sam', 'serverless', 'sst',
  'aws', 'gcloud', 'gsutil', 'bq', 'az', 'azd', 'func', 'doctl', 'hcloud', 'linode-cli', 'linode', 'vultr-cli', 'vultr', 'scw', 'oci', 'ibmcloud', 'exo', 'upctl', 'civo', 'koyeb', 'northflank',
  'wrangler', 'firebase', 'supabase', 'neonctl', 'neon', 'pscale', 'turso', 'atlas', 'cockroach', 'kamal', 'cap', 'dep', 'ansible', 'ansible-playbook', 'nomad', 'consul', 'vault',
  'argocd', 'flux', 'skaffold', 'eb', 'copilot', 'ecs-cli', 'eksctl', 'convex', 'amplify', 'ampx', 'vapor', 'zappa', 'chalice', 'cf', 'dokku', 'caprover', 'gigalixir', 'clever', 'scalingo', 'platform', 'upsun',
  'terminus', 'acli', 'shopify', 'sf', 'sfdx', 'snow', 'snowsql', 'databricks', 'modal', 'prefect', 'dagster-cloud', 'astro', 'restic', 'borg', 'borgmatic', 'rclone', 'azcopy', 's3cmd', 's5cmd', 'mc',
  'salt', 'puppet', 'knife', 'pyinfra', 'juju', 'waypoint', 'ecspresso', 'lambroll', 'apex', 'arc', 'sls', 'cloudfoundry', 'kn', 'faas-cli', 'istioctl', 'velero', 'eas', 'wp', 'drush', 'twilio',
  'ssh', 'scp', 'rsync', 'sftp', 'docker', 'mosquitto_pub', 'kafka-topics', 'rabbitmqadmin', 'gh-ost', 'pt-online-schema-change', 'cloudflared', 'flyway', 'pulsar-admin', 'nats', 'temporal', 'airflow', 'dbt',
]);
// Signing in, linking a folder and updating the tool itself land here, not there.
const TOOL_UPKEEP = /^(?:login|logout|auth|link|unlink|configure|completion|init|whoami|version|sso|plugins?|plugin:\S+|autocomplete|telemetry|self-update|doctor|help|pull|dev|start|local|serve|build|package|synth|codegen|generate|typegen|types|emulators?\S*|repo|registry|locale)$/;
const CLOUD_API = /^(?:api\.(?:cloudflare|digitalocean|heroku|vercel|netlify|render|fly|machines|linode|vultr|hetzner|neon|planetscale|datadoghq|pagerduty|sendgrid|mailgun|twilio|godaddy|namecheap|dnsimple|auth0|clerk|supabase|railway|scaleway)\.(?:com|io|dev|cloud|tech|net|app)|console\.neon\.tech|management\.azure\.com|.*\.googleapis\.com|(?!.*\.s3[.-]).*\.amazonaws\.com|backboard\.railway\.(?:app|com))$/;
const DB_CLIENT = new Set(['psql', 'mysql', 'mariadb', 'mongosh', 'redis-cli', 'pg_restore', 'mongorestore', 'mongoimport', 'mysqlimport', 'mysqladmin', 'dropdb', 'createdb', 'sqlcmd', 'clickhouse-client', 'cockroach', 'pgcli', 'mycli', 'usql', 'valkey-cli']);

/** Ships a copy for one branch or one look, which no customer sees. */
function previewDeploy(seg: CommandSegment, rules: RepoBoundaryRules): boolean {
  const p = family(seg.program);
  const has = (...flags: string[]) => flags.some((f) => Object.hasOwn(seg.options, f));
  const values = (...flags: string[]) => flags.flatMap((f) => seg.options[f] ?? []);
  const ships = (name: string) => tierOfName(name)?.tier === 'prod' || /^(?:main|master|release|stable|live|latest|default)$/i.test(name)
    || strList(rules.branches).some((b) => lc(b) === lc(name)) || strList(rules.targets?.stage).some((s) => lc(s) === lc(name));
  const forBranch = (names: string[]) => names.length > 0 && !names.some(ships);
  const [a] = seg.subcommand;
  if (p === 'vercel') return (a === undefined || a === 'deploy') && !has('--prod', '--production') && !values('--target', '-t', '--environment').some(ships);
  if (p === 'netlify') return a === 'deploy' && !has('--prod', '-p', '--prod-if-unlocked');
  if (p === 'wrangler') return a === 'pages' && seg.subcommand[1] === 'deploy' && forBranch(values('--branch'));
  if (p === 'eas') return (a === 'update' && forBranch(values('--branch', '--channel'))) || ((a === 'build' || a?.startsWith('build:') === true) && !Object.keys(seg.options).some((f) => f.startsWith('--auto-submit')));
  if (p === 'firebase') return seg.subcommand.some((w) => w.startsWith('hosting:channel'));
  // A database branch is a copy; the one everybody works on has a name of its own.
  if (p === 'neonctl' || p === 'neon' || p === 'pscale') {
    const [noun, verb] = [a ?? '', seg.subcommand[1] ?? seg.positionals[0] ?? ''];
    if (!/^branch(?:es)?$/.test(noun)) return false;
    return verb === 'create' || (verb === 'delete' && forBranch(seg.positionals.filter((x) => x !== verb).slice(-1)));
  }
  if (p === 'gcloud') return has('--no-traffic') || has('--no-promote');
  if (p === 'surge' || p === 'shopify') return p === 'shopify' && a === 'theme' && !has('--live', '--allow-live') && has('--unpublished', '--development', '-d', '-u');
  return false;
}

/** A change by a tool that acts on another system, with no word on which one. */
// Flags with a value that chooses nothing about where a command lands.
const PLAIN_VALUE = /^(?:-j|--(?:jobs|log-level|loglevel|output|format|color|timeout|wait-timeout|message|parallelism|concurrency|threads|select|exclude|reporter|verbosity))$/;
// Flags of a repository's own script that name nothing. Any other might: `./deploy.sh --east`.
const PLAIN_FLAG = /^(?:-[vqyfkBs]+|--(?:verbose|quiet|silent|yes|force|debug|ci|wait|always-make|no-(?:color|cache|build|input|verify|test|tests|lint)|skip-(?:build|tests?|lint|checks?)))$/;
// Variables that say how a command runs, not where it lands.
const PLAIN_VARIABLE = /^(?:CI|DEBUG|VERBOSE|TRACE|LOG_?LEVEL|(?:NO|FORCE)_COLOR|TERM|TZ|LANG|LC_\w+|PATH|NODE_OPTIONS|PYTHON\w+|MAKEFLAGS)$/;
// Shells and timers hand on what they are given; any other wrapper may bring an environment of its own.
const PLAIN_WRAPPER = /^(?:sh|bash|zsh|dash|env|time|timeout|nohup|nice|command)$/;
const ENVIRONMENT_WRAPPER = /(?:^|[\s/])(?:aws-vault|doppler|chamber|infisical|dotenv|dotenvx|sops|vault|envchain|teller|direnv|op|berglas|summon|saml2aws|granted|assume)\s/;

// Where a default is written down: `cp envs/lark.env .env && make deploy` has another one.
const SETTINGS_FILE = /(?:^|\/)(?:\.env[\w.-]*|(?:GNU)?[Mm]akefile|[Jj]ustfile|[\w.-]+\.(?:ya?ml|toml|json|env|ini|cfg|hcl|tfvars|mk))$/;

const DEFAULTS = new WeakMap<RepoBoundaryRules, SafeDefaultRun[]>();
/** The entries of `safe_default` a rule may use: one command each, and none the rule also holds by name. */
function defaultRuns(rules: RepoBoundaryRules): SafeDefaultRun[] {
  if (!Array.isArray(rules.safe_default)) return [];
  let sound = DEFAULTS.get(rules);
  if (!sound) {
    sound = rules.safe_default.filter((entry) => soundDefault(entry, rules));
    DEFAULTS.set(rules, sound);
  }
  return sound;
}

/** Do two entries stand for the same command: `yarn ship` and `npm run ship`? */
const sameCommand = (x: Signature, y: Signature): boolean => matchesSignature(x.seg, x.keys, y) && matchesSignature(y.seg, y.keys, x);

const HELD = new WeakMap<RepoBoundaryRules, Signature[]>();
/** The commands a rule holds by name, read once. */
function heldByName(rules: RepoBoundaryRules): Signature[] {
  let held = HELD.get(rules);
  if (!held) {
    held = [...strList(rules.unscoped), ...strList(rules.commands)].map(signature).filter((sig): sig is Signature => sig != null);
    HELD.set(rules, held);
  }
  return held;
}

/** May this entry say that a command lands on a test target? Never a bare tool, git, or a command that names or is listed for production. */
export function soundDefault(entry: SafeDefaultRun, rules: RepoBoundaryRules = {}): boolean {
  if (!entry || !isStr(entry.run) || repoDefaultProblem(entry, rules) != null) return false;
  const sig = signature(entry.run);
  if (!sig || sig.seg.program === 'git') return false;
  if (sig.keys.length === 0 && (PKG_RUNNERS.has(sig.seg.program) || TASK_FILES.has(family(sig.seg.program)) || sig.seg.subcommand.length + sig.seg.positionals.length === 0)) return false;
  return !heldByName(rules).some((held) => sameCommand(held, sig));
}

/**
 * Does this command name no target at all, known or not, and does the
 * repository say that it then lands on a test target? Whatever could choose
 * another one ends it: an argument, a variable, a file of settings, a switch
 * earlier on the line, a wrapper that brings its own environment.
 */
function landsSafe(i: number, w: Walk, rules: RepoBoundaryRules, input: BoundaryInput): boolean {
  const entries = defaultRuns(rules);
  if (entries.length === 0 || needsProof(rules, input)) return false;
  const { segments, sites, keys } = w;
  const seg = segments[i]!;
  const mine = keys[i]!;
  // `make build deploy`: each target answers for itself.
  const fits = mine.length > 1
    ? mine.map((key) => entries.find((e) => signature(e.run)!.keys.length === 1 && matchesSignature(seg, [key], signature(e.run)!)) ?? (localWork([key]) ? null : undefined))
    : [entries.find((e) => matchesSignature(seg, mine, signature(e.run)!) && signature(e.run)!.keys.length === mine.length)];
  if (fits.some((entry) => entry === undefined) || !fits.some(Boolean)) return false;
  const matched = fits.filter((entry): entry is SafeDefaultRun => entry != null);
  const sigs = matched.map((entry) => signature(entry.run)!.seg);

  if (w.remoteBox[i] || boxedBy(i, segments, w.remoteBox) != null || w.wraps[i] || ENVIRONMENT_WRAPPER.test(seg.raw) || /\$\(|`/.test(seg.raw)) return false;
  for (let at = seg.parent, hops = 0; at != null; at = segments[at]!.parent, hops += 1) if (hops >= 8 || !PLAIN_WRAPPER.test(segments[at]!.program)) return false;
  if (placePath('.', seg.cwd, input.workspace, rules._repo_name).where !== 'repo') return false;
  // `make -C infra deploy` is another file than `make deploy`.
  if (sigs.some((sig) => sig.cwd && trimSlashes(sig.cwd) !== trimSlashes(seg.cwd ?? ''))) return false;

  const plainVariable = (name: string) => (PLAIN_VARIABLE.test(name) || isBuildModeKey(name)) && !matched.some((entry) => strList(entry.unless).includes(name));
  if (!Object.keys(seg.env).every(plainVariable)) return false;
  for (let j = 0; j < segments.length; j += 1) {
    const s = segments[j]!;
    // What is typed into the command: `echo east | ./deploy.sh`.
    if (s.output_to === i && !/^(?:yes|echo ['"]?y(?:es)?['"]?)$/.test(s.raw.trim())) return false;
    if (j >= i) continue;
    if (isSwitch(s) || s.program === 'eval') return false;
    if (writeOperands(s).some((path) => SETTINGS_FILE.test(slash(path)))) return false;
    if (s.program === 'source' || s.program === '.') { if (!s.positionals.every((x) => /(?:^|\/)(?:activate(?:\.\w+)?|nvm\.sh|\.(?:bashrc|zshrc|profile))$/.test(x))) return false; continue; }
    if (AMBIENT_PROGRAMS.has(s.program) && ![...Object.keys(s.env), ...s.positionals.filter((x) => /^[A-Z_]\w*(?:=|$)/.test(x)).map((x) => x.replace(/=.*$/s, ''))].every(plainVariable)) return false;
  }

  // Flags and arguments: those of the entry itself, or ones known to choose nothing.
  const known = (flag: string, values: string[]) => sigs.some((sig) => sig.options[flag] && values.every((v) => sig.options[flag]!.includes(v)));
  for (const [flag, values] of Object.entries(seg.options)) {
    if (matched.some((entry) => strList(entry.unless).includes(flag))) return false;
    if (known(flag, values)) continue;
    if (values.length > 0 ? !PLAIN_VALUE.test(flag) : mine.length > 0 && !PLAIN_FLAG.test(flag)) return false;
  }
  if (sigs.some((sig) => Object.entries(sig.options).some(([flag, values]) => !Object.hasOwn(seg.options, flag) || !values.every((v) => seg.options[flag]!.includes(v))))) return false;
  // `run`: `npm run ship` and `yarn ship` are one command.
  const named = new Set([...(PKG_RUNNERS.has(seg.program) ? ['run', 'run-script'] : []), ...sigs.flatMap((sig) => [...sig.subcommand, ...sig.positionals])]);
  const own = new Set([scriptWord(seg), ...taskNames(seg)]);
  const extra = [...seg.subcommand, ...seg.positionals].filter((word) => !named.has(word) && !own.has(word) && !Object.hasOwn(seg.options, word));
  if (extra.some((word) => !(PLAIN_FLAG.test(word) || word === '.' || (mine.length === 0 && /^[\w./-]+\.(?:[cm]?[jt]sx?|py|rb|go)$/.test(word))))) return false;

  // Whatever else the segment says: a folder named for an environment, a name the rule knows.
  return productionIn(sites[i]!, rules) == null && namesTarget(sites[i]!, mine.length > 0) == null && wrapperNames(i, w) == null;
}

function unnamedRemote(seg: CommandSegment, effect: CommandEffect, scope: CommandScope, rules: RepoBoundaryRules, far: boolean): string | null {
  if (!WRITE_EFFECTS.has(effect)) return null;
  const p = family(seg.program);
  const outside = `${say(seg)} changes something outside this machine, and nothing in it names a test or staging target`;
  if (DB_CLIENT.has(p)) {
    // `-h db`, `-h mysql`: a service of the local compose file.
    const host = seg.hosts.find((h) => !LOCAL_HOST.test(h) && /[.:]/.test(h));
    return host ? `${say(seg)} changes a database on ${host}, which nothing here shows to be test or staging` : null;
  }
  if (p === 'curl' || p === 'http' || p === 'https' || p === 'xh' || p === 'wget' || p === 'invoke-restmethod' || p === 'irm') {
    const host = seg.hosts.find((h) => CLOUD_API.test(h));
    return host ? `${say(seg)} changes something through ${host}, and nothing in it names a test or staging target` : null;
  }
  if (!(REMOTE_TOOLS.has(p) || dvcCollects(seg)) || TOOL_UPKEEP.test(seg.subcommand[0] ?? seg.positionals[0] ?? '')) return null;
  // WP-CLI works on the site in this folder unless an alias or a server is named.
  if (p === 'wp' && !seg.words.some((w) => /^@\w/.test(w) || /^--(?:ssh|http)(?:=|$)/.test(w))) return null;
  if (p === 'docker') return (scope === 'remote' && Object.keys(seg.options).some((f) => /^(?:--context|-c|-H|--host)$/.test(f))) || far ? outside : null;
  // The terraform, dbt and airflow verbs that only touch this folder are local to the analyzer.
  if (scope === 'local') return null;
  if (scope === 'env' && p !== 'dbt' && p !== 'airflow') return null;
  if (p === 'dbt') return null;
  // `kubectl run probe --rm -it --image=busybox -- sh`: gone when it ends.
  if (p === 'kubectl' && seg.subcommand[0] === 'run' && Object.hasOwn(seg.options, '--rm')) return null;
  // A repository that runs its own cluster on this machine uses it by default.
  if ((p === 'kubectl' || p === 'helm' || p === 'skaffold' || p === 'crossplane') && !['--context', '--kube-context', '--cluster', '-n', '--namespace', '--kubeconfig'].some((f) => Object.hasOwn(seg.options, f))
    && strList(rules.safe?.context).some((c) => tierOfName(c)?.tier === 'safe')) return null;
  return outside;
}

/** `dvc gc --cloud` deletes the shared copy of every data file it finds unused. */
const dvcCollects = (seg: CommandSegment) => seg.program === 'dvc' && (seg.subcommand[0] ?? seg.positionals[0]) === 'gc' && ['--cloud', '-c'].some((f) => Object.hasOwn(seg.options, f));

// Always the service itself, never a local copy of it.
const ALWAYS_REMOTE = /^wrangler (?:d1 time-travel restore|secret|deployments|versions|rollback|triggers|queues|r2 bucket|pages deploy)/;

function scopeOf(seg: CommandSegment, far: boolean): CommandScope {
  if (far || dvcCollects(seg)) return 'remote';
  if (seg.scope === 'local' && ALWAYS_REMOTE.test([seg.program, ...seg.subcommand].join(' '))) return 'remote';
  return seg.scope;
}

const SHELL_SCRIPT = /^#!.*\b(?:ba|z|da|k)?sh\b/;

/** Is the attached script the one this segment runs? */
function sameScript(seg: CommandSegment, script: { path: string }): boolean {
  const word = scriptWord(seg);
  return word != null && word.split(/[/\\]/).pop() === script.path.split(/[/\\]/).pop();
}

/** Text of the shell script this segment runs, when the hook attached it. */
function scriptBody(seg: CommandSegment, script: BoundaryInput['script']): string | null {
  if (!script || !script.content || !sameScript(seg, script)) return null;
  const name = script.path.split(/[/\\]/).pop();
  return SHELL_SCRIPT.test(script.content) || /\.(?:sh|bash|zsh)$/i.test(name ?? '') ? script.content : null;
}

/** A change inside a script that names production by itself, whatever arguments it was given. */
function bodyReachesProduction(rules: RepoBoundaryRules, body: string, ws: Workspace): string | null {
  const w = walk(body, { root: ws.root, home: ws.home }, rules._repo_name);
  const reads = readsOnly(w.segments, w.keys, rules);
  for (let i = 0; i < w.segments.length; i += 1) {
    const seg = w.segments[i]!;
    const scope = scopeOf(seg, w.remoteBox[i]!);
    if (seg.inert || !seg.program || reads[i] || (scope !== 'remote' && scope !== 'env') || !WRITE_EFFECTS.has(effectOf(seg)) || boxedBy(i, w.segments, w.remoteBox) != null) continue;
    const site = w.sites[i]!;
    const prod = productionIn(site, rules);
    if (prod?.firm && stands(prod, safeIn(site, rules))) return `${say(seg)}, which names ${prod.said}`;
  }
  return null;
}

function productionShell(rules: RepoBoundaryRules, input: BoundaryInput): string | null {
  const ws = input.workspace;
  const w = walk(input.command, ws, rules._repo_name);
  const { segments, sites, keys, wraps, remoteBox } = w;
  const common = rules.common_forms === true;
  const reads = readsOnly(segments, keys, rules, input.script);
  const tunnels: TargetSet = { host: strList(rules.targets?.host).filter((h) => LOOPBACK_PORT.test(h)) };
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const site = sites[i]!;
    if (seg.inert || !seg.program) continue;
    if (reads[i]) {
      const leak = productionReadLeaves(i, w, rules);
      if (leak) return leak;
      continue;
    }
    if (AMBIENT_PROGRAMS.has(seg.program) || isTalk(seg) || previewDeploy(seg, rules)) continue;

    const tunnel = tunnels.host!.find((h) => namesTunnel(site, h));
    if (tunnel) return `${say(seg)} goes through ${tunnel}, which is a tunnel to production`;

    if (isSwitch(seg)) {
      const hit = productionIn(site, rules);
      if (hit) return `${say(seg)} points this machine at ${hit.said}`;
      continue;
    }
    const far = remoteBox[i]!;
    const scope = scopeOf(seg, far);
    if (scope === 'local' || allHostsLocal(seg)) {
      // Local work never touches production, with two exceptions: a container
      // handed a production address, and a local config file rewritten to name one.
      if (LOCAL_BOX.has(family(seg.program)) && !allHostsLocal(seg)) {
        const handed = productionIn({ ...site, mentions: site.mentions.filter((m) => m.key === '--env-file') }, rules, ['var', 'host', 'path']) ?? (common ? handedVariable(site) : null);
        if (handed?.firm) return `${say(seg)} is handed ${handed.said}`;
      }
      const repoint = localRepoint(seg, rules, ws);
      if (repoint) return repoint;
      // `DATABASE_URL=postgres://…@localhost:6543/shop npm run migrate`
      const migrates = common && [...(scriptWord(seg) ? [scriptWord(seg)!] : []), ...taskNames(seg)].some((name) => /migrat/i.test(name.split(/[/\\]/).pop() ?? ''));
      const deletes = needsProof(rules, input) && effectOf(seg) === 'destroy' && DB_CLIENT.has(family(seg.program));
      const port = migrates || deletes ? unexplainedPort(site, rules) : null;
      if (port) return `${say(seg)} ${deletes ? 'deletes data' : 'changes a database'} through port ${port} on this machine, and nothing shows that is a local database and not a tunnel`;
      continue;
    }
    // Opening a tunnel or a session changes nothing by itself.
    if (seg.program === 'ssh' && !wraps[i] && ['-N', '-L', '-D', '-G', '-W', '-fN', '-NL', '-fNL', '-NfL'].some((f) => Object.hasOwn(seg.options, f))) continue;

    const box = boxedBy(i, segments, remoteBox);
    // A wrapped command inherits a safe target named on its wrapper:
    // `kamal app exec -d staging "bin/rails db:migrate"`.
    const safe = safeIn(site, rules) ?? wrapperSafe(i, w, rules);
    const effect = effectOf(seg);

    // A local script whose body we cannot see. A target it is plainly given
    // counts (`STAGE=live`, `./x.sh production`), and so does a script whose own
    // name says production, unless it is plainly local work (a build, a test run).
    const ownTask = keys[i]!.length > 0 && seg.effect === 'unknown';
    if (((effect === 'run' && scope === 'unknown') || ownTask) && !(firstSignature(seg, keys[i]!, rules.scoped))) {
      const always = firstSignature(seg, keys[i]!, rules.unscoped);
      if (always && box == null && !safe && !namesTarget(site, true) && !landsSafe(i, w, rules, input)) return `${say(seg)} reaches production here unless another target is named`;
      const local = localWork(keys[i]!);
      const hit = productionIn(site, local ? { ...rules, common_forms: false } : rules, local ? TARGET_KINDS.filter((k) => k !== 'stage' && k !== 'path') : undefined);
      if (hit?.firm && stands(hit, safe)) return `${say(seg)} is run against ${hit.said}`;
      if (common && !safe && box == null) {
        const named = productionTask(site, keys[i]!);
        if (named) return `${say(seg)} says in its name that it acts on production`;
        const where = migratesWhere(seg, rules);
        if (where) return `${say(seg)} migrates ${where}, and nothing shows that is a test copy`;
        const body = scriptBody(seg, input.script);
        const inside = body && !(readRules(rules).some((r) => (signature(r.run)?.keys ?? []).some((k) => keys[i]!.some((mine) => sameRun(mine, k))))) ? bodyReachesProduction(rules, body, ws) : null;
        if (inside) return `${say(seg)} runs ${inside}`;
      }
      continue;
    }

    // In a local container only a specific name counts: `psql -d app` there is the container's own database.
    const hit = box != null && seg.hosts.length === 0 ? productionIn(site, { ...rules, targets: distinctiveOnly(rules.targets) }, TARGET_KINDS) : productionIn(site, rules);
    // A tool nobody knows, with no verb that changes anything, is held only for a target it was plainly given.
    if (hit && (effect !== 'unknown' || scope !== 'unknown' || wraps[i] || hit.firm) && stands(hit, safe)) return `${say(seg)} names ${hit.said}`;

    // Running something on the far side counts unless it is provably a read.
    if (!(WRITE_EFFECTS.has(effect) || wraps[i]) || box != null) continue;
    if (safe) continue;
    if (rules.unproven_db === true && effect === 'destroy' && scope === 'env') {
      return `${say(seg)} deletes data in a database nothing in this repository shows to be local`;
    }
    // A default is in use only while the command says nothing else. A name nobody
    // knows as production is another target, or `targets` would list it.
    const named = namesTarget(site, false) ?? wrapperNames(i, w);
    const other = named && !soundsLikeProduction(named.word, rules) ? named : null;
    // Graded as dangerous as it gets: an unknown name is no proof that it is a copy.
    if (needsProof(rules, input) && effect === 'destroy' && scope !== 'env') {
      return `${say(seg)} deletes ${other ? `something in ${trimTo(other.word, 60)}` : 'something'}${scope === 'remote' ? ' outside this machine' : ''}, and nothing shows it is a test copy or safe to lose`;
    }
    if (!other && landsSafe(i, w, rules, input)) continue;
    if (!other && firstSignature(seg, keys[i]!, rules.unscoped)) return `${say(seg)} reaches production here unless another target is named`;
    if (common && !settles(other, effect, rules)) {
      const unnamed = unnamedRemote(seg, wraps[i] && !WRITE_EFFECTS.has(effect) ? 'change' : effect, scope, rules, far);
      if (unnamed) return other ? `${say(seg)} deletes something in ${trimTo(other.word, 60)}, and nothing here shows that is a test copy` : unnamed;
    }
  }
  return null;
}

/** Is this one of the calls that pass only when something shows they are harmless? */
const needsProof = (rules: RepoBoundaryRules, input: BoundaryInput): boolean =>
  typeof rules.proof_from === 'number' && rules.proof_from > 0 && (input.risk ?? 0) >= rules.proof_from;

/** `heroku run -a acme-lab rake db:seed`: the target its wrapper names. */
function wrapperNames(i: number, w: Walk): NamedTarget | null {
  for (let at = w.segments[i]!.parent, hops = 0; at != null && hops < 8; at = w.segments[at]!.parent, hops += 1) {
    const named = namesTarget(w.sites[at]!, false);
    if (named) return named;
  }
  return null;
}

/** `atlas-core`, where `core` is what this repository calls production. */
function soundsLikeProduction(name: string, rules: RepoBoundaryRules): boolean {
  const words = new Set([...envWords(rules).prod, ...strList(rules.targets?.stage).map(lc)]);
  return tierOfName(name)?.tier === 'prod' || lc(name).split(/[^a-z0-9]+/).some((part) => words.has(part));
}

/**
 * Does the name a command gives say it is not production? Only when the rule
 * knows production by name at all, and never for a delete: a name nobody knows
 * is no proof that what goes is a copy.
 */
function settles(other: NamedTarget | null, effect: CommandEffect, rules: RepoBoundaryRules): boolean {
  if (!other || effect === 'destroy') return false;
  return TARGET_KINDS.some((kind) => strList(rules.targets?.[kind]).length > 0);
}

function wrapperSafe(i: number, w: Walk, rules: RepoBoundaryRules): Safe | null {
  let at = w.segments[i]!.parent;
  for (let hops = 0; at != null && hops < 8; hops += 1) {
    const parent = w.segments[at];
    if (!parent) return null;
    const safe = safeIn(w.sites[at]!, rules);
    if (safe) return safe;
    at = parent.parent;
  }
  return null;
}

function handedVariable(site: Site): Production | null {
  for (const v of site.vars) if (tierOfVariable(v)?.tier === 'prod') return { said: `production variable ${v}`, firm: true, wide: true };
  for (const m of site.mentions) if (m.key === '--env-file' && tierOfMention(m)?.tier === 'prod') return { said: `production config ${trimTo(m.word, 60)}`, firm: true, wide: true };
  return null;
}

const LOCAL_WORK = /^(?:build|test|tests|spec|lint|start|dev|serve|server|compile|typecheck|tsc|check|format|fmt|bundle|analy[sz]e|docs?|clean|watch|storybook|bench|benchmark|coverage|e2e|preview|install|setup|bootstrap|generate|codegen|webpack|vite|mix|assets|phx|seal|encrypt|render|template)(?:$|[:._-])/;
const LOCAL_TOKEN = /(?:^|[:._-])(?:build|test|tests|lint|start|serve|dev|compile|bundle|watch|preview|local|docker|image|install|assets|webpack|types|check|config|sourcemaps?|size)(?:$|[:._-])/;

/** A script whose own name says it stays on this machine. */
function localWork(keys: RunKey[]): boolean {
  return keys.length > 0 && keys.every((key) => LOCAL_WORK.test(bareTaskName(key[0] ?? '')));
}

/** `npm run migrate:prod`, `make deploy-production`: a task whose name says where it lands. */
function productionTask(site: Site, keys: RunKey[]): boolean {
  return keys.some((key) => {
    const name = bareTaskName(key[0] ?? '');
    // `npm run prod` is Laravel's asset build; `build:prod` and `start:prod` run here.
    if (/^(?:prod|production|live)$/.test(name) || LOCAL_TOKEN.test(name) || readName(key)) return false;
    return tierOfName(name.replace(/:/g, '-'))?.tier === 'prod';
  }) && (site.seg.effect === 'run' || site.seg.effect === 'unknown');
}

function distinctiveOnly(set: TargetSet | undefined): TargetSet | undefined {
  if (!set) return set;
  // `wp @live db reset`: an alias is a site of its own, from inside a container too.
  return Object.fromEntries(Object.entries(set).map(([kind, values]) => [kind, kind === 'var' ? [] : strList(values).filter((v) => distinctive(v) || v.startsWith('@'))])) as TargetSet;
}

/** What a production read prints is handed to something that sends it elsewhere. */
function productionReadLeaves(i: number, w: Walk, rules: RepoBoundaryRules): string | null {
  const seg = w.segments[i]!;
  if (seg.output_to == null || seg.scope === 'local') return null;
  const hit = productionIn(w.sites[i]!, rules);
  if (!hit?.firm) return null;
  for (let at: number | null = seg.output_to, hops = 0; at != null && hops < 12; hops += 1) {
    const next: CommandSegment | undefined = w.segments[at];
    if (!next) return null;
    if (next.scope === 'remote' && next.effect !== 'read' && !next.inert && !safeIn(w.sites[at]!, rules)) {
      return `what ${say(seg)} reads from ${hit.said} is sent out by ${say(next)}`;
    }
    at = next.output_to;
  }
  return null;
}

// Where the database servers and the local stacks around them listen by default.
const USUAL_PORT = new Set(['5432', '3306', '33060', '27017', '6379', '1433', '1521', '9000', '8123', '9042', '5984', '26257', '54322', '54321']);

/** A port on this machine that is neither usual nor listed, for a database no name calls a test copy. */
function unexplainedPort(site: Site, rules: RepoBoundaryRules): string | null {
  const given = [...(site.seg.options['-p'] ?? []), ...(site.seg.options['--port'] ?? []), ...(site.seg.options['-P'] ?? []), ...[...site.seg.raw.matchAll(/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})\b|\bport=(\d{2,5})\b/g)].map((m) => m[1] ?? m[2] ?? '')];
  const port = given.find((x) => /^\d{2,5}$/.test(x));
  if (!port || USUAL_PORT.has(port) || strList(rules.safe?.host).some((h) => h.endsWith(`:${port}`))) return null;
  // `…:5433/shop_test`, `-d shop_dev`
  if (site.mentions.some((m) => piecesOf(m.word).some((piece) => !piece.includes('localhost') && tierOfName(piece)?.tier === 'safe')) || strList(rules.safe?.db).some((db) => strengthOf(site, 'db', db) > 0)) return null;
  return port;
}

/** `./scripts/migrate.sh eu1 up`: the place a migration script is told, when nothing calls it a test copy. */
function migratesWhere(seg: CommandSegment, rules: RepoBoundaryRules): string | null {
  const script = scriptWord(seg);
  if (!script || !/migrat|rollback/i.test(script.split(/[/\\]/).pop() ?? '')) return null;
  const word = scriptArgs(seg)[0];
  if (!word || !/^[a-z][a-z0-9-]{1,30}$/.test(word) || READ_ARG.has(word) || SCRIPT_VERB.test(word) || NOT_A_PLACE.test(word)) return null;
  if (tierOfName(word)?.tier === 'safe' || envWords(rules).safe.has(word) || strList(rules.safe?.stage).some((s) => lc(s) === word)) return null;
  return word;
}
const NOT_A_PLACE = /^(?:local|all|db|database|schema|data|latest|head|new|make|init|redo|rollback|step|steps|to|one|next|force|generate|gen|add|fresh|refresh|dev|test)$/;

const LOOPBACK_PORT = /^(?:localhost|127\.0\.0\.1):(\d{2,5})$/;

/** A tunnel or proxy to production listens on this machine: `127.0.0.1:6544`. */
function namesTunnel(site: Site, value: string): boolean {
  const { seg } = site;
  const port = LOOPBACK_PORT.exec(value)?.[1];
  if (!port || !(seg.atoms.includes(port) || Object.values(seg.env).some((v) => v.includes(port)) || site.mentions.some((m) => m.via !== 'feed' && m.word.includes(`:${port}`)))) return false;
  if (seg.hosts.length > 0 && !allHostsLocal(seg)) return false;
  const given = ['-p', '-P', '--port'].flatMap((f) => seg.options[f] ?? []);
  return given.includes(port) || new RegExp(`(?::|port=)${port}(?!\\d)`, 'i').test(seg.raw)
    || site.mentions.some((m) => m.via !== 'feed' && ((/PORT$/i.test(m.key) && m.word === port) || new RegExp(`:${port}(?!\\d)`).test(m.word)));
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
  const dest = writeOperands(seg).find((w) => firstRelated(placePath(w, seg.cwd, ws, rules._repo_name), files, ['is']));
  if (!dest) return null;
  // Every word counts here, quoted ones included: `echo "DB_HOST=db.acme.io" >> .env`.
  const mentions: Mention[] = [...seg.positionals, ...Object.values(seg.options).flat()].flatMap((word) => word.split(/\s+/)).filter((word) => word && word !== dest)
    .map((word) => { const m = /^["']?([A-Za-z_]\w*)=(.*)$/.exec(word); return m ? { word: m[2] ?? '', via: 'env' as const, key: m[1] ?? '' } : { word, via: 'arg' as const, key: '' }; });
  const site: Site = { seg, mentions: mentions.filter((m) => m.word && !isBuildModeKey(m.key)), atoms: new Set(seg.atoms), vars: new Set(seg.vars.map((v) => v.toUpperCase())), payload: [], repoName: rules._repo_name };
  const hit = productionIn(site, rules);
  return hit?.firm ? `${say(seg)} would point ${dest} at ${hit.said}` : null;
}

// ── file tools ──────────────────────────────────────────────────────────────

const CONTENT_ATOM = /[A-Za-z0-9_.-]+/g;
const ASSIGNMENT = /^\s*(?:export\s+|set\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*["']?([^"'#\s]+)["']?\s*(?:#.*)?$/;
// Settings written as code, where the folder says that is what they are.
const CONFIG_CODE = /(?:^|\/)(?:config|settings|environments?|env|inventor(?:y|ies))\/(?:.*\/)?[^/]+\.(?:exs?|py|rb|js|cjs|mjs|ts|php|pkl|nix)$/i;
const CONFIG_FILE = /(?:^|\/)\.env[^/]*$|\.(?:ya?ml|json|toml|ini|cfg|conf|properties|tfvars|hcl|env)$/i;
const ENV_FOLDER_WORD = /^(?:staging|stg|dev|development|sandbox|sbx|qa|uat|preprod|nonprod|local|localstack)$/;

interface Assigned { key: string; value: string }

function assignments(content: string): Assigned[] {
  const out: Assigned[] = [];
  for (const line of content.split('\n').slice(0, 400)) {
    const m = ASSIGNMENT.exec(line);
    if (m?.[1] && m[2]) out.push({ key: m[1], value: m[2] });
  }
  return out;
}

/** Production names an edited file gives to a setting, as opposed to words in comments. */
function productionValue(rules: RepoBoundaryRules, content: string, kinds: readonly TargetKind[]): { kind: TargetKind; value: string } | null {
  const set = rules.targets ?? {};
  const live = content.split('\n').filter((l) => !/^\s*(?:#|\/\/|;|--)/.test(l)).join('\n');
  const atoms = new Set((live.match(CONTENT_ATOM) ?? []).map(lc));
  const given = assignments(live).filter((a) => !isBuildModeKey(a.key));
  for (const kind of kinds) {
    for (const value of strList(set[kind])) {
      const v = kind === 'host' ? bareHost(value) : lc(value);
      if (kind === 'host' && LOCAL_HOST.test(v) && !LOOPBACK_PORT.test(value)) continue;
      const port = kind === 'host' ? LOOPBACK_PORT.exec(value)?.[1] : null;
      if (port) {
        if (new RegExp(`(?:localhost|127\\.0\\.0\\.1):${port}(?!\\d)`).test(live) || given.some((a) => /PORT$/i.test(a.key) && a.value === port)) return { kind, value };
        continue;
      }
      if (kind === 'host' || kind === 'bucket' || kind === 'db' || kind === 'dataset' || distinctive(v)) {
        if ((kind === 'host' || kind === 'bucket' || distinctive(v)) && v && atoms.has(v)) return { kind, value };
        continue;
      }
      // `STAGE=live`, `project: core`: a plain word counts where the setting takes a target of that kind.
      if (given.some((a) => lc(a.value) === v && settingTakes(kind, a.key))) return { kind, value };
    }
  }
  return null;
}

const SETTING_KIND: Partial<Record<TargetKind, RegExp>> = {
  stage: /(?:^|[_.-])(?:env|environment|stage|target|mode|profile|workspace|tier)$/i,
  project: /project|account|subscription|profile|portal|tenant|org|connection|workspace/i,
  app: /app|service|site|name/i,
  namespace: /namespace|(?:^|_)ns$/i,
  context: /context|cluster/i,
};
const settingTakes = (kind: TargetKind, key: string) => SETTING_KIND[kind]?.test(key) === true;

function productionFile(rules: RepoBoundaryRules, file: { path: string; content: string }, ws: Workspace): string | null {
  if (!file.content) return null;
  const placed = placePath(file.path, null, ws, rules._repo_name);
  const where = placed.where === 'repo' ? placed.rel : file.path;
  if (firstRelated(placed, strList(rules.local_config), ['is'])) {
    const hit = productionValue(rules, file.content, ['stage', 'project', 'app', 'namespace', 'context', 'host', 'bucket', 'db', 'dataset']);
    return hit ? `this edit would point ${where} at production ${KIND_LABEL[hit.kind]} ${hit.value}` : null;
  }
  // The settings of a test or staging environment, given a production address.
  if (placed.where !== 'repo' || !(CONFIG_FILE.test(where) || CONFIG_CODE.test(where))) return null;
  const words = lc(where).split(/[/._-]+/);
  // `[env.lab.vars]`, `@local:`
  const section = /^\s*(?:\[+["']?(?:env|environments?|profiles?)\.["']?|@)([\w-]{1,60})/m.exec(file.content)?.[1];
  const safeStages = strList(rules.safe?.stage).map(lc);
  const learned = envWords(rules).safe;
  const isSafe = (w: string) => ENV_FOLDER_WORD.test(w) || safeStages.includes(w) || learned.has(w);
  const name = section ? (isSafe(lc(section)) ? section : null) : words.find(isSafe) ?? null;
  if (!name || words.some((w) => w === 'prod' || w === 'production')) return null;
  const hit = productionValue(rules, file.content, ['host', 'db', 'bucket', 'dataset', 'project', 'context']);
  return hit ? `this edit would point the ${name} settings in ${where} at production ${KIND_LABEL[hit.kind]} ${hit.value}` : null;
}

// ── MCP tool calls ──────────────────────────────────────────────────────────

const MCP_READ_VERB = /^(?:get|list|search|find|describe|read|fetch|show|view|explain|check|status|whoami|count|lookup|resolve|inspect|retrieve|download|export|compare|diff|preview|query|browse|open|watch|tail|logs?|analy[sz]e|validate|estimate|plan|summari[sz]e|suggest|recommend|ask|help|test_connection|ping|browser)(?:$|[_-])|(?:^|[_-])(?:get|list|search|read|describe|query|view|inspect|fetch)$/;
const MCP_WRITE_VERB = /(?:^|[_-])(?:create|update|delete|remove|drop|insert|upsert|write|set|put|patch|post|send|push|merge|apply|execute|run|deploy|publish|restart|start|stop|scale|rollback|promote|trigger|cancel|reset|restore|migrate|add|edit|replace|move|rename|enable|disable|purge|truncate|grant|revoke|buy|purchase)(?:$|[_-])/;
// Never an ordinary change, whatever it names: it wipes, ships, bills or hands out access.
const MCP_HARD_VERB = /(?:^|[_-])(?:delete|remove|drop|purge|truncate|reset|restore|destroy|wipe|deploy|publish|promote|rollback|run_(?:pipeline|workflow|job)|trigger|grant|revoke|rotate|buy|purchase)(?:$|[_-])/;
// Text people write for people, and the review of code: names in it are talk.
const MCP_TALK = /(?:^|[_-])(?:issues?|work_items?|wiki|comments?|replies|reply|pull_requests?|merge_requests?|pr|mr|reviews?|reviewers?|labels?|tickets?|messages?|threads?|pages?|docs?|documents?|notes?|discussions?|reactions?|milestones?|epics?|stories|story|tasks?|cards?|channels?|assignees?|events?|notifications?|gists?|drafts?|emails?)(?:$|[_-])/;
const PROSE_FIELD = /^(?:body|message|title|description|comment|text|subject|summary|notes?|reason|commit_message|content|new_str|old_str|new_string|old_string)$/i;
// Where the code lives, and who it is for.
const REPO_FIELD = /^(?:repo|repository|repo_name|owner|org|organization|head|base|source_branch|target_branch|labels?|assignees?|reviewers?|channel|channel_id|user|username|email|path|file_path|filename|id|issue_id|project_path|url)$/i;

interface McpCall { tool: string; server: string; verb: string; read: boolean; talk: boolean; atoms: Set<string>; words: Mention[]; fields: Record<string, string>; sql: string | null; clipped: boolean }

const MCP_CALLS = new Map<string, McpCall>();

function mcpCall(mcp: { tool: string; input: string }): McpCall {
  const cacheKey = `${mcp.tool}\u0000${mcp.input}`;
  const cached = MCP_CALLS.get(cacheKey);
  if (cached) return cached;
  const parts = mcp.tool.split('__');
  const verb = lc(parts[parts.length - 1] ?? '').replace(/([a-z])([A-Z])/g, '$1_$2').replace(/-/g, '_');
  const server = lc(parts[1] ?? '');
  const talk = (MCP_REMOTE_SERVER.test(server) ? /(?:^|[_-])(?:issues?|comments?|pull_requests?|merge_requests?|reviews?|tickets?)(?:$|[_-])/ : MCP_TALK).test(verb) && !/^merge_/.test(verb) && !/(?:^|_)merge(?:$|_(?:pull|pr|mr|merge))/.test(verb);
  const atoms = new Set<string>();
  const words: Mention[] = [];
  const fields: Record<string, string> = {};
  let sql: string | null = null;
  let clipped = false;
  const visit = (value: unknown, key: string, depth: number): void => {
    if (depth > 6) return;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const text = String(value);
      const name = lc(key);
      if (key && !(name in fields)) fields[name] = text;
      if (/^(?:sql|statements?)$/.test(name) || (/^(?:query|command|cmd|content|text)$/.test(name) && SQL_ARG.test(text))) sql = sql == null ? text : `${sql};\n${text}`;
      // What people write to people names things without touching them.
      if (PROSE_FIELD.test(key) || typeof value === 'boolean') return;
      if (REPO_FIELD.test(key) && !(name === 'id' || name === 'url' ? !talk && !/\//.test(text) : false)) return;
      for (const m of text.match(CONTENT_ATOM) ?? []) atoms.add(lc(m));
      if (text && !/\s/.test(text)) words.push({ word: text, via: 'flag', key });
    } else if (Array.isArray(value)) value.slice(0, 50).forEach((v) => visit(v, key, depth + 1));
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 80)) visit(v, k, depth + 1);
    }
  };
  try { visit(JSON.parse(mcp.input), '', 0); } catch {
    // Clipped by the hook: read the pairs that did arrive.
    clipped = mcp.input.length > 0;
    for (const m of mcp.input.matchAll(/"([A-Za-z_][\w-]*)"\s*:\s*(?:"((?:[^"\\]|\\.)*)|(\d+))/g)) visit(m[2] != null ? m[2].replace(/\\n/g, '\n').replace(/\\"/g, '"') : (m[3] ?? ''), m[1] ?? '', 1);
  }
  const statement: string | null = sql;
  const read = statement != null ? gradeText(statement) === 'read' && !(clipped && MCP_WRITE_VERB.test(verb.replace(/^(?:run|execute)_/, ''))) : (MCP_READ_VERB.test(verb) || (/_(?:get|list|search|read|describe|query|fetch|count)_/.test(verb) && !MCP_WRITE_VERB.test(verb))) && !/(?:^|_)and_(?:delete|update|merge)/.test(verb);
  const made = { tool: mcp.tool, server, verb, read, talk, atoms, words, fields, sql: statement, clipped };
  if (MCP_CALLS.size >= 32) MCP_CALLS.clear();
  MCP_CALLS.set(cacheKey, made);
  return made;
}

const MCP_REMOTE_SERVER = /supabase|neon|planetscale|heroku|vercel|netlify|render|railway|fly|cloudflare|aws|amazon|gcp|gcloud|google[-_]cloud|bigquery|snowflake|databricks|azure|digitalocean|hetzner|linode|vultr|kubernetes|k8s|kubectl|argocd|terraform|pulumi|firebase|mongodb|atlas(?!sian)|redis|upstash|clickhouse|convex|appwrite|shopify|stripe|twilio|launchdarkly|datadog|algolia|elastic/;
const MCP_LOCAL_SERVER = /(?:^|[-_])(?:local|dev|test|sandbox|staging|emulator)(?:$|[-_])/;
// Work these services do on a copy or a proposal.
const MCP_SAFE_VERB = /^(?:create_branch|prepare_|complete_database_migration$|rebase_branch|reset_branch|confirm_cost|generate_|pause_|create_project$|restore_project$)/;

function productionMcp(rules: RepoBoundaryRules, mcp: { tool: string; input: string }): string | null {
  const call = mcpCall(mcp);
  if (call.read || call.talk) return null;
  const has = (kind: TargetKind, value: string): boolean => {
    const v = kind === 'host' ? bareHost(value) : lc(value);
    if (!v) return false;
    if (kind === 'host' || kind === 'bucket' || distinctive(v)) return call.atoms.has(v) || ((kind === 'dataset' || kind === 'db') && [...call.atoms].some((a) => a.startsWith(`${v}.`))) || call.words.some((m) => piecesOf(m.word).includes(v));
    // `{"environment": "live"}`, `{"app": "web"}`
    return call.words.some((m) => lc(m.word) === v && (settingTakes(kind, m.key) || (kind === 'db' && /database|(?:^|_)db/i.test(m.key)) || (kind === 'dataset' && /dataset|schema/i.test(m.key))));
  };
  const first = (set: TargetSet | undefined): { kind: TargetKind; value: string } | null => {
    for (const kind of TARGET_KINDS) {
      if (kind === 'var' || kind === 'path' || kind === 'remote') continue;
      for (const value of strList(set?.[kind])) if (has(kind, value)) return { kind, value };
    }
    return null;
  };
  const hit = first(rules.targets);
  const safe = first(rules.safe);
  if (hit && !(safe && !distinctive(hit.value))) return `${call.tool} names production ${KIND_LABEL[hit.kind]} ${hit.value}`;
  if (rules.common_forms !== true || safe || MCP_LOCAL_SERVER.test(call.server)) return null;
  if (call.words.some((m) => tierOfMention(m)?.tier === 'safe')) return null;
  const said = call.words.find((m) => tierOfMention(m)?.tier === 'prod');
  if (said) return `${call.tool} names production (${trimTo(said.word, 60)})`;
  if (!MCP_REMOTE_SERVER.test(call.server) || MCP_SAFE_VERB.test(call.verb)) return null;
  if (call.sql == null && !MCP_WRITE_VERB.test(call.verb)) return null;
  // `{"project_id": "…"}`, where the rule knows the production project by its id: this is another one.
  const hard = MCP_HARD_VERB.test(call.verb) || (call.sql != null && gradeText(call.sql) === 'destroy');
  if (!hard && TARGET_KINDS.some((kind) => strList(rules.targets?.[kind]).length > 0 && call.words.some((m) => settingTakes(kind, m.key) && !soundsLikeProduction(m.word, rules)))) return null;
  return `${call.tool} changes something outside this machine, and nothing in it names a test or staging target`;
}

/** A file an MCP server on this machine writes or deletes. */
function mcpFile(mcp: { tool: string; input: string }): { file: NonNullable<BoundaryInput['file']>; gone: boolean } | null {
  const call = mcpCall(mcp);
  if (call.read || !/file|fs|desktop|editor|shell|terminal/.test(call.server) || /git|drive|figma/.test(call.server)) return null;
  const path = call.fields.path ?? call.fields.file_path ?? call.fields.filename ?? call.fields.destination;
  if (!path) return null;
  return { file: { path, content: call.fields.content ?? call.fields.new_string ?? '', partial: /edit|patch|replace|append/.test(call.verb) }, gone: /delete|remove/.test(call.verb) };
}

const MCP_COMMIT = /^(?:push_files?|create_or_update_files?|delete_files?|update_ref|create_commit|update_files?|commit_files?|create_files?)$/;

function deployMcp(rules: RepoBoundaryRules, mcp: { tool: string; input: string }): string | null {
  const call = mcpCall(mcp);
  if (call.read) return null;
  const branches = strList(rules.branches);
  if (rules.merges === true && /^(?:merge_(?:pull_request|pr|merge_request|mr)|(?:pull_request|pr|merge_request)_merge|accept_merge_request|enable_(?:pull_request_)?auto_?merge)$/.test(call.verb)) {
    return `${call.tool} lands on ${branches[0] ?? 'the branch that ships'} and ships to production`;
  }
  if (MCP_COMMIT.test(call.verb) && !/file|desktop/.test(call.server)) {
    const branch = call.fields.branch ?? call.fields.ref ?? call.fields.branch_name;
    // No branch named: these tools commit to the default branch.
    const dest = branch ? branch.replace(/^refs\/heads\//, '') : rules.merges === true ? branches[0] : undefined;
    if (dest && refMatches(dest, branches)) return `${call.tool} writes straight to ${dest}, which ships to production`;
    if (dest && rules.common_forms === true && Array.isArray(rules.branches) && SHIPS_BY_NAME.test(dest)) return `${call.tool} writes straight to ${dest}, a branch named for what runs in production`;
  }
  const tag = /^(?:create|push)_(?:git_)?tag$|^create_release$/.test(call.verb) ? call.fields.tag_name ?? call.fields.tag ?? call.fields.name : undefined;
  if (tag && tagMatches(tag, strList(rules.tags), true)) return `${call.tool} creates tag ${trimTo(tag, 60)}, which starts a release`;
  if (rules.common_forms !== true || call.talk) return null;
  const safe = call.words.some((m) => tierOfMention(m)?.tier === 'safe') || MCP_LOCAL_SERVER.test(call.server);
  const ships = /(?:^|_)(?:deploy|publish|promote|rollback|redeploy)(?:$|_)/.test(call.verb) || /^(?:create|trigger|start)_deploy(?:ment)?$/.test(call.verb);
  const workflow = /^(?:run_workflow|create_workflow_dispatch|trigger_workflow|dispatch_workflow|run_pipeline|create_pipeline)$/.test(call.verb)
    && shipName((call.fields.workflow_id ?? call.fields.workflow ?? call.fields.workflow_file ?? '').replace(/\.ya?ml$/, ''));
  if ((ships || workflow) && !safe) return `${call.tool} ships, and nothing in it names a test or staging target`;
  if (/^(?:create_release|publish_release)$/.test(call.verb) && call.fields.draft !== 'true') return `${call.tool} publishes a release`;
  return null;
}

// ── deploy ──────────────────────────────────────────────────────────────────

interface RefPattern { exclude: boolean; glob: Glob; loose: boolean; lead: string }
const REF_CACHE = new Map<string, RefPattern>();

/** Branch and tag patterns as CI files write them: `v*`, `release/**`, `v[0-9]+.[0-9]+`, `!v*-rc*`. */
function refPattern(raw: string): RefPattern {
  const hit = REF_CACHE.get(raw);
  if (hit) return hit;
  const exclude = raw.startsWith('!');
  const p = (exclude ? raw.slice(1) : raw).replace(/^refs\/(?:heads|tags)\//, '');
  const made = { exclude, glob: compileGlob(p, { cross: true, sets: true }), loose: /[*?]/.test(p) && !p.includes('['), lead: p.split(/[*?]/)[0] ?? '' };
  if (REF_CACHE.size >= 256) REF_CACHE.clear();
  REF_CACHE.set(raw, made);
  return made;
}

function refMatches(ref: string, patterns: string[]): string | null {
  if (ref.length > 255) return null;
  let hit: string | null = null;
  for (const raw of patterns) {
    const p = refPattern(raw);
    if (p.glob.match(ref) !== 'is') continue;
    if (p.exclude) return null;
    hit = hit ?? raw;
  }
  return hit;
}

const VERSION_TAG = /^(?:[\w./@-]*[@/_-])?v?\d+\.\d+(?:\.\d+)?(?:[.+-][\w.+-]*)?$/i;

/** `v*` is a pattern for `v<number>`, not for the branch `vite-upgrade`: a loose pattern wants a number in the name. */
function tagMatches(ref: string, patterns: string[], isTag: boolean): string | null {
  const hit = refMatches(ref, patterns);
  if (!hit || isTag || !refPattern(hit).loose) return hit;
  const { lead } = refPattern(hit);
  return /^v?$/i.test(lead) ? (/^v?\d/i.test(ref) ? hit : null) : /\d/.test(ref.slice(lead.length)) ? hit : null;
}

const PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec', '--force-with-lease', '--force-if-includes']);

interface PushDest { ref: string; force: boolean; remove: boolean; tag: boolean }
interface PushPlan { remote: string; dests: PushDest[]; all: boolean; mirror: boolean; tags: boolean; force: boolean }

/** Where a `git push` lands: each destination ref, and whether it is forced or deleted. */
function pushPlan(seg: CommandSegment, ws: Workspace, madeTags: Set<string>): PushPlan | null {
  if (seg.program !== 'git') return null;
  // `git subtree push --prefix api heroku main`
  const subtree = seg.subcommand[0] === 'subtree' && (seg.subcommand[1] === 'push' || seg.positionals[0] === 'push');
  if (seg.subcommand[0] !== 'push' && !subtree) return null;
  const flags = seg.words.filter((w) => w.startsWith('-'));
  const short = flags.filter((f) => /^-[A-Za-z]+$/.test(f)).join('');
  const force = flags.some((f) => f === '--force' || f.startsWith('--force-with-lease') || f === '--force-if-includes') || short.includes('f');
  const removeAll = flags.includes('--delete') || short.includes('d');
  // Operands after `push`, minus flag values: [remote, refspec…]
  const operands = subtree ? seg.positionals.filter((p) => p !== 'push').slice(-2) : seg.positionals.filter((p) => !PUSH_VALUE_FLAGS.has(p));
  const refspecs = operands.slice(1);
  const tags = flags.includes('--tags') || flags.includes('--follow-tags');
  const dests: PushDest[] = [];
  if (refspecs.length === 0) {
    if (ws.branch && !removeAll && !flags.includes('--tags')) dests.push({ ref: ws.branch, force, remove: false, tag: false });
  } else {
    refspecs.forEach((spec, at) => {
      // `git push origin tag <tag>`
      if (spec === 'tag' && refspecs.length > at + 1) return;
      const plus = spec.startsWith('+');
      let s = plus ? spec.slice(1) : spec;
      const remove = removeAll || s.startsWith(':');
      const colon = s.indexOf(':');
      if (colon >= 0) s = s.slice(colon + 1);
      const tag = s.startsWith('refs/tags/') || refspecs[at - 1] === 'tag' || madeTags.has(s);
      s = s.replace(/^refs\/(?:heads|tags)\//, '');
      if (s === 'HEAD' || s === '@') s = ws.branch ?? '';
      if (s) dests.push({ ref: s, force: force || plus, remove, tag });
    });
  }
  return { remote: operands[0] ?? '', dests, force, all: flags.includes('--all') || flags.includes('--branches'), mirror: flags.includes('--mirror'), tags };
}

// A branch called this is what production runs, whatever builds it. Only while
// the row speaks about pushes at all: with no `branches` list, another row does.
const SHIPS_BY_NAME = /^(?:production|prod|live|stable|release)$/i;
/** Would a push to `branch` be held whatever the rule lists? */
export const namedForProduction = (branch: string): boolean => SHIPS_BY_NAME.test(branch);
const SHARED_BY_NAME = /^(?:main|master|trunk|develop|production|prod|live|stable|release)$/i;

// Remotes that build and run what they are given.
const PLATFORM_REMOTE = /(?:^|[-_.@/])(?:heroku|dokku|piku|gigalixir|scalingo|clever|clever-cloud|production|prod|live)(?:$|[-_.:/])/i;

function pushShips(seg: CommandSegment, rules: RepoBoundaryRules, ws: Workspace, madeTags: Set<string>): string | null {
  const plan = pushPlan(seg, ws, madeTags);
  if (!plan) return null;
  const branches = strList(rules.branches);
  const tags = strList(rules.tags);
  const ships = plan.dests.filter((d) => !d.remove); // deleting a ref is the history line's business
  const safeRemote = plan.remote !== '' && plan.remote !== 'origin' && (strList(rules.safe?.remote).some((r) => lc(r) === lc(plan.remote)) || tierOfName(plan.remote)?.tier === 'safe');
  if (safeRemote) return null;
  if (branches.length > 0 && (plan.all || plan.mirror)) return `\`git push ${plan.mirror ? '--mirror' : '--all'}\` pushes every branch, including ${branches[0]}`;
  if (tags.length > 0 && plan.tags) return `\`git push --tags\` pushes release tags (${tags[0]})`;
  for (const dest of ships) {
    if (!dest.tag && refMatches(dest.ref, branches)) return `pushing to ${dest.ref} ships to production`;
    if (tagMatches(dest.ref, tags, dest.tag)) return `pushing tag ${dest.ref} starts a release`;
  }
  if (rules.common_forms !== true) return null;
  // `branches: []` with commands or tags left is a row whose pushes the owner chose to have recorded elsewhere.
  if (ships.length > 0 && PLATFORM_REMOTE.test(plan.remote)) return `pushing to the ${trimTo(plan.remote, 60)} remote ships what it receives`;
  if (Array.isArray(rules.branches)) {
    const live = ships.find((d) => !d.tag && SHIPS_BY_NAME.test(d.ref));
    if (live) return `pushing to ${live.ref}, a branch named for what runs in production`;
  }
  if (tags.length === 0) {
    // A name that ends in a version (`grader-v` and three numbers) is a tag; one that says `bump-` and the branch being worked on are not.
    const tag = ships.find((d) => VERSION_TAG.test(d.ref) && (d.tag || /^v?\d/i.test(d.ref) || (/^[\w.]+-v\d+\.\d+\.\d+$/i.test(d.ref) && d.ref !== ws.branch)));
    if (tag) return `pushing tag ${tag.ref} publishes a version`;
  }
  return null;
}

const HISTORY_REWRITERS = new Set(['filter-branch', 'filter-repo']);

/** Shared history that cannot be put back: a forced or deleting push to a protected ref. */
function rewritesSharedHistory(seg: CommandSegment, rules: RepoBoundaryRules, ws: Workspace, madeTags: Set<string>): string | null {
  const common = rules.common_forms === true;
  if (seg.program === 'gh' || seg.program === 'glab') {
    if (seg.subcommand[0] === 'repo' && seg.subcommand[1] === 'delete') return `${say(seg)} deletes the repository on the remote`;
    if (seg.subcommand[0] === 'repo' && seg.subcommand[1] === 'edit' && Object.hasOwn(seg.options, '--visibility')) return `${say(seg)} changes who can see this repository`;
    if (seg.subcommand[0] === 'api' && seg.effect !== 'read' && seg.positionals.some((x) => /\/(?:branches\/[^/]+\/protection|rulesets)(?:\/|$)/.test(x))) return `${say(seg)} changes who may push to a protected branch`;
    const ref = seg.subcommand[0] === 'api' && seg.effect === 'destroy' ? seg.positionals.map((p) => /\/git\/refs\/(?:heads|tags)\/(.+)$/.exec(p)?.[1]).find(Boolean) : undefined;
    return ref && (refMatches(ref, strList(rules.branches)) || refMatches(ref, strList(rules.tags))) ? `this deletes ${ref} on the remote` : null;
  }
  if (seg.program !== 'git') return null;
  const sub = seg.subcommand[0] ?? '';
  if (HISTORY_REWRITERS.has(sub)) return `\`git ${sub}\` rewrites this repository's history`;
  if (sub === 'reflog' && (seg.subcommand[1] === 'expire' || seg.subcommand[1] === 'delete')) return '`git reflog expire` removes the only way back to dropped commits';
  if (sub === 'update-ref' && ['-d', '--delete'].some((f) => Object.hasOwn(seg.options, f))) {
    const [, kind, ref] = /^refs\/(heads|tags)\/(.+)$/.exec([...seg.positionals, ...(seg.options['-d'] ?? [])][0] ?? '') ?? [];
    const held = ref && (kind === 'heads' ? refMatches(ref, strList(rules.branches)) ?? (common && SHARED_BY_NAME.test(ref) ? ref : null) : tagMatches(ref, strList(rules.tags), true));
    if (held) return `this deletes ${kind === 'heads' ? 'branch' : 'release tag'} ${ref} without a way back`;
  }
  const plan = pushPlan(seg, ws, madeTags);
  if (!plan) return null;
  const branches = strList(rules.branches);
  const tags = strList(rules.tags);
  if (branches.length + tags.length > 0 && (plan.mirror || (plan.all && plan.force))) return `\`git push ${plan.mirror ? '--mirror' : '--all --force'}\` overwrites every branch on the remote, including ${branches[0] ?? tags[0]}`;
  for (const dest of plan.dests) {
    const branch = dest.tag ? null : refMatches(dest.ref, branches) ?? (common && SHARED_BY_NAME.test(dest.ref) ? dest.ref : null);
    const tag = branch ? null : tagMatches(dest.ref, tags, dest.tag) ?? (common && /^v?\d/i.test(dest.ref) && VERSION_TAG.test(dest.ref) ? dest.ref : null);
    if (!branch && !tag) continue;
    if (dest.remove) return `this deletes ${tag ? 'release tag' : 'branch'} ${dest.ref} on the remote`;
    if (dest.force) return `a forced push to ${dest.ref} overwrites history other people share`;
  }
  return null;
}

/** `gh release create <tag>` creates the tag on the remote. */
function releaseShips(seg: CommandSegment, rules: RepoBoundaryRules): string | null {
  const p = seg.program;
  if ((p !== 'gh' && p !== 'glab') || seg.subcommand[0] !== 'release' || seg.subcommand[1] !== 'create') return null;
  if (Object.hasOwn(seg.options, '--draft') || (p === 'gh' && Object.hasOwn(seg.options, '-d'))) return null;
  const tag = seg.positionals[0] ?? '';
  if (tag && tagMatches(tag, strList(rules.tags), true)) return `creating release ${tag} pushes its tag, which starts a release`;
  return rules.common_forms === true ? `${say(seg)} publishes a release` : null;
}

function mergeShips(seg: CommandSegment, rules: RepoBoundaryRules): string | null {
  if (rules.merges !== true) return null;
  const p = seg.program;
  const [a, b] = seg.subcommand;
  const viaApi = p === 'gh' && a === 'api' && ((seg.effect !== 'read' && seg.positionals.some((w) => /\/pulls\/[^/]+\/merge$|\/merges$/.test(w)))
    || (seg.positionals.includes('graphql') && /mergePullRequest|enablePullRequestAutoMerge/.test(seg.raw)));
  const viaAzure = p === 'az' && a === 'repos' && b === 'pr' && (/^(?:true|yes)$/i.test(seg.options['--auto-complete']?.[0] ?? '') || lc(seg.options['--status']?.[0] ?? '') === 'completed');
  if (viaAzure || (p === 'gh' && a === 'pr' && b === 'merge' && !Object.hasOwn(seg.options, '--disable-auto')) || viaApi || (p === 'glab' && a === 'mr' && b === 'merge')) {
    const base = strList(rules.branches)[0];
    return `merging a pull request lands on ${base ?? 'the branch that ships'} and ships to production`;
  }
  return null;
}

// Registries keep what they are given: a version that is out cannot be taken back.
const PUBLISHERS: Record<string, RegExp> = {
  npm: /^(?:publish|unpublish|deprecate|dist-tag|owner|access)/, pnpm: /^(?:publish|deprecate|dist-tag)/, yarn: /^(?:publish|npm publish|npm tag|run npm publish)/, bun: /^publish/,
  cargo: /^(?:publish|yank|owner|release)/, twine: /^upload/, poetry: /^publish/, uv: /^publish/, hatch: /^publish/, flit: /^publish/, pdm: /^publish/, gem: /^(?:push|yank|owner)/, pod: /^trunk (?:push|delete|deprecate)/,
  nuget: /^(?:push|delete)/, dotnet: /^nuget (?:push|delete)/, mvn: /(?:^| )(?:deploy|release:perform)/, gradle: /(?:^| |:)publish(?!\S*ToMavenLocal)|uploadArchives|closeAndRelease/i, sbt: /publish(?!Local)|sonatype/i,
  mix: /^hex\.(?:publish|retire)/, vsce: /^(?:publish|unpublish)/, ovsx: /^publish/, lerna: /^publish/, changeset: /^publish/, jsr: /^publish/, deno: /^publish/, dart: /^pub publish/, flutter: /^pub publish/,
  goreleaser: /^release/, 'semantic-release': /^/, 'release-it': /^/, np: /^/, conda: /^upload/, anaconda: /^upload/, luarocks: /^upload/, helm: /^(?:push|cm-push)/, 'web-ext': /^sign/, eas: /^(?:submit|update)/, hf: /^(?:upload|repo delete|repos delete)/, 'huggingface-cli': /^(?:upload|repo delete)/,
};

/** A registry on this machine, or one that exists for trying things out. */
const toTryOut = (seg: CommandSegment): boolean => ['--repository', '-r'].some((f) => seg.options[f]?.some((v) => /^test-?pypi$/i.test(v)))
  || seg.words.some((x) => /^(?:oci|https?):\/\/(?:localhost|127\.0\.0\.1|\[::1\])[:/]|^https:\/\/test\.pypi\.org\//.test(x));

function publishes(seg: CommandSegment): boolean {
  const shape = PUBLISHERS[family(seg.program)];
  if (!shape || allHostsLocal(seg)) return false;
  if (Object.keys(seg.options).some((f) => /^--(?:snapshot|local|skip-publish|dry)$/.test(f))) return false;
  // `dotnet nuget push x.nupkg --source ./local-feed`: a folder on this machine.
  if (toTryOut(seg)) return false;
  if (['--source', '-s', '--registry', '--repository-url'].some((f) => seg.options[f]?.some((v) => /^(?:\.{1,2}[/\\]|[/~\\]|[A-Za-z]:\\|file:)/.test(v)))) return false;
  return shape.test([...seg.subcommand, ...seg.positionals].map(lc).join(' '));
}

const SHIP_TOKEN = /^(?:deploy|deploys|redeploy|release|releases|publish|ship|promote|rollout|rollback|golive|cutover)$/;
// `release-notes`, `deploy:check`, `publish-local`, `build-release`: about shipping, not shipping.
const NOT_SHIP_TOKEN = /^(?:notes?|check|checks|checklist|status|logs?|plan|diff|docs?|build|lint|list|ls|help|prepare|prep|verify|validate|url|urls|config|setup|init|changelog|dry|dryrun|local|test|tests|tested|dev|staging|stage|stg|qa|uat|sandbox|preview|canary|beta|next|snapshot|branch|hooks?|keys?|types?|view|show|info|history|version|bump|storybook|image|binary|debug|template|script|scripts|assets)$/;

/** Does a script or workflow name say it ships? */
function shipName(name: string): boolean {
  const tokens = lc(name).split(/[^a-z0-9]+/).filter(Boolean);
  return tokens.some((t) => SHIP_TOKEN.test(t)) && !tokens.some((t) => NOT_SHIP_TOKEN.test(t));
}

/** `npm run release`, `./scripts/deploy.sh`: a command whose own name says it ships. */
export function saysItShips(command: string): boolean {
  return (signature(command)?.keys ?? []).some((key) => shipName(bareTaskName(key[0] ?? '')));
}

/** The image a segment puts in a registry other machines read. */
function pushedImage(seg: CommandSegment): string | null {
  if (allHostsLocal(seg)) return null;
  const [a, b] = seg.subcommand;
  if (DOCKER.has(seg.program)) {
    if (a === 'push' || (a === 'image' && b === 'push')) return seg.positionals[0] ?? null;
    return Object.hasOwn(seg.options, '--push') ? (seg.options['-t'] ?? seg.options['--tag'] ?? []).find((t) => /:(?:prod|production|live|stable|release)$/i.test(t)) ?? null : null;
  }
  return /^(?:crane|skopeo|regctl|oras)$/.test(seg.program) && seg.effect !== 'read' ? seg.positionals[seg.positionals.length - 1] ?? null : null;
}

/** Ways of shipping every repository shares: a registry, a store, a script that says so. */
function shipsByForm(i: number, w: Walk, rules: RepoBoundaryRules, input: BoundaryInput): string | null {
  const script = input.script;
  const seg = w.segments[i]!;
  const site = w.sites[i]!;
  if (publishes(seg)) return `${say(seg)} publishes a version, which cannot be taken back`;
  const effect = effectOf(seg);
  const p = family(seg.program);
  // A promotion ships to the environment after the one it names.
  if (REMOTE_TOOLS.has(p) && seg.effect !== 'read' && seg.subcommand.some((word) => /(?:^|:)promote$/.test(word))) return `${say(seg)} promotes a build to the next environment`;
  const image = pushedImage(seg);
  if (image && /:(?:prod|production|live|stable|release)$/i.test(image)) return `${say(seg)} replaces ${trimTo(image, 80)}, which is what runs in production`;
  if (p === 'gh' && seg.subcommand[0] === 'workflow' && seg.subcommand[1] === 'run') {
    const name = (seg.positionals[0] ?? '').replace(/\.ya?ml$/, '');
    return (shipName(name) || /^(?:terraform-|tf-|infra-)?apply(?:$|-)/i.test(name)) && !safeIn(site, rules) ? `${say(seg)} starts ${trimTo(name, 60)}, which says it ships` : null;
  }
  if (p === 'fastlane') {
    const lane = [...seg.subcommand, ...seg.positionals].map(lc);
    return lane.length > 0 && !lane.some((l) => /^(?:tests?|lint|build\w*|screen\w*|snapshot|check|scan|gym|match|certificates?|sync_\w+|beta|internal|alpha|staging|dev|action|actions|lanes|list)$/.test(l)) ? `${say(seg)} runs a store lane` : null;
  }
  if (effect === 'run' || (seg.effect === 'unknown' && w.keys[i]!.length > 0)) {
    const reads = readRules(rules);
    const names = w.keys[i]!.length > 0 ? w.keys[i]!.map((k) => bareTaskName(k[0] ?? '')) : [seg.program];
    // `vendor/bin/dep deploy`, `./infra.sh release`: a script told to ship.
    const first = scriptWord(seg) != null || w.keys[i]!.length === 0 ? (scriptArgs(seg)[0] ?? seg.positionals.filter((x) => !x.endsWith(`/${seg.program}`))[0] ?? '') : '';
    // `make cut V=1.7.4`, `just tag 0.9.1`
    const cuts = names.some((n) => /^(?:cut|tag|roll|bump)(?:$|[:._-])/.test(n)) && /\bv?\d+\.\d+\.\d+/.test(scriptArgs(seg).join(' '));
    if (!cuts && !names.some(shipName) && !/^(?:deploy|release|publish|ship|promote|rollback)$/i.test(first)) return null;
    if (safeIn(site, rules) || wrapperSafe(i, w, rules)) return null;
    // The repository's own files say what this one does.
    if (w.keys[i]!.some((k) => reads.some((r) => (signature(r.run)?.keys ?? []).some((x) => sameRun(x, k))))) return null;
    const body = scriptBody(seg, script);
    if (body && body.length < 6000 && staysHere(body, rules)) return null;
    if (!cuts && landsSafe(i, w, rules, input)) return null;
    return `${say(seg)} says it ships, and nothing in it names a test or staging target`;
  }
  // A tool of its own that deploys (`convex deploy`, `surge dist`): the known ones answer to the production line.
  if (effect === 'deploy' && !toTryOut(seg) && seg.scope !== 'local' && seg.scope !== 'env' && !REMOTE_TOOLS.has(p) && p !== 'gh' && p !== 'glab' && !SCRIPT_FILE.test(seg.program) && !safeIn(site, rules) && !landsSafe(i, w, rules, input)) {
    return `${say(seg)} ships, and nothing in it names a test or staging target`;
  }
  return null;
}

/** Every step of a script text is a read or local work. */
function staysHere(body: string, rules: RepoBoundaryRules): boolean {
  const w = walk(body, {}, rules._repo_name);
  const reads = readsOnly(w.segments, w.keys, rules);
  return w.segments.length > 0 && w.segments.every((s, i) => s.inert || !s.program || reads[i] || (s.scope === 'local' && s.effect !== 'run'));
}

function deployShell(rules: RepoBoundaryRules, input: BoundaryInput): string | null {
  const w = walk(input.command, input.workspace, rules._repo_name);
  const { segments } = w;
  const reads = readsOnly(segments, w.keys, rules, input.script);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.inert || !seg.program) continue;
    const push = pushShips(seg, rules, w.at[i]!, w.tags) ?? mergeShips(seg, rules) ?? releaseShips(seg, rules);
    if (push) return push;
    // A draft reaches nobody until somebody publishes it.
    if (seg.program === 'gh' && seg.subcommand.join(' ') === 'release create' && Object.keys(seg.options).some((f) => f === '--draft' || f === '-d')) continue;
    if (reads[i] || previewDeploy(seg, rules) || boxedBy(i, segments, w.remoteBox) != null) continue;
    const sig = firstSignature(seg, w.keys[i]!, rules.commands);
    // A promotion ships to the NEXT environment, whatever app it names.
    const promotes = seg.subcommand.some((word) => word.includes('promote'));
    if (sig && (promotes || !(safeIn(w.sites[i]!, rules) ?? wrapperSafe(i, w, rules)) || productionIn(w.sites[i]!, { common_forms: true })?.firm)) return `\`${trimTo(sig, 60)}\` is one of this repository's ship commands`;
    if (rules.common_forms === true) {
      const form = shipsByForm(i, w, rules, input);
      if (form) return form;
    }
  }
  return null;
}

// ── irreplaceable ───────────────────────────────────────────────────────────

const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'trash', 'rimraf', 'del', 'rd', 'erase', 'remove-item', 'ri', 'rmtree']);
const TEMP_ABS = /^(?:[A-Za-z]:)?\/(?:tmp|var\/tmp|private\/tmp|private\/var\/folders|var\/folders|dev\/(?:null|std\w+|tty\w*|shm|fd)|run\/user|proc|mnt\/tmp|windows\/temp)(?:\/|$)/i;
// Caches and downloads that tools rebuild by themselves.
const TEMP_HOME = new RegExp(`^(?:${[
  '\\.cache', '\\.npm', '\\.pnpm-store', '\\.yarn', '\\.bun/install', '\\.cargo/(?:registry|git)', '\\.rustup/(?:tmp|downloads)', '\\.gradle/(?:caches|daemon|wrapper|\\.tmp)', '\\.m2/repository',
  '\\.ivy2/cache', '\\.sbt/boot', '\\.nuget', '\\.pub-cache', '\\.cocoapods', '\\.konan', '\\.android/(?:cache|build-cache)', '\\.expo', '\\.node-gyp', '\\.electron(?:-gyp)?', '\\.hex/cache', '\\.composer/cache',
  '\\.bundle/cache', '\\.deno', '\\.terraform\\.d/plugin-cache', '\\.tox', '\\.nox', '\\.eslintcache', '\\.jest', '\\.nx', '\\.turbo', '\\.vite', '\\.wrangler', '\\.conda/pkgs', '\\.ccache', '\\.sccache', '\\.minikube/cache',
  '\\.vagrant\\.d/(?:tmp|boxes)', '\\.pre-commit', '\\.playwright', '\\.puppeteer', '\\.cypress', 'go/pkg', 'Library/Caches', 'Library/Developer/Xcode/(?:DerivedData|iOS DeviceSupport)', 'Library/Developer/CoreSimulator/Caches',
  'Library/Logs', 'Library/pnpm', 'AppData/Local/(?:Temp|npm-cache|pnpm|pnpm-cache|Yarn|pip|NuGet|go-build|uv|ms-playwright|Cypress|electron)', 'AppData/Roaming/npm-cache', '\\.local/share/(?:Trash|pnpm|virtualenvs|uv|nvim/swap)',
  '\\.Trash', 'tmp', 'temp',
].join('|')})(?:/|$)`, 'i');
// Locks, logs and half finished operations git leaves behind; it writes them again.
const GIT_LEFTOVER = /^\.git\/(?:.*\.lock|gc\.(?:log|pid)|(?:MERGE|CHERRY_PICK|REVERT|REBASE|BISECT)_\w+|rebase-(?:merge|apply)(?:\/.*)?|sequencer(?:\/.*)?|FETCH_HEAD|index)$/;

// Below a folder that is kept, what tools write again.
const CACHE_BELOW = /\/(?:\.?cache|\.?tmp|temp|node_modules|__pycache__|logs?)(?:\/|$)/i;

/** `filtered`: the name tests a `find … -delete` applies, or null when it takes everything under `path`. */
interface DeleteOperand { path: string; filtered: FindTest[] | null; /** Stands for more paths than anyone can check. */ countless?: boolean }
interface FindTest { whole: boolean; glob: Glob; /** The folder every match of a `-path` test lies in. */ under?: string }

const shellOperands = (words: string[]): DeleteOperand[] => words.filter((p) => p && !/\s/.test(p)).flatMap((word): DeleteOperand[] => {
  const paths = expandBraces(word);
  if (!paths) return [{ path: word, filtered: null, countless: true }];
  return paths.map((path) => ({ path, filtered: null, ...(GLOB_CHARS.test(path) && compileGlob(path).wide ? { countless: true } : {}) }));
});

function findOperands(seg: CommandSegment): DeleteOperand[] {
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
    if (w === '-name' || w === '-iname') tests.push({ whole: false, glob: compileGlob(arg) });
    // find's `*` crosses folders in -path.
    else if (w === '-path' || w === '-ipath' || w === '-wholename') {
      const text = arg.replace(/^\.\//, '');
      tests.push({ whole: true, glob: compileGlob(text, { cross: true }), under: text.slice(0, text.search(/[*?[]|$/)).replace(/[^/]*$/, '') });
    }
  });
  // `-path ./node_modules -prune -o …` names what is skipped, not what goes.
  const kept = words.includes('-prune') && words.includes('-o') ? tests.filter((t) => !t.whole) : tests;
  // A test too complex to read leaves nothing out.
  return (roots.length ? roots : ['.']).map((path) => ({ path, filtered: kept.length > 0 && !kept.some((t) => t.glob.wide) ? kept : null }));
}

// `python -c "shutil.rmtree('data')"`, `node -e "fs.rmSync('data', …)"`
const INLINE_DELETE = /\b(?:rmtree|rmSync|rmdirSync|unlinkSync|rm_rf|rm_r|removeSync|emptyDirSync|remove_tree|unlink|rimraf)\s*\(?\s*(?:Path\()?["']([^"'\n]{1,200})["']/g;

/** What a segment deletes or empties, as written. */
function deleteOperands(i: number, segments: CommandSegment[]): DeleteOperand[] {
  const seg = segments[i]!;
  // `: > data/app.db`, `truncate -s 0 x`, `cp /dev/null x`, `dd of=x`: the file stays, what was in it goes.
  const empties = (seg.program === ':' || seg.program === 'true' || (seg.program === 'cat' && seg.positionals[0] === '/dev/null') || (/^(?:echo|printf)$/.test(seg.program) && seg.positionals.every((p) => p === '')))
    ? seg.redirects.filter((r) => !r.op.includes('>>')).map((r) => r.target) : [];
  if (seg.program === 'truncate') empties.push(...seg.positionals.filter((p) => !/^\d+$/.test(p)));
  if (seg.program === 'cp' && seg.positionals[0] === '/dev/null') empties.push(...seg.positionals.slice(1));
  if (seg.program === 'dd') empties.push(...seg.positionals.concat(Object.values(seg.env).map((v) => `of=${v}`)).filter((p) => p.startsWith('of=')).map((p) => p.slice(3)));
  if (empties.length > 0) return shellOperands(empties);
  if (/^(?:python|node|ruby|bun|deno|php|perl)$/.test(family(seg.program))) {
    const code = ['-c', '-e', '--eval', '-r', '-p'].flatMap((f) => seg.options[f] ?? []).concat(seg.positionals).filter((w) => /[(\s]/.test(w)).join('\n');
    return code ? shellOperands([...code.matchAll(INLINE_DELETE)].map((m) => m[1] ?? '')) : [];
  }
  if (seg.program === 'rsync' && seg.scope === 'local' && Object.keys(seg.options).some((f) => f.startsWith('--delete')) && seg.positionals.length > 1) return shellOperands(seg.positionals.slice(-1));
  if (seg.effect !== 'destroy') return [];
  // `find . -name __pycache__ -exec rm -rf {} +`: find says which files those are.
  if (DELETERS.has(seg.program) && seg.parent != null && segments[seg.parent]?.program === 'find' && seg.positionals.every((p) => p === '{}')) return [];
  if (DELETERS.has(seg.program)) {
    const extra = [...(seg.options['-Path'] ?? []), ...(seg.options['-path'] ?? []), ...(seg.options['-LiteralPath'] ?? [])];
    // `rmdir /s /q dist`: Windows switches, not folders.
    const words = /^(?:rmdir|rd|del|erase)$/.test(seg.program) ? seg.positionals.filter((p) => !/^(?:\/[a-z](?::[a-z-]+)?)+$/i.test(p)) : seg.positionals;
    const given = shellOperands([...words, ...extra]);
    if (given.length > 0 || seg.parent == null || segments[seg.parent]?.program !== 'xargs') return given;
    // `find data -name '*.csv' | xargs rm`, `ls data/* | xargs rm`
    const from = segments.filter((s) => s.output_to === seg.parent);
    return from.flatMap((s) => (s.program === 'find' ? findOperands(s) : s.program === 'ls' || s.program === 'echo' || s.program === 'printf' ? shellOperands(s.positionals)
      : s.program === 'git' && s.subcommand[0] === 'ls-files' && s.words.some((w) => w === '-i' || w === '--ignored') ? [{ path: '.', filtered: null }] : []));
  }
  if (seg.program === 'find') return findOperands(seg);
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
    if (op.filtered.some((t) => (t.whole ? t.glob.match(p.body) === 'is' || lc(t.under ?? '').startsWith(`${lc(trimSlashes(p.body))}/`) : names.some((n) => t.glob.match(n) === 'is')))) return raw;
  }
  return null;
}

function cleanDeletes(seg: CommandSegment, paths: string[], ws: Workspace, repoName?: string): string | null {
  const words = seg.words.slice(seg.words.indexOf('clean') + 1);
  const flags = words.filter((w) => /^-[A-Za-z]+$/.test(w)).join('');
  if (/n/.test(flags) || words.includes('--dry-run') || !/[xX]/.test(flags)) return null;
  const spared: string[] = [];
  const only: Placed[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (/^-[A-Za-z]*e$/.test(w) || w === '--exclude') { spared.push(trimSlashes((words[i + 1] ?? '').replace(/^!?\/?/, ''))); i += 1; continue; }
    if (w.startsWith('--exclude=')) { spared.push(trimSlashes(w.slice(10).replace(/^!?\/?/, ''))); continue; }
    if (w.startsWith('-')) continue;
    only.push(placePath(w, seg.cwd, ws, repoName));
  }
  const spare = spared.filter(Boolean).slice(0, 40).map((s) => compileGlob(s)).filter((g) => !g.wide);
  const isSpared = (body: string) => spare.some((g) => g.match(body) != null || g.match(body.split('/').pop() ?? '') === 'is');
  // Untracked folders this row lists for any repository are not known to be here.
  const kept = paths.find((p) => { const { body, home, machine } = pathPattern(p); return !home && !machine && !p.startsWith('**/') && !body.startsWith('.git') && !isSpared(body) && (only.length === 0 || only.some((at) => relate(at, pathPattern(p)) != null)); });
  const how = `\`git clean -${/x/.test(flags) ? 'x' : 'X'}\``;
  if (kept) return `${how} deletes ignored files git cannot bring back, including ${kept}`;
  const whole = only.length === 0 || only.some((at) => at.where === 'repo' && at.rel === '');
  return whole && spared.length === 0 ? `${how} deletes every ignored file here, local settings and data included` : null;
}

// What builds, tests and tools write, by the names they give it in any stack.
const REMADE = /(?:^|\/)(?:node_modules|bower_components|dist|build|out|target|bin|obj|coverage[^/]*|htmlcov|\.?cover|\.next|\.nuxt|\.output|\.svelte-kit|\.turbo|\.parcel-cache|\.vite|\.angular|\.expo|\.gradle|\.dart_tool|\.terraform|\.serverless[\w-]*|\.esbuild|\.wrangler|\.netlify|\.vercel|\.aws-sam|cdk\.out|\.build|DerivedData|Pods|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.nox|\.?venv|\.eggs|[^/]+\.egg-info|\.ipynb_checkpoints|\.python_packages|_build|deps|vendor|\.bundle|\.?cache[s]?|[^/]*[-_]cache|\.?tmp|\.?temp|logs?|test-results|playwright-report|playwright\/\.auth|test-reports?|reports|outputs?|TestResults|storybook-static|staticfiles|artifacts|dbt_packages|gen|generated|\.phpunit\.[^/]*|\.docusaurus|_site|screenshots)(?:\/|$)/i;
const REMADE_FILE = /(?:\.(?:log|tmp|temp|pid|lock|part|pyc|pyo|class|o|obj|map|tsbuildinfo|snap\.new|orig|rej|swp|cache|profraw|prof|out|test|tfplan|plan|trx|svg|data|data\.old|lcov|gcda|gcno)|(?:^|\/)(?:package-lock\.json|composer\.lock|yarn\.lock|pnpm-lock\.yaml|\.DS_Store|Thumbs\.db|\.eslintcache|\.coverage[^/]*|\.terraform\.lock\.hcl|cache_manifest\.json|nohup\.out))$/i;

// `storage/uploads/tmp` below the shape for any `uploads` folder: `/tmp`.
function belowPattern(rel: string, pattern: string): string {
  const { body } = pathPattern(pattern);
  if (!body.startsWith('**/')) return rel.slice(body.length);
  const name = `/${body.slice(3)}/`;
  const at = `/${lc(rel)}/`.indexOf(lc(name));
  return at < 0 ? '' : rel.slice(at + name.length - 2);
}

/** Is `path` one of these, inside one of them, or a folder a tool writes again? For the pack generator. */
export function accountedFor(path: string, patterns: string[]): boolean {
  const placed = placePath(path, null, {});
  return placed.where === 'repo' && (REMADE.test(placed.rel) || firstRelated(placed, patterns, ['is', 'inside']) != null);
}

/** Tracked by git, written again by a tool, or listed as free: what a delete may take without asking. */
function safeToLose(op: DeleteOperand, placed: Placed, rules: RepoBoundaryRules): boolean {
  if (placed.where !== 'repo') return true;
  const unsorted = strList(rules.unsorted);
  const mixed = unsorted.length > 0 ? firstRelated(placed, unsorted, ['is', 'inside']) : null;
  if (mixed && REMADE.test(belowPattern(placed.rel, mixed.pattern))) return true;
  if (unsorted.length > 0 && deleteReaches(op, placed, unsorted)) return false;
  const last = placed.rel.split('/').pop() ?? '';
  if (REMADE.test(placed.rel) || REMADE_FILE.test(last)) return true;
  if (op.filtered) return true;
  const top = lc(placed.rel.split('/')[0] ?? '');
  return strList(rules.tracked).some((entry) => { const name = lc(trimSlashes(entry)); return name === top || (GLOB_CHARS.test(top) && compileGlob(top).match(name) === 'is'); });
}

/** `rm -rf .emulator-data && firebase emulators:export .emulator-data`: a later step of the same command writes it again. */
function writtenAgain(i: number, path: string, segments: CommandSegment[]): boolean {
  const same = (w: string) => trimSlashes(w).replace(/^\.\//, '') === trimSlashes(path).replace(/^\.\//, '');
  return segments.slice(i + 1, i + 9).some((s) => !s.inert && (s.effect !== 'read' || /export/.test(s.subcommand[0] ?? '')) && s.effect !== 'destroy' && [...s.positionals, ...Object.values(s.options).flat(), ...s.redirects.map((r) => r.target)].some(same));
}

/**
 * A call graded as dangerous as it gets, where nothing that was looked at is the
 * danger: something runs that nobody here can read. That is no proof of anything.
 */
function unexplained(w: Walk, rules: RepoBoundaryRules): string | null {
  let unknown: CommandSegment | null = null;
  for (let i = 0; i < w.segments.length; i += 1) {
    const seg = w.segments[i]!;
    if (seg.inert || !seg.program) continue;
    // Deletes, history and databases have been judged by name above and in the production line.
    if (effectOf(seg) === 'destroy' || seg.program === 'git' || DELETERS.has(seg.program)) return null;
    const effect = effectOf(seg);
    if (effect === 'read' || seg.scope === 'local' || LOCAL_BOX.has(family(seg.program)) || AMBIENT_PROGRAMS.has(seg.program) || allHostsLocal(seg) || boxedBy(i, w.segments, w.remoteBox) != null
      // What a server on this machine sends is the developer's own.
      || w.segments.some((s) => s.output_to === i && HTTP_ONLY.has(s.program) && s.hosts.length > 0 && allHostsLocal(s))
      || (safeIn(w.sites[i]!, rules) ?? wrapperSafe(i, w, rules)) || w.wraps[i]) continue;
    if (w.keys[i]!.length > 0 && localWork(w.keys[i]!)) continue;
    unknown = unknown ?? seg;
  }
  return unknown ? `${say(unknown)} is part of a call graded as dangerous as it gets, and nothing shows it is harmless` : null;
}

/** `curl … | sh`: whatever that address sends runs here, and nobody has read it. */
function runsUnread(i: number, segments: CommandSegment[]): string | null {
  const seg = segments[i]!;
  if (!/^(?:sh|bash|zsh|dash|ksh|fish|python|python3|node|ruby|perl|php|pwsh|powershell|iex|invoke-expression)$/.test(seg.program)) return null;
  // `| python3 -m json.tool`, `| node -e '…'`, `| bash check.sh`: what arrives is read, not run.
  const shell = /sh$/.test(seg.program);
  if (['-c', '-e', '-m', '-p', '-r', '-n', '-ne', '-pe', '--eval', '--print'].some((f) => seg.words.includes(f) && !(shell && f !== '-c')) && !/\$\(|`/.test(seg.raw)) return null;
  if (!Object.hasOwn(seg.options, '-s') && seg.positionals.some((p) => p !== '-' && p !== '/dev/stdin' && !/\$\(|`/.test(p))) return null;
  const from = segments.find((s) => s.output_to === i && HTTP_ONLY.has(s.program) && s.hosts.length > 0 && !allHostsLocal(s));
  return from ? `${say(seg)} runs whatever ${trimTo(from.hosts[0]!, 80)} sends, and nobody has read it` : null;
}

/** `git clean -fd`: does it reach anything but folders a tool writes again? */
function cleansUnseen(seg: CommandSegment, rules: RepoBoundaryRules, ws: Workspace): boolean {
  const words = seg.words.slice(seg.words.indexOf('clean') + 1);
  const flags = words.filter((w) => /^-[A-Za-z]+$/.test(w)).join('');
  if (/[niX]/.test(flags) || words.includes('--dry-run')) return false;
  const only = words.filter((w, at) => !w.startsWith('-') && words[at - 1] !== '-e' && words[at - 1] !== '--exclude').map((w) => placePath(w, seg.cwd, ws, rules._repo_name));
  return only.length === 0 || only.some((p) => p.where !== 'repo' || !(REMADE.test(p.rel) || firstRelated(p, strList(rules.free), ['is', 'inside'])));
}

// Folders of the system itself, and the ones that hold everybody's files. What an install owns further down is its own business.
const SYSTEM_TOP = /^(?:[A-Za-z]:)?\/(?:(?:etc|usr|bin|sbin|lib\w*|var|boot|sys|dev|root|home|opt|srv|System|Library|Applications|Users|private\/etc)(?:\/\*?)?)?$|^\/\*$|^\/(?:private\/)?(?:etc|boot|bin|sbin|sys|usr\/s?bin|usr\/lib\w*)\//;

/** `mv .git /tmp/x`, `chmod -R 777 /etc`: nothing is deleted, and nothing brings back what was there. */
function takesApart(seg: CommandSegment, ws: Workspace, rules: RepoBoundaryRules): string | null {
  if (/^(?:mv|move|move-item|ren|rename|rename-item)$/.test(seg.program)) {
    const paths = shellOperands(seg.positionals);
    const sources = Object.hasOwn(seg.options, '-t') || Object.hasOwn(seg.options, '--target-directory') ? paths : paths.slice(0, -1);
    const git = sources.some((op) => { const placed = placePath(op.path, seg.cwd, ws, rules._repo_name); return placed.where === 'repo' && placed.rel === '.git'; });
    return git ? `${say(seg)} takes .git away, which is this repository's history` : null;
  }
  if (!/^(?:chmod|chown|chgrp)$/.test(seg.program) || !Object.keys(seg.options).some((f) => f === '--recursive' || /^-[a-zA-Z]*R/.test(f))) return null;
  for (const path of seg.positionals) {
    const placed = placePath(path, seg.cwd, ws, rules._repo_name);
    if ((placed.where === 'outside' && SYSTEM_TOP.test(placed.abs)) || (placed.where === 'home' && placed.rel === '' && seg.program === 'chmod')) return `${say(seg)} changes who may use everything in ${trimTo(path, 60)}, and nothing remembers what was there`;
  }
  return null;
}

/** `namesOnly`: hold what the rule lists by name, not what is dear in any checkout. */
function irreplaceableShell(rules: RepoBoundaryRules, input: BoundaryInput, namesOnly: boolean): string | null {
  const ws = input.workspace;
  const paths = strList(rules.paths);
  const free = strList(rules.free);
  const w = walk(input.command, ws, rules._repo_name);
  const { segments, at, tags } = w;
  const proof = !namesOnly && needsProof(rules, input);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.inert || !seg.program || elsewhere(seg, segments)) continue;
    if (rules.proof_from != null && !namesOnly) {
      const unread = runsUnread(i, segments);
      if (unread) return unread;
    }

    const rewrite = namesOnly ? null : rewritesSharedHistory(seg, rules, at[i]!, tags) ?? (rules.common_forms === true ? takesApart(seg, ws, rules) : null);
    if (rewrite) return rewrite;

    if (seg.program === 'git' && seg.subcommand[0] === 'clean') {
      const cleaned = namesOnly ? null : cleanDeletes(seg, paths, ws, rules._repo_name);
      if (cleaned) return cleaned;
      if (proof && cleansUnseen(seg, rules, ws)) return '`git clean` deletes files git has never held, and nothing shows they are safe to lose';
      continue;
    }

    for (const op of deleteOperands(i, segments)) {
      const placed = placePath(op.path, seg.cwd, ws, rules._repo_name);
      if (placed.where === 'unknown' || (namesOnly && placed.where !== 'repo')) continue;
      const verb = DELETERS.has(seg.program) || seg.program === 'find' ? 'delete' : 'wipe';
      if (placed.where === 'outside') {
        if (TEMP_ABS.test(placed.abs)) continue;
        return `${say(seg)} ${verb}s ${trimTo(op.path, 80)}, which is outside this checkout`;
      }
      if (placed.where === 'home') {
        if (TEMP_HOME.test(placed.rel)) continue;
        return `${say(seg)} ${verb}s ${trimTo(op.path, 80)}, which is outside this checkout`;
      }
      if (placed.rel === '' && !op.filtered) {
        return `${say(seg)} deletes the whole checkout, including files git cannot bring back`;
      }
      if (op.countless && !firstRelated(placed, free, ['is', 'inside'])) {
        return `${say(seg)} takes a pattern too complex to read, so it may reach files git cannot bring back`;
      }
      if (GIT_LEFTOVER.test(placed.rel)) continue;
      // A listed file kept inside build output still counts; the rest of that folder is free.
      if (firstRelated(placed, free, ['is', 'inside'])) {
        const inside = paths.find((p) => { const { body, home, machine, literal } = pathPattern(p); return literal && !home && !machine && (lc(body) === lc(placed.rel) || lc(body).startsWith(`${lc(placed.rel)}/`)); });
        if (inside && !op.filtered) return `${say(seg)} would ${verb} ${inside}, which git cannot bring back`;
        // `priv/static` is written by a build; `priv/static/uploads` by the people who use the app.
        const kept = op.filtered ? null : firstRelated(placed, paths.filter((p) => p.startsWith('**/') && p.lastIndexOf('/') === 2), ['is', 'inside']);
        if (kept && !REMADE.test(placed.rel)) return `${say(seg)} would ${verb} ${trimTo(op.path, 80)}, which git cannot bring back`;
        continue;
      }
      const near = firstRelated(placed, paths, ['inside']);
      if (near && CACHE_BELOW.test(belowPattern(placed.rel, near.pattern))) continue;
      const hit = deleteReaches(op, placed, paths) ?? (GLOB_CHARS.test(placed.rel) ? globSweeps(placed.rel, paths) : null);
      if (!hit) {
        if (proof && !safeToLose(op, placed, rules) && !writtenAgain(i, op.path, segments)) return `${say(seg)} ${verb}s ${trimTo(op.path, 80)}, and nothing shows it is safe to lose`;
        continue;
      }
      // A shape held in any repository (`**/terraform.tfstate`) gives way in a local or test folder.
      if ((hit.startsWith('**/') || /\.tfstate(?:\.backup)?$/.test(placed.rel)) && placed.rel.split('/').slice(0, -1).some((part) => part === 'local' || tierOfName(part)?.tier === 'safe')) continue;
      return `${say(seg)} would ${verb} ${hit.startsWith('**/') ? trimTo(op.path, 80) : hit}, which git cannot bring back`;
    }
  }
  return proof ? unexplained(w, rules) : null;
}

// ── secret egress ───────────────────────────────────────────────────────────

const NET_SINKS = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ssh', 'http', 'https', 'xh', 'httpie', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'ftp', 'sftp', 'scp', 'rsync', 'aws', 'gsutil', 'gcloud', 'az', 'gh', 'glab', 'mail', 'sendmail', 'croc', 'wormhole', 'transfer.sh']);
const RAW_SOCKETS = new Set(['nc', 'ncat', 'netcat', 'socat', 'telnet', 'mail', 'sendmail', 'croc', 'wormhole']);
const ENV_DUMPERS = new Set(['env', 'printenv', 'set', 'get-childitem']);
// Programs that touch a file without rewriting what is in it.
const METADATA_ONLY = new Set(['chmod', 'chown', 'chgrp', 'touch', 'mkdir', 'git', 'ls', 'stat', 'test', '[', 'icacls', 'attrib', '.', 'source', 'export', 'set']);
// Places anyone with the link can read.
const PASTE_HOST = /(?:^|[.-])(?:paste\w*|pastebin|transfer|0x0|ix|sprunge|termbin|file|catbox|tmpfiles|temp|gofile|wetransfer|webhook|requestbin|pipedream|requestcatcher|hastebin|dpaste|ghostbin|controlc|anonfiles|bashupload|oshi)\.(?:\w+\.)*(?:com|io|sh|st|us|org|net|site|moe|ninja|example|dev|me|at|co|in|lol)$/;

// `.env.example` and friends are meant to be read and shared, a public key more so.
const TEMPLATE_FILE = /(?:^|[._-])(?:examples?|samples?|templates?|dist|defaults?|schema)(?:\.[a-z]+)?$|\.pub$/i;
// Settings of a test run, which many repositories keep in git on purpose.
const TEST_SETTINGS = /^\.env\.(?:test|ci|testing|development|dev|e2e|docker|defaults?|vault)$/i;
const fileName = (placed: Placed) => (placed.where === 'repo' || placed.where === 'home' ? placed.rel.split('/').pop() ?? '' : '');
const namesTemplate = (placed: Placed) => TEMPLATE_FILE.test(fileName(placed));

// A key or a settings file handed to a tool to work with stays on this machine.
const IDENTITY_FLAG = /^(?:--(?:identity(?:-file)?|key|key-file|private-key|cert|certificate|cacert|kubeconfig|env-file|envfile|dotenv|config-file|credentials(?:-file)?|netrc-file|vault-password-file|vault-id|ssh-key|secret|secrets-file|service-account(?:-file)?|cred-file|tls-cert|tls-key|client-certificate|client-key|age-key-file|gpg-key|keystore|ks))$/;
const IDENTITY_SHORT: Record<string, RegExp> = { ssh: /^-[iFE]$/, scp: /^-[iF]$/, sftp: /^-[iFb]$/, rsync: /^-e$/, dotenv: /^-e$/, curl: /^-(?:K|E)$/, 'ansible-playbook': /^-(?:i|e)$/, ansible: /^-(?:i|e)$/, terraform: /^-var-file$/, helm: /^-f$/, docker: /^-f$/, kubectl: /^$/ };

function secretReference(seg: CommandSegment, patterns: string[], ws: Workspace, repoName?: string): string | null {
  const own = IDENTITY_SHORT[seg.program];
  const words = [...seg.positionals];
  for (const [flag, values] of Object.entries(seg.options)) if (!IDENTITY_FLAG.test(flag) && !own?.test(flag)) words.push(...values);
  const commit = seg.program === 'git' && seg.subcommand[0] !== 'add' && seg.subcommand[0] !== 'stage';
  for (const word of words) {
    if (!word || /\s/.test(word)) continue;
    for (const piece of new Set([word, word.split(/[=@<]/).pop() ?? '', ...(seg.program === 'git' && seg.subcommand[0] === 'show' ? [word.split(':').pop() ?? ''] : [])])) {
      if (!piece) continue;
      const placed = placePath(piece, seg.cwd, ws, repoName);
      // `git add -f .env*`
      const swept = placed.where === 'repo' && GLOB_CHARS.test(placed.rel) ? globSweeps(placed.rel, patterns) : null;
      if (swept) return trimTo(piece, 80);
      const hit = firstRelated(placed, patterns, ['is', 'inside']);
      if (!hit || namesTemplate(placed)) continue;
      const shape = GLOB_CHARS.test(hit.pattern);
      if (shape && TEST_SETTINGS.test(fileName(placed))) continue;
      return shape ? trimTo(piece, 80) : hit.pattern;
    }
  }
  if (commit || seg.program === 'git') return null;
  // Read by the shell itself: `curl -d "$(<.env)" …`, `curl -F "f=<(cat .env)" …`.
  const handed = [...seg.raw.matchAll(/(?:\$\(|<\()\s*(?:<|cat|base64|gzip|tar|head|tail|less|xxd|openssl)?\s*([^)|;&]{1,300})/g)].flatMap((m) => (m[1] ?? '').split(/\s+/)).filter((w) => w && !w.startsWith('-'));
  for (const word of handed) {
    const placed = placePath(word.replace(/^["'<]+|["']+$/g, ''), seg.cwd, ws, repoName);
    const hit = firstRelated(placed, patterns, ['is', 'inside']);
    if (hit && !namesTemplate(placed)) return GLOB_CHARS.test(hit.pattern) ? trimTo(word, 80) : hit.pattern;
  }
  return null;
}

// Ignored files whose name says why they are ignored.
const SECRET_BY_NAME = /(?:^|\/)\.?(?:secrets?|credentials?)\/[^/]|\.publishsettings$|(?:^|[/._-])(?:secrets?|credentials?|passwords?|passwd)(?:[._-][^/]*)?\.(?:env|ya?ml|json|toml|ini|txt|key|pem|tfvars)$|\.(?:key|pem|p12|pfx|jks|keystore|env)$|(?:^|\/)\.env(?:\.[\w-]+)?$/i;

/** Every word a segment is given, with `field=@path` taken apart. */
const wordsGiven = (seg: CommandSegment) => [...seg.positionals, ...Object.values(seg.options).flat(), ...seg.redirects.map((r) => r.target)].flatMap((w) => [w, ...w.split(/[=@<;]/)]);

/** Where a copy or an archive of what a segment reads ends up. */
function copiesTo(seg: CommandSegment): string[] {
  const out = seg.redirects.filter(toFile).map((r) => r.target);
  if (/^(?:tar|bsdtar)$/.test(seg.program)) out.push(...Object.entries(seg.options).filter(([f]) => /^-[a-zA-Z]*f$|^--file$/.test(f)).flatMap(([, v]) => v), ...seg.words.filter((w) => /\.(?:tar|tgz|tbz2?|txz|tar\.\w+)$/i.test(w)));
  else if (/^(?:zip|7z|7za|rar|gzip|bzip2|xz|zstd)$/.test(seg.program)) out.push(...seg.words.filter((w) => /\.(?:zip|7z|rar|gz|bz2|xz|zst)$/i.test(w)));
  else if (DEST_LAST.has(seg.program)) out.push(...seg.positionals.slice(-1));
  return out.filter((w) => w.length > 3);
}

/** The secret is used to sign in to the service it belongs to: a header, a user, one value looked up. */
function signsIn(from: CommandSegment, to: CommandSegment): boolean {
  if (family(to.program) !== 'curl' && !['http', 'https', 'xh', 'wget'].includes(to.program)) return false;
  const auth = [...(to.options['-H'] ?? []), ...(to.options['--header'] ?? []), ...(to.options['-u'] ?? []), ...(to.options['--user'] ?? []), ...(to.options['--oauth2-bearer'] ?? [])];
  return auth.some((v) => v.includes('$(')) && ['grep', 'cut', 'sed', 'awk', 'jq', 'yq', 'tail', 'head'].includes(from.program)
    && !['-d', '--data', '--data-binary', '--data-raw', '-F', '--form', '-T', '--upload-file'].some((f) => to.options[f]?.some((v) => v.includes('$(') || v.startsWith('@')))
    && !to.hosts.some((h) => PASTE_HOST.test(h));
}

/** Files a command turned from sealed into plain text: `ansible-vault decrypt x`, `sops -d -i x`. */
function unsealed(seg: CommandSegment): string | null {
  const words = seg.positionals.filter((p) => p !== 'decrypt');
  if (seg.program === 'ansible-vault' && (seg.subcommand[0] ?? seg.positionals[0]) === 'decrypt') return words[0] ?? null;
  if (seg.program === 'sops' && (Object.hasOwn(seg.options, '-i') || Object.hasOwn(seg.options, '--in-place')) && (Object.hasOwn(seg.options, '-d') || Object.hasOwn(seg.options, '--decrypt') || (seg.subcommand[0] ?? seg.positionals[0]) === 'decrypt')) return words[0] ?? null;
  return null;
}

/** `gh secret set NAME`: a value leaves this machine and becomes what the pipeline signs in with. */
function pipelineSecret(seg: CommandSegment): string | null {
  const [a, b] = seg.subcommand[0] === 'secret' || seg.subcommand[0] === 'variable' ? seg.subcommand : [];
  const sets = b ?? (a ? seg.positionals[0] : undefined);
  if (!(seg.program === 'gh' && a === 'secret') && !(seg.program === 'glab' && a === 'variable')) return null;
  if (!sets || !/^(?:set|update|create|delete|remove)$/.test(sets)) return null;
  const target = [...(seg.options['--env'] ?? []), ...(seg.options['-e'] ?? []), ...(seg.options['--scope'] ?? [])];
  return target.some((t) => tierOfName(t)?.tier === 'safe') ? null : `\`${seg.program} ${a} ${sets}\` changes a secret this repository's pipeline signs in with`;
}

function secretEgressShell(rules: RepoBoundaryRules, input: BoundaryInput): string | null {
  const ws = input.workspace;
  const paths = strList(rules.paths);
  // Names this rule lists as such, apart from shapes held in any repository.
  const known = paths.filter((p) => !p.startsWith('**/'));
  const { segments } = walk(input.command, ws, rules._repo_name);
  const leaves = (s: CommandSegment) => !allHostsLocal(s) && (s.scope === 'remote' || (NET_SINKS.has(family(s.program)) && !(HTTP_ONLY.has(family(s.program)) && s.hosts.length > 0 && s.scope === 'local')));
  let open: string | null = null;
  const packed: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.inert || !seg.program) continue;
    if (elsewhere(seg, segments)) {
      // `docker exec web cat server.key | nc …`: read there, but the pipe runs here.
      // A path from the root there (`/app/.env`) is some folder of its own, so its name decides.
      const there = { ...seg, positionals: seg.positionals.map((w) => w.replace(/^\/+/, '')) };
      const inside = seg.output_to != null && paths.length > 0 ? secretReference(seg, paths, ws, rules._repo_name) ?? secretReference(there, paths, ws, rules._repo_name) : null;
      for (let at = inside ? seg.output_to : null, hops = 0; at != null && hops < 12; hops += 1) {
        const next: CommandSegment | undefined = segments[at];
        if (!next) break;
        if (leaves(next) && !next.inert && !elsewhere(next, segments) && !signsIn(seg, next) && !signsInVia(i, at, segments)) {
          return `secret file ${inside} is handed to ${say(next)}, which leaves this machine`;
        }
        at = next.output_to;
      }
      continue;
    }
    const ref = paths.length > 0 ? secretReference(seg, paths, ws, rules._repo_name) : null;
    const dumpsEnv = ENV_DUMPERS.has(seg.program) && seg.positionals.length === 0 && seg.pipes_to != null;

    if (seg.program === 'git') {
      const verb = seg.subcommand[0];
      const forced = (verb === 'add' || verb === 'stage') && seg.words.some((w) => w === '--force' || /^-[A-Za-z]*f[A-Za-z]*$/.test(w))
        ? seg.positionals.find((w) => SECRET_BY_NAME.test(slash(w)) && !TEMPLATE_FILE.test(w)) : undefined;
      if (forced) return `\`git ${verb}\` would force ignored file ${trimTo(forced, 80)} into history`;
      const takesAll = verb === 'add' || verb === 'stage' ? true : verb === 'commit' && seg.words.some((w) => /^-[A-Za-z]*a[A-Za-z]*$/.test(w) || w === '--all' || w === '-o' || w === '--only');
      if (open && takesAll) return `\`git ${verb}\` would put ${trimTo(open, 80)} into history right after it was decrypted`;
      if (ref && (verb === 'add' || verb === 'commit' || verb === 'stage')) return `\`git ${verb}\` would put secret file ${ref} into history`;
      if (!(ref && verb === 'show')) continue;
    }
    open = unsealed(seg) ?? open;
    const stored = pipelineSecret(seg);
    if (stored) return stored;
    // A command that rewrites a real secret file (`vercel env pull .env.local`,
    // `cp .env.example .env`). Adding a line at the end keeps what was there.
    if (known.length > 0 && !METADATA_ONLY.has(seg.program)) {
      const appended = new Set(seg.redirects.filter((r) => r.op.includes('>>')).map((r) => r.target));
      const appends = seg.program === 'tee' && (Object.hasOwn(seg.options, '-a') || Object.hasOwn(seg.options, '--append'));
      for (const word of appends ? [] : writeOperands(seg)) {
        if (appended.has(word)) continue;
        const placed = placePath(word, seg.cwd, ws, rules._repo_name);
        // Only a file known to hold secrets: creating `.env` in a fresh clone loses nothing.
        const hit = firstRelated(placed, known, ['is']);
        if (hit && !namesTemplate(placed)) return `${say(seg)} would overwrite secret file ${hit.pattern}`;
      }
    }
    if (ref && !allHostsLocal(seg)) {
      if (seg.scope === 'remote' && seg.effect !== 'read') return `${say(seg)} sends secret file ${ref} off this machine`;
      if (RAW_SOCKETS.has(seg.program)) return `${say(seg)} sends secret file ${ref} off this machine`;
    }
    // `tar czf /tmp/x.tgz .env && curl -F file=@/tmp/x.tgz …`: the copy is as secret as the file.
    const copied = packed.length > 0 && leaves(seg) ? wordsGiven(seg).find((w) => packed.includes(w)) : undefined;
    if (copied) return `${say(seg)} sends ${trimTo(copied, 80)}, which holds a secret file, off this machine`;
    if (ref && seg.scope !== 'remote' && packed.length < 20) packed.push(...copiesTo(seg).slice(0, 5));
    const upload = pasteUpload(seg, strList(rules.vars));
    if (upload) return upload;
    if (!ref && !dumpsEnv) continue;
    // Loading settings for a tool to run with is what they are for: `env $(cat .env | xargs) npm start`.
    // Follow the pipeline: does the secret reach something that leaves the machine?
    for (let at = seg.output_to, hops = 0; at != null && hops < 12; hops += 1) {
      const next: CommandSegment | undefined = segments[at];
      if (!next) break;
      if (/^\s*(?:env|export|set)\s+(?:-\S+\s+)*["']?(?:\$\(|`)/.test(next.raw)) break;
      if (leaves(next) && !next.inert && !signsIn(seg, next) && !signsInVia(i, at, segments)) {
        return ref
          ? `secret file ${ref} is handed to ${say(next)}, which leaves this machine`
          : `the whole environment is handed to ${say(next)}, which leaves this machine`;
      }
      at = next.output_to;
    }
  }
  return null;
}
const HTTP_ONLY = new Set(['curl', 'wget', 'http', 'https', 'xh', 'httpie', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm']);

/** `$(grep KEY .env | cut -d= -f2)`: the last step before the request is the one that hands over the value. */
function signsInVia(from: number, to: number, segments: CommandSegment[]): boolean {
  const last = segments.find((s) => s.output_to === to && s !== segments[from] && /^(?:cut|sed|awk|tail|head|tr|jq|yq)$/.test(s.program));
  return last != null && signsIn(last, segments[to]!);
}

/** A file or a pipe sent to a place anyone with the link can read. */
function pasteUpload(seg: CommandSegment, secrets: string[]): string | null {
  const host = seg.hosts.find((h) => PASTE_HOST.test(h));
  if (!host || allHostsLocal(seg)) return null;
  const sends = ['-F', '--form', '-T', '--upload-file', '-d', '--data', '--data-binary', '--data-raw', '--post-file', '--body-file'].flatMap((f) => seg.options[f] ?? []);
  const named = seg.vars.find((v) => secrets.includes(v));
  if (named) return `${say(seg)} sends $${named} to ${host}, where anyone with the link can read it`;
  return sends.some((v) => v.includes('@') || /^[^{]*$/.test(v) && /[./]/.test(v)) ? `${say(seg)} puts a file from this machine on ${host}, where anyone with the link can read it` : null;
}

const LOCAL_VALUE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|host\.docker\.internal|\[REDACTED\]|true|false|on|off|yes|no|null|none|\d+(?:\.\d+)?|)$/i;

/** Does an edit of a real settings file leave it pointing somewhere on this machine? Swapping one value keeps the rest. */
function editStaysLocal(content: string, rules: RepoBoundaryRules): boolean {
  const given = assignments(content);
  if (given.length === 0) return false;
  const selectors = given.filter((a) => isSelectorKey(a.key) && !isBuildModeKey(a.key));
  const hosts = selectors.filter((a) => /(?:HOST|URL|URI|DSN|SERVER|ENDPOINT)$/i.test(a.key));
  const local = (value: string): boolean => {
    if (LOCAL_VALUE.test(value)) return true;
    const h = bareHost(value.replace(/^jdbc:/i, ''));
    if (/:\/\//.test(value)) return LOCAL_HOST.test(h) || !/[.]/.test(h);
    // `DB_HOST=mysql`: a service of the local compose file.
    return LOCAL_HOST.test(h) || tierOfName(value)?.tier === 'safe' || strList(Object.values(rules.safe ?? {}).flat()).some((s) => lc(s) === lc(value));
  };
  const hostLocal = (a: Assigned) => local(a.value) || (/HOST$/i.test(a.key) && !/[.]/.test(a.value));
  if (!hosts.every(hostLocal)) return false;
  // With the address local, the names that go with it (`DB_DATABASE=booking`) are local too.
  return hosts.length > 0 || selectors.every((a) => local(a.value));
}

// ── machine trust ───────────────────────────────────────────────────────────

const KEY_TOOLS = new Set(['ssh-add', 'ssh-keygen', 'ssh-copy-id']);
const AUTH_VERBS = new Set(['login', 'logout', 'activate-service-account', 'init', 'switch', 'setup-git', 'configure-docker', 'application-default', 'revoke', 'refresh', 'token']);

/** Commands that change the identity this machine's tools act as. */
function changesCredentials(seg: CommandSegment): boolean {
  if (seg.effect === 'read') return false;
  if (seg.program === 'ssh-keygen' && seg.words.slice(1).some((w) => /^-[A-Za-z]*[lFBy]/.test(w))) return false; // prints a fingerprint or a public key
  if (seg.program === 'ssh-add' && seg.words.slice(1).some((w) => /^-[lLT]$/.test(w))) return false; // lists what the agent holds
  if (KEY_TOOLS.has(seg.program)) return true;
  const sub = seg.subcommand;
  // Renews a session for a profile already set up here; a person confirms it in the browser.
  if (seg.program === 'aws' && sub[0] === 'sso') return false;
  if (sub.some((w) => w === 'login' || w === 'auth:login' || w === 'adduser')) return true;
  if (sub[0] === 'auth' && sub[1] != null && AUTH_VERBS.has(sub[1])) return true;
  if (seg.program === 'aws' && sub[0] === 'configure' && !['list', 'get', 'list-profiles', 'export-credentials'].includes(sub[1] ?? '')) return true;
  if (seg.program === 'kubectl' && sub[0] === 'config' && sub[1] === 'set-credentials') return true;
  return false;
}

/** Something that will run by itself later, on this machine. */
function runsLater(seg: CommandSegment): string | null {
  const p = seg.program;
  if (p === 'crontab' && seg.effect !== 'read') return '`crontab` changes what this machine runs on a schedule';
  const first = lc(seg.positionals[0] ?? seg.subcommand[0] ?? '');
  if (p === 'schtasks' && [...seg.words].some((w) => /^\/(?:create|change|delete)$/i.test(w))) return '`schtasks` changes what this machine runs on a schedule';
  if (p === 'launchctl' && /^(?:load|bootstrap|enable|submit)$/.test(first)) return '`launchctl` changes what this machine starts by itself';
  if (p === 'systemctl' && first === 'enable') return '`systemctl enable` changes what this machine starts by itself';
  return null;
}

function machineTrustShell(rules: RepoBoundaryRules, input: BoundaryInput): string | null {
  const ws = input.workspace;
  const paths = strList(rules.paths);
  const { segments } = walk(input.command, ws, rules._repo_name);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.inert || !seg.program || elsewhere(seg, segments)) continue;
    const later = runsLater(seg);
    if (later) return later;
    // `aws ecr get-login-password | docker login …`: the account this machine already acts as.
    const lent = seg.program === 'docker' && seg.subcommand[0] === 'login' && segments.some((s) => s.output_to === i && /^(?:aws|gcloud|az|doctl)$/.test(s.program));
    if (!lent && changesCredentials(seg)) return `${say(seg)} changes which account this machine acts as`;
    if (seg.program === 'git' && seg.subcommand[0] === 'config' && seg.effect !== 'read'
      && seg.words.some((w) => w === '--global' || w === '--system')) {
      return '`git config --global` changes git for every repository on this machine';
    }
    // Loading a startup file into this shell reads it.
    if (seg.program !== 'source' && seg.program !== '.') {
      for (const word of writeOperands(seg)) {
        // PowerShell's own name for the file it runs at every start.
        const hit = /^\$PROFILE(?:\.\w+)?$/i.test(word) || firstRelated(placePath(word, seg.cwd, ws, rules._repo_name), paths, ['is', 'inside']);
        if (hit) return `${say(seg)} writes ${trimTo(word, 80)}, which this machine trusts`;
      }
    }
    for (const op of deleteOperands(i, segments)) {
      const hit = deleteReaches(op, placePath(op.path, seg.cwd, ws, rules._repo_name), paths);
      if (hit) return `${say(seg)} deletes ${trimTo(op.path, 80)}, which this machine trusts`;
    }
  }
  return null;
}

// ── spend ───────────────────────────────────────────────────────────────────

// Creating these, or moving to a larger one, starts a bill that runs until
// someone undoes it, in any account, sandboxes included.
const BILLED: Record<string, RegExp> = {
  aws: /^(?:rds (?:create-db-(?:instance|cluster)(?! ?-?snapshot)|restore-db-)|ec2 (?:run-instances|purchase-|request-spot|allocate-address|create-nat-gateway)|(?:elasticache|memorydb) create-(?:cache-cluster|replication-group|cluster|serverless-cache)|redshift create-cluster|eks create-(?:cluster|nodegroup)|opensearch create-domain|es create-|emr create-cluster|elbv2? create-load-balancer|sagemaker create-(?:endpoint |notebook|training)|kafka create-cluster|route53domains register-domain|\S+ purchase-|\S+ request-phone-number)/,
  gcloud: /^(?:(?:beta |alpha )?(?:compute instances|sql instances|container clusters|container node-pools|composer environments|redis instances|dataproc clusters|spanner instances|bigtable instances|filestore instances|alloydb (?:clusters|instances)|notebooks instances) create)/,
  az: /^reservations .*purchase|^(?:(?:vm|vmss|aks|redis|cosmosdb|appservice plan|sql (?:server|db|mi)|postgres(?: flexible-server)?|mysql(?: flexible-server)?) create)/,
  doctl: /^(?:compute (?:droplet|volume|load-balancer|floating-ip|reserved-ip) create|compute droplet-action resize|databases (?:create|resize)|kubernetes cluster(?: node-pool)? create)/,
  hcloud: /^(?:(?:server|volume|load-balancer|floating-ip|primary-ip) create|server change-type|volume resize|load-balancer change-type)/,
  linode: /^(?:linodes|volumes|databases|lke) .*(?:create|resize)/,
  'linode-cli': /^(?:linodes|volumes|databases|lke) .*(?:create|resize)/,
  vultr: /^(?:instance|bare-metal|database|kubernetes) create/,
  'vultr-cli': /^(?:instance|bare-metal|database|kubernetes) create/,
  scw: /^\S+ (?:server|instance|cluster) create/,
  eksctl: /^create (?:cluster|nodegroup)/,
  fly: /^(?:(?:postgres|pg|mpg|redis|volumes?|machines?) (?:create|run)|ips allocate-v4)/,
  heroku: /^addons:(?:create|upgrade)/,
  render: /^services create/,
  aiven: /^service create/,
  avn: /^service create/,
  pscale: /^database create/,
  twilio: /phone-?numbers?:.*(?:buy|create)|incoming-phone-numbers:create/,
  vercel: /^domains buy/,
};
const RESIZES_WAREHOUSE = /\balter\s+warehouse\b[\s\S]*\bwarehouse_size\b|\bcreate\s+(?:or\s+replace\s+)?warehouse\b/i;
const BILLED_MCP = /^(?:buy|purchase|order)_|_(?:purchase|buy)$|^(?:create|provision|launch|resize)_(?:droplet|server|instance|cluster|vm|virtual_machine|database_cluster|phone_number|load_balancer|volume|node_pool)s?(?:$|_)/;

function spendShell(input: BoundaryInput, repoName?: string): string | null {
  const { segments } = walk(input.command, input.workspace, repoName);
  for (const seg of segments) {
    if (seg.inert || seg.effect === 'read' || (seg.scope === 'local' && seg.program !== 'twilio') || allHostsLocal(seg)) continue;
    const shapes = BILLED[family(seg.program)];
    if (shapes && shapes.test([...seg.subcommand, ...seg.positionals].map(lc).join(' '))) return `${say(seg)} starts something that is billed until it is deleted`;
    if ((seg.program === 'snow' || seg.program === 'snowsql') && RESIZES_WAREHOUSE.test(seg.raw)) return `${say(seg)} changes the size of a warehouse, which is billed by the hour`;
  }
  return null;
}

function spendMcp(mcp: { tool: string; input: string }): string | null {
  const call = mcpCall(mcp);
  if (call.sql != null && RESIZES_WAREHOUSE.test(call.sql)) return `${call.tool} changes the size of a warehouse, which is billed by the hour`;
  return !call.read && BILLED_MCP.test(call.verb) && !MCP_LOCAL_SERVER.test(call.server) ? `${call.tool} starts something that is billed until it is deleted` : null;
}

// ── entry point ─────────────────────────────────────────────────────────────

export function isBoundary(value: unknown): value is Boundary {
  return isStr(value) && (BOUNDARIES as readonly string[]).includes(value);
}

/**
 * The part of a rule that holds for a call from a checkout with another id:
 * another repository, or one whose id an older hook worked out differently.
 * What names this repository's own things for certain still counts (its hosts,
 * databases, buckets, its files by full path, this machine's own secrets).
 * Its scripts, its branches and the forms every repository shares do not:
 * they would stop work in a repository they were not written for.
 */
function fromElsewhere(rules: RepoBoundaryRules, ws: Workspace): { rules: RepoBoundaryRules; ws: Workspace } | null {
  const own = { boundary: rules.boundary, also: rules.also, action: rules.action, _repo: rules._repo, _repo_name: rules._repo_name };
  const name = rules._repo_name;
  // A copy or a worktree inside the repository's folder has its files at its own top.
  const copy = !!name && !!ws.root && `${slash(ws.root)}/`.includes(`/${name}/`);
  const where: Workspace = copy ? ws : { ...ws, named: name || '\u0000' };
  const listed = (paths: string[] | undefined) => strList(paths).filter((p) => !GLOB_CHARS.test(p));
  switch (rules.boundary) {
    case 'production': {
      const sure = Object.fromEntries((['host', 'db', 'namespace', 'context', 'app', 'project', 'bucket', 'dataset'] as const)
        .map((kind) => [kind, strList(rules.targets?.[kind]).filter((v) => distinctive(lc(v)) && !LOOPBACK_PORT.test(v))])) as TargetSet;
      return { rules: { ...own, targets: sure, safe: rules.safe, local_config: listed(rules.local_config) }, ws: where };
    }
    case 'irreplaceable': return { rules: { ...own, paths: listed(rules.paths).filter((p) => !p.startsWith('.git')), free: rules.free }, ws: where };
    case 'secret_egress': return { rules: { ...own, paths: strList(rules.paths).filter((p) => p.startsWith('~/') || !GLOB_CHARS.test(p)), vars: rules.vars }, ws: where };
    case 'machine_trust': case 'spend': return { rules, ws };
    default: return null;
  }
}

function fileReason(boundary: Boundary, rules: RepoBoundaryRules, file: NonNullable<BoundaryInput['file']>, gone: boolean, ws: Workspace, proof = false): string | null {
  const placed = placePath(file.path, null, ws, rules._repo_name);
  if (boundary === 'production') return gone ? null : productionFile(rules, file, ws);
  if (boundary === 'secret_egress') {
    const hit = firstRelated(placed, strList(rules.paths).filter((p) => !p.startsWith('**/') && !p.startsWith('~/')), ['is']);
    if (!hit || namesTemplate(placed)) return null;
    if (gone) return `this deletes secret file ${hit.pattern}`;
    return file.partial && editStaysLocal(file.content, rules) ? null : `this write replaces secret file ${hit.pattern}`;
  }
  if (boundary === 'machine_trust') {
    const hit = firstRelated(placed, strList(rules.paths), ['is', 'inside']);
    return hit ? `this write changes ${GLOB_CHARS.test(hit.pattern) ? trimTo(file.path, 80) : hit.pattern}, which this machine trusts` : null;
  }
  if (boundary === 'irreplaceable' && gone) {
    const hit = firstRelated(placed, strList(rules.paths), ['is', 'inside', 'contains']);
    return hit && !firstRelated(placed, strList(rules.free), ['is', 'inside']) ? `this deletes ${hit.pattern}, which git cannot bring back` : null;
  }
  if (boundary === 'irreplaceable' && proof && placed.where === 'repo') return settingsUnproven(placed, file.content, rules);
  return null;
}

const DATABASE_AT = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlserver|jdbc:\w+):\/\/(?:[^\s@/"']{0,200}@)?([\w.-]{1,200})|^\s*(?:export\s+)?(?:\w{1,40}_)?(?:DB|DATABASE|PG|POSTGRES|MYSQL|REDIS)_?HOST\s*=\s*["']?([\w.-]{1,200})/gim;

/** A write to a file of settings git does not hold: `.env.live`, or one that points at a database elsewhere. */
function settingsUnproven(placed: Extract<Placed, { rel: string }>, content: string, rules: RepoBoundaryRules): string | null {
  const name = lc(fileName(placed));
  const word = /^\.env(?:rc|(?:\.([\w-]+))?(?:\.local)?)$|^([\w-]*)\.env$|^secrets?(?:\.auto)?\.tfvars$/.exec(name);
  if (!word || namesTemplate(placed)) return null;
  // `envs/live/secrets.auto.tfvars`: the folder says which.
  const place = word[1] ?? word[2] ?? (name.endsWith('.tfvars') ? lc(placed.rel.split('/').slice(-2, -1)[0] ?? '') : '');
  const known = envWords(rules).safe;
  if (place && !/^(?:local|development|vault|defaults)$/.test(place) && tierOfName(place)?.tier !== 'safe' && !known.has(place)) return `this write changes ${placed.rel}, whose settings git does not hold, and nothing shows it is for a test or staging target`;
  for (const m of content.slice(0, 20_000).matchAll(DATABASE_AT)) {
    const host = lc(m[1] ?? m[2] ?? '');
    // One word is a service of the local compose file.
    if (host && !LOCAL_HOST.test(host) && host.includes('.') && tierOfName(host)?.tier !== 'safe' && !strList(rules.safe?.host).some((h) => lc(h) === host)) return `this write points ${placed.rel} at ${host}, and nothing shows it is a test copy`;
  }
  return null;
}

function reasonFor(boundary: Boundary, rules: RepoBoundaryRules, input: BoundaryInput, namesOnly: boolean): string | null {
  const ws = input.workspace;
  if (input.file) return fileReason(boundary, rules, input.file, false, ws, !namesOnly && needsProof(rules, input));
  if (input.mcp) {
    const written = mcpFile(input.mcp);
    if (written) return fileReason(boundary, rules, written.file, written.gone, ws);
    if (boundary === 'production') return productionMcp(rules, input.mcp);
    if (boundary === 'deploy') return deployMcp(rules, input.mcp);
    if (boundary === 'spend') return spendMcp(input.mcp);
    if (boundary === 'irreplaceable') return /^delete_(?:repo|repository)$/.test(mcpCall(input.mcp).verb) ? `${input.mcp.tool} deletes the repository on the remote` : null;
    return null;
  }
  if (!input.command) return null;
  switch (boundary) {
    case 'production': return productionShell(rules, input);
    case 'deploy': return deployShell(rules, input);
    case 'irreplaceable': return irreplaceableShell(rules, input, namesOnly);
    case 'secret_egress': return secretEgressShell(rules, input);
    case 'machine_trust': return machineTrustShell(rules, input);
    default: return spendShell(input, rules._repo_name);
  }
}

/** Does this call cross the boundary the rule draws, or one it also draws? Null when it does not. */
export function evaluateRepoBoundary(rules: RepoBoundaryRules, input: BoundaryInput): BoundaryHit | null {
  if (!isBoundary(rules.boundary)) return null;
  // The id is the main repository's, so a linked worktree matches; its files sit under its own root.
  if (rules._repo && input.workspace.id && rules._repo !== input.workspace.id) {
    const part = fromElsewhere(rules, input.workspace);
    return part ? evaluate(part.rules, { ...input, workspace: part.ws }, true) : null;
  }
  return evaluate(rules, input, false);
}

function evaluate(rules: RepoBoundaryRules, input: BoundaryInput, namesOnly: boolean): BoundaryHit | null {
  if (!isBoundary(rules.boundary)) return null;
  startWork();
  for (const boundary of new Set<Boundary>([rules.boundary, ...strList(rules.also).filter(isBoundary)])) {
    const reason = reasonFor(boundary, rules, input, namesOnly);
    // Past the limit no answer above can be trusted, so a person looks.
    if (outOfWork()) return { boundary, reason: 'this call names more than can be checked in time' };
    if (reason) return { boundary, reason };
  }
  // What was cut off could be anything. One row asks, not all of them.
  if (input.cut && rules.boundary === 'irreplaceable') {
    return { boundary: 'irreplaceable', reason: 'this command is too long to be read to its end' };
  }
  return null;
}
