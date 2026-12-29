import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { findNpmCliPath, isShimEntry, shimChildEnv, shimSpawnArgs } from '../../sdk/bin/dashclaw-shim.js';

const SHIM_FILE = resolve(__dirname, '../../sdk/bin/dashclaw-shim.js');

const TEST_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const TEST_NPM_CLI = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';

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
