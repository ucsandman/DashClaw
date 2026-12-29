#!/usr/bin/env python3
"""
Gemini CLI BeforeTool adapter.

Native contract (verified on @google/gemini-cli 0.74.1):
  stdin   {"session_id", "cwd", "hook_event_name": "BeforeTool", "tool_name",
           "tool_input", "mcp_context"?}
  allow   exit 0 with nothing on stdout
  deny    exit 0 with exactly one JSON object on stdout:
          {"decision": "deny", "reason": "..."}

Gemini lets the call RUN when a hook exits 1, is killed, times out, exits 2
without output, or prints anything but JSON on stdout. So this script never
answers with an exit code: every refusal is the JSON object, and nothing else
is ever written to stdout. "ask" is never sent, because a headless run hangs
on it. The registered command wraps this script so that a Python that cannot
start is a deny too (cli/lib/gemini/install.js).

The payload carries no tool call id, so the shared core allocates one and the
AfterTool adapter claims it.
"""

from __future__ import annotations

import os
import re
import shlex
import sys
from typing import Any, Dict, List, Optional
from urllib.parse import unquote

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dashclaw_seam as seam  # noqa: E402

RUNTIME_ID = "gemini"

# Built in tools that only read, or only change the CLI's own conversation
# state. Everything absent from this set and from map_calls is governed as an
# unknown tool, including web_fetch and google_web_search, which send data out.
UNGOVERNED_TOOLS = frozenset({
    "read_file", "read_many_files", "list_directory", "glob",
    "grep_search", "search_file_content", "get_internal_docs",
    "list_background_processes", "read_background_output",
    "list_mcp_resources", "read_mcp_resource",
    "update_topic", "write_todos", "ask_user", "complete_task", "activate_skill",
    "enter_plan_mode", "exit_plan_mode",
    "tracker_create_task", "tracker_update_task", "tracker_get_task",
    "tracker_list_tasks", "tracker_add_dependency", "tracker_visualize",
})


class Unmappable(ValueError):
    """The payload cannot be described truthfully, so it cannot be allowed."""


def _decode_like_gemini(path: str) -> str:
    """Gemini runs decodeURIComponent over the path before it writes, so
    `%2Eenv` lands in `.env`. Policy must see the name that is written. A
    malformed escape makes the JavaScript call throw, and Gemini then keeps the
    whole path as it was."""
    if re.search(r"%(?![0-9A-Fa-f]{2})", path):
        return path
    try:
        return unquote(path, errors="strict")
    except UnicodeDecodeError:
        return path


def _link_target(path: str, cwd: Optional[str]) -> Optional[str]:
    """Where a write really lands when `path` goes through a symbolic link.

    Gemini follows links before it writes, so `notes.txt` linked to `.env`
    changes `.env`. A link above the workspace (macOS `/tmp`) is not a detour
    by the agent, and checking it too would put every call in the ledger twice."""
    real = os.path.realpath(path)
    expected = path
    if cwd:
        root = os.path.normpath(cwd)
        if path.startswith(root + os.sep):
            expected = os.path.join(os.path.realpath(root), os.path.relpath(path, root))
    return None if os.path.normcase(real) == os.path.normcase(expected) else real


def target_paths(raw: Any, cwd: Optional[str]) -> List[str]:
    """Every file a native `file_path` may land in. Usually one."""
    if not isinstance(raw, str) or not raw:
        raise Unmappable("the tool call names no file_path")
    clean = raw.replace("\0", "")
    names = [clean]
    if clean.startswith("@") and len(clean) > 1:
        # Gemini drops a leading "@" when no file by the literal name exists.
        # Which one it picks depends on the disk a moment from now, so both
        # names have to be allowed.
        stripped = clean[1:].lstrip("/\\")
        if stripped:
            names.append(stripped)
    out: List[str] = []
    for name in names:
        full = os.path.join(cwd, name) if cwd and not os.path.isabs(name) else name
        full = os.path.normpath(_decode_like_gemini(full))
        for path in (full, _link_target(full, cwd)):
            if path and path not in out:
                out.append(path)
    return out


def _shell_command(tool_input: Dict[str, Any]) -> str:
    command = tool_input.get("command")
    if not isinstance(command, str) or not command.strip():
        raise Unmappable("the shell call carries no command")
    directory = tool_input.get("dir_path")
    # The working directory changes what a relative path in the command means,
    # so it belongs in the evidence.
    return "cd %s && %s" % (shlex.quote(str(directory)), command) if directory else command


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
    cwd = payload.get("cwd") if isinstance(payload.get("cwd"), str) else None

    context = payload.get("mcp_context")
    if isinstance(context, dict):
        # The joined name cannot be split reliably (both halves may contain
        # "_") and is truncated past 64 characters. The context has the parts.
        return [seam.mcp_tool(context.get("server_name"), context.get("tool_name"), tool_input)]
    if name.startswith("mcp_"):
        server, _, tool = name[len("mcp_"):].partition("_")
        return [seam.mcp_tool(server, tool, tool_input)]
    if name in UNGOVERNED_TOOLS:
        return []
    if name == "run_shell_command":
        return [seam.shell(_shell_command(tool_input))]
    if name == "write_file":
        return [seam.write_file(path, tool_input.get("content")) for path in target_paths(tool_input.get("file_path"), cwd)]
    if name == "replace":
        return [
            seam.edit_file(path, tool_input.get("old_string"), tool_input.get("new_string"))
            for path in target_paths(tool_input.get("file_path"), cwd)
        ]
    if name == "invoke_agent":
        # The canonical name for a sub agent spawn. Calls made inside the sub
        # agent reach this hook on their own.
        return [seam.other_tool("Agent", {"subagent_type": tool_input.get("agent_name"), "prompt": tool_input.get("prompt")})]
    return [seam.other_tool(name, tool_input)]


def ambiguous_edit(payload: Dict[str, Any]) -> bool:
    """True when Gemini would go looking for the file to edit.

    A relative `replace` path that does not exist is matched by name across the
    whole workspace, so `settings.json` may edit `config/settings.json`. The
    payload does not say which file wins."""
    tool_input = payload.get("tool_input")
    if payload.get("tool_name") != "replace" or not isinstance(tool_input, dict) or isinstance(payload.get("mcp_context"), dict):
        return False
    raw = tool_input.get("file_path")
    if not isinstance(raw, str) or not raw or os.path.isabs(raw) or not tool_input.get("old_string"):
        return False
    cwd = payload.get("cwd")
    return not any(os.path.exists(path) for path in target_paths(raw, cwd if isinstance(cwd, str) else None))


def deny(reason: str) -> int:
    seam.emit_json({"decision": "deny", "reason": reason})
    return 0


def body() -> int:
    payload = seam.read_stdin_json()
    if payload is None:
        return deny("DashClaw could not read the hook payload; the tool call was cancelled.")
    try:
        calls = map_calls(payload)
        if ambiguous_edit(payload):
            return deny(
                "DashClaw cannot tell which file this edit would change: the relative path does not exist in the "
                "workspace root. Repeat the edit with an absolute file_path."
            )
    except Unmappable as exc:
        return deny("DashClaw cannot evaluate this call (%s); the tool call was cancelled." % exc)
    verdict = seam.run_pretool_all(
        calls,
        runtime_id=RUNTIME_ID,
        agent_id=seam.resolve_agent_id(RUNTIME_ID),
        session_id=payload.get("session_id"),
        cwd=payload.get("cwd") if isinstance(payload.get("cwd"), str) else None,
    )
    # Nothing on stderr for an allow: Gemini shows it to the user as a message.
    return 0 if verdict.allow else deny(verdict.reason)


if __name__ == "__main__":
    sys.exit(seam.guarded_main(body, deny))
