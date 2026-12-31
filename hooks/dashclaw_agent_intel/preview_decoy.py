"""Does what a command leaves behind depend on a secret?

Looking for a secret by its shape only finds the disguises somebody thought of.
This asks a question that does not care about the disguise: run the command
again in a second snapshot where the secrets it opened hold different values
of the same shape. If the results are the same, nothing about the secret got
out. If they differ, run it with the real secrets and then the stand-ins once
more, to rule out a clock, a random number or the order of a folder listing.
What still differs was made from the secret.
"""

import base64
import bisect
import hashlib
import os
import re
import subprocess
import shutil
import tempfile
import time
import zlib

try:
    from . import preview_sandbox as sandbox
except ImportError:  # executed as a script
    import preview_sandbox as sandbox

MAX_RUN_MS = 3000
_CAP = 8 * 1024 * 1024
_SECRET_KEY_RE = re.compile(r"(KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|AUTH|PRIVATE)", re.I)
_LINE_RE = re.compile(r"^(?:export\s+|-\s+)?[\"']?([A-Za-z_][\w.\- ]*?)[\"']?\s*[=:]\s*(.+)$")
_URL_LOGIN_RE = re.compile(r"[a-z][\w+.-]*://[^/\s:@]*:([^/\s@]+)@", re.I)
_LABEL_RE = re.compile(r"^(?:[A-Za-z]{1,8}[_-]){1,3}")
_WORD_RE = re.compile(rb"[^\s\"'`,;<>()\[\]{}]+")
_ENV_USE_RE = re.compile(
    r"(?:^|[;&|(`])\s*(?:env|printenv|set|export|declare|typeset|compgen)(?:\s+-[pxv]\b)?\s*(?:$|[;&|)`>])|\bprintenv\b|environ|getenv|process\.env|"
    r"\bENV\b|/proc/")
_FINGERPRINT_RE = re.compile(rb"(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{6,128}={0,2}(?![A-Za-z0-9+/=])")
OBJECT_RE = re.compile(r"/\.git/objects/[0-9a-f]{2}/[0-9a-f]{38}$")


def _scramble(value):
    """Another value of the same shape: letters stay letters, digits stay
    digits, a leading label such as sk_live_ stays readable."""
    m = _LABEL_RE.match(value)
    start = m.end() if m and len(value) - m.end() >= 8 else 0
    seed = hashlib.sha256(b"decoy" + value.encode("utf-8", "replace")).digest()
    out = [value[:start]]
    for i, ch in enumerate(value[start:]):
        n = seed[i % 32] + i // 32
        if "a" <= ch <= "z":
            ch = chr((ord(ch) - 97 + 1 + n % 25) % 26 + 97)
        elif "A" <= ch <= "Z":
            ch = chr((ord(ch) - 65 + 1 + n % 25) % 26 + 65)
        elif "0" <= ch <= "9":
            ch = chr((ord(ch) - 48 + 1 + n % 9) % 10 + 48)
        out.append(ch)
    return "".join(out)


def _values(text, is_plain, is_placeholder):
    """The secret values in one secrets file."""
    out = set()

    def add(value, least):
        value = value.strip().rstrip(",;").strip("\"'")
        if least <= len(value) <= 8192 and len(set(value)) >= 4 and not is_placeholder(value):
            out.add(value)
    for line in text.splitlines()[:4000]:
        line = line.strip()
        if not line or line.startswith(("#", "-----", "//#")):
            continue
        logins = _URL_LOGIN_RE.findall(line)
        for pw in logins:
            add(pw, 5)
        for pw in re.findall(r"\b(?:password|passwd)\s+(\S{5,})", line):
            add(pw, 5)
        m = _LINE_RE.match(line)
        if m:
            val = m.group(2).split(" #")[0].strip()
            bare = val.rstrip(",").strip("\"'")
            if logins or bare.startswith("/"):
                continue
            if re.match(r"[a-z][\w+.-]*://", bare, re.I):
                # Only the parts of a link that look like a key.
                for part in re.split(r"[/?&=#]", bare)[3:]:
                    if len(part) >= 12 and re.search(r"\d", part) and re.search(r"[A-Za-z]", part):
                        add(part, 12)
            elif _SECRET_KEY_RE.search(m.group(1)):
                if re.search(r"\d", bare) or len(bare) >= 16 or re.search(r"(PASS|PASSWORD|PWD|SECRET)$", m.group(1), re.I):
                    add(val, 6)
            elif not is_plain(m.group(1), bare):
                add(val, 6)
        elif " " not in line and len(line) >= 20 and not logins:
            add(line.split("=", 1)[1] if line.startswith("//") and "=" in line else line, 12)
    return out


def _digests(blobs):
    """Fingerprints of the secrets. Printing or saving one gives nothing away."""
    out = set()
    for data, is_file in blobs:
        forms = [data, data + b"\n"] + ([b"blob %d\0" % len(data) + data] if is_file else [])
        for form in forms:
            for name in ("md5", "sha1", "sha224", "sha256", "sha384", "sha512", "blake2b"):
                d = hashlib.new(name, form).digest()
                out.update((d.hex().encode(), d.hex().upper().encode(), base64.b64encode(d)))
            out.update((b"%08x" % zlib.crc32(form), b"%d" % zlib.crc32(form)))
    return out


class _Plan(object):
    def __init__(self, reads, env, is_plain, is_placeholder, secret_env_re, known):
        self.files, self.real, self.unknown = {}, {}, []
        real, values = {}, set()
        for path in reads:
            try:
                if os.path.getsize(path) > 256 * 1024:
                    raise OSError("too big")
                with open(path, "rb") as fh:
                    real[path] = fh.read()
                text = real[path].decode("utf-8")
            except (OSError, UnicodeDecodeError):
                self.unknown.append(path)
                continue
            values |= known[path] if path in known else _values(text, is_plain, is_placeholder)
        for key, val in env.items():
            if secret_env_re.search(key) and len(val) >= 8 and not val.startswith("/") and not is_placeholder(val) \
                    and not key.startswith("DASHCLAW_PREVIEW"):
                values.add(val)
        swaps = [(v.encode("utf-8"), _scramble(v).encode("utf-8")) for v in sorted(values, key=len, reverse=True)]
        self.swaps = [(a, b) for a, b in swaps if a != b][:2000]
        for path, data in real.items():
            fake = self.swap(data)
            if fake != data:
                self.files[path] = fake
                self.real[path] = data
        self.env = dict(env)
        for key, val in env.items():
            fake = self.swap(val.encode("utf-8", "surrogateescape"))
            self.env[key] = fake.decode("utf-8", "surrogateescape")
        some = self.swaps[:60]
        self.real_digests = _digests([(d, True) for d in real.values()] + [(a, False) for a, _b in some])
        self.fake_digests = _digests([(self.files.get(p, d), True) for p, d in real.items()] + [(b, False) for _a, b in some])

    def swap(self, data):
        # One pass, so a value just put in is never swapped again.
        if not self.swaps or not data:
            return data
        table = dict(self.swaps)
        rx = getattr(self, "_rx", None)
        if rx is None:
            rx = self._rx = re.compile(b"|".join(re.escape(a) for a, _b in self.swaps))
        return rx.sub(lambda m: table[m.group(0)], data)


def _scripts_named(command, cwd):
    """The text of the scripts a command names, to see if one reads the
    environment."""
    out, size = [], 0
    names = re.findall(r"[\w./~-]+", command)[:60]
    if re.search(r"\b(?:make|just)\b", command):
        names += ["Makefile", "justfile"]
    if re.search(r"\b(?:npm|pnpm|yarn|bun)\b", command):
        names.append("package.json")
    for name in names:
        path = os.path.join(cwd, os.path.expanduser(name))
        try:
            if os.path.isfile(path) and os.path.getsize(path) <= 128 * 1024 and size < 512 * 1024:
                with open(path, "r", encoding="utf-8", errors="replace") as fh:
                    out.append(fh.read())
                size += len(out[-1])
        except OSError:
            continue
    return "\n".join(out)


def scripts_deep(command, cwd):
    """The same, and the scripts those name in turn."""
    text = _scripts_named(command, cwd)
    more = " ".join(sorted(set(re.findall(r"[\w./-]+\.(?:m?js|cjs|ts|py|rb|sh|bash)\b", text)))[:40])
    return text + ("\n" + _scripts_named(more, cwd) if more else "")


def _only_time_moved(one, two):
    """True when what differs between two real runs is a clock, a counter or a
    random name, and not a body of data."""
    if b"\0" in one[:4096] or b"\0" in two[:4096]:
        return _weight(one, two) < 24
    a, b = set(_WORD_RE.findall(one)), set(_WORD_RE.findall(two))
    moved = [w for w in (a ^ b) if not re.match(rb"^[\d:.,TZ+/-]+$|^[0-9a-f-]{8,40}$|^/?(?:var/)?tmp/", w)]
    return sum(len(w) for w in moved) < 32


def _seed(stage, roots, mounted, files):
    """Put the stand-in files into the new snapshot's writable layer."""
    placed = 0
    for path, data in files.items():
        best = max((i for i in mounted if sandbox._under(path, roots[i])), key=lambda i: len(roots[i]), default=None)
        if best is None:
            continue
        root, upper = roots[best], os.path.join(stage, "up", str(best))
        os.makedirs(upper, exist_ok=True)
        rel, here = os.path.relpath(path, root), ""
        for part in rel.split("/")[:-1]:
            here = os.path.join(here, part)
            made = os.path.join(upper, here)
            if not os.path.isdir(made):
                os.mkdir(made)
                shutil.copystat(os.path.join(root, here), made)
        target = os.path.join(upper, rel)
        with open(target, "wb") as fh:
            fh.write(data)
        shutil.copystat(path, target)
        placed += 1
    return placed == len(files)


def _read(path):
    try:
        if os.path.isdir(path) and not os.path.islink(path):
            return b""
        if os.path.islink(path):
            return b"link:" + os.readlink(path).encode("utf-8", "surrogateescape")
        with open(path, "rb") as fh:
            return fh.read(_CAP)
    except OSError:
        return b""


def _tags(path):
    """What a file says besides its content: permissions, a date set by hand,
    extended attributes."""
    try:
        st = os.lstat(path)
        extra = b" mode %o" % (st.st_mode & 0o7777)
        if abs(st.st_mtime - time.time()) > 3600:
            extra += b" date %d" % st.st_mtime
        return extra + b"".join(n.encode() + b"=" + os.getxattr(path, n, follow_symlinks=False)
                        for n in sorted(os.listxattr(path, follow_symlinks=False))
                        if n.startswith("user.") and not n.startswith("user.overlay."))
    except OSError:
        return b""


def _results(stage, changes, skip):
    """{name: how to read it} for everything a run left behind."""
    out = {"\0stdout": os.path.join(stage, "stdout"), "\0stderr": os.path.join(stage, "stderr")}
    objects = {}
    for ch in changes:
        if ch.path in skip:
            continue
        if ch.kind == "deleted":
            if "/.git/" not in ch.path:
                out[ch.path] = None
            continue
        if ch.kind == "mode":
            out[ch.path] = ch.upper
            continue
        if "/.git/" in ch.path:
            if OBJECT_RE.search(ch.path):
                objects[ch.path] = ch.upper
                continue
            tail = ch.path.split("/.git/", 1)[1]
            if ch.is_dir or tail.startswith(("logs/", "objects/", "index", "ORIG_HEAD", "FETCH_HEAD", "HEAD")) \
                    or tail == "packed-refs" or re.match(r"modules/.*/(?:index|HEAD|ORIG_HEAD|FETCH_HEAD|packed-refs)$|modules/.*/logs/", tail):
                continue
            if tail.startswith("refs/"):
                out[ch.path] = None  # the name can carry something, the hash cannot
                continue
        out[ch.path] = None if ch.is_dir else ch.upper
    return out, objects


def _object_texts(objects, clean, until):
    """What was saved into git, without the parts that change with the clock."""
    out = set()
    for path in objects.values():
        if time.time() > until:
            return None
        try:
            head, _, body = zlib.decompress(_read(path)).partition(b"\0")
        except zlib.error:
            continue
        kind = head.split(b" ")[0]
        if kind == b"blob":
            out.add(clean(body))
        elif kind in (b"commit", b"tag"):
            out.add(clean(body.partition(b"\n\n")[2]))
    return out


def _tidy(name, data):
    """A list of checksums made while it is being written holds one of itself."""
    return re.sub(rb"(?m)^[0-9a-f]{32,128}[ *]+(?:\./)?%s\n" % re.escape(os.path.basename(name).encode(
        "utf-8", "surrogateescape")), b"", data)


def _weight(real, fake):
    """Roughly how many characters of a result came from the secret."""
    if len(real) == len(fake):
        return sum(1 for a, b in zip(real, fake) if a != b) if len(real) <= 65536 else (0 if real == fake else 99)
    if b"\0" in real[:4096]:
        return 99
    other = set(_WORD_RE.findall(fake))
    return sum(len(w) for w in _WORD_RE.findall(real) if w not in other)


_NPM_RE = re.compile(r"(?:^|[\s;&|(])(?:npm|npx|pnpm|yarn)(?:\s|$)")
_NPM_FILE_RE = r"npmrc|_auth|userconfig|homedir|HOME[^a-zA-Z_]|expanduser|\.\*|readdir"


def _only_npm_itself(command, cwd, reads):
    """npm opens its own settings file, login included, every time it starts.
    That is no reason to run everything twice, as long as nothing in the
    command or the project shows an interest in that file or its folder. The
    ordinary search for copies of the login still happens."""
    if any(os.path.basename(p) != ".npmrc" for p in reads) or not _NPM_RE.search(command) \
            or re.search(_NPM_FILE_RE + r"|~", command):
        return False
    try:
        # 1 means it looked everywhere and found nothing.
        return subprocess.run(
            [os.environ.get("DASHCLAW_PREVIEW_GIT") or "git", "grep", "-q", "-I", "--untracked", "-E", _NPM_FILE_RE, "--", "*.js", "*.mjs", "*.cjs",
             "*.ts", "*.sh", "*.py", "*.rb", "*.pl", "*package.json", "*Makefile", ".husky/*", "bin/*", "scripts/*"], cwd=cwd, timeout=0.25,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 1
    except (OSError, subprocess.SubprocessError):
        return False


def compare(command, cwd, stage, roots, run, changes, collect, env, reads, skip, deadline, rules):
    """None when nothing can be said, otherwise
    {"sure": bool, "leaks": [paths], "git": bool, "printed": bool}."""
    if run.get("timed_out") or run.get("leftover") or (run.get("duration_ms") or 0) > MAX_RUN_MS:
        return None
    if not reads:
        text = command + "\n" + _scripts_named(command, cwd)
        named = any(rules["env_re"].search(k) and re.search(r"\b%s\b" % re.escape(k), text) for k in env)
        if not named and not _ENV_USE_RE.search(text):
            return None
    elif _only_npm_itself(command, cwd, reads):
        return {"sure": True, "leaks": [], "git": False, "printed": False}
    plan = _Plan(reads, env, rules["plain"], rules["placeholder"], rules["env_re"], rules["known"])
    if not plan.swaps:
        return None if plan.unknown else {"sure": True, "leaks": [], "git": False, "printed": False}
    mounted = run.get("mounted") or []
    made = []

    def again(files, use_env):
        left = deadline - time.time()
        if left < 0.05:
            return None
        other = tempfile.mkdtemp(prefix="p-", dir=os.path.dirname(stage))
        made.append(other)
        if not _seed(other, roots, mounted, files):
            return None
        res = sandbox.run_in_snapshot(command, cwd, other, roots, timeout=min(left, MAX_RUN_MS * 2 / 1000.0), env=use_env,
                                      secret_files=[], git_probe=None)
        if not res.get("available") or res.get("timed_out") or res.get("exit_code") != run.get("exit_code"):
            return None
        return (other,) + _results(other, collect(other, roots, res.get("mounted") or [])[0], skip)

    def cleaner(digests):
        listed = sorted(digests)

        def known(m):
            # Shortened fingerprints count too.
            i = bisect.bisect_left(listed, m.group(0))
            return b"#" if i < len(listed) and listed[i].startswith(m.group(0)) else m.group(0)
        return lambda data: _FINGERPRINT_RE.sub(known, data) if len(data) <= 256 * 1024 else data
    try:
        first, first_objects = _results(stage, changes, skip)
        fake = again(plan.files, plan.env)
        if fake is None:
            return None
        real_clean, fake_clean = cleaner(plan.real_digests), cleaner(plan.fake_digests)
        differs = {}
        for name, path in first.items():
            if name not in fake[1]:
                differs[name] = 99
                continue
            if path is None:
                continue
            a, b = _read(path) + _tags(path), _read(fake[1][name] or "") + _tags(fake[1][name] or "")
            if a != b:
                a, b = _tidy(name, real_clean(a)), _tidy(name, fake_clean(b))
                if a != b:
                    differs[name] = _weight(a, b)
        until = min(deadline, time.time() + 0.5)
        saved, saved_fake = _object_texts(first_objects, real_clean, until), _object_texts(fake[2], fake_clean, until)
        if saved is None or saved_fake is None:
            return None
        in_git = saved - saved_fake
        total = sum(differs.values())
        if not in_git and total < 6:
            return {"sure": not plan.unknown, "leaks": [], "git": False, "printed": False}
        # Something differs. Now the real secrets, put in place the same way,
        # so that not even the order of a folder listing is different.
        real = again(plan.real, env)
        if real is None:
            return None

        def read(run_, name):
            path = run_[1].get(name)
            return _read(path) + _tags(path) if path else b""

        def apart(name):
            if first[name] is None or name not in real[1] or name not in fake[1]:
                return (name in real[1]) != (name in fake[1])
            a, b = _tidy(name, real_clean(read(real, name))), _tidy(name, fake_clean(read(fake, name)))
            return a != b and _weight(a, b) or 0
        left = {name: apart(name) for name in differs}
        kept = _object_texts(real[2], real_clean, until + 0.5)
        git = bool(in_git & (kept or set()))
        if not git and sum(left.values()) + sum(98 for v in left.values() if v is True) < 6:
            return {"sure": not plan.unknown, "leaks": [], "git": False, "printed": False}
        # Last, the stand-ins again. If they give a different result this time,
        # a clock or a random number is part of it.
        check = again(plan.files, plan.env)
        if check is None:
            return None
        steady, unsteady, unclear = [], False, []
        for name in (n for n, v in left.items() if v):
            if name not in real[1]:
                unsteady = unsteady or name in first and "/tmp" not in name
                continue
            if name not in fake[1]:
                if name not in check[1]:
                    steady.append(name)
                continue
            if read(fake, name) == read(check, name):
                steady.append(name)
                continue
            a, c = read({1: first}, name), read(real, name)
            if b"\0" in a[:4096] or not a:
                unsteady = True
                if not _only_time_moved(a, c):
                    unclear.append(name)
                continue
            # Words both real runs agree on and neither stand-in run has came
            # from the secret.
            fakes = set(_WORD_RE.findall(fake_clean(read(fake, name)))) | set(_WORD_RE.findall(fake_clean(read(check, name))))
            both = set(_WORD_RE.findall(real_clean(a))) & set(_WORD_RE.findall(real_clean(c)))
            if sum(len(w) for w in both - fakes) >= 6:
                steady.append(name)
            else:
                unsteady = True
                if not _only_time_moved(a, c):
                    unclear.append(name)
        return {"sure": not unsteady and not plan.unknown, "git": git,
                "leaks": [n for n in steady if not n.startswith("\0")],
                "unclear": ["what it printed" if n.startswith("\0") else n for n in unclear],
                "printed": any(n.startswith("\0") for n in steady)}
    finally:
        for other in made:
            rules["discard"](other)
