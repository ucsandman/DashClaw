#!/usr/bin/env node
/**
 * Cut a release from the current commit.
 *
 * A release is a commit that sits one step off main: the source commit's tree
 * plus every derived file and the real version numbers. Tags point at it, the
 * stable branch is moved to it, and the publish workflows build from it. Main
 * itself never receives a derived file or a version bump.
 *
 *   node scripts/release/cut.mjs              dry run: build the release commit, change no ref
 *   node scripts/release/cut.mjs --tag        also create the tags in this checkout
 *   node scripts/release/cut.mjs --bundle d   verify, then write the commit to folder d for push.mjs
 *
 * This script never pushes. push.mjs does, from a job that builds nothing.
 *
 * The release commit is a pure function of the source commit: fixed author,
 * the source commit's date, a message built from the source alone. Running this
 * twice, on any machine, gives the same commit hash.
 *
 * It only releases units whose computed version has no tag yet, skips a unit
 * when a newer version of it is already tagged, and exits cleanly with
 * `released=false` when there is nothing to do. Run by the release-on-merge
 * workflow. A dry run is always safe.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { derive } from './derive.mjs';
import { buildPlan, handReleaseProblem } from './plan.mjs';
import { checkShape } from './shape.mjs';
import { BUNDLE_FILE, CANDIDATE_REF, git, writeReleaseTree } from './lib/release-tree.mjs';

const require = createRequire(import.meta.url);
const { STAMP_PATH, loadManifest } = require('./lib/versions.cjs');

/** The fixed author of every release commit. */
const IDENTITY = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' };

function tryGit(root, args, extra = {}) {
  try {
    return git(root, args, { stdio: ['ignore', 'pipe', 'ignore'], ...extra });
  } catch {
    return null;
  }
}

function output(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

async function main() {
  const argv = process.argv.slice(2);
  const tagLocally = argv.includes('--tag');
  const bundleIdx = argv.indexOf('--bundle');
  const bundleDir = bundleIdx >= 0 ? argv[bundleIdx + 1] : null;
  if (bundleIdx >= 0 && !bundleDir) throw new Error('--bundle needs a folder');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const manifest = loadManifest(root);

  const dirty = git(root, ['status', '--porcelain', '--untracked-files=no']);
  if (dirty) throw new Error(`working tree has uncommitted changes; a release is cut from a commit, not from edits:\n${dirty}`);

  const plan = await buildPlan(root, { offline: !bundleDir, registries: false });
  if (plan.source !== 'git') throw new Error('cannot compute versions from git history (shallow clone?). Use fetch-depth: 0.');
  const problem = handReleaseProblem(plan);
  if (problem) throw new Error(problem);
  for (const u of plan.units.filter((x) => x.superseded)) {
    process.stdout.write(`${u.name} ${u.version} is skipped: ${u.newestTag} is already released\n`);
  }
  const todo = plan.units.filter((u) => u.needsRelease);
  if (todo.length === 0) {
    process.stdout.write('Nothing to release: every unit at this commit is already tagged.\n');
    output('released', 'false');
    return;
  }

  const source = git(root, ['rev-parse', 'HEAD']);
  const stamped = Object.values(manifest.units).flatMap((u) => (u.stamp || []).map((r) => r.file));
  const platform = plan.units.find((u) => u.name === 'platform');
  let commit;
  try {
    await derive(root, { stamp: true, quiet: true });
    const tree = writeReleaseTree(root, manifest);
    const message = [
      `release: ${platform.tag}`,
      '',
      `Source commit: ${source}`,
      `Versions: ${plan.units.map((u) => `${u.name} ${u.version}`).join(', ')}`,
      '',
      'This commit adds only derived files and version numbers. It is rebuilt',
      'and compared byte for byte by scripts/release/verify.mjs before anything',
      'is published from it.',
    ].join('\n');
    const date = git(root, ['log', '-1', '--format=%cI', source]);
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: IDENTITY.name,
      GIT_AUTHOR_EMAIL: IDENTITY.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: IDENTITY.name,
      GIT_COMMITTER_EMAIL: IDENTITY.email,
      GIT_COMMITTER_DATE: date,
    };
    commit = git(root, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', source, '-m', message], { env });
  } finally {
    // Leave the working tree as it was: manifests back to placeholders, no stamp.
    git(root, ['checkout', '--', ...stamped]);
    rmSync(join(root, STAMP_PATH), { force: true });
    // A plain derive puts the unstamped stamp file back for local builds.
    await derive(root, { quiet: true }).catch(() => {});
  }

  const tags = todo.map((u) => u.tag);
  if (bundleDir) {
    // Nothing leaves this machine unless the commit is exactly its parent plus
    // derived files and versions.
    checkShape(root, commit, { requireMain: false });
    execFileSync(process.execPath, [join(root, 'scripts/release/verify.mjs'), commit], { cwd: root, stdio: 'inherit' });
    mkdirSync(resolve(bundleDir), { recursive: true });
    git(root, ['update-ref', CANDIDATE_REF, commit]);
    try {
      git(root, ['bundle', 'create', '--quiet', join(resolve(bundleDir), BUNDLE_FILE), CANDIDATE_REF, `^${source}`]);
    } finally {
      git(root, ['update-ref', '-d', CANDIDATE_REF]);
    }
  }
  if (tagLocally) for (const tag of tags) git(root, ['-c', 'tag.gpgsign=false', 'tag', '-f', tag, commit]);

  process.stdout.write([
    `Release commit ${commit}`,
    `  source  ${source}`,
    `  tags    ${tags.join(', ')}${tagLocally ? ' (in this checkout only)' : bundleDir ? '' : ' (not created: dry run)'}`,
    '  pushed  nothing (push.mjs does that, in the release workflow)',
    '',
  ].join('\n'));
  output('released', 'true');
  output('commit', commit);
  output('source', source);
  output('tags', tags.join(' '));
}

main().catch((err) => {
  process.stderr.write(`release cut failed: ${err.stack || err.message}\n`);
  process.exit(1);
});
