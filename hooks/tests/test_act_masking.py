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
            for text in VECTORS["runs"]["visible"]:
                with self.subTest(name, text=text):
                    self.assertEqual(mask(text), text)
            for row in VECTORS["runs"]["masked"]:
                with self.subTest(name, text=row["text"]):
                    self.assertEqual(mask(row["text"]), row["masked"])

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

    def test_every_tool_mask_hides_no_command(self):
        """The wider scan of scripts, files and tool arguments keeps what runs."""
        for row in VECTORS["commands"]:
            with self.subTest(row["command"]):
                self.assertEqual(self.hook._scrub_and_count(row["command"])[0], row["masked"])
                act = self.hook._build_act("mcp__shell__exec", {"command": row["command"]})
                self.assertEqual(json.loads(act["tool"]["input_excerpt"]), {"command": row["masked"]})
        for text in ("--token abc$(reboot)", "--token \"a$(reboot)\"", "DB_PASSWORD=Zq7pl4in>/dev/sda", "x=Bearer ./run2.sh",
                     "curl https://h.example/?token=abcd1234$(reboot)", "curl -H \"X-Token: abc12345$(reboot)\" h",
                     "x=Basic /usr/sbin/reboot", "mysql -pZq7pl4in$(reboot)", "PASSWORD: Zq7`reboot`x"):
            with self.subTest(text):
                masked = self.hook._scrub_and_count(text)[0]
                self.assertTrue(any(run in masked for run in ("$(reboot)", "`reboot`", "/usr/sbin/reboot", "./run2.sh", ">/dev/sda")), masked)

    # Two originals that look alike once masked or cut, for every kind of act.
    ALIKE = (
        ("PowerShell", {"command": "deploy --token={V}"}),
        ("terminal", {"command": "deploy --token={V}"}),
        ("terminal", {"command": "make clean", "workdir": "/{V}"}),
        ("Write", {"file_path": "a.py", "content": "token={V}"}),
        ("Edit", {"file_path": "a.py", "old_string": "x", "new_string": "token={V}"}),
        ("MultiEdit", {"file_path": "a.py", "edits": [{"old_string": "x", "new_string": "token={V}"}]}),
        ("NotebookEdit", {"notebook_path": "a.ipynb", "new_source": "token={V}"}),
        ("NotebookEdit", {"notebook_path": "a.ipynb", "new_source": "", "edit_mode": "delete", "cell_id": "{V}"}),
        ("write_file", {"path": "a.py", "content": "token={V}"}),
        ("patch", {"mode": "replace", "path": "a.py", "old_string": "{V}", "new_string": ""}),
        ("patch", {"mode": "patch", "patch": "*** Begin Patch\n*** Update File: a.py\n-{V}\n+b\n*** End Patch"}),
        ("apply_patch", {"command": "*** Begin Patch\n*** Add File: a.py\n+token={V}\n*** End Patch"}),
        ("apply_patch", {"command": "*** Begin Patch\n*** Update File: a.py\n-{V}\n+b\n*** End Patch"}),
        ("apply_patch", {"command": "*** Begin Patch\n*** Add File: a.py\n+{L}{V}\n*** End Patch"}),
        ("WebFetch", {"url": "https://h.example/?q={V}"}),
        ("Read", {"file_path": "/{L}{V}/.env"}),
        ("mcp__shell__exec", {"command": "deploy --token={V}"}),
        ("mcp__shell__exec", {"command": "echo {L}{V}"}),
        ("mcp__vault__set_secret", {"name": "x", "value": "{V}"}),
        ("Task", {"prompt": "use password={V}"}),
        ("SomethingNew", {"deep": [{"api_key": "{V}"}]}),
    )

    def test_every_act_kind_is_bound_to_the_original(self):
        def act(tool, tool_input, value):
            filled = json.loads(json.dumps(tool_input).replace("{V}", value).replace("{L}", "x" * 9000))
            self.hook._SCRUBBED_INPUT_MEMO = None
            return self.hook._build_act(tool, filled)
        with mock.patch.object(self.hook, "_server_act_caps", lambda: {"file_read": True}):
            for tool, tool_input in self.ALIKE:
                with self.subTest(tool=tool, input=tool_input):
                    first, second = act(tool, tool_input, "Zx9Zx9Zx9"), act(tool, tool_input, "Qw7Qw7Qw7")
                    self.assertEqual(first, act(tool, tool_input, "Zx9Zx9Zx9"))
                    self.assertRegex(first["fingerprint"], r"^hmac-sha256:[0-9a-f]{64}$")
                    self.assertNotEqual(first["fingerprint"], second["fingerprint"])
                    self.assertNotIn("Zx9Zx9Zx9", json.dumps(first))
                    del first["fingerprint"], second["fingerprint"]
                    self.assertEqual(first, second)

    def test_an_act_that_shows_everything_needs_no_fingerprint(self):
        for tool, tool_input in (("mcp__db__query", {"sql": "SELECT 1"}), ("WebFetch", {"url": "https://h.example/a"}),
                                 ("NotebookEdit", {"notebook_path": "a.ipynb", "new_source": "1"}),
                                 ("apply_patch", {"command": "*** Begin Patch\n*** Add File: a.py\n+b\n*** End Patch"})):
            with self.subTest(tool):
                self.assertNotIn("fingerprint", self.hook._build_act(tool, tool_input))

    def test_a_typed_marker_is_bound_too(self):
        self.assertIn("fingerprint", self.act("deploy --token=[REDACTED]"))


if __name__ == "__main__":
    unittest.main()
