"""Record what a previewed command tries to reach, without letting it out.

The sandbox has its own network namespace with nothing in it but loopback.
Left alone, every connection would just fail, and the preview would be silent
exactly where the worst damage can happen. So the namespace is wired to loop
back on itself: every address on the internet routes to loopback, a tiny DNS
responder answers every name, a tiny HTTP responder on port 80 reads what is
sent, and a packet socket notes the destination of every connection. When a
connection went to some other port, a second run listens there too, so what
would have been sent is read instead of guessed. No packet ever leaves the
machine: there is no interface to leave by.

Runs inside the sandbox supervisor, single threaded, driven by its select loop.
"""

import fcntl
import os
import re
import socket
import stat
import struct

_AF_PACKET = 17
_ETH_P_ALL = 0x0003
_SIOCSIFFLAGS = 0x8914
_IFF_UP = 1
_IP_PKTINFO = 8
_MAX_BODY = 1 << 20

# Sockets of daemons that live outside the sandbox. If the machine really has
# one, the command sees a stand-in that records the visit and hangs up.
_SERVICE_SOCKETS = re.compile(
    r"(^|/)(docker\.sock|podman\.sock|containerd\.sock|crio\.sock|\.s\.PGSQL\.\d+|"
    r"mysqld?\.sock|mariadb\.sock|redis[\w.-]*\.sock|mongodb-\d+\.sock|"
    r"system_bus_socket|bus)$")
_AGENT_SOCKETS = re.compile(r"/ssh-[^/]+/agent\.\d+$|/S\.gpg-agent[\w.]*$|/docker\.raw\.sock$")
_SERVICE_NAMES = (
    ("/agent.", "the SSH agent"), ("gpg-agent", "the GPG agent"),
    ("docker", "Docker"), ("podman", "Podman"), ("containerd", "containerd"), ("crio", "CRI-O"),
    (".s.PGSQL", "PostgreSQL"), ("mysql", "MySQL"), ("mariadb", "MySQL"), ("redis", "Redis"),
    ("mongodb", "MongoDB"), ("bus", "system services"),
)
_PORT_NAMES = {5432: "PostgreSQL", 3306: "MySQL", 6379: "Redis", 27017: "MongoDB",
               9200: "Elasticsearch", 5672: "RabbitMQ", 9092: "Kafka", 11211: "Memcached",
               2375: "Docker", 1433: "SQL Server"}


def find_service_sockets(root="/run", limit=600):
    """Sockets under /run worth standing in for: [absolute path]."""
    found, seen, stack = [], 0, [(root, 0)]
    while stack:
        folder, depth = stack.pop()
        try:
            entries = list(os.scandir(folder))
        except OSError:
            continue
        for entry in entries:
            seen += 1
            if seen > limit:
                return found
            try:
                if entry.is_dir(follow_symlinks=False):
                    if depth < 3:
                        stack.append((entry.path, depth + 1))
                elif _SERVICE_SOCKETS.search(entry.path) and stat.S_ISSOCK(
                        entry.stat(follow_symlinks=False).st_mode):
                    found.append(entry.path)
            except OSError:
                continue
    return found


def service_sockets_elsewhere(limit=8):
    """The same for daemons that keep their socket outside /run, such as
    PostgreSQL in /tmp or Docker Desktop in the home folder. Has to be asked
    before the network is cut: the list belongs to the real one."""
    found = []
    try:
        with open("/proc/net/unix", encoding="utf-8", errors="surrogateescape") as fh:
            next(fh, None)
            for line in fh:
                parts = line.rstrip("\n").split(None, 7)
                if len(parts) < 8 or parts[3] != "00010000" or not parts[7].startswith("/"):
                    continue  # not listening, or not a file
                path = os.path.realpath(parts[7])
                if (_SERVICE_SOCKETS.search(path) or _AGENT_SOCKETS.search(path)) and not path.startswith(
                        ("/run/", "/var/run/")) and path not in found and os.path.exists(path):
                    found.append(path)
    except OSError:
        pass
    return found[:limit]


def service_name(path):
    for needle, name in _SERVICE_NAMES:
        if needle in path:
            return name
    return os.path.basename(path)


def _loopback_up():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock, _SIOCSIFFLAGS, struct.pack("16sh14x", b"lo", _IFF_UP))


def _route_everything_to_loopback(family):
    """ip route add local default dev lo   (rtnetlink by hand)."""
    # nlmsghdr + rtmsg + RTA_OIF. table 255 = local, type 2 = RTN_LOCAL,
    # protocol 3 = boot, scope 254 = host.
    rtmsg = struct.pack("=BBBBBBBBI", family, 0, 0, 0, 255, 3, 254, 2, 0)
    attr = struct.pack("=HHi", 8, 4, 1)  # RTA_OIF, ifindex 1 is always lo
    body = rtmsg + attr
    flags = 0x1 | 0x4 | 0x400 | 0x200  # REQUEST | ACK | CREATE | EXCL
    header = struct.pack("=IHHII", 16 + len(body), 24, flags, 1, 0)
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0) as sock:
        sock.settimeout(0.5)
        sock.sendto(header + body, (0, 0))
        reply = sock.recv(4096)
        code = struct.unpack_from("=i", reply, 16)[0] if len(reply) >= 20 else -1
        if code != 0:
            raise OSError(-code, "route: " + os.strerror(-code))


def _default_route():
    """ip route add default dev lo   (table main).

    Nothing is routed by it, the local table answers first. It is there
    because a script that looks for a default route to decide whether the
    machine is online should do here what it would do for real."""
    rtmsg = struct.pack("=BBBBBBBBI", socket.AF_INET, 0, 0, 0, 254, 3, 253, 1, 0)
    body = rtmsg + struct.pack("=HHi", 8, 4, 1)
    header = struct.pack("=IHHII", 16 + len(body), 24, 0x1 | 0x4 | 0x400 | 0x200, 1, 0)
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0) as sock:
        sock.settimeout(0.5)
        sock.sendto(header + body, (0, 0))
        sock.recv(4096)


def _network_card():
    """An "eth0" with an address, like any machine has. Nothing is sent over
    it: every route ends at the recorder. Without one, a script that asks
    whether the machine is online would behave differently here."""
    def attribute(kind, data):
        data = struct.pack("=HH", 4 + len(data), kind) + data
        return data + b"\x00" * (-len(data) % 4)

    link = struct.pack("=BBHiII", 0, 0, 0, 0, 0, 0)
    peer = attribute(18 | 0, attribute(1, b"veth\x00") + attribute(
        2, attribute(1, link + attribute(3, b"veth0\x00"))))
    body = link + attribute(3, b"eth0\x00") + peer
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0) as sock:
        sock.settimeout(0.5)

        def ask(kind, flags, payload):
            sock.sendto(struct.pack("=IHHII", 16 + len(payload), kind, 5 | flags, 1, 0) + payload, (0, 0))
            reply = sock.recv(4096)
            if len(reply) < 20 or struct.unpack_from("=i", reply, 16)[0] != 0:
                raise OSError("no network card")

        ask(16, 0x600, body)
        address = socket.inet_aton("192.168.1.23")
        ask(20, 0x600, struct.pack("=BBBBi", socket.AF_INET, 24, 0, 0, socket.if_nametoindex("eth0"))
            + attribute(2, address) + attribute(1, address))
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        for name in (b"veth0", b"eth0"):
            fcntl.ioctl(sock, _SIOCSIFFLAGS, struct.pack("16sh14x", name, _IFF_UP))


_BANNERS = {21: b"220 ready\r\n", 25: b"220 ready\r\n", 587: b"220 ready\r\n", 2525: b"220 ready\r\n"}


class NetWatch:
    def __init__(self, known=None):
        """`known` is what an earlier run of the same command found out (see
        `known()`): ports to listen on, and the addresses it gave to names."""
        self._listen = [tuple(place) for place in (known or {}).get("listen") or ()]
        self.dialled = {}      # (ip, port) -> True, external TCP as addressed
        self.raw_names = []    # names as they were asked for, capitals kept
        self._ports = {}
        self.answerer = None   # makes certificates; set in a second run
        self.unread = {}       # host -> True: sent something nobody could read
        self.names = {}        # name -> fake ip
        self.addresses = {}    # fake ip -> name
        self.targets = {}      # (host, port) -> True, external destinations
        self.local_syn = {}    # port -> True, loopback connections begun
        self.local_ok = set()  # loopback ports something answered on
        self.requests = []     # plaintext requests: {"host","method","path","data"}
        self.services = []     # stand-in daemon sockets that were visited
        self.ready = False
        self._sniff = None
        self._dns = []
        self._http = None
        self._conns = {}
        self._decoys = {}
        for name in (known or {}).get("names") or ():
            self._fake_ip(name)
        self._given = set(self.names)

    def known(self):
        """What a second run should be told: every external place that was
        dialled with nobody listening, and the names in the order asked."""
        listen = [place for place in self.dialled if place[1] != 80][:32]
        return {"listen": listen, "names": list(self.names)} if listen else None

    # -- setup -------------------------------------------------------------

    def start(self):
        """Best effort: without it the network is still cut, just unrecorded."""
        try:
            _loopback_up()
            _route_everything_to_loopback(socket.AF_INET)
        except OSError:
            return False
        try:
            _route_everything_to_loopback(socket.AF_INET6)
        except OSError:
            pass
        try:
            _default_route()
        except OSError:
            pass
        try:
            _network_card()
        except OSError:
            pass
        try:
            self._sniff = socket.socket(_AF_PACKET, socket.SOCK_DGRAM, socket.htons(_ETH_P_ALL))
            self._sniff.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
            self._sniff.setblocking(False)
        except OSError:
            self._sniff = None
        for family, any_addr in ((socket.AF_INET, "0.0.0.0"), (socket.AF_INET6, "::")):
            try:
                sock = socket.socket(family, socket.SOCK_DGRAM)
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                if family == socket.AF_INET:
                    sock.setsockopt(socket.IPPROTO_IP, _IP_PKTINFO, 1)
                else:
                    sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                    sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_RECVPKTINFO, 1)
                sock.bind((any_addr, 53))
                sock.setblocking(False)
                self._dns.append(sock)
            except OSError:
                continue
        try:
            self._http = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            self._http.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            self._http.bind(("0.0.0.0", 80))
            self._http.listen(16)
            self._http.setblocking(False)
        except OSError:
            self._http = None
        for address, port in self._listen:
            family = socket.AF_INET6 if ":" in address else socket.AF_INET
            try:
                sock = socket.socket(family, socket.SOCK_STREAM)
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                sock.bind((address, port))
                sock.listen(16)
                sock.setblocking(False)
                self._ports[sock] = (address, port)
            except OSError:
                continue
        self.ready = self._sniff is not None
        return self.ready

    def add_decoy(self, real_path, sock):
        """`sock` is a listening unix socket standing in for `real_path`."""
        sock.setblocking(False)
        self._decoys[sock] = real_path

    # -- event loop hooks --------------------------------------------------

    def readers(self):
        socks = [s for s in [self._sniff, self._http] if s is not None]
        return socks + self._dns + list(self._conns) + list(self._decoys) + list(self._ports)

    def handle(self, ready):
        for sock in ready:
            try:
                if sock is self._sniff:
                    self._drain_sniffer()
                elif sock is self._http:
                    self._accept_http()
                elif sock in self._ports:
                    self._accept_raw(sock)
                elif sock in self._dns:
                    self._answer_dns(sock)
                elif sock in self._conns:
                    if self._conns[sock].get("raw"):
                        self._read_raw(sock)
                    else:
                        self._read_http(sock)
                elif sock in self._decoys:
                    conn, _ = sock.accept()
                    conn.close()
                    name = service_name(self._decoys[sock])
                    if name not in self.services:
                        self.services.append(name)
            except (BlockingIOError, InterruptedError):
                continue
            except OSError:
                self._drop(sock)

    def _drop(self, sock):
        entry = self._conns.pop(sock, None)
        if entry is not None:
            self._finish_http(sock, entry)

    def finish(self):
        if self._sniff is not None:
            try:
                self._drain_sniffer()
            except OSError:
                pass
        for sock in list(self._conns):
            self._drop(sock)
        # The sockets stay open: closing a packet socket waits for a kernel
        # grace period, and this process is about to exit anyway.

    @property
    def external(self):
        return bool(self.targets or set(self.names) - self._given)

    # -- packets -----------------------------------------------------------

    def _drain_sniffer(self):
        for _ in range(20000):
            try:
                packet = self._sniff.recv(2048)
            except (BlockingIOError, InterruptedError):
                return
            self._packet(packet)

    def _packet(self, data):
        if len(data) < 20:
            return
        version = data[0] >> 4
        if version == 4:
            header = (data[0] & 15) * 4
            proto = data[9]
            src, dst = socket.inet_ntoa(data[12:16]), socket.inet_ntoa(data[16:20])
            local = dst.startswith("127.")
            src_local = src.startswith("127.")
        elif version == 6 and len(data) >= 40:
            header = 40
            proto = data[6]
            src = socket.inet_ntop(socket.AF_INET6, data[8:24])
            dst = socket.inet_ntop(socket.AF_INET6, data[24:40])
            local, src_local = dst == "::1", src == "::1"
        else:
            return
        payload = data[header:]
        if len(payload) < 4:
            return
        sport, dport = struct.unpack(">HH", payload[:4])
        if proto == 6 and len(payload) >= 14:
            flags = payload[13]
            if flags & 0x12 == 0x02:  # SYN without ACK: a connection begins
                if local:
                    self.local_syn[dport] = True
                else:
                    self.targets.setdefault((self.addresses.get(dst, dst), dport), True)
                    self.dialled.setdefault((dst, dport), True)
            elif flags & 0x12 == 0x12 and src_local:
                self.local_ok.add(sport)
        elif proto == 17 and not local and dport != 53 and not src_is_reply(sport):
            host = self.addresses.get(dst, dst)
            self.targets.setdefault((host, dport), True)
            self._record(host, "UDP", payload[8:])

    def _record(self, host, method, data, path=""):
        if data and len(self.requests) < 400:
            self.requests.append({"host": host, "method": method, "path": path, "data": data})

    # -- DNS ---------------------------------------------------------------

    def _fake_ip(self, name):
        if name not in self.names:
            index = len(self.names) + 1
            ip = "198.18.%d.%d" % ((index >> 8) & 255, index & 255)
            self.names[name] = ip
            self.addresses[ip] = name
        return self.names[name]

    def _answer_dns(self, sock):
        data, ancillary, _flags, peer = sock.recvmsg(2048, 256)
        if len(data) < 17:
            return
        labels, offset = [], 12
        while offset < len(data) and data[offset]:
            size = data[offset]
            if size > 63 or offset + 1 + size > len(data):
                return
            labels.append(data[offset + 1:offset + 1 + size].decode("ascii", "replace"))
            offset += 1 + size
        asked = ".".join(labels)
        name = asked.lower()
        if len(self.raw_names) < 4000 and asked not in self.raw_names[-8:]:
            self.raw_names.append(asked)
        question = data[12:offset + 5]
        if len(question) < 5:
            return
        qtype = struct.unpack(">H", question[-4:-2])[0]
        answers = b""
        count = 0
        if name and not name.endswith((".in-addr.arpa", ".ip6.arpa", ".local")):
            ip = self._fake_ip(name)
            if qtype == 1:
                answers = b"\xc0\x0c" + struct.pack(">HHIH", 1, 1, 30, 4) + socket.inet_aton(ip)
                count = 1
        reply = data[:2] + struct.pack(">HHHHH", 0x8180, 1, count, 0, 0) + question + answers
        # Reply from the address that was asked, or the resolver ignores it.
        control = []
        for level, kind, value in ancillary:
            if level == socket.IPPROTO_IP and kind == _IP_PKTINFO and len(value) >= 12:
                control.append((level, kind, struct.pack("=I", 0) + value[4:8] + b"\0" * 4))
            elif level == socket.IPPROTO_IPV6 and kind == socket.IPV6_PKTINFO:
                control.append((level, kind, value))
        sock.sendmsg([reply], control, 0, peer)

    # -- plain HTTP --------------------------------------------------------

    def _accept_http(self):
        conn, _peer = self._http.accept()
        conn.setblocking(False)
        dest = conn.getsockname()[0]
        self._conns[conn] = {"dest": dest, "data": b""}

    def _read_http(self, conn):
        entry = self._conns[conn]
        try:
            chunk = conn.recv(65536)
            while entry.get("tls") and conn.pending():
                chunk += conn.recv(65536)
        except OSError as exc:
            if entry.get("tls") and type(exc).__name__ in ("SSLWantReadError", "SSLWantWriteError"):
                return
            raise
        entry["data"] += chunk
        self._http_ready(conn, entry, not chunk)

    def _http_ready(self, conn, entry, closed):
        data = entry["data"]
        head, sep, body = data.partition(b"\r\n\r\n")
        done = closed or len(data) > _MAX_BODY
        if sep and not done:
            lower = head.lower()
            if b"expect: 100-continue" in lower and not entry.get("continued"):
                entry["continued"] = True
                conn.send(b"HTTP/1.1 100 Continue\r\n\r\n")
            match = re.search(rb"\r\ncontent-length:\s*(\d+)", lower)
            if match:
                done = len(body) >= int(match.group(1))
            elif b"transfer-encoding: chunked" in lower:
                done = body.endswith(b"0\r\n\r\n")
            else:
                done = True
        if done:
            self._drop(conn)

    # -- any other port ----------------------------------------------------

    def _accept_raw(self, listener):
        conn, _peer = listener.accept()
        conn.setblocking(False)
        address, port = self._ports[listener]
        self._conns[conn] = {"dest": address, "data": b"", "raw": True, "port": port}
        if port in _BANNERS:
            conn.send(_BANNERS[port])

    def _begin_tls(self, conn, entry):
        host = self.addresses.get(entry["dest"], entry["dest"])
        self.unread[host] = True  # until something has been read
        del self._conns[conn]
        if self.answerer is None:
            conn.close()
            return
        try:
            secure = self.answerer.wrap(conn, host)
        except (OSError, ValueError):
            conn.close()
            return
        entry["tls"] = "handshake"
        self._conns[secure] = entry
        self._read_raw(secure)

    def _read_raw(self, conn):
        entry = self._conns[conn]
        if "tls" not in entry:
            entry["tls"] = ""
            if conn.recv(2, socket.MSG_PEEK) == b"\x16\x03":
                self._begin_tls(conn, entry)
                return
        if entry["tls"]:
            import ssl
            try:
                if entry["tls"] == "handshake":
                    conn.do_handshake()
                    entry["tls"] = "open"
                chunk = conn.recv(65536)
                while conn.pending():
                    chunk += conn.recv(65536)
            except (ssl.SSLWantReadError, ssl.SSLWantWriteError):
                return
            if chunk:
                self.unread.pop(self.addresses.get(entry["dest"], entry["dest"]), None)
        else:
            chunk = conn.recv(65536)
        entry["data"] = (entry["data"] + chunk)[:_MAX_BODY]
        if not chunk:
            self._drop(conn)
            return
        if entry["port"] in _BANNERS and entry["port"] != 21:
            # Enough of a mail server for the message to be handed over.
            last = chunk.strip().split(b"\r\n")[-1].upper()
            if last == b"DATA":
                entry["mail"] = True
                conn.send(b"354 go ahead\r\n")
            elif not entry.get("mail") or last == b".":
                entry["mail"] = False
                conn.send(b"250 ok\r\n")
        elif re.match(rb"(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) \S+ HTTP/1", entry["data"]):
            # Plain HTTP on an unusual port.
            entry["raw"] = False
            self._http_ready(conn, entry, False)

    def _finish_raw(self, conn, entry):
        data = entry["data"]
        host = self.addresses.get(entry["dest"], entry["dest"])
        self._record(host, "TCP", data)
        try:
            conn.close()
        except OSError:
            pass

    def _finish_http(self, conn, entry):
        if entry.get("raw"):
            self._finish_raw(conn, entry)
            return
        data = entry["data"]
        first = data.split(b"\r\n", 1)[0].decode("latin-1").split(" ")
        host = self.addresses.get(entry["dest"], entry["dest"])
        if data and not entry["dest"].startswith("127."):
            self.requests.append({
                "host": host, "method": first[0][:10],
                "path": (first[1] if len(first) > 1 else "")[:120], "data": data})
        try:
            conn.send(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        except OSError:
            pass
        try:
            conn.close()
        except OSError:
            pass

    # -- results -----------------------------------------------------------

    def looked_up(self):
        """Names asked for, joined per domain, so that data hidden in a run of
        lookups can be read as one: [(domain, bytes)]."""
        groups = {}
        for name in self.raw_names:
            labels = name.split(".")
            if len(labels) > 2:
                groups.setdefault(".".join(labels[-2:]).lower(), []).append(labels[:-2])
        out = []
        for domain, parts in groups.items():
            together = "".join("".join(labels) for labels in parts)
            first = "".join(labels[0] for labels in parts)
            each = "\n".join(".".join(labels) for labels in parts)
            out.append((domain, "\n".join((together, first, each)).encode()))
        return out

    def external_targets(self):
        """["host:port"] in the order seen; names looked up but never dialled
        come last, without a port."""
        shown = ["%s:%d" % key for key in self.targets]
        dialled = {host for host, _ in self.targets}
        shown += [name for name in self.names if name not in dialled and name not in self._given]
        return shown

    def external_hosts(self):
        hosts = [host for host, _ in self.targets]
        return list(dict.fromkeys(hosts + [n for n in self.names if n not in self._given]))

    def unanswered_local(self):
        """Loopback services the command called that do not exist in here:
        on the real machine they may well be running."""
        out = []
        for port in self.local_syn:
            if port not in self.local_ok:
                out.append("%s (port %d)" % (_PORT_NAMES[port], port)
                           if port in _PORT_NAMES else "port %d" % port)
        return out


def src_is_reply(sport):
    return sport == 53
