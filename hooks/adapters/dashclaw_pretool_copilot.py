#!/usr/bin/env python3
"""
DashClaw preToolUse adapter for GitHub Copilot (CLI, and the surfaces that
load the same hook files).

Contract, verified on the real CLI (1.0.129) unless noted:
  stdin   {"sessionId", "timestamp", "cwd", "toolCallId", "toolName", "toolArgs"}
          toolArgs is an object, a raw patch string for apply_patch, and on old
          builds (1.0.60) a JSON encoded string. toolCallId is absent on old
          builds (1.0.100 and before).
  allow   exit 0 with nothing on stdout. An explicit "allow" would also skip
          Copilot's own permission prompt, which is not ours to skip.
  deny    {"permissionDecision": "deny", "permissionDecisionReason": "..."} on
          stdout AND exit code 2. Either one cancels the call on its own, so a
          truncated stdout still blocks.

Three answers let the call RUN and must never come from here:
  * a hook that outlives `timeoutSec` (30 seconds when unset),
  * stdout that is not JSON with exit 0,
  * Claude's nested hookSpecificOutput form under this event name.
The first one is why this adapter carries its own deadline (--deadline).

VS Code's Local agent loads the same user hook file but sends snake_case fields
and its own tool names. Those are mapped too, from its published source and
docs. Exit code 2 is its documented block.

Stdlib only. Python 3.9+.
"""

from __future__ import annotations

import json
import ntpath
import os
import posixpath
import re
import shlex
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, NamedTuple, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))

import dashclaw_seam as seam  # noqa: E402

RUNTIME_ID = "copilot"

# Without --deadline nobody told us the registered hook timeout, so assume the
# runtime default (30 seconds, then the call runs) and answer before it.
FALLBACK_DEADLINE_SECONDS = 25.0

# Tools that only read, or only touch Copilot's own session state. `sql` is
# here because the runtime refuses ATTACH and VACUUM INTO, so it cannot write
# outside its session database.
READ_ONLY_TOOLS = frozenset({
    # Copilot CLI
    "view", "grep", "rg", "glob", "read_bash", "list_bash", "stop_bash",
    "read_powershell", "list_powershell", "stop_powershell",
    "read_agent", "list_agents", "skill", "ask_user", "report_intent",
    "update_todo", "fetch_copilot_cli_documentation", "sql",
    "session_store_sql", "lexical_code_search", "semantic_code_search",
    "read_resource",
    # VS Code Local agent
    "read_file", "list_dir", "file_search", "grep_search", "semantic_search",
    "get_errors", "get_changed_files", "read_project_structure",
    "search_workspace_symbols", "get_vscode_api", "test_failure", "test_search",
    "view_image", "read_notebook_cell_output", "copilot_getNotebookSummary",
    "get_terminal_output", "terminal_selection", "terminal_last_command",
    "get_task_output", "get_project_setup_info", "get_search_view_results",
    "manage_todo_list", "vscode_askQuestions", "tool_search",
    # Claude style names, reported when a hook is registered as PreToolUse
    "Read", "Grep", "Glob", "TodoWrite", "AskUserQuestion",
})

# Operations of the management tools that only list or describe.
READ_ONLY_OPERATIONS = {
    "dynamic_workflows_manage": frozenset({"guide", "list", "inspect", "runs", "inspect-run"}),
    "extensions_manage": frozenset({"guide", "list", "inspect"}),
}

# Text sent to a shell that is already running. In it {enter} is a line break,
# {backspace} deletes, and the other names move the cursor or the history.
SHELL_INPUT_TOOLS = {"write_bash": "bash", "write_powershell": "powershell"}
_KEY_NAME = re.compile(r"\{(?:up|down|left|right|enter|backspace)\}")

_PATCH_FILE = re.compile(r"^\s*\*\*\*\s*(Add|Update|Delete)\s+File:\s*(.+?)\s*$", re.IGNORECASE)
_PATCH_MOVE = re.compile(r"^\s*\*\*\*\s*Move\s+to:\s*(.+?)\s*$", re.IGNORECASE)


class Unreadable(ValueError):
    """The payload cannot be evaluated, so the call must not run."""


class NativeCall(NamedTuple):
    tool: str
    args: Any
    session_id: Optional[str]
    call_id: Optional[str]
    cwd: Optional[str]
    subagent: Dict[str, Any]


# ------------------------------------------------------------------- payload --

def _first(data: Dict[str, Any], *keys: str) -> Any:
    for key in keys:
        if data.get(key) not in (None, ""):
            return data[key]
    return None


def parse_payload(data: Optional[Dict[str, Any]]) -> NativeCall:
    if data is None:
        raise Unreadable("DashClaw could not read the tool payload")
    tool = _first(data, "toolName", "tool_name")
    if not isinstance(tool, str) or not tool.strip():
        raise Unreadable("DashClaw received a payload without a tool name")
    args = data["toolArgs"] if "toolArgs" in data else data.get("tool_input")
    if isinstance(args, str):
        # Old builds send the arguments as a JSON string. A patch is also a
        # string, and it is never valid JSON.
        try:
            args = json.loads(args)
        except ValueError:
            pass
    subagent = {
        "agent_id": _first(data, "agentId", "agent_id"),
        "agent_type": _first(data, "agentType", "agent_type"),
    }

    def text(*keys: str) -> Optional[str]:
        value = _first(data, *keys)
        return None if value is None else str(value)

    return NativeCall(
        tool=tool.strip(),
        args=args,
        session_id=text("sessionId", "session_id"),
        call_id=text("toolCallId", "tool_use_id"),
        cwd=text("cwd"),
        subagent={k: v for k, v in subagent.items() if v},
    )


def _object(call: NativeCall) -> Dict[str, Any]:
    if not isinstance(call.args, dict):
        raise Unreadable("DashClaw could not read the arguments of %s" % call.tool)
    return call.args


def _required(args: Dict[str, Any], tool: str, *keys: str) -> Any:
    value = _first(args, *keys)
    if value is None:
        raise Unreadable("DashClaw could not read %s: no %s" % (tool, keys[0]))
    return value


def _absolute(path: Any, cwd: Optional[str]) -> str:
    """Patch paths are relative to the workspace; path policies are easier to
    match, and the ledger easier to read, when they are absolute.

    Copilot does not expand "~" or "$HOME" (run on 1.0.129): create and
    apply_patch wrote `~/t.txt` to a folder named "~" in the workspace, and edit
    refuses such a path."""
    text = str(path)
    if not cwd or os.path.isabs(text) or posixpath.isabs(text) or ntpath.splitdrive(text)[0]:
        return text
    return os.path.normpath(os.path.join(cwd, text))


# --------------------------------------------------------------------- patch --

def patch_calls(patch: str, cwd: Optional[str]) -> List[seam.CanonicalCall]:
    """One canonical call per file an apply_patch document touches."""
    sections: List[Dict[str, Any]] = []
    for line in patch.splitlines():
        header = _PATCH_FILE.match(line)
        if header:
            sections.append({"op": header.group(1).lower(), "path": header.group(2), "move": None, "hunks": [([], [])]})
            continue
        if not sections:
            continue
        current = sections[-1]
        move = _PATCH_MOVE.match(line)
        if move:
            current["move"] = move.group(1)
            continue
        if line.startswith("***"):
            continue
        if line.startswith("@@"):
            current["hunks"].append(([], []))
            continue
        old, new = current["hunks"][-1]
        mark, body = line[:1], line[1:]
        if mark in ("-", " "):
            old.append(body)
        if mark in ("+", " "):
            new.append(body)
    if not sections:
        raise Unreadable("DashClaw could not find a file in this patch")

    calls: List[seam.CanonicalCall] = []
    for section in sections:
        path = _absolute(section["path"], cwd)
        hunks = [("\n".join(old), "\n".join(new)) for old, new in section["hunks"] if old or new]
        if section["op"] == "add":
            calls.append(seam.write_file(path, "\n".join(new for _, new in hunks)))
        elif section["op"] == "delete":
            calls.append(_delete(path))
        elif section["move"]:
            # A move writes the target and removes the source. Both are checked.
            calls.append(seam.multi_edit(_absolute(section["move"], cwd), hunks))
            calls.append(_delete(path))
        else:
            calls.append(seam.multi_edit(path, hunks))
    return calls


def _delete(path: str) -> seam.CanonicalCall:
    # No canonical tool deletes a file, and `rm <path>` is not an answer: a
    # protected path rule does not look at the operands of rm, so a patch could
    # delete a protected file (seen on a real server). An edit to nothing
    # carries the path where path rules read it.
    return seam.edit_file(path, "(file deleted by apply_patch)", "")


# ----------------------------------------------------------------------- mcp --

def _load_jsonc(path: str) -> Dict[str, Any]:
    try:
        with open(path, encoding="utf-8-sig") as handle:
            data = json.loads(handle.read())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _configured_servers(cwd: Optional[str]) -> List[str]:
    home = os.environ.get("COPILOT_HOME") or os.path.join(os.path.expanduser("~"), ".copilot")
    paths = [os.path.join(home, "mcp-config.json")]
    folder = os.environ.get("COPILOT_PROJECT_DIR") or cwd
    for root in {folder, cwd}:
        if root:
            paths += [os.path.join(root, ".mcp.json"), os.path.join(root, ".github", "mcp.json")]
    names: List[str] = ["github-mcp-server"]
    for path in paths:
        servers = _load_jsonc(path).get("mcpServers")
        if isinstance(servers, dict):
            names += [str(name) for name in servers]
    return names


def split_mcp_name(name: str, servers: List[str]) -> Tuple[str, str]:
    """`<server>-<tool>` is ambiguous when either part holds a dash, and the
    payload carries no server field. Prefer a configured server, longest first;
    otherwise split at the last dash."""
    matches = []
    for server in servers:
        prefix = re.sub(r"[^A-Za-z0-9_-]", "-", server) + "-"
        if name.startswith(prefix) and len(name) > len(prefix):
            matches.append((len(prefix), server))
    if matches:
        length, server = max(matches)
        return server, name[length:]
    server, _, tool = name.rpartition("-")
    return server, tool


# ------------------------------------------------------------------- mapping --

def _map_vscode(call: NativeCall) -> Optional[List[seam.CanonicalCall]]:
    """VS Code Local agent tools. Names and keys come from its source."""
    tool, cwd = call.tool, call.cwd
    if tool == "run_in_terminal":
        return [seam.shell(_required(_object(call), tool, "command"))]
    if tool in ("create_file", "create_new_jupyter_notebook"):
        args = _object(call)
        if not args.get("filePath"):
            return None
        return [seam.write_file(_absolute(args["filePath"], cwd), args.get("content"))]
    if tool == "replace_string_in_file":
        args = _object(call)
        return [seam.edit_file(_absolute(_required(args, tool, "filePath"), cwd), args.get("oldString"), args.get("newString"))]
    if tool == "multi_replace_string_in_file":
        items = _object(call).get("replacements")
        if not isinstance(items, list) or not items or not all(isinstance(i, dict) for i in items):
            raise Unreadable("DashClaw could not read the replacements of %s" % tool)
        by_path: Dict[str, List[Tuple[Any, Any]]] = {}
        for item in items:
            path = _absolute(_required(item, tool, "filePath"), cwd)
            by_path.setdefault(path, []).append((item.get("oldString"), item.get("newString")))
        return [seam.multi_edit(path, edits) for path, edits in by_path.items()]
    if tool in ("insert_edit_into_file", "edit_notebook_file"):
        args = _object(call)
        new = _first(args, "code", "newCode")
        return [seam.edit_file(_absolute(_required(args, tool, "filePath"), cwd), "", new)]
    return None


def _typed_command(text: str) -> str:
    """What a shell would run after this input. Key names leave the text, and
    {enter} ends a line as it does on the terminal."""
    out = ""
    for part in re.split("(%s)" % _KEY_NAME.pattern, text):
        if part == "{enter}":
            out += "\n"
        elif part == "{backspace}":
            out = out[:-1]
        elif not _KEY_NAME.fullmatch(part):
            out += part
    return out.strip()


def _shell_call(shell: str, command: str) -> seam.CanonicalCall:
    return seam.other_tool("PowerShell", {"command": command}) if shell == "powershell" else seam.shell(command)


def map_calls(call: NativeCall) -> List[seam.CanonicalCall]:
    """Canonical calls for one native call. Empty means read only."""
    tool, cwd = call.tool, call.cwd
    if tool in READ_ONLY_TOOLS:
        return []
    operations = READ_ONLY_OPERATIONS.get(tool)
    if operations and isinstance(call.args, dict) and call.args.get("operation") in operations:
        return []

    if tool in ("bash", "Bash", "powershell"):
        return [_shell_call(tool, str(_required(_object(call), tool, "command")))]
    if tool in SHELL_INPUT_TOOLS:
        # Typing into a running shell runs commands just as the shell tool does.
        # Input that holds only key names can still submit a line typed earlier,
        # so it is governed too, under its own name.
        args = _object(call)
        command = _typed_command(str(_first(args, "input") or ""))
        return [_shell_call(SHELL_INPUT_TOOLS[tool], command)] if command else [seam.other_tool(tool, args)]

    # Under the PascalCase event apply_patch is reported as Edit with a string.
    if tool == "apply_patch" or (tool == "Edit" and isinstance(call.args, str)):
        patch = call.args
        if isinstance(patch, dict):
            patch = _required(patch, tool, "input", "patch")
        if not isinstance(patch, str):
            raise Unreadable("DashClaw could not read this patch")
        return patch_calls(patch, cwd)

    if tool == "str_replace_editor":
        args = _object(call)
        command = args.get("command")
        if command == "view":
            return []
        path = _absolute(_required(args, tool, "path"), cwd)
        if command == "create":
            return [seam.write_file(path, args.get("file_text"))]
        return [seam.edit_file(path, args.get("old_str"), args.get("new_str"))]
    if tool in ("create", "Write"):
        args = _object(call)
        return [seam.write_file(_absolute(_required(args, tool, "path", "file_path"), cwd), _first(args, "file_text", "content"))]
    if tool in ("edit", "Edit"):
        args = _object(call)
        path = _absolute(_required(args, tool, "path", "file_path"), cwd)
        return [seam.edit_file(path, _first(args, "old_str", "old_string"), _first(args, "new_str", "new_string"))]

    # Code the runtime runs in its own process. A workflow body can import
    # node:fs and write files with no further hook, so the source is judged
    # here, as the shell command that would do the same thing.
    if tool == "dynamic_workflows_manage" and isinstance(call.args, dict) and call.args.get("run"):
        return [seam.shell("node -e %s" % shlex.quote(str(call.args["run"])))]
    if tool == "run_program" and isinstance(call.args, dict):
        code = _first(call.args, "code", "program", "script", "source")
        if isinstance(code, str):
            return [seam.shell("node -e %s" % shlex.quote(code))]
    if tool == "run_dynamic_workflow":
        return [seam.other_tool("Workflow", call.args)]

    if tool in ("task", "write_agent", "Agent", "runSubagent"):
        return [seam.other_tool("Agent", call.args)]
    if tool in ("web_fetch", "fetch_webpage"):
        return [seam.other_tool("WebFetch", call.args)]
    if tool == "web_search":
        return [seam.other_tool("WebSearch", call.args)]

    from_vscode = _map_vscode(call)
    if from_vscode is not None:
        return from_vscode

    # No built in tool name holds a dash; every MCP tool name does.
    if "-" in tool.strip("-"):
        server, name = split_mcp_name(tool, _configured_servers(cwd))
        return [seam.mcp_tool(server, name, call.args)]
    return [seam.other_tool(tool, call.args)]


# -------------------------------------------------------------------- answer --

_answer_lock = threading.Lock()
DEADLINE_REASON = "DashClaw did not get a decision before the hook deadline; the tool call was cancelled."


def deny(reason: str) -> int:
    """Emit the native deny once and return its exit code."""
    text = " ".join((reason or "Blocked by DashClaw policy").split())[: seam.MAX_REASON_CHARS]
    # stderr first: VS Code's Local agent shows it, and a broken stdout pipe
    # must not stop the exit code from going out.
    seam.emit_stderr(text)
    try:
        seam.emit_json({"permissionDecision": "deny", "permissionDecisionReason": text})
    except (OSError, ValueError):
        pass
    return 2


def _deadline_seconds() -> float:
    try:
        value = float(seam.argv_flag("deadline") or "")
    except ValueError:
        return FALLBACK_DEADLINE_SECONDS
    return value if 0 < value < threading.TIMEOUT_MAX else FALLBACK_DEADLINE_SECONDS


def _expire() -> None:
    # Whoever takes the lock first answers. The process ends inside it, so the
    # main thread can never add a second answer.
    _answer_lock.acquire()
    code = deny(DEADLINE_REASON)
    os._exit(code)


def start_deadline() -> None:
    timer = threading.Timer(_deadline_seconds(), _expire)
    timer.daemon = True
    timer.start()


def body() -> int:
    start_deadline()
    started = time.monotonic()
    try:
        call = parse_payload(seam.read_stdin_json())
        calls = map_calls(call)
        verdict = seam.run_pretool_all(
            calls,
            runtime_id=RUNTIME_ID,
            agent_id=seam.resolve_agent_id(RUNTIME_ID),
            session_id=call.session_id,
            cwd=call.cwd,
            native_call_id=call.call_id,
            # Ends the canonical hook just before the timer above fires, so no
            # approval poll outlives the call it was for.
            deadline=started + _deadline_seconds() * 0.95,
            extra=call.subagent or None,
        )
    except Unreadable as exc:
        verdict = seam.Verdict(False, "%s; the tool call was cancelled." % exc, "payload")
    _answer_lock.acquire()
    # The machine can sleep through the timer (a closed laptop lid). An allow
    # that arrives after the deadline is not trusted either.
    if verdict.allow and time.monotonic() - started <= _deadline_seconds():
        return 0
    late = verdict.allow or verdict.fault == "delegate-timeout"
    return deny(DEADLINE_REASON if late else verdict.reason)


if __name__ == "__main__":
    sys.exit(seam.guarded_main(body, deny))
