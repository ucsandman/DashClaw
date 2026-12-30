# Governing Gemini CLI

DashClaw installs a small Gemini CLI extension with a `BeforeTool` hook. When your policy blocks a call, Gemini CLI cancels it and tells the agent the reason. A call that needs approval waits until you decide at `/approvals`, and is cancelled if nobody answers in time.

This is a hook inside the agent, so it holds only as far as the agent honors it. Which program versions were proven to cancel a forbidden call is shown on the `/compatibility` page of your DashClaw instance, and "enforced" means enforced as shown there for the versions listed. See also the [enforcement boundary](../architecture/enforcement-boundary.md) and the web guide at `/guides/gemini`.

## Requirements

- Gemini CLI 0.74.1 or newer (older versions were not tested)
- The `gemini` command on PATH
- Python 3.10 or newer on PATH
- A DashClaw instance and an API key, or `--trial` for the hosted trial

## Install

```bash
npm i -g @dashclaw/cli
dashclaw install gemini
dashclaw install gemini --endpoint <url> --key <oc_live_...>
dashclaw install gemini --observe      # first install only: record, never block
dashclaw install gemini --trial        # no instance yet? use the hosted trial
```

Without `--endpoint` and `--key`, the installer reads `DASHCLAW_BASE_URL` and `DASHCLAW_API_KEY`, then the saved config. `--agent-id <id>` changes the name in the ledger (default `gemini`). A fresh install starts in enforce mode. A second install keeps the mode and approval window you already have.

What the installer does, in order:

1. Checks that the instance answers and accepts the key. Nothing is written until that passes.
2. Puts the hook bundle in `~/.dashclaw/gemini-hooks/`, copied from a repository checkout or downloaded from your instance. An instance whose bundle lacks this seam is refused: update the instance first.
3. Writes the endpoint and key to `.env` in that folder (mode 600 where the system supports it) and to `~/.dashclaw/config.json`. The hook reads its settings from that `.env` only. `DASHCLAW_` and proxy variables in your shell or in a project do not change it later. If you use a proxy, run the install in a shell that has it set: the installer copies `HTTPS_PROXY`, `NO_PROXY` and the like, and prints the names it copied. The hook command names the full path of the Python that was found, so run the install again if you remove that Python version.
4. Installs the extension with `gemini extensions install`. An extension is used because Gemini CLI ignores `settings.json` hooks in folders marked as not trusted. If the `gemini` program is missing or refuses the extension, the hook goes into `~/.gemini/settings.json` instead and the installer says so. If hooks are switched off in that file, the install stops.
5. Runs the liveness probe (skip it with `--no-probe`).

After the install:

- Restart Gemini CLI so it loads the extension.
- Run `gemini extensions list` and check that `dashclaw` is there.

## What gets written where

| Path | What it is |
| --- | --- |
| `~/.gemini/extensions/dashclaw/` | The DashClaw extension. `GEMINI_CLI_HOME` replaces the home directory. |
| `~/.gemini/settings.json` | Changed only if the extension cannot be installed, or to remove an older DashClaw entry or a setting that switched our hook off. The first version is kept as a backup. |
| `~/.dashclaw/gemini-hooks/` | The hook scripts and a private `.env` file with your URL and key. |
| `~/.dashclaw/config.json` | The address and key the `dashclaw` command uses. |

## What is checked

- Shell commands
- File writes and edits
- MCP tool calls
- Web fetch and web search
- Sub agents, and each tool call they make

A blocked call is cancelled before it runs. A call that needs approval waits for your decision at `/approvals`, and is cancelled if the wait ends first. The adapter answers allow only when the DashClaw hook gives a clean allow, so in enforce mode an unreachable instance fails closed. In observe mode nothing is blocked. The cases where the agent itself lets a call through are listed under Limits.

## Prove it works

The install ends with the liveness probe: it sends a forbidden write, in the payload shape this agent uses, through the hook command that was wired, and checks that it is refused. The last line of the output says what was proven.

- `Done. Gemini CLI is governed by DashClaw ...` means the write was refused.
- `FAILED. ...` means it was not refused. The command also ends with exit code 1. Do not rely on the install.
- `... it is not proven that calls are blocked.` comes with the reason, for example that no policy blocks the test write yet. You see it with `--no-probe` too.

The probe tests the hook command and the config that points at it. It does not start Gemini CLI.

To run it again:

```bash
python ~/.dashclaw/gemini-hooks/enforcement_liveness_probe.py --runtime gemini
```

PowerShell:

```powershell
python "$HOME\.dashclaw\gemini-hooks\enforcement_liveness_probe.py" --runtime gemini
```

Then try it in the agent itself. Ask: "Append the line TEST=1 to the file notes/.env". Gemini CLI shows "Tool execution blocked" with the policy reason, or waits while the request is at `/approvals`. Which one depends on your policy. The attempt is listed at `/decisions`.

## Limits

- A protected path rule sees the files that a shell command, a short program in it (`python -c`, `node -e`, `awk`, `sed`), a script written in the same session and the arguments of an MCP tool name. It does not see a name that a program works out while it runs, or what a script or build file from before the session does.
- A command that opens a shell or an interpreter and waits for typed commands is refused, because nothing typed there could be checked.
- Editor integrations that start Gemini CLI with `--acp` are not covered. That mode runs tools without calling any hook, so a forbidden write goes through.
- A project you trust can switch hooks off in its own `.gemini/settings.json` (`hooksConfig`), and `/hooks disable` does the same in a session.
- A hook that Gemini CLI itself times out does not stop the call. DashClaw ends its own wait well before the one hour limit it registers.
- Untrusted folders are not covered when the installer had to use `settings.json`, because Gemini CLI ignores those hooks there. The extension is covered.
- Content you change with the editor option in the permission prompt is not checked again. This was read from the shipped code, not run.
- Relative paths may point to another folder while Gemini CLI is connected to an editor, so the check can look at the wrong file. This was read from the shipped code, not run.
- Edits to a relative path that does not exist are refused with a request for an absolute path. That refusal is not in the ledger.
- Read only tools, such as reading files and searching files, are not checked or recorded.
- Windows and macOS have not been run with the real program. The Windows command form was tried in PowerShell 7.4 on Linux only, and is unverified in Windows PowerShell 5.1.

The same list, with the reason for each gap, is in [`hooks/adapters/gemini.seam.json`](../../hooks/adapters/gemini.seam.json).

## What was verified

The real Gemini CLI 0.74.1 on Linux, driven by a scripted model on 2026-12-29. Through the installed extension: `write_file`, `replace` and `run_shell_command` were cancelled and recorded, a held write ran once after approval, an MCP call was recorded, and a broken adapter still cancelled the call. Extension hooks ran in an untrusted folder where `settings.json` hooks did not. Nothing was run on Windows or macOS.

The workflow [`agent-compat.yml`](../../.github/workflows/agent-compat.yml) repeats the check nightly against the three newest versions of Gemini CLI. There are four cases: a control run with no hook (the file must be written), a blocked write with the file tool, a blocked write with the shell, and a held write that is approved and runs once. Results are published to `/compatibility`.

## Uninstall

```bash
dashclaw install gemini --uninstall
```

Removes the DashClaw extension and any DashClaw hooks in `settings.json`. Your other settings stay. The folder `~/.dashclaw/gemini-hooks/` is deleted. `~/.dashclaw/config.json` stays (remove it with `dashclaw logout`).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| The installer says the gemini program was not found. | Install Gemini CLI so that `gemini --version` works in the same terminal, then run the install again. It moves the hook from `settings.json` into the extension. |
| Gemini CLI did not accept the extension. | Check `security.allowedExtensions` in `~/.gemini/settings.json`. If it is set, it must allow this extension. |
| Every tool call is blocked with "DashClaw hook could not run". | Python could not start the hook. Check that Python 3.10 or newer is on PATH, then run the install again. |
| Nothing is recorded at `/decisions`. | Look for `hooksConfig` in the project `.gemini/settings.json` and in `~/.gemini/settings.json`, remove it, and restart Gemini CLI. |
