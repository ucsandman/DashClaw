"""The Hermes plugin loads the way Hermes loads it, and its command answers.

Hermes catches a plugin's error and only logs it, so a mistake here removes the
skill, the slash commands and `hermes dashclaw` without a word (2026-12-29).
"""

import argparse
import importlib.util
import shutil
from pathlib import Path

import pytest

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


@pytest.fixture(params=["symlink", "copy"])
def loaded(request, tmp_path, monkeypatch):
    for name in ("DASHCLAW_BASE_URL", "DASHCLAW_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    if request.param == "symlink":
        return load(PLUGIN)
    folder = tmp_path / "plugins" / "dashclaw"
    shutil.copytree(PLUGIN, folder)
    (folder / "repo-root.txt").write_text(f"{ROOT}\n", encoding="utf-8")
    return load(folder)


def test_registers_the_skill_and_the_slash_commands(loaded):
    _, hermes = loaded
    assert hermes.skills == ["governance"]
    assert hermes.slash == ["dashclaw-status", "dashclaw-approvals", "dashclaw-policies"]


def test_doctor_finds_the_hooks_and_fails_without_credentials(loaded, capsys):
    _, hermes = loaded
    with pytest.raises(SystemExit) as stop:
        hermes.run("dashclaw", "doctor")
    assert stop.value.code == 1
    said = capsys.readouterr().out
    assert "[ok ] dashclaw_pretool_hermes.py" in said
    assert "[ok ] dashclaw-governance/SKILL.md" in said
    assert "DASHCLAW_API_KEY set" in said


def test_no_or_an_unknown_command_prints_the_choices(loaded, capsys):
    _, hermes = loaded
    for argv in (["dashclaw"], ["dashclaw", "nonsense"]):
        with pytest.raises(SystemExit) as stop:
            hermes.run(*argv)
        assert stop.value.code == 2
        said = capsys.readouterr()
        assert "doctor" in said.out + said.err
