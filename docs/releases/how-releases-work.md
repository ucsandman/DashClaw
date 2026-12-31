# How releases work

**In one sentence:** you merge source to main, and the release workflow computes the version numbers, builds every derived file, proves the result, and publishes it, either by itself or when the owner clicks one button.

This page is the one full explanation. The settings it describes live in [`release.json`](../../release.json), and the scripts live in `scripts/release/`.

Some terms used below:

- **Derived file**: a file that a script can build from other files in the repo, such as a download zip or the API inventory.
- **Unit**: a part of the repo with its own version number. The units are `platform`, `sdk`, `cli`, `mcp`, `plugin`, `openclaw` (the OpenClaw plugin) and `demo` (the `npx dashclaw-demo` launcher).
- **Registry**: a public place that serves a package. DashClaw uses npm, PyPI and the MCP Registry.
- **Release commit**: a commit made by the release workflow. It holds one commit from main plus the derived files and the real version numbers.
- **Trusted publishing**: the registry accepts a package from a named GitHub workflow in a named repository. GitHub gives the running workflow a short lived identity token (this mechanism is called OIDC), so there is no saved registry token.

## What a contributor does

There is nothing to regenerate and nothing to bump. Edit source, open a pull request, and merge it when the checks pass.

Two things do depend on you:

1. **The commit subject on main decides the size of the version step.** A subject that starts with `feat` (for example `feat(cli): add a flag`) raises the minor number. Every other subject raises the patch number. Only the subject that lands on main counts. With a squash merge, that is the title you confirm in the merge box. With a merge commit, it is the subject of the merge commit. For GitHub's default `Merge pull request ...` the pull request title is read instead, so a merged `feat` pull request raises the minor number.
2. **A major version is a decision, so you make it by hand.** Edit the unit's `start` in `release.json`, in the same pull request as the breaking change. This is the only version edit a person ever makes. A `feat!` subject alone raises the minor number, not the major, and the plan prints a note about it. The new `start` must be higher than the unit's newest released version. If it is not, or if somebody released that version by hand with a tag or straight to a registry, the plan stops with an error that names the unit and the `start` to raise. The same error comes when a change to a unit's path list makes its version go down. Without it the release would be skipped, and nobody would notice.

Manifests on main, such as `package.json`, hold a placeholder instead of a version. Leave it alone.

## Derived files

`release.json` lists every derived file under `derived`, with the source it is built from. To print the list:

```powershell
node scripts/release/derive.mjs --list
```

The list covers the compiled MCP server library and OpenClaw plugin, the copies of the hook scripts in the plugin and in `.claude/hooks/`, the copies of the governance skill, the API inventory and OpenAPI file, the platform guide data, the counts file that pages read, the download zips, and `release/stamp.json`, which records the computed versions.

To build them all:

```powershell
npm run derive
```

You rarely need to run it. It also runs on `npm install`, before `npm run dev` and `npm run build`, in the Vercel build, before the test suite, and after a merge or rebase through the git hooks.

Derived files are ignored by git on main. `npm run derive:check` fails if one is tracked, or if the managed block in `.gitignore` does not match `release.json`. The pre-commit hook and CI both run it, so a file added with `git add -f` turns CI red. CI does not block a direct push to main, so it stops the release, not the push.

A copy that git tracks is the same problem under another name. A test (`copies.test.js`) fails when a tracked file is mostly another tracked file, unless the pair is declared there and identical.

One generated file is committed on purpose: `app/lib/stops/hook-contexts.generated.json`, what the Python hook makes of each tool call on the `/stops` pages. Making it needs Python, and a host that builds the app may have none. CI makes it again on every push and fails if it differs. After a change to the hook or to the catalog of those pages, run `npm run stops:generate` and commit that file.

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

**The build is part of a package.** A unit's paths include the script that builds its files, so a change to that script gives the package a new version. The compiler counts too: `packages.test.js` wants the TypeScript in the root lock file to be the one in the package's own lock file, so raising it touches the package.

Each unit is numbered on its own. The platform covers most of the repo, so a change to the SDK, CLI, MCP server or a plugin normally moves the platform too. Tests, documentation and workflow changes move only the units whose path list includes them, and `release.json` states the exact lists.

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
4. A job that can only read the repository installs the packages, builds the derived files and makes one release commit. It rebuilds that commit from scratch and compares the two.
5. A second job that installs nothing checks that it received exactly the commit the first job verified, and what that commit contains, then pushes a tag for each unit that has a new version: `v*` for the platform, and `sdk-v*`, `cli-v*`, `mcp-v*`, `plugin-v*`, `openclaw-v*` and `demo-v*` for the rest. It moves the `stable` branch to the release commit.
6. It creates the GitHub Release. The notes are generated from the commit subjects since the previous release. The download zips and their checksums are attached. Then it starts [`prebuilt-server.yml`](../../.github/workflows/prebuilt-server.yml), which builds the ready to run server, starts it on Linux, macOS and Windows, and attaches it about ten minutes later.
7. It starts [`release.yml`](../../.github/workflows/release.yml) (npm and PyPI) and [`release-mcp-server.yml`](../../.github/workflows/release-mcp-server.yml) (npm and the MCP Registry) on each package's own new tag. Each one runs the checks again, then publishes that package if its registry does not have the version yet.
8. A last job waits for the registries to serve the new versions and records the minutes from merge to registry.

If no unit has a new version, nothing is tagged or published. A change to documentation alone is the usual case.

## The release commit, and why it sits off main

The release commit has one parent: the commit on main it was made from. It adds only the derived files and the real version numbers. It is never merged back.

This keeps main free of built files, so two pull requests cannot conflict over a zip or a version line. Users still get complete files, because they read from the release commit:

- npm and PyPI packages are built from it.
- `dashclaw up` installs the ready to run server that is attached to the latest GitHub Release. If there is none, it installs the tarball of the `v` tag and builds it on the user's machine, which takes minutes instead of seconds.
- The Claude Code marketplace entry reads the plugin from the `stable` branch, which points at the newest release commit. The name is set once, as `stableBranch` in `release.json`.

## The two checks

People used to hold the publish step, and that gave a chance to notice a package that did not match the source. Two checks do that comparison on every release, before the tags are pushed and again before a package is published.

1. **What may the commit contain?** `scripts/release/shape.mjs` compares the release commit with its parent. It accepts new files that are on the list of derived files, and manifests that differ by the version number alone. The parent must be a commit on main itself, not one inside a merged pull request. The versions must be the ones that git history gives, and the tag must name one of them. This runs before any package is installed.
2. **Are the derived files right?** `scripts/release/verify.mjs` checks out the parent, builds everything again, and requires the result to be identical, byte for byte.

Together they show that the release commit is a commit on main plus what that commit's own build produces. Nothing is published when one of them fails.

**Who may do what.** A package that is installed during a build runs its own code, so the jobs are split. The jobs that install and build can only read the repository. The jobs that can push a tag or publish a package install and build nothing: they pack the files of the release commit as they are. A test (`workflow-duties.test.js`) fails if a job ever does both.

The checks have limits:

- They do not judge whether the change on main is good. That is the job of CI and review. A bad dependency that is merged can still change a derived file, because both builds would run it.
- They guard against mistakes, drift and a bad dependency, not against a person or a program with write access that sets out to defeat them. The publish workflows run the copy of the checks that is on main, but the workflow file itself comes from the tag or branch being run. An older copy on an old branch has no checks at all. The settings in the last part of the setup below close that gap, and only the owner can make them.
- The Python package is built after the checks, from the verified commit, with pinned build tools.

## Is the package itself in order?

Some mistakes used to surface only when somebody ran the publish. `packages.test.js` finds them in the pull request instead. Every package in the repository that is not marked `private` must be a unit in `release.json`. Each one must ship the files that its manifest points at, that its code imports and that its code reads, built and not source. It must declare every package it imports, accept every Node or Python version we support, and name this repository, which npm requires for provenance.

CI then does what a user does. `npm run install:check` packs each package, installs it into an empty folder with its install scripts on, starts its command, and imports every public entry point. The list of public entry points and names is at the top of `scripts/release/install-check.mjs`, so taking one away is a decision and not an accident.

Two more tests stand beside it. `unit-paths.test.js` asks git whether a change to each shipped file would give its unit a new version, and names the line to change in `release.json` if not. `plugin-config.test.js` checks that every script, folder and npm package named in the plugin's config exists, and every file that its skills and docs point to.

`sdk-types.test.js` compares the types of the Node SDK with its code, and checks every SDK call in the current docs against them. A Python test does the same for the Python examples.

The platform guide shows real responses that were captured once. CI starts a server on every push and asks it the same questions. An example whose call, status, sample code, shape or decision has changed fails the run, and the message says how to capture it again.

## The switch and the one click path

The switch is a GitHub repository variable named `RELEASE_ON_MERGE`. It ships off, and only the value `true` turns it on.

**Off.** Each green commit on main prints a plan and publishes nothing. The owner publishes with one click:

1. Open the repository on GitHub and choose **Actions**, then **release-on-merge**.
2. Choose **Run workflow**, keep the branch as `main`, and confirm.

The run releases the newest commit on main, and it refuses to start if CI has not passed on that commit. If you clear the **Publish** box, it still creates the tags, the `stable` branch and the GitHub Release, but it does not start the publish workflows. That still reaches users of `dashclaw up` and of the plugin marketplace, because they read from those three.

**On.** Each green commit on main is released and published with no click.

Agents prepare a release and ask for it. They do not run the publish workflows, push release tags or change the switch. The owner does those things. See the [proposed charter change](charter-amendment-proposal.md) for what would need to be agreed before the switch is turned on.

## How to check the state

- **On GitHub:** the summary of the latest `release-on-merge` run shows the plan. The Releases page shows what has been released.
- **Every day:** the [`registry-check`](../../.github/workflows/registry-check.yml) workflow compares the versions computed from main with what the registries serve. If they differ, the run fails and it opens one issue named "A registry trails the repo". The issue closes itself when they match again. A registry that does not answer after three tries also fails the run, because a check that could not ask has not passed. While the switch is off, expect this issue whenever main has a change that has not been released. The same run reports the share of recent commits that touched a derived file.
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

**A registry is missing a version that is tagged.** In Actions, choose `release-mcp-server` for the MCP server, or `release` for every other package. Choose **Run workflow** and pick the release tag instead of `main`. Pick the tag of the unit that is missing, for example a `cli-v*` tag for the CLI. Do not do this for an older version when a newer one is already published. Running `release-on-merge` again skips a version that a newer one has overtaken.

**A release has no `dashclaw-server` file.** `dashclaw up` still works, slower. Run `release-on-merge` again, or in Actions choose `prebuilt-server`, then **Run workflow**, and pick the `v` tag instead of `main`.

**The reproducibility check failed.** Nothing was published. The log lists the files that differ. Fix the build step on main and release the new commit.

**A bad release went out.** Fix it with a new commit, or revert the change with one, and release that. A version number is never reused, and registries do not accept a second upload of the same version.

**The `stable` branch did not move.** The run shows a warning with the command that moves it. The registries are not affected, but the plugin marketplace keeps serving the previous release until the branch moves. If the warning says the branch is missing, plugin installs fail until it is back.

**The run says the `stable` branch cannot exist.** Git cannot hold a branch `stable` beside a branch such as `stable/old`. Delete or rename that branch and run it again. Nothing was pushed.

## One-time setup, for the owner

The npm and PyPI settings are on the registries' own websites.

1. **npm.** For each package, open Settings, then Trusted Publisher, and add the repository `ucsandman/DashClaw` with the workflow file below and the environment name `npm`. Earlier releases already used this method, so some entries may exist. Check each one. The environment name matters: old branches still hold older copies of the workflow without any check, and npm refuses those once the name is required.

   | Package | Workflow file |
   |---|---|
   | `dashclaw` | `release.yml` |
   | `@dashclaw/cli` | `release.yml` |
   | `@dashclaw/openclaw-plugin` | `release.yml` |
   | `dashclaw-demo` | `release.yml` |
   | `@dashclaw/mcp-server` | `release-mcp-server.yml` |

2. **PyPI.** For the project `dashclaw`, open Publishing and add the same repository with workflow `release.yml` and environment `pypi`. An older entry without the environment name should be updated to match.
3. **The MCP Registry** needs no setup. It accepts this repository's workflow by its GitHub identity.
4. **The `stable` branch.** Create it from main before this design is merged, because the marketplace entry reads it from that moment. After that the release workflow moves it. The branch delivers code to users, so limit who can push to it if GitHub lets you except the release workflow. A rule that blocks force pushes for everyone stops the workflow too.
5. **Before you turn the switch on.** Without these, anyone or anything with write access can publish around the checks.
   - In Settings, Environments, limit `npm` and `pypi` to the tags `sdk-v*`, `cli-v*`, `mcp-v*`, `openclaw-v*` and `demo-v*`. A required reviewer on them adds one click to each publish and is the strongest protection.
   - In Settings, Rules, add a tag rule that limits who can create any of the release tags: those five, `v*` and `plugin-v*`. The release workflow needs an exception.
   - Require a pull request and a passing CI run on `main`. Today a direct push to main is possible, and with the switch on it would be published once CI is green.
6. **The switch.** Leave `RELEASE_ON_MERGE` unset until you decide to turn it on. It is under Settings, Secrets and variables, Actions, Variables.
7. **Vercel, optional.** Set the environment variable `VERCEL_DEEP_CLONE` to `true` in the project. Vercel then clones the full history, and its builds can compute real versions. Without it, a build that cannot fetch the history shows `<start>-dev`.

## Where a human sees and operates this

- **Where to see it:** the `release-on-merge` run summary, the GitHub Releases page, and the registry-check issue. All three are linked from the repository's main page on GitHub, through the Actions, Releases and Issues links.
- **How to operate it:** every step a human takes in a release is a click in the GitHub web interface. The commands on this page are for looking, or for contributors.
- **No page in the product:** this is a deliberate decision. The feature is the delivery pipeline itself. Its controls live where the pipeline runs, and a DashClaw instance has no reason to hold the power to publish DashClaw's packages.
