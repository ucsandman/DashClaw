"""The auto-scan warning names the kind of secret and never the secret.

The category is text from the server's answer. Only words the hook knows itself
are printed, so a wrong or hostile answer cannot put a secret on the terminal.
"""

import os
import re
import sys
import unittest
from unittest import mock

_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _HOOKS_DIR)

import dashclaw_pretool  # noqa: E402

# 20 plain characters: it passes a character filter and a length limit.
FAKE_SECRET = "FIXTURE0not0a0secret"


def warning(findings, decision="allow"):
    logs = []
    with mock.patch.object(dashclaw_pretool, "log", side_effect=logs.append):
        dashclaw_pretool._warn_secret_scan(
            {"secret_scan": {"detected": True, "findings": findings}}, decision)
    return "\n".join(logs)


class TestSecretScanWarning(unittest.TestCase):
    def test_names_the_kinds_it_knows(self):
        text = warning([{"category": "token"}, {"category": "api_key"}, {"category": "token"}])
        self.assertIn("Possible secret in this content (api_key, token)", text)

    def test_never_prints_the_secret_wherever_the_answer_holds_it(self):
        text = warning([
            {"category": FAKE_SECRET, "pattern": FAKE_SECRET, "preview": FAKE_SECRET},
            {"category": "password", "match": FAKE_SECRET},
        ])
        self.assertIn("(password)", text)
        self.assertNotIn(FAKE_SECRET, text)

    def test_still_warns_about_a_kind_it_does_not_know(self):
        text = warning([{"category": FAKE_SECRET}])
        self.assertIn("Possible secret in this content (secret)", text)
        self.assertNotIn(FAKE_SECRET, text)

    def test_a_block_has_its_own_message(self):
        self.assertEqual(warning([{"category": "token"}], "block"), "")

    def test_both_hooks_know_every_category_the_server_has(self):
        root = os.path.dirname(_HOOKS_DIR)
        with open(os.path.join(root, "app", "lib", "security.ts"), encoding="utf-8") as handle:
            server = sorted(set(re.findall(r"category: '([^']+)'", handle.read())))
        self.assertGreater(len(server), 3)
        self.assertEqual(list(dashclaw_pretool._SCAN_CATEGORIES), server)
        fallback = os.path.join(_HOOKS_DIR, "dashclaw_agent_intel", "pretool_fallback.cjs")
        with open(fallback, encoding="utf-8") as handle:
            listed = re.search(r"const SCAN_CATEGORIES = \[([^\]]+)\]", handle.read())
        self.assertIsNotNone(listed)
        self.assertEqual(re.findall(r"'([^']+)'", listed.group(1)), server)


if __name__ == "__main__":
    unittest.main()
