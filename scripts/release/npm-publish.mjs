#!/usr/bin/env node
/**
 * Publish one npm package from a release commit, unless that exact version is
 * already on the registry.
 *
 *   node scripts/release/npm-publish.mjs <dir>            publish (CI, trusted publishing)
 *   node scripts/release/npm-publish.mjs --tag sdk-v1.2.3 the package that this release tag is for
 *   node scripts/release/npm-publish.mjs <dir> --dry-run  say what would happen
 *
 * It refuses to run anywhere but a release commit: the manifest must carry the
 * version that release/stamp.json records for that package, never the
 * placeholder that main holds. It packs the files of the release commit as they
 * are and runs no package script, so what was verified is what ships.
 * Authentication is npm trusted publishing (OIDC from the workflow), so no
 * token exists for anyone to hold.
 *
 * Both modes write `due=true|false` as a step output: is there anything to publish?
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { STAMP_PATH, loadManifest, readStamp } = require('./lib/versions.cjs');

function due(value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `due=${value}\n`);
}

/** The npm package that a release tag is for: `cli-v1.2.3` is the unit with the prefix `cli-v`. */
export function dirForTag(manifest, tag) {
  const unit = Object.values(manifest.units).find((u) => tag.startsWith(u.tagPrefix) && /^\d+\.\d+\.\d+$/.test(tag.slice(u.tagPrefix.length)));
  const target = (unit?.publish || []).find((t) => t.to === 'npm');
  if (!target) throw new Error(`release.json has no npm package for the tag "${tag}"`);
  return target.dir;
}

async function main() {
  const argv = process.argv.slice(2);
  const dry = argv.includes('--dry-run');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const manifest = loadManifest(root);
  const dir = argv.includes('--tag') ? dirForTag(manifest, String(argv[argv.indexOf('--tag') + 1])) : argv.find((a) => !a.startsWith('--'));
  if (!dir) throw new Error('usage: npm-publish.mjs <package dir> | --tag <release tag> [--dry-run]');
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
    due(false);
    process.stdout.write(`${pkg.name}@${pkg.version} is already on npm. Nothing to do.\n`);
    return;
  }
  if (res.status !== 404) {
    throw new Error(`npm answered HTTP ${res.status} for ${pkg.name}@${pkg.version}, so it is unknown whether that version exists. Nothing was published.`);
  }
  due(true);
  if (dry) {
    process.stdout.write(`${pkg.name}@${pkg.version} is not on npm yet. A real run would publish it from ${dir}/.\n`);
    return;
  }
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const run = spawnSync(npm, ['publish', '--provenance', '--access', 'public', '--ignore-scripts'], { cwd: join(root, dir), stdio: 'inherit', shell: process.platform === 'win32' });
  if (run.status !== 0) throw new Error(`npm publish failed for ${pkg.name}@${pkg.version}`);
  process.stdout.write(`Published ${pkg.name}@${pkg.version}.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`npm publish step failed: ${err.message}\n`);
    process.exit(1);
  });
}
