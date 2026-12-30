"""The installed PreToolUse matcher is every tool. What the hook does with each.

Reads and session bookkeeping are decided on this machine: no network call, no
output. Everything else reaches the guard, including shell commands that arrive
under another tool name.

Uses only the Python standard library.
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hook_harness import HookCase  # noqa: E402

_DECIDED_HERE = (
    # Claude Code reads
    "Read", "Glob", "Grep", "LS", "NotebookRead", "WebFetch", "WebSearch", "ToolSearch",
    "BashOutput", "ListMcpResourcesTool", "ReadMcpResourceTool", "SearchSkills",
    # Claude Code session tools
    "AskUserQuestion", "ExitPlanMode", "SendUserMessage", "SubagentHandback",
    "TaskCreate", "TaskStop", "TaskUpdate", "TodoWrite",
    # Codex and Hermes
    "update_plan", "view_image", "clarify", "read_file", "search_files", "todo",
)
_SENT_TO_THE_GUARD = (
    "Bash", "PowerShell", "REPL", "Write", "Edit", "MultiEdit", "NotebookEdit",
    "Agent", "Task", "Workflow", "Skill", "CronCreate", "CronDelete", "ScheduleWakeup",
    "RemoteTrigger", "SendMessage", "mcp__github__create_issue",
    "Monitor", "terminal", "execute_code", "write_file", "patch", "apply_patch",
    "ToolNobodyHasSeenYet",
)


class EveryTool(HookCase):

    def test_reads_and_bookkeeping_make_no_call_and_print_nothing(self):
        for tool in _DECIDED_HERE:
            with self.subTest(tool):
                self.assertEqual(self.run_hook(tool), (0, "", ""))
                self.assertEqual(self.requests, [])

    def test_everything_else_reaches_the_guard(self):
        for tool in _SENT_TO_THE_GUARD:
            with self.subTest(tool):
                del self.requests[:]
                code, _, err = self.run_hook(tool, {"command": "ls", "file_path": "a.txt", "content": "x"})
                self.assertEqual(code, 0, err)
                self.assertEqual(len(self.guard_bodies()), 1)

    def test_reads_work_while_the_guard_is_down(self):
        for tool in ("Read", "AskUserQuestion"):
            with self.subTest(tool):
                self.assertEqual(self.run_hook(tool, DASHCLAW_BASE_URL="http://127.0.0.1:1"), (0, "", ""))

    def test_an_owner_who_lists_categories_still_governs_them(self):
        self.run_hook("AskUserQuestion", DASHCLAW_GOVERNED_CATEGORIES="execution,interactive")
        self.assertEqual(len(self.guard_bodies()), 1)
        self.run_hook("Read", DASHCLAW_GOVERNED_CATEGORIES="all")
        self.assertEqual(len(self.guard_bodies()), 2)

    def test_a_shell_command_under_another_name_is_judged_as_one(self):
        command = "rm -rf /srv/data"
        self.run_hook("Bash", {"command": command})
        expected = self.guard_bodies()[0]
        for tool in ("Monitor", "terminal"):
            with self.subTest(tool):
                del self.requests[:]
                self.run_hook(tool, {"command": command, "description": "watch it"})
                body = self.guard_bodies()[0]
                for field in ("action_type", "risk_score", "reversible", "declared_goal", "act", "tool"):
                    self.assertEqual(body[field], expected[field], field)
                # The harness runs its own tool, so the call cannot be redirected
                # into a staging copy the way a Bash call can.
                self.assertNotIn("allow_contained", body.get("client_capabilities") or [])

    def test_a_monitor_without_a_command_keeps_its_name(self):
        self.run_hook("Monitor", {"url": "wss://example.com/feed"})
        self.assertEqual(self.guard_bodies()[0]["tool"]["name"], "Monitor")

    def test_input_that_is_not_an_object_is_still_governed(self):
        code, _, err = self.run_hook("ToolNobodyHasSeenYet", "do the thing")
        self.assertEqual(code, 0, err)
        self.assertIn("do the thing", self.guard_bodies()[0]["declared_goal"])


if __name__ == "__main__":
    unittest.main()
