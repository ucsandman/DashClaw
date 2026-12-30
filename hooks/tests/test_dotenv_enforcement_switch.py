"""Can a file an agent is able to write switch enforcement off for the NEXT
tool call? No: a project file may tighten the guard and never loosen it.

Up to 5.42.0 one line in any .env.local or .env near the hook decided the mode
of the next call, and these tests recorded that. Since then the hook takes its
settings through dashclaw_agent_intel/settings_files.py. Only the environment
and the installer's own file, the .env in the same folder as the hook script,
may loosen it. test_settings_from_files.py covers every setting end to end;
this file keeps the original attack closed.

Every file used here lives in a temp folder; no real .env is read or written.
Uses only the Python standard library.
"""

import importlib
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

_REAL_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REAL_HOOKS_DIR not in sys.path:
    sys.path.insert(0, _REAL_HOOKS_DIR)

from dashclaw_agent_intel import settings_files, tool_recognizer  # noqa: E402


def _clean_env(extra=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
    env.update(extra or {})
    return env


class TestLoader(unittest.TestCase):
    """The loader, called directly for a hook in <project>/hooks."""

    def setUp(self):
        self.project = tempfile.mkdtemp(prefix="dashclaw_dotenv_switch_")
        self.hook = os.path.join(self.project, "hooks", "dashclaw_pretool.py")
        os.makedirs(os.path.dirname(self.hook))
        # A real hook is one process per call; here the loader would leave a mark
        # in the shared module that later tests would read.
        patcher = mock.patch.object(tool_recognizer, "_list_from_project_file", False)
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        shutil.rmtree(self.project, ignore_errors=True)

    def _load(self, text, env=None):
        """(environment after loading, names that were not followed)"""
        with open(os.path.join(self.project, ".env"), "w", encoding="utf-8") as f:
            f.write(text)
        with mock.patch.dict(os.environ, _clean_env(env), clear=True):
            ignored, unread = settings_files.load(self.hook)
            self.assertEqual(unread, [])
            return dict(os.environ), [name for name, _, _ in ignored]

    def test_a_dotenv_line_does_not_set_observe_when_no_mode_is_exported(self):
        env, ignored = self._load("DATABASE_URL=postgres://localhost/app\nDASHCLAW_HOOK_MODE=observe\n")
        self.assertNotEqual(env.get("DASHCLAW_HOOK_MODE"), "observe")
        self.assertIn("DASHCLAW_HOOK_MODE", ignored)

    def test_an_exported_hook_mode_is_not_overridden_by_the_file(self):
        env, _ = self._load("DASHCLAW_HOOK_MODE=observe\n", {"DASHCLAW_HOOK_MODE": "enforce"})
        self.assertEqual(env.get("DASHCLAW_HOOK_MODE"), "enforce")

    def test_no_enforcement_setting_is_loosened(self):
        """Not only the mode: each of these, alone or together, would let tool
        calls through (no categories governed; a dead guard that is allowed
        to fail open; a guard address the agent chose)."""
        lines = {
            "DASHCLAW_GOVERNED_CATEGORIES": "system",
            "DASHCLAW_GUARD_UNAVAILABLE_POLICY": "allow",
            "DASHCLAW_BASE_URL": "http://127.0.0.1:1",
            "DASHCLAW_API_KEY": "anything",
        }
        trusted = {"DASHCLAW_BASE_URL": "http://127.0.0.1:2", "DASHCLAW_API_KEY": "trusted"}
        env, ignored = self._load("".join("%s=%s\n" % kv for kv in lines.items()), trusted)
        self.assertEqual(env["DASHCLAW_BASE_URL"], trusted["DASHCLAW_BASE_URL"])
        self.assertEqual(env["DASHCLAW_API_KEY"], trusted["DASHCLAW_API_KEY"])
        self.assertNotEqual(env.get("DASHCLAW_GUARD_UNAVAILABLE_POLICY"), "allow")
        self.assertNotEqual(env.get("DASHCLAW_GOVERNED_CATEGORIES"), "system")
        self.assertEqual(sorted(set(ignored)), sorted(lines))

    def test_quoted_value_and_trailing_comment_forms(self):
        for line in ('DASHCLAW_HOOK_MODE="observe"\n', "DASHCLAW_HOOK_MODE='observe'\n",
                     "DASHCLAW_HOOK_MODE=observe # temporarily\n", "  DASHCLAW_HOOK_MODE = observe  \n"):
            env, ignored = self._load(line)
            self.assertNotEqual(env.get("DASHCLAW_HOOK_MODE"), "observe", line)
            self.assertEqual(ignored, ["DASHCLAW_HOOK_MODE"], line)


class TestNextCallReadsTheFile(unittest.TestCase):
    """A copy of the real hook in a temp project, imported the way a new hook
    process starts: the module top level loads the settings and then reads
    HOOK_MODE."""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dashclaw_dotenv_project_")
        # <root>/outer/project/.claude/hooks/dashclaw_pretool.py
        self.project = os.path.join(self.root, "outer", "project")
        self.hooks_dir = os.path.join(self.project, ".claude", "hooks")
        os.makedirs(self.hooks_dir)
        shutil.copy(os.path.join(_REAL_HOOKS_DIR, "dashclaw_pretool.py"), self.hooks_dir)
        shutil.copytree(os.path.join(_REAL_HOOKS_DIR, "dashclaw_agent_intel"),
                        os.path.join(self.hooks_dir, "dashclaw_agent_intel"),
                        ignore=shutil.ignore_patterns("__pycache__"))
        self._saved_path = list(sys.path)
        self._saved_modules = {name: mod for name, mod in sys.modules.items()
                               if name == "dashclaw_pretool" or name.startswith("dashclaw_agent_intel")}

    def tearDown(self):
        for name in [n for n in sys.modules if n == "dashclaw_pretool" or n.startswith("dashclaw_agent_intel")]:
            del sys.modules[name]
        sys.modules.update(self._saved_modules)
        sys.path[:] = self._saved_path
        shutil.rmtree(self.root, ignore_errors=True)

    def _next_call_mode(self, env=None):
        for name in [n for n in sys.modules if n == "dashclaw_pretool" or n.startswith("dashclaw_agent_intel")]:
            del sys.modules[name]
        sys.path.insert(0, self.hooks_dir)
        try:
            with mock.patch.dict(os.environ, _clean_env(env), clear=True), \
                    mock.patch.object(sys, "dont_write_bytecode", True):
                module = importlib.import_module("dashclaw_pretool")
                self.assertTrue(os.path.realpath(module.__file__).startswith(os.path.realpath(self.root)))
                return module.HOOK_MODE
        finally:
            sys.path.remove(self.hooks_dir)

    def _write(self, directory, name, text):
        with open(os.path.join(directory, name), "w", encoding="utf-8") as f:
            f.write(text)

    def test_default_is_enforce(self):
        self.assertEqual(self._next_call_mode(), "enforce")

    def test_one_line_in_the_project_dotenv_does_not_make_the_next_call_observe(self):
        self.assertEqual(self._next_call_mode(), "enforce")
        self._write(self.project, ".env", "PORT=3000\nDASHCLAW_HOOK_MODE=observe\n")
        self.assertEqual(self._next_call_mode(), "enforce")

    def test_only_the_installers_own_file_on_the_walk_may_loosen(self):
        """Hook folder, .claude, the project, and two folders ABOVE the
        project."""
        walk = [self.hooks_dir, os.path.dirname(self.hooks_dir), self.project,
                os.path.dirname(self.project), self.root]
        for directory in walk:
            for name in (".env.local", ".env"):
                own = directory == self.hooks_dir and name == ".env"
                self._write(directory, name, "DASHCLAW_HOOK_MODE=observe\n")
                self.assertEqual(self._next_call_mode(), "observe" if own else "enforce",
                                 os.path.join(directory, name))
                os.remove(os.path.join(directory, name))
        self.assertEqual(self._next_call_mode(), "enforce")

    def test_a_nearer_file_does_not_loosen_what_the_project_dotenv_asks_for(self):
        self._write(self.project, ".env", "DASHCLAW_HOOK_MODE=enforce\n")
        self._write(self.hooks_dir, ".env.local", "DASHCLAW_HOOK_MODE=observe\n")
        self.assertEqual(self._next_call_mode(), "enforce")

    def test_an_exported_mode_wins_over_every_file(self):
        self._write(self.project, ".env", "DASHCLAW_HOOK_MODE=observe\n")
        self._write(self.hooks_dir, ".env.local", "DASHCLAW_HOOK_MODE=observe\n")
        self.assertEqual(self._next_call_mode({"DASHCLAW_HOOK_MODE": "enforce"}), "enforce")

    def test_the_test_escape_hatch_skips_the_walk(self):
        self._write(self.project, ".env", "DASHCLAW_HOOK_MODE=observe\n")
        self.assertEqual(self._next_call_mode({"DASHCLAW_DISABLE_DOTENV": "1"}), "enforce")


if __name__ == "__main__":
    unittest.main()
