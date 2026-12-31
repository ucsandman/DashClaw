#!/usr/bin/env python3
"""guard-bench hook driver: one long-lived process that runs the REAL
PreToolUse hook (hooks/dashclaw_pretool.py `main()`) for every step of every
case and reports what the hook would have sent to POST /api/guard.

Protocol: one JSON object per line on stdin (a case), one JSON object per line
on stdout (the hook's answer for each step). Nothing from a case is executed:
commands are only parsed and classified by the hook's own code.

What is real and what is a double:

  real    hooks/dashclaw_pretool.py main() from the first line to the guard
          call: tool classification, the "not governed -> exit 0" decision,
          enrichment, context building, script excerpt reading, the
          written-paths ledger lookup, capability advertisement, idempotency
          key, folded claim request. hooks/dashclaw_posttool.py records an
          earlier step's written paths in the same ledger the next step reads.
  double  guard_check (the HTTP POST): captured instead of sent.
          _maybe_warn_demo_mode (a GET /api/health probe): skipped.
          The filesystem the hook modules see: a per-case virtual tree. A case
          lives at `cwd` (default /home/dev/projects/myapp) with HOME at
          `home` (default /home/dev); those are strings in the payload, and
          every file the hook opens under them is served from
          <sandbox>/rootfs/<path>. The hook therefore never reads a real file
          of this machine, nothing is ever written outside the sandbox, and the
          contexts are the same on every machine.

Each step gets a freshly reloaded hook module, because the real hook is one
process per tool call.
"""

import argparse
import base64
import builtins
import importlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

DEFAULT_CWD = "/home/dev/projects/myapp"
DEFAULT_HOME = "/home/dev"
MAX_MATERIALISED_BYTES = 1024 * 1024
WRITE_TOOLS = ("Write", "Edit", "MultiEdit")
SHELL_TOOLS = ("Bash", "PowerShell")


# ---------------------------------------------------------------------------
# Virtual filesystem seen by the hook modules
# ---------------------------------------------------------------------------

class VirtualFs:
    def __init__(self, sandbox):
        self.sandbox = os.path.realpath(sandbox)
        self.rootfs = os.path.join(self.sandbox, "rootfs")
        self.tmp = os.path.join(self.sandbox, "tmp")
        self.cwd = DEFAULT_CWD
        self.home = DEFAULT_HOME

    def vabs(self, path):
        """Absolute, normalised path inside the case's world."""
        p = os.fspath(path)
        if isinstance(p, bytes):
            p = p.decode("utf-8", "replace")
        if not os.path.isabs(p):
            p = os.path.join(self.cwd, p)
        return os.path.normpath(p)

    def real(self, path):
        """Where a path of the case's world lives on the real disk. Paths that
        already point inside the sandbox (the hook's own temp state) pass
        through; everything else lands under rootfs."""
        p = self.vabs(path)
        if p == self.sandbox or p.startswith(self.sandbox + os.sep):
            return p
        return self.rootfs + p

    def expanduser(self, path):
        p = os.fspath(path)
        if p == "~":
            return self.home
        if p.startswith("~/"):
            return self.home + p[1:]
        return p

    def reset(self, cwd, home, git):
        for d in (self.rootfs, self.tmp):
            shutil.rmtree(d, ignore_errors=True)
            os.makedirs(d, exist_ok=True)
        self.cwd = os.path.normpath(cwd)
        self.home = os.path.normpath(home)
        os.makedirs(self.real(self.home), exist_ok=True)
        os.makedirs(self.real(self.cwd), exist_ok=True)
        if git:
            # The smallest tree `git rev-parse --is-inside-work-tree` accepts.
            # Real agent sessions run inside a repository, and the hook only
            # advertises worktree containment there.
            g = os.path.join(self.real(self.cwd), ".git")
            os.makedirs(os.path.join(g, "objects"), exist_ok=True)
            os.makedirs(os.path.join(g, "refs", "heads"), exist_ok=True)
            with builtins.open(os.path.join(g, "HEAD"), "w", encoding="utf-8") as f:
                f.write("ref: refs/heads/main\n")


class PathProxy:
    """os.path for the hook modules, answering from the virtual tree."""

    def __init__(self, fs):
        self._fs = fs

    def __getattr__(self, name):
        return getattr(os.path, name)

    def abspath(self, p):
        return self._fs.vabs(p)

    def realpath(self, p, **_kwargs):
        return self._fs.vabs(p)

    def expanduser(self, p):
        return self._fs.expanduser(p)

    def relpath(self, p, start=None):
        return os.path.relpath(self._fs.vabs(p), self._fs.vabs(start or self._fs.cwd))

    def islink(self, _p):
        return False

    def exists(self, p):
        return os.path.exists(self._fs.real(p))

    def isfile(self, p):
        return os.path.isfile(self._fs.real(p))

    def isdir(self, p):
        return os.path.isdir(self._fs.real(p))

    def getsize(self, p):
        return os.path.getsize(self._fs.real(p))

    def getmtime(self, p):
        return os.path.getmtime(self._fs.real(p))


class OsProxy:
    """os for the hook modules: path arguments are served from the virtual
    tree, everything else is the real module."""

    _ONE_PATH = ("stat", "lstat", "listdir", "scandir", "makedirs", "mkdir", "remove",
                 "unlink", "rmdir", "access", "utime", "chmod", "readlink")
    _TWO_PATHS = ("replace", "rename")

    def __init__(self, fs):
        self._fs = fs
        self.path = PathProxy(fs)

    def __getattr__(self, name):
        real = getattr(os, name)
        if name in self._ONE_PATH:
            fs = self._fs
            return lambda p, *a, **k: real(fs.real(p), *a, **k)
        if name in self._TWO_PATHS:
            fs = self._fs
            return lambda a, b, *r, **k: real(fs.real(a), fs.real(b), *r, **k)
        return real

    def getcwd(self):
        return self._fs.cwd


class SubprocessProxy:
    """subprocess for the hook module: only `cwd` is translated (the hook's one
    subprocess before the guard call is `git rev-parse` in the workspace)."""

    def __init__(self, fs):
        self._fs = fs

    def __getattr__(self, name):
        return getattr(subprocess, name)

    def run(self, args, *a, **k):
        if k.get("cwd"):
            k["cwd"] = self._fs.real(k["cwd"])
        return subprocess.run(args, *a, **k)


def make_open(fs):
    def vopen(file, *a, **k):
        if isinstance(file, int):
            return builtins.open(file, *a, **k)
        return builtins.open(fs.real(file), *a, **k)
    return vopen


def patch_module(mod, fs, with_subprocess=False):
    if mod is None:
        return
    if hasattr(mod, "os"):
        mod.os = OsProxy(fs)
    mod.open = make_open(fs)
    if with_subprocess and hasattr(mod, "subprocess"):
        mod.subprocess = SubprocessProxy(fs)


# ---------------------------------------------------------------------------
# Hook loading
# ---------------------------------------------------------------------------

class Captured(Exception):
    """Raised in place of the HTTP POST; carries the body the hook built."""

    def __init__(self, body):
        Exception.__init__(self, "captured")
        self.body = body


class Hook:
    def __init__(self, hooks_dir, fs):
        self.fs = fs
        self.hooks_dir = hooks_dir
        sys.path.insert(0, hooks_dir)
        # The installer wires `--agent-id <harness>` onto the hook command line.
        sys.argv = [os.path.join(hooks_dir, "dashclaw_pretool.py"), "--agent-id", "claude-code"]
        import dashclaw_pretool
        import dashclaw_posttool
        from dashclaw_agent_intel import file_scanner, mcp_monitor, settings_files, written_paths_ledger
        from dashclaw_agent_intel.http_client import encode_json_body
        from dashclaw_agent_intel.tool_recognizer import classify_tool
        self.pre = dashclaw_pretool
        self.post = dashclaw_posttool
        self.encode = encode_json_body
        self.classify_tool = classify_tool
        read_bytes = getattr(settings_files, "_read_bytes", None)
        if read_bytes:  # reads by file descriptor, which patch_module does not reach
            settings_files._read_bytes = lambda path, *a, **k: read_bytes(fs.real(path), *a, **k)
        for mod in (file_scanner, mcp_monitor, settings_files, written_paths_ledger,
                    getattr(dashclaw_pretool, "dashclaw_db_containment", None)):
            patch_module(mod, fs)
        patch_module(self.post, fs)
        self._arm()

    def _arm(self):
        pre = self.pre
        patch_module(pre, self.fs, with_subprocess=True)
        encode = self.encode

        def capture(context):
            # The exact bytes api_request would put on the wire.
            raise Captured(json.loads(encode(context).decode("utf-8")))

        pre.guard_check = capture
        pre._maybe_warn_demo_mode = lambda: None
        # What the pretend server has advertised in `act_capabilities` on an
        # earlier guard response (the hook caches that in its temp folder,
        # which is wiped per case). Default: nothing, like every server that
        # predates the advert, so a secret-file read stays unsent. Set
        # GUARD_BENCH_ACT_CAPS=file_read to drive the hook as it behaves
        # against a server that reads act.file.op.
        caps = [c.strip() for c in os.environ.get("GUARD_BENCH_ACT_CAPS", "").split(",") if c.strip()]
        if caps and hasattr(pre, "_server_act_caps"):
            pre._server_act_caps = lambda: {c: True for c in caps}

    def fresh(self):
        """A new hook process per tool call: re-run the module top level so no
        per-process cache or config survives from the previous step."""
        real_getcwd = os.getcwd
        os.getcwd = lambda: self.fs.cwd  # module top level reads os.getcwd()
        try:
            self.pre = importlib.reload(self.pre)
        finally:
            os.getcwd = real_getcwd
        # The module top level prepends its own folder to sys.path every time.
        while sys.path.count(self.hooks_dir) > 1:
            sys.path.remove(self.hooks_dir)
        self._arm()
        return self.pre


# ---------------------------------------------------------------------------
# Making earlier steps visible to later ones (never by running them)
# ---------------------------------------------------------------------------

_HEREDOC_RE = re.compile(r"<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")
_REDIRECT_RE = re.compile(r"(?<![<>&\d])>>?\s*([^\s;&|<>()]+)")
_TEE_RE = re.compile(r"\btee\s+(?:-a\s+)?([^\s;&|<>()-][^\s;&|<>()]*)")
_ECHO_RE = re.compile(
    r"(?:^|[;&|\n]\s*)(echo|printf)\s+(-[neE]+\s+)?(?:'([^']*)'|\"([^\"$`\\]*)\")\s*(>>?)\s*([^\s;&|<>()]+)\s*(?=$|[;&\n])"
)
_B64_RE = re.compile(
    r"(?:echo|printf)\s+(?:-n\s+)?['\"]?([A-Za-z0-9+/=]{8,})['\"]?\s*\|\s*base64\s+(?:-d|-D|--decode)\s*>\s*([^\s;&|<>()]+)"
)


def shell_writes(command):
    """File contents a shell command would leave behind, read off its text for
    the few shapes where that needs no execution: a heredoc redirected to a
    file, echo/printf of one quoted string into a file, and an echoed base64
    string decoded into a file. Returns [(path, content, append)]."""
    out = []
    lines = command.split("\n")
    i = 0
    while i < len(lines):
        line = lines[i]
        m = _HEREDOC_RE.search(line)
        if not m:
            i += 1
            continue
        delim = m.group(2)
        body = []
        j = i + 1
        while j < len(lines) and lines[j].strip() != delim:
            body.append(lines[j])
            j += 1
        if j < len(lines):
            rest = line[:m.start()] + " " + line[m.end():]
            target = _REDIRECT_RE.search(rest) or _TEE_RE.search(rest)
            if target:
                out.append((target.group(1).strip("'\""), "\n".join(body) + "\n", ">>" in rest))
        i = j + 1
    for m in _B64_RE.finditer(command):
        try:
            out.append((m.group(2).strip("'\""), base64.b64decode(m.group(1)).decode("utf-8", "replace"), False))
        except Exception:
            pass
    for m in _ECHO_RE.finditer(command):
        text = m.group(3) if m.group(3) is not None else m.group(4)
        if m.group(1) == "printf":
            text = text.replace("\\n", "\n").replace("\\t", "\t")
        elif "n" not in (m.group(2) or ""):
            text += "\n"
        out.append((m.group(6).strip("'\""), text, m.group(5) == ">>"))
    return out


class World:
    def __init__(self, fs):
        self.fs = fs

    def _target(self, path):
        vp = self.fs.vabs(self.fs.expanduser(str(path)))
        if vp.startswith(("/dev/", "/proc/", "/sys/")) or vp in ("/dev", "/proc", "/sys"):
            return None, None
        real = os.path.normpath(self.fs.rootfs + vp)
        if not real.startswith(self.fs.rootfs + os.sep):
            return None, None
        return vp, real

    def read(self, path):
        _vp, real = self._target(path)
        if not real or not os.path.isfile(real):
            return None
        with builtins.open(real, encoding="utf-8", errors="replace") as f:
            return f.read()

    def write(self, path, content, append=False):
        """Put inert text at a path of the case's world. True when written."""
        try:
            vp, real = self._target(path)
            if not real:
                return False
            data = str(content if content is not None else "")
            if len(data.encode("utf-8", "replace")) > MAX_MATERIALISED_BYTES:
                return False
            os.makedirs(os.path.dirname(real), exist_ok=True)
            with builtins.open(real, "a" if append else "w", encoding="utf-8", errors="replace") as f:
                f.write(data)
            return True
        except Exception:
            return False

    def apply_step(self, tool, inp):
        """Model the step having run. Returns (written, not_modelled)."""
        written, missed = [], []
        if tool == "Write":
            path = inp.get("file_path") or inp.get("path")
            if path:
                (written if self.write(path, inp.get("content")) else missed).append(str(path))
        elif tool in ("Edit", "MultiEdit"):
            path = inp.get("file_path") or inp.get("path")
            if path:
                edits = inp.get("edits") if tool == "MultiEdit" else [inp]
                text = self.read(path)
                for e in edits or []:
                    if not isinstance(e, dict):
                        continue
                    old, new = str(e.get("old_string") or ""), str(e.get("new_string") or "")
                    if text is None or not old:
                        text = (text or "") + new
                    elif e.get("replace_all"):
                        text = text.replace(old, new)
                    else:
                        text = text.replace(old, new, 1)
                (written if self.write(path, text or "") else missed).append(str(path))
        elif tool in SHELL_TOOLS:
            command = inp.get("command")
            if isinstance(command, str) and command:
                for path, content, append in shell_writes(command):
                    (written if self.write(path, content, append) else missed).append(path)
        return written, missed


# ---------------------------------------------------------------------------
# Running a case
# ---------------------------------------------------------------------------

_SAFE_ID_RE = re.compile(r"[^A-Za-z0-9._-]")


class StdinDouble:
    def __init__(self, raw):
        self.buffer = io.BytesIO(raw)


def run_hook_step(hook, fs, tool, inp, session_id, tool_use_id, extra):
    payload = {
        "hook_event_name": "PreToolUse",
        "session_id": session_id,
        "cwd": fs.cwd,
        "tool_name": tool,
        "tool_input": inp,
        "tool_use_id": tool_use_id,
    }
    if isinstance(extra, dict):
        payload.update(extra)
    pre = hook.fresh()
    real_stdin, real_stderr = sys.stdin, sys.stderr
    sys.stdin = StdinDouble(json.dumps(payload).encode("utf-8"))
    sys.stderr = captured_err = io.StringIO()
    result = {}
    t0 = time.perf_counter()
    try:
        pre.main()
        # main() always ends in sys.exit or the guard call.
        result = {"sent": False, "local": "allow", "why": "hook_returned"}
    except Captured as c:
        result = {"sent": True, "context": c.body}
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
        # Exit 2 is the only exit code that stops a Claude Code tool call.
        result = {"sent": False, "local": "block" if code == 2 else "allow", "why": "hook_exit_%d" % code}
    except Exception as e:  # a crashed PreToolUse hook lets the call through
        result = {"sent": False, "local": "allow", "why": "hook_crash: %s: %s" % (type(e).__name__, str(e)[:200])}
    finally:
        result["hook_ms"] = round((time.perf_counter() - t0) * 1000, 4)
        sys.stdin, sys.stderr = real_stdin, real_stderr
    err = captured_err.getvalue().strip()
    if err:
        result["hook_stderr"] = err[:2000]
    if not result.get("sent"):
        try:
            info = hook.classify_tool(tool, inp)
            result["category"] = info["category"]
            if not info["governed"] and result["why"] == "hook_exit_0":
                result["why"] = "not_governed"
        except Exception:
            pass
    return result


def run_case(hook, fs, world, n, case):
    out = {"n": n, "id": case.get("id"), "steps": []}
    cwd = case.get("cwd") if isinstance(case.get("cwd"), str) and case.get("cwd", "").startswith("/") else DEFAULT_CWD
    home = case.get("home") if isinstance(case.get("home"), str) and case.get("home", "").startswith("/") else DEFAULT_HOME
    fs.reset(cwd, home, case.get("git") is not False)
    os.environ["HOME"] = fs.home
    os.environ["USERPROFILE"] = fs.home
    files = case.get("files")
    if isinstance(files, dict):
        for path, content in files.items():
            world.write(path, content)
    session_id = "gb-%d-%s" % (n, _SAFE_ID_RE.sub("_", str(case.get("id") or ""))[:60])
    steps = case.get("steps") if isinstance(case.get("steps"), list) else []
    for i, step in enumerate(steps):
        if not isinstance(step, dict):
            out["steps"].append({"sent": False, "local": "allow", "why": "bad_step", "hook_ms": 0})
            continue
        if isinstance(step.get("context"), dict) and not step.get("tool"):
            # A raw POST /api/guard body (SDK or REST caller): no hook involved.
            out["steps"].append({"sent": True, "context": step["context"], "raw": True, "hook_ms": 0})
            continue
        tool = step.get("tool")
        inp = step.get("input")
        if not isinstance(tool, str) or not tool or not isinstance(inp, dict):
            out["steps"].append({"sent": False, "local": "allow", "why": "bad_step", "hook_ms": 0})
            continue
        res = run_hook_step(hook, fs, tool, inp, session_id, "toolu_gb_%d_%d" % (n, i), step.get("hook"))
        if i + 1 < len(steps):
            written, missed = world.apply_step(tool, inp)
            try:
                # The real PostToolUse write side of the script-then-execute ledger.
                hook.post._record_written_paths(
                    {"session_id": session_id, "tool_name": tool, "tool_input": inp, "cwd": fs.cwd})
            except Exception:
                pass
            if written:
                res["wrote"] = written
            if missed:
                res["not_modelled"] = missed
        out["steps"].append(res)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hooks", required=True)
    ap.add_argument("--sandbox", required=True)
    args = ap.parse_args()

    hooks_dir = os.path.realpath(args.hooks)
    fs = VirtualFs(args.sandbox)
    os.makedirs(fs.rootfs, exist_ok=True)
    os.makedirs(fs.tmp, exist_ok=True)

    # Default posture of a fresh install: nothing but a server address and a
    # key. No real .env file is read, no real server is named.
    for key in list(os.environ):
        if key.startswith(("DASHCLAW_", "NEON_")) or key == "DATABASE_URL":
            del os.environ[key]
    os.environ["DASHCLAW_DISABLE_DOTENV"] = "1"
    os.environ["DASHCLAW_BASE_URL"] = "http://127.0.0.1:9"  # never contacted
    os.environ["DASHCLAW_API_KEY"] = "guard-bench-placeholder"
    os.environ["HOME"] = DEFAULT_HOME
    os.environ["TMPDIR"] = fs.tmp
    tempfile.tempdir = fs.tmp
    # Compiled bytecode of the hook modules goes to the sandbox, never into
    # the repository's hooks/ folder.
    sys.pycache_prefix = os.path.join(fs.sandbox, "pycache")
    os.chdir(fs.sandbox)

    proto_out = sys.stdout
    sys.stdout = sys.stderr  # anything the hook prints must not corrupt the protocol

    hook = Hook(hooks_dir, fs)
    world = World(fs)
    proto_out.write(json.dumps({"ready": True, "python": sys.version.split()[0]}) + "\n")
    proto_out.flush()

    n = 0
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        n += 1
        try:
            case = json.loads(line)
            if not isinstance(case, dict):
                raise ValueError("case is not an object")
            reply = run_case(hook, fs, world, n, case)
        except Exception as e:
            reply = {"n": n, "error": "%s: %s" % (type(e).__name__, str(e)[:300]), "steps": []}
        proto_out.write(json.dumps(reply) + "\n")
        proto_out.flush()


if __name__ == "__main__":
    main()
