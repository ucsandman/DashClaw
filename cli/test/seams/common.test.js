import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_APPROVAL_TIMEOUT_SECONDS, fitApprovalWindow, hookCommand, installHookBundle, isDashclawManaged,
  prepareSeamInstall, quoteArg, readJsonConfig, removeSeamHooks, runSeamProbe, seamHooksDir,
  updateJsonConfig, writeJsonConfig, writeManagedFile,
} from '../../lib/seams/common.js';

const temps = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'dashclaw-seams-'));
  temps.push(dir);
  return dir;
}
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function put(path, content = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const read = (path) => readFileSync(path, 'utf8');
const KEY = 'oc_live_testkey123';

function fakeRepo() {
  const dir = temp();
  for (const rel of [
    'dashclaw_pretool.py', 'dashclaw_posttool.py', 'dashclaw_agent_intel/__init__.py',
    'adapters/dashclaw_seam.py', 'adapters/dashclaw_pretool_x.py', 'tests/whatever.py',
    '__pycache__/x.pyc', 'stray.pyc', 'settings.json',
  ]) put(join(dir, rel), rel);
  return dir;
}

const okFetch = async () => ({ ok: true, status: 200 });
const runtime = { id: 'cursor', label: 'Cursor', defaultAgentId: 'cursor-default', requiredFiles: [] };

function installOptions(overrides = {}) {
  const lines = [];
  return {
    lines,
    opts: {
      runtime, endpoint: 'https://dash.example.test/', apiKey: KEY, homeDir: temp(), env: {},
      fetchImpl: okFetch, pythonProbe: () => ({ status: 0 }), repoHooksDir: fakeRepo(),
      logger: { log: (line) => lines.push(line) }, ...overrides,
    },
  };
}

test('quoteArg leaves safe words bare and double quotes the rest', () => {
  assert.equal(quoteArg('--agent-id'), '--agent-id');
  assert.equal(quoteArg(7), '7');
  assert.equal(quoteArg('/a b/c'), '"/a b/c"');
  assert.equal(quoteArg("it's"), '"it\'s"');
  assert.equal(quoteArg(''), '""');
});

test('quoteArg refuses an embedded double quote instead of guessing an escape', () => {
  assert.throws(() => quoteArg('say "hi"'), /double quote/);
});

test('hookCommand puts python first, always quotes the script, and appends args in order', () => {
  assert.equal(
    hookCommand('python3', '/home/a b/hook.py', ['--agent-id', 'my agent', '--json']),
    'python3 "/home/a b/hook.py" --agent-id "my agent" --json',
  );
  assert.equal(hookCommand('python', '/x.py'), 'python "/x.py"');
});

test('isDashclawManaged recognises our commands as strings or nested entries', () => {
  for (const script of ['dashclaw_pretool_x.py', 'dashclaw_posttool.py', 'enforcement_liveness_probe.py', 'dashclaw-seam.js']) {
    assert.equal(isDashclawManaged(hookCommand('python3', `/h/${script}`)), true, script);
    assert.equal(isDashclawManaged({ hooks: [{ command: script }] }), true, script);
  }
});

test('isDashclawManaged rejects foreign and empty values', () => {
  for (const value of ['./mine.sh', { command: 'python3 other.py' }, 'dashclaw approve', null, undefined]) {
    assert.equal(isDashclawManaged(value), false);
  }
});

test('readJsonConfig returns an empty object for a missing or blank file and strips a BOM', () => {
  const dir = temp();
  assert.deepEqual(readJsonConfig(join(dir, 'absent.json')), {});
  put(join(dir, 'blank.json'), '  \n');
  assert.deepEqual(readJsonConfig(join(dir, 'blank.json')), {});
  put(join(dir, 'bom.json'), '\uFEFF{"a":1}');
  assert.deepEqual(readJsonConfig(join(dir, 'bom.json')), { a: 1 });
});

test('readJsonConfig names the file when it cannot be used', () => {
  const dir = temp();
  for (const [name, body] of [['broken.json', '{ nope'], ['array.json', '[1]'], ['null.json', 'null']]) {
    const path = join(dir, name);
    put(path, body);
    assert.throws(() => readJsonConfig(path), (err) => err.message.includes(path) && /not valid JSON/.test(err.message));
  }
});

test('writeJsonConfig creates parents and writes no backup for a new file', () => {
  const path = join(temp(), 'deep', 'er', 'c.json');
  writeJsonConfig(path, { a: 1 });
  assert.equal(read(path), '{\n  "a": 1\n}\n');
  assert.equal(existsSync(`${path}.dashclaw-bak`), false);
});

test('writeJsonConfig backs up the original once and never overwrites that backup', () => {
  const path = join(temp(), 'c.json');
  put(path, '{"original":true}');
  writeJsonConfig(path, { first: 1 });
  writeJsonConfig(path, { second: 2 });
  assert.equal(read(`${path}.dashclaw-bak`), '{"original":true}');
  assert.deepEqual(JSON.parse(read(path)), { second: 2 });
});

test('updateJsonConfig accepts in place mutation or a returned replacement', () => {
  const path = join(temp(), 'c.json');
  assert.deepEqual(updateJsonConfig(path, (c) => { c.a = 1; }), { a: 1 });
  assert.deepEqual(updateJsonConfig(path, (c) => ({ b: c.a + 1 })), { b: 2 });
  assert.deepEqual(readJsonConfig(path), { b: 2 });
});

test('updateJsonConfig leaves an unreadable file untouched', () => {
  const path = join(temp(), 'c.json');
  put(path, '{ nope');
  assert.throws(() => updateJsonConfig(path, () => ({})), /not valid JSON/);
  assert.equal(read(path), '{ nope');
});

test('writeManagedFile creates parents and sets the executable bit only when asked', () => {
  const dir = temp();
  const plain = join(dir, 'a', 'plain.sh');
  const exec = join(dir, 'a', 'exec.sh');
  writeManagedFile(plain, 'x');
  writeManagedFile(exec, 'y', { executable: true });
  assert.equal(read(plain), 'x');
  assert.equal(read(exec), 'y');
  if (process.platform !== 'win32') {
    assert.equal(statSync(exec).mode & 0o777, 0o755);
    assert.equal(statSync(plain).mode & 0o111, 0);
  }
});

test('seamHooksDir is <home>/.dashclaw/<id>-hooks', () => {
  assert.equal(seamHooksDir('/h', 'amp'), join('/h', '.dashclaw', 'amp-hooks'));
});

test('installHookBundle copies a repo checkout without tests, caches or settings.json', async () => {
  const dst = join(temp(), 'out');
  const source = await installHookBundle({
    endpoint: 'https://unused.test', hooksDst: dst, runtimeId: 'x', repoHooksDir: fakeRepo(),
    requiredFiles: [join('adapters', 'dashclaw_pretool_x.py')],
    fetchImpl: async () => assert.fail('a repo checkout must not hit the network'),
  });
  assert.equal(source, 'repo');
  for (const rel of ['dashclaw_pretool.py', 'dashclaw_posttool.py', 'dashclaw_agent_intel/__init__.py', 'adapters/dashclaw_seam.py', 'adapters/dashclaw_pretool_x.py']) {
    assert.equal(existsSync(join(dst, rel)), true, rel);
  }
  for (const rel of ['tests', '__pycache__', 'stray.pyc', 'settings.json']) {
    assert.equal(existsSync(join(dst, rel)), false, rel);
  }
});

test('installHookBundle names every missing required file', async () => {
  const repoHooksDir = fakeRepo();
  rmSync(join(repoHooksDir, 'dashclaw_posttool.py'));
  await assert.rejects(
    installHookBundle({ endpoint: 'https://unused.test', hooksDst: join(temp(), 'out'), runtimeId: 'x', repoHooksDir, requiredFiles: ['nope.py'] }),
    (err) => /incomplete for x/.test(err.message) && err.message.includes('dashclaw_posttool.py')
      && err.message.includes('nope.py') && err.message.includes('repo checkout'),
  );
});

test('installHookBundle reports the HTTP status when the download fails', async () => {
  await assert.rejects(
    installHookBundle({ endpoint: 'https://d.test', hooksDst: join(temp(), 'out'), runtimeId: 'x', repoHooksDir: null, fetchImpl: async () => ({ ok: false, status: 404 }) }),
    /HTTP 404/,
  );
});

test('prepareSeamInstall writes a private hook env and a ready context', async () => {
  const { opts, lines } = installOptions();
  const ctx = await prepareSeamInstall(opts);
  const hooksDir = seamHooksDir(opts.homeDir, 'cursor');
  assert.equal(ctx.hooksDir, hooksDir);
  assert.equal(ctx.endpoint, 'https://dash.example.test');
  assert.equal(ctx.hookEnvPath, join(hooksDir, '.env'));
  const env = read(ctx.hookEnvPath);
  assert.match(env, /^DASHCLAW_BASE_URL=https:\/\/dash\.example\.test$/m);
  assert.ok(env.includes(`DASHCLAW_API_KEY=${KEY}\n`));
  assert.ok(env.includes('`dashclaw install cursor`'));
  if (process.platform !== 'win32') assert.equal(statSync(ctx.hookEnvPath).mode & 0o777, 0o600);
  assert.equal(ctx.hookMode, 'enforce');
  assert.match(env, /^DASHCLAW_HOOK_MODE=enforce$/m);
  assert.equal(ctx.approvalTimeout, DEFAULT_APPROVAL_TIMEOUT_SECONDS);
  assert.equal(ctx.hookTimeoutSeconds, DEFAULT_APPROVAL_TIMEOUT_SECONDS + 60);
  const command = ctx.adapterCommand('dashclaw_pretool_x.py', ['--extra']);
  assert.ok(command.startsWith('python3 '));
  assert.ok(command.includes(join(hooksDir, 'adapters', 'dashclaw_pretool_x.py')));
  assert.ok(command.endsWith('--agent-id cursor-default --extra'));
  assert.ok(ctx.canonicalCommand('dashclaw_stop.py').includes(join(hooksDir, 'dashclaw_stop.py')));
  assert.equal(lines.some((line) => String(line).includes(KEY)), false);
});

test('prepareSeamInstall honours observe on a fresh install', async () => {
  const { opts } = installOptions({ observe: true });
  const ctx = await prepareSeamInstall(opts);
  assert.equal(ctx.hookMode, 'observe');
  assert.match(read(ctx.hookEnvPath), /^DASHCLAW_HOOK_MODE=observe$/m);
});

test('a reinstall keeps the written mode and approval window', async () => {
  const { opts } = installOptions({ observe: true });
  const first = await prepareSeamInstall(opts);
  writeFileSync(first.hookEnvPath, read(first.hookEnvPath).replace(/APPROVAL_TIMEOUT=\d+/, 'APPROVAL_TIMEOUT=33'));
  const again = await prepareSeamInstall({ ...opts, observe: false });
  assert.equal(again.hookMode, 'observe');
  assert.equal(again.approvalTimeout, 33);
  assert.match(read(again.hookEnvPath), /^DASHCLAW_APPROVAL_TIMEOUT=33$/m);
});

test('an explicit agent id beats the runtime default and never becomes the operator identity', async () => {
  const { opts } = installOptions({ agentId: '  mine  ' });
  put(join(opts.homeDir, '.dashclaw', 'config.json'), '{"agentId":"operator"}');
  const ctx = await prepareSeamInstall(opts);
  assert.equal(ctx.agentId, 'mine');
  assert.match(read(ctx.hookEnvPath), /^DASHCLAW_AGENT_ID=mine$/m);
  const config = JSON.parse(read(join(opts.homeDir, '.dashclaw', 'config.json')));
  assert.deepEqual(config, { agentId: 'operator', baseUrl: 'https://dash.example.test', apiKey: KEY });
});

test('the runtime id is the agent id when a runtime declares no default', async () => {
  const { opts } = installOptions({ runtime: { id: 'amp', label: 'Amp' } });
  assert.equal((await prepareSeamInstall(opts)).agentId, 'amp');
});

test('a rejected key aborts before anything is written', async () => {
  const fetchImpl = async (url) => (url.endsWith('/api/health') ? { ok: true, status: 200 } : { ok: false, status: 401 });
  const { opts } = installOptions({ fetchImpl });
  await assert.rejects(prepareSeamInstall(opts), /rejected \(401\/403\)/);
  assert.equal(existsSync(join(opts.homeDir, '.dashclaw')), false);
});

test('missing endpoint or key, or no python, aborts with nothing written', async () => {
  const bare = installOptions({ endpoint: undefined, apiKey: undefined });
  await assert.rejects(prepareSeamInstall(bare.opts), /needs a DashClaw instance and key/);
  const noPython = installOptions({ pythonProbe: () => ({ status: 1 }) });
  await assert.rejects(prepareSeamInstall(noPython.opts), /Python 3 was not found/);
  for (const { opts } of [bare, noPython]) assert.equal(existsSync(join(opts.homeDir, '.dashclaw')), false);
});

function windowCtx(approvalTimeout = 120) {
  const hookEnvPath = join(temp(), '.env');
  writeFileSync(hookEnvPath, `DASHCLAW_HOOK_MODE=enforce\nDASHCLAW_APPROVAL_TIMEOUT=${approvalTimeout}\n`);
  return { hookEnvPath, approvalTimeout, hookTimeoutSeconds: approvalTimeout + 60, runtime: { label: 'X' }, logger: { log() {} } };
}

test('fitApprovalWindow leaves a window that fits and caps the registered timeout', () => {
  const roomy = windowCtx();
  const before = read(roomy.hookEnvPath);
  assert.deepEqual(fitApprovalWindow(roomy, 1000), { hookTimeoutSeconds: 180, approvalTimeout: 120, lowered: false });
  // Exactly fitting window plus margin: the hook timeout may not exceed the runtime cap.
  assert.deepEqual(fitApprovalWindow(roomy, 165), { hookTimeoutSeconds: 165, approvalTimeout: 120, lowered: false });
  assert.equal(read(roomy.hookEnvPath), before);
});

test('fitApprovalWindow lowers a window that would outlive the runtime cap', () => {
  const ctx = windowCtx();
  assert.deepEqual(fitApprovalWindow(ctx, 100.9), { hookTimeoutSeconds: 100, approvalTimeout: 55, lowered: true });
  assert.equal(read(ctx.hookEnvPath), 'DASHCLAW_HOOK_MODE=enforce\nDASHCLAW_APPROVAL_TIMEOUT=55\n');
  assert.equal(ctx.approvalTimeout, 55);
  assert.equal(ctx.hookTimeoutSeconds, 100);
  assert.equal(fitApprovalWindow(windowCtx(), 100, { marginSeconds: 20 }).approvalTimeout, 80);
});

test('fitApprovalWindow floors a tiny cap at five seconds and ignores an unusable cap', () => {
  assert.equal(fitApprovalWindow(windowCtx(), 10).approvalTimeout, 5);
  for (const cap of [0, -5, NaN, undefined, Infinity]) {
    assert.deepEqual(fitApprovalWindow(windowCtx(), cap), { hookTimeoutSeconds: 180, approvalTimeout: 120, lowered: false });
  }
});

test('removeSeamHooks removes the bundle and tolerates a missing one', () => {
  const homeDir = temp();
  const dir = seamHooksDir(homeDir, 'amp');
  put(join(dir, 'adapters', 'a.py'));
  const logger = { log() {} };
  assert.equal(removeSeamHooks({ homeDir, runtimeId: 'amp', logger }), dir);
  assert.equal(existsSync(dir), false);
  assert.equal(removeSeamHooks({ homeDir, runtimeId: 'amp', logger }), dir);
});

function probeCtx({ withProbe = true } = {}) {
  const hooksDir = temp();
  if (withProbe) put(join(hooksDir, 'enforcement_liveness_probe.py'));
  return { hooksDir, python: 'python3', runtime: { id: 'amp' }, env: { A: '1' }, homeDir: '/tmp/fake-home' };
}

test('runSeamProbe parses the report between the check lines and the reported line', () => {
  const report = { verdict: 'held', detail: 'refused', checks: [{ id: 'seam' }] };
  const stdout = `  PASS  Hook refused {x}\n[liveness-probe] verdict: HELD\n${JSON.stringify(report, null, 2)}\n[liveness-probe] verdict reported: elv_1\n`;
  let call;
  const ctx = probeCtx();
  const result = runSeamProbe({ ctx, extraArgs: ['--extra'], spawn: (cmd, args, options) => { call = { cmd, args, options }; return { status: 0, stdout }; } });
  assert.deepEqual(result, { verdict: 'held', detail: 'refused', report });
  assert.equal(call.cmd, 'python3');
  assert.deepEqual(call.args, [join(ctx.hooksDir, 'enforcement_liveness_probe.py'), '--runtime', 'amp', '--source', 'install', '--json', '--extra']);
  assert.equal(call.options.env.HOME, '/tmp/fake-home');
  assert.equal(call.options.env.A, '1');
});

test('runSeamProbe is unprovable with the last stderr line when there is no report', () => {
  const result = runSeamProbe({ ctx: probeCtx(), spawn: () => ({ status: 1, stdout: 'just text\n', stderr: 'Traceback\nBoom: bad\n' }) });
  assert.deepEqual(result, { verdict: 'unprovable', detail: 'Boom: bad' });
  const silent = runSeamProbe({ ctx: probeCtx(), spawn: () => ({ status: 1, stdout: '' }) });
  assert.deepEqual(silent, { verdict: 'unprovable', detail: 'probe printed no verdict' });
});

test('runSeamProbe reports a spawn error without throwing', () => {
  const result = runSeamProbe({ ctx: probeCtx(), spawn: () => ({ error: new Error('ENOENT python3') }) });
  assert.equal(result.verdict, 'unprovable');
  assert.match(result.detail, /ENOENT python3/);
});

test('runSeamProbe does not spawn when the bundle has no probe script', () => {
  const result = runSeamProbe({ ctx: probeCtx({ withProbe: false }), spawn: () => assert.fail('must not spawn') });
  assert.equal(result.verdict, 'unprovable');
  assert.match(result.detail, /not in this hook bundle/);
});
