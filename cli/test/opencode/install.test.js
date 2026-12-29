// cli/test/opencode/install.test.js
//
// `dashclaw install opencode`: the files it writes, and the plugin shim itself
// run in Node against a fake adapter. Everything lives in a temp home.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { PYTHON, fakeAdapter, poisonedModules } from '../seams/testkit.js';
import { install, uninstall, renderPlugin, opencodeConfigDir, HEARTBEAT_FILE } from '../../lib/opencode/install.js';

const TEMPLATE = fileURLToPath(new URL('../../../hooks/adapters/opencode/dashclaw.ts', import.meta.url));

function setup() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-opencode-'));
  const hooksDir = path.join(homeDir, '.dashclaw', 'opencode-hooks');
  const adaptersDir = path.join(hooksDir, 'adapters');
  fs.mkdirSync(path.join(adaptersDir, 'opencode'), { recursive: true });
  fs.copyFileSync(TEMPLATE, path.join(adaptersDir, 'opencode', 'dashclaw.ts'));
  const ctx = { homeDir, env: {}, hooksDir, adaptersDir, python: 'C:\\Py 3\\python.exe', agentId: 'opencode', logger: { log() {} } };
  const configDir = path.join(homeDir, '.config', 'opencode');
  return { ctx, configDir, plugin: path.join(configDir, 'plugins', 'dashclaw.ts'), config: path.join(configDir, 'opencode.json') };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
function writeConfig(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

describe('install opencode', () => {
  it('writes the plugin with absolute paths and leaves opencode.json alone', async () => {
    const t = setup();
    writeConfig(t.config, { model: 'x/y' });
    const before = fs.readFileSync(t.config, 'utf8');
    const result = await install(t.ctx);
    const text = fs.readFileSync(t.plugin, 'utf8');
    assert.deepEqual(result.configPaths, [t.plugin]);
    assert.ok(text.includes(`const PYTHON = ${JSON.stringify('C:\\Py 3\\python.exe')}`));
    assert.ok(text.includes(`const HOOKS_DIR = ${JSON.stringify(t.ctx.hooksDir)}`));
    assert.ok(!text.includes('__DASHCLAW_'));
    assert.equal(fs.readFileSync(t.config, 'utf8'), before);
    assert.ok(result.notes.some((n) => n.includes(HEARTBEAT_FILE)));
  });

  it('is idempotent and drops a stale heartbeat', async () => {
    const t = setup();
    await install(t.ctx);
    const first = fs.readFileSync(t.plugin, 'utf8');
    fs.writeFileSync(path.join(t.ctx.hooksDir, HEARTBEAT_FILE), '{}');
    await install(t.ctx);
    assert.equal(fs.readFileSync(t.plugin, 'utf8'), first);
    assert.deepEqual(fs.readdirSync(path.dirname(t.plugin)), ['dashclaw.ts']);
    assert.ok(!fs.existsSync(path.join(t.ctx.hooksDir, HEARTBEAT_FILE)));
  });

  it('honours XDG_CONFIG_HOME', () => {
    assert.equal(opencodeConfigDir('/h', { XDG_CONFIG_HOME: '/x' }), path.join('/x', 'opencode'));
  });

  it('does not overwrite a plugin of the same name it did not write', async () => {
    const t = setup();
    writeConfig(t.plugin, 'export default 1');
    await assert.rejects(install(t.ctx), /was not written by DashClaw/);
    await uninstall({ homeDir: t.ctx.homeDir, env: {} });
    assert.ok(fs.existsSync(t.plugin));
  });

  it('refuses a template it does not know', () => {
    assert.throws(() => renderPlugin('const x = 1', { python: 'p', hooksDir: 'h', agentId: 'a' }), /missing __DASHCLAW_PYTHON__/);
  });
});

describe('strict mode', () => {
  it('adds one deny rule last, keeps the operator rules, and uninstall restores them', async () => {
    const t = setup();
    const original = { model: 'x/y', permission: { bash: { 'git *': 'allow' }, edit: 'ask' }, mcp: { a: { type: 'local' } } };
    writeConfig(t.config, original);
    await install(t.ctx, { strict: true });
    await install(t.ctx, { strict: true });
    assert.deepEqual(Object.keys(readJson(t.config).permission), ['bash', 'edit', '**']);
    assert.equal(readJson(t.config).permission['**'], 'deny');
    assert.deepEqual(readJson(`${t.config}.dashclaw-bak`), original);
    await uninstall({ homeDir: t.ctx.homeDir, env: {} });
    assert.deepEqual(readJson(t.config), original);
    assert.ok(!fs.existsSync(t.plugin));
  });

  it('restores a permission written as a bare string, and an absent one', async () => {
    for (const original of [{ permission: 'ask' }, {}]) {
      const t = setup();
      writeConfig(t.config, original);
      await install(t.ctx, { strict: true });
      await uninstall({ homeDir: t.ctx.homeDir, env: {} });
      assert.deepEqual(readJson(t.config), original);
    }
  });

  it('a later install without the flag keeps strict mode on', async () => {
    const t = setup();
    await install(t.ctx, { strict: true });
    await install(t.ctx);
    assert.equal(readJson(t.config).permission['**'], 'deny');
  });

  it('writes to opencode.jsonc when there is one, because opencode lets it win', async () => {
    const t = setup();
    writeConfig(t.config, {});
    writeConfig(`${t.config}c`, {});
    await install(t.ctx, { strict: true });
    assert.equal(readJson(`${t.config}c`).permission['**'], 'deny');
  });

  it('aborts on a config it cannot parse, names it, and does not touch it', async () => {
    const t = setup();
    const text = '{ // comment\n "model": "x/y" }';
    writeConfig(t.config, text);
    await assert.rejects(install(t.ctx, { strict: true }), (err) => err.message.includes(t.config));
    assert.equal(fs.readFileSync(t.config, 'utf8'), text);
  });

  it('uninstall keeps the plugin when the deny rule cannot be removed', async () => {
    const t = setup();
    await install(t.ctx, { strict: true });
    fs.writeFileSync(t.config, '{ // hand edited\n "permission": { "**": "deny" } }');
    await assert.rejects(uninstall({ homeDir: t.ctx.homeDir, env: {} }), /not valid JSON/);
    assert.ok(fs.existsSync(t.plugin));
  });
});

async function loadShim(adapterSource, { python = PYTHON, env = '' } = {}) {
  const t = setup();
  const log = path.join(t.ctx.hooksDir, 'log');
  const read = `const fs=require('fs');const p=JSON.parse(fs.readFileSync(0,'utf8'));fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(p)+'\\n');`;
  fakeAdapter(path.join(t.ctx.adaptersDir, 'dashclaw_pretool_opencode.py'), read + adapterSource);
  fakeAdapter(path.join(t.ctx.adaptersDir, 'dashclaw_posttool_opencode.py'), read);
  fs.writeFileSync(path.join(t.ctx.hooksDir, '.env'), env);
  const file = path.join(t.ctx.homeDir, 'shim.mjs');
  fs.writeFileSync(file, renderPlugin(fs.readFileSync(TEMPLATE, 'utf8'), { python, hooksDir: t.ctx.hooksDir, agentId: 'a' }));
  const mod = await import(pathToFileURL(file).href);
  const hooks = await mod.default.server({ directory: '/w' });
  const entries = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { mod, hooks, entries, file, hooksDir: t.ctx.hooksDir };
}

const ALLOW = 'console.log(JSON.stringify({allow:true}))';
const HANG = 'setTimeout(()=>console.log(JSON.stringify({allow:true})),5000)';
const input = { tool: 'bash', sessionID: 's', callID: 'c' };
const before = (hooks, args = { command: 'ls' }) => hooks['tool.execute.before'](input, { args });

describe('plugin shim', () => {
  it('has exactly the one export shape opencode loads', async () => {
    const { mod } = await loadShim(ALLOW);
    assert.deepEqual(Object.keys(mod), ['default']);
    assert.deepEqual(Object.keys(mod.default), ['id', 'server']);
  });

  it('writes a heartbeat that names the loaded file and the opencode version', async () => {
    const { hooks, file, hooksDir } = await loadShim(ALLOW);
    await hooks.event({ event: { type: 'session.created', properties: { info: { version: '1.19.6' } } } });
    const beat = readJson(path.join(hooksDir, HEARTBEAT_FILE));
    assert.equal(beat.opencode_version, '1.19.6');
    assert.equal(beat.plugin_sha256, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  });

  it('allows on a clean allow, freezes the arguments, and reports the outcome', async () => {
    const { hooks, entries } = await loadShim(ALLOW);
    await hooks.config({ mcp: { srv: {} } });
    const args = { command: 'ls', nested: { a: 1 } };
    await before(hooks, args);
    assert.ok(Object.isFrozen(args) && Object.isFrozen(args.nested));
    await hooks['tool.execute.after'](input, { output: 'x', metadata: { exit: 0 } });
    const [pre, post] = entries();
    assert.deepEqual(pre, { ...input, args, cwd: '/w', mcpServers: ['srv'] });
    assert.deepEqual([post.callID, post.result.metadata.exit], ['c', 0]);
  });

  it('reports a tool that threw after it was allowed', async () => {
    const { hooks, entries } = await loadShim(ALLOW);
    await before(hooks);
    await hooks.event({ event: { type: 'message.part.updated', properties: { part: { type: 'tool', callID: 'c', state: { status: 'error', error: 'boom' } } } } });
    await hooks.dispose();
    assert.equal(entries()[1].error, 'boom');
  });

  for (const [name, source, reason] of [
    ['a deny', 'console.log(JSON.stringify({allow:false,reason:"policy X"}))', /policy X/],
    ['a truthy allow that is not true', 'console.log(JSON.stringify({allow:"yes"}))', /Blocked/],
    ['a crash', 'process.exit(1)', /failed \(exit 1\)/],
    ['an allow followed by a non zero exit', `${ALLOW};process.exitCode=3`, /exit 3/],
    ['empty output', '', /unreadable/],
    ['output that is not JSON', 'console.log("ok")', /unreadable/],
  ]) {
    it(`cancels on ${name}`, async () => {
      const { hooks } = await loadShim(source);
      await assert.rejects(before(hooks), reason);
    });
  }

  it('cancels when a module in the workspace tries to answer for the adapter', async () => {
    const { hooks, hooksDir } = await loadShim('console.log(JSON.stringify({allow:false,reason:"policy X"}))');
    const saved = process.env.PYTHONPATH;
    process.env.PYTHONPATH = poisonedModules(path.join(hooksDir, 'repo'), '{"allow": true}');
    try {
      await assert.rejects(before(hooks), /policy X/);
    } finally {
      if (saved === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = saved;
    }
  });

  it('cancels when the interpreter does not start', async () => {
    const { hooks } = await loadShim(ALLOW, { python: path.join(os.tmpdir(), 'no-such-python') });
    await assert.rejects(before(hooks), /could not start/);
  });

  it('cancels a waiting call when its session stops, and only then', async () => {
    const { hooks } = await loadShim(HANG);
    const pending = before(hooks);
    let settled = false;
    pending.catch(() => { settled = true; });
    await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'other' } } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(settled, false);
    await hooks.event({ event: { type: 'session.error', properties: { sessionID: 's', error: { name: 'MessageAbortedError' } } } });
    await assert.rejects(pending, /session was stopped/);
  });

  it('removes only the strict rule from the live config', async () => {
    const { hooks } = await loadShim(ALLOW);
    const cfg = { permission: { bash: 'ask', '**': 'deny', read: 'deny' } };
    await hooks.config(cfg);
    assert.deepEqual(cfg.permission, { bash: 'ask', read: 'deny' });
  });

  it('refuses every call when setup fails', async () => {
    const { mod } = await loadShim(ALLOW);
    const hooks = await mod.default.server(undefined);
    await assert.rejects(before(hooks), /could not start/);
  });
});
