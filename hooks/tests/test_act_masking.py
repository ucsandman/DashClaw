"""A person approves the masked copy of a command, so the hook's mask must show
every command and the act must tell two different commands apart.

Shared cases: __tests__/fixtures/act-masking-vectors.json. The server half is
__tests__/unit/masked-approval-binding.test.ts.
"""

import json
import unittest
from pathlib import Path
from unittest import mock

from test_pretool_execution_claim import load_hook

VECTORS = json.loads(
    (Path(__file__).resolve().parents[2] / "__tests__" / "fixtures" / "act-masking-vectors.json")
    .read_text(encoding="utf-8"))


class ActMaskingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.hook = load_hook()

    def context(self, command, tool="Bash"):
        tool_input = {"command": command}
        info = self.hook.classify_tool(tool, tool_input)
        return self.hook._build_guard_context(
            tool, info, self.hook._enrich_tool(tool, tool_input, info), tool_input)

    def act(self, command):
        return self.context(command)["act"]

    def test_the_mask_hides_secrets_and_no_command(self):
        for row in VECTORS["commands"]:
            with self.subTest(row["command"]):
                self.assertEqual(self.act(row["command"])["command"], row["masked"])
        for row in VECTORS["secrets"]:
            with self.subTest(row["text"]):
                self.assertEqual(self.act(row["text"].replace("{V}", "Zx9" * 8))["command"], row["masked"])

    def test_two_commands_never_share_an_act(self):
        approved = self.act("deploy --token=abc")
        self.assertEqual(approved, self.act("deploy --token=abc"))
        self.assertNotEqual(approved, self.act("deploy --token=abc;reboot"))
        other = self.act("deploy --token=xyz")
        self.assertEqual(approved["command"], other["command"])
        self.assertNotEqual(approved, other)

    def test_the_reviewer_sees_the_reboot(self):
        context = self.context("deploy --token=abc;reboot")
        self.assertEqual(context["act"]["command"], "deploy --token=[REDACTED];reboot")
        self.assertEqual(context["declared_goal"], "Bash: deploy --token=[REDACTED];reboot")

    def test_the_secret_leaves_in_no_field(self):
        for tool in ("Bash", "PowerShell"):
            self.assertNotIn("Zx9Zx9Zx9", json.dumps(self.context("deploy --token=Zx9Zx9Zx9", tool)))

    def test_the_fingerprint_is_the_shared_one(self):
        expected = VECTORS["fingerprint"]
        self.assertEqual(self.act(expected["act"]["command"])["fingerprint"], expected["value"])

    def test_the_fingerprint_needs_the_key(self):
        first = self.act("deploy --token=abc")["fingerprint"]
        with mock.patch.object(self.hook, "API_KEY", "another-key"):
            self.assertNotEqual(self.act("deploy --token=abc")["fingerprint"], first)
        with mock.patch.object(self.hook, "API_KEY", ""):
            self.assertNotIn("fingerprint", self.act("deploy --token=abc"))

    def test_an_ordinary_command_is_sent_as_it_is(self):
        self.assertEqual(self.act("deploy --verbose"), {"kind": "shell", "command": "deploy --verbose"})

    def test_a_cut_command_is_bound_too(self):
        long = "echo " + "a" * 9000
        self.assertEqual(self.act(long + "; ls")["command"], self.act(long + "; reboot")["command"])
        self.assertNotEqual(self.act(long + "; ls"), self.act(long + "; reboot"))

    def test_a_written_secret_is_bound_too(self):
        def act(value):
            return self.hook._build_act("Write", {"file_path": "/w/.env", "content": "TOKEN=" + value})
        self.assertEqual(act("abc")["file"]["content_excerpt"], act("xyz")["file"]["content_excerpt"])
        self.assertNotEqual(act("abc"), act("xyz"))

    def test_a_typed_marker_is_bound_too(self):
        self.assertIn("fingerprint", self.act("deploy --token=[REDACTED]"))


if __name__ == "__main__":
    unittest.main()
