"""Two answers the hooks keep in the temp folder, which other users share on
Linux: whether the workspace is a git tree, and which Python to start. A link or
a file somebody else left at those paths must be neither read nor written to."""

import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DASHCLAW_DISABLE_DOTENV", "1")

import dashclaw_pretool as pretool  # noqa: E402
from hook_stub import NODE, StubServer, hook_env, payload, run_node_hook  # noqa: E402


@unittest.skipIf(os.name == "nt", "POSIX ownership and links")
class SharedTempFileTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = temp.name
        self.path = os.path.join(self.dir, "answer")
        self.victim = os.path.join(self.dir, "victim")

    def write(self, path, text):
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)

    def read(self, path):
        with open(path, encoding="utf-8") as handle:
            return handle.read()

    def test_the_git_answer_survives_a_round_trip(self):
        for inside in (True, False):
            pretool._write_git_repo_cache(self.path, inside)
            self.assertIs(pretool._read_git_repo_cache(self.path), inside)
        self.assertEqual(os.stat(self.path).st_mode & 0o777, 0o600)
        self.assertEqual(os.listdir(self.dir), ["answer"])

    def test_the_git_answer_is_not_taken_from_a_link_or_another_user(self):
        pretool._write_git_repo_cache(self.victim, True)
        os.symlink(self.victim, self.path)
        self.assertIsNone(pretool._read_git_repo_cache(self.path))
        with mock.patch.object(pretool.os, "getuid", return_value=os.getuid() + 1):
            self.assertIsNone(pretool._read_git_repo_cache(self.victim))

    def test_the_git_answer_is_not_written_through_a_link(self):
        self.write(self.victim, "precious")
        os.symlink(self.victim, self.path)
        pretool._write_git_repo_cache(self.path, True)
        self.assertEqual(self.read(self.victim), "precious")
        self.assertIs(pretool._read_git_repo_cache(self.path), True)

    @unittest.skipUnless(NODE, "needs node")
    def test_the_launcher_neither_reads_nor_writes_through_a_planted_link(self):
        server = StubServer({"POST /api/guard": (200, {"decision": "allow", "recorded": True, "action_id": "a"})})
        self.addCleanup(server.close)
        bin_dir = os.path.join(self.dir, "bin")
        os.makedirs(bin_dir)
        os.symlink(os.path.realpath(NODE), os.path.join(bin_dir, "node"))
        os.symlink(sys.executable, os.path.join(bin_dir, "python3"))
        # `python` leaves a mark: the planted answer names it, the probe never would.
        mark = os.path.join(self.dir, "mark")
        self.write(os.path.join(bin_dir, "python"), "#!/bin/sh\n: > '%s'\n" % mark)
        os.chmod(os.path.join(bin_dir, "python"), 0o755)
        self.write(self.victim, "python")
        cache = os.path.join(self.dir, "dashclaw-run-hook-python-%d.txt" % os.getuid())
        os.symlink(self.victim, cache)
        done = run_node_hook(hook_env(self.dir, server.url, TEST_PATH=bin_dir), payload())
        self.assertEqual(done.returncode, 0, done.stderr.decode())
        self.assertFalse(os.path.exists(mark), "the planted interpreter ran")
        self.assertEqual(self.read(self.victim), "python")
        self.assertFalse(os.path.islink(cache))
        self.assertEqual(self.read(cache), "python3")


if __name__ == "__main__":
    unittest.main()
