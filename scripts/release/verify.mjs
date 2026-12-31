#!/usr/bin/env node
/**
 * Prove a release commit is exactly "its parent on main, plus derived files".
 *
 *   node scripts/release/verify.mjs [rev] [--root dir]
 *
 * rev defaults to HEAD, and dir to the checkout this script is in. The publish
 * workflows run the copy on main against the checkout of the release tag.
 *
 * It checks out the parent commit in a throwaway worktree, runs that commit's
 * own `derive --stamp`, and requires the resulting tree hash to equal the
 * release commit's tree hash. Any hand edit, smuggled file or non-deterministic
 * output makes the hashes differ and this exits 1. The publish workflows run it
 * before anything reaches a registry, which is what lets a release be automatic
 * and still trustworthy: what ships is a pure function of a commit on main.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { git } from './lib/release-tree.mjs';

const require = createRequire(import.meta.url);

async function main() {
  const argv = process.argv.slice(2);
  const rootIdx = argv.indexOf('--root');
  const root = rootIdx >= 0 ? resolve(argv[rootIdx + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const rev = argv.find((a, i) => !a.startsWith('--') && (rootIdx < 0 || i !== rootIdx + 1)) || 'HEAD';
  const release = git(root, ['rev-parse', '--verify', `${rev}^{commit}`]);
  const parents = git(root, ['rev-list', '--parents', '-n', '1', release]).split(' ').slice(1);
  if (parents.length !== 1) throw new Error(`${rev} has ${parents.length} parents; a release commit has exactly one`);
  const source = parents[0];
  const expected = git(root, ['rev-parse', `${release}^{tree}`]);

  const work = mkdtempSync(join(tmpdir(), 'dashclaw-release-verify-'));
  const tree = join(work, 'src');
  try {
    git(root, ['worktree', 'add', '--detach', '--force', tree, source], { stdio: ['ignore', 'ignore', 'inherit'] });
    // The generators import a few packages; reuse this checkout's installs.
    for (const dir of ['node_modules', 'mcp-server/node_modules']) {
      if (existsSync(join(root, dir)) && !existsSync(join(tree, dir))) {
        symlinkSync(join(root, dir), join(tree, dir), process.platform === 'win32' ? 'junction' : 'dir');
      }
    }
    execFileSync(process.execPath, [join(tree, 'scripts/release/derive.mjs'), '--stamp', '--quiet'], { cwd: tree, stdio: 'inherit' });
    const { writeReleaseTree } = await import(pathToFileURL(join(tree, 'scripts/release/lib/release-tree.mjs')).href);
    const { loadManifest } = require(join(tree, 'scripts/release/lib/versions.cjs'));
    const actual = writeReleaseTree(tree, loadManifest(tree));
    if (actual !== expected) {
      process.stderr.write(`NOT reproducible.\n  release ${release} has tree ${expected}\n  rebuilt from ${source} gives tree ${actual}\n\n`);
      try {
        process.stderr.write(`${git(root, ['diff-tree', '-r', '--stat', actual, expected])}\n`);
      } catch { /* the diff is a convenience */ }
      // Not process.exit: the finally block below must remove the worktree.
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`Reproducible: ${release.slice(0, 12)} is ${source.slice(0, 12)} plus derived files (tree ${expected.slice(0, 12)}).\n`);
  } finally {
    try { git(root, ['worktree', 'remove', '--force', tree], { stdio: 'ignore' }); } catch { /* fall through to rm */ }
    rmSync(work, { recursive: true, force: true });
    try { git(root, ['worktree', 'prune'], { stdio: 'ignore' }); } catch { /* best effort */ }
  }
}

main().catch((err) => {
  process.stderr.write(`release verify failed: ${err.stack || err.message}\n`);
  process.exit(1);
});
