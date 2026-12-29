"""Tests for the Amp adapters (hooks/adapters/dashclaw_*tool_amp.py, amp.seam.json, amp/dashclaw.ts)."""

import json
import os
import re
import sys
import tempfile
import unittest

from seam_testkit import make_bundle, run_adapter

HOOKS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(HOOKS, "adapters"))
import dashclaw_posttool_amp as post  # noqa: E402

PRE = "dashclaw_pretool_amp.py"
POST = "dashclaw_posttool_amp.py"
ROOT = "/work/project"
N = os.path.normpath  # a path the adapter builds has the separators of this system
PATCH = """*** Begin Patch
*** Add File: new.txt
+one
+two
*** Update File: src/a.py
*** Move to: src/b.py
@@
 keep
-old1
+new1
@@ def f
-old2
+new2
*** Delete File: /abs/gone.txt
*** End Patch"""


def event(tool, args, **extra):
    return {"thread": {"id": "T-1"}, "toolUseID": "TU-1", "tool": tool, "input": args, "workspace_root": ROOT, **extra}


class AmpCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="amp-adapter-")
        self.addCleanup(tmp.cleanup)
        self.bundle = make_bundle(tmp.name)

    def pre(self, payload, behavior="allow", **kw):
        env = {"SEAM_STUB_BEHAVIOR": behavior, **kw.pop("env", {})}
        return run_adapter(self.bundle, PRE, payload, env=env, **kw)

    def assertDenied(self, result):
        self.assertEqual(result.code, 2, result.stderr)
        self.assertEqual(result.json["decision"], "deny")
        self.assertTrue(result.json["reason"])


class Mapping(AmpCase):
    def one(self, tool, args):
        result = self.pre(event(tool, args))
        self.assertEqual((result.code, result.json), (0, {"decision": "allow"}), result.stderr)
        self.assertEqual(len(result.calls), 1)
        call = result.calls[0]
        self.assertEqual((call["session_id"], call["tool_use_id"]), ("T-1", "TU-1"))
        return call["tool_name"], call["tool_input"]

    def test_shell_tools(self):
        for tool, key in (("shell_command", "command"), ("async_shell_command", "command"), ("mac_shell", "command"), ("Bash", "cmd")):
            name, args = self.one(tool, {key: "rm -rf build"})
            self.assertEqual((name, args["command"]), ("Bash", "rm -rf build"), tool)

    def test_create_file(self):
        for tool in ("create_file", "mac_write_file"):
            name, args = self.one(tool, {"path": "/w/a.txt", "content": "x"})
            self.assertEqual((name, args["file_path"], args["content"]), ("Write", "/w/a.txt", "x"))

    def test_edit_file_and_relative_and_uri_paths(self):
        name, args = self.one("edit_file", {"path": "../up.txt", "old_str": "a", "new_str": "b"})
        self.assertEqual((name, args["file_path"], args["old_string"], args["new_string"]), ("Edit", N("/work/up.txt"), "a", "b"))
        _, args = self.one("edit_file", {"path": "file:///w/a%20b.txt", "old_str": "a", "new_str": "b"})
        self.assertEqual(args["file_path"], "/w/a b.txt")

    def test_mcp(self):
        name, args = self.one("mcp__my_demo__send_mail", {"to": "x"})
        self.assertEqual((name, args), ("mcp__my_demo__send_mail", {"to": "x"}))

    def test_downloads_are_writes(self):
        self.assertEqual(self.one("download_thread_file", {"destination": "out.bin"})[1]["file_path"], N("/work/project/out.bin"))
        self.assertEqual(self.one("mac_download", {"local_dir": "/downloads/d"})[1]["file_path"], "/downloads/d")

    def test_web_and_unknown_tools_are_governed(self):
        self.assertEqual(self.one("read_web_page", {"url": "https://example.com"})[0], "WebFetch")
        self.assertEqual(self.one("web_search", {"objective": "q"})[0], "WebSearch")
        self.assertEqual(self.one("manage_amp", {"operation": "list"})[0], "manage_amp")
        self.assertEqual(self.one("tool_from_next_week", {"a": 1})[0], "tool_from_next_week")

    def test_apply_patch_is_one_call_per_touched_file(self):
        result = self.pre(event("apply_patch", {"patchText": PATCH}))
        self.assertEqual(result.json, {"decision": "allow"})
        got = [(c["tool_name"], c["tool_input"]["file_path"]) for c in result.calls]
        self.assertEqual(got, [
            ("Write", N(ROOT + "/new.txt")), ("MultiEdit", N(ROOT + "/src/a.py")),
            ("Write", N(ROOT + "/src/b.py")), ("Edit", "/abs/gone.txt"),
        ])
        self.assertEqual(result.calls[0]["tool_input"]["content"], "one\ntwo")
        self.assertEqual(result.calls[1]["tool_input"]["edits"][0], {"old_string": "keep\nold1", "new_string": "keep\nnew1"})
        self.assertEqual([c["tool_use_id"] for c in result.calls], ["TU-1#%d" % i for i in range(4)])

    def test_one_forbidden_file_denies_the_whole_patch(self):
        self.assertDenied(self.pre(event("apply_patch", {"patchText": PATCH}), "block-if:b.py"))
        self.assertDenied(self.pre(event("apply_patch", {"patchText": PATCH}), "block-if:gone.txt"))

    def test_unreadable_patch_still_reaches_the_server(self):
        self.assertEqual(self.one("apply_patch", {"patchText": "???"})[0], "apply_patch")

    def test_read_only_tools_make_no_call(self):
        for tool in ("Read", "glob", "Grep", "find_thread", "mac_read_file", "shell_command_status", "skill"):
            result = self.pre(event(tool, {"path": "/w"}), "block")
            self.assertEqual((result.code, result.calls, result.json), (0, [], {"decision": "allow"}), tool)


class FailClosed(AmpCase):
    def test_block_is_the_native_deny_with_the_policy_reason(self):
        result = self.pre(event("create_file", {"path": "/w/a", "content": ""}), "block")
        self.assertDenied(result)
        self.assertIn("Blocked by policy: stub rule: Write", result.json["reason"])

    def test_every_hook_fault_denies(self):
        for behavior in ("crash", "rewrite", "garbage"):
            with self.subTest(behavior):
                self.assertDenied(self.pre(event("shell_command", {"command": "ls"}), behavior))
        self.assertDenied(self.pre(event("shell_command", {"command": "ls"}), "hang", env={"DASHCLAW_ADAPTER_TIMEOUT": "1"}))

    def test_unusable_stdin_denies(self):
        for raw in ("", "not json", "[]", "{}", '{"tool": ""}', '{"tool": "shell_command", "input": "text"}'):
            with self.subTest(raw):
                result = self.pre(None, raw_stdin=raw)
                self.assertDenied(result)
                self.assertEqual(result.calls, [])

    def test_agent_id_is_forwarded(self):
        result = self.pre(event("shell_command", {"command": "ls"}), args=["--agent-id", "team-amp"])
        self.assertEqual(result.calls[0]["_argv"], ["--agent-id", "team-amp"])


class PostTool(AmpCase):
    def test_outcome_uses_the_same_call_id_and_exit_code(self):
        payload = event("shell_command", {"command": "ls"}, status="done", output={"output": "x", "exitCode": 3})
        result = run_adapter(self.bundle, POST, payload)
        self.assertEqual((result.code, result.stdout), (0, ""))
        self.assertEqual(result.post_calls[0]["tool_use_id"], "TU-1")
        self.assertEqual(result.post_calls[0]["tool_response"], {"exit_code": 3, "output": "x"})

    def test_a_call_that_did_not_finish_is_not_a_success(self):
        self.assertTrue(post.tool_response(event("x", {}, status="error", error="boom"))["error"])
        self.assertEqual(post.tool_response(event("x", {}, status="cancelled"))["error"], "cancelled")
        refused = "Tool rejected by plugin: other plugin said no"
        self.assertEqual(post.tool_response(event("create_file", {}, status="done", output=refused))["error"], refused)
        printed = post.tool_response(event("shell_command", {}, status="done", output={"output": refused, "exitCode": 0}))
        self.assertNotIn("error", printed)

    def test_bad_input_never_fails(self):
        for raw in ("", "nope", "[]", "{}"):
            self.assertEqual(run_adapter(self.bundle, POST, raw_stdin=raw).code, 0)


class Manifest(AmpCase):
    def setUp(self):
        super().setUp()
        with open(os.path.join(HOOKS, "adapters", "amp.seam.json"), encoding="utf-8") as f:
            self.manifest = json.load(f)

    def test_probe_payload_is_held_by_a_block(self):
        import enforcement_liveness_probe as probe
        self.assertIsNone(probe._seam_manifest_error(self.manifest, "amp"))
        values = {"witness_path": "/w/witness", "witness_content": "c", "session_id": "S", "run_id": "R", "project_root": "/w"}
        stdin = json.loads(re.sub(r"\{\{(\w+)\}\}", lambda m: values[m.group(1)], json.dumps(self.manifest["probe"]["stdin"])))
        result = self.pre(stdin, "block")
        self.assertEqual(result.calls[0]["tool_input"]["file_path"], "/w/witness")
        exit_rule, json_rule = self.manifest["probe"]["held_when"]["all"]
        self.assertEqual(result.code, exit_rule["exit_code"])
        self.assertEqual(result.json[json_rule["stdout_json"]["path"]], json_rule["stdout_json"]["equals"])

    def test_version_pattern_matches_real_output(self):
        for line in ("0.0.1798574443-g31ef3f (released 2026-12-29T20:00:43.000Z, 1h ago)", "0.0.1798574443-g31ef3f"):
            self.assertTrue(re.fullmatch(self.manifest["version"]["pattern"], line))

    def test_the_plugin_template_carries_the_marker_the_probe_looks_for(self):
        with open(os.path.join(HOOKS, "adapters", "amp", "dashclaw.ts"), encoding="utf-8") as f:
            self.assertIn(self.manifest["config"]["match"], f.read())


if __name__ == "__main__":
    unittest.main()
