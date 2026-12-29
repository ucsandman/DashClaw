#!/usr/bin/env python3
"""
DashClaw post tool adapter for opencode.

The installed plugin runs this after a tool call that was allowed, with the
same payload the pre tool adapter saw plus the outcome:
    "result": opencode's tool result ({"output": ..., "metadata": {"exit": 0}},
              or the raw MCP result {"content": [...], "isError": false})
    "error":  the message, when the tool itself threw

Reporting only. It always exits 0 and prints nothing.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dashclaw_seam as seam  # noqa: E402
from dashclaw_pretool_opencode import RUNTIME_ID, canonical_calls, working_dir  # noqa: E402


def tool_response(payload):
    if payload.get("error"):
        return {"error": str(payload["error"])}
    result = payload.get("result")
    if not isinstance(result, dict):
        return {}
    response = {}
    metadata = result.get("metadata")
    if isinstance(metadata, dict) and isinstance(metadata.get("exit"), int):
        response["exit_code"] = metadata["exit"]
    if result.get("output") is not None:
        response["output"] = str(result["output"])
    for key in ("content", "isError"):
        if key in result:
            response[key] = result[key]
    return response


def main():
    payload = seam.read_stdin_json()
    if payload is None:
        return
    seam.run_posttool(
        canonical_calls(payload),
        runtime_id=RUNTIME_ID,
        agent_id=seam.resolve_agent_id(RUNTIME_ID),
        tool_response=tool_response(payload),
        session_id=payload.get("sessionID"),
        cwd=working_dir(payload),
        workspace=payload.get("cwd"),
        native_call_id=payload.get("callID"),
    )


if __name__ == "__main__":
    try:
        main()
    except BaseException:  # noqa: BLE001, an outcome report never fails a call
        pass
    sys.exit(0)
