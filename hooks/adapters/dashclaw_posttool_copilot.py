#!/usr/bin/env python3
"""
DashClaw postToolUse / postToolUseFailure adapter for GitHub Copilot.

Closes the ledger row the pre hook opened. Always exits 0 and prints nothing:
Copilot would read stdout as a changed tool result.

Verified on the real CLI (1.0.129): a shell command that exits non zero still
arrives on postToolUse with resultType "success". Its exit code exists only in
the result text, as "<shellId: 0 completed with exit code 3>".

Stdlib only. Python 3.9+.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path
from typing import Any, Dict

sys.path.insert(0, str(Path(__file__).resolve().parent))

import dashclaw_seam as seam  # noqa: E402
from dashclaw_pretool_copilot import RUNTIME_ID, map_calls, parse_payload  # noqa: E402

SHELL_TOOLS = frozenset({"bash", "Bash", "powershell", "write_bash", "write_powershell"})
# Anchored to the end: command output earlier in the text may print anything.
_EXIT_CODE = re.compile(r"exit code (-?\d+)>?\s*\Z")


def tool_response(data: Dict[str, Any], tool: str) -> Dict[str, Any]:
    error = data.get("error")
    if error:
        message = error.get("message") if isinstance(error, dict) else error
        return {"error": str(message or "tool failed")}
    result = data.get("toolResult")
    if result is None:
        result = data.get("tool_result")
    if result is None:
        result = data.get("tool_response")
    if not isinstance(result, dict):
        return {"output": "" if result is None else str(result)}
    text = str(result.get("textResultForLlm") or result.get("text_result_for_llm") or "")
    response: Dict[str, Any] = {"output": text}
    if (result.get("resultType") or result.get("result_type") or "success") != "success":
        response["error"] = text or "tool failed"
    if tool in SHELL_TOOLS:
        found = _EXIT_CODE.search(text)
        if found:
            response["exit_code"] = int(found.group(1))
    return response


def main() -> int:
    data = seam.read_stdin_json()
    if data is None:
        return 0
    call = parse_payload(data)
    calls = map_calls(call)
    if calls:
        seam.run_posttool(
            calls,
            runtime_id=RUNTIME_ID,
            agent_id=seam.resolve_agent_id(RUNTIME_ID),
            tool_response=tool_response(data, call.tool),
            session_id=call.session_id,
            cwd=call.cwd,
            native_call_id=call.call_id,
        )
    return 0


if __name__ == "__main__":
    # The call already ran. A reporting failure must never surface in the agent.
    try:
        main()
    except Exception:  # noqa: BLE001
        pass
    sys.exit(0)
