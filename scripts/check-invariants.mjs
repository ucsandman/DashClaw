#!/usr/bin/env node
/**
 * One gate for the invariants of hand-written source.
 *
 *   npm run invariants
 *
 * Runs every check below, prints one line per check, then the full output of
 * each one that failed. A failure never hides the ones after it. Each check
 * also runs alone through the npm script named next to it.
 *
 * Only facts about authored files belong here. A file that can be built from
 * another file belongs in release.json, where it cannot drift.
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const CHECKS = [
  { script: 'scripts:check-syntax', file: 'scripts/check-scripts-syntax.mjs', about: 'every script parses' },
  { script: 'docs:check', file: 'scripts/validate-docs.mjs', about: 'markdown links resolve' },
  { script: 'route-sql:check', file: 'scripts/check-route-sql-guard.mjs', about: 'no new direct SQL in routes' },
  { script: 'surface:check', file: 'scripts/check-surface-budget.mjs', about: 'surface stays within budget' },
  { script: 'version:check', file: 'scripts/check-version-hardcodes.mjs', about: 'no typed versions in shipped code or docs' },
  { script: 'contracts:check', file: 'scripts/check-contracts.mjs', about: 'code matches contracts/' },
];

function runCheck(check, root) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [check.file], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', (err) => done({ ...check, ok: false, output: err.message }));
    child.on('close', (code, signal) => {
      done({ ...check, ok: code === 0, output: signal ? `${output}\nkilled by ${signal}` : output });
    });
  });
}

/** Run every check, whatever the others do. Results keep the order of `checks`. */
export async function runInvariants({ root = ROOT, checks = CHECKS, log = console.log } = {}) {
  const results = await Promise.all(checks.map((c) => runCheck(c, root)));
  for (const r of results) log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.script.padEnd(22)} ${r.about}`);
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) log(`\n${r.script} failed (npm run ${r.script}):\n${r.output.trim()}`);
  log(failed.length
    ? `\n${failed.length} of ${results.length} invariants failed: ${failed.map((r) => r.script).join(', ')}`
    : `\nall ${results.length} invariants hold`);
  return failed.length === 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = (await runInvariants()) ? 0 : 1;
}
