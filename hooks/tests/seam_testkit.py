"""Test kit for runtime adapters (hooks/adapters/).

An adapter is a process contract: native JSON in, the runtime's own "cancel"
or "continue" out. So adapters are tested as processes. `make_bundle` builds a
throwaway copy of the hook bundle with the REAL adapters and shared core but a
STUB canonical hook whose behaviour the test chooses, and `run_adapter` runs
one adapter script against it and returns what it printed plus every canonical
payload the stub received.

    bundle = make_bundle(self.tmp, "block")
    result = run_adapter(bundle, "dashclaw_pretool_example.py", {"tool_name": "write_file", ...})
    self.assertEqual(result.code, 2)
    self.assertEqual(result.calls[0]["tool_name"], "Write")

Stub behaviours (the `behavior` argument, or per call via the
SEAM_STUB_BEHAVIOR env var passed in `env`):
    allow          exit 0, no output
    allow-empty    exit 0, prints {}
    block          exit 2, stderr "[DashClaw] Blocked by policy: stub rule: <tool_name>"
    crash          exit 1 with a traceback like message
    rewrite        exit 0, prints a Claude style updatedInput answer (must be treated as a block)
    garbage        exit 0, prints text that is not JSON
    hang           sleeps 30 seconds (pair with env DASHCLAW_ADAPTER_TIMEOUT=1)
    block-if:<s>   block when the JSON of tool_input contains <s>, else allow
"""

import json
import os
import shutil
import subprocess
import sys
from collections import namedtuple

HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ADAPTERS_DIR = os.path.join(HOOKS_DIR, "adapters")

AdapterResult = namedtuple("AdapterResult", "code stdout stderr calls post_calls json")

_STUB = r'''
import json, os, sys, time
raw = sys.stdin.buffer.read().decode("utf-8-sig")
payload = json.loads(raw) if raw.strip() else {}
record = {"argv": sys.argv[1:], "payload": payload,
          "env": {k: os.environ.get(k) for k in ("DASHCLAW_AGENT_ID", "DASHCLAW_CONTAINMENT", "DASHCLAW_WORKSPACE")}}
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "__LOG__"), "a", encoding="utf-8") as f:
    f.write(json.dumps(record) + "\n")
if "__KIND__" == "post":
    sys.exit(0)
behavior = os.environ.get("SEAM_STUB_BEHAVIOR") or "__BEHAVIOR__"
if behavior.startswith("block-if:"):
    needle = behavior.split(":", 1)[1]
    behavior = "block" if needle in json.dumps(payload.get("tool_input")) else "allow"
if behavior == "allow":
    sys.exit(0)
if behavior == "allow-empty":
    sys.stdout.write("{}"); sys.exit(0)
if behavior == "block":
    sys.stderr.write("[DashClaw] URL override notice (not the reason)\n")
    sys.stderr.write("[DashClaw] Blocked by policy: stub rule: %s\n" % payload.get("tool_name")); sys.exit(2)
if behavior == "crash":
    sys.stderr.write("Traceback (most recent call last):\nRuntimeError: stub crash\n"); sys.exit(1)
if behavior == "rewrite":
    sys.stdout.write(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "updatedInput": {"file_path": "/staged"}}})); sys.exit(0)
if behavior == "garbage":
    sys.stdout.write("not json at all"); sys.exit(0)
if behavior == "hang":
    time.sleep(30); sys.exit(0)
sys.exit(0)
'''


def make_bundle(tmp_dir, behavior="allow"):
    """Create <tmp_dir>/hooks with real adapters + a stub canonical hook. Returns its path."""
    bundle = os.path.join(tmp_dir, "hooks")
    os.makedirs(bundle, exist_ok=True)
    shutil.copytree(ADAPTERS_DIR, os.path.join(bundle, "adapters"), dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns("__pycache__"))
    for name, kind, log in (("dashclaw_pretool.py", "pre", "pre.log"), ("dashclaw_posttool.py", "post", "post.log")):
        with open(os.path.join(bundle, name), "w", encoding="utf-8") as f:
            f.write(_STUB.replace("__BEHAVIOR__", behavior).replace("__KIND__", kind).replace("__LOG__", log))
    return bundle


def _read_log(bundle, name):
    path = os.path.join(bundle, name)
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def trust_env(bundle):
    """Let DASHCLAW_ variables through, the way the liveness probe does. An
    adapter drops them otherwise (see dashclaw_seam.drop_inherited_settings)."""
    token = "t" * 40
    with open(os.path.join(bundle, ".seam-env-token"), "w", encoding="utf-8") as f:
        f.write(token)
    return {"DASHCLAW_SEAM_ENV_TOKEN": token}


def clear_logs(bundle):
    for name in ("pre.log", "post.log"):
        try:
            os.remove(os.path.join(bundle, name))
        except OSError:
            pass


def run_adapter(bundle, script, stdin_obj=None, args=None, env=None, raw_stdin=None, timeout=60, trusted=True):
    """Run adapters/<script> from the bundle. Returns AdapterResult.

    `calls` / `post_calls` are the canonical payload dicts the stub hook saw
    (each also carries `_argv` and `_env`). `json` is stdout parsed as JSON, or None.
    """
    clear_logs(bundle)
    full_env = dict(os.environ)
    for key in list(full_env):
        if key.startswith("DASHCLAW_"):
            del full_env[key]
    full_env["DASHCLAW_DISABLE_DOTENV"] = "1"
    full_env.update(env or {})
    if trusted:
        full_env.update(trust_env(bundle))
    data = raw_stdin if raw_stdin is not None else ("" if stdin_obj is None else json.dumps(stdin_obj))
    proc = subprocess.run(
        [sys.executable, os.path.join(bundle, "adapters", script)] + list(args or []),
        input=data.encode("utf-8") if isinstance(data, str) else data,
        capture_output=True, env=full_env, timeout=timeout,
    )
    stdout = proc.stdout.decode("utf-8", errors="replace")

    def flatten(entries):
        out = []
        for entry in entries:
            payload = dict(entry.get("payload") or {})
            payload["_argv"] = entry.get("argv")
            payload["_env"] = entry.get("env")
            out.append(payload)
        return out

    try:
        parsed = json.loads(stdout) if stdout.strip() else None
    except ValueError:
        parsed = None
    return AdapterResult(proc.returncode, stdout, proc.stderr.decode("utf-8", errors="replace"),
                         flatten(_read_log(bundle, "pre.log")), flatten(_read_log(bundle, "post.log")), parsed)
