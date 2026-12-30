#!/usr/bin/env python3
"""
DashClaw pre tool adapter for Cursor and its command line successor `grok`.

One adapter answers two hook contracts:

  Cursor contract  ~/.cursor/hooks.json, event preToolUse
      stdin   {"hook_event_name": "preToolUse", "conversation_id", "tool_use_id",
               "tool_name": "Write", "tool_input", "workspace_roots", ...}
      deny    {"permission": "deny", "user_message": "..."} or exit code 2
  Grok contract    ~/.grok/hooks/*.json, event PreToolUse
      stdin   {"hook_event_name": "PreToolUse", "session_id", "tool_use_id",
               "tool_name": "write", "tool_input", "cwd", "workspaceRoot", ...}
      deny    {"decision": "deny", "reason": "..."} or exit code 2

The two tool vocabularies do not overlap in meaning, so the payload needs no
contract flag. The answer is one JSON object that carries both spellings. Each
program ignores the other's fields: a Cursor shaped deny alone is an ALLOW in
`grok`.

Answers that let the call RUN, and must never come from here:
  * `{}` with exit 0, in both, even when the hook is registered failClosed,
  * empty or garbled stdout with exit 0, in `grok`, even with failClosed.
So an allow is always an explicit object, and every other path exits 2.

Two of our own registrations can fire for one call (a user file plus a project
file, or `grok` with its cursor_hook_entries feature on). The canonical hook
derives its idempotency key from the call id, so a second evaluation of the
same call would find the execution already claimed and refuse it. The first
registration evaluates; the others wait for that verdict and repeat it.

Stdlib only. Python 3.9+.
"""

from __future__ import annotations

import hashlib
import json
import ntpath
import os
import posixpath
import re
import shutil
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, NamedTuple, Optional
from urllib.parse import unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))

import dashclaw_seam as seam  # noqa: E402

RUNTIME_ID = "cursor"

READ_ONLY_TOOLS = frozenset({
    # Cursor contract
    "Read", "Grep", "Glob", "List", "LS", "ReadLints",
    "ListMcpResources", "FetchMcpResource",
    # Grok contract
    "read_file", "list_dir", "grep", "todo_write", "search_tool",
    "get_command_or_subagent_output", "kill_command_or_subagent",
    "scheduler_list", "enter_plan_mode", "exit_plan_mode", "ask_user_question",
})

# Native tools whose canonical twin has a risk profile but no typed builder.
CANONICAL_NAMES = {
    "Task": "Agent", "spawn_subagent": "Agent",
    "workflow": "Workflow",
    "scheduler_create": "CronCreate", "scheduler_delete": "CronDelete",
    "Fetch": "WebFetch", "WebFetch": "WebFetch", "WebSearch": "WebSearch",
}

SHELL_TOOLS = frozenset({"Shell", "run_terminal_command", "monitor"})
GROK_FILE_TOOLS = frozenset({"write", "search_replace"})


class Unreadable(ValueError):
    """The payload cannot be evaluated, so the call must not run."""


class NativeCall(NamedTuple):
    tool: str
    args: Dict[str, Any]
    truncated: bool
    mcp_server: Optional[str]
    session_id: Optional[str]
    call_id: Optional[str]
    cwd: Optional[str]
    workspace: Optional[str]
    subagent_type: Optional[str]


# ------------------------------------------------------------------- payload --

def read_payload() -> Optional[Dict[str, Any]]:
    """Cursor on Windows is reported to send more than one byte order mark."""
    text = seam.read_stdin_text().lstrip("\ufeff").strip()
    try:
        data = json.loads(text)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _text(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and value.strip() else None


def parse_payload(data: Optional[Dict[str, Any]]) -> NativeCall:
    if data is None:
        raise Unreadable("DashClaw could not read the tool payload")
    tool = _text(data.get("tool_name")) or _text(data.get("toolName"))
    if not tool:
        raise Unreadable("DashClaw received a payload without a tool name")
    args = data["tool_input"] if "tool_input" in data else data.get("toolInput")
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            pass
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise Unreadable("DashClaw could not read the arguments of %s" % tool)
    roots = data.get("workspace_roots")
    root = _text(roots[0] if isinstance(roots, list) and roots else None) or _text(data.get("workspaceRoot"))
    # Cursor sends "" when it has no cwd, and none at all for a file write. For
    # its Shell tool both cwd fields hold the directory the model asked for.
    cwd = seam.resolve_dir((_text(args.get("cwd")) if tool == "Shell" else None) or data.get("cwd"), root)
    return NativeCall(
        tool=tool.strip(),
        args=args,
        truncated=data.get("toolInputTruncated") is True,
        mcp_server=_text(data.get("mcp_server_name")),
        session_id=_text(data.get("session_id")) or _text(data.get("sessionId")) or _text(data.get("conversation_id")),
        call_id=_text(data.get("tool_use_id")) or _text(data.get("toolUseId")),
        cwd=cwd,
        workspace=root,
        subagent_type=_text(data.get("subagentType")),
    )


def _written_path(text: str, tool: str) -> str:
    """The path the program opens for the text the model wrote.

    Both programs send the raw text and expand a leading "~" only later (run on
    Cursor's own executor and on grok 1.0.122). Cursor also decodes a file://
    address, so file:///w/%2Eenv writes /w/.env. In grok that text is an
    ordinary relative path."""
    if tool not in GROK_FILE_TOOLS and text.startswith("file://"):
        address = re.sub(r"[\t\r\n]", "", text).replace("\\", "/")
        text = unquote(urlsplit(address).path)
        return text[1:] if re.match(r"/[A-Za-z]:", text) else text
    if text == "~" or text[:2] in ("~/", "~\\"):
        return os.path.expanduser("~") + text[1:]
    return text


def _path(call: NativeCall) -> str:
    text = _text(call.args.get("file_path")) or _text(call.args.get("path"))
    if text is None:
        raise Unreadable("DashClaw could not read %s: no file_path" % call.tool)
    text = _written_path(text, call.tool)
    if not call.cwd or os.path.isabs(text) or posixpath.isabs(text) or ntpath.splitdrive(text)[0]:
        return text
    return os.path.normpath(os.path.join(call.cwd, text))


# ------------------------------------------------------------------- mapping --

def map_calls(call: NativeCall) -> List[seam.CanonicalCall]:
    """Canonical calls for one native call. Empty means read only."""
    tool, args = call.tool, call.args
    # With a downloadPath this one saves a file.
    if tool in READ_ONLY_TOOLS and not (tool == "FetchMcpResource" and args.get("downloadPath")):
        return []

    if tool in SHELL_TOOLS:
        command = _text(args.get("command"))
        if command is None:
            raise Unreadable("DashClaw could not read %s: no command" % tool)
        if call.truncated:
            # The tail this hook was not given would run unseen.
            raise Unreadable("This command is too long for the hook payload, so DashClaw saw only part of it")
        return [seam.shell(command, call.cwd, call.workspace)]

    # A truncated file write is still judged: its path is whole, and the part
    # of the content that arrives is longer than what the server scans.
    if tool in ("Write", "write"):
        return [seam.write_file(_path(call), args.get("content"))]
    if tool in ("search_replace", "StrReplace", "Edit"):
        return [seam.edit_file(_path(call), args.get("old_string"), args.get("new_string"))]
    if tool == "Delete":
        return [seam.delete_file(_path(call))]

    if tool in CANONICAL_NAMES:
        return [seam.other_tool(CANONICAL_NAMES[tool], args)]

    if tool.startswith("MCP:"):
        return [seam.mcp_tool(call.mcp_server, tool[4:], args)]
    server, separator, name = tool.partition("__")
    if separator and server and name:
        # `grok` nests the real arguments under its own dispatcher's shape.
        inner = args.get("tool_input") if args.get("tool_name") == tool else None
        return [seam.mcp_tool(server, name, inner if isinstance(inner, dict) else args)]
    return [seam.other_tool(tool, args)]


# ------------------------------------------- one verdict per native call id --

RECORDS_DIR = seam.HOOKS_DIR / ".cursor-calls"
RECORD_MAX_AGE_SECONDS = 24 * 3600
# A finished verdict is repeated only to a registration of the same firing.
JOIN_WINDOW_SECONDS = 10.0


def _write_json(path: Path, value: Dict[str, Any]) -> None:
    partial = path.with_name("%s.%s" % (path.name, uuid.uuid4().hex))
    partial.write_text(json.dumps(value), encoding="utf-8")
    os.replace(str(partial), str(path))


def _read_json(path: Path) -> Optional[Dict[str, Any]]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def record_dir(call: NativeCall) -> Path:
    key = "%s\n%s" % (call.session_id or "", call.call_id or "")
    return RECORDS_DIR / hashlib.sha256(key.encode("utf-8", "replace")).hexdigest()[:32]


def take_record(folder: Path) -> Optional[Dict[str, Any]]:
    """Remove a record and return what it held. Only one caller can win."""
    taken = folder.with_name("%s.%s" % (folder.name, uuid.uuid4().hex))
    try:
        os.rename(str(folder), str(taken))
    except OSError:
        return None
    owner = _read_json(taken / "owner.json") or {}
    verdict = _read_json(taken / "verdict.json") or {}
    shutil.rmtree(str(taken), ignore_errors=True)
    return {**owner, **verdict}


def _prune_records() -> None:
    cutoff = time.time() - RECORD_MAX_AGE_SECONDS
    try:
        for folder in RECORDS_DIR.iterdir():
            if folder.stat().st_mtime < cutoff:
                shutil.rmtree(str(folder), ignore_errors=True)
    except OSError:
        pass


def _await_verdict(folder: Path, registration: str, digest: str) -> Optional[seam.Verdict]:
    """The verdict another registration reached for this same call, or None
    when the record belongs to an earlier call that reused the id."""
    owner = None
    for _ in range(40):
        owner = _read_json(folder / "owner.json")
        if owner:
            break
        time.sleep(0.05)
    limit = seam.delegate_timeout_seconds() + 5
    # A program fires each registration once per call. Seeing our own name
    # means this is a later call, and model servers do reuse ids like call_0.
    if (not owner or owner.get("registration") == registration or owner.get("digest") != digest
            or time.time() - float(owner.get("at", 0)) > limit):
        return None
    try:
        os.mkdir(str(folder / ("joined-" + hashlib.sha256(registration.encode()).hexdigest()[:12])))
    except OSError:
        return None
    deadline = time.time() + limit
    while time.time() < deadline:
        verdict = _read_json(folder / "verdict.json")
        if verdict:
            if time.time() - float(verdict.get("decided_at", 0)) > JOIN_WINDOW_SECONDS:
                return None
            return seam.Verdict(verdict.get("allow") is True, str(verdict.get("reason") or ""))
        if not folder.exists():
            return None
        time.sleep(0.1)
    return seam.Verdict(False, "DashClaw did not answer in time; the tool call was cancelled.", "delegate-timeout")


def decide(call: NativeCall, calls: List[seam.CanonicalCall]) -> seam.Verdict:
    def evaluate(call_id: Optional[str]) -> seam.Verdict:
        return seam.run_pretool_all(
            calls,
            runtime_id=RUNTIME_ID,
            agent_id=seam.resolve_agent_id(RUNTIME_ID),
            session_id=call.session_id,
            cwd=call.cwd,
            workspace=call.workspace,
            # One limit for the whole call, also when a link adds a second check.
            deadline=time.monotonic() + seam.delegate_timeout_seconds(),
            native_call_id=call_id,
            # Nobody saw the end of a call that was cut, so no approval for it
            # may fit another one that starts the same.
            native=(call.tool, dict(call.args, truncated=uuid.uuid4().hex) if call.truncated else call.args),
            extra={"agent_type": call.subagent_type} if call.subagent_type else None,
        )

    if not calls or not call.call_id:
        return evaluate(None)

    registration = seam.argv_flag("registration") or "default"
    digest = hashlib.sha256(json.dumps(calls, sort_keys=True, default=str).encode("utf-8", "replace")).hexdigest()
    # The id comes from the model's server. It may repeat in a later call or
    # session, and the canonical hook puts it in a file name.
    ledger_id = "%s-%s" % (re.sub(r"[^\w-]", "_", call.call_id)[:64], uuid.uuid4().hex[:12])
    folder = record_dir(call)
    owned = False
    try:
        RECORDS_DIR.mkdir(exist_ok=True)
        _prune_records()
        for _ in range(3):
            try:
                os.mkdir(str(folder))
                owned = True
                break
            except FileExistsError:
                verdict = _await_verdict(folder, registration, digest)
                if verdict is not None:
                    return verdict
                take_record(folder)
        if owned:
            _write_json(folder / "owner.json", {"registration": registration, "digest": digest, "id": ledger_id, "at": time.time()})
    except OSError as exc:
        # Without the record the call is still judged, only not paired.
        seam.emit_stderr("[DashClaw] could not keep a call record: %s" % exc)

    verdict = seam.Verdict(False, "DashClaw adapter error; the tool call was cancelled.", "adapter")
    try:
        verdict = evaluate(ledger_id)
    finally:
        if owned:
            try:
                _write_json(folder / "verdict.json", {"allow": verdict.allow, "reason": verdict.reason, "decided_at": time.time()})
            except OSError:
                pass
    return verdict


# -------------------------------------------------------------------- answer --

def deny(reason: str) -> int:
    """Both spellings of a deny, and the exit code both programs block on."""
    text = " ".join((reason or "Blocked by DashClaw policy").split())[: seam.MAX_REASON_CHARS]
    seam.emit_stderr(text)
    try:
        seam.emit_json({
            "permission": "deny",
            "user_message": text,
            "agent_message": text,
            "decision": "deny",
            "reason": text,
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": text,
            },
        })
    except (OSError, ValueError):
        pass
    return 2


def allow() -> int:
    # In both contracts this means "not blocked". The program's own permission
    # prompt still applies.
    seam.emit_json({"permission": "allow", "decision": "allow"})
    return 0


def body() -> int:
    try:
        call = parse_payload(read_payload())
        verdict = decide(call, map_calls(call))
    except Unreadable as exc:
        return deny("%s; the tool call was cancelled." % exc)
    return allow() if verdict.allow else deny(verdict.reason)


if __name__ == "__main__":
    sys.exit(seam.guarded_main(body, deny))
