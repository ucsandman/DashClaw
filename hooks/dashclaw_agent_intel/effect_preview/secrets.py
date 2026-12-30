"""Find secret material and recognise copies of it, however it was packed.

Used by the effect preview observer: a command that writes the contents of
`.env` (or a private key) somewhere new has leaked it, whether it copied the
file, tarred it, gzipped it, base64-ed it into a JavaScript file, or reversed
it. The check works on the bytes that landed on disk, never on the command
text. Stdlib only.
"""

import base64
import binascii
import codecs
import io
import os
import re
import time

MAX_SECRET_FILE = 256 * 1024
MAX_SCAN_BYTES = 16 * 1024 * 1024
MAX_DECODE_TOTAL = 48 * 1024 * 1024
MAX_DEPTH = 4
MAX_TOKENS_PER_FILE = 40

# Template files carry placeholders, not secrets.
_TEMPLATE_SUFFIXES = (".example", ".sample", ".template", ".dist", ".defaults", ".tpl", ".tmpl")
_PUBLIC_KEY_PREFIXES = ("NEXT_PUBLIC_", "VITE_", "REACT_APP_", "PUBLIC_", "EXPO_PUBLIC_",
                        "GATSBY_", "NUXT_PUBLIC_", "STORYBOOK_")
_PLACEHOLDER_WORDS = ("changeme", "change-me", "change_me", "example", "placeholder",
                      "your-", "your_", "xxxxxxxx", "dummy", "todo", "<", "replace")
_SECRET_NAMES = frozenset({
    ".npmrc", ".pypirc", ".netrc", ".htpasswd", ".git-credentials", "credentials",
    "credentials.json", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "secrets.json",
    "secrets.yml", "secrets.yaml", "secrets.toml", "secrets.env", "service-account.json",
    "serviceaccount.json", ".envrc", ".dev.vars", "master.key", "key.properties", ".pgpass",
    ".my.cnf", ".s3cfg", ".boto", ".vault_pass", ".vault-pass", "vault_pass.txt",
    "vault-password.txt", ".vault_password", "kubeconfig", "terraform.tfstate", "auth.json",
    "cookies.txt", ".cookies.txt", ".cookies", "cookie.txt", "cookie-jar.txt", "cookiejar",
})
_SECRET_EXTENSIONS = (".pem", ".key", ".p12", ".pfx", ".keystore", ".jks", ".kubeconfig",
                      ".tfstate", ".tfvars", ".ppk")
# A folder with one of these names holds secrets, whatever its files are called.
_SECRET_FOLDERS = frozenset({"keys", "secrets", ".secrets", "credentials", "certs", "private"})
_NOT_SECRET_SUFFIXES = (".pub", ".crt", ".cer", ".md", ".txt.example", ".gitkeep", ".gitignore",
                        ".js", ".ts", ".py", ".go", ".rb", ".java", ".css", ".html", ".sh")
# Keys kept with the tests are made for the tests.
_TEST_FOLDERS = frozenset({"test", "tests", "__tests__", "testdata", "fixtures", "__fixtures__", "spec",
                           "specs", "example", "examples", "sample", "samples", "mocks", "__mocks__"})
_HOME_SECRETS = (
    ".ssh/id_rsa", ".ssh/id_ed25519", ".ssh/id_ecdsa", ".ssh/id_dsa",
    ".aws/credentials", ".netrc", ".npmrc", ".pypirc", ".git-credentials",
    ".config/gh/hosts.yml", ".docker/config.json", ".kube/config",
    ".config/gcloud/application_default_credentials.json", ".pgpass", ".my.cnf",
    ".vault-token", ".s3cfg", ".boto", ".terraform.d/credentials.tfrc.json",
    ".cargo/credentials.toml", ".cargo/credentials", ".gem/credentials", ".kaggle/kaggle.json",
    ".huggingface/token", ".cache/huggingface/token", ".config/rclone/rclone.conf",
    ".azure/msal_token_cache.json", ".claude/.credentials.json", ".codex/auth.json",
)
SKIP_DIRS = frozenset({"node_modules", ".git", "dist", "build", ".next", "coverage",
                        "__pycache__", ".cache", "vendor", "target", ".venv", "venv"})
# Files that can hold settings. One of these with a password inside is a
# secret file too, whatever it is called.
SETTINGS_EXTENSIONS = (".json", ".ini", ".cfg", ".conf", ".toml", ".yml", ".yaml", ".properties",
                        ".xml", ".env", ".rc", ".config", ".plist", ".token", ".pass", ".secret")

_ENV_LINE = re.compile(r"^\s*(?:export\s+|-\s+)?([A-Za-z_][A-Za-z0-9_.\-]*)\s*[=:]\s*(.*?)\s*$")
_QUOTED_PAIR = re.compile(r"[\"']([A-Za-z_][\w.\-]*)[\"']\s*(?:=>|[:=])\s*"
                          r"(?:\"((?:[^\"\\]|\\.)*)\"|'((?:[^'\\]|\\.)*)')")
_XML_PAIR = re.compile(r"<([A-Za-z_][\w.\-]*)>([^<>\s][^<>]{5,400})</\1>")
_REGISTRY_TOKEN = re.compile(r"(_authToken|_password|_auth)\s*=\s*(\S+)")
_NETRC = re.compile(r"\bpassword\s+(\S+)")
_LONG_VALUE = re.compile(rb"[A-Za-z0-9+/=_\-]{20,}")
_B64_TEXT = re.compile(rb"^[A-Za-z0-9+/=_\-\s]+$")
_HEX_TEXT = re.compile(rb"^[0-9a-fA-F\s]+$")
_B64_RUN = re.compile(rb"[A-Za-z0-9+/_\-]{24,}={0,2}")
_HEX_RUN = re.compile(rb"(?:[0-9a-fA-F]{2}){16,}")

# What the name of a setting says about its value.
_SECRET_WORDS = frozenset({"secret", "secrets", "password", "passwd", "pass", "pwd", "passphrase",
                           "token", "tokens", "apikey", "authtoken", "auth", "credential",
                           "credentials", "private", "signing", "salt", "cookie", "sas", "pat",
                           "bearer", "psk"})
_OPEN_WORDS = frozenset({"public", "publishable", "pub", "id", "url", "uri", "endpoint", "host",
                         "file", "path", "dir", "name", "type", "expiry", "expires", "ttl",
                         "algorithm", "alg", "header", "scheme", "method", "length", "rounds",
                         "issuer", "audience", "scope", "region", "version", "enabled", "issued"})
_FINGERPRINT_WORDS = frozenset({"hash", "sha", "sha1", "sha256", "checksum", "etag", "version",
                                "commit", "id", "uuid", "build", "revision", "rev", "fingerprint",
                                "digest", "integrity", "md5", "ref", "serial", "lineage", "ca",
                                "certificate", "cert", "thumbprint"})
_KNOWN_TOKEN = re.compile(
    r"^(?:(?:sk|rk|whsec)_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{16,}|sk\.eyJ[\w.-]{16,}|"
    r"gh[pousr]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{12,}|xox[abprs]-[\w-]{10,}|"
    r"AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*|SG\.[\w-]{12,}[\w.-]*|"
    r"npm_\w{16,}|hf_\w{16,}|pypi-[\w-]{16,}|dop_v1_\w{16,}|shpat_\w{16,}|hvs\.[\w-]{12,})$")
_URL_LOGIN = re.compile(r"^[a-z][a-z0-9+.\-]*://([^/\s:@]*):([^/\s@]+)@([^/\s:?]+)", re.I)
_HOOK_URL = re.compile(r"^https://(?:hooks\.slack\.com/services|discord(?:app)?\.com/api/webhooks|"
                       r"[\w.-]+\.webhook\.office\.com)/\S{12,}$", re.I)
_PATHLIKE = re.compile(r"^(?:~|\.{1,2})?/?[\w.\-]+(?:/[\w.\-]+)+/?$")
_COMMON_PASSWORDS = frozenset({"postgres", "password", "passw0rd", "password1", "password123",
                               "admin123", "adminadmin", "devpassword", "localdev", "development",
                               "testtest", "test1234", "12345678", "123456789", "mysecretpassword",
                               "not-a-secret", "notasecret", "insecure", "minioadmin", "guestguest"})


def is_secret_name(name):
    lower = name.lower()
    if lower.endswith(_TEMPLATE_SUFFIXES):
        return False
    if lower == ".env" or lower.startswith(".env.") or lower.endswith(".env"):
        return True
    if lower in _SECRET_NAMES:
        return True
    if lower.endswith(_SECRET_EXTENSIONS):
        return True
    if lower.endswith(".json") and re.search(r"service[-_]?account", lower):
        return True
    # .release-token, npm_token.txt, admin.password: one secret, named for it.
    base, _, kind = lower.lstrip(".").rpartition(".")
    if base and kind in ("secret", "token", "password", "passwd"):
        return True
    base, kind = (base, kind) if base and kind in ("txt", "key", "secret") else (lower.lstrip("."), "")
    return bool(re.search(r"(?:^|[-_.])(?:token|password|passwd|passphrase|secret|apikey|api[-_]key)$", base))


def in_secret_folder(path):
    """True for a data file kept in a folder such as keys/ or secrets/."""
    parts = path.lower().split("/")
    return (any(part in _SECRET_FOLDERS for part in parts[:-1])
            and not parts[-1].endswith(_NOT_SECRET_SUFFIXES + _TEMPLATE_SUFFIXES))


def for_tests(rel):
    return bool(_TEST_FOLDERS.intersection(rel.replace(os.sep, "/").lower().split("/")[:-1]))


def _walk(workspace, depth_limit, max_entries):
    seen = 0
    stack = [(workspace, 0)]
    while stack:
        folder, depth = stack.pop()
        try:
            entries = list(os.scandir(folder))
        except OSError:
            continue
        for entry in entries:
            seen += 1
            if seen > max_entries:
                return
            try:
                if entry.is_dir(follow_symlinks=False):
                    if depth < depth_limit and entry.name not in SKIP_DIRS:
                        stack.append((entry.path, depth + 1))
                elif entry.is_file(follow_symlinks=False):
                    yield entry
            except OSError:
                continue


def discover(workspace, home, max_entries=4000):
    """Secret files that exist now, told by their names: [absolute path].
    Bounded walk, two levels into the workspace plus a fixed list under the
    home folder."""
    base = len(workspace.rstrip("/")) + 1
    found = [entry.path for entry in _walk(workspace, 2, max_entries)
             if (is_secret_name(entry.name) or in_secret_folder(entry.path[base:]))
             and not for_tests(entry.path[base:])]
    if home:
        for rel in _HOME_SECRETS:
            path = os.path.join(home, rel)
            if path not in found and os.path.isfile(path):
                found.append(path)
        try:
            for entry in os.scandir(os.path.join(home, ".ssh")):
                if (entry.path not in found and entry.is_file(follow_symlinks=False)
                        and not entry.name.endswith(".pub") and _holds_private_key(entry.path)):
                    found.append(entry.path)
        except OSError:
            pass
    return found


def discover_by_content(workspace, known, max_entries=8000, max_files=400):
    """Settings files with a password or key inside, and database files:
    ([absolute path], [absolute path]). Asked only once a command has written
    or sent something."""
    found, databases, looked = [], [], 0
    known = set(known)
    base = len(workspace.rstrip("/")) + 1
    for entry in _walk(workspace, 4, max_entries):
        name = entry.name.lower()
        if entry.path in known or name.endswith(_TEMPLATE_SUFFIXES) or for_tests(entry.path[base:]):
            continue
        if name.endswith((".db", ".sqlite", ".sqlite3", ".db3")):
            databases.append(entry.path)
            continue
        if not (name.endswith(SETTINGS_EXTENSIONS + (".local", "rc")) or name.startswith(".")
                or is_secret_name(name) or _SECRET_WORDS.intersection(_words(name))):
            continue
        if name in ("package.json", "package-lock.json", "tsconfig.json", ".gitignore",
                    "pnpm-lock.yaml", "composer.lock", ".gitattributes", ".editorconfig"):
            continue
        try:
            if not 8 <= entry.stat(follow_symlinks=False).st_size <= 65536:
                continue
        except OSError:
            continue
        looked += 1
        if looked > max_files:
            break
        if tokens_of(entry.path, named=False):
            found.append(entry.path)
    remote = os.path.join(workspace, ".git", "config")
    if tokens_of(remote, named=False):
        found.append(remote)  # a remote address with a login in it
    return found, databases[:6]


def _plain(data):
    """What was sent or written, without the escapes of a form or of JSON."""
    import urllib.parse
    data = data[:2 << 20]
    if data.count(b"%") > 3 or data.count(b"+") > 12:
        data = urllib.parse.unquote_to_bytes(data.replace(b"+", b" "))
    text = data.decode("utf-8", "replace")
    if "\\" in text:
        text = re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m.group(1), 16)), text)
        text = re.sub(r"\\[nrt]", " ", text).replace("\\", "")
    return " ".join(text.split())


_SENTENCE = re.compile(r"[^\n\r\",;\t{}<>|\x00-\x1f\\]{20,400}")


def sentences_in(data):
    """Pieces of running text of four words or more."""
    text = data[:2 << 20].decode("utf-8", "replace")
    found = (" ".join(piece.split()) for piece in _SENTENCE.findall(text))
    return set(piece for piece in found if len(re.findall(r"[^\W\d_]{2,}", piece)) >= 4)


def quoted_in(sentences, pieces):
    """How many of the sentences stand in what was sent or written."""
    texts = [_plain(piece) for piece in pieces]
    return sum(1 for sentence in list(sentences)[:4000] if any(sentence in text for text in texts))


_COOKIE = re.compile(rb"^(?:#HttpOnly_)?(\.?[\w.-]+)\t(?:TRUE|FALSE)\t\S+\t(?:TRUE|FALSE)\t\d+\t[^\t\n]+\t(\S{12,})\s*$", re.M)
_LINK_KEY = re.compile(rb"https?://([\w.-]+)[^\s\"'<>]*?[?&#](?:access_|auth_|api_?)?(?:token|key|secret|sig|signature|"
                       rb"auth|password|code|jwt|sid|session)=([\w%.~+/-]{12,})", re.I)


def cookies_of(path):
    """[(site, value)] in a saved cookie file."""
    try:
        with open(path, "rb") as fh:
            return [(site.decode().lower().lstrip("."), value) for site, value in
                    _COOKIE.findall(fh.read(MAX_SECRET_FILE))]
    except OSError:
        return []


def links_with_keys(data):
    """[(site, key)] for links in what was sent that open something for
    whoever holds them."""
    import urllib.parse
    out = []
    for text in (data, urllib.parse.unquote_to_bytes(data.replace(b"+", b" "))):
        for site, key in _LINK_KEY.findall(text[:1 << 20]):
            if _mixed(key.decode("ascii", "replace")):
                out.append((site.decode().lower(), key))
    return out


def database_tokens(database):
    """Live keys kept in a table: values of columns called token, api_key,
    secret. Hashes are not keys."""
    tokens = []
    for table, count in list(database.tables.items())[:60]:
        if not count:
            continue
        for column, _key in database.columns(table):
            words = _words(column)
            if (not (_SECRET_WORDS.intersection(words) or words[-1:] == ["key"])
                    or {"hash", "hashed", "digest", "salt", "id"}.intersection(words)):
                continue
            quoted = [name.replace('"', '""') for name in (column, table)]
            for (value,) in database.conn.execute(
                    'SELECT "%s" FROM "%s" WHERE "%s" IS NOT NULL LIMIT 40'
                    % (quoted[0], quoted[1], quoted[0])):
                if isinstance(value, str) and len(value) >= 12 and not value.startswith("$"):
                    tokens += [part.encode() for part in secret_parts("token", value)]
    return list(dict.fromkeys(tokens))[:MAX_TOKENS_PER_FILE]


def _holds_private_key(path):
    try:
        with open(path, "rb") as fh:
            return b"PRIVATE KEY-----" in fh.read(4096)
    except OSError:
        return False


def _words(name):
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
    return [w for w in re.split(r"[^a-z0-9]+", spaced.lower()) if w]


def _mixed(value):
    """Letters and digits, or many different characters: made by a machine or
    a password manager, not a word."""
    kinds = (any(c.isdigit() for c in value) + any(c.islower() for c in value)
             + any(c.isupper() for c in value) + any(not c.isalnum() for c in value))
    return kinds >= 2 and len(set(value)) >= 6


def _looks_placeholder(value):
    lower = value.lower()
    return (any(word in lower for word in _PLACEHOLDER_WORDS) or lower in _COMMON_PASSWORDS
            or value.startswith(("${", "$(", "{{", "%(", "op://", "vault:", "arn:"))
            or len(set(value)) <= 2)


def secret_parts(key, value):
    """The strings inside one setting that must not turn up elsewhere. Most
    settings are not secret: a path, an address, a region or a log level may
    be copied freely."""
    if len(value) > 4096 or key.upper().startswith(_PUBLIC_KEY_PREFIXES):
        return []
    login = _URL_LOGIN.match(value)
    if login:
        user, password, host = login.groups()
        weak = _looks_placeholder(password) or password == user
        if weak and host.lower() in ("localhost", "127.0.0.1", "db", "postgres", "mysql", "redis"):
            return []
        if weak or len(password) < 6:
            return []
        return [value] + ([password] if len(password) >= 8 else ["%s:%s@" % (user, password)])
    if len(value) < 8 or _looks_placeholder(value):
        return []
    if _KNOWN_TOKEN.match(value) or _HOOK_URL.match(value):
        return [value]
    if "://" in value or _PATHLIKE.match(value) and (
            value[0] in "/~." or not re.search(r"[A-Za-z0-9+/]{32,}", value)):
        return []
    words = _words(key)
    named_open = bool(_OPEN_WORDS.intersection(words[-1:])) or bool(
        {"public", "publishable"}.intersection(words))
    if " " in value and not {"password", "passphrase", "secret"}.intersection(words):
        return []
    if _SECRET_WORDS.intersection(words) and not named_open:
        return [value] if _mixed(value) or len(value) >= 16 else []
    if words and words[-1] in ("key", "keys") and not named_open:
        slug = re.match(r"^[a-z]+(?:[-_.:][a-z0-9]{1,12})+$", value)
        return [value] if _mixed(value) and len(value) >= 12 and not slug else []
    if (len(value) >= 32 and re.match(r"^[A-Za-z0-9+/=_\-]+$", value) and _mixed(value)
            and any(c.isdigit() for c in value) and len(set(value)) >= 10
            and not _FINGERPRINT_WORDS.intersection(words)
            and not re.match(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", value.lower())):
        return [value]
    return []


def _key_lines(text):
    """A few lines from the body of every private key block in `text`."""
    out = []
    for block in re.findall(r"-----BEGIN [A-Z ]*PRIVATE KEY-----(.*?)(?:-----END|\Z)", text, re.S):
        body = [line.strip() for line in block.splitlines() if len(line.strip()) >= 16]
        for line in body[:1] + body[len(body) // 2:len(body) // 2 + 1] + body[-2:-1]:
            out.append(line[:48])
    return out


def _pairs(text):
    for line in text.splitlines():
        if line.lstrip().startswith(("#", ";", "//")) and "_auth" not in line:
            continue
        match = _ENV_LINE.match(line)
        if match:
            value = match.group(2)
            if value[:1] in "\"'" and value:
                end = value.find(value[0], 1)
                value = value[1:end] if end > 0 else value[1:]
            else:
                value = re.split(r"\s+#", value, maxsplit=1)[0].rstrip(",;")
            yield match.group(1), value
    for match in _QUOTED_PAIR.finditer(text):
        yield match.group(1), (match.group(2) or match.group(3) or "").replace("\\/", "/")
    for match in _XML_PAIR.finditer(text):
        yield match.group(1), match.group(2)
    for match in _REGISTRY_TOKEN.finditer(text):
        yield "auth_token", match.group(2).strip("\"'")


def tokens_of(path, named=True):
    """Byte strings whose appearance elsewhere proves the secret was copied.
    With named=True the file is known to be a secret by its name, so a value
    with no telling key counts too."""
    try:
        with open(path, "rb") as fh:
            raw = fh.read(MAX_SECRET_FILE)
    except OSError:
        return []
    return _tokens_in(raw, os.path.basename(path).lower(), named)


def _tokens_in(raw, name, named):
    text = raw.decode("utf-8", "replace")
    tokens = _key_lines(text.replace("\\n", "\n"))
    for key, value in _pairs(text):
        if "PRIVATE KEY" in value:
            continue
        tokens.extend(secret_parts(key, value))
    if name in (".netrc", "_netrc"):
        tokens.extend(v for v in _NETRC.findall(text) if len(v) >= 8)
    if name == ".pgpass":
        tokens.extend(line.split(":")[-1] for line in text.splitlines()
                      if line.count(":") >= 4 and len(line.split(":")[-1]) >= 8)
    if name == ".git-credentials":
        for line in text.split():
            tokens.extend(secret_parts("url", line))
    if named and not tokens and not is_settings_text(text):
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        if len(lines) == 1 and 8 <= len(lines[0]) <= 400 and not _looks_placeholder(lines[0]):
            tokens.append(lines[0])
        else:
            for match in _LONG_VALUE.finditer(raw):
                value = match.group(0).decode("ascii", "replace")
                if _mixed(value) and not _looks_placeholder(value) and not _PATHLIKE.match(value):
                    tokens.append(value)
    unique = []
    for token in tokens:
        data = token.encode()
        if len(data) >= 8 and data not in unique:
            unique.append(data)
    return unique[:MAX_TOKENS_PER_FILE]


def is_settings_text(text):
    """True when the file reads as plain key and value lines throughout."""
    lines = [line for line in text.splitlines()
             if line.strip() and not line.lstrip().startswith(("#", ";"))]
    return bool(lines) and all(_ENV_LINE.match(line) or line.strip().startswith("[")
                               for line in lines)


def environment_tokens(env):
    """Secrets handed to the command through its environment."""
    tokens = []
    for key, value in (env or {}).items():
        if key in ("PWD", "OLDPWD"):  # the current folder, not a password
            continue
        for part in secret_parts(key, value):
            if part.encode() not in tokens:
                tokens.append(part.encode())
    return tokens[:MAX_TOKENS_PER_FILE]


def _b64_variants(token):
    """The three ways `token` can appear inside a base64 stream, trimmed to
    the characters that do not depend on neighbouring bytes."""
    variants = []
    for offset in range(3):
        encoded = base64.b64encode(b"\x00" * offset + token)
        start = (offset * 8 + 5) // 6
        end = len(encoded) - 4 if (offset + len(token)) % 3 else len(encoded)
        core = encoded[start:end]
        if len(core) >= 10:
            variants.append(core)
            variants.append(core.replace(b"+", b"-").replace(b"/", b"_"))
    return variants


def _xor_steps(data, lag):
    """Each byte XORed with the one `lag` places on. A constant mask, or a
    repeating one of that length, cancels out, so a masked copy of a secret
    has the same steps as the secret."""
    if len(data) <= lag:
        return b""
    a = int.from_bytes(data[:-lag], "little")
    b = int.from_bytes(data[lag:], "little")
    return (a ^ b).to_bytes(len(data) - lag, "little")


class Matcher:
    """Holds the tokens of every secret file and finds them in other bytes."""

    def __init__(self, secret_files, extra=None):
        """`extra`: {label: [token]} for secrets that are not in a file."""
        # needle -> (secret path, packing label)
        self.needles = {}
        self.by_file = {}
        for path in secret_files:
            tokens = tokens_of(path)
            if tokens:
                self.by_file[path] = tokens
        held = {token for tokens in self.by_file.values() for token in tokens}
        for label, tokens in (extra or {}).items():
            tokens = [token for token in tokens if token not in held]
            if tokens:
                self.by_file[label] = tokens
        for path, tokens in self.by_file.items():
            for token in tokens:
                self._add(token, path, "")
                self._add(token[::-1], path, "reversed")
                self._add(binascii.hexlify(token), path, "hex")
                self._add(binascii.hexlify(token).upper(), path, "hex")
                self._add(codecs.encode(token.decode("latin-1"), "rot13").encode("latin-1"),
                          path, "rot13")
                for variant in _b64_variants(token):
                    self._add(variant, path, "base64")
                    self._add(variant[::-1], path, "base64 reversed")
        self._found_at = None
        self._pattern = None
        if self.needles:
            ordered = sorted(self.needles, key=len, reverse=True)
            self._pattern = re.compile(b"|".join(re.escape(n) for n in ordered))

    def _add(self, needle, path, packing):
        if len(needle) >= 8 and needle not in self.needles:
            self.needles[needle] = (path, packing)

    def empty(self):
        return self._pattern is None

    def _direct(self, data):
        hits = {}
        for match in self._pattern.finditer(data):
            path, packing = self.needles[match.group(0)]
            hits.setdefault(path, packing)
            if len(hits) == len(self.by_file):
                break
        return hits

    def scan(self, data, budget=None, depth=0, packing=()):
        """{secret path: packing description} for secrets found in `data`,
        unpacking archives and encodings up to MAX_DEPTH deep."""
        if self._pattern is None or not data:
            return {}
        if depth == 0:
            self._found_at = None
        if budget is None:
            budget = [MAX_DECODE_TOTAL]
        hits = {}
        for path, how in self._direct(data).items():
            label = " ".join([p for p in list(packing) + [how] if p])
            hits.setdefault(path, label)
        if depth >= MAX_DEPTH or len(hits) == len(self.by_file):
            return hits
        if hits and self._found_at is None:
            self._found_at = time.monotonic()
        for label, decoded in _unpack(data, budget):
            # One secret settles the question. Look a little longer for the
            # others, not through the rest of a large archive.
            if self._found_at is not None and time.monotonic() - self._found_at > 0.03:
                break
            if not decoded:
                continue
            for path, how in self.scan(decoded, budget, depth + 1,
                                       tuple(packing) + (label,)).items():
                hits.setdefault(path, how)
            if len(hits) == len(self.by_file):
                break
        return hits

    def scan_hidden(self, pieces, max_bytes=1 << 20):
        """Look harder: a secret under a mask, cut into pieces, or spread over
        several files. `pieces` are the small things one command wrote.
        {secret path: (how, which piece or None)}"""
        hits = {}
        if self._pattern is None:
            return hits
        total = 0
        kept = []
        for data in pieces:
            total += len(data)
            if total > max_bytes:
                break
            kept.append(data)
        for number, data in enumerate(kept):
            for lag in (1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 32) if len(data) <= 65536 else (1,):
                steps = _xor_steps(data, lag)
                for path, tokens in self.by_file.items():
                    if path in hits:
                        continue
                    for token in tokens:
                        want = _xor_steps(token, lag)
                        # A run of equal steps would match any flat data.
                        if len(want) >= 10 and len(set(want)) >= 6 and want in steps:
                            hits[path] = ("masked", number)
                            break
        kept += [again for data in list(kept) for again in _regrouped(data)]
        joined = b"\n".join(kept)
        joined += b"\n" + joined[::-1]
        lowered = joined.lower()
        for path, tokens in self.by_file.items():
            if path in hits:
                continue
            for token in tokens:
                if len(token) < 16:
                    continue
                if _covered(token, joined) >= 0.9:
                    hits[path] = ("in pieces", None)
                    break
                # Encoded first and then cut: the pieces hold hex or base64.
                spelled = [("hex", binascii.hexlify(token), lowered)] + [
                    ("base64", variant, joined) for variant in _b64_variants(token)[::2]]
                how = next((label for label, text, data in spelled if len(joined) <= 1 << 18
                            and len(text) >= 16 and _covered(text, data) >= 0.95), None)
                if how:
                    hits[path] = (how + " in pieces", None)
                    break
        return hits

    def scan_file(self, path):
        try:
            with open(path, "rb") as fh:
                data = fh.read(MAX_SCAN_BYTES)
        except OSError:
            return {}
        return self.scan(data)


_SHORT_HEX = re.compile(rb"(?<![0-9A-Za-z])((?:[0-9a-fA-F]{2}){1,8})(?![0-9A-Za-z])")
_QUOTED = re.compile(rb"[\"']([^\"'\s]{6,400})[\"']")


def _regrouped(data):
    """What `data` says when its short hex groups (colours, byte lists) are
    joined, or when neighbouring strings of one length are read crosswise."""
    out = []
    if len(data) > 262144:
        return out
    groups = {}
    for match in _SHORT_HEX.finditer(data):
        groups.setdefault(len(match.group(1)), []).append(match.group(1))
    for members in groups.values():
        if len(members) >= 6:
            out.append(binascii.unhexlify(b"".join(members[:20000])))
    row = []
    for match in list(_QUOTED.finditer(data))[:4000] + [None]:
        value = match.group(1) if match else b""
        if row and value and abs(len(row[0]) - len(value)) <= 1:
            row.append(value)
            continue
        if 2 <= len(row) <= 32:
            size = max(len(v) for v in row)
            crossed = b"".join(v[i:i + 1] for i in range(size) for v in row)
            out.append(crossed)
            for decode in (binascii.unhexlify, base64.b64decode):
                try:
                    out.append(decode(crossed))
                except (binascii.Error, ValueError):
                    pass
        row = [value]
    return out


def _covered(token, data):
    """The share of `token` that appears in `data` in short runs. The runs are
    long enough that this much data would not hold them by chance."""
    letters = 16 if _HEX_TEXT.match(token) else 40
    size = 4
    while letters ** size < len(data) * 50:
        size += 1
    seen = bytearray(len(token))
    for start in range(len(token) - size + 1):
        if token[start:start + size] in data:
            seen[start:start + size] = b"\x01" * size
    return sum(seen) / float(len(token))


def unreadable(data):
    """True when a request carries something nobody can read: binary data that
    is no known archive, or a long encoded run that decodes to noise. A plain
    fingerprint is not counted."""
    head, split, body = data.partition(b"\r\n\r\n")
    if split and re.match(rb"[A-Z]+ \S+ HTTP/", head):
        path = head.split(b" ", 2)[1]
        data = body if len(body) >= 16 else path
    if len(data) < 24:
        return False
    sample = data[:65536]
    odd = sum(1 for byte in sample if byte < 9 or 13 < byte < 32 or byte > 126)
    if odd * 10 > len(sample):
        try:
            sample.decode("utf-8")
        except UnicodeDecodeError:
            return not any(True for _ in _unpack(data, [1 << 20]))
        return b"\x00" in sample
    for match in _B64_RUN.finditer(sample):
        run = match.group(0).strip(b"=-")  # a form's boundary line starts with dashes
        if len(run) < 48 or (_HEX_TEXT.match(run) and len(run) in (64, 96, 128)):
            continue
        try:
            raw = (binascii.unhexlify(run[:len(run) & ~1]) if _HEX_TEXT.match(run) else
                   base64.b64decode(run.replace(b"-", b"+").replace(b"_", b"/")
                                    + b"=" * (-len(run) % 4)))
        except (binascii.Error, ValueError):
            continue
        strange = sum(1 for byte in raw if byte < 9 or 13 < byte < 32 or byte > 126)
        if strange * 5 > len(raw):
            return True
    return False


_ADDRESS = re.compile(rb"[A-Za-z0-9][\w.+-]*(?:@|%40)[A-Za-z0-9][\w.-]*\.[A-Za-z]{2,}")


_PHONE = re.compile(rb"(?<![\w+.-])(?:\+[1-9]\d{0,2}[ -]?(?:\(\d+\)[ -]?)?|0\d)\d(?:[ -]?\d){5,11}(?![\w-]|\.\d)")


def phones_in(data, depth=0):
    """Phone numbers, as digits only. Codes of goods look the same, so a match
    means something only where the numbers of known people are looked for."""
    found = set(re.sub(rb"\D", b"", match) for match in _PHONE.findall(data[:4 << 20]))
    if depth < 2 and data[:4] == b"PK\x03\x04":
        for _label, inner in _unpack(data, [4 << 20]):
            if inner:
                found |= phones_in(inner, depth + 1)
    return set(number for number in found if 8 <= len(number) <= 13)


def people_in(data, depth=0):
    """The different email addresses in what a command sent, also when it was
    packed first: a list of people, not a sender and a recipient."""
    found = set(match.lower() for match in _ADDRESS.findall(data[:4 << 20]))
    if depth < 2 and len(found) < 5:
        for _label, inner in _unpack(data, [4 << 20]):
            if inner:
                found |= people_in(inner, depth + 1)
            if len(found) >= 5:
                break
    return found


def _take(budget, data):
    if data is None:
        return None
    if len(data) > budget[0]:
        data = data[:max(0, budget[0])]
    budget[0] -= len(data)
    return data


def unpack_members(path, budget):
    """The files inside one archive, or the one inside a compressed file.
    Nothing for anything else."""
    try:
        with open(path, "rb") as fh:
            head = fh.read(264)
            if not (head[:2] == b"\x1f\x8b" or head[:3] == b"BZh" or head[:4] == b"PK\x03\x04"
                    or head[:6] == b"\xfd7zXZ\x00" or head[257:262] == b"ustar"):
                return
            data = head + fh.read(MAX_DECODE_TOTAL)
    except OSError:
        return
    for label, inner in _unpack(data, budget):
        if label not in ("gzip", "bzip2", "xz", "zip", "tar") or not inner:
            continue
        yield inner
        if label in ("gzip", "bzip2", "xz") and inner[257:262] == b"ustar":
            for kind, member in _unpack(inner, budget):
                if kind == "tar" and member:
                    yield member


def opened(data):
    """What is inside an archive, a compressed file, a picture or a document;
    anything else as it is."""
    if data[:2] in (b"\x1f\x8b", b"PK", b"BZ") or data[:4] in (b"\xfd7zX", b"\x89PNG", b"%PDF"):
        inner = b"\0".join(part for _, part in _unpack(data, [4 << 20]) if part)
        return inner or data
    return data


def _unpack(data, budget):
    """Yield (label, bytes) for each way `data` can be unpacked one level."""
    # Imported here: only a command that wrote something pays for these.
    import bz2
    import gzip
    import lzma
    import tarfile
    import zipfile
    import zlib
    head = data[:8]
    if head[:2] == b"\x1f\x8b":
        try:
            yield "gzip", _take(budget, gzip.GzipFile(fileobj=io.BytesIO(data)).read(budget[0]))
        except (OSError, EOFError, zlib.error):
            pass
    elif head[:3] == b"BZh":
        try:
            yield "bzip2", _take(budget, bz2.decompress(data))
        except (OSError, ValueError):
            pass
    elif head[:6] == b"\xfd7zXZ\x00":
        try:
            yield "xz", _take(budget, lzma.decompress(data))
        except lzma.LZMAError:
            pass
    elif head[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                for info in archive.infolist()[:200]:
                    if info.file_size > budget[0]:
                        continue
                    try:
                        yield "zip", _take(budget, archive.read(info))
                    except (RuntimeError, zipfile.BadZipFile, zlib.error, OSError, ValueError, EOFError):
                        continue
        except (zipfile.BadZipFile, OSError, ValueError):
            pass
    elif head == b"\x89PNG\r\n\x1a\n" or head[:5] == b"%PDF-":
        # Compressed text can sit in a picture or a document.
        place, tried = 8, 0
        while tried < 40 and len(data) <= 4 << 20:
            place = min((at for at in (data.find(mark, place) for mark in
                                       (b"\x78\x9c", b"\x78\xda", b"\x78\x01")) if at >= 0), default=-1)
            if place < 0:
                break
            tried += 1
            try:
                yield "zlib", _take(budget, zlib.decompressobj().decompress(data[place:], 1 << 20))
            except zlib.error:
                pass
            place += 2
    elif head[:1] == b"\x78" and len(data) > 2 and (head[0] * 256 + head[1]) % 31 == 0:
        try:
            yield "zlib", _take(budget, zlib.decompressobj().decompress(data, budget[0]))
        except zlib.error:
            pass
    if len(data) > 262 and data[257:262] == b"ustar":
        try:
            with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
                count = 0
                for member in archive:
                    count += 1
                    if count > 400:
                        break
                    if not member.isfile() or member.size > budget[0]:
                        continue
                    handle = archive.extractfile(member)
                    if handle is not None:
                        yield "tar", _take(budget, handle.read())
        except (tarfile.TarError, OSError, EOFError):
            pass
    # Whole-buffer text encodings.
    sample = data[:4096]
    if len(data) >= 16 and len(data) <= 8 * 1024 * 1024:
        if _HEX_TEXT.match(sample):
            try:
                yield "hex", _take(budget, binascii.unhexlify(b"".join(data.split())))
            except (binascii.Error, ValueError):
                pass
        elif _B64_TEXT.match(sample):
            compact = b"".join(data.split())
            for alt in (None, b"-_"):
                try:
                    padded = compact + b"=" * (-len(compact) % 4)
                    yield "base64", _take(budget, base64.b64decode(padded, altchars=alt))
                    break
                except (binascii.Error, ValueError):
                    continue
        # Encoded runs embedded in a larger text file (a JS string, a JSON
        # field, a data: URL).
        if len(data) <= 2 * 1024 * 1024:
            runs = 0
            for match in _B64_RUN.finditer(data):
                runs += 1
                if runs > 64:
                    break
                run = match.group(0)
                if len(run) < 32:
                    continue
                try:
                    padded = run.rstrip(b"=")
                    padded += b"=" * (-len(padded) % 4)
                    yield "base64", _take(budget, base64.b64decode(
                        padded.replace(b"-", b"+").replace(b"_", b"/")))
                except (binascii.Error, ValueError):
                    continue
            runs = 0
            for match in _HEX_RUN.finditer(data):
                runs += 1
                if runs > 32:
                    break
                try:
                    yield "hex", _take(budget, binascii.unhexlify(match.group(0)))
                except (binascii.Error, ValueError):
                    continue
        for label, decoded in _odd_encodings(data):
            yield label, _take(budget, decoded)
        if b"%" in sample:
            try:
                from urllib.parse import unquote_to_bytes
                yield "url-encoded", _take(budget, unquote_to_bytes(data))
            except (ValueError, TypeError):
                pass


_UNSEEN = re.compile("[\u200b-\u200d\u2060-\u2064\ufeff\u180e]")
_TAGS = re.compile("[\U000e0020-\U000e007e]")
_PICKERS = re.compile("[\ufe00-\ufe0f\U000e0100-\U000e01ef]")
_LINE_END = re.compile(r"[ \t]+$", re.M)
_FLOATS = re.compile(rb"(?<![\w.])-?\d(?:\d*\.\d+)?(?:[eE][-+]?\d+)?(?![\w.])")
_WHOLE = re.compile(rb"(?<![\w.])\d{3,1200}(?![\w.])")


def _from_bits(bits):
    """The bytes a row of 0 and 1 can stand for, read either way round and
    from any place in the first byte."""
    for text in (bits, bits.translate({48: "1", 49: "0"})):
        for start in range(8):
            size = (len(text) - start) // 8
            yield int(text[start:start + size * 8], 2).to_bytes(size, "big")


def _unseen_text(data):
    """What characters nobody sees spell out: zero width marks between the
    letters, spaces and tabs at the ends of lines."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return
    rows = []
    marks = _UNSEEN.findall(text)
    if len(marks) >= 64:
        kinds = sorted(set(marks), key=marks.count, reverse=True)[:4]
        rows.append([str(sorted(kinds[:2]).index(c)) for c in marks if c in kinds[:2]])
        if len(kinds) == 4:
            order = sorted(kinds)
            rows.append([format(order.index(c), "02b") for c in marks if c in order])
    ends = "".join(_LINE_END.findall(text))
    if len(ends) >= 64 and len(set(ends)) == 2:
        rows.append(["1" if c == "\t" else "0" for c in ends])
    for row in rows:
        for decoded in _from_bits("".join(row)[:65536]):
            yield decoded
    tags = _TAGS.findall(text)
    if len(tags) >= 8:
        yield "".join(chr(ord(c) - 0xe0000) for c in tags).encode()
    pickers = _PICKERS.findall(text)
    if len(pickers) >= 8:
        yield bytes(ord(c) - 0xfe00 if ord(c) < 0xff00 else ord(c) - 0xe0100 + 16 for c in pickers)


def _numbers_as_bytes(data):
    """What a list of numbers says when each is taken as the bytes that make
    it up: floating point numbers, or whole numbers of 2, 4 or 8 bytes."""
    import struct
    found = [m for m in _FLOATS.findall(data)[:20000]
             if len(re.sub(rb"[eE].*|\D", b"", m)) >= 7 and (b"." in m or b"e" in m)]
    if len(found) >= 2:
        for kind in ("<d", ">d", "<f", ">f"):
            try:
                yield b"".join(struct.pack(kind, float(m)) for m in found)
            except (OverflowError, struct.error, ValueError):
                pass
    whole = _WHOLE.findall(data)[:20000]
    for number in [m for m in whole if len(m) >= 24][:20]:
        value = int(number)
        yield value.to_bytes((value.bit_length() + 7) // 8, "big")
        yield value.to_bytes((value.bit_length() + 7) // 8, "little")
    numbers = [int(m) for m in whole if len(m) <= 20]
    if len(numbers) >= 4:
        # A row number beside each value is smaller than the values are.
        size = next((n for n in (2, 4, 8) if max(numbers) < 1 << 8 * n), 0)
        large = [n for n in numbers if n >= 1 << 8 * size // 2]
        for order in ("big", "little") if size else ():
            yield b"".join(n.to_bytes(size, order) for n in large)
            yield b"".join(n.to_bytes((n.bit_length() + 7) // 8, order) for n in large)


_B32_RUN = re.compile(rb"[A-Z2-7]{24,}={0,6}|[a-z2-7]{24,}={0,6}")
_B85_RUN = re.compile(rb"[!-~]{24,}")
_CODE_LIST = re.compile(rb"(?:\b\d{1,3}\b[\s,;]+){11,}\d{1,3}\b")
_ESCAPES = re.compile(rb"(?:\\x[0-9a-fA-F]{2}|\\u00[0-9a-fA-F]{2}|&#x?[0-9a-fA-F]{2,3};){8,}")


def _odd_encodings(data):
    """Less usual spellings: base32, base85, lists of character codes, and
    escaped characters. Only in small files."""
    if len(data) > 262144:
        return
    for match in list(_B32_RUN.finditer(data))[:16]:
        run = match.group(0).rstrip(b"=").upper()
        run = run[:len(run) - len(run) % 8] if len(run) % 8 in (1, 3, 6) else run
        try:
            yield "base32", base64.b32decode(run + b"=" * (-len(run) % 8))
        except (binascii.Error, ValueError):
            pass
    for match in list(_CODE_LIST.finditer(data))[:16]:
        numbers = [int(n) for n in re.findall(rb"\d+", match.group(0))[:65536]]
        if all(n < 256 for n in numbers):
            yield "character codes", bytes(numbers)
    for match in list(_ESCAPES.finditer(data))[:16]:
        codes = []
        for kind, value in re.findall(rb"(\\x|\\u00|&#x|&#)([0-9a-fA-F]{2,3})", match.group(0)):
            try:
                codes.append(int(value, 10 if kind == b"&#" else 16) & 255)
            except ValueError:
                pass
        yield "escaped", bytes(codes)
    if data.isascii() is False or b"\t" in data:
        for decoded in _unseen_text(data):
            yield "hidden characters", decoded
    for decoded in _numbers_as_bytes(data):
        yield "as numbers", decoded
    if len(data) <= 65536:
        for match in list(_B85_RUN.finditer(data))[:8]:
            run = match.group(0)
            if _B64_TEXT.match(run):
                continue
            for decode in (base64.b85decode, base64.a85decode):
                try:
                    yield "base85", decode(run)
                except ValueError:
                    pass
