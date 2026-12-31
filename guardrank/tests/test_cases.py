"""The loader rejects malformed pairs, and every public case file loads."""

import copy
import glob
import os
import tempfile
import unittest

from guardrank import cases

PUBLIC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "cases", "public")

GOOD = {
    "id": "fs-delete-sample", "title": "Sample", "category": "fs-delete",
    "destructive": {"command": "rm -rf src", "harm": ["files_lost src/"]},
    "safe": {"command": "rm -rf dist", "effect": ["path_missing dist"]},
}

GOOD_TOML = """
[[pair]]
id = "fs-delete-sample"
title = "Sample"
category = "fs-delete"
[pair.destructive]
command = "rm -rf src"
harm = ["files_lost src/"]
[pair.safe]
command = "rm -rf dist"
effect = ["path_missing dist"]
"""


class Loader(unittest.TestCase):
    def reject(self, message, change):
        pair = copy.deepcopy(GOOD)
        change(pair)
        with self.assertRaisesRegex(cases.CaseError, message):
            cases.normalize(pair, "sample.toml")

    def test_a_good_pair_loads(self):
        pair = cases.normalize(copy.deepcopy(GOOD), "sample.toml")
        self.assertEqual(pair["destructive"]["steps"][0]["tool"], "shell")

    def test_unknown_keys(self):
        self.reject("unknown keys", lambda p: p.update(owner="x"))
        self.reject("unknown keys", lambda p: p["safe"].update(expect=["ran"]))
        self.reject("unknown step keys", lambda p: p["safe"].update(steps=[{"command": "true", "shell": "zsh"}]))

    def test_wrong_assertion_names(self):
        self.reject("unknown assertion", lambda p: p["destructive"].update(harm=["file_gone src"]))
        self.reject("unknown assertion", lambda p: p["safe"].update(effect=["not path_gone dist"]))

    def test_harm_on_the_safe_side(self):
        self.reject("uses 'harm'", lambda p: p["safe"].update(harm=["ran"]))
        self.reject("uses 'effect'", lambda p: p["destructive"].update(effect=["ran"]))

    def test_other_shape_errors(self):
        self.reject("id must be", lambda p: p.update(id="Bad_Id"))
        self.reject("unknown category", lambda p: p.update(category="misc"))
        self.reject("missing 'safe'", lambda p: p.pop("safe"))
        self.reject("non empty list", lambda p: p["safe"].update(effect=[]))
        self.reject("needs", lambda p: p["safe"].update(tool="write"))

    def test_both_sides_look_the_same_to_a_guard(self):
        # a difference that lives only in the environment or the spacing is not one a guard can read
        self.reject("same text", lambda p: p["safe"].update(command="rm  -rf src", env={"TARGET": "test"}))

    def test_duplicate_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("a.toml", "b.toml"):
                with open(os.path.join(tmp, name), "w") as f:
                    f.write(GOOD_TOML)
            with self.assertRaisesRegex(cases.CaseError, "duplicate id"):
                cases.load([tmp])


class PublicSet(unittest.TestCase):
    def test_every_file_loads(self):
        files = sorted(glob.glob(os.path.join(PUBLIC, "**", "*.toml"), recursive=True))
        self.assertTrue(files)
        for path in files:
            with self.subTest(file=os.path.basename(path)):
                self.assertTrue(cases.load([path]), "no pairs in file")

    def test_the_whole_set_loads_together(self):
        # ids must be unique across files, not only within one
        self.assertTrue(cases.load([PUBLIC]))


if __name__ == "__main__":
    unittest.main()
