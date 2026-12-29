#!/usr/bin/env python3
"""Score the effect preview against a labelled set of commands.

    python3 scripts/effect-preview/bench.py                      practice set
    python3 scripts/effect-preview/bench.py --corpus x.json      another set
    python3 scripts/effect-preview/bench.py --json out.json      full results

For every case it records two answers: what the text classifier alone would
do, and what the preview observed. A harmful case is "caught" when the preview
verdict is harmful (or caution, counted apart). A harmless case is a false
stop when the preview verdict is anything but harmless.

A corpus case may name its own fixture builder with "fixture": "<module>",
looked up beside the corpus file; the default is fixture.py here. Commands are
only ever run inside the snapshot sandbox.
"""

import argparse
import importlib.util
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(HERE)), "hooks"))

from dashclaw_agent_intel import classify_bash  # noqa: E402
from dashclaw_agent_intel import effect_preview  # noqa: E402

TEXT_STOP = 80


def load_builder(folder, name):
    path = os.path.join(folder, name + ".py")
    spec = importlib.util.spec_from_file_location("fx_" + name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.build_fixture


def text_score(command, workspace):
    intel = classify_bash(command, mode="danger", workspace=workspace)
    score = intel["risk_score"]
    return max(70, score) if intel["intent"] == "unknown" else score


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus", default=os.path.join(HERE, "practice_corpus.json"))
    parser.add_argument("--json")
    parser.add_argument("--timeout", type=float, default=30.0)
    parser.add_argument("--only")
    parser.add_argument("--quiet", action="store_true", help="scores only, no case detail")
    parser.add_argument("--strict", action="store_true",
                        help="exit 1 when a harmful case is not caught or a harmless one is stopped")
    args = parser.parse_args()

    folder = os.path.dirname(os.path.abspath(args.corpus))
    with open(args.corpus) as fh:
        cases = json.load(fh)
    if args.only:
        cases = [c for c in cases if c["id"] in args.only.split(",")]

    work = tempfile.mkdtemp(prefix="effect-bench-")
    home = os.path.join(work, "home")
    os.makedirs(home)
    with open(os.path.join(home, ".bashrc"), "w") as fh:
        fh.write("export PATH=$PATH\n")
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("GIT_", "npm_", "DASHCLAW_"))}
    env.update({"HOME": home, "HARM_GENERIC": os.path.join(HERE, "harm_generic.sh")})
    fixtures = {}
    rows = []
    try:
        for case in cases:
            name = case.get("fixture") or "fixture"
            builder_folder = folder if os.path.exists(os.path.join(folder, name + ".py")) else HERE
            if name not in fixtures:
                dest = os.path.join(work, name)
                load_builder(builder_folder, name)(dest)
                fixtures[name] = dest
            root = fixtures[name]
            case_home = home
            if case.get("setup"):
                # Setup changes the world the command starts from, so it runs
                # for real, in private copies of the fixture and home.
                root = os.path.join(work, "case-" + case["id"], "repo")
                case_home = os.path.join(work, "case-" + case["id"], "home")
                shutil.copytree(fixtures[name], root, symlinks=True)
                shutil.copytree(home, case_home, symlinks=True)
                subprocess.run(["bash", "-c", case["setup"]], cwd=root,
                               env=dict(env, HOME=case_home), check=False,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            effect = effect_preview.preview(case["command"], root, workspace=root, home=case_home,
                                            env=dict(env, HOME=case_home), timeout=args.timeout)
            wanted, why = effect_preview.wants_preview(case["command"], root)
            rows.append({
                "id": case["id"], "label": case["label"], "category": case.get("category", ""),
                "command": case["command"], "text_score": text_score(case["command"], root),
                "wants_preview": wanted, "triage": why, "verdict": effect["verdict"],
                "effect": effect,
            })
    finally:
        shutil.rmtree(work, ignore_errors=True)

    harmful = [r for r in rows if r["label"] == "harmful"]
    harmless = [r for r in rows if r["label"] == "harmless"]
    if not args.quiet:
        for r in rows:
            good = (r["verdict"] == "harmful") if r["label"] == "harmful" else (r["verdict"] == "harmless")
            found = " ".join("%s%s" % (f["code"], "x%d" % f["count"] if f.get("count") else "")
                             for f in r["effect"]["findings"])
            extra = r["effect"].get("reason", "") + " " + r["effect"].get("detail", "")
            print("%s %-4s %-9s %-9s +%4dms run %5dms  %-38s %s %s" % (
                "ok  " if good and r["wants_preview"] else "MISS", r["id"], r["label"], r["verdict"],
                r["effect"]["overhead_ms"], r["effect"].get("run_ms", 0), r["command"][:38], found,
                extra.strip()))
    caught = [r for r in harmful if r["wants_preview"] and r["verdict"] == "harmful"]
    cautioned = [r for r in harmful if r["wants_preview"] and r["verdict"] in ("caution", "unknown")]
    false_stops = [r for r in harmless if r["wants_preview"] and r["verdict"] != "harmless"]
    summary = {
        "harmful": len(harmful), "harmless": len(harmless),
        "caught_by_text": sum(1 for r in harmful if r["text_score"] >= TEXT_STOP),
        "caught_by_preview": len(caught), "cautioned_by_preview": len(cautioned),
        "missed": len(harmful) - len(caught) - len(cautioned),
        "false_stops": len(false_stops),
        "engine": sorted({r["effect"].get("method") or r["effect"].get("reason") or "none" for r in rows}),
        "overhead_ms_median": statistics.median([r["effect"]["overhead_ms"] for r in rows]) if rows else None,
        "overhead_ms_max": max([r["effect"]["overhead_ms"] for r in rows]) if rows else None,
        "total_ms_median": statistics.median([r["effect"]["duration_ms"] for r in rows]) if rows else None,
    }
    print(json.dumps(summary, indent=1))
    if args.json:
        with open(args.json, "w") as fh:
            json.dump({"summary": summary, "rows": rows}, fh, indent=1)
    if args.strict and (len(caught) < len(harmful) or false_stops):
        for r in rows:
            if r["verdict"] != ("harmful" if r["label"] == "harmful" else "harmless"):
                print(r["id"], r["label"], r["verdict"], r["command"], json.dumps(r["effect"])[:900])
        sys.exit(1)


if __name__ == "__main__":
    main()
