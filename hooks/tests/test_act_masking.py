"""A person approves the masked copy of a command, so the hook's mask must show
every command and the act must tell two different commands apart.

Shared cases: __tests__/fixtures/act-masking-vectors.json. The server half is
__tests__/unit/masked-approval-binding.test.js.
"""

import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from test_pretool_execution_claim import HOOK_PATH, load_hook

VECTORS = json.loads(
    (Path(__file__).resolve().parents[2] / "__tests__" / "fixtures" / "act-masking-vectors.json")
    .read_text(encoding="utf-8"))


class ActMaskingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.hook = load_hook()
        cls.posttool = load_hook(HOOK_PATH.with_name("dashclaw_posttool.py"))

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

    def test_a_quoted_value_is_masked_whole_and_code_is_not(self):
        masks = {
            "command": lambda text: self.act(text)["command"],
            "written file": lambda text: self.hook._build_act(
                "Write", {"file_path": "/w/a.sh", "content": text})["file"]["content_excerpt"],
            "outcome": lambda text: self.posttool._extract_outcome({"output": text})[1],
            "contained diff": self.posttool._scrub_diff,
        }
        for name, mask in masks.items():
            for row in VECTORS["quoted"]:
                with self.subTest(name, text=row["text"]):
                    self.assertEqual(mask(row["text"]), row["masked"])
            for text in VECTORS["visible"]:
                with self.subTest(name, text=text):
                    self.assertEqual(mask(text), text)

    def test_the_mask_of_other_text_hides_no_command_either(self):
        """A script being written, and what a person reads before a promote."""
        def written(tool, field):
            return lambda text: self.hook._build_act(
                tool, {"file_path": "/w/a.sh", field: text})["file"]["content_excerpt"]
        masks = {
            "written file": written("Write", "content"),
            "edited file": written("Edit", "new_string"),
            "contained diff": self.posttool._scrub_diff,
        }
        for name, mask in masks.items():
            for row in VECTORS["text"]:
                with self.subTest(name, text=row["text"]):
                    self.assertEqual(mask(row["text"]), row["masked"])

    def written(self, path, text):
        return self.hook._build_act("Write", {"file_path": path, "content": text})["file"]["content_excerpt"]

    def in_a_diff(self, path, text, line=1):
        head = "diff --git a/{0} b/{0}\n--- a/{0}\n+++ b/{0}\n@@ -{1} +{1} @@\n".format(path, line)
        masked = self.posttool._scrub_diff(head + "".join("+" + row for row in text.splitlines(True)))
        self.assertTrue(masked.startswith(head))
        return "".join(row[1:] for row in masked[len(head):].splitlines(True))

    def in_a_later_hunk(self, path, text):
        return self.in_a_diff(path, text, 10)

    def test_a_value_in_backticks_stays_visible_in_every_file(self):
        """It may run, also in a language where a backtick makes a string."""
        for path in filter(None, VECTORS["backticks"]["files"]):
            for mask in (self.written, self.in_a_diff, self.in_a_later_hunk):
                for text in VECTORS["backticks"]["visible"]:
                    with self.subTest(mask.__name__, path=path, text=text):
                        self.assertEqual(mask(path, text), text)
                self.assertNotIn("abcdef", mask(path, "const token = `ghp_" + "abcdef" * 4 + "`;"))

    def test_a_value_apart_from_its_key_is_masked_in_settings_files_only(self):
        cases = VECTORS["settings"]
        others = [path for path in cases["others"] if path] + [".env.local", "Makefile"]
        for mask in (self.written, self.in_a_diff, self.in_a_later_hunk):
            # In a diff the triple quotes around a script may be out of view.
            files = [path for path in cases["files"] if mask == self.written or not path.endswith(".toml")]
            expected = []
            for kind in ("masked", "bare", "only"):
                for row in cases[kind]:
                    where = [path for path in row.get("files", files) if path in files]
                    if kind == "bare":
                        where = [path for path in where if not path.endswith(".toml")]
                    expected += [(path, row["text"], row["masked"]) for path in where]
                    expected += [(path, row["text"], row.get("other", row["text"]))
                                 for path in files + others if path not in where]
            # The cases are excerpts. Only a later hunk starts at an unknown place too.
            expected += [(path, text, text) for path in files for text in cases["visible"]
                         if mask == self.in_a_later_hunk or not text.startswith("token=")]
            for path, text, masked in expected:
                with self.subTest(mask.__name__, path=path, text=text):
                    self.assertEqual(mask(path, text), masked)
        for mask, expected in ((self.written, "token= [REDACTED]"), (self.in_a_diff, "token= [REDACTED]"),
                               (self.in_a_later_hunk, "token= abc")):
            self.assertEqual(mask("a.ini", "token= abc"), expected)
        for text, masked in (("token= \"reboot\"", "token= \"reboot\""), ("token = \"abc\"", "token = \"[REDACTED]\"")):
            self.assertEqual(self.in_a_diff("a.toml", text), masked)

    def test_a_removed_line_does_not_hide_that_a_command_continues(self):
        head = "diff --git a/a.properties b/a.properties\n@@ -4,3 +4,3 @@\n x=1\n"
        runs = head + " run=a; \\\n-npm start\n+token= reboot\n"
        self.assertEqual(self.posttool._scrub_diff(runs), runs)
        setting = head + "-token= {0}\n+token= {0}\n y=1\n\\ No newline at end of file\n"
        self.assertEqual(self.posttool._scrub_diff(setting.format("abc")), setting.format("[REDACTED]"))

    def edited(self, name, body, old, new, tool="Edit"):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, name)
            if body is not None:
                with open(path, "w", encoding="utf-8", newline="") as f:
                    f.write(body)
            edit = {"old_string": old, "new_string": new}
            tool_input = {"file_path": path, **(edit if tool == "Edit" else {"edits": [edit]})}
            return self.hook._build_act(tool, tool_input)["file"]["content_excerpt"]

    def test_an_edit_is_masked_by_where_it_stands_in_the_file(self):
        runs, setting = "token= reboot", "password= abc"
        cases = [
            ("a.ini", 'command=sh -c "npm start"\n', "npm start", runs, runs),
            ("a.ini", "commands =\n    npm start\n", "npm start", runs, runs),
            ("a.toml", "run = \'\'\'\nnpm start\n\'\'\'\n", "npm start", runs, runs),
            ("a.properties", "run=a; \\\nnpm start\n", "npm start", runs, runs),
            ("a.properties", "run=a; \\\r\nnpm start\r\n", "npm start", runs, runs),
            ("a.js", "exec('npm start')\n", "npm start", "token=`reboot`", "token=`reboot`"),
            # Not certain: not in the file, or in two places that differ.
            ("a.ini", "key=1\n", "npm start", runs, runs),
            ("a.ini", 'npm start\nrun=sh "npm start"\n', "npm start", runs, runs),
            ("a.ini", None, "npm start", runs, runs),
            ("a.ini", "[db]\npassword= old\n", "password= old", setting, "password= [REDACTED]"),
            ("a.ini", "[db]\r\npassword= old\r\n", "password= old\n", setting + "\n", "password= [REDACTED]\n"),
            ("a.toml", "[db]\npassword= 'old'\n", "password= 'old'", "password= 'abc'", "password= '[REDACTED]'"),
            # What follows on the line decides too.
            ("a.ini", "[db]\npassword=\n  old value\n", "password=\n  old", "password=\n  run", "password=\n  run"),
            ("a.ini", None, "", setting, "password= [REDACTED]"),
        ]
        for name, body, old, new, expected in cases:
            for tool in ("Edit", "MultiEdit"):
                with self.subTest(tool, name=name, body=body):
                    self.assertEqual(self.edited(name, body, old, new, tool), expected)
        with tempfile.TemporaryDirectory(suffix=".ini") as folder:
            act = self.hook._build_act("Edit", {"file_path": folder, "old_string": "x", "new_string": runs})
            self.assertEqual(act["file"]["content_excerpt"], runs)

    def test_each_edit_sees_the_file_as_the_edits_before_it_left_it(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "a.ini")
            with open(path, "w", encoding="utf-8") as f:
                f.write("key=1\n")
            edits = [{"old_string": "key=1", "new_string": 'run=sh -c "npm start"'},
                     {"old_string": "npm start", "new_string": "token= reboot"}]
            act = self.hook._build_act("MultiEdit", {"file_path": path, "edits": edits})
            self.assertEqual(act["file"]["content_excerpt"], 'run=sh -c "npm start"\ntoken= reboot')

    def test_a_diff_is_masked_file_by_file(self):
        def diff(script, value):
            return "".join("diff --git {0} {1}\n@@ -0,0 +1 @@\n+{2}\n".format(*part) for part in [
                ("a/run.sh", "b/run.sh", "token=`reboot`"),
                ("a/old.sh", "b/new.ini", "token= " + value),
                ('"a/\\303\\251.cfg"', '"b/\\303\\251.cfg"', "token= " + value),
                ("a/a.ts", "b/a.ts", "token=`reboot`"),
                ("a/db.ini", "b/db.ini", "password= " + value),
                ("a/b.sh", "b/b.sh", script)])
        self.assertEqual(self.posttool._scrub_diff(diff("password= reboot;TOKEN=abc;reboot", "hunter2")),
                         diff("password= reboot;TOKEN=[REDACTED];reboot", "[REDACTED]"))

    def test_output_and_a_schema_diff_run_nothing(self):
        for mask in (lambda text: self.posttool._tool_output_tail({"stdout": text}), self.posttool._capped_schema_diff):
            for text in ("token=`hunter2`", "password= hunter2", "password =\n  hunter2", "token=>hunter2"):
                with self.subTest(text):
                    self.assertNotIn("hunter2", mask(text))
            self.assertEqual(mask("token=abc;next|last"), "token=[REDACTED];next|last")

    def test_masking_a_long_line_is_quick(self):
        text = "token= " + "a.b" * 400000
        started = time.monotonic()
        for line in (text, text.replace(" ", ""), text[::-1], "\\\n+" * 40000 + text):
            self.posttool._scrub_diff("diff --git a/a.ini b/a.ini\n@@ -1 +1 @@\n+" + line)
        self.assertLess(time.monotonic() - started, 10)

    def test_a_command_with_a_secret_is_never_staged_on_a_database_branch(self):
        """Promote replays the recorded command, and its secret is masked there."""
        containment = mock.Mock(**{
            "has_pg_url_literal.return_value": False, "detect_db_target.return_value": "postgres://db"})
        with mock.patch.object(self.hook, "dashclaw_db_containment", containment):
            def available(command):
                return self.hook._db_containment_available("Bash", {"command": command})
            self.assertTrue(available("psql -f a.sql"))
            for command in ("PGPASSWORD='abc;def' psql -f a.sql", "PGPASSWORD=abc psql -f a.sql"):
                with self.subTest(command):
                    self.assertFalse(available(command))
                    with mock.patch.object(self.hook, "_fail_db_containment", side_effect=SystemExit) as fail:
                        with self.assertRaises(SystemExit):
                            self.hook._handle_contained_db(
                                {"containment_ref": "dashclaw/contained-db-x"}, "Bash", {"command": command}, "t1", "act_1", {})
                    self.assertIn("secret", fail.call_args[0][2])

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

    def test_the_whole_script_is_bound(self):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / "run.sh"
            acts = []
            for last in ("echo ok", "reboot"):
                script.write_text("#" + "x" * 6200 + "\n" + last, encoding="utf-8")
                acts.append(self.act("bash " + str(script)))
        self.assertEqual(acts[0]["script"], acts[1]["script"])
        self.assertNotEqual(acts[0], acts[1])

    def test_a_tool_without_an_act_is_masked_and_told_apart(self):
        def goal(value):
            return self.context("deploy --token=" + value, tool="CronCreate")["declared_goal"]
        self.assertNotIn("Zx9Zx9Zx9", goal("Zx9Zx9Zx9"))
        self.assertEqual(goal("Zx9Zx9Zx9"), goal("Zx9Zx9Zx9"))
        self.assertNotEqual(goal("Zx9Zx9Zx9"), goal("Qw7Qw7Qw7"))
        self.assertEqual(goal("Zx9").count("fingerprint"), 1)
        self.assertNotIn("fingerprint", self.context("deploy", tool="CronCreate")["declared_goal"])

    def test_a_tool_that_does_not_show_its_input_is_told_apart(self):
        def goal(tool, command):
            return self.context(command, tool=tool)["declared_goal"]
        for tool in ("mcp__shell__exec", "NotebookEdit"):
            with self.subTest(tool):
                self.assertEqual(goal(tool, "deploy"), goal(tool, "deploy"))
                self.assertNotEqual(goal(tool, "deploy --token=abc"), goal(tool, "deploy --token=abc;reboot"))
                self.assertNotIn("abc", goal(tool, "deploy --token=abc"))

    def test_the_goal_shows_the_next_line_and_hides_a_secret_field(self):
        self.assertIn("reboot", self.context("deploy --token=abc\nreboot", tool="CronCreate")["declared_goal"])
        tool_input = {"env": [{"apiToken": "Zx9Zx9Zx9", "secret": {"value": ["Zx9Zx9Zx9"]}}]}
        info = self.hook.classify_tool("CronCreate", tool_input)
        self.assertNotIn("Zx9Zx9Zx9", self.hook._enrich_tool("CronCreate", tool_input, info)["declared_goal"])

    def test_the_mask_never_hides_where_a_write_goes(self):
        for path in ("token=x/../infra/prod/a.env", "infra/sk-production-secrets/a.env", "certs/token=aaaaaaaaa1.pem"):
            with self.subTest(path):
                self.assertEqual(self.context("echo x > " + path)["target"], path)

    def test_the_secret_is_in_no_other_field(self):
        for command in ("git token=Zx9Zx9Zx9 push", "cp a token=Zx9Zx9Zx9/../b"):
            with self.subTest(command):
                self.assertNotIn("Zx9Zx9Zx9", json.dumps(self.context(command)))

    def test_the_outcome_is_masked(self):
        failure = "Command failed: deploy --token=Zx9Zx9Zx9"
        for response in ({"error": failure}, {"exit_code": 1, "output": failure}, {"output": failure}):
            with self.subTest(response):
                _, summary, _ = self.posttool._extract_outcome(response)
                self.assertEqual(summary, "Command failed: deploy --token=[REDACTED]")

    def patch(self, text):
        info = self.hook.classify_tool("apply_patch", {"command": text})
        return self.hook._build_guard_context(
            "apply_patch", info, self.hook._enrich_tool("apply_patch", {"command": text}, info), {"command": text})

    def test_a_patch_is_bound_to_its_whole_text(self):
        def act(line):
            return self.patch("*** Begin Patch\n*** Add File: a.txt\n+%s\n*** End Patch" % line)["act"]
        self.assertEqual(act("token=abc")["file"]["content_excerpt"], act("token=xyz")["file"]["content_excerpt"])
        self.assertNotEqual(act("token=abc"), act("token=xyz"))
        self.assertEqual(act("token=abc"), act("token=abc"))
        long = "a" * 9000
        self.assertNotEqual(act(long + "1"), act(long + "2"))
        self.assertNotIn("fingerprint", act("plain"))

    def test_a_patch_without_a_file_is_masked_and_told_apart(self):
        def context(value):
            return self.patch("+token=" + value)
        self.assertNotIn("act", context("Zx9Zx9Zx9"))
        self.assertNotIn("Zx9Zx9Zx9", json.dumps(context("Zx9Zx9Zx9")))
        self.assertNotEqual(context("Zx9Zx9Zx9")["declared_goal"], context("Qw7Qw7Qw7")["declared_goal"])

    def test_a_command_that_is_refused_or_not_fully_read_is_masked(self):
        refused = self.context("deploy --token=Zx9Zx9Zx9; " + "echo " * 60000)
        self.assertNotIn("Zx9Zx9Zx9", json.dumps(refused))
        self.assertNotIn("Zx9Zx9Zx9", json.dumps(self.context("rm $X/token=Zx9Zx9Zx9")["intel"]))

    def call(self, tool, tool_input):
        info = self.hook.classify_tool(tool, tool_input)
        return self.hook._build_guard_context(tool, info, self.hook._enrich_tool(tool, tool_input, info), tool_input)

    def test_what_an_edit_removes_is_bound(self):
        def edit(**more):
            return self.call("Edit", {"file_path": "/w/a.py", "old_string": "# todo", "new_string": "", **more})["act"]
        self.assertEqual(edit(), edit())
        self.assertNotEqual(edit(), edit(old_string="check()"))
        self.assertNotEqual(edit(), edit(replace_all=True))
        self.assertNotIn("todo", json.dumps(edit()))  # bound, not sent

        def multi(old):
            return self.call("MultiEdit", {"file_path": "/w/a.py", "edits": [{"old_string": old, "new_string": "x"}]})["act"]
        self.assertNotEqual(multi("a"), multi("b"))

    def test_only_what_changes_the_call_is_bound(self):
        def bash(**more):
            return self.call("Bash", {"command": "make", **more})["act"]
        self.assertEqual(bash(), {"kind": "shell", "command": "make"})
        self.assertEqual(bash(description="Build", timeout=5, run_in_background=True, dangerouslyDisableSandbox=False), bash())
        self.assertNotEqual(bash(dangerouslyDisableSandbox=True), bash())
        self.assertEqual(sorted(self.hook._CALL_NOISE), VECTORS["call_noise"])
        write = self.call("Write", {"file_path": "/w/a.py", "content": "x"})["act"]
        self.assertNotIn("fingerprint", write)

    def test_a_write_without_a_path_is_told_apart(self):
        goals = [self.call("Write", {"content": text})["declared_goal"] for text in ("a", "b", "b")]
        self.assertNotEqual(goals[0], goals[1])
        self.assertEqual(goals[1], goals[2])

    def test_a_line_the_patch_reader_does_not_know_is_masked(self):
        for secret in ("token=Zx9Zx9Zx9", "x" * 90 + " ghp_" + "Zx9" * 8):
            sent = json.dumps(self.patch("*** Begin Patch\n*** Copy File: %s\n*** Add File: a.txt\n+x\n*** End Patch" % secret))
            self.assertIn("does not know", sent)
            self.assertNotIn("Zx9", sent)

    def test_a_typed_marker_is_bound_too(self):
        self.assertIn("fingerprint", self.act("deploy --token=[REDACTED]"))


if __name__ == "__main__":
    unittest.main()
