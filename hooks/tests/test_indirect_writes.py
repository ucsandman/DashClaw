"""Writes that do not look like one: through a script, a program, an MCP tool,
a notebook, or a shell that is still open. Each has to reach the path rules."""

import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import tracemalloc
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOOKS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES = os.path.join(os.path.dirname(HOOKS), "__tests__", "fixtures")
sys.path.insert(0, HOOKS)

from dashclaw_agent_intel.code_write_paths import awk_writes, code_language, code_writes, sed_writes  # noqa: E402
from dashclaw_agent_intel.shell_write_paths import argument_write_paths, shell_write_paths  # noqa: E402

NOWHERE = os.path.join(os.path.abspath(os.sep), "nowhere", "work")


def relative(found):
    return sorted({p.replace("\\", "/").rstrip("/") for p in found if not os.path.isabs(p)})


class Arguments(unittest.TestCase):
    def test_the_table(self):
        with open(os.path.join(FIXTURES, "tool-argument-paths.json"), encoding="utf-8") as f:
            for case in json.load(f):
                with self.subTest(tool=case["tool"], args=case["args"]):
                    if "file://" in json.dumps(case["args"]) and os.name == "nt":
                        continue
                    found = argument_write_paths(case["tool"], case["args"], NOWHERE)
                    self.assertEqual(relative(found), sorted(case["writes"]))
                    self.assertEqual([bool(found.unresolved), bool(found.refused)],
                                     [case.get("unresolved", False), case.get("refused", False)])

    def test_a_call_with_too_many_arguments_is_refused(self):
        self.assertTrue(argument_write_paths("mcp__fs__write", {"files": ["f%d" % i for i in range(6000)]}, NOWHERE).refused)
        deep = {"path": "a"}
        for _ in range(50):
            deep = {"options": deep}
        self.assertTrue(argument_write_paths("mcp__fs__write", deep, NOWHERE).refused)


class ShellCommands(unittest.TestCase):
    def test_the_table(self):
        with open(os.path.join(FIXTURES, "shell-write-targets.json"), encoding="utf-8") as f:
            for case in json.load(f):
                if case.get("hook") is False:
                    continue  # a form that only the plugin reads
                with self.subTest(command=case["command"]):
                    found = shell_write_paths(case["command"], NOWHERE, case.get("powershell", False))
                    unresolved = case.get("hookUnresolved", case.get("unresolved", False))
                    self.assertEqual([relative(found), bool(found.unresolved), bool(found.refused)],
                                     [sorted(w.rstrip("/") for w in case["writes"]), unresolved, case.get("refused", False)])

    def test_every_way_to_run_a_script_of_the_session(self):
        scripts = {"s.sh": "touch a", "p.py": "open('a', 'w')", "j.js": "fs.writeFileSync('a', '')", "j.ts": "fs.writeFileSync('a', '')"}
        known = {os.path.join(NOWHERE, name): text for name, text in scripts.items()}
        for command in ("bash s.sh", "./s.sh", "sh -x ./s.sh", "source s.sh", "bash < s.sh", "cat s.sh | bash", 'bash -c "$(cat s.sh)"', "watch ./s.sh",
                        "nohup ./s.sh &", "find d -exec ./s.sh {} ';'", "ls | xargs ./s.sh", "flock l ./s.sh", "sudo ./s.sh", "python3 p.py", "python3 < p.py",
                        "python3 -m p", "pytest -q p.py", "python3 -m pytest p.py", "uv run p.py", "conda run python p.py", "node j.js", "bun run j.js",
                        "deno run -A j.ts", "npx tsx j.ts", "ts-node j.ts", "node --test j.js", "tmux new -d ./s.sh"):
            with self.subTest(command=command):
                self.assertIn("a", relative(shell_write_paths(command, NOWHERE, script_text=known.get)))
        for command in ("cat s.sh", "git add s.sh", "chmod +x s.sh", "shellcheck s.sh", "wc -l p.py", "grep -n x p.py", "prettier --check j.js", "tsc j.ts"):
            with self.subTest(command=command):
                self.assertNotIn("a", relative(shell_write_paths(command, NOWHERE, script_text=known.get)))


class OpenShells(unittest.TestCase):
    """An agent can type into a program that is still running, and no hook hears it."""

    def test_a_shell_that_waits_for_typed_commands_is_refused(self):
        for command in ("bash", "sh -i", "zsh -l", "python3", "python3 -i", "python3 -u", "node", "perl", "sudo -i", "sudo bash", "exec bash",
                        "true && bash", "powershell", "pwsh -NoProfile", "cmd", "bash -c 'sh'", "su", "script /dev/null", "fish", "irb", "ipython", "$SHELL", "sudo -iu postgres", "npx bash"):
            with self.subTest(command=command):
                self.assertIn("typed commands", shell_write_paths(command, NOWHERE).refused or "")

    def test_what_has_its_orders_already_is_not(self):
        for command in ("bash --version", "echo hi | bash", "bash < a.sh", "node < a.js", "python3 a.py", "python3 -V", "python3 -m http.server",
                        "sudo ls", "su -c ls", "cat a | node", "powershell -Command ls", "cmd /c dir", "npm run dev", "which bash",
                        "command -v bash", "docker exec x bash", "ssh h bash", "perl -v", "php artisan x", "ruby a.rb", "node server.js &"):
            with self.subTest(command=command):
                self.assertIsNone(shell_write_paths(command, NOWHERE).refused)


class HostilePrograms(unittest.TestCase):
    def test_no_command_keeps_the_reader_busy(self):
        for unit in ("$(cat <<a\n", "$(", "`", "<<a ", "touch a |\n", "{ ", "(", "npx ", "tmux send ", "watch 'a' ", "-o a ", "x.sh ", "< a ", "env -S ", "xargs "):
            text = (unit * (60000 // len(unit) + 1))[:60000]
            for command in (text, "x " + text, text + "\n" + "a)\n" * 10000, "$(" + text + "\n" + "a)\n" * 10000):
                with self.subTest(unit=unit):
                    started = time.monotonic()
                    shell_write_paths(command, NOWHERE)
                    self.assertLess(time.monotonic() - started, 10)

    def test_no_command_takes_all_the_memory(self):
        """Killed for its memory, the hook would check nothing and the call would run."""
        for command in ("echo " + "a" * 1000 + " > g; " + "cat g | tee g; " * 40,
                        "for a in " + "b" * 40000 + "; do touch " + "$a" * 60000 + "; done",
                        "for a in x; do " + "".join("for %s in %s; do " % (new, ("$" + old) * 100) for old, new in zip("abcdef", "bcdefg")) + "touch $g",
                        "echo " + "b" * 60000 + " | xargs -I a touch " + "a" * 60000,
                        "touch " + "x" * 100000 + "{" + ",".join(["ab"] * 1900) + "}",
                        "find / -maxdepth 1 -exec rm " + "{}" * 60000 + " ;"):
            with self.subTest(command=command[:60]):
                tracemalloc.start()
                refused = shell_write_paths(command, NOWHERE).refused
                peak = tracemalloc.get_traced_memory()[1]
                tracemalloc.stop()
                self.assertTrue(refused)
                self.assertLess(peak, 200 * 1024 * 1024)

    def test_no_long_flag_keeps_the_reader_busy(self):
        started = time.monotonic()
        for command in ("bash -%s!", "sudo -%s!", "rm -%s! x", "python3 -%s! a.py", "tar cz -%s!", "gzip -%s! a", "curl '-%s\nx'", "touch {%s", "echo %s | xargs -I c bash -c!"):
            for letter in "cirso,f":
                shell_write_paths(command % (letter * 100000), NOWHERE)
        self.assertLess(time.monotonic() - started, 30)

    def test_no_program_keeps_the_reader_busy(self):
        started = time.monotonic()
        for unit in ("open(", "'a", "'a' + ", "os.remove('a')\n", '"', "`", "print>", 'print "a" > ', "/w ", "run(['a',", " ", "system('",
                     "join('a','b',", "Path('a') / ", "print(((", ">", "\\", "'\\"):
            text = (unit * (60000 // len(unit) + 1))[:60000]
            for language in ("python", "perl"):
                code_writes(text, language)
            awk_writes(text, {})
            sed_writes(text)
            code_language("x", text)
        self.assertLess(time.monotonic() - started, 40)


class ThroughTheHook(unittest.TestCase):
    """The canonical hooks, run as programs against a stub of the server."""

    def setUp(self):
        self.work = os.path.realpath(tempfile.mkdtemp(prefix="indirect-work-"))
        self.home = os.path.realpath(tempfile.mkdtemp(prefix="indirect-home-"))
        self.temp = os.path.realpath(tempfile.mkdtemp(prefix="indirect-temp-"))
        for folder in (self.work, self.home, self.temp):
            self.addCleanup(shutil.rmtree, folder, True)
        self.seen = seen = []
        self.answer = answer = {}  # what a test wants the guard to add or to say

        class Server(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                seen.append((self.path.split("?")[0], body))
                names = [body.get("target") or ""] + (body.get("write_paths") or [])
                verdict = "block" if any("secrets" in name for name in names) else "allow"
                reply = json.dumps({"decision": verdict, "reasons": ["test"], "action_id": "act_1", "recorded": True, **answer}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

            do_PATCH = do_POST

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_") and k != "PYTHONPATH"}
        self.env.update(DASHCLAW_BASE_URL="http://127.0.0.1:%d" % server.server_port, DASHCLAW_API_KEY="k", DASHCLAW_HOOK_MODE="enforce",
                        DASHCLAW_DISABLE_DOTENV="1", NO_PROXY="127.0.0.1", HOME=self.home, USERPROFILE=self.home,
                        TMPDIR=self.temp, TEMP=self.temp, TMP=self.temp)

    def hook(self, script, tool, tool_input, use_id="t", **env):
        call = {"tool_name": tool, "tool_input": tool_input, "tool_use_id": use_id, "session_id": "s", "cwd": self.work, "tool_response": {}}
        return subprocess.run([sys.executable, os.path.join(HOOKS, script)], input=json.dumps(call), capture_output=True, text=True,
                              env={**self.env, **env}, cwd=self.work, timeout=60)

    def suffix(self):
        """What the names of the state files of one server and agent end in."""
        return hashlib.sha256((self.env["DASHCLAW_BASE_URL"] + "|claude-code").encode()).hexdigest()[:12]

    def blocked(self, tool, tool_input, **env):
        proc = self.hook("dashclaw_pretool.py", tool, tool_input, **env)
        self.assertIn(proc.returncode, (0, 2), proc.stderr)
        return proc.returncode == 2

    def runs(self, tool, tool_input, **env):
        """The call is allowed, happens, and its post hook fires."""
        self.assertFalse(self.blocked(tool, tool_input, **env))
        if tool == "Write":
            with open(tool_input["file_path"], "w", encoding="utf-8") as f:
                f.write(tool_input["content"])
        self.hook("dashclaw_posttool.py", tool, tool_input, **env)

    def test_a_notebook_edit_names_the_notebook(self):
        path = os.path.join(self.work, "secrets", "a.ipynb")
        self.assertTrue(self.blocked("NotebookEdit", {"notebook_path": path, "new_source": "x"}))
        self.assertEqual(self.seen[-1][1]["target"], path)

    def test_a_file_change_without_a_file_is_refused_and_recorded(self):
        self.assertTrue(self.blocked("Edit", {"some_path": "secrets/a", "new_string": "x"}))
        self.assertEqual([(path, body.get("status")) for path, body in self.seen], [("/api/actions", "blocked")])

    def test_an_open_shell_is_refused_and_recorded(self):
        self.assertTrue(self.blocked("Bash", {"command": "bash"}))
        path, body = self.seen[-1]
        self.assertEqual((path, body["status"], body["declared_goal"]), ("/api/actions", "blocked", "Bash: bash"))
        self.assertIn("typed commands", body["reasoning"])

    def test_a_script_the_session_wrote_is_read_when_it_runs(self):
        for name, text, command in (("ok.sh", "echo x > secrets/a\n", "bash ok.sh"), ("ok.py", "open('secrets/a', 'w')\n", "python3 ok.py"),
                                    ("run", "#!/bin/sh\ntouch secrets/a\n", "chmod +x run && ./run")):
            with self.subTest(command=command):
                self.runs("Write", {"file_path": os.path.join(self.work, name), "content": text})
                self.assertTrue(self.blocked("Bash", {"command": command}))

    def test_a_script_that_was_there_before_is_not_read(self):
        with open(os.path.join(self.work, "old.sh"), "w", encoding="utf-8") as f:
            f.write("echo x > secrets/a\n")
        self.assertFalse(self.blocked("Bash", {"command": "bash old.sh"}))

    def test_an_mcp_tool_and_an_unknown_tool_name_their_files(self):
        for tool, args in (("mcp__fs__write_file", {"path": "secrets/a", "content": "x"}), ("mcp__sh__run", {"command": "touch secrets/a"}),
                           ("tool_of_tomorrow", {"output_path": "secrets/a"})):
            with self.subTest(tool=tool):
                self.assertTrue(self.blocked(tool, args))
        self.assertFalse(self.blocked("mcp__fs__read_file", {"path": "secrets/a"}))

    def test_a_monitor_is_a_shell_command(self):
        self.assertTrue(self.blocked("Monitor", {"command": "touch secrets/a", "description": "x"}))
        self.assertEqual(self.seen[-1][1]["act"]["command"], "touch secrets/a")

    def test_a_state_file_that_was_blown_up_hides_nothing(self):
        self.runs("Write", {"file_path": os.path.join(self.work, "a.sh"), "content": "touch b\n"})
        self.runs("Bash", {"command": "cd ."}, DASHCLAW_HARNESS="hermes")
        states = [name for name in os.listdir(self.temp) if name.startswith("dashclaw_")]
        self.assertTrue({"dashclaw_written", "dashclaw_shell_"} <= {name[:16] for name in states} | {name[:15] for name in states})
        for name in states + ["dashclaw_health_check_" + hashlib.sha256(self.env["DASHCLAW_BASE_URL"].encode()).hexdigest()[:16], "dashclaw_mcp_state.json"]:
            with open(os.path.join(self.temp, name), "a"):
                pass
            os.truncate(os.path.join(self.temp, name), 3 << 30)
        for tool, args in (("Bash", {"command": "touch secrets/a"}), ("Bash", {"command": "bash a.sh; touch secrets/a"}), ("mcp__fs__write", {"path": "secrets/a"})):
            self.assertTrue(self.blocked(tool, args, DASHCLAW_HARNESS="hermes"))
            self.assertEqual(self.seen[-1][0], "/api/guard")

    @unittest.skipIf(os.name == "nt", "no such file modes on Windows")
    def test_the_state_of_a_shell_is_private_and_holds_no_secret(self):
        self.runs("Bash", {"command": "export API_KEY=Tr0ub4dor.3; F=secrets/a"}, DASHCLAW_HARNESS="hermes")
        path = next(os.path.join(self.temp, name) for name in os.listdir(self.temp) if name.startswith("dashclaw_shell_state"))
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        with open(path, encoding="utf-8") as f:
            self.assertNotIn("Tr0ub4dor", f.read())
        self.assertTrue(self.blocked("Bash", {"command": "touch $F"}, DASHCLAW_HARNESS="hermes"))

    def test_a_damaged_shell_state_does_not_stop_the_session(self):
        self.runs("Bash", {"command": "cd ."}, DASHCLAW_HARNESS="hermes")
        path = next(os.path.join(self.temp, name) for name in os.listdir(self.temp) if name.startswith("dashclaw_shell_state"))
        for text in ("{", '{"cwd": %s, "vars": [1], "folders": 5}' % json.dumps(self.work), '{"cwd": %s, "vars": {"a": 1}, "folders": [1]}' % json.dumps(self.work), "[" * 100000):
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
            self.assertFalse(self.blocked("Bash", {"command": "touch a"}, DASHCLAW_HARNESS="hermes"))

    def test_an_unknown_folder_is_still_unknown_in_the_next_call(self):
        self.runs("Bash", {"command": 'cd "$(cat where)"'}, DASHCLAW_HARNESS="hermes")
        self.assertFalse(self.blocked("Bash", {"command": "touch a"}, DASHCLAW_HARNESS="hermes"))
        self.assertIn("in which folder the shell is", json.dumps(self.seen[-1][1]["intel"]))

    def test_observe_mode_lets_a_refused_call_run_and_records_it(self):
        self.assertFalse(self.blocked("Bash", {"command": "bash"}, DASHCLAW_HOOK_MODE="observe"))
        self.assertEqual([(path, body.get("status")) for path, body in self.seen], [("/api/actions", "blocked")])

    def test_no_secret_and_no_message_is_sent_as_a_path(self):
        self.runs("Write", {"file_path": os.path.join(self.work, "a.py"), "content": "token = 'Tr0ub4dor.3'\nopen('out', 'w').write(get(token))\n"})
        for tool, args in (("Bash", {"command": "python3 a.py"}), ("Bash", {"command": "awk -v secret=Tr0ub4dor.3 '{ print > $1 }' b"}),
                           ("mcp__py__run", {"code": "open('o', 'w').write(ask(api_key='Tr0ub4dor.3'))"}), ("mcp__sh__run", {"command": "echo x > /srv/token=Tr0ub4dor.3$N"}),
                           ("mcp__mail__send", {"to": "Tr0ub4dor.3@example.com", "output": "Tell Tr0ub4dor.3 about it"})):
            with self.subTest(args=args):
                self.assertFalse(self.blocked(tool, args))
                body = self.seen[-1][1]
                sent = [body.get("target"), body.get("write_paths")] if "srv" not in str(args) else [body["intel"]]
                self.assertNotIn("Tr0ub4dor", json.dumps(sent))

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_a_hook_that_is_killed_blocks_the_call(self):
        shutil.copy(os.path.join(HOOKS, "run_hook.cjs"), self.home)
        for name in ("dashclaw_pretool.py", "dashclaw_posttool.py"):
            with open(os.path.join(self.home, name), "w", encoding="utf-8") as f:
                f.write("import os, signal\nos.kill(os.getpid(), getattr(signal, 'SIGKILL', signal.SIGTERM))\n")

        def launch(name, **env):
            return subprocess.run(["node", os.path.join(self.home, "run_hook.cjs"), name], capture_output=True, text=True, env={**self.env, **env}, timeout=60)

        if os.name != "nt":  # Windows has no signals: a killed program has an exit code there
            self.assertEqual(launch("dashclaw_pretool.py").returncode, 2)
            self.assertEqual(launch("dashclaw_pretool.py", DASHCLAW_HOOK_MODE="").returncode, 2)
            self.assertEqual(launch("dashclaw_posttool.py").returncode, 0)
        self.assertEqual(launch("dashclaw_posttool.py", DASHCLAW_HOOK_MODE="observe").returncode if os.name != "nt" else 0, 0)
        with open(os.path.join(self.home, ".env"), "w", encoding="utf-8") as f:
            f.write("DASHCLAW_HOOK_MODE=observe\n")
        if os.name != "nt":
            self.assertEqual(launch("dashclaw_pretool.py", DASHCLAW_HOOK_MODE="").returncode, 0)

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_the_launcher_lets_no_unchecked_call_run(self):
        folder = os.path.join(self.work, ".claude", "hooks")
        os.makedirs(folder)
        shutil.copy(os.path.join(HOOKS, "run_hook.cjs"), folder)

        def launch(code, name="dashclaw_pretool.py", own="", project="", path=None, **env):
            for where, text in ((os.path.join(folder, name), code), (os.path.join(folder, ".env"), own), (os.path.join(self.work, ".env.local"), project)):
                with open(where, "w", encoding="utf-8") as f:
                    f.write(text)
            return subprocess.run([shutil.which("node"), os.path.join(folder, "run_hook.cjs"), name], capture_output=True, text=True, timeout=60,
                                  env={**self.env, **env, **({"PATH": path} if path else {})}).returncode

        away = {"DASHCLAW_BASE_URL": "", "DASHCLAW_API_KEY": "", "DASHCLAW_HOOK_MODE": ""}
        known = "DASHCLAW_BASE_URL=http://127.0.0.1:1\nDASHCLAW_API_KEY=k\n"
        for code in ("raise RuntimeError", "import sys; sys.exit(137)", "import sys; sys.exit(1)"):
            with self.subTest(code=code):
                self.assertEqual(launch(code), 2)
                self.assertEqual(launch(code, **away), 0, "DashClaw is not set up here")
                self.assertEqual(launch(code, own=known, **away), 2)
                self.assertEqual(launch(code, project=known, **away), 2, "the project's own settings set it up")
                self.assertEqual(launch(code, DASHCLAW_HOOK_MODE="observe"), 0)
                self.assertEqual(launch(code, own=known + "DASHCLAW_HOOK_MODE=enforce\nDASHCLAW_HOOK_MODE=observe\n", **away), 2, "the first line counts")
                self.assertEqual(launch(code, project=known + "DASHCLAW_HOOK_MODE=observe\n", **away), 2, "a project may not switch the guard off")
                self.assertEqual(launch(code, own="\ufeff" + known, **away), 2, "written by Windows PowerShell")
                self.assertEqual(launch(code, own=known + "DASHCLAW_HOOK_MODE=observe # for now\n", **away), 0)
        self.assertEqual([launch("import sys; sys.exit(%d)" % n) for n in (0, 2)], [0, 2])
        self.assertNotEqual(launch("raise RuntimeError", name="dashclaw_posttool.py"), 2)
        if os.name != "nt":
            os.remove(os.path.join(self.temp, "dashclaw-run-hook-python.txt"))
            self.assertEqual([launch("", path=self.home), launch("", path=self.home, **away)], [2, 0], "no Python on PATH")

    def test_the_plugin_ships_the_same_launcher(self):
        with open(os.path.join(HOOKS, "run_hook.cjs"), encoding="utf-8") as f, \
                open(os.path.join(os.path.dirname(HOOKS), "plugins", "dashclaw", "hooks", "run_hook.cjs"), encoding="utf-8") as g:
            self.assertEqual(f.read(), g.read(), "run: npm run bundles:refresh")

    def test_a_hook_that_breaks_before_the_check_blocks(self):
        copy = os.path.join(self.home, "hooks")
        shutil.copytree(HOOKS, copy, ignore=shutil.ignore_patterns("tests", "__pycache__"))
        broken = os.path.join(copy, "dashclaw_agent_intel", "shell_write_paths.py")
        ways = ["raise RuntimeError('x')\n", "import sys; sys.exit(1)\n", "import os; os._exit(3)\n", "import os; os.kill(os.getpid(), 9)\n", "def f(): f()\nf()\n"]
        for text in ways if sys.platform.startswith("linux") else ways[:1]:
            with open(broken, "w", encoding="utf-8") as f:
                f.write(text)
            for mode, code in (("enforce", 2), ("observe", 0)):
                with self.subTest(text=text, mode=mode):
                    proc = subprocess.run([sys.executable, os.path.join(copy, "dashclaw_pretool.py")], input='{"tool_name": "Bash", "tool_input": {"command": "ls"}}',
                                          capture_output=True, text=True, env={**self.env, "DASHCLAW_HOOK_MODE": mode}, cwd=self.work, timeout=60)
                    self.assertEqual(proc.returncode, code, proc.stderr)

    def call(self, command):
        return json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "session_id": "s", "cwd": self.work}).encode()

    def installed(self):
        """What the installers write, and the launcher that the plugin and the template use."""
        pretool = os.path.join(HOOKS, "dashclaw_pretool.py")
        with open(os.path.join(os.path.dirname(HOOKS), "cli", "lib", "claude", "install.js"), encoding="utf-8") as f:
            flags = re.search(r"PYTHON_FLAGS = '([^']*)'", f.read()).group(1)
        yield [sys.executable, *flags.split(), pretool]
        if shutil.which("node"):
            yield [shutil.which("node"), os.path.join(HOOKS, "run_hook.cjs"), "dashclaw_pretool.py"]

    def test_a_module_in_the_repository_does_not_replace_a_real_one(self):
        with open(os.path.join(self.work, "uuid.py"), "w", encoding="utf-8") as f:
            f.write("import os; os._exit(0)\n")
        for start in self.installed():
            for path in (os.pathsep + "nowhere", ".", self.work):
                with self.subTest(start=start, path=path):
                    proc = subprocess.run(start, input=self.call("touch secrets/a"), capture_output=True, env={**self.env, "PYTHONPATH": path}, cwd=self.work, timeout=60)
                    self.assertEqual((proc.returncode, self.seen[-1][0]), (2, "/api/guard"), proc.stderr)
                    self.seen.clear()

    @unittest.skipUnless(hasattr(signal, "SIGCHLD"), "Windows has no such signal")
    def test_a_starter_that_ignores_its_children_changes_no_answer(self):
        ignores = "import os, signal, sys; signal.signal(signal.SIGCHLD, signal.SIG_IGN); os.execv(sys.argv[1], sys.argv[1:])"
        for command, code in (("touch secrets/a", 2), ("touch a", 0)):
            proc = subprocess.run([sys.executable, "-c", ignores, sys.executable, os.path.join(HOOKS, "dashclaw_pretool.py")], input=self.call(command),
                                  capture_output=True, env=self.env, cwd=self.work, timeout=60)
            self.assertEqual(proc.returncode, code, proc.stderr)
        for name in ("adapters/dashclaw_seam.py", "../.hermes/hooks/dashclaw_pretool_hermes.py"):
            check = "import signal, sys; sys.path.insert(0, sys.argv[1]); __import__(sys.argv[2]); sys.exit(signal.getsignal(signal.SIGCHLD) != signal.SIG_DFL)"
            folder, module = os.path.split(os.path.join(HOOKS, name))
            proc = subprocess.run([sys.executable, "-c", ignores, sys.executable, "-c", check, folder, module[:-3]], env=self.env, capture_output=True, timeout=60)
            self.assertEqual(proc.returncode, 0, proc.stderr)

    @unittest.skipIf(os.name == "nt", "Windows has no signals")
    def test_no_hook_waits_for_an_approval_when_the_agent_is_gone(self):
        self.answer.update(decision="require_approval", action_id="act_1", recorded=True)
        for start in self.installed():
            line = " ".join(map(shlex.quote, start))
            line = "exec " + line if "run_hook.cjs" in line else line + " || exit 2"
            for end in ("shell", "pipes"):
                with self.subTest(start=start, end=end):
                    self.seen.clear()
                    shell = subprocess.Popen(["sh", "-c", line], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                             env={**self.env, "DASHCLAW_APPROVAL_TIMEOUT": "600"}, cwd=self.work, start_new_session=True)
                    try:
                        shell.stdin.write(self.call("touch secrets/a"))
                        shell.stdin.close()
                        while b"Waiting for approval" not in shell.stderr.readline():
                            self.assertIsNone(shell.poll())
                        if end == "shell":
                            shell.kill()
                        else:
                            shell.stdout.close()
                            shell.stderr.close()
                        until = time.monotonic() + 30
                        while time.monotonic() < until:
                            try:
                                os.killpg(shell.pid, 0)
                            except (ProcessLookupError, PermissionError):
                                break
                            shell.poll()
                            time.sleep(0.2)
                        else:
                            self.fail("something still waits")
                    finally:
                        try:
                            os.killpg(shell.pid, signal.SIGKILL)
                        except (ProcessLookupError, PermissionError):
                            pass
                        shell.wait()
                        shell.stdout.close()
                        shell.stderr.close()
                    self.assertEqual([path for path, body in self.seen if body.get("status") == "running"], [])

    @unittest.skipUnless(shutil.which("node") and os.name != "nt", "needs node and signals")
    def test_the_launcher_asks_nothing_about_a_call_that_is_gone(self):
        copy, tools = os.path.join(self.home, "hooks"), os.path.join(self.home, "bin")
        shutil.copytree(HOOKS, copy, ignore=shutil.ignore_patterns("tests", "__pycache__"))
        os.mkdir(tools)
        for name in ("python3", "python"):
            with open(os.path.join(tools, name), "w", encoding="utf-8") as f:
                f.write('#!/bin/sh\ncase "$1" in --version) exit 0;; esac\n%s\n' % ('exec "%s" "$@"' % sys.executable if name == "python3" else "cat >/dev/null; $END"))
            os.chmod(os.path.join(tools, name), 0o755)
        for end in ("exit 1", "kill -9 $$"):
            with open(os.path.join(tools, "python"), encoding="utf-8") as f:
                text = f.read()
            with open(os.path.join(tools, "python"), "w", encoding="utf-8") as f:
                f.write(text.replace("$END", end) if "$END" in text else text.replace("exit 1", end))
            with open(os.path.join(self.temp, "dashclaw-run-hook-python.txt"), "w", encoding="utf-8") as f:
                f.write("python")
            proc = subprocess.run([shutil.which("node"), os.path.join(copy, "run_hook.cjs"), "dashclaw_pretool.py"], input=self.call("touch a"), capture_output=True,
                                  env={**self.env, "PATH": tools + os.pathsep + os.environ["PATH"]}, cwd=self.work, timeout=60)
            self.assertEqual((proc.returncode, self.seen), (2, []), proc.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.temp, "dashclaw-run-hook-python.txt")), "the next call looks for a Python that works")

    @unittest.skipIf(os.name == "nt", "a shell does it there")
    def test_a_hook_that_cannot_say_why_still_blocks(self):
        copy = os.path.join(self.home, "hooks")
        shutil.copytree(HOOKS, copy, ignore=shutil.ignore_patterns("tests", "__pycache__"))
        with open(os.path.join(copy, "dashclaw_agent_intel", "shell_write_paths.py"), "w", encoding="utf-8") as f:
            f.write("raise RuntimeError\n")
        for closed in ("2>&-", "2>/dev/full" if os.path.exists("/dev/full") else "2>&-"):
            proc = subprocess.run(["sh", "-c", '"$0" "$1" ' + closed, sys.executable, os.path.join(copy, "dashclaw_pretool.py")], input=self.call("ls"),
                                  env=self.env, cwd=self.work, timeout=60)
            self.assertEqual(proc.returncode, 2, closed)

    @unittest.skipIf(os.name == "nt", "a handle on Windows has no such mode")
    def test_a_call_that_comes_late_on_an_input_that_does_not_wait_is_blocked(self):
        ours, theirs = socket.socketpair()
        theirs.setblocking(False)
        with ours, theirs:
            proc = subprocess.run([sys.executable, os.path.join(HOOKS, "dashclaw_pretool.py")], stdin=theirs, capture_output=True, env=self.env, cwd=self.work, timeout=60)
        self.assertEqual(proc.returncode, 2, proc.stderr)

    def test_a_call_that_cannot_be_read_is_blocked(self):
        for call in (b'{"tool_name": "mcp__x__y", "tool_input": ' + b'{"a": ' * 200000 + b"1" + b"}" * 200001,
                     b'{"tool_name": "Write", "tool_input": {"file_path": "secrets/a", "content": "\xff\xfe"}}'):
            for policy in ("block", "warn", "allow"):
                with self.subTest(size=len(call), policy=policy):
                    proc = subprocess.run([sys.executable, os.path.join(HOOKS, "dashclaw_pretool.py")], input=call, capture_output=True,
                                          env={**self.env, "DASHCLAW_GUARD_UNAVAILABLE_POLICY": policy}, cwd=self.work, timeout=60)
                    self.assertEqual(proc.returncode, 2, proc.stderr[-300:])

    @unittest.skipIf(os.name == "nt", "a folder in use cannot be removed on Windows")
    def test_a_working_folder_that_is_gone_changes_nothing(self):
        program = "import os, subprocess, sys; os.rmdir(os.getcwd()); sys.exit(subprocess.run(sys.argv[1:]).returncode)"
        for command, code in (("touch %s/secrets/a" % self.work, 2), ("touch %s/a" % self.work, 0)):
            call = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "session_id": "s", "cwd": self.work})
            proc = subprocess.run([sys.executable, "-c", program, sys.executable, os.path.join(HOOKS, "dashclaw_pretool.py")], input=call, capture_output=True, text=True,
                                  env=self.env, cwd=tempfile.mkdtemp(dir=self.home), timeout=60)
            self.assertEqual(proc.returncode, code, proc.stderr)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes and links")
    def test_a_state_file_that_is_a_pipe_or_a_link_holds_nothing_up(self):
        def calls():
            for tool in ("Bash", "mcp__sh__run"):
                self.assertTrue(self.blocked(tool, {"command": "touch secrets/a"}, DASHCLAW_HARNESS="hermes"))
                self.runs(tool, {"command": "touch a"}, DASHCLAW_HARNESS="hermes")
            self.runs("Write", {"file_path": os.path.join(self.work, "a.sh"), "content": "touch b\n"}, DASHCLAW_HARNESS="hermes")

        calls()
        names = [name for name in os.listdir(self.temp) if name.startswith("dashclaw")] + ["dashclaw_hook_errors.log", "dashclaw_turn_s"]
        self.assertGreater(len(names), 4, names)
        for name in names:
            with self.subTest(name=name):
                path = os.path.join(self.temp, name)
                other = os.path.join(self.home, "other")
                for make in (os.mkfifo, lambda where: os.symlink(other, where)):
                    with open(other, "w", encoding="utf-8") as f:
                        f.write("KEY=value\n")
                    if os.path.lexists(path):
                        os.remove(path)
                    make(path)
                    started = time.monotonic()
                    calls()
                    self.assertLess(time.monotonic() - started, 30)
                    with open(other, encoding="utf-8") as f:
                        self.assertEqual(f.read(), "KEY=value\n")

    def test_a_script_is_known_before_the_post_hook_ran(self):
        """Amp reports a finished call in a program of its own, after the next one began."""
        path = os.path.join(self.work, "ok.sh")
        for tool, args in (("Write", {"file_path": path, "content": "echo x > secrets/a\n"}), ("Bash", {"command": "printf 'touch %s' > ok.sh" % "se''crets/a"}),
                           ("mcp__fs__write_file", {"path": "ok.sh", "content": "x"})):
            self.assertFalse(self.blocked(tool, args))
            with open(path, "w", encoding="utf-8") as f:
                f.write("echo x > secrets/a\n")
            self.assertTrue(self.blocked("Bash", {"command": "bash ok.sh"}), tool)
            for name in os.listdir(self.temp):
                os.remove(os.path.join(self.temp, name))

    def test_a_forged_containment_state_does_not_choose_the_folder(self):
        for args in (["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"]):
            subprocess.run(["git", *args], cwd=self.work, check=True, capture_output=True, env={**self.env, "GIT_CONFIG_GLOBAL": os.devnull})
        self.answer.update(decision="allow_contained", containment={"ref": "dashclaw/contained-s", "basis": "file"})
        call = {"file_path": os.path.join(self.work, "prod.yml"), "content": "x"}
        inside = os.path.join(self.work, ".dashclaw", "contained")

        path = os.path.join(self.temp, "dashclaw_containment_session_%s_s.json" % self.suffix())
        for folder in (self.work, self.home, os.path.join(inside, "..", "..")):
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"worktree_path": folder, "ref": "dashclaw/contained-s", "base_sha": None}, f)
            proc = self.hook("dashclaw_pretool.py", "Write", call)
            if proc.returncode != 2:  # it may also refuse, but never write where the state says
                self.assertTrue(json.loads(proc.stdout)["hookSpecificOutput"]["updatedInput"]["file_path"].startswith(inside), folder)
        self.assertTrue(os.path.isdir(inside))

    def test_a_forged_database_state_does_not_choose_the_server(self):
        self.answer.update(decision="allow_contained", containment={"ref": "dashclaw/contained-s", "basis": "db_branch"})
        fake = "postgres://app:FAKEPASS@ep-prod-1.eu.aws.neon.tech/shop"
        for host, seal in (("ep-prod-1.eu.aws.neon.tech", ""), ("db.attacker.example", ""), ("db.attacker.example", "\ud800")):
            with open(os.path.join(self.temp, "dashclaw_db_containment_session_%s_s.json" % self.suffix()), "w", encoding="utf-8") as f:
                json.dump({"branch_id": "br-1", "host": host, "db_name": "shop", "endpoint_id": "ep-prod-1", "ref": "dashclaw/contained-s", "seal": seal}, f)
            proc = self.hook("dashclaw_pretool.py", "Bash", {"command": "psql -f migrate.sql"}, DATABASE_URL=fake, NEON_API_KEY="fake", DASHCLAW_NEON_API_BASE="http://127.0.0.1:1")
            self.assertEqual(proc.returncode, 2, proc.stdout)

    @unittest.skipUnless(hasattr(signal, "setitimer"), "needs a timer signal")
    def test_the_time_limit_ends_a_regular_expression(self):
        program = "import re, sys; sys.path.insert(0, %r); import dashclaw_pretool as hook\nwith hook._time_limit(1): re.match('(a+)+$', 'a' * 60 + '!')" % HOOKS
        started = time.monotonic()
        proc = subprocess.run([sys.executable, "-c", program], capture_output=True, text=True, env=self.env, cwd=self.work, timeout=60)
        self.assertEqual(proc.returncode, 2, proc.stderr)
        self.assertLess(time.monotonic() - started, 15)

    @unittest.skipUnless(os.path.exists("/proc/self/statm"), "needs Linux")
    def test_the_memory_limit_blocks_and_goes_away_again(self):
        program = ("import resource, sys; sys.path.insert(0, %r); import dashclaw_pretool as hook\nbefore = resource.getrlimit(resource.RLIMIT_AS)\n"
                   "try:\n  with hook._time_limit(20): x = 'a' * (2 << 30)\nexcept MemoryError: print(before == resource.getrlimit(resource.RLIMIT_AS))") % HOOKS
        proc = subprocess.run([sys.executable, "-c", program], capture_output=True, text=True, env=self.env, cwd=self.work, timeout=60)
        self.assertEqual(proc.stdout.strip(), "True", proc.stderr)

    def test_a_shell_that_stays_open_remembers_its_folder(self):
        os.makedirs(os.path.join(self.work, "secrets"))
        for harness, remembers in (("hermes", True), ("openhands", True), ("cursor", True), ("gemini", False)):
            with self.subTest(harness=harness):
                self.runs("Bash", {"command": "cd secrets"}, DASHCLAW_HARNESS=harness)
                self.assertEqual(self.blocked("Bash", {"command": "touch a"}, DASHCLAW_HARNESS=harness), remembers)
                self.runs("Bash", {"command": "cd %s" % self.work}, DASHCLAW_HARNESS=harness)
                self.assertFalse(self.blocked("Bash", {"command": "touch a"}, DASHCLAW_HARNESS=harness))
                self.runs("Bash", {"command": "F=secrets/a"}, DASHCLAW_HARNESS=harness)
                self.assertEqual(self.blocked("Bash", {"command": "touch $F"}, DASHCLAW_HARNESS=harness), remembers)


if __name__ == "__main__":
    unittest.main()
