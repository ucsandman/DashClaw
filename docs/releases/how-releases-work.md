# How releases work

**In one sentence:** you merge source to main, and the release workflow computes the version numbers, builds every derived file, proves the result, and publishes it, either by itself or when the owner clicks one button.

This page is the one full explanation. The settings it describes live in [`release.json`](../../release.json), and the scripts live in `scripts/release/`.

Some terms used below:

- **Derived file**: a file that a script can build from other files in the repo, such as a download zip or the API inventory.
- **Unit**: a part of the repo with its own version number. The units are `platform`, `sdk`, `cli`, `mcp` and `plugin`.
- **Registry**: a public place that serves a package. DashClaw uses npm, PyPI and the MCP Registry.
- **Release commit**: a commit made by the release workflow. It holds one commit from main plus the derived files and the real version numbers.
- **Trusted publishing**: the registry accepts a package from a named GitHub workflow in a named repository. GitHub gives the running workflow a short lived identity token (this mechanism is called OIDC), so there is no saved registry token.

## What a contributor does

There is nothing to regenerate and nothing to bump. Edit source, open a pull request, and merge it when the checks pass.

Two things do depend on you:

1. **The commit subject on main decides the size of the version step.** A subject that starts with `feat` (for example `feat(cli): add a flag`) raises the minor number. Every other subject raises the patch number. Only the subject that lands on main counts. With a squash merge, that is the title you confirm in the merge box. With a merge commit, it is the subject of the merge commit, and GitHub's default `Merge pull request ...` counts as a patch.
2. **A major version is a decision, so you make it by hand.** Edit the unit's `start` in `release.json`, in the same pull request as the breaking change. This is the only version edit a person ever makes. A `feat!` subject alone raises the minor number, not the major. Do not put the edit in a commit of its own: that commit gives the platform no new version, and the publish workflows can then start on an older tag. The new `start` must be higher than the unit's newest released version, or the workflow skips the unit.

Manifests on main, such as `package.json`, hold a placeholder instead of a version. Leave it alone.

## Derived files

`release.json` lists every derived file under `derived`, with the source it is built from. To print the list:

```powershell
node scripts/release/derive.mjs --list
```

The list covers the compiled MCP server library, the plugin's copies of the hook scripts, the copies of the governance skill, the API inventory and OpenAPI file, the platform guide data, the counts file that pages read, the download zips, and `release/stamp.json`, which records the computed versions.

To build them all:

```powershell
npm run derive
```

You rarely need to run it. It also runs on `npm install`, before `npm run dev` and `npm run build`, in the Vercel build, before the test suite, and after a merge or rebase through the git hooks.

Derived files are ignored by git on main. `npm run derive:check` fails if one is tracked, or if the managed block in `.gitignore` does not match `release.json`. The pre-commit hook and CI both run it, so a file added with `git add -f` is stopped.

To add a derived file, add it to `derived` in `release.json`, build it in a step under `scripts/release/steps/`, then run `node scripts/release/gitignore.mjs --write`.

## How a version is computed

Each unit has a `start` version and a list of paths in `release.json`. The version is `start`, plus one step for each commit on main that touches the unit's paths. Counting begins after the commit that last changed that unit's `start`. A pull request merged with a merge commit counts as one step, whatever it contains.

An example with invented numbers. The CLI's `start` is `1.4.0`, and these commits follow on main:

| Commit subject | Touches `cli/`? | CLI version |
|---|---|---|
| `fix(cli): handle an empty reply` | yes | `1.4.1` |
| `docs: explain approvals` | no | `1.4.1` |
| `feat(cli): add a status command` | yes | `1.5.0` |
| `chore(cli): tidy the help text` | yes | `1.5.1` |

Each unit is numbered on its own. The platform covers most of the repo, so a change to the SDK, CLI, MCP server or plugin normally moves the platform too. Tests, documentation and workflow changes move only the units whose path list includes them, and `release.json` states the exact lists.

The scripts find a version in this order:

1. `release/stamp.json`, when it is part of the commit. This is the case on a release commit and in a release tarball.
2. Git history.
3. `<start>-dev`, when neither is available, for example in a clone without enough history.

The code is `scripts/release/lib/versions.cjs`. The same commit gives the same numbers on every machine. A number can be skipped when commits land close together, because the workflow releases the newest commit and the earlier number is never published. That is harmless.

## What happens after a merge

A merge to main starts the site's own Vercel deployment as it always has. That is separate from the package release below.

1. CI runs on the commit.
2. When CI succeeds, the [`release-on-merge`](../../.github/workflows/release-on-merge.yml) workflow computes the versions and prints the release plan in its run summary.
3. If the switch is off, it stops there. If the switch is on, or if the owner clicked **Run workflow**, it goes on.
4. It builds the derived files and makes one release commit. It rebuilds that commit from scratch and compares the two.
5. It pushes a tag for each unit that has a new version: `v*` for the platform, `sdk-v*`, `cli-v*`, `mcp-v*` and `plugin-v*`. It moves the `release` branch to the release commit.
6. It creates the GitHub Release. The notes are generated from the commit subjects since the previous release. The download zips and their checksums are attached.
7. It starts [`release.yml`](../../.github/workflows/release.yml) (npm and PyPI) and [`release-mcp-server.yml`](../../.github/workflows/release-mcp-server.yml) (npm and the MCP Registry) on the new tag. Each one runs the reproducibility check again, then publishes only the versions its registries do not have.
8. A last job waits for the registries to serve the new versions and records the minutes from merge to registry.

If no unit has a new version, nothing is tagged or published. A change to documentation alone is the usual case.

## The release commit, and why it sits off main

The release commit has one parent: the commit on main it was made from. It adds only the derived files and the real version numbers. It is never merged back.

This keeps main free of built files, so two pull requests cannot conflict over a zip or a version line. Users still get complete files, because they read from the release commit:

- npm and PyPI packages are built from it.
- `dashclaw up` installs the tarball of the `v` tag named by the latest GitHub Release.
- The Claude Code marketplace entry reads the plugin from the `release` branch, which always points at the newest release commit.

## The reproducibility check

People used to hold the publish step, and that gave a chance to notice a package that did not match the source. The check does that comparison on every release.

`scripts/release/verify.mjs` checks out the release commit's parent, builds everything again, and requires the result to be identical, byte for byte. The publish workflows also require the parent to be on main. Together these prove that the package is a commit on main plus what that commit's own build produces.

It fails when:

- someone edited or added a file in the release commit by hand
- the parent is not on main
- a build step gives different output on a second run
- building in the release checkout changes a committed file
- the commit has no `release/stamp.json`, so it is not a release commit

Nothing is published when it fails.

It has limits:

- It does not judge whether the change on main is good. That is the job of CI and review.
- It guards against mistakes and drift, not against someone with write access who sets out to defeat it. The workflow file and the check are read from the tag or branch being run, so a person who can push a changed copy can change the check too. Restrict who can push to the repository and who can create release tags.

## The switch and the one click path

The switch is a GitHub repository variable named `RELEASE_ON_MERGE`. It ships off, and only the value `true` turns it on.

**Off.** Each green commit on main prints a plan and publishes nothing. The owner publishes with one click:

1. Open the repository on GitHub and choose **Actions**, then **release-on-merge**.
2. Choose **Run workflow**, keep the branch as `main`, and confirm.

The run releases the newest commit on main, and it refuses to start if CI has not passed on that commit. If you clear the **Publish** box, it still creates the tags, the `release` branch and the GitHub Release, but it does not start the publish workflows.

**On.** Each green commit on main is released and published with no click.

Agents prepare a release and ask for it. They do not run the publish workflows, push release tags or change the switch. The owner does those things. See the [proposed charter change](charter-amendment-proposal.md) for what would need to be agreed before the switch is turned on.

## How to check the state

- **On GitHub:** the summary of the latest `release-on-merge` run shows the plan. The Releases page shows what has been released.
- **Every day:** the [`registry-check`](../../.github/workflows/registry-check.yml) workflow compares the versions computed from main with what the registries serve. If they differ, the run fails and it opens one issue named "A registry trails the repo". The issue closes itself when they match again. While the switch is off, expect this issue whenever main has a change that has not been released. The same run reports the share of recent commits that touched a derived file.
- **On your machine:** this reads and prints, and changes nothing.

```powershell
npm run release:plan
```

To skip the network and use only the tags in your clone:

```powershell
node scripts/release/plan.mjs --offline
```

Commands with flags are written with `node` on this page because some versions of npm drop the `--` separator when called from PowerShell.

To see the share of commits that touched a derived file before this design, run it up to the last commit made the old way:

```powershell
node scripts/release/touch-rate.mjs --until 652154e --last 1000
```

## When something goes wrong

**A run stopped half way.** Run `release-on-merge` again on main. It does not cut a version that is already tagged or publish a version that is already on a registry, so it finishes what is left. If main has moved on, it releases the newer commit instead.

**A registry is missing a version that is tagged.** In Actions, choose `release` for the SDKs and the CLI, or `release-mcp-server` for the MCP server. Choose **Run workflow** and pick the release tag instead of `main`. Pick the tag of the unit that is missing, for example a `cli-v*` tag for the CLI. Do not do this for an older version when a newer one is already published, because npm would then offer the older one as the latest.

**The reproducibility check failed.** Nothing was published. The log lists the files that differ. Fix the build step on main and release the new commit.

**A bad release went out.** Fix it with a new commit, or revert the change with one, and release that. A version number is never reused, and registries do not accept a second upload of the same version.

**The `release` branch did not move.** The run shows a warning with the command that moves it. The registries are not affected, but the plugin marketplace keeps serving the previous release until the branch moves.

## One-time setup, for the owner

The npm and PyPI settings are on the registries' own websites.

1. **npm.** For each package, open Settings, then Trusted Publisher, and add the repository `ucsandman/DashClaw` with the workflow file below. Earlier releases already used this method, so some entries may exist. Check each one.

   | Package | Workflow file |
   |---|---|
   | `dashclaw` | `release.yml` |
   | `@dashclaw/cli` | `release.yml` |
   | `@dashclaw/mcp-server` | `release-mcp-server.yml` |

2. **PyPI.** For the project `dashclaw`, open Publishing and add the same repository with workflow `release.yml` and environment `pypi`. An older entry without the environment name should be updated to match.
3. **The MCP Registry** needs no setup. It accepts this repository's workflow by its GitHub identity.
4. **The `release` branch.** The first release creates it. Do not add a rule that blocks force pushes or deletion on it, because the workflow moves it. Run the first release soon after this design is merged: until the branch exists, the marketplace entry has nothing to read.
5. **The switch.** Leave `RELEASE_ON_MERGE` unset until you decide to turn it on. It is under Settings, Secrets and variables, Actions, Variables.
6. **Vercel, optional.** Set the environment variable `VERCEL_DEEP_CLONE` to `true` in the project. Vercel then clones the full history, and its builds can compute real versions. Without it, a build that cannot fetch the history shows `<start>-dev`.

## Where a human sees and operates this

- **Where to see it:** the `release-on-merge` run summary, the GitHub Releases page, and the registry-check issue. All three are linked from the repository's main page on GitHub, through the Actions, Releases and Issues links.
- **How to operate it:** every step a human takes in a release is a click in the GitHub web interface. The commands on this page are for looking, or for contributors.
- **No page in the product:** this is a deliberate decision. The feature is the delivery pipeline itself. Its controls live where the pipeline runs, and a DashClaw instance has no reason to hold the power to publish DashClaw's packages.
