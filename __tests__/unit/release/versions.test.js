import { afterAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createContext } from '../../../scripts/release/lib/context.mjs';
import { cleanup, commitAll, git, initRepo, manifest, tempDir, touch, write, writeManifest } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { resolveVersions, computeUnit, findBase, foldVersion, effectiveSubject, isFeature, pathspecs, toPep440, readStamp } =
  require('../../../scripts/release/lib/versions.cjs');

afterAll(cleanup, 60_000);

const resolve = (root) => resolveVersions(root, { deepen: false });

/** A repo with one commit that predates release.json and one that introduces it. */
function seeded() {
  const root = initRepo();
  touch(root, 'src/a.js', 'feat: before the release manifest');
  writeManifest(root, manifest());
  const intro = commitAll(root, 'feat: introduce release.json');
  return { root, intro };
}

const stampDoc = (versions) => `${JSON.stringify({ schema: 1, commit: 'abc', versions }, null, 2)}\n`;

describe('version resolution from git history', () => {
  it('equals start while release.json has never been committed', () => {
    const root = initRepo();
    touch(root, 'src/a.js', 'feat: one');
    writeManifest(root, manifest());
    const r = resolve(root);
    expect(r.source).toBe('git');
    expect(r.versions).toEqual({ app: '1.2.3', lib: '0.4.0' });
  });

  it('equals start at the commit that introduces release.json', () => {
    const { root, intro } = seeded();
    const r = resolve(root);
    expect(r.versions).toEqual({ app: '1.2.3', lib: '0.4.0' });
    expect(r.commit).toBe(intro);
    expect(r.detail.app).toMatchObject({ base: intro, commits: 0 });
  });

  it('works when the introducing commit is the root commit', () => {
    const root = initRepo();
    writeManifest(root, manifest());
    const first = commitAll(root, 'chore: init');
    touch(root, 'src/a.js', 'fix: a');
    expect(findBase(root, 'app')).toBe(first);
    expect(resolve(root).versions.app).toBe('1.2.4');
  });

  it('raises the patch for every non-feature commit that touches the unit', () => {
    const { root } = seeded();
    touch(root, 'src/a.js', 'fix: one');
    touch(root, 'src/a.js', 'chore(deps): two');
    touch(root, 'src/a.js', 'three, with no convention at all');
    expect(resolve(root).versions.app).toBe('1.2.6');
  });

  it.each(['feat: thing', 'feat(scope): thing'])('"%s" raises the minor and zeroes the patch', (subject) => {
    const { root } = seeded();
    touch(root, 'src/a.js', 'fix: one');
    touch(root, 'src/a.js', subject);
    expect(resolve(root).versions.app).toBe('1.3.0');
    touch(root, 'src/a.js', 'fix: after');
    expect(resolve(root).versions.app).toBe('1.3.1');
  });

  it('ignores commits outside the paths or inside the excludes', () => {
    const { root } = seeded();
    touch(root, 'docs/guide.txt', 'feat: docs only');
    touch(root, 'README.md', 'feat: readme only');
    touch(root, 'lib/test/x.js', 'feat: lib tests only');
    expect(resolve(root).versions).toEqual({ app: '1.2.3', lib: '0.4.0' });
  });

  it('counts two units independently', () => {
    const { root } = seeded();
    touch(root, 'lib/index.js', 'feat: lib feature');
    touch(root, 'lib/index.js', 'fix: lib fix');
    touch(root, 'src/a.js', 'fix: app fix');
    const r = resolve(root);
    expect(r.versions).toEqual({ app: '1.2.4', lib: '0.5.1' });
    expect(r.detail.lib.commits).toBe(2);
    expect(r.detail.app.commits).toBe(1);
  });

  it('counts only first-parent commits, by the subject that landed on the main line', () => {
    const { root } = seeded();
    git(root, 'checkout', '-q', '-b', 'side');
    touch(root, 'src/b.js', 'feat: inside the branch');
    touch(root, 'src/c.js', 'feat: inside the branch too');
    git(root, 'checkout', '-q', 'main');
    git(root, 'merge', '-q', '--no-ff', '-m', 'fix: merge side', 'side');
    expect(resolve(root).versions.app).toBe('1.2.4');
  });

  it('resets the base when a later commit changes start, per unit', () => {
    const { root } = seeded();
    touch(root, 'src/a.js', 'fix: one');
    touch(root, 'lib/index.js', 'fix: lib');
    writeManifest(root, manifest({ app: '2.0.0' }));
    const bump = commitAll(root, 'feat!: next major');
    expect(resolve(root).versions).toEqual({ app: '2.0.0', lib: '0.4.1' });
    expect(findBase(root, 'app')).toBe(bump);
    touch(root, 'src/a.js', 'fix: two');
    expect(resolve(root).versions.app).toBe('2.0.1');
  });

  it('does not reset the base when release.json changes but start does not', () => {
    const { root, intro } = seeded();
    touch(root, 'src/a.js', 'fix: one');
    const m = manifest();
    m.units.app.exclude.push('other/**');
    writeManifest(root, m);
    commitAll(root, 'chore: tune excludes');
    expect(findBase(root, 'app')).toBe(intro);
    expect(resolve(root).versions.app).toBe('1.2.4');
  });

  it('lets an uncommitted edit of start win immediately', () => {
    const { root } = seeded();
    touch(root, 'src/a.js', 'fix: one');
    writeManifest(root, manifest({ app: '3.0.0' }));
    expect(resolve(root).versions.app).toBe('3.0.0');
    expect(computeUnit(root, manifest({ app: '3.0.0' }), 'app')).toEqual({ version: '3.0.0', base: null, commits: 0 });
  });

  it('computes the version of an older commit when given head', () => {
    const { root } = seeded();
    const older = touch(root, 'src/a.js', 'fix: one');
    touch(root, 'src/a.js', 'feat: two');
    expect(resolveVersions(root, { head: older, deepen: false }).versions.app).toBe('1.2.4');
  });
});

describe('release/stamp.json', () => {
  const stamped = { app: '9.9.9', lib: '8.8.8' };

  it('wins over git when it is part of the commit', () => {
    const { root } = seeded();
    write(root, 'release/stamp.json', stampDoc(stamped));
    commitAll(root, 'release: stamped');
    const r = resolve(root);
    expect(r).toMatchObject({ source: 'stamp', commit: 'abc', versions: stamped });
    expect(resolveVersions(root, { ignoreStamp: true, deepen: false }).source).toBe('git');
  });

  it('is ignored when untracked in a git checkout', () => {
    const { root } = seeded();
    write(root, 'release/stamp.json', stampDoc(stamped));
    expect(readStamp(root)).toBeNull();
    expect(resolve(root).source).toBe('git');
    expect(resolve(root).versions.app).toBe('1.2.3');
  });

  it('is used in a plain directory without git', () => {
    const root = tempDir();
    writeManifest(root, manifest());
    write(root, 'release/stamp.json', stampDoc(stamped));
    expect(resolve(root)).toMatchObject({ source: 'stamp', versions: stamped });
  });

  it('is treated as absent when unreadable', () => {
    const root = tempDir();
    writeManifest(root, manifest());
    write(root, 'release/stamp.json', '{ not json');
    expect(resolve(root).source).toBe('fallback');
  });

  // BUG (scripts/release/lib/versions.cjs, readStamp): a release tarball unpacked
  // somewhere below an unrelated git repo (a dotfiles repo in $HOME, say) is "inside
  // a work tree", and `HEAD:release/stamp.json` is resolved against that OUTER repo's
  // top, so the real stamp is ignored and every version becomes the bare `start`.
  // Remove `.fails` once fixed.
  it('is still used when the tree sits inside an unrelated git repository', () => {
    const outer = initRepo();
    touch(outer, 'dotfile', 'chore: unrelated');
    const root = join(outer, 'unpacked', 'dashclaw');
    writeManifest(root, manifest());
    write(root, 'release/stamp.json', stampDoc(stamped));
    expect(resolve(root)).toMatchObject({ source: 'stamp', versions: stamped });
  });

  // BUG (scripts/release/lib/context.mjs, listTree): same situation. `git ls-files`
  // answers "" (not an error) for an untracked tree, so only derived files are
  // listed and `derive` dies in the bundles step with "no files under hooks".
  it('lists source files when the tree sits inside an unrelated git repository', () => {
    const outer = initRepo();
    touch(outer, 'dotfile', 'chore: unrelated');
    const root = join(outer, 'unpacked', 'dashclaw');
    writeManifest(root, manifest());
    write(root, 'hooks/a.py', 'print(1)\n');
    expect(createContext(root, { quiet: true }).listTree('hooks')).toEqual(['hooks/a.py']);
  });
});

describe('without usable history', () => {
  it('falls back to <start>-dev in a plain directory', () => {
    const root = tempDir();
    writeManifest(root, manifest());
    expect(resolve(root)).toMatchObject({
      source: 'fallback',
      commit: null,
      versions: { app: '1.2.3-dev', lib: '0.4.0-dev' },
    });
  });

  it('falls back without throwing in a shallow clone that cannot reach the base', () => {
    const { root } = seeded();
    touch(root, 'src/a.js', 'fix: one');
    touch(root, 'src/a.js', 'fix: two');
    const clone = join(tempDir(), 'shallow');
    git(root, 'clone', '-q', '--depth', '1', pathToFileURL(root).href, clone);
    expect(git(clone, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(findBase(clone, 'app')).toBeUndefined();
    const r = resolve(clone);
    expect(r.source).toBe('fallback');
    expect(r.versions).toEqual({ app: '1.2.3-dev', lib: '0.4.0-dev' });
  });
});

describe('pure helpers', () => {
  it.each([
    ['1.2.3', [], '1.2.3'],
    ['1.2.3', ['fix: a'], '1.2.4'],
    ['1.2.3', ['feat: a'], '1.3.0'],
    ['1.2.3', ['fix: a', 'feat: b', 'fix: c', 'fix: d'], '1.3.2'],
    ['1.2.3', ['feat!: breaking'], '1.3.0'],
  ])('foldVersion(%s, %j) is %s', (start, subjects, expected) => {
    expect(foldVersion(start, subjects)).toBe(expected);
  });

  it('foldVersion rejects a start that is not x.y.z', () => {
    expect(() => foldVersion('1.2', [])).toThrow(/not a plain x\.y\.z/);
    expect(() => foldVersion('1.2.3-dev', [])).toThrow();
  });

  it.each([
    ['feat: a', true],
    ['feat(api): a', true],
    ['feat(api)!: a', true],
    ['FEAT: a', true],
    ['  feat: a', true],
    ['fix: a', false],
    ['feature: a', false],
    ['feat a', false],
    ['chore: feat: a', false],
    ['Revert "feat: a"', false],
  ])('isFeature(%j) is %s', (subject, expected) => {
    expect(isFeature(subject)).toBe(expected);
  });

  it.each([
    ['5.41.0', '5.41.0'],
    ['5.41.0-dev', '5.41.0.dev0'],
    ['0.0.0-dev', '0.0.0.dev0'],
  ])('toPep440(%s) is %s', (input, expected) => {
    expect(toPep440(input)).toBe(expected);
  });

  it('pathspecs turns paths and excludes into git glob magic', () => {
    expect(pathspecs({ paths: ['a/**'], exclude: ['a/t/**'] })).toEqual([':(glob)a/**', ':(exclude,glob)a/t/**']);
    expect(pathspecs({})).toEqual([':(glob)**']);
  });
});

describe('effectiveSubject', () => {
  it('reads the pull request title from a default GitHub merge commit', () => {
    expect(effectiveSubject('Merge pull request #12 from o/branch', 'feat(sdk): add a method\n\nmore')).toBe('feat(sdk): add a method');
    expect(isFeature(effectiveSubject('Merge pull request #12 from o/branch', '\nfeat: x'))).toBe(true);
  });

  it('keeps every other subject, and a merge subject with an empty body', () => {
    expect(effectiveSubject('fix: y', 'feat: not this')).toBe('fix: y');
    expect(effectiveSubject('Merge pull request #12 from o/branch', '')).toBe('Merge pull request #12 from o/branch');
    expect(effectiveSubject("Merge branch 'main' into x", 'feat: no')).toBe("Merge branch 'main' into x");
  });

  it('makes a merged feat pull request a minor release', () => {
    const root = initRepo();
    writeManifest(root, manifest());
    commitAll(root, 'chore: start');
    git(root, 'checkout', '-q', '-b', 'topic');
    touch(root, 'app/a.js', 'wip');
    git(root, 'checkout', '-q', '-');
    git(root, 'merge', '-q', '--no-ff', 'topic', '-m', 'Merge pull request #7 from o/topic', '-m', 'feat(app): a new thing');
    const start = manifest().units.app.start.split('.').map(Number);
    expect(resolveVersions(root, { deepen: false }).versions.app).toBe(`${start[0]}.${start[1] + 1}.0`);
  });
});

describe('commit messages are data', () => {
  it('counts one commit once, whatever bytes its message holds', () => {
    const { root } = seeded();
    const before = resolve(root).versions.app;
    write(root, 'src/a.js', 'changed\n');
    commitAll(root, 'fix: one\n\nbody\x1e\nfeat: two\x1f\x1e\nfeat: three\x1f');
    const [major, minor, patch] = before.split('.').map(Number);
    expect(resolve(root).versions.app).toBe(`${major}.${minor}.${patch + 1}`);
    expect(computeUnit(root, manifest(), 'app').commits).toBe(1);
  });
});
