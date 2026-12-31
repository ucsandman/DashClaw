#!/usr/bin/env node
// Builds the prebuilt server bundle that lets `npx dashclaw up` skip
// `npm ci` and `next build` on the user's machine.
//
//   node scripts/prebuilt/build.mjs [--tree <dir>] [--out <dir>] [--target any|host]
//                                   [--skip-build] [--keep-stage] [--include-marketing-media]
//
//   --tree   the app tree to build from. Default: the repo this script lives in.
//            The tree needs its node_modules (run `npm ci` there first).
//   --out    where the archive, its .sha256 file and the staging folder go.
//            Default: <tree>/.next/prebuilt (already ignored by git).
//   --target any   one portable bundle (default). Native image binaries are
//                  dropped; the WebAssembly build of sharp serves every platform.
//            host  keep the native binaries of the machine running the build.
//                  The archive name carries <platform>-<arch>.
//   --skip-build   reuse <tree>/.next/standalone instead of running `next build`.
//                  Only for a tree this script built before: a plain
//                  `next build` prerenders the login page without its password form.
//
// Output:
//   <out>/dashclaw-server-<version>[-<platform>-<arch>].tgz
//   <out>/dashclaw-server-<version>[-<platform>-<arch>].tgz.sha256
//
// The archive holds one top-level folder (the same shape as a GitHub tag
// tarball, so the CLI extracts both the same way). Inside it:
//   dashclaw-prebuilt.json   the manifest the CLI reads (cli/lib/up/prebuilt.js)
//   dashclaw-server.js       the server entry
//   server.js .next/ node_modules/ package.json   Next standalone output
//   public/                  static files
//   scripts/                 setup.mjs and the migration scripts, bundled to plain JS
//   drizzle/ app/lib/guardrails/packs/ docs/prompts/ sdk/README.md   files read at runtime
//
// See scripts/prebuilt/README.md.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGzip } from 'node:zlib';
import { MODULES_LOADER, packModules } from './pack-modules.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

export const MANIFEST_NAME = 'dashclaw-prebuilt.json';
export const MANIFEST_SCHEMA = 1;
export const SERVER_ENTRY = 'dashclaw-server.js';

// Files outside the Next output that the server or setup opens at runtime,
// relative to the app root. Copied as they are.
export const RUNTIME_DATA = [
  'drizzle',                    // auto-migrate.mjs and /api/setup/migrate read the SQL chain
  'app/lib/guardrails/packs',   // policy packs: seeded at org birth, listed by /api/policies/templates
  'docs/prompts',               // /api/prompts/*/raw
  'sdk/README.md',              // /api/docs/raw
  'LICENSE',
];

// Paths app code looks for under process.cwd() that a bundle leaves out on
// purpose (they are optional, or created at runtime).
const OPTIONAL_RUNTIME_PATHS = ['public', '.env', '.env.backup', 'openclaw.plugin.json'];

// Left out of public/ by default: 63 MB of archived launch videos that no page
// links to. Everything else in public/ ships.
const PUBLIC_EXCLUDES = ['media/marketing'];

// Scripts bundled next to the setup migration list.
const EXTRA_SCRIPTS = ['scripts/setup.mjs', 'scripts/_run-with-env.mjs'];

function parseArgs(argv) {
  const out = { tree: REPO_ROOT, out: null, target: 'any', skipBuild: false, keepStage: false, marketingMedia: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tree') out.tree = resolve(argv[++i]);
    else if (a === '--out') out.out = resolve(argv[++i]);
    else if (a === '--target') out.target = argv[++i];
    else if (a === '--skip-build') out.skipBuild = true;
    else if (a === '--keep-stage') out.keepStage = true;
    else if (a === '--include-marketing-media') out.marketingMedia = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!['any', 'host'].includes(out.target)) throw new Error('--target must be "any" or "host".');
  if (!out.out) out.out = join(out.tree, '.next', 'prebuilt');
  return out;
}

const log = (msg) => console.error(`[prebuilt] ${msg}`);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

function walk(dir, visit) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, visit);
    else visit(full);
  }
}

function dirSize(dir) {
  let bytes = 0;
  let files = 0;
  walk(dir, (file) => { bytes += statSync(file).size; files += 1; });
  return { bytes, files };
}

/**
 * The environment `next build` runs with.
 *
 * A source install builds AFTER setup wrote .env.local, so pages prerendered
 * at build time see those keys. The login page is one of them: it decides at
 * build time whether to render the password form from whether
 * DASHCLAW_LOCAL_ADMIN_PASSWORD is set. To prerender the same HTML the bundle
 * build sets every key setup.mjs writes, with throwaway values, and
 * assertNoPlaceholderLeak() proves none of the values reached the output.
 * DATABASE_URL stays unset: there is no database at build time.
 */
function buildEnv(placeholders) {
  const env = { ...process.env };
  for (const key of ['VERCEL', 'VERCEL_ENV', 'DATABASE_URL', 'DASHCLAW_HOSTED', 'NEXT_PUBLIC_HOSTED_TRIAL_URL']) delete env[key];
  return {
    ...env,
    NEXT_TELEMETRY_DISABLED: '1',
    DASHCLAW_MODE: 'self_host',
    NEXT_PUBLIC_DASHCLAW_MODE: 'self_host',
    NEXTAUTH_URL: 'http://localhost:3000',
    NEXTAUTH_SECRET: placeholders.NEXTAUTH_SECRET,
    DASHCLAW_LOCAL_ADMIN_PASSWORD: placeholders.DASHCLAW_LOCAL_ADMIN_PASSWORD,
    DASHCLAW_API_KEY: placeholders.DASHCLAW_API_KEY,
    ENCRYPTION_KEY: placeholders.ENCRYPTION_KEY,
    CRON_SECRET: placeholders.CRON_SECRET,
  };
}

function makePlaceholders() {
  const token = () => randomBytes(16).toString('hex');
  return {
    NEXTAUTH_SECRET: `dcph${token()}`,
    DASHCLAW_LOCAL_ADMIN_PASSWORD: `dcph${token()}`,
    DASHCLAW_API_KEY: `oc_live_dcph${token()}`,
    ENCRYPTION_KEY: `dcph${token()}`.slice(0, 32),
    CRON_SECRET: `dcph${token()}`,
  };
}

function runNextBuild(tree, placeholders) {
  for (const name of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    if (existsSync(join(tree, name))) {
      throw new Error(
        `${join(tree, name)} exists. Next loads it during the build, which would bake this machine's settings into `
        + 'a bundle meant for other machines. Build from a clean export of the tree instead.',
      );
    }
  }
  const nextBin = join(tree, 'node_modules', 'next', 'dist', 'bin', 'next');
  if (!existsSync(nextBin)) throw new Error(`${nextBin} is missing. Run \`npm ci\` in ${tree} first.`);
  log(`next build in ${tree}`);
  const started = Date.now();
  const res = spawnSync(process.execPath, [nextBin, 'build'], {
    cwd: tree, stdio: ['ignore', 'inherit', 'inherit'], env: buildEnv(placeholders),
  });
  if (res.status !== 0) throw new Error(`next build failed (exit ${res.status}).`);
  return Math.round((Date.now() - started) / 1000);
}

/** Every literal path app code joins onto process.cwd(), e.g. "docs/prompts/x.md". */
function cwdReadsInApp(tree) {
  const found = [];
  const pattern = /(?:join|resolve)\(\s*process\.cwd\(\)((?:\s*,\s*(?:'[^']*'|"[^"]*"))*)/g;
  walk(join(tree, 'app'), (file) => {
    if (!/\.(?:[cm]?[jt]sx?)$/.test(file) || /__tests__|\.test\./.test(file)) return;
    const src = readFileSync(file, 'utf8');
    if (!src.includes('process.cwd()')) return;
    for (const match of src.matchAll(pattern)) {
      const parts = [...match[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2]);
      found.push({ file: relative(tree, file).split(sep).join('/'), path: parts.join('/') });
    }
  });
  return found;
}

/**
 * Fails the build when app code reads a path under process.cwd() that the
 * bundle does not ship. Next traces such reads into a normal build, so a new
 * one works everywhere except here; this check is what notices.
 */
function assertRuntimeReadsCovered(tree) {
  const known = [...RUNTIME_DATA, ...OPTIONAL_RUNTIME_PATHS];
  const covered = (path) => known.some((k) => path === k || path.startsWith(`${k}/`) || k.startsWith(`${path}/`));
  const missing = cwdReadsInApp(tree).filter((read) => {
    if (!read.path || read.path.startsWith('..')) return false; // fully dynamic or outside the app: nothing to ship
    return !covered(read.path);
  });
  if (missing.length) {
    throw new Error(
      'App code reads files the prebuilt bundle does not ship:\n'
      + missing.map((m) => `  ${m.path}   (${m.file})`).join('\n')
      + '\nAdd the path to RUNTIME_DATA in scripts/prebuilt/build.mjs (or to OPTIONAL_RUNTIME_PATHS if a bundle can do without it).',
    );
  }
}

/**
 * Rewrites `import.meta.url` in app sources so a module bundled into
 * scripts/<name>.mjs still resolves files relative to where it lived in the
 * tree. catastrophe-pack.mjs finds its YAML pack that way.
 */
function importMetaUrlPlugin(tree) {
  return {
    name: 'dashclaw-import-meta-url',
    setup(build) {
      build.onLoad({ filter: /\.(?:[cm]?[jt]sx?)$/ }, (args) => {
        if (args.path.includes(`${sep}node_modules${sep}`)) return null;
        const source = readFileSync(args.path, 'utf8');
        if (!source.includes('import.meta.url')) return null;
        const rel = relative(tree, args.path).split(sep).join('/');
        const ext = args.path.slice(args.path.lastIndexOf('.') + 1);
        const loader = { ts: 'ts', mts: 'ts', cts: 'ts', tsx: 'tsx', jsx: 'jsx' }[ext] ?? 'js';
        return {
          // Every bundled entry lands in <app>/scripts/, so "../<rel>" is the
          // module's original place inside the app.
          contents: source.replaceAll('import.meta.url', `new URL(${JSON.stringify(`../${rel}`)}, import.meta.url).href`),
          loader,
        };
      });
    },
  };
}

async function bundleScripts(tree, stage) {
  const prerequisites = await import(pathToFileURL(join(tree, 'app', 'lib', 'setup', 'runtime-prerequisites.mjs')).href);
  const scripts = [...new Set([...EXTRA_SCRIPTS, ...prerequisites.SETUP_MIGRATION_SCRIPTS])];
  for (const script of scripts) {
    if (!script.startsWith('scripts/') || script.slice('scripts/'.length).includes('/')) {
      throw new Error(`Setup script ${script} is not directly under scripts/. The import.meta.url rewrite assumes it is.`);
    }
    if (!existsSync(join(tree, script))) throw new Error(`Setup script ${script} is missing from ${tree}.`);
  }
  const esbuild = createRequire(join(tree, 'package.json'))('esbuild');
  const result = await esbuild.build({
    absWorkingDir: tree,
    entryPoints: scripts.map((s) => join(tree, s)),
    outdir: join(stage, 'scripts'),
    outbase: join(tree, 'scripts'),
    outExtension: { '.js': '.mjs' },
    bundle: true,
    splitting: false,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
    // CommonJS dependencies call require() for node builtins; an ES module has none.
    banner: { js: "import { createRequire as __dashclawCreateRequire } from 'node:module';\nconst require = __dashclawCreateRequire(import.meta.url);" },
    plugins: [importMetaUrlPlugin(tree)],
  });
  for (const script of scripts) {
    const check = spawnSync(process.execPath, ['--check', join(stage, script)], { encoding: 'utf8' });
    if (check.status !== 0) throw new Error(`Bundled ${script} does not parse:\n${check.stderr}`);
  }
  const inputs = Object.keys(result.metafile.inputs).filter((p) => !p.includes('node_modules/'));
  return { scripts, inputs };
}

/** Removes native image binaries so one archive runs on every platform. */
function pruneNativeForAny(stage) {
  const imgDir = join(stage, 'node_modules', '@img');
  const removed = [];
  if (existsSync(imgDir)) {
    for (const name of readdirSync(imgDir)) {
      if (name.startsWith('sharp-') && name !== 'sharp-wasm32') {
        rmSync(join(imgDir, name), { recursive: true, force: true });
        removed.push(`@img/${name}`);
      }
    }
  }
  const hasSharp = existsSync(join(stage, 'node_modules', 'sharp'));
  if (hasSharp && !existsSync(join(imgDir, 'sharp-wasm32', 'package.json'))) {
    throw new Error(
      '@img/sharp-wasm32 is not in the standalone output, so image optimisation would have no binary on a machine '
      + 'unlike this one. Use --target host and publish one bundle per platform.',
    );
  }
  const natives = [];
  walk(stage, (file) => { if (file.endsWith('.node')) natives.push(relative(stage, file)); });
  if (natives.length) {
    throw new Error(`Native modules remain in a bundle meant for any platform:\n  ${natives.join('\n  ')}\nUse --target host, or teach pruneNativeForAny about them.`);
  }
  return removed;
}

/**
 * Files under .next that the server never opens: source maps, trace lists, and
 * the manifests the build writes next to every route. The server reads the
 * merged ones in .next and .next/server.
 */
const BUILD_ONLY = /\.map$|\.nft\.json$|\/server\/app\/.*\/(?:server-reference|app-paths|build|next-font)-manifest\.json$/;
/** Read per route, and a missing one counts as empty. */
const LOADABLE = /\/server\/app\/.*\/react-loadable-manifest\.json$/;

/**
 * Removes what only the build needs. Every file costs time on Windows, where
 * the virus scanner opens each one.
 */
export function pruneBuildLeftovers(stage) {
  let count = 0;
  walk(join(stage, '.next'), (file) => {
    const path = file.split(sep).join('/');
    if (!BUILD_ONLY.test(path) && !(LOADABLE.test(path) && readFileSync(file, 'utf8').trim() === '{}')) return;
    rmSync(file);
    count += 1;
  });
  return count;
}

/**
 * Writes the server entry: Next's generated server.js with one line changed,
 * after the loader for the packed modules.
 *
 * server.js binds `process.env.HOSTNAME || '0.0.0.0'`. HOSTNAME is the machine
 * name on most Linux systems and in every container, so the server would bind
 * that name instead of all interfaces, and it would report that name as its
 * own address. `next start`, which a source install runs, passes no hostname:
 * it listens on IPv6 and IPv4 and takes the address from each request. The
 * entry does the same unless DASHCLAW_HOSTNAME is set.
 */
function writeServerEntry(stage) {
  const stock = readFileSync(join(stage, 'server.js'), 'utf8');
  const line = "const hostname = process.env.HOSTNAME || '0.0.0.0'";
  if (stock.split(line).length !== 2) {
    throw new Error(
      `Next's generated server.js no longer contains exactly one \`${line}\`. `
      + 'Update writeServerEntry in scripts/prebuilt/build.mjs for this Next version.',
    );
  }
  const entry = stock.replace(line, 'const hostname = process.env.DASHCLAW_HOSTNAME || undefined');
  writeFileSync(join(stage, SERVER_ENTRY), `require('./${MODULES_LOADER}')\n${entry}`);
  rmSync(join(stage, 'server.js')); // cannot start on its own: it does not know the packed modules
}

/**
 * `node --import tsx scripts/<x>.mjs` is how the source tree runs these
 * scripts, and the app prints that form in its repair hints. The bundled
 * scripts are plain JS, so the loader has nothing to do: an empty package
 * under the same name keeps those commands working.
 */
function writeTsxPlaceholder(stage) {
  const dir = join(stage, 'node_modules', 'tsx');
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: 'tsx',
    version: '0.0.0-dashclaw-prebuilt',
    description: 'Empty stand-in. The scripts in this bundle are already plain JavaScript.',
    type: 'module',
    exports: { '.': './index.mjs' },
  }, null, 2)}\n`);
  writeFileSync(join(dir, 'index.mjs'), '// Intentionally empty. See scripts/prebuilt/README.md in the DashClaw repository.\n');
}

function assertNoPlaceholderLeak(stage, placeholders) {
  const needles = Object.values(placeholders).map((v) => Buffer.from(v));
  const marker = Buffer.from('dcph');
  const leaks = [];
  walk(stage, (file) => {
    const data = readFileSync(file);
    if (!data.includes(marker)) return;
    if (needles.some((needle) => data.includes(needle))) leaks.push(relative(stage, file));
  });
  if (leaks.length) {
    throw new Error(`Build-time placeholder secrets were baked into the output:\n  ${leaks.join('\n  ')}\nA page renders one of the keys setup.mjs writes at build time.`);
  }
}

async function sha256File(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** bsdtar on Windows: GNU tar from Git Bash reads `C:\path` as a remote host. */
function tarBinary() {
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  return process.platform === 'win32' && existsSync(system) ? system : 'tar';
}

function tar(args) {
  const res = spawnSync(tarBinary(), args, { stdio: ['ignore', 'inherit', 'inherit'] });
  if (res.error) throw new Error(`tar could not start: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`tar ${args[0]} exited ${res.status}.`);
}

/**
 * Packs <stageParent>/<topDir> with the manifest and package.json as the LAST
 * two entries. The CLI treats a folder that has package.json as a finished
 * extract, so an extract that was interrupted must not have it yet.
 */
async function pack(stageParent, topDir, archive) {
  const tarPath = archive.replace(/\.tgz$/, '.tar');
  const last = [MANIFEST_NAME, 'package.json'];
  const held = join(stageParent, '.held');
  mkdirSync(held, { recursive: true });
  for (const name of last) renameSync(join(stageParent, topDir, name), join(held, name));
  try {
    tar(['-cf', tarPath, '-C', stageParent, topDir]);
  } finally {
    for (const name of last) renameSync(join(held, name), join(stageParent, topDir, name));
    rmSync(held, { recursive: true, force: true });
  }
  tar(['-rf', tarPath, '-C', stageParent, ...last.map((name) => `${topDir}/${name}`)]);
  await pipeline(createReadStream(tarPath), createGzip({ level: 9 }), createWriteStream(archive));
  rmSync(tarPath, { force: true });
}

/** The commit the tree is at. In CI a manual run checks out a tag that GITHUB_SHA does not name. */
function gitRevision(tree) {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: tree, encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  return process.env.GITHUB_SHA ?? null;
}

/**
 * The version the built server reports. next.config.js asks the same resolver,
 * and the CLI refuses a server that answers with another version than the
 * bundle it unpacked. In a plain checkout package.json holds a placeholder.
 */
export function bundleVersion(tree) {
  const resolver = join(tree, 'scripts', 'release', 'lib', 'versions.cjs');
  if (!existsSync(resolver)) return readJson(join(tree, 'package.json')).version;
  return createRequire(resolver)(resolver).resolveVersions(tree).versions.platform;
}

export async function buildPrebuilt(options) {
  const { tree, target } = options;
  const pkg = readJson(join(tree, 'package.json'));
  const version = bundleVersion(tree);
  const nextPkg = readJson(join(tree, 'node_modules', 'next', 'package.json'));
  const hostTarget = `${process.platform}-${process.arch}`;
  const targetName = target === 'any' ? 'any' : hostTarget;

  assertRuntimeReadsCovered(tree);

  const placeholders = makePlaceholders();
  const standalone = join(tree, '.next', 'standalone');
  let buildSeconds = null;
  if (!options.skipBuild) buildSeconds = runNextBuild(tree, placeholders);
  if (!existsSync(join(standalone, 'server.js'))) {
    throw new Error(
      `${join(standalone, 'server.js')} is missing. next.config.js turns standalone output off when VERCEL is set; `
      + 'build without it.',
    );
  }

  const base = `dashclaw-server-${version}`;
  const stageParent = join(options.out, 'stage');
  const stage = join(stageParent, base);
  rmSync(stageParent, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  // 1. Next standalone output. The trace pulls in the whole repository (a
  //    dynamic fs call in app/lib/widget/presence.ts), so take only what the
  //    server needs instead of the folder as a whole.
  log('copying the standalone server');
  for (const name of ['server.js', 'package.json', '.next', 'node_modules']) {
    cpSync(join(standalone, name), join(stage, name), { recursive: true });
  }
  const stagedPkg = join(stage, 'package.json');
  writeFileSync(stagedPkg, `${JSON.stringify({ ...readJson(stagedPkg), version }, null, 2)}\n`);
  cpSync(join(tree, '.next', 'static'), join(stage, '.next', 'static'), { recursive: true });

  // 2. public/
  const excluded = options.marketingMedia ? [] : PUBLIC_EXCLUDES;
  const publicRoot = join(tree, 'public');
  cpSync(publicRoot, join(stage, 'public'), {
    recursive: true,
    filter: (src) => {
      const rel = relative(publicRoot, src).split(sep).join('/');
      return !excluded.some((x) => rel === x || rel.startsWith(`${x}/`));
    },
  });

  // 3. Files read at runtime.
  for (const item of RUNTIME_DATA) {
    const from = join(tree, item);
    if (!existsSync(from)) throw new Error(`Runtime data ${item} is missing from ${tree}.`);
    cpSync(from, join(stage, item), { recursive: true });
  }

  // 4. Setup and migration scripts as plain JS.
  log('bundling setup and migration scripts');
  const { scripts } = await bundleScripts(tree, stage);

  // 5. Platform handling, server entry, loader stand-in.
  const prunedNative = target === 'any' ? pruneNativeForAny(stage) : [];
  log(`left out ${pruneBuildLeftovers(stage)} files that only the build needs`);
  writeServerEntry(stage);
  writeTsxPlaceholder(stage);

  if (!options.skipBuild) assertNoPlaceholderLeak(stage, placeholders);
  log(`packed ${packModules(stage)} modules into one file`);

  // 6. Manifest.
  const manifest = {
    schema: MANIFEST_SCHEMA,
    name: 'dashclaw-server',
    version,
    target: targetName,
    platform: target === 'any' ? 'any' : process.platform,
    arch: target === 'any' ? 'any' : process.arch,
    node: nextPkg.engines?.node ?? pkg.engines?.node ?? '>=20.9.0',
    builtAt: new Date().toISOString(),
    builtOn: { platform: process.platform, arch: process.arch, node: process.version },
    next: nextPkg.version,
    revision: gitRevision(tree),
    start: {
      command: 'node',
      args: [SERVER_ENTRY, '-p', '{port}'],
      env: { PORT: '{port}' },
      envFile: '.env.local',
      health: '/api/health',
    },
    setup: {
      command: 'node',
      args: ['scripts/setup.mjs', '--yes', '--json', '--database-url', '{databaseUrl}', '--skip-install', '--skip-build'],
      envFile: '.env.local',
    },
    scripts,
    runtimeData: RUNTIME_DATA,
    excluded: excluded.map((x) => `public/${x}`),
    prunedNative,
  };
  writeFileSync(join(stage, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);

  // 7. Archive and checksum.
  const archiveName = target === 'any' ? `${base}.tgz` : `${base}-${hostTarget}.tgz`;
  const archive = join(options.out, archiveName);
  log(`packing ${archiveName}`);
  await pack(stageParent, base, archive);
  const sha256 = await sha256File(archive);
  writeFileSync(`${archive}.sha256`, `${sha256}  ${archiveName}\n`);

  const extracted = dirSize(stage);
  const summary = {
    archive,
    sha256,
    target: targetName,
    version,
    compressedBytes: statSync(archive).size,
    extractedBytes: extracted.bytes,
    files: extracted.files,
    buildSeconds,
    stage: options.keepStage ? stage : null,
  };
  if (!options.keepStage) rmSync(stageParent, { recursive: true, force: true });
  return summary;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildPrebuilt(parseArgs(process.argv.slice(2))).then((summary) => {
    log(`done: ${summary.archive}`);
    console.log(JSON.stringify(summary, null, 2));
  }).catch((error) => {
    console.error(`[prebuilt] FAILED: ${error.message}`);
    process.exit(1);
  });
}
