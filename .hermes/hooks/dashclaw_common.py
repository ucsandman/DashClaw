"""
Shared helpers for the DashClaw Hermes-Agent hook adapters.

Keeps HTTP, env, and session-cache logic in one place so the six hook
scripts in this directory stay short. Standard library only — no
third-party imports — so the hook startup cost stays close to zero.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

BASE_URL = (os.environ.get("DASHCLAW_BASE_URL") or "").rstrip("/")
API_KEY = os.environ.get("DASHCLAW_API_KEY") or ""
# DASHCLAW_HERMES_AGENT_ID is the harness-specific declaration (roadmap
# v2.2); the generic var stays as a fallback for operators who configured
# it deliberately for Hermes.
AGENT_ID = (
    os.environ.get("DASHCLAW_HERMES_AGENT_ID")
    or os.environ.get("DASHCLAW_AGENT_ID")
    or "hermes"
)
WORKSPACE = os.environ.get("DASHCLAW_WORKSPACE") or os.getcwd()

CACHE_DIR = Path.home() / ".dashclaw" / "hermes"

_SESSION_ID_RE = re.compile(r"[^A-Za-z0-9._-]")


def safe_session_id(session_id: str) -> str:
    """Sanitise a session id for filesystem use."""
    if not session_id:
        return ""
    return _SESSION_ID_RE.sub("_", session_id)


def cache_path(session_id: str, suffix: str = "session") -> Path:
    """Return the on-disk cache path for `(session_id, suffix)`."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    return CACHE_DIR / f"{suffix}_{safe_session_id(session_id)}.json"


def read_cache(session_id: str, suffix: str = "session") -> dict:
    """Return the cached dict for this session, or `{}` on any failure."""
    try:
        with open(cache_path(session_id, suffix), encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def write_cache(session_id: str, data: dict, suffix: str = "session") -> None:
    """Write a cache dict for this session. Silent on failure."""
    try:
        with open(cache_path(session_id, suffix), "w", encoding="utf-8") as f:
            json.dump(data, f)
    except Exception:
        pass


def log_error(area: str, msg: str) -> None:
    """Best-effort append to ~/.dashclaw/hermes-hook-errors.log."""
    try:
        path = Path.home() / ".dashclaw" / "hermes-hook-errors.log"
        path.parent.mkdir(parents=True, exist_ok=True)
        ts = datetime.now(timezone.utc).isoformat()
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{ts} {area} {msg}\n")
    except Exception:
        pass


def api_request(method: str, path: str, body=None, timeout: float = 5.0):
    """Make a DashClaw API request. Returns parsed JSON or `None` on any error."""
    if not BASE_URL or not API_KEY:
        return None
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        BASE_URL + path,
        data=data,
        headers={"Content-Type": "application/json", "x-api-key": API_KEY},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        log_error("api_request", f"{method} {path} -> HTTP {e.code}")
        return None
    except Exception as e:
        log_error("api_request", f"{method} {path} -> {type(e).__name__}: {e}")
        return None


def derive_slug(workspace: str = WORKSPACE) -> str:
    """Derive a stable code_projects slug from a workspace path."""
    if not workspace:
        return "unknown"
    last = workspace.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1] or "unknown"
    cleaned = "".join(c if c.isalnum() or c in "_.-" else "-" for c in last)
    return cleaned[:80] or "unknown"


def read_stdin_json() -> dict:
    """Read JSON from stdin, returning `{}` on failure."""
    raw = sys.stdin.read()
    if not raw.strip():
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def emit_noop() -> None:
    """Emit Hermes shell-hook no-op response to stdout."""
    sys.stdout.write("{}")


def emit_context(context: str) -> None:
    """Emit Hermes shell-hook context-injection response."""
    sys.stdout.write(json.dumps({"context": context}))


def emit_block(reason: str) -> None:
    """Emit Hermes shell-hook block response."""
    first_line = (reason or "Blocked").splitlines()[0]
    sys.stdout.write(json.dumps({"decision": "block", "reason": first_line}))


# --------------------------------------------------------------------------
# Tool call translation, shared by the pre and post adapters
# --------------------------------------------------------------------------
#
# The canonical hook classifies by Claude Code's tool names. A name it does not
# know is governed as an unknown tool: recorded and scored, but with no path or
# command a policy could match. So the Hermes tools that write files or run
# commands are renamed here, and only here. Both adapters translate through the
# same functions, because the call id they agree on is derived from the result.

# Read only tools. The snippet's matcher keeps them away from the hook; the
# names cover an operator who widened the matcher.
_READ_TOOLS = {
    "read_file": "Read",
    "search_files": "Grep",
    "web_search": "WebSearch",
    "web_extract": "WebFetch",
}
_PROCESS_INPUT_ACTIONS = ("write", "submit")
_PROCESS_READ_ACTIONS = ("list", "poll", "log", "wait")

_UNSAFE_ID_CHARS = re.compile(r"[^A-Za-z0-9_.-]")
_PENDING_MAX_AGE_SECONDS = 24 * 3600


def resolve_agent_id(argv=None) -> str:
    """The probe's synthetic id when it drives the seam, then --agent-id, then
    DASHCLAW_HERMES_AGENT_ID, then "hermes".

    The machine wide DASHCLAW_AGENT_ID is not consulted: another harness on the
    same machine may have exported it.
    """
    probe_id = (os.environ.get("DASHCLAW_LIVENESS_PROBE_AGENT_ID") or "").strip()
    if probe_id:
        return probe_id
    args = list(sys.argv[1:] if argv is None else argv)
    for i, arg in enumerate(args):
        if arg == "--agent-id" and i + 1 < len(args) and args[i + 1].strip():
            return args[i + 1].strip()
        if arg.startswith("--agent-id=") and arg.partition("=")[2].strip():
            return arg.partition("=")[2].strip()
    return (os.environ.get("DASHCLAW_HERMES_AGENT_ID") or "").strip() or "hermes"


def _text(value) -> str:
    return "" if value is None else str(value)


def _absolute(path: str, base: str) -> str:
    """`path` the way Hermes resolves it: `~` expanded, relative to the working
    directory, with `..` steps folded so a policy sees where it ends up."""
    path = os.path.expanduser(path)
    if not os.path.isabs(path):
        if not base:
            return path
        path = os.path.join(base, path)
    return os.path.normpath(path)


def _base_dir(cwd: str) -> str:
    """Hermes anchors relative paths on its configured terminal directory when
    there is one, else on the directory it was started in."""
    configured = os.path.expanduser(os.environ.get("TERMINAL_CWD") or "")
    return configured if os.path.isabs(configured) else cwd


def canonical_call(tool_name, tool_input, cwd=""):
    """(tool name, tool input, cwd) as the canonical hook knows them."""
    name = _text(tool_name)
    args = tool_input if isinstance(tool_input, dict) else {}
    base = _base_dir(cwd)

    if name == "write_file":
        path = _text(args.get("path"))
        return "Write", {"file_path": _absolute(path, base) if path else "", "content": _text(args.get("content"))}, cwd

    if name == "patch":
        body = args.get("patch")
        path = _text(args.get("path"))
        if isinstance(body, str) and body.strip():
            # A whole patch, which can touch many files. The canonical hook
            # reads the paths out of the text. A call that also names one file
            # is checked for both.
            call = {"command": body}
            if path:
                call["file_path"] = _absolute(path, base)
            return "apply_patch", call, base
        return "Edit", {
            "file_path": _absolute(path, base) if path else "",
            "old_string": _text(args.get("old_string")),
            "new_string": _text(args.get("new_string")),
            "replace_all": bool(args.get("replace_all")),
        }, cwd

    if name == "terminal":
        command = _text(args.get("command"))
        workdir = _text(args.get("workdir")).strip()
        if workdir:
            workdir = _absolute(workdir, base)
            return "Bash", {"command": "cd %s && %s" % (shlex.quote(workdir), command)}, workdir
        return "Bash", {"command": command}, base

    if name == "execute_code":
        # Python in a child process. Written as the shell command it amounts
        # to, so the code itself is graded and shown to whoever approves it.
        return "Bash", {"command": "python3 - <<'HERMES_CODE'\n%s\nHERMES_CODE" % _text(args.get("code"))}, base

    if name == "process_manage":
        action = _text(args.get("action"))
        if action in _PROCESS_INPUT_ACTIONS:
            # Text typed into a running process, which can be a shell.
            return "Bash", {"command": _text(args.get("data"))}, base
        if action in _PROCESS_READ_ACTIONS:
            return "TaskOutput", args, cwd

    return _READ_TOOLS.get(name, name), args, cwd


def _call_digest(payload: dict) -> str:
    body = json.dumps([payload.get("tool_name"), payload.get("tool_input")], sort_keys=True, default=str)
    return hashlib.sha256(body.encode("utf-8", "replace")).hexdigest()


def _pending_path(payload: dict) -> Path:
    key = "%s\n%s" % (payload.get("session_id") or "", _call_digest(payload))
    return CACHE_DIR / "calls" / (hashlib.sha256(key.encode("utf-8", "replace")).hexdigest()[:32] + ".json")


def _load_pending(path: Path) -> list:
    try:
        queue = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    cutoff = time.time() - _PENDING_MAX_AGE_SECONDS
    return [e for e in queue if isinstance(e, dict) and e.get("id") and e.get("at", 0) > cutoff] if isinstance(queue, list) else []


def _save_pending(path: Path, queue: list) -> None:
    try:
        if queue:
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            path.write_text(json.dumps(queue[-50:]), encoding="utf-8")
        else:
            path.unlink()
    except OSError:
        pass  # pairing is best effort; the decision never depends on it


def tool_use_id(payload: dict, *, claim: bool) -> str:
    """The id both adapters use for one Hermes tool call, or "".

    Hermes sends its own id as `extra.tool_call_id`. A plugin tool that calls
    other tools reuses the outer id for all of them, and the canonical hook
    replays the first decision for a repeated id, so the id also carries a
    digest of the call. Calls made from inside an execute_code script have no
    id at all: the pre hook makes one up and the post hook claims it.
    """
    extra = payload.get("extra") if isinstance(payload.get("extra"), dict) else {}
    native = _text(extra.get("tool_call_id"))
    if native:
        return "%s-%s" % (_UNSAFE_ID_CHARS.sub("_", native)[:80], _call_digest(payload)[:12])
    path = _pending_path(payload)
    queue = _load_pending(path)
    if claim:
        if not queue:
            return ""
        entry = queue.pop(0)
        _save_pending(path, queue)
        return entry["id"]
    fresh = "hermes-" + uuid.uuid4().hex
    queue.append({"id": fresh, "at": time.time()})
    _save_pending(path, queue)
    return fresh


def forget_tool_use_id(payload: dict, use_id: str) -> None:
    """Drop a made up id for a call that will never reach the post hook."""
    path = _pending_path(payload)
    queue = _load_pending(path)
    kept = [e for e in queue if e["id"] != use_id]
    if len(kept) != len(queue):
        _save_pending(path, kept)


def canonical_payload(payload: dict, use_id: str) -> dict:
    """The Claude Code shaped payload for the canonical pre and post hooks."""
    cwd = _text(payload.get("cwd"))
    name, args, call_cwd = canonical_call(payload.get("tool_name"), payload.get("tool_input"), cwd)
    out = {"tool_name": name, "tool_input": args, "session_id": _text(payload.get("session_id")), "cwd": call_cwd}
    # A policy that lists tools may use Hermes's own names, as it always could.
    if name != payload.get("tool_name"):
        out["harness_tool_name"] = _text(payload.get("tool_name"))
    if use_id:
        out["tool_use_id"] = use_id
    return out


def canonical_response(payload: dict) -> dict:
    """Hermes reports the outcome under `extra`; the canonical post hook reads
    Claude Code's `tool_response`."""
    extra = payload.get("extra") if isinstance(payload.get("extra"), dict) else {}
    result = extra.get("result")
    parsed = result
    if isinstance(result, str):
        try:
            parsed = json.loads(result)
        except ValueError:
            parsed = None
    response = {}
    if isinstance(parsed, dict):
        response = {k: parsed[k] for k in ("output", "stdout", "exit_code", "error") if parsed.get(k) is not None}
    if not response.get("output") and result is not None:
        response["output"] = result if isinstance(result, str) else json.dumps(result, default=str)
    if extra.get("status") not in (None, "", "ok") and not response.get("error"):
        response["error"] = _text(extra.get("error_message") or extra.get("error_type") or extra.get("status"))
    return response


def delegate_env(agent_id: str) -> dict:
    """Environment for the canonical hooks."""
    env = dict(os.environ)
    env["DASHCLAW_AGENT_ID"] = agent_id
    env["DASHCLAW_HARNESS"] = "hermes"
    # Hermes cannot run a staged copy of a call, so do not offer to.
    env["DASHCLAW_CONTAINMENT"] = "0"
    return env
