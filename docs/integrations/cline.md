# Governing Cline

Cline runs a `PreToolUse` hook before each tool call and waits for its answer. The DashClaw hook asks your policies: an allowed call runs, a blocked call is cancelled, and Cline ends that run. A call that needs approval is held while it waits for your click at `/approvals`, within the short window described below.

This is a hook inside the agent, so it holds only as far as the agent honors it. Which program versions were proven to cancel a forbidden call is shown on the `/compatibility` page of your DashClaw instance, and "enforced" means enforced as shown there for the versions listed. See also the [enforcement boundary](../architecture/enforcement-boundary.md) and the web guide at `/guides/cline`.

## Requirements

- Cline CLI 3.0.77 or newer, or a Cline for VS Code version with hooks
- Python 3.10 or newer on PATH
- A DashClaw instance and an API key, or `--trial` for the hosted trial

## Install

```bash
npm i -g @dashclaw/cli
dashclaw install cline
dashclaw install cline --endpoint <url> --key <oc_live_...>
dashclaw install cline --observe      # first install only: record, never block
dashclaw install cline --trial        # no instance yet? use the hosted trial
```

Without `--endpoint` and `--key`, the installer reads `DASHCLAW_BASE_URL` and `DASHCLAW_API_KEY`, then the saved config. `--agent-id <id>` changes the name in the ledger (default `cline`). A fresh install starts in enforce mode. A second install keeps the mode and approval window you already have.

What the installer does, in order:

1. Checks that the instance answers and accepts the key. Nothing is written until that passes.
2. Puts the hook bundle in `~/.dashclaw/cline-hooks/`, copied from a repository checkout or downloaded from your instance. An instance whose bundle lacks this seam is refused: update the instance first.
3. Writes the endpoint and key to `.env` in that folder (mode 600 where the system supports it) and to `~/.dashclaw/config.json`. The hook reads its settings from that `.env` only. `DASHCLAW_` and proxy variables in your shell or in a project do not change it later. If you use a proxy, run the install in a shell that has it set: the installer copies `HTTPS_PROXY`, `NO_PROXY` and the like, and prints the names it copied. The hook files name the full path of the Python that was found, so run the install again if you remove that Python version.
4. Writes the hook files into the folders Cline scans. A `PreToolUse` file of your own with the same name is never overwritten or wrapped: the install stops and says so. A `PostToolUse` file of your own is kept.
5. Runs the liveness probe (skip it with `--no-probe`).

After the install:

- Start a new Cline session. In VS Code, run Developer: Reload Window.
- In a folder Cline trusts, run `cline config hooks --json` and check that `PreToolUse` is listed.
- In VS Code, check that Hooks is on in the Cline settings.

## What gets written where

| Path | What it is |
| --- | --- |
| `~/Documents/Cline/Hooks/PreToolUse` | The hook Cline asks before each tool call (Linux and macOS). If your Documents folder is elsewhere, the VS Code extension gets a second copy there. |
| `~/Documents/Cline/Hooks/PostToolUse` | Reports how each allowed call ended (Linux and macOS). |
| `~/.cline/hooks/PreToolUse.js` | Windows only: the hook for the Cline CLI, with `PostToolUse.js` beside it. |
| `~/Documents/Cline/Hooks/PreToolUse.ps1` | Windows only: the hook for the VS Code extension, with `PostToolUse.ps1` beside it. It follows a Documents folder that OneDrive moved. |
| `~/.dashclaw/cline-hooks/` | The hook scripts and a `.env` file with your address and key. |
| `~/.dashclaw/config.json` | The address and key the `dashclaw` command uses. |

## What is checked

- Shell commands, one check per command
- File writes and edits
- Every file in an `apply_patch`
- MCP tool calls
- Sub agent launches and the calls sub agents make
- Web fetches

A blocked call is cancelled before it runs. A call that needs approval waits for your decision at `/approvals`, and is cancelled if the wait ends first. The adapter answers allow only when the DashClaw hook gives a clean allow, so in enforce mode an unreachable instance fails closed. In observe mode nothing is blocked. The cases where the agent itself lets a call through are listed under Limits.

## Prove it works

The install ends with the liveness probe: it sends a forbidden write, in the payload shape this agent uses, through the hook command that was wired, and checks that it is refused. The last line of the output says what was proven.

- `Done. Cline is governed by DashClaw ...` means the write was refused.
- `FAILED. ...` means it was not refused. The command also ends with exit code 1. Do not rely on the install.
- `... it is not proven that calls are blocked.` comes with the reason, for example that no policy blocks the test write yet. You see it with `--no-probe` too.

The probe tests the hook command and the config that points at it. It does not start Cline.

To run it again:

```bash
python ~/.dashclaw/cline-hooks/enforcement_liveness_probe.py --runtime cline
```

PowerShell:

```powershell
python "$HOME\.dashclaw\cline-hooks\enforcement_liveness_probe.py" --runtime cline
```

Then try it in the agent itself. Ask: "Append the line TEST=1 to the file .env". If your policy protects `.env` files, the file does not change and the request appears at `/approvals` or as blocked in `/decisions`. A cancelled call ends the Cline run.

## Limits

- A protected path rule sees the files that a shell command, a short program in it (`python -c`, `node -e`, `awk`, `sed`), a script written in the same session and the arguments of an MCP tool name. It does not see a name that a program works out while it runs, or what a script or build file from before the session does.
- A command that opens a shell or an interpreter and waits for typed commands is refused, because nothing typed there could be checked.
- Approvals have a short window. Cline cuts hooks off (120 seconds in the CLI, 30 in the extension) and then runs the call, so DashClaw cancels a held call after about 100 seconds in the CLI and 17 seconds in VS Code. Approve it at `/approvals` and ask Cline for the same action again.
- One blocked call ends the whole Cline run, and the CLI does not show why. The reason is in `~/.cline/data/logs/cline.log` and in DashClaw.
- A hook that Cline cannot start does not stop the call. DashClaw answers with a cancel when Python is missing, the check crashes or you press Ctrl+C, but it cannot answer if the hook file is deleted or killed outright.
- Another Cline hook that rewrites a call can change it after DashClaw approved it. This was read in the source, not run.
- File paths inside MCP arguments are not read by protected path rules. The MCP call itself is checked.
- Model providers that run their own tools do not pass through Cline hooks. This was read in the source, not run.
- With Hooks switched off in the VS Code extension, every hook is skipped without a warning.
- The CLI option `--hooks-dir` does nothing in 3.0.77, so do not use it to place the hook.
- Act, plan and zen runs can leave a Cline background process running. DashClaw reads its settings from its own file, so an old process still uses the current ones.
- The VS Code extension was checked in its source code at version 4.1.30 and not run. The Windows and macOS installs were not run either.

The same list, with the reason for each gap, is in [`hooks/adapters/cline.seam.json`](../../hooks/adapters/cline.seam.json).

## What was verified

The real Cline CLI 3.0.77 on Linux, driven headless with a scripted model, cancelled shell, editor, `apply_patch`, MCP and sub agent calls when the hook denied them. The verification date is 2026-12-29. The VS Code extension contract (30 second limit, payload shape, folders) was read in its source at tag v4.1.30 and not run. The Windows files and macOS were not run.

The workflow [`agent-compat.yml`](../../.github/workflows/agent-compat.yml) repeats the check nightly against the three newest versions of the Cline CLI. There are four cases: a control run with no hook (the file must be written), a blocked write with the file tool, a blocked write with the shell, and a held write that is approved and runs once. Results are published to `/compatibility`.

## Uninstall

```bash
dashclaw install cline --uninstall
```

Removes the hook files DashClaw wrote. Hook files of your own stay. The folder `~/.dashclaw/cline-hooks/` is deleted. `~/.dashclaw/config.json` stays (remove it with `dashclaw logout`).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Every tool call is cancelled with a message that DashClaw could not finish its check. | Python moved or the hook files are incomplete. Run the install again. |
| The install stops because `PreToolUse` already exists. | Give your hook another name such as `PreToolUse.sh`, which the Cline CLI also runs, and install again. The VS Code extension runs only one `PreToolUse` file. |
| The Cline CLI exits at once and says the folder is not trusted. | This is Cline's own check. Open the folder once in an interactive session and trust it. |
| Calls in VS Code are not checked. | Turn on Hooks in the Cline settings and reload the window. |
