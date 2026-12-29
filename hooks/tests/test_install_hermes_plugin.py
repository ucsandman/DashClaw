"""The macOS and Linux installer, run against a stand in for the hermes command.
The block it writes is covered by test_hermes_config_block.py."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
STUB = """#!/bin/sh
echo "$@" >> "$HERMES_HOME/calls"
if [ "$1 $2" = "config get" ]; then echo "${STUB_LIMIT:-30}"; fi
"""


@unittest.skipIf(os.name == "nt" or not shutil.which("bash"), "the shell installer")
class Install(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="hermes-install-")
        self.addCleanup(shutil.rmtree, self.home, True)
        self.bin = os.path.join(self.home, "bin")
        self.hermes = os.path.join(self.home, ".hermes")
        os.mkdir(self.bin)
        os.mkdir(self.hermes)
        os.symlink(sys.executable, os.path.join(self.bin, "python3"))
        stub = os.path.join(self.bin, "hermes")
        with open(stub, "w") as f:
            f.write(STUB)
        os.chmod(stub, 0o755)

    def install(self, path=None, **env):
        return subprocess.run(["bash", os.path.join(REPO, "scripts", "install-hermes-plugin.sh")], capture_output=True, text=True,
                              timeout=60, env=dict(os.environ, HOME=self.home, HERMES_HOME=self.hermes,
                                                   PATH=(path or self.bin) + os.pathsep + "/usr/bin" + os.pathsep + "/bin", **env))

    def read(self, name):
        with open(os.path.join(self.hermes, name), encoding="utf-8") as f:
            return f.read()

    def test_it_raises_the_hook_limit_and_writes_the_block(self):
        proc = self.install()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("config set plugins.hook_callback_timeout 330", self.read("calls"))
        self.assertIn("fail_closed: true", self.read("config.yaml"))
        # Hooks nobody accepted are skipped without a word, so it has to say so.
        self.assertIn("skips the hooks", proc.stdout)

    def test_a_limit_that_is_long_enough_or_off_is_kept(self):
        for limit in ("600", "0", "330.0"):
            with self.subTest(limit):
                self.assertEqual(self.install(STUB_LIMIT=limit).returncode, 0)
                self.assertNotIn("config set", self.read("calls"))

    def test_without_hermes_it_prints_the_command(self):
        os.remove(os.path.join(self.bin, "hermes"))
        proc = self.install()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("hermes config set plugins.hook_callback_timeout 330", proc.stdout)

    def test_hooks_of_the_operator_stop_the_install(self):
        mine = "hooks:\n  pre_tool_call:\n    - command: mine\n"
        with open(os.path.join(self.hermes, "config.yaml"), "w", encoding="utf-8") as f:
            f.write(mine)
        self.assertEqual(self.install().returncode, 1)
        self.assertEqual(self.read("config.yaml"), mine)


if __name__ == "__main__":
    unittest.main()
