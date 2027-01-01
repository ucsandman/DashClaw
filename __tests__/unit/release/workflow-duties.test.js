import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { load as parse } from 'js-yaml';

/**
 * The property that keeps a bad dependency away from users: a job that can
 * write to the repository, or that can get a publish token, never installs or
 * builds this repository's packages.
 */
const load = (name) => parse(readFileSync(`.github/workflows/${name}`, 'utf8'));
const WORKFLOWS = ['release-on-merge.yml', 'release.yml', 'release-mcp-server.yml', 'prebuilt-server.yml'];

const jobs = WORKFLOWS.flatMap((file) => {
  const wf = load(file);
  return Object.entries(wf.jobs).map(([name, job]) => ({
    id: `${file} ${name}`,
    job,
    permissions: job.permissions ?? wf.permissions,
    script: (job.steps || []).map((s) => s.run || '').join('\n'),
    uses: (job.steps || []).map((s) => s.uses).filter(Boolean),
  }));
});
const powerful = jobs.filter((j) => Object.values(j.permissions).includes('write'));

describe('release workflows keep power and package code apart', () => {
  it('finds the jobs that hold power', () => {
    expect(powerful.map((j) => j.id).sort()).toEqual([
      'prebuilt-server.yml attach',
      'release-mcp-server.yml publish',
      'release-on-merge.yml push',
      'release.yml publish-npm',
      'release.yml publish-pypi',
    ]);
  });

  it.each(powerful.map((j) => [j.id, j]))('%s installs and builds no package of this repository', (_id, j) => {
    expect(j.script).not.toMatch(/npm (ci|run|test)\b|npm install(?! -g --ignore-scripts npm@\d+\.\d+\.\d+)|npx |pip install|python -m build|derive\.mjs|cut\.mjs|verify\.mjs/);
    expect(j.uses.join('\n')).not.toContain('verify-release');
  });

  it('gives every other job a token that can only read', () => {
    for (const j of jobs.filter((x) => !powerful.includes(x))) {
      expect(Object.values(j.permissions).every((v) => v === 'read'), j.id).toBe(true);
    }
    expect(load('ci.yml').permissions).toEqual({ contents: 'read' });
  });

  it('publishes only from a job behind an environment and the verify job', () => {
    for (const j of powerful.filter((x) => x.permissions['id-token'] === 'write')) {
      expect(['npm', 'pypi'], j.id).toContain(j.job.environment);
      expect(['verify', 'build-pypi'], j.id).toContain(j.job.needs);
    }
    expect(load('release.yml').jobs['build-pypi'].needs).toBe('verify');
  });

  it('reads the check from main, never from the commit under test', () => {
    for (const file of ['release.yml', 'release-mcp-server.yml', 'prebuilt-server.yml']) {
      const steps = load(file).jobs.verify.steps;
      expect(steps.some((s) => s.with?.ref === 'main' && s.with?.path === '.trusted'), file).toBe(true);
      expect(steps.map((s) => s.uses).filter((u) => u?.includes('verify-release'))).toEqual(['./.trusted/.github/actions/verify-release']);
    }
    const action = readFileSync('.github/actions/verify-release/action.yml', 'utf8');
    // The shape check comes before the first package install.
    expect(action.indexOf('.trusted/scripts/release/shape.mjs')).toBeGreaterThan(0);
    expect(action.indexOf('.trusted/scripts/release/shape.mjs')).toBeLessThan(action.indexOf('npm ci'));
  });

  it('pins every action in the release path to a commit', () => {
    const action = parse(readFileSync('.github/actions/verify-release/action.yml', 'utf8'));
    const all = [...jobs.flatMap((j) => j.uses), ...action.runs.steps.map((s) => s.uses).filter(Boolean)];
    expect(all.filter((u) => !u.startsWith('./') && !/@[0-9a-f]{40}$/.test(u))).toEqual([]);
  });

  it('attaches a server bundle that was built from a checked tag and started on every platform', () => {
    const { jobs: server } = load('prebuilt-server.yml');
    expect(server.verify.steps.at(-1).with.units).toBe('platform');
    expect(server.build.needs).toBe('verify');
    expect(server.attach.needs).toEqual(['build', 'smoke']);
    expect(server.attach.steps.map((s) => s.uses ?? '').join()).not.toContain('checkout');
    const push = load('release-on-merge.yml').jobs.push.steps.map((s) => s.name);
    expect(push.indexOf('Start the build of the ready to run server')).toBeGreaterThan(push.indexOf('GitHub Release'));
  });

  it('publishes every unit that a registry serves, from its own tag', () => {
    const { units } = JSON.parse(readFileSync('release.json', 'utf8'));
    const to = (unit, ...names) => (unit.publish || []).some((t) => names.includes(t.to));
    const inRelease = Object.entries(units).filter(([, u]) => to(u, 'npm', 'pypi') && !to(u, 'mcp-registry'));
    const wf = load('release.yml');
    expect(wf.on.push.tags).toEqual(inRelease.map(([, u]) => `${u.tagPrefix}[0-9]*`));
    expect(wf.jobs.verify.steps.at(-1).with.units).toBe(inRelease.map(([name]) => name).join(','));
    expect(wf.jobs['publish-pypi'].needs).toBe('build-pypi');
    expect(wf.jobs['build-pypi'].if).toContain(units.sdk.tagPrefix);
  });

  // GitHub reports no error for a name that matches nothing: nothing starts.
  it('names only workflows that exist and can be started', () => {
    const files = readdirSync('.github/workflows');
    const all = files.map(load);
    const awaited = all.flatMap((wf) => wf.on.workflow_run?.workflows ?? []);
    expect(awaited).toContain('CI');
    expect(awaited.filter((name) => !all.some((wf) => wf.name === name))).toEqual([]);
    expect(load('ci.yml').on.push.branches).toEqual(expect.arrayContaining(load('release-on-merge.yml').on.workflow_run.branches));
    const text = files.map((file) => readFileSync(`.github/workflows/${file}`, 'utf8')).join('\n');
    const named = (re) => [...text.matchAll(re)].map((m) => m[1]);
    const started = named(/gh workflow run (\S+)/g);
    const asked = named(/actions\/workflows\/([^/\s]+)\/runs/g);
    expect(started).toContain('release.yml');
    expect(asked).toContain('ci.yml');
    expect(started.filter((file) => !files.includes(file) || !('workflow_dispatch' in load(file).on))).toEqual([]);
    expect(asked.filter((file) => !files.includes(file))).toEqual([]);
  });

  it('gives a job more time than the wait inside it', () => {
    const waits = jobs.flatMap((j) => [
      ...[...j.script.matchAll(/--wait (\d+)/g)].map((m) => [j, m[1]]),
      ...[...j.script.matchAll(/seq 1 (\d+)\)[^]*?sleep (\d+)/g)].map((m) => [j, m[1] * m[2]]),
    ]);
    expect(waits.length).toBeGreaterThan(2);
    expect(waits.filter(([j, seconds]) => j.job['timeout-minutes'] * 60 <= seconds).map(([j]) => j.id)).toEqual([]);
  });

  it('puts no workflow expression inside a script', () => {
    for (const j of jobs) expect(j.script, j.id).not.toContain('${{');
  });

  it('keeps the scripts of the writing job free of packages', () => {
    for (const file of ['push.mjs', 'shape.mjs', 'plan.mjs', 'notes.mjs', 'npm-publish.mjs', 'lib/context.mjs', 'lib/release-tree.mjs']) {
      const text = readFileSync(`scripts/release/${file}`, 'utf8');
      const imports = [...text.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
      expect(imports.length, file).toBeGreaterThan(0);
      expect(imports.filter((i) => !i.startsWith('node:') && !i.startsWith('.')), file).toEqual([]);
      expect(imports, file).not.toContain('./derive.mjs');
    }
  });
});
