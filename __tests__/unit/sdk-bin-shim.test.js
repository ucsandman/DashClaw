import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { findNpmCliPath, isShimEntry, shimChildEnv, shimSpawnArgs } from '../../sdk/bin/dashclaw-shim.js';

const SHIM_FILE = resolve(__dirname, '../../sdk/bin/dashclaw-shim.js');

const TEST_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const TEST_NPM_CLI = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';

const FORWARD_PREFIX = ['exec', '--yes', '--', '@dashclaw/cli'];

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
  copyFileSync(SHIM_FILE, shim);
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
      args: [TEST_NPM_CLI, 'exec', '--yes', '--', '@dashclaw/cli', 'up', '--yes'],
    });
  });
  it('forwards empty argv (bare npx dashclaw shows the CLI help)', () => {
    expect(shimSpawnArgs([], { execPath: TEST_NODE, npmCliPath: TEST_NPM_CLI })).toEqual({
      cmd: TEST_NODE,
      args: [TEST_NPM_CLI, 'exec', '--yes', '--', '@dashclaw/cli'],
    });
  });

  it.runIf(process.platform === 'win32')('passes metacharacters literally through the real child-process boundary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashclaw-shim-'));
    try {
      const probe = join(dir, 'npm-cli-probe.cjs');
      writeFileSync(probe, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
      const forwarded = ['safe&echo injected', 'pipe|value', '%PATH%', '(group)', '"quoted value"'];
      const { cmd, args } = shimSpawnArgs(forwarded, {
        execPath: process.execPath,
        npmCliPath: probe,
      });
      const result = spawnSync(cmd, args, { encoding: 'utf8', shell: false });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual([
        'exec', '--yes', '--', '@dashclaw/cli', ...forwarded,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Regression: dashclaw@5.40.4 compared process.argv[1] with the shim's own
  // path as plain strings. npm and npx on Linux and macOS start a bin through
  // a symlink in node_modules/.bin, so the two never matched and
  // `npx dashclaw up` exited 0 with no output and installed nothing.
  describe('entry check', () => {
    it('is the entry when started by its real path', () => {
      expect(isShimEntry({ shimUrl: pathToFileURL(SHIM_FILE).href, entry: SHIM_FILE })).toBe(true);
    });

    it('is not the entry when another script is running', () => {
      expect(isShimEntry({ shimUrl: pathToFileURL(SHIM_FILE).href, entry: __filename })).toBe(false);
      expect(isShimEntry({ shimUrl: pathToFileURL(SHIM_FILE).href, entry: undefined })).toBe(false);
    });

    it.runIf(process.platform !== 'win32')('is the entry when started through a .bin style symlink', () => {
      const dir = mkdtempSync(join(tmpdir(), 'dashclaw-shim-bin-'));
      try {
        const link = join(dir, 'dashclaw');
        symlinkSync(SHIM_FILE, link);
        expect(isShimEntry({ shimUrl: pathToFileURL(SHIM_FILE).href, entry: link })).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.runIf(process.platform !== 'win32')('forwards when node runs the symlink, as npx does', () => {
      const dir = mkdtempSync(join(tmpdir(), 'dashclaw-shim-run-'));
      try {
        const link = join(dir, 'dashclaw');
        symlinkSync(SHIM_FILE, link);
        // npm_execpath must end in npm-cli.js for the shim to accept it, so
        // the probe borrows that name and prints what the shim handed it.
        const probe = join(dir, 'npm-cli.js');
        writeFileSync(probe, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
        const result = spawnSync(process.execPath, [link, 'up', '--yes'], {
          encoding: 'utf8',
          env: { ...process.env, npm_execpath: probe },
        });
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual(['exec', '--yes', '--', '@dashclaw/cli', 'up', '--yes']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // Regression, found with the entry check fixed: the shim only looked for
  // npm-cli.js beside node (the Windows layout), so on Linux and macOS it
  // threw before forwarding.
  describe('locating npm', () => {
    it('finds npm-cli.js in the Linux and macOS layout', () => {
      const dir = mkdtempSync(join(tmpdir(), 'dashclaw-shim-npm-'));
      try {
        mkdirSync(join(dir, 'bin'), { recursive: true });
        mkdirSync(join(dir, 'lib/node_modules/npm/bin'), { recursive: true });
        const cli = join(dir, 'lib/node_modules/npm/bin/npm-cli.js');
        writeFileSync(cli, '');
        expect(findNpmCliPath({ execPath: join(dir, 'bin/node'), npmExecPath: '' })).toBe(cli);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('uses the sibling npm-cli.js when npm_execpath points at npx-cli.js', () => {
      const dir = mkdtempSync(join(tmpdir(), 'dashclaw-shim-npx-'));
      try {
        const cli = join(dir, 'npm-cli.js');
        writeFileSync(cli, '');
        writeFileSync(join(dir, 'npx-cli.js'), '');
        expect(findNpmCliPath({ execPath: join(dir, 'nowhere/node'), npmExecPath: join(dir, 'npx-cli.js') })).toBe(cli);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('falls back to npm on PATH outside Windows, and still fails loudly on Windows', () => {
      const nowhere = join(tmpdir(), 'dashclaw-shim-missing', 'bin', 'node');
      expect(shimSpawnArgs(['up'], { execPath: nowhere, npmExecPath: '', platform: 'linux' })).toEqual({
        cmd: 'npm',
        args: ['exec', '--yes', '--', '@dashclaw/cli', 'up'],
      });
      expect(() => shimSpawnArgs(['up'], { execPath: nowhere, npmExecPath: '', platform: 'win32' })).toThrow(
        /Unable to locate npm-cli\.js/,
      );
    });
  });

  describe('child environment', () => {
    it('drops the outer npm flags that would redirect the inner npm exec', () => {
      const env = shimChildEnv({
        PATH: '/usr/bin',
        npm_config_yes: 'true',
        npm_config_package: 'dashclaw',
        npm_config_call: 'dashclaw up',
        NPM_CONFIG_PACKAGE: 'dashclaw',
      });
      expect(env).toEqual({ PATH: '/usr/bin', npm_config_yes: 'true' });
    });
  });
});

// The whole launcher, started the way npx starts it from an installed package.
describe('sdk bin shim: as an installed package', () => {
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
