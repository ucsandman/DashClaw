// cli/lib/up/fetch-app.js
//
// Version resolve + tarball fetch/extract for `dashclaw up`.
// Fetches the latest platform version from npm and downloads the corresponding
// GitHub release tarball, extracting it into ${baseDir}/app/${version}/.

import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const REPO = 'ucsandman/DashClaw';
// `stableBranch` in release.json: always at the newest release commit.
const STABLE_BRANCH = 'stable';

// A release that also publishes the SDKs is tagged v<version>. A platform-only
// release is tagged platform-v<version>. Either one can be the newest release.
const TAG_PREFIXES = ['v', 'platform-v'];
const RELEASE_TAG = /^(?:platform-)?v(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)$/;

/** True when GitHub has a tarball for `version` under either tag. */
async function hasTarball(version, fetchImpl) {
  for (const prefix of TAG_PREFIXES) {
    const head = await fetchImpl(tarballUrl(version, prefix), { method: 'HEAD' });
    if (head.ok) return true;
  }
  return false;
}

/**
 * Resolve the latest installable platform version.
 *
 * GitHub releases are the platform-version pointer: a GitHub Release rides
 * every ship, while npm's `dashclaw` version lags behind on platform-only
 * releases — the SDK packages republish only when SDK source changes, which
 * once froze fresh installs at platform 4.63.2 while main was at 4.66.0
 * (dropping, among others, the workspace-import route that trial graduation
 * depends on). When the GitHub API fails or is rate limited, the stamp file on
 * the `stable` branch is read next (it names the platform version of the
 * newest release), and npm latest stays as the last resort. The SDK on npm is
 * numbered separately from the platform, so that last path can name an older
 * platform. Every path is only trusted after a HEAD check confirms the tag's
 * tarball actually exists.
 *
 * @param {typeof fetch} fetchImpl - injectable for tests
 * @param {{ error: (...args: any[]) => void }} logger
 * @returns {Promise<string>} semver string e.g. '4.66.0'
 */
export async function resolveAppVersion(fetchImpl = fetch, logger = console) {
  try {
    const rel = await fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json' },
    });
    if (rel.ok) {
      const version = RELEASE_TAG.exec((await rel.json()).tag_name)?.[1];
      if (version && await hasTarball(version, fetchImpl)) return version;
    }
  } catch {
    // Network/API failure — fall through to the next lookup.
  }

  // Second lookup, with no API rate limit: the `stable` branch always holds the
  // newest release, and its stamp file names the platform version.
  try {
    const stamp = await fetchImpl(`https://raw.githubusercontent.com/${REPO}/${STABLE_BRANCH}/release/stamp.json`);
    if (stamp.ok) {
      const version = (await stamp.json())?.versions?.platform;
      if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version)) {
        if (await hasTarball(version, fetchImpl)) return version;
      }
    }
  } catch {
    // Fall through to the npm path below.
  }

  const res = await fetchImpl('https://registry.npmjs.org/dashclaw/latest');
  if (!res.ok) {
    throw new Error(
      `Version lookup failed: GitHub releases unavailable and npm registry answered ${res.status} — check your network and retry.`,
    );
  }
  const { version } = await res.json();
  if (!version) throw new Error('npm registry returned no version for dashclaw.');
  // The version becomes part of a URL and a folder name, so it must be plain.
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('npm registry returned a version for dashclaw that is not x.y.z.');

  if (!await hasTarball(version, fetchImpl)) {
    throw new Error(
      `No installable version found: GitHub releases lookup failed and neither tag v${version} nor platform-v${version} (npm latest) is on GitHub — report this at https://github.com/${REPO}/issues.`,
    );
  }
  logger.error(`[warn] GitHub releases lookup failed; using npm latest ${version} (may lag behind the newest platform release).`);
  return version;
}

/**
 * Build the GitHub codeload tarball URL for a given version tag.
 *
 * @param {string} version - semver string e.g. '4.21.0'
 * @param {string} prefix - 'v' or 'platform-v'
 * @returns {string}
 */
export function tarballUrl(version, prefix = 'v') {
  return `https://codeload.github.com/${REPO}/tar.gz/refs/tags/${prefix}${version}`;
}

// What writing to tar's stdin reports when tar stopped reading. Its exit code
// says whether that was an error.
const TAR_STOPPED_READING = new Set(['EPIPE', 'EOF', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED']);

/** Unpack a .tar.gz stream into `cwd` with the system tar, without its wrapper folder. */
async function extract(body, cwd) {
  // Set cwd and not -C: GNU tar reads the backslashes in a Windows -C path as escapes.
  const child = spawn('tar', ['-xzf', '-', '--strip-components=1'], {
    cwd, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-500); });
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  const [sent, exit] = await Promise.allSettled([pipeline(body, child.stdin), exited]);

  if (exit.reason?.code === 'ENOENT') {
    throw new Error(
      '`dashclaw up` needs the `tar` program to unpack the app, and it is not on your PATH. ' +
      'Windows 10 and later and macOS include it. On Linux, install `tar` and `gzip` with your package manager, then retry.',
    );
  }
  if (exit.reason) throw exit.reason;
  if (sent.reason && !TAR_STOPPED_READING.has(sent.reason.code)) throw sent.reason;
  if (exit.value !== 0) {
    throw new Error(`Could not unpack the download (tar exit code ${exit.value}): ${stderr.trim() || 'no details'}`);
  }
}

/**
 * Download and extract the app tarball for `version` into `${baseDir}/app/${version}`.
 * The GitHub tarball wraps everything in a `DashClaw-<version>/` folder —
 * strip 1 level so the app root lands directly in the target dir.
 * Skips cleanly if the target already exists (resume case).
 *
 * @param {object} opts
 * @param {string} opts.version
 * @param {string} opts.baseDir
 * @param {typeof fetch} opts.fetchImpl
 * @param {{ error: (...args: any[]) => void }} opts.logger
 * @returns {Promise<string>} absolute path to the extracted app dir
 */
export async function downloadAndExtract({ version, baseDir, fetchImpl = fetch, logger = console }) {
  const target = join(baseDir, 'app', version);
  if (existsSync(join(target, 'package.json'))) {
    // Resume-skip: a pre-existing package.json means a prior successful extract.
    logger.error(`[ok] App ${version} already present at ${target}`);
    return target;
  }
  mkdirSync(target, { recursive: true });
  let res;
  for (const prefix of TAG_PREFIXES) {
    res = await fetchImpl(tarballUrl(version, prefix));
    if (res.status !== 404) break;
  }
  if (!res.ok || !res.body) {
    rmSync(target, { recursive: true, force: true });
    throw new Error(
      `Download failed (${res.status}) for ${tarballUrl(version)} — does tag v${version} or platform-v${version} exist?`,
    );
  }
  try {
    await extract(Readable.fromWeb(res.body), target);
    if (!existsSync(join(target, 'package.json'))) {
      throw new Error('Extracted tarball did not contain package.json — aborting.');
    }
  } catch (e) {
    rmSync(target, { recursive: true, force: true });
    throw e;
  }
  // Invariant: a target dir with package.json present can only result from a
  // successful prior extract because every failure path above removes the dir.
  return target;
}
