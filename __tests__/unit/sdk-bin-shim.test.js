import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  isEntryScript,
  npmCliCandidates,
  resolveNpmCliPath,
  shimSpawnArgs,
} from '../../sdk/bin/dashclaw-shim.js';

const TEST_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const TEST_NPM_CLI = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
const SHIM_SOURCE = fileURLToPath(new URL('../../sdk/bin/dashclaw-shim.js', import.meta.url));
const FORWARD_PREFIX = ['exec', '--yes', '--package=@dashclaw/cli', '--', 'dashclaw'];

// A stand-in for npm-cli.js that prints the argv it was given.
const PROBE = 'process.stdout.write(JSON.stringify(process.argv.slice(2)))';

/**
 * Lays out what `npx dashclaw` creates: the package under node_modules/dashclaw
 * and (on POSIX) the launcher symlink node_modules/.bin/dashclaw.
 */
function installLayout({ withSymlink }) {
  const dir = mkdtempSync(join(tmpdir(), 'dashclaw-shim-'));
  const binDir = join(dir, 'node_modules', 'dashclaw', 'bin');
  mkdirSync(binDir, { recursive: true });
  // The shim is an ES module by package.json "type", so the copy needs one too.
  writeFileSync(join(dir, 'node_modules', 'dashclaw', 'package.json'), '{"type":"module"}');
  const shim = join(binDir, 'dashclaw-shim.js');
  copyFileSync(SHIM_SOURCE, shim);
  const probe = join(dir, 'npm-cli.js');
  writeFileSync(probe, PROBE);
  let entry = shim;
  if (withSymlink) {
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
    entry = join(dir, 'node_modules', '.bin', 'dashclaw');
    symlinkSync('../dashclaw/bin/dashclaw-shim.js', entry);
  }
  return { dir, shim, entry, probe };
}

function runEntry(entry, probe, argv, extraEnv = {}) {
  const env = { ...process.env, npm_execpath: probe, ...extraEnv };
  if (!('DASHCLAW_SHIM_DEPTH' in extraEnv)) delete env.DASHCLAW_SHIM_DEPTH;
  return spawnSync(process.execPath, [entry, ...argv], { encoding: 'utf8', shell: false, env });
}

describe('sdk bin shim', () => {
  it('forwards argv to @dashclaw/cli via npm exec', () => {
    expect(shimSpawnArgs(['up', '--yes'], { execPath: TEST_NODE, npmCliPath: TEST_NPM_CLI })).toEqual({
      cmd: TEST_NODE,
      args: [TEST_NPM_CLI, ...FORWARD_PREFIX, 'up', '--yes'],
    });
  });
  it('forwards empty argv (bare npx dashclaw shows the CLI help)', () => {
    expect(shimSpawnArgs([], { execPath: TEST_NODE, npmCliPath: TEST_NPM_CLI })).toEqual({
      cmd: TEST_NODE,
      args: [TEST_NPM_CLI, ...FORWARD_PREFIX],
    });
  });

  it.runIf(process.platform === 'win32')('passes metacharacters literally through the real child-process boundary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashclaw-shim-'));
    try {
      const probe = join(dir, 'npm-cli-probe.cjs');
      writeFileSync(probe, PROBE);
      const forwarded = ['safe&echo injected', 'pipe|value', '%PATH%', '(group)', '"quoted value"'];
      const { cmd, args } = shimSpawnArgs(forwarded, {
        execPath: process.execPath,
        npmCliPath: probe,
      });
      const result = spawnSync(cmd, args, { encoding: 'utf8', shell: false });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual([...FORWARD_PREFIX, ...forwarded]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The regression this file exists for: `npx dashclaw up` printed nothing and
// exited 0 on Linux and macOS, because npx starts Node on the .bin symlink and
// the shim compared that path, unresolved, with its own real path.
describe('sdk bin shim: entry detection', () => {
  it('recognises itself when Node was started on a symlink to it', () => {
    const real = '/opt/app/node_modules/dashclaw/bin/dashclaw-shim.js';
    const link = '/opt/app/node_modules/.bin/dashclaw';
    // resolve() keeps the test portable: on a Windows host both gain a drive letter.
    const realpath = (p) => (p === resolve(link) ? resolve(real) : p);
    const moduleUrl = pathToFileURL(real).href;
    expect(isEntryScript({ moduleUrl, argv1: link, platform: 'linux', realpath })).toBe(true);
    expect(isEntryScript({ moduleUrl, argv1: link, platform: 'darwin', realpath })).toBe(true);
    // Without resolving the link the two paths differ, which was the bug.
    expect(isEntryScript({ moduleUrl, argv1: link, platform: 'linux', realpath: (p) => p })).toBe(false);
  });

  it('recognises itself when started on its own path', () => {
    expect(isEntryScript({ moduleUrl: pathToFileURL(SHIM_SOURCE).href, argv1: SHIM_SOURCE })).toBe(true);
  });

  it('ignores letter case on Windows only', () => {
    const real = '/opt/app/Bin/Shim.js';
    const argv1 = real.toLowerCase();
    const realpath = (p) => p;
    const moduleUrl = pathToFileURL(real).href;
    expect(isEntryScript({ moduleUrl, argv1, platform: 'win32', realpath })).toBe(true);
    expect(isEntryScript({ moduleUrl, argv1, platform: 'linux', realpath })).toBe(false);
  });

  it('stays quiet when imported by another script', () => {
    expect(isEntryScript({ moduleUrl: pathToFileURL(SHIM_SOURCE).href, argv1: join(tmpdir(), 'other.js') })).toBe(false);
    expect(isEntryScript({ moduleUrl: pathToFileURL(SHIM_SOURCE).href, argv1: undefined })).toBe(false);
  });

  it('still answers when realpath throws', () => {
    const realpath = () => {
      throw new Error('ENOENT');
    };
    expect(isEntryScript({ moduleUrl: pathToFileURL(SHIM_SOURCE).href, argv1: SHIM_SOURCE, realpath })).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('forwards when launched through node_modules/.bin, as npx does', () => {
    const { dir, entry, probe } = installLayout({ withSymlink: true });
    try {
      const result = runEntry(entry, probe, ['up', '--yes', '--no-browser']);
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      // An empty stdout here is the original bug.
      expect(result.stdout).not.toBe('');
      expect(JSON.parse(result.stdout)).toEqual([...FORWARD_PREFIX, 'up', '--yes', '--no-browser']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards when launched on the real file, as the Windows launcher does', () => {
    const { dir, entry, probe } = installLayout({ withSymlink: false });
    try {
      const result = runEntry(entry, probe, ['doctor']);
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([...FORWARD_PREFIX, 'doctor']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to relaunch itself instead of looping', () => {
    const { dir, entry, probe } = installLayout({ withSymlink: false });
    try {
      const result = runEntry(entry, probe, ['up'], { DASHCLAW_SHIM_DEPTH: '1' });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(/npx @dashclaw\/cli up/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks the child so a relaunch can be detected', () => {
    const { dir, entry, probe } = installLayout({ withSymlink: false });
    try {
      writeFileSync(probe, 'process.stdout.write(String(process.env.DASHCLAW_SHIM_DEPTH))');
      expect(runEntry(entry, probe, ['up']).stdout).toBe('1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes the exit code of the CLI back to the caller', () => {
    const { dir, entry, probe } = installLayout({ withSymlink: false });
    try {
      writeFileSync(probe, 'process.exit(7)');
      expect(runEntry(entry, probe, ['up']).status).toBe(7);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sdk bin shim: finding npm', () => {
  const POSIX_NODE = '/usr/local/bin/node';
  const POSIX_NPM_CLI = '/usr/local/lib/node_modules/npm/bin/npm-cli.js';

  it('uses npm_execpath when npm exec set it to npm-cli.js', () => {
    const only = (wanted) => (p) => p === wanted;
    expect(resolveNpmCliPath({ execPath: POSIX_NODE, npmExecPath: POSIX_NPM_CLI, exists: only(POSIX_NPM_CLI) })).toBe(POSIX_NPM_CLI);
  });

  it('finds npm-cli.js beside npx-cli.js, which is what npx sets', () => {
    // Homebrew keeps npm outside the prefix layout, so this is the only route there.
    const npx = '/opt/homebrew/lib/node_modules/npm/bin/npx-cli.js';
    const npm = '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js';
    expect(npmCliCandidates({ execPath: '/opt/homebrew/Cellar/node/24.1.0/bin/node', npmExecPath: npx })[0]).toBe(npm);
    expect(resolveNpmCliPath({
      execPath: '/opt/homebrew/Cellar/node/24.1.0/bin/node',
      npmExecPath: npx,
      exists: (p) => p === npm,
    })).toBe(npm);
  });

  it('reads a Windows npm_execpath on any host', () => {
    const npx = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js';
    expect(npmCliCandidates({ execPath: TEST_NODE, npmExecPath: npx })[0]).toBe(
      'C:\\Program Files\\nodejs\\node_modules\\npm\\bin/npm-cli.js',
    );
  });

  it.skipIf(process.platform === 'win32')('falls back to the POSIX prefix layout with no npm_execpath', () => {
    expect(resolveNpmCliPath({ execPath: POSIX_NODE, npmExecPath: '', exists: (p) => p === POSIX_NPM_CLI })).toBe(POSIX_NPM_CLI);
  });

  it('ignores an npm_execpath that belongs to another package manager', () => {
    const candidates = npmCliCandidates({ execPath: POSIX_NODE, npmExecPath: '/home/u/.local/share/pnpm/pnpm.cjs' });
    expect(candidates.some((p) => p.includes('pnpm'))).toBe(false);
  });

  it('spawns plain npm on POSIX when npm-cli.js cannot be found', () => {
    expect(shimSpawnArgs(['up'], { execPath: POSIX_NODE, npmExecPath: '', platform: 'linux', exists: () => false })).toEqual({
      cmd: 'npm',
      args: [...FORWARD_PREFIX, 'up'],
    });
  });

  it('refuses to guess on Windows, where npm is a .cmd that needs a shell', () => {
    expect(() => shimSpawnArgs(['up'], { execPath: TEST_NODE, npmExecPath: '', platform: 'win32', exists: () => false }))
      .toThrow(/Unable to locate npm-cli\.js/);
  });
});
