/**
 * Throwaway git repos for the release-core tests. Nothing here touches the real
 * checkout: every repo lives under os.tmpdir().
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// A suite started from a git hook inherits GIT_DIR / GIT_INDEX_FILE, which would
// point every "temp repo" command (and the code under test) at the real repo.
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX']) {
  delete process.env[key];
}

const CONFIG = [
  '-c', 'user.name=t',
  '-c', 'user.email=t@example.invalid',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
  '-c', 'core.autocrlf=false',
  '-c', 'init.defaultBranch=main',
];

export function git(cwd, ...args) {
  return execFileSync('git', [...CONFIG, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const made = [];

export function tempDir(prefix = 'dashclaw-release-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

export function cleanup() {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

export function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

export function manifest(starts = {}) {
  return {
    schema: 1,
    units: {
      app: {
        start: starts.app ?? '1.2.3',
        tagPrefix: 'v',
        paths: ['**'],
        exclude: ['docs/**', '*.md', 'release.json', 'lib/**'],
        publish: [{ to: 'github-release' }],
      },
      lib: {
        start: starts.lib ?? '0.4.0',
        tagPrefix: 'lib-v',
        paths: ['lib/**'],
        exclude: ['lib/test/**'],
        publish: [{ to: 'npm', name: 'example-lib', dir: 'lib' }],
      },
    },
    derived: [],
  };
}

export function writeManifest(root, m) {
  write(root, 'release.json', `${JSON.stringify(m, null, 2)}\n`);
}

export function initRepo() {
  const root = tempDir();
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  return root;
}

export function commitAll(root, subject) {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', subject);
  return git(root, 'rev-parse', 'HEAD');
}

let n = 0;
/** Commit a change to `path` with the given subject. */
export function touch(root, path, subject) {
  n += 1;
  write(root, path, `change ${n}\n`);
  return commitAll(root, subject);
}
