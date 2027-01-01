// cli/lib/up/pg-runtime.js
//
// The built in Postgres, fetched from npm into <baseDir>/postgres/<version>.
//
// Why it is not a dependency of the CLI: every `npx @dashclaw/cli` command
// waited for its 40 MB, and its library links are made by an install script,
// which npm 12 does not run. Why it is not `npm install`: that writes about
// 1,500 files on Windows, where the virus scanner makes each one slow, and half
// of them are never used. `npm pack` only downloads the archive, with
// the registry, proxy, sign in and integrity check npm is set up with.

import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { loadAlpineBinaries, runtimeGlibc } from './pg-alpine.js';
import { winSafeSpawnArgs } from './run.js';
import { discard, unpackArchive } from './unpack.js';

export const PG_VERSION = '18.4.0-beta.17';

const BUILDS = [
  'darwin-arm64', 'darwin-x64', 'linux-arm', 'linux-arm64', 'linux-ia32', 'linux-ppc64', 'linux-x64', 'windows-x64',
];

/** Name of the package with this machine's binaries, or null when none is published. */
export function platformPackage({ platform = process.platform, arch = process.arch } = {}) {
  // Windows on ARM runs x64 programs, and there is no build of its own.
  const build = platform === 'win32' ? `windows-${arch === 'arm64' ? 'x64' : arch}` : `${platform}-${arch}`;
  return BUILDS.includes(build) ? `@embedded-postgres/${build}` : null;
}

export const pgRuntimeDir = (baseDir) => join(baseDir, 'postgres', PG_VERSION);

/**
 * Files of the package a local server never opens: headers and link libraries,
 * translations, the window toolkit of the Windows installer, and extensions
 * other than plpgsql, which DashClaw does not use.
 */
const UNUSED = [
  'include/', 'lib/pkgconfig/', 'lib/postgresql/pgxs/', String.raw`lib/[^/]+\.lib$`, 'bin/wx',
  'share/(?:postgresql/)?(?:locale|doc|man)/', 'share/(?:postgresql/)?extension/(?!plpgsql)',
].map((part) => `/native/${part}`).join('|');

/** `npm pack <spec>` into `dir`, without a word unless it fails. Returns the archive. */
export async function npmPack(spec, dir, { spawn = nodeSpawn } = {}) {
  const safe = winSafeSpawnArgs('npm', ['pack', spec, '--ignore-scripts', '--loglevel=error']);
  await new Promise((resolve, reject) => {
    const child = spawn(safe.cmd, safe.args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...safe.opts });
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => { said = (said + chunk).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0
      ? resolve()
      : reject(new Error(`npm pack ${spec} exited ${code}.\n${said.trim().split(/\r?\n/).slice(-8).join('\n')}`))));
  });
  const archive = readdirSync(dir).find((name) => name.endsWith('.tgz'));
  if (!archive) throw new Error(`npm pack ${spec} left no archive.`);
  return join(dir, archive);
}

/** Makes the links between library names that npm packages cannot carry. */
export function linkLibraries(packageDir) {
  const list = join(packageDir, 'native', 'pg-symlinks.json');
  if (!existsSync(list)) return; // Windows has none
  for (const { source, target } of JSON.parse(readFileSync(list, 'utf8'))) {
    const link = join(packageDir, target);
    rmSync(link, { force: true });
    symlinkSync(relative(dirname(link), join(packageDir, source)), link);
  }
}

/**
 * Paths of the Postgres programs, { initdb, pg_ctl, postgres }, installed first
 * when they are not there yet. The marker file is written last, so an
 * interrupted install starts over.
 */
export async function loadBinaries({
  baseDir, logger = console, pack = npmPack, binaries = platformPackage(), platform = process.platform,
  alpine = platform === 'linux' && !runtimeGlibc(), update = false,
}) {
  if (alpine) return loadAlpineBinaries({ baseDir, logger, update });
  if (!binaries) throw new Error(`no built in Postgres is published for ${platform} ${process.arch}`);
  const dir = pgRuntimeDir(baseDir);
  const program = (name) => join(dir, 'native', 'bin', platform === 'win32' ? `${name}.exe` : name);
  const marker = join(dir, 'installed');
  if (!existsSync(marker)) {
    logger.error('-> Installing the built in Postgres (about 40 MB)');
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    mkdirSync(dir, { recursive: true });
    try {
      const archive = await pack(`${binaries}@${PG_VERSION}`, dir);
      await unpackArchive({ file: archive, target: dir, skip: UNUSED });
      discard(archive);
      linkLibraries(dir);
      if (!existsSync(program('initdb'))) throw new Error('the package holds no initdb');
    } catch (e) {
      throw new Error(`The built in Postgres could not be installed: ${e.message}`);
    }
    writeFileSync(marker, '');
  }
  return { initdb: program('initdb'), pg_ctl: program('pg_ctl'), postgres: program('postgres') };
}
