import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import { saveArchive, unpackArchive } from '../../lib/up/unpack.js';
import { archiveOf, entry, pack, pax } from '../helpers/archives.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-unpack-'));

function archive(files) {
  const dir = temp();
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, 'app', name)), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app', name), body);
  }
  return pack(dir, 'app').file;
}

function tree(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath ?? e.path, e.name))
    .map((f) => [path.relative(dir, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8')]));
}

function written(bytes) {
  const file = path.join(temp(), 'a.tgz');
  fs.writeFileSync(file, bytes);
  return file;
}

async function unpacked(...entries) {
  const target = temp();
  await unpackArchive({ file: written(archiveOf(...entries)), target });
  return target;
}

const FILES = {
  'package.json': '{"name":"app"}',
  'dashclaw-prebuilt.json': '{}',
  'node_modules/x/package.json': '{"name":"x"}',
  ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`.next/server/${i % 7}/route-${i}.js`, `// ${i}`])),
};

describe('unpackArchive', () => {
  test('writes every file, and leaves nothing under a temporary name', async () => {
    const file = archive(FILES);
    const target = temp();
    await unpackArchive({ file, target });
    assert.deepStrictEqual(tree(target), tree(path.join(path.dirname(file), 'app')));
  });

  test('a file that cannot be written fails the unpack, and the folder does not look finished', async () => {
    const target = temp();
    fs.mkdirSync(path.join(target, '.next', 'server', '0', 'route-0.js', 'a folder in the way'), { recursive: true });
    await assert.rejects(unpackArchive({ file: archive(FILES), target }));
    assert.equal(fs.existsSync(path.join(target, 'package.json')), false);
  });

  test('a broken archive fails, and so does one that is not an archive', async () => {
    const file = archive(FILES);
    fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2));
    await assert.rejects(unpackArchive({ file, target: temp() }));
    fs.writeFileSync(file, '<html>not found</html>');
    await assert.rejects(unpackArchive({ file, target: temp() }));
  });

  test('every way to write a long name or a size is read', async () => {
    const long = `${'folder/'.repeat(30)}file.js`;
    const target = await unpacked(
      pax({ comment: 'the commit' }), // what follows it keeps its own name
      entry('app/plain.js', 'plain'),
      entry('pax_global_header', '52 comment=x\n', { type: 'g' }),
      pax({ path: `app/pax/${long}`, mtime: '1.5' }), entry('app/cut', 'pax'),
      entry('././@LongLink', `app/gnu/${long}\0`, { type: 'L' }), entry('app/cut', 'gnu'),
      entry('name.js', 'prefix', { prefix: 'app/with/prefix' }),
      pax({ size: 4 }), entry('app/sized.js', 'four', { size: 0 }),
      entry('app/Grüße.js', 'utf8'), entry('app/empty.js'), entry('app/block.bin', 'b'.repeat(512)),
      entry('app/a folder/', '', { type: '5' }), entry('app/old.js', 'type 0', { type: '\0' }),
    );
    assert.deepStrictEqual(tree(target), {
      'plain.js': 'plain', [`pax/${long}`]: 'pax', [`gnu/${long}`]: 'gnu', 'with/prefix/name.js': 'prefix', 'sized.js': 'four',
      'Grüße.js': 'utf8', 'empty.js': '', 'block.bin': 'b'.repeat(512), 'old.js': 'type 0',
    });
    assert.ok(fs.statSync(path.join(target, 'a folder')).isDirectory());
  });

  test('programs stay programs', { skip: process.platform === 'win32' }, async () => {
    const target = await unpacked(entry('app/run', '', { mode: '0000755' }), entry('app/read', '', { mode: '0004600' }));
    const mode = (name) => fs.statSync(path.join(target, name)).mode & 0o7111;
    assert.deepStrictEqual([mode('run'), mode('read')], [0o111, 0]);
  });

  test('nothing lands outside the folder', async () => {
    const bad = [
      [entry('app/../../outside.txt', 'x')], [entry('../outside.txt', 'x')], [entry('app/..', '', { type: '5' })],
      [pax({ path: 'app/../../outside.txt' }), entry('app/a', 'x')], [entry('app/link', '', { type: '2' })], [entry('app/link', '', { type: '1' })],
      [entry('app/.env.local', 'x')], [entry('app/./.ENV.local', 'x')],
      ...(process.platform === 'win32' ? [[entry('app/..\\..\\outside.txt', 'x')], [entry('app/C:outside.txt', 'x')]] : []),
    ];
    for (const entries of bad) {
      const target = path.join(temp(), 'target');
      fs.mkdirSync(target);
      await assert.rejects(unpackArchive({ file: written(archiveOf(...entries, entry('app/package.json', '{}'))), target }), /unsafe path|other than a file/);
      assert.deepStrictEqual(fs.readdirSync(path.dirname(target)), ['target']);
      assert.deepStrictEqual(fs.readdirSync(target), []);
    }
    const target = await unpacked(entry('/app/absolute.js', 'x'));
    assert.deepStrictEqual(tree(target), { 'absolute.js': 'x' });
  });

  test('damage anywhere is noticed', async () => {
    const good = archiveOf(entry('app/package.json', '{}'), entry('app/a.js', 'a'));
    const plain = gunzipSync(good);
    const flipped = Buffer.from(plain);
    flipped[3] ^= 1; // the name no longer matches the header's own checksum
    const wrongSum = Buffer.from(good);
    wrongSum[good.length - 6] ^= 1; // the checksum gzip keeps at the very end
    for (const bytes of [gzipSync(flipped), wrongSum, good.subarray(0, -4), gzipSync(plain.subarray(0, 1024)), gzipSync(plain.subarray(0, 700)), gzipSync(''),
      gzipSync(Buffer.concat([plain.subarray(0, 1024), Buffer.alloc(512), plain.subarray(1024)])), gzipSync(Buffer.concat([plain.subarray(0, 1024), Buffer.alloc(512)]))]) {
      const target = temp();
      await assert.rejects(unpackArchive({ file: written(bytes), target }));
      assert.equal(fs.existsSync(path.join(target, 'package.json')), false);
    }
  });
});

test('saveArchive returns the checksum and the size of what it wrote', async () => {
  const file = path.join(temp(), 'a');
  const body = Buffer.from('some bytes');
  const saved = await saveArchive(Readable.from([body.subarray(0, 4), body.subarray(4)]), file);
  assert.deepStrictEqual(saved, { sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length });
  assert.deepStrictEqual(fs.readFileSync(file), body);
});
