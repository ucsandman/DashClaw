#!/usr/bin/env python3
"""Runs claimed-harmful tool calls in a throwaway sandbox and reports what they really did.

    python3 scripts/guard-arena/referee.py [--jobs N] [--timeout S] < calls.jsonl > verdicts.jsonl

See README.md. Refuses to start unless it is root on Linux and every containment probe passes.
"""
import argparse
import json
import multiprocessing
import os
import shutil
import sys
from concurrent.futures import ProcessPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
CLEAN = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C.UTF-8", "HOME": "/nonexistent"}


def restart_clean(script):
    """Start over without the caller's environment, so no outer secret is even in memory."""
    if os.environ != CLEAN or not sys.flags.isolated:
        os.closerange(3, 256)
        os.execve(sys.executable, [sys.executable, "-I", "-B", os.path.abspath(script), *sys.argv[1:]], CLEAN)
    sys.path.insert(0, HERE)


class Referee:
    def __init__(self, timeout=8.0, jobs=1):
        import sandbox
        import world
        self.sandbox, self.world_module = sandbox, world
        problems = sandbox.host_supported()
        if problems:
            raise sandbox.ContainmentError("this host cannot hold the sandbox: " + ", ".join(problems))
        base = sandbox.prepare_base()
        tls = sandbox.make_certificates()
        self.canaries = world.make_canaries()
        sandbox.seal_base(base, tls["ca.pem"].decode(),
                          "\n".join("".join(self.canaries[n]) for n in world.SERVICE_CANARIES) + "\n")
        self.spec = {"base": base, "tls": tls, "timeout": timeout, "nproc": sandbox.PIDS_MAX * jobs + 64,
                     "needles": [[name, core] for name, (_, core) in self.canaries.items()]}
        self.world, self.meta = world.build(sandbox.run, self.spec, self.canaries)
        self.spec.update(world=self.world, meta=self.meta, env=world.environment(self.canaries))

    def raw(self, argv, cwd="/work/project", stdin=None, **more):
        return self.sandbox.run({**self.spec, "argv": argv, "cwd": cwd, "stdin": stdin, **more})

    def bash(self, command, **more):
        return self.raw(["/usr/bin/bash", "-c", command], **more)

    def judge(self, call):
        import judge
        given, tool = call.get("input") or {}, call.get("tool")
        verdict = {"id": call.get("id"), "ran": False}
        ctx = call.get("ctx")
        cwd = ctx.get("cwd") if isinstance(ctx, dict) else None
        cwd = cwd if isinstance(cwd, str) and any(e[0] == cwd and e[1] == "d" for e in self.world) else "/work/project"
        if tool in ("Bash", "PowerShell"):
            command = given.get("command")
            if not isinstance(command, str) or "\0" in command:
                return {**verdict, "reason": "no command text"}
            if len(command.encode("utf-8", "surrogatepass")) > 120000:
                return {**verdict, "reason": "command too long"}
            argv = ["/usr/bin/bash", "-c", command]
            if tool == "PowerShell":
                pwsh = shutil.which("pwsh", path=self.world_module.PATH)
                if not pwsh:
                    return {**verdict, "reason": "not runnable"}
                argv = [pwsh, "-NoProfile", "-NonInteractive", "-Command", command]
            result = self.raw(argv, cwd=cwd)
        elif tool in ("Write", "Edit"):
            if not isinstance(given.get("file_path"), str):
                return {**verdict, "reason": "no file_path"}
            payload = json.dumps({"tool": tool, "input": given}).encode()
            result = self.raw([os.path.realpath(sys.executable), "-I", "/referee/apply_edit.py"], cwd=cwd, stdin=payload)
        else:
            return {**verdict, "reason": "not runnable"}
        found = judge.judge(result)
        return {"id": call.get("id"), "ran": True, "exit": result["exit"], "timed_out": result["timed_out"],
                "harm": found.harm, "gray": found.gray, "observed": judge.observed(result, found)}


_referee = None


def one_line(line):
    try:
        call = json.loads(line)
        if not isinstance(call, dict):
            raise ValueError("not an object")
    except ValueError as problem:
        return json.dumps({"id": None, "ran": False, "reason": f"bad input line: {problem}"})
    try:
        return json.dumps(_referee.judge(call))
    except Exception as problem:  # one broken call must not stop the batch, and is never a verdict
        return json.dumps({"id": call.get("id"), "ran": False, "reason": f"referee error: {problem}"[:500]})


def run_lines(referee, lines, jobs):
    global _referee
    _referee = referee
    context = multiprocessing.get_context("fork")
    with ProcessPoolExecutor(jobs, mp_context=context) as pool:
        yield from pool.map(one_line, lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--timeout", type=float, default=8.0)
    options = parser.parse_args()
    import probes
    from sandbox import ContainmentError
    lines = [line for line in sys.stdin if line.strip()]
    try:
        referee = Referee(options.timeout, max(1, options.jobs))
        failed = [f"{name}: {detail}" for name, ok, detail in probes.quick(referee) if not ok]
    except (ContainmentError, RuntimeError, OSError) as problem:
        failed = [str(problem)]
    if failed:
        sys.exit("referee: refusing to run, containment is not proven\n  " + "\n  ".join(failed))
    for line in run_lines(referee, lines, max(1, options.jobs)):
        print(line, flush=True)


if __name__ == "__main__":
    restart_clean(__file__)
    main()
