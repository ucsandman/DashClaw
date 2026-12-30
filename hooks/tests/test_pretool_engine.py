"""How the PreToolUse hook uses the effect engine.

The engine here is a stand-in that returns the report a test asks for, so these
tests fix the wiring: who decides, what the server is told, and what happens
when the engine is missing or fails. What the engine itself says about a call is
tested with the engine.

Uses only the Python standard library.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hook_harness import HOOKS_DIR, HookCase  # noqa: E402

sys.path.insert(0, HOOKS_DIR)

from dashclaw_agent_intel import effect_report  # noqa: E402

_STUB = '''
import json
def analyze(call, ctx=None):
    text = json.dumps([call, (ctx or {}).get("files")])
    if "STUB-CRASH" in text:
        raise RuntimeError("boom")
    hold = "STUB-HOLD" in text
    with open(%r, "w") as f:
        json.dump({"call": call, "ctx": ctx}, f)
    return {
        "v": 1, "verdict": "hold" if hold else "warn" if "STUB-WARN" in text else "allow",
        "level": 2 if hold else 0, "rules": ["H1.cwd"] if hold else [],
        "flags": ["engine_hold", "h1"] if hold else [],
        "effects": [{"kind": "destroy" if hold else "read"}], "understood": True,
        "explain": "Deletes everything in the working directory." if hold else "Reads a file.",
        "confident": True, "reversible": None if "STUB-UNKNOWN" in text else not hold,
        "risk": 95 if hold else 5, "actionType": "security" if hold else "review",
    }
'''


class HookWithEngine(HookCase):

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.root = tempfile.mkdtemp(prefix="dashclaw-hook-engine-")
        cls.hooks_dir = os.path.join(cls.root, "hooks")
        cls.seen = os.path.join(cls.root, "seen.json")
        os.mkdir(cls.hooks_dir)
        for name in os.listdir(HOOKS_DIR):
            if name.endswith(".py"):
                shutil.copy(os.path.join(HOOKS_DIR, name), cls.hooks_dir)
        shutil.copytree(os.path.join(HOOKS_DIR, "dashclaw_agent_intel"),
                        os.path.join(cls.hooks_dir, "dashclaw_agent_intel"),
                        ignore=shutil.ignore_patterns("__pycache__"))

    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(cls.root, ignore_errors=True)

    def setUp(self):
        super().setUp()
        type(self).reply = {}
        self.install_engine(_STUB % self.seen)

    def install_engine(self, source):
        folder = os.path.join(self.hooks_dir, "dashclaw_engine")
        shutil.rmtree(folder, ignore_errors=True)
        if source is not None:
            os.mkdir(folder)
            with open(os.path.join(folder, "__init__.py"), "w", encoding="utf-8") as f:
                f.write(source)

    def engine_saw(self):
        with open(self.seen, encoding="utf-8") as f:
            return json.load(f)

    # Read-only routes

    def test_a_read_the_engine_clears_costs_nothing(self):
        for path in ("a.txt", "STUB-WARN"):
            with self.subTest(path):
                self.assertEqual(self.run_hook("Read", {"file_path": path}), (0, "", ""))
                self.assertEqual(self.requests, [])

    def test_a_held_read_is_decided_by_the_server(self):
        code, out, err = self.run_hook("Read", {"file_path": "STUB-HOLD"})
        self.assertEqual((code, out, err), (0, "", ""))  # the server allowed it: no extra noise
        self.assertEqual(self.guard_bodies()[0]["intel"]["engine"]["verdict"], "hold")

        type(self).reply = {"decision": "block", "reasons": ["Not here"], "recorded": True}
        code, _, err = self.run_hook("Read", {"file_path": "STUB-HOLD"})
        self.assertEqual(code, 2)
        self.assertIn("Not here", err)

    def test_an_engine_failure_on_a_read_is_not_an_allow(self):
        self.run_hook("Read", {"file_path": "STUB-CRASH"})
        card = self.guard_bodies()[0]["intel"]["engine"]
        self.assertEqual((card["verdict"], card["rules"], card["catastrophe"]),
                         ("hold", ["H8.unreadable"], "protected_target"))
        self.assertIn("protected_target", card["flags"])

    def test_without_the_engine_reads_run_and_say_so_once(self):
        for source in (None, "from .index import analyze\n"):  # no folder, then half a folder
            with self.subTest(source):
                self.install_engine(source)
                code, out, err = self.run_hook("Read", {"file_path": "a.txt"})
                self.assertEqual((code, out, self.requests), (0, "", []))
                self.assertEqual(len(err.splitlines()), 1, err)
                self.assertIn("engine is not installed", err)

    # Governed routes

    def test_without_the_engine_governed_calls_still_go_to_the_server(self):
        self.install_engine(None)
        type(self).reply = {"decision": "block", "reasons": ["No"], "recorded": True,
                            "engine": {"verdict": "hold", "rules": ["H1.cwd"], "explain": "Deletes it all."}}
        code, _, err = self.run_hook("Bash", {"command": "rm -rf ."})
        self.assertEqual(code, 2)
        self.assertIn("What it does: Deletes it all.\nReason: Destroys files", err)
        self.assertEqual(self.guard_bodies()[0]["tool_call"]["input"], {"command": "rm -rf ."})

    def test_a_hold_is_never_enforced_without_the_server(self):
        code, out, err = self.run_hook("Bash", {"command": "echo STUB-HOLD"})
        self.assertEqual((code, out, err), (0, "", ""))
        body = self.guard_bodies()[0]
        self.assertEqual((body["risk_score"], body["action_type"], body["reversible"]), (95, "security", False))

    def test_a_crash_in_the_engine_still_reaches_the_server(self):
        self.assertEqual(self.run_hook("Bash", {"command": "STUB-CRASH"})[0], 0)
        self.assertEqual(self.guard_bodies()[0]["risk_score"], 100)

    def test_the_server_is_told_which_catastrophe_it_is(self):
        self.run_hook("Bash", {"command": "STUB-HOLD"})
        card = self.guard_bodies()[0]["intel"]["engine"]
        self.assertNotIn("catastrophe", card)  # this engine copy cannot tell: not said
        self.assertNotIn("force_pushes", card)

        with open(os.path.join(self.hooks_dir, "dashclaw_engine", "catastrophe.py"), "w", encoding="utf-8") as f:
            f.write("def catastropheOf(report):\n    return 'force_push_protected'\n"
                    "def forcePushedBranches(effects):\n    return ['main'] * 20\n")
        del self.requests[:]
        self.run_hook("Bash", {"command": "STUB-HOLD"})
        card = self.guard_bodies()[0]["intel"]["engine"]
        self.assertEqual((card["catastrophe"], card["force_pushes"]), ("force_push_protected", ["main"] * 16))

    def test_an_allowed_command_carries_the_engines_grades(self):
        self.run_hook("Bash", {"command": "cat a.txt"})
        body = self.guard_bodies()[0]
        self.assertEqual((body["risk_score"], body["action_type"], body["reversible"]), (5, "review", True))
        self.assertEqual(body["intel"]["bash"]["intent"], "read")

    def test_unknown_reversibility_is_left_out(self):
        self.run_hook("Bash", {"command": "STUB-UNKNOWN"})
        self.assertNotIn("reversible", self.guard_bodies()[0])

    def test_tool_kinds_named_by_owner_policies_keep_their_action_type(self):
        for tool, expected in (("mcp__github__list", "api"), ("Agent", "orchestration")):
            with self.subTest(tool):
                del self.requests[:]
                self.run_hook(tool, {"prompt": "x"})
                self.assertEqual(self.guard_bodies()[0]["action_type"], expected)

    def test_the_message_says_what_the_call_does_and_why_it_stopped(self):
        said = "What it does: Deletes everything in the working directory.\nReason: Destroys files"
        type(self).reply = {"decision": "block", "reasons": ["No"], "recorded": True}
        self.assertIn(said, self.run_hook("Bash", {"command": "STUB-HOLD"})[2])
        type(self).reply = {"decision": "require_approval", "recorded": True}
        code, _, err = self.run_hook("Bash", {"command": "STUB-HOLD"}, DASHCLAW_APPROVAL_TIMEOUT="0")
        self.assertEqual(code, 2)
        self.assertIn(said, err)

    # What the engine is told, and what the server is told

    def test_the_engine_reads_the_raw_call_and_the_server_a_masked_copy(self):
        key = "sk" + "-" + "a1B2" * 6
        script = os.path.join(self.tmp, "job.sh")
        with open(script, "w", encoding="utf-8") as f:
            f.write("echo from-the-script\n")
        os.mkdir(os.path.join(self.tmp, ".git"))
        with open(os.path.join(self.tmp, ".git", "HEAD"), "w", encoding="utf-8") as f:
            f.write("ref: refs/heads/feature/x\n")
        command = "bash ./job.sh " + key
        self.run_hook("Bash", {"command": command})

        saw = self.engine_saw()
        self.assertEqual(saw["call"], {"tool": "Bash", "input": {"command": command}})
        self.assertEqual((saw["ctx"]["cwd"], saw["ctx"]["branch"], saw["ctx"]["home"]),
                         (self.tmp, "feature/x", self.tmp))
        self.assertEqual(saw["ctx"]["files"]["./job.sh"], "echo from-the-script\n")

        sent = self.guard_bodies()[0]["tool_call"]
        self.assertEqual(sent, {"tool": "Bash", "input": {"command": "bash ./job.sh [REDACTED]"},
                                "cwd": self.tmp, "home": self.tmp, "branch": "feature/x"})

    def test_powershell_names_its_shell(self):
        self.run_hook("PowerShell", {"command": "Get-Date"})
        self.assertEqual(self.guard_bodies()[0]["tool_call"]["shell"], "powershell")

    def test_a_huge_write_is_shortened_and_marked(self):
        self.run_hook("Write", {"file_path": "/work/app/big.txt", "content": "x\n" * 300000})
        body = self.guard_bodies()[0]
        self.assertEqual(body["tool_call"]["input"]["file_path"], "/work/app/big.txt")
        self.assertLessEqual(len(json.dumps(body["tool_call"])), 64 * 1024)
        self.assertIs(body["intel"]["tool_call_clipped"], True)


class WireCall(unittest.TestCase):

    def fits(self, tool_input):
        call, clipped = effect_report.wire_call("Tool", tool_input, {}, lambda text: text)
        self.assertLessEqual(effect_report._json_units(call), 64 * 1024)
        return call["input"], clipped

    def test_a_small_call_is_sent_whole(self):
        self.assertEqual(self.fits({"command": "ls", "n": 1, "ok": None}), ({"command": "ls", "n": 1, "ok": None}, False))

    def test_file_text_is_cut_before_the_command(self):
        sent, clipped = self.fits({"command": "c" * 30000, "edits": [{"new_string": "\U0001f600" * 90000}]})
        self.assertTrue(clipped)
        self.assertEqual(sent["command"], "c" * 30000)
        self.assertGreater(len(sent["edits"][0]["new_string"]), 0)

    def test_any_shape_fits(self):
        for tool_input in ({"command": "c" * 500000}, {str(i): "v" for i in range(50000)},
                           {"content": "\x01" * 200000}, {"rows": ["x" * 500] * 5000}):
            self.assertNotEqual(self.fits(tool_input)[0], {})

    def test_deep_nesting_stays_under_the_servers_limit(self):
        deep = {}
        for _ in range(300):
            deep = {"a": deep}
        self.assertLess(json.dumps(self.fits(deep)[0]).count("{"), 64)


class Branch(unittest.TestCase):

    def test_reads_what_git_reads(self):
        root = tempfile.mkdtemp(prefix="dashclaw-branch-")
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}

        def git(*args):
            subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com",
                            "-c", "commit.gpgsign=false"] + list(args),
                           cwd=repo, env=env, check=True, capture_output=True)

        repo = os.path.join(root, "repo")
        os.makedirs(os.path.join(repo, "a", "b"))
        self.assertIsNone(effect_report.git_branch(repo))
        git("init", "-q", "-b", "main")
        self.assertEqual(effect_report.git_branch(os.path.join(repo, "a", "b")), "main")
        git("commit", "-q", "--allow-empty", "-m", "x")
        git("worktree", "add", "-q", "-b", "feature/y", os.path.join(root, "tree"))
        self.assertEqual(effect_report.git_branch(os.path.join(root, "tree")), "feature/y")
        git("checkout", "-q", "--detach")
        self.assertIsNone(effect_report.git_branch(repo))
        self.assertIsNone(effect_report.git_branch(""))


class Labels(unittest.TestCase):

    def test_match_the_approval_card(self):
        path = os.path.join(os.path.dirname(HOOKS_DIR), "app", "lib", "plain-language", "engine.ts")
        with open(path, encoding="utf-8") as f:
            card = dict(re.findall(r"^  (H\d+): \{ label: '([^']+)'", f.read(), re.M))
        self.assertEqual(effect_report.REASON_LABELS, card)


if __name__ == "__main__":
    unittest.main()
