// cli/lib/version.js
//
// Version lookup for trees that may hold the placeholder version. Manifests on
// main carry 0.0.0-dev. The published CLI and release tarballs are stamped with
// real numbers, so only a source checkout needs the release resolver.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const CLI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The release resolver's answer for one unit of the tree at root, or null. */
function resolveUnit(root, unit, opts) {
  const resolver = join(root, 'scripts', 'release', 'lib', 'versions.cjs');
  if (!existsSync(resolver) || !existsSync(join(root, 'release.json'))) return null;
  try {
    return require(resolver).resolveVersions(root, opts).versions[unit] || null;
  } catch {
    return null;
  }
}

function manifestVersion(dir) {
  try {
    const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return typeof version === 'string' && version ? version : null;
  } catch {
    return null;
  }
}

/** This CLI's own version. */
export function cliVersion(cliDir = CLI_DIR) {
  const own = manifestVersion(cliDir);
  if (own && !own.endsWith('-dev')) return own;
  // deepen: false, because printing a version must never fetch from the network.
  return resolveUnit(resolve(cliDir, '..'), 'cli', { deepen: false }) || own || 'unknown';
}

/**
 * The platform version a server built from appDir reports at /api/health.
 * next.config.js asks the same resolver, so the two agree.
 */
export function appPlatformVersion(appDir) {
  return resolveUnit(appDir, 'platform') || manifestVersion(appDir);
}
