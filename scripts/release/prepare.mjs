#!/usr/bin/env node
/**
 * npm `prepare`: runs after `npm install` and `npm ci`.
 *
 *   1. In a git checkout, set up the git hooks (scripts/living-merge/install.ts).
 *   2. Build the derived files, so tests and the dev server find them.
 *
 * It must never fail an install. A step that cannot run prints one line and the
 * install goes on; `predev`, `prebuild` and `npm run derive` build the files
 * again and do report errors.
 *
 * package.json calls this behind an existsSync guard, because a Docker stage
 * that copies only package*.json has no scripts/ directory. Keep that guard.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function step(root, label, args, retry) {
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  if (!r.error && r.status === 0) return;
  // Node prints source lines and a stack around the message: keep the message.
  const lines = (r.error?.message || r.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const reason = lines.find((l) => /error|failed|\[/i.test(l)) || lines[0] || `exit ${r.status ?? r.signal}`;
  process.stderr.write(`[prepare] ${label} skipped (${reason}). Run \`${retry}\` to retry.\n`);
}

try {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  // `.git` is a directory in a clone and a file in a worktree. A release
  // tarball has neither, and its user needs no contributor hooks.
  if (existsSync(join(root, '.git'))) {
    step(root, 'git hooks', ['--import', 'tsx', 'scripts/living-merge/install.ts'], 'npm run living-merge:install');
  }
  step(root, 'derived files', ['scripts/release/derive.mjs', '--quiet'], 'npm run derive');
} catch (err) {
  process.stderr.write(`[prepare] skipped (${err?.message || err})\n`);
}
process.exit(0);
