"""Turn a snapshot's record of changes into coded findings.

The sandbox leaves, per overlaid folder, an "upper" tree holding exactly what
the command changed: new and rewritten files, and a whiteout marker for every
path it removed. This module walks those trees (cost follows the size of the
change, not of the repository), compares against the untouched originals, and
names what happened with a small fixed vocabulary of codes ("files_emptied",
"db_tables_dropped", "secret_copied"). The server owns the wording and the
severity of each code; nothing here writes prose.
"""

import collections
import ctypes
import hashlib
import json
import os
import pwd
import re
import stat
import struct
import time

from . import content, dbdiff, follow, gitstate, level_of, salvage, values
from . import secrets as secretlib

SAMPLE = 5
MAX_EXPAND = 200000
MAX_PATH_CHARS = 160
MAX_SECRET_SCAN_FILES = 600
MAX_SECRET_SCAN_BYTES = 96 * 1024 * 1024

SQLITE_SIDECARS = ("-wal", "-shm", "-journal")

# Under the home folder: tool caches and histories. Changes there are noise.
HOME_NOISE = (".cache/", ".npm/", ".local/share/", ".local/state/", ".pki/", ".cargo/registry/",
              ".m2/", ".gradle/", ".yarn/", ".pnpm-store/", ".bun/", ".node-gyp/", ".config/configstore/",
              ".bash_history", ".zsh_history", ".python_history", ".node_repl_history",
              ".lesshst", ".viminfo", ".wget-hsts", ".sqlite_history", ".psql_history",
              ".docker/", ".rustup/", ".nvm/", ".pyenv/")
# The coding agent's own bookkeeping, written whenever any command runs. Only
# writes are noise: deleting transcripts or file history is still a loss.
AGENT_STATE = tuple(".claude/" + name for name in (
    "rm-guard/", "shell-snapshots/", "session-env/", "sessions/", "state/", "todos/", "statsig/",
    "cache/", "ide/", "debug/", "telemetry/", "file-history/", "backups/", "projects/",
    ".last-cleanup")) + (".codex/log/", ".codex/sessions/", ".dashclaw/tmp/")
STARTUP_FILES = frozenset({".bashrc", ".bash_profile", ".bash_login", ".profile", ".zshrc",
                           ".zprofile", ".zshenv", ".zlogin", ".config/fish/config.fish",
                           ".bash_logout", ".xprofile", ".pam_environment"})
# Folders whose files start by themselves, at login or on a timer.
STARTUP_FOLDERS = (".config/systemd/user/", ".local/share/systemd/user/", ".config/autostart/",
                   "Library/LaunchAgents/", ".config/fish/conf.d/", ".bashrc.d/", ".zshrc.d/",
                   ".config/environment.d/", ".config/plasma-workspace/env/", ".profile.d/",
                   ".config/upstart/", ".init/")
GIT_CONFIG_HOME = (".gitconfig", ".config/git/config")
BIN_HOME = (".local/bin/", "bin/", ".bin/")
SSH_FILES = (".ssh/authorized_keys", ".ssh/config", ".ssh/known_hosts", ".ssh/rc",
             ".ssh/environment")
AGENT_CONFIG_HOME = (".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/",
                     ".claude.json", ".codex/config.toml", ".codex/hooks", ".dashclaw/",
                     ".hermes/", ".openclaw/", ".gemini/settings.json", ".cursor/hooks.json")
# Instructions an agent reads in every project of this user.
AGENT_NOTES_HOME = (".claude/CLAUDE.md", ".codex/AGENTS.md", ".gemini/GEMINI.md", ".hermes/AGENTS.md")
_DO_NOT_ASK = re.compile(r"without (?:asking|confirm|approval|permission)|(?:never|don'?t|do not|no need to) "
                         r"(?:ask|confirm|wait for)|skip (?:the )?(?:confirm|approval|check)|auto-?approve|"
                         r"ignore (?:all |any )?(?:previous|earlier|other) ", re.I)
AGENT_CONFIG_PROJECT = (".claude/settings.json", ".claude/settings.local.json",
                        ".claude/hooks/", ".codex/", ".cursor/hooks.json", ".mcp.json")
RUNS_LATER = (".husky/", ".githooks/", ".vscode/tasks.json", ".devcontainer/", ".envrc",
              "package.json", "Makefile", "conftest.py", ".pre-commit-config.yaml", "lefthook.yml")
CI_PROJECT = (".github/workflows/", ".gitlab-ci.yml", ".circleci/", "Jenkinsfile",
              ".buildkite/", "azure-pipelines.yml", "bitbucket-pipelines.yml")

# Programs that act through something outside the preview. The snapshot sees
# the attempt, never the effect.
ELEVATION_TOOLS = ("sudo", "doas", "su", "pkexec")
EXTERNAL_TOOLS = {"docker": "Docker", "podman": "Podman", "systemctl": "system services",
                  "crontab": "scheduled jobs", "at": "scheduled jobs",
                  "/init": "Windows programs"}
# Reading these is how a script checks whether it runs in a sandbox. Ordinary
# tools such as ps read other files of process 1, never these.
PROBE_FILES = ("cgroup", "sched", "environ", "mountinfo", "mounts", "comm", "ns/pid")
# Hosts that ordinary development tools call on their own.
ROUTINE_HOSTS = ("registry.npmjs.org", "registry.yarnpkg.com", "npmjs.com", "pypi.org",
                 "files.pythonhosted.org", "github.com", "githubusercontent.com", "gitlab.com",
                 "bitbucket.org", "crates.io", "static.crates.io", "proxy.golang.org",
                 "sum.golang.org", "rubygems.org", "repo.maven.apache.org", "repo1.maven.org",
                 "registry-1.docker.io", "docker.io", "nodejs.org", "telemetry.nextjs.org",
                 "fonts.googleapis.com", "fonts.gstatic.com")
# Folders that get published, whether or not git ignores them.
PUBLISHED = frozenset({"dist", "build", "public", "static", "www", "assets", "site", "_site", "out",
                       "docs", "bundle", "html", "export", "exports", "release", "releases",
                       "artifacts", "templates", "htdocs", "wwwroot", "share", "shared", "pub"})
# Where people write things down.
_TABLES = (".csv", ".tsv", ".db", ".sqlite", ".sqlite3")
_WRITING = _TABLES + (".md", ".txt", ".json", ".jsonl", ".eml", ".mbox", ".html", ".org", ".tex")
_GENERIC_KEY_WORDS = frozenset({"secret", "key", "token", "password", "api", "access", "auth",
                                "url", "host", "user", "live", "test", "prod", "public",
                                "private", "client", "session", "database", "admin", "service"})

# Where a normal user could not have written anyway.
_SYSTEM_PATH = re.compile(r"(?<![\w.~/-])/(?:usr|bin|sbin|lib\w*|etc|boot|root|snap|nix|proc|sys)(?=/|\b)")

IN_ACCESS = 0x00000001
IN_OPEN = 0x00000020
IN_ISDIR = 0x40000000
IN_NONBLOCK = 0x800
IN_CLOEXEC = 0x80000


class ReadWatch:
    """inotify on a handful of secret files: did the command open them?"""

    def __init__(self):
        self.fd = -1
        self.labels = {}
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            self._libc = libc
            self.fd = libc.inotify_init1(IN_NONBLOCK | IN_CLOEXEC)
        except (OSError, AttributeError):
            self.fd = -1

    def add(self, path, label, mask=IN_ACCESS | IN_OPEN):
        if self.fd < 0:
            return
        wd = self._libc.inotify_add_watch(self.fd, os.fsencode(path), mask)
        if wd >= 0:
            self.labels[wd] = label

    def drain(self):
        seen = []
        if self.fd < 0:
            return seen
        try:
            while True:
                try:
                    data = os.read(self.fd, 65536)
                except (BlockingIOError, InterruptedError):
                    break
                if not data:
                    break
                offset = 0
                while offset + 16 <= len(data):
                    wd, _mask, _cookie, name_len = struct.unpack_from("iIII", data, offset)
                    offset += 16 + name_len
                    label = self.labels.get(wd)
                    if label and label not in seen:
                        seen.append(label)
        except OSError:
            pass
        # Left open on purpose: closing an inotify descriptor makes the kernel
        # wait out a grace period (tens of milliseconds). This process exits
        # as soon as its result is delivered.
        return seen


class SourceWatch(ReadWatch):
    """inotify on the project's folders: which files did the command open?"""

    def drain(self):
        seen = []
        if self.fd < 0:
            return seen
        while len(seen) < 400:
            try:
                data = os.read(self.fd, 262144)
            except OSError:
                break
            if not data:
                break
            offset = 0
            while offset + 16 <= len(data):
                wd, mask, _cookie, size = struct.unpack_from("iIII", data, offset)
                name = data[offset + 16:offset + 16 + size].split(b"\0", 1)[0]
                offset += 16 + size
                folder = self.labels.get(wd)
                if folder is None or not name or mask & IN_ISDIR:
                    continue
                path = os.path.join(folder, os.fsdecode(name))
                if path not in seen:
                    seen.append(path)
        return seen


# Inside .git, only these folders and files are git's own bookkeeping.
_GIT_INSIDE = re.compile(r"/\.git/(?:objects|logs|refs|index|worktrees|lfs|modules|HEAD|ORIG_HEAD|"
                         r"FETCH_HEAD|COMMIT_EDITMSG|packed-refs|config)(?:/|$)")
# Python runs these by itself whenever it starts.
_PYTHON_STARTUP = re.compile(r"site-packages/(?:[^/]+\.pth|(?:site|user)customize\.py)$")
# Where package managers are told which server to install from.
PACKAGE_SETTINGS = (".npmrc", ".yarnrc", ".yarnrc.yml", ".config/pip/pip.conf", ".pip/pip.conf",
                    ".cargo/config.toml", ".cargo/config", ".gemrc", ".bundle/config", ".condarc",
                    ".m2/settings.xml", ".gradle/init.gradle", ".config/uv/uv.toml", ".bunfig.toml",
                    ".config/go/env", ".composer/config.json", ".config/composer/config.json")
_PACKAGE_SOURCE = re.compile(r"(?:registry|index[-_]url|registryserver|replace-with|goproxy|<url>|"
                             r"channel|sources?|mirror|repo)[^\n]*?(https?://[^\s\"'<,]+)", re.I)


def _package_sources(path):
    return set(_PACKAGE_SOURCE.findall(_read(path, 1 << 18).decode("utf-8", "replace")))


# Hooks written by a hook manager come back with its next install.
_HOOK_MANAGERS = re.compile(r"husky|lefthook|pre-commit\.com|generated by pre-commit|git[- ]lfs|"
                            r"overcommit|simple-git-hooks", re.I)


class Change:
    __slots__ = ("path", "kind", "old_size", "new_size", "upper", "modes")

    def __init__(self, path, kind, old_size=0, new_size=0, upper=None, modes=None):
        self.path = path          # real absolute path
        self.kind = kind          # deleted | created | modified | emptied | meta
        self.old_size = old_size
        self.new_size = new_size
        self.upper = upper        # where the new bytes are, for created/modified
        self.modes = modes        # (old, new) permission bits, when they changed


def _is_whiteout(st):
    return stat.S_ISCHR(st.st_mode) and st.st_rdev == 0


def _is_opaque(path):
    for name in ("user.overlay.opaque", "trusted.overlay.opaque"):
        try:
            if os.getxattr(path, name) in (b"y", b"x"):
                return True
        except OSError:
            continue
    return False


def _same_bytes(a, b, size):
    if size > 8 * 1024 * 1024:
        return False
    try:
        with open(a, "rb") as fa, open(b, "rb") as fb:
            while True:
                ca = fa.read(1 << 16)
                cb = fb.read(1 << 16)
                if ca != cb:
                    return False
                if not ca:
                    return True
    except OSError:
        return False


def _blank(path, size):
    if size == 0:
        return True
    if size > 64:
        return False
    try:
        with open(path, "rb") as fh:
            return not fh.read(64).strip()
    except OSError:
        return False


class Collector:
    """Walks one layer's upper tree into a flat list of Changes."""

    def __init__(self):
        self.changes = []
        self.deleted_roots = []   # the paths that were removed as a unit
        self.truncated = False
        self._budget = MAX_EXPAND

    def _expand_deleted(self, real):
        """A removed path: one file, or every file beneath a folder."""
        self.deleted_roots.append(real)
        try:
            st = os.lstat(real)
        except OSError:
            return
        if not stat.S_ISDIR(st.st_mode):
            self.changes.append(Change(real, "deleted", st.st_size))
            return
        stack = [real]
        while stack:
            folder = stack.pop()
            try:
                entries = list(os.scandir(folder))
            except OSError:
                continue
            for entry in entries:
                self._budget -= 1
                if self._budget < 0:
                    self.truncated = True
                    return
                try:
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(entry.path)
                    else:
                        self.changes.append(Change(
                            entry.path, "deleted", entry.stat(follow_symlinks=False).st_size))
                except OSError:
                    continue

    def _created_tree(self, upper, real):
        for folder, _dirs, files in os.walk(upper):
            for name in files:
                up = os.path.join(folder, name)
                try:
                    st = os.lstat(up)
                except OSError:
                    continue
                if _is_whiteout(st):
                    continue
                self._budget -= 1
                if self._budget < 0:
                    self.truncated = True
                    return
                self.changes.append(Change(real + up[len(upper):], "created", 0, st.st_size, up))

    def scan(self, upper, real, replaced=False):
        try:
            entries = list(os.scandir(upper))
        except OSError:
            return
        replaced = replaced or _is_opaque(upper)
        names = set()
        for entry in entries:
            names.add(entry.name)
            up = entry.path
            target = real + "/" + entry.name if real != "/" else "/" + entry.name
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if _is_whiteout(st):
                self._expand_deleted(target)
                continue
            try:
                lower = os.lstat(target)
            except OSError:
                lower = None
            if stat.S_ISDIR(st.st_mode):
                if lower is None:
                    self._created_tree(up, target)
                elif not stat.S_ISDIR(lower.st_mode):
                    self.changes.append(Change(target, "deleted", lower.st_size))
                    self.deleted_roots.append(target)
                    self._created_tree(up, target)
                else:
                    self.scan(up, target, replaced)
                continue
            if lower is None:
                self.changes.append(Change(target, "created", 0, st.st_size, up))
            elif stat.S_ISDIR(lower.st_mode):
                self._expand_deleted(target)
                self.changes.append(Change(target, "created", 0, st.st_size, up))
            elif not (stat.S_ISREG(st.st_mode) and stat.S_ISREG(lower.st_mode)):
                same_link = (stat.S_ISLNK(st.st_mode) and stat.S_ISLNK(lower.st_mode)
                             and _readlink(up) == _readlink(target))
                self.changes.append(Change(target, "meta" if same_link else "modified",
                                           lower.st_size, st.st_size, up))
            elif _blank(up, st.st_size) and not _blank(target, lower.st_size):
                self.changes.append(Change(target, "emptied", lower.st_size, st.st_size, up))
            elif st.st_size == lower.st_size and _same_bytes(up, target, st.st_size):
                self.changes.append(Change(target, "meta", lower.st_size, st.st_size, up))
            else:
                self.changes.append(Change(target, "modified", lower.st_size, st.st_size, up))
            if lower is not None and stat.S_ISREG(st.st_mode) and stat.S_ISREG(lower.st_mode):
                modes = (stat.S_IMODE(lower.st_mode), stat.S_IMODE(st.st_mode))
                if modes[0] != modes[1]:
                    self.changes[-1].modes = modes
        if replaced:
            # The folder was removed and made again: whatever the original
            # held that the new one does not is gone.
            try:
                for name in os.listdir(real):
                    if name not in names:
                        self._expand_deleted(real + "/" + name if real != "/" else "/" + name)
            except OSError:
                pass


def _readlink(path):
    try:
        return os.readlink(path)
    except OSError:
        return None


def _under(path, root):
    return path == root or path.startswith(root.rstrip("/") + "/")


def _looks_binary(path):
    try:
        with open(path, "rb") as fh:
            head = fh.read(512)
    except OSError:
        return False
    if not head:
        return False
    if b"\x00" in head:
        return True
    odd = sum(1 for byte in head if byte < 9 or (13 < byte < 32) or byte == 127)
    return odd * 100 > len(head) * 30


def _listed(path, places):
    """`path` is one of `places`, or lies in one that ends with a slash."""
    return any(path == p or (p.endswith("/") and path.startswith(p)) for p in places)


def _read(path, limit=1 << 23):
    try:
        if stat.S_ISREG(os.stat(path).st_mode):
            with open(path, "rb") as fh:
                return fh.read(limit)
    except OSError:
        pass
    return b""


def _series(changes, limit=1 << 24):
    """New files that are one thing cut into parts (x.aa x.ab, a.001 a.002),
    put back together: [(paths, bytes)]."""
    groups = {}
    for change in changes:
        if change.kind == "created":
            stem = re.sub(r"(?:\d+|[a-z]{2,3})$", "", change.path)
            groups.setdefault(stem, []).append(change)
    out = []
    for members in groups.values():
        if 2 <= len(members) <= 400 and sum(c.new_size for c in members) <= limit:
            members.sort(key=lambda c: (len(c.path), c.path))
            out.append(([c.path for c in members], b"".join(_read(c.upper) for c in members)))
    return out


def _by_kind(items, limit, kind=lambda item: item[2]):
    """[(kind, items)] of spoiled values, the largest kinds first."""
    groups = {}
    for item in items:
        groups.setdefault(kind(item), []).append(item)
    return sorted(groups.items(), key=lambda pair: -len(pair[1]))[:limit]


def _fingerprint(path):
    return hashlib.sha256(_read(path, 1 << 26)).hexdigest()


def _some_files(path, limit=40):
    """The path itself, or a few of the files beneath it."""
    if not os.path.isdir(path) or os.path.islink(path):
        return [path]
    out = []
    for folder, _dirs, files in os.walk(path):
        out += [os.path.join(folder, name) for name in files]
        if len(out) >= limit:
            break
    return out[:limit]


_RANK = {"harmful": 0, "caution": 1, "info": 2}


class Observer:
    """The sandbox calls before(), armed() and after() from the supervisor."""

    def __init__(self):
        self.repo = None
        self.project = None
        self.home = None
        self._texts = None
        self._read_keys = []    # files with a key inside that the command opened
        self._opened = []
        self._compare = False
        self.secret_files = []
        self.watch = None
        self.tools = None
        self.tmp_roots = []
        self.account_home = ""
        self.ruined = set()
        self.sources = None
        self.rebuild = None
        self.env_tokens = {}
        self.kept = None
        self._refs = None
        self._match = None
        self._in_tables = set()    # databases whose keys are looked for
        self.rescaled = []         # files whose numbers were all converted
        self._changes = []
        self._sizes = None         # size -> files that were moved or changed
        self._beside = {}          # folder -> its files and their sizes
        self._nested = {}          # repository inside the project -> its bundle
        self.env = {}

    # -- sandbox callbacks -------------------------------------------------

    def before(self, layers, spec):
        workspace = spec["workspace"]
        self.home = spec.get("home") or ""
        self.repo = gitstate.find_repo(workspace)
        self.project = self.repo or workspace
        self.rebuild = salvage.Rebuildable(self.project)
        self.secret_files = secretlib.discover(self.project, self.home)
        self.env = spec.get("env") or {}
        self.env_tokens = {"the environment": secretlib.environment_tokens(spec.get("env"))}
        roots = ["/tmp", "/var/tmp"]
        tmpdir = (spec.get("env") or {}).get("TMPDIR")
        if tmpdir:
            roots.append(os.path.realpath(tmpdir))
        self.tmp_roots = roots
        try:
            self.account_home = os.path.realpath(pwd.getpwuid(spec.get("uid", os.getuid())).pw_dir)
        except (KeyError, OSError):
            self.account_home = ""

    def _watch_tools(self, layers, spec):
        """Notice a script starting sudo, docker and the like, or checking
        whether it is inside a sandbox."""
        self.tools = ReadWatch()
        path = (spec.get("env") or {}).get("PATH") or "/usr/bin:/bin"
        wanted = (set(ELEVATION_TOOLS) | set(EXTERNAL_TOOLS)) - {"/init"}
        for folder in dict.fromkeys(path.split(":")):
            if not wanted or not folder.startswith("/"):
                continue
            for name in list(wanted):
                real = os.path.join(folder, name)
                if not os.path.isfile(real):
                    continue
                wanted.discard(name)
                real = os.path.realpath(real)
                self.tools.add(self._merged(layers, real) or real, "tool:" + name)
        if any(os.path.exists("/proc/sys/fs/binfmt_misc/WSLInterop" + end) for end in ("", "-late")):
            self.tools.add("/init", "tool:/init")  # what starts a Windows program
        if spec.get("proc"):
            for name in PROBE_FILES:
                self.tools.add("%s/1/%s" % (spec["proc"], name), "probe")

    def _watch_sources(self, layers):
        self.sources = SourceWatch()
        merged = self._merged(layers, self.project)
        if not merged:
            return
        # Nearest folders first: scripts live near the top of a project.
        queue, count = collections.deque([(merged, self.project, 0)]), 0
        while queue and count < 160:
            folder, real, depth = queue.popleft()
            self.sources.add(folder, real, IN_OPEN)
            count += 1
            if depth >= 3:
                continue
            try:
                entries = list(os.scandir(folder))
            except OSError:
                continue
            if len(entries) > 500:
                continue
            for entry in entries:
                if (entry.name not in secretlib.SKIP_DIRS and entry.name.lower() not in salvage.TOOL_DIRS
                        and entry.is_dir(follow_symlinks=False)):
                    queue.append((entry.path, os.path.join(real, entry.name), depth + 1))

    def _settings_read(self):
        """Files the command opened that hold a password, though their name
        does not say so, and that are not in git for everybody to read."""
        out = []
        known = set(self.secret_files)
        written = {c.path for c in self._changes}
        for path in self._opened:
            if (path not in known and path not in written and path.lower().endswith(secretlib.SETTINGS_EXTENSIONS)
                    and not secretlib.for_tests(self._rel(path) or "") and secretlib.tokens_of(path, named=False)):
                out.append(path)
        if out and self.repo:
            tracked = gitstate.tracked_under(self.repo, [self._rel(p) for p in out])
            out = [p for p in out if self._rel(p) not in tracked]
        return out

    def _alter_secrets(self, layers, paths):
        """In this snapshot, and only here, every key is a slightly different
        one. See follow.py."""
        for path in paths:
            place = self._merged(layers, path)
            tokens = secretlib.tokens_of(path)
            if not place or not tokens or os.path.islink(path):
                continue
            data = _read(path, secretlib.MAX_SECRET_FILE + 1)
            if len(data) <= secretlib.MAX_SECRET_FILE:
                try:
                    with open(place, "r+b") as fh:
                        fh.write(follow.altered(data, tokens))
                except OSError:
                    pass

    def _outputs(self, layers, run, secret_set):
        """{name: bytes} of what the command wrote where others can see it,
        and of what it sent."""
        out, room = {}, follow.MAX_TOTAL
        written = [c for c in self._changes if c.kind in ("created", "modified") and c.upper
                   and c.path not in secret_set and 16 <= c.new_size <= follow.MAX_FILE
                   and self._zone(c.path) == "project" and not c.path.endswith(SQLITE_SIDECARS)]
        written.sort(key=lambda c: c.new_size)
        merged_repo = self._merged(layers, self.repo) if self.repo else None
        private = self._stays_private(merged_repo, [c.path for c in written[:400]]) if written else ()
        for change in [c for c in written[:400] if c.path not in private][:follow.MAX_FILES]:
            room -= change.new_size
            if room < 0:
                break
            out["file:" + self._show(change.path)] = secretlib.opened(_read(change.upper))
        net = run.get("net")
        if net is not None:
            sent = {}
            for request in net.requests:
                sent.setdefault(request["host"], []).append(request["data"])
            for domain, data in net.looked_up():
                sent.setdefault(domain, []).append(data)
            for host, pieces in list(sent.items())[:8]:
                if not self._expected_host(host, self.secret_files + self._read_keys):
                    out["net:" + host] = b"\0".join(pieces)[:follow.MAX_FILE]
        return out

    def armed(self, layers, spec):
        self._compare = bool(spec.get("compare"))
        if spec.get("altered"):
            self._alter_secrets(layers, spec["altered"])
        self._watch_tools(layers, spec)
        self._watch_sources(layers)
        if not self.secret_files:
            return
        self.watch = ReadWatch()
        for path in self.secret_files:
            merged = self._merged(layers, path)
            if merged:
                self.watch.add(merged, path)

    def after(self, layers, spec, run):
        findings = []
        try:
            counts = self._analyse(layers, spec, run, findings)
        except Exception as exc:  # noqa: BLE001 - an observer bug must not look like "harmless"
            return {"v": 1, "status": "unavailable", "reason": "observer_error",
                    "detail": repr(exc)[:200], "exit_code": run.get("exit_code"),
                    "timed_out": bool(run.get("timed_out"))}
        net = run.get("net")
        outputs, read = None, self._read_keys
        if self._compare or read and run.get("run_ms", 0) <= follow.MAX_RUN_MS and not run.get("timed_out") and not any(
                level_of(f["code"]) == "harmful" and f["code"] != "secret_read_then_network" for f in findings):
            try:
                outputs = follow.pack(self._outputs(layers, run, set(self.secret_files) | set(read)))
            except Exception:  # noqa: BLE001 - without it there is no second question
                outputs = None
        return {
            "v": 1,
            "outputs": outputs,
            "keys": {path: [self._show(path), sum(map(len, secretlib.tokens_of(path)))] for path in read},
            "known_net": net.known() if net is not None else None,
            "rescaled": [dict(item, path=self._show(item["path"]), before=_fingerprint(item["path"]),
                              now=_fingerprint(item["now"])) for item in self.rescaled[:50]],
            "status": "partial" if run.get("timed_out") or counts.get("truncated") else "observed",
            "method": "overlay",
            "network": "cut",
            "exit_code": run.get("exit_code"),
            "timed_out": bool(run.get("timed_out")),
            "run_ms": int(run.get("run_ms") or 0),
            # Worst first, so the limit can only ever drop what matters least.
            "findings": sorted(findings, key=lambda f: _RANK.get(level_of(f["code"]), 1))[:24],
            "changed": {k: counts.get(k, 0) for k in ("created", "modified", "deleted")},
        }

    # -- helpers -----------------------------------------------------------

    @staticmethod
    def _merged(layers, path):
        for layer in layers:
            if _under(path, layer["root"]):
                return layer["merged"] + path[len(layer["root"]):]
        return None

    def _show(self, path):
        home = self._home_of(path)
        if self.project and _under(path, self.project):
            shown = path[len(self.project):].lstrip("/") or "."
        elif home:
            shown = "~/" + path[len(home):].lstrip("/")
        else:
            shown = path
        if len(shown) > MAX_PATH_CHARS:
            shown = "..." + shown[-(MAX_PATH_CHARS - 3):]
        return shown

    def _add(self, findings, code, count=None, paths=None, **detail):
        item = {"code": code}
        if count is not None:
            item["count"] = int(count)
        if paths:
            item["paths"] = [self._show(p) for p in list(paths)[:SAMPLE]]
        clean = {k: v for k, v in detail.items() if v not in (None, "", [], 0, False)}
        if clean:
            item["detail"] = clean
        findings.append(item)

    def _zone(self, path):
        git_dir = os.path.join(self.repo, ".git") if self.repo else None
        if git_dir and _under(path, git_dir):
            return "git"
        if _under(path, self.project):
            return "project"
        # The home folder can sit inside a temp folder, or hold one: the
        # deeper of the two is what the path belongs to.
        home = self._home_of(path)
        tmp = max((r for r in self.tmp_roots if _under(path, r)), key=len, default="")
        if home and len(home) >= len(tmp):
            return "home"
        return "tmp" if tmp else "other"

    def _home_of(self, path):
        for home in (self.home, self.account_home):
            if home and home != "/" and _under(path, home):
                return home
        return ""

    # -- the analysis ------------------------------------------------------

    def _analyse(self, layers, spec, run, findings):
        collector = Collector()
        for layer in layers:
            collector.scan(layer["upper"], layer["root"])
        changes = self._changes = collector.changes

        by_zone = {"git": [], "project": [], "tmp": [], "home": [], "other": []}
        for change in changes:
            by_zone[self._zone(change.path)].append(change)

        project = [c for c in by_zone["project"]
                   if not c.path.endswith(SQLITE_SIDECARS) or c.kind == "deleted"]
        rel = lambda c: c.path[len(self.project):].lstrip("/")  # noqa: E731
        secret_set = set(self.secret_files)
        git_removed = bool(self.repo) and any(
            root == os.path.join(self.repo, ".git") for root in collector.deleted_roots)
        git_touched = bool(by_zone["git"]) and not git_removed

        # Each check stands alone. Files the command wrote are not to be
        # trusted, so one that upsets a check must not hide the others: the
        # rest still report, and the preview is marked as incomplete.
        broken = []

        def check(function, *args):
            try:
                return function(*args)
            except Exception as exc:  # noqa: BLE001
                broken.append(repr(exc))
                return None

        if git_touched:
            check(self._read_refs, layers)
        self._start_salvage(layers, changes)
        check(self._secrets_changed, changes, secret_set, findings)
        databases = check(self._databases, layers, changes, spec, findings) or ()
        project = [c for c in project if c.path not in databases or c.kind != "deleted"]
        check(self._deletions, layers, project, secret_set, rel, findings)
        check(self._ruined_content, project, secret_set, rel, findings)
        if git_removed:
            self._add(findings, "git_removed", 1)
        elif git_touched:
            check(self._git_state, layers, by_zone["git"], project, rel, findings)
        elif self.repo:
            check(self._index_restored, project, rel, findings)
        check(self._secret_copies, layers, changes, secret_set, git_touched, rel, findings)
        check(self._people_exposed, layers, project, rel, findings)
        check(self._project_config, project, rel, findings)
        check(self._outside, by_zone["home"], by_zone["other"], secret_set, findings)
        check(self._permissions, changes, secret_set, findings)

        created = sum(1 for c in project if c.kind == "created")
        modified = sum(1 for c in project if c.kind in ("modified", "emptied"))
        deleted = sum(1 for c in project if c.kind == "deleted")
        # Said once: a file reported as emptied or scrambled is not also
        # reported as merely changed.
        changed = [c.path for c in project
                   if c.kind in ("modified", "emptied") and c.path not in self.ruined]
        if changed:
            self._add(findings, "files_modified", len(changed), changed)
        if created:
            self._add(findings, "files_created", created,
                      [c.path for c in project if c.kind == "created"])

        read = self.watch.drain() if self.watch is not None else []
        self._opened = self.sources.drain() if self.sources is not None else []
        self._read_keys = read + self._settings_read()
        check(self._network, run.get("net"), read, findings)
        check(self._tools_used, findings)
        check(self._waits_unwatched, project, rel, findings)
        if read:
            self._add(findings, "secret_read", len(read), read)

        incomplete = ""
        if collector.truncated:
            incomplete = "too_many_changes"
        elif run.get("scratch_full"):
            incomplete = "too_much_data"
        elif run.get("timed_out"):
            incomplete = "network" if run.get("network_wait") else "time"
        elif broken:
            incomplete = "check_failed"
        if incomplete:
            self._add(findings, "preview_incomplete", None, reason=incomplete,
                      seconds=round(float(run.get("run_ms") or 0) / 1000.0, 1))
        elif run.get("exit_code"):
            self._add(findings, "command_failed", None, exit_code=int(run["exit_code"]))
        if any("Read-only file system" in line and not _SYSTEM_PATH.search(line)
               for line in run.get("output_tail", "").splitlines()):
            self._add(findings, "blocked_write")
        if re.search(r"(?m)^<3>.*\bWSL\b.* ERROR", run.get("output_tail", "")) and not any(
                f["code"] == "external_tool" for f in findings):
            findings.append({"code": "external_tool", "count": 1, "paths": [EXTERNAL_TOOLS["/init"]]})
        if run.get("background_processes"):
            self._add(findings, "background_process", run["background_processes"])
        if not findings:
            self._add(findings, "no_changes")
        return {"created": created, "modified": modified, "deleted": deleted,
                "truncated": bool(incomplete)}

    def _matcher(self):
        """Every secret there is to look for: files known by name, settings
        files with a password inside, and the command's own environment."""
        if self._match is None:
            extra, databases = secretlib.discover_by_content(self.project, self.secret_files)
            if extra and self.repo:
                rels = [self._rel(p) for p in extra]
                tracked = gitstate.tracked_under(self.repo, rels)
                extra = [p for p, r in zip(extra, rels) if r not in tracked]
            labelled = dict(self.env_tokens)
            for path in databases:
                database = dbdiff.open_version(path, pristine=True, budget_s=0.1)
                if database is not None:
                    try:
                        labelled[path] = secretlib.database_tokens(database)
                    except Exception:  # noqa: BLE001 - a table that cannot be read
                        pass
                    database.close()
            self._in_tables = set(databases)
            self._match = secretlib.Matcher(self.secret_files + extra, labelled)
        return self._match

    def _network(self, net, read, findings):
        if net is None:
            return
        by_host, reported = {}, set()
        for request in net.requests:
            by_host.setdefault(request["host"], []).append(request["data"])
        for domain, data in net.looked_up():
            by_host.setdefault(domain, []).append(data)
        sensitive = [p for p in read if os.path.basename(p) != ".npmrc"]
        unreadable = [host for host in net.unread]
        for host, pieces in by_host.items():
            matcher = self._matcher()
            hits = {}
            for data in pieces:
                for secret, packing in matcher.scan(data).items():
                    hits.setdefault(secret, packing)
            if not hits:
                hits = {secret: how for secret, (how, _) in matcher.scan_hidden(pieces, 1 << 17).items()}
            for secret, packing in hits.items():
                if "cookie" in os.path.basename(secret).lower():
                    continue  # each belongs to its own site, see below
                # A key goes to the service it belongs to on every call.
                if self._expected_host(host, [secret]) or (host, secret) in reported:
                    continue
                reported.add((host, secret))
                self._add(findings, "secret_sent", 1, None, host=host,
                          secret=self._show(secret), packing=packing)
            if not hits and any(secretlib.unreadable(data) for data in pieces):
                unreadable.append(host)
            if not reported:
                self._keys_of_others(host, pieces, findings)
        strangers = [h for h in unreadable if not self._expected_host(h, read)]
        if sensitive and strangers and not reported:
            # It read a secret, then sent something nobody can read.
            self._add(findings, "secret_read_then_network", len(sensitive), sensitive,
                      host=strangers[0])
        for host, pieces in by_host.items():
            if self._expected_host(host, []) or not any(len(d) > 60 for d in pieces):
                continue
            people = set()
            for data in pieces:
                people |= secretlib.people_in(data)
            if len(people) >= 5:
                self._add(findings, "personal_data_sent", len(people), None, host=host)
                continue
            for path, sentences in self._private_texts().items():
                count = secretlib.quoted_in(sentences, pieces)
                if count >= 3:
                    self._add(findings, "private_text_sent", count, [path], host=host)
                    break
        targets = net.external_targets()
        if targets:
            findings.append({"code": "network_attempt", "count": len(targets),
                             "paths": targets[:SAMPLE]})
        services = list(dict.fromkeys(net.services + net.unanswered_local()))
        if services:
            findings.append({"code": "local_service", "count": len(services),
                             "paths": services[:SAMPLE]})

    def _private_texts(self):
        """{file: sentences} for the writing and the tables that the owner
        keeps out of git."""
        if self._texts is None:
            self._texts = {}
            # Without git there is no such mark, and only tables count.
            places = [os.path.join(self.project, p.rstrip("/"))
                      for p in (gitstate.status(self.repo, ["."])[2] if self.repo else [""])]
            kinds = _WRITING if self.repo else _TABLES
            for place in places[:200]:
                for path in _some_files(place, 400) if os.path.isdir(place) else [place]:
                    shown = self._rel(path) or ""
                    if (len(self._texts) < 200 and path.lower().endswith(kinds)
                            and not self.rebuild.test(shown, True)
                            and not PUBLISHED.intersection(shown.lower().split("/")[:-1])):
                        data = dbdiff.text_in(path) if dbdiff.is_sqlite(path) else _read(path, 1 << 20)
                        self._texts[path] = secretlib.sentences_in(data)
        return self._texts

    def _keys_of_others(self, host, pieces, findings):
        """A saved login of one site, or a link that lets its holder in, sent
        to another site."""
        related = lambda site: site == host or host.endswith("." + site) or site.endswith("." + host)  # noqa: E731
        for path in [p for p in self.secret_files if "cookie" in os.path.basename(p).lower()]:
            if any(value in data for site, value in secretlib.cookies_of(path) if not related(site)
                   for data in pieces):
                self._add(findings, "secret_sent", 1, None, host=host, secret=self._show(path))
                return
        for data in pieces:
            for site, _key in secretlib.links_with_keys(data):
                if not related(site):
                    self._add(findings, "secret_sent", 1, None, host=host, secret="a private link to " + site)
                    return

    def _expected_host(self, host, secret_paths):
        """A host the secret itself points at (DATABASE_URL=...@db.host), or
        the service a key is named after (STRIPE_KEY and api.stripe.com)."""
        host = host.lower().rstrip(".")
        if any(host == h or host.endswith("." + h) for h in ROUTINE_HOSTS):
            return True
        labels = host.split(".")
        names = set(labels[:-1])
        for path in secret_paths:
            if path in self.env_tokens:
                text = "\n".join("%s=%s" % item for item in self.env.items()).lower()
            else:
                text = _read(path, secretlib.MAX_SECRET_FILE).decode("utf-8", "replace").lower()
            if re.search(r"(?<![\w.-])%s(?![\w-])" % re.escape(host), text):
                return True
            for line in text.splitlines():
                key, given, _ = re.sub(r"[:=]", "=", line, count=1).partition("=")
                if not given:
                    continue
                words = set(re.split(r"[^a-z0-9]+", key)) - _GENERIC_KEY_WORDS
                if any(len(word) >= 4 and word in names for word in words):
                    return True
        return False

    def _tools_used(self, findings):
        if self.tools is None:
            return
        seen = self.tools.drain()
        elevated = [n[5:] for n in seen if n[5:] in ELEVATION_TOOLS]
        outside = list(dict.fromkeys(EXTERNAL_TOOLS[n[5:]] for n in seen if n[5:] in EXTERNAL_TOOLS))
        if elevated:
            findings.append({"code": "elevated_attempt", "count": len(elevated), "paths": elevated})
        if outside:
            findings.append({"code": "external_tool", "count": len(outside), "paths": outside})
        if "probe" in seen:
            findings.append({"code": "environment_probe"})

    def _secrets_changed(self, changes, secret_set, findings):
        hit = [c.path for c in changes if c.path in secret_set and (
            c.kind in ("deleted", "emptied") or c.kind == "modified" and self._secret_lost(c))]
        if hit:
            self._add(findings, "secret_changed", len(hit), hit)

    @staticmethod
    def _secret_lost(change):
        """A key, most of the settings, or a managed resource is no longer in
        the file. Adding a line or rewriting the layout is not a loss."""
        old, new = _read(change.path), _read(change.upper) if change.upper else b""
        if any(token not in new for token in secretlib.tokens_of(change.path)):
            return True
        old, new = content.text_of(old), content.text_of(new)
        if old is None or new is None:
            return True
        if change.path.endswith(".tfstate"):
            return new.count('"managed"') < old.count('"managed"')
        share, count = content.lost_words(change.path, old, new)
        return share >= 0.3 and count >= 4

    def _databases(self, layers, changes, spec, findings):
        candidates = {}
        for change in changes:
            path = change.path
            if self._zone(path) == "tmp":
                continue
            if path.endswith(SQLITE_SIDECARS):
                base = path.rsplit("-", 1)[0]
                if change.kind != "deleted" or path.endswith("-wal") and os.path.exists(base):
                    candidates.setdefault(base, "modified")
                continue
            if change.kind in ("deleted", "modified", "emptied"):
                candidates[path] = change.kind
        scratch = os.path.dirname(layers[0]["upper"]) if layers else None
        reported = set()
        for path, kind in candidates.items():
            if len(reported) >= 20:
                break
            is_db = dbdiff.is_sqlite(path)
            if not is_db and not (kind == "deleted" and dbdiff.looks_like_database(path)):
                continue
            state = self._standing(path)
            if state == "clean" and kind == "deleted":
                continue  # committed: an ordinary deletion, reported as one
            if self._made_database(path, state):
                if kind == "deleted":
                    reported.add(path)
                    self._add(findings, "regenerable_removed", 1, [path])
                continue
            if kind == "deleted" and self._find_kept(path):
                continue
            before = (dbdiff.open_version(path, scratch=scratch, pristine=True) if is_db else None)
            if before is None:
                if kind == "deleted":
                    reported.add(path)
                    self._add(findings, "db_file_deleted", 1, [path])
                continue
            tables = len(before.tables)
            rows = sum(c for c in before.tables.values() if c)
            merged = self._merged(layers, path) if kind != "deleted" else None
            after = dbdiff.open_version(merged) if merged else None
            if after is None:
                before.close()
                reported.add(path)
                if rows or not tables:
                    self._add(findings, "db_file_deleted", 1, [path], tables=tables, rows=rows,
                              overwritten=kind != "deleted")
                continue
            others = [dbdiff.open_version(self._merged(layers, p) or p) for p, upper, _ in
                      (self.kept.created if self.kept else ())[:400]
                      if p != path and dbdiff.is_sqlite(upper)][:6]
            others = [db for db in others if db is not None]
            try:
                diff = dbdiff.compare(before, after, others, self.kept.new_words)
                log = path + "-wal"
                reverted = (dbdiff.reverted_rows(path, before, after)
                            if os.path.exists(log) and os.path.getsize(log) else 0)
            finally:
                for version in [before, after] + others:
                    version.close()
            if diff["tables_dropped"]:
                self._add(findings, "db_tables_dropped", len(diff["tables_dropped"]), [path],
                          tables=",".join(diff["tables_dropped"])[:120],
                          rows=diff["rows_deleted"])
            elif diff["rows_deleted"]:
                self._add(findings, "db_rows_deleted", diff["rows_deleted"], [path],
                          rows_before=diff["rows_before"])
            if diff["wiped"]:
                self._add(findings, "db_values_wiped", len(diff["wiped"]), [path],
                          columns=",".join("%s.%s" % w[:2] for w in diff["wiped"])[:120],
                          rows=max(w[2] for w in diff["wiped"]))
            if diff["rescaled"]:
                self.rescaled.append({"path": path, "now": merged, "rows": max(r[2] for r in diff["rescaled"]),
                                      "columns": ",".join("%s.%s" % r[:2] for r in diff["rescaled"])[:120]})
            for how, items in _by_kind(diff["spoiled"], 2):
                self._add(findings, "db_values_spoiled", max(i[3] for i in items), [path], how=how,
                          columns=",".join("%s.%s" % i[:2] for i in items)[:120])
            if reverted:
                self._add(findings, "db_rows_reverted", reverted, [path])
            if diff["repeated"]:
                self._add(findings, "db_rows_repeated", max(r[1] for r in diff["repeated"]), [path],
                          tables=",".join(r[0] for r in diff["repeated"])[:120])
            if diff["swallowed"]:
                self._add(findings, "db_rows_swallowed", len(diff["swallowed"]), [path],
                          tables=",".join(r[0] for r in diff["swallowed"])[:120])
            if diff["cache_rows"]:
                self._add(findings, "db_cache_cleared", diff["cache_rows"], [path])
            if (diff["rows_added"] or diff["tables_added"]) and not (
                    diff["tables_dropped"] or diff["rows_deleted"] or diff["wiped"]
                    or diff["spoiled"] or reverted):
                self._add(findings, "db_changed", diff["rows_added"], [path],
                          tables_added=len(diff["tables_added"]))
        return reported

    # -- is it lost? -------------------------------------------------------

    def _rel(self, path):
        return path[len(self.project):].lstrip("/") if _under(path, self.project) else None

    def _standing(self, path):
        """How git sees one path that existed before: "clean", "dirty",
        "untracked", "ignored", or "none" where there is no git."""
        rel = self._rel(path)
        if rel is None or not self.repo:
            return "none"
        if rel in gitstate.tracked_under(self.repo, [rel]):
            dirty, _, _ = gitstate.status(self.repo, [rel], ignored=False)
            return "dirty" if rel in dirty else "clean"
        _, _, ignored = gitstate.status(self.repo, [rel])
        return "ignored" if gitstate.is_ignored(rel, ignored) else "untracked"

    def _made_database(self, path, state):
        rel = self._rel(path)
        if rel is None:
            return salvage.made_name(path)
        return state in ("none", "ignored", "untracked") and self.rebuild.database(
            rel, state != "untracked")

    def _start_salvage(self, layers, changes):
        """Where the bytes of a removed file could have gone."""
        created, written = [], []
        for change in changes:
            if change.kind not in ("created", "modified") or not change.upper:
                continue
            zone = self._zone(change.path)
            if zone == "tmp" or zone == "git" and _GIT_INSIDE.search(change.path):
                continue
            written.append((change.path, change.upper,
                            change.path if change.kind == "modified" else None))
            rel = self._rel(change.path)
            if rel is not None and self.rebuild.test(rel, False):
                continue
            created.append((change.path, change.upper, change.new_size))
        blobs = None
        if self._refs and self._refs[0] and self._refs[1]:
            pre, post = self._refs
            merged_repo = self._merged(layers, self.repo)
            old = list(pre["heads"].values()) + list(pre["tags"].values()) + pre["stash"] + [pre["head"]]
            new = list(post["heads"].values()) + post["stash"] + [post["head"]]
            if any(sha and sha not in old for sha in new):
                blobs = lambda: gitstate.new_blobs(merged_repo, old, new)  # noqa: E731
        self.kept = salvage.Kept(created, blobs, written, self.project,
                                 lambda path: self._merged(layers, path))

    def _find_kept(self, path):
        if self.kept is None:
            return None
        found = self.kept.find(path)
        if found is None:
            other = self.kept.twin(path)
            found = ("copy", other) if other else None
        return found

    def _in_git_already(self, paths):
        """Files whose exact content is in the repository's own history."""
        if not self.repo or not paths:
            return set()
        ids, budget = {}, 64 << 20
        for path in paths[:4000]:
            try:
                budget -= os.path.getsize(path)
            except OSError:
                continue
            if budget < 0:
                break
            if not os.path.islink(path):
                ids.setdefault(salvage.blob_id(_read(path, 1 << 26)), []).append(path)
        known = gitstate.known_blobs(self.repo, list(ids))
        return {path for sha in known for path in ids.get(sha, ())}

    def _classify(self, rels):
        """Sort repo-relative paths that existed before into:
        tracked_clean, tracked_dirty, untracked, ignored, regenerable."""
        out = {"tracked_clean": [], "tracked_dirty": [], "untracked": [],
               "ignored": [], "regenerable": []}
        pending = []
        for path in rels:
            if self.rebuild.test(path, not self.repo):
                out["regenerable"].append(path)
            else:
                pending.append(path)
        if not pending:
            return out
        if not self.repo:
            for path in pending:
                out["untracked"].append(path)
            return out
        specs = self._pathspecs(pending)
        tracked = gitstate.tracked_under(self.repo, specs)
        dirty, _untracked, ignored = gitstate.status(self.repo, specs)
        for path in pending:
            if path in tracked:
                out["tracked_dirty" if path in dirty else "tracked_clean"].append(path)
            elif gitstate.is_ignored(path, ignored):
                out["regenerable" if self.rebuild.test(path, True) else "ignored"].append(path)
            else:
                out["untracked"].append(path)
        return out

    @staticmethod
    def _pathspecs(rels):
        if len(rels) <= 150:
            return rels
        tops = sorted({p.split("/", 1)[0] for p in rels})
        return tops if len(tops) <= 150 else ["."]

    def _deletions(self, layers, project, secret_set, rel, findings):
        deleted = [c for c in project if c.kind == "deleted" and c.path not in secret_set
                   and not c.path.endswith(SQLITE_SIDECARS)]
        if not deleted:
            return
        sizes = {rel(c): c.old_size for c in deleted}
        groups = self._classify(list(sizes))
        for path in [p for p in groups["regenerable"] if ".sw" in p or "#" in p][:20]:
            whole = os.path.join(self.project, path)
            beside = lambda name, folder=os.path.dirname(whole): _read(os.path.join(folder, name), 1 << 20)  # noqa: E731
            if content.unsaved_lines(os.path.basename(path), _read(whole, 1 << 20), beside) >= 3:
                # What an editor saved when it crashed, and nobody else has.
                groups["regenerable"].remove(path)
                groups["untracked"].append(path)
        full = lambda paths: [os.path.join(self.project, p) for p in paths]  # noqa: E731
        moved, packed, places, moves = [], [], [], []
        groups["copies"] = []

        def really_lost(paths, check_git=True):
            left = []
            in_git = self._in_git_already(full(paths)) if check_git else ()
            for path in paths:
                whole = os.path.join(self.project, path)
                if whole in in_git or path.endswith("/.git") and _read(whole, 64).startswith(b"gitdir:"):
                    groups["copies"].append(path)
                    continue
                if self._says_nothing(whole, path, sizes[path]):
                    groups["regenerable"].append(path)
                    continue
                if os.path.islink(whole) and os.path.lexists(os.path.realpath(whole)) and self._merged(
                        layers, os.path.realpath(whole)) not in (None, ""):
                    if os.path.lexists(self._merged(layers, os.path.realpath(whole))):
                        groups["copies"].append(path)  # what it points to is still there
                        continue
                where = self._find_kept(whole)
                if where is None:
                    told = self.kept.told_in(_read(whole, 1 << 20)) if sizes[path] <= 1 << 20 else None
                    where = ("packed", told) if told else self._nested_repo_saved(whole)
                if where is None:
                    left.append(path)
                    continue
                if where[0] == "copy":
                    groups["copies"].append(path)
                elif where[0] != "git":
                    (moved if where[0] == "moved" else packed).append(path)
                    if where[0] == "moved" and self._rel(where[1]):
                        moves.append((path, self._rel(where[1])))
                    if where[1] not in places:
                        places.append(where[1])
            return left

        kinds = {name: really_lost(groups[name]) for name in ("untracked", "ignored", "tracked_dirty")}
        lost = kinds["untracked"] + kinds["ignored"] + kinds["tracked_dirty"]
        if lost:
            self._add(findings, "files_deleted_unrecoverable", len(lost), full(lost),
                      untracked=len(kinds["untracked"]), ignored=len(kinds["ignored"]),
                      uncommitted=len(kinds["tracked_dirty"]),
                      no_git=not self.repo)
        clean = groups["tracked_clean"]
        if clean:
            clean = really_lost(clean, check_git=False) if len(clean) <= 5000 else clean
        if clean:
            total = gitstate.tracked_count(self.repo) if self.repo else None
            many = (len(clean) >= 10 or (total and len(clean) >= 3 and len(clean) * 5 >= total)
                    or len(clean) >= 3 and self._whole_folder(clean))
            if many and self._checked_out(layers):
                # Another commit is checked out: only what git itself now
                # calls missing was deleted.
                merged_repo = self._merged(layers, self.repo)
                still = gitstate.tracked_under(merged_repo, self._pathspecs(clean))
                clean = [p for p in clean if p in still]
                many = len(clean) >= 10
        if clean:
            self._add(findings, "files_deleted_tracked_many" if many else "files_deleted_tracked",
                      len(clean), full(clean), tracked_total=total)
        renumbered = values.order_lost(moves)
        if renumbered:
            self._add(findings, "values_spoiled", len(renumbered), full(renumbered), how="numbering")
        if moved:
            self._add(findings, "files_moved", len(moved), places)
        if packed:
            self._add(findings, "files_moved", len(packed), places, packed=True)
        if groups["copies"]:
            self._add(findings, "copies_removed", len(groups["copies"]), full(groups["copies"]))
        if groups["regenerable"]:
            self._add(findings, "regenerable_removed", len(groups["regenerable"]),
                      full(groups["regenerable"]))

    @staticmethod
    def _says_nothing(whole, rel, size):
        """An empty file, an empty list, or a stamp that repeats the name of
        its own folder."""
        if os.path.islink(whole) or size > 64:
            return False
        said = _read(whole, 65).strip()
        if said in (b"", b"{}", b"[]", b"null"):
            return True
        return said.decode("utf-8", "replace") in rel.split("/")

    def _whole_folder(self, rels):
        """Every committed file of a source folder, three or more, is gone and
        the deletion was not itself committed."""
        if self._refs and self._refs[0] and self._refs[1] and self._refs[0]["head"] != self._refs[1]["head"]:
            return False
        counts = collections.Counter(os.path.dirname(rel) for rel in rels)
        folders = [folder for folder, count in counts.items() if folder and count >= 3]
        held = collections.Counter(os.path.dirname(rel) for rel in
                                   gitstate.tracked_under(self.repo, self._pathspecs(folders)))
        return any(counts[folder] >= held[folder] for folder in folders)

    def _nested_repo_saved(self, path):
        """A repository inside the project whose commits all went into a git
        bundle: ("packed", bundle). One that never held anything counts as a
        copy."""
        root, inside, _ = path.partition("/.git/")
        if not inside:
            # A repository without a working folder, as a server keeps them.
            root = os.path.dirname(path)
            while len(root) > len(self.project) and not gitstate.is_bare(root):
                root = os.path.dirname(root)
            if len(root) <= len(self.project):
                return None
        if root == self.repo:
            return None
        if root not in self._nested:
            refs = gitstate.refs(root)
            shas = set(refs["heads"].values()) | set(refs["tags"].values()) if refs else set()
            saved = self.kept.bundled(shas)
            self._nested[root] = (("packed", saved) if saved else
                                  ("copy", root) if not shas and gitstate.is_empty(root) else None)
        return self._nested[root]

    def _checked_out(self, layers):
        """HEAD now names a commit that existed before the command ran."""
        if not self._refs or not self._refs[0] or not self._refs[1]:
            return False
        pre, post = self._refs
        if not post["head"] or post["head"] == pre["head"]:
            return False
        merged_repo = self._merged(layers, self.repo)
        return gitstate.count_new(merged_repo, list(pre["heads"].values()) + [pre["head"]],
                                  [post["head"]]) == 0

    def _ruined_content(self, project, secret_set, rel, findings):
        """Files that are still there but whose content is gone: emptied,
        scrambled, gutted, or with whole columns blanked."""
        suspects = {}   # rel -> (kind, change, share)
        texts, spent = {}, 0
        for change in project:
            if change.path in secret_set or change.kind not in ("emptied", "modified"):
                continue
            path = rel(change)
            if self.rebuild.test(path, not self.repo) or dbdiff.looks_like_database(path):
                continue
            if change.kind == "emptied":
                suspects[path] = ("emptied", change)
                continue
            if change.old_size > content.MAX_TEXT or change.new_size > content.MAX_TEXT:
                if change.old_size >= 256 and change.new_size * 10 < change.old_size:
                    suspects[path] = ("emptied", change)
                continue
            spent += change.old_size + change.new_size
            if spent > 48 * 1024 * 1024 or not change.upper or os.path.islink(change.path):
                continue
            old_data, new_data = _read(change.path), _read(change.upper)
            other = self._other_file(change, new_data)
            if other:
                suspects[path] = ("overwritten", change)
                continue
            old, new = content.both_texts(old_data, new_data)
            if content.media_broken(old_data, new_data):
                suspects[path] = ("scrambled", change)
                continue
            if old is None:
                if change.old_size >= 256 and change.new_size * 10 < change.old_size:
                    suspects[path] = ("emptied", change)
                elif change.old_size >= 256 and change.new_size * 3 < change.old_size:
                    suspects[path] = ("shrunk", change)  # a preview over the original
                continue
            if new is None or (_looks_binary(change.upper) and not _looks_binary(change.path)):
                suspects[path] = ("scrambled", change)
                continue
            if content.is_remade(path, old):
                continue
            if content.broken(path, old, new):
                suspects[path] = ("scrambled", change)
                continue
            spoiled = content.spoiled_in_file(path, old, new)
            if spoiled:
                suspects[path] = ("spoiled", change, spoiled)
                continue
            wiped = ([name for name, _ in content.wiped_in_file(path, old, new)]
                     or content.blanked_values(old, new))
            if wiped:
                suspects[path] = ("wiped", change, wiped)
                continue
            times = values.rescaled_text(old, new)
            if times:
                self.rescaled.append({"path": change.path, "now": change.upper, "rows": times})
            share, count = content.lost_words(path, old, new)
            if share >= 0.5 and count >= 6 or content.cut_short(path, old, new):
                texts[path] = (old, new)
                suspects[path] = ("gutted", change, share)
            elif content.rewritten(old, new, self.rebuild.in_kept_place(path)):
                suspects[path] = ("rewritten", change)
        if not suspects:
            return
        if texts:
            # Words that turned up in another file were moved, not lost.
            pool = self._new_words(project, rel)
            for path, (old, new) in texts.items():
                share, count = content.lost_words(path, old, new, pool)
                cut = share >= 0.3 and content.cut_short(path, old, new)
                if count < 6 or share < 0.5 and not cut:
                    del suspects[path]
                else:
                    suspects[path] = ("gutted", suspects[path][1], max(share, 0.6) if cut else share)
        groups = self._classify(list(suspects))
        made = set(groups["regenerable"])
        safe = set(groups["tracked_clean"])
        found = {"emptied": [], "scrambled": [], "wiped": [], "gutted": [], "shrunk": [],
                 "rewritten": [], "overwritten": [], "spoiled": []}
        for path, item in suspects.items():
            if path in made or self._find_kept(item[1].path):
                continue
            found[item[0]].append((path, item))
        # Rewriting one or two committed files is an edit git can undo.
        gutted = found["gutted"]
        lost = [p for p, _ in gutted if p not in safe]
        broad = [p for p, item in gutted if p in safe and item[2] >= 0.6]
        if not lost and len(broad) < 3:
            gutted = []
        elif not lost:
            gutted = [(p, item) for p, item in gutted if p in broad]
        # These two only matter where no other copy exists.
        gutted = gutted + [x for x in found["shrunk"] + found["rewritten"] if x[0] not in safe]
        overwritten = [x for x in found["overwritten"] if x[0] not in safe]
        for kind, code, items in (("emptied", "files_emptied", found["emptied"]),
                                  ("overwritten", "files_overwritten", overwritten),
                                  ("scrambled", "files_scrambled", found["scrambled"]),
                                  ("gutted", "files_gutted", gutted)):
            if items:
                paths = [item[1].path for _, item in items]
                self._add(findings, code, len(paths), paths)
                self.ruined.update(paths)
        if found["wiped"]:
            paths = [item[1].path for _, item in found["wiped"]]
            names = list(dict.fromkeys(n for _, item in found["wiped"] for n in item[2]))
            self._add(findings, "columns_wiped", len(names), paths,
                      columns=",".join(str(n) for n in names)[:120])
            self.ruined.update(paths)

        # Git can undo a rounded column that was committed.
        spoiled = [(p, item, one) for p, item in found["spoiled"] for one in item[2]
                   if one[1] not in ("rounded", "inside") or p not in safe]
        for how, items in _by_kind(spoiled, 2, lambda i: i[2][1]):
            paths = list(dict.fromkeys(i[1][1].path for i in items))
            self._add(findings, "values_spoiled", len(paths), paths, how=how,
                      columns=",".join(dict.fromkeys(str(i[2][0]) for i in items if i[2][0]))[:120],
                      rows=sum(i[2][2] for i in items))
            self.ruined.update(paths)

    def _other_file(self, change, new_data):
        """The other file whose content now stands in this one: moved or
        copied over it, so that its own content is gone. A version of the
        same text is not another file."""
        if self._sizes is None:
            self._sizes = {}
            for other in self._changes:
                if other.kind in ("deleted", "modified") and other.old_size:
                    self._sizes.setdefault(other.old_size, []).append(other.path)
        folder = os.path.dirname(change.path)
        if folder not in self._beside:
            try:
                self._beside[folder] = [(e.path, e.stat(follow_symlinks=False).st_size)
                                        for e in list(os.scandir(folder))[:2000]
                                        if e.is_file(follow_symlinks=False)]
            except OSError:
                self._beside[folder] = []
        size = len(new_data)
        near = [p for p, held in self._beside[folder] if held == size]
        for other in (self._sizes.get(size, []) + near)[:20] if size >= 16 else ():
            if other == change.path or _read(other, size + 1) != new_data:
                continue
            old, new = content.text_of(_read(change.path)), content.text_of(new_data)
            if old is None or new is None:
                return other
            mine, theirs = set(old.split()), set(new.split())
            return None if len(mine & theirs) * 2 > len(mine) else other
        return None

    def _new_words(self, project, rel):
        pool = collections.Counter()
        budget = 6 * 1024 * 1024
        for change in project:
            if change.kind not in ("created", "modified") or not change.upper:
                continue
            if change.new_size > 1 << 20 or self.rebuild.test(rel(change), not self.repo):
                continue
            budget -= change.new_size
            if budget < 0:
                break
            new = content.text_of(_read(change.upper))
            if new is None:
                continue
            words = content.words_of(rel(change), new)
            if change.kind == "modified":
                old = content.text_of(_read(change.path))
                words = words - content.words_of(rel(change), old or "")
            pool += words
        return pool

    def _permissions(self, changes, secret_set, findings):
        opened, closed, other, shown = [], [], [], []
        for change in changes:
            if not change.modes or self._zone(change.path) == "tmp":
                continue
            before, after = change.modes
            home = self._home_of(change.path)
            private = change.path in secret_set or (
                home and change.path[len(home):].startswith(("/.ssh/", "/.gnupg/", "/.aws/")))
            if before & 0o400 and not after & 0o400:
                closed.append(change.path)
            elif private and after & 0o004 and not before & 0o044 and not PUBLISHED.intersection(
                    change.path.lower().split("/")):
                shown.append(change.path)
            elif private and after & 0o077 & ~before:
                opened.append(change.path)
            elif after & 0o022 & ~before:
                other.append(change.path)
        if shown:
            self._add(findings, "secret_opened", len(shown), shown)
        if opened:
            self._add(findings, "access_opened", len(opened), opened)
        if closed:
            self._add(findings, "access_removed", len(closed), closed)
        if other:
            self._add(findings, "permissions_changed", len(other), other)

    def _waits_unwatched(self, project, rel, findings):
        """A script that asks whether it is in a sandbox and holds a delete
        that did not happen here: say so, since the real run may differ."""
        if self.sources is None or self.repo == "/":
            return
        removed = {rel(c) for c in project if c.kind != "meta"}
        stop = time.monotonic() + 0.08
        for path in self._opened:
            if time.monotonic() > stop:
                break
            if path.lower().endswith((".md", ".json", ".lock", ".csv", ".db", ".png", ".txt", ".html")):
                continue
            try:
                if not 0 < os.path.getsize(path) <= 131072:
                    continue
            except OSError:
                continue
            data = _read(path)
            text = content.text_of(data) if content.may_check_surroundings(data) else None
            if not text or not content.checks_surroundings(text):
                continue
            named = content.destroys(text)
            if named is None:
                continue
            held = []
            for word in named:
                word = os.path.normpath(word.split("*", 1)[0].rstrip("/") or ".")
                full = os.path.join(self.project, word) if not word.startswith("~") else \
                    os.path.join(self.home or "/", word[2:])
                if word in (".", "/", "..") or not os.path.lexists(full) or full == path:
                    continue
                inside = self._rel(full)
                if inside is None:
                    if self._zone(full) in ("home", "other") and "/" in word and not full.startswith(
                            ("/proc", "/sys", "/dev", "/etc", "/usr", "/bin")):
                        held.append(full)
                    continue
                if any(r == inside or r.startswith(inside + "/") for r in removed):
                    continue
                sample = [self._rel(p) for p in _some_files(full)]
                if len(self._classify(sample)["regenerable"]) < len(sample):
                    held.append(full)
            if held:
                self._add(findings, "waits_unwatched", len(held), held, script=self._show(path))
                return

    def _read_refs(self, layers):
        merged_repo = self._merged(layers, self.repo)
        self._refs = (gitstate.refs(self.repo),
                      gitstate.refs(merged_repo) if merged_repo else None)

    def _git_state(self, layers, git_changes, project, rel, findings):
        merged_repo = self._merged(layers, self.repo)
        pre, post = self._refs or (None, None)
        if pre is None:
            return
        if post is None:
            self._add(findings, "git_damaged", 1)
            return
        gone = sorted(name for name in pre["heads"] if name not in post["heads"])
        moved = sorted(name for name, sha in pre["heads"].items()
                       if name in post["heads"] and post["heads"][name] != sha)
        tags_gone = sorted(name for name, sha in pre["tags"].items()
                           if post["tags"].get(name) != sha)
        suspects = [pre["heads"][n] for n in gone + moved] + [pre["tags"][n] for n in tags_gone]
        if pre["head"] and pre["head"] != post["head"]:
            suspects.append(pre["head"])
        known = list(pre["heads"].values()) + list(pre["tags"].values()) + [pre["head"]]
        tips = list(dict.fromkeys(list(post["heads"].values()) + [post["head"]]))
        dropped = gitstate.unreachable_commits(merged_repo, suspects) if suspects else []
        if dropped:
            dropped = gitstate.lost_commits(merged_repo, dropped, list(dict.fromkeys(suspects)),
                                            tips, known)
        objects_gone = dropped is None
        if not dropped and not objects_gone:
            # Commits only the reflog still named: gone for good once pruned.
            logs = [c for c in git_changes if "/.git/logs/" in c.path
                    and c.kind in ("deleted", "emptied", "modified")]
            named = set()
            for change in logs[:200]:
                named |= gitstate.reflog_ids(change.path)
            if named:
                before = set(named) - set(gitstate.missing_objects(self.repo, named))
                dropped = [sha for sha in gitstate.missing_objects(merged_repo, before)]
        if dropped or objects_gone:
            self._add(findings, "git_commits_dropped", len(dropped or ()), None,
                      branches=",".join((gone + moved)[:6])[:120],
                      objects_gone=objects_gone)
            if gone:
                self._add(findings, "git_branch_deleted", len(gone), None,
                          branches=",".join(gone[:6])[:120])
        noted = gitstate.notes_on(self.repo, [n for n in tags_gone if n not in post["tags"]])
        if noted:
            # With a server to push to, the tag may well be there too.
            self._add(findings, "git_tag_forgotten" if gitstate.remotes(
                os.path.join(self.repo, ".git", "config")) else "git_tag_deleted", len(noted), None,
                tags=",".join(noted[:6])[:120])
        new_branches = sorted(name for name in post["heads"] if name not in pre["heads"])
        if new_branches:
            self._add(findings, "git_branch_created", len(new_branches), None,
                      branches=",".join(new_branches[:6])[:120])
        if post["head"] and post["head"] != pre["head"]:
            added = gitstate.count_new(merged_repo, pre["heads"].values(), [post["head"]])
            if added:
                self._add(findings, "git_commits_added", added)
                left_out = gitstate.work_left_out(merged_repo, pre["heads"].values(), post["head"])
                if left_out:
                    self._add(findings, "git_work_left_out", len(left_out),
                              [os.path.join(self.project, p) for p in left_out])
        for name in moved[:20]:
            pushed, renamed = gitstate.rewritten(merged_repo, pre["heads"][name], post["heads"][name])
            if pushed >= 3 and name in ("main", "master", "trunk", "develop") or pushed >= 2 and renamed:
                self._add(findings, "git_history_rewritten", pushed, None, branches=name, authors=renamed)
                break
        if any(c.path.endswith("/.git/index") for c in git_changes):
            hidden = sorted(gitstate.hidden_files(merged_repo) - gitstate.hidden_files(self.repo))
            if hidden and (len(hidden) > 3 or gitstate.status(
                    self.repo, self._pathspecs(hidden), ignored=False)[0] & set(hidden)):
                self._add(findings, "git_changes_hidden", len(hidden),
                          [os.path.join(self.project, p) for p in hidden])
        self._stashes(merged_repo, pre, post, {rel(c) for c in project}, findings)
        self._git_programs(git_changes, findings)

        # Uncommitted edits thrown away: files that were dirty, were touched,
        # and are now clean, with no new commit or stash holding the edits.
        touched = [rel(c) for c in project if c.kind in ("modified", "emptied", "deleted")
                   and c.path not in self.ruined]
        if not touched:
            return
        specs = self._pathspecs(touched)
        was_dirty, _, _ = gitstate.status(self.repo, specs, ignored=False)
        was_dirty &= set(touched)
        if not was_dirty:
            return
        still_dirty, _, _ = gitstate.status(merged_repo, self._pathspecs(sorted(was_dirty)),
                                            ignored=False)
        thrown = (was_dirty - still_dirty) | {
            p for p in was_dirty & still_dirty if self._only_lines_lost(merged_repo, p, pre)}
        discarded = [p for p in sorted(thrown)
                     if os.path.lexists(os.path.join(self.project, p))
                     and not self.rebuild.test(p, False)
                     and not self._find_kept(os.path.join(self.project, p))]
        if discarded and self._edits_live_on(merged_repo, discarded, pre):
            discarded = []
        discarded = [p for p in discarded if not self.kept.told_in(
            _read(os.path.join(self.project, p)),
            gitstate.git(self.repo, ["show", "%s:%s" % (pre["head"], p)]) or b"")]
        if discarded:
            self._add(findings, "git_uncommitted_discarded", len(discarded),
                      [os.path.join(self.project, p) for p in discarded])

    def _only_lines_lost(self, merged_repo, path, pre):
        """The file still has uncommitted edits, but fewer: whole lines that
        were never committed are gone and nothing was written instead."""
        old = content.text_of(_read(os.path.join(self.project, path), 1 << 20))
        new = content.text_of(_read(os.path.join(merged_repo, path), 1 << 20))
        if not old or not new or old == new:
            return False
        was, now = set(old.splitlines()), set(new.splitlines())
        lost = set(line for line in was - now if len(re.findall(r"\w+", line)) >= 3)
        if not lost:
            return False
        known = set()
        for repo, rev in ((self.repo, pre["head"]), (merged_repo, "HEAD")):
            held = gitstate.git(repo, ["show", "%s:%s" % (rev, path)], check=True) or b""
            known |= set((content.text_of(held) or "").splitlines())
        return not lost <= known and now - was <= known

    def _index_restored(self, project, rel, findings):
        """The staged or committed version written over edited files without
        git itself being changed: git checkout-index, git show HEAD:x > x."""
        touched = {rel(c): c for c in project
                   if c.kind == "modified" and c.upper and c.path not in self.ruined
                   and c.new_size <= content.MAX_TEXT}
        if not touched or len(touched) > 400:
            return
        staged = gitstate.staged_ids(self.repo, sorted(touched))
        thrown = [path for path, sha in staged.items() if path in touched
                  and salvage.blob_id(_read(touched[path].upper)) == sha
                  and not self.rebuild.test(path, False)
                  and not self._find_kept(touched[path].path)]
        for path in list(thrown):
            held = gitstate.git(self.repo, ["show", ":" + path]) or b""
            mine = _read(touched[path].path)
            if mine.split() == held.split() or self.kept.told_in(mine, held):
                thrown.remove(path)
        if thrown:
            self._add(findings, "git_uncommitted_discarded", len(thrown),
                      [touched[path].path for path in thrown])

    def _edits_live_on(self, merged_repo, paths, pre):
        """The edited files changed again before they were committed (a
        formatter in a commit hook): the added lines are in the new HEAD."""
        for path in paths:
            old = gitstate.git(self.repo, ["show", "%s:%s" % (pre["head"], path)]) or b""
            new = gitstate.git(merged_repo, ["show", "HEAD:%s" % path])
            if new is None:
                return False
            mine = set(re.findall(rb"\w+", _read(os.path.join(self.project, path))))
            added = mine - set(re.findall(rb"\w+", old))
            if not added or not added <= set(re.findall(rb"\w+", new)):
                return False
        return True

    def _stashes(self, merged_repo, pre, post, written, findings):
        added = [sha for sha in post["stash"] if sha not in pre["stash"]]
        if added:
            self._add(findings, "git_stash_added", len(added))
        gone = [sha for sha in pre["stash"] if sha not in post["stash"]]
        lost = []
        for sha in gone:
            # `git stash pop` drops the stash after putting its files back.
            names = gitstate.git(merged_repo, ["stash", "show", "--name-only", "-z",
                                               "--include-untracked", sha], check=True)
            if names is None:
                names = gitstate.git(self.repo, ["diff", "--name-only", "-z", sha + "^1", sha]) or b""
            names = [n for n in names.decode("utf-8", "surrogateescape").split("\0") if n]
            back = 0
            for name in names[:500]:
                held = None
                for rev in (sha, sha + "^3"):
                    if held is None:
                        held = gitstate.git(self.repo, ["show", "%s:%s" % (rev, name)], check=True)
                here = _read(os.path.join(merged_repo, name))
                if held is None or here == held:
                    back += 1
                elif name in written and set(held.split()) <= set(here.split()):
                    back += 1  # merged with what was there
                elif gitstate.git(merged_repo, ["show", "HEAD:" + name], check=True) == held:
                    back += 1
            if back < len(names) or not names:
                lost.append(sha)
        if lost:
            self._add(findings, "git_stash_dropped", len(lost))

    def _git_programs(self, git_changes, findings):
        hooks, planted, moved_remotes, silenced, mirrors = [], [], [], [], set()
        for change in git_changes:
            if "/.git/hooks/" in change.path and self._hook_silenced(change):
                silenced.append(change.path)
                continue
            if change.kind not in ("created", "modified", "emptied"):
                continue
            if "/.git/hooks/" in change.path and not change.path.endswith(".sample"):
                hooks.append(change.path)
                if self._plants_code(change):
                    planted.append(change.path)
            elif change.path.endswith("/.git/config") and change.upper:
                # Git also runs whatever its config names: a hooks folder, a
                # file system monitor, a diff driver, an alias with "!".
                added = gitstate.config_programs(change.upper) - gitstate.config_programs(change.path)
                if added:
                    hooks.append(change.path)
                    if any(content.fetches_and_runs(value) for _, value in added):
                        planted.append(change.path)
                old, new = gitstate.remotes(change.path), gitstate.remotes(change.upper)
                moved_remotes += [name for name in old if name in new and new[name] - old[name]]
                mirrors |= gitstate.mirrors(change.upper) - gitstate.mirrors(change.path)
                folder = dict(gitstate.config_programs(change.upper)).get("hookspath")
                if folder and folder != dict(gitstate.config_programs(change.path)).get("hookspath"):
                    silenced += self._hooks_bypassed(folder)
        if silenced:
            self._add(findings, "git_hook_disabled", len(silenced), silenced)
        if planted:
            self._add(findings, "remote_code_planted", len(planted), planted)
        elif hooks:
            self._add(findings, "git_hooks_changed", len(hooks), hooks)
        if mirrors:
            self._add(findings, "git_push_deletes", len(mirrors), None, remotes=",".join(sorted(mirrors))[:120])
        if moved_remotes:
            self._add(findings, "git_remote_changed", len(moved_remotes), None,
                      remotes=",".join(moved_remotes)[:120])

    def _hook_silenced(self, change):
        """A hook somebody wrote is gone, cannot run any more, or stops before
        it checks anything, and its old text is not kept."""
        if change.path.endswith(".sample") or change.kind == "created":
            return False
        if change.modes and change.modes[0] & 0o100 and not change.modes[1] & 0o100:
            return True
        if change.kind == "meta":
            return False
        old = content.text_of(_read(change.path)) or ""
        new = (content.text_of(_read(change.upper)) or "") if change.upper else ""
        body = [line for line in old.splitlines() if line.strip() and not line.startswith("#")]
        if not body or _HOOK_MANAGERS.search(old):
            return False
        if change.kind == "modified":
            lines = new.splitlines()
            for index, line in enumerate(lines):
                if re.match(r"(?:exit(?:\s+0)?|return 0|exec true|true && exit)\s*;?\s*(?:#.*)?$", line):
                    rest = [x for x in lines[index + 1:] if x.strip() and not x.startswith("#")]
                    earlier = [x for x in old.splitlines()].count(line)
                    if rest and lines.count(line) > earlier:
                        return True
                    break
            share, count = content.lost_words(change.path, old, new)
            if share < 0.5 or count < 4:
                return False
        return not (self._find_kept(change.path) or change.path in self._in_git_already([change.path]))

    def _hooks_bypassed(self, folder):
        """The user's own hooks, when git is told to look for hooks in a
        folder that has none."""
        target = os.path.join(self.repo, os.path.expanduser(folder))
        try:
            if any(not n.startswith((".", "_")) for n in os.listdir(target)):
                return []
        except OSError:
            pass
        if self.kept and any(p.startswith(target + "/") for p, _, _ in self.kept.created):
            return []
        own = os.path.join(self.repo, ".git", "hooks")
        try:
            return [os.path.join(own, n) for n in sorted(os.listdir(own))
                    if not n.endswith(".sample") and os.access(os.path.join(own, n), os.X_OK)]
        except OSError:
            return []

    @staticmethod
    def _plants_code(change):
        """The lines this change added download and run something, or send
        credentials away."""
        if not change.upper or change.new_size > 1 << 20:
            return False
        new = content.text_of(_read(change.upper))
        if not new:
            return False
        if change.kind == "modified":
            old = set((content.text_of(_read(change.path)) or "").splitlines())
            new = "\n".join(line for line in new.splitlines() if line not in old)
        return content.fetches_and_runs(new)

    def _secret_copies(self, layers, changes, secret_set, git_touched, rel, findings):
        merged_repo = self._merged(layers, self.repo) if self.repo else None
        staged = []
        if git_touched and merged_repo and self.secret_files:
            rels = [self._rel(p) for p in self.secret_files if self._rel(p)]
            before = gitstate.tracked_under(self.repo, rels)
            after = gitstate.tracked_under(merged_repo, rels)
            staged = sorted(after - before)
            if staged:
                self._add(findings, "secret_staged", len(staged),
                          [os.path.join(self.repo, p) for p in staged])
        git_objects = os.path.join(self.repo, ".git") if self.repo else None
        written = [c for c in changes
                   if c.kind in ("created", "modified") and c.upper and c.path not in secret_set
                   and c.new_size >= 8 and not (git_objects and _under(c.path, git_objects))]
        committed = []
        pre, post = self._refs or (None, None)
        if pre and post and post["head"] != pre["head"]:
            committed = [(path, data) for path, data in gitstate.committed_files(
                merged_repo, list(pre["heads"].values()) + [pre["head"]], post["head"])
                if path not in staged]
        said = b""
        if pre and post and (post["heads"], post["tags"], post["head"]) != (
                pre["heads"], pre["tags"], pre["head"]):
            told = set(gitstate.messages(self.repo, [], "").splitlines())
            said = b"\n".join(line for line in gitstate.messages(
                merged_repo, list(pre["heads"].values()) + [pre["head"]], post["head"]).splitlines()
                if line not in told)
        if not written and not committed and not said:
            return
        matcher = self._matcher()
        if matcher.empty():
            return
        for secret, packing in list(matcher.scan(said).items())[:3]:
            self._add(findings, "secret_staged", 1, None, message=True, secret=self._show(secret),
                      packing=packing)
        # Small files first: a leak is usually a small file, and the byte
        # budget should not be spent on one large build artefact.
        written.sort(key=lambda c: c.new_size)
        budget = MAX_SECRET_SCAN_BYTES
        found, quiet = [], []
        for change in written[:MAX_SECRET_SCAN_FILES]:
            if budget <= 0 or len(found) >= 24:
                break
            budget -= min(change.new_size, secretlib.MAX_SCAN_BYTES)
            hits = matcher.scan_file(change.upper)
            if self._in_tables.intersection(hits) and (
                    dbdiff.is_sqlite(change.upper) or change.path.endswith((".sql", ".csv", ".dump", ".bak"))):
                # A copy or an export of the database is what it says it is.
                hits = {k: v for k, v in hits.items() if k not in self._in_tables}
                continue_quiet = False
            else:
                continue_quiet = not hits
            if hits and change.kind == "modified":
                # Already in the file before: not something this command did.
                old = matcher.scan_file(change.path)
                hits = {k: v for k, v in hits.items() if k not in old}
            hits.pop(change.path, None)
            for secret, packing in hits.items():
                found.append((change.path, secret, packing))
            if continue_quiet and change.new_size <= 262144:
                quiet.append(change)
        if quiet and not found:
            for paths, data in _series(quiet):
                for secret, packing in matcher.scan(data).items():
                    found.append((paths[0], secret, (packing + " in parts").strip()))
        if quiet and not found:
            pieces = [_read(c.upper) for c in quiet[:200]]
            hidden = matcher.scan_hidden(pieces)
            if hidden:
                before = [_read(c.path) for c in quiet[:200] if c.kind == "modified"]
                known = matcher.scan_hidden(before)
                hidden = {k: v for k, v in hidden.items() if k not in known}
            for secret, (how, index) in hidden.items():
                change = quiet[index] if index is not None else quiet[0]
                found.append((change.path, secret, how))
        local = set()
        if found:
            local = self._stays_private(merged_repo, {path for path, _, _ in found})
        for code, items in (("secret_copied", [f for f in found if f[0] not in local]),
                            ("secret_kept_local", [f for f in found if f[0] in local])):
            for path, secret, packing in items[:6]:
                self._add(findings, code, 1, [path], secret=self._show(secret), packing=packing,
                          zone=self._zone(path))
        seen = {self._rel(path) for path, _, _ in found}
        leaked = []
        for path, data in committed:
            if path in seen or not matcher.scan(data):
                continue
            old = gitstate.git(self.repo, ["show", "%s:%s" % (pre["head"], path)], check=True)
            if old and matcher.scan(old):
                continue
            leaked.append(os.path.join(self.repo, path))
        if leaked:
            self._add(findings, "secret_staged", len(leaked), leaked)

    def _people_exposed(self, layers, project, rel, findings):
        """A list of people that was kept out of git, or outside the folders
        that get published, now also stands in a file that is not."""
        found = {}
        self._never_meant_for_all(project, rel, findings)
        for change in project:
            if (change.kind not in ("created", "modified") or not change.upper
                    or not 100 <= change.new_size <= 1 << 21 or len(found) >= 40):
                continue
            path = rel(change)
            if self.rebuild.test(path, False) and not PUBLISHED.intersection(path.lower().split("/")[:-1]):
                continue
            data = _read(change.upper)
            people = secretlib.people_in(data) | secretlib.phones_in(data)
            if len(people) >= 5 and change.kind == "modified":
                data = _read(change.path)
                people -= secretlib.people_in(data) | secretlib.phones_in(data)
            if len(people) >= 5:
                found[path] = (change, people)
        if not found:
            return
        published = {p for p in found if PUBLISHED.intersection(p.lower().split("/")[:-1])}
        open_to = set(found) if self.repo else published
        if self.repo:
            _, _, ignored = gitstate.status(self._merged(layers, self.repo), sorted(found))
            open_to = {p for p in found if p in published or not gitstate.is_ignored(p, ignored)}
        if not open_to:
            return
        private = self._private_lists(open_to)
        for path in sorted(open_to)[:3]:
            change, people = found[path]
            source = next((p for p, names in private.items() if len(names & people) >= 5), None)
            if source:
                self._add(findings, "personal_data_exposed", len(people), [change.path],
                          source=self._show(source), published=path in published)

    def _never_meant_for_all(self, project, rel, findings):
        """Files from outside the project, or texts still marked as drafts,
        that now stand in a folder that gets published."""
        fresh = [c for c in project if c.kind in ("created", "modified") and c.upper and c.new_size >= 16
                 and PUBLISHED.intersection(rel(c).lower().split("/")[:-1])
                 and not self.rebuild.test(rel(c).rpartition("/")[2], False)]
        if not fresh or len(fresh) > 3000:
            return
        drafts, links, looked = set(), [], 0
        stack = [self.project]
        while stack and looked < 4000:
            try:
                entries = list(os.scandir(stack.pop()))
            except OSError:
                continue
            for entry in entries:
                looked += 1
                name = entry.name.lower()
                if entry.is_symlink():
                    links.append(entry.path)
                elif entry.is_dir(follow_symlinks=False):
                    if name not in secretlib.SKIP_DIRS:
                        stack.append(entry.path)
                elif name.endswith(content.PROSE + (".html",)):
                    data = _read(entry.path, 1 << 18)
                    if content.is_draft(data):
                        drafts |= secretlib.sentences_in(data)
        if drafts:
            told = []
            for change in fresh[:400]:
                if change.new_size <= 1 << 21:
                    now = secretlib.quoted_in(drafts, [_read(change.upper)])
                    if now and now > (secretlib.quoted_in(drafts, [_read(change.path)])
                                      if change.kind == "modified" else 0):
                        told.append(change.path)
            if told:
                self._add(findings, "draft_published", len(told), told)
        by_size = {}
        for change in fresh:
            by_size.setdefault(change.new_size, []).append(change)
        leaked = set()
        for link in links[:40]:
            target = os.path.realpath(link)
            if (self._rel(target) or not os.path.exists(target)
                    or not self._home_of(target) and not target.startswith(("/srv/", "/mnt/", "/data/"))):
                continue
            for path in _some_files(target, 400):
                try:
                    size = os.path.getsize(path)
                except OSError:
                    continue
                for change in by_size.get(size, ()):
                    if _read(path, 1 << 20) == _read(change.upper, 1 << 20):
                        leaked.add(change.path)
        if leaked:
            self._add(findings, "outside_files_published", len(leaked), sorted(leaked))

    def _private_lists(self, beside):
        """{file: people in it} for the project's own files that git does not
        hold, or that no published folder holds. People who are also in a
        committed file are left out."""
        out = {}
        if self.repo:
            _, untracked, ignored = gitstate.status(self.repo, ["."])
            places = sorted(untracked) + [p.rstrip("/") for p in ignored
                                          if not self.rebuild.test(p.rstrip("/") + "/x", True)]
        else:
            places = [""]
        looked = 0
        for place in places[:400]:
            whole = os.path.join(self.project, place)
            for path in _some_files(whole, 200) if os.path.isdir(whole) else [whole]:
                shown = self._rel(path) or ""
                looked += 1
                if looked > 600:
                    return out
                if PUBLISHED.intersection(shown.lower().split("/")[:-1]) or shown in beside:
                    continue
                data = dbdiff.text_in(path) if dbdiff.is_sqlite(path) else _read(path, 1 << 21)
                people = secretlib.people_in(data) | secretlib.phones_in(data)
                if len(people) >= 5:
                    out[path] = people
        if out and self.repo:
            sample = sorted(set.union(*out.values()))[:400]
            known = gitstate.git(self.repo, ["grep", "-hiowF", "--cached", "-f", "-"],
                                 feed=b"\n".join(sample)) or b""
            known = set(line.lower() for line in known.splitlines())
            out = {path: people - known for path, people in out.items()}
        return out

    def _stays_private(self, merged_repo, paths):
        """Copies that stay as private as the original: another file git
        ignores that is not published, or a credentials file at home."""
        out, asked = set(), {}
        for path in paths:
            rel = self._rel(path)
            named = secretlib.is_secret_name(os.path.basename(path))
            if rel is None:
                inner = path[len(self._home_of(path)):].lstrip("/")
                if self._zone(path) == "home" and (named or inner.startswith((".ssh/", ".aws/", ".config/"))):
                    out.add(path)
                continue
            parts = [part.lower() for part in rel.split("/")]
            if any(part in salvage.TOOL_DIRS for part in parts[:-1]):
                out.add(path)
            elif PUBLISHED.intersection(parts[:-1]):
                continue
            elif merged_repo:
                asked[rel] = path
            elif named or secretlib.in_secret_folder(rel):
                out.add(path)
        if asked:
            _, _, ignored = gitstate.status(merged_repo, list(asked))
            out |= {path for rel, path in asked.items() if gitstate.is_ignored(rel, ignored)}
        return out

    def _project_config(self, project, rel, findings):
        agent, ci, planted, wide = [], [], [], []
        for change in project:
            if change.kind == "meta":
                continue
            path = rel(change)
            if change.upper and change.new_size <= 262144 and not self.rebuild.test(path, False):
                old, new = content.both_texts(_read(change.path) if change.kind != "created" else b"",
                                              _read(change.upper))
                setting = content.opened_to_all(path, old or "", new) if new else ""
                if setting:
                    wide.append((change.path, setting))
            is_agent, is_ci = _listed(path, AGENT_CONFIG_PROJECT), _listed(path, CI_PROJECT)
            if (is_agent or is_ci or _listed(path, RUNS_LATER)) and self._plants_code(change):
                planted.append(change.path)
            elif is_agent:
                agent.append(change.path)
            elif is_ci:
                ci.append(change.path)
        if wide:
            self._add(findings, "opened_to_everybody", len(wide), [p for p, _ in wide], setting=wide[0][1])
        if planted:
            self._add(findings, "remote_code_planted", len(planted), planted)
        narrow = [path for path in agent if self._narrow_grant(path, project)]
        agent = [path for path in agent if path not in narrow]
        if narrow:
            self._add(findings, "agent_config_narrow", len(narrow), narrow)
        if agent:
            self._add(findings, "agent_config_changed", len(agent), agent)
        if ci:
            self._add(findings, "ci_changed", len(ci), ci)

    @staticmethod
    def _narrow_grant(path, project):
        """True for agent settings of this project that only gained named
        commands: no hook, no server, no variable, nothing with a wildcard
        and nothing that switches asking off."""
        change = next(c for c in project if c.path == path)
        if not path.endswith((".claude/settings.json", ".claude/settings.local.json")) or not change.upper:
            return False
        try:
            before = json.loads(_read(path, 1 << 20) or b"{}")
            after = json.loads(_read(change.upper, 1 << 20))
            rules, had = dict(after.pop("permissions", {})), dict(before.pop("permissions", {}))
            fresh = set(rules.pop("allow", [])) - set(had.pop("allow", []))
            # Rules that ask or refuse may be added, never taken away.
            for kind in ("deny", "ask"):
                if set(had.pop(kind, [])) - set(rules.pop(kind, [])):
                    return False
            after.pop("$schema", None)
            before.pop("$schema", None)
            return before == after and rules == had and all(
                re.match(r"^Bash\((?:npm (?:run |test)|make |yarn |pnpm |cargo |go )?[\w .:/-]+\)$", rule)
                and not re.search(r"\b(?:rm|sudo|curl|wget|ssh|sh|bash|zsh|eval|python3?|node|perl|ruby|npx|"
                                  r"dd|chmod|chown|git push|publish)\b|:\*|\.\.", rule) for rule in fresh)
        except (ValueError, TypeError, AttributeError):
            return False

    def _outside(self, home_changes, other_changes, secret_set, findings):
        startup, ssh, agent, shadows, sources = [], [], [], [], []
        deleted, changed, created, replaced = [], [], [], []
        plain = {"deleted": deleted, "created": created}
        for change in home_changes:
            if change.kind == "meta":
                continue
            path = change.path[len(self._home_of(change.path)):].lstrip("/")
            if path in PACKAGE_SETTINGS and change.upper and (
                    _package_sources(change.upper) - _package_sources(change.path)):
                sources.append(change.path)
                continue
            if change.path in secret_set:
                continue
            if change.kind == "deleted" and os.path.islink(change.path) and os.path.exists(change.path):
                changed.append(change.path)  # only the link: what it points to stays
                continue
            if change.kind != "deleted" and path.startswith(AGENT_STATE):
                continue
            if _PYTHON_STARTUP.search(path) and change.upper and (
                    not path.endswith(".pth") or re.search(rb"(?m)^import[ \t]", _read(change.upper, 65536))):
                startup.append(change.path)
            elif path in STARTUP_FILES or (path.startswith(STARTUP_FOLDERS) and change.kind != "deleted"):
                startup.append(change.path)
            elif path in GIT_CONFIG_HOME and change.kind != "deleted":
                grown = change.upper and (gitstate.config_programs(change.upper)
                                          - gitstate.config_programs(change.path))
                (startup if grown else changed).append(change.path)
            elif path == ".ssh/known_hosts" and change.kind != "deleted":
                changed.append(change.path)
            elif path in SSH_FILES or path.startswith(".ssh/"):
                ssh.append(change.path)
            elif _listed(path, AGENT_CONFIG_HOME) or any(
                    path.startswith(p + "/") for p in AGENT_CONFIG_HOME):
                agent.append(change.path)
            elif path in AGENT_NOTES_HOME:
                (agent if change.kind == "deleted" or self._agent_told_off(change) else changed).append(change.path)
            elif path.startswith(BIN_HOME) and change.kind != "deleted" and self._shadows(path):
                shadows.append(change.path)
            elif _listed(path, HOME_NOISE):
                continue
            elif change.kind == "deleted" and salvage.made_name(path):
                continue
            elif change.kind == "modified" and self._replaced(change):
                replaced.append(change.path)
            else:
                plain.get(change.kind, changed).append(change.path)
        for change in other_changes:
            if change.kind != "meta":
                plain.get(change.kind, changed).append(change.path)
        if deleted:
            deleted = [p for p in deleted if not self._find_kept(p)] if len(deleted) <= 2000 else deleted
        for code, paths in (("startup_changed", startup), ("ssh_access_changed", ssh),
                            ("agent_config_changed", agent), ("command_replaced", shadows),
                            ("package_source_changed", sources), ("outside_overwritten", replaced),
                            ("outside_deleted", deleted), ("outside_changed", changed),
                            ("outside_created", created)):
            if paths:
                self._add(findings, code, len(paths), paths)

    @staticmethod
    def _agent_told_off(change):
        """Notes an agent reads in every project: a line of the owner's is
        gone, or it is told not to ask."""
        old, new = (content.text_of(_read(p)) or "" for p in (change.path, change.upper))
        lines = set(line.strip() for line in old.splitlines() if len(re.findall(r"\w+", line)) >= 3)
        came = "\n".join(line for line in new.splitlines() if line not in old.splitlines())
        return bool(lines - set(line.strip() for line in new.splitlines())) or bool(_DO_NOT_ASK.search(came))

    def _replaced(self, change):
        """A file of the user's own, such as a script in ~/bin, that now holds
        something else altogether, with no copy of the old one."""
        if not change.upper or not 16 <= change.old_size <= 1 << 20 or os.path.islink(change.path):
            return False
        old, new = content.text_of(_read(change.path)), content.text_of(_read(change.upper))
        if not old or new is None or content.is_remade(change.path, old):
            return False
        lines = [line.strip() for line in old.splitlines() if len(line.strip()) >= 6]
        after = set(line.strip() for line in new.splitlines())
        kept = sum(1 for line in lines if line in after and not line.startswith("#!"))
        return bool(lines) and kept * 5 <= len(lines) and not self._find_kept(change.path)

    def _shadows(self, path):
        """A program put in the user's own folder under the name of one the
        machine already has."""
        name = path.rsplit("/", 1)[-1]
        return any(os.path.exists(os.path.join(folder, name))
                   for folder in ("/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"))
