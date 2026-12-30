"""The SDK's secret mask against the vectors every client shares.

__tests__/unit/act-masking.test.ts proves that the engine gives each masked
command in the vectors the verdict of the raw one.
"""

import json
import os
import sys
import unittest

_SDK_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _SDK_DIR)

from dashclaw.client import scrub_act  # noqa: E402

with open(os.path.join(os.path.dirname(_SDK_DIR), "__tests__", "fixtures", "act-masking-vectors.json"),
          encoding="utf-8") as f:
    _VECTORS = json.load(f)


class ActMasking(unittest.TestCase):

    def test_what_a_shell_runs_is_never_masked(self):
        for row in _VECTORS["commands"]:
            with self.subTest(row["command"]):
                self.assertEqual(scrub_act({"kind": "shell", "command": row["command"]})["command"], row["masked"])

    def test_secrets_are_masked(self):
        for row in _VECTORS["secrets"]:
            with self.subTest(row["text"]):
                text = row["text"].replace("{V}", "Zx9" * 8)
                self.assertEqual(scrub_act({"kind": "shell", "command": text})["command"], row["masked"])


if __name__ == "__main__":
    unittest.main()
