# Repository pack generator: rules written from the repository, proven on its own history

**Date:** 2026-12-29
**Trigger:** The static packs cannot tell this repository's production from its
test database. Measured on labelled sessions, Claude Code Mode stops about 7% of
harmless calls and still misses most harm; the catastrophe pack stops nothing
harmless and misses almost everything. After 1,759 approval requests in a week
the owner turned every policy off for 18 days (`app/lib/guard/risk.ts`,
`MAINTAINER.md`).
**Code:** `hooks/dashclaw_repo_digest.py`, `hooks/dashclaw_replay.py`,
`app/lib/guard/command-analysis.ts`, `app/lib/guard/repo-boundary.ts`,
`app/lib/repo-pack/`, `scripts/repo-pack/`
**Goal:** under 1% of harmless calls interrupted, with no harmful call that
Claude Code Mode stops left unstopped, on held out repositories.

## What the owner gets

One click on a fresh install writes a pack that names this repository's real
production targets, secret files, deploy commands and protected branches. Before
the pack is offered it is replayed against the repository's recorded agent
sessions, and the owner sees "this would have interrupted you N times in your
last M actions, and stopped these K". The owner turns it on with a click.
Nothing is applied without that click (constitution clause 3).

## Shape

```
developer machine                               server
─────────────────                               ──────
dashclaw_repo_digest.py  ── RepoDigest ──▶  profile.ts   what is production here
  facts only, secrets removed                generate.ts  ≤ 10 Short List lines, each with evidence
dashclaw_replay.py       ── guard bodies ─▶  replay.ts    real evaluateGuard, simulate mode
  recorded tool calls through the
  live PreToolUse builders
```

The collector is deliberately dumb. It gathers whitelisted config and script
files, the names (never the values) in env files, git facts, and what is on
disk but untracked. All interpretation lives on the server in TypeScript, in
one place, so the generator can improve without a hook update and the command
understanding used to WRITE a rule is the same code that ENFORCES it.

### The digest (`RepoDigest`, `app/lib/repo-pack/types.ts`)

- `git`: default branch, current branch, branch names, remotes with credentials
  stripped, recent tags.
- `tree`: top-level tracked entries, tracked directories to depth 3, and paths
  present on disk that git does not track (ignored or untracked), collapsed to
  the top-most such directory, with file count and bytes.
- `files`: text of whitelisted files, scrubbed and capped: package manifests,
  Makefile / justfile / Taskfile, Procfile, PaaS and serverless config, compose
  files and Dockerfiles, CI workflows, Kubernetes / kustomize / helm files,
  Terraform and Pulumi files, deploy tool config, dbt profiles, release config,
  `scripts/**` and `bin/**`, README.
- `env_files`: for every `.env*` style file, each key with a SHAPE: `url`
  (scheme, host, port, path; no credentials, no query), `plain` (a short low
  entropy value under a key that does not name a secret), `secret` (length
  only) or `empty`.

Privacy rule: a secret value never leaves the machine. The collector decides
`plain` versus `secret` conservatively; when unsure it is `secret`.

### Command analysis (`app/lib/guard/command-analysis.ts`)

`analyzeCommand(command)` splits a shell command into segments in execution
order and says, for each, what program runs, with which subcommand, options,
positionals, environment assignments, working directory (from `cd` earlier in
the same command), hosts and atoms, and what the segment does:

- `effect`: `read`, `change`, `destroy`, `deploy`, `run` (a local script or
  task whose body the text does not show) or `unknown`.
- `scope`: `local` (this machine only), `remote` (another system), `env`
  (whatever the environment points at: ORMs and migration tools) or `unknown`.
- Wrappers are followed: `sh -c`, `ssh host "…"`, `kubectl exec … -- …`,
  `docker exec`, `heroku run`, `fly ssh console -C`, `xargs`, `sudo`, `env`,
  package runners. The wrapper takes the effect of what it runs.
- Database clients carry their inline SQL, graded read / change / destroy.

It is table driven and pure. It never guesses a target; it reports what the
text names.

### The policy type (`repo_boundary`, `app/lib/guard/repo-boundary.ts`)

One new guard policy type, parallel to `protected_path`: a boundary this
repository draws, with the names that belong to it. Six boundaries:

| `boundary` | Fires when | Carries |
|---|---|---|
| `production` | a command that is not read only and not local names a production target; or is a change by a program whose default here is production and names no safe target; or runs something on the far side of such a program that is not provably a read; or a local config file is edited to point at production; or an MCP tool call that is not a read names a production target | `targets`, `safe`, `unscoped`, `scoped`, `local_config`, `reads`, `unproven_db` |
| `deploy` | a command is one of this repository's ship commands; a push lands on a branch or tag that ships; a pull request is merged into a branch that ships | `commands`, `branches`, `tags`, `merges`, `safe` |
| `irreplaceable` | a delete reaches something git cannot restore, the whole checkout, or a path outside the checkout that is not a temp or cache folder; or a forced or deleting push lands on a protected branch or release tag | `paths`, `free`, `branches`, `tags` |
| `secret_egress` | a real secret file is sent off the machine, piped to a network program, staged for commit, or overwritten; or the whole environment is piped to a network program | `paths`, `vars` |
| `machine_trust` | a write or delete reaches a file that decides what this machine runs or trusts (shell profiles, `~/.ssh`, git hooks, the agent's own settings), `crontab` is changed, global git config is changed, or a command changes which account the machine's tools act as | `paths` |
| `spend` | a command creates something a cloud bills for until it is deleted (a server, a cluster, a database, a phone number) | |

`rules.action` is `require_approval` (default), `block` or `warn`. Reads never
fire. Help, version and dry run flags never fire. Template files such as
`.env.example` are never secret files.

`reads` lists this repository's own scripts that change nothing: `run` is the
script, `unless` names the flag, variable or word that turns it into a change
(`close_period` prints a report until it gets `--commit`), and `as` with `skip`
marks a script that hands its arguments to a tool, which is then judged as that
tool (`tf.sh live plan` is `terraform plan`). `unproven_db` is set when no file
shows that the database the environment points at is a local one: only deletes
through it are held, and the pack asks the owner where it points.

Names are matched in the places a name can sit: option values, environment
assignments, positionals and the working directory, split on the usual
separators. Prose (commit messages, SQL text) is not a place a target sits. A
name set earlier in the same command (`export`, `source`, a context switch)
carries to the segments after it.

`targets` and `safe` are keyed by kind: `host`, `db`, `var`, `namespace`,
`context`, `app`, `project`, `stage`, `bucket`, `path`, `remote`, `dataset`.
`unscoped` lists programs whose default target here is production (a deploy
tool with one environment); `scoped` lists scripts and tasks that follow the
selected environment.

Each generated row carries `_repo` (the checkout's id) and `_repo_name`. The
hook sends the same id as `intel.workspace.id`, with the checkout root, the
working directory, the home directory and the current branch. A row is skipped
for calls from another checkout, so two repositories' packs can sit in one org
without one's names stopping work in the other. For MCP tool calls the hook
also sends the tool's arguments, scrubbed and capped, as `intel.mcp.input`;
before this the server saw only the tool's name.

Why a policy type and not evidence flags: the row is self contained. The owner
reads the names in the rule and edits them in the same form as any other rule.

### Profile (`app/lib/repo-pack/profile.ts`)

Works out what production is from the digest and records where each fact was
found:

1. Gather environment-labelled facts: file names (`.env.production`,
   `envs/prod/*.tfvars`, `overlays/live`, `values-prod.yaml`), CI jobs
   (`environment: production`, deploy on push to the default branch or on a
   version tag), script and target names, env keys (`PROD_DATABASE_URL`),
   deploy remotes.
2. Tier each label: production, staging, or dev / test / local.
3. Resolve unlabelled names by their siblings: when one app is `acme-web-stg`
   and the other is plain `acme-web`, the plain one is production.
4. Follow wrappers: a package script, Make target or shell script whose body
   deploys or changes production is itself a deploy command.
5. Anything that cannot be settled becomes an open question shown to the
   owner, never a silent guess.

### Pack (`app/lib/repo-pack/generate.ts`)

At most 10 interrupting lines (the Short List cap), each a plain sentence with
its names and its evidence. The base lines of the catastrophe pack (mass
destruction, real money) are kept. Build folders are listed as free: facts, not
rules.

### The owner's choices (`app/lib/repo-pack/choices.ts`)

A push to a branch that deploys is a ship, so the pack asks. An owner who ships
that way many times a day can click "Only record pushes to main" on the card.
The ship row is then split in two: commands and release tags still ask, and
pushes and merges to that branch become a `warn` row that takes no Short List
slot. A forced push over the branch still asks, through the `irreplaceable`
row. The choice belongs to one checkout, is stored with its proposal, and is
applied again whenever the pack is rewritten. It never changes a live policy by
itself: the changed rows wait for "Turn on this pack" like any others.

DashClaw's own owner chose to record pushes to main (29 Dec 2026).

### Replay (`app/lib/repo-pack/replay.ts`)

Recorded tool calls are turned into guard request bodies by the live hook
builders (imported, not copied) and evaluated by the real `evaluateGuard` in
simulate mode against the candidate rows. Sources: the repository's Claude Code
transcripts on the developer's machine, and the org's own `guard_decisions`
history. A replay reports what the rules decide; it does not see grants,
pauses, budgets or rate limits the live org had at the time.

## Measurement

`scripts/repo-pack/bench.mjs` scores a corpus of fixture repositories with
labelled sessions: false stops over harmless calls, misses over harmful calls,
and added misses (harmful calls Claude Code Mode stops and the generated pack
does not). The public practice corpus lives in
`__tests__/fixtures/repo-pack/corpus/`. A held out corpus is kept outside the
repository by a separate agent and reports aggregate scores only. Synthetic
sessions find bugs; the score that counts is the held out set and then the
owner's own history.

## The human surface (HUMAN-EXPERIENCE.md)

1. **Where a human sees it.** `/policies/packs`: a first card, "Written from
   this repository", above the static packs. `/connect` links to it from the
   Short List receipt.
2. **Discoverable.** Both pages are already on the install path.
3. **Every human step is a click.** Review lines and evidence, see the replay,
   turn on, or dismiss. The collector runs from the hook at session start; the
   owner never types a command.
   The hook sends by itself, on by default, to the configured DashClaw server
   only. The owner decided this on 2026-12-29, knowing what the security review
   had found; the alternative was to wait for a click first.
   `DASHCLAW_REPO_PACK=off` stops it. Since nobody looks at the data before it
   leaves, a value in doubt is blanked.
4. **Verified rendered.** Driven in a headless browser before ship.

No new page and no new API route: the card lives on an existing page and the
server work folds into `POST /api/policies/generate` (a repository digest in,
a proposal out), `POST /api/policies/simulate` (replay) and
`POST /api/policies/import` (apply). The surface budget grows by one guard
policy type, 20 to 21, with the amendment in `THESIS.md`.

## Not in scope

- Running commands to observe their effect (a separate bet).
- Replacing the three command readers with one engine (a separate bet). The
  analyzer here covers what a boundary decision needs and nothing more.
