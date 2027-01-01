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

import { EventEmitter } from 'node:events';

import {
  runUp, runDown, mintLoginToken, closingLines, shellSettingsNote, syncEnvLocalPort, holdUntilExit,
} from '../../lib/up/index.js';
import { chooseDbMode } from '../../lib/up/db.js';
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
    dockerStatus: () => 'absent',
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

  test('runs every step, checkpoints all six, connects, no browser', async () => {
    const baseDir = tempBase();
    const { deps, calls } = makeDeps();
    let installClaudeArg;
    deps.installClaude = async (arg) => { calls.installClaude++; installClaudeArg = arg; };

    await runUp({ args: { yes: true, db: 'embedded', noBrowser: true }, baseDir, deps });

    const inst = loadInstance(baseDir);
    assert.deepStrictEqual([...inst.completed].sort(), [...STEPS].sort());
    assert.strictEqual(installClaudeArg.endpoint, 'http://localhost:3000');
    assert.strictEqual(installClaudeArg.apiKey, 'oc_live_test');
    assert.strictEqual(calls.installClaude, 1);
    assert.strictEqual(calls.openBrowser, 0); // --no-browser
  });
});

describe('runUp: the machine and the shell', () => {
  test('a Node that cannot run the app is refused before any work', async () => {
    const { deps, calls } = makeDeps({ nodeVersion: 'v18.20.8' });
    await assert.rejects(runUp({ args: { yes: true, noBrowser: true }, baseDir: tempBase(), deps }), /needs Node 20\.9 or newer.*v18\.20\.8/);
    assert.strictEqual(calls.downloadAndExtract, 0);
  });

  test('keys of another DashClaw in the shell are pointed out, its own are not', () => {
    const own = { baseUrl: 'http://localhost:3000', apiKey: 'oc_live_own' };
    const note = (env) => shellSettingsNote({ ...own, env });
    assert.equal(note({}), null);
    assert.equal(note({ DASHCLAW_BASE_URL: 'http://localhost:3000/', DASHCLAW_API_KEY: 'oc_live_own' }), null);
    assert.match(note({ DASHCLAW_BASE_URL: 'https://old.example', DASHCLAW_API_KEY: 'oc_live_old' }), /DASHCLAW_BASE_URL and DASHCLAW_API_KEY.*Remove them/);
    assert.doesNotMatch(note({ DASHCLAW_API_KEY: 'oc_live_old' }), /oc_live_old|BASE_URL/);
  });
});

describe('runUp: no database can be started on this system', () => {
  const args = { yes: true, noBrowser: true };
  const refuse = { embeddedUnsupported: () => 'no glibc here' };

  test('says so before downloading anything', async () => {
    const { deps, calls } = makeDeps(refuse);
    await assert.rejects(runUp({ args, baseDir: tempBase(), deps }), /no glibc here/);
    assert.strictEqual(calls.downloadAndExtract, 0);
  });

  test('Docker, a chosen database or an existing install all carry on', async () => {
    const existing = tempBase();
    saveInstance(existing, { dbMode: 'url', databaseUrl: 'postgresql://x' });
    for (const [extra, extraArgs, baseDir] of [
      [{ dockerStatus: () => 'ready' }, {}, tempBase()],
      [{}, { db: 'url' }, tempBase()],
      [{ ownDatabaseUrl: () => 'postgresql://x' }, {}, tempBase()],
      [{}, {}, existing],
    ]) {
      const { deps, calls } = makeDeps({ ...refuse, ...extra });
      await runUp({ args: { ...args, ...extraArgs }, baseDir, deps });
      assert.strictEqual(calls.startServer, 1);
    }
  });
});

describe('runUp: asks Docker only when the answer picks the database', () => {
  const run = async (args, extra = {}, saved = null) => {
    const asked = [];
    let picked = null;
    const { deps } = makeDeps({
      dockerStatus: () => { asked.push('docker'); return 'ready'; },
      chooseDbMode, ownDatabaseUrl: () => '',
      provisionDatabase: async ({ mode }) => { picked = mode; return { databaseUrl: 'postgresql://x', stop: async () => {} }; },
      ...extra,
    });
    const baseDir = tempBase();
    if (saved) saveInstance(baseDir, saved);
    await runUp({ args: { yes: true, noBrowser: true, ...args }, baseDir, deps });
    return [picked, asked.length];
  };

  test('yes, on a machine where Docker comes first', async () => {
    assert.deepStrictEqual(await run({}), ['docker', 1]);
  });

  test('not with a flag, a saved choice, or where the built in Postgres comes first', async () => {
    assert.deepStrictEqual(await run({ db: 'embedded' }), ['embedded', 0]);
    assert.deepStrictEqual(await run({}, {}, { dbMode: 'embedded' }), ['embedded', 0]);
    assert.deepStrictEqual(await run({}, { embeddedFirst: () => true }), ['embedded', 0]);
    assert.deepStrictEqual(await run({ db: 'docker' }, { embeddedFirst: () => true }), ['docker', 0]);
  });
});

describe('runUp: the database starts while the app downloads', () => {
  const args = { yes: true, db: 'embedded', noBrowser: true };

  test('neither waits for the other, and setup waits for both', async () => {
    const order = [];
    let databaseStarted;
    const database = new Promise((resolve) => { databaseStarted = resolve; });
    const { deps } = makeDeps({
      downloadAndExtract: async () => { await database; order.push('app'); return tempBase(); },
      provisionDatabase: async () => { order.push('database'); databaseStarted(); return { databaseUrl: 'postgresql://x', stop: async () => {} }; },
      runSetupScript: () => { order.push('setup'); return { apiKey: 'oc_live_test' }; },
    });
    await runUp({ args, baseDir: tempBase(), deps });
    assert.deepStrictEqual(order, ['database', 'app', 'setup']);
  });

  test('the question about the database comes before the download', async () => {
    const order = [];
    const { deps } = makeDeps({
      chooseDbMode: async () => { order.push('asked'); return 'url'; },
      provisionDatabase: async () => { order.push('address'); return { databaseUrl: 'postgresql://x', stop: async () => {} }; },
      downloadAndExtract: async () => { order.push('download'); return tempBase(); },
    });
    await runUp({ args: { yes: true, noBrowser: true }, baseDir: tempBase(), deps });
    assert.deepStrictEqual(order, ['asked', 'address', 'download']);
  });

  test('a failed download is the error reported, and the database is stopped', async () => {
    const { deps, calls } = makeDeps({ downloadAndExtract: async () => { throw new Error('no network'); } });
    const baseDir = tempBase();
    await assert.rejects(runUp({ args, baseDir, deps }), /no network/);
    assert.strictEqual(calls.stopDb, 1);
    // The next run downloads, and does not set the database up a second time.
    assert.deepStrictEqual(loadInstance(baseDir).completed, ['db_ready']);
  });
});

describe('runUp: a failed run stops the database it started', () => {
  const args = { yes: true, db: 'embedded', noBrowser: true };

  test('setup fails: the database is stopped and the setup error is the one reported', async () => {
    const { deps, calls } = makeDeps({ runSetupScript: async () => ({ ok: false, error: 'setup broke' }) });
    await assert.rejects(runUp({ args, baseDir: tempBase(), deps }), /setup broke/);
    assert.strictEqual(calls.stopDb, 1);
  });

  test('the server never gets healthy: the database is stopped', async () => {
    const { deps, calls } = makeDeps({
      waitForHealth: async () => { throw new Error('never healthy'); },
      stopStartedServer: async () => {},
    });
    await assert.rejects(runUp({ args, baseDir: tempBase(), deps }), /never healthy/);
    assert.strictEqual(calls.stopDb, 1);
  });

  test('a cleanup that fails does not hide the real error', async () => {
    const { deps } = makeDeps({
      provisionDatabase: async () => ({ databaseUrl: 'postgresql://x', stop: async () => { throw new Error('stop failed'); } }),
      runSetupScript: async () => ({ ok: false, error: 'setup broke' }),
    });
    await assert.rejects(runUp({ args, baseDir: tempBase(), deps }), /setup broke/);
  });

  test('a healthy server keeps its database, even when a later step fails', async () => {
    const { deps, calls } = makeDeps({ openBrowser: () => { throw new Error('no browser'); } });
    await runUp({ args: { yes: true, db: 'embedded' }, baseDir: tempBase(), deps }).catch(() => {});
    assert.strictEqual(calls.startServer, 1);
    assert.strictEqual(calls.stopDb, 0);
  });

  test('a live server from an earlier run keeps the database it shares', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: 4242, port: 3000 });
    const { deps, calls } = makeDeps({
      processAlive: () => true,
      runSetupScript: async () => ({ ok: false, error: 'setup broke' }),
    });
    await assert.rejects(runUp({ args, baseDir, deps }), /setup broke/);
    assert.strictEqual(calls.stopDb, 0);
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
      installClaude: async () => { throw new Error('No Python 3.9 or newer on this machine'); },
      logger: { error: (m) => warnings.push(m), log() {} },
    });

    await runUp({ args: { yes: true, db: 'embedded', noBrowser: false }, baseDir, deps });

    assert.strictEqual(calls.openBrowser, 1); // step 8 still runs
    assert.ok(warnings.some((m) => /Claude Code not connected: No Python/.test(m)));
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

// First-run dead end: Docker installed, daemon not usable. `--yes` used to
// pick Docker from `docker --version` alone and die at `docker run`.
describe('runUp — Docker picked automatically but unable to start', () => {
  function dockerFailingDeps(overrides = {}) {
    const modes = [];
    const lines = [];
    const made = makeDeps({
      chooseDbMode: async () => 'docker',
      dockerStatus: () => 'ready',
      provisionDatabase: async ({ mode }) => {
        modes.push(mode);
        if (mode === 'docker') throw new Error('docker run failed: failed to connect to the docker API\nmore detail');
        return { databaseUrl: 'postgresql://embedded', stop: async () => {} };
      },
      logger: { error: (l) => lines.push(l), log: (l) => lines.push(l) },
      ...overrides,
    });
    return { ...made, modes, lines };
  }

  test('--yes with no --db falls back to embedded and records embedded', async () => {
    const baseDir = tempBase();
    const { deps, modes, lines } = dockerFailingDeps();
    await runUp({ args: { yes: true, db: null, noBrowser: true }, baseDir, deps });
    assert.deepStrictEqual(modes, ['docker', 'embedded']);
    assert.strictEqual(loadInstance(baseDir).dbMode, 'embedded', 'the mode that worked is what a resume reuses');
    assert.match(lines.join('\n'), /Docker Postgres could not start \(docker run failed: failed to connect to the docker API\)\. Using embedded Postgres instead\./);
  });

  test('an explicit --db docker is never swapped; the error says how to continue', async () => {
    const baseDir = tempBase();
    const { deps, modes } = dockerFailingDeps();
    await assert.rejects(
      runUp({ args: { yes: true, db: 'docker', noBrowser: true }, baseDir, deps }),
      /Start Docker and run this again, or run it with --db embedded/,
    );
    assert.deepStrictEqual(modes, ['docker']);
    assert.strictEqual(loadInstance(baseDir)?.dbMode, undefined, 'a mode that never worked is not saved');
  });

  test('a saved docker install is never swapped: its data lives in the Docker volume', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { dbMode: 'docker', databaseUrl: 'postgresql://dashclaw:dashclaw@localhost:5433/dashclaw' });
    for (const step of ['app_fetched', 'deps_installed', 'db_ready']) checkpoint(baseDir, step);
    saveInstance(baseDir, { appDir: join(baseDir, 'app', '9.9.9'), version: '9.9.9' });
    const { deps, modes } = dockerFailingDeps();
    await assert.rejects(
      runUp({ args: { yes: true, db: null, noBrowser: true }, baseDir, deps }),
      /Start Docker and run this again/,
    );
    assert.deepStrictEqual(modes, ['docker']);
    assert.strictEqual(loadInstance(baseDir).dbMode, 'docker');
  });

  test('how to stop a detached embedded server is saved for `down`', async () => {
    const baseDir = tempBase();
    const lifecycle = { pgCtl: '/rt/bin/pg_ctl', dataDir: '/rt/data', uid: 65534, gid: 65534 };
    const { deps } = makeDeps({
      provisionDatabase: async () => ({ databaseUrl: 'postgresql://x', stop: async () => {}, embedded: lifecycle }),
    });
    await runUp({ args: { yes: true, db: 'embedded', noBrowser: true }, baseDir, deps });
    assert.deepStrictEqual(loadInstance(baseDir).embedded, lifecycle);
  });
});

describe('the built in Postgres and more than one terminal', () => {
  const EMBEDDED = { pgCtl: '/rt/bin/pg_ctl', dataDir: '/rt/data' };
  const args = { yes: true, db: 'embedded', noBrowser: true };

  test('a run stopped during the first download leaves a database that `down` can stop', async () => {
    const baseDir = tempBase();
    let saved;
    const { deps } = makeDeps({
      provisionDatabase: async ({ onStart }) => {
        onStart(EMBEDDED);
        saved = loadInstance(baseDir); // all that is left when the process ends here
        return { databaseUrl: 'postgresql://x', stop: async () => {}, embedded: EMBEDDED };
      },
    });
    await runUp({ args, baseDir, deps });
    assert.deepStrictEqual(saved.embedded, EMBEDDED);
    saveInstance(baseDir, { dbMode: undefined, pid: null });
    const stopped = [];
    await runDown({ baseDir, logger: { log() {}, error() {} }, stopEmbedded: (l) => { stopped.push(l); return true; } });
    assert.deepStrictEqual(stopped, [EMBEDDED]);
  });

  test('Ctrl+C in a second terminal leaves the database of the first alone', async () => {
    const baseDir = tempBase();
    const { deps, calls } = makeDeps();
    const first = await runUp({ args, baseDir, deps });
    const second = await runUp({ args, baseDir, deps: { ...deps, processAlive: () => true } });
    assert.deepStrictEqual([first.reusedServer, second.reusedServer], [false, true]);
    await second.stopDb();
    assert.strictEqual(calls.stopDb, 0);
    await first.stopDb();
    assert.strictEqual(calls.stopDb, 1);
  });

  test('an update waits for the database of the server it stopped', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { completed: [...STEPS], pid: 4242, appDir: '/old', version: '1.0.0', dbMode: 'embedded', embedded: EMBEDDED });
    const events = [];
    const { deps } = makeDeps({
      processAlive: () => !events.includes('server stopped'),
      stopServer: async () => { events.push('server stopped'); },
      stopEmbedded: (l) => { events.push(['database stopped', l]); },
    });
    const provision = deps.provisionDatabase;
    deps.provisionDatabase = async (opts) => { events.push('database started'); return provision(opts); };
    await runUp({ args: { ...args, update: true }, baseDir, deps });
    assert.deepStrictEqual(events, ['server stopped', ['database stopped', EMBEDDED], 'database started']);
  });
});

describe('runDown — detached embedded Postgres', () => {
  test('stops the recorded server', async () => {
    const baseDir = tempBase();
    const lifecycle = { pgCtl: '/rt/bin/pg_ctl', dataDir: '/rt/data', uid: 65534, gid: 65534 };
    saveInstance(baseDir, { pid: null, dbMode: 'embedded', embedded: lifecycle });
    const stopped = [];
    const lines = [];
    await runDown({
      baseDir, logger: { log: (l) => lines.push(l), error() {} }, kill: () => {},
      stopEmbedded: (l) => { stopped.push(l); return true; },
    });
    assert.deepStrictEqual(stopped, [lifecycle]);
    assert.match(lines.join('\n'), /Stopped embedded Postgres/);
  });

  test('an in-process embedded server (nothing recorded) is left alone', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: null, dbMode: 'embedded' });
    let called = false;
    await runDown({ baseDir, logger: { log() {}, error() {} }, kill: () => {}, stopEmbedded: () => { called = true; return true; } });
    assert.strictEqual(called, false);
  });
});

describe('runDown', () => {
  const quiet = { log() {}, error() {} };
  // A recorded server that is alive, ours, and exits on the first signal.
  function liveServer() {
    const state = { alive: true, signals: [] };
    return {
      state,
      kill: (pid, signal = 'SIGTERM') => { state.signals.push([pid, signal]); state.alive = false; },
      processAlive: () => state.alive,
      ownershipProblem: () => null,
    };
  }

  test('no instance → logs and does nothing', async () => {
    const baseDir = tempBase();
    const killCalls = [];
    await runDown({ baseDir, logger: quiet, kill: (pid) => { killCalls.push(pid); } });
    assert.strictEqual(killCalls.length, 0);
  });

  test('a live recorded server is stopped and forgotten', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: 9999, dbMode: 'embedded', process: { appDir: '/app', port: 3005, version: '9.9.9' } });
    const server = liveServer();
    const lines = [];
    let asked;
    await runDown({
      baseDir, logger: { log: (l) => lines.push(l), error() {} }, ...server,
      ownershipProblem: (q) => { asked = q; return null; },
    });
    assert.deepStrictEqual(server.state.signals, [[9999, 'SIGTERM']]);
    assert.deepStrictEqual(asked, { pid: 9999, port: 3005, appDir: '/app', allowUnreadable: true });
    assert.match(lines.join('\n'), /\[ok\] Stopped server \(pid 9999\)\./);
    const inst = loadInstance(baseDir);
    assert.strictEqual(inst.pid, null);
    assert.strictEqual(inst.process, null);
  });

  test('a server that ignores the polite signal is killed after the grace period', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: 9999, dbMode: 'embedded' });
    const state = { alive: true, signals: [] };
    await runDown({
      baseDir, logger: quiet, graceMs: 30,
      kill: (pid, signal = 'SIGTERM') => { state.signals.push(signal); if (signal === 'SIGKILL') state.alive = false; },
      processAlive: () => state.alive,
      ownershipProblem: () => null,
    });
    assert.deepStrictEqual(state.signals, ['SIGTERM', 'SIGKILL']);
    assert.strictEqual(loadInstance(baseDir).pid, null);
  });

  test('a recorded pid that is no longer running is only forgotten', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: 9999, dbMode: 'embedded' });
    const killCalls = [];
    const lines = [];
    await runDown({
      baseDir, logger: { log: (l) => lines.push(l), error() {} },
      kill: (pid) => { killCalls.push(pid); }, processAlive: () => false,
    });
    assert.deepStrictEqual(killCalls, []);
    assert.match(lines.join('\n'), /Server was not running\./);
    assert.strictEqual(loadInstance(baseDir).pid, null);
  });

  test('a pid that now belongs to another program is never signalled', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: 9999, dbMode: 'embedded', port: 3000 });
    const killCalls = [];
    const lines = [];
    await runDown({
      baseDir, logger: { log: (l) => lines.push(l), error() {} },
      kill: (pid) => { killCalls.push(pid); }, processAlive: () => true,
      ownershipProblem: () => 'its command does not match the recorded DashClaw server on port 3000',
    });
    assert.deepStrictEqual(killCalls, []);
    assert.match(lines.join('\n'), /\[warn\] Left pid 9999 alone: its command does not match/);
    assert.strictEqual(loadInstance(baseDir).pid, null);
  });

  test('a server that cannot be stopped keeps its pid so `down` can be tried again', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: 9999, dbMode: 'embedded' });
    const lines = [];
    await runDown({
      baseDir, logger: { log: (l) => lines.push(l), error() {} }, graceMs: 20,
      kill: () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); },
      processAlive: () => true, ownershipProblem: () => null,
    });
    assert.match(lines.join('\n'), /\[warn\] Could not stop the server \(pid 9999\): kill EPERM/);
    assert.strictEqual(loadInstance(baseDir).pid, 9999);
  });

  test('dbMode docker → dockerStop called', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, { pid: null, dbMode: 'docker' });
    const dockerCalls = [];
    const dockerStop = (container) => { dockerCalls.push(container); };
    await runDown({ baseDir, logger: quiet, kill: () => {}, dockerStop });
    assert.deepStrictEqual(dockerCalls, ['dashclaw-pg']);
  });
});

describe('runUp: port already in use', () => {
  test('a moved port reaches the instance file, setup, the hook endpoint and every printed link', async () => {
    const baseDir = tempBase();
    const lines = [];
    const seen = {};
    const { deps } = makeDeps({
      // Asked twice: before anything is written, and again right before binding.
      choosePort: async ({ port, explicit }) => { (seen.asked ??= []).push({ port, explicit }); return 3001; },
      runSetupScript: async (arg) => { seen.setupPort = arg.port; return { ok: true, apiKey: 'oc_live_test', adminPassword: null }; },
      startServer: ({ port }) => { seen.startPort = port; return { pid: 4242, on: () => {} }; },
      waitForHealth: async ({ baseUrl }) => { seen.healthUrl = baseUrl; },
      installClaude: async ({ endpoint }) => { seen.endpoint = endpoint; },
      syncEnvLocalPort: (_appDir, port) => { seen.envPort = port; },
      mintLoginToken: () => 'tok',
      logger: { error() {}, log: (l) => lines.push(l) },
    });

    const result = await runUp({ args: { yes: true, db: 'embedded', noBrowser: true }, baseDir, deps });

    assert.deepStrictEqual(seen.asked, [{ port: 3000, explicit: false }, { port: 3001, explicit: false }]);
    assert.strictEqual(seen.setupPort, 3001);
    assert.strictEqual(seen.startPort, 3001);
    assert.strictEqual(seen.envPort, 3001);
    assert.strictEqual(seen.healthUrl, 'http://localhost:3001');
    assert.strictEqual(seen.endpoint, 'http://localhost:3001');
    assert.strictEqual(result.baseUrl, 'http://localhost:3001');
    const inst = loadInstance(baseDir);
    assert.strictEqual(inst.port, 3001);
    assert.strictEqual(inst.process.port, 3001);
    assert.strictEqual(inst.connectedEndpoint, 'http://localhost:3001');
    const text = lines.join('\n');
    assert.match(text, /Server running at http:\/\/localhost:3001/);
    assert.match(text, /http:\/\/localhost:3001\/login\?ott=tok/);
    assert.ok(!text.includes(':3000'), `no printed line may still name the old port:\n${text}`);
  });

  test('an explicit --port is passed on as explicit, and a refusal stops before anything is fetched', async () => {
    const baseDir = tempBase();
    const { deps, calls } = makeDeps({
      choosePort: async ({ port, explicit }) => {
        assert.deepStrictEqual({ port, explicit }, { port: 3300, explicit: true });
        throw new Error('Port 3300 is already in use by another program. Stop it, or run this again with a different --port.');
      },
    });
    await assert.rejects(
      () => runUp({ args: { yes: true, db: 'embedded', noBrowser: true, port: 3300 }, baseDir, deps }),
      /Port 3300 is already in use/,
    );
    assert.strictEqual(calls.downloadAndExtract, 0);
    assert.strictEqual(calls.startServer, 0);
  });

  test('our own recorded server on the port is not "another program": the port is not questioned', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded', appDir: join(baseDir, 'app', '9.9.9'),
      apiKey: 'oc_live_test', pid: 4242, process: { appDir: join(baseDir, 'app', '9.9.9'), port: 3000, version: '9.9.9' },
      completed: [...STEPS],
    });
    let asked = 0;
    const { deps } = makeDeps({ processAlive: (pid) => pid === 4242, choosePort: async ({ port }) => { asked++; return port; } });
    const result = await runUp({ args: { yes: true, noBrowser: true }, baseDir, deps });
    assert.strictEqual(result.reusedServer, true);
    assert.strictEqual(asked, 0);
  });

  test('a saved port that got taken: the move is saved and Claude Code is connected to the new address', async () => {
    const baseDir = tempBase();
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded', appDir: join(baseDir, 'app', '9.9.9'),
      apiKey: 'oc_live_test', connectedEndpoint: 'http://localhost:3000', completed: [...STEPS],
    });
    const endpoints = [];
    const { deps } = makeDeps({
      choosePort: async () => 3001,
      installClaude: async ({ endpoint }) => { endpoints.push(endpoint); },
    });
    await runUp({ args: { yes: true, noBrowser: true }, baseDir, deps });
    assert.deepStrictEqual(endpoints, ['http://localhost:3001']);
    const inst = loadInstance(baseDir);
    assert.strictEqual(inst.port, 3001);
    assert.strictEqual(inst.connectedEndpoint, 'http://localhost:3001');
    assert.ok(inst.completed.includes('connected'));
  });

  test('a recorded server that is alive but not answering is stopped before the fresh start', async () => {
    const baseDir = tempBase();
    const appDir = join(baseDir, 'app', '9.9.9');
    saveInstance(baseDir, {
      version: '9.9.9', port: 3000, dbMode: 'embedded', appDir, apiKey: 'oc_live_test',
      pid: 4242, process: { appDir, port: 3000, version: '9.9.9' }, completed: [...STEPS],
    });
    const order = [];
    let health = 0;
    const { deps } = makeDeps({
      processAlive: (pid) => pid === 4242,
      waitForHealth: async () => { if (++health === 1) throw new Error('not answering'); },
      stopStaleServer: async (arg) => { order.push(['stop', arg]); },
      startServer: () => { order.push(['start']); return { pid: 5000, on: () => {} }; },
    });
    await runUp({ args: { yes: true, noBrowser: true }, baseDir, deps });
    assert.deepStrictEqual(order, [['stop', { pid: 4242, port: 3000, appDir }], ['start']]);
    assert.strictEqual(loadInstance(baseDir).pid, 5000);
  });
});

describe('runUp: server that never becomes healthy', () => {
  test('the wait is handed the server child, and a failure stops it and clears the pid', async () => {
    const baseDir = tempBase();
    const child = { pid: 4242, on: () => {}, exitStatus: () => ({ code: 1, signal: null }), outputTail: () => 'boom' };
    const stopped = [];
    let handed;
    const { deps } = makeDeps({
      startServer: () => child,
      waitForHealth: async (arg) => { handed = arg.child; throw new Error('The server exited with code 1 before it was ready.'); },
      stopStartedServer: async (pid) => { stopped.push(pid); },
    });
    await assert.rejects(
      () => runUp({ args: { yes: true, db: 'embedded', noBrowser: true }, baseDir, deps }),
      /exited with code 1 before it was ready/,
    );
    assert.strictEqual(handed, child);
    assert.deepStrictEqual(stopped, [4242]);
    assert.strictEqual(loadInstance(baseDir).pid, null);
  });
});

describe('runUp: first caught action', () => {
  const held = { outcome: 'held', actionId: 'act_1', reason: 'held', command: 'git push --force origin main' };
  function demoDeps(overrides = {}) {
    const lines = [];
    const fired = [];
    const made = makeDeps({
      fireFirstHold: async (arg) => { fired.push(arg); return held; },
      mintLoginToken: () => 'tok',
      logger: { error: (l) => lines.push(l), log: (l) => lines.push(l) },
      ...overrides,
    });
    return { ...made, lines, fired };
  }
  const args = { yes: true, db: 'embedded', noBrowser: true };

  test('fires once the server is healthy, with the instance key, and ends on what was caught and where', async () => {
    const baseDir = tempBase();
    const order = [];
    const { deps, lines, fired } = demoDeps({
      waitForHealth: async () => { order.push('healthy'); },
      fireFirstHold: async (arg) => { order.push('demo'); fired.push(arg); return held; },
      installClaude: async () => { order.push('connect'); },
    });

    await runUp({ args, baseDir, deps });

    assert.deepStrictEqual(order, ['healthy', 'demo', 'connect']);
    assert.deepStrictEqual(fired, [{ baseUrl: 'http://localhost:3000', apiKey: 'oc_live_test' }]);
    const inst = loadInstance(baseDir);
    assert.strictEqual(inst.firstHold.actionId, 'act_1');
    assert.ok(Date.parse(inst.firstHold.at) > 0);
    assert.ok(lines.includes('[ok] First-run demonstration held for approval (a simulated `git push --force origin main`, nothing was run)'));
    assert.deepStrictEqual(lines.slice(-5), [
      '',
      'Caught: a simulated `git push --force origin main` is waiting for your decision. Nothing was run.',
      'Allow or deny it: http://localhost:3000/approvals',
      'Sign in (link valid ~15 min, single use): http://localhost:3000/login?ott=tok&next=%2Fapprovals',
      'Done. First steps: restart Claude Code and its risky commands are held the same way. Other agents connect at http://localhost:3000/connect',
    ]);
  });

  test('the browser opens signed in on the approval, and the used-up link is not printed', async () => {
    const baseDir = tempBase();
    const opened = [];
    const { deps, lines } = demoDeps({ openBrowser: (url) => { opened.push(url); } });
    await runUp({ args: { ...args, noBrowser: false }, baseDir, deps });
    assert.deepStrictEqual(opened, ['http://localhost:3000/login?ott=tok&next=%2Fapprovals']);
    assert.ok(!lines.join('\n').includes('ott='));
    assert.ok(lines.includes('Allow or deny it: http://localhost:3000/approvals   (opening in your browser now)'));
  });

  test('once per instance: a second run does not fire again and claims no catch', async () => {
    const baseDir = tempBase();
    const first = demoDeps();
    await runUp({ args, baseDir, deps: first.deps });
    const second = demoDeps();
    await runUp({ args, baseDir, deps: second.deps });
    assert.strictEqual(first.fired.length, 1);
    assert.strictEqual(second.fired.length, 0);
    assert.ok(!second.lines.join('\n').includes('Caught'));
    assert.match(second.lines.at(-1), /^Done\. First steps: Claude Code is already connected\./);
  });

  test('--no-demo skips it and leaves nothing checkpointed', async () => {
    const baseDir = tempBase();
    const { deps, fired, lines } = demoDeps();
    await runUp({ args: { ...args, noDemo: true }, baseDir, deps });
    assert.strictEqual(fired.length, 0);
    assert.strictEqual(loadInstance(baseDir).firstHold, undefined);
    assert.ok(lines.includes('Sign in (link valid ~15 min, single use): http://localhost:3000/login?ott=tok&next=%2Fsetup'));
  });

  test('no policies seeded: one note, not checkpointed, tried again next run', async () => {
    const baseDir = tempBase();
    const { deps, lines } = demoDeps({ fireFirstHold: async () => ({ outcome: 'no_policies' }) });
    await runUp({ args, baseDir, deps });
    assert.strictEqual(lines.filter((l) => /First-run demonstration skipped: this instance has no policies yet/.test(l)).length, 1);
    assert.strictEqual(loadInstance(baseDir).firstHold, undefined);
    assert.ok(!lines.join('\n').includes('Caught'));

    const next = demoDeps();
    await runUp({ args, baseDir, deps: next.deps });
    assert.strictEqual(next.fired.length, 1);
  });

  test('a failure is one warning line and `up` still finishes', async () => {
    const baseDir = tempBase();
    const { deps, lines, calls } = demoDeps({
      fireFirstHold: async () => { throw new Error('the guard answered HTTP 503\nstack line'); },
    });
    const result = await runUp({ args, baseDir, deps });
    assert.strictEqual(result.baseUrl, 'http://localhost:3000');
    assert.deepStrictEqual(
      lines.filter((l) => /demonstration/i.test(l)),
      ['[warn] First-run demonstration skipped: the guard answered HTTP 503'],
    );
    assert.strictEqual(calls.installClaude, 1);
    assert.match(lines.at(-1), /^Done\. First steps:/);
    assert.strictEqual(loadInstance(baseDir).firstHold, undefined);
  });

  test('not held by the policies: says so once and does not ask again on later runs', async () => {
    const baseDir = tempBase();
    const first = demoDeps({ fireFirstHold: async () => ({ outcome: 'not_held', decision: 'allow' }) });
    await runUp({ args, baseDir, deps: first.deps });
    assert.ok(first.lines.some((l) => /First-run demonstration not held: the guard answered "allow"/.test(l)));
    assert.strictEqual(loadInstance(baseDir).firstHold.actionId, null);
    const second = demoDeps();
    await runUp({ args, baseDir, deps: second.deps });
    assert.strictEqual(second.fired.length, 0);
  });

  test('the held demonstration is followed until answered, and the answer is saved', async () => {
    const baseDir = tempBase();
    const watched = [];
    const { deps } = demoDeps({ watchFirstHold: (arg) => { watched.push(arg); } });
    await runUp({ args, baseDir, deps });
    assert.strictEqual(watched.length, 1);
    assert.strictEqual(watched[0].actionId, 'act_1');
    assert.strictEqual(watched[0].apiKey, 'oc_live_test');
    watched[0].onSettled('approved');
    assert.strictEqual(loadInstance(baseDir).firstHold.settled, 'approved');

    // Answered already: a later run has nothing left to follow.
    const later = demoDeps({ watchFirstHold: (arg) => { watched.push(arg); } });
    await runUp({ args, baseDir, deps: later.deps });
    assert.strictEqual(watched.length, 1);
  });

  test('an unanswered demonstration from an earlier run is followed again', async () => {
    const baseDir = tempBase();
    const watched = [];
    const first = demoDeps({ watchFirstHold: (arg) => { watched.push(arg.actionId); } });
    await runUp({ args, baseDir, deps: first.deps });
    const second = demoDeps({ watchFirstHold: (arg) => { watched.push(arg.actionId); } });
    await runUp({ args, baseDir, deps: second.deps });
    assert.deepStrictEqual(watched, ['act_1', 'act_1']);
    assert.strictEqual(second.fired.length, 0);
  });
});

describe('closingLines', () => {
  test('without a catch it is the sign-in link and the next step', () => {
    assert.deepStrictEqual(
      closingLines({ baseUrl: 'http://localhost:3000', signInUrl: 'http://localhost:3000/login?ott=t&next=%2Fsetup' }),
      [
        'Sign in (link valid ~15 min, single use): http://localhost:3000/login?ott=t&next=%2Fsetup',
        'Done. First steps: connect your agent at http://localhost:3000/connect',
      ],
    );
  });

  test('every variant ends on the "Done. First steps" line that scripts wait for', () => {
    const firstHold = { command: 'git push --force origin main' };
    for (const claude of ['installed', 'already', 'none']) {
      for (const hold of [firstHold, null]) {
        const lines = closingLines({ baseUrl: 'http://localhost:3001', firstHold: hold, claude });
        assert.match(lines.at(-1), /^Done\. First steps: /);
        assert.match(lines.at(-1), /http:\/\/localhost:3001\/connect$/);
      }
    }
  });

  test('no line uses a dash as punctuation', () => {
    for (const heldBy of ['policy', 'demo', 'blocked', 'unknown']) {
      const lines = closingLines({
        baseUrl: 'http://localhost:3000', firstHold: { command: 'git push --force origin main', heldBy },
        signInUrl: 'http://localhost:3000/login?ott=t', browserOpened: true, claude: 'installed',
      });
      for (const line of lines) assert.ok(!/—| - /.test(line), line);
    }
  });

  test('only a hold by the operator\'s own rules is called a catch', () => {
    const opening = (heldBy) => closingLines({
      baseUrl: 'http://localhost:3000', firstHold: { command: 'git push --force origin main', heldBy },
    })[1];
    assert.match(opening('policy'), /^Caught: /);
    assert.match(opening('demo'), /^Held as a demonstration: .*would have let it through/);
    assert.match(opening('blocked'), /^Held as a demonstration: .*block this outright/);
    assert.doesNotMatch(opening('blocked'), /let it through/);
    assert.doesNotMatch(opening('unknown'), /Caught|rules/);
  });
});

describe('syncEnvLocalPort', () => {
  const envIn = (text) => { const dir = tempBase(); writeFileSync(join(dir, '.env.local'), text); return dir; };
  const read = (dir) => readFileSync(join(dir, '.env.local'), 'utf8');
  const quiet = { error() {} };

  test('moves a localhost NEXTAUTH_URL to the real port and leaves every other line alone', () => {
    const dir = envIn('DATABASE_URL=postgresql://x\nNEXTAUTH_URL=http://localhost:3000\nNEXTAUTH_SECRET=s\n');
    assert.strictEqual(syncEnvLocalPort(dir, 3001, quiet), true);
    assert.strictEqual(read(dir), 'DATABASE_URL=postgresql://x\nNEXTAUTH_URL=http://localhost:3001\nNEXTAUTH_SECRET=s\n');
  });

  test('already on the port: untouched', () => {
    const dir = envIn('NEXTAUTH_URL=http://localhost:3001\n');
    assert.strictEqual(syncEnvLocalPort(dir, 3001, quiet), false);
  });

  test('a deployment URL the operator set is never rewritten', () => {
    const dir = envIn('NEXTAUTH_URL=https://dashclaw.example.com\n');
    assert.strictEqual(syncEnvLocalPort(dir, 3001, quiet), false);
    assert.strictEqual(read(dir), 'NEXTAUTH_URL=https://dashclaw.example.com\n');
  });

  test('no .env.local: nothing to do', () => {
    assert.strictEqual(syncEnvLocalPort(join(tempBase(), 'missing'), 3001, quiet), false);
  });
});

describe('holdUntilExit', () => {
  // A stand-in for `process`: records handlers, lets the test deliver a signal.
  const fakeProc = () => { const proc = new EventEmitter(); return proc; };
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  test('Ctrl+C stops the server tree, then the DB, then exits: each exactly once', async () => {
    const proc = fakeProc();
    const child = new EventEmitter();
    child.pid = 4242;
    const events = [];
    const hold = holdUntilExit({ child, stopDb: async () => { events.push('stopDb'); }, reusedServer: false }, {
      proc,
      stop: async (pid) => { events.push(`stop ${pid}`); child.emit('exit', null, 'SIGTERM'); },
      exit: (code) => { events.push(`exit ${code}`); },
    });
    proc.emit('SIGINT');
    proc.emit('SIGINT'); // an impatient second Ctrl+C changes nothing
    await hold;
    await tick();
    assert.deepStrictEqual(events, ['stop 4242', 'stopDb', 'exit 0']);
  });

  test('a closed terminal (SIGHUP) and SIGTERM stop the server too', async () => {
    for (const signal of ['SIGHUP', 'SIGTERM']) {
      const proc = fakeProc();
      const child = new EventEmitter();
      child.pid = 4242;
      const stopped = [];
      const hold = holdUntilExit({ child, stopDb: async () => {}, reusedServer: false }, {
        proc, stop: async (pid) => { stopped.push(pid); child.emit('exit', 0, null); }, exit: () => {},
      });
      proc.emit(signal);
      await hold;
      assert.deepStrictEqual(stopped, [4242], signal);
    }
  });

  test('a server that exits on its own stops the DB and never calls exit', async () => {
    const proc = fakeProc();
    const child = new EventEmitter();
    child.pid = 4242;
    const events = [];
    const hold = holdUntilExit({ child, stopDb: async () => { events.push('stopDb'); }, reusedServer: false }, {
      proc, stop: async () => { events.push('stop'); }, exit: () => { events.push('exit'); },
    });
    child.emit('exit', 1, null);
    await hold;
    assert.deepStrictEqual(events, ['stopDb']);
  });

  test('a reused server is left running on Ctrl+C', async () => {
    const proc = fakeProc();
    const events = [];
    const exited = new Promise((resolve) => {
      holdUntilExit({ child: { pid: 4242, on: () => {} }, stopDb: async () => { events.push('stopDb'); }, reusedServer: true }, {
        proc, stop: async () => { events.push('stop'); }, exit: (code) => { events.push(`exit ${code}`); resolve(); },
      });
    });
    proc.emit('SIGINT');
    await exited;
    assert.deepStrictEqual(events, ['stopDb', 'exit 0']);
  });
});
