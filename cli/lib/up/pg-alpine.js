// cli/lib/up/pg-alpine.js
//
// The built in Postgres on Alpine Linux. The builds on npm need glibc, which
// Alpine does not have. Its own package manager can install into a folder of
// our choice: without root, without changing the system, from the mirrors the
// machine is set up with, and checked against Alpine's own signatures.

import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
 * Starts the program of the private folder with the libraries and the language
 * data (ICU) of that folder.
 * The path is worked out at every start, because as root the folder is copied
 * to a place another account can read.
 */
const launcher = (folder, name) => `#!/bin/sh
here=$(cd "$(dirname "$0")/.." && pwd)
export LD_LIBRARY_PATH="$here/usr/lib:$here/lib"
for data in "$here"/usr/share/icu/*/; do export ICU_DATA="$data"; done
exec "$here/usr/libexec/${folder}/${name}" "$@"
`;

/** What apk put into `root`, for example `postgresql18-18.1-r0`. */
function installedVersion(root, folder) {
  const packages = readFileSync(join(root, 'lib', 'apk', 'db', 'installed'), 'utf8');
  return `${folder}-${new RegExp(`^P:${folder}\nV:(\\S+)$`, 'm').exec(packages)?.[1] ?? 'unknown'}`;
}

/** Installs into `dir`, and leaves it as { native, installed }, the second being the version. */
async function install({ dir, what, asRoot, apk }) {
  rmSync(dir, { recursive: true, force: true });
  const root = join(dir, 'root');
  const native = join(dir, 'native');
  mkdirSync(join(native, 'bin'), { recursive: true });
  mkdirSync(root);
  await apk([
    // Only root can give files to other accounts, and root may not say no to it.
    '--root', root, '--initdb', ...(asRoot ? [] : ['--no-chown']),
    '--keys-dir', '/etc/apk/keys', '--repositories-file', '/etc/apk/repositories',
    '--no-scripts', '--no-cache', 'add', what,
  ]);
  const programs = join(root, 'usr', 'libexec');
  const folder = readdirSync(programs)
    .filter((name) => /^postgresql\d+$/.test(name) && existsSync(join(programs, name, 'initdb')))
    .sort((a, b) => Number(b.slice(10)) - Number(a.slice(10)))[0];
  if (!folder) throw new Error('the packages hold no initdb');
  const version = installedVersion(root, folder);
  renameSync(join(root, 'usr'), join(native, 'usr'));
  // A link to usr/lib since Alpine 3.22, a folder of its own before.
  if (lstatSync(join(root, 'lib')).isDirectory()) renameSync(join(root, 'lib'), join(native, 'lib'));
  rmSync(root, { recursive: true, force: true });
  for (const name of PROGRAMS) writeFileSync(join(native, 'bin', name), launcher(folder, name), { mode: 0o755 });
  writeFileSync(join(dir, 'installed'), version);
}

/**
 * Paths of { initdb, pg_ctl, postgres } and their version, installed first when
 * they are not there yet. `update` fetches the newest build of the same major
 * version, the only one that can open the data already there.
 */
export async function loadAlpineBinaries({
  baseDir, logger = console, update = false, root: asRoot = process.getuid() === 0, apk = runApk,
}) {
  const dir = join(baseDir, 'postgres', 'alpine');
  const marker = join(dir, 'installed');
  const present = existsSync(marker);
  if (!present || update) {
    logger.error(`-> ${present ? 'Updating' : 'Installing'} Postgres from Alpine's packages in a private folder`);
    try {
      const fresh = `${dir}.new`;
      await install({ dir: fresh, what: present ? readFileSync(marker, 'utf8').split('-')[0] : 'postgresql', asRoot, apk });
      rmSync(dir, { recursive: true, force: true });
      renameSync(fresh, dir);
    } catch (e) {
      if (!present) throw new Error(`Alpine's package manager could not install Postgres: ${e.message}`);
      logger.error(`[warn] Postgres was not updated and stays as it is: ${e.message}`);
    }
  }
  const paths = PROGRAMS.map((name) => [name, join(dir, 'native', 'bin', name)]);
  return { ...Object.fromEntries(paths), version: readFileSync(marker, 'utf8') };
}
