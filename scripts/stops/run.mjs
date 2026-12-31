/**
 * Runs scripts/stops/generate.mjs together with the app's own source.
 *
 *   npm run stops:generate -- [options of generate.mjs]
 *
 * The app is written for Next.js, which bundles it. So this bundles it too, with
 * esbuild, and runs the result. A loader such as tsx is no replacement: package.json
 * names no module type, so on Node 20 it takes the app's files for CommonJS, and
 * then most policy packs fail to load.
 */
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
// Below node_modules, so that the bundle finds the packages it still imports.
const folder = join(here, '..', '..', 'node_modules', '.cache', 'dashclaw');
const bundle = join(folder, `stops-${process.pid}.cjs`);

/** Each file keeps its own address: the generator finds the repository through it. */
const keepUrls = {
  name: 'keep-urls',
  setup({ onLoad }) {
    onLoad({ filter: /\.mjs$/ }, ({ path }) => ({
      contents: readFileSync(path, 'utf8').replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path).href)),
      loader: 'js',
    }));
  },
};

mkdirSync(folder, { recursive: true });
try {
  await build({
    entryPoints: [join(here, 'generate.mjs')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    packages: 'external',
    plugins: [keepUrls],
    logLevel: 'error',
  });
  createRequire(import.meta.url)(bundle);
} finally {
  rmSync(bundle, { force: true });
}
