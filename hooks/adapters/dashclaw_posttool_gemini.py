#!/usr/bin/env python3
"""
Gemini CLI AfterTool adapter: reports the outcome of a call that ran.

Always exits 0 and prints nothing. Gemini acts on AfterTool output (a deny
hides the tool result from the model), and this hook only records.
"""

from __future__ import annotations

import os
import re
import sys
from typing import Any, Dict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dashclaw_seam as seam  # noqa: E402
from dashclaw_pretool_gemini import RUNTIME_ID, map_calls, working_dir, workspace_dir  # noqa: E402

# Gemini states a non zero exit code as a line after the command output, followed
# at most by its own trailer lines. Anchored to the end so a command that prints
# "Exit Code: 1" itself is not recorded as a failure.
EXIT_CODE_LINE = re.compile(
    r"^Exit Code: (\d+)(?:\n(?:Signal|Background PIDs|Process Group PGID): .*)*\s*(?:</untrusted_context>)?\s*\Z",
    re.MULTILINE,
)


def _text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return _text(value.get("text"))
    if isinstance(value, list):
        return "\n".join(filter(None, map(_text, value)))
    return ""


def outcome(payload: Dict[str, Any]) -> Dict[str, Any]:
    response = payload.get("tool_response")
    if not isinstance(response, dict):
        return {}
    text = _text(response.get("llmContent"))
    out: Dict[str, Any] = {"output": text}
    if payload.get("tool_name") == "run_shell_command":
        code = EXIT_CODE_LINE.search(text)
        if code:
            out["exit_code"] = int(code.group(1))
    error = response.get("error")
    if error:
        out["error"] = str(error.get("message") or error) if isinstance(error, dict) else str(error)
    return out


def body() -> int:
    payload = seam.read_stdin_json()
    if payload is None:
        return 0
    seam.run_posttool(
        map_calls(payload),
        runtime_id=RUNTIME_ID,
        agent_id=seam.resolve_agent_id(RUNTIME_ID),
        tool_response=outcome(payload),
        session_id=payload.get("session_id"),
        cwd=working_dir(payload),
        workspace=workspace_dir(payload),
    )
    return 0


if __name__ == "__main__":
    # The call already ran, so there is nothing left to cancel on a failure.
    sys.exit(seam.guarded_main(body, lambda _reason: 0))
