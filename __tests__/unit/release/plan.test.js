import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { breakingNotes, buildPlan, releaseProblem, publishRefs } from '../../../scripts/release/plan.mjs';
import { cleanup, commitAll, git, initRepo, manifest, tempDir, touch, writeManifest } from './helpers.mjs';

afterAll(cleanup, 60_000);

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

  it('says so when a change marked as breaking would ship without a new major', async () => {
    const root = repo();
    git(root, 'tag', 'v1.2.3');
    git(root, 'tag', 'lib-v0.4.0');
    touch(root, 'lib/index.js', 'feat(lib)!: drop the old call');
    const before = await buildPlan(root, { offline: true });
    expect(byName(before).lib).toMatchObject({ version: '0.5.0', breaking: ['feat(lib)!: drop the old call'] });
    expect(breakingNotes(before)).toEqual([expect.stringMatching(/^lib-v0\.5\.0 keeps its major version/)]);

    // It is out: the next release has nothing to say about it.
    git(root, 'tag', 'lib-v0.5.0');
    touch(root, 'lib/index.js', 'fix: lib');
    expect(breakingNotes(await buildPlan(root, { offline: true }))).toEqual([]);

    // A raised start in the same commit is the decision, so there is nothing to ask.
    writeManifest(root, manifest({ lib: '1.0.0' }));
    touch(root, 'lib/index.js', 'feat(lib)!: drop another call');
    expect(breakingNotes(await buildPlan(root, { offline: true }))).toEqual([]);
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
    expect(releaseProblem(plan)).toContain(`${tag} was tagged by hand`);
  });

  it('watches the tag names that only hand made releases use', async () => {
    const root = initRepo();
    const m = manifest();
    m.units.app.handTagPrefixes = ['app-by-hand-v'];
    writeManifest(root, m);
    commitAll(root, 'chore: init');
    git(root, 'tag', 'app-by-hand-v1.2.2');
    expect(releaseProblem(await buildPlan(root, { offline: true }))).toBe(null);
    git(root, 'tag', 'app-by-hand-v1.2.3');
    expect(releaseProblem(await buildPlan(root, { offline: true }))).toContain('app-by-hand-v1.2.3 was tagged by hand');
  });

  it('reports a version that a registry has and no release tag', () => {
    const unit = (extra) => ({ name: 'lib', version: '2.0.0', tag: 'lib-v2.0.0', handTag: null, needsRelease: true, targets: [{ to: 'npm', name: 'lib', state: 'published' }], ...extra });
    expect(releaseProblem({ units: [unit()] })).toContain('lib 2.0.0 is already on npm');
    expect(releaseProblem({ units: [unit({ needsRelease: false })] })).toBe(null);
    expect(releaseProblem({ units: [unit({ targets: [{ to: 'npm', name: 'lib', state: 'missing' }] })] })).toBe(null);
  });

  it('accepts a tag on a release commit, and an older tag made by hand', async () => {
    const root = repo();
    git(root, 'tag', 'v1.2.0');
    expect(releaseProblem(await buildPlan(root, { offline: true }))).toBe(null);

    const source = git(root, 'rev-parse', 'HEAD');
    mkdirSync(join(root, 'release'), { recursive: true });
    writeFileSync(join(root, 'release/stamp.json'), '{}\n');
    git(root, 'add', '-f', 'release/stamp.json');
    git(root, 'commit', '-q', '-m', 'release: v1.2.3');
    git(root, 'tag', 'v1.2.3');
    git(root, 'reset', '-q', '--hard', source);
    const plan = await buildPlan(root, { offline: true });
    expect(byName(plan).app).toMatchObject({ tagged: true, handTag: null });
    expect(releaseProblem(plan)).toBe(null);
  });
});

describe('a computed version that is not newer than the last release', () => {
  /** Release the current commit the way cut.mjs does: a stamped commit beside main, with a tag. */
  function release(root, tag) {
    const source = git(root, 'rev-parse', 'HEAD');
    mkdirSync(join(root, 'release'), { recursive: true });
    writeFileSync(join(root, 'release/stamp.json'), '{}\n');
    git(root, 'add', '-f', 'release/stamp.json');
    git(root, 'commit', '-q', '-m', `release: ${tag}`);
    git(root, 'tag', tag);
    git(root, 'reset', '-q', '--hard', source);
    return source;
  }
  function released() {
    const root = repo();
    touch(root, 'lib/a.js', 'feat: a');
    const old = git(root, 'rev-parse', 'HEAD');
    touch(root, 'lib/b.js', 'feat: b');
    release(root, 'lib-v0.6.0');
    return { root, old };
  }
  const problem = async (root) => releaseProblem(await buildPlan(root, { offline: true }));

  it('reports a start that was set below a released version', async () => {
    const { root } = released();
    writeManifest(root, manifest({ lib: '0.5.0' }));
    commitAll(root, 'chore: start');
    expect(await problem(root)).toContain('lib is computed as 0.5.0, but lib-v0.6.0 is already released');
  });

  it('reports a path list that stopped counting an earlier commit', async () => {
    const { root } = released();
    const m = manifest();
    m.units.lib.exclude.push('lib/b.js');
    writeManifest(root, m);
    commitAll(root, 'chore: paths');
    expect(await problem(root)).toContain('lib is computed as 0.5.0');
  });

  it('reports a start that equals a released version while the files changed', async () => {
    const { root } = released();
    writeManifest(root, manifest({ lib: '0.6.0' }));
    touch(root, 'lib/c.js', 'fix: c');
    expect(await problem(root)).toContain('lib 0.6.0 is already released, but its files have changed');
  });

  it('says nothing about an old commit that is run again, or about ordinary work', async () => {
    const { root, old } = released();
    expect(await problem(root)).toBe(null);
    touch(root, 'docs/a.md', 'docs: a');
    expect(await problem(root)).toBe(null);
    touch(root, 'lib/c.js', 'fix: c');
    expect(await problem(root)).toBe(null);
    git(root, 'checkout', '-q', old);
    const plan = await buildPlan(root, { offline: true });
    expect(byName(plan).lib).toMatchObject({ version: '0.5.0', superseded: true, wrongVersion: null });
    expect(releaseProblem(plan)).toBe(null);
  });
});

describe('registries that do not answer', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  const planWith = async (...statuses) => {
    let n = 0;
    const fetch = vi.fn(async () => {
      const status = statuses[Math.min(n, statuses.length - 1)];
      n += 1;
      if (status === 0) throw new Error('unreachable');
      return { status };
    });
    vi.stubGlobal('fetch', fetch);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const pending = buildPlan(repo(), { offline: true, registries: true });
    await vi.runAllTimersAsync();
    return { plan: await pending, calls: fetch.mock.calls.length };
  };

  it('asks three times, then says that it could not read the registry', async () => {
    const { plan, calls } = await planWith(0);
    expect(calls).toBe(3);
    expect(plan.unread).toEqual(['example-lib on npm']);
    expect(plan.trailing).toEqual([]);
  });

  it('takes the first clear answer', async () => {
    expect((await planWith(503, 200)).plan.unread).toEqual([]);
    expect((await planWith(429, 404)).plan.trailing).toEqual(['example-lib 0.4.0']);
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
