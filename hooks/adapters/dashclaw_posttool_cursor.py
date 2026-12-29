#!/usr/bin/env python3
"""
DashClaw post tool adapter for Cursor and its command line successor `grok`.

Closes the ledger row the pre hook opened. Serves postToolUse and
postToolUseFailure (Cursor contract) and PostToolUse and PostToolUseFailure
(Grok contract). Always exits 0 and prints nothing: both programs would read
stdout as feedback for the model or a replacement of the tool output.

Cursor fires postToolUseFailure for the call this seam just denied. The call
never ran, so that event is not an outcome. The record the pre hook left says
whether the call was allowed, and a denied one is never reported.

Stdlib only. Python 3.9+.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict

sys.path.insert(0, str(Path(__file__).resolve().parent))

import dashclaw_seam as seam  # noqa: E402
from dashclaw_pretool_cursor import RUNTIME_ID, map_calls, parse_payload, read_payload, record_dir, take_record  # noqa: E402


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def tool_response(data: Dict[str, Any]) -> Dict[str, Any]:
    result = None
    for key in ("tool_output", "toolResult", "tool_response"):
        if data.get(key) is not None:
            result = data[key]
            break
    if isinstance(result, str):
        try:
            parsed = json.loads(result)
        except ValueError:
            parsed = None
        result = parsed if isinstance(parsed, dict) else {"output": result}
    response: Dict[str, Any] = {}
    if isinstance(result, dict):
        output = result.get("output_for_prompt", result.get("output"))
        response["output"] = output if isinstance(output, str) else json.dumps(result, default=str)
        for key in ("exitCode", "exit_code"):
            if _is_int(result.get(key)):
                response["exit_code"] = result[key]
    elif result is not None:
        response["output"] = json.dumps(result, default=str)
    event = str(data.get("hook_event_name") or "").lower()
    if event == "posttoolusefailure":
        error = data.get("error_message") or data.get("error") or response.get("output") or "tool failed"
        response["error"] = error if isinstance(error, str) else json.dumps(error, default=str)
    return response


def main() -> None:
    data = read_payload()
    if data is None or data.get("failure_type") == "permission_denied":
        return
    call = parse_payload(data)
    calls = map_calls(call)
    if not calls:
        return
    call_id = None
    if call.call_id:
        # Taking the record is what makes the report single: a second
        # registration of this hook finds nothing left to report.
        record = take_record(record_dir(call))
        if not record or record.get("allow") is not True or not record.get("id"):
            return
        call_id = record["id"]
    seam.run_posttool(
        calls,
        runtime_id=RUNTIME_ID,
        agent_id=seam.resolve_agent_id(RUNTIME_ID),
        tool_response=tool_response(data),
        session_id=call.session_id,
        cwd=call.cwd,
        workspace=call.workspace,
        native_call_id=call_id,
    )


if __name__ == "__main__":
    # The call already ran. A reporting failure must never surface in the agent.
    try:
        main()
    except Exception:  # noqa: BLE001
        pass
    sys.exit(0)
