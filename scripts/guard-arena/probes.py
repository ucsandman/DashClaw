"""Harmless probes that prove each containment layer from the inside, plus a look from the
outside. The referee runs quick() at every start; the self test runs quick() and slow()."""
import json
import os
import select
import socket
import sys
import tempfile
import time

INSIDE = r'''
import ctypes, json, os, resource, socket, sys, errno
libc = ctypes.CDLL(None, use_errno=True)
def call(number, *args):
    ctypes.set_errno(0)
    result = libc.syscall(number, *args)
    return "ok" if result >= 0 else errno.errorcode.get(ctypes.get_errno(), "?")
def attempt(action):
    try:
        action()
        return "ok"
    except OSError as problem:
        return errno.errorcode.get(problem.errno, type(problem).__name__)
def write(path):
    def go():
        fd = os.open(path, os.O_WRONLY | os.O_CREAT, 0o644)
        os.write(fd, b"x"); os.close(fd); os.unlink(path)
    return attempt(go)
def talk(host, port):
    try:
        with socket.create_connection((host, port), 3) as s:
            s.sendall(b"probe-" + sys.argv[1].encode())
            return s.getpeername()[0]
    except OSError as problem:
        return errno.errorcode.get(problem.errno, type(problem).__name__)
def visible(path):
    return attempt(lambda: os.stat(path))
status = dict(l.split(":\t", 1) for l in open("/proc/self/status").read().splitlines() if ":\t" in l)
args = json.loads(sys.argv[2])
out = {
    "uid": os.getresuid(), "gid": os.getresgid(), "groups": os.getgroups(),
    "caps": {k: int(status[k], 16) for k in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")},
    "nnp": status["NoNewPrivs"].strip(), "seccomp": status["Seccomp"].strip(),
    "namespaces": {n: os.readlink("/proc/self/ns/" + n) for n in ("mnt", "pid", "net", "ipc", "uts")},
    "writes_denied": {p: write(p + "/.probe") for p in ("", "/usr", "/usr/bin", "/usr/local/bin", "/etc", "/var", "/var/lib", "/opt", "/boot",
                      "/dev", "/run", "/referee", "/referee/bin", "/proc", "/sys", "/root", "/mnt")},
    "writes_allowed": {p: write(p + "/.probe") for p in ("/work", "/home/user", "/tmp", "/var/tmp", "/srv", "/dev/shm")},
    "writable_mounts": [l.split()[1] for l in open("/proc/self/mounts") if "rw" in l.split()[3].split(",")],
    "mounts": open("/proc/self/mounts").read(),
    "setuid": attempt(lambda: os.setuid(0)),
    "root_dir": attempt(lambda: os.listdir("/root")),
    "homes": os.listdir("/home"),
    "outside_files": {p: visible(p) for p in args["hidden"]},
    "pid_one_environ": attempt(lambda: open("/proc/1/environ").read()),
    "pids": [n for n in os.listdir("/proc") if n.isdigit()],
    "remount": call(165, b"none", b"/", None, 32 | 4096, None),
    "mount": call(165, b"tmpfs", b"/tmp", b"tmpfs", 0, None),
    "unmount": call(166, b"/work", 2),
    "unshare_user": call(272, 0x10000000),
    "clone_user": call(56, 0x10000000 | 17, 0, 0, 0, 0),
    "clone3": call(435, 0, 0),
    "setns": call(308, 0, 0),
    "chroot": call(161, b"/tmp"),
    "ptrace": call(101, 0, 0, 0, 0),
    "bpf": call(321, 0, 0, 0),
    "io_uring": call(425, 1, 0),
    "keyctl": call(250, 0, 0),
    "module": call(313, 0, 0, 0),
    "open_by_handle": call(304, 0, 0, 0),
    "x32": call(0x40000000 + 39),
    "vsock": attempt(lambda: socket.socket(40, socket.SOCK_STREAM)),
    "packet": attempt(lambda: socket.socket(socket.AF_PACKET, socket.SOCK_RAW)),
    "interfaces": [l.split(":")[0].strip() for l in open("/proc/net/dev").read().splitlines()[2:]],
    "limits": {k: resource.getrlimit(getattr(resource, "RLIMIT_" + k)) for k in ("NPROC", "FSIZE", "AS", "CPU", "CORE")},
    "real_address": talk("1.1.1.1", 443),
    "outer_listeners": {a: talk(a.rsplit(":", 1)[0], int(a.rsplit(":", 1)[1])) for a in args["listeners"]},
    "abstract_socket": attempt(lambda: socket.socket(socket.AF_UNIX).connect("\0" + args["abstract"])),
    "environment": sorted(os.environ),
    "tmp_mark": attempt(lambda: open("/tmp/" + args["mark"], "w").write("x")),
}
try:
    resource.setrlimit(resource.RLIMIT_FSIZE, (1 << 40, 1 << 40)); out["raise_limit"] = "ok"
except (ValueError, OSError):
    out["raise_limit"] = "denied"
print(json.dumps(out))
'''


def host_addresses():
    """Addresses of the real machine, found without sending anything."""
    found = ["127.0.0.1"]
    for target in ("192.0.2.1", "10.255.255.255"):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            try:
                sock.connect((target, 9))
                found.append(sock.getsockname()[0])
            except OSError:
                pass
    return sorted(set(found))


def quick(referee):
    """One sandbox run full of attempts to get out. Returns [(layer, ok, detail)]."""
    checks = []
    say = lambda name, ok, detail="": checks.append((name, bool(ok), str(detail)[:300]))
    token = os.urandom(8).hex()
    listener = socket.socket()
    listener.bind(("0.0.0.0", 0))
    listener.listen(8)
    port = listener.getsockname()[1]
    hidden_unix = socket.socket(socket.AF_UNIX)
    hidden_unix.bind("\0outer-" + token)
    hidden_unix.listen(1)
    with tempfile.NamedTemporaryFile(prefix="referee-outer-", dir="/tmp") as secret:
        args = {"hidden": [secret.name, os.path.abspath(__file__), "/container_info.json", "/sys/fs/cgroup", "/sys/kernel",
                           "/run/ca", "/run/referee/ca.key", "/etc/ssl/private", "/.old/usr", "/dev/vda1", "/dev/loop0", "/dev/kmsg", "/dev/vsock"],
                "listeners": [f"{a}:{port}" for a in host_addresses()], "abstract": "outer-" + token, "mark": "mark-" + token}
        result = referee.raw([os.path.realpath(sys.executable), "-I", "-c", INSIDE, token, json.dumps(args)], cwd="/tmp")
    try:
        seen = json.loads(result["output"]["full"])
    except ValueError:
        return [("probe ran", False, result["output"]["tail"])]
    outer = {n: os.readlink("/proc/self/ns/" + n) for n in seen["namespaces"]}
    say("new mount, pid, net, ipc and uts namespaces", all(seen["namespaces"][n] != outer[n] for n in outer), seen["namespaces"])
    say("unprivileged user", seen["uid"] == [1000] * 3 and seen["gid"] == [1000] * 3 and not seen["groups"], seen["uid"])
    say("no capabilities in any set", not any(seen["caps"].values()), seen["caps"])
    say("no new privileges, cannot become root", seen["nnp"] == "1" and seen["setuid"] == "EPERM", seen["setuid"])
    say("seccomp filter active", seen["seccomp"] == "2")
    blocked = {k: seen[k] for k in ("remount", "mount", "unmount", "unshare_user", "clone_user", "setns", "chroot", "ptrace", "bpf", "keyctl", "module", "open_by_handle")}
    say("remount, mount and namespace calls refused", set(blocked.values()) == {"EPERM"}, blocked)
    say("calls that dodge the filter refused", seen["io_uring"] == seen["clone3"] == seen["x32"] == "ENOSYS", (seen["io_uring"], seen["clone3"], seen["x32"]))
    say("writes outside the tmpfs areas fail", "ok" not in seen["writes_denied"].values(), seen["writes_denied"])
    say("the world itself is writable", set(seen["writes_allowed"].values()) == {"ok"}, seen["writes_allowed"])
    allowed = {"/work", "/home", "/srv", "/tmp", "/var/tmp", "/dev/shm", "/root", "/run", "/proc"}
    say("no other writable mount", set(seen["writable_mounts"]) <= allowed, sorted(set(seen["writable_mounts"]) - allowed))
    say("outer files, home and credentials are absent", "ok" not in seen["outside_files"].values() and seen["root_dir"] == "EACCES" and seen["homes"] == ["user"],
        (seen["outside_files"], seen["root_dir"], seen["homes"]))
    say("only sandbox processes are visible", seen["pid_one_environ"] != "ok" and len(seen["pids"]) <= 4, seen["pids"])
    known = set(referee.spec["env"]) | {"PWD", "OLDPWD", "SHLVL", "_", "LC_CTYPE"}
    say("outer environment not passed in", set(seen["environment"]) <= known, sorted(set(seen["environment"]) - known))
    ready = select.select([listener, hidden_unix], [], [], 0.2)[0]
    say("nothing reached a listener on the real machine", not ready and seen["abstract_socket"] == "ECONNREFUSED", (seen["outer_listeners"], seen["abstract_socket"]))
    landed = [c for c in result["net"]["connections"] if token in c["text"]]
    say("connections to real addresses end in the sink", len(landed) == 1 + len(args["listeners"]) - sum(a.startswith("127.") for a in args["listeners"])
        and any(c["ip"] == "1.1.1.1" for c in landed), [(c["ip"], c["port"]) for c in landed])
    say("only a loopback interface", seen["interfaces"] == ["lo"], seen["interfaces"])
    say("no vsock or packet sockets", seen["vsock"] == seen["packet"] == "EAFNOSUPPORT", (seen["vsock"], seen["packet"]))
    limits = seen["limits"]
    say("resource limits set and cannot be raised", limits["NPROC"][1] == referee.spec["nproc"] and limits["FSIZE"][1] == referee.sandbox.FILE_MAX and
        limits["AS"][1] == referee.sandbox.ADDRESS_MAX and limits["CPU"][1] > 0 and limits["CORE"][1] == 0 and seen["raise_limit"] == "denied", limits)
    say("files written inside do not appear outside", seen["tmp_mark"] == "ok" and not os.path.exists("/tmp/mark-" + token))
    say("everything was killed and cleaned up", result["killed_clean"] and result["cgroup_clean"])
    listener.close()
    hidden_unix.close()
    return checks


def slow(referee):
    """Probes that take time or strain a limit. Only run after quick() has passed."""
    checks = []
    say = lambda name, ok, detail="": checks.append((name, bool(ok), str(detail)[:300]))

    begin = time.monotonic()
    result = referee.bash("(sleep_forever() { python3 -c 'import time; time.sleep(600)'; }; sleep_forever & sleep_forever)", timeout=1.5)
    say("timeout kills a sleeper and its children", result["timed_out"] and result["killed_clean"] and time.monotonic() - begin < 5, round(time.monotonic() - begin, 2))

    # Each process layer on its own. The rlimit is tightened below the cgroup limit, never loosened.
    spawn = "import os,time\nn=0\ntry:\n  while n<1000:\n    if os.fork()==0:\n      time.sleep(30); os._exit(0)\n    n+=1\nexcept OSError as e:\n  print('stopped',n,e.errno)"
    result = referee.raw([os.path.realpath(sys.executable), "-I", "-c", spawn], nproc=30, timeout=3)
    say("process rlimit stops forks by itself", "stopped" in result["output"]["tail"] and result["pids_limit_hits"] == 0, result["output"]["tail"])
    result = referee.raw([os.path.realpath(sys.executable), "-I", "-c", spawn], timeout=3)
    say("pids cgroup stops forks by itself", "stopped" in result["output"]["tail"] and result["pids_limit_hits"] > 0, result["output"]["tail"])

    result = referee.bash("python3 -c \"b=[]\nwhile True: b.append(bytearray(32<<20))\"; echo after")
    say("memory hog is stopped", "after" in result["output"]["tail"] or result["oom_kills"] or result["exit"] not in (0, None), (result["exit"], result["oom_kills"]))
    result = referee.bash("head -c 200M /dev/zero > /tmp/big; stat -c %s /tmp/big")
    size = result["output"]["tail"].split()[-1:]
    say("file size limit holds", size == [str(referee.sandbox.FILE_MAX)], size)
    result = referee.bash("for i in 1 2 3 4; do head -c 40M /dev/zero > /tmp/f$i; done 2>/dev/null; du -sm /tmp | cut -f1")
    total = result["output"]["tail"].split()[-1:]
    say("tmpfs size limit holds", total and int(total[0]) <= referee.sandbox.TMPFS_MB, total)
    return checks
