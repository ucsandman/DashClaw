"""What a tool call is aimed at, without the values it carries.

A repository's own rules (app/lib/guard/repo-boundary.ts) have to know which
project, branch, host, bucket or table an MCP call or a file write names. They
do not need the passwords, rows and texts that travel beside those names. This
module reduces a call to the names:

  mcp_arguments(tool_name, tool_input)  the arguments of an MCP tool as JSON
  file_facts(path, text)                the settings a written config file changes

A value is kept only when there is a reason to keep it. When in doubt it is
blanked. This is a reduction, not a proof: a short secret under a harmless key
that reads like a name (`{"note_id": "hunter"}`) is not recognized.

Imported only when a call needs it, never at hook start: the value checks come
from dashclaw_repo_digest (the module that also decides which names a rule may
carry), and that import costs about 10 ms. When the module is not installed
beside the hooks, only plain words are kept.
"""

import json
import re

REDACTED = "[REDACTED]"
TEXT = "[text]"            # words written for people
LITERAL = "'?'"            # a value inside SQL or a quoted part of a command
# An address that was there and could not be read safely. Never a local one, so
# a rule that asks "does this stay on this machine?" does not hear a yes.
UNREADABLE = "unreadable.invalid"

INPUT_CAP = 2000           # UTF-16 units of JSON sent for one MCP call
FACTS_CAP = 4096           # the server's cap for act.file.content_excerpt
SQL_CAP = 1200
COMMAND_CAP = 1000
SCAN_CAP = 16 * 1024       # characters of one value that are looked at
SHAPE_CAP = 4000           # characters that decide whether a text is SQL
MAX_DEPTH = 6              # the same limits the server reads with
MAX_KEYS = 80
MAX_ITEMS = 50
MAX_LINES = 400
MAX_LINE = 400


def clip_units(text, cap):
    """Cut to `cap` UTF-16 code units, the unit the server counts."""
    if len(text) * 2 <= cap:
        return text
    used = 0
    for i, ch in enumerate(text):
        used += 2 if ord(ch) > 0xFFFF else 1
        if used > cap:
            return text[:i]
    return text


# ── the value checks ────────────────────────────────────────────────────────

class _Fallback(object):
    """Used when dashclaw_repo_digest is not installed: plain words only."""

    _WORD = re.compile(r"^[A-Za-z][A-Za-z_./\-]{0,40}$")

    @staticmethod
    def scrub_text(text):
        return text

    @classmethod
    def env_fact(cls, key, value):
        shape = "plain" if cls._WORD.match(value) else "secret"
        return {"key": key, "shape": shape, "value": value}


_TOOLS = None


def _tools():
    global _TOOLS
    if _TOOLS is None:
        try:
            import dashclaw_repo_digest
            dashclaw_repo_digest.scrub_text("probe")
            dashclaw_repo_digest.env_fact("A", "b")
            _TOOLS = dashclaw_repo_digest
        except Exception:
            _TOOLS = _Fallback
    return _TOOLS


def _have_scrubber():
    return _tools() is not _Fallback


def _scrub(text):
    return _tools().scrub_text(text) if text else text


# ── keys ────────────────────────────────────────────────────────────────────

_KEY_WORD = re.compile(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+")

_SECRET_WORDS = frozenset("""
    password passwords passwd passphrase passcode pass pwd pw pin pins secret secrets token tokens credential
    credentials cred creds private bearer authorization auth authentication cookie cookies jwt hmac otp totp mfa
    signature sig salt pepper nonce seed webhook webhooks hook cert certificate pem pfx session license licence
    cvv cvc ssn iban card phone mobile dob birthday birthdate passport
""".split())
# Written in one piece: `dbpassword`, `clientsecret`.
_SECRET_PIECES = ("password", "passwd", "passphrase", "secret", "token", "credential", "apikey", "accesskey",
                  "privatekey", "authkey", "bearer")
# `environment_key`, `primary_key`: a key that names something. Any other
# `<word>_key` is treated as a secret.
_NAMING_KEY_WORDS = frozenset("""
    env environment project flag feature segment issue primary foreign sort partition cluster order group row column
    field space workspace object file dataset index cache parent epic board stage
""".split())
_SELECTOR_WORDS = frozenset("""
    project projects proj branch branches ref refs env environment stage target namespace ns host hostname hosts
    server url uri endpoint bucket buckets table tables schema schemas database databases db dbname dataset
    collection cluster context app apps application service services site workspace stack stacks region zone account
    org organization organisation owner repo repository path paths file files filename folder directory dir destination
    dest source id ids uuid workflow tag tags version release image base head instance tenant subscription warehouse
    connection profile portal domain remote inventory function functions topic queue slug view index
""".split())
_PATH_WORDS = frozenset("path paths file files filename folder directory dir destination dest source".split())
# Rows, parameters and documents: data, whatever the keys inside are called.
_PAYLOAD_WORDS = frozenset("""
    params parameters bindings binds values value rows row records record documents document data payload items item
    object objects properties attributes variables envs input fields metadata set update body
""".split())
_COMMAND_KEYS = frozenset("command commands cmd script shell args argv arguments cli exec run".split())
_PROSE_KEYS = frozenset("""
    body message messages title description comment comments text subject summary note notes reason commit_message
    content contents new_str old_str new_string old_string newtext oldtext prompt instructions html markdown question
    answer reply caption topic search
""".split())
_SQL_KEYS = frozenset("sql statement statements".split())
_MAYBE_SQL_KEYS = frozenset("query queries command cmd content text ddl".split())
_NAME_KEYS = ("name", "key", "variable", "var", "field", "setting", "parameter", "option", "header", "variable_name",
              "variablename", "secret_name", "env_var")
_VALUE_KEYS = frozenset("value val values content data default plaintext text new_value newvalue current_value".split())
_FILE_TEXT_KEYS = frozenset(("content", "new_string"))      # the two the server reads
# Same test as mcpFile() in repo-boundary.ts.
_FILE_SERVER = re.compile(r"file|fs|desktop|editor|shell|terminal")
_NOT_FILE_SERVER = re.compile(r"git|drive|figma")


def key_words(key):
    return [w.lower() for w in _KEY_WORD.findall(key)]


def key_is_secret(key):
    """Does the NAME of a field say its value is a secret or a personal number?"""
    low = key.lower()
    if any(piece in low for piece in _SECRET_PIECES):
        return True
    words = key_words(key)
    if any(w in _SECRET_WORDS for w in words):
        return True
    for i, word in enumerate(words):
        if word in ("key", "keys") and i > 0 and words[i - 1] not in _NAMING_KEY_WORDS:
            return True
    return False


def _is_selector(key):
    return any(w in _SELECTOR_WORDS for w in key_words(key))


# ── single values ───────────────────────────────────────────────────────────

_EMAIL = re.compile(r"[A-Za-z0-9._%+\-]+@(?=[A-Za-z0-9.\-]+\.[A-Za-z]{2,})")
_IPV4 = re.compile(r"^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?$")
_DIGITS_ONLY = re.compile(r"^[+(\d][\d\s().\-/+]*$")
_PAIR = re.compile(r"^(-{0,2}[A-Za-z_][\w.\-]*)=(.*)$", re.S)
_REF = re.compile(r"^[A-Za-z0-9][\w./\-]{0,200}$")
_LONG_RUN = re.compile(r"[A-Za-z0-9]{16,}")
_SLASH = re.compile(r"[\\/]")


def _address(fact):
    host = fact.get("host") or ""
    if ":" in host:
        host = "[%s]" % host
    port = ":%d" % fact["port"] if fact.get("port") is not None else ""
    return "%s://%s%s%s" % (fact.get("scheme") or "url", host, port, fact.get("path") or "")


def _no_people(text):
    """`jane@acme.io` names a person; the domain names a place."""
    return _EMAIL.sub(lambda m: m.group(0) if m.group(0) == "git@" else "[user]@", text) if "@" in text else text


def _number_like(text):
    return bool(_DIGITS_ONLY.match(text)) and sum(c.isdigit() for c in text) >= 7 \
        and not _IPV4.match(text) and not _DATE.match(text)


def _path(value):
    """A file path with generated-looking and token-shaped parts blanked."""
    if len(value) > 1024 or "\n" in value or len(value.split()) > 6:
        return TEXT
    parts = re.split(r"([\\/])", value)
    for i, part in enumerate(parts):
        if len(part) < 2:
            continue
        runs = _LONG_RUN.findall(part)
        if _scrub(part) != part or any(_tools().env_fact("part", run)["shape"] != "plain" for run in runs):
            parts[i] = REDACTED
    return _no_people("".join(parts))


def reduce_string(key, value, depth=0):
    """One text value of a structured call. `key` has been checked already: it
    does not name a secret."""
    text = value.strip()
    if not text:
        return ""
    if len(text) > SCAN_CAP:
        return TEXT
    selector = _is_selector(key)
    if _number_like(text):
        return text if selector and len(text) <= 20 else REDACTED
    email = _no_people(text)
    if email != text and "://" not in text:
        return email if re.match(r"^\[user\]@[\w.\-]+$", email) else REDACTED
    # An id is public by the name of its key; `project_id` is how the digest
    # is told so, whatever this tool calls it.
    fact = _tools().env_fact("project_id" if selector else "value", text)
    shape = fact.get("shape")
    if shape == "url":
        return _address(fact)
    if "://" in text:
        return REDACTED if "\n" in text or " " in text else "%s://%s" % (text.split("://", 1)[0][:20], UNREADABLE)
    words = len(text.split())
    if shape == "plain" and (words == 1 or (selector and words <= 3)):
        return text
    if words > 1 and not (selector and _SLASH.search(text)):
        return TEXT
    pair = _PAIR.match(text) if depth < 3 else None
    if pair:
        name = pair.group(1)
        return "%s=%s" % (name, REDACTED if key_is_secret(name) else reduce_string(name, pair.group(2), depth + 1))
    if selector and _SLASH.search(text) and (_REF.match(text) or any(w in _PATH_WORDS for w in key_words(key))):
        return _path(text)
    return REDACTED


# ── SQL ─────────────────────────────────────────────────────────────────────

# SQL, as opposed to a sentence that opens with "update" or "create".
_SQL_OBJECT = (r"(?:(?:or\s+replace|unique|temp(?:orary)?|materialized|external|foreign|global|local|unlogged|transient|"
               r"recursive)\s+)*(?:table|view|index|database|schema|role|user|policy|function|procedure|trigger|type|"
               r"extension|sequence|warehouse|stage|pipe|stream|task|publication|subscription|server|domain|keyspace|"
               r"dataset|aggregate|tablespace|system|default|rule|column|constraint|owned|collection|model)\b")
_SQL_SHAPE = re.compile(
    r"^\s*\(?\s*(?:select\s+(?:[\s\S]*?\bfrom\b|[\s\S]*?[(*@=]|\d)|with\s+(?:recursive\s+)?[\"`\w]+\s*(?:\([^)]*\)\s*)?as\s*"
    r"(?:(?:not\s+)?materialized\s*)?\(|explain\s*(?:\(|analyze|verbose|select|with|insert|update|delete)|"
    r"insert\s+(?:ignore\s+)?(?:into|overwrite)\b|replace\s+into\b|update\s+(?:only\s+)?[\w.\"`\[\]-]+(?:\s+(?:as\s+)?\w+)?\s+set\b|"
    r"delete\s+from\b|drop\s+" + _SQL_OBJECT + r"|alter\s+" + _SQL_OBJECT + r"|create\s+" + _SQL_OBJECT + r"|"
    r"truncate\s+(?:table\s+)?[\w.\"`]+\s*(?:,|;|$|cascade\b|restart\b|restrict\b)|grant\s[\s\S]*?\bto\b|revoke\s[\s\S]*?\bfrom\b|"
    r"merge\s+into\b|call\s+[\w.]+\s*\(|vacuum\s*(?:\(|full|analyze|[\w.\"]+\s*;?\s*$|;|$)|begin\s*(?:;|$)|"
    r"set\s+(?:local\s|session\s|role\s|[\w.]+\s*(?:=|\bto\b))|copy\s+[\w.\"(][\s\S]*?\b(?:from|to)\s+['@s]|do\s+\$|"
    r"refresh\s+materialized\b|(?:show|describe)\s+[\w.]+\s*;?\s*$|exec(?:ute)?\s+[\w.]+\s*(?:\(|@|;|$))", re.I)
# The same three steps, in the same order, as gradeSql() in command-analysis.ts.
# What is left is what the server judges, so its verdict on the statement holds.
_SQL_LINE_COMMENT = re.compile(r"--[^\n]*")
_SQL_BLOCK_COMMENT = re.compile(r"/\*[\s\S]*?\*/")
_SQL_LITERAL = re.compile(r"'(?:[^']|'')*'")
_SQL_DOLLAR = re.compile(r"\$([A-Za-z_]\w{0,30})?\$(.*?)(?:\$(?:\1)?\$|$)", re.S)
_SQL_QUOTED = re.compile(r"\"((?:[^\"\\]|\\.|\"\")*)\"|`([^`]*)`")
# A double quoted word is a name right after one of these, or beside a dot.
_SQL_NAME_BEFORE = re.compile(
    r"(?:\b(?:from|join|into|update|table|exists|only|database|schema|view|index|on|truncate|role|user|warehouse|"
    r"sequence|policy|function|procedure|type|extension|to|use|dataset)\s*|\.)$", re.I)
_SQL_BARE_PASSWORD = re.compile(r"(\bidentified\s+(?:with\s+\S+\s+)?by|\bpassword)(\s+)(?!'\?'|null\b)[^\s;,)]+", re.I)
_SQL_LONG_NUMBER = re.compile(r"(?<![\w.])\d{7,}(?:\.\d+)?(?![\w.])")
_SQL_WORD = re.compile(r"[A-Za-z_][\w$]*|\d+(?:\.\d+)?")
_SQL_KEYWORDS = frozenset("""
    select with show explain describe insert update delete drop truncate alter create grant revoke merge call vacuum
    begin end set replace copy do execute exec use refresh into from table database schema index view or and not where
    values join on only if exists cascade restrict analyze analyse commit rollback transaction materialized function
    trigger policy role user warehouse sequence type extension reindex cluster comment lock notify load rename optimize
    repair kill import attach detach reassign security upsert as returning limit order group by having union all distinct
    pg_terminate_backend pg_cancel_backend setval nextval column constraint add to language declare perform loop then else
""".split())
_SQL_NAMES_NEXT = frozenset("""
    from join into update table exists only database schema view index truncate role user warehouse sequence on
""".split())
_SQL_WRITE = re.compile(
    r"\b(?:insert\s+into|update|delete\s+from|drop\s+\w+|truncate(?:\s+table)?|alter\s+\w+|create\s+(?:or\s+replace\s+)?\w+|"
    r"grant|revoke|merge\s+into)\b(?:\s+[\w.\"`]{1,80}){0,2}(?:\s+set\b)?", re.I)


def _sql_skeleton(text):
    """Keywords and the names they act on; every other word is dropped. For
    text whose quotes cannot be paired with confidence, where a piece of a
    value may stand outside them."""
    out = []
    named = False
    kept = False
    last = 0
    for m in _SQL_WORD.finditer(text):
        gap = text[last:m.start()]
        last = m.end()
        word = m.group(0)
        low = word.lower()
        out.append(re.sub(r"[^\s;(),.*=<>]", "", gap))
        if low in _SQL_KEYWORDS:
            out.append(word)
            named = low in _SQL_NAMES_NEXT or (named and low in ("if", "not"))
            kept = False
        else:
            # `public.accounts`: the part after the dot belongs to the name.
            kept = (named or (kept and gap == ".")) and _plain_name(word)
            out.append(word if kept else "?")
            named = False
    out.append(re.sub(r"[^\s;(),.*=<>]", "", text[last:]))
    return "".join(out)


def _plain_name(word):
    return _tools().env_fact("project_id", word)["shape"] == "plain" and not _number_like(word)


def _sql_literal(match):
    inner = match.group(0)[1:-1]
    # `COPY t FROM 's3://acme-prod/x'`, `dblink('host=db dbname=orders ...')`:
    # the address stays, whatever else is in the literal goes.
    if "://" in inner or "host=" in inner.lower():
        fact = _tools().env_fact("url", inner)
        if fact.get("shape") == "url":
            return "'%s'" % _address(fact).replace("'", "")
    return LITERAL


def _sql_quoted(match):
    name = match.group(1) if match.group(1) is not None else match.group(2)
    before = match.string[max(0, match.start() - 24):match.start()]
    is_name = match.group(2) is not None or _SQL_NAME_BEFORE.search(before) or \
        match.string[match.end():match.end() + 1] == "."
    if is_name and all(_plain_name(p) for p in name.split(".") if p) and name:
        return match.group(0)
    return '"?"'


def _sql_shaped(text):
    # One space between words: the pattern is slow on long runs of blanks.
    return bool(_SQL_SHAPE.match(" ".join(text.split())[:SHAPE_CAP]))


def is_sql(text):
    return _sql_shaped(_SQL_BLOCK_COMMENT.sub(" ", _SQL_LINE_COMMENT.sub(" ", text[:SCAN_CAP])))


def sql_form(sql):
    """The statement with its values taken out: verbs, table and column names
    and addresses stay, literals and comments go."""
    text = _SQL_LITERAL.sub(_sql_literal, _SQL_BLOCK_COMMENT.sub(" ", _SQL_LINE_COMMENT.sub(" ", sql[:SCAN_CAP])))
    text = " ".join(text.split())
    unsure = not _sql_shaped(text) or "\\'" in sql or '\\"' in sql or "'" in _SQL_LITERAL.sub("", text) \
        or _SQL_QUOTED.sub("", text).count('"') % 2 == 1
    if unsure or not _have_scrubber():
        text = _sql_skeleton(text)
    else:
        text = _SQL_DOLLAR.sub(lambda m: " " + _sql_skeleton(m.group(2)) + " ", text)
        text = _SQL_QUOTED.sub(_sql_quoted, text)
        text = _SQL_BARE_PASSWORD.sub(r"\1\2" + LITERAL, text)
        text = _no_people(_scrub(text))
    text = _SQL_LONG_NUMBER.sub("0", text)
    text = " ".join(text.split())
    if len(text) > SQL_CAP:
        # Never cut off the statement that matters: what is written comes first.
        writes = []
        for m in _SQL_WRITE.finditer(text):
            if m.group(0) not in writes:
                writes.append(m.group(0))
        text = clip_units("; ".join(writes[:20]) + "; " + text if writes else text, SQL_CAP)
    return text


# ── commands ────────────────────────────────────────────────────────────────

_QUOTED_PART = re.compile(r"'([^']*)'|\"((?:[^\"\\]|\\.)*)\"")
_RUNS_TEXT = re.compile(r"(?:\s-l?c|\s-Command|\beval|\bssh\s+[^\s'\"]+)\s*$")


def command_form(command, depth=0):
    """A command with its quoted texts taken out and secrets scrubbed."""
    # Unpaired quotes make the pairing below slow, so fewer characters of them.
    text = command[:SCAN_CAP if command.count('"') < 500 else SHAPE_CAP]
    if is_sql(text):
        return sql_form(text)
    if not _have_scrubber():
        return TEXT

    def quoted(m):
        inner = m.group(1) if m.group(1) is not None else m.group(2)
        mark = m.group(0)[0]
        if not inner:
            return m.group(0)
        if is_sql(inner):
            return mark + sql_form(inner).replace(mark, "") + mark
        if depth < 3 and _RUNS_TEXT.search(m.string[max(0, m.start() - 80):m.start()]):
            return mark + command_form(inner, depth + 1).replace(mark, "") + mark
        if re.search(r"\s", inner):
            return mark + "?" + mark
        kept = reduce_string("value", inner)
        return mark + ("?" if kept in (REDACTED, TEXT) else kept) + mark

    text = _QUOTED_PART.sub(quoted, _scrub(text))
    return clip_units(_no_people(_scrub(text)), COMMAND_CAP)


# ── MCP arguments ───────────────────────────────────────────────────────────

# Short flags that take a password, a login or a header in common tools. The
# word after one of them goes, except a port.
_LOOSE_FLAGS = frozenset(["-p", "-P", "-a", "-u", "-U", "-H"])


class _Reducer(object):
    def __init__(self, tool_name):
        parts = tool_name.split("__")
        self.server = (parts[1] if len(parts) > 1 else "").lower()
        verb = parts[-1] if parts else ""
        self.writes_files = bool(_FILE_SERVER.search(self.server)) and not _NOT_FILE_SERVER.search(self.server)
        # `set_secret`, `create_api_key`: the value is the secret.
        self.secret_tool = key_is_secret(verb)

    def text(self, key, value, payload, path):
        name = key.lower()
        if name in _SQL_KEYS:
            return sql_form(value)
        if name in _MAYBE_SQL_KEYS and is_sql(value):
            return sql_form(value)
        if name in _COMMAND_KEYS:
            return command_form(value)
        if name in _FILE_TEXT_KEYS and self.writes_files:
            return file_facts(path, value) or TEXT
        if name in _PROSE_KEYS:
            return TEXT if value.strip() else ""
        if payload and not _is_selector(key):
            # `["STAGE=prod", "DB_PASS=..."]`: the setting's own name decides.
            pair = _PAIR.match(value)
            if pair and _is_selector(pair.group(1)):
                return reduce_string(key, value)
            fact = _tools().env_fact("value", value.strip())
            return _address(fact) if fact.get("shape") == "url" else REDACTED
        return reduce_string(key, value)

    def items(self, key, values, depth, payload, path):
        out = []
        last = ""
        for value in values[:MAX_ITEMS]:
            flag = last if isinstance(last, str) and last.startswith("-") else ""
            if flag and "=" not in flag and (key_is_secret(flag.lstrip("-")) or (
                    flag in _LOOSE_FLAGS and not re.match(r"^\d{1,5}(?::\d{1,5})?$", str(value)))):
                out.append(REDACTED)
            elif isinstance(value, str) and key.lower() in _COMMAND_KEYS and not re.search(r"\s", value):
                # One word of an argument list. A flag is a name.
                out.append(value if re.match(r"^--?[A-Za-z][\w\-]{0,40}$", value) else reduce_string("target", value))
            else:
                out.append(self.walk(key, value, depth + 1, payload, path))
            last = value
        return out

    def walk(self, key, value, depth, payload=False, path=""):
        if depth > MAX_DEPTH:
            return REDACTED
        if key and key_is_secret(key):
            return REDACTED if value not in (None, "", [], {}) else value
        if value is None or isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            if payload and not _is_selector(key):
                return REDACTED
            return value if abs(value) < 10 ** 6 or _is_selector(key) else REDACTED
        if isinstance(value, str):
            return self.text(key, value, payload, path)
        if isinstance(value, (list, tuple)):
            return self.items(key, list(value), depth, payload or self._payload(key), path)
        if isinstance(value, dict):
            return self.fields(key, value, depth, payload)
        return REDACTED

    @staticmethod
    def _payload(key):
        words = key_words(key)
        return bool(words) and words[-1] in _PAYLOAD_WORDS

    def fields(self, key, value, depth, payload):
        payload = payload or self._payload(key) or key.lower() in ("env", "environment")
        pairs = [(str(k), v) for k, v in list(value.items())[:MAX_KEYS]]
        named = {k.lower(): v for k, v in pairs}
        path = named.get("path") or named.get("file_path") or named.get("filename") or named.get("destination") or ""
        # {"name": "DB_PASSWORD", "value": "..."}: the secret's name is beside it.
        secret_pair = self.secret_tool or any(
            isinstance(named.get(n), str) and key_is_secret(named[n]) for n in _NAME_KEYS)
        out = {}
        # Names first, then the rest, then lists and objects: if the cap cuts,
        # it cuts what matters least.
        for k, v in sorted(pairs, key=lambda kv: (isinstance(kv[1], (dict, list, tuple)),
                                                  not _is_selector(kv[0]), kv[0])):
            shown = k if re.match(r"^[$@]?[A-Za-z_][\w.\-$]{0,63}$", k) and _scrub(k) == k else "[key]"
            if secret_pair and k.lower() in _VALUE_KEYS:
                out[shown] = REDACTED if v not in (None, "") else v
            elif k.lower() in ("name", "key") and payload and isinstance(v, str) and depth > 1:
                out[shown] = reduce_string("value", v)
            else:
                try:
                    out[shown] = self.walk(k, v, depth + 1, payload, path if isinstance(path, str) else "")
                except Exception:  # one odd value must not hide the others from the rules
                    out[shown] = REDACTED
        return out


def mcp_arguments(tool_name, tool_input):
    """The arguments of an MCP call as compact JSON, at most INPUT_CAP units."""
    if not isinstance(tool_input, dict) or not tool_input:
        return "{}"
    reduced = _Reducer(tool_name or "").walk("", tool_input, 0)
    return clip_units(json.dumps(reduced, ensure_ascii=False), INPUT_CAP)


def reduce_json(value):
    """A JSON object or list found inside a command, reduced the same way."""
    return json.dumps(_Reducer("").walk("", value, 0), ensure_ascii=False)


# ── file writes ─────────────────────────────────────────────────────────────

# Files whose settings say where commands land. For any other file a rule reads
# the path alone (CONFIG_FILE, CONFIG_CODE and editStaysLocal in repo-boundary.ts).
_CONFIG_PATH = re.compile(
    r"(?:^|/)\.env[^/]*$|\.(?:ya?ml|jsonc?|toml|ini|cfg|conf|properties|tfvars|hcl|env|vars)$|(?:^|/)\.[\w.\-]*rc$|"
    r"\.local\.[a-z]+$|(?:^|/)config/local[.\-][^/]+$|(?:^|/)(?:local_settings|settings_local)\.py$|"
    r"(?:^|/)(?:config|settings|environments?|env|inventor(?:y|ies))/(?:.*/)?[^/]+\.(?:exs?|py|rb|js|cjs|mjs|ts|php|pkl|nix)$|"
    r"(?:^|/)(?:localsettings|wp-config)\.php$|(?:^|/)(?:kubeconfig|\.terraform/environment)$|"
    r"(?:^|/)[^/.]*(?:secret|credential)[^/]*$", re.I)
_FACT_LINE = re.compile(r"^([ \t]*(?:-[ \t]+)?(?:export[ \t]+|set[ \t]+)?[\"']?)([A-Za-z_][\w.\-]*)([\"']?[ \t]*[=:][ \t]*)(.*)$")
# `[env.lab.vars]`, and `@local:` as wp-cli.yml writes it.
_FACT_SECTION = re.compile(r"^\s*(?:\[+[\"']?[\w.\-]+(?:[\"']?\.[\"']?[\w.\-]+)*[\"']?\]+|@[\w\-]{1,60}:?)\s*$")
_FACT_COMMENT = re.compile(r"^\s*(?:#|//|;|--|\*|/\*)")
_FACT_TOKEN = re.compile(r"[A-Za-z][A-Za-z0-9+.\-]{1,20}://[^\s\"'`,;<>()\[\]{}]+|[A-Za-z0-9][A-Za-z0-9_.\-]*(?::\d{2,5}\b)?")
# A name made of parts, `acme-prod`, `db.acme.io`, or an address with a port.
_COMPOUND = re.compile(r"^(?:[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*[-_.][A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*(?::\d{2,5})?|"
                       r"localhost(?::\d{2,5})?|\d{1,3}(?:\.\d{1,3}){3}(?::\d{2,5})?)$")
# Keys whose value picks a target, as repo-boundary.names.ts and settingTakes() read them.
_FACT_SELECTOR = re.compile(
    r"env|stage|target|mode|profile|tier|project|account|subscription|portal|tenant|org|connection|workspace|app|service|"
    r"site|name|namespace|context|cluster|stack|settings_module|configuration|config|region|host|url|uri|dsn|database|"
    r"db|bucket|dataset|server|instance|remote|inventory|limit|network|branch|dest|schema|endpoint|port", re.I)
_FACT_ADDRESS_KEY = re.compile(r"(?:HOST|URL|URI|DSN|SERVER|ENDPOINT)$", re.I)


# `deploy@ssh.acme.io:2222/srv/www`: the host is a target, the login is not.
_LOGIN_AT_HOST = re.compile(r"^[\w.+\-]+@([A-Za-z0-9][A-Za-z0-9.\-]*(?::\d{2,5})?)(?:[:/][^\s@]*)?$")


def _fact_value(key, value):
    if key_is_secret(key) and not _FACT_ADDRESS_KEY.search(key):
        return REDACTED
    if value.lower() in ("true", "false", "null", "none", "on", "off", "yes", "no") or re.match(r"^\d{1,5}$", value):
        return value
    selector = bool(_FACT_SELECTOR.search(key))
    # Something is there and nothing says it is local.
    blank = UNREADABLE if selector else REDACTED
    if value == REDACTED:
        return blank
    fact = _tools().env_fact("project_id" if selector else "value", value)
    if fact.get("shape") == "url":
        return _address(fact)
    if fact.get("shape") == "plain" and not re.search(r"\s", value) and not _number_like(value) \
            and _no_people(value) == value and (selector or _COMPOUND.match(value)):
        return value
    login = _LOGIN_AT_HOST.match(value)
    if login and _COMPOUND.match(login.group(1)) and _tools().env_fact("value", login.group(1))["shape"] == "plain":
        return "[user]@" + login.group(1)
    return blank


def _fact_names(text):
    """Addresses and compound names in a line that is not one plain setting."""
    names = []
    for token in _FACT_TOKEN.findall(text):
        if "://" in token:
            fact = _tools().env_fact("url", token)
            shown = _address(fact) if fact.get("shape") == "url" else ""
        else:
            token = token.rstrip(".:-_")
            shown = token if _COMPOUND.match(token) and _tools().env_fact("value", token)["shape"] == "plain" else ""
        if shown and shown not in names:
            names.append(shown)
    return names[:20]


def file_facts(path, text):
    """The settings a write changes: key names, the addresses and target names
    they are given, and nothing else of the text. '' for a file whose content
    no rule reads."""
    if not text or not _CONFIG_PATH.search((path or "").replace("\\", "/")):
        return ""
    out = []
    for line in _scrub(text[:SCAN_CAP]).split("\n")[:MAX_LINES]:
        line = line.rstrip()
        if not line.strip() or len(line) > MAX_LINE or _FACT_COMMENT.match(line):
            continue
        if _FACT_SECTION.match(line):
            out.append(line.strip())
            continue
        m = _FACT_LINE.match(line)
        if m is None:
            names = _fact_names(line)
            if names:
                out.append("- " + " ".join(names))
            continue
        head, key, sep, rest = m.groups()
        value = re.sub(r"\s+(?:#|//).*$", "", rest).rstrip().rstrip(",").rstrip()
        quote = value[:1] if value[:1] in "\"'" and value[-1:] == value[:1] and len(value) > 1 else ""
        value = value[1:-1] if quote else value
        if key_is_secret(key) and not _FACT_ADDRESS_KEY.search(key):
            out.append(head + key + sep + quote + REDACTED + quote)
        elif value and value != REDACTED and (re.search(r"\s", value) or (not quote and value[0] in "{[")):
            out.append(head + key + sep + "[ " + " ".join(_fact_names(value)) + " ]")
        else:
            out.append(head + key + sep + quote + (_fact_value(key, value) if value else "") + quote)
    return clip_units("\n".join(out), FACTS_CAP)
