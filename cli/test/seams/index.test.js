import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PYTHON } from './testkit.js';
import { SEAM_RUNTIMES, SEAM_RUNTIME_IDS, installSeam, resolveSeamRuntimeId } from '../../lib/seams/index.js';

test('SEAM_RUNTIME_IDS lists the eight runtimes in help order', () => {
  assert.deepEqual(SEAM_RUNTIME_IDS, ['cursor', 'copilot', 'gemini', 'cline', 'windsurf', 'opencode', 'amp', 'openhands']);
});

test('resolveSeamRuntimeId maps every id and alias regardless of case or padding', () => {
  for (const [id, entry] of Object.entries(SEAM_RUNTIMES)) {
    for (const name of [id, ...entry.aliases]) {
      assert.equal(resolveSeamRuntimeId(name), id, name);
      assert.equal(resolveSeamRuntimeId(`  ${name.toUpperCase()} `), id, name);
    }
  }
});

test('resolveSeamRuntimeId returns null for unknown or empty input', () => {
  for (const value of ['claude', 'curs', 'toString', '', '   ', null, undefined]) {
    assert.equal(resolveSeamRuntimeId(value), null, String(value));
  }
});

test('installSeam rejects an unknown runtime id before logging anything', async () => {
  const logger = { log: () => assert.fail('nothing should be logged') };
  await assert.rejects(installSeam('nope', { logger }), /Unknown runtime: nope/);
});

test('object prototype names are not runtimes', async () => {
  // A plain object lookup would find these on the prototype chain.
  for (const value of ['constructor', '__proto__', 'toString']) {
    assert.equal(resolveSeamRuntimeId(value), null, value);
  }
  await assert.rejects(installSeam('constructor', { logger: { log() {} } }), /Unknown runtime/);
});

function tempHome(t) {
  const homeDir = mkdtempSync(join(tmpdir(), 'dashclaw-seam-index-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

test('the last line of an install says what was proven, and no more', async (t) => {
  const report = (verdict) => () => ({ status: 0, stdout: `${JSON.stringify({ verdict, detail: 'because X.' }, null, 2)}\n` });
  const cases = [
    [{ probeSpawn: report('held') }, /^ {2}Done\. Amp is governed by DashClaw \(enforce mode\)\..*was refused\.$/],
    [{ probeSpawn: report('unprovable') }, /^ {2}Installed for Amp, but it is not proven that calls are blocked\. Reason: because X\.$/],
    [{ probeSpawn: () => ({ error: new Error('ENOENT') }) }, /not proven.*ENOENT/],
    [{ probeSpawn: report('executed') }, /^ {2}FAILED\. Amp is NOT governed: .* Reason: because X\.$/],
    [{ noProbe: true, probeSpawn: () => assert.fail('must not run') }, /skipped \(--no-probe\), so it is not proven/],
    [{ observe: true, probeSpawn: report('unprovable') }, /observe mode\)\. Nothing is blocked\.$/],
  ];
  for (const [opts, expected] of cases) {
    const lines = [];
    await installSeam('amp', {
      endpoint: 'https://d.test', apiKey: 'oc_live_x', homeDir: tempHome(t), env: {}, fetchImpl: async () => ({ ok: true, status: 200 }),
      pythonProbe: () => ({ status: 0 }), logger: { log: (line) => lines.push(line) }, ...opts,
    });
    assert.match(lines.at(-1), expected);
    // Nothing earlier may claim what the last line does not.
    assert.equal(lines.slice(0, -1).some((line) => /is governed/.test(line)), false);
  }
});

// The real CLI, hooks and probe. The server records every action as blocked, but
// in the first case its answer lets the write through.
for (const [decision, code] of [['allow', 1], ['block', 0]]) {
  test(`the CLI ends with exit ${code} when the hook gets ${decision} for a forbidden write`, { skip: !PYTHON, timeout: 120_000 }, async (t) => {
    const homeDir = tempHome(t);
    const server = createServer((req, res) => {
      req.resume();
      const body = req.url.startsWith('/api/guard') ? { decision, reasons: ['test rule'], reason: 'test rule', risk_score: 1 } : { status: 'ok', actions: [{ id: 'a1', status: 'blocked' }], action_id: 'a1', action: { action_id: 'a1' } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DASHCLAW_|GROK_HOME)/.test(key)));
    const child = spawn(process.execPath, [
      fileURLToPath(new URL('../../bin/dashclaw.js', import.meta.url)), 'install', 'cursor',
      '--endpoint', `http://127.0.0.1:${server.address().port}`, '--key', 'oc_live_testkey',
    ], { env: { ...env, HOME: homeDir, USERPROFILE: homeDir, no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1' }, cwd: homeDir });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const exit = await new Promise((resolve) => child.on('close', resolve));
    assert.ok(existsSync(join(homeDir, '.cursor', 'hooks.json')), out);
    assert.equal(exit, code, out);
    assert.match(out.trim().split('\n').at(-1), decision === 'block' ? /Done\. Cursor is governed/ : /FAILED\. Cursor is NOT governed/);
  });
}
