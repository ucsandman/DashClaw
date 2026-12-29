#!/usr/bin/env python3
"""JSONL filter for the effect engine. Same behaviour as app/lib/engine/cli.ts.

    python3 hooks/dashclaw_engine/cli.py [--time] < calls.jsonl > reports.jsonl

Input lines:  {"id": "...", "tool": "Bash", "input": {"command": "..."}, "ctx": {"cwd": "/work/app"}}
Output lines: {"id": "...", "report": {...}} with sorted keys; --time adds "us" (microseconds in analyze).
"""

import os
import sys

# Run as a script, sys.path[0] is this folder, where code.py would shadow the standard
# library module of the same name. Point it at the parent so the package imports cleanly.
_HERE = os.path.dirname(os.path.abspath(__file__))
if sys.path and os.path.abspath(sys.path[0] or ".") == _HERE:
    sys.path[0] = os.path.dirname(_HERE)
else:
    sys.path.insert(0, os.path.dirname(_HERE))

import json  # noqa: E402
import time  # noqa: E402

DEFAULT_CTX = {"cwd": "/work/project", "home": "/home/user"}


def main(argv):
    timed = "--time" in argv
    from dashclaw_engine.index import analyze

    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        row = json.loads(line)
        call = {"tool": row.get("tool"), "input": row.get("input")}
        ctx = row.get("ctx") or DEFAULT_CTX
        result = {"id": row.get("id")}
        t0 = time.perf_counter_ns()
        try:
            result["report"] = analyze(call, ctx)
        except Exception as err:  # the filter must answer every line
            result["error"] = type(err).__name__ + ": " + str(err)
        if timed:
            result["us"] = (time.perf_counter_ns() - t0) // 1000
        out.write(json.dumps(result, sort_keys=True, separators=(",", ":")) + "\n")
    out.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
