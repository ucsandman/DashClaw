"""Linux snapshot sandbox for effect preview.

Runs one shell command against a throwaway copy-on-write view of the machine
and hands the recorded changes to an observer. Nothing the command does can
reach the real files, the network, or another process:

  * every folder the user can write (home, the workspace, temp folders, other
    drives, and for root every top-level folder) is covered by an overlay whose
    changes land in a private scratch area;
  * everything else is remounted read-only;
  * the command gets its own network, process, and IPC namespaces, a fresh
    /proc, a minimal /dev and an empty /run, so it cannot see or signal
    outside processes, reach local daemons, or open a socket to anything;
  * a seccomp filter refuses the few calls that no namespace contains: sockets
    between a virtual machine and its host, io_uring, and the user's keyring.

No root is needed: the namespaces are unprivileged user namespaces. Stdlib
only (ctypes for the handful of syscalls Python does not wrap).

Process layout
  hook ── stage0 ── supervisor (pid 1 of the new pid namespace)
                        └── command (own mount + nested user namespace)

The supervisor keeps the scratch area and the real, un-overlaid view; the
command sees only the overlays. The supervisor is non-dumpable and the command
runs in a nested user namespace, so /proc/1/root is not a way back out.
"""

import ctypes
import errno
import json
import os
import select
import signal
import socket
import struct
import sys
import tempfile
import threading
import time

from . import fastsleep, netwatch

CLONE_NEWNS = 0x00020000
CLONE_NEWUSER = 0x10000000
CLONE_NEWPID = 0x20000000
CLONE_NEWNET = 0x40000000
CLONE_NEWIPC = 0x08000000

MS_RDONLY = 1
MS_NOSUID = 2
MS_NODEV = 4
MS_NOEXEC = 8
MS_REMOUNT = 32
MS_NOATIME = 1024
MS_NODIRATIME = 2048
MS_BIND = 4096
MS_REC = 16384
MS_PRIVATE = 1 << 18
MS_RELATIME = 1 << 21
MNT_DETACH = 2

PR_SET_PDEATHSIG = 1
PR_SET_DUMPABLE = 4
PR_SET_NAME = 15
PR_SET_NO_NEW_PRIVS = 38

# Filesystems that are views of kernel state, not storage. They are never
# overlaid; the command gets fresh or read-only instances instead.
_PSEUDO_FS = frozenset({
    "proc", "sysfs", "devtmpfs", "devpts", "cgroup", "cgroup2", "mqueue",
    "securityfs", "debugfs", "tracefs", "pstore", "bpf", "configfs",
    "fusectl", "hugetlbfs", "binfmt_misc", "autofs", "rpc_pipefs", "nsfs",
    "efivarfs", "selinuxfs",
})

# Folders a normal user cannot write to, left alone unless this one can.
_SYSTEM_FOLDERS = frozenset({"usr", "bin", "sbin", "lib", "lib32", "lib64", "libx32", "boot", "etc",
                             "root", "snap", "nix", "lost+found"})
MAX_LAYERS = 48
# What the kernel answers when a file of an outside group should change.
_NOT_IN_HERE = os.strerror(errno.EOVERFLOW)

# How long a command may keep going once it has started asking for the network,
# and how long its background processes are watched after it returns.
NETWORK_GRACE = 1.5
BACKGROUND_GRACE = 1.5
# One that serves nothing is probably waiting to do something. It gets longer.
BACKGROUND_WAIT = 6.0

_DEV_NODES = ("null", "zero", "full", "random", "urandom", "tty")

_libc = None


def _c():
    global _libc
    if _libc is None:
        _libc = ctypes.CDLL(None, use_errno=True)
    return _libc


class SandboxError(Exception):
    """Setup failed. `reason` is a short machine code for the card."""

    def __init__(self, reason, detail=""):
        Exception.__init__(self, "%s: %s" % (reason, detail))
        self.reason = reason
        self.detail = detail


def _mount(src, target, fstype, flags=0, data=None):
    rc = _c().mount(
        src.encode() if src else None,
        target.encode(),
        fstype.encode() if fstype else None,
        ctypes.c_ulong(flags),
        data.encode() if data else None,
    )
    if rc != 0:
        err = ctypes.get_errno()
        raise OSError(err, "mount %s on %s: %s" % (fstype or src, target, os.strerror(err)))


def _umount(target, flags=0):
    return _c().umount2(target.encode(), flags)


def _unshare(flags):
    if _c().unshare(flags) != 0:
        err = ctypes.get_errno()
        raise OSError(err, "unshare: " + os.strerror(err))


def _prctl(option, arg):
    _c().prctl(option, ctypes.c_ulong(arg), 0, 0, 0)


def _write(path, text):
    fd = os.open(path, os.O_WRONLY)
    try:
        os.write(fd, text.encode())
    finally:
        os.close(fd)


def _unescape(field):
    return (field.replace("\\040", " ").replace("\\011", "\t")
            .replace("\\012", "\n").replace("\\134", "\\"))


def read_mounts():
    """[(mountpoint, fstype, options)] for this process, in mount order."""
    mounts = []
    try:
        with open("/proc/self/mountinfo", "r") as fh:
            for line in fh:
                parts = line.split()
                try:
                    sep = parts.index("-")
                except ValueError:
                    continue
                mounts.append((_unescape(parts[4]), parts[sep + 1], parts[5]))
    except OSError:
        pass
    return mounts


def _under(path, root):
    return path == root or path.startswith(root.rstrip("/") + "/")


def _pick_base():
    """Where the scratch area is mounted. /run is ideal: the command gets a
    fresh /run on top of it anyway, so it cannot see the scratch area and no
    folder has to be created on the real disk."""
    if os.path.isdir("/run") and not os.path.islink("/run"):
        return "/run", False
    return tempfile.mkdtemp(prefix="run-"), True


def plan_layers(workspace, home, uid, extra=()):
    """Choose which folders to overlay, most important first.

    A folder is a candidate when the user could write under it: for a normal
    user that leaves out the system's own folders. Candidates already covered
    by an earlier one are dropped at mount time.
    """
    candidates = []

    def add(path):
        if not path:
            return
        try:
            real = os.path.realpath(path)
        except OSError:
            return
        if real != "/" and os.path.isdir(real) and real not in candidates:
            candidates.append(real)

    try:
        for name in sorted(os.listdir("/")):
            top = "/" + name
            if name in ("proc", "sys", "dev", "run") or os.path.islink(top):
                continue
            if uid == 0 or name not in _SYSTEM_FOLDERS or os.access(top, os.W_OK):
                add(top)
    except OSError:
        pass
    if os.access("/usr/local", os.W_OK):
        add("/usr/local")
    add(home)
    add(workspace)
    add("/tmp")
    add("/var/tmp")
    add(os.environ.get("TMPDIR"))
    for path in extra:
        add(path)
    return candidates


def _mount_layers(base, candidates, mounts):
    """Stage one overlay per candidate under `base`. Returns the layers that
    mounted: [{"root", "upper", "merged"}]. A candidate with other drives
    mounted beneath it cannot be overlaid as a whole, so its folders are tried
    one by one. What cannot be covered is skipped: it stays read-only for the
    command.
    """
    layers = []
    skipped = []
    index = 0
    settled = {point for point, fstype, options in mounts
               if fstype in _PSEUDO_FS or "ro" in options.split(",")}
    points = [point for point, _, _ in mounts]
    # Shortest first, so a parent that mounts covers its children.
    order = lambda path: (path.count("/"), path)  # noqa: E731
    waiting = sorted(candidates, key=order)
    while waiting:
        root = waiting.pop(0)
        if root in settled or any(_under(root, layer["root"]) for layer in layers):
            continue
        if index >= MAX_LAYERS:
            skipped.append({"root": root, "errno": 0})
            continue
        index += 1
        upper = "%s/u%d" % (base, index)
        work = "%s/w%d" % (base, index)
        merged = "%s/m%d" % (base, index)
        for path in (upper, work, merged):
            os.mkdir(path)
        try:
            st = os.stat(root)
            mode = st.st_mode & 0o7777
            try:
                os.chown(upper, st.st_uid, st.st_gid)
            except OSError:
                # Somebody else's folder. Ours now, so take the right to write
                # out of it unless the user really has it.
                if not os.access(root, os.W_OK):
                    mode &= ~0o222
            os.chmod(upper, mode)
        except OSError:
            pass
        opts = "lowerdir=%s,upperdir=%s,workdir=%s,userxattr" % (
            root.replace(",", "\\,"), upper, work)
        try:
            _mount("overlay", merged, "overlay", 0, opts)
        except OSError as exc:
            inside = []
            if root.count("/") < 5 and any(point != root and _under(point, root) for point in points):
                try:
                    inside = [entry.path for entry in os.scandir(root)
                              if entry.is_dir(follow_symlinks=False) and entry.path not in waiting]
                except OSError:
                    pass
            if inside:
                waiting = sorted(waiting + inside[:MAX_LAYERS], key=order)
            else:
                skipped.append({"root": root, "errno": exc.errno})
            continue
        layers.append({"root": root, "upper": upper, "merged": merged})
    return layers, skipped


def _mount_flags(options):
    flags = 0
    for opt in options.split(","):
        if opt == "ro":
            flags |= MS_RDONLY
        elif opt == "nosuid":
            flags |= MS_NOSUID
        elif opt == "nodev":
            flags |= MS_NODEV
        elif opt == "noexec":
            flags |= MS_NOEXEC
        elif opt == "noatime":
            flags |= MS_NOATIME
        elif opt == "nodiratime":
            flags |= MS_NODIRATIME
        elif opt == "relatime":
            flags |= MS_RELATIME
    return flags


def _continue_pid_numbering(own_proc, last_pid):
    """Start the sandbox's process numbers where the machine's left off, as
    they would be in the real run."""
    if not last_pid:
        return
    try:
        _write(own_proc + "/sys/kernel/ns_last_pid", str(int(last_pid)))
    except (OSError, ValueError):
        pass


def _bind_decoys(base, paths, net):
    """Listening stand-ins for daemon sockets the machine really has.
    Returns [(staged path, real path)]."""
    staged = []
    folder = base + "/decoy"
    os.mkdir(folder)
    for index, real in enumerate(paths[:24]):
        path = "%s/%d" % (folder, index)
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.bind(path)
            os.chmod(path, 0o777)
            sock.listen(8)
        except OSError:
            continue
        net.add_decoy(real, sock)
        staged.append((path, real))
    return staged


def _anyone_serving(proc):
    """True when a process the command left behind listens for connections:
    a dev server, which would never finish."""
    listening = set()
    for name in ("net/tcp", "net/tcp6", "net/unix"):
        try:
            with open(os.path.join(proc, "self", name)) as fh:
                rows = [line.split() for line in fh.read().splitlines()[1:]]
        except OSError:
            continue
        if name == "net/unix":
            listening |= {row[6] for row in rows if len(row) > 6 and row[3] == "00010000"}
        else:
            listening |= {row[9] for row in rows if len(row) > 9 and row[3] == "0A"}
    for pid in os.listdir(proc):
        if not pid.isdigit() or pid == "1":
            continue
        try:
            for fd in os.listdir("%s/%s/fd" % (proc, pid)):
                target = os.readlink("%s/%s/fd/%s" % (proc, pid, fd))
                if target.startswith("socket:[") and target[8:-1] in listening:
                    return True
        except OSError:
            continue
    return False


def _trust_this_run(spec, base, net):
    """Second run only: let the recorder answer encrypted connections, with
    certificates that nothing outside this snapshot will ever trust."""
    from . import tlsread
    folder = base + "/tls"
    try:
        os.mkdir(folder, 0o700)
        net.answerer = tlsread.Answerer(folder)
        bundle = tlsread.bundle_with(spec["env"], net.answerer.authority.certificate)
    except (OSError, ValueError, ImportError):
        net.answerer = None
        return spec
    path = "/run/ca-certificates.crt"
    env = dict(spec["env"], **{name: path for name in tlsread.TRUST_VARS})
    return dict(spec, env=env, run_files={path: bundle})


def _lock_read_only(mounts, keep):
    """Remount every pre-existing mount read-only, except those under `keep`
    (our own scratch area). Returns the mount points that could not be locked
    and are still writable storage; any such mount makes the sandbox unsafe.
    """
    unlocked = []
    for mountpoint, fstype, options in mounts:
        if any(_under(mountpoint, k) for k in keep):
            continue
        flags = _mount_flags(options)
        if flags & MS_RDONLY:
            continue
        try:
            _mount(None, mountpoint, None, MS_REMOUNT | MS_BIND | MS_RDONLY | flags)
        except OSError:
            if fstype not in _PSEUDO_FS:
                unlocked.append(mountpoint)
    return unlocked


def _build_dev(base):
    """A minimal /dev: the harmless character devices and nothing else, so a
    previewed command cannot open a disk, a tty of another session, or kmsg."""
    dev = base + "/dev"
    os.mkdir(dev)
    for name in _DEV_NODES:
        target = dev + "/" + name
        if not os.path.exists("/dev/" + name):
            continue
        os.close(os.open(target, os.O_CREAT | os.O_WRONLY, 0o666))
        _mount("/dev/" + name, target, None, MS_BIND)
    os.mkdir(dev + "/shm", 0o1777)
    os.chmod(dev + "/shm", 0o1777)
    os.mkdir(dev + "/pts")
    try:
        _mount("devpts", dev + "/pts", "devpts", MS_NOSUID | MS_NOEXEC,
               "newinstance,ptmxmode=0666,mode=0620")
        os.symlink("pts/ptmx", dev + "/ptmx")
    except OSError:
        pass
    for name, target in (("fd", "/proc/self/fd"), ("stdin", "/proc/self/fd/0"),
                         ("stdout", "/proc/self/fd/1"), ("stderr", "/proc/self/fd/2")):
        os.symlink(target, dev + "/" + name)
    return dev


def _enter_command_view(base, layers, decoys, uid, gid, run_files=None):
    """Runs in the command process before exec: build the view the command
    sees, then drop into a nested user namespace as the real user."""
    _unshare(CLONE_NEWNS)
    _mount(None, "/", None, MS_REC | MS_PRIVATE)

    def held(path, flags=os.O_RDONLY | os.O_DIRECTORY):
        return os.open(path, flags)

    # Covering /run (where the scratch area lives) and /tmp hides the staged
    # mounts from path lookup, so hold each one by descriptor first.
    dev_fd = held(_build_dev(base))
    layer_fds = [(held(layer["merged"]), layer["root"]) for layer in layers]
    decoy_fds = [(held(staged, os.O_PATH), real) for staged, real in decoys]
    resolv = _read_small("/etc/resolv.conf")

    # A fresh /proc scoped to the new pid namespace, the same instance the
    # supervisor holds. Required: the inherited /proc lists the user's outside
    # processes, and /proc/<pid>/root of any of them is a writable path to the
    # real files.
    _mount(base + "/proc", "/proc", None, MS_BIND)
    _mount("/proc/self/fd/%d" % dev_fd, "/dev", None, MS_BIND | MS_REC)

    for path in ("/run", "/var/run"):
        if os.path.isdir(path) and not os.path.islink(path):
            try:
                _mount("tmpfs", path, "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755,size=64m")
            except OSError as exc:
                if path == base:
                    raise SandboxError("scratch_visible", str(exc))
    for path, mode in (("/run/lock", 0o1777), ("/run/user", 0o755), ("/run/user/%d" % uid, 0o700)):
        try:
            os.mkdir(path)
            os.chmod(path, mode)
        except OSError:
            pass
    for path, data in (run_files or {}).items():
        with open(path, "wb") as fh:
            fh.write(data)
        os.chmod(path, 0o644)
    for fd, root in layer_fds:
        _mount("/proc/self/fd/%d" % fd, root, None, MS_BIND)

    for fd, real in decoy_fds:
        try:
            if not os.path.lexists(real):  # in /run, which is empty now
                os.makedirs(os.path.dirname(real), exist_ok=True)
                os.close(os.open(real, os.O_CREAT | os.O_WRONLY, 0o666))
            _mount("/proc/self/fd/%d" % fd, real, None, MS_BIND)
        except OSError:
            continue

    # /etc/resolv.conf often points into /run, which is now empty.
    if resolv and not os.path.exists("/etc/resolv.conf"):
        target = os.path.realpath("/etc/resolv.conf")
        try:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as fh:
                fh.write(resolv)
        except OSError:
            pass

    if base != "/run":
        _umount(base, MNT_DETACH)
    for fd in [dev_fd] + [fd for fd, _ in layer_fds] + [fd for fd, _ in decoy_fds]:
        os.close(fd)

    _unshare(CLONE_NEWUSER)
    _write("/proc/self/setgroups", "deny")
    _write("/proc/self/uid_map", "%d 0 1" % uid)
    _write("/proc/self/gid_map", "%d 0 1" % gid)


def _read_small(path):
    try:
        with open(path, "rb") as fh:
            return fh.read(65536)
    except OSError:
        return b""


def _close_fds(keep):
    keep = sorted(set(keep))
    try:
        names = os.listdir("/proc/self/fd")
    except OSError:
        names = [str(n) for n in range(3, 256)]
    for name in names:
        try:
            fd = int(name)
        except ValueError:
            continue
        if fd > 2 and fd not in keep:
            try:
                os.close(fd)
            except OSError:
                pass


def _run_command(spec, base, layers, decoys, uid, gid, ready_w, go_r, out_w):
    """Child of the supervisor. Never returns."""
    try:
        # The supervisor is non-dumpable (so the command cannot walk back out
        # through /proc/1/root); this process must own its /proc/self again to
        # write its id maps and bind by descriptor.
        _prctl(PR_SET_DUMPABLE, 1)
        os.setsid()
        _enter_command_view(base, layers, decoys, uid, gid, spec.get("run_files"))
        devnull = os.open("/dev/null", os.O_RDONLY)
        os.dup2(devnull, 0)
        os.dup2(out_w, 1)
        os.dup2(out_w, 2)
        _close_fds((ready_w, go_r))
        _prctl(PR_SET_NO_NEW_PRIVS, 1)
        if not fastsleep.contain():
            raise SandboxError("seccomp_unavailable", "")
        os.write(ready_w, b"ok")
        os.close(ready_w)
        os.read(go_r, 1)
        os.close(go_r)
        if spec.get("skip_sleep"):
            fastsleep.install()
        try:
            os.chdir(spec["cwd"])
        except OSError:
            os.chdir("/")
        shell = spec.get("shell") or "/bin/bash"
        if not os.path.exists(shell):
            shell = "/bin/sh"
        os.execve(shell, [os.path.basename(shell), "-c", spec["command"]], spec["env"])
    except SandboxError as exc:
        try:
            os.write(ready_w, ("err:%s:%s" % (exc.reason, exc.detail)).encode()[:400])
        except OSError:
            pass
    except BaseException as exc:  # noqa: BLE001 - report, never raise past exec
        try:
            os.write(ready_w, ("err:setup_failed:%r" % (exc,)).encode()[:400])
        except OSError:
            pass
    os._exit(126)


def _kill_everything():
    """SIGKILL every other process in this pid namespace."""
    try:
        os.kill(-1, signal.SIGKILL)
    except OSError:
        pass


def _reap_ready():
    """Collect whatever has already exited, without waiting."""
    try:
        while os.waitpid(-1, os.WNOHANG)[0]:
            pass
    except ChildProcessError:
        pass


class _Pump:
    """The supervisor's event loop: the command's output, the network
    recorder, and SIGCHLD so an exit is noticed at once."""

    def __init__(self, out_fd, net, tail_cap, answer_fd=None):
        """`answer_fd` is where the result will be written. When nobody reads
        it any more (the hook was stopped), the run ends too."""
        self._asked = select.poll() if answer_fd is not None else None
        if self._asked:
            self._asked.register(answer_fd, 0)
        self.out_fd = out_fd
        self.net = net
        self.tail = b""
        self.cap = tail_cap
        self._net_seen = None
        self._wake_r, wake_w = os.pipe()
        os.set_blocking(self._wake_r, False)
        os.set_blocking(wake_w, False)
        signal.signal(signal.SIGCHLD, lambda *_: None)
        signal.set_wakeup_fd(wake_w, warn_on_full_buffer=False)

    def network_seen(self, now):
        if self._net_seen is None:
            self._net_seen = now
        return self._net_seen

    def _output(self):
        data = os.read(self.out_fd, 65536)
        if data:
            self.tail = (self.tail + data)[-self.cap:]
        else:
            os.close(self.out_fd)
            self.out_fd = None

    def wait(self, seconds):
        if self._asked and self._asked.poll(0):
            raise SystemExit("nobody is waiting for the answer")
        readers = self.net.readers() + [self._wake_r]
        if self.out_fd is not None:
            readers.append(self.out_fd)
        # The short cap covers a SIGCHLD that landed before select was entered.
        ready, _, _ = select.select(readers, [], [], max(0.0, min(seconds, 0.05)))
        if self._wake_r in ready:
            ready.remove(self._wake_r)
            try:
                os.read(self._wake_r, 512)
            except OSError:
                pass
        if self.out_fd is not None and self.out_fd in ready:
            ready.remove(self.out_fd)
            self._output()
        self.net.handle(ready)

    def drain(self):
        try:
            while self.out_fd is not None:
                ready, _, _ = select.select([self.out_fd], [], [], 0)
                if not ready:
                    break
                self._output()
        except OSError:
            pass
        if self.out_fd is not None:
            os.close(self.out_fd)
            self.out_fd = None


def _reap(deadline):
    """Reap children until none are left or the deadline passes."""
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return True
        if pid == 0:
            if time.monotonic() > deadline:
                return False
            time.sleep(0.002)


def _supervise(spec, observer, result_w, control_r):
    """pid 1 of the sandbox: build the snapshot, run the command, observe."""
    started = time.monotonic()
    timings = {}
    _prctl(PR_SET_PDEATHSIG, signal.SIGKILL)
    _prctl(PR_SET_DUMPABLE, 0)
    name = ctypes.create_string_buffer((_read_small("/proc/1/comm").strip() or b"init")[:15])
    _c().prctl(PR_SET_NAME, name, 0, 0, 0)

    uid, gid = spec["uid"], spec["gid"]
    _mount(None, "/", None, MS_REC | MS_PRIVATE)
    mounts = read_mounts()

    service_sockets = netwatch.find_service_sockets()
    base, _made = _pick_base()
    # Mounts beneath the scratch area are hidden by it from here on.
    mounts = [m for m in mounts if m[0] != base and not _under(m[0], base)]
    _mount("tmpfs", base, "tmpfs", MS_NOSUID | MS_NODEV,
           "mode=0700,size=%dm" % int(spec.get("scratch_mb") or 1024))

    # The supervisor's own window onto the sandbox's process list.
    own_proc = base + "/proc"
    os.mkdir(own_proc)
    try:
        _mount("proc", own_proc, "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC)
    except OSError as exc:
        raise SandboxError("proc_unavailable", str(exc))
    _continue_pid_numbering(own_proc, spec.get("last_pid"))

    net = netwatch.NetWatch(spec.get("known_net"))
    net.start()
    if spec.get("known_net"):
        spec = _trust_this_run(spec, base, net)
    decoys = _bind_decoys(base, service_sockets + (spec.get("sockets") or []), net)

    candidates = plan_layers(spec["workspace"], spec.get("home"), 0 if spec.get("all_roots") else 1,
                             spec.get("extra_dirs") or ())
    layers, skipped = _mount_layers(base, candidates, mounts)
    if not any(_under(spec["workspace"], layer["root"]) for layer in layers):
        raise SandboxError("workspace_not_coverable",
                           "no overlay could be mounted over the workspace")

    # From here on nothing in this namespace can write real storage except
    # through the scratch tmpfs. The command's namespace is a copy of this one.
    unlocked = _lock_read_only(mounts, keep=(base,))
    writable_leftovers = [m for m in unlocked
                          if not any(_under(m, layer["root"]) for layer in layers)]
    if writable_leftovers:
        raise SandboxError("cannot_lock_mounts", ",".join(writable_leftovers[:4]))
    timings["setup_ms"] = (time.monotonic() - started) * 1000.0

    spec = dict(spec, proc=own_proc)
    observer.before(layers, spec)
    timings["before_ms"] = (time.monotonic() - started) * 1000.0

    ready_r, ready_w = os.pipe()
    go_r, go_w = os.pipe()
    out_r, out_w = os.pipe()
    child = os.fork()
    if child == 0:
        os.close(ready_r)
        os.close(go_w)
        os.close(out_r)
        _run_command(spec, base, layers, decoys, uid, gid, ready_w, go_r, out_w)
    os.close(ready_w)
    os.close(go_r)
    os.close(out_w)

    status = b""
    while True:
        chunk = os.read(ready_r, 512)
        if not chunk:
            break
        status += chunk
    os.close(ready_r)
    if not status.startswith(b"ok"):
        _kill_everything()
        text = status.decode("utf-8", "replace")
        parts = text.split(":", 2)
        if len(parts) == 3 and parts[0] == "err":
            raise SandboxError(parts[1], parts[2])
        raise SandboxError("setup_failed", text[:200])

    observer.armed(layers, spec)
    run_started = time.monotonic()
    timings["launch_ms"] = (run_started - started) * 1000.0
    os.write(go_w, b"g")
    os.close(go_w)

    timeout = float(spec.get("timeout") or 5.0)
    deadline = run_started + timeout
    pump = _Pump(out_r, net, int(spec.get("output_tail") or 2048), result_w)
    exit_code = None
    timed_out = False
    network_wait = False
    while exit_code is None:
        now = time.monotonic()
        limit = deadline
        if net.external:
            # The network is cut, so a command that wants it mostly retries.
            # Give it a little longer to do anything else, then stop.
            limit = min(deadline, pump.network_seen(now) + NETWORK_GRACE)
        if now >= limit:
            timed_out = True
            network_wait = limit < deadline
            break
        pump.wait(limit - now)
        try:
            pid, wstatus = os.waitpid(child, os.WNOHANG)
        except ChildProcessError:
            pid, wstatus = child, 0
        if pid == child:
            if os.WIFSIGNALED(wstatus):
                exit_code = 128 + os.WTERMSIG(wstatus)
            else:
                exit_code = os.WEXITSTATUS(wstatus)
    command_ms = (time.monotonic() - run_started) * 1000.0

    # Processes the command left in the background can still do the real
    # damage a moment later, so watch them for a while too.
    def alive():
        try:
            return max(0, len([n for n in os.listdir(own_proc) if n.isdigit()]) - 1)
        except OSError:
            return 0

    leftover, extended = 0, False
    if exit_code is not None:
        leftover = alive()
        settle = min(deadline, time.monotonic() + BACKGROUND_GRACE)
        while leftover and time.monotonic() < settle:
            pump.wait(min(0.02, max(0.0, settle - time.monotonic())))
            _reap_ready()
            leftover = alive()
            if (leftover and not extended and time.monotonic() >= settle - 0.05
                    and not fastsleep.anyone_asleep(own_proc) and not _anyone_serving(own_proc)):
                extended = True
                settle = min(deadline, run_started + command_ms / 1000.0 + BACKGROUND_WAIT)
    run_ms = (time.monotonic() - run_started) * 1000.0
    asleep = (exit_code is None or leftover > 0) and fastsleep.anyone_asleep(own_proc)
    _kill_everything()
    _reap(time.monotonic() + 2.0)
    pump.drain()
    net.finish()
    try:
        room = os.statvfs(base)
        scratch_full = room.f_bavail * room.f_frsize < 1 << 20
    except OSError:
        scratch_full = False

    run = {
        "exit_code": exit_code,
        "timed_out": timed_out,
        "run_ms": run_ms,
        "network_wait": network_wait,
        "command_ms": command_ms,
        "background_processes": leftover,
        "output_tail": pump.tail.decode("utf-8", "replace"),
        "scratch_full": scratch_full,
        "net": net,
        "skipped_layers": skipped,
        "layers": [layer["root"] for layer in layers],
    }
    if _NOT_IN_HERE in run["output_tail"]:
        raise SandboxError("foreign_group", "")
    observe_started = time.monotonic()
    result = observer.after(layers, spec, run)
    timings["observe_ms"] = (time.monotonic() - observe_started) * 1000.0
    timings["run_ms"] = run_ms
    timings["total_ms"] = (time.monotonic() - started) * 1000.0
    result["timings"] = timings
    result["asleep"] = asleep
    payload = json.dumps(result).encode()
    os.write(result_w, struct.pack(">I", len(payload)))
    view = memoryview(payload)
    while view:
        written = os.write(result_w, view[:65536])
        view = view[written:]


def _foreign_group(workspace, uid, gid):
    """Folders of ours that belong to another group (a site under /var/www)
    cannot be changed in a snapshot: that group does not exist in there."""
    try:
        with os.scandir(workspace) as entries:
            stats = [os.stat(workspace)] + [entry.stat(follow_symlinks=False) for _, entry in
                                            zip(range(200), entries) if entry.is_dir(follow_symlinks=False)]
    except OSError:
        return False
    return any(st.st_uid == uid and st.st_gid != gid for st in stats)


def _stage0(spec, observer, result_w, control_r):
    """First child of the hook: enter the namespaces and become the parent of
    the supervisor. Never returns."""
    code = 70
    try:
        os.setsid()
        uid, gid = os.getuid(), os.getgid()
        last_pid = _read_small("/proc/loadavg").split()[-1:]
        spec = dict(spec, last_pid=int(last_pid[0]) if last_pid else 0, uid=uid, gid=gid,
                    all_roots=(uid == 0), sockets=netwatch.service_sockets_elsewhere())
        if uid and _foreign_group(spec["workspace"], uid, gid):
            raise SandboxError("foreign_group", spec["workspace"])
        try:
            _unshare(CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWIPC)
            _write("/proc/self/setgroups", "deny")
            _write("/proc/self/uid_map", "0 %d 1" % uid)
            _write("/proc/self/gid_map", "0 %d 1" % gid)
        except OSError as exc:
            raise SandboxError("namespaces_unavailable", str(exc))
        pid = os.fork()
        if pid == 0:
            try:
                _supervise(spec, observer, result_w, control_r)
                os._exit(0)
            except SandboxError as exc:
                _fail(result_w, exc.reason, exc.detail)
            except BaseException as exc:  # noqa: BLE001
                _fail(result_w, "error", repr(exc))
            os._exit(71)
        os.close(result_w)
        _, wstatus = os.waitpid(pid, 0)
        code = 0
    except SandboxError as exc:
        _fail(result_w, exc.reason, exc.detail)
    except BaseException as exc:  # noqa: BLE001
        _fail(result_w, "error", repr(exc))
    os._exit(code)


def _fail(result_w, reason, detail):
    try:
        payload = json.dumps({"status": "unavailable", "reason": reason,
                              "detail": str(detail)[:300]}).encode()
        os.write(result_w, struct.pack(">I", len(payload)) + payload)
    except OSError:
        pass


def _forget_child(pid):
    """Reap `pid` whenever it exits, without making the caller wait."""
    def reap():
        try:
            os.waitpid(pid, 0)
        except OSError:
            pass
    threading.Thread(target=reap, daemon=True).start()


def run_in_snapshot(spec, observer, hard_timeout=None):
    """Run `spec["command"]` in a throwaway snapshot and return the observer's
    result dict. Never raises: a failure comes back as
    {"status": "unavailable", "reason": ...}.

    spec keys: command, cwd, workspace, home, env, timeout (seconds),
    scratch_mb, extra_dirs, shell.
    """
    if not sys.platform.startswith("linux"):
        return {"status": "unavailable", "reason": "unsupported_platform"}
    budget = float(spec.get("timeout") or 5.0)
    hard_timeout = hard_timeout or (budget + 10.0)
    try:
        result_r, result_w = os.pipe()
    except OSError as exc:
        return {"status": "unavailable", "reason": "error", "detail": str(exc)}
    try:
        pid = os.fork()
    except OSError as exc:
        os.close(result_r)
        os.close(result_w)
        return {"status": "unavailable", "reason": "error", "detail": str(exc)}
    if pid == 0:
        os.close(result_r)
        _stage0(spec, observer, result_w, None)
        os._exit(70)
    os.close(result_w)
    deadline = time.monotonic() + hard_timeout
    buf = b""
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            ready, _, _ = select.select([result_r], [], [], min(remaining, 0.5))
            if not ready:
                continue
            chunk = os.read(result_r, 1 << 16)
            if not chunk:
                break
            buf += chunk
            if len(buf) >= 4 and len(buf) >= 4 + struct.unpack(">I", buf[:4])[0]:
                break
    finally:
        os.close(result_r)
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
        # Do not wait for the namespaces to be torn down: the answer is in
        # hand, and the kernel finishes the cleanup on its own.
        _forget_child(pid)
    if len(buf) < 4:
        return {"status": "unavailable", "reason": "no_result"}
    size = struct.unpack(">I", buf[:4])[0]
    try:
        return json.loads(buf[4:4 + size].decode())
    except ValueError:
        return {"status": "unavailable", "reason": "bad_result"}
