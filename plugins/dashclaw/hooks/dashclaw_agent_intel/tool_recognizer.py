"""Tool surface recognizer for dashclaw-agent-intel.

Catalogs 40+ agent tools with category, permission requirements,
risk profiles, and governance flags.

Uses only the Python standard library.
"""

import os
from typing import Any, Optional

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
# Tool catalog (40+ tools)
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

    # Hermes' shell tool: same argument (`command`), same reach as Bash.
    "terminal": _tool(
        "execution", "danger",
        _risk(70, spawn=True, network=True, modify=True, escalate=True),
    ),

    # --- file_io (workspace_write) ---
    # Codex file edits, and Hermes' two file tools.
    "apply_patch": _tool(
        "file_io", "workspace_write",
        _risk(40, modify=True),
    ),
    "write_file": _tool(
        "file_io", "workspace_write",
        _risk(40, modify=True),
    ),
    "patch": _tool(
        "file_io", "workspace_write",
        _risk(35, modify=True),
    ),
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
# Evidence-triggered sends for tools in an ungoverned-by-default category
# ---------------------------------------------------------------------------

# `search` tools are not sent to the guard by default: they are the bulk of an
# agent's calls and a network round trip on every Read/Grep would be felt. A
# few of them can still move secret material, so the PreToolUse hook sends
# those calls when the call ITSELF carries the evidence. The rule names what
# the hook must find before it sends:
#   always           every call (WebFetch: the URL leaves the machine)
#   secret_path      only when the path read is a secret file (and the server
#                    has said it understands a file act with op "read")
#   secret_in_query  only when the local secret scan finds a secret value in
#                    the text that leaves the machine (WebSearch query)
# Everything else in the category stays unsent, exactly as before.
EVIDENCE_SEND_RULES: dict[str, str] = {
    "WebFetch": "always",
    "WebSearch": "secret_in_query",
    "Read": "secret_path",
    "NotebookRead": "secret_path",
    "Grep": "secret_path",
}


_list_from_project_file = False


def categories_come_from_project_file() -> None:
    """settings_files calls this when no trusted source set the category list."""
    global _list_from_project_file
    _list_from_project_file = True


def evidence_send_rule(tool_name: str) -> Optional[str]:
    """Rule under which an otherwise ungoverned call is still sent, or None.

    An operator who set DASHCLAW_GOVERNED_CATEGORIES wrote an explicit list,
    and that list stands on its own (same contract as _governed_categories):
    with the override present this returns None and classify_tool's
    `governed` flag is the only authority, as it was before these rules.

    A list that only a project file started is not the operator's. Such a file
    may add categories (settings_files), so it does not end these sends.
    """
    if os.environ.get("DASHCLAW_GOVERNED_CATEGORIES", "").strip() and not _list_from_project_file:
        return None
    return EVIDENCE_SEND_RULES.get(tool_name)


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
    if tool_name in TOOL_CATALOG:
        entry = TOOL_CATALOG[tool_name]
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
