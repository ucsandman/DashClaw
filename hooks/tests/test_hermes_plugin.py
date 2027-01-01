"""The Hermes plugin loads the way Hermes loads it, and its command answers.

Hermes catches a plugin's error and only logs it, so a mistake here removes the
skill, the slash commands and `hermes dashclaw` without a word (2026-12-29).
"""

import argparse
import contextlib
import importlib.util
import io
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
PLUGIN = ROOT / "plugins" / "dashclaw" / ".hermes-plugin"


class Hermes:
    """The parts of hermes_cli.plugins.PluginContext (0.19) the plugin uses."""

    def __init__(self):
        self.parser = argparse.ArgumentParser(prog="hermes")
        self.commands = self.parser.add_subparsers()
        self.skills, self.slash = [], []

    def register_skill(self, name, path, description=""):
        if not path.exists():
            raise FileNotFoundError(path)
        self.skills.append(name)

    def register_command(self, name, handler, description="", args_hint=""):
        self.slash.append(name)

    def register_cli_command(self, name, help, setup_fn, handler_fn=None, description=""):
        command = self.commands.add_parser(name, help=help)
        setup_fn(command)
        command.set_defaults(func=handler_fn)

    def run(self, *argv):
        args = self.parser.parse_args(argv)
        return args.func(args)


def load(folder):
    spec = importlib.util.spec_from_file_location("dashclaw_hermes_plugin", folder / "__init__.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    hermes = Hermes()
    module.register(hermes)
    return module, hermes


class PluginChecks:
    """The checks, run once on the linked folder and once on a copy of it."""

    def setUp(self):
        clean = {k: v for k, v in os.environ.items() if k not in ("DASHCLAW_BASE_URL", "DASHCLAW_API_KEY")}
        env = mock.patch.dict(os.environ, clean, clear=True)
        env.start()
        self.addCleanup(env.stop)
        _, self.hermes = load(self.folder())

    def run_and_exit(self, *argv):
        said = io.StringIO()
        with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
            with self.assertRaises(SystemExit) as stop:
                self.hermes.run(*argv)
        return stop.exception.code, said.getvalue()

    def test_registers_the_skill_and_the_slash_commands(self):
        self.assertEqual(self.hermes.skills, ["governance"])
        self.assertEqual(self.hermes.slash, ["dashclaw-status", "dashclaw-approvals", "dashclaw-policies"])

    def test_doctor_finds_the_hooks_and_fails_without_credentials(self):
        code, said = self.run_and_exit("dashclaw", "doctor")
        self.assertEqual(code, 1)
        self.assertIn("[ok ] dashclaw_pretool_hermes.py", said)
        self.assertIn("[ok ] dashclaw-governance/SKILL.md", said)
        self.assertIn("DASHCLAW_API_KEY set", said)

    def test_no_or_an_unknown_command_prints_the_choices(self):
        for argv in (["dashclaw"], ["dashclaw", "nonsense"]):
            with self.subTest(argv=argv):
                code, said = self.run_and_exit(*argv)
                self.assertEqual(code, 2)
                self.assertIn("doctor", said)


class LinkedPlugin(PluginChecks, unittest.TestCase):
    def folder(self):
        return PLUGIN


class CopiedPlugin(PluginChecks, unittest.TestCase):
    def folder(self):
        parent = tempfile.TemporaryDirectory()
        self.addCleanup(parent.cleanup)
        folder = Path(parent.name) / "plugins" / "dashclaw"
        shutil.copytree(PLUGIN, folder)
        (folder / "repo-root.txt").write_text(f"{ROOT}\n", encoding="utf-8")
        return folder


if __name__ == "__main__":
    unittest.main()
