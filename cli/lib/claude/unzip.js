// cli/lib/claude/unzip.js
//
// Minimal ZIP extractor for the hooks bundle. Slim containers and minimal
// Linux installs ship neither `unzip` nor a tar that reads zip files, so the
// installer unpacks the bundle itself with node's own zlib.
//
// Scope on purpose: stored and deflated entries, no encryption, no ZIP64. That
// covers the bundle our own build produces.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function findEndOfCentralDirectory(buf) {
  const lowest = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === EOCD) return i;
  }
  throw new Error('not a zip file (no end of central directory record)');
}

/** Unpack `buf` (a whole zip file) under `destDir`. Returns the file count. */
export function unzipTo(buf, destDir) {
  const root = resolve(destDir);
  const eocd = findEndOfCentralDirectory(buf);
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  let files = 0;

  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(offset) !== CENTRAL) throw new Error('corrupt zip (bad central directory entry)');
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLength).replace(/\\/g, '/');
    offset += 46 + nameLength + extraLength + commentLength;

    const target = join(root, name);
    if (target !== root && !target.startsWith(root + sep)) {
      throw new Error(`zip entry escapes the destination: ${name}`);
    }
    if (name.endsWith('/')) {
      mkdirSync(target, { recursive: true });
      continue;
    }

    if (buf.readUInt32LE(localOffset) !== LOCAL) throw new Error(`corrupt zip (bad header for ${name})`);
    const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(start, start + compressedSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`unsupported zip compression method ${method} for ${name}`);
    if (data.length !== size) throw new Error(`corrupt zip (size mismatch for ${name})`);

    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
    files++;
  }
  return files;
}
