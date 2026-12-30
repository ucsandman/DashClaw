#!/usr/bin/env python3
"""
DashClaw database containment (Neon) — the staging medium for the
`db_branch` containment basis.

See docs/rfcs/2026-09-04-database-containment.md. The file basis stages a
mutation in a git worktree; this module stages a Postgres mutation on an
ephemeral Neon branch of the same database, so the operator reviews the
statement, the schema diff and the output once and Promote replays the
ORIGINAL command against production.

Imported by dashclaw_pretool.py (detect + branch + rewrite) and
dashclaw_posttool.py (schema diff + credential scrub). Stdlib only, like
every hook script here.

SECRET DISCIPLINE: this module is the only place a production connection URL
is ever read. It is never logged, never sent to DashClaw, and never written
to session state — only the branch HOST and the Neon ids are persisted, and
every string that leaves the machine goes through scrub_db_credentials()
first. Callers must keep that property: log the host, never the URL.
"""

import glob
import hashlib
import hmac
import json
import os
import re
import tempfile
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

# Quoting-aware segmentation, shared with the classifier so the hook's notion
# of "this segment runs psql" matches the one the server grades on.
from dashclaw_agent_intel.command_parser import parse_command, split_chain_texts
from dashclaw_agent_intel.settings_files import parse_line, read_lines
from dashclaw_agent_intel.state_files import read_state, write_state

# ---------------------------------------------------------------------------
# Environment
# ---------------------------------------------------------------------------

# Neon's control-plane API. Overridable ONLY so the hook test suite can point
# the client at a local mock: these requests carry the operator's NEON_API_KEY
# as a Bearer token, so a production installation must never set this.
NEON_API_BASE_DEFAULT = "https://console.neon.tech/api/v2"
_DEFAULT_TTL_HOURS = 72
_HTTP_TIMEOUT = 10
# A Neon account with many projects must not stall PreToolUse: the endpoint
# probe walks at most this many pages of 100 before giving up (set
# NEON_PROJECT_ID to skip the walk entirely).
_MAX_PROJECT_PAGES = 10


def db_containment_enabled():
    """DB containment kill switch, independent of DASHCLAW_CONTAINMENT (which
    covers both media). Read per call, not at import: the hook processes one
    tool call per process, and tests drive this through the environment."""
    return (os.environ.get("DASHCLAW_DB_CONTAINMENT") or "1") != "0"


def neon_api_key():
    return os.environ.get("NEON_API_KEY") or ""


def neon_api_base():
    return (os.environ.get("DASHCLAW_NEON_API_BASE") or NEON_API_BASE_DEFAULT).rstrip("/")


def ttl_hours():
    raw = os.environ.get("DASHCLAW_DB_CONTAINMENT_TTL_HOURS")
    try:
        return max(1, int(raw)) if raw else _DEFAULT_TTL_HOURS
    except (TypeError, ValueError):
        return _DEFAULT_TTL_HOURS


def utc_now_iso():
    """RFC3339 timestamp, the format Neon's API speaks."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def expires_at_iso(now=None):
    """RFC3339 expiry Neon self-deletes the branch at. Expiry IS the cleanup
    story (RFC): a session that never finishes leaves nothing behind."""
    base = now or datetime.now(timezone.utc)
    return (base + timedelta(hours=ttl_hours())).strftime("%Y-%m-%dT%H:%M:%SZ")


# ---------------------------------------------------------------------------
# Detection: is this command talking to a Postgres database, and which one?
# ---------------------------------------------------------------------------

_PG_URL_RE = re.compile(r"postgres(?:ql)?://[^\s'\"<>`]+", re.IGNORECASE)

# Postgres clients whose mere presence in the command slot makes the segment a
# database act (RFC "Evidence classifier"). Mirrors the server's classifyShell
# list — a hook classifier that diverges from the server's is worse than a
# shared over-tag, since the server does the real grading.
_DB_BARE_CLIENTS = frozenset({"psql", "pg_restore"})
_PRISMA_DB_SUBCOMMANDS = frozenset({
    ("db", "push"), ("db", "execute"),
    ("migrate", "deploy"), ("migrate", "dev"), ("migrate", "reset"),
})
_DRIZZLE_DB_SUBCOMMANDS = frozenset({"push", "migrate", "drop"})
# `npx prisma …` / `pnpm dlx drizzle-kit …` are the way these tools are
# actually invoked; the runner is not the act.
_RUNNERS = frozenset({"npx", "pnpm", "yarn", "bunx", "bun", "npm"})
_RUNNER_PASSTHROUGH = frozenset({"dlx", "exec", "run"})


def _basename(token):
    token = (token or "").replace("\\", "/").rsplit("/", 1)[-1]
    if token.lower().endswith(".exe"):
        token = token[:-4]
    return token.lower()


def _segment_words(parsed):
    """Non-flag words of one parsed segment, in order, with runner prefixes
    dropped.

    parse_command already strips leading KEY=VALUE assignments, wrappers
    (sudo/env/timeout/…) and redirections, and it tokenizes quote-aware — so a
    `git commit -m "fix the psql thing"` never surfaces `psql` in the command
    slot."""
    base = parsed.get("base_command") or ""
    if not base:
        return []
    words = [base]
    if parsed.get("subcommand"):
        words.append(parsed["subcommand"])
    words.extend(parsed.get("targets") or [])
    words = [_basename(w) for w in words]
    while words and words[0] in _RUNNERS:
        words.pop(0)
        while words and words[0] in _RUNNER_PASSTHROUGH:
            words.pop(0)
    return words


def _segments(command):
    """Every sequential AND piped segment of the command, parsed. `psql` in
    the second stage of a pipe is still a database act."""
    segments = []
    for chain_text in split_chain_texts(command or ""):
        parsed = parse_command(chain_text)
        pipes = parsed.get("pipes") or []
        segments.extend(pipes if pipes else [parsed])
    return segments


def is_db_command(command):
    """True when this Bash command targets a Postgres database.

    Used ONLY to decide whether to advertise `allow_contained:db` and, later,
    to rewrite the command — the risk grading stays server-side. Over-tagging
    is therefore cheap (the server still decides); under-tagging silently
    removes the feature, which is why the URL-literal arm is deliberately
    broad."""
    if not command:
        return False
    if _PG_URL_RE.search(command):
        return True
    for parsed in _segments(command):
        words = _segment_words(parsed)
        if not words:
            continue
        head = words[0]
        rest = words[1:]
        if head in _DB_BARE_CLIENTS:
            return True
        if head == "prisma" and len(rest) >= 2 and (rest[0], rest[1]) in _PRISMA_DB_SUBCOMMANDS:
            return True
        if head == "drizzle-kit" and rest and rest[0].split(":")[0] in _DRIZZLE_DB_SUBCOMMANDS:
            return True
    return False


def has_pg_url_literal(command):
    """True when the command text itself carries a postgres(ql):// literal.

    Used by the pretool gate to EXCLUDE such commands from database
    containment: the ledger's sensitive-data scan redacts a connection string
    inside a recorded act, and promotion replays the recorded act byte-for-
    byte, so a literal-carrying command could be staged and then never
    replayed (the CLI refuses a redaction marker). Those commands stay on the
    approval rail. The detector and the rewrite below still handle literals —
    the module stays general for any future caller that records differently."""
    return bool(command) and bool(_PG_URL_RE.search(command))


def _read_database_url_from_env_file(path):
    """DATABASE_URL out of a dotenv file — that ONE key, nothing else, and it
    never leaves this process except as the branch URL handed to the rewritten
    command."""
    for line in read_lines(path) or ():
        pair = parse_line(line)
        if pair and pair[0] == "DATABASE_URL":
            return pair[1]
    return None


def _split_netloc(url):
    """(userinfo, host, port) for a postgres URL's authority, or None.

    Hand-split rather than urlsplit().hostname because a password with a `%`
    or a non-ASCII byte makes urlsplit's re-assembly lossy, and this URL must
    round-trip byte-for-byte apart from the host."""
    match = re.match(r"^(postgres(?:ql)?://)(.*)$", url or "", re.IGNORECASE)
    if not match:
        return None
    rest = match.group(2)
    authority = re.split(r"[/?#]", rest, 1)[0]
    userinfo, sep, hostport = authority.rpartition("@")
    if not sep:
        userinfo, hostport = "", authority
    host, colon, port = hostport.rpartition(":")
    if not colon or not port.isdigit():
        host, port = hostport, ""
    return userinfo, host, port


def _host_of(url):
    parts = _split_netloc(url)
    return parts[1] if parts else ""


def endpoint_id(url):
    """Neon endpoint id = the host up to the first dot (`ep-…`), or None when
    the URL is not a Neon endpoint."""
    host = _host_of(url)
    if not host.lower().endswith(".neon.tech"):
        return None
    # libpq prefers a server named in the options, so replacing the host in
    # front would not move the connection.
    if re.search(r"[?&]\s*(?:host|hostaddr|service)\s*=", urllib.parse.unquote(url), re.IGNORECASE):
        return None
    candidate = host.split(".", 1)[0]
    return candidate if candidate.startswith("ep-") else None


def database_name(url):
    """The database component of a Postgres URL (`…/neondb?sslmode=require`
    -> `neondb`), or None. Neon's compare_schema needs it."""
    match = re.match(r"^postgres(?:ql)?://[^/]*/([^?#]*)", url or "", re.IGNORECASE)
    if not match:
        return None
    name = urllib.parse.unquote(match.group(1))
    return name or None


def detect_db_target(command, workspace):
    """The PRODUCTION connection URL this command addresses, or None.

    The first place that has one decides (RFC "Target resolution"): a
    postgres(ql):// literal in the command, then DATABASE_URL in the
    environment, then DATABASE_URL from <workspace>/.env.local, then
    <workspace>/.env. A later place never replaces an earlier one: an agent can
    write to the workspace, and a Neon URL there must not make an act on another
    database look like one that can run on a copy. None when nothing resolves
    or the host is not a Neon endpoint — the caller then simply doesn't
    advertise `allow_contained:db` and the verdict lands as require_approval,
    today's behavior.

    NEVER log or transmit the return value."""
    literal = _PG_URL_RE.search(command or "")
    url = literal.group(0).rstrip("'\";,") if literal else os.environ.get("DATABASE_URL")
    for fname in (".env.local", ".env") if workspace else ():
        url = url or _read_database_url_from_env_file(os.path.join(workspace, fname))
    return url if url and endpoint_id(url) else None


# ---------------------------------------------------------------------------
# Does the command stay on the copy?
#
# A contained command runs without asking a person, because it only touches a
# copy. That holds when every part of it uses the address the rewrite below
# sets. So this reads the whole command and accepts only what it fully
# understands. Everything else is not advertised, and a person decides.
# ---------------------------------------------------------------------------

# Stands for $DATABASE_URL in a word. No shell word can hold a NUL.
_OWN_URL = "\0"
_EXIT_CODE = "\0?"  # and for $?, which is a number and never a file name
_OWN_URL_RE = r"\$(?:DATABASE_URL(?![A-Za-z0-9_])|\{DATABASE_URL\})"
# One piece of a command line. What matches none of these is not understood:
# other variables, substitutions, globs, braces, background jobs, files written.
_PIECE_RE = re.compile(r"""
    (?P<space>[ \t]+|\#[^\n]*)
  | (?P<joined>\\\n)
  | (?P<quiet>(?:2>&1|(?:&|[12])?>[ ]?/dev/null)(?=[\s;|&]))
  | <<(?P<dash>-?)[ \t]*(?P<quote>['"]?)(?P<tag>\w+)(?P=quote)(?=[ \t\n])
  | (?P<op>&&|\|\||[;|\n]|<(?![<(&>]))
  | '(?P<single>[^']*)'
  | "(?P<double>(?:[^"$`\\]|\$\?|OWN)*)"
  | (?P<plain>(?:[\w@%+=:,./^-]|OWN)+)
""".replace("OWN", _OWN_URL_RE), re.VERBOSE)

# Another server inside the SQL: psql runs every backslash command it meets, so
# \connect, \! and \i count anywhere. \. and \N belong to COPY data. The rest is
# SQL that gives the database itself a link to another server, or that runs a
# text it puts together, which can't be read here. psql does that too with the
# last error message, which can hold a backslash command.
_LEAVES_IN_SQL_RE = re.compile(r"""
    \\(?!\.|N)
  | (?i: \bdblink | _fdw | \bU&["'] | \bexecute\b | \bquery_to_xml | \bts_(?:stat|rewrite)\b | \bLAST_ERROR_
  | \b(?:create|alter|drop)\s+subscription\b
  | \A(?=.*\bsubscription\b).*\bconnection\b | \A(?=.*\bserver\b).*\boptions\b )
""", re.VERBOSE | re.DOTALL)
# An address a migration tool may use instead of DATABASE_URL, such as Prisma's
# directUrl, a variable with another name in its settings, and the switch that
# lets a .env replace what the rewrite sets.
_OTHER_ADDRESS_RE = re.compile(
    r"(?i:postgres(?:ql)?://|\.neon\.tech|\boverride\b[\"']?\s*:\s*true)"
    r"|\benv(?:\.|[(\[]\s*[\"'])(?!DATABASE_URL\b)[A-Z]")
# Settings that make a .env replace what the rewrite sets, or that name another
# .env or another drizzle.config (TEST_CONFIG_PATH_PREFIX).
_OTHER_FILE_RE = re.compile(r"\s*(?:export\s+)?(?:DOTENV_CONFIG_(?:OVERRIDE|PATH)|TEST_CONFIG_PATH_PREFIX)\b")
# drizzle.config.ts and prisma.config.ts are programs, and there are endless ways
# to write one that uses another address. So only the plain form is accepted:
# these statements, then one object of known settings.
_CONFIG_TOKEN_RE = re.compile(r"""//[^\n]*|/\*.*?\*/|\s+|'[^'\\\n]*'|"[^"\\\n]*"|[\w$]+|.""", re.DOTALL)
_CONFIG_URL_RE = re.compile(
    r"\bprocess \. env (?:\. DATABASE_URL\b|\[ (?:'DATABASE_URL'|\"DATABASE_URL\") \])(?: !| as string\b| (?:\| \||\? \?) (?:'[^']*'|\"[^\"]*\"))?"
    r"|\benv \( (?:'DATABASE_URL'|\"DATABASE_URL\") \)")
_CONFIG_STATEMENTS_RE = re.compile(r"""
    import\ ['"]dotenv/config['"]\ (?:;\ )?
  | import\ (?:type\ )?\{\ (?:type\ )?\w+(?:\ ,\ (?:type\ )?\w+){0,3}(?:\ ,)?\ \}\ from\ ['"](?:drizzle-kit|prisma/config|dotenv)['"]\ (?:;\ )?
  | import\ (?:\*\ as\ )?dotenv\ from\ ['"]dotenv['"]\ (?:;\ )?
  | (?:dotenv\ \.\ |require\ \(\ ['"]dotenv['"]\ \)\ \.\ )?config\ \(\ (?:\{\ path\ :\ ['"](?:\./)?\.env[\w.-]*(?<!\.example)(?<!\.sample)(?<!\.template)['"]\ (?:,\ )?\}\ )?\)\ (?:;\ )?
  | if\ \(\ !\ \0\ \)\ (?:\{\ )?throw\ new\ Error\ \(\ (?:'[^']*'|"[^"]*")\ \)\ (?:;\ )?(?:\}\ )?
""", re.VERBOSE)
_CONFIG_OBJECT_RE = re.compile(
    r"(?:export default|module \. exports =) (?:defineConfig \( (\{ .*\}) \)|(\{ .*\})(?: (?:satisfies|as) Config)?)(?: ;)? ?",
    re.DOTALL)
_CONFIG_KEYS = frozenset(
    "dialect schema out dbCredentials url verbose strict breakpoints migrations table prefix tablesFilter schemaFilter "
    "extensionsFilters casing introspect ssl rejectUnauthorized entities roles provider path seed engine datasource".split())
_PRISMA_SCHEMAS = ("prisma/schema.prisma", "schema.prisma")
_OWN_LINE_RE = re.compile(r"\s*(?:#|(?:export\s+)?DATABASE_URL\s*=)")
_ENV_FILES = (".env*", "prisma/.env*")
_LARGEST_SQL_FILE = 1024 * 1024

# Commands that only print. What they print may go into a database client.
_PRINTERS = frozenset({"echo", "cat"})
_HARMLESS = _PRINTERS | {"true", "pwd", "head", "tail", "grep", "wc"}

# (short flags, short options with a value, long flags, long options with a
# value). An option that is missing here may name a server or a file to write.
_PSQL_OPTIONS = (
    "1aAbeEnqsStxXzwl", "cfvPFRTdUp",
    "single-transaction echo-all echo-errors echo-queries echo-hidden no-align csv html no-readline quiet "
    "single-step single-line tuples-only expanded no-psqlrc no-password list",
    "command file set variable pset field-separator record-separator table-attr dbname username port",
)
_PG_RESTORE_OPTIONS = (
    "aceCOsvx1w", "djnNtTFUpISP",
    "data-only clean create exit-on-error no-owner schema-only verbose no-privileges no-acl single-transaction "
    "if-exists no-password disable-triggers no-comments no-publications no-subscriptions no-tablespaces",
    "dbname jobs schema exclude-schema table trigger format username port index superuser function section role",
)
_PRISMA_OPTIONS = (
    "f", "n",
    "accept-data-loss force-reset skip-generate skip-seed force create-only stdin", "name file schema",
)
_DRIZZLE_OPTIONS = ("", "", "force strict verbose", "")


def _read_text(path):
    """A plain file of a sensible size, else None. Also None when `a/../b` goes
    through a link: some programs drop `a/..` first and open another file."""
    try:
        if not os.path.isfile(path) or os.path.getsize(path) > _LARGEST_SQL_FILE:
            return None
        if os.path.realpath(path) != os.path.realpath(os.path.normpath(path)):
            return None
        with open(path, encoding="utf-8", errors="replace", newline="") as f:
            return f.read()
    except Exception:
        return None


def _leaves_in_sql(text):
    """Whether this SQL may reach another server, as far as it can be read."""
    if _LEAVES_IN_SQL_RE.search(text):
        return True
    before = ""
    for line in re.split(r"[\r\n]", text):
        line = line.strip()
        if line.startswith("'") and (before.endswith("'") or "--" in before):
            return True  # SQL makes one string of two that a line break separates
        before = line or before
    return False


def _shell_parts(command):
    """The command as a list of {op, words, files, sql}: the operator before the
    part, its words, the files it reads from and its heredoc. None when anything
    in it is not understood."""
    def new_part(op):
        return {"op": op, "words": [], "files": [], "sql": ""}

    if "\0" in command:
        return None
    text = command + "\n"  # so that the last part ends like every other
    parts, part, word, wants_file, at = [], new_part(""), None, False, 0
    heredoc = None  # (its piece, its part) until the line ends and the body starts
    while at < len(text):
        piece = _PIECE_RE.match(text, at)
        if not piece:
            return None
        at, kind = piece.end(), piece.lastgroup
        if kind == "joined":
            if word is not None:
                return None  # the shell joins the two halves of the word
            continue
        if kind in ("single", "double", "plain"):
            found = piece.group(kind)
            if kind != "single":
                found = re.sub(_OWN_URL_RE, _OWN_URL, found).replace("$?", _EXIT_CODE)
            word = (word or "") + found
            continue
        if word is not None:
            if kind in ("quiet", "tag") or text[piece.start()] in "<#":
                return None  # x2>&1 is not the word x and 2>&1, and 2<x has no word 2
            part["files" if wants_file else "words"].append(word)
            word, wants_file = None, False
        if kind == "tag":
            if heredoc or wants_file:
                return None
            heredoc = piece, part
        elif kind == "op":
            op = piece.group("op")
            if wants_file:
                return None
            if op == "<":
                wants_file = True
                continue
            if heredoc and op == "\n":
                heredoc[1]["sql"], at = _heredoc_body(text, at, heredoc[0])
                if heredoc[1]["sql"] is None:
                    return None
                heredoc = None
            if part["words"]:
                parts.append(part)
                part = new_part(op)
            elif part["files"] or part["sql"] or heredoc or op != "\n":
                return None  # an empty line after `|` or `&&` changes nothing
    # Something is left over when the command ends with a backslash.
    return None if word is not None or part["words"] or wants_file else parts


def _heredoc_body(command, start, heredoc):
    """(body, where the command goes on), or (None, 0). The command ends with a
    line break."""
    at, body = start, []
    while at < len(command):
        end = command.index("\n", at)
        line = command[at:end]
        if (line.lstrip("\t") if heredoc.group("dash") else line) == heredoc.group("tag"):
            text = "\n".join(body)
            expands = not heredoc.group("quote") and re.search(r"[$`]", text)
            return (None, 0) if expands else (text, end + 1)
        body.append(line)
        at = end + 1
    return None, 0


def _read_options(words, options):
    """([(option, value)], [other words]), or None for an option that is not
    listed. Long options must be written out: psql takes --ho for --host."""
    flags, with_value, long_flags, long_with_value = options
    found, others, at = [], [], 0
    while at < len(words):
        word = words[at]
        at += 1
        if word.startswith("--"):
            name, given, value = word[2:].partition("=")
            if name in long_flags.split() and not given:
                continue
            if name not in long_with_value.split():
                return None
            name = "--" + name
        elif word.startswith("-"):
            rest = word[1:].lstrip(flags)
            if not rest and len(word) > 1:
                continue
            if not rest or rest[0] not in with_value:
                return None
            name, value = "-" + rest[0], rest[1:]
            given = value
        else:
            others.append(word)
            continue
        if not given:
            if at >= len(words):
                return None
            value = words[at]
            at += 1
        found.append((name, value))
    return found, others


def _reads_clean_sql(folder, names):
    texts = [_read_text(os.path.join(folder, name)) for name in names]
    return None not in texts and not any("\0" in text for text in texts) and not _leaves_in_sql("".join(texts))


def _same_host(host, prod_url):
    """Whether this host is the one of prod_url, pooled or not. No host counts."""
    return not host or host.replace("-pooler.", ".") == _host_of(prod_url).replace("-pooler.", ".")


def _client_stays(words, folder, prod_url):
    """psql and pg_restore take the server from -h, from a connection string in
    place of the database name, or from PGHOST."""
    tool = words[0]
    read = _read_options(words[1:], _PSQL_OPTIONS if tool == "psql" else _PG_RESTORE_OPTIONS)
    if read is None:
        return False
    found, others = read
    databases = [value for name, value in found if name in ("-d", "--dbname")]
    if tool == "psql":
        databases += others[:1]
    if not all(d == _OWN_URL or re.fullmatch(r"\w[\w-]*", d) for d in databases):
        return False
    # psql puts the value of a variable into the SQL. These can't add a name.
    values = [value for name, value in found if name in ("-v", "--set", "--variable")]
    if tool == "psql" and not all(re.fullmatch(r"\w+(?:=(?:\d*|on|off|true|false))?", v) for v in values):
        return False
    if _OWN_URL not in databases and not _same_host(os.environ.get("PGHOST"), prod_url):
        # The command goes where PGHOST says. When that is another database, a
        # copy of this one would show the reviewer the wrong result.
        return False
    if tool == "pg_restore":
        return bool(databases)
    return _reads_clean_sql(folder, [value for name, value in found if name in ("-f", "--file") and value != "-"])


def _names_only_our_url(path, text):
    """Whether these settings of Prisma or drizzle-kit name DATABASE_URL and no
    other address. None when they name no address at all."""
    if path.endswith(".prisma"):
        urls = re.findall(r"^[^\S\n]*\w*url\s*=\s*([^\n]*)", re.sub(r"//[^\n]*", "", text), re.IGNORECASE | re.MULTILINE)
        return all(re.fullmatch(r"env\(\s*\"DATABASE_URL\"\s*\)\s*", url) for url in urls) if urls else None
    tokens = [word for word in _CONFIG_TOKEN_RE.findall(text) if not word.isspace() and not word.startswith(("//", "/*"))]
    if re.search("\r(?!\n)|[\0\1\u2028\u2029]", text) or any(word in ("'", '"', "`", "\\") for word in tokens):
        return False  # a line end only JavaScript sees, an escape, or quotes that do not pair up on one line
    # A string stays one word, whatever is in it.
    code = _CONFIG_URL_RE.sub("\0", " ".join(word.replace(" ", "\1") for word in tokens)) + " "
    start = 0
    while True:
        statement = _CONFIG_STATEMENTS_RE.match(code, start)
        if not statement:
            break
        start = statement.end()
    found = _CONFIG_OBJECT_RE.fullmatch(code, start)
    if not found:
        return False
    words = re.findall(r"""'[^']*'|"[^"]*"|\S+""", found.group(1) or found.group(2))
    named = None
    for number, word in enumerate(words):
        following = words[number + 1] if number + 1 < len(words) else ""
        name = word.strip("'\"")
        if following == ":":
            value = words[number + 2] if number + 2 < len(words) else ""
            if name not in _CONFIG_KEYS or (name == "url") != (value == "\0"):
                return False
            if os.path.basename(path).startswith("prisma.") and name == "schema" and (
                    re.sub(r"^\./", "", value.strip("'\"")) not in _PRISMA_SCHEMAS):
                return False  # a schema that is not read here
            named = named or name == "url" or None
        elif not (word in ("{", "}", "[", "]", ":", ",", "\0", "true", "false") or word[0] in "'\"" or word.isdigit()):
            return False
    return named


def _looks_only_here(folder):
    """Without a package.json Prisma uses the one of a parent folder and the .env
    beside it, and `pnpm exec` starts the tool there. A schema named in
    package.json and a config in .config are not read here either."""
    if glob.glob(os.path.join(glob.escape(folder), ".config", "prisma*")):
        return False
    try:
        return "schema" not in json.loads(_read_text(os.path.join(folder, "package.json"))).get("prisma", {})
    except Exception:
        return False


def _after_the_host(url):
    """Database and settings: `?schema=…` is another place on the same server."""
    return re.sub(r"^\w+://[^/?#]*", "", url or "")


def _migration_stays(words, folder, workspace, prod_url):
    """Prisma and drizzle-kit read the server from their own files. It is
    DATABASE_URL for sure only when no other address is at hand."""
    prisma = words[0] == "prisma"
    read = _read_options(words[3 if prisma else 2:], _PRISMA_OPTIONS if prisma else _DRIZZLE_OPTIONS)
    if read is None or read[1]:
        return False
    if any(_OTHER_ADDRESS_RE.search(value) for name, value in os.environ.items() if name not in ("DATABASE_URL", "PGHOST")):
        return False
    if any(_OTHER_FILE_RE.match(name) for name in os.environ):
        return False
    def files(base, patterns):
        found = [path for pattern in patterns for path in glob.glob(os.path.join(glob.escape(base), pattern))]
        return [p for p in found if not os.path.isdir(p) and not p.endswith((".example", ".sample", ".template"))]

    given = [os.path.join(folder, value) for name, value in read[0] if name == "--schema"]
    settings = files(folder, ("drizzle.config.*",)) if not prisma else (
        files(folder, ("prisma*.config.*",)) + (given or files(folder, _PRISMA_SCHEMAS)))
    if not _looks_only_here(folder):
        return False
    names_it = False
    env_files = [path for schema in given for path in files(os.path.dirname(schema), (".env*",))]
    for path in settings + env_files + files(folder, _ENV_FILES) + files(workspace or folder, _ENV_FILES):
        text = _read_text(path)
        if text is None or any(_OTHER_ADDRESS_RE.search(line) and not _OWN_LINE_RE.match(line) or _OTHER_FILE_RE.match(line)
                               for line in text.splitlines()):
            return False
        if path in settings:
            named = _names_only_our_url(path, text)
            if not named and (named is False or not prisma):
                return False
            names_it = names_it or bool(named)
        elif not os.environ.get("DATABASE_URL"):
            # Without the variable the tool takes the address from its own .env,
            # and a copy of another database would show the wrong result.
            for line in text.splitlines():
                pair = parse_line(re.sub(r"^\s*export\s", "", line))
                if pair and pair[0] == "DATABASE_URL" and not (
                        _same_host(_host_of(pair[1]) or "?", prod_url) and _after_the_host(pair[1]) == _after_the_host(prod_url)):
                    return False
    if not names_it:
        return False  # its settings are in a place that was not read here
    return _reads_clean_sql(folder, [value for name, value in read[0] if name == "--file"])


def _without_runner(words):
    """`npx prisma …` and `pnpm exec drizzle-kit …` without the runner. Not
    `pnpm prisma …`: that runs a script of the project when one has this name."""
    runner, rest = words[0], words[1:]
    if runner in ("npx", "bunx"):
        return rest[1:] if rest[:1] in (["-y"], ["--yes"]) else rest
    if runner in ("pnpm", "yarn"):
        return rest[1:] if rest[:1] in (["exec"], ["dlx"]) else []
    return words


def stays_on_copy(command, prod_url, folder, workspace):
    """True when the rewritten command can only reach the copy."""
    parts = _shell_parts(command or "")
    texts = [text for part in parts or () for text in part["words"] + [" ".join(part["words"]), part["sql"]]]
    if not parts or any(_leaves_in_sql(text) for text in texts):
        return False
    if os.environ.get("PGHOSTADDR") or os.environ.get("PGSERVICE"):
        return False  # both beat PGHOST, so the target is not DATABASE_URL
    folder = folder or workspace or os.getcwd()
    printed = False  # the stage before in this pipe only prints what is checked here
    for number, part in enumerate(parts):
        words = part["words"]
        head, piped = words[0], part["op"] == "|"
        if piped and not (printed or head in _HARMLESS):
            return False
        if head == "cd":
            # Only at the start and never after || or in a pipe, so that it is
            # sure to happen. `..` means something else behind a symlink.
            around = {part["op"], parts[number + 1]["op"] if number + 1 < len(parts) else ""}
            if (len(words) != 2 or words[1].startswith("-") or ".." in words[1] or os.environ.get("CDPATH")
                    or around - {"", "&&", ";", "\n"} or any(p["words"][0] not in ("cd", "set") for p in parts[:number])):
                return False
            folder = os.path.join(folder, words[1])
            if not os.path.isdir(folder):
                return False
            printed = False
            continue
        if head == "set":
            # Not `set -k`, which turns NAME=value anywhere into an assignment.
            if not all(re.fullmatch(r"[-+][euxo]+|pipefail", w) for w in words[1:]):
                return False
            printed = False
            continue
        if not _reads_clean_sql(folder, part["files"]):
            return False
        printed = head in _PRINTERS and (printed or not piped)
        if head in _HARMLESS:
            if head == "cat" and (any(w.startswith("-") for w in words) or not _reads_clean_sql(folder, words[1:])):
                return False
            continue
        words = _without_runner(words)
        kind = tuple(words[1:3])
        if words[:1] in (["psql"], ["pg_restore"]) and words == part["words"]:
            if not _client_stays(words, folder, prod_url):
                return False
        elif words[:1] == ["prisma"] and kind in _PRISMA_DB_SUBCOMMANDS or (
                words[:1] == ["drizzle-kit"] and kind and kind[0].split(":")[0] in _DRIZZLE_DB_SUBCOMMANDS):
            if not _migration_stays(words, folder, workspace, prod_url):
                return False
        else:
            return False
    return True


# ---------------------------------------------------------------------------
# Rewrite + scrub
# ---------------------------------------------------------------------------

def branch_url(prod_url, branch_host):
    """The production URL with ONLY the host replaced. Neon child branches
    inherit the parent's roles and passwords, so user, password, port, database
    and query string all stay exactly as they were."""
    parts = _split_netloc(prod_url)
    if not parts or not branch_host:
        return prod_url
    userinfo, host, port = parts
    old_authority = (userinfo + "@" if userinfo else "") + host + (":" + port if port else "")
    new_authority = (userinfo + "@" if userinfo else "") + branch_host + (":" + port if port else "")
    return prod_url.replace(old_authority, new_authority, 1)


def _single_quote(value):
    """POSIX single-quoting: everything inside '' is literal, and an embedded
    quote is closed, escaped and reopened. Always quotes (never bare) so the
    emitted prefix is stable regardless of what the URL contains."""
    return "'" + str(value).replace("'", "'\"'\"'") + "'"


def rewrite_command(command, prod_url, contained_url, branch_host):
    """The command as it will run against the contained branch.

    Two arms (RFC "Branch lifecycle"): a command carrying the production URL
    literal gets every occurrence replaced; anything else runs after the
    branch's DATABASE_URL/PGHOST are exported. `DATABASE_URL=… psql …` would not
    do: the shell fills in "$DATABASE_URL" before that assignment, and it only
    reaches the first command of a chain. stays_on_copy says whether the command
    uses these two and nothing else."""
    if prod_url and prod_url in command:
        return command.replace(prod_url, contained_url)
    return ("unset PGHOSTADDR PGSERVICE; export DATABASE_URL=" + _single_quote(contained_url)
            + " PGHOST=" + _single_quote(branch_host) + "; " + command)


_PG_URL_PASSWORD_RE = re.compile(
    r"(postgres(?:ql)?://[^\s:/@'\"]+:)([^@\s'\"]*)(@)", re.IGNORECASE
)


def scrub_db_credentials(text):
    """Redact the password of any postgres(ql)://user:pass@host URL.

    Applied to everything that leaves the machine (artifact content, logs).
    The rewritten statement an operator reviews still shows the user, host and
    database, which is what makes it reviewable, but never the secret."""
    if not text:
        return text
    return _PG_URL_PASSWORD_RE.sub(lambda m: m.group(1) + "[REDACTED]" + m.group(3), text)


# ---------------------------------------------------------------------------
# Session state
#
# Same tempdir + instance-suffix scheme as the containment worktree state in
# dashclaw_pretool.py (a co-installed hook instance must never read this one's
# branch), but a DISTINCT file name: a session can have both a worktree and a
# db branch, and neither may clobber the other.
# ---------------------------------------------------------------------------

_SESSION_ID_RE = re.compile(r"[^A-Za-z0-9_.-]")

_STATE_FIELDS = (
    "ref", "project_id", "parent_branch_id", "branch_id", "host", "db_name",
    "endpoint_id", "created_at", "expires_at",
)


def _safe_session_id(session_id):
    # Session ids come from untrusted stdin; mirrors dashclaw_pretool.py's own
    # sanitizer so a crafted id cannot escape the tempdir.
    if not session_id:
        return ""
    return _SESSION_ID_RE.sub("_", session_id)


def session_state_path(session_id, instance_suffix):
    return os.path.join(
        tempfile.gettempdir(),
        "dashclaw_db_containment_session_" + instance_suffix + "_" + _safe_session_id(session_id) + ".json",
    )


def _seal(session_id, instance_suffix, state):
    """The agent's shell can write this file too, and the hook hands the
    database password to the host it names. So only a state that this hook
    wrote for this session counts; the seal is keyed with the API key."""
    text = json.dumps([session_id, instance_suffix, {field: state.get(field) for field in _STATE_FIELDS}], sort_keys=True)
    key = os.environ.get("DASHCLAW_API_KEY") or ""
    return hmac.new(key.encode("utf-8"), ("dashclaw-db-state-v1\n" + text).encode("utf-8"), hashlib.sha256).hexdigest()


def read_session_state(session_id, instance_suffix):
    """The branch this session already created, or None. Never raises."""
    try:
        data = json.loads(read_state(session_state_path(session_id, instance_suffix)))
    except Exception:
        return None
    if not isinstance(data, dict) or not data.get("branch_id") or not data.get("host"):
        return None
    if not hmac.compare_digest(str(data.get("seal")).encode("utf-8", "replace"), _seal(session_id, instance_suffix, data).encode("utf-8")):
        return None
    return data


def write_session_state(session_id, instance_suffix, state):
    """Best-effort persist so the rest of the session reuses this branch
    instead of creating a second one. Contains ids and the branch HOST only —
    never a connection URL."""
    payload = {field: state.get(field) for field in _STATE_FIELDS}
    payload["seal"] = _seal(session_id, instance_suffix, state)
    try:
        write_state(session_state_path(session_id, instance_suffix), json.dumps(payload))
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Neon control-plane client
# ---------------------------------------------------------------------------

class NeonClient:
    """Minimal Neon API client on urllib.

    Never raises: every method returns None on any failure (no key, HTTP
    error, timeout, malformed body). Callers decide what a None means —
    PreToolUse fails toward interruption, PostToolUse records the evidence it
    does have."""

    def __init__(self, api_key=None, base=None, timeout=_HTTP_TIMEOUT):
        self.api_key = api_key if api_key is not None else neon_api_key()
        self.base = (base or neon_api_base()).rstrip("/")
        self.timeout = timeout

    def _request(self, method, path, body=None):
        if not self.api_key:
            return None
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(
            self.base + path,
            data=data,
            headers={
                "Authorization": "Bearer " + self.api_key,
                "Accept": "application/json",
                "Content-Type": "application/json",
            },
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8", "replace")
        except Exception:
            # Includes urllib.error.HTTPError (a 404 from the endpoint probe is
            # the normal "wrong project" answer, not an error worth raising).
            return None
        if not raw:
            return {}
        try:
            return json.loads(raw)
        except Exception:
            return {"_raw": raw}

    # -- project / endpoint resolution ------------------------------------

    def resolve_project(self, endpoint_id_value):
        """The project id owning this endpoint, or None.

        NEON_PROJECT_ID short-circuits the walk (one API call instead of N);
        otherwise every project is probed with GET
        /projects/{id}/endpoints/{endpoint_id} until one answers."""
        if not endpoint_id_value:
            return None
        configured = os.environ.get("NEON_PROJECT_ID")
        if configured:
            return configured
        cursor = None
        for _ in range(_MAX_PROJECT_PAGES):
            query = "?limit=100" + ("&cursor=" + urllib.parse.quote(cursor) if cursor else "")
            page = self._request("GET", "/projects" + query)
            projects = (page or {}).get("projects") or []
            if not projects:
                return None
            for project in projects:
                project_id = project.get("id")
                if project_id and self.get_endpoint(project_id, endpoint_id_value):
                    return project_id
            cursor = (page or {}).get("pagination", {}).get("cursor") or projects[-1].get("id")
            if not cursor:
                return None
        return None

    def get_endpoint(self, project_id, endpoint_id_value):
        """The endpoint object, or None when this project doesn't own it."""
        resp = self._request(
            "GET",
            "/projects/" + urllib.parse.quote(str(project_id))
            + "/endpoints/" + urllib.parse.quote(str(endpoint_id_value)),
        )
        endpoint = (resp or {}).get("endpoint")
        return endpoint if isinstance(endpoint, dict) else None

    def endpoint_branch_id(self, project_id, endpoint_id_value):
        """The branch the endpoint serves — the parent of the contained
        branch."""
        endpoint = self.get_endpoint(project_id, endpoint_id_value)
        return (endpoint or {}).get("branch_id")

    # -- branch lifecycle --------------------------------------------------

    def create_branch(self, project_id, parent_id, name, expires_at):
        """Create the contained branch and its read_write endpoint. Returns
        (branch_id, host) or None.

        A read_write endpoint is required, not optional: the contained command
        must be able to WRITE to the branch — that is the whole point."""
        body = {
            "branch": {"parent_id": parent_id, "name": name, "expires_at": expires_at},
            "endpoints": [{"type": "read_write"}],
        }
        resp = self._request(
            "POST", "/projects/" + urllib.parse.quote(str(project_id)) + "/branches", body
        )
        if not resp:
            return None
        branch_id = (resp.get("branch") or {}).get("id")
        endpoints = resp.get("endpoints") or []
        host = endpoints[0].get("host") if endpoints and isinstance(endpoints[0], dict) else None
        if not branch_id or not host:
            return None
        return branch_id, host

    def compare_schema(self, project_id, branch_id, base_branch_id, db_name):
        """The schema diff between the contained branch and its parent, or
        None when Neon could not answer. An EMPTY string is a legitimate
        result (data-only change) and is not None."""
        query = "?base_branch_id=" + urllib.parse.quote(str(base_branch_id or ""))
        if db_name:
            query += "&db_name=" + urllib.parse.quote(str(db_name))
        resp = self._request(
            "GET",
            "/projects/" + urllib.parse.quote(str(project_id))
            + "/branches/" + urllib.parse.quote(str(branch_id)) + "/compare_schema" + query,
        )
        if resp is None:
            return None
        if isinstance(resp, dict):
            return resp.get("diff") or resp.get("_raw") or ""
        return str(resp)
