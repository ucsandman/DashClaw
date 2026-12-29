#!/usr/bin/env node
/**
 * Publish one npm package from a release commit, unless that exact version is
 * already on the registry.
 *
 *   node scripts/release/npm-publish.mjs <dir>           publish (CI, trusted publishing)
 *   node scripts/release/npm-publish.mjs <dir> --dry-run say what would happen
 *
 * It refuses to run anywhere but a release commit: the manifest must carry the
 * version that release/stamp.json records for that package, never the
 * placeholder that main holds. Authentication is npm trusted publishing (OIDC
 * from the workflow), so no token exists for anyone to hold.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { STAMP_PATH, loadManifest, readStamp } = require('./lib/versions.cjs');

async function main() {
  const argv = process.argv.slice(2);
  const dry = argv.includes('--dry-run');
  const dir = argv.find((a) => !a.startsWith('--'));
  if (!dir) throw new Error('usage: npm-publish.mjs <package dir> [--dry-run]');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const manifest = loadManifest(root);
  const entry = Object.entries(manifest.units).find(([, u]) => (u.publish || []).some((t) => t.to === 'npm' && t.dir === dir));
  if (!entry) throw new Error(`release.json has no npm package in "${dir}"`);
  const [unit] = entry;
  const stamp = readStamp(root);
  if (!stamp) throw new Error(`no committed ${STAMP_PATH}: this is not a release commit. Check out a release tag.`);
  const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
  const expected = stamp.versions[unit];
  if (pkg.version !== expected || pkg.version === manifest.placeholder) {
    throw new Error(`${dir}/package.json says ${pkg.version} but this release is ${unit} ${expected}. Nothing was published.`);
  }
  const res = await fetch(`https://registry.npmjs.org/${pkg.name.replace('/', '%2F')}/${pkg.version}`, { signal: AbortSignal.timeout(20_000) });
  if (res.status === 200) {
    process.stdout.write(`${pkg.name}@${pkg.version} is already on npm. Nothing to do.\n`);
    return;
  }
  if (res.status !== 404) {
    throw new Error(`npm answered HTTP ${res.status} for ${pkg.name}@${pkg.version}, so it is unknown whether that version exists. Nothing was published.`);
  }
  if (dry) {
    process.stdout.write(`${pkg.name}@${pkg.version} is not on npm yet. A real run would publish it from ${dir}/.\n`);
    return;
  }
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const run = spawnSync(npm, ['publish', '--provenance', '--access', 'public'], { cwd: join(root, dir), stdio: 'inherit', shell: process.platform === 'win32' });
  if (run.status !== 0) throw new Error(`npm publish failed for ${pkg.name}@${pkg.version}`);
  process.stdout.write(`Published ${pkg.name}@${pkg.version}.\n`);
}

main().catch((err) => {
  process.stderr.write(`npm publish step failed: ${err.message}\n`);
  process.exit(1);
});
