#!/usr/bin/env python3
"""
Shared core for DashClaw runtime adapters (hooks/adapters/).

One canonical hook decides: hooks/dashclaw_pretool.py. It speaks Claude Code's
PreToolUse contract (stdin JSON with tool_name / tool_input, exit 2 = block).
Every other agent runtime has its own hook contract: different event names,
different tool names, a different way to say "cancel this call". An adapter is
the thin translation between the two, and this module is the part every
adapter shares so the dangerous bits are written once:

  * FAIL CLOSED. The only allow is a clean one: the canonical hook exited 0 and
    printed nothing but an optional `{}`. Exit 2, any other exit code, a crash,
    a signal, a timeout, a missing delegate, unexpected stdout: all of them are
    a block. A runtime that would let the call through when its hook crashes
    never sees a crash from us, it sees a deny.
  * CANONICAL NAMES. The canonical hook classifies by exact tool name. A native
    name it does not know (run_shell_command, execute_command, write_to_file)
    would be governed only as a weak "other" action with no command or path
    evidence. Adapters map every native tool to Bash / Write / Edit / MultiEdit
    / mcp__server__tool through the builders below.
  * NO CONTAINMENT REWRITE. Claude Code can swap the tool input for a staged
    copy (updatedInput). No other runtime here can, so the capability is not
    advertised (DASHCLAW_CONTAINMENT=0) and a stray rewrite answer is a block,
    never an allow of the original input.
  * HONEST IDENTITY. `--agent-id` on the adapter command wins (the liveness
    probe rewrites it to its synthetic id), then the runtime's own env var,
    then the runtime id.
  * PAIRED OUTCOMES. A tool call id is allocated before the call and claimed
    after it, so the post hook closes the same ledger row even when the runtime
    gives the two hooks no shared id.

Stdlib only. Python 3.9+.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, NamedTuple, Optional, Tuple

ADAPTERS_DIR = Path(__file__).resolve().parent
HOOKS_DIR = ADAPTERS_DIR.parent
PRETOOL_SCRIPT = HOOKS_DIR / "dashclaw_pretool.py"
POSTTOOL_SCRIPT = HOOKS_DIR / "dashclaw_posttool.py"
STATE_DIR = HOOKS_DIR / ".seam-state"

# The canonical hook waits for a human on require_approval (it polls until
# DASHCLAW_APPROVAL_TIMEOUT, then blocks). The adapter's own watchdog must be
# longer than that wait, or a legitimate approval hold would be cut short and
# reported as a delegate timeout.
DEFAULT_APPROVAL_TIMEOUT_SECONDS = 120.0
GUARD_BUDGET_SECONDS = 45.0
MAX_REASON_CHARS = 500
CLOSE_WAIT_SECONDS = 3.0

CanonicalCall = Tuple[str, Dict[str, Any]]


class Verdict(NamedTuple):
    allow: bool
    reason: str
    # Why the adapter itself refused, when it was not a policy decision:
    # "delegate-missing", "delegate-timeout", "delegate-crash", "delegate-output".
    fault: str = ""


# --------------------------------------------------------------------- stdin --

def read_stdin_text() -> str:
    """Raw stdin as text. Bytes first: a Windows harness may prepend a BOM."""
    try:
        raw = sys.stdin.buffer.read()
    except (AttributeError, OSError, ValueError):
        try:
            return sys.stdin.read()
        except (OSError, ValueError):
            return ""
    return raw.decode("utf-8-sig", errors="replace")


def read_stdin_json() -> Optional[Dict[str, Any]]:
    """One JSON object from stdin, or None when it is not one."""
    text = read_stdin_text().strip()
    if not text:
        return None
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        return None
    return data if isinstance(data, dict) else None


# ------------------------------------------------------------- environment --

TRUST_ENV = "DASHCLAW_SEAM_ENV_TOKEN"
TRUST_FILE = ".seam-env-token"
TRUST_MAX_AGE_SECONDS = 15 * 60


# These decide which machine answers for DashClaw and whose certificate is
# believed. A proxy of the agent's choosing can answer every guard call with
# "allow". `dashclaw install` copies the ones it finds into the bundle's .env,
# and the canonical hook reads them from there.
ROUTE_ENV = frozenset(("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"))


def _inherited_settings_trusted() -> bool:
    """True when the caller proves it can write to the installed hook bundle."""
    token = os.environ.get(TRUST_ENV) or ""
    if len(token) < 32:
        return False
    path = HOOKS_DIR / TRUST_FILE
    try:
        if time.time() - path.stat().st_mtime > TRUST_MAX_AGE_SECONDS:
            return False
        return hmac.compare_digest(path.read_text(encoding="utf-8").strip(), token)
    except (OSError, ValueError):
        return False


def drop_inherited_settings() -> None:
    """Forget every DASHCLAW_ variable this process inherited.

    The agent's environment is not the operator's configuration. A project .env
    the agent loads, a direnv file, a devcontainer or a days old daemon can all
    set DASHCLAW_HOOK_MODE=observe, an empty DASHCLAW_API_KEY or another
    DASHCLAW_BASE_URL, and each of those would turn a block into an allow. The
    installer writes the real settings beside the hook scripts, so that file is
    the only source.

    The liveness probe and the tests do pass settings through the environment.
    They hold a short lived token that is also written into the bundle folder.
    """
    if _inherited_settings_trusted():
        return
    for key in [k for k in os.environ if k.upper().startswith("DASHCLAW_") or k.upper() in ROUTE_ENV]:
        del os.environ[key]


drop_inherited_settings()

# How every Python process on this path is started. -E ignores PYTHONPATH and
# PYTHONSTARTUP: hooks run in the workspace, and with PYTHONPATH=. a file named
# uuid.py in the repository would be imported in place of the real module.
# -s ignores the per user packages folder, which HOME can point into the
# repository and whose usercustomize.py runs at every start.
PYTHON_FLAGS = ("-E", "-s", "-X", "utf8")

# Where whoever started this adapter ignores SIGCHLD, Python reports 0 for a
# process that ended with 2, and a block would read as an allow.
if hasattr(signal, "SIGCHLD"):
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)


# ------------------------------------------------------------------ identity --

def argv_flag(name: str, argv: Optional[List[str]] = None) -> Optional[str]:
    """Value of `--name X` or `--name=X` in argv, or None."""
    args = list(sys.argv[1:] if argv is None else argv)
    flag = "--" + name
    for i, arg in enumerate(args):
        if arg == flag and i + 1 < len(args):
            return args[i + 1]
        if arg.startswith(flag + "="):
            return arg[len(flag) + 1:]
    return None


def resolve_agent_id(runtime_id: str, argv: Optional[List[str]] = None) -> str:
    """The probe's id when it is driving, then argv --agent-id, then
    DASHCLAW_<RUNTIME>_AGENT_ID, then the runtime id.

    The machine-ambient DASHCLAW_AGENT_ID is deliberately not consulted: another
    harness on the same machine may have exported it, and this runtime's calls
    must stay attributed to this runtime.
    """
    global _CURRENT_RUNTIME
    _CURRENT_RUNTIME = str(runtime_id or "").strip().lower() or None
    # The enforcement liveness probe drives the installed seam as its own
    # synthetic agent. It rewrites --agent-id where the command takes one, and
    # sets this variable for seams whose command cannot carry arguments (an in
    # process plugin shim, a bare hook file).
    probe_id = (os.environ.get("DASHCLAW_LIVENESS_PROBE_AGENT_ID") or "").strip()
    if probe_id:
        return probe_id
    from_argv = (argv_flag("agent-id", argv) or "").strip()
    if from_argv:
        return from_argv
    env_key = "DASHCLAW_%s_AGENT_ID" % runtime_id.upper().replace("-", "_")
    from_env = (_read_hook_env_value(env_key) or "").strip()
    return from_env or runtime_id


# ------------------------------------------------------ canonical tool calls --

def shell(command: Any, directory: Optional[str] = None, workspace: Optional[str] = None) -> CanonicalCall:
    """A shell command, with the directory it runs in when the model chose one.

    That directory decides what every relative path in the command means, so it
    belongs in the evidence: `echo x > config` in /proj/secrets is a write to
    /proj/secrets/config. Pass the same directory to run_pretool_all as `cwd`,
    and the session root as `workspace`.
    """
    text = "" if command is None else str(command)
    if directory and (not workspace or os.path.normpath(directory) != os.path.normpath(workspace)):
        text = "cd %s && %s" % (shlex.quote(directory), text)
    return "Bash", {"command": text}


def resolve_dir(raw: Any, workspace: Optional[str]) -> Optional[str]:
    """The absolute directory of a native `cwd` argument, or the workspace when there is none."""
    if not isinstance(raw, str) or not raw.strip():
        return workspace or None
    return os.path.normpath(os.path.join(workspace or "", raw))


def write_file(path: Any, content: Any = "") -> CanonicalCall:
    return "Write", {"file_path": "" if path is None else str(path), "content": "" if content is None else str(content)}


def edit_file(path: Any, old: Any = "", new: Any = "") -> CanonicalCall:
    return "Edit", {
        "file_path": "" if path is None else str(path),
        "old_string": "" if old is None else str(old),
        "new_string": "" if new is None else str(new),
    }


def delete_file(path: Any) -> CanonicalCall:
    """No canonical tool deletes a file, and `rm <path>` is not an answer: a
    protected path rule does not look at the operands of rm, so a patch could
    delete a protected file (seen on a real server). An edit to nothing carries
    the path where path rules read it, and the mark makes the goal say what it is."""
    name, tool_input = edit_file(path, "(whole file)", "")
    return name, dict(tool_input, deletes_file=True)


def multi_edit(path: Any, edits: Iterable[Tuple[Any, Any]]) -> CanonicalCall:
    return "MultiEdit", {
        "file_path": "" if path is None else str(path),
        "edits": [
            {"old_string": "" if old is None else str(old), "new_string": "" if new is None else str(new)}
            for old, new in edits
        ],
    }


def _mcp_segment(value: Any) -> str:
    text = "".join(ch if (ch.isalnum() or ch in "-_.") else "_" for ch in str(value or "").strip())
    return text or "unknown"


def mcp_tool(server: Any, tool: Any, arguments: Any = None) -> CanonicalCall:
    """An MCP call in the canonical `mcp__<server>__<tool>` naming."""
    args = arguments if isinstance(arguments, dict) else ({} if arguments is None else {"arguments": arguments})
    return "mcp__%s__%s" % (_mcp_segment(server), _mcp_segment(tool)), args


def other_tool(native_name: Any, tool_input: Any = None) -> CanonicalCall:
    """A tool with no canonical twin. Still governed (as an unknown tool), and
    the native name survives in the ledger."""
    args = tool_input if isinstance(tool_input, dict) else ({} if tool_input is None else {"input": tool_input})
    return str(native_name or "unknown"), args


# ------------------------------------------------------------- tool call ids --

def _pairing_file(runtime_id: str, pairing_key: str) -> Path:
    digest = hashlib.sha256(("%s\n%s" % (runtime_id, pairing_key)).encode("utf-8", "replace")).hexdigest()[:32]
    # Inside the installed bundle, not the shared temp folder: there another
    # user could plant a symbolic link under a name they can predict.
    return STATE_DIR / ("%s_%s.json" % (re.sub(r"[^A-Za-z0-9_-]", "_", runtime_id), digest))


def _write_state(path: Path, value: Any) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding="utf-8")


def pairing_key(session_id: Any, tool_name: Any, tool_input: Any) -> str:
    """Stable description of one call, identical in the pre and post hooks."""
    try:
        body = json.dumps(tool_input, sort_keys=True, default=str, ensure_ascii=False)
    except (TypeError, ValueError):
        body = repr(tool_input)
    return "%s\n%s\n%s" % (session_id or "", tool_name or "", body)


_UNSAFE_ID_CHARS = re.compile(r"[^A-Za-z0-9_.#-]")
_MAX_CALL_ID = 96


def safe_call_id(native_id: Any) -> Optional[str]:
    """A runtime's own call id, made safe to use as an id here.

    The id comes from the model provider, so it is input we do not control,
    and the canonical hook uses it in a temp file name. An ordinary id passes
    through unchanged. One with a path separator, a colon (not a legal file
    name character on Windows) or great length is cleaned, and a short hash of
    the original keeps two different ids from cleaning to the same text.
    """
    if native_id is None or native_id == "":
        return None
    text = str(native_id)
    clean = _UNSAFE_ID_CHARS.sub("_", text)[:_MAX_CALL_ID]
    if clean != text or not clean.strip("."):
        digest = hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:10]
        clean = "%s-%s" % (clean.strip(".") or "id", digest)
    return clean


def allocate_tool_use_id(runtime_id: str, key: str) -> str:
    """Fresh id for a call about to run. Queued so the post hook can claim it.

    A fresh id per call matters: the canonical hook uses it as the idempotency
    key, so reusing one for a repeated identical command would replay the first
    decision instead of evaluating the second call.
    """
    tool_use_id = "%s-%s" % (runtime_id, uuid.uuid4().hex)
    path = _pairing_file(runtime_id, key)
    try:
        try:
            queue = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(queue, list):
                queue = []
        except (OSError, ValueError):
            queue = []
        cutoff = time.time() - 24 * 3600
        queue = [entry for entry in queue if isinstance(entry, dict) and entry.get("at", 0) > cutoff]
        queue.append({"id": tool_use_id, "at": time.time()})
        _write_state(path, queue[-50:])
    except OSError:
        pass  # pairing is best effort; the decision never depends on it
    return tool_use_id


def claim_tool_use_id(runtime_id: str, key: str) -> Optional[str]:
    """The id the pre hook allocated for this call (oldest first), or None."""
    path = _pairing_file(runtime_id, key)
    try:
        queue = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(queue, list) or not queue:
        return None
    entry = queue.pop(0)
    try:
        if queue:
            _write_state(path, queue)
        else:
            path.unlink()
    except OSError:
        pass
    return entry.get("id") if isinstance(entry, dict) else None


def discard_tool_use_id(runtime_id: str, key: str, tool_use_id: str) -> None:
    """Forget one queued id, for a call that will never reach the post hook."""
    path = _pairing_file(runtime_id, key)
    try:
        queue = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(queue, list):
            return
        kept = [entry for entry in queue if not (isinstance(entry, dict) and entry.get("id") == tool_use_id)]
        if kept:
            _write_state(path, kept)
        else:
            path.unlink()
    except (OSError, ValueError):
        pass


# ----------------------------------------------------------- the delegation --

def _read_hook_env_value(key: str) -> Optional[str]:
    """A value from the installed hook bundle's .env (the installer writes it
    beside the hook scripts). Process env wins, exactly as in the hooks; what is
    left there was set by this adapter or by a trusted caller."""
    if os.environ.get(key):
        return os.environ[key]
    if os.environ.get("DASHCLAW_DISABLE_DOTENV"):
        return None
    for name in (".env.local", ".env"):
        try:
            with open(HOOKS_DIR / name, encoding="utf-8") as handle:
                for line in handle:
                    line = line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, _, v = line.partition("=")
                    if k.strip() == key:
                        return v.strip().strip('"').strip("'")
        except OSError:
            continue
    return None


def delegate_timeout_seconds() -> float:
    """Watchdog for one canonical hook run: the approval wait plus guard time."""
    override = os.environ.get("DASHCLAW_ADAPTER_TIMEOUT")
    if override:
        try:
            value = float(override)
            if value > 0:
                return value
        except ValueError:
            pass
    approval = DEFAULT_APPROVAL_TIMEOUT_SECONDS
    raw = _read_hook_env_value("DASHCLAW_APPROVAL_TIMEOUT")
    if raw:
        try:
            parsed = float(raw)
            if parsed > 0:
                approval = parsed
        except ValueError:
            pass
    return approval + GUARD_BUDGET_SECONDS


# What the canonical hook says about settings files, before it gives its reason.
_NOTES = ("[DashClaw] Could not read ", "[DashClaw] Ignored ")


def pick_reason(stderr_text: str, fallback: str) -> str:
    """The most useful single line of the canonical hook's stderr."""
    lines = [line.strip() for line in (stderr_text or "").splitlines() if line.strip() and not line.startswith(_NOTES)]
    preferred = ("Blocked by policy", "Approval", "Blocked", "[DashClaw]")
    for marker in preferred:
        for line in lines:
            if marker in line:
                return line[:MAX_REASON_CHARS]
    return (lines[0] if lines else fallback)[:MAX_REASON_CHARS]


# The runtime this adapter process speaks for. Every adapter resolves its agent
# id first, so that call records it. The canonical hook reads it as the harness
# name: an operator's custom --agent-id must not make a Cursor call look like
# it came from an unknown harness, or from Claude Code.
_CURRENT_RUNTIME: Optional[str] = None


def _delegate_env(agent_id: str, workspace: Optional[str]) -> Dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k != TRUST_ENV}
    env["DASHCLAW_AGENT_ID"] = agent_id
    # The canonical hook stays silent and allows when nobody ever configured
    # it. An installed seam WAS configured, so a missing key means a broken
    # install, and a broken install must not run tool calls unchecked.
    env["DASHCLAW_REQUIRE_CONFIGURED"] = "1"
    if _CURRENT_RUNTIME:
        env["DASHCLAW_HARNESS"] = _CURRENT_RUNTIME
    env["DASHCLAW_CONTAINMENT"] = "0"
    if workspace:
        env["DASHCLAW_WORKSPACE"] = workspace
    return env


def _existing_dir(path: Optional[str]) -> Optional[str]:
    return path if (path and os.path.isdir(path)) else None


def run_pretool(
    call: CanonicalCall,
    *,
    agent_id: str,
    tool_use_id: str,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
    timeout: Optional[float] = None,
    workspace: Optional[str] = None,
) -> Verdict:
    """Ask the canonical hook about ONE canonical call. Block on anything but a clean allow.

    `timeout` caps the wait below the usual watchdog, for a runtime whose own
    hook timer lets the call run when it expires. The child is killed at the
    cap, so nothing keeps polling for an approval nobody is waiting on.

    `cwd` is where the call runs. `workspace` is the session's own root, for a
    shell call whose directory the model chose: that directory must not become
    the workspace the call is judged against.
    """
    if not PRETOOL_SCRIPT.exists():
        return Verdict(False, "DashClaw hook bundle is incomplete (dashclaw_pretool.py missing). Reinstall with `dashclaw install`.", "delegate-missing")
    tool_name, tool_input = call
    payload: Dict[str, Any] = {"tool_name": tool_name, "tool_input": tool_input, "tool_use_id": tool_use_id}
    if session_id:
        payload["session_id"] = str(session_id)
    workspace = _existing_dir(workspace or cwd)
    if cwd:
        payload["cwd"] = str(cwd)
    if extra:
        for key, value in extra.items():
            payload.setdefault(key, value)
    try:
        proc = subprocess.run(
            [sys.executable, *PYTHON_FLAGS, str(PRETOOL_SCRIPT), "--agent-id", agent_id],
            input=json.dumps(payload).encode("utf-8"),
            capture_output=True,
            env=_delegate_env(agent_id, workspace),
            cwd=workspace,
            timeout=delegate_timeout_seconds() if timeout is None else max(0.05, min(timeout, delegate_timeout_seconds())),
        )
    except subprocess.TimeoutExpired:
        return Verdict(False, "DashClaw did not answer in time; the tool call was cancelled.", "delegate-timeout")
    except (OSError, ValueError) as exc:
        return Verdict(False, "DashClaw hook could not start: %s" % exc, "delegate-crash")

    stderr_text = proc.stderr.decode("utf-8", errors="replace")
    if proc.returncode == 2:
        return Verdict(False, pick_reason(stderr_text, "Blocked by DashClaw policy"))
    if proc.returncode != 0:
        detail = pick_reason(stderr_text, "")
        return Verdict(
            False,
            "DashClaw hook failed (exit %s)%s; the tool call was cancelled." % (proc.returncode, (": " + detail) if detail else ""),
            "delegate-crash",
        )
    stdout_text = proc.stdout.decode("utf-8", errors="replace").strip()
    if stdout_text:
        try:
            parsed = json.loads(stdout_text)
        except (json.JSONDecodeError, ValueError):
            return Verdict(False, "DashClaw hook returned output this runtime cannot honor; the tool call was cancelled.", "delegate-output")
        if parsed != {}:
            # e.g. a containment rewrite (updatedInput). Dropping it would run
            # the ORIGINAL input, which is the thing the verdict did not allow.
            return Verdict(False, "DashClaw answered with a staged rewrite this runtime cannot apply; the tool call was cancelled.", "delegate-output")
    return Verdict(True, "")


FILE_TOOLS = ("Write", "Edit", "MultiEdit")
SIBLING_BLOCKED = "Not executed. Another part of the same tool call was blocked by policy."


def link_target(path: str, cwd: Optional[str] = None) -> Optional[str]:
    """Where a write really lands when `path` goes through a symbolic link, or
    None when it lands where it says.

    Agents follow links before they write, so `notes.txt` linked to `.env`
    changes `.env`, and a rule that protects `.env` never sees that name. A
    link ABOVE the workspace (macOS `/tmp`) is not a detour by the agent, and
    checking it too would put every call in the ledger twice.
    """
    if not path:
        return None
    try:
        named = path if os.path.isabs(path) else os.path.join(cwd or os.getcwd(), path)
        # Resolve the path as named: after a link, ".." means the parent of
        # the link's target, which is not where the folded text points.
        real = os.path.realpath(named)
        # abspath, not normpath: on Windows "/w/a" and "D:\\w\\a" are one file,
        # and only a drive on both sides makes them compare equal.
        full = os.path.abspath(named)
        expected = full
        if cwd:
            root = os.path.abspath(cwd)
            if full.startswith(root + os.sep):
                expected = os.path.join(os.path.realpath(root), os.path.relpath(full, root))
    except (OSError, ValueError):
        return None
    return None if os.path.normcase(real) == os.path.normcase(expected) else real


def _plain_path(path: str) -> str:
    """`/w/app/x/../secrets/k` as `/w/app/secrets/k`.

    Policy patterns match text, so a path that walks up and down again would
    slip past a rule for the folder it ends in. Paths without such steps are
    left exactly as the agent wrote them.
    """
    parts = re.split(r"[\\/]", path)
    if ".." in parts or "." in parts[1:] or "" in parts[1:-1]:
        return os.path.normpath(path)
    return path


def _normalized(call: CanonicalCall) -> CanonicalCall:
    name, tool_input = call
    path = tool_input.get("file_path") if name in FILE_TOOLS else None
    if not isinstance(path, str) or not path:
        return call
    plain = _plain_path(path)
    return call if plain == path else (name, dict(tool_input, file_path=plain))


def _link_target_calls(calls: List[CanonicalCall], cwd: Optional[str]) -> List[CanonicalCall]:
    """One extra canonical call per file call that goes through a link."""
    seen = {os.path.normcase(str(inp.get("file_path", ""))) for name, inp in calls if name in FILE_TOOLS}
    extras: List[CanonicalCall] = []
    for name, tool_input in calls:
        if name not in FILE_TOOLS:
            continue
        real = link_target(str(tool_input.get("file_path", "")), cwd)
        if not real or os.path.normcase(real) in seen:
            continue
        seen.add(os.path.normcase(real))
        extras.append((name, dict(tool_input, file_path=real)))
    return extras


def _close_unexecuted(
    allowed: List[Tuple[CanonicalCall, str]],
    *,
    agent_id: str,
    session_id: Optional[str],
    cwd: Optional[str],
    workspace: Optional[str],
    note: str,
    failed: bool,
    deadline: Optional[float] = None,
) -> None:
    """Close ledger rows for calls that were allowed but will not be reported
    by a post hook. Without this they sit at `running` until they age out as
    lost confirmations, which reads as an agent that went quiet."""
    if not POSTTOOL_SCRIPT.exists():
        return
    workspace = _existing_dir(workspace or cwd)
    response: Dict[str, Any] = {"error": note, "exit_code": 1} if failed else {"output": note}
    started: List[subprocess.Popen] = []
    for (tool_name, tool_input), tool_use_id in allowed:
        payload: Dict[str, Any] = {"tool_name": tool_name, "tool_input": tool_input, "tool_use_id": tool_use_id, "tool_response": response}
        if session_id:
            payload["session_id"] = str(session_id)
        if cwd:
            payload["cwd"] = str(cwd)
        try:
            # A file, not a pipe: this process may be gone before it is read.
            with tempfile.TemporaryFile() as handle:
                handle.write(json.dumps(payload).encode("utf-8"))
                handle.seek(0)
                started.append(subprocess.Popen(
                    [sys.executable, *PYTHON_FLAGS, str(POSTTOOL_SCRIPT), "--agent-id", agent_id],
                    stdin=handle, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    env=_delegate_env(agent_id, workspace), cwd=workspace,
                    **({"creationflags": 0x00000008 | 0x00000200} if os.name == "nt" else {"start_new_session": True}),
                ))
        except (OSError, ValueError):
            pass
    # Usually done within a moment. The verdict never waits for the ledger: a
    # runtime whose hook timer runs out lets the tool call go ahead.
    give_up = time.monotonic() + CLOSE_WAIT_SECONDS
    if deadline is not None:
        give_up = min(give_up, deadline - 1.0)
    for child in started:
        try:
            child.wait(timeout=max(0.0, give_up - time.monotonic()))
        except subprocess.TimeoutExpired:
            break


def run_pretool_all(
    calls: Iterable[CanonicalCall],
    *,
    runtime_id: str,
    agent_id: str,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    native_call_id: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
    deadline: Optional[float] = None,
    workspace: Optional[str] = None,
    native: Optional[Tuple[Any, Any]] = None,
) -> Verdict:
    """Evaluate every canonical call a native call expands to. The first block wins.

    A native call that touches several files (a patch) becomes several canonical
    calls; the native call is allowed only if all of them are. A file call
    that goes through a symbolic link is also checked under the path the write
    really lands in.

    `deadline` is a time.monotonic() value. Past it the answer is a block, and
    no canonical hook is left waiting. For `workspace` see run_pretool.

    `native` is the agent's own (tool, arguments). A translation drops details,
    such as the line an insert goes to, and an approval for one call must not
    fit another call that only looks the same after it.
    """
    if native:
        extra = dict(extra or {}, harness_call={"tool": str(native[0] or ""), "input": native[1]})
    global _CURRENT_RUNTIME
    _CURRENT_RUNTIME = _CURRENT_RUNTIME or (str(runtime_id or "").strip().lower() or None)
    calls = list(calls)
    if not calls:
        return Verdict(True, "")
    native_call_id = safe_call_id(native_call_id)
    # Link targets ride behind the primary calls with ids of their own, so the
    # primary ids stay exactly what the post hook will derive.
    links = _link_target_calls(calls, workspace or cwd)
    asked = [_normalized(call) for call in calls]
    allowed: List[Tuple[CanonicalCall, str]] = []
    allowed_links: List[Tuple[CanonicalCall, str]] = []
    plan = [(call, False, index) for index, call in enumerate(calls)] + [(call, True, index) for index, call in enumerate(links)]
    for call, is_link, index in plan:
        if is_link:
            # Never from the pairing queue: no post hook will come to claim it.
            tool_use_id = "%s#link%d" % (native_call_id or ("seam-" + uuid.uuid4().hex), index)
        elif native_call_id:
            tool_use_id = native_call_id if len(calls) == 1 else "%s#%d" % (native_call_id, index)
        else:
            tool_use_id = allocate_tool_use_id(runtime_id, pairing_key(session_id, call[0], call[1]))
        remaining = None if deadline is None else deadline - time.monotonic()
        if remaining is not None and remaining <= 0:
            verdict = Verdict(False, "DashClaw did not answer in time; the tool call was cancelled.", "delegate-timeout")
        else:
            verdict = run_pretool(call if is_link else asked[index], agent_id=agent_id, tool_use_id=tool_use_id, session_id=session_id, cwd=cwd, extra=extra, timeout=remaining, workspace=workspace)
        if not verdict.allow:
            _close_unexecuted(allowed + allowed_links, agent_id=agent_id, session_id=session_id, cwd=cwd, workspace=workspace, note=SIBLING_BLOCKED, failed=True, deadline=deadline)
            if not native_call_id:
                # These ids were queued for a post hook that will never come.
                # Left queued, the next identical call that IS allowed would
                # report its outcome on one of them.
                refused = [] if is_link else [(call, tool_use_id)]
                for (name, tool_input), queued_id in allowed + refused:
                    discard_tool_use_id(runtime_id, pairing_key(session_id, name, tool_input), queued_id)
            return verdict
        (allowed_links if is_link else allowed).append((call, tool_use_id))
    # No post hook will ever name the link target, so its row is closed here.
    _close_unexecuted(
        allowed_links, agent_id=agent_id, session_id=session_id, cwd=cwd, workspace=workspace,
        note="Checked as the target of a symbolic link. The write itself is recorded under the path the agent named.", failed=False, deadline=deadline,
    )
    return Verdict(True, "")


def run_posttool(
    calls: Iterable[CanonicalCall],
    *,
    runtime_id: str,
    agent_id: str,
    tool_response: Optional[Dict[str, Any]] = None,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    native_call_id: Optional[str] = None,
    workspace: Optional[str] = None,
) -> None:
    """Report the outcome of calls that ran. Never raises, never blocks."""
    if not POSTTOOL_SCRIPT.exists():
        return
    calls = list(calls)
    native_call_id = safe_call_id(native_call_id)
    root = _existing_dir(workspace or cwd)
    for index, (tool_name, tool_input) in enumerate(calls):
        if native_call_id:
            tool_use_id: Optional[str] = native_call_id if len(calls) == 1 else "%s#%d" % (native_call_id, index)
        else:
            tool_use_id = claim_tool_use_id(runtime_id, pairing_key(session_id, tool_name, tool_input))
        if not tool_use_id:
            continue
        payload: Dict[str, Any] = {
            "tool_name": tool_name,
            "tool_input": _normalized((tool_name, tool_input))[1],
            "tool_use_id": tool_use_id,
            "tool_response": tool_response or {},
        }
        if session_id:
            payload["session_id"] = str(session_id)
        if cwd:
            payload["cwd"] = str(cwd)
        try:
            subprocess.run(
                [sys.executable, *PYTHON_FLAGS, str(POSTTOOL_SCRIPT), "--agent-id", agent_id],
                input=json.dumps(payload).encode("utf-8"),
                capture_output=True,
                env=_delegate_env(agent_id, root),
                cwd=root,
                timeout=30,
            )
        except (subprocess.TimeoutExpired, OSError, ValueError):
            pass


# ------------------------------------------------------------------- runners --

def guarded_main(body: Callable[[], int], deny: Callable[[str], int]) -> int:
    """Run an adapter's main; turn ANY unexpected failure into the native deny.

    `deny(reason)` must emit the runtime's own "cancel this call" answer and
    return the process exit code that goes with it.
    """
    try:
        return body()
    except SystemExit as exc:  # an explicit sys.exit inside body is honored
        code = exc.code
        return code if isinstance(code, int) else 1
    except BaseException as exc:  # noqa: BLE001 - fail closed on everything
        try:
            return deny("DashClaw adapter error (%s); the tool call was cancelled." % type(exc).__name__)
        except BaseException:  # noqa: BLE001
            return 2


def emit_json(obj: Any) -> None:
    sys.stdout.write(json.dumps(obj))
    sys.stdout.flush()


def emit_stderr(text: str) -> None:
    try:
        sys.stderr.write((text or "").rstrip() + "\n")
        sys.stderr.flush()
    except (OSError, ValueError):
        pass
