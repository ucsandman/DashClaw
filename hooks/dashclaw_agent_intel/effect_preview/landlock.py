"""Confine a process on Linux without namespaces: Landlock plus seccomp.

Used by the copy engine where unprivileged user namespaces are switched off
(Ubuntu 23.10 and later, most containers). Neither mechanism needs any
privilege, and neither can be taken off again by the confined process.

  Landlock  decides which files may be changed. It is enforced by the kernel
            on the resolved path, so links, races and odd system calls do not
            get around it.
  seccomp   covers what Landlock does not: sockets, permission bits and
            timestamps, signals, and the system calls that could reach into
            another process or the kernel. Calls that need a decision are
            handed to a supervisor process, which answers them one by one.

The rule for the supervisor: a call may only be passed through to the kernel
(CONTINUE) when Landlock also guards it, or when every argument is a plain
number. The memory a pointer names can change after it was read, so anything
else is either refused or carried out by the supervisor itself.

This module is mechanism only: rulesets, the filter program, and the wire
format of notifications. What to answer is decided in sandbox_copy.py.
"""

import ctypes
import errno
import fcntl
import os
import platform
import struct

# -- Landlock ---------------------------------------------------------------

_LANDLOCK_CREATE, _LANDLOCK_ADD, _LANDLOCK_RESTRICT = 444, 445, 446

FS_WRITE_FILE = 1 << 1
FS_REMOVE_DIR = 1 << 4
FS_REMOVE_FILE = 1 << 5
FS_MAKE_CHAR = 1 << 6
FS_MAKE_DIR = 1 << 7
FS_MAKE_REG = 1 << 8
FS_MAKE_SOCK = 1 << 9
FS_MAKE_FIFO = 1 << 10
FS_MAKE_BLOCK = 1 << 11
FS_MAKE_SYM = 1 << 12
FS_REFER = 1 << 13       # ABI 2: rename or link between folders
FS_TRUNCATE = 1 << 14    # ABI 3
FS_IOCTL_DEV = 1 << 15   # ABI 5
_NET_TCP = 0b11          # ABI 4: bind and connect
_SCOPE_ALL = 0b11        # ABI 6: abstract unix sockets and signals

_ON_FILES = FS_WRITE_FILE | FS_TRUNCATE | FS_IOCTL_DEV

# Tests lower this to prove the older kernels' behaviour on a newer one.
MAX_ABI = None

PR_SET_PDEATHSIG = 1
PR_CAPBSET_DROP = 24
PR_SET_CHILD_SUBREAPER = 36
PR_SET_NO_NEW_PRIVS = 38

_libc = None


def libc():
    global _libc
    if _libc is None:
        _libc = ctypes.CDLL(None, use_errno=True)
        _libc.syscall.restype = ctypes.c_long
    return _libc


def syscall(number, *args):
    """Raw system call. Raises OSError on failure."""
    out = libc().syscall(ctypes.c_long(number), *args)
    if out < 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    return out


def prctl(option, value):
    if libc().prctl(option, ctypes.c_ulong(value), 0, 0, 0) != 0:
        code = ctypes.get_errno()
        raise OSError(code, "prctl %d: %s" % (option, os.strerror(code)))


def abi():
    """The Landlock version this kernel offers, 0 when it has none."""
    try:
        found = syscall(_LANDLOCK_CREATE, None, ctypes.c_size_t(0), ctypes.c_uint(1))
    except OSError:
        return 0
    return found if MAX_ABI is None else min(found, MAX_ABI)


def _write_rights(version):
    rights = (FS_WRITE_FILE | FS_REMOVE_DIR | FS_REMOVE_FILE | FS_MAKE_CHAR | FS_MAKE_DIR
              | FS_MAKE_REG | FS_MAKE_SOCK | FS_MAKE_FIFO | FS_MAKE_BLOCK | FS_MAKE_SYM)
    if version >= 2:
        rights |= FS_REFER
    if version >= 3:
        rights |= FS_TRUNCATE
    if version >= 5:
        rights |= FS_IOCTL_DEV
    return rights


def restrict_writes(folders, files=(), command=False):
    """From here on this process, and everything it starts, can change nothing
    outside `folders` and `files`. Reading stays as it was.

    `command=True` adds what only the previewed command should lose: TCP, and
    signals and abstract sockets that lead out of the sandbox.
    """
    version = abi()
    if version < 1:
        raise OSError(errno.EOPNOTSUPP, "Landlock is not available")
    handled = _write_rights(version)
    attr = struct.pack("=Q", handled)
    if version >= 4:
        attr += struct.pack("=Q", _NET_TCP if command else 0)
    if version >= 6:
        attr += struct.pack("=Q", _SCOPE_ALL if command else 0)
    buf = ctypes.create_string_buffer(attr, len(attr))
    ruleset = syscall(_LANDLOCK_CREATE, buf, ctypes.c_size_t(len(attr)), ctypes.c_uint(0))
    try:
        # No device nodes anywhere, not even in the private folders: root could
        # otherwise make one for the real disk and write through it.
        inside = handled & ~(FS_MAKE_CHAR | FS_MAKE_BLOCK)
        for path, rights in ([(p, inside) for p in folders]
                             + [(p, handled & _ON_FILES) for p in files if os.path.exists(p)]):
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            try:
                rule = ctypes.create_string_buffer(struct.pack("=Qi", rights, fd), 12)
                syscall(_LANDLOCK_ADD, ctypes.c_int(ruleset), ctypes.c_int(1), rule, ctypes.c_uint(0))
            finally:
                os.close(fd)
        prctl(PR_SET_NO_NEW_PRIVS, 1)
        syscall(_LANDLOCK_RESTRICT, ctypes.c_int(ruleset), ctypes.c_uint(0))
    finally:
        os.close(ruleset)


# Root keeps only what it needs to handle files that belong to someone else.
_KEEP_CAPS = (0, 1, 2, 3, 4, 5, 6, 7, 10)


def drop_capabilities():
    """For a hook that runs as root: no mounting, no raw network, no modules."""
    if os.geteuid() != 0:
        return
    for cap in range(64):
        if cap not in _KEEP_CAPS and libc().prctl(PR_CAPBSET_DROP, ctypes.c_ulong(cap), 0, 0, 0) != 0:
            if ctypes.get_errno() == errno.EINVAL:
                break  # past the last capability this kernel knows
    header = ctypes.create_string_buffer(struct.pack("=Ii", 0x20080522, 0), 8)
    data = ctypes.create_string_buffer(24)
    number = {"x86_64": (125, 126), "aarch64": (90, 91)}[platform.machine()]
    syscall(number[0], header, data)
    keep = sum(1 << cap for cap in _KEEP_CAPS)
    _eff, permitted, _inh, _e1, _p1, _i1 = struct.unpack("=6I", data.raw)
    permitted &= keep
    data = ctypes.create_string_buffer(struct.pack("=6I", permitted, permitted, 0, 0, 0, 0), 24)
    syscall(number[1], header, data)


# -- seccomp ----------------------------------------------------------------

# name: (x86_64, aarch64). None where the architecture has no such call.
SYSCALLS = {
    "open": (2, None), "openat": (257, 56), "openat2": (437, 437), "creat": (85, None),
    "truncate": (76, 45), "unlink": (87, None), "unlinkat": (263, 35), "rmdir": (84, None),
    "rename": (82, None), "renameat": (264, 38), "renameat2": (316, 276),
    "mkdir": (83, None), "mkdirat": (258, 34), "link": (86, None), "linkat": (265, 37),
    "symlink": (88, None), "symlinkat": (266, 36), "mknod": (133, None), "mknodat": (259, 33),
    "chmod": (90, None), "fchmod": (91, 52), "fchmodat": (268, 53), "fchmodat2": (452, 452),
    "chown": (92, None), "fchown": (93, 55), "lchown": (94, None), "fchownat": (260, 54),
    "setxattr": (188, 5), "lsetxattr": (189, 6), "fsetxattr": (190, 7),
    "removexattr": (197, 14), "lremovexattr": (198, 15), "fremovexattr": (199, 16),
    "setxattrat": (463, 463), "removexattrat": (466, 466), "file_setattr": (469, 469),
    "utime": (132, None), "utimes": (235, None), "futimesat": (261, None), "utimensat": (280, 88),
    "socket": (41, 198), "connect": (42, 203), "bind": (49, 200), "listen": (50, 201),
    "sendto": (44, 206), "sendmsg": (46, 211), "sendmmsg": (307, 269), "setsockopt": (54, 208),
    "kill": (62, 129), "tkill": (200, 130), "tgkill": (234, 131),
    "rt_sigqueueinfo": (129, 138), "rt_tgsigqueueinfo": (297, 240),
    "pidfd_send_signal": (424, 424), "prlimit64": (302, 261), "setpriority": (141, 140),
    "ptrace": (101, 117), "process_vm_writev": (311, 271), "process_madvise": (440, 440),
    "pidfd_getfd": (438, 438), "mount": (165, 40), "umount2": (166, 39), "pivot_root": (155, 41),
    "move_mount": (429, 429), "open_tree": (428, 428), "open_tree_attr": (467, 467),
    "fsopen": (430, 430), "fsconfig": (431, 431), "fsmount": (432, 432), "fspick": (433, 433),
    "mount_setattr": (442, 442), "unshare": (272, 97), "setns": (308, 268), "chroot": (161, 51),
    "keyctl": (250, 219), "add_key": (248, 217), "request_key": (249, 218), "bpf": (321, 280),
    "perf_event_open": (298, 241), "userfaultfd": (323, 282), "io_uring_setup": (425, 425),
    "io_uring_enter": (426, 426), "io_uring_register": (427, 427),
    "open_by_handle_at": (304, 265), "init_module": (175, 105), "finit_module": (313, 273),
    "delete_module": (176, 106), "kexec_load": (246, 104), "kexec_file_load": (320, 294),
    "reboot": (169, 142), "swapon": (167, 224), "swapoff": (168, 225), "acct": (163, 89),
    "settimeofday": (164, 170), "clock_settime": (227, 112), "adjtimex": (159, 171),
    "clock_adjtime": (305, 266), "sethostname": (170, 161), "setdomainname": (171, 162),
    "iopl": (172, None), "ioperm": (173, None), "quotactl": (179, 60), "quotactl_fd": (443, 443),
    "fanotify_init": (300, 262), "syslog": (103, 116), "vhangup": (153, 58),
    "mq_unlink": (241, 181), "shmctl": (31, 195), "semctl": (66, 191), "msgctl": (71, 187),
    "ioctl": (16, 29),
}
# System calls newer than this table are refused rather than let through.
_NEWEST_KNOWN = 470

_REFUSED = (
    "ptrace", "process_vm_writev", "process_madvise", "pidfd_getfd", "mount", "umount2",
    "pivot_root", "move_mount", "open_tree", "open_tree_attr", "fsopen", "fsconfig", "fsmount",
    "fspick", "mount_setattr", "unshare", "setns", "chroot", "keyctl", "add_key", "request_key",
    "bpf", "perf_event_open", "userfaultfd", "open_by_handle_at", "init_module", "finit_module",
    "delete_module", "kexec_load", "kexec_file_load", "reboot", "swapon", "swapoff", "acct",
    "settimeofday", "clock_settime", "adjtimex", "clock_adjtime", "sethostname", "setdomainname",
    "iopl", "ioperm", "quotactl", "quotactl_fd", "fanotify_init", "syslog", "vhangup", "mq_unlink",
)
# "Not implemented" makes programs fall back to the older call we do supervise.
_ABSENT = ("openat2", "fchmodat2", "setxattrat", "removexattrat", "file_setattr",
           "io_uring_setup", "io_uring_enter", "io_uring_register")
_ASKED = (
    "creat", "truncate", "unlink", "unlinkat", "rmdir", "rename", "renameat", "renameat2", "mkdir",
    "mkdirat", "link", "linkat", "symlink", "symlinkat", "mknod", "mknodat", "chmod", "fchmod",
    "fchmodat", "chown", "fchown", "lchown", "fchownat", "setxattr", "lsetxattr", "fsetxattr",
    "removexattr", "lremovexattr", "fremovexattr", "utime", "utimes", "futimesat", "utimensat",
    "connect", "bind", "listen", "kill",
)

_ARCHES = {"x86_64": (0, 0xC000003E), "aarch64": (1, 0xC00000B7)}
_ALLOW, _ASK, _ERRNO = 0x7FFF0000, 0x7FC00000, 0x00050000
_LD, _JEQ, _JGT, _JSET, _AND, _RET = 0x20, 0x15, 0x25, 0x45, 0x54, 0x06

_MSG_FASTOPEN = 0x20000000
_TIOCSTI, _TIOCLINUX = 0x5412, 0x541C
# Attribute changes and btrfs subvolume calls work on a read-only descriptor.
_IOCTL_REFUSED = (_TIOCSTI, _TIOCLINUX, 0x40086602, 0x40046602, 0x401C5820)
_IOCTL_CLONE = (0x40049409, 0x4020940D, 0xC0189436)


def _arch():
    return _ARCHES.get(platform.machine())


def names():
    """{syscall number: name} for this machine."""
    arch = _arch()
    return {} if arch is None else {
        pair[arch[0]]: name for name, pair in SYSCALLS.items() if pair[arch[0]] is not None}


class _Program:
    """Just enough of a BPF assembler: every test falls through when it fails."""

    def __init__(self):
        self.code = []

    def op(self, code, k=0, yes=0, no=0):
        self.code.append(struct.pack("=HBBI", code, yes, no, k & 0xFFFFFFFF))

    def number(self):
        self.op(_LD, 0)

    def arg(self, index, high=False):
        self.op(_LD, 16 + 8 * index + (4 if high else 0))

    def answer(self, action):
        self.op(_RET, action)

    def when(self, value, action, test=_JEQ):
        self.op(test, value, 0, 1)
        self.answer(action)

    def block(self, number, body):
        """Run `body` (which must end in an answer) for one system call."""
        inner = _Program()
        body(inner)
        self.op(_JEQ, number, 0, len(inner.code))
        self.code += inner.code


def filter_program(scoped):
    """The seccomp filter as bytes, or None on an unsupported processor.
    `scoped`: Landlock already stops signals that leave the sandbox (ABI 6)."""
    arch = _arch()
    if arch is None:
        return None
    column, audit = arch
    prog = _Program()

    def nr(name):
        return SYSCALLS[name][column]

    def refuse(code):
        return _ERRNO | code

    prog.op(_LD, 4)
    prog.op(_JEQ, audit, 1, 0)
    prog.answer(refuse(errno.ENOSYS))
    prog.number()
    # Also catches the x32 numbering on x86_64, which starts far above this.
    prog.when(_NEWEST_KNOWN, refuse(errno.ENOSYS), _JGT)

    def opening(flags_at):
        def body(p):
            p.arg(flags_at)
            p.op(_JSET, os.O_WRONLY | os.O_RDWR | os.O_CREAT, 0, 1)
            p.answer(_ASK)
            # Truncating through a read-only open is a write Landlock did not
            # check before ABI 3.
            p.when(os.O_TRUNC, refuse(errno.EACCES), _JSET)
            p.answer(_ALLOW)
        return body

    if nr("open") is not None:
        prog.block(nr("open"), opening(1))
    prog.block(nr("openat"), opening(2))

    def opening_socket(p):
        p.arg(0)
        p.when(1, _ALLOW)                       # AF_UNIX
        p.op(_JEQ, 2, 4, 0)                     # AF_INET
        p.op(_JEQ, 10, 3, 0)                    # AF_INET6
        p.when(17, _ASK)                        # AF_PACKET: noted, then refused
        p.answer(refuse(errno.EAFNOSUPPORT))
        # A plain TCP socket is harmless by itself: connect, bind and listen
        # are all answered by the supervisor. Every other kind can send
        # without connecting, so it is never handed out.
        p.arg(1)
        p.op(_AND, 0xF)
        p.op(_JEQ, 1, 1, 0)
        p.answer(_ASK)
        p.arg(2)
        p.when(0, _ALLOW)
        p.when(6, _ALLOW)
        p.answer(_ASK)
    prog.block(nr("socket"), opening_socket)

    def sending_to(p):
        p.arg(3)
        p.when(_MSG_FASTOPEN, refuse(errno.EOPNOTSUPP), _JSET)
        p.arg(4)
        p.op(_JEQ, 0, 1, 0)
        p.answer(_ASK)
        p.arg(4, high=True)
        p.op(_JEQ, 0, 1, 0)
        p.answer(_ASK)
        p.answer(_ALLOW)
    prog.block(nr("sendto"), sending_to)

    def no_fast_open(flags_at):
        def body(p):
            p.arg(flags_at)
            p.when(_MSG_FASTOPEN, refuse(errno.EOPNOTSUPP), _JSET)
            p.answer(_ALLOW)
        return body
    prog.block(nr("sendmsg"), no_fast_open(2))
    prog.block(nr("sendmmsg"), no_fast_open(3))

    def socket_option(p):
        # Stand-in sockets are not TCP or IP, so pretend these tuning options
        # were accepted. ERRNO 0 means "returned 0".
        p.arg(1)
        p.when(6, refuse(0))
        p.op(_JEQ, 0, 2, 0)
        p.op(_JEQ, 41, 1, 0)
        p.answer(_ALLOW)
        p.arg(2)
        p.when(11, refuse(0))                   # IP_RECVERR
        p.when(25, refuse(0))                   # IPV6_RECVERR
        p.answer(_ALLOW)
    prog.block(nr("setsockopt"), socket_option)

    def device_call(p):
        p.arg(1)
        for request in _IOCTL_REFUSED:
            p.when(request, refuse(errno.EPERM))
        for request in _IOCTL_CLONE:
            p.when(request, _ALLOW)
        p.op(_AND, 0xFF00)
        p.when(0x9400, refuse(errno.ENOTTY))    # every other btrfs request
        p.answer(_ALLOW)
    prog.block(nr("ioctl"), device_call)

    for name in ("tkill", "tgkill", "rt_sigqueueinfo", "rt_tgsigqueueinfo"):
        prog.when(nr(name), _ALLOW if scoped else _ASK)
    prog.when(nr("pidfd_send_signal"), _ALLOW if scoped else refuse(errno.ENOSYS))

    def only_self(who_at):
        def body(p):
            p.arg(who_at)
            p.when(0, _ALLOW)
            p.answer(refuse(errno.EPERM))
        return body
    prog.block(nr("setpriority"), only_self(1))

    def own_limits(p):
        p.arg(0)
        p.when(0, _ALLOW)
        p.arg(2)
        p.op(_JEQ, 0, 1, 0)
        p.answer(refuse(errno.EPERM))
        p.arg(2, high=True)
        p.when(0, _ALLOW)
        p.answer(refuse(errno.EPERM))
    prog.block(nr("prlimit64"), own_limits)

    def shared_memory(command_at):
        def body(p):
            p.arg(command_at)
            p.op(_AND, 0xFF)
            p.when(0, refuse(errno.EPERM))      # IPC_RMID
            p.when(1, refuse(errno.EPERM))      # IPC_SET
            p.answer(_ALLOW)
        return body
    prog.block(nr("shmctl"), shared_memory(1))
    prog.block(nr("msgctl"), shared_memory(1))
    prog.block(nr("semctl"), shared_memory(2))

    for group, action in ((_ASKED, _ASK), (_REFUSED, refuse(errno.EPERM)),
                          (_ABSENT, refuse(errno.ENOSYS))):
        for name in group:
            if nr(name) is not None:
                prog.when(nr(name), action)
    prog.answer(_ALLOW)
    return b"".join(prog.code)


class _Fprog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]


def install_filter(program):
    """Apply the filter to this process for good. Returns the descriptor the
    supervisor reads questions from; the confined process must not keep it."""
    number = {"x86_64": 317, "aarch64": 277}[platform.machine()]
    buf = ctypes.create_string_buffer(program, len(program))
    fprog = _Fprog(len(program) // 8, ctypes.addressof(buf))
    # Bit 3: return a listener. Bit 5 (Linux 5.19): a signal does not restart a
    # call the supervisor is already working on.
    for flags in (0x28, 0x08):
        try:
            return syscall(number, ctypes.c_uint(1), ctypes.c_uint(flags), ctypes.byref(fprog))
        except OSError as exc:
            if exc.errno != errno.EINVAL or flags == 0x08:
                raise
    return -1


# -- notifications ----------------------------------------------------------

_RECV, _SEND, _ADDFD = 0xC0502100, 0xC0182101, 0x40182103
CONTINUE = 1
_ANSWER_TOO = 2         # Linux 5.14: install a descriptor and answer in one step
AT_FDCWD = -100


class Call:
    """One system call waiting for an answer."""
    __slots__ = ("id", "pid", "nr", "args")

    def __init__(self, raw):
        self.id, self.pid, _flags, self.nr, _arch_, _ip = struct.unpack_from("=QIIiIQ", raw)
        self.args = struct.unpack_from("=6Q", raw, 32)

    def int(self, index):
        """An argument the kernel reads as a signed 32-bit number."""
        value = self.args[index] & 0xFFFFFFFF
        return value - (1 << 32) if value & 0x80000000 else value


class Listener:
    def __init__(self, fd):
        self.fd = fd

    def next(self):
        """The next waiting call, or None if its process is already gone."""
        raw = bytearray(80)
        try:
            fcntl.ioctl(self.fd, _RECV, raw)
        except OSError:
            return None
        return Call(raw)

    def _send(self, call, value, error, flags):
        try:
            fcntl.ioctl(self.fd, _SEND, struct.pack("=QqiI", call.id, value, error, flags))
        except OSError:
            pass  # the process was killed meanwhile

    def allow(self, call):
        self._send(call, 0, 0, CONTINUE)

    def reply(self, call, value=0):
        self._send(call, value, 0, 0)

    def fail(self, call, code):
        self._send(call, 0, -(code or errno.EPERM), 0)

    def hand_over(self, call, fd, cloexec, at=None):
        """Put our descriptor `fd` into the calling process: as the result of
        its call, or (`at`) in place of a descriptor it already has, in which
        case the call still needs an answer. True when it arrived."""
        new_flags = os.O_CLOEXEC if cloexec else 0
        try:
            if at is not None:
                fcntl.ioctl(self.fd, _ADDFD, struct.pack("=QIIII", call.id, 1, fd, at, new_flags))
                return True
            try:
                fcntl.ioctl(self.fd, _ADDFD,
                            struct.pack("=QIIII", call.id, _ANSWER_TOO, fd, 0, new_flags))
            except OSError as exc:
                if exc.errno != errno.EINVAL:
                    raise
                # A mutable argument makes ioctl return the number the kernel
                # returned: the descriptor's number in the calling process.
                there = fcntl.ioctl(self.fd, _ADDFD, bytearray(
                    struct.pack("=QIIII", call.id, 0, fd, 0, new_flags)))
                self.reply(call, there)
            return True
        except OSError:
            return False


class _Iovec(ctypes.Structure):
    _fields_ = [("base", ctypes.c_void_p), ("len", ctypes.c_size_t)]


_window = ctypes.create_string_buffer(65536)
_here = _Iovec(ctypes.addressof(_window), 0)
_there = _Iovec(0, 0)
_vm_read_works = True


def read_memory(pid, address, size):
    """Up to `size` bytes from another process. Stops at an unmapped page."""
    global _vm_read_works
    if not address or size <= 0:
        return b""
    size = min(size, 65536)
    if _vm_read_works:
        _here.len = size
        _there.base = address
        _there.len = size
        got = libc().process_vm_readv(pid, ctypes.byref(_here), ctypes.c_ulong(1),
                                      ctypes.byref(_there), ctypes.c_ulong(1), ctypes.c_ulong(0))
        if got >= 0:
            return ctypes.string_at(_window, got)
        if ctypes.get_errno() in (errno.EPERM, errno.ENOSYS):
            _vm_read_works = False  # some container profiles refuse it
        else:
            return b""
    try:
        fd = os.open("/proc/%d/mem" % pid, os.O_RDONLY | os.O_CLOEXEC)
    except OSError:
        return b""
    try:
        return os.pread(fd, size, address)
    except OSError:
        return b""
    finally:
        os.close(fd)


def read_path(pid, address):
    """A path argument as str, or None when it cannot be read."""
    first = read_memory(pid, address, 4096 - (address & 4095))
    end = first.find(b"\0")
    if end < 0 and first:
        first += read_memory(pid, address + len(first), 4096)
        end = first.find(b"\0")
    return os.fsdecode(first[:end]) if 0 <= end < 4096 else None
