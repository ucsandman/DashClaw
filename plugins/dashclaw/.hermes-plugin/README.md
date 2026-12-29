# DashClaw plugin for Hermes Agent

Governance skill for [Hermes Agent](https://hermes-agent.nousresearch.com/), plus **eight** shell-hook lifecycle adapters that wire Hermes into DashClaw's governance runtime, secret redactor, and code-session ingest pipeline.

Parallels the Codex plugin in `../.codex-plugin/` and the Claude Code installation in `.claude/`. All three share the same MCP server (`mcp-server/bin/dashclaw-mcp.js`) and the same skill directories under `../skills/`.

## What you get

**Skills** (registered as `dashclaw:governance`)
- `dashclaw-governance` — when to call guard, how to interpret decisions, action recording, session lifecycle.

**MCP tools** via `../.mcp.json` (same server as Codex and Claude Code) — guard check, action recording, approval wait, governed capability invocation, policy discovery, session tracking, Optimal Files preview/manifest, code-session resources.

**Slash commands** — `/dashclaw-status`, `/dashclaw-approvals`, `/dashclaw-policies`, `/dashclaw-session`.

**CLI** — `hermes dashclaw <setup|status|doctor|skills|policies>`. The `doctor` subcommand checks the environment, the hook scripts, what `config.yaml` really enforces, the skills and the API.

**Lifecycle hooks** (shell-hook delivery, declared in `hermes_config_snippet.yaml`)

| Hermes event | What it does |
|---|---|
| `pre_tool_call` | Guard check + action creation, for every tool except a short list that only reads. Blocks denied actions, waits for approval on `require_approval`. |
| `post_tool_call` | Records outcome + MCP health for the action. Never blocks. |
| `pre_llm_call` | Injects a one-line governance context (active policies, pending approvals, today's action count). Cached 5 min. |
| `on_session_start` | Pre-warms the pre_llm_call cache so the first turn already has fresh state. |
| `transform_tool_result` | Redacts API keys, JWTs, AWS / GitHub / Slack / Stripe / Anthropic / OpenAI tokens, and PEM private-key blocks from tool output before the model sees them. Never blocks. |
| `subagent_stop` | Records every `delegate_task` child exit as a DashClaw action with `action_type=subagent`, feeding the subagent-ROI dashboard. |

## Install

The fastest path is the bundled installer. From the DashClaw checkout root:

```powershell
# Windows PowerShell
.\scripts\install-hermes-plugin.ps1
```

```bash
# macOS / Linux
./scripts/install-hermes-plugin.sh
```

What the installer does:
1. Symlinks `plugins/dashclaw/.hermes-plugin` into `~/.hermes/plugins/dashclaw`.
2. Symlinks `plugins/dashclaw/skills` into `~/.hermes/skills/dashclaw` (Hermes auto-discovers skills there).
3. Sets `plugins.hook_callback_timeout` to 330. Hermes stops every hook after 30 seconds otherwise, which is too short to wait for an approval.
4. Writes the hooks block from `hermes_config_snippet.yaml` to `~/.hermes/config.yaml`, with `${DASHCLAW_REPO}` replaced by the absolute path of your checkout.
5. Prints an env-var checklist.

Run it again after every update, on Windows too. It replaces an older block in place and keeps the previous file as `config.yaml.dashclaw-backup`. Older blocks named tools Hermes does not have, so `write_file` and `patch` were never checked. A file can hold only one `hooks:` key: if yours already has hooks of your own, the installer stops and says what to add by hand.

Flags: `--force` overwrites an existing install; `--copy` (or `-Mode copy` on PowerShell) avoids symlinks. Symlinks on Windows require Developer Mode or an elevated shell.

### Manual install

If you'd rather not run the script:

```bash
export DASHCLAW_REPO=$(pwd)
ln -s "$DASHCLAW_REPO/plugins/dashclaw/.hermes-plugin" "$HOME/.hermes/plugins/dashclaw"
ln -s "$DASHCLAW_REPO/plugins/dashclaw/skills" "$HOME/.hermes/skills/dashclaw"

# Append `hermes_config_snippet.yaml` to ~/.hermes/config.yaml,
# replacing ${DASHCLAW_REPO} with the absolute path above. If the file already
# has a `hooks:` key, merge the entries into it. Hermes rejects a file with two.

hermes config set plugins.hook_callback_timeout 330
```

### Required env vars

```bash
export DASHCLAW_BASE_URL="https://your-instance.vercel.app"
export DASHCLAW_API_KEY="oc_live_..."        # workspace API key
export DASHCLAW_HERMES_AGENT_ID="hermes"  # optional; default "hermes" (beats the machine-ambient DASHCLAW_AGENT_ID)
```

You can also put these in `~/.hermes/.env`. Settings under `plugins.dashclaw.env:` in `config.yaml` do not reach the hooks.

`DASHCLAW_APPROVAL_TIMEOUT` is how many seconds a call waits for a decision before it is refused. It defaults to 30, and values above 240 are shortened to 240, because Hermes accepts at most 300 seconds for a hook.

### Enable + verify

```bash
hermes plugins enable dashclaw
hermes                       # start a session in a terminal and accept each hook, once
hermes dashclaw doctor       # every line under "Enforcement" has to say ok
```

**Until a hook is accepted, Hermes skips it, notes that only in its log, and runs every tool call unchecked.** Only a session in a terminal asks. For a gateway, a cron job or another machine without a terminal, set `hooks_auto_accept: true` in `~/.hermes/config.yaml` after you have read the commands. That accepts every hook in the file.

## What is checked

The matcher lists the tools that only read or only draw. Every other tool is checked, including MCP tools and tools a later Hermes adds. `fail_closed: true` makes Hermes cancel the call when the hook cannot start, crashes or times out.

The adapter gives DashClaw the names it uses for every agent. Use these in policies that list tools:

| Hermes tool | In DashClaw |
|---|---|
| `write_file` | `Write` |
| `patch` with one replacement | `Edit` |
| `patch` with a whole patch | `apply_patch`, with every file it adds, updates, deletes or moves |
| `terminal`, `execute_code`, `process_manage` writing to a process | `Bash` |
| anything else | its Hermes name, scored as an unknown tool |

A policy that lists tools can use either name: a rule for `terminal` and a rule for `Bash` both match a Hermes shell command. A DashClaw server older than this plugin only knows the Hermes name.

## How it differs from Claude Code / Codex

| Surface | Claude Code | Codex | Hermes |
|---|---|---|---|
| Hook delivery | `.claude/settings.json` | gateway-level | shell hooks in `~/.hermes/config.yaml` |
| Pre-LLM context injection | n/a | n/a | **yes** — `pre_llm_call` surfaces approvals + policies every turn |
| Secret redaction in tool output | n/a (only in file writes) | n/a | **yes** — `transform_tool_result` redacts 10 secret-pattern families |
| Subagent tracking | turn-distributed in JSONL parse | n/a | dedicated `subagent_stop` hook → `action_type=subagent` |
| Slash commands | n/a | n/a | `/dashclaw-status`, `/dashclaw-approvals`, `/dashclaw-policies` |
| CLI surface | `dashclaw` Node CLI | n/a | `hermes dashclaw doctor / status / setup / skills / policies` |

## Cache locations

| Path | Purpose |
|---|---|
| `~/.dashclaw/hermes/prellm_<session>.json` | pre_llm_call state cache (5-min TTL) |
| `~/.dashclaw/hermes/session_<session>.json` | on_session_start session metadata |
| `~/.dashclaw/hermes-hook-errors.log` | best-effort error log from all Hermes hooks |

All caches are session-scoped and harmless to delete.

## Known gaps

- **Python in `execute_code`** is scored and shown to the approver, but files it opens itself are not matched against protected paths.
- **Relative paths after a `cd`** in an earlier `terminal` call are read against the directory the session started in, which is all Hermes reports.
- **Tools DashClaw does not know** are recorded and scored, without a path a policy could match.
- **No settings, no governance.** With neither `DASHCLAW_BASE_URL` nor `DASHCLAW_API_KEY` set, the hooks let every call run. The doctor reports both.
- **`pre_llm_call` context injection** is a 500-char ceiling. If you want longer briefings, register a skill that the model can pull on demand instead.
- **`transform_tool_result` redaction** is pattern-based and intentionally conservative. It catches the most common API-key shapes; it does not attempt heuristic entropy scoring.

## Files

- `plugin.yaml` — Hermes plugin manifest.
- `__init__.py` — `register(ctx)` entry that wires skills, slash commands, and the `hermes dashclaw` CLI.
- `hermes_config_snippet.yaml` — shell-hook declarations appended to `~/.hermes/config.yaml`.
- `../skills/` — shared skill directories (also used by Codex).
- `../.mcp.json` — MCP server wiring (shared).
- `../../.hermes/hooks/` — the eight Python hook adapters (project-local, gated by `HERMES_ENABLE_PROJECT_PLUGINS=true`).
- `../../scripts/install-hermes-plugin.{ps1,sh}` — the installer. Both use `../../scripts/hermes_config_block.py` for `config.yaml`.
