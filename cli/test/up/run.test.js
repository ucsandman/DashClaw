// cli/test/up/run.test.js
//
// Tests for cli/lib/up/run.js — waitForHealth polling logic.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';

import {
  appEnv,
  waitForHealth, installDeps, buildApp,
  serverCommand, startServer, trackServer, serverExitMessage,
  checkPortFree, findFreePort, choosePort, dashclawVersionOnPort,
} from '../../lib/up/run.js';

// A stand-in for a spawned server: emits output and exit like a ChildProcess.
function fakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}
const sink = () => { const chunks = []; return { chunks, write: (c) => { chunks.push(String(c)); } }; };

// Occupy a real TCP port for the duration of `fn`.
async function withListener(host, fn) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
  try { return await fn(server.address().port); } finally { await new Promise((r) => server.close(r)); }
}

describe('installDeps — ci→install fallback', () => {
  test('falls back to npm install when npm ci fails', () => {
    const calls = [];
    const runner = (_cmd, args, _opts) => {
      calls.push(args[0]);
      // Fail ci, succeed install
      return { status: args[0] === 'ci' ? 1 : 0 };
    };
    const logger = { error() {} };
    installDeps('/fake/app', logger, runner);
    assert.deepStrictEqual(calls, ['ci', 'install']);
  });

  test('does not attempt install when npm ci succeeds', () => {
    const calls = [];
    const runner = (_cmd, args, _opts) => {
      calls.push(args[0]);
      return { status: 0 };
    };
    const logger = { error() {} };
    installDeps('/fake/app', logger, runner);
    assert.deepStrictEqual(calls, ['ci']);
  });
});

describe('buildApp', () => {
  test('runs npm run build via the injected runner', () => {
    const calls = [];
    const runner = (_cmd, args, _opts) => { calls.push(args); return { status: 0 }; };
    buildApp('/fake/app', { error() {} }, runner);
    assert.deepStrictEqual(calls, [['run', 'build']]);
  });

  test('throws a resume hint when the build fails', () => {
    const runner = () => ({ status: 1 });
    assert.throws(() => buildApp('/fake/app', { error() {} }, runner), /resume/i);
  });
});

describe('waitForHealth', () => {
  test('resolves once /api/health returns 200', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (calls.length < 3) return { status: 503 };
      return { status: 200 };
    };

    await waitForHealth({ baseUrl: 'http://localhost:3999', fetchImpl, timeoutMs: 5000, intervalMs: 1 });

    assert.strictEqual(calls.length, 3);
    assert.strictEqual(calls[0], 'http://localhost:3999/api/health');
  });

  test('throws after the timeout with the last status', async () => {
    const fetchImpl = async () => ({ status: 500 });

    await assert.rejects(
      () => waitForHealth({ baseUrl: 'http://localhost:3999', fetchImpl, timeoutMs: 20, intervalMs: 5 }),
      /health.*500/i,
    );
  });

  test('treats network errors as not-yet-up, not fatal', async () => {
    let callCount = 0;
    const fetchImpl = async () => {
      callCount++;
      if (callCount === 1) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      return { status: 200 };
    };

    await waitForHealth({ baseUrl: 'http://localhost:3999', fetchImpl, timeoutMs: 5000, intervalMs: 1 });

    assert.strictEqual(callCount, 2);
  });

  test('waits until the health endpoint serves the expected rebuilt version', async () => {
    let callCount = 0;
    const fetchImpl = async () => {
      callCount++;
      const version = callCount === 1 ? '9.9.8' : '9.9.9';
      return { status: 200, json: async () => ({ status: 'healthy', version }) };
    };

    await waitForHealth({
      baseUrl: 'http://localhost:3999',
      expectedVersion: '9.9.9',
      fetchImpl,
      timeoutMs: 5000,
      intervalMs: 1,
    });

    assert.strictEqual(callCount, 2);
  });

  test('reports a served-version mismatch instead of accepting HTTP 200', async () => {
    const fetchImpl = async () => ({
      status: 200,
      json: async () => ({ status: 'healthy', version: '9.9.8' }),
    });

    await assert.rejects(
      () => waitForHealth({
        baseUrl: 'http://localhost:3999',
        expectedVersion: '9.9.9',
        fetchImpl,
        timeoutMs: 20,
        intervalMs: 5,
      }),
      /served version 9\.9\.8; expected 9\.9\.9/i,
    );
  });
});

describe('serverCommand: how the server is launched', () => {
  test('runs the Next entry file with node itself: no npx wrapper, no shell', () => {
    const launch = serverCommand({ appDir: '/app', port: 3005, exists: () => true, execPath: '/usr/bin/node' });
    assert.strictEqual(launch.cmd, '/usr/bin/node');
    assert.deepStrictEqual(launch.args, [join('/app', 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', '3005']);
    assert.deepStrictEqual(launch.opts, {});
  });

  test('falls back to npx when the app tree has no Next entry file', () => {
    const launch = serverCommand({ appDir: '/app', port: 3005, exists: () => false });
    assert.match([launch.cmd, ...launch.args].join(' '), /^npx next start -p 3005$/);
  });
});

describe('startServer', () => {
  const start = (platform) => {
    const seen = {};
    const child = fakeChild();
    const out = sink();
    const err = sink();
    const result = startServer({
      appDir: '/app', port: 3005, logger: { error() {} }, platform, out, err,
      spawn: (cmd, args, opts) => { Object.assign(seen, { cmd, args, opts }); return child; },
    });
    return { seen, child, result, out, err };
  };

  test('Linux and macOS: the server leads its own process group', () => {
    const { seen } = start('linux');
    assert.strictEqual(seen.opts.detached, true);
    assert.strictEqual(seen.opts.cwd, '/app');
    assert.deepStrictEqual(seen.opts.stdio, ['ignore', 'pipe', 'pipe']);
    assert.strictEqual(start('darwin').seen.opts.detached, true);
  });

  test('Windows: not detached (taskkill /T walks the tree; detached opens a console)', () => {
    const { seen } = start('win32');
    assert.strictEqual(seen.opts.detached, false);
    assert.strictEqual(seen.opts.windowsHide, true);
  });

  test('passes server output through and keeps its last lines', () => {
    const { child, result, out, err } = start('linux');
    child.stdout.emit('data', 'ready on 3005\n');
    child.stderr.emit('data', 'Error: boom\n   at x\n');
    assert.deepStrictEqual(out.chunks, ['ready on 3005\n']);
    assert.deepStrictEqual(err.chunks, ['Error: boom\n   at x\n']);
    assert.strictEqual(result.outputTail(2), 'Error: boom\n   at x');
    assert.strictEqual(result.exitStatus(), null);
  });
});

describe('startServer launch override', () => {
  test('a caller can start an app tree that launches differently, with the same group and pipes', () => {
    let seen;
    const spawn = (cmd, args, opts) => { seen = { cmd, args, opts }; return fakeChild(); };
    startServer({
      appDir: '/app', port: 3302, logger: { error() {} }, spawn, platform: 'linux', out: sink(), err: sink(),
      launch: { cmd: '/usr/bin/node', args: ['dashclaw-server.js', '-p', '3302'], opts: { env: { PORT: '3302' } } },
    });
    assert.strictEqual(seen.cmd, '/usr/bin/node');
    assert.deepStrictEqual(seen.args, ['dashclaw-server.js', '-p', '3302']);
    assert.strictEqual(seen.opts.cwd, '/app');
    assert.strictEqual(seen.opts.detached, true);
    assert.deepStrictEqual(seen.opts.env, { PORT: '3302' });
  });
});

describe('trackServer', () => {
  test('exitStatus reports code and signal once the output has drained', () => {
    const child = trackServer(fakeChild(), { out: sink(), err: sink() });
    child.emit('exit', 1, null);
    child.stderr.emit('data', 'last words\n'); // output can still arrive after exit
    child.emit('close', 1, null);
    assert.deepStrictEqual(child.exitStatus(), { code: 1, signal: null });
    assert.strictEqual(child.outputTail(), 'last words');
  });

  test('a failed spawn counts as an exit', () => {
    const child = trackServer(fakeChild(), { out: sink(), err: sink() });
    child.emit('error', new Error('spawn node ENOENT'));
    assert.strictEqual(child.exitStatus().error, 'spawn node ENOENT');
  });

  test('a write error on a closed terminal does not throw into the server stream', () => {
    const broken = { write() { throw new Error('EPIPE'); } };
    const child = trackServer(fakeChild(), { out: broken, err: broken });
    assert.doesNotThrow(() => child.stdout.emit('data', 'x\n'));
    assert.strictEqual(child.outputTail(), 'x');
  });
});

describe('waitForHealth: a server that exits is reported at once', () => {
  const dead = (exit, tail) => ({ exitStatus: () => exit, outputTail: () => tail });

  test('fails immediately with the exit code and the last server output', async () => {
    let probes = 0;
    const fetchImpl = async () => { probes++; throw new Error('ECONNREFUSED'); };
    const started = Date.now();
    await assert.rejects(
      () => waitForHealth({
        baseUrl: 'http://localhost:3999', fetchImpl, timeoutMs: 60_000, intervalMs: 1000,
        child: dead({ code: 1, signal: null }, 'Error: Cannot find module x\n    at load'),
      }),
      (e) => {
        assert.match(e.message, /exited with code 1 before it was ready/);
        assert.match(e.message, /Last server output:\n {2}Error: Cannot find module x\n {6}at load/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 2000, 'must not wait out the timeout');
    assert.strictEqual(probes, 0);
  });

  test('names the port when the server died on EADDRINUSE', async () => {
    await assert.rejects(
      () => waitForHealth({
        baseUrl: 'http://localhost:3999', fetchImpl: async () => ({ status: 200 }), timeoutMs: 5000, intervalMs: 1,
        child: dead({ code: 1, signal: null }, 'Error: listen EADDRINUSE: address already in use :::3999'),
      }),
      /Port 3999 is already in use\. Stop the program using it, or run this again with --port <n>\./,
    );
  });

  test('another program answering 200 on the port does not hide our dead server', async () => {
    let exit = null;
    const child = { exitStatus: () => exit, outputTail: () => 'crashed' };
    const fetchImpl = async () => { exit = { code: null, signal: 'SIGKILL' }; return { status: 200 }; };
    await assert.rejects(
      () => waitForHealth({ baseUrl: 'http://localhost:3999', fetchImpl, timeoutMs: 5000, intervalMs: 1, child }),
      /was stopped by SIGKILL before it was ready/,
    );
  });

  test('a running server is waited for as before', async () => {
    let calls = 0;
    const fetchImpl = async () => (++calls < 3 ? { status: 503 } : { status: 200 });
    await waitForHealth({
      baseUrl: 'http://localhost:3999', fetchImpl, timeoutMs: 5000, intervalMs: 1,
      child: { exitStatus: () => null, outputTail: () => '' },
    });
    assert.strictEqual(calls, 3);
  });

  test('serverExitMessage covers a failed spawn', () => {
    assert.match(serverExitMessage({ error: 'spawn ENOENT' }, '', '3000'), /could not be started \(spawn ENOENT\)/);
  });
});

describe('checkPortFree (real sockets)', () => {
  test('a port with a listener on 127.0.0.1 is not free; after it closes it is', async () => {
    let port;
    await withListener('127.0.0.1', async (taken) => {
      port = taken;
      assert.deepStrictEqual(await checkPortFree(taken), { free: false, code: 'EADDRINUSE' });
    });
    assert.deepStrictEqual(await checkPortFree(port), { free: true });
  });

  test('a port held on every address is not free', async () => {
    await withListener(undefined, async (taken) => {
      assert.strictEqual((await checkPortFree(taken)).free, false);
    });
  });
});

describe('findFreePort', () => {
  test('returns the first free port at or after the start', async () => {
    const asked = [];
    const isFree = async (p) => { asked.push(p); return p === 3003; };
    assert.strictEqual(await findFreePort(3001, { isFree }), 3003);
    assert.deepStrictEqual(asked, [3001, 3002, 3003]);
  });

  test('gives up after the span', async () => {
    assert.strictEqual(await findFreePort(3001, { isFree: async () => false, span: 5 }), null);
  });
});

describe('choosePort', () => {
  const taken = async () => ({ free: false, code: 'EADDRINUSE' });
  const quiet = { log() {} };

  test('a free port is kept and nothing is said', async () => {
    const lines = [];
    const port = await choosePort({ port: 3000, logger: { log: (l) => lines.push(l) }, checkFree: async () => ({ free: true }) });
    assert.strictEqual(port, 3000);
    assert.deepStrictEqual(lines, []);
  });

  test('a taken default port moves to the next free one and says so in one line', async () => {
    const lines = [];
    const port = await choosePort({
      port: 3000, explicit: false, logger: { log: (l) => lines.push(l) },
      checkFree: taken, findFree: async (start) => { assert.strictEqual(start, 3001); return 3002; }, identify: async () => null,
    });
    assert.strictEqual(port, 3002);
    assert.deepStrictEqual(lines, ['[note] Port 3000 is already in use by another program. Using port 3002 instead.']);
  });

  test('says when the other program is a DashClaw server', async () => {
    const lines = [];
    await choosePort({
      port: 3000, logger: { log: (l) => lines.push(l) },
      checkFree: taken, findFree: async () => 3001, identify: async () => '9.9.9',
    });
    assert.match(lines[0], /in use by another DashClaw server \(version 9\.9\.9\)\. Using port 3001 instead\./);
  });

  test('an explicit --port is never moved: it stops with the fix', async () => {
    await assert.rejects(
      () => choosePort({ port: 3300, explicit: true, logger: quiet, checkFree: taken, findFree: async () => 3301, identify: async () => null }),
      /^Error: Port 3300 is already in use by another program\. Stop it, or run this again with a different --port\.$/,
    );
  });

  test('no free port nearby stops with the fix', async () => {
    await assert.rejects(
      () => choosePort({ port: 3000, logger: quiet, checkFree: taken, findFree: async () => null, identify: async () => null }),
      /so are the next 20 ports\. Run this again with --port <n>\./,
    );
  });

  test('a port that needs administrator rights stops with the fix', async () => {
    await assert.rejects(
      () => choosePort({ port: 80, explicit: true, logger: quiet, checkFree: async () => ({ free: false, code: 'EACCES' }) }),
      /Port 80 cannot be opened without administrator rights/,
    );
  });

  test('end to end on real sockets: a held port is passed over', async () => {
    await withListener('127.0.0.1', async (held) => {
      const lines = [];
      const port = await choosePort({ port: held, logger: { log: (l) => lines.push(l) }, identify: async () => null });
      assert.notStrictEqual(port, held);
      assert.ok(port > held && port < held + 20);
      assert.match(lines[0], new RegExp(`Port ${held} is already in use by another program\\. Using port ${port} instead\\.`));
    });
  });
});

describe('dashclawVersionOnPort', () => {
  test('returns the version a DashClaw health endpoint reports, else null', async () => {
    assert.strictEqual(await dashclawVersionOnPort(3000, { probe: async () => ({ status: 200, body: { version: '9.9.9' } }) }), '9.9.9');
    assert.strictEqual(await dashclawVersionOnPort(3000, { probe: async () => ({ status: 200, body: { ok: true } }) }), null);
    assert.strictEqual(await dashclawVersionOnPort(3000, { probe: async () => { throw new Error('refused'); } }), null);
  });
});

// Next.js reports usage to telemetry.nextjs.org from build and start unless
// told not to. A proxy only install here logged a dozen refused connections to
// that host from the user's machine.
describe('appEnv', () => {
  test('turns Next.js telemetry off for the app processes', () => {
    assert.equal(appEnv({ PATH: '/bin' }).NEXT_TELEMETRY_DISABLED, '1');
    assert.equal(appEnv({ PATH: '/bin' }).PATH, '/bin');
  });

  test('an operator who set the variable keeps their choice', () => {
    assert.equal(appEnv({ NEXT_TELEMETRY_DISABLED: '0' }).NEXT_TELEMETRY_DISABLED, '0');
  });

  test("a server keeps its own settings when the shell holds another project's", () => {
    const appDir = fs.mkdtempSync(join(os.tmpdir(), 'dashclaw-env-'));
    fs.writeFileSync(join(appDir, '.env.local'), '# written by setup\nDATABASE_URL=postgresql://own\nexport NEXTAUTH_SECRET="own"\nPORT=1\nENCRYPTION_KEY=same\nDASHCLAW_CLOSED_ENROLLMENT=\n');
    let seen;
    const said = [];
    startServer({
      appDir, port: 3302, logger: { error: (line) => said.push(line) }, out: sink(), err: sink(),
      launch: { cmd: 'node', args: [], opts: { env: { PORT: '3302', PATH: '/bin', DATABASE_URL: 'postgresql://other', NEXTAUTH_SECRET: 'other', ENCRYPTION_KEY: 'same', DASHCLAW_CLOSED_ENROLLMENT: 'true', REDIS_URL: 'redis://mine' } } },
      spawn: (cmd, args, opts) => { seen = opts.env; return fakeChild(); },
    });
    assert.deepEqual(seen, { PORT: '3302', PATH: '/bin', DASHCLAW_CLOSED_ENROLLMENT: 'true', REDIS_URL: 'redis://mine' }, 'an empty line sets nothing');
    const note = said.find((line) => line.startsWith('[note]'));
    assert.match(note, /Not using DATABASE_URL, NEXTAUTH_SECRET from your shell/);
    assert.doesNotMatch(note, /postgresql|other/);
  });

  test('the build and the server both get it', () => {
    const seen = [];
    buildApp('/app', { error() {} }, (cmd, args, opts) => { seen.push(opts.env); return { status: 0 }; });
    const child = new EventEmitter();
    startServer({
      appDir: '/app', port: 3999, logger: { error() {} },
      launch: { cmd: 'node', args: [], opts: {} },
      spawn: (cmd, args, opts) => { seen.push(opts.env); return child; },
    });
    assert.equal(seen.length, 2);
    for (const env of seen) assert.equal(env.NEXT_TELEMETRY_DISABLED, '1');
  });
});
