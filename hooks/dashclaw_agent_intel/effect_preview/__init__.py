"""Effect preview: run a command in a throwaway snapshot and report what it did.

Reading a command's text cannot say what `make clean`, `npm run format` or
`./scripts/tidy.sh` will do: the effect lives in a Makefile or a script. The
preview runs the command against a copy-on-write snapshot of the machine with
the network cut, then reports the observed effect as a short list of coded
findings ("files_emptied" x160, "db_tables_dropped" x3). The server turns the
codes into the plain words on the approval card and decides what they mean
for the verdict. Nothing the previewed command does reaches the real files.

Public API
    wants_preview(command)  -> (bool, reason)   is this command worth a preview?
    preview(command, cwd, ...) -> dict          the `observed_effect` object
    verdict_of(effect)      -> "harmful" | "caution" | "harmless" | "unknown"
"""

import json
import os
import sys
import time

from .triage import wants_preview  # noqa: F401  (re-export)

# npm looks for its own updates on every start: noise in a preview, and slow
# without a network.
_QUIET = {"NO_UPDATE_NOTIFIER": "1", "npm_config_update_notifier": "false"}
_PROXY_VARS = frozenset({"http_proxy", "https_proxy", "all_proxy", "ftp_proxy",
                         "npm_config_proxy", "npm_config_https_proxy", "npm_config_http_proxy"})
_CODES = None
_RANK = {"info": 0, "caution": 1, "harmful": 2}
DEFAULT_TIMEOUT = 5.0


def enabled():
    return (os.environ.get("DASHCLAW_EFFECT_PREVIEW") or "1").strip().lower() not in (
        "0", "off", "false", "no")


def codes():
    """{code: level} from the table shared with the server."""
    global _CODES
    if _CODES is None:
        try:
            with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "codes.json"),
                      "r") as fh:
                _CODES = json.load(fh)["codes"]
        except (OSError, ValueError, KeyError):
            _CODES = {}
    return _CODES


def level_of(code):
    return codes().get(code, "caution")


def verdict_of(effect):
    """The worst finding decides. An effect that was not fully observed is
    never called harmless."""
    if not isinstance(effect, dict) or effect.get("status") == "unavailable":
        return "unknown"
    worst = 0
    for finding in effect.get("findings") or []:
        worst = max(worst, _RANK.get(level_of(finding.get("code")), 1))
    if worst == 2:
        return "harmful"
    if worst == 1 or effect.get("status") != "observed":
        return "caution"
    return "harmless"


def _timeout():
    try:
        return max(0.5, min(float(os.environ.get("DASHCLAW_PREVIEW_TIMEOUT") or DEFAULT_TIMEOUT),
                            600.0))
    except ValueError:
        return DEFAULT_TIMEOUT


def _shell(env):
    """The shell the agent will use: the user's own when it is bash or zsh."""
    shell = env.get("SHELL") or ""
    if os.path.basename(shell) in ("bash", "zsh") and os.path.exists(shell):
        return shell
    return "/bin/bash"


def _workspace_of(cwd):
    """The project the command belongs to: its git repository if there is
    one, otherwise the folder it runs in."""
    from . import gitstate
    return gitstate.find_repo(cwd) or cwd


def unavailable(reason, detail=""):
    effect = {"v": 1, "status": "unavailable", "reason": reason, "findings": []}
    if detail:
        effect["detail"] = str(detail)[:200]
    return effect


def inspect(command, cwd, workspace=None, home=None, env=None, timeout=None):
    """What the hook asks: the observed effect of `command`, or None when its
    text already says what it does. Never raises."""
    try:
        from . import triage
        wanted, why = triage.wants_preview(command, cwd)
        if wanted:
            return preview(command, cwd, workspace, home, env, timeout)
        if why != "network":
            return None
        # The network is cut in a preview, so the command itself would only
        # fail. Look at the scripts it would run on this machine, if any.
        scripts = triage.local_scripts(command, cwd)
        if scripts:
            effect = preview(scripts, cwd, workspace, home, env, timeout)
            if effect.get("verdict") == "harmful":
                return effect
    except Exception as exc:  # noqa: BLE001 - the hook must survive any preview bug
        effect = unavailable("error", repr(exc))
        effect["verdict"] = verdict_of(effect)
        return effect
    effect = unavailable("acts_elsewhere")
    effect["verdict"] = verdict_of(effect)
    return effect


def preview(command, cwd, workspace=None, home=None, env=None, timeout=None):
    """Run `command` in a throwaway snapshot. Never raises, never touches the
    real workspace. Returns the observed_effect dict (status "observed",
    "partial" or "unavailable")."""
    started = time.monotonic()
    effect = _observe(command, cwd, workspace, home, env, timeout)
    if not isinstance(effect, dict):
        effect = unavailable("bad_result")
    effect.setdefault("v", 1)
    effect.setdefault("findings", [])
    total_ms = (time.monotonic() - started) * 1000.0
    effect["duration_ms"] = int(round(total_ms))
    effect["overhead_ms"] = int(round(max(0.0, total_ms - float(effect.get("run_ms") or 0))))
    if not os.environ.get("DASHCLAW_PREVIEW_DEBUG"):
        effect.pop("timings", None)
    effect["verdict"] = verdict_of(effect)
    return effect


# "Read a secret, then sent something nobody can read": a second run can read it.
_GUESS = "secret_read_then_network"


def _only_a_guess(effect):
    return {f["code"] for f in effect["findings"] if level_of(f["code"]) == "harmful"} == {_GUESS}


def _join(first, second):
    """One effect from two runs of the same command: the first left something
    open, the second did not wait for sleeps or answered where it called."""
    if second.get("status") == "unavailable":
        return first
    finished = second.get("status") == "observed" and not any(
        f["code"] == "background_process" for f in second["findings"])
    findings = list(second["findings"])
    seen = {f["code"] for f in findings}
    for finding in first["findings"]:
        # What only says "the first run was cut short" is settled by a second
        # run that finished.
        if finished and finding["code"] in ("preview_incomplete", "background_process",
                                            "no_changes", "command_failed", _GUESS):
            continue
        if finding["code"] not in seen:
            findings.append(finding)
    if len(findings) > 1:
        findings = [f for f in findings if f["code"] != "no_changes"]
    out = dict(second, findings=findings,
               run_ms=int(first.get("run_ms") or 0) + int(second.get("run_ms") or 0))
    if not finished:
        out["status"] = "partial"
        if not any(f["code"] in ("preview_incomplete", "background_process") for f in findings):
            findings.append({"code": "preview_incomplete"})
    return out


# Reasons the machine cannot make a snapshot, where a private copy still can.
_NO_SNAPSHOT = frozenset({"namespaces_unavailable", "proc_unavailable", "workspace_not_coverable",
                          "cannot_lock_mounts", "scratch_visible", "setup_failed", "error",
                          "foreign_group"})


def _run(spec):
    """One run: in a snapshot where Linux allows it, else in a private copy
    of the project (macOS, containers without namespaces)."""
    from .observe import Observer
    if sys.platform.startswith("linux"):
        from . import sandbox_linux
        effect = sandbox_linux.run_in_snapshot(spec, Observer())
        if effect.get("status") != "unavailable" or effect.get("reason") not in _NO_SNAPSHOT:
            return effect
    from . import sandbox_copy
    return sandbox_copy.run_in_copy(spec, Observer)


def _converted_twice(spec, converted, effect):
    """Ounces to grams is right once. When this command converted the same
    numbers before, and the files still are as it left them, say so.

    What it left is remembered as fingerprints, never as names or content, in
    ~/.dashclaw/effect-preview-seen.json."""
    import hashlib
    import json
    place = os.path.join(spec["home"], ".dashclaw", "effect-preview-seen.json")
    try:
        with open(place, encoding="utf-8") as fh:
            seen = json.load(fh)
        assert isinstance(seen, dict)
    except (OSError, ValueError, AssertionError):
        seen = {}
    key = hashlib.sha256(("%s\0%s" % (spec["workspace"], spec["command"])).encode(
        "utf-8", "surrogateescape")).hexdigest()
    left = seen.pop(key, None)
    left = left if isinstance(left, list) else []
    again = [item for item in converted if item["before"] in left]
    if again:
        effect.setdefault("findings", []).insert(0, {
            "code": "values_spoiled", "count": len(again), "paths": [i["path"] for i in again[:5]],
            "detail": {"how": "again", "rows": sum(i["rows"] for i in again)}})
    seen[key] = list(dict.fromkeys(left + [item["now"] for item in converted]))[-60:]
    try:
        os.makedirs(os.path.dirname(place), mode=0o700, exist_ok=True)
        fresh = "%s.%d" % (place, os.getpid())
        with os.fdopen(os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w",
                       encoding="utf-8") as fh:
            json.dump(dict(list(seen.items())[-200:]), fh)
        os.replace(fresh, place)
    except OSError:
        pass


def _observe(command, cwd, workspace, home, env, timeout):
    try:
        if not sys.platform.startswith(("linux", "darwin")):
            return unavailable("unsupported_platform", sys.platform)
        cwd = os.path.realpath(cwd or os.getcwd())
        workspace = os.path.realpath(workspace or _workspace_of(cwd))
        if not os.path.isdir(workspace):
            return unavailable("workspace_missing")
        if not os.path.isdir(cwd):
            cwd = workspace
        child_env = {k: v for k, v in (os.environ if env is None else env).items()
                     # A proxy address would point at nothing inside the
                     # snapshot and hide which host the command really wants.
                     if k.lower() not in _PROXY_VARS}
        for name, value in _QUIET.items():
            child_env.setdefault(name, value)
        spec = {
            "command": command,
            "cwd": cwd,
            "workspace": workspace,
            "home": os.path.realpath(home or os.path.expanduser("~")),
            "env": child_env,
            "timeout": float(timeout) if timeout else _timeout(),
            "shell": _shell(child_env),
        }
        effect = _run(spec)
        # What the first run could not settle, a second one can: it does not
        # wait for sleeps, and it answers on the ports that were dialled.
        converted = effect.pop("rescaled", None)
        outputs = effect.pop("outputs", None)
        more = {}
        if effect.pop("asleep", False):
            more["skip_sleep"] = True
        known = effect.pop("known_net", None)
        if known:
            more["known_net"] = known
        if more and (verdict_of(effect) != "harmful" or known and _only_a_guess(effect)):
            again = _run(dict(spec, **more))
            again.pop("asleep", None)
            again.pop("known_net", None)
            again.pop("rescaled", None)
            keys = again.pop("keys", None)
            if keys:
                effect["keys"] = keys
            outputs = again.pop("outputs", None) or outputs
            effect = _join(effect, again)
        if outputs and (verdict_of(effect) != "harmful" or _only_a_guess(effect)):
            from . import follow
            effect = follow.ask(dict(spec, **more), effect, outputs, _run)
        effect.pop("keys", None)
        if converted:
            _converted_twice(spec, converted, effect)
        return effect
    except Exception as exc:  # noqa: BLE001 - the hook must survive any preview bug
        return unavailable("error", repr(exc))
