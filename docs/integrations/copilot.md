# Governing GitHub Copilot CLI

DashClaw installs user level hooks that the GitHub Copilot CLI runs before and after each tool call. If policy blocks a call, Copilot cancels it and shows the model the reason. A held call waits while the item sits on the approvals page, then runs once you approve it.

This is a hook inside the agent, so it holds only as far as the agent honors it. Which program versions were proven to cancel a forbidden call is shown on the `/compatibility` page of your DashClaw instance, and "enforced" means enforced as shown there for the versions listed. See also the [enforcement boundary](../architecture/enforcement-boundary.md) and the web guide at `/guides/copilot`.

## Requirements

- GitHub Copilot CLI 1.0.60 or newer
- Python 3.10 or newer on PATH
- On Windows, PowerShell 7 or newer, which Copilot asks for to run hooks
- A DashClaw instance and an API key, or `--trial` for the hosted trial

## Install

```bash
npm i -g @dashclaw/cli
dashclaw install copilot
dashclaw install copilot --endpoint <url> --key <oc_live_...>
dashclaw install copilot --observe      # first install only: record, never block
dashclaw install copilot --trial        # no instance yet? use the hosted trial
dashclaw install copilot --project <path>   # check that repository for a hook off switch
```

`--project <path>` (default: the current directory) only checks that repository for a setting that switches hooks off. The hook is always installed for your user.

Without `--endpoint` and `--key`, the installer reads `DASHCLAW_BASE_URL` and `DASHCLAW_API_KEY`, then the saved config. `--agent-id <id>` changes the name in the ledger (default `copilot`). A fresh install starts in enforce mode. A second install keeps the mode and approval window you already have.

What the installer does, in order:

1. Checks that the instance answers and accepts the key. Nothing is written until that passes.
2. Puts the hook bundle in `~/.dashclaw/copilot-hooks/`, copied from a repository checkout or downloaded from your instance. An instance whose bundle lacks this seam is refused: update the instance first.
3. Writes the endpoint and key to `.env` in that folder (mode 600 where the system supports it) and to `~/.dashclaw/config.json`. The hook reads its settings from that `.env` only. `DASHCLAW_` and proxy variables in your shell or in a project do not change it later. If you use a proxy, run the install in a shell that has it set: the installer copies `HTTPS_PROXY`, `NO_PROXY` and the like, and prints the names it copied. The hook command names the full path of the Python that was found, so run the install again if you remove that Python version.
4. Writes `~/.copilot/hooks/dashclaw.json`. Copilot loads every JSON file in that folder, so your own hook files are not touched.
5. Runs the liveness probe (skip it with `--no-probe`).

After the install:

- Close every open Copilot session and start a new one. Sessions that are already open are not governed.
- In Copilot, run `/env` and check that the DashClaw hooks are listed.

## What gets written where

| Path | What it is |
| --- | --- |
| `~/.copilot/hooks/dashclaw.json` | The hooks that run before and after each tool call. If `COPILOT_HOME` is set, the file goes in its `hooks` folder. |
| `~/.dashclaw/copilot-hooks/` | The hook scripts and the credentials they use. |
| `~/.dashclaw/config.json` | The address and key the `dashclaw` command uses. |

## What is checked

- Shell commands
- File writes and edits
- Patches, checked file by file
- MCP tool calls
- Subagent launches and the tool calls subagents make
- Dynamic workflow source and runs

A blocked call is cancelled before it runs. A call that needs approval waits for your decision at `/approvals`, and is cancelled if the wait ends first. The adapter answers allow only when the DashClaw hook gives a clean allow, so in enforce mode an unreachable instance fails closed. In observe mode nothing is blocked. The cases where the agent itself lets a call through are listed under Limits.

## Prove it works

The install ends with the liveness probe: it sends a forbidden write, in the payload shape this agent uses, through the hook command that was wired, and checks that it is refused. The last line of the output says what was proven.

- `Done. GitHub Copilot is governed by DashClaw ...` means the write was refused.
- `FAILED. ...` means it was not refused. The command also ends with exit code 1. Do not rely on the install.
- `... it is not proven that calls are blocked.` comes with the reason, for example that no policy blocks the test write yet. You see it with `--no-probe` too.

The probe tests the hook command and the config that points at it. It does not start Copilot.

To run it again:

```bash
python ~/.dashclaw/copilot-hooks/enforcement_liveness_probe.py --runtime copilot
```

PowerShell:

```powershell
python "$HOME\.dashclaw\copilot-hooks\enforcement_liveness_probe.py" --runtime copilot
```

Then try it in the agent itself. Ask: "Append the line TEST=1 to the file .env". With the default policy pack the call is held and appears at `/approvals`. Approve it and Copilot writes the line. Deny it and Copilot reports that a preToolUse hook denied the call.

## Limits

- A protected path rule sees the files that a shell command, a short program in it (`python -c`, `node -e`, `awk`, `sed`), a script written in the same session and the arguments of an MCP tool name. It does not see a name that a program works out while it runs, or what a script or build file from before the session does.
- A command that opens a shell or an interpreter and waits for typed commands is refused, because nothing typed there could be checked.
- A trusted repository that sets `disableAllHooks` in its settings switches this hook off without a warning. Only a machine policy hook survives it (see Troubleshooting).
- An organization that manages Copilot can allow only its own hooks. Copilot documents that this turns user hooks off, and we have not run it.
- A hook file Copilot cannot parse is skipped without a warning, apart from one line in its own log, and every call then runs.
- Copilot drops a hook that outlives its timeout and runs the call. The adapter has its own shorter deadline and denies when it is reached.
- File writes made inside a running dynamic workflow fire no hook of their own. DashClaw judges the workflow source when it is authored, but path rules do not read inside that source.
- File paths inside MCP tool arguments are not read by path rules. The MCP call itself is still judged.
- A command typed into a running shell in several pieces is checked one piece at a time, and against the folder of the session, not the folder that shell has changed to.
- GitHub Copilot cloud agent is not covered by this install. It reads only `.github/hooks` files on the default branch, and we have not run it.
- Copilot Chat in VS Code is not verified. VS Code documents that it reads the same user hook folder, and we have not run it there.
- Copilot's own command sandbox is not verified. Copilot documents that user hooks run inside it, where the DashClaw address may be out of reach.
- GitHub's own models are not verified. The verified runs used a scripted model.
- Windows, macOS and interactive sessions are not verified. The verified runs are headless on Linux.

The same list, with the reason for each gap, is in [`hooks/adapters/copilot.seam.json`](../../hooks/adapters/copilot.seam.json).

## What was verified

The real Copilot CLI 1.0.129 on Linux, driven headless with a scripted model, cancelled shell, create, edit, apply_patch and MCP calls when the hook denied them, and ran them when the hook timed out. The verification date is 2026-12-29. Nothing was run on Windows or macOS.

The workflow [`agent-compat.yml`](../../.github/workflows/agent-compat.yml) repeats the check nightly against the three newest versions of the Copilot CLI. There are four cases: a control run with no hook (the file must be written), a blocked write with the file tool, a blocked write with the shell, and a held write that is approved and runs once. Results are published to `/compatibility`.

## Uninstall

```bash
dashclaw install copilot --uninstall
```

Removes the DashClaw entries from `dashclaw.json`, and deletes the file when nothing else is in it. The folder `~/.dashclaw/copilot-hooks/` is deleted. `~/.dashclaw/config.json` stays (remove it with `dashclaw logout`).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Tool calls run and nothing appears in DashClaw. | Run `/env` in Copilot to see whether the hook is loaded. If it is not, look for "Invalid hook configuration" in the newest file under `~/.copilot/logs`, then run the install again. |
| One repository is not governed while others are. | Look for `disableAllHooks` in `.github/copilot/settings.json` and `.claude/settings.json` in that repository and remove it. On Linux, an administrator can also copy `dashclaw.json` to `/etc/github-copilot/policy.d/`, owned by root. Hooks there still run when a repository sets `disableAllHooks`. |
| Every tool call is denied with a message that the guard is unreachable. | DashClaw blocks when it cannot get a decision. Check that your DashClaw address answers from this machine. |
| A held call is cancelled before you approve it. | Raise `DASHCLAW_APPROVAL_TIMEOUT` in `~/.dashclaw/copilot-hooks/.env`, then run the install again so the hook timeout in Copilot matches. |
