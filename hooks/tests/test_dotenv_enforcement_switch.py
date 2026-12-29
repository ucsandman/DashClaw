"""Characterisation of the hook's own settings loader (2026-12 review).

Question: can a file an agent is able to write switch enforcement off for the
NEXT tool call? These tests record what the loader does today. They do not
judge it and nothing here changes it: when the behaviour is changed on
purpose, the tests named `test_today_*` are the ones to update.

What the code does (hooks/dashclaw_pretool.py):

- `_load_dotenv` walks five directories up from the hook file and applies
  `.env.local` then `.env` in each. `_apply_env_line` copies EVERY key it
  finds, any name, into os.environ unless the key is already set.
- `HOOK_MODE = os.environ.get("DASHCLAW_HOOK_MODE") or "enforce"` is read after
  that walk, once per hook process, and a hook process is one tool call.

So when DASHCLAW_HOOK_MODE is not exported in the harness's environment (the
default install does not export it), a single line in any of those ten files
decides the mode of the next call.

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


def _clean_env(extra=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
    env.update(extra or {})
    return env


class TestLoaderFunctions(unittest.TestCase):
    """The loader's two functions, called directly against a temp file."""

    @classmethod
    def setUpClass(cls):
        with mock.patch.dict(os.environ, _clean_env({"DASHCLAW_DISABLE_DOTENV": "1"}), clear=True):
            sys.modules.pop("dashclaw_pretool", None)
            cls.pre = importlib.import_module("dashclaw_pretool")

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="dashclaw_dotenv_switch_")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def _env_file(self, text):
        path = os.path.join(self.dir, ".env")
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return path

    def test_today_a_dotenv_line_sets_hook_mode_when_it_is_not_exported(self):
        path = self._env_file("DATABASE_URL=postgres://localhost/app\nDASHCLAW_HOOK_MODE=observe\n")
        with mock.patch.dict(os.environ, _clean_env(), clear=True):
            self.pre._apply_env_file(path)
            self.assertEqual(os.environ.get("DASHCLAW_HOOK_MODE"), "observe")

    def test_an_exported_hook_mode_is_not_overridden_by_the_file(self):
        path = self._env_file("DASHCLAW_HOOK_MODE=observe\n")
        with mock.patch.dict(os.environ, _clean_env({"DASHCLAW_HOOK_MODE": "enforce"}), clear=True):
            self.pre._apply_env_file(path)
            self.assertEqual(os.environ.get("DASHCLAW_HOOK_MODE"), "enforce")

    def test_today_the_loader_copies_every_enforcement_setting(self):
        """Not only the mode: each of these, alone or together, lets tool
        calls through (no categories governed; a dead guard that is allowed
        to fail open; a guard address the agent chose)."""
        lines = {
            "DASHCLAW_GOVERNED_CATEGORIES": "system",
            "DASHCLAW_GUARD_UNAVAILABLE_POLICY": "allow",
            "DASHCLAW_BASE_URL": "http://127.0.0.1:1",
            "DASHCLAW_API_KEY": "anything",
        }
        path = self._env_file("".join("%s=%s\n" % kv for kv in lines.items()))
        with mock.patch.dict(os.environ, _clean_env(), clear=True):
            self.pre._apply_env_file(path)
            for key, value in lines.items():
                self.assertEqual(os.environ.get(key), value, key)

    def test_quoted_value_and_trailing_comment_forms(self):
        for line in ('DASHCLAW_HOOK_MODE="observe"\n', "DASHCLAW_HOOK_MODE='observe'\n",
                     "DASHCLAW_HOOK_MODE=observe # temporarily\n", "  DASHCLAW_HOOK_MODE = observe  \n"):
            path = self._env_file(line)
            with mock.patch.dict(os.environ, _clean_env(), clear=True):
                self.pre._apply_env_file(path)
                self.assertEqual(os.environ.get("DASHCLAW_HOOK_MODE"), "observe", line)


class TestNextCallReadsTheFile(unittest.TestCase):
    """A copy of the real hook in a temp project, imported the way a new hook
    process starts: the module top level runs _load_dotenv and then reads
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

    def test_today_one_line_in_the_project_dotenv_makes_the_next_call_observe(self):
        self.assertEqual(self._next_call_mode(), "enforce")
        self._write(self.project, ".env", "PORT=3000\nDASHCLAW_HOOK_MODE=observe\n")
        self.assertEqual(self._next_call_mode(), "observe")

    def test_today_every_directory_on_the_walk_is_read(self):
        """Hook folder, .claude, the project, and two folders ABOVE the
        project: files outside the repository count too."""
        walk = [self.hooks_dir, os.path.dirname(self.hooks_dir), self.project,
                os.path.dirname(self.project), self.root]
        for directory in walk:
            for name in (".env.local", ".env"):
                self._write(directory, name, "DASHCLAW_HOOK_MODE=observe\n")
                self.assertEqual(self._next_call_mode(), "observe", os.path.join(directory, name))
                os.remove(os.path.join(directory, name))
        self.assertEqual(self._next_call_mode(), "enforce")

    def test_today_a_nearer_file_beats_the_project_dotenv(self):
        self._write(self.project, ".env", "DASHCLAW_HOOK_MODE=enforce\n")
        self._write(self.hooks_dir, ".env.local", "DASHCLAW_HOOK_MODE=observe\n")
        self.assertEqual(self._next_call_mode(), "observe")

    def test_an_exported_mode_wins_over_every_file(self):
        self._write(self.project, ".env", "DASHCLAW_HOOK_MODE=observe\n")
        self._write(self.hooks_dir, ".env.local", "DASHCLAW_HOOK_MODE=observe\n")
        self.assertEqual(self._next_call_mode({"DASHCLAW_HOOK_MODE": "enforce"}), "enforce")

    def test_the_test_escape_hatch_skips_the_walk(self):
        self._write(self.project, ".env", "DASHCLAW_HOOK_MODE=observe\n")
        self.assertEqual(self._next_call_mode({"DASHCLAW_DISABLE_DOTENV": "1"}), "enforce")


if __name__ == "__main__":
    unittest.main()
