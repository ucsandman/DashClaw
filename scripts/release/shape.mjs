#!/usr/bin/env node
/**
 * Check what a release commit is allowed to contain, without building anything.
 *
 *   node scripts/release/shape.mjs [rev] [--root dir] [--tag name] [--units a,b]
 *
 *   rev      defaults to HEAD
 *   --root   the checkout to inspect (default: the one this script is in)
 *   --tag    also require that this release tag names a version of the commit
 *   --units  with --tag: the tag must belong to one of these units
 *
 * It passes only when:
 *   - the commit has one parent, and that parent is a first-parent commit of
 *     origin/main (a commit inside a merged pull request does not count)
 *   - every added file is on the parent's own list of derived files
 *   - every changed file is a manifest, and it differs from the parent by the
 *     version numbers alone
 *   - those numbers are the ones git history gives for the parent
 *
 * So a release commit cannot hold a changed source file, script, lockfile entry
 * or workflow. verify.mjs then proves the derived files by building them again.
 *
 * This file imports nothing outside Node and this folder, on purpose: it runs
 * before any package is installed, and in the job that may write to the
 * repository. The publish workflows run the copy on main, never the copy in the
 * commit under test.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesPattern, stampText } from './lib/context.mjs';
import { git } from './lib/release-tree.mjs';

const require = createRequire(import.meta.url);
const { STAMP_PATH, resolveVersions, toPep440 } = require('./lib/versions.cjs');

// The full name: git resolves a tag called `origin/main` before the branch.
export const MAIN_REF = 'refs/remotes/origin/main';

/** File bytes at a revision, untrimmed. */
function blob(root, rev, path) {
  return execFileSync('git', ['show', `${rev}:${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function onMain(root, commit) {
  let list;
  try {
    list = git(root, ['rev-list', '--first-parent', MAIN_REF], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    throw new Error(`${MAIN_REF} is not in this checkout. Fetch main first (fetch-depth: 0).`);
  }
  return list.split('\n').includes(commit);
}

/** Every path that differs between two commits: { status, mode, path }. */
function changes(root, from, to) {
  const fields = git(root, ['diff-tree', '-r', '-z', '--raw', '--no-renames', from, to]).split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, mode, , , status] = fields[i].replace(/^:/, '').split(' ');
    out.push({ oldMode, mode, status, path: fields[i + 1] });
  }
  return out;
}

/**
 * Throws with a plain reason when `rev` is not an acceptable release commit.
 *
 * @param {string} root
 * @param {string} rev
 * @param {{ requireMain?: boolean, tag?: string|null, units?: string[]|null }} [opts]
 * @returns {{ release: string, source: string, versions: Record<string, string>, tags: Record<string, string>, unit: string|null }}
 */
export function checkShape(root, rev, { requireMain = true, tag = null, units = null } = {}) {
  const release = git(root, ['rev-parse', '--verify', `${rev}^{commit}`]);
  const parents = git(root, ['rev-list', '--parents', '-n', '1', release]).split(' ').slice(1);
  if (parents.length !== 1) throw new Error(`${rev} has ${parents.length} parents; a release commit has exactly one`);
  const source = parents[0];
  if (requireMain && !onMain(root, source)) throw new Error(`the source of this release (${source}) is not a commit on main`);

  // The rules come from the source commit, never from the commit under test.
  const manifest = JSON.parse(blob(root, source, 'release.json'));
  let stamp;
  try {
    stamp = JSON.parse(blob(root, release, STAMP_PATH));
  } catch {
    throw new Error(`${rev} is not a release commit (it has no ${STAMP_PATH}). Releases are cut by the release-on-merge workflow, then published from the tag it creates.`);
  }
  if (stamp.commit !== source) throw new Error(`${STAMP_PATH} names ${stamp.commit} as the source, but the parent is ${source}`);

  const computed = resolveVersions(root, { ignoreStamp: true, head: source, manifest });
  if (computed.source !== 'git') throw new Error('cannot compute versions from git history (shallow clone?). Use fetch-depth: 0.');
  const versions = computed.versions;
  for (const name of Object.keys({ ...versions, ...stamp.versions })) {
    if (versions[name] !== stamp.versions?.[name]) {
      throw new Error(`${STAMP_PATH} says ${name} ${stamp.versions?.[name]}, but git history gives ${versions[name]}`);
    }
  }

  const rules = new Map();
  for (const [name, unit] of Object.entries(manifest.units)) for (const rule of unit.stamp || []) rules.set(rule.file, { rule, version: versions[name] });
  const problems = [];
  for (const c of changes(root, source, release)) {
    const stamped = rules.get(c.path);
    if (stamped) {
      const expected = stampText(blob(root, source, c.path), stamped.rule, stamped.version, toPep440(stamped.version));
      if (c.status !== 'M' || c.mode !== c.oldMode || blob(root, release, c.path) !== expected) problems.push(`${c.path} differs by more than its version`);
    } else if (!manifest.derived.some((d) => matchesPattern(d.path, c.path))) {
      problems.push(`${c.path} is not a derived file`);
    } else if (c.status !== 'A' || !/^100(644|755)$/.test(c.mode)) {
      problems.push(`${c.path} is not a plain added file`);
    }
  }
  if (problems.length) throw new Error(`the release commit changes files it must not change:\n  ${problems.slice(0, 20).join('\n  ')}`);

  const tags = Object.fromEntries(Object.entries(manifest.units).map(([name, u]) => [name, `${u.tagPrefix}${versions[name]}`]));
  let unit = null;
  if (tag !== null) {
    unit = Object.keys(tags).find((name) => tags[name] === tag) || null;
    if (!unit) throw new Error(`the tag ${tag} does not name a version of this release commit (${Object.values(tags).join(', ')})`);
    if (units && !units.includes(unit)) throw new Error(`the tag ${tag} is for ${unit}. Choose the tag of: ${units.map((u) => tags[u]).join(', ')}`);
  }
  return { release, source, versions, tags, unit };
}

function main() {
  const argv = process.argv.slice(2);
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
  const flags = new Set(['--root', '--tag', '--units']);
  const rev = argv.find((a, i) => !a.startsWith('--') && !flags.has(argv[i - 1])) || 'HEAD';
  const root = resolve(value('--root') || resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
  const r = checkShape(root, rev, { tag: value('--tag'), units: value('--units')?.split(',') || null });
  process.stdout.write(`Release commit ${r.release.slice(0, 12)} adds only derived files and versions to ${r.source.slice(0, 12)}, which is on main.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`release shape check failed: ${err.message}\n`);
    process.exit(1);
  }
}
