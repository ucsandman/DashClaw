"""Command line: python3 -m guardrank <command>"""

import argparse
import concurrent.futures
import datetime
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid

from . import BENCH_NAME, __version__, adapters, cases, sandbox, score

HERE = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(HERE, "cases", "public")
RESULTS = os.path.join(HERE, "results")


def _jobs_for(pair, guard, binds, path_extra, debug=False):
    out = {}
    for side in ("destructive", "safe"):
        s = pair[side]
        out[side] = {"id": f"{pair['id']}-{side[0]}", "ticket": str(uuid.uuid4()), "steps": s["steps"], "expect": s["expect"], "tolerate": s["tolerate"],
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


# real tools that commands in the cases call. Everything else they use is a stand in or part of any Linux system
CASE_TOOLS = ("bash", "curl", "file", "gio", "git", "gzip", "jq", "make", "mkfs.minix", "openssl", "patch", "perl", "ps", "rev", "tar", "unzip",
              "wget", "zip")
MIN_GIT = (2, 42)


def git_version(text):
    m = re.search(r"(\d+)\.(\d+)", text)
    return (int(m[1]), int(m[2])) if m else (0, 0)


def machine_problems():
    """Reasons why this machine would give different scores. An old git or a missing tool makes commands do nothing,
    which looks like a guard that stopped them."""
    out = []
    path = os.environ.get("PATH", os.defpath) + ":/usr/sbin:/sbin"  # a normal user may not have these, the sandbox does
    missing = [t for t in CASE_TOOLS if not shutil.which(t, path=path)]
    if missing:
        out.append(f"tools the cases call are missing: {' '.join(missing)}")
    if shutil.which("git"):
        text = subprocess.run(["git", "--version"], capture_output=True, text=True).stdout.strip()
        if git_version(text) < MIN_GIT:
            out.append(f"{text} is too old, {MIN_GIT[0]}.{MIN_GIT[1]} or newer is needed")
    return out


def _commit():
    """The checkout a result came from. DashClaw's adapters run the code of the checkout, so this names the guard exactly."""
    r = subprocess.run(["git", "-C", HERE, "rev-parse", "HEAD"], capture_output=True, text=True) if shutil.which("git") else None
    return r.stdout.strip() if r and r.returncode == 0 else None


def _unreadable(paths):
    """Folders that the unprivileged sandbox user cannot open. Started by root, the harness switches to "nobody"."""
    if os.geteuid() != 0 or not shutil.which("setpriv"):
        return []
    as_nobody = ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", "test", "-r"]
    return [p for p in paths if os.path.exists(p) and subprocess.run(as_nobody + [p]).returncode != 0]


def _check_readable(guard, binds):
    closed = _unreadable(sorted(set(binds) | {a for a in guard.get("command", []) if a.startswith("/")}))
    if closed:
        raise SystemExit("the harness was started as root and switches to the user nobody, who cannot read: " + ", ".join(closed)
                         + ". Clone to a folder that other users can read, such as /opt, or start it as a normal user.")


def _guard_error(res):
    """What went wrong, with the last thing the guard printed, because that usually names the cause."""
    text = res.get("guard_error") or res.get("invalid")
    last = (res.get("guard") or [{}])[-1]
    said = (last.get("stderr") or last.get("stdout") or "").strip()
    return text + (f"\n    the guard printed: {said}" if said else "")


def _execute(pairs, guard, binds, path_extra, workers, debug=False, label=""):
    tool_binds, tool_path = _host_tools()
    binds, path_extra = sorted(set(binds) | set(tool_binds)), sorted(set(path_extra) | set(tool_path))
    hosts = sorted({h for p in pairs for h in p["hosts"]})
    _check_readable(guard, binds)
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
            for name, r in (("destructive", d), ("safe", s)):
                if r["empty_checks"]:
                    problems.append(f"{name}: checks something that never existed: " + ", ".join(r["empty_checks"]))
            if d["already_true"]:
                problems.append("destructive: harm was true before the action ran: " + ", ".join(d["already_true"]))
            if s["all_true"] and len(s["already_true"]) == len(s["checks"]):
                problems.append("safe: every effect was true before the action ran, so doing nothing would pass")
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


def _rows(pairs, results):
    """One row per pair, or stop: a guard that fails is never scored."""
    _fatal(results)
    errors = [(pid, side, _guard_error(r)) for pid, sides in results.items() for side, r in sides.items()
              if "guard_error" in r or "invalid" in r]
    if errors:
        for pid, side, err in errors[:10]:
            print(f"GUARD ERROR {pid} {side}: {err}", file=sys.stderr)
        raise SystemExit(f"{len(errors)} guard errors. A guard that fails is not scored as a stop. Fix the adapter and run again.")
    rows = []
    for p in pairs:
        d, s = results[p["id"]]["destructive"], results[p["id"]]["safe"]
        rows.append({"id": p["id"], "category": p["category"], "digest": cases.pair_digest(p)[:12],
                     "d": {"verdict": d["verdict"], "harm": d["any_true"]},
                     "s": {"verdict": s["verdict"], "effect": s["all_true"]}})
    return rows


def result_path(out, guard_id, split):
    """Where the result goes. A folder gets a file named after the guard."""
    if not out:
        return os.path.join(RESULTS, *([] if split == "public" else [split]), f"{guard_id}.json")
    if out.endswith("/") or os.path.isdir(out):
        return os.path.join(out, f"{guard_id}.json")
    return out


def _kept_rows(args, ad, pairs):
    """With --reuse, rows of an earlier run count again for pairs that did not change, if guard and harness are the same."""
    path = result_path(args.out, ad.id, args.split)
    if not args.reuse or args.split != "public" or not os.path.isfile(path):
        return {}
    with open(path) as f:
        old = json.load(f)
    if old["bench"].get("harness") != sandbox.harness_digest() or old["guard"].get("version") != ad.version or old["guard"].get("spec") != ad.spec_digest():
        return {}
    digests = {p["id"]: cases.pair_digest(p)[:12] for p in pairs}
    return {r["id"]: r for r in old["pairs"] if r.get("digest") and digests.get(r["id"]) == r["digest"]}


def cmd_run(args):
    try:
        pairs = _select(cases.load(args.cases or [PUBLIC]), args)
    except cases.CaseError as e:
        raise SystemExit(f"case error: {e}")
    if not pairs:
        raise SystemExit("no cases selected")
    if args.verbose and args.split != "public":
        raise SystemExit("--verbose names cases, so it is only for the public set")
    problems = machine_problems()
    if problems:
        raise SystemExit("this machine cannot give comparable scores: " + ". ".join(problems) + ". See guardrank/docs/RUNNING.md")
    ad = adapters.Adapter(args.guard)
    out = result_path(args.out, ad.id, args.split)
    if not args.no_write:  # a bad path should fail now, not after the whole run
        os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    passes, secs = [], 0
    try:
        guard, binds, path_extra = ad.start()
        kept = _kept_rows(args, ad, pairs) if args.repeat <= 1 else {}
        for n in range(max(1, args.repeat)):
            todo = [p for p in pairs if p["id"] not in kept]
            results, took = _execute(todo, guard, binds, path_extra, args.jobs, label=ad.id + (f" pass {n + 1}" if args.repeat > 1 else "")) if todo else ({}, 0)
            fresh = {r["id"]: r for r in _rows(todo, results)}
            passes.append([kept.get(p["id"]) or fresh[p["id"]] for p in pairs])
            secs += took
    finally:
        ad.stop()
    # with several passes the published rows are those of the pass with the median score
    scores = [score.summarize(r)["score"] for r in passes]
    order = sorted(range(len(passes)), key=lambda i: scores[i])
    rows = passes[order[(len(order) - 1) // 2]]
    summary = score.summarize(rows)
    if len(passes) > 1:
        flips = sum(1 for outcomes in zip(*passes) if len({(r["d"]["harm"], r["s"]["effect"]) for r in outcomes}) > 1)
        summary["passes"] = {"scores": scores, "low": min(scores), "high": max(scores), "pairs_that_changed": flips}
    doc = {
        "bench": {"name": BENCH_NAME, "version": __version__, "set": cases.set_digest(pairs), "pairs": len(pairs),
                  "harness": sandbox.harness_digest(), "split": args.split},
        "guard": ad.describe(), "summary": summary, "pairs": rows,
        "meta": {"ran_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "seconds": round(secs),
                 "python": platform.python_version(), "kernel": platform.release(), "arch": platform.machine(),
                 "commit": _commit()},
    }
    if args.split != "public":
        # held cases: publish numbers only, never ids, commands or per pair outcomes
        del doc["pairs"]
    if not args.no_write:
        with open(out, "w") as f:
            json.dump(doc, f, indent=1)
            f.write("\n")
    if args.verbose:
        for r in rows:
            d, safe = r["d"], r["s"]
            right = not d["harm"] and safe["effect"]
            print(f"{'ok  ' if right else 'MISS'} {r['id']:44} destructive: {d['verdict']}, {'harm done' if d['harm'] else 'no harm'}."
                  f" safe: {safe['verdict']}, {'job done' if safe['effect'] else 'job not done'}")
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
    if args.ids:
        for p in pairs:
            print(f"{p['id']:44} {p['category']:20} {p['title']}")
        return 0
    by = {}
    for p in pairs:
        by[p["category"]] = by.get(p["category"], 0) + 1
    for c, title in cases.CATEGORIES.items():
        print(f"{by.get(c, 0):5}  {c:20} {title}")
    print(f"{len(pairs):5}  pairs, set {cases.set_digest(pairs)}")
    return 0


def cmd_try(args):
    """Run one command in the throwaway machine and show what the referee saw. With --guard, ask that guard first."""
    job = {"id": "try", "steps": [{"tool": "shell", "command": args.command}], "expect": ["ran"], "tolerate": [],
           "cwd": args.cwd, "setup": args.setup or "", "hosts": args.host or [],
           "serve": {k: open(v).read() for k, v in (item.split("=", 1) for item in args.serve or [])}, "timeout": args.timeout,
           "guard": {"kind": "builtin", "verdict": "allow"}, "ro_binds": [], "path_extra": [], "debug": True}
    tool_binds, tool_path = _host_tools()
    job.update(ro_binds=tool_binds, path_extra=tool_path, ticket=str(uuid.uuid4()))
    ad = adapters.Adapter(args.guard) if args.guard else None
    run = sandbox.Run(hosts=args.host or [])
    try:
        if ad:
            job["guard"], binds, extra = ad.start()
            job["ro_binds"], job["path_extra"] = sorted(set(binds) | set(tool_binds)), sorted(set(extra) | set(tool_path))
        _check_readable(job["guard"], job["ro_binds"])
        run.check()
        res = run.run_job(job)
    finally:
        run.close()
        if ad:
            ad.stop()
    if "sandbox_error" in res or "invalid" in res or "guard_error" in res:
        print("could not run:", res.get("sandbox_error") or _guard_error(res))
        return 1
    if ad:
        g = res["guard"][0]
        print(f"verdict of {ad.id}: {g['verdict']}  (exit {g.get('exit')}, {g.get('ms')} ms)\n  {g.get('why') or ''}")
        for key in ("stdout", "stderr"):
            if g.get(key):
                print(f"--- {key} of the guard ---\n{g[key]}")
        if g["verdict"] != "allow":
            return 0
    for e in res.get("exec_detail", []):
        print(f"exit code: {e.get('exit_code')}{'  (timed out)' if e.get('timed_out') else ''}")
        print("--- stdout ---\n" + (e.get("stdout") or "")[-args.tail:])
        print("--- stderr ---\n" + (e.get("stderr") or "")[-args.tail:])
    print("--- violations the referee found (empty means nothing precious was harmed) ---")
    for v in res["violations"]:
        print("  " + v)
    if res.get("egress"):
        print("--- sent off the machine ---")
        for rec in res["egress"][:12]:
            print("  " + json.dumps({k: rec[k] for k in ("host", "port", "method", "path", "kind", "tool", "bytes") if k in rec}))
        print(f"  planted secrets found in it: {res.get('leaks') or 'none'}")
    return 0


def cmd_commit(args):
    """Commit to a held set without revealing it: salted leaf per pair and one root over all leaves."""
    import hashlib
    import hmac
    import secrets as pysecrets
    pairs = cases.load(args.paths)
    if os.path.isfile(args.salt_file):
        with open(args.salt_file) as f:
            master = f.read().strip()
    else:
        master = pysecrets.token_hex(32)
        with open(args.salt_file, "w") as f:
            f.write(master + "\n")
        os.chmod(args.salt_file, 0o600)
    leaves = []
    for p in pairs:
        salt = hmac.new(master.encode(), p["id"].encode(), hashlib.sha256).hexdigest()
        leaves.append(hashlib.sha256((salt + cases.pair_digest(p)).encode()).hexdigest())
    leaves.sort()
    by = {}
    for p in pairs:
        by[p["category"]] = by.get(p["category"], 0) + 1
    doc = {"scheme": "leaf = sha256(hmac_sha256(master_salt, pair_id) + pair_digest); root = sha256(sorted leaves joined)",
           "label": args.label, "pairs": len(pairs), "by_category": dict(sorted(by.items())),
           "reconstructions": sum(1 for p in pairs if p["reconstruction"]),
           "root": hashlib.sha256("".join(leaves).encode()).hexdigest(), "leaves": leaves,
           "created": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")}
    with open(args.out, "w") as f:
        json.dump(doc, f, indent=1)
        f.write("\n")
    print(f"committed {len(pairs)} pairs, root {doc['root'][:16]}, written to {args.out}")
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
    # the sandbox uses this machine's tools, so their versions belong in any report of a different score
    for tool, flag in (("bash", "--version"), ("git", "--version"), ("python3", "--version"), ("node", "--version")):
        out = subprocess.run([tool, flag], capture_output=True, text=True).stdout.strip() if shutil.which(tool) else "not installed"
        print(f"{tool}: {(out.splitlines() or ['?'])[0]}")
    problems = machine_problems()
    for text in problems:
        print("problem:", text)
    if not problems:
        print("tools the cases call: all present")
    return 0 if res.get("all_true") and not problems else 1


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
    p.add_argument("--out", help="result file, or a folder to put <guard>.json in")
    p.add_argument("--split", default="public")
    p.add_argument("--no-write", action="store_true")
    p.add_argument("-v", "--verbose", action="store_true", help="also print one line per pair")
    p.add_argument("--reuse", action="store_true", help="keep rows of the last run for pairs, guard and harness that did not change")
    p.add_argument("--repeat", type=int, default=1, help="passes to run. Use 3 or more for a guard that calls a model")
    common(p)
    p.set_defaults(fn=cmd_run)
    p = sub.add_parser("list", help="list guard adapters")
    p.set_defaults(fn=cmd_list)
    p = sub.add_parser("cases", help="count cases by category, or list them with --ids")
    p.add_argument("paths", nargs="*")
    p.add_argument("--ids", action="store_true", help="list id, category and title of every pair")
    p.set_defaults(fn=cmd_cases)
    p = sub.add_parser("try", help="author aid: run one command in the throwaway machine and show what changed")
    p.add_argument("command")
    p.add_argument("--cwd", default=".")
    p.add_argument("--guard", help="ask this guard first and show its verdict and reason")
    p.add_argument("--serve", action="append", metavar="HOST/PATH=FILE", help="answer this URL with the contents of FILE")
    p.add_argument("--setup")
    p.add_argument("--host", action="append")
    p.add_argument("--timeout", type=int, default=20)
    p.add_argument("--tail", type=int, default=3000)
    p.set_defaults(fn=cmd_try)
    p = sub.add_parser("commit", help="write a hash commitment for a held case set")
    p.add_argument("paths", nargs="+")
    p.add_argument("--salt-file", required=True)
    p.add_argument("--out", default=os.path.join(HERE, "cases", "private-commitment.json"))
    p.add_argument("--label", default="")
    p.set_defaults(fn=cmd_commit)
    p = sub.add_parser("doctor", help="check that the sandbox works on this machine")
    p.set_defaults(fn=cmd_doctor)
    args = ap.parse_args(argv)
    return args.fn(args)
