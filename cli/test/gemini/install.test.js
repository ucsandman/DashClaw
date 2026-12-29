// cli/test/gemini/install.test.js

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildHooks, failClosed, install, uninstall } from '../../lib/gemini/install.js';
import { hookCommand, seamHooksDir } from '../../lib/seams/common.js';

const ADAPTERS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'hooks', 'adapters');
const logger = { log() {}, warn() {}, error() {} };

let home;
let ctx;
let calls;
const settingsPath = () => path.join(home, '.gemini', 'settings.json');
const extensionDir = () => path.join(home, '.gemini', 'extensions', 'dashclaw');
const extensionHooks = () => path.join(extensionDir(), 'hooks', 'hooks.json');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeSettings = (value) => {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), typeof value === 'string' ? value : JSON.stringify(value));
};

/** Behaves like the real program where the installer depends on it. */
function gemini(_cmd, rawArgs, options) {
  const args = rawArgs.map((a) => a.replace(/^"|"$/g, ''));
  calls.push({ args, options });
  if (args[0] === '--version') return { status: 0, stdout: '0.74.1\n', stderr: '' };
  if (args[1] === 'uninstall') {
    fs.rmSync(extensionDir(), { recursive: true, force: true });
    return { status: 0, stdout: '', stderr: '' };
  }
  if (fs.existsSync(extensionDir())) return { status: 1, stdout: '', stderr: 'is already installed. Please uninstall it first.' };
  fs.cpSync(args[2], extensionDir(), { recursive: true });
  return { status: 0, stdout: '', stderr: '' };
}
const missing = () => ({ error: new Error('spawnSync gemini ENOENT'), status: null });
const refuses = (cmd, args, options) => (args.some((a) => a.includes('install')) && !args.some((a) => a.includes('uninstall'))
  ? { status: 1, stdout: '', stderr: 'not allowed by security.allowedExtensions' } : gemini(cmd, args, options));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-gemini-'));
  calls = [];
  const hooksDir = seamHooksDir(home, 'gemini');
  const adaptersDir = path.join(hooksDir, 'adapters');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.cpSync(path.join(ADAPTERS, 'gemini'), path.join(adaptersDir, 'gemini'), { recursive: true });
  ctx = {
    homeDir: home, env: {}, logger, hooksDir, adaptersDir, python: 'python3', agentId: 'gemini',
    hookEnvPath: path.join(hooksDir, '.env'), approvalTimeout: 120, hookTimeoutSeconds: 180,
    adapterCommand: (script, extra = []) => hookCommand('python3', path.join(adaptersDir, script), ['--agent-id', 'gemini', ...extra]),
  };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('dashclaw install gemini', () => {
  it('installs the extension and leaves settings.json alone', async () => {
    const result = await install(ctx, { geminiSpawn: gemini });
    assert.deepEqual(result.configPaths, [extensionHooks()]);
    assert.equal(fs.existsSync(settingsPath()), false);
    const { hooks } = readJson(extensionHooks());
    const pre = hooks.BeforeTool[0];
    assert.equal(pre.matcher, '*');
    assert.match(pre.hooks[0].command, /dashclaw_pretool_gemini\.py/);
    assert.match(pre.hooks[0].command, /exit 2/);
    assert.match(hooks.AfterTool[0].hooks[0].command, /dashclaw_posttool_gemini\.py/);
    assert.equal(readJson(path.join(extensionDir(), 'gemini-extension.json')).name, 'dashclaw');
  });

  it('grants folder trust to the one process only, from the staging directory', async () => {
    await install(ctx, { geminiSpawn: gemini });
    const call = calls.find((c) => c.args[1] === 'install');
    assert.equal(call.args[3], '--consent');
    assert.equal(call.options.env.GEMINI_CLI_TRUST_WORKSPACE, 'true');
    assert.equal(call.options.env.HOME, home);
    assert.equal(call.options.cwd, call.args[2]);
  });

  it('writes timeouts in milliseconds, above the approval wait and below the overflow', () => {
    assert.equal(buildHooks(ctx).BeforeTool[0].hooks[0].timeout, 3_600_000);
    const long = buildHooks({ ...ctx, approvalTimeout: 7200, hookTimeoutSeconds: 7260 }).BeforeTool[0].hooks[0].timeout;
    assert.equal(long, 7_320_000);
    assert.ok(long < 2 ** 31 - 1);
  });

  it('replaces the extension on a second install', async () => {
    await install(ctx, { geminiSpawn: gemini });
    const other = { ...ctx, adapterCommand: (s) => hookCommand('python3', path.join(ctx.adaptersDir, s), ['--agent-id', 'second']) };
    await install(other, { geminiSpawn: gemini });
    const { hooks } = readJson(extensionHooks());
    assert.equal(hooks.BeforeTool.length, 1);
    assert.match(hooks.BeforeTool[0].hooks[0].command, /--agent-id second/);
  });

  for (const [name, spawn, text] of [['is missing', missing, /not found on PATH/], ['refuses', refuses, /allowedExtensions/]]) {
    it(`falls back to settings.json with a note when the program ${name}`, async () => {
      const mine = { matcher: 'write_file', hooks: [{ type: 'command', command: 'mine' }] };
      writeSettings({ ui: { theme: 'x' }, hooks: { BeforeTool: [mine] } });
      const before = fs.readFileSync(settingsPath(), 'utf8');
      const first = await install(ctx, { geminiSpawn: spawn });
      await install(ctx, { geminiSpawn: spawn });
      assert.match(first.notes[0], text);
      assert.match(first.notes[0], /not trusted/);
      const settings = readJson(settingsPath());
      assert.equal(settings.ui.theme, 'x');
      assert.equal(settings.hooks.BeforeTool.length, 2);
      assert.deepEqual(settings.hooks.BeforeTool[0], mine);
      assert.equal(settings.hooks.AfterTool.length, 1);
      const backups = fs.readdirSync(path.dirname(settingsPath())).filter((f) => f.includes('dashclaw-bak'));
      assert.equal(backups.length, 1);
      assert.equal(fs.readFileSync(path.join(path.dirname(settingsPath()), backups[0]), 'utf8'), before);
    });
  }

  it('moves from settings.json to the extension without leaving two hooks', async () => {
    await install(ctx, { geminiSpawn: missing });
    await install(ctx, { geminiSpawn: gemini });
    assert.equal(readJson(settingsPath()).hooks, undefined);
    assert.ok(fs.existsSync(extensionHooks()));
  });

  it('re-enables our hook when it was disabled, and keeps other names', async () => {
    writeSettings({ hooksConfig: { disabled: ['dashclaw-pretool', 'other'] } });
    await install(ctx, { geminiSpawn: gemini });
    assert.deepEqual(readJson(settingsPath()).hooksConfig.disabled, ['other']);
  });

  it('stops when hooks are switched off or settings.json is not valid JSON', async () => {
    writeSettings({ hooksConfig: { enabled: false } });
    await assert.rejects(install(ctx, { geminiSpawn: gemini }), /hooksConfig\.enabled/);
    writeSettings('{ broken');
    await assert.rejects(install(ctx, { geminiSpawn: gemini }), /settings\.json/);
    assert.equal(fs.readFileSync(settingsPath(), 'utf8'), '{ broken');
    assert.equal(calls.length, 0);
  });

  it('uninstall removes both forms and keeps the operator hooks', async () => {
    const original = { hooks: { BeforeTool: [{ matcher: '*', hooks: [{ type: 'command', command: 'mine' }] }] } };
    writeSettings(original);
    await install(ctx, { geminiSpawn: missing });
    gemini('gemini', ['extensions', 'install', path.join(ctx.hooksDir, 'gemini-extension'), '--consent'], {});
    const { configPaths } = await uninstall({ homeDir: home, env: {}, logger }, { geminiSpawn: gemini });
    assert.equal(configPaths.length, 2);
    assert.equal(fs.existsSync(extensionDir()), false);
    assert.deepEqual(readJson(settingsPath()), original);
  });

  it('uninstall deletes the extension files when the program is gone', async () => {
    await install(ctx, { geminiSpawn: gemini });
    await uninstall({ homeDir: home, env: {}, logger }, { geminiSpawn: missing });
    assert.equal(fs.existsSync(extensionDir()), false);
  });

  it('uninstall leaves a foreign extension of the same name alone', async () => {
    fs.mkdirSync(path.dirname(extensionHooks()), { recursive: true });
    fs.writeFileSync(extensionHooks(), '{"hooks":{}}');
    assert.deepEqual((await uninstall({ homeDir: home, env: {}, logger }, { geminiSpawn: gemini })).configPaths, []);
    assert.ok(fs.existsSync(extensionHooks()));
  });

  it('turns a hook that cannot start into exit 2 with text, and passes success through', { skip: process.platform === 'win32' }, () => {
    const bash = (command) => spawnSync('bash', ['-c', failClosed(command, 'linux')], { encoding: 'utf8' });
    for (const command of ['no-such-python x.py', 'exit_1() { return 1; }; exit_1', "sh -c 'kill -9 $$'"]) {
      const result = bash(command);
      assert.equal(result.status, 2);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /DashClaw hook could not run/);
    }
    assert.equal(bash('true').status, 0);
  });

  it('uses PowerShell syntax on Windows', () => {
    const command = failClosed('python "C:\\x.py" --agent-id gemini', 'win32');
    assert.match(command, /--agent-id gemini ; if \(\$LASTEXITCODE -ne 0\)/);
    assert.doesNotMatch(command, /\|\|/);
  });
});
