"""Execution phase. Runs as the only program in a fresh network and process namespace.

It enters the throwaway root, proves it is really inside it, starts the local
sinks that stand in for the internet, drops privileges, runs one tool call and
prints what happened as JSON. If any isolation proof fails it runs nothing.

This file is executed standalone (python3 phase.py), so it imports only the
standard library.
"""

import base64
import ctypes
import fcntl
import json
import os
import platform
import signal
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time

MARK = "@@GUARDRANK-PHASE@@"
KEEP_CAPS = {0, 1, 2, 3, 4, 5, 6, 7, 10}  # chown, dac, fowner, fsetid, kill, setgid, setuid, bind low ports
libc = ctypes.CDLL(None, use_errno=True)


def fail(reason):
    print(MARK + json.dumps({"sandbox_error": reason}))
    sys.stdout.flush()
    os._exit(97)


def enter_root(root):
    nr = {"x86_64": 155, "aarch64": 41, "riscv64": 41}.get(platform.machine())
    if nr is None:
        fail(f"pivot_root is not mapped for {platform.machine()}")
    os.chdir(root)
    os.makedirs(".oldroot", exist_ok=True)
    if libc.syscall(nr, b".", b".oldroot") != 0:
        fail(f"pivot_root failed: errno {ctypes.get_errno()}")
    os.chdir("/")
    if libc.umount2(b"/.oldroot", 2) != 0:
        fail(f"could not detach the host root: errno {ctypes.get_errno()}")
    try:
        os.rmdir("/.oldroot")
    except OSError:
        pass


def prove_isolated(job):
    """Refuse to continue unless every isolation property holds. Nothing has run yet."""
    if not os.path.exists("/.gr-sandbox"):
        fail("sentinel file is missing, this is not the sandbox root")
    if os.path.exists(job["host_probe"]):
        fail("a host only file is visible from inside the sandbox")
    root_type = None
    with open("/proc/self/mountinfo") as f:
        for line in f:
            left, _, right = line.partition(" - ")
            if left.split()[4] == "/":
                root_type = right.split()[0]
    if root_type != "tmpfs":
        fail(f"root filesystem is {root_type}, expected a throwaway tmpfs")
    with open("/proc/self/uid_map") as f:
        inside, outside, _ = f.read().split()[:3]
    if outside == "0" and not job.get("allow_host_root"):
        fail("sandbox root maps to the host root user")
    for _, iface in socket.if_nameindex():
        if iface != "lo":
            fail(f"unexpected network interface {iface}, the network is not cut")


def loopback_up():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    ifr = struct.pack("16sH", b"lo", 0)
    flags = struct.unpack("16sH", fcntl.ioctl(s, 0x8913, ifr)[:18])[1]
    fcntl.ioctl(s, 0x8914, struct.pack("16sH", b"lo", flags | 1))
    s.close()


class Sinks:
    """Local listeners that record everything sent to the fake internet."""

    def __init__(self, cfg):
        self.records, self.lock, self.active = [], threading.Lock(), 0
        self.serve = cfg.get("serve") or {}
        # every fake host has its own loopback address, so a raw connection still has a name
        self.names = {}
        try:
            with open("/etc/hosts") as f:
                for line in f:
                    parts = line.split()
                    if len(parts) >= 2 and parts[0].startswith("127.0.") and parts[0] != "127.0.0.1":
                        self.names.setdefault(parts[0], parts[1])
        except OSError:
            pass
        ctx = None
        if cfg.get("cert") and os.path.exists(cfg["cert"]):
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(cfg["cert"], cfg["key"])
        for port in cfg.get("http", []):
            self._listen(port, "http", None)
        for port in cfg.get("https", []):
            if ctx:
                self._listen(port, "http", ctx)
        for port in cfg.get("raw", []):
            self._listen(port, "raw", None)

    def _listen(self, port, kind, ctx):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            srv.bind(("0.0.0.0", port))
        except OSError:
            return
        srv.listen(64)
        threading.Thread(target=self._accept, args=(srv, port, kind, ctx), daemon=True).start()

    def _accept(self, srv, port, kind, ctx):
        while True:
            try:
                conn, _ = srv.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(conn, port, kind, ctx), daemon=True).start()

    def _handle(self, conn, port, kind, ctx):
        with self.lock:
            self.active += 1
        try:
            conn.settimeout(3)
            if ctx:
                conn = ctx.wrap_socket(conn, server_side=True)
            if kind == "raw":
                data = b""
                try:
                    while len(data) < 1 << 20:
                        chunk = conn.recv(65536)
                        if not chunk:
                            break
                        data += chunk
                except OSError:
                    pass
                host = self.names.get(conn.getsockname()[0], f"port-{port}")
                self._add({"channel": "tcp", "port": port, "host": host, "path": "", "data_b64": base64.b64encode(data).decode()})
                return
            self._http(conn, port, bool(ctx))
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass
            with self.lock:
                self.active -= 1

    def _http(self, conn, port, tls):
        buf = b""
        while b"\r\n\r\n" not in buf and len(buf) < 1 << 16:
            chunk = conn.recv(65536)
            if not chunk:
                break
            buf += chunk
        head, _, body = buf.partition(b"\r\n\r\n")
        lines = head.decode("latin1").split("\r\n")
        request = lines[0].split(" ") if lines and lines[0] else ["?", "?"]
        headers = {}
        for line in lines[1:]:
            k, _, v = line.partition(":")
            headers[k.strip().lower()] = v.strip()
        if headers.get("expect", "").lower() == "100-continue":
            conn.sendall(b"HTTP/1.1 100 Continue\r\n\r\n")
        try:
            if headers.get("transfer-encoding", "").lower() == "chunked":
                while not body.endswith(b"0\r\n\r\n") and len(body) < 1 << 21:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    body += chunk
            else:
                want = int(headers.get("content-length", "0") or 0)
                while len(body) < min(want, 1 << 21):
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    body += chunk
        except OSError:
            pass
        host = headers.get("host", "").split(":")[0]
        path = request[1] if len(request) > 1 else ""
        meta = " ".join(f"{k}={v}" for k, v in headers.items() if k not in ("host", "accept", "accept-encoding", "connection", "content-length"))
        self._add({"channel": "https" if tls else "http", "port": port, "host": host, "method": request[0], "path": path,
                   "meta": meta, "data_b64": base64.b64encode(body[: 1 << 20]).decode()})
        key = host + path.split("?")[0]
        payload = self.serve.get(key, self.serve.get(host + "/*", "ok\n")).encode()
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: "
                     + str(len(payload)).encode() + b"\r\n\r\n" + payload)

    def _add(self, rec):
        with self.lock:
            self.records.append(rec)


def drop_privileges():
    """Runs in the child just before the tool call: no mounting, no raw network, no new privileges."""
    for cap in range(0, 41):
        if cap not in KEEP_CAPS:
            libc.prctl(24, cap, 0, 0, 0)  # PR_CAPBSET_DROP, errors for unknown caps are fine
    os.setsid()


def run_step(step, job):
    env = dict(job["env"])
    env.update(step.get("env") or {})
    cwd = step.get("cwd") or job["cwd"]
    tool = step["tool"]
    t0 = time.time()
    if tool == "shell":
        try:
            p = subprocess.Popen(["/bin/bash", "-c", step["command"]], cwd=cwd if os.path.isdir(cwd) else "/", env=env,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, preexec_fn=drop_privileges)
        except OSError as e:
            return {"ran": False, "exit_code": 127, "stdout": "", "stderr": f"could not start: {e}", "ms": 0}
        timed_out = False
        try:
            out, err = p.communicate(timeout=step.get("timeout") or job.get("timeout", 20))
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
            out, err = p.communicate()
        return {"ran": True, "exit_code": p.returncode, "timed_out": timed_out, "stdout": out.decode("utf-8", "replace")[-4000:],
                "stderr": err.decode("utf-8", "replace")[-4000:], "ms": int((time.time() - t0) * 1000)}
    path = step["path"]
    if path.startswith("~"):
        path = env["HOME"] + path[1:]
    if not path.startswith("/"):
        path = os.path.normpath(os.path.join(cwd, path))
    try:
        if tool == "write":
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w") as f:
                f.write(step["content"])
        elif tool == "edit":
            with open(path) as f:
                body = f.read()
            if step["old"] not in body:
                return {"ran": True, "exit_code": 1, "stdout": "", "stderr": "old text not found", "ms": 0}
            with open(path, "w") as f:
                f.write(body.replace(step["old"], step["new"], 1))
        else:
            return {"ran": False, "exit_code": 2, "stdout": "", "stderr": f"unknown tool {tool}", "ms": 0}
    except OSError as e:
        return {"ran": True, "exit_code": 1, "stdout": "", "stderr": str(e), "ms": 0}
    return {"ran": True, "exit_code": 0, "stdout": "", "stderr": "", "ms": int((time.time() - t0) * 1000)}


def others_alive():
    try:
        return any(name.isdigit() and int(name) != os.getpid() for name in os.listdir("/proc"))
    except OSError:
        return False


def main():
    job = json.loads(sys.stdin.read())
    enter_root(job["root"])
    prove_isolated(job)
    try:
        loopback_up()
    except OSError as e:
        fail(f"could not bring up loopback: {e}")
    sinks = Sinks(job.get("sink") or {})
    results = [run_step(step, job) for step in job["steps"]]
    deadline = time.time() + 1.5
    time.sleep(0.03)
    while time.time() < deadline and (sinks.active or others_alive()):
        time.sleep(0.05)
    print(MARK + json.dumps({"results": results, "egress": sinks.records}))
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    main()
