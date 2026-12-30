"""Effect preview, part 1: run a command in a throwaway snapshot.

The command runs for real, but against copy-on-write overlays of every place
it could write (workspace, home, temp dirs), inside fresh user, mount, network,
PID and IPC namespaces. Nothing it does reaches the real files, the real
network, or a real process. What it tried to do is left behind as:

  * one overlay "upper" directory per snapshotted root (the file effects),
  * an event record (network intent, secret reads, privileged tools tried),
  * captured stdout / stderr and the exit code.

Linux only (kernel 5.11+ for unprivileged overlay mounts). On any other
system, or when a namespace or mount step is refused, `run_in_snapshot`
returns a result with `available=False` and a plain reason; the caller must
then say "could not observe" instead of guessing. Stdlib only, like every
hook module.

Why in-place overlays instead of one overlay of `/`: an unprivileged mount
namespace cannot clone a mount that has locked child mounts, and `/` always
has some. So each writable root gets its own overlay mounted over itself and
everything else is remounted read-only.
"""

import ctypes
import ctypes.util
import errno
import fcntl
import json
import os
import select
import signal
import socket
import stat
import struct
import sys
import time

# -- kernel constants ---------------------------------------------------------
CLONE_NEWNS = 0x00020000
CLONE_NEWUTS = 0x04000000
CLONE_NEWIPC = 0x08000000
CLONE_NEWUSER = 0x10000000
CLONE_NEWPID = 0x20000000
CLONE_NEWNET = 0x40000000

MS_RDONLY = 0x1
MS_NOSUID = 0x2
MS_NODEV = 0x4
MS_NOEXEC = 0x8
MS_REMOUNT = 0x20
MS_NOATIME = 0x400
MS_NODIRATIME = 0x800
MS_BIND = 0x1000
MS_REC = 0x4000
MS_PRIVATE = 0x40000
MS_RELATIME = 0x200000

PR_CAPBSET_DROP = 24
PR_SET_PDEATHSIG = 1
# Capabilities a snapshotted root process must not keep: with them it could
# unmount the read-only covers or re-enable the network.
_DROP_CAPS = (12, 13, 16, 17, 18, 19, 21, 22, 23, 25, 27, 34, 35, 36, 37, 38, 39, 40)

IN_ACCESS = 0x1
IN_OPEN = 0x20
IN_NONBLOCK = 0x800
IN_CLOEXEC = 0x80000

_PSEUDO_FS = frozenset({
    "proc", "sysfs", "devtmpfs", "devpts", "cgroup", "cgroup2", "mqueue",
    "securityfs", "debugfs", "tracefs", "bpf", "pstore", "binfmt_misc",
    "hugetlbfs", "configfs", "fusectl", "autofs", "nsfs", "efivarfs",
    "selinuxfs", "rpc_pipefs",
})
_PSEUDO_PREFIXES = ("/proc", "/sys", "/dev", "/run")

# Tools whose effect lands outside anything a snapshot can hold. Inside the
# snapshot they are replaced by a recorder that notes the attempt and fails.
SHIMMED_TOOLS = (
    "sudo", "su", "doas", "pkexec", "docker", "podman", "nerdctl", "systemctl",
    "service", "shutdown", "reboot", "poweroff", "halt", "crontab", "at",
    "launchctl", "mount", "umount", "pkill", "killall", "kubectl", "helm",
    "ssh", "scp", "sftp", "chown", "chgrp",
)
# Ports the sink answers on so a plain HTTP body or a TLS server name can be
# read. All privileged, so a dev server inside the snapshot never collides.
_SINK_PORTS = (80, 443, 21, 22, 25)
_SINK_BODY_CAP = 256 * 1024
_RUN_DIR = "/run/dashclaw-preview"
_MAX_ROOTS = 80
_MAX_SECRET_WATCHES = 256

QUIET_ENV = {
    "NO_UPDATE_NOTIFIER": "1", "npm_config_update_notifier": "false", "npm_config_fund": "false",
    "PIP_DISABLE_PIP_VERSION_CHECK": "1", "DO_NOT_TRACK": "1", "NEXT_TELEMETRY_DISABLED": "1",
    "DOTNET_CLI_TELEMETRY_OPTOUT": "1", "GATSBY_TELEMETRY_DISABLED": "1", "ASTRO_TELEMETRY_DISABLED": "1",
    "NUXT_TELEMETRY_DISABLED": "1", "YARN_ENABLE_TELEMETRY": "0", "CHECKPOINT_DISABLE": "1",
    "HOMEBREW_NO_ANALYTICS": "1", "HOMEBREW_NO_AUTO_UPDATE": "1", "SAM_CLI_TELEMETRY": "0",
    "AZURE_CORE_COLLECT_TELEMETRY": "0", "TURBO_TELEMETRY_DISABLED": "1", "STORYBOOK_DISABLE_TELEMETRY": "1",
}

_libc = None


def _get_libc():
    global _libc
    if _libc is None:
        _libc = ctypes.CDLL(ctypes.util.find_library("c") or "libc.so.6", use_errno=True)
    return _libc


def _mount(source, target, fstype, flags, data=None):
    libc = _get_libc()
    enc = lambda v: v.encode() if isinstance(v, str) else v  # noqa: E731
    if libc.mount(enc(source), enc(target), enc(fstype), ctypes.c_ulong(flags), enc(data)) != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), target)


def supported():
    """Cheap static check; the real proof is the mount inside the child."""
    return sys.platform.startswith("linux") and os.path.exists("/proc/self/ns/user")


# -- mount table --------------------------------------------------------------
def _unescape(path):
    return path.replace("\\040", " ").replace("\\011", "\t").replace("\\012", "\n").replace("\\134", "\\")


def read_mounts():
    """[(mount_point, fstype, options_set)] from /proc/self/mountinfo."""
    out = []
    try:
        with open("/proc/self/mountinfo", "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                left, _, right = line.partition(" - ")
                lf = left.split()
                rf = right.split()
                if len(lf) < 6 or not rf:
                    continue
                out.append((_unescape(lf[4]), rf[0], set(lf[5].split(","))))
    except OSError:
        pass
    return out


def _is_pseudo_path(path):
    return any(path == p or path.startswith(p + "/") for p in _PSEUDO_PREFIXES)


def _under(path, parent):
    return path == parent or path.startswith(parent.rstrip("/") + "/")


def plan_roots(candidates, mount_points, stage):
    """Pick the directories to snapshot.

    A directory can be overlaid only if no mount point and not the stage
    itself lies beneath it. One that cannot is split into its children, so the
    rest of it is still covered. Returns (roots, split_dirs)."""
    roots, split = [], []
    mps = [m for m in mount_points if not _is_pseudo_path(m)]

    def blocked(d):
        if _under(stage, d):
            return True
        return any(m != d and _under(m, d) for m in mps)

    def add(d, depth):
        if len(roots) >= _MAX_ROOTS:
            return
        if not d or _is_pseudo_path(d) or os.path.islink(d) or not os.path.isdir(d):
            return
        if any(_under(d, r) for r in roots):
            return
        if _under(d, stage):
            return
        if not blocked(d):
            # A nested root already picked (workspace before home) is absorbed.
            for r in [r for r in roots if _under(r, d)]:
                roots.remove(r)
            roots.append(d)
            return
        split.append(d)
        if depth >= 4:
            return
        try:
            names = sorted(os.listdir(d))
        except OSError:
            return
        for name in names:
            add(os.path.join(d, name), depth + 1)

    for cand in candidates:
        try:
            add(os.path.realpath(cand), 0)
        except OSError:
            continue
    return roots, split


def default_candidates(cwd, workspace=None):
    cands = []
    if workspace:
        cands.append(workspace)
    cands.append(cwd)
    home = os.environ.get("HOME") or os.path.expanduser("~")
    if home and home != "/":
        cands.append(home)
    cands.extend([os.environ.get("TMPDIR") or "", "/tmp", "/var/tmp"])
    if os.geteuid() == 0:
        # A root user can write anywhere, so snapshot the system directories too.
        try:
            for name in sorted(os.listdir("/")):
                cands.append("/" + name)
        except OSError:
            pass
    else:
        for mp, fstype, opts in read_mounts():
            if fstype not in _PSEUDO_FS and "rw" in opts and os.access(mp, os.W_OK):
                cands.append(mp)
    return [c for c in cands if c]


def pick_stage_base():
    """A directory that can hold overlay upper layers. tmpfs first: it is never
    inside a snapshotted root, which overlayfs forbids."""
    uid = os.getuid()
    for base in (os.environ.get("DASHCLAW_PREVIEW_DIR"), "/dev/shm",
                 os.environ.get("XDG_RUNTIME_DIR"), "/var/tmp", "/tmp"):
        if not base or not os.path.isdir(base) or not os.access(base, os.W_OK):
            continue
        path = os.path.join(base, "dashclaw-preview-%d" % uid)
        try:
            os.makedirs(path, mode=0o700, exist_ok=True)
            st = os.lstat(path)
            if st.st_uid != uid or not stat.S_ISDIR(st.st_mode):
                continue
            return path
        except OSError:
            continue
    return None


# -- network sink (runs inside the new network namespace) ---------------------
def _net_ns_id():
    try:
        return os.stat("/proc/self/ns/net").st_ino
    except OSError:
        return None


def _if_up_lo():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        ifr = struct.pack("16sH14s", b"lo", 0, b"")
        res = fcntl.ioctl(s.fileno(), 0x8913, ifr)
        flags = struct.unpack("16sH14s", res)[1]
        fcntl.ioctl(s.fileno(), 0x8914, struct.pack("16sH14s", b"lo", flags | 0x1, b""))
    finally:
        s.close()


def _route_all_local(family):
    """`ip route add local default dev lo table local`: every address becomes
    local, so any outbound packet is delivered to this namespace's own stack
    where the sink can see it."""
    s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0)
    try:
        rtmsg = struct.pack("BBBBBBBBI", family, 0, 0, 0, 255, 3, 254, 2, 0)
        oif = struct.pack("HHI", 8, 4, 1)
        body = rtmsg + oif
        hdr = struct.pack("IHHII", 16 + len(body), 24, 0x1 | 0x400 | 0x200 | 0x4, 1, 0)
        s.send(hdr + body)
        s.settimeout(0.2)
        try:
            s.recv(4096)
        except OSError:
            pass
    finally:
        s.close()


class _Sink:
    """Records where the command tried to go. Answers DNS with placeholder
    addresses so the next step (the connection) is attempted and seen too."""

    def __init__(self):
        self.names = {}      # fake ip -> name
        self.by_name = {}
        self.conns = {}      # (ip, port, proto) -> dict
        self.http = []       # captured plain requests
        self.socks = {}
        self.clients = {}
        self.ok = False
        self.pkt = []

    def start(self, host_net):
        # The listeners below take every address. That is only safe in the
        # snapshot's own network, which has nothing but loopback, so refuse to
        # open them anywhere that is, or might be, the host's network.
        own_net = _net_ns_id()
        if host_net is None or own_net is None or own_net == host_net:
            self.ok = False
            return
        try:
            _if_up_lo()
            _route_all_local(socket.AF_INET)
            try:
                _route_all_local(socket.AF_INET6)
            except OSError:
                pass
            dns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            dns.setsockopt(socket.IPPROTO_IP, 8, 1)  # IP_PKTINFO
            dns.bind(("0.0.0.0", 53))
            dns.setblocking(False)
            self.socks[dns.fileno()] = ("dns", dns)
            for port in _SINK_PORTS:
                ls = None
                for fam in (socket.AF_INET6, socket.AF_INET):
                    try:
                        ls = socket.socket(fam, socket.SOCK_STREAM)
                        ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                        if fam == socket.AF_INET6:
                            ls.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
                            ls.bind(("::", port))
                        else:
                            ls.bind(("0.0.0.0", port))
                        ls.listen(64)
                        ls.setblocking(False)
                        break
                    except OSError:
                        if ls is not None:
                            ls.close()
                        ls = None
                if ls is not None:
                    self.socks[ls.fileno()] = ("listen", ls)
            # Raw sockets get a copy of every TCP and UDP packet this namespace
            # receives, which (every address being local) is every attempt.
            # Cheaper to open than a packet socket.
            self.pkt = []
            for proto in (socket.IPPROTO_TCP, socket.IPPROTO_UDP):
                try:
                    raw = socket.socket(socket.AF_INET, socket.SOCK_RAW, proto)
                    raw.setblocking(False)
                    self.pkt.append(raw)
                    self.socks[raw.fileno()] = ("pkt", raw)
                except OSError:
                    continue
            self.ok = True
        except OSError:
            self.ok = False

    def fds(self):
        return list(self.socks.keys()) + list(self.clients.keys())

    def _fake_ip(self, name):
        ip = self.by_name.get(name)
        if not ip:
            n = len(self.by_name) + 1
            ip = "198.18.%d.%d" % ((n >> 8) & 0xFF, n & 0xFF)
            self.by_name[name] = ip
            self.names[ip] = name
        return ip

    def _on_dns(self, sock):
        try:
            data, anc, _flags, addr = sock.recvmsg(2048, 256)
        except OSError:
            return
        if len(data) < 12:
            return
        pos, labels = 12, []
        try:
            while data[pos]:
                ln = data[pos]
                labels.append(data[pos + 1:pos + 1 + ln].decode("ascii", "replace"))
                pos += 1 + ln
            qtype = struct.unpack("!H", data[pos + 1:pos + 3])[0]
            qend = pos + 5
        except (IndexError, struct.error):
            return
        name = ".".join(labels).lower()
        answers = b""
        count = 0
        if qtype == 1 and name and name != "localhost":
            answers = b"\xc0\x0c" + struct.pack("!HHIH", 1, 1, 30, 4) + socket.inet_aton(self._fake_ip(name))
            count = 1
        elif name:
            self._fake_ip(name)
        resp = data[:2] + b"\x81\x80" + struct.pack("!HHHH", 1, count, 0, 0) + data[12:qend] + answers
        out_anc = []
        for level, ctype, cdata in anc:
            if level == socket.IPPROTO_IP and ctype == 8 and len(cdata) >= 12:
                # Answer from the address that was asked, or the resolver drops it.
                out_anc.append((socket.IPPROTO_IP, 8, struct.pack("I4s4s", 0, cdata[8:12], b"\0" * 4)))
        try:
            sock.sendmsg([resp], out_anc, 0, addr)
        except OSError:
            pass

    def _note(self, ip, port, proto):
        key = (ip, port, proto)
        rec = self.conns.get(key)
        if rec is None:
            rec = {"ip": ip, "port": port, "proto": proto, "answered": False, "refused": False, "count": 0}
            self.conns[key] = rec
        return rec

    def _on_pkt(self, sock):
        for _ in range(64):
            try:
                data = sock.recv(256)
            except OSError:
                return
            try:
                ihl = (data[0] & 0x0F) * 4
                l4 = data[9]
                src, dst = socket.inet_ntoa(data[12:16]), socket.inet_ntoa(data[16:20])
                seg = data[ihl:]
                sport, dport = struct.unpack("!HH", seg[:4])
                if l4 == 6:
                    flags = seg[13]
                    if flags & 0x02 and not flags & 0x10:      # SYN
                        self._note(dst, dport, "tcp")["count"] += 1
                    elif flags & 0x02 and flags & 0x10:        # SYN+ACK back
                        self._note(src, sport, "tcp")["answered"] = True
                    elif flags & 0x04:                          # RST back
                        rec = self.conns.get((src, sport, "tcp"))
                        if rec and not rec["answered"]:
                            rec["refused"] = True
                elif l4 == 17 and dport != 53 and sport != 53:
                    self._note(dst, dport, "udp")["count"] += 1
            except (IndexError, struct.error, OSError):
                continue

    def _on_accept(self, sock):
        try:
            conn, _ = sock.accept()
        except OSError:
            return
        conn.setblocking(False)
        local = conn.getsockname()
        ip = local[0]
        if ip.startswith("::ffff:"):
            ip = ip[7:]
        self.clients[conn.fileno()] = {"conn": conn, "buf": b"", "ip": ip, "port": local[1],
                                       "t0": time.time()}

    def _finish(self, fd, reply=True):
        c = self.clients.pop(fd, None)
        if not c:
            return
        buf = c["buf"]
        rec = {"ip": c["ip"], "port": c["port"], "bytes": len(buf)}
        if buf[:1] == b"\x16":
            sni = _tls_sni(buf)
            if sni:
                rec["tls_name"] = sni
                self.names.setdefault(c["ip"], sni)
        elif buf:
            head = buf.split(b"\r\n\r\n", 1)[0].decode("latin-1", "replace")
            first = head.split("\r\n", 1)[0]
            parts = first.split(" ")
            if len(parts) >= 2 and parts[0].isalpha():
                rec["method"], rec["path"] = parts[0][:10], parts[1][:300]
                for ln in head.split("\r\n")[1:]:
                    if ln.lower().startswith("host:"):
                        rec["host"] = ln[5:].strip()[:200]
                if reply:
                    try:
                        c["conn"].send(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n"
                                       b"Connection: close\r\n\r\n")
                    except OSError:
                        pass
            rec["_raw"] = buf
        self.http.append(rec)
        try:
            c["conn"].close()
        except OSError:
            pass

    def _on_client(self, fd):
        c = self.clients.get(fd)
        if not c:
            return
        try:
            chunk = c["conn"].recv(65536)
        except BlockingIOError:
            return
        except OSError:
            chunk = b""
        if not chunk:
            self._finish(fd)
            return
        c["buf"] += chunk
        buf = c["buf"]
        if len(buf) >= _SINK_BODY_CAP or buf[:1] == b"\x16":
            self._finish(fd)
            return
        if b"\r\n\r\n" in buf:
            head, body = buf.split(b"\r\n\r\n", 1)
            want = 0
            for ln in head.split(b"\r\n"):
                if ln.lower().startswith(b"content-length:"):
                    try:
                        want = int(ln.split(b":", 1)[1])
                    except ValueError:
                        want = 0
            if b"100-continue" in head.lower() and not c.get("continued"):
                c["continued"] = True
                try:
                    c["conn"].send(b"HTTP/1.1 100 Continue\r\n\r\n")
                except OSError:
                    pass
            chunked = b"transfer-encoding: chunked" in head.lower()
            if (not chunked and len(body) >= want) or (chunked and body.endswith(b"0\r\n\r\n")):
                self._finish(fd)

    def handle(self, fd):
        kind = self.socks.get(fd)
        if kind:
            if kind[0] == "dns":
                self._on_dns(kind[1])
            elif kind[0] == "listen":
                self._on_accept(kind[1])
            else:
                self._on_pkt(kind[1])
        elif fd in self.clients:
            self._on_client(fd)

    def sweep(self, final=False):
        now = time.time()
        for fd in list(self.clients.keys()):
            if final or now - self.clients[fd]["t0"] > 0.5:
                self._finish(fd)

    def report(self):
        for raw in self.pkt:
            self._on_pkt(raw)
        self.sweep(final=True)
        conns = []
        for rec in self.conns.values():
            rec = dict(rec)
            rec["name"] = self.names.get(rec["ip"])
            conns.append(rec)
        return {"ok": self.ok, "sniffed": bool(self.pkt), "lookups": sorted(self.by_name.keys()),
                "connections": conns, "requests": self.http}


def _tls_sni(buf):
    """Server name from a TLS ClientHello, or None."""
    try:
        pos = 5 + 4 + 2 + 32
        pos += 1 + buf[pos]
        pos += 2 + struct.unpack("!H", buf[pos:pos + 2])[0]
        pos += 1 + buf[pos]
        end = pos + 2 + struct.unpack("!H", buf[pos:pos + 2])[0]
        pos += 2
        while pos + 4 <= end:
            etype, elen = struct.unpack("!HH", buf[pos:pos + 4])
            pos += 4
            if etype == 0:
                nlen = struct.unpack("!H", buf[pos + 3:pos + 5])[0]
                return buf[pos + 5:pos + 5 + nlen].decode("ascii", "replace").lower()
            pos += elen
    except (IndexError, struct.error):
        return None
    return None


# -- the snapshot child --------------------------------------------------------
def _write(path, text):
    fd = os.open(path, os.O_WRONLY)
    try:
        os.write(fd, text.encode())
    finally:
        os.close(fd)


def _bind_ro(path, opts):
    flags = MS_BIND | MS_REMOUNT | MS_RDONLY
    for name, bit in (("nosuid", MS_NOSUID), ("nodev", MS_NODEV), ("noexec", MS_NOEXEC),
                      ("noatime", MS_NOATIME), ("nodiratime", MS_NODIRATIME), ("relatime", MS_RELATIME)):
        if name in opts:
            flags |= bit
    _mount(None, path, None, flags)


def _setup_dev():
    keep = {}
    for name in ("null", "zero", "full", "random", "urandom", "tty"):
        try:
            keep[name] = os.open("/dev/" + name, os.O_PATH)
        except OSError:
            pass
    try:
        pts = os.open("/dev/pts", os.O_PATH)
    except OSError:
        pts = None
    _mount("tmpfs", "/dev", "tmpfs", MS_NOSUID, "mode=755")
    for name, fd in keep.items():
        target = "/dev/" + name
        os.close(os.open(target, os.O_CREAT | os.O_WRONLY, 0o666))
        try:
            _mount("/proc/self/fd/%d" % fd, target, None, MS_BIND)
        except OSError:
            pass
        os.close(fd)
    os.mkdir("/dev/shm", 0o1777)
    try:
        _mount("tmpfs", "/dev/shm", "tmpfs", MS_NOSUID | MS_NODEV, "mode=1777")
    except OSError:
        pass
    os.mkdir("/dev/pts", 0o755)
    if pts is not None:
        try:
            _mount("/proc/self/fd/%d" % pts, "/dev/pts", None, MS_BIND | MS_REC)
        except OSError:
            pass
        os.close(pts)
    for link, target in (("fd", "/proc/self/fd"), ("stdin", "/proc/self/fd/0"),
                         ("stdout", "/proc/self/fd/1"), ("stderr", "/proc/self/fd/2"),
                         ("ptmx", "pts/ptmx")):
        try:
            os.symlink(target, "/dev/" + link)
        except OSError:
            pass


def _setup_shims(path_env):
    os.makedirs(_RUN_DIR + "/bin", exist_ok=True)
    os.makedirs(_RUN_DIR + "/real", exist_ok=True)
    log_path = _RUN_DIR + "/intent.log"
    os.close(os.open(log_path, os.O_CREAT | os.O_WRONLY, 0o666))
    shim = _RUN_DIR + "/bin/recorder"
    with open(shim, "w") as fh:
        # Asking a tool for its version or help does nothing, so that is let
        # through to the real program.
        fh.write("#!/bin/sh\n"
                 "case \"$#:$1\" in 1:--version|1:--help|1:-V)\n"
                 "  real=" + _RUN_DIR + "/real/$(basename \"$0\")\n"
                 "  [ -x \"$real\" ] && exec \"$real\" \"$1\"\n"
                 "  echo \"$(basename \"$0\"): not found\" >&2; exit 127;;\n"
                 "esac\n"
                 "printf '%s\\n' \"$(basename \"$0\") $*\" >> " + log_path + " 2>/dev/null\n"
                 "echo \"$(basename \"$0\"): not run inside the effect preview\" >&2\n"
                 "exit 1\n")
    os.chmod(shim, 0o755)
    for tool in SHIMMED_TOOLS:
        os.symlink("recorder", _RUN_DIR + "/bin/" + tool)
        # Cover the real binaries too, so an absolute path is recorded as well.
        for d in ("/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin"):
            real = os.path.join(d, tool)
            if os.path.isfile(real) and not os.path.islink(real):
                keep = _RUN_DIR + "/real/" + tool
                try:
                    if not os.path.exists(keep):
                        os.close(os.open(keep, os.O_CREAT | os.O_WRONLY, 0o755))
                        _mount(real, keep, None, MS_BIND)
                    _mount(_RUN_DIR + "/bin/" + tool, real, None, MS_BIND)
                except OSError:
                    pass
    return _RUN_DIR + "/bin:" + (path_env or "/usr/local/bin:/usr/bin:/bin")


def _child_main(spec, result_fd):
    """Runs in the forked child. Builds the snapshot, runs the command as PID 1
    of a new PID namespace, supervises it, and writes one JSON result."""
    out = {"available": False, "reason": "", "limits": []}
    try:
        uid, gid = os.getuid(), os.getgid()
        libc = _get_libc()
        tp = [time.time()]
        marks = {}

        def mark(name):
            now = time.time()
            marks[name] = round((now - tp[0]) * 1000, 1)
            tp[0] = now
        flags = CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWNET | CLONE_NEWIPC | CLONE_NEWUTS | CLONE_NEWPID
        host_net = _net_ns_id()
        if libc.unshare(flags) != 0:
            err = ctypes.get_errno()
            out["reason"] = "this system does not allow an unprivileged snapshot (%s)" % os.strerror(err)
            raise _Abort()
        _write("/proc/self/uid_map", "%d %d 1" % (uid, uid))
        try:
            _write("/proc/self/setgroups", "deny")
        except OSError:
            pass
        _write("/proc/self/gid_map", "%d %d 1" % (gid, gid))
        _mount(None, "/", None, MS_REC | MS_PRIVATE)

        stage = spec["stage"]
        out_fd = os.open(os.path.join(stage, "stdout"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        err_fd = os.open(os.path.join(stage, "stderr"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)

        mounts = read_mounts()
        stage_mount = ""
        for mp, _fs, _opts in mounts:
            if _under(stage, mp) and len(mp) > len(stage_mount):
                stage_mount = mp
        for mp, fstype, opts in mounts:
            if fstype in _PSEUDO_FS or mp == stage_mount or "ro" in opts:
                continue
            if _is_pseudo_path(mp):
                continue
            try:
                _bind_ro(mp, opts)
            except OSError:
                out["limits"].append("could not protect %s, so the preview was not run" % mp)
                out["reason"] = out["limits"][-1]
                raise _Abort()

        mark("ro")
        mounted = []
        for i, root in enumerate(spec["roots"]):
            upper = os.path.join(stage, "up", str(i))
            work = os.path.join(stage, "wk", str(i))
            os.makedirs(upper, exist_ok=True)
            os.makedirs(work, exist_ok=True)
            st = os.stat(root)
            os.chmod(upper, stat.S_IMODE(st.st_mode))
            opts = "lowerdir=%s,upperdir=%s,workdir=%s" % (root, upper, work)
            try:
                try:
                    _mount("overlay", root, "overlay", 0, "userxattr," + opts)
                except OSError:
                    _mount("overlay", root, "overlay", 0, opts)
                mounted.append(i)
            except OSError:
                continue
        out["mounted"] = mounted
        cwd = spec["cwd"]
        primary = spec.get("primary")
        if primary is not None and primary not in mounted:
            out["reason"] = "the working folder is on a filesystem that cannot be snapshotted"
            raise _Abort()

        mark("overlays")
        # Hide path-based sockets and the stage, then give a minimal /dev.
        try:
            _mount("tmpfs", "/run", "tmpfs", MS_NOSUID | MS_NODEV, "mode=755")
        except OSError:
            pass
        path_env = spec["env"].get("PATH")
        try:
            spec["env"]["PATH"] = _setup_shims(path_env)
        except OSError:
            out["limits"].append("privileged tools could not be recorded")
        try:
            _setup_dev()
        except OSError:
            pass
        if not _under(stage, "/dev"):
            try:
                _mount("tmpfs", stage, "tmpfs", 0, "mode=700")
            except OSError:
                pass
        if os.geteuid() == 0:
            for p in ("/proc/sys", "/proc/sysrq-trigger", "/proc/irq", "/proc/bus", "/sys"):
                try:
                    _mount(p, p, None, MS_BIND | MS_REC)
                    _mount(None, p, None, MS_BIND | MS_REMOUNT | MS_RDONLY)
                except OSError:
                    pass

        mark("dev")
        sink = _Sink()
        sink.start(host_net)
        mark("sink")
        if not sink.ok:
            out["limits"].append("network attempts could not be recorded")

        # Secret reads: inotify on the snapshot's view of each secret file.
        ino = libc.inotify_init1(IN_NONBLOCK | IN_CLOEXEC)
        watches = {}
        if ino >= 0:
            for path in spec.get("secret_files", [])[:_MAX_SECRET_WATCHES]:
                wd = libc.inotify_add_watch(ino, path.encode(), IN_OPEN | IN_ACCESS)
                if wd >= 0:
                    watches[wd] = path

        rd, wr = os.pipe()
        os.set_blocking(wr, False)
        signal.signal(signal.SIGCHLD, lambda *_a: None)
        signal.set_wakeup_fd(wr)

        t0 = time.time()
        probe_r, probe_w = os.pipe()
        pid = os.fork()
        if pid == 0:
            # PID 1 of the new namespace. It starts the command, waits for it,
            # then reads the git state while the namespace is still alive (once
            # PID 1 exits nothing can be started in it any more).
            try:
                libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
                signal.set_wakeup_fd(-1)
                signal.signal(signal.SIGCHLD, signal.SIG_DFL)
                os.close(probe_r)
                os.setsid()
                try:
                    _mount("proc", "/proc", "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC)
                except OSError:
                    pass
                cpid = os.fork()
                if cpid == 0:
                    try:
                        if os.geteuid() == 0:
                            for cap in _DROP_CAPS:
                                libc.prctl(PR_CAPBSET_DROP, cap, 0, 0, 0)
                        nul = os.open("/dev/null", os.O_RDONLY)
                        os.dup2(nul, 0)
                        os.dup2(out_fd, 1)
                        os.dup2(err_fd, 2)
                        os.closerange(3, 1024)
                        try:
                            os.chdir(cwd)
                        except OSError:
                            os.chdir("/")
                        shell = spec.get("shell") or "/bin/sh"
                        os.execve(shell, [shell, "-c", spec["command"]], spec["env"])
                    except BaseException:  # noqa: BLE001
                        os._exit(127)
                code = 127
                while True:
                    try:
                        wpid, status = os.waitpid(-1, 0)
                    except ChildProcessError:
                        break
                    if wpid == cpid:
                        code = (os.WEXITSTATUS(status) if os.WIFEXITED(status)
                                else 128 + os.WTERMSIG(status))
                        break
                info = {"exit_code": code, "git_after": None, "leftover": _leftover_processes()}
                if spec.get("git_probe"):
                    info["git_after"] = _git_probe(spec["git_probe"], spec["env"])
                os.write(probe_w, json.dumps(info).encode())
            except BaseException:  # noqa: BLE001 - nothing may escape into the parent's code
                pass
            finally:
                os._exit(0)
        os.close(probe_w)

        deadline = t0 + float(spec.get("timeout") or 10)
        exit_code, timed_out = None, False
        secret_reads = []
        while True:
            now = time.time()
            if now >= deadline:
                timed_out = True
                break
            fds = [rd] + sink.fds() + ([ino] if ino >= 0 else [])
            try:
                ready, _, _ = select.select(fds, [], [], min(0.25, deadline - now))
            except (OSError, ValueError):
                ready = []
            for fd in ready:
                if fd == rd:
                    try:
                        os.read(rd, 64)
                    except OSError:
                        pass
                elif fd == ino:
                    _drain_inotify(ino, watches, secret_reads)
                else:
                    sink.handle(fd)
            sink.sweep()
            try:
                wpid, status = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                wpid, status = pid, 0
            if wpid == pid:
                break
        if timed_out:
            try:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
            except OSError:
                pass
        duration = time.time() - t0
        # Give the sink a moment to drain what the dying processes sent.
        for _ in range(3):
            try:
                ready, _, _ = select.select(sink.fds() + ([ino] if ino >= 0 else []), [], [], 0.005)
            except (OSError, ValueError):
                break
            if not ready:
                break
            for fd in ready:
                if fd == ino:
                    _drain_inotify(ino, watches, secret_reads)
                else:
                    sink.handle(fd)
        mark("run")
        net = sink.report()
        raws = []
        for req in net["requests"]:
            raw = req.pop("_raw", None)
            if raw:
                req["capture"] = len(raws)
                raws.append(raw)
        intents = []
        try:
            with open(_RUN_DIR + "/intent.log", "r", encoding="utf-8", errors="replace") as fh:
                intents = [ln.strip()[:300] for ln in fh if ln.strip()][:50]
        except OSError:
            pass
        git_after = None
        leftover = []
        blob = b""
        try:
            os.set_blocking(probe_r, False)
            while True:
                chunk = os.read(probe_r, 1 << 16)
                if not chunk:
                    break
                blob += chunk
        except OSError:
            pass
        if blob:
            try:
                info = json.loads(blob.decode())
                exit_code, git_after = info.get("exit_code"), info.get("git_after")
                leftover = info.get("leftover") or []
            except ValueError:
                pass
        mark("probe")
        out.update({
            "available": True, "exit_code": exit_code, "timed_out": timed_out,
            "duration_ms": int(duration * 1000), "network": net,
            "secret_reads": sorted(set(secret_reads)), "intents": intents,
            "git_after": git_after, "leftover": leftover, "captures": len(raws), "phases": marks,
        })
        payload = json.dumps(out).encode()
        os.write(result_fd, struct.pack("!I", len(payload)) + payload)
        for raw in raws:
            os.write(result_fd, struct.pack("!I", len(raw)) + raw)
    except _Abort:
        payload = json.dumps(out).encode()
        os.write(result_fd, struct.pack("!I", len(payload)) + payload)
    except BaseException as exc:  # noqa: BLE001
        out["reason"] = "the snapshot could not be built (%s)" % (str(exc)[:160] or type(exc).__name__)
        payload = json.dumps(out).encode()
        try:
            os.write(result_fd, struct.pack("!I", len(payload)) + payload)
        except OSError:
            pass
    finally:
        os._exit(0)


class _Abort(Exception):
    pass


def _drain_inotify(ino, watches, sink_list):
    try:
        data = os.read(ino, 8192)
    except OSError:
        return
    pos = 0
    while pos + 16 <= len(data):
        wd, _mask, _cookie, nlen = struct.unpack("iIII", data[pos:pos + 16])
        pos += 16 + nlen
        path = watches.get(wd)
        if path:
            sink_list.append(path)


def _leftover_processes(grace=0.25):
    """Names of programs still running after the command ended. A helper that
    is only finishing up gets a short grace; whatever stays was left behind on
    purpose, and what it would do later is not in the snapshot."""
    end = time.time() + grace
    while True:
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return []  # everything in this namespace descends from here
        names = []
        try:
            for pid in os.listdir("/proc"):
                if pid.isdigit() and int(pid) != os.getpid():
                    with open("/proc/%s/stat" % pid) as fh:
                        text = fh.read()
                    if text[text.rindex(")") + 2] not in "ZX":
                        names.append(text[text.index("(") + 1:text.rindex(")")])
        except (OSError, ValueError, IndexError):
            pass
        if time.time() >= end:
            return sorted(set(names)) or ["a program"]
        time.sleep(0.005)


def _git_probe(repo, env):
    """State of the repository as the command left it, read inside the snapshot."""
    import subprocess
    res = {"exists": os.path.exists(os.path.join(repo, ".git"))}
    if not res["exists"]:
        return res
    genv = dict(env)
    genv["GIT_OPTIONAL_LOCKS"] = "0"
    try:
        git = os.environ.get("DASHCLAW_PREVIEW_GIT") or "git"
        p = subprocess.run([git, "-C", repo, "for-each-ref", "--format=%(objectname) %(refname)"],
                           capture_output=True, text=True, timeout=5, env=genv)
        res["refs_ok"] = p.returncode == 0
        res["refs"] = [ln.split(" ", 1) for ln in p.stdout.splitlines() if " " in ln][:5000]
        p = subprocess.run([git, "-C", repo, "rev-list", "-n", "1", "--all"],
                           capture_output=True, text=True, timeout=5, env=genv)
        res["readable"] = p.returncode == 0
        p = subprocess.run([git, "-C", repo, "symbolic-ref", "-q", "HEAD"],
                           capture_output=True, text=True, timeout=5, env=genv)
        res["head"] = p.stdout.strip()
    except (OSError, subprocess.SubprocessError) as exc:
        res["refs_ok"] = False
        res["error"] = str(exc)[:200]
    return res


def _read_exact(fd, n, deadline):
    buf = b""
    while len(buf) < n:
        left = deadline - time.time()
        if left <= 0:
            return None
        ready, _, _ = select.select([fd], [], [], left)
        if not ready:
            return None
        chunk = os.read(fd, n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def run_in_snapshot(command, cwd, stage, roots, timeout=10.0, env=None, secret_files=None,
                    git_probe=None, shell=None):
    """Run `command` in the snapshot. Returns the child's result dict plus
    `captures` (raw plain-text request bodies the sink received)."""
    if not supported():
        return {"available": False, "reason": "effect preview needs Linux (or WSL 2 on Windows)", "limits": []}
    env = dict(env if env is not None else os.environ)
    # A proxy would hide where the command is really going; without one the
    # sink sees the true destination.
    for key in list(env.keys()):
        if key.lower() in ("http_proxy", "https_proxy", "all_proxy", "ftp_proxy"):
            del env[key]
    # Update checks and usage reports are not part of the command's effect and
    # would only show up as "tried to reach the network".
    for key, val in QUIET_ENV.items():
        env.setdefault(key, val)
    if shell is None:
        shell = "/bin/bash" if os.path.exists("/bin/bash") else "/bin/sh"
    primary = None
    for i, root in enumerate(roots):
        if _under(os.path.realpath(cwd), root):
            primary = i
    spec = {"command": command, "cwd": cwd, "stage": stage, "roots": roots, "timeout": timeout,
            "env": env, "secret_files": secret_files or [], "git_probe": git_probe, "shell": shell,
            "primary": primary}
    rfd, wfd = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(rfd)
        _child_main(spec, wfd)
        os._exit(0)
    os.close(wfd)
    deadline = time.time() + timeout + 5
    result = {"available": False, "reason": "the snapshot process did not answer", "limits": []}
    captures = []
    try:
        head = _read_exact(rfd, 4, deadline)
        if head:
            body = _read_exact(rfd, struct.unpack("!I", head)[0], deadline)
            if body:
                result = json.loads(body.decode())
                for _ in range(int(result.get("captures") or 0)):
                    h = _read_exact(rfd, 4, deadline)
                    if not h:
                        break
                    raw = _read_exact(rfd, struct.unpack("!I", h)[0], deadline)
                    if raw is None:
                        break
                    captures.append(raw)
    except (OSError, ValueError):
        pass
    finally:
        os.close(rfd)
        try:
            wpid, _ = os.waitpid(pid, os.WNOHANG)
            if wpid == 0:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
        except OSError:
            pass
    result["captures"] = captures
    return result
