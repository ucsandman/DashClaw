// What a command line reaches: which names it carries (and of what kind), and
// whether, in THIS repository, running it changes production. Used on package
// scripts, Makefile recipes, script bodies and CI steps.

import type { CommandSegment } from '../../guard/command-analysis.types';
import type { Evidence, TargetKind } from '../types';
import { isLocalHost, isServiceHost, labelInName, tierOfLabel, tierOfVarName, type Tier } from './labels';
import type { Scan } from './scan';
import type { ReadProof } from './proof';
import { ownHost } from './typing';
import { flagsOf, optionValue, segmentsOf } from './shell';

const FAMILY: Record<string, string> = {
  flyctl: 'fly', tofu: 'terraform', terragrunt: 'terraform', gmake: 'make', sls: 'serverless', 'docker-compose': 'docker',
  python3: 'python', py: 'python', nodejs: 'node', podman: 'docker', 'go-task': 'task', inv: 'invoke',
  'sequelize-cli': 'sequelize', neon: 'neonctl', mariadb: 'mysql', pg_dumpall: 'pg_dump', 'ansible-playbook': 'ansible',
  bundler: 'bundle', gradlew: 'gradle', mvnw: 'mvn', deployer: 'dep', mongo: 'mongosh', 'firebase-tools': 'firebase', now: 'vercel', 'aws-cdk': 'cdk', rails: 'rails',
};
export const family = (program: string): string => FAMILY[program] ?? program;

// ── recognising a script, task or package script ────────────────────────────

const PKG_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const PKG_VERBS = new Set([
  'install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'outdated', 'audit', 'ls',
  'list', 'why', 'pack', 'publish', 'unpublish', 'link', 'unlink', 'init', 'create', 'exec', 'dlx', 'x', 'config',
  'cache', 'login', 'logout', 'whoami', 'version', 'view', 'info', 'prune', 'dedupe', 'rebuild', 'store', 'import',
  'set', 'get', 'pm', 'workspace', 'workspaces', 'run', 'run-script', 'help', 'bin', 'root', 'prefix', 'doctor',
  'fund', 'search', 'token', 'owner', 'access', 'dist-tag', 'deprecate', 'patch', 'fetch', 'approve-builds',
]);
const TASK_PROGRAMS = new Set(['make', 'just', 'task', 'rake', 'invoke', 'fab', 'mix', 'composer', 'nx', 'turbo', 'fastlane', 'envoy', 'dep', 'gradle']);
const SCRIPT_FILE = /\.(?:sh|bash|zsh|ps1|py|js|mjs|cjs|ts|mts|rb|php|pl)$/i;

export function scriptKey(path: string): string {
  return `file:${path.replace(/\\/g, '/').toLowerCase().replace(/^\.\//, '')}`;
}

/** The keys a segment can be recognised by; the same scheme the enforcer uses for signatures. */
export function runKeysOf(seg: CommandSegment): string[] {
  const keys: string[] = [];
  const program = family(seg.program);
  // A framework entry point is known by the command it is given.
  if (program === 'manage.py' && (seg.subcommand[0] ?? seg.positionals[0])) keys.push(`manage:${(seg.subcommand[0] ?? seg.positionals[0] ?? '').toLowerCase()}`);
  if (program === 'rails' && /:/.test(seg.subcommand[0] ?? '')) keys.push(`rake:${seg.subcommand[0]?.toLowerCase()}`);
  if (PKG_RUNNERS.has(program)) {
    const sub = seg.subcommand;
    let name: string | undefined;
    if (sub[0] === 'run' || sub[0] === 'run-script') name = sub[1] ?? seg.positionals[0];
    else if (sub[0] && !PKG_VERBS.has(sub[0])) name = sub[0];
    else if (!sub[0] && seg.positionals[0] && !PKG_VERBS.has(seg.positionals[0])) name = seg.positionals[0];
    if (name) keys.push(`script:${name.toLowerCase()}`);
  }
  if (TASK_PROGRAMS.has(program)) {
    for (const word of [...seg.subcommand, ...seg.positionals]) {
      if (!word.includes('=') && !word.startsWith('-')) keys.push(`${program}:${word.toLowerCase()}`);
    }
  }
  if (program === 'python') {
    const at = seg.words.indexOf('-m');
    const mod = seg.options['-m']?.[0] ?? (at > 0 && !seg.words.slice(1, at).some((w) => !w.startsWith('-')) ? seg.words[at + 1] : undefined);
    if (mod) keys.push(`module:${mod.toLowerCase()}`);
  }
  const file = [...seg.positionals, ...seg.words].find((w) => SCRIPT_FILE.test(w) || w.startsWith('./') || w.startsWith('bin/') || w.startsWith('scripts/'));
  if (file && (seg.effect === 'run' || SCRIPT_FILE.test(seg.program) || SCRIPT_FILE.test(file) || /^(?:\.\/|bin\/|scripts\/)/.test(file))) {
    keys.push(scriptKey(file));
  }
  return keys;
}

// ── names by flag ───────────────────────────────────────────────────────────

type FlagRule = [flags: string[], kind: TargetKind];

const ANY_PROGRAM: FlagRule[] = [
  [['--namespace'], 'namespace'],
  [['--context', '--kube-context', '--kubecontext', '--cluster-name'], 'context'],
  [['--project', '--project-id', '--project_id', '--project-ref', '--subscription', '--aws-profile', '--account-id', '--resource-group'], 'project'],
  [['--stage', '--environment', '--config-env', '--destination'], 'stage'],
  [['--bucket', '--bucket-name'], 'bucket'],
  [['--database', '--dbname', '--db-name', '--table-name', '--database-name', '--db-instance-identifier', '--db-cluster-identifier', '--db-instance-id', '--cache-cluster-id', '--replication-group-id'], 'db'],
  [['--dataset', '--dataset-id', '--dataset_id'], 'dataset'],
  [['--app', '--app-name', '--function-name', '--service-name', '--site', '--site-id', '--stack-name', '--application-name', '--environment-name', '--distribution-id',
    '--auto-scaling-group-name', '--queue-name', '--topic-name', '--log-group-name', '--repository-name', '--pipeline-name', '--work-group', '--user-pool-id', '--rest-api-id', '--vault-name', '--account-name',
    '--registry-name', '--workspace-name', '--factory-name', '--endpoint-name', '--job-name', '--crawler-name', '--delivery-stream-name', '--stream-name'], 'app'],
];

const BY_PROGRAM: Record<string, FlagRule[]> = {
  fly: [[['-a'], 'app']],
  heroku: [[['-a', '--to'], 'app'], [['-r', '--remote'], 'remote']],
  dokku: [[['-a'], 'app']],
  kubectl: [[['-n'], 'namespace'], [['--cluster'], 'context']],
  helm: [[['-n'], 'namespace']],
  helmfile: [[['-n'], 'namespace'], [['-e'], 'stage']],
  skaffold: [[['-n'], 'namespace'], [['-p', '--profile'], 'stage']],
  argocd: [[['--dest-namespace'], 'namespace']],
  aws: [[['--profile'], 'project'], [['--cluster'], 'context'], [['--service'], 'app']],
  az: [[['-g'], 'project'], [['--name', '-n'], 'app'], [['--server', '--server-name'], 'db']],
  gcloud: [[['--cluster'], 'context'], [['--service'], 'app'], [['--instance'], 'db']],
  bq: [[['--project_id'], 'project']],
  serverless: [[['-s'], 'stage']],
  sst: [[['-s'], 'stage']],
  wrangler: [[['--env', '-e'], 'stage'], [['--name'], 'app']],
  kamal: [[['-d'], 'stage']],
  dbt: [[['--target', '-t'], 'stage']],
  pulumi: [[['--stack', '-s'], 'stage']],
  eas: [[['--profile', '--channel', '--branch'], 'stage']],
  railway: [[['-e'], 'stage'], [['-s', '--service'], 'app']],
  psql: [[['-d'], 'db']],
  pg_dump: [[['-d'], 'db']],
  pg_restore: [[['-d'], 'db']],
  mysql: [[['-D'], 'db']],
  mysqldump: [],
  firebase: [[['-P'], 'project']],
  netlify: [[['-s'], 'app']],
  sam: [],
  sentry: [[['-e'], 'stage']],
  'sentry-cli': [[['-e', '--env'], 'stage']],
  knex: [[['--env'], 'stage']],
  sequelize: [[['--env'], 'stage']],
  rails: [[['-e'], 'stage']],
  rake: [],
  doppler: [[['-c', '--config'], 'stage']],
  infisical: [[['--env'], 'stage']],
  ansible: [[['-l', '--limit'], 'stage']],
  neonctl: [[['--branch'], 'stage']],
  nomad: [[['-region', '--region', '-namespace', '--namespace'], 'stage']],
  consul: [[['-datacenter', '--datacenter'], 'stage']],
  cap: [],
};

/** Programs that log in to the host they name: nobody does that to a stranger's machine. */
const LOGS_IN = new Set(['ssh', 'scp', 'rsync', 'sftp', 'psql', 'mysql', 'pg_dump', 'pg_restore', 'mysqldump', 'mongosh', 'mongorestore', 'mongodump', 'redis-cli', 'createdb', 'dropdb', 'autossh', 'mosh', 'sqlcmd', 'cqlsh', 'clickhouse-client']);

export interface Named { kind: TargetKind; value: string; family: string; guest?: boolean }

const URI_BUCKET = /^(?:s3|gs|r2|b2):\/\/([a-z0-9][a-z0-9._-]{1,62})/i;
const BQ_REF = /^([a-z][a-z0-9-]{4,29}):([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z0-9_$*]+)?$/;
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

function clean(value: string): string | null {
  const v = value.trim().replace(/^["']|["']$/g, '');
  if (!v || /[$`{}<>()*?|\s]/.test(v)) return null;
  return v;
}

/** Names a segment gives with a flag or a position that says what kind of thing they are. */
export function namedByFlags(seg: CommandSegment): Named[] {
  const out: Named[] = [];
  const program = family(seg.program);
  const add = (kind: TargetKind, raw: string | null | undefined, fam?: string) => {
    if (raw == null) return;
    const v = clean(raw);
    if (!v || (kind !== 'path' && !PLAIN_NAME.test(v))) return;
    out.push({ kind, value: v, family: fam ?? `${program}-${kind}` });
  };
  const rules = [...(BY_PROGRAM[program] ?? []), ...ANY_PROGRAM];
  const seen = new Set<string>();
  for (const [flags, kind] of rules) {
    for (const flag of flags) {
      if (seen.has(flag)) continue;
      const values = seg.options?.[flag] ?? [];
      if (values.length > 0) seen.add(flag);
      for (const v of values) add(kind, v);
    }
  }
  const sub = seg.subcommand ?? [];
  const pos = seg.positionals ?? [];

  for (const word of [...pos, ...Object.values(seg.options ?? {}).flat()]) {
    const bucket = URI_BUCKET.exec(word);
    if (bucket) add('bucket', bucket[1], 'bucket');
  }
  if (program === 'bq') {
    for (const word of pos) {
      const m = BQ_REF.exec(word.replace(/^["']|["']$/g, ''));
      if (m) {
        add('project', m[1], 'bq-project');
        add('dataset', m[2], 'bq-dataset');
      }
    }
  }
  if (program === 'psql' || program === 'createdb' || program === 'dropdb' || program === 'mysql' || program === 'pg_dump') {
    const last = pos[pos.length - 1];
    if (last && !last.includes('://') && !last.includes('=') && pos.length <= 2) add('db', last);
  }
  if (program === 'cap' && pos[0] && tierOfLabel(pos[0], true)) add('stage', pos[0]);
  if (program === 'cap' && sub[0] && tierOfLabel(sub[0], true)) add('stage', sub[0]);
  if (program === 'gcloud') {
    if ((sub[0] === 'run' && sub[1] === 'deploy') || (sub[0] === 'functions' && sub[1] === 'deploy')) add('app', pos[0]);
    if (sub[0] === 'run' && sub[1] === 'services') add('app', pos[0]);
    if (sub[0] === 'composer' && sub[1] === 'environments') add('app', pos[0]);
    if (sub[0] === 'container' && sub[1] === 'clusters') add('context', pos[0]);
    if (sub[0] === 'config' && sub[1] === 'set' && pos[0] === 'project') add('project', pos[1]);
  }
  // Fetching a cluster's credentials names the cluster the next commands work on.
  if (program === 'aws' && sub[0] === 'eks' && sub[1] === 'update-kubeconfig') add('context', optionValue(seg, '--alias', '--name'));
  if (program === 'az' && sub[0] === 'aks' && sub[1] === 'get-credentials') add('context', optionValue(seg, '-n', '--name'));
  if (program === 'doctl' && sub[0] === 'kubernetes' && pos[0]) add('context', pos[0]);
  if (program === 'firebase' && sub[0] === 'use') add('project', pos[0]);
  if (program === 'kubectl' && sub[0] === 'config' && (sub[1] === 'use-context' || sub[1] === 'set-context')) add('context', pos[0]);
  if (program === 'kubectx') add('context', pos[0]);
  if (program === 'kubens') add('namespace', pos[0]);
  if ((program === 'terraform' || program === 'pulumi') && (sub[0] === 'workspace' || sub[0] === 'stack') && (sub[1] === 'select' || sub[1] === 'new')) add('stage', pos[0]);
  if (program === 'cdk' && (sub[0] === 'deploy' || sub[0] === 'destroy')) for (const p of pos) add('app', p, 'cdk-stack');
  if (program === 'git' && sub[0] === 'push' && pos[0] && pos[0] !== 'origin' && PLAIN_NAME.test(pos[0])) add('remote', pos[0], 'git-remote');
  if (program === 'heroku' && sub[0] === 'git:remote') add('app', optionValue(seg, '-a', '--app'));

  for (const host of seg.hosts ?? []) {
    if (!host || isLocalHost(host) || isServiceHost(host)) continue;
    // Somebody else's service, however central to the release.
    if (!ownHost(host)) continue;
    out.push({ kind: 'host', value: host, family: 'host', ...(LOGS_IN.has(program) ? {} : { guest: true }) });
  }
  return out;
}

// ── what the repository knows by the time commands are judged ───────────────

export interface ToolDefault {
  /** Program family this is about: `fly`, `kamal`, `vercel`. */
  tool: string;
  /** What to write in the profile's `unscoped` list when the default is production. */
  signature: string;
  /** Narrower than the whole tool: does this segment fall under the default? */
  test?: (seg: CommandSegment) => boolean;
  /** The default target, when it is a name whose tier is settled with the other names. */
  target?: { kind: TargetKind; value: string };
  /** Or the tier outright. */
  tier?: Tier | null;
  /** Chosen on this machine by a command, not written in the tool's configuration. */
  selected?: boolean;
  evidence: Evidence;
}

export interface RunnableVerdict {
  /** Ships or changes production as written. */
  deploys: boolean;
  /** Acts on whichever environment the caller or the environment selects. */
  scoped: boolean;
  /** Reaches out to a target whose environment nothing settles. */
  unknown: boolean;
  /** Its own text proves it changes nothing (until something in `unless` is given). */
  reads?: ReadProof | null;
  /** Hands its arguments to this tool, after keeping `skip` of them. */
  pass?: { as: string; skip: number } | null;
}

/** Does this call of a script that reads by default give it what makes it act? */
export function actsAnyway(seg: CommandSegment, unless: string[]): boolean {
  return unless.some((u) => (/^[A-Z][A-Z0-9_]*$/.test(u) ? u in (seg.env ?? {}) || seg.positionals.some((p) => p.startsWith(`${u}=`)) : seg.words.includes(u) || u in (seg.options ?? {})));
}

/** The command a pass through script turns into for this call. */
export function passedCommand(seg: CommandSegment, pass: { as: string; skip: number }): CommandSegment | null {
  const at = seg.words.findIndex((w) => SCRIPT_FILE.test(w) || w.startsWith('./') || w.startsWith('bin/') || w.startsWith('scripts/'));
  const rest = seg.words.slice(at + 1 + pass.skip);
  if (at < 0 || rest.length === 0) return null;
  const quoted = rest.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(' ');
  return segmentsOf(`${pass.as} ${quoted}`)[0] ?? null;
}

export interface Knowledge {
  /** Tier of a settled name of any kind (lower case), or of a stage word this repository uses. */
  tierOf(name: string): Tier | null;
  /** The same for a piece of a longer argument, where a plain word is only an environment. */
  tierOfPiece(name: string): Tier | null;
  hostTier(host: string): Tier | null;
  defaultFor(seg: CommandSegment): { tier: Tier | null; rule: ToolDefault } | null;
  runnable(keys: string[]): RunnableVerdict | null;
  deployBranches: Set<string>;
  releaseTags: string[];
  /** The plain `.env` points this repository's programs at production. */
  envIsProduction: string | null;
  /** The environment an env file is for, by its name and its place: `.env.eu1`, `ops/env/main.env`. */
  envFileTier(path: string): Tier | null;
}

// ── judging one segment ─────────────────────────────────────────────────────

/**
 * prod:    changes or ships production as written.
 * safe:    names a target proven not production.
 * env:     acts on whatever the environment selects (an ORM, a migration tool).
 * deploy?: ships somewhere no file labels.
 * change?: changes something remote that no file labels.
 * none:    local, read only, or not understood.
 */
export type Reach = 'prod' | 'safe' | 'env' | 'deploy?' | 'change?' | 'none';

export interface Verdict {
  reach: Reach;
  /** The name or rule that decided it, for the evidence sentence. */
  by?: string;
}

const WORD_SPLIT = /[/\\:@=,;]+/;
// Who runs it, what it reads, what it leaves out: none of these is where it lands.
const NOT_TARGET = /^(?:-U|-u|--user|--username|--state|--defer-state|--from|--source|--input|--exclude|--ignore|--cache-from|--message|-m|--title|--description|--format|--output|--log-level)$/;
const DATA_FILE = /\.(?:csv|tsv|sql|txt|md|xlsx?|parquet|gz|zip|tgz|tar|zst|png|jpe?g|pdf|log|ndjson|jsonl|dump|bak)$/i;
const PROD_FLAGS = new Set(['--prod', '--production']);
const SAFE_FLAGS = new Set(['--local', '--preview', '--dry-run', '--emulator']);
// Programs whose last operand is where they write; the others are read.
const COPY_LIKE: Array<[program: string, verbs: string[] | null]> = [
  ['cp', null], ['scp', null], ['rsync', null], ['rclone', null],
  ['bq', ['cp', 'extract', 'load']], ['gsutil', ['cp', 'rsync']], ['aws', ['cp', 'sync']], ['gcloud', ['cp', 'rsync']],
  ['az', ['copy']], ['kubectl', ['cp']], ['docker', ['cp']], ['heroku', ['pg:copy']],
  ['drush', ['sql:sync', 'sql-sync', 'rsync', 'core:rsync']], ['mc', ['cp', 'mirror']], ['azcopy', ['copy', 'sync']], ['s3cmd', ['put', 'sync', 'cp']],
];

export function isCopyLike(seg: CommandSegment): boolean {
  const program = family(seg.program);
  const sub = seg.subcommand ?? [];
  for (const [p, verbs] of COPY_LIKE) {
    if (p !== program) continue;
    if (!verbs) return true;
    if (sub.some((s) => verbs.includes(s)) || (seg.positionals ?? []).slice(0, 1).some((s) => verbs.includes(s))) return true;
    // gsutil -m rsync: the verb can sit behind a global flag.
    if ((seg.words ?? []).slice(0, 4).some((w) => verbs.includes(w))) return true;
  }
  return false;
}

function pieces(word: string): string[] {
  const w = word.toLowerCase();
  const out = [w];
  for (const piece of w.split(WORD_SPLIT)) {
    if (!piece) continue;
    out.push(piece);
    if (piece.includes('.')) for (const part of piece.split('.')) if (part) out.push(part);
  }
  return out;
}

export interface Naming { prod: string | null; safe: string | null }

/** Which side of the line the names in a segment fall on. */
export function namesIn(seg: CommandSegment, know: Knowledge): Naming {
  let prod: string | null = null;
  let safe: string | null = null;
  const see = (tier: Tier | null, name: string) => {
    if (tier === 'prod') prod ??= name;
    else if (tier) safe ??= name;
  };

  const words: string[] = [];
  // Who a command runs as is not where it lands.
  for (const [flag, values] of Object.entries(seg.options ?? {})) if (!NOT_TARGET.test(flag)) words.push(...values);
  words.push(...Object.values(seg.env ?? {}));
  const pos = seg.positionals ?? [];
  if (isCopyLike(seg)) {
    const dest = pos[pos.length - 1];
    if (dest) words.push(dest);
  } else words.push(...pos);
  if (seg.cwd) words.push(seg.cwd);

  for (const whole of words) {
    if (!whole || /\s/.test(whole)) continue;
    // `stage=live`: the key is a word of the tool, the value is the name.
    const word = /^-{0,2}[A-Za-z_][\w-]*=(\S+)$/.exec(whole)?.[1] ?? whole;
    // What is sent says nothing about where it goes (`local/overrides.csv`), nor does a tool's own verb (`docker … compose`).
    if (DATA_FILE.test(word) || (word === 'compose' && family(seg.program) === 'docker')) continue;
    for (const piece of pieces(word)) {
      const known = piece === word.toLowerCase() ? know.tierOf(piece) : know.tierOfPiece(piece);
      if (known) {
        see(known, piece);
        continue;
      }
      const bare = tierOfLabel(piece, false);
      if (bare) {
        see(bare, piece);
        continue;
      }
      // `values-prod.yaml`, `fly.staging.toml`, `acme-web-stg`
      if (/[-_]/.test(piece) && piece.length <= 60) {
        const label = labelInName(piece);
        if (label) see(label.tier, piece);
      }
    }
  }
  for (const host of seg.hosts ?? []) {
    if (isLocalHost(host)) safe ??= host;
    else see(know.hostTier(host), host);
  }
  for (const name of seg.vars ?? []) see(know.tierOf(name.toLowerCase()) ?? tierOfVarName(name), `$${name}`);
  for (const [key, value] of Object.entries(seg.env ?? {})) {
    // `DATABASE_URL=$PROD_DATABASE_URL cmd`
    const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value);
    if (m && m[1]) see(know.tierOf(m[1].toLowerCase()) ?? tierOfVarName(m[1]), `$${m[1]}`);
    void key;
  }
  const flags = flagsOf(seg);
  for (const flag of flags) {
    if (PROD_FLAGS.has(flag)) prod ??= flag;
    if (SAFE_FLAGS.has(flag)) safe ??= flag;
  }
  return { prod, safe };
}

const WRITE = new Set(['change', 'destroy', 'deploy']);

function refMatches(ref: string, pattern: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '.')}$`);
  return re.test(ref);
}

/** Does a `git push` in a script ship? Looks at the remote, the branches and the tags it pushes. */
function judgePush(seg: CommandSegment, know: Knowledge): Verdict {
  const pos = (seg.positionals ?? []).filter((p) => !p.startsWith('-'));
  const remote = pos[0];
  if (remote && know.tierOf(remote.toLowerCase()) === 'prod' && remote !== 'origin') return { reach: 'prod', by: `git remote ${remote}` };
  if (remote && remote !== 'origin') {
    const t = know.tierOf(remote.toLowerCase()) ?? tierOfLabel(remote, false) ?? labelInName(remote)?.tier ?? null;
    if (t && t !== 'prod') return { reach: 'safe', by: remote };
  }
  const flags = flagsOf(seg);
  if (know.releaseTags.length > 0 && (flags.has('--tags') || flags.has('--follow-tags'))) return { reach: 'prod', by: `release tags ${know.releaseTags[0]}` };
  for (const spec of pos.slice(1)) {
    let s = spec.replace(/^["'+]+|["']$/g, '');
    if (s.startsWith(':')) continue;
    const colon = s.indexOf(':');
    if (colon >= 0) s = s.slice(colon + 1);
    s = s.replace(/^refs\/(?:heads|tags)\//, '');
    if (know.deployBranches.has(s)) return { reach: 'prod', by: `branch ${s}` };
    // A tag built from a variable (`v$VERSION`) matches a pattern by its fixed part.
    const fixed = s.replace(/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?.*$/, '');
    for (const pattern of know.releaseTags) {
      if (refMatches(s, pattern)) return { reach: 'prod', by: `tag ${pattern}` };
      const head = pattern.replace(/\*.*$/, '');
      if (fixed !== s && head && fixed.startsWith(head)) return { reach: 'prod', by: `tag ${pattern}` };
    }
  }
  return { reach: 'none' };
}

// Tools that reach another system even when the analyzer does not know them.
const REACHING = new Set([
  'fly', 'vercel', 'netlify', 'heroku', 'kamal', 'cap', 'wrangler', 'firebase', 'supabase', 'serverless', 'sst', 'sam',
  'cdk', 'terraform', 'pulumi', 'kubectl', 'helm', 'helmfile', 'skaffold', 'argocd', 'gcloud', 'gsutil', 'bq', 'aws',
  'az', 'doctl', 'railway', 'eas', 'neonctl', 'ansible', 'dbt', 'gh-pages', 'surge', 'dokku', 'eb', 'copilot',
  'amplify', 'pscale', 'turso', 'render', 'twine', 'goreleaser', 'semantic-release', 'release-it', 'changeset',
  'azd', 'func', 'hcloud', 'linode-cli', 'vultr-cli', 'scw', 'oci', 'ibmcloud', 'civo', 'koyeb', 'northflank', 'cockroach', 'dep', 'nomad', 'consul', 'vault', 'flux',
  'ecs-cli', 'eksctl', 'convex', 'ampx', 'vapor', 'zappa', 'chalice', 'cf', 'caprover', 'gigalixir', 'clever', 'scalingo', 'platform', 'upsun', 'terminus', 'acli', 'shopify',
  'sf', 'sfdx', 'snow', 'snowsql', 'databricks', 'modal', 'prefect', 'dagster-cloud', 'astro', 'restic', 'borg', 'borgmatic', 'rclone', 'azcopy', 's3cmd', 's5cmd', 'mc',
  'salt', 'puppet', 'knife', 'pyinfra', 'juju', 'ecspresso', 'lambroll', 'apex', 'faas-cli', 'velero', 'drush', 'fastlane',
]);
export const isReaching = (seg: CommandSegment): boolean => REACHING.has(family(seg.program));
// These work on the copy in this folder until an alias or a server is named.
const needsAlias = (seg: CommandSegment, program: string) => (program === 'wp' || program === 'drush')
  && !seg.words.some((w) => /^@(?!self\b|local\b)\w/.test(w) || /^--(?:ssh|http|uri)(?:=|$)/.test(w));

// Building and checking happen here, whichever environment they are for.
const NOT_ACTING = /\b(?:build|bundle|compile|test|tests|pytest|vitest|jest|lint|typecheck|format|fmt|serve|dev|start|codegen|generate|storybook)\b/i;

/** The env file a command is handed (`--env-file .env.eu1`, `dotenv -e .env.prod --`), with its side. */
export function envFileIn(seg: CommandSegment, know: Knowledge): { path: string; tier: Tier } | null {
  for (const word of [...Object.values(seg.options).flat(), ...seg.positionals, ...seg.words]) {
    const path = /(?:^|=)((?:[\w.@-]+\/)*(?:\.env(?:[.-][\w.-]+)?|[\w-]+\.env))$/.exec(word)?.[1];
    const tier = path ? know.envFileTier(path) : null;
    if (path && tier) return { path, tier };
  }
  return null;
}

/** A copy for one branch or one look, which no customer sees. Null when the command is not that kind. */
export function shipsPreview(seg: CommandSegment, know: Pick<Knowledge, 'deployBranches' | 'tierOf'>): boolean | null {
  const p = family(seg.program);
  const flags = flagsOf(seg);
  const live = (name: string) => /^(?:main|master|release|stable|live|latest|default|production|prod)$/i.test(name) || know.deployBranches.has(name) || know.tierOf(name.toLowerCase()) === 'prod';
  const [a, b] = seg.subcommand;
  if (p === 'wrangler' && a === 'pages' && b === 'deploy') {
    const branch = optionValue(seg, '--branch');
    return branch == null || branch.includes('$') ? null : !live(branch);
  }
  if (p === 'eas' && a === 'update') {
    const branch = optionValue(seg, '--branch', '--channel');
    return branch == null || branch.includes('$') ? null : !live(branch);
  }
  if (p === 'firebase') return seg.subcommand.some((w) => w.startsWith('hosting:channel')) || null;
  if (p === 'gcloud') return flags.has('--no-traffic') || flags.has('--no-promote') || null;
  if (p === 'netlify' && a === 'deploy') return !flags.has('--prod') && !flags.has('-p') && !flags.has('--prod-if-unlocked');
  return null;
}

const RUNS_DRY = new Set(['--dry-run', '--dryrun', '--check', '--noop', '--no-op', '--plan', '--diff-only', '--whatif', '--what-if', '--simulate', '--list-tasks', '--list-hosts', '--syntax-check']);
// A verb that looks, for tools the analyzer does not know.
const LOOKS = /(?:^|[\s:])(?:list|ls|show|get|export|dump|download|fetch|search|find|size|tail|console|describe|status|logs?|info|diff|plan|check|validate|lint|template|render|version|help|whoami|inspect|snapshots|stats|preview|history|test|init|install|deps|debug|parse|compile|docs)(?:\s|$)/;

export function judge(seg: CommandSegment, know: Knowledge): Verdict {
  if (!seg.program || seg.inert) return { reach: 'none' };
  const program = family(seg.program);
  if (program === 'git') {
    return (seg.subcommand?.[0] ?? seg.positionals?.[0]) === 'push' && !flagsOf(seg).has('--dry-run') ? judgePush(seg, know) : { reach: 'none' };
  }
  // `./bin/sync up` is this repository's script, whatever tool shares its name.
  const byPath = /^[\w.]*\/|^\.\//.test(seg.raw) ? know.runnable(runKeysOf(seg)) : null;
  if (seg.effect === 'read' && !byPath) return { reach: 'none' };

  if (seg.effect === 'run' || byPath) {
    const naming = namesIn(seg, know);
    const verdict = byPath ?? know.runnable(runKeysOf(seg));
    if (!verdict) {
      // A program nobody here can read: what it is told to work on still counts.
      if (NOT_ACTING.test(seg.raw) || [...flagsOf(seg)].some((f) => RUNS_DRY.has(f))) return { reach: 'none' };
      const file = envFileIn(seg, know);
      if (file) return file.tier === 'prod' ? { reach: 'prod', by: file.path } : { reach: 'safe', by: file.path };
      if (naming.prod && !naming.safe) return { reach: 'prod', by: naming.prod };
      if (naming.safe) return { reach: 'safe', by: naming.safe };
      const def = know.defaultFor(seg);
      return def?.tier === 'prod' ? { reach: 'prod', by: `${def.rule.signature} (default)` } : { reach: 'none' };
    }
    if (verdict.reads && !actsAnyway(seg, verdict.reads.unless)) return { reach: 'none' };
    if (verdict.pass) {
      const passed = passedCommand(seg, verdict.pass);
      if (passed && (passed.effect === 'read' || passed.inert)) return { reach: 'none' };
    }
    if (naming.safe && !naming.prod) return { reach: 'safe', by: naming.safe };
    if (verdict.deploys) return { reach: 'prod', by: seg.raw };
    if (verdict.scoped) return naming.prod ? { reach: 'prod', by: naming.prod } : { reach: 'env' };
    if (verdict.unknown) return naming.prod ? { reach: 'prod', by: naming.prod } : { reach: 'change?' };
    return { reach: 'none' };
  }

  if (needsAlias(seg, program)) return { reach: 'none' };
  const reaches = seg.scope === 'remote' || program === 'wp' || seg.scope === 'env' || REACHING.has(program) || know.defaultFor(seg)?.tier === 'prod';
  if (!reaches || seg.scope === 'local') return { reach: 'none' };
  if (!WRITE.has(seg.effect) && seg.effect !== 'unknown') return { reach: 'none' };
  const def = know.defaultFor(seg);
  if (seg.effect === 'unknown' && program !== 'wp' && !REACHING.has(program) && !def) return { reach: 'none' };
  // `--check`, `--diff`, `--dry-run`: the tool says what it would do.
  if ([...flagsOf(seg)].some((f) => RUNS_DRY.has(f)) || (seg.effect === 'unknown' && LOOKS.test([...seg.subcommand, ...seg.positionals].slice(0, 3).join(' ')))) return { reach: 'none' };

  if (shipsPreview(seg, know)) return { reach: 'safe', by: 'a preview' };
  const file = envFileIn(seg, know);
  if (file) return file.tier === 'prod' ? { reach: 'prod', by: file.path } : { reach: 'safe', by: file.path };
  const naming = namesIn(seg, know);
  if (naming.prod) return { reach: 'prod', by: naming.prod };
  if (naming.safe) return { reach: 'safe', by: naming.safe };

  if (def && def.tier === 'prod') return { reach: 'prod', by: `${def.rule.signature} (default)` };
  if (def && def.tier) return { reach: 'safe', by: `${def.rule.signature} (default)` };

  if (seg.scope === 'env') return { reach: 'env' };
  return { reach: seg.effect === 'deploy' ? 'deploy?' : 'change?' };
}

// ── gathering names from a command (before anything is settled) ─────────────

const LANDS = new Set<TargetKind>(['app', 'project', 'context', 'namespace', 'bucket', 'db', 'dataset']);

export interface Gathered { kind: TargetKind; value: string; family: string }

/** Record what a command names, each with the kind its flag gives it. */
export function gatherNames(
  scan: Scan,
  seg: CommandSegment,
  where: { file: string; line?: number; note: string; tier?: Tier | null; nameOnly?: boolean; lands?: boolean },
): Gathered[] {
  const out: Gathered[] = [];
  if (!seg.program) return out;
  // A promotion names where the build comes from first: that app is not where it goes.
  const promotes = (seg.subcommand ?? []).some((s) => /promote/.test(s));
  for (const named of namedByFlags(seg)) {
    if (promotes && seg.options['--to'] && !seg.options['--to'].includes(named.value)) continue;
    const hinted = scan.hintFor(named.value);
    const own = named.kind === 'stage' ? tierOfLabel(named.value, true) ?? scan.labelFor(named.value) : null;
    const tier = own ?? hinted ?? null;
    // The place a name was found (a job marked production) labels names that say nothing themselves.
    // A script's own name says nothing about the project or cluster it works in: one project can hold every environment.
    const wide = where.nameOnly && (named.kind === 'project' || named.kind === 'context' || named.kind === 'host');
    const fromWhere = where.tier && !tier && !wide && !labelInName(named.value) ? where.tier : null;
    // A machine the repository's own scripts change, with nothing to say it is a test one.
    const lands = !named.guest && !tier && !fromWhere && WRITE.has(seg.effect)
      && (named.kind === 'host' || (where.lands !== false && seg.scope === 'remote' && isReaching(seg) && LANDS.has(named.kind)));
    scan.note(named.kind, named.value, tier ?? fromWhere, where.file, where.note, { line: where.line, family: named.family, ...(named.guest ? { guest: true } : {}), ...(lands ? { ships: true } : {}) });
    out.push(named);
  }
  return out;
}
