// Moves the JavaScript of Next and of the built app into one file, which
// packed-modules.cjs serves at run time. See there for why.

import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';

export const MODULES_FILE = 'dashclaw-modules.bin';
export const MODULES_LOADER = 'dashclaw-modules.cjs';

/** Loaded through require(). The edge middleware is not: Next reads it itself. */
const PACKED = ['node_modules/next/dist', '.next/server/chunks', '.next/server/app'];

function list(stage, dir) {
  if (!existsSync(join(stage, dir))) return [];
  return readdirSync(join(stage, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = posix.join(dir, entry.name);
    if (entry.isDirectory()) return list(stage, path);
    return entry.isFile() ? [path] : [];
  });
}

/** Text that is not UTF-8, or not what require() can run, stays on disk. */
function packable(path, bytes) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) return false;
  try {
    if (path.endsWith('.json')) JSON.parse(text);
    else compileFunction(text, ['exports', 'require', 'module', '__filename', '__dirname']);
    return true;
  } catch {
    return false; // an ES module
  }
}

/**
 * The file require() takes for each folder that holds packed files. When that
 * file stays on disk, so does the package.json that names it.
 */
function folderTargets(stage, files) {
  const folders = {};
  const seen = new Set();
  for (const file of [...files.keys()]) {
    for (let dir = posix.dirname(file); dir.includes('/') && !seen.has(dir); dir = posix.dirname(dir)) {
      seen.add(dir);
      const manifest = posix.join(dir, 'package.json');
      const text = files.get(manifest) ?? (existsSync(join(stage, manifest)) && readFileSync(join(stage, manifest)));
      const main = posix.join(dir, (text && JSON.parse(text).main) || 'index.js');
      const target = [main, `${main}.js`, posix.join(main, 'index.js')].find((path) => files.has(path));
      if (target) folders[dir] = target;
      else files.delete(manifest);
    }
  }
  return folders;
}

function removeEmptyFolders(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) removeEmptyFolders(join(dir, entry.name));
  if (!readdirSync(dir).length) rmdirSync(dir);
}

/** Packs `stage` in place. Returns how many files went into the one. */
export function packModules(stage) {
  const files = new Map();
  for (const path of PACKED.flatMap((dir) => list(stage, dir)).sort()) {
    // Under .next, JSON is read by the build tools and by Next's own readers.
    if (!path.endsWith('.js') && !(path.endsWith('.json') && path.startsWith('node_modules/'))) continue;
    const bytes = readFileSync(join(stage, path));
    if (packable(path, bytes)) files.set(path, bytes);
  }
  const folders = folderTargets(stage, files);
  let offset = 0;
  const at = {};
  for (const [path, bytes] of files) {
    at[path] = [offset, bytes.length];
    offset += bytes.length;
  }
  const index = Buffer.from(JSON.stringify({ files: at, folders }));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(index.length);
  writeFileSync(join(stage, MODULES_FILE), Buffer.concat([size, index, ...files.values()]));
  copyFileSync(fileURLToPath(new URL('./packed-modules.cjs', import.meta.url)), join(stage, MODULES_LOADER));
  for (const path of files.keys()) rmSync(join(stage, path));
  for (const dir of PACKED) if (existsSync(join(stage, dir))) removeEmptyFolders(join(stage, dir));
  return files.size;
}
