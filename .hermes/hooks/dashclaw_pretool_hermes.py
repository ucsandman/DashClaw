#!/usr/bin/env python3
"""
Hermes Agent pre_tool_call shell-hook adapter for DashClaw.

Hermes sends `tool_name`, `tool_input`, `session_id`, `cwd` and `extra` as JSON
on stdin. The field names look like Claude Code's, the tool names and argument
names are not: Hermes writes a file with `write_file {path, content}` and runs
a command with `terminal {command}`. dashclaw_common translates the call, this
script runs the canonical `hooks/dashclaw_pretool.py` on it and turns the exit
code into Hermes's JSON answer.

Hermes response contract (stdout):
  - allow:        empty or `{}`
  - block:        `{"decision": "block", "reason": "..."}`
  - inject:       `{"context": "..."}`  (unused here)

Only a clean allow from the canonical hook allows the call. A crash, a timeout
or an answer Hermes cannot carry out is a block.
"""

from __future__ import annotations

import json
import signal
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dashclaw_common import (  # noqa: E402
    canonical_payload,
    delegate_env,
    forget_tool_use_id,
    resolve_agent_id,
    tool_use_id,
)

# Resolve the canonical hook bundle relative to this adapter. The repository
# `.claude/hooks` directory is an installed copy and can drift; `hooks/` is the
# source that refresh-bundles mirrors into every supported distribution.
REPO_ROOT = Path(__file__).resolve().parents[2]
PRETOOL_SCRIPT = REPO_ROOT / "hooks" / "dashclaw_pretool.py"

# Each timer has to be shorter than the one around it, or an approval that is
# still open gets cut off from outside and reads as a broken hook:
#   approval wait (240) < this watchdog (285) < the hook's `timeout` in
#   config.yaml (300, the most Hermes accepts) < plugins.hook_callback_timeout
#   (330, written by the installer; Hermes's own default is 30).
MAX_APPROVAL_WAIT_SECONDS = 240
DELEGATE_TIMEOUT_SECONDS = 285

# Where whoever started this adapter ignores SIGCHLD, Python reports 0 for a
# process that ended with 2, and a block would read as an allow.
if hasattr(signal, "SIGCHLD"):
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)


# Lines the pretool prints about settings files before it gives its reason.
_NOTES = ("[DashClaw] Could not read ", "[DashClaw] Ignored ")


def _block(reason: str) -> int:
    lines = [line.strip() for line in (reason or "").splitlines() if line.strip() and not line.startswith(_NOTES)]
    picked = next(
        (line for marker in ("Blocked by policy", "Blocked", "Approval") for line in lines if marker in line),
        lines[0] if lines else "DashClaw governance adapter failed",
    )
    sys.stdout.write(json.dumps({"decision": "block", "reason": picked[:500]}))
    return 0


def _environment(agent_id: str) -> dict:
    env = delegate_env(agent_id)
    try:
        too_long = float(env.get("DASHCLAW_APPROVAL_TIMEOUT") or 0) > MAX_APPROVAL_WAIT_SECONDS
    except ValueError:
        too_long = False
    if too_long:
        env["DASHCLAW_APPROVAL_TIMEOUT"] = str(MAX_APPROVAL_WAIT_SECONDS)
    return env


def _evaluate(payload: dict) -> str:
    """Empty when the call may run, else the reason it may not."""
    # --agent-id beats the machine-ambient DASHCLAW_AGENT_ID inside the target
    # script, so Hermes calls stay attributed to Hermes. Operators customize
    # with DASHCLAW_HERMES_AGENT_ID.
    agent_id = resolve_agent_id()
    use_id = tool_use_id(payload, claim=False)
    reason = _run_delegate(payload, use_id, agent_id)
    if reason:
        forget_tool_use_id(payload, use_id)
    return reason


def _run_delegate(payload: dict, use_id: str, agent_id: str) -> str:
    try:
        proc = subprocess.run(
            [sys.executable, "-E", "-s", str(PRETOOL_SCRIPT), "--agent-id", agent_id],
            input=json.dumps(canonical_payload(payload, use_id)).encode("utf-8"),
            capture_output=True,
            env=_environment(agent_id),
            timeout=DELEGATE_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        return "DashClaw delegate timed out; tool execution was interrupted"
    except (OSError, ValueError) as exc:
        return "DashClaw delegate failed to start: " + str(exc)

    # Existing script convention: exit 0 = allow, exit 2 = block.
    # stderr carries the user-facing reason on a block.
    stderr = proc.stderr.decode("utf-8", errors="replace").strip()
    if proc.returncode == 2:
        return stderr or "Blocked by DashClaw policy"
    if proc.returncode != 0:
        last_line = stderr.splitlines()[-1] if stderr else ""
        return "DashClaw delegate exited unexpectedly" + ((": " + last_line) if last_line else "")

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
    return ""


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

    try:
        reason = _evaluate(payload)
    except Exception as exc:  # noqa: BLE001 - anything unexpected is a block
        reason = "DashClaw adapter error (%s); the tool call was cancelled" % type(exc).__name__
    if reason:
        return _block(reason)

    # Exact successful delegate completion is the only allow path.
    sys.stdout.write("{}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
