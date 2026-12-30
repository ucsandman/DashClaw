// The prebuilt server carries Next and the built app as one file of modules.
// These run the real loader in its own Node process, as the server does.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { packModules } from '../../scripts/prebuilt/pack-modules.mjs';

function stage(files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dashclaw packed ü ')));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

function run(dir, body) {
  writeFileSync(join(dir, 'entry.js'), `require('./dashclaw-modules.cjs');\n${body}`);
  const res = spawnSync(process.execPath, ['entry.js'], { cwd: dir, encoding: 'utf8' });
  expect(res.stderr).toBe('');
  return JSON.parse(res.stdout);
}

const NEXT = 'node_modules/next';
const FILES = {
  [`${NEXT}/package.json`]: '{"name":"next","version":"16.0.0","main":"./dist/server/next.js"}',
  [`${NEXT}/dist/server/next.js`]: "module.exports = { file: __filename, main: require.main === module, sibling: require('./sibling'), up: require('../lib'), json: require('../data.json') };",
  [`${NEXT}/dist/server/sibling.js`]: "exports.name = 'sibling é';",
  [`${NEXT}/dist/lib/index.js`]: "exports.name = 'folder';",
  [`${NEXT}/dist/data.json`]: '{"n":1}',
  [`${NEXT}/dist/compiled/ws/package.json`]: '{"main":"main.js"}',
  [`${NEXT}/dist/compiled/ws/main.js`]: "exports.name = 'ws';",
  [`${NEXT}/dist/compiled/zod/package.json`]: '{"main":"index.cjs"}',
  [`${NEXT}/dist/compiled/zod/index.cjs`]: "exports.name = 'zod';",
  [`${NEXT}/dist/esm/module.js`]: "export const name = 'es module';",
  'node_modules/other/index.js': "exports.name = 'other';",
  '.next/server/chunks/[root]__1.js': "exports.chunk = require('next/dist/server/sibling').name;",
  '.next/server/app/api/x/route.js': "module.exports = require('../../../chunks/[root]__1.js');",
  '.next/server/app/page_client-reference-manifest.js': 'globalThis.M = 1;',
  '.next/server/app/index.html': '<p>page</p>',
  '.next/server/app-paths-manifest.json': '{}',
};

describe('packed modules of the prebuilt server', () => {
  it('leaves nothing behind but what require() cannot serve from the pack', () => {
    const dir = stage(FILES);
    expect(packModules(dir)).toBe(9);
    const left = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
    expect(left).toEqual([
      'app-paths-manifest.json', 'dashclaw-modules.bin', 'dashclaw-modules.cjs', 'index.cjs', 'index.html', 'index.js',
      'module.js', 'package.json', 'package.json',
    ]);
    expect(existsSync(join(dir, '.next', 'server', 'chunks')), 'empty folders go too').toBe(false);
  });

  it('answers require() as the unpacked tree would', () => {
    const dir = stage(FILES);
    packModules(dir);
    const out = run(dir, `
      const path = require('node:path');
      const next = require('next');
      const fail = (request) => { try { require(request); return null; } catch (e) { return e.code; } };
      console.log(JSON.stringify({
        next,
        version: require('next/package.json').version,
        same: require('next/dist/server/sibling') === require(path.join(__dirname, 'node_modules/next/dist/server/sibling.js')),
        ws: require('next/dist/compiled/ws').name, zod: require('next/dist/compiled/zod').name, other: require('other').name,
        route: require(path.join(__dirname, '.next/server/app/api/x/route.js')).chunk,
        resolved: path.relative(__dirname, require.resolve('next/dist/lib')).split(path.sep).join('/'),
        missing: [fail('next/dist/nothing'), fail('./nothing'), fail('nothing')],
      }));
    `);
    expect(out.next).toEqual({
      file: join(dir, NEXT, 'dist', 'server', 'next.js'), main: false,
      sibling: { name: 'sibling é' }, up: { name: 'folder' }, json: { n: 1 },
    });
    expect(out).toMatchObject({
      version: '16.0.0', same: true, ws: 'ws', zod: 'zod', other: 'other', route: 'sibling é',
      resolved: `${NEXT}/dist/lib/index.js`, missing: ['MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'],
    });
  });

  it('gives Next the files it reads as text, and leaves other reads alone', () => {
    const dir = stage(FILES);
    packModules(dir);
    const out = run(dir, `
      const fs = require('node:fs'); const path = require('node:path');
      const at = (name) => path.join(__dirname, '.next/server/app', name);
      let missing; try { fs.readFileSync(at('gone.js')); } catch (e) { missing = e.code; }
      console.log(JSON.stringify({
        text: fs.readFileSync(at('page_client-reference-manifest.js'), 'utf8'),
        bytes: fs.readFileSync(at('page_client-reference-manifest.js')).length,
        disk: fs.readFileSync(at('index.html'), { encoding: 'utf8' }), missing,
      }));
    `);
    expect(out).toEqual({ text: 'globalThis.M = 1;', bytes: 17, disk: '<p>page</p>', missing: 'ENOENT' });
  });
});
