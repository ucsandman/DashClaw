// cli/lib/up/unpack.js
//
// Saves an npm style archive (the app, Postgres), then unpacks it on another thread.
//
// The archives hold thousands of small files, and on Windows the virus scanner
// looks at each one while it is written: this is the longest step of a first
// run there. One thread writing without pauses was the fastest way, and four or
// eight threads were slower than one (measured on Windows runners). Off the main thread, `up` can start the database meanwhile.

import { createHash } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';

/**
 * Written under another name until everything else is there, in this order. A
 * folder with a package.json counts as a finished unpack everywhere in `up`.
 */
export const LAST = ['dashclaw-prebuilt.json', 'package.json'];
export const HELD_SUFFIX = '.unpacking';

/** Streams an archive to `file` and returns what was written. */
export async function saveArchive(source, file) {
  const hash = createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _encoding, done) { hash.update(chunk); bytes += chunk.length; done(null, chunk); },
  });
  await pipeline(source, meter, createWriteStream(file, { mode: 0o600 }));
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * Unpacks the .tgz at `file` into the existing folder `target`, without its
 * top-level folder and without the paths that match `skip` (the source of a
 * regular expression). Rejects when any file could not be written.
 */
export async function unpackArchive({ file, target, skip = null }) {
  await new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./unpack-worker.js', import.meta.url), { workerData: { file, target, skip } });
    let error = 'the unpacking thread ended early';
    worker.on('message', (message) => { error = message.error; });
    worker.on('error', reject);
    worker.on('exit', () => (error ? reject(new Error(error)) : resolve()));
  });
  for (const name of LAST) {
    const held = join(target, name + HELD_SUFFIX);
    if (!existsSync(held)) continue;
    copyFileSync(held, join(target, name)); // a rename fails while the scanner has the file open
    rmSync(held, { force: true, maxRetries: 3 });
  }
}

/** Removes a download or what was unpacked of it. A virus scanner may hold a file on Windows, and a left over is no reason to fail. */
export function discard(path) {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the next run clears it or writes over it */ }
}
