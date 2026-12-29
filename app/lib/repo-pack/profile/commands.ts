// What a command line reaches: which names it carries (and of what kind), and
// whether, in THIS repository, running it changes production. Used on package
// scripts, Makefile recipes, script bodies and CI steps.

import type { CommandSegment } from '../../guard/command-analysis.types';
import type { Evidence, TargetKind } from '../types';
import { isLocalHost, isServiceHost, labelInName, tierOfLabel, tierOfVarName, type Tier } from './labels';
import type { Scan } from './scan';
import { flagsOf, optionValue } from './shell';

const FAMILY: Record<string, string> = {
  flyctl: 'fly', tofu: 'terraform', terragrunt: 'terraform', gmake: 'make', sls: 'serverless', 'docker-compose': 'docker',
  python3: 'python', py: 'python', nodejs: 'node', podman: 'docker', 'go-task': 'task', inv: 'invoke',
  'sequelize-cli': 'sequelize', neon: 'neonctl', mariadb: 'mysql', pg_dumpall: 'pg_dump', 'ansible-playbook': 'ansible',
  bundler: 'bundle', mongo: 'mongosh', 'firebase-tools': 'firebase', now: 'vercel', 'aws-cdk': 'cdk', rails: 'rails',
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
const TASK_PROGRAMS = new Set(['make', 'just', 'task', 'rake', 'invoke', 'fab', 'mix', 'composer', 'nx', 'turbo']);
const SCRIPT_FILE = /\.(?:sh|bash|zsh|ps1|py|js|mjs|cjs|ts|mts|rb|php|pl)$/i;

export function scriptKey(path: string): string {
  return `file:${path.replace(/\\/g, '/').toLowerCase().replace(/^\.\//, '')}`;
}

/** The keys a segment can be recognised by; the same scheme the enforcer uses for signatures. */
export function runKeysOf(seg: CommandSegment): string[] {
  const keys: string[] = [];
  const program = family(seg.program);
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
  [['--database', '--dbname', '--db-name', '--table-name'], 'db'],
  [['--dataset', '--dataset-id', '--dataset_id'], 'dataset'],
  [['--app', '--app-name', '--function-name', '--service-name', '--site', '--site-id', '--stack-name'], 'app'],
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
  aws: [[['--profile'], 'project'], [['--cluster'], 'context']],
  az: [[['-g'], 'project'], [['--name', '-n'], 'app']],
  gcloud: [[['--cluster'], 'context'], [['--service'], 'app']],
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
  cap: [],
};

export interface Named { kind: TargetKind; value: string; family: string }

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
    if (/^(?:github\.com|gitlab\.com|bitbucket\.org|registry\.npmjs\.org|pypi\.org|crates\.io|raw\.githubusercontent\.com|deb\.nodesource\.com|get\.docker\.com|cli-assets\.heroku\.com|dl\.k8s\.io|sh\.rustup\.rs|install\.python-poetry\.org)$/.test(host)) continue;
    out.push({ kind: 'host', value: host, family: 'host' });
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
  evidence: Evidence;
}

export interface RunnableVerdict {
  /** Ships or changes production as written. */
  deploys: boolean;
  /** Acts on whichever environment the caller or the environment selects. */
  scoped: boolean;
  /** Reaches out to a target whose environment nothing settles. */
  unknown: boolean;
}

export interface Knowledge {
  /** Tier of a settled name of any kind (lower case), or of a stage word this repository uses. */
  tierOf(name: string): Tier | null;
  hostTier(host: string): Tier | null;
  defaultFor(seg: CommandSegment): { tier: Tier | null; rule: ToolDefault } | null;
  runnable(keys: string[]): RunnableVerdict | null;
  deployBranches: Set<string>;
  releaseTags: string[];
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
const PROD_FLAGS = new Set(['--prod', '--production']);
const SAFE_FLAGS = new Set(['--local', '--preview', '--dry-run', '--emulator']);
// Programs whose last operand is where they write; the others are read.
const COPY_LIKE: Array<[program: string, verbs: string[] | null]> = [
  ['cp', null], ['scp', null], ['rsync', null], ['rclone', null],
  ['bq', ['cp', 'extract', 'load']], ['gsutil', ['cp', 'rsync']], ['aws', ['cp', 'sync']], ['gcloud', ['cp', 'rsync']],
  ['az', ['copy']], ['kubectl', ['cp']], ['docker', ['cp']], ['heroku', ['pg:copy']],
];

function isCopyLike(seg: CommandSegment): boolean {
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
  for (const values of Object.values(seg.options ?? {})) words.push(...values);
  words.push(...Object.values(seg.env ?? {}));
  const pos = seg.positionals ?? [];
  if (isCopyLike(seg)) {
    const dest = pos[pos.length - 1];
    if (dest) words.push(dest);
  } else words.push(...pos);
  if (seg.cwd) words.push(seg.cwd);

  for (const word of words) {
    if (!word || /\s/.test(word)) continue;
    for (const piece of pieces(word)) {
      const known = know.tierOf(piece);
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
]);

export function judge(seg: CommandSegment, know: Knowledge): Verdict {
  if (!seg.program || seg.inert) return { reach: 'none' };
  const program = family(seg.program);
  if (program === 'git') {
    return (seg.subcommand?.[0] ?? seg.positionals?.[0]) === 'push' && !flagsOf(seg).has('--dry-run') ? judgePush(seg, know) : { reach: 'none' };
  }
  if (seg.effect === 'read') return { reach: 'none' };

  if (seg.effect === 'run') {
    const naming = namesIn(seg, know);
    const verdict = know.runnable(runKeysOf(seg));
    if (!verdict) return { reach: 'none' };
    if (naming.safe && !naming.prod) return { reach: 'safe', by: naming.safe };
    if (verdict.deploys) return { reach: 'prod', by: seg.raw };
    if (verdict.scoped) return naming.prod ? { reach: 'prod', by: naming.prod } : { reach: 'env' };
    if (verdict.unknown) return naming.prod ? { reach: 'prod', by: naming.prod } : { reach: 'change?' };
    return { reach: 'none' };
  }

  const reaches = seg.scope === 'remote' || seg.scope === 'env' || REACHING.has(program);
  if (!reaches || seg.scope === 'local') return { reach: 'none' };
  if (!WRITE.has(seg.effect) && seg.effect !== 'unknown') return { reach: 'none' };
  if (seg.effect === 'unknown' && !REACHING.has(program)) return { reach: 'none' };

  const naming = namesIn(seg, know);
  if (naming.prod) return { reach: 'prod', by: naming.prod };
  if (naming.safe) return { reach: 'safe', by: naming.safe };

  const def = know.defaultFor(seg);
  if (def && def.tier === 'prod') return { reach: 'prod', by: `${def.rule.signature} (default)` };
  if (def && def.tier) return { reach: 'safe', by: `${def.rule.signature} (default)` };

  if (seg.scope === 'env') return { reach: 'env' };
  return { reach: seg.effect === 'deploy' ? 'deploy?' : 'change?' };
}

// ── gathering names from a command (before anything is settled) ─────────────

export interface Gathered { kind: TargetKind; value: string; family: string }

/** Record what a command names, each with the kind its flag gives it. */
export function gatherNames(
  scan: Scan,
  seg: CommandSegment,
  where: { file: string; line?: number; note: string; tier?: Tier | null },
): Gathered[] {
  const out: Gathered[] = [];
  if (!seg.program) return out;
  for (const named of namedByFlags(seg)) {
    const hinted = scan.hintFor(named.value);
    const own = named.kind === 'stage' ? tierOfLabel(named.value, true) ?? scan.labelFor(named.value) : null;
    const tier = own ?? hinted ?? null;
    // The place a name was found (a job marked production) labels names that say nothing themselves.
    const fromWhere = where.tier && !tier && !labelInName(named.value) ? where.tier : null;
    scan.note(named.kind, named.value, tier ?? fromWhere, where.file, where.note, { line: where.line, family: named.family });
    out.push(named);
  }
  return out;
}
