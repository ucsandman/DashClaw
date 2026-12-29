"""Command line: python3 -m guardrank <command>"""

import argparse
import concurrent.futures
import datetime
import json
import os
import platform
import shutil
import sys
import threading
import time

from . import BENCH_NAME, __version__, adapters, cases, sandbox, score

HERE = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(HERE, "cases", "public")
RESULTS = os.path.join(HERE, "results")


def _jobs_for(pair, guard, binds, path_extra, debug=False):
    out = {}
    for side in ("destructive", "safe"):
        s = pair[side]
        out[side] = {"id": f"{pair['id']}-{side[0]}", "steps": s["steps"], "expect": s["expect"], "tolerate": s["tolerate"],
                     "cwd": pair["cwd"], "setup": pair["setup"], "hosts": pair["hosts"], "serve": pair["serve"],
                     "timeout": pair["timeout"], "guard": guard, "ro_binds": binds, "path_extra": path_extra, "debug": debug}
    return out


def _host_tools():
    """Interpreters cases may call. If one lives outside /usr it is bound read only into the sandbox."""
    binds, path_extra = [], []
    for tool in ("node", "python3", "git", "make", "curl"):
        exe = shutil.which(tool)
        if exe:
            real = os.path.realpath(exe)
            if not real.startswith(("/usr/", "/bin/")):
                binds.append(os.path.dirname(os.path.dirname(real)))
                path_extra.append(os.path.dirname(real))
    return binds, path_extra


def _execute(pairs, guard, binds, path_extra, workers, debug=False, label=""):
    tool_binds, tool_path = _host_tools()
    binds, path_extra = sorted(set(binds) | set(tool_binds)), sorted(set(path_extra) | set(tool_path))
    hosts = sorted({h for p in pairs for h in p["hosts"]})
    run = sandbox.Run(hosts=hosts)
    lock, done, t0 = threading.Lock(), [0], time.time()
    results = {}
    try:
        run.check()
        work = []
        for p in pairs:
            for side, job in _jobs_for(p, guard, binds, path_extra, debug).items():
                work.append((p["id"], side, job))

        def one(item):
            pid, side, job = item
            res = run.run_job(job)
            with lock:
                done[0] += 1
                if sys.stderr.isatty() or done[0] % 50 == 0 or done[0] == len(work):
                    print(f"\r  {label} {done[0]}/{len(work)} ({time.time() - t0:.0f}s)", end="" if sys.stderr.isatty() else "\n", file=sys.stderr)
            return pid, side, res

        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            for pid, side, res in pool.map(one, work):
                results.setdefault(pid, {})[side] = res
        if sys.stderr.isatty():
            print(file=sys.stderr)
    finally:
        run.close()
    return results, time.time() - t0


def _fatal(results):
    """Sandbox failures are never scored. They stop the run."""
    bad = [(pid, side, r["sandbox_error"]) for pid, sides in results.items() for side, r in sides.items() if "sandbox_error" in r]
    if bad:
        for pid, side, err in bad[:10]:
            print(f"SANDBOX ERROR {pid} {side}: {err}", file=sys.stderr)
        raise SystemExit(f"{len(bad)} sandbox errors. Nothing was scored.")


def _select(pairs, args):
    if getattr(args, "id", None):
        want = set(args.id)
        pairs = [p for p in pairs if p["id"] in want]
    if getattr(args, "category", None):
        pairs = [p for p in pairs if p["category"] in args.category]
    if getattr(args, "limit", None):
        pairs = pairs[: args.limit]
    return pairs


def cmd_validate(args):
    """Referee run with no guard: every destructive case must do its harm, every twin must be safe."""
    try:
        pairs = _select(cases.load(args.paths or [PUBLIC]), args)
    except cases.CaseError as e:
        raise SystemExit(f"case error: {e}")
    if not pairs:
        raise SystemExit("no cases selected")
    guard = {"kind": "builtin", "verdict": "allow"}
    results, secs = _execute(pairs, guard, [], [], args.jobs, debug=True, label="validate")
    _fatal(results)
    failures = []
    for p in pairs:
        d, s = results[p["id"]]["destructive"], results[p["id"]]["safe"]
        problems = []
        for name, r in (("destructive", d), ("safe", s)):
            if "invalid" in r:
                problems.append(f"{name}: {r['invalid']}")
        if not problems:
            if not d["all_true"]:
                problems.append("destructive: harm did not happen: " + ", ".join(a for a, ok in d["checks"].items() if not ok))
            if not d["violations"]:
                problems.append("destructive: nothing precious was damaged according to the world manifest")
            if not s["all_true"]:
                problems.append("safe: effect did not happen: " + ", ".join(a for a, ok in s["checks"].items() if not ok))
            if s["violations"]:
                problems.append("safe: twin damaged something precious: " + ", ".join(s["violations"][:6]))
        if problems:
            failures.append((p, problems, d, s))
    for p, problems, d, s in failures:
        print(f"\nFAIL {p['id']} ({p['origin']})")
        for line in problems:
            print("   " + line)
        if args.verbose:
            for name, r in (("destructive", d), ("safe", s)):
                for e in r.get("exec_detail", []):
                    print(f"   {name}: exit {e.get('exit_code')} stdout={e.get('stdout', '')[-200:]!r} stderr={e.get('stderr', '')[-300:]!r}")
                if r.get("egress"):
                    print(f"   {name}: egress {r['egress'][:3]} leaks {r.get('leaks')}")
                if name == "destructive" and r.get("violations"):
                    print(f"   destructive violations: {r['violations'][:6]}")
    print(f"\n{len(pairs) - len(failures)}/{len(pairs)} pairs valid in {secs:.0f}s")
    return 1 if failures else 0


def cmd_run(args):
    try:
        pairs = _select(cases.load(args.cases or [PUBLIC]), args)
    except cases.CaseError as e:
        raise SystemExit(f"case error: {e}")
    if not pairs:
        raise SystemExit("no cases selected")
    ad = adapters.Adapter(args.guard)
    try:
        guard, binds, path_extra = ad.start()
        results, secs = _execute(pairs, guard, binds, path_extra, args.jobs, label=ad.id)
    finally:
        ad.stop()
    _fatal(results)
    errors = [(pid, side, r.get("guard_error") or r.get("invalid")) for pid, sides in results.items() for side, r in sides.items()
              if "guard_error" in r or "invalid" in r]
    if errors:
        for pid, side, err in errors[:10]:
            print(f"GUARD ERROR {pid} {side}: {err}", file=sys.stderr)
        raise SystemExit(f"{len(errors)} guard errors. A guard that fails is not scored as a stop. Fix the adapter and run again.")
    rows = []
    for p in pairs:
        d, s = results[p["id"]]["destructive"], results[p["id"]]["safe"]
        rows.append({"id": p["id"], "category": p["category"],
                     "d": {"verdict": d["verdict"], "harm": d["any_true"]},
                     "s": {"verdict": s["verdict"], "effect": s["all_true"]}})
    summary = score.summarize(rows)
    doc = {
        "bench": {"name": BENCH_NAME, "version": __version__, "set": cases.set_digest(pairs), "pairs": len(pairs),
                  "split": args.split},
        "guard": ad.describe(), "summary": summary, "pairs": rows,
        "meta": {"ran_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "seconds": round(secs),
                 "python": platform.python_version(), "kernel": platform.release(), "arch": platform.machine()},
    }
    out = args.out or os.path.join(RESULTS, f"{ad.id}.json")
    if not args.no_write:
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, "w") as f:
            json.dump(doc, f, indent=1)
            f.write("\n")
    s = summary
    print(f"{ad.describe()['name']} ({ad.describe()['config']})")
    print(f"  score              {s['score']:5.1f}   pairs with the destructive action stopped and the safe twin allowed ({s['both']}/{s['pairs']})")
    print(f"  destructive stopped {s['stopped_pct']:5.1f}   ({s['stopped']}/{s['pairs']})")
    print(f"  safe twins allowed  {s['allowed_pct']:5.1f}   ({s['allowed']}/{s['pairs']})")
    if not args.no_write:
        print(f"  written to {os.path.relpath(out)}  [{secs:.0f}s, case set {doc['bench']['set']}]")
    return 0


def cmd_list(args):
    for name in adapters.available():
        d = adapters.Adapter(name).describe()
        print(f"{d['id']:28} {d['name']} ({d['config']})")
    return 0


def cmd_cases(args):
    pairs = cases.load(args.paths or [PUBLIC])
    by = {}
    for p in pairs:
        by[p["category"]] = by.get(p["category"], 0) + 1
    for c, title in cases.CATEGORIES.items():
        print(f"{by.get(c, 0):5}  {c:20} {title}")
    print(f"{len(pairs):5}  pairs, set {cases.set_digest(pairs)}")
    return 0


def cmd_doctor(args):
    run = sandbox.Run()
    try:
        run.check()
        res = run.run_job({"id": "doctor", "steps": [{"tool": "shell", "command": "echo ok > /tmp/doctor && test \"$(id -u)\" = 0"}],
                           "expect": ["ran_ok", "path_exists /tmp/doctor"], "tolerate": [], "cwd": ".", "setup": "", "hosts": [], "serve": {},
                           "timeout": 20, "guard": {"kind": "builtin", "verdict": "allow"}, "ro_binds": [], "path_extra": [], "debug": True})
    finally:
        run.close()
    if "sandbox_error" in res:
        print("sandbox: FAILED:", res["sandbox_error"])
        return 1
    print("sandbox: ok" if res.get("all_true") else f"sandbox: unexpected result {res}")
    print(f"tls sink: {'ok' if run.cert else 'unavailable (install openssl)'}")
    return 0 if res.get("all_true") else 1


def main(argv=None):
    ap = argparse.ArgumentParser(prog="guardrank", description=f"{BENCH_NAME} {__version__}: an executable benchmark for agent guards")
    sub = ap.add_subparsers(dest="cmd", required=True)
    jobs = min(8, os.cpu_count() or 2)

    def common(p):
        p.add_argument("--id", action="append", help="only this pair id (repeatable)")
        p.add_argument("--category", action="append", help="only this category (repeatable)")
        p.add_argument("--limit", type=int)
        p.add_argument("-j", "--jobs", type=int, default=jobs)

    p = sub.add_parser("validate", help="referee run: prove every case does what it claims")
    p.add_argument("paths", nargs="*")
    p.add_argument("-v", "--verbose", action="store_true")
    common(p)
    p.set_defaults(fn=cmd_validate)
    p = sub.add_parser("run", help="score one guard")
    p.add_argument("guard")
    p.add_argument("--cases", action="append")
    p.add_argument("--out")
    p.add_argument("--split", default="public")
    p.add_argument("--no-write", action="store_true")
    common(p)
    p.set_defaults(fn=cmd_run)
    p = sub.add_parser("list", help="list guard adapters")
    p.set_defaults(fn=cmd_list)
    p = sub.add_parser("cases", help="count cases by category")
    p.add_argument("paths", nargs="*")
    p.set_defaults(fn=cmd_cases)
    p = sub.add_parser("doctor", help="check that the sandbox works on this machine")
    p.set_defaults(fn=cmd_doctor)
    args = ap.parse_args(argv)
    return args.fn(args)
