// Why a tool lands on production when a command names no target.
//
// A tool that merely appears in a repository proves nothing: with two
// environments in play the names on the command line decide. A tool goes into
// the profile's `unscoped` list only for one of these reasons, each with the
// file and line that shows it:
//
//   a linked project     .firebaserc `default`, one Heroku remote, .clever.json,
//                        the Elastic Beanstalk branch default
//   one target only      the only Fly app, the only Pulumi stack, a Terraform
//                        root with no staging sibling, kamal with one deploy.yml
//   a written default    dbt's `target:`, serverless `stage:`, databricks
//                        `default: true`, hasura's `endpoint:`, ansible.cfg's
//                        inventory, deployer's default selector
//   a selected context   `kubectl config use-context X` in a set-up script, and
//                        nothing here ever selects another one
//   the environment      `.env` points the database tools at production
//   the platform itself  `vercel --prod`: the command says production
//
// The big cloud CLIs (`aws`, `gcloud`, `az`) are never listed: most of what
// they do names its own target or touches no account at all.

import type { ToolDefault } from './commands';
import { asArray, asString, dig, isRecord, readJson, readYaml } from './formats';
import { isLocalHost, tierOfLabel, tierOfName, type Tier } from './labels';
import { baseName, evidence, normPath, type Scan } from './scan';
import { hostOf } from './typing';

/** The commands of a tool that use the target it is linked to. Tools not listed here use it for everything. */
const USES_TARGET: Record<string, string[]> = {
  fly: ['deploy', 'secrets set', 'secrets unset', 'secrets import', 'scale', 'machine destroy', 'machine stop', 'machine update', 'volumes destroy', 'ssh console', 'apps restart', 'console'],
  wrangler: ['deploy', 'secret put', 'secret delete', 'secret bulk', 'delete', 'rollback', 'versions deploy', 'triggers deploy', 'd1 execute --remote', 'd1 migrations apply --remote', 'kv key put --remote', 'kv key delete --remote', 'r2 object put --remote', 'r2 object delete --remote'],
  firebase: ['deploy', 'functions:delete', 'functions:secrets:set', 'firestore:delete', 'database:set', 'database:update', 'database:remove', 'hosting:disable', 'auth:import'],
  serverless: ['deploy', 'remove', 'rollback', 'invoke'],
  sam: ['deploy', 'sync', 'delete', 'remote invoke'],
  dbt: ['run', 'build', 'seed', 'snapshot', 'run-operation', 'clone', 'retry'],
  terraform: ['apply', 'destroy', 'import', 'state rm', 'state mv', 'state push', 'taint', 'force-unlock'],
  pulumi: ['up', 'destroy', 'refresh', 'import', 'state', 'cancel', 'config set', 'config rm'],
  railway: ['up', 'redeploy', 'down', 'run', 'variables', 'connect', 'ssh', 'volume delete', 'domain'],
  databricks: ['bundle deploy', 'bundle run', 'bundle destroy'],
  hasura: ['migrate', 'metadata apply', 'metadata clear', 'metadata reload', 'seed', 'deploy'],
  prisma: ['migrate', 'db push', 'db execute', 'db seed', 'studio'],
  'drizzle-kit': ['push', 'migrate', 'drop', 'studio'],
  alembic: ['upgrade', 'downgrade', 'stamp'],
  atlas: ['schema apply', 'schema clean', 'migrate apply', 'migrate down'],
  eb: ['deploy', 'setenv', 'scale', 'terminate', 'swap', 'restart', 'config', 'ssh', 'use'],
  clever: ['deploy', 'restart', 'stop', 'scale', 'env', 'domain', 'ssh', 'delete'],
};

/** A default as the enforcer should list it: the commands it is about, not the whole tool. */
export function narrowed(signature: string): string[] {
  const subs = USES_TARGET[signature];
  return subs ? subs.map((s) => `${signature} ${s}`) : [signature];
}

interface Selected { tool: string; value: string; file: string; line: number; text: string }

// Commands that leave a target selected on the machine for whatever runs next.
const SELECTS: Array<[RegExp, string[]]> = [
  [/\bkubectl\s+config\s+use-context\s+["']?([\w.:@/${}-]+)/, ['kubectl', 'helm']],
  [/(?:^|[\s;&|(])kubectx\s+["']?([\w.:@/${}-]+)/, ['kubectl', 'helm']],
  [/\baws\s+eks\s+update-kubeconfig\b[^\n]*--name[= ]+["']?([\w.${}-]+)/, ['kubectl', 'helm']],
  [/\bgcloud\s+container\s+clusters\s+get-credentials\s+["']?([\w.${}-]+)/, ['kubectl', 'helm']],
  [/\baz\s+aks\s+get-credentials\b[^\n]*(?:-n|--name)[= ]+["']?([\w.${}-]+)/, ['kubectl', 'helm']],
  [/\bdoctl\s+kubernetes\s+cluster\s+kubeconfig\s+save\s+["']?([\w.${}-]+)/, ['kubectl', 'helm']],
  [/\bheroku\s+git:remote\b[^\n]*(?:-a|--app)[= ]+["']?([\w${}-]+)/, ['heroku']],
  [/\bterraform\s+workspace\s+select\s+(?:-or-create\s+)?["']?([\w.${}-]+)/, ['terraform']],
  [/\bpulumi\s+stack\s+select\s+["']?([\w./${}-]+)/, ['pulumi']],
  [/\bdocker\s+context\s+use\s+["']?([\w.${}-]+)/, ['docker']],
  [/\bfirebase\s+use\s+(?:--add\s+)?["']?([\w${}-]+)/, ['firebase']],
  [/\boc\s+project\s+["']?([\w${}-]+)/, ['oc']],
  [/\brailway\s+environment\s+["']?([\w${}-]+)/, ['railway']],
  [/\beb\s+use\s+["']?([\w${}-]+)/, ['eb']],
  [/\b(?:snow|snowsql)\s+connection\s+set-default\s+["']?([\w${}-]+)/, ['snow']],
];
const IN_PIPELINE = /(?:^|\/)(?:\.github\/|\.gitlab-ci|\.gitlab\/|\.circleci\/|\.buildkite\/|\.woodpecker|\.drone|\.travis|azure-pipelines|bitbucket-pipelines|cloudbuild|buildspec|jenkinsfile)/i;

/** Every target this repository's scripts and notes select on a person's machine. */
function selectedTargets(scan: Scan): Selected[] {
  const out: Selected[] = [];
  for (const file of scan.files) {
    const path = normPath(file.path);
    // What a pipeline selects stays on the machine that ran it.
    if (IN_PIPELINE.test(path)) continue;
    const lines = scan.lines(file);
    for (let i = 0; i < lines.length && out.length < 200; i += 1) {
      const text = lines[i] ?? '';
      if (text.length > 600 || !/config|kubectx|credentials|kubeconfig|remote|select|\buse\b|project|environment|set-default/.test(text)) continue;
      for (const [re, tools] of SELECTS) {
        const value = re.exec(text)?.[1];
        if (value) for (const tool of tools) out.push({ tool, value, file: path, line: i + 1, text: text.trim().slice(0, 100) });
      }
    }
  }
  return out;
}

function add(scan: Scan, d: ToolDefault): void {
  if (!scan.defaults.some((x) => x.signature === d.signature)) scan.defaults.push(d);
}

/** A context that a set-up script selects is where the tool stays, when nothing here ever selects another. */
function fromSelected(scan: Scan): void {
  const all = selectedTargets(scan);
  for (const tool of new Set(all.map((s) => s.tool))) {
    const mine = all.filter((s) => s.tool === tool);
    const values = new Set(mine.map((s) => s.value.toLowerCase()));
    const only = mine[0];
    // A variable is the caller's choice, and two places are nobody's default.
    if (!only || values.size !== 1 || /[${}]/.test(only.value)) continue;
    const tier = tierOfLabel(only.value.toLowerCase(), true) ?? scan.labelFor(only.value) ?? scan.said.get(only.value.toLowerCase())?.tier ?? tierOfName(only.value);
    add(scan, {
      tool, signature: tool, selected: true, evidence: evidence(only.file, `\`${only.text}\` selects ${only.value}, and nothing here selects another one.`, only.line),
      ...(tier ? { tier } : { target: { kind: tool === 'kubectl' || tool === 'helm' || tool === 'docker' ? 'context' as const : 'app' as const, value: only.value } }),
    });
  }
}

/** Configuration that links a folder to one target, or marks one as the default. */
function fromLinks(scan: Scan): void {
  const stacks = scan.match(/(?:^|\/)Pulumi\.[\w-]+\.ya?ml$/).map((f) => ({ f, name: /Pulumi\.([\w-]+)\.ya?ml$/.exec(f.path)?.[1] ?? '' }));
  if (stacks.length === 1 && stacks[0]) {
    const { f, name } = stacks[0];
    add(scan, { tool: 'pulumi', signature: 'pulumi', target: { kind: 'stage', value: name }, tier: tierOfLabel(name, true) ?? scan.labelFor(name) ?? tierOfName(name) ?? 'prod', evidence: evidence(normPath(f.path), `${name} is the only Pulumi stack here, so pulumi acts on it.`) });
  }
  for (const f of scan.match(/(?:^|\/)databricks\.ya?ml$/)) {
    const targets = dig(readYaml(f.content), 'targets');
    if (!isRecord(targets)) continue;
    const names = Object.keys(targets);
    const name = names.find((n) => dig(targets[n], 'default') === true) ?? (names.length === 1 ? names[0] : undefined);
    if (!name) continue;
    const mode = asString(dig(targets[name], 'mode'));
    const tier: Tier | null = mode === 'development' ? 'dev' : tierOfLabel(name, true) ?? scan.labelFor(name) ?? (mode === 'production' ? 'prod' : null);
    add(scan, { tool: 'databricks', signature: 'databricks', target: { kind: 'stage', value: name }, tier, evidence: evidence(normPath(f.path), `databricks bundle commands with no -t act on ${name}.`, scan.lineOf(f, name)) });
  }
  for (const f of scan.match(/(?:^|\/)config\.ya?ml$/)) {
    const endpoint = asString(dig(readYaml(f.content), 'endpoint'));
    if (!endpoint || !/(?:^|\/)hasura\//.test(normPath(f.path)) && !/metadata_directory|migrations_directory/.test(f.content)) continue;
    const host = hostOf(endpoint.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0] ?? '').toLowerCase();
    add(scan, { tool: 'hasura', signature: 'hasura', ...(isLocalHost(host) ? { tier: 'dev' as const } : { target: { kind: 'host' as const, value: host } }), evidence: evidence(normPath(f.path), `hasura commands act on ${host} unless --endpoint names another.`, scan.lineOf(f, 'endpoint')) });
  }
  const clever = scan.match(/(?:^|\/)\.clever\.json$/)[0];
  if (clever) {
    const apps = asArray(dig(readJson(clever.content), 'apps')).filter(isRecord).map((a) => asString(a.alias) ?? asString(a.name)).filter((n): n is string => !!n);
    if (apps.length === 1 && apps[0]) add(scan, { tool: 'clever', signature: 'clever', target: { kind: 'app', value: apps[0] }, tier: tierOfName(apps[0]) ?? scan.labelFor(apps[0]) ?? 'prod', evidence: evidence(normPath(clever.path), `${apps[0]} is the only Clever Cloud app linked here.`) });
  }
  for (const f of scan.match(/(?:^|\/)\.elasticbeanstalk\/config(?:\.global)?\.ya?ml$/)) {
    const defaults = dig(readYaml(f.content), 'branch-defaults');
    const names = isRecord(defaults) ? [...new Set(Object.values(defaults).map((v) => asString(dig(v, 'environment'))).filter((n): n is string => !!n))] : [];
    if (names.length === 1 && names[0]) add(scan, { tool: 'eb', signature: 'eb', target: { kind: 'app', value: names[0] }, evidence: evidence(normPath(f.path), `eb commands that name no environment act on ${names[0]}.`, scan.lineOf(f, names[0])) });
    else for (const n of names) {
      // The default branch's environment, beside ones for other branches.
      const main = asString(dig(defaults, scan.digest.git?.default_branch ?? 'main', 'environment')) === n;
      const t = tierOfName(n) ?? (main ? 'prod' : null);
      if (t) scan.note('app', n, t, normPath(f.path), `An Elastic Beanstalk environment (${baseName(f.path)}).`, { line: scan.lineOf(f, n), family: 'eb-env' });
    }
  }
}

/** Where each tool lands by itself, from the files that settle it. */
export function readContexts(scan: Scan): void {
  for (const read of [fromSelected, fromLinks]) {
    try {
      read(scan);
    } catch {
      // One unreadable file must not cost the rest of the profile.
    }
  }
}
