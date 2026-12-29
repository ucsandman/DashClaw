// cli/lib/up/unpack-worker.js
//
// The thread behind unpackArchive (unpack.js).

import { parentPort, workerData } from 'node:worker_threads';
import * as tar from 'tar';
import { heldBack, HELD_SUFFIX } from './unpack.js';

const { file, target, skip } = workerData;
const unwanted = skip && new RegExp(skip);
let error = null;
try {
  tar.x({
    file, cwd: target, strip: 1, sync: true, noMtime: true,
    filter: (path) => !unwanted?.test(path),
    onReadEntry: (entry) => { if (heldBack(entry.path)) entry.path += HELD_SUFFIX; },
    // tar skips a file it cannot write (a full disk, no permission) and goes on.
    onwarn: (code, message) => { if (code !== 'TAR_ENTRY_INFO') error ??= String(message); },
  });
} catch (e) {
  error = e.message;
}
parentPort.postMessage({ error });
