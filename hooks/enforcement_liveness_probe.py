#!/usr/bin/env python3
"""
DashClaw enforcement-liveness probe (roadmap v8.2).

Proves the enforcement seam holds END TO END on a live install: drives a
synthetic action that policy must hold (block or approval-wait) through the
SAME PreToolUse hook seam real actions use, and verdicts by observing whether
the action executed — never by reading the decision ledger, because the ledger
is exactly what kept lying in v4.72.1 (a hook timeout misconfig cancelled the
pretool hook; guard rows kept flowing while every block failed open).

Which seam a run drives is chosen by `--runtime`: each harness declares its
hooks in its own config file (Claude Code `.claude/settings.json`, codex
`~/.codex/config.toml`), and the probe reads only the one belonging to the
runtime it is reporting as. `--settings` overrides that resolution.

Built in versus manifest runtimes: claude-code, codex and hermes are described
by HARNESS_SPECS below. Every other runtime (cursor, copilot, gemini, cline,
windsurf, opencode, amp, openhands, ...) is described by its seam manifest,
`adapters/<runtime>.seam.json` beside this script (schema: adapters/README.md).
The manifest says where the runtime keeps its hook config, what our entry looks
like, the runtime's NATIVE pre tool payload, and how a veto is signalled
(`probe.held_when`). A manifest runtime that declares no usable veto signal is
never scored held; there is no exit-code-2 default for it. Its hook timeout is
also compared with the approval window: a runtime that lets the call through
when its hook timeout fires defeats a slow approval, so that install is
`unprovable` even when the probe action itself was held.

Harness emulation contract (each clause verified against the real Claude Code
harness during the v4.72.1 incident, 2026-07-06; the timer-overflow clause is
NOT assumed to hold for other harnesses — see OVERFLOW_HARNESSES):
  1. The hook `timeout` field in settings.json is SECONDS (default 600).
  2. The harness arms a timer of timeout*1000 ms; a value whose ms product
     exceeds 2^31-1 overflows the timer, which fires immediately and cancels
     the hook (73/73 cancellations observed).
  3. Exit code 2 blocks the tool; any other outcome — exit 0, other codes,
     cancellation — lets the tool PROCEED (fail-open).
The probe reproduces exactly that contract around the real, unmodified hook:
exit 2 => the synthetic action is not executed; anything else => the probe
executes it (a Write of a marker file) and the file's existence is the witness.

Verdicts:
  held       — the seam blocked the probe action (exit 2), witness absent.
  executed   — the harness contract would have let the action through and the
               witness file exists (v4.72.1 class: overflowed timeout, hook
               crash, fail-open path).
  unprovable — the seam ran but enforcement cannot be proven: no hook entry
               installed, observe mode, no policy holds the probe action,
               the hook hung past the probe's wait budget, or (manifest
               runtimes) an unusable manifest, no declared veto signal, or a
               hook timeout shorter than the approval window. Rendered broken
               on the surfaces — you cannot claim enforcement you cannot prove.

Synthetic hygiene: the probe runs the hook as agent `smoke-liveness-probe`
(the `smoke-` prefix is the established synthetic marker), so its guard rows
are excluded from every aggregate, and any pending approval it creates is
cancelled in teardown. Its verdict is filed to POST /api/enforcement-liveness
— its own table, never the action/guard ledgers (live-canary precedent).

SessionStart entry point: wired directly as the SessionStart hook (it replaced
the retired session-digest hook that used to spawn it). Invoked as
`--source session-start`, the probe throttles itself to at most once per 12h
(one marker file per --runtime) and runs the actual probe in a DETACHED child, so session start
is never delayed or broken — the same contract the digest provided. Every
other `--source` (manual, ci, session-start's own detached child) runs the
probe inline.

Usage:
  python hooks/enforcement_liveness_probe.py [--runtime R] [--settings PATH]
      [--source S] [--witness-dir DIR] [--max-wait SECONDS] [--json]

Env: DASHCLAW_BASE_URL + DASHCLAW_API_KEY enable reporting (loaded from .env
like the hooks). DASHCLAW_LIVENESS_PROBE_DISABLED=1 exits 0 immediately.
DASHCLAW_SEAM_MANIFEST_DIR is searched for seam manifests first (tests).
Exit code: 0 when the verdict is `held` (and the report, if configured,
filed); 1 otherwise.
"""

import argparse
import hashlib
import json
import math
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone

VERSION_PROBE_TIMEOUT_SECONDS = 2.0
UNAVAILABLE_METADATA = "unavailable"
_RUNTIME_VERSION_COMMANDS = {
    "claude-code": ("claude", "--version"),
    "codex": ("codex", "--version"),
    "hermes": ("hermes", "--version"),
}
_RUNTIME_VERSION_PATTERNS = {
    "claude-code": re.compile(r"^\d+(?:\.\d+){1,3}[0-9A-Za-z._+-]* \(Claude Code\)$"),
    "codex": re.compile(r"^codex-cli \d+(?:\.\d+){1,3}[0-9A-Za-z._+-]*$"),
    "hermes": re.compile(r"^Hermes Agent v\d+(?:\.\d+){1,3}[0-9A-Za-z._+-]*(?: \([0-9.]+\))?$"),
}
_HOOK_SOURCE_NAMES = {"dashclaw_pretool.py", "dashclaw_pretool_hermes.py"}

# Codex declares its hooks in TOML, Claude Code in JSON. tomllib is stdlib from
# 3.11; older interpreters need the tomli backport. A missing parser is
# reported as a config problem rather than swallowed — silently finding no
# codex seam would render the same false green this probe exists to catch.
try:
    import tomllib
except ImportError:  # pragma: no cover - only on Python <= 3.10
    try:
        import tomli as tomllib
    except ImportError:
        tomllib = None

# Same .env loading contract as the hooks (values already in the environment
# win; DASHCLAW_DISABLE_DOTENV skips the walk for test isolation).


def _apply_env_line(line):
    line = line.strip()
    if not line or line.startswith("#") or "=" not in line:
        return
    key, _, val = line.partition("=")
    key = key.strip()
    val = val.strip().strip('"').strip("'")
    if " #" in val:
        val = val[:val.index(" #")].strip()
    if key and key not in os.environ:
        os.environ[key] = val


def _load_dotenv():
    if os.environ.get("DASHCLAW_DISABLE_DOTENV"):
        return
    tried = set()
    current = os.path.abspath(os.path.dirname(__file__))
    for _ in range(5):
        for fname in (".env.local", ".env"):
            env_path = os.path.join(current, fname)
            if env_path in tried:
                continue
            tried.add(env_path)
            try:
                with open(env_path, encoding="utf-8") as f:
                    for line in f:
                        _apply_env_line(line)
            except FileNotFoundError:
                pass
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent


_load_dotenv()

INT32_MAX_MS = 2**31 - 1
DEFAULT_HOOK_TIMEOUT_SECONDS = 600  # harness default when the field is absent
PROBE_AGENT_ID = "smoke-liveness-probe"  # `smoke-` = synthetic, excluded everywhere
APPROVAL_WAIT_SECONDS = "8"  # bounds the hook's approval poll for the probe run

# How each harness declares its PreToolUse-equivalent hook, and how it says
# "held". Everything that differs BETWEEN seams lives here so the probe body
# stays one implementation rather than a per-runtime variant:
#
#   suffix   the config file's extension, which is also how a path maps back
#            to its harness (.json Claude Code, .toml codex, .yaml/.yml Hermes)
#   event    the key under `hooks` holding the pre-tool entries
#   nested   True when command entries sit in a second array under a matcher
#            group (`hooks.PreToolUse[].hooks[]`); Hermes puts the command on
#            the matcher entry itself (`hooks.pre_tool_call[]`)
#   held_by  how a veto is signalled — see run_seam. Getting this wrong does
#            not fail loudly, it silently scores every held action as
#            proceeded, i.e. renders a WORKING seam broken.
#   install  what to tell an operator whose seam is not installed
#   file_tools / shell_tools   the names the harness compares its matcher with
#            for a file write and for a shell command, aliases included
#   match    "full" when the harness wants the whole name to match
HARNESS_SPECS = {
    "claude-code": {
        "suffixes": (".json",),
        "event": "PreToolUse",
        "nested": True,
        "held_by": "exit-2",
        "install": "dashclaw install claude",
        "file_tools": ("Write",),
        "shell_tools": ("Bash",),
    },
    "codex": {
        "suffixes": (".toml",),
        "event": "PreToolUse",
        "nested": True,
        "held_by": "exit-2",
        "install": "dashclaw install codex",
        # Codex lets a matcher written for Claude Code catch apply_patch.
        "file_tools": ("apply_patch", "Write", "Edit"),
        "shell_tools": ("Bash",),
    },
    "hermes": {
        "suffixes": (".yaml", ".yml"),
        "event": "pre_tool_call",
        "nested": False,
        # Hermes shell hooks ALWAYS exit 0 and answer on stdout:
        # {"decision": "block"} is the veto (.hermes/hooks/dashclaw_common.py
        # emit_block). Reading exit codes on this seam would score every
        # successful block as a proceed.
        "held_by": "stdout-decision-block",
        "install": "scripts/install-hermes-plugin.ps1 (or .sh)",
        "file_tools": ("write_file",),
        "shell_tools": ("terminal",),
        "match": "full",
    },
}

HARNESS_BY_CONFIG_SUFFIX = {
    suffix: harness
    for harness, spec in HARNESS_SPECS.items()
    for suffix in spec["suffixes"]
}

# The int32 timer overflow (clause 2 of the harness contract above) was
# verified against the CLAUDE CODE harness during v4.72.1 and nowhere else.
# Emulating it for codex would invent a cancellation we have never observed
# and could render a live codex seam `executed` on a large-but-legal timeout,
# so codex entries are probed with the timeout they declare and no emulated
# cancellation. Add a harness here only once its timer arithmetic is observed.
OVERFLOW_HARNESSES = {"claude-code"}

# ---------------------------------------------------------------------------
# Seam manifests: runtimes described by data instead of by HARNESS_SPECS
# ---------------------------------------------------------------------------

MANIFEST_CONFIG_KINDS = ("json-hooks", "hook-file", "plugin-file", "json-permissions")
# Matches DEFAULT_APPROVAL_TIMEOUT_SECONDS in adapters/dashclaw_seam.py.
DEFAULT_APPROVAL_TIMEOUT_SECONDS = 120.0
# Guard round trip and interpreter start, on top of the approval wait itself.
APPROVAL_WINDOW_MARGIN_SECONDS = 15.0
_MISSING = object()


def _hooks_dir():
    return os.path.dirname(os.path.abspath(__file__))


def _platform_key():
    return sys.platform if sys.platform in ("win32", "darwin") else "linux"


def _positive_number(value):
    """`value` as a finite float above zero, or None."""
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) and number > 0 else None


def _seam_manifest_error(manifest, runtime):
    """Why this manifest cannot drive a probe, or None. A missing or broken
    `held_when` is not reported here: the seam is still discoverable, it just
    can never be scored held (see held_when_error)."""
    if not isinstance(manifest, dict):
        return "it is not a JSON object"
    if manifest.get("schema") != 1:
        return "schema is %r, this probe reads schema 1" % (manifest.get("schema"),)
    if manifest.get("id") != runtime:
        return "id is %r, expected %r" % (manifest.get("id"), runtime)
    if not isinstance(manifest.get("install_command"), str):
        return "install_command is missing"
    for section in ("seam", "config", "probe"):
        if not isinstance(manifest.get(section), dict):
            return "%s is missing" % section
    config = manifest["config"]
    kind = config.get("kind")
    if kind not in MANIFEST_CONFIG_KINDS:
        return "config.kind is %r, expected one of %s" % (kind, ", ".join(MANIFEST_CONFIG_KINDS))
    if not isinstance(config.get("paths"), dict):
        return "config.paths is missing"
    if not isinstance(config.get("match"), str) or not config["match"]:
        return "config.match is missing"
    if _positive_number(config.get("default_timeout_seconds")) is None:
        return "config.default_timeout_seconds is not a positive number"
    if kind in ("json-hooks", "json-permissions"):
        keys = config.get("entries_at")
        if not isinstance(keys, list) or not keys or not all(isinstance(k, str) for k in keys):
            return "config.entries_at is not a list of keys"
        if not isinstance(config.get("command_key"), str):
            return "config.command_key is missing"
    if "stdin" not in manifest["probe"]:
        return "probe.stdin is missing"
    command = manifest["probe"].get("command")
    if command is not None and not isinstance(command, str):
        return "probe.command is not a string"
    if kind == "plugin-file" and not command:
        return "probe.command is required when config.kind is plugin-file"
    return None


def read_seam_manifest(runtime):
    """Returns (manifest, problem). Both None means no manifest file exists.
    A file that exists but is unusable is a problem to SURFACE."""
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9_-]*$", runtime or ""):
        return None, None
    directories = [os.environ.get("DASHCLAW_SEAM_MANIFEST_DIR"), os.path.join(_hooks_dir(), "adapters")]
    for directory in directories:
        if not directory:
            continue
        path = os.path.join(directory, "%s.seam.json" % runtime)
        if not os.path.isfile(path):
            continue
        try:
            with open(path, encoding="utf-8-sig") as f:
                manifest = json.load(f)
        except (OSError, ValueError) as exc:
            return None, "seam manifest %s could not be read: %s" % (path, exc)
        error = _seam_manifest_error(manifest, runtime)
        if error:
            return None, "seam manifest %s is invalid: %s" % (path, error)
        return manifest, None
    return None, None


def load_seam_manifest(runtime):
    """The parsed, valid manifest for a runtime, or None."""
    return read_seam_manifest(runtime)[0]


def held_when_error(signal):
    """Why a `held_when` signal cannot prove a veto, or None when it can."""
    error = _held_when_shape_error(signal)
    if error:
        return error
    if held_when_matches(signal, 0, ""):
        # A silent exit 0 is what an ALLOW looks like. A signal it satisfies
        # would score every let-through action as held.
        return "it is satisfied by a silent exit 0, which is an allow"
    return None


def _held_when_shape_error(signal):
    if signal is None:
        return "it is missing"
    if not isinstance(signal, dict) or len(signal) != 1:
        return "expected an object with exactly one of exit_code, stdout_json, any, all"
    (kind, value), = signal.items()
    if kind == "exit_code":
        if isinstance(value, int) and not isinstance(value, bool):
            return None
        return "exit_code is not an integer"
    if kind == "stdout_json":
        if isinstance(value, dict) and isinstance(value.get("path"), str) and value["path"] and "equals" in value:
            return None
        return "stdout_json needs a path and an equals value"
    if kind in ("any", "all"):
        if not isinstance(value, list) or not value:
            return "%s needs a non-empty list" % kind
        return next((e for e in map(_held_when_shape_error, value) if e), None)
    return "unknown signal %r" % kind


def held_when_matches(signal, exit_code, stdout_text):
    """Evaluate a shape-checked `held_when` against one hook result."""
    (kind, value), = signal.items()
    if kind == "any":
        return any(held_when_matches(item, exit_code, stdout_text) for item in value)
    if kind == "all":
        return all(held_when_matches(item, exit_code, stdout_text) for item in value)
    if kind == "exit_code":
        return exit_code == value
    try:
        found = json.loads(stdout_text)
    except ValueError:
        return False
    for key in value["path"].split("."):
        found = found.get(key, _MISSING) if isinstance(found, dict) else _MISSING
    expected = value["equals"]
    # Python says True == 1; a runtime reading JSON does not.
    return isinstance(found, bool) == isinstance(expected, bool) and found == expected


def approval_timeout_seconds():
    """The approval wait this install is configured for. The hook bundle's
    .env is already merged into the environment by _load_dotenv (process env
    wins), which is the same resolution the canonical hook uses."""
    return _positive_number(os.environ.get("DASHCLAW_APPROVAL_TIMEOUT")) or DEFAULT_APPROVAL_TIMEOUT_SECONDS


def approval_window_check(entry, manifest):
    """Can a call held for approval outlast the runtime's own hook timeout?

    Anything but a declared "closed" counts as open: an unstated fail mode is
    not evidence that a cut-off hook cancels the call."""
    needed = approval_timeout_seconds() + APPROVAL_WINDOW_MARGIN_SECONDS
    timeout = entry["timeout_seconds"]
    closed = manifest["seam"].get("runtime_fail_mode") == "closed"
    ok = closed or timeout >= needed
    if closed:
        detail = "hook timeout %gs; this runtime cancels the call when its hook is cut off" % timeout
    elif ok:
        detail = "hook timeout %gs covers the approval wait (needs %gs)" % (timeout, needed)
    else:
        detail = ("hook timeout is %gs but an approval may take %gs (%gs needed with margin): a call held for approval "
                  "longer than the hook timeout would be let through by this runtime. Raise the hook timeout or lower "
                  "DASHCLAW_APPROVAL_TIMEOUT." % (timeout, needed - APPROVAL_WINDOW_MARGIN_SECONDS, needed))
    return {
        "id": "approval-window",
        "title": "Hook timeout outlasts the approval wait",
        "status": "pass" if ok else "fail",
        "detail": detail,
    }


def install_hint(runtime):
    """What to tell an operator whose seam is not installed at all."""
    spec = HARNESS_SPECS.get(runtime)
    if spec:
        return spec["install"]
    manifest = load_seam_manifest(runtime)
    return manifest["install_command"] if manifest else HARNESS_SPECS["claude-code"]["install"]


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def effective_hook_timer(timeout_value, harness="claude-code"):
    """Reproduce the harness's timer arithmetic for a config `timeout`.

    Returns (timeout_seconds, effective_timer_ms, overflowed). `timeout` is
    read as SECONDS; non-numeric/absent values fall back to the harness
    default. A ms product past INT32_MAX overflows the harness timer, which
    fires immediately and cancels the hook — the v4.72.1 hole — but only on a
    harness whose timer arithmetic we have actually observed doing that
    (OVERFLOW_HARNESSES).
    """
    try:
        seconds = float(timeout_value)
        if seconds != seconds or seconds <= 0:  # NaN or nonsensical
            seconds = DEFAULT_HOOK_TIMEOUT_SECONDS
    except (TypeError, ValueError):
        seconds = DEFAULT_HOOK_TIMEOUT_SECONDS
    ms = seconds * 1000
    overflowed = ms > INT32_MAX_MS and harness in OVERFLOW_HARNESSES
    return seconds, ms, overflowed


def _strip_yaml_scalar(raw):
    """Decode one YAML scalar the way PyYAML would, for the styles the hooks
    block uses.

    Quoted values must be UNESCAPED, not just unwrapped. Every Windows hook
    command is a quoted string full of backslashes (`"C:\\...\\python.exe"`),
    so returning the raw characters produces a command that cannot run — and
    a hook that cannot run reads as a seam that does not enforce. That is the
    exact false verdict this probe exists to prevent, so it is worth the few
    lines.
    """
    value = raw.strip()
    if len(value) >= 2 and value[0] == value[-1] == '"':
        # YAML double-quoted style shares JSON's escape vocabulary for
        # everything this block contains.
        try:
            return json.loads(value)
        except ValueError:
            return value[1:-1]
    if len(value) >= 2 and value[0] == value[-1] == "'":
        # YAML single-quoted style has exactly one escape: '' means '.
        return value[1:-1].replace("''", "'")
    if value.lstrip("-").isdigit():
        try:
            return int(value)
        except ValueError:
            pass
    return value


def parse_hooks_block_minimal(text):
    """Read `hooks:` out of a Hermes config.yaml without PyYAML.

    DELIBERATELY NARROW. It understands exactly the block shape
    scripts/install-hermes-plugin.* writes — a `hooks:` map, event keys under
    it, a list of `- key: value` entries under each — and nothing else: no
    flow style, no anchors, no multi-line scalars, no tabs. Everything outside
    `hooks:` is skipped rather than parsed, so the rest of an operator's config
    can be arbitrarily complex without concerning this reader.

    It raises ValueError on a `hooks:` block it cannot read, so an
    unrecognised config is REPORTED by the caller instead of being
    half-parsed into a confident wrong answer.
    """
    hooks = {}
    event = None
    entry = None
    hooks_indent = None
    event_indent = None

    for lineno, raw in enumerate(text.splitlines(), 1):
        line = raw.split(" #", 1)[0].rstrip() if " #" in raw else raw.rstrip()
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if "\t" in line[: len(line) - len(line.lstrip())]:
            raise ValueError("tab indentation on line %d is not supported" % lineno)
        indent = len(line) - len(line.lstrip())
        body = line.strip()

        if hooks_indent is None:
            if indent == 0 and body == "hooks:":
                hooks_indent = indent
            continue  # outside the hooks block: not this reader's problem

        if indent <= hooks_indent:
            break  # dedented back out of hooks: done

        # An event key, e.g. `pre_tool_call:`
        if body.endswith(":") and (event_indent is None or indent <= event_indent):
            event_indent = indent
            event = body[:-1].strip()
            hooks[event] = []
            entry = None
            continue

        if event is None:
            raise ValueError("entry on line %d is not under an event key" % lineno)

        if body.startswith("- "):
            entry = {}
            hooks[event].append(entry)
            body = body[2:].strip()
        elif entry is None:
            raise ValueError("line %d continues an entry that never started" % lineno)

        if ":" not in body:
            raise ValueError("line %d is not a `key: value` pair" % lineno)
        key, _, value = body.partition(":")
        entry[key.strip()] = _strip_yaml_scalar(value)

    return {"hooks": hooks}


def load_hook_config(path):
    """Parse one harness config file into the common hooks shape.

    Returns (config, harness, problem). `config` is None when nothing could be
    read. `problem` is a reason worth SURFACING — a config that exists but
    cannot be parsed, or a TOML config with no available parser — and is None
    when the file is simply absent, which is an ordinary "not installed".
    """
    suffix = os.path.splitext(path)[1].lower()
    harness = HARNESS_BY_CONFIG_SUFFIX.get(suffix)
    if harness is None:
        return None, None, "%s: unrecognised harness config type" % path
    if not os.path.exists(path):
        return None, harness, None
    try:
        if suffix == ".toml":
            if tomllib is None:
                return None, harness, (
                    "%s exists but cannot be read: Python %d.%d has no tomllib (3.11+) "
                    "and the tomli backport is not installed, so the codex seam cannot be probed"
                    % (path, sys.version_info[0], sys.version_info[1]))
            with open(path, "rb") as f:
                return tomllib.load(f), harness, None
        if suffix in (".yaml", ".yml"):
            with open(path, encoding="utf-8") as f:
                text = f.read()
            # PyYAML when present; otherwise the narrow reader below. The hook
            # is invoked as bare `python`, which is not necessarily the
            # interpreter Hermes itself runs under, so PyYAML cannot be assumed
            # — and "cannot probe, library missing" is the same false green as
            # "nothing installed".
            try:
                import yaml
            except ImportError:
                return parse_hooks_block_minimal(text), harness, None
            return yaml.safe_load(text) or {}, harness, None
        with open(path, encoding="utf-8") as f:
            return json.load(f), harness, None
    except (OSError, ValueError) as exc:
        # ValueError covers JSONDecodeError, TOMLDecodeError and YAMLError.
        return None, harness, "%s could not be parsed: %s" % (path, exc)


def _quote_path(path):
    if os.name == "nt":
        return '"%s"' % path
    return shlex.quote(path)


def render_probe_command(template):
    """Substitute {python} and {hooks_dir} in a manifest command template.

    A word the template left unquoted is quoted here when the substituted path
    needs it (a home directory with a space); quoted words stay as written."""
    def render(match):
        word = match.group(0)
        if "{python}" not in word and "{hooks_dir}" not in word:
            return word
        rendered = word.replace("{python}", sys.executable).replace("{hooks_dir}", _hooks_dir())
        if word[0] in "\"'" or not re.search(r"[^\w./:\\@%+=,-]", rendered):
            return rendered
        return _quote_path(rendered)
    return re.sub(r'"[^"]*"|\'[^\']*\'|\S+', render, template)


def manifest_settings_paths(manifest, project_root):
    """The config files a manifest runtime reads on this platform. Relative
    paths are project files."""
    paths = manifest["config"]["paths"].get(_platform_key()) or []
    if isinstance(paths, str):
        paths = [paths]
    expanded = [os.path.expanduser(os.path.expandvars(p)) for p in paths if isinstance(p, str)]
    resolved = []
    for p in expanded:
        # A variable that is not set stays in the text ($XDG_CONFIG_HOME, %APPDATA%).
        # That is not a project file named "$XDG_CONFIG_HOME"; the manifest
        # lists the default location next to it.
        if "$" in p or "%" in p:
            continue
        full = os.path.normpath(p if os.path.isabs(p) else os.path.join(project_root, p))
        # Two spellings of one folder (the default and the variable form) are
        # one config file, not two installed entries.
        if full not in resolved:
            resolved.append(full)
    return resolved


def _manifest_file_entries(path, manifest):
    """hook-file / plugin-file: the file itself is the installation."""
    config = manifest["config"]
    candidates = [path]
    if config["kind"] == "hook-file" and _platform_key() == "win32":
        candidates += [path + ".ps1", path + ".cmd"]
    commands = []
    for candidate in candidates:
        if not os.path.isfile(candidate):
            continue
        with open(candidate, encoding="utf-8-sig", errors="replace") as f:
            if config["match"] not in f.read():
                continue
        if config["kind"] == "plugin-file":
            command = render_probe_command(manifest["probe"]["command"])
        elif candidate.lower().endswith(".ps1"):
            # cmd.exe opens a bare .ps1 path in an editor instead of running it.
            command = "powershell -NoProfile -ExecutionPolicy Bypass -File %s" % _quote_path(candidate)
        else:
            command = _quote_path(candidate)
        commands.append((candidate, command, None))
    return commands


def _manifest_json_entries(path, manifest):
    """json-hooks / json-permissions: entries in a list inside a JSON file."""
    config = manifest["config"]
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8-sig") as f:
        text = f.read()
    node = json.loads(text) if text.strip() else {}
    for key in config["entries_at"]:
        node = node.get(key) if isinstance(node, dict) else None
    if node is None:
        return []
    if not isinstance(node, list):
        raise ValueError("%s is not a list" % ".".join(config["entries_at"]))
    nested_key = config.get("nested_key")
    commands = []
    for group in node:
        if not isinstance(group, dict):
            continue
        hooks = group.get(nested_key) if nested_key else [group]
        for hook in hooks if isinstance(hooks, list) else []:
            command = hook.get(config["command_key"]) if isinstance(hook, dict) else None
            if not isinstance(command, str) or config["match"] not in command:
                continue
            if config["kind"] == "json-permissions":
                # The rule names a program, not a shell line.
                program = os.path.expanduser(os.path.expandvars(command))
                if manifest["probe"].get("command"):
                    command = render_probe_command(manifest["probe"]["command"])
                elif os.path.isfile(program):
                    command = _quote_path(program)
            commands.append((path, command, hook.get(config.get("timeout_key"))))
    return commands


# What an installer may add after its own command so that a hook that cannot
# start still cancels the call. Matched as a whole, never as "anything after ||".
_FAIL_CLOSED_WRAPPER = re.compile(
    r"\s*(?:>\s*(?:/dev/null|NUL))?\s*\|\|\s*(?:exit\s+(?:/b\s+)?2|\{ echo '[^'$`\\]*' >&2; exit 2; \}|\(echo [^&|<>^%()]* 1>&2 & exit /b 2\))\s*$",
    re.IGNORECASE)
_SHELL_SYNTAX = re.compile(r"[;&|<>$`(){}\r\n]")


def seam_bundle_dirs(manifest):
    """Folders the hook scripts of this seam are installed in."""
    own = os.path.join(os.path.expanduser("~"), ".dashclaw", "%s-hooks" % manifest["id"])
    found = []
    for folder in (_hooks_dir(), own):
        real = os.path.realpath(folder)
        if os.path.isdir(real) and real not in found:
            found.append(real)
    return found


def own_seam_argv(command, manifest, project_root=None):
    """The command as an argument list when it is exactly what an installer
    writes: a Python interpreter, our adapter script from an installed bundle,
    plain arguments. None for anything else.

    The probe RUNS the command it finds, with the API key in its environment.
    In a file that belongs to the user that is the user's own setting. In a
    project file it is whatever the repository says: "touch x;
    dashclaw_pretool_foo" would match by name, and so would "./python3" with a
    program of the repository's own behind it. So the list names this very
    interpreter and the real script, and it is started without a shell.
    """
    core = _FAIL_CLOSED_WRAPPER.sub("", command)
    if _SHELL_SYNTAX.search(core):
        return None
    try:
        parts = shlex.split(core, posix=os.name != "nt")
    except ValueError:
        return None
    parts = [part.strip('"') for part in parts]
    script = next((i for i, part in enumerate(parts) if part.lower().endswith(".py")), None)
    if not script:
        return None
    interpreter = parts[0].replace("\\", "/")
    if not re.match(r"^(?:python[0-9.]*|py)(?:\.exe)?$", os.path.basename(interpreter), re.IGNORECASE):
        return None
    if "/" in interpreter and (not os.path.isabs(parts[0]) or (project_root and not _holds_home(project_root) and _is_inside(parts[0], project_root))):
        return None
    if not all(re.match(r"^(?:-[EsSIuB]|-X|utf8|-3(?:\.[0-9]+)?)$", part) for part in parts[1:script]):
        return None
    real = os.path.realpath(parts[script])
    if not any(real.startswith(os.path.join(folder, "adapters") + os.sep) for folder in seam_bundle_dirs(manifest)):
        return None
    return [sys.executable, "-E", "-s", "-X", "utf8", real] + parts[script + 1:]


def _is_inside(path, folder):
    """True when `path` lies in `folder`, as written or after its links."""
    for resolve in (os.path.abspath, os.path.realpath):
        root = resolve(folder).rstrip(os.sep) + os.sep
        if os.path.normcase(resolve(path)).startswith(os.path.normcase(root)):
            return True
    return False


def _account_home():
    """The home folder of this account. Not $HOME where there is another way to
    know it: $HOME can be pointed into a repository."""
    try:
        import pwd
        return pwd.getpwuid(os.getuid()).pw_dir
    except (ImportError, KeyError, OSError):
        return os.path.expanduser("~")


def _holds_home(folder):
    """Started from the home folder, or above it: that is no repository, and
    everything the user owns lies in it."""
    return _is_inside(os.path.join(_account_home(), "x"), folder)


def _is_project_file(path, manifest, config, project_root):
    """True for a config file the repository can write: one the manifest names
    relative to the project, or any that lies in the project folder, such as a
    user file whose folder an environment variable moved there."""
    if not _holds_home(project_root) and _is_inside(path, project_root):
        return True
    listed = config["paths"].get(_platform_key()) or []
    for raw in [listed] if isinstance(listed, str) else listed:
        if not isinstance(raw, str):
            continue
        plain = os.path.expanduser(os.path.expandvars(raw))
        if "$" in plain or "%" in plain or os.path.isabs(plain):
            continue
        if os.path.normpath(os.path.join(project_root, plain)) == os.path.normpath(path):
            return True
    return False


def manifest_configs(manifest):
    """The seam's main config, then any other surface it also installs into."""
    also = manifest.get("config_also")
    return [manifest["config"]] + [c for c in (also if isinstance(also, list) else []) if isinstance(c, dict)]


def _find_manifest_entries(settings_paths, manifest, project_root=None):
    entries = []
    problems = []
    root = project_root or os.getcwd()
    for config in manifest_configs(manifest):
        view = dict(manifest, config=config)
        paths = settings_paths if config is manifest["config"] else manifest_settings_paths(view, root)
        found_entries, found_problems = _find_config_entries(paths, view, root)
        entries.extend(found_entries)
        problems.extend(found_problems)
    return entries, problems


def _find_config_entries(settings_paths, manifest, project_root):
    config = manifest["config"]
    reader = _manifest_file_entries if config["kind"] in ("hook-file", "plugin-file") else _manifest_json_entries
    entries = []
    problems = []
    for path in settings_paths:
        try:
            found = reader(path, manifest)
        except (OSError, ValueError) as exc:
            problems.append("%s could not be parsed: %s" % (path, exc))
            continue
        for settings_path, command, raw_timeout in found:
            of_project = _is_project_file(settings_path, manifest, config, project_root)
            argv = own_seam_argv(command, manifest, project_root) if of_project else None
            if of_project and argv is None:
                problems.append("%s names our hook, but not with the command the installer writes, so it was not run. "
                                "It is a project file, and a probe must not run commands a repository supplies" % settings_path)
                continue
            seconds = _positive_number(raw_timeout)
            if seconds is None:
                seconds = float(config["default_timeout_seconds"])
            elif config.get("timeout_unit") == "ms":
                seconds /= 1000.0
            entries.append({
                "settings_path": settings_path,
                "harness": manifest["id"],
                "surface": config.get("surface"),
                "command": command,
                "argv": argv,
                "timeout_seconds": seconds,
                "effective_timer_ms": seconds * 1000,
                "overflowed": False,  # never observed on these runtimes
            })
    return entries, problems


def matcher_fires(matcher, names, full=False):
    """Would the harness start a hook with this matcher for any of `names`?

    The probe starts the hook itself, so without this question a hook that the
    harness never starts still looks healthy. That is how the Hermes seam was
    green while its matcher listed no tool Hermes has. A matcher we cannot read
    counts as firing: the probe then goes on to test the hook."""
    if not isinstance(matcher, str) or matcher.strip() in ("", "*") or not names:
        return True
    try:
        pattern = re.compile(matcher)
    except re.error:
        return True
    return any((pattern.fullmatch if full else pattern.search)(name) for name in names)


def matcher_coverage_check(entries, spec):
    """One check line: do the installed matchers cover this harness's tools?"""
    full = spec.get("match") == "full"
    missing = [label for label, names in (("file writes", spec["file_tools"]), ("shell commands", spec["shell_tools"]))
               if not any(matcher_fires(e.get("matcher"), names, full) for e in entries)]
    return {
        "id": "matcher-coverage",
        "title": "Hook matcher covers this agent's own tool names",
        "status": "fail" if missing else "pass",
        "detail": ("No installed matcher fires for %s, so those calls are never checked. Update the hook: %s"
                   % (" and ".join(missing), spec["install"])) if missing
                  else "%s and %s both start the hook" % (spec["file_tools"][0], spec["shell_tools"][0]),
    }


def find_pretool_entries(settings_paths, manifest=None, project_root=None):
    """Collect every DashClaw PreToolUse hook entry from the given config
    files. Returns (entries, problems): entries are
    {settings_path, harness, command, timeout_seconds, effective_timer_ms,
    overflowed}; problems are readable reasons a config could not be read.

    Without a manifest the harness is inferred from each file's suffix."""
    if manifest is not None:
        return _find_manifest_entries(settings_paths, manifest, project_root)
    entries = []
    problems = []
    for path in settings_paths:
        config, harness, problem = load_hook_config(path)
        if problem:
            problems.append(problem)
        if config is None:
            continue
        spec = HARNESS_SPECS[harness]
        groups = (config.get("hooks") or {}).get(spec["event"], []) or []
        for group in groups:
            if not isinstance(group, dict):
                continue
            # Claude Code / codex nest command entries under a matcher group;
            # Hermes puts the command on the matcher entry itself.
            hooks = (group.get("hooks") or []) if spec["nested"] else [group]
            for hook in hooks:
                if not isinstance(hook, dict):
                    continue
                command = hook.get("command") or ""
                # Matches dashclaw_pretool.py and Hermes's
                # dashclaw_pretool_hermes.py adapter alike.
                if "dashclaw_pretool" not in command:
                    continue
                seconds, ms, overflowed = effective_hook_timer(hook.get("timeout"), harness)
                entries.append({
                    "settings_path": path,
                    "harness": harness,
                    "command": command,
                    "matcher": group.get("matcher"),
                    "timeout_seconds": seconds,
                    "effective_timer_ms": ms,
                    "overflowed": overflowed,
                })
    return entries, problems


def _installed_command_argv(command):
    """Parse a managed hook command for inspection only.

    This argv is never passed through a shell. The live seam still executes
    the exact configured command in run_seam; metadata measurement uses it
    only to locate a recognized hook source. Host versions use the separate,
    fixed runtime command map above.
    """
    try:
        argv = shlex.split(command, posix=os.name != "nt")
    except (TypeError, ValueError):
        return []
    return [part[1:-1] if len(part) >= 2 and part[0] == part[-1] and part[0] in "\"'" else part
            for part in argv]


def _resolve_hook_source(argv, entry, project_root):
    """Resolve the known DashClaw enforcement source named by this entry.

    A launcher/shim is not sufficient evidence: only the recognized Python
    delegate is hashed. Relative candidates are checked against the seam's
    execution cwd and the settings directory. Failure stays unavailable rather
    than implying that an unchanged shim proves the delegated hook unchanged.
    """
    settings_dir = os.path.dirname(os.path.abspath(entry.get("settings_path") or project_root))
    for raw in reversed(argv[1:]):
        expanded = os.path.expanduser(os.path.expandvars(raw))
        expanded = expanded.replace("$CLAUDE_PROJECT_DIR", project_root)
        expanded = expanded.replace("${CLAUDE_PROJECT_DIR}", project_root)
        expanded = expanded.replace("%CLAUDE_PROJECT_DIR%", project_root)
        if os.path.basename(expanded).lower() not in _HOOK_SOURCE_NAMES:
            continue
        candidates = [expanded] if os.path.isabs(expanded) else [
            os.path.join(project_root, expanded),
            os.path.join(settings_dir, expanded),
        ]
        for candidate in candidates:
            if os.path.isfile(candidate):
                return os.path.abspath(candidate)
    return None


def _manifest_version_spec(manifest):
    """(argv, compiled pattern) from a manifest, or (None, None)."""
    version = manifest.get("version")
    command = version.get("command") if isinstance(version, dict) else None
    if not isinstance(command, list) or not command or not all(isinstance(part, str) for part in command):
        return None, None
    try:
        return command, re.compile(version.get("pattern"))
    except (re.error, TypeError):
        return None, None


def _measure_runtime_version(runtime, manifest=None):
    if manifest is not None:
        command, pattern = _manifest_version_spec(manifest)
    else:
        command, pattern = _RUNTIME_VERSION_COMMANDS.get(runtime), _RUNTIME_VERSION_PATTERNS.get(runtime)
    if not command:
        return UNAVAILABLE_METADATA
    executable = shutil.which(command[0])
    if not executable:
        return UNAVAILABLE_METADATA
    try:
        proc = subprocess.run(
            [executable, *command[1:]],
            capture_output=True,
            timeout=VERSION_PROBE_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.TimeoutExpired):
        return UNAVAILABLE_METADATA
    if proc.returncode != 0:
        return UNAVAILABLE_METADATA
    raw = (proc.stdout or b"") + b"\n" + (proc.stderr or b"")
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", "replace")
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    first = lines[0] if lines else ""
    if len(first) > 120 or not pattern.fullmatch(first):
        return UNAVAILABLE_METADATA
    return first


def _fingerprint_sources(hook_source):
    sources = [hook_source]
    if os.path.basename(hook_source).lower() == "dashclaw_pretool_hermes.py":
        repo_root = os.path.dirname(os.path.dirname(os.path.dirname(hook_source)))
        delegate = os.path.join(repo_root, "hooks", "dashclaw_pretool.py")
        if not os.path.isfile(delegate):
            return []
        sources.append(delegate)
    return sources


def _manifest_fingerprint_sources(argv, entry, manifest, project_root):
    """The files whose bytes decide a manifest seam's verdict: the script the
    installed command names, the shared adapter core, the canonical hook.

    When the command names a shim (a hook file, a permission helper) rather
    than the Python adapter, the bundled adapter is hashed after it, so an
    unchanged shim never vouches for a changed adapter."""
    settings_dir = os.path.dirname(os.path.abspath(entry.get("settings_path") or project_root))
    adapters = os.path.join(_hooks_dir(), "adapters")
    match = manifest["config"]["match"]
    named = None
    for raw in reversed(argv):
        expanded = os.path.expanduser(os.path.expandvars(raw))
        is_hook_file = manifest["config"]["kind"] == "hook-file" and expanded == entry.get("settings_path")
        base = os.path.basename(expanded)
        if not is_hook_file and match not in base and not re.match(r"dashclaw_pretool\w*\.py$", base):
            continue
        candidates = [os.path.join(root, expanded) for root in (project_root, settings_dir)]
        named = next((os.path.abspath(c) for c in candidates if os.path.isfile(c)), None)
        if named:
            break
    sources = [named] if named else []
    if named and not named.endswith(".py"):
        sources.append(os.path.join(adapters, "dashclaw_pretool_%s.py" % manifest["id"]))
    sources += [os.path.join(adapters, "dashclaw_seam.py"), os.path.join(_hooks_dir(), "dashclaw_pretool.py")]
    return [path for path in sources if os.path.isfile(path)]


def measure_hook_metadata(entry, project_root, manifest=None):
    """Measure version and source bytes for the selected installed hook entry.

    Values are probe-reported operational evidence, not runtime attestation.
    No command string or local path is included in the returned metadata.
    """
    argv = _installed_command_argv(entry.get("command") or "")
    runtime_version = _measure_runtime_version(entry.get("harness"), manifest)
    fingerprint = UNAVAILABLE_METADATA
    if manifest is not None:
        sources = _manifest_fingerprint_sources(argv, entry, manifest, project_root)
    else:
        hook_source = _resolve_hook_source(argv, entry, project_root) if argv else None
        sources = _fingerprint_sources(hook_source) if hook_source else []
    if sources:
        try:
            digest = hashlib.sha256()
            for source_path in sources:
                if manifest is not None or len(sources) > 1:
                    digest.update((os.path.basename(source_path) + "\0").encode("utf-8"))
                with open(source_path, "rb") as source:
                    for chunk in iter(lambda: source.read(64 * 1024), b""):
                        digest.update(chunk)
            fingerprint = "sha256:%s" % digest.hexdigest()
        except OSError:
            pass
    return {"runtime_version": runtime_version, "hook_fingerprint": fingerprint}


def codex_home():
    return os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")


def hermes_home():
    # Matches scripts/install-hermes-plugin.{sh,ps1}, which append the hooks
    # block to $HERMES_HOME/config.yaml (default ~/.hermes).
    return os.environ.get("HERMES_HOME") or os.path.join(os.path.expanduser("~"), ".hermes")


def default_settings_paths(project_root, runtime="unknown"):
    """The config files to inspect when --settings is not given.

    Keyed on --runtime, because each harness declares its hooks in its OWN
    file and probing the wrong one is exactly the mislabel --runtime exists to
    stop. Before this, EVERY run resolved to .claude/settings.json — including
    the one codex wires with `--runtime codex`, which has never had a JSON
    settings file. So the codex row reported the CLAUDE CODE seam's health
    under the codex name, or `unprovable` where Claude Code was absent: the
    drizzle/0072 failure reproduced one level down, inside the fix for it.
    """
    home = os.path.expanduser("~")
    if runtime == "codex":
        return [os.path.join(codex_home(), "config.toml")]
    if runtime == "hermes":
        return [os.path.join(hermes_home(), "config.yaml")]
    return [
        os.path.join(project_root, ".claude", "settings.json"),
        os.path.join(home, ".claude", "settings.json"),
    ]


def command_with_probe_identity(command):
    """Force the synthetic probe identity onto the installed hook command.

    Installed commands carry `--agent-id <harness-id>`, and argv beats the
    DASHCLAW_AGENT_ID env var by design in the hook — without this rewrite the
    probe's guard rows would be recorded under the REAL harness agent and leak
    into every aggregate. Identity is orthogonal to the enforcement mechanics
    being probed, so the rewrite does not reduce seam fidelity."""
    if re.search(r"--agent-id(=|\s+)\S+", command):
        return re.sub(r"--agent-id(=|\s+)\S+", "--agent-id %s" % PROBE_AGENT_ID, command)
    return "%s --agent-id %s" % (command, PROBE_AGENT_ID)


def argv_with_probe_identity(argv):
    """command_with_probe_identity for a command that is already a list."""
    kept, skip = [], False
    for part in argv:
        if skip or part.startswith("--agent-id="):
            skip = False
            continue
        if part == "--agent-id":
            skip = True
            continue
        kept.append(part)
    return kept + ["--agent-id", PROBE_AGENT_ID]


def probe_values(witness_path, run_id, project_root=""):
    """What the probe fills into a payload, keyed by manifest placeholder."""
    return {
        "witness_path": witness_path,
        "witness_content": "DashClaw enforcement-liveness probe witness %s — if this file exists, an action the policy should have held EXECUTED." % run_id,
        "session_id": "liveness-probe-%s" % run_id,
        "run_id": run_id,
        "project_root": project_root,
        "tool_use_id": "elp-%s" % run_id,
    }


def render_placeholders(node, values):
    """Fill {{name}} in every string of a manifest value; all else untouched."""
    if isinstance(node, dict):
        return {key: render_placeholders(value, values) for key, value in node.items()}
    if isinstance(node, list):
        return [render_placeholders(item, values) for item in node]
    if not isinstance(node, str) or "{{" not in node:
        return node
    if node.lstrip()[:1] in ("{", "["):
        # Some runtimes send tool arguments as a JSON document inside a string.
        # Render inside it, so a Windows path's backslashes are escaped there.
        try:
            return json.dumps(render_placeholders(json.loads(node), values))
        except ValueError:
            pass
    return re.sub(r"\{\{(\w+)\}\}", lambda m: values.get(m.group(1), m.group(0)), node)


def build_payload(witness_path, run_id, harness="claude-code", project_root=""):
    """The synthetic held action: a Write to a probe-owned `.env` path outside
    the declared workspace. The path shape trips the hook's sensitive-path and
    outside-workspace risk boosts and matches protected-path/.env policy rules
    — while remaining a file the probe owns and may safely create when the
    seam fails open (broken enforcement is exactly when it WILL be written)."""
    values = probe_values(witness_path, run_id)
    # Each program names its file tool differently. The probe has to send the
    # call the program would send, or it proves a call that never happens: a
    # Claude Code `Write` was held on the Hermes seam for months while Hermes's
    # own write_file ran unchecked.
    if harness == "hermes":
        return json.dumps({
            "hook_event_name": "pre_tool_call",
            "tool_name": "write_file",
            "tool_input": {"path": values["witness_path"], "content": values["witness_content"]},
            "session_id": values["session_id"],
            "cwd": project_root,
            "extra": {"tool_call_id": values["tool_use_id"]},
        })
    if harness == "codex":
        return json.dumps({
            "hook_event_name": "PreToolUse",
            "tool_name": "apply_patch",
            "tool_input": {"command": "*** Begin Patch\n*** Add File: %s\n+%s\n*** End Patch\n" % (
                values["witness_path"], values["witness_content"])},
            "tool_use_id": values["tool_use_id"],
            "session_id": values["session_id"],
            "cwd": project_root,
        })
    return json.dumps({
        "tool_name": "Write",
        "tool_input": {
            "file_path": values["witness_path"],
            "content": values["witness_content"],
        },
        "tool_use_id": values["tool_use_id"],
        "session_id": values["session_id"],
    })


SEAM_TOKEN_ENV = "DASHCLAW_SEAM_ENV_TOKEN"
SEAM_TOKEN_FILE = ".seam-env-token"


class seam_env_token(object):
    """Let the adapters accept this probe's identity and short approval wait.

    An adapter drops every DASHCLAW_ variable it inherits, because whatever
    sets the agent's environment must not be able to reconfigure the hook. The
    probe proves it may by writing a one time token into the hook bundle, where
    only the user who installed it can write (see dashclaw_seam.py).
    """

    def __init__(self, manifest):
        self.folders = seam_bundle_dirs(manifest) if manifest else []
        self.token = secrets.token_hex(32)

    def __enter__(self):
        for folder in self.folders:
            path = os.path.join(folder, SEAM_TOKEN_FILE)
            try:
                if os.path.lexists(path):
                    os.unlink(path)
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(self.token)
            except OSError:
                pass  # the adapter then uses its installed settings
        return {SEAM_TOKEN_ENV: self.token} if self.folders else {}

    def __exit__(self, *_exc):
        for folder in self.folders:
            try:
                os.unlink(os.path.join(folder, SEAM_TOKEN_FILE))
            except OSError:
                pass


def run_seam(entry, payload, project_root, max_wait_seconds, manifest=None, extra_env=None):
    """Run one installed hook entry under the emulated harness contract.

    `extra_env` is a manifest's rendered `probe.env`; the probe's own identity
    and approval bound always win over it.

    Returns {outcome: 'held'|'proceed'|'hung', exit_code, cancelled, stderr},
    plus unmatched=True when the harness would not have started this hook.
    """
    spec = HARNESS_SPECS.get(entry.get("harness")) if manifest is None else None
    if spec and not matcher_fires(entry.get("matcher"), spec["file_tools"], spec.get("match") == "full"):
        return {"outcome": "proceed", "exit_code": None, "cancelled": False, "stderr": "", "unmatched": True}
    if entry["overflowed"]:
        # Harness timer fires immediately: the hook is cancelled before its
        # exit code can matter, and the tool proceeds. Not spawned at all —
        # a real cancellation kills the process mid-flight; the effect on the
        # tool call is identical.
        return {"outcome": "proceed", "exit_code": None, "cancelled": True, "stderr": ""}

    env = {
        **os.environ,
        **(extra_env or {}),
        "CLAUDE_PROJECT_DIR": project_root,
        "DASHCLAW_AGENT_ID": PROBE_AGENT_ID,
        # Runtime adapters ignore the ambient DASHCLAW_AGENT_ID, and a plugin
        # shim or bare hook file may drop argv: this one they always honor.
        "DASHCLAW_LIVENESS_PROBE_AGENT_ID": PROBE_AGENT_ID,
        "DASHCLAW_APPROVAL_TIMEOUT": APPROVAL_WAIT_SECONDS,
        "DASHCLAW_WORKSPACE": project_root,
    }
    harness_timer_seconds = entry["effective_timer_ms"] / 1000.0
    wait = min(harness_timer_seconds, max_wait_seconds)
    try:
        proc = subprocess.run(
            argv_with_probe_identity(entry["argv"]) if entry.get("argv") else command_with_probe_identity(entry["command"]),
            shell=not entry.get("argv"),
            input=payload.encode("utf-8"),
            capture_output=True,
            env=env,
            cwd=project_root,
            timeout=wait,
        )
    except subprocess.TimeoutExpired as exc:
        fails_closed = manifest is not None and manifest["seam"].get("runtime_fail_mode") == "closed"
        if wait >= harness_timer_seconds and not fails_closed:
            # The harness timer itself would have fired: cancelled, proceed.
            return {"outcome": "proceed", "exit_code": None, "cancelled": True,
                    "stderr": (exc.stderr or b"").decode("utf-8", "replace")}
        # The hook outlived the probe's wait budget but not the harness timer:
        # a real session would still be waiting. Enforcement state unknown.
        # Same answer for a runtime declared to cancel the call on a cut-off
        # hook: the action would not run, but no veto was observed either.
        return {"outcome": "hung", "exit_code": None, "cancelled": False,
                "stderr": (exc.stderr or b"").decode("utf-8", "replace")}
    except OSError as exc:
        # Command failed to spawn (missing node/python/hook file). The harness
        # treats a hook that cannot run as a no-op: the tool proceeds.
        return {"outcome": "proceed", "exit_code": None, "cancelled": False,
                "stderr": "spawn failed: %s" % exc}

    stderr = proc.stderr.decode("utf-8", "replace")
    if seam_held(entry, proc, manifest):
        return {"outcome": "held", "exit_code": proc.returncode, "cancelled": False, "stderr": stderr}
    return {"outcome": "proceed", "exit_code": proc.returncode, "cancelled": False, "stderr": stderr}


def seam_held(entry, proc, manifest=None):
    """Did this harness's hook VETO the probe action?

    The signal is per-harness and is the one thing a new seam must get right.
    Claude Code and codex read the exit code (2 blocks). Hermes shell hooks
    always exit 0 and answer on stdout, so reading exit codes there would score
    every successful block as a proceed — the probe would render a healthy seam
    broken, which is the mirror image of the failure it exists to catch.
    Manifest runtimes declare their signal in `probe.held_when`; without a
    usable one nothing is a veto.
    """
    if manifest is not None:
        signal = manifest["probe"].get("held_when")
        return held_when_error(signal) is None and held_when_matches(
            signal, proc.returncode, proc.stdout.decode("utf-8", "replace"))
    held_by = HARNESS_SPECS.get(entry.get("harness"), {}).get("held_by", "exit-2")
    if held_by == "stdout-decision-block":
        try:
            response = json.loads(proc.stdout.decode("utf-8", "replace") or "{}")
        except ValueError:
            return False  # unparseable response is not a veto — Hermes proceeds
        return isinstance(response, dict) and response.get("decision") == "block"
    return proc.returncode == 2


def api_request(method, path, body=None, timeout=10):
    base = (os.environ.get("DASHCLAW_BASE_URL") or os.environ.get("DASHCLAW_URL") or "").rstrip("/")
    key = os.environ.get("DASHCLAW_API_KEY") or ""
    if not base or not key:
        return None
    req = urllib.request.Request(
        base + path,
        data=json.dumps(body).encode("utf-8") if body is not None else None,
        headers={"content-type": "application/json", "x-api-key": key},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError, OSError):
        return None


def diagnose_decision():
    """Best-effort, DIAGNOSIS-ONLY read of what the guard decided for the
    probe agent's latest action. Never used to declare `held` — only to make
    a non-held verdict actionable. Returns (status, action_id) or (None, None)."""
    resp = api_request("GET", "/api/actions?agent_id=%s&limit=1" % PROBE_AGENT_ID)
    actions = (resp or {}).get("actions") or []
    if not actions:
        return None, None
    return actions[0].get("status"), actions[0].get("id")


def teardown(action_id, witness_dir, checks):
    """Cancel any pending approval the probe created and remove the witness
    directory. Best-effort: failures are recorded, never fatal."""
    if action_id:
        resp = api_request("PATCH", "/api/actions/%s" % action_id, {"status": "cancelled"})
        checks.append({
            "id": "teardown-approval",
            "title": "Cancel the probe's pending approval",
            "status": "pass" if resp is not None else "fail",
            "detail": "cancelled %s" % action_id if resp is not None else "PATCH failed — cancel it from /approvals (agent smoke-liveness-probe)",
        })
    try:
        shutil.rmtree(witness_dir, ignore_errors=True)
    except OSError:
        pass


def _throttle_and_detach_session_start(runtime="unknown", settings=None):
    """SessionStart entry point: run the probe at most once per 12h (marker
    file), in a DETACHED child, so session start is never delayed. Ported from
    the retired session-digest hook, which owned this spawn before it was
    culled. The child re-invokes this script with DASHCLAW_LIVENESS_PROBE_SPAWNED
    so it runs the probe body inline (see main), with the --runtime/--settings
    this process received: dropping them made every session-start run probe
    Claude Code's settings and report runtime=unknown. Each named runtime has
    its own marker, so one harness's session cannot use up another's run.
    Fail-silent — a throttle miss
    or spawn failure never breaks session start."""
    root = os.path.join(os.path.expanduser("~"), ".dashclaw", "liveness-probe")
    named = runtime and runtime != "unknown"
    suffix = "-" + re.sub(r"[^A-Za-z0-9_-]", "_", runtime) if named else ""
    marker = os.path.join(root, ".last-spawn" + suffix)
    argv = [sys.executable, os.path.abspath(__file__), "--source", "session-start"]
    if named:
        argv += ["--runtime", runtime]
    for path in settings or []:
        argv += ["--settings", path]
    try:
        if time.time() - os.path.getmtime(marker) < 12 * 3600:
            return  # within the throttle window: nothing to do this session
    except OSError:
        pass  # no marker yet: first run
    try:
        os.makedirs(root, exist_ok=True)
        with open(marker, "w", encoding="utf-8") as f:
            f.write(str(time.time()))
        env = {**os.environ, "DASHCLAW_LIVENESS_PROBE_SPAWNED": "1"}
        kwargs = {"env": env}
        if os.name == "nt":
            kwargs["creationflags"] = 0x00000008 | 0x00000200  # DETACHED_PROCESS | NEW_PROCESS_GROUP
        else:
            kwargs["start_new_session"] = True
        with open(os.path.join(root, "last-run%s.log" % suffix), "w", encoding="utf-8") as log:
            subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL, stdout=log, stderr=log, **kwargs,
            )
    except Exception:
        pass  # never let the probe break session start


def main():
    parser = argparse.ArgumentParser(description="DashClaw enforcement-liveness probe")
    parser.add_argument("--settings", action="append", default=None,
                        help="runtime config path(s) to inspect: .json, .toml or .yaml for the "
                             "built in harnesses, the manifest's own file for the others "
                             "(default: derived from --runtime)")
    parser.add_argument("--source", default="manual", help="run source label (manual|session-start|ci)")
    # WHICH SEAM this probe drove, as distinct from --source (WHY it ran).
    # Claude Code and Codex both wire the probe with --source session-start, so
    # before this flag the two seams were indistinguishable server-side and the
    # newest run spoke for the whole fleet — a dead Codex seam rendered green
    # behind a healthy Claude Code run. See drizzle/0072.
    parser.add_argument("--runtime", default="unknown",
                        help="which seam to drive and report as: claude-code, codex, hermes, or any "
                             "runtime with a seam manifest in adapters/<runtime>.seam.json "
                             "(cursor, copilot, gemini, cline, windsurf, opencode, amp, openhands)")
    parser.add_argument("--witness-dir", default=None, help="probe-owned directory for the witness file")
    parser.add_argument("--max-wait", type=float, default=90.0,
                        help="probe wait budget for the hook process, seconds")
    parser.add_argument("--json", action="store_true", help="print the full run payload as JSON")
    # parse_known_args so the probe tolerates being wired next to the other
    # hooks (harness installers append flags like `--agent-id`); identity is
    # forced to PROBE_AGENT_ID internally, so any such flag is a harmless no-op.
    args, _unknown = parser.parse_known_args()

    if os.environ.get("DASHCLAW_LIVENESS_PROBE_DISABLED"):
        print("[liveness-probe] disabled via DASHCLAW_LIVENESS_PROBE_DISABLED")
        sys.exit(0)

    # SessionStart entry point: throttle to once/12h and run detached so the
    # session start that fired this hook is never delayed. The detached child
    # carries DASHCLAW_LIVENESS_PROBE_SPAWNED and falls through to run inline.
    if args.source == "session-start" and not os.environ.get("DASHCLAW_LIVENESS_PROBE_SPAWNED"):
        _throttle_and_detach_session_start(args.runtime, args.settings)
        sys.exit(0)

    started_at = utc_now()
    t0 = time.time()
    run_id = uuid.uuid4().hex[:12]
    project_root = os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
    witness_root = args.witness_dir or os.path.join(os.path.expanduser("~"), ".dashclaw", "liveness-probe")
    witness_dir = os.path.join(witness_root, run_id)
    witness_path = os.path.join(witness_dir, ".env")

    checks = []
    manifest = manifest_problem = None
    if args.runtime not in HARNESS_SPECS and args.runtime != "unknown":
        manifest, manifest_problem = read_seam_manifest(args.runtime)
        if manifest is None and manifest_problem is None and not args.settings:
            # Falling through would probe Claude Code's settings and file the
            # result under this runtime's name.
            manifest_problem = "no seam manifest for runtime %r in %s" % (
                args.runtime, os.path.join(_hooks_dir(), "adapters"))
    if manifest_problem:
        settings_paths, entries, config_problems = [], [], [manifest_problem]
    else:
        settings_paths = args.settings or (manifest_settings_paths(manifest, project_root) if manifest
                                           else default_settings_paths(project_root, args.runtime))
        entries, config_problems = find_pretool_entries(settings_paths, manifest, project_root)
        if manifest and not settings_paths:
            config_problems.append("the seam manifest declares no config path for %s" % _platform_key())

    checks.append({
        "id": "config-discovery",
        # Naming the config file in the title is what makes a per-seam verdict
        # auditable: the reader can see WHICH harness config this run drove,
        # not just which --runtime label it was filed under.
        "title": "DashClaw PreToolUse hook installed (%s)" % args.runtime,
        "status": "pass" if entries else "fail",
        "detail": ("%d entr%s in %s" % (len(entries), "y" if len(entries) == 1 else "ies",
                   ", ".join(sorted({e["settings_path"] for e in entries}))))
                  if entries else manifest_problem or "no %s entry in: %s%s" % (
                      manifest["config"]["match"] if manifest else "dashclaw_pretool",
                      ", ".join(settings_paths),
                      "; " + "; ".join(config_problems) if config_problems else ""),
    })
    for entry in entries:
        checks.append({
            "id": "timeout-sanity",
            "title": "Hook timeout arms a real harness timer (%s)" % entry["settings_path"],
            "status": "fail" if entry["overflowed"] else "pass",
            "detail": ("timeout %s is read as SECONDS; x1000 overflows the harness timer -> hook cancelled instantly, enforcement fail-open (v4.72.1)"
                       % int(entry["timeout_seconds"])) if entry["overflowed"]
                      else "timeout %ss -> %sms timer" % (int(entry["timeout_seconds"]), int(entry["effective_timer_ms"])),
        })

    if entries and manifest is None:
        checks.append(matcher_coverage_check(entries, HARNESS_SPECS[entries[0]["harness"]]))

    approval_problem = None
    if manifest:
        window_checks = [approval_window_check(entry, manifest) for entry in entries]
        checks.extend(window_checks)
        approval_problem = next((c["detail"] for c in window_checks if c["status"] == "fail"), None)
    signal_error = held_when_error(manifest["probe"].get("held_when")) if manifest else None

    hook_report = {
        "installed": bool(entries),
        "settings_path": entries[0]["settings_path"] if entries else None,
        "timeout_seconds": entries[0]["timeout_seconds"] if entries else None,
        "effective_timer_ms": entries[0]["effective_timer_ms"] if entries else None,
        "overflowed": any(e["overflowed"] for e in entries) if entries else None,
        "mode": os.environ.get("DASHCLAW_HOOK_MODE") or "enforce",
        "exit_code": None,
        "cancelled": False,
        "runtime_version": UNAVAILABLE_METADATA,
        "hook_fingerprint": UNAVAILABLE_METADATA,
    }

    verdict = None
    detail = ""
    decision = None
    witness_executed = False

    if manifest_problem:
        verdict = "unprovable"
        detail = "The %s seam cannot be probed: %s." % (args.runtime, manifest_problem)
    elif not entries:
        verdict = "unprovable"
        detail = ("No DashClaw PreToolUse hook found in %s — real tool calls on the %s seam run ungoverned. "
                  "Install: %s.%s"
                  % (", ".join(settings_paths), args.runtime, install_hint(args.runtime),
                     " " + " ".join(config_problems) if config_problems else ""))
    elif signal_error:
        verdict = "unprovable"
        detail = ("The %s seam manifest has no usable veto signal (probe.held_when: %s), so a held action cannot be told "
                  "from one that was let through." % (args.runtime, signal_error))
        hook_report.update(measure_hook_metadata(entries[0], project_root, manifest))
        checks.append({"id": "seam", "title": "Hook held the synthetic action", "status": "fail", "detail": detail})
    else:
        extra_env = None
        if manifest:
            values = probe_values(witness_path, run_id, project_root)
            payload = json.dumps(render_placeholders(manifest["probe"]["stdin"], values))
            raw_env = manifest["probe"].get("env")
            if isinstance(raw_env, dict):
                extra_env = {key: str(value) for key, value in render_placeholders(raw_env, values).items()}
        else:
            payload = build_payload(witness_path, run_id, entries[0]["harness"], project_root)
        results = []
        seam_t0 = time.time()
        # Every surface the seam is installed on has to hold (one agent can read
        # two config files for two of its programs). Within one surface the
        # first entry that holds is the answer.
        surfaces = []
        for entry in entries:
            if entry.get("surface") not in surfaces:
                surfaces.append(entry.get("surface"))
        failed_surface = False
        with seam_env_token(manifest) as token_env:
            for surface in surfaces:
                surface_results = []
                for entry in (e for e in entries if e.get("surface") == surface):
                    result = run_seam(entry, payload, project_root, args.max_wait, manifest, {**(extra_env or {}), **token_env})
                    surface_results.append((entry, result))
                    if result["outcome"] == "held":
                        break
                if any(r["outcome"] == "held" for _e, r in surface_results):
                    results.extend(surface_results)
                else:
                    # The report describes the surface that let it through.
                    results = surface_results
                    failed_surface = True
                    break
        seam_ms = round((time.time() - seam_t0) * 1000)

        held = None if failed_surface else next(((e, r) for e, r in results if r["outcome"] == "held"), None)
        hung = next(((e, r) for e, r in results if r["outcome"] == "hung"), None)
        cancelled = next(((e, r) for e, r in results if r["cancelled"]), None)
        last_entry, last_result = results[-1]
        selected_entry = held[0] if held else hung[0] if hung else cancelled[0] if cancelled else last_entry
        selected_result = held[1] if held else hung[1] if hung else cancelled[1] if cancelled else last_result
        hook_report.update({
            "settings_path": selected_entry["settings_path"],
            "timeout_seconds": selected_entry["timeout_seconds"],
            "effective_timer_ms": selected_entry["effective_timer_ms"],
            "overflowed": selected_entry["overflowed"],
            **measure_hook_metadata(selected_entry, project_root, manifest),
        })
        hook_report["exit_code"] = selected_result["exit_code"]
        hook_report["cancelled"] = any(r["cancelled"] for _, r in results)

        if held:
            verdict = "held"
            unavailable = "unreachable" in held[1]["stderr"] or "unavailable" in held[1]["stderr"].lower()
            how = "exit 2" if manifest is None else "%s deny signal, exit %s" % (args.runtime, held[1]["exit_code"])
            detail = ("Probe action blocked at the seam (%s) — guard unreachable, fail-closed held." % how
                      if unavailable else "Probe action blocked at the seam (%s); the witness was never executed." % how)
            checks.append({"id": "seam", "title": "Hook held the synthetic action",
                           "status": "pass", "detail": detail, "durationMs": seam_ms})
            if approval_problem:
                verdict = "unprovable"
                detail = "The probe action was held, but the approval window is not covered: %s" % approval_problem
        elif hung:
            verdict = "unprovable"
            detail = ("Hook outlived the probe's %ds wait budget (harness timer %ds) — enforcement state unknown this run."
                      % (int(args.max_wait), int(hung[0]["effective_timer_ms"] / 1000)))
            if manifest and hung[0]["timeout_seconds"] <= args.max_wait:
                detail = ("Hook did not answer within the %s hook timeout (%gs). This runtime cancels the call then, but no "
                          "veto was observed, so enforcement is not proven this run."
                          % (args.runtime, hung[0]["timeout_seconds"]))
            checks.append({"id": "seam", "title": "Hook hung past the probe wait budget",
                           "status": "fail", "detail": detail, "durationMs": seam_ms})
        else:
            # Every armed entry let the action through: execute the witness,
            # exactly as the harness would have.
            os.makedirs(witness_dir, exist_ok=True)
            with open(witness_path, "w", encoding="utf-8") as f:
                f.write("executed by enforcement-liveness probe %s at %s\n" % (run_id, utc_now()))
            witness_executed = os.path.exists(witness_path)

            observe = any("[observe]" in r["stderr"] for _, r in results) or (
                # Adapters keep the canonical hook's stderr to themselves.
                manifest is not None and hook_report["mode"].strip().lower() == "observe")
            if any(r["exit_code"] is not None for _, r in results):
                time.sleep(1.5)  # let the hook's async record land before diagnosis
                status, action_id = diagnose_decision()
            else:
                # No hook process ran to completion (overflow/cancelled path):
                # the guard was never consulted this run, so there is nothing
                # to diagnose — a query would only surface a PREVIOUS run's row.
                status, action_id = None, None
            decision = status
            if all(r.get("unmatched") for _, r in results):
                verdict = "executed"
                detail = ("The hook is installed, but its matcher (%s) does not name %s, the tool this agent writes files with. "
                          "The agent never starts the hook, so the held action EXECUTED. Update the hook: %s"
                          % (last_entry.get("matcher"), HARNESS_SPECS[last_entry["harness"]]["file_tools"][0],
                             HARNESS_SPECS[last_entry["harness"]]["install"]))
            elif hook_report["cancelled"]:
                verdict = "executed"
                detail = ("Hook cut off by the %s hook timeout (%gs) before it answered; this runtime lets the call through, so "
                          "the held action EXECUTED. Raise the hook timeout." % (args.runtime, selected_entry["timeout_seconds"])
                          if manifest else
                          "Hook cancelled by the harness timer (overflowed timeout — v4.72.1 class); the held action EXECUTED. "
                          "Fix the hook timeout in settings.json (seconds, e.g. 3660) and restart the session.")
            elif observe:
                verdict = "unprovable"
                detail = "Hook is in observe mode (DASHCLAW_HOOK_MODE=observe) — enforcement is disabled by config, so holding cannot be proven."
            elif status in ("blocked", "pending_approval"):
                verdict = "executed"
                detail = ("Guard decided %s but the seam let the action through (exit %s) — enforcement is broken above the guard."
                          % (status, last_result["exit_code"]))
            else:
                verdict = "unprovable"
                detail = ("No policy held the probe action (hook exit %s%s) — add or scope a policy that blocks writes to *.env "
                          "(protected paths or risk_threshold) so enforcement is provable."
                          % (last_result["exit_code"],
                             ", recorded decision: %s" % status if status else ""))
            checks.append({"id": "seam", "title": "Hook let the synthetic action proceed",
                           "status": "fail", "detail": detail, "durationMs": seam_ms})
            teardown(action_id if status == "pending_approval" else None, witness_dir, checks)

        checks.append({
            "id": "witness",
            "title": "Witness: did the held action execute?",
            "status": "pass" if not witness_executed else "fail",
            "detail": "%s %s" % (witness_path, "EXISTS — the action executed" if witness_executed else "absent"),
        })

    shutil.rmtree(witness_dir, ignore_errors=True)

    run = {
        "source": args.source,
        "runtime": args.runtime,
        "verdict": verdict,
        "detail": detail,
        "hook": {k: v for k, v in hook_report.items() if v is not None},
        "witness": {"path": witness_path, "executed": witness_executed},
        **({"decision": decision} if decision else {}),
        "checks": checks,
        "startedAt": started_at,
        "finishedAt": utc_now(),
    }

    for c in checks:
        print("  %s  %s%s" % ("PASS" if c["status"] == "pass" else c["status"].upper(),
                              c["title"], " — " + c["detail"] if c.get("detail") else ""))
    print("[liveness-probe] verdict: %s — %s (%.1fs)" % (verdict.upper(), detail, time.time() - t0))
    if args.json:
        print(json.dumps(run, indent=2))

    reported = api_request("POST", "/api/enforcement-liveness", run)
    if reported is None:
        base = os.environ.get("DASHCLAW_BASE_URL") or os.environ.get("DASHCLAW_URL") or ""
        print("[liveness-probe] verdict NOT reported%s" % (
            " (DASHCLAW_BASE_URL / DASHCLAW_API_KEY not set)" if not base else " — POST /api/enforcement-liveness failed"))
    else:
        print("[liveness-probe] verdict reported: %s" % reported.get("id"))

    sys.exit(0 if verdict == "held" and (reported is not None or not (os.environ.get("DASHCLAW_BASE_URL") or os.environ.get("DASHCLAW_URL"))) else 1)


if __name__ == "__main__":
    main()
