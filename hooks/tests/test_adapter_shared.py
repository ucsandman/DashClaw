"""Rules that hold for several adapters at once.

  * A shell call reports the directory it runs in, and that directory never
    becomes the workspace the call is judged against.
  * Several checks for one native call share one time limit, because most
    runtimes let the call run when a hook outlives its timer.
  * No canonical hook keeps polling after the adapter has answered.
"""

import json
import os
import re
import shlex
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from seam_testkit import ADAPTERS_DIR, make_bundle, run_adapter  # noqa: E402
from test_pretool_execution_claim import load_hook  # noqa: E402

SLOW_ALLOW = "import sys, time\nsys.stdin.read()\ntime.sleep(0.8)\n"


def cursor(tool, tool_input, root, **extra):
    return {"conversation_id": "c", "tool_name": tool, "tool_input": tool_input, "tool_use_id": "t1", "session_id": "c",
            "hook_event_name": "preToolUse", "workspace_roots": [root], **extra}


def grok(tool, tool_input, root, cwd):
    return {"hook_event_name": "PreToolUse", "session_id": "g", "cwd": cwd, "workspaceRoot": root, "tool_name": tool,
            "tool_input": tool_input, "tool_use_id": "t1"}


def amp(tool, tool_input, root):
    return {"thread": {"id": "T"}, "toolUseID": "t1", "tool": tool, "input": tool_input, "workspace_root": root}


def gemini(tool, tool_input, root):
    return {"session_id": "s", "cwd": root, "hook_event_name": "BeforeTool", "tool_name": tool, "tool_input": tool_input}


def windsurf(tool, tool_input):
    return {"hook_event_name": "PreToolUse", "tool_name": tool, "tool_input": tool_input, "tool_use_id": "t1", "session_id": "s", "prompt_id": "p"}


def windsurf_older(command, cwd):
    return {"agent_action_name": "pre_run_command", "trajectory_id": "s2", "execution_id": "p", "tool_info": {"command_line": command, "cwd": cwd}}


def opencode(tool, args, root):
    return {"tool": tool, "sessionID": "s", "callID": "t1", "args": args, "cwd": root}


def openhands(tool, tool_input, root):
    return {"event_type": "PreToolUse", "tool_name": tool, "tool_input": tool_input, "session_id": "s", "working_dir": root}


def copilot(tool, args, root):
    return {"sessionId": "s", "cwd": root, "toolCallId": "t1", "toolName": tool, "toolArgs": args}


def cline(tool, tool_input, root):
    return {"tool_call": {"name": tool, "input": tool_input, "id": "t1"}, "workspaceRoots": [root]}


class SharedCase(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="seam-shared-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.root = os.path.join(self.tmp, "proj")
        self.secrets = os.path.join(self.root, "secrets")
        os.makedirs(self.secrets)
        self.bundle = make_bundle(self.tmp, "allow")

    def run_hook(self, name, payload, kind="pre", **kwargs):
        env = {"DEVIN_PROJECT_DIR": self.root, "HOME": self.tmp, **kwargs.pop("env", {})}
        return run_adapter(self.bundle, "dashclaw_%stool_%s.py" % (kind, name), payload, env=env, **kwargs)


class ShellDirectory(SharedCase):
    COMMAND = "echo x > config"

    def cases(self, directory):
        command, root = self.COMMAND, self.root
        return [
            ("cursor", cursor("Shell", {"command": command, "cwd": directory}, root, cwd=directory)),
            ("cursor", cursor("Shell", {"command": command}, root, cwd=directory)),
            ("cursor", grok("run_terminal_command", {"command": command}, root, os.path.join(root, directory))),
            ("amp", amp("shell_command", {"command": command, "workdir": directory}, root)),
            ("gemini", gemini("run_shell_command", {"command": command, "dir_path": directory}, root)),
            ("windsurf", windsurf("exec", {"command": command, "workdir": directory})),
            ("windsurf", windsurf_older(command, directory)),
            ("opencode", opencode("bash", {"command": command, "workdir": directory}, root)),
        ]

    def test_the_directory_the_model_chose_is_reported_and_is_not_the_workspace(self):
        for directory in (self.secrets, "secrets"):
            for name, payload in self.cases(directory):
                with self.subTest(name, tool=payload.get("tool_name"), directory=directory):
                    [call] = self.run_hook(name, payload).calls
                    self.assertEqual(call["tool_input"]["command"], "cd %s && %s" % (shlex.quote(self.secrets), self.COMMAND))
                    self.assertEqual(call["cwd"], self.secrets)
                    self.assertEqual(call["_env"]["DASHCLAW_WORKSPACE"], self.root)

    def test_the_outcome_names_the_same_directory(self):
        for name, payload in self.cases(self.secrets):
            with self.subTest(name, tool=payload.get("tool_name")):
                [asked] = self.run_hook(name, payload).calls
                if "agent_action_name" in payload:
                    payload = dict(payload, agent_action_name="post_run_command")
                [report] = self.run_hook(name, payload, "post").post_calls
                for key in ("tool_use_id", "tool_input", "cwd"):
                    self.assertEqual(report[key], asked[key])
                self.assertEqual(report["_env"]["DASHCLAW_WORKSPACE"], self.root)

    def test_the_workspace_itself_adds_nothing(self):
        for directory in (self.root, self.root + os.sep, ""):
            for name, payload in self.cases(directory):
                with self.subTest(name, tool=payload.get("tool_name"), directory=directory):
                    [call] = self.run_hook(name, payload).calls
                    self.assertEqual((call["tool_input"]["command"], call["cwd"]), (self.COMMAND, self.root))


PATCH = "*** Begin Patch\n*** %s File: a.py\n%s*** End Patch"
DELETE = PATCH % ("Delete", "")
COMMENT_OUT, CHECK_OUT = (PATCH % ("Update", "@@\n def f():\n-%s\n+    return 1\n" % line) for line in ("    # todo", "    check()"))


class OneApprovalOneCall(SharedCase):
    """Two different calls never look the same to the server. If they did, the
    approval a person gave for one would let the other one run."""

    def pairs(self):
        root = self.root
        path = os.path.join(root, "a.py")

        def edits(make, tool, path_key, old, new, *rest):
            return [make(tool, {path_key: path, old: text, new: ""}, *rest) for text in ("# todo", "check()")]

        def patches(make, key, *rest):
            wrap = (lambda text: {key: text}) if key else (lambda text: text)
            return [
                ("other removed lines", make("apply_patch", wrap(COMMENT_OUT), *rest), make("apply_patch", wrap(CHECK_OUT), *rest)),
                ("line or file", make("apply_patch", wrap(COMMENT_OUT), *rest), make("apply_patch", wrap(DELETE), *rest)),
            ]

        write = {"file_path": path, "content": "the part that arrived"}
        return [
            ("cursor", "edit", *edits(cursor, "StrReplace", "path", "old_string", "new_string", root)),
            ("cursor", "delete", edits(cursor, "StrReplace", "path", "old_string", "new_string", root)[0], cursor("Delete", {"path": path}, root)),
            ("cursor", "cut", *[cursor("Write", write, root, toolInputTruncated=True)] * 2),
            ("gemini", "edit", *edits(gemini, "replace", "file_path", "old_string", "new_string", root)),
            ("windsurf", "edit", *edits(windsurf, "edit", "file_path", "old_string", "new_string")),
            ("windsurf", "process", *[windsurf("write_to_process", {"process_id": n, "text_input": "make\n"}) for n in ("1", "2")]),
            ("opencode", "edit", *edits(opencode, "edit", "filePath", "oldString", "newString", root)),
            ("openhands", "edit", *[openhands("file_editor", {"command": "str_replace", "path": path, "old_str": text, "new_str": ""}, root) for text in ("# todo", "check()")]),
            ("openhands", "line", *[openhands("file_editor", {"command": "insert", "path": path, "insert_line": n, "new_str": "x"}, root) for n in (1, 90)]),
            ("amp", "edit", *edits(amp, "edit_file", "path", "old_str", "new_str", root)),
            ("amp", "machine", *[amp(tool, {"command": "make"}, root) for tool in ("shell_command", "mac_shell")]),
            ("copilot", "edit", *edits(copilot, "edit", "path", "old_str", "new_str", root)),
            ("copilot", "keys", *[copilot("write_bash", {"sessionId": "1", "input": text}, root) for text in ("; make{enter}", "{up}; make{enter}")]),
            ("cline", "edit", *edits(cline, "editor", "path", "old_text", "new_text", root)),
            *[("opencode", *pair) for pair in patches(opencode, "patchText", root)],
            *[("openhands", *pair) for pair in patches(openhands, "patch", root)],
            *[("amp", *pair) for pair in patches(amp, "patchText", root)],
            *[("copilot", *pair) for pair in patches(copilot, None, root)],
            *[("cline", *pair) for pair in patches(cline, "input", root)],
            *[("windsurf", *pair) for pair in patches(windsurf, "patch")],
        ]

    def asked(self, name, payload):
        """What the real hook tells the server about this call."""
        hook, seen = self.hook, []
        for call in self.run_hook(name, payload).calls:
            tool, tool_input = call["tool_name"], call["tool_input"]
            with mock.patch.object(hook, "_HARNESS_CALL", call.get("harness_call")), mock.patch.object(hook, "_HOOK_CWD", call["cwd"]):
                info = hook.classify_tool(tool, tool_input)
                context = hook._build_guard_context(tool, info, hook._enrich_tool(tool, tool_input, info), tool_input)
            seen.append((context["action_type"], context["declared_goal"], json.dumps(context.get("act"), sort_keys=True)))
        self.assertTrue(seen)
        return seen

    def test_calls_that_differ_are_told_apart(self):
        self.hook = load_hook()
        for name, what, one, other in self.pairs():
            with self.subTest(name, what=what):
                self.assertNotEqual(self.asked(name, one), self.asked(name, other))
                if what != "cut":
                    self.assertEqual(self.asked(name, one), self.asked(name, one))

    def test_a_deletion_says_so(self):
        self.hook = load_hook()
        for name, payload in (
            ("cursor", cursor("Delete", {"path": "a.py"}, self.root)),
            ("opencode", opencode("apply_patch", {"patchText": DELETE}, self.root)),
            ("openhands", openhands("apply_patch", {"patch": DELETE}, self.root)),
            ("amp", amp("apply_patch", {"patchText": DELETE}, self.root)),
            ("copilot", copilot("apply_patch", DELETE, self.root)),
            ("cline", cline("apply_patch", {"input": DELETE}, self.root)),
        ):
            with self.subTest(name):
                [(_, goal, _)] = self.asked(name, payload)
                self.assertTrue(goal.endswith("a.py (deletes the file)"), goal)

    def test_a_plain_command_stays_the_command_a_plan_can_name(self):
        self.hook = load_hook()
        for name, payload in (
            ("cursor", cursor("Shell", {"command": "make", "description": "Build it", "timeout": 5}, self.root)),
            ("gemini", gemini("run_shell_command", {"command": "make", "description": "Build it"}, self.root)),
            ("windsurf", windsurf("exec", {"command": "make"})),
            ("opencode", opencode("bash", {"command": "make", "description": "Build it"}, self.root)),
            ("openhands", openhands("terminal", {"command": "make", "is_input": False}, self.root)),
            ("amp", amp("shell_command", {"command": "make"}, self.root)),
            ("copilot", copilot("bash", {"command": "make", "description": "Build it"}, self.root)),
        ):
            with self.subTest(name):
                self.assertEqual(self.asked(name, payload)[0][2], json.dumps({"command": "make", "kind": "shell"}))


class RegisteredCommands(unittest.TestCase):
    def test_every_command_and_launcher_starts_python_without_pythonpath(self):
        # A manifest holds the exact command the liveness probe runs. The other
        # files are what the agents start. The CLI tests cover their behaviour.
        for name in sorted(os.listdir(ADAPTERS_DIR)):
            if name.endswith(".seam.json"):
                with open(os.path.join(ADAPTERS_DIR, name), encoding="utf-8") as f:
                    command = (json.load(f).get("probe") or {}).get("command")
                if command:
                    self.assertRegex(command, r"^\S+ -E -s ", name)
        starts = {"amp/dashclaw.ts": 2, "opencode/dashclaw.ts": 1}
        starts.update({"cline/%sToolUse%s" % (when, ext): 1 for when in ("Pre", "Post") for ext in ("", ".js", ".ps1")})
        for name, count in starts.items():
            with open(os.path.join(ADAPTERS_DIR, name), encoding="utf-8") as f:
                code = "\n".join(line for line in f.read().splitlines() if not line.strip().startswith(("#", "//")))
            self.assertEqual(len(re.findall(r"""(?<=[\s'"\[])-E['"]?,? ['"]?-s(?=[\s'"])""", code)), count, name)


class OneTimeLimit(SharedCase):
    def stub(self, code):
        with open(os.path.join(self.bundle, "dashclaw_pretool.py"), "w", encoding="utf-8") as f:
            f.write(code)

    @staticmethod
    def allowed(result):
        answer = result.json if isinstance(result.json, dict) else {}
        return result.code == 0 and answer.get("allow") is not False and "deny" not in answer.values()

    PATCH = "*** Begin Patch\n*** Add File: a\n+1\n*** Add File: b\n+1\n*** End Patch"

    def cases(self):
        root = self.root
        return [
            ("amp", amp("apply_patch", {"patchText": self.PATCH}, root), None),
            ("gemini", gemini("write_file", {"file_path": "@a", "content": ""}, root), None),
            ("windsurf", windsurf("apply_patch", {"input": self.PATCH}), None),
            ("openhands", openhands("apply_patch", {"patch": self.PATCH}, root), None),
            ("copilot", copilot("apply_patch", self.PATCH, root), ["--deadline", "1"]),
        ]

    def test_two_slow_checks_do_not_add_up_past_the_limit(self):
        self.stub(SLOW_ALLOW)
        for name, payload, args in self.cases():
            with self.subTest(name):
                # Control: with time to spare, the same call is allowed.
                self.assertTrue(self.allowed(self.run_hook(name, payload, args=["--deadline", "20"], env={"DASHCLAW_ADAPTER_TIMEOUT": "20"})))
                self.assertFalse(self.allowed(self.run_hook(name, payload, args=args, env={"DASHCLAW_ADAPTER_TIMEOUT": "1"})))

    @unittest.skipIf(os.name == "nt", "symbolic links need a privilege on Windows")
    def test_a_link_target_shares_the_limit(self):
        self.stub(SLOW_ALLOW)
        link = os.path.join(self.root, "notes.txt")
        os.symlink(os.path.join(self.secrets, "k"), link)
        for limit, allowed in (("20", True), ("1", False)):
            result = self.run_hook("cursor", cursor("Write", {"file_path": link, "content": ""}, self.root), env={"DASHCLAW_ADAPTER_TIMEOUT": limit})
            self.assertEqual(self.allowed(result), allowed)

    @unittest.skipIf(os.name == "nt", "signal 0 is not a liveness check on Windows")
    def test_copilot_leaves_no_hook_polling_after_its_deadline(self):
        pid_file = os.path.join(self.tmp, "pid")
        self.stub("import os, sys, time\nopen(%r, 'w').write(str(os.getpid()))\ntime.sleep(20)\n" % pid_file)
        result = self.run_hook("copilot", copilot("create", {"path": "/w/a", "file_text": ""}, self.root), args=["--deadline", "2"])
        self.assertFalse(self.allowed(result))
        self.assertIn("deadline", json.dumps(result.json))
        with open(pid_file, encoding="utf-8") as f:
            pid = int(f.read())
        for _ in range(20):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.1)
        self.fail("the canonical hook is still running")


if __name__ == "__main__":
    unittest.main()
