"""Hermes's own tool names and arguments, from its hook payload to the guard."""

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[2]
ADAPTERS = REPO / ".hermes" / "hooks"
SNIPPET = REPO / "plugins" / "dashclaw" / ".hermes-plugin" / "hermes_config_snippet.yaml"

# From Hermes 1.1.2. A name that only reads or draws may skip the check, every
# other one may not, and neither may a tool nobody has heard of yet.
ACTING_TOOLS = ("write_file", "patch", "terminal", "execute_code", "process_manage", "delegate_task", "browser_exec",
                "memory", "skill_manage", "cronjob_manage", "mcp__github__create_issue", "tool_of_tomorrow",
                "read_file_and_delete")
READING_TOOLS = ("read_file", "search_files", "web_search", "web_extract", "todo_list", "clarify")


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    with mock.patch.object(sys, "path", [str(ADAPTERS), *sys.path]):
        spec.loader.exec_module(module)
    return module


common = load(ADAPTERS / "dashclaw_common.py", "dashclaw_common")


class Translation(unittest.TestCase):
    def call(self, name, args, cwd="/work"):
        with mock.patch.dict(os.environ):
            os.environ.pop("TERMINAL_CWD", None)
            return common.canonical_call(name, args, cwd)

    @unittest.skipIf(os.name == "nt", "posix paths")
    def test_file_tools(self):
        name, args, _ = self.call("write_file", {"path": "a/../b.txt", "content": "x"})
        self.assertEqual((name, args), ("Write", {"file_path": "/work/b.txt", "content": "x"}))
        name, args, _ = self.call("patch", {"mode": "replace", "path": "b.txt", "old_string": "1", "new_string": "2"})
        self.assertEqual((name, args["file_path"], args["new_string"]), ("Edit", "/work/b.txt", "2"))
        name, args, cwd = self.call("patch", {"mode": "patch", "patch": "*** Begin Patch", "path": "c.txt"})
        self.assertEqual((name, args, cwd),
                         ("apply_patch", {"command": "*** Begin Patch", "file_path": "/work/c.txt"}, "/work"))

    @unittest.skipIf(os.name == "nt", "posix paths")
    def test_command_tools(self):
        self.assertEqual(self.call("terminal", {"command": "ls"}), ("Bash", {"command": "ls"}, "/work"))
        self.assertEqual(self.call("terminal", {"command": "echo x > .env", "workdir": "my dir"}),
                         ("Bash", {"command": "cd '/work/my dir' && echo x > .env"}, "/work/my dir"))
        name, args, _ = self.call("execute_code", {"code": "import os"})
        self.assertEqual(name, "Bash")
        self.assertIn("import os", args["command"])
        self.assertEqual(self.call("process_manage", {"action": "write", "data": "rm x"})[:2], ("Bash", {"command": "rm x"}))
        self.assertEqual(self.call("process_manage", {"action": "poll"})[0], "TaskOutput")
        self.assertEqual(self.call("process_manage", {"action": "kill"})[0], "process_manage")

    def test_other_tools_keep_their_name_and_stay_governed(self):
        args = {"anything": 1}
        for name in ("mcp__github__create_issue", "delegate_task", "tool_of_tomorrow"):
            self.assertEqual(self.call(name, args), (name, args, "/work"))

    def test_strange_arguments_do_not_raise(self):
        for name in ("write_file", "patch", "terminal", "execute_code", "process_manage", None, 7):
            for args in (None, [], "text", {}, {"path": 7, "command": None, "patch": ["x"], "workdir": 3}):
                with self.subTest(name=name, args=args):
                    self.assertIsInstance(self.call(name, args)[1], dict)

    def test_outcome(self):
        ok = common.canonical_response({"extra": {"result": '{"output": "hi", "exit_code": 0}', "status": "ok"}})
        self.assertEqual(ok, {"output": "hi", "exit_code": 0})
        bad = common.canonical_response({"extra": {"result": "boom", "status": "error", "error_message": "no"}})
        self.assertEqual((bad["output"], bad["error"]), ("boom", "no"))


class CallId(unittest.TestCase):
    def setUp(self):
        cache = tempfile.mkdtemp(prefix="hermes-ids-")
        self.addCleanup(shutil.rmtree, cache, True)
        patcher = mock.patch.object(common, "CACHE_DIR", Path(cache))
        patcher.start()
        self.addCleanup(patcher.stop)

    @staticmethod
    def payload(command, native="call_1"):
        return {"tool_name": "terminal", "tool_input": {"command": command}, "session_id": "s",
                "extra": {"tool_call_id": native} if native else {}}

    def test_pre_and_post_agree(self):
        pre = common.tool_use_id(self.payload("ls"), claim=False)
        self.assertTrue(pre.startswith("call_1-"))
        self.assertEqual(common.tool_use_id(self.payload("ls"), claim=True), pre)

    def test_another_call_under_the_same_native_id_is_another_call(self):
        # The canonical hook replays its first answer for an id it has seen.
        self.assertNotEqual(common.tool_use_id(self.payload("ls"), claim=False),
                            common.tool_use_id(self.payload("rm x"), claim=False))

    def test_calls_without_an_id_are_paired_once_and_in_order(self):
        call = self.payload("ls", native="")
        first, second = (common.tool_use_id(call, claim=False) for _ in range(2))
        self.assertNotEqual(first, second)
        self.assertEqual([common.tool_use_id(call, claim=True) for _ in range(3)], [first, second, ""])

    def test_a_refused_call_leaves_no_id_behind(self):
        call = self.payload("ls", native="")
        common.forget_tool_use_id(call, common.tool_use_id(call, claim=False))
        self.assertEqual(common.tool_use_id(call, claim=True), "")


class Identity(unittest.TestCase):
    def test_order(self):
        env = {"DASHCLAW_AGENT_ID": "claude-code"}
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(common.resolve_agent_id([]), "hermes")
            os.environ["DASHCLAW_HERMES_AGENT_ID"] = "ops"
            self.assertEqual(common.resolve_agent_id([]), "ops")
            self.assertEqual(common.resolve_agent_id(["--agent-id", "argv"]), "argv")
            os.environ["DASHCLAW_LIVENESS_PROBE_AGENT_ID"] = "probe"
            self.assertEqual(common.resolve_agent_id(["--agent-id=argv"]), "probe")


class Timers(unittest.TestCase):
    def test_each_timer_is_shorter_than_the_one_around_it(self):
        pre = load(ADAPTERS / "dashclaw_pretool_hermes.py", "pretool_hermes_timers")
        plugin = load(REPO / "plugins" / "dashclaw" / ".hermes-plugin" / "__init__.py", "hermes_plugin_timers")
        text = SNIPPET.read_text(encoding="utf-8")
        entry = text[text.index("  pre_tool_call:"):text.index("  post_tool_call:")]
        hook_timeout = int(re.search(r"timeout: (\d+)", entry).group(1))
        limit = int(re.search(r"^HOOK_LIMIT=(\d+)", (REPO / "scripts/install-hermes-plugin.sh").read_text(encoding="utf-8"),
                              re.MULTILINE).group(1))
        self.assertLess(pre.MAX_APPROVAL_WAIT_SECONDS, pre.DELEGATE_TIMEOUT_SECONDS)
        self.assertLess(pre.DELEGATE_TIMEOUT_SECONDS, hook_timeout)
        self.assertLessEqual(hook_timeout, 300)  # Hermes cuts anything longer
        self.assertLess(hook_timeout, limit)
        self.assertEqual((plugin.MIN_HOOK_TIMEOUT, plugin.MIN_CALLBACK_TIMEOUT), (hook_timeout, limit))

    def test_a_longer_approval_wait_is_shortened(self):
        pre = load(ADAPTERS / "dashclaw_pretool_hermes.py", "pretool_hermes_wait")
        for asked, used in (("3600", "240"), ("60", "60"), ("soon", "soon")):
            with mock.patch.dict(os.environ, {"DASHCLAW_APPROVAL_TIMEOUT": asked}):
                self.assertEqual(pre._environment("hermes")["DASHCLAW_APPROVAL_TIMEOUT"], used)


class Snippet(unittest.TestCase):
    def test_the_matcher_covers_what_acts_and_skips_what_reads(self):
        text = SNIPPET.read_text(encoding="utf-8")
        matchers = re.findall(r'matcher: "(.+)"', text)
        self.assertEqual(len(matchers), 2)
        self.assertEqual(matchers[0], matchers[1])
        for tool in ACTING_TOOLS:
            self.assertTrue(re.fullmatch(matchers[0], tool), tool)
        for tool in READING_TOOLS:
            self.assertIsNone(re.fullmatch(matchers[0], tool), tool)
        self.assertEqual(text.count("fail_closed: true"), 1)


class Doctor(unittest.TestCase):
    """`hermes dashclaw doctor` has to notice a seam that is not one."""

    COMMAND = "python /r/.hermes/hooks/dashclaw_pretool_hermes.py"

    @classmethod
    def setUpClass(cls):
        cls.plugin = load(REPO / "plugins" / "dashclaw" / ".hermes-plugin" / "__init__.py", "hermes_plugin")

    def failing(self, entry=None, accepted=True, **config):
        good = {"matcher": "^(?!read_file$).+$", "command": self.COMMAND, "timeout": 300, "fail_closed": True}
        config = {"hooks": {"pre_tool_call": [dict(good, **(entry or {}))]}, "plugins": {"hook_callback_timeout": 330}, **config}
        pairs = {("pre_tool_call", self.COMMAND)} if accepted else set()
        return [label for label, ok, _ in self.plugin._seam_checks(config, pairs) if not ok]

    def test_each_gap_is_reported(self):
        self.assertEqual(self.failing(), [])
        self.assertEqual(self.failing(accepted=False), ["hook accepted in Hermes"])
        self.assertEqual(self.failing(accepted=False, hooks_auto_accept=True), [])
        self.assertEqual(self.failing({"matcher": "^(Bash|Edit|Write|terminal)$"}), ["matcher covers Hermes's own tools"])
        self.assertEqual(self.failing({"matcher": "("}), ["matcher covers Hermes's own tools"])
        self.assertEqual(self.failing({"matcher": None}), [])
        self.assertEqual(self.failing({"fail_closed": False}), ["fail_closed is on"])
        self.assertEqual(self.failing({"timeout": 60}), ["hook timeout covers the approval wait"])
        self.assertEqual(self.failing(plugins={}), ["plugins.hook_callback_timeout covers the approval wait"])
        self.assertEqual(self.failing(plugins={"hook_callback_timeout": 0}), [])
        for nothing in (None, [], {}, {"hooks": {}}, {"hooks": []}, {"hooks": {"pre_tool_call": [{"command": "mine"}]}}):
            self.assertEqual([c[:2] for c in self.plugin._seam_checks(nothing)], [("pre_tool_call hook configured", False)])

    def test_hermes_can_run_the_command(self):
        # Hermes calls setup_fn(parser) and handler_fn(parsed arguments). With
        # setup_fn=None it dropped the commands of every plugin without a word.
        import argparse

        registered = {}

        class Context:
            def register_cli_command(self, **entry):
                registered.update(entry)

        self.plugin.register(Context())
        parser = argparse.ArgumentParser()
        registered["setup_fn"](parser)
        with mock.patch.object(self.plugin, "_cli_doctor", return_value=0) as doctor, mock.patch("builtins.print"):
            self.assertEqual(registered["handler_fn"](parser.parse_args(["doctor"])), 0)
            doctor.assert_called_once()
            self.assertEqual(registered["handler_fn"](parser.parse_args([])), 2)


class EndToEnd(unittest.TestCase):
    """The shipped adapters as Hermes runs them, against a guard that blocks a
    path the way the server's protected_path policy does."""

    def setUp(self):
        self.work = os.path.realpath(tempfile.mkdtemp(prefix="hermes-e2e-"))
        self.addCleanup(shutil.rmtree, self.work, True)
        self.guards, self.patches, self.protected = [], [], None
        case = self

        class Server(BaseHTTPRequestHandler):
            def answer(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                hit = False
                if self.command == "POST" and self.path.startswith("/api/guard"):
                    case.guards.append(body)
                    hit = case.protected and case.protected in [body.get("target"), *(body.get("write_paths") or [])]
                elif self.command == "PATCH":
                    case.patches.append((self.path, body))
                reply = json.dumps({"decision": "block" if hit else "allow", "reasons": ["protected"],
                                    "action_id": "act_%d" % len(case.guards)}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

            do_GET = do_POST = do_PATCH = answer

            def log_message(self, *_args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_") and k != "TERMINAL_CWD"}
        self.env.update(DASHCLAW_BASE_URL="http://127.0.0.1:%d" % server.server_port, DASHCLAW_API_KEY="k",
                        DASHCLAW_HOOK_MODE="enforce", DASHCLAW_DISABLE_DOTENV="1", NO_PROXY="127.0.0.1",
                        HOME=self.work, USERPROFILE=self.work)

    def hook(self, which, tool, tool_input, **extra):
        payload = {"hook_event_name": "%s_tool_call" % which, "tool_name": tool, "tool_input": tool_input,
                   "session_id": "s-" + os.path.basename(self.work), "cwd": self.work, "extra": {"tool_call_id": "c1", **extra}}
        proc = subprocess.run([sys.executable, str(ADAPTERS / ("dashclaw_%stool_hermes.py" % which))],
                              input=json.dumps(payload), capture_output=True, text=True, env=self.env, cwd=self.work, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_a_protected_file_is_held_whichever_tool_writes_it(self):
        self.protected = os.path.join(self.work, "secret.txt")
        for tool, tool_input in (
            ("write_file", {"path": "secret.txt", "content": "x"}),
            ("patch", {"mode": "replace", "path": "secret.txt", "old_string": "a", "new_string": "b"}),
            ("patch", {"mode": "patch", "patch": "*** Begin Patch\n*** Add File: ok.txt\n+x\n*** Move File: b -> secret.txt\n*** End Patch"}),
            ("terminal", {"command": "echo x > secret.txt"}),
        ):
            with self.subTest(tool=tool, tool_input=tool_input):
                answer = self.hook("pre", tool, tool_input)
                self.assertEqual(answer.get("decision"), "block")
                self.assertIn("protected", answer["reason"])
        self.assertEqual({g["agent_id"] for g in self.guards}, {"hermes"})
        self.assertEqual(self.hook("pre", "write_file", {"path": "other.txt", "content": "x"}), {})

    def test_the_post_hook_closes_the_row_the_pre_hook_opened(self):
        call = {"path": "a.txt", "content": "x"}
        self.assertEqual(self.hook("pre", "write_file", call), {})
        self.assertEqual(self.hook("post", "write_file", call, status="ok", result="{}"), {})
        closed = [body for path, body in self.patches if path.endswith("/act_1")]
        self.assertTrue(closed, self.patches)
        self.assertEqual(closed[-1].get("status"), "completed")

    def test_the_probe_does_not_report_as_the_real_agent(self):
        self.env["DASHCLAW_LIVENESS_PROBE_AGENT_ID"] = "smoke-liveness-probe"
        self.env["DASHCLAW_HERMES_AGENT_ID"] = "ops"
        self.hook("pre", "write_file", {"path": "a.txt", "content": "x"})
        self.assertEqual(self.guards[0]["agent_id"], "smoke-liveness-probe")


if __name__ == "__main__":
    unittest.main()
