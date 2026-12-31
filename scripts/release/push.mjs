#!/usr/bin/env node
/**
 * Push a release that cut.mjs built: its tags, then the stable branch.
 *
 *   node scripts/release/push.mjs <dir> --expect <sha>
 *                                           <dir> holds release.bundle from `cut.mjs --bundle <dir>`,
 *                                           <sha> is the commit that script reported
 *   node scripts/release/push.mjs --finish  every tag is already pushed: only bring the stable
 *                                           branch up to them (a rerun after a half done release)
 *
 * Only the release-on-merge workflow runs this. It is a separate script so that
 * it can run in a separate job: the job that installs packages and builds the
 * release cannot write to the repository, and the job that can write installs
 * and builds nothing. For the same reason this file imports nothing outside
 * Node and this folder.
 *
 * It trusts nothing in the bundle. The commit must be the one the build job
 * verified, it must pass shape.mjs, its source must be the commit that is
 * checked out here, and the tags are computed here.
 */
import { appendFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan } from './plan.mjs';
import { sourceOf } from './notes.mjs';
import { checkShape } from './shape.mjs';
import { BUNDLE_FILE, CANDIDATE_REF, git } from './lib/release-tree.mjs';

const require = createRequire(import.meta.url);
const { loadManifest } = require('./lib/versions.cjs');

function tryGit(root, args) {
  try {
    return git(root, args, { stdio: ['ignore', 'pipe', 'ignore'] });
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
 * Git cannot hold a branch `stable` beside a branch `stable/anything`. Find out
 * before a tag is pushed, because a release whose branch cannot exist would
 * reach the registries but not the plugin marketplace.
 */
function assertBranchPossible(root, remote, branch) {
  const out = tryGit(root, ['ls-remote', '--heads', remote, `refs/heads/${branch}/*`]);
  if (out === null) throw new Error('could not read the branches of the remote. Nothing was pushed.');
  const blocking = out.split('\n').filter(Boolean).map((l) => l.split('\t')[1].replace('refs/heads/', ''));
  if (blocking.length) {
    throw new Error(`the branch \`${branch}\` cannot exist while \`${blocking.join('`, `')}\` does. Delete or rename it, then run this again. Nothing was pushed.`);
  }
}

/**
 * Move the stable branch to the new release commit, forward only. A failure
 * here never fails the release: the tags are what the registries publish from.
 * Returns 'moved', 'kept' (the branch is already at or ahead of this release)
 * or 'failed'.
 */
function moveStableBranch(root, remote, branch, commit, source) {
  const ref = `refs/heads/${branch}`;
  const line = tryGit(root, ['ls-remote', remote, ref]);
  if (line === null) {
    warn(`could not read the ${branch} branch from the remote; it was not moved`);
    return 'failed';
  }
  const current = line.split(/\s+/)[0] || null;
  if (current === commit) return 'kept';
  if (current) {
    tryGit(root, ['fetch', '--quiet', '--no-tags', remote, ref]);
    const currentSource = sourceOf(root, current);
    const forward = currentSource && tryGit(root, ['merge-base', '--is-ancestor', currentSource, source]) !== null;
    if (!forward) {
      process.stdout.write(`${branch} branch stays at ${current.slice(0, 12)}: it is not behind this release\n`);
      return 'kept';
    }
  }
  const create = (sha) => tryGit(root, ['push', remote, `${sha}:${ref}`]) !== null;
  const lease = current ? [`--force-with-lease=${ref}:${current}`] : [];
  if (tryGit(root, ['push', ...lease, remote, `${commit}:${ref}`]) !== null) return 'moved';
  // Some hosts refuse a token that may not update workflow files when the
  // branch moves across a workflow change, but accept a fresh branch. If the
  // new one is refused too, put the old one back: the marketplace reads it.
  if (current && tryGit(root, ['push', `--force-with-lease=${ref}:${current}`, remote, `:${ref}`]) !== null) {
    if (create(commit) || create(commit)) return 'moved';
    if (!create(current) && !create(current)) {
      warn(`the ${branch} branch is missing and plugin installs fail until it is back. Run: git push origin ${commit}:${ref}`);
      return 'failed';
    }
  }
  warn(`the ${branch} branch could not be moved to ${commit}. The tags are pushed, so registries are unaffected. Move it by hand: git push --force origin ${commit}:${ref}`);
  return 'failed';
}

async function main() {
  const arg = process.argv[2];
  const finish = arg === '--finish';
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const remote = 'origin';
  const file = arg && !finish ? join(resolve(arg), BUNDLE_FILE) : null;
  const expected = process.argv[3] === '--expect' && /^[0-9a-f]{40}$/.test(process.argv[4] ?? '') ? process.argv[4] : null;
  if (!finish && (!file || !existsSync(file) || !expected)) throw new Error(`usage: push.mjs <dir> --expect <sha>, where <dir> holds ${BUNDLE_FILE} from cut.mjs --bundle, or push.mjs --finish`);

  const branch = loadManifest(root).stableBranch;
  assertBranchPossible(root, remote, branch);
  const plan = await buildPlan(root, { remote, registries: false });
  if (plan.tagsCheckedOn !== remote) throw new Error('could not read the tags of the remote. Nothing was pushed.');
  const todo = plan.units.filter((u) => u.needsRelease);
  if (finish && todo.length) throw new Error(`not released yet: ${todo.map((u) => u.tag).join(', ')}. Cut the release first.`);

  const tagged = plan.units.filter((u) => u.tagged);
  if (finish) {
    if (tagged.length === 0) {
      process.stdout.write('Nothing to finish: every version at this commit has been overtaken by a newer release.\n');
      return;
    }
    // The newest release commit is the one that carries the newest tag of any unit.
    for (const u of tagged) git(root, ['fetch', '--quiet', '--no-tags', remote, `+refs/tags/${u.tag}:refs/release/tags/${u.name}`]);
  } else {
    git(root, ['fetch', '--quiet', '--no-tags', file, CANDIDATE_REF]);
  }
  const candidates = (finish ? tagged.map((u) => `refs/release/tags/${u.name}`) : ['FETCH_HEAD'])
    .map((ref) => git(root, ['rev-parse', '--verify', `${ref}^{commit}`]));
  const checked = [...new Set(candidates)].map((c) => checkShape(root, c));
  const { release: commit, source, tags } = checked.reduce((a, b) => (tryGit(root, ['merge-base', '--is-ancestor', a.source, b.source]) !== null ? b : a));
  if (!finish && commit !== expected) throw new Error(`the bundle holds ${commit}, but the build job verified ${expected}. Nothing was pushed.`);
  const head = git(root, ['rev-parse', 'HEAD']);
  if (!finish && source !== head) throw new Error(`the release was cut from ${source}, but this checkout is ${head}. Nothing was pushed.`);
  for (const u of todo) if (tags[u.name] !== u.tag) throw new Error(`${u.name}: the plan says ${u.tag}, the release commit says ${tags[u.name]}`);
  if (todo.length) {
    for (const u of todo) git(root, ['-c', 'tag.gpgsign=false', 'tag', '-f', u.tag, commit]);
    git(root, ['push', '--atomic', remote, ...todo.map((u) => `refs/tags/${u.tag}`)], { stdio: 'inherit' });
  }
  const moved = moveStableBranch(root, remote, branch, commit, source);
  process.stdout.write([
    `Release commit ${commit}`,
    `  source  ${source}`,
    `  tags    ${todo.map((u) => u.tag).join(', ') || 'none new'}`,
    `  ${branch} branch ${moved}`,
    '',
  ].join('\n'));
  output('commit', commit);
  output('tags', todo.map((u) => u.tag).join(' '));
  output('stable_branch', moved);
}

main().catch((err) => {
  process.stderr.write(`release push failed: ${err.message}\n`);
  process.exit(1);
});
