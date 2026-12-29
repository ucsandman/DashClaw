#!/usr/bin/env python3
"""
OpenHands PreToolUse adapter, for the OpenHands CLI and the agent server that
Agent Canvas runs on. Both read the same hooks.json and send the same payload.

Native contract (verified on openhands 1.16.0 and openhands-agent-server 1.73.1):
  stdin   {"event_type": "PreToolUse", "tool_name", "tool_input": {..., "kind"},
           "session_id", "working_dir", ...}
  allow   exit 0 with nothing on stdout
  deny    exit 2 with the reason on stderr and nothing on stdout

OpenHands lets the call RUN when a hook exits with any other code, is killed or
times out. JSON on stdout can also overrule exit 2 ({"decision": null} does),
and an answer in Claude Code's format is ignored. So this script never writes
to stdout. The registered command wraps it so that a Python that cannot start
is a deny too (cli/lib/openhands/install.js).

The payload carries no tool call id, so the shared core allocates one and the
PostToolUse adapter claims it.
"""

from __future__ import annotations

import os
import re
import sys
from typing import Any, Dict, List, Optional

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dashclaw_seam as seam  # noqa: E402

RUNTIME_ID = "openhands"

# Built in tools that only read, or only change the conversation's own state.
# Everything absent from this set and from map_calls is governed as an unknown
# tool. invoke_skill is absent on purpose: a skill can carry shell commands
# that OpenHands runs while it renders the skill.
UNGOVERNED_TOOLS = frozenset({
    "think", "finish", "task_tracker", "ask_user",
    "read_file", "list_directory", "glob", "grep",
    "browser_get_state", "browser_get_content", "browser_list_tabs",
    "list_workers", "read_worker", "list_artifacts", "read_artifact",
    "read_project_memory", "find_conversations", "read_conversation",
})

# Tools that hand work to another agent. OpenHands runs no hook for the tool
# calls that agent makes, so nothing inside it can be checked.
DELEGATING_TOOLS = frozenset({"task", "delegate", "workflow", "start_child_conversation", "message_worker"})
ALLOW_SUBAGENTS_FLAG = "--allow-subagents"
SUBAGENT_REASON = (
    "DashClaw cancelled this call: OpenHands runs no hooks for tool calls made by a sub agent, so DashClaw cannot "
    "check them (OpenHands/software-agent-sdk issue 7707). Do this work in the current session instead."
)

_PATCH_FILE = re.compile(r"^\*\*\* (Add|Update|Delete) File: (.*)$")
_PATCH_MOVE = re.compile(r"^\*\*\* Move to: (.*)$")


class Unmappable(ValueError):
    """The payload cannot be described truthfully, so it cannot be allowed."""


def _link_target(path: str, cwd: Optional[str]) -> Optional[str]:
    """Where a write really lands when `path` goes through a symbolic link.

    A link above the workspace (macOS `/tmp`) is not a detour by the agent, and
    checking it too would put every call in the ledger twice."""
    real = os.path.realpath(path)
    expected = path
    if cwd:
        root = os.path.normpath(cwd)
        if path.startswith(root + os.sep):
            expected = os.path.join(os.path.realpath(root), os.path.relpath(path, root))
    return None if os.path.normcase(real) == os.path.normcase(expected) else real


def target_paths(raw: Any, cwd: Optional[str]) -> List[str]:
    """Every name of the file a native path lands in. Usually one."""
    if not isinstance(raw, str) or not raw:
        raise Unmappable("the tool call names no file")
    path = os.path.normpath(os.path.join(cwd, raw) if cwd else raw)
    target = _link_target(path, cwd)
    return [path, target] if target else [path]


def patch_calls(patch: Any, cwd: Optional[str]) -> List[seam.CanonicalCall]:
    """One canonical call per file an apply_patch document touches."""
    sections: List[Dict[str, Any]] = []
    for line in str(patch or "").splitlines():
        header = _PATCH_FILE.match(line)
        move = _PATCH_MOVE.match(line)
        if header:
            sections.append({"op": header.group(1), "path": header.group(2), "move": None, "old": [], "new": []})
        elif not sections:
            continue
        elif move:
            sections[-1]["move"] = move.group(1)
        elif line[:1] in ("+", "-", " "):
            if line[0] != "+":
                sections[-1]["old"].append(line[1:])
            if line[0] != "-":
                sections[-1]["new"].append(line[1:])
    if not sections:
        raise Unmappable("the patch names no file")
    calls: List[seam.CanonicalCall] = []
    for section in sections:
        old, new = "\n".join(section["old"]), "\n".join(section["new"])
        for path in target_paths(section["path"], cwd):
            if section["op"] == "Add":
                calls.append(seam.write_file(path, new))
            elif section["op"] == "Delete":
                # No canonical delete exists. An edit to nothing keeps path policies in force.
                calls.append(seam.edit_file(path, "(file deleted by apply_patch)", ""))
            else:
                calls.append(seam.edit_file(path, old, new))
        if section["move"]:
            calls.extend(seam.write_file(path, new) for path in target_paths(section["move"], cwd))
    return calls


def _file_editor(tool_input: Dict[str, Any], cwd: Optional[str]) -> List[seam.CanonicalCall]:
    command = tool_input.get("command")
    if command == "view":
        return []
    paths = target_paths(tool_input.get("path"), cwd)
    if command == "create":
        return [seam.write_file(path, tool_input.get("file_text")) for path in paths]
    # str_replace, insert, and undo_edit, which writes an earlier version back.
    # A command added later is treated as an edit too.
    return [seam.edit_file(path, tool_input.get("old_str"), tool_input.get("new_str")) for path in paths]


def _terminal(tool_input: Dict[str, Any]) -> List[seam.CanonicalCall]:
    command = tool_input.get("command")
    if not isinstance(command, str):
        raise Unmappable("the terminal call carries no command")
    # An empty command only reads more output from the running one.
    return [seam.shell(command)] if command else []


def map_calls(payload: Dict[str, Any]) -> List[seam.CanonicalCall]:
    """Native payload to canonical calls. Used by the pre and the post hook, so
    both derive the same pairing key."""
    name = payload.get("tool_name")
    if not isinstance(name, str) or not name:
        raise Unmappable("the payload names no tool")
    tool_input = payload.get("tool_input")
    if tool_input is None:
        tool_input = {}
    if not isinstance(tool_input, dict):
        raise Unmappable("tool_input is not an object")
    cwd = working_dir(payload)

    # Checked before any name: an MCP server may call its tool "read_file".
    if tool_input.get("kind") == "MCPToolAction":
        # The payload does not say which server the tool belongs to.
        return [seam.mcp_tool(None, name, tool_input.get("data"))]
    if name in UNGOVERNED_TOOLS:
        return []
    if name in ("terminal", "bash", "execute_bash"):
        return _terminal(tool_input)
    if name in ("file_editor", "planning_file_editor", "str_replace_editor"):
        return _file_editor(tool_input, cwd)
    if name == "write_file":
        return [seam.write_file(path, tool_input.get("content")) for path in target_paths(tool_input.get("file_path"), cwd)]
    if name == "edit":
        return [
            seam.edit_file(path, tool_input.get("old_string"), tool_input.get("new_string"))
            for path in target_paths(tool_input.get("file_path"), cwd)
        ]
    if name == "apply_patch":
        return patch_calls(tool_input.get("patch"), cwd)
    if name == "task":
        # The canonical name for a sub agent spawn.
        return [seam.other_tool("Agent", {key: tool_input.get(key) for key in ("subagent_type", "description", "prompt")})]
    return [seam.other_tool(name, {key: value for key, value in tool_input.items() if key != "kind"})]


def working_dir(payload: Dict[str, Any]) -> Optional[str]:
    value = payload.get("working_dir")
    return value if isinstance(value, str) and value else None


def delegation_is_refused(payload: Dict[str, Any]) -> bool:
    """True for a sub agent call that the operator has not opted into.

    The opt in is a flag on the registered command, never an environment
    variable, because the agent's own shell could have set one."""
    tool_input = payload.get("tool_input")
    if isinstance(tool_input, dict) and tool_input.get("kind") == "MCPToolAction":
        return False
    if payload.get("tool_name") not in DELEGATING_TOOLS or ALLOW_SUBAGENTS_FLAG in sys.argv[1:]:
        return False
    # Observe mode never cancels anything.
    return seam._read_hook_env_value("DASHCLAW_HOOK_MODE") != "observe"


def deny(reason: str) -> int:
    seam.emit_stderr(reason)
    return 2


def body() -> int:
    payload = seam.read_stdin_json()
    if payload is None:
        return deny("DashClaw could not read the hook payload; the tool call was cancelled.")
    try:
        calls = map_calls(payload)
    except Unmappable as exc:
        return deny("DashClaw cannot evaluate this call (%s); the tool call was cancelled." % exc)
    call = {
        "runtime_id": RUNTIME_ID,
        "agent_id": seam.resolve_agent_id(RUNTIME_ID),
        "session_id": payload.get("session_id"),
        "cwd": working_dir(payload),
    }
    refused = delegation_is_refused(payload)
    if refused:
        # The call is evaluated only to put it in the ledger. Nobody should be
        # asked to approve something that is refused either way, so do not wait.
        os.environ["DASHCLAW_APPROVAL_TIMEOUT"] = "0"
    verdict = seam.run_pretool_all(calls, **call)
    if refused:
        if verdict.allow:
            # OpenHands reports no outcome for a cancelled call. Without this
            # the ledger would show the sub agent as running.
            seam.run_posttool(calls, tool_response={"error": SUBAGENT_REASON}, **call)
        return deny(SUBAGENT_REASON)
    return 0 if verdict.allow else deny(verdict.reason)


if __name__ == "__main__":
    sys.exit(seam.guarded_main(body, deny))
