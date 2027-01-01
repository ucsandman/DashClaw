#!/usr/bin/env node
// Packs a working tree (committed or not) into the candidate artifacts the farm
// installs on fresh machines. By default that is the tree this file is in.
//
// A checkout holds neither the derived files nor real version numbers, and a
// release has both. So the tree is first turned into what the release workflow
// would tag (scripts/release/derive.mjs --stamp), in a throwaway worktree:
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
//                    node_modules.
//   --bundle <file>  use this bundle instead of building one. Its version must
//                    match the tree.
//
// Needs git and tar on PATH, the full git history (versions are counted from
// it) and the packages of this repo installed (`npm ci`).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..', '..');

// Loaded when something is packed, not before: a machine of the farm runs from a
// checkout that holds scripts/farm and nothing else.
let git;
let releaseFiles;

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

/** The checkout whose installed packages fit `root`: the same lock file, already installed. */
function installedPackages(root) {
  const lock = (dir) => sha256(join(dir, 'package-lock.json'));
  const donor = [root, REPO_ROOT].find((dir) => existsSync(join(dir, 'node_modules', 'next', 'package.json')) && lock(dir) === lock(root));
  if (!donor) throw new Error(`The packages of ${root} are not installed. Run \`npm ci\` there first.`);
  return join(donor, 'node_modules');
}

/**
 * Checks `root` out a second time, as it is on disk now, and makes it what the
 * release workflow would tag: every derived file, and real versions. Changes
 * that are not committed, and new files that git does not ignore, are included.
 */
function releaseCheckout(root, tree) {
  git(root, ['worktree', 'add', '--detach', '--force', tree, 'HEAD'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const list = (...args) => git(root, [...args, '-z']).split('\0').filter(Boolean);
  for (const file of [...list('diff', '--name-only', 'HEAD'), ...list('ls-files', '-o', '--exclude-standard')]) {
    if (existsSync(join(root, file))) cpSync(join(root, file), join(tree, file), { verbatimSymlinks: true });
    else rmSync(join(tree, file), { force: true });
  }
  git(tree, ['add', '-A']);
  symlinkSync(installedPackages(root), join(tree, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  run(process.execPath, [join(tree, 'scripts/release/derive.mjs'), '--stamp', '--quiet'], { cwd: tree });
  const files = releaseFiles(tree, readJson(join(tree, 'release.json')));
  // Chunked so a long file list never exceeds the OS argument limit.
  for (let i = 0; i < files.length; i += 200) git(tree, ['add', '-f', '--', ...files.slice(i, i + 200)]);
}

/** The app tarball, made the way GitHub makes the one of a tag: one top-level folder, every file of the commit. */
function packApp(tree, out, version) {
  const target = join(out, 'app.tgz');
  git(tree, ['archive', '--format=tar.gz', `--prefix=DashClaw-${version}/`, '-o', target, git(tree, ['write-tree'])]);
  return { target, files: git(tree, ['ls-files']).split('\n').length };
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
  // A real copy: a build must never write into the checkout through a link.
  cpSync(installedPackages(root), join(tree, 'node_modules'), { recursive: true, verbatimSymlinks: true });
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
export async function packCandidate(outDir, { tree = REPO_ROOT, app: appForm = 'source', bundle = null } = {}) {
  ({ git, releaseFiles } = await import('../release/lib/release-tree.mjs'));
  const root = resolve(tree);
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'dashclaw-farm-pack-'));
  const checkout = join(work, 'tree');
  try {
    releaseCheckout(root, checkout);
    return packCheckout(root, checkout, out, { appForm, bundle });
  } finally {
    // The link goes first: a delete that followed it would empty the real node_modules.
    rmSync(join(checkout, 'node_modules'), { force: true });
    try { git(root, ['worktree', 'remove', '--force', checkout], { stdio: 'ignore' }); } catch { /* the folder goes below */ }
    rmSync(work, { recursive: true, force: true });
    try { git(root, ['worktree', 'prune'], { stdio: 'ignore' }); } catch { /* best effort */ }
  }
}

function packCheckout(root, checkout, out, { appForm, bundle }) {
  const cliPkg = readJson(join(checkout, 'cli', 'package.json'));
  const sdkPkg = readJson(join(checkout, 'sdk', 'package.json'));
  const openclawPkg = readJson(join(checkout, 'packages', 'openclaw-plugin', 'package.json'));
  const { version } = readJson(join(checkout, 'package.json'));

  const cli = npmPack(join(checkout, 'cli'), out, 'cli.tgz');
  const sdk = npmPack(join(checkout, 'sdk'), out, 'sdk.tgz');
  const openclaw = npmPack(join(checkout, 'packages', 'openclaw-plugin'), out, 'openclaw.tgz');
  const app = packApp(checkout, out, version);
  let prebuilt = null;
  if (appForm === 'prebuilt') {
    prebuilt = bundle ? takeBundle(out, resolve(bundle), version) : buildBundle(root, out, app.target);
  } else {
    // A bundle left from an earlier pack would not match these sources.
    rmSync(join(out, 'app-prebuilt.tgz'), { force: true });
  }

  const manifest = {
    packedAt: new Date().toISOString(),
    revision: git(root, ['rev-parse', 'HEAD']),
    dirty: git(root, ['status', '--porcelain']).length > 0,
    // The whole package.json travels with the tarball so the registry can build
    // a packument entry on a machine that only downloaded the artifacts.
    cli: { name: cliPkg.name, version: cliPkg.version, bytes: statSync(cli).size, packageJson: cliPkg },
    sdk: { name: sdkPkg.name, version: sdkPkg.version, bytes: statSync(sdk).size, packageJson: sdkPkg },
    openclaw: { name: openclawPkg.name, version: openclawPkg.version, bytes: statSync(openclaw).size, packageJson: openclawPkg },
    app: { version, bytes: statSync(app.target).size, files: app.files, sha256: sha256(app.target) },
    prebuilt: prebuilt ? {
      version,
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

async function main() {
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
  const manifest = await packCandidate(out, { tree: flag('--tree') || REPO_ROOT, app, bundle: flag('--bundle') });
  const brief = (p) => ({ name: p.name, version: p.version, bytes: p.bytes });
  console.log(JSON.stringify({ ...manifest, cli: brief(manifest.cli), sdk: brief(manifest.sdk), openclaw: brief(manifest.openclaw) }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
