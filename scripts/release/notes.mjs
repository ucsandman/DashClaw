#!/usr/bin/env node
/**
 * Release notes for the commit a release is cut from: each unit's version, then
 * the commit subjects since the previous release. Generated, never hand kept.
 *
 *   node scripts/release/notes.mjs [file]    write to file, or print
 *
 * Works before and after the tags exist, and from a release commit as well as
 * from its source, so a rerun of a half finished release gives the same notes.
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan } from './plan.mjs';
import { git } from './lib/release-tree.mjs';

const require = createRequire(import.meta.url);
const { STAMP_PATH } = require('./lib/versions.cjs');

function tryGit(root, args) {
  try {
    return git(root, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/** The source commit a release ref was built from: its parent when stamped, else itself. */
export function sourceOf(root, rev) {
  const stamped = tryGit(root, ['cat-file', '-e', `${rev}:${STAMP_PATH}`]) !== null;
  return tryGit(root, ['rev-parse', '--verify', '--quiet', stamped ? `${rev}^` : `${rev}^{commit}`]);
}

/**
 * The source commit of the nearest earlier platform release. New tags sit one
 * commit off main (their parent is the source); tags from before automated
 * releases (`v*` and `platform-v*`) sit on main itself.
 */
function previousSource(root, head) {
  const tags = [];
  for (const pattern of ['v[0-9]*', 'platform-v[0-9]*']) {
    tags.push(...(tryGit(root, ['tag', '--list', pattern, '--sort=-v:refname']) || '').split('\n').filter(Boolean).slice(0, 12));
  }
  let best = null;
  for (const tag of tags) {
    const source = sourceOf(root, tag);
    if (!source || source === head) continue;
    if (tryGit(root, ['merge-base', '--is-ancestor', source, head]) === null) continue;
    const distance = Number(tryGit(root, ['rev-list', '--count', '--first-parent', `${source}..${head}`]) || Infinity);
    if (!best || distance < best.distance) best = { source, distance, tag };
  }
  return best;
}

/** @param {string} root @param {Awaited<ReturnType<typeof buildPlan>>} plan */
export function releaseNotes(root, plan) {
  const head = sourceOf(root, 'HEAD');
  const prev = previousSource(root, head);
  const range = prev ? [`${prev.source}..${head}`] : ['-n', '30', head];
  const log = tryGit(root, ['log', '--first-parent', '--format=- %s (%h)', ...range]) || '';
  const lines = ['## Versions', ''];
  for (const u of plan.units) lines.push(`- ${u.name}: \`${u.version}\``);
  lines.push('', prev ? `## Changes since ${prev.tag}` : '## Changes', '', log || '- No commits since the previous release.', '');
  return lines.join('\n');
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const file = process.argv[2];
  const text = releaseNotes(root, await buildPlan(root, { offline: true }));
  if (file) writeFileSync(file, text);
  else process.stdout.write(text);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`release notes failed: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
