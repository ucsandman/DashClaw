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
import stat
import sys
import time

from .tool_recognizer import categories_come_from_project_file, categories_from

# Unlimited waits let calls run: the harness cuts off a hook after an hour
# (Codex) or 3660 seconds (Claude Code) and then runs the call that was waiting.
_LONGEST_APPROVAL_WAIT = 3000
_LONGEST_REQUEST = 60
# More than any real settings file, and still read in no time.
_LARGEST_FILE = 256 * 1024
# The kernel answers for the files below these. They pass for plain files of
# size 0, and some of them have no end.
_KERNEL_FOLDERS = ("/proc/", "/sys/")
# Seconds, for all files together: some secret managers serve a .env through a
# named pipe and fill it once it is opened.
_LONGEST_WAIT = 3
_PAUSE = 0.02
_waited = 0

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
_NOT_FROM_PROJECTS = frozenset({
    "DASHCLAW_LIVENESS_PROBE_DISABLED",
    "DASHCLAW_CONTAINMENT_DIFF_CAP_BYTES",  # the diff a reviewer gets to see
    "DASHCLAW_NEON_API_BASE",               # where the database key is sent
    # NEON_API_KEY and NEON_PROJECT_ID are not taken from a project file either:
    # with them the server may answer "run it on a copy" where it would have asked
    # a person. They are not in this list, because projects that use Neon have
    # them for themselves, and each of those would get a message on every call.
})
# Filled in from a project file only when no trusted source has them.
_ADDRESS = ("DASHCLAW_BASE_URL", "DASHCLAW_URL")
_IDENTITY = ("DASHCLAW_API_KEY", "DASHCLAW_AGENT_ID")
# The same, for settings that say nothing about how strict the guard is.
_NEUTRAL = ("DASHCLAW_HOOK_DEBUG", "DASHCLAW_TRACK_TEXT_TURNS", "DASHCLAW_DB_CONTAINMENT_TTL_HOURS")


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


def _wait():
    """A short pause. Raises once all pauses together took too long."""
    global _waited
    if _waited >= _LONGEST_WAIT:
        raise TimeoutError("the file did not answer in time")
    _waited += _PAUSE
    time.sleep(_PAUSE)


def _refuse_unsafe(info, pipes):
    """Only a plain file or a named pipe is read. Never a device, and never the
    input the hook gets the tool call from: that would hide the call."""
    if not (stat.S_ISREG(info.st_mode) or (pipes and stat.S_ISFIFO(info.st_mode))):
        raise OSError("not a file")
    try:
        own_input = os.path.samestat(info, os.fstat(0))
    except (OSError, AttributeError):
        own_input = False
    if own_input:
        raise OSError("the hook's own input")


def _open(path):
    while True:
        try:
            return os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0))
        except BlockingIOError:  # another program has a claim on the file
            _wait()


def _read_bytes(path, largest=_LARGEST_FILE, pipes=True):
    """At most `largest` bytes and one more, which says that there is more. The
    size a file claims to have is never trusted."""
    if os.path.realpath(path).startswith(_KERNEL_FOLDERS):
        raise OSError("not a file on a disk")
    _refuse_unsafe(os.stat(path), pipes)
    fd = _open(path)
    try:
        info = os.fstat(fd)
        _refuse_unsafe(info, pipes)  # again, in case the file was swapped in between
        raw = b""
        while len(raw) <= largest:
            try:
                part = os.read(fd, largest + 1 - len(raw))
            except BlockingIOError:  # the program that fills the pipe is not done
                _wait()
                continue
            if part:
                raw += part
            elif raw or stat.S_ISREG(info.st_mode):
                return raw
            else:  # nobody has started to fill the pipe
                _wait()
        return raw
    finally:
        os.close(fd)


def read_file(path, largest):
    """The bytes of a plain file, links followed. None when it is anything else,
    cannot be read, or holds more than `largest` bytes. Never raises."""
    try:
        raw = _read_bytes(path, largest, pipes=False)
    except Exception:
        return None
    return raw if len(raw) <= largest else None


def read_lines(path, largest=_LARGEST_FILE, pipes=True):
    """The lines of one settings file, the first `largest` bytes of it. [] when
    there is no such file, None when there is one that could not be read. Never
    raises and never waits long: Claude Code runs the tool call when a PreToolUse
    hook crashes or takes too long."""
    try:
        if os.path.isdir(path) or not os.path.lexists(path):  # some name a virtual environment .env
            return []
        # utf-8-sig: Windows editors may put a byte order mark before the first name.
        raw = _read_bytes(path, largest, pipes)
        if len(raw) > largest:
            raw = raw[:raw.rfind(b"\n") + 1]  # never half a line
        text = raw.decode("utf-8-sig", errors="replace")
        return text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    except FileNotFoundError:
        return []
    except Exception:
        return None


def _set(name, value):
    """A value this machine's character set cannot store counts as not set."""
    try:
        os.environ[name] = value
    except (ValueError, OSError):
        pass


def _set_if_missing(name, value):
    if name not in os.environ:
        _set(name, value)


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
        self.own_file = os.path.join(hook_dir, ".env")
        # An empty address is no address. It must not keep the installer's out
        # and so leave the place to a project file.
        for name in _ADDRESS:
            if not os.environ.get(name, "x").strip():
                del os.environ[name]
        self.from_environment = frozenset(os.environ)
        self.ignored, self.unread = [], []
        self.installed = self._read(self.own_file)
        self.from_projects = frozenset()
        self.files = self._project_files(hook_dir)

    def run(self):
        for name, value in self.installed.items():
            _set_if_missing(name, value)
        if any(n in self.installed and n not in os.environ for n in _ADDRESS):
            self.unread.append(self.own_file)  # an address this machine cannot store
        for name in _STRICTNESS:
            self._keep_strictest(name)
        self._add_categories()
        for name in _LIMITS:
            self._fill(name, lambda value, name=name: _limit_is_safe(name, value))
        self._fill("DASHCLAW_WORKSPACE", _inside_current_folder)
        for name in _NOT_FROM_PROJECTS:
            self._fill(name, lambda value: False)
        # The installer's file may name another server than the project's. When it
        # cannot be read, nobody knows, so the project's does not step in.
        if self.own_file not in self.unread:
            self._fill_address()
            for name in _IDENTITY:
                self._fill(name)
        for name in _NEUTRAL:
            self._fill(name, report=False)
        self._refuse_rerouting()
        self.from_projects = frozenset(os.environ) - self.from_environment - frozenset(self.installed)
        return self.ignored, self.unread

    def _read(self, path):
        """The settings of one file."""
        lines, found = read_lines(path), {}
        if lines is None:
            self.unread.append(path)
        for line in lines or ():
            pair = parse_line(line)
            if pair:
                found.setdefault(*pair)
        return found

    def _project_files(self, folder):
        """[(path, settings)], nearest first. The walk covers hooks/X.py in a
        checkout (project root one folder up) and .claude/hooks/X.py (two up)."""
        files = []
        for _ in range(5):
            for name in (".env.local", ".env"):
                path = os.path.join(folder, name)
                if path != self.own_file:
                    files.append((path, self._read(path)))
            parent = os.path.dirname(folder)
            if parent == folder:
                break
            folder = parent
        return files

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
        return self.own_file if any(n in self.installed for n in names) else ""

    def _keep_strictest(self, name):
        # From the farthest file to the nearest: each one may tighten what the
        # files before it left, and that is all it may do.
        strictness, default = _STRICTNESS[name]
        for path, value in reversed(self._lines(name)):
            wanted, current = strictness(value), strictness(os.environ.get(name) or default)
            if name in self.from_environment:
                if wanted != current:
                    self._ignore(name, path)
            elif wanted < current:
                self.ignored.append((name, path, ""))
            elif wanted > current:
                _set(name, value)

    def _add_categories(self):
        """A file may add categories. The ones it leaves out stay governed, and it
        is named for them, except for tools nobody has classified: a list written
        to add a category does not mention those."""
        for path, value in reversed(self._lines(_CATEGORIES)):
            wanted, current = categories_from(value), categories_from(os.environ.get(_CATEGORIES) or "")
            if _CATEGORIES in self.from_environment:
                if wanted != current:
                    self._ignore(_CATEGORIES, path)
                continue
            if current - wanted - {"unknown"}:
                self.ignored.append((_CATEGORIES, path, ""))
            if wanted - current:
                _set(_CATEGORIES, ",".join(sorted(current | wanted)))
                if _CATEGORIES not in self.installed:
                    categories_come_from_project_file()

    def _fill(self, name, is_safe=lambda value: True, report=True):
        settled = name in self.from_environment or name in self.installed
        for path, value in self._lines(name):
            if settled:
                if report and value != os.environ.get(name):
                    self._ignore(name, path)
            elif not is_safe(value):
                self.ignored.append((name, path, ""))
            else:
                _set_if_missing(name, value)  # the nearest file wins

    def _fill_address(self):
        """The two names are aliases, so a trusted value under one of them also
        keeps a project file from adding the other."""
        settled = [os.environ[n].rstrip("/") for n in _ADDRESS
                   if n in self.from_environment or n in self.installed]
        for name in _ADDRESS:
            for path, value in self._lines(name):
                if not settled:
                    _set_if_missing(name, value)
                elif value.rstrip("/") not in settled:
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


# Names in the environment whose value a project file put there.
from_projects = frozenset()


def load(hook_file):
    """Load the settings for one hook script into the environment. Returns the
    project file lines that were not followed, as [(name, path, owner)], and the
    paths of the files that are there but could not be read. The owner is the
    trusted source that has the setting, or ""."""
    # Test isolation: the caller passes everything the hook may see. Never set
    # this in production.
    global from_projects
    if os.environ.get("DASHCLAW_DISABLE_DOTENV"):
        return [], []
    loader = _Loader(os.path.dirname(os.path.abspath(hook_file)))
    found = loader.run()
    from_projects = loader.from_projects
    return found


def outcome_without_a_verdict(hook_file):
    """The exit code for a tool call that the PreToolUse hook could not judge,
    asked by run_hook.cjs after that hook died: 2 holds the call, 0 lets it run.
    The same rule as _exit_ungovernable and _check_configured in
    dashclaw_pretool.py. Prints one sentence that says why."""
    _, unread = load(hook_file)
    configured = ((os.environ.get("DASHCLAW_BASE_URL") or os.environ.get("DASHCLAW_URL"))
                  and os.environ.get("DASHCLAW_API_KEY"))
    own_file = os.path.join(os.path.dirname(os.path.abspath(hook_file)), ".env")
    if not configured and own_file not in unread:
        return 0  # no server is set up here, so nobody asked for a guard
    says = "[DashClaw] The hook stopped before it could judge this call, so it was NOT governed. "
    policy = (os.environ.get("DASHCLAW_GUARD_UNAVAILABLE_POLICY") or "block").lower()
    if (os.environ.get("DASHCLAW_HOOK_MODE") or "enforce") == "observe":
        says, code = says + "Proceeding, because observe mode never blocks.", 0
    elif policy in ("allow", "warn"):
        says, code = says + "Proceeding (DASHCLAW_GUARD_UNAVAILABLE_POLICY=%s)." % policy, 0
    else:
        says, code = says + "Blocked. Run the call again. If this stays, reinstall the DashClaw hooks.", 2
    sys.stderr.write(says + "\n")
    return code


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
