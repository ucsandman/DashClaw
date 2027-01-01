"""Tool surface recognizer for dashclaw-agent-intel.

Catalogs agent tools with category, permission requirements,
risk profiles, and governance flags.

Uses only the Python standard library.
"""

import json
import os
import re
import shlex
from typing import Any

from .file_scanner import scan_file_operation

# ---------------------------------------------------------------------------
# Permission levels (ordered from least to most permissive)
# ---------------------------------------------------------------------------

PERMISSION_LEVELS: list[str] = [
    "readonly",
    "workspace_write",
    "danger",
    "prompt",
    "allow",
]

# ---------------------------------------------------------------------------
# Risk profile helpers
# ---------------------------------------------------------------------------

def _risk(
    base_risk: int,
    *,
    spawn: bool = False,
    network: bool = False,
    modify: bool = False,
    escalate: bool = False,
) -> dict:
    """Build a risk_profile dict with concise kwargs."""
    return {
        "base_risk": base_risk,
        "can_spawn_processes": spawn,
        "can_access_network": network,
        "can_modify_files": modify,
        "can_escalate_permissions": escalate,
    }


def _tool(
    category: str,
    permission: str,
    risk_profile: dict,
) -> dict:
    """Build a catalog entry."""
    return {
        "category": category,
        "required_permission": permission,
        "risk_profile": risk_profile,
    }


# ---------------------------------------------------------------------------
# Tool catalog
# ---------------------------------------------------------------------------

TOOL_CATALOG: dict[str, dict] = {
    # --- execution (danger) ---
    "Bash": _tool(
        "execution", "danger",
        _risk(70, spawn=True, network=True, modify=True, escalate=True),
    ),
    "REPL": _tool(
        "execution", "danger",
        _risk(65, spawn=True, network=True, modify=True, escalate=True),
    ),
    "PowerShell": _tool(
        "execution", "danger",
        _risk(70, spawn=True, network=True, modify=True, escalate=True),
    ),

    # --- file_io (workspace_write) ---
    "Write": _tool(
        "file_io", "workspace_write",
        _risk(40, modify=True),
    ),
    "Edit": _tool(
        "file_io", "workspace_write",
        _risk(35, modify=True),
    ),
    "MultiEdit": _tool(
        "file_io", "workspace_write",
        _risk(40, modify=True),
    ),
    "NotebookEdit": _tool(
        "file_io", "workspace_write",
        _risk(35, modify=True),
    ),
    "TodoWrite": _tool(
        "file_io", "workspace_write",
        _risk(20, modify=True),
    ),

    # --- search (readonly) ---
    "Read": _tool(
        "search", "readonly",
        _risk(5),
    ),
    "Glob": _tool(
        "search", "readonly",
        _risk(5),
    ),
    "Grep": _tool(
        "search", "readonly",
        _risk(5),
    ),
    "WebSearch": _tool(
        "search", "readonly",
        _risk(10, network=True),
    ),
    "WebFetch": _tool(
        "search", "readonly",
        _risk(15, network=True),
    ),
    "ToolSearch": _tool(
        "search", "readonly",
        _risk(5),
    ),
    "LSP": _tool(
        "search", "readonly",
        _risk(5),
    ),
    "TaskGet": _tool(
        "search", "readonly",
        _risk(5),
    ),
    "TaskList": _tool(
        "search", "readonly",
        _risk(5),
    ),
    "TaskOutput": _tool(
        "search", "readonly",
        _risk(5),
    ),
    "CronList": _tool(
        "search", "readonly",
        _risk(5),
    ),
    "NotebookRead": _tool(
        "search", "readonly",
        _risk(5),
    ),

    # --- orchestration ---
    "Agent": _tool(
        "orchestration", "danger",
        _risk(75, spawn=True, network=True, modify=True, escalate=True),
    ),
    # `Task` is the pre-2.1.63 name for the sub-agent spawn tool (renamed to
    # `Agent`); older Claude Code still emits it. Same governance profile.
    "Task": _tool(
        "orchestration", "danger",
        _risk(75, spawn=True, network=True, modify=True, escalate=True),
    ),
    # `Workflow` fans out multiple sub-agents deterministically (Claude Code
    # dynamic workflows). Same governance profile as Agent/Task spawns so a
    # fan-out is guard-evaluated and recorded before it runs (roadmap v4.3).
    "Workflow": _tool(
        "orchestration", "danger",
        _risk(75, spawn=True, network=True, modify=True, escalate=True),
    ),
    "Skill": _tool(
        "orchestration", "danger",
        _risk(60, spawn=True, modify=True, escalate=True),
    ),
    "RemoteTrigger": _tool(
        "orchestration", "danger",
        _risk(70, spawn=True, network=True, modify=True, escalate=True),
    ),
    "TaskCreate": _tool(
        "orchestration", "workspace_write",
        _risk(25, spawn=True),
    ),
    "TaskStop": _tool(
        "orchestration", "workspace_write",
        _risk(30, spawn=True),
    ),
    "TaskUpdate": _tool(
        "orchestration", "workspace_write",
        _risk(25),
    ),
    "CronCreate": _tool(
        "orchestration", "danger",
        _risk(55, spawn=True, modify=True),
    ),
    "CronDelete": _tool(
        "orchestration", "danger",
        _risk(50, modify=True),
    ),
    "TeamCreate": _tool(
        "orchestration", "danger",
        _risk(65, spawn=True, network=True, modify=True, escalate=True),
    ),
    "TeamDelete": _tool(
        "orchestration", "danger",
        _risk(60, modify=True),
    ),
    "EnterWorktree": _tool(
        "orchestration", "danger",
        _risk(45, spawn=True, modify=True),
    ),
    "ExitWorktree": _tool(
        "orchestration", "danger",
        _risk(30),
    ),

    # --- system (allow) ---
    "EnterPlanMode": _tool(
        "system", "allow",
        _risk(0),
    ),
    "ExitPlanMode": _tool(
        "system", "allow",
        _risk(0),
    ),
    "Config": _tool(
        "system", "allow",
        _risk(5),
    ),
    "Sleep": _tool(
        "system", "allow",
        _risk(0),
    ),
    "StructuredOutput": _tool(
        "system", "allow",
        _risk(0),
    ),

    # --- interactive (prompt) ---
    "AskUserQuestion": _tool(
        "interactive", "prompt",
        _risk(10),
    ),
    "SendUserMessage": _tool(
        "interactive", "prompt",
        _risk(10),
    ),
    "SendMessage": _tool(
        "interactive", "prompt",
        _risk(10),
    ),
}


# ---------------------------------------------------------------------------
# Default governance configuration
# ---------------------------------------------------------------------------

_DEFAULT_GOVERNED_CATEGORIES = frozenset({
    "execution",
    "orchestration",
    "file_io",
    "interactive",
    "mcp",
})

_DEFAULT_UNGOVERNED_CATEGORIES = frozenset({
    "search",
    "system",
})

# All valid categories for the "all" override.
_ALL_CATEGORIES = frozenset({
    "execution",
    "orchestration",
    "file_io",
    "interactive",
    "mcp",
    "search",
    "system",
    "unknown",
})


_warned_unknown_categories = False


def categories_from(value: str) -> frozenset[str]:
    """The categories a DASHCLAW_GOVERNED_CATEGORIES value governs. Blank is the
    default, which also governs tools nobody has classified."""
    value = value.strip()
    if not value:
        return _DEFAULT_GOVERNED_CATEGORIES | {"unknown"}
    if value.lower() == "all":
        return _ALL_CATEGORIES
    return frozenset(c.strip() for c in value.split(",")) & _ALL_CATEGORIES


def _governed_categories() -> frozenset[str]:
    """Return the set of governed categories, respecting the env override."""
    global _warned_unknown_categories
    env_val = os.environ.get("DASHCLAW_GOVERNED_CATEGORIES", "").strip()
    if not env_val:
        return _DEFAULT_GOVERNED_CATEGORIES
    if env_val.lower() == "all":
        return _ALL_CATEGORIES
    requested = frozenset(c.strip() for c in env_val.split(",") if c.strip())
    # A typo here ("executon") silently removes a real category from
    # governance with zero diagnostics anywhere — the total-and-invisible
    # failure mode. Warn loudly (once per process) but do NOT auto-correct:
    # the operator's explicit list still stands.
    unknown = requested - _ALL_CATEGORIES
    if unknown and not _warned_unknown_categories:
        _warned_unknown_categories = True
        import sys
        print(
            "[DashClaw] WARNING: DASHCLAW_GOVERNED_CATEGORIES contains unknown "
            "categor{} {} — valid values: {}. Tools in misspelled categories are "
            "NOT governed.".format(
                "y" if len(unknown) == 1 else "ies",
                ", ".join(sorted(unknown)),
                ", ".join(sorted(_ALL_CATEGORIES)),
            ),
            file=sys.stderr,
        )
    return requested


def ungoverned_default_categories() -> list[str]:
    """Categories governed by DEFAULT that this process is NOT governing.

    DASHCLAW_GOVERNED_CATEGORIES narrows governance on the operator's own
    machine, and main() exits before any network call for a category it
    excludes — so the server never learns those tool calls happened. Unlike
    DASHCLAW_HOOK_MODE=observe, which is visible server-side through the
    enforcement_mode field on every decision, category narrowing produced no
    row, no witness and no signal: the dashboard read green while Bash and file
    writes ran ungoverned (adversarial review 2026-08-11).

    The hook reports this list on the calls it DOES make, so the narrowing is at
    least visible. That is a visibility fix, not an enforcement one — a client
    that narrows its scope can also lie about it. It catches the case that
    actually happens: an honest agent misconfigured, or a typo in the env var
    that silently dropped a real category.

    Measured against the DEFAULT set, not the full one: `search` and `system`
    are ungoverned out of the box by design, and reporting those would light up
    every healthy install permanently.
    """
    return sorted(_DEFAULT_GOVERNED_CATEGORIES - _governed_categories())


def _is_governed(category: str) -> bool:
    """Determine whether *category* is governed."""
    governed = _governed_categories()
    if category in governed:
        return True
    # Unknown tools default to governed (fail-safe), unless
    # the env override explicitly excludes unknown.
    if category == "unknown":
        env_val = os.environ.get("DASHCLAW_GOVERNED_CATEGORIES", "").strip()
        if env_val and env_val.lower() != "all":
            # Explicit list — unknown is governed only if listed.
            return "unknown" in governed
        # No env override or "all" — unknown is governed.
        return True
    return False


# ---------------------------------------------------------------------------
# MCP fallback entry
# ---------------------------------------------------------------------------

_MCP_DEFAULT = _tool(
    "mcp", "workspace_write",
    _risk(30, network=True, modify=True),
)

# ---------------------------------------------------------------------------
# Unknown fallback entry
# ---------------------------------------------------------------------------

_UNKNOWN_DEFAULT = _tool(
    "unknown", "workspace_write",
    _risk(30, modify=True),
)


# ---------------------------------------------------------------------------
# The same tool under another agent's name
# ---------------------------------------------------------------------------

SHELL_TOOLS = frozenset({"Bash", "PowerShell"})
FILE_TOOLS = frozenset({"Write", "Edit", "MultiEdit", "NotebookEdit"})

# What each agent calls its shell and file tools, next to the Claude Code tool
# that does the same. A shell tool missing here is sent to the guard without its
# command, so a force push scores like any harmless unknown tool and runs
# (Hermes `terminal`, 2026-12-29). Codex sends its shell calls as `Bash`.
# Only names seen in the agent's own code or hook payload belong here.
# pretool_fallback.cjs has a copy, and a test compares the two.
TOOL_ALIASES: dict[str, str] = {
    "terminal": "Bash",      # Hermes
    "exec": "Bash",          # OpenClaw
    "bash": "Bash",          # OpenClaw
    "Shell": "Bash",         # Cursor, which runs the hooks in ~/.claude/settings.json
    "write_file": "Write",   # Hermes
    "write": "Write",        # OpenClaw
    "edit": "Edit",          # OpenClaw
    "patch": "Edit",         # Hermes: one replacement, or a patch over many files
    "apply_patch": "Edit",   # Codex and OpenClaw: a patch over many files
}
# Hermes, OpenClaw and Codex, in that order, name the patch text differently.
_PATCH_FIELDS = {"patch": ("patch",), "apply_patch": ("input", "command", "patch")}
_EDIT_FIELDS = frozenset({"oldText", "newText", "old_string", "new_string", "replace_all", "replaceAll"})

_SHELL_PROGRAM_RE = re.compile(r"^(?:(?:ba|z|da|k)?sh|pwsh|powershell|cmd)(?:\.exe)?$", re.IGNORECASE)
_POSIX_SHELL_RE = re.compile(r"sh(?:\.exe)?$", re.IGNORECASE)
_INLINE_SCRIPT_FLAG_RE = re.compile(r"^(?:-[a-z]*c|-command|/c)$", re.IGNORECASE)
_PATCH_HEADER_RE = re.compile(r"^[ \t]*\*\*\*[ \t]*(?:(?:add|update|delete|move)[ \t]+file|move[ \t]+to)[ \t]*:(.*)$", re.IGNORECASE)


def _as_text(value: Any) -> str:
    if value is None:
        return ""
    return value if isinstance(value, str) else json.dumps(value)


def command_text(command: Any) -> str:
    """The command line of a shell call, given as text or as an argument list.

    ["bash", "-lc", "git push"] is graded as `git push`, because a quoted script
    reads as one harmless word. A POSIX shell takes one word as the script, so
    extra arguments stay visible on their own line. cmd and PowerShell run all
    the words after the flag as one command, so they are graded as one.
    """
    if not isinstance(command, (list, tuple)):
        return _as_text(command)
    argv = [_as_text(arg) for arg in command]
    program = argv[0].replace("\\", "/").rsplit("/", 1)[-1] if argv else ""
    if _SHELL_PROGRAM_RE.match(program):
        i = 1
        while i + 1 < len(argv) and argv[i][:1] in ("-", "+", "/"):
            if _INLINE_SCRIPT_FLAG_RE.match(argv[i]):
                if not _POSIX_SHELL_RE.search(program):
                    return " ".join(argv[i + 1:])
                rest = argv[i + 2:]
                return argv[i + 1] + ("\n" + shlex.join(rest) if rest else "")
            i += 2 if argv[i] in ("-o", "-O", "+o", "+O") else 1
    return shlex.join(argv)


def _read_patch(patch: str) -> tuple[list[str], str]:
    """Every file a `*** Begin Patch` text touches, and the lines it adds."""
    paths: list[str] = []
    added: list[str] = []
    for line in patch.splitlines():
        header = _PATCH_HEADER_RE.match(line)
        if header:
            # `*** Move File: old -> new` names two files.
            paths.extend(p.strip() for p in header.group(1).split("->") if p.strip())
            added.append(line.strip())
        elif line.startswith("+"):
            added.append(line[1:])
    return paths, "\n".join(added)


def most_sensitive_first(paths: list[str], workspace: str) -> list[str]:
    def concern(file: str) -> int:
        scan = scan_file_operation(file, "", workspace=workspace)
        return -2 * scan["sensitive_path"] - (scan["outside_workspace"] or scan["traversal_detected"])

    return sorted(dict.fromkeys(paths), key=concern)


def normalize_tool_call(tool_name: str, tool_input: Any, workspace: str = "/tmp") -> tuple[str, Any]:
    """The Claude Code tool that does the same thing, with input in its shape.

    A call can fill two fields that mean the same, such as `path` and `file_path`,
    and only the tool knows which one it reads. So all of them are graded and
    shown, and `given` then holds the whole input, for the fingerprint.

    `write_paths` lists the files of such a call or of a patch, the most sensitive
    one first. For a file tool, `file_path` is that first one. The input is None
    when a shell call has no command or another agent's file call has no path: that
    agent uses a field this module does not know, and the call must not pass as if
    it had been read.
    """
    name = TOOL_ALIASES.get(tool_name, tool_name)
    if not isinstance(tool_input, dict):
        tool_input = {"command" if name != tool_name or name in SHELL_TOOLS else "input": tool_input} if tool_input else {}
    given = tool_input
    # Set below, from what the call does. Taken from the call they would hide it.
    tool_input = {k: v for k, v in given.items() if k not in ("write_paths", "given")}

    if name in SHELL_TOOLS:
        if "command" not in tool_input:
            return name, None
        command = command_text(tool_input["command"])
        call = {**tool_input, "command": command}
        # Codex edits files with `apply_patch <<EOF` in its shell tool. Only
        # recent versions (0.180, not 0.170) report that patch as its own call.
        patched = _read_patch(command)[0] if "*** Begin Patch" in command else []
        if patched:
            call["write_paths"] = most_sensitive_first(patched, workspace)
        return name, call

    if name in FILE_TOOLS:
        paths = list(dict.fromkeys(
            _as_text(tool_input[f]) for f in ("file_path", "path", "notebook_path") if tool_input.get(f)))
        call = dict(tool_input)
        texts = []
        if name == "Write":
            call["content"] = _as_text(tool_input.get("content"))
        elif name == "Edit":
            texts = [_as_text(tool_input[f]) for f in ("new_string", "newText") if tool_input.get(f)]
            edits = tool_input.get("edits")
            if isinstance(edits, list) and all(isinstance(e, dict) and _EDIT_FIELDS.issuperset(e) for e in edits):
                edits = "\n".join(_as_text(e[f]) for e in edits for f in ("newText", "new_string") if e.get(f))
            if edits:
                texts.append(_as_text(edits))  # in a shape nobody knows, all of it is shown
        patches = [command_text(tool_input[f]) for f in _PATCH_FIELDS.get(tool_name, ()) if tool_input.get(f)]
        for text in patches:
            patched, added = _read_patch(text)
            if not patched:
                return name, None
            paths += patched
            texts.append(added)
        if not paths:
            # Claude Code's own tool: sent as it is, without file evidence.
            return name, tool_input if name == tool_name else None
        if texts:
            call["new_string"] = "\n".join(texts)
        if patches or len(paths) > 1 or len(texts) > 1 or (name == "Edit" and tool_input.get("edits")):
            paths = most_sensitive_first(paths, workspace)
            call.update(write_paths=paths, given=given)
        return name, {**call, "file_path": paths[0]}

    return name, tool_input


def tool_call_id(data: dict) -> str:
    """The id shared by the hooks before and after one call. Hermes puts it in `extra`."""
    extra = data.get("extra")
    return str(data.get("tool_use_id") or (extra.get("tool_call_id") if isinstance(extra, dict) else "") or "")


def tool_result(data: dict) -> Any:
    """What the tool returned. Hermes puts it in `extra.result`, as JSON text."""
    extra = data.get("extra")
    if data.get("tool_response") is not None or not isinstance(extra, dict):
        return data.get("tool_response")
    result = extra.get("result")
    if isinstance(result, str):
        try:
            parsed = json.loads(result)
        except ValueError:
            return result
        return parsed if isinstance(parsed, (dict, list)) else result
    return result


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def classify_tool(tool_name: str, tool_input: dict[str, Any]) -> dict:
    """Classify an agent tool by name and input parameters.

    Parameters
    ----------
    tool_name:
        The tool name as reported by the agent harness (e.g. "Bash").
    tool_input:
        The tool's input parameters dict.

    Returns
    -------
    dict with keys:
        tool_name, category, required_permission, governed, risk_profile
    """
    # --- Look up in the static catalog ---
    known_name = TOOL_ALIASES.get(tool_name, tool_name)
    if known_name in TOOL_CATALOG:
        entry = TOOL_CATALOG[known_name]
    elif tool_name.startswith("mcp__"):
        entry = _MCP_DEFAULT
    else:
        entry = _UNKNOWN_DEFAULT

    category = entry["category"]
    governed = _is_governed(category)

    return {
        "tool_name": tool_name,
        "category": category,
        "required_permission": entry["required_permission"],
        "governed": governed,
        "risk_profile": dict(entry["risk_profile"]),  # defensive copy
    }
