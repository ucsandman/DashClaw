"""A person approves the masked copy of a command, so the SDK's mask must show
every command and the act must tell two different commands apart.

Shared cases: __tests__/fixtures/act-masking-vectors.json. The server half is
__tests__/unit/masked-approval-binding.test.js.
"""

import json
import os
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from dashclaw import DashClaw, scrub_act  # noqa: E402

VECTORS = json.loads(
    (Path(__file__).resolve().parents[2] / "__tests__" / "fixtures" / "act-masking-vectors.json")
    .read_text(encoding="utf-8"))
GOAL = "Deploy the site"


def shell(command):
    return {"kind": "shell", "command": command}


class Client(DashClaw):
    def __init__(self):
        super().__init__("https://dashclaw.test", "test-key", "a1")
        self.sent = []

    def _request(self, path, method="GET", **kwargs):
        body = kwargs.get("json") or kwargs.get("body") or {}
        self.sent.append(body)
        if body.get("claim_execution"):
            return {"claimed": True, "action_id": "act_1", "attempt_id": body["attempt_id"]}
        return {"decision": "allow", "recorded": True, "action_id": "act_1",
                "action": {"action_id": "act_1", "status": "running"}}


def guard(command):
    client = Client()
    client.guard({"action_type": "deploy", "declared_goal": GOAL, "act": shell(command)}, record=True)
    return client.sent


def create_action(command):
    client = Client()
    client.create_action("deploy", GOAL, act=shell(command))
    return client.sent


def run_governed(command):
    client = Client()
    client.run_governed(shell(command), {"action_type": "deploy", "declared_goal": GOAL}, lambda: "ran")
    return [body for body in client.sent if "act" in body]


def submit_plan(command):
    client = Client()
    client.submit_plan(GOAL, [{"action_type": "deploy", "step_goal": GOAL, "act": shell(command)}])
    return client.sent[0]["steps"]


# Every field that can carry text.
FIELDS = {
    "command": lambda text: scrub_act({"command": text})["command"],
    "statement": lambda text: scrub_act({"statement": text})["statement"],
    "script": lambda text: scrub_act({"script": {"content_excerpt": text}})["script"]["content_excerpt"],
    "url": lambda text: scrub_act({"request": {"url": text}})["request"]["url"],
    "body": lambda text: scrub_act({"request": {"body_excerpt": text}})["request"]["body_excerpt"],
    "file": lambda text: scrub_act({"file": {"content_excerpt": text}})["file"]["content_excerpt"],
}
SENDERS = (guard, create_action, run_governed, submit_plan)


class ActMaskingTests(unittest.TestCase):
    def act(self, send, command):
        acts = [body["act"] for body in send(command)]
        self.assertTrue(acts)
        for act in acts:
            self.assertEqual(act, acts[0])
        return acts[0]

    def test_the_mask_hides_secrets_and_no_command(self):
        for row in VECTORS["commands"]:
            with self.subTest(row["command"]):
                self.assertEqual(scrub_act(shell(row["command"]))["command"], row["masked"])
        for row in VECTORS["secrets"]:
            with self.subTest(row["text"]):
                text = row["text"].replace("{V}", "Zx9" * 8)
                self.assertEqual(scrub_act(shell(text))["command"], row["masked"])

    def test_the_input_of_a_tool_call_is_masked_and_bound(self):
        def sent(run):
            client = Client()
            act = {"kind": "tool", "tool": {"name": "cron", "input_excerpt": json.dumps({"run": run})}}
            client.guard({"action_type": "other", "declared_goal": GOAL, "act": act})
            return client.sent[0]["act"]

        approved, other = sent("deploy --token=abc"), sent("deploy --token=xyz")
        self.assertEqual(approved["tool"]["input_excerpt"], '{"run": "deploy --token=[REDACTED]"}')
        self.assertEqual(approved["tool"], other["tool"])
        self.assertNotEqual(approved["fingerprint"], other["fingerprint"])
        self.assertIn(";reboot", sent("deploy --token=abc;reboot")["tool"]["input_excerpt"])

    def test_every_field_shows_what_follows_a_value(self):
        for name, mask in FIELDS.items():
            for row in VECTORS["text"] + VECTORS["quoted"]:
                with self.subTest(name, text=row["text"]):
                    self.assertEqual(mask(row["text"]), row["masked"])
            for text in VECTORS["visible"]:
                with self.subTest(name, text=text):
                    self.assertEqual(mask(text), text)

    def test_a_quoted_value_the_text_runs_stays_visible(self):
        for name, mask in FIELDS.items():
            for text in VECTORS["runs"]["visible"]:
                with self.subTest(name, text=text):
                    self.assertEqual(mask(text), text)
            for row in VECTORS["runs"]["masked"]:
                with self.subTest(name, text=row["text"]):
                    self.assertEqual(mask(row["text"]), row["masked"])

    def test_the_names_in_the_input_of_a_tool_call_are_read(self):
        def mask(text):
            return scrub_act({"tool": {"input_excerpt": text}})["tool"]["input_excerpt"]

        for row in VECTORS["named"]["masked"]:
            with self.subTest(row["text"]):
                self.assertEqual(mask(row["text"]), row["masked"])
        for text in VECTORS["named"]["visible"]:
            with self.subTest(text):
                self.assertEqual(mask(text), text)
        started = time.perf_counter()
        for unit in ("{", '{"token":', '{"token":"', '"', "\\", '{"a_key":[', '\\"', '["a",'):
            mask("{" + unit * (65536 // len(unit)))
        self.assertLess(time.perf_counter() - started, 10)

    def test_a_value_in_backticks_stays_visible_in_every_file(self):
        rows = VECTORS["backticks"]
        for path in rows["files"] + [None, 7]:
            for text in rows["visible"]:
                with self.subTest(path, text=text):
                    act = scrub_act({"kind": "file", "file": {"path": path, "content_excerpt": text}})
                    self.assertEqual(act["file"]["content_excerpt"], text)

    def test_a_value_apart_from_its_key_in_a_settings_file_is_masked_and_no_command(self):
        rows = VECTORS["settings"]

        def mask(path, text):
            return scrub_act({"kind": "file", "file": {"path": path, "content_excerpt": text}})["file"]["content_excerpt"]

        for path in rows["files"]:
            cases = [(row["text"], row["masked"]) for row in rows["masked"]] + [(text, text) for text in rows["visible"]]
            cases += [(row["text"], row.get("other", row["text"]) if path.endswith(".toml") else row["masked"]) for row in rows["bare"]]
            cases += [(row["text"], row["masked" if path in row["files"] else "text"]) for row in rows["only"]]
            for text, masked in cases:
                with self.subTest(path, text=text):
                    self.assertEqual(mask(path, text), masked)
        for path in rows["others"] + [None, 7]:
            for row in rows["masked"] + rows["bare"] + rows["only"]:
                with self.subTest(path, text=row["text"]):
                    self.assertEqual(mask(path, row["text"]), row.get("other", row["text"]))

    def test_the_mask_stays_fast_on_long_repeated_input(self):
        for name, mask in FIELDS.items():
            started = time.perf_counter()
            for unit in ('token="', "token='", 'token="a" ', "token ", "|", "$a", "'", "\\", "\n ", ";a=", ";a=b ", ";env -a ", "$token;",
                         "a=(", "a=( ", "\\\n", '"a://', ";rm ", 'token="a1b2c3d4e5f6g7h8" '):
                mask(unit * (65536 // len(unit)))
            mask('a=("' + "$aaaa" * 5000 + '\n) token="a b"')  # a list element without its last quote
            with self.subTest(name):
                self.assertLess(time.perf_counter() - started, 10)

    def test_two_commands_never_share_an_act(self):
        for send in SENDERS:
            with self.subTest(send.__name__):
                approved = self.act(send, "deploy --token=abc")
                self.assertEqual(approved, self.act(send, "deploy --token=abc"))
                self.assertNotEqual(approved, self.act(send, "deploy --token=abc;reboot"))
                other = self.act(send, "deploy --token=xyz")
                self.assertEqual(approved["command"], other["command"])
                self.assertNotEqual(approved, other)

    def test_the_reviewer_sees_the_reboot(self):
        for send in SENDERS:
            with self.subTest(send.__name__):
                self.assertEqual(self.act(send, "deploy --token=abc;reboot")["command"],
                                 "deploy --token=[REDACTED];reboot")

    def test_the_secret_leaves_in_no_field(self):
        for send in SENDERS:
            with self.subTest(send.__name__):
                self.assertNotIn("Zx9Zx9Zx9", json.dumps(send("deploy --token=Zx9Zx9Zx9")))

    def test_the_fingerprint_is_the_shared_one(self):
        expected = VECTORS["fingerprint"]
        for send in SENDERS:
            with self.subTest(send.__name__):
                self.assertEqual(self.act(send, expected["act"]["command"])["fingerprint"], expected["value"])

    def test_the_two_commands_get_different_retry_keys(self):
        for send in (guard, create_action):
            with self.subTest(send.__name__):
                keys = {send(command)[0]["idempotency_key"] for command in
                        ("deploy --token=abc", "deploy --token=xyz")}
                self.assertEqual(len(keys), 2)

    def test_an_ordinary_command_is_sent_as_it_is(self):
        for send in SENDERS:
            with self.subTest(send.__name__):
                self.assertEqual(self.act(send, "deploy --verbose"), shell("deploy --verbose"))

    def test_failure_text_is_masked(self):
        client = Client()

        def fail():
            raise RuntimeError("Command failed: deploy --token=Zx9Zx9Zx9")

        with self.assertRaises(RuntimeError):
            client.run_governed(shell("deploy --token=Zx9Zx9Zx9"), {"action_type": "deploy", "declared_goal": GOAL}, fail)
        client.update_outcome("act_1", "failed", error_message="token=Zx9Zx9Zx9", output_summary="token=Zx9Zx9Zx9")
        self.assertIn("Command failed: deploy --token=[REDACTED]", json.dumps(client.sent))
        self.assertNotIn("Zx9Zx9Zx9", json.dumps(client.sent))

    def test_a_durable_approval_accepts_a_masked_script(self):
        client = Client()
        act = {**shell("node a.mjs"), "script": {"path": "a.mjs", "content_excerpt": "const token = process.env.TOKEN;"}}
        try:
            client.run_governed(act, {"action_type": "deploy", "declared_goal": GOAL, "approval_window_seconds": 3600}, lambda: "ran")
        except ValueError as error:
            self.fail(str(error))
        except Exception:  # the stub server knows nothing about durable approvals
            pass
        self.assertRegex(client.sent[0]["act"]["fingerprint"], r"^hmac-sha256:")
        with self.assertRaises(ValueError):
            client.run_governed(shell("deploy --token=abc"),
                                {"action_type": "deploy", "declared_goal": GOAL, "approval_window_seconds": 3600}, lambda: "ran")


if __name__ == "__main__":
    unittest.main()
