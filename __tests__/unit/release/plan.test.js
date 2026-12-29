import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildPlan, handReleaseProblem, publishRefs } from '../../../scripts/release/plan.mjs';
import { cleanup, commitAll, git, initRepo, manifest, tempDir, touch, writeManifest } from './helpers.mjs';

afterAll(cleanup);

function repo() {
  const root = initRepo();
  writeManifest(root, manifest());
  commitAll(root, 'chore: init');
  return root;
}

const byName = (plan) => Object.fromEntries(plan.units.map((u) => [u.name, u]));

describe('buildPlan --offline', () => {
  it('wants a release for every untagged unit and asks no registry', async () => {
    const plan = await buildPlan(repo(), { offline: true });
    expect(plan).toMatchObject({ source: 'git', tagsCheckedOn: 'local', release: true, trailing: [] });
    expect(byName(plan).app).toMatchObject({ version: '1.2.3', tag: 'v1.2.3', tagged: false, needsRelease: true });
    expect(byName(plan).lib).toMatchObject({ tag: 'lib-v0.4.0', needsRelease: true });
    expect(plan.units.flatMap((u) => u.targets.map((t) => t.state))).toEqual(['unknown', 'unknown']);
  });

  it('wants nothing once the tags exist locally, then only the unit that changed', async () => {
    const root = repo();
    git(root, 'tag', 'v1.2.3');
    git(root, 'tag', 'lib-v0.4.0');
    const done = await buildPlan(root, { offline: true });
    expect(done.release).toBe(false);
    expect(done.units.map((u) => u.tagged)).toEqual([true, true]);

    touch(root, 'lib/index.js', 'fix: lib');
    const next = await buildPlan(root, { offline: true });
    expect(byName(next).app.needsRelease).toBe(false);
    expect(byName(next).lib).toMatchObject({ tag: 'lib-v0.4.1', needsRelease: true, commitsSinceBase: 1 });
  });

  it('never proposes a release when versions could not come from git', async () => {
    const root = tempDir();
    writeManifest(root, manifest());
    const plan = await buildPlan(root, { offline: true });
    expect(plan).toMatchObject({ source: 'fallback', release: false });
  });

  it('marks a unit as superseded when a newer version of it is already tagged', async () => {
    const root = initRepo();
    writeManifest(root, manifest());
    commitAll(root, 'chore: start');
    const before = await buildPlan(root, { offline: true });
    const app = before.units.find((u) => u.name === 'app');
    const [major, minor] = app.version.split('.').map(Number);
    git(root, 'tag', `${app.tag.slice(0, app.tag.length - app.version.length)}${major}.${minor + 1}.0`);
    const after = await buildPlan(root, { offline: true });
    expect(after.units.find((u) => u.name === 'app')).toMatchObject({ superseded: true, needsRelease: false });
  });

  it('marks an already tagged version as outdated once a newer one is tagged', async () => {
    const root = repo();
    git(root, 'tag', 'v1.2.3');
    expect(byName(await buildPlan(root, { offline: true })).app).toMatchObject({ tagged: true, outdated: false });
    git(root, 'tag', 'v1.3.0');
    expect(byName(await buildPlan(root, { offline: true })).app).toMatchObject({ tagged: true, outdated: true, superseded: false });
  });

  it.each([
    ['the computed version', 'v1.2.3'],
    ['a newer version', 'v1.9.0'],
  ])('reports a tag for %s that somebody made by hand', async (_what, tag) => {
    const root = repo();
    git(root, 'tag', tag);
    const plan = await buildPlan(root, { offline: true });
    expect(byName(plan).app).toMatchObject({ needsRelease: false, handTag: tag });
    expect(byName(plan).lib).toMatchObject({ needsRelease: true, handTag: null });
    expect(handReleaseProblem(plan)).toContain(`${tag} was tagged by hand`);
  });

  it('watches the tag names that only hand made releases use', async () => {
    const root = initRepo();
    const m = manifest();
    m.units.app.handTagPrefixes = ['app-by-hand-v'];
    writeManifest(root, m);
    commitAll(root, 'chore: init');
    git(root, 'tag', 'app-by-hand-v1.2.2');
    expect(handReleaseProblem(await buildPlan(root, { offline: true }))).toBe(null);
    git(root, 'tag', 'app-by-hand-v1.2.3');
    expect(handReleaseProblem(await buildPlan(root, { offline: true }))).toContain('app-by-hand-v1.2.3 was tagged by hand');
  });

  it('reports a version that a registry has and no release tag', () => {
    const unit = (extra) => ({ name: 'lib', version: '2.0.0', tag: 'lib-v2.0.0', handTag: null, needsRelease: true, targets: [{ to: 'npm', name: 'lib', state: 'published' }], ...extra });
    expect(handReleaseProblem({ units: [unit()] })).toContain('lib 2.0.0 is already on npm');
    expect(handReleaseProblem({ units: [unit({ needsRelease: false })] })).toBe(null);
    expect(handReleaseProblem({ units: [unit({ targets: [{ to: 'npm', name: 'lib', state: 'missing' }] })] })).toBe(null);
  });

  it('accepts a tag on a release commit, and an older tag made by hand', async () => {
    const root = repo();
    git(root, 'tag', 'v1.2.0');
    expect(handReleaseProblem(await buildPlan(root, { offline: true }))).toBe(null);

    const source = git(root, 'rev-parse', 'HEAD');
    mkdirSync(join(root, 'release'), { recursive: true });
    writeFileSync(join(root, 'release/stamp.json'), '{}\n');
    git(root, 'add', '-f', 'release/stamp.json');
    git(root, 'commit', '-q', '-m', 'release: v1.2.3');
    git(root, 'tag', 'v1.2.3');
    git(root, 'reset', '-q', '--hard', source);
    const plan = await buildPlan(root, { offline: true });
    expect(byName(plan).app).toMatchObject({ tagged: true, handTag: null });
    expect(handReleaseProblem(plan)).toBe(null);
  });
});

describe('publishRefs', () => {
  const unit = (name, tag, tagged, states, to = ['npm']) => ({ name, tag, tagged, targets: states.map((state, i) => ({ to: to[i] ?? to[0], state })) });

  it('publishes each package from its own tag, only when a registry lacks it', () => {
    const refs = publishRefs({
      units: [
        unit('platform', 'v5.41.2', true, ['n/a'], ['github-release']),
        unit('sdk', 'sdk-v5.41.0', true, ['published', 'published'], ['npm', 'pypi']),
        unit('cli', 'cli-v1.0.0', true, ['missing']),
        unit('mcp', 'mcp-v3.2.1', true, ['published', 'missing'], ['npm', 'mcp-registry']),
        unit('plugin', 'plugin-v3.5.0', true, ['n/a'], ['stable-branch']),
        // A unit that this file has never heard of still finds its workflow.
        unit('new', 'new-v1.0.0', true, ['missing']),
      ],
    });
    // The platform tag is never used to publish a package: after a change of
    // one unit's start alone it still points at an older release commit.
    expect(refs).toEqual({ release: ['cli-v1.0.0', 'new-v1.0.0'], 'release-mcp-server': ['mcp-v3.2.1'] });
  });

  it('never publishes a version that a newer one has overtaken', () => {
    const old = { ...unit('sdk', 'sdk-v5.41.0', true, ['missing']), outdated: true };
    expect(publishRefs({ units: [old] })).toEqual({ release: [], 'release-mcp-server': [] });
  });

  it('asks for nothing when a unit is not tagged yet or everything is published', () => {
    const refs = publishRefs({
      units: [unit('sdk', 'sdk-v5.41.1', false, ['missing']), unit('cli', 'cli-v0.14.0', true, ['published'])],
    });
    expect(refs).toEqual({ release: [], 'release-mcp-server': [] });
  });
});
