// cli/lib/up/unpack-worker.js
//
// The thread behind unpackArchive (unpack.js): a small reader for .tgz files.
//
// It is written here because the `tar` package needs Node 22 for its security
// fixes and the CLI runs on Node 18, and because not every machine has a `tar`
// program (Amazon Linux and slim images have none). It reads what git, npm and
// scripts/prebuilt/build.mjs write: files and folders. Anything else, such as a
// link, is refused, so nothing it writes can point outside the folder.

import { closeSync, createReadStream, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { createGunzip } from 'node:zlib';
import { HELD_SUFFIX, LAST } from './unpack.js';

const BLOCK = 512;
const HEADER_MAX = 1024 * 1024;
const { file, target, skip } = workerData;
const unwanted = skip && new RegExp(skip);
const folders = new Set();

const isEmpty = (block) => block.every((byte) => byte === 0);
const damaged = () => new Error('the archive is damaged');

/** Reads as many bytes as asked for, in pieces, so a big file is never held in memory. */
function reader(chunks) {
  const source = chunks[Symbol.asyncIterator]();
  let rest = Buffer.alloc(0);
  async function* pieces(length) {
    for (let left = length; left > 0;) {
      if (!rest.length) {
        const { done, value } = await source.next();
        if (done) throw new Error('the archive ends early');
        rest = value;
      }
      const piece = rest.subarray(0, left);
      rest = rest.subarray(piece.length);
      left -= piece.length;
      yield piece;
    }
  }
  const whole = async (length) => {
    const parts = [];
    for await (const piece of pieces(length)) parts.push(piece);
    return Buffer.concat(parts);
  };
  const drain = async () => { while (!(await source.next()).done); };
  return { pieces, whole, drain };
}

const text = (block, from, to) => block.toString('utf8', from, to).split('\0', 1)[0];

function octal(block, from, to) {
  const digits = block.toString('latin1', from, to).replace(/[\0 ]+$/, '').trim();
  if (!/^[0-7]*$/.test(digits)) throw damaged();
  return parseInt(digits || '0', 8);
}

/** The records of a pax header: "<length> <key>=<value>\n", the length in bytes. */
function paxRecords(body) {
  const records = {};
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(' ', at);
    const length = Number(body.toString('latin1', at, space));
    if (space < 0 || !(length > space - at)) throw damaged();
    const [key, ...value] = body.toString('utf8', space + 1, at + length - 1).split('=');
    records[key] = value.join('=');
    at += length;
  }
  return records;
}

/** Where an entry goes, without its top-level folder. Null for that folder itself. */
function placeOf(name) {
  const parts = name.split('/').filter((part) => part && part !== '.');
  const place = parts.slice(1).join('/');
  // `.env.local` holds the instance's own keys and is never part of a download.
  if (parts.includes('..') || place.toLowerCase() === '.env.local' || (process.platform === 'win32' && /[\\:]/.test(name))) {
    throw new Error(`the archive holds an unsafe path (${name})`);
  }
  return place || null;
}

function makeFolder(folder) {
  if (folders.has(folder)) return;
  mkdirSync(folder, { recursive: true, mode: 0o755 });
  folders.add(folder);
}

async function unpack(chunks) {
  const { pieces, whole, drain } = reader(chunks);
  let next = {}; // what a header entry says about the entry after it
  for (;;) {
    const header = await whole(BLOCK);
    if (isEmpty(header)) {
      if (!isEmpty(await whole(BLOCK))) throw damaged(); // two of them end an archive
      break;
    }
    const sum = header.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 32 : byte), 0);
    if (sum !== octal(header, 148, 156)) throw damaged();

    const type = String.fromCharCode(header[156]).replace('\0', '0');
    const size = next.size === undefined ? octal(header, 124, 136) : Number(next.size);
    if (!Number.isSafeInteger(size) || size < 0) throw damaged();
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;

    if ('xgL'.includes(type)) {
      if (size > HEADER_MAX) throw damaged();
      const body = await whole(size);
      await whole(padding);
      if (type === 'x') next = { ...next, ...paxRecords(body) };
      if (type === 'L') next = { ...next, path: text(body) };
      continue; // 'g' holds the commit of a GitHub archive
    }

    const prefix = header.toString('latin1', 257, 263) === 'ustar\0' ? text(header, 345, 500) : '';
    const name = next.path ?? (prefix ? `${prefix}/` : '') + text(header, 0, 100);
    next = {};
    if (type !== '0' && type !== '5') throw new Error(`the archive holds something other than a file (${name})`);
    const place = unwanted?.test(name) ? null : placeOf(name);
    if (place && type === '5') makeFolder(join(target, place));
    let out = null;
    if (place && type === '0') {
      const path = join(target, place) + (LAST.includes(place) ? HELD_SUFFIX : '');
      makeFolder(dirname(path));
      out = openSync(path, 'w', octal(header, 100, 108) & 0o111 ? 0o755 : 0o644);
    }
    try {
      for await (const piece of pieces(size)) {
        for (let at = 0; out !== null && at < piece.length;) at += writeSync(out, piece, at);
      }
    } finally {
      if (out !== null) closeSync(out);
    }
    await whole(padding);
  }
  await drain(); // the checksum of the compressed data is at its very end
}

let error = null;
try {
  await pipeline(createReadStream(file, { highWaterMark: 1 << 20 }), createGunzip({ chunkSize: 1 << 20 }), unpack);
} catch (e) {
  error = e.message;
}
parentPort.postMessage({ error });
