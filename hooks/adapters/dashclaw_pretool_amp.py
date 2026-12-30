#!/usr/bin/env python3
"""
DashClaw pre tool adapter for Amp (ampcode CLI, npm @ampcode/cli).

Amp has no command hook. Its cancel point is the plugin event `tool.call`, so
hooks/adapters/amp/dashclaw.ts runs inside Amp and pipes each event here:

  {"thread": {"id"}, "toolUseID", "tool", "input": {...}, "workspace_root"}

The answer is one JSON object plus an exit code, and the plugin needs both to
agree before it lets a call run:

  {"decision": "allow"}                  exit 0
  {"decision": "deny", "reason": "..."}  exit 2

Stdlib only. Python 3.9+.
"""

from __future__ import annotations

import os
import re
import sys
import time
from typing import Any, Dict, List, NamedTuple, Optional, Tuple
from urllib.parse import unquote, urlparse

import dashclaw_seam as seam

RUNTIME_ID = "amp"

# Tools that only read. web_search and read_web_page are not here: they send text out.
READ_ONLY_TOOLS = frozenset((
    "Read", "glob", "Grep", "find_thread", "mac_read_file", "shell_command_status", "skill", "reload_skills",
))
# "Bash" with `cmd` is the name older Amp builds used for shell_command.
SHELL_TOOLS = frozenset(("shell_command", "async_shell_command", "mac_shell", "Bash"))

# Looser than Amp's own parser on purpose (it accepts leading blanks). A context
# line that looks like a header costs one extra question; a header we miss would
# be an ungoverned write.
_PATCH_FILE = re.compile(r"^\s*\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$")
_PATCH_MOVE = re.compile(r"^\s*\*\*\* Move to:\s*(.+?)\s*$")


class NativeCall(NamedTuple):
    calls: List[seam.CanonicalCall]
    native: Tuple[str, Any]
    call_id: Optional[str]
    session_id: Optional[str]
    cwd: Optional[str]
    workspace: Optional[str]


def _absolute(path: Any, root: str) -> str:
    text = "" if path is None else str(path)
    if text.startswith("file://"):
        text = unquote(urlparse(text).path)
        if re.match(r"^/[A-Za-z]:", text):
            text = text[1:]
    text = os.path.expanduser(text) if text.startswith("~") else text
    if text and root and not os.path.isabs(text):
        return os.path.normpath(os.path.join(root, text))
    return text


def patch_calls(patch_text: Any, root: str) -> List[seam.CanonicalCall]:
    """One canonical call per file the patch touches, and one for each rename target."""
    sections: List[Dict[str, Any]] = []
    for line in re.split(r"\r\n|\r|\n", str(patch_text or "")):
        header = _PATCH_FILE.match(line)
        if header:
            sections.append({"op": header.group(1), "path": _absolute(header.group(2), root), "move": None, "hunks": [([], [])]})
            continue
        if not sections:
            continue
        section = sections[-1]
        move = _PATCH_MOVE.match(line)
        if move:
            section["move"] = _absolute(move.group(1), root)
        elif line.startswith("@@"):
            section["hunks"].append(([], []))
        elif line[:1] in ("+", "-", " "):
            old, new = section["hunks"][-1]
            if line[0] != "+":
                old.append(line[1:])
            if line[0] != "-":
                new.append(line[1:])

    calls: List[seam.CanonicalCall] = []
    for section in sections:
        edits = [("\n".join(old), "\n".join(new)) for old, new in section["hunks"] if old or new]
        if section["op"] == "Add":
            calls.append(seam.write_file(section["path"], "\n".join(new for _, new in edits)))
        elif section["op"] == "Delete":
            calls.append(seam.delete_file(section["path"]))
        elif len(edits) > 1:
            calls.append(seam.multi_edit(section["path"], edits))
        else:
            old, new = edits[0] if edits else ("", "")
            calls.append(seam.edit_file(section["path"], old, new))
        if section["move"]:
            calls.append(seam.write_file(section["move"], "\n".join(new for _, new in edits)))
    return calls


def shell_dir(args: Dict[str, Any], root: str) -> Optional[str]:
    """The directory of a shell call. mac_shell names it `cwd`, the others `workdir`."""
    return seam.resolve_dir(_absolute(args.get("workdir") or args.get("cwd"), root), root)


def map_tool(tool: str, args: Dict[str, Any], root: str) -> List[seam.CanonicalCall]:
    if tool in READ_ONLY_TOOLS:
        return []
    if tool in SHELL_TOOLS:
        name, tool_input = seam.shell(args.get("command", args.get("cmd")), shell_dir(args, root), root)
        # The same command on the other machine is another call.
        return [(name, dict(tool_input, machine="mac") if tool == "mac_shell" else tool_input)]
    if tool in ("create_file", "mac_write_file"):
        return [seam.write_file(_absolute(args.get("path"), root), args.get("content"))]
    if tool == "edit_file":
        return [seam.edit_file(_absolute(args.get("path"), root), args.get("old_str"), args.get("new_str"))]
    if tool == "apply_patch":
        # A patch we cannot read still goes to the server, as an unknown tool.
        return patch_calls(args.get("patchText"), root) or [seam.other_tool(tool, args)]
    if tool == "read_web_page":
        return [seam.other_tool("WebFetch", args)]
    if tool == "web_search":
        return [seam.other_tool("WebSearch", {**args, "query": args.get("objective")})]
    target = args.get("destination") or args.get("local_dir")
    if tool in ("download_thread_file", "download_thread_changes", "mac_download") and target:
        return [seam.write_file(_absolute(target, root), "(downloaded by %s)" % tool)]
    if tool.startswith("mcp__"):
        server, separator, name = tool[len("mcp__"):].partition("__")
        if separator:
            return [seam.mcp_tool(server, name, args)]
    return [seam.other_tool(tool, args)]


def parse_native(payload: Optional[Dict[str, Any]]) -> Optional[NativeCall]:
    """The canonical view of one plugin event, or None when it is not one."""
    if not payload or not isinstance(payload.get("tool"), str) or not payload["tool"]:
        return None
    args = payload.get("input")
    if args is None:
        args = {}
    if not isinstance(args, dict):
        return None
    root = payload.get("workspace_root") if isinstance(payload.get("workspace_root"), str) else ""
    thread = payload.get("thread")
    session = thread.get("id") if isinstance(thread, dict) else None
    call_id = payload.get("toolUseID")
    return NativeCall(
        map_tool(payload["tool"], args, root),
        (payload["tool"], args),
        str(call_id) if call_id else None,
        str(session) if session else None,
        (shell_dir(args, root) if payload["tool"] in SHELL_TOOLS else root) or None,
        root or None,
    )


def deny(reason: str) -> int:
    seam.emit_json({"decision": "deny", "reason": reason})
    seam.emit_stderr(reason)
    return 2


def main() -> int:
    native = parse_native(seam.read_stdin_json())
    if native is None:
        return deny("DashClaw received a tool call it could not read; the call was cancelled.")
    verdict = seam.run_pretool_all(
        native.calls,
        runtime_id=RUNTIME_ID,
        agent_id=seam.resolve_agent_id(RUNTIME_ID),
        session_id=native.session_id,
        cwd=native.cwd,
        workspace=native.workspace,
        native=native.native,
        # Several files may each wait for a person. The plugin gives up on the
        # adapter soon after this, and must not leave a hook polling behind it.
        deadline=time.monotonic() + seam.delegate_timeout_seconds(),
        native_call_id=native.call_id,
    )
    if not verdict.allow:
        return deny(verdict.reason)
    seam.emit_json({"decision": "allow"})
    return 0


if __name__ == "__main__":
    sys.exit(seam.guarded_main(main, deny))
