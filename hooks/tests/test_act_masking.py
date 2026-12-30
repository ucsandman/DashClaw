"""A person approves the masked copy of a command, so the hook's mask must show
every command and the act must tell two different commands apart.

Shared cases: __tests__/fixtures/act-masking-vectors.json. The server half is
__tests__/unit/masked-approval-binding.test.js.
"""

import json
import tempfile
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
            "contained diff": self.posttool._scrub_act_text,
        }
        for name, mask in masks.items():
            for row in VECTORS["quoted"]:
                with self.subTest(name, text=row["text"]):
                    self.assertEqual(mask(row["text"]), row["masked"])
            for text in VECTORS["visible"]:
                with self.subTest(name, text=text):
                    self.assertEqual(mask(text), text)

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
