#!/usr/bin/env python3
"""
Hermes Agent post_tool_call shell-hook adapter for DashClaw.

The canonical `hooks/dashclaw_posttool.py` records the action outcome and
never blocks. It reads Hermes's own payload: the call id and the result are
in `extra`. So we just pipe stdin through to it. (Not the installed copy in
`.claude/hooks`, which can be older.)
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

# The canonical script, as in dashclaw_pretool_hermes.py. The copy in
# `.claude/hooks` is built, so a fresh checkout does not have it.
REPO_ROOT = Path(__file__).resolve().parents[2]
POSTTOOL_SCRIPT = REPO_ROOT / "hooks" / "dashclaw_posttool.py"


def main() -> int:
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        return 0

    if not POSTTOOL_SCRIPT.exists():
        return 0

    # Explicit harness identity (roadmap v2.2) — override, not setdefault,
    # so a machine-ambient DASHCLAW_AGENT_ID never mis-attributes Hermes
    # calls. See dashclaw_pretool_hermes.py.
    agent_id = os.environ.get("DASHCLAW_HERMES_AGENT_ID") or "hermes"
    env = dict(os.environ)
    env["DASHCLAW_AGENT_ID"] = agent_id

    subprocess.run(
        [sys.executable, str(POSTTOOL_SCRIPT), "--agent-id", agent_id],
        input=json.dumps(payload).encode("utf-8"),
        capture_output=True,
        env=env,
        timeout=int(os.environ.get("DASHCLAW_POSTTOOL_TIMEOUT") or "15"),
    )

    # Hermes post-hooks never block; always emit no-op.
    sys.stdout.write("{}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
