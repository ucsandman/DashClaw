# Governing OpenHands

DashClaw adds a `PreToolUse` hook to the OpenHands hooks file, which the OpenHands CLI and the agent server behind Agent Canvas both read. When your policy blocks a call, OpenHands cancels it and tells the agent the reason. A call that needs approval waits until you decide at `/approvals`, and is cancelled if nobody answers in time.

This is a hook inside the agent, so it holds only as far as the agent honors it. Which program versions were proven to cancel a forbidden call is shown on the `/compatibility` page of your DashClaw instance, and "enforced" means enforced as shown there for the versions listed. See also the [enforcement boundary](../architecture/enforcement-boundary.md) and the web guide at `/guides/openhands`.

## Requirements

- OpenHands CLI 1.16.0, or Agent Canvas with agent server 1.73.1 (other versions were not tested)
- Python 3.10 or newer on PATH
- A DashClaw instance and an API key, or `--trial` for the hosted trial

## Install

```bash
npm i -g @dashclaw/cli
dashclaw install openhands
dashclaw install openhands --endpoint <url> --key <oc_live_...>
dashclaw install openhands --observe      # first install only: record, never block
dashclaw install openhands --trial        # no instance yet? use the hosted trial
dashclaw install openhands --project <path>    # also cover a project with its own hooks file
dashclaw install openhands --allow-subagents   # let sub agents run unchecked
```

`--project <path>` (default: the current directory) adds the hook to a project that has its own `.openhands/hooks.json`. `--allow-subagents` lets OpenHands start sub agents, whose tool calls DashClaw cannot check or record.

Without `--endpoint` and `--key`, the installer reads `DASHCLAW_BASE_URL` and `DASHCLAW_API_KEY`, then the saved config. `--agent-id <id>` changes the name in the ledger (default `openhands`). A fresh install starts in enforce mode. A second install keeps the mode and approval window you already have.

What the installer does, in order:

1. Checks that the instance answers and accepts the key. Nothing is written until that passes.
2. Puts the hook bundle in `~/.dashclaw/openhands-hooks/`, copied from a repository checkout or downloaded from your instance. An instance whose bundle lacks this seam is refused: update the instance first.
3. Writes the endpoint and key to `.env` in that folder (mode 600 where the system supports it) and to `~/.dashclaw/config.json`. The hook reads its settings from that `.env` only. `DASHCLAW_` and proxy variables in your shell or in a project do not change it later. If you use a proxy, run the install in a shell that has it set: the installer copies `HTTPS_PROXY`, `NO_PROXY` and the like, and prints the names it copied. The hook command names the full path of the Python that was found, so run the install again if you remove that Python version.
4. Adds the hook entries to `~/.openhands/hooks.json` beside your own, and to the project file if one exists. A hooks file that OpenHands itself would reject stops the install before anything changes.
5. Runs the liveness probe (skip it with `--no-probe`).

After the install:

- Start a new OpenHands session. If you use Agent Canvas, restart it.
- Run the install with `--project <path>` for every project that has its own `.openhands/hooks.json`.

## What gets written where

| Path | What it is |
| --- | --- |
| `~/.openhands/hooks.json` | The hook entries. The first version is kept as a backup. If `OH_PERSISTENCE_DIR` is set, the hooks file there is changed too. |
| `<project>/.openhands/hooks.json` | Changed only if the project already has this file. Do not commit the change: on a machine without the hook scripts it would cancel every tool call. |
| `~/.dashclaw/openhands-hooks/` | The hook scripts and a private `.env` file with your URL and key. |
| `~/.dashclaw/config.json` | The address and key the `dashclaw` command uses. |

## What is checked

- Shell commands
- File writes and edits
- MCP tool calls
- Starting a sub agent, which is refused unless you allow it
- Any other tool that is not read only

A blocked call is cancelled before it runs. A call that needs approval waits for your decision at `/approvals`, and is cancelled if the wait ends first. The adapter answers allow only when the DashClaw hook gives a clean allow, so in enforce mode an unreachable instance fails closed. In observe mode nothing is blocked. The cases where the agent itself lets a call through are listed under Limits.

## Prove it works

The install ends with the liveness probe: it sends a forbidden write, in the payload shape this agent uses, through the hook command that was wired, and checks that it is refused. The last line of the output says what was proven.

- `Done. OpenHands is governed by DashClaw ...` means the write was refused.
- `FAILED. ...` means it was not refused. The command also ends with exit code 1. Do not rely on the install.
- `... it is not proven that calls are blocked.` comes with the reason, for example that no policy blocks the test write yet. You see it with `--no-probe` too.

The probe tests the hook command and the config that points at it. It does not start OpenHands.

To run it again:

```bash
python ~/.dashclaw/openhands-hooks/enforcement_liveness_probe.py --runtime openhands
```

PowerShell:

```powershell
python "$HOME\.dashclaw\openhands-hooks\enforcement_liveness_probe.py" --runtime openhands
```

Then try it in the agent itself. Ask: "Append the line TEST=1 to the file notes/.env". OpenHands shows that the action was rejected with the policy reason, or waits while the request is at `/approvals`. Which one depends on your policy. The attempt is listed at `/decisions`.

## Limits

- A protected path rule sees the files that a shell command, a short program in it (`python -c`, `node -e`, `awk`, `sed`), a script written in the same session and the arguments of an MCP tool name. It does not see a name that a program works out while it runs, or what a script or build file from before the session does.
- A command that opens a shell or an interpreter and waits for typed commands is refused, because nothing typed there could be checked.
- Sub agents are refused by default in enforce mode, because OpenHands runs no hooks for the tool calls they make. The agent has to do that work in the main session. With `--allow-subagents` they work again, but nothing they do is checked or recorded.
- The OpenHands CLI ignores your user hooks in any project that has its own `.openhands/hooks.json`. Such a project is not covered until you run the install for it. Agent Canvas reads both files, so a call there is checked and recorded twice when both have the hook.
- OpenHands lets a call run when a hook times out, or exits with any code other than 2. The registered command turns a hook that cannot start or crashes into exit 2, and DashClaw ends its own wait well before the one hour limit it registers. A killed hook shell is not covered.
- Programs built on the OpenHands SDK, and agent server clients, are covered only if they pass the hooks to the conversation.
- Agent Canvas starts a conversation without hooks when it cannot load them within 5 seconds. This was read from the shipped code, not run.
- The agent server logs a warning and continues without hooks when `hooks.json` is invalid. This was read from the shipped code, not run.
- Other agents you start from Canvas, such as Claude Code or Codex, are not covered by this install. Install DashClaw for that agent instead.
- A skill can contain shell commands that OpenHands runs when it loads the skill. The check sees only the name of the skill. This was read from the shipped code, not run.
- Text typed into a program that is already running is checked one piece at a time. A folder the agent changed to counts for the commands after it.
- MCP calls are recorded under the server name `unknown`, because OpenHands does not tell the hook which server a tool belongs to.
- Read only tools, such as viewing files and searching, are not checked or recorded.
- The `openhands-ai` product that runs in a Docker sandbox is not covered.
- The Agent Canvas page itself was not tested in a browser, only the agent server behind it. Windows and macOS have not been run with the real program.

The same list, with the reason for each gap, is in [`hooks/adapters/openhands.seam.json`](../../hooks/adapters/openhands.seam.json).

## What was verified

Real programs on Linux, driven by a scripted model on 2026-12-29. Through the installed hook, OpenHands CLI 1.16.0 and `openhands-agent-server` 1.73.1 both had a file write and a shell write cancelled and recorded, and ran a held write once after approval. On the CLI, a missing Python, a crashed, killed or deleted adapter and an unreachable DashClaw all cancelled the call, a 240 second approval wait ended in a deny, and a sub agent was refused. In the terminal UI and in ACP mode a test hook with the same exit code cancelled the call, not the installed seam. The Agent Canvas page was not driven in a browser: its requests were sent to the agent server directly. Nothing was run on Windows or macOS.

The workflow [`agent-compat.yml`](../../.github/workflows/agent-compat.yml) repeats the check nightly against the three newest versions of the OpenHands CLI and, in a second job, of the agent server. There are four cases: a control run with no hook (the file must be written), a blocked write with the file tool, a blocked write with the shell, and a held write that is approved and runs once. Results are published to `/compatibility`.

## Uninstall

```bash
dashclaw install openhands --uninstall
```

Removes the DashClaw entries from the user file and from the project files the installer wired. Your own hooks stay. The folder `~/.dashclaw/openhands-hooks/` is deleted. `~/.dashclaw/config.json` stays (remove it with `dashclaw logout`).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| The `openhands` command stops with "No module named 'authlib'". | A fresh install of OpenHands CLI 1.16.0 misses that package. Install it with `uv tool install openhands --with authlib`. |
| Nothing is recorded at `/decisions` for one project. | The project has its own `.openhands/hooks.json`. Run the install with `--project <path>`. |
| The installer says OpenHands would reject a hooks file. | The file has an event name or a shape that OpenHands does not accept, so none of its hooks run. Fix the part named in the message, then run the install again. |
| Every tool call is blocked with "DashClaw cancelled this tool call". | The hook could not start. Check that Python 3.10 or newer is on PATH, then run the install again. |
