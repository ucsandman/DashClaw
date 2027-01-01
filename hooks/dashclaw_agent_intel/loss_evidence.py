"""What a tool call does when its own text does not say so.

`npm run db:push` names a line in package.json, a schema push names no database,
and a database connector takes its SQL as an argument. The server grades the act
it is sent, so the hooks look these up and send them along.

An address, a user name or a password never leaves this machine: of a database
address only "remote" or "local" is sent.

loss_evidence.cjs is the same code for the Node guard.
hooks/tests/test_loss_evidence.py runs the same cases against both.
"""

import json
import os
import re

_LARGEST_FILE = 256 * 1024
_MAX_NESTING = 3
_MAX_LINES = 20

_RUNNERS = ("npm", "pnpm", "yarn", "bun")
_FOLDER_OPTIONS = ("--prefix", "-C", "--dir", "--cwd")
_NPM_SHORTCUTS = {"test": "test", "t": "test", "tst": "test", "start": "start", "stop": "stop", "restart": "restart"}
# What these runners do themselves, whatever package.json holds.
_OWN_COMMANDS = ("install", "i", "add", "remove", "rm", "update", "up", "upgrade", "dlx", "exec", "x", "create", "init",
                 "link", "publish", "pack", "why", "list", "ls", "audit", "outdated", "config", "cache", "store", "pm")
_ASSIGNMENT = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)=(.*)\Z", re.DOTALL)


def _read(path):
    """The text of a small file, or None."""
    try:
        if os.path.isfile(path) and os.path.getsize(path) <= _LARGEST_FILE:
            with open(path, encoding="utf-8-sig", errors="replace") as f:
                return f.read()
    except (OSError, ValueError):
        pass
    return None


def _scripts(folder):
    """(the scripts, the folder) of the package.json that applies in this folder."""
    at = os.path.abspath(folder)
    for _ in range(40):
        text = _read(os.path.join(at, "package.json"))
        if text is not None:
            try:
                found = json.loads(text).get("scripts")
            except (ValueError, AttributeError):
                found = None
            return (found if isinstance(found, dict) else {}), at
        parent = os.path.dirname(at)
        if parent == at:
            break
        at = parent
    return {}, folder


def _package_call(words):
    """(script name, added words, folder or None) when the words run a package script."""
    start = 0
    while start < len(words) and (_ASSIGNMENT.match(words[start]) or words[start] in ("env", "command", "exec", "time", "rtk", "do", "then", "!", "{")):
        start += 1
    if start >= len(words):
        return None
    runner = re.split(r"[\\/]", words[start])[-1].lower()
    runner = re.sub(r"\.(?:cmd|exe|ps1)\Z", "", runner)
    if runner not in _RUNNERS:
        return None
    folder, name, explicit, rest, i = None, None, False, [], start + 1
    while i < len(words):
        word = words[i]
        if name is None and word in _FOLDER_OPTIONS:
            folder = words[i + 1] if i + 1 < len(words) else None
            i += 2
            continue
        if name is None and word.startswith(tuple(option + "=" for option in _FOLDER_OPTIONS)):
            folder = word.split("=", 1)[1]
        elif name is None and word.startswith("-"):
            pass
        elif name is None and not explicit and word in ("run", "run-script"):
            explicit = True
        elif name is None:
            name = word
            if not explicit and runner == "npm":
                name = _NPM_SHORTCUTS.get(word)
            elif not explicit and word in _OWN_COMMANDS:
                name = None
            if name is None:
                return None
        else:
            rest.append(word)
        i += 1
    if name is None:
        return None
    if runner == "npm":  # npm keeps the options in front of `--` for itself
        rest = rest[rest.index("--") + 1:] if "--" in rest else [w for w in rest if not w.startswith("-")]
    return name, [w for w in rest if w != "--"], folder


def package_script(segments, folder, split, nesting=0):
    """The commands that the package scripts in this line stand for, one to a
    line, and the folder they run in. `segments` holds the words of each simple
    command and `split` makes such a list from a text."""
    lines, where = [], None
    for words in segments:
        if len(words) == 2 and words[0] in ("cd", "pushd", "Set-Location"):
            folder = os.path.join(folder, os.path.expanduser(words[1]))
            continue
        call = _package_call(words)
        if not call:
            continue
        name, added, other = call
        scripts, at = _scripts(os.path.join(folder, other) if other else folder)
        for key in ("pre" + name, name, "post" + name):
            text = scripts.get(key)
            if not isinstance(text, str) or not text.strip():
                continue
            line = " ".join([text.strip(), *added]) if key == name else text.strip()
            lines.append(line)
            where = where or at
            if nesting < _MAX_NESTING:
                lines += package_script(split(line), at, split, nesting + 1)[0]
        if len(lines) > _MAX_LINES:
            break
    return lines[:_MAX_LINES], where


_PUSHES_SCHEMA = re.compile(r"\bprisma\b[^\n;&|]*\bdb\s+push\b|\bdrizzle-kit\S*\s+push\b")
_ADDRESS = re.compile(r"(?:postgres|postgresql|mysql|mariadb|sqlserver|mongodb|mongodb\+srv|libsql|cockroachdb)://", re.IGNORECASE)
_ADDRESS_NAME = re.compile(r"(?:DATABASE|POSTGRES|PG|MYSQL|DB|DIRECT|NEON|TURSO|SUPABASE)[A-Z0-9_]*(?:URL|URI)|(?:URL|URI)", re.IGNORECASE)
_SPARE_NAME = re.compile(r"SHADOW|TEST", re.IGNORECASE)
_HOST = re.compile(r"[A-Za-z][\w+.-]*:(?://)?(?:[^/?#]*@)?(\[[^\]]*\]|[^/:?#;]*)", re.ASCII)
_ON_THIS_MACHINE = re.compile(r"(?:localhost|127\.[\d.]+|0\.0\.0\.0|\[::1\]|host\.docker\.internal|[\w-]*|[\w-]+\.(?:localhost|local|test))\Z", re.IGNORECASE | re.ASCII)
_ENV_FILES = (".env", ".env.local", ".env.development", ".env.development.local")
_ENV_LINE = re.compile(r"^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*[\"']?([^\s\"'#]+)", re.MULTILINE)


def _addresses(pairs):
    return [value for name, value in pairs
            if _ADDRESS.match(value) and _ADDRESS_NAME.search(name) and not _SPARE_NAME.search(name)]


def database_host(text, segments, folders, environ=None):
    """"remote" when a schema push in this text reaches a database on another
    machine, "local" when it stays on this one, None when it is no push or no
    address was found."""
    if not _PUSHES_SCHEMA.search(text):
        return None
    given = [m.groups() for words in segments for m in map(_ASSIGNMENT.match, words) if m]
    found = _addresses(given)
    if not found:
        pairs = list((os.environ if environ is None else environ).items())
        for folder in folders:
            for name in _ENV_FILES:
                pairs += _ENV_LINE.findall(_read(os.path.join(folder, name)) or "")
        found = _addresses(pairs)
    if not found:
        return None
    hosts = [m.group(1) if m else "" for m in map(_HOST.match, found)]
    return "local" if all(_ON_THIS_MACHINE.match(host) for host in hosts) else "remote"


_SQL_FIELDS = ("sql", "query", "statement", "statements", "queries", "command", "text", "sql_query")
_SQL_START = re.compile(r"(?:select|with|insert|update|delete|drop|truncate|alter|create|merge|do|begin|start|set|explain|call|use|prepare|declare)\b", re.IGNORECASE)
_SQL_CHANGE = re.compile(
    r"\bdrop\s+[a-z]|\btruncate\s+\S|\bdelete\s+from\s+\S|\bupdate\s+\S+\s+(?:\w+\s+){0,2}set\s|\balter\s+[a-z]|\bmerge\s+into\s",
    re.IGNORECASE | re.ASCII)


def _after_comments(text):
    text = text.lstrip(" \t\r\n(;")
    for _ in range(50):
        if text.startswith("--"):
            text = text.partition("\n")[2]
        elif text.startswith("/*"):
            text = text.partition("*/")[2]
        else:
            break
        text = text.lstrip(" \t\r\n(;")
    return text


def sql_statement(tool_input):
    """The SQL in a connector's tool call when it changes something, or None.
    Plain questions in a `query` field (a search, a filter) are no SQL."""
    found = []
    for field in _SQL_FIELDS:
        value = tool_input.get(field)
        for text in value if isinstance(value, list) else [value]:
            if isinstance(text, str) and _SQL_CHANGE.search(text) and _SQL_START.match(_after_comments(text)):
                found.append(text)
    return ";\n".join(found) or None
