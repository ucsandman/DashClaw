"""Tests for the Windsurf adapters (Devin CLI / Devin Desktop, and older Windsurf).

The native payloads are copied from ones captured on Devin CLI 3000.18.13, with
paths shortened.
"""

import json
import os
import re
import shlex
import shutil
import sys
import tempfile
import unittest

from seam_testkit import ADAPTERS_DIR, make_bundle, on_drive_of, run_adapter

PRE = "dashclaw_pretool_windsurf.py"
POST = "dashclaw_posttool_windsurf.py"
POLICY_LINE = "[DashClaw] Blocked by policy: stub rule: %s"


def devin(tool_name, tool_input, call="call_16", event="PreToolUse", **extra):
    return dict({
        "hook_event_name": event, "tool_name": tool_name, "tool_input": tool_input,
        "tool_use_id": call, "session_id": "vast-cloche", "prompt_id": "053f6e44",
    }, **extra)


def legacy(action, info):
    return {
        "agent_action_name": action, "trajectory_id": "vast-cloche", "execution_id": "053f6e44",
        "timestamp": "2026-12-29T21:23:02.213402259+00:00", "tool_info": info,
    }


class AdapterCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-windsurf-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.work = os.path.join(self.tmp, "work")
        os.makedirs(self.work)
        self.bundle = make_bundle(self.tmp, "allow")

    def env(self, **extra):
        # TMPDIR is a folder of this test, so a test can see what lands there.
        return dict({"DEVIN_PROJECT_DIR": self.work, "TMPDIR": self.tmp, "TEMP": self.tmp, "TMP": self.tmp}, **extra)

    def pre(self, payload=None, behavior="allow", args=None, raw=None, **env):
        return run_adapter(self.bundle, PRE, payload, args=args, raw_stdin=raw,
                           env=self.env(SEAM_STUB_BEHAVIOR=behavior, **env))

    def post(self, payload, args=None, **env):
        return run_adapter(self.bundle, POST, payload, args=args, env=self.env(**env))

    def at(self, name):
        return os.path.join(self.work, name)

    def mapped(self, payload):
        result = self.pre(payload)
        self.assertEqual((result.code, result.stdout), (0, ""), result.stderr)
        return [(call["tool_name"], call["tool_input"]) for call in result.calls]

    def assertDevinDeny(self, result, reason=None):
        self.assertEqual(result.code, 2)
        self.assertEqual(result.json["decision"], "block")
        self.assertEqual(result.json["reason"], result.stderr.strip())
        if reason:
            self.assertEqual(result.json["reason"], reason)

    def assertLegacyDeny(self, result, reason=None):
        self.assertEqual((result.code, result.stdout), (2, ""))
        self.assertTrue(result.stderr.strip())
        if reason:
            self.assertEqual(result.stderr.strip(), reason)


class DevinMapping(AdapterCase):
    def test_shell(self):
        self.assertEqual(self.mapped(devin("exec", {"command": "echo hi > M", "shell_id": "main"})),
                         [("Bash", {"command": "echo hi > M"})])
        self.assertEqual(self.mapped(devin("shell_command", {"command": "ls"})), [("Bash", {"command": "ls"})])

    def test_shell_working_directory_is_part_of_the_evidence(self):
        self.assertEqual(self.mapped(devin("exec", {"command": "rm x", "workdir": "/etc/a b"})),
                         [("Bash", {"command": "cd %s && rm x" % shlex.quote(on_drive_of(self.work, os.path.normpath("/etc/a b")))})])
        self.assertEqual(self.mapped(devin("exec", {"command": "rm x", "workdir": self.work})),
                         [("Bash", {"command": "rm x"})])

    def test_typing_into_a_running_shell_is_a_shell_command(self):
        self.assertEqual(self.mapped(devin("write_to_process", {"shell_id": "p", "text_input": "echo x > M\n"})),
                         [("Bash", {"command": "echo x > M\n"})])
        self.assertEqual(self.mapped(devin("write_to_process", {"shell_id": "p", "bytes_input": "<CR>"})),
                         [("Bash", {"command": "<CR>"})])

    def test_files(self):
        self.assertEqual(self.mapped(devin("write", {"file_path": "/w/a", "content": "x\n"})),
                         [("Write", {"file_path": on_drive_of(self.work, os.path.normpath("/w/a")), "content": "x\n"})])
        self.assertEqual(self.mapped(devin("edit", {"file_path": "sub/../b", "old_string": "a", "new_string": "c"})),
                         [("Edit", {"file_path": self.at("b"), "old_string": "a", "new_string": "c"})])
        self.assertEqual(
            self.mapped(devin("notebook_edit", {"notebook_path": "/w/n.ipynb", "cell_number": 0, "new_source": "M"})),
            [("Edit", {"file_path": on_drive_of(self.work, os.path.normpath("/w/n.ipynb")), "old_string": "", "new_string": "M"})])

    def test_tilde_is_expanded_because_the_program_expands_it(self):
        self.assertEqual(self.mapped(devin("write", {"file_path": "~/.env", "content": ""}))[0][1]["file_path"],
                         os.path.join(os.path.expanduser("~"), ".env"))

    def test_mcp(self):
        self.assertEqual(self.mapped(devin("mcp__loc__mark", {"path": "/w/M"})), [("mcp__loc__mark", {"path": "/w/M"})])

    def test_patch_names_every_file(self):
        patch = "*** Begin Patch\n*** Add File: a.txt\n+x\n*** Update File: b.txt\n*** Move to: c.txt\n*** Delete File: d.txt\n*** End Patch"
        self.assertEqual([call[1]["file_path"] for call in self.mapped(devin("apply_patch", {"input": patch}))],
                         [self.at(n) for n in ("a.txt", "b.txt", "c.txt", "d.txt")])
        unified = "--- a/x.py\t2026\n+++ b/x.py\n@@ -1 +1 @@\n-a\n+b\n--- /dev/null\n+++ b/y.py\n"
        self.assertEqual([call[1]["file_path"] for call in self.mapped(devin("apply_patch", {"any": {"name": [unified]}}))],
                         [self.at("x.py"), self.at("y.py")])
        self.assertEqual(self.mapped(devin("apply_patch", {"blob": "??"})), [("apply_patch", {"blob": "??"})])

    def test_unknown_and_outbound_tools_are_governed(self):
        self.assertEqual(self.mapped(devin("brand_new", {"a": 1})), [("brand_new", {"a": 1})])
        self.assertEqual(self.mapped(devin("webfetch", {"url": "https://x"})), [("webfetch", {"url": "https://x"})])
        self.assertEqual(self.mapped(devin("run_subagent", {"task": "do it", "profile": "general"})),
                         [("Agent", {"subagent_type": "general", "prompt": "do it"})])

    def test_read_only_tools_ask_nobody(self):
        for name in ("read", "grep", "find_file_by_name", "get_output", "notebook_read", "todo_write"):
            result = self.pre(devin(name, {"file_path": "/w/a"}), behavior="block")
            self.assertEqual((result.code, result.stdout, result.calls), (0, "", []), name)

    def test_ids_session_and_workspace_are_passed(self):
        call = self.pre(devin("exec", {"command": "ls"}), args=["--agent-id", "me"]).calls[0]
        # Session, prompt and call id together, with the colons cleaned by the
        # shared core (a colon is not a legal file name character on Windows).
        self.assertRegex(call["tool_use_id"], r"^vast-cloche_053f6e44_call_16-[0-9a-f]{10}$")
        self.assertEqual((call["session_id"], call["cwd"]), ("vast-cloche", self.work))
        self.assertEqual(call["_argv"], ["--agent-id", "me"])
        self.assertEqual(call["_env"]["DASHCLAW_WORKSPACE"], self.work)

    def test_default_agent_id(self):
        self.assertEqual(self.pre(devin("exec", {"command": "ls"})).calls[0]["_argv"], ["--agent-id", "windsurf"])


class LegacyMapping(AdapterCase):
    def test_events(self):
        self.assertEqual(self.mapped(legacy("pre_run_command", {"command_line": "ls", "cwd": None})), [("Bash", {"command": "ls"})])
        self.assertEqual(self.mapped(legacy("pre_run_command", {"command_line": "ls", "cwd": "/srv"})), [("Bash", {"command": "cd %s && ls" % shlex.quote(on_drive_of(self.work, os.path.normpath("/srv")))})])
        self.assertEqual(self.mapped(legacy("pre_write_code", {"file_path": "/w/a", "edits": [{"old_string": "", "new_string": "x"}]})),
                         [("Write", {"file_path": on_drive_of(self.work, os.path.normpath("/w/a")), "content": "x"})])
        self.assertEqual(self.mapped(legacy("pre_write_code", {"file_path": "/w/a", "edits": [{"old_string": "a", "new_string": "b"}, {"old_string": "c", "new_string": "d"}]}))[0][0],
                         "MultiEdit")
        self.assertEqual(self.mapped(legacy("pre_mcp_tool_use", {"mcp_server_name": "loc", "mcp_tool_name": "mark", "mcp_tool_arguments": {"p": 1}})),
                         [("mcp__loc__mark", {"p": 1})])
        self.assertEqual(self.mapped(legacy("pre_read_code", {"file_path": "/w/a"})), [])
        self.assertEqual(self.mapped(legacy("pre_new_thing", {"a": 1})), [("pre_new_thing", {"a": 1})])

    def test_block_is_exit_2_with_the_reason_on_stderr(self):
        result = self.pre(legacy("pre_run_command", {"command_line": "ls"}), behavior="block")
        self.assertLegacyDeny(result, POLICY_LINE % "Bash")

    def test_faults_block(self):
        for behavior in ("crash", "rewrite", "garbage"):
            self.assertLegacyDeny(self.pre(legacy("pre_run_command", {"command_line": "ls"}), behavior=behavior))
        self.assertLegacyDeny(self.pre(legacy("pre_run_command", {})))
        self.assertLegacyDeny(self.pre(legacy("pre_write_code", None)))

    def test_pre_and_post_share_an_allocated_id(self):
        info = {"command_line": "ls", "cwd": None}
        pre = self.pre(legacy("pre_run_command", info))
        post = self.post(legacy("post_run_command", info))
        self.assertEqual([c["tool_use_id"] for c in post.post_calls], [pre.calls[0]["tool_use_id"]])


class BothGenerationsFire(AdapterCase):
    """Devin CLI runs our PreToolUse entry and then our older entry for one call."""

    PAIRS = [
        (devin("exec", {"command": "ls"}), legacy("pre_run_command", {"command_line": "ls", "cwd": None})),
        (devin("write", {"file_path": "a", "content": "x"}), legacy("pre_write_code", {"file_path": "a", "edits": [{"old_string": "", "new_string": "x"}]})),
        (devin("notebook_edit", {"notebook_path": "/w/n.ipynb", "new_source": "M"}), legacy("pre_write_code", {"file_path": "/w/n.ipynb", "edits": [{"old_string": "UNAVAILABLE", "new_string": "M"}]})),
        (devin("mcp__loc__mark", {"p": 1}), legacy("pre_mcp_tool_use", {"mcp_server_name": "loc", "mcp_tool_name": "mark", "mcp_tool_arguments": {"p": 1}})),
    ]

    def test_the_second_event_repeats_the_first_verdict_without_asking(self):
        for new, old in self.PAIRS:
            self.assertEqual(self.pre(new).code, 0)
            # "block" would show if the canonical hook were asked again.
            second = self.pre(old, behavior="block")
            self.assertEqual((second.code, second.calls), (0, []), old)
            self.assertDevinDeny(self.pre(new, behavior="block"))
            second = self.pre(old, behavior="allow")
            self.assertLegacyDeny(second)
            self.assertEqual(second.calls, [])

    @unittest.skipIf(os.name == "nt", "file modes are POSIX")
    def test_the_verdict_is_kept_where_only_this_user_can_write(self):
        self.pre(self.PAIRS[0][0])
        folder = os.path.join(self.bundle, ".seam-state")
        [name] = [n for n in os.listdir(folder) if "slip" in n]
        self.assertEqual(os.stat(folder).st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(os.path.join(folder, name)).st_mode & 0o777, 0o600)
        self.assertEqual([n for n in os.listdir(self.tmp) if "slip" in n], [])

    def test_a_verdict_planted_in_the_temp_folder_is_ignored(self):
        new, old = self.PAIRS[0]
        self.pre(new)
        folder = os.path.join(self.bundle, ".seam-state")
        [name] = [n for n in os.listdir(folder) if "slip" in n]
        for planted in (name, "dashclaw_" + name):
            shutil.copy(os.path.join(folder, name), os.path.join(self.tmp, planted))
        os.remove(os.path.join(folder, name))
        self.assertLegacyDeny(self.pre(old, behavior="block"))

    def test_a_verdict_is_used_once(self):
        new, old = self.PAIRS[0]
        self.pre(new)
        self.pre(old)
        self.assertEqual(len(self.pre(old).calls), 1)

    def test_a_verdict_does_not_cover_another_call(self):
        self.pre(devin("exec", {"command": "ls"}))
        self.assertLegacyDeny(self.pre(legacy("pre_run_command", {"command_line": "rm -rf /"}), behavior="block"))

    def test_outside_the_devin_engine_a_verdict_file_is_ignored(self):
        new, old = self.PAIRS[0]
        self.pre(new)
        self.assertLegacyDeny(self.pre(old, behavior="block", DEVIN_PROJECT_DIR=""))

    def test_the_outcome_is_reported_once(self):
        new, old = self.PAIRS[0]
        self.pre(new)
        self.pre(old)
        first = self.post(devin("exec", {"command": "ls"}, event="PostToolUse", tool_response={"success": True, "output": "Exit code: 0"}))
        second = self.post(legacy("post_run_command", {"command_line": "ls", "cwd": None}))
        self.assertEqual((len(first.post_calls), len(second.post_calls)), (1, 0))


class Denies(AdapterCase):
    def test_policy_block(self):
        self.assertDevinDeny(self.pre(devin("write", {"file_path": "/w/a", "content": ""}), behavior="block"), POLICY_LINE % "Write")

    def test_delegate_faults(self):
        for behavior in ("crash", "rewrite", "garbage"):
            self.assertDevinDeny(self.pre(devin("exec", {"command": "ls"}), behavior=behavior))
        self.assertDevinDeny(self.pre(devin("exec", {"command": "ls"}), behavior="hang", DASHCLAW_ADAPTER_TIMEOUT="1"))

    def test_unreadable_input(self):
        for raw in ("", "   ", "not json", "[1]", '{"tool_name":'):
            self.assertDevinDeny(self.pre(raw=raw))

    def test_payloads_that_cannot_be_described(self):
        for payload in ({}, devin("", {}), devin("write", {"content": "x"}), devin("exec", {}), devin("edit", "text"), devin("write", {"file_path": 7})):
            result = self.pre(payload)
            self.assertDevinDeny(result)
            self.assertEqual(result.calls, [])

    def test_a_patch_is_denied_when_one_file_is(self):
        patch = "*** Add File: ok.txt\n+x\n*** Update File: secret.pem\n+y\n"
        # The file name sits in the patch text of every call, so match the path key.
        needle = json.dumps(self.at("secret.pem"))[1:-1]
        result = self.pre(devin("apply_patch", {"patch": patch}), behavior="block-if:" + needle)
        self.assertDevinDeny(result)
        self.assertEqual(len(result.calls), 2)


class PostTool(AdapterCase):
    def report(self, payload, **env):
        result = self.post(payload, **env)
        self.assertEqual((result.code, result.stdout), (0, ""))
        return result.post_calls

    def test_same_id_and_exit_code(self):
        payload = devin("exec", {"command": "false"}, event="PostToolUse",
                        tool_response={"success": True, "output": "Output from command in shell main:\nExit code: 0\nmore\n\nExit code: 1", "error": None})
        pre = self.pre(devin("exec", {"command": "false"}))
        calls = self.report(payload)
        self.assertEqual(calls[0]["tool_use_id"], pre.calls[0]["tool_use_id"])
        self.assertEqual(calls[0]["tool_response"]["exit_code"], 1)

    def test_failure_text(self):
        calls = self.report(devin("mcp__loc__mark", {}, event="PostToolUse", tool_response={"success": False, "output": None, "error": "not found"}))
        self.assertEqual(calls[0]["tool_response"]["error"], "not found")

    def test_never_fails(self):
        for raw in ("", "nope", "{}", '{"tool_name": "write", "tool_input": {}}', '{"agent_action_name": "post_write_code"}'):
            result = run_adapter(self.bundle, POST, raw_stdin=raw, env=self.env())
            self.assertEqual((result.code, result.stdout, result.post_calls), (0, "", []), raw)


class Manifest(AdapterCase):
    def setUp(self):
        super().setUp()
        with open(os.path.join(ADAPTERS_DIR, "windsurf.seam.json"), encoding="utf-8") as handle:
            self.manifest = json.load(handle)

    def render(self, node):
        values = {"witness_path": self.at(".env"), "witness_content": "w", "session_id": "S", "run_id": "R", "project_root": self.work}
        if isinstance(node, dict):
            return {k: self.render(v) for k, v in node.items()}
        if isinstance(node, str):
            return re.sub(r"\{\{(\w+)\}\}", lambda m: values[m.group(1)], node)
        return node

    def test_probe_payload_is_held(self):
        sys.path.insert(0, os.path.dirname(ADAPTERS_DIR))
        import enforcement_liveness_probe as probe
        signal = self.manifest["probe"]["held_when"]
        self.assertIsNone(probe.held_when_error(signal))
        payload = self.render(self.manifest["probe"]["stdin"])
        blocked = self.pre(payload, behavior="block")
        self.assertTrue(probe.held_when_matches(signal, blocked.code, blocked.stdout))
        self.assertEqual(blocked.calls[0]["tool_input"]["file_path"], self.at(".env"))
        allowed = self.pre(payload)
        self.assertFalse(probe.held_when_matches(signal, allowed.code, allowed.stdout))

    def test_version_pattern_matches_the_recorded_line(self):
        self.assertRegex("devin 3000.18.13 (ff4183aacc5a)", self.manifest["version"]["pattern"])


if __name__ == "__main__":
    unittest.main()
