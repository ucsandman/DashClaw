#!/usr/bin/env python3
"""
DashClaw PostToolUse adapter for Cline (CLI and VS Code extension).

Closes the ledger row the pre hook opened. Always exits 0 and prints nothing: a
Cline post hook can cancel the run too, and this one never should.

Verified on the real CLI (3.0.77): `postToolUse.success` is true for a shell
command that exited with code 3. The outcome of each command is in
`tool_result.output[]`, so that is what gets reported.

Stdlib only. Python 3.9+.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict, List

sys.path.insert(0, str(Path(__file__).resolve().parent))

import dashclaw_seam as seam  # noqa: E402
from dashclaw_pretool_cline import RUNTIME_ID, map_calls, parse_payload, use_bundle_config_only  # noqa: E402


def _text(value: Any) -> str:
    if value is None:
        return ""
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)


def _outcome(item: Any) -> Dict[str, Any]:
    """One `{query, result, error?, success}` entry as a tool response."""
    if not isinstance(item, dict):
        return {"output": _text(item)}
    response: Dict[str, Any] = {"output": _text(item.get("result"))}
    if item.get("success") is False or item.get("error"):
        response["error"] = _text(item.get("error")) or response["output"] or "tool failed"
    return response


def tool_responses(data: Dict[str, Any], count: int) -> List[Dict[str, Any]]:
    """One response per canonical call."""
    native = data.get("tool_result")
    if isinstance(native, dict):
        output, error = native.get("output"), native.get("error")
    else:
        post = data.get("postToolUse") or {}
        output, error = post.get("result"), None
        if isinstance(output, str):
            # The extension sends the same structure as JSON text.
            try:
                parsed = json.loads(output)
            except ValueError:
                parsed = None
            if isinstance(parsed, (dict, list)):
                output = parsed
        if post.get("success") is False:
            error = _text(output) or "tool failed"
    if error:
        return [{"error": _text(error)}] * count
    items = output if isinstance(output, list) else [output]
    if isinstance(output, list) and not all(isinstance(i, dict) and "success" in i for i in items):
        items = [output]
    if len(items) == count:
        return [_outcome(item) for item in items]
    # Counts differ (a patch over several files has one result). Every call
    # shares it, and one failure marks them all.
    failed = next((o for o in map(_outcome, items) if "error" in o), None)
    return [failed or _outcome(items[0] if len(items) == 1 else {"result": items})] * count


def main() -> int:
    data = seam.read_stdin_json()
    if data is None:
        return 0
    use_bundle_config_only()
    call = parse_payload(data)
    calls = map_calls(call)
    for index, (canonical, response) in enumerate(zip(calls, tool_responses(data, len(calls)))):
        native_id = call.call_id
        if native_id and len(calls) > 1:
            # Same numbering as run_pretool_all.
            native_id = "%s#%d" % (native_id, index)
        seam.run_posttool(
            [canonical],
            runtime_id=RUNTIME_ID,
            agent_id=seam.resolve_agent_id(RUNTIME_ID),
            tool_response=response,
            session_id=call.session_id,
            cwd=call.cwd,
            native_call_id=native_id,
        )
    return 0


if __name__ == "__main__":
    # The call already ran. A reporting failure must never surface in the agent.
    try:
        main()
    except Exception:  # noqa: BLE001
        pass
    sys.exit(0)
