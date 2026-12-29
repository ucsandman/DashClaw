# living-merge

Run multiple Claude Code sessions in parallel worktrees without tripping over
each other. Derived files are not committed (`release.json` lists them under
`derived`), so they cannot conflict: git ignores them and `npm run derive`
rebuilds them from their sources. What is left for living-merge is your
hand-written files: if two sessions edit the same authored file, you get a
factual heads-up.

## One-time setup (per clone or worktree)

`npm install` runs this automatically via the `prepare` script. To run it
explicitly:

```bash
npm run living-merge:install     # node --import tsx scripts/living-merge/install.ts
```

Idempotent (a second run reports `0 changed`). It configures the things git and
Claude can't carry in committed files:

1. **`core.hooksPath` → `.husky`** — normalizes the repo's hooks path to a
   *relative* value so **each worktree runs its own committed hooks** (the repo
   otherwise pins an absolute path to the main checkout).
2. **SessionStart hook** — in the gitignored `.claude/settings.json`, runs the
   cross-worktree overlap signal.

It also removes what earlier versions installed (a custom merge driver and its
`.gitattributes` block). `npm run living-merge:check` reports drift without
writing (exit 1 if anything would change).

## Daily flow

```bash
# start of work: get onto the latest main, rebuild derived files
node --import tsx scripts/living-merge/rebase-onto-main.ts

# ... do your work in this worktree ...

# right before landing: rebase onto main again, then commit and push
node --import tsx scripts/living-merge/rebase-onto-main.ts
git commit -am "..."
git push
```

## The pieces

| File | Role |
| --- | --- |
| `scripts/living-merge/manifest.ts` | `isGenerated()`, built from the `derived` list in `release.json`. |
| `.husky/post-merge`, `.husky/post-rewrite` | Rebuild derived files after a merge or pull, and after a rebase or amend. A failure prints a note and never fails the git operation. |
| `scripts/living-merge/rebase-onto-main.ts` | Rebase the current branch onto main and rebuild derived files (start of work and before landing). |
| `scripts/living-merge/overlap-signal.ts` | SessionStart hook: surfaces authored-file overlap with other active worktrees as factual context (generated files filtered out). |
| `scripts/living-merge/install.ts` | Idempotent setup (above); `scripts/release/prepare.mjs` runs it on `npm install`. |
| `scripts/living-merge/selftest-overlap.ts` | Automated proof: the overlap signal fires for an authored co-edit and stays silent for a generated one. |

## Limitations (known, by design)

- **`git cherry-pick`** doesn't fire `post-merge` or `post-rewrite`. Run
  `npm run derive` if the cherry-pick touched a source (dev start, build and
  tests also rebuild).
- A branch from before derived files left git may still track them. Expect to
  resolve those paths by deleting them from the index when you merge or rebase it.

## Reverting

```bash
# restore the previous hooks path if you want the pre-living-merge behavior:
git config core.hooksPath <previous-value>   # e.g. an absolute path, or --unset
```

Then remove the SessionStart hook from `.claude/settings.json`. The
`.husky/post-*` hooks are committed; remove them with a normal commit if you
want to fully back the feature out.
