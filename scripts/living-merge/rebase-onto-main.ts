#!/usr/bin/env node
/**
 * living-merge: rebase helper. Run at the start of work and right before
 * landing:
 *
 *   node --import tsx scripts/living-merge/rebase-onto-main.ts [--main <branch>] [--remote <name>] [--no-fetch]
 *
 * Fetches main, rebases the current branch onto it, and rebuilds the derived
 * files so the working tree matches the rebased source. Derived files are
 * ignored by git, so there is nothing to stage. Does NOT commit or push.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function argValue(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v ?? fallback;
}
const MAIN = argValue('--main', 'main');
const REMOTE = argValue('--remote', 'origin');
const NO_FETCH = process.argv.includes('--no-fetch');

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
}
function refExists(ref: string): boolean {
  try { execFileSync('git', ['rev-parse', '--verify', ref], { cwd: REPO_ROOT, stdio: 'ignore' }); return true; } catch { return false; }
}
function run(cmd: string, args: string[], label: string): void {
  process.stdout.write(`[living-merge] ${label}\n`);
  const r = spawnSync(cmd, args, { cwd: REPO_ROOT, stdio: 'inherit' });
  if (r.status !== 0) {
    process.stderr.write(`[living-merge] FAILED: ${label} (exit ${r.status ?? r.signal})\n`);
    process.exit(typeof r.status === 'number' ? r.status : 1);
  }
}

function main(): void {
  if (git(['status', '--porcelain']).trim()) {
    process.stderr.write('[living-merge] working tree not clean — commit or stash first.\n');
    process.exit(2);
  }
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  if (branch === MAIN) {
    process.stderr.write(`[living-merge] already on ${MAIN}; nothing to rebase.\n`);
    process.exit(0);
  }
  if (!NO_FETCH) run('git', ['fetch', REMOTE, MAIN], `fetch ${REMOTE}/${MAIN}`);
  const onto = refExists(`${REMOTE}/${MAIN}`) ? `${REMOTE}/${MAIN}` : MAIN;
  run('git', ['rebase', onto], `rebase ${branch} onto ${onto}`);
  run('node', ['scripts/release/derive.mjs', '--quiet'], 'rebuild derived files');
  process.stdout.write(`[living-merge] done — ${branch} rebased onto ${onto}, derived files rebuilt.\n`);
  process.stdout.write('[living-merge] review and push to land.\n');
}

main();
