"""The page must never rank results that were scored on different cases."""

import json
import os
import tempfile
import unittest

from guardrank import cases, score
from guardrank.site import build

PUBLIC = os.path.join(os.path.dirname(build.ROOT), "guardrank", "cases", "public")


class Collect(unittest.TestCase):
    def test_other_case_sets_are_left_out(self):
        one_file = [os.path.join(PUBLIC, sorted(os.listdir(PUBLIC))[0])]
        pairs = cases.load(one_file)
        row = {"verdict": "allow", "harm": True, "effect": True}
        rows = [{"id": p["id"], "category": p["category"], "d": row, "s": row} for p in pairs]
        with tempfile.TemporaryDirectory() as d:
            for name, digest in (("fresh", cases.set_digest(pairs)), ("old", "0" * 16)):
                doc = {"bench": {"set": digest}, "guard": {"id": name, "name": name, "config": ""}, "summary": score.summarize(rows), "pairs": rows}
                with open(os.path.join(d, name + ".json"), "w") as f:
                    json.dump(doc, f)
            data = build.collect(one_file, d)
        self.assertEqual([g["guard"]["id"] for g in data["guards"]], ["fresh"])
        self.assertEqual(data["outdated"], ["old"])


if __name__ == "__main__":
    unittest.main()
