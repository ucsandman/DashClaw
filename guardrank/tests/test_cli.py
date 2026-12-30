"""Checks that keep a machine with the wrong tools from producing a score."""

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


if __name__ == "__main__":
    unittest.main()
