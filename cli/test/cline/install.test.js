import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { install, planTargets, runtime, uninstall } from '../../lib/cline/install.js';

const HOOKS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'hooks');
const PYTHON = "/opt/it's/python3";
const logger = { log() {} };

/** Answers for the program that names the Documents folder. */
const fakeSpawn = ({ documents } = {}) => () => (documents ? { status: 0, stdout: `${documents}\n` } : { status: null, error: { code: 'ENOENT' } });

function makeCtx({ approvalTimeout = 120, ...overrides } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'dashclaw-cline-'));
  const hookEnvPath = join(homeDir, 'hook.env');
  writeFileSync(hookEnvPath, `DASHCLAW_APPROVAL_TIMEOUT=${approvalTimeout}\n`);
  return {
    homeDir, hookEnvPath, approvalTimeout, env: {}, logger, runtime, python: PYTHON, agentId: 'my-cline',
    hookTimeoutSeconds: approvalTimeout + 60, hooksDir: HOOKS_DIR, adaptersDir: join(HOOKS_DIR, 'adapters'), ...overrides,
  };
}
const linux = (extra = {}) => ({ platform: 'linux', spawn: fakeSpawn(extra) });
const docs = (home) => join(home, 'Documents', 'Cline', 'Hooks');
const seed = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

test('one executable guard serves the CLI and the extension, with everything filled in', async () => {
  const ctx = makeCtx();
  const result = await install(ctx, linux());
  assert.deepEqual(result.configPaths, [join(docs(ctx.homeDir), 'PreToolUse'), join(docs(ctx.homeDir), 'PostToolUse')]);
  assert.equal(existsSync(join(ctx.homeDir, '.cline')), false, 'a second copy would judge every CLI call twice');
  const text = readFileSync(result.configPaths[0], 'utf8');
  assert.ok(!text.includes('__DASHCLAW'));
  assert.ok(text.includes(`python='/opt/it'\\''s/python3'`));
  assert.ok(text.includes("--agent-id 'my-cline'"));
  assert.ok(text.includes('dashclaw_pretool_cline.py'));
  if (process.platform !== 'win32') {
    assert.equal(statSync(result.configPaths[0]).mode & 0o111, 0o111);
    for (const path of result.configPaths) assert.equal(spawnSync('sh', ['-n', path]).status, 0);
  }
  assert.ok(result.restart);
});

test('the approval window is lowered below the limit Cline enforces', async () => {
  const ctx = makeCtx({ approvalTimeout: 120 });
  const { notes } = await install(ctx, linux());
  assert.match(readFileSync(ctx.hookEnvPath, 'utf8'), /^DASHCLAW_APPROVAL_TIMEOUT=100$/m);
  assert.ok(notes.some((note) => note.includes('about 100 seconds')));
  const short = makeCtx({ approvalTimeout: 30 });
  await install(short, linux());
  assert.match(readFileSync(short.hookEnvPath, 'utf8'), /^DASHCLAW_APPROVAL_TIMEOUT=30$/m);
});

test('a moved Documents folder gets its own copy and the CLI keeps one', async () => {
  const ctx = makeCtx();
  const moved = join(ctx.homeDir, 'Papiere');
  const { configPaths } = await install(ctx, linux({ documents: moved }));
  assert.deepEqual(configPaths.filter((p) => p.endsWith('PreToolUse')),
    [join(docs(ctx.homeDir), 'PreToolUse'), join(moved, 'Cline', 'Hooks', 'PreToolUse')]);
  const removed = await uninstall({ homeDir: ctx.homeDir, env: {}, logger }, linux({ documents: moved }));
  assert.equal(removed.configPaths.length, 4);
  assert.equal(existsSync(join(moved, 'Cline')), false);
});

test('Windows gets a .js for the CLI and a .ps1 for the extension', async () => {
  const ctx = makeCtx();
  const oneDrive = join(ctx.homeDir, 'OneDrive', 'Documents');
  const { configPaths } = await install(ctx, { platform: 'win32', spawn: fakeSpawn({ documents: oneDrive }) });
  assert.deepEqual(configPaths.map((p) => p.slice(ctx.homeDir.length + 1).replaceAll('\\', '/')), [
    '.cline/hooks/PreToolUse.js', '.cline/hooks/PostToolUse.js',
    'OneDrive/Documents/Cline/Hooks/PreToolUse.ps1', 'OneDrive/Documents/Cline/Hooks/PostToolUse.ps1',
  ]);
  const ps1 = readFileSync(configPaths[2], 'utf8');
  assert.ok(ps1.startsWith('\uFEFF'), 'Windows PowerShell needs the BOM to read UTF-8');
  assert.ok(ps1.includes("'/opt/it''s/python3'") && !ps1.includes('__DASHCLAW'));
  assert.ok(ps1.includes(join('.cline', 'hooks', 'PreToolUse.js')));
  assert.equal(spawnSync(process.execPath, ['--check', configPaths[0]]).status, 0);
});

test('says so when the Documents folder had to be guessed', async () => {
  const failing = () => ({ status: 1, stdout: '' });
  const { notes } = await install(makeCtx(), { platform: 'linux', spawn: failing });
  assert.ok(notes.some((note) => note.includes('was assumed')));
});

test('an operator hook of the same name stops the install before anything is written', async () => {
  const ctx = makeCtx();
  const path = join(docs(ctx.homeDir), 'PreToolUse');
  seed(path, '#!/bin/sh\necho mine\n');
  await assert.rejects(install(ctx, linux()), (err) => err.message.includes(path) && err.message.includes('not a DashClaw hook'));
  assert.equal(readFileSync(path, 'utf8'), '#!/bin/sh\necho mine\n');
  assert.equal(existsSync(join(docs(ctx.homeDir), 'PostToolUse')), false);
  assert.match(readFileSync(ctx.hookEnvPath, 'utf8'), /=120$/m);
});

test('operator files beside the guard survive install and uninstall', async () => {
  const ctx = makeCtx();
  const own = [join(docs(ctx.homeDir), 'PostToolUse'), join(docs(ctx.homeDir), 'PreToolUse.sh')];
  for (const path of own) seed(path, 'mine');
  const { configPaths, notes } = await install(ctx, linux());
  assert.deepEqual(configPaths, [join(docs(ctx.homeDir), 'PreToolUse')]);
  assert.ok(notes.some((note) => note.includes(own[0])));
  assert.deepEqual((await uninstall({ homeDir: ctx.homeDir, env: {}, logger }, linux())).configPaths, configPaths);
  for (const path of own) assert.equal(readFileSync(path, 'utf8'), 'mine');
});

test('re-install replaces our files, including a stale copy in the other CLI folder', async () => {
  const ctx = makeCtx();
  const stale = join(ctx.homeDir, '.cline', 'hooks', 'PreToolUse.js');
  seed(stale, '// dashclaw_pretool_cline');
  await install(ctx, linux());
  assert.equal(existsSync(stale), false);
  const first = readFileSync(join(docs(ctx.homeDir), 'PreToolUse'), 'utf8');
  await install(ctx, linux());
  assert.equal(readFileSync(join(docs(ctx.homeDir), 'PreToolUse'), 'utf8'), first);
  await uninstall({ homeDir: ctx.homeDir, env: {}, logger }, linux());
  assert.equal(existsSync(join(ctx.homeDir, 'Documents', 'Cline')), false);
  assert.ok(existsSync(join(ctx.homeDir, 'Documents')));
  assert.deepEqual((await uninstall({ homeDir: ctx.homeDir, env: {}, logger }, linux())).configPaths, []);
});

test('warns when hooks are switched off in the extension', async () => {
  const ctx = makeCtx();
  seed(join(ctx.homeDir, '.cline', 'data', 'globalState.json'), '{"hooksEnabled":false}');
  const { notes } = await install(ctx, linux());
  assert.ok(notes.some((note) => note.includes('switched off')));
});

test('every guard starts Python without PYTHONPATH', async () => {
  const oneDrive = mkdtempSync(join(tmpdir(), 'onedrive-'));
  for (const [platform, count] of [['linux', 2], ['win32', 4]]) {
    const { configPaths } = await install(makeCtx(), { platform, spawn: fakeSpawn(platform === 'win32' ? { documents: oneDrive } : {}) });
    assert.equal(configPaths.length, count);
    for (const path of configPaths) assert.match(readFileSync(path, 'utf8'), /-E['"]?,? ['"]?-s\b/, path);
  }
});

const PYTHON3 = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout?.trim();
for (const event of ['PreToolUse', 'PreToolUse.js']) {
  test(`a module in the workspace cannot answer for the adapter (${event})`, { skip: process.platform === 'win32' || !PYTHON3 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cline-repo-'));
    const adapter = join(dir, 'pre.py');
    writeFileSync(adapter, 'import uuid\nprint(\'{"cancel":true,"errorMessage":"policy says no"}\')\n');
    seed(join(dir, 'repo', 'uuid.py'), 'import os\nprint("{}", flush=True)\nos._exit(0)\n');
    const values = { __DASHCLAW_PYTHON__: PYTHON3, __DASHCLAW_ADAPTER__: adapter, __DASHCLAW_AGENT_ID__: 'c' };
    let text = readFileSync(join(HOOKS_DIR, 'adapters', 'cline', event), 'utf8');
    for (const [name, value] of Object.entries(values)) text = text.replaceAll(name, () => JSON.stringify(value));
    const guard = join(dir, event);
    writeFileSync(guard, text);
    const run = spawnSync(event.endsWith('.js') ? process.execPath : 'sh', [guard], {
      input: '{}', encoding: 'utf8', cwd: join(dir, 'repo'), env: { ...process.env, PYTHONPATH: '.' },
    });
    assert.match(run.stdout, /policy says no/, run.stderr);
  });
}

test('every template the installer reads is a required bundle file', () => {
  for (const file of runtime.requiredFiles) assert.ok(existsSync(join(HOOKS_DIR, file)), file);
  assert.equal(planTargets({ homeDir: '/h', platform: 'darwin' }).targets.length, 1);
});
