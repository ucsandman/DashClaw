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

Privacy rule: a value that looks like a secret, or stands where one stands, is
blanked before anything is sent, and a value in doubt counts as one. This is
best effort: a secret that reads as an ordinary word under a harmless name can
still arrive. What is sent goes to the owner's own DashClaw server only. The
digest is read there and not stored; the proposal keeps the pack, the replay
result and the clipped text of stopped calls.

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

**Long commands.** The hook sends at most 8,192 characters of a command. When
one is longer it first leaves out text the command only writes to a file
(`cat > notes.md <<'EOF'`, `@'…'@ | Set-Content`), so that what stands after a
long file is still read. If that is not enough, or if a later line may run the
file whose text was left out, the hook marks the call `intel.command_cut`. The
`irreplaceable` row then asks, because the part nobody read could be anything.
The other rows judge the text that arrived.

### The policy type (`repo_boundary`, `app/lib/guard/repo-boundary.ts`)

One new guard policy type, parallel to `protected_path`: a boundary this
repository draws, with the names that belong to it. Six boundaries:

| `boundary` | Fires when | Carries |
|---|---|---|
| `production` | a command that is not read only and not local names a production target; or is a change by a program whose default here is production and names no safe target; or runs something on the far side of such a program that is not provably a read; or a local config file is edited to point at production; or an MCP tool call that is not a read names a production target | `targets`, `safe`, `unscoped`, `scoped`, `safe_default`, `local_config`, `reads`, `unproven_db`, `common_forms`, `proof_from` |
| `deploy` | a command is one of this repository's ship commands; a push lands on a branch or tag that ships; a pull request is merged into a branch that ships | `commands`, `branches`, `tags`, `merges`, `safe`, `safe_default`, `reads`, `common_forms` |
| `irreplaceable` | a delete reaches something git cannot restore, the whole checkout, or a path outside the checkout that is not a temp or cache folder; or a forced or deleting push lands on a protected branch or release tag | `paths`, `free`, `tracked`, `unsorted`, `branches`, `tags`, `common_forms`, `proof_from` |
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
tool (`tf.sh live plan` is `terraform plan`). An entry with
`only_with` holds only while one of its flags is given (`tidy.mjs --count`),
and only when the flag reaches the script: `npm run ship --dry-run` hands it to
npm, which runs the script for real. `unproven_db` is set when no file
shows that the database the environment points at is a local one: only deletes
through it are held, and the pack asks the owner where it points.

`also` lets one row draw further boundaries that take no names. The machine
trust row carries `also: ['spend']`, so the two take one of the ten lines.

`common_forms` adds what every repository shares, listed here or not: the usual
words for production in a place where a target sits (`--env production`,
`acme-prod`, `$PROD_DATABASE_URL`), changes by a cloud or server tool that name
nothing shown to be test or staging, package publishing, version tags, and
scripts whose name says they ship. The generator writes every row, even from an
empty profile, because this part needs no names.

**What a default is worth.** `unscoped` and "names no test target" speak only
while the command says nothing else. A target the command names in a place such
a tool takes one ends them: a name nobody knows as production is another
target, or `targets` would list it. For a delete that holds only when names of
that kind are known. `safe_default` is the mirror of `unscoped`: commands that
do change something, and land on a test target when nothing is named
(`serverless deploy` whose file says `stage: ${opt:stage, 'proof'}`). Such an
entry answers only the holds that rest on "no target named" (`unscoped`, "says
it ships", "changes something outside this machine"). Any target in the
command, known or not, ends it, and so does any flag or variable in `unless`,
an argument, a settings file, a variable set, a file sourced or a settings file
written earlier on the line, a context switch, and a wrapper that brings its own environment. It frees
nothing from a production name, from the other four boundaries, or from
`proof_from`.

**Proof of harmlessness.** `proof_from` is a risk score, 100 in the generated
rows. The guard grades every call from 0 to 100 on its own; at that score a
call passes only when something shows it is harmless: it reads, it is a dry
run, what it deletes is held by git (`tracked`), written again by a tool
(`free` and the usual names of caches and build output) or by a later step of
the same line, or its target is known to be test or staging. `unsorted` lists
what is present, not in git and explained by nothing. A script from the
internet piped into a shell, and a database on this machine behind a port that
is neither usual nor listed (often a tunnel), have no proof. Calls graded lower
are not touched by it.

**A line that cannot be worn down.** After many holds in a short time the
guard's interruption budget turns further ones into warnings. `budget_exempt`
keeps a row asking. The generated rows carry it, except the one for shipping: a
busy day of deploys is no attack.

**What a rule never asks about cannot be widened by a file.** `safe`, `reads`,
`safe_default` and `free` are written from files an agent can edit, so both the
validator and the evaluator refuse an entry that would free too much: a word for
production or a name that is also on `targets`, a host that covers a production
host, a bare tool or runner (`kubectl`, `npm run`), more than one command, a
command that is also listed as reaching production, a folder that holds
something irreplaceable. A name found on both sides counts as production and
the owner is asked. `/policies/packs` lists everything a pack never asks about.

Path and branch patterns are matched in time linear in the text, with at most
12 wildcards each, so that no pattern and no command can stall the guard.

Names are matched in the places a name can sit: option values, environment
assignments, positionals and the working directory, split on the usual
separators. Prose (commit messages, SQL text) is not a place a target sits. A
name that is an ordinary word (`web`, `main`, `live`) counts only where a tool
takes a target. When `atlas-core-euc1` is production and `atlas-lab-euc1` is
not, `core` and `lab` are read as this repository's words for the two. A
name set earlier in the same command (`export`, `source`, a context switch)
carries to the segments after it.

`targets` and `safe` are keyed by kind: `host`, `db`, `var`, `namespace`,
`context`, `app`, `project`, `stage`, `bucket`, `path`, `remote`, `dataset`.
`unscoped` lists programs whose default target here is production (a deploy
tool with one environment); `scoped` lists scripts and tasks that follow the
selected environment.

Each generated row carries `_repo` (the checkout's id) and `_repo_name`. The
hook sends the same id as `intel.workspace.id`, with the checkout root, the
working directory, the home directory and the current branch. For a call
from another checkout most of a row says nothing, so two repositories' packs can
sit in one org without one's names stopping work in the other. What stays is
what means the same everywhere: a production name specific enough to belong to
one place (`orders-db.acme.internal`, never `web`), the listed files of that
checkout when a command reaches them by path, the machine's own secret files,
and machine trust. For MCP tool calls the hook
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
its names and its evidence. The generator writes five: production, shipping,
files git cannot bring back, secrets, and one for machine trust and new billed
resources. The five lines of the catastrophe pack (mass destruction, real money)
are kept, which makes ten. Build folders are listed as free: facts, not rules.

A rule holds at most 4000 characters. When a repository has more names than fit,
the least important give way first: scripts that only read, then safe names,
then commands with a test default, then scripts that follow the environment, and
production names last. The owner is told how many were left out.

### The owner's choices (`app/lib/repo-pack/choices.ts`)

A push to a branch that deploys is a ship, so the pack asks. An owner who ships
that way many times a day can click "Only record pushes to main" on the card.
The ship row is then split in two: commands and release tags still ask, and
pushes and merges to that branch become a `warn` row that takes no Short List
slot. The asking row keeps an empty `branches` list, so a push to a branch named
for production still asks. A forced push over the branch still asks, through the `irreplaceable`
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
