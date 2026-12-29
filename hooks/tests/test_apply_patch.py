"""Codex's `apply_patch` tool: every file a patch touches has to reach the guard."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

HOOKS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HOOKS)

from dashclaw_agent_intel.patch_parser import PatchFile, parse_patch, resolve_patch_path  # noqa: E402
from dashclaw_agent_intel.shell_write_paths import MAX_PATHS  # noqa: E402

PATCH = """*** Begin Patch
*** Add File: notes/new.txt
+hello
*** Update File: src/app.py
@@ def main():
-old
+new
*** Delete File: old/gone.txt
*** Update File: src/from.py
*** Move to: src/to.py
@@
-a
+b
*** End Patch
"""


def add(*names):
    return "*** Begin Patch\n%s*** End Patch\n" % "".join("*** Add File: %s\n+x\n" % n for n in names)


class Parser(unittest.TestCase):
    def test_every_operation_is_found_in_order(self):
        parsed = parse_patch(PATCH)
        self.assertEqual(parsed.files, [
            ("add", "notes/new.txt"), ("update", "src/app.py"), ("delete", "old/gone.txt"),
            ("update", "src/from.py"), ("move to", "src/to.py")])
        self.assertEqual(parsed.problem, "")
        self.assertEqual(parsed.added_text, "hello\nnew\nb")

    def test_spellings_the_programs_accept(self):
        for text in (PATCH.replace("\n", "\r\n"), "apply_patch <<'EOF'\n%sEOF\n" % PATCH,
                     PATCH.replace("*** Add File", "  *** Add File"), PATCH.replace("*** Add File: ", "***Add  File:")):
            with self.subTest(text=text[:40]):
                self.assertEqual([f.path for f in parse_patch(text).files], [f.path for f in parse_patch(PATCH).files])

    def test_the_move_line_hermes_has(self):
        parsed = parse_patch("*** Begin Patch\n*** Move File: a.txt -> .env\n*** End Patch")
        self.assertEqual(parsed.files, [("move from", "a.txt"), ("move to", ".env")])

    def test_file_content_is_not_read_as_a_header(self):
        text = ("*** Begin Patch\n*** Update File: docs/patches.md\n@@\n *** Delete File: context.txt\n"
                "-*** Delete File: removed.txt\n+*** Delete File: added.txt\n*** End Patch")
        self.assertEqual(parse_patch(text).files, [("update", "docs/patches.md")])

    def test_what_cannot_be_read_is_named_as_a_problem(self):
        for text in ("", "   ", None, 7, ["*** Add File: a"], "rm -rf /", "*** Begin Patch\n*** End Patch"):
            with self.subTest(text=text):
                self.assertTrue(parse_patch(text).problem)
        half = parse_patch("*** Begin Patch\n*** Add File: a\n+x\n*** Copy File: b\n*** End Patch")
        self.assertEqual(half.files, [("add", "a")])
        self.assertIn("*** Copy File: b", half.problem)

    @unittest.skipIf(os.name == "nt", "needs symlinks")
    def test_links_are_followed_except_for_the_name_that_is_removed(self):
        base = os.path.realpath(tempfile.mkdtemp(prefix="patch-link-"))
        self.addCleanup(shutil.rmtree, base, True)
        os.mkdir(os.path.join(base, "secret"))
        with open(os.path.join(base, "secret", "key"), "w"):
            pass
        os.symlink("secret", os.path.join(base, "dir"))
        os.symlink("secret/key", os.path.join(base, "link"))
        real = os.path.join(base, "secret", "key")
        self.assertIn(real, resolve_patch_path(PatchFile("update", "link"), base))
        self.assertEqual(resolve_patch_path(PatchFile("delete", "link"), base), [os.path.join(base, "link")])
        self.assertIn(real, resolve_patch_path(PatchFile("delete", "dir/key"), base))


class HookSendsThem(unittest.TestCase):
    """The shipped hook as Codex runs it, against a guard that blocks a path
    the way the server's protected_path policy does: one match is enough."""

    def setUp(self):
        self.work = os.path.realpath(tempfile.mkdtemp(prefix="patch-hook-"))
        self.addCleanup(shutil.rmtree, self.work, True)

    def run_hook(self, tool_input, protected=None, tool="apply_patch", cwd=None, mode="enforce"):
        seen = []

        class Guard(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
                hit = False
                if self.path.startswith("/api/guard"):
                    seen.append(body)
                    hit = protected is not None and protected in [body.get("target"), *(body.get("write_paths") or [])]
                reply = json.dumps({"decision": "block" if hit else "allow", "reasons": ["protected"],
                                    "action_id": "act_1"}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

            def log_message(self, *_args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Guard)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
        env.update(DASHCLAW_BASE_URL="http://127.0.0.1:%d" % server.server_port, DASHCLAW_API_KEY="k",
                   DASHCLAW_HOOK_MODE=mode, DASHCLAW_DISABLE_DOTENV="1", NO_PROXY="127.0.0.1",
                   HOME=self.work, USERPROFILE=self.work)
        cwd = cwd or self.work
        proc = subprocess.run(
            [sys.executable, os.path.join(HOOKS, "dashclaw_pretool.py"), "--agent-id", "codex"],
            input=json.dumps({"hook_event_name": "PreToolUse", "tool_name": tool, "tool_input": tool_input,
                              "tool_use_id": "call_1", "session_id": "s-" + os.path.basename(self.work), "cwd": cwd}),
            capture_output=True, text=True, env=env, cwd=cwd, timeout=60)
        return proc, seen

    def at(self, *parts):
        return os.path.join(self.work, *parts)

    def test_each_kind_of_touch_is_enough_to_block(self):
        for name, protected in (("only the last of several", "src/to.py"), ("added", "notes/new.txt"),
                                ("updated", "src/app.py"), ("deleted", "old/gone.txt"), ("moved away", "src/from.py")):
            with self.subTest(name):
                proc, seen = self.run_hook({"command": PATCH}, self.at(protected))
                self.assertEqual(proc.returncode, 2, proc.stderr)
                self.assertEqual(seen[0]["target"], self.at("notes/new.txt"))
        proc, _ = self.run_hook({"command": PATCH}, self.at("src/other.py"))
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_the_guard_sees_a_file_write_with_every_path(self):
        proc, seen = self.run_hook({"command": PATCH})
        self.assertEqual(proc.returncode, 0, proc.stderr)
        body = seen[0]
        self.assertEqual(body["write_paths"], [self.at(p) for p in
                         ("notes/new.txt", "src/app.py", "old/gone.txt", "src/from.py", "src/to.py")])
        self.assertEqual(body["act"]["kind"], "file")
        self.assertIs(body["reversible"], False)
        self.assertEqual(body["content"], "hello\nnew\nb")

    def test_a_relative_path_is_read_against_the_directory_of_the_call(self):
        os.makedirs(self.at("sub"))
        proc, _ = self.run_hook({"command": add("../top.txt")}, self.at("top.txt"), cwd=self.at("sub"))
        self.assertEqual(proc.returncode, 2, proc.stderr)

    def test_the_act_shows_the_riskiest_file_not_the_first(self):
        _, seen = self.run_hook({"command": add("a.txt", ".env")})
        self.assertEqual(seen[0]["target"], self.at("a.txt"))
        self.assertEqual(seen[0]["act"]["file"]["path"], self.at(".env"))
        self.assertEqual(seen[0]["action_type"], "security")

    def test_a_patch_that_cannot_be_read_does_not_look_harmless(self):
        _, plain = self.run_hook({"command": add("a.txt")})
        for bad in ("", "garbage", ["x"], add("a.txt").replace("*** End", "*** Copy File: b\n*** End")):
            with self.subTest(bad=bad):
                proc, seen = self.run_hook({"command": bad})
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertGreaterEqual(seen[0]["risk_score"], 75)
                self.assertGreater(seen[0]["risk_score"], plain[0]["risk_score"])
                self.assertIs(seen[0]["reversible"], False)
                self.assertIn("UNREADABLE PATCH", seen[0]["declared_goal"])

    def test_a_patch_with_more_files_than_one_check_covers_is_checked_in_full(self):
        many = add(*["f%d" % i for i in range(MAX_PATHS * 2)], "last.txt")
        proc, seen = self.run_hook({"command": many}, self.at("last.txt"))
        self.assertEqual(proc.returncode, 2, proc.stderr)
        self.assertTrue(all(len(body["write_paths"]) <= MAX_PATHS for body in seen))
        self.assertIn(self.at("last.txt"), seen[-1]["write_paths"])
        proc, _ = self.run_hook({"command": many}, mode="observe")
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_text_that_is_not_valid_unicode_does_not_crash_the_hook(self):
        # A crash exits 1, and Codex runs the call on every exit code but 2.
        for tool, tool_input in (("apply_patch", {"command": add("a.txt") + "+\ud800"}),
                                 ("Write", {"file_path": self.at("a.txt"), "content": "\ud800"})):
            with self.subTest(tool):
                proc, seen = self.run_hook(tool_input, self.at("a.txt"), tool=tool)
                self.assertEqual(proc.returncode, 2, proc.stderr)
                self.assertTrue(seen)


if __name__ == "__main__":
    unittest.main()
