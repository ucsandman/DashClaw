#!/usr/bin/env python3
"""Hook half of the /stops harness.

Reads a JSON list of literal tool calls on stdin ([{id, tool, input}, ...])
and prints, for each one, the guard context the real PreToolUse hook builds
for it. Nothing here grades a command: every value comes from the functions
hooks/dashclaw_pretool.py runs in main(), called in the same order.

No network call is made and nothing is executed. The literal commands are
only ever passed to the hook's classifiers as text.

Reference environment (fixed so the output is the same on every machine):
  DASHCLAW_WORKSPACE = /home/dev/project   the agent's working directory
  HOME               = /home/dev
  every other DASHCLAW_* variable unset    the hook's shipped defaults apply
  an empty disk without links              the hook lists what `rm -rf /` would
                                           delete, which is this machine's files

Run by scripts/stops/generate.mjs and by hooks/tests/test_stops_hook_contexts.py.
"""

import contextlib
import json
import os
import sys
from unittest import mock

REFERENCE_ENV = {
    "DASHCLAW_DISABLE_DOTENV": "1",
    "DASHCLAW_WORKSPACE": "/home/dev/project",
    "HOME": "/home/dev",
    "USERPROFILE": "/home/dev",
}


def _prepare_environment():
    """Pin the environment BEFORE the hook is imported. The hook reads its
    configuration into module constants at import time."""
    for key in list(os.environ):
        if key.startswith("DASHCLAW_"):
            del os.environ[key]
    os.environ.update(REFERENCE_ENV)
    # The hook reads --agent-id from argv. Keep argv bare so the shipped
    # default identity (claude-code) applies.
    sys.argv = sys.argv[:1]


def _load_hook():
    here = os.path.dirname(os.path.abspath(__file__))
    hooks_dir = os.path.normpath(os.path.join(here, "..", "..", "hooks"))
    sys.path.insert(0, hooks_dir)
    import dashclaw_pretool  # noqa: E402  (import after environment is pinned)
    return dashclaw_pretool


@contextlib.contextmanager
def _empty_disk():
    """While the hook reads a command, no file, folder or link exists."""
    with mock.patch("os.walk", lambda *a, **k: iter(())), mock.patch("glob.iglob", lambda *a, **k: iter(())), \
            mock.patch("os.path.isdir", lambda path: False), mock.patch("os.path.exists", lambda path: False), \
            mock.patch("os.path.islink", lambda path: False), mock.patch("os.path.realpath", os.path.abspath):
        yield


def build_context(hook, tool_name, tool_input):
    """Steps 1 to 4 of the hook's main(), in main()'s order.

    Returns {"governed": False} when the hook would exit before calling the
    guard, otherwise {"governed": True, "context": <the POST /api/guard body>}.

    Left out on purpose, because they are per-call values with no effect on
    the verdict: idempotency_key (derived from the harness tool_use_id) and
    the folded execution claim (claim_execution, attempt_id).
    """
    from dashclaw_agent_intel import classify_tool

    data = {"tool_name": tool_name, "tool_input": tool_input}
    tool_info = classify_tool(tool_name, tool_input)
    if not tool_info["governed"]:
        return {"governed": False, "category": tool_info["category"]}

    with _empty_disk():
        enrichment = hook._enrich_tool(tool_name, tool_input, tool_info)
    context = hook._build_guard_context(tool_name, tool_info, enrichment, tool_input)
    hook._attach_harness_session(context)
    hook._attach_attestation(context, data)
    hook._attach_autoscan_content(context, tool_name, tool_input)
    hook._attach_subagent_provenance(context, data, tool_name)
    hook._attach_client_capabilities(context, tool_name, tool_input)
    return {"governed": True, "context": context}


def main():
    _prepare_environment()
    hook = _load_hook()
    runs = json.loads(sys.stdin.read())
    out = {}
    for run in runs:
        out[run["id"]] = build_context(hook, run["tool"], run["input"])
    json.dump(
        {"referenceEnv": REFERENCE_ENV, "contexts": out},
        sys.stdout,
        sort_keys=True,
        ensure_ascii=False,
    )
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
