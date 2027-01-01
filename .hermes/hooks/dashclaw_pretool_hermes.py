#!/usr/bin/env python3
"""
Hermes Agent pre_tool_call shell-hook adapter for DashClaw.

Hermes shell hooks deliver `tool_name`, `tool_input`, `session_id`, and
`extra` via JSON on stdin — the same field names Claude Code's PreToolUse
hook uses. So this adapter simply pipes stdin into the canonical
`hooks/dashclaw_pretool.py` script as a subprocess and translates
its exit code to Hermes's JSON response shape. The canonical hook knows
Hermes's own tool names (`terminal`, `write_file`, `patch`); see
TOOL_ALIASES in hooks/dashclaw_agent_intel/tool_recognizer.py.

Hermes response contract (stdout):
  - allow:        empty or `{}`
  - block:        `{"decision": "block", "reason": "..."}`
  - inject:       `{"context": "..."}`  (unused here)
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

# Resolve the canonical hook bundle relative to this adapter. The repository
# `.claude/hooks` directory is an installed copy and can drift; `hooks/` is the
# source that `npm run derive` mirrors into every supported distribution.
REPO_ROOT = Path(__file__).resolve().parents[2]
PRETOOL_SCRIPT = REPO_ROOT / "hooks" / "dashclaw_pretool.py"

# Hermes kills a shell hook at 300 seconds, the timeout in
# hermes_config_snippet.yaml, and then lets the tool run. So the approval wait
# and this adapter's own limit both stay under that, and the adapter answers
# first. DASHCLAW_GUARD_TIMEOUT is the limit of one request. The script reads it.
_MAX_APPROVAL_SECONDS = 270
DELEGATE_TIMEOUT_SECONDS = 290

# Lines the pretool prints about settings files before it gives its reason.
_NOTES = ("[DashClaw] Could not read ", "[DashClaw] Ignored ")


def _block(reason: str) -> int:
    lines = (reason or "DashClaw governance adapter failed").strip().splitlines()
    first_line = next((line for line in lines if not line.startswith(_NOTES)), lines[0])
    sys.stdout.write(json.dumps({"decision": "block", "reason": first_line[:500]}))
    return 0


def main() -> int:
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return _block("Invalid Hermes hook input; DashClaw could not evaluate this tool call")
    if not isinstance(payload, dict):
        return _block("Invalid Hermes hook input; expected one JSON object")

    if not PRETOOL_SCRIPT.exists():
        return _block("DashClaw delegate is missing; reinstall or refresh the Hermes plugin")

    # Declare the harness identity (roadmap v2.2): --agent-id beats the
    # machine-ambient DASHCLAW_AGENT_ID env var inside the target script, so
    # Hermes calls stay attributed to Hermes even when another harness
    # exported an id in the shared environment. The env override (not
    # setdefault) covers older target scripts without argv support.
    # Operators customize with DASHCLAW_HERMES_AGENT_ID.
    agent_id = os.environ.get("DASHCLAW_HERMES_AGENT_ID") or "hermes"
    env = dict(os.environ)
    env["DASHCLAW_AGENT_ID"] = agent_id
    try:
        if float(env.get("DASHCLAW_APPROVAL_TIMEOUT") or 0) > _MAX_APPROVAL_SECONDS:
            env["DASHCLAW_APPROVAL_TIMEOUT"] = str(_MAX_APPROVAL_SECONDS)
    except ValueError:
        env.pop("DASHCLAW_APPROVAL_TIMEOUT", None)

    reason = _evaluate(payload, agent_id, env)
    if reason is not None:
        return _block(reason)

    # Exact successful delegate completion is the only allow path.
    sys.stdout.write("{}")
    return 0


def _evaluate(payload: dict, agent_id: str, env: dict):
    """Run the canonical hook once. None means allowed; a string is the block reason."""
    try:
        proc = subprocess.run(
            [sys.executable, str(PRETOOL_SCRIPT), "--agent-id", agent_id],
            input=json.dumps(payload).encode("utf-8"),
            capture_output=True,
            env=env,
            timeout=DELEGATE_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        return "DashClaw delegate timed out; tool execution was interrupted"
    except (OSError, ValueError) as exc:
        return "DashClaw delegate failed to start: " + str(exc)

    # Existing script convention: exit 0 = allow, exit 2 = block.
    # stderr carries the user-facing reason on a block.
    if proc.returncode == 2:
        reason = (proc.stderr.decode("utf-8", errors="replace") or "Blocked by DashClaw policy").strip()
        # Hermes truncates very long reasons; first line is the most useful.
        return reason

    if proc.returncode != 0:
        reason = proc.stderr.decode("utf-8", errors="replace").strip()
        return (
            "DashClaw delegate exited unexpectedly"
            + ((": " + reason) if reason else "")
        )

    # Ordinary canonical allows emit no stdout. `{}` is accepted for forward
    # compatibility with explicit no-op responses. Any other payload is not a
    # Hermes response and must not be treated as permission; in particular,
    # Claude's updatedInput containment response cannot safely be discarded.
    delegate_stdout = proc.stdout.decode("utf-8", errors="replace").strip()
    if delegate_stdout:
        try:
            delegate_result = json.loads(delegate_stdout)
        except json.JSONDecodeError:
            return "DashClaw delegate returned malformed output"
        if delegate_result != {}:
            return "DashClaw delegate returned an unsupported success response"
    return None


if __name__ == "__main__":
    sys.exit(main())
