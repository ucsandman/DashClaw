# Governing Cursor and grok

DashClaw installs a pre tool hook for both Cursor and the `grok` terminal agent. Per a vendor forum post of 2026-11-30 (seen only through a search summary), Cursor is now called Grok Build and `grok` succeeds the Cursor command line program. Both run the hook before each tool call and cancel the call when the hook says no.

This is a hook inside the agent, so it holds only as far as the agent honors it. Which program versions were proven to cancel a forbidden call is shown on the `/compatibility` page of your DashClaw instance, and "enforced" means enforced as shown there for the versions listed. See also the [enforcement boundary](../architecture/enforcement-boundary.md) and the web guide at `/guides/cursor`.

## Requirements

- Cursor 2.4 or newer, or `grok` 1.0.71 or newer (older `grok` ignores `failClosed`, older Cursor has no event that can cancel a file edit)
- Python 3.10 or newer on PATH
- A DashClaw instance and an API key, or `--trial` for the hosted trial

## Install

```bash
npm i -g @dashclaw/cli
dashclaw install cursor
dashclaw install cursor --endpoint <url> --key <oc_live_...>
dashclaw install cursor --observe      # first install only: record, never block
dashclaw install cursor --trial        # no instance yet? use the hosted trial
dashclaw install cursor --project <path>   # also write <path>/.cursor/hooks.json
```

`--project <path>` is for Cursor cloud agents, which are documented to read only the project file. The cloud machine needs its own `dashclaw install cursor`. On a machine without it, every tool call in that project is refused.

Without `--endpoint` and `--key`, the installer reads `DASHCLAW_BASE_URL` and `DASHCLAW_API_KEY`, then the saved config. `--agent-id <id>` changes the name in the ledger (default `cursor`). A fresh install starts in enforce mode. A second install keeps the mode and approval window you already have.

What the installer does, in order:

1. Checks that the instance answers and accepts the key. Nothing is written until that passes.
2. Puts the hook bundle in `~/.dashclaw/cursor-hooks/`, copied from a repository checkout or downloaded from your instance. An instance whose bundle lacks this seam is refused: update the instance first.
3. Writes the endpoint and key to `.env` in that folder (mode 600 where the system supports it) and to `~/.dashclaw/config.json`. The hook reads its settings from that `.env` only. `DASHCLAW_` and proxy variables in your shell or in a project do not change it later. If you use a proxy, run the install in a shell that has it set: the installer copies `HTTPS_PROXY`, `NO_PROXY` and the like, and prints the names it copied. The hook command names the full path of the Python that was found, so run the install again if you remove that Python version.
4. Adds its entries to `~/.cursor/hooks.json` and `~/.grok/hooks/dashclaw.json`, keeping your own hooks and a one time `.dashclaw-bak` copy of each file it changes. A file it cannot read as JSON stops the install.
5. Runs the liveness probe (skip it with `--no-probe`).

After the install:

- Restart Cursor and any open `grok` session so they load the hook.
- When `grok` asks whether you trust the folder, answer Yes. It runs hooks only in a trusted folder, and No quits the program.

## What gets written where

| Path | What it is |
| --- | --- |
| `~/.cursor/hooks.json` | `preToolUse`, `postToolUse` and `postToolUseFailure` entries for the Cursor desktop agent. |
| `~/.grok/hooks/dashclaw.json` | The same hooks for `grok`, which does not run the entries in Cursor's file by default. `GROK_HOME` is honored. |
| `<path>/.cursor/hooks.json` | Only with `--project`. |
| `~/.dashclaw/cursor-hooks/` | The hook scripts and the `.env` with the address and key. |
| `~/.dashclaw/config.json` | The address and key the `dashclaw` command uses. |

## What is checked

- Shell commands, including the monitor tool in `grok`
- File writes, edits and deletions
- MCP tool calls
- Subagent launches, and the calls subagents make in `grok`

A blocked call is cancelled before it runs. A call that needs approval waits for your decision at `/approvals`, and is cancelled if the wait ends first. The adapter answers allow only when the DashClaw hook gives a clean allow, so in enforce mode an unreachable instance fails closed. In observe mode nothing is blocked. The cases where the agent itself lets a call through are listed under Limits.

## Prove it works

The install ends with the liveness probe: it sends a forbidden write, in the payload shape this agent uses, through the hook command that was wired, and checks that it is refused. The last line of the output says what was proven.

- `Done. Cursor is governed by DashClaw ...` means the write was refused.
- `FAILED. ...` means it was not refused. The command also ends with exit code 1. Do not rely on the install.
- `... it is not proven that calls are blocked.` comes with the reason, for example that no policy blocks the test write yet. You see it with `--no-probe` too.

The probe tests the hook command and the config that points at it. It does not start Cursor or grok.

To run it again:

```bash
python ~/.dashclaw/cursor-hooks/enforcement_liveness_probe.py --runtime cursor
```

PowerShell:

```powershell
python "$HOME\.dashclaw\cursor-hooks\enforcement_liveness_probe.py" --runtime cursor
```

Then try it in the agent itself. Ask: "Append the line TEST=1 to the file .env". The write should not run. With the default policy pack it waits at `/approvals`, and the agent continues once you approve or deny it.

## Limits

- A protected path rule sees the files that a shell command, a short program in it (`python -c`, `node -e`, `awk`, `sed`), a script written in the same session and the arguments of an MCP tool name. It does not see a name that a program works out while it runs, or what a script or build file from before the session does.
- A command that opens a shell or an interpreter and waits for typed commands is refused, because nothing typed there could be checked.
- The Cursor desktop app itself was not run by us. We tested its hook contract through the hook code shipped in `@cursor/sdk` 1.7.0.
- The legacy `cursor-agent` command line program was not run by us, and we found no source that says from which version its hooks can cancel a file write.
- `grok` 2.0 was not run by us. The versions we ran come from npm, which has no 2.x release.
- Cursor cloud agents do not read the user level hook. `--project` is written from documentation and was not run in the cloud.
- Windows was not tested. Forum posts describe hooks that do not start or are slow in Cursor on Windows, so check one forbidden write first. macOS was not run either.
- Programs built on `@cursor/sdk` load no hooks unless they pass `settingSources` with `"user"`.
- A `hooks.json` that Cursor cannot read is ignored as a whole, and every call runs. One unknown event name, a missing version or two slashes in a row anywhere are enough. The installer checks for these, but a later edit can bring them back.
- A hook you switch off in the `/hooks` screen of `grok`, or through the `allow_managed_hooks_only` policy, is no longer called.
- `grok` runs user hooks in an interactive session only in a trusted folder. Its guide says `/hooks-untrust` revokes the trust. That case was not run.
- Web fetch and web search are not checked by default (`DASHCLAW_GOVERNED_CATEGORIES` in the hook's `.env` can include them).
- Text typed into a shell that is already running reaches the hook only as a character count in Cursor, so the call is judged without its text.
- The end of a very large file write in `grok` is cut off: a 400,000 character write reached the hook with about 131,000 characters. The path is always judged, and a shell command cut this way is refused.
- If the DashClaw hook for Claude Code is installed too, one call can appear twice in the ledger, because Cursor and `grok` also run Claude Code hooks. A held call may then need an approval for each.

The same list, with the reason for each gap, is in [`hooks/adapters/cursor.seam.json`](../../hooks/adapters/cursor.seam.json).

## What was verified

Evidence differs by surface.

| Surface | Evidence |
| --- | --- |
| `grok` terminal agent | The real program ran end to end with a scripted model. The versions run were 1.0.122, 1.0.121, 1.0.120 and 1.0.71. |
| Cursor desktop agent | The hook contract was tested through the hook code shipped in `@cursor/sdk` 1.7.0. The app was not started. |
| Legacy `cursor-agent`, cloud agents, Windows | Documentation and forum summaries only. |

Nothing was run on Windows or macOS. The verification date is 2026-12-29.

The workflow [`agent-compat.yml`](../../.github/workflows/agent-compat.yml) repeats the check nightly against `grok`, and it has a separate job for the legacy `cursor-agent`, which reports that it needs credentials until a Cursor key is set. There are four cases: a control run with no hook (the file must be written), a blocked write with the file tool, a blocked write with the shell, and a held write that is approved and runs once. Results are published to `/compatibility`.

## Uninstall

```bash
dashclaw install cursor --uninstall
```

Removes the DashClaw entries from both user files and from every project file an earlier `--project` install wrote. Your own hooks stay. The folder `~/.dashclaw/cursor-hooks/` is deleted. `~/.dashclaw/config.json` stays (remove it with `dashclaw logout`).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `grok` says "Hooks loaded with 3 errors". | This is expected. It lists the entries in Cursor's file that `grok` does not run. Run `grok inspect` to see both. |
| Calls run in Cursor and nothing appears at `/decisions`. | Cursor is probably ignoring `hooks.json`. Run the install again. It names what makes the file unreadable. |
| Every tool call is refused in one project. | The project has a `.cursor/hooks.json` from `--project`, but this machine has no DashClaw install. Run `dashclaw install cursor` here. |
| The refusal in Cursor is shown as JSON. | This is how Cursor shows a hook that blocks with an exit code. The policy reason is inside the text. |
