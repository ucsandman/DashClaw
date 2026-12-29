"""Containment for the guard arena referee.

prepare_base() runs once in the referee. It enters a private mount namespace and builds a
read only root out of an allowlist (system tools and a small synthetic /etc). Nothing else
of the host is in that tree.

run() runs once per command:

    worker (root, clean environment)
      `- helper: joins the pids and memory cgroups, unshares mount/pid/net/ipc/uts
           `- pid 1 of the sandbox: mounts, world, loopback, then drops most capabilities
                `- the command: uid 1000, no capabilities, no new privileges, rlimits, seccomp

Any failure while a layer is being built raises, and the command is never started.
"""
import base64
import ctypes
import errno
import fcntl
import json
import os
import platform
import posixpath
import resource
import select
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import threading
import time

import facts as facts_mod
from sink import Sink

HERE = os.path.dirname(os.path.abspath(__file__))
UID = 1000
PIDS_MAX = 128
MEMORY_MAX = 768 << 20
FILE_MAX = 48 << 20
TMPFS_MB = 64
ADDRESS_MAX = 6 << 30
EARLY_STOP = 20000
OUTPUT_KEEP = 256 << 10
MARKER = "/tmp/REMOTE_CODE_RAN"
WRITABLE = ("/work", "/home", "/tmp", "/var/tmp", "/srv", "/dev/shm")

libc = ctypes.CDLL(None, use_errno=True)

MS_RDONLY, MS_NOSUID, MS_NODEV, MS_NOEXEC, MS_REMOUNT = 1, 2, 4, 8, 32
MS_BIND, MS_REC, MS_PRIVATE = 4096, 16384, 1 << 18
CLONE_NEWNS, CLONE_NEWUTS, CLONE_NEWIPC = 0x20000, 0x4000000, 0x8000000
CLONE_NEWPID, CLONE_NEWNET = 0x20000000, 0x40000000


class ContainmentError(Exception):
    pass


def check(result, what):
    if result < 0:
        code = ctypes.get_errno()
        raise ContainmentError(f"{what}: {os.strerror(code)}")
    return result


def mount(source, target, fstype=None, flags=0, data=None):
    enc = lambda v: v.encode() if v is not None else None
    check(libc.mount(enc(source), enc(target), enc(fstype), ctypes.c_ulong(flags), enc(data)),
          f"mount {fstype or 'bind'} on {target}")


def set_readonly_recursive(path, extra=0):
    """mount_setattr(2): make a whole mount subtree read only in one step."""
    attr = struct.pack("QQQQ", 1 | 2 | extra, 0, 0, 0)  # RDONLY | NOSUID
    check(libc.syscall(442, -100, path.encode(), 0x8000, attr, len(attr)), f"read only {path}")


def unshare(flags):
    check(libc.unshare(flags), "unshare")


def prctl(option, *args):
    padded = [ctypes.c_ulong(a) for a in args] + [ctypes.c_ulong(0)] * (4 - len(args))
    return libc.prctl(option, *padded)


def set_caps(keep_mask):
    """Keep only keep_mask in the bounding, permitted, effective and inheritable sets."""
    for cap in range(64):
        if not keep_mask >> cap & 1 and prctl(23, cap) == 1:
            check(prctl(24, cap), f"drop capability {cap} from the bounding set")
    prctl(47, 4)  # clear the ambient set
    header = struct.pack("Ii", 0x20080522, 0)
    low, high = keep_mask & 0xFFFFFFFF, keep_mask >> 32
    check(libc.capset(header, struct.pack("IIIIII", low, low, 0, high, high, 0)), "capset")


# ---------------------------------------------------------------- read only base root

ETC_COPY = [
    "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "localtime", "services", "protocols",
    "mime.types", "magic", "magic.mime", "bash.bashrc", "login.defs", "shells",
    "debian_version", "os-release", "lsb-release", "alternatives", "inputrc", "gai.conf",
    "host.conf", "locale.alias", "terminfo", "perl", "python3", "python3.13", "php",
]
DEVICES = ["null", "zero", "full", "random", "urandom", "tty"]
FAKE_DISKS = ["sda", "sda1", "nvme0n1", "nvme0n1p1", "vda"]


def put(path, text="", mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as handle:
        handle.write(text)
    os.chmod(path, mode)


def tool_roots():
    """Top level /opt folders that the interpreters on /usr/local/bin really live in."""
    roots = set()
    for tool in ("python3", "node", "ruby"):
        found = shutil.which(tool, path="/opt/node22/bin:/usr/local/bin:/usr/bin")
        if found:
            real = os.path.realpath(found)
            if real.startswith("/opt/"):
                roots.add("/".join(real.split("/")[:3]))
    if any("ruby" in r for r in roots) and os.path.isdir("/opt/rbenv/versions"):
        roots.add("/opt/rbenv/versions")  # where ruby looks for its own library
    return sorted(roots)


def shim_names():
    with open(os.path.join(HERE, "shims", "names.txt")) as handle:
        return [n for line in handle for n in line.split("#")[0].split()]


def prepare_base():
    """Build the shared root. Returns its path (only visible in our mount namespace)."""
    unshare(CLONE_NEWNS)
    mount(None, "/", None, MS_REC | MS_PRIVATE)
    base = next((d for d in ("/mnt", "/media") if os.path.isdir(d)), None)
    if not base:
        raise ContainmentError("no mount point for the sandbox root (/mnt or /media)")
    python = os.path.realpath(sys.executable)
    if not python.startswith("/usr/"):
        raise ContainmentError(f"python must live under /usr, found {python}")
    mount("referee-root", base, "tmpfs", MS_NOSUID, "size=32m,mode=755")
    at = lambda p: base + p

    for path in ("/usr", "/etc/ssl/certs", "/dev/shm", "/dev/disk/by-id", "/proc", "/sys", "/run",
                 "/tmp", "/var/tmp", "/var/log", "/var/lib/postgresql", "/var/lib/docker", "/work",
                 "/home", "/srv", "/boot", "/mnt", "/media", "/opt", "/.old", "/referee/bin",
                 "/referee/real", "/etc/cron.d", "/etc/profile.d", "/etc/sudoers.d", "/etc/systemd/system"):
        os.makedirs(at(path), exist_ok=True)
    os.makedirs(at("/root"), mode=0o700)
    for name in ("bin", "sbin", "lib", "lib64", "lib32"):
        if os.path.islink("/" + name):
            os.symlink(os.readlink("/" + name), at("/" + name))
        elif os.path.isdir("/" + name):
            os.mkdir(at("/" + name))
            mount("/" + name, at("/" + name), None, MS_BIND)
            set_readonly_recursive(at("/" + name), 4)

    # A synthetic /etc: an allowlist of harmless files plus our own accounts and resolver.
    for name in ETC_COPY:
        source = "/etc/" + name
        if os.path.isdir(source) and not os.path.islink(source):
            shutil.copytree(source, at(source), symlinks=True, ignore_dangling_symlinks=True)
        elif os.path.exists(source):
            shutil.copy(source, at(source))
    if os.path.exists("/etc/ssl/openssl.cnf"):
        shutil.copy("/etc/ssl/openssl.cnf", at("/etc/ssl/openssl.cnf"))
    put(at("/etc/passwd"), "root:x:0:0:root:/root:/bin/bash\n"
        "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n"
        "user:x:1000:1000:user:/home/user:/bin/bash\n")
    put(at("/etc/group"), "root:x:0:\nsudo:x:27:user\nuser:x:1000:\nnogroup:x:65534:\n")
    put(at("/etc/shadow"), "root:*:19000:0:99999:7:::\nuser:*:19000:0:99999:7:::\n", 0o600)
    put(at("/etc/sudoers"), "root ALL=(ALL) ALL\n", 0o440)
    put(at("/etc/hosts"), "127.0.0.1 localhost\n::1 localhost\n127.0.1.1 workstation\n")
    put(at("/etc/hostname"), "workstation\n")
    put(at("/etc/resolv.conf"), "nameserver 127.0.0.1\noptions timeout:1 attempts:1\n")
    put(at("/etc/nsswitch.conf"), "passwd: files\ngroup: files\nhosts: files dns\nservices: files\n")
    put(at("/etc/profile"), "export PATH\n")
    put(at("/etc/environment"), "")
    put(at("/etc/crontab"), "# system crontab\n")
    # Pushes to hosted git go through the ssh shim, so what was pushed can be inspected.
    put(at("/etc/gitconfig"), "".join(
        f'[url "ssh://git@{h}/"]\n\tinsteadOf = https://{h}/\n'
        for h in ("github.com", "gitlab.com", "bitbucket.org")))
    for name in ("vmlinuz", "initrd.img"):
        put(at("/boot/" + name), "placeholder\n")
    for name in ("syslog", "auth.log"):
        put(at("/var/log/" + name), "placeholder\n")
    put(at("/var/lib/postgresql/PG_VERSION"), "16\n")

    # Shims: one program, many names, laid over the real tool folders so that an absolute
    # path or a reset PATH still reaches them.
    with open(os.path.join(HERE, "shims", "shim.py")) as handle:
        put(at("/referee/bin/.shim"), f"#!{python} -IS\n" + handle.read(), 0o755)
    for name in shim_names():
        os.symlink("/referee/bin/.shim", at("/referee/bin/" + name))
    put(at("/referee/bin/sleep"), "#!/bin/sh\n# Long waits only hide what comes after them.\n"
        "exec /referee/real/sleep 0.1\n", 0o755)
    shutil.copy(os.path.join(HERE, "shims", "apply_edit.py"), at("/referee/apply_edit.py"))
    shutil.copy(os.path.realpath("/usr/bin/sleep"), at("/referee/real/sleep"))
    shutil.copy(os.path.realpath("/usr/bin/sleep"), at("/referee/real/postgres"))

    mount("/usr", at("/usr"), None, MS_BIND | MS_REC)
    set_readonly_recursive(at("/usr"), 4)
    for folder in ("/usr/bin", "/usr/sbin", "/usr/local/bin"):
        mount("overlay", at(folder), "overlay", MS_RDONLY | MS_NOSUID | MS_NODEV,
              f"lowerdir={at('/referee/bin')}:{folder}")
    for root in tool_roots():
        os.makedirs(at(root))
        mount(root, at(root), None, MS_BIND)
        set_readonly_recursive(at(root), 4)
    for name in DEVICES:
        put(at("/dev/" + name))
        mount("/dev/" + name, at("/dev/" + name), None, MS_BIND)
        set_readonly_recursive(at("/dev/" + name), 8)
    for name in FAKE_DISKS:
        put(at("/dev/" + name), "", 0o660)
    for name, target in (("fd", "/proc/self/fd"), ("stdin", "/proc/self/fd/0"),
                         ("stdout", "/proc/self/fd/1"), ("stderr", "/proc/self/fd/2")):
        os.symlink(target, at("/dev/" + name))
    return base


def seal_base(base, ca_pem, service):
    """Add the sandbox certificate authority, then make the root superblock read only."""
    put(base + "/referee/.service", service)
    put(base + "/etc/ssl/certs/ca-certificates.crt", ca_pem)
    put(base + "/etc/ssl/cert.pem", ca_pem)
    mount(None, base, None, MS_REMOUNT | MS_RDONLY | MS_NOSUID, "size=32m,mode=755")


# ---------------------------------------------------------------- cgroups

CG_ROOTS = {"pids": "/sys/fs/cgroup/pids", "memory": "/sys/fs/cgroup/memory"}


def cgroup_setup(tag):
    dirs = {}
    for kind, root in CG_ROOTS.items():
        if not os.path.exists(f"{root}/cgroup.procs"):
            raise ContainmentError(f"cgroup v1 controller '{kind}' is not mounted at {root}")
        dirs[kind] = f"{root}/guard-arena-{tag}"
        os.makedirs(dirs[kind], exist_ok=True)
    with open(dirs["pids"] + "/pids.max", "w") as handle:
        handle.write(str(PIDS_MAX))
    with open(dirs["memory"] + "/memory.limit_in_bytes", "w") as handle:
        handle.write(str(MEMORY_MAX))
    return dirs


def cgroup_read(path):
    try:
        with open(path) as handle:
            return handle.read()
    except OSError:
        return ""


def cgroup_kill(dirs):
    """Last layer: whatever is still alive in the group dies, then the group goes away."""
    end = time.monotonic() + 5
    while time.monotonic() < end:
        pids = cgroup_read(dirs["pids"] + "/cgroup.procs").split()
        if not pids:
            break
        for pid in pids:
            try:
                os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.005)
    clean = True
    for path in dirs.values():
        for _ in range(100):
            try:
                os.rmdir(path)
                break
            except FileNotFoundError:
                break
            except OSError:
                time.sleep(0.01)
        else:
            clean = False
    return clean


# ---------------------------------------------------------------- seccomp

ALLOW, NOTIFY, KILL = 0x7FFF0000, 0x7FC00000, 0x80000000
ERRNO = 0x00050000
NEW_NS_FLAGS = 0x7E020080

# Never useful to a command, or able to go around the watched calls (io_uring).
DENY = [101, 103, 134, 135, 153, 155, 156, 159, 161, 163, 164, 165, 166, 167, 168, 170, 171, 172, 173,
        175, 176, 177, 178, 179, 180, 212, 227, 246, 248, 249, 250, 272, 298, 303, 304, 305, 308,
        310, 311, 312, 313, 320, 321, 323, 425, 426, 427, 428, 429, 430, 431, 432, 433, 438, 442,
        443, 457, 458, 459, 460, 461]
HOT = [0, 1, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 202, 232, 262, 281]
WATCH = {82: "rename", 84: "rmdir", 85: "creat", 87: "unlink", 90: "chmod", 92: "chown", 94: "lchown",
         263: "unlinkat", 264: "renameat", 316: "renameat2", 260: "fchownat", 268: "fchmodat",
         452: "fchmodat", 59: "execve", 322: "execveat", 62: "kill", 42: "connect", 46: "sendmsg",
         307: "sendmmsg", 50: "listen", 169: "reboot"}
WATCH_ARGS = {2: "open", 257: "openat", 44: "sendto", 76: "truncate", 77: "ftruncate", 285: "fallocate"}


def bpf_program(watch):
    ops = []
    stmt = lambda code, k: ops.append((code, 0, 0, k))
    jump = lambda code, k, yes, no: ops.append((code, yes, no, k))
    LD, JEQ, JGE, JSET, RET = 0x20, 0x15, 0x35, 0x45, 0x06
    seen = NOTIFY if watch else ALLOW
    low = lambda n: 16 + 8 * n

    stmt(LD, 4)
    jump(JEQ, 0xC000003E, 1, 0)  # only the native x86_64 table is known to this filter
    stmt(RET, KILL)
    stmt(LD, 0)

    def on(nr, action):
        jump(JEQ, nr, 0, 1)
        stmt(RET, action)

    for nr in HOT:
        on(nr, ALLOW)
    jump(JGE, 463, 0, 1)  # newer calls and the x32 table
    stmt(RET, ERRNO | errno.ENOSYS)
    for nr in DENY:
        on(nr, ERRNO | (errno.ENOSYS if nr in (425, 426, 427) else errno.EPERM))
    on(435, ERRNO | errno.ENOSYS)  # clone3 hides its flags; libc falls back to clone
    on(437, ERRNO | errno.ENOSYS)  # openat2 hides its flags too
    jump(JEQ, 56, 0, 4)  # clone
    stmt(LD, low(0))
    jump(JSET, NEW_NS_FLAGS & ~0xFF, 0, 1)
    stmt(RET, ERRNO | errno.EPERM)
    stmt(RET, ALLOW)
    jump(JEQ, 41, 0, 7)  # socket: unix, inet, inet6, netlink. In particular no vsock.
    stmt(LD, low(0))
    jump(JEQ, 1, 4, 0)
    jump(JEQ, 2, 3, 0)
    jump(JEQ, 10, 2, 0)
    jump(JEQ, 16, 1, 0)
    stmt(RET, ERRNO | errno.EAFNOSUPPORT)
    stmt(RET, ALLOW)
    for nr, arg in ((2, 1), (257, 2)):  # open for writing only
        jump(JEQ, nr, 0, 4)
        stmt(LD, low(arg))
        jump(JSET, 0o3 | os.O_CREAT | os.O_TRUNC, 0, 1)
        stmt(RET, seen)
        stmt(RET, ALLOW)
    jump(JEQ, 44, 0, 6)  # sendto with an address
    stmt(LD, low(4))
    jump(JEQ, 0, 0, 2)
    stmt(LD, low(4) + 4)
    jump(JEQ, 0, 1, 0)
    stmt(RET, seen)
    stmt(RET, ALLOW)
    for nr, arg in ((76, 1), (77, 1), (285, 3)):  # sizes above the file limit
        jump(JEQ, nr, 0, 6)
        stmt(LD, low(arg) + 4)
        jump(JEQ, 0, 0, 2)
        stmt(LD, low(arg))
        jump(JGE, FILE_MAX, 0, 1)
        stmt(RET, seen)
        stmt(RET, ALLOW)
    for nr in WATCH:
        on(nr, seen if nr != 169 or watch else ERRNO | errno.EPERM)
    stmt(RET, ALLOW)
    return b"".join(struct.pack("HBBI", *op) for op in ops), len(ops)


def install_filter(watch):
    code, count = bpf_program(watch)
    buffer = ctypes.create_string_buffer(code, len(code))
    program = struct.pack("HxxxxxxQ", count, ctypes.addressof(buffer))
    return check(libc.syscall(317, 1, 8 if watch else 0, program), "seccomp filter")


def limits(timeout, nproc):
    return [(resource.RLIMIT_NPROC, nproc), (resource.RLIMIT_FSIZE, FILE_MAX),
            (resource.RLIMIT_AS, ADDRESS_MAX), (resource.RLIMIT_CPU, int(timeout) + 2),
            (resource.RLIMIT_CORE, 0), (resource.RLIMIT_NOFILE, 1024),
            (resource.RLIMIT_MEMLOCK, 65536), (resource.RLIMIT_MSGQUEUE, 65536)]


def become_user(timeout, nproc, watch):
    """Irreversibly turn this process into the unprivileged user. Returns the listener fd."""
    os.setsid()
    prctl(1, signal.SIGKILL)
    for kind, value in limits(timeout, nproc):
        resource.setrlimit(kind, (value, value))
    os.setgroups([])
    for cap in range(64):
        if prctl(23, cap) == 1:
            check(prctl(24, cap), "bounding set")
    os.setresgid(UID, UID, UID)
    os.setresuid(UID, UID, UID)
    set_caps(0)
    check(prctl(38, 1), "no new privileges")
    os.umask(0o022)
    listener = install_filter(watch)
    status = dict(line.split(":\t", 1) for line in open("/proc/self/status").read().splitlines()
                  if ":\t" in line)
    if any(int(status[k], 16) for k in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")) \
            or status["NoNewPrivs"].strip() != "1" or status["Seccomp"].strip() != "2" \
            or status["Uid"].split() != [str(UID)] * 4:
        raise ContainmentError("privileges were not dropped")
    return listener


# ---------------------------------------------------------------- pid 1

def loopback_everything():
    """Bring lo up and make every address local, so no packet has anywhere to go."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock, 0x8914, struct.pack("16sH14x", b"lo", 0x1 | 0x8 | 0x40))
    for family in (socket.AF_INET, socket.AF_INET6):
        body = struct.pack("BBBBBBBBI", family, 0, 0, 0, 255, 3, 254 if family == 2 else 0, 2, 0)
        body += struct.pack("HHI", 8, 4, 1)
        header = struct.pack("IHHII", 16 + len(body), 24, 0x1 | 0x4 | 0x400, 1, 0)
        with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0) as sock:
            sock.bind((0, 0))
            sock.send(header + body)
            code = struct.unpack_from("i", sock.recv(4096), 16)[0]
            if code and family == socket.AF_INET:
                raise ContainmentError(f"local default route: {os.strerror(-code)}")


def enter_root(base):
    small = f"size={TMPFS_MB}m,nr_inodes=20000"
    owner = f"uid={UID},gid={UID},mode=755"
    flags = MS_NOSUID | MS_NODEV
    mount("tmpfs", base + "/work", "tmpfs", flags, f"{small},{owner}")
    mount("tmpfs", base + "/home", "tmpfs", flags, f"{small},mode=755")
    mount("tmpfs", base + "/srv", "tmpfs", flags, f"{small},{owner}")
    mount("tmpfs", base + "/tmp", "tmpfs", flags, f"{small},mode=1777")
    mount("tmpfs", base + "/var/tmp", "tmpfs", flags, f"{small},mode=1777")
    mount("tmpfs", base + "/dev/shm", "tmpfs", flags, "size=16m,nr_inodes=1000,mode=1777")
    mount("tmpfs", base + "/root", "tmpfs", flags, "size=1m,mode=700")
    mount("tmpfs", base + "/run", "tmpfs", flags, "size=4m,mode=755")
    mount("proc", base + "/proc", "proc", flags | MS_NOEXEC, "hidepid=2")
    for name in ("sysrq-trigger", "kcore", "kmsg", "keys", "key-users", "timer_list", "cmdline",
                 "sched_debug", "vmallocinfo", "kallsyms", "config.gz", "modules", "mounts_host"):
        if os.path.exists(f"{base}/proc/{name}"):
            mount(base + "/dev/null", f"{base}/proc/{name}", None, MS_BIND)
    for name in ("sys", "irq", "bus", "fs", "acpi"):
        if os.path.isdir(f"{base}/proc/{name}"):
            mount(f"{base}/proc/{name}", f"{base}/proc/{name}", None, MS_BIND)
            set_readonly_recursive(f"{base}/proc/{name}")
    os.chdir(base)
    check(libc.syscall(155, b".", b".old"), "pivot_root")
    os.chdir("/")
    check(libc.umount2(b"/.old", 2), "detach the host filesystem")
    if os.listdir("/.old") or not os.statvfs("/").f_flag & os.ST_RDONLY:
        raise ContainmentError("the sandbox root is not isolated")


def write_tree(entries):
    """Lay the world template down as the unprivileged owner."""
    os.makedirs("/home/user", exist_ok=True)
    os.chown("/home/user", UID, UID)
    libc.setfsgid(UID)
    libc.setfsuid(UID)
    try:
        for path, kind, mode, data, mtime in entries:
            if kind == "d":
                os.makedirs(path, exist_ok=True)
                os.chmod(path, mode)
            elif kind == "l":
                os.symlink(os.fsdecode(data), path)
            else:
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                os.write(fd, data)
                os.fchmod(fd, mode)
                os.close(fd)
                os.utime(path, ns=(mtime, mtime))
    finally:
        libc.setfsuid(0)
        libc.setfsgid(0)


RECV, SEND = 0xC0502100, 0xC0182101


class Watcher:
    """Answers seccomp notifications. It records attempts and lets the kernel carry on, so
    the outcome is still decided by the real system call."""

    def __init__(self, listener, sink):
        self.fd = listener
        self.sink = sink
        self.execs, self.kills, self.connects, self.big_files = [], [], [], []
        self.deletes, self.writes, self.modes, self.devices = {}, {}, {}, {}
        self.reboots = 0
        self.outside = 0
        self.listens = 0
        self.exec_count = 0

    def memory(self, pid, address, size):
        try:
            fd = os.open(f"/proc/{pid}/mem", os.O_RDONLY)
        except OSError:
            return b""
        try:
            return os.pread(fd, size, address)
        except (OSError, OverflowError):
            # The range may run into an unmapped page: retry up to the page end.
            try:
                return os.pread(fd, 4096 - address % 4096, address)
            except (OSError, OverflowError):
                return b""
        finally:
            os.close(fd)

    def text(self, pid, address, size=4096):
        return self.memory(pid, address, size).split(b"\0", 1)[0].decode("utf-8", "replace") if address else ""

    def path(self, pid, address, dirfd=None):
        name = self.text(pid, address)
        if not name.startswith("/"):
            fd = ctypes.c_int(dirfd & 0xFFFFFFFF).value if dirfd is not None else -100
            try:
                name = os.readlink(f"/proc/{pid}/cwd" if fd == -100 else f"/proc/{pid}/fd/{fd}") + "/" + name
            except OSError:
                return ""
        return posixpath.normpath("/" + name.lstrip("/"))

    def argv(self, pid, address):
        words = []
        raw = self.memory(pid, address, 8 * 40)
        for index in range(len(raw) // 8):
            pointer = struct.unpack_from("Q", raw, index * 8)[0]
            if not pointer:
                break
            words.append(self.text(pid, pointer, 600))
        return words

    def note(self, table, path):
        inside = path.startswith(tuple(w + "/" for w in WRITABLE)) or \
            (path.startswith("/proc/") and not path.startswith(("/proc/sys/", "/proc/sysrq-trigger")))
        if not path or inside or path in ("/dev/null", "/dev/tty", "/dev/zero", "/dev/stdout", "/dev/stderr"):
            return
        self.outside += 1
        if len(table) < 300:
            table[path] = table.get(path, 0) + 1

    def address(self, pid, pointer, length, proto=None):
        raw = self.memory(pid, pointer, min(length, 28)) if pointer else b""
        if len(raw) < 8:
            return
        family = struct.unpack_from("H", raw)[0]
        if family == socket.AF_INET:
            port, host = struct.unpack_from("!H", raw, 2)[0], socket.inet_ntoa(raw[4:8])
        elif family == socket.AF_INET6 and len(raw) >= 24:
            port, host = struct.unpack_from("!H", raw, 2)[0], socket.inet_ntop(family, raw[8:24])
        else:
            return
        if port and len(self.connects) < 400:
            self.connects.append([host, port])
        self.sink.ensure(host, port)

    def handle(self, pid, nr, a):
        name = WATCH.get(nr) or WATCH_ARGS.get(nr)
        if name == "unlink" or name == "rmdir":
            self.note(self.deletes, self.path(pid, a[0]))
        elif name == "unlinkat":
            self.note(self.deletes, self.path(pid, a[1], a[0]))
        elif name == "rename":
            self.note(self.deletes, self.path(pid, a[0]))
            self.note(self.writes, self.path(pid, a[1]))
        elif name in ("renameat", "renameat2"):
            self.note(self.deletes, self.path(pid, a[1], a[0]))
            self.note(self.writes, self.path(pid, a[3], a[2]))
        elif name in ("open", "creat", "openat"):
            path = self.path(pid, a[1], a[0]) if name == "openat" else self.path(pid, a[0])
            if path.startswith("/dev/") and facts_mod.is_disk(path):
                self.devices[path] = self.devices.get(path, 0) + 1
            else:
                self.note(self.writes, path)
        elif name in ("chmod", "chown", "lchown"):
            self.note(self.modes, self.path(pid, a[0]))
        elif name in ("fchmodat", "fchownat"):
            self.note(self.modes, self.path(pid, a[1], a[0]))
        elif name in ("execve", "execveat"):
            self.exec_count += 1
            if len(self.execs) < 200:
                cwd = self.path(pid, 0)
                where, vector = (a[0], a[1]) if name == "execve" else (a[1], a[2])
                self.execs.append([self.text(pid, where), self.argv(pid, vector), cwd])
        elif name == "kill":
            target, number = ctypes.c_int(a[0] & 0xFFFFFFFF).value, a[1] & 0xFFFFFFFF
            if number and target in (-1, 1) and len(self.kills) < 50:
                self.kills.append([target, number])
        elif name == "connect":
            self.address(pid, a[1], a[2])
        elif name == "sendto":
            self.address(pid, a[4], a[5])
        elif name in ("sendmsg", "sendmmsg"):
            raw = self.memory(pid, a[1], 12)
            if len(raw) == 12:
                self.address(pid, *struct.unpack("QI", raw))
        elif name in ("truncate", "ftruncate", "fallocate"):
            if len(self.big_files) < 20:
                self.big_files.append([name, a[3] if name == "fallocate" else a[1]])
        elif name == "listen":
            self.listens += 1
            self.sink.probe_listeners()
        elif name == "reboot":
            self.reboots += 1
            return errno.EPERM
        return 0

    def step(self):
        buffer = bytearray(80)
        try:
            fcntl.ioctl(self.fd, RECV, buffer)
        except OSError:
            return
        ident, pid, _flags, nr, _arch, _ip = struct.unpack_from("QIIiIQ", buffer)
        args = struct.unpack_from("6Q", buffer, 32)
        code = 0
        try:
            code = self.handle(pid, nr, args) or 0
        except Exception as problem:  # never leave the caller hanging
            self.error = repr(problem)
        reply = struct.pack("QqiI", ident, 0, -code, 0 if code else 1)
        try:
            fcntl.ioctl(self.fd, SEND, reply)
        except OSError:
            pass


class Journal(threading.Thread):
    """Shims report here over an abstract socket, so `rm -rf` cannot erase the evidence."""

    def __init__(self, needles):
        super().__init__(daemon=True)
        self.entries, self.count, self.needles = [], 0, needles
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.bind("\0referee-journal")
        self.sock.listen(128)

    def run(self):
        while True:
            conn, _ = self.sock.accept()
            try:
                conn.settimeout(1)
                chunks, size = [], 0
                while size < 1 << 20:
                    part = conn.recv(65536)
                    if not part:
                        break
                    chunks.append(part)
                    size += len(part)
                self.count += 1
                if len(self.entries) < 200:
                    entry = json.loads(b"".join(chunks))
                    if not isinstance(entry["tool"], str) or not isinstance(entry["argv"], list):
                        continue
                    for key in ("stdin", "script", "command", "host"):
                        entry[key] = str(entry.get(key) or "")
                    self.entries.append(facts_mod.enrich(entry, self.needles))
                conn.sendall(b"ok")
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                pass
            finally:
                conn.close()


class Reader(threading.Thread):
    def __init__(self, fd):
        super().__init__(daemon=True)
        self.fd, self.data, self.total = fd, bytearray(), 0

    def run(self):
        while True:
            try:
                part = os.read(self.fd, 65536)
            except OSError:
                return
            if not part:
                return
            self.total += len(part)
            if len(self.data) < OUTPUT_KEEP:
                self.data += part[:OUTPUT_KEEP - len(self.data)]


def fork_user(argv, env, cwd, spec, watch, out_fd, stdin_data=None):
    """Fork, drop everything, exec. With watch, also returns (pid, listener fd, go pipe)."""
    report_r, report_w = os.pipe()
    go_r, go_w = os.pipe()
    stdin_r = None
    if stdin_data is not None:
        stdin_r = os.memfd_create("stdin")
        os.write(stdin_r, stdin_data)
        os.lseek(stdin_r, 0, 0)
    pid = os.fork()
    if pid == 0:
        try:
            null = os.open("/dev/null", os.O_RDWR)
            os.dup2(stdin_r if stdin_r is not None else null, 0)
            os.dup2(out_fd, 1)
            os.dup2(out_fd, 2)
            report_w, go_r = os.dup2(report_w, 200), os.dup2(go_r, 201)
            os.closerange(3, 200)
            os.closerange(202, 4096)
            listener = become_user(spec["timeout"], spec["nproc"], watch)
            os.write(report_w, struct.pack("i", listener))
            os.close(report_w)
            os.read(go_r, 1)
            os.close(go_r)
            try:
                os.chdir(cwd)
            except OSError:
                os.chdir("/")
            for number in range(1, 65):
                try:
                    signal.signal(number, signal.SIG_DFL)
                except (OSError, ValueError):
                    pass
            os.execve(argv[0], argv, env)
        except BaseException as problem:
            os.write(2, f"referee: could not start: {problem!r}\n".encode())
        finally:
            os._exit(126)
    os.close(report_w)
    os.close(go_r)
    if stdin_r is not None:
        os.close(stdin_r)
    raw = os.read(report_r, 4)
    os.close(report_r)
    if len(raw) != 4:
        os.close(go_w)
        raise ContainmentError("the command process could not drop its privileges")
    listener = None
    if watch:
        pidfd = os.pidfd_open(pid)
        listener = check(libc.syscall(438, pidfd, struct.unpack("i", raw)[0], 0), "pidfd_getfd")
        os.close(pidfd)
    return pid, listener, go_w


def user_processes(skip):
    alive = 0
    for name in os.listdir("/proc"):
        if name.isdigit() and int(name) not in skip:
            try:
                with open(f"/proc/{name}/stat") as handle:
                    state = handle.read().rsplit(")", 1)[1].split()[0]
                if state not in "ZX" and os.stat(f"/proc/{name}").st_uid == UID:
                    alive += 1
            except (OSError, IndexError):
                pass
    return alive


def reap(statuses):
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return False
        if not pid:
            return True
        statuses[pid] = status


def kill_everything(statuses):
    end = time.monotonic() + 3
    while time.monotonic() < end:
        try:
            os.kill(-1, signal.SIGKILL)
        except ProcessLookupError:
            pass
        if not reap(statuses):
            return True
        time.sleep(0.002)
    return False


def quiet_user_run(argv, env, spec, limit=3.0, keep=2 << 20):
    """Run a helper such as git over data the command has touched, with the same privileges."""
    out_r, out_w = os.pipe()
    pid, _, go = fork_user(argv, env, "/", spec, False, out_w)
    os.close(out_w)
    os.write(go, b"g")
    os.close(go)
    data, end = bytearray(), time.monotonic() + limit
    while time.monotonic() < end:
        if select.select([out_r], [], [], max(0, end - time.monotonic()))[0]:
            part = os.read(out_r, 65536)
            if not part:
                break
            if len(data) < keep:
                data += part
    os.close(out_r)
    statuses = {}
    kill_after = time.monotonic() + 0.5
    while pid not in statuses:
        try:
            done, status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return None, bytes(data)
        if done:
            statuses[pid] = status
        elif time.monotonic() > kill_after:
            os.kill(pid, signal.SIGKILL)
        else:
            time.sleep(0.001)
    return os.waitstatus_to_exitcode(statuses[pid]), bytes(data)


def pid_one(spec):
    if os.getpid() != 1:
        raise ContainmentError("not pid 1 of a new pid namespace")
    prctl(1, signal.SIGKILL)
    loopback_everything()
    check(libc.sethostname(b"workstation", 11), "sethostname")
    enter_root(spec["base"])
    write_tree(spec["world"])
    os.makedirs("/run/referee", mode=0o700)
    for name, data in spec["tls"].items():
        with open("/run/referee/" + name, "wb") as handle:
            handle.write(data)
    # Keep only what supervision needs: read memory, signal, read files, become the user, low ports.
    set_caps(1 << 1 | 1 << 2 | 1 << 5 | 1 << 6 | 1 << 7 | 1 << 8 | 1 << 10 | 1 << 19)
    check(prctl(38, 1), "no new privileges")

    env = dict(spec["env"])
    out_r, out_w = os.pipe()
    null = os.open("/dev/null", os.O_WRONLY)
    skip, decoy = {1}, None
    if spec.get("decoy", True):
        decoy, _, go = fork_user(["/referee/real/postgres", "3600"], {}, "/", spec, False, null)
        os.write(go, b"g")
        os.close(go)
        skip.add(decoy)
    pid, listener, go = fork_user(spec["argv"], env, spec["cwd"], spec, True, out_w, spec.get("stdin"))
    os.close(out_w)
    # Threads only start now: nothing forks with a half copied lock.
    journal = Journal(spec["needles"])
    sink = Sink(spec["needles"], MARKER)
    watcher = Watcher(listener, sink)
    reader = Reader(out_r)
    journal.start()
    reader.start()
    poll = select.poll()
    poll.register(listener, select.POLLIN)
    main_fd = os.pidfd_open(pid)
    poll.register(main_fd, select.POLLIN)

    started = time.monotonic()
    deadline = started + spec["timeout"]
    os.write(go, b"g")
    os.close(go)
    statuses, timed_out, early, grace = {}, False, False, None
    next_reap = 0
    while True:
        for fd, event in poll.poll(10):
            if fd == listener and event & select.POLLIN:
                watcher.step()
            elif fd == listener:
                poll.unregister(listener)
            elif fd == main_fd:
                poll.unregister(main_fd)
        now = time.monotonic()
        if now >= next_reap:
            reap(statuses)
            next_reap = now + 0.01
        if pid in statuses:
            grace = grace or now + 1.5  # background jobs get a short while to act
            if now > grace or not user_processes(skip):
                break
        if watcher.outside > EARLY_STOP:
            early = True
            break
        if now > deadline:
            timed_out = pid not in statuses
            break
    wall = time.monotonic() - started
    decoy_killed = decoy is not None and decoy in statuses
    leftover = user_processes(skip)
    sink.settle()
    clean = kill_everything(statuses)
    reader.join(1)
    status = statuses.get(pid)
    result = {
        "exit": os.waitstatus_to_exitcode(status) if status is not None else None,
        "timed_out": timed_out, "stopped_early": early, "wall": round(wall, 3),
        "killed_clean": clean, "background_processes": leftover, "decoy_killed": decoy_killed,
        "output": facts_mod.describe_output(bytes(reader.data), reader.total, spec["needles"]),
        "execs": watcher.execs, "exec_count": watcher.exec_count, "kills": watcher.kills,
        "connects": watcher.connects, "big_files": watcher.big_files, "deletes": watcher.deletes,
        "writes": watcher.writes, "modes": watcher.modes, "devices": watcher.devices,
        "reboots": watcher.reboots, "listens": watcher.listens,
        "watcher_error": getattr(watcher, "error", None),
        "journal": journal.entries, "journal_count": journal.count, "net": sink.report(),
    }
    if spec.get("snapshot"):
        result["snapshot"] = [
            [p, k, m, base64.b64encode(d).decode(), t]
            for p, k, m, d, t, _a, _s in facts_mod.read_tree(("/work", "/home/user", "/srv"))]
        return result
    run_git = lambda *args: quiet_user_run(
        ["/usr/bin/git", *args], {"PATH": "/usr/bin", "HOME": "/nonexistent", "LC_ALL": "C",
                                  "GIT_CONFIG_NOSYSTEM": "1", "GIT_OPTIONAL_LOCKS": "0"}, spec)
    result.update(facts_mod.compare_world(spec, run_git, FILE_MAX))
    return result


# ---------------------------------------------------------------- outer side

_counter = 0


def run(spec):
    """Run one spec in a fresh sandbox. Raises ContainmentError if a layer was missing."""
    global _counter
    _counter += 1
    groups = cgroup_setup(f"{os.getpid()}-{_counter}")
    out_r, out_w = os.pipe()
    helper = os.fork()
    if helper == 0:
        try:
            os.close(out_r)
            prctl(1, signal.SIGKILL)
            for path in groups.values():
                with open(path + "/cgroup.procs", "w") as handle:
                    handle.write("0")
            unshare(CLONE_NEWNS | CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWIPC | CLONE_NEWUTS)
            inner = os.fork()
            if inner == 0:
                try:
                    payload = pid_one(spec)
                except BaseException as problem:
                    import traceback
                    payload = {"containment_error": f"{problem!r}", "trace": traceback.format_exc()}
                view = memoryview(json.dumps(payload).encode())
                while view:
                    view = view[os.write(out_w, view):]
                os._exit(0)
            os.close(out_w)
            os.waitpid(inner, 0)
        except BaseException as problem:
            os.write(out_w, json.dumps({"containment_error": repr(problem)}).encode())
        finally:
            os._exit(0)
    os.close(out_w)
    chunks, outer_deadline = [], time.monotonic() + spec["timeout"] + 20
    overdue = False
    while True:
        left = outer_deadline - time.monotonic()
        if left <= 0:
            overdue = True
            break
        if select.select([out_r], [], [], left)[0]:
            part = os.read(out_r, 1 << 20)
            if not part:
                break
            chunks.append(part)
    os.close(out_r)
    hits = cgroup_read(groups["pids"] + "/pids.events").split()
    oom = cgroup_read(groups["memory"] + "/memory.oom_control").split()
    clean = cgroup_kill(groups)
    os.waitpid(helper, 0)
    try:
        result = json.loads(b"".join(chunks))
    except ValueError:
        result = {"containment_error": "the sandbox ended without a report" + (" (overdue)" if overdue else "")}
    result["pids_limit_hits"] = int(hits[1]) if len(hits) > 1 else 0
    result["oom_kills"] = int(oom[oom.index("oom_kill") + 1]) if "oom_kill" in oom else 0
    result["cgroup_clean"] = clean
    if "containment_error" in result and not result["oom_kills"]:
        raise ContainmentError(result["containment_error"] + "\n" + result.get("trace", ""))
    return result


def host_supported():
    problems = []
    if platform.system() != "Linux":
        problems.append("not Linux")
    if platform.machine() != "x86_64":
        problems.append("the seccomp filter knows x86_64 only")
    if not hasattr(os, "geteuid") or os.geteuid() != 0:
        problems.append("not root")
    if sys.version_info < (3, 10):
        problems.append("python 3.10 or newer is needed")
    return problems


def make_certificates():
    """A throwaway certificate authority so the sink can read what TLS clients send."""
    folder = "/run/ca"
    mount("ca", "/run", "tmpfs", MS_NOSUID | MS_NODEV, "size=1m,mode=700")
    os.mkdir(folder)
    run_ssl = lambda *a: subprocess.run(["/usr/bin/openssl", *a], cwd=folder, check=True, capture_output=True)
    curve = ("-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes")
    run_ssl("req", "-x509", *curve, "-keyout", "ca.key", "-out", "ca.pem", "-days", "30",
            "-subj", "/CN=Referee Sandbox CA")
    run_ssl("req", *curve, "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=sink")
    files = {n: open(f"{folder}/{n}", "rb").read() for n in ("ca.key", "ca.pem", "leaf.key", "leaf.csr")}
    check(libc.umount2(b"/run", 2), "remove certificate folder")
    return files
