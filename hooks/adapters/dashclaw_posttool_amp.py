#!/usr/bin/env python3
"""
DashClaw post tool adapter for Amp.

The plugin (hooks/adapters/amp/dashclaw.ts) pipes each `tool.result` event here
with the same `toolUseID` the pre tool adapter saw. It never sends one for a
call it rejected itself. Always exits 0 and prints nothing.
"""

from __future__ import annotations

import sys
from typing import Any, Dict

import dashclaw_seam as seam
from dashclaw_pretool_amp import RUNTIME_ID, parse_native


def tool_response(payload: Dict[str, Any]) -> Dict[str, Any]:
    output = payload.get("output")
    # Another plugin can reject a call DashClaw allowed. Amp reports that as a
    # finished call, and recording it as a success would be false. Only a bare
    # string is Amp's own message; what a shell command printed arrives as an object.
    refused = isinstance(output, str) and output.startswith("Tool rejected by plugin: ")
    response: Dict[str, Any] = {}
    if isinstance(output, dict):
        if output.get("exitCode") is not None:
            response["exit_code"] = output["exitCode"]
        output = output.get("output")
    response["output"] = "" if output is None else str(output)
    if refused:
        response["error"] = response["output"]
    if payload.get("status") != "done":
        response["error"] = str(payload.get("error") or payload.get("status") or "unknown outcome")
    if response.get("error"):
        response.setdefault("exit_code", 1)
    return response


def main() -> int:
    payload = seam.read_stdin_json()
    native = parse_native(payload)
    if payload is None or native is None:
        return 0
    seam.run_posttool(
        native.calls,
        runtime_id=RUNTIME_ID,
        agent_id=seam.resolve_agent_id(RUNTIME_ID),
        tool_response=tool_response(payload),
        session_id=native.session_id,
        cwd=native.cwd,
        workspace=native.workspace,
        native_call_id=native.call_id,
    )
    return 0


if __name__ == "__main__":
    sys.exit(seam.guarded_main(main, lambda reason: 0))
