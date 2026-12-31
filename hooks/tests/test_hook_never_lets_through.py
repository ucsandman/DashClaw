"""Security review, 2026-12: what happens when the hook cannot do its work.

A PreToolUse hook that exits with anything but 2 lets the call run. So a crash,
a signal or an endless settings file must end like "no decision available", and
an installation without a server must not be blocked by any of it.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_ROOT = os.path.dirname(_HOOKS_DIR)
sys.path.insert(0, _HOOKS_DIR)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from dashclaw_agent_intel import secret_scan, settings_files  # noqa: E402
from dashclaw_agent_intel.file_scanner import scan_file_operation  # noqa: E402
from test_pretool_fail_closed import _HookRunner  # noqa: E402

GENERATED = "q7Rk2" + "Lm9Zx4Tv8Bn3Wc6"
_LAUNCHERS = [os.path.join(_HOOKS_DIR, "run_hook.cjs"),
              os.path.join(_ROOT, "plugins", "dashclaw", "hooks", "run_hook.cjs")]


def _clean_env(folder, **more):
    env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
    env.update(HOME=folder, TMPDIR=folder, TEMP=folder, TMP=folder, **more)
    return env


CONFIGURED = {"DASHCLAW_BASE_URL": "http://127.0.0.1:9", "DASHCLAW_API_KEY": "unit-test-key"}


class TestBoundedReader(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="dashclaw_reader_")
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)

    def path(self, name):
        return os.path.join(self.dir, name)

    def test_a_link_to_an_endless_file_is_not_read(self):
        for target in ("/dev/zero", "/proc/self/pagemap", "/proc/self/environ"):
            if not os.path.exists(target):
                continue
            with self.subTest(target):
                link = self.path(".env")
                os.symlink(target, link)
                started = time.time()
                self.assertEqual(secret_scan._env_file_pairs(link), [])
                self.assertIsNone(settings_files.read_file(link, 64 * 1024))
                self.assertLess(time.time() - started, 1)
                os.remove(link)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_named_pipe_is_not_waited_for(self):
        os.mkfifo(self.path(".env"))
        started = time.time()
        self.assertEqual(secret_scan._env_file_pairs(self.path(".env")), [])
        self.assertLess(time.time() - started, 1)

    def test_a_link_to_a_plain_file_is_read(self):
        with open(self.path("shared"), "w", encoding="utf-8") as f:
            f.write("API_TOKEN=" + GENERATED + "\n")
        os.symlink(self.path("shared"), self.path(".env"))
        self.assertEqual(secret_scan.known_secret_values(self.dir).count(GENERATED), 1)

    def test_a_long_file_is_read_up_to_the_limit(self):
        with open(self.path(".env"), "w", encoding="utf-8") as f:
            f.write("A_TOKEN=first\n" + "# filler\n" * 9000 + "B_TOKEN=last\n")
        self.assertEqual(secret_scan._env_file_pairs(self.path(".env")), [("A_TOKEN", "first")])


class TestErrorsEndWithoutAVerdict(_HookRunner):
    """The four inputs that crashed the hook, and errors nobody thought of."""

    def send(self, tool_name, tool_input, **env):
        return self.run_hook(json.dumps({
            "tool_name": tool_name, "tool_input": tool_input, "tool_use_id": "tu-crash",
        }).encode("utf-8"), env_overrides=env or None)

    def test_the_crashing_inputs_reach_the_guard(self):
        nested = {}
        for _ in range(400):
            nested = {"a": nested}
        for name, tool, tool_input in (
            ("lone surrogate", "Write", {"file_path": "a.txt", "content": "x\ud83d"}),
            ("lone surrogate in a cell", "NotebookEdit", {"notebook_path": "a.ipynb", "new_source": "x\ud83d"}),
            ("deep nesting", "mcp__store__put", nested),
        ):
            with self.subTest(name):
                self.state.clear()
                code, _out, err = self.send(tool, tool_input)
                self.assertEqual(code, 0, err)
                self.assertIn("/api/guard", self.state.paths())

    def test_a_secret_that_is_not_text_does_not_stop_the_hook(self):
        self.assertEqual(secret_scan.mask_live_secrets("nothing here", ["zq9\udcff-token-1"]), ("nothing here", 0))

    def test_a_surrogate_does_not_stop_the_file_scanner(self):
        self.assertIsInstance(scan_file_operation("a.txt", "x\ud83d", workspace="/w"), dict)

    @unittest.skipIf(os.name == "nt", "a folder in use cannot be deleted there")
    def test_a_deleted_folder_does_not_stop_the_hook(self):
        gone = tempfile.mkdtemp()
        env = _clean_env(self.tmp_dir, DASHCLAW_BASE_URL=self.base_url, DASHCLAW_API_KEY="unit-test-key")
        code = ("import os, runpy, sys; os.rmdir(os.getcwd()); sys.argv = [sys.argv[1]]; "
                "runpy.run_path(sys.argv[0], run_name='__main__')")
        done = subprocess.run([sys.executable, "-c", code, os.path.join(_HOOKS_DIR, "dashclaw_pretool.py")],
                              cwd=gone, env=env, capture_output=True, timeout=20,
                              input=json.dumps({"tool_name": "Bash", "tool_input": {"command": "ls"}, "tool_use_id": "t"}).encode())
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("/api/guard", self.state.paths())

    def broken(self, before="", **env):
        """The hook with one function that fails."""
        code = ("import sys; sys.path.insert(0, %r)\n%s\nimport dashclaw_pretool as pre\n"
                "def fail(*a, **k): raise KeyError('surprise')\n"
                "pre._read_hook_input = fail\npre._run()" % (_HOOKS_DIR, before))
        done = subprocess.run([sys.executable, "-c", code], env=_clean_env(self.tmp_dir, **env),
                              cwd=self.tmp_dir, capture_output=True, timeout=20, input=b"{}")
        return done.returncode, done.stderr.decode()

    def test_any_other_error_holds_the_call(self):
        code, err = self.broken(**CONFIGURED)
        self.assertEqual(code, 2, err)
        self.assertIn("KeyError", err)

    def test_the_documented_settings_still_loosen_it(self):
        for extra in ({"DASHCLAW_HOOK_MODE": "observe"}, {"DASHCLAW_GUARD_UNAVAILABLE_POLICY": "allow"},
                      {"DASHCLAW_GUARD_UNAVAILABLE_POLICY": "warn"}):
            with self.subTest(extra):
                code, err = self.broken(**CONFIGURED, **extra)
                self.assertEqual(code, 0, err)

    def test_without_a_server_nothing_is_blocked(self):
        self.assertEqual(self.broken()[0], 0)

    def test_bytes_that_are_not_text_hold_the_call(self):
        code, _out, err = self.run_hook(b'{"tool_name": "Bash", "x": "\xff\xfe"}')
        self.assertEqual(code, 2, err)

    def test_an_installation_with_a_missing_file_holds_the_call(self):
        folder = os.path.join(self.tmp_dir, "partial")
        shutil.copytree(_HOOKS_DIR, folder, ignore=shutil.ignore_patterns("tests", "__pycache__", ".env"))
        os.remove(os.path.join(folder, "dashclaw_agent_intel", "secret_scan.py"))
        for env, expected in ((CONFIGURED, 2), ({}, 0), ({**CONFIGURED, "DASHCLAW_HOOK_MODE": "observe"}, 0)):
            with self.subTest(env):
                done = subprocess.run([sys.executable, os.path.join(folder, "dashclaw_pretool.py")], input=b"{}",
                                      env=_clean_env(self.tmp_dir, **env), cwd=self.tmp_dir, capture_output=True, timeout=20)
                self.assertEqual(done.returncode, expected, done.stderr)


@unittest.skipUnless(shutil.which("node"), "needs node")
class TestLauncher(unittest.TestCase):
    """run_hook.cjs with a hook that dies instead of answering."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="dashclaw_launcher_")
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)

    def launch(self, launcher, body, script="dashclaw_pretool.py", own_env=None, **env):
        hooks = tempfile.mkdtemp(dir=self.dir)
        shutil.copy(launcher, os.path.join(hooks, "run_hook.cjs"))
        shutil.copytree(os.path.join(_HOOKS_DIR, "dashclaw_agent_intel"), os.path.join(hooks, "dashclaw_agent_intel"),
                        ignore=shutil.ignore_patterns("__pycache__"))
        with open(os.path.join(hooks, script), "w", encoding="utf-8") as f:
            f.write(body)
        if own_env is not None:
            with open(os.path.join(hooks, ".env"), "w", encoding="utf-8") as f:
                f.write(own_env)
        done = subprocess.run([shutil.which("node"), os.path.join(hooks, "run_hook.cjs"), script], input=b"{}",
                              cwd=self.dir, env=_clean_env(self.dir, **env), capture_output=True, timeout=60)
        return done.returncode, done.stderr.decode()

    KILLED = "import os, signal\nos.kill(os.getpid(), signal.SIGKILL)\n"

    def each(self, *args, **kwargs):
        for launcher in _LAUNCHERS:
            with self.subTest(launcher):
                yield self.launch(launcher, *args, **kwargs)

    @unittest.skipIf(os.name == "nt", "needs signals")
    def test_a_killed_hook_holds_the_call(self):
        for code, err in self.each(self.KILLED, **CONFIGURED):
            self.assertEqual(code, 2, err)
            self.assertIn("NOT governed", err)

    def test_a_crashed_hook_holds_the_call(self):
        for code, err in self.each("raise SystemExit(1)", **CONFIGURED):
            self.assertEqual(code, 2, err)

    def test_the_verdicts_of_the_hook_pass_through(self):
        for verdict in (0, 2):
            for code, err in self.each("raise SystemExit(%d)" % verdict, **CONFIGURED):
                self.assertEqual(code, verdict, err)

    @unittest.skipIf(os.name == "nt", "needs signals")
    def test_the_documented_settings_loosen_it(self):
        for extra in ({"DASHCLAW_HOOK_MODE": "observe"}, {"DASHCLAW_GUARD_UNAVAILABLE_POLICY": "allow"}):
            for code, err in self.each(self.KILLED, **CONFIGURED, **extra):
                self.assertEqual(code, 0, err)

    @unittest.skipIf(os.name == "nt", "needs signals")
    def test_the_file_of_the_installer_counts(self):
        server = "DASHCLAW_BASE_URL=http://127.0.0.1:9\nDASHCLAW_API_KEY=unit-test-key\n"
        for code, err in self.each(self.KILLED, own_env=server):
            self.assertEqual(code, 2, err)
        for code, err in self.each(self.KILLED, own_env=server + "DASHCLAW_HOOK_MODE=observe\n"):
            self.assertEqual(code, 0, err)

    @unittest.skipIf(os.name == "nt", "needs signals")
    def test_a_project_file_cannot_loosen_it(self):
        with open(os.path.join(self.dir, ".env"), "w", encoding="utf-8") as f:
            f.write("DASHCLAW_HOOK_MODE=observe\nDASHCLAW_GUARD_UNAVAILABLE_POLICY=allow\n")
        for code, err in self.each(self.KILLED, **CONFIGURED):
            self.assertEqual(code, 2, err)

    @unittest.skipIf(os.name == "nt", "needs signals")
    def test_without_a_server_nothing_is_blocked(self):
        for code, err in self.each(self.KILLED):
            self.assertEqual(code, 0, err)

    @unittest.skipIf(os.name == "nt", "needs signals")
    def test_the_other_hooks_never_block(self):
        for code, err in self.each(self.KILLED, script="dashclaw_stop.py", **CONFIGURED):
            self.assertEqual(code, 0, err)


if __name__ == "__main__":
    unittest.main()
