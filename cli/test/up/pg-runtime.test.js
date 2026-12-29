import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkLibraries, loadBinaries, loadPostgres, pgRuntimeDir, platformPackage, PG_VERSION } from '../../lib/up/pg-runtime.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-pg-'));
const binaries = '@embedded-postgres/linux-x64';

/** What npm leaves behind with --ignore-scripts: the files, without the links. */
function fakeInstall(calls = []) {
  return async (dir) => {
    calls.push(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies);
    const pkg = path.join(dir, 'node_modules', '@embedded-postgres', 'linux-x64');
    fs.mkdirSync(path.join(pkg, 'native', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), '{"type":"module","exports":"./index.js"}');
    fs.writeFileSync(path.join(pkg, 'index.js'), "export const initdb = 'i', pg_ctl = 'c', postgres = 'p';");
    fs.writeFileSync(path.join(pkg, 'native', 'lib', 'libpq.so.5.18'), 'library');
    fs.writeFileSync(path.join(pkg, 'native', 'pg-symlinks.json'), JSON.stringify([
      { source: 'native/lib/libpq.so.5.18', target: 'native/lib/libpq.so.5' },
    ]));
  };
}
const said = [];
const logger = { error: (line) => said.push(line) };

describe('the built in Postgres', () => {
  test('is installed once, with fixed versions and its library links', { skip: process.platform === 'win32' }, async () => {
    const baseDir = temp();
    const calls = [];
    const first = await loadBinaries({ baseDir, logger, binaries, install: fakeInstall(calls) });
    assert.deepStrictEqual(first, { initdb: 'i', pg_ctl: 'c', postgres: 'p' });
    assert.deepStrictEqual(calls, [{ 'embedded-postgres': PG_VERSION, [binaries]: PG_VERSION }]);
    const link = path.join(pgRuntimeDir(baseDir), 'node_modules', binaries, 'native', 'lib', 'libpq.so.5');
    assert.equal(fs.readlinkSync(link), 'libpq.so.5.18');
    assert.equal(fs.readFileSync(link, 'utf8'), 'library');

    await loadBinaries({ baseDir, logger, binaries, install: async () => { throw new Error('installed twice'); } });
  });

  test('a failed install says why, and the next run starts over', async () => {
    const baseDir = temp();
    await assert.rejects(
      loadPostgres({ baseDir, logger, binaries, install: async () => { throw new Error('npm install exited 1.\nENOTFOUND registry'); } }),
      /could not be installed: npm install exited 1\.\nENOTFOUND registry/,
    );
    const calls = [];
    await loadPostgres({ baseDir, logger, binaries, install: async (dir) => { calls.push(dir); } });
    assert.equal(calls.length, 1);
  });

  test('a system without a build is told so', async () => {
    assert.equal(platformPackage({ platform: 'win32', arch: 'x64' }), '@embedded-postgres/windows-x64');
    assert.equal(platformPackage({ platform: 'win32', arch: 'arm64' }), null);
    await assert.rejects(loadPostgres({ baseDir: temp(), binaries: null }), /no built in Postgres is published/);
  });

  test('a package without a list of links (Windows) is left alone', () => {
    linkLibraries(temp());
  });

  test('tests run against the version people get', () => {
    const cli = fileURLToPath(new URL('../../package.json', import.meta.url));
    assert.equal(JSON.parse(fs.readFileSync(cli, 'utf8')).devDependencies['embedded-postgres'], PG_VERSION);
  });
});
