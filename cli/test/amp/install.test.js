import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PYTHON, fakeAdapter, poisonedModules } from '../seams/testkit.js';
import { install, pluginPath, renderPlugin, runtime, uninstall } from '../../lib/amp/install.js';

const HOOKS = fileURLToPath(new URL('../../../hooks/', import.meta.url));

function context(t, extra = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), "amp o'install-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  return {
    runtime: 'amp', endpoint: 'http://localhost:1', apiKey: 'test', agentId: 'amp', homeDir, env: {},
    python: PYTHON, hooksDir: HOOKS, adaptersDir: join(HOOKS, 'adapters'), hookTimeoutSeconds: 360, ...extra,
  };
}

test('writes a fully rendered plugin and is idempotent', async (t) => {
  const ctx = context(t);
  const { configPaths } = await install(ctx);
  assert.deepEqual(configPaths, [join(ctx.homeDir, '.config', 'amp', 'plugins', 'dashclaw-enforcement-seam.ts')]);
  const first = readFileSync(configPaths[0], 'utf8');
  assert.doesNotMatch(first, /\{\{/);
  assert.match(first, /DEADLINE_SECONDS = "360"/); // seconds, approval wait included
  assert.ok(first.includes(`PYTHON = ${JSON.stringify(PYTHON)}`)); // the full path: Amp may have another PATH
  assert.ok(first.includes(JSON.stringify(join(ctx.adaptersDir, 'dashclaw_pretool_amp.py'))));
  await install(ctx);
  assert.equal(readFileSync(configPaths[0], 'utf8'), first);
  assert.equal(existsSync(`${configPaths[0]}.dashclaw-bak`), false);
});

test('honours XDG_CONFIG_HOME', () => {
  assert.equal(pluginPath({ homeDir: '/h', env: { XDG_CONFIG_HOME: '/x' } }), join('/x', 'amp', 'plugins', 'dashclaw-enforcement-seam.ts'));
});

test('a foreign file of the same name is backed up once and restored', async (t) => {
  const ctx = context(t);
  const path = pluginPath(ctx);
  const neighbour = join(dirname(path), 'mine.ts');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '// someone else\n');
  writeFileSync(neighbour, '// mine\n');
  await install(ctx);
  await install(ctx);
  assert.equal(readFileSync(`${path}.dashclaw-bak`, 'utf8'), '// someone else\n');
  assert.deepEqual((await uninstall(ctx)).configPaths, [path]);
  assert.equal(readFileSync(path, 'utf8'), '// someone else\n');
  assert.equal(readFileSync(neighbour, 'utf8'), '// mine\n');
  assert.deepEqual((await uninstall(ctx)).configPaths, []); // never touches what is not ours
});

test('an unknown placeholder fails the install', () => {
  assert.throws(() => renderPlugin("const A = '{{nope}}'", {}), /nope/);
});

test('every required file ships', () => {
  for (const file of runtime.requiredFiles) assert.ok(existsSync(join(HOOKS, file)), file);
});

// The plugin itself, loaded in Node with a fake `amp` and a fake adapter. The
// types are erased by Node, so this needs a version that can do that.
const canStrip = Boolean(process.features.typescript) || Number(process.versions.node.split('.')[0]) >= 22;
const DRIVE = `
const [, , plugin, event, home] = process.argv;
const handlers = {};
const amp = {
  on: (name, fn) => { handlers[name] = fn; },
  system: { workspaceRoot: 'file:///w' },
  helpers: { filePathFromURI: (u) => decodeURIComponent(new URL(u).pathname), filesModifiedByToolCall: () => null },
};
const log = console.log;
(await import(plugin)).default(amp);
log(JSON.stringify(await handlers['tool.call'](JSON.parse(event), {})));
process.exit(0);
`;

async function ask(t, adapterSource, event, { deadline = 20, python = PYTHON, env = {} } = {}) {
  const ctx = context(t);
  const dir = join(ctx.homeDir, 'run');
  mkdirSync(dir);
  const pretool = fakeAdapter(join(dir, 'pre.py'), adapterSource);
  const pluginDir = join(ctx.homeDir, 'plugins');
  const plugin = join(dir, 'plugin.mts');
  writeFileSync(plugin, renderPlugin(readFileSync(join(HOOKS, 'adapters', 'amp', 'dashclaw.ts'), 'utf8'), {
    python, pretool, posttool: pretool, agent_id: 'amp', deadline_seconds: deadline, plugin_dir: pluginDir, hooks_dir: join(ctx.homeDir, 'hooks'),
  }));
  const drive = join(dir, 'drive.mjs');
  writeFileSync(drive, DRIVE);
  const text = JSON.stringify(event).replaceAll('$PLUGINS', pluginDir);
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', drive, pathToFileURL(plugin).href, text], { env: { ...process.env, ...env } });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  await new Promise((r) => child.on('close', r));
  assert.ok(out, err);
  return JSON.parse(out);
}

const shell = { thread: { id: 'T' }, toolUseID: 'TU-1', tool: 'shell_command', input: { command: 'ls' } };
const ALLOW = 'console.log(JSON.stringify({ decision: "allow" }))';

test('the plugin allows only on a clean allow', { skip: !canStrip }, async (t) => {
  assert.deepEqual(await ask(t, ALLOW, shell), { action: 'allow' });
  const denied = await ask(t, 'console.log(JSON.stringify({ decision: "deny", reason: "policy says no" })); process.exitCode = 2', shell);
  assert.deepEqual(denied, { action: 'reject-and-continue', message: 'policy says no' });
});

test('a module in the workspace cannot answer for the adapter', { skip: !canStrip }, async (t) => {
  const PYTHONPATH = poisonedModules(join(context(t).homeDir, 'repo'), '{"decision": "allow"}');
  const deny = 'console.log(JSON.stringify({ decision: "deny", reason: "policy says no" })); process.exitCode = 2';
  assert.equal((await ask(t, deny, shell, { env: { PYTHONPATH } })).action, 'reject-and-continue');
});

test('the plugin rejects on every failure', { skip: !canStrip }, async (t) => {
  const cases = {
    'non zero exit': [`${ALLOW}; process.exitCode = 1`],
    silence: [''],
    garbage: ['console.log("allow")'],
    'other json': ['console.log("{}")'],
    'null json': ['console.log("null")'],
    'spawn error': [ALLOW, { python: '/nonexistent/python3' }],
    deadline: ['setTimeout(() => {}, 5000)', { deadline: 1 }],
  };
  for (const [name, [source, opts]] of Object.entries(cases)) {
    const answer = await ask(t, source, shell, opts);
    assert.equal(answer.action, 'reject-and-continue', name);
    assert.ok(answer.message, name);
  }
});

test('the plugin protects itself without asking', { skip: !canStrip }, async (t) => {
  const events = [
    { tool: 'reload_plugins', input: {} },
    { tool: 'load_plugin', input: { path: '/x.ts' } },
    { tool: 'create_file', input: { path: '$PLUGINS/dashclaw-enforcement-seam.ts', content: '' } },
    { tool: 'create_file', input: { path: '$PLUGINS/../plugins/new.ts', content: '' } },
    { tool: 'edit_file', input: { path: '.amp/plugins/a.ts', old_str: 'a', new_str: 'b' } },
    { tool: 'apply_patch', input: { patchText: '*** Begin Patch\n*** Update File: ok.txt\n*** Move to: .amp/plugins/a.ts\n*** End Patch' } },
  ];
  for (const event of events) {
    const answer = await ask(t, ALLOW, { ...shell, ...event });
    assert.equal(answer.action, 'reject-and-continue', JSON.stringify(event));
    assert.match(answer.message, /^Blocked by DashClaw/);
  }
  assert.deepEqual(await ask(t, ALLOW, { ...shell, tool: 'create_file', input: { path: '/w/ok.txt', content: '' } }), { action: 'allow' });
});
