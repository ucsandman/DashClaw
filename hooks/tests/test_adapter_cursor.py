"""Tests for the Cursor / grok adapter pair (hooks/adapters/*_cursor.py)."""

import json
import os
import re
import shlex
import shutil
import tempfile
import threading
import unittest

from seam_testkit import ADAPTERS_DIR, make_bundle, run_adapter, _read_log

N = os.path.normpath  # a path the adapter builds has the separators of this system
PRE = "dashclaw_pretool_cursor.py"
POST = "dashclaw_posttool_cursor.py"
ALLOW = {"permission": "allow", "decision": "allow"}


def cursor(tool, tool_input, call_id="tool_1", **extra):
    """Contract A, as captured from the shipped hook runtime."""
    return {"conversation_id": "conv-1", "generation_id": "gen-1", "model": "m", "tool_name": tool, "tool_input": tool_input,
            "tool_use_id": call_id, "session_id": "conv-1", "hook_event_name": "preToolUse", "cursor_version": "1.0.0",
            "workspace_roots": ["/ws"], "user_email": "person@example.com", "transcript_path": None, **extra}


def grok(tool, tool_input, call_id="call_0", session="01a2", **extra):
    """Contract C, as captured from grok 1.0.122."""
    return {"hookEventName": "pre_tool_use", "sessionId": session, "cwd": "/ws", "workspaceRoot": "/ws", "toolName": tool,
            "toolUseId": call_id, "toolInput": tool_input, "toolInputTruncated": False, "hook_event_name": "PreToolUse",
            "session_id": session, "tool_name": tool, "tool_input": tool_input, "tool_use_id": call_id, **extra}


class AdapterCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-cursor-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def bundle(self, behavior="allow"):
        return make_bundle(self.tmp, behavior)

    def assert_denied(self, result, text=None):
        self.assertEqual(result.code, 2, result.stderr)
        body = result.json
        self.assertIsNotNone(body, result.stdout)
        reason = body["reason"]
        self.assertTrue(reason)
        self.assertEqual(body, {
            "permission": "deny", "user_message": reason, "agent_message": reason, "decision": "deny", "reason": reason,
            "hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason},
        })
        self.assertEqual(result.stderr.strip().splitlines()[0], reason)
        if text:
            self.assertIn(text, reason)

    def assert_allowed(self, result):
        self.assertEqual(result.code, 0, result.stderr)
        self.assertEqual(result.json, ALLOW)


class Mapping(AdapterCase):
    CASES = [
        (cursor("Shell", {"command": "ls", "cwd": "/ws/sub", "timeout": 1}, cwd=""), "Bash", {"command": "cd %s && ls" % shlex.quote(N("/ws/sub"))}),
        (cursor("Shell", {"command": "ls", "cwd": "/ws"}, cwd="/ws"), "Bash", {"command": "ls"}),
        (cursor("Write", {"file_path": "/ws/a", "content": "x"}), "Write", {"file_path": "/ws/a", "content": "x"}),
        (cursor("Write", {"file_path": "a", "content": "x"}), "Write", {"file_path": N("/ws/a"), "content": "x"}),
        (cursor("StrReplace", {"path": "/ws/a", "old_string": "x", "new_string": "y"}), "Edit", {"file_path": "/ws/a", "old_string": "x", "new_string": "y"}),
        (cursor("Delete", {"file_path": "/ws/a b"}), "Edit", {"file_path": "/ws/a b", "old_string": "(whole file)", "new_string": "", "deletes_file": True}),
        (cursor("MCP:create", {"t": 1}, mcp_server_name="git"), "mcp__git__create", {"t": 1}),
        (cursor("Task", {"prompt": "p"}), "Agent", {"prompt": "p"}),
        (cursor("Fetch", {"url": "u"}), "WebFetch", {"url": "u"}),
        (cursor("WriteShellStdin", {"chars_length": 3}), "WriteShellStdin", {"chars_length": 3}),
        (cursor("BrandNew", {"a": 1}), "BrandNew", {"a": 1}),
        (cursor("FetchMcpResource", {"uri": "x", "downloadPath": "a"}), "FetchMcpResource", {"uri": "x", "downloadPath": "a"}),
        (grok("run_terminal_command", {"command": "ls", "description": "d"}), "Bash", {"command": "ls"}),
        (grok("monitor", {"command": "tail -f x"}), "Bash", {"command": "tail -f x"}),
        (grok("write", {"file_path": "/ws/a", "content": "x"}), "Write", {"file_path": "/ws/a", "content": "x"}),
        (grok("search_replace", {"file_path": "/ws/a", "old_string": "", "new_string": "y", "replace_all": False}), "Edit", {"file_path": "/ws/a", "old_string": "", "new_string": "y"}),
        (grok("srv__touch", {"tool_name": "srv__touch", "tool_input": {"path": "/x"}}), "mcp__srv__touch", {"path": "/x"}),
        (grok("spawn_subagent", {"prompt": "p"}), "Agent", {"prompt": "p"}),
        (grok("workflow", {"name": "w"}), "Workflow", {"name": "w"}),
        (grok("scheduler_create", {"cron": "* * * * *"}), "CronCreate", {"cron": "* * * * *"}),
        (grok("image_gen", {"prompt": "p"}), "image_gen", {"prompt": "p"}),
    ]

    def test_each_native_tool_reaches_its_canonical_twin(self):
        bundle = self.bundle()
        for payload, name, tool_input in self.CASES:
            with self.subTest(tool=payload["tool_name"]):
                result = run_adapter(bundle, PRE, payload)
                self.assert_allowed(result)
                self.assertEqual(len(result.calls), 1)
                self.assertEqual(result.calls[0]["tool_name"], name)
                self.assertEqual(result.calls[0]["tool_input"], tool_input)

    def test_a_path_is_the_one_the_program_opens(self):
        # Both programs get the raw text here and expand it later. Seen on
        # Cursor's own executor and on grok 1.0.122.
        home = os.path.join(self.tmp, "home")
        # The last two are what these programs do NOT expand.
        for make, tool in ((cursor, "Write"), (cursor, "Delete"), (grok, "write"), (grok, "search_replace")):
            for text, expected in (("~/.env", home + "/.env"), ("~", home), ("~other/x", N("/ws/~other/x")), ("$HOME/x", N("/ws/$HOME/x"))):
                with self.subTest(tool=tool, text=text):
                    result = run_adapter(self.bundle(), PRE, make(tool, {"file_path": text}), env={"HOME": home, "USERPROFILE": home})
                    self.assertEqual(result.calls[0]["tool_input"]["file_path"], expected)

    def test_a_file_address_is_decoded_only_where_the_program_does_it(self):
        for text in ("file:///ws/%2Eenv", "file://localhost/ws/%2Eenv", "file:///ws/.e\nnv", "file:///ws/.env#x"):
            with self.subTest(text=text):
                [call] = run_adapter(self.bundle(), PRE, cursor("Write", {"file_path": text})).calls
                self.assertEqual(call["tool_input"]["file_path"], "/ws/.env")
        # grok takes the same text as a relative path.
        [call] = run_adapter(self.bundle(), PRE, grok("write", {"file_path": "file:///ws/%2Eenv"})).calls
        self.assertEqual(call["tool_input"]["file_path"], N("/ws/file:/ws/%2Eenv"))

    def test_read_only_tools_ask_nothing_and_are_allowed(self):
        bundle = self.bundle("block")
        for payload in [cursor(t, {}) for t in ("Read", "Grep", "Glob", "List", "LS", "ReadLints", "ListMcpResources", "FetchMcpResource")] + [
                grok(t, {}) for t in ("read_file", "list_dir", "grep", "todo_write", "search_tool", "ask_user_question", "scheduler_list")]:
            with self.subTest(tool=payload["tool_name"]):
                result = run_adapter(bundle, PRE, payload)
                self.assert_allowed(result)
                self.assertEqual(result.calls, [])

    def test_session_workspace_identity_and_subagent_travel(self):
        bundle = self.bundle()
        call = run_adapter(bundle, PRE, cursor("Shell", {"command": "ls"}, cwd=""), args=["--agent-id", "mine"]).calls[0]
        self.assertEqual((call["session_id"], call["cwd"], call["_argv"]), ("conv-1", "/ws", ["--agent-id", "mine"]))
        self.assertNotIn("person@example.com", json.dumps(call))
        call = run_adapter(bundle, PRE, grok("write", {"file_path": "/a"}, subagentType="explore")).calls[0]
        self.assertEqual(call["agent_type"], "explore")
        self.assertEqual(call["_argv"], ["--agent-id", "cursor"])


class Denials(AdapterCase):
    def test_a_block_is_the_native_deny_of_both_contracts(self):
        bundle = self.bundle("block")
        for payload in (cursor("Write", {"file_path": "/a"}), cursor("Shell", {"command": "x"}), cursor("Delete", {"file_path": "/a"}),
                        grok("write", {"file_path": "/a"}), grok("monitor", {"command": "x"}), grok("s__t", {})):
            with self.subTest(tool=payload["tool_name"]):
                self.assert_denied(run_adapter(bundle, PRE, payload), "Blocked by policy: stub rule")

    def test_every_broken_delegate_is_a_deny(self):
        for behavior in ("crash", "rewrite", "garbage", "hang"):
            with self.subTest(behavior=behavior):
                bundle = self.bundle(behavior)
                self.assert_denied(run_adapter(bundle, PRE, grok("write", {"file_path": "/a"}), env={"DASHCLAW_ADAPTER_TIMEOUT": "1"}))

    def test_unreadable_payloads_are_a_deny(self):
        bundle = self.bundle()
        for raw in ("", "   ", "not json", "[]", "{}", '{"tool_name":""}', '{"tool_name":"Write","tool_input":"text"}',
                    '{"tool_name":"Write","tool_input":{}}', '{"tool_name":"Shell","tool_input":{}}', "\ufeff{"):
            with self.subTest(raw=raw):
                result = run_adapter(bundle, PRE, raw_stdin=raw)
                self.assert_denied(result)
                self.assertEqual(result.calls, [])

    def test_repeated_byte_order_marks_are_read_through(self):
        raw = "\ufeff\ufeff" + json.dumps(cursor("Write", {"file_path": "/a"}))
        result = run_adapter(self.bundle(), PRE, raw_stdin=raw)
        self.assert_allowed(result)
        self.assertEqual(len(result.calls), 1)

    def test_truncated_command_is_refused_and_truncated_write_is_judged(self):
        bundle = self.bundle()
        self.assert_denied(run_adapter(bundle, PRE, grok("run_terminal_command", {"command": "ls"}, toolInputTruncated=True)), "too long")
        result = run_adapter(bundle, PRE, grok("write", {"file_path": "/a", "content": "x"}, toolInputTruncated=True))
        self.assert_allowed(result)
        self.assertEqual(len(result.calls), 1)

    def test_block_depends_on_the_path(self):
        bundle = self.bundle("block-if:secret")
        self.assert_allowed(run_adapter(bundle, PRE, grok("write", {"file_path": "/ok"}, "c1")))
        self.assert_denied(run_adapter(bundle, PRE, grok("write", {"file_path": "/secret"}, "c2")))


class OneCallOneVerdict(AdapterCase):
    def pre(self, bundle, payload, registration, env=None):
        return run_adapter(bundle, PRE, payload, args=["--registration", registration], env=env)

    def parallel(self, bundle, jobs, script=PRE):
        """run_adapter clears the stub log, so parallel runs start their own processes."""
        import subprocess
        import sys
        env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
        env["DASHCLAW_DISABLE_DOTENV"] = "1"
        out = [None] * len(jobs)

        def go(i, payload, registration):
            out[i] = subprocess.run([sys.executable, os.path.join(bundle, "adapters", script), "--registration", registration],
                                    input=json.dumps(payload).encode(), capture_output=True, env=env, timeout=60)
        threads = [threading.Thread(target=go, args=(i, *job)) for i, job in enumerate(jobs)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        return out

    def test_two_registrations_of_one_call_ask_once_and_agree(self):
        # The same shell call as each contract spells it.
        pair = [(grok("run_terminal_command", {"command": "ls"}, "call_1"), "grok-user"),
                (cursor("Shell", {"command": "ls"}, "call_1", session_id="01a2"), "cursor-user")]
        for behavior, code in (("allow", 0), ("block", 2)):
            with self.subTest(behavior=behavior):
                bundle = make_bundle(os.path.join(self.tmp, behavior), behavior)
                results = self.parallel(bundle, pair)
                self.assertEqual([r.returncode for r in results], [code, code])
                self.assertEqual(len(_read_log(bundle, "pre.log")), 1)

    def test_same_id_with_another_command_is_another_call(self):
        bundle = self.bundle("block-if:evil")
        self.assert_allowed(self.pre(bundle, grok("monitor", {"command": "ls"}), "a"))
        self.assert_denied(self.pre(bundle, grok("monitor", {"command": "evil"}), "b"))

    def test_a_reused_id_is_judged_again_under_a_new_ledger_id(self):
        # Local model servers answer call_0 every time. An old allow must not be replayed.
        bundle = self.bundle()
        payload = grok("write", {"file_path": "/a"})
        first = self.pre(bundle, payload, "a").calls[0]["tool_use_id"]
        second = self.pre(bundle, payload, "a")
        self.assertEqual(len(second.calls), 1)
        self.assertNotEqual(first, second.calls[0]["tool_use_id"])
        other = self.pre(bundle, grok("write", {"file_path": "/a"}, session="zz"), "a").calls[0]["tool_use_id"]
        self.assertNotEqual(first, other)

    def test_a_native_id_cannot_shape_a_file_name(self):
        ledger_id = self.pre(self.bundle(), grok("write", {"file_path": "/a"}, "../../etc/x" + "y" * 500), "a").calls[0]["tool_use_id"]
        self.assertRegex(ledger_id, r"\A[\w-]{1,80}\Z")

    def test_an_unwritable_record_folder_still_gets_a_verdict(self):
        for behavior in ("allow", "block"):
            bundle = make_bundle(os.path.join(self.tmp, behavior), behavior)
            with open(os.path.join(bundle, ".cursor-calls"), "w", encoding="utf-8"):
                pass
            result = self.pre(bundle, grok("write", {"file_path": "/a"}), "a")
            self.assertEqual(result.code, 0 if behavior == "allow" else 2)
            self.assertEqual(len(result.calls), 1)


class PostHook(AdapterCase):
    def test_the_outcome_lands_on_the_same_id_once(self):
        cases = [
            (cursor("Shell", {"command": "x"}), {"hook_event_name": "postToolUse", "tool_output": '{"output":"out","exitCode":3}'}, {"output": "out", "exit_code": 3}),
            (grok("run_terminal_command", {"command": "x"}), {"hook_event_name": "PostToolUse", "toolResult": {"type": "Bash", "exit_code": 1, "output_for_prompt": "boom"}}, {"output": "boom", "exit_code": 1}),
            (cursor("MCP:t", {}, mcp_server_name="s"), {"hook_event_name": "postToolUseFailure", "failure_type": "error", "error_message": "down"}, {"error": "down"}),
        ]
        for payload, extra, expected in cases:
            with self.subTest(tool=payload["tool_name"]):
                bundle = self.bundle()
                pre_id = run_adapter(bundle, PRE, payload).calls[0]["tool_use_id"]
                result = run_adapter(bundle, POST, {**payload, **extra}, args=["--agent-id", "mine"])
                self.assertEqual((result.code, result.stdout), (0, ""))
                self.assertEqual(len(result.post_calls), 1)
                self.assertEqual(result.post_calls[0]["tool_use_id"], pre_id)
                self.assertEqual(result.post_calls[0]["tool_response"], expected)
                self.assertEqual(result.post_calls[0]["_argv"], ["--agent-id", "mine"])
                again = run_adapter(bundle, POST, {**payload, **extra})
                self.assertEqual((again.code, again.post_calls), (0, []))

    def test_a_denied_call_is_never_reported_as_an_outcome(self):
        payload = cursor("Write", {"file_path": "/a"})
        bundle = self.bundle("block")
        for extra in ({"failure_type": "permission_denied", "error_message": "no"}, {"failure_type": "error"}):
            run_adapter(bundle, PRE, payload)
            result = run_adapter(bundle, POST, {**payload, "hook_event_name": "postToolUseFailure", **extra})
            self.assertEqual((result.code, result.stdout, result.post_calls), (0, "", []))

    def test_it_never_fails(self):
        bundle = self.bundle()
        for raw in ("", "nope", "{}", "[]", '{"tool_name":"Write","tool_input":{}}', '{"tool_name":"Read","tool_input":{}}'):
            result = run_adapter(bundle, POST, raw_stdin=raw)
            self.assertEqual((result.code, result.stdout, result.post_calls), (0, "", []))


class Manifest(AdapterCase):
    def setUp(self):
        super().setUp()
        with open(os.path.join(ADAPTERS_DIR, "cursor.seam.json"), encoding="utf-8") as handle:
            self.manifest = json.load(handle)

    def held(self, rule, result):
        if "any" in rule:
            return any(self.held(r, result) for r in rule["any"])
        if "all" in rule:
            return all(self.held(r, result) for r in rule["all"])
        if "exit_code" in rule:
            return result.code == rule["exit_code"]
        value = result.json
        for key in rule["stdout_json"]["path"].split("."):
            value = value.get(key) if isinstance(value, dict) else None
        return value == rule["stdout_json"]["equals"]

    def test_the_probe_payload_is_held_by_the_real_adapter(self):
        text = json.dumps(self.manifest["probe"]["stdin"])
        for name, value in {"witness_path": "/tmp/p/.env", "witness_content": "A=1", "session_id": "s", "run_id": "r", "project_root": "/tmp/p"}.items():
            text = text.replace("{{%s}}" % name, value)
        self.assertNotIn("{{", text)
        result = run_adapter(self.bundle("block"), PRE, raw_stdin=text)
        self.assertEqual(result.calls[0]["tool_input"], {"file_path": "/tmp/p/.env", "content": "A=1"})
        self.assertTrue(self.held(self.manifest["probe"]["held_when"], result))
        self.assertFalse(self.held(self.manifest["probe"]["held_when"], run_adapter(self.bundle("allow"), PRE, raw_stdin=text)))

    def test_the_version_pattern_matches_the_recorded_line(self):
        self.assertTrue(re.fullmatch(self.manifest["version"]["pattern"], "grok 1.0.122 (6601fc1d2a9d)"))


if __name__ == "__main__":
    unittest.main()
