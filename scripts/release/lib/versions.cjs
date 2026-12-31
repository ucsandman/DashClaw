'use strict';
/**
 * Version resolver: the one place a DashClaw version number comes from.
 *
 * No manifest on main carries a real version (they hold the placeholder from
 * release.json). A unit's version is a pure function of git history:
 *
 *   start   = units.<name>.start in release.json
 *   base    = the newest first-parent commit that changed that start value
 *   version = start, then for each first-parent commit after base that touches
 *             the unit's paths: a `feat` subject raises the minor and zeroes the
 *             patch, anything else raises the patch.
 *
 * So two people (or CI and a laptop) at the same commit always compute the
 * same number, a failed release run cannot lose or reuse a number, and a major
 * bump is the only version edit a human ever makes (edit `start`).
 *
 * Resolution order:
 *   1. release/stamp.json   written at release time; present in release tags,
 *                           release tarballs, Docker contexts and npm tarballs
 *   2. git history          a checkout with enough history to reach the base
 *   3. fallback             `<start>-dev`, when neither is available
 *
 * CommonJS on purpose: next.config.js requires it synchronously.
 */
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, realpathSync } = require('node:fs');
const { join } = require('node:path');

const STAMP_PATH = 'release/stamp.json';

function git(root, args, opts = {}) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function tryGit(root, args, opts) {
  try {
    return git(root, args, opts);
  } catch {
    return null;
  }
}

/**
 * True only when `root` is the top of its own git checkout. A release tarball
 * unpacked somewhere below an unrelated repository (a dotfiles repo in the home
 * directory, say) is inside a work tree, but that history is not ours: reading
 * it would give wrong versions and an empty file list.
 */
function isCheckout(root) {
  const top = (tryGit(root, ['rev-parse', '--show-toplevel']) || '').trim();
  if (!top) return false;
  try {
    return realpathSync(top) === realpathSync(root);
  } catch {
    return false;
  }
}

function loadManifest(root) {
  return JSON.parse(readFileSync(join(root, 'release.json'), 'utf8'));
}

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
  if (!m) throw new Error(`release.json: "${v}" is not a plain x.y.z version`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** A `feat` subject (conventional commits) is a minor release; all else is a patch. */
function isFeature(subject) {
  return /^feat(\([^)]*\))?!?:/i.test(String(subject).trim());
}

/** A subject marked with `!` says that the change breaks something (conventional commits). */
function isBreaking(subject) {
  return /^\w+(\([^)]*\))?!:/.test(String(subject).trim());
}

/**
 * The subject that decides a commit's bump. GitHub's default merge commit says
 * "Merge pull request #12 from ..." and carries the pull request title as the
 * first line of its body, so that line is read instead: a merged `feat` pull
 * request is a minor release however it was merged.
 */
function effectiveSubject(subject, body = '') {
  if (/^Merge pull request #\d+/.test(subject)) {
    const title = String(body).split('\n').map((l) => l.trim()).find(Boolean);
    if (title) return title;
  }
  return subject;
}

/** Fold commit subjects (oldest first) over a start version. */
function foldVersion(start, subjects) {
  let [major, minor, patch] = parseSemver(start);
  for (const subject of subjects) {
    if (isFeature(subject)) {
      minor += 1;
      patch = 0;
    } else {
      patch += 1;
    }
  }
  return `${major}.${minor}.${patch}`;
}

function pathspecs(unit) {
  const include = (unit.paths || ['**']).map((p) => `:(glob)${p}`);
  const exclude = (unit.exclude || []).map((p) => `:(exclude,glob)${p}`);
  return [...include, ...exclude];
}

function startAt(root, rev, unitName) {
  const raw = tryGit(root, ['show', `${rev}:release.json`]);
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw).units?.[unitName]?.start;
  } catch {
    return undefined;
  }
}

/**
 * The newest first-parent commit whose release.json changed this unit's start.
 * Returns null when release.json has never been committed (version = start).
 * Returns undefined when history is too shallow to tell.
 */
function findBase(root, unitName, head = 'HEAD') {
  const log = tryGit(root, ['log', '--first-parent', '--format=%H', head, '--', 'release.json']);
  if (log === null) return undefined;
  const shas = log.split('\n').filter(Boolean);
  if (shas.length === 0) return null;
  for (const sha of shas) {
    const cur = startAt(root, sha, unitName);
    const parentOk = tryGit(root, ['rev-parse', '--verify', '--quiet', `${sha}^`]) !== null;
    if (!parentOk) {
      // Either the root commit or the edge of a shallow clone.
      const shallow = (tryGit(root, ['rev-parse', '--is-shallow-repository']) || '').trim() === 'true';
      return shallow ? undefined : sha;
    }
    const prev = startAt(root, `${sha}^`, unitName);
    if (cur !== prev) return sha;
  }
  return shas[shas.length - 1];
}

function computeUnit(root, manifest, unitName, head = 'HEAD') {
  const unit = manifest.units[unitName];
  const committedStart = startAt(root, head, unitName);
  // An uncommitted or brand-new start value is its own base: zero commits after it.
  if (committedStart !== unit.start) {
    return { version: unit.start, base: null, commits: 0 };
  }
  const base = findBase(root, unitName, head);
  if (base === undefined) return null;
  if (base === null) return { version: unit.start, base: null, commits: 0 };
  const out = tryGit(root, [
    'log', '--first-parent', '--reverse', '-z', '--format=%s%x00%b', `${base}..${head}`, '--', ...pathspecs(unit),
  ]);
  if (out === null) return null;
  // Subject and body, each ended by NUL: the one byte a commit message cannot
  // hold, so no message can pass itself off as more than one commit.
  const fields = out.split('\0');
  const subjects = [];
  for (let i = 0; i + 1 < fields.length; i += 2) subjects.push(effectiveSubject(fields[i], fields[i + 1]));
  // Each change marked as breaking, with the version it first came out in.
  const breaking = subjects.flatMap((subject, i) => (isBreaking(subject) ? [{ subject, version: foldVersion(unit.start, subjects.slice(0, i + 1)) }] : []));
  return { version: foldVersion(unit.start, subjects), base, commits: subjects.length, breaking };
}

function deepenIfShallow(root) {
  const shallow = (tryGit(root, ['rev-parse', '--is-shallow-repository']) || '').trim() === 'true';
  if (!shallow) return false;
  // Best effort, for build hosts that clone a few commits (Vercel). Never fatal.
  return tryGit(root, ['fetch', '--unshallow', '--quiet'], { timeout: 45_000 }) !== null;
}

function readStamp(root) {
  const p = join(root, STAMP_PATH);
  if (!existsSync(p)) return null;
  // In a git checkout the stamp counts only when it is part of the commit (a
  // release tag or the stable branch). An untracked stamp is a leftover from a
  // local `derive --stamp` and must not pin versions in a working tree.
  if (isCheckout(root) && tryGit(root, ['cat-file', '-e', `HEAD:${STAMP_PATH}`]) === null) return null;
  try {
    const stamp = JSON.parse(readFileSync(p, 'utf8'));
    if (stamp && stamp.versions && typeof stamp.versions === 'object') return stamp;
  } catch {
    /* an unreadable stamp is treated as absent */
  }
  return null;
}

/**
 * Resolve every unit's version for the tree at `root`.
 *
 * @param {string} root repo root
 * @param {{ ignoreStamp?: boolean, head?: string, deepen?: boolean, manifest?: object }} [opts]
 * @returns {{ source: 'stamp'|'git'|'fallback', commit: string|null, versions: Record<string,string>, detail: Record<string, object> }}
 */
function resolveVersions(root, opts = {}) {
  const manifest = opts.manifest || loadManifest(root);
  const names = Object.keys(manifest.units);
  if (!opts.ignoreStamp) {
    const stamp = readStamp(root);
    if (stamp) {
      return { source: 'stamp', commit: stamp.commit || null, versions: stamp.versions, detail: {} };
    }
  }
  const head = opts.head || 'HEAD';
  const commit = isCheckout(root) ? (tryGit(root, ['rev-parse', '--verify', '--quiet', head]) || '').trim() || null : null;
  if (commit) {
    const attempt = () => {
      const versions = {};
      const detail = {};
      for (const name of names) {
        const r = computeUnit(root, manifest, name, head);
        if (!r) return null;
        versions[name] = r.version;
        detail[name] = r;
      }
      return { source: 'git', commit, versions, detail };
    };
    let result = attempt();
    if (!result && opts.deepen !== false && deepenIfShallow(root)) result = attempt();
    if (result) return result;
  }
  const versions = {};
  for (const name of names) versions[name] = `${manifest.units[name].start}-dev`;
  return { source: 'fallback', commit, versions, detail: {} };
}

/** PEP 440 spelling of a version for PyPI (`5.41.0-dev` becomes `5.41.0.dev0`). */
function toPep440(v) {
  return String(v).replace(/-dev.*$/, '.dev0');
}

module.exports = {
  STAMP_PATH,
  isCheckout,
  loadManifest,
  resolveVersions,
  computeUnit,
  findBase,
  foldVersion,
  effectiveSubject,
  isBreaking,
  isFeature,
  pathspecs,
  parseSemver,
  toPep440,
  readStamp,
};
