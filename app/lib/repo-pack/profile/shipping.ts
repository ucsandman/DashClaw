// How the repository ships: which pushes and tags start a production deploy,
// which names CI ships to, and which commands start the same thing by hand.

import type { Evidence, ProfileCommand, TargetKind } from '../types';
import { labelOfUnit, type CiUnit } from './ci';
import { family, gatherNames, judge, runKeysOf, type Knowledge } from './commands';
import { labelInName, tierOfLabel, tierOfVarName, type Tier } from './labels';
import type { Judged, Runnable } from './runnables';
import type { Scan } from './scan';
import { readScript, segmentsOf, withDefaults } from './shell';
import { typedNames } from './typing';

const LONG_LIVED = /^(?:main|master|trunk|release|releases|production|prod|live|stable|deploy|develop|development|dev|staging|stage|stg|next|beta|canary)$|^(?:release|releases|stable|production|prod|support|maintenance)[/-].+$/;

/** Is this branch one people share (as opposed to a piece of work)? */
export function isLongLived(branch: string): boolean {
  return LONG_LIVED.test(branch) && !/^(?:release|releases)[/-].*(?:fix|feat|notes|prep)/.test(branch);
}

/** The environment a CI step acts on: its own label, else what starts it. */
export function tierOfUnit(scan: Scan, unit: CiUnit): Tier | null {
  const label = labelOfUnit(unit, (w) => scan.labelFor(w));
  if (label) return label;
  const named = [...namesInWith(unit).map((f) => f.value), ...unit.run.flatMap((t) => t.slice(0, 4000).split(/[\s"'=,;()]+/))];
  const told = new Set(named.map((v) => scan.said.get(v.toLowerCase())).filter((s) => s?.place).map((s) => s?.tier).filter((t): t is Tier => t != null));
  if (told.size === 1) return [...told][0] ?? null;
  if (unit.tags.length > 0 || unit.onRelease) return 'prod';
  const def = scan.digest.git?.default_branch ?? null;
  for (const b of unit.branches) {
    const t = tierOfLabel(b, true);
    if (t === 'prod' || b === def || /^release(?:[/-]|$)|^stable$/.test(b)) return 'prod';
    if (t) return t;
  }
  return null;
}

// ── deploy actions ──────────────────────────────────────────────────────────

/** `uses:` steps that ship. The number says how: 1 deploys an app, 2 publishes a package. */
const DEPLOY_ACTIONS: Array<[RegExp, 'deploy' | 'publish']> = [
  [/heroku-deploy|deploy-to-heroku/, 'deploy'],
  [/vercel-action|vercel\/action|deploy-to-vercel/, 'deploy'],
  [/actions-netlify|netlify\/actions/, 'deploy'],
  [/amazon-ecs-deploy-task-definition|aws-lambda-deploy|configure-aws-codedeploy|beanstalk-deploy|aws-cloudformation-github-deploy|s3-sync-action/, 'deploy'],
  [/google-github-actions\/deploy-/, 'deploy'],
  [/azure\/(?:webapps-deploy|functions-action|k8s-deploy|container-apps-deploy-action|static-web-apps-deploy|aks-set-context)/, 'deploy'],
  [/cloudflare\/(?:wrangler-action|pages-action)/, 'deploy'],
  [/action-hosting-deploy/, 'deploy'],
  [/digitalocean\/app_action/, 'deploy'],
  [/railway|render-deploy|koyeb/, 'deploy'],
  [/ssh-action|scp-action|ssh-deploy|rsync-deployments|sftp-deploy|ftp-deploy/, 'deploy'],
  [/capistrano-deploy|kamal/, 'deploy'],
  [/actions\/deploy-pages|actions-gh-pages|github-pages-deploy-action/, 'deploy'],
  [/pulumi\/actions|hashicorp\/tfc-workflows|terraform-apply/, 'deploy'],
  [/gh-action-pypi-publish|chart-releaser|npm-publish|publish-crates|rubygems\/release-gem|semantic-release-action|changesets\/action|goreleaser-action|action-gh-release|create-release|release-action|upload-google-play|upload-testflight/, 'publish'],
];

const SHIP_WORD = /(?:^|[^a-z])(?:deploy(?:s|ment|er)?|rollout|roll-out|release|publish|ship|promote|go-?live)(?![a-z])/;
// Steps around a deploy that ship nothing themselves.
const HARMLESS_ACTION = /artifact|cache|checkout|(?:^|[/_-])setup|release-(?:drafter|notes|please)|changelog|metadata|login|sarif|codecov|coverage|slack|notif|discord|lint|scan|semantic-pull|get-|download|wait|status|test|tag|bump|version/;

/** Does this step ship, going by the action it uses? An action nobody here knows is judged by its own name. */
export function deployAction(uses: string | null): 'deploy' | 'publish' | null {
  if (!uses) return null;
  for (const [re, kind] of DEPLOY_ACTIONS) if (re.test(uses)) return kind;
  if (/^azure-task\/(?:azure(?:rm)?webapp|azurefunctionapp|azurewebappcontainer|azurecontainerapps|kubernetesmanifest|helmdeploy|azurermwebappdeployment|azureresource\w*deployment|iiswebappdeployment\w*|copyfilesoverssh|ssh$|azurestaticwebapp|awss3upload|beanstalkdeploy\w*|ecsdeploy\w*|lambdadeploy\w*)/.test(uses)) return 'deploy';
  if (/^(?:azure-task\/(?:dotnetcorecli|nugetcommand|npm)$|travis-deploy\/(?:npm|pypi|rubygems|releases|cargo|packagecloud))/.test(uses)) return /dotnet|nugetcommand|azure-task\/npm/.test(uses) ? null : 'publish';
  if (/^(?:travis|appveyor)-deploy\/|^codemagic\/publish-/.test(uses)) return 'deploy';
  if (!HARMLESS_ACTION.test(uses) && (SHIP_WORD.test(uses) || /(?:^|\/)(?:drone-(?:ssh|scp|kubectl|helm|ecs|gke)|push-to-)/.test(uses))) return 'deploy';
  return null;
}

const SHIP_JOB = /(?:^|[^a-z])(?:deploy(?:s|ment|ing)?|rollout|release|publish|ship|promote|go-?live)(?![a-z])/i;
/** `curl -X POST "$DEPLOY_HOOK_URL"`: the platform is told to deploy, and nothing else says so. */
const DEPLOY_HOOK = /\b(?:curl|wget|http|Invoke-(?:WebRequest|RestMethod))\b[^\n]*(?:\$\{?\w*(?:DEPLOY|RENDER|FORGE|COOLIFY|VERCEL|NETLIFY|DOKPLOY|PLOI|PORTAINER)\w*(?:HOOK|URL|TRIGGER)|deploy_?hooks?|build_hooks|api\.render\.com\/deploy|forge\.laravel\.com|\/webhooks?\/(?:deploy|redeploy)|\/deploy\/)/i;

/** Actions that point later steps at a target without shipping themselves. */
const TARGET_ACTION = /get-gke-credentials|aws-actions\/configure-aws-credentials|google-github-actions\/auth|azure\/(?:login|aks-set-context)|kubectl-config|set-kubeconfig|setup-gcloud|setup-kubectl|amazon-ecs/;

const WITH_KIND: Record<string, TargetKind> = {
  appname: 'app', webappname: 'app', functionappname: 'app', containerappname: 'app', 'stack-name': 'app', stackname: 'app', 'function-app-name': 'app', family: 'app', release: 'app', releasename: 'app', repo: 'app',
  kubernetescluster: 'context', 'cluster-id': 'context', resourcegroupname: 'project', resourcegroup: 'project', azuresubscription: 'project', connectedservicename: 'project', gcp_project: 'project', database: 'db',
  'app-name': 'app', app_name: 'app', heroku_app_name: 'app', service: 'app', 'service-name': 'app', function_name: 'app', 'function-name': 'app',
  application_name: 'app', environment_name: 'app', site_id: 'app', 'project-name': 'app', projectname: 'app', app: 'app', name: 'app',
  cluster: 'context', cluster_name: 'context', 'cluster-name': 'context', context: 'context',
  project_id: 'project', projectid: 'project', project: 'project', 'resource-group': 'project', namespace: 'namespace', bucket: 'bucket', aws_s3_bucket: 'bucket', bucketname: 'bucket',
};

interface Found { kind: TargetKind; value: string }

function namesInWith(unit: CiUnit): Found[] {
  const out: Found[] = [];
  const action = deployAction(unit.uses);
  if (!action && !(unit.uses && TARGET_ACTION.test(unit.uses))) return out;
  for (const [key, value] of Object.entries(unit.with)) {
    const kind = WITH_KIND[key.toLowerCase()];
    if (kind && /^[A-Za-z0-9][\w.-]{1,100}$/.test(value) && !(key === 'name' && action === 'publish')) out.push({ kind, value });
    else for (const t of typedNames(key, value)) out.push(t);
  }
  // The context name `gcloud container clusters get-credentials` writes.
  const { cluster_name: cluster, location, project_id: project } = unit.with;
  if (cluster && location && project && !/[$]/.test(cluster + location + project)) out.push({ kind: 'context', value: `gke_${project}_${location}_${cluster}` });
  return out;
}

// ── reading commands of a step ──────────────────────────────────────────────

function linesOf(unit: CiUnit): string[] {
  const out: string[] = [];
  for (const text of unit.run) {
    const body = readScript([...(unit.cwd ? [`cd ${unit.cwd}`] : []), text].join('\n'));
    for (const line of body.lines.slice(0, 120)) {
      out.push(withDefaults(line.text, body.params).replace(/\$(?:\{(\w+)\}|(\w+))/g, (whole, a?: string, b?: string) => {
        // `--kube-context $CTX` where the job says `CTX: pier-admin`.
        const value = unit.env[a ?? b ?? ''];
        return value && /^[\w./:@-]{1,200}$/.test(value) ? value : whole;
      }));
    }
  }
  return out;
}

/** Commands that do the shipping are worth a rule; a login or a metrics upload is not. */
const SHIP_PROGRAMS = new Set([
  'fly', 'vercel', 'netlify', 'heroku', 'kamal', 'cap', 'wrangler', 'firebase', 'supabase', 'serverless', 'sst', 'sam', 'cdk',
  'terraform', 'pulumi', 'kubectl', 'helm', 'helmfile', 'skaffold', 'kustomize', 'argocd', 'gcloud', 'gsutil', 'bq', 'aws', 'az',
  'doctl', 'railway', 'eas', 'ansible', 'dbt', 'eb', 'copilot', 'ssh', 'scp', 'rsync', 'docker', 'twine', 'npm', 'pnpm', 'yarn', 'cargo',
  'gem', 'goreleaser', 'semantic-release', 'changeset', 'dokku', 'fastlane', 'gh', 'poetry', 'uv', 'hatch', 'flit', 'mvn', 'gradle', 'mix', 'lerna', 'nx',
]);
const PREPARES = /^(?:auth|login|configure|config|logout|init|get-credentials|setup)$/;

export interface UnitShip { ships: boolean; what: string | null }

/** Does this step change its environment? */
export function unitShips(unit: CiUnit, know: Knowledge, labelled: boolean): UnitShip {
  let guess: string | null = null;
  const action = deployAction(unit.uses);
  if (action) return { ships: true, what: unit.uses };
  const named = SHIP_JOB.test(`${unit.job} ${unit.step ?? ''}`);
  // `status() { curl …; }`: what the step itself defines says nothing by its name.
  const own = new Set(unit.run.flatMap((t) => [...t.matchAll(/(?:^|[\n;])[ \t]*(?:function[ \t]+)?([\w-]{1,60})[ \t]*\(\)[ \t]*\{/g)].map((m) => m[1] ?? '')));
  for (const text of linesOf(unit)) {
    for (const seg of segmentsOf(text)) {
      if (!seg.program || seg.inert || (seg.subcommand ?? []).some((s) => PREPARES.test(s))) continue;
      const v = judge(seg, know);
      if (v.reach === 'prod' || v.reach === 'deploy?') return { ships: true, what: seg.raw };
      if (v.reach === 'change?' && (SHIP_PROGRAMS.has(family(seg.program)) || seg.effect === 'run')) return { ships: true, what: seg.raw };
      if (v.reach === 'env' && (labelled || Object.values(unit.env).some((x) => /^\$[A-Z]/.test(x)))) return { ships: true, what: seg.raw };
      // A job somebody named "deploy" does deploy, even with a tool nobody here knows.
      if (named && !own.has(seg.program) && !unit.pullRequestOnly && (seg.effect === 'unknown' || (seg.effect === 'run' && !know.runnable(runKeysOf(seg))?.reads)) && v.reach === 'none' && !LOCAL_WORK.test(seg.raw)) guess ??= seg.raw;
    }
    if (DEPLOY_HOOK.test(text)) return { ships: true, what: text };
  }
  return guess ? { ships: true, what: guess } : { ships: false, what: null };
}

// What a deploy job also does: building, testing, waiting, reporting.
const LOCAL_WORK = /^\s*(?:sudo\s+)?(?:echo|printf|cd|ls|cat|mkdir|cp|mv|rm|chmod|export|source|sleep|set|test|\[|if|for|jq|sed|awk|grep|tar|zip|unzip|curl\s+-f?s*S?L?|apt(?:-get)?|apk|brew|pip3?|(?:npm|pnpm|yarn|bun)\s+(?:ci|install|i\b|test|run\s+(?:build|test|lint|typecheck|check|format|e2e)|build|test|lint)|npx\s+(?:tsc|eslint|jest|vitest|playwright)|go\s+(?:build|test|mod|vet)|cargo\s+(?:build|test|check|clippy|fmt)|mvn\s+[^\n]*(?:package|verify|test|install)|(?:\.\/)?(?:gradlew?|mvnw)\s+[^\n]*(?:build|test|assemble|check|package|verify)|dotnet\s+(?:build|test|restore|publish|pack)|bundle\s+(?:install|exec\s+(?:rspec|rubocop))|composer\s+(?:install|test)|make\s+(?:build|test|lint|check|install)|docker\s+(?:build|login|compose|tag|run)|git\s+(?:config|fetch|checkout|clone|log|describe|rev-parse|status|diff)|python3?\s+-m\s+(?:build|pytest|pip|venv)|pytest|tox|ruff|black|mypy|flutter\s+(?:build|test|pub|analyze)|hugo|jekyll|mkdocs\s+build)\b/;

/** Record the names CI ships to, with the environment of the step that names them. */
export function gatherFromCi(scan: Scan, units: CiUnit[], runnables: Runnable[]): void {
  const byKey = new Map<string, Runnable>();
  for (const r of runnables) for (const k of r.keys) if (!byKey.has(k)) byKey.set(k, r);
  const jobs = new Map<string, CiUnit[]>();
  for (const u of units) {
    const k = `${u.file}\u0000${u.job}`;
    jobs.set(k, [...(jobs.get(k) ?? []), u]);
  }
  for (const steps of jobs.values()) {
    // A job that only checks things names nothing worth a rule.
    const real = steps.some((u) => deployAction(u.uses) || (u.uses && TARGET_ACTION.test(u.uses)) || u.run.some((t) => !/^\s*(?:npm (?:ci|test|install)|pip install|make (?:lint|test))/.test(t)));
    if (!real) continue;
    // Steps that set up a target speak for the job when they carry no label themselves.
    const tiers = new Set(steps.map((u) => tierOfUnit(scan, u)).filter((t): t is Tier => t != null));
    for (const unit of steps) {
      const own = tierOfUnit(scan, unit);
      const tier = own ?? (tiers.size === 1 ? [...tiers][0] ?? null : null);
      const when = unit.tags.length > 0 ? `a push of tag ${unit.tags[0]}` : unit.branches.length > 0 ? `a push to ${unit.branches.join(' or ')}` : 'this workflow';
      const base = { file: unit.file, line: unit.line, tier };
      for (const found of namesInWith(unit)) {
        // What starts a job is a guess at what it is for; the documentation says it.
        const mine = labelInName(found.value) ? null : scan.said.get(found.value.toLowerCase())?.tier ?? tier;
        scan.note(found.kind, found.value, mine, unit.file, `Job ${unit.job.split(' ')[0]} uses it on ${when}.`, { line: unit.line, family: `ci-${found.kind}` });
      }
      for (const [key, value] of Object.entries(unit.env)) {
        if (/^\$|\$EXPR/.test(value)) continue;
        // `stage('Test')` sees the same variables as the deploy; that it tests says nothing about them.
        const side = tier === 'dev' && !unit.environment && tierOfVarName(key) == null ? null : tier;
        for (const t of typedNames(key, value)) scan.note(t.kind, t.value, t.local ? 'dev' : labelInName(t.value) ? null : side, unit.file, `${key} of job ${unit.job.split(' ')[0]}.`, { line: scan.lineOf(scan.file(unit.file), key), family: `ci-${t.kind}` });
      }
      for (const text of linesOf(unit)) {
        for (const seg of segmentsOf(text)) {
          // `gcloud builds submit` with nothing said builds and ships what the file's own substitutions name.
          if (/^cloudbuild\.(?:ya?ml|json)$/.test(unit.file) && seg.program === 'gcloud' && seg.effect === 'deploy') {
            const app = seg.positionals[0];
            if (app && /^[a-z][\w-]+$/.test(app) && !scan.defaults.some((d) => d.signature === 'gcloud builds submit')) scan.defaults.push({ tool: 'gcloud', signature: 'gcloud builds submit', target: { kind: 'app', value: app }, evidence: { file: unit.file, ...(unit.line != null ? { line: unit.line } : {}), note: `${unit.file} deploys ${app} unless a substitution says otherwise.` } });
          }
          if (seg.program) scan.uses(family(seg.program), unit.file, `CI runs ${seg.program}.`, unit.line);
          const group = gatherNames(scan, seg, { ...base, note: `CI runs ${short(seg.raw || text)} on ${when}.` });
          if (group.length > 1) scan.groups.push(group);
          // A script CI calls with no argument reaches what CI reaches.
          for (const key of runKeysOf(seg)) {
            const r = byKey.get(key);
            if (r && tier === 'prod' && seg.positionals.filter((p) => tierOfLabel(p)).length === 0) followInto(scan, r, byKey, unit, when, 0);
          }
        }
      }
    }
  }
}

function followInto(scan: Scan, r: Runnable, byKey: Map<string, Runnable>, unit: CiUnit, when: string, depth: number): void {
  if (depth > 3) return;
  for (const line of r.body.lines.slice(0, 120)) {
    if (line.conditional) continue;
    for (const seg of segmentsOf(withDefaults(line.text, r.body.params))) {
      if (seg.effect !== 'read') gatherNames(scan, seg, { file: r.file, line: r.line ?? line.line, tier: 'prod', note: `${r.command} uses it, and ${unit.file} runs that on ${when}.` });
      for (const key of runKeysOf(seg)) {
        const next = byKey.get(key);
        if (next && next !== r) followInto(scan, next, byKey, unit, when, depth + 1);
      }
    }
  }
}

function short(text: string, n = 90): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

// ── branches, tags and hand-started workflows ───────────────────────────────

export interface Shipping {
  branches: Map<string, Evidence>;
  tags: Map<string, Evidence>;
  /** Commands that start a production workflow by hand, or do in one line what CI does. */
  commands: ProfileCommand[];
}

export function readShipping(scan: Scan, units: CiUnit[], know: Knowledge): Shipping {
  const out: Shipping = { branches: new Map(), tags: new Map(), commands: [] };
  const dispatch = new Map<string, Evidence>();
  let release: Evidence | null = null;
  for (const unit of units) {
    const tier = tierOfUnit(scan, unit);
    // Started by hand only: production when it says so.
    const manualOnly = unit.manual && unit.branches.length === 0 && unit.tags.length === 0;
    if (tier !== 'prod' && !manualOnly) continue;
    const labelled = labelOfUnit(unit, (w) => scan.labelFor(w)) === 'prod';
    if (manualOnly && tier !== 'prod' && !/deploy|release|publish|ship|promote/i.test(`${unit.workflow} ${unit.workflowName ?? ''}`)) continue;
    const { ships, what } = unitShips(unit, know, labelled);
    if (!ships) continue;
    const ev: Evidence = { file: unit.file, note: '' };
    if (unit.line != null) ev.line = unit.line;
    const shown = short(what ?? 'a deploy', 80);
    for (const b of unit.branches) if (!out.branches.has(b)) out.branches.set(b, { ...ev, note: `A push to ${b} runs ${shown}.` });
    for (const t of unit.tags) if (!out.tags.has(t)) out.tags.set(t, { ...ev, note: `Pushing a tag that matches ${t} runs ${shown}.` });
    if (unit.onRelease) release ??= { ...ev, note: `Publishing a release runs ${shown}.` };
    if (unit.manual && unit.file.startsWith('.github/')) {
      const note = { ...ev, note: `Starting this workflow by hand runs ${shown}.` };
      if (!dispatch.has(unit.workflow)) dispatch.set(unit.workflow, note);
      if (unit.workflowName && /^[\w.-]+$/.test(unit.workflowName) && !dispatch.has(unit.workflowName)) dispatch.set(unit.workflowName, note);
    }
  }
  for (const [name, ev] of dispatch) out.commands.push({ command: `gh workflow run ${name}`, evidence: [ev] });
  const tagEv = release ?? [...out.tags.values()][0] ?? null;
  if (tagEv) out.commands.push({ command: 'gh release create', evidence: [{ ...tagEv, note: `Creates a release tag. ${tagEv.note}` }] });
  if (release && out.tags.size === 0) {
    const versioned = (scan.digest.git?.tags ?? []).filter((t) => /^v?\d+\.\d+/.test(t));
    if (versioned.length > 0) out.tags.set(versioned[0]?.startsWith('v') ? 'v*' : '[0-9]*', release);
  }
  return out;
}

// ── publishing from this machine ────────────────────────────────────────────

const PUBLISH: Array<[RegExp, string, string[]]> = [
  [/\bcargo\s+publish\b/, 'cargo', ['cargo publish', 'cargo yank']],
  [/\bnpm\s+publish\b/, 'npm', ['npm publish', 'npm unpublish', 'npm deprecate', 'npm dist-tag']],
  [/\bpnpm\s+(?:-r\s+)?publish\b/, 'pnpm', ['pnpm publish', 'npm publish']],
  [/\byarn\s+(?:npm\s+)?publish\b/, 'yarn', ['yarn publish', 'yarn npm publish', 'npm publish']],
  [/\btwine\s+upload\b|gh-action-pypi-publish/, 'twine', ['twine upload']],
  [/\bpoetry\s+publish\b/, 'poetry', ['poetry publish']],
  [/\buv\s+publish\b/, 'uv', ['uv publish']],
  [/\bgem\s+push\b|rubygems\/release-gem/, 'gem', ['gem push', 'gem yank']],
  [/\bgoreleaser\b/, 'goreleaser', ['goreleaser release']],
  [/\belectron-builder\b[^\n]{0,200}(?:--publish|-p)[ =](?:always|onTag\w*)/, 'electron-builder', ['electron-builder --publish always', 'electron-builder --publish onTag']],
  [/\belectron-forge\s+publish\b/, 'electron-forge', ['electron-forge publish']],
  [/\bbutler\s+push\b/, 'butler', ['butler push']],
  [/npm-publish|changesets\/action|semantic-release/, 'npm', ['npm publish', 'npm unpublish', 'npm deprecate', 'npm dist-tag']],
];

/** Registry commands of the package manager this repository publishes with. */
export function publishCommands(scan: Scan): ProfileCommand[] {
  const out: ProfileCommand[] = [];
  for (const file of scan.files) {
    if (/\.(?:md|rst|txt)$/i.test(file.path)) continue;
    for (const [re, , commands] of PUBLISH) {
      const m = re.exec(file.content);
      if (!m) continue;
      // A dry run alone is not a release.
      const line = file.content.slice(0, m.index).split('\n').length;
      const text = scan.lines(file)[line - 1] ?? '';
      if (/--dry-run/.test(text) && !scan.lines(file).some((l) => re.test(l) && !/--dry-run/.test(l))) continue;
      for (const command of commands) {
        if (out.some((c) => c.command === command)) continue;
        out.push({ command, evidence: [{ file: file.path, line, note: `This repository publishes a package here; \`${command}\` acts on the public registry.` }] });
      }
    }
  }
  return out;
}

/** The deploy commands themselves, as CI and the scripts run them against production. */
export function toolDeployCommands(scan: Scan, judged: Judged[]): ProfileCommand[] {
  const out: ProfileCommand[] = [];
  void judged;
  for (const d of scan.defaults) {
    if (d.tier === 'prod' && /\s(?:promote|rollback|pipelines:promote|submit)$/.test(d.signature)) {
      out.push({ command: d.signature, evidence: [d.evidence] });
    }
  }
  return out;
}
