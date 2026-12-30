#!/usr/bin/env node
// Packs a working tree (committed or not) into the candidate artifacts the farm
// installs on fresh machines. By default that is the tree this file is in:
//
//   <out>/cli.tgz            the @dashclaw/cli package (npm pack of cli/)
//   <out>/sdk.tgz            the dashclaw package (npm pack of sdk/, holds the bare-name launcher)
//   <out>/openclaw.tgz       the @dashclaw/openclaw-plugin package
//   <out>/app.tgz            the app source, laid out like a GitHub tag tarball
//   <out>/app-prebuilt.tgz   the prebuilt server bundle (only with --app prebuilt)
//   <out>/manifest.json      versions, git revision, sizes, checksums
//
// Usage:
//   node scripts/farm/pack.mjs --out <dir> [--tree <dir>] [--app source|prebuilt] [--bundle <file>]
//
//   --tree <dir>     pack this checkout instead, for example a
//                    `git worktree add --detach <dir> <commit>` of a fixed commit
//                    while the main checkout is being edited.
//   --app source     (default) packs the source tree only.
//   --app prebuilt   also builds the bundle with scripts/prebuilt/build.mjs, from
//                    a clean export of this tree, so nothing is written to the
//                    checkout. The export gets a copy of the checkout's
//                    node_modules, or runs `npm ci` when there is none.
//   --bundle <file>  use this bundle instead of building one. Its version must
//                    match the tree.
//
// Needs git and tar on PATH (GNU tar or bsdtar). No npm dependencies.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..', '..');

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  if (res.error) throw new Error(`${cmd} could not start: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited ${res.status}: ${String(res.stderr || '').slice(-600)}`);
  }
  return res.stdout;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** npm pack one workspace folder and move the tarball to <out>/<name>. */
function npmPack(folder, out, name) {
  const before = new Set(readdirSync(out));
  // --ignore-scripts: packing must not run arbitrary lifecycle scripts. shell
  // is needed on Windows only, where npm is a .cmd file.
  run('npm', ['pack', '--ignore-scripts', '--pack-destination', out], {
    cwd: folder,
    shell: process.platform === 'win32',
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  const made = readdirSync(out).filter((f) => f.endsWith('.tgz') && !before.has(f));
  if (made.length !== 1) throw new Error(`npm pack in ${folder} produced ${made.length} tarballs, expected 1.`);
  const target = join(out, name);
  rmSync(target, { force: true });
  renameSync(join(out, made[0]), target);
  return target;
}

/**
 * The app tarball mirrors https://codeload.github.com/<repo>/tar.gz/refs/tags/v<x>:
 * one top-level folder, every tracked file. Untracked files that are not
 * ignored are included too, so work that is not committed yet is still tested.
 */
function packApp(root, out, version) {
  const listing = run('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root });
  // A file deleted in the working tree is still listed by git; drop those.
  const files = listing.split('\0').filter((f) => f && existsSync(join(root, f)));
  const listPath = join(out, '.app-files.txt');
  writeFileSync(listPath, files.join('\n') + '\n');
  const target = join(out, 'app.tgz');
  rmSync(target, { force: true });
  const prefix = `DashClaw-${version}/`;
  const isGnu = /GNU tar/.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout || '');
  const args = isGnu
    ? ['-czf', target, '--transform', `s,^,${prefix},`, '-T', listPath]
    : ['-czf', target, '-s', `,^,${prefix},`, '-T', listPath];
  run('tar', args, { cwd: root });
  rmSync(listPath, { force: true });
  return { target, files: files.length };
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Builds the prebuilt server bundle from the app tarball that was just packed,
 * so the source and the prebuilt form of one candidate hold the same code.
 * The build runs in a scratch export under <out>, which is removed afterwards.
 */
function buildBundle(root, out, appTarball) {
  const tree = join(out, '.prebuilt-tree');
  const built = join(out, '.prebuilt-out');
  for (const dir of [tree, built]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(tree, { recursive: true });
  run('tar', ['-xzf', appTarball, '-C', tree, '--strip-components=1']);
  // Installed packages of a checkout with the same lockfile can be reused.
  const lock = (dir) => (existsSync(join(dir, 'package-lock.json')) ? sha256(join(dir, 'package-lock.json')) : null);
  const donor = [root, REPO_ROOT].find((dir) => existsSync(join(dir, 'node_modules', 'next', 'package.json')) && lock(dir) === lock(tree));
  if (donor) {
    // A real copy: a build must never write into the checkout through a link.
    const modules = join(donor, 'node_modules');
    cpSync(modules, join(tree, 'node_modules'), { recursive: true, verbatimSymlinks: true });
  } else {
    run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: tree, shell: process.platform === 'win32' });
  }
  const log = run(process.execPath, [join(tree, 'scripts', 'prebuilt', 'build.mjs'), '--tree', tree, '--out', built], { cwd: tree });
  const made = readdirSync(built).filter((f) => f.endsWith('.tgz'));
  if (made.length !== 1) throw new Error(`scripts/prebuilt/build.mjs produced ${made.length} archives, expected 1: ${log.slice(-300)}`);
  const target = join(out, 'app-prebuilt.tgz');
  rmSync(target, { force: true });
  renameSync(join(built, made[0]), target);
  const name = made[0];
  for (const dir of [tree, built]) rmSync(dir, { recursive: true, force: true });
  return { target, name };
}

/** Puts a bundle somebody built earlier next to the other artifacts. */
function takeBundle(out, bundle, version) {
  const name = basename(bundle);
  // The archive is named dashclaw-server-<version>[-<platform>-<arch>].tgz.
  if (!name.startsWith(`dashclaw-server-${version}`)) {
    throw new Error(`${name} is not a bundle of version ${version}, which is what this tree is.`);
  }
  const target = join(out, 'app-prebuilt.tgz');
  copyFileSync(bundle, target);
  return { target, name };
}

/**
 * @param {string} outDir
 * @param {object} [opts]
 * @param {string} [opts.tree]              the checkout to pack (default: this one)
 * @param {'source'|'prebuilt'} [opts.app]  prebuilt adds the server bundle
 * @param {string|null} [opts.bundle]       a bundle to use instead of building one
 */
export function packCandidate(outDir, { tree = REPO_ROOT, app: appForm = 'source', bundle = null } = {}) {
  const root = resolve(tree);
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  const cliPkg = readJson(join(root, 'cli', 'package.json'));
  const sdkPkg = readJson(join(root, 'sdk', 'package.json'));
  const openclawPkg = readJson(join(root, 'packages', 'openclaw-plugin', 'package.json'));
  const appPkg = readJson(join(root, 'package.json'));

  const cli = npmPack(join(root, 'cli'), out, 'cli.tgz');
  const sdk = npmPack(join(root, 'sdk'), out, 'sdk.tgz');
  const openclaw = npmPack(join(root, 'packages', 'openclaw-plugin'), out, 'openclaw.tgz');
  const app = packApp(root, out, appPkg.version);
  let prebuilt = null;
  if (appForm === 'prebuilt') {
    prebuilt = bundle ? takeBundle(out, resolve(bundle), appPkg.version) : buildBundle(root, out, app.target);
  } else {
    // A bundle left from an earlier pack would not match these sources.
    rmSync(join(out, 'app-prebuilt.tgz'), { force: true });
  }

  let revision = 'unknown';
  let dirty = null;
  try {
    revision = run('git', ['rev-parse', 'HEAD'], { cwd: root }).trim();
    dirty = run('git', ['status', '--porcelain'], { cwd: root }).trim().length > 0;
  } catch {
    // Not a git checkout: the manifest just says so.
  }
  const manifest = {
    packedAt: new Date().toISOString(),
    revision,
    dirty,
    // The whole package.json travels with the tarball so the registry can build
    // a packument entry on a machine that only downloaded the artifacts.
    cli: { name: cliPkg.name, version: cliPkg.version, bytes: statSync(cli).size, packageJson: cliPkg },
    sdk: { name: sdkPkg.name, version: sdkPkg.version, bytes: statSync(sdk).size, packageJson: sdkPkg },
    openclaw: { name: openclawPkg.name, version: openclawPkg.version, bytes: statSync(openclaw).size, packageJson: openclawPkg },
    app: { version: appPkg.version, bytes: statSync(app.target).size, files: app.files, sha256: sha256(app.target) },
    prebuilt: prebuilt ? {
      version: appPkg.version,
      name: prebuilt.name,
      bytes: statSync(prebuilt.target).size,
      sha256: sha256(prebuilt.target),
      // A bundle built elsewhere may hold older code than this tree.
      built_here: !bundle,
    } : null,
  };
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i !== -1 ? argv[i + 1] : null;
  };
  const out = flag('--out');
  const app = flag('--app') || 'source';
  if (!out || !['source', 'prebuilt'].includes(app)) {
    console.error('usage: node scripts/farm/pack.mjs --out <dir> [--tree <dir>] [--app source|prebuilt] [--bundle <file>]');
    process.exit(2);
  }
  const manifest = packCandidate(out, { tree: flag('--tree') || REPO_ROOT, app, bundle: flag('--bundle') });
  const brief = (p) => ({ name: p.name, version: p.version, bytes: p.bytes });
  console.log(JSON.stringify({ ...manifest, cli: brief(manifest.cli), sdk: brief(manifest.sdk), openclaw: brief(manifest.openclaw) }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
