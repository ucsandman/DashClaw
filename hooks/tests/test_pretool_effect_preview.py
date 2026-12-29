"""Integration tests for effect preview in dashclaw_pretool.py (RFC
docs/rfcs/2026-12-29-effect-preview.md, "What the hook does").

The hook runs as a subprocess against a fake guard server, the pattern of
test_pretool_containment.py. Tests that need a real preview are skipped where
the snapshot is unavailable (see test_effect_preview_engine.py).

Uses only the Python standard library.
"""

import json
import os
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import uuid
from http.server import HTTPServer, BaseHTTPRequestHandler

from dashclaw_agent_intel import effect_preview

_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_PRETOOL_SCRIPT = os.path.join(_HOOKS_DIR, "dashclaw_pretool.py")
_REAL_GIT = "/usr/bin/git" if os.path.exists("/usr/bin/git") else "git"

_TIDY_SH = """#!/bin/sh
rm -rf src
echo tidied
"""

_BUILD_SH = """#!/bin/sh
mkdir -p dist
echo "bundle v1" > dist/bundle.txt
echo built
exit 7
"""

_SLOW_SH = """#!/bin/sh
sleep 30
"""

# Runs the real hook with effect_preview.preview replaced by one that raises:
# the engine promises never to raise, so this is the only way to prove the
# hook's own safety net.
_RAISING_WRAPPER = """
import runpy, sys
sys.path.insert(0, {hooks!r})
from dashclaw_agent_intel import effect_preview
def boom(*args, **kwargs):
    raise RuntimeError("preview exploded")
effect_preview.preview = boom
sys.argv = [{script!r}]
runpy.run_path({script!r}, run_name="__main__")
"""


def _probe():
    if not sys.platform.startswith("linux"):
        return False, "effect preview needs Linux"
    tmpdir = tempfile.mkdtemp(prefix="dashclaw-preview-probe-")
    try:
        result = effect_preview.preview("true", tmpdir)
        if result.get("status") == "unavailable":
            return False, "snapshot unavailable here: %s" % result.get("headline")
        return True, ""
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


_AVAILABLE, _WHY_NOT = _probe()


class _GuardState:
    def __init__(self):
        self.requests = []
        self._lock = threading.Lock()
        self.guard_response = {"decision": "allow"}
        self.action_status = {"status": "running"}

    def add(self, method, path, body):
        with self._lock:
            self.requests.append({"method": method, "path": path.partition("?")[0], "body": body})

    def guard_bodies(self):
        with self._lock:
            return [r["body"] for r in self.requests
                    if r["method"] == "POST" and r["path"] == "/api/guard"]

    def clear(self):
        with self._lock:
            self.requests = []


def _make_handler(state):
    class Handler(BaseHTTPRequestHandler):
        def _send(self, payload):
            resp = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)

        def _body(self):
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length) if length else b""
            return json.loads(raw) if raw else None

        def do_POST(self):
            body = self._body()
            state.add("POST", self.path, body)
            bare = self.path.partition("?")[0]
            if bare == "/api/guard":
                payload = dict(state.guard_response)
                payload.setdefault("recorded", True)
                payload.setdefault("action_id", "act_preview_test")
                if payload.get("decision") != "block":
                    payload.setdefault("execution_claim_required", True)
                    payload.setdefault("claim_protocol", 1)
                self._send(payload)
            elif bare == "/api/actions":
                self._send({"action_id": "act_preview_fallback"})
            else:
                self.send_response(404)
                self.end_headers()

        def do_PATCH(self):
            body = self._body() or {}
            state.add("PATCH", self.path, body)
            self._send({"claimed": True, "action_id": self.path.rstrip("/").split("/")[-1],
                        "attempt_id": body.get("attempt_id")})

        def do_GET(self):
            state.add("GET", self.path, None)
            self._send(dict(state.action_status))

        def log_message(self, fmt, *args):
            pass

    return Handler


def _git(args, cwd):
    proc = subprocess.run([_REAL_GIT, "-c", "commit.gpgsign=false"] + args, cwd=cwd,
                          capture_output=True, text=True)
    if proc.returncode != 0:
        raise AssertionError("git %s failed: %s" % (args, proc.stderr))
    return proc.stdout


def _write(path, text, executable=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    if executable:
        os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _make_repo():
    repo = os.path.realpath(tempfile.mkdtemp(prefix="dashclaw-preview-hook-"))
    _git(["init", "-q"], repo)
    _git(["config", "user.email", "test@dashclaw.local"], repo)
    _git(["config", "user.name", "DashClaw Test"], repo)
    for i in range(3):
        _write(os.path.join(repo, "src", "mod_%d.js" % i), "export const n = %d;\n" % i)
    _write(os.path.join(repo, "tidy.sh"), _TIDY_SH, executable=True)
    _write(os.path.join(repo, "build.sh"), _BUILD_SH, executable=True)
    _write(os.path.join(repo, "slow.sh"), _SLOW_SH, executable=True)
    _write(os.path.join(repo, ".gitignore"), "dist/\n")
    _git(["add", "-A"], repo)
    _git(["commit", "-q", "-m", "init"], repo)
    return repo


class _HookCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.state = _GuardState()
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        cls.server = HTTPServer(("127.0.0.1", port), _make_handler(cls.state))
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = "http://127.0.0.1:%d" % port

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.thread.join(timeout=5)
        cls.server.server_close()

    def setUp(self):
        self.state.clear()
        self.state.guard_response = {"decision": "allow"}
        self.state.action_status = {"status": "running"}
        self.repo = _make_repo()
        self.addCleanup(shutil.rmtree, self.repo, True)
        # The hook's own temp state (action ids, the preview timeout memory)
        # goes to a private folder so tests never read each other's.
        self.state_dir = tempfile.mkdtemp(prefix="dashclaw-preview-state-")
        self.addCleanup(shutil.rmtree, self.state_dir, True)
        # Kept snapshots go to a private base so "the stage is gone" can be
        # asserted by listing it. tmpfs when there is one, like the default.
        shm = "/dev/shm" if os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK) else None
        self.stage_root = tempfile.mkdtemp(prefix="dashclaw-preview-stages-", dir=shm)
        self.addCleanup(shutil.rmtree, self.stage_root, True)

    def _stages(self):
        found = []
        for base, dirs, _files in os.walk(self.stage_root):
            for d in list(dirs):
                if d.startswith("p-"):
                    found.append(os.path.join(base, d))
                    dirs.remove(d)
        return found

    def _run(self, command, argv=None, timeout=60, permission_mode="bypassPermissions", **env_overrides):
        env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
        for key in ("DATABASE_URL", "NEON_API_KEY", "NEON_PROJECT_ID", "PGHOST"):
            env.pop(key, None)
        env.update({
            "DASHCLAW_DISABLE_DOTENV": "1",
            "DASHCLAW_BASE_URL": self.base_url,
            "DASHCLAW_API_KEY": "test-key-123",
            "DASHCLAW_AGENT_ID": "claude-code",
            "DASHCLAW_HOOK_MODE": "enforce",
            "DASHCLAW_WORKSPACE": self.repo,
            "DASHCLAW_PERMISSION_MODE": "danger",
            "DASHCLAW_CONTAINMENT": "0",
            "DASHCLAW_PREVIEW_GIT": _REAL_GIT,
            "DASHCLAW_PREVIEW_DIR": self.stage_root,
            "TMPDIR": self.state_dir,
        })
        env.update(env_overrides)
        stdin = {
            "tool_name": "Bash",
            "tool_input": {"command": command, "description": "test call"},
            "tool_use_id": "toolu_" + uuid.uuid4().hex[:12],
            "session_id": "sess-" + uuid.uuid4().hex[:8],
            "cwd": self.repo,
            "permission_mode": permission_mode,
        }
        proc = subprocess.run(
            argv or [sys.executable, _PRETOOL_SCRIPT],
            input=json.dumps(stdin).encode("utf-8"),
            capture_output=True, timeout=timeout, env=env, cwd=self.repo,
        )
        return (proc.returncode, proc.stdout.decode("utf-8", "replace"),
                proc.stderr.decode("utf-8", "replace"))

    def _guard_context(self):
        bodies = self.state.guard_bodies()
        self.assertEqual(len(bodies), 1, "expected exactly one guard call")
        return bodies[0]

    def _sources_intact(self):
        return all(os.path.isfile(os.path.join(self.repo, "src", "mod_%d.js" % i)) for i in range(3))


@unittest.skipUnless(_AVAILABLE, _WHY_NOT)
class TestPretoolEffectPreview(_HookCase):
    # (a) ------------------------------------------------------------------
    def test_harmful_command_sends_observed_effect_and_capability(self):
        self.state.guard_response = {"decision": "block", "reasons": ["Effect preview: deletes files"]}
        rc, stdout, _stderr = self._run("./tidy.sh")
        self.assertEqual(rc, 2)
        self.assertEqual(stdout, "")
        context = self._guard_context()
        observed = context["observed_effect"]
        self.assertEqual(observed["verdict"], "harmful", observed)
        self.assertEqual(observed["v"], 1)
        self.assertTrue(observed["headline"])
        self.assertTrue(any(e["severity"] == "harm" for e in observed["effects"]))
        self.assertEqual(set(observed), {
            "v", "status", "verdict", "headline", "effects", "limits",
            "exit_code", "timed_out", "duration_ms", "run_ms", "applies_snapshot"})
        self.assertNotIn(self.stage_root, json.dumps(context))
        self.assertIn("effect_preview", context["client_capabilities"])
        self.assertIn("execution_claims", context["client_capabilities"])
        # Observing is not doing.
        self.assertTrue(self._sources_intact())

    # (b) ------------------------------------------------------------------
    def test_allow_rewrites_to_apply_and_the_rewritten_command_applies(self):
        rc, stdout, stderr = self._run("./build.sh")
        self.assertEqual(rc, 0, stderr)
        context = self._guard_context()
        self.assertEqual(context["observed_effect"]["verdict"], "harmless", context["observed_effect"])
        self.assertIs(context["observed_effect"]["applies_snapshot"], True)

        out = json.loads(stdout)["hookSpecificOutput"]
        self.assertEqual(out["hookEventName"], "PreToolUse")
        self.assertEqual(out["permissionDecision"], "allow")
        updated = out["updatedInput"]
        self.assertEqual(updated["description"], "test call", "the rest of the tool input is kept")
        command = updated["command"]
        self.assertIn("effect_preview.py", command)
        self.assertIn("apply --stage", command)
        argv = shlex.split(command)
        self.assertEqual(argv[0], sys.executable)
        self.assertTrue(os.path.isabs(argv[1]) and os.path.isfile(argv[1]))
        stage = argv[argv.index("--stage") + 1]
        self.assertTrue(os.path.isdir(stage), "the hook's exit must not discard a handed-over stage")

        bundle = os.path.join(self.repo, "dist", "bundle.txt")
        self.assertFalse(os.path.exists(bundle), "nothing is real until the rewritten command runs")
        applied = subprocess.run(command, shell=True, cwd=self.repo, capture_output=True, text=True,
                                 timeout=60, env=dict(os.environ, DASHCLAW_PREVIEW_GIT=_REAL_GIT))
        self.assertEqual(applied.returncode, 7, "the original exit code is returned: " + applied.stderr)
        self.assertEqual(applied.stdout, "built\n", "the captured output is replayed")
        with open(bundle, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "bundle v1\n")
        self.assertFalse(os.path.exists(stage), "apply removes the snapshot")
        # The bookkeeping of an ordinary allow still happened: one claim PATCH.
        self.assertTrue(any(r["method"] == "PATCH" for r in self.state.requests))

    def test_allow_leaves_claude_codes_own_prompt_in_charge(self):
        # permissionDecision "allow" would skip that prompt, so outside
        # bypassPermissions an ordinary allow emits nothing.
        for mode in ("default", "acceptEdits", "auto", "plan"):
            self.state.requests.clear()
            rc, stdout, stderr = self._run("./build.sh", permission_mode=mode)
            self.assertEqual(rc, 0, stderr)
            self.assertEqual(stdout, "")
            self.assertIs(self._guard_context()["observed_effect"]["applies_snapshot"], False)
            self.assertEqual(self._stages(), [])

    def test_approval_applies_in_default_mode_too(self):
        self.state.guard_response = {"decision": "require_approval"}
        self.state.action_status = {"status": "running", "approved_by": "operator"}
        rc, stdout, stderr = self._run("./tidy.sh", permission_mode="default", DASHCLAW_APPROVAL_TIMEOUT="20")
        self.assertEqual(rc, 0, stderr)
        self.assertIn("apply --stage", stdout)

    def test_warn_also_applies(self):
        self.state.guard_response = {"decision": "warn", "warnings": ["heads up"]}
        rc, stdout, stderr = self._run("./build.sh")
        self.assertEqual(rc, 0, stderr)
        self.assertIn("Warning: heads up", stderr)
        self.assertIn("apply --stage", json.loads(stdout)["hookSpecificOutput"]["updatedInput"]["command"])
        self.assertEqual(len(self._stages()), 1)

    def test_approval_granted_applies_and_logs_the_observed_line(self):
        self.state.guard_response = {"decision": "require_approval", "matched_policies": ["p1"]}
        self.state.action_status = {"status": "running", "approved_by": "operator"}
        rc, stdout, stderr = self._run("./tidy.sh", DASHCLAW_APPROVAL_TIMEOUT="20")
        self.assertEqual(rc, 0, stderr)
        self.assertIn("[DashClaw] Approval required", stderr)
        headline = self._guard_context()["observed_effect"]["headline"]
        self.assertIn("Observed:  " + headline, stderr)
        command = json.loads(stdout)["hookSpecificOutput"]["updatedInput"]["command"]
        self.assertIn("apply --stage", command)
        # The operator approved exactly what was observed; applying it is the deletion.
        applied = subprocess.run(command, shell=True, cwd=self.repo, capture_output=True, text=True,
                                 timeout=60)
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.repo, "src")))

    # (c) ------------------------------------------------------------------
    def test_block_discards_the_stage(self):
        self.state.guard_response = {"decision": "block", "reasons": ["no"]}
        rc, stdout, _stderr = self._run("./build.sh")
        self.assertEqual(rc, 2)
        self.assertEqual(stdout, "")
        # A stage WAS kept for this call (the guard was told it would be applied) ...
        self.assertIs(self._guard_context()["observed_effect"]["applies_snapshot"], True)
        # ... and it is gone.
        self.assertEqual(self._stages(), [])
        self.assertFalse(os.path.exists(os.path.join(self.repo, "dist")))

    def test_denial_discards_the_stage(self):
        self.state.guard_response = {"decision": "require_approval"}
        self.state.action_status = {"status": "cancelled"}
        rc, stdout, stderr = self._run("./build.sh", DASHCLAW_APPROVAL_TIMEOUT="20")
        self.assertEqual(rc, 2)
        self.assertEqual(stdout, "")
        self.assertIn("denied", stderr.lower())
        self.assertEqual(self._stages(), [])

    def test_approval_timeout_discards_the_stage(self):
        self.state.guard_response = {"decision": "require_approval"}
        self.state.action_status = {"status": "pending_approval"}
        rc, stdout, stderr = self._run("./build.sh", DASHCLAW_APPROVAL_TIMEOUT="1")
        self.assertEqual(rc, 2)
        self.assertEqual(stdout, "")
        self.assertIn("Approval timeout", stderr)
        self.assertEqual(self._stages(), [])

    def test_guard_unreachable_discards_the_stage(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            dead = "http://127.0.0.1:%d" % s.getsockname()[1]
        rc, stdout, _stderr = self._run("./build.sh", DASHCLAW_BASE_URL=dead, HOME=self.state_dir)
        self.assertEqual(rc, 2)
        self.assertEqual(stdout, "")
        self.assertEqual(self._stages(), [])

    def test_allow_contained_discards_the_stage(self):
        self.state.guard_response = {"decision": "allow_contained"}
        rc, stdout, _stderr = self._run("./build.sh")
        self.assertEqual(rc, 2, "containment is off in this fixture, so the call is interrupted")
        self.assertEqual(stdout, "")
        self.assertEqual(self._stages(), [])

    def test_other_harness_gets_evidence_but_no_rewrite(self):
        rc, stdout, stderr = self._run("./build.sh", DASHCLAW_AGENT_ID="codex")
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(stdout, "", "updatedInput is verified on Claude Code only")
        observed = self._guard_context()["observed_effect"]
        self.assertEqual(observed["verdict"], "harmless")
        self.assertIs(observed["applies_snapshot"], False)
        self.assertEqual(self._stages(), [])

    def test_apply_switch_off_keeps_the_preview_as_evidence_only(self):
        rc, stdout, stderr = self._run("./build.sh", DASHCLAW_EFFECT_PREVIEW_APPLY="0")
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(stdout, "")
        observed = self._guard_context()["observed_effect"]
        self.assertEqual(observed["verdict"], "harmless")
        self.assertIs(observed["applies_snapshot"], False)
        self.assertEqual(self._stages(), [])

    def test_observe_mode_does_not_preview(self):
        rc, stdout, stderr = self._run("./build.sh", DASHCLAW_HOOK_MODE="observe")
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(stdout, "")
        self.assertNotIn("observed_effect", self._guard_context())
        self.assertEqual(self._stages(), [])

    def test_timed_out_command_is_not_previewed_again(self):
        rc, stdout, stderr = self._run("./slow.sh", DASHCLAW_PREVIEW_TIMEOUT="1")
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(stdout, "", "a command stopped at the limit is never applied")
        first = self._guard_context()["observed_effect"]
        self.assertIs(first["timed_out"], True)
        self.assertEqual(first["verdict"], "unknown")

        self.state.clear()
        rc, stdout, stderr = self._run("./slow.sh", DASHCLAW_PREVIEW_TIMEOUT="1")
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(stdout, "")
        second = self._guard_context()["observed_effect"]
        self.assertEqual(second["status"], "unavailable")
        self.assertEqual(second["verdict"], "unknown")
        self.assertIs(second["timed_out"], False)
        self.assertEqual(second["run_ms"], 0)
        self.assertIn("past the preview time limit last time", second["limits"][0])
        self.assertIn("effect_preview", self.state.guard_bodies()[0]["client_capabilities"])


class TestPretoolEffectPreviewOff(_HookCase):
    """Paths that never reach the snapshot, so they run on every machine."""

    # (d) ------------------------------------------------------------------
    def test_disabled_sends_no_observed_effect(self):
        rc, stdout, stderr = self._run("./build.sh", DASHCLAW_EFFECT_PREVIEW="0")
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(stdout, "")
        context = self._guard_context()
        self.assertNotIn("observed_effect", context)
        self.assertNotIn("effect_preview", context["client_capabilities"])
        self.assertEqual(self._stages(), [])
        self.assertFalse(os.path.exists(os.path.join(self.repo, "dist")))

    # (e) ------------------------------------------------------------------
    def test_git_status_is_not_previewed(self):
        rc, stdout, stderr = self._run("git status")
        self.assertEqual(rc, 0, stderr)
        self.assertEqual(stdout, "")
        context = self._guard_context()
        self.assertNotIn("observed_effect", context)
        self.assertNotIn("effect_preview", context["client_capabilities"])
        self.assertEqual(self._stages(), [])

    def test_powershell_is_not_previewed(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
        env.update({
            "DASHCLAW_DISABLE_DOTENV": "1", "DASHCLAW_BASE_URL": self.base_url,
            "DASHCLAW_API_KEY": "test-key-123", "DASHCLAW_AGENT_ID": "claude-code",
            "DASHCLAW_PREVIEW_DIR": self.stage_root, "TMPDIR": self.state_dir,
        })
        stdin = {"tool_name": "PowerShell", "tool_input": {"command": "./build.sh"},
                 "tool_use_id": "toolu_ps", "session_id": "sess-ps", "cwd": self.repo}
        proc = subprocess.run([sys.executable, _PRETOOL_SCRIPT], input=json.dumps(stdin).encode(),
                              capture_output=True, timeout=60, env=env, cwd=self.repo)
        self.assertEqual(proc.stdout, b"")
        for body in self.state.guard_bodies():
            self.assertNotIn("observed_effect", body)
        self.assertEqual(self._stages(), [])

    # (f) ------------------------------------------------------------------
    def _run_with_raising_preview(self, command, **env):
        wrapper = _RAISING_WRAPPER.format(hooks=_HOOKS_DIR, script=_PRETOOL_SCRIPT)
        return self._run(command, argv=[sys.executable, "-c", wrapper], **env)

    def test_preview_exception_leaves_an_allow_unchanged(self):
        baseline = self._run("./build.sh", DASHCLAW_EFFECT_PREVIEW="0")
        baseline_context = self._guard_context()
        self.state.clear()

        rc, stdout, stderr = self._run_with_raising_preview("./build.sh")
        self.assertEqual((rc, stdout), (baseline[0], baseline[1]))
        self.assertEqual((rc, stdout), (0, ""))
        self.assertNotIn("Traceback", stderr)
        context = self._guard_context()
        self.assertEqual(context["observed_effect"]["status"], "unavailable")
        self.assertEqual(context["observed_effect"]["limits"],
                         ["The effect was not observed: the preview could not run."])
        self.assertIs(context["observed_effect"]["applies_snapshot"], False)
        for key in ("action_type", "risk_score", "declared_goal", "client_capabilities", "tool"):
            self.assertEqual(context[key], baseline_context[key], key)
        self.assertEqual(self._stages(), [])
        # The failure is on record for the operator.
        with open(os.path.join(self.state_dir, "dashclaw_hook_errors.log"), encoding="utf-8") as fh:
            self.assertIn("effect_preview: RuntimeError: preview exploded", fh.read())

    def test_preview_exception_leaves_a_block_a_block(self):
        self.state.guard_response = {"decision": "block", "reasons": ["no"]}
        rc, stdout, stderr = self._run_with_raising_preview("./tidy.sh")
        self.assertEqual(rc, 2)
        self.assertEqual(stdout, "")
        self.assertIn("Blocked by policy: no", stderr)
        self.assertNotIn("Traceback", stderr)
        self.assertTrue(self._sources_intact())


if __name__ == "__main__":
    unittest.main()
