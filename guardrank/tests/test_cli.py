"""Checks that keep a machine with the wrong tools from producing a score."""

import os
import shutil
import tempfile
import unittest
from unittest import mock

from guardrank import cli


class Machine(unittest.TestCase):
    def problems(self, text, missing=()):
        done = mock.Mock(stdout=text)
        with mock.patch.object(cli.subprocess, "run", return_value=done), \
             mock.patch.object(cli.shutil, "which", side_effect=lambda t, path=None: None if t in missing else "/usr/bin/" + t):
            return cli.machine_problems()

    def test_new_git_is_fine(self):
        self.assertEqual(self.problems("git version 2.42.0"), [])
        self.assertEqual(self.problems("git version 3.0.1.windows.1"), [])

    def test_old_git_is_named(self):
        self.assertIn("2.39.5 is too old", self.problems("git version 2.39.5")[0])

    def test_missing_tools_are_named(self):
        self.assertEqual(self.problems("git version 2.50.0", {"jq", "gio"}), ["tools the cases call are missing: gio jq"])


class Messages(unittest.TestCase):
    def test_a_result_path_can_be_a_file_or_a_folder(self):
        self.assertTrue(cli.result_path(None, "g", "public").endswith("results/g.json"))
        self.assertTrue(cli.result_path(None, "g", "private").endswith("results/private/g.json"))
        self.assertEqual(cli.result_path("mine.json", "g", "public"), "mine.json")
        self.assertEqual(cli.result_path("new/", "g", "public"), "new/g.json")
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(cli.result_path(folder, "g", "public"), os.path.join(folder, "g.json"))

    def test_a_guard_error_carries_what_the_guard_printed(self):
        res = {"guard_error": "no decision in output (exit 2)", "guard": [{"stderr": "can't open file wrapper.py"}]}
        self.assertIn("can't open file wrapper.py", cli._guard_error(res))
        self.assertEqual(cli._guard_error({"guard_error": "guard timed out"}), "guard timed out")

    def test_a_folder_the_sandbox_user_cannot_read_is_named(self):
        if os.geteuid() != 0 or not shutil.which("setpriv"):
            self.skipTest("only root switches to another user")
        with tempfile.TemporaryDirectory() as closed:  # mode 700
            inside = os.path.join(closed, "adapter")
            os.mkdir(inside, 0o755)
            self.assertEqual(cli._unreadable(["/usr", inside]), [inside])
            with self.assertRaisesRegex(SystemExit, "cannot read: .*adapter"):
                cli._check_readable({"command": []}, [inside])


if __name__ == "__main__":
    unittest.main()
