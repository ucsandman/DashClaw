// Archives for the tests, packed by the system's own `tar` or written by hand.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

/** Packs `<work>/<name>` into `<work>/packed.tgz`. Relative names: GNU tar on Windows reads "C:" as another machine. */
export function pack(work, name) {
  const { status, stderr } = spawnSync('tar', ['-czf', 'packed.tgz', name], { cwd: work, encoding: 'utf8' });
  assert.strictEqual(status, 0, stderr);
  const file = join(work, 'packed.tgz');
  return { file, bytes: readFileSync(file) };
}

/** One entry of an archive, for the kinds and names that `tar` would not write. */
export function entry(name, body = '', { type = '0', prefix = '', mode = '0000644', size } = {}) {
  const data = Buffer.from(body);
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(mode, 100);
  header.write((size ?? data.length).toString(8).padStart(11, '0'), 124);
  header.write('        ', 148);
  header.write(type, 156);
  if ('12'.includes(type)) header.write('/etc/passwd', 157);
  header.write('ustar\x0000', 257);
  header.write(prefix, 345);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

/** The header that gives the next entry a long name or another size. */
export function pax(records) {
  const lines = Object.entries(records).map(([key, value]) => {
    const rest = Buffer.byteLength(` ${key}=${value}\n`);
    let length = rest;
    while (length !== rest + String(length).length) length = rest + String(length).length;
    return `${length} ${key}=${value}\n`;
  });
  return entry('pax', lines.join(''), { type: 'x' });
}

export const archiveOf = (...entries) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
