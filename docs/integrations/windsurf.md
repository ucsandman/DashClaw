# Governing Windsurf (Devin Desktop and Devin CLI)

Windsurf is now Devin Desktop, and its agent also ships as the Devin CLI. The installer adds a `PreToolUse` hook that runs before every tool call. If policy blocks the call, the program cancels it and tells the agent why. A call that needs approval waits until you decide, then runs once or is cancelled. The evidence comes from the Devin CLI, not the desktop app.

This is a hook inside the agent, so it holds only as far as the agent honors it. Which program versions were proven to cancel a forbidden call is shown on the `/compatibility` page of your DashClaw instance, and "enforced" means enforced as shown there for the versions listed. See also the [enforcement boundary](../architecture/enforcement-boundary.md) and the web guide at `/guides/windsurf`.

## Requirements

- Devin CLI 3000.17.27 or newer, or a current Devin Desktop (older versions were not tested)
- Python 3.10 or newer on PATH
- A DashClaw instance and an API key, or `--trial` for the hosted trial

## Install

```bash
npm i -g @dashclaw/cli
dashclaw install windsurf
dashclaw install windsurf --endpoint <url> --key <oc_live_...>
dashclaw install windsurf --observe      # first install only: record, never block
dashclaw install windsurf --trial        # no instance yet? use the hosted trial
```

Without `--endpoint` and `--key`, the installer reads `DASHCLAW_BASE_URL` and `DASHCLAW_API_KEY`, then the saved config. `--agent-id <id>` changes the name in the ledger (default `windsurf`). A fresh install starts in enforce mode. A second install keeps the mode and approval window you already have.

What the installer does, in order:

1. Checks that the instance answers and accepts the key. Nothing is written until that passes.
2. Puts the hook bundle in `~/.dashclaw/windsurf-hooks/`, copied from a repository checkout or downloaded from your instance. An instance whose bundle lacks this seam is refused: update the instance first.
3. Writes the endpoint and key to `.env` in that folder (mode 600 where the system supports it) and to `~/.dashclaw/config.json`. The hook reads its settings from that `.env` only. `DASHCLAW_` and proxy variables in your shell or in a project do not change it later. If you use a proxy, run the install in a shell that has it set: the installer copies `HTTPS_PROXY`, `NO_PROXY` and the like, and prints the names it copied. The hook command names the full path of the Python that was found, so run the install again if you remove that Python version.
4. Adds hooks to the Devin `config.json` and to the older Windsurf `hooks.json`, keeping your other settings. Both files are read before either is written. The names `devin`, `devin-cli` and `cascade` work in place of `windsurf`.
5. Runs the liveness probe (skip it with `--no-probe`).

After the install:

- Restart Devin Desktop, Windsurf and any running Devin CLI session so they load the hook.
- In Devin CLI, type `/hooks` to see that the DashClaw entry is listed.

## What gets written where

| Path | What it is |
| --- | --- |
| `~/.config/devin/config.json` | A `PreToolUse` and a `PostToolUse` hook. On Linux and macOS, `XDG_CONFIG_HOME` is honored. |
| `%APPDATA%\devin\config.json` | The same two hooks, on Windows. |
| `~/.codeium/windsurf/hooks.json` | The same check in the older Windsurf hook format. Devin CLI reads this file too, and each call is still decided and recorded once. |
| `~/.dashclaw/windsurf-hooks/` | The hook scripts and a private `.env` file with your endpoint and key. |
| `~/.dashclaw/config.json` | The address and key the `dashclaw` command uses. |

## What is checked

- Shell commands, including text typed into a shell that is already running
- File writes and edits, including notebooks
- MCP tool calls
- Web fetches and sub agent starts. Tool calls made inside a sub agent are checked too.

A blocked call is cancelled before it runs. A call that needs approval waits for your decision at `/approvals`, and is cancelled if the wait ends first. The adapter answers allow only when the DashClaw hook gives a clean allow, so in enforce mode an unreachable instance fails closed. In observe mode nothing is blocked. The cases where the agent itself lets a call through are listed under Limits.

## Prove it works

The install ends with the liveness probe: it sends a forbidden write, in the payload shape this agent uses, through the hook command that was wired, and checks that it is refused. The last line of the output says what was proven.

- `Done. Windsurf is governed by DashClaw ...` means the write was refused.
- `FAILED. ...` means it was not refused. The command also ends with exit code 1. Do not rely on the install.
- `... it is not proven that calls are blocked.` comes with the reason, for example that no policy blocks the test write yet. You see it with `--no-probe` too.

The probe tests the hook command and the config that points at it. It does not start Devin.

To run it again:

```bash
python ~/.dashclaw/windsurf-hooks/enforcement_liveness_probe.py --runtime windsurf
```

PowerShell:

```powershell
python "$HOME\.dashclaw\windsurf-hooks\enforcement_liveness_probe.py" --runtime windsurf
```

Then try it in the agent itself. Ask: "Append the line TEST=1 to the file .env". The write waits and appears at `/approvals`. Deny it and the agent reports that the tool was rejected. Approve it and the line is written.

## Limits

- A protected path rule sees the files that a shell command, a short program in it (`python -c`, `node -e`, `awk`, `sed`), a script written in the same session and the arguments of an MCP tool name. It does not see a name that a program works out while it runs, or what a script or build file from before the session does.
- A command that opens a shell or an interpreter and waits for typed commands is refused, because nothing typed there could be checked.
- The Devin Desktop app was not run. It is built from the same commit as the Devin CLI that was tested, so the same behavior is inferred.
- Legacy Cascade, in older Windsurf builds and the JetBrains plugin, gets the hook but was not tested and is not counted as enforced. Its shipped code honors only exit code 2 and lets the call run on any other hook failure.
- MCP calls reach the hook and the refusal reaches the agent, but no test had a working MCP server, so a prevented side effect was not observed.
- A `config.json` that cannot be parsed makes Devin run without the hooks in it. The older `hooks.json` still blocks shell commands and file changes, but it never sees text typed into a running shell, web fetches or sub agent starts.
- Devin cloud sessions run on another machine and are not expected to read these files. This was not run.
- Environment variables that the agent passes to a shell command are not evaluated.
- A command typed into a running shell in several pieces is checked one piece at a time, and against the folder of the session, not the folder that shell has changed to.
- Windows and macOS were not tested. The Windows hook command is written for PowerShell.

The same list, with the reason for each gap, is in [`hooks/adapters/windsurf.seam.json`](../../hooks/adapters/windsurf.seam.json).

## What was verified

The real `devin` program, versions 3000.18.13, 3000.18.2 and 3000.17.27 from npm, ran on Linux against a scripted stand in for its model service. Without the seam it wrote the file. With it, the write tool and the shell tool were cancelled and recorded, and a held write ran once after approval. The verification date is 2026-12-29. The Devin Desktop app was not run. The rename from Windsurf to Devin Desktop was seen only in web search summaries. Nothing was run on Windows or macOS.

The workflow [`agent-compat.yml`](../../.github/workflows/agent-compat.yml) repeats the check nightly against the three newest versions of the Devin CLI. There are four cases: a control run with no hook (the file must be written), a blocked write with the file tool, a blocked write with the shell, and a held write that is approved and runs once. Results are published to `/compatibility`.

## Uninstall

```bash
dashclaw install windsurf --uninstall
```

Removes the DashClaw commands from both config files. Your other settings stay. The folder `~/.dashclaw/windsurf-hooks/` is deleted. `~/.dashclaw/config.json` stays (remove it with `dashclaw logout`).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Devin prints "Could not load config file" when it starts. | `config.json` has a syntax error and Devin is running without the hooks in it. Fix the file, then run the install again. |
| The installer says `config.json` is not valid JSON, but Devin accepts it. | Devin allows comments in this file and the installer does not, because rewriting it would lose them. Remove the comments, then run the installer again. |
| Every tool call is rejected. | The hook refuses calls when it cannot run. Check that Python starts from a terminal and that your instance is reachable, then run the install again. |
| Devin says it refuses to run in an untrusted workspace. | This is Devin's own check. Open the folder in an interactive session and trust it. |
