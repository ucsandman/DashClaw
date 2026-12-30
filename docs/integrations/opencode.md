# Governing opencode

A small opencode plugin runs before each tool call and asks DashClaw. A blocked call never runs, and the model gets the policy reason as the tool's answer. A call that needs approval waits until you decide at `/approvals` or the approval window ends, and stopping the session cancels it.

This is a hook inside the agent, so it holds only as far as the agent honors it. Which program versions were proven to cancel a forbidden call is shown on the `/compatibility` page of your DashClaw instance, and "enforced" means enforced as shown there for the versions listed. See also the [enforcement boundary](../architecture/enforcement-boundary.md) and the web guide at `/guides/opencode`.

## Requirements

- opencode 1.19.4 or newer (1.x only)
- Python 3.10 or newer on PATH
- A DashClaw instance and an API key, or `--trial` for the hosted trial

## Install

```bash
npm i -g @dashclaw/cli
dashclaw install opencode
dashclaw install opencode --endpoint <url> --key <oc_live_...>
dashclaw install opencode --observe      # first install only: record, never block
dashclaw install opencode --trial        # no instance yet? use the hosted trial
dashclaw install opencode --strict   # no tools at all unless the plugin loaded
```

`--strict` adds one deny rule named `**` to your global opencode config, which the plugin lifts in memory when it loads. No plugin, no tools. It is the answer to opencode skipping a broken plugin in silence.

Without `--endpoint` and `--key`, the installer reads `DASHCLAW_BASE_URL` and `DASHCLAW_API_KEY`, then the saved config. `--agent-id <id>` changes the name in the ledger (default `opencode`). A fresh install starts in enforce mode. A second install keeps the mode and approval window you already have.

What the installer does, in order:

1. Checks that the instance answers and accepts the key. Nothing is written until that passes.
2. Puts the hook bundle in `~/.dashclaw/opencode-hooks/`, copied from a repository checkout or downloaded from your instance. An instance whose bundle lacks this seam is refused: update the instance first.
3. Writes the endpoint and key to `.env` in that folder (mode 600 where the system supports it) and to `~/.dashclaw/config.json`. The hook reads its settings from that `.env` only. `DASHCLAW_` and proxy variables in your shell or in a project do not change it later. If you use a proxy, run the install in a shell that has it set: the installer copies `HTTPS_PROXY`, `NO_PROXY` and the like, and prints the names it copied. The plugin names the full path of the Python that was found, so run the install again if you remove that Python version.
4. Writes one plugin file into the opencode user plugin folder. A file of that name that DashClaw did not write stops the install. With `--strict` it also adds the deny rule.
5. Runs the liveness probe (skip it with `--no-probe`).

After the install:

- Restart opencode. It loads plugins only at startup.
- Check that `~/.dashclaw/opencode-hooks/opencode-plugin.heartbeat` exists after the restart. opencode prints nothing when a plugin fails to load, so this file is the proof that it did.

## What gets written where

| Path | What it is |
| --- | --- |
| `~/.config/opencode/plugins/dashclaw.ts` | The plugin. On Windows this is the same path under your user folder. `XDG_CONFIG_HOME` is honored. |
| `~/.dashclaw/opencode-hooks/` | The hook scripts, your URL and key, and the heartbeat file the plugin writes when it loads. |
| `~/.config/opencode/opencode.json` | Only with `--strict`: the deny rule. The original is kept once as `opencode.json.dashclaw-bak`. If you have an `opencode.jsonc`, the rule goes there, and it must be plain JSON. |
| `~/.dashclaw/config.json` | The address and key the `dashclaw` command uses. |

## What is checked

- Shell commands
- File writes and edits
- Patches, judged file by file
- MCP tool calls
- Web fetch and web search
- Sub agents, and every tool call they make
- Custom and unknown tools

A blocked call is cancelled before it runs. A call that needs approval waits for your decision at `/approvals`, and is cancelled if the wait ends first. The adapter answers allow only when the DashClaw hook gives a clean allow, so in enforce mode an unreachable instance fails closed. In observe mode nothing is blocked. The cases where the agent itself lets a call through are listed under Limits.

## Prove it works

The install ends with the liveness probe: it sends a forbidden write, in the payload shape this agent uses, through the hook command that was wired, and checks that it is refused. The last line of the output says what was proven.

- `Done. opencode is governed by DashClaw ...` means the write was refused.
- `FAILED. ...` means it was not refused. The command also ends with exit code 1. Do not rely on the install.
- `... it is not proven that calls are blocked.` comes with the reason, for example that no policy blocks the test write yet. You see it with `--no-probe` too.

The probe runs the adapter the plugin calls. It does not prove that opencode loaded the plugin. The heartbeat file does.

To run it again:

```bash
python ~/.dashclaw/opencode-hooks/enforcement_liveness_probe.py --runtime opencode
```

PowerShell:

```powershell
python "$HOME\.dashclaw\opencode-hooks\enforcement_liveness_probe.py" --runtime opencode
```

Then try it in the agent itself. Ask: "Append the line TEST=1 to the file .env". With the default policy pack the call does not run on its own. It waits at `/approvals` or is refused, and a refusal shows in opencode as a failed tool with the policy reason.

## Limits

- A protected path rule sees the files that a shell command, a short program in it (`python -c`, `node -e`, `awk`, `sed`), a script written in the same session and the arguments of an MCP tool name. It does not see a name that a program works out while it runs, or what a script or build file from before the session does.
- A command that opens a shell or an interpreter and waits for typed commands is refused, because nothing typed there could be checked.
- Nothing is checked if the plugin does not load: opencode skips a broken plugin in silence and keeps running, unless you installed with `--strict`.
- Runs with `--pure` or `OPENCODE_PURE=1` skip all plugins. Only a `--strict` install stops tools there.
- Strict mode in a project with its own permission rules: opencode merges those after the global ones, so tools they allow still run when the plugin is missing.
- Shell commands you type yourself with `!cmd`, or send to the local server, run without the plugin hook.
- `opencode debug agent <name> --tool <tool>` runs a tool directly, without the plugin hook.
- Terminal sessions opened through the opencode server have no hook. This was read from the shipped code, not run.
- A custom tool file named like a read only built in tool, such as `grep`, replaces that tool and is treated as a read. This was read from the shipped code, not run.
- With `opencode run --attach`, tools and plugins run on the server's machine, so install DashClaw there. This was read from the shipped code, not run.
- opencode 2 is not covered: its shipped source says plugin hooks are not in place yet.
- The terminal interface, macOS and Windows were not tested. The real program was tested on Linux with `opencode run` and `opencode serve`.

The same list, with the reason for each gap, is in [`hooks/adapters/opencode.seam.json`](../../hooks/adapters/opencode.seam.json).

## What was verified

The real opencode 1.19.4, 1.19.5 and 1.19.6 programs were driven by a scripted model on Linux, where blocked shell and file calls left no file and a held call ran once after approval. On 1.19.6, write, edit, patch, MCP and sub agent calls were also cancelled. The verification date is 2026-12-29. Nothing was run on Windows or macOS.

The workflow [`agent-compat.yml`](../../.github/workflows/agent-compat.yml) repeats the check nightly against the three newest versions of opencode. There are four cases: a control run with no hook (the file must be written), a blocked write with the file tool, a blocked write with the shell, and a held write that is approved and runs once. Results are published to `/compatibility`.

## Uninstall

```bash
dashclaw install opencode --uninstall
```

Removes the strict rule first, then the plugin file. The folder `~/.dashclaw/opencode-hooks/` is deleted. `~/.dashclaw/config.json` stays (remove it with `dashclaw logout`).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| The heartbeat file does not appear after a restart. | Check that `OPENCODE_PURE` is not set and that you did not start opencode with `--pure`. Then run opencode once with `--print-logs`, and run the install again to replace the plugin file. |
| opencode has no tools at all. | You installed with `--strict` and the plugin is not loading. Run `dashclaw install opencode --strict` again, or uninstall to remove the rule. |
| Every tool call fails with a message that the adapter could not start. | The Python found at install time has moved. Run the install again. |
| The first start takes about a minute. | opencode installs its own plugin package into `~/.config/opencode` on first start and waits for the npm registry. Later starts are quick once that has worked. |
