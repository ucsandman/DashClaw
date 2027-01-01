// Runs in the prebuilt server, before Next.
//
// Next and the built app are over 2,000 small JavaScript files. On Windows the
// virus scanner opens each one while it is unpacked, which took longer than
// everything else in a first install together. The build moves them into one
// file, `dashclaw-modules.bin` (see pack-modules.mjs), and this serves them
// from there: where require() would find them, and with the text it would read.
//
// Everything else is found on disk as usual. A file that is on disk after all
// is not used while the pack has it.
'use strict';

const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const root = __dirname;
const pack = fs.readFileSync(path.join(root, 'dashclaw-modules.bin'));
const textStart = 4 + pack.readUInt32LE(0);
const index = JSON.parse(pack.toString('utf8', 4, textStart));
/** path in the bundle: [where its text starts, how many bytes] */
const files = new Map(Object.entries(index.files));
/** folder in the bundle: the file require() takes for it */
const folders = new Map(Object.entries(index.folders));

const inside = (file) => file.startsWith(root + path.sep);
const keyOf = (file) => file.slice(root.length + 1).split(path.sep).join('/');

function textOf(file) {
  const at = typeof file === 'string' && inside(file) ? files.get(keyOf(file)) : undefined;
  return at && pack.toString('utf8', textStart + at[0], textStart + at[0] + at[1]);
}

/** The packed file a request means, in the order require() looks, or null. */
function find(request, parent) {
  let target;
  if (/^\.\.?(?:[\\/]|$)/.test(request)) {
    if (!parent?.filename) return null;
    target = path.resolve(path.dirname(parent.filename), request);
  } else if (path.isAbsolute(request)) target = path.normalize(request);
  else if (/^next(?:\/|$)/.test(request)) target = path.join(root, 'node_modules', request);
  else return null;
  if (!inside(target)) return null;
  const key = keyOf(target);
  const found = [key, `${key}.js`, `${key}.json`, folders.get(key)].find((name) => files.has(name));
  return found ? path.join(root, found) : null;
}

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function resolvePacked(request, parent, ...rest) {
  return find(request, parent) ?? resolveFilename.call(this, request, parent, ...rest);
};

for (const [extension, load] of Object.entries({
  '.js': (module, filename, text) => module._compile(text, filename, 'commonjs'),
  '.json': (module, _filename, text) => { module.exports = JSON.parse(text); },
})) {
  const fromDisk = Module._extensions[extension];
  Module._extensions[extension] = function loadPacked(module, filename) {
    const text = textOf(filename);
    return text === undefined ? fromDisk.call(this, module, filename) : load(module, filename, text);
  };
}

// Next evaluates the client manifest of each route itself.
const readFileSync = fs.readFileSync;
fs.readFileSync = function readPacked(file, options) {
  const text = textOf(file);
  if (text === undefined) return readFileSync.call(this, file, options);
  return (typeof options === 'string' ? options : options?.encoding) ? text : Buffer.from(text);
};
