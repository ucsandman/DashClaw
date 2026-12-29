"""Tests for the Cline adapters and launchers (hooks/adapters/*cline*, hooks/adapters/cline/)."""

import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

from seam_testkit import ADAPTERS_DIR, make_bundle, run_adapter, trust_env

N = os.path.normpath  # a path the adapter builds has the separators of this system
PRE = "dashclaw_pretool_cline.py"
POST = "dashclaw_posttool_cline.py"
FAILED_CHECK = "could not finish its check"


def cli(tool, args, **extra):
    """The payload the real CLI (3.0.77) sends."""
    payload = {
        "clineVersion": "", "timestamp": "2026-12-29T00:00:00.000Z", "taskId": "conv_1",
        "sessionContext": {"rootSessionId": "root_1"}, "workspaceRoots": ["/w"],
        "agent_id": "a1", "parent_agent_id": None, "hookName": "tool_call", "iteration": 1,
        "tool_call": {"id": "call_1_0", "name": tool, "input": args},
        "preToolUse": {"toolName": tool, "parameters": {}},
    }
    payload.update(extra)
    return payload


def extension(tool, parameters, event="preToolUse", **more):
    """The payload the VS Code extension builds (source, tag v4.1.30)."""
    return {
        "clineVersion": "4.1.30", "hookName": "PreToolUse", "timestamp": "1798578344205",
        "taskId": "t1", "workspaceRoots": ["/w"], "userId": "u",
        "model": {"provider": "p", "slug": "m"},
        event: dict({"toolName": tool, "parameters": parameters}, **more),
    }


def patch(*lines):
    return "\n".join(("*** Begin Patch",) + lines + ("*** End Patch", ""))


class ClineCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-cline-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def pre(self, payload, behavior="allow", **kwargs):
        return run_adapter(make_bundle(self.tmp, behavior), PRE, payload, **kwargs)

    def assertAllowed(self, result):
        self.assertEqual((result.code, result.stdout), (0, "{}\n"), result.stderr)

    def assertDenied(self, result, needle=""):
        self.assertEqual(result.code, 0, result.stderr)
        self.assertEqual(set(result.json or {}), {"cancel", "errorMessage"}, result.stdout)
        self.assertIs(result.json["cancel"], True)
        self.assertIn(needle, result.json["errorMessage"])
        self.assertTrue(result.json["errorMessage"])

    def mapped(self, payload):
        result = self.pre(payload)
        self.assertAllowed(result)
        return [(c["tool_name"], c["tool_input"]) for c in result.calls]


class Mapping(ClineCase):
    def test_run_commands_in_every_shape_cline_accepts(self):
        one = [("Bash", {"command": "ls > x"})]
        for args in ({"commands": ["ls > x"]}, {"commands": "ls > x"}, {"command": "ls > x"},
                     {"cmd": "ls > x"}, ["ls > x"], "ls > x", {"commands": [{"command": "ls > x"}]}):
            with self.subTest(args=args):
                self.assertEqual(self.mapped(cli("run_commands", args)), one)
        self.assertEqual(self.mapped(cli("run_commands", {"commands": [{"command": "rm", "args": ["-rf", "a b"]}]})),
                         [("Bash", {"command": "rm -rf 'a b'"})])
        self.assertEqual(self.mapped(cli("run_commands", {"commands": ["a", "b"]})),
                         [("Bash", {"command": "a"}), ("Bash", {"command": "b"})])

    def test_split_heredoc_is_judged_as_the_script_that_runs(self):
        self.assertEqual(self.mapped(cli("run_commands", {"commands": ["sh <<'EOF'", "rm x", "EOF", "ls"]})),
                         [("Bash", {"command": "sh <<'EOF'\nrm x\nEOF"}), ("Bash", {"command": "ls"})])

    def test_editor(self):
        self.assertEqual(self.mapped(cli("editor", {"path": "a.txt", "new_text": "n"})),
                         [("Write", {"file_path": N("/w/a.txt"), "content": "n"})])
        # Cline does not expand "~", so this really is a folder of that name.
        self.assertEqual(self.mapped(cli("editor", {"path": "~/a.txt", "new_text": "n"})),
                         [("Write", {"file_path": N("/w/~/a.txt"), "content": "n"})])
        self.assertEqual(self.mapped(cli("editor", {"path": "/a.txt", "old_text": None, "new_text": "n"})),
                         [("Write", {"file_path": "/a.txt", "content": "n"})])
        self.assertEqual(self.mapped(cli("editor", {"path": "/a.txt", "old_text": "o", "new_text": "n"})),
                         [("Edit", {"file_path": "/a.txt", "old_string": "o", "new_string": "n"})])
        self.assertEqual(self.mapped(cli("editor", {"path": "/a.txt", "new_text": "n", "insert_line": 3})),
                         [("Edit", {"file_path": "/a.txt", "old_string": "", "new_string": "n"})])

    def test_apply_patch_gives_one_call_per_file(self):
        text = patch("*** Add File: new.txt", "+one", "+two",
                     "*** Update File: old.txt", "*** Move to: moved.txt", "@@", " keep", "-a", "+b",
                     "*** Delete File: gone.txt")
        expected = [
            ("Write", {"file_path": N("/w/new.txt"), "content": "one\ntwo"}),
            ("MultiEdit", {"file_path": N("/w/moved.txt"), "edits": [{"old_string": "keep\na", "new_string": "keep\nb"}]}),
        ]
        for args in ({"input": text}, text):
            calls = self.mapped(cli("apply_patch", args))
            self.assertEqual(calls[:2], expected)
            self.assertEqual([(n, i["file_path"]) for n, i in calls[2:]], [("Edit", N("/w/old.txt")), ("Edit", N("/w/gone.txt"))])

    def test_mcp_agents_web_and_unknown_tools(self):
        self.assertEqual(self.mapped(cli("demo__write_thing", {"path": "x"})), [("mcp__demo__write_thing", {"path": "x"})])
        self.assertEqual(self.mapped(cli("spawn_agent", {"systemPrompt": "s", "task": "t"})),
                         [("Agent", {"systemPrompt": "s", "task": "t"})])
        self.assertEqual(self.mapped(cli("fetch_web_content", {"requests": []}))[0][0], "WebFetch")
        self.assertEqual(self.mapped(cli("brand_new_tool", {"a": 1})), [("brand_new_tool", {"a": 1})])

    def test_extension_shape(self):
        self.assertEqual(self.mapped(extension("run_commands", {"commands": '["a","b"]'})),
                         [("Bash", {"command": "a"}), ("Bash", {"command": "b"})])
        self.assertEqual(self.mapped(extension("run_commands", {"commands": "[ -f x ] && rm x"})),
                         [("Bash", {"command": "[ -f x ] && rm x"})])
        self.assertEqual(self.mapped(extension("execute_command", {"command": "ls"})), [("Bash", {"command": "ls"})])
        self.assertEqual(self.mapped(extension("write_to_file", {"path": "a", "content": "c"})),
                         [("Write", {"file_path": N("/w/a"), "content": "c"})])
        self.assertEqual(self.mapped(extension("replace_in_file", {"path": "a", "diff": "d"})),
                         [("Edit", {"file_path": N("/w/a"), "old_string": "", "new_string": "d"})])
        self.assertEqual(self.mapped(extension("use_mcp_tool", {"server_name": "s", "tool_name": "t", "arguments": '{"k":1}'})),
                         [("mcp__s__t", {"k": 1})])

    def test_reads_ask_nothing(self):
        for payload in (cli("read_files", {"files": []}), cli("search_codebase", {"queries": "x"}),
                        cli("submit_and_exit", {"summary": "s", "verified": True}), extension("read_file", {}),
                        extension("attempt_completion", {"result": "done"})):
            result = self.pre(payload, "block")
            self.assertAllowed(result)
            self.assertEqual(result.calls, [])


class Answers(ClineCase):
    def test_block_carries_the_reason(self):
        result = self.pre(cli("run_commands", {"commands": ["x"]}), "block")
        self.assertDenied(result, "Blocked by policy: stub rule: Bash")
        self.assertTrue(result.stdout.startswith('{"cancel":true,"errorMessage":'), "the launcher matches this prefix")

    def test_every_unclean_verdict_cancels(self):
        for behavior in ("crash", "rewrite", "garbage"):
            with self.subTest(behavior=behavior):
                self.assertDenied(self.pre(cli("editor", {"path": "/a", "new_text": ""}), behavior))
        self.assertDenied(self.pre(cli("editor", {"path": "/a", "new_text": ""}), "hang",
                                   env={"DASHCLAW_ADAPTER_TIMEOUT": "1"}), "/approvals")

    def test_unreadable_input_cancels(self):
        for raw in ("", "nope", "[]", "{}", '{"tool_call":{}}', '{"tool_call":{"name":"editor","input":'):
            with self.subTest(raw=raw):
                self.assertDenied(self.pre(None, raw_stdin=raw))
        for payload in (cli("run_commands", {}), cli("run_commands", {"commands": []}), cli("run_commands", {"commands": [7]}),
                        cli("editor", {"new_text": "x"}), cli("apply_patch", {"input": "no files here"}), cli("editor", None)):
            result = self.pre(payload)
            self.assertDenied(result)
            self.assertEqual(result.calls, [])

    def test_extension_write_with_hidden_arguments_cancels(self):
        for tool in ("run_commands", "execute_command", "editor", "write_to_file", "replace_in_file", "apply_patch", "use_mcp_tool"):
            with self.subTest(tool=tool):
                self.assertDenied(self.pre(extension(tool, {})))

    def test_one_forbidden_part_cancels_the_whole_call(self):
        text = patch("*** Add File: ok.txt", "+x", "*** Add File: secret.txt", "+x")
        self.assertDenied(self.pre(cli("apply_patch", {"input": text}), "block-if:secret"))
        self.assertDenied(self.pre(cli("run_commands", {"commands": ["ok", "touch secret"]}), "block-if:secret"))
        self.assertAllowed(self.pre(cli("run_commands", {"commands": ["ok", "fine"]}), "block-if:secret"))

    def test_identity_session_and_sub_agent(self):
        result = self.pre(cli("run_commands", {"commands": ["x"]}, parent_agent_id="a0"), args=["--agent-id", "mine"])
        call = result.calls[0]
        self.assertEqual(call["_argv"], ["--agent-id", "mine"])
        self.assertEqual((call["session_id"], call["tool_use_id"], call["cwd"]), ("root_1", "call_1_0", "/w"))
        self.assertEqual((call["agent_id"], call["agent_type"]), ("a1", "subagent"))
        probe = self.pre(cli("run_commands", {"commands": ["x"]}), args=["--agent-id", "mine"],
                         env={"DASHCLAW_LIVENESS_PROBE_AGENT_ID": "probe"})
        self.assertEqual(probe.calls[0]["_argv"], ["--agent-id", "probe"])


class Budget(ClineCase):
    def run_code(self, code, env=None, trusted=True):
        """Run code in the adapters folder of an installed bundle."""
        bundle = make_bundle(self.tmp)
        full = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
        full.update(env or {})
        if trusted:
            full.update(trust_env(bundle))
        proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, env=full,
                              cwd=os.path.join(bundle, "adapters"), timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc.stdout.strip()

    def test_budgets_stay_below_the_limits_cline_enforces(self):
        out = self.run_code("import dashclaw_pretool_cline as a; print(a.CLI_BUDGET_SECONDS < 120, a.EXTENSION_BUDGET_SECONDS < 30,"
                            " a.EXTENSION_APPROVAL_SECONDS + 3 < a.EXTENSION_BUDGET_SECONDS)")
        self.assertEqual(out, "True True True")

    def test_extension_shortens_the_approval_wait_and_the_cli_does_not(self):
        code = ("import os,time,dashclaw_pretool_cline as a; a.fit_budget(%s, time.monotonic());"
                "print(os.environ['DASHCLAW_APPROVAL_TIMEOUT'], round(a.seam.delegate_timeout_seconds()))")
        env = {"DASHCLAW_APPROVAL_TIMEOUT": "100"}
        self.assertEqual(self.run_code(code % "False", env), "17 24")
        self.assertEqual(self.run_code(code % "True", env), "100 111")

    def test_inherited_settings_are_dropped(self):
        # Cline can run tools in a background daemon that keeps the environment
        # of the shell that first started it, possibly days ago.
        stale = {"DASHCLAW_BASE_URL": "http://stale", "DASHCLAW_HOOK_MODE": "observe"}
        for module in ("dashclaw_pretool_cline", "dashclaw_posttool_cline"):
            code = "import os,%s; print(sorted(k for k in os.environ if k.startswith('DASHCLAW_')))" % module
            # Neither of these may keep them: an agent's environment can hold both.
            for extra in ({}, {"DASHCLAW_DISABLE_DOTENV": "1"}, {"DASHCLAW_LIVENESS_PROBE_AGENT_ID": "p"}):
                self.assertEqual(self.run_code(code, {**stale, **extra}, trusted=False), "[]")
            self.assertIn("DASHCLAW_BASE_URL", self.run_code(code, stale))

    def test_late_allow_and_backstop_cancel(self):
        head = "import sys,time,dashclaw_pretool_cline as a; a.EXTENSION_BUDGET_SECONDS=a.CLI_BUDGET_SECONDS=0.5;"
        payload = json.dumps(cli("read_files", {}))
        late = head + "a._start_backstop=lambda s: type('T',(),{'cancel':lambda self: None})();" \
                      "a.map_calls=lambda c: time.sleep(0.8) or []; a.seam.read_stdin_json=lambda: %s; a.body()" % repr(json.loads(payload))
        self.assertIn('"cancel":true', self.run_code(late))
        stuck = head + "a.seam.read_stdin_json=lambda: time.sleep(20); a.body()"
        self.assertIn('"cancel":true', self.run_code(stuck))


@unittest.skipIf(os.name == "nt", "POSIX launcher")
class Launcher(ClineCase):
    def write(self, event="PreToolUse", python=sys.executable, adapter=None):
        with open(os.path.join(ADAPTERS_DIR, "cline", event), encoding="utf-8") as f:
            text = f.read()
        script = PRE if event == "PreToolUse" else POST
        adapter = adapter or os.path.join(self.tmp, "hooks", "adapters", script)
        for name, value in (("PYTHON", python), ("ADAPTER", adapter), ("AGENT_ID", "cline")):
            text = text.replace("__DASHCLAW_%s__" % name, shlex.quote(value))
        self.assertNotIn("__DASHCLAW", text)
        path = os.path.join(self.tmp, event)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(path, 0o755)
        return path

    def env(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
        env["DASHCLAW_DISABLE_DOTENV"] = "1"
        return env

    def launch(self, path, payload):
        return subprocess.run([path], input=json.dumps(payload), capture_output=True, text=True, env=self.env(), timeout=30)

    def test_passes_both_answers_through(self):
        payload = cli("run_commands", {"commands": ["x"]})
        make_bundle(self.tmp, "allow")
        self.assertEqual(self.launch(self.write(), payload).stdout, "{}\n")
        make_bundle(self.tmp, "block")
        self.assertIn("Blocked by policy", json.loads(self.launch(self.write(), payload).stdout)["errorMessage"])

    def test_cancels_when_python_or_the_adapter_is_broken(self):
        make_bundle(self.tmp, "allow")
        noise = os.path.join(self.tmp, "noise.py")
        with open(noise, "w", encoding="utf-8") as f:
            f.write("print('{}')\nraise SystemExit(1)\n")
        for kwargs in ({"python": "/nonexistent/python3"}, {"python": "/bin/false"}, {"python": "/bin/true"},
                       {"python": "/bin/echo"}, {"adapter": "/nonexistent.py"}, {"adapter": noise}):
            with self.subTest(**kwargs):
                proc = self.launch(self.write(**kwargs), cli("run_commands", {"commands": ["x"]}))
                answer = json.loads(proc.stdout)
                self.assertIs(answer["cancel"], True)
                self.assertIn(FAILED_CHECK, answer["errorMessage"])

    def test_a_signal_to_the_group_cancels(self):
        make_bundle(self.tmp, "hang")
        path = self.write()
        for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            for delay in (0.03, 1.0):  # while python starts, and while the check runs
                with self.subTest(signal=number, delay=delay):
                    proc = subprocess.Popen([path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                            env=self.env(), start_new_session=True)
                    proc.stdin.write(json.dumps(cli("run_commands", {"commands": ["x"]})).encode())
                    proc.stdin.close()
                    time.sleep(delay)
                    os.killpg(proc.pid, number)
                    out = proc.stdout.read()
                    proc.stdout.close()
                    proc.stderr.close()
                    self.assertEqual(proc.wait(10), 0)
                    self.assertIs(json.loads(out)["cancel"], True)

    def test_post_launcher_is_silent_whatever_happens(self):
        make_bundle(self.tmp, "allow")
        for kwargs in ({}, {"python": "/nonexistent"}, {"python": "/bin/echo"}):
            proc = self.launch(self.write("PostToolUse", **kwargs), {"tool_result": {}})
            self.assertEqual((proc.returncode, proc.stdout), (0, ""))

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_node_launcher(self):
        with open(os.path.join(ADAPTERS_DIR, "cline", "PreToolUse.js"), encoding="utf-8") as f:
            template = f.read()
        adapter = os.path.join(self.tmp, "hooks", "adapters", PRE)
        for behavior, python, needle in (("allow", sys.executable, None), ("block", sys.executable, "Blocked by policy"),
                                         ("allow", "/nonexistent", FAILED_CHECK), ("allow", "/bin/true", FAILED_CHECK)):
            with self.subTest(behavior=behavior, python=python):
                make_bundle(self.tmp, behavior)
                text = template
                for name, value in (("PYTHON", python), ("ADAPTER", adapter), ("AGENT_ID", "cline")):
                    text = text.replace("__DASHCLAW_%s__" % name, json.dumps(value))
                path = os.path.join(self.tmp, "PreToolUse.js")
                with open(path, "w", encoding="utf-8") as f:
                    f.write(text)
                proc = subprocess.run(["node", path], input=json.dumps(cli("run_commands", {"commands": ["x"]})),
                                      capture_output=True, text=True, env=self.env(), timeout=30)
                answer = json.loads(proc.stdout)
                if needle is None:
                    self.assertEqual(answer, {})
                else:
                    self.assertIs(answer["cancel"], True)
                    self.assertIn(needle, answer["errorMessage"])


class Post(ClineCase):
    def post(self, payload, **kwargs):
        result = run_adapter(make_bundle(self.tmp, "allow"), POST, payload, **kwargs)
        self.assertEqual((result.code, result.stdout), (0, ""), result.stderr)
        return result.post_calls

    def result(self, tool, args, output, **extra):
        payload = cli(tool, args)
        del payload["tool_call"], payload["preToolUse"]
        payload["tool_result"] = dict({"id": "call_1_0", "name": tool, "input": args, "output": output}, **extra)
        # The real CLI reports true here even for a failed command.
        payload["postToolUse"] = {"toolName": tool, "success": True}
        return payload

    def test_reports_each_command_under_the_id_the_pre_hook_used(self):
        args = {"commands": ["a", "b"]}
        pre = [c["tool_use_id"] for c in self.pre(cli("run_commands", args)).calls]
        calls = self.post(self.result("run_commands", args, [
            {"query": "a", "result": "fine", "success": True},
            {"query": "b", "result": "", "error": "Command failed with exit code 3", "success": False}]))
        self.assertEqual([c["tool_use_id"] for c in calls], pre)
        self.assertEqual(calls[0]["tool_response"], {"output": "fine"})
        self.assertIn("exit code 3", calls[1]["tool_response"]["error"])

    def test_single_file_and_patch_results(self):
        ok = {"query": "edit:/a", "result": "done", "success": True}
        calls = self.post(self.result("editor", {"path": "/a", "new_text": "x"}, ok))
        self.assertEqual((calls[0]["tool_use_id"], calls[0]["tool_response"]), ("call_1_0", {"output": "done"}))
        text = patch("*** Add File: a", "+x", "*** Add File: b", "+x")
        calls = self.post(self.result("apply_patch", {"input": text}, {"query": "p", "result": "", "error": "bad", "success": False}))
        self.assertEqual([c["tool_response"]["error"] for c in calls], ["bad", "bad"])

    def test_extension_calls_pair_without_an_id(self):
        # Pairing files live in the shared temp folder, so keep this call unique.
        params = {"path": "a", "content": self.tmp}
        pre = self.pre(extension("write_to_file", params))
        calls = self.post(extension("write_to_file", params, event="postToolUse", result="saved", success=True))
        self.assertEqual(calls[0]["tool_use_id"], pre.calls[0]["tool_use_id"])
        self.assertEqual(calls[0]["tool_response"], {"output": "saved"})

    def test_never_fails(self):
        for raw in ("", "nope", "{}", '{"tool_result":{"name":"editor"}}'):
            self.assertEqual(self.post(None, raw_stdin=raw), [])


class Manifest(ClineCase):
    def test_probe_payload_is_held_and_paths_match_the_launcher(self):
        with open(os.path.join(ADAPTERS_DIR, "cline.seam.json"), encoding="utf-8") as f:
            manifest = json.load(f)
        text = json.dumps(manifest["probe"]["stdin"]).replace("{{witness_path}}", "/w/.env").replace("{{project_root}}", self.tmp)
        result = self.pre(json.loads(text), "block")
        self.assertDenied(result)
        self.assertEqual((result.calls[0]["tool_name"], result.calls[0]["tool_input"]["file_path"]), ("Write", "/w/.env"))
        self.assertEqual(manifest["probe"]["held_when"], {"stdout_json": {"path": "cancel", "equals": True}})
        for name in ("PreToolUse", "PreToolUse.js", "PreToolUse.ps1"):
            with open(os.path.join(ADAPTERS_DIR, "cline", name), encoding="utf-8") as f:
                self.assertIn(manifest["config"]["match"], f.read())


if __name__ == "__main__":
    unittest.main()
