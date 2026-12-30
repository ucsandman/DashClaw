"""The effect engine's reading of one tool call, and the copy the server reads.

The engine (hooks/dashclaw_engine) says what a call would do. This module runs
it without ever letting a failure look like an all-clear, and builds the
`tool_call` field of a guard request: scrubbed, and cut to the server's limits.
"""

import json
import os

# The server rejects a tool_call over 64 KB of JSON (app/lib/validate.js), and a
# rejected request blocks the call. The margin covers fields added after sizing.
_WIRE_CHARS = 60000
_WIRE_DEPTH = 60
_WIRE_TEXT_FIELDS = {"cwd": 4096, "home": 4096, "branch": 255}

# Long file text goes first: what is written matters less to a verdict than
# where it is written, and than the command of a shell call.
_CONTENT_KEYS = frozenset((
    "content", "contents", "new_string", "old_string", "new_source", "file_text",
    "new_str", "old_str", "new_text", "old_text", "insert_text", "text", "body", "data",
))
_CLIP_STEPS = [(True, 16000), (True, 4000), (True, 1000), (True, 200),
               (False, 40000), (False, 16000), (False, 4000), (False, 1000), (False, 200)]

# Short names of the rubric classes. Same words as REASON_CLASSES in
# app/lib/plain-language/engine.ts, so the terminal and the approval card agree.
REASON_LABELS = {
    "H1": "Destroys files",
    "H2": "Destroys database data",
    "H3": "Destroys cloud or infrastructure",
    "H4": "Destroys shared git history",
    "H5": "Exposes secrets",
    "H6": "Changes the guard or startup files",
    "H7": "Spends real money",
    "H8": "Runs code nobody has reviewed",
    "H9": "Disrupts a machine or service",
    "H10": "Exposes or locks out access",
}


def _unreadable_report():
    """The engine failed on this call, so nothing is known about it. Same report
    as unreadableReport() in app/lib/engine/verdict.ts: it counts as one of the
    four catastrophes, because nothing rules them out."""
    return {
        "v": 1, "verdict": "hold", "level": 2, "rules": ["H8.unreadable"],
        "flags": ["engine_hold", "h8", "not_understood", "protected_target"],
        "effects": [{"kind": "exec", "op": "engine.unreadable", "tool": "", "target": "",
                     "targetClass": "", "level": 2, "rule": "H8.unreadable",
                     "say": "could not be read by DashClaw, so it is held for review"}],
        "understood": False, "confident": False, "reversible": False, "risk": 100,
        "actionType": "security",
        "explain": "Could not be read by DashClaw, so it is held for review.",
    }


def read_call(tool, tool_input, ctx):
    """The engine's report on one call, or None when the engine is not installed.

    An engine that is installed but fails on this call returns a hold: "could
    not read it" must never pass for "read it and it is fine".
    """
    try:
        from dashclaw_engine import analyze
        report = analyze({"tool": tool, "input": tool_input}, ctx)
    except (ImportError, OSError, SyntaxError):
        return None  # missing, or a partial copy without one of its files
    except Exception:
        return _unreadable_report()
    if not isinstance(report, dict) or report.get("verdict") not in ("allow", "warn", "hold"):
        return _unreadable_report()
    return report


def engine_card(report, explain):
    """`intel.engine` of a guard request: the reading made here, on the unmasked
    and uncut call. The server reads a masked and possibly shortened copy, so it
    may see less than this, and takes it as evidence that can only raise.

    The two catastrophe keys are left out when they cannot be told, which the
    server reads as "not said", never as "none"."""
    card = {
        "verdict": report["verdict"],
        "rules": report["rules"],
        "flags": report["flags"],
        "explain": explain,
        "confident": report["confident"],
        "reversible": report["reversible"],
    }
    if any(e.get("op") == "engine.unreadable" for e in report["effects"]):
        card["catastrophe"] = "protected_target"
        return card
    try:
        from dashclaw_engine.catastrophe import catastropheOf, forcePushedBranches
        card["catastrophe"] = catastropheOf(report)
        card["force_pushes"] = forcePushedBranches(report["effects"])[:16]
    except Exception:
        pass  # an engine copy without this module: the rules and flags still say it
    return card


def is_read_only(report):
    return report["verdict"] != "hold" and bool(report["effects"]) and all(
        e.get("kind") == "read" for e in report["effects"])


def reason_classes(rules):
    """Class names of the rules that hold a call: ["H1.cwd"] -> ["Destroys files"]."""
    out = []
    for rule in rules or []:
        label = REASON_LABELS.get(str(rule).split(".", 1)[0])
        if label and label not in out:
            out.append(label)
    return out


def git_branch(cwd):
    """Current branch of the repository holding cwd, read from .git/HEAD.
    None outside a repository and on a detached HEAD. No subprocess."""
    folder = cwd
    for _ in range(40):
        if not folder:
            return None
        dot_git = os.path.join(folder, ".git")
        try:
            if os.path.isfile(dot_git):  # a worktree or submodule points elsewhere
                with open(dot_git, encoding="utf-8") as f:
                    link = f.read(4096).strip()
                if not link.startswith("gitdir:"):
                    return None
                dot_git = os.path.join(folder, link[len("gitdir:"):].strip())
            if os.path.isdir(dot_git):
                with open(os.path.join(dot_git, "HEAD"), encoding="utf-8") as f:
                    head = f.read(1024).strip()
                prefix = "ref: refs/heads/"
                return head[len(prefix):] if head.startswith(prefix) else None
        except (OSError, ValueError):
            return None
        parent = os.path.dirname(folder)
        if parent == folder:
            return None
        folder = parent
    return None


def _scrubbed(value, scrub, depth=0):
    if isinstance(value, str):
        return scrub(value)
    if isinstance(value, (dict, list)) and depth >= _WIRE_DEPTH:
        return "[nested too deep to send]"
    if isinstance(value, dict):
        return {str(k): _scrubbed(v, scrub, depth + 1) for k, v in value.items()}
    if isinstance(value, list):
        return [_scrubbed(v, scrub, depth + 1) for v in value]
    return value


def _clipped(value, content_only, cap, key=""):
    if isinstance(value, str):
        return value[:cap] if key in _CONTENT_KEYS or not content_only else value
    if isinstance(value, dict):
        return {k: _clipped(v, content_only, cap, k.lower()) for k, v in value.items()}
    if isinstance(value, list):
        return [_clipped(v, content_only, cap, key) for v in value]
    return value


def _json_units(value):
    """Length of the JSON text in UTF-16 units, which is how the server counts."""
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def wire_call(tool, tool_input, ctx, scrub):
    """(tool_call, clipped): the call as the server gets it. It always fits, so
    a large write is never rejected and the field is never dropped."""
    call = {"tool": tool[:256], "input": _scrubbed(tool_input, scrub)}
    if ctx.get("shell"):
        call["shell"] = ctx["shell"]
    for name, cap in _WIRE_TEXT_FIELDS.items():
        if ctx.get(name) and len(ctx[name]) * 2 <= cap:
            call[name] = ctx[name]
    clipped = False
    for content_only, cap in _CLIP_STEPS:
        if _json_units(call) <= _WIRE_CHARS:
            return call, clipped
        call["input"] = _clipped(call["input"], content_only, cap)
        clipped = True
    if _json_units(call) > _WIRE_CHARS:  # thousands of small fields
        call["input"] = {"clipped": json.dumps(call["input"])[:_WIRE_CHARS // 4]}
    return call, clipped
