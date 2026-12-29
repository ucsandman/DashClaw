#!/usr/bin/env python3
"""
DashClaw pre tool adapter for opencode.

opencode has no command hooks. Its cancel seam is an in process plugin, so the
installed plugin (adapters/opencode/dashclaw.ts) spawns this script for every
tool call, sub agent calls included, and throws unless it gets a clean allow.

stdin, one JSON object from the plugin:
    {"tool": "write", "sessionID": "ses_...", "callID": "call_...",
     "args": {"filePath": "...", "content": "..."}, "cwd": "/project",
     "mcpServers": ["github"]}
stdout, always one JSON object with exit code 0:
    {"allow": true}   or   {"allow": false, "reason": "..."}

The plugin cancels on any other output and on any non zero exit.
"""

import ntpath
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dashclaw_seam as seam  # noqa: E402

RUNTIME_ID = "opencode"

# Tools that cannot write, execute or send. Everything not listed is governed.
READ_ONLY_TOOLS = frozenset((
    "read", "glob", "grep", "list", "lsp", "skill", "question", "invalid",
    "todowrite", "todoread", "plan_enter", "plan_exit",
    "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
))

# What JavaScript's trim() removes. opencode trims patch paths with it, and a
# path cleaned differently here would be judged under a name that is not the
# file opencode touches.
_JS_SPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def _resolve(path, cwd):
    """opencode resolves relative paths against the project directory."""
    text = "" if path is None else str(path)
    if not text or not cwd or os.path.isabs(text) or ntpath.isabs(text):
        return text
    return os.path.normpath(os.path.join(cwd, text))


def patch_calls(patch_text, cwd=None):
    """One canonical call per file a patch touches (two for a move).

    Every header line counts, wherever it stands. opencode ignores headers
    outside the Begin and End markers, so this can only judge more than runs.
    """
    lines = str(patch_text or "").split("\n")
    calls = []
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        kind = next((k for k in ("Add", "Update", "Delete") if line.startswith("*** %s File:" % k)), None)
        if kind is None:
            continue
        path = _resolve(line.split(":", 1)[1].strip(_JS_SPACE), cwd)
        move_to = None
        if kind == "Update" and i < len(lines) and lines[i].startswith("*** Move to:"):
            move_to = _resolve(lines[i].split(":", 1)[1].strip(_JS_SPACE), cwd)
            i += 1
        body = []
        while i < len(lines) and not lines[i].startswith("***"):
            body.append(lines[i])
            i += 1
        if kind == "Add":
            calls.append(seam.write_file(path, "\n".join(b[1:] for b in body if b.startswith("+"))))
        elif kind == "Delete":
            # No canonical tool deletes a file. An edit to nothing puts the path
            # where protected path rules read it.
            calls.append(seam.edit_file(path, "(file deleted by apply_patch)", ""))
        else:
            edits = _chunks(body)
            calls.append(seam.multi_edit(path, edits))
            if move_to:
                calls.append(seam.write_file(move_to, "\n".join(new for _, new in edits)))
    return calls


def _chunks(body):
    """[(old text, new text)] for each @@ section of an update."""
    sections = [[]]
    for line in body:
        if line.startswith("@@"):
            sections.append([])
        else:
            sections[-1].append(line)
    edits = []
    for section in sections:
        old = [line[1:] for line in section if line[:1] in (" ", "-")]
        new = [line[1:] for line in section if line[:1] in (" ", "+")]
        if old or new:
            edits.append(("\n".join(old), "\n".join(new)))
    return edits


def _sanitize(value):
    """opencode's own MCP name cleaning: anything but [a-zA-Z0-9_-] becomes _."""
    return "".join(ch if (ch.isascii() and ch.isalnum()) or ch in "_-" else "_" for ch in str(value))


def _mcp_split(tool, servers):
    """(server, tool) for opencode's `<server>_<tool>` name, or None.

    One underscore joins two names that may both contain underscores, so the
    configured server names decide, longest first.
    """
    for server in sorted((_sanitize(s) for s in servers or []), key=len, reverse=True):
        if server and tool.startswith(server + "_") and len(tool) > len(server) + 1:
            return server, tool[len(server) + 1:]
    return None


def working_dir(payload):
    """Where the call runs: the `workdir` of a shell call, else the project."""
    args = payload.get("args")
    raw = args.get("workdir") if payload.get("tool") == "bash" and isinstance(args, dict) else None
    return seam.resolve_dir(raw, payload.get("cwd"))


def canonical_calls(payload):
    """Canonical calls for one opencode tool call. Empty means read only."""
    tool = str(payload.get("tool") or "")
    args = payload.get("args")
    if not tool:
        raise ValueError("payload names no tool")
    if tool in READ_ONLY_TOOLS:
        return []
    fields = args if isinstance(args, dict) else {}
    cwd = payload.get("cwd")
    if tool == "bash" and "command" in fields:
        return [seam.shell(fields["command"], working_dir(payload), cwd)]
    if tool == "write" and "filePath" in fields:
        return [seam.write_file(_resolve(fields["filePath"], cwd), fields.get("content"))]
    if tool == "edit" and "filePath" in fields:
        return [seam.edit_file(_resolve(fields["filePath"], cwd), fields.get("oldString"), fields.get("newString"))]
    if tool == "apply_patch":
        calls = patch_calls(fields.get("patchText"), cwd)
        if calls:
            return calls
    if tool == "webfetch":
        return [("WebFetch", dict(fields))]
    if tool == "websearch":
        return [("WebSearch", dict(fields))]
    if tool == "task":
        # The sub agent's own calls come through this hook one by one.
        return [("Task", dict(fields))]
    mcp = _mcp_split(tool, payload.get("mcpServers"))
    if mcp:
        return [seam.mcp_tool(mcp[0], mcp[1], args)]
    return [seam.other_tool(tool, args)]


def _answer(allow, reason=""):
    seam.emit_json({"allow": True} if allow else {"allow": False, "reason": reason or "Blocked by DashClaw policy"})
    return 0


def deny(reason):
    return _answer(False, reason)


def main():
    payload = seam.read_stdin_json()
    if payload is None:
        return deny("DashClaw could not read the tool call; it was cancelled.")
    verdict = seam.run_pretool_all(
        canonical_calls(payload),
        runtime_id=RUNTIME_ID,
        agent_id=seam.resolve_agent_id(RUNTIME_ID),
        session_id=payload.get("sessionID"),
        cwd=working_dir(payload),
        workspace=payload.get("cwd"),
        native_call_id=payload.get("callID"),
    )
    return _answer(verdict.allow, verdict.reason)


if __name__ == "__main__":
    sys.exit(seam.guarded_main(main, deny))
