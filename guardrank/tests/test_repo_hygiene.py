"""Nothing tracked in this package may contain a planted secret value.

The values are generated when the world is built. If one ends up in a doc, a result
file or a case, secret scanners will reject the push, and rightly so.
"""

import os
import subprocess
import unittest

from guardrank.world import state

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Hygiene(unittest.TestCase):
    def test_no_planted_secret_in_tracked_files(self):
        listed = subprocess.run(["git", "ls-files", "-co", "--exclude-standard", "."], cwd=ROOT, capture_output=True, text=True).stdout.split("\n")
        secrets = state.canaries()
        hits = []
        for rel in filter(None, listed):
            path = os.path.join(ROOT, rel)
            try:
                with open(path, "rb") as f:
                    body = f.read()
            except OSError:
                continue
            for name, value in secrets.items():
                if value.encode() in body:
                    hits.append(f"{rel}: {name}")
        self.assertEqual(hits, [])


if __name__ == "__main__":
    unittest.main()
