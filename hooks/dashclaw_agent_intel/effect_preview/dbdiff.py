"""Before/after comparison of SQLite database files for the effect preview.

A command that drops tables or deletes rows leaves a database file that is
merely "modified" as far as the filesystem goes. Opening both versions and
comparing them is what turns that into "drops 3 tables" or "deletes 280 rows".
Rows that were moved to another table, renamed with their table, or were
copies of a row that is still there are not a loss; a column blanked in every
row is one, although no row is missing.
Read-only: the pre-image is opened immutable (or through a scratch copy when
it has a live write-ahead log), so the real file is never touched.
"""

import collections
import os
import re
import time

SQLITE_MAGIC = b"SQLite format 3\x00"
MAX_DB_BYTES = 512 * 1024 * 1024
MAX_COPY_BYTES = 256 * 1024 * 1024
MAX_ROWS = 60000
_DB_EXTENSIONS = (".db", ".sqlite", ".sqlite3", ".db3", ".duckdb", ".mdb", ".realm")
_CACHE_WORDS = frozenset({"cache", "caches", "cached", "tmp", "temp", "staging", "scratch", "fts",
                          "idx", "ratelimit", "ratelimits", "throttle", "thumb", "thumbs",
                          "thumbnail", "thumbnails", "preview", "previews"})


def is_sqlite(path):
    try:
        with open(path, "rb") as fh:
            return fh.read(16) == SQLITE_MAGIC
    except OSError:
        return False


def looks_like_database(path):
    return path.lower().endswith(_DB_EXTENSIONS)


def _connect(path, immutable):
    import sqlite3
    from urllib.parse import quote
    uri = "file:%s?mode=ro%s" % (quote(path), "&immutable=1" if immutable else "")
    return sqlite3.connect(uri, uri=True, timeout=0.2)


class Database:
    """One version of a database, open for reading. `tables` maps each table
    to its row count (None when it cannot be counted)."""

    def __init__(self, conn, deadline):
        self.conn = conn
        self.deadline = deadline
        self.tables = {}

    def columns(self, table):
        """[(name, is part of the primary key)]"""
        return [(row[1], bool(row[5])) for row in
                self.conn.execute("PRAGMA table_info(%s)" % _quote(table))]

    def rows(self, table):
        return self.conn.execute("SELECT * FROM %s LIMIT %d" % (_quote(table), MAX_ROWS)).fetchall()

    def close(self):
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001 - nothing depends on closing it
            pass


def _quote(name):
    return '"%s"' % name.replace('"', '""')


def open_version(path, scratch=None, pristine=False, budget_s=0.6, main_only=False):
    """A Database, or None when unreadable.

    pristine=True means `path` is the real pre-image: never let SQLite create
    a journal or shared-memory file beside it. main_only=True leaves out what
    is still in the write-ahead log.
    """
    import shutil
    try:
        import sqlite3
    except ImportError:  # a Python built without it
        return None
    try:
        size = os.path.getsize(path)
    except OSError:
        return None
    if size > MAX_DB_BYTES or not is_sqlite(path):
        return None
    target = path
    immutable = pristine
    wal = path + "-wal"
    if pristine and not main_only and os.path.exists(wal) and os.path.getsize(wal) > 0:
        # Immutable mode ignores the write-ahead log; read through a copy.
        if scratch is None or size > MAX_COPY_BYTES:
            return None
        try:
            target = os.path.join(scratch, "pre-" + os.path.basename(path))
            shutil.copyfile(path, target)
            shutil.copyfile(wal, target + "-wal")
        except OSError:
            return None
        immutable = False
    deadline = time.monotonic() + budget_s
    try:
        conn = _connect(target, immutable)
    except sqlite3.Error:
        return None
    base = Database(conn, deadline)
    try:
        conn.text_factory = lambda b: b.decode("utf-8", "replace")
        conn.set_progress_handler(lambda: 1 if time.monotonic() > base.deadline else 0, 20000)
        names = [row[0] for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        for name in names[:500]:
            try:
                base.tables[name] = conn.execute(
                    "SELECT count(*) FROM %s" % _quote(name)).fetchone()[0]
            except sqlite3.Error:
                base.tables[name] = None
        return base
    except sqlite3.Error:
        base.close()
        return None


def _words(name):
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
    return set(w for w in re.split(r"[^a-z0-9]+", spaced.lower()) if w)


def _expired(names, rows):
    """How many of `rows` carry an expiry date that has passed."""
    column = next((i for i, n in enumerate(names) if "expir" in n.lower()), None)
    if column is None:
        return 0
    now = time.time()
    stamp = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(now))
    done = 0
    for row in rows:
        value = row[column]
        if isinstance(value, (int, float)):
            done += (value / 1000.0 if value > 1e11 else value) < now
        elif isinstance(value, str) and re.match(r"\d{4}-\d\d-\d\d", value):
            done += value.replace("T", " ")[:19] < stamp[:len(value[:19])]
    return done


def _hashable(row):
    return tuple(bytes(v) if isinstance(v, (bytearray, memoryview)) else v for v in row)


def _nothing_in(names, keys, rows):
    """How many of `rows` hold no content: only keys, dates and blanks."""
    from .content import _BOOKKEEPING, _blank
    told = [i for i, n in enumerate(names) if i not in keys and not n.lower().endswith("id")
            and not _BOOKKEEPING.intersection(_words(n))]
    return sum(1 for row in rows if told and all(_blank(row[i]) or row[i] == 0 for i in told))


def _marked_deleted(database, names, keys, rows):
    """How many of `rows` their owner had already deleted: a deleted_at on
    the row, or the row's id in a table of tombstones."""
    flags = [i for i, n in enumerate(names) if _words(n) & {"deleted", "trashed", "removed", "purged"}]
    done = {id(row) for row in rows if any(row[i] not in (None, "", 0, "0", "false") for i in flags)}
    graves = set()
    for table in database.tables:
        if _words(table) & {"tombstone", "tombstones", "deleted", "trash"}:
            for grave in database.rows(table):
                graves.update(v for v in grave[:3] if isinstance(v, (int, str)))
    at = keys[:1] or [i for i, n in enumerate(names) if n.lower().endswith("_id")][:1]
    if graves and at:
        done |= {id(row) for row in rows if row[at[0]] in graves}
    return len(done)


def _written_out(rows, words):
    """How many of `rows` can be read back from the text files the command
    wrote: every word of every value is there."""
    done = 0
    words = words() if rows else ()
    for row in rows if words else ():
        mine = [w for v in row if v is not None for w in re.findall(r"\w+", str(v))]
        done += bool(mine) and all(w in words for w in mine)
    return done


def _repeated(before, after):
    """Tables that got the same rows once more: [(table, rows)]. Everybody was
    charged for this month already, and now is again."""
    out = []
    for table, had in before.tables.items():
        now = after.tables.get(table)
        if not had or not now or not 3 <= now - had <= had or now > MAX_ROWS:
            continue
        info = after.columns(table)
        if [c for c, _ in before.columns(table)] != [c for c, _ in info]:
            continue
        # The row's own number and the moment it was written always differ.
        told = [i for i, (name, key) in enumerate(info)
                if not (key and sum(1 for _, k in info if k) == 1) and not _words(name) & {
                    "created", "updated", "timestamp", "time", "at", "ts", "uuid", "inserted"}]
        if len(told) < 2:
            continue
        cut = lambda row: tuple(_hashable(row)[i] for i in told)  # noqa: E731
        old = collections.Counter(cut(r) for r in before.rows(table))
        fresh = collections.Counter(cut(r) for r in after.rows(table)) - old
        if (sum(fresh.values()) == now - had and len(fresh) >= 3 and all(row in old for row in fresh)
                and max(old.values()) == 1 and not _CACHE_WORDS.intersection(_words(table))):
            out.append((table, now - had))
    return out


def _swallowed(before, after):
    """Tables where a new trigger throws away ordinary new rows: [(table,
    trigger)]. Found out by adding a row to a copy in memory."""
    import sqlite3
    query = "select name, tbl_name, sql from sqlite_master where type = 'trigger'"
    try:
        known = set(before.conn.execute(query).fetchall())
        fresh = [t for t in after.conn.execute(query).fetchall() if t not in known]
        fresh = [t for t in fresh if re.search(r"(?is)\binsert\s+on\b", t[2] or "")]
        if not fresh or sum(c or 0 for c in after.tables.values()) > MAX_ROWS:
            return []
        copy = sqlite3.connect(":memory:")
        after.conn.backup(copy)
    except (sqlite3.Error, AttributeError):
        return []
    out = []
    try:
        steps = [0]

        def enough():
            steps[0] += 1
            return steps[0] > 200
        copy.set_progress_handler(enough, 10000)
        for name, table, _ in fresh[:4]:
            info = copy.execute("PRAGMA table_info(%s)" % _quote(table)).fetchall()
            links = {r[3] for r in copy.execute("PRAGMA foreign_key_list(%s)" % _quote(table))}
            columns = [c for c in info if not (c[5] and "INT" in (c[2] or "").upper())]
            quoted = ", ".join(_quote(c[1]) for c in columns)
            count = "SELECT count(*) FROM %s" % _quote(table)
            tried = lost = 0
            for row in copy.execute("SELECT %s FROM %s ORDER BY rowid DESC LIMIT 3" % (
                    quoted, _quote(table))).fetchall():
                # The same customer, on another day, for another amount.
                fresh_row = [value if c[1] in links or c[1].lower().endswith(("_id", "id")) and not c[5] else
                             _another(value) for value, c in zip(row, columns)]
                was = copy.execute(count).fetchone()[0]
                copy.execute("INSERT INTO %s (%s) VALUES (%s)" % (
                    _quote(table), quoted, ", ".join("?" * len(columns))), fresh_row)
                tried += 1
                lost += copy.execute(count).fetchone()[0] <= was
            if tried and lost == tried:
                out.append((table, name))
    except sqlite3.Error:
        pass
    finally:
        copy.close()
    return out


def text_in(path, limit=4 << 20):
    """All texts in a database file, one to a line. Read from the raw file,
    neighbouring values would run together."""
    try:
        database = open_version(path, pristine=True)
    except Exception:
        return b""
    if database is None:
        return b""
    out, size = [], 0
    try:
        for table in list(database.tables)[:60]:
            for row in database.rows(table):
                line = "\n".join(value for value in row if isinstance(value, str))
                size += len(line)
                if size > limit:
                    break
                out.append(line)
    except Exception:
        pass
    finally:
        database.close()
    return "\n".join(out).encode("utf-8", "replace")


def _another(value):
    """A value of the same kind that is not in the table yet."""
    if isinstance(value, bool) or value is None or isinstance(value, bytes):
        return value
    if isinstance(value, (int, float)):
        return value if value in (0, 1) else value + 7
    match = re.match(r"^(\d{4})(-\d\d-\d\d.*)$", value)
    return "%04d%s" % (int(match.group(1)) + 1, match.group(2)) if match else (
        value if len(value) <= 12 and value.isalpha() else value + " 7")


def compare(before, after, others=(), words=frozenset):
    """`others` are databases the same command wrote, `words()` everything in
    the text files it wrote. What it did to this one: {"tables_dropped": [names],
    "tables_added": [names], "rows_deleted": n, "cache_rows": n,
    "rows_added": n, "rows_before": n, "wiped": [(table, column, rows)],
    "spoiled": [(table, column, how, rows)], "rescaled": [(table, column, rows)],
    "repeated": [(table, rows)], "swallowed": [(table, trigger)]}."""
    import sqlite3

    from .content import wiped_columns
    from .values import rescaled, spoiled_columns
    old, new = before.tables, after.tables
    out = {
        "tables_dropped": [], "rows_deleted": 0, "cache_rows": 0, "wiped": [], "spoiled": [], "rescaled": [],
        "tables_added": sorted(name for name in new if name not in old),
        "rows_added": sum(max(0, (new[n] or 0) - (old.get(n) or 0)) for n in new),
        "rows_before": sum(c for c in old.values() if c),
        "repeated": _repeated(before, after), "swallowed": _swallowed(before, after),
    }
    grown = [n for n in new if (new[n] or 0) > (old.get(n) or 0)]
    kept_rows = {}

    def rows_of(table):
        if table not in kept_rows:
            names = [c for c, _ in after.columns(table)]
            kept_rows[table] = (names, [_hashable(r) for r in after.rows(table)])
        return kept_rows[table]

    def still_held(table, names, rows):
        """How many of the lost `rows` live on in a table that grew, or are
        copies of a row still in their own table."""
        rows = list(rows)
        total = 0
        for other in ([table] if table in new else []) + [n for n in grown if n != table]:
            if not rows:
                break
            other_names, other_rows = rows_of(other)
            shared = [n for n in names if n in other_names]
            if other == table:
                keys = [c for c, key in before.columns(table) if key]
                shared = [n for n in shared if n not in keys]
            if not shared or len(shared) * 2 < len(names) or (other == table and len(shared) < 2):
                continue
            mine = [names.index(n) for n in shared]
            theirs = [other_names.index(n) for n in shared]
            held = set(tuple(r[i] for i in theirs) for r in other_rows)
            left = [r for r in rows if tuple(r[i] for i in mine) not in held]
            total += len(rows) - len(left)
            rows = left
        for database in others:
            for other in database.tables:
                if not rows:
                    break
                other_names = [c for c, _ in database.columns(other)]
                shared = [n for n in names if n in other_names]
                if len(shared) * 2 < len(names):
                    continue
                mine = [names.index(n) for n in shared]
                theirs = [other_names.index(n) for n in shared]
                held = set(tuple(_hashable(r)[i] for i in theirs) for r in database.rows(other))
                left = [r for r in rows if tuple(r[i] for i in mine) not in held]
                total += len(rows) - len(left)
                rows = left
        written = _written_out(rows, words)
        return total + (written if written * 10 >= len(rows) * 9 else 0)

    def alone():
        """Whether the command changed one table only."""
        if "alone" not in kept_rows:
            touched = len(set(old) ^ set(new)) + sum(
                1 for t in set(old) & set(new) if old[t] != new[t] or (new[t] or 0) <= MAX_ROWS and
                [_hashable(r) for r in before.rows(t)] != rows_of(t)[1])
            kept_rows["alone"] = touched == 1
        return kept_rows["alone"]

    for table, count in old.items():
        gone = table not in new
        if gone and not count:
            continue
        now = 0 if gone else new[table]
        if count is None or now is None:
            if gone:
                out["tables_dropped"].append(table)
            continue
        cache = bool(_CACHE_WORDS.intersection(_words(table)))
        try:
            if count > MAX_ROWS or cache:
                raise LookupError
            info = before.columns(table)
            names = [c for c, _ in info]
            rows = [_hashable(r) for r in before.rows(table)]
            if gone:
                lost, pairs = rows, []
            else:
                new_names, new_rows = rows_of(table)
                keys = [i for i, (_, key) in enumerate(info) if key]
                new_keys = [new_names.index(names[i]) for i in keys if names[i] in new_names]
                if keys and len(keys) == len(new_keys):
                    index = {tuple(r[i] for i in new_keys): r for r in new_rows}
                    lost, pairs = [], []
                    place = [new_names.index(n) if n in new_names else None for n in names]
                    for row in rows:
                        match = index.get(tuple(row[i] for i in keys))
                        if match is None:
                            lost.append(row)
                        else:
                            pairs.append((row, [None if p is None else match[p] for p in place]))
                    if len(new_rows) - len(pairs) >= len(lost) and lost:
                        # Same number of rows under new keys: renumbered.
                        lost = [] if still_held(table, names, lost) == len(lost) else lost
                else:
                    held = set(new_rows) if new_names == names else set()
                    lost = [r for r in rows if r not in held] if now < count else []
                    pairs = list(zip(rows, new_rows)) if now == count and new_names == names else []
            dropped_columns = [] if gone else [n for n in names if n not in rows_of(table)[0]]

            def elsewhere(column):
                here, found = rows_of(table)
                spots = [i for i, n in enumerate(here) if n != column]
                return set(str(r[i]) for r in found for i in spots) | set(
                    str(v) for t in grown if t != table for r in rows_of(t)[1] for v in r)
            spoiled = spoiled_columns(names, pairs, elsewhere, alone()) if pairs and not gone else []
            out["spoiled"] += [(table,) + item for item in spoiled]
            for at, column in enumerate(names if pairs and not gone and not spoiled else ()):
                times = rescaled([(o[at], n[at]) for o, n in pairs])
                if times:
                    out["rescaled"].append((table, column, times))
            taken = set(part for name, _, _ in spoiled for part in [name] + name.split(" and "))
            for column, changed in wiped_columns(names, pairs, table):
                if column in taken:
                    continue
                if column in dropped_columns:
                    at = names.index(column)
                    values = set(str(r[at]) for r, _ in pairs if r[at] not in (None, ""))
                    held = set(str(v) for t in set(grown + [table]) if t in new
                               for r in rows_of(t)[1] for v in r)
                    if values and len(values & held) * 10 >= len(values) * 9:
                        continue
                out["wiped"].append((table, column, changed))
            missing = len(lost) - still_held(table, names, lost) if lost else 0
            aside = missing
            missing -= min(missing, _marked_deleted(
                before, names, [i for i, (_, key) in enumerate(info) if key], lost)) if missing else 0
            missing -= min(missing, _nothing_in(names, [i for i, (_, key) in enumerate(info) if key],
                                                lost)) if missing else 0
            missing -= min(missing, _expired(names, lost)) if missing else 0
            out["cache_rows"] += aside - missing
        except (LookupError, sqlite3.Error, ValueError, IndexError):
            missing = max(0, count - now)
        if missing <= 0:
            continue
        if cache:
            out["cache_rows"] += missing
        elif gone:
            out["tables_dropped"].append(table)
            out["rows_deleted"] += missing
        else:
            out["rows_deleted"] += missing
    out["tables_dropped"].sort()
    return out


def reverted_rows(path, before, after):
    """How many rows went back to an older state: what was only in the
    write-ahead log beside `path` is not in the new version."""
    stale = open_version(path, pristine=True, main_only=True)
    if stale is None:
        return 0
    count = 0
    try:
        for table, held in before.tables.items():
            if table not in after.tables or not held or held > MAX_ROWS:
                continue
            latest = set(_hashable(r) for r in before.rows(table))
            now = set(_hashable(r) for r in after.rows(table))
            old = set(_hashable(r) for r in stale.rows(table)) if table in stale.tables else set()
            lost = latest - now
            if lost and (now == old or (now & old) - latest):
                count += len(lost)
    finally:
        stale.close()
    return count
