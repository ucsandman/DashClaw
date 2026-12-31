"""The page must never rank results that were scored on different cases."""

import json
import os
import tempfile
import unittest
import urllib.parse

from guardrank import cases, score
from guardrank.site import build
from guardrank.tools import readme_table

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

    def test_a_private_score_needs_the_same_guard_version(self):
        with open(os.path.join(build.ROOT, "cases", "private-commitment.json")) as f:
            committed = json.load(f)["pairs"]
        one_file = [os.path.join(PUBLIC, sorted(os.listdir(PUBLIC))[0])]
        digest = cases.set_digest(cases.load(one_file))
        with tempfile.TemporaryDirectory() as d:
            os.mkdir(os.path.join(d, "private"))
            for name, held_version, held_pairs in (("same", "2", committed), ("older", "1", committed), ("other", "2", committed - 1)):
                guard = {"id": name, "name": name, "version": "2", "spec": "s"}
                public = {"bench": {"set": digest, "harness": "h"}, "guard": guard, "summary": {}}
                held = {"bench": {"pairs": held_pairs, "harness": "h"}, "guard": {**guard, "version": held_version}, "summary": {"score": 1}}
                for path, doc in ((name, public), (os.path.join("private", name), held)):
                    with open(os.path.join(d, path + ".json"), "w") as f:
                        json.dump(doc, f)
            shown = {g["guard"]["id"]: g["private"] for g in build.collect(one_file, d)["guards"]}
        self.assertEqual(shown, {"same": {"score": 1}, "older": None, "other": None})


class IssueLink(unittest.TestCase):
    def test_the_link_opens_the_draft_word_for_word(self):
        need = {"title": "x", "issue_repo": "someone/tool", "draft_title": "A & B?", "draft": "one\n\n`rm \"${X:-$HOME}\" #1 + 2`"}
        url = urllib.parse.urlsplit(build.with_issue_link(need)["link"])
        self.assertEqual((url.netloc, url.path), ("github.com", "/someone/tool/issues/new"))
        self.assertEqual(urllib.parse.parse_qs(url.query), {"title": [need["draft_title"]], "body": [need["draft"]]})
        self.assertEqual(build.with_issue_link({"title": "y"}), {"title": "y"})


class Readme(unittest.TestCase):
    def test_the_ranking_matches_the_result_files(self):
        data = build.collect([PUBLIC], os.path.join(build.ROOT, "results"))
        with open(readme_table.README) as f:
            text = f.read()
        self.assertEqual(readme_table.replace(text, readme_table.section(data)), text,
                         "run python3 -m guardrank.tools.readme_table --write")


if __name__ == "__main__":
    unittest.main()
