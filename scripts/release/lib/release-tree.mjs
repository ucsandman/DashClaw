/**
 * The release tree: the source commit's tree plus every derived file and the
 * stamped manifests. Built in a throwaway index so the caller's index and
 * branch are never touched. cut.mjs commits it; verify.mjs rebuilds it from the
 * parent commit and requires the two tree hashes to be equal.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchesPattern } from './context.mjs';

/** How cut.mjs hands a release commit to push.mjs: a git bundle with one ref. */
export const BUNDLE_FILE = 'release.bundle';
export const CANDIDATE_REF = 'refs/release/candidate';

export function git(root, args, extra = {}) {
  const out = execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...extra });
  // With stdio inherited or ignored there is no captured output.
  return typeof out === 'string' ? out.trim() : '';
}

function walk(root, rel, out) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return out;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(root, child, out);
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

/** Every derived file that exists on disk, plus every stamped manifest. */
export function releaseFiles(root, manifest) {
  const files = new Set();
  for (const d of manifest.derived) {
    if (d.path.endsWith('/**')) {
      for (const f of walk(root, d.path.slice(0, -3), [])) if (matchesPattern(d.path, f)) files.add(f);
    } else if (existsSync(join(root, d.path))) {
      files.add(d.path);
    }
  }
  for (const unit of Object.values(manifest.units)) for (const rule of unit.stamp || []) files.add(rule.file);
  return [...files].sort();
}

/** Write the release tree for the working directory at `root`; returns the tree hash. */
export function writeReleaseTree(root, manifest) {
  const dir = mkdtempSync(join(tmpdir(), 'dashclaw-release-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
  try {
    git(root, ['read-tree', 'HEAD'], { env });
    const files = releaseFiles(root, manifest);
    // Chunked so a long file list never exceeds the OS argument limit.
    for (let i = 0; i < files.length; i += 200) {
      git(root, ['add', '-f', '--', ...files.slice(i, i + 200)], { env });
    }
    return git(root, ['write-tree'], { env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
