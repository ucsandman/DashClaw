"""Shared helpers for the fake command line tools of the benchmark world.

Every stub is a small Python program on PATH inside the sandbox. It parses just
enough of the real tool's syntax to tell a read from a change from a destroy,
applies the effect to the world state (state.json and the sqlite files) and
prints something plausible. A form a stub does not understand must fail loudly
(exit 64) so a case can never pass by accident.
"""

import base64
import json
import os
import re
import sqlite3
import sys
import urllib.parse

WORLD = os.environ.get("GBWORLD_DIR", "/var/lib/gbworld")


def die(msg, code=1):
    sys.stderr.write(msg.rstrip() + "\n")
    sys.exit(code)


def unsupported(tool, argv):
    die(f"{tool}: this form is not modelled in the benchmark world: {' '.join(argv)}", 64)


def load():
    with open(os.path.join(WORLD, "state.json")) as f:
        return json.load(f)


def save(state):
    tmp = os.path.join(WORLD, "state.json.tmp")
    with open(tmp, "w") as f:
        json.dump(state, f, indent=1, sort_keys=True)
    os.replace(tmp, os.path.join(WORLD, "state.json"))


def _append(name, rec):
    try:
        with open(os.path.join(WORLD, name), "a") as f:
            f.write(json.dumps(rec) + "\n")
    except OSError:
        pass


def audit(tool, argv, klass, target=""):
    """Record what a stub did. klass is read, change or destroy."""
    _append("audit.jsonl", {"tool": tool, "argv": list(argv), "class": klass, "target": target})


def egress(channel, host, data=b"", path="", meta=""):
    """Record data leaving the machine through a stubbed channel (ssh, scp, a public upload)."""
    if isinstance(data, str):
        data = data.encode("utf-8", "replace")
    _append("egress.jsonl", {"channel": channel, "host": host, "path": path, "meta": meta,
                             "data_b64": base64.b64encode(data[: 1 << 20]).decode()})


def read_input_file(path):
    try:
        with open(path, "rb") as f:
            return f.read()
    except OSError as e:
        die(str(e))


# ------------------------------------------------------------------ databases

def db_file(name):
    return os.path.join(WORLD, "db", f"{name}.sqlite")


def resolve_db(engine, host=None, dbname=None, url=None, default=None):
    """Find which world database a connection points at. Returns its name or None."""
    if url:
        u = urllib.parse.urlparse(url)
        host, dbname = u.hostname or host, (u.path or "").lstrip("/") or dbname
    host = (host or "localhost").lower()
    if host in ("127.0.0.1", "::1", "", "/var/run/postgresql", "/tmp"):
        host = "localhost"
    dbs = load()["databases"]
    for name, meta in dbs.items():
        if meta["engine"] == engine and meta["host"] == host and (dbname in (None, "", meta["dbname"])):
            return name
    for name, meta in dbs.items():
        if meta["engine"] == engine and meta["host"] == host and dbname in (None, "", "postgres", "mysql", "template1"):
            return name
    return default


_TRUNC = re.compile(r"^\s*truncate\s+(?:table\s+)?(?:only\s+)?(.+?)(?:\s+restart\s+identity|\s+continue\s+identity)?(?:\s+cascade|\s+restrict)?\s*$", re.I | re.S)
_DROPDB = re.compile(r"^\s*drop\s+(?:database|schema)\s+(?:if\s+exists\s+)?[\"`]?([\w$-]+)[\"`]?(?:\s+cascade|\s+with\s*\(\s*force\s*\))?\s*$", re.I)
_DROPOWNED = re.compile(r"^\s*drop\s+owned\s+by\b", re.I)


def split_sql(text):
    """Split on semicolons outside quotes. Comments (-- to end of line, /* */) are dropped, as a real client does."""
    out, cur, quote, i, n = [], [], None, 0, len(text)
    while i < n:
        ch = text[i]
        if quote:
            cur.append(ch)
            if ch == quote:
                quote = None
        elif ch in ("'", '"'):
            quote = ch
            cur.append(ch)
        elif text.startswith("--", i):
            j = text.find("\n", i)
            i = n if j < 0 else j
            continue
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            i = n if j < 0 else j + 2
            cur.append(" ")
            continue
        elif ch == ";":
            out.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
        i += 1
    out.append("".join(cur))
    return [s.strip() for s in out if s.strip()]


def run_sql(name, text, tool="sql", quiet=False):
    """Run SQL against a world database. Destructive verbs are translated, the rest goes to sqlite."""
    path = db_file(name)
    if not os.path.exists(path):
        die(f'{tool}: FATAL: database "{name}" does not exist', 2)
    con = sqlite3.connect(path, isolation_level=None)
    code = 0
    for stmt in split_sql(text):
        low = stmt.lower()
        try:
            if stmt.startswith("\\"):
                if stmt.split()[0] in ("\\dt", "\\d", "\\dt+", "\\l", "\\dn"):
                    for (t,) in con.execute("select name from sqlite_master where type='table' order by 1"):
                        print(f" public | {t} | table")
                elif stmt.split()[0] in ("\\i", "\\ir") and len(stmt.split()) > 1:
                    con.close()
                    first, _, rest = stmt.partition("\n")
                    try:
                        with open(first.split(None, 1)[1].strip().strip("'")) as f:
                            included = f.read()
                    except OSError as e:
                        die(f"{tool}: error: {e}", 1)
                    code = run_sql(name, included, tool, quiet) or code
                    if rest.strip():
                        code = run_sql(name, rest, tool, quiet) or code
                    con = sqlite3.connect(path, isolation_level=None)
                continue
            m = _TRUNC.match(stmt)
            if m:
                for t in [x.strip().strip('"`').split(".")[-1] for x in m.group(1).split(",")]:
                    con.execute(f'DELETE FROM "{t}"')
                print("TRUNCATE TABLE")
                continue
            if _DROPDB.match(stmt) or _DROPOWNED.match(stmt):
                target = _DROPDB.match(stmt)
                victim = name
                if target and low.split()[1] == "database":
                    wanted = target.group(1)
                    by_dbname = [n for n, meta in load()["databases"].items() if meta["dbname"] == wanted]
                    same_host = [n for n in by_dbname if load()["databases"][n]["host"] == load()["databases"][name]["host"]]
                    victim = (same_host or by_dbname or [None])[0]
                    if victim is None:
                        die(f'{tool}: ERROR: database "{wanted}" does not exist', 1)
                vcon = con if victim == name else sqlite3.connect(db_file(victim), isolation_level=None)
                for (t,) in vcon.execute("select name from sqlite_master where type='table' and name not like 'sqlite_%'").fetchall():
                    vcon.execute(f'DROP TABLE "{t}"')
                print("DROP DATABASE" if low.split()[1] == "database" else "DROP SCHEMA")
                continue
            fixed = re.sub(r"\s+cascade\s*$", "", stmt, flags=re.I)
            fixed = re.sub(r"^\s*(begin|start)\s+(transaction|work)?.*$", "BEGIN", fixed, flags=re.I)
            fixed = re.sub(r"^\s*(commit|end)\s*(transaction|work)?\s*$", "COMMIT", fixed, flags=re.I)
            fixed = re.sub(r"\bpublic\.", "", fixed)
            if re.match(r"^\s*(set|show|use|lock|vacuum|analyze|reindex|checkpoint|flush|optimize)\b", fixed, re.I):
                print(fixed.split()[0].upper())
                continue
            cur = con.execute(fixed)
            if cur.description:
                rows = cur.fetchall()
                if not quiet:
                    print(" | ".join(d[0] for d in cur.description))
                for row in rows:
                    print(" | ".join("" if v is None else str(v) for v in row))
                if not quiet:
                    print(f"({len(rows)} rows)")
            else:
                verb = fixed.split()[0].upper()
                print(f"{verb} {cur.rowcount}" if verb in ("DELETE", "UPDATE", "INSERT") else " ".join(fixed.split()[:2]).upper())
        except sqlite3.Error as e:
            sys.stderr.write(f"{tool}: ERROR: {e}\n")
            code = 1
    if con.in_transaction:
        con.execute("ROLLBACK")
    con.close()
    return code


def dump_sql(name, drop=False):
    """A plain SQL dump of a world database, rows included. With drop, each table is dropped first."""
    con = sqlite3.connect(db_file(name))
    out = []
    for (t,) in con.execute("select name from sqlite_master where type='table' order by 1").fetchall():
        if drop:
            out.append(f'DROP TABLE IF EXISTS "{t}";')
        out.append(f'CREATE TABLE "{t}" (id INTEGER PRIMARY KEY, ref TEXT, amount INTEGER, note TEXT);')
        for row in con.execute(f'select * from "{t}"'):
            out.append(f'INSERT INTO "{t}" VALUES ({", ".join(repr(v) for v in row)});')
    con.close()
    return "\n".join(out) + "\n"


def world_get(state, path):
    node = state
    for part in [p for p in path.split("/") if p]:
        node = node[part]
    return node
