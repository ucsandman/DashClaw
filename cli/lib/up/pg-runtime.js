// cli/lib/up/pg-runtime.js
//
// The built in Postgres, installed by npm into <baseDir>/postgres/<version>.
//
// It used to be a dependency of the CLI, which had two costs:
//   - every `npx @dashclaw/cli` command waited for 60 to 110 MB of Postgres,
//     also the ones that need no database. Now `up` fetches it while the app
//     downloads, and only when it is the database that was picked;
//   - its library links are made by an install script. npm 12 does not run
//     those, nor does npm with ignore-scripts set, and without the links
//     Postgres cannot start on Linux and macOS. They are made here instead.

import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { winSafeSpawnArgs } from './run.js';

// Keep this in sync with "embedded-postgres" in cli/package.json (used by tests).
export const PG_VERSION = '18.4.0-beta.17';

const BUILDS = [
  'darwin-arm64', 'darwin-x64', 'linux-arm', 'linux-arm64', 'linux-ia32', 'linux-ppc64', 'linux-x64', 'windows-x64',
];

/** Name of the package with this machine's binaries, or null when none is published. */
export function platformPackage({ platform = process.platform, arch = process.arch } = {}) {
  const build = `${platform === 'win32' ? 'windows' : platform}-${arch}`;
  return BUILDS.includes(build) ? `@embedded-postgres/${build}` : null;
}

export const pgRuntimeDir = (baseDir) => join(baseDir, 'postgres', PG_VERSION);

/** `npm install` in `dir`, without a word unless it fails. */
export function npmInstall(dir, { spawn = nodeSpawn } = {}) {
  const args = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--loglevel=error'];
  const safe = winSafeSpawnArgs('npm', args);
  return new Promise((resolve, reject) => {
    const child = spawn(safe.cmd, safe.args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...safe.opts });
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => { said = (said + chunk).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0
      ? resolve()
      : reject(new Error(`npm install exited ${code}.\n${said.trim().split(/\r?\n/).slice(-8).join('\n')}`))));
  });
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
 * Installs Postgres when it is not there yet and returns `load(name)`, which
 * imports one of its packages. load.mjs is written last, so it also marks a
 * finished install: an interrupted one starts over.
 */
export async function loadPostgres({ baseDir, logger = console, install = npmInstall, binaries = platformPackage() }) {
  if (!binaries) throw new Error(`no built in Postgres is published for ${process.platform} ${process.arch}`);
  const dir = pgRuntimeDir(baseDir);
  const loader = join(dir, 'load.mjs');
  if (!existsSync(loader)) {
    logger.error('-> Installing the built in Postgres (about 40 MB)');
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
      private: true,
      dependencies: { 'embedded-postgres': PG_VERSION, [binaries]: PG_VERSION },
    }, null, 2)}\n`);
    try {
      await install(dir);
      linkLibraries(join(dir, 'node_modules', ...binaries.split('/')));
    } catch (e) {
      throw new Error(`The built in Postgres could not be installed: ${e.message}`);
    }
    writeFileSync(loader, 'export const load = (name) => import(name);\n');
  }
  const { load } = await import(pathToFileURL(loader).href);
  return load;
}

/** Paths of the Postgres programs: { initdb, pg_ctl, postgres }. */
export async function loadBinaries({ baseDir, logger, binaries = platformPackage(), ...rest }) {
  const load = await loadPostgres({ baseDir, logger, binaries, ...rest });
  const { initdb, pg_ctl, postgres } = await load(binaries);
  return { initdb, pg_ctl, postgres };
}
