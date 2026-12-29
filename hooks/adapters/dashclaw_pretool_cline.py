#!/usr/bin/env python3
"""
DashClaw PreToolUse adapter for Cline (CLI and VS Code extension).

The installed hook file (adapters/cline/PreToolUse and its Windows twins) runs
this script. It answers on stdout with exactly one JSON object, exit code 0:

    {}                                          the call may run
    {"cancel":true,"errorMessage":"<reason>"}   the call is cancelled

Cline lets the call RUN on anything else: no JSON, a non zero exit, a killed
hook, a hook that outlives its hard coded timeout (120 s in the CLI, 30 s in
the extension). So this script never relies on the runtime to cut it off. It
keeps its own shorter deadline, answers SIGINT and SIGTERM with a cancel, and
prints the empty object only for a clean allow. The launcher turns silence or
a crash into a cancel.

Two payload shapes reach it. The CLI sends `tool_call` with typed arguments and
a call id. The extension sends only `preToolUse`, where every value is a string
and there is no call id.

Stdlib only. Python 3.9+.
"""

from __future__ import annotations

import json
import ntpath
import os
import posixpath
import re
import shlex
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, NamedTuple, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))

import dashclaw_seam as seam  # noqa: E402

RUNTIME_ID = "cline"

# Seconds until this adapter must have answered. Both sit below Cline's own hard
# coded limit with room for interpreter start and process teardown.
CLI_BUDGET_SECONDS = 112.0
EXTENSION_BUDGET_SECONDS = 25.0
# What is left for a human inside the extension's 25 seconds, after the guard
# round trip and one more poll.
EXTENSION_APPROVAL_SECONDS = 17

# Tools that cannot write, execute or send. Everything not listed is governed.
READ_ONLY_TOOLS = frozenset({
    "read_files", "search_codebase", "skills", "ask_question", "submit_and_exit",
    "team_status", "team_list_runs", "team_list_outcomes", "team_read_mailbox",
    "team_await_runs",
    # Extension 4.0.x and older
    "read_file", "list_files", "search_files", "list_code_definition_names",
    "ask_followup_question", "plan_mode_respond", "act_mode_respond",
    "focus_chain", "condense", "summarize_task", "use_skill",
    "load_mcp_documentation",
})

AGENT_TOOLS = frozenset({"spawn_agent", "use_subagents", "team_spawn_teammate", "team_run_task"})

_PATCH_FILE = re.compile(r"^\s*\*\*\*\s*(Add|Update|Delete)\s+File:\s*(.+?)\s*$", re.IGNORECASE)
_PATCH_MOVE = re.compile(r"^\s*\*\*\*\s*Move\s+to:\s*(.+?)\s*$", re.IGNORECASE)
_HEREDOC = re.compile(r"(?<!<)<<-?\s*(?:\"([^\"]+)\"|'([^']+)'|([A-Za-z0-9_./-]+))")


class Unreadable(ValueError):
    """The payload cannot be evaluated, so the call must not run."""


class NativeCall(NamedTuple):
    tool: str
    args: Any
    from_cli: bool
    session_id: Optional[str]
    call_id: Optional[str]
    cwd: Optional[str]
    extra: Dict[str, Any]


# ------------------------------------------------------------------- payload --

def is_cli_payload(data: Dict[str, Any]) -> bool:
    return isinstance(data.get("tool_call"), dict) or isinstance(data.get("tool_result"), dict)


def parse_payload(data: Optional[Dict[str, Any]]) -> NativeCall:
    if data is None:
        raise Unreadable("DashClaw could not read the tool payload")
    from_cli = is_cli_payload(data)
    if from_cli:
        native = data["tool_call"] if isinstance(data.get("tool_call"), dict) else data["tool_result"]
        tool, args, call_id = native.get("name"), native.get("input"), native.get("id")
    else:
        native = data.get("preToolUse") or data.get("postToolUse")
        if not isinstance(native, dict):
            raise Unreadable("DashClaw received a payload without a tool call")
        tool, args, call_id = native.get("toolName"), native.get("parameters"), None
    if not isinstance(tool, str) or not tool.strip():
        raise Unreadable("DashClaw received a payload without a tool name")

    context = data.get("sessionContext")
    session = (context.get("rootSessionId") if isinstance(context, dict) else None) or data.get("taskId")
    roots = data.get("workspaceRoots")
    cwd = roots[0] if isinstance(roots, list) and roots and isinstance(roots[0], str) and roots[0] else None
    extra: Dict[str, Any] = {}
    if data.get("parent_agent_id"):
        extra = {"agent_id": str(data.get("agent_id") or "subagent"), "agent_type": "subagent"}
    return NativeCall(
        tool=tool.strip(),
        args=args,
        from_cli=from_cli,
        session_id=str(session) if session else None,
        call_id=str(call_id) if call_id else None,
        cwd=cwd,
        extra=extra,
    )


def _object(call: NativeCall) -> Dict[str, Any]:
    if not isinstance(call.args, dict) or not call.args:
        # The extension reports arguments it could not convert as an empty
        # object, so an empty one hides what is about to run.
        raise Unreadable("DashClaw could not read the arguments of %s" % call.tool)
    return call.args


def _required(args: Dict[str, Any], tool: str, key: str) -> Any:
    value = args.get(key)
    if value in (None, ""):
        raise Unreadable("DashClaw could not read %s: no %s" % (tool, key))
    return value


def _absolute(path: Any, cwd: Optional[str]) -> str:
    """Cline resolves relative paths against the workspace root."""
    text = str(path)
    if not cwd or os.path.isabs(text) or posixpath.isabs(text) or ntpath.splitdrive(text)[0]:
        return text
    return os.path.normpath(os.path.join(cwd, text))


# --------------------------------------------------------------------- shell --

def _join_split_heredocs(commands: List[str]) -> List[str]:
    """Cline glues a heredoc back together when the model split it over several
    entries. Judge the text that will run, not the pieces."""
    joined: List[str] = []
    index = 0
    while index < len(commands):
        command = commands[index]
        found = _HEREDOC.search(command)
        end = None
        if found:
            delimiter = found.group(1) or found.group(2) or found.group(3)
            end = next((i for i in range(index + 1, len(commands)) if commands[i].strip() == delimiter), None)
        if end is None:
            joined.append(command)
            index += 1
        else:
            joined.append("\n".join(commands[index:end + 1]))
            index = end + 1
    return joined


def _one_command(entry: Any) -> Tuple[bool, str]:
    """(is a plain shell string, command text) for one run_commands entry."""
    if isinstance(entry, str) and entry.strip():
        return True, entry
    if isinstance(entry, dict):
        command = entry.get("command")
        if isinstance(command, str) and command.strip():
            if "args" not in entry:
                return False, command
            args = entry["args"]
            if args is None or isinstance(args, list):
                return False, " ".join([shlex.quote(command)] + [shlex.quote(str(a)) for a in args or []])
    raise Unreadable("DashClaw could not read a command of run_commands")


def shell_calls(call: NativeCall) -> List[seam.CanonicalCall]:
    """One canonical call per command. Cline starts all of them at once, so the
    native call runs only if every one is allowed."""
    entries: Any = call.args
    if isinstance(entries, dict):
        if "commands" in entries:
            entries = entries["commands"]
            if not call.from_cli and isinstance(entries, str):
                # The extension sends the list as JSON text.
                try:
                    entries = json.loads(entries)
                except ValueError:
                    pass
        elif isinstance(entries.get("cmd"), str):
            entries = entries["cmd"]
    if not isinstance(entries, list):
        entries = [entries]
    if not entries:
        raise Unreadable("DashClaw found no command in run_commands")
    commands: List[str] = []
    run: List[str] = []
    for entry in entries:
        plain, text = _one_command(entry)
        if plain:
            run.append(text)
            continue
        commands += _join_split_heredocs(run) + [text]
        run = []
    commands += _join_split_heredocs(run)
    return [seam.shell(command) for command in commands]


# --------------------------------------------------------------------- patch --

def patch_calls(patch: Any, cwd: Optional[str]) -> List[seam.CanonicalCall]:
    """One canonical call per file an apply_patch document touches."""
    if not isinstance(patch, str) or not patch.strip():
        raise Unreadable("DashClaw could not read this patch")
    sections: List[Dict[str, Any]] = []
    for line in patch.split("\n"):
        line = line.rstrip("\r")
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
        mark, text = line[:1], line[1:]
        if mark in ("-", " "):
            old.append(text)
        if mark in ("+", " "):
            new.append(text)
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
    # No canonical tool deletes a file, and protected path rules do not read the
    # operands of `rm`. An edit to nothing carries the path where they look.
    return seam.edit_file(path, "(file deleted by apply_patch)", "")


# ------------------------------------------------------------------- mapping --

def map_calls(call: NativeCall) -> List[seam.CanonicalCall]:
    """Canonical calls for one native call. Empty means read only."""
    tool, cwd = call.tool, call.cwd
    if tool in READ_ONLY_TOOLS:
        return []

    if tool == "run_commands":
        return shell_calls(call)
    if tool == "execute_command":
        return [seam.shell(_required(_object(call), tool, "command"))]
    if tool == "attempt_completion":
        # Older extensions let the final answer carry a command to run.
        command = call.args.get("command") if isinstance(call.args, dict) else None
        return [seam.shell(command)] if command else []

    if tool == "editor":
        args = _object(call)
        path = _absolute(_required(args, tool, "path"), cwd)
        old, new = args.get("old_text"), args.get("new_text")
        if old is not None or args.get("insert_line") is not None:
            return [seam.edit_file(path, old, new)]
        return [seam.write_file(path, new)]
    if tool in ("write_to_file", "new_rule"):
        args = _object(call)
        return [seam.write_file(_absolute(_required(args, tool, "path"), cwd), args.get("content"))]
    if tool == "replace_in_file":
        args = _object(call)
        return [seam.edit_file(_absolute(_required(args, tool, "path"), cwd), "", args.get("diff"))]
    if tool == "apply_patch":
        patch = call.args if isinstance(call.args, str) else _required(_object(call), tool, "input")
        return patch_calls(patch, cwd)

    if tool == "use_mcp_tool":
        args = _object(call)
        arguments = args.get("arguments")
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments)
            except ValueError:
                pass
        return [seam.mcp_tool(_required(args, tool, "server_name"), _required(args, tool, "tool_name"), arguments)]
    # Cline names every MCP tool <server>__<tool>; no built in name holds "__".
    server, mark, name = tool.partition("__")
    if mark and server and name:
        return [seam.mcp_tool(server, name, call.args)]

    if tool in AGENT_TOOLS:
        return [seam.other_tool("Agent", call.args)]
    if tool in ("fetch_web_content", "web_fetch"):
        return [seam.other_tool("WebFetch", call.args)]
    if tool == "web_search":
        return [seam.other_tool("WebSearch", call.args)]
    return [seam.other_tool(tool, call.args)]


# -------------------------------------------------------------------- answer --

_answer_lock = threading.Lock()
PENDING_REASON = (
    "No DashClaw approval arrived in the time Cline gives a hook, so this tool call was cancelled. "
    "If the request is still pending at /approvals, approve it and ask Cline for the same action again."
)


def _write_answer(text: str) -> None:
    """One write of the whole answer, then a flush: Cline reads a partial or a
    second JSON object as no answer at all."""
    sys.stdout.write(text + "\n")
    sys.stdout.flush()


def deny(reason: str) -> int:
    text = " ".join((reason or "Blocked by DashClaw policy").split())[: seam.MAX_REASON_CHARS]
    _write_answer(json.dumps({"cancel": True, "errorMessage": text}, separators=(",", ":")))
    return 0


def _cancel_and_exit(reason: str) -> None:
    """Whoever takes the lock first answers. The process ends inside it, so the
    main thread can never add a second answer."""
    if not _answer_lock.acquire(blocking=False):
        return
    try:
        deny(reason)
    except (OSError, ValueError):
        os._exit(1)
    os._exit(0)


def _on_signal(_signum: int, _frame: Any) -> None:
    # Ctrl-C reaches the whole process group. A hook that dies of it is read as
    # "no objection", and Cline then runs the call it was about to stop.
    _cancel_and_exit("Cline was interrupted while DashClaw was checking this tool call; the call was cancelled.")


def install_signal_handlers() -> None:
    for name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"):
        number = getattr(signal, name, None)
        if number is not None:
            try:
                signal.signal(number, _on_signal)
            except (OSError, ValueError):
                pass


def use_bundle_config_only() -> None:
    """Drop inherited DASHCLAW_ settings so the bundle's .env decides.

    Cline can execute tools in a background daemon that keeps the environment of
    the shell that first started it, possibly days ago. The liveness probe and
    the test kit pass their settings through the environment on purpose."""
    if os.environ.get("DASHCLAW_LIVENESS_PROBE_AGENT_ID") or os.environ.get("DASHCLAW_DISABLE_DOTENV"):
        return
    for key in [k for k in os.environ if k.startswith("DASHCLAW_")]:
        del os.environ[key]


def _approval_seconds() -> float:
    try:
        value = float(seam._read_hook_env_value("DASHCLAW_APPROVAL_TIMEOUT") or "")
    except ValueError:
        return seam.DEFAULT_APPROVAL_TIMEOUT_SECONDS
    return value if value > 0 else seam.DEFAULT_APPROVAL_TIMEOUT_SECONDS


def fit_budget(from_cli: bool, started: float) -> float:
    """Bound every canonical hook run by what is left of the runtime's window.
    Returns the budget in seconds."""
    budget = CLI_BUDGET_SECONDS if from_cli else EXTENSION_BUDGET_SECONDS
    if not from_cli:
        os.environ["DASHCLAW_APPROVAL_TIMEOUT"] = "%g" % min(_approval_seconds(), EXTENSION_APPROVAL_SECONDS)
    own_timeout = seam.delegate_timeout_seconds

    def remaining() -> float:
        # Leave a second to print the answer before the backstop timer fires.
        return max(0.1, min(own_timeout(), started + budget - 1.0 - time.monotonic()))

    # subprocess.run kills the canonical hook at this timeout, so no approval
    # poll outlives the call it was for.
    seam.delegate_timeout_seconds = remaining
    return budget


def _start_backstop(seconds: float) -> threading.Timer:
    timer = threading.Timer(max(0.1, seconds), _cancel_and_exit, (PENDING_REASON,))
    timer.daemon = True
    timer.start()
    return timer


def _explain(verdict: seam.Verdict, elapsed: float) -> str:
    """The canonical hook reports a hold and a refused hold with the same line.
    Only the time spent waiting tells them apart."""
    if verdict.fault == "delegate-timeout":
        return PENDING_REASON
    if "Approval required" in verdict.reason:
        if elapsed >= _approval_seconds() - 1:
            return PENDING_REASON
        return "This tool call needed an approval in DashClaw and did not get one; it was cancelled."
    return verdict.reason


def body() -> int:
    started = time.monotonic()
    install_signal_handlers()
    use_bundle_config_only()
    # The host is unknown until stdin is read, so start with the shorter window.
    backstop = _start_backstop(EXTENSION_BUDGET_SECONDS)
    budget = EXTENSION_BUDGET_SECONDS
    try:
        call = parse_payload(seam.read_stdin_json())
        budget = fit_budget(call.from_cli, started)
        backstop.cancel()
        _start_backstop(started + budget - time.monotonic())
        verdict = seam.run_pretool_all(
            map_calls(call),
            runtime_id=RUNTIME_ID,
            agent_id=seam.resolve_agent_id(RUNTIME_ID),
            session_id=call.session_id,
            cwd=call.cwd,
            native_call_id=call.call_id,
            extra=call.extra or None,
        )
    except Unreadable as exc:
        verdict = seam.Verdict(False, "%s; the tool call was cancelled." % exc, "payload")
    elapsed = time.monotonic() - started
    _answer_lock.acquire()
    # The machine can sleep through a timer. An allow that arrives after the
    # deadline is not trusted either.
    if verdict.allow and elapsed <= budget:
        _write_answer("{}")
        return 0
    return deny(PENDING_REASON if verdict.allow else _explain(verdict, elapsed))


if __name__ == "__main__":
    sys.exit(seam.guarded_main(body, deny))
