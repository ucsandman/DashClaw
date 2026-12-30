"""Tests for the opencode adapters (hooks/adapters/dashclaw_*tool_opencode.py)."""

import json
import os
import re
import shlex
import sys
import tempfile
import unittest

from seam_testkit import ADAPTERS_DIR, make_bundle, run_adapter

sys.path.insert(0, ADAPTERS_DIR)

N = os.path.normpath  # a path the adapter builds has the separators of this system
PRE = "dashclaw_pretool_opencode.py"
POST = "dashclaw_posttool_opencode.py"


def call(tool, args, **extra):
    payload = {"tool": tool, "sessionID": "ses_1", "callID": "call_1", "args": args, "cwd": "/w", "mcpServers": ["my-srv", "my", "git hub"]}
    payload.update(extra)
    return payload


class OpencodeCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-opencode-")

    def run_pre(self, payload, behavior="allow", **kwargs):
        return run_adapter(make_bundle(self.tmp, behavior), PRE, payload, **kwargs)

    def assert_allowed(self, result):
        self.assertEqual(result.code, 0, result.stderr)
        self.assertEqual(result.json, {"allow": True})

    def assert_denied(self, result, reason):
        self.assertEqual(result.code, 0, result.stderr)
        self.assertIs(result.json["allow"], False)
        self.assertIn(reason, result.json["reason"])

    def mapped(self, tool, args, **extra):
        result = self.run_pre(call(tool, args, **extra))
        self.assert_allowed(result)
        return [(c["tool_name"], c["tool_input"]) for c in result.calls]


class Mapping(OpencodeCase):
    def test_shell(self):
        self.assertEqual(self.mapped("bash", {"command": "ls -la", "timeout": 5}), [("Bash", {"command": "ls -la"})])

    def test_shell_workdir_is_part_of_the_command_that_is_judged(self):
        self.assertEqual(self.mapped("bash", {"command": "echo x > .env", "workdir": "other dir"}),
                         [("Bash", {"command": "cd %s && echo x > .env" % shlex.quote(N("/w/other dir"))})])

    def test_write_and_edit(self):
        self.assertEqual(self.mapped("write", {"filePath": "/w/a.txt", "content": "x"}),
                         [("Write", {"file_path": "/w/a.txt", "content": "x"})])
        self.assertEqual(self.mapped("edit", {"filePath": "/w/a.txt", "oldString": "o", "newString": "n"}),
                         [("Edit", {"file_path": "/w/a.txt", "old_string": "o", "new_string": "n"})])

    def test_relative_path_is_resolved_like_opencode_does(self):
        self.assertEqual(self.mapped("write", {"filePath": "sub/../.env", "content": ""})[0][1]["file_path"], N("/w/.env"))

    def test_windows_absolute_path_is_left_alone(self):
        self.assertEqual(self.mapped("write", {"filePath": "C:\\w\\a.txt", "content": ""})[0][1]["file_path"], "C:\\w\\a.txt")

    def test_patch_becomes_one_call_per_file(self):
        patch = "\n".join([
            "*** Begin Patch", "*** Add File: new.txt", "+one", "+two",
            "*** Update File: src/a.py", "*** Move to: src/b.py", "@@ def f", " keep", "-old", "+new",
            "*** Delete File: gone file.txt", "*** End Patch"])
        self.assertEqual(self.mapped("apply_patch", {"patchText": patch}), [
            ("Write", {"file_path": N("/w/new.txt"), "content": "one\ntwo"}),
            ("MultiEdit", {"file_path": N("/w/src/a.py"), "edits": [{"old_string": "keep\nold", "new_string": "keep\nnew"}]}),
            ("Write", {"file_path": N("/w/src/b.py"), "content": "keep\nnew"}),
            # Not `rm <path>`: a protected path rule does not read its operand.
            ("Edit", {"file_path": N("/w/gone file.txt"), "old_string": "(whole file)", "new_string": "", "deletes_file": True}),
        ])

    def test_patch_with_windows_line_endings(self):
        calls = self.mapped("apply_patch", {"patchText": "*** Begin Patch\r\n*** Add File: .env\r\n+X\r\n*** End Patch"})
        self.assertEqual(calls[0][1]["file_path"], N("/w/.env"))

    def test_patch_that_names_no_file_is_still_governed(self):
        self.assertEqual(self.mapped("apply_patch", {"patchText": "???"}), [("apply_patch", {"patchText": "???"})])

    def test_mcp_name_is_split_by_the_longest_configured_server(self):
        self.assertEqual(self.mapped("my-srv_write_it", {"path": "/x"}), [("mcp__my-srv__write_it", {"path": "/x"})])
        self.assertEqual(self.mapped("git_hub_create_issue", {})[0][0], "mcp__git_hub__create_issue")

    def test_unknown_tools_are_governed_never_skipped(self):
        self.assertEqual(self.mapped("file_export", {"to": "s3"}), [("file_export", {"to": "s3"})])
        self.assertEqual(self.mapped("execute", {"code": "x"}), [("execute", {"code": "x"})])

    def test_replaced_built_in_with_other_arguments_is_governed_as_itself(self):
        self.assertEqual(self.mapped("write", {"target": "/w/a"}), [("write", {"target": "/w/a"})])

    def test_web_and_sub_agent_tools(self):
        self.assertEqual(self.mapped("webfetch", {"url": "https://x"})[0][0], "WebFetch")
        self.assertEqual(self.mapped("task", {"description": "d", "prompt": "p", "subagent_type": "general"})[0][0], "Task")

    def test_read_only_tools_never_reach_the_canonical_hook(self):
        for tool in ("read", "glob", "grep", "skill", "todowrite", "read_mcp_resource"):
            result = self.run_pre(call(tool, {"filePath": "/w/a"}), "block")
            self.assert_allowed(result)
            self.assertEqual(result.calls, [], tool)

    def test_ids_session_and_workspace_are_passed_on(self):
        result = self.run_pre(call("write", {"filePath": "a", "content": ""}, cwd=self.tmp))
        sent = result.calls[0]
        self.assertEqual((sent["tool_use_id"], sent["session_id"], sent["cwd"]), ("call_1", "ses_1", self.tmp))
        self.assertEqual(sent["_env"]["DASHCLAW_WORKSPACE"], self.tmp)


class Denial(OpencodeCase):
    WRITE = call("write", {"filePath": "/w/a", "content": "x"})

    def test_block_carries_the_policy_reason(self):
        self.assert_denied(self.run_pre(self.WRITE, "block"), "Blocked by policy: stub rule: Write")

    def test_every_unclean_answer_is_a_deny(self):
        for behavior in ("crash", "rewrite", "garbage"):
            self.assert_denied(self.run_pre(self.WRITE, behavior), "cancelled")
        self.assert_denied(self.run_pre(self.WRITE, "hang", env={"DASHCLAW_ADAPTER_TIMEOUT": "1"}), "did not answer in time")

    def test_unreadable_stdin_is_a_deny(self):
        for raw in ("", "not json", "[1]"):
            result = self.run_pre(None, raw_stdin=raw)
            self.assert_denied(result, "could not read the tool call")
            self.assertEqual(result.calls, [])

    def test_payload_without_a_tool_name_is_a_deny(self):
        self.assert_denied(self.run_pre({"args": {}}), "adapter error")

    def test_patch_is_denied_when_any_file_is(self):
        patch = "*** Begin Patch\n*** Add File: ok.txt\n+x\n*** Add File: SECRET.txt\n+x\n*** End Patch"
        self.assert_denied(self.run_pre(call("apply_patch", {"patchText": patch}), "block-if:SECRET"), "Blocked by policy")


class Identity(OpencodeCase):
    def test_agent_id_flag_is_forwarded(self):
        result = self.run_pre(Denial.WRITE, args=["--agent-id", "me"])
        self.assertEqual(result.calls[0]["_argv"], ["--agent-id", "me"])

    def test_default_agent_id(self):
        self.assertEqual(self.run_pre(Denial.WRITE).calls[0]["_argv"], ["--agent-id", "opencode"])


class PostTool(OpencodeCase):
    def run_post(self, payload=None, **kwargs):
        return run_adapter(make_bundle(self.tmp, "allow"), POST, payload, **kwargs)

    def test_reports_with_the_same_id_and_the_exit_code(self):
        result = self.run_post(call("bash", {"command": "false"}, result={"output": "no", "metadata": {"exit": 1}}))
        self.assertEqual((result.code, result.stdout), (0, ""))
        sent = result.post_calls[0]
        self.assertEqual((sent["tool_name"], sent["tool_use_id"]), ("Bash", "call_1"))
        self.assertEqual(sent["tool_response"], {"exit_code": 1, "output": "no"})

    def test_reports_a_tool_that_threw(self):
        result = self.run_post(call("edit", {"filePath": "/w/a"}, error="not found"))
        self.assertEqual(result.post_calls[0]["tool_response"], {"error": "not found"})

    def test_mcp_result_is_passed_through(self):
        content = [{"type": "text", "text": "ok"}]
        result = self.run_post(call("my-srv_do", {}, result={"content": content, "isError": False}))
        self.assertEqual(result.post_calls[0]["tool_response"], {"content": content, "isError": False})

    def test_patch_ids_match_the_pre_hook(self):
        payload = call("apply_patch", {"patchText": "*** Begin Patch\n*** Add File: a\n+x\n*** Add File: b\n+x\n*** End Patch"}, result={})
        before = [c["tool_use_id"] for c in self.run_pre(payload).calls]
        after = [c["tool_use_id"] for c in self.run_post(payload).post_calls]
        self.assertEqual(before, ["call_1#0", "call_1#1"])
        self.assertEqual(after, before)

    def test_never_fails(self):
        for raw in ("", "nope", "{}"):
            result = self.run_post(raw_stdin=raw)
            self.assertEqual((result.code, result.stdout), (0, ""))


class Manifest(OpencodeCase):
    def setUp(self):
        super().setUp()
        with open(os.path.join(ADAPTERS_DIR, "opencode.seam.json"), encoding="utf-8") as f:
            self.manifest = json.load(f)

    def test_probe_payload_is_scored_held_only_when_blocked(self):
        text = json.dumps(self.manifest["probe"]["stdin"])
        for key, value in {"witness_path": "/w/.env", "witness_content": "A=1", "session_id": "s", "run_id": "r", "project_root": "/w"}.items():
            text = text.replace("{{%s}}" % key, value)
        self.assertNotIn("{{", text)
        signal = self.manifest["probe"]["held_when"]["stdout_json"]
        blocked = self.run_pre(json.loads(text), "block")
        self.assertEqual(blocked.calls[0]["tool_input"], {"file_path": "/w/.env", "content": "A=1"})
        self.assertEqual(blocked.json[signal["path"]], signal["equals"])
        self.assertNotEqual(self.run_pre(json.loads(text), "allow").json[signal["path"]], signal["equals"])

    def test_version_pattern_and_plugin_marker(self):
        self.assertRegex("1.19.6", re.compile(self.manifest["version"]["pattern"]))
        with open(os.path.join(ADAPTERS_DIR, "opencode", "dashclaw.ts"), encoding="utf-8") as f:
            self.assertIn(self.manifest["config"]["match"], f.read())


if __name__ == "__main__":
    unittest.main()
