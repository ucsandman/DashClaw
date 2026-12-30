// The other pipeline formats: Azure Pipelines, Cloud Build, CodeBuild, Travis,
// Drone and Woodpecker, Buildkite, Semaphore, AppVeyor, Codemagic, Bitrise and
// Jenkins. Each is read into the same units GitHub Actions gives (`ci.ts`).

import type { DigestFile } from '../types';
import { commandsInCode, constantsIn } from './assign';
import type { CiUnit } from './ci';
import { asArray, asString, isRecord, readJson, readYaml, readYamlAll } from './formats';
import { dirName, joinPath, normPath, type Scan } from './scan';

type Rec = Record<string, unknown>;

const strings = (v: unknown): string[] => asArray(v).flat().map((x) => asString(x) ?? '').filter(Boolean);

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isRecord(v)) for (const [k, x] of Object.entries(v)) { const s = asString(x); if (s != null) out[k] = s; }
  return out;
}

interface Start { branches: string[]; tags: string[]; manual?: boolean; pr?: boolean }

function unit(scan: Scan, file: DigestFile, job: string, step: string | null, start: Start, part: Partial<CiUnit>): CiUnit {
  const path = normPath(file.path);
  const first = part.run?.join('\n').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? part.uses ?? job;
  return {
    file: path, line: scan.lineOf(file, first.slice(0, 60)), workflow: path.split('/').pop() ?? path, workflowName: null, job, step,
    run: [], uses: null, with: {}, env: {}, cwd: null, environment: null,
    branches: start.branches, tags: start.tags, manual: start.manual === true,
    pullRequestOnly: start.pr === true && start.branches.length === 0 && start.tags.length === 0, onRelease: false, ...part,
  };
}

/** `refs/heads/main` to `main`; a pattern only when it is a plain glob. */
const branchName = (b: string) => b.replace(/^refs\/heads\//, '').replace(/^\^|\$$/g, '');
const isRef = (b: string) => /^[\w./*-]+$/.test(b) && !b.startsWith('!');

// ── Azure Pipelines ─────────────────────────────────────────────────────────

function azureTrigger(doc: Rec, def: string | null): Start {
  const t = doc.trigger;
  if (asString(t) === 'none') return { branches: [], tags: [], manual: true };
  const list = Array.isArray(t) || asString(t) ? strings(t) : isRecord(t) ? strings(isRecord(t.branches) ? t.branches.include : t.branches) : [];
  const tags = isRecord(t) && isRecord(t.tags) ? strings(t.tags.include) : isRecord(t) ? strings(t.tags) : [];
  const branches = list.map(branchName).filter(isRef);
  return { branches: branches.length > 0 ? branches : tags.length === 0 && def ? [def] : [], tags };
}

function fromAzure(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  if (!isRecord(doc)) return [];
  const out: CiUnit[] = [];
  const start = azureTrigger(doc, scan.digest.git?.default_branch ?? null);
  const varsOf = (v: unknown): Record<string, string> => (Array.isArray(v)
    ? Object.fromEntries(v.filter(isRecord).map((x) => [asString(x.name) ?? '', asString(x.value) ?? '']).filter(([k, x]) => k && x))
    : stringMap(v));
  const walk = (node: unknown, ctx: { vars: Record<string, string>; job: string; environment: string | null; start: Start; inside: string[] }, depth: number): void => {
    if (depth > 14 || out.length > 400) return;
    if (Array.isArray(node)) { for (const x of node) walk(x, ctx, depth + 1); return; }
    if (!isRecord(node)) return;
    const vars = node.variables != null ? { ...ctx.vars, ...varsOf(node.variables) } : ctx.vars;
    const fill = (t: string) => t.replace(/\$\(([\w.]+)\)|\$\{\{\s*(?:variables|parameters)\.([\w.]+)\s*\}\}/g, (w, a: string | undefined, b: string | undefined) => {
      const key = a ?? b ?? '';
      const hit = Object.entries(vars).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
      return hit ?? (/^(?:Build\.(?:SourceVersion|BuildId|BuildNumber)|Build\.SourceBranchName)$/i.test(key) ? '$REF' : a ? `$${key.replace(/\./g, '_')}` : w);
    });
    const label = asString(node.stage) ?? asString(node.job) ?? asString(node.deployment);
    let at = ctx.start;
    for (const m of (asString(node.condition) ?? '').matchAll(/refs\/(heads|tags)\/([\w./-]+)/g)) at = m[1] === 'heads' ? { branches: [m[2] ?? ''], tags: [] } : { branches: [], tags: [`${m[2] ?? ''}*`] };
    const env = asString(node.environment) ?? (isRecord(node.environment) ? asString(node.environment.name) : null);
    const next = { inside: ctx.inside, vars, start: at, job: [ctx.job, label ?? ''].filter(Boolean).join(' '), environment: env ? fill(env).split('.')[0] ?? null : ctx.environment };
    const script = asString(node.script) ?? asString(node.bash) ?? asString(node.pwsh) ?? asString(node.powershell);
    const name = asString(node.displayName) ?? null;
    if (script) out.push(unit(scan, file, next.job || 'pipeline', name, at, { run: [fill(script)], env: stringMap(node.env), environment: next.environment, cwd: asString(node.workingDirectory) }));
    const task = asString(node.task);
    if (task) {
      const inputs = Object.fromEntries(Object.entries(stringMap(node.inputs)).map(([k, v]) => [k, fill(v)]));
      const inline = inputs.inlineScript ?? inputs.script;
      out.push(unit(scan, file, next.job || 'pipeline', name, at, {
        uses: `azure-task/${task.replace(/@.*$/, '').toLowerCase()}`, with: inputs, environment: next.environment,
        run: inline ? [inline] : /^AzureCLI|^Kubernetes|^HelmDeploy/i.test(task) && inputs.command ? [`${/^Helm/i.test(task) ? 'helm' : 'kubectl'} ${inputs.command} ${inputs.arguments ?? ''}`] : [],
      }));
    }
    // `- template: build/ring.yml` with its own parameters: the file it names, filled in.
    const template = asString(node.template);
    if (template && !template.includes('@') && ctx.inside.length < 4) {
      const base = dirName(normPath(file.path));
      const found = [template.replace(/^\//, ''), joinPath(base, template)].map((p) => scan.file(p)).find((f) => f && f !== file && !ctx.inside.includes(f.path));
      const inner = found ? readYaml(found.content) : null;
      if (found && isRecord(inner)) {
        const defaults = Object.fromEntries(asArray(inner.parameters).filter(isRecord).map((p) => [asString(p.name) ?? '', asString(p.default) ?? '']).filter(([k, v]) => k && v));
        const given = Object.fromEntries(Object.entries(stringMap(node.parameters)).map(([k, v]) => [k, fill(v)]));
        const own = isRecord(inner.parameters) ? stringMap(inner.parameters) : {};
        const { parameters: _p, trigger: _t, extends: _e, ...rest } = inner;
        walk(rest, { ...next, vars: { ...vars, ...defaults, ...own, ...given }, inside: [...ctx.inside, found.path] }, depth + 1);
      }
    }
    // `- ${{ if eq(variables['Build.SourceBranch'], 'refs/heads/main') }}:`
    for (const [key, value] of Object.entries(node)) if (/^\$\{\{\s*(?:if|else|each)/.test(key)) {
      const ref = /refs\/heads\/([\w./-]+)/.exec(key)?.[1];
      walk(value, ref && !/\bne\(/.test(key) ? { ...next, start: { branches: [ref], tags: [] } } : next, depth + 1);
    }
    for (const key of ['stages', 'jobs', 'steps', 'extends', 'strategy', 'runOnce', 'rolling', 'canary', 'deploy', 'preDeploy', 'routeTraffic', 'postRouteTraffic', 'on', 'success']) if (node[key] != null) walk(node[key], next, depth + 1);
  };
  walk(doc, { vars: {}, job: '', environment: null, start, inside: [] }, 0);
  return out;
}

// ── Google Cloud Build, AWS CodeBuild ───────────────────────────────────────

const quote = (w: string) => (/^[\w@%+=:,./${}~-]+$/.test(w) ? w : `"${w.replace(/(["\\])/g, '\\$1')}"`);

function fromCloudBuild(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = /\.json$/i.test(file.path) ? readJson(file.content) : readYaml(file.content);
  if (!isRecord(doc)) return [];
  const subs = stringMap(doc.substitutions);
  const fill = (t: string) => t.replace(/\$\{?(_[A-Z0-9_]+)\}?/g, (w, n: string) => subs[n] ?? w).replace(/\$\{?(?:SHORT_SHA|COMMIT_SHA|BUILD_ID|TAG_NAME|REVISION_ID)\}?/g, '$REF');
  const def = scan.digest.git?.default_branch;
  const out: CiUnit[] = [];
  for (const step of asArray(doc.steps).filter(isRecord)) {
    const args = strings(step.args).map(fill);
    const image = (asString(step.name) ?? '').split('/').pop()?.replace(/[:@].*$/, '') ?? '';
    const entry = asString(step.entrypoint) ?? (/^(?:docker|gcloud|kubectl|gsutil|bq|npm|yarn|terraform|helm|git|firebase|make)$/.test(image) ? image : image === 'cloud-sdk' ? 'gcloud' : image === 'gke-deploy' ? 'gke-deploy' : '');
    const script = asString(step.script) ?? (/^(?:ba)?sh$/.test(entry.split('/').pop() ?? '') ? args.filter((a) => !/^-\w+$/.test(a)).join('\n') : [entry, ...args.map(quote)].join(' '));
    const env = Object.fromEntries(strings(step.env).map((e) => [e.split('=')[0] ?? '', fill(e.split('=').slice(1).join('='))]));
    // The kubectl builder takes its cluster from these variables.
    const cluster: Record<string, string> = env.CLOUDSDK_CONTAINER_CLUSTER ? { cluster: env.CLOUDSDK_CONTAINER_CLUSTER } : {};
    // What starts a Cloud Build is kept in the console, not here.
    out.push(unit(scan, file, asString(step.id) ?? image, null, { branches: def ? [def] : [], tags: [] }, { run: [fill(script)], env: { ...env, ...cluster } }));
  }
  return out;
}

function fromBuildspec(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  if (!isRecord(doc) || !isRecord(doc.phases)) return [];
  const def = scan.digest.git?.default_branch;
  const env = isRecord(doc.env) ? stringMap(doc.env.variables) : {};
  return Object.entries(doc.phases).filter(([, p]) => isRecord(p)).map(([name, p]) => unit(scan, file, `codebuild ${name}`, null, { branches: def ? [def] : [], tags: [] }, { run: [strings((p as Rec).commands).join('\n')], env }));
}

// ── Travis, AppVeyor ────────────────────────────────────────────────────────

function fromTravis(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  if (!isRecord(doc)) return [];
  const def = scan.digest.git?.default_branch ?? null;
  const out: CiUnit[] = [];
  const env = Object.fromEntries(strings(isRecord(doc.env) ? doc.env.global : doc.env).flatMap((l) => [...l.matchAll(/([A-Z_][A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g)].map((m) => [m[1] ?? '', (m[2] ?? '').replace(/^["']|["']$/g, '')])));
  const only = isRecord(doc.branches) ? strings(doc.branches.only).filter(isRef) : [];
  const read = (node: Rec, name: string) => {
    for (const key of ['script', 'after_success', 'after_script']) {
      const run = strings(node[key]);
      if (run.length > 0) out.push(unit(scan, file, `${name} ${key}`, null, { branches: only.length > 0 ? only : def ? [def] : [], tags: [] }, { run: [run.join('\n')], env }));
    }
    for (const d of asArray(node.deploy).filter(isRecord)) {
      const on = isRecord(d.on) ? d.on : (d as Rec).true && isRecord((d as Rec).true) ? (d as Rec).true as Rec : {};
      const tags = asString(on.tags) === 'true' ? ['*'] : [];
      const branches = strings(on.branch).filter(isRef);
      const provider = asString(d.provider) ?? 'script';
      out.push(unit(scan, file, `${name} deploy`, null, { branches: branches.length > 0 ? branches : tags.length === 0 && def ? [def] : [], tags }, {
        uses: provider === 'script' ? null : `travis-deploy/${provider}`, run: provider === 'script' ? strings(d.script) : [], env,
        with: { ...stringMap(d), ...(isRecord(d.app) ? stringMap(d.app) : {}) },
      }));
    }
  };
  read(doc, 'travis');
  const jobs = isRecord(doc.jobs) ? doc.jobs.include : isRecord(doc.matrix) ? doc.matrix.include : null;
  for (const job of asArray(jobs).filter(isRecord)) read(job, asString(job.stage) ?? asString(job.name) ?? 'travis');
  return out;
}

function fromAppveyor(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  if (!isRecord(doc)) return [];
  const def = scan.digest.git?.default_branch;
  const only = isRecord(doc.branches) ? strings(doc.branches.only).filter(isRef) : [];
  const start = { branches: only.length > 0 ? only : def ? [def] : [], tags: [] };
  const out: CiUnit[] = [];
  const run = asArray(doc.deploy_script).map((x) => asString(x) ?? (isRecord(x) ? Object.values(stringMap(x)).join('\n') : '')).filter(Boolean);
  if (run.length > 0) out.push(unit(scan, file, 'deploy', null, start, { run }));
  for (const d of asArray(doc.deploy).filter(isRecord)) out.push(unit(scan, file, 'deploy', null, start, { uses: `appveyor-deploy/${asString(d.provider) ?? 'environment'}`.toLowerCase(), with: stringMap(d) }));
  return out;
}

// ── Drone, Woodpecker, Buildkite, Semaphore ─────────────────────────────────

/** `when: { branch: main, event: push }` in any of the shapes Drone and Woodpecker take. */
function whenOf(raw: unknown, fallback: Start): Start {
  const one = Array.isArray(raw) ? raw.filter(isRecord) : isRecord(raw) ? [raw] : [];
  if (one.length === 0) return fallback;
  const out: Start = { branches: [], tags: [] };
  for (const w of one) {
    const list = (v: unknown) => strings(isRecord(v) ? v.include : v);
    const events = list(w.event);
    const branches = [...list(w.branch), ...list(w.ref).filter((r) => r.startsWith('refs/heads/'))].map(branchName).filter(isRef);
    const tags = list(w.ref).filter((r) => r.startsWith('refs/tags/')).map((r) => r.replace('refs/tags/', '').replace(/\*\*$/, '*'));
    if (events.includes('tag')) out.tags.push(...(tags.length > 0 ? tags : ['*']));
    else out.tags.push(...tags);
    if (events.includes('promote')) out.manual = true;
    if (events.length > 0 && events.every((e) => e === 'pull_request')) out.pr = true;
    else if (branches.length > 0) out.branches.push(...branches);
    else if ((events.length === 0 || events.includes('push')) && tags.length === 0) out.branches.push(...fallback.branches);
  }
  return out;
}

function fromDrone(scan: Scan, file: DigestFile): CiUnit[] {
  const def = scan.digest.git?.default_branch;
  const out: CiUnit[] = [];
  for (const doc of readYamlAll(file.content)) {
    if (!isRecord(doc)) continue;
    const start = whenOf(doc.trigger ?? doc.when, { branches: def ? [def] : [], tags: [] });
    const steps = doc.steps ?? doc.pipeline;
    const list: Array<[string, unknown]> = Array.isArray(steps) ? steps.map((s) => [isRecord(s) ? asString(s.name) ?? 'step' : 'step', s]) : isRecord(steps) ? Object.entries(steps) : [];
    for (const [name, step] of list) {
      if (!isRecord(step)) continue;
      const at = whenOf(step.when, start);
      const run = strings(step.commands);
      const settings = { ...stringMap(step.settings), ...(run.length === 0 ? Object.fromEntries(Object.entries(stringMap(step)).filter(([k]) => !/^(?:name|image|pull|when)$/.test(k))) : {}) };
      out.push(unit(scan, file, name, null, at, { run: run.length > 0 ? [run.join('\n')] : [], uses: run.length === 0 ? `plugin/${(asString(step.image) ?? '').replace(/:[^:/]*$/, '').toLowerCase()}` : null, with: settings, env: stringMap(step.environment) }));
    }
  }
  return out;
}

function fromBuildkite(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  const def = scan.digest.git?.default_branch;
  const out: CiUnit[] = [];
  const env = isRecord(doc) ? stringMap(doc.env) : {};
  const walk = (steps: unknown, start: Start, depth: number) => {
    for (const step of asArray(steps)) {
      if (!isRecord(step) || depth > 4) continue;
      const cond = asString(step.if) ?? '';
      const only = [...strings(step.branches).flatMap((b) => b.split(/\s+/)), ...[...cond.matchAll(/build\.branch\s*==\s*['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '')].filter(isRef);
      const tag = /build\.tag\s*(?:!=\s*(?:null|['"]{2})|=~)/.test(cond);
      const at: Start = tag ? { branches: [], tags: [/build\.tag\s*=~\s*\/\^?([A-Za-z0-9_-]+)/.exec(cond)?.[1] ?? ''].map((h) => `${h}*`) } : only.length > 0 ? { branches: only, tags: [] } : start;
      if (step.steps != null) { walk(step.steps, at, depth + 1); continue; }
      const run = strings(step.command ?? step.commands);
      const name = asString(step.label) ?? asString(step.name) ?? asString(step.key) ?? 'step';
      if (run.length > 0) out.push(unit(scan, file, name, null, at, { run: [run.join('\n')], env: { ...env, ...stringMap(step.env) }, cwd: null }));
      for (const plugin of asArray(step.plugins).filter(isRecord)) for (const [p, body] of Object.entries(plugin)) out.push(unit(scan, file, name, null, at, { uses: `plugin/${p.replace(/#.*$/, '').toLowerCase()}`, with: stringMap(body) }));
    }
  };
  walk(isRecord(doc) ? doc.steps : doc, { branches: def ? [def] : [], tags: [] }, 0);
  return out;
}

function fromSemaphore(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  if (!isRecord(doc)) return [];
  const def = scan.digest.git?.default_branch;
  const out: CiUnit[] = [];
  for (const block of asArray(doc.blocks).filter(isRecord)) {
    const task = isRecord(block.task) ? block.task : {};
    const env = Object.fromEntries(asArray(task.env_vars).filter(isRecord).map((e) => [asString(e.name) ?? '', asString(e.value) ?? '']));
    for (const job of asArray(task.jobs).filter(isRecord)) out.push(unit(scan, file, `${asString(doc.name) ?? ''} ${asString(block.name) ?? ''} ${asString(job.name) ?? ''}`.trim(), null, { branches: def ? [def] : [], tags: [] }, { run: [strings(job.commands).join('\n')], env }));
  }
  return out;
}

// ── Codemagic, Bitrise ──────────────────────────────────────────────────────

function fromCodemagic(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  const out: CiUnit[] = [];
  if (!isRecord(doc) || !isRecord(doc.workflows)) return out;
  for (const [key, wf] of Object.entries(doc.workflows)) {
    if (!isRecord(wf)) continue;
    const trig = isRecord(wf.triggering) ? wf.triggering : {};
    const branches = asArray(trig.branch_patterns).filter(isRecord).filter((b) => asString(b.include) !== 'false').map((b) => asString(b.pattern) ?? '').filter(isRef);
    const tags = asArray(trig.tag_patterns).filter(isRecord).map((b) => asString(b.pattern) ?? '').filter(Boolean);
    const start = { branches, tags, manual: branches.length + tags.length === 0 };
    const name = `${key} ${asString(wf.name) ?? ''}`.trim();
    for (const s of asArray(wf.scripts)) {
      const text = asString(s) ?? (isRecord(s) ? asString(s.script) : null);
      if (text) out.push(unit(scan, file, name, isRecord(s) ? asString(s.name) : null, start, { run: [text], env: isRecord(wf.environment) ? stringMap(wf.environment.vars) : {} }));
    }
    const pub = isRecord(wf.publishing) ? wf.publishing : {};
    for (const store of ['app_store_connect', 'google_play', 'firebase']) if (pub[store] != null) out.push(unit(scan, file, name, null, start, { uses: `codemagic/publish-${store}`, with: stringMap(pub[store]) }));
  }
  return out;
}

function fromBitrise(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  const out: CiUnit[] = [];
  if (!isRecord(doc) || !isRecord(doc.workflows)) return out;
  const triggers = asArray(doc.trigger_map).filter(isRecord);
  for (const [name, wf] of Object.entries(doc.workflows)) {
    if (!isRecord(wf)) continue;
    const mine = triggers.filter((t) => asString(t.workflow) === name);
    const start = { branches: mine.map((t) => asString(t.push_branch) ?? '').filter((b) => b && b !== '*'), tags: mine.map((t) => asString(t.tag) ?? '').filter(Boolean), manual: mine.length === 0 };
    for (const step of asArray(wf.steps).filter(isRecord)) for (const [id, body] of Object.entries(step)) {
      const inputs = isRecord(body) ? Object.assign({}, ...asArray(body.inputs).filter(isRecord).map(stringMap)) as Record<string, string> : {};
      out.push(unit(scan, file, name, isRecord(body) ? asString(body.title) : null, start, /^script\b/.test(id) ? { run: [inputs.content ?? ''] } : { uses: `bitrise/${id.replace(/@.*$/, '').toLowerCase()}`, with: inputs }));
    }
  }
  return out;
}

// ── Jenkins ─────────────────────────────────────────────────────────────────

function fromJenkins(scan: Scan, file: DigestFile): CiUnit[] {
  const text = file.content;
  const def = scan.digest.git?.default_branch;
  const constants = constantsIn(text);
  const env = Object.fromEntries([...constants]);
  const out: CiUnit[] = [];
  const marks = [...text.matchAll(/\bstage\s*\(\s*['"]([^'"]+)['"]\s*\)/g)];
  const parts = marks.length > 0 ? marks.map((m, i) => ({ name: m[1] ?? '', body: text.slice(m.index ?? 0, marks[i + 1]?.index ?? text.length) })) : [{ name: 'pipeline', body: text }];
  for (const part of parts) {
    const branches = [
      ...[...part.body.matchAll(/\bbranch\s*(?:\(\s*)?(?:pattern\s*:\s*)?['"]([^'"]+)['"]/g)].map((m) => m[1] ?? ''),
      ...[...part.body.matchAll(/(?:BRANCH_NAME|GIT_BRANCH)\s*==\s*['"](?:origin\/)?([^'"]+)['"]/g)].map((m) => m[1] ?? ''),
    ].filter(isRef);
    const onTag = /\bbuildingTag\s*\(|\btag\s+['"]|\bTAG_NAME\b/.test(part.body) && branches.length === 0;
    const start: Start = branches.length > 0 ? { branches, tags: [] } : onTag ? { branches: [], tags: [/\btag\s+(?:pattern\s*:\s*)?['"]([^'"]+)['"]/.exec(part.body)?.[1] ?? '*'] } : { branches: def ? [def] : [], tags: [] };
    const run = commandsInCode(part.body, text).map((c) => c.text);
    if (run.length > 0) out.push(unit(scan, file, part.name, null, start, { run: [run.join('\n')], env }));
    for (const m of part.body.matchAll(/\b(kubernetesDeploy|sshPublisher|deployToKubernetes|openshiftDeploy|cfDeploy|awsCodeDeploy|ecsDeploy|withAWS|build\s+job)\b/g)) if (m[1] !== 'withAWS') out.push(unit(scan, file, part.name, null, start, { uses: `jenkins/deploy-${(m[1] ?? '').replace(/\s+/g, '-').toLowerCase()}` }));
  }
  return out;
}

const READERS: Array<[RegExp, (scan: Scan, file: DigestFile) => CiUnit[]]> = [
  [/(?:^|\/)azure-pipelines[\w.-]*\.ya?ml$|(?:^|\/)\.azure(?:-pipelines|devops)?\/[\w./-]+\.ya?ml$/i, fromAzure],
  [/(?:^|\/)cloudbuild[\w.-]*\.(?:ya?ml|json)$/i, fromCloudBuild],
  [/(?:^|\/)buildspec[\w.-]*\.ya?ml$/i, fromBuildspec],
  [/(?:^|\/)\.travis\.ya?ml$/i, fromTravis],
  [/(?:^|\/)\.?appveyor\.ya?ml$/i, fromAppveyor],
  [/(?:^|\/)\.(?:drone|woodpecker)(?:[\w.-]*\.ya?ml$|\/[\w./-]+\.ya?ml$)/i, fromDrone],
  [/(?:^|\/)\.buildkite\/[\w./-]+\.ya?ml$/i, fromBuildkite],
  [/(?:^|\/)\.semaphore\/[\w./-]+\.ya?ml$/i, fromSemaphore],
  [/(?:^|\/)codemagic\.ya?ml$/i, fromCodemagic],
  [/(?:^|\/)bitrise\.ya?ml$/i, fromBitrise],
  [/(?:^|\/)jenkinsfile[\w.-]*$/i, fromJenkins],
];

/** Units of a pipeline file in one of the formats above; null when it is none of them. */
export function readPipeline(scan: Scan, file: DigestFile): CiUnit[] | null {
  const path = normPath(file.path);
  for (const [re, read] of READERS) if (re.test(path)) return read(scan, file);
  return null;
}
