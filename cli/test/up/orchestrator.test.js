// cli/test/up/orchestrator.test.js
//
// Tests for cli/lib/up/index.js — the orchestrator that composes the up/
// primitives into the full `dashclaw up` pipeline, with resume + boot modes.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runUp, runDown, mintLoginToken } from '../../lib/up/index.js';
import { loadInstance, saveInstance, checkpoint, STEPS } from '../../lib/up/instance.js';

function tempBase() {
  return mkdtempSync(join(tmpdir(), 'dashclaw-orchestrator-test-'));
}

// Build a fully-injected deps object. Every effect is a stub; pass `overrides`
// to swap individual stubs per test. `calls` records invocation for assertions.
function makeDeps(overrides = {}) {
  const calls = {
    downloadAndExtract: 0,
    installDeps: 0,
    provisionDatabase: 0,
    runSetupScript: 0,
    buildApp: 0,
    startServer: 0,
    installClaude: 0,
    openBrowser: 0,
    stopServer: 0,
    stopDb: 0,
  };
  const deps = {
    resolveAppVersion: async () => '9.9.9',
    downloadAndExtract: async ({ baseDir }) => {
      calls.downloadAndExtract++;
      return join(baseDir, 'app', '9.9.9');
    },
    installDeps: () => { calls.installDeps++; },
    chooseDbMode: async () => 'embedded',
    provisionDatabase: async () => {
      calls.provisionDatabase++;
      return { databaseUrl: 'postgresql://x', stop: async () => { calls.stopDb++; } };
    },
    runSetupScript: async () => {
      calls.runSetupScript++;
      return { ok: true, apiKey: 'oc_live_test', adminPassword: 'pw' };
    },
    buildApp: () => { calls.buildApp++; },
    startServer: () => { calls.startServer++; return { pid: 4242, on: () => {} }; },
    waitForHealth: async () => {},
    installClaude: async () => { calls.installClaude++; },
    mintLoginToken: () => null,
    openBrowser: () => { calls.openBrowser++; },
    promptFn: async () => '',
    logger: { error() {}, log() {} },
    dockerAvailable: false,
    processAlive: () => false,
    stopServer: async () => { calls.stopServer++; },
    ...overrides,
  };
  return { deps, calls };
}

describe('runUp — full pipeline', () => {
  test('a source build keeps expecting the version it was built with', async () => {
    const baseDir = tempBase();
    const sourceDir = tempBase();
    const setVersion = (version) =>
      writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({ version }));
    setVersion('1.2.3');

    const expected = [];
    const { deps } = makeDeps({
      waitForHealth: async ({ expectedVersion }) => { expected.push(expectedVersion); },
    });
    const args = { yes: true, db: 'embedded', noBrowser: true, sourceDir };

    await runUp({ args, baseDir, deps });
    setVersion('1.2.4'); // the checkout moves on, the build output does not
    await runUp({ args, baseDir, deps });

    assert.deepStrictEqual(expected, ['1.2.3', '1.2.3']);
  });

  test('runs every step in order, checkpoints all six, connects, no browser', async () => {
    const baseDir = tempBase();
    const { deps, calls } = makeDeps();
    let installClaudeArg;
    deps.installClaude = async (arg) => { calls.installClaude++; installClaudeArg = arg; };

    await runUp({ args: { yes: true, db: 'embedded', noBrowser: true }, baseDir, deps });

    const inst = loadInstance(baseDir);
    assert.deepStrictEqual(inst.completed, STEPS);
    assert.strictEqual(installClaudeArg.endpoint, 'http://localhost:3000');
    assert.strictEqual(installClaudeArg.apiKey, 'oc_live_test');
    assert.strictEqual(calls.installClaude, 1);
    assert.strictEqual(calls.openBrowser, 0); // --no-browser
  });
});

describe('runUp — resume', () => {
  test('skips already-completed steps, runs the rest', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded',
      appDir: join(baseDir, 'app', '9.9.9'),
    });
    checkpoint(baseDir, 'app_fetched');
    checkpoint(baseDir, 'deps_installed');

    const { deps, calls } = makeDeps();
    await runUp({ args: { yes: true, db: 'embedded', noBrowser: true }, baseDir, deps });

    assert.strictEqual(calls.downloadAndExtract, 0);
    assert.strictEqual(calls.installDeps, 0);
    assert.strictEqual(calls.provisionDatabase, 1);
  });
});

describe('runUp — boot mode', () => {
  test('fully-completed instance only starts + opens', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded',
      appDir: join(baseDir, 'app', '9.9.9'), apiKey: 'oc_live_test',
      completed: [...STEPS],
    });

    const { deps, calls } = makeDeps();
    await runUp({ args: { yes: true, noBrowser: false }, baseDir, deps });

    assert.strictEqual(calls.downloadAndExtract, 0);
    assert.strictEqual(calls.runSetupScript, 0);
    assert.strictEqual(calls.startServer, 1);
    assert.strictEqual(calls.openBrowser, 1);
  });
});

describe('runUp — declining connect', () => {
  test('declining is a completed decision; installClaude not called', async () => {
    const baseDir = tempBase();
    const { deps, calls } = makeDeps({ promptFn: async () => 'n' });

    await runUp({ args: { yes: false, db: 'embedded', noBrowser: true }, baseDir, deps });

    assert.strictEqual(calls.installClaude, 0);
    const inst = loadInstance(baseDir);
    assert.ok(inst.completed.includes('connected'));
  });
});

describe('runUp — connect failure is non-fatal', () => {
  test('installClaude throwing (e.g. no Python) still reaches the open step; no connected checkpoint; retried next run', async () => {
    const baseDir = tempBase();
    const warnings = [];
    const { deps, calls } = makeDeps({
      installClaude: async () => { throw new Error('No python3 or python found on PATH. Install Python 3.10+ and re-run.'); },
      logger: { error: (m) => warnings.push(m), log() {} },
    });

    await runUp({ args: { yes: true, db: 'embedded', noBrowser: false }, baseDir, deps });

    assert.strictEqual(calls.openBrowser, 1); // step 8 still runs
    assert.ok(warnings.some((m) => /Claude Code not connected: No python3/.test(m)));
    let inst = loadInstance(baseDir);
    assert.ok(!inst.completed.includes('connected')); // failure ≠ completed decision

    // Next `dashclaw up` retries the install; success checkpoints it.
    deps.installClaude = async () => { calls.installClaude++; };
    deps.processAlive = () => false;
    await runUp({ args: { yes: true, db: 'embedded', noBrowser: true }, baseDir, deps });
    assert.strictEqual(calls.installClaude, 1);
    inst = loadInstance(baseDir);
    assert.ok(inst.completed.includes('connected'));
  });
});

describe('runUp — setup failure', () => {
  test('rejects on ok:false and does not checkpoint setup_done', async () => {
    const baseDir = tempBase();
    const { deps } = makeDeps({
      runSetupScript: async () => ({ ok: false, error: 'migrations exploded' }),
    });

    await assert.rejects(
      () => runUp({ args: { yes: true, db: 'embedded', noBrowser: true }, baseDir, deps }),
      /migrations exploded/,
    );
    const inst = loadInstance(baseDir);
    assert.ok(!inst.completed.includes('setup_done'));
  });
});

describe('runUp — --update flag', () => {
  test('re-runs the full pipeline even when all six steps are already completed', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded',
      appDir: join(baseDir, 'app', '9.9.9'), apiKey: 'oc_live_old',
      completed: [...STEPS],
    });

    const { deps, calls } = makeDeps();
    await runUp({ args: { update: true, yes: true, db: 'embedded', noBrowser: true }, baseDir, deps });

    assert.strictEqual(calls.downloadAndExtract, 1);
    assert.strictEqual(calls.runSetupScript, 1);
  });

  test('stops its live recorded process before rebuilding and verifies the served target version', async () => {
    const baseDir = tempBase();
    const previousAppDir = join(baseDir, 'app', '9.9.8');
    const oldProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      oldProcess.once('spawn', resolve);
      oldProcess.once('error', reject);
    });
    saveInstance(baseDir, {
      version: '9.9.8', port: 3000, dbMode: 'embedded',
      appDir: previousAppDir, apiKey: 'oc_live_old', pid: oldProcess.pid,
      completed: [...STEPS],
    });

    const order = [];
    let oldRunning = true;
    const { deps, calls } = makeDeps({
      processAlive: (pid) => pid === oldProcess.pid ? oldRunning : false,
      stopServer: async ({ pid, appDir, expectedVersion }) => {
        calls.stopServer++;
        assert.strictEqual(pid, oldProcess.pid);
        assert.strictEqual(appDir, previousAppDir);
        assert.strictEqual(expectedVersion, '9.9.8');
        order.push('stop');
        oldRunning = false;
        oldProcess.kill();
        await new Promise((resolve) => oldProcess.once('exit', resolve));
      },
      buildApp: () => { calls.buildApp++; order.push('build'); },
      startServer: () => { calls.startServer++; order.push('start'); return { pid: 4242, on: () => {} }; },
      waitForHealth: async ({ expectedVersion }) => {
        order.push(`health:${expectedVersion}`);
        assert.strictEqual(expectedVersion, '9.9.9');
      },
    });

    try {
      await runUp({ args: { update: true, yes: true, db: 'embedded', noBrowser: true }, baseDir, deps });
      assert.deepStrictEqual(order, ['stop', 'build', 'start', 'health:9.9.9']);
      assert.strictEqual(calls.stopServer, 1);
      assert.strictEqual(calls.startServer, 1);
      const inst = loadInstance(baseDir);
      assert.strictEqual(inst.pid, 4242);
      assert.strictEqual(inst.version, '9.9.9');
      assert.strictEqual(inst.update, null);
    } finally {
      if (oldRunning) oldProcess.kill();
    }
  });

  test('a stop failure leaves the previous instance state intact and aborts the update', async () => {
    const baseDir = tempBase();
    const previous = {
      version: '9.9.8', port: 3000, dbMode: 'embedded',
      appDir: join(baseDir, 'app', '9.9.8'), apiKey: 'oc_live_old', pid: 4242,
      completed: [...STEPS],
    };
    saveInstance(baseDir, previous);
    const { deps, calls } = makeDeps({
      processAlive: (pid) => pid === 4242,
      stopServer: async () => { calls.stopServer++; throw new Error('ownership could not be proven'); },
    });

    await assert.rejects(
      () => runUp({ args: { update: true, yes: true, db: 'embedded', noBrowser: true }, baseDir, deps }),
      /ownership could not be proven/,
    );
    assert.strictEqual(calls.downloadAndExtract, 0);
    assert.strictEqual(calls.buildApp, 0);
    assert.strictEqual(calls.startServer, 0);
    assert.deepStrictEqual(loadInstance(baseDir), previous);
  });

  test('a failed new start preserves an explicit manual rollback path without claiming rollback succeeded', async () => {
    const baseDir = tempBase();
    const previousAppDir = join(baseDir, 'app', '9.9.8');
    saveInstance(baseDir, {
      version: '9.9.8', port: 3000, dbMode: 'embedded',
      appDir: previousAppDir, apiKey: 'oc_live_old', completed: [...STEPS],
    });
    const { deps } = makeDeps({
      startServer: () => { throw new Error('new server crashed'); },
    });

    await assert.rejects(
      () => runUp({ args: { update: true, yes: true, db: 'embedded', noBrowser: true }, baseDir, deps }),
      /Update failed: new server crashed.*Previous build remains.*--update --source-dir/s,
    );
    const inst = loadInstance(baseDir);
    assert.strictEqual(inst.pid, null);
    assert.strictEqual(inst.update.state, 'failed');
    assert.strictEqual(inst.update.previousVersion, '9.9.8');
    assert.strictEqual(inst.update.previousAppDir, previousAppDir);
  });
});

describe('runUp — an update keeps the settings file', () => {
  // Returns what the setup step finds in the new folder's .env.local.
  async function update({ args = { update: true }, instance = {}, newEnv } = {}) {
    const baseDir = tempBase();
    const [oldDir, newDir] = ['9.9.8', '9.9.9'].map((v) => join(baseDir, 'app', v));
    for (const dir of [oldDir, newDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(oldDir, '.env.local'), 'ENCRYPTION_KEY=old\nMY_OWN_SETTING=1\n');
    if (newEnv) writeFileSync(join(newDir, '.env.local'), newEnv);
    saveInstance(baseDir, {
      version: '9.9.8', port: 3000, dbMode: 'embedded', appDir: oldDir, apiKey: 'oc_live_old',
      completed: [...STEPS], ...instance,
      ...(instance.update ? { update: { ...instance.update, previousAppDir: oldDir } } : {}),
    });
    let seen;
    const { deps } = makeDeps({
      runSetupScript: async ({ appDir }) => {
        seen = readFileSync(join(appDir, '.env.local'), 'utf8');
        return { ok: true, apiKey: 'oc_live_old' };
      },
    });
    await runUp({ args: { yes: true, db: 'embedded', noBrowser: true, ...args }, baseDir, deps });
    return { seen, old: readFileSync(join(oldDir, '.env.local'), 'utf8') };
  }

  test('setup finds the previous secrets and own lines, and the old file stays', async () => {
    const { seen, old } = await update();
    assert.strictEqual(seen, 'ENCRYPTION_KEY=old\nMY_OWN_SETTING=1\n');
    assert.strictEqual(old, seen);
  });

  test('an interrupted update that a plain `up` resumes keeps them too', async () => {
    const { seen } = await update({ args: {}, instance: { completed: [], update: { state: 'in_progress' } } });
    assert.match(seen, /ENCRYPTION_KEY=old/);
  });

  test('a settings file already in the new folder is not replaced', async () => {
    const { seen } = await update({ newEnv: 'ENCRYPTION_KEY=its-own\n' });
    assert.strictEqual(seen, 'ENCRYPTION_KEY=its-own\n');
  });
});

describe('runUp — bug#3: url-mode skips provisionDatabase on resume', () => {
  test('does not call provisionDatabase when db_ready is done + databaseUrl saved', async () => {
    const baseDir = tempBase();
    const savedUrl = 'postgresql://user:pass@host:5432/db';
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'url',
      appDir: join(baseDir, 'app', '9.9.9'), apiKey: 'oc_live_test',
      databaseUrl: savedUrl,
      completed: [...STEPS],
    });

    const { deps, calls } = makeDeps({ chooseDbMode: async () => 'url' });
    await runUp({ args: { yes: true, noBrowser: true }, baseDir, deps });

    assert.strictEqual(calls.provisionDatabase, 0, 'provisionDatabase must not be called for url-mode resume');
  });

  test('still calls provisionDatabase for url-mode on first run (db_ready not checkpointed)', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'url',
      appDir: join(baseDir, 'app', '9.9.9'),
    });
    checkpoint(baseDir, 'app_fetched');
    checkpoint(baseDir, 'deps_installed');

    const { deps, calls } = makeDeps({ chooseDbMode: async () => 'url' });
    await runUp({ args: { yes: true, noBrowser: true }, baseDir, deps });

    assert.strictEqual(calls.provisionDatabase, 1, 'provisionDatabase must be called on first url-mode run');
  });
});

describe('runUp — bug#9: live pid skips duplicate startServer', () => {
  test('does not call startServer when recorded pid is alive and health ok', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded',
      appDir: join(baseDir, 'app', '9.9.9'), apiKey: 'oc_live_test',
      pid: 4242,
      completed: [...STEPS],
    });

    const { deps, calls } = makeDeps({
      processAlive: (pid) => pid === 4242,
    });

    const result = await runUp({ args: { yes: true, noBrowser: true }, baseDir, deps });

    assert.strictEqual(calls.startServer, 0, 'startServer must not be called when pid is alive');
    assert.strictEqual(result.reusedServer, true, 'reusedServer must be true');
  });

  test('calls startServer when recorded pid is dead', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded',
      appDir: join(baseDir, 'app', '9.9.9'), apiKey: 'oc_live_test',
      pid: 9001,
      completed: [...STEPS],
    });

    const { deps, calls } = makeDeps({
      processAlive: () => false,
    });

    const result = await runUp({ args: { yes: true, noBrowser: true }, baseDir, deps });

    assert.strictEqual(calls.startServer, 1, 'startServer must be called when pid is dead');
    assert.strictEqual(result.reusedServer, false, 'reusedServer must be false');
  });

  test('calls startServer when no pid is recorded', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded',
      appDir: join(baseDir, 'app', '9.9.9'), apiKey: 'oc_live_test',
      completed: [...STEPS],
    });

    const { deps, calls } = makeDeps({ processAlive: () => true });

    const result = await runUp({ args: { yes: true, noBrowser: true }, baseDir, deps });

    assert.strictEqual(calls.startServer, 1, 'startServer must be called when no pid recorded');
    assert.strictEqual(result.reusedServer, false);
  });

  test('falls through to startServer when pid alive but health check fails', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded',
      appDir: join(baseDir, 'app', '9.9.9'), apiKey: 'oc_live_test',
      pid: 4242,
      completed: [...STEPS],
    });

    let healthCallCount = 0;
    const { deps, calls } = makeDeps({
      processAlive: (pid) => pid === 4242,
      // First call (pid alive probe) rejects; second call (after fresh start) resolves.
      waitForHealth: async () => {
        healthCallCount++;
        if (healthCallCount === 1) throw new Error('not yet up');
      },
    });

    const result = await runUp({ args: { yes: true, noBrowser: true }, baseDir, deps });

    assert.strictEqual(calls.startServer, 1, 'startServer must be called when health check fails');
    assert.strictEqual(result.reusedServer, false);
  });
});

describe('runUp — one-time browser sign-in', () => {
  test('fresh start opens /login?ott=<token> so the browser lands signed in', async () => {
    const baseDir = tempBase();
    const opened = [];
    const { deps } = makeDeps({
      mintLoginToken: () => 'tok123',
      openBrowser: (url) => { opened.push(url); },
    });

    await runUp({ args: { yes: true, db: 'embedded', noBrowser: false }, baseDir, deps });

    assert.deepStrictEqual(opened, ['http://localhost:3000/login?ott=tok123&next=%2Fsetup']);
  });

  test('no token minted → falls back to opening /setup', async () => {
    const baseDir = tempBase();
    const opened = [];
    const { deps } = makeDeps({
      openBrowser: (url) => { opened.push(url); },
    });

    await runUp({ args: { yes: true, db: 'embedded', noBrowser: false }, baseDir, deps });

    assert.deepStrictEqual(opened, ['http://localhost:3000/setup']);
  });

  test('reused server never mints a token (env is read at boot, not live)', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded',
      appDir: join(baseDir, 'app', '9.9.9'), apiKey: 'oc_live_test',
      pid: 4242,
      completed: [...STEPS],
    });
    const opened = [];
    let mintCalls = 0;
    const { deps } = makeDeps({
      processAlive: (pid) => pid === 4242,
      mintLoginToken: () => { mintCalls++; return 'tok123'; },
      openBrowser: (url) => { opened.push(url); },
    });

    await runUp({ args: { yes: true, noBrowser: false }, baseDir, deps });

    assert.strictEqual(mintCalls, 0, 'mintLoginToken must not be called for a reused server');
    assert.deepStrictEqual(opened, ['http://localhost:3000/setup']);
  });
});

describe('mintLoginToken', () => {
  test('appends DASHCLAW_LOGIN_OTT=<token>.<expiry> to an existing .env.local', () => {
    const appDir = tempBase();
    writeFileSync(join(appDir, '.env.local'), 'DATABASE_URL=postgresql://x\n');

    const token = mintLoginToken(appDir, { error() {} });

    assert.ok(token, 'must return the minted token');
    const env = readFileSync(join(appDir, '.env.local'), 'utf8');
    const m = env.match(/^DASHCLAW_LOGIN_OTT=([^.\n]+)\.(\d+)$/m);
    assert.ok(m, `.env.local must gain the OTT line, got:\n${env}`);
    assert.strictEqual(m[1], token);
    assert.ok(Number(m[2]) > Date.now(), 'expiry must be in the future');
    assert.match(env, /^DATABASE_URL=postgresql:\/\/x$/m, 'existing lines must survive');
  });

  test('replaces a stale OTT line instead of stacking a second one', () => {
    const appDir = tempBase();
    writeFileSync(join(appDir, '.env.local'), 'DASHCLAW_LOGIN_OTT=old.123\n');

    const token = mintLoginToken(appDir, { error() {} });

    const env = readFileSync(join(appDir, '.env.local'), 'utf8');
    const lines = env.split('\n').filter((l) => l.startsWith('DASHCLAW_LOGIN_OTT='));
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].includes(token));
  });

  test('missing .env.local → returns null (fall back to the password flow)', () => {
    const appDir = join(tempBase(), 'does-not-exist');
    assert.strictEqual(mintLoginToken(appDir, { error() {} }), null);
  });
});

describe('runDown', () => {
  test('no instance → logs and does nothing', async () => {
    const baseDir = tempBase();
    const killCalls = [];
    const logger = { log(m) {}, error() {} };
    const kill = (pid) => { killCalls.push(pid); };
    await runDown({ baseDir, logger, kill });
    assert.strictEqual(killCalls.length, 0);
  });

  test('instance with pid → kill called, pid cleared in instance', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: 9999, dbMode: 'embedded' });
    const killCalls = [];
    const logger = { log() {}, error() {} };
    const kill = (pid) => { killCalls.push(pid); };
    await runDown({ baseDir, logger, kill });
    assert.deepStrictEqual(killCalls, [9999]);
    const inst = loadInstance(baseDir);
    assert.strictEqual(inst.pid, null);
  });

  test('dbMode docker → dockerStop called', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: null, dbMode: 'docker' });
    const dockerCalls = [];
    const logger = { log() {}, error() {} };
    const dockerStop = (container) => { dockerCalls.push(container); };
    await runDown({ baseDir, logger, kill: () => {}, dockerStop });
    assert.deepStrictEqual(dockerCalls, ['dashclaw-pg']);
  });
});
