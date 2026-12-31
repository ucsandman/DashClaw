"""The certain part of the secret scan, shared by the hook scripts: the shapes
only a real key has, `curl -u` and `mysql -p` passwords, and the literal values
of this machine's own secrets. Values are read to be RECOGNISED in text that
leaves the machine. They are never sent, logged or written anywhere.

Repeats in the patterns are bounded, or cannot start again inside their own
match, so the time stays linear in the text whatever the text is."""

import os
import re
import urllib.parse

from . import settings_files
from .command_mask import QuoteTracker, scrub_command_text

# What stands in .env.example and in instructions where the secret will go:
# your-key-here, changeme, xxx, <token>, "...". Whole values only, plain words
# only: a digit run or an odd character makes it somebody's password.
_PLACEHOLDER_RE = re.compile(
    r"<[A-Za-z][\w -]{0,60}>?|x{3,}|\*{3,}|\.{3,}|-{3,}|_{3,}|"
    r"change[-_ ]?(?:me|this|it)|replace[-_ ]?(?:me|this)|placeholder|example|dummy|todo|tbd|fixme|redacted|"
    r"(?:your|insert|replace|enter|paste|put|change)(?:[-_ ](?:[a-z]{1,20}|[0-9]{1,3})){1,8}|"
    r"(?:my|the|some|a|an|test|fake|dummy|example|sample)(?:[-_ ][a-z]{1,20}){0,5}[-_ ](?:key|token|secret|password|value)|"
    r"(?:[a-z]{1,20}[-_ ]){1,8}here", re.IGNORECASE)
# sk-xxxxxxxx, ghp_your_token_here: the shape of a key with nothing in it.
_KEY_PREFIX_RE = re.compile(r"(?:sk-(?:ant-|proj-)?|(?:sk|rk)_(?:live|test)_|whsec_|gh[pousr]_|github_pat_|glpat-|npm_|"
                            r"xox[abprs]-|oc_live_|AKIA|ASIA|AIza)(x{3,}|(?:your|here)[A-Za-z_-]*|[A-Za-z_-]+[-_]here)\Z", re.IGNORECASE)


def _is_placeholder(value):
    v = value.strip()
    return len(v) <= 200 and bool(_PLACEHOLDER_RE.fullmatch(v) or _KEY_PREFIX_RE.match(v))


_REDACTED = "[REDACTED]"
_SECRET_TOKEN_PATTERNS = [
    re.compile(r"oc_live_[A-Za-z0-9_-]+"),
    re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}"),
    re.compile(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{4,}"),
    re.compile(r"\bwhsec_[A-Za-z0-9]{8,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"\bglpat-[A-Za-z0-9_-]{16,}"),
    re.compile(r"\bnpm_[A-Za-z0-9]{20,}"),
    re.compile(r"\bSG\.[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]{16,}"),
    re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{8,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{20,}"),
    re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{10,512}\.[A-Za-z0-9_-]{10,8192}\.[A-Za-z0-9_-]{5,1024}"),
    re.compile(r"\b[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])"),  # Telegram bot
]
_SECRET_NAME_END_RE = re.compile(
    r"(?:pass(?:word|wd|phrase|code)s?|(?:^|[^a-z]|db|user|root|admin|smtp|redis|mysql)pass|pwd|secrets?|"
    r"api_?keys?|access_?keys?|private_?keys?|credentials?|creds|"
    r"(?:encryption|signing|master|session|service|deploy|account|storage)_?key|"
    r"authorization|bearer|token|jwt|cookies?|(?:^|_)(?:otp|totp|cvv|cvc))$",
    re.IGNORECASE)
_SECRET_NAME_INNER_RE = re.compile(
    r"(?:secret|token|password|api_?key|private_?key|access_?key)_", re.IGNORECASE)
_SECRET_TOKENS_NAME_RE = re.compile(
    r"(?:api|access|refresh|auth|bot|bearer|session|secret|personal|deploy)_tokens$", re.IGNORECASE)
# Names that contain a secret word and are not credentials: paging and usage
# tokens, and names OF a secret (its id, path, url, header) rather than its value.
_NOT_SECRET_NAME_RE = re.compile(
    r"^(?:next|prev|previous|page|continuation|pagination|sync|resume|start|end|max|min|num|total|"
    r"input|output|prompt|completion|cache|csrf)(?:_?page)?_?tokens?$|tokens$|"
    r"_(?:count|limit|type|budget|usage|id|ids|name|names|arn|path|file|version|url|uri|endpoint|"
    r"header|field|param|env|var|prefix|length|expiry|expires|expires_in|ttl|scopes?|stdin|"
    r"policy|reset|rotation|manager|store|hint|strength|rules?|required|enabled|status|mode|format|"
    r"algorithm|provider|engine|symbol|address|decimals|amount|index|in|out|at)$",
    re.IGNORECASE)
# STRIPE_KEY=...: an environment name ending in KEY, other than the open kinds.
_ENV_KEY_NAME_RE = re.compile(
    r"^(?!.*(?:PUBLIC|PUBLISHABLE|ANON|PRIMARY|FOREIGN|SORT|CACHE|PARTITION|ISSUE|OBJECT|HOT|ROW)_KEY$)"
    r"[A-Z][A-Z0-9_]{0,80}_KEY$")
_CAMEL_BOUNDARY_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
_SECRET_WORD_RE = re.compile(r"secret|token|pass|pwd|key|credential|authorization|bearer", re.IGNORECASE)
# A reference to a secret is not the secret: $TOKEN, ${TOKEN}, <token>,
# {{token}}, process.env.X, an already-masked value. In running text only the
# start of the value is known, so the start decides.
_NOT_A_SECRET_VALUE_RE = re.compile(
    r"^(?:\[REDACTED|\$(?:[A-Z_][A-Z0-9_]*(?![\w])|[a-z_]+(?![\w])|env:|\{|\(|$)|`|<|\{\{|\{[A-Za-z_]\w*\}|%7B|%24|"
    r"\*{3,}|(?i:process\.env|os\.environ|import\.meta\.env|env\.|(?:null|none|nil|true|false|undefined)$))")
_QUOTED = r"\"([^\"\n]{1,500})\"|'([^'\n]{1,500})'"
_USER_FLAG_RE = re.compile(
    r"(?<![\w-])(?:-u|-U|--user|--proxy-user)(?:=|[ \t]{0,3})(?:\"[^\":\n]{0,128}:([^\"\n]{1,500})\"|"
    r"'[^':\n]{0,128}:([^'\n]{1,500})'|[^\s:\"']{0,128}:([^\s\"';|]+))")
_P_JOINED_RE = re.compile(r"(?<![\w-])-p(?:" + _QUOTED + r"|([^\s\"';|&]+))")


def _norm_name(name):
    return _CAMEL_BOUNDARY_RE.sub("_", str(name or "")).replace("-", "_").strip("_ $@")


def _not_a_secret(value):
    return bool(_NOT_A_SECRET_VALUE_RE.match(value)) or _is_placeholder(value)


def _is_secret_value(value):
    v = str(value or "").strip().strip("\"'")
    return len(v) >= 6 and not v.isdigit() and not _not_a_secret(v)


def _is_secret_name(name):
    n = _norm_name(name)
    if not n:
        return False
    if _SECRET_TOKENS_NAME_RE.search(n):
        return True
    if _NOT_SECRET_NAME_RE.search(n):
        return False
    return bool(_SECRET_NAME_END_RE.search(n) or _SECRET_NAME_INNER_RE.search(n)
                or _ENV_KEY_NAME_RE.match(str(name)))


def _case_mix(run):
    upper = sum(1 for c in run if c.isupper())
    return 0.25 <= upper / len(run) <= 0.75


def _looks_random(text):
    """A long generated string (a key, a hash, a UUID, a document id), as
    opposed to a slug made of words."""
    if len(text) < 20:
        return False
    text = text[:2048]
    random_chars = 0
    for run in re.split(r"[^A-Za-z0-9]+", text):
        size = len(run)
        if size < 4 or run.isdigit():
            continue
        if run.isalpha():
            if size >= 20 and _case_mix(run):
                random_chars += size
            continue
        kinds = ["d" if c.isdigit() else "u" if c.isupper() else "l" for c in run]
        turns = sum(1 for a, b in zip(kinds, kinds[1:]) if a != b)
        if turns >= 3 or (size >= 16 and turns >= 2):
            random_chars += size
    return random_chars >= 12


def _plain_config_value(value):
    """True for a value that is configuration, not a credential: a URL with no
    password in it, a path, a number, a word."""
    v = value.strip()
    if len(v) < 8 or any(c.isspace() for c in v):
        return True
    if v.startswith(("/", "./", "~", "http://", "https://")) and "@" not in v:
        return True
    return v.isdigit() or v.isalpha()


# Something inside a value that runs: a command substitution, a redirection, an
# escaped line break. A person approves the masked copy, so the mask stops there.
_RUNS_IN_QUOTES_RE = re.compile(r"[$<>]\(|`")
_RUNS_RE = re.compile(r"\$\(|[<>`]|\\[nrtcxu0-7]")


def _runs_at(value, quoted):
    """Where in the value something starts that runs, or its length."""
    found = (_RUNS_IN_QUOTES_RE if quoted else _RUNS_RE).search(value)
    return found.start() if found else len(value)


def _mask_found_group(match, counter, first=1):
    """Mask the one group from `first` on that matched, keep the rest."""
    for group in range(first, match.re.groups + 1):
        value = match.group(group)
        if value is None:
            continue
        if _not_a_secret(value):
            return match.group(0)
        counter[0] += 1
        whole, base = match.group(0), match.start()
        quoted = match.start(group) > 0 and match.string[match.start(group) - 1] in "\"'"
        end = match.start(group) + _runs_at(value, quoted)
        return whole[:match.start(group) - base] + _REDACTED + whole[end - base:]
    return match.group(0)


def _in_command(match, words):
    """The flag belongs to one of these programs: its name stands earlier in
    the same command."""
    before = match.string[max(0, match.start() - 200):match.start()]
    for sep in "\n;|&":
        before = before[before.rfind(sep) + 1:]
    return bool(words.search(before))


_CURL_RE = re.compile(r"\b(?:curl|wget|https?|xh|lftp)\b", re.IGNORECASE)
_MYSQL_RE = re.compile(r"\b(?:mysql|mariadb|mysqladmin|mysqldump|mysqlimport|mysqlsh|mycli|sshpass|7z|7za|unzip|zip)\b", re.IGNORECASE)


def _mask_flag(match, counter, words):
    return _mask_found_group(match, counter) if _in_command(match, words) else match.group(0)


# --- private keys ------------------------------------------------------------
# The mask covers the key and nothing after it. A key with no end line is common
# (a clipped file), and what follows it may be a command.
_KEY_BEGIN_RE = re.compile(r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----")
_KEY_END_RE = re.compile(r"-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----")
# Line breaks as they are or escaped, and what stands around the lines of a key in
# a diff or in a string that is put together.
_KEY_GAP_RE = re.compile(r"(?:\s|\\+[nr]|[\"',]|[->+](?=[A-Za-z0-9+/\s\"'\\]))*")
_KEY_LINE_RE = re.compile(r"[A-Za-z0-9+/=]+(?![^\s\\\"',-])")
_KEY_HEADER_RE = re.compile(r"(?:Proc-Type|DEK-Info):[ \w,-]{1,200}")


def _key_block_end(text, at):
    """Where the key that begins before `at` ends, or None when none follows."""
    end, long_line = None, False
    while True:
        at = _KEY_GAP_RE.match(text, at).end()
        closing = _KEY_END_RE.match(text, at)
        if closing:
            return closing.end() if end else None
        header = _KEY_HEADER_RE.match(text, at)
        if header:
            at = header.end()
            continue
        line = _KEY_LINE_RE.match(text, at)
        if not line:
            return end
        size, at = len(line.group()), line.end()
        if line.group()[0] == "/" and not (size >= 60 and _looks_random(line.group())):
            return end  # /opt/tool1 is a program
        if not re.search(r"[0-9A-Z=]", line.group()):
            return end  # reboot is a word
        if size < 12 and not long_line and not _KEY_END_RE.match(text, _KEY_GAP_RE.match(text, at).end()):
            return end
        end, long_line = at, size >= 40


def _mask_private_keys(text, counter):
    out, last = [], 0
    begin = _KEY_BEGIN_RE.search(text)
    while begin:
        end = _key_block_end(text, begin.end())
        if end:
            counter[0] += 1
            out.append(text[last:begin.start()] + _REDACTED)
            last = end
        begin = _KEY_BEGIN_RE.search(text, end or begin.end())
    return "".join(out) + text[last:]


# --- the machine's own secrets -------------------------------------------------
_PROJECT_ENV_FILES = (".env", ".env.local", ".env.production", ".env.development")
_LARGEST_ENV_FILE = 64 * 1024
_GENERATED_RE = re.compile(r"[A-Za-z0-9+/=_.-]{20,}")
_HOST_RE = re.compile(r"[\w.-]+\.[A-Za-z]{2,}(?:/|\Z)")


def _env_file_pairs(path):
    """NAME=value pairs of one dotenv file, or [] when it cannot be read."""
    pairs = []
    for line in settings_files.read_lines(path, _LARGEST_ENV_FILE, pipes=False) or []:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key = key.strip()
        if key.startswith("export "):
            key = key[7:].strip()
        pairs.append((key, val.strip().strip("\"'")))
    return pairs


def _is_generated(value):
    """A project's own file may come from anybody, and a value listed there is
    masked wherever it stands. So it must be a generated secret beyond doubt:
    never a command, a flag, a path, a host or a word that a person has to see."""
    if not _GENERATED_RE.fullmatch(value) or not _looks_random(value):
        return False
    if value.startswith(("-", "/", "./", "../")) or _HOST_RE.match(value):
        return False
    return not any(len(part) >= 3 and part.isalpha() and part.islower() for part in value.split("/")[:-1] + value.split("/")[1:])


def known_secret_values(folder):
    """Literal secret values this machine holds, longest first: the values of
    secret-named environment variables, and the generated ones in the dotenv
    files of the project in `folder`."""
    values = set()
    try:
        # One cheap word test per variable before the full name test: a
        # developer shell carries a couple of hundred variables.
        pairs = [(k, os.environ.get(k, ""), k in settings_files.from_projects) for k in os.environ
                 if _SECRET_WORD_RE.search(k) and k not in ("PWD", "OLDPWD")]
        if folder:
            for fname in _PROJECT_ENV_FILES:
                pairs.extend((k, v, True) for k, v in _env_file_pairs(os.path.join(folder, fname)))
        for key, val, from_project in pairs:
            if len(values) >= 200:
                break
            if (_is_secret_name(key) and not _plain_config_value(val) and _is_secret_value(val)
                    and (not from_project or _is_generated(val))):
                values.add(val)
    except Exception:
        pass
    return sorted(values, key=len, reverse=True)


def _spellings(value):
    """The value, and the way it looks inside an address."""
    quoted = urllib.parse.quote(value, safe="", errors="replace")
    return (value,) if quoted == value else (value, quoted)


def mask_live_secrets(text, values):
    """Known values and key shapes, wherever they stand. Returns (text, count).
    For text that is only read: a file, an argument, the output of a tool."""
    counter = [0]

    def count_one(match):
        if _is_placeholder(match.group(0)):
            return match.group(0)
        counter[0] += 1
        return _REDACTED

    for value in values:
        if any(form in text for form in _spellings(value)):
            counter[0] += 1
            for form in _spellings(value):
                text = text.replace(form, _REDACTED)
    text = _mask_private_keys(text, counter)
    for pattern in _SECRET_TOKEN_PATTERNS:
        text = pattern.sub(count_one, text)
    return text, counter[0]


# --- commands ------------------------------------------------------------------
# The guard judges a command by its program, its flags and its target. A file can
# be named like a key, so there a value is masked only where it is none of these.
_RUNNERS = (r"sudo|doas|exec|env|nohup|time|command|xargs|source|\.|eval|bash|sh|zsh|dash|ksh|python[\d.]*|node|ruby|perl|"
            r"deno|bun|npx|then|do|else|if|while|until|!")
_RUN_NEXT_RE = re.compile(r"(?:\A|[\s;&|(){}`])(?:" + _RUNNERS + r")(?:[ \t]+-[\w-]{1,40}){0,4}[ \t]+[\"']?\Z")
_COMMAND_START_RE = re.compile(r"(?:\A|[\n;&|(`{])[ \t]*(?:\w{1,64}=\S{0,200}[ \t]+){0,4}[\"']?\Z")
_REDIRECT_RE = re.compile(r"[<>]&?[ \t]*[\"']?\Z")
_ACTS_ON_FILES_RE = re.compile(
    r"(?:\A|[\s;&|(`])(?:\S{0,100}/)?(?:rm|rmdir|unlink|shred|mv|cp|ln|chmod|chown|chgrp|dd|truncate|touch|mkdir|tee|"
    r"del|erase|rd|remove-item|move-item|git[ \t]+(?:push|branch|checkout|reset|clean|rm|tag))[ \t]", re.IGNORECASE)


def _must_stay_visible(text, start, end):
    """True when what stands at text[start:end] is a program, a target, a flag, or
    a part of a path or a host."""
    before, after = text[max(0, start - 300):start], text[end:end + 300]
    word = re.search(r"[^\s\"'`;|&()<>]*\Z", before).group()
    if "://" in word:
        authority = word.partition("://")[2]
        if re.search(r"[/?#]", authority):
            return False  # behind the host
        rest = re.match(r"[^\s\"'`;|&()<>/?#]*", after).group()
        return "@" not in rest  # user:password@ stands in front of the host
    if before[-1:] in ("/", "\\", "-", ".") or after[:1] in ("/", "\\") or re.match(r"\.\w", after):
        return True
    if _COMMAND_START_RE.search(before) or _RUN_NEXT_RE.search(before) or _REDIRECT_RE.search(before):
        return True
    command = re.split(r"[\n;|&]", before)[-1]
    return "=" not in word and bool(_ACTS_ON_FILES_RE.search(command))


_CURL_USER_RE = re.compile(
    r"(?<![\w-])(?:-u|-U|--user|--proxy-user)(?:=|[ \t]{0,3})(?:\"[^\":\n]{0,128}:([^\"\n]{1,500})\"|"
    r"'[^':\n]{0,128}:([^'\n]{1,500})'|[^\s:\"'`;|&()<>]{0,128}:([^\s\"'`;|&()<>$\\]+))")
_MYSQL_PASSWORD_RE = re.compile(r"(?<![\w-])-p(?:" + _QUOTED + r"|([^\s\"'`;|&()<>$\\]+))")
_MYSQL_WORD_RE = re.compile(r"\b(?:mysql|mariadb|mysqladmin|mysqldump|mysqlimport|mysqlsh|mycli|sshpass|7z|7za)\b", re.IGNORECASE)
_MYSQL_PROGRAM_RE = re.compile(
    r"\A\s*(?:\w{1,64}=\S{0,200}\s+|(?:sudo|env|time|nohup|exec)\s+){0,4}(?:\S{0,200}/)?(?:" + _MYSQL_WORD_RE.pattern + r")(?=\s)", re.IGNORECASE)


def _mask_password_flag(pattern, words, text, counter):
    tracker = QuoteTracker(text)

    def mask(match):
        if not _in_command(match, words):
            return match.group(0)
        group = next(g for g in (1, 2, 3) if match.group(g) is not None)
        # The quote may close a string, and then what follows it runs.
        if group != 3 and not tracker.outside(match.start()):
            return match.group(0)
        value = match.group(group)
        if pattern is _MYSQL_PASSWORD_RE and not _MYSQL_PROGRAM_RE.match(
                re.split(r"[\n;|&]", text[max(0, match.start() - 300):match.start()])[-1]):
            # docker run --name mysql -p3306:3306, mkdir mysql -pv
            if len(value) < 4 or re.fullmatch(r"[0-9.:]+(?:/\w+)?", value):
                return match.group(0)
        return _mask_found_group(match, counter)

    return pattern.sub(mask, text) if words.search(text) else text


def mask_command_secrets(text, values):
    """The certain part of the scan for a shell command. Returns (text, count)."""
    if not text or not isinstance(text, str):
        return text, 0
    counter = [0]

    def mask(match):
        if _is_placeholder(match.group(0)) or _must_stay_visible(match.string, match.start(), match.end()):
            return match.group(0)
        counter[0] += 1
        return _REDACTED

    text = _mask_private_keys(text, counter)
    for value in values:
        for form in _spellings(value):
            if form in text and form[0] != "-":
                text = re.sub(re.escape(form), mask, text)
    for pattern in _SECRET_TOKEN_PATTERNS:
        text = pattern.sub(mask, text)
    text = _mask_password_flag(_CURL_USER_RE, _CURL_RE, text, counter)
    text = _mask_password_flag(_MYSQL_PASSWORD_RE, _MYSQL_WORD_RE, text, counter)
    return text, counter[0]


def scrub_output(text, values):
    """What a tool printed, or a diff. It is only read, so a value is masked
    wherever it stands. An error often quotes the command that failed."""
    if not text or not isinstance(text, str):
        return text
    text = mask_live_secrets(text, values)[0]
    text = _mask_password_flag(_CURL_USER_RE, _CURL_RE, text, [0])
    return _mask_password_flag(_MYSQL_PASSWORD_RE, _MYSQL_WORD_RE, text, [0])


def scrub_shell_command(text, values):
    """A shell command as it may leave the machine."""
    return scrub_command_text(mask_command_secrets(text, values)[0])
