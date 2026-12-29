import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';

import {
  commandLooksLikeDashClawServer,
  defaultProcessAlive,
  defaultTreeAlive,
  killTree,
  posixDescendants,
  readProcessCommand,
  readProcessCwd,
  serverOwnershipProblem,
  stopOwnedServer,
  stopProcess,
} from '../../lib/up/index.js';

const posix = process.platform !== 'win32';
const until = async (check, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
};

describe('update process ownership check', () => {
  it('accepts the recorded Next start command only on the recorded port', () => {
    assert.strictEqual(commandLooksLikeDashClawServer('npx next start -p 3000', 3000), true);
    assert.strictEqual(commandLooksLikeDashClawServer('node C:/app/node_modules/next/dist/bin/next start --port 3000', 3000), true);
    assert.strictEqual(commandLooksLikeDashClawServer('npx next start -p 4000', 3000), false);
  });

  it('rejects unrelated live processes even when their arguments mention the port', () => {
    assert.strictEqual(commandLooksLikeDashClawServer('node worker.js --port 3000', 3000), false);
    assert.strictEqual(commandLooksLikeDashClawServer('postgres -p 3000', 3000), false);
    assert.strictEqual(commandLooksLikeDashClawServer('', 3000), false);
  });

  it('refuses an unrelated recorded pid without sending a kill', async () => {
    let killed = false;
    await assert.rejects(
      () => stopOwnedServer({
        pid: 4242,
        appDir: 'C:/dashclaw/app/9.9.8',
        port: 3000,
        expectedVersion: '9.9.8',
        baseUrl: 'http://localhost:3000',
        processAlive: () => true,
        processCommand: () => 'node unrelated-worker.js --port 3000',
        healthProbe: async () => ({ status: 200, body: { version: '9.9.8' } }),
        kill: () => { killed = true; },
      }),
      /Refusing to stop pid 4242.*does not match/,
    );
    assert.strictEqual(killed, false);
  });

  it('stops and observes exit of a benign child only after command and version evidence agree', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });

    try {
      assert.strictEqual(defaultProcessAlive(child.pid), true);
      await stopOwnedServer({
        pid: child.pid,
        appDir: 'C:/dashclaw/app/9.9.8',
        port: 3000,
        expectedVersion: '9.9.8',
        baseUrl: 'http://localhost:3000',
        processCommand: () => 'npx next start -p 3000',
        healthProbe: async () => ({ status: 200, body: { version: '9.9.8' } }),
        kill: (pid) => process.kill(pid),
      });
      assert.strictEqual(defaultProcessAlive(child.pid), false);
    } finally {
      if (defaultProcessAlive(child.pid)) child.kill();
    }
  });

  it('reads a real benign child command for the ownership decision', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });

    try {
      assert.match(readProcessCommand(child.pid), /setInterval/);
    } finally {
      child.kill();
    }
  });
});

describe('recognising the server this CLI starts', () => {
  it('accepts the launch form: node running the Next entry file on the recorded port', () => {
    const launch = '/usr/local/bin/node /root/.dashclaw/app/9.9.9/node_modules/next/dist/bin/next start -p 3302';
    assert.strictEqual(commandLooksLikeDashClawServer(launch, 3302), true);
    assert.strictEqual(commandLooksLikeDashClawServer(launch, 3000), false);
    const windows = '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\x\\.dashclaw\\app\\9.9.9\\node_modules\\next\\dist\\bin\\next start -p 3000';
    assert.strictEqual(commandLooksLikeDashClawServer(windows, 3000), true);
  });

  it('accepts the title Next gives the running server (observed: "next-server (v16.4.6)" with padding)', () => {
    assert.strictEqual(commandLooksLikeDashClawServer('next-server (v16.4.6)        ', 3302), true);
    assert.strictEqual(commandLooksLikeDashClawServer('next-server', 3302), true);
    assert.strictEqual(commandLooksLikeDashClawServer('node next-server-impostor.js', 3302), false);
    assert.strictEqual(commandLooksLikeDashClawServer('next-serverless start', 3302), false);
  });

  it('the title carries no port, so the working directory decides', () => {
    const title = { pid: 4242, port: 3302, appDir: '/apps/dashclaw', processCommand: () => 'next-server (v16.4.6)' };
    assert.strictEqual(serverOwnershipProblem({ ...title, processCwd: () => '/apps/dashclaw' }), null);
    assert.match(
      serverOwnershipProblem({ ...title, processCwd: () => '/apps/some-other-next-app' }),
      /it runs from \/apps\/some-other-next-app, not from the recorded app directory \/apps\/dashclaw/,
    );
    // Unreadable working directory (Windows): the title stands on its own.
    assert.strictEqual(serverOwnershipProblem({ ...title, processCwd: () => '' }), null);
  });

  it('an unreadable command line is refused, unless the caller accepts that (down)', () => {
    const unreadable = { pid: 4242, port: 3000, appDir: '/app', processCommand: () => '', processCwd: () => '' };
    assert.match(serverOwnershipProblem(unreadable), /does not match the recorded DashClaw server on port 3000/);
    assert.strictEqual(serverOwnershipProblem({ ...unreadable, allowUnreadable: true }), null);
  });

  it('an update refuses a next-server that runs from another directory', async () => {
    let killed = false;
    await assert.rejects(
      () => stopOwnedServer({
        pid: 4242, appDir: '/apps/dashclaw', port: 3000, expectedVersion: '9.9.8', baseUrl: 'http://localhost:3000',
        processAlive: () => true,
        processCommand: () => 'next-server (v16.4.6)',
        processCwd: () => '/apps/blog',
        healthProbe: async () => ({ status: 200, body: { version: '9.9.8' } }),
        kill: () => { killed = true; },
      }),
      /Refusing to stop pid 4242: it runs from \/apps\/blog/,
    );
    assert.strictEqual(killed, false);
  });

  it('reads the working directory of a real child', { skip: process.platform !== 'linux' && process.platform !== 'darwin' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashclaw-cwd-test-'));
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', cwd: dir });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    try {
      assert.ok(await until(() => readProcessCwd(child.pid).endsWith(dir.split('/').pop())));
    } finally {
      child.kill();
    }
  });
});

describe('killTree (injected signals)', () => {
  const recorder = (existing) => {
    const sent = [];
    const kill = (target, signal) => {
      if (!existing.has(target)) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      sent.push([target, signal]);
    };
    return { sent, kill };
  };

  it('signals the whole process group of a server it started', () => {
    const { sent, kill } = recorder(new Set([-500, 500, 501]));
    // 501 is in the group and already covered; 777 left the group and is not.
    killTree(500, 'SIGTERM', { platform: 'linux', kill, descendants: () => [{ pid: 501, pgid: 500 }, { pid: 777, pgid: 777 }] });
    assert.deepStrictEqual(sent, [[-500, 'SIGTERM']]);
  });

  it('a descendant outside the group is signalled on its own', () => {
    const { sent, kill } = recorder(new Set([-500, 500, 777]));
    killTree(500, 'SIGKILL', { platform: 'darwin', kill, descendants: () => [{ pid: 777, pgid: 777 }] });
    assert.deepStrictEqual(sent, [[-500, 'SIGKILL'], [777, 'SIGKILL']]);
  });

  it('a pid that leads no group (older CLI: an npx wrapper) is signalled with every descendant', () => {
    const { sent, kill } = recorder(new Set([1439, 1463, 1464]));
    killTree(1439, 'SIGTERM', {
      platform: 'linux', kill,
      descendants: () => [{ pid: 1463, pgid: 1 }, { pid: 1464, pgid: 1 }],
    });
    assert.deepStrictEqual(sent, [[1439, 'SIGTERM'], [1463, 'SIGTERM'], [1464, 'SIGTERM']]);
  });

  it('throws ESRCH when there was nothing to stop, and surfaces a refusal', () => {
    assert.throws(
      () => killTree(500, 'SIGTERM', { platform: 'linux', kill: recorder(new Set()).kill, descendants: () => [] }),
      (e) => e.code === 'ESRCH',
    );
    const denied = () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); };
    assert.throws(() => killTree(500, 'SIGTERM', { platform: 'linux', kill: denied, descendants: () => [] }), /EPERM/);
  });

  it('never signals pid 1, 0 or a negative number (a group signal to -1 reaches everything)', () => {
    for (const pid of [1, 0, -5, NaN, undefined]) {
      let called = false;
      assert.throws(
        () => killTree(pid, 'SIGTERM', { platform: 'linux', kill: () => { called = true; }, descendants: () => [] }),
        /Refusing to signal/,
      );
      assert.strictEqual(called, false);
    }
  });

  it('Windows walks the tree with taskkill /T /F', () => {
    let argv;
    killTree(4242, 'SIGTERM', { platform: 'win32', taskkill: (args) => { argv = args; return { status: 0 }; } });
    assert.deepStrictEqual(argv, ['/pid', '4242', '/T', '/F']);
    assert.throws(
      () => killTree(4242, 'SIGTERM', { platform: 'win32', taskkill: () => ({ status: 128 }) }),
      /taskkill failed for pid 4242 \(exit 128\)/,
    );
  });

  it('posixDescendants walks children of children', () => {
    const table = [
      { pid: 10, ppid: 1, pgid: 10 }, { pid: 11, ppid: 10, pgid: 10 }, { pid: 12, ppid: 11, pgid: 10 },
      { pid: 20, ppid: 1, pgid: 20 },
    ];
    assert.deepStrictEqual(posixDescendants(10, table).map((r) => r.pid), [11, 12]);
    assert.deepStrictEqual(posixDescendants(20, table), []);
  });
});

describe('killTree and stopProcess (real processes)', { skip: !posix }, () => {
  // A script that starts a grandchild, prints both pids, and stays alive.
  const TREE = `
    const { spawn } = require('node:child_process');
    const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(JSON.stringify({ pid: process.pid, kid: kid.pid }));
    setInterval(() => {}, 1000);
  `;
  const startTree = async (detached) => {
    const child = spawn(process.execPath, ['-e', TREE], { stdio: ['ignore', 'pipe', 'ignore'], detached });
    const pids = await new Promise((resolve, reject) => {
      child.stdout.once('data', (d) => resolve(JSON.parse(String(d))));
      child.once('error', reject);
    });
    return { child, ...pids };
  };
  const exited = (child) => new Promise((resolve) => (child.exitCode !== null || child.signalCode ? resolve() : child.once('exit', resolve)));

  it('a server in its own group: one call ends it and what it started', async () => {
    const tree = await startTree(true);
    try {
      assert.strictEqual(defaultTreeAlive(tree.pid), true);
      killTree(tree.pid);
      await exited(tree.child);
      assert.ok(await until(() => !defaultProcessAlive(tree.kid)), 'the grandchild must be gone too');
      assert.ok(await until(() => !defaultTreeAlive(tree.pid)));
    } finally {
      for (const pid of [tree.pid, tree.kid]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
  });

  it('a wrapper inside our own group (how an older CLI started the server): descendants are found and ended', async () => {
    const tree = await startTree(false);
    try {
      killTree(tree.pid);
      await exited(tree.child);
      assert.ok(await until(() => !defaultProcessAlive(tree.kid)), 'the process under the wrapper must not survive');
    } finally {
      for (const pid of [tree.pid, tree.kid]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
  });

  it('stopProcess ends a server that ignores SIGTERM once the grace period is over', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashclaw-stubborn-'));
    const script = join(dir, 'stubborn.js');
    writeFileSync(script, "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);\n");
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
    try {
      const started = Date.now();
      await stopProcess(child.pid, { timeoutMs: 300 });
      await exited(child);
      assert.strictEqual(child.signalCode, 'SIGKILL');
      assert.ok(Date.now() - started >= 250, 'the polite signal gets its grace period first');
      assert.strictEqual(defaultTreeAlive(child.pid), false);
    } finally {
      try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ }
    }
  });
});
