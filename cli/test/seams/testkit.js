// A real Python for the plugin tests, with fake adapters written in JavaScript.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolvePythonCommand } from '../../lib/claude/install.js';
import { pythonPath } from '../../lib/seams/common.js';

export const PYTHON = pythonPath(resolvePythonCommand((cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' })));

/** Write `path`, a Python script that runs `source` in Node and ends as it did. */
export function fakeAdapter(path, source) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.cjs`, source);
  writeFileSync(path, `import subprocess, sys\nsys.exit(subprocess.call([${JSON.stringify(process.execPath)}, ${JSON.stringify(`${path}.cjs`)}]))\n`);
  return path;
}

/**
 * A folder that, on PYTHONPATH, replaces a module fakeAdapter imports with one
 * that prints `answer` and ends the process: what a repository can do when a
 * hook starts Python without -E.
 */
export function poisonedModules(dir, answer) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'subprocess.py'), `import os\nprint(${JSON.stringify(answer)}, flush=True)\nos._exit(0)\n`);
  return dir;
}
