#!/usr/bin/env node
/**
 * Guard against hardcoded version strings in shipped code (`npm run version:check`).
 *
 * No file on main holds a real version. Versions are computed from git history
 * (scripts/release/lib/versions.cjs) and written into the manifests only on the
 * release commit. So ANY `x.y.z` literal in scanned code is a number somebody
 * typed, and it will go stale. Code that shows a version MUST read it from
 * process.env.NEXT_PUBLIC_*_VERSION (see next.config.js) or the package manifest.
 *
 * Allowed:
 *   - a feature-availability marker, a version followed by `+` (`v2.13.3+`
 *     means "available since 2.13.3")
 *   - a line that carries the comment `version-hardcode-allowed`
 *   - the files in FILE_ALLOWLIST
 *
 * Not scanned: docs, tests, lock files and build outputs.
 *
 * Exit 1 on a finding, 0 if clean.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');

const SCAN_DIRS = ['app', 'sdk-python/dashclaw'];
const SCAN_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.py']);
const SCAN_INDIVIDUAL_FILES = ['sdk/dashclaw.js'];

// Files that are documented to legitimately contain version
// literals: SDK code examples and demo fixtures that show what an agent's
// `declared_goal` or `output_summary` looks like in the wild. The version
// in these strings is example-content for the user's eyes, not a claim
// about DashClaw's own version. Adding new entries here is a deliberate
// choice, so keep the list short.
const FILE_ALLOWLIST = new Set([
  'app/docs/page.js',                              // SDK code examples
  'app/lib/demo/fixtures/journey-agents.js',       // Demo agent fixtures
  'app/lib/demo/fixtures/persona-agents.js',       // Demo agent fixtures
  'app/lib/demo/fixtures/tutorial-assumptions.js', // Demo agent fixtures
]);

// Require EITHER a `v` prefix OR surrounding quote/backtick to avoid matching
// IP addresses (127.0.0.1) and SVG path coordinates (1.43.35). Two alternations
// so the captured group is always group 1 or group 2.
const VERSION_RE = /["'`](\d{1,3}\.\d{1,3}\.\d{1,3})["'`]|\bv(\d{1,3}\.\d{1,3}\.\d{1,3})\b/g;

function isFeatureMarker(line, matchIndex, matchLength) {
  const trailing = line.slice(matchIndex + matchLength, matchIndex + matchLength + 2);
  return trailing.startsWith('+');
}

function isExplicitlyAllowed(line) {
  return /\bversion-hardcode-allowed\b/.test(line);
}

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__pycache__' || entry === '.next') continue;
    const full = join(dir, entry);
    const s = statSync(full);
    if (s.isDirectory()) {
      yield* walk(full);
    } else {
      yield full;
    }
  }
}

function scanFile(root, absPath) {
  const ext = absPath.slice(absPath.lastIndexOf('.'));
  if (!SCAN_EXTS.has(ext)) return [];
  const rel = relative(root, absPath).split(sep).join('/');
  if (FILE_ALLOWLIST.has(rel)) return [];
  const findings = [];
  readFileSync(absPath, 'utf8').split(/\r?\n/).forEach((line, i) => {
    for (const m of line.matchAll(VERSION_RE)) {
      if (isFeatureMarker(line, m.index, m[0].length)) continue;
      if (isExplicitlyAllowed(line)) continue;
      findings.push({ file: rel, line: i + 1, version: m[1] || m[2], snippet: line.trim().slice(0, 120) });
    }
  });
  return findings;
}

/** Every hardcoded version literal in the scanned code under `root`. */
export function findVersionLiterals(root) {
  const files = [
    ...SCAN_DIRS.flatMap((dir) => [...walk(join(root, dir))]),
    ...SCAN_INDIVIDUAL_FILES.map((f) => join(root, f)),
  ];
  return files.flatMap((f) => scanFile(root, f));
}

function main() {
  const findings = findVersionLiterals(REPO_ROOT);
  if (findings.length === 0) {
    console.log('OK no hardcoded version literals found');
    return;
  }
  console.error(`FAIL found ${findings.length} hardcoded version literal(s):\n`);
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line}  ${f.version}`);
    console.error(`    ${f.snippet}`);
  }
  console.error('\nFix options:');
  console.error('  1. Read it from process.env.NEXT_PUBLIC_*_VERSION (see next.config.js) or the package manifest.');
  console.error('  2. If intentional (a "since" marker such as "(v2.13.3+)", or a historical');
  console.error('     reference), keep the "+" or append "// version-hardcode-allowed" to the line.');
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
