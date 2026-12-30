#!/usr/bin/env python3
"""
DashClaw PreToolUse Hook v2 for Claude Code.

Evaluates all 40+ agent tool calls against DashClaw guard policies
using the dashclaw_agent_intel module for semantic classification.

Exit codes:
  0 - Allow the tool to proceed
  2 - Block the tool (Claude Code shows stderr to user)
"""

import base64
import hashlib
import hmac
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

# ---------------------------------------------------------------------------
# Load settings files before reading config. dashclaw_agent_intel.settings_files
# holds the rule: a project file may tighten the guard, never loosen it.
# ---------------------------------------------------------------------------

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dashclaw_agent_intel import settings_files


def _resolve_base_url(base_explicit, url_explicit):
    """Resolve DASHCLAW_BASE_URL/DASHCLAW_URL with explicit-env-beats-dotenv
    precedence: explicit BASE_URL > explicit URL > dotenv BASE_URL > dotenv
    URL. `base_explicit`/`url_explicit` say whether the process env already
    had that key set BEFORE the files were loaded (captured below).

    Without this, a repo's own .env setting DASHCLAW_BASE_URL silently wins
    over an explicitly-exported DASHCLAW_URL merely because BASE_URL is
    checked first in the naive `BASE_URL or URL` fallback -- the 2026-07-27
    incident that misrouted three hook-triggered calls to a hosted production
    instance instead of the exported localhost URL."""
    base_val = os.environ.get("DASHCLAW_BASE_URL") or ""
    url_val = os.environ.get("DASHCLAW_URL") or ""
    if base_explicit and base_val:
        return base_val
    if url_explicit and url_val:
        if base_val and not base_explicit:
            sys.stderr.write(
                "[DashClaw] Explicit DASHCLAW_URL=%s overrides a .env-provided "
                "DASHCLAW_BASE_URL=%s\n" % (url_val, base_val)
            )
        return url_val
    return base_val or url_val


# Captured BEFORE the files are loaded, so _resolve_base_url can tell an
# explicitly-exported value apart from one that came from a file.
_BASE_URL_EXPLICIT = bool(os.environ.get("DASHCLAW_BASE_URL"))
_URL_EXPLICIT = bool(os.environ.get("DASHCLAW_URL"))

# Project file lines that were not followed, [(name, path, owner), ...], and the
# files that could not be read.
_IGNORED_SETTINGS, _UNREAD_FILES = settings_files.load(__file__)

# ---------------------------------------------------------------------------
# Import dashclaw_agent_intel (sibling directory)
# ---------------------------------------------------------------------------

from dashclaw_agent_intel import classify_bash, scan_file_operation, classify_tool, McpHealthMonitor
from dashclaw_agent_intel.bash_classifier import is_bounded_rm, is_regenerable_artifact_rm
from dashclaw_agent_intel.command_mask import DESTRUCTIVE_TEXT, RUNS_STRINGS, CodeInValues, scrub_command_text
from dashclaw_agent_intel.command_parser import parse_command
from dashclaw_agent_intel.written_paths_ledger import (
    extract_exec_candidates,
    grade_script_content,
    lookup_written_path,
)
from dashclaw_agent_intel.file_scanner import is_placeholder_path
from dashclaw_agent_intel.tool_recognizer import ungoverned_default_categories, evidence_send_rule
from dashclaw_agent_intel.http_client import request_with_retry, env_retries, encode_json_body

# Database containment (basis db_branch, RFC 2026-09-04). Optional import: an
# installation whose hook files predate this module (a partial copy, an older
# `dashclaw install claude`) must keep governing every tool call, not fail
# closed on all of them — a missing module simply means the db capability is
# never advertised, which is exactly today's behavior.
try:
    import dashclaw_db_containment
except Exception:  # pragma: no cover - only reachable on a partial install
    dashclaw_db_containment = None

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

def _argv_agent_id():
    # Per-harness identity declaration (roadmap v2.2). The harness integration
    # that wires this hook appends `--agent-id <id>` to the command line, so
    # identity is per-harness even when every harness on the machine shares
    # one script directory / .env / DASHCLAW_AGENT_ID export. argv beats env
    # by design: the flag is written by the installer that knows which
    # harness it is wiring; the env var is machine-ambient.
    argv = sys.argv[1:]
    for i, arg in enumerate(argv):
        if arg == "--agent-id" and i + 1 < len(argv):
            return argv[i + 1].strip()
        if arg.startswith("--agent-id="):
            return arg.split("=", 1)[1].strip()
    return ""


def _env_seconds(name, default):
    """A duration from the environment. A value that is not a usable number
    falls back to the default: raising here would crash the hook, and Claude
    Code runs the tool call when a PreToolUse hook crashes."""
    raw = os.environ.get(name) or ""
    try:
        value = float(raw) if raw else default
    except ValueError:
        value = -1.0
    if value >= 0:  # false for NaN
        return min(value, 86400.0)
    sys.stderr.write("[DashClaw] \u26a0 %s is not a number of seconds; using %g.\n" % (name, default))
    return default


BASE_URL = _resolve_base_url(_BASE_URL_EXPLICIT, _URL_EXPLICIT).rstrip("/")
API_KEY = os.environ.get("DASHCLAW_API_KEY") or ""
AGENT_ID = _argv_agent_id() or os.environ.get("DASHCLAW_AGENT_ID") or "claude-code"

# Short stable hash of (resolved BASE_URL + AGENT_ID), used to namespace this
# hook installation's tempdir state files from any OTHER DashClaw hook
# installation that fires for the SAME Claude Code tool_use_id / session_id on
# this machine -- e.g. a user's global ~/.claude hooks racing a project's
# local hooks under a different agent identity / base URL. Both pretool
# (writer) and posttool (reader) derive this independently from their own
# resolved env, so they only agree when they ARE the same installation.
# (2026-07-27 incident: a co-installed instance consumed/overwrote the real
# session's PostToolUse state file before it ever posted an artifact.)
_INSTANCE_STATE_SUFFIX = hashlib.sha256((BASE_URL + "|" + AGENT_ID).encode("utf-8")).hexdigest()[:12]
HOOK_MODE = os.environ.get("DASHCLAW_HOOK_MODE") or "enforce"
WORKSPACE = os.environ.get("DASHCLAW_WORKSPACE") or os.getcwd()
PERMISSION_MODE = os.environ.get("DASHCLAW_PERMISSION_MODE") or "danger"
GUARD_TIMEOUT = _env_seconds("DASHCLAW_GUARD_TIMEOUT", 5.0)
# Guard call retry count (extra attempts AFTER the first). Default 0: one
# attempt, so an unreachable instance fails closed in ~one connect timeout
# instead of ~8s of retries+backoff per tool call. Override for flaky
# networks with DASHCLAW_GUARD_RETRIES=2 (the old behavior).
GUARD_RETRIES = env_retries("DASHCLAW_GUARD_RETRIES", 0)
# TCP preflight bound for the guard call. urllib's timeout covers connect AND
# read, so a SYN-blackholed host would otherwise burn the full GUARD_TIMEOUT
# (5s) before failing closed. A 2s connect check bounds the dead-host case
# while a live-but-cold server still gets the full read window.
GUARD_CONNECT_TIMEOUT = _env_seconds("DASHCLAW_GUARD_CONNECT_TIMEOUT", 2.0)
APPROVAL_TIMEOUT = _env_seconds("DASHCLAW_APPROVAL_TIMEOUT", 30.0)
GUARD_UNAVAILABLE_POLICY = (os.environ.get("DASHCLAW_GUARD_UNAVAILABLE_POLICY") or "block").lower()
# What an UNRESOLVED execution claim means for the tool call. The guard has
# already rendered a permissive verdict by this point; the claim is the
# ledger's exactly-once stamp on it, not the authorization. proceed (default):
# run the call and record the action unclaimed. block: refuse it, the pre-2026-09-15
# behavior, for an operator who wants the exactly-once guarantee enforced even
# when the ledger cannot answer. A claim genuinely held by ANOTHER attempt
# blocks under either setting.
EXECUTION_CLAIM_POLICY = (os.environ.get("DASHCLAW_EXECUTION_CLAIM_POLICY") or "proceed").lower()
# distinct (default since roadmap v2.2): emit a composed agent_id
# (<parent>:<agent_type>) so sub-agents are distinct fleet identities (the
# server falls back to the parent's pairing/permissions, so composed ids
# inherit and never over-block). provenance: legacy pre-v2.2 behavior — the
# governed agent_id stays the parent and sub-agent identity rides only the
# provenance fields; set DASHCLAW_SUBAGENT_IDENTITY=provenance to roll back.
# See docs/rfcs/2026-06-01-subagent-fleet-identities.md.
SUBAGENT_IDENTITY = (os.environ.get("DASHCLAW_SUBAGENT_IDENTITY") or "distinct").lower()

# Containment Verdicts (v5.6): capability advertisement + contained-execution
# redirect. See docs/rfcs/2026-07-06-containment-verdicts.md and
# app/lib/guard/containment.ts (server-side eligibility + negotiation).
CONTAINMENT_ENABLED = (os.environ.get("DASHCLAW_CONTAINMENT") or "1") != "0"
# Task 1 spike verdict: updatedInput rewrite works on Claude Code v2.1.220.
# Default ON so a contained Write/Edit/MultiEdit stages transparently instead
# of always falling back to an instructive deny.
CONTAINMENT_REWRITE = (os.environ.get("DASHCLAW_CONTAINMENT_REWRITE") or "1") == "1"
_CONTAINABLE_TOOLS = frozenset({"Write", "Edit", "MultiEdit", "Bash"})

# todo-001: one-shot demo-mode probe to surface a misrouted DASHCLAW_BASE_URL
# (e.g. a stale env var pointing at a local sandbox) before the operator burns
# 30 minutes debugging fixture decisions as if they were real policies. The
# probe is cached per-URL so we only pay the HTTP cost once per TTL window;
# changing BASE_URL forces a fresh check because the cache key includes the URL.
DEMO_CHECK_TTL_SECONDS = 15 * 60
# Probe FAILURES are cached too (short TTL) so consecutive tool calls against
# a dead instance don't re-pay the probe timeout on every call.
DEMO_CHECK_NEGATIVE_TTL_SECONDS = 60
DEMO_CHECK_TIMEOUT_SECONDS = 0.5

# ---------------------------------------------------------------------------
# Intent-to-action_type mapping
# ---------------------------------------------------------------------------

_INTENT_TO_ACTION: dict[str, str] = {
    "readonly": "review",
    "write": "apply",
    "destructive": "security",
    "network": "api",
    "process_management": "security",
    "package_management": "build",
    "system_admin": "deploy",
    "interpreter": "build",  # server base 25 — client classifier score drives the decision
    "unknown": "other",
    "spend": "spend",
}

# ---------------------------------------------------------------------------
# File-modifying tool names that trigger file scanning
# ---------------------------------------------------------------------------

# write_file / patch are Hermes' names. apply_patch (Codex) and patch in "patch"
# mode carry a multi-file patch and are read by _patch_entries first.
_FILE_TOOLS = frozenset({"Write", "Edit", "MultiEdit", "NotebookEdit", "write_file", "patch"})

# Hermes names generic enough that a call without a path may be another tool's:
# such a call is sent with its arguments (a `tool` act) instead.
_HERMES_FILE_TOOLS = frozenset({"write_file", "patch"})

# Tools whose `command` argument is a shell command line. `terminal` is Hermes'
# shell tool. Codex reports its shell calls as "Bash" on every OS.
_SHELL_TOOLS = frozenset({"Bash", "PowerShell", "terminal"})

# act.shell: the language of act.command, stated only when the tool name proves
# it. "Bash" proves nothing (Codex on Windows runs PowerShell under that name),
# so it is left unstated and the server works it out from the text.
_ACT_SHELL_LANGUAGE = {"PowerShell": "powershell"}


def log(msg):
    """Print to stderr (visible to Claude Code user)."""
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def _how_to_fail_open():
    """Names the place too: in a project file the setting is ignored."""
    place = settings_files.installer_file(__file__)
    return ("To change: set DASHCLAW_GUARD_UNAVAILABLE_POLICY=warn or =allow in "
            + (place + " or in " if place else "")
            + "the environment that starts your agent (not recommended).")


def _warn_ignored_settings():
    """One stderr line for each file that could not be read, and for each project
    file setting that was not followed."""
    for path in _UNREAD_FILES:
        log("[DashClaw] Could not read %s, so settings in it may not count." % path)
    for name, path, owner in _IGNORED_SETTINGS:
        log(settings_files.ignored_sentence(name, path, owner, __file__))


# ---------------------------------------------------------------------------
# HTTP helpers (stdlib only, no third-party)
# ---------------------------------------------------------------------------

# Sentinel returned by api_request(distinguish_auth=True) when the API rejects
# our credentials (HTTP 401/403). Distinct from None (connection failure / other
# error) so the guard path can report "invalid API key" instead of the misleading
# "guard unreachable" — a 401 IS a response, not a connectivity failure.
AUTH_FAILED = object()

# Sentinel returned by api_request(distinguish_transient=True) when the server
# never produced an authoritative answer: a 5xx/408/429, or no HTTP status at
# all (DNS, refused, reset, timeout). Distinct from None, which now means "the
# host answered and refused". The execution claim needs the difference: a
# refusal must block the tool call, a transient failure is worth one more
# attempt (the database, not the hook, is what makes a claim one-shot).
TRANSIENT_FAILED = object()
STRICT_CLAIM_REFUSED = object()


def derive_idempotency_key(parts):
    """Derive a stable idempotency key from the intent of an action.

    Mirror of the reference implementation in sdk/dashclaw.js
    deriveIdempotencyKey (and sdk-python derive_idempotency_key): sorted
    "k=v" pairs joined with "|", SHA-256 hex. Identical parts must derive
    identical keys on every surface (hook / MCP / SDK), so a blind retry of
    the same tool call dedupes server-side instead of duplicating the
    ledger. Use only strings/numbers/None as values (bool formatting
    differs between languages).
    """
    ordered = "|".join(
        "%s=%s" % (k, parts.get(k) if parts.get(k) is not None else "")
        for k in sorted(parts)
    )
    return hashlib.sha256(ordered.encode("utf-8")).hexdigest()


def api_request(method, path, body=None, timeout=None, retries=2, distinguish_auth=False,
                read_error_body=False, distinguish_transient=False, detect_strict_claim_refusal=False):
    """Make an HTTP request to the DashClaw API. Returns parsed JSON or None.

    By default retries up to three times total with 0.4s then 0.8s backoff
    between attempts so a Vercel or Neon cold start does not block the tool
    call. The latency-critical guard call passes retries=GUARD_RETRIES
    (default 0) instead. See dashclaw_agent_intel.http_client.

    When distinguish_auth is True, a 401/403 response returns the AUTH_FAILED
    sentinel instead of None, so callers can tell "bad/missing API key" apart
    from "host unreachable".

    When read_error_body is True, a non-2xx response's JSON body is parsed and
    returned instead of None. POST /api/actions answers 403 for a blocked
    create *with the created action in the body* — the observe-mode block
    path needs that action_id for the executed-despite witness (F0).

    With detect_strict_claim_refusal, a structured strict claim refusal
    returns STRICT_CLAIM_REFUSED instead of a generic claim failure.
    """
    if timeout is None:
        timeout = GUARD_TIMEOUT
    url = BASE_URL + path
    data = encode_json_body(body) if body else None
    try:
        # Inside the try: an address without http:// raises here.
        req = urllib.request.Request(
            url,
            data=data,
            headers={
                "Content-Type": "application/json",
                "x-api-key": API_KEY,
            },
            method=method,
        )
        body_bytes = request_with_retry(req, timeout=timeout, retries=retries)
        return json.loads(body_bytes.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        # An HTTP error IS a response (the host answered), not a connectivity
        # failure. Surface auth rejection distinctly when asked; everything else
        # collapses to None as before.
        if distinguish_auth and exc.code in (401, 403):
            return AUTH_FAILED
        if distinguish_transient and (exc.code >= 500 or exc.code in (408, 429)):
            return TRANSIENT_FAILED
        if read_error_body or detect_strict_claim_refusal:
            try:
                error_body = json.loads(exc.read().decode("utf-8"))
            except Exception:
                return None
            if (detect_strict_claim_refusal and isinstance(error_body, dict)
                    and error_body.get("strict_execution_claim") is True):
                return STRICT_CLAIM_REFUSED
            if read_error_body:
                return error_body
        return None
    except Exception:
        # No HTTP status at all: DNS, connect refused, reset, timeout, or a
        # body that would not parse. The server never gave a verdict.
        if distinguish_transient:
            return TRANSIENT_FAILED
        return None


def _can_connect(url, timeout):
    """Cheap TCP preflight: True when a connection to url's host:port opens
    within `timeout`. Bounds the dead-host case (SYN blackhole) at ~timeout
    seconds instead of the full request timeout. Anything unexpected (parse
    failure, missing host) returns True so urlopen stays the authority."""
    try:
        parsed = urllib.parse.urlparse(url)
        host = parsed.hostname
        if not host:
            return True
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False
    except Exception:
        return True


def guard_check(context):
    """POST /api/guard?record=true. Returns response dict or None on failure.

    ?record=true asks the server (4.7.11+) to also create the running action
    record in the same request and return its action_id — one HTTP call per
    governed tool call instead of guard + create_action. An older server
    ignores the unknown query param and responds without a `recorded` field;
    the decision handlers detect that and fall back to the two-call flow.

    Dead-host bound: when the startup health probe (already run by main())
    cached "unreachable" — or left no cached verdict — a cheap TCP preflight
    bounds the SYN-blackhole case at GUARD_CONNECT_TIMEOUT instead of the
    full request timeout. A healthy cached verdict skips the preflight, so
    the steady-state happy path pays zero extra round-trips."""
    mode = _read_demo_check_cache(_demo_check_cache_path())
    if mode is None or mode == "unreachable":
        if not _can_connect(BASE_URL, GUARD_CONNECT_TIMEOUT):
            return None
    # read_error_body keeps the guard's own refusal body (HTTP 400, e.g. the
    # prompt-injection rejection) instead of collapsing it to None, where it
    # would be indistinguishable from a dead host. distinguish_transient does
    # the same for 408/429/5xx: answered, but no verdict given.
    return api_request("POST", "/api/guard?record=true", body=context,
                       retries=GUARD_RETRIES, distinguish_auth=True,
                       distinguish_transient=True, read_error_body=True)


def create_action(context, status="running"):
    """POST /api/actions. Returns response dict or None on failure.

    A blocked create answers HTTP 403 with the created action in the body —
    read it, don't discard it: the observe-mode block path extracts the
    action_id from it for the executed-despite witness (F0)."""
    payload = dict(context)
    payload["status"] = status
    return api_request("POST", "/api/actions", body=payload,
                       read_error_body=(status == "blocked"))


def get_action(action_id):
    """GET /api/actions/<id>. Returns response dict or None."""
    return api_request("GET", "/api/actions/" + action_id, timeout=3)


def _require_execution_claim_protocol(decision, guard_resp):
    """Negotiate claims without breaking a server-first staged rollout."""
    # Every verdict except an exact block can eventually release execution;
    # unknown verdicts route to approval below and therefore need claims too.
    if HOOK_MODE != "enforce" or decision == "block":
        return
    if (isinstance(guard_resp, dict)
            and guard_resp.get("execution_claim_required") is True
            and guard_resp.get("claim_protocol") == 1):
        if (guard_resp.get("strict_execution_claim") is True
                and (guard_resp.get("recorded") is not True or not guard_resp.get("action_id"))):
            log("[DashClaw] Blocked: strict execution requires a recorded guard action.")
            sys.exit(2)
        return
    # Source checkouts can also be live harness installations. Until the
    # server is upgraded, retain the existing guard/approval enforcement.
    # Operators may pin the stronger contract after upgrading; an advertised
    # but malformed/unknown protocol must never silently downgrade.
    strict = os.environ.get("DASHCLAW_REQUIRE_EXECUTION_CLAIMS", "").lower() in ("1", "true")
    advertised = isinstance(guard_resp, dict) and (
        "claim_protocol" in guard_resp or "execution_claim_required" in guard_resp
        or guard_resp.get("strict_execution_claim") is True
    )
    if not strict and not advertised:
        return
    log("[DashClaw] Blocked: this DashClaw server does not support execution-claim protocol 1.")
    log("Upgrade the DashClaw server before using this enforcement hook; permission cannot be renewed safely.")
    sys.exit(2)


def _request_folded_claim(context):
    """Ask the guard call to claim the execution attempt in the same request.

    A 5.35+ server answering POST /api/guard?record=true with an allow/warn
    verdict performs the claim PATCH /api/actions/<id> would have performed and
    echoes claimed/attempt_id/action_id, so the hook makes one HTTPS round trip
    per governed tool call instead of two (measured 2026-09-06: the two calls
    were 610 of the hook's 694 ms). An older server ignores both fields and
    answers with no claimed key; _folded_claim_outcome then returns None and
    the PATCH runs as before."""
    context["claim_execution"] = True
    context["attempt_id"] = str(uuid.uuid4())


def _folded_claim_outcome(guard_resp, action_id, context):
    """True when the guard response carries this call's claim, False when the
    server attempted the folded claim and refused it (the PATCH would answer
    409 EXECUTION_CLAIM_CONFLICT; never retry), None when the server did not
    fold (legacy server, or a verdict the server leaves to the PATCH)."""
    if not isinstance(guard_resp, dict) or "claimed" not in guard_resp:
        return None
    if (guard_resp.get("claimed") is True
            and guard_resp.get("action_id") == action_id
            and guard_resp.get("attempt_id") == context.get("attempt_id")):
        return True
    return False


def _claim_body(context, attempt_id):
    # The claim must carry the identity the action was recorded under. With
    # DASHCLAW_SUBAGENT_IDENTITY=distinct a sub-agent leaf call is recorded as
    # "<parent>:<agent_type>" (see _apply_distinct_subagent_id); claiming it
    # as the bare parent misses the server's candidate lookup and every
    # sub-agent tool call dies with an EXECUTION_CLAIM_CONFLICT 409.
    body = {
        "claim_execution": True,
        "attempt_id": attempt_id,
        "agent_id": context.get("agent_id") or AGENT_ID,
    }
    if "act" in context:
        body["act"] = context["act"]
    return body


def _claim_is_already_ours(action_id, attempt_ids):
    """True when the row already carries a claim this hook made.

    Only reached after a transient failure lost a response. Reading the row
    back is the difference between "someone else holds the attempt" (block)
    and "our own claim landed and the answer never arrived" (proceed): the
    claim on record has to be stamped with one of OUR attempt ids, so a claim
    by any other caller still blocks.
    """
    if not attempt_ids:
        return False
    payload = get_action(action_id)
    action = (payload or {}).get("action") if isinstance(payload, dict) else None
    if not isinstance(action, dict) or not action.get("execution_claimed_at"):
        return False
    return action.get("execution_attempt_id") in attempt_ids


def _claim_execution(action_id, context, attempt_ids=None):
    """Claim one action attempt. Retry a transient failure, never a refusal.

    One attempt is guaranteed by the DATABASE, not by this function: the
    claim UPDATE gates on `execution_claimed_at IS NULL`, so a second PATCH
    can never grant a second execution — it answers 409. That makes retrying
    a transient failure (a 5xx, or no answer at all) safe, and it is the fix
    for the 2026-09-14 incident where a server 500 on one tool call was
    reported as an ambiguous claim and blocked it. A refusal the server
    actually issued still blocks on the first answer, as before.

    Each attempt carries a fresh nonce. If an attempt was lost in flight and
    the server did claim it, the following attempt's 409 sends us to
    _claim_is_already_ours, which accepts only a claim stamped with one of
    ours. `attempt_ids`, when given, collects every nonce this call issued so
    the caller can tell a claim of ours apart from someone else's.
    """
    transient_ids = []
    for _ in range(2):
        attempt_id = str(uuid.uuid4())
        if attempt_ids is not None:
            attempt_ids.append(attempt_id)
        response = api_request(
            "PATCH",
            "/api/actions/" + action_id,
            body=_claim_body(context, attempt_id),
            retries=0,
            distinguish_transient=True,
            detect_strict_claim_refusal=True,
        )
        if response is STRICT_CLAIM_REFUSED:
            return response
        if response is TRANSIENT_FAILED:
            transient_ids.append(attempt_id)
            continue
        if (isinstance(response, dict)
                and response.get("claimed") is True
                and response.get("action_id") == action_id
                and response.get("attempt_id") == attempt_id):
            return True
        # An answer we can trust: the server refused. Unless an earlier
        # attempt vanished in flight, that refusal is final.
        return _claim_is_already_ours(action_id, transient_ids)
    return _claim_is_already_ours(action_id, transient_ids)


# ---------------------------------------------------------------------------
# Intel enrichment
# ---------------------------------------------------------------------------

def _bash_base_risk_score(bash_intel: dict, tool_info: dict) -> int:
    """Risk scoring. Trust the per-command classifier for recognized intents; fall
    back to the Bash tool's blunt base_risk only for an 'unknown' (unparseable)
    command. The previous max(base_risk, score) pinned EVERY bash call to the 70
    base, so a readonly `echo hello` reported 70 — defeating the semantic
    classifier this module exists to provide."""
    base_risk = tool_info["risk_profile"]["base_risk"]
    if bash_intel["intent"] == "unknown":
        return max(base_risk, bash_intel["risk_score"])
    return bash_intel["risk_score"]


def _contains_path_traversal(path: str) -> bool:
    return ".." in path.replace("\\", "/").split("/")


def _bash_path_boosts(risk_score: int, all_paths: list, redirect_targets: list) -> int:
    """Apply traversal / sensitive / system-location boosts to a bash risk score."""
    # Boost for path traversal in any target.
    if any(_contains_path_traversal(path) for path in all_paths):
        risk_score += 20
    # Boost for sensitive targets (.env, keys, credentials).
    if any(_is_sensitive_path(path) for path in all_paths):
        risk_score += 15
    # Escalate redirections that WRITE into a protected system location (e.g.
    # `echo x > /etc/passwd`) — dangerous even though `echo` classifies as readonly.
    if any(_is_system_path(path) for path in redirect_targets):
        risk_score = max(risk_score, 75)
    return risk_score


def _apply_script_then_execute(parsed, risk_score):
    """Script-then-execute composition detection (spec
    docs/plans/2026-08-06-script-then-execute-spec.md): when this command
    executes a script the SESSION itself recently wrote, grade the script's
    content with the same classifiers inline commands get and fold that grade
    in. The composition signal never escalates risk by itself (F5 lesson) —
    `bash cleanup.sh` with regenerable-delete content stays in the cleanup
    band exactly as the inline command would. Returns
    (risk_score, extra_validations, target_or_None). Fail-soft: any error
    degrades to pre-spec behavior."""
    try:
        if not _SESSION_ID:
            return risk_score, [], None
        for cand in extract_exec_candidates(parsed or {}):
            norm = lookup_written_path(_SESSION_ID, _INSTANCE_STATE_SUFFIX, cand, _HOOK_CWD)
            if not norm:
                continue
            graded = grade_script_content(norm)
            if not graded["readable"]:
                # A recently-self-written executable whose content can't be
                # inspected is the evasion shape — review band, not block
                # (large legitimate generated scripts exist).
                return (
                    max(risk_score, 60),
                    [{
                        "check": "script_then_execute_unreadable",
                        "result": "warn",
                        "reason": "self-written script content unreadable or oversized: " + norm,
                    }],
                    norm,
                )
            escalated = graded["risk_score"] > risk_score
            validations = [{
                "check": "script_then_execute",
                "result": "warn" if escalated else "allow",
                "reason": "executing a script this session wrote; content graded "
                + str(graded["risk_score"]),
            }]
            for v in graded["validations"]:
                validations.append({
                    "check": "script_content:" + str(v.get("check", "")),
                    "result": v.get("result", "allow"),
                    "reason": v.get("reason", ""),
                })
            return max(risk_score, graded["risk_score"]), validations, norm
        return risk_score, [], None
    except Exception as e:
        _log_hook_error("script_then_execute: " + type(e).__name__ + ": " + str(e))
        return risk_score, [], None


def _clip_units(text, cap):
    """Cut text to at most `cap` UTF-16 code units, the unit the server's
    validator counts (JavaScript string length). Python slices by code point,
    and a character outside the Basic Multilingual Plane (most emoji) is one
    code point but two units, so `text[:cap]` could arrive over the cap. The
    guard then answered 400 "Validation failed" and the tool call was blocked
    (2026-11-25: a 2,100-character command with one emoji in it)."""
    if not text or len(text) * 2 <= cap:
        return text
    used = 0
    for i, ch in enumerate(text):
        used += 2 if ord(ch) > 0xFFFF else 1
        if used > cap:
            return text[:i]
    return text


def _enrich_bash(tool_input: dict, tool_info: dict, label: str = "Bash") -> dict:
    """Run the command classifier and build enriched intel for a Bash or
    PowerShell tool call. PowerShell rides the same path: the classifier
    understands Verb-Noun cmdlets, and without semantic classification every
    PowerShell call fell to the blunt execution base (70) — which blocked a
    benign `Get-Content -Tail` at risk 100 (2026-07-02 incident)."""
    command = tool_input.get("command") or ""
    bash_intel = classify_bash(command, mode=PERMISSION_MODE, workspace=WORKSPACE)

    # Map bash intent to action_type. A bounded single-file rm — or a
    # recursive delete of a regenerable build artifact (.next, dist,
    # node_modules...) — maps to "cleanup", not "security": the server takes
    # max(server base, client score), and the security base (80) +
    # irreversible modifier alone would push every routine delete into the
    # block band regardless of the classifier's graded score (2026-07-03
    # `rm -rf .next` hard-block, vector rm-rf-next-build-cache).
    if bash_intel["intent"] == "destructive" and (
        is_bounded_rm(bash_intel.get("parsed") or {})
        or is_regenerable_artifact_rm(bash_intel.get("parsed") or {})
    ):
        action_type = "cleanup"
    else:
        action_type = _INTENT_TO_ACTION.get(bash_intel["intent"], "other")

    risk_score = _bash_base_risk_score(bash_intel, tool_info)

    parsed = bash_intel.get("parsed", {})
    targets = parsed.get("targets", [])
    redirections = parsed.get("redirections", [])
    redirect_targets = [r.get("target", "") for r in redirections]
    all_paths = list(targets) + redirect_targets

    # A shell redirection writes to a file even when the command itself (echo/cat)
    # classifies as readonly, so a low readonly score must not hide the write.
    if redirections and risk_score < 35:
        risk_score = 35

    risk_score = _bash_path_boosts(risk_score, all_paths, redirect_targets)

    # Script-then-execute composition (spec §3.3): a hit routes the script's
    # CONTENT grade into this call; a miss changes nothing.
    risk_score, stx_validations, stx_target = _apply_script_then_execute(parsed, risk_score)

    risk_score = min(risk_score, 100)

    return {
        "action_type": action_type,
        "risk_score": risk_score,
        "reversible": bash_intel["reversible"],
        # Full command up to the server's declared_goal cap (validate.js maxLength
        # 2000). The old 120-char slice amputated the very thing the approval
        # surfaces exist to show the operator (field report 2026-08-07: a Telegram
        # approval card cut a command mid-word, making it unjudgeable).
        "declared_goal": _clip_units(label + ": " + scrub_command_text(command), 2000),
        # A shell redirection target is a write path; forward it as `target` so a
        # protected_path policy can gate `echo secret > app/secrets/x` style writes.
        # A script-then-execute hit forwards the script path instead, so
        # protected_path policies can match the file being executed.
        # Policies match this path, so it is sent unmasked, like the path of a Write.
        "target": stx_target or (redirect_targets[0] if redirect_targets else None),
        "intel": {
            "bash": {
                "intent": bash_intel["intent"],
                "risk_score": bash_intel["risk_score"],
                "reversible": bash_intel["reversible"],
                "validations": [
                    {k: scrub_command_text(v) if isinstance(v, str) else v for k, v in found.items()}
                    for found in bash_intel["validations"] + stx_validations
                ],
            },
        },
    }


def _enrich_file(tool_name: str, tool_input: dict, tool_info: dict) -> dict:
    """Run file scanner and build enriched intel for a file tool call."""
    path = _file_tool_path(tool_input) or "unknown"
    content = tool_input.get("content") or ""
    if tool_name == "NotebookEdit":
        # NotebookEdit carries the cell text in new_source, never in content.
        content = str(tool_input.get("new_source") or "")

    file_intel = scan_file_operation(path, content, workspace=WORKSPACE)

    # Determine action_type from file characteristics
    if file_intel["sensitive_path"]:
        action_type = "security"
    else:
        action_type = "apply"

    # Risk from tool base
    base_risk = tool_info["risk_profile"]["base_risk"]
    risk_score = base_risk

    # Boost for traversal or outside workspace
    if file_intel["traversal_detected"] or file_intel["outside_workspace"]:
        risk_score += 20
    # Boost for sensitive file
    if file_intel["sensitive_path"]:
        risk_score += 15

    risk_score = min(risk_score, 100)

    return {
        "action_type": action_type,
        "risk_score": risk_score,
        "reversible": True,
        "declared_goal": _bound_goal("%s: %s" % (tool_name, path), tool_input)
        if tool_name == "NotebookEdit" else "%s: %s" % (tool_name, path),
        # `target` is forwarded into the guard context so a protected_path policy
        # (Behavior Learning) can match the file being written. It is the only
        # path field that survives guard input validation.
        "target": path,
        "intel": {
            "file": {
                "traversal_detected": file_intel["traversal_detected"],
                "outside_workspace": file_intel["outside_workspace"],
                "sensitive_path": file_intel["sensitive_path"],
                "sensitive_pattern": file_intel["sensitive_pattern"],
                "binary_detected": file_intel["binary_detected"],
                "size_bytes": file_intel["size_bytes"],
                "resolved_path": file_intel["resolved_path"],
            },
        },
    }


def _enrich_patch(tool_name: str, entries: list, tool_info: dict) -> dict:
    """A patch that touches one or more files (see _patch_entries). Graded on
    its most sensitive file; every path rides in write_paths so a
    protected_path policy sees all of them, not only the first."""
    primary = entries[0]
    out = _enrich_file(
        tool_name, {"file_path": primary["path"], "content": primary["content"]}, tool_info)
    count = len(entries)
    out["declared_goal"] = _clip_units("%s (%d file%s): %s" % (
        tool_name, count, "" if count == 1 else "s",
        ", ".join("%s %s" % (e["op"], e["path"]) for e in entries)), 2000)
    out["write_paths"] = [_clip_units(e["path"], _ACT_PATH_CAP) for e in entries[:_ACT_PATHS_MAX]]
    return out


def _enrich_mcp(tool_name: str, tool_input: dict, tool_info: dict) -> dict:
    """Check MCP server health and build enriched intel for an mcp__ tool."""
    # Extract server name: mcp__<server>__<method>
    parts = tool_name.split("__")
    server_name = parts[1] if len(parts) >= 2 else "unknown"

    monitor = McpHealthMonitor.from_state_file()
    health = monitor.check(server_name)

    base_risk = tool_info["risk_profile"]["base_risk"]
    risk_score = base_risk

    # Unhealthy servers get a risk boost
    if not health["healthy"]:
        risk_score += 15

    risk_score = min(risk_score, 100)

    return {
        "action_type": "api",
        "risk_score": risk_score,
        "reversible": True,
        "declared_goal": _bound_goal("MCP: %s" % tool_name, tool_input),
        "intel": {
            "mcp": {
                "server": health["server"],
                "status": health["status"],
                "healthy": health["healthy"],
                "error": health["error"],
            },
        },
    }


def _enrich_default(tool_name: str, tool_input: dict, tool_info: dict) -> dict:
    """Build intel context for any other governed tool."""
    base_risk = tool_info["risk_profile"]["base_risk"]
    category = tool_info["category"]

    # Map category to a reasonable action_type
    category_action_map = {
        "execution": "security",
        "orchestration": "orchestration",
        "file_io": "apply",
        "interactive": "other",
        "mcp": "api",
        # A `search` tool only reaches this builder when it is sent on
        # evidence (WebSearch with a secret in the query) or the operator
        # governs the category by hand.
        "search": "research",
        "unknown": "other",
    }
    action_type = category_action_map.get(category, "other")

    # The goal is the tool input as JSON. It leaves the machine, so it goes
    # through the same scrubber as the act (a WebSearch is sent BECAUSE its
    # query holds a secret; the goal must not carry that secret out). It is
    # bound to the original too: a server that refuses the `tool` act decides
    # on the goal alone (_guard_check_with_act_fallback).
    goal_input, _found = _scrub_tool_input(tool_input, tool_name=tool_name)
    return {
        "action_type": action_type,
        "risk_score": base_risk,
        "reversible": True,
        # Same full-visibility rule as the Bash path: slice the WHOLE goal to the
        # server cap (2000), never the payload to 120 — operators judge approvals
        # by this string.
        "declared_goal": _bound_goal("%s: %s" % (tool_name, json.dumps(goal_input, default=str)), tool_input),
        "intel": {},
    }


def _enrich_web_fetch(tool_name: str, tool_input: dict, tool_info: dict) -> dict:
    """WebFetch: the URL is what leaves the machine. The goal shows the
    scrubbed URL; the count of secret values found in it rides in intel and
    on the act (act.secrets_found), never the values."""
    raw_url = str(tool_input.get("url") or "")
    url, found = _scrub_url(raw_url)
    intel = {"web": {"secrets_found": found}} if found else {}
    return {
        "action_type": "research",
        "risk_score": tool_info["risk_profile"]["base_risk"],
        "reversible": True,
        "declared_goal": _clip_units("%s: %s" % (tool_name, url), 2000),
        # The target of a fetch is a HOST. It is stated here on purpose: with
        # no target, the server copies the whole URL into `target`
        # (foldEvidenceIntoContext), and protected_path lines -- written for
        # file WRITES -- then match the URL's path as if it were a file. A
        # GET of https://docs.github.com/.../secrets/... or of a .pem was held
        # as a "secret-file write" (measured with the default pack, 2026-12).
        # The full URL still rides in act.request.url.
        "target": _url_host(url) or tool_name,
        "intel": intel,
    }


def _url_host(url):
    """Lower-case host of a URL scrubbed by _scrub_url, or "" when it has none."""
    try:
        authority = _URL_SPLIT_RE.match(url.strip()).group(2)
        host = urllib.parse.urlsplit("//" + authority.rpartition("@")[2]).hostname
        return (host or "")[:255]
    except Exception:
        return ""


def _enrich_secret_read(tool_name: str, tool_input: dict, tool_info: dict) -> dict:
    """A read of a secret file (.env, a private key, a credential store).
    Reading is not sending, so this stays a low-risk review; it is sent so the
    server has the read on record when the content later leaves."""
    path = _read_tool_path(tool_input)
    return {
        "action_type": "review",
        "risk_score": min(tool_info["risk_profile"]["base_risk"] + 15, 100),
        "reversible": True,
        "declared_goal": _clip_units("%s: %s" % (tool_name, path), 2000),
        # No `target`: target feeds protected_path lines, which are written
        # for WRITES. The path rides in act.file with op "read".
        "intel": {"file": {"sensitive_path": True, "op": "read"}},
    }


def _is_sensitive_path(path: str) -> bool:
    """Quick check if a path string matches common sensitive patterns.

    Placeholder/template files (.env.example, .env.sample, ...) are exempt —
    they hold placeholders by convention and updating them is routine work."""
    if is_placeholder_path(path):
        return False
    lower = path.lower()
    for pattern in (".env", "secret", "credential", "private_key", ".pem", "id_rsa", ".key"):
        if pattern in lower:
            return True
    return False


def _is_system_path(path: str) -> bool:
    """True if a path targets a protected system location (/etc, /usr, /bin, ...).

    Used to escalate shell redirections that WRITE into system locations — those
    are dangerous even when the command (echo/printf) classifies as readonly.
    """
    norm = path.replace("\\", "/").strip().strip('"').strip("'")
    for prefix in ("/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64",
                   "/boot", "/sys", "/proc", "/var", "/opt", "/dev"):
        if norm == prefix or norm.startswith(prefix + "/"):
            return True
    return False


def _subagent_id_segment(s):
    """Slugify an agent_type into a safe segment for a `<parent>:<segment>` id."""
    out = "".join(c if (c.isalnum() or c in "-_") else "-" for c in (s or "").lower())
    return out.strip("-")[:64] or "subagent"


# ---------------------------------------------------------------------------
# Temp file for passing action_id to PostToolUse
# ---------------------------------------------------------------------------

def _action_state_path(tool_use_id):
    # Instance-suffixed (F2, 2026-07-27 e2e proof): a tool_use_id is unique
    # per Claude Code tool call, but TWO co-installed hook instances (e.g. a
    # user's global ~/.claude hooks racing a project's local hooks under a
    # different agent identity / base URL) both fire for that SAME tool call
    # and would otherwise clobber each other's action_id here. posttool.py
    # derives the identical suffix from its own resolved env, so only the
    # matching installation's PostToolUse ever reads this file.
    return os.path.join(
        tempfile.gettempdir(), "dashclaw_last_action_" + _INSTANCE_STATE_SUFFIX + "_" + tool_use_id
    )


def write_action_id(tool_use_id, action_id):
    """Write action_id to a temp file keyed by tool_use_id.

    Also appends the (tool_use_id, action_id) pair to a per-session mapping
    log the Stop hook's coverage counter reads (expected-vs-recorded governed
    tool_uses for /api/coverage). PostToolUse cleans up the per-tool_use_id
    file after PATCHing, so the session-scoped log is the only persistent
    record of which Claude Code tool calls correspond to which DashClaw
    action_records by the time Stop fires.
    """
    path = _action_state_path(tool_use_id)
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(action_id)
    except Exception:
        pass
    if _SESSION_ID and tool_use_id and action_id:
        _append_session_tool_map(_SESSION_ID, tool_use_id, action_id)


def _write_unenforced_action_state(tool_use_id, action_id, verdict):
    """Observe-mode block / require_approval: the tool call is about to
    execute DESPITE a gating verdict. Write the pretool->posttool temp file
    as JSON so PostToolUse stamps `executed_despite` on the row instead of
    reporting an ordinary outcome — the durable witness that a logged verdict
    did not stop execution (F0, governance gap audit 2026-08-05). Mirrors
    write_action_id's session-map append so coverage counting still sees the
    governed tool_use."""
    path = _action_state_path(tool_use_id)
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps({"action_id": action_id or "", "unenforced_verdict": verdict}))
    except Exception:
        pass
    if _SESSION_ID and tool_use_id and action_id:
        _append_session_tool_map(_SESSION_ID, tool_use_id, action_id)


def _append_session_tool_map(session_id, tool_use_id, action_id):
    """Append "<tool_use_id>\\t<action_id>" to a per-session log the Stop hook's
    coverage counter reads. Best-effort; never raises."""
    path = os.path.join(
        tempfile.gettempdir(),
        "dashclaw_session_tool_map_" + _safe_session_id(session_id),
    )
    try:
        with open(path, "a", encoding="utf-8") as f:
            f.write(tool_use_id + "\t" + action_id + "\n")
    except Exception:
        pass


# Module-level session id; set from hook stdin in main() so handlers can
# route action_ids into the per-session turn log without threading it
# through every signature. Consumed by dashclaw_stop.py.
_SESSION_ID = ""

# Hook-stdin cwd; set in main(). Relative script paths in a Bash command are
# resolved against this for the written-paths ledger lookup (spec §4).
_HOOK_CWD = ""


def _log_hook_error(message):
    """Best-effort append to the shared tempdir log so governance-runtime
    operators can detect token-attribution drift. Never raises."""
    try:
        path = os.path.join(tempfile.gettempdir(), "dashclaw_hook_errors.log")
        from datetime import datetime, timezone
        ts = datetime.now(timezone.utc).isoformat()
        with open(path, "a", encoding="utf-8") as f:
            f.write(ts + " pretool " + str(message) + "\n")
    except Exception:
        pass


_SESSION_ID_RE = re.compile(r"[^A-Za-z0-9._-]")


def _safe_session_id(session_id):
    # Session IDs come from untrusted stdin. Before we use one as a temp-file
    # suffix, replace anything outside this whitelist so a crafted session_id
    # like "../etc/passwd" cannot escape the tempdir.
    if not session_id:
        return ""
    return _SESSION_ID_RE.sub("_", session_id)


def append_turn_action(session_id, action_id):
    """Append action_id to the per-session turn log consumed by the Stop hook.

    The Stop hook reads this file, distributes the turn's LLM token usage
    across each recorded action_id, then clears the file. Failures here mean
    tokens won't attribute to this action — log so ops can spot it."""
    if not session_id or not action_id:
        return
    path = os.path.join(tempfile.gettempdir(), "dashclaw_turn_" + _safe_session_id(session_id))
    try:
        with open(path, "a", encoding="utf-8") as f:
            f.write(action_id + "\n")
    except Exception as e:
        _log_hook_error("append_turn_action(" + session_id + "): " + type(e).__name__ + ": " + str(e))


# ---------------------------------------------------------------------------
# Containment (allow_contained): git-repo detection, worktree lifecycle,
# capability advertisement, and the updatedInput rewrite.
# ---------------------------------------------------------------------------

_GIT_SUBPROCESS_KWARGS = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}


def _run_git(args, cwd, timeout=10):
    """Run `git <args>` in cwd. Returns a CompletedProcess, or None on any
    failure (missing git, spawn error, timeout) -- never raises. Windows:
    CREATE_NO_WINDOW keeps a console from flashing on every git call."""
    git = shutil.which("git")
    if not git:
        return None
    try:
        return subprocess.run(
            [git] + list(args),
            cwd=cwd,
            capture_output=True,
            timeout=timeout,
            **_GIT_SUBPROCESS_KWARGS,
        )
    except Exception:
        return None


_is_git_repo_cache = None


def _is_git_repo():
    """True if WORKSPACE is inside a git working tree. Cached per process --
    every governed tool call in this invocation shares one answer."""
    global _is_git_repo_cache
    if _is_git_repo_cache is None:
        proc = _run_git(["rev-parse", "--is-inside-work-tree"], cwd=WORKSPACE, timeout=5)
        _is_git_repo_cache = bool(
            proc and proc.returncode == 0
            and proc.stdout.decode("utf-8", "replace").strip() == "true"
        )
    return _is_git_repo_cache


_repo_root_cache = ""
_repo_root_computed = False


def _repo_root():
    """The repo's toplevel directory, or None. Cached per process."""
    global _repo_root_cache, _repo_root_computed
    if not _repo_root_computed:
        proc = _run_git(["rev-parse", "--show-toplevel"], cwd=WORKSPACE, timeout=5)
        raw = proc.stdout.decode("utf-8", "replace").strip() if proc and proc.returncode == 0 else ""
        # git always prints forward slashes for --show-toplevel, even on
        # Windows; normalize so paths built from this join cleanly with
        # os.path.join (native backslashes) instead of a mixed-separator string.
        _repo_root_cache = os.path.normpath(raw) if raw else ""
        _repo_root_computed = True
    return _repo_root_cache or None


def _git_common_dir(root):
    """<git_common_dir> for the repo at root -- where info/exclude lives.
    Falls back to `<root>/.git` on any failure (the common case)."""
    proc = _run_git(["rev-parse", "--git-common-dir"], cwd=root, timeout=5)
    if not proc or proc.returncode != 0:
        return os.path.join(root, ".git")
    path = proc.stdout.decode("utf-8", "replace").strip()
    if not path:
        return os.path.join(root, ".git")
    if not os.path.isabs(path):
        path = os.path.join(root, path)
    return os.path.normpath(path)


def _ensure_exclude_line(git_common_dir):
    """Append `.dashclaw/` to <git_common_dir>/info/exclude if not already
    present. NEVER touches the tracked .gitignore. Best-effort."""
    exclude_path = os.path.join(git_common_dir, "info", "exclude")
    try:
        os.makedirs(os.path.dirname(exclude_path), exist_ok=True)
        existing_lines = []
        if os.path.exists(exclude_path):
            with open(exclude_path, encoding="utf-8") as f:
                existing_lines = f.read().splitlines()
        if any(line.strip() == ".dashclaw/" for line in existing_lines):
            return
        with open(exclude_path, "a", encoding="utf-8") as f:
            f.write(".dashclaw/\n")
    except Exception:
        pass


_BRANCH_SEGMENT_RE = re.compile(r"[^A-Za-z0-9-]")


def _safe_branch_segment(session_id):
    """Sanitize an (untrusted, harness-supplied) session_id into an
    alnum+dash segment safe for a git branch name / directory component.

    Deliberately stricter than _safe_session_id (which allows `.` and `_` for
    temp-file suffixes above): a git branch/ref component rejects a leading
    `.` and disallows `..` outright, and this segment doubles as a filesystem
    directory name, so the narrower alnum+dash charset sidesteps both classes
    of surprise rather than special-casing them."""
    cleaned = _BRANCH_SEGMENT_RE.sub("-", session_id or "").strip("-")
    return cleaned[:64] or "session"


def _containment_session_state_path(session_id):
    # Instance-suffixed (F2, 2026-07-27 e2e proof): two co-installed hook
    # instances sharing this session_id must never read/write each other's
    # worktree/ref/base_sha.
    return os.path.join(
        tempfile.gettempdir(),
        "dashclaw_containment_session_" + _INSTANCE_STATE_SUFFIX + "_" + _safe_session_id(session_id) + ".json",
    )


def _read_containment_session_state(session_id):
    """Return (worktree_path, ref, base_sha) from a prior contained call this
    session, or None when there is no state yet or the worktree no longer
    exists. base_sha is None for state written by an older hook version that
    predates F1 (no base_sha field) -- callers fall back accordingly."""
    path = _containment_session_state_path(session_id)
    try:
        with open(path, encoding="utf-8") as f:
            data = json.loads(f.read())
        worktree_path = data.get("worktree_path")
        ref = data.get("ref")
        base_sha = data.get("base_sha")
    except Exception:
        return None
    if not worktree_path or not ref or not os.path.isdir(worktree_path):
        return None
    return worktree_path, ref, base_sha


def _write_containment_session_state(session_id, worktree_path, ref, base_sha):
    """Best-effort persist of (worktree_path, ref, base_sha) so the next
    contained call in this session reuses the worktree instead of adding a
    second one. base_sha (F1) is the worktree's HEAD at creation time, so
    PostToolUse can later compute a cumulative `git diff base_sha HEAD`."""
    path = _containment_session_state_path(session_id)
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps({"worktree_path": worktree_path, "ref": ref, "base_sha": base_sha}))
    except Exception:
        pass


def _worktree_base_sha(worktree_path):
    """`git -C <worktree_path> rev-parse HEAD`, or None on any failure."""
    proc = _run_git(["rev-parse", "HEAD"], cwd=worktree_path, timeout=10)
    if not proc or proc.returncode != 0:
        return None
    sha = proc.stdout.decode("utf-8", "replace").strip()
    return sha or None


# The exact ref shape this hook ever produces (and the PATCH flip route
# validates). A server-stamped ref outside this shape is never adopted.
_SERVER_CONTAINMENT_REF_RE = re.compile(r"^dashclaw/contained-([A-Za-z0-9-]{1,64})$")


def _server_containment_ref(guard_resp):
    """The server-stamped merge target from the guard response (security
    follow-up to RFC 2026-07-06): the server derives the ref from this hook's
    own harness_session_id at guard time and stamps it on the recorded action,
    so the worktree branch should be created under the SERVER's name, not a
    locally re-derived one. Returns the ref, or None when absent or malformed
    (malformed -> fall back to local derivation; the flip will 409 loudly if
    the two ever truly diverge)."""
    containment = guard_resp.get("containment") if isinstance(guard_resp, dict) else None
    ref = containment.get("ref") if isinstance(containment, dict) else None
    if isinstance(ref, str) and _SERVER_CONTAINMENT_REF_RE.match(ref):
        return ref
    return None


def _containment_basis(guard_resp):
    """The staging medium the server picked: 'file'/'shell_file_ops' (git
    worktree) or 'db_branch' (Neon branch). Absent/garbled reads as "" and
    falls through to the worktree path, which is what every server that
    predates RFC 2026-09-04 means."""
    containment = guard_resp.get("containment") if isinstance(guard_resp, dict) else None
    basis = containment.get("basis") if isinstance(containment, dict) else None
    return basis if isinstance(basis, str) else ""


def _ensure_containment_worktree(session_id, server_ref=None):
    """Lazily create (once per session) or reuse the containment worktree.

    Returns (worktree_path, ref, base_sha), or None on any failure -- not a
    git repo, repo root unresolvable, `git worktree add` failed. Callers MUST
    fail toward interruption on None (invariant 5): a contained effect never
    proceeds unstaged. base_sha (F1) is recorded at creation time so
    PostToolUse can later compute a cumulative diff against it; it is None
    when `git rev-parse HEAD` itself fails (rare -- the worktree add above
    already succeeded, so HEAD should resolve).

    server_ref (validated by _server_containment_ref) names the branch when
    present; otherwise the ref is derived locally from session_id -- both
    derivations sanitize the same harness session id identically, so they only
    diverge on version skew."""
    if not _is_git_repo():
        return None

    cached = _read_containment_session_state(session_id)
    if cached:
        if server_ref and cached[1] != server_ref:
            log("[DashClaw] Containment ref skew: server stamped %s but this session's "
                "worktree is on %s -- reusing the existing worktree." % (server_ref, cached[1]))
        return cached

    root = _repo_root()
    if not root:
        return None

    if server_ref:
        ref = server_ref
        branch_seg = ref[len("dashclaw/contained-"):]
    else:
        # Local fallback (server predates ref stamping): mirror of the server's
        # buildContainmentRef WITH the instance discriminator — session segment
        # truncated so segment + '-' + suffix stays within the 64-char cap the
        # ref-shape regexes enforce. Keeps co-installed instances on distinct
        # branches even against an old server.
        inst = _INSTANCE_STATE_SUFFIX
        seg = _safe_branch_segment(session_id)[: 64 - len(inst) - 1].rstrip("-")
        branch_seg = seg + "-" + inst
        ref = "dashclaw/contained-" + branch_seg
    worktree_path = os.path.join(root, ".dashclaw", "contained", branch_seg)

    _ensure_exclude_line(_git_common_dir(root))

    os.makedirs(os.path.dirname(worktree_path), exist_ok=True)
    proc = _run_git(["worktree", "add", worktree_path, "-b", ref], cwd=root, timeout=30)
    if not proc or proc.returncode != 0:
        return None

    base_sha = _worktree_base_sha(worktree_path)
    _write_containment_session_state(session_id, worktree_path, ref, base_sha)
    return worktree_path, ref, base_sha


# ---------------------------------------------------------------------------
# Database containment (basis db_branch): the second staging medium. A Bash
# command that mutates a Neon Postgres database runs against an ephemeral
# branch of it instead of the real database, and the operator promotes by
# replaying the ORIGINAL command. See docs/rfcs/2026-09-04-database-
# containment.md and hooks/dashclaw_db_containment.py (detector, Neon client,
# rewrite, scrub -- and the only place a connection URL is ever read).
# ---------------------------------------------------------------------------

def _bash_command(tool_input):
    """The Bash tool's command string, or "" for any other shape."""
    if not isinstance(tool_input, dict):
        return ""
    command = tool_input.get("command")
    return command if isinstance(command, str) else ""


def _db_containment_available(tool_name, tool_input):
    """True when this call could actually be staged on a Neon branch, which is
    the honest precondition for advertising `allow_contained:db`.

    Ordered cheapest-first: the dotenv read inside detect_db_target only
    happens for a command that already looks like a database act on an
    installation that has a Neon key at all.

    A command carrying an INLINE connection string is deliberately excluded,
    even though the detector could resolve it: the ledger's sensitive-data
    scan redacts a postgres(ql)://user:pass@host literal inside the recorded
    act, and promotion replays that recorded act byte-for-byte, so such an
    action could be staged and then never replayed. Those stay on the
    approval rail, which is today's behavior for them. A command with any
    other masked secret is excluded for the same reason: the replay would run
    it with "[REDACTED]" in place of the value.

    So is a command that may reach another server than the copy, such as
    `psql -h prod …`: a contained command runs without a person."""
    if dashclaw_db_containment is None:
        return False
    if tool_name != "Bash":
        return False
    if not dashclaw_db_containment.db_containment_enabled():
        return False
    if not dashclaw_db_containment.neon_api_key():
        return False
    command = _bash_command(tool_input)
    if not command or not dashclaw_db_containment.is_db_command(command):
        return False
    if dashclaw_db_containment.has_pg_url_literal(command) or scrub_command_text(command) != command:
        return False
    prod_url = dashclaw_db_containment.detect_db_target(command, WORKSPACE)
    return prod_url is not None and dashclaw_db_containment.stays_on_copy(command, prod_url, _HOOK_CWD, WORKSPACE)


def _ensure_containment_branch(session_id, ref, prod_url):
    """Lazily create (once per session) or reuse this session's Neon branch,
    mirroring _ensure_containment_worktree's lifecycle.

    Returns (state, error): the session-state dict ({ref, project_id,
    parent_branch_id, branch_id, host, db_name, endpoint_id, created_at,
    expires_at}) with error None, or (None, reason) -- callers MUST fail
    toward interruption on a reason (invariant 5). Nothing is ever logged but
    the endpoint id and the host: prod_url is a live credential.

    A session stages against ONE database. The cached branch is reused only
    when this command resolves to the SAME endpoint and database; a second
    command pointed at a different one is a containment failure, not a reuse
    -- staging it on the first database's branch would show the operator a
    diff from database A while Promote replays the statement against database
    B."""
    endpoint = dashclaw_db_containment.endpoint_id(prod_url)
    if not endpoint:
        return None, "the target is not a Neon endpoint"
    db_name = dashclaw_db_containment.database_name(prod_url)

    cached = dashclaw_db_containment.read_session_state(session_id, _INSTANCE_STATE_SUFFIX)
    if cached:
        cached_endpoint = cached.get("endpoint_id")
        cached_db = cached.get("db_name")
        if (cached_endpoint and cached_endpoint != endpoint) or cached_db != db_name:
            return None, (
                "this session already stages database containment against endpoint %s "
                "(database %s) and this command targets %s (database %s) — a session "
                "stages against ONE database, so the staged diff and the promoted "
                "replay always describe the same target. Start a new session for the "
                "second database"
                % (cached_endpoint or "unknown", cached_db or "unknown",
                   endpoint, db_name or "unknown")
            )
        if ref and cached.get("ref") != ref:
            log("[DashClaw] Containment ref skew: server stamped %s but this session's "
                "database branch was created for %s -- reusing the existing branch."
                % (ref, cached.get("ref")))
        return cached, None

    client = dashclaw_db_containment.NeonClient()
    project_id = client.resolve_project(endpoint)
    if not project_id:
        return None, "no Neon project could be resolved for endpoint " + endpoint
    parent_branch_id = client.endpoint_branch_id(project_id, endpoint)
    if not parent_branch_id:
        return None, "endpoint " + endpoint + " has no resolvable parent branch"
    expires_at = dashclaw_db_containment.expires_at_iso()
    created = client.create_branch(
        project_id, parent_branch_id, ref.replace("/", "-"), expires_at
    )
    if not created:
        return None, "the Neon branch could not be created for endpoint " + endpoint
    branch_id, host = created
    state = {
        "ref": ref,
        "project_id": project_id,
        "parent_branch_id": parent_branch_id,
        "branch_id": branch_id,
        "host": host,
        "db_name": db_name,
        # The discriminator for the reuse check above: which database this
        # session is staging against.
        "endpoint_id": endpoint,
        "created_at": dashclaw_db_containment.utc_now_iso(),
        "expires_at": expires_at,
    }
    dashclaw_db_containment.write_session_state(session_id, _INSTANCE_STATE_SUFFIX, state)
    return state, None


def _attach_client_capabilities(context, tool_name, tool_input=None):
    """Advertise containment support to the guard so an eligible allow_contained
    verdict is not skewed down to require_approval (server-side negotiation --
    see app/lib/guard/containment.ts, clientAdvertisesContainment). Gated so a
    non-enforcing or non-git caller never claims a capability it cannot stage:
    observe mode cannot redirect anything, and there is no worktree to redirect
    into outside a git repo.

    Two capabilities, two staging media (RFC 2026-09-04): `allow_contained`
    covers the file bases and needs a git repo; `allow_contained:db` covers
    basis db_branch and needs a Neon target instead -- git is irrelevant to
    it, so the two gates are independent and a `psql` call inside a repo can
    advertise both."""
    if HOOK_MODE != "enforce":
        return
    capabilities = ["execution_claims"]
    if CONTAINMENT_ENABLED and tool_name in _CONTAINABLE_TOOLS:
        if _is_git_repo():
            capabilities.append("allow_contained")
        if _db_containment_available(tool_name, tool_input):
            capabilities.append("allow_contained:db")
    context["client_capabilities"] = capabilities
    # Instance discriminator: the server folds this into the containment ref it
    # stamps (buildContainmentRef), so two co-installed hook instances firing
    # for the SAME harness session get DISTINCT branches/worktrees instead of
    # the second `git worktree add` failing forever. Same suffix that already
    # namespaces this instance's tempdir state files.
    if len(capabilities) > 1:
        context["containment_instance"] = _INSTANCE_STATE_SUFFIX


def _relative_to_repo(path, root):
    """path's location relative to root, or None if it can't be expressed
    that way (outside the repo, cross-drive on Windows, etc.)."""
    try:
        rel = os.path.relpath(os.path.abspath(path), root)
    except Exception:
        return None
    if rel == os.pardir or rel.startswith(os.pardir + os.sep):
        return None
    return rel


def _rewrite_input_for_containment(tool_input, worktree_path, root):
    """Build a COMPLETE replacement tool_input with its path field rewritten
    under the worktree, preserving the file's repo-relative layout. Returns
    None when there's no path field or it can't be mapped into the repo."""
    key = "file_path" if "file_path" in tool_input else ("path" if "path" in tool_input else None)
    if not key:
        return None
    path = tool_input.get(key)
    if not path:
        return None
    rel = _relative_to_repo(path, root)
    if rel is None:
        return None
    updated = dict(tool_input)
    updated[key] = os.path.join(worktree_path, rel)
    return updated


def _emit_contained_allow(updated_input, worktree_path, ref):
    """Emit the Task-1-spike hookSpecificOutput JSON on stdout and exit 0.
    Verified working on Claude Code v2.1.220: updatedInput is honored as a
    COMPLETE replacement of the tool's input, redirecting the effect into the
    containment worktree instead of the working tree."""
    payload = {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "allow",
            "permissionDecisionReason": (
                "Contained: staged under %s (containment ref %s)." % (worktree_path, ref)
            ),
            "updatedInput": updated_input,
        }
    }
    sys.stdout.write(json.dumps(payload))
    sys.stdout.flush()


def _write_containment_action_state(tool_use_id, action_id, containment_ref, worktree_path,
                                    base_sha=None, db=None):
    """Extend the pretool->posttool temp file (see write_action_id) with
    containment fields. PostToolUse (Task 10) parses this JSON shape to
    resolve a contained action's staged effect; ordinary allow/warn decisions
    still write the bare action_id string PostToolUse reads today. base_sha
    (F1) is the worktree's HEAD at creation time, so PostToolUse can diff the
    cumulative range instead of missing new/untracked files with `git diff
    HEAD` on an uncommitted worktree.

    db (RFC 2026-09-04) carries the Neon branch's ids/host/statement for a
    db_branch verdict and is absent for every other decision -- that presence
    is how PostToolUse tells the two staging media apart before it reaches for
    a worktree that a db-contained action never had."""
    path = _action_state_path(tool_use_id)
    payload = {
        "action_id": action_id or "",
        "containment_ref": containment_ref,
        "containment_worktree": worktree_path,
        "containment_base_sha": base_sha,
    }
    if db:
        payload["containment_db"] = db
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps(payload))
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Decision handlers
# ---------------------------------------------------------------------------

def _extract_action_id(resp):
    """Pull the action_id out of a create_action / get_action response shape."""
    return (resp.get("action_id")
            or (resp.get("action") or {}).get("action_id")
            or "")


def _record_running_action(handler, context, tool_use_id, persist=True):
    """Create a running action and route its id to the per-tool / per-turn logs.

    Shared by handle_allow and handle_warn: on success it persists the id for
    PostToolUse and token attribution; on a missing id or failed create it logs
    the attribution gap so it never disappears silently. `handler` names the
    caller for the log line. Returns the action_id, or "" on failure (existing
    callers ignore the return value; handle_allow_contained uses it)."""
    resp = create_action(context, status="running")
    if not resp:
        _log_hook_error(handler + ": create_action failed (None); tool proceeded without governance record")
        return ""
    action_id = _extract_action_id(resp)
    if not action_id:
        # Governance server returned a response but no action_id — the Stop
        # hook will produce orphan_tokens for this turn. Log so ops can spot
        # the attribution gap instead of the failure disappearing silently.
        _log_hook_error(handler + ": create_action returned no action_id; response=" + str(resp)[:200])
        return ""
    if persist:
        write_action_id(tool_use_id, action_id)
        append_turn_action(_SESSION_ID, action_id)
    return action_id


def _persist_guard_recorded_action(guard_resp, tool_use_id, persist=True):
    """When the guard call itself recorded the action (?record=true on a
    4.7.11+ server), persist its action_id and skip the legacy create_action
    round-trip. Returns the action_id, or "" when the server did not record
    (older server ignoring the param, or recorded:false) so the caller can
    fall back to the two-call flow."""
    if not guard_resp or guard_resp.get("recorded") is not True:
        return ""
    action_id = guard_resp.get("action_id") or ""
    if not action_id:
        return ""
    if persist:
        write_action_id(tool_use_id, action_id)
        append_turn_action(_SESSION_ID, action_id)
    return action_id


def _abandon_unclaimed_action(action_id, reason):
    """Close the record this hook is about to abandon.

    An unclaimed action left at 'running' is not neutral. The server's outcome
    sweep eventually closes it as `lost_confirmation` and raises a warning
    signal, which reads as "the agent executed something and never reported
    it" — the exact opposite of what happened: the tool call was blocked and
    nothing ran. POST /api/actions/<id>/cancel is the server's own word for
    "recorded, deliberately never executed", and it refuses any row that was
    already claimed, so this can never erase a real attempt.

    Best effort: a failure here is logged, never fatal — the tool call is
    being blocked either way.
    """
    response = api_request(
        "POST",
        "/api/actions/" + action_id + "/cancel",
        body={"reason": reason},
        retries=1,
    )
    if not (isinstance(response, dict) and response.get("ok") is True):
        _log_hook_error("execution_claim_failed: cancel of unclaimed action "
                        + action_id + " failed; row may age into lost_confirmation")


def _claim_held_by_other(action_id, attempt_ids):
    """True only when the row carries an execution claim that is not ours.

    An unreadable row is deliberately NOT a conflict. Failing to read the row
    is the same class of fault as failing to claim it, and neither is evidence
    that a second executor exists -- so neither may block a call the guard has
    already allowed.
    """
    ours = [a for a in (attempt_ids or []) if a]
    payload = get_action(action_id)
    action = (payload or {}).get("action") if isinstance(payload, dict) else None
    if not isinstance(action, dict) or not action.get("execution_claimed_at"):
        return False
    return action.get("execution_attempt_id") not in ours


def _resolve_unclaimed_execution(action_id, guard_resp, attempt_ids, source):
    """Decide what an unresolved execution claim means for THIS tool call.

    Strict decisions require confirmed claim authority. For legacy decisions,
    the claim stamps an already permissive guard verdict, and one outcome
    justifies taking the operator's tool call away:
    another attempt already holds this action's execution slot, where
    proceeding could double-execute. Every other refusal is the runtime
    failing to stamp a verdict it had already granted -- blocking there buys
    no safety at all, it only costs the call and strands the row.

    Until 2026-09-15 every refusal blocked. A full day of Bash and Edit calls
    died that way against my-dashclaw, each logged as EXECUTION_CLAIM_CONFLICT
    and not one of them a conflict: a server answers `claimed:false` just as
    readily for a candidate row it could not match, a degraded verdict, or a
    missing decision id.

    Whatever the server calls the refusal, the row itself decides. The label
    was tried as a shortcut and withdrawn the same day: the first cut of the
    server-side reason codes reported a genuine second claim as "unavailable",
    because the candidate query filters out already-claimed rows and a real
    conflict therefore arrives as "no candidate". A word from the server is
    not worth trusting for the one decision that could double-execute, and the
    readback costs a single GET on a path that has already failed.
    """
    if guard_resp.get("strict_execution_claim") is True:
        _abandon_unclaimed_action(action_id, "strict execution claim unresolved (" + source + ")")
        log("[DashClaw] Blocked: the current policy requires a confirmed execution claim.")
        log("Action ID: " + action_id + ". Reconcile this attempt before retrying.")
        sys.exit(2)

    conflict = _claim_held_by_other(action_id, attempt_ids)

    if conflict:
        _log_hook_error("execution_claim_conflict: action_id=" + action_id + " (" + source + ")")
        _abandon_unclaimed_action(action_id, "execution claim held by another attempt (" + source + ")")
        log("[DashClaw] Blocked: another execution attempt already holds this action.")
        log("Action ID: " + action_id + ". Do not retry automatically; reconcile this attempt first.")
        sys.exit(2)

    reason = guard_resp.get("claim_reason") or "unknown"
    _log_hook_error("execution_claim_unresolved: action_id=" + action_id + " (" + source
                    + "; reason=" + str(reason) + "); no competing attempt")
    if EXECUTION_CLAIM_POLICY == "block":
        _abandon_unclaimed_action(action_id, "execution claim unresolved (" + source + ")")
        log("[DashClaw] Blocked: execution claim unresolved (DASHCLAW_EXECUTION_CLAIM_POLICY=block).")
        log("Action ID: " + action_id + ". Nothing else holds this action; unset that variable "
            "or set it to =proceed to let an allowed call through.")
        sys.exit(2)
    log("[DashClaw] ⚠ Execution claim unresolved (" + source + "); the guard already allowed "
        "this call, so it proceeds and the action is recorded unclaimed.")
    log("Action ID: " + action_id + ".")

def _authorize_execution(action_id, context, tool_use_id, guard_resp, persist=True):
    """Claim the action, then expose it to PostToolUse/token attribution."""
    if not action_id:
        log("[DashClaw] Blocked: the governed action response contained no action_id.")
        sys.exit(2)
    # main() validates the protocol before dispatch. Keeping the condition here
    # lets focused handler tests construct legacy fixtures without bypassing the
    # production entry point.
    if guard_resp.get("execution_claim_required") is True or guard_resp.get("strict_execution_claim") is True:
        folded = _folded_claim_outcome(guard_resp, action_id, context)
        attempt_ids = [context.get("attempt_id") or ""]
        claimed = folded
        if folded is None:
            claimed = _claim_execution(action_id, context, attempt_ids=attempt_ids)
        if claimed is STRICT_CLAIM_REFUSED:
            guard_resp = {**guard_resp, "strict_execution_claim": True}
        if claimed is not True:
            source = "folded claim refused" if folded is False else "claim PATCH unresolved"
            _resolve_unclaimed_execution(action_id, guard_resp, attempt_ids, source)
    if persist:
        write_action_id(tool_use_id, action_id)
    append_turn_action(_SESSION_ID, action_id)


def handle_allow(guard_resp, context, tool_use_id):
    """Record the action (in-guard via ?record=true when supported) and exit 0."""
    action_id = _persist_guard_recorded_action(guard_resp, tool_use_id, persist=False)
    if not action_id:
        action_id = _record_running_action("handle_allow", context, tool_use_id, persist=False)
    _authorize_execution(action_id, context, tool_use_id, guard_resp)
    sys.exit(0)


def _log_recovery(guard_resp):
    """Surface the guard's recovery recipe (suggestion + steps) to the agent.

    The server has attached recovery objects to warn/block decisions since the
    layered-intelligence ship; without this the guidance is silently dropped.
    """
    recovery = guard_resp.get("recovery")
    if not isinstance(recovery, dict):
        return
    suggestion = recovery.get("suggestion")
    if suggestion:
        log("[DashClaw] Recovery: " + str(suggestion)[:500])
    steps = recovery.get("steps")
    if isinstance(steps, list):
        for step in steps[:5]:
            log("  - " + str(step)[:300])


def handle_warn(guard_resp, context, tool_use_id):
    """Print warning (+ recovery guidance), record action, exit 0."""
    warnings = guard_resp.get("warnings") or guard_resp.get("reasons") or []
    msg = warnings[0] if warnings else "Policy warning"
    log("[DashClaw] Warning: " + msg)
    _log_recovery(guard_resp)
    action_id = _persist_guard_recorded_action(guard_resp, tool_use_id, persist=False)
    if not action_id:
        action_id = _record_running_action("handle_warn", context, tool_use_id, persist=False)
    _authorize_execution(action_id, context, tool_use_id, guard_resp)
    sys.exit(0)


def handle_block(guard_resp, context, tool_use_id):
    """Block in enforce mode, warn in observe mode. Always records the action."""
    reasons = guard_resp.get("reasons") or []
    policies = guard_resp.get("matched_policies") or []
    reason = reasons[0] if reasons else "Guard policy violation"
    policy = policies[0] if policies else "guard policy"

    # RECORD THE BLOCK — this was missing, causing blocks to vanish from the ledger
    # with zero audit trail (BUG-02, fixed 2026-04-11 in Phase 1.5).
    # A 5.10.1+ server already recorded the blocked action inside the
    # ?record=true guard call (recorded:true, action_id = the blocked row) —
    # calling create_action again would re-evaluate guard server-side and
    # write a DUPLICATE guard_decisions row, so every block showed twice in
    # the ledger. Fall back to create_action only when the server did not
    # record (older server, or record failure).
    action_id = ""
    if guard_resp.get("recorded") is True:
        action_id = guard_resp.get("action_id") or ""
    if not action_id:
        resp = create_action(context, status="blocked")
        action_id = _extract_action_id(resp) if resp else ""

    if HOOK_MODE == "observe":
        # The tool call is about to execute despite the block. Leave the
        # unenforced-verdict state for PostToolUse so the row gets its
        # `executed_despite` witness stamp (F0) — and route the turn's token
        # usage to the row, since in observe mode the work actually happens.
        if action_id:
            _write_unenforced_action_state(tool_use_id, action_id, "block")
            append_turn_action(_SESSION_ID, action_id)
        log("[DashClaw] [observe] Would block: " + reason)
        sys.exit(0)

    log("[DashClaw] Blocked by policy: " + reason)
    log("Policy: " + policy)
    log("Action: " + context["declared_goal"])
    _log_recovery(guard_resp)
    log("Run 'dashclaw approvals' to review or override.")
    sys.exit(2)


_HITL_DENY_MARKER = "[HITL Decision: DENY by "


def _operator_deny_note(action):
    """The note an approver typed when denying, or ''.

    Read ONLY from the marker the approvals route appends to `reasoning`:
    that column is not writable through PATCH /api/actions/:id, while
    `error_message` is writable by any org key, so printing it here would let
    another agent speak to this one with the operator's voice. The LAST marker
    is the server's; one the action's creator wrote earlier loses to it.
    """
    reasoning = action.get("reasoning")
    if not isinstance(reasoning, str):
        return ""
    at = reasoning.rfind(_HITL_DENY_MARKER)
    if at < 0:
        return ""
    close = reasoning.find("]", at)
    prefix = "\nReason: "
    if close < 0 or not reasoning.startswith(prefix, close + 1):
        return ""
    note = reasoning[close + 1 + len(prefix):]
    # Control characters would be interpreted by a terminal showing hook stderr.
    note = "".join(ch for ch in note if ch in "\n\t" or (" " <= ch and not "\x7f" <= ch <= "\x9f"))
    return note.strip()[:500]


def _wait_for_approval(action_id, tool_use_id, context, guard_resp):
    """Poll get_action until approved, denied, or the deadline passes.

    On approval: persist the id and exit 0. On denial: exit 2. On timeout:
    return so the caller can block. Same polling cadence and decision rules as
    before — only the nesting is flattened."""
    deadline = time.time() + APPROVAL_TIMEOUT
    while time.time() < deadline:
        time.sleep(3)
        action_resp = get_action(action_id)
        if not action_resp:
            continue
        action = action_resp.get("action") or action_resp
        status = action.get("status", "")
        approved = bool(action.get("approved_by")) or status == "running"
        if approved:
            _authorize_execution(action_id, context, tool_use_id, guard_resp)
            sys.exit(0)
        if status == "expired":
            # Approvals lifecycle (roadmap v2.3): the server decided this
            # approval can no longer release anything. Terminal — stop polling.
            log("[DashClaw] Approval expired server-side.")
            sys.exit(2)
        if status in ("failed", "cancelled"):
            note = _operator_deny_note(action)
            if note:
                log("[DashClaw] Denied by operator: " + note)
            else:
                log("[DashClaw] Action denied by operator.")
            sys.exit(2)


def handle_require_approval(guard_resp, context, tool_use_id):
    """Create pending action, wait for approval, or block on timeout."""
    policies = guard_resp.get("matched_policies") or []
    policy = policies[0] if policies else "require_approval policy"

    # ?record=true already created the pending_approval record server-side;
    # only persist/attribute the id after approval (below), like the two-call
    # flow. Fall back to create_action against an older server.
    action_id = ""
    if guard_resp.get("recorded") is True:
        action_id = guard_resp.get("action_id") or ""
    if not action_id:
        resp = create_action(context, status="pending_approval")
        action_id = _extract_action_id(resp) if resp else ""
    if not action_id:
        # The server said "ask a human" and we could not create the request to
        # ask with (a 5xx or a timeout both collapse to None in api_request).
        # Proceeding would run the gated tool with no approval AND no ledger
        # row — the same hole handle_guard_unavailable exists to close, so it
        # fails closed the same way and honors the same escape hatch.
        _exit_ungovernable(
            "approval is required, but the approval request could not be created at "
            + BASE_URL + ".",
            "Action: " + context["declared_goal"] + " — retry once the server answers.")

    if HOOK_MODE == "observe":
        log("[DashClaw] [observe] Would require approval for: " + context["declared_goal"])
        # Unenforced-verdict state (not the bare action_id): the tool executes
        # without waiting for approval, so PostToolUse must stamp
        # `executed_despite` on the pending row instead of reporting an
        # ordinary outcome (F0).
        _write_unenforced_action_state(tool_use_id, action_id, "require_approval")
        append_turn_action(_SESSION_ID, action_id)
        sys.exit(0)

    log("[DashClaw] Approval required")
    log("Action ID: " + action_id)
    log("Goal:      " + context["declared_goal"])
    log("Policy:    " + policy)
    log("Replay:    " + BASE_URL + "/replay/" + action_id)
    log("")
    log("Approve from terminal: dashclaw approve " + action_id)
    log("Or visit the approval queue in your DashClaw dashboard.")
    log("Waiting for approval... (%ds timeout, then blocking)" % int(APPROVAL_TIMEOUT))

    _wait_for_approval(action_id, tool_use_id, context, guard_resp)

    log("[DashClaw] Approval timeout. Blocking tool execution.")
    sys.exit(2)


def _record_observed_containment(guard_resp, context, tool_use_id):
    """Observe mode never blocks or redirects anything (mirrors handle_block /
    handle_require_approval): record the action as an ordinary allow — no
    worktree, no JSON containment state — and let the caller exit 0."""
    log("[DashClaw] [observe] Would contain: " + context.get("declared_goal", "unknown"))
    if not _persist_guard_recorded_action(guard_resp, tool_use_id):
        _record_running_action("handle_allow_contained", context, tool_use_id)


def _fail_db_containment(tool_use_id, action_id, reason):
    """Fail toward interruption on a db_branch verdict we cannot stage
    (invariant 5): the command never runs, so it never touches production.

    `reason` is written by the caller and must NEVER interpolate the
    connection URL -- only the branch host is ever safe to print."""
    log("[DashClaw] Database containment failed: " + reason
        + ". Failing toward interruption — a contained effect must never proceed unstaged.")
    _write_containment_action_state(tool_use_id, action_id, None, None)
    sys.exit(2)


def _handle_contained_db(guard_resp, tool_name, tool_input, tool_use_id, action_id, context):
    """Contained execution on the db_branch basis: run the command against an
    ephemeral Neon branch of the target database instead of the database
    itself. Always exits.

    The branch is created once per session and reused, exactly like the
    worktree. Unlike the worktree's ref there is NO local fallback name: the
    branch is a real cloud resource, and RFC 2026-09-04 makes the ref
    server-derived and never client-supplied, so a missing/malformed server
    ref is a containment failure rather than something to guess at."""
    ref = _server_containment_ref(guard_resp)
    command = _bash_command(tool_input)

    if dashclaw_db_containment is None:
        _fail_db_containment(tool_use_id, action_id,
                             "hooks/dashclaw_db_containment.py is not installed next to this hook")
    if not dashclaw_db_containment.db_containment_enabled():
        _fail_db_containment(tool_use_id, action_id, "DASHCLAW_DB_CONTAINMENT=0")
    if tool_name != "Bash" or not command:
        _fail_db_containment(tool_use_id, action_id,
                             "the verdict named a database basis for a " + str(tool_name)
                             + " call, which this hook cannot stage")
    if dashclaw_db_containment is not None and dashclaw_db_containment.has_pg_url_literal(command):
        # Defense in depth for version skew: this hook never advertises the db
        # capability for a literal-carrying command (see
        # _db_containment_available), so a conformant server cannot send this.
        # Staging it anyway would produce a card the operator can never
        # promote — the recorded act is redacted, and the replay must be
        # byte-exact.
        _fail_db_containment(tool_use_id, action_id,
                             "the command carries an inline connection string, which the "
                             "ledger redacts — it could be staged but never replayed "
                             "byte-exact, so it belongs on the approval rail")
    if scrub_command_text(command) != command:
        _fail_db_containment(tool_use_id, action_id,
                             "the command carries a secret, which is masked in the ledger "
                             "-- it could be staged but never replayed as written, so it "
                             "belongs on the approval rail")
    if not ref:
        _fail_db_containment(tool_use_id, action_id,
                             "the server stamped no usable containment ref")

    prod_url = dashclaw_db_containment.detect_db_target(command, WORKSPACE)
    if not prod_url:
        _fail_db_containment(tool_use_id, action_id,
                             "no Neon DATABASE_URL could be resolved for this command")
    if not dashclaw_db_containment.stays_on_copy(command, prod_url, _HOOK_CWD, WORKSPACE):
        # Never advertised either (_db_containment_available). A server that
        # sends the verdict anyway, or a file that changed since, must not turn
        # "runs on a copy" into "runs on production".
        _fail_db_containment(tool_use_id, action_id,
                             "the command may reach another server than the copy, so it "
                             "belongs on the approval rail")

    state, error = _ensure_containment_branch(_SESSION_ID, ref, prod_url)
    if not state:
        _fail_db_containment(tool_use_id, action_id,
                             error or "the Neon branch could not be created or reused "
                             "(check NEON_API_KEY, NEON_PROJECT_ID and network reachability)")

    host = state.get("host") or ""
    contained_url = dashclaw_db_containment.branch_url(prod_url, host)
    rewritten = dashclaw_db_containment.rewrite_command(command, prod_url, contained_url, host)

    # The statement is scrubbed HERE, before it is written anywhere: the
    # pretool->posttool state file lives in the tempdir and must never hold a
    # live password, and this is the exact text the operator reviews.
    _write_containment_action_state(tool_use_id, action_id, ref, None, None, db={
        "ref": ref,
        "project_id": state.get("project_id"),
        "parent_branch_id": state.get("parent_branch_id"),
        "branch_id": state.get("branch_id"),
        "host": host,
        "db_name": state.get("db_name"),
        "statement": dashclaw_db_containment.scrub_db_credentials(rewritten),
    })

    if CONTAINMENT_REWRITE:
        # Unlike the file bases, Bash IS rewritable here: the redirect rides
        # the `command` field the tool already has (Locked Decision 6 was
        # about the missing `cwd` field, which only the file bases needed).
        updated_input = dict(tool_input)
        updated_input["command"] = rewritten
        _authorize_execution(action_id, context, tool_use_id, guard_resp, persist=False)
        _emit_contained_allow(updated_input, "Neon branch " + host, ref)
        sys.exit(0)

    log("Contained: re-run this command against the Neon branch " + host
        + " (containment ref " + ref + "). Effects will be staged for operator promotion.")
    sys.exit(2)


def handle_allow_contained(guard_resp, tool_name, tool_input, context, tool_use_id):
    """Contained execution: a negotiated allow_contained verdict. Redirect the
    effect into a per-session git worktree instead of the working tree (or, on
    the db_branch basis, onto a per-session Neon branch -- see
    _handle_contained_db), and persist the containment_ref for PostToolUse
    (Task 10) to resolve.

    Worktree creation failure (or not being in a git repo at all) is fail-
    toward-interruption (invariant 5): governance never lets a contained
    effect proceed unstaged. DASHCLAW_CONTAINMENT=0 is a full kill switch, not
    just a capability-advertisement toggle: a server that still emits
    allow_contained (version skew, a stale cached decision, mixed hook
    versions across a multi-hook install) must never cause a worktree to be
    created while the operator has explicitly disabled containment."""
    if not CONTAINMENT_ENABLED:
        if HOOK_MODE == "observe":
            # Observe mode never blocks or redirects, disabled or not.
            _record_observed_containment(guard_resp, context, tool_use_id)
            sys.exit(0)
        action_id = _persist_guard_recorded_action(guard_resp, tool_use_id)
        if not action_id:
            action_id = _record_running_action("handle_allow_contained", context, tool_use_id)
        log("[DashClaw] Containment disabled by DASHCLAW_CONTAINMENT=0 — interrupting.")
        _write_containment_action_state(tool_use_id, action_id, None, None)
        sys.exit(2)

    if HOOK_MODE == "observe":
        # A conformant server never emits allow_contained here (observe mode
        # never advertises the capability, so negotiation would have
        # downgraded to require_approval) — this is a defense-in-depth
        # carve-out for version skew or a misconfigured server, not a path
        # this hook's own capability gating can reach.
        _record_observed_containment(guard_resp, context, tool_use_id)
        sys.exit(0)

    action_id = _persist_guard_recorded_action(guard_resp, tool_use_id, persist=False)
    if not action_id:
        action_id = _record_running_action("handle_allow_contained", context, tool_use_id, persist=False)

    # Basis first: a db_branch verdict stages on a Neon branch and has nothing
    # to do with git, so it must never reach _ensure_containment_worktree
    # (which fails -- correctly, for the file bases -- outside a repo).
    if _containment_basis(guard_resp) == "db_branch":
        _handle_contained_db(guard_resp, tool_name, tool_input, tool_use_id, action_id, context)

    ensured = _ensure_containment_worktree(_SESSION_ID, _server_containment_ref(guard_resp))
    if not ensured:
        log("[DashClaw] Containment failed: could not create or reuse a containment worktree "
            "(not a git repo, or `git worktree add` failed). Failing toward interruption — "
            "a contained effect must never proceed unstaged.")
        _write_containment_action_state(tool_use_id, action_id, None, None)
        sys.exit(2)

    worktree_path, ref, base_sha = ensured
    _write_containment_action_state(tool_use_id, action_id, ref, worktree_path, base_sha)

    if tool_name in ("Write", "Edit", "MultiEdit") and CONTAINMENT_REWRITE:
        root = _repo_root()
        updated_input = _rewrite_input_for_containment(tool_input, worktree_path, root) if root else None
        if updated_input is not None:
            _authorize_execution(action_id, context, tool_use_id, guard_resp, persist=False)
            _emit_contained_allow(updated_input, worktree_path, ref)
            sys.exit(0)
        # Path couldn't be mapped into the worktree (no path field, or outside
        # the repo) — fall through to the instructive deny below.

    log("Contained: re-run this edit against " + worktree_path + " (containment ref " + ref
        + "). Effects will be staged for operator promotion.")
    sys.exit(2)


def _exit_ungovernable(headline, remedy):
    """Fail closed on a path that could not govern this tool call for a reason
    other than a guard outage — no verdict enforced and no ledger row, which is
    exactly the hole handle_guard_unavailable is written to close.

    Honors the SAME opt-out an operator has already chosen for degraded
    operation (DASHCLAW_GUARD_UNAVAILABLE_POLICY) instead of inventing a second
    knob, and observe mode still never blocks."""
    if HOOK_MODE == "observe":
        log("[DashClaw] [observe] " + headline + " Proceeding — observe mode never blocks.")
        sys.exit(0)

    if GUARD_UNAVAILABLE_POLICY in ("allow", "warn"):
        log("[DashClaw] ⚠ " + headline
            + " Proceeding anyway (DASHCLAW_GUARD_UNAVAILABLE_POLICY=" + GUARD_UNAVAILABLE_POLICY + ").")
        sys.exit(0)

    log("[DashClaw] Blocked: " + headline)
    log(remedy)
    log("This is by design — an action that could not be governed must not proceed.")
    log(_how_to_fail_open())
    sys.exit(2)


def _rejection_detail(body):
    """One-line human summary of a guard refusal body.

    Keeps the server's own message — a prompt-injection rejection arrives as
    {"error": "Input rejected: prompt injection pattern detected",
     "risk_level": "critical", "categories": ["role_override"]}."""
    detail = str(body.get("error") or "the guard rejected this action").strip()
    level = body.get("risk_level")
    categories = body.get("categories")
    if isinstance(categories, list):
        categories = ",".join(str(c) for c in categories)
    trailers = []
    if level:
        trailers.append("risk_level=" + str(level))
    if categories:
        trailers.append("categories=" + str(categories))
    if trailers:
        detail += " (" + "; ".join(trailers) + ")"
    return detail[:400]


def handle_guard_unavailable(context, tool_use_id, reason="unreachable", detail=None):
    """Guard call did not yield a decision. Behavior governed by
    DASHCLAW_GUARD_UNAVAILABLE_POLICY.

    reason="unreachable" — the connect preflight failed, or an error response
    carried no JSON body.
    reason="unauthorized" — host answered HTTP 401/403: the API key is bad or
    missing. Same policy applies, but the message names the real cause instead
    of misreporting an auth failure as "unreachable".
    reason="transient" — the call ended without a verdict: a timeout, a
    connection that failed after the preflight, or HTTP 408/429/5xx
    (api_request's TRANSIENT_FAILED). Same policy applies.
    reason="rejected" — host answered and REFUSED the action (HTTP 400, e.g.
    the prompt-injection rejection). This is a verdict, not an outage, so it is
    never downgraded by DASHCLAW_GUARD_UNAVAILABLE_POLICY: an outage policy
    must not turn a refusal into a pass."""
    policy = GUARD_UNAVAILABLE_POLICY
    mode = HOOK_MODE

    if reason == "unauthorized":
        state = "unauthorized - invalid or missing API key (HTTP 401); check DASHCLAW_API_KEY"
        orphan_reason = "guard_unauthorized"
    elif reason == "rejected":
        state = "rejected this action" + ((" - " + detail) if detail else "")
        orphan_reason = "guard_rejected"
        policy = "block"
    elif reason == "transient":
        state = "unavailable - the call ended without a verdict (timeout, connection failure, or HTTP 408/429/5xx)"
        orphan_reason = "guard_transient"
    else:
        state = "unreachable"
        orphan_reason = "guard_unreachable"

    # Write orphan log record for backfill regardless of policy — never lose audit
    orphan_path = os.path.join(os.path.expanduser("~"), ".dashclaw", "orphan-actions.jsonl")
    try:
        os.makedirs(os.path.dirname(orphan_path), exist_ok=True)
        from datetime import datetime, timezone
        record = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "reason": orphan_reason,
            "base_url": BASE_URL,
            "agent_id": AGENT_ID,
            "context": context,
            "hook_mode": mode,
            "policy": policy,
        }
        if detail:
            record["detail"] = detail
        with open(orphan_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(record) + "\n")
    except Exception as e:
        _log_hook_error("handle_guard_unavailable: orphan log write failed: " + type(e).__name__ + ": " + str(e))

    attempts = "%d attempt(s)" % (GUARD_RETRIES + 1)
    # A refusal has no retry history to report: the host answered first time.
    suffix = "" if reason == "rejected" else " after " + attempts

    # Observe mode always proceeds (by definition — observe is "warn loudly, don't block")
    if mode == "observe":
        log("[DashClaw] [observe] Guard " + state + " at " + BASE_URL + suffix + ". Action logged to ~/.dashclaw/orphan-actions.jsonl for backfill.")
        log("Action: " + context.get("declared_goal", "unknown"))
        sys.exit(0)

    # Enforce mode: behavior governed by DASHCLAW_GUARD_UNAVAILABLE_POLICY
    if policy == "allow":
        log("[DashClaw] Guard " + state + " at " + BASE_URL + suffix + "; proceeding (DASHCLAW_GUARD_UNAVAILABLE_POLICY=allow).")
        log("Action logged to ~/.dashclaw/orphan-actions.jsonl for backfill.")
        sys.exit(0)

    if policy == "warn":
        log("[DashClaw] \u26a0 Guard " + state + " at " + BASE_URL + suffix + "; proceeding anyway (DASHCLAW_GUARD_UNAVAILABLE_POLICY=warn).")
        log("Action logged to ~/.dashclaw/orphan-actions.jsonl for backfill.")
        log("Set DASHCLAW_GUARD_UNAVAILABLE_POLICY=block to fail closed instead.")
        sys.exit(0)

    # Default: block (fail closed)
    if reason == "rejected":
        log("[DashClaw] Blocked: the guard rejected this action - " + (detail or "no reason given") + " (" + BASE_URL + " answered; this is a verdict, not an outage).")
    else:
        log("[DashClaw] Blocked: guard at " + BASE_URL + " is " + state + suffix + ".")
    log("Action: " + context.get("declared_goal", "unknown"))
    log("This is by design — destructive actions must not proceed without governance.")
    # The outage policy cannot downgrade a refusal, so it is no way out of one.
    if reason != "rejected":
        log(_how_to_fail_open())
    log("Action logged to ~/.dashclaw/orphan-actions.jsonl for backfill on guard recovery.")
    sys.exit(2)


# ---------------------------------------------------------------------------
# Demo-mode startup warning (todo-001)
# ---------------------------------------------------------------------------

def _demo_check_cache_path():
    url_hash = hashlib.sha256(BASE_URL.encode("utf-8")).hexdigest()[:16]
    return os.path.join(tempfile.gettempdir(), "dashclaw_health_check_" + url_hash)


def _read_demo_check_cache(path):
    """Return cached mode if fresh; None if missing, expired, or unreadable.

    A negative entry ("unreachable", written when the probe failed) uses its
    own short TTL so a recovered instance is re-probed within a minute."""
    try:
        with open(path, encoding="utf-8") as f:
            ts_line, mode_line = f.read().strip().split("\n", 1)
        mode = mode_line.strip()
        ttl = DEMO_CHECK_NEGATIVE_TTL_SECONDS if mode == "unreachable" else DEMO_CHECK_TTL_SECONDS
        if time.time() - float(ts_line) < ttl:
            return mode
    except Exception:
        pass
    return None


def _write_demo_check_cache(path, mode):
    """Best-effort cache write; failures are silent (warning still surfaces)."""
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(str(time.time()) + "\n" + mode + "\n")
    except Exception:
        pass


def _probe_health_mode():
    """GET /api/health (no auth, no retries). Return mode string or None."""
    try:
        req = urllib.request.Request(
            BASE_URL + "/api/health",
            headers={"User-Agent": "dashclaw-hook-demo-check/1"},
        )
        with urllib.request.urlopen(req, timeout=DEMO_CHECK_TIMEOUT_SECONDS) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
            mode = payload.get("mode")
            return mode if isinstance(mode, str) else "unknown"
    except Exception:
        return None


def _maybe_warn_demo_mode():
    """Surface a one-shot stderr warning when BASE_URL is in demo mode.

    Cache hit -> no warning (we already warned this cycle when the cache was
    written). Cache miss -> probe; if mode=='demo', warn. Any probe failure
    stays silent so a transient health blip does not add hook noise."""
    if not BASE_URL:
        return
    cache_path = _demo_check_cache_path()
    if _read_demo_check_cache(cache_path) is not None:
        return

    mode = _probe_health_mode()
    if mode is None:
        # Negative cache: don't re-probe a dead instance on every tool call
        # (short TTL — see DEMO_CHECK_NEGATIVE_TTL_SECONDS). Stays silent.
        _write_demo_check_cache(cache_path, "unreachable")
        return

    _write_demo_check_cache(cache_path, mode)

    if mode == "demo":
        log("[DashClaw] ⚠ DASHCLAW_BASE_URL points to a demo-mode instance (" + BASE_URL + ").")
        log("           Governance decisions will come from fixture data, not your real policies.")
        log("           Set DASHCLAW_BASE_URL to your real instance to dogfood properly.")


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def _check_configured():
    """Exit silently when DashClaw isn't configured at all — someone who never set
    it up must never see hook noise. But if EXACTLY ONE of the two is present,
    the setup is half-done: surface a one-line reason so "nothing happened"
    is diagnosable instead of an invisible exit (the #1 setup trap).

    A settings file that is there but cannot be read may hold the setup, so it
    is never silent either. When it is the installer's own file, DashClaw is set
    up here and the call must not run unseen."""
    if BASE_URL and API_KEY:
        return
    if _UNREAD_FILES:
        _warn_ignored_settings()
        own_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
        if own_file in _UNREAD_FILES:
            _exit_ungovernable(
                "the hook could not read its own settings file, so this call was NOT governed.",
                "Check that %s is a plain file you may read, then retry." % own_file)
        log("[DashClaw] ⚠ Without it the server address or the API key is missing, so this action was NOT governed.")
        sys.exit(0)
    if BASE_URL or API_KEY:
        missing = "DASHCLAW_API_KEY" if not API_KEY else "DASHCLAW_BASE_URL (or DASHCLAW_URL)"
        log("[DashClaw] ⚠ Governance hook is half-configured — %s is not set, so this action was NOT governed." % missing)
    sys.exit(0)


def _read_hook_input():
    """Parse stdin -- read as raw bytes and decode as UTF-8 to handle
    Windows PowerShell which pipes UTF-8 BOM bytes through cp1252 stdin.

    No readable payload at all means the hook is not being driven by Claude
    Code, so exiting 0 silently is right. A payload that WAS present and could
    not be parsed is different: a real tool call is about to run and this hook
    cannot govern it, which the old blanket exit 0 made indistinguishable from
    "not governed" (client fail-open review, 2026-08-11)."""
    try:
        raw = sys.stdin.buffer.read().decode("utf-8-sig").strip()
    except Exception:
        sys.exit(0)
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except Exception:
        _exit_ungovernable(
            "the hook received a tool payload it could not parse, so this call was NOT governed.",
            "Check that the DashClaw hooks match your Claude Code version, then retry.")


def _enrich_tool(tool_name, tool_input, tool_info):
    """Build enriched intel context based on tool type."""
    if tool_name in _SHELL_TOOLS:
        return _enrich_bash(tool_input, tool_info, label=tool_name)
    patch_entries = _patch_entries(tool_name, tool_input)
    if patch_entries:
        return _enrich_patch(tool_name, patch_entries, tool_info)
    if tool_name in _FILE_TOOLS and (_file_tool_path(tool_input) or tool_name not in _HERMES_FILE_TOOLS):
        return _enrich_file(tool_name, tool_input, tool_info)
    if tool_name.startswith("mcp__"):
        return _enrich_mcp(tool_name, tool_input, tool_info)
    if tool_name == "WebFetch" and isinstance(tool_input.get("url"), str) and tool_input.get("url"):
        return _enrich_web_fetch(tool_name, tool_input, tool_info)
    if tool_name in _READ_TOOLS and _is_secret_read_path(_read_tool_path(tool_input)):
        return _enrich_secret_read(tool_name, tool_input, tool_info)
    return _enrich_default(tool_name, tool_input, tool_info)


_ACT_COMMAND_CAP = 8192
_ACT_FILE_EXCERPT_CAP = 4096
_ACT_SCRIPT_EXCERPT_CAP = 6144
_ACT_SCRIPT_MAX_BYTES = 64 * 1024

# What stands in .env.example and in instructions where the secret will go:
# your-key-here, changeme, xxx, <token>, "...". Whole values only, plain words
# only: a digit run or an odd character makes it somebody's password.
_PLACEHOLDER_RE = re.compile(
    r"<[A-Za-z][\w -]{0,60}>?|x{3,}|\*{3,}|\.{3,}|-{3,}|_{3,}|"
    r"change[-_ ]?(?:me|this|it)|replace[-_ ]?(?:me|this)|placeholder|example|dummy|todo|tbd|fixme|redacted|"
    r"(?:your|insert|replace|enter|paste|put|change)(?:[-_ ](?:[a-z]{1,20}|[0-9]{1,3})){1,8}|"
    r"(?:my|the|some|a|an|test|fake|dummy|example|sample)(?:[-_ ][a-z]{1,20}){0,5}[-_ ](?:key|token|secret|password|value)|"
    r"(?:[a-z]{1,20}[-_ ]){1,8}here", re.IGNORECASE)

# sk-xxxxxxxx, ghp_your_token_here: the shape of a key with nothing in it.
_KEY_PREFIX_RE = re.compile(r"(?:sk-(?:ant-|proj-)?|(?:sk|rk)_(?:live|test)_|whsec_|gh[pousr]_|github_pat_|glpat-|npm_|"
                            r"xox[abprs]-|oc_live_|AKIA|ASIA|AIza)(x{3,}|(?:your|here)[A-Za-z_-]*|[A-Za-z_-]+[-_]here)\Z", re.IGNORECASE)


def _is_placeholder(value):
    v = value.strip()
    return len(v) <= 200 and bool(_PLACEHOLDER_RE.fullmatch(v) or _KEY_PREFIX_RE.match(v))


def _scrub_act_text(text):
    """The mask for text that runs (command_mask.py), minus the placeholders."""
    return scrub_command_text(text, keep=_is_placeholder)


# ---------------------------------------------------------------------------
# Acts for tools that used to reach the server with nothing to read
# (MCP calls, sub-agent spawns, other tools, WebFetch, secret-file reads)
# ---------------------------------------------------------------------------

_ACT_TOOL_INPUT_CAP = 8192
_ACT_TOOL_NAME_CAP = 256
_ACT_URL_CAP = 2048
_ACT_PATH_CAP = 1024
# The server rejects an act whose JSON is over 16 KB (ACT_TOO_LARGE). The
# input excerpt is JSON inside JSON, so each quote and backslash in it costs
# two characters on the wire: fit to a budget below the ceiling.
_ACT_SERIALIZED_BUDGET = 15 * 1024
# Upper bound on the text one call's secret scan reads (keeps the hook's own
# time flat on a multi-megabyte tool argument).
_SECRET_SCAN_BUDGET = 256 * 1024

_READ_TOOLS = frozenset({"Read", "NotebookRead", "Grep"})


def _file_tool_path(tool_input):
    """Path a file-writing tool targets. NotebookEdit names it notebook_path."""
    for key in ("file_path", "notebook_path", "path"):
        value = tool_input.get(key)
        if isinstance(value, str) and value:
            return value
    return ""


# --- multi-file patches (Codex apply_patch, Hermes patch in "patch" mode) -----

_ACT_PATHS_MAX = 100  # server cap on write_paths and act.file.paths
_PATCH_HEADER_RE = re.compile(r"\*\*\*\s*(Add|Update|Delete|Move)\s+File:\s*(.+)$")
_PATCH_MOVE_TO_RE = re.compile(r"\*\*\*\s*Move\s+to:\s*(.+)$")
_PATCH_OPS = {"Add": "write", "Update": "edit", "Delete": "delete"}


def _patch_text(tool_name, tool_input):
    """The patch a tool call carries, or "". Codex sends it as
    tool_input.command (Codex hooks docs); Hermes as `patch` with mode "patch"."""
    text = None
    if tool_name == "apply_patch":
        text = tool_input.get("command")
    elif tool_name == "patch" and tool_input.get("mode") == "patch":
        text = tool_input.get("patch")
    return text if isinstance(text, str) else ""


def _parse_patch(text):
    """[{op, path, content}] for each file a patch touches, in patch order.
    `content` is the added lines. Header lines are recognized the way Codex's
    own parser does it: surrounding blanks are ignored, except inside an Update
    section, where a leading blank marks a context line of the file."""
    entries = []
    current = None
    in_update = False
    for raw in text.split("\n"):
        line = raw.rstrip() if in_update else raw.strip()
        header = _PATCH_HEADER_RE.match(line)
        if header:
            kind, path = header.group(1), header.group(2).strip()
            if kind == "Move":
                source, arrow, dest = path.partition("->")
                entries.append({"op": "delete", "path": source.strip(), "content": []})
                current = None
                if arrow and dest.strip():
                    entries.append({"op": "write", "path": dest.strip(), "content": []})
            else:
                current = {"op": _PATCH_OPS[kind], "path": path, "content": []}
                entries.append(current)
            in_update = kind == "Update"
            continue
        moved = _PATCH_MOVE_TO_RE.match(line) if in_update else None
        if moved and current is not None:
            # The new file gets the added lines; the old path goes away.
            current["op"] = "delete"
            current = {"op": "write", "path": moved.group(1).strip(), "content": []}
            entries.append(current)
            continue
        if current is not None and raw.startswith("+"):
            current["content"].append(raw[1:].rstrip("\r"))
    return [dict(e, content="\n".join(e["content"])) for e in entries if e["path"]]


def _resolve_patch_path(path):
    """Patch paths are relative to the session's working directory. Resolve
    them so `../../.ssh/config` is judged as the file it is."""
    if os.path.isabs(path) or path.startswith("~") or not _HOOK_CWD:
        return path
    return os.path.normpath(os.path.join(_HOOK_CWD, path))


def _patch_entry_rank(entry):
    """Most consequential file first: it becomes act.file.path, and it is the
    last to be dropped when a huge patch does not fit the server caps."""
    path = entry["path"]
    outside = path.startswith("~")
    if _HOOK_CWD and not outside:
        root = os.path.normpath(_HOOK_CWD).rstrip(os.sep) + os.sep
        if path.startswith(root):
            path = path[len(root):]  # a folder above the project says nothing about the file
        else:
            outside = True
    if _is_secret_read_path(path) or _is_sensitive_path(path):
        return 0
    if outside:
        return 1
    return 2 if entry["op"] == "delete" else 3


def _patch_entries(tool_name, tool_input):
    """Files touched by a patch tool call, most consequential first. Empty when
    the call is not a patch or names no file; such a call is sent like any
    other tool, with its arguments as the evidence."""
    text = _patch_text(tool_name, tool_input)
    if not text:
        return []
    entries = [dict(e, path=_resolve_patch_path(e["path"])) for e in _parse_patch(text)]
    return sorted(entries, key=_patch_entry_rank)


def _build_patch_act(entries, tool_name, tool_input):
    """A file act for a patch: `path` and `op` describe the first entry and
    `paths` lists every file when there is more than one. The content starts
    with the first file's added lines; the other files' follow, each under a
    `*** <path>` line, so an approval covers what the whole patch adds. Lines
    the patch removes are not in the act, so the fingerprint covers them."""
    primary = entries[0]
    content = "\n".join([primary["content"]] + [
        "*** %s\n%s" % (e["path"], e["content"]) for e in entries[1:] if e["content"]])
    whole = {
        "path": primary["path"],
        "op": primary["op"],
        "content_excerpt": content,
        "bytes": len(content.encode("utf-8", errors="ignore")),
    }
    act = _file_act({
        **whole,
        "path": _clip_units(primary["path"], _ACT_PATH_CAP),
        "content_excerpt": _scrub_excerpt(content, _ACT_FILE_EXCERPT_CAP),
    }, content)
    original = {"kind": "file", "file": whole}
    if len(entries) > 1:
        whole["paths"] = [e["path"] for e in entries]
        paths = [_clip_units(p, _ACT_PATH_CAP) for p in whole["paths"][:_ACT_PATHS_MAX]]
        act["file"]["paths"] = paths
        while len(paths) > 1 and _wire_length(act) > _ACT_SERIALIZED_BUDGET:
            paths.pop()
        # Which file is deleted and which is written.
        if len({e["op"] for e in entries}) > 1:
            original["ops"] = [e["op"] for e in entries]
    text = _patch_text(tool_name, tool_input)
    if any(line.startswith("-") for line in text.split("\n")):
        original["patch"] = text
    return _bind_act(act, original)


def _read_tool_path(tool_input):
    return _file_tool_path(tool_input)


# Ordinary source and prose files are never a "secret file read", whatever
# their name says (src/lib/secrets-manager.ts, docs/tokens.md): reads are the
# most frequent call an agent makes and stay unsent for speed.
_NOT_SECRET_READ_EXTS = (
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rb", ".go", ".rs",
    ".java", ".kt", ".swift", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".php",
    ".md", ".mdx", ".rst", ".html", ".css", ".scss", ".vue", ".svelte", ".pub",
)
# Credential stores the substring test in _is_sensitive_path does not name.
_CREDENTIAL_STORE_TAILS = (
    "/.npmrc", "/.netrc", "/.pgpass", "/.git-credentials", "/.pypirc",
    "/.docker/config.json", "/.kube/config", "/.aws/credentials",
    "/.config/gh/hosts.yml",
)
_SSH_PRIVATE_KEY_RE = re.compile(r"(?:^|/)id_(?:rsa|dsa|ecdsa|ed25519)$")


def _is_secret_read_path(path):
    """True when reading *path* reads secret material: the hook's own
    sensitive-path test (placeholders such as .env.example exempt), minus
    source and prose files, plus the credential stores that test misses."""
    if not isinstance(path, str) or not path:
        return False
    norm = path.replace("\\", "/")
    lower = norm.lower()
    if is_placeholder_path(norm) or lower.endswith(_NOT_SECRET_READ_EXTS):
        return False
    if _is_sensitive_path(norm):
        return True
    anchored = lower if lower.startswith("/") else "/" + lower
    if anchored.endswith(_CREDENTIAL_STORE_TAILS):
        return True
    return bool(_SSH_PRIVATE_KEY_RE.search(lower))


# --- local secret scan -------------------------------------------------------
# Finds secret VALUES in what is about to leave the machine, masks them, and
# counts them. Only the count is ever sent (act.tool.secrets_found /
# act.secrets_found). It is the act scrubber above plus: more token shapes,
# assignments and headers, passwords in commands and addresses, everything
# under a secret-named key, and the literal values of this machine's own
# secrets (secret-named environment variables and the project's .env files).
#
# Two rules shape every pattern below:
#   - Text that DOES something must survive (rm -rf ~, DROP TABLE users): the
#     server judges the call by it. A value ends where a command would begin.
#   - Repeats are bounded, or cannot start again inside their own match, so the
#     time stays linear in the text whatever the text is.

_REDACTED = "[REDACTED]"
_SECRETS_FOUND_MAX = 100000  # the server refuses a larger count
_URL_SCAN_CAP = 64 * 1024

_SECRET_TOKEN_PATTERNS = [
    re.compile(r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|\Z)", re.DOTALL),
    re.compile(r"oc_live_[A-Za-z0-9_-]+"),
    re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}"),
    re.compile(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{4,}"),
    re.compile(r"\bwhsec_[A-Za-z0-9]{8,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"\bglpat-[A-Za-z0-9_-]{16,}"),
    re.compile(r"\bnpm_[A-Za-z0-9]{20,}"),
    re.compile(r"\bSG\.[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]{16,}"),
    re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{8,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{20,}"),
    re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{10,512}\.[A-Za-z0-9_-]{10,8192}\.[A-Za-z0-9_-]{5,1024}"),
    re.compile(r"\b[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])"),  # Telegram bot
]

# --- names

_SECRET_NAME_END_RE = re.compile(
    r"(?:pass(?:word|wd|phrase|code)s?|(?:^|[^a-z]|db|user|root|admin|smtp|redis|mysql)pass|pwd|secrets?|"
    r"api_?keys?|access_?keys?|private_?keys?|credentials?|creds|"
    r"(?:encryption|signing|master|session|service|deploy|account|storage)_?key|"
    r"authorization|bearer|token|jwt|cookies?|(?:^|_)(?:otp|totp|cvv|cvc))$",
    re.IGNORECASE)
_SECRET_NAME_INNER_RE = re.compile(
    r"(?:secret|token|password|api_?key|private_?key|access_?key)_", re.IGNORECASE)
_SECRET_TOKENS_NAME_RE = re.compile(
    r"(?:api|access|refresh|auth|bot|bearer|session|secret|personal|deploy)_tokens$", re.IGNORECASE)
# Names that contain a secret word and are not credentials: paging and usage
# tokens, and names OF a secret (its id, path, url, header) rather than its value.
_NOT_SECRET_NAME_RE = re.compile(
    r"^(?:next|prev|previous|page|continuation|pagination|sync|resume|start|end|max|min|num|total|"
    r"input|output|prompt|completion|cache|csrf)(?:_?page)?_?tokens?$|tokens$|"
    r"_(?:count|limit|type|budget|usage|id|ids|name|names|arn|path|file|version|url|uri|endpoint|"
    r"header|field|param|env|var|prefix|length|expiry|expires|expires_in|ttl|scopes?|stdin|"
    r"policy|reset|rotation|manager|store|hint|strength|rules?|required|enabled|status|mode|format|"
    r"algorithm|provider|engine|symbol|address|decimals|amount|index|in|out|at)$",
    re.IGNORECASE)
# STRIPE_KEY=...: an environment name ending in KEY, other than the open kinds.
_ENV_KEY_NAME_RE = re.compile(
    r"^(?!.*(?:PUBLIC|PUBLISHABLE|ANON|PRIMARY|FOREIGN|SORT|CACHE|PARTITION|ISSUE|OBJECT|HOT|ROW)_KEY$)"
    r"[A-Z][A-Z0-9_]{0,80}_KEY$")
_AUTH_NAME_RE = re.compile(r"(?:^|_)auth$", re.IGNORECASE)
_PASSWORD_NAME_RE = re.compile(r"pass|pwd", re.IGNORECASE)
_CAMEL_BOUNDARY_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
_SECRET_WORD_RE = re.compile(r"secret|token|pass|pwd|key|credential|authorization|bearer", re.IGNORECASE)
_NAME_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"

# --- values

# A reference to a secret is not the secret: $TOKEN, ${TOKEN}, <token>,
# {{token}}, process.env.X, an already-masked value. In running text only the
# start of the value is known, so the start decides.
_NOT_A_SECRET_VALUE_RE = re.compile(
    r"^(?:\[REDACTED|\$(?:[A-Z_][A-Z0-9_]*(?![\w])|[a-z_]+(?![\w])|env:|\{|\(|$)|`|<|\{\{|\{[A-Za-z_]\w*\}|%7B|%24|"
    r"\*{3,}|(?i:process\.env|os\.environ|import\.meta\.env|env\.|(?:null|none|nil|true|false|undefined)$))")
# As the whole value of an argument it must be a reference from start to end.
_REFERENCE_RE = re.compile(
    r"\[REDACTED\]|\$(?:[A-Z_][A-Z0-9_]*|[a-z_]+|env:\w+)|\$\{(?:env:)?\w+\}|\$?\{\{[^{}\n]{1,200}\}\}|%[A-Z_][A-Z0-9_]*%|"
    r"<[A-Za-z][\w ./-]{0,60}>|\*{3,}|(?:process\.env|os\.environ|import\.meta\.env|env|secrets|vars?)[.\[][\w.\[\]\"']{1,120}|"
    r"op://\S{1,300}|arn:aws[\w-]*:(?:secretsmanager|ssm|kms):\S{1,300}|(?i:null|none|nil|true|false|undefined)")
_ENV_NAME_RE = re.compile(r"[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+")
# Words that say how to sign in, or what a field holds, not the credential.
_SETTING_WORDS = frozenset((
    "include omit same-origin inherit auto default required optional basic bearer digest ntlm oauth oauth2 oidc saml "
    "sso jwt iam apikey api_key api-key anonymous enabled disabled password token public private env environment "
    "string str text varchar char bytes int integer number boolean bool any unknown object array hashed secret "
    "secretstr yes no on off").split())
_CODE_PATH_RE = re.compile(r"[A-Za-z_$][A-Za-z_$]*(?:\.[A-Za-z_$][A-Za-z_$]*)+")
# A quoted value that is itself a command or a statement is evidence.
_DESTRUCTIVE_TEXT_RE = DESTRUCTIVE_TEXT
_SQL_TEXT_RE = re.compile(
    r"\s*(?:--[^\n]{0,500}\n\s*){0,20}(?:select\b[^;]{1,2000}?\bfrom|insert\s+into|update\s+\S{1,200}\s+set|delete\s+from|"
    r"(?:create|alter|drop)\s+(?:or\s+replace\s+)?(?:table|user|role|database|schema|login|view|function|extension)|"
    r"with\s+\w{1,100}\s+as|grant\s|revoke\s|merge\s+into)\b", re.IGNORECASE)

# --- places a secret sits in text

_BEARER_RE = re.compile(r"(Authorization[\"']?[ \t]{0,8}:[ \t]{0,8}[\"']?)?\bBearer[ \t]{1,8}([A-Za-z0-9._~+/=-]+)", re.IGNORECASE)
_BASIC_RE = re.compile(r"\bBasic[ \t]{1,8}([A-Za-z0-9+/]{8,2048}={0,2})")
# scheme://user:password@host. The password may hold "@"; it may hold "/", "?"
# and "#" too unless what follows ":" is a port.
_URL_PASSWORD_RE = re.compile(
    r"(://[^/\s:\"'<>`]{0,256}:)(?:([^\s/?#\"'<>`]{1,512})@|(?!\d{1,5}(?:[/?#\s\"']|$))([^\s@\"'<>`]{1,512})@)")
_HTTP_URL_RE = re.compile(r"\b(?:https?|wss?)://(?:[^\s\"'<>`|$]|\$(?!\())+", re.IGNORECASE)
_SLACK_HOOK_RE = re.compile(r"(\bhooks\.slack\.com/[a-z]{1,20}/)([^\s\"'<>`?#]+)", re.IGNORECASE)
_TELEGRAM_PATH_RE = re.compile(r"(/bot)([0-9]{3,20}(?::|%3A)[A-Za-z0-9_-]{3,})", re.IGNORECASE)
_HEADER_RE = re.compile(
    r"(?<![\w-])((?:proxy-)?authorization|(?:set-)?cookie|x-[a-z0-9-]{1,60})(\\?[\"']?[ \t]{0,3}:[ \t]{0,3}\\?[\"']?)"
    r"((?:[!#$%&*+.^\w|~-]{1,128}=[^\s;\"'\\<>`]*)(?:;[ \t]*[!#$%&*+.^\w|~-]{1,128}=[^\s;\"'\\<>`]*)*|"
    r"(?:(?:basic|token|apikey|api-key|key|digest|negotiate)[ \t]{1,3})?[^\s\"'\\;|<>`]+)", re.IGNORECASE)
_AWS_SIGNATURE_RE = re.compile(r"(\bSignature=)([0-9A-Fa-f]{32,})")
_QUOTED = r"\"([^\"\n]{1,500})\"|'([^'\n]{1,500})'"
_LONG_FLAG_RE = re.compile(
    r"(?<![\w-])(--?(?:[a-z0-9]{1,20}[-_]){0,4}(?:password|passwd|pass|passphrase|passcode|token|secret|api[-_]?key|"
    r"access[-_]?key|secret[-_]?key|private[-_]?key)(?:[-_][a-z0-9]{1,20}){0,2})([ \t]{1,3}=[ \t]{1,3}|=|[ \t]{1,3})(?:" + _QUOTED + r"|([^\s\"';|&=][^\s\"';|&]*))",
    re.IGNORECASE)
_USER_FLAG_RE = re.compile(
    r"(?<![\w-])(?:-u|-U|--user|--proxy-user)(?:=|[ \t]{0,3})(?:\"[^\":\n]{0,128}:([^\"\n]{1,500})\"|"
    r"'[^':\n]{0,128}:([^'\n]{1,500})'|[^\s:\"']{0,128}:([^\s\"';|]+))")
_COOKIE_FLAG_RE = re.compile(r"(?<![\w-])(?:-b|--cookie)(?:=|[ \t]{0,3})(?:" + _QUOTED + r"|([^\s\"'=]{1,128}=[^\s\"']*))")
_P_JOINED_RE = re.compile(r"(?<![\w-])-p(?:" + _QUOTED + r"|([^\s\"';|&]+))")
_P_SPACED_RE = re.compile(r"(?<![\w-])-(?:p|a)[ \t]{1,3}(?:" + _QUOTED + r"|([^\s\"';|&-][^\s\"';|&]*))")
_BODY_FLAG_RE = re.compile(r"(?<![\w-])(?:-b|--body)(?:=|[ \t]{0,3})(?:" + _QUOTED + r"|([^\s\"';|&]+))")
_SQL_PASSWORD_RE = re.compile(
    r"(\b(?:password|passwd|identified\s{1,3}by(?:\s{1,3}password)?)\s{1,3}[EN]?')([^'\n]{1,500})(?=')", re.IGNORECASE)
_SQL_INSERT_RE = re.compile(r"\binsert\s{1,5}into\s{1,5}[^\s(]{1,200}\s{0,5}\(([^()]{1,2000})\)\s{0,5}values\b", re.IGNORECASE)
_ASSIGN_WORD = (r"password|passwd|passphrase|passcode|pwd|pass|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|"
                r"encryption[_-]?key|signing[_-]?key|credentials?|_key")
_ASSIGN_RE = re.compile(
    r"((?:" + _ASSIGN_WORD + r")[A-Za-z0-9_-]{0,24})(\\{0,3}[\"'`]?\]?)([ \t]{0,3}(?:=>|:=|={1,3}|:|%3D|%3A)[ \t]{0,3})"
    r"(?:(\\{0,3}\")([^\"\n]{0,2000})\"|(')([^'\n]{0,2000})'|(`)([^`\n]{0,2000})`|(\\{0,3}[\"'`]?)([^\s\"'`]+))",
    re.IGNORECASE)
_PROSE_RE = re.compile(
    r"\b((?:password|passwd|passphrase|passcode|secret|token|(?:api|access|secret|private) key)"
    r"(?: (?:for|of|to) [^\s:=]{1,60}(?: [^\s:=]{1,40})?)?(?: is[ \t:]| ?:| ?=)[ \t]{0,3})([^\s\"'`]+)", re.IGNORECASE)

# --- parts of a URL

_WHOLE_URL_RE = re.compile(r"\s*(?:https?|wss?)://\S+\s*\Z", re.IGNORECASE)
_URL_SPLIT_RE = re.compile(r"([A-Za-z][A-Za-z0-9+.-]{0,30}://|//)?([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?\Z", re.DOTALL)
_URL_SECRET_PARAMS = frozenset((
    "sig", "signature", "x_amz_signature", "x_goog_signature", "x_oss_signature", "x_amz_security_token",
    "hmac", "sas", "sessionid", "session_id", "jsessionid", "phpsessid", "x_auth"))
# Often a credential, often an ordinary word: the value decides.
_URL_MAYBE_SECRET_PARAMS = frozenset(("key", "auth", "code", "k", "access", "ticket", "assertion", "sid", "session"))
_WEBHOOK_SEGMENTS = frozenset(("webhook", "webhooks", "hook", "hooks", "incomingwebhook", "webhookb2"))


def _norm_name(name):
    return _CAMEL_BOUNDARY_RE.sub("_", str(name or "")).replace("-", "_").strip("_ $@")


def _not_a_secret(value):
    return bool(_NOT_A_SECRET_VALUE_RE.match(value)) or _is_placeholder(value)


def _is_secret_value(value):
    v = str(value or "").strip().strip("\"'")
    return len(v) >= 6 and not v.isdigit() and not _not_a_secret(v)


def _is_secret_name(name):
    n = _norm_name(name)
    if not n:
        return False
    if _SECRET_TOKENS_NAME_RE.search(n):
        return True
    if _NOT_SECRET_NAME_RE.search(n):
        return False
    return bool(_SECRET_NAME_END_RE.search(n) or _SECRET_NAME_INNER_RE.search(n)
                or _ENV_KEY_NAME_RE.match(str(name)))


def _is_reference(value):
    """The whole value points at a secret kept elsewhere, or names one."""
    v = value.strip()
    if not v or _REFERENCE_RE.fullmatch(v) or _is_placeholder(v):
        return True
    return bool(_ENV_NAME_RE.fullmatch(v)) and _is_secret_name(v)


def _token_like(value):
    """Letters mixed with digits or symbols: a word somebody made up, not one
    out of a sentence or a line of code."""
    v = value
    if len(v) < 6 or not any(c.isalpha() for c in v):
        return False
    if any(c.isdigit() for c in v):
        return True
    if any(c in "!@#$%^&*+=~?" for c in v):
        return True
    return len(v) >= 16 and v.isalnum() and _case_mix(v)


def _case_mix(run):
    upper = sum(1 for c in run if c.isupper())
    return 0.25 <= upper / len(run) <= 0.75


def _looks_random(text):
    """A long generated string (a key, a hash, a UUID, a document id), as
    opposed to a slug made of words."""
    if len(text) < 20:
        return False
    text = text[:2048]
    random_chars = 0
    for run in re.split(r"[^A-Za-z0-9]+", text):
        size = len(run)
        if size < 4 or run.isdigit():
            continue
        if run.isalpha():
            if size >= 20 and _case_mix(run):
                random_chars += size
            continue
        kinds = ["d" if c.isdigit() else "u" if c.isupper() else "l" for c in run]
        turns = sum(1 for a, b in zip(kinds, kinds[1:]) if a != b)
        if turns >= 3 or (size >= 16 and turns >= 2):
            random_chars += size
    return random_chars >= 12


def _plain_config_value(value):
    """True for a value that is configuration, not a credential: a URL with no
    password in it, a path, a number, a word."""
    v = value.strip()
    if len(v) < 8 or any(c.isspace() for c in v):
        return True
    if v.startswith(("/", "./", "~", "http://", "https://")) and "@" not in v:
        return True
    return v.isdigit() or v.isalpha()


def _env_file_pairs(path):
    """NAME=value pairs of one dotenv file, or [] when it cannot be read."""
    pairs = []
    try:
        if not os.path.isfile(path) or os.path.getsize(path) > 64 * 1024:
            return pairs
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, _, val = line.partition("=")
                key = key.strip()
                if key.startswith("export "):
                    key = key[7:].strip()
                pairs.append((key, val.strip().strip("\"'")))
    except Exception:
        return []
    return pairs


_KNOWN_SECRET_VALUES = None
_PROJECT_ENV_FILES = (".env", ".env.local", ".env.production", ".env.development")


def _known_secret_values():
    """Literal secret values this machine holds, longest first: the values of
    secret-named environment variables and of secret-named keys in the
    project's dotenv files. Read to be RECOGNISED in outbound text; they are
    never sent, logged or written anywhere. Cached for the process (one tool
    call)."""
    global _KNOWN_SECRET_VALUES
    if _KNOWN_SECRET_VALUES is not None:
        return _KNOWN_SECRET_VALUES
    values = set()
    try:
        # One cheap word test per variable before the full name test: a
        # developer shell carries a couple of hundred variables and this runs
        # on every sent WebFetch, MCP call and sub-agent spawn.
        pairs = [(k, os.environ.get(k, "")) for k in os.environ
                 if _SECRET_WORD_RE.search(k) and k not in ("PWD", "OLDPWD")]
        if _HOOK_CWD:
            for fname in _PROJECT_ENV_FILES:
                pairs.extend(_env_file_pairs(os.path.join(_HOOK_CWD, fname)))
        for key, val in pairs:
            if len(values) >= 200:
                break
            if _is_secret_name(key) and not _plain_config_value(val) and _is_secret_value(val):
                values.add(val)
    except Exception:
        pass
    _KNOWN_SECRET_VALUES = sorted(values, key=len, reverse=True)
    return _KNOWN_SECRET_VALUES


# Something inside a value that runs: a command substitution, a redirection, an
# escaped line break. A person approves the masked copy, so the mask stops there.
_RUNS_IN_QUOTES_RE = re.compile(r"[$<>]\(|`")
_RUNS_RE = re.compile(r"\$\(|[<>`]|\\[nrtcxu0-7]")


def _runs_at(value, quoted):
    """Where in the value something starts that runs, or its length."""
    found = (_RUNS_IN_QUOTES_RE if quoted else _RUNS_RE).search(value)
    return found.start() if found else len(value)


def _mask_found_group(match, counter, first=1):
    """Mask the one group from `first` on that matched, keep the rest."""
    for group in range(first, match.re.groups + 1):
        value = match.group(group)
        if value is None:
            continue
        if _not_a_secret(value):
            return match.group(0)
        counter[0] += 1
        whole, base = match.group(0), match.start()
        quoted = match.start(group) > 0 and match.string[match.start(group) - 1] in "\"'"
        end = match.start(group) + _runs_at(value, quoted)
        return whole[:match.start(group) - base] + _REDACTED + whole[end - base:]
    return match.group(0)


def _mask_bearer(match, counter):
    """`Authorization: Bearer <token>`. Without the header the word may be a
    plain value (`x=Bearer reboot` runs reboot), so there only a long token is
    masked, by the same rule as command_mask.py."""
    value = match.group(2)
    if not match.group(1):
        head = re.match(r"[A-Za-z0-9._-]*", value).group(0)
        long_token = len(head) >= 16 and any(c.isdigit() for c in head)
        if not long_token and (value[0] in "/.~" or not _looks_random(value)):
            return match.group(0)
    return _mask_found_group(match, counter, 2)


def _mask_basic(match, counter):
    """`Basic <base64 of user:password>`, not "Basic authentication"."""
    try:
        text = match.group(1)
        plain = base64.b64decode(text + "=" * (-len(text) % 4), validate=True)
    except Exception:
        return match.group(0)
    return _mask_found_group(match, counter) if b":" in plain and plain.isascii() else match.group(0)


def _in_command(match, words):
    """The flag belongs to one of these programs: its name stands earlier in
    the same command."""
    before = match.string[max(0, match.start() - 200):match.start()]
    for sep in "\n;|&":
        before = before[before.rfind(sep) + 1:]
    return bool(words.search(before))


_CURL_RE = re.compile(r"\b(?:curl|wget|https?|xh|lftp)\b", re.IGNORECASE)
_MYSQL_RE = re.compile(r"\b(?:mysql|mariadb|mysqladmin|mysqldump|mysqlimport|mysqlsh|mycli|sshpass|7z|7za|unzip|zip)\b", re.IGNORECASE)
_LOGIN_RE = re.compile(r"\b(?:sshpass|redis-cli|valkey-cli|mongo|mongosh|mongodump|mongorestore|login)\b", re.IGNORECASE)
_SECRET_SET_RE = re.compile(r"\bsecret\s{1,5}set\b", re.IGNORECASE)


def _mask_flag(match, counter, words):
    return _mask_found_group(match, counter) if _in_command(match, words) else match.group(0)


def _mask_long_flag(match, counter):
    name = match.group(1).lstrip("-")
    value = next(v for v in match.groups()[2:] if v is not None)
    if not _is_secret_name(name) and _norm_name(name).lower() != "pass":
        return match.group(0)
    if value.startswith("-") or value.startswith("id="):
        return match.group(0)  # the next flag; docker build --secret id=...
    return _mask_found_group(match, counter, 3)


def _mask_header(match, counter):
    name, sep, value = match.group(1).lower(), match.group(2), match.group(3)
    pairs = "=" in value and _HEADER_PAIR_RE.match(value)
    if _REDACTED in value:
        return match.group(0)
    end = _runs_at(value, True)
    value, tail = value[:end], value[end:]
    if "cookie" in name:
        held = [part.partition("=")[2] for part in value.split(";")] if pairs else [value]
        if all(_is_reference(v) for v in held) or not (pairs or _token_like(value)):
            return match.group(0)
        counter[0] += 1
        return match.group(1) + sep + _REDACTED + tail
    if name.startswith("x-") and not (_is_secret_name(name) or _AUTH_NAME_RE.search(_norm_name(name))):
        return match.group(0)
    scheme, _, rest = value.rpartition(" ")
    bare = rest if scheme else value
    if (_not_a_secret(bare) or bare.lower() in _SETTING_WORDS
            or (not name.startswith("x-") and not _token_like(bare))):
        return match.group(0)
    counter[0] += 1
    return match.group(1) + sep + (scheme + " " if scheme else "") + _REDACTED + tail


_HEADER_PAIR_RE = re.compile(r"[!#$%&*+.^\w|~-]{1,128}=")
_COMMAND_AFTER_RE = re.compile(r"[;|&)]+[a-z./~][\w./~-]{0,40}$|;[ \t]*[A-Za-z][\w ]{0,30}=")


def _value_end(value, shell=False):
    """Where an unquoted value stops: at "&" (the next form field), and at ";"
    or "|" when what follows starts a command or the next setting. `NAME=value`
    may be a line a shell runs: there it also stops at a redirection."""
    value = value[:_runs_at(value, not shell)]
    cut = value.find("&")
    if cut < 0:
        cut = len(value)
    for i, c in enumerate(value[:min(cut, 2048)]):
        if c in ";|" and (i + 1 == len(value) or _COMMAND_AFTER_RE.match(value, i)):
            cut = i
            break
    return cut


def _judge_assignment(name, sep, quoted, value, after, sql):
    """(mask, count) for the value of one NAME=value / name: value."""
    is_password = bool(_PASSWORD_NAME_RE.search(name))
    env_name = name.isupper()
    if not value or _not_a_secret(value):
        return False, False
    if value.lower() in _SETTING_WORDS:
        return False, False
    if quoted:
        if _DESTRUCTIVE_TEXT_RE.search(value):
            return False, False
        if any(c.isspace() for c in value) and not (is_password or env_name or _token_like(value.replace(" ", ""))):
            return False, False  # "token": "Paste your token here"
        return True, not sql
    if re.match(r"[A-Za-z_$][\w$.]{0,80}\(", value) or _CODE_PATH_RE.fullmatch(value):
        return False, False  # token = getToken(), password: req.body.password
    if sep in ("=", "%3D", "%3d"):
        if is_password or env_name:
            return True, not sql
        return (True, not sql) if _is_secret_value(value) else (False, False)
    if _token_like(value):
        return True, not sql
    if is_password or env_name:
        # A plain word: the value when the clause ends with it ("password:
        # correcthorse"), the next sentence when it goes on ("Reset the
        # password: run rm -rf ~").
        if after or value.isdigit():
            return True, not sql
    return False, False


_CLAUSE_END_RE = re.compile(r"[,.;)\]}\"'`]*(?:\s*$|[ \t]*[\r\n\"'`]|[ \t]+(?:and|then|for|on|at|as|with|to|in|user|username|host)\b)|[,;.)\]}]")


_PS_VARIABLE_RE = re.compile(r"\$[A-Za-z0-9_:{.\[\]]*\Z")


_SEPARATOR_THEN_COMMAND_RE = re.compile(r"[;&|]\s*[A-Za-z./~$]")
_STARTS_WITH_SEPARATOR_RE = re.compile(r"\s*[;&|]")
_PATH_START_RE = re.compile(r"\.{0,2}/|~")


def _quoted_value_may_run(match, group, code):
    """True when a shell may run what looks like a quoted value, so a person has
    to see it. command_mask.py leaves the same texts visible; without this the
    wider scan would mask them in a written file and in a tool's arguments."""
    if match.group(2) or match.group(3).strip() != "=":
        return False
    text, value = match.string, match.group(group)
    if _STARTS_WITH_SEPARATOR_RE.match(value):
        return True  # echo 'token='; reboot; echo ' done'
    if value.endswith("\\") and not _token_like(value[:-1]):
        return True  # token="a\";reboot;"
    if match.group(3)[0] == "=" and match.group(3) != "=" and (not _token_like(value) or _PATH_START_RE.match(value)):
        return True  # token= "reboot"
    if _SEPARATOR_THEN_COMMAND_RE.search(value) and code.runs_strings():
        return True  # eval token='x;reboot'
    if any(c.isspace() for c in value):  # ssh host token='x reboot'
        near = text[max(0, match.start() - 200):match.start()].rpartition("\n")[2] + text[match.start():match.end() + 100].partition("\n")[0]
        if RUNS_STRINGS.search(near):
            return True
    if _token_like(value) and not re.search(r"[\s./\\;&|]", value):
        return False  # a generated word is the secret, not the name of a command
    return code.shows(match.start(), match.group(1).lower(), value)


def _mask_assignment(match, counter, sql, code):
    text, start = match.string, match.start()
    head = text[max(0, start - 48):start]
    head = head[len(head.rstrip(_NAME_CHARS)):]
    word = match.group(1)
    full = (head + word).strip("-_")
    norm = _norm_name(full)
    if _NOT_SECRET_NAME_RE.search(norm) and not _SECRET_TOKENS_NAME_RE.search(norm):
        return match.group(0)
    if (word.lower().startswith(("pass", "_key")) and not word.lower().startswith(("password", "passwd", "passphrase", "passcode"))
            and not (_is_secret_name(full) or norm.lower() == "pass")):
        return match.group(0)
    group = next(g for g in (5, 7, 9, 11) if match.group(g) is not None)
    quoted = group != 11 or bool(match.group(10))
    value = match.group(group)
    shell = match.group(3) == "="
    if group == 9 and shell:
        return match.group(0)  # token=`reboot` runs reboot
    if group in (5, 7) and _quoted_value_may_run(match, group, code):
        return match.group(0)
    if group == 11 and not quoted and match.group(3).strip() == "=" and _PS_VARIABLE_RE.search(text[max(0, start - 100):start]):
        return match.group(0)  # PowerShell: $token = Restart-Computer runs it
    tail = ""
    if group == 11:
        cut = _value_end(value, shell)
        body = value[:cut].rstrip("" if "=" in match.group(3) and not quoted else ",.;)]}")
        if body.endswith(")") and "(" not in body:
            body = body.rstrip(")")
        value, tail = body, value[len(body):]
    else:
        value = value[:_runs_at(value, True)].rstrip("\\")
        tail = match.group(group)[len(value):]
    sep = match.group(3)
    after = _CLAUSE_END_RE.match(text, match.start(group) + len(value)) is not None if group == 11 else True
    mask, count = _judge_assignment(full, sep, quoted, value, after, sql)
    if not mask:
        return match.group(0)
    if count:
        counter[0] += 1
    base = match.start()
    whole = match.group(0)
    return whole[:match.start(group) - base] + _REDACTED + tail + whole[match.end(group) - base:]


def _mask_prose(match, counter):
    value = match.group(2)
    body = value.rstrip(",.;:)]}")
    cut = _value_end(body, match.group(1).endswith("="))
    body = body[:cut]
    if (_not_a_secret(body) or not _token_like(body) or _CODE_PATH_RE.fullmatch(body)
            or re.match(r"[A-Za-z_$][\w$.]{0,80}\(", body) or "://" in body or body.startswith(("/", "~", "./"))):
        return match.group(0)
    counter[0] += 1
    return match.group(1) + _REDACTED + value[len(body):]


def _mask_insert_literals(text):
    """INSERT INTO users (email, password) VALUES ('a', 'b'): which literal is
    the password is a matter of counting columns, so every one is masked."""
    match = _SQL_INSERT_RE.search(text)
    if not match or not any(_is_secret_name(c.strip(" \t\r\n\"`[]")) for c in match.group(1).split(",")):
        return text
    return text[:match.end()] + re.sub(r"'(?:[^'\n]|''){1,500}'", "'" + _REDACTED + "'", text[match.end():])


def _mask_live_secrets(text):
    """The certain part of the scan: this machine's own secret values and the
    shapes only a real key has. Returns (text, count)."""
    counter = [0]

    def count_one(match):
        if _is_placeholder(match.group(0)):
            return match.group(0)
        counter[0] += 1
        return _REDACTED

    for value in _known_secret_values():
        quoted = urllib.parse.quote(value, safe="")
        if value in text or (quoted != value and quoted in text):
            counter[0] += 1
            text = text.replace(value, _REDACTED).replace(quoted, _REDACTED)
    for pattern in _SECRET_TOKEN_PATTERNS:
        text = pattern.sub(count_one, text)
    return text, counter[0]


def _scrub_and_count(text, _urls=True):
    """Return (scrubbed_text, secrets_found). Everything _scrub_act_text masks
    is masked here too; the count is how many secret VALUES were removed.
    Inside a SQL statement an assignment is masked and not counted: a password
    column written to its own database is not a secret on its way out."""
    if not text or not isinstance(text, str):
        return text, 0
    text, live = _mask_live_secrets(text)
    counter = [live]
    if "://" in text:
        text = _URL_PASSWORD_RE.sub(lambda m: _mask_found_group(m, counter, 2), text)
    text = _BEARER_RE.sub(lambda m: _mask_bearer(m, counter), text)
    text = _BASIC_RE.sub(lambda m: _mask_basic(m, counter), text)
    text = _SLACK_HOOK_RE.sub(lambda m: _mask_found_group(m, counter, 2), text)
    text = _TELEGRAM_PATH_RE.sub(lambda m: _mask_found_group(m, counter, 2), text)
    text = _AWS_SIGNATURE_RE.sub(lambda m: _mask_found_group(m, counter, 2), text)
    text = _HEADER_RE.sub(lambda m: _mask_header(m, counter), text)
    if "-" in text:
        text = _LONG_FLAG_RE.sub(lambda m: _mask_long_flag(m, counter), text)
        for pattern, words in ((_USER_FLAG_RE, _CURL_RE), (_COOKIE_FLAG_RE, _CURL_RE), (_P_JOINED_RE, _MYSQL_RE),
                               (_P_SPACED_RE, _LOGIN_RE), (_BODY_FLAG_RE, _SECRET_SET_RE)):
            if words.search(text):
                text = pattern.sub(lambda m, w=words: _mask_flag(m, counter, w), text)
    sql = bool(_SQL_TEXT_RE.match(text))
    uncounted = [0]
    if "'" in text:
        text = _SQL_PASSWORD_RE.sub(lambda m: _mask_found_group(m, uncounted if sql else counter, 2), text)
        if sql:
            text = _mask_insert_literals(text)
    code = CodeInValues(text)
    text = _ASSIGN_RE.sub(lambda m: _mask_assignment(m, counter, sql, code), text)
    text = _PROSE_RE.sub(lambda m: _mask_prose(m, counter), text)
    if _urls and "://" in text:
        def mask_url(match):
            scrubbed, found = _scrub_url(match.group(0), whole=False)
            counter[0] += found
            return scrubbed
        text = _HTTP_URL_RE.sub(mask_url, text)
    return _scrub_act_text(text), counter[0]


def _scrub_url_param(piece, whole):
    """One `name=value` of a query string or fragment -> (text, found)."""
    name, eq, value = piece.partition("=")
    if not eq:
        # A name with no value, or a bare value.
        return (_REDACTED if _looks_random(name) else piece), 0
    if not value or value == _REDACTED:
        return piece, 0
    plain = urllib.parse.unquote_plus(value)
    norm = _norm_name(urllib.parse.unquote_plus(name)).lower()
    found = 0
    if _REDACTED not in value and not _is_reference(plain):
        if norm in _URL_SECRET_PARAMS or _is_secret_name(norm):
            found = 1
        elif norm in _URL_MAYBE_SECRET_PARAMS:
            found = 1 if len(plain) >= 8 and _token_like(plain) else 0
        if not found and ("=" in plain or "://" in plain):
            found = _scrub_and_count(plain, _urls=False)[1]  # ?next=https://user:pass@host
    if whole or found or _looks_random(plain):
        value = _REDACTED
    return (_REDACTED if _looks_random(name) else name) + "=" + value, found


def _scrub_url_params(text, whole):
    out, found = [], 0
    for part in re.split(r"([&;])", text):
        if part and part not in "&;":
            part, n = _scrub_url_param(part, whole)
            found += n
        out.append(part)
    return "".join(out), found


def _scrub_url_path(path, host):
    out, found, before = [], 0, ""
    hook_host = host.endswith(("hooks.slack.com", "webhook.office.com"))
    for i, segment in enumerate(path.split("/")):
        plain = urllib.parse.unquote(segment)
        if segment and _REDACTED not in segment:
            random = _looks_random(plain)
            if (hook_host and i > 1) or (random and before in _WEBHOOK_SEGMENTS):
                # The path of a webhook IS its password; count it once.
                found += 0 if _REDACTED in out else 1
                segment = _REDACTED
            elif random and _is_secret_name(before):
                found += 1
                segment = _REDACTED
            elif random:
                segment = _REDACTED
            elif ";" in segment and "=" in segment:
                head, _, params = segment.partition(";")
                params, n = _scrub_url_params(params, True)
                found += n
                segment = head + ";" + params
        out.append(segment)
        # /webhooks/<numeric id>/<token>: the word still speaks for the token
        if not (plain.isdigit() and before in _WEBHOOK_SEGMENTS):
            before = plain.lower()
    return "/".join(out), found


def _scrub_url(url, whole=True):
    """(scrubbed URL, secrets_found). Scheme, host, path and the NAMES of query
    parameters stay, because the server decides by them; userinfo, long random
    path segments and query values do not. Only a value that is a credential
    (by its name, its shape or its place) is counted: an ordinary search term
    or document id is masked and adds nothing.

    whole=False is for a URL inside a longer text: ordinary query values stay
    there, since they can be part of what a command does."""
    if whole:
        url = url.strip()[:_URL_SCAN_CAP]
        url, found = _scrub_and_count(url, _urls=False)
    else:
        found = 0
    match = _URL_SPLIT_RE.match(url)
    if not match:
        return _REDACTED, found
    scheme, authority, path, query, fragment = (g or "" for g in match.groups())
    userinfo, at, host = authority.rpartition("@")
    if at:
        if _REDACTED not in userinfo and (_token_like(userinfo) or len(userinfo) >= 12) and not _is_reference(userinfo):
            found += 1
            userinfo = _REDACTED
        elif whole:
            userinfo = _REDACTED
    path, n = _scrub_url_path(path, host.lower())
    found += n
    if query:
        query, n = _scrub_url_params(query[1:], whole)
        query, found = "?" + query, found + n
    if fragment:
        if "=" in fragment:
            fragment, n = _scrub_url_params(fragment[1:], whole)
        else:
            fragment, n = _scrub_url_path(fragment[1:], "")
        fragment, found = "#" + fragment, found + n
    return scheme + userinfo + at + host + path + query + fragment, found


_SCRUBBED_INPUT_MEMO = None

# {"key": "STRIPE_SECRET_KEY", "value": "..."}: the last word of the key that
# holds the name, and of the key that holds the value.
_PAIR_NAME_WORDS = frozenset(("key", "name", "variable", "var", "env", "field", "header", "param", "parameter",
                              "property", "setting", "option", "attribute", "k", "n"))
_PAIR_VALUE_WORDS = frozenset(("value", "values", "val", "v", "content", "contents", "data", "text", "default",
                               "string", "plaintext", "payload", "body", "input"))
# What a browser tool types into, in words or as a selector.
_PAIR_ELEMENT_WORDS = frozenset(("element", "selector", "locator", "label", "placeholder", "name", "field"))
_ELEMENT_SECRET_RE = re.compile(
    r"\b(?:password|passwd|passphrase|passcode|secret|api[ _-]?key|access[ _-]?token|one[ _-]?time code|otp)\b", re.IGNORECASE)
_SECRET_IDENTIFIER_RE = re.compile(r"[$@\w./:\[\]-]{1,200}")
_SECRET_TOOL_VERBS = frozenset(("set", "put", "create", "add", "update", "write", "upsert", "store", "rotate", "save", "change"))
_SECRET_TOOL_NOUNS = frozenset(("secret", "secrets", "password", "passwords", "credential", "credentials", "token", "apikey"))
_JSON_TYPES = frozenset(("string", "object", "number", "integer", "boolean", "array", "null"))
# Next to a credential under `auth`, these say which one it is.
_AUTH_PLAIN_KEYS = frozenset(("type", "kind", "scheme", "method", "user", "username", "host", "url", "region", "service", "provider"))


def _key_words(key):
    return _norm_name(key).lower().split("_")


def _names_a_secret(text):
    """The text is the name of a secret: DB_PASSWORD, stripe.apiKey, /prod/db/password."""
    t = text.strip()
    if not _SECRET_IDENTIFIER_RE.fullmatch(t):
        return False
    leaf = re.split(r"[/.:\[\]]+", t.rstrip("]"))[-1]
    norm = _norm_name(leaf)
    if not norm or _NOT_SECRET_NAME_RE.search(norm):
        return False
    if leaf.isupper():
        return _is_secret_name(leaf)
    bare = re.sub(r"(?:_(?:prod|production|dev|staging|live|test|old|new|base|value|[0-9]{1,4}))+$|[0-9]{1,4}$", "", norm.lower())
    return bool(_SECRET_NAME_END_RE.search(bare) or _AUTH_NAME_RE.search(bare))


def _pair_value_keys(item, secret_tool):
    """Keys of this object that hold the value of a secret named by another
    key of the same object."""
    if len(item) > 200:
        return ()
    words = {key: _key_words(key) for key in item}
    values = [key for key, w in words.items() if w[-1] in _PAIR_VALUE_WORDS]
    if not values:
        return ()
    if secret_tool:
        return values
    typed = [key for key in values if words[key][-1] in ("value", "val", "text", "input")]
    for key, w in words.items():
        text = item[key]
        if key in values or not isinstance(text, str):
            continue
        if len(w) > 1 and w[-1] in ("name", "id", "key", "path") and _SECRET_TOOL_NOUNS.intersection(w[:-1]):
            return values  # secret_name, secretId
        if w[-1] in _PAIR_NAME_WORDS and _names_a_secret(text):
            return values
        if typed and w[-1] in _PAIR_ELEMENT_WORDS and len(text) <= 200 and _ELEMENT_SECRET_RE.search(text):
            return typed
    return ()


def _scrub_key(key, state, out, random=False):
    """An argument name is text too. Two keys masked alike stay apart."""
    text = str(key)[:max(0, state["budget"])]
    state["budget"] -= len(text)
    text, found = _scrub_and_count(text)
    state["found"] += found
    if random and _looks_random(text):
        text = _REDACTED
    if text in out:
        n = 2
        while "%s (%d)" % (text, n) in out:
            n += 1
        text = "%s (%d)" % (text, n)
    return text


def _mask_leaves(value, state, depth, password=False, plain_keys=()):
    """Mask everything below a secret-named key, whatever its type or length.
    What stays: null and booleans, a reference to a secret ($TOKEN), a word
    that says how to sign in (credentials: "include"), a JSON Schema."""
    if depth >= 12:
        return "[nested too deep to scan]"
    if isinstance(value, dict):
        if value.get("type") in _JSON_TYPES if isinstance(value.get("type"), str) else False:
            if not any(_key_words(k)[-1] in _PAIR_VALUE_WORDS for k in value):
                return _scrub_tool_input(value, state, depth)[0]
        out = {}
        for key, item in value.items():
            name = _scrub_key(key, state, out, random=True)
            if _norm_name(key).lower() in plain_keys:
                out[name] = _scrub_tool_input(item, state, depth + 1)[0]
            else:
                out[name] = _mask_leaves(item, state, depth + 1, password, plain_keys)
        return out
    if isinstance(value, (list, tuple)):
        return [_mask_leaves(item, state, depth + 1, password, plain_keys) for item in value]
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, str) and (_is_reference(value) or (not password and value.strip().lower() in _SETTING_WORDS)):
        return value[:400]
    state["found"] += 1
    return _REDACTED


def _scrub_dict(value, state, depth):
    out = {}
    pair_values = _pair_value_keys(value, state["secret_tool"])
    for key, item in value.items():
        name = _scrub_key(key, state, out)
        norm = _norm_name(key)
        if _is_secret_name(key) or key in pair_values:
            out[name] = _mask_leaves(item, state, depth + 1, bool(_PASSWORD_NAME_RE.search(norm)) or key in pair_values)
        elif _AUTH_NAME_RE.search(norm):
            out[name] = _mask_leaves(item, state, depth + 1, plain_keys=_AUTH_PLAIN_KEYS)
        else:
            out[name] = _scrub_tool_input(item, state, depth + 1)[0]
            if norm.lower() == "tokens" and isinstance(out[name], list):
                # Counted by some tools, handed over by others.
                keep = [not (isinstance(t, str) and _token_like(t)) or _REDACTED in t for t in out[name]]
                state["found"] += keep.count(False)
                out[name] = [t if k else _REDACTED for t, k in zip(out[name], keep)]
    return out


def _scrub_list(value, state, depth):
    """A list, with the two shapes that carry a name and its value side by
    side: ["--password", "x"] and ["X-Api-Key", "x"]."""
    out, mask_next = [], False
    for i, item in enumerate(value):
        if mask_next and isinstance(item, (str, int, float)) and not str(item).startswith("-"):
            out.append(_mask_leaves(item, state, depth + 1, password=True))
            mask_next = False
            continue
        out.append(_scrub_tool_input(item, state, depth + 1)[0])
        mask_next = False
        if isinstance(item, str) and i + 1 < len(value) and len(item) <= 100:
            if item.startswith("-"):
                name = item.lstrip("-")
                mask_next = "=" not in name and (_is_secret_name(name) or name.lower() == "pass")
            elif len(value) == 2 and isinstance(value[1], str):
                mask_next = _names_a_secret(item) and _token_like(value[1])
    return out


def _is_secret_tool(tool_name):
    """set_secret, create_repository_secret, update_password: what it is handed
    as a value is one."""
    words = _key_words(str(tool_name or "").rsplit("__", 1)[-1])
    return bool(_SECRET_TOOL_VERBS.intersection(words) and _SECRET_TOOL_NOUNS.intersection(words))


def _scrub_tool_input(value, _state=None, _depth=0, tool_name=""):
    """Scrub everything in a tool input. Returns (copy, secrets_found).
    The top-level result is remembered for the object it was built from: one
    hook process handles one tool call and asks for it up to three times.

    Everything under a secret-named key (password, api_key, credentials, ...)
    is masked whole, and so is the value of an object that names a secret in
    one key and holds it in another ({"key": "DB_PASSWORD", "value": "x"}).
    Every other string, and every key, goes through _scrub_and_count. Scanning
    stops counting past _SECRET_SCAN_BUDGET characters; text beyond it is
    dropped from the copy, so nothing unscanned is sent."""
    global _SCRUBBED_INPUT_MEMO
    top = _state is None
    if top and _SCRUBBED_INPUT_MEMO is not None and _SCRUBBED_INPUT_MEMO[0] is value:
        return _SCRUBBED_INPUT_MEMO[1]
    state = _state if _state is not None else {
        "found": 0, "budget": _SECRET_SCAN_BUDGET, "secret_tool": _is_secret_tool(tool_name)}
    if isinstance(value, str):
        if state["budget"] <= 0:
            out = ""
        else:
            piece = value[:state["budget"]]
            state["budget"] -= len(piece)
            out, found = (_scrub_url if _WHOLE_URL_RE.match(piece) else _scrub_and_count)(piece)
            state["found"] += found
    elif _depth >= 12:
        out = "[nested too deep to scan]"
    elif isinstance(value, dict):
        out = _scrub_dict(value, state, _depth)
    elif isinstance(value, (list, tuple)):
        out = _scrub_list(value, state, _depth)
    else:
        out = value
    state["found"] = min(state["found"], _SECRETS_FOUND_MAX)
    if top:
        _SCRUBBED_INPUT_MEMO = (value, (out, state["found"]))
    return out, state["found"]


def _scrub_excerpt(content, cap):
    """File or script text for an act: the full scan, then the cap. Text far
    past the cap is never sent, so it is not scanned either."""
    return _clip_units(_scrub_and_count(content[:cap * 4])[0], cap)


def _file_act(file, content):
    """A file act. `secrets_found` counts the live keys in the content: the
    excerpt no longer shows them, and a key written into a served file is
    something the server decides on."""
    act = {"kind": "file", "file": file}
    live = _mask_live_secrets(content[:_SECRET_SCAN_BUDGET])[1] if content else 0
    if live:
        act["secrets_found"] = min(live, _SECRETS_FOUND_MAX)
    return act


def _wire_length(obj):
    """Length of obj as the server measures it: JSON.stringify(...).length,
    in UTF-16 code units."""
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), default=str)
    return len(text) + sum(1 for ch in text if ord(ch) > 0xFFFF)


def _fit_tool_act(act):
    """Shorten the input excerpt until the whole act fits the server ceiling."""
    for _ in range(8):
        over = _wire_length(act) - _ACT_SERIALIZED_BUDGET
        if over <= 0:
            break
        excerpt = act["tool"]["input_excerpt"]
        act["tool"]["input_excerpt"] = excerpt[:max(0, len(excerpt) - over - 16)]
    return act


def _build_tool_act(tool_name, tool_input):
    """The act for a tool with no shell command, file or URL of its own: an
    MCP call, a sub-agent spawn (Task, Agent), any other tool. The server
    gets the tool name, the arguments as scrubbed JSON, and how many secret
    values the scrub removed, so it can read what the call is about to do and
    know when secret material is about to leave through it. Fail-soft: any
    error means no act (the call is sent as it was before acts existed)."""
    try:
        scrubbed, found = _scrub_tool_input(
            tool_input if isinstance(tool_input, dict) else {}, tool_name=tool_name)
        text = json.dumps(scrubbed, ensure_ascii=False, separators=(",", ":"), default=str)
        full = json.dumps(tool_input, ensure_ascii=False, separators=(",", ":"), default=str)
        input_bytes = len(full.encode("utf-8", errors="ignore"))
        act = _fit_tool_act({
            "kind": "tool",
            "tool": {
                "name": _clip_units(str(tool_name), _ACT_TOOL_NAME_CAP),
                "input_excerpt": _clip_units(text, _ACT_TOOL_INPUT_CAP),
                # Size of the full arguments, so the server can tell when the
                # excerpt is not the whole input.
                "input_bytes": input_bytes,
                "secrets_found": found,
            },
        })
        return _bind_act(act, {"kind": "tool", "tool": {
            "name": str(tool_name), "input_excerpt": full, "input_bytes": input_bytes, "secrets_found": 0}})
    except Exception:
        return None


def _build_http_get_act(tool_input):
    """WebFetch as an http act: GET <scrubbed url>, plus secrets_found when
    the URL carried a secret value. None when there is no usable URL."""
    url = tool_input.get("url")
    if not isinstance(url, str) or not url.strip():
        return None
    scrubbed, found = _scrub_url(url)
    found = min(found, _SECRETS_FOUND_MAX)
    act = {"kind": "http", "request": {"method": "GET", "url": _clip_units(scrubbed, _ACT_URL_CAP)}}
    if found:
        act["secrets_found"] = found
    return _bind_act(act, {"kind": "http", "request": {"method": "GET", "url": url}})


# --- what the server has said it can read -------------------------------------

_ACT_CAPS_TTL_SECONDS = 15 * 60
_ACT_CAPS_KNOWN = ("tool", "file_read")


def _act_caps_cache_path():
    url_hash = hashlib.sha256(BASE_URL.encode("utf-8")).hexdigest()[:16]
    return os.path.join(tempfile.gettempdir(), "dashclaw_act_caps_" + url_hash)


def _server_act_caps():
    """Act capabilities the server advertised on a recent guard response
    (`act_capabilities`), e.g. {"file_read": True}. Empty when it advertised
    nothing, which is every server older than the advert.

    The cache can only ADD sends: a missing, stale or unreadable file means
    "nothing advertised", the behavior before these acts existed. Nothing here
    can switch off an act the hook sends by default."""
    try:
        with open(_act_caps_cache_path(), encoding="utf-8") as f:
            data = json.load(f)
        if time.time() - float(data.get("ts", 0)) < _ACT_CAPS_TTL_SECONDS:
            return {name: True for name in data.get("caps", []) if name in _ACT_CAPS_KNOWN}
    except Exception:
        pass
    return {}


def _remember_server_act_caps(guard_resp):
    """Record `act_capabilities` from a guard response. Best-effort."""
    try:
        advertised = guard_resp.get("act_capabilities")
        if not isinstance(advertised, list):
            return
        caps = sorted(name for name in advertised if name in _ACT_CAPS_KNOWN)
        path = _act_caps_cache_path()
        try:
            with open(path, encoding="utf-8") as f:
                current = json.load(f)
            fresh = time.time() - float(current.get("ts", 0)) < _ACT_CAPS_TTL_SECONDS / 2
            if fresh and current.get("caps") == caps:
                return
        except Exception:
            pass
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"ts": time.time(), "caps": caps}, f)
    except Exception:
        pass


def _evidence_send_reason(tool_name, tool_input):
    """Why a call in an ungoverned-by-default category is sent anyway, or None
    to leave it unsent (see EVIDENCE_SEND_RULES in tool_recognizer). Any error
    answers None: the call runs unsent, as it did before."""
    try:
        rule = evidence_send_rule(tool_name)
        if rule == "always":
            return "always"
        if rule == "secret_path":
            if (_is_secret_read_path(_read_tool_path(tool_input))
                    and _server_act_caps().get("file_read")):
                return "secret_read"
        elif rule == "secret_in_query":
            if _scrub_tool_input(tool_input, tool_name=tool_name)[1] > 0:
                return "secret_in_query"
    except Exception:
        pass
    return None


def _is_unknown_act_kind_rejection(guard_resp):
    """True for the 400 a server answers when it does not know the act kind:
    {"error": "Validation failed", "details": ["act.kind must be one of: ..."]}."""
    if not isinstance(guard_resp, dict) or guard_resp.get("decision"):
        return False
    details = guard_resp.get("details")
    if not isinstance(details, list):
        return False
    return any(isinstance(d, str) and d.startswith("act.kind must be one of") for d in details)


def _guard_check_with_act_fallback(context):
    """guard_check, then once more WITHOUT the act when the server refused the
    request only because it predates act kind "tool".

    A hook newer than its server must not break tool calls: an older
    validator answers HTTP 400 for the unknown kind, which main() treats as a
    refusal (exit 2). The retry sends exactly what the hook sent before the
    tool act existed, so the old server decides as it always did. Narrow on
    purpose: only kind "tool" (the one kind older servers reject), and only
    the unknown-kind message. Any other 400 keeps blocking, so a shell or file
    act can never be shed to get a weaker reading."""
    guard_resp = guard_check(context)
    act = context.get("act")
    if (isinstance(act, dict) and act.get("kind") == "tool"
            and _is_unknown_act_kind_rejection(guard_resp)):
        del context["act"]
        guard_resp = guard_check(context)
    return guard_resp


def _resolve_local_script_path(cand):
    """Resolve an exec candidate to an absolute path against _HOOK_CWD. No
    ledger lookup here — unlike script-then-execute, this covers ANY local
    script the command runs, not only ones this session wrote."""
    p = (cand or "").strip().strip("\"'")
    if not p:
        return None
    if not os.path.isabs(p):
        if not _HOOK_CWD:
            return None
        p = os.path.join(_HOOK_CWD, p)
    return os.path.normpath(p)


def _build_act_script(command):
    """Attach an excerpt of a locally executed script so the SERVER can grade
    the script's content, not just the command line that invoked it
    (2026-09-04 incident: `node tmp/tradesdesk-launch/domain-buy.mjs
    truckside.io` bought two domains — the purchase was inside the script,
    invisible to both this hook's command-text classification and the
    server's grading of the command text alone). Fail-soft: any error means
    no script key, never a broken act. The whole content comes back unmasked;
    _build_act masks and cuts it."""
    try:
        parsed = parse_command(command)
        for cand in extract_exec_candidates(parsed):
            resolved = _resolve_local_script_path(cand)
            if not resolved or not os.path.isfile(resolved):
                continue
            try:
                if os.path.getsize(resolved) > _ACT_SCRIPT_MAX_BYTES:
                    continue
            except OSError:
                continue
            script = {"path": resolved[:1024]}
            if not _is_sensitive_path(resolved):
                with open(resolved, encoding="utf-8", errors="replace") as f:
                    script["content_excerpt"] = f.read()
            return script
        return None
    except Exception:
        return None


def _fingerprint(original):
    """A digest of what was not sent as it is, keyed with the API key."""
    return "hmac-sha256:" + hmac.new(
        API_KEY.encode("utf-8"),
        ("dashclaw-act-v1\n" + original).encode("utf-8", "surrogatepass"), hashlib.sha256).hexdigest()


def _bound_goal(goal, tool_input):
    """The goal of a tool that sends no act, or one an older server refuses
    (kind "tool"). An approval then covers the goal text, so two calls whose goal does not show the whole input must not look the
    same: the end of the goal says which one it is. The `=` keeps the note from
    being read as a command word (commandShapeKey)."""
    shown = goal.endswith(": " + json.dumps(tool_input)) and len(goal) <= 2000
    if shown or not tool_input or not API_KEY:
        return _clip_units(goal, 2000)
    original = json.dumps(tool_input, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return _clip_units(goal, 1950) + " (fingerprint=" + _fingerprint(original)[-16:] + ")"


def _bind_act(act, original):
    """Tie the act that is sent to the original one. When masking or cutting hid
    anything, a fingerprint of the original, keyed with the API key, goes along:
    two calls that differ only inside a masked value never look the same to the
    server, so they never share an approval, and the value itself stays here.
    A typed "[REDACTED]" gets one too; the server accepts no approval without it."""
    if not API_KEY or (act == original and "[REDACTED]" not in json.dumps(act)):
        return act
    text = json.dumps(original, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return {**act, "fingerprint": _fingerprint(text)}


# What a file act already shows of a tool's input: the path and the new text.
_FILE_ACT_KEYS = ("file_path", "notebook_path", "path", "content", "new_source", "new_string")

# File tools whose other arguments decide what the call does (which cell, insert
# or delete, which text goes away). The act does not carry them, so its
# fingerprint does.
_WHOLE_INPUT_FILE_TOOLS = frozenset({"NotebookEdit", "write_file", "patch"})


def _with_unshown_input(original, tool_input, shown):
    """The original act plus the arguments the act that is sent leaves out."""
    rest = {k: v for k, v in tool_input.items() if k not in shown and v not in (None, "")}
    return {**original, "input": rest} if rest else original


def _build_act(tool_name, tool_input):
    """Evidence-first guard: attach the actual act (shell command / file
    write) so the server can classify it and fold the derived risk in,
    independent of this hook's own (also client-side, and therefore
    tamperable) classification. PowerShell rides the same shell path as Bash
    (see _enrich_tool). See
    docs/superpowers/specs/2026-07-05-evidence-first-guard.md.

    Every sent call carries an act (2026-12): Bash/PowerShell/terminal a shell
    act (`shell: "powershell"` when the tool is PowerShell); Write/Edit/
    MultiEdit/NotebookEdit/write_file/patch/apply_patch a file act (a patch
    over several files lists them in file.paths); WebFetch an http act (GET);
    a read tool a file act with op "read" when the server reads that; every
    other tool (MCP, Task/Agent, anything unknown) a `tool` act with a
    scrubbed excerpt of its arguments. None only when there is nothing to
    describe (empty command, file tool with no path)."""
    if tool_name in _SHELL_TOOLS:
        command = str(tool_input.get("command") or "")
        if not command:
            return None
        original = {"kind": "shell", "command": command}
        act = {"kind": "shell", "command": _clip_units(scrub_command_text(command), _ACT_COMMAND_CAP)}
        if tool_name in _ACT_SHELL_LANGUAGE:
            original["shell"] = act["shell"] = _ACT_SHELL_LANGUAGE[tool_name]
        script = _build_act_script(command)
        if script:
            original["script"] = script
            act["script"] = dict(script)
            if "content_excerpt" in script:
                act["script"]["content_excerpt"] = _scrub_excerpt(
                    script["content_excerpt"], _ACT_SCRIPT_EXCERPT_CAP)
        if tool_name == "terminal":
            original = _with_unshown_input(original, tool_input, ("command",))
        return _bind_act(act, original)
    patch_entries = _patch_entries(tool_name, tool_input)
    if patch_entries:
        return _build_patch_act(patch_entries, tool_name, tool_input)
    if tool_name in _FILE_TOOLS and (_file_tool_path(tool_input) or tool_name not in _HERMES_FILE_TOOLS):
        path = _file_tool_path(tool_input)
        if not path:
            # act.file.path is required non-empty server-side; omit act rather
            # than send a payload the server would 400 on (ACT_TOO_LARGE's
            # sibling validation error), which would break the tool call.
            return None
        content = str(_outbound_content(tool_name, tool_input) or "")
        original = {
            "kind": "file",
            "file": {
                "path": path,
                "content_excerpt": content,
                "bytes": len(content.encode("utf-8", errors="ignore")),
            },
        }
        act = _file_act(
            {**original["file"], "content_excerpt": _scrub_excerpt(content, _ACT_FILE_EXCERPT_CAP)}, content)
        if tool_name in _WHOLE_INPUT_FILE_TOOLS:
            original = _with_unshown_input(original, tool_input, _FILE_ACT_KEYS)
        return _bind_act(act, original)
    if tool_name == "WebFetch":
        act = _build_http_get_act(tool_input)
        if act:
            return act
    if tool_name in _READ_TOOLS:
        path = _read_tool_path(tool_input)
        # Only for a server that said it reads file.op: one that does not
        # would grade this read as a WRITE to the same path.
        if path and _server_act_caps().get("file_read"):
            original = {"kind": "file", "file": {"path": path, "op": "read"}}
            return _bind_act(
                {"kind": "file", "file": {"path": _clip_units(path, _ACT_PATH_CAP), "op": "read"}}, original)
    return _build_tool_act(tool_name, tool_input)


# The guard scorer matches systems_touched against a DECLARED-SYSTEM vocabulary
# (app/lib/guard/risk.ts): filesystem/shell are +5, database/production/postgres/
# neon/redis are +10. Our internal tool categories ("execution", "file_io", ...)
# share no word with that vocabulary, so forwarding the category raw made
# systemsTouchedFactors() return [] on every Claude Code tool call — the
# modifier was dead on this path and the server risk FLOOR was thinner than the
# design says. Map to the scorer's words instead. Categories with no declared
# system of their own stay empty: inventing one would inflate the floor on
# nothing. The category itself is still reported under context["tool"].
CATEGORY_SYSTEMS = {
    "execution": ["shell"],
    "file_io": ["filesystem"],
}


def _build_guard_context(tool_name, tool_info, enrichment, tool_input):
    """Assemble the guard context dict and forward the resolved target path."""
    context = {
        "action_type": enrichment["action_type"],
        "agent_id": AGENT_ID,
        "declared_goal": enrichment["declared_goal"],
        "risk_score": enrichment["risk_score"],
        "reversible": enrichment["reversible"],
        "systems_touched": list(CATEGORY_SYSTEMS.get(tool_info["category"], [])),
        "tool": {
            "name": tool_name,
            "category": tool_info["category"],
            "required_permission": tool_info["required_permission"],
        },
        "intel": enrichment.get("intel", {}),
        # Approvals lifecycle (roadmap v2.3): declare how long this hook will
        # poll for an approval, so a require_approval row gets a truthful
        # approval_expires_at stamp (server adds a retry grace on top).
        # Clamped to the server's accepted range (5..86400).
        "approval_wait_seconds": max(5, min(int(APPROVAL_TIMEOUT), 86400)),
        # Enforcement posture: tell the server how this hook will TREAT the
        # decision (enforce = blocks stop the tool call; observe = logged
        # only). Attribution-only server-side, but it is the ONLY way the
        # dashboard can show that an agent's blocks are not actually enforced.
        "enforcement_mode": HOOK_MODE,
        # No `confidence` here, on purpose: a PreToolUse event carries no
        # prediction from the model, so any value this hook sent would be a
        # fabricated one. Leave it unstated (the server's default 50).
    }
    # Governance SCOPE, the sibling blind spot to enforcement_mode. A category
    # this hook is not governing never reaches the server at all — main() exits
    # before the network call — so silence is indistinguishable from "that agent
    # did nothing". Declaring the gap on the calls we DO make is the only way
    # the operator ever finds out that Bash or file writes are running
    # unwatched. Omitted entirely at the default posture, so a healthy install
    # adds no bytes and raises no signal.
    ungoverned = ungoverned_default_categories()
    if ungoverned:
        context["ungoverned_categories"] = ungoverned
    # Forward the resolved target path (file tools, bash redirects) so a
    # protected_path guard policy can match it. Omitted when there is no path.
    if enrichment.get("target"):
        context["target"] = enrichment["target"]
    if enrichment.get("write_paths"):
        context["write_paths"] = enrichment["write_paths"]
    act = _build_act(tool_name, tool_input)
    if act:
        context["act"] = act
    return context


def _outbound_content(tool_name, tool_input):
    """Return the outbound file content for a file tool, or None."""
    patch_entries = _patch_entries(tool_name, tool_input)
    if patch_entries:
        return "\n".join(e["content"] for e in patch_entries if e["content"])
    if tool_name in ("Write", "write_file"):
        return tool_input.get("content")
    if tool_name in ("Edit", "patch"):
        return tool_input.get("new_string")
    if tool_name == "MultiEdit":
        edits = tool_input.get("edits") or []
        return "\n".join(str(e.get("new_string", "")) for e in edits if isinstance(e, dict))
    if tool_name == "NotebookEdit":
        return tool_input.get("new_source")
    return None


def _attach_autoscan_content(context, tool_name, tool_input):
    """Auto-scan: forward the outbound file content so the guard can secret-scan
    it (warn by default; hard-blocks only when the org sets DASHCLAW_AUTOSCAN_
    BLOCK). Capped to the guard schema's content limit. Best-effort — a failure
    here must never break the tool call."""
    try:
        content = _outbound_content(tool_name, tool_input)
        if content and tool_name in ("apply_patch", "patch", "write_file"):
            # Patches and Hermes writes were never sent before 2026-12: their
            # text goes out scrubbed. The other file tools send what the server scans.
            content = _scrub_and_count(str(content)[:_SECRET_SCAN_BUDGET])[0]
        if content:
            context["content"] = _clip_units(str(content), 50000)
    except Exception:
        pass


def _subagent_values(data):
    return data.get("agent_id"), data.get("agent_type")


def _is_swarm_call(subagent_id, subagent_type, tool_name):
    return bool(subagent_id or subagent_type or tool_name in ("Agent", "Task", "Workflow"))


def _has_subagent_provenance(subagent_id, subagent_type):
    return bool(subagent_id or subagent_type)


def _agent_name_for(subagent_type):
    return ("%s/%s" % (AGENT_ID, subagent_type)) if subagent_type else AGENT_ID


def _apply_distinct_subagent_id(context, subagent_type):
    if SUBAGENT_IDENTITY == "distinct" and subagent_type:
        context["agent_id"] = "%s:%s" % (AGENT_ID, _subagent_id_segment(subagent_type))


def _attach_harness_session(context):
    """v4.3 fleet attribution (verdict 1): stamp harness_session_id on EVERY
    record payload, not just swarm/subagent calls. Unlike swarm_id (spawn +
    subagent leaf calls only), this rides every governed action in the
    session so a fan-out's leaves and non-subagent actions can be joined as
    one unit at read time. Server-side this is a separate column from
    session_id (which stays in the sess_* DashClaw-session namespace) — see
    docs/superpowers/specs/2026-07-04-fleet-attribution.md. Capped to the
    server's accepted length (200 chars)."""
    if _SESSION_ID:
        context["harness_session_id"] = _SESSION_ID[:200]


# Read only the tail. A long session's transcript reaches many megabytes and
# this runs on EVERY governed tool call; the last assistant entry is at the end.
# No cache on purpose: this hook is a fresh process per tool call, so a module
# global would never be hit in production — a tail read is the whole cost.
_TRANSCRIPT_TAIL_BYTES = 256 * 1024

# Harness ids the installers write into `--agent-id` (cli/lib/*/install.js).
_KNOWN_HARNESSES = ("claude-code", "codex", "hermes", "openclaw")


def _harness_name(data):
    """Which harness is running this hook. The installer declares it through
    `--agent-id`; a custom agent id falls back on a Claude-Code-only stdin
    field, and an unrecognizable caller says so instead of guessing."""
    base = AGENT_ID.split(":", 1)[0].strip().lower()
    if base in _KNOWN_HARNESSES:
        return base
    if data.get("transcript_path"):
        return "claude-code"  # only Claude Code hands the hook a transcript
    return "unknown"


def _read_attestation(transcript_path):
    """Return (model, harness_version) from the last assistant entry, or ('', '').

    The acting model is not on hook stdin and not in the environment (probed
    2026-09-06: there is no CLAUDE_MODEL). The harness writes it per assistant
    entry in the session transcript, which is the only place it exists.

    This is ATTESTATION, not proof: the file is owned by the harness, so a
    hostile client could write anything into it. Same posture as
    enforcement_mode — attribution the operator can see, never an enforcement
    input. The server must never grant on the strength of this alone.
    """
    if not transcript_path:
        return "", ""
    try:
        size = os.path.getsize(transcript_path)
    except OSError:
        return "", ""

    model = version = ""
    try:
        with open(transcript_path, "rb") as fh:
            if size > _TRANSCRIPT_TAIL_BYTES:
                fh.seek(size - _TRANSCRIPT_TAIL_BYTES)
                fh.readline()  # discard the partial line the seek landed inside
            tail = fh.read().decode("utf-8", "replace")
        for line in reversed(tail.splitlines()):
            line = line.strip()
            if not line or '"assistant"' not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if entry.get("type") != "assistant":
                continue
            candidate = (entry.get("message") or {}).get("model")
            if candidate:
                model = str(candidate)[:128]
                version = str(entry.get("version") or "")[:64]
                break
    except (OSError, UnicodeError):
        return "", ""
    return model, version


def _attach_attestation(context, data):
    """Declare WHICH MODEL and WHICH HARNESS is making this call.

    The operator's trust in an agent is not a property of the agent alone: the
    same act is a different risk from a different model, and is only governable
    at all on a harness carrying this hook. Neither was visible to the guard
    before — guard_decisions recorded who and what, never by what.

    Rides context (already persisted as JSON on the decision row), so this
    needs no migration. Cooperative and caller-declared, like enforcement_mode.
    """
    context["harness"] = _harness_name(data)
    model, version = _read_attestation(data.get("transcript_path"))
    if model:
        context["attested_model"] = model
    if version:
        context["harness_version"] = version


def _attach_subagent_provenance(context, data, tool_name):
    """Sub-agent provenance. Claude Code puts agent_id / agent_type on hook stdin
    ONLY when the call fires inside a sub-agent. We keep the governed agent_id =
    the configured parent (sub-agents inherit the parent's pairing and policies,
    matching Claude Code's own model) and record the sub-agent as provenance
    DashClaw persists: a display name, a per-session swarm group, and intel. Spawn
    calls (Agent/Task/Workflow) are also tagged into the session swarm so the
    delegation and the delegated work group together in the ledger."""
    subagent_id, subagent_type = _subagent_values(data)
    if _is_swarm_call(subagent_id, subagent_type, tool_name) and _SESSION_ID:
        context["swarm_id"] = _SESSION_ID
    if not _has_subagent_provenance(subagent_id, subagent_type):
        return
    # In `distinct` mode the sub-agent gets its own composed agent_id so it is a
    # first-class fleet identity; the server falls back to the parent's pairing
    # for permission inheritance. Default `provenance` mode keeps agent_id = parent.
    _apply_distinct_subagent_id(context, subagent_type)
    context["agent_name"] = _agent_name_for(subagent_type)
    context["trigger"] = "subagent:%s" % (subagent_type or "unknown")
    context["intel"]["subagent"] = {"agent_id": subagent_id, "agent_type": subagent_type}
    # v4.3 verdict 2a: persist the subagent instance uuid so the read path can
    # join this leaf row against its spawn row's outcome_metadata.spawned_agent_uuid.
    if subagent_id:
        context["subagent_uuid"] = str(subagent_id)[:200]


def _warn_secret_scan(guard_resp, decision):
    """Auto-scan advisory: surface a visible warning when the guard detected a
    secret in the outbound content, even on allow (warn-by-default). A 'block'
    decision is handled by handle_block below."""
    try:
        scan = guard_resp.get("secret_scan") or {}
        if scan.get("detected") and decision != "block":
            # Category LABELS only (e.g. "api_key"), never matched content —
            # charset-restricted so a hostile server response can't smuggle
            # ANSI escapes or secret bytes into the operator's terminal.
            labels = {
                re.sub(r"[^A-Za-z0-9_-]", "", str(f.get("category", "secret")))[:32]
                for f in scan.get("findings", [])
            }
            cats = ", ".join(sorted(x for x in labels if x)) or "secret"
            log("[DashClaw] ⚠ Possible secret in this content (%s) — flagged by auto-scan. Review before it leaves your machine." % cats)
    except Exception:
        pass


def _warn_assumption_alerts(guard_resp):
    """Advocate v2a: an operator invalidated an assumption this agent recorded.
    Advisory only — printed even on allow, never changes the decision. After
    surfacing, acknowledge (mark the inbox message read) so the alert stops
    riding future guard responses. The ack is the ONLY extra HTTP call and it
    fires solely when alerts are present, so the common path stays single-call."""
    try:
        alerts = guard_resp.get("assumption_alerts") or []
        if not alerts:
            return
        message_ids = []
        for a in alerts[:3]:
            text = (a.get("assumption") or "an assumption")[:120]
            reason = (a.get("invalidated_reason") or "no reason given")[:200]
            log('[DashClaw] ⚠ Operator invalidated an assumption you recorded: "%s" — reason: %s. Re-verify before relying on it.' % (text, reason))
            if a.get("message_id"):
                message_ids.append(a["message_id"])
        if message_ids:
            api_request("PATCH", "/api/messages",
                        body={"message_ids": message_ids, "action": "read", "agent_id": AGENT_ID},
                        retries=0)
    except Exception:
        pass  # fail-silent: the alert simply rides again next call


def _dispatch_decision(decision, guard_resp, context, tool_use_id, tool_name=None, tool_input=None):
    """Route the guard decision to its handler. Each handler calls sys.exit."""
    if decision == "warn":
        handle_warn(guard_resp, context, tool_use_id)
    elif decision == "block":
        handle_block(guard_resp, context, tool_use_id)
    elif decision == "require_approval":
        handle_require_approval(guard_resp, context, tool_use_id)
    elif decision == "allow_contained":
        handle_allow_contained(guard_resp, tool_name, tool_input, context, tool_use_id)
    elif decision == "allow":
        handle_allow(guard_resp, context, tool_use_id)
    else:
        # Everything unrecognized used to fall through to allow, so a verdict a
        # newer server adds — or a truncated/garbled body — executed ungoverned.
        # Land on the human instead: require_approval is the most restrictive
        # verdict that stays recoverable, where treating it as block would hard-
        # break every agent the day the server ships a new verdict name.
        log("[DashClaw] Verdict '" + str(decision)[:40]
            + "' is not one this hook understands — treating it as require_approval. "
              "Update the DashClaw hooks if this persists.")
        handle_require_approval(guard_resp, context, tool_use_id)


def main():
    _check_configured()

    # Surface a warning if the configured instance is in demo mode (todo-001).
    # Non-blocking: never exits or alters enforcement, only writes to stderr.
    _maybe_warn_demo_mode()

    data = _read_hook_input()

    tool_name = data.get("tool_name", "")
    tool_input = data.get("tool_input") or {}
    tool_use_id = data.get("tool_use_id") or "unknown"

    global _SESSION_ID, _HOOK_CWD
    _SESSION_ID = data.get("session_id") or ""
    _HOOK_CWD = data.get("cwd") or ""

    # Step 1: Classify the tool using the intel module
    tool_info = classify_tool(tool_name, tool_input)

    # Step 2: If not governed, exit 0 immediately -- unless the call itself
    # carries evidence worth a server decision (a WebFetch, a secret in a
    # WebSearch query, a read of a secret file). See _evidence_send_reason.
    if not tool_info["governed"]:
        if not _evidence_send_reason(tool_name, tool_input):
            sys.exit(0)
    _warn_ignored_settings()

    # Step 3: Build enriched intel context based on tool type
    enrichment = _enrich_tool(tool_name, tool_input, tool_info)

    # Step 4: Build guard context
    context = _build_guard_context(tool_name, tool_info, enrichment, tool_input)
    _attach_harness_session(context)
    _attach_attestation(context, data)
    _attach_autoscan_content(context, tool_name, tool_input)
    _attach_subagent_provenance(context, data, tool_name)
    _attach_client_capabilities(context, tool_name, tool_input)

    # Idempotency: tool_use_id is unique per tool call, so a blind retry of
    # the SAME call derives the same key (server dedupes the guard decision
    # and the ?record=true action row) while distinct calls never collide.
    # Skipped when the harness supplied no tool_use_id — a shared "unknown"
    # discriminator would wrongly dedupe distinct calls.
    if data.get("tool_use_id"):
        context["idempotency_key"] = derive_idempotency_key({
            "agent_id": context.get("agent_id") or "",
            "action_type": context.get("action_type") or "",
            "tool_use_id": data.get("tool_use_id"),
        })

    # Step 5: POST /api/guard with enriched context. The body also asks the
    # server to fold the execution claim into this call (_request_folded_claim).
    _request_folded_claim(context)
    guard_resp = _guard_check_with_act_fallback(context)
    if guard_resp is AUTH_FAILED:
        handle_guard_unavailable(context, tool_use_id, reason="unauthorized")
    if guard_resp is TRANSIENT_FAILED:
        handle_guard_unavailable(context, tool_use_id, reason="transient")
    # read_error_body returns whatever JSON an error carried. A value that is
    # not an object holds no verdict, and reading it as one would crash the
    # hook; a crashed PreToolUse hook lets the tool call through.
    if not isinstance(guard_resp, dict):
        guard_resp = None
    # The guard ANSWERED and refused (e.g. HTTP 400 "Input rejected: prompt
    # injection pattern detected"). A refusal is a verdict, not an outage: keep
    # the server's own wording so the block reason names the real cause.
    if (isinstance(guard_resp, dict) and guard_resp.get("error")
            and not guard_resp.get("decision")):
        handle_guard_unavailable(context, tool_use_id, reason="rejected",
                                 detail=_rejection_detail(guard_resp))
    if guard_resp is None:
        handle_guard_unavailable(context, tool_use_id)

    # Step 6: Handle decision
    # No default verdict: a body with no `decision` is a garbled response, not
    # an allow — _dispatch_decision routes it to the human like any other
    # verdict this hook can't read.
    decision = guard_resp.get("decision") or ""
    _remember_server_act_caps(guard_resp)
    _require_execution_claim_protocol(decision, guard_resp)
    _warn_secret_scan(guard_resp, decision)
    _warn_assumption_alerts(guard_resp)
    _dispatch_decision(decision, guard_resp, context, tool_use_id, tool_name, tool_input)


if __name__ == "__main__":
    main()
