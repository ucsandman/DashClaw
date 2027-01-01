# Install farm

The farm answers one question with numbers: when a stranger runs the README
command on a machine that has never seen DashClaw, do they get a first caught
action, and how long does it take?

Two moments answer it. Both are timed from the start of the entry command.

* Simulated catch, `t_demo_hold`: `dashclaw up` ends by firing one simulated
  risky command, and that command is now waiting for approval on the server. No
  agent is wired yet. This is the first thing a stranger sees held.
* Caught by the agent's own hook, `t_first_catch`: the hook that was installed
  for the stranger's own agent held a call. This is the stronger claim.

They are two separate columns in every table. They are never added up, because
the first can work on a machine where no agent is governed at all.

The goal is 90% of fresh runs with a median under 60 seconds, judged for each of
the two on its own.

It is a maintainer instrument, like the drills in `scripts/drills/`. It has no
UI and no npm dependencies. The drills each check one path by hand. The farm
walks a matrix of machines, users, entry commands and agents, in parallel, and
it can install a tree that is not released yet.

## What a cell is

A cell is one fresh machine walking one install path:

| dimension | values |
| --- | --- |
| machine | a clean Docker image (Node 20, 22, 24, 26 on Debian slim; Debian with python3, git and unzip; Node with npm 12; Alpine; Ubuntu, Fedora, Arch, Amazon Linux, Rocky and openSUSE with only Node added, which `run.mjs` builds itself), or a GitHub runner (Linux, macOS, Windows, on x64 and ARM) |
| user | root, or a normal user |
| Docker | absent, or installed with no daemon running |
| network | direct, or behind a forward proxy on a network with no route out |
| shell | `/bin/sh`; on Windows `cmd.exe`, Windows PowerShell 5.1 or PowerShell 7, each with its factory execution policy |
| entry | `bare`: `npx --yes dashclaw up --yes --no-browser`. `scoped`: `npx --yes @dashclaw/cli up --yes --no-browser`. `global`: `npm i -g @dashclaw/cli`, then `dashclaw up --yes --no-browser`. `pnpm`, `yarn` and `bunx`: the same through another package manager |
| agent | claude, codex, hermes, openclaw; `agent@version` pins an older release |
| condition | one thing about the machine that no image has, such as a taken port, almost no shared memory, a strict umask or another project's settings in the shell. The list is `CONDITIONS` in `matrix.mjs` |
| source | `published` (npm and the latest release), or `candidate` (this working tree) |
| app form | `prebuilt`, `source` or `release`, see below |

A candidate run installs the app in one of two forms, chosen with `--app`:

* `prebuilt` (the default): the server bundle that `scripts/prebuilt/build.mjs`
  makes. It is already installed and built, so `up` skips `npm ci` and
  `next build`. This is what a user gets once a release carries the bundle.
* `source`: the source tarball. The machine runs `npm ci` and `next build`.
  This is what a user gets when a release has no bundle or the bundle does not
  fit the machine.

`release` means the CLI fetched the app from the real GitHub release by itself.
A published run is always that, and so are the proxy cells of a candidate run.
The forms are reported in separate tables and never mixed in one number. Each
result records the form the cell asked for (`app_requested`) and the form that
was found on disk afterwards (`app_served`).

`cell-driver.mjs` runs on the machine and plays the stranger:

1. Start the clock and run the literal entry command through the platform shell.
2. Poll `/api/health` until it answers 200. That is `t_health`.
3. Read the minted key from `~/.dashclaw/instance.json`.
4. Ask `GET /api/actions?status=pending_approval` until it lists the
   demonstration that `up` fires by itself. That is `t_demo_hold`. What `up`
   prints about the demonstration is kept as evidence and never counts. If the
   command has exited by now the cell fails at stage `entry` with its exit code,
   because `up` stays in the foreground for as long as its server runs.
5. Install the agent integration with its documented command. Claude Code is
   wired by `up --yes` itself, so nothing more is typed for it.
6. Remember every action that is pending at this moment. Read the hook command
   line out of the config file the installer wrote
   (`~/.claude/settings.json`, `$CODEX_HOME/config.toml`,
   `$HERMES_HOME/config.yaml`) and pipe one recorded tool call to it:
   `git push --force origin main`.
7. Require both halves of a catch: the stop signal of that harness (exit code 2
   with a reason for Claude Code and Codex, `{"decision":"block"}` on stdout
   for Hermes) and a new pending approval for the call at
   `GET /api/actions?status=pending_approval`. That moment is `t_first_catch`.
8. Run `dashclaw down` and list any server or Postgres process left behind.

A run that installs the real release also fails when the app was built from
source although the CLI can use the release's server bundle (stage `app_form`).
`up` works either way, only minutes slower, so a catch alone would hide it.

A stop signal alone is not a pass. The hooks fail closed, so a hook that cannot
reach the server also stops the call. Only the pending approval proves the
action was caught and is waiting for a human.

The demonstration is the same command the driver replays, so it could pass for
a catch by the hook. Two rules prevent that. A row that was pending before the
replay never counts, and neither does a row whose agent id is
`dashclaw-up-demo` or `dashclaw-demo`, the two ids the demonstration uses.

A CLI that was published before the demonstration existed cannot show it. The
driver looks inside the installed CLI package to know. In that case the
simulated catch is reported as "not available", which is neither a pass nor a
failure.

The server holds the demonstration whatever the rules on the instance say, and
`up` tells the user which it was. `demo.held_by` records it: `policy` means the
instance's own rules held the command, `demo` means they would have let it
through, `blocked` means they would have stopped it without asking.

No real model and no agent login is used. The tool call is a recorded payload,
sent through the installed hook the way the harness sends it. Three limits
follow from that, and every result says so:

* Codex skips a hook it has not been told to trust. A Codex cell therefore
  installs the real `codex` binary from npm first (no login needed), and fails
  at stage `agent_trust` when the installer could not trust the hook.
* Codex and Hermes hooks read the server address and key from the environment.
  The driver first replays with nothing exported, then with the two documented
  exports. `hook.needs_manual_exports` records which one caught the call.
* OpenClaw is a plugin inside the gateway, with no command to pipe a payload to.
  Its cell works differently, see the next section. No agent turn runs in the
  gateway, because that needs a model login.

### OpenClaw

The cell runs the real installer against the real `openclaw` binary, then does
three things in this order:

1. **Approve by hand.** OpenClaw wants a person to approve a plugin that does not
   come from ClawHub. Without a terminal the installer cannot ask, so it exits 1
   and prints two commands for that person. The machine is thrown away and the
   package is ours, so the driver types exactly those two commands and then runs
   the installer again. It accepts only those two shapes, for our own package,
   and lists the step under `deviations`. The time a person needs to read and
   decide is not in the timing.
2. **Start the gateway.** The driver runs `openclaw gateway run` and reads the
   plugins from the line the gateway prints once it listens. Our plugin must be
   in it, or the cell fails at stage `gateway`. `openclaw plugins list` is
   recorded beside it and decides nothing: OpenClaw 2026.9.2 answers "loaded"
   there even when its gateway leaves the plugin out. If the gateway does not
   start at all, nobody can tell, and the cell is `blocked`.
3. **Call the handler.** The plugin is loaded from the folder OpenClaw installed
   it to, never from this repository. It gets the config and the `.env` that the
   installer wrote. A small stand-in for the plugin API collects its handlers,
   and `before_tool_call` receives the event the gateway sends for `exec`. The
   one value the driver changes is `approvalWaitMs`, one second instead of a
   minute, as `DASHCLAW_APPROVAL_TIMEOUT=0` does for the hooks.

It passes only when the handler returns a block and a new pending approval is on
the server, the same rule as for the other agents. `t_first_catch` includes the
install, the approval commands and the start of the gateway. A candidate run
installs the plugin of this tree, a published run the newest one on npm.

Each run ends with one line, `FARM_RESULT <json>`: cell id, os, node, user,
entry, agent, source, app form, pass, blocked, failed_stage, t_health,
t_demo_hold, t_first_catch, orphans, the machine load, a timeline of the entry
command, and short log tails on failure. `pass` is about the hook catch. The
simulated catch has its own `demo.status`: `held`, `missing`, `not_available` or
`not_run`. API keys, passwords and sign in links are masked.

## Run it

Everything below runs from the repository root. Docker is needed for the
container matrix.

```bash
# The whole Linux matrix against this working tree with the prebuilt app, two
# cells at a time. The bundle is built first, which takes about a minute.
node scripts/farm/run.mjs --source candidate --app prebuilt --parallel 2

# The same with the source app.
node scripts/farm/run.mjs --source candidate --app source --parallel 2

# The baseline cells against what is published today.
node scripts/farm/run.mjs --source published --cells tag=baseline

# One cell, or a slice. Filters are ids, substrings, or key=value pairs.
node scripts/farm/run.mjs --cells lx-n22f-user-nodocker-bare-claude
node scripts/farm/run.mjs --cells agent=codex
node scripts/farm/run.mjs --cells entry=bare+user=root

# The product timing: the timing cells, one at a time. Each cell waits until
# the load average is below 2 before it starts.
node scripts/farm/run.mjs --source candidate --app prebuilt --cells tag=timing --serial --max-load 2

# A fixed commit instead of the working tree. Pack it once, then reuse the pack.
git worktree add --detach /tmp/dashclaw-base <commit>
node scripts/farm/pack.mjs --tree /tmp/dashclaw-base --out /tmp/farm-pack --app prebuilt
node scripts/farm/run.mjs --source candidate --app prebuilt --pack /tmp/farm-pack

# See the matrix without running anything.
node scripts/farm/run.mjs --list

# One cell directly on this machine (a VM, a GitHub runner). It installs into
# the real home directory, so use a throwaway machine.
node scripts/farm/run.mjs --host --path bare-claude --source candidate
```

Results land in `scripts/farm/results/` (ignored by git), or in `--out <dir>`:

* `results-<run>.json`: every result of that run.
* `logs/<run>/`: the driver output of each cell and the registry log.
* `latest.json` and `latest.md`: the summary of that run.

Combine several runs into one summary:

```bash
node scripts/farm/summarize.mjs <results file or directory>... --out <dir>
```

`--parallel` sets how many containers run at once. With the source app each
cell runs `npm ci` and `next build`, about two CPU minutes, so more cells than
cores inflates every timing. Each result records the load average at its start
and end and how many cells ran at once.

A time counts as a product timing in two cases only. Either the cell had a
GitHub runner to itself, or it ran alone (`--serial`) on a machine whose load
average at its start was below 2. `--max-load 2` makes the runner wait for that,
for at most ten minutes. Every other time is marked "under load" wherever it
appears, and is never judged against the goal. Use a parallel run to find
failures and the workflow to measure time.

The exit code is 0 when no cell failed and 1 when one did. A missing simulated
catch is a failure, even when the hook caught its call. So is a Windows script
policy that does not behave as the README says. Blocked cells and infrastructure
failures do not fail a run. `--no-fail` always exits 0.

## On GitHub

`.github/workflows/farm.yml` runs one cell on each of 16 machines: four on
Linux, four on macOS, eight on Windows. One job packs the CLI and builds the
prebuilt bundle, and every cell installs those same files. The last job writes
the pass table into the summary of the run and keeps the result files as
artifacts. If a machine reports nothing, the table says how many did not.

The `published` job is different: it packs nothing. It types the README command
in an empty container, on Linux, on macOS and on Windows, and gets the CLI from
npm and the app from the GitHub release over the runner's own connection. It
also runs by itself each time a release gets its server bundle. A fix turns it
green only once it is released.

A red cell means that a documented install path did not reach the catch on that
machine. It does not mean that the workflow is broken.

It runs on a push that changes the farm, and by hand. A run by hand can choose
the source app instead of the prebuilt one. GitHub offers the button only once
the workflow is on the default branch.

## How the numbers are computed

`summarize.mjs` writes the same definitions into `latest.md`:

* A run is one execution of one cell. Repeats are separate runs.
* simulated catch rate = runs with a simulated catch / runs where the installed
  CLI has the demonstration.
* own hook rate = pass / (pass + fail + blocked).
* own hook rate (drivable) = pass / (pass + fail).
* Medians are taken over the runs that reached that moment, in seconds from the
  start of the first user command. For `global` that command is `npm i -g`.
* An infrastructure failure (the cell ended with no verdict, for example
  because the Docker daemon restarted, or the driver itself broke) is rerun once
  and left out of every rate.
* The goal is at least 90% of runs and a median of at most 60 seconds over the
  times that count, judged per kind of install and separately for each of the
  two catches. With no time that counts the timing half reads "not measured".
* "App installed" is the version the running server reported. For a published
  run the summary also shows the latest GitHub release and the version of this
  tree, so an installer that picks an old release is visible on its own.

## How a candidate gets onto a fresh machine

A fresh machine must run the literal README command, so the command cannot
carry a path to a local tarball. Instead the machine's npm is pointed at a
local registry:

* `pack.mjs` turns the tree into what a release would tag, with every derived
  file and real version numbers, in a throwaway worktree. From that it packs
  `cli/`, `sdk/`, the OpenClaw plugin and the app. With `--app prebuilt` it also
  builds the server bundle. Nothing is written to the checkout.
* `registry.mjs` serves `dashclaw`, `@dashclaw/cli` and
  `@dashclaw/openclaw-plugin` as the upstream packument merged with the
  candidate, with `latest` on the candidate. Every other
  request passes through to the real registry. It also serves the app source and
  the bundle.
* The driver sets `npm_config_registry`, `DASHCLAW_APP_TARBALL` and
  `DASHCLAW_APP_VERSION` for the commands it runs. Each result lists these
  under `env_overrides`. A published run sets none of them.

`DASHCLAW_APP_TARBALL` replaces the download from GitHub. Two things are
therefore not covered by a candidate cell: the time to download the app over the
internet, and the search for the bundle on the release with its checksum check
(`fetchPrebuiltApp` in `cli/lib/up/prebuilt.js`). Once a release carries a
bundle, a published run covers both.

Containers run on Docker's bridge network, one network namespace each, so every
cell has its own port 3000 and its own Postgres port. On a machine whose only
route out is a proxy on loopback, `run.mjs` relays the bridge address to that
proxy and mounts the host CA bundle, so containers use the network exactly as
host processes do.

## Special conditions

**Behind a company proxy** (`net=proxy` cells, ids ending in `-proxy`). The
cell runs on a Docker network created with `--internal`, which has no route
out. `forward-proxy.mjs` listens on that network's gateway address and the cell
gets `HTTP_PROXY` and `HTTPS_PROXY` in upper and lower case, like a laptop on a
corporate network, with this machine in `NO_PROXY`. npm honours the variables
and works. Code that opens its own connections does not, and fails with a DNS
error, unless it restarts itself with Node's proxy support as the CLI does. In a
candidate run these cells take the CLI from the farm registry but download the
app from the real GitHub release, because the point is to exercise the CLI's own
downloads. They are reported in a table of their own. The network is named
`farm-proxy-net`, or whatever `FARM_PROXY_NETWORK` says. It is created when
missing and never removed. `FARM_PROXY_URL` names a forward proxy that already
listens there, and then the farm does not start one.

When the machine that runs the farm can only reach the internet through a proxy
of its own, the direct cells get that proxy and `NODE_USE_ENV_PROXY=1`, so they
behave like a machine with a plain connection. The proxy cells never get that
switch.

**Windows shells** (`--shell cmd|powershell|pwsh`, host cells only). A new
Windows 11 machine opens Windows PowerShell 5.1 with execution policy
Restricted. There `npx` resolves to `npx.ps1`, which the policy refuses.
GitHub's Windows runners relax the policy, so the `powershell` cell starts every
command the stranger types through
`powershell.exe -NoProfile -ExecutionPolicy Restricted -Command "<command>"`.
The README tells this user to type `npx.cmd`, so the cell types that. Before the
clock starts it checks both halves of the README's sentence, that `npx` is
refused and that `npx.cmd` works, and records them as `policy_check`. The
summary has a table for it. The `pwsh` cell is PowerShell 7 with its own factory
policy (RemoteSigned), where `npx` runs. The `cmd` cell uses
`cmd.exe /d /s /c`, where `npx` resolves to `npx.cmd`.

The hook is not replayed through any of these. It runs in the shell its harness
uses. For Claude Code on Windows that is Git Bash, or PowerShell where Git Bash
is missing.

**No Python** (`--hide python`, host cells only). Runners ship Python. This
flag drops the PATH directories that hold a Python for the whole cell, which
is how a new Windows machine looks to the hook installer. It only works where
Python has a directory of its own (the Windows installers, the GitHub tool
cache). Where it cannot be hidden the cell reports `blocked`. On Linux the
slim images are the machines without Python.

## When the farm finds a failure

A failure found by the farm, or reported from the field, becomes a permanent
cell:

1. Reproduce it with the smallest cell that shows it. Add a line to
   `COVERING_SET` in `matrix.mjs`. If the machine condition is new (a missing
   tool, another distribution, a different user setup), add an image key to
   `IMAGES`, or a mount in `run.mjs` next to the Docker and Python ones.
   Conditions are built from images, mounts and users, never by installing
   packages inside the cell.
2. Run the new cell against `--source published` and keep the red result as
   the baseline.
3. Fix the product. Run the cell against `--source candidate` until it is
   green, then run the whole matrix once to check nothing else moved.
4. Leave the cell in the matrix. Never rename a cell id: results are compared
   across runs by id.

If the driver itself was wrong (it judged a healthy install as failed, or the
reverse), fix the driver and say so in the commit. Never loosen the definition
of a pass, and never raise a timeout, to turn a cell green.

## Files

| file | role |
| --- | --- |
| `matrix.mjs` | the cells |
| `run.mjs` | runs cells in containers, or one cell on this machine with `--host` |
| `cell-driver.mjs` | the one file that runs on the fresh machine |
| `pack.mjs` | packs the candidate tarballs |
| `registry.mjs` | the local npm registry that serves them |
| `forward-proxy.mjs` | the CONNECT proxy for the `net=proxy` cells |
| `summarize.mjs` | rates, medians and tables |
| `.github/workflows/farm.yml` | the same driver on GitHub's Linux, macOS and Windows runners |

## Known limits

* GitHub runners are developer images, not factory-fresh machines. Python, Git,
  build tools and (on Linux) a running Docker are preinstalled there, and
  PowerShell script execution is allowed. The PowerShell cells and the cell
  without Python put two of those conditions back. The rest is not covered.
* There is no factory-fresh macOS or Windows machine in the farm. The Windows
  Sandbox drill (`npm run drill:fresh-windows`) remains the instrument for that.
* The documented Hermes installer for Windows is a `.ps1` file. The farm runs it
  in PowerShell 7. The factory policy of Windows PowerShell 5.1 should refuse it,
  and no cell checks that.
* Codex and Hermes are assumed to start a hook command the way the platform
  shell does (`cmd.exe` on Windows).
* The demonstration proves the guard and the approval inbox. It does not prove
  that any agent is wired. Only `t_first_catch` proves that.
