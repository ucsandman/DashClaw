import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkLibraries, loadBinaries, pgRuntimeDir, platformPackage, PG_VERSION } from '../../lib/up/pg-runtime.js';
import { pack } from '../helpers/archives.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-pg-'));
const binaries = '@embedded-postgres/linux-x64';
const logger = { error: () => {} };

/** Stands in for `npm pack`: leaves an archive laid out like the published ones. */
function fakePack(asked = [], leftOut = '') {
  return async (spec, dir) => {
    asked.push(spec);
    const from = temp();
    for (const [name, body] of Object.entries({
      'package.json': '{}',
      'native/bin/initdb': 'program',
      'native/bin/initdb.exe': 'program',
      'native/lib/libpq.so.5.18': 'library',
      'native/lib/postgresql/plpgsql.so': 'library',
      'native/lib/pkgconfig/libpq.pc': 'unused',
      'native/include/libpq-fe.h': 'unused',
      'native/share/postgresql/timezone/Europe/Paris': 'zone',
      'native/share/postgresql/extension/plpgsql.control': 'used',
      'native/share/extension/cube.control': 'unused',
      'native/lib/libpq.lib': 'unused',
      'native/bin/wxbase3210u_vc_x64_custom.dll': 'unused',
      'native/share/postgresql/locale/fr/LC_MESSAGES/initdb.mo': 'unused',
      'native/share/locale/fr/LC_MESSAGES/initdb.mo': 'unused',
      'native/pg-symlinks.json': JSON.stringify([{ source: 'native/lib/libpq.so.5.18', target: 'native/lib/libpq.so.5' }]),
    })) {
      if (leftOut && name.startsWith(leftOut)) continue;
      fs.mkdirSync(path.dirname(path.join(from, 'package', name)), { recursive: true });
      fs.writeFileSync(path.join(from, 'package', name), body);
    }
    return pack(from, 'package').file;
  };
}

describe('the built in Postgres', () => {
  test('is fetched once, in a fixed version, with its library links and without unused files', { skip: process.platform === 'win32' }, async () => {
    const baseDir = temp();
    const asked = [];
    const programs = await loadBinaries({ baseDir, logger, binaries, pack: fakePack(asked) });
    const dir = pgRuntimeDir(baseDir);
    assert.deepStrictEqual(asked, [`${binaries}@${PG_VERSION}`]);
    assert.equal(programs.initdb, path.join(dir, 'native', 'bin', 'initdb'));
    assert.equal(fs.readFileSync(programs.initdb, 'utf8'), 'program');
    assert.equal(fs.readlinkSync(path.join(dir, 'native', 'lib', 'libpq.so.5')), 'libpq.so.5.18');

    const files = fs.readdirSync(dir, { recursive: true }).map(String);
    assert.ok(files.includes(path.join('native', 'share', 'postgresql', 'timezone', 'Europe', 'Paris')));
    assert.ok(files.includes(path.join('native', 'lib', 'postgresql', 'plpgsql.so')));
    assert.ok(files.includes(path.join('native', 'share', 'postgresql', 'extension', 'plpgsql.control')));
    assert.deepStrictEqual(files.filter((f) => /\.(?:mo|h|pc|tgz|lib|dll)$|cube/.test(f)), []);

    const again = await loadBinaries({ baseDir, logger, binaries, pack: async () => { throw new Error('fetched twice'); } });
    assert.deepStrictEqual(again, programs);
  });

  test('has .exe programs on Windows', async () => {
    const baseDir = temp();
    const { pg_ctl } = await loadBinaries({ baseDir, logger, binaries, platform: 'win32', pack: fakePack() });
    assert.equal(path.basename(pg_ctl), 'pg_ctl.exe');
  });

  test('a package without the programs is not taken for an installed one', async () => {
    const baseDir = temp();
    await assert.rejects(loadBinaries({ baseDir, logger, binaries, pack: fakePack([], 'native/bin') }), /holds no initdb/);
    const { initdb } = await loadBinaries({ baseDir, logger, binaries, pack: fakePack() });
    assert.ok(fs.existsSync(initdb));
  });

  test('a failed fetch says why, and the next run starts over', async () => {
    const baseDir = temp();
    await assert.rejects(
      loadBinaries({ baseDir, logger, binaries, pack: async () => { throw new Error('npm pack exited 1.\nENOTFOUND registry'); } }),
      /could not be installed: npm pack exited 1\.\nENOTFOUND registry/,
    );
    const asked = [];
    await loadBinaries({ baseDir, logger, binaries, pack: fakePack(asked) });
    assert.equal(asked.length, 1);
  });

  test('a system without a build is told so', async () => {
    assert.equal(platformPackage({ platform: 'win32', arch: 'x64' }), '@embedded-postgres/windows-x64');
    assert.equal(platformPackage({ platform: 'win32', arch: 'arm64' }), '@embedded-postgres/windows-x64', 'Windows on ARM runs x64 programs');
    assert.equal(platformPackage({ platform: 'win32', arch: 'ia32' }), null);
    await assert.rejects(loadBinaries({ baseDir: temp(), binaries: null }), /no built in Postgres is published/);
  });

  test('a package without a list of links (Windows) is left alone', () => {
    linkLibraries(temp());
  });
});
