"""Which settings the hooks take from which file.

An agent that can write a project's .env must not be able to weaken the hook
that governs it. So the sources are trusted in this order:

  1. the environment the harness was started with
  2. the installer's own file: the .env in the same folder as the hook script
  3. every other .env.local and .env, from the hook's folder upward. These are
     project files, and they may tighten the guard but never loosen it.

The environment always wins. Between files, the stricter value of a setting that
weakens or tightens the guard counts. The server address, the key and the agent
id only come from a project file when no trusted source has them. A setting that
is not named here is never taken from a project file.

Every hook script loads its settings through this module, so they all resolve
the same server: the state they share is named after it.

Standard library only.
"""

import os

from .tool_recognizer import categories_from

# Unlimited waits let calls run: the harness cuts off a hook after an hour
# (Codex) or 3660 seconds (Claude Code) and then runs the call that was waiting.
_LONGEST_APPROVAL_WAIT = 3000
_LONGEST_REQUEST = 60


# How strict a value is, higher is stricter, and the value that applies when
# nothing is set. A value the hook does not know ranks as it is treated there.
_STRICTNESS = {
    "DASHCLAW_HOOK_MODE": (lambda v: int(v == "enforce"), "enforce"),
    "DASHCLAW_GUARD_UNAVAILABLE_POLICY": (
        lambda v: {"allow": 0, "warn": 1}.get(v.lower(), 2), "block"),
    "DASHCLAW_PERMISSION_MODE": (
        lambda v: {"readonly": 2, "workspace_write": 1}.get(v, 0), "danger"),
    "DASHCLAW_EXECUTION_CLAIM_POLICY": (lambda v: int(v.lower() == "block"), "proceed"),
    "DASHCLAW_REQUIRE_EXECUTION_CLAIMS": (lambda v: int(v.lower() in ("1", "true")), "0"),
    # One identity for all sub-agents hides them from policies that name one.
    "DASHCLAW_SUBAGENT_IDENTITY": (lambda v: int(v.lower() == "distinct"), "distinct"),
    # Without containment the server asks for an approval instead.
    "DASHCLAW_CONTAINMENT": (lambda v: int(v == "0"), "1"),
    "DASHCLAW_CONTAINMENT_REWRITE": (lambda v: int(v != "1"), "1"),
    "DASHCLAW_DB_CONTAINMENT": (lambda v: int(v == "0"), "1"),
}
_CATEGORIES = "DASHCLAW_GOVERNED_CATEGORIES"

# Settings no project file may touch: any value weakens the guard, or could.
_TRUSTED_ONLY = frozenset({
    "DASHCLAW_LIVENESS_PROBE_DISABLED",
    "DASHCLAW_CONTAINMENT_DIFF_CAP_BYTES",  # the diff a reviewer gets to see
    "DASHCLAW_NEON_API_BASE",               # where the database key is sent
})
# Filled in from a project file only when no trusted source has them.
_ADDRESS = ("DASHCLAW_BASE_URL", "DASHCLAW_URL")
_IDENTITY = ("DASHCLAW_API_KEY", "DASHCLAW_AGENT_ID")
# The same, for settings that say nothing about how strict the guard is.
_NEUTRAL = (
    "DASHCLAW_HOOK_DEBUG", "DASHCLAW_TRACK_TEXT_TURNS", "DASHCLAW_DB_CONTAINMENT_TTL_HOURS",
    "NEON_API_KEY", "NEON_PROJECT_ID", "DATABASE_URL",
)


def parse_line(line):
    """(name, value) of one dotenv line, or None when it sets nothing."""
    line = line.strip()
    if not line or line.startswith("#") or "=" not in line:
        return None
    key, _, val = line.partition("=")
    key = key.strip()
    val = val.split(" #")[0].strip().strip('"').strip("'").strip()
    # A blank means "not set" to every reader, so it must not hide a real value
    # in another file. A NUL cannot be stored in the environment, and Windows
    # refuses more than 32767 characters.
    if not key or not val or "\0" in key + val or len(key + val) > 32000:
        return None
    return key, val


def _read(path):
    """The settings of one file. A file that cannot be read never crashes the
    hook: Claude Code runs the tool call when a PreToolUse hook crashes."""
    found = {}
    try:
        # utf-8-sig: Windows editors may put a byte order mark before the first name.
        with open(path, encoding="utf-8-sig", errors="replace") as f:
            for line in f:
                pair = parse_line(line)
                if pair:
                    found.setdefault(*pair)
    except OSError:
        pass
    return found


def _project_files(hook_dir, trusted_path):
    """[(path, settings)], nearest first. The walk covers hooks/X.py in a
    checkout (project root one folder up) and .claude/hooks/X.py (two up)."""
    files, folder = [], hook_dir
    for _ in range(5):
        for name in (".env.local", ".env"):
            path = os.path.join(folder, name)
            if path != trusted_path:
                files.append((path, _read(path)))
        parent = os.path.dirname(folder)
        if parent == folder:
            break
        folder = parent
    return files


def _number(value):
    try:
        number = float(value)
    except ValueError:
        return -1.0
    return number if number >= 0 else -1.0  # also for NaN


def _limit_is_safe(name, value):
    """False for a limit that could let a call run, and for one that is not a
    number: nobody can say what that one was meant to do."""
    number = _number(value)
    if name == "DASHCLAW_APPROVAL_TIMEOUT":
        return 0 <= number <= _LONGEST_APPROVAL_WAIT
    if name in ("DASHCLAW_GUARD_TIMEOUT", "DASHCLAW_GUARD_CONNECT_TIMEOUT"):
        # A guard that gets no time to answer counts as down. Where the owner
        # chose to run calls while it is down, a short limit runs all of them.
        fails_open = os.environ.get("DASHCLAW_GUARD_UNAVAILABLE_POLICY", "").lower() in ("allow", "warn")
        shortest = {"DASHCLAW_GUARD_TIMEOUT": 5, "DASHCLAW_GUARD_CONNECT_TIMEOUT": 2}[name] if fails_open else 0
        return shortest <= number <= _LONGEST_REQUEST
    if name == "DASHCLAW_GUARD_RETRIES":
        return value in ("0", "1", "2")
    # How long a script the agent wrote is remembered: shorter forgets evidence.
    return number >= 60


_LIMITS = (
    "DASHCLAW_APPROVAL_TIMEOUT", "DASHCLAW_GUARD_TIMEOUT", "DASHCLAW_GUARD_CONNECT_TIMEOUT",
    "DASHCLAW_GUARD_RETRIES", "DASHCLAW_SCRIPT_EXEC_TTL_MINUTES",
)


def _inside_current_folder(value):
    """A wider workspace makes a write outside the project look like one inside."""
    try:
        here = os.path.normcase(os.getcwd())
    except OSError:
        return False
    there = os.path.normcase(os.path.abspath(value))
    return there == here or there.startswith(here.rstrip(os.sep) + os.sep)


class _Loader:
    def __init__(self, hook_dir):
        self.trusted_path = os.path.join(hook_dir, ".env")
        self.from_environment = frozenset(os.environ)
        self.installed = _read(self.trusted_path)
        self.files = _project_files(hook_dir, self.trusted_path)
        self.ignored = []

    def run(self):
        for name, value in self.installed.items():
            os.environ.setdefault(name, value)
        for name in _STRICTNESS:
            self._keep_strictest(name)
        self._keep_strictest(_CATEGORIES)
        for name in _LIMITS:
            self._fill(name, lambda value, name=name: _limit_is_safe(name, value))
        self._fill("DASHCLAW_WORKSPACE", _inside_current_folder)
        for name in _TRUSTED_ONLY:
            self._fill(name, lambda value: False)
        self._fill_address()
        for name in _IDENTITY:
            self._fill(name)
        for name in _NEUTRAL:
            self._fill(name, report=False)
        self._refuse_rerouting()
        return self.ignored

    def _lines(self, name):
        return [(path, found[name]) for path, found in self.files if name in found]

    def _ignore(self, name, path):
        """Note a line that is not followed. Its value is never kept."""
        self.ignored.append((name, path, self._owner(name)))

    def _owner(self, name):
        """Where a trusted source sets this, or "" when none does."""
        names = _ADDRESS if name in _ADDRESS else (name,)
        if any(n in self.from_environment for n in names):
            return "the environment"
        return self.trusted_path if any(n in self.installed for n in names) else ""

    def _keep_strictest(self, name):
        # From the farthest file to the nearest: each one may tighten what the
        # files before it left, and that is all it may do.
        for path, value in reversed(self._lines(name)):
            current = os.environ.get(name) or _default(name)
            looser, stricter = not _as_strict(name, value, current), not _as_strict(name, current, value)
            if name in self.from_environment:
                if looser or stricter:
                    self._ignore(name, path)
            elif looser:
                self.ignored.append((name, path, ""))
            elif stricter:
                os.environ[name] = value

    def _fill(self, name, is_safe=lambda value: True, report=True):
        trusted = name in self.from_environment or name in self.installed
        for path, value in self._lines(name):
            if trusted:
                if report and value != os.environ.get(name):
                    self._ignore(name, path)
            elif not is_safe(value):
                self.ignored.append((name, path, ""))
            else:
                os.environ.setdefault(name, value)  # the nearest file wins

    def _fill_address(self):
        """The two names are aliases, so a trusted value under one of them also
        keeps a project file from adding the other."""
        trusted = [os.environ[n].rstrip("/") for n in _ADDRESS
                   if n in self.from_environment or n in self.installed]
        for name in _ADDRESS:
            for path, value in self._lines(name):
                if not trusted:
                    os.environ.setdefault(name, value)
                elif value.rstrip("/") not in trusted:
                    self._ignore(name, path)

    def _refuse_rerouting(self):
        """A proxy, or a certificate that makes a stranger's server look genuine,
        lets another machine answer for the guard."""
        address = os.environ.get("DASHCLAW_BASE_URL") or os.environ.get("DASHCLAW_URL") or ""
        scheme = address.partition(":")[0].lower()
        steering = {scheme + "_proxy"}
        if scheme == "https":
            steering |= {"ssl_cert_file", "ssl_cert_dir"}
        if scheme + "_proxy" in {name.lower() for name in os.environ}:
            steering.add("no_proxy")
        for path, found in self.files:
            for name, value in found.items():
                if name.lower() in steering and value != os.environ.get(name):
                    self._ignore(name, path)


def _default(name):
    return "" if name == _CATEGORIES else _STRICTNESS[name][1]


def _as_strict(name, value, other):
    """True when `value` guards at least as much as `other`."""
    if name == _CATEGORIES:
        return categories_from(value) >= categories_from(other)
    strictness = _STRICTNESS[name][0]
    return strictness(value) >= strictness(other)


def load(hook_file):
    """Load the settings for one hook script into the environment. Returns the
    project file lines that were not followed, as [(name, path, owner)]; owner is
    the trusted source that has the setting, or ""."""
    # Test isolation: the caller passes everything the hook may see. Never set
    # this in production.
    if os.environ.get("DASHCLAW_DISABLE_DOTENV"):
        return []
    return _Loader(os.path.dirname(os.path.abspath(hook_file))).run()


def installer_file(hook_file):
    """The .env next to the hook script, or "" for a plugin: an update of a
    plugin replaces its folder, and a file in it with it."""
    if os.environ.get("CLAUDE_PLUGIN_ROOT"):
        return ""
    return os.path.join(os.path.dirname(os.path.abspath(hook_file)), ".env")


def ignored_sentence(name, path, owner, hook_file):
    """One plain sentence for the person at the terminal. Never holds a value:
    some of these settings are keys."""
    if owner:
        return ("[DashClaw] Ignored %s in %s, because %s already sets it: change it there if you want "
                "another value." % (name, path, owner))
    place = installer_file(hook_file)
    place = place and "move that line to %s or " % place
    return ("[DashClaw] Ignored %s in %s, because a project file may not loosen the guard: if you want it, "
            "%sset it in the environment that starts your agent." % (name, path, place))
