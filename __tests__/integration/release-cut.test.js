/**
 * End to end: cut.mjs then verify.mjs, on a throwaway clone of this repo that
 * includes the current working tree. Needs no server, database or network.
 * The real checkout is only read: the clone borrows its objects (--shared) and
 * the working-tree snapshot is written into the clone's own object store.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cleanup, git, tempDir, write } from '../unit/release/helpers.mjs';

const ROOT = process.cwd();

// Versions come from history, so a shallow or git-less checkout cannot cut.
function fullHistory() {
  try {
    return git(ROOT, 'rev-parse', '--is-shallow-repository') === 'false';
  } catch {
    return false;
  }
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'release.json'), 'utf8'));
const units = Object.entries(manifest.units);
const rules = units.flatMap(([unit, u]) => (u.stamp || []).map((rule) => ({ ...rule, unit })));

describe.skipIf(!fullHistory())('release cut and verify', () => {
  let clone;
  let source;
  let release;
  let versions;
  let outputFile;
  let scratch;

  const script = (name, ...args) =>
    spawnSync(process.execPath, [join(clone, 'scripts', 'release', name), ...args], {
      cwd: clone,
      encoding: 'utf8',
      // A private temp dir, so anything a script leaves behind is removed with it.
      env: { ...process.env, GITHUB_OUTPUT: outputFile, TMPDIR: scratch, TEMP: scratch, TMP: scratch },
      timeout: 100_000,
    });

  /** git in the clone with a private index (and optionally another work tree). */
  const withIndex = (index, args, input) =>
    execFileSync('git', args, {
      cwd: clone,
      input,
      encoding: 'utf8',
      env: { ...process.env, GIT_INDEX_FILE: index },
    }).trim();

  beforeAll(() => {
    const work = tempDir('dashclaw-release-cut-');
    clone = join(work, 'repo');
    outputFile = join(work, 'github-output');
    scratch = join(work, 'tmp');
    mkdirSync(scratch);
    git(ROOT, 'clone', '-q', '--shared', '--no-checkout', ROOT, clone);
    for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false']]) {
      git(clone, 'config', key, value);
    }
    git(clone, 'remote', 'remove', 'origin'); // nothing can ever be pushed back
    // Every unit must be releasable, whatever tags the real repo already has.
    const tags = git(clone, 'tag', '--list').split('\n').filter(Boolean);
    for (let i = 0; i < tags.length; i += 100) git(clone, 'tag', '-d', ...tags.slice(i, i + 100));

    // Snapshot HEAD plus uncommitted and untracked (not ignored) work.
    const index = join(work, 'snapshot-index');
    copyFileSync(resolve(ROOT, git(ROOT, 'rev-parse', '--git-path', 'index')), index);
    const exclude = resolve(ROOT, git(ROOT, 'rev-parse', '--git-path', 'info/exclude'));
    withIndex(index, [
      ...(existsSync(exclude) ? ['-c', `core.excludesFile=${exclude}`] : []),
      `--git-dir=${join(clone, '.git')}`, `--work-tree=${ROOT}`, 'add', '-A',
    ]);
    const tree = withIndex(index, ['write-tree']);
    source = git(clone, 'commit-tree', tree, '-p', git(ROOT, 'rev-parse', 'HEAD'), '-m', 'chore: working tree snapshot');
    git(clone, 'checkout', '-q', '-B', 'main', source);

    for (const dir of ['node_modules', 'mcp-server/node_modules']) {
      if (existsSync(join(ROOT, dir))) {
        symlinkSync(join(ROOT, dir), join(clone, dir), process.platform === 'win32' ? 'junction' : 'dir');
      }
    }

    const firstRun = script('cut.mjs', '--tag');
    if (firstRun.status !== 0) throw new Error(`cut.mjs failed:\n${firstRun.stdout}\n${firstRun.stderr}`);
    release = /^Release commit ([0-9a-f]{40})/m.exec(firstRun.stdout)[1];
    versions = JSON.parse(git(clone, 'show', `${release}:release/stamp.json`)).versions;
  }, 120_000);

  afterAll(cleanup);

  it('tags every unit on one release commit', () => {
    for (const [name, unit] of units) {
      expect(versions[name]).toMatch(/^\d+\.\d+\.\d+$/);
      expect(git(clone, 'rev-parse', `refs/tags/${unit.tagPrefix}${versions[name]}`)).toBe(release);
    }
    const out = readFileSync(outputFile, 'utf8');
    expect(out).toContain('released=true\n');
    expect(out).toContain(`commit=${release}\n`);
  });

  it('adds only derived files and stamped manifests, one step off the source', () => {
    expect(git(clone, 'rev-list', '--parents', '-n', '1', release).split(' ')).toEqual([release, source]);
    const changed = git(clone, 'diff', '--name-only', '--no-renames', source, release).split('\n');
    const stampTargets = new Set(rules.map((r) => r.file));
    const derived = (path) =>
      manifest.derived.some((d) => (d.path.endsWith('/**') ? path.startsWith(d.path.slice(0, -2)) : path === d.path));
    expect(changed.filter((p) => !stampTargets.has(p) && !derived(p))).toEqual([]);
    expect(changed).toContain('release/stamp.json');
  });

  it('holds real versions and no placeholder in every manifest of the release tree', () => {
    for (const rule of rules) {
      const text = git(clone, 'show', `${release}:${rule.file}`);
      const version = versions[rule.unit];
      let found;
      if (rule.kind === 'json') {
        const data = JSON.parse(text);
        found = rule.keys.flatMap((key) => {
          if (key === 'version') return [data.version];
          if (key === 'packages..version') return [data.packages[''].version];
          return data.packages.map((p) => p.version);
        });
      } else {
        found = [/^version\s*[=:]\s*"?([^"\r\n]*)/m.exec(text)[1]];
      }
      expect(found, rule.file).toEqual(found.map(() => version));
    }
  });

  it('leaves the working tree and the branch as they were', () => {
    expect(git(clone, 'status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(source);
    // The stamp file is back as an ordinary local build leaves it: ignored and
    // untracked, so it can never pin versions in a working tree.
    expect(git(clone, 'ls-files', '--', 'release/stamp.json')).toBe('');
    expect(git(clone, 'status', '--porcelain', '--', 'release')).toBe('');
  });

  it('passes verify.mjs', () => {
    const r = script('verify.mjs', release);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Reproducible');
  }, 120_000);

  it('fails verify.mjs when one byte of a derived file differs', () => {
    const path = 'app/lib/derived/counts.json';
    const index = join(tempDir(), 'tamper-index');
    const original = execFileSync('git', ['show', `${release}:${path}`], { cwd: clone });
    withIndex(index, ['read-tree', release]);
    const blob = withIndex(index, ['hash-object', '-w', '--stdin'], Buffer.concat([original, Buffer.from(' ')]));
    withIndex(index, ['update-index', '--cacheinfo', `100644,${blob},${path}`]);
    const tampered = git(clone, 'commit-tree', withIndex(index, ['write-tree']), '-p', source, '-m', 'release: tampered');
    const r = script('verify.mjs', tampered);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('NOT reproducible');
  }, 120_000);

  // BUG (scripts/release/verify.mjs, main): `process.exit(1)` sits inside the
  // `try`, so the `finally` never runs and every failed verification leaves its
  // temp directory and a registered worktree behind. Set `process.exitCode = 1`
  // and return instead, then remove `.fails`.
  it('removes its throwaway worktree after a failed verification too', () => {
    expect(git(clone, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(readdirSync(scratch).filter((n) => n.startsWith('dashclaw-release-verify-'))).toEqual([]);
  });

  it('reports nothing to release on a second cut of the same commit', () => {
    writeFileSync(outputFile, '');
    const r = script('cut.mjs');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Nothing to release');
    expect(readFileSync(outputFile, 'utf8')).toBe('released=false\n');
  }, 60_000);

  it('refuses to cut from uncommitted edits', () => {
    write(clone, 'package.json', `${readFileSync(join(clone, 'package.json'), 'utf8')}\n`);
    const r = script('cut.mjs');
    git(clone, 'checkout', '--', 'package.json');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('uncommitted changes');
  }, 60_000);
});
