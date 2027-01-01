// cli/test/up/embedded.test.js
//
// Tests for cli/lib/up/embedded.js: how the built in Postgres is started and
// stopped, as a normal user and as root. A regression it covers: the first run as root died
// with an unhandled `spawn .../initdb EACCES`, because the account Postgres has
// to run as could not reach binaries and data that live under /root (0700).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  runningAsRoot, lookupAccount, pickAccount, canExecute, canEnter, pickRuntimeRoot,
  dataKey, relocateBinaries, provisionEmbedded, stopRecordedEmbedded,
} from '../../lib/up/embedded.js';

const quietLogger = { error: () => {}, log: () => {} };
const NOBODY = { name: 'nobody', uid: 65534, gid: 65534 };
const ROOTS_FOLDER = () => ({ isDirectory: () => true, uid: 0 });
const BINS = {
  initdb: '/root/.npm/_npx/abc/node_modules/@embedded-postgres/linux-x64/native/bin/initdb',
  pg_ctl: '/root/.npm/_npx/abc/node_modules/@embedded-postgres/linux-x64/native/bin/pg_ctl',
  postgres: '/root/.npm/_npx/abc/node_modules/@embedded-postgres/linux-x64/native/bin/postgres',
};

/**
 * A fake machine: `reachable` decides which paths the unprivileged account can
 * use, `running` whether pg_ctl status finds a server. Records every spawn.
 */
function machine({ reachable = () => false, running = false, initStatus = 0, startStatus = 0 } = {}) {
  const calls = [];
  const spawn = (cmd, args = [], opts = {}) => {
    calls.push({ cmd, args, opts });
    if (cmd === '/bin/sh') return { status: reachable(args[3]) ? 0 : 1 };
    if (cmd === 'cp' || cmd === 'chmod') return { status: 0 };
    if (cmd.endsWith('pg_ctl') && args.includes('status')) return { status: running ? 0 : 3 };
    if (cmd.endsWith('initdb')) return { status: initStatus, stderr: initStatus ? 'initdb: boom' : '' };
    if (cmd.endsWith('pg_ctl') && args.includes('start')) return { status: startStatus };
    if (cmd.endsWith('pg_ctl') && args.includes('stop')) return { status: 0 };
    return { status: 1 };
  };
  const files = new Set();
  const fs = {
    exists: (p) => files.has(p),
    mkdir: (p) => { files.add(p); },
    chown: () => {},
    chmod: () => {},
    write: (p) => { files.add(p); },
    rm: (p) => { files.delete(p); },
  };
  return { spawn, calls, fs, files };
}

describe('runningAsRoot', () => {
  test('true only for uid 0 on POSIX', () => {
    assert.equal(runningAsRoot({ platform: 'linux', getuid: () => 0 }), true);
    assert.equal(runningAsRoot({ platform: 'darwin', getuid: () => 0 }), true);
    assert.equal(runningAsRoot({ platform: 'linux', getuid: () => 1000 }), false);
    assert.equal(runningAsRoot({ platform: 'win32', getuid: undefined }), false);
  });
});

describe('lookupAccount', () => {
  const idSpawn = (table) => (cmd, [flag, name]) => (
    name in table ? { status: 0, stdout: `${table[name][flag === '-u' ? 0 : 1]}\n` } : { status: 1, stdout: '' }
  );

  test('reads uid and gid from id(1)', () => {
    assert.deepStrictEqual(lookupAccount('nobody', { spawn: idSpawn({ nobody: [65534, 65534] }) }), NOBODY);
  });

  test('a missing account is null', () => {
    assert.equal(lookupAccount('postgres', { spawn: idSpawn({}) }), null);
  });

  test('never hands back root', () => {
    assert.equal(lookupAccount('postgres', { spawn: idSpawn({ postgres: [0, 0] }) }), null);
  });

  test('reads the large uid macOS gives nobody', () => {
    const got = lookupAccount('nobody', { spawn: idSpawn({ nobody: [4294967294, 4294967294] }) });
    assert.equal(got.uid, 4294967294);
  });
});

describe('pickAccount', () => {
  test('prefers postgres, then nobody, and never creates an account', () => {
    const only = (names) => (n) => (names.includes(n) ? { name: n, uid: 100, gid: 100 } : null);
    assert.equal(pickAccount({ pgDir: '/x/pg', exists: () => false, lookup: only(['postgres', 'nobody']) }).name, 'postgres');
    assert.equal(pickAccount({ pgDir: '/x/pg', exists: () => false, lookup: only(['nobody']) }).name, 'nobody');
    assert.equal(pickAccount({ pgDir: '/x/pg', exists: () => false, lookup: only([]) }), null);
  });

  test('an existing cluster keeps its owner', () => {
    const got = pickAccount({
      pgDir: '/x/pg', exists: () => true, stat: () => ({ uid: 999, gid: 998 }),
      lookup: () => NOBODY,
    });
    assert.deepStrictEqual({ uid: got.uid, gid: got.gid }, { uid: 999, gid: 998 });
  });

  test('a root-owned leftover directory does not make the cluster run as root', () => {
    const got = pickAccount({ pgDir: '/x/pg', exists: () => true, stat: () => ({ uid: 0, gid: 0 }), lookup: () => NOBODY });
    assert.equal(got.uid, 65534);
  });
});

describe('reachability probes', () => {
  test('run as the account, not as root', () => {
    const { spawn, calls } = machine({ reachable: () => true });
    assert.equal(canExecute('/a/initdb', NOBODY, { spawn }), true);
    assert.equal(canEnter('/a', NOBODY, { spawn }), true);
    for (const c of calls) {
      assert.equal(c.opts.uid, 65534);
      assert.equal(c.opts.gid, 65534);
    }
    // The path travels as an argument, never spliced into the script.
    assert.equal(calls[0].args[1], 'test -x "$1"');
    assert.equal(calls[0].args[3], '/a/initdb');
  });
});

describe('pickRuntimeRoot', () => {
  test('skips a directory that cannot be created or entered', () => {
    const got = pickRuntimeRoot(NOBODY, {
      candidates: ['/ro', '/hidden', '/ok'],
      mkdir: (d) => { if (d === '/ro') throw new Error('EROFS'); },
      lstat: ROOTS_FOLDER,
      chmod: () => {},
      enter: (d) => d === '/ok',
    });
    assert.equal(got, '/ok');
  });

  test('null when nothing works', () => {
    assert.equal(pickRuntimeRoot(NOBODY, { candidates: ['/a'], mkdir: () => {}, lstat: ROOTS_FOLDER, chmod: () => {}, enter: () => false }), null);
  });

  test('a folder somebody else made first, or a link, is not used', () => {
    const lstat = (dir) => ({ isDirectory: () => dir !== '/link', uid: dir === '/theirs' ? 1000 : 0 });
    const touched = [];
    const got = pickRuntimeRoot(NOBODY, {
      candidates: ['/theirs', '/link', '/ours'], mkdir: () => {}, lstat, chmod: (dir) => touched.push(dir), enter: () => true,
    });
    assert.equal(got, '/ours');
    assert.deepStrictEqual(touched, ['/ours']);
  });
});

describe('relocateBinaries', () => {
  test('copies the native tree once and reuses a finished copy', () => {
    const calls = [];
    const done = new Set();
    const opts = {
      nativeDir: '/root/.npm/x/native', runtimeRoot: '/var/lib/dashclaw', version: 'embedded-postgres@18.4.0-beta.17',
      spawn: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0 }; },
      exists: (p) => done.has(p),
      mkdir: () => {}, rm: () => {},
      rename: (from, to) => { done.add(`${to}/bin/initdb`); },
    };
    const first = relocateBinaries(opts);
    assert.equal(first.initdb, '/var/lib/dashclaw/pg-runtime/embedded-postgres_18.4.0-beta.17/bin/initdb');
    assert.equal(calls.filter((c) => c[0] === 'cp').length, 1);
    assert.ok(calls.some((c) => c.join(' ') === 'chmod 755 /var/lib/dashclaw/pg-runtime'), 'reachable under a strict umask too');
    relocateBinaries(opts);
    assert.equal(calls.filter((c) => c[0] === 'cp').length, 1, 'second call does not copy again');
  });

  test('a failed copy throws and names the destination', () => {
    assert.throws(() => relocateBinaries({
      nativeDir: '/n', runtimeRoot: '/var/lib/dashclaw', version: 'v1',
      spawn: () => ({ status: 1 }), exists: () => false, mkdir: () => {}, rm: () => {}, rename: () => {},
    }), /could not copy the Postgres binaries to \/var\/lib\/dashclaw/);
  });
});

describe('provisionEmbedded', () => {
  const base = {
    baseDir: '/root/.dashclaw', pgDir: '/root/.dashclaw/pg', preferredPort: 5433,
    pickPort: async (p) => p, user: 'dashclaw', password: 'dashclaw',
    initdbFlags: ['--encoding=UTF8', '--no-locale'], version: 'embedded-postgres@18.4.0-beta.17',
    logger: quietLogger, bins: BINS, account: NOBODY, runtimeRoots: ['/var/lib/dashclaw'],
  };

  test('HOME under /root: moves binaries and data where the account can reach them', async () => {
    // Nothing under /root is reachable by the account; the runtime root is.
    // pickRuntimeRoot and relocateBinaries touch the real filesystem, so the
    // runtime root is a real temporary directory. It belongs to whoever runs the
    // tests, which is not root on CI, so its owner is stood in for.
    const realRoot = mkdtempSync(join(tmpdir(), 'dashclaw-rootrt-'));
    const m = machine({ reachable: (p) => p.startsWith(realRoot) });
    const spawn = (cmd, args, opts) => {
      // Stand in for `cp -R`: create what the copy would have produced.
      if (cmd === 'cp') mkdirSync(join(args[2], 'bin'), { recursive: true });
      return m.spawn(cmd, args, opts);
    };
    try {
      const out = await provisionEmbedded({ ...base, spawn, run: spawn, fs: { ...m.fs, lstat: ROOTS_FOLDER }, runtimeRoots: [realRoot] });
      assert.equal(out.port, 5433);
      assert.equal(out.reused, false);
      assert.ok(out.pgDir.startsWith(join(realRoot, 'pg-data')), `data moved under the runtime root, got ${out.pgDir}`);
      assert.ok(out.lifecycle.pgCtl.startsWith(join(realRoot, 'pg-runtime')), 'pg_ctl comes from the relocated copy');
      const init = m.calls.find((c) => c.cmd.endsWith('initdb'));
      assert.ok(init, 'initdb ran');
      assert.equal(init.opts.uid, 65534, 'initdb ran as the unprivileged account');
      assert.ok(init.cmd.startsWith(realRoot), 'initdb ran from the relocated copy, not from /root');
      assert.ok(init.args.includes('--encoding=UTF8'));
      const start = m.calls.find((c) => c.cmd.endsWith('pg_ctl') && c.args.includes('start'));
      assert.equal(start.opts.uid, 65534);
      assert.ok(start.args.includes(process.platform === 'win32' ? '-p 5433' : "-p 5433 -k ''"), 'no socket file');
      assert.notEqual(start.opts.env.HOME, '/root');
    } finally {
      rmSync(realRoot, { recursive: true, force: true });
    }
  });

  test('a reachable home keeps binaries and data where they are', async () => {
    const m = machine({ reachable: () => true });
    const out = await provisionEmbedded({ ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', spawn: m.spawn, run: m.spawn, fs: m.fs });
    assert.equal(out.pgDir, '/srv/dc/pg');
    assert.equal(out.lifecycle.pgCtl, BINS.pg_ctl);
    assert.equal(m.calls.some((c) => c.cmd === 'cp'), false, 'no copy when the account can already execute them');
  });

  test('a normal user, on any system: no other account, no copies, nothing changes owner', async () => {
    const m = machine({ reachable: () => false });
    const chowned = [];
    const out = await provisionEmbedded({
      ...base, root: false, account: undefined, baseDir: '/home/me/dc', pgDir: '/home/me/dc/pg',
      spawn: m.spawn, run: m.spawn, fs: { ...m.fs, chown: (p) => chowned.push(p) },
    });
    assert.deepStrictEqual(out.lifecycle, { pgCtl: BINS.pg_ctl, dataDir: '/home/me/dc/pg' });
    assert.deepStrictEqual(chowned, []);
    assert.equal(m.calls.some((c) => c.cmd === 'cp' || 'uid' in c.opts), false);
    assert.equal(m.calls.find((c) => c.args.includes('start')).opts.env.HOME, process.env.HOME);
    await out.stop();
    assert.deepStrictEqual(m.calls.at(-1).args, ['-D', '/home/me/dc/pg', '-m', 'fast', 'stop']);
  });

  test('a server that is already running is reused on its saved port', async () => {
    const m = machine({ reachable: () => true, running: true });
    const out = await provisionEmbedded({
      ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', preferredPort: 5437,
      pickPort: async () => { throw new Error('must not probe for a port'); },
      spawn: m.spawn, run: m.spawn, fs: m.fs,
    });
    assert.equal(out.reused, true);
    assert.equal(out.port, 5437);
    assert.equal(m.calls.some((c) => c.cmd.endsWith('initdb')), false);
  });

  test('an initialised cluster is started without initdb', async () => {
    const m = machine({ reachable: () => true });
    m.files.add('/srv/dc/pg/PG_VERSION');
    await provisionEmbedded({ ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', spawn: m.spawn, run: m.spawn, fs: m.fs });
    assert.equal(m.calls.some((c) => c.cmd.endsWith('initdb')), false);
    assert.equal(m.calls.some((c) => c.cmd.endsWith('pg_ctl') && c.args.includes('start')), true);
  });

  test('initdb failure reports its output and removes the half-made data dir', async () => {
    const m = machine({ reachable: () => true, initStatus: 1 });
    await assert.rejects(
      provisionEmbedded({ ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', spawn: m.spawn, run: m.spawn, fs: m.fs }),
      /initdb failed as "nobody" \(exit 1\)\.\ninitdb: boom/,
    );
    assert.equal(m.files.has('/srv/dc/pg'), false);
  });

  test('without usable shared memory the cluster is made with files instead', async () => {
    const m = machine({ reachable: () => true });
    const inits = [];
    const run = async (cmd, args, opts) => {
      if (!cmd.endsWith('initdb')) return m.spawn(cmd, args, opts);
      inits.push(args.slice(-2));
      return inits.length === 1
        ? { status: 1, stdout: '', stderr: 'FATAL:  could not resize shared memory segment "/PostgreSQL.1": No space left on device' }
        : m.spawn(cmd, args, opts);
    };
    await provisionEmbedded({ ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', spawn: m.spawn, run, fs: m.fs });
    assert.equal(inits.length, 2);
    assert.deepEqual(inits[1], ['--set', 'dynamic_shared_memory_type=mmap']);
  });

  test('a user id without a name is told what to do', async () => {
    const m = machine({ reachable: () => true });
    const run = async () => ({ status: 1, stdout: '', stderr: 'initdb: could not look up effective user ID 4321: user does not exist' });
    await assert.rejects(
      provisionEmbedded({ ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', spawn: m.spawn, run, fs: m.fs }),
      /user id 4321 has no name on this machine.*\/etc\/passwd/,
    );
  });

  test('a system that cannot run the program at all says so', async () => {
    const m = machine({ reachable: () => true });
    const run = async (cmd) => ({ error: Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' });
    await assert.rejects(
      provisionEmbedded({ ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', spawn: m.spawn, run, fs: m.fs }),
      /NixOS.*DASHCLAW_DATABASE_URL/,
    );
  });

  test('a port taken between the probe and the bind moves to the next free port', async () => {
    const m = machine({ reachable: () => true });
    let starts = 0;
    const spawn = (cmd, args, opts) => {
      if (cmd.endsWith('pg_ctl') && args.includes('start')) {
        starts += 1;
        m.calls.push({ cmd, args, opts });
        return { status: starts === 1 ? 1 : 0 };
      }
      return m.spawn(cmd, args, opts);
    };
    const warned = [];
    const out = await provisionEmbedded({
      ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', spawn, run: spawn, fs: m.fs,
      pickPort: async (p) => p,
      readLog: () => 'LOG:  could not bind IPv4 address "127.0.0.1": Address already in use',
      logger: { error: (l) => warned.push(l) },
    });
    assert.equal(out.port, 5434);
    assert.equal(starts, 2);
    assert.match(warned.join('\n'), /Port 5433 was taken while Postgres was starting; trying 5434/);
  });

  test('any other start failure is reported with the server log, without retrying', async () => {
    const m = machine({ reachable: () => true, startStatus: 1 });
    await assert.rejects(
      provisionEmbedded({
        ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', spawn: m.spawn, run: m.spawn, fs: m.fs,
        readLog: () => 'FATAL:  data directory has wrong ownership',
      }),
      /pg_ctl start exited 1\.\nServer log .*wrong ownership/s,
    );
    assert.equal(m.calls.filter((c) => c.cmd.endsWith('pg_ctl') && c.args.includes('start')).length, 1);
  });

  test('the password file never outlives initdb', async () => {
    const m = machine({ reachable: () => true });
    await provisionEmbedded({ ...base, baseDir: '/srv/dc', pgDir: '/srv/dc/pg', spawn: m.spawn, run: m.spawn, fs: m.fs });
    assert.equal([...m.files].some((f) => f.includes('.pw-')), false);
  });

  test('no usable account is a clear instruction, not a stack trace', async () => {
    await assert.rejects(
      provisionEmbedded({ ...base, root: true, account: null }),
      /will not run as root.*--db docker or --db url/s,
    );
  });
});

describe('stopRecordedEmbedded', () => {
  test('stops as the recorded account', () => {
    const calls = [];
    const ok = stopRecordedEmbedded(
      { pgCtl: '/rt/bin/pg_ctl', dataDir: '/rt/data', uid: 65534, gid: 65534 },
      { spawn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0 }; } },
    );
    assert.equal(ok, true);
    assert.deepStrictEqual(calls[0].args, ['-D', '/rt/data', '-m', 'fast', 'stop']);
    assert.equal(calls[0].opts.uid, 65534);
  });

  test('nothing recorded means nothing to stop', () => {
    assert.equal(stopRecordedEmbedded(undefined), false);
    assert.equal(stopRecordedEmbedded({}), false);
  });
});

describe('dataKey', () => {
  test('is stable per state directory and differs between them', () => {
    assert.equal(dataKey('/root/.dashclaw'), dataKey('/root/.dashclaw'));
    assert.notEqual(dataKey('/root/.dashclaw'), dataKey('/root/other'));
    assert.match(dataKey('/root/.dashclaw'), /^[0-9a-f]{12}$/);
  });
});
