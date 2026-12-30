/**
 * The verdicts behind the public /stops pages: what the shipped guard answers
 * to every tool call in the catalog, under every shipped pack and mode.
 *
 * The guard contexts it starts from are captured from the Python hook and stay
 * committed (app/lib/stops/hook-contexts.generated.json), because a build host
 * may have no Python. hooks/tests/test_stops_hook_contexts.py keeps them true.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const OUT = 'app/lib/stops/verdicts.generated.json';

/** The loader for the guard's TypeScript, or null in an install without dev dependencies. */
function findTsx(root) {
  try {
    return createRequire(join(root, 'package.json')).resolve('tsx');
  } catch {
    return null;
  }
}

/** The day the answers can last have changed: the newest commit on what produces them. */
function contentDate(ctx) {
  const inputs = ['app/lib/stops', 'app/lib/guard', 'app/lib/guardrails', 'app/lib/policy-modes', 'scripts/stops'];
  const log = ctx.hasGit
    ? spawnSync('git', ['log', '-1', '--format=%cs', '--', ...inputs], { cwd: ctx.root, encoding: 'utf8' }).stdout?.trim()
    : null;
  if (log) return log;
  const kept = existsSync(join(ctx.root, OUT)) ? JSON.parse(readFileSync(join(ctx.root, OUT), 'utf8')).generatedAt : null;
  return kept || ctx.commitDate || new Date().toISOString().slice(0, 10);
}

export default {
  name: 'stops',
  run(ctx) {
    const tsx = findTsx(ctx.root);
    if (!tsx) {
      // A production-only install of a release tarball: the output came with it.
      if (!existsSync(join(ctx.root, OUT))) throw new Error(`stops: tsx is not installed and ${OUT} is missing. Run npm ci with dev dependencies.`);
      ctx.log(`tsx is not installed, keeping the ${OUT} that is here`);
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'dashclaw-stops-'));
    try {
      const run = spawnSync(process.execPath, [
        '--import', pathToFileURL(tsx).href, join(ctx.root, 'scripts/stops/generate.mjs'),
        '--stored-contexts', '--out-dir', dir, '--platform-version', ctx.versions.platform, '--date', contentDate(ctx),
      ], { cwd: ctx.root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (run.status !== 0) throw new Error(`stops: ${run.error?.message || run.stderr}`);
      ctx.write(OUT, readFileSync(join(dir, 'verdicts.generated.json')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
};
