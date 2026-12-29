#!/usr/bin/env python3
"""
OpenHands PostToolUse adapter: reports the outcome of a call that ran.

Always exits 0 and prints nothing. This hook only records.
"""

from __future__ import annotations

import os
import sys
from typing import Any, Dict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dashclaw_seam as seam  # noqa: E402
from dashclaw_pretool_openhands import RUNTIME_ID, map_calls, working_dir  # noqa: E402


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    blocks = content if isinstance(content, list) else []
    return "\n".join(b["text"] for b in blocks if isinstance(b, dict) and isinstance(b.get("text"), str) and b["text"])


def outcome(payload: Dict[str, Any]) -> Dict[str, Any]:
    response = payload.get("tool_response")
    if not isinstance(response, dict):
        return {}
    text = _text(response.get("content"))
    out: Dict[str, Any] = {"output": text}
    code = response.get("exit_code")
    # OpenHands reports -1 for a command that is still running, which is not a failure.
    if isinstance(code, int) and not isinstance(code, bool) and code >= 0:
        out["exit_code"] = code
    elif response.get("is_error"):
        out["error"] = text or "The tool reported an error"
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
    )
    return 0


if __name__ == "__main__":
    # The call already ran, so there is nothing left to cancel on a failure.
    sys.exit(seam.guarded_main(body, lambda _reason: 0))
