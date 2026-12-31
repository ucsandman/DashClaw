# Dependency maintenance

Dependabot opens the updates. The **Dependency maintenance** workflow checks each one against a written policy and publishes a daily report. It can merge a narrow set of safe patches by itself, but only after the owner approves the exact policy. **It ships switched off.**

## Where to look

The report is on GitHub: **Actions**, then **Dependency maintenance**, then the latest run. It shows on the run's summary page. It lists pending security fixes, failed, skipped or missing checks, conflicts, stale and superseded updates, and one recommended action for every open update.

The run is red when something needs a person: a critical or high alert, a failed, skipped or missing check, a conflict, an untrusted author, or data it could not read. Deploy Sentinel already watches this repository for red runs, so it opens an incident and sends its usual alert with a link to the report. Sentinel looks only at the newest run in the repository, so another run that finishes first can hide it. The daily start time (10:55 UTC, just before Sentinel polls) makes that unlikely, not impossible.

There is no page inside DashClaw for this, on purpose: it maintains the repository and is not a feature for DashClaw users.

## What can merge without a person

Every line below must hold. Anything the checker does not recognize is held.

| Area | Rule |
|---|---|
| Author | Opened by the real Dependabot account (checked by account ID), from this repository, and every commit is a verified Dependabot commit |
| Files | Only the root `package.json` and `package-lock.json` |
| Packages | Every changed package is on the short allowlist, is a development package, and is not reachable from production code or the build |
| Size of change | Patch only, version 1.0 or higher. No package added or removed. No new Node requirement, install script, license, download source or dependency range |
| Release | Published at least 7 days ago, and the hash matches the npm registry |
| Checks | All five required jobs passed on this exact commit in the last 72 hours, and nothing else on it failed or is still running |
| Base | The branch contains the newest commit on `main` |
| People | Not a draft, no `hold` label, no requested changes |

<!-- typed-number-ok: what one past pull request changed, which stays true -->
The checker reads the lockfile and ignores the title. PR #366 shows why: its title says `js-yaml` 4.3.2 to 4.3.3, a development patch, but it also moves the production `js-yaml` from 5.5.0 to 5.6.2.

The policy is [`.github/dependency-policy.json`](../.github/dependency-policy.json). The rules are in [`scripts/dependency-maintenance/policy.mjs`](../scripts/dependency-maintenance/policy.mjs).

## Turning it on

Both steps are the owner's.

1. **Make GitHub require the checks.** In the `protect-main` ruleset, add "Require status checks to pass" with "Require branches to be up to date", and pick `build-and-test`, `python`, `startup-smoke`, `hosted-integration`, `Analyze (javascript-typescript)` and `Analyze (python)`, each with GitHub Actions as its source. The workflow refuses to merge without this. The cost: a direct push to `main` is rejected unless those checks have already passed on that commit.
2. **Approve the policy.** Create the repository variable `DEPENDENCY_POLICY_APPROVED` (Settings, Secrets and variables, Actions, Variables) and paste the policy fingerprint from the latest report.

The fingerprint covers the policy, the checker, its workflow, and the CI and CodeQL workflows it relies on. Any later edit to one of them changes it, and merging stops until the new fingerprint is approved.

## Turning it off, and undoing a merge

- **Stop all merging:** delete the `DEPENDENCY_POLICY_APPROVED` variable. The next run only looks.
- **Stop one update:** add the `hold` label to it.
- **Stop everything:** on the workflow's page, open the menu and choose "Disable workflow".
- **Undo a merge:** press "Revert" on the merged pull request and merge the revert. If a production site is broken, roll it back in Vercel first, because that takes seconds and a revert has to build.

## What a merge does

- **It deploys.** Each merge to `main` deploys three production sites on Vercel, and each build runs `scripts/auto-migrate.mjs` first. Approving the policy approves those deploys. At most one update merges per run.
- **It publishes nothing.** npm, PyPI and the MCP registry publish only from release tags, and allowed packages are development-only, so no version bump is needed.
- **CI on `main` is started by the workflow.** GitHub starts no push workflows for a merge made with the built-in token, so the workflow starts `ci.yml` itself. CodeQL runs on `main` again at the next push or on its weekly schedule. The demo image is not rebuilt, and its contents do not change.
- **Later updates go stale.** Every merge puts the other branches behind `main`. A person must comment `@dependabot rebase`, because Dependabot ignores that command from workflows.

For updates to `cli`, `mcp-server` and `packages/openclaw-plugin`, merging does not reach users. They need their own release.

## Known limits

- `packages/openclaw-plugin` and `media/remotion` have no CI job, so green checks there prove nothing. The policy always holds them.
- The Node 20 floor can block security fixes. Current `openclaw` releases need Node 24.16 or later.
- An allowed package still runs in CI, for example inside `eslint`. The 7-day wait and the hash check lower the risk of a hijacked release. They do not remove it.
- The checker trusts GitHub's API, the npm registry and everyone with write access to this repository.
- The workflow starts only from `main`, so its first real run happens after it is merged.

## Changing it

- **New manifest:** add its directory to `.github/dependabot.yml`. A test fails until you do.
- **New allowed package:** add it to `allow` in the policy and to both `automerge` groups in `dependabot.yml`. A test fails if they differ or if production can reach the package. Then approve the new fingerprint.
- **Security updates are never hidden.** `ignore` rules may only use `version-update:` types, and a test enforces that.

Run it locally. It only reads:

```bash
GITHUB_REPOSITORY=ucsandman/DashClaw GITHUB_TOKEN=$(gh auth token) node scripts/dependency-maintenance/run.mjs review
```

## Using it in another repository

Copy `scripts/dependency-maintenance/`, the workflow and the policy file. Everything specific to DashClaw is in the policy file, apart from the workflow names under `workflow_run` in the workflow. Do this only after it has proven itself here.
