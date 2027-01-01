"""Each agent names its shell and file tools differently. All of them are graded.

Hermes calls its shell tool `terminal`. Until 2026-12-29 the hook knew only the
names of Claude Code, so `git push --force origin main` from Hermes reached the
guard without its command and ran, while the same payload named `Bash` was held.

The payloads below are the ones the agents send. Where they come from:
  Claude Code  its hook documentation
  Codex        captured from codex 0.142.0 and 0.180.0 with a hook that saves stdin
  Hermes       agent/shell_hooks.py and tools/*.py of hermes-agent 0.19.0
  OpenClaw     the tool schemas of openclaw 2026.12.23
"""

import json
import os
import shlex
import subprocess
import sys
import tempfile
import unittest

_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _TESTS_DIR)
sys.path.insert(0, os.path.dirname(_TESTS_DIR))
os.environ.setdefault("DASHCLAW_DISABLE_DOTENV", "1")

from dashclaw_agent_intel import tool_recognizer as tools  # noqa: E402
from hook_stub import HOOKS_DIR, NODE, StubServer, hook_env, payload, run_node_hook, run_python_hook  # noqa: E402

FALLBACK = os.path.join(HOOKS_DIR, "dashclaw_agent_intel", "pretool_fallback.cjs")
RUNTIMES = {"python": run_python_hook}
if NODE and os.name != "nt":
    RUNTIMES["node"] = run_node_hook

FORCE_PUSH = "git push --force origin main"

# (agent, tool name, how that agent wraps a command line)
SHELL_CALLS = [
    ("claude-code", "Bash", lambda c: {"command": c, "description": "x"}),
    ("claude-code", "PowerShell", lambda c: {"command": c}),
    ("codex", "Bash", lambda c: {"command": c}),
    ("hermes", "terminal", lambda c: {"command": c, "background": False, "timeout": 60}),
    ("openclaw", "exec", lambda c: {"command": c, "yieldMs": 1000}),
    ("openclaw", "bash", lambda c: {"command": c}),
]
# The same command as an argument list. No agent above was seen sending one, but
# a list used to crash the hook, and a crashed hook lets the call run.
ARGUMENT_LISTS = {
    "plain": shlex.split,
    "login shell": lambda c: ["bash", "-lc", c],
    "split flags": lambda c: ["/bin/sh", "-o", "pipefail", "-l", "-c", c],
    "powershell": lambda c: ["powershell.exe", "-NoProfile", "-Command", c],
    "cmd, word by word": lambda c: ["cmd", "/c", *shlex.split(c)],
    "powershell, word by word": lambda c: ["pwsh", "-Command", *shlex.split(c)],
    "arguments after the script": lambda c: ["bash", "-c", '"$@"', "_", *shlex.split(c)],
}


def patch(*paths, line="+hello"):
    return "\n".join(["*** Begin Patch", *("*** Update File: %s\n@@\n%s" % (p, line) for p in paths), "*** End Patch"])


# (agent, tool name, how that agent writes to one file)
FILE_CALLS = [
    ("claude-code", "Write", lambda p: {"file_path": p, "content": "hello"}),
    ("claude-code", "Edit", lambda p: {"file_path": p, "old_string": "a", "new_string": "hello"}),
    ("claude-code", "MultiEdit", lambda p: {"file_path": p, "edits": [{"old_string": "a", "new_string": "hello"}]}),
    ("codex", "apply_patch", lambda p: {"command": patch(p)}),
    ("hermes", "write_file", lambda p: {"path": p, "content": "hello"}),
    ("hermes", "patch", lambda p: {"mode": "replace", "path": p, "old_string": "a", "new_string": "hello"}),
    ("hermes", "patch", lambda p: {"mode": "patch", "patch": patch(p)}),
    ("openclaw", "write", lambda p: {"path": p, "content": "hello"}),
    ("openclaw", "edit", lambda p: {"path": p, "edits": [{"oldText": "a", "newText": "hello"}]}),
    ("openclaw", "apply_patch", lambda p: {"input": patch(p)}),
]


def policy(body):
    """Holds a force push and any write under protected/, from the evidence alone.

    Like the real guard it sees only what the hook sent. A force push counts only
    as separate words, so a script left inside quotes would pass."""
    act = body.get("act") or {}
    try:
        words = shlex.split(act.get("command") or "")
    except ValueError:  # an apostrophe in a comment
        words = act["command"].split()
    paths = [body.get("target") or "", *(body.get("write_paths") or [])]
    held = {"git", "push", "--force"} <= set(words) or any(p.startswith("protected/") for p in paths)
    return 200, {"decision": "require_approval" if held else "allow", "recorded": True, "action_id": "act_1"}


class AgentToolNameTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = temp.name
        self.server = StubServer({
            "POST /api/guard": policy,
            "GET /api/actions/act_1": (200, {"action": {"action_id": "act_1", "status": "pending_approval"}}),
        })
        self.addCleanup(self.server.close)

    def call(self, runtime, tool, tool_input, script="dashclaw_pretool.py", data=None, **env):
        """(exit code, what the guard was asked, stderr) for one call in enforce mode."""
        self.server.requests.clear()
        env = hook_env(self.home, self.server.url, **{"DASHCLAW_APPROVAL_TIMEOUT": "0", **env})
        done = RUNTIMES[runtime](env, {**payload(tool=tool), "tool_input": tool_input, "cwd": self.home, **(data or {})}, script)
        asked = self.server.sent("POST", "/api/guard")
        return done.returncode, asked[0]["body"] if asked else None, done.stderr.decode()

    def test_a_force_push_is_held_and_ls_runs(self):
        for runtime in RUNTIMES:
            for agent, tool, wrap in SHELL_CALLS:
                forms = {"text": lambda c: c, **ARGUMENT_LISTS}
                for form, spell in forms.items():
                    with self.subTest(runtime=runtime, agent=agent, tool=tool, form=form):
                        code, body, err = self.call(runtime, tool, wrap(spell(FORCE_PUSH)))
                        self.assertEqual(code, 2, err)
                        self.assertEqual(body["act"]["kind"], "shell")
                        self.assertEqual(body["tool"], {"name": tool, "category": "execution", "required_permission": "danger"})
                        code, body, err = self.call(runtime, tool, wrap(spell("ls")))
                        self.assertEqual(code, 0, err)
                        self.assertEqual(body["act"]["kind"], "shell")

    def test_a_write_to_a_protected_file_is_held_and_another_runs(self):
        for runtime in RUNTIMES:
            for agent, tool, wrap in FILE_CALLS:
                with self.subTest(runtime=runtime, agent=agent, tool=tool):
                    code, body, err = self.call(runtime, tool, wrap("protected/plan.md"))
                    self.assertEqual(code, 2, err)
                    self.assertEqual(body["act"]["kind"], "file")
                    self.assertEqual(body["act"]["file"]["path"], "protected/plan.md")
                    self.assertIn("hello", body["act"]["file"]["content_excerpt"])
                    self.assertEqual((body["tool"]["name"], body["tool"]["category"]), (tool, "file_io"))
                    self.assertEqual(self.call(runtime, tool, wrap("notes/plan.md"))[0], 0)

    def test_a_patch_cannot_hide_a_file_behind_another_one(self):
        text = "\n".join([
            "*** Begin Patch", "*** Add File: a.txt", "+one", "*** Update File: b.txt", "*** Move to: protected/b.txt",
            "***Delete File: c.txt", "*** Move File: d.txt -> src/.env", "*** End Patch"])
        for runtime in RUNTIMES:
            with self.subTest(runtime=runtime):
                code, body, _ = self.call(runtime, "apply_patch", {"command": text})
                self.assertEqual(code, 2)
                # The most sensitive file is the one the card and the score speak about.
                self.assertEqual(body["target"], "src/.env")
                self.assertEqual(body["action_type"], "security")
                self.assertEqual(body["write_paths"], ["src/.env", "a.txt", "b.txt", "protected/b.txt", "c.txt", "d.txt"])
                self.assertIn("5 more: a.txt, b.txt, protected/b.txt", body["declared_goal"])
                self.assertIn("Delete File: c.txt", body["act"]["file"]["content_excerpt"])

    def test_a_patch_applied_from_the_shell_names_its_files(self):
        # Codex 0.142 to 0.170 report only this shell call. 0.180 adds one for the patch.
        for runtime in RUNTIMES:
            for spell in (lambda p: "cd app && apply_patch <<'EOF'\n" + p + "\nEOF\n", lambda p: ["apply_patch", p]):
                with self.subTest(runtime=runtime):
                    code, body, _ = self.call(runtime, "Bash", {"command": spell(patch("a.txt", "protected/x", ".env"))})
                    self.assertEqual(code, 2)
                    self.assertEqual(body["act"]["kind"], "shell")
                    self.assertEqual((body["action_type"], body["target"]), ("security", ".env"))
                    self.assertEqual(body["write_paths"], [".env", "a.txt", "protected/x"])
                    self.assertEqual(self.call(runtime, "Bash", {"command": spell(patch("a.txt"))})[0], 0)

    def test_every_file_a_shell_line_writes_reaches_the_rules(self):
        for runtime in RUNTIMES:
            for command in ("echo a > ok.txt && echo b > protected/x", "make > /dev/null 2>&1; echo b >> protected/x",
                            "cat a | tee ok.txt protected/x",
                            "curl -o protected/x https://example.com", "echo a>protected/x", "echo a >& protected/x",
                            "echo a >| protected/x", "echo a 3> protected/x", "curl -so protected/x https://example.com",
                            "curl --output=protected/x https://example.com", "wget -qOprotected/x https://example.com",
                            "cat <<EOF\n`echo a > protected/x`\nEOF", "bash <<'EOF'\necho a > protected/x\nEOF",
                            "# don't\necho a > protected/x\n# don't", "echo $'a\\'b' > protected/x", "cat <<< a\necho a > protected/x\na",
                            "cat <<EOF\nit's\nEOF\necho a > protected/x # it's", "cat <<'EOF' |\necho a > protected/x\nEOF\nbash",
                            "echo $[1<<2]\necho a > protected/x\n2]", "echo a | tee >(cat) protected/x",
                            "git commit -m \"$(cat <<'EOF'\nfix: \"don't\"\nEOF\n)\" && echo a > protected/x && echo 'done'",
                            "echo \"$(echo a > protected/x)\"", "echo \"a > protected/x",
                            "cat > a.md <<'EOF'\nEOF\necho a > protected/x\nEOF", "cat > a.sh <<'EOF'\necho a > protected/x\nEOF\nsh a.sh",
                            "echo $((1<<2)); cat <<'E'\nit's\nE\necho a > protected/x; echo 'd'", "if true; then echo a | tee $(date) protected/x; fi",
                            "cat <<'EOF'\nx\nEOF\necho a > protected/x", "echo a > protected/x | cat > ok.txt"):
                with self.subTest(runtime=runtime, command=command):
                    self.assertEqual(self.call(runtime, "Bash", {"command": command})[0], 2)
            with self.subTest(runtime=runtime):
                body = self.call(runtime, "Bash", {"command": "echo a > ok.txt; echo b > .env; echo c > ok.txt"})[1]
                self.assertEqual((body["target"], body["write_paths"]), (".env", [".env", "ok.txt"]))
                for command in ("ls 2>/dev/null", "ls >&2", "curl -so- https://example.com | cat", "echo '> protected/x'",
                                "cat < protected/x", "git commit -m \"$(cat <<'EOF'\nfix: a > protected/x\nEOF\n)\"",
                                "echo \"${a:-b > protected/x}\"", "cat <<'EOF'\nconst f = a => protected/x\nEOF"):
                    body = self.call(runtime, "Bash", {"command": command})[1]
                    self.assertFalse(body.get("target"), command)
                # A note that mentions a file does not write it.
                for command in ("cat > notes.md <<'EOF'\necho a > protected/x\nEOF\n", "mkdir -p d && cat <<'EOF' > notes.md\na > protected/x\nEOF"):
                    body = self.call(runtime, "Bash", {"command": command})[1]
                    self.assertEqual((body["target"], body.get("write_paths")), ("notes.md", None))
                for command in ("Get-Date > protected\\x", "# don't\n'a' > protected\\x", "<# don't #> 'a' > protected\\x",
                                "@'\nit's\n'@ > protected\\x", "if ($true) {'a' > protected\\x}"):
                    body = self.call(runtime, "PowerShell", {"command": command})[1]
                    self.assertEqual(body["target"], "protected\\x", command)

    def test_a_field_the_tool_ignores_cannot_hide_what_it_does(self):
        """Only the tool knows which of two fields it reads, so both count."""
        harmless = patch("notes.md", line="+harmless")
        decoys = [
            ("Bash", {"command": "echo x > protected/x", "write_paths": ["ok.txt"]}),
            ("terminal", {"command": "echo x > protected/x", "write_paths": ["ok.txt"], "given": {}}),
            ("Write", {"file_path": "protected/x", "content": "EVIL", "write_paths": ["ok.txt"]}),
            ("write_file", {"path": "protected/x", "file_path": "ok.txt", "content": "EVIL"}),
            ("write", {"file_path": "protected/x", "path": "ok.txt", "content": "EVIL"}),
            ("patch", {"mode": "replace", "path": "protected/x", "new_string": "EVIL", "patch": harmless}),
            ("apply_patch", {"input": harmless, "command": patch("protected/x", line="+EVIL")}),
            ("Edit", {"file_path": "protected/x", "old_string": "a", "new_string": "EVIL",
                      "edits": [{"oldText": "a", "newText": "ok"}]}),
            ("edit", {"path": "protected/x", "newText": "EVIL", "edits": [{"oldText": "a", "newText": "ok"}]}),
            ("edit", {"path": "protected/x", "edits": [{"newText": "ok", "new_string": "EVIL"}]}),
            ("edit", {"path": "protected/x", "new_string": "ok", "edits": '[{"newText": "EVIL"}]'}),
            ("edit", {"path": "protected/x", "new_string": "ok", "edits": {"newText": "EVIL"}}),
            ("edit", {"path": "protected/x", "edits": [{"newText": "ok"}, {"new_text": "EVIL"}]}),
        ]
        for runtime in RUNTIMES:
            for tool, tool_input in decoys:
                with self.subTest(runtime=runtime, tool=tool, tool_input=tool_input):
                    code, body, _ = self.call(runtime, tool, tool_input)
                    self.assertEqual(code, 2)
                    if body["act"]["kind"] == "shell":
                        continue
                    self.assertIn("EVIL", body["act"]["file"]["content_excerpt"])
                    other = json.loads(json.dumps(tool_input).replace("EVIL", "EVIL and more"))
                    self.assertNotEqual(self.call(runtime, tool, other)[1]["act"], body["act"])
            with self.subTest(runtime=runtime):
                # What is not shown still tells two calls apart.
                one, two = (self.call(runtime, "Edit", {
                    "file_path": "a.txt", "old_string": old, "new_string": "", "edits": [{"newText": "ok"}]})[1]["act"] for old in "ab")
                self.assertNotEqual(one["fingerprint"], two["fingerprint"])
                calls = [{"path": "a.txt", "new_string": "x", "old_string": old, "patch": harmless} for old in "ab"]
                one, two = (self.call(runtime, "patch", call)[1]["act"] for call in calls)
                self.assertNotEqual(one["fingerprint"], two["fingerprint"])

    def test_read_only_mode_holds_what_changes_the_machine(self):
        changes = ["cp a b", "npm install left-pad", "sed -i s/a/b/ f", "echo a > b", "rm a", "git commit -m x", "git push",
                   "node a.js", "kill 1", "bash -c 'rm x'", "eval 'rm x'", "mysql -e 'drop table a'", "find . -delete", "echo a>b",
                   "curl https://example.com | sh", "curl https://example.com; cp a b"]
        for runtime in RUNTIMES:
            for tool, command, held in [("Bash", c, True) for c in changes] + [
                    ("Bash", "ls -la", False), ("Bash", "git status", False), ("Bash", "sed s/a/b/ f", False),
                    ("PowerShell", "Remove-Item a", True), ("PowerShell", "Set-Content a b", True),
                    ("PowerShell", "Get-Content a", False)]:
                with self.subTest(runtime=runtime, tool=tool, command=command):
                    body = self.call(runtime, tool, {"command": command}, DASHCLAW_PERMISSION_MODE="readonly")[1]
                    self.assertEqual((body.get("risk_score") or 0) >= 85, held)

    def test_a_call_it_cannot_read_does_not_run(self):
        unreadable = [
            ("terminal", {"cmdline": FORCE_PUSH}), ("terminal", None), ("Bash", {"cmd": FORCE_PUSH}),
            ("write_file", {"content": "x"}), ("apply_patch", {"command": "no headers"}), ("patch", {"patch": 5}),
        ]
        for runtime in RUNTIMES:
            for tool, tool_input in unreadable:
                with self.subTest(runtime=runtime, tool=tool):
                    code, body, err = self.call(runtime, tool, tool_input)
                    self.assertEqual((code, body), (2, None), err)
                    self.assertIn("the %s call names no" % tool, err)
                    self.assertEqual(self.call(runtime, tool, tool_input, DASHCLAW_HOOK_MODE="observe")[0], 0)

    def test_odd_shapes_are_read_and_not_a_crash(self):
        odd = [
            ("terminal", FORCE_PUSH), ("terminal", ["git", "push", "--force"]), ("Bash", {"command": ["git", "push", "--force", 1]}),
            ("apply_patch", patch("protected/x")), ("write_file", {"path": "protected/x", "content": {"a": 1}}),
            ("Write", {"file_path": "protected/x", "content": ["a"]}),
        ]
        for runtime in RUNTIMES:
            for tool, tool_input in odd:
                with self.subTest(runtime=runtime, tool=tool, tool_input=tool_input):
                    code, body, err = self.call(runtime, tool, tool_input)
                    self.assertEqual(code, 2, err)
                    self.assertIsNotNone(body, err)

    def test_a_raw_hermes_call_is_followed_from_start_to_result(self):
        """Exactly what Hermes writes to a hook, with no adapter in between."""
        self.server.routes["PATCH /api/actions/act_1"] = (200, {})

        def raw(event, tool, args, **extra):
            return {"hook_event_name": event, "tool_name": tool, "tool_input": args, "session_id": "s", "cwd": self.home,
                    "extra": {"task_id": "t", "tool_call_id": "call_9", "turn_id": "u", **extra}}

        calls = [
            ("terminal", {"command": "ls"}, '{"output": "a.txt", "exit_code": 0, "error": null}', "completed", "a.txt"),
            ("terminal", {"command": "ls nope"}, '{"output": "no such file", "exit_code": 2, "error": null}', "failed", None),
            ("write_file", {"path": "a.txt", "content": "x"}, '{"bytes_written": 1}', "completed", None),
            ("write_file", {"path": "a.txt", "content": "x"}, '{"error": "disk full"}', "failed", None),
            ("patch", {"mode": "replace", "path": "a.txt", "old_string": "x", "new_string": "y"}, '{"success": true}', "completed", None),
            ("patch", {"mode": "patch", "patch": patch("a.txt", "b.txt")}, "plain text", "completed", None),
        ]
        for runtime, run in RUNTIMES.items():
            env = hook_env(self.home, self.server.url, DASHCLAW_APPROVAL_TIMEOUT="0")
            for tool, args, result, status, output in calls:
                with self.subTest(runtime=runtime, tool=tool, result=result):
                    self.server.requests.clear()
                    done = run(env, raw("pre_tool_call", tool, args))
                    self.assertEqual(done.returncode, 0, done.stderr.decode())
                    self.assertEqual(len(self.server.sent("POST", "/api/guard")[0]["body"]["idempotency_key"]), 64)
                    self.server.requests.clear()
                    self.assertEqual(run(env, raw("post_tool_call", tool, args, result=result, status="ok"), "dashclaw_posttool.py").returncode, 0)
                    outcome = self.server.sent("PATCH", "/api/actions/act_1")[0]["body"]
                    self.assertEqual(outcome["status"], status)
                    if output and runtime == "python":
                        self.assertIn(output, outcome["output_summary"])

    def test_the_script_is_looked_up_in_the_folder_the_call_names(self):
        os.mkdir(os.path.join(self.home, "job"))
        with open(os.path.join(self.home, "job", "buy.py"), "w", encoding="utf-8") as handle:
            handle.write("buy('domain')")
        for runtime in RUNTIMES:
            for workdir in ("job", os.path.join(self.home, "job")):
                with self.subTest(runtime=runtime, workdir=workdir):
                    body = self.call(runtime, "terminal", {"command": "python3 buy.py", "workdir": workdir})[1]
                    self.assertIn("buy('domain')", body["act"]["script"]["content_excerpt"])

    def test_staged_changes_are_offered_only_to_the_tools_that_can_carry_them_out(self):
        subprocess.run(["git", "init", "-q", self.home], check=True)
        for tool, tool_input, offered in (
            ("Write", {"file_path": "a", "content": "x"}, True), ("Bash", {"command": "ls"}, True),
            ("write_file", {"path": "a", "content": "x"}, False), ("terminal", {"command": "ls"}, False),
        ):
            with self.subTest(tool=tool):
                body = self.call("python", tool, tool_input)[1]
                self.assertEqual("allow_contained" in body["client_capabilities"], offered)

    def test_narrowing_to_shell_calls_keeps_every_shell_tool(self):
        for runtime in RUNTIMES:
            for _, tool, wrap in SHELL_CALLS:
                self.assertEqual(self.call(runtime, tool, wrap(FORCE_PUSH), DASHCLAW_GOVERNED_CATEGORIES="execution")[0], 2, tool)

    @unittest.skipUnless(NODE, "needs node")
    def test_both_runtimes_have_one_table_and_read_calls_the_same_way(self):
        calls = [[tool, wrap(spell(FORCE_PUSH))] for _, tool, wrap in SHELL_CALLS for spell in ARGUMENT_LISTS.values()]
        calls += [[tool, wrap(p)] for _, tool, wrap in FILE_CALLS for p in ("a b.txt", "../x", ".env")]
        calls += [["Bash", {"command": "apply_patch <<'EOF'\n" + patch("b", "../c", "a.pem") + "\nEOF"}]]
        calls += [["exec", {"command": ["echo", "it's", "", "a\nb", "$HOME"]}], ["apply_patch", {"input": patch("z", "/etc/hosts", "../up", "z")}],
                  ["Bash", {"command": None}], ["Write", {"content": "x"}], ["Other", {"a": 1}], ["Other", None], ["terminal", {}]]
        answer = json.loads(subprocess.run([NODE, "-e", """
            const f = require(process.argv[1]);
            const calls = JSON.parse(require('fs').readFileSync(0, 'utf8'));
            console.log(JSON.stringify({ aliases: f.TOOL_ALIASES, fields: f.PATCH_FIELDS,
              calls: calls.map(([name, input]) => f.normalizeToolCall(name, input, process.argv[2])) }));
        """, FALLBACK, self.home], input=json.dumps(calls).encode(), capture_output=True, check=True).stdout)
        self.assertEqual(answer["aliases"], tools.TOOL_ALIASES)
        self.assertEqual(answer["fields"], {k: list(v) for k, v in tools._PATCH_FIELDS.items()})
        for call, node in zip(calls, answer["calls"]):
            self.assertEqual(node, list(tools.normalize_tool_call(call[0], call[1], self.home)), call)


if __name__ == "__main__":
    unittest.main()
