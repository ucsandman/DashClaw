/**
 * living-merge: which repo paths are GENERATED, so the overlap signal can leave
 * them out and report only true collisions on hand-written files.
 *
 * The list is the `derived` array of release.json, the one place that names
 * every derived file. Git ignores those files, so a current worktree never
 * reports them. The filter still matters for a worktree on an older branch
 * where they were tracked.
 */
import { derived } from '../../release.json';

/** `dir/**` matches the whole subtree; a bare path matches that exact file. */
export const GENERATED_PATTERNS: readonly string[] = derived.map((d) => d.path);

/** Normalize to forward slashes, repo-root-relative, no leading `./` or `/`. */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/** True if `relPath` (repo-root-relative) is a generated projection. */
export function isGenerated(relPath: string): boolean {
  const path = normalizePath(relPath);
  for (const pattern of GENERATED_PATTERNS) {
    if (pattern.endsWith('/**')) {
      const prefix = pattern.slice(0, -3); // drop "/**"
      if (path === prefix || path.startsWith(prefix + '/')) return true;
    } else if (path === pattern) {
      return true;
    }
  }
  return false;
}

/** Inverse of {@link isGenerated} — convenience for overlap filtering. */
export function isAuthored(relPath: string): boolean {
  return !isGenerated(relPath);
}
