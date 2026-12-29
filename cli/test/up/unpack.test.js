import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import * as tar from 'tar';
import { saveArchive, unpackArchive } from '../../lib/up/unpack.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-unpack-'));

function archive(files) {
  const dir = temp();
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, 'app', name)), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app', name), body);
  }
  const file = path.join(dir, 'app.tgz');
  tar.c({ file, cwd: dir, gzip: true, sync: true }, ['app']);
  return file;
}

function tree(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath ?? e.path, e.name))
    .map((f) => [path.relative(dir, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8')]));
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

  test('nothing lands outside the folder', async () => {
    const dir = temp();
    fs.mkdirSync(path.join(dir, 'in', 'app'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'in', 'outside.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'in', 'app', 'package.json'), '{}');
    const file = path.join(dir, 'evil.tgz');
    tar.c({ file, cwd: path.join(dir, 'in', 'app'), gzip: true, sync: true, preservePaths: true }, ['../outside.txt', 'package.json']);
    const target = path.join(temp(), 'target');
    fs.mkdirSync(target);
    await unpackArchive({ file, target }).catch(() => {});
    assert.deepStrictEqual(fs.readdirSync(path.dirname(target)), ['target']);
  });
});

test('saveArchive returns the checksum and the size of what it wrote', async () => {
  const file = path.join(temp(), 'a');
  const body = Buffer.from('some bytes');
  const saved = await saveArchive(Readable.from([body.subarray(0, 4), body.subarray(4)]), file);
  assert.deepStrictEqual(saved, { sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length });
  assert.deepStrictEqual(fs.readFileSync(file), body);
});
