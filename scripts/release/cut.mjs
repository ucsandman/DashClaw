#!/usr/bin/env node
/**
 * Cut a release from the current commit.
 *
 * A release is a commit that sits one step off main: the source commit's tree
 * plus every derived file and the real version numbers. Tags point at it, the
 * `release` branch is moved to it, and the publish workflows build from it. Main
 * itself never receives a derived file or a version bump.
 *
 *   node scripts/release/cut.mjs            dry run: build the release commit, change no ref
 *   node scripts/release/cut.mjs --tag      also create the tags in this checkout
 *   node scripts/release/cut.mjs --push     verify, then push the tags and move the release branch
 *   node scripts/release/cut.mjs --notes f  write release notes (commit subjects) to file f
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
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { derive } from './derive.mjs';
import { buildPlan } from './plan.mjs';
import { releaseNotes, sourceOf } from './notes.mjs';
import { git, writeReleaseTree } from './lib/release-tree.mjs';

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

function warn(message) {
  process.stdout.write(process.env.GITHUB_ACTIONS ? `::warning::${message}\n` : `warning: ${message}\n`);
}

/**
 * Move the `release` branch to the new release commit, forward only. A failure
 * here never fails the release: the tags are what the registries publish from.
 * Returns 'moved', 'kept' (the branch is already at or ahead of this release)
 * or 'failed'.
 */
function moveReleaseBranch(root, remote, commit, source) {
  const ref = 'refs/heads/release';
  const line = tryGit(root, ['ls-remote', remote, ref]);
  if (line === null) {
    warn('could not read the release branch from the remote; it was not moved');
    return 'failed';
  }
  const current = line.split(/\s+/)[0] || null;
  if (current === commit) return 'kept';
  if (current) {
    tryGit(root, ['fetch', '--quiet', '--no-tags', remote, ref]);
    const currentSource = sourceOf(root, current);
    const forward = currentSource && tryGit(root, ['merge-base', '--is-ancestor', currentSource, source]) !== null;
    if (!forward) {
      process.stdout.write(`release branch stays at ${current.slice(0, 12)}: it is not behind this release\n`);
      return 'kept';
    }
  }
  const lease = current ? [`--force-with-lease=${ref}:${current}`] : [];
  if (tryGit(root, ['push', ...lease, remote, `${commit}:${ref}`]) !== null) return 'moved';
  // Some hosts refuse a token that may not update workflow files when the
  // branch moves across a workflow change. A fresh ref holding one new commit
  // is accepted, so delete and create.
  if (current && tryGit(root, ['push', remote, `:${ref}`]) !== null && tryGit(root, ['push', remote, `${commit}:${ref}`]) !== null) return 'moved';
  warn(`the release branch could not be moved to ${commit}. The tags are pushed, so registries are unaffected. Move it by hand: git push --force origin ${commit}:${ref}`);
  return 'failed';
}

async function main() {
  const argv = process.argv.slice(2);
  const push = argv.includes('--push');
  const tagLocally = push || argv.includes('--tag');
  const notesIdx = argv.indexOf('--notes');
  const notesFile = notesIdx >= 0 ? argv[notesIdx + 1] : null;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const manifest = loadManifest(root);
  const remote = 'origin';

  const dirty = git(root, ['status', '--porcelain', '--untracked-files=no']);
  if (dirty) throw new Error(`working tree has uncommitted changes; a release is cut from a commit, not from edits:\n${dirty}`);

  const plan = await buildPlan(root, { offline: !push, remote });
  if (plan.source !== 'git') throw new Error('cannot compute versions from git history (shallow clone?). Use fetch-depth: 0.');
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

  // Notes first: once the new tags exist they would count as the previous release.
  if (notesFile) writeFileSync(notesFile, releaseNotes(root, plan));
  const tags = todo.map((u) => u.tag);

  let branch = 'not moved (dry run)';
  if (push) {
    // Nothing leaves this machine unless the commit is exactly its parent plus
    // derived files.
    execFileSync(process.execPath, [join(root, 'scripts/release/verify.mjs'), commit], { cwd: root, stdio: 'inherit' });
  }
  if (tagLocally) for (const tag of tags) git(root, ['-c', 'tag.gpgsign=false', 'tag', '-f', tag, commit]);
  if (push) {
    git(root, ['push', '--atomic', remote, ...tags.map((t) => `refs/tags/${t}`)], { stdio: 'inherit' });
    branch = moveReleaseBranch(root, remote, commit, source);
  }

  process.stdout.write([
    `Release commit ${commit}`,
    `  source  ${source}`,
    `  tags    ${tags.join(', ')}${tagLocally ? '' : ' (not created: dry run)'}`,
    `  pushed  ${push ? 'yes' : 'no'}`,
    `  release branch ${branch}`,
    '',
  ].join('\n'));
  output('released', push ? 'true' : 'false');
  output('commit', commit);
  output('source', source);
  output('tags', tags.join(' '));
  // The publish workflows are dispatched on one tag of this commit.
  output('dispatch_tag', todo.some((u) => u.name === 'platform') ? platform.tag : tags[0]);
  output('platform_tag', platform.tag);
  output('platform_released', String(todo.some((u) => u.name === 'platform')));
  output('units', todo.map((u) => u.name).join(' '));
  output('release_branch', branch);
}

main().catch((err) => {
  process.stderr.write(`release cut failed: ${err.stack || err.message}\n`);
  process.exit(1);
});
