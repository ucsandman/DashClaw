#!/usr/bin/env node
/**
 * Build every derived file from its one source.
 *
 *   npm run derive            build the files listed under `derived` in release.json
 *   npm run derive -- --stamp also write real versions into the manifests and
 *                             release/stamp.json (the release workflow does this on
 *                             the release commit; do not commit the result on main)
 *   npm run derive -- --list  print what is derived and from what
 *   node scripts/release/derive.mjs --versions-only
 *                             write only release/stamp.json. Needs no installed
 *                             packages; used before a Docker build, whose context
 *                             has no .git to compute versions from.
 *
 * Pure Node: no zip CLI, no shell, the same bytes on Linux, macOS and Windows.
 * Safe to run any number of times; files are rewritten only when they change.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, stampText } from './lib/context.mjs';
import tsLib from './steps/ts-lib.mjs';
import mirrors from './steps/mirrors.mjs';
import apiDocs from './steps/api-docs.mjs';
import bundles from './steps/bundles.mjs';
import counts from './steps/counts.mjs';
import guide from './steps/guide.mjs';
import stops from './steps/stops.mjs';

const require = createRequire(import.meta.url);
const { STAMP_PATH, toPep440 } = require('./lib/versions.cjs');

// Order matters: bundles zip what mirrors produced. Mirrors come first because
// they need no installed packages: a checkout before `npm install` still gets
// the hook scripts that a running agent session depends on.
export const STEPS = [mirrors, tsLib, apiDocs, counts, guide, stops, bundles];

function stampManifests(ctx) {
  for (const [name, unit] of Object.entries(ctx.manifest.units)) {
    const version = ctx.versions[name];
    for (const rule of unit.stamp || []) {
      const text = readFileSync(join(ctx.root, rule.file), 'utf8');
      ctx.write(rule.file, stampText(text, rule, version, toPep440(version)));
    }
  }
}

export async function derive(root, { stamp = false, quiet = false, versionsOnly = false } = {}) {
  const ctx = createContext(root, { stamp, quiet });
  // Stamp first: the bundles ship the manifests, and every later step reads them.
  if (stamp) stampManifests(ctx);
  if (!versionsOnly) {
    for (const step of STEPS) {
      await step.run(ctx);
    }
  }
  // The stamp file is written whenever versions came from git, not only on a
  // release: it is ignored by git, and it lets a copy of this tree without
  // .git (a Docker build context, a tarball) still know its versions. In a git
  // checkout the resolver ignores an untracked stamp, so it can never go stale.
  if (stamp || ctx.versionSource === 'git') {
    const stampDoc = {
      schema: 1,
      commit: ctx.commit,
      versions: ctx.versions,
      bundles: ctx.bundleHashes || {},
    };
    ctx.write(STAMP_PATH, `${JSON.stringify(stampDoc, null, 2)}\n`);
  }
  return ctx;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  if (args.has('--list')) {
    const manifest = JSON.parse(readFileSync(join(root, 'release.json'), 'utf8'));
    for (const d of manifest.derived) process.stdout.write(`${d.path}\n    from ${d.from}  (step: ${d.step})\n`);
    return;
  }
  const quiet = args.has('--quiet');
  const ctx = await derive(root, { stamp: args.has('--stamp'), quiet, versionsOnly: args.has('--versions-only') });
  if (!quiet) {
    const v = Object.entries(ctx.versions).map(([k, val]) => `${k} ${val}`).join(', ');
    ctx.log(`versions (${ctx.versionSource}): ${v}`);
    ctx.log(ctx.written.length ? `updated ${ctx.written.length} file(s)` : 'everything already up to date');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--quiet')) require('../review-only.cjs');
  main().catch((err) => {
    process.stderr.write(`[derive] failed: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
