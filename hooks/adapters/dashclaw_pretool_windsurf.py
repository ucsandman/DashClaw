#!/usr/bin/env python3
"""
Windsurf pre tool adapter: Devin CLI, Devin Desktop, and older Windsurf builds.

Two payload generations reach this script.

1. `PreToolUse`, from ~/.config/devin/config.json (verified on Devin CLI
   3000.18.13):
     stdin   {"hook_event_name": "PreToolUse", "tool_name", "tool_input",
              "tool_use_id", "session_id", "prompt_id"}
     allow   exit 0 with nothing on stdout
     deny    exit 2 with the reason on stderr, or exit 0 with
             {"decision": "block", "reason": "..."} on stdout. Both are sent.
             When both are present the program shows the stderr text.

2. The older Windsurf format, from ~/.codeium/windsurf/hooks.json:
     stdin   {"agent_action_name": "pre_run_command" | "pre_write_code" |
              "pre_mcp_tool_use", "trajectory_id", "execution_id", "tool_info"}
     deny    exit 2 with the reason on stderr. Nothing else blocks.

By default the program lets the call RUN when a hook exits 1, is killed, or
cannot start. The registered command therefore turns every non zero exit into
exit 2 (cli/lib/windsurf/install.js), and this script denies on its own faults.

The payload names no working directory. The hook process is started in the
workspace, and the program sets DEVIN_PROJECT_DIR to it (both verified).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import time
import uuid
from typing import Any, Dict, List, NamedTuple, Optional

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dashclaw_seam as seam  # noqa: E402

RUNTIME_ID = "windsurf"

# Tools that only read, or only change the agent's own conversation state.
# Every name absent from this set and from map_calls is governed as an unknown
# tool, including webfetch, which can carry data out in a URL.
UNGOVERNED_TOOLS = frozenset({
    "read", "notebook_read", "grep", "glob", "find_file_by_name", "get_output",
    "mcp_list_servers", "mcp_list_tools", "mcp_read_resource",
    "read_page_content", "read_subagent", "todo_write", "ask_user_question",
    "close_browser_preview",
})

SHELL_TOOLS = frozenset({"exec", "shell_command"})

# Older format events that are not an action: reads, and the user's own prompt.
UNGOVERNED_LEGACY = frozenset({"pre_read_code", "pre_user_prompt"})

PATCH_FILE_HEADER = re.compile(
    r"^(?:\*\*\* (?:Add File|Update File|Delete File|Move to):[ \t]*(?P<star>.+?)"
    r"|(?:\+\+\+|---)[ \t]+(?P<uni>[^\t\r\n]+?)(?:\t.*)?)[ \t]*\r?$",
    re.MULTILINE,
)


class Unmappable(ValueError):
    """The payload cannot be described truthfully, so it cannot be allowed."""


# ------------------------------------------------------------------- mapping --

def workspace_dir() -> str:
    project = os.environ.get("DEVIN_PROJECT_DIR") or ""
    return project if os.path.isdir(project) else os.getcwd()


def _absolute(path: Any, what: str = "file_path") -> str:
    if not isinstance(path, str) or not path.strip():
        raise Unmappable("the tool call names no %s" % what)
    # Devin expands a leading "~" before it writes (verified), and nothing else:
    # "$HOME/x" and "file:///x" are created literally below the workspace.
    return os.path.normpath(os.path.join(workspace_dir(), os.path.expanduser(path)))


def working_dir(payload: Dict[str, Any]) -> Optional[str]:
    """Where the call runs: the directory a shell call names, else the workspace."""
    if is_legacy(payload):
        fields, key = payload.get("tool_info"), "cwd"
    else:
        fields, key = payload.get("tool_input") if payload.get("tool_name") in SHELL_TOOLS else None, "workdir"
    return seam.resolve_dir(fields.get(key) if isinstance(fields, dict) else None, workspace_dir())


def _shell(command: Any, directory: Optional[str] = None) -> seam.CanonicalCall:
    if not isinstance(command, str) or not command.strip():
        raise Unmappable("the shell call carries no command")
    return seam.shell(command, directory, workspace_dir())


def _strings(value: Any) -> List[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        value = list(value.values())
    if isinstance(value, list):
        return [text for item in value for text in _strings(item)]
    return []


def _patch_calls(tool_input: Dict[str, Any]) -> List[seam.CanonicalCall]:
    """One edit per file a patch names. The argument names of apply_patch are
    not known, so every string in the input is searched for file headers."""
    paths: List[str] = []
    text = "\n".join(_strings(tool_input))
    for match in PATCH_FILE_HEADER.finditer(text):
        path = match.group("star") or match.group("uni") or ""
        if match.group("uni"):
            if path == "/dev/null":
                continue
            path = re.sub(r"^[ab]/", "", path)
        full = _absolute(path)
        if full not in paths:
            paths.append(full)
    return [seam.edit_file(path, "", text) for path in paths]


def _map_devin(payload: Dict[str, Any]) -> List[seam.CanonicalCall]:
    name = payload.get("tool_name")
    if not isinstance(name, str) or not name:
        raise Unmappable("the payload names no tool")
    tool_input = payload.get("tool_input")
    if tool_input is None:
        tool_input = {}
    if not isinstance(tool_input, dict):
        raise Unmappable("tool_input is not an object")

    if name.startswith("mcp__"):
        server, _, tool = name[len("mcp__"):].partition("__")
        return [seam.mcp_tool(server, tool, tool_input)]
    if name in UNGOVERNED_TOOLS:
        return []
    if name in SHELL_TOOLS:
        return [_shell(tool_input.get("command"), working_dir(payload))]
    if name == "write_to_process":
        # Typing into a running shell runs commands just as exec does. Key
        # presses such as <CR> count too: they submit a line typed earlier.
        typed = "".join(str(tool_input.get(key) or "") for key in ("text_input", "bytes_input"))
        return [_shell(typed)] if typed.strip() else [seam.other_tool(name, tool_input)]
    if name == "write":
        return [seam.write_file(_absolute(tool_input.get("file_path")), tool_input.get("content"))]
    if name == "edit":
        return [seam.edit_file(_absolute(tool_input.get("file_path")), tool_input.get("old_string"), tool_input.get("new_string"))]
    if name == "notebook_edit":
        return [seam.edit_file(_absolute(tool_input.get("notebook_path"), "notebook_path"), "", tool_input.get("new_source"))]
    if name == "apply_patch":
        return _patch_calls(tool_input) or [seam.other_tool(name, tool_input)]
    if name == "run_subagent":
        # The canonical name for a sub agent spawn. Calls made inside the sub
        # agent reach this hook on their own (verified).
        return [seam.other_tool("Agent", {"subagent_type": tool_input.get("profile"), "prompt": tool_input.get("task")})]
    return [seam.other_tool(name, tool_input)]


def _map_legacy(payload: Dict[str, Any]) -> List[seam.CanonicalCall]:
    action = str(payload.get("agent_action_name") or "")
    # The post events carry the same tool_info, so both hooks map alike.
    event = re.sub(r"^post_", "pre_", action)
    info = payload.get("tool_info")
    if info is None:
        info = {}
    if not isinstance(info, dict):
        raise Unmappable("tool_info is not an object")
    if event in UNGOVERNED_LEGACY:
        return []
    if event == "pre_run_command":
        return [_shell(info.get("command_line"), working_dir(payload))]
    if event == "pre_write_code":
        path = _absolute(info.get("file_path"))
        edits = [e for e in (info.get("edits") or []) if isinstance(e, dict)]
        if len(edits) == 1 and not edits[0].get("old_string"):
            return [seam.write_file(path, edits[0].get("new_string"))]
        return [seam.multi_edit(path, [(e.get("old_string"), e.get("new_string")) for e in edits])]
    if event == "pre_mcp_tool_use":
        return [seam.mcp_tool(info.get("mcp_server_name"), info.get("mcp_tool_name"), info.get("mcp_tool_arguments"))]
    return [seam.other_tool(event, info)]


def is_legacy(payload: Dict[str, Any]) -> bool:
    return "agent_action_name" in payload


def map_calls(payload: Dict[str, Any]) -> List[seam.CanonicalCall]:
    return _map_legacy(payload) if is_legacy(payload) else _map_devin(payload)


def session_id(payload: Dict[str, Any]) -> Optional[str]:
    value = payload.get("trajectory_id" if is_legacy(payload) else "session_id")
    return str(value) if value else None


def native_call_id(payload: Dict[str, Any]) -> Optional[str]:
    """The call id, qualified by its session and prompt. The model backend
    chooses the bare id, and the server uses ours as an idempotency key: a
    backend that counts from one in every session would replay an old decision."""
    bare = payload.get("tool_use_id")
    if is_legacy(payload) or not bare:
        return None
    return ":".join(str(part) for part in (payload.get("session_id"), payload.get("prompt_id"), bare) if part)


# ------------------------------------------------- one decision, not two rows --
#
# Devin CLI reads both config files, so both of our entries fire for one shell,
# file or MCP call: PreToolUse first, then the older event, one after the other
# (verified). The older payload has no tool call id, but its trajectory_id and
# execution_id equal session_id and prompt_id. The PreToolUse run leaves its
# verdict in a slip, and the older event answers with that verdict instead of
# opening a second ledger row and a second approval. No slip means PreToolUse
# did not govern this call (for example because config.json is malformed, which
# the program answers by running without those hooks), so the older event does.

# Slips live in the installed hook bundle, not in the shared temp folder: there
# another user could plant one that says "allow" under a name they can work out.
SLIP_PREFIX = "windsurf_slip_"
SLIP_MAX_AGE_SECONDS = 600


class Slip(NamedTuple):
    allow: bool
    reason: str


def _slip_key(payload: Dict[str, Any]) -> Optional[str]:
    if is_legacy(payload):
        info = payload.get("tool_info") if isinstance(payload.get("tool_info"), dict) else {}
        parts = [payload.get("trajectory_id"), payload.get("execution_id")]
        action = payload.get("agent_action_name")
        if action == "pre_run_command":
            parts += ["command", info.get("command_line")]
        elif action == "pre_write_code":
            parts += ["file", _absolute(info.get("file_path"))]
        elif action == "pre_mcp_tool_use":
            parts += ["mcp", "mcp__%s__%s" % (info.get("mcp_server_name"), info.get("mcp_tool_name"))]
        else:
            return None
    else:
        tool_input = payload.get("tool_input") if isinstance(payload.get("tool_input"), dict) else {}
        parts = [payload.get("session_id"), payload.get("prompt_id")]
        name = str(payload.get("tool_name") or "")
        if name in SHELL_TOOLS:
            parts += ["command", tool_input.get("command")]
        elif name in ("write", "edit", "notebook_edit"):
            parts += ["file", _absolute(tool_input.get("file_path") or tool_input.get("notebook_path"))]
        elif name.startswith("mcp__"):
            parts += ["mcp", name]
        else:
            return None
    if not all(isinstance(part, str) and part for part in parts):
        return None
    return hashlib.sha256("\n".join(parts).encode("utf-8", "replace")).hexdigest()[:32]


def leave_slip(payload: Dict[str, Any], verdict: seam.Verdict) -> None:
    """Best effort. Without a slip the call is evaluated twice, never skipped."""
    try:
        key = _slip_key(payload)
        if not key:
            return
        folder = seam.STATE_DIR
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        for old in folder.glob(SLIP_PREFIX + "*"):
            try:
                if time.time() - old.stat().st_mtime > SLIP_MAX_AGE_SECONDS:
                    old.unlink()
            except OSError:
                pass
        # One file per call, so two identical calls leave two slips.
        final = folder / ("%s%s_%s" % (SLIP_PREFIX, key, uuid.uuid4().hex))
        fd = os.open(str(final) + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump({"allow": verdict.allow, "reason": verdict.reason}, handle)
        os.replace(str(final) + ".tmp", final)
    except (OSError, ValueError):
        pass


def take_slip(payload: Dict[str, Any]) -> Optional[Slip]:
    # Only the Devin engine runs both hooks. Anywhere else a slip could only be
    # a forgery, for example one written by the governed agent itself.
    if not os.environ.get("DEVIN_PROJECT_DIR"):
        return None
    key = _slip_key(payload)
    if not key:
        return None
    for path in sorted(seam.STATE_DIR.glob("%s%s_*" % (SLIP_PREFIX, key))):
        try:
            info = path.lstat()
            if path.suffix == ".tmp" or time.time() - info.st_mtime > SLIP_MAX_AGE_SECONDS:
                continue
            if hasattr(os, "getuid") and info.st_uid != os.getuid():
                continue
            data = json.loads(path.read_text(encoding="utf-8"))
            path.unlink()  # losing this race means another call owns the slip
            return Slip(data.get("allow") is True, str(data.get("reason") or "Blocked by DashClaw policy"))
        except (OSError, ValueError, AttributeError):
            continue
    return None


# -------------------------------------------------------------------- answer --

def deny_devin(reason: str) -> int:
    seam.emit_json({"decision": "block", "reason": reason})
    seam.emit_stderr(reason)
    return 2


def deny_legacy(reason: str) -> int:
    seam.emit_stderr(reason)
    return 2


def body() -> int:
    payload = seam.read_stdin_json()
    if payload is None:
        return deny_devin("DashClaw could not read the hook payload; the tool call was cancelled.")
    legacy = is_legacy(payload)
    deny = deny_legacy if legacy else deny_devin
    try:
        calls = map_calls(payload)
        if legacy and calls:
            slip = take_slip(payload)
            if slip:
                return 0 if slip.allow else deny(slip.reason)
    except Unmappable as exc:
        return deny("DashClaw cannot evaluate this call (%s); the tool call was cancelled." % exc)
    verdict = seam.run_pretool_all(
        calls,
        runtime_id=RUNTIME_ID,
        agent_id=seam.resolve_agent_id(RUNTIME_ID),
        session_id=session_id(payload),
        cwd=working_dir(payload),
        workspace=workspace_dir(),
        native=(payload.get("agent_action_name"), payload.get("tool_info")) if legacy
        else (payload.get("tool_name"), payload.get("tool_input")),
        # Older builds let the call run when a hook outlives its timer, so
        # several approvals for one call must not add up past it.
        deadline=time.monotonic() + seam.delegate_timeout_seconds(),
        native_call_id=native_call_id(payload),
    )
    if not legacy and calls:
        leave_slip(payload, verdict)
    return 0 if verdict.allow else deny(verdict.reason)


if __name__ == "__main__":
    sys.exit(seam.guarded_main(body, deny_devin))
