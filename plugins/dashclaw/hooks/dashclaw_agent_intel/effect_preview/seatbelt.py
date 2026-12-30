"""macOS half of the copy engine: clone the project, confine with Seatbelt.

The copy uses clonefile(2), which shares blocks on APFS, so a large project
costs little time and no space. The command runs under sandbox-exec with a
profile that allows reading as before, writing only inside the private copy,
and no network at all. Seatbelt also covers permission bits, extended
attributes and timestamps, and it stays on for every child process.

There is no supervisor on macOS, so a refused write is not redirected. What
was refused is read from the system log, where every denial carries this run's
tag. If the log cannot be followed (it needs an administrator account) a
refusal would go unnoticed, so the result is then marked as partial and is
never called harmless.
"""

import ctypes
import os
import re
import select
import signal
import stat
import subprocess
import threading
import time

from .netwatch import NetWatch, service_name

SANDBOX_EXEC = "/usr/bin/sandbox-exec"
LOG = "/usr/bin/log"
CLONE_NOFOLLOW = 1
SHARE_AT = 20000            # entries before a rebuildable folder is linked

# System services a command line tool needs. The rest stay out of reach: some
# write files or start programs on the caller's behalf, outside the sandbox
# (preferences, launchd, the pasteboard, Finder).
_SERVICES = (
    "com.apple.system.opendirectoryd.libinfo", "com.apple.system.opendirectoryd.membership",
    "com.apple.system.logger", "com.apple.system.notification_center", "com.apple.logd",
    "com.apple.bsd.dirhelper", "com.apple.trustd", "com.apple.trustd.agent",
    "com.apple.SecurityServer", "com.apple.FSEvents", "com.apple.diagnosticd",
    "com.apple.SystemConfiguration.configd", "com.apple.PowerManagement.control",
)
_WRITABLE_DEVICES = ("/dev/null", "/dev/zero", "/dev/tty", "/dev/dtracehelper")
# Refused writes there say nothing about the command.
_DULL_WRITES = ("/dev/", "/private/var/folders/", "/private/var/db/", "/Library/Caches/")
_DENIAL = re.compile(r"deny(?:\(\d+\))? ([a-z][\w*-]*)(?: (.*))?$")


def quoted(text):
    """A string literal of the profile language."""
    return '"%s"' % text.replace("\\", "\\\\").replace('"', '\\"')


def profile(private, tag):
    """The Seatbelt profile. The last rule that matches decides."""
    note = "(with message %s)" % quoted(tag)
    lines = [
        "(version 1)",
        "(allow default)",
        "(deny file-write* %s)" % note,
        "(allow file-write* (subpath %s))" % quoted(private),
        "(allow file-write* %s)" % " ".join("(literal %s)" % quoted(d) for d in _WRITABLE_DEVICES),
        # A second name for a real file would be a way to write to it.
        "(if (defined? 'file-link) (deny file-link %s))" % note,
        "(if (defined? 'file-link) (allow file-link (subpath %s)))" % quoted(private),
        "(deny network* %s)" % note,
        "(deny signal %s)" % note,
        "(allow signal (target same-sandbox))",
        "(deny mach-lookup)",
        "(allow mach-lookup %s)" % " ".join("(global-name %s)" % quoted(s) for s in _SERVICES),
        "(deny appleevent-send)",
        "(deny job-creation)",
        "(deny sysctl-write)",
    ]
    return "\n".join(lines) + "\n"


def missing():
    """Why this machine cannot be used, or None."""
    if os.uname().sysname != "Darwin":
        return "unsupported_platform"
    return None if os.access(SANDBOX_EXEC, os.X_OK) else "seatbelt_unavailable"


# -- cloning --------------------------------------------------------------------

def _clonefile():
    call = ctypes.CDLL(None, use_errno=True).clonefile
    call.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]
    call.restype = ctypes.c_int
    return call


def clone_project(mirror, project, clone=None):
    """Clone every entry of `project` into the mirror. False when the disk
    cannot clone; the caller then copies file by file."""
    from .sandbox_copy import FILL_LIMIT, SHARED_DIRS, Refuse
    try:
        clone = clone or _clonefile()
    except AttributeError:
        return False
    mirror.ensure(project)
    names = mirror.known[project]
    todo, large = [], []
    for entry in os.scandir(project):
        if entry.name in names or entry.path == mirror.parent:
            continue
        kind = entry.stat(follow_symlinks=False).st_mode
        if not (stat.S_ISDIR(kind) or stat.S_ISREG(kind) or stat.S_ISLNK(kind)):
            continue
        shared = stat.S_ISDIR(kind) and entry.name.lower() in SHARED_DIRS \
            and not mirror.small(entry.path, SHARE_AT)
        (large if shared else todo).append(entry.path)
    failed = []

    def work():
        while todo and not failed:
            try:
                path = todo.pop()
            except IndexError:
                return
            if clone(os.fsencode(path), os.fsencode(mirror.at(path)), CLONE_NOFOLLOW) != 0:
                failed.append(ctypes.get_errno())
                return
            names.add(os.path.basename(path))
            if time.monotonic() > mirror.deadline:
                failed.append(0)

    threads = [threading.Thread(target=work) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    if failed:
        if time.monotonic() > mirror.deadline:
            raise Refuse("workspace_too_large", "cloning took too long")
        import shutil
        shutil.rmtree(mirror.at(project), ignore_errors=True)
        os.mkdir(mirror.at(project), 0o755)
        names.clear()
        return False
    for path in large:
        os.mkdir(mirror.at(path), 0o755)
        mirror.known[path] = set()
        names.add(os.path.basename(path))
        mirror.fill(path, FILL_LIMIT)
    mirror.partial.discard(project)
    return True


# -- denials ----------------------------------------------------------------------

class DenialLog:
    """Follows the system log for refusals that carry our tag."""

    def __init__(self, tag):
        self.events = []        # (operation, detail)
        self.last = time.monotonic()
        self.ready = threading.Event()
        self.proc = None
        try:
            self.proc = subprocess.Popen(
                [LOG, "stream", "--style", "compact", "--predicate",
                 'eventMessage CONTAINS "%s"' % tag],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            threading.Thread(target=self._follow, daemon=True).start()
        except OSError:
            self.proc = None

    def _follow(self):
        for raw in self.proc.stdout:
            line = raw.decode("utf-8", "replace").rstrip()
            if line.startswith(("Filtering the log data", "Timestamp")):
                self.ready.set()
                continue
            self.feed(line)

    def feed(self, line):
        match = _DENIAL.search(line)
        if match:
            self.last = time.monotonic()
            self.events.append((match.group(1), (match.group(2) or "").strip()))

    def working(self):
        return self.proc is not None and self.ready.is_set() and self.proc.poll() is None

    def close(self):
        """Denials arrive a moment late: wait until it has gone quiet."""
        if self.working():
            stop = time.monotonic() + 0.4
            self.last = max(self.last, time.monotonic())
            while time.monotonic() < min(stop, self.last + 0.12):
                time.sleep(0.01)
        ok = self.working()
        if self.proc is not None:
            try:
                self.proc.kill()
            except OSError:
                pass
        return ok


def sort_denials(events, net, mirror_root):
    """Split denials into (refused paths, signals to others); network ones go
    to `net`, the record the observer reads."""
    blocked, signals = [], 0
    for operation, detail in events:
        if operation.startswith(("file-write", "file-link")):
            if (detail and not detail.startswith(_DULL_WRITES) and detail not in blocked
                    and not detail.startswith(mirror_root)):
                blocked.append(detail)
        elif operation == "signal":
            signals += 1
        elif operation.startswith("network"):
            where = detail.split(" ")[-1]
            if "mDNSResponder" in where:
                net.wanted_out = True
            elif where.startswith("/"):
                label = service_name(where)
                if label not in net.services:
                    net.services.append(label)
            else:
                host, _, port = where.rpartition(":")
                number = int(port) if port.isdigit() else 0
                if host.startswith("127.") or host in ("::1", "[::1]", "localhost"):
                    net.local_syn[number] = True
                elif host and host != "*":
                    net.targets.setdefault((host, number), True)
                else:
                    net.wanted_out = True
    return blocked, signals


class _Net(NetWatch):
    wanted_out = False

    def readers(self):
        return []

    def external_targets(self):
        return NetWatch.external_targets(self) or (["an unknown address"] if self.wanted_out else [])


# -- running ----------------------------------------------------------------------

# Inside the sandbox already: say so, wait for the word, then become the command.
# For bash: /bin/sh can be dash, which has no descriptors above 9.
_WAIT = 'printf ok >&{ready}; read -r _ <&{go}; exec {ready}>&- {go}<&-; exec "$@"'


class Jail:
    def __init__(self, spec, mirror, parent):
        self.tag = "dcp-%d-%s" % (os.getpid(), os.urandom(4).hex())
        self.net = _Net()
        self.mirror = mirror
        self.log = DenialLog(self.tag)
        self.child = None
        self.reading = {}

    def watch_reads(self, files):
        """APFS moves the access time when it is older than the last change."""
        for path in files:
            try:
                st = os.lstat(self.mirror.at(path))
                if stat.S_ISREG(st.st_mode):
                    os.utime(self.mirror.at(path), ns=(0, st.st_mtime_ns))
                    self.reading[path] = os.stat(self.mirror.at(path)).st_atime_ns
            except OSError:
                continue

    def reads(self):
        seen = []
        for path, before in self.reading.items():
            try:
                if os.stat(self.mirror.at(path)).st_atime_ns != before:
                    seen.append(path)
            except OSError:
                continue
        return seen

    def start(self, spec, argv, env, cwd, out_w, umask):
        from .sandbox_copy import Refuse
        ready_r, ready_w = os.pipe()
        go_r, go_w = os.pipe()
        command = [SANDBOX_EXEC, "-p", profile(self.mirror.root, self.tag),
                   "/bin/bash", "-c", _WAIT.format(ready=ready_w, go=go_r), "bash"] + argv
        os.umask(umask)
        try:
            proc = subprocess.Popen(
                command, cwd=cwd, env=dict(env, DCP_RUN=self.tag), stdin=subprocess.DEVNULL,
                stdout=out_w, stderr=out_w, pass_fds=(ready_w, go_r), start_new_session=True)
        finally:
            os.umask(0)
        proc.returncode = 0  # the run loop collects the exit code itself
        self.child = proc.pid
        os.close(ready_w)
        os.close(go_r)
        # A profile this macOS version does not accept ends here, before the
        # command has run.
        said = os.read(ready_r, 2) if select.select([ready_r], [], [], 5.0)[0] else b""
        os.close(ready_r)
        if said != b"ok":
            self.kill()
            raise Refuse("seatbelt_refused")
        self.log.ready.wait(1.0)

        def go():
            os.write(go_w, b"\n")
            os.close(go_w)
        return proc.pid, go

    def alive(self):
        """Processes of this run: the command's group, and any that left it
        but still carry our mark in their environment."""
        try:
            listing = subprocess.run(
                ["/bin/ps", "-axwwE", "-o", "pid=,pgid=,stat=,command="], stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, timeout=2).stdout.decode("utf-8", "replace")
        except (OSError, subprocess.SubprocessError):
            return []
        found = []
        for line in listing.splitlines():
            fields = line.split(None, 3)
            if len(fields) < 3 or fields[2].startswith("Z") or int(fields[0]) == os.getpid():
                continue
            if int(fields[1]) == self.child or "DCP_RUN=" + self.tag in line:
                found.append(int(fields[0]))
        return found

    def kill(self):
        for _ in range(5):
            try:
                os.killpg(self.child, signal.SIGKILL)
            except (OSError, TypeError):
                pass
            left = self.alive()
            for pid in left:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
            try:
                while os.waitpid(self.child, os.WNOHANG)[0]:
                    pass
            except (ChildProcessError, OSError):
                pass
            if not left:
                break
        self.complete = self.log.close()
        self.blocked, self.signals = sort_denials(self.log.events, self.net, self.mirror.root)

    def report(self):
        return self.blocked, [], self.signals, self.complete
