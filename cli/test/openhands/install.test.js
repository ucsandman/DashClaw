// cli/test/openhands/install.test.js

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildHooks, failClosed, install, uninstall } from '../../lib/openhands/install.js';
import { hookCommand, seamHooksDir } from '../../lib/seams/common.js';

let root;
let home;
let project;
let ctx;
const userFile = () => path.join(home, '.openhands', 'hooks.json');
const projectFile = () => path.join(project, '.openhands', 'hooks.json');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const mine = { matcher: 'terminal', hooks: [{ type: 'command', command: 'mine', timeout: 5 }] };
const base = () => ({ homeDir: home, env: {}, logger: { log() {} } });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-openhands-')));
  home = path.join(root, 'home');
  project = path.join(root, 'project');
  const hooksDir = seamHooksDir(home, 'openhands');
  const adaptersDir = path.join(hooksDir, 'adapters');
  fs.mkdirSync(adaptersDir, { recursive: true });
  fs.mkdirSync(project);
  ctx = {
    ...base(), hooksDir, adaptersDir, python: 'python3', agentId: 'openhands', approvalTimeout: 120, hookTimeoutSeconds: 180,
    adapterCommand: (script, extra = []) => hookCommand('python3', path.join(adaptersDir, script), ['--agent-id', 'openhands', ...extra]),
  };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('dashclaw install openhands', () => {
  it('writes the two events and nothing else', async () => {
    const { configPaths } = await install(ctx, { project });
    assert.deepEqual(configPaths, [userFile()]);
    const config = readJson(userFile());
    assert.deepEqual(Object.keys(config), ['hooks']);
    assert.deepEqual(Object.keys(config.hooks), ['PreToolUse', 'PostToolUse']);
    const [pre] = config.hooks.PreToolUse;
    assert.equal(pre.matcher, '*');
    assert.equal(pre.hooks[0].type, 'command');
    assert.match(pre.hooks[0].command, /dashclaw_pretool_openhands\.py/);
    assert.match(config.hooks.PostToolUse[0].hooks[0].command, /dashclaw_posttool_openhands\.py/);
    assert.equal(fs.existsSync(projectFile()), false);
  });

  it('registers whole seconds, well above the approval wait', () => {
    assert.equal(buildHooks(ctx).PreToolUse.hooks[0].timeout, 3600);
    assert.equal(buildHooks({ ...ctx, hookTimeoutSeconds: 7260 }).PreToolUse.hooks[0].timeout, 7320);
  });

  it('keeps other hooks, stays single on a re-install, and backs up once', async () => {
    write(userFile(), { hooks: { PreToolUse: [mine], Stop: [mine] } });
    const before = fs.readFileSync(userFile(), 'utf8');
    await install(ctx, { project });
    const first = readJson(userFile());
    await install(ctx, { project });
    assert.deepEqual(readJson(userFile()), first);
    assert.deepEqual(first.hooks.PreToolUse[0], mine);
    assert.equal(first.hooks.PreToolUse.length, 2);
    assert.deepEqual(first.hooks.Stop, [mine]);
    const backups = fs.readdirSync(path.dirname(userFile())).filter((f) => f.includes('dashclaw-bak'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(`${userFile()}.dashclaw-bak`, 'utf8'), before);
  });

  it('merges into the other spellings OpenHands accepts without giving an event twice', async () => {
    for (const value of [{ pre_tool_use: [mine] }, { PreToolUse: [mine] }, { hooks: { pre_tool_use: [mine] } }]) {
      write(userFile(), value);
      await install(ctx, { project });
      const { hooks } = readJson(userFile());
      assert.deepEqual(Object.keys(hooks), ['PreToolUse', 'PostToolUse']);
      assert.equal(hooks.PreToolUse.length, 2);
      assert.deepEqual(hooks.PreToolUse[0], mine);
    }
  });

  it('stops before any change when a file is one OpenHands would reject', async () => {
    const cases = ['{ broken', { hooks: { BeforeTool: [] } }, { hooks: [] }, { hooks: { PreToolUse: [], pre_tool_use: [] } }, { hooks: { Stop: {} } }];
    for (const value of cases) {
      write(projectFile(), value);
      const before = fs.readFileSync(projectFile(), 'utf8');
      await assert.rejects(install(ctx, { project }), (err) => err.message.includes(projectFile()));
      assert.equal(fs.readFileSync(projectFile(), 'utf8'), before);
      assert.equal(fs.existsSync(userFile()), false);
    }
  });

  it('adds the hook to a project file, which hides the user file in the CLI, and says so', async () => {
    write(projectFile(), { hooks: { PreToolUse: [mine] } });
    const { configPaths, notes } = await install(ctx, { project });
    assert.deepEqual(configPaths, [userFile(), projectFile()]);
    assert.deepEqual(readJson(projectFile()).hooks.PreToolUse[0], mine);
    assert.match(readJson(projectFile()).hooks.PreToolUse[1].hooks[0].command, /dashclaw_pretool_openhands/);
    assert.match(notes[0], /Do not commit/);
  });

  it('treats the home directory as the user level, not as a project', async () => {
    write(userFile(), { hooks: {} });
    assert.deepEqual((await install(ctx, { project: home })).configPaths, [userFile()]);
    assert.equal(readJson(userFile()).hooks.PreToolUse.length, 1);
  });

  it('also writes the file the agent server reads when OH_PERSISTENCE_DIR moves it', async () => {
    const moved = path.join(root, 'state');
    const { configPaths } = await install({ ...ctx, env: { OH_PERSISTENCE_DIR: moved } }, { project });
    assert.deepEqual(configPaths, [userFile(), path.join(moved, 'hooks.json')]);
    await uninstall(base(), { project });
    assert.equal(fs.existsSync(path.join(moved, 'hooks.json')), false);
  });

  it('puts --allow-subagents on the command, and a plain re-install takes it off', async () => {
    const command = () => readJson(userFile()).hooks.PreToolUse[0].hooks[0].command;
    const allowed = await install(ctx, { project, allowSubagents: true });
    assert.match(command(), / --allow-subagents /);
    assert.ok(allowed.notes.some((n) => n.includes('Sub agents are allowed')));
    const refused = await install(ctx, { project });
    assert.doesNotMatch(command(), /allow-subagents/);
    assert.ok(refused.notes.some((n) => n.includes('switched off')));
  });

  it('uninstall restores the user file and every project file it ever touched', async () => {
    const original = { hooks: { PreToolUse: [mine] } };
    write(userFile(), original);
    write(projectFile(), original);
    await install(ctx, { project });
    await install(ctx, { project: root });
    const { configPaths } = await uninstall(base(), { project: root });
    assert.deepEqual(configPaths.sort(), [userFile(), projectFile()].sort());
    assert.deepEqual(readJson(userFile()), original);
    assert.deepEqual(readJson(projectFile()), original);
  });

  it('uninstall removes a file the installer created, and touches nothing when not installed', async () => {
    await install(ctx, { project });
    await uninstall(base(), { project });
    assert.equal(fs.existsSync(userFile()), false);
    write(userFile(), { hooks: { PreToolUse: [mine] } });
    assert.deepEqual((await uninstall(base(), { project })).configPaths, []);
  });

  it('turns every hook failure into exit 2 with empty stdout', { skip: process.platform === 'win32' }, () => {
    const sh = (command) => spawnSync('sh', ['-c', failClosed(command, 'linux')], { encoding: 'utf8' });
    for (const command of ['no-such-python x.py', "sh -c 'exit 1'", "sh -c 'kill -9 $$'", "sh -c 'echo {}; exit 2'"]) {
      const result = sh(command);
      assert.equal(result.status, 2, command);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /DashClaw cancelled/);
    }
    assert.deepEqual([sh('true').status, sh('true').stderr], [0, '']);
  });

  it('uses cmd.exe syntax on Windows', () => {
    assert.match(failClosed('python "C:\\x.py" --agent-id openhands', 'win32'), /--agent-id openhands >NUL \|\| \(.*exit \/b 2\)$/);
  });
});
