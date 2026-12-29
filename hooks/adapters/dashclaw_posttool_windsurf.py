#!/usr/bin/env python3
"""
Windsurf post tool adapter: reports the outcome of a call that ran.

Takes `PostToolUse` (Devin CLI, Devin Desktop) and the older `post_run_command`,
`post_write_code` and `post_mcp_tool_use`. Always exits 0 and prints nothing.

When Devin CLI fires both generations for one call, the older one finds no
queued id (its pre hook answered from the PreToolUse verdict) and reports
nothing, so the outcome is recorded once.
"""

from __future__ import annotations

import os
import re
import sys
from typing import Any, Dict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dashclaw_seam as seam  # noqa: E402
from dashclaw_pretool_windsurf import (  # noqa: E402
    RUNTIME_ID, SHELL_TOOLS, is_legacy, map_calls, native_call_id, session_id, working_dir, workspace_dir,
)

# The program states the exit code as the last line of the exec output. Anchored
# to the end, so a command that prints such a line itself is not misread.
EXIT_CODE_LINE = re.compile(r"^Exit code: (-?\d+)\s*\Z", re.MULTILINE)


def outcome(payload: Dict[str, Any]) -> Dict[str, Any]:
    if is_legacy(payload):
        info = payload.get("tool_info")
        result = info.get("mcp_result") if isinstance(info, dict) else None
        return {"output": str(result)} if result else {}
    response = payload.get("tool_response")
    if not isinstance(response, dict):
        return {}
    text = str(response.get("output") or "")
    out: Dict[str, Any] = {"output": text}
    if payload.get("tool_name") in SHELL_TOOLS:
        code = EXIT_CODE_LINE.search(text)
        if code:
            out["exit_code"] = int(code.group(1))
    if response.get("error"):
        out["error"] = str(response["error"])
    elif response.get("success") is False:
        out["error"] = "the tool reported a failure"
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
        session_id=session_id(payload),
        cwd=working_dir(payload),
        workspace=workspace_dir(),
        native_call_id=native_call_id(payload),
    )
    return 0


if __name__ == "__main__":
    # The call already ran, so there is nothing left to cancel on a failure.
    sys.exit(seam.guarded_main(body, lambda _reason: 0))
