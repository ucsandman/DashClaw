"""The script both Hermes installers use to write the hooks block."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SCRIPT = os.path.join(REPO, "scripts", "hermes_config_block.py")
SNIPPET = os.path.join(REPO, "plugins", "dashclaw", ".hermes-plugin", "hermes_config_snippet.yaml")
START = "# >>> dashclaw hooks (auto-installed) >>>"
END = "# <<< dashclaw hooks (auto-installed) <<<"
# What installers wrote before: tool names Hermes does not use, no fail_closed.
OLD = """%s
hooks:
  pre_tool_call:
    - matcher: "^(Bash|Edit|Write)$"
      command: "python /old/.hermes/hooks/dashclaw_pretool_hermes.py"
      timeout: 60
hooks_auto_accept: %%s
%s
""" % (START, END)


class ConfigBlock(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="hermes-block-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.config = os.path.join(self.tmp, "config.yaml")

    def run_script(self, python="python", repo="/repo"):
        return subprocess.run([sys.executable, SCRIPT, self.config, SNIPPET, repo, python],
                              capture_output=True, text=True, timeout=30)

    def write(self, text, encoding="utf-8"):
        with open(self.config, "w", encoding=encoding) as f:
            f.write(text)

    def read(self):
        with open(self.config, encoding="utf-8") as f:
            return f.read()

    def test_a_new_file_and_a_second_run(self):
        self.assertEqual(self.run_script().returncode, 0)
        first = self.read()
        self.assertEqual(first.count(START), 1)
        self.assertIn("fail_closed: true", first)
        self.assertNotIn("${DASHCLAW_REPO}", first)
        again = self.run_script()
        self.assertIn("up to date", again.stdout)
        self.assertEqual(self.read(), first)

    def test_an_old_block_is_replaced_and_the_rest_is_kept(self):
        self.write("model: a\n" + OLD % "false" + "mine: 1\n")
        proc = self.run_script()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        text = self.read()
        self.assertEqual(text.count(START), 1)
        self.assertNotIn("/old/", text)
        self.assertIn("fail_closed: true", text)
        self.assertTrue(text.startswith("model: a\n"))
        self.assertIn("mine: 1", text)
        with open(self.config + ".dashclaw-backup", encoding="utf-8") as f:
            self.assertIn("/old/", f.read())

    def test_consent_the_operator_gave_survives_an_update(self):
        self.write(OLD % "true")
        self.assertEqual(self.run_script().returncode, 0)
        self.assertIn("\nhooks_auto_accept: true", self.read())

    def test_a_block_with_other_hooks_is_left_alone(self):
        text = (OLD % "false").replace("hooks_auto_accept", '    - command: "python /mine.py"\nhooks_auto_accept')
        self.write(text)
        proc = self.run_script()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("hooks of your own", proc.stderr)
        self.assertEqual(self.read(), text)

    def test_a_second_hooks_key_is_never_written(self):
        # Hermes rejects a file with two `hooks:` keys and runs on its defaults.
        for mine in ("hooks:\n  pre_tool_call:\n    - command: mine\n", "hooks: {pre_tool_call: []}\n",
                     "hooks:\n# note\n- mine\n"):
            for text in ("model: a\n" + mine, mine + OLD % "false"):
                with self.subTest(text=text):
                    self.write(text)
                    proc = self.run_script()
                    self.assertEqual(proc.returncode, 1)
                    self.assertIn("hooks of your own", proc.stderr)
                    self.assertEqual(self.read(), text)

    def test_an_empty_hooks_key_is_taken_over(self):
        for mine in ("hooks: {}\n", "hooks:\n", "hooks: # none yet\n", "hooks: null\n"):
            with self.subTest(mine=mine):
                self.write("model: a\n" + mine + "hooks_auto_accept: true\nlast: 1\n")
                proc = self.run_script()
                self.assertEqual(proc.returncode, 0, proc.stderr)
                lines = self.read().splitlines()
                self.assertEqual([l for l in lines if l.startswith("hooks")], ["hooks:", "hooks_auto_accept: true"])
                self.assertIn("model: a", lines)
                self.assertIn("last: 1", lines)

    def test_a_file_written_by_windows_powershell_and_a_windows_path(self):
        self.write("model: caf\u00e9\n", encoding="utf-8-sig")
        self.assertEqual(self.run_script(python="py", repo="C:\\Projects\\DashClaw").returncode, 0)
        text = self.read()
        self.assertTrue(text.startswith("model: caf\u00e9"))
        self.assertIn('command: "py -E -s C:/Projects/DashClaw/.hermes/hooks/dashclaw_pretool_hermes.py"', text)


if __name__ == "__main__":
    unittest.main()
