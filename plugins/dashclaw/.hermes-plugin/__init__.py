"""
DashClaw Hermes Agent plugin entry point.

Registers the two DashClaw skills, four slash commands, and the
`hermes dashclaw` CLI subcommand group. Lifecycle hooks are NOT
registered here — they ship as shell hooks (see hermes_config_snippet.yaml)
so they can be reused verbatim across Claude Code, Codex, and Hermes.
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent
SKILLS_ROOT = PLUGIN_ROOT.parent / "skills"
REPO_ROOT = PLUGIN_ROOT.parent.parent.parent  # plugins/dashclaw/.hermes-plugin -> repo root
HOOKS_ROOT = REPO_ROOT / ".hermes" / "hooks"

REQUIRED_HOOKS = (
    "dashclaw_pretool_hermes.py",
    "dashclaw_posttool_hermes.py",
    "dashclaw_pre_llm_hermes.py",
    "dashclaw_on_session_start_hermes.py",
    "dashclaw_transform_tool_result_hermes.py",
    "dashclaw_subagent_stop_hermes.py",
)

# One tool of each kind that must not run before DashClaw has seen it.
GOVERNED_TOOLS = ("write_file", "patch", "terminal", "execute_code")
# The adapter waits up to 285 seconds for a person to decide. Both of Hermes's
# own limits have to be longer, or it gives up first and refuses the call.
MIN_HOOK_TIMEOUT = 300
MIN_CALLBACK_TIMEOUT = 330


def _dashclaw_env() -> dict:
    return {
        "base_url": (os.environ.get("DASHCLAW_BASE_URL") or "").rstrip("/"),
        "api_key": os.environ.get("DASHCLAW_API_KEY") or "",
        # The id the pre and post tool hooks report under (resolve_agent_id in
        # dashclaw_common.py): a machine wide DASHCLAW_AGENT_ID is not used.
        "agent_id": (os.environ.get("DASHCLAW_HERMES_AGENT_ID") or "").strip() or "hermes",
        "workspace": os.environ.get("DASHCLAW_WORKSPACE") or os.getcwd(),
    }


def _api(method: str, path: str, body=None, timeout: float = 5.0):
    env = _dashclaw_env()
    if not env["base_url"] or not env["api_key"]:
        return {"error": "env_missing", "detail": "DASHCLAW_BASE_URL or DASHCLAW_API_KEY not set"}
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        env["base_url"] + path,
        data=data,
        headers={"x-api-key": env["api_key"], "Content-Type": "application/json"},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        return {"error": f"http_{e.code}", "detail": e.reason}
    except Exception as e:
        return {"error": "request_failed", "detail": str(e)}


# ---------------------------------------------------------------------------
# Slash commands
# ---------------------------------------------------------------------------

def _active_policies(res) -> list:
    """GET /api/policies returns ALL org policies; filter to active=1 client-side."""
    items = res.get("policies") or res.get("items") or []
    return [p for p in items if p.get("active", 1)]


def _slash_status(args, ctx=None):
    summary = _api("GET", "/api/operations/summary")
    if "error" in summary:
        return f"DashClaw not reachable: {summary.get('detail') or summary['error']}"
    throughput = summary.get("throughput", {}) or {}
    backlog = summary.get("approval_backlog", {}) or {}
    policies = _api("GET", "/api/policies")
    policy_count = len(_active_policies(policies)) if "error" not in policies else 0
    return (
        f"DashClaw workspace: "
        f"{throughput.get('last_24h', 0)} actions/24h, "
        f"{backlog.get('pending_count', 0)} open approvals, "
        f"{policy_count} active policies."
    )


def _slash_approvals(args, ctx=None):
    res = _api("GET", "/api/actions?status=pending_approval&limit=10")
    if "error" in res:
        return f"DashClaw not reachable: {res.get('detail') or res['error']}"
    items = res.get("actions") or []
    if not items:
        return "No pending approvals."
    lines = ["Pending approvals:"]
    for a in items[:10]:
        lines.append(f"  {a.get('action_id', '?')} — {a.get('declared_goal') or a.get('action_type') or 'action'}")
    return "\n".join(lines)


def _slash_policies(args, ctx=None):
    res = _api("GET", "/api/policies")
    if "error" in res:
        return f"DashClaw not reachable: {res.get('detail') or res['error']}"
    items = _active_policies(res)
    if not items:
        return "No active policies."
    return "Active policies:\n" + "\n".join(
        f"  {p.get('id', '?')} — {p.get('name', '')}" for p in items[:20]
    )


# ---------------------------------------------------------------------------
# CLI subcommands — `hermes dashclaw <sub>`
# ---------------------------------------------------------------------------

def _cli_setup(args):
    print("DashClaw setup")
    print("  1. Provision a workspace key: run the `dashclaw:register-on-dashclaw` skill,")
    print("     or sign in at https://dashclaw.io and copy the workspace API key.")
    print("  2. Set these variables in your shell or in %s:" % (_hermes_home() / ".env"))
    print("       DASHCLAW_BASE_URL=https://<your-instance>.vercel.app")
    print("       DASHCLAW_API_KEY=oc_live_...")
    print("       DASHCLAW_HERMES_AGENT_ID=hermes # optional, defaults to hermes;")
    print("                                       # beats a machine-wide DASHCLAW_AGENT_ID")
    print("  3. Verify with: hermes dashclaw doctor")
    return 0


def _cli_status(args):
    print(_slash_status([], None))
    return 0


def _check(label: str, ok: bool, detail: str = "") -> bool:
    mark = "ok " if ok else "FAIL"
    print(f"  [{mark}] {label}" + (f"  ({detail})" if detail else ""))
    return ok


def _hermes_home() -> Path:
    return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")


def _seconds(value, default: float) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _seam_checks(config, accepted=frozenset()) -> list:
    """What config.yaml says about the hook that can stop a tool call, as
    (label, ok, detail). A hook file on disk proves nothing: Hermes only runs
    what this file declares, for the tools its matcher names."""
    config = config if isinstance(config, dict) else {}
    hooks = config.get("hooks")
    entries = (hooks if isinstance(hooks, dict) else {}).get("pre_tool_call")
    entries = [e for e in (entries if isinstance(entries, list) else [])
               if isinstance(e, dict) and "dashclaw_pretool_hermes.py" in str(e.get("command"))]
    again = "run the DashClaw installer again"
    if not entries:
        return [("pre_tool_call hook configured", False, "no DashClaw entry, so nothing is checked; " + again)]

    def runs_for(entry, tool):
        matcher = entry.get("matcher")
        if not matcher:
            return True
        try:
            return re.fullmatch(str(matcher), tool) is not None
        except re.error:
            return False

    missed = [t for t in GOVERNED_TOOLS if not any(runs_for(e, t) for e in entries)]
    unaccepted = [] if config.get("hooks_auto_accept") is True else [
        e for e in entries if ("pre_tool_call", e.get("command")) not in accepted]
    closed = all(e.get("fail_closed") is True for e in entries)
    timeout = min(_seconds(e.get("timeout"), 60) for e in entries)
    plugins = config.get("plugins")
    limit = _seconds((plugins if isinstance(plugins, dict) else {}).get("hook_callback_timeout"), 30)
    return [
        ("pre_tool_call hook configured", True, ""),
        # Hermes skips a hook nobody accepted, says so only in its log, and runs
        # the call. Only a session in a terminal asks.
        ("hook accepted in Hermes", not unaccepted,
         "Hermes skips it and runs every call unchecked; start `hermes` in a terminal and accept it"
         if unaccepted else ""),
        ("matcher covers Hermes's own tools", not missed,
         "never checked: %s; %s" % (", ".join(missed), again) if missed else ""),
        ("fail_closed is on", closed,
         "" if closed else "a hook that crashes or times out lets the call run; " + again),
        ("hook timeout covers the approval wait", timeout >= MIN_HOOK_TIMEOUT,
         "" if timeout >= MIN_HOOK_TIMEOUT else "%g seconds, needs %d; %s" % (timeout, MIN_HOOK_TIMEOUT, again)),
        ("plugins.hook_callback_timeout covers the approval wait", limit == 0 or limit >= MIN_CALLBACK_TIMEOUT,
         "" if limit == 0 or limit >= MIN_CALLBACK_TIMEOUT
         else "%g seconds; run: hermes config set plugins.hook_callback_timeout %d" % (limit, MIN_CALLBACK_TIMEOUT)),
    ]


def _read_config():
    """Hermes's config.yaml as (data, problem). Hermes's own loader first: it
    sees the file the way the running agent does."""
    try:
        from hermes_cli.config import load_config

        return load_config(), ""
    except Exception:
        pass
    path = _hermes_home() / "config.yaml"
    try:
        import yaml

        return yaml.safe_load(path.read_text(encoding="utf-8-sig")), ""
    except Exception as e:
        return None, "%s could not be read: %s" % (path, type(e).__name__)


def _accepted_hooks() -> set:
    """The (event, command) pairs somebody accepted in Hermes."""
    try:
        data = json.loads((_hermes_home() / "shell-hooks-allowlist.json").read_text(encoding="utf-8-sig"))
        return {(a.get("event"), a.get("command")) for a in data.get("approvals") or [] if isinstance(a, dict)}
    except (OSError, ValueError, AttributeError, TypeError):
        return set()


def _cli_doctor(args):
    """`hermes dashclaw doctor` — environment + hooks + API sanity check."""
    print("DashClaw doctor")
    env = _dashclaw_env()
    all_ok = True

    # Section 1: env vars.
    print("\n  Environment:")
    all_ok &= _check("DASHCLAW_BASE_URL set", bool(env["base_url"]))
    all_ok &= _check("DASHCLAW_API_KEY set",  bool(env["api_key"]))
    _check("DASHCLAW_AGENT_ID",                True, env["agent_id"])

    # Section 2: hook scripts on disk.
    print("\n  Hook scripts:")
    for name in REQUIRED_HOOKS:
        path = HOOKS_ROOT / name
        all_ok &= _check(name, path.exists(), str(path) if not path.exists() else "")

    # What Hermes was told to run, and for which tools.
    print("\n  Enforcement (config.yaml):")
    config, problem = _read_config()
    if problem:
        all_ok &= _check("config.yaml", False, problem)
    else:
        for label, ok, detail in _seam_checks(config, _accepted_hooks()):
            all_ok &= _check(label, ok, detail)

    # Section 3: skills on disk.
    print("\n  Skills:")
    for name in ("dashclaw-governance",):
        path = SKILLS_ROOT / name / "SKILL.md"
        all_ok &= _check(f"{name}/SKILL.md", path.exists())

    # Section 4: API reachability (only if env is set).
    print("\n  API:")
    if env["base_url"] and env["api_key"]:
        summary = _api("GET", "/api/operations/summary", timeout=5)
        if "error" in summary:
            _check("GET /api/operations/summary", False, summary.get("detail") or summary["error"])
            all_ok = False
        else:
            throughput = summary.get("throughput", {}) or {}
            backlog = summary.get("approval_backlog", {}) or {}
            _check("GET /api/operations/summary", True,
                   f"actions_24h={throughput.get('last_24h', 0)}, pending_approvals={backlog.get('pending_count', 0)}")
    else:
        print("  (skipped — set DASHCLAW_BASE_URL + DASHCLAW_API_KEY first)")

    print("\n  " + ("All checks passed." if all_ok else "One or more checks failed — see above."))
    return 0 if all_ok else 1


def _cli_skills(args):
    """`hermes dashclaw skills` — list bundled skills with their descriptions."""
    print("DashClaw skills bundled with this plugin:")
    for name in ("dashclaw-governance",):
        path = SKILLS_ROOT / name / "SKILL.md"
        if not path.exists():
            print(f"  - {name}: MISSING ({path})")
            continue
        try:
            text = path.read_text(encoding="utf-8")
            # Pull description from YAML frontmatter (first paragraph after `description:`).
            desc = ""
            in_fm = False
            for line in text.splitlines():
                if line.strip() == "---":
                    in_fm = not in_fm
                    if not in_fm:
                        break
                    continue
                if in_fm and line.startswith("description:"):
                    desc = line.split(":", 1)[1].strip().strip(">").strip()
                    if not desc:
                        # Folded scalar — grab the next non-empty line.
                        idx = text.splitlines().index(line)
                        for nxt in text.splitlines()[idx + 1:]:
                            if nxt.strip() and not nxt.strip().startswith("---"):
                                desc = nxt.strip()
                                break
                    break
            print(f"  - {name}: {desc[:140] or '(no description)'}")
        except Exception as e:
            print(f"  - {name}: read failed ({type(e).__name__})")
    return 0


def _cli_policies(args):
    """`hermes dashclaw policies` — list active policies in the terminal."""
    print(_slash_policies([], None))
    return 0


# ---------------------------------------------------------------------------
# Registration
# ---------------------------------------------------------------------------

def register(ctx):
    """Hermes plugin registration entry point."""

    # Skills — sibling directory shared with the Codex plugin.
    if hasattr(ctx, "register_skill"):
        for name, rel in (
            ("governance", "dashclaw-governance"),
        ):
            skill_path = SKILLS_ROOT / rel
            if skill_path.exists():
                ctx.register_skill(name=name, path=str(skill_path))

    # Slash commands (CLI + gateway sessions).
    if hasattr(ctx, "register_command"):
        ctx.register_command(name="dashclaw-status",    handler=_slash_status,
                             description="Show DashClaw workspace summary (actions, approvals, policies).")
        ctx.register_command(name="dashclaw-approvals", handler=_slash_approvals,
                             description="List pending DashClaw approvals.")
        ctx.register_command(name="dashclaw-policies",  handler=_slash_policies,
                             description="List active DashClaw policies.")

    # CLI subcommands — `hermes dashclaw <sub>`.
    if hasattr(ctx, "register_cli_command"):
        ctx.register_cli_command(
            name="dashclaw",
            help="DashClaw governance and instrumentation",
            setup_fn=_setup_cli,
            handler_fn=lambda args: _dispatch_cli(args),
        )


def _setup_cli(parser):
    """Hermes calls this with the parser for `hermes dashclaw`. It has to be a
    function: with None, Hermes gives up on the commands of every plugin."""
    parser.add_argument("subcommand", nargs="?", default="",
                        help="setup, status, doctor, skills or policies")


def _dispatch_cli(args):
    # Hermes passes the parsed arguments, not a list.
    sub = (getattr(args, "subcommand", "") or "").strip()
    rest = []
    handlers = {
        "setup":    _cli_setup,
        "status":   _cli_status,
        "doctor":   _cli_doctor,
        "skills":   _cli_skills,
        "policies": _cli_policies,
    }
    if sub in handlers:
        return handlers[sub](rest)
    print("Usage: hermes dashclaw <setup|status|doctor|skills|policies>")
    return 2
