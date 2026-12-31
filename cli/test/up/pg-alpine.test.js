import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasApk, loadAlpineBinaries } from '../../lib/up/pg-alpine.js';
import { relocateBinaries } from '../../lib/up/embedded.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-apk-'));
const logger = { error: () => {} };

/** Stands in for apk: fills the folder it was told to install into. */
function fakeApk(asked, { folders = ['postgresql17'], ownLib = false, release = '17.7-r0' } = {}) {
  return async (args) => {
    asked.push(args);
    const root = args[args.indexOf('--root') + 1];
    for (const folder of folders) {
      const bin = path.join(root, 'usr', 'libexec', folder);
      fs.mkdirSync(bin, { recursive: true });
      for (const name of ['initdb', 'pg_ctl', 'postgres']) {
        fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${folder} ${name} $LD_LIBRARY_PATH $*"\necho "$ICU_DATA" >&2\n`, { mode: 0o755 });
      }
    }
    fs.mkdirSync(path.join(root, 'usr', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(root, 'usr', 'share', 'icu', '78.1'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dev'));
    if (ownLib) fs.mkdirSync(path.join(root, 'lib'));
    else fs.symlinkSync('usr/lib', path.join(root, 'lib'));
    fs.mkdirSync(path.join(root, 'lib', 'apk', 'db'), { recursive: true });
    fs.writeFileSync(path.join(root, 'lib', 'apk', 'db', 'installed'), `P:musl\nV:1.2.6-r7\n\n${folders.map((f) => `C:x\nP:${f}\nV:${release}\nA:x86_64\n`).join('\n')}`);
  };
}

describe('Postgres on Alpine', { skip: process.platform === 'win32' }, () => {
  test('is installed once into a private folder, with the signatures and mirrors of the machine', async () => {
    const baseDir = temp();
    const asked = [];
    const programs = await loadAlpineBinaries({ baseDir, logger, root: false, apk: fakeApk(asked) });
    const dir = path.join(baseDir, 'postgres', 'alpine');
    const [args] = asked;
    assert.equal(args[args.indexOf('--root') + 1], path.join(`${dir}.new`, 'root'));
    assert.equal(args.at(-1), 'postgresql');
    assert.equal(programs.version, 'postgresql17-17.7-r0');
    assert.equal(args[args.indexOf('--keys-dir') + 1], '/etc/apk/keys');
    assert.equal(args[args.indexOf('--repositories-file') + 1], '/etc/apk/repositories');
    assert.ok(args.includes('--no-chown') && !args.some((a) => /allow-untrusted|force/.test(a)));
    assert.deepEqual(fs.readdirSync(path.join(dir, 'native')).sort(), ['bin', 'usr']);
    assert.deepEqual(fs.readdirSync(path.dirname(dir)), ['alpine']);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['installed', 'native']);

    const again = await loadAlpineBinaries({ baseDir, logger, root: false, apk: async () => { throw new Error('installed twice'); } });
    assert.deepEqual(again, programs);
  });

  test('takes the newest version, and the older layout with its own lib folder', async () => {
    const asked = [];
    const baseDir = temp();
    const { initdb } = await loadAlpineBinaries({ baseDir, logger, root: true, apk: fakeApk(asked, { folders: ['postgresql9', 'postgresql16'], ownLib: true }) });
    assert.ok(!asked[0].includes('--no-chown'), 'apk 3 refuses it from root');
    const native = path.join(baseDir, 'postgres', 'alpine', 'native');
    const ran = spawnSync(initdb, ['--one', 'two words'], { encoding: 'utf8' });
    assert.equal(ran.stdout.trim(), `postgresql16 initdb ${native}/usr/lib:${native}/lib --one two words`);
    assert.equal(ran.stderr.trim(), `${native}/usr/share/icu/78.1/`);
  });

  test('an update stays with the major version of the data, and a failed one changes nothing', async () => {
    const baseDir = temp();
    const asked = [];
    await loadAlpineBinaries({ baseDir, logger, root: false, apk: fakeApk(asked) });
    const again = (apk) => loadAlpineBinaries({ baseDir, logger, root: false, update: true, apk });
    const kept = await again(async () => { throw new Error('no network'); });
    assert.equal(kept.version, 'postgresql17-17.7-r0');
    assert.match(execFileSync(kept.initdb, { encoding: 'utf8' }), /^postgresql17 initdb/);
    const updated = await again(fakeApk(asked, { release: '17.8-r0' }));
    assert.equal(asked[1].at(-1), 'postgresql17');
    assert.equal(updated.version, 'postgresql17-17.8-r0');
  });

  test('still runs from the copy that is made for another account as root', async () => {
    const { initdb } = await loadAlpineBinaries({ baseDir: temp(), logger, root: false, apk: fakeApk([]) });
    const runtimeRoot = temp();
    const moved = relocateBinaries({ nativeDir: path.dirname(path.dirname(initdb)), runtimeRoot, version: 'x' });
    assert.match(execFileSync(moved.pg_ctl, ['status'], { encoding: 'utf8' }), new RegExp(`^postgresql17 pg_ctl ${runtimeRoot}/pg-runtime/x/usr/lib:.* status`));
  });

  test('a failed install says why and is tried again', async () => {
    const baseDir = temp();
    await assert.rejects(
      loadAlpineBinaries({ baseDir, logger, root: false, apk: async () => { throw new Error('apk exited 1.\nno such package'); } }),
      /Alpine's package manager could not install Postgres: apk exited 1\.\nno such package/,
    );
    await loadAlpineBinaries({ baseDir, logger, root: false, apk: fakeApk([]) });
  });

  test('knows the package manager by its own version line', () => {
    assert.equal(hasApk({ spawn: () => ({ status: 0, stdout: 'apk-tools 3.0.12-r0, compiled for x86_64.' }) }), true);
    assert.equal(hasApk({ spawn: () => ({ status: 0, stdout: 'Android Package Kit 1.0' }) }), false);
    assert.equal(hasApk({ spawn: () => ({ error: new Error('ENOENT'), status: null }) }), false);
  });
});
