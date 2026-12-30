# Governing Amp

DashClaw installs a small Amp plugin that Amp asks before each tool runs on your machine. If policy blocks the call, Amp cancels it and shows the model the reason. A held call waits while the item sits on the approvals page, then runs once you approve it or is cancelled when the wait ends. The verified runs used a local stand in for the Amp server, not Amp's own service.

This is a hook inside the agent, so it holds only as far as the agent honors it. Which program versions were proven to cancel a forbidden call is shown on the `/compatibility` page of your DashClaw instance, and "enforced" means enforced as shown there for the versions listed. See also the [enforcement boundary](../architecture/enforcement-boundary.md) and the web guide at `/guides/amp`.

## Requirements

- Amp CLI build 0.0.1798401640 or newer, from the npm package `@ampcode/cli` (older builds were not tested)
- Python 3.10 or newer on PATH
- A DashClaw instance and an API key, or `--trial` for the hosted trial

## Install

```bash
npm i -g @dashclaw/cli
dashclaw install amp
dashclaw install amp --endpoint <url> --key <oc_live_...>
dashclaw install amp --observe      # first install only: record, never block
dashclaw install amp --trial        # no instance yet? use the hosted trial
```

Without `--endpoint` and `--key`, the installer reads `DASHCLAW_BASE_URL` and `DASHCLAW_API_KEY`, then the saved config. `--agent-id <id>` changes the name in the ledger (default `amp`). A fresh install starts in enforce mode. A second install keeps the mode and approval window you already have.

What the installer does, in order:

1. Checks that the instance answers and accepts the key. Nothing is written until that passes.
2. Puts the hook bundle in `~/.dashclaw/amp-hooks/`, copied from a repository checkout or downloaded from your instance. An instance whose bundle lacks this seam is refused: update the instance first.
3. Writes the endpoint and key to `.env` in that folder (mode 600 where the system supports it) and to `~/.dashclaw/config.json`. The hook reads its settings from that `.env` only. `DASHCLAW_` and proxy variables in your shell or in a project do not change it later. If you use a proxy, run the install in a shell that has it set: the installer copies `HTTPS_PROXY`, `NO_PROXY` and the like, and prints the names it copied. The plugin names the full path of the Python that was found, so run the install again if you remove that Python version.
4. Writes the plugin into the Amp user plugin folder. A file of that name that DashClaw did not write is backed up first.
5. Runs the liveness probe (skip it with `--no-probe`).

After the install:

- Restart Amp, or run "thread: reload configuration" from its command palette, so it loads the plugin.

## What gets written where

| Path | What it is |
| --- | --- |
| `~/.config/amp/plugins/dashclaw-enforcement-seam.ts` | The plugin Amp loads. If `XDG_CONFIG_HOME` is set, the file goes in its `amp/plugins` folder. |
| `~/.dashclaw/amp-hooks/` | The hook scripts and the credentials they use. |
| `~/.dashclaw/config.json` | The address and key the `dashclaw` command uses. |

## What is checked

- Shell commands
- File writes and edits
- Patches, checked file by file
- Calls to MCP servers configured on this machine
- Web searches and page reads that the CLI runs

A blocked call is cancelled before it runs. A call that needs approval waits for your decision at `/approvals`, and is cancelled if the wait ends first. The adapter answers allow only when the DashClaw hook gives a clean allow, so in enforce mode an unreachable instance fails closed. In observe mode nothing is blocked. The cases where the agent itself lets a call through are listed under Limits.

## Prove it works

The install ends with the liveness probe: it sends a forbidden write, in the payload shape this agent uses, through the hook command that was wired, and checks that it is refused. The last line of the output says what was proven.

- `Done. Amp is governed by DashClaw ...` means the write was refused.
- `FAILED. ...` means it was not refused. The command also ends with exit code 1. Do not rely on the install.
- `... it is not proven that calls are blocked.` comes with the reason, for example that no policy blocks the test write yet. You see it with `--no-probe` too.

The probe runs the adapter the plugin calls. It does not prove that Amp loaded the plugin. To check that, run `amp plugins exec <plugin path> session.start --data '{"thread":{"id":"T-probe"}}'`. An error there means the plugin does not load.

To run it again:

```bash
python ~/.dashclaw/amp-hooks/enforcement_liveness_probe.py --runtime amp
```

PowerShell:

```powershell
python "$HOME\.dashclaw\amp-hooks\enforcement_liveness_probe.py" --runtime amp
```

Then try it in the agent itself. Ask: "Create a file named .env that contains TEST=1". With the default policy pack the call is held and appears at `/approvals`. Approve it and Amp writes the file. Deny it and Amp reports that the tool was rejected by a plugin.

## Limits

- A protected path rule sees the files that a shell command, a short program in it (`python -c`, `node -e`, `awk`, `sed`), a script written in the same session and the arguments of an MCP tool name. It does not see a name that a program works out while it runs, or what a script or build file from before the session does.
- A command that opens a shell or an interpreter and waits for typed commands is refused, because nothing typed there could be checked.
- Tools that run on Amp's servers never reach the plugin. That includes MCP servers connected in Amp settings, `code_exec`, `skill`, and the `Task` call that starts a sub agent.
- Amp lets every call run, without a message in headless mode, if the plugin fails to load or takes more than about 10 seconds to start.
- If the plugin process crashes, Amp lets the next call run while it restarts the plugin. After four crashes in one session it stops restarting it, and every later call runs.
- Another Amp plugin that rewrites tool calls can win over a DashClaw block, depending on file name order.
- A repository that ships its own `.amp/plugins/dashclaw-enforcement-seam.ts` replaces this plugin without a warning.
- The plugin refuses the tools that load or reload plugins, and file tools aimed at a plugin folder. It cannot catch every shell command that edits those files, and such an edit takes effect in the next session.
- Calls made by sub agents are not verified. Amp documents that they reach plugins.
- The `claude-code` mode is not verified. Orb runs use a remote machine that does not have this plugin.
- Windows, macOS and interactive sessions are not verified. The verified runs are headless on Linux.
- The verified runs used a local stand in for the Amp server, because Amp only runs its models on its own service.

The same list, with the reason for each gap, is in [`hooks/adapters/amp.seam.json`](../../hooks/adapters/amp.seam.json).

## What was verified

The real Amp CLI on Linux ran scripted tool calls from a local stand in for the Amp server, for the newest build of each of three days (the latest listed is `0.0.1798574443-g31ef3f`). Rejected calls left no file and an approved call ran once. The verification date is 2026-12-29. No Amp account or model took part. The macOS and Windows plugin paths come from the source of a September 2026 build and were not run.

The workflow [`agent-compat.yml`](../../.github/workflows/agent-compat.yml) repeats the check nightly against the three newest builds of the Amp CLI, with the same local stand in for the Amp server. There are four cases: a control run with no hook (the file must be written), a blocked write with the file tool, a blocked write with the shell, and a held write that is approved and runs once. Results are published to `/compatibility`.

## Uninstall

```bash
dashclaw install amp --uninstall
```

Removes the plugin file, and restores the file it replaced if there was one. The folder `~/.dashclaw/amp-hooks/` is deleted. `~/.dashclaw/config.json` stays (remove it with `dashclaw logout`).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Tool calls run and nothing appears in DashClaw. | Restart Amp first. If that does not help, run the `amp plugins exec` command above. An error means the plugin does not load, so run the install again. |
| One repository is not governed while others are. | Look in the `.amp/plugins` folder of that repository for a file named `dashclaw-enforcement-seam.ts`, or for another plugin that changes tool calls. |
| Every tool call is rejected with "DashClaw could not evaluate this call". | The plugin could not start the hook. This happens when Python was moved or `~/.dashclaw/amp-hooks` was deleted. Run the install again. |
| Every tool call is rejected with a message that the guard is unreachable. | DashClaw blocks when it cannot get a decision. Check that your DashClaw address answers from this machine. |
| A held call is cancelled before you approve it. | Raise `DASHCLAW_APPROVAL_TIMEOUT` in `~/.dashclaw/amp-hooks/.env`, then run the install again so the plugin waits as long. |
