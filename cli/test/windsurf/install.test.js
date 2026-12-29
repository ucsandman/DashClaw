// cli/test/windsurf/install.test.js
//
// The Windsurf seam installer against a temp home. No network, no real config.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { hookCommand } from '../../lib/seams/common.js';
import { blockOnFailure, configPaths, install, isOlder, parseDevinVersion, runtime, uninstall } from '../../lib/windsurf/install.js';

const logger = { log() {} };
const noDevin = () => ({ status: null, stdout: '' });

function makeCtx(overrides = {}) {
  const homeDir = overrides.homeDir ?? mkdtempSync(join(tmpdir(), 'dashclaw-windsurf-'));
  const adaptersDir = join(homeDir, '.dashclaw', 'windsurf-hooks', 'adapters');
  return {
    runtime, homeDir, env: {}, logger, python: 'python3', adaptersDir,
    hookTimeoutSeconds: 180, approvalTimeout: 120,
    adapterCommand: (script, extra = []) => hookCommand('python3', join(adaptersDir, script), ['--agent-id', 'windsurf', ...extra]),
    ...overrides,
  };
}
const linux = { platform: 'linux', versionProbe: noDevin };
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
function seed(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

describe('dashclaw install windsurf', () => {
  it('writes both hook files with a command that turns every failure into exit 2', async () => {
    const ctx = makeCtx();
    const paths = configPaths({ homeDir: ctx.homeDir, platform: 'linux' });
    const result = await install(ctx, linux);
    assert.deepEqual(result.configPaths, [paths.devin, paths.legacy]);
    assert.equal(paths.devin, join(ctx.homeDir, '.config', 'devin', 'config.json'));

    const { hooks } = read(paths.devin);
    assert.deepEqual(hooks.PreToolUse, [{
      matcher: '',
      hooks: [{
        type: 'command',
        command: `python3 -E -s "${join(ctx.adaptersDir, 'dashclaw_pretool_windsurf.py')}" --agent-id windsurf || exit 2`,
        timeout: 180,
        fail_closed: true,
      }],
    }]);
    assert.match(hooks.PostToolUse[0].hooks[0].command, /dashclaw_posttool_windsurf\.py" --agent-id windsurf$/);

    const legacy = read(paths.legacy).hooks;
    for (const event of ['pre_run_command', 'pre_write_code', 'pre_mcp_tool_use']) {
      assert.equal(legacy[event].length, 1);
      assert.match(legacy[event][0].command, /dashclaw_pretool_windsurf\.py" .* \|\| exit 2$/);
      assert.equal(legacy[event][0].fail_closed, true);
    }
    for (const event of ['post_run_command', 'post_write_code', 'post_mcp_tool_use']) {
      assert.match(legacy[event][0].command, /dashclaw_posttool_windsurf\.py/);
    }
  });

  it('keeps foreign settings and hooks, and a re-install leaves one set of entries', async () => {
    const ctx = makeCtx();
    const paths = configPaths({ homeDir: ctx.homeDir, platform: 'linux' });
    const foreign = { matcher: 'exec', hooks: [{ type: 'command', command: 'my-hook' }] };
    const devinBefore = { theme_mode: 'dark', hooks: { PreToolUse: [foreign], Stop: [] } };
    const legacyBefore = { hooks: { pre_run_command: [{ command: 'mine' }] } };
    seed(paths.devin, devinBefore);
    seed(paths.legacy, legacyBefore);
    await install(ctx, linux);
    const once = [read(paths.devin), read(paths.legacy)];
    await install(ctx, linux);
    assert.deepEqual([read(paths.devin), read(paths.legacy)], once);
    assert.equal(once[0].theme_mode, 'dark');
    assert.deepEqual(once[0].hooks.PreToolUse[0], foreign);
    assert.equal(once[0].hooks.PreToolUse.length, 2);
    assert.equal(once[1].hooks.pre_run_command.length, 2);
    // The backup is the operator's original, not our first write.
    assert.deepEqual(read(`${paths.devin}.dashclaw-bak`), devinBefore);

    const removed = await uninstall({ homeDir: ctx.homeDir, env: {}, logger }, { platform: 'linux' });
    assert.deepEqual(removed.configPaths, [paths.devin, paths.legacy]);
    assert.deepEqual(read(paths.devin), devinBefore);
    assert.deepEqual(read(paths.legacy), legacyBefore);
  });

  it('removes only our command from a group the operator extended', async () => {
    const ctx = makeCtx();
    const { devin } = configPaths({ homeDir: ctx.homeDir, platform: 'linux' });
    await install(ctx, linux);
    const config = read(devin);
    config.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'mine' });
    seed(devin, config);
    await uninstall({ homeDir: ctx.homeDir, env: {}, logger }, { platform: 'linux' });
    assert.deepEqual(read(devin), { hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'mine' }] }] } });
  });

  it('uninstall deletes files the installer created', async () => {
    const ctx = makeCtx();
    const paths = configPaths({ homeDir: ctx.homeDir, platform: 'linux' });
    await install(ctx, linux);
    await uninstall({ homeDir: ctx.homeDir, env: {}, logger }, { platform: 'linux' });
    assert.equal(existsSync(paths.devin), false);
    assert.equal(existsSync(paths.legacy), false);
    assert.deepEqual(await uninstall({ homeDir: ctx.homeDir, env: {}, logger }, { platform: 'linux' }), { configPaths: [] });
  });

  it('aborts on a file it cannot parse, names it, and writes nothing', async () => {
    for (const broken of ['devin', 'legacy']) {
      const ctx = makeCtx();
      const paths = configPaths({ homeDir: ctx.homeDir, platform: 'linux' });
      seed(paths[broken], '{ // a comment\n "hooks": {}');
      await assert.rejects(install(ctx, linux), (err) => err.message.includes(paths[broken]));
      assert.equal(readFileSync(paths[broken], 'utf8'), '{ // a comment\n "hooks": {}');
      assert.equal(existsSync(paths[broken === 'devin' ? 'legacy' : 'devin']), false);
    }
  });

  it('aborts on a hooks value of the wrong shape', async () => {
    const ctx = makeCtx();
    const { devin } = configPaths({ homeDir: ctx.homeDir, platform: 'linux' });
    seed(devin, { hooks: { PreToolUse: {} } });
    await assert.rejects(install(ctx, linux), /hooks\.PreToolUse/);
  });

  it('honours XDG_CONFIG_HOME, and APPDATA on Windows', () => {
    const base = { homeDir: '/h' };
    assert.equal(configPaths({ ...base, env: { XDG_CONFIG_HOME: '/x' }, platform: 'linux' }).devin, join('/x', 'devin', 'config.json'));
    assert.equal(configPaths({ ...base, env: { XDG_CONFIG_HOME: 'relative' }, platform: 'linux' }).devin, join('/h', '.config', 'devin', 'config.json'));
    assert.equal(configPaths({ ...base, env: { APPDATA: '/roam' }, platform: 'win32' }).devin, join('/roam', 'devin', 'config.json'));
  });

  it('writes PowerShell commands on Windows', async () => {
    const ctx = makeCtx();
    const paths = configPaths({ homeDir: ctx.homeDir, platform: 'win32' });
    const result = await install(ctx, { platform: 'win32', versionProbe: noDevin });
    const hook = read(paths.devin).hooks.PreToolUse[0].hooks[0];
    assert.equal(hook.shell, 'powershell');
    assert.match(hook.command, /; if \(\$LASTEXITCODE -ne 0\) \{ exit 2 \}$/);
    const legacy = read(paths.legacy).hooks.pre_run_command[0];
    assert.equal(legacy.powershell, legacy.command);
    assert.ok(result.notes.some((n) => n.includes('Windows')));
  });

  it('warns about a Devin CLI too old for fail_closed', async () => {
    const at = (stdout) => ({ platform: 'linux', versionProbe: () => ({ status: 0, stdout }) });
    const old = await install(makeCtx(), at('devin 3000.10.1 (0123456789ab)\n'));
    assert.ok(old.notes.some((n) => n.includes('3000.10.1')));
    const current = await install(makeCtx(), at('devin 3000.18.13 (ff4183aacc5a)\n'));
    assert.ok(!current.notes.some((n) => n.includes('fail_closed')));
    assert.deepEqual(parseDevinVersion('devin 3000.18.13 (ff4183aacc5a)'), [3000, 18, 13]);
    assert.equal(parseDevinVersion('nope'), null);
    assert.equal(isOlder([3000, 11, 205], [3000, 11, 205]), false);
  });

  it('the POSIX wrapper exits 2 for a crash, a signal and a missing program', { skip: process.platform === 'win32' }, () => {
    const code = (command) => spawnSync('sh', ['-c', blockOnFailure(command, 'linux')], { stdio: 'ignore' }).status;
    assert.equal(code('true'), 0);
    assert.equal(code('false'), 2);
    assert.equal(code('/nonexistent/python x'), 2);
    assert.equal(code("sh -c 'kill -9 $$'"), 2);
  });
});
