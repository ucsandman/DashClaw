# @dashclaw/cli

Terminal client for [DashClaw](https://dashclaw.io) — approve agent actions and diagnose your instance without leaving the shell.

## Install

```bash
npm install -g @dashclaw/cli
```

The CLI runs on Node 18.13 or newer. `dashclaw up`, which builds and runs the server, needs Node 20.9 or newer. The hooks that `install claude` and `install codex` set up run on Python 3.9 or newer. Without it a smaller checker written in Node guards the calls, and tool output and token use are not recorded.

## Configure

The CLI resolves config in this order:

1. Environment variables (`DASHCLAW_BASE_URL`, `DASHCLAW_API_KEY`, optional `DASHCLAW_AGENT_ID`)
2. Saved config at `~/.dashclaw/config.json` (mode `600`)
3. Interactive prompt (first run)

On first run, if neither env vars nor a saved config are present, the CLI walks you through setup and offers to save the values to `~/.dashclaw/config.json`. Env vars always override saved values.

```bash
# Option A: env vars (one-shot or CI)
export DASHCLAW_BASE_URL="https://your-dashclaw.example.com"
export DASHCLAW_API_KEY="oc_live_..."

# Option B: interactive first run (persists)
dashclaw doctor
# → DashClaw instance URL: ...
# → API key: ********
# → Save to ~/.dashclaw/config.json? [Y/n]

# Later: remove the saved config
dashclaw logout
```

Optionally set `DASHCLAW_AGENT_ID` (defaults to `cli-operator`) for audit attribution.

## Commands

### `dashclaw up`

Install + start a local DashClaw (one command, resumable).

```bash
npx dashclaw up
npx dashclaw up --update            # upgrade an existing install in place
npx dashclaw up --yes               # non-interactive, accept all defaults
npx dashclaw up --no-browser        # print the sign-in link instead of opening the browser
npx dashclaw up --no-demo           # skip the first-run demonstration (see below)
npx dashclaw up --db docker         # force Docker Postgres
npx dashclaw up --db embedded       # force embedded Postgres (~40 MB download)
npx dashclaw up --db url            # bring your own Postgres: asks for a postgresql:// address, or reads DASHCLAW_DATABASE_URL
npx dashclaw up --dir <path>        # install to a custom directory (default: ~/.dashclaw)
npx dashclaw up --port <n>          # bind to a custom port (default: 3000)
npx dashclaw up --source-dir <path> # use a local repo checkout instead of the published tarball
```

Re-running `npx dashclaw up` on an existing install boots the server without re-provisioning. Failures checkpoint and resume from where they stopped.

**The first caught action.** Once the server is healthy, `up` sends one simulated tool call (`git push --force origin main`) through the real guard. Nothing is executed. The default policy pack holds a force-push over main, so the Approvals inbox has something to answer straight away, and `up` ends by saying what was caught and where to approve or deny it (`http://localhost:<port>/approvals`). The record names itself: the agent is `dashclaw-up-demo`, shown as "dashclaw up (first-run demonstration)", and the recorded request carries the note "First-run demonstration from dashclaw up. Simulated, nothing is pushed." While `up` keeps running it follows the demonstration: when you answer in the browser the terminal says so, and an approval is closed as cancelled with the reason "Nothing was run", so the ledger never shows a command that did not happen. It is sent once per install, is skipped when the instance has no policies, never stops `up` if it fails, and `--no-demo` turns it off.

**Ports.** The server port is settled before anything is written with it. If the default port (or the one saved by an earlier run) is in use by another program, `up` moves to the next free port, says so, and uses that port in every link it prints and in the hook endpoint. An explicit `--port <n>` is never moved: if it is taken, `up` stops and tells you. If the server process exits before it becomes healthy, `up` stops at once and shows the last lines the server printed.

During `--update`, the CLI verifies that the recorded PID is the DashClaw server for the recorded port and version before stopping it. It then starts the rebuilt app and waits until `/api/health` reports the target version. If the update fails after the previous server stops, the error and `~/.dashclaw/instance.json` show the exact manual rollback command; the CLI does not claim that the previous version restarted automatically.

Postgres prefers host port 5433; when something else already holds it, provisioning scans forward to the first free port and says so (an existing `dashclaw-pg` container keeps whatever port it was created with — data lives in the `dashclaw_pgdata` volume and survives container recreation).

### `dashclaw down`

Stop the local server and the database `up` started for it (the Docker container, or the embedded Postgres when it runs detached). The server and every process it started are stopped together: asked to exit first, then ended if still there after five seconds. A recorded process id that no longer belongs to the DashClaw server is left alone.

```bash
npx dashclaw down
```

### `dashclaw import <bundle.json>`

Load a workspace carry-out bundle — the file **Export workspace** downloads on a trial's `/connect` card (or `GET /api/workspace/export` on any instance) — into the configured instance. Policies, guard decisions, action records, open loops, assumptions, and agent identities carry over; API keys, OAuth tokens, and secret values never ride a bundle. Idempotent: re-running skips rows that already exist.

Imported rows are history, so nothing in a bundle can be approved on the new instance. A request that was still waiting for approval arrives as `expired`; if the action is still wanted, have the agent ask again. Containment that nobody had promoted or discarded is dropped, because the staged branch stays on the old machine. A `created_by` starting with `system:` is cleared, since those names belong to the server.

Some policies are not imported, and the command names each one with the reason. An allow rule has to be one this instance would let you create, so scoped permissions, learned precedents and rules that name no target stay behind. Grant those again on the new instance. A webhook policy needs a URL this instance accepts, including `WEBHOOK_ALLOWED_DOMAINS` when that is set: add the domain and run the import again. Policies that only tighten always come across.

```bash
DASHCLAW_BASE_URL=http://localhost:3000 DASHCLAW_API_KEY=oc_live_... \
  dashclaw import dashclaw-workspace-*.json
```

### `dashclaw approvals`

Interactive inbox for all pending approval requests. Use arrow keys to navigate, `A` to approve, `D` to deny, `O` to open the replay link, `Q` to quit.

### `dashclaw approve <actionId>`

Approve a single action by ID.

```bash
dashclaw approve act_01h... --reason "Verified change window"
```

### `dashclaw deny <actionId>`

Deny a single action by ID.

```bash
dashclaw deny act_01h... --reason "Outside change window"
```

### `dashclaw halt`

The org kill switch, from the terminal. Requires an admin API key.

```bash
dashclaw halt on --reason "runaway deploy loop"   # every guard evaluation for the org returns block
dashclaw halt status                              # who halted, why, since when
dashclaw halt off                                 # resume normal guard evaluation
```

The halt is absolute at the decision layer (propagates across instances in ~3 s); whether a blocked action is mechanically stopped depends on the surface — see `docs/architecture/enforcement-boundary.md` in the repo.

### `dashclaw backfill`

Reconciles the actions that ran while the guard was unreachable.

When the guard cannot be reached, the hooks write each ungoverned action to `~/.dashclaw/orphan-actions.jsonl` and tell you it is "logged for backfill on guard recovery". This is the command that makes good on that: it reads the file, posts each record to the instance, and closes the audit gap.

```bash
dashclaw backfill                       # reconcile ~/.dashclaw/orphan-actions.jsonl
dashclaw backfill --file ./orphans.jsonl  # reconcile a specific file
```

It is safe to re-run. Each record carries a stable idempotency key derived from its own content, so a record that already landed is reported as `already recorded` rather than duplicated. Only lines that actually posted are removed — malformed records and failed posts stay in the file for the next run, and the rewrite is write-then-rename so a crash mid-write cannot truncate the file and lose records that never made it. The summary reports found / posted / replayed / skipped / failed / remaining, and the command exits non-zero whenever anything is left in the file — failed or skipped — so a scripted recovery cannot mistake a partial reconciliation for a complete one.

The file lives on the machine the agent ran on, which is why this is a terminal command and not a dashboard button — nothing server-side can reach it.

### `dashclaw contained list|diff|apply`

Terminal client for Containment Verdicts (RFC 2026-07-06): an agent's provably file-scoped change is staged in an isolated git worktree instead of applied directly, and an operator reviews the diff before it merges.

```bash
dashclaw contained list                # actions awaiting an operator's promote/discard verdict
dashclaw contained diff act_01h...     # print the captured patch for one contained action
dashclaw contained apply act_01h...    # after promoting in the dashboard: run the governed merge
```

`apply` refuses to run unless the action's `containment_status` is `promoted` (the dashboard's verdict is the only source of truth), then re-presents the exact promotion act (`git merge --no-ff <containment_ref>`) to `guard()` so it resolves against the operator's grant. `allow` runs the merge and cleans up the worktree/branch; `require_approval` means promote from the dashboard first (or re-promote if the 15-minute grant window lapsed); a merge conflict surfaces git's raw output and exits 1 — resolve manually and commit, or re-promote for a fresh grant.

### `dashclaw install claude`

Provision DashClaw governance into Claude Code without cloning the repo.

```bash
dashclaw install claude                          # prompts for endpoint + API key
dashclaw install claude --endpoint <url> --key <oc_live_...>
dashclaw install claude --trial                  # browser signup on hosted.dashclaw.io, paste the key
```

Flow: preflight (`/api/health` + an authenticated read — nothing is written until it passes), hooks downloaded from your instance's `/downloads/dashclaw-claude-code-hooks.zip` (or copied from a repo checkout), `python3`/`python` resolved automatically, managed hook entries merged into `~/.claude/settings.json`, or into the folder `CLAUDE_CONFIG_DIR` names (`.dashclaw-bak` backup, replace-on-reinstall), credentials written to `~/.dashclaw/claude-hooks/.env` (mode 600 — no secret lands in settings.json). Fresh installs start in **enforce mode** (pass `--observe` to log without holding); a re-install keeps the mode already in that `.env`. On a machine without Python 3.9 or newer the entries run through node instead (`run_hook.cjs`), and switch to Python by themselves once it is installed. `--trial` defaults to the public trial at `https://hosted.dashclaw.io`; point it at your own hosted instance with `--endpoint <url>` (or `DASHCLAW_HOSTED_URL`).

### `dashclaw doctor`

Diagnose your DashClaw instance **and this machine**. Remote checks cover database, configuration, auth, deployment, SDK reachability, governance, and data hygiene; local checks cover what the server can't see — a stale compiled `mcp-server/lib`, `.gitattributes` drift, a local DB schema behind code, a disabled OpenClaw runtime plugin, a stale global CLI shim, broken Claude hook installs, and leaked machine-scope `DASHCLAW_*` env vars.

```bash
dashclaw doctor                          # report-only (DEFAULT — applies nothing)
dashclaw doctor --fix                    # apply safe auto-fixes, re-check, report what changed
dashclaw doctor --json                   # JSON output for CI/scripts (includes local checks)
dashclaw doctor --category database,config   # filter remote checks
dashclaw doctor --repo /path/to/dashclaw     # point repo checks at a checkout
dashclaw doctor --no-fix                 # accepted no-op alias (report-only is the default)
```

> **Changed in 0.4.0:** `dashclaw doctor` no longer applies remote auto-fixes by default — it reports and prints would-fix entries. Pass `--fix` to apply. Exit codes are unchanged (0 healthy, 1 otherwise).

Detect-only classes are never auto-fixed: leaked machine env vars (removal instructions printed) and OpenClaw gateway configs (remediation text printed). The `.gitattributes` restore runs only when the diff is provably line-ending/whitespace-only. Remote fixes go through `POST /api/doctor/fix`; fixes that need server filesystem access remain self-hoster territory via `npm run doctor` (also report-only by default now, same `--fix` opt-in).

### `dashclaw install codex`

Provision DashClaw governance into the Codex CLI: installs the governance hooks, merges them into `config.toml`, writes an AGENTS.md governance block into the target project, and (optionally) wires Codex's notify config. No clone is needed: the hooks are downloaded from your instance (or copied from a repo checkout), the MCP server runs through `npx @dashclaw/mcp-server`, and the URL and key are written to the `.env` beside the hooks and to the MCP server's `env` table (both files mode 600). Needs Codex CLI 0.142+; without Python 3.9 or newer the hooks run through node. The installer stops before writing anything when the credentials are missing.

```bash
dashclaw install codex --endpoint <url> --key <oc_live_...>   # or DASHCLAW_BASE_URL / DASHCLAW_API_KEY / saved config
dashclaw install codex --observe                 # log without holding (fresh installs default to enforce)
dashclaw install codex --project <path>          # default: current directory
dashclaw install codex --approval-policy on-request
dashclaw install codex --include-notify          # also wire notify → dashclaw codex notify
dashclaw install codex --codex-bin <path>        # codex binary for the trust step (default: auto-detect)
dashclaw install codex --no-trust-hooks          # skip the hook-trust step
```

The install ends with a **hook-trust step**: codex-cli 0.142+ silently skips hooks it has not been told to trust — no prompt, no log line, the hook just never fires — so an untrusted install looks governed but enforces nothing. The installer spawns `codex app-server`, reads each hook's trust hash via `hooks/list`, writes the matching `[hooks.state]` entries into `config.toml`, and re-lists to verify every hook reports `trusted`. Binary auto-detection checks `--codex-bin`, OpenClaw's vendored codex copies, then `PATH`, and uses the newest hook-capable (≥ 0.142) binary it finds. If none exists, or trust fails, the files are left in place and the command says what to do and exits `1`.

### `dashclaw install openclaw`

Provision DashClaw governance into an OpenClaw agent: installs the `dashclaw-governance` OpenClaw plugin, writes the API key to the `.env` beside `openclaw.json` (or into `openclaw.json` with `--write-config`), patches the agent's identity/URL into `openclaw.json` via `openclaw config patch --stdin`, enables the plugin, and merges a governance protocol block into the resolved workspace's `AGENTS.md` (migrating a pre-existing codex-authored block if found, with a `.dashclaw-bak` backup).

```bash
dashclaw install openclaw                        # uses the resolved DASHCLAW_BASE_URL / DASHCLAW_API_KEY
dashclaw install openclaw --agent-id forge-1      # ledger identity (default: openclaw)
dashclaw install openclaw --base-url https://...  # instance URL (or DASHCLAW_BASE_URL / saved config)
dashclaw install openclaw --api-key oc_live_...   # explicit key (or DASHCLAW_API_KEY / saved config / .env)
dashclaw install openclaw --write-config          # store the key in openclaw.json instead of .env
dashclaw install openclaw --openclaw-bin <path>   # openclaw executable, if not on PATH
dashclaw install openclaw --workspace <path>      # override the workspace resolved from config
dashclaw install openclaw --plugin-version <v>    # MINIMUM plugin version (default: run `dashclaw install --help`)
dashclaw install openclaw --no-verify             # skip the post-install config validate + plugins doctor check
```

**Write order is load-bearing.** The API key lands in `.env` **first**, before the config patch and before the plugin is enabled. It is inert there until a plugin exists to read it and the write is idempotent, so writing it early costs nothing — while writing it last leaves a window where an EPERM, or a Ctrl-C during the seconds those subprocesses take, brings the plugin up live with `failClosed` and no key anywhere, and it then refuses every tool call. It also has to precede the *patch*, not just the enable: on the migration path the patch is what deletes the plaintext key from `openclaw.json`.

The config write then lands **before** the plugin is enabled, and the payload goes over **stdin**, not argv. Both are load-bearing: `openclaw config patch` accepts no positional argument, so an argv payload fails on every platform — and behind an already-successful `plugins enable` that failure left a live plugin with `failClosed` and no URL, i.e. an agent that refuses every tool call. stdin also keeps the API key out of the process table and out of any error message.

`openclaw.json` is backed up to `.dashclaw-bak` before the patch, and any plaintext `dashclawApiKey` is emptied out of the copy — a byte-for-byte backup of a config holding the key would just move the secret to a second file, which is the opposite of what the migration is for. The backup path is printed on success and named in the error if the patch or the enable fails.

The API key is resolved in this order: `--api-key`, then `DASHCLAW_API_KEY` / saved config, then `DASHCLAW_API_KEY` in the profile's `.env`, then a plaintext `dashclawApiKey` left in `openclaw.json` — that last one is rewritten to `.env` and deleted from the config, so a re-install migrates a plaintext key out rather than preserving it. Paths follow `openclaw --profile`: the `.env` is resolved from the directory of whatever `openclaw config file` reports, never a hardcoded `~/.openclaw`.

Re-running is the documented remedy for a broken agent, so the plugin install is **skipped when an equal-or-newer version is already installed** rather than pinning a newer plugin back down to the default version. That makes `--plugin-version` a **minimum, not a pin**: it will install *up* to the version you name and never downgrade past it.

On a profile that was never onboarded, `AGENTS.md` goes to OpenClaw's default workspace. The plugin is installed as `npm:@dashclaw/openclaw-plugin`, because OpenClaw 2026.11 and later look a plain package name up in ClawHub only. OpenClaw 2026.9 and later need three extra things: it asks a person to approve an npm package and its declared capabilities (the installer never passes `--force` or `--accept-capabilities` for you: in a terminal you answer OpenClaw's own questions, and without one it prints the commands to run and exits `1`), it installs the downloaded tarball when the install from npm fails with "no valid plugin manifest", and it sets `plugins.entries.dashclaw-governance.hooks.timeoutMs`, without which the gateway never loads the plugin. OpenClaw withholds conversation access from the plugin by default, so token cost is not recorded until you set `hooks.allowConversationAccess`.

Unlike `install claude`/`install codex`, the target agent calls no DashClaw tools itself — the plugin intercepts every tool call automatically, so guard/record/session-start are already satisfied. The install ends with a verification step (`openclaw config validate`, `openclaw plugins doctor`, and a read-back of `plugins.entries.dashclaw-governance.enabled`, skippable with `--no-verify`): the install still completes and files are written even if verification fails, but the command exits `1` and prints what to check, because an install that looks done while governance silently isn't enforcing is the one failure mode this feature exists to prevent. The enabled flag is read back rather than inferred from `plugins enable` exiting 0.

### `dashclaw codex notify '<json>'`

Records a Codex turn-complete event as a DashClaw action record. Called by Codex's notify config (wired by `install codex --include-notify`); always exits 0 so Codex never sees an error from the spawn.

Accepts `--agent-id <id>` in the argv prefix (Codex appends the JSON payload after it). argv identity beats the machine-ambient `DASHCLAW_AGENT_ID`, so turns are never mis-attributed on a machine shared by several harnesses. Both notify payload key styles are understood: snake_case (current Codex CLIs) and kebab-case (the 0.13x line).

**OpenClaw embedded-codex bridge.** OpenClaw's `codex` agent runtime spawns a vendored `codex app-server` with `CODEX_HOME=<agent-dir>/codex-home` — native tool calls there never cross the OpenClaw plugin hook bus, and the vendored 0.13x binary does not execute `hooks.json`/config hooks, so that lane is invisible to both the OpenClaw governance plugin and the Codex hook pack. The bridge is this notify target: add to `~/.openclaw/agents/<agent>/agent/codex-home/config.toml` (top of file, before any `[table]`):

```toml
notify = ["node", '<path-to>/cli/bin/dashclaw.js', "codex", "notify", "--agent-id", "<your-agent-id>"]
```

Credentials resolve from the gateway environment (`DASHCLAW_URL`/`DASHCLAW_BASE_URL` + `DASHCLAW_API_KEY`). Each embedded-codex turn then lands in the decisions ledger as one `agent_turn` action (`metadata.source: codex-notify`). This is recording, not enforcement — full guard hooks become available when OpenClaw's vendored codex reaches ≥ 0.142.

### `dashclaw logout`

Remove the saved config at `~/.dashclaw/config.json`.

### `dashclaw version`

Print the CLI version (`--version` / `-v` also work).

### `dashclaw help`

Show all commands and flags.

## Exit codes

- `0` — healthy
- `1` — warnings present, failures, or the instance was unreachable

## License

MIT.
