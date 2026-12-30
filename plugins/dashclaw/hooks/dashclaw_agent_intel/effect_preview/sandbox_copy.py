"""Copy engine for effect preview: for machines without user namespaces.

The main engine (sandbox_linux.py) puts an overlay over the real folders. That
needs unprivileged user namespaces, which macOS does not have and which Ubuntu
23.10 and later, most containers and some hardened kernels switch off. This
engine makes a private copy instead, runs the command inside it, and compares.

The mirror
    <scratch>/r is a second root. The real /home/me/app is copied to
    <scratch>/r/home/me/app, so relative paths, ../sibling and ~/ keep
    working. Files of the project are real copies. Folders that a build
    recreates (node_modules, .venv, target ...) are real folders holding one
    link per entry when they are large, and so are the parts of the home
    folder nobody is likely to touch. A link can be read through, deleting it
    is seen as deleting what it stands for, and writing through it is refused
    by the kernel. The paths of the project, home and /tmp inside the
    command's text and environment are pointed at the mirror.

Confinement
    Linux: Landlock and seccomp (landlock.py), on the command and, for files,
    also on the supervisor that serves it. macOS: Seatbelt (seatbelt.py). If
    either is missing the command is not run at all.

Writes aimed at the real files (Linux)
    A script may hold an absolute path, or write through one of the links.
    The kernel would refuse, and the preview would miss the point of the
    command. So the supervisor is asked about every file-changing call, and
    applies the ones that lead outside to the mirror. `rm -rf /home/me/app`
    really empties the mirror, and is reported as such.

Known limits
  * The command runs at another path. A script that prints, stores or
    compares its own path sees the mirror's.
  * Redirected changes are invisible to later reads through the same real
    path: after `echo x > /srv/a`, `cat /srv/a` shows the old content. When a
    redirected write is followed by a failure, blocked_write is reported.
  * `find` does not descend into links, so it stops at large shared folders
    and deep in the home folder.
  * There is no private process list. Signals to outside processes are
    refused and reported, but the command can see that they exist.
  * Datagrams to a listening unix socket at a path (syslog, the journal) sent
    with sendmsg are not stopped. Connections to one are.
  * Before Linux 5.19 Landlock cannot tell a rename between folders from a
    copy, so `mv` copies; before 6.12 the supervisor alone guards signals.
  * macOS has no supervisor: a write outside the mirror is refused, not
    redirected, and is known only from the system log. A sleep cannot be
    skipped there, so what follows a long one stays unseen (preview_incomplete).
"""

import ctypes
import errno
import json
import os
import re
import select
import signal
import socket
import stat
import struct
import sys
import threading
import time

from . import fastsleep, gitstate, landlock, observe, salvage, seatbelt
from .netwatch import _BANNERS, NetWatch, service_name
from .sandbox_linux import (BACKGROUND_GRACE, NETWORK_GRACE, _close_fds, _Pump, _read_small,
                            _under, read_mounts)

COPY_BUDGET_S = 1.5             # past this the agent has waited long enough
MAX_FILES = 100000
LINK_AT = 64 * 1024 * 1024      # a single file this large is linked, not copied
COPY_BYTES = 768 * 1024 * 1024
SHARE_AT = 600                  # entries before a rebuildable folder is shared
FILL_LIMIT = 5000
SIBLINGS = 4000                 # neighbours of the project, entries of /tmp
HOME_ENTRIES = 800
HOME_FOLDER = 300               # a home folder with more entries is linked whole
HOME_FILE = 64 * 1024

# Folders a tool fills again, in lower case.
SHARED_DIRS = salvage.TOOL_DIRS | salvage.TOOL_DIRS_IF_IGNORED | frozenset({
    ".pnpm-store", ".yarn", ".direnv", "library",
})
# Large and dull parts of a home folder, relative to it.
HOME_SHARED = frozenset({
    ".cache", ".npm", ".nvm", ".cargo", ".rustup", ".local/share", ".local/state", ".local/lib",
    ".pyenv", ".rbenv", ".m2", ".gradle", ".bun", ".deno", ".vscode", ".vscode-server", ".cursor-server",
    ".claude/projects", ".claude/todos", ".claude/shell-snapshots", ".claude/file-history",
    ".claude/statsig", ".claude/debug", ".claude/plugins", ".codex/sessions", ".codex/log",
    "go", "Library", "snap", ".Trash",
})
# Sockets that only answer name and user lookups, or take log lines.
_DULL_SOCKETS = re.compile(r"(^|/)(nscd/|systemd/(userdb|resolve|journal|notify)|sss/pipes/|"
                           r"avahi-daemon/|gssproxy|mDNSResponder)|^/dev/log$")
_LINUX = sys.platform.startswith("linux")


class Refuse(Exception):
    def __init__(self, reason, detail=""):
        Exception.__init__(self, reason)
        self.reason = reason
        self.detail = detail


# -- where the copy goes ------------------------------------------------------

def _filesystem_of(path, mounts):
    best = max((m for m in mounts if _under(path, m[0])), key=lambda m: len(m[0]), default=None)
    return best[1] if best else ""


def _scratch_places(project):
    """Folders to try, best first. Memory beats disk for thousands of small
    files, unless the project's own filesystem can clone files."""
    wanted = [os.environ.get("DASHCLAW_PREVIEW_DIR")]
    tmp = os.environ.get("TMPDIR") or "/tmp"
    cache = os.path.join(os.path.expanduser("~"), ".cache")
    if _LINUX:
        clones = _filesystem_of(project, read_mounts()) in ("btrfs", "xfs", "bcachefs")
        if clones:
            device = os.stat(project).st_dev
            wanted += [p for p in (tmp, cache) if os.path.isdir(p) and os.stat(p).st_dev == device]
        wanted.append("/dev/shm")
    return [p for p in wanted + [tmp, "/tmp", cache] if p]


def _pick_scratch(project):
    """(private parent folder, folder for this run)."""
    for place in _scratch_places(project):
        try:
            place = os.path.realpath(place)
            room = os.statvfs(place)
            if room.f_flag & getattr(os, "ST_NOEXEC", 8) or room.f_bavail * room.f_frsize < 96 << 20:
                continue
            parent = "%s/dcp-%d" % (place.rstrip("/"), os.getuid())
            try:
                os.mkdir(parent, 0o700)
            except FileExistsError:
                st = os.lstat(parent)
                if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o077:
                    continue
            base = "%s/%d-%s" % (parent, os.getpid(), os.urandom(2).hex())
            os.mkdir(base, 0o700)
            return parent, base
        except OSError:
            continue
    raise Refuse("no_scratch_space")


def _remove(parent, base):
    import shutil
    shutil.rmtree(base, ignore_errors=True)
    # Whatever an earlier run that was killed left behind.
    try:
        for name in os.listdir(parent):
            pid = name.split("-", 1)[0]
            if pid.isdigit() and int(pid) != os.getpid():
                try:
                    os.kill(int(pid), 0)
                except ProcessLookupError:
                    shutil.rmtree(os.path.join(parent, name), ignore_errors=True)
                except OSError:
                    pass
    except OSError:
        pass


# -- the mirror ---------------------------------------------------------------

def _lstat(path):
    try:
        return os.lstat(path)
    except OSError:
        return None


class _Ready(observe.Collector):
    """A finished list of changes in the shape the observer works from."""

    def scan(self, *_args, **_kwargs):
        pass


class Mirror:
    def __init__(self, parent, base, deadline):
        self.parent = parent
        self.root = base + "/r"
        self.deadline = deadline
        self.known = {"/": set()}    # real folder -> names we put in its mirror
        self.partial = {"/"}         # folders mirrored only in part
        self.jobs = []               # real files still to be copied
        self.planted = {}            # real folder -> file of ours in its mirror
        self.opened = set()          # inodes opened for writing by the command
        self.t0 = 0
        self.clone = _LINUX          # cleared at the first file that cannot be cloned
        self.bytes_left = COPY_BYTES
        self.prefixes = {}
        self._pattern = None
        os.mkdir(self.root, 0o755)

    def at(self, real):
        return self.root + real

    # -- text ---------------------------------------------------------------

    def translate(self, prefixes):
        """`prefixes`: {path as written: real path} to point at the mirror."""
        self.prefixes = {k.rstrip("/"): self.at(v) for k, v in prefixes.items() if k.rstrip("/")}
        choices = "|".join(re.escape(p) for p in sorted(self.prefixes, key=len, reverse=True))
        # A path starts after a quote, a space, "=", ":" or a URL scheme, and
        # ends where a name ends: /tmp does not match /tmpfiles or build/tmp.
        self._pattern = re.compile(r"(?:(?<![\w./~})\]$-])|(?<=:///)|(?<=://))(%s)(?![\w.-])" % choices)

    def rewrite(self, text):
        return self._pattern.sub(lambda m: self.prefixes[m.group(1)], text)

    # -- planning -------------------------------------------------------------

    def _link(self, real):
        os.symlink(real, self.at(real))

    def ensure(self, real):
        """A real folder in the mirror for `real`, parents included."""
        path = ""
        for name in real.strip("/").split("/"):
            if not name:
                continue
            above = path or "/"
            path += "/" + name
            if path not in self.known:
                os.mkdir(self.at(path), 0o755)
                self.known[path] = set()
                self.partial.add(path)
                self.known[above].add(name)

    def fill(self, real, limit, first=()):
        """Put a link in the mirror for everything in `real` that is not there
        yet. With more than `limit` entries only `first` are placed."""
        try:
            entries = list(os.scandir(real))
        except OSError:
            return False
        whole = len(entries) <= limit
        names = self.known[real]
        for entry in entries:
            if entry.name in names or entry.path == self.parent or not (whole or entry.name in first):
                continue
            try:
                if entry.is_symlink():
                    os.symlink(os.readlink(entry.path), self.at(entry.path))
                else:
                    self._link(entry.path)
            except OSError:
                continue
            names.add(entry.name)
        if whole:
            self.partial.discard(real)
        return whole

    def _check_budget(self):
        if len(self.jobs) > MAX_FILES or time.monotonic() > self.deadline:
            raise Refuse("workspace_too_large", "%d files and counting" % len(self.jobs))

    def tree(self, top):
        """Mirror a whole folder with real folders and real files."""
        if top in self.known and top not in self.partial:
            return
        self.ensure(top)
        self.partial.discard(top)
        stack, shared = [top], []
        while stack or shared:
            if not stack:
                folder = shared.pop()
                if self.small(folder):
                    stack.append(folder)
                elif not self.fill(folder, FILL_LIMIT):
                    os.rmdir(self.at(folder))
                    del self.known[folder]
                    self._link(folder)
                continue
            folder = stack.pop()
            self._check_budget()
            names = self.known[folder]
            try:
                entries = list(os.scandir(folder))
            except OSError:
                continue
            for entry in entries:
                name, path = entry.name, entry.path
                if name in names or path == self.parent:
                    continue
                names.add(name)
                if entry.is_symlink():
                    try:
                        os.symlink(os.readlink(path), self.root + path)
                    except OSError:
                        pass
                elif entry.is_dir(follow_symlinks=False):
                    os.mkdir(self.root + path, 0o755)
                    self.known[path] = set()
                    if name.lower() in SHARED_DIRS:
                        shared.append(path)
                    elif name == "objects" and "HEAD" in names | set(e.name for e in entries):
                        self._git_objects(path)
                    else:
                        stack.append(path)
                elif entry.is_file(follow_symlinks=False):
                    self.jobs.append(path)
                else:
                    self._link(path)

    @staticmethod
    def small(folder, limit=SHARE_AT):
        count, stack = 0, [folder]
        while stack:
            try:
                with os.scandir(stack.pop()) as entries:
                    for entry in entries:
                        count += 1
                        if count > limit:
                            return False
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
            except OSError:
                continue
        return True

    def _git_objects(self, real):
        """Git's object store is append-only and often the largest folder of
        all, so borrow it the way git itself does: an empty store that names
        the real one as its alternate."""
        for entry in os.scandir(real):
            self.known[real].add(entry.name)
            if entry.name == "info" or not entry.is_dir(follow_symlinks=False):
                continue
            os.mkdir(self.at(entry.path), 0o755)
            self.known[entry.path] = set()
            self.partial.add(entry.path)
            if entry.name == "pack":
                self.fill(entry.path, SIBLINGS)
        info = real + "/info"
        self.known[real].add("info")
        self.known[info] = set()
        self.partial.add(info)
        os.mkdir(self.at(info), 0o755)
        self.planted[info] = self.at(info) + "/alternates"
        with open(self.planted[info], "w") as fh:
            fh.write(real + "\n")

    def git_elsewhere(self, project):
        """A linked worktree keeps its git data in another folder: mirror that
        too and point the copy at it. Returns the extra real folder or None."""
        dot_git = project + "/.git"
        if not os.path.isfile(dot_git):
            return None
        text = _read_small(dot_git).decode("utf-8", "replace").strip()
        if not text.startswith("gitdir:"):
            return None
        gitdir = os.path.realpath(os.path.join(project, text[7:].strip()))
        common = _read_small(gitdir + "/commondir").decode("utf-8", "replace").strip()
        store = os.path.realpath(os.path.join(gitdir, common)) if common else gitdir
        if not os.path.isfile(store + "/HEAD") or _under(store, project):
            return None
        self.tree(store)
        if dot_git in self.jobs:
            self.jobs.remove(dot_git)
        else:  # cloned with the rest of the folder
            os.unlink(self.at(dot_git))
        with open(self.at(dot_git), "w") as fh:
            fh.write("gitdir: %s\n" % self.at(gitdir))
        return store

    def home(self, home):
        """The home folder: small files copied, breadth first and within a
        budget, everything else linked."""
        if home in self.known and home not in self.partial:
            return
        self.ensure(home)
        self.partial.discard(home)
        left = HOME_ENTRIES
        stop = time.monotonic() + 0.15
        try:
            queue = [(home, list(os.scandir(home)))]
        except OSError:
            return
        while queue:
            folder, entries = queue.pop(0)
            names = self.known[folder]
            for entry in entries:
                if entry.name in names or entry.path == self.parent:
                    continue
                names.add(entry.name)
                path = entry.path
                try:
                    if entry.is_symlink():
                        os.symlink(os.readlink(path), self.at(path))
                        continue
                    if entry.is_file(follow_symlinks=False):
                        if entry.stat(follow_symlinks=False).st_size <= HOME_FILE:
                            self.jobs.append(path)
                            continue
                    elif (entry.is_dir(follow_symlinks=False) and entry.name.lower() not in SHARED_DIRS
                          and path[len(home):].lstrip("/") not in HOME_SHARED
                          and time.monotonic() < stop):
                        inside = list(os.scandir(path))
                        if len(inside) <= min(left, HOME_FOLDER):
                            left -= len(inside)
                            os.mkdir(self.at(path), 0o755)
                            self.known[path] = set()
                            queue.append((path, inside))
                            continue
                    self._link(path)
                except OSError:
                    continue

    # -- copying ----------------------------------------------------------------

    def copy_file(self, real, target, link_at=LINK_AT):
        source = os.open(real, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            st = os.fstat(source)
            size = st.st_size
            if size > link_at or (size > 4096 and size > self.bytes_left):
                os.symlink(real, target)
                return
            out = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC,
                          st.st_mode & 0o777)
            try:
                if size and not (self.clone and size >= 65536 and self._cloned(source, out)):
                    self.bytes_left -= size
                    self._copy_bytes(source, out, size)
                if st.st_uid != os.geteuid() and os.geteuid() == 0:
                    os.fchown(out, st.st_uid, st.st_gid)
                os.utime(out, ns=(st.st_atime_ns, st.st_mtime_ns))
            finally:
                os.close(out)
        finally:
            os.close(source)

    def _cloned(self, source, out):
        import fcntl
        try:
            fcntl.ioctl(out, 0x40049409, source)  # FICLONE
            return True
        except OSError:
            self.clone = False
            return False

    @staticmethod
    def _copy_bytes(source, out, size):
        if size <= 1 << 17:
            data = os.read(source, size + 1)
            if len(data) >= size:
                os.write(out, data)
                return
            os.write(out, data)
        elif _LINUX:
            while os.sendfile(out, source, None, 1 << 30):
                pass
            return
        while True:
            data = os.read(source, 1 << 20)
            if not data:
                return
            while data:
                data = data[os.write(out, data):]

    def _copy_some(self, files):
        for index, real in enumerate(files):
            if index % 64 == 0 and time.monotonic() > self.deadline:
                raise Refuse("workspace_too_large", "copying took too long")
            try:
                self.copy_file(real, self.root + real)
            except OSError as exc:
                if exc.errno in (errno.ENOSPC, errno.EDQUOT):
                    raise Refuse("workspace_too_large", "no room for the copy")
                try:
                    self._link(real)  # unreadable, or gone meanwhile
                except OSError:
                    pass

    def copy(self):
        """Copy everything planned, on several processes when it is worth it."""
        try:
            room = os.statvfs(self.root)
            self.bytes_left = min(COPY_BYTES, room.f_bavail * room.f_frsize // 2)
        except OSError:
            pass
        workers = 1 if len(self.jobs) < 200 else max(1, min(4, os.cpu_count() or 1))
        self.bytes_left //= workers
        helpers = []
        for index in range(1, workers):
            pid = os.fork()
            if pid == 0:
                code = 9
                try:
                    self._copy_some(self.jobs[index::workers])
                    code = 0
                except Refuse:
                    code = 3
                finally:
                    os._exit(code)
            helpers.append(pid)
        problem = None
        try:
            self._copy_some(self.jobs[0::workers])
        except Refuse as exc:
            problem = exc
        for pid in helpers:
            _, status = os.waitpid(pid, 0)
            if status and problem is None:
                problem = Refuse("workspace_too_large" if os.WIFEXITED(status)
                                 and os.WEXITSTATUS(status) == 3 else "copy_failed")
        if problem is not None:
            raise problem
        self.jobs = []

    def settle(self):
        """Fix the moment after which every change is the command's. File
        times lag the clock and move in ticks of a few milliseconds, so ask
        the filesystem itself, and wait until it has moved on."""
        probe = os.path.dirname(self.root) + "/tick"
        os.close(os.open(probe, os.O_WRONLY | os.O_CREAT, 0o600))
        self.t0 = os.stat(probe).st_ctime_ns
        while os.stat(probe).st_ctime_ns <= self.t0:
            time.sleep(0.0003)
            os.utime(probe)

    # -- on demand, for the supervisor --------------------------------------------

    def _expand(self, real):
        """Turn the link for a folder into a real folder of links."""
        try:
            names = os.listdir(real)
        except OSError:
            return False
        if len(names) > FILL_LIMIT:
            return False
        target, fresh = self.at(real), self.at(real) + ".dcp-new"
        os.mkdir(fresh, 0o755)
        for name in names:
            os.symlink(real + "/" + name, fresh + "/" + name)
        os.unlink(target)
        os.rename(fresh, target)
        self.known[real] = set(names)
        return True

    def is_stand_in(self, real):
        """Is the mirror's entry for `real` still our link to the real one?"""
        try:
            return os.readlink(self.at(real)) == real
        except OSError:
            return False

    def reveal(self, real, own):
        """Make sure the mirror can take a change to `real`: every parent a
        real folder, and with `own` the entry itself a private copy rather
        than a link. Returns its path in the mirror, or None if the mirror
        cannot hold it. A path the command already removed stays removed."""
        path = ""
        parts = real.strip("/").split("/")
        for index, name in enumerate(parts):
            above, last = path or "/", index == len(parts) - 1
            path += "/" + name
            here = self.at(path)
            st = _lstat(here)
            if st is None:
                if above not in self.partial or name in self.known[above]:
                    return self.at(real)  # really absent: let the call find out
                actual = _lstat(path)
                if actual is None:
                    return self.at(real)
                self.known[above].add(name)
                if stat.S_ISDIR(actual.st_mode) and not last:
                    os.mkdir(here, 0o755)
                    self.known[path] = set()
                    self.partial.add(path)
                    continue
                self._link(path)
                st = os.lstat(here)
            if stat.S_ISLNK(st.st_mode) and (own or not last):
                if not self.is_stand_in(path):
                    return here if last else None
                if stat.S_ISDIR(os.stat(path).st_mode):
                    if not self._expand(path):
                        return None
                elif not last:
                    return None
                else:
                    room = os.statvfs(self.root)
                    size = os.stat(path).st_size
                    if size > 1 << 30 or size * 2 > room.f_bavail * room.f_frsize:
                        return None
                    fresh = here + ".dcp-new"
                    self.bytes_left = 1 << 40
                    self.copy_file(path, fresh, 1 << 40)
                    os.rename(fresh, here)
        return self.at(real)

    # -- comparing ----------------------------------------------------------------

    def collect(self):
        """What differs from the originals, as an observe.Collector."""
        out = _Ready()
        stack = ["/"]
        while stack:
            real = stack.pop()
            names = self.known.get(real)
            top = "" if real == "/" else real
            try:
                entries = list(os.scandir(self.root + real))
            except OSError:
                entries = []
            if names is None:       # cloned as a whole, never listed
                names = self._listed(real)
            seen = set()
            for entry in entries:
                seen.add(entry.name)
                target = top + "/" + entry.name
                if target == "/dev":
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISDIR(st.st_mode):
                    if target in self.known:
                        stack.append(target)
                        continue
                    lower = _lstat(target)
                    if lower is None:
                        out._created_tree(entry.path, target)
                    elif stat.S_ISDIR(lower.st_mode):
                        if real in self.partial:
                            # Never mirrored, for want of room, and made anew by
                            # the command: what it lacks was not deleted.
                            self.known[target] = set()
                        stack.append(target)
                    else:
                        out.changes.append(observe.Change(target, "deleted", lower.st_size))
                        out.deleted_roots.append(target)
                        out._created_tree(entry.path, target)
                    continue
                # ctime moves with every write, rename and attribute change and
                # cannot be set. The one gap is a write through a memory map on
                # tmpfs, so files opened for writing are compared regardless.
                if st.st_ctime_ns <= self.t0 and st.st_ino not in self.opened:
                    continue
                if stat.S_ISLNK(st.st_mode) and self.is_stand_in(target):
                    continue
                self._compare(out, entry.path, target, st)
            for name in names - seen:
                out._expand_deleted(top + "/" + name)
        return out

    def _listed(self, real):
        """Names the original folder held when it was cloned."""
        names = set()
        try:
            for entry in os.scandir(real):
                st = entry.stat(follow_symlinks=False)
                if getattr(st, "st_birthtime", 0) * 1e9 <= self.t0:
                    names.add(entry.name)
        except OSError:
            pass
        return names

    @staticmethod
    def _compare(out, here, target, st):
        lower = _lstat(target)

        def add(kind, old=0):
            out.changes.append(observe.Change(target, kind, old, st.st_size, here))

        if lower is None:
            add("created")
        elif stat.S_ISDIR(lower.st_mode):
            out._expand_deleted(target)
            add("created")
        elif not (stat.S_ISREG(st.st_mode) and stat.S_ISREG(lower.st_mode)):
            same = (stat.S_ISLNK(st.st_mode) and stat.S_ISLNK(lower.st_mode)
                    and observe._readlink(here) == observe._readlink(target))
            add("meta" if same else "modified", lower.st_size)
        elif observe._blank(here, st.st_size) and not observe._blank(target, lower.st_size):
            add("emptied", lower.st_size)
        elif st.st_size == lower.st_size and observe._same_bytes(here, target, st.st_size):
            add("meta", lower.st_size)
        else:
            add("modified", lower.st_size)
        if lower is not None and stat.S_ISREG(st.st_mode) and stat.S_ISREG(lower.st_mode):
            modes = (stat.S_IMODE(lower.st_mode), stat.S_IMODE(st.st_mode))
            if modes[0] != modes[1]:
                out.changes[-1].modes = modes


# -- the network, without one ---------------------------------------------------

class CopyNet(NetWatch):
    """Same record as the main engine's NetWatch, gathered differently. There
    is no private network here, so the command never gets a socket that could
    reach anything: each connection it opens is a pair of unix sockets whose
    other end is ours, and we write down where it wanted to go."""

    def __init__(self, known=None):
        NetWatch.__init__(self, known)
        self.broker = None
        self.wanted_out = False   # something wanted the network, details unknown
        self._mail = {}           # our end of a stand-in UDP socket -> [destination]
        self._names = {}          # connections speaking the nscd protocol -> bytes
        self._hosts = None

    def readers(self):
        mine = [self.broker.fd] if self.broker is not None and self.broker.fd is not None else []
        return mine + list(self._conns) + list(self._mail) + list(self._names)

    def handle(self, ready):
        rest = []
        for item in ready:
            if self.broker is not None and item == self.broker.fd:
                self.broker.serve()
            elif item in self._mail:
                self._letter(item)
            elif item in self._names:
                self._name_question(item)
            else:
                rest.append(item)
        NetWatch.handle(self, rest)

    @property
    def external(self):
        return self.wanted_out or bool(self.targets or set(self.names) - self._given)

    def external_targets(self):
        return NetWatch.external_targets(self) or (["an unknown address"] if self.wanted_out else [])

    def host_of(self, address):
        return self.addresses.get(address, address)

    def adopt(self, sock, address, port):
        """`sock`: our end of a connection the command thinks it made. Every
        port is answered at once; only an encrypted one needs a second run."""
        sock.setblocking(False)
        self._conns[sock] = {"dest": address, "data": b"", "raw": port != 80, "port": port}
        if port in _BANNERS:
            sock.send(_BANNERS[port])

    def _begin_tls(self, conn, entry):
        if self.answerer is None:
            self.dialled[(entry["dest"], entry["port"])] = True  # see known()
        NetWatch._begin_tls(self, conn, entry)

    def _read_raw(self, conn):
        NetWatch._read_raw(self, conn)
        entry = self._conns.get(conn)
        if entry is not None and entry["data"].startswith(b"SSH-"):
            self._drop(conn)  # encrypted from here on: nothing to learn by waiting

    def finish(self):
        for sock in list(self._mail):
            self._letter(sock)
        NetWatch.finish(self)

    # -- UDP: in practice, resolvers that ask a name server themselves --------------

    def adopt_mail(self, sock):
        sock.setblocking(False)
        self._mail[sock] = [None]

    def note_datagram(self, address, port, data):
        if address.startswith("127.") and port != 53 or address == "::1":
            self.local_syn[port] = True
        elif port == 53:
            name = _dns_name(data)
            if name:
                self._asked(name)
            self.wanted_out = True
        else:
            self.targets.setdefault((self.host_of(address), port), True)
            self._record(self.host_of(address), "UDP", data)

    def _asked(self, name):
        if len(self.raw_names) < 4000 and name not in self.raw_names[-8:]:
            self.raw_names.append(name)  # capitals kept: they may carry data
        return self._fake_ip(name.lower())

    def _letter(self, sock):
        try:
            data = sock.recv(2048, socket.MSG_PEEK)
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            data = b""
        destination = self._mail.pop(sock)[0]
        if data:
            self.note_datagram(destination[0] if destination else "?",
                               destination[1] if destination else 0, data)
            # Letting go while the question is unread makes the other side's
            # read fail at once instead of after the resolver's timeout.
            landlock.libc().connect(sock.fileno(), b"\0" * 16, 16)
        sock.close()

    # -- glibc asks the name service cache first, when there is one -----------------

    def adopt_names(self, sock):
        sock.setblocking(False)
        self._names[sock] = b""

    def _name_question(self, sock):
        try:
            chunk = sock.recv(4096)
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            chunk = b""
        data = self._names[sock] = self._names[sock] + chunk
        if chunk and (len(data) < 12 or len(data) < 12 + struct.unpack_from("=i", data, 8)[0]):
            return
        del self._names[sock]
        if len(data) > 12:
            version, kind, size = struct.unpack_from("=iii", data)
            name = data[12:12 + size].rstrip(b"\0").decode("ascii", "replace").rstrip(".")
            if version == 2 and name and kind in (4, 14):  # GETHOSTBYNAME, GETAI
                try:
                    address = socket.inet_aton(self._address_for(name))
                    if kind == 14:
                        sock.send(struct.pack("=6i", 2, 1, 1, 4, 0, 0) + address + b"\x02")
                    else:
                        text = name.lower().encode() + b"\0"
                        sock.send(struct.pack("=8i", 2, 1, len(text), 0, 2, 4, 1, 0) + text + address)
                except OSError:
                    pass
        sock.close()

    def _address_for(self, name):
        if self._hosts is None:
            self._hosts = {"localhost": "127.0.0.1", os.uname().nodename.lower(): "127.0.1.1"}
            for line in _read_small("/etc/hosts").decode("utf-8", "replace").splitlines():
                fields = line.split("#", 1)[0].split()
                if len(fields) > 1 and ":" not in fields[0]:
                    for alias in fields[1:]:
                        self._hosts.setdefault(alias.lower(), fields[0])
        plain = name.lower()
        known = self._hosts.get(plain) or ("127.0.0.1" if plain.endswith(".localhost") else None)
        return known or self._asked(name)


def _dns_name(data):
    labels, offset = [], 12
    while offset < len(data) and data[offset]:
        size = data[offset]
        if size > 63:
            return ""
        labels.append(data[offset + 1:offset + 1 + size].decode("ascii", "replace"))
        offset += 1 + size
    name = ".".join(labels)
    return "" if name.lower().endswith((".arpa", ".local")) else name


def _address(raw):
    """(family, address, port) of an inet sockaddr, or (family, None, None)."""
    family = struct.unpack_from("=H", raw)[0] if len(raw) >= 2 else 0
    if family == socket.AF_INET and len(raw) >= 8:
        return family, socket.inet_ntoa(raw[4:8]), struct.unpack_from(">H", raw, 2)[0]
    if family == socket.AF_INET6 and len(raw) >= 24:
        text = socket.inet_ntop(socket.AF_INET6, raw[8:24])
        if text.startswith("::ffff:") and "." in text:
            text = text[7:]
        return family, text, struct.unpack_from(">H", raw, 2)[0]
    return family, None, None


def _is_loopback(address):
    return address.startswith("127.") or address in ("::1", "0.0.0.0", "::")


# -- the supervisor's answers -----------------------------------------------------

_EMPTY_PATH = 0x1000
_NOFOLLOW_AT = 0x100
_NONBLOCK, _CLOEXEC = 0o4000, 0o2000000


class Broker:
    """Answers the system calls the filter passes up.

    Calls that Landlock checks are allowed when they stay in the mirror. The
    rest is done here on the command's behalf, never waved through, because
    the arguments could change between our look and the kernel's.
    """

    def __init__(self, listener, mirror, net, version):
        self.ask = listener
        self.fd = listener.fd
        self.mirror = mirror
        self.net = net
        self.truncate_guarded = version >= 3
        self.scoped = version >= 6
        self.redirected = []      # real paths whose change went to the mirror instead
        self.blocked = []         # real paths whose change was refused
        self.foreign_signals = 0
        self.folders = {}
        self.udp = {}             # inode of a stand-in socket -> our end
        self.bound = {}           # inode -> socket waiting for listen()
        self.served = {}          # port -> address the command listens on
        self.unix_names = set()
        self.unix_inodes = set()
        self.me = os.getpid()
        self._poll = select.poll()
        self._poll.register(self.fd, select.POLLIN)
        here = landlock.AT_FDCWD
        self.table = {
            "open": lambda c: self._open(c, here, c.args[0], c.int(1), c.args[2]),
            "openat": lambda c: self._open(c, c.int(0), c.args[1], c.int(2), c.args[3]),
            "creat": lambda c: self._open(c, here, c.args[0], os.O_CREAT | os.O_WRONLY | os.O_TRUNC,
                                          c.args[1]),
            "truncate": self._truncate,
            "unlink": lambda c: self._delete(c, here, c.args[0], False),
            "rmdir": lambda c: self._delete(c, here, c.args[0], True),
            "unlinkat": lambda c: self._delete(c, c.int(0), c.args[1], bool(c.int(2) & 0x200)),
            "rename": lambda c: self._rename(c, here, c.args[0], here, c.args[1], 0),
            "renameat": lambda c: self._rename(c, c.int(0), c.args[1], c.int(2), c.args[3], 0),
            "renameat2": lambda c: self._rename(c, c.int(0), c.args[1], c.int(2), c.args[3], c.int(4)),
            "mkdir": lambda c: self._make(c, here, c.args[0], c.args[1] & 0o7777, "dir"),
            "mkdirat": lambda c: self._make(c, c.int(0), c.args[1], c.args[2] & 0o7777, "dir"),
            "mknod": lambda c: self._make(c, here, c.args[0], c.args[1], "node"),
            "mknodat": lambda c: self._make(c, c.int(0), c.args[1], c.args[2], "node"),
            "symlink": lambda c: self._make(c, here, c.args[1], c.args[0], "symlink"),
            "symlinkat": lambda c: self._make(c, c.int(1), c.args[2], c.args[0], "symlink"),
            "link": lambda c: self._link(c, here, c.args[0], here, c.args[1], 0),
            "linkat": lambda c: self._link(c, c.int(0), c.args[1], c.int(2), c.args[3], c.int(4)),
            "chmod": lambda c: self._attr(c, self._chmod, c.args[1], here, c.args[0]),
            "fchmod": lambda c: self._attr(c, self._chmod, c.args[1], c.int(0)),
            "fchmodat": lambda c: self._attr(c, self._chmod, c.args[2], c.int(0), c.args[1]),
            "chown": lambda c: self._attr(c, self._chown, (c.int(1), c.int(2)), here, c.args[0]),
            "lchown": lambda c: self._attr(c, self._chown, (c.int(1), c.int(2)), here, c.args[0], False),
            "fchown": lambda c: self._attr(c, self._chown, (c.int(1), c.int(2)), c.int(0)),
            "fchownat": lambda c: self._attr(c, self._chown, (c.int(2), c.int(3)), c.int(0), c.args[1],
                                             not c.int(4) & _NOFOLLOW_AT, c.int(4) & _EMPTY_PATH),
            "setxattr": lambda c: self._attr(c, self._setxattr, c, here, c.args[0]),
            "lsetxattr": lambda c: self._attr(c, self._setxattr, c, here, c.args[0], False),
            "fsetxattr": lambda c: self._attr(c, self._setxattr, c, c.int(0)),
            "removexattr": lambda c: self._attr(c, self._dropxattr, c, here, c.args[0]),
            "lremovexattr": lambda c: self._attr(c, self._dropxattr, c, here, c.args[0], False),
            "fremovexattr": lambda c: self._attr(c, self._dropxattr, c, c.int(0)),
            "utime": lambda c: self._attr(c, self._times, self._seconds(c, 1, "utime"), here, c.args[0]),
            "utimes": lambda c: self._attr(c, self._times, self._seconds(c, 1, "utimes"), here, c.args[0]),
            "futimesat": lambda c: self._attr(c, self._times, self._seconds(c, 2, "utimes"),
                                              c.int(0), c.args[1] or None),
            "utimensat": lambda c: self._attr(c, self._times, self._seconds(c, 2, "ns"), c.int(0),
                                              c.args[1] or None, not c.int(3) & _NOFOLLOW_AT,
                                              c.int(3) & _EMPTY_PATH),
            "socket": self._socket, "connect": self._connect, "bind": self._bind,
            "listen": self._listen, "sendto": self._sendto,
            "kill": lambda c: self._signal(c, c.int(0), c.int(1)),
            "tkill": lambda c: self._signal(c, c.int(0), c.int(1)),
            "tgkill": lambda c: self._signal(c, c.int(0), c.int(2)),
            "rt_sigqueueinfo": lambda c: self._signal(c, c.int(0), c.int(1)),
            "rt_tgsigqueueinfo": lambda c: self._signal(c, c.int(0), c.int(2)),
        }
        self.names = landlock.names()

    def serve(self):
        for _ in range(400):
            ready = self._poll.poll(0)
            if not ready:
                return
            if not ready[0][1] & select.POLLIN:
                self.fd = None  # every process using the filter has gone
                return
            call = self.ask.next()
            if call is None:
                continue
            try:
                self.table[self.names[call.nr]](call)
            except OSError as exc:
                self.ask.fail(call, exc.errno)
            except Exception:  # noqa: BLE001 - an unanswered call would hang the command
                self.ask.fail(call, errno.EPERM)

    # -- paths ------------------------------------------------------------------

    def _folder(self, path):
        """Where the kernel ends up for a folder, or None."""
        hit = self.folders.get(path)
        if hit is None:
            try:
                fd = os.open(path or "/", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
            except OSError:
                return None
            try:
                hit = self.folders[path] = os.readlink("/proc/self/fd/%d" % fd)
            finally:
                os.close(fd)
        return hit

    def _find(self, call, dirfd, address, follow):
        """(path, direct): the place a path argument names. `direct` is False
        when it exists only in the mirror, because an earlier step through a
        real path was redirected there."""
        path = landlock.read_path(call.pid, address)
        if path is None:
            raise OSError(errno.EFAULT, "path")
        if not path:
            raise OSError(errno.ENOENT, "empty path")
        if not path.startswith("/"):
            where = "cwd" if dirfd == landlock.AT_FDCWD else "fd/%d" % dirfd
            path = os.readlink("/proc/%d/%s" % (call.pid, where)) + "/" + path
        elif path.startswith(("/proc/self", "/proc/thread-self", "/dev/fd/", "/dev/std")):
            return path, True
        if path.endswith("/"):
            follow = True
        for _ in range(40):
            path = path.rstrip("/") or "/"
            above, name = path.rsplit("/", 1)
            if name in ("", ".", ".."):
                real = self._folder(path)
                return (real, True) if real else (path, True)
            real = self._folder(above)
            if real is None:
                if _under(above, self.mirror.root):
                    return path, True
                real = self._folder(self.mirror.at(above))
                if real is None:
                    return path, True  # no such folder anywhere: the kernel says so
                return real + "/" + name, False
            full = real.rstrip("/") + "/" + name
            if not follow:
                return full, True
            try:
                target = os.readlink(full)
            except OSError:
                return full, True
            path = target if target.startswith("/") else real + "/" + target
        raise OSError(errno.ELOOP, path)

    def _inside(self, path):
        return _under(path, self.mirror.root)

    def _special(self, path):
        """Not storage: devices and kernel files. Landlock refuses changes to
        them, and only a few would have mattered."""
        if not path.startswith(("/dev/", "/proc/", "/sys/")) or path.startswith("/dev/shm/"):
            return False
        if path.startswith(("/sys/", "/proc/sys/", "/dev/sd", "/dev/vd", "/dev/nvme", "/dev/mapper/",
                            "/dev/disk/", "/dev/mem")) and os.access(path, os.W_OK):
            self._block(path)
        return True

    def _block(self, path):
        if path not in self.blocked and len(self.blocked) < 50:
            self.blocked.append(path)

    @staticmethod
    def _entry_writable(path):
        above = os.path.dirname(path)
        return not os.path.isdir(above) or os.access(above, os.W_OK | os.X_OK)

    def _stand_in(self, path, own):
        """The mirror's path for a place outside it, ready to be changed."""
        if self._inside(path):
            return path
        self.folders.clear()
        try:
            found = self.mirror.reveal(path, own)
        except (OSError, KeyError):
            found = None
        if found is None:
            self._block(path)
            raise OSError(errno.EACCES, path)
        if path not in self.redirected and len(self.redirected) < 200:
            self.redirected.append(path)
        return found

    def _umask(self, pid):
        match = re.search(rb"^Umask:\s*(\d+)", _read_small("/proc/%d/status" % pid), re.M)
        return int(match.group(1), 8) if match else 0o022

    # -- files --------------------------------------------------------------------

    def _open(self, call, dirfd, address, flags, mode):
        path, direct = self._find(call, dirfd, address,
                                  not flags & os.O_NOFOLLOW
                                  and flags & (os.O_CREAT | os.O_EXCL) != os.O_CREAT | os.O_EXCL)
        if direct and self._inside(path):
            st = _lstat(path)
            if st is not None:
                self.mirror.opened.add(st.st_ino)
            return self.ask.allow(call)
        if self._special(path):
            return self.ask.allow(call)
        if not self._inside(path):
            st = _lstat(path)
            if stat.S_ISDIR(st.st_mode) if st is not None else False:
                if flags & getattr(os, "O_TMPFILE", 0x410000) != getattr(os, "O_TMPFILE", 0x410000):
                    return self.ask.allow(call)
            elif st is not None and not os.access(path, os.W_OK):
                return self.ask.allow(call)  # refused in the real run as well
            elif st is None and not (flags & os.O_CREAT and self._entry_writable(path)):
                if not flags & os.O_CREAT:
                    raise OSError(errno.ENOENT, path)
                return self.ask.allow(call)
        target = self._stand_in(path, True)
        fd = os.open(target, (flags | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NOCTTY),
                     mode & 0o777 & ~self._umask(call.pid))
        try:
            self.mirror.opened.add(os.fstat(fd).st_ino)
            if not self.ask.hand_over(call, fd, bool(flags & os.O_CLOEXEC)):
                self.ask.fail(call, errno.EACCES)
        finally:
            os.close(fd)

    def _truncate(self, call):
        path, direct = self._find(call, landlock.AT_FDCWD, call.args[0], True)
        if direct and self._inside(path) and self.truncate_guarded:
            st = _lstat(path)
            if st is not None:
                self.mirror.opened.add(st.st_ino)
            return self.ask.allow(call)
        if not self._inside(path):
            if not os.path.exists(path):
                raise OSError(errno.ENOENT, path)
            if self._special(path) or not os.access(path, os.W_OK):
                raise OSError(errno.EACCES, path)
        fd = os.open(self._stand_in(path, True), os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            os.ftruncate(fd, call.args[1])
        finally:
            os.close(fd)
        self.ask.reply(call)

    def _entry(self, call, dirfd, address):
        """A path whose last part is changed rather than what it points to:
        (path, may the kernel do it, would it work in the real run)."""
        path, direct = self._find(call, dirfd, address, False)
        if self._inside(path):
            return path, direct, True
        return path, False, self._entry_writable(path) and not self._special(path)

    def _delete(self, call, dirfd, address, folder):
        path, direct, possible = self._entry(call, dirfd, address)
        self.folders.clear()
        if direct or not possible:
            return self.ask.allow(call)
        target = self._stand_in(path, False)
        if not self._inside(path) and self.mirror.is_stand_in(path):
            if stat.S_ISDIR(os.lstat(path).st_mode) != folder:
                raise OSError(errno.ENOTDIR if folder else errno.EISDIR, path)
            if folder and os.listdir(path):
                raise OSError(errno.ENOTEMPTY, path)
            os.unlink(target)
        elif folder:
            if path in self.mirror.partial and set(os.listdir(path)) - self.mirror.known[path]:
                raise OSError(errno.ENOTEMPTY, path)
            if os.listdir(target) == ["alternates"] and path in self.mirror.planted:
                os.unlink(self.mirror.planted[path])  # not there in the real folder
            os.rmdir(target)
        else:
            os.unlink(target)
        self.ask.reply(call)

    def _rename(self, call, old_dir, old_at, new_dir, new_at, flags):
        old, old_direct, old_ok = self._entry(call, old_dir, old_at)
        new, new_direct, new_ok = self._entry(call, new_dir, new_at)
        self.folders.clear()
        if (old_direct and new_direct) or not old_ok or not new_ok:
            return self.ask.allow(call)
        source, target = self._stand_in(old, False), self._stand_in(new, False)
        if flags & 1 and os.path.lexists(target):
            raise OSError(errno.EEXIST, new)
        if flags & 2:
            raise OSError(errno.EINVAL, new)
        os.rename(source, target)
        self.ask.reply(call)

    def _make(self, call, dirfd, address, detail, kind):
        path, direct, possible = self._entry(call, dirfd, address)
        self.folders.clear()
        if direct or not possible:
            return self.ask.allow(call)
        if not self._inside(path) and _lstat(path) is not None and (
                self.mirror.is_stand_in(path) or _lstat(self.mirror.at(path)) is not None
                or self._untouched(path)):
            raise OSError(errno.EEXIST, path)
        target = self._stand_in(path, False)
        if kind == "dir":
            os.mkdir(target, detail & ~self._umask(call.pid))
        elif kind == "symlink":
            text = landlock.read_path(call.pid, detail)
            if text is None:
                raise OSError(errno.EFAULT, path)
            os.symlink(text, target)
        elif stat.S_IFMT(detail) in (0, stat.S_IFREG, stat.S_IFIFO):
            os.mknod(target, (detail & 0o170777) & ~self._umask(call.pid))
        else:
            raise OSError(errno.EPERM, path)
        self.ask.reply(call)

    def _untouched(self, path):
        """Nothing has been mirrored for this existing path yet."""
        above, name = os.path.split(path)
        while above not in self.mirror.known:
            if self.mirror.is_stand_in(above) or above == "/":
                return True
            above, name = os.path.split(above)
        return above in self.mirror.partial and name not in self.mirror.known[above]

    def _link(self, call, old_dir, old_at, new_dir, new_at, flags):
        if flags & _EMPTY_PATH:
            raise OSError(errno.ENOENT, "")
        old, old_direct = self._find(call, old_dir, old_at, bool(flags & 0x400))
        new, new_direct, new_ok = self._entry(call, new_dir, new_at)
        if old_direct and self._inside(old) and new_direct or not new_ok:
            return self.ask.allow(call)
        if old.startswith("/proc/"):
            raise OSError(errno.EXDEV, old)
        # A second name for a real file would be a way to write to it: link
        # the private copy.
        source = old if self._inside(old) else self._stand_in(old, True)
        os.link(source, self._stand_in(new, False), follow_symlinks=False)
        self.ask.reply(call)

    # -- permission bits, owners, times: Landlock does not check these --------------

    def _attr(self, call, action, value, dirfd, address=None, follow=True, empty=False):
        """Apply `action` to the file a path or descriptor names, through a
        descriptor of our own that is known to lie in the mirror."""
        if address is not None:
            text = landlock.read_path(call.pid, address)
            if text == "" and empty:
                address = None
        if address is None:
            path = os.readlink("/proc/%d/fd/%d" % (call.pid, dirfd))
            if not path.startswith("/") or path.startswith("/dev/"):
                return self.ask.reply(call)  # a pipe, a socket, a terminal
            path = path[:-10] if path.endswith(" (deleted)") else path
            if self._inside(path):
                held = os.open("/proc/%d/fd/%d" % (call.pid, dirfd), os.O_PATH | os.O_CLOEXEC)
                return self._apply(call, held, action, value)
        else:
            path, _direct = self._find(call, dirfd, address, follow)
        if not self._inside(path):
            st = os.lstat(path)
            if self._special(path) or path.startswith("/proc/"):
                raise OSError(errno.EPERM, path)
            if os.geteuid() not in (0, st.st_uid):
                raise OSError(errno.EPERM, path)
            path = self._stand_in(path, True)
        self._apply(call, os.open(path, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC), action, value)

    def _apply(self, call, held, action, value):
        try:
            here = "/proc/self/fd/%d" % held
            if not self._inside(os.readlink(here)):
                raise OSError(errno.EPERM, "outside the mirror")
            if not stat.S_ISLNK(os.fstat(held).st_mode):  # nothing worth doing to a link
                action(here, value)
        finally:
            os.close(held)
        self.ask.reply(call)

    @staticmethod
    def _chmod(here, mode):
        os.chmod(here, mode & 0o1777)

    @staticmethod
    def _chown(here, owner):
        os.chown(here, *owner)

    def _setxattr(self, here, call):
        name = landlock.read_path(call.pid, call.args[1])
        if name is None or call.args[3] > 65536:
            raise OSError(errno.E2BIG, "xattr")
        os.setxattr(here, name, landlock.read_memory(call.pid, call.args[2], call.args[3]), call.int(4))

    def _dropxattr(self, here, call):
        name = landlock.read_path(call.pid, call.args[1])
        if name is None:
            raise OSError(errno.EFAULT, "xattr")
        os.removexattr(here, name)

    @staticmethod
    def _seconds(call, index, form):
        """The times argument as two struct timespec, or None for "now"."""
        if not call.args[index]:
            return None
        if form == "utime":
            accessed, modified = struct.unpack("=qq", landlock.read_memory(call.pid, call.args[index], 16))
            return struct.pack("=4q", accessed, 0, modified, 0)
        raw = landlock.read_memory(call.pid, call.args[index], 32)
        if form == "utimes":
            a, b, c, d = struct.unpack("=4q", raw)
            raw = struct.pack("=4q", a, b * 1000, c, d * 1000)
        return raw

    @staticmethod
    def _times(here, times):
        if landlock.libc().utimensat(landlock.AT_FDCWD, here.encode(), times, 0) != 0:
            raise OSError(ctypes.get_errno(), here)

    # -- sockets --------------------------------------------------------------------

    def _inode(self, call, fd):
        link = os.readlink("/proc/%d/fd/%d" % (call.pid, fd))
        if not link.startswith("socket:["):
            raise OSError(errno.ENOTSOCK, link)
        return int(link[8:-1])

    def _swap(self, call, fd, sock):
        """Put `sock` where the command has descriptor `fd`."""
        match = re.search(rb"^flags:\s*(\d+)", _read_small("/proc/%d/fdinfo/%d" % (call.pid, fd)), re.M)
        flags = int(match.group(1), 8) if match else 0
        sock.setblocking(not flags & _NONBLOCK)
        if not self.ask.hand_over(call, sock.fileno(), bool(flags & _CLOEXEC), at=fd):
            raise OSError(errno.ECONNREFUSED, "")

    def _socket(self, call):
        """Anything but plain TCP. UDP gets a stand-in; raw sockets nothing."""
        kind = call.int(1)
        if call.int(0) not in (socket.AF_INET, socket.AF_INET6) or kind & 0xF != socket.SOCK_DGRAM \
                or call.int(2) not in (0, 17):
            self.net.wanted_out = True
            raise OSError(errno.EPERM, "socket")
        ours, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
        theirs.setblocking(not kind & _NONBLOCK)
        self.udp[os.fstat(theirs.fileno()).st_ino] = ours
        self.net.adopt_mail(ours)
        if not self.ask.hand_over(call, theirs.fileno(), bool(kind & _CLOEXEC)):
            self.ask.fail(call, errno.EPERM)
        theirs.close()

    def _connect(self, call):
        fd = call.int(0)
        raw = landlock.read_memory(call.pid, call.args[1], min(call.args[2], 128))
        family, address, port = _address(raw)
        inode = self._inode(call, fd)
        if family == socket.AF_UNIX:
            return self._connect_unix(call, fd, raw)
        if inode in self.udp:
            entry = self.net._mail.get(self.udp[inode])
            if entry is not None and address:
                entry[0] = (address, port)
                # Some resolvers stop here, before a name could be read.
                self.net.wanted_out |= port == 53
            return self.ask.reply(call)
        if address is None:
            raise OSError(errno.EAFNOSUPPORT, "connect")
        if _is_loopback(address):
            if port not in self.served:
                self.net.local_syn[port] = True
                raise OSError(errno.ECONNREFUSED, "connect")
            sock = socket.socket(*self.served[port][:1])
            sock.settimeout(0.2)
            sock.connect(self.served[port][1])
            self._swap(call, fd, sock)
            sock.close()
            return self.ask.reply(call)
        self.net.targets.setdefault((self.net.host_of(address), port), True)
        ours, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        self._swap(call, fd, theirs)
        theirs.close()
        self.net.adopt(ours, address, port)
        self.ask.reply(call)

    def _connect_unix(self, call, fd, raw):
        name = raw[2:]
        if name[:1] in (b"\0", b""):
            if name not in self.unix_names:
                raise OSError(errno.ECONNREFUSED, "abstract socket")
            return self._join(call, fd, name)
        text = os.fsdecode(name.split(b"\0", 1)[0])
        if text in ("/var/run/nscd/socket", "/run/nscd/socket"):
            ours, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
            self._swap(call, fd, theirs)
            theirs.close()
            self.net.adopt_names(ours)
            return self.ask.reply(call)
        if not text.startswith("/"):
            text = os.readlink("/proc/%d/cwd" % call.pid) + "/" + text
        path = os.path.realpath(text)
        st = os.stat(path)
        if not self._inside(path):
            if stat.S_ISSOCK(st.st_mode) and not _DULL_SOCKETS.search(path):
                label = service_name(path)
                if label not in self.net.services:
                    self.net.services.append(label)
            raise OSError(errno.ECONNREFUSED, path)
        held = os.open(path, os.O_PATH | os.O_CLOEXEC)
        try:
            if not self._inside(os.readlink("/proc/self/fd/%d" % held)):
                raise OSError(errno.EACCES, path)
            self._join(call, fd, "/proc/self/fd/%d" % held)
        finally:
            os.close(held)

    def _join(self, call, fd, where):
        """Connect a fresh unix socket and hand it over in place of `fd`."""
        for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM, socket.SOCK_SEQPACKET):
            sock = socket.socket(socket.AF_UNIX, kind)
            try:
                sock.settimeout(0.2)
                sock.connect(where)
            except OSError as exc:
                sock.close()
                if exc.errno == errno.EPROTOTYPE:
                    continue
                raise
            self._swap(call, fd, sock)
            sock.close()
            return self.ask.reply(call)
        raise OSError(errno.EPROTOTYPE, "")

    def _bind(self, call):
        fd = call.int(0)
        raw = landlock.read_memory(call.pid, call.args[1], min(call.args[2], 128))
        family, address, port = _address(raw)
        inode = self._inode(call, fd)
        if family == socket.AF_UNIX:
            if raw[2:3] in (b"\0", b""):
                self.unix_names.add(raw[2:])
            # Landlock checks where the socket's file is created.
            self.unix_inodes.add(inode)
            return self.ask.allow(call)
        if inode in self.udp:
            return self.ask.reply(call)
        if address is None:
            raise OSError(errno.EAFNOSUPPORT, "bind")
        if not _is_loopback(address):
            raise OSError(errno.EADDRNOTAVAIL, address)
        self._serve_on(call, fd, family, address, port)

    def _serve_on(self, call, fd, family, address, port):
        """A listening socket reachable from this machine only."""
        if address in ("0.0.0.0", "::"):
            address = "127.0.0.1"
        if family == socket.AF_INET6 and "." in address:
            address = "::ffff:" + address
        sock = socket.socket(family, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((address, port))
        self.bound[os.fstat(sock.fileno()).st_ino] = sock
        self._swap(call, fd, sock)
        if self.names[call.nr] == "bind":
            self.ask.reply(call)
        return sock

    def _listen(self, call):
        fd = call.int(0)
        inode = self._inode(call, fd)
        if inode in self.unix_inodes:
            return self.ask.allow(call)
        sock = self.bound.pop(inode, None)
        if sock is None:
            sock = self._serve_on(call, fd, socket.AF_INET, "127.0.0.1", 0)
            self.bound.clear()
        name = sock.getsockname()
        sock.listen(max(1, min(call.int(1), 511)))
        self.served[name[1]] = (sock.family, name)
        self.net.local_ok.add(name[1])
        sock.close()  # the command holds the only one, so closing works for it
        self.ask.reply(call)

    def _sendto(self, call):
        """A datagram with its destination on it."""
        raw = landlock.read_memory(call.pid, call.args[4], min(call.args[5], 128))
        family, address, port = _address(raw)
        if self._inode(call, call.int(0)) in self.udp and address:
            self.net.note_datagram(address, port, landlock.read_memory(call.pid, call.args[1], 2048))
            raise OSError(errno.ENETUNREACH, address)
        if family == socket.AF_UNIX and raw[2:3] not in (b"\0", b""):
            path = os.path.realpath(os.fsdecode(raw[2:].split(b"\0", 1)[0]))
            if self._inside(path):
                return self.ask.allow(call)
        raise OSError(errno.ECONNREFUSED, "sendto")

    # -- signals --------------------------------------------------------------------

    def _ours(self, pid):
        for _ in range(200):
            if pid == self.me:
                return True
            if pid <= 1:
                return False
            try:
                pid = int(_read_small("/proc/%d/stat" % pid).rsplit(b")", 1)[1].split()[1])
            except (IndexError, ValueError):
                return False
        return False

    def _signal(self, call, pid, number):
        if number == 0 or pid == 0:
            return self.ask.allow(call)
        if pid > 0:
            if self._ours(pid) and pid != self.me:
                return self.ask.allow(call)
            st = _lstat("/proc/%d" % pid)
            if st is None:
                raise OSError(errno.ESRCH, "kill")
            if os.geteuid() in (0, st.st_uid):
                self.foreign_signals += 1
            raise OSError(errno.EPERM, "kill")
        if pid < -1 and self._ours(-pid):
            return self.ask.allow(call)
        if pid < -1:
            try:
                os.killpg(-pid, 0)
            except ProcessLookupError:
                raise
            except OSError:
                pass
        self.foreign_signals += 1
        raise OSError(errno.EPERM, "kill")


# -- running it -------------------------------------------------------------------

def _descendants():
    """Every live process below this one."""
    found, queue = [], [os.getpid()]
    while queue:
        pid = queue.pop()
        try:
            for thread in os.listdir("/proc/%d/task" % pid):
                kids = _read_small("/proc/%d/task/%s/children" % (pid, thread)).split()
                found += [int(k) for k in kids]
                queue += [int(k) for k in kids]
        except OSError:
            continue
    return found


class _LinuxJail:
    def __init__(self, spec, mirror, parent):
        self.version = landlock.abi()
        self.program = landlock.filter_program(self.version >= 6)
        self.net = CopyNet(spec.get("known_net"))
        self.mirror = mirror
        self.broker = None
        landlock.prctl(landlock.PR_SET_CHILD_SUBREAPER, 1)
        # The supervisor writes on the command's behalf, so it is held to the
        # scratch folder as well: a mistake here cannot reach a real file.
        landlock.restrict_writes([parent], ["/dev/null"])

    @staticmethod
    def missing():
        if landlock.abi() < 1:
            return "landlock_unavailable"
        return None if landlock.filter_program(True) else "unsupported_platform"

    def start(self, spec, argv, env, cwd, out_w, umask):
        """Fork the command, held just before exec. Returns (pid, go)."""
        ours, theirs = socket.socketpair()
        pid = os.fork()
        if pid == 0:
            try:
                ours.close()
                self._become(argv, env, cwd, out_w, umask, theirs, spec.get("skip_sleep"))
            except BaseException as exc:  # noqa: BLE001 - report, never raise past exec
                try:
                    theirs.send(("err:%r" % (exc,)).encode()[:300])
                except OSError:
                    pass
            os._exit(126)
        theirs.close()
        message, extra, _flags, _addr = ours.recvmsg(400, socket.CMSG_SPACE(4))
        if message != b"ok" or not extra:
            raise Refuse("seccomp_unavailable", message.decode("utf-8", "replace"))
        fd = struct.unpack("i", extra[0][2][:4])[0]
        self.broker = self.net.broker = Broker(landlock.Listener(fd), self.mirror, self.net, self.version)

        def go():
            ours.send(b"g")
            ours.close()
        return pid, go

    def _become(self, argv, env, cwd, out_w, umask, link, skip_sleep):
        landlock.prctl(landlock.PR_SET_PDEATHSIG, signal.SIGKILL)
        os.setsid()
        os.umask(umask)
        for number in (signal.SIGPIPE, signal.SIGCHLD, signal.SIGTERM):
            signal.signal(number, signal.SIG_DFL)
        signal.set_wakeup_fd(-1)
        nothing = os.open("/dev/null", os.O_RDONLY)
        os.dup2(nothing, 0)
        os.dup2(out_w, 1)
        os.dup2(out_w, 2)
        _close_fds((link.fileno(),))
        os.chdir(cwd)
        landlock.drop_capabilities()
        landlock.restrict_writes([self.mirror.root], ["/dev/null", "/dev/zero", "/dev/full", "/dev/tty"],
                                 command=True)
        if skip_sleep:
            fastsleep.install()
        listener = landlock.install_filter(self.program)
        link.sendmsg([b"ok"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack("i", listener))])
        os.close(listener)
        link.recv(1)
        link.close()
        os.execve(argv[0], argv, env)

    def watch_reads(self, _files):
        pass  # the observer's own inotify watch works here

    def reads(self):
        return []

    def alive(self):
        return _descendants()

    def kill(self):
        stop = time.monotonic() + 2.0
        while time.monotonic() < stop:
            left = _descendants()
            for pid in left:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
            try:
                while os.waitpid(-1, os.WNOHANG)[0]:
                    pass
            except ChildProcessError:
                if not left:
                    return
            time.sleep(0.0005)

    def report(self):
        """(paths refused, paths redirected, signals to others, fully seen)."""
        b = self.broker
        return b.blocked, b.redirected, b.foreign_signals, True


def _plan(spec, parent, base, deadline):
    """Build the mirror. Returns (mirror, real folders it covers)."""
    project, home = spec["workspace"], spec.get("home") or ""
    env = spec.get("env") or {}
    mirror = Mirror(parent, base, deadline)
    tmp_roots = {p: os.path.realpath(p) for p in ("/tmp", "/var/tmp", env.get("TMPDIR") or "")
                 if p and os.path.isdir(p)}
    cloned = seatbelt.clone_project(mirror, project) if not _LINUX else False
    if not cloned:
        mirror.tree(project)
    store = mirror.git_elsewhere(project)
    if not _under(spec["cwd"], project):
        mirror.ensure(spec["cwd"])
        mirror.fill(spec["cwd"], SIBLINGS)
    home = home if home != "/" and os.path.isdir(home) else ""
    # Every folder that gets contents of its own, before links are placed
    # around them.
    for real in [home] + list(tmp_roots.values()):
        mirror.ensure(real)
    # Neighbours, so that ../other-project resolves.
    above = os.path.dirname(project)
    while above != "/" and above not in tmp_roots.values():
        mirror.ensure(above)
        mirror.fill(above, SIBLINGS)
        if not home or above == home or not _under(above, home):
            break
        above = os.path.dirname(above)
    if home:
        mirror.home(home)
    for real in dict.fromkeys(tmp_roots.values()):
        os.chmod(mirror.at(real), 0o1777)
        named = re.findall(re.escape(real) + r"/([^/\s'\"]+)", spec["command"])
        mirror.fill(real, SIBLINGS, named)
    mirror.copy()
    roots = [r for r in [project, store, home] + list(tmp_roots.values()) if r]
    mirror.translate(dict({r: r for r in roots}, **tmp_roots))
    return mirror, list(dict.fromkeys(roots))


def _command_env(spec, mirror):
    env = {k: mirror.rewrite(v) for k, v in (spec.get("env") or {}).items()}
    if spec.get("home"):
        env["HOME"] = mirror.at(spec["home"])
    env.setdefault("TMPDIR", mirror.at(os.path.realpath("/tmp")))
    env["PWD"] = mirror.at(spec["cwd"])
    env.pop("OLDPWD", None)
    # The copies have new inode numbers and change times. Without this git
    # would take every file for modified and read them all again.
    try:
        count = int(env.get("GIT_CONFIG_COUNT") or 0)
    except ValueError:
        count = 0
    for key, value in _GIT_SETTINGS:
        env["GIT_CONFIG_KEY_%d" % count], env["GIT_CONFIG_VALUE_%d" % count] = key, value
        count += 1
    env["GIT_CONFIG_COUNT"] = str(count)
    return env


_GIT_SETTINGS = (("core.checkStat", "minimal"), ("core.trustctime", "false"), ("core.fsmonitor", "false"))


def _watch(child, pump, net, jail, timeout):
    """Follow the command to its end, a timeout, or a dead end at the network.
    The same rules as sandbox_linux._supervise."""
    began = time.monotonic()
    deadline = began + timeout
    out = {"exit_code": None, "timed_out": False, "network_wait": False, "background_processes": 0}
    while out["exit_code"] is None:
        now = time.monotonic()
        limit = min(deadline, pump.network_seen(now) + NETWORK_GRACE) if net.external else deadline
        if now >= limit:
            out["timed_out"], out["network_wait"] = True, limit < deadline
            break
        pump.wait(limit - now)
        try:
            pid, status = os.waitpid(child, os.WNOHANG)
        except ChildProcessError:
            pid, status = child, 0
        if pid == child:
            out["exit_code"] = (128 + os.WTERMSIG(status) if os.WIFSIGNALED(status)
                                else os.WEXITSTATUS(status))
    out["command_ms"] = (time.monotonic() - began) * 1000.0
    if out["exit_code"] is not None:
        settle = min(deadline, time.monotonic() + BACKGROUND_GRACE)
        left = jail.alive()
        out["background_processes"] = len(left)
        while left and time.monotonic() < settle:
            pump.wait(min(0.02, max(0.0, settle - time.monotonic())))
            try:
                while os.waitpid(-1, os.WNOHANG)[0]:
                    pass
            except ChildProcessError:
                pass
            left = jail.alive()
            out["background_processes"] = len(left)
    out["run_ms"] = (time.monotonic() - began) * 1000.0
    return out


class _Seen:
    """Stands in for a ReadWatch whose events were already collected."""

    def __init__(self, labels):
        self.labels = labels

    def drain(self):
        return self.labels


def _supervise(spec, observer, result_w, parent, base):
    started = time.monotonic()
    timings = {}

    def mark(name):
        timings[name] = (time.monotonic() - started) * 1000.0

    umask = os.umask(0)
    mirror, roots = _plan(spec, parent, base, started + COPY_BUDGET_S)
    mark("setup_ms")
    scratch = base + "/s"
    os.mkdir(scratch, 0o700)
    jail = (_LinuxJail if _LINUX else seatbelt.Jail)(spec, mirror, parent)
    layers = [{"root": r, "upper": scratch + "/u", "merged": mirror.at(r)} for r in roots]
    gitstate._env().update({
        "GIT_CONFIG_COUNT": str(1 + len(_GIT_SETTINGS)),
        **{"GIT_CONFIG_KEY_%d" % (i + 1): kv[0] for i, kv in enumerate(_GIT_SETTINGS)},
        **{"GIT_CONFIG_VALUE_%d" % (i + 1): kv[1] for i, kv in enumerate(_GIT_SETTINGS)}})
    spec = dict(spec, uid=os.getuid())
    observer.before(layers, spec)
    mark("before_ms")

    shell = spec.get("shell") or "/bin/bash"
    if not os.path.exists(shell):
        shell = "/bin/sh"
    out_r, out_w = os.pipe()
    pump = _Pump(out_r, jail.net, int(spec.get("output_tail") or 2048), result_w)
    env = _command_env(spec, mirror)
    if _LINUX and spec.get("known_net"):
        env.update(_trust_this_run(spec, scratch, jail.net))
    child, go = jail.start(spec, [shell, "-c", mirror.rewrite(spec["command"])], env,
                           mirror.at(spec["cwd"]), out_w, umask)
    os.close(out_w)
    observer.armed(layers, spec)
    if observer.watch is not None:
        # Nothing hides the originals here, so a script that names one by its
        # real path reads the original.
        for path in getattr(observer, "secret_files", ()):
            observer.watch.add(path, path)
        jail.watch_reads(observer.secret_files)
    mirror.settle()
    mark("launch_ms")
    go()
    run = _watch(child, pump, jail.net, jail, float(spec.get("timeout") or 5.0))
    asleep = (run["exit_code"] is None or run["background_processes"] > 0) and _asleep(
        jail.alive(), scratch + "/proc")
    jail.kill()
    pump.drain()
    jail.net.finish()
    mark("killed_ms")
    # Collected now, before we and the observer read those files ourselves.
    for name, more in (("watch", jail.reads()), ("sources", [])):
        watch = getattr(observer, name, None)
        if watch is not None:
            setattr(observer, name, _Seen(list(dict.fromkeys(watch.drain() + more))))

    room = os.statvfs(base)
    run.update({
        "net": jail.net, "skipped_layers": [], "layers": roots,
        "scratch_full": room.f_bavail * room.f_frsize < 1 << 20,
        "output_tail": pump.tail.decode("utf-8", "replace").replace(mirror.root, ""),
    })
    ready = mirror.collect()
    mark("compared_ms")
    observer._collect = lambda _layers: ready
    if not hasattr(observe.Observer, "_collect"):
        observe.Collector = lambda: ready  # this process ends with the preview
    layers.append({"root": "/", "upper": scratch + "/u", "merged": mirror.root + "/"})
    result = observer.after(layers, spec, run)
    if result.get("status") != "unavailable":
        _add_own_findings(result, observer, run, jail)
        result["method"] = "copy"
    mark("total_ms")
    timings["run_ms"] = run["run_ms"]
    result["timings"] = timings
    result["asleep"] = asleep
    _send(result_w, result)


def _trust_this_run(spec, folder, net):
    """Second run only: let the recorder answer encrypted connections, with
    certificates that only this run's command is told to trust."""
    from . import tlsread
    try:
        os.mkdir(folder + "/tls", 0o700)
        net.answerer = tlsread.Answerer(folder + "/tls")
        path = folder + "/ca-certificates.crt"
        with open(path, "wb") as fh:
            fh.write(tlsread.trusted_bundle(spec.get("env") or {}, net.answerer.authority.certificate))
    except (OSError, ValueError, ImportError):
        net.answerer = None
        return {}
    return {name: path for name in tlsread.TRUST_VARS}


def _asleep(pids, folder):
    """Whether one of our processes is in a sleep, which a second run can skip.
    macOS has no way to skip one, so there the answer is no."""
    if not _LINUX:
        return False
    os.mkdir(folder)  # a process list with only ours in it
    for pid in pids:
        os.symlink("/proc/%d" % pid, "%s/%d" % (folder, pid))
    return fastsleep.anyone_asleep(folder)


def _add_own_findings(result, observer, run, jail):
    findings = result.setdefault("findings", [])
    blocked, redirected, signals, complete = jail.report()
    failed = run["exit_code"] or run["timed_out"]
    if not blocked and failed:
        # The change itself was seen, but the command may have failed because
        # it could not read it back.
        blocked = redirected
    if blocked and not any(f["code"] == "blocked_write" for f in findings):
        observer._add(findings, "blocked_write", len(blocked), blocked)
    if signals:
        findings.append({"code": "external_tool", "count": signals, "paths": ["other running programs"]})
    if not complete:
        result["status"] = "partial"
    if len(findings) > 1:
        findings[:] = [f for f in findings if f["code"] != "no_changes"]


def _send(result_w, result):
    payload = json.dumps(result).encode()
    data = struct.pack(">I", len(payload)) + payload
    while data:
        data = data[os.write(result_w, data):]


def _first_child(spec, observer_factory, result_w):
    """Runs in its own process. Never returns."""
    parent = base = None
    code = 0

    def stop(*_):
        raise SystemExit(1)
    try:
        os.setsid()
        signal.signal(signal.SIGTERM, stop)
        parent, base = _pick_scratch(spec["workspace"])
        _supervise(spec, observer_factory(), result_w, parent, base)
    except Refuse as exc:
        _try_send(result_w, exc.reason, exc.detail)
    except BaseException as exc:  # noqa: BLE001 - every failure is an answer
        _try_send(result_w, "error", repr(exc))
        code = 71
    try:
        os.close(result_w)  # the answer is out; clean up on our own time
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if _LINUX:
            for pid in _descendants():
                os.kill(pid, signal.SIGKILL)
        if base:
            _remove(parent, base)
    except BaseException:  # noqa: BLE001
        code = 72
    os._exit(code)


def _try_send(result_w, reason, detail):
    try:
        _send(result_w, {"status": "unavailable", "reason": reason, "detail": str(detail)[:300]})
    except OSError:
        pass


def run_in_copy(spec, observer_factory, hard_timeout=None):
    """Run `spec["command"]` in a private copy and return the observer's
    result dict. Never raises: a failure comes back as
    {"status": "unavailable", "reason": ...}. `observer_factory` is called
    with no arguments, in the process that supervises the command.
    """
    def no(reason, detail=""):
        return {"status": "unavailable", "reason": reason, "detail": str(detail)[:300]}

    try:
        missing = _LinuxJail.missing() if _LINUX else seatbelt.missing()
        if missing:
            return no(missing)
        result_r, result_w = os.pipe()
        pid = os.fork()
    except Exception as exc:  # noqa: BLE001
        return no("error", exc)
    if pid == 0:
        try:
            os.close(result_r)
            _first_child(spec, observer_factory, result_w)
        finally:
            os._exit(70)
    os.close(result_w)
    deadline = time.monotonic() + (hard_timeout or float(spec.get("timeout") or 5.0) + 10.0)
    data = b""
    try:
        while time.monotonic() < deadline:
            if not select.select([result_r], [], [], min(0.5, max(0.0, deadline - time.monotonic())))[0]:
                continue
            chunk = os.read(result_r, 1 << 16)
            data += chunk
            if not chunk or (len(data) >= 4 and len(data) >= 4 + struct.unpack(">I", data[:4])[0]):
                break
        else:
            os.kill(pid, signal.SIGTERM)
        # It goes on to delete the copy; nobody has to wait for that.
        threading.Thread(target=_reap, args=(pid,), daemon=True).start()
        if len(data) < 4:
            return no("no_result")
        return json.loads(data[4:4 + struct.unpack(">I", data[:4])[0]].decode())
    except Exception as exc:  # noqa: BLE001
        return no("bad_result", repr(exc))
    finally:
        os.close(result_r)


def _reap(pid):
    try:
        os.waitpid(pid, 0)
    except OSError:
        pass
