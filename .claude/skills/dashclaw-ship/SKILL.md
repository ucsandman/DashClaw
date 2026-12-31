---
name: dashclaw-ship
description: >-
  Lands a finished DashClaw change on main through a pull request with every
  gate green, after making the prose that describes the system true: README,
  PROJECT_DETAILS, SDK READMEs, /docs, the marketing pages, the governance skill.
  Enforces the UI discoverability gate and the entry path drills for CLI changes.
  Versions, counts, API docs, bundles and release notes are derived, so it never
  bumps, regenerates or commits them, and it never publishes: the release
  workflow does that, by itself or on the owner's one click. Use whenever the
  user wants to ship, land or finish a change, get it on main, make it live, cut
  a release, or refresh the docs for a feature. Not for building or debugging
  the feature itself.
---

# dashclaw-ship

The job is to get the change onto main, with its descriptions true and its gates green, and then to report where the release stands. A committed branch is not done. An open pull request with a failing check is not done. If something blocks the merge, fix it. If the user has said to hold a branch or leave the merge to them, honor that and say so.

## What you do not do

- **No version bump.** Versions are computed from `release.json` and commit subjects. The one exception is a major: edit the unit's `start` in the same pull request as the breaking change. See `docs/releases/how-releases-work.md`.
- **No regenerated artifacts.** Derived files are built by `npm run derive` and ignored by git. Never `git add -f` one.
- **No count sweep.** Pages read `app/lib/derived/counts.json`, and prose states no count.
- **No release notes.** They are generated from commit subjects. `CHANGELOG.md` is history.
- **No publish.** Do not publish to npm, PyPI or the MCP Registry, push a release tag, start `release-on-merge`, `release` or `release-mcp-server`, or change `RELEASE_ON_MERGE`. Those belong to the owner (MAINTAINER.md, section 4).

## Phase 1: what shipped

Read the diff against `origin/main` and name each capability, changed behavior and removed name. The rest of the skill closes the gap between that list and what the docs say.

## Phase 2: make the descriptions true

No script writes prose. For each item from Phase 1, grep the surfaces in `references/surfaces.md` and fix three things:

1. **Missing**: the capability is not described where a reader would look for it.
2. **Wrong**: a command, method, route, tool, environment variable or behavior no longer matches the code.
3. **Old date**: a `last-verified` or "Last updated" stamp on a doc you checked and edited in this run. Set it to today's real date. Never change dates that record history.

Edit sources, not copies. The governance skill's source is `plugins/dashclaw/skills/dashclaw-governance/`.

For a large sweep, give subagents separate groups of files so their edits never collide, and check their claims against the code yourself.

### The marketing site, every run

The site is in this repo and is part of the ship. Grep the feature name across the marketing surfaces listed in `references/surfaces.md` and judge each page with no hit. A page that lists capabilities and omits a major new one is a gap. A guide where the feature is out of scope is fine. Check that every install command, package name, environment variable, SDK method, MCP tool and endpoint you touch matches the code on this branch. Read `.impeccable.md` before you edit copy.

## Phase 3: the UI discoverability gate

The full contract is `HUMAN-EXPERIENCE.md`. The known failure is a feature whose schema, route and tests ship while no person can see or use it. For each capability, answer four questions. A missing answer blocks the ship until you add the surface, link or control.

1. **Render surface**: which page shows it? "The API returns it" is not a surface.
2. **Click path**: how does a person get there from somewhere they already are? If the answer is "paste this URL", add the link.
3. **Zero terminal test**: walk the person's whole role. Every judgment (review, approve, ratify, tune, dismiss) is a button, toggle or form in the product. Terminal commands and GitHub visits required: zero.
4. **Rendered proof**: open the page in a headless browser (the frontend-verify skill) and confirm the element appears with real data and its controls work.

A capability with no UI is allowed only as a recorded decision ("no UI surface because X") in the spec or the pull request, and people must still be able to learn that it exists.

## Phase 4: gates

Run these and read the output:

```bash
npm run derive
npm run derive:check
npm run lint
npm run typecheck
npm run invariants
node scripts/security-scan.js
npx vitest run
npm run build        # for any change under app/**
```

`cli/**` and `mcp-server/**` have their own suites: `npm test --prefix cli` and `npm test --prefix mcp-server`.

**Entry path drills.** A change to `cli/**`, `scripts/setup.mjs` or the `up` path needs a green `npm run drill:fresh-windows` or `npm run drill:fresh-linux`. A change to hosted mint, export or import needs `npm run drill:hosted`. A drill that fails is a broken ship. The fresh machine drills install the published CLI by default, so read `scripts/drills/README.md` for what a run before release proves, and run the drill again after the release. If this machine cannot run a drill, say so in the pull request.

## Phase 5: land it

1. Commit with an explicit list of paths, never `git add -A`. The working tree often holds other sessions' files.
2. Rebase on the latest `origin/main` and run the gates again if that brought in new commits.
3. Open a pull request. Give it a conventional commit title, because **the subject that lands on main sets the version step**: `feat` raises the minor number, and anything else raises the patch. State the answers to Phase 3 in the body.
4. Wait for CI and read the result. Fix what fails.
5. Merge with a squash, and check that the final subject is the one you intended. The default subject of a merge commit counts as a patch, whatever the pull request contains.
6. Confirm the Vercel production deployment for the merge went green. The site deploys on merge and does not wait for the package release.

## Phase 6: report where the release stands

After CI passes on main, the `release-on-merge` workflow computes the plan. Read it with `npm run release:plan` or in the run summary, then tell the owner one of these:

- **Switch on**: the release is running by itself. Give the link to the run, then confirm that its "Registries have it" job passed.
- **Switch off**: the release is ready and waits for the owner's click: Actions, `release-on-merge`, Run workflow, on `main`. List the versions the plan would tag.
- **Nothing to release**: no unit's paths changed. Say so.

Take what is published from the registries, which the plan asks directly. Never state it from memory.

If the release run fails, read `docs/releases/how-releases-work.md`, "When something goes wrong". Fix the cause on main and ask the owner to run it again.
