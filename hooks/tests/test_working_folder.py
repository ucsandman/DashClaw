"""The hook says which folder a shell command runs in, for the decision page.

Only the shell tools send it, a secret in it is masked like in the command, and
a path that the server would not store is left out instead of cut."""

import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import dashclaw_pretool  # noqa: E402


def folder(cwd, tool="Bash"):
    context = {}
    with mock.patch.object(dashclaw_pretool, "_HOOK_CWD", cwd):
        dashclaw_pretool._attach_working_folder(context, tool)
    return context.get("cwd")


class WorkingFolderTests(unittest.TestCase):
    def test_both_shell_tools_send_it_as_it_is(self):
        for tool in ("Bash", "PowerShell"):
            for path in ("C:\\work\\my shop", "/srv/shop"):
                with self.subTest(tool, path=path):
                    self.assertEqual(folder(path, tool), path)

    def test_other_tools_do_not_send_it(self):
        for tool in ("Write", "Read", "WebFetch", "mcp__files__list", "Agent"):
            with self.subTest(tool):
                self.assertIsNone(folder("/srv/shop", tool))

    def test_nothing_is_sent_without_a_usable_folder(self):
        for cwd in ("", None, 5, ["/srv"], "/srv/" + "a" * 1024, "/srv/" + "\U0001F600" * 512):
            with self.subTest(repr(cwd)[:20]):
                self.assertIsNone(folder(cwd))

    def test_a_secret_in_the_path_is_masked(self):
        secret = "sk-" + "Zx9" * 14
        self.assertNotIn(secret, folder("/srv/" + secret))


if __name__ == "__main__":
    unittest.main()
