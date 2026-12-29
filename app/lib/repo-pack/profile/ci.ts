// Continuous integration: the most reliable statement a repository makes about
// how it ships. Reads GitHub Actions, GitLab CI, CircleCI and Bitbucket
// Pipelines into one shape: a unit of commands, the branches or tags that
// start it, and whatever label its author gave it.

import type { DigestFile } from '../types';
import { asArray, asString, isRecord, readYaml } from './formats';
import { labelInName, tierOfLabel, tierOfVarName, type Tier } from './labels';
import { normPath, type Scan } from './scan';

export interface CiUnit {
  file: string;
  line?: number;
  /** Workflow file base name and display name, for `gh workflow run`. */
  workflow: string;
  workflowName: string | null;
  job: string;
  step: string | null;
  /** Commands of this step. */
  run: string[];
  /** `uses:` of a step, without its version. */
  uses: string | null;
  with: Record<string, string>;
  env: Record<string, string>;
  /** Directory the commands run in. */
  cwd: string | null;
  /** Declared environment (`environment: production`). */
  environment: string | null;
  branches: string[];
  tags: string[];
  /** Can a person start it by hand? */
  manual: boolean;
  /** Runs only for pull requests. */
  pullRequestOnly: boolean;
  /** Starts when a release is published. */
  onRelease: boolean;
}

function strings(v: unknown): string[] {
  return asArray(v).map((x) => asString(x) ?? '').filter(Boolean);
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(v)) return out;
  for (const [k, x] of Object.entries(v)) {
    const s = asString(x);
    if (s != null) out[k] = s;
  }
  return out;
}

// ── GitHub Actions ──────────────────────────────────────────────────────────

interface Triggers { branches: string[]; tags: string[]; manual: boolean; pr: boolean; release: boolean; push: boolean }

function githubTriggers(on: unknown, scan: Scan): Triggers {
  const t: Triggers = { branches: [], tags: [], manual: false, pr: false, release: false, push: false };
  const def = scan.digest.git?.default_branch;
  const names = typeof on === 'string' ? [on] : Array.isArray(on) ? strings(on) : isRecord(on) ? Object.keys(on) : [];
  for (const name of names) {
    const body = isRecord(on) ? on[name] : null;
    if (name === 'push') {
      t.push = true;
      const branches = isRecord(body) ? strings(body.branches) : [];
      const tags = isRecord(body) ? strings(body.tags) : [];
      t.branches.push(...branches.filter((b) => !b.startsWith('!')));
      t.tags.push(...tags.filter((b) => !b.startsWith('!')));
      if (branches.length === 0 && tags.length === 0 && def) t.branches.push(def);
    } else if (name === 'workflow_dispatch') t.manual = true;
    else if (name === 'pull_request' || name === 'pull_request_target') t.pr = true;
    else if (name === 'release') t.release = true;
    else if (name === 'workflow_run' && isRecord(body)) t.branches.push(...strings(body.branches));
  }
  return t;
}

/** Narrow the triggers of a workflow by an `if:` on a job or a step. */
function narrow(t: Triggers, cond: string | null): Triggers {
  if (!cond) return t;
  const c = cond.replace(/\$\{\{|\}\}/g, ' ');
  let out = { ...t, branches: [...t.branches], tags: [...t.tags] };
  const branches = new Set<string>();
  const notBranches = new Set<string>();
  for (const m of c.matchAll(/github\.(?:ref|ref_name|event\.workflow_run\.head_branch)\s*(==|!=)\s*['"]([^'"]+)['"]/g)) {
    const ref = m[2] ?? '';
    if (ref.startsWith('refs/tags/')) continue;
    (m[1] === '==' ? branches : notBranches).add(ref.replace(/^refs\/heads\//, ''));
  }
  for (const m of c.matchAll(/['"]refs\/heads\/([^'"]+)['"]\s*==\s*github\.ref/g)) branches.add(m[1] ?? '');
  const onTag = /startsWith\(\s*github\.ref\s*,\s*['"]refs\/tags\/([^'"]*)['"]\s*\)|github\.ref_type\s*==\s*['"]tag['"]/.exec(c);
  const notTag = /!\s*startsWith\(\s*github\.ref\s*,\s*['"]refs\/tags/.test(c);
  if (onTag && !notTag) {
    const prefix = onTag[1] ?? '';
    out = { ...out, branches: branches.size > 0 ? [...branches] : [], tags: out.tags.length > 0 ? out.tags : [`${prefix}*`], pr: false };
    return out;
  }
  if (branches.size > 0) out = { ...out, branches: [...branches], tags: [], pr: false };
  if (notBranches.size > 0) out.branches = out.branches.filter((b) => !notBranches.has(b));
  if (/github\.event_name\s*==\s*['"]pull_request['"]/.test(c)) out = { ...out, branches: [], tags: [], manual: false, release: false };
  if (/github\.event_name\s*==\s*['"]push['"]/.test(c)) out.pr = false;
  if (/github\.event_name\s*==\s*['"]workflow_dispatch['"]/.test(c) && !/\|\|/.test(c)) out = { ...out, branches: [], tags: [], pr: false, release: false };
  if (/github\.event_name\s*!=\s*['"]pull_request['"]/.test(c)) out.pr = false;
  if (/^\s*(?:false|failure\(\)|cancelled\(\))\s*$/.test(c)) out = { ...out, branches: [], tags: [], manual: false, release: false };
  return out;
}

function environmentName(v: unknown): string | null {
  const s = asString(v) ?? (isRecord(v) ? asString(v.name) : null);
  return s && !s.includes('${{') ? s : null;
}

/** Fill `${{ matrix.x }}` with each value of a simple matrix, `${{ env.X }}` and plain context values. */
function fillExpressions(text: string, env: Record<string, string>, tag: boolean): string {
  return text
    .replace(/\$\{\{\s*env\.([A-Za-z_]\w*)\s*\}\}/g, (w, n: string) => (env[n] != null && !env[n].includes('${{') ? env[n] : w))
    .replace(/\$\{\{\s*github\.(?:ref_name|sha|run_id|run_number|event\.release\.tag_name)\s*\}\}/g, tag ? '$TAG' : '$REF')
    .replace(/\$\{\{\s*secrets\.([A-Za-z_]\w*)\s*\}\}/g, '$$$1')
    .replace(/\$\{\{\s*vars\.([A-Za-z_]\w*)\s*\}\}/g, '$$$1')
    .replace(/\$\{\{\s*[^}]*\}\}/g, '$$EXPR');
}

function matrixRows(strategy: unknown): Array<Record<string, string>> {
  const matrix = isRecord(strategy) ? strategy.matrix : null;
  if (!isRecord(matrix)) return [{}];
  const include = asArray(matrix.include).filter(isRecord).map(stringMap);
  const axes = Object.entries(matrix).filter(([k, v]) => k !== 'include' && k !== 'exclude' && Array.isArray(v));
  let rows: Array<Record<string, string>> = [{}];
  for (const [key, values] of axes) {
    const next: Array<Record<string, string>> = [];
    for (const row of rows) for (const v of asArray(values)) {
      const s = asString(v);
      if (s != null) next.push({ ...row, [key]: s });
      else if (isRecord(v)) next.push({ ...row, ...Object.fromEntries(Object.entries(stringMap(v)).map(([k, x]) => [`${key}.${k}`, x])) });
    }
    rows = next.length > 0 ? next.slice(0, 12) : rows;
  }
  if (include.length > 0) rows = axes.length === 0 ? include.slice(0, 12) : [...rows, ...include].slice(0, 16);
  return rows.length > 0 ? rows : [{}];
}

function fromGithub(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  if (!isRecord(doc) || !isRecord(doc.jobs)) return [];
  // YAML 1.1 reads a bare `on:` key as true.
  const triggers = githubTriggers(doc.on ?? (doc as Record<string, unknown>).true, scan);
  const base = file.path.split('/').pop() ?? file.path;
  const wfEnv = stringMap(doc.env);
  const out: CiUnit[] = [];
  for (const [job, raw] of Object.entries(doc.jobs)) {
    if (!isRecord(raw)) continue;
    const jobTriggers = narrow(triggers, asString(raw.if));
    const jobEnv = { ...wfEnv, ...stringMap(raw.env) };
    const defaults = isRecord(raw.defaults) && isRecord(raw.defaults.run) ? asString(raw.defaults.run['working-directory']) : null;
    const rows = matrixRows(raw.strategy);
    const steps = asArray(raw.steps).filter(isRecord);
    // A job that calls a reusable workflow.
    if (steps.length === 0 && asString(raw.uses)) steps.push({ uses: raw.uses, with: raw.with });
    for (const row of rows) {
      const fill = (text: string, env: Record<string, string>) => fillExpressions(
        text.replace(/\$\{\{\s*matrix\.([A-Za-z_][\w.]*)\s*\}\}/g, (w, n: string) => row[n] ?? w), env, jobTriggers.tags.length > 0 && jobTriggers.branches.length === 0);
      const environment = environmentName(raw.environment)
        ?? (asString(raw.environment) || (isRecord(raw.environment) && asString(raw.environment.name)) ? fillMatrix(asString(raw.environment) ?? asString((raw.environment as Record<string, unknown>).name) ?? '', row) : null);
      for (const step of steps) {
        const t = narrow(jobTriggers, asString(step.if));
        const env = { ...jobEnv, ...stringMap(step.env) };
        const run = asString(step.run);
        const uses = asString(step.uses);
        if (!run && !uses) continue;
        const name = asString(step.name);
        const filledEnv = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, fill(v, env)]));
        const first = run ? run.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? '' : uses ?? '';
        out.push({
          file: normPath(file.path),
          line: scan.lineOf(file, first.slice(0, 60)),
          workflow: base,
          workflowName: asString(doc.name),
          job: [job, asString(raw.name) ?? ''].filter(Boolean).join(' '),
          step: name,
          run: run ? [fill(run, env)] : [],
          uses: uses ? uses.replace(/@[^@]*$/, '').toLowerCase() : null,
          with: Object.fromEntries(Object.entries(stringMap(step.with)).map(([k, v]) => [k, fill(v, env)])),
          env: filledEnv,
          cwd: asString(step['working-directory']) ?? defaults,
          environment,
          branches: t.branches,
          tags: t.tags,
          manual: t.manual,
          pullRequestOnly: t.pr && t.branches.length === 0 && t.tags.length === 0 && !t.manual && !t.release,
          onRelease: t.release,
        });
      }
    }
  }
  return out;
}

function fillMatrix(text: string, row: Record<string, string>): string | null {
  const filled = text.replace(/\$\{\{\s*matrix\.([A-Za-z_][\w.]*)\s*\}\}/g, (w, n: string) => row[n] ?? w);
  return filled.includes('${{') || !filled ? null : filled;
}

// ── GitLab CI ───────────────────────────────────────────────────────────────

const GITLAB_RESERVED = new Set(['stages', 'variables', 'default', 'include', 'workflow', 'image', 'services', 'before_script', 'after_script', 'cache', 'pages']);

function gitlabRefs(job: Record<string, unknown>, def: string | null): { branches: string[]; tags: string[]; manual: boolean; pr: boolean } {
  const out = { branches: [] as string[], tags: [] as string[], manual: false, pr: false };
  const readRef = (ref: string) => {
    if (ref === 'tags') out.tags.push('*');
    else if (ref === 'merge_requests') out.pr = true;
    else if (ref === 'branches') { if (def) out.branches.push(def); }
    else if (/^\/.*\/$/.test(ref)) {
      const body = ref.slice(1, -1).replace(/^\^/, '').replace(/\$$/, '');
      const head = /^[A-Za-z0-9_-]+/.exec(body)?.[0] ?? '';
      if (head) out.tags.push(`${head}*`);
    } else if (/^[\w./-]+$/.test(ref)) out.branches.push(ref);
  };
  const only = job.only;
  for (const ref of isRecord(only) ? strings(only.refs) : strings(only)) readRef(ref);
  for (const rule of asArray(job.rules).filter(isRecord)) {
    const cond = asString(rule.if) ?? '';
    if (asString(rule.when) === 'never') continue;
    if (asString(rule.when) === 'manual') out.manual = true;
    for (const m of cond.matchAll(/\$CI_COMMIT_(?:BRANCH|REF_NAME)\s*==\s*(?:["']([^"']+)["']|(\$CI_DEFAULT_BRANCH))/g)) {
      const name = m[1] ?? def;
      if (name) out.branches.push(name);
    }
    if (/\$CI_COMMIT_TAG/.test(cond)) {
      const pattern = /\$CI_COMMIT_TAG\s*=~\s*\/\^?([A-Za-z0-9_-]+)/.exec(cond)?.[1];
      out.tags.push(pattern ? `${pattern}*` : '*');
    }
    if (/merge_request/.test(cond)) out.pr = true;
  }
  if (asString(job.when) === 'manual') out.manual = true;
  return out;
}

function fromGitlab(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  if (!isRecord(doc)) return [];
  const def = scan.digest.git?.default_branch ?? null;
  const out: CiUnit[] = [];
  const globalEnv = stringMap(doc.variables);
  const resolveExtends = (job: Record<string, unknown>, depth = 0): Record<string, unknown> => {
    let merged: Record<string, unknown> = {};
    for (const parent of strings(job.extends)) {
      const p = doc[parent];
      if (isRecord(p) && depth < 5) merged = { ...merged, ...resolveExtends(p, depth + 1) };
    }
    return { ...merged, ...job };
  };
  for (const [name, raw] of Object.entries(doc)) {
    if (GITLAB_RESERVED.has(name) || name.startsWith('.') || !isRecord(raw)) continue;
    const job = resolveExtends(raw);
    const script = [...strings(job.before_script), ...strings(asArray(job.script).flat())];
    if (script.length === 0) continue;
    const refs = gitlabRefs(job, def);
    const unfiltered = job.only == null && job.rules == null;
    out.push({
      file: normPath(file.path), line: scan.lineOf(file, `${name}:`), workflow: '.gitlab-ci.yml', workflowName: null, job: name, step: null,
      run: [script.join('\n')], uses: null, with: {}, env: { ...globalEnv, ...stringMap(job.variables) }, cwd: null,
      environment: environmentName(job.environment),
      branches: refs.branches.length === 0 && refs.tags.length === 0 && unfiltered && def ? [def] : refs.branches,
      tags: refs.tags, manual: refs.manual, pullRequestOnly: refs.pr && refs.branches.length === 0 && refs.tags.length === 0, onRelease: false,
    });
  }
  return out;
}

// ── CircleCI ────────────────────────────────────────────────────────────────

function circleSteps(steps: unknown): string[] {
  const out: string[] = [];
  for (const step of asArray(steps)) {
    if (!isRecord(step)) continue;
    const run = step.run;
    const text = asString(run) ?? (isRecord(run) ? asString(run.command) : null);
    if (text) out.push(text);
  }
  return out;
}

function fromCircle(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  if (!isRecord(doc) || !isRecord(doc.jobs)) return [];
  const def = scan.digest.git?.default_branch ?? null;
  const out: CiUnit[] = [];
  const toGlob = (p: string) => {
    if (!/^\/.*\/$/.test(p)) return p;
    const head = /^\^?([A-Za-z0-9_-]+)/.exec(p.slice(1, -1))?.[1] ?? '';
    return head ? `${head}*` : '';
  };
  const workflows = isRecord(doc.workflows) ? Object.values(doc.workflows).filter(isRecord) : [];
  for (const wf of workflows) {
    for (const item of asArray(wf.jobs)) {
      const alias = asString(item) ?? (isRecord(item) ? Object.keys(item)[0] : null);
      if (!alias) continue;
      const options = isRecord(item) && isRecord(item[alias]) ? (item[alias] as Record<string, unknown>) : {};
      const job = doc.jobs[alias];
      if (!isRecord(job)) continue;
      const filters = isRecord(options.filters) ? options.filters : {};
      const branchFilter = isRecord(filters.branches) ? filters.branches : {};
      const tagFilter = isRecord(filters.tags) ? filters.tags : {};
      const branches = strings(branchFilter.only).map(toGlob).filter(Boolean);
      const tags = strings(tagFilter.only).map(toGlob).filter(Boolean);
      const ignoresAll = strings(branchFilter.ignore).some((b) => b === '/.*/');
      const run = circleSteps(job.steps);
      if (run.length === 0) continue;
      const name = asString(options.name) ?? alias;
      out.push({
        file: normPath(file.path), line: scan.lineOf(file, `${alias}:`), workflow: 'config.yml', workflowName: null, job: name, step: null,
        run: [run.join('\n')], uses: null, with: Object.fromEntries(Object.entries(stringMap(options)).filter(([k]) => k !== 'name')),
        env: stringMap(job.environment), cwd: asString(job.working_directory),
        environment: asString(options.context) && tierOfLabel(asString(options.context) ?? '', true) ? asString(options.context) : null,
        branches: branches.length > 0 ? branches : ignoresAll || tags.length > 0 ? [] : def ? [def] : [],
        tags, manual: false, pullRequestOnly: false, onRelease: false,
      });
    }
  }
  return out;
}

// ── Bitbucket Pipelines ─────────────────────────────────────────────────────

function fromBitbucket(scan: Scan, file: DigestFile): CiUnit[] {
  const doc = readYaml(file.content);
  const pipelines = isRecord(doc) ? doc.pipelines : null;
  if (!isRecord(pipelines)) return [];
  const out: CiUnit[] = [];
  const add = (steps: unknown, branches: string[], tags: string[], manual: boolean, pr: boolean) => {
    for (const item of asArray(steps)) {
      if (!isRecord(item)) continue;
      const nested = item.parallel ?? (isRecord(item.stage) ? item.stage.steps : null);
      if (nested != null) {
        add(isRecord(nested) ? nested.steps : nested, branches, tags, manual, pr);
        continue;
      }
      const step = item.step;
      if (!isRecord(step)) continue;
      const run = strings(step.script);
      if (run.length === 0) continue;
      const name = asString(step.name) ?? 'step';
      out.push({
        file: normPath(file.path), line: scan.lineOf(file, run[0] ?? ''), workflow: 'bitbucket-pipelines.yml', workflowName: null, job: name, step: null,
        run: [run.join('\n')], uses: null, with: {}, env: {}, cwd: null, environment: asString(step.deployment),
        branches, tags, manual: manual || asString(step.trigger) === 'manual', pullRequestOnly: pr, onRelease: false,
      });
    }
  };
  const def = scan.digest.git?.default_branch;
  add(pipelines.default, def ? [def] : [], [], false, false);
  if (isRecord(pipelines.branches)) for (const [b, s] of Object.entries(pipelines.branches)) add(s, [b], [], false, false);
  if (isRecord(pipelines.tags)) for (const [t, s] of Object.entries(pipelines.tags)) add(s, [], [t], false, false);
  if (isRecord(pipelines['pull-requests'])) for (const s of Object.values(pipelines['pull-requests'])) add(s, [], [], false, true);
  if (isRecord(pipelines.custom)) for (const s of Object.values(pipelines.custom)) add(s, [], [], true, false);
  return out;
}

export function readCi(scan: Scan): CiUnit[] {
  const out: CiUnit[] = [];
  for (const file of scan.files) {
    const path = normPath(file.path);
    try {
      if (/(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) out.push(...fromGithub(scan, file));
      else if (/(?:^|\/)\.gitlab-ci\.ya?ml$/.test(path)) out.push(...fromGitlab(scan, file));
      else if (/(?:^|\/)\.circleci\/config\.ya?ml$/.test(path)) out.push(...fromCircle(scan, file));
      else if (/(?:^|\/)bitbucket-pipelines\.ya?ml$/.test(path)) out.push(...fromBitbucket(scan, file));
    } catch {
      // A pipeline we cannot read contributes nothing.
    }
  }
  return out.slice(0, 400);
}

// ── what a unit is labelled ─────────────────────────────────────────────────

function vote(words: Array<string | null | undefined>, envContext: boolean, label: (w: string) => Tier | null): Tier | null {
  let prod = false;
  let other: Tier | null = null;
  for (const raw of words) {
    if (!raw) continue;
    const w = raw.toLowerCase();
    const t = label(w) ?? tierOfLabel(w, envContext) ?? labelInName(w.replace(/[\s()[\]:,]+/g, '-'))?.tier ?? null;
    if (t === 'prod') prod = true;
    else if (t) other = t;
  }
  if (prod && other) return null;
  return prod ? 'prod' : other;
}

/**
 * The tier a unit's author gave it: the declared environment first, then the
 * job and step names, then the names of the secrets it is handed, then the
 * labelled words in its commands. Null when nobody said.
 */
export function labelOfUnit(unit: CiUnit, label: (word: string) => Tier | null): Tier | null {
  const declared = vote([unit.environment], true, label);
  if (declared) return declared;
  if (unit.pullRequestOnly) return 'staging';
  const step = vote([unit.step], false, label);
  if (step) return step;
  const job = vote([unit.job], false, label);
  if (job) return job;
  const secrets = [...Object.keys(unit.env), ...Object.values(unit.env).flatMap((v) => [...v.matchAll(/\$([A-Z][A-Z0-9_]*)/g)].map((m) => m[1] ?? ''))];
  let prod = false;
  let other: Tier | null = null;
  for (const key of secrets) {
    const t = tierOfVarName(key) ?? key.toLowerCase().split('_').map(label).find(Boolean) ?? null;
    if (t === 'prod') prod = true;
    else if (t) other = t;
  }
  if (prod !== (other != null)) return prod ? 'prod' : other;
  const words = [...unit.run, ...Object.values(unit.with), unit.cwd ?? '']
    .flatMap((t) => t.split(/[\s"'`=:/,;()]+/))
    .filter((w) => w && w.length <= 80 && !w.startsWith('$'));
  return vote(words.filter((w) => !/^(?:test|tests|testing|ci|local|localhost|docker|compose|kind|next|edge|dev)$/i.test(w)), false, label);
}
