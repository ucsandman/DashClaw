#!/usr/bin/env node
/**
 * Print the release plan for a commit: each unit's version, whether its tag
 * exists, and whether each registry already has it. Read only.
 *
 *   npm run release:plan                 this checkout against the remote and the registries
 *   npm run release:plan -- --offline    no network: local tags only
 *   npm run release:plan -- --json       machine readable
 *   npm run release:plan -- --github-output   also write the state as step outputs (the release workflow)
 *   npm run release:plan -- --check      exit 1 when a registry trails the repo (the daily check)
 *   npm run release:plan -- --check --grace 30   the same, but a commit younger than 30 minutes is not judged
 *   npm run release:plan -- --wait 600   poll until every registry has this commit's versions, or
 *                                        exit 1 after 600 seconds; prints minutes from merge to registry
 *   npm run release:plan -- --only sdk,cli   with --wait: watch only these units
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { STAMP_PATH, loadManifest, pathspecs, resolveVersions, toPep440 } = require('./lib/versions.cjs');

function tryGit(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** The answer of a registry. A timeout, a rate limit or a server error gets two more tries. */
async function httpStatus(url) {
  for (let attempt = 1; ; attempt += 1) {
    let status = 0;
    try {
      status = (await fetch(url, { method: 'GET', signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json' } })).status;
    } catch { /* unreachable: status 0 */ }
    if (status === 200 || status === 404 || attempt === 3) return status;
    await new Promise((r) => setTimeout(r, attempt * 2_000));
  }
}

async function registryState(target, version) {
  if (target.to === 'npm') {
    const code = await httpStatus(`https://registry.npmjs.org/${encodeURIComponent(target.name)}/${version}`);
    return code === 200 ? 'published' : code === 404 ? 'missing' : 'unknown';
  }
  if (target.to === 'pypi') {
    const code = await httpStatus(`https://pypi.org/pypi/${target.name}/${toPep440(version)}/json`);
    return code === 200 ? 'published' : code === 404 ? 'missing' : 'unknown';
  }
  if (target.to === 'mcp-registry') {
    const code = await httpStatus(`https://registry.modelcontextprotocol.io/v0/servers/${encodeURIComponent(target.name)}/versions/${version}`);
    return code === 200 ? 'published' : code === 404 ? 'missing' : 'unknown';
  }
  return 'n/a';
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** The highest x.y.z among tags that are exactly `<prefix>x.y.z`, or null. */
function newestVersion(tags, prefix) {
  let best = null;
  for (const t of tags) {
    if (!t.startsWith(prefix)) continue;
    const v = t.slice(prefix.length);
    if (!/^\d+\.\d+\.\d+$/.test(v)) continue;
    if (best === null || compareVersions(v, best) > 0) best = v;
  }
  return best;
}

/**
 * True for a tag that somebody made by hand. A release commit carries its stamp
 * file, and no commit on main does. A tag this checkout does not have is not judged.
 */
function madeByHand(root, tag) {
  const commit = tryGit(root, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
  return commit !== null && tryGit(root, ['cat-file', '-e', `${commit}:${STAMP_PATH}`]) === null;
}

/** The newest version tagged under one of the prefixes only people use, as a tag, or null. */
function newestHandTag(tags, prefixes) {
  return prefixes
    .map((prefix) => ({ prefix, version: newestVersion(tags, prefix) }))
    .filter((t) => t.version !== null)
    .sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

/**
 * How this commit relates to the newest release of a unit, when versions alone
 * would say "nothing to do":
 *
 *   'backwards'  a newer version is out, yet this commit is not older than the
 *                commit it was cut from. So the number went down (a lowered
 *                start, a path that no longer counts) and would never ship.
 *   'unmoved'    the version is out, yet the unit's files have changed since.
 *
 * null for an old commit that is run again, and for a tag this checkout lacks.
 */
function wrongVersion(root, head, unit, tag, outdated) {
  const cutFrom = tryGit(root, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}^`]);
  if (!cutFrom || !head || tryGit(root, ['merge-base', '--is-ancestor', head, cutFrom]) !== null) return null;
  if (outdated) return 'backwards';
  return tryGit(root, ['diff', '--quiet', cutFrom, head, '--', ...pathspecs(unit)]) === null ? 'unmoved' : null;
}

/** What to tell the owner when this commit cannot be released as computed, or null. */
export function releaseProblem(plan) {
  const lines = [];
  for (const u of plan.units) {
    if (u.wrongVersion === 'backwards') lines.push(`${u.name} is computed as ${u.version}, but ${u.newestTag} is already released and this commit is newer than that release. So "start" of ${u.name} in release.json was set too low, or its path list no longer counts a commit it counted before. Set "start" above ${u.newestTag.replace(/^.*?(?=\d+\.\d+\.\d+$)/, '')}.`);
    if (u.wrongVersion === 'unmoved') lines.push(`${u.name} ${u.version} is already released, but its files have changed since. So "start" of ${u.name} in release.json equals a released version. Set it above ${u.version}.`);
    // Tags are pushed before anything is published, so a registry that has a
    // version without its tag got it from somewhere else.
    const taken = u.needsRelease && u.targets.find((t) => t.state === 'published');
    if (u.handTag) lines.push(`${u.handTag} was tagged by hand and is not older than ${u.name} ${u.version}, so this release would be wrong or skipped. Set "start" of ${u.name} in release.json above ${u.handTag.replace(/^.*?(?=\d+\.\d+\.\d+$)/, '')}.`);
    else if (taken) lines.push(`${taken.name} ${u.version} is already on ${taken.to} but has no ${u.tag} tag, so it was published by hand. Set "start" of ${u.name} in release.json above ${u.version}.`);
  }
  return lines.length ? lines.join('\n') : null;
}

/**
 * @param {string} root
 * @param {{ offline?: boolean, remote?: string, registries?: boolean }} [opts] registries: false
 *   reads the remote's tags but asks no registry
 */
export async function buildPlan(root, { offline = false, remote = 'origin', registries = !offline } = {}) {
  const manifest = loadManifest(root);
  // On a release commit the plan is about its source: the commit it was cut from.
  const onRelease = tryGit(root, ['cat-file', '-e', `HEAD:${STAMP_PATH}`]) !== null;
  const resolved = resolveVersions(root, { ignoreStamp: true, head: onRelease ? 'HEAD^' : 'HEAD' });
  let remoteTags = null;
  if (!offline) {
    const out = tryGit(root, ['ls-remote', '--tags', remote]);
    if (out !== null) remoteTags = new Set(out.split('\n').map((l) => l.split('\t')[1]?.replace('refs/tags/', '').replace(/\^\{\}$/, '')).filter(Boolean));
  }
  const localTags = new Set((tryGit(root, ['tag', '--list']) || '').split('\n').filter(Boolean));
  const knownTags = remoteTags || localTags;
  const units = [];
  for (const [name, unit] of Object.entries(manifest.units)) {
    const version = resolved.versions[name];
    const tag = `${unit.tagPrefix}${version}`;
    const tagged = knownTags.has(tag);
    // A newer version of this unit is already out: an older commit must not be
    // released after it (npm would move `latest` backwards).
    const newest = newestVersion(knownTags, unit.tagPrefix);
    const outdated = resolved.source === 'git' && newest !== null && compareVersions(newest, version) > 0;
    const superseded = !tagged && outdated;
    // The tag that decides this unit needs no release. Only a real release may decide that.
    const decidingTag = outdated ? `${unit.tagPrefix}${newest}` : tagged ? tag : null;
    const byHand = newestHandTag(knownTags, unit.handTagPrefixes || []);
    const handTag = decidingTag && madeByHand(root, decidingTag) ? decidingTag
      : byHand && compareVersions(byHand.version, version) >= 0 ? `${byHand.prefix}${byHand.version}` : null;
    const wrong = resolved.source === 'git' && decidingTag && !handTag ? wrongVersion(root, resolved.commit, unit, decidingTag, outdated) : null;
    const targets = [];
    for (const target of unit.publish || []) {
      const state = !registries || resolved.source !== 'git' ? 'unknown' : await registryState(target, version);
      targets.push({ ...target, state });
    }
    units.push({
      name,
      version,
      tag,
      tagged,
      needsRelease: resolved.source === 'git' && !tagged && !superseded,
      superseded,
      outdated,
      newestTag: newest ? `${unit.tagPrefix}${newest}` : null,
      handTag,
      wrongVersion: wrong,
      commitsSinceBase: resolved.detail[name]?.commits ?? null,
      breaking: (resolved.detail[name]?.breaking ?? []).filter((b) => newest === null || compareVersions(b.version, newest) > 0).map((b) => b.subject),
      targets,
    });
  }
  const committedAt = tryGit(root, ['log', '-1', '--format=%ct', resolved.commit || 'HEAD']);
  return {
    commit: resolved.commit,
    committedAt: committedAt ? Number(committedAt) : null,
    source: resolved.source,
    tagsCheckedOn: remoteTags ? remote : 'local',
    units,
    release: units.some((u) => u.needsRelease),
    trailing: units.flatMap((u) => u.targets.filter((t) => t.state === 'missing').map((t) => `${t.name || t.to} ${u.version}`)),
    unread: units.flatMap((u) => u.targets.filter((t) => registries && t.state === 'unknown').map((t) => `${t.name || t.to} on ${t.to}`)),
  };
}

/** The workflow that publishes a unit, or null when no registry serves it. */
function workflowFor(unit) {
  const to = unit.targets.map((t) => t.to);
  if (to.includes('mcp-registry')) return 'release-mcp-server';
  return to.includes('npm') || to.includes('pypi') ? 'release' : null;
}

/**
 * For each publish workflow, the tags it must run on: the own tag of every
 * released unit that some registry does not serve yet. A unit with a newer
 * version out is left alone, so rerunning an old release cannot offer users an
 * older package as the latest one.
 */
export function publishRefs(plan) {
  const refs = { release: [], 'release-mcp-server': [] };
  for (const u of plan.units) {
    const workflow = workflowFor(u);
    if (!workflow || !u.tagged || u.outdated) continue;
    if (u.targets.some((t) => t.state === 'missing') && !refs[workflow].includes(u.tag)) refs[workflow].push(u.tag);
  }
  return refs;
}

/**
 * A change that says it breaks something, in a release that keeps its major. It
 * is not stopped, because a major version is the owner's decision.
 */
export function breakingNotes(plan) {
  return plan.units.filter((u) => u.needsRelease).flatMap((u) => u.breaking.map((subject) => (
    `${u.tag} keeps its major version, and it holds a change marked as breaking: "${subject}". If it breaks ${u.name} for its users, raise units.${u.name}.start in release.json to the next major first.`
  )));
}

function render(plan) {
  const lines = [];
  lines.push(`commit ${plan.commit?.slice(0, 12) ?? 'unknown'}  (versions from ${plan.source}, tags checked on ${plan.tagsCheckedOn})`);
  lines.push('');
  for (const u of plan.units) {
    lines.push(`${u.name.padEnd(9)} ${u.version.padEnd(10)} tag ${u.tag.padEnd(16)} ${u.tagged ? 'released' : u.superseded ? `superseded by ${u.newestTag}` : 'NOT released yet'}`);
    for (const t of u.targets) {
      if (t.state === 'n/a') continue;
      lines.push(`${''.padEnd(9)} ${''.padEnd(10)} ${t.to.padEnd(12)} ${(t.name || '').padEnd(34)} ${t.state}`);
    }
  }
  lines.push('');
  const problem = releaseProblem(plan);
  if (problem) lines.push(`PROBLEM: ${problem}`, '');
  for (const note of breakingNotes(plan)) lines.push(`NOTE: ${note}`, '');
  lines.push(plan.release
    ? `A release of this commit would tag: ${plan.units.filter((u) => u.needsRelease).map((u) => u.tag).join(', ')}`
    : 'Nothing to release: every unit at this commit is already tagged.');
  return lines.join('\n');
}

/** Poll the registries until nothing trails, then report minutes since the merge. */
async function waitForRegistries(root, seconds, only) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const plan = await buildPlan(root);
    const watched = plan.units.filter((u) => !only || only.includes(u.name));
    const trailing = watched.flatMap((u) => u.targets.filter((t) => t.state !== 'published' && t.state !== 'n/a').map((t) => `${t.name || t.to} ${u.version}`));
    if (trailing.length === 0) {
      const minutes = plan.committedAt ? (Date.now() / 1000 - plan.committedAt) / 60 : null;
      process.stdout.write(`${render(plan)}\n\nEvery registry has this commit's versions.${minutes === null ? '' : ` Minutes from merge to registry: ${minutes.toFixed(1)}`}\n`);
      if (process.env.GITHUB_OUTPUT && minutes !== null) appendFileSync(process.env.GITHUB_OUTPUT, `minutes=${minutes.toFixed(1)}\n`);
      return true;
    }
    if (Date.now() >= deadline) {
      process.stderr.write(`${render(plan)}\n\nStill missing after ${seconds} seconds: ${trailing.join(', ')}\n`);
      return false;
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  if (args.has('--wait')) {
    const seconds = Number(argv[argv.indexOf('--wait') + 1]) || 600;
    const only = args.has('--only') ? argv[argv.indexOf('--only') + 1].split(',') : null;
    if (!(await waitForRegistries(root, seconds, only))) process.exit(1);
    return;
  }
  const plan = await buildPlan(root, { offline: args.has('--offline') });
  process.stdout.write(args.has('--json') ? `${JSON.stringify(plan, null, 2)}\n` : `${render(plan)}\n`);
  // State for the release workflow, so a rerun can finish a half done release.
  if (args.has('--github-output') && process.env.GITHUB_OUTPUT) {
    const platform = plan.units.find((u) => u.name === 'platform');
    // A package is published from its own tag: that tag points at the release
    // commit where its version was cut, which can be older than this commit.
    const refs = publishRefs(plan);
    appendFileSync(process.env.GITHUB_OUTPUT, [
      `needs_release=${plan.release}`,
      `platform_tag=${platform.tag}`,
      `platform_tagged=${platform.tagged}`,
      `platform_newest=${!platform.outdated}`,
      ...Object.entries(refs).map(([workflow, tags]) => `publish_${workflow.replace(/[^a-z]/g, '_')}=${tags.join(' ')}`),
      `needs_publish=${Object.values(refs).some((tags) => tags.length > 0)}`,
      '',
    ].join('\n'));
    for (const note of breakingNotes(plan)) process.stderr.write(`::warning::${note.replace(/[\r\n%]/g, ' ')}\n`);
    const problem = releaseProblem(plan);
    if (problem) {
      // stderr, because the workflow sends stdout to a file.
      for (const line of problem.split('\n')) process.stderr.write(`::error::${line}\n`);
      process.exit(1);
    }
  }
  if (args.has('--check')) {
    const problem = releaseProblem(plan);
    if (problem) {
      process.stderr.write(`\n${problem}\n`);
      process.exit(1);
    }
    // Silence is not a yes: a check that could not ask has not passed.
    if (plan.unread.length || plan.source !== 'git') {
      process.stderr.write(`\nNot checked: ${plan.source !== 'git' ? 'versions could not be computed from git history' : `no clear answer about ${plan.unread.join(', ')}`}. This says nothing about the versions. Run it again.\n`);
      process.exit(1);
    }
    const untagged = plan.units.filter((u) => u.needsRelease).map((u) => u.tag);
    if (untagged.length || plan.trailing.length) {
      // A release that is still on its way is not a registry that trails.
      const graceIdx = argv.indexOf('--grace');
      const grace = graceIdx >= 0 ? Number(argv[graceIdx + 1]) : 0;
      const ageMinutes = plan.committedAt ? (Date.now() / 1000 - plan.committedAt) / 60 : Infinity;
      if (grace > 0 && ageMinutes < grace) {
        process.stdout.write(`\nThe newest commit is ${Math.round(ageMinutes)} minutes old, inside the ${grace} minute grace period. Not judged yet.\n`);
        return;
      }
      process.stderr.write(`\nRegistry trails the repo. Untagged: ${untagged.join(', ') || 'none'}. Missing on a registry: ${plan.trailing.join(', ') || 'none'}.\n`);
      process.exit(1);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`release plan failed: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
