#!/usr/bin/env node
// `npx dashclaw <args>` lands here (the SDK owns the bare npm name).
// Forward everything to @dashclaw/cli so there is exactly one real CLI.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// Where npm-cli.js lives depends on the platform. Windows ships it beside
// node.exe. Linux and macOS installs (nodejs.org tarballs, nvm, fnm, volta)
// put it under ../lib/node_modules. Under `npx` npm sets npm_execpath to
// npx-cli.js, whose sibling is npm-cli.js. Returns null when none exist.
export function findNpmCliPath({ execPath = process.execPath, npmExecPath = process.env.npm_execpath } = {}) {
  const candidates = [];
  if (npmExecPath && npmExecPath.endsWith('npm-cli.js')) candidates.push(npmExecPath);
  if (npmExecPath && npmExecPath.endsWith('npx-cli.js')) {
    candidates.push(resolve(dirname(npmExecPath), 'npm-cli.js'));
  }
  candidates.push(resolve(dirname(execPath), 'node_modules/npm/bin/npm-cli.js'));
  candidates.push(resolve(dirname(execPath), '../lib/node_modules/npm/bin/npm-cli.js'));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function resolveNpmCliPath(options = {}) {
  const found = findNpmCliPath(options);
  if (!found) {
    throw new Error('Unable to locate npm-cli.js. Install npm alongside Node.js and retry.');
  }
  return found;
}

export function shimSpawnArgs(argv, options = {}) {
  const execPath = options.execPath || process.execPath;
  const platform = options.platform || process.platform;
  const forwarded = ['exec', '--yes', '--', '@dashclaw/cli', ...argv];
  const npmCliPath = options.npmCliPath || findNpmCliPath({
    execPath,
    npmExecPath: options.npmExecPath,
  });
  if (npmCliPath) {
    return { cmd: execPath, args: [npmCliPath, ...forwarded] };
  }
  // No npm-cli.js at a known location (Homebrew and distro packages keep npm
  // elsewhere). Outside Windows `npm` on PATH is a real executable, so it can
  // be started without a shell and the arguments still pass through literally.
  // Windows only has npm.cmd, which needs a shell, so it keeps the hard error.
  if (platform !== 'win32') {
    return { cmd: 'npm', args: forwarded };
  }
  throw new Error('Unable to locate npm-cli.js. Install npm alongside Node.js and retry.');
}

// Entry-check. npm and npx on Linux and macOS run a bin through a symlink in
// node_modules/.bin, so process.argv[1] is the symlink while import.meta.url is
// the real file. Comparing the two as plain strings made this shim think it was
// being imported, and `npx dashclaw up` exited 0 with no output (published in
// 5.40.4, found 2026-12-29). Resolve both to real paths first. Windows uses a
// .cmd wrapper that passes the real path, so only case and slashes differ there.
function realPathOrSelf(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function isShimEntry({
  shimUrl = import.meta.url,
  entry = process.argv[1],
  platform = process.platform,
} = {}) {
  if (!entry) return false;
  const shimPath = realPathOrSelf(resolve(fileURLToPath(shimUrl)));
  const entryPath = realPathOrSelf(resolve(entry));
  return platform === 'win32'
    ? shimPath.toLowerCase() === entryPath.toLowerCase()
    : shimPath === entryPath;
}

// The outer npm passes its own flags to children as npm_config_* variables.
// Two of them change what the inner `npm exec` runs: with `npx -p dashclaw
// dashclaw up` the inherited package list made npm look for a binary named
// "@dashclaw/cli" and fail, and an inherited --call is a usage error. The
// inner call names its package itself, so both are dropped.
export function shimChildEnv(env = process.env) {
  const child = { ...env };
  for (const key of Object.keys(child)) {
    const lower = key.toLowerCase();
    if (lower === 'npm_config_package' || lower === 'npm_config_call') delete child[key];
  }
  return child;
}

// Set on the child, so a `dashclaw` that resolves back to this file stops with a
// message and never relaunches itself forever.
const DEPTH_ENV = 'DASHCLAW_SHIM_DEPTH';

/** This is the first command a new user runs, so it never fails silently. */
function fail(message) {
  process.stderr.write(
    `dashclaw: ${message}\nRun the CLI directly: npx @dashclaw/cli ${process.argv.slice(2).join(' ')}\n`,
  );
  process.exit(1);
}

if (isShimEntry()) {
  if (process.env[DEPTH_ENV]) fail('the launcher started itself instead of @dashclaw/cli.');
  let spawnArgs;
  try {
    spawnArgs = shimSpawnArgs(process.argv.slice(2));
  } catch (err) {
    fail(err.message);
  }
  const res = spawnSync(spawnArgs.cmd, spawnArgs.args, {
    stdio: 'inherit',
    shell: false,
    env: { ...shimChildEnv(), [DEPTH_ENV]: '1' },
  });
  if (res.error) fail(`could not start npm to launch @dashclaw/cli (${res.error.code || res.error.message}).`);
  process.exit(res.status ?? 1);
}
