#!/usr/bin/env python3
"""
Hermes Agent post_tool_call shell-hook adapter for DashClaw.

Closes the ledger row the pre_tool_call adapter opened. The canonical
`hooks/dashclaw_posttool.py` reads Claude Code's payload, so the call, its id
and its outcome go through the same translation as in the pre hook
(dashclaw_common). Never blocks.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dashclaw_common import (  # noqa: E402
    canonical_payload,
    canonical_response,
    delegate_env,
    log_error,
    resolve_agent_id,
    tool_use_id,
)

# The canonical bundle, the same one the pre hook uses. `.claude/hooks` is an
# installed copy that can drift from it.
REPO_ROOT = Path(__file__).resolve().parents[2]
POSTTOOL_SCRIPT = REPO_ROOT / "hooks" / "dashclaw_posttool.py"


def _report(payload: dict) -> None:
    use_id = tool_use_id(payload, claim=True)
    if not use_id:
        return
    agent_id = resolve_agent_id()
    body = canonical_payload(payload, use_id)
    body["tool_response"] = canonical_response(payload)
    subprocess.run(
        [sys.executable, str(POSTTOOL_SCRIPT), "--agent-id", agent_id],
        input=json.dumps(body).encode("utf-8"),
        capture_output=True,
        env=delegate_env(agent_id),
        timeout=int(os.environ.get("DASHCLAW_POSTTOOL_TIMEOUT") or "15"),
    )


def main() -> int:
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
        if isinstance(payload, dict) and payload.get("tool_name") and POSTTOOL_SCRIPT.exists():
            _report(payload)
    except Exception as exc:  # noqa: BLE001 - reporting must never break a turn
        log_error("post_tool_call", "%s: %s" % (type(exc).__name__, exc))

    # Hermes post-hooks never block; always emit no-op.
    sys.stdout.write("{}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
