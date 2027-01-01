// cli/lib/up/prebuilt.js
//
// The prebuilt server bundle: a release asset that holds the app already
// installed and built, so `dashclaw up` can skip `npm ci` and `next build`.
// Built by scripts/prebuilt/build.mjs; described in scripts/prebuilt/README.md.
//
// Everything here is a plain function with its effects passed in. Nothing in
// this file changes what `up` does until the orchestrator calls it, and a
// machine that finds no bundle builds from source exactly as before.
//
//   where to look      prebuiltCandidates, findPrebuilt
//   fetch              fetchPrebuiltApp
//   recognise a bundle readPrebuiltManifest, validatePrebuiltManifest, detectPrebuilt
//   run it             prebuiltSetupCommand, prebuiltServerCommand
//   own the process    commandLooksLikePrebuiltServer

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { releaseTagCandidates } from './fetch-app.js';
import { discard, saveArchive, unpackArchive } from './unpack.js';

const REPO = 'ucsandman/DashClaw';

/** The file at the root of an extracted bundle that marks it as one. */
export const PREBUILT_MANIFEST = 'dashclaw-prebuilt.json';
/** The manifest layout this CLI understands. */
export const PREBUILT_SCHEMA = 1;

/** Set DASHCLAW_NO_PREBUILT=1 to always build from source. */
export function prebuiltDisabled(env = process.env) {
  return /^(1|true|yes)$/i.test(String(env.DASHCLAW_NO_PREBUILT ?? ''));
}

/** `dashclaw-server-<version>.tgz` for every platform, or `...-<platform>-<arch>.tgz` for one. */
export function prebuiltAssetName({ version, target = 'any' }) {
  return target === 'any' ? `dashclaw-server-${version}.tgz` : `dashclaw-server-${version}-${target}.tgz`;
}

/** Direct download URL of a release asset. Not an API call, so it is not rate limited. */
export function prebuiltAssetUrl({ version, target = 'any', tag = `v${version}`, repo = REPO }) {
  return `https://github.com/${repo}/releases/download/${tag}/${prebuiltAssetName({ version, target })}`;
}

/**
 * Every place a bundle for `version` can be, best first: the bundle built for
 * this platform, then the portable one, each under every tag form a release
 * can carry (`v<version>` and `platform-v<version>`). An empty result, or no
 * candidate that exists, means build from source.
 *
 * @returns {{ target: string, tag: string, name: string, url: string, sha256Url: string }[]}
 */
export function prebuiltCandidates({
  version, platform = process.platform, arch = process.arch, tags = releaseTagCandidates(version),
}) {
  const out = [];
  for (const target of [`${platform}-${arch}`, 'any']) {
    for (const tag of tags) {
      const url = prebuiltAssetUrl({ version, target, tag });
      out.push({ target, tag, name: prebuiltAssetName({ version, target }), url, sha256Url: `${url}.sha256` });
    }
  }
  return out;
}

// ── Node version ranges ──────────────────────────────────────────────────────

function parseVersion(text) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(text ?? '').trim());
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

function testComparator(version, comparator) {
  if (comparator === '*' || comparator === 'x') return true;
  const m = /^(>=|<=|>|<|=|\^|~)?v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(comparator);
  if (!m) return false;
  const op = m[1] ?? '=';
  const wild = (part) => part === undefined || part === 'x' || part === '*';
  const base = [Number(m[2]), wild(m[3]) ? 0 : Number(m[3]), wild(m[4]) ? 0 : Number(m[4])];
  const c = compareVersions(version, base);
  if (op === '>=') return c >= 0;
  if (op === '>') return c > 0;
  if (op === '<=') return c <= 0;
  if (op === '<') return c < 0;
  if (op === '^') return c >= 0 && version[0] === base[0];
  if (op === '~') return c >= 0 && version[0] === base[0] && (wild(m[3]) || version[1] === base[1]);
  // '=' and bare versions: a missing part matches anything ("20" is 20.x.x).
  if (version[0] !== base[0]) return false;
  if (!wild(m[3]) && version[1] !== base[1]) return false;
  return wild(m[4]) || version[2] === base[2];
}

/**
 * Does `nodeVersion` satisfy an `engines.node` style range? Handles the forms
 * that appear in practice (`>=20.9.0`, `^20.9.0 || >=22`, `20.x`). A range
 * this cannot read is not satisfied: the caller then builds from source.
 */
export function satisfiesNodeRange(nodeVersion, range) {
  const version = parseVersion(nodeVersion);
  if (!version) return false;
  const alternatives = String(range ?? '').split('||').map((s) => s.trim()).filter(Boolean);
  return alternatives.some((alternative) => alternative
    .replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
    .split(/\s+/)
    .every((comparator) => testComparator(version, comparator)));
}

// ── Recognising a bundle ─────────────────────────────────────────────────────

/** The manifest of the bundle extracted at `appDir`, or null when there is none. */
export function readPrebuiltManifest(appDir, { readFile = readFileSync } = {}) {
  if (!appDir) return null;
  try {
    const parsed = JSON.parse(readFile(join(appDir, PREBUILT_MANIFEST), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // absent or unreadable: not a bundle
  }
}

const SCRIPT_ARG = /^(?![-/\\])(?!.*\.\.)[\w./-]+\.(?:mjs|cjs|js)$/;

function commandProblem(step, name) {
  if (!step || typeof step !== 'object') return `the manifest has no "${name}" command`;
  if (step.command !== 'node') return `the "${name}" command is ${JSON.stringify(step.command)}, expected "node"`;
  if (!Array.isArray(step.args) || step.args.length === 0 || step.args.some((a) => typeof a !== 'string')) {
    return `the "${name}" command has no usable arguments`;
  }
  if (!SCRIPT_ARG.test(step.args[0])) return `the "${name}" command does not start with a script inside the bundle`;
  return null;
}

/**
 * Can this machine run the bundle the manifest describes?
 *
 * @param {object} manifest
 * @param {object} [expect]
 * @param {string} [expect.version]     the app version that was asked for
 * @param {string} [expect.platform]    default process.platform
 * @param {string} [expect.arch]        default process.arch
 * @param {string} [expect.nodeVersion] default process.version
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validatePrebuiltManifest(manifest, {
  version, platform = process.platform, arch = process.arch, nodeVersion = process.version,
} = {}) {
  const no = (reason) => ({ ok: false, reason });
  if (!manifest || typeof manifest !== 'object') return no('the manifest is missing or unreadable');
  if (manifest.schema !== PREBUILT_SCHEMA) {
    return no(`the manifest layout is ${JSON.stringify(manifest.schema)} and this CLI reads ${PREBUILT_SCHEMA}; update the CLI`);
  }
  if (typeof manifest.version !== 'string' || !manifest.version) return no('the manifest names no version');
  if (version && manifest.version !== version) return no(`the bundle is version ${manifest.version}, not ${version}`);
  const anyPlatform = manifest.platform === 'any' && manifest.arch === 'any';
  if (!anyPlatform && (manifest.platform !== platform || manifest.arch !== arch)) {
    return no(`the bundle was built for ${manifest.platform}-${manifest.arch} and this machine is ${platform}-${arch}`);
  }
  if (!satisfiesNodeRange(nodeVersion, manifest.node)) {
    return no(`the bundle needs Node ${manifest.node} and this is ${nodeVersion}`);
  }
  const problem = commandProblem(manifest.start, 'start') ?? commandProblem(manifest.setup, 'setup');
  return problem ? no(problem) : { ok: true };
}

/**
 * Is `appDir` an extracted bundle, and is it usable here?
 * null when it is not a bundle at all (a source tree, or nothing).
 *
 * @returns {null | { manifest: object, ok: boolean, reason?: string }}
 */
export function detectPrebuilt(appDir, expect = {}, { exists = existsSync, readFile = readFileSync } = {}) {
  const manifest = readPrebuiltManifest(appDir, { readFile });
  if (!manifest) return null;
  const verdict = validatePrebuiltManifest(manifest, expect);
  if (!verdict.ok) return { manifest, ok: false, reason: verdict.reason };
  for (const file of ['package.json', manifest.start.args[0], manifest.setup.args[0]]) {
    if (!exists(join(appDir, file))) return { manifest, ok: false, reason: `${file} is missing from the bundle (an interrupted download?)` };
  }
  return { manifest, ok: true };
}

// ── Running a bundle ─────────────────────────────────────────────────────────

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (whole, key) => (values[key] === undefined ? whole : String(values[key])));
}

/**
 * The setup command for a bundle: the same script, flags and one-line JSON
 * result as a source install, run by bare `node` (the bundled scripts are
 * plain JS, so there is no `--import tsx`). Run it with cwd = appDir. It
 * needs nothing in the environment and writes <appDir>/.env.local.
 *
 * @param {object} opts
 * @param {object} opts.manifest
 * @param {string} opts.databaseUrl
 * @param {number|null} [opts.port]  passed on as --port when it is not 3000, as for a source install
 * @returns {{ cmd: 'node', args: string[], env: Record<string, string> }}
 */
export function prebuiltSetupCommand({ manifest, databaseUrl, port = null }) {
  const args = manifest.setup.args.map((a) => fill(a, { databaseUrl }));
  if (port && Number(port) !== 3000) args.push('--port', String(port));
  return { cmd: 'node', args, env: {} };
}

/**
 * How to start the server of the bundle at `appDir`, in the shape
 * serverCommand() in run.js returns ({ cmd, args, opts }), or null when
 * `appDir` is not a usable bundle (the caller then starts `next start`).
 *
 * The server reads <appDir>/.env.local by itself at boot, like `next start`
 * does, so the database URL, secrets and the one-time sign-in token reach it
 * with no help. Only the port has to be passed: the entry reads PORT. The
 * same port rides along as `-p <port>`, which the entry ignores; it is there
 * so the process can be recognised later (commandLooksLikePrebuiltServer).
 *
 * @returns {null | { cmd: string, args: string[], opts: { env: Record<string, string> } }}
 */
export function prebuiltServerCommand({
  appDir, port, execPath = process.execPath, env = process.env,
  manifest = undefined, exists = existsSync, readFile = readFileSync,
}) {
  let usable = manifest;
  if (!usable) {
    const found = detectPrebuilt(appDir, {}, { exists, readFile });
    if (!found?.ok) return null;
    usable = found.manifest;
  }
  const values = { port };
  const extraEnv = Object.fromEntries(
    Object.entries(usable.start.env ?? {}).map(([key, value]) => [key, fill(value, values)]),
  );
  return {
    cmd: execPath,
    args: usable.start.args.map((a) => fill(a, values)),
    opts: { env: { ...env, ...extraEnv } },
  };
}

/**
 * Does this command line belong to a bundle's server on `port`? The launch
 * form is `node dashclaw-server.js -p <port>`. On Linux and macOS Next
 * retitles the process to `next-server (v...)` once it listens, which
 * commandLooksLikeDashClawServer in index.js already accepts; this covers
 * Windows, where the command line stays as launched.
 */
export function commandLooksLikePrebuiltServer(command, port, entry = 'dashclaw-server.js') {
  const text = String(command || '');
  const escape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!new RegExp(`(?:^|[\\\\/\\s"'])${escape(entry)}["']?(?:\\s|$)`, 'i').test(text)) return false;
  return new RegExp(`(?:^|\\s)(?:-p|--port)(?:=|\\s+)${escape(port)}(?=$|[\\s"'])`, 'i').test(text);
}

// ── Finding and fetching ─────────────────────────────────────────────────────

function parseSha256(text) {
  const m = /^\s*([a-f0-9]{64})(?:\s|$)/i.exec(String(text ?? ''));
  return m ? m[1].toLowerCase() : null;
}

/**
 * The best existing candidate for `version` with the checksum its `.sha256`
 * file names, or null. The checksum files are what is asked for, all at once:
 * they are about 100 bytes, a bundle is never used without one, and a plain
 * GET is answered everywhere a download works. A HEAD is not: a release asset
 * is a redirect to a signed storage link, and some networks answer 401 or 403
 * to a HEAD of it while the download itself succeeds. The order of
 * prebuiltCandidates decides between the hits.
 *
 * @param {object} opts
 * @param {(why: string) => void} [opts.onUnclear]  called when nothing was
 *   found and at least one answer was not a plain "not there" (404)
 * @returns {Promise<null | { target: string, tag: string, name: string, url: string, sha256Url: string, sha256: string|null }>}
 */
export async function findPrebuilt({
  version, platform = process.platform, arch = process.arch, tags = undefined,
  fetchImpl = fetch, timeoutMs = 10_000, onUnclear = () => {},
}) {
  const candidates = prebuiltCandidates({ version, platform, arch, ...(tags ? { tags } : {}) });
  const answers = await Promise.all(candidates.map(async (candidate) => {
    try {
      const res = await fetchImpl(candidate.sha256Url, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return { found: { ...candidate, sha256: parseSha256(await res.text()) } };
      await res.body?.cancel?.().catch(() => {});
      return { unclear: res.status === 404 ? null : `GitHub answered ${res.status}` };
    } catch (e) {
      return { unclear: e?.cause?.code || e?.message || 'network error' }; // the caller builds from source
    }
  }));
  const hit = answers.find((a) => a.found);
  if (hit) return hit.found;
  const unclear = answers.find((a) => a.unclear);
  if (unclear) onUnclear(unclear.unclear);
  return null;
}

/**
 * Download and extract the prebuilt bundle for `version` into
 * `${baseDir}/app/${version}`, the same place a source install uses.
 *
 * Returns null whenever the bundle cannot be used: none is published, the
 * download or its checksum failed, it does not fit this machine, a source
 * tree for this version is already there, or the user opted out
 * (DASHCLAW_NO_PREBUILT=1, or DASHCLAW_APP_TARBALL names another source).
 * null means "carry on with downloadAndExtract as before".
 *
 * @returns {Promise<null | { appDir: string, manifest: object, reused: boolean, candidate?: object, bytes?: number }>}
 */
export async function fetchPrebuiltApp({
  version, baseDir, platform = process.platform, arch = process.arch, nodeVersion = process.version,
  tags = undefined, fetchImpl = fetch, logger = console, env = process.env,
}) {
  if (!version || version === 'source' || prebuiltDisabled(env) || env.DASHCLAW_APP_TARBALL) return null;
  const target = join(baseDir, 'app', version);
  const expect = { version, platform, arch, nodeVersion };

  const existing = detectPrebuilt(target, expect);
  if (existing?.ok) {
    logger.error(`[ok] App ${version} already present at ${target} (prebuilt)`);
    return { appDir: target, manifest: existing.manifest, reused: true };
  }
  if (existing) {
    throw new Error(
      `The app at ${target} is a prebuilt bundle that cannot run here: ${existing.reason}. `
      + 'Move that folder away (it holds .env.local with this instance\'s keys) and run `dashclaw up` again.',
    );
  }
  if (existsSync(join(target, 'package.json'))) return null; // a source tree from an earlier run
  if (existsSync(join(target, '.env.local'))) return null;   // never extract over a folder that holds keys

  const candidate = await findPrebuilt({
    version, platform, arch, tags, fetchImpl,
    // Said out loud, because the build below takes minutes instead of seconds.
    onUnclear: (why) => logger.error(`[note] Could not look for the prebuilt bundle (${why}). Building from source instead, which takes a few minutes.`),
  });
  if (!candidate) return null;

  const fallBack = (why) => {
    discard(join(target, 'package.json')); // first, because an app folder with one counts as complete
    discard(target);
    logger.error(`[note] Not using the prebuilt bundle (${why}). Building from source instead.`);
    return null;
  };

  logger.error(`-> Downloading prebuilt DashClaw ${version} (${candidate.name})`);
  let bytes = 0;
  const file = `${target}.download`;
  try {
    const expected = candidate.sha256;
    if (!expected) return fallBack('its checksum file is unreadable');
    const archive = await fetchImpl(candidate.url);
    if (!archive.ok || !archive.body) return fallBack(`download answered ${archive.status}`);
    rmSync(target, { recursive: true, force: true }); // leftovers of an interrupted extract
    mkdirSync(target, { recursive: true });
    // Nothing is unpacked before the whole download matches its checksum.
    const saved = await saveArchive(Readable.fromWeb(archive.body), file);
    if (saved.sha256 !== expected) return fallBack(`checksum mismatch: expected ${expected.slice(0, 12)}..., got ${saved.sha256.slice(0, 12)}...`);
    bytes = saved.bytes;
    await unpackArchive({ file, target });
  } catch (e) {
    return fallBack(e.message);
  } finally {
    discard(file);
  }

  const extracted = detectPrebuilt(target, expect);
  if (!extracted) return fallBack(`the archive holds no ${PREBUILT_MANIFEST}`);
  if (!extracted.ok) return fallBack(extracted.reason);
  logger.error(`[ok] Prebuilt DashClaw ${version} ready at ${target} (${(bytes / 1e6).toFixed(1)} MB, no install or build needed)`);
  return { appDir: target, manifest: extracted.manifest, reused: false, candidate, bytes };
}
