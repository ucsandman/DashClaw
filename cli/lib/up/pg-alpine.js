// cli/lib/up/pg-alpine.js
//
// The built in Postgres on Alpine Linux. The builds on npm need glibc, which
// Alpine does not have. Its own package manager can install into a folder of
// our choice: without root, without changing the system, from the mirrors the
// machine is set up with, and checked against Alpine's own signatures.

import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PROGRAMS = ['initdb', 'pg_ctl', 'postgres'];

/** The glibc version Node runs on, null on a system without glibc, 'unknown' when it cannot tell. */
export function runtimeGlibc() {
  if (process.platform !== 'linux' || !process.report) return 'unknown';
  try {
    process.report.excludeNetwork = true; // the network section can take seconds
    return process.report.getReport().header.glibcVersionRuntime ?? null;
  } catch {
    return 'unknown'; // cannot tell, so do not stand in the way
  }
}

/** Is this Alpine's package manager? */
export function hasApk({ spawn = spawnSync } = {}) {
  const res = spawn('apk', ['--version'], { encoding: 'utf8' });
  return res.status === 0 && /^apk-tools /.test(res.stdout);
}

function runApk(args, { spawn = nodeSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('apk', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { said = (said + chunk).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0
      ? resolve()
      : reject(new Error(`apk exited ${code}.\n${said.trim().split(/\r?\n/).slice(-6).join('\n')}`))));
  });
}

/**
 * Starts the program of the private folder with the libraries of that folder.
 * The path is worked out at every start, because as root the folder is copied
 * to a place another account can read.
 */
const launcher = (folder, name) => `#!/bin/sh
here=$(cd "$(dirname "$0")/.." && pwd)
export LD_LIBRARY_PATH="$here/usr/lib:$here/lib"
exec "$here/usr/libexec/${folder}/${name}" "$@"
`;

/** Paths of { initdb, pg_ctl, postgres }, installed first when they are not there yet. */
export async function loadAlpineBinaries({ baseDir, logger = console, root: asRoot = process.getuid() === 0, apk = runApk }) {
  const dir = join(baseDir, 'postgres', 'alpine');
  const native = join(dir, 'native');
  const marker = join(dir, 'installed');
  if (!existsSync(marker)) {
    logger.error("-> Installing Postgres from Alpine's packages into a private folder");
    rmSync(dir, { recursive: true, force: true });
    const root = join(dir, 'root');
    mkdirSync(root, { recursive: true });
    try {
      await apk([
        // Only root can give files to other accounts, and root may not say no to it.
        '--root', root, '--initdb', ...(asRoot ? [] : ['--no-chown']),
        '--keys-dir', '/etc/apk/keys', '--repositories-file', '/etc/apk/repositories',
        '--no-scripts', '--no-cache', 'add', 'postgresql',
      ]);
      const folder = readdirSync(join(root, 'usr', 'libexec'))
        .filter((name) => /^postgresql\d+$/.test(name) && existsSync(join(root, 'usr', 'libexec', name, 'initdb')))
        .sort((a, b) => Number(b.slice(10)) - Number(a.slice(10)))[0];
      if (!folder) throw new Error('the packages hold no initdb');
      mkdirSync(join(native, 'bin'), { recursive: true });
      renameSync(join(root, 'usr'), join(native, 'usr'));
      // A link to usr/lib since Alpine 3.22, a folder of its own before.
      if (existsSync(join(root, 'lib')) && lstatSync(join(root, 'lib')).isDirectory()) renameSync(join(root, 'lib'), join(native, 'lib'));
      rmSync(root, { recursive: true, force: true });
      for (const name of PROGRAMS) writeFileSync(join(native, 'bin', name), launcher(folder, name), { mode: 0o755 });
    } catch (e) {
      throw new Error(`Alpine's package manager could not install Postgres: ${e.message}`);
    }
    writeFileSync(marker, '');
  }
  return Object.fromEntries(PROGRAMS.map((name) => [name, join(native, 'bin', name)]));
}
