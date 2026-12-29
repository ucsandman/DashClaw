#!/usr/bin/env node
/**
 * Bundles the effect engine for the browser test bench in docs/guard-engine/try/.
 *
 *   node scripts/build-engine-page.mjs
 *
 * Output: docs/guard-engine/try/engine.js, one plain script that defines the global
 * `DashClawEngine` (with `analyze`). The knowledge file is inlined, so the page needs
 * no network to give a verdict. The output is a build product and is not committed.
 */
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { statSync } from 'node:fs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = join(root, 'docs', 'guard-engine', 'try', 'engine.js');

await build({
  entryPoints: [join(root, 'app', 'lib', 'engine', 'index.ts')],
  outfile,
  bundle: true,
  format: 'iife',
  globalName: 'DashClawEngine',
  platform: 'browser',
  target: 'es2019',
  minify: false,
  legalComments: 'none',
  loader: { '.json': 'json' },
  logLevel: 'warning',
});

const kb = Math.round(statSync(outfile).size / 1024);
console.log(`engine page bundle: wrote ${outfile} (${kb} KB)`);
