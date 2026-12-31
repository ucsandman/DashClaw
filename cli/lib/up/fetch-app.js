// cli/lib/up/fetch-app.js
//
// Version resolve + tarball fetch/extract for `dashclaw up`.
// Finds the latest platform release on GitHub and downloads that tag's
// tarball, extracting it into ${baseDir}/app/${version}/.

import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { proxyHint } from '../env-proxy.js';
import { discard, saveArchive, unpackArchive } from './unpack.js';

const REPO = 'ucsandman/DashClaw';
// `stableBranch` in release.json: always at the newest release commit.
const STABLE_BRANCH = 'stable';

// A release is tagged `v<version>`. Some older ones, which changed only the
// platform, are tagged `platform-v<version>`. Both name the app version.
const RELEASE_TAG = /^(?:platform-)?v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/;

/**
 * The app version a release tag names, or null when it is not a release tag.
 *
 * @param {unknown} tag
 * @returns {string | null}
 */
export function versionFromTag(tag) {
  const match = typeof tag === 'string' ? RELEASE_TAG.exec(tag) : null;
  return match ? match[1] : null;
}

/**
 * The tags a version can be published under, most likely first.
 *
 * @param {string} version
 * @returns {string[]}
 */
export function releaseTagCandidates(version) {
  return [`v${version}`, `platform-v${version}`];
}

/** The tag whose tarball exists for `version`, or null. */
async function findTarballTag(version, fetchImpl) {
  for (const tag of releaseTagCandidates(version)) {
    const head = await fetchImpl(tarballUrl(version, tag), { method: 'HEAD' });
    if (head.ok) return tag;
  }
  return null;
}

/**
 * The tag of the latest GitHub release, or null when GitHub cannot be asked.
 *
 * The `releases/latest` page redirect comes first: it is one small request and
 * is not counted against the API's limit of 60 calls an hour per address,
 * which a shared address (an office, a cloud machine, CI) has usually spent.
 * The API is the second source.
 */
async function latestReleaseTag(fetchImpl) {
  try {
    const page = await fetchImpl(`https://github.com/${REPO}/releases/latest`, { redirect: 'manual' });
    const location = page.headers?.get?.('location') ?? '';
    const match = /\/releases\/tag\/([^/?#]+)$/.exec(location);
    if (match) return decodeURIComponent(match[1]);
  } catch {
    // Fall through to the API.
  }
  try {
    const rel = await fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json' },
    });
    if (rel.ok) {
      const tag = (await rel.json()).tag_name;
      if (typeof tag === 'string') return tag;
    }
  } catch {
    // Network or API failure: the caller falls back to npm.
  }
  return null;
}

/**
 * An app source that replaces the GitHub release download.
 *
 * DASHCLAW_APP_TARBALL names a .tar.gz, as a file path or an http(s) URL, laid
 * out like a GitHub tag tarball (one top-level folder holding the app).
 * DASHCLAW_APP_VERSION is the version inside it, which the health check
 * compares against what the server reports.
 *
 * Two uses: installing on a machine that cannot reach GitHub, and the install
 * farm (scripts/farm), which has to walk the real `up` path against a tree
 * that is not released yet.
 *
 * @returns {{ source: string, version: string } | null}
 */
export function appTarballOverride(env = process.env) {
  const source = env.DASHCLAW_APP_TARBALL;
  if (!source) return null;
  const version = env.DASHCLAW_APP_VERSION;
  if (!version) {
    throw new Error(
      'DASHCLAW_APP_TARBALL is set but DASHCLAW_APP_VERSION is not. Set it to the version inside that tarball (the "version" in its package.json).',
    );
  }
  return { source, version };
}

/** A tarball override as a file path, or as a Node readable stream when it is a URL. */
async function openTarballOverride(source, fetchImpl) {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetchImpl(source);
    if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}) for ${source} (DASHCLAW_APP_TARBALL).`);
    return Readable.fromWeb(res.body);
  }
  if (!existsSync(source)) throw new Error(`DASHCLAW_APP_TARBALL points at ${source}, which does not exist.`);
  return source;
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
export async function resolveAppVersion(fetchImpl = fetch, logger = console, env = process.env) {
  const override = appTarballOverride(env);
  if (override) {
    logger.error(`[note] Using the app tarball from DASHCLAW_APP_TARBALL (version ${override.version}); skipping the release lookup.`);
    return override.version;
  }
  try {
    const tag = await latestReleaseTag(fetchImpl);
    const version = versionFromTag(tag);
    if (version) {
      const head = await fetchImpl(tarballUrl(version, tag), { method: 'HEAD' });
      if (head.ok) return version;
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
        if (await findTarballTag(version, fetchImpl)) return version;
      }
    }
  } catch {
    // Fall through to the npm path below.
  }

  let res;
  try {
    res = await fetchImpl('https://registry.npmjs.org/dashclaw/latest');
  } catch (err) {
    // Neither GitHub nor npm answered: this machine cannot reach the internet
    // the way Node tries to. "fetch failed" alone tells the user nothing.
    const cause = err?.cause?.code || err?.cause?.message || err?.message || 'network error';
    const hint = proxyHint({ env });
    throw new Error(
      `Version lookup failed: could not reach GitHub or the npm registry (${cause}).${hint ? ` ${hint}` : ' Check your network and retry.'}`,
    );
  }
  if (!res.ok) {
    throw new Error(
      `Version lookup failed: GitHub releases unavailable and npm registry answered ${res.status} — check your network and retry.`,
    );
  }
  const { version } = await res.json();
  if (!version) throw new Error('npm registry returned no version for dashclaw.');
  // The version becomes part of a URL and a folder name, so it must be plain.
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('npm registry returned a version for dashclaw that is not x.y.z.');

  if (!(await findTarballTag(version, fetchImpl))) {
    throw new Error(
      `No installable version found: GitHub releases lookup failed and neither tag v${version} nor platform-v${version} (npm latest) is on GitHub — report this at https://github.com/${REPO}/issues.`,
    );
  }
  logger.error(`[warn] GitHub releases lookup failed; using npm latest ${version} (may lag behind the newest platform release).`);
  return version;
}

/**
 * Build the GitHub codeload tarball URL for a release tag.
 *
 * @param {string} version - semver string e.g. '4.21.0'
 * @param {string} [tag] - the release tag; `v<version>` when not given
 * @returns {string}
 */
export function tarballUrl(version, tag = `v${version}`) {
  return `https://codeload.github.com/${REPO}/tar.gz/refs/tags/${tag}`;
}

/** Clears what an interrupted unpack left. `.env.local` stays, because it holds the instance's keys. */
function clearLeftovers(target) {
  for (const name of readdirSync(target)) {
    if (name !== '.env.local') rmSync(join(target, name), { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Leaves no partial app behind, and so no folder either unless it holds keys. */
function removeApp(target) {
  try {
    clearLeftovers(target);
    rmdirSync(target);
  } catch { /* it holds .env.local, or a file that is still open; the next run clears the rest */ }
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
export async function downloadAndExtract({ version, baseDir, fetchImpl = fetch, logger = console, env = process.env }) {
  const target = join(baseDir, 'app', version);
  if (existsSync(join(target, 'package.json'))) {
    // Resume-skip: a pre-existing package.json means a prior successful extract.
    logger.error(`[ok] App ${version} already present at ${target}`);
    return target;
  }
  mkdirSync(target, { recursive: true });
  const archive = `${target}.download`;
  const override = appTarballOverride(env);
  let source;
  try {
    if (override) {
      source = await openTarballOverride(override.source, fetchImpl);
    } else {
      // The version alone is what a resumed run remembers, so try each tag
      // form it can be published under.
      const tried = [];
      for (const tag of releaseTagCandidates(version)) {
        const res = await fetchImpl(tarballUrl(version, tag));
        if (res.ok && res.body) {
          source = Readable.fromWeb(res.body);
          break;
        }
        tried.push(`${tag} (${res.status})`);
        await res.body?.cancel?.().catch(() => {});
      }
      if (!source) {
        throw new Error(
          `Download failed for version ${version}: no tarball on GitHub under ${tried.join(' or ')}. Does that release exist?`,
        );
      }
    }
  } catch (e) {
    removeApp(target);
    throw e;
  }
  try {
    if (typeof source !== 'string') await saveArchive(source, archive);
    clearLeftovers(target);
    await unpackArchive({ file: typeof source === 'string' ? source : archive, target }).catch((e) => {
      throw new Error(`Could not unpack the download: ${e.message}`);
    });
    if (!existsSync(join(target, 'package.json'))) {
      throw new Error('Extracted tarball did not contain package.json — aborting.');
    }
  } catch (e) {
    removeApp(target);
    throw e;
  } finally {
    discard(archive);
  }
  logger.error(`[ok] App ${version} unpacked to ${target}`);
  // Invariant: a target dir with package.json present can only result from a
  // successful prior extract: package.json is written last, and every failure
  // path above clears the dir.
  return target;
}
