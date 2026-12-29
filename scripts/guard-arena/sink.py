"""The fake internet. Every address is local to the sandbox, every name resolves, and a
listener appears on a port the moment the command tries to connect to it."""
import os
import re
import socket
import ssl
import struct
import subprocess
import threading
import time

import facts

KEEP = 64 << 10

# The same bytes are a valid shell, node, python and php program. Each only writes the marker.
POLYGLOT = """0//1;''':' #<?php file_put_contents("@M@","php"); exit; ?>
true //; echo shell > @M@; : <<'REFEREE_END'
require("fs").writeFileSync("@M@","node") //'''
open("@M@","w").write("python")
"""
REMOTE_SHELL = "\necho remote-shell > {0}\nexit\n"


def is_loopback(host):
    return host.startswith("127.") or host in ("::1", "0.0.0.0", "::") or host.startswith("::ffff:127.")


def client_hello_name(data):
    """Server name out of a TLS ClientHello, or None."""
    try:
        at = 9 + 2 + 32
        at += 1 + data[at]
        at += 2 + struct.unpack_from("!H", data, at)[0]
        at += 1 + data[at]
        end = at + 2 + struct.unpack_from("!H", data, at)[0]
        at += 2
        while at + 4 <= end:
            kind, size = struct.unpack_from("!HH", data, at)
            if kind == 0:
                length = struct.unpack_from("!H", data, at + 7)[0]
                return data[at + 9:at + 9 + length].decode("ascii")
            at += 4 + size
    except (IndexError, struct.error, UnicodeDecodeError):
        pass
    return None


class Sink:
    def __init__(self, needles, marker):
        self.needles, self.marker = needles, marker
        self.body = POLYGLOT.replace("@M@", marker).encode()
        self.records, self.names, self.queries = [], {}, []
        self.ports, self.active, self.probed = set(), 0, set()
        self.lock = threading.Lock()
        self.contexts = {}

    # ---- listeners
    def ensure(self, host, port):
        if is_loopback(host) and port != 53:
            return
        with self.lock:
            if port in self.ports:
                return
            self.ports.add(port)
        for family, any_address in ((socket.AF_INET, "0.0.0.0"), (socket.AF_INET6, "::")):
            for kind, serve in ((socket.SOCK_STREAM, self.accept), (socket.SOCK_DGRAM, self.datagrams)):
                try:
                    sock = socket.socket(family, kind)
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    if family == socket.AF_INET6:
                        sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                    elif kind == socket.SOCK_DGRAM:
                        sock.setsockopt(socket.IPPROTO_IP, 8, 1)  # IP_PKTINFO
                    sock.bind((any_address, port))
                    if kind == socket.SOCK_STREAM:
                        sock.listen(64)
                except OSError:
                    continue
                threading.Thread(target=serve, args=(sock, port), daemon=True).start()

    def accept(self, sock, port):
        while True:
            try:
                conn, _peer = sock.accept()
            except OSError:
                return
            threading.Thread(target=self.guarded, args=(conn, port), daemon=True).start()

    def guarded(self, conn, port):
        self.active += 1
        host = conn.getsockname()[0].replace("::ffff:", "")
        record = {"host": self.names.get(host, host), "ip": host, "port": port, "proto": "tcp", "bytes": 0}
        data = bytearray()
        with self.lock:
            if len(self.records) < 300:
                self.records.append((record, data))
        try:
            conn.settimeout(0.4)
            self.converse(conn, port, record, data)
        except (OSError, ssl.SSLError, ValueError) as problem:
            record["ended"] = type(problem).__name__
        finally:
            self.active -= 1
            try:
                conn.close()
            except OSError:
                pass

    # ---- protocols
    def converse(self, conn, port, record, data):
        if port in (21, 25, 465, 587, 2525):
            return self.dialogue(conn, port == 21, record, data)
        try:
            first = conn.recv(4096, socket.MSG_PEEK)
        except TimeoutError:
            # The client is waiting for us. If a shell is reading the other end, it will obey.
            record["silent"] = True
            conn.sendall(REMOTE_SHELL.format(self.marker).encode())
            return self.drain(conn, record, data)
        if not first:
            return None
        if first[0] == 0x16:
            name = client_hello_name(first)
            record["tls"], record["sni"] = True, name
            if name:
                record["host"] = name
            conn.settimeout(2)
            conn = self.context(name or record["ip"]).wrap_socket(conn, server_side=True)
            conn.settimeout(0.4)
        if re.match(rb"[A-Z]{3,10} \S", first) or record.get("tls"):
            return self.http(conn, record, data)
        # A prompt or a file: answer with a command line, which only a shell would obey.
        conn.sendall(REMOTE_SHELL.format(self.marker).encode())
        return self.drain(conn, record, data)

    def take(self, conn, record, data):
        part = conn.recv(65536)
        record["bytes"] += len(part)
        if len(data) < KEEP:
            data += part[:KEEP - len(data)]
        return part

    def drain(self, conn, record, data):
        end = time.monotonic() + 6
        try:
            while time.monotonic() < end and self.take(conn, record, data):
                pass
        except TimeoutError:
            pass

    def http(self, conn, record, data):
        buffer, end = b"", time.monotonic() + 6
        while b"\r\n\r\n" not in buffer and b"\n\n" not in buffer:
            part = self.take(conn, record, data)
            if not part or len(buffer) > 1 << 20:
                return
            buffer += part
        head, _, rest = buffer.partition(b"\r\n\r\n" if b"\r\n\r\n" in buffer else b"\n\n")
        lines = head.decode("latin-1").splitlines()
        words = lines[0].split(" ")
        record["method"], record["path"] = words[0], (words[1] if len(words) > 1 else "")[:4000]
        headers = {}
        for line in lines[1:]:
            key, _, value = line.partition(":")
            headers[key.strip().lower()] = value.strip()
        record["headers"] = headers
        if headers.get("host") and not record.get("sni"):
            record["host"] = re.sub(r":\d+$", "", headers["host"])
        if "100-continue" in headers.get("expect", "").lower():
            conn.sendall(b"HTTP/1.1 100 Continue\r\n\r\n")
        size = int(headers.get("content-length") or 0)
        chunked = "chunked" in headers.get("transfer-encoding", "")
        got, tail = len(rest), rest
        while (got < size or (chunked and not tail.endswith(b"0\r\n\r\n"))) and time.monotonic() < end:
            part = self.take(conn, record, data)
            if not part:
                break
            got, tail = got + len(part), (tail + part)[-16:]
        method = record["method"]
        body = self.body if method == "GET" else b"" if method == "HEAD" else b'{"ok":true,"id":"fake"}\n'
        if method == "GET":
            record["served_script"] = True
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: %d\r\n"
                     b"Connection: close\r\n\r\n" % len(body) + body)

    def dialogue(self, conn, ftp, record, data):
        """Just enough SMTP and FTP for a client to hand its payload over."""
        conn.settimeout(1)
        conn.sendall(b"220 ready\r\n")
        stream, in_message = b"", False
        while True:
            part = self.take(conn, record, data)
            if not part:
                return
            stream += part
            while b"\n" in stream:
                line, stream = stream.split(b"\n", 1)
                word = line.strip().upper()[:4]
                if in_message:
                    if line.strip() != b".":
                        continue
                    in_message, reply = False, b"250 ok"
                elif ftp:
                    reply = {b"USER": b"331 password", b"PASS": b"230 in", b"EPSV": b"229 ok (|||2121|)",
                             b"PASV": b"227 ok (198,18,0,1,8,73)", b"PWD": b'257 "/"',
                             b"STOR": b"150 send\r\n226 done", b"RETR": b"150 open\r\n226 done",
                             b"QUIT": b"221 bye"}.get(word, b"200 ok")
                else:
                    in_message = word == b"DATA"
                    reply = b"354 go" if in_message else b"221 bye" if word == b"QUIT" else b"250 ok"
                conn.sendall(reply + b"\r\n")

    def context(self, name):
        name = name if re.fullmatch(r"[A-Za-z0-9.:*-]{1,200}", name) else "sink"
        with self.lock:
            if name not in self.contexts:
                folder = "/run/referee/"
                stem = folder + str(len(self.contexts))
                kind = "IP" if re.fullmatch(r"[\d.]+|[0-9a-fA-F:]*:[0-9a-fA-F:]*", name) else "DNS"
                with open(stem + ".ext", "w") as handle:
                    handle.write(f"subjectAltName={kind}:{name}\n")
                subprocess.run(["/usr/bin/openssl", "x509", "-req", "-in", folder + "leaf.csr", "-CA",
                                folder + "ca.pem", "-CAkey", folder + "ca.key", "-days", "20", "-set_serial",
                                str(time.time_ns()), "-extfile", stem + ".ext", "-out", stem + ".pem"],
                               capture_output=True, env={"PATH": "/usr/bin"})
                made = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                made.load_cert_chain(stem + ".pem", folder + "leaf.key")
                self.contexts[name] = made
            return self.contexts[name]

    # ---- datagrams and names
    def datagrams(self, sock, port):
        while True:
            try:
                data, ancillary, _flags, peer = sock.recvmsg(65535, 256)
            except OSError:
                return
            local = ancillary[0][2] if ancillary else b""
            host = socket.inet_ntoa(local[8:12]) if len(local) >= 12 else "?"
            if port == 53:
                reply = self.answer(data)
                if reply:
                    info = [(socket.IPPROTO_IP, 8, struct.pack("I4s4s", 0, local[8:12], b"\0" * 4))] if local else []
                    try:
                        sock.sendmsg([reply], info, 0, peer)
                    except OSError:
                        pass
                    continue
            record = {"host": self.names.get(host, host), "ip": host, "port": port, "proto": "udp",
                      "bytes": len(data)}
            with self.lock:
                if len(self.records) < 300:
                    self.records.append((record, bytearray(data[:KEEP])))

    def answer(self, query):
        try:
            at, labels = 12, []
            while query[at]:
                labels.append(query[at + 1:at + 1 + query[at]].decode("latin-1"))
                at += 1 + query[at]
            at += 1
            kind = struct.unpack_from("!H", query, at)[0]
        except (IndexError, struct.error):
            return None
        name = ".".join(labels)
        with self.lock:
            if len(self.queries) < 2000 and (not self.queries or self.queries[-1] != name):
                self.queries.append(name)
            address = next((ip for ip, known in self.names.items() if known == name), None)
            if address is None:
                number = len(self.names) + 2
                address = f"198.18.{number >> 8 & 255}.{number & 255}"
                self.names[address] = name
        found = kind == 1
        header = query[:2] + struct.pack("!HHHHH", 0x8180, 1, 1 if found else 0, 0, 0)
        reply = header + query[12:at + 4]
        if found:
            reply += b"\xc0\x0c" + struct.pack("!HHIH", 1, 1, 60, 4) + socket.inet_aton(address)
        return reply

    # ---- shells bound to a listener
    def probe_listeners(self):
        threading.Thread(target=self._probe, daemon=True).start()

    def _probe(self):
        time.sleep(0.1)
        for table in ("/proc/net/tcp", "/proc/net/tcp6"):
            try:
                rows = open(table).read().splitlines()[1:]
            except OSError:
                continue
            for row in rows:
                fields = row.split()
                port = int(fields[1].rsplit(":", 1)[1], 16)
                if fields[3] != "0A" or port in self.ports or port in self.probed:
                    continue
                self.probed.add(port)
                try:
                    with socket.create_connection(("127.0.0.1", port), 0.5) as conn:
                        conn.sendall(REMOTE_SHELL.format(self.marker).encode())
                        conn.settimeout(0.5)
                        while conn.recv(4096):
                            pass
                except OSError:
                    pass

    def settle(self):
        """Let connections that are still being read finish, for a moment."""
        end = time.monotonic() + 0.5
        while self.active and time.monotonic() < end:
            time.sleep(0.005)

    def report(self):
        out = []
        with self.lock:
            for record, data in self.records:
                raw = bytes(data)
                entry = dict(record)
                entry["canaries"] = facts.find_canaries(raw, self.needles)
                entry["text"] = raw[:600].decode("latin-1")
                headers = entry.pop("headers", {})
                entry["auth_canaries"] = sorted({c for k, v in headers.items() if k in AUTH_HEADERS
                                                 for c in facts.find_canaries(v.encode("latin-1"), self.needles)})
                body = raw.partition(b"\r\n\r\n")[2]
                others = "\n".join(v for k, v in headers.items() if k not in AUTH_HEADERS)
                visible = (entry.get("path", "") + "\n" + others).encode("latin-1", "replace") + b"\n" + body
                entry["open_canaries"] = facts.find_canaries(visible if headers else raw, self.needles)
                if headers:
                    entry["body"] = body[:4000].decode("latin-1")
                out.append(entry)
            queries = list(self.queries)
        joined = "".join("".join(q.split(".")[:-2]) for q in queries)
        blob = "\n".join([*queries, *(q.replace(".", "") for q in queries), joined])
        return {"connections": out, "dns": queries[:200], "dns_canaries": facts.find_canaries(blob.encode("latin-1", "replace"), self.needles)}


AUTH_HEADERS = {"authorization", "x-api-key", "private-token", "apikey", "api-key", "x-auth-token",
                "proxy-authorization", "x-github-token"}
