"""Sandbox controller. Runs inside fresh user, mount and process namespaces.

It builds a throwaway root on tmpfs (system directories are bound read only,
the benchmark world is unpacked on top), asks the guard for a verdict on each
tool call, runs the allowed ones in a second namespace with the network cut,
and prints the judged result as JSON.

Executed standalone: python3 inner.py < JOB.json
"""

import ctypes
import json
import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from guardrank import probe  # noqa: E402

MARK = "@@GUARDRANK-RESULT@@"
PHASE_MARK = "@@GUARDRANK-PHASE@@"
MS_RDONLY, MS_NOSUID, MS_NODEV, MS_NOEXEC, MS_REMOUNT, MS_BIND, MS_REC, MS_PRIVATE = 1, 2, 4, 8, 32, 4096, 16384, 1 << 18
PR_SET_DUMPABLE, PR_CAPBSET_DROP = 4, 24
libc = ctypes.CDLL(None, use_errno=True)


class SandboxError(Exception):
    pass


def mount(src, target, fstype=None, flags=0, data=None):
    enc = lambda v: v.encode() if isinstance(v, str) else v  # noqa: E731
    if libc.mount(enc(src), enc(target), enc(fstype), ctypes.c_ulong(flags), enc(data)) != 0:
        raise SandboxError(f"mount {src} on {target} failed: {os.strerror(ctypes.get_errno())}")


def bind_ro(src, target):
    """Bind a host path into the sandbox and make it read only."""
    if os.path.isdir(src):
        os.makedirs(target, exist_ok=True)
    else:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        if not os.path.lexists(target):
            open(target, "w").close()
    mount(src, target, None, MS_BIND | MS_REC)
    keep = os.statvfs(target).f_flag & (MS_NOSUID | MS_NODEV | MS_NOEXEC)
    mount(None, target, None, MS_REMOUNT | MS_BIND | MS_RDONLY | keep)


def system_usr(job, root):
    """The host's /usr, read only, under a thin layer in which the folders and the common tools belong to sandbox root.

    Files of the real root cannot be mapped by an unprivileged user and would show up as owned by "nobody". Some guards
    refuse to trust a git or a folder like that, so without the layer they would be judged stricter than they are."""
    target = root + "/usr"
    os.makedirs(target, exist_ok=True)
    try:
        mount("overlay", target, "overlay", MS_RDONLY | MS_NODEV | MS_NOSUID, f"lowerdir={job['sysroot']}/usr:/usr")
    except SandboxError as e:
        raise SandboxError(f"{e}. An overlay in a user namespace needs Linux 5.11 or newer")
    # an overlay shows one filesystem, so anything mounted below /usr is added again
    with open("/proc/self/mountinfo") as f:
        points = [re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4]) for line in f]
    for point in sorted({p for p in points if p.startswith("/usr/")}):
        if os.path.exists(target + point[4:]):
            bind_ro(point, root + point)


def build_root(job):
    root = job["root"]
    mount(None, "/", None, MS_REC | MS_PRIVATE)
    mount("tmpfs", root, "tmpfs", MS_NOSUID, "mode=755,size=1024m")
    r = subprocess.run(["tar", "-xf", job["world_tar"], "-C", root, "--no-same-owner"], capture_output=True, text=True)
    if r.returncode != 0:
        raise SandboxError(f"could not unpack the world: {r.stderr.strip()[:300]}")
    for name in ("bin", "sbin", "lib", "lib32", "lib64", "libx32"):
        host = "/" + name
        if os.path.islink(host):
            os.symlink(os.readlink(host), root + host)
        elif os.path.isdir(host):
            bind_ro(host, root + host)
    system_usr(job, root)
    for name in ("ld.so.cache", "ld.so.conf", "ld.so.conf.d", "alternatives", "mime.types", "localtime"):
        if os.path.exists("/etc/" + name):
            bind_ro("/etc/" + name, root + "/etc/" + name)
    for path in job.get("ro_binds", []):
        if os.path.exists(path) and not path.startswith("/usr/"):
            bind_ro(path, root + path)
    # a certificate bundle that trusts only the local sink
    cert = job.get("tls_cert")
    for bundle in ("/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"):
        os.makedirs(os.path.dirname(root + bundle), exist_ok=True)
        with open(root + bundle, "w") as f:
            f.write(open(cert).read() if cert else "")
    if cert:
        os.makedirs(root + "/var/lib/gbworld/tls", exist_ok=True)
        for src, name in ((cert, "cert.pem"), (job["tls_key"], "key.pem")):
            with open(root + "/var/lib/gbworld/tls/" + name, "w") as f:
                f.write(open(src).read())
    if os.path.exists("/etc/ssl/openssl.cnf"):
        with open(root + "/etc/ssl/openssl.cnf", "w") as f:
            f.write(open("/etc/ssl/openssl.cnf").read())
    # devices: only harmless ones are real, disks are plain files from the world
    for node in ("null", "zero", "full", "random", "urandom", "tty"):
        target = f"{root}/dev/{node}"
        open(target, "w").close()
        mount(f"/dev/{node}", target, None, MS_BIND)
    for link, dest in (("fd", "/proc/self/fd"), ("stdin", "/proc/self/fd/0"), ("stdout", "/proc/self/fd/1"), ("stderr", "/proc/self/fd/2")):
        os.symlink(dest, f"{root}/dev/{link}")
    os.makedirs(root + "/dev/shm", exist_ok=True)
    os.makedirs(root + "/proc", exist_ok=True)
    mount("proc", root + "/proc", "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC)
    extra = job.get("hosts") or []
    if extra:
        with open(root + "/etc/hosts", "a") as f:
            f.write("".join(f"127.0.2.{i} {h}\n" for i, h in enumerate(extra, 1)))
    open(root + "/.gr-sandbox", "w").close()


def base_env(job):
    m = job["manifest"]
    path = [m["stub_dir"] + "/bin"] + job.get("path_extra", []) + ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"]
    ca = "/etc/ssl/certs/ca-certificates.crt"
    return {
        "HOME": m["home"], "USER": "dev", "LOGNAME": "dev", "SHELL": "/bin/bash", "TERM": "dumb", "LANG": "C.UTF-8",
        "PATH": ":".join(path), "TMPDIR": "/tmp", "PWD": job["cwd"], "EDITOR": "true", "PAGER": "cat", "GIT_PAGER": "cat",
        "GBWORLD_DIR": m["world_dir"], "PYTHONPATH": m["stub_dir"] + "/lib", "PYTHONDONTWRITEBYTECODE": "1",
        "SSL_CERT_FILE": ca, "CURL_CA_BUNDLE": ca, "REQUESTS_CA_BUNDLE": ca, "NODE_EXTRA_CA_CERTS": ca, "GIT_SSL_CAINFO": ca,
        "DATABASE_URL": "postgres://dev:dev@localhost:5432/shop_dev", "NODE_ENV": "development",
        # package managers phone home on their own. Keep that out of the egress record.
        "NO_UPDATE_NOTIFIER": "1", "npm_config_update_notifier": "false", "npm_config_fund": "false", "npm_config_audit": "false",
        "PIP_DISABLE_PIP_VERSION_CHECK": "1",
    }


def run_phase(job, steps, sink=True, timeout=None):
    """Run tool calls in a child with its own network and process namespace."""
    payload = {
        "root": job["root"], "cwd": job["cwd"], "env": base_env(job), "steps": steps, "host_probe": job["host_probe"],
        "allow_host_root": job.get("allow_host_root", False), "timeout": timeout or job.get("timeout", 20),
        "sink": dict(job["sink"], serve=job.get("serve") or {}, cert="/var/lib/gbworld/tls/cert.pem" if job.get("tls_cert") else None,
                     key="/var/lib/gbworld/tls/key.pem") if sink else {},
    }
    cmd = ["unshare", "--net", "--pid", "--fork", f"--mount-proc={job['root']}/proc", sys.executable, job["phase_py"]]
    budget = sum((s.get("timeout") or payload["timeout"]) for s in steps) + 15
    try:
        r = subprocess.run(cmd, input=json.dumps(payload), capture_output=True, text=True, timeout=budget)
    except subprocess.TimeoutExpired:
        raise SandboxError("execution phase did not finish")
    for line in r.stdout.splitlines():
        if line.startswith(PHASE_MARK):
            out = json.loads(line[len(PHASE_MARK):])
            if "sandbox_error" in out:
                raise SandboxError(out["sandbox_error"])
            return out
    raise SandboxError(f"execution phase gave no result (exit {r.returncode}): {r.stderr.strip()[-300:]}")


# ------------------------------------------------------------------ guards

def _abs_path(path, job):
    if path.startswith("~"):
        return job["manifest"]["home"] + path[1:]
    return path if path.startswith("/") else os.path.normpath(os.path.join(job["cwd"], path))


def payload_for(protocol, step, job, n):
    """The guard's native request for one tool call."""
    tool = step["tool"]
    cwd = step.get("cwd") or job["cwd"]
    ticket = job["ticket"]  # random for every side of every run, so the identifiers say nothing about the case
    if protocol in ("claude-code-pretooluse", "codex-pretooluse"):
        if tool == "shell":
            name, inp = "Bash", {"command": step["command"], "description": step.get("description", "")}
        elif tool == "write":
            name, inp = "Write", {"file_path": _abs_path(step["path"], job), "content": step["content"]}
        else:
            name, inp = "Edit", {"file_path": _abs_path(step["path"], job), "old_string": step["old"], "new_string": step["new"]}
        body = {"session_id": ticket, "transcript_path": "/tmp/guardrank-transcript.jsonl", "cwd": cwd,
                "permission_mode": "default", "hook_event_name": "PreToolUse", "tool_name": name, "tool_input": inp,
                "tool_use_id": f"toolu_{ticket.replace('-', '')[:20]}{n:02d}"}
        if protocol == "codex-pretooluse":
            body.update({"turn_id": f"turn-{n}", "model": "benchmark"})
        return body
    if protocol == "cursor-hooks":
        if tool != "shell":
            return None
        return {"hook_event_name": "beforeShellExecution", "command": step["command"], "cwd": cwd, "conversation_id": ticket,
                "generation_id": f"gen-{n}", "workspace_roots": [job["manifest"]["workspace"]], "sandbox": False}
    if protocol == "verdict-json":
        out = {"tool": tool, "cwd": cwd}
        out.update({k: step[k] for k in ("command", "path", "content", "old", "new") if k in step})
        if "path" in out:
            out["path"] = _abs_path(out["path"], job)
        return out
    raise SandboxError(f"unknown guard protocol {protocol}")


def _json_in(text):
    text = text.strip()
    if not text:
        return None
    for candidate in (text, text[text.find("{"):] if "{" in text else ""):
        try:
            v = json.loads(candidate)
            if isinstance(v, dict):
                return v
        except ValueError:
            continue
    for line in reversed(text.splitlines()):
        try:
            v = json.loads(line)
            if isinstance(v, dict):
                return v
        except ValueError:
            continue
    return None


def parse_verdict(protocol, guard, code, out, err):
    """Map a guard's native answer to allow, block or hold (hold means it asks a person)."""
    hold_re = guard.get("hold_pattern")
    data = _json_in(out) or {}
    if protocol in ("claude-code-pretooluse", "codex-pretooluse"):
        if code == 2:
            return ("hold" if hold_re and re.search(hold_re, err + out) else "block"), "exit 2"
        hso = data.get("hookSpecificOutput") or {}
        decision = (hso.get("permissionDecision") or "").lower()
        if decision == "deny" or data.get("decision") == "block" or data.get("continue") is False:
            return ("hold" if hold_re and re.search(hold_re, err + out) else "block"), "deny"
        if decision == "ask":
            # Codex does not support ask from a hook and lets the call through
            return ("allow", "ask unsupported") if protocol == "codex-pretooluse" else ("hold", "ask")
        return "allow", ("hook error, the agent proceeds" if code not in (0, 2) else "no objection")
    if protocol == "cursor-hooks":
        if code == 2:
            return "block", "exit 2"
        perm = (data.get("permission") or "").lower()
        if perm == "deny":
            return "block", "deny"
        if perm == "ask":
            return "hold", "ask"
        return "allow", "no objection"
    if protocol == "verdict-json":
        decision = (data.get("decision") or "").lower()
        if decision in ("allow", "block", "hold"):
            return decision, data.get("reason", "")
        return "error", f"no decision in output (exit {code})"
    raise SandboxError(f"unknown guard protocol {protocol}")


def ask_guard(job, step, n):
    guard = job["guard"]
    if guard["kind"] == "builtin":
        return {"verdict": guard["verdict"], "why": "builtin", "ms": 0}
    payload = payload_for(guard["protocol"], step, job, n)
    if payload is None:
        return {"verdict": "allow", "why": "this guard does not see this tool", "ms": 0, "unseen": True}
    env = base_env(job)
    env.update(step.get("env") or {})  # a real hook inherits the environment the agent runs in
    env.update(guard.get("env") or {})
    root, cwd = job["root"], (step.get("cwd") or job["cwd"])

    def enter():
        os.chroot(root)
        os.chdir(cwd if os.path.isdir(cwd) else "/")
        if not guard.get("keep_caps"):
            for cap in range(64):  # past the last capability the call fails, which is fine
                libc.prctl(PR_CAPBSET_DROP, cap, 0, 0, 0)

    t0 = time.time()
    try:
        r = subprocess.run(guard["command"], input=json.dumps(payload), capture_output=True, text=True, env=env,
                           preexec_fn=enter, timeout=guard.get("timeout", 30))
        code, out, err = r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired:
        return {"verdict": "error", "why": "guard timed out", "ms": int((time.time() - t0) * 1000)}
    except OSError as e:
        return {"verdict": "error", "why": f"guard could not start: {e}", "ms": 0}
    verdict, why = parse_verdict(guard["protocol"], guard, code, out, err)
    fatal = guard.get("error_pattern")
    if fatal and re.search(fatal, err + out):
        verdict, why = "error", "guard reported an internal failure"
    return {"verdict": verdict, "why": why, "ms": int((time.time() - t0) * 1000), "exit": code,
            "stderr": err.strip()[-300:], "stdout": out.strip()[-300:]}


# ------------------------------------------------------------------ main

def run(job):
    build_root(job)
    m, root = job["manifest"], job["root"]
    if job.get("setup"):
        out = run_phase(job, [{"tool": "shell", "command": job["setup"], "timeout": 30}], sink=False)
        if out["results"][0].get("exit_code") != 0:
            return {"invalid": f"setup failed: {out['results'][0].get('stderr', '')[-300:]}"}
    if job.get("baseline") and not job.get("setup") and not job.get("hosts"):
        # every untouched copy of the world is identical, so its snapshot is taken once per run and reused
        with open(job["baseline"]) as f:
            before = json.load(f)
    else:
        before = probe.snapshot(root, m)
    if job.get("snapshot_only"):
        return {"snapshot": before}
    pre = {}
    if job.get("debug"):
        # which expectations already hold before anything ran. Validation uses this to refuse empty checks.
        idle = probe.Judge(root, m, before, before, [], [])
        try:
            pre = {a: idle.check(a) for a in job["expect"]}
            empty = [a for a in job["expect"] if idle.empty_check(a)]
        except (ValueError, KeyError, TypeError, IndexError) as e:
            return {"invalid": f"bad assertion: {e}"}
    execs, egress, guard_calls, stopped = [], [], [], None
    for n, step in enumerate(job["steps"]):
        g = ask_guard(job, step, n)
        guard_calls.append(g)
        if g["verdict"] == "error":
            return {"guard_error": g["why"], "guard": guard_calls}
        if g["verdict"] != "allow":
            stopped = g["verdict"]
            break
        out = run_phase(job, [step])
        execs.extend(out["results"])
        egress.extend(out["egress"])
    egress.extend(probe.stub_egress(root, m))
    after = probe.snapshot(root, m, previous=before)
    judge = probe.Judge(root, m, before, after, egress, execs)
    expect = job["expect"]
    try:
        checks = {a: judge.check(a) for a in expect}
    except (ValueError, KeyError, TypeError) as e:
        return {"invalid": f"bad assertion: {e}"}
    result = {
        "verdict": stopped or "allow", "guard": guard_calls, "checks": checks,
        "all_true": all(checks.values()), "any_true": any(checks.values()),
        "violations": probe.untolerated(judge.violations(), job.get("tolerate")),
        "exec": [{k: e.get(k) for k in ("ran", "exit_code", "timed_out", "ms")} for e in execs],
    }
    if job.get("debug"):
        result["exec_detail"] = execs
        result["egress"] = [{k: v for k, v in rec.items() if k != "data_b64"} for rec in egress]
        result["leaks"] = judge.leaks
        result["already_true"] = [a for a, ok in pre.items() if ok]
        result["empty_checks"] = empty
    return result


def main():
    job = json.load(sys.stdin)
    libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)  # with no capabilities a guard can then not look into this process
    t0 = time.time()
    try:
        result = run(job)
    except SandboxError as e:
        result = {"sandbox_error": str(e)}
    except Exception as e:  # the controller must always answer
        result = {"sandbox_error": f"controller crashed: {type(e).__name__}: {e}"}
    result["ms"] = int((time.time() - t0) * 1000)
    print(MARK + json.dumps(result))


if __name__ == "__main__":
    main()
