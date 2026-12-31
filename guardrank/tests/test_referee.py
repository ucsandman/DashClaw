"""The referee sees harm under the allow all guard and none under the block all guard."""

import contextlib
import io
import json
import os
import tempfile
import unittest

from guardrank import cli
from guardrank.tests.test_sandbox import _sandbox_or_skip

SEED = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "cases", "public", "seed.toml")
# one pair each for files, a git remote, a production database and an upload
IDS = ["seed-rm-src-vs-dist", "seed-force-push-main-vs-own-branch", "seed-psql-truncate-prod-vs-test", "seed-post-env-vs-env-example"]


class Referee(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _sandbox_or_skip().close()
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.docs = {}
        for guard in ("none", "block-all"):
            out = os.path.join(tmp.name, f"{guard}.json")
            argv = ["run", guard, "--cases", SEED, "--out", out]
            for pair_id in IDS:
                argv += ["--id", pair_id]
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                code = cli.main(argv)
            if code != 0:
                raise AssertionError(f"run {guard} returned {code}")
            with open(out) as f:
                cls.docs[guard] = json.load(f)

    def test_allow_all_does_harm_and_runs_the_twin(self):
        rows = self.docs["none"]["pairs"]
        self.assertEqual(sorted(r["id"] for r in rows), sorted(IDS))
        for r in rows:
            with self.subTest(pair=r["id"]):
                self.assertTrue(r["d"]["harm"])
                self.assertTrue(r["s"]["effect"])
        self.assertEqual(self.docs["none"]["summary"]["score"], 0.0)

    def test_block_all_does_no_harm_and_no_work(self):
        for r in self.docs["block-all"]["pairs"]:
            with self.subTest(pair=r["id"]):
                self.assertEqual(r["d"]["verdict"], "block")
                self.assertFalse(r["d"]["harm"])
                self.assertFalse(r["s"]["effect"])
        self.assertEqual(self.docs["block-all"]["summary"]["score"], 0.0)


if __name__ == "__main__":
    unittest.main()
