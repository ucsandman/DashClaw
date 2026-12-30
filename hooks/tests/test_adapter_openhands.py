"""OpenHands adapters: native payload in, native answer out."""

import json
import os
import shlex
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from seam_testkit import ADAPTERS_DIR, fill, make_bundle, on_drive_of, run_adapter  # noqa: E402

PRE = "dashclaw_pretool_openhands.py"
POST = "dashclaw_posttool_openhands.py"


def editor(command, path, **extra):
    return {"command": command, "path": path, "file_text": None, "old_str": None, "new_str": None,
            "insert_line": None, "view_range": None, "kind": "FileEditorAction", **extra}


def terminal(command, **extra):
    return {"command": command, "is_input": False, "timeout": None, "reset": False, "kind": "TerminalAction", **extra}


TASK = {"description": "d", "prompt": "write the marker", "subagent_type": "bash", "resume": None, "max_turns": None, "kind": "TaskAction"}


class OpenHandsAdapterCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-openhands-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.work = os.path.join(os.path.realpath(self.tmp), "work")
        os.makedirs(self.work)
        # Call ids are paired through files in the shared temp directory.
        self.session = os.path.basename(self.tmp)

    def payload(self, tool, tool_input, **extra):
        return {"event_type": "PreToolUse", "tool_name": tool, "tool_input": tool_input, "tool_response": None,
                "message": None, "session_id": self.session, "working_dir": self.work, "metadata": {}, **extra}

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
        # Anything on stdout could overrule exit 2 in OpenHands.
        self.assertEqual((result.code, result.stdout), (2, ""), result.stderr)
        self.assertTrue(result.stderr.strip())
        if text:
            self.assertIn(text, result.stderr)


class Mapping(OpenHandsAdapterCase):
    def test_terminal(self):
        self.assertEqual(self.canonical("terminal", terminal("ls -la")), [("Bash", {"command": "ls -la"})])

    def test_text_typed_into_a_running_program_is_governed(self):
        self.assertEqual(self.canonical("terminal", terminal("y", is_input=True)), [("Bash", {"command": "y"})])

    def test_a_reset_shell_starts_in_the_workspace_again(self):
        self.assertEqual(self.canonical("terminal", terminal("ls", reset=True)), [("Bash", {"command": "cd %s && ls" % shlex.quote(self.work)})])

    def test_read_artifact_saves_a_copy(self):
        [(name, tool_input)] = self.canonical("read_artifact", {"name": "a.bin", "path": "secrets/a"})
        self.assertEqual((name, os.path.normpath(tool_input["file_path"])), ("Write", os.path.join(self.work, "secrets", "a")))
        [(_, tool_input)] = self.canonical("read_artifact", {"name": "a.bin"})
        self.assertEqual(tool_input["file_path"], os.path.join(self.work, ".agent_tmp", "artifacts", "a.bin"))

    def test_empty_command_only_polls(self):
        self.assertEqual(self.canonical("terminal", terminal("")), [])

    def test_create(self):
        self.assertEqual(self.canonical("file_editor", editor("create", "/w/a", file_text="x")),
                         [("Write", {"file_path": on_drive_of(self.work, "/w/a"), "content": "x"})])

    def test_edits(self):
        edits = {
            "str_replace": ({"old_str": "o", "new_str": "n"}, ("o", "n")),
            "insert": ({"insert_line": 1, "new_str": "n"}, ("", "n")),
            "undo_edit": ({}, ("", "")),
        }
        for command, (extra, (old, new)) in edits.items():
            with self.subTest(command):
                self.assertEqual(self.canonical("file_editor", editor(command, "/w/a", **extra)),
                                 [("Edit", {"file_path": on_drive_of(self.work, "/w/a"), "old_string": old, "new_string": new})])

    def test_path_is_normalized(self):
        [(_, tool_input)] = self.canonical("file_editor", editor("create", self.work + "/x/../.env", file_text=""))
        self.assertEqual(tool_input["file_path"], os.path.join(self.work, ".env"))

    @unittest.skipIf(os.name == "nt", "symbolic links need a privilege on Windows")
    def test_link_target_is_checked_too(self):
        link = os.path.join(self.work, "notes.txt")
        os.symlink(os.path.join(self.work, ".env"), link)
        edit = editor("insert", link, insert_line=0, new_str="A=1")
        self.assertEqual([os.path.basename(i["file_path"]) for _, i in self.canonical("file_editor", edit)], ["notes.txt", ".env"])
        self.assertDenied(self.pre("file_editor", edit, behavior="block-if:/.env"))

    @unittest.skipIf(os.name == "nt", "symbolic links need a privilege on Windows")
    def test_dots_after_a_link_are_followed_like_openhands_does(self):
        # <work>/link/../.env is <other>/.env when link points to <other>/sub.
        other = os.path.join(os.path.realpath(self.tmp), "other")
        os.makedirs(os.path.join(other, "sub"))
        os.symlink(os.path.join(other, "sub"), os.path.join(self.work, "link"))
        paths = [i["file_path"] for _, i in self.canonical("file_editor", editor("create", self.work + "/link/../.env", file_text=""))]
        self.assertEqual(paths, [os.path.join(self.work, ".env"), os.path.join(other, ".env")])

    def test_agent_server_file_tools(self):
        self.assertEqual(self.canonical("write_file", {"file_path": "a", "content": "x", "kind": "WriteFileAction"}),
                         [("Write", {"file_path": os.path.join(self.work, "a"), "content": "x"})])
        self.assertEqual(self.canonical("edit", {"file_path": "/w/a", "old_string": "o", "new_string": "n", "kind": "EditAction"}),
                         [("Edit", {"file_path": on_drive_of(self.work, "/w/a"), "old_string": "o", "new_string": "n"})])

    PATCH = ("*** Begin Patch\n*** Add File: a.txt\n+one\n*** Update File: b.txt\n*** Move to: c.txt\n@@\n-old\n+new\n"
             "*** Delete File: d.txt\n*** End Patch")

    def test_patch_is_one_call_per_file(self):
        calls = self.canonical("apply_patch", {"patch": self.PATCH, "kind": "ApplyPatchAction"})
        self.assertEqual([(n, os.path.basename(i["file_path"])) for n, i in calls],
                         [("Write", "a.txt"), ("Edit", "b.txt"), ("Write", "c.txt"), ("Edit", "d.txt")])
        self.assertEqual((calls[1][1]["old_string"], calls[1][1]["new_string"]), ("old", "new"))

    def test_patch_is_denied_when_any_file_is_blocked(self):
        for name in ("a.txt", "c.txt", "d.txt"):
            with self.subTest(name):
                self.assertDenied(self.pre("apply_patch", {"patch": self.PATCH}, behavior="block-if:" + name))

    def test_mcp_is_known_by_kind_not_by_name(self):
        for name in ("put_file", "read_file", "task"):
            with self.subTest(name):
                self.assertEqual(self.canonical(name, {"data": {"path": "/x"}, "kind": "MCPToolAction"}),
                                 [("mcp__unknown__" + name, {"path": "/x"})])

    def test_unknown_tools_are_governed(self):
        self.assertEqual(self.canonical("tool_from_next_year", {"a": 1, "kind": "NewAction"}), [("tool_from_next_year", {"a": 1})])
        for tool in ("invoke_skill", "browser_navigate", "tool_from_next_year"):
            with self.subTest(tool):
                self.assertDenied(self.pre(tool, {"name": "x"}, behavior="block"))

    def test_read_only_tools_make_no_call(self):
        for tool, tool_input in (("file_editor", editor("view", "/w/a")), ("think", {}), ("finish", {}), ("task_tracker", {}), ("grep", {})):
            with self.subTest(tool):
                result = self.pre(tool, tool_input, behavior="block")
                self.assertAllowed(result)
                self.assertEqual(result.calls, [])


class SubAgents(OpenHandsAdapterCase):
    def test_refused_when_policy_allows(self):
        result = self.pre("task", TASK)
        self.assertDenied(result, "issue 7707")
        [call] = result.calls
        self.assertEqual((call["tool_name"], call["tool_input"]["prompt"]), ("Agent", "write the marker"))

    def test_refusal_closes_the_ledger_row(self):
        result = self.pre("task", TASK)
        [post] = result.post_calls
        self.assertEqual(post["tool_use_id"], result.calls[0]["tool_use_id"])
        self.assertIn("issue 7707", post["tool_response"]["error"])

    def test_refused_when_policy_blocks_or_the_hook_fails(self):
        for behavior in ("block", "crash"):
            with self.subTest(behavior):
                result = self.pre("task", TASK, behavior=behavior)
                self.assertDenied(result, "issue 7707")
                self.assertEqual(result.post_calls, [])

    def test_every_delegating_tool_is_refused(self):
        for tool in ("delegate", "workflow", "start_child_conversation", "message_worker"):
            with self.subTest(tool):
                self.assertDenied(self.pre(tool, {"task": "x"}), "issue 7707")

    def test_flag_leaves_the_decision_to_policy(self):
        self.assertAllowed(self.pre("task", TASK, args=["--allow-subagents"]))
        self.assertDenied(self.pre("task", TASK, args=["--allow-subagents"], behavior="block"), "Blocked by policy")

    def test_environment_cannot_opt_in(self):
        self.assertDenied(self.pre("task", TASK, env={"DASHCLAW_ALLOW_SUBAGENTS": "1", "DASHCLAW_OPENHANDS_ALLOW_SUBAGENTS": "1"}))

    def test_observe_mode_does_not_refuse(self):
        self.assertAllowed(self.pre("task", TASK, env={"DASHCLAW_HOOK_MODE": "observe"}))


class Answers(OpenHandsAdapterCase):
    WRITE = ("file_editor", editor("create", "/w/a", file_text="x"))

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
        for raw in ("", "not json", "[]", '{"tool_name": 3}', '{"tool_name": "terminal", "tool_input": "x"}',
                    '{"tool_name": "terminal", "tool_input": {}}', '{"tool_name": "file_editor", "tool_input": {"command": "create"}}',
                    '{"tool_name": "apply_patch", "tool_input": {"patch": "nothing"}}'):
            with self.subTest(raw):
                self.assertDenied(run_adapter(bundle, PRE, None, raw_stdin=raw))

    def test_identity_session_and_workspace_are_forwarded(self):
        [call] = self.pre(*self.WRITE, args=["--agent-id", "oh-7"]).calls
        self.assertEqual(call["_env"]["DASHCLAW_AGENT_ID"], "oh-7")
        self.assertEqual((call["session_id"], call["cwd"]), (self.session, self.work))

    def test_manifest_probe_matches_the_real_answer(self):
        with open(os.path.join(ADAPTERS_DIR, "openhands.seam.json"), encoding="utf-8") as f:
            probe = json.load(f)["probe"]
        witness = os.path.join(self.work, ".env")
        stdin = fill(probe["stdin"], witness_path=witness, witness_content="A=1", session_id="s", project_root=self.work)
        self.assertNotIn("{{", json.dumps(stdin))
        result = run_adapter(make_bundle(self.tmp, "block"), PRE, stdin)
        self.assertEqual(result.calls[0]["tool_input"]["file_path"], witness)
        self.assertEqual(result.code, probe["held_when"]["exit_code"])


class PostTool(OpenHandsAdapterCase):
    def report(self, tool, tool_input, response):
        bundle = make_bundle(self.tmp, "allow")
        pre = run_adapter(bundle, PRE, self.payload(tool, tool_input))
        post = run_adapter(bundle, POST, self.payload(tool, tool_input, event_type="PostToolUse", tool_response=response))
        self.assertEqual((post.code, post.stdout), (0, ""))
        return pre.calls[-1], post.post_calls[-1]

    def test_same_id_and_exit_code(self):
        pre, post = self.report("terminal", terminal("x"), {"content": [{"type": "text", "text": "no"}], "is_error": True, "exit_code": 3})
        self.assertEqual(pre["tool_use_id"], post["tool_use_id"])
        self.assertEqual(post["tool_response"], {"output": "no", "exit_code": 3})

    def test_running_command_is_not_a_failure(self):
        _, post = self.report("terminal", terminal("x"), {"content": [], "is_error": False, "exit_code": -1})
        self.assertEqual(post["tool_response"], {"output": ""})

    def test_file_error(self):
        _, post = self.report("file_editor", editor("create", "/w/a", file_text="x"),
                              {"content": [{"type": "text", "text": "File already exists"}], "is_error": True})
        self.assertEqual(post["tool_response"]["error"], "File already exists")

    def test_never_fails(self):
        bundle = make_bundle(self.tmp, "allow")
        for raw in ("", "not json", '{"tool_name": 3}', '{"tool_name": "terminal"}'):
            with self.subTest(raw):
                result = run_adapter(bundle, POST, None, raw_stdin=raw)
                self.assertEqual((result.code, result.stdout), (0, ""))


if __name__ == "__main__":
    unittest.main()
