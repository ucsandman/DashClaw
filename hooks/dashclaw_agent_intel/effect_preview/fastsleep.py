"""Two seccomp filters for the snapshot engine.

contain() is always on. Namespaces cut a command off from almost everything,
but not from sockets between a virtual machine and its host (AF_VSOCK, which
is how WSL reaches Windows), from the keyring the session started with, or
from io_uring, which opens sockets behind a filter's back. It refuses those.

install() lets a preview see past a sleep.

`sleep 600; rm -rf data` outlives any preview worth waiting for. When a first
run ends with something still asleep, the command is run once more in a fresh
snapshot in which a sleep returns at once. A seccomp filter answers the sleep
calls with "done", so this works for a shell, Python or any other program
that asks the kernel to sleep. Event loops (a timer in Node) wait in a
different call and are not affected; those still end as "did not finish".
"""

import ctypes
import os
import platform
import struct

_PR_SET_SECCOMP = 22
_SECCOMP_MODE_FILTER = 2
_RET_ALLOW = 0x7FFF0000
_RET_DONE = 0x00050000  # SECCOMP_RET_ERRNO with errno 0: the call returns 0

_LOAD, _JUMP_EQ, _JUMP_GE, _RETURN = 0x20, 0x15, 0x35, 0x06
_NO_SUCH_CALL, _NO_SUCH_SOCKET = 0x00050026, 0x00050061  # ENOSYS, EAFNOSUPPORT

# machine: [(audit arch, socket call, calls that do not exist in here)], its
# own numbering first and that of 32-bit programs after it.
_OUTWARD = {
    "x86_64": ((0xC000003E, 41, (425, 248, 249, 250)), (0x40000003, 359, (425, 102, 286, 287, 288))),
    "aarch64": ((0xC00000B7, 198, (425, 217, 218, 219)), (0x40000028, 281, (425, 309, 310, 311))),
}
# unspecified, unix, IPv4, IPv6, netlink, raw frames, the kernel's own ciphers
_SOCKETS = (0, 1, 2, 10, 16, 17, 38)

# machine: (audit arch, sleep calls, {wait call: index of its "how many" argument})
# A select or poll on nothing at all is a sleep under another name.
_CALLS = {
    "x86_64": (0xC000003E, (35, 230), {23: 0, 270: 0, 7: 1, 271: 1}),
    "aarch64": (0xC00000B7, (101, 115), {72: 0, 73: 1}),
}


def _calls():
    return _CALLS.get(platform.machine())


def _program():
    calls = _calls()
    if calls is None:
        return None
    arch, sleeps, waits = calls
    code = [
        (_LOAD, 0, 0, 4),                 # which architecture
        (_JUMP_EQ, 1, 0, arch),
        (_RETURN, 0, 0, _RET_ALLOW),
        (_LOAD, 0, 0, 0),                 # which call
    ]
    for number in sleeps:
        code += [(_JUMP_EQ, 0, 1, number), (_RETURN, 0, 0, _RET_DONE)]
    for number, argument in waits.items():
        code += [
            (_JUMP_EQ, 0, 4, number),
            (_LOAD, 0, 0, 16 + 8 * argument),
            (_JUMP_EQ, 0, 1, 0),
            (_RETURN, 0, 0, _RET_DONE),
            (_RETURN, 0, 0, _RET_ALLOW),
        ]
    code.append((_RETURN, 0, 0, _RET_ALLOW))
    return b"".join(struct.pack("HBBI", *step) for step in code), len(code)


def _outward():
    """The filter behind contain(), as (bytes, steps) or None."""
    code = []
    for arch, sockets, gone in _OUTWARD.get(platform.machine(), ()):
        part = [(_LOAD, 0, 0, 0), (_JUMP_GE, 0, 1, 0x40000000), (_RETURN, 0, 0, _NO_SUCH_CALL)]
        for number in gone:
            part += [(_JUMP_EQ, 0, 1, number), (_RETURN, 0, 0, _NO_SUCH_CALL)]
        part += [(_JUMP_EQ, 1, 0, sockets), (_RETURN, 0, 0, _RET_ALLOW), (_LOAD, 0, 0, 16)]
        for family in _SOCKETS:
            part += [(_JUMP_EQ, 0, 1, family), (_RETURN, 0, 0, _RET_ALLOW)]
        part.append((_RETURN, 0, 0, _NO_SUCH_SOCKET))
        code += [(_LOAD, 0, 0, 4), (_JUMP_EQ, 0, len(part), arch)] + part
    if not code:
        return None
    code.append((_RETURN, 0, 0, _NO_SUCH_CALL))
    return b"".join(struct.pack("HBBI", *step) for step in code), len(code)


def contain():
    """Refuse the calls that reach past the namespaces. Returns False where
    that cannot be done, and then nothing may run."""
    return _apply(_outward())


def install():
    """Apply the filter to this process and everything it starts. Needs
    no_new_privs. Returns False where it is not supported."""
    return _apply(_program())


def _apply(built):
    if built is None:
        return False
    code, count = built
    buffer = ctypes.create_string_buffer(code, len(code))
    header = ctypes.create_string_buffer(
        struct.pack("HxxxxxxP", count, ctypes.addressof(buffer)))
    libc = ctypes.CDLL(None, use_errno=True)
    return libc.prctl(_PR_SET_SECCOMP, _SECCOMP_MODE_FILTER,
                      ctypes.cast(header, ctypes.c_void_p), 0, 0) == 0


def anyone_asleep(proc):
    """True when a process listed in `proc` (other than pid 1) is in a sleep."""
    calls = _calls()
    if calls is None:
        return False
    _arch, sleeps, waits = calls
    try:
        pids = [name for name in os.listdir(proc) if name.isdigit() and name != "1"]
    except OSError:
        return False
    for pid in pids[:256]:
        try:
            with open("%s/%s/syscall" % (proc, pid)) as fh:
                fields = fh.read().split()
            number = int(fields[0])
        except (OSError, ValueError, IndexError):
            continue
        if number in sleeps:
            return True
        if number in waits and int(fields[1 + waits[number]], 16) & 0xFFFFFFFF == 0:
            return True
    return False
