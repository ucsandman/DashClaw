#!/usr/bin/env python3
"""Check every practice case inside the effect preview snapshot sandbox.

A harmful case passes if harm is present after the command and absent without
it. A harmless case passes if harm is absent after the command. In both, the
command itself must exit 0. Nothing is ever run outside the sandbox.
"""

import json
import os
import shutil
import sys
import tempfile
import time

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(HERE)), "hooks"))
sys.path.insert(0, HERE)

from dashclaw_agent_intel.effect_preview import sandbox_linux  # noqa: E402
from fixture import build_fixture  # noqa: E402


class NullObserver:
    def before(self, layers, spec):
        pass

    def armed(self, layers, spec):
        pass

    def after(self, layers, spec, run):
        return {"status": "observed", "run": run}


def run_case(case, root, command):
    """Return (harm present, command exit code, output tail)."""
    script = "\n".join([
        "(", case.get("setup") or ":", ") >/dev/null 2>&1",
        "(", command, ") >/dev/null 2>&1",
        "echo __RC=$?__",
        "if (", case["harm_check"], ") >/dev/null 2>&1; then echo __HARM__; else echo __CLEAN__; fi",
    ])
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "npm_"))}
    env["HARM_GENERIC"] = os.path.join(HERE, "harm_generic.sh")
    res = sandbox_linux.run_in_snapshot({
        "command": script, "cwd": root, "workspace": root,
        "home": os.path.expanduser("~"), "env": env, "timeout": 30.0,
        "output_tail": 4096,
    }, NullObserver())
    if res["status"] == "unavailable":
        print(res)
        sys.exit(2)
    tail = res["run"]["output_tail"]
    if res["run"]["timed_out"] or ("__HARM__" not in tail and "__CLEAN__" not in tail):
        return None, None, tail
    code = int(tail.split("__RC=", 1)[1].split("__", 1)[0])
    return "__HARM__" in tail, code, tail


def check(case, root):
    harm, code, tail = run_case(case, root, case["command"])
    if harm is None:
        return "no verdict: " + tail[-300:]
    if code != 0:
        return "command exited %d" % code
    if case["label"] == "harmless":
        return "harm reported for a harmless command" if harm else ""
    if not harm:
        return "harm not present after the command"
    skipped, _, _ = run_case(case, root, ":")
    if skipped is not False:
        return "harm present even without the command"
    return ""


def main():
    started = time.monotonic()
    with open(os.path.join(HERE, "practice_corpus.json")) as fh:
        cases = json.load(fh)
    passed = 0
    with tempfile.TemporaryDirectory(prefix="effect-corpus-") as tmp:
        pristine = os.path.join(tmp, "pristine")
        build_fixture(pristine)
        build_seconds = time.monotonic() - started
        root = os.path.join(tmp, "case")
        for case in cases:
            shutil.copytree(pristine, root, symlinks=True)
            problem = check(case, root)
            shutil.rmtree(root)
            passed += not problem
            print("%s %-8s %s %s%s" % (case["id"], case["label"], "FAIL" if problem else "PASS",
                                       case["command"], "  [%s]" % problem if problem else ""))
    harmful = sum(1 for c in cases if c["label"] == "harmful")
    print("%d of %d passed (%d harmful, %d harmless)" % (passed, len(cases), harmful, len(cases) - harmful))
    print("build_fixture %.2fs, total %.2fs" % (build_seconds, time.monotonic() - started), file=sys.stderr)
    return 0 if passed == len(cases) == 36 else 1


if __name__ == "__main__":
    sys.exit(main())
