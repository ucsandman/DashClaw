// Keeps dependabot.yml, the merge policy and the workflows in step with the repository.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { matches, productionClosure } from '../../scripts/dependency-maintenance/policy.mjs';

const read = (f) => readFileSync(f, 'utf8');
const policy = JSON.parse(read('.github/dependency-policy.json'));
const dependabot = load(read('.github/dependabot.yml'));
const workflow = load(read('.github/workflows/dependency-maintenance.yml'));
const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8', maxBuffer: 1e8 }).trim().split('\n');

const dirOf = (f) => (f.includes('/') ? `/${f.slice(0, f.lastIndexOf('/'))}` : '/');
const base = (f) => f.slice(f.lastIndexOf('/') + 1);
const covered = (ecosystem) => dependabot.updates
  .filter((u) => u['package-ecosystem'] === ecosystem)
  .flatMap((u) => u.directories ?? [u.directory]);
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const declares = (f) => DEPENDENCY_FIELDS.some((k) => Object.keys(JSON.parse(read(f))[k] ?? {}).length > 0);

describe('dependabot.yml', () => {
  const manifests = {
    npm: tracked.filter((f) => base(f) === 'package.json' && declares(f)),
    pip: tracked.filter((f) => /^(requirements.*\.txt|pyproject\.toml)$/.test(base(f))),
    docker: tracked.filter((f) => /^Dockerfile/.test(base(f))),
    'docker-compose': tracked.filter((f) => /^(docker-)?compose.*\.ya?ml$/.test(base(f))),
  };
  it.each(Object.entries(manifests))('covers every %s manifest', (ecosystem, files) => {
    expect(files.length).toBeGreaterThan(0);
    expect(covered(ecosystem)).toEqual(expect.arrayContaining([...new Set(files.map(dirOf))]));
  });
  it('lists only directories that exist, each once per ecosystem', () => {
    for (const ecosystem of new Set(dependabot.updates.map((u) => u['package-ecosystem']))) {
      const dirs = covered(ecosystem);
      expect(new Set(dirs).size).toBe(dirs.length);
      for (const d of dirs) expect(existsSync(`.${d}`), d).toBe(true);
    }
  });
  it('never hides a security update', () => {
    for (const rule of dependabot.updates.flatMap((u) => u.ignore ?? [])) {
      expect(rule.versions).toBeUndefined();
      expect(rule['update-types']?.every((t) => t.startsWith('version-update:')), rule['dependency-name']).toBe(true);
    }
  });
  it('never groups a major update', () => {
    for (const u of dependabot.updates) {
      for (const [name, g] of Object.entries(u.groups ?? {})) {
        expect(g['update-types'], name).toBeDefined();
        expect(g['update-types'], name).not.toContain('major');
      }
    }
  });
  it('leaves runtime upgrades to a person', () => {
    const held = (ecosystem, dir, name) => dependabot.updates
      .find((u) => u['package-ecosystem'] === ecosystem && (u.directories ?? [u.directory]).includes(dir))
      .ignore.find((r) => r['dependency-name'] === name)?.['update-types'];
    expect(held('docker', '/guardrank', 'node')).toEqual(['version-update:semver-major']);
    expect(held('docker', '/guardrank', 'python')).toEqual(['version-update:semver-major', 'version-update:semver-minor']);
    expect(held('docker-compose', '/', 'postgres')).toEqual(['version-update:semver-major']);
    expect(held('npm', '/cli', 'tar')).toEqual(['version-update:semver-major']);
  });
  it('waits as long as the merge policy does, and uses no YAML aliases', () => {
    for (const u of dependabot.updates.filter((x) => x.cooldown)) {
      expect(u.cooldown['default-days']).toBeGreaterThanOrEqual(policy.minReleaseAgeDays);
    }
    expect(read('.github/dependabot.yml')).not.toMatch(/:\s*[&*][a-z]/);
  });
});

describe('dependency-policy.json', () => {
  const root = policy.targets.find((t) => t.directory === '/');
  const groups = dependabot.updates.find((u) => u.directory === '/' && u['package-ecosystem'] === 'npm').groups;

  it('allows automatic merging in the root only, for the same packages Dependabot groups first', () => {
    expect(policy.targets.filter((t) => t.automerge)).toEqual([root]);
    expect(Object.keys(groups).slice(0, 2)).toEqual(['automerge-dev-patch', 'automerge-dev-patch-security']);
    for (const name of ['automerge-dev-patch', 'automerge-dev-patch-security']) {
      expect(groups[name].patterns).toEqual(root.allow);
      expect(groups[name]['update-types']).toEqual(['patch']);
    }
  });
  it('allows only packages that production and the build never reach', () => {
    const lock = JSON.parse(read('package-lock.json'));
    const closure = [...productionClosure(lock, root.buildRoots)];
    expect(closure.length).toBeGreaterThan(100);
    for (const name of root.allow) {
      expect(name).not.toContain('*');
      expect(matches(name, policy.sensitive), name).toBe(false);
      expect(Object.keys(lock.packages).some((k) => k.endsWith(`node_modules/${name}`)), `${name} is installed`).toBe(true);
      expect(closure.filter((k) => k.endsWith(`node_modules/${name}`)), name).toEqual([]);
    }
  });
  it('covers every lockfile that has dependencies', () => {
    const extras = tracked.filter((f) => base(f) === 'package-lock.json' && !f.startsWith('examples/')
      && Object.keys(JSON.parse(read(f)).packages).length > 1).map(dirOf);
    expect(policy.targets.map((t) => t.directory).sort()).toEqual(extras.sort());
  });
  it('requires jobs that exist in workflows that run on pull requests', () => {
    for (const { workflow: file, jobs } of policy.requiredChecks) {
      const w = load(read(file));
      expect(w.on).toHaveProperty('pull_request');
      const names = Object.entries(w.jobs).flatMap(([id, j]) => {
        const matrix = j.strategy?.matrix?.language;
        return matrix ? matrix.map((m) => `${j.name ?? id} (${m})`) : [j.name ?? id];
      });
      expect(names).toEqual(expect.arrayContaining(jobs));
    }
    expect(load(read(`.github/workflows/${policy.postMergeWorkflow}`)).on).toHaveProperty('workflow_dispatch');
  });
});

describe('the workflow', () => {
  const steps = Object.values(workflow.jobs).flatMap((j) => j.steps);
  it('gives write access to the merge job only', () => {
    expect(workflow.permissions).toEqual({});
    const writers = Object.entries(workflow.jobs).filter(([, j]) => Object.values(j.permissions ?? {}).includes('write')).map(([id]) => id);
    expect(writers).toEqual(['merge']);
    expect(workflow.jobs.merge.if).toContain("mode == 'enforce'");
  });
  it('pins actions, uses no secrets and never touches pull request code', () => {
    const text = read('.github/workflows/dependency-maintenance.yml');
    expect(text).not.toMatch(/secrets\.|pull_request_target|npm (ci|install|i)\b|npx /);
    expect(Object.keys(workflow.on).sort()).toEqual(['schedule', 'workflow_dispatch', 'workflow_run']);
    for (const s of steps) {
      if (s.uses) {
        expect(s.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
        expect(s.with).toEqual({ ref: '${{ github.event.repository.default_branch }}', 'persist-credentials': false });
      }
      expect(s.run ?? '').not.toContain('${{');
    }
  });
  it('listens only to Dependabot branches, so it cannot hide a red CI run on main', () => {
    expect(workflow.on.workflow_run.branches).toEqual(['dependabot/**']);
  });
});
