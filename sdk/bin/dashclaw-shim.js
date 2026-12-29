#!/usr/bin/env node
// `npx dashclaw <args>` lands here (the SDK owns the bare npm name).
// Forward everything to @dashclaw/cli so there is exactly one real CLI.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const CLI_PACKAGE = '@dashclaw/cli';
const CLI_BIN = 'dashclaw';
// Set on the child so a mis-resolved `dashclaw` can never relaunch this shim forever.
const DEPTH_ENV = 'DASHCLAW_SHIM_DEPTH';

// Split on either separator so a Windows path is read correctly on any host.
function lastSegment(p) {
  return String(p).split(/[\\/]/).pop();
}
function parentDir(p) {
  return String(p).replace(/[\\/][^\\/]*$/, '');
}

/**
 * Where npm-cli.js may live, most specific first.
 *
 * `npm_execpath` is npm-cli.js under `npm exec` but npx-cli.js under `npx`
 * (its sibling is the file we want). The two layout guesses cover the Windows
 * installer (npm beside node.exe) and the POSIX prefix (bin/node next to
 * lib/node_modules/npm), which is what the official tarballs, nvm, fnm, n and
 * the NodeSource packages use.
 */
export function npmCliCandidates({ execPath = process.execPath, npmExecPath = process.env.npm_execpath } = {}) {
  const out = [];
  if (npmExecPath) {
    const name = lastSegment(npmExecPath);
    if (name === 'npm-cli.js') out.push(npmExecPath);
    else if (name === 'npx-cli.js') out.push(`${parentDir(npmExecPath)}/npm-cli.js`);
  }
  out.push(resolve(dirname(execPath), 'node_modules/npm/bin/npm-cli.js'));
  out.push(resolve(dirname(execPath), '../lib/node_modules/npm/bin/npm-cli.js'));
  return out;
}

export function resolveNpmCliPath({ execPath = process.execPath, npmExecPath = process.env.npm_execpath, exists = existsSync } = {}) {
  const found = npmCliCandidates({ execPath, npmExecPath }).find((p) => exists(p));
  if (!found) {
    throw new Error('Unable to locate npm-cli.js. Install npm alongside Node.js and retry.');
  }
  return found;
}

/**
 * The command that launches the real CLI.
 *
 * Preferred: `node <npm-cli.js> exec ...`, which needs no shell and so passes
 * every argument through literally (on Windows `npm` is a .cmd file, and
 * running one means a shell). When npm-cli.js cannot be found on a POSIX
 * system (Homebrew and some distro packages keep it elsewhere) plain `npm` on
 * PATH is an executable script and is just as safe to spawn directly.
 */
export function shimSpawnArgs(argv, options = {}) {
  const execPath = options.execPath || process.execPath;
  const platform = options.platform || process.platform;
  // --package is spelled out, never inferred from the command: under
  // `npx -p dashclaw ...` the outer npm exports npm_config_package, the inner
  // npm inherits it, and a bare `@dashclaw/cli` would then be looked up as a
  // command inside the SDK package ("sh: @dashclaw/cli: not found").
  const forwarded = ['exec', '--yes', `--package=${CLI_PACKAGE}`, '--', CLI_BIN, ...argv];
  let npmCliPath = options.npmCliPath;
  if (!npmCliPath) {
    try {
      npmCliPath = resolveNpmCliPath({ execPath, npmExecPath: options.npmExecPath, exists: options.exists });
    } catch (err) {
      if (platform === 'win32') throw err;
      return { cmd: 'npm', args: forwarded };
    }
  }
  return { cmd: execPath, args: [npmCliPath, ...forwarded] };
}

/**
 * True when this file is the script Node was asked to run.
 *
 * `npx dashclaw` on Linux and macOS starts Node on the symlink
 * node_modules/.bin/dashclaw, while import.meta.url is always the real file.
 * Comparing the two as written is therefore false on every POSIX npx run, and
 * the shim used to exit 0 without doing anything. Both sides are resolved
 * through realpath first; Windows additionally compares without case, since
 * its launcher passes the real path with whatever casing the caller typed.
 */
export function isEntryScript({
  moduleUrl = import.meta.url,
  argv1 = process.argv[1],
  platform = process.platform,
  realpath = realpathSync,
} = {}) {
  if (!argv1) return false;
  const canonical = (p) => {
    let out = resolve(p);
    try {
      out = realpath(out);
    } catch {
      // Unreadable or already gone: compare the path as given.
    }
    return platform === 'win32' ? out.toLowerCase() : out;
  };
  return canonical(fileURLToPath(moduleUrl)) === canonical(argv1);
}

function main() {
  if (process.env[DEPTH_ENV]) {
    process.stderr.write(
      `dashclaw: the launcher started itself instead of ${CLI_PACKAGE}.\n`
      + `Run the CLI directly: npx ${CLI_PACKAGE} ${process.argv.slice(2).join(' ')}\n`,
    );
    process.exit(1);
  }
  let cmd;
  let args;
  try {
    ({ cmd, args } = shimSpawnArgs(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`dashclaw: ${err.message}\nYou can also run the CLI directly: npx ${CLI_PACKAGE} ${process.argv.slice(2).join(' ')}\n`);
    process.exit(1);
  }
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: false,
    env: { ...process.env, [DEPTH_ENV]: '1' },
  });
  if (res.error) {
    // Never fail silently: this is the first command a new user runs.
    process.stderr.write(
      `dashclaw: could not start npm to launch ${CLI_PACKAGE} (${res.error.code || res.error.message}).\n`
      + `Run it directly instead: npx ${CLI_PACKAGE} ${process.argv.slice(2).join(' ')}\n`,
    );
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

if (isEntryScript()) main();
