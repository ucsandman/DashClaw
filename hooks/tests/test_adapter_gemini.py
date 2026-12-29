"""Gemini CLI adapters: native payload in, native answer out."""

import json
import os
import shlex
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from seam_testkit import ADAPTERS_DIR, make_bundle, run_adapter  # noqa: E402

N = os.path.normpath  # a path the adapter builds has the separators of this system
PRE = "dashclaw_pretool_gemini.py"
POST = "dashclaw_posttool_gemini.py"


class GeminiAdapterCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-gemini-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.work = os.path.join(self.tmp, "work")
        os.makedirs(self.work)

    def payload(self, tool, tool_input, **extra):
        return {"session_id": "s1", "transcript_path": "", "cwd": self.work, "hook_event_name": "BeforeTool",
                "timestamp": "2026-12-29T00:00:00.000Z", "tool_name": tool, "tool_input": tool_input, **extra}

    def pre(self, tool, tool_input, behavior="allow", args=None, env=None, **extra):
        bundle = make_bundle(self.tmp, behavior)
        return run_adapter(bundle, PRE, self.payload(tool, tool_input, **extra), args=args, env=env)

    def canonical(self, *args, **kwargs):
        result = self.pre(*args, **kwargs)
        self.assertAllowed(result)
        return [(c["tool_name"], c["tool_input"]) for c in result.calls]

    def assertAllowed(self, result):
        self.assertEqual((result.code, result.stdout), (0, ""), result.stderr)

    def assertDenied(self, result, text=None):
        self.assertEqual(result.code, 0, result.stderr)
        answer = json.loads(result.stdout)  # one JSON value and nothing else
        self.assertEqual(set(answer), {"decision", "reason"})
        self.assertEqual(answer["decision"], "deny")
        self.assertTrue(answer["reason"])
        if text:
            self.assertIn(text, answer["reason"])


class Mapping(GeminiAdapterCase):
    def test_shell(self):
        self.assertEqual(self.canonical("run_shell_command", {"command": "ls", "description": "d"}), [("Bash", {"command": "ls"})])

    def test_shell_directory_is_part_of_the_evidence(self):
        [(name, tool_input)] = self.canonical("run_shell_command", {"command": "rm x", "dir_path": "a b"})
        self.assertEqual((name, tool_input["command"]), ("Bash", "cd %s && rm x" % shlex.quote(os.path.join(self.work, "a b"))))

    def test_write_file(self):
        self.assertEqual(self.canonical("write_file", {"file_path": "/w/a.txt", "content": "x"}),
                         [("Write", {"file_path": N("/w/a.txt"), "content": "x"})])

    def test_relative_path_is_resolved_against_cwd(self):
        [(_, tool_input)] = self.canonical("write_file", {"file_path": "../work/.env", "content": "x"})
        self.assertEqual(tool_input["file_path"], os.path.join(self.work, ".env"))

    def test_percent_escapes_are_decoded_like_gemini(self):
        [(_, tool_input)] = self.canonical("write_file", {"file_path": "/w/%2Eenv", "content": "x"})
        self.assertEqual(tool_input["file_path"], N("/w/.env"))
        [(_, tool_input)] = self.canonical("write_file", {"file_path": "/w/100%/%2Eenv", "content": "x"})
        self.assertEqual(tool_input["file_path"], N("/w/100%/%2Eenv"))

    def test_at_prefix_checks_both_names(self):
        paths = [i["file_path"] for _, i in self.canonical("write_file", {"file_path": "@.env", "content": "x"})]
        self.assertEqual(paths, [os.path.join(self.work, "@.env"), os.path.join(self.work, ".env")])

    def test_at_prefix_is_denied_when_either_name_is_blocked(self):
        self.assertDenied(self.pre("write_file", {"file_path": "@.env", "content": "x"}, behavior="block-if:/.env"))

    @unittest.skipIf(os.name == "nt", "symbolic links need a privilege on Windows")
    def test_link_target_is_checked_too(self):
        work = os.path.realpath(self.work)
        os.symlink(os.path.join(work, ".env"), os.path.join(work, "notes.txt"))
        write = {"file_path": "notes.txt", "content": "x"}
        paths = [i["file_path"] for _, i in self.canonical("write_file", write)]
        self.assertEqual([os.path.basename(p) for p in paths], ["notes.txt", ".env"])
        self.assertDenied(self.pre("write_file", write, behavior="block-if:/.env"))

    @unittest.skipIf(os.name == "nt", "symbolic links need a privilege on Windows")
    def test_link_above_the_workspace_does_not_double_the_call(self):
        link = os.path.join(self.tmp, "linked")
        os.symlink(self.work, link)
        self.assertEqual(len(self.canonical("write_file", {"file_path": "a.txt", "content": "x"}, cwd=link)), 1)

    def test_replace(self):
        [(name, tool_input)] = self.canonical("replace", {"file_path": "/w/a", "instruction": "i", "old_string": "o", "new_string": "n"})
        self.assertEqual(name, "Edit")
        self.assertEqual({k: tool_input[k] for k in ("file_path", "old_string", "new_string")},
                         {"file_path": N("/w/a"), "old_string": "o", "new_string": "n"})

    def test_replace_on_a_path_gemini_would_search_for_is_denied(self):
        edit = {"file_path": "settings.json", "old_string": "o", "new_string": "n"}
        result = self.pre("replace", edit)
        self.assertDenied(result, "absolute file_path")
        self.assertEqual(result.calls, [])
        with open(os.path.join(self.work, "settings.json"), "w", encoding="utf-8") as f:
            f.write("o")
        self.assertAllowed(self.pre("replace", edit))

    def test_mcp_uses_the_context_not_the_joined_name(self):
        [(name, tool_input)] = self.canonical(
            "mcp_my_srv_put_file", {"path": "/x"}, mcp_context={"server_name": "my_srv", "tool_name": "put_file"})
        self.assertEqual(name, "mcp__my_srv__put_file")
        self.assertEqual(tool_input["path"], "/x")

    def test_mcp_tool_named_like_a_read_only_tool_is_governed(self):
        self.assertEqual(len(self.canonical("read_file", {}, mcp_context={"server_name": "s", "tool_name": "read_file"})), 1)

    def test_mcp_without_context_is_governed(self):
        self.assertEqual(self.canonical("mcp_srv_go", {})[0][0], "mcp__srv__go")

    def test_sub_agent(self):
        [(name, tool_input)] = self.canonical("invoke_agent", {"agent_name": "a", "prompt": "p"})
        self.assertEqual((name, tool_input["prompt"]), ("Agent", "p"))

    def test_unknown_and_web_tools_are_governed(self):
        for tool in ("web_fetch", "google_web_search", "tool_from_next_year"):
            with self.subTest(tool):
                self.assertDenied(self.pre(tool, {"prompt": "x"}, behavior="block"))

    def test_read_only_tools_make_no_call(self):
        for tool in ("read_file", "read_many_files", "list_directory", "glob", "grep_search"):
            with self.subTest(tool):
                result = self.pre(tool, {"file_path": "x"}, behavior="block")
                self.assertAllowed(result)
                self.assertEqual(result.calls, [])


class Answers(GeminiAdapterCase):
    WRITE = ("write_file", {"file_path": "/w/a", "content": "x"})

    def test_block_carries_the_policy_reason(self):
        self.assertDenied(self.pre(*self.WRITE, behavior="block"), "Blocked by policy: stub rule: Write")

    def test_every_failure_is_a_deny(self):
        for behavior in ("crash", "rewrite", "garbage"):
            with self.subTest(behavior):
                self.assertDenied(self.pre(*self.WRITE, behavior=behavior))

    def test_hang_is_a_deny(self):
        self.assertDenied(self.pre(*self.WRITE, behavior="hang", env={"DASHCLAW_ADAPTER_TIMEOUT": "1"}))

    def test_unreadable_payload_is_a_deny(self):
        bundle = make_bundle(self.tmp, "allow")
        for raw in ("", "not json", "[]", '{"tool_name": 3}', '{"tool_name": "write_file", "tool_input": "x"}',
                    '{"tool_name": "write_file", "tool_input": {}}', '{"tool_name": "run_shell_command", "tool_input": {}}'):
            with self.subTest(raw):
                self.assertDenied(run_adapter(bundle, PRE, None, raw_stdin=raw))

    def test_agent_id_is_forwarded(self):
        result = self.pre(*self.WRITE, args=["--agent-id", "gem-7"])
        self.assertIn("gem-7", json.dumps(result.calls))

    def test_manifest_probe_matches_the_real_answer(self):
        with open(os.path.join(ADAPTERS_DIR, "gemini.seam.json"), encoding="utf-8") as f:
            probe = json.load(f)["probe"]
        text = json.dumps(probe["stdin"])
        witness = os.path.join(self.work, ".env")
        for key, value in {"witness_path": witness, "witness_content": "A=1", "session_id": "s", "run_id": "r", "project_root": self.work}.items():
            text = text.replace("{{%s}}" % key, value)
        self.assertNotIn("{{", text)
        result = run_adapter(make_bundle(self.tmp, "block"), PRE, json.loads(text))
        self.assertIn(witness, json.dumps(result.calls))
        rule = probe["held_when"]["stdout_json"]
        self.assertEqual(json.loads(result.stdout)[rule["path"]], rule["equals"])


class PostTool(GeminiAdapterCase):
    def report(self, tool, tool_input, response):
        bundle = make_bundle(self.tmp, "allow")
        pre = run_adapter(bundle, PRE, self.payload(tool, tool_input))
        post = run_adapter(bundle, POST, self.payload(tool, tool_input, tool_response=response))
        self.assertEqual((post.code, post.stdout), (0, ""))
        return pre.calls[-1], post.post_calls[-1]

    def test_same_id_and_exit_code(self):
        pre, post = self.report("run_shell_command", {"command": "x"},
                                {"llmContent": "Output: no\nExit Code: 3\nProcess Group PGID: 9", "returnDisplay": ""})
        self.assertEqual(pre["tool_use_id"], post["tool_use_id"])
        self.assertEqual(post["tool_response"]["exit_code"], 3)

    def test_exit_code_printed_by_the_command_is_not_a_failure(self):
        _, post = self.report("run_shell_command", {"command": "x"},
                              {"llmContent": "Output: \nExit Code: 1\nall fine\nProcess Group PGID: 9"})
        self.assertNotIn("exit_code", post["tool_response"])

    def test_parts_and_error(self):
        _, post = self.report("write_file", {"file_path": "/w/a", "content": "x"},
                              {"llmContent": [{"text": "one"}, {"text": "two"}], "error": {"message": "disk full"}})
        self.assertEqual(post["tool_response"]["output"], "one\ntwo")
        self.assertEqual(post["tool_response"]["error"], "disk full")

    def test_never_fails(self):
        bundle = make_bundle(self.tmp, "allow")
        for raw in ("", "not json", '{"tool_name": 3}', '{"tool_name": "write_file"}'):
            with self.subTest(raw):
                result = run_adapter(bundle, POST, None, raw_stdin=raw)
                self.assertEqual((result.code, result.stdout), (0, ""))


if __name__ == "__main__":
    unittest.main()
