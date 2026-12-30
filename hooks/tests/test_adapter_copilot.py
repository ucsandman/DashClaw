"""Tests for the GitHub Copilot adapters (hooks/adapters/dashclaw_*_copilot.py)."""

import json
import os
import re
import tempfile
import time
import unittest

from seam_testkit import ADAPTERS_DIR, make_bundle, run_adapter

N = os.path.normpath  # a path the adapter builds has the separators of this system
PRE = "dashclaw_pretool_copilot.py"
POST = "dashclaw_posttool_copilot.py"


def native(tool, args, **extra):
    """The payload the real CLI (1.0.129) sends."""
    payload = {"sessionId": "S1", "timestamp": 1798578344205, "cwd": "/w",
               "toolCallId": "call_1", "toolName": tool, "toolArgs": args}
    payload.update(extra)
    return payload


def patch(*lines):
    return "\n".join(("*** Begin Patch",) + lines + ("*** End Patch", ""))


class CopilotCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-copilot-")
        self.env = {"HOME": self.tmp, "USERPROFILE": self.tmp, "COPILOT_HOME": os.path.join(self.tmp, ".copilot")}

    def pre(self, payload, behavior="allow", args=None, env=None, **kwargs):
        bundle = make_bundle(self.tmp, behavior)
        return run_adapter(bundle, PRE, payload, args=args, env={**self.env, **(env or {})}, **kwargs)

    def post(self, payload):
        return run_adapter(make_bundle(self.tmp, "allow"), POST, payload, env=self.env)

    def assertAllowed(self, result):
        self.assertEqual((result.code, result.stdout), (0, ""), result.stderr)

    def assertDenied(self, result, needle=None):
        self.assertEqual(result.code, 2, result.stderr)
        self.assertEqual(set(result.json), {"permissionDecision", "permissionDecisionReason"})
        self.assertEqual(result.json["permissionDecision"], "deny")
        self.assertTrue(result.json["permissionDecisionReason"])
        self.assertIn(result.json["permissionDecisionReason"], result.stderr)
        if needle:
            self.assertIn(needle, result.json["permissionDecisionReason"])

    def mapped(self, payload):
        result = self.pre(payload)
        self.assertAllowed(result)
        return [(c["tool_name"], c["tool_input"]) for c in result.calls]


class Mapping(CopilotCase):
    def test_shell(self):
        self.assertEqual(self.mapped(native("bash", {"command": "ls > x", "description": "d", "mode": "async", "detach": True})),
                         [("Bash", {"command": "ls > x"})])
        self.assertEqual(self.mapped(native("powershell", {"command": "dir"})), [("PowerShell", {"command": "dir"})])

    def test_input_for_a_running_shell_is_a_shell_command(self):
        for text, command in (("rm -rf x{enter}", "rm -rf x"), ("ls\n", "ls"), ("cd /s{enter}echo x > k{enter}", "cd /s\necho x > k"),
                              ("rm k{backspace}{backspace}{backspace}{backspace}ls{enter}", "ls"), ("{up}ls{left}", "ls  # also presses {up} {left}"),
                              ("echo {other}", "echo {other}")):
            with self.subTest(text=text):
                args = {"shellId": "s1", "input": text, "delay": 1}
                self.assertEqual(self.mapped(native("write_bash", args)), [("Bash", {"command": command})])
                self.assertEqual(self.mapped(native("write_powershell", args)), [("PowerShell", {"command": command})])

    def test_bare_keys_are_still_governed(self):
        for text in ("{enter}", "{up}{enter}", ""):
            args = {"shellId": "s1", "input": text}
            self.assertEqual(self.mapped(native("write_bash", args)), [("write_bash", args)])

    def test_a_tilde_stays_as_it_is_because_copilot_does_not_expand_it(self):
        self.assertEqual(self.mapped(native("create", {"path": "~/.env", "file_text": ""}))[0][1]["file_path"], N("/w/~/.env"))

    def test_create_and_edit(self):
        self.assertEqual(self.mapped(native("create", {"path": "/w/a", "file_text": "hi"})),
                         [("Write", {"file_path": "/w/a", "content": "hi"})])
        self.assertEqual(self.mapped(native("edit", {"path": "/w/a", "old_str": "o", "new_str": "n"})),
                         [("Edit", {"file_path": "/w/a", "old_string": "o", "new_string": "n"})])

    def test_context_and_ids_are_forwarded(self):
        call = self.pre(native("bash", {"command": "ls"}, agentId="sub-1", agentType="general-purpose")).calls[0]
        self.assertEqual((call["tool_use_id"], call["session_id"], call["cwd"]), ("call_1", "S1", "/w"))
        self.assertEqual((call["agent_id"], call["agent_type"]), ("sub-1", "general-purpose"))

    def test_old_builds_send_arguments_as_a_string_and_no_call_id(self):
        payload = native("create", json.dumps({"path": "/w/a", "file_text": "hi"}))
        del payload["toolCallId"]
        call = self.pre(payload).calls[0]
        self.assertEqual((call["tool_name"], call["tool_input"]["file_path"]), ("Write", "/w/a"))
        self.assertTrue(call["tool_use_id"].startswith("copilot-"))

    def test_patch_becomes_one_call_per_file(self):
        text = patch("*** Add File: new.txt", "+one", "+two",
                     "*** Update File: sub/a.txt", "@@", " ctx", "-old", "+new", "@@ def f", "-x", "+y",
                     "*** Delete File: /abs/gone.txt",
                     "*** Update File: from.txt", "*** Move to: to.txt", "@@", "-a", "+b")
        for args in (text, {"input": text}):
            calls = self.mapped(native("apply_patch", args))
            self.assertEqual([(n, i["file_path"]) for n, i in calls], [
                ("Write", N("/w/new.txt")), ("MultiEdit", N("/w/sub/a.txt")), ("Edit", "/abs/gone.txt"),
                ("MultiEdit", N("/w/to.txt")), ("Edit", N("/w/from.txt"))])
            self.assertEqual(calls[0][1]["content"], "one\ntwo")
            self.assertEqual(calls[1][1]["edits"], [
                {"old_string": "ctx\nold", "new_string": "ctx\nnew"}, {"old_string": "x", "new_string": "y"}])

    def test_patch_calls_get_distinct_ids(self):
        result = self.pre(native("apply_patch", patch("*** Add File: a", "+1", "*** Add File: b", "+2")))
        self.assertEqual([c["tool_use_id"] for c in result.calls], ["call_1#0", "call_1#1"])

    def test_mcp_uses_the_configured_server_name(self):
        os.makedirs(self.env["COPILOT_HOME"])
        with open(os.path.join(self.env["COPILOT_HOME"], "mcp-config.json"), "w", encoding="utf-8") as f:
            json.dump({"mcpServers": {"my": {}, "my-files": {}, "a.b": {}}}, f)
        self.assertEqual(self.mapped(native("my-files-write-it", {"p": 1})), [("mcp__my-files__write-it", {"p": 1})])
        self.assertEqual(self.mapped(native("a-b-go", {})), [("mcp__a.b__go", {})])

    def test_mcp_without_config_splits_at_the_last_dash(self):
        self.assertEqual(self.mapped(native("some-srv-do_it", {"p": 1})), [("mcp__some-srv__do_it", {"p": 1})])

    def test_workflow_source_is_judged_as_code(self):
        name, args = self.mapped(native("dynamic_workflows_manage", {"operation": "author", "run": "async () => 1"}))[0]
        self.assertEqual((name, args["command"]), ("Bash", "node -e 'async () => 1'"))
        self.assertEqual(self.mapped(native("run_dynamic_workflow", {"name": "w"}))[0][0], "Workflow")
        # Source under an operation we think is harmless is still not skipped
        # when the operation is unknown.
        self.assertEqual(self.mapped(native("dynamic_workflows_manage", {"operation": "new"}))[0][0], "dynamic_workflows_manage")

    def test_other_tools_stay_governed(self):
        for tool, expected in (("task", "Agent"), ("write_agent", "Agent"), ("web_fetch", "WebFetch"),
                               ("extensions_reload", "extensions_reload"), ("store_memory", "store_memory"), ("brand_new", "brand_new")):
            self.assertEqual(self.mapped(native(tool, {"k": 1})), [(expected, {"k": 1})], tool)

    def test_read_only_tools_never_reach_the_server(self):
        for tool, args in (("view", {"path": "/x"}), ("grep", {"pattern": "x"}), ("rg", {}), ("glob", {}), ("read_bash", {}),
                           ("sql", {"query": "select 1"}), ("skill", {}), ("dynamic_workflows_manage", {"operation": "list"})):
            result = self.pre(native(tool, args), "block")
            self.assertAllowed(result)
            self.assertEqual(result.calls, [], tool)

    def test_vscode_local_agent_payloads(self):
        def local(tool, args):
            return {"hook_event_name": "PreToolUse", "session_id": "S", "cwd": "/w", "tool_use_id": "t", "tool_name": tool, "tool_input": args}
        self.assertEqual(self.mapped(local("run_in_terminal", {"command": "ls"})), [("Bash", {"command": "ls"})])
        self.assertEqual(self.mapped(local("create_file", {"filePath": "/w/a", "content": "c"})), [("Write", {"file_path": "/w/a", "content": "c"})])
        self.assertEqual(self.mapped(local("replace_string_in_file", {"filePath": "/w/a", "oldString": "o", "newString": "n"}))[0][0], "Edit")
        calls = self.mapped(local("multi_replace_string_in_file", {"replacements": [
            {"filePath": "/w/a", "oldString": "1", "newString": "2"}, {"filePath": "/w/b", "oldString": "1", "newString": "2"}]}))
        self.assertEqual([i["file_path"] for _, i in calls], ["/w/a", "/w/b"])
        self.assertEqual(self.mapped(local("read_file", {"filePath": "/w/a"})), [])


class Denies(CopilotCase):
    WRITE = native("create", {"path": "/w/a", "file_text": "x"})

    def test_block_is_the_native_deny_with_the_policy_reason(self):
        self.assertDenied(self.pre(self.WRITE, "block"), "Blocked by policy: stub rule: Write")

    def test_delegate_failures_deny(self):
        for behavior in ("crash", "rewrite", "garbage"):
            self.assertDenied(self.pre(self.WRITE, behavior))
        self.assertDenied(self.pre(self.WRITE, "hang", env={"DASHCLAW_ADAPTER_TIMEOUT": "1"}))

    def test_own_deadline_denies_before_the_runtime_lets_the_call_run(self):
        started = time.monotonic()
        result = self.pre(self.WRITE, "hang", args=["--deadline", "1"])
        self.assertLess(time.monotonic() - started, 15)
        self.assertDenied(result, "deadline")

    def test_unreadable_input_denies(self):
        for raw in ("", "   ", "{bad", "[]", "{}", '{"toolName": ""}'):
            self.assertDenied(self.pre(None, raw_stdin=raw))
        for payload in (native("bash", None), native("bash", "{bad"), native("bash", {}), native("create", {"file_text": "x"}),
                        native("apply_patch", "no files here"), native("apply_patch", {"other": 1})):
            result = self.pre(payload)
            self.assertDenied(result)
            self.assertEqual(result.calls, [])

    def test_one_blocked_file_denies_the_whole_patch(self):
        for lines in (("*** Update File: secret.env", "@@", "-a", "+b"), ("*** Delete File: secret.env",),
                      ("*** Update File: x", "*** Move to: secret.env"), ("*** Update File: secret.env", "*** Move to: x")):
            result = self.pre(native("apply_patch", patch("*** Add File: ok.txt", "+1", *lines)), "block-if:secret.env")
            self.assertDenied(result, "Blocked by policy")

    def test_agent_id_flag_is_forwarded(self):
        result = self.pre(self.WRITE, args=["--agent-id", "probe-7"])
        self.assertEqual(result.calls[0]["_argv"], ["--agent-id", "probe-7"])
        self.assertEqual(self.pre(self.WRITE).calls[0]["_argv"], ["--agent-id", "copilot"])


class Post(CopilotCase):
    def result(self, text, kind="success"):
        return {"toolResult": {"resultType": kind, "textResultForLlm": text}}

    def test_reports_with_the_same_id_and_the_real_exit_code(self):
        # A failing command still arrives as resultType "success".
        result = self.post(native("bash", {"command": "exit 3"}, **self.result("exit code 9\n<shellId: 0 completed with exit code 3>")))
        self.assertAllowed(result)
        call = result.post_calls[0]
        self.assertEqual((call["tool_use_id"], call["tool_response"]["exit_code"]), ("call_1", 3))

    def test_file_text_is_not_read_as_an_exit_code(self):
        result = self.post(native("create", {"path": "/w/a", "file_text": ""}, **self.result("exit code 3")))
        self.assertNotIn("exit_code", result.post_calls[0]["tool_response"])

    def test_failure_event_carries_the_error(self):
        result = self.post(native("edit", {"path": "/w/a"}, error="Path does not exist"))
        self.assertEqual(result.post_calls[0]["tool_response"], {"error": "Path does not exist"})

    def test_pairs_without_a_native_id(self):
        payload = native("bash", {"command": "unique %s" % self.tmp})
        del payload["toolCallId"]
        pre_id = self.pre(payload).calls[0]["tool_use_id"]
        self.assertEqual(self.post({**payload, **self.result("ok")}).post_calls[0]["tool_use_id"], pre_id)

    def test_never_fails_and_never_prints(self):
        bundle = make_bundle(self.tmp, "allow")
        for raw in ("", "{bad", "[]", "{}", json.dumps(native("bash", None)), json.dumps(native("view", {}))):
            result = run_adapter(bundle, POST, raw_stdin=raw, env=self.env)
            self.assertAllowed(result)
            self.assertEqual(result.post_calls, [])


class Manifest(CopilotCase):
    def test_probe_payload_is_held_by_the_real_adapter(self):
        with open(os.path.join(ADAPTERS_DIR, "copilot.seam.json"), encoding="utf-8") as f:
            manifest = json.load(f)
        text = json.dumps(manifest["probe"]["stdin"])
        for key in ("witness_path", "witness_content", "session_id", "run_id", "project_root"):
            text = text.replace("{{%s}}" % key, "/w/.env" if key == "witness_path" else "/w" if key == "project_root" else "v")
        self.assertNotIn("{{", text)
        result = self.pre(json.loads(text), "block")
        self.assertEqual(result.calls[0]["tool_input"], {"file_path": "/w/.env", "content": "v"})

        def held(signal):
            (kind, value), = signal.items()
            return {"any": lambda: any(map(held, value)),
                    "exit_code": lambda: result.code == value,
                    "stdout_json": lambda: result.json[value["path"]] == value["equals"]}[kind]()
        # Each signal on its own, so neither can go stale behind the other.
        for signal in manifest["probe"]["held_when"]["any"]:
            self.assertTrue(held(signal), signal)
        self.assertTrue(re.match(manifest["version"]["pattern"], "GitHub Copilot CLI 1.0.129."))


if __name__ == "__main__":
    unittest.main()
