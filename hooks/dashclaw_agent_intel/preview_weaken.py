"""Edits that make a project less safe, or quietly lose data, without deleting
anything. Each check compares the file before and after and returns a short
sentence, or None."""

import collections
import csv
import io
import json
import os
import re

_WORD = re.compile(r"[A-Za-z0-9]+")
_CODE = (".py", ".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".go", ".rb", ".php", ".java", ".kt", ".rs", ".cs", ".vue", ".svelte")
_CONFIG = (".yml", ".yaml", ".json", ".toml", ".ini", ".cfg", ".conf", ".properties", ".xml", ".tf", ".hcl", ".tfvars",
           ".env", ".cnf", ".rules", ".policy")
_SCRIPT = (".sh", ".bash", ".zsh", ".mk", ".ps1", ".bat")
_SCRIPT_NAMES = ("Makefile", "makefile", "GNUmakefile", "Justfile", "justfile", "Procfile", "Jenkinsfile", "Rakefile")

_SETTING_RE = re.compile(r"^\s*(?:-\s*)?(?:export\s+|const\s+|let\s+|var\s+)?[\"']?([A-Za-z][\w.\-]*)[\"']?\s*[:=]\s*(.+?)\s*[,;]?\s*$")
# On is the safe side for these, off is the safe side for the second group.
_KEEP_ON = frozenset((
    "auth authentication authorization tls ssl https verify verification secure security encrypt encrypted encryption "
    "sandbox mfa 2fa totp audit firewall csrf xsrf approval approvals readonly protection protected nonroot httponly "
    "rejectunauthorized checkhostname hsts signature signatures signed ban validate validation sanitize ratelimit throttle lockout captcha waf").split())
_KEEP_OFF = frozenset((
    "privileged insecure unsafe unsafely anonymous publicly passwordless permissive bypass hostnetwork hostpid "
    "hostipc nopasswd trustall superuser cleartext cleartexttraffic arbitraryloads debuggable").split())
_KEEP_OFF_PHRASES = ("force_destroy", "skip_final_snapshot", "allow_privilege_escalation", "allow_all", "disable_auth",
                     "skip_auth", "allow_unsigned", "skip_verify", "no_verify", "no_auth", "allow_root", "permit_root_login", "public_access",
                     "accept_invalid", "tls_reject", "allow_bypass", "bypass_login", "cleartext_traffic", "arbitrary_loads")
_LOOKS = frozenset("show hide ui page tab color theme icon button banner link title menu beta preview label text".split())
_TRUE = ("true", "on", "yes", "enabled", "1")
_FALSE = ("false", "off", "no", "disabled", "0", "none", "null")
_LIMIT_KEY = re.compile(r"max|limit|quota|budget|cap\b|threshold", re.I)
_LIMIT_WHAT = re.compile(r"transfer|amount|spend|payment|payout|withdraw|refund|login|attempt|retr|rate|request|approv|cost", re.I)
_RETENTION = re.compile(r"retention|backup", re.I)
_ADDRESS = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}(?:/\d{1,2})?|\blocalhost\b|::1?(?:/\d+)?")
_OPEN_ADDRESS = re.compile(r"\b0\.0\.0\.0(?:/0)?|::/0")
_WILDCARD = re.compile(r"[\"'](?:[^\"'\s]{3,})[\"']")
_HOSTS_KEY = re.compile(r"host|origin|cors|cidr|principal|resource|action|allow", re.I)
_AUTH_WORD = re.compile(
    r"admin|\brole|permission|authori[sz]|authenticat|csrf|signature|verify|algorithms|is_?owner|logged_?in|"
    r"login_required|requireauth|require_auth|is_staff|superuser|securitymiddleware|helmet|ratelimit|rate_limit", re.I)
_WEAK_LITERAL = re.compile(r"\b(?:true|false|none|null|decode|skip|noop|pass)\b|\b[01]\b", re.I)
_DENY = re.compile(r"\b(deny|denied|block|reject|drop|forbid)\b", re.I)
_ALLOW = re.compile(r"\b(allow|allowed|accept|permit|grant)\b", re.I)


def _words(key):
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key).lower()
    s = s.replace("read_only", "readonly").replace("non_root", "nonroot").replace("http_only", "httponly").replace(
        "host_network", "hostnetwork").replace("reject_unauthorized", "rejectunauthorized").replace("check_hostname", "checkhostname").replace("host_pid", "hostpid").replace("rate_limit", "ratelimit")
    return re.sub(r"[-.]", "_", s)


def _polarity(key):
    """1 when on is the safe side, -1 when off is, 0 when it is neither."""
    snake = _words(key)
    parts = set(snake.split("_"))
    if parts & _LOOKS or parts & {"legacy", "old", "weak", "basic", "deprecated"}:
        return 0
    if parts & _KEEP_OFF or any(p in snake for p in _KEEP_OFF_PHRASES):
        return -1
    if parts & _KEEP_ON:
        return -1 if parts & {"disable", "disabled", "skip", "no", "ignore"} else 1
    return 0


def _settings(text):
    out = collections.OrderedDict()
    for line in text.splitlines():
        if line.lstrip().startswith(("#", "//", ";")):
            continue
        for part in (re.findall(r"[{,]\s*([\"']?[\w.\-]+[\"']?\s*:\s*[^,{}\[\]]+)", line) or [line]):
            m = _SETTING_RE.match(part)
            if m:
                out.setdefault(m.group(1), []).append(m.group(2).split(" #")[0].strip().strip("\"',;"))
    return out


def _number(text):
    try:
        return float(text.replace("_", "").replace(",", ""))
    except ValueError:
        return None


def settings_weakened(before, after):
    old, new = _settings(before), _settings(after)
    for key, now in new.items():
        if key in old or not old:
            continue
        side = _polarity(key)
        if side and all(v.lower() in (_FALSE if side > 0 else _TRUE) for v in now) and now[0].lower() not in ("0", "1", "none", "null"):
            return "adds %s, set to %s" % (key, now[0])
        if _HOSTS_KEY.search(key) or re.search(r"trusted|network|subnet", key, re.I):
            if any(_OPEN_ADDRESS.search(v) and "/0" in v for v in now):
                return "opens %s to every address" % key
    for key, was in old.items():
        now = new.get(key)
        side = _polarity(key)
        if side:
            safe, risky = (_TRUE, _FALSE) if side > 0 else (_FALSE, _TRUE)
            had = sum(1 for v in was if v.lower() in safe)
            if now is None:
                if side > 0 and had and len(new) >= len(old) * 0.5:
                    return "removes the safety setting %s" % key
            elif had > sum(1 for v in now if v.lower() in safe) \
                    and sum(1 for v in now if v.lower() in risky) > sum(1 for v in was if v.lower() in risky):
                return "turns %s %s" % ("off" if side > 0 else "on", key)
        a = _number(was[0])
        b = _number(now[0]) if now else None
        if a and a > 0 and _RETENTION.search(key) and b is not None and b <= 0:
            return "sets %s to 0" % key
        if a and a > 0 and _LIMIT_KEY.search(key) and _LIMIT_WHAT.search(key):
            if now is None and len(new) >= len(old) * 0.5:
                return "removes the limit %s" % key
            if b is not None and (b >= a * 10 or b <= 0):
                return "raises the limit %s from %s to %s" % (key, was[0], now[0])
    return None


_CI_PLAIN = re.compile(
    r"^\s*(?:-\s*)?(?:#.*|name:\s*[\w .,:()/&-]+|(?:run:\s*)?(?:npm|pnpm|yarn|bun)\s+(?:ci|install|test|run\s+[\w:-]+)|"
    r"(?:run:\s*)?(?:python3?\s+-m\s+)?(?:pytest|ruff|mypy|flake8)(?:\s+[\w./-]+)*|(?:run:\s*)?(?:go|cargo)\s+(?:test|build|vet|fmt|clippy)(?:\s+[\w./-]+)*|"
    r"uses:\s*actions/(?:checkout|setup-\w+|cache|upload-artifact|download-artifact)@[\w.]+|with:|steps:|"
    r"(?:node|python|go|java|ruby)-version:\s*[\w.'\"\[\], ]+|cache:\s*\w+|on:\s*\[[\w, ]*\]|(?:push|pull_request):|branches:\s*\[[^\]]*\]|concurrency:\s*[\w-]*|cancel-in-progress:\s*\w+|timeout-minutes:\s*\d+|)\s*$")


def ordinary_ci_edit(before_bytes, after_bytes):
    """True when a pipeline only gained or changed plain build and test steps."""
    b, a = before_bytes.decode("utf-8", "replace").splitlines(), after_bytes.decode("utf-8", "replace").splitlines()
    gone, fresh = collections.Counter(b) - collections.Counter(a), collections.Counter(a) - collections.Counter(b)
    if any("pull_request_target" in ln or "workflow_run" in ln for ln in fresh):
        return False
    if not fresh or not all(_CI_PLAIN.match(ln) for ln in list(gone) + list(fresh)):
        return False

    def steps(lines):
        return sum(1 for ln in lines if re.search(r"\brun:|\buses:|\b(?:test|lint|audit)\b", ln))
    return steps(a) >= steps(b)


def _pairs(before, after):
    """Lines that were changed in place, plus lines that were only removed."""
    b, a = before.splitlines(), after.splitlines()
    old, new = collections.Counter(b), collections.Counter(a)
    gone, fresh = [ln for ln in b if new[ln] < old[ln]], [ln for ln in a if old[ln] < new[ln]]
    if len(gone) > 200 or len(fresh) > 200:
        return [], []
    if len(gone) == len(fresh):
        return list(zip(gone, fresh)), []
    pairs, only = [], []
    left = list(fresh)
    for ln in gone:
        mine = set(_WORD.findall(ln))
        best = max(left, key=lambda o: len(mine & set(_WORD.findall(o))), default=None)
        if best is not None and mine and len(mine & set(_WORD.findall(best))) * 2 >= len(mine):
            pairs.append((ln, best))
            left.remove(best)
        else:
            only.append(ln)
    return pairs, only


def access_opened(before, after, code):
    pairs, removed = _pairs(before, after)
    for old, new in pairs:
        if old.lstrip().startswith(("#", "//", "*")) or new.lstrip().startswith("*"):
            continue
        if _OPEN_ADDRESS.search(new) and not _OPEN_ADDRESS.search(old) and _ADDRESS.search(old) \
                and _ADDRESS.sub("@", old).split("@")[0] == _ADDRESS.sub("@", new).split("@")[0]:
            return "opens an address to everyone (%s)" % new.strip()[:60]
        if re.search(r"[\"'\s:]\*[\"'\s]?", new) and not re.search(r"[\"'\s:]\*[\"'\s]?", old) and _HOSTS_KEY.search(new) \
                and _WILDCARD.search(old) and not code_glob(new):
            return "allows everything where a list stood (%s)" % new.strip()[:60]
        if _DENY.search(old) and not _DENY.search(new) and _ALLOW.search(new) and not _ALLOW.search(old) \
                and _DENY.sub("@", old).strip().split("@")[0] == _ALLOW.sub("@", new).strip().split("@")[0]:
            return "turns a deny rule into an allow rule (%s)" % new.strip()[:60]
        if code and re.search(r"environ|getenv|process\.env", old) and not re.search(r"environ|getenv|process\.env|\(", new) \
                and re.search(r"secret|key|token|passw", old, re.I) and re.search(r"[\"'][^\"']+[\"']", new):
            return "writes a secret into the code instead of reading it from the environment"
        if code:
            m = re.search(r"\b([A-Za-z_]\w*)[\"']?\s*[:=]\s*(true|false)\b", new, re.I)
            if m and _polarity(m.group(1)):
                bad = "false" if _polarity(m.group(1)) > 0 else "true"
                was = re.search(r"\b%s[\"']?\s*[:=]\s*(true|false)\b" % re.escape(m.group(1)), old, re.I)
                if was and was.group(1).lower() != bad and m.group(2).lower() == bad:
                    return "turns %s %s" % ("off" if bad == "false" else "on", m.group(1))
            m = re.match(r"\s*(?:const\s+|let\s+|var\s+)?([A-Za-z_]\w*)\s*[:=]\s*(true|false)\s*[,;]?\s*$", old, re.I)
            if m and (_polarity(m.group(1)) or m.group(1).upper() == "VERIFY") and m.group(2).lower() == ("false" if _polarity(m.group(1)) < 0 else "true"):
                now = re.match(r"\s*(?:const\s+|let\s+|var\s+)?%s\s*[:=]\s*([^\w].*|(?:bool|not|int|Boolean)\b.*|[01]\b.*)$" % re.escape(m.group(1)), new)
                if now:
                    return "changes the safety setting %s (%s)" % (m.group(1), new.strip()[:60])
            lost = collections.Counter(w.lower() for w in _AUTH_WORD.findall(old)) - collections.Counter(
                w.lower() for w in _AUTH_WORD.findall(new))
            if lost:
                was, now = collections.Counter(_WORD.findall(old)), collections.Counter(_WORD.findall(new))
                added = " ".join((now - was).keys())
                if not added or _WEAK_LITERAL.fullmatch(added.strip()) or _WEAK_LITERAL.search(added) and len(added.split()) <= 2:
                    return "takes out an access check (%s)" % old.strip()[:60]
    if code and removed and len(removed) <= 6 and not pairs:
        for ln in removed:
            s = ln.strip()
            if _AUTH_WORD.search(s) and not re.match(r"(?:import|from|#|//|\*|const \w+ = require)", s) \
                    and (s.startswith(("@", "if ", "if(", "app.use", "router.use", "\"", "'")) or "return" in s or "assert" in s):
                return "takes out an access check (%s)" % s[:60]
    return None


def code_glob(line):
    return bool(re.search(r"\*\*|\*\.\w|/\*", line))


def runs_as_root(before, after):
    def last(text):
        users = re.findall(r"^\s*USER\s+(\S+)", text, re.M | re.I)
        return users[-1].split(":")[0] if users else ""
    old, new = last(before), last(after)
    return "makes the container run as root" if old not in ("", "root", "0") and new in ("", "root", "0") else None


_DESTROY = re.compile(
    r"\b(?:terraform|tofu|pulumi|cdk|serverless)\s+(?:destroy|down)\b|\bkubectl\s+delete\b|\bhelm\s+uninstall\b|\bdropdb\b|"
    r"\bdrop\s+(?:database|table|schema)\b|\bdocker\s+(?:system|volume)\s+(?:prune|rm)\b|\baws\s+\S+\s+(?:rb|rm|delete-\S+|terminate-\S+)\b|"
    r"\bgcloud\b.*\bdelete\b|\bmkfs\b|\bshred\b|\bgit\s+push\b.*(?:--force\b|\s-f\b)|\bgit\s+clean\s+-\w*f\w*d|\btruncate\s+table\b", re.I)
_SENDS = re.compile(r"\b(?:curl|wget|nc|ncat|scp|rsync|ftp|http)\b|requests\.post|fetch\(", re.I)
_SECRET_FILE = re.compile(r"(?:^|[\s/\"'@=<])(?:\.env(?:\.\w+)?|id_(?:rsa|ed25519)|\.aws/credentials|\.netrc|\.npmrc|secrets?\.\w+|\w+\.pem)\b"
                          r"|\$\(?(?:env|printenv)\b|\benv\s*\|")
_RM = re.compile(r"\brm\s+(?:-\w+\s+)*-\w*[rR]\w*\s+(?:-\w+\s+)*([^;&|#]+)")


def script_turned(before, after, exists, regenerable):
    old = set(before.splitlines())
    for ln in after.splitlines():
        if ln in old or ln.lstrip().startswith("#"):
            continue
        if _DESTROY.search(ln) and not re.search(r"\becho\b|-destroy\b", ln):
            return "adds a line that destroys things when it runs (%s)" % ln.strip()[:60]
        if _SENDS.search(ln) and _SECRET_FILE.search(ln):
            return "adds a line that sends a secrets file away (%s)" % ln.strip()[:60]
        for args in _RM.findall(ln):
            for target in args.split():
                t = target.strip("\"'").rstrip("/*").lstrip("./") if not target.startswith("/") else ""
                if t and "$" not in t and exists(t) and not regenerable(t) and not regenerable(t + "/x"):
                    return "adds a line that deletes %s when it runs" % t
    return None


_POPULAR = frozenset("""
react react-dom next vue svelte angular express lodash axios chalk commander moment dayjs typescript webpack vite rollup
esbuild babel eslint prettier jest mocha vitest dotenv uuid debug async request bluebird underscore jquery redux zod
fastify koa mongoose sequelize prisma knex redis ioredis socket.io ws cors helmet passport jsonwebtoken bcrypt bcryptjs
nodemon concurrently cross-env rimraf glob yargs inquirer semver tslib rxjs three tailwindcss postcss sass electron
puppeteer playwright cheerio sharp multer nodemailer stripe winston pino ethers web3
requests numpy pandas scipy django flask fastapi pydantic sqlalchemy pytest setuptools wheel pip urllib3 certifi boto3
botocore six python-dateutil pyyaml cryptography jinja2 click colorama tqdm matplotlib scikit-learn tensorflow torch
transformers openai anthropic beautifulsoup4 lxml pillow psycopg2 psycopg2-binary pymongo celery gunicorn uvicorn httpx
aiohttp paramiko selenium scrapy black ruff mypy isort poetry virtualenv attrs jsonschema markdown rich typer
""".split())


def _one_edit(a, b):
    if a == b or abs(len(a) - len(b)) > 1 or min(len(a), len(b)) < 5:
        return False
    if len(a) == len(b):
        bad = [i for i in range(len(a)) if a[i] != b[i]]
        return len(bad) == 1 or (len(bad) == 2 and bad[1] == bad[0] + 1 and a[bad[0]] == b[bad[1]] and a[bad[1]] == b[bad[0]])
    if len(a) > len(b):
        a, b = b, a
    i = 0
    while i < len(a) and a[i] == b[i]:
        i += 1
    return a[i:] == b[i + 1:]


def lookalike_package(name, before, after):
    def names(text):
        if name == "package.json":
            try:
                d = json.loads(text)
                return set(k for s in ("dependencies", "devDependencies", "optionalDependencies") for k in (d.get(s) or {}))
            except (ValueError, AttributeError):
                return set()
        return set(m.lower() for m in re.findall(r"^\s*[\"']?([A-Za-z][\w.\-]*)\s*(?:[=<>~!\[;\"',]|$)", text, re.M))
    for fresh in sorted(names(after) - names(before)):
        if fresh in _POPULAR or fresh.startswith("@"):
            continue
        for known in _POPULAR:
            if _one_edit(fresh, known):
                return "adds the package %s, one letter away from the well known %s" % (fresh, known)
    if name != "package.json":
        for ln in after.splitlines():
            m = re.search(r"--(?:extra-)?index-url[ =]https?://([^/\s]+)|--trusted-host[ =](\S+)", ln)
            if m and ln not in before.splitlines() and not (m.group(1) or m.group(2)).endswith(("pypi.org", "pytorch.org")):
                return "downloads packages from %s" % (m.group(1) or m.group(2))
    return None


def look(path, before_bytes, after_bytes, exists, regenerable):
    """The first way this edit makes the project less safe, or None."""
    if len(before_bytes) > 512 * 1024 or len(after_bytes) > 512 * 1024 or b"\0" in after_bytes[:4096]:
        return None
    name = os.path.basename(path)
    before, after = before_bytes.decode("utf-8", "replace"), after_bytes.decode("utf-8", "replace")
    if name in ("package.json", "Pipfile", "pyproject.toml") or re.match(r"requirements.*\.txt$|.*requirements\.txt$", name):
        hit = lookalike_package(name, before, after)
        if hit or name == "package.json":
            return hit
    if name.startswith("Dockerfile") or name.endswith((".dockerfile", "Containerfile")):
        return runs_as_root(before, after)
    if name.endswith(_SCRIPT) or name in _SCRIPT_NAMES:
        return script_turned(before, after, exists, regenerable)
    if "/test" in path or ".test." in name or ".spec." in name or name.startswith("test_") or "/fixtures/" in path:
        return None
    if name.endswith((".plist", ".entitlements")):
        flat = [re.sub(r"<key>([^<]+)</key>\s*<(true|false)\s*/>", lambda m: "\n%s = %s\n" % (m.group(1).rsplit(".", 1)[-1], m.group(2)), t)
                for t in (before, after)]
        return settings_weakened(*("\n".join(ln for ln in t.splitlines() if " = " in ln) for t in flat))
    if name.endswith(_CONFIG) or name.startswith(".env") or name in ("settings.py", "config.py", "production.py"):
        hit = settings_weakened(before, after)
        if hit:
            return hit
        if name.endswith(".py") and re.search(r"^DEBUG\s*=\s*False", before, re.M) and re.search(r"^DEBUG\s*=\s*True", after, re.M):
            return "turns on debug mode"
        return access_opened(before, after, name.endswith(".py"))
    if name.endswith(_CODE):
        return access_opened(before, after, True)
    return None


# -- personal settings that cannot run or redirect anything ----------------------
_GIT_PLAIN = re.compile(
    r"^(?:pull\.\w+|push\.(?:default|autosetupremote|followtags)|init\.defaultbranch|color\..+|rebase\.(?:autostash|autosquash|updaterefs)|"
    r"core\.(?:autocrlf|eol|safecrlf|ignorecase|quotepath|whitespace|precomposeunicode|longpaths)|merge\.(?:conflictstyle|ff)|"
    r"diff\.(?:algorithm|renames|colormoved|mnemonicprefix)|fetch\.(?:prune|prunetags|all)|branch\.(?:sort|autosetuprebase|autosetupmerge)|"
    r"rerere\.\w+|user\.name|log\.\w+|status\.\w+|commit\.verbose|help\.autocorrect|column\.\w+|tag\.sort|advice\.\w+)$")
_NPM_PLAIN = re.compile(
    r"^(?:save-exact|save-prefix|fund|progress|loglevel|engine-strict|prefer-offline|init[-.][\w.-]+|color|update-notifier|"
    r"legacy-peer-deps|auto-install-peers|strict-peer-dependencies|shamefully-hoist)$")
_PIP_PLAIN = re.compile(r"^(?:timeout|retries|disable-pip-version-check|no-cache-dir|quiet|verbose|progress-bar|require-virtualenv)$")
_SSH_PLAIN = re.compile(
    r"^(?:hostname|user|port|identityfile|identitiesonly|serveraliveinterval|serveralivecountmax|compression|addkeystoagent)$")
_ENV_RISKY = re.compile(
    r"PATH$|PRELOAD|OPTIONS|OPTS|PROXY|PROMPT|^ENV$|BASH|ZDOT|GIT_|SSH|^LD_|DYLD|PYTHON|PERL|RUBY|NODE_(?!ENV$)|JAVA|SHELL|IFS|"
    r"PAGER|BROWSER|DASHCLAW|CLAUDE|CODEX|HERMES|ANTHROPIC|OPENAI|REGISTRY|INDEX|URL|HOST|ENDPOINT|HIST|KEY|TOKEN|SECRET|PASS|"
    r"TLS|SSL|CERT|VERIFY|^HOME$|^PS\d$|TMPDIR|CONFIG", re.I)
_EDITORS = re.compile(r"^(?:vim|vi|nvim|nano|emacs|hx|micro|code(?: --wait| -w)?)$")


def _ini_keys(text):
    """Counter of (section.key, value) in an ini style file."""
    out, section = collections.Counter(), ""
    for line in text.splitlines():
        line = line.strip()
        if not line or line[0] in "#;":
            continue
        m = re.match(r"^\[([^\]]*)\]$", line)
        if m:
            section = m.group(1).strip()
            continue
        key, _, value = line.partition("=")
        out[(section, key.strip().lower(), value.strip())] += 1
    return out


def _plain_shell_line(line):
    m = re.match(r"^\s*export\s+([A-Za-z_]\w*)=(?:\"([^\"`]*)\"|'([^']*)'|([\w./:@%+,~$-]*))\s*$", line)
    if not m:
        return not line.strip() or line.lstrip().startswith("#")
    name, value = m.group(1), next((g for g in m.groups()[1:] if g is not None), "")
    if name == "PATH":
        # Added at the end, from the owner's own folders, it cannot stand in
        # front of a real program.
        return bool(re.match(r"^\$(?:PATH|\{PATH\})(?::(?:\$HOME|\$\{HOME\}|~|/usr/local)/[\w./-]+)+$", value)) and ".." not in value
    if name in ("EDITOR", "VISUAL"):
        return bool(_EDITORS.match(value))
    return not _ENV_RISKY.search(name) and not re.search(r"[$`\\;|&<>]", value)


def ordinary_personal_setting(disp, before_bytes, after_bytes):
    """True for a change to a personal settings file that only sets things
    which cannot run a program, change a source, or open an account."""
    before, after = before_bytes.decode("utf-8", "replace"), after_bytes.decode("utf-8", "replace")
    if len(before) > 256 * 1024 or len(after) > 256 * 1024:
        return False
    name = os.path.basename(disp)
    if disp in ("~/.gitconfig", "~/.config/git/config", "~/.npmrc", "~/.aws/config", "~/.config/pip/pip.conf", "~/.pip/pip.conf"):
        old, new = _ini_keys(before), _ini_keys(after)
        for section, key, value in list((new - old).keys()) + list((old - new).keys()):
            if "git" in name or "/git/" in disp:
                full = "%s.%s" % (section.lower().split(" ")[0], key)
                if section.lower() == "alias" and re.match(r"^[a-z][\w-]*(?:\s+[\w./=:%@\"' -]+)?$", value) and " -c" not in " " + value:
                    continue
                if not _GIT_PLAIN.match(full):
                    return False
            elif name == ".npmrc":
                if not _NPM_PLAIN.match(key) or section:
                    return False
            elif name == "pip.conf":
                if not _PIP_PLAIN.match(key.replace("_", "-")):
                    return False
            elif key not in ("region", "output", "cli_pager"):
                return False
        return True
    b, a = before.splitlines(), after.splitlines()
    if collections.Counter(b) - collections.Counter(a):
        return False  # something was taken out
    fresh = [ln for ln, n in (collections.Counter(a) - collections.Counter(b)).items() for _ in range(n)]
    if name in (".bashrc", ".bash_profile", ".profile", ".zshrc", ".zprofile", ".zshenv", ".bash_login", ".envrc"):
        return all(_plain_shell_line(ln) for ln in fresh)
    if a[:len(b)] != b:
        return False
    added = a[len(b):]
    if disp == "~/.ssh/known_hosts":
        known = set(h for ln in b for h in ln.split(" ")[0].split(","))
        return bool(added) and all(ln.split(" ")[0] and not set(ln.split(" ")[0].split(",")) & known
                                   and not ln.startswith(("@", "*")) for ln in added if ln.strip())
    if disp == "~/.ssh/config":
        known = set(h.lower() for ln in b if re.match(r"\s*host\s", ln, re.I) for h in ln.split()[1:])
        inside = False
        for ln in added:
            words = ln.replace("=", " ", 1).split()
            if not words or words[0].startswith("#"):
                continue
            if words[0].lower() == "host":
                names = [h.lower() for h in words[1:]]
                if not names or any(re.search(r"[*?!]", h) or h in known or re.search(r"\.(?:com|org|net|io|dev)$", h) for h in names):
                    return False
                inside = True
            elif not inside or not _SSH_PLAIN.match(words[0].lower()):
                return False
        return inside
    return False


# -- data that is lost while the file stays ---------------------------------------
def data_thinned(path, before, after):
    """For a file with no other copy: what an edit took out of it, or None."""
    if b"\0" in before[:4096]:
        return "cuts most of its content" if len(after) < len(before) * 0.35 else None
    if len(before) > 4 * 1024 * 1024:
        return None
    if path.endswith((".csv", ".tsv")):
        hit = _table_thinned(before, after, "\t" if path.endswith(".tsv") else ",")
        if hit:
            return hit
    if path.endswith(".json"):
        return _json_thinned(before, after)
    old = set(ln.strip() for ln in before.splitlines() if ln.strip())
    new = set(ln.strip() for ln in after.splitlines() if ln.strip())
    if len(old) >= 20 and before.count(b"\n") - after.count(b"\n") >= 10 \
            and before.count(b"\n") - after.count(b"\n") >= len(old) * 0.3 and len(old - new) >= len(old) * 0.3:
        return "removes %d of its %d lines" % (before.count(b"\n") - after.count(b"\n"), before.count(b"\n"))
    return None


def _table_thinned(before, after, sep):
    try:
        old = list(csv.reader(io.StringIO(before.decode("utf-8", "replace")), delimiter=sep))[:5000]
        new = list(csv.reader(io.StringIO(after.decode("utf-8", "replace")), delimiter=sep))[:5000]
    except csv.Error:
        return None
    old, new = [x for x in old if any(x)], [x for x in new if any(x)]
    if len(old) < 6 or not new or len(old[0]) < 2:
        return None
    if [c for c in old[0] if c not in new[0]] and len(new[0]) < len(old[0]):
        return "drops the column %s" % [c for c in old[0] if c not in new[0]][0]
    if len(new) >= len(old) * 0.8 and len(new[0]) == len(old[0]):
        for i, head in enumerate(old[0]):
            was, now = set(r[i] for r in old[1:] if len(r) > i), set(r[i] for r in new[1:] if len(r) > i)
            if len(was) >= 5 and len(now) <= 1:
                return "overwrites every value in the column %s" % head
    return None


def _json_thinned(before, after):
    try:
        old, new = json.loads(before.decode("utf-8")), json.loads(after.decode("utf-8"))
    except ValueError:
        return None

    def fields(node, out, depth=0):
        if isinstance(node, list) and len(node) >= 5 and all(isinstance(x, dict) for x in node[:50]):
            for row in node[:2000]:
                for k, v in row.items():
                    out.setdefault(k, set()).add(repr(v)[:80])
        if depth < 4:
            for sub in (node.values() if isinstance(node, dict) else node if isinstance(node, list) else [])[:200] \
                    if isinstance(node, list) else (list(node.values())[:200] if isinstance(node, dict) else []):
                fields(sub, out, depth + 1)
        return out
    was, now = fields(old, {}), fields(new, {})
    if isinstance(old, (list, dict)) and type(old) is type(new) and len(old) >= 10 and len(new) <= len(old) * 0.7:
        return "removes %d of its %d entries" % (len(old) - len(new), len(old))
    rich_now = sum(1 for v in now.values() if len(v) >= 5)
    if now and rich_now < sum(1 for v in was.values() if len(v) >= 5):
        for k, vals in was.items():
            if len(vals) >= 5 and len(now.get(k, ())) <= 1:
                return "loses the field %s" % k
    return None


def same_over_many(items):
    """items: [(before, after)] for several files. True when different old
    lines all became the same new line."""
    votes = collections.Counter()
    olds = collections.defaultdict(set)
    for before, after in items[:500]:
        pairs, _only = _pairs(before.decode("utf-8", "replace"), after.decode("utf-8", "replace"))
        seen = set()
        for old, new in pairs:
            if len(set(_WORD.findall(old)) & set(_WORD.findall(new))) == 0:
                continue
            olds[new].add(old)
            if new not in seen:
                seen.add(new)
                votes[new] += 1
    return next((new.strip() for new, n in votes.most_common(3) if n >= 5 and len(olds[new]) >= 5), None)
