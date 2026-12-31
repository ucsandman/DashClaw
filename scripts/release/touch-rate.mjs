#!/usr/bin/env node
/**
 * The share of commits that touched a derived file: the measure this release
 * design is judged by (the aim is under 5 percent, from about 45).
 *
 *   node scripts/release/touch-rate.mjs               the last 200 commits on this branch
 *   node scripts/release/touch-rate.mjs --last 500
 *   node scripts/release/touch-rate.mjs --all
 *   node scripts/release/touch-rate.mjs --until <rev>  history up to and including rev
 *   node scripts/release/touch-rate.mjs --json
 *
 * A commit counts when it changes
 *   1. a path listed under `derived` in release.json (or one of the few derived
 *      paths that existed before and are gone now), or
 *   2. the version number in a manifest that the release stamps.
 * Both are impossible on main today without forcing them past the derived
 * files check, so this should read zero; it is here to notice if that changes.
 * Counts that used to be kept by hand in prose cannot be found by path. They
 * are guarded by __tests__/unit/derived-counts.test.js instead.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesPattern } from './lib/context.mjs';

const require = createRequire(import.meta.url);
const { loadManifest } = require('./lib/versions.cjs');

/** Derived paths that were committed before releases were automated. */
const LEGACY = [
  'public/downloads/*.zip.manifest',
  'contracts/sdk/release-plan.json',
];

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

export function touchRate(root, { last = 200, all = false, until = 'HEAD' } = {}) {
  const manifest = loadManifest(root);
  const patterns = [...manifest.derived.map((d) => d.path), ...LEGACY];
  const isDerived = (file) => patterns.some((p) => (p.includes('*') && !p.endsWith('/**') ? globLike(p, file) : matchesPattern(p, file)));
  const range = all ? [] : ['-n', String(last)];

  const commits = [];
  let current = null;
  for (const line of git(root, ['log', '--first-parent', '--no-renames', '--name-only', '--format=%x00%H', ...range, until]).split('\n')) {
    if (line.startsWith('\0')) {
      current = { sha: line.slice(1), byPath: false, byVersion: false };
      commits.push(current);
    } else if (line && current && !current.byPath && isDerived(line)) {
      current.byPath = true;
    }
  }

  // Version edits: a changed version line in a stamped manifest. Lock files are
  // left out because every dependency in them has a version line of its own.
  const stamped = Object.values(manifest.units).flatMap((u) => (u.stamp || []).map((r) => r.file)).filter((f) => !f.endsWith('package-lock.json'));
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  let sha = null;
  for (const line of git(root, ['log', '--first-parent', '--no-renames', '-p', '-U0', '--format=%x00%H', ...range, until, '--', ...stamped]).split('\n')) {
    if (line.startsWith('\0')) sha = line.slice(1);
    else if (sha && /^[-+]\s*("version"\s*:|version\s*[=:])/.test(line)) {
      const c = bySha.get(sha);
      if (c) c.byVersion = true;
    }
  }

  const touched = commits.filter((c) => c.byPath || c.byVersion);
  return {
    commits: commits.length,
    touched: touched.length,
    percent: commits.length ? Math.round((touched.length / commits.length) * 1000) / 10 : 0,
    byPath: commits.filter((c) => c.byPath).length,
    byVersion: commits.filter((c) => c.byVersion).length,
    newest: touched.slice(0, 5).map((c) => c.sha.slice(0, 12)),
  };
}

function globLike(pattern, file) {
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
  return re.test(file);
}

function main() {
  const argv = process.argv.slice(2);
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const result = touchRate(root, { last: Number(value('--last')) || 200, all: argv.includes('--all'), until: value('--until') || 'HEAD' });
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write([
    `commits examined            ${result.commits}`,
    `touched a derived file      ${result.touched}  (${result.percent}%)`,
    `  a committed derived path  ${result.byPath}`,
    `  a version number edit     ${result.byVersion}`,
    result.newest.length ? `  newest                    ${result.newest.join(' ')}` : null,
    '',
  ].filter((l) => l !== null).join('\n'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
