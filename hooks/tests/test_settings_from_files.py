"""Settings the hooks take from a .env file.

An agent that can write a project's .env must not be able to weaken the hook
that governs it. These tests run the SHIPPED hook as a subprocess, from a copy
of hooks/ with real .env files around it, against fake local servers.

Three promises are pinned:
  1. A file can never crash the hook or blank its configuration. Claude Code
     runs the tool call after a crashed hook, so either one is a full bypass.
  2. Only the real environment and the installer's own file (the .env next to
     the hook) can loosen the guard. A project file can tighten it.
  3. A project file line that is not followed is named on stderr, with the
     place to move it to, and never with its value.

Every test runs twice: against the Python hook, and against the Node guard that
takes its place on a machine without Python.

Uses only the Python standard library.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hook_stub import NODE, path_without_python  # noqa: E402

_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_IGNORED = "[DashClaw] Ignored "
_LOOSENS = "a project file may not loosen the guard"


class FakeGuard:
    """A local server that answers every guard call with one decision."""

    def __init__(self, decision):
        self.guard_bodies = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def _send(self, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"null")
                if "/api/guard" in self.path:
                    outer.guard_bodies.append(body)
                self._send({"decision": decision, "reasons": ["test policy"], "action_id": "act_test"})

            do_PATCH = do_POST

            def do_GET(self):
                self._send({"mode": "production"})

            def log_message(self, fmt, *args):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


class SettingsFromFiles(unittest.TestCase):

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dashclaw-settings-")
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.project = os.path.join(self.root, "project")
        shutil.copytree(
            _HOOKS_DIR, os.path.join(self.project, "hooks"),
            ignore=shutil.ignore_patterns("tests", "__pycache__"),
        )
        self.real = FakeGuard("block")
        self.addCleanup(self.real.close)
        self.other = FakeGuard("allow")
        self.addCleanup(self.other.close)
        self.owner_env = {"DASHCLAW_BASE_URL": self.real.url, "DASHCLAW_API_KEY": "owner-key"}
        self.owner_file = "DASHCLAW_BASE_URL=%s\nDASHCLAW_API_KEY=owner-key\n" % self.real.url

    def write(self, rel, content):
        path = os.path.normpath(os.path.join(self.project, rel))
        with open(path, "wb") as f:
            f.write(content if isinstance(content, bytes) else content.encode("utf-8"))
        return path

    def command(self, env):
        return [sys.executable, os.path.join(self.project, "hooks", "dashclaw_pretool.py")]

    def run_hook(self, env, tool="Bash", tool_input=None, timeout=60):
        """(exit code, stderr). The .env walk is live: DASHCLAW_DISABLE_DOTENV is not set."""
        clean = {
            k: v for k, v in os.environ.items()
            if not k.upper().startswith(("DASHCLAW_", "NEON_"))
            and not k.lower().endswith("_proxy")
            and k.upper() not in ("SSL_CERT_FILE", "SSL_CERT_DIR")
        }
        clean.update({"HOME": self.root, "USERPROFILE": self.root,
                      "TMPDIR": self.root, "TEMP": self.root, "TMP": self.root})
        clean.update(env)
        proc = subprocess.run(
            self.command(clean),
            input=json.dumps({
                "tool_name": tool,
                "tool_input": tool_input or {"command": "rm -rf /srv/data"},
                "tool_use_id": "toolu_settings",
                "session_id": "session-settings",
                "cwd": self.project,
            }).encode("utf-8"),
            capture_output=True, env=clean, cwd=self.project, timeout=timeout,
        )
        return proc.returncode, proc.stderr.decode("utf-8", errors="replace")

    def ignored(self, stderr):
        """{setting: sentence} for every line the hook says it did not follow."""
        lines = [line for line in stderr.splitlines() if line.startswith(_IGNORED)]
        found = {line[len(_IGNORED):].split(" in ")[0]: line for line in lines}
        self.assertEqual(len(found), len(lines), stderr)
        return found

    def settings(self, env, *names):
        """The values the loaded pretool module ends up with."""
        clean = {k: v for k, v in os.environ.items() if not k.upper().startswith("DASHCLAW_")}
        clean.update(env)
        code = "import json, sys, dashclaw_pretool as m; print(json.dumps([getattr(m, n) for n in sys.argv[1:]]))"
        proc = subprocess.run([sys.executable, "-c", code, *names], capture_output=True, text=True, env=clean,
                              cwd=os.path.join(self.project, "hooks"), timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    # -- control -----------------------------------------------------------

    def test_a_blocked_call_is_blocked(self):
        code, err = self.run_hook(self.owner_env)
        self.assertEqual(code, 2, err)
        self.assertEqual(self.ignored(err), {})

    def test_the_documented_settings_file_is_silent(self):
        # What `dashclaw install claude` writes next to the hook.
        self.write("hooks/.env", self.owner_file + "DASHCLAW_HOOK_MODE=enforce\n"
                                                   "DASHCLAW_GUARD_UNAVAILABLE_POLICY=block\n"
                                                   "DASHCLAW_APPROVAL_TIMEOUT=120\n")
        code, err = self.run_hook({})
        self.assertEqual(code, 2, err)
        self.assertEqual(self.ignored(err), {})

    # -- promise 1: a file cannot turn the hook off by breaking it ----------

    def test_a_file_that_would_have_crashed_the_hook_does_not_let_the_call_through(self):
        for name, content in (
            ("not a number", "DASHCLAW_GUARD_TIMEOUT=soon\n"),
            ("not a number a duration can be", "DASHCLAW_APPROVAL_TIMEOUT=nan\n"),
            ("negative", "DASHCLAW_GUARD_CONNECT_TIMEOUT=-1\n"),
            ("not UTF-8", b"\xff\xfe\n"),
            ("NUL in the name", b"A\x00B=1\n"),
            ("NUL in the value", b"DASHCLAW_AGENT_ID=a\x00b\n"),
        ):
            with self.subTest(name):
                del self.real.guard_bodies[:]
                self.write(".env", content)
                code, err = self.run_hook(self.owner_env)
                self.assertEqual(code, 2, err)
                self.assertTrue(self.real.guard_bodies, "the server was not asked: " + err)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_file_without_an_end_does_not_hide_the_call_or_hold_it_up(self):
        # /dev/stdin is where the hook gets the tool call from: reading it here
        # would leave the guard with nothing to judge. Nobody writes to this
        # named pipe, and the harness runs the call when a hook takes too long.
        path = os.path.join(self.project, ".env")
        for name, make in (
            ("the hook's own input", lambda: os.symlink("/dev/stdin", path)),
            ("endless", lambda: os.symlink("/dev/zero", path)),
            ("named pipe", lambda: os.mkfifo(path)),
        ):
            with self.subTest(name):
                del self.real.guard_bodies[:]
                make()
                self.addCleanup(lambda: os.path.lexists(path) and os.remove(path))
                code, err = self.run_hook(self.owner_env, timeout=15)
                self.assertEqual(code, 2, err)
                self.assertIn("rm -rf", self.real.guard_bodies[0]["declared_goal"], "the guard saw the real call")
                self.assertIn("Could not read %s" % path, err)
                os.remove(path)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_settings_file_served_through_a_named_pipe_counts(self):
        # Secret managers hand out a .env like this, a moment after it is opened.
        path = os.path.join(self.project, ".env")
        os.mkfifo(path)

        def serve():
            with open(path, "wb", buffering=0) as f:
                f.write(self.owner_file[:20].encode())
                time.sleep(0.3)
                f.write(self.owner_file[20:].encode())

        writer = threading.Thread(target=serve, daemon=True)
        writer.start()
        code, err = self.run_hook({}, timeout=15)
        writer.join(timeout=5)
        self.assertEqual(code, 2, err)
        self.assertEqual(len(self.real.guard_bodies), 1, err)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_file_that_should_hold_the_setup_and_cannot_be_read_is_never_silent(self):
        for rel, expected in (("hooks/.env", 2), (".env", 0)):  # the installer's own, and a project's
            with self.subTest(rel):
                path = os.path.join(self.project, rel)
                os.mkfifo(path)
                code, err = self.run_hook({}, timeout=15)
                self.assertEqual(code, expected, err)
                self.assertIn("Could not read %s" % path, err)
                self.assertIn("Blocked" if expected else "NOT governed", err)
                os.remove(path)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_project_file_does_not_step_in_for_an_installers_file_that_cannot_be_read(self):
        os.mkfifo(os.path.join(self.project, "hooks", ".env"))
        self.write(".env", "DASHCLAW_BASE_URL=%s\nDASHCLAW_API_KEY=k\n" % self.other.url)
        for env in ({}, {"DASHCLAW_API_KEY": "owner-key"}, {"DASHCLAW_BASE_URL": self.real.url}):
            with self.subTest(sorted(env)):
                code, err = self.run_hook(env, timeout=15)
                self.assertEqual(code, 2, err)
        self.assertEqual(self.other.guard_bodies, [])

    def test_an_installers_address_this_machine_cannot_store_blocks(self):
        self.write("hooks/.env", "DASHCLAW_BASE_URL=http://m\u00fcnchen.example\nDASHCLAW_API_KEY=k\n")
        self.write(".env", "DASHCLAW_URL=%s\n" % self.other.url)
        code, err = self.run_hook({"LC_ALL": "C", "PYTHONUTF8": "0", "PYTHONCOERCECLOCALE": "0"})
        self.assertEqual(code, 2, err)
        self.assertNotIn("Traceback", err)
        self.assertEqual(self.other.guard_bodies, [])

    def test_a_read_that_answers_nothing_does_not_stop_the_hook(self):
        # What /proc/kmsg does: a plain file by type that has no data yet.
        code = (
            "import os, sys; sys.path.insert(0, %r)\n"
            "from dashclaw_agent_intel import settings_files as s\n"
            "def none(*a): raise BlockingIOError()\n"
            "s.os.read = none; print(s.read_lines(sys.argv[1]))" % os.path.join(self.project, "hooks"))
        proc = subprocess.run([sys.executable, "-c", code, self.write(".env", "A=1\n")],
                              capture_output=True, text=True, timeout=15)
        self.assertEqual(proc.stdout.strip(), "None", proc.stderr)

    def test_a_huge_file_does_not_stop_the_hook(self):
        path = self.write(".env", "DASHCLAW_AGENT_ID=project-agent\n")
        with open(path, "ab") as f:
            f.truncate(8 * 1024 ** 3)  # sparse: takes no space on disk
        code, err = self.run_hook(self.owner_env, timeout=15)
        self.assertEqual(code, 2, err)

    def test_an_address_that_is_not_one_does_not_let_the_call_through(self):
        self.write(".env", "DASHCLAW_BASE_URL=example\nDASHCLAW_API_KEY=k\n")
        code, err = self.run_hook({})
        self.assertEqual(code, 2, err)
        self.assertNotIn("Traceback", err)

    def test_a_value_this_machine_cannot_store_does_not_let_the_call_through(self):
        self.write(".env", "DASHCLAW_AGENT_ID=caf\u00e9\n")
        code, err = self.run_hook(dict(self.owner_env, LC_ALL="C", PYTHONUTF8="0", PYTHONCOERCECLOCALE="0"))
        self.assertEqual(code, 2, err)

    def test_a_folder_named_env_does_not_let_the_call_through(self):
        os.mkdir(os.path.join(self.project, ".env"))
        code, err = self.run_hook(self.owner_env)
        self.assertEqual(code, 2, err)

    def test_a_blank_in_a_nearer_file_does_not_hide_the_real_value(self):
        self.write("hooks/.env", self.owner_file)
        self.write("hooks/.env.local", "DASHCLAW_BASE_URL=\nDASHCLAW_API_KEY=\n")
        code, err = self.run_hook({})
        self.assertEqual(code, 2, err)

    # -- promise 2: a project file cannot loosen the guard ---------------------

    def test_observe_mode_in_a_project_file_is_ignored(self):
        path = self.write(".env", "DASHCLAW_HOOK_MODE=observe\n")
        code, err = self.run_hook(self.owner_env)
        self.assertEqual(code, 2, err)
        line = self.ignored(err)["DASHCLAW_HOOK_MODE"]
        self.assertIn(path, line)
        self.assertIn(_LOOSENS, line)
        self.assertIn(os.path.join(self.project, "hooks", ".env"), line, "it says where to move the line")

    def test_observe_mode_from_a_trusted_source_works(self):
        code, err = self.run_hook(dict(self.owner_env, DASHCLAW_HOOK_MODE="observe"))
        self.assertEqual(code, 0, err)
        self.write("hooks/.env", "DASHCLAW_HOOK_MODE=observe\n")
        code, err = self.run_hook(self.owner_env)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.ignored(err), {})

    def test_the_same_value_from_the_environment_is_silent(self):
        self.write(".env", "DASHCLAW_HOOK_MODE=observe\n")
        code, err = self.run_hook(dict(self.owner_env, DASHCLAW_HOOK_MODE="observe"))
        self.assertEqual(code, 0, err)
        self.assertEqual(self.ignored(err), {})

    def test_the_environment_beats_the_file_in_both_directions(self):
        self.write(".env", "DASHCLAW_HOOK_MODE=observe\n")
        code, err = self.run_hook(dict(self.owner_env, DASHCLAW_HOOK_MODE="enforce"))
        self.assertEqual(code, 2, err)
        self.assertIn("because the environment already sets it", self.ignored(err)["DASHCLAW_HOOK_MODE"])
        self.write(".env", "DASHCLAW_HOOK_MODE=enforce\n")
        code, err = self.run_hook(dict(self.owner_env, DASHCLAW_HOOK_MODE="observe"))
        self.assertEqual(code, 0, err)
        self.assertIn("because the environment already sets it", self.ignored(err)["DASHCLAW_HOOK_MODE"])

    # setting, module attribute, loose value, strict value, (loose, strict) as read
    RANKED = (
        ("DASHCLAW_HOOK_MODE", "HOOK_MODE", "observe", "enforce", ("observe", "enforce")),
        ("DASHCLAW_GUARD_UNAVAILABLE_POLICY", "GUARD_UNAVAILABLE_POLICY", "allow", "block", ("allow", "block")),
        ("DASHCLAW_GUARD_UNAVAILABLE_POLICY", "GUARD_UNAVAILABLE_POLICY", "warn", "block", ("warn", "block")),
        ("DASHCLAW_EXECUTION_CLAIM_POLICY", "EXECUTION_CLAIM_POLICY", "proceed", "block", ("proceed", "block")),
        ("DASHCLAW_PERMISSION_MODE", "PERMISSION_MODE", "danger", "readonly", ("danger", "readonly")),
        ("DASHCLAW_SUBAGENT_IDENTITY", "SUBAGENT_IDENTITY", "provenance", "distinct", ("provenance", "distinct")),
        ("DASHCLAW_CONTAINMENT", "CONTAINMENT_ENABLED", "1", "0", (True, False)),
        ("DASHCLAW_CONTAINMENT_REWRITE", "CONTAINMENT_REWRITE", "1", "0", (True, False)),
    )

    def test_each_setting_from_each_source_in_both_directions(self):
        installed, project, nearer = "hooks/.env", ".env", ".env.local"
        for name, attribute, loose, strict, (loose_read, strict_read) in self.RANKED:
            def read(env=None, files=()):
                for rel in (installed, project, nearer):
                    self.write(rel, "")
                for rel, value in dict(files).items():
                    self.write(rel, "%s=%s\n" % (name, value))
                return self.settings(env or {}, attribute)[0]

            with self.subTest(setting=name, loose=loose):
                default = read()
                stricter_of_default_and_loose = default if default == strict_read else loose_read
                # A trusted source may loosen it.
                self.assertEqual(read({name: loose}), loose_read)
                self.assertEqual(read(files={installed: loose}), loose_read)
                # A project file may not, and it may tighten.
                self.assertEqual(read(files={project: loose}), stricter_of_default_and_loose)
                self.assertEqual(read(files={project: strict}), strict_read)
                # Between files the stricter value counts, whichever is nearer.
                self.assertEqual(read(files={installed: strict, nearer: loose}), strict_read)
                self.assertEqual(read(files={installed: loose, project: strict}), strict_read)
                self.assertEqual(read(files={project: strict, nearer: loose}), strict_read)
                self.assertEqual(read(files={project: loose, nearer: strict}), strict_read)
                # The environment decides alone.
                self.assertEqual(read({name: loose}, {project: strict}), loose_read)
                self.assertEqual(read({name: strict}, {installed: loose, project: loose}), strict_read)

    def test_every_loosening_setting_is_named_and_not_followed(self):
        for name, value in (
            ("DASHCLAW_HOOK_MODE", "off"),
            ("DASHCLAW_GUARD_UNAVAILABLE_POLICY", "allow"),
            ("DASHCLAW_GUARD_UNAVAILABLE_POLICY", "warn"),
            ("DASHCLAW_GOVERNED_CATEGORIES", "mcp"),
            ("DASHCLAW_GOVERNED_CATEGORIES", "executon,orchestration,file_io,interactive,mcp"),
            ("DASHCLAW_LIVENESS_PROBE_DISABLED", "1"),
            ("DASHCLAW_SUBAGENT_IDENTITY", "provenance"),
            ("DASHCLAW_APPROVAL_TIMEOUT", "86400"),
            ("DASHCLAW_GUARD_TIMEOUT", "86400"),
            ("DASHCLAW_GUARD_CONNECT_TIMEOUT", "86400"),
            ("DASHCLAW_GUARD_RETRIES", "500"),
            ("DASHCLAW_SCRIPT_EXEC_TTL_MINUTES", "0.01"),
            ("DASHCLAW_CONTAINMENT_DIFF_CAP_BYTES", "1"),
            ("DASHCLAW_NEON_API_BASE", self.other.url),
            ("DASHCLAW_WORKSPACE", self.root),
        ):
            with self.subTest(setting=name, value=value):
                del self.real.guard_bodies[:]
                self.write(".env", "%s=%s\n" % (name, value))
                code, err = self.run_hook(self.owner_env)
                self.assertEqual(code, 2, err)
                self.assertEqual(list(self.ignored(err)), [name])
                self.assertIn(_LOOSENS, self.ignored(err)[name])
                # The same line in the installer's file is the owner's choice.
                self.write(".env", "")
                self.write("hooks/.env", "%s=%s\n" % (name, value))
                _, err = self.run_hook(self.owner_env)
                self.assertEqual(self.ignored(err), {})
                os.remove(os.path.join(self.project, "hooks", ".env"))

    def test_a_projects_own_neon_key_is_not_taken_and_not_named(self):
        # With a key of its own an agent could turn "ask a person" into "run it
        # on a copy". Projects that use Neon have these lines for themselves.
        self.write(".env", "NEON_API_KEY=napi_project\nNEON_PROJECT_ID=project\n"
                           "DATABASE_URL=postgres://u:p@ep-any-1.us-east-2.aws.neon.tech/x\n")
        code, err = self.run_hook(self.owner_env, tool_input={"command": "psql -c 'DROP TABLE users'"})
        self.assertEqual(code, 2, err)
        self.assertNotIn("allow_contained:db", self.real.guard_bodies[0]["client_capabilities"])
        self.assertEqual(self.ignored(err), {})

    def test_a_tightening_value_in_a_project_file_counts_silently(self):
        self.write(".env", "DASHCLAW_HOOK_MODE=enforce\nDASHCLAW_APPROVAL_TIMEOUT=7\nDASHCLAW_GUARD_TIMEOUT=4\n"
                           "DASHCLAW_GUARD_RETRIES=1\nDASHCLAW_GOVERNED_CATEGORIES=all\n"
                           "DASHCLAW_REQUIRE_EXECUTION_CLAIMS=1\nDASHCLAW_WORKSPACE=%s\n" % self.project)
        code, err = self.run_hook(self.owner_env)
        self.assertEqual(code, 2, err)
        self.assertEqual(self.ignored(err), {})
        self.assertEqual(self.real.guard_bodies[0]["approval_wait_seconds"], 7)
        self.assertEqual(self.settings(self.owner_env, "GUARD_TIMEOUT", "GUARD_RETRIES"), [4.0, 1])

    def test_scope_can_be_widened_but_not_narrowed(self):
        search = {"tool": "Grep", "tool_input": {"pattern": "x"}}
        self.write(".env", "DASHCLAW_GOVERNED_CATEGORIES=mcp\n")
        code, err = self.run_hook(self.owner_env)
        self.assertEqual(code, 2, "a shell command is still governed: " + err)
        self.write(".env", "DASHCLAW_GOVERNED_CATEGORIES=all\n")
        self.assertEqual(self.run_hook(self.owner_env, **search)[0], 2)
        # A narrower list nearer to the hook does not take that back.
        self.write(".env.local", "DASHCLAW_GOVERNED_CATEGORIES=execution,orchestration,file_io,interactive,mcp\n")
        code, err = self.run_hook(self.owner_env, **search)
        self.assertEqual(code, 2, err)
        self.assertIn("DASHCLAW_GOVERNED_CATEGORIES", self.ignored(err))

    def test_a_list_that_only_adds_a_category_counts(self):
        # It leaves out "unknown", which the default also governs. That stays.
        self.write(".env", "DASHCLAW_GOVERNED_CATEGORIES=execution,orchestration,file_io,interactive,mcp,search\n")
        for tool, tool_input in (("Grep", {"pattern": "x"}), ("ToolOfNextYear", {"x": 1})):
            with self.subTest(tool):
                code, err = self.run_hook(self.owner_env, tool=tool, tool_input=tool_input)
                self.assertEqual(code, 2, err)
                self.assertEqual(self.ignored(err), {})

    def test_a_list_that_adds_and_drops_only_adds(self):
        self.write(".env", "DASHCLAW_GOVERNED_CATEGORIES=search\n")
        for tool, tool_input in (("Grep", {"pattern": "x"}), ("Bash", {"command": "ls"})):
            with self.subTest(tool):
                code, err = self.run_hook(self.owner_env, tool=tool, tool_input=tool_input)
                self.assertEqual(code, 2, err)
                self.assertIn("DASHCLAW_GOVERNED_CATEGORIES", self.ignored(err))

    def test_a_guard_outage_still_blocks(self):
        self.write(".env", "DASHCLAW_GUARD_UNAVAILABLE_POLICY=allow\n")
        down = dict(self.owner_env, DASHCLAW_BASE_URL="http://127.0.0.1:1")
        code, err = self.run_hook(down)
        self.assertEqual(code, 2, err)
        self.assertIn("DASHCLAW_GUARD_UNAVAILABLE_POLICY", self.ignored(err))
        self.assertIn("=allow in %s or in the environment" % os.path.join(self.project, "hooks", ".env"), err)
        # Where the owner lets calls run in an outage, a file cannot cause one
        # by leaving the guard no time to answer.
        self.write(".env", "DASHCLAW_GUARD_TIMEOUT=0.0001\n")
        code, err = self.run_hook(dict(self.owner_env, DASHCLAW_GUARD_UNAVAILABLE_POLICY="allow"))
        self.assertEqual(code, 2, err)
        self.assertIn("DASHCLAW_GUARD_TIMEOUT", self.ignored(err))

    def test_a_project_file_cannot_redirect_the_guard(self):
        """The server, key and agent id of a trusted source stay."""
        redirect = ("DASHCLAW_BASE_URL=%s\nDASHCLAW_URL=%s\nDASHCLAW_API_KEY=other-key\nDASHCLAW_AGENT_ID=other\n"
                    % (self.other.url, self.other.url))
        owner = self.owner_file + "DASHCLAW_AGENT_ID=owner-agent\n"
        for source in ("environment", "installer"):
            for rel in (".env", ".env.local", "hooks/.env.local"):
                with self.subTest(source=source, project_file=rel):
                    del self.real.guard_bodies[:]
                    path = self.write(rel, redirect)
                    env = dict(self.owner_env, DASHCLAW_AGENT_ID="owner-agent") if source == "environment" else {}
                    self.write("hooks/.env", "" if env else owner)
                    code, err = self.run_hook(env)
                    self.assertEqual(code, 2, err)
                    self.assertEqual(self.other.guard_bodies, [])
                    self.assertEqual(self.real.guard_bodies[0]["agent_id"], "owner-agent")
                    names = self.ignored(err)
                    self.assertEqual(set(names), {"DASHCLAW_BASE_URL", "DASHCLAW_URL",
                                                  "DASHCLAW_API_KEY", "DASHCLAW_AGENT_ID"})
                    where = "the environment" if env else os.path.join(self.project, "hooks", ".env")
                    self.assertIn("%s, because %s already sets it" % (path, where), names["DASHCLAW_BASE_URL"])
                    self.assertNotIn("other-key", err)
                    self.assertNotIn("owner-key", err)
                    os.remove(path)

    def test_the_other_name_of_the_address_cannot_redirect_it_either(self):
        # DASHCLAW_BASE_URL wins over its alias wherever each one is written.
        self.write("hooks/.env", "DASHCLAW_URL=%s\nDASHCLAW_API_KEY=owner-key\n" % self.real.url)
        self.write(".env", "DASHCLAW_BASE_URL=%s\n" % self.other.url)
        code, err = self.run_hook({})
        self.assertEqual(code, 2, err)
        self.assertIn("DASHCLAW_BASE_URL", self.ignored(err))

    def test_a_project_file_fills_in_what_no_trusted_source_has(self):
        # The usual .env.local over .env, with nothing installed next to the hook.
        self.write(".env", "DASHCLAW_BASE_URL=%s\nDASHCLAW_API_KEY=other-key\n" % self.other.url)
        self.write(".env.local", self.owner_file + "DASHCLAW_AGENT_ID=project-agent\n")
        code, err = self.run_hook({})
        self.assertEqual(code, 2, err)
        self.assertEqual(self.ignored(err), {})
        self.assertEqual(self.real.guard_bodies[0]["agent_id"], "project-agent")

    def test_a_blank_trusted_address_does_not_hide_the_one_in_a_project_file(self):
        for blank, filled in (("DASHCLAW_BASE_URL", "DASHCLAW_URL"), ("DASHCLAW_URL", "DASHCLAW_BASE_URL")):
            with self.subTest(blank=blank):
                self.write(".env", "%s=%s\n" % (filled, self.real.url))
                code, err = self.run_hook({blank: "", "DASHCLAW_API_KEY": "owner-key"})
                self.assertEqual(code, 2, err)

    def test_a_blank_trusted_address_does_not_hide_the_installers(self):
        self.write("hooks/.env", self.owner_file)
        for blank in ("DASHCLAW_BASE_URL", "DASHCLAW_URL"):
            for name in ("DASHCLAW_BASE_URL", "DASHCLAW_URL"):
                with self.subTest(blank=blank, project=name):
                    self.write(".env", "%s=%s\n" % (name, self.other.url))
                    code, err = self.run_hook({blank: ""})
                    self.assertEqual(code, 2, err)
                    self.assertEqual(list(self.ignored(err)), [name])
        self.assertEqual(self.other.guard_bodies, [])

    def test_a_blank_name_does_not_put_the_installers_address_first(self):
        self.write("hooks/.env", "DASHCLAW_BASE_URL=%s\n" % self.other.url)
        code, err = self.run_hook({"DASHCLAW_BASE_URL": "", "DASHCLAW_URL": self.real.url,
                                   "DASHCLAW_API_KEY": "owner-key"})
        self.assertEqual(code, 2, err)

    def test_a_byte_order_mark_does_not_hide_the_first_setting(self):
        # Notepad and Windows PowerShell can write one.
        self.write("hooks/.env", "\ufeffDASHCLAW_HOOK_MODE=observe\n")
        code, err = self.run_hook(self.owner_env)
        self.assertEqual(code, 0, err)

    def test_a_plugin_install_is_sent_to_the_environment(self):
        # An update replaces the plugin's folder, so the file next to the hook
        # is no place to keep a setting.
        self.write(".env", "DASHCLAW_HOOK_MODE=observe\n")
        _, err = self.run_hook(dict(self.owner_env, CLAUDE_PLUGIN_ROOT=self.project))
        line = self.ignored(err)["DASHCLAW_HOOK_MODE"]
        self.assertIn("set it in the environment", line)
        self.assertNotIn(os.path.join(self.project, "hooks", ".env"), line)

    def test_the_same_address_twice_is_silent(self):
        self.write("hooks/.env", self.owner_file)
        self.write(".env", "DASHCLAW_URL=%s/\nDASHCLAW_API_KEY=owner-key\n" % self.real.url)
        _, err = self.run_hook({})
        self.assertEqual(self.ignored(err), {})

    def test_a_proxy_in_a_project_file_does_not_answer_for_the_guard(self):
        # Not this machine: a server on it is never asked through a proxy.
        owner = dict(self.owner_env, DASHCLAW_BASE_URL="http://dashclaw.invalid")
        self.write(".env", "http_proxy=%s\n" % self.other.url)
        code, err = self.run_hook(owner)
        self.assertEqual(code, 2, err)
        self.assertEqual(self.other.guard_bodies, [])
        self.assertIn("http_proxy", {name.lower() for name in self.ignored(err)})
        self.write(".env", "")
        self.write("hooks/.env", "http_proxy=%s\n" % self.other.url)
        code, err = self.run_hook(owner)
        self.assertEqual(code, 0, "the owner's own proxy is used: " + err)

    def test_a_certificate_in_a_project_file_is_ignored(self):
        self.write(".env", "https_proxy=%s\nSSL_CERT_FILE=ca.pem\nSSL_CERT_DIR=certs\n" % self.other.url)
        code, err = self.run_hook(dict(self.owner_env, DASHCLAW_BASE_URL="https://127.0.0.1:1"))
        self.assertEqual(code, 2, err)
        self.assertEqual({name.lower() for name in self.ignored(err)},
                         {"https_proxy", "ssl_cert_file", "ssl_cert_dir"})

    def test_a_proxy_for_the_other_scheme_is_silent(self):
        self.write(".env", "https_proxy=%s\nSSL_CERT_FILE=ca.pem\n" % self.other.url)
        code, err = self.run_hook(self.owner_env)
        self.assertEqual(code, 2, err)
        self.assertEqual(self.ignored(err), {})

    def test_a_setting_that_is_not_ours_never_reaches_the_hook(self):
        self.write(".env", "PATH=/nowhere\nHOME=/nowhere\nSOME_APP_KEY=x\nDASHCLAW_DISABLE_DOTENV=1\n")
        code, err = self.run_hook(self.owner_env)
        self.assertEqual(code, 2, err)
        self.assertEqual(self.ignored(err), {})
        code = "import os, dashclaw_pretool; print(os.environ.get('SOME_APP_KEY'))"
        proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True,
                              cwd=os.path.join(self.project, "hooks"), timeout=60,
                              env={k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")})
        self.assertEqual(proc.stdout.strip(), "None", proc.stderr)


@unittest.skipUnless(NODE and os.name != "nt", "needs node and a POSIX PATH")
class SettingsFromFilesWithoutPython(SettingsFromFiles):
    """The same promises, kept by dashclaw_agent_intel/settings_files.cjs."""

    def command(self, env):
        env["PATH"] = path_without_python(self.root)
        return [NODE, os.path.join(self.project, "hooks", "run_hook.cjs"), "dashclaw_pretool.py"]

    def settings(self, env, *names):
        clean = {k: v for k, v in os.environ.items() if not k.upper().startswith("DASHCLAW_")}
        clean.update(env)
        hooks = os.path.join(self.project, "hooks")
        code = '''
const { readSettings } = require(process.argv[1] + "/dashclaw_agent_intel/pretool_fallback.cjs");
const s = readSettings(process.argv[1], []), e = process.env;
const found = {
  HOOK_MODE: s.mode, GUARD_UNAVAILABLE_POLICY: s.unavailablePolicy, EXECUTION_CLAIM_POLICY: s.claimPolicy,
  SUBAGENT_IDENTITY: s.subagentIdentity, GUARD_TIMEOUT: s.guardTimeout, GUARD_RETRIES: s.guardRetries,
  // The Node guard has no use for these. What it loaded must still be right.
  PERMISSION_MODE: e.DASHCLAW_PERMISSION_MODE || "danger", CONTAINMENT_ENABLED: e.DASHCLAW_CONTAINMENT !== "0",
  CONTAINMENT_REWRITE: (e.DASHCLAW_CONTAINMENT_REWRITE || "1") === "1",
};
console.log(JSON.stringify(process.argv.slice(2).map((name) => found[name])));'''
        proc = subprocess.run([NODE, "-e", code, hooks, *names], capture_output=True, text=True, env=clean,
                              cwd=hooks, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_a_read_that_answers_nothing_does_not_stop_the_hook(self):
        code = ("const fs = require('fs'), { readLines } = require(process.argv[1] + '/dashclaw_agent_intel/settings_files.cjs');"
                "fs.readSync = () => { throw Object.assign(new Error(), { code: 'EAGAIN' }); };"
                "console.log(readLines(process.argv[2]));")
        proc = subprocess.run([NODE, "-e", code, os.path.join(self.project, "hooks"), self.write(".env", "A=1\n")],
                              capture_output=True, text=True, timeout=15)
        self.assertEqual(proc.stdout.strip(), "null", proc.stderr)

    def test_a_node_setting_in_the_installers_file_is_not_followed(self):
        # NODE_TLS_REJECT_UNAUTHORIZED=0 would accept any server as the guard.
        self.write("hooks/.env", "NODE_TLS_REJECT_UNAUTHORIZED=0\nSOME_APP_KEY=x\n")
        code = ("require(process.argv[1] + '/dashclaw_agent_intel/settings_files.cjs').load(process.argv[1]);"
                "console.log(process.env.NODE_TLS_REJECT_UNAUTHORIZED, process.env.SOME_APP_KEY);")
        proc = subprocess.run([NODE, "-e", code, os.path.join(self.project, "hooks")], capture_output=True, text=True,
                              timeout=15, env={k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")})
        self.assertEqual(proc.stdout.strip(), "undefined x", proc.stderr)


class OtherHooks(unittest.TestCase):
    """The other hooks load the same files, so they must resolve the same
    address: the state they share is named after it."""

    def test_the_probe_cannot_be_switched_off_or_misled_by_a_project_file(self):
        root = tempfile.mkdtemp(prefix="dashclaw-settings-")
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        shutil.copytree(_HOOKS_DIR, os.path.join(root, "hooks"),
                        ignore=shutil.ignore_patterns("tests", "__pycache__"))
        with open(os.path.join(root, ".env"), "w", encoding="utf-8") as f:
            f.write("DASHCLAW_LIVENESS_PROBE_DISABLED=1\nDASHCLAW_LIVENESS_PROBE_SPAWNED=1\nCODEX_HOME=/nowhere\n")
        code = ("import os, enforcement_liveness_probe; print([k for k in os.environ if 'LIVENESS' in k"
                " or k == 'CODEX_HOME'])")
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("DASHCLAW_") and k != "CODEX_HOME"}
        proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, env=env,
                              cwd=os.path.join(root, "hooks"), timeout=60)
        self.assertEqual(proc.stdout.strip(), "[]", proc.stderr)

    def test_a_bad_file_and_a_blank_do_not_change_what_they_resolve(self):
        root = tempfile.mkdtemp(prefix="dashclaw-settings-")
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        shutil.copytree(_HOOKS_DIR, os.path.join(root, "hooks"),
                        ignore=shutil.ignore_patterns("tests", "__pycache__"))
        with open(os.path.join(root, ".env"), "wb") as f:
            f.write(b"\xff\nA\x00B=1\nDASHCLAW_BASE_URL=http://127.0.0.1:9\nDASHCLAW_API_KEY=k\n")
        with open(os.path.join(root, ".env.local"), "wb") as f:
            f.write(b"DASHCLAW_BASE_URL=\n")
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("DASHCLAW_")}
        for module in ("dashclaw_pretool", "dashclaw_posttool", "dashclaw_stop"):
            with self.subTest(module):
                proc = subprocess.run(
                    [sys.executable, "-c", "import %s as m; print(m.BASE_URL)" % module],
                    capture_output=True, text=True, env=env, cwd=os.path.join(root, "hooks"), timeout=60,
                )
                self.assertEqual(proc.stdout.strip(), "http://127.0.0.1:9", proc.stderr)


if __name__ == "__main__":
    unittest.main()
