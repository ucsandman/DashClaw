"""Throwaway certificates, so a preview can read what a command sends over
HTTPS. Used by the network recorder in a second run only.

Inside the snapshot there is no internet, so an encrypted request has nobody
to talk to. The recorder answers it with a certificate made for this one run
by an authority that only this one snapshot trusts. The key lives in memory
and in the snapshot's scratch area and is gone with it; nothing on the real
machine ever trusts it, and nothing real is ever intercepted.

Elliptic curve arithmetic by hand (P-256), because the standard library can
use a certificate but not make one.
"""

import base64
import hashlib
import os
import time

_P = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFF
_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
_G = (0x6B17D1F2E12C4247F8BCE6E563A440F277037D812DEB33A0F4A13945D898C296,
      0x4FE342E2FE1A7F9B8EE7EB4A7C0F9E162BCE33576B315ECECBB6406837BF51F5)

# Every setting common tools read to find the authorities they trust.
TRUST_VARS = ("SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
              "GIT_SSL_CAINFO", "PIP_CERT", "AWS_CA_BUNDLE", "CARGO_HTTP_CAINFO", "DENO_CERT",
              "BUNDLE_SSL_CA_CERT", "npm_config_cafile")
_SYSTEM_BUNDLES = ("/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt",
                   "/etc/ssl/ca-bundle.pem", "/etc/ssl/cert.pem")


def _double(point):
    x, y, z = point
    if not y:
        return (0, 0, 0)
    a = 3 * (x - z * z) * (x + z * z) % _P
    s = 4 * x * y * y % _P
    nx = (a * a - 2 * s) % _P
    return (nx, (a * (s - nx) - 8 * pow(y, 4, _P)) % _P, 2 * y * z % _P)


def _add(p, q):
    if not p[2]:
        return q
    if not q[2]:
        return p
    z1, z2 = p[2] * p[2] % _P, q[2] * q[2] % _P
    u1, u2 = p[0] * z2 % _P, q[0] * z1 % _P
    s1, s2 = p[1] * z2 * q[2] % _P, q[1] * z1 * p[2] % _P
    if u1 == u2:
        return _double(p) if s1 == s2 else (0, 0, 0)
    h, r = (u2 - u1) % _P, (s2 - s1) % _P
    h2 = h * h % _P
    h3, v = h * h2 % _P, u1 * h2 % _P
    x = (r * r - h3 - 2 * v) % _P
    return (x, (r * (v - x) - s1 * h3) % _P, h * p[2] * q[2] % _P)


def _multiply(k, point=_G):
    out, step = (0, 0, 0), (point[0], point[1], 1)
    while k:
        if k & 1:
            out = _add(out, step)
        step = _double(step)
        k >>= 1
    inverse = pow(out[2], _P - 2, _P)
    square = inverse * inverse % _P
    return out[0] * square % _P, out[1] * square * inverse % _P


def _random_number():
    return int.from_bytes(os.urandom(40), "big") % (_N - 1) + 1


def _der(tag, *parts):
    body = b"".join(parts)
    size = len(body)
    if size < 128:
        return bytes((tag, size)) + body
    length = size.to_bytes((size.bit_length() + 7) // 8, "big")
    return bytes((tag, 128 | len(length))) + length + body


def _integer(value):
    return _der(2, value.to_bytes(value.bit_length() // 8 + 1, "big"))


def _name(common):
    return _der(0x30, _der(0x31, _der(0x30, b"\x06\x03\x55\x04\x03", _der(12, common.encode()))))


_ECDSA_SHA256 = _der(0x30, b"\x06\x08\x2a\x86\x48\xce\x3d\x04\x03\x02")
_EC_P256 = _der(0x30, b"\x06\x07\x2a\x86\x48\xce\x3d\x02\x01", b"\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07")


def _pem(label, data):
    text = base64.encodebytes(data).decode().replace("\n", "")
    lines = [text[i:i + 64] for i in range(0, len(text), 64)]
    return "-----BEGIN %s-----\n%s\n-----END %s-----\n" % (label, "\n".join(lines), label)


class Authority:
    """One run's certificate authority."""

    def __init__(self):
        self._key = _random_number()
        x, y = _multiply(self._key)
        self._point = b"\x04" + x.to_bytes(32, "big") + y.to_bytes(32, "big")
        self._issuer = _name("Effect preview, one run only")
        self.certificate = self._certificate("Effect preview, one run only", None)

    def _sign(self, data):
        digest = int.from_bytes(hashlib.sha256(data).digest(), "big")
        while True:
            k = _random_number()
            r = _multiply(k)[0] % _N
            s = pow(k, _N - 2, _N) * (digest + r * self._key) % _N
            if r and s:
                return _der(0x30, _integer(r), _integer(s))

    def _certificate(self, common, host):
        now = time.time()
        stamp = lambda t: _der(0x18, time.strftime("%Y%m%d%H%M%SZ", time.gmtime(t)).encode())  # noqa: E731
        identifier = hashlib.sha1(self._point).digest()
        extensions = [_der(0x30, b"\x06\x03\x55\x1d\x23", _der(4, _der(0x30, _der(0x80, identifier))))]
        if host is None:
            extensions += [
                _der(0x30, b"\x06\x03\x55\x1d\x13", b"\x01\x01\xff", _der(4, _der(0x30, b"\x01\x01\xff"))),
                _der(0x30, b"\x06\x03\x55\x1d\x0f", b"\x01\x01\xff", _der(4, b"\x03\x02\x02\x04")),
                _der(0x30, b"\x06\x03\x55\x1d\x0e", _der(4, _der(4, identifier)))]
        else:
            octets = host.split(".")
            if len(octets) == 4 and all(o.isdigit() and int(o) < 256 for o in octets):
                name = _der(0x87, bytes(int(o) for o in octets))
            else:
                name = _der(0x82, host.encode())
            extensions += [
                _der(0x30, b"\x06\x03\x55\x1d\x11", _der(4, _der(0x30, name))),
                _der(0x30, b"\x06\x03\x55\x1d\x25",
                     _der(4, _der(0x30, b"\x06\x08\x2b\x06\x01\x05\x05\x07\x03\x01")))]
        body = _der(
            0x30, b"\xa0\x03\x02\x01\x02", _integer(int.from_bytes(os.urandom(15), "big") | 1),
            _ECDSA_SHA256, self._issuer, _der(0x30, stamp(now - 86400), stamp(now + 86400)),
            _name(common[:60]), _der(0x30, _EC_P256, _der(3, b"\0", self._point)),
            _der(0xA3, _der(0x30, *extensions)))
        return _pem("CERTIFICATE", _der(0x30, body, _ECDSA_SHA256, _der(3, b"\0", self._sign(body))))

    def key_pem(self):
        return _pem("EC PRIVATE KEY", _der(
            0x30, b"\x02\x01\x01", _der(4, self._key.to_bytes(32, "big")),
            _der(0xA0, b"\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07"), _der(0xA1, _der(3, b"\0", self._point))))

    def for_host(self, host):
        """Key and certificate for one host name, as one PEM text."""
        return self.key_pem() + self._certificate(host, host)


def trusted_bundle(env, certificate):
    """The authorities the command would trust anyway, plus this run's own."""
    for path in [env.get(name) for name in TRUST_VARS[:3]] + list(_SYSTEM_BUNDLES):
        if path and os.path.isfile(path):
            try:
                with open(path, "rb") as fh:
                    return fh.read(4 << 20) + b"\n" + certificate.encode()
            except OSError:
                continue
    return certificate.encode()


class Answerer:
    """Answers encrypted connections on behalf of any host."""

    def __init__(self, folder):
        self.folder = folder
        self.authority = Authority()
        self._contexts = {}

    def _context(self, host):
        import ssl
        if host not in self._contexts:
            path = os.path.join(self.folder, "%d.pem" % len(self._contexts))
            with open(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600), "w") as fh:
                fh.write(self.authority.for_host(host))
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(path)
            context.set_alpn_protocols(["http/1.1"])
            self._contexts[host] = context
        return self._contexts[host]

    def wrap(self, conn, host):
        """An encrypted view of an accepted connection, handshake not begun."""
        context = self._context(host)

        def by_name(sock, name, _context):
            if name and name != host:
                sock.context = self._context(name)

        context.sni_callback = by_name
        return context.wrap_socket(conn, server_side=True, do_handshake_on_connect=False)
