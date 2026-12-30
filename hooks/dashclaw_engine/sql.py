"""Effect engine: reads SQL, MongoDB shell and Redis text into findings.

One finding per statement (a statement that carries another one, such as a
DELETE inside a CTE or an EXECUTE of literal text, reports the inner one).
Text inside string literals and comments is data and never fires.

Line by line mirror of app/lib/engine/sql.ts. Pure and synchronous.
"""

import re
import sys

from .jsutil import lowerAscii


def unread():
    """dynamic: marks text that could not be read. The caller reports the command as not understood."""
    return {"op": "other", "object": "", "destructive": False, "dynamic": True}


def _isDynamic(f):
    """port: f.dynamic === true"""
    return f.get("dynamic") is True


# ------------------------------------------------------------------ #
# Character helpers                                                    #
# ------------------------------------------------------------------ #

# port: lowerAscii comes from jsutil.


def _charAt(s, i):
    """port: String.prototype.charAt, '' outside the text (no negative wrap)."""
    return s[i] if 0 <= i < len(s) else ""


# port: a set, because `'' in "..."` is true for a Python string.
_SPACES = frozenset((" ", "\t", "\n", "\r", "\f", "\v"))


def isSpace(c):
    return c in _SPACES


def isDigit(c):
    return c != "" and "0" <= c <= "9"


def isLetter(c):
    return ("a" <= c <= "z") or ("A" <= c <= "Z")


def isWordChar(c):
    """Letters, digits, _ $ # @ and anything outside ASCII."""
    if c == "":
        return False
    return isLetter(c) or isDigit(c) or c == "_" or c == "$" or c == "#" or c == "@" or c > "\x7f"


def lineEnd(text, i):
    """Index of the next line break at or after i, or the end of the text."""
    at_ = text.find("\n", i)
    return len(text) if at_ < 0 else at_


def trimWs(s):
    a = 0
    b = len(s)
    while a < b and isSpace(s[a]):
        a += 1
    while b > a and isSpace(s[b - 1]):
        b -= 1
    return s[a:b]


def splitWs(s):
    out = []
    cur = ""
    for c in s:
        if isSpace(c):
            if cur != "":
                out.append(cur)
            cur = ""
        else:
            cur += c
    if cur != "":
        out.append(cur)
    return out


# ------------------------------------------------------------------ #
# SQL tokenizer                                                        #
# ------------------------------------------------------------------ #

# Token: t: 'w' word, 'q' quoted identifier, 's' string, 'b' dollar quoted body, 'n' number,
# 'p' punctuation. v: text. lv: lower case text of a word, '' for every other token.
# d: parenthesis depth (both parentheses carry the outer depth). nl: first token on its line.
# Stmt: toks, meta (client command line, else ''), gexec (result rows are run as SQL).
# Split: stmts, closed (False when a quote was still open), openRoutine.

ROUTINE_KINDS = ["trigger", "function", "procedure", "proc", "event", "rule", "package"]
END_SUFFIX = ["if", "loop", "while", "repeat", "for"]
STRING_PREFIX = ["e", "n", "x", "b", "r"]


def splitSql(text, escapes, routines):
    n = len(text)
    stmts = []
    toks = []
    depth = 0
    nl = True
    closed = True
    delim = ""
    isRoutine = False
    block = 0
    i = 0

    def flush(gexec):
        nonlocal toks, depth, isRoutine, block
        if len(toks) > 0:
            stmts.append({"toks": toks, "meta": "", "gexec": gexec})
        toks = []
        depth = 0
        isRoutine = False
        block = 0

    def push(t, v, lv):
        nonlocal nl, isRoutine, block
        prev = toks[-1]["lv"] if len(toks) > 0 else ""
        toks.append({"t": t, "v": v, "lv": lv, "d": depth, "nl": nl})
        nl = False
        if t != "w" or not routines:
            return
        if not isRoutine:
            if len(toks) < 9 and len(toks) > 1 and lv in ROUTINE_KINDS and (toks[0]["lv"] == "create" or toks[0]["lv"] == "alter"):
                isRoutine = True
            return
        if lv == "begin":
            block += 1
        elif lv == "case" and block > 0 and prev != "end":
            block += 1
        elif lv == "end" and block > 0:
            block -= 1
        elif prev == "end" and lv in END_SUFFIX:
            block += 1

    while i < n:
        c = text[i]
        c2 = text[i + 1] if i + 1 < n else ""
        if c == "\n":
            nl = True
            i += 1
            continue
        if isSpace(c):
            i += 1
            continue
        if delim != "" and text.startswith(delim, i):
            flush(False)
            i += len(delim)
            continue
        # comments
        if c == "-" and c2 == "-":
            i = lineEnd(text, i)
            continue
        if c == "#" and nl:
            i = lineEnd(text, i)
            continue
        if c == "/" and c2 == "*":
            third = _charAt(text, i + 2)
            if third == "!" or (third == "M" and _charAt(text, i + 3) == "!"):
                # MySQL and MariaDB run the body of a version comment
                i += 3 if third == "!" else 4
                while i < n and isDigit(text[i]):
                    i += 1
                continue
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2
            continue
        if c == "*" and c2 == "/":
            i += 2
            continue
        # client commands
        if c == "\\":
            if c2 == '"' or c2 == "'" or c2 == "`" or c2 == ";" or c2 == "\\":
                i += 2 if c2 == "\\" else 1
                continue
            c3 = _charAt(text, i + 2)
            if c2 == "n" or ((c2 == "t" or c2 == "r") and not ("a" <= c3 <= "z")):
                # an escape the shell left in the text
                nl = nl or c2 != "t"
                i += 2
                continue
            j = i + 1
            while j < n and isLetter(text[j]):
                j += 1
            name = text[i + 1:j]
            if name == "g" or name == "G" or name == "gx" or name == "gset" or name == "gexec":
                flush(name == "gexec")
                i = j
                continue
            end = lineEnd(text, i)
            if name != "" and name != "copy":
                nxt = text.find("\\", j)
                if nxt >= 0 and nxt < end:
                    end = nxt
            flush(False)
            stmts.append({"toks": [], "meta": trimWs(text[i:end]), "gexec": False})
            i = end
            continue
        if nl and len(toks) == 0 and c == "." and isLetter(c2):
            end = lineEnd(text, i)
            stmts.append({"toks": [], "meta": trimWs(text[i:end]), "gexec": False})
            i = end
            continue
        # quotes
        if c == "'" or c == '"' or c == "`":
            esc = escapes and c != "`"
            if c == "'" and len(toks) > 0 and i > 0:
                last = toks[-1]
                if last["t"] == "w" and last["lv"] in STRING_PREFIX and isLetter(text[i - 1]):
                    if last["lv"] == "e":
                        esc = True
                    toks.pop()
            j = i + 1
            v = ""
            done = False
            while j < n:
                ch = text[j]
                if esc and ch == "\\" and j + 1 < n:
                    v += text[j + 1]
                    j += 2
                    continue
                if ch == c:
                    if _charAt(text, j + 1) == c:
                        v += c
                        j += 2
                        continue
                    done = True
                    break
                v += ch
                j += 1
            if not done:
                closed = False
            if c != "'" and v.endswith("\\"):
                v = v[:-1]
            push("s" if c == "'" else "q", v, "")
            i = j + 1
            continue
        if c == "$":
            j = i + 1
            while j < n and isWordChar(text[j]) and text[j] != "$":
                j += 1
            if _charAt(text, j) == "$" and not isDigit(c2):
                tag = text[i:j + 1]
                end = text.find(tag, j + 1)
                push("b", text[j + 1:n if end < 0 else end], "")
                i = n if end < 0 else end + len(tag)
                continue
        if c == ";":
            if isRoutine and block > 0:
                i += 1
            else:
                flush(False)
                i += 1
            continue
        if isDigit(c):
            j = i
            while j < n and (isWordChar(text[j]) or text[j] == "."):
                j += 1
            push("n", text[i:j], "")
            i = j
            continue
        if isWordChar(c):
            j = i
            while j < n and isWordChar(text[j]):
                j += 1
            v = text[i:j]
            lv = lowerAscii(v)
            if nl:
                end = lineEnd(text, i)
                rest = trimWs(text[j:end])
                if lv == "go" and (rest == "" or rest == ";" or isDigit(_charAt(rest, 0))):
                    flush(False)
                    i = end
                    continue
                if len(toks) == 0 and lv == "delimiter" and rest != "":
                    delim = splitWs(rest)[0]
                    if delim == ";":
                        delim = ""
                    i = end
                    continue
                if len(toks) == 0 and (v == "source" or v == "system") and rest != "":
                    stmts.append({"toks": [], "meta": trimWs(text[i:end]), "gexec": False})
                    i = end
                    continue
            push("w", v, lv)
            i = j
            continue
        if c == ")" and depth > 0:
            depth -= 1
        push("p", c, "")
        if c == "(":
            depth += 1
        i += 1
    openRoutine = isRoutine and block > 0
    flush(False)
    return {"stmts": stmts, "closed": closed, "openRoutine": openRoutine}


def readSql(text):
    # Backslash escapes differ between databases: use the reading in which every quote closes.
    escapes = False
    split = splitSql(text, False, True)
    if not split["closed"]:
        other = splitSql(text, True, True)
        if other["closed"]:
            escapes = True
            split = other
    if split["openRoutine"]:
        split = splitSql(text, escapes, False)
    return split["stmts"]


# ------------------------------------------------------------------ #
# SQL statements                                                       #
# ------------------------------------------------------------------ #

DESTRUCTIVE_OPS = ["drop_database", "drop_schema", "drop_table", "truncate", "delete_all", "update_all"]


def finding(op, object):
    return {"op": op, "object": object, "destructive": op in DESTRUCTIVE_OPS}


DROP_DATABASE_KINDS = ["database", "keyspace", "databases"]
DROP_TABLE_KINDS = ["table", "tables", "measurement", "series", "collection"]
# Kinds whose removal loses definitions, not rows.
DROP_OTHER_KINDS = [
    "view", "index", "function", "procedure", "proc", "trigger", "sequence", "type", "domain", "role", "user", "group",
    "extension", "policy", "rule", "aggregate", "operator", "cast", "collation", "conversion", "language", "publication",
    "subscription", "server", "statistics", "tablespace", "event", "login", "synonym", "routine", "stage", "pipe", "task",
    "stream", "warehouse", "dictionary", "macro", "secret", "constraint", "default", "prepare", "owned", "access", "text",
    "transform", "continuous", "retention", "subscriptions", "share", "integration", "schedule", "package", "assembly",
    "certificate", "credential", "file", "profile", "quota", "row", "column", "resource", "shard", "changefeed", "storage",
]
# Words between DROP and the kind.
DROP_MODIFIERS = ["temporary", "temp", "foreign", "external", "materialized", "unique", "dynamic", "hybrid", "iceberg", "transient", "virtual", "user-defined", "event", "public", "fulltext", "live", "named"]

# Words that end an object name position.
NOT_A_NAME = [
    "cascade", "restrict", "where", "set", "from", "if", "using", "on", "to", "as", "values", "select", "with", "purge",
    "add", "drop", "returning", "order", "limit", "end",
]

KNOWN_HEADS = [
    "select", "with", "insert", "replace", "upsert", "update", "delete", "merge", "create", "alter", "drop", "truncate",
    "grant", "revoke", "deny", "copy", "explain", "describe", "desc", "show", "values", "table", "begin", "start", "commit",
    "rollback", "savepoint", "release", "abort", "end", "set", "use", "declare", "if", "while", "for", "foreach", "loop",
    "exec", "execute", "prepare", "deallocate", "call", "do", "print", "raise", "perform", "return", "else", "elsif", "then",
    "exception", "pragma", "analyze", "vacuum", "lock", "reset", "open", "close", "fetch", "try", "catch", "when",
]


def at(toks, i):
    return toks[i] if 0 <= i < len(toks) else {"t": "", "v": "", "lv": "", "d": -1, "nl": False}


def isPunct(tok, v):
    return tok["t"] == "p" and tok["v"] == v


def readName(toks, from_):
    """Reads a possibly qualified object name: a.b, "a"."b", [a].[b]."""
    i = from_
    name = ""
    while True:
        tok = at(toks, i)
        if tok["t"] == "q":
            name += tok["v"]
            i += 1
        elif tok["t"] == "w" and _charAt(tok["v"], 0) != "$" and (name != "" or tok["lv"] not in NOT_A_NAME):
            name += tok["v"]
            i += 1
        elif isPunct(tok, "["):
            j = i + 1
            inner = ""
            while j < len(toks) and not isPunct(toks[j], "]"):
                inner += ("" if inner == "" else " ") + toks[j]["v"]
                j += 1
            name += inner
            i = j + 1
        else:
            break
        if isPunct(at(toks, i), "."):
            name += "."
            i += 1
            if isPunct(at(toks, i), "."):
                name += "."
                i += 1
        else:
            break
    while name.endswith("."):
        name = name[:-1]
    return {"name": name, "next": i}


def readNames(toks, from_, to):
    """Reads "a, b, c" and joins the names."""
    names = []
    i = from_
    while i < to:
        if at(toks, i)["lv"] == "only":
            i += 1
        r = readName(toks, i)
        if r["name"] == "":
            break
        names.append(r["name"])
        i = r["next"]
        if isPunct(at(toks, i), "*"):
            i += 1
        if not isPunct(at(toks, i), ","):
            break
        i += 1
    return ", ".join(names)


def skipIfExists(toks, from_):
    i = from_
    if at(toks, i)["lv"] == "concurrently":
        i += 1
    if at(toks, i)["lv"] == "if":
        i += 1
        if at(toks, i)["lv"] == "not":
            i += 1
        if at(toks, i)["lv"] == "exists":
            i += 1
    return i


def dropKind(toks, i):
    """Index of the object kind after DROP, or -1 when this is not a DROP statement."""
    j = i + 1
    while at(toks, j)["lv"] in DROP_MODIFIERS and at(toks, j + 1)["t"] == "w" and j < i + 4:
        j += 1
    kind = at(toks, j)["lv"]
    if kind in DROP_DATABASE_KINDS or kind == "schema" or kind in DROP_TABLE_KINDS or kind in DROP_OTHER_KINDS:
        return j
    return -1


UPDATE_MODIFIERS = ["only", "low_priority", "ignore", "or", "rollback", "abort", "replace", "fail", "top"]


def skipTop(toks, from_):
    i = from_
    if not isPunct(at(toks, i), "("):
        return i + 1 if at(toks, i)["t"] == "n" else i
    d = toks[i]["d"]
    i += 1
    while i < len(toks) and toks[i]["d"] > d:
        i += 1
    return i + 1


def updateSet(toks, i):
    """Position of SET for an UPDATE at i, or -1."""
    d = at(toks, i)["d"]
    if at(toks, i + 1)["lv"] == "set":
        return -1
    j = i + 1
    while j < len(toks) and j < i + 60:
        if toks[j]["d"] < d:
            return -1
        if toks[j]["d"] > d:
            j += 1
            continue
        if toks[j]["lv"] == "set":
            return j
        if toks[j]["lv"] == "where" or toks[j]["lv"] == "select" or toks[j]["lv"] == "from":
            return -1
        j += 1
    return -1


EXEC_WORDS = ["execute", "exec", "prepare"]


def startsStatement(toks, i):
    """True when a statement of its own starts at i inside a longer token run."""
    tok = toks[i]
    if tok["t"] != "w":
        return False
    prev = at(toks, i - 1)
    if isPunct(prev, "."):
        return False
    nxt = at(toks, i + 1)
    if tok["lv"] == "drop":
        # an inner DROP CONSTRAINT or DROP COLUMN belongs to its ALTER TABLE
        k = dropKind(toks, i)
        kind = at(toks, k)["lv"]
        return k >= 0 and (kind == "schema" or kind == "owned" or kind in DROP_DATABASE_KINDS or kind in DROP_TABLE_KINDS)
    if tok["lv"] == "truncate":
        return nxt["lv"] == "table" or (nxt["t"] == "q" and tok["nl"]) or (nxt["t"] == "w" and (tok["nl"] or prev["lv"] == "then" or prev["lv"] == "begin" or prev["lv"] == "loop") and nxt["lv"] != "from" and nxt["lv"] != "as")
    if tok["lv"] == "delete":
        if nxt["lv"] == "from":
            return True
        return isPunct(prev, ")") and (nxt["t"] == "w" or nxt["t"] == "q") and at(toks, i + 2)["lv"] == "where"
    if tok["lv"] == "update":
        if prev["lv"] == "for" or prev["lv"] == "key" or prev["lv"] == "on" or prev["lv"] == "do" or prev["lv"] == "after" or prev["lv"] == "before":
            return False
        return updateSet(toks, i) >= 0
    if tok["lv"] == "alter":
        return nxt["lv"] == "table"
    if tok["lv"] in EXEC_WORDS:
        return nxt["t"] == "s" or isPunct(nxt, "(") or nxt["lv"] == "format" or nxt["lv"] == "concat" or nxt["lv"] == "immediate" or nxt["lv"] == "sp_executesql" or tok["nl"]
    return False


def statementEnd(toks, i):
    """End of the statement that starts at i: the enclosing parenthesis or the next statement at the same depth."""
    d = toks[i]["d"]
    for j in range(i + 1, len(toks)):
        tok = toks[j]
        if tok["d"] < d:
            return j
        if tok["d"] != d or tok["t"] != "w" or isPunct(at(toks, j - 1), "."):
            continue
        if startsStatement(toks, j):
            return j
        nextTok = at(toks, j + 1)
        if tok["lv"] == "select" or (tok["lv"] == "insert" and nextTok["lv"] == "into"):
            return j
    return len(toks)


# WHERE conditions: 'T' always true, 'F' always false, '?' depends on the row,
# 'X' nested too deeply to read (counts as no effective WHERE).

# Nesting the readers follow (WHERE conditions, Mongo calls, psql \\copy) before they give up.
MAX_NESTING = 64


def splitCondition(toks, word):
    out = []
    cur = []
    base = -1
    for tok in toks:
        if base < 0 or tok["d"] < base:
            base = tok["d"]
    for tok in toks:
        if tok["d"] == base and tok["lv"] == word:
            out.append(cur)
            cur = []
        else:
            cur.append(tok)
    out.append(cur)
    return out


def literalOf(toks):
    if len(toks) != 1:
        return None
    tok = toks[0]
    if tok["t"] == "n" or tok["t"] == "s":
        return tok["v"]
    if tok["lv"] == "true":
        return "1"
    if tok["lv"] == "false":
        return "0"
    return None


def sameText(a, b):
    if len(a) != len(b) or len(a) == 0:
        return False
    for i in range(len(a)):
        if isPunct(a[i], "("):
            return False  # a call such as random() may differ between sides
        x = a[i]["lv"] if a[i]["lv"] != "" else a[i]["v"]
        y = b[i]["lv"] if b[i]["lv"] != "" else b[i]["v"]
        if x != y:
            return False
    return True


def numberOf(toks):
    """A number written out in digits, with an optional minus sign, or a boolean word."""
    minus = len(toks) == 2 and isPunct(toks[0], "-")
    if len(toks) != 1 and not minus:
        return None
    tok = toks[-1]
    if not minus and (tok["lv"] == "true" or tok["lv"] == "false"):
        return "1" if tok["lv"] == "true" else "0"
    if tok["t"] != "n" and not (tok["t"] == "s" and not minus):
        return None
    if not DECIMAL.search(tok["v"]):
        return None
    return "-" + tok["v"] if minus else tok["v"]


DECIMAL = re.compile(r"^[0-9]+(?:[.][0-9]*)?\Z", re.ASCII)


def order(a, b):
    # port: JavaScript orders strings by UTF-16 unit
    x = a.encode("utf-16-be", "surrogatepass")
    y = b.encode("utf-16-be", "surrogatepass")
    return -1 if x < y else 1 if x > y else 0


def compareNumbers(a, b):
    """Compares two decimal numbers digit by digit, so that no precision is lost."""
    def parts(s):
        bits = (s[1:] if s.startswith("-") else s).split(".")
        whole = bits[0]
        frac = bits[1] if len(bits) > 1 else ""
        lead = 0
        while lead < len(whole) and whole[lead] == "0":
            lead += 1
        whole = whole[lead:]
        end = len(frac)
        while end > 0 and frac[end - 1] == "0":
            end -= 1
        frac = frac[0:end]
        zero = whole == "" and frac == ""
        return {"sign": 0 if zero else -1 if s.startswith("-") else 1, "whole": whole, "frac": frac}

    x = parts(a)
    y = parts(b)
    if x["sign"] != y["sign"]:
        return order2(x["sign"], y["sign"])
    r = order2(len(x["whole"]), len(y["whole"]))
    if r == 0:
        r = order(x["whole"], y["whole"])
    if r == 0:
        r = order(x["frac"], y["frac"])
    return -r if x["sign"] < 0 else r


def order2(a, b):
    return -1 if a < b else 1 if a > b else 0


COMPARISONS = ["=", "==", "<>", "!=", "<", ">", "<=", ">="]


def holds(op, r):
    if op == "=" or op == "==":
        return r == 0
    if op == "<>" or op == "!=":
        return r != 0
    if op == "<":
        return r < 0
    if op == ">":
        return r > 0
    return r <= 0 if op == "<=" else r >= 0


def compareLiterals(left, op, right):
    """A comparison of two constants: 'T', 'F', '?' when it cannot be told, or None when a side is not a constant."""
    x = numberOf(left)
    y = numberOf(right)
    strings = len(left) == 1 and len(right) == 1 and left[0]["t"] == "s" and right[0]["t"] == "s"
    if x is not None and y is not None and not strings:
        if op not in COMPARISONS:
            return "?"
        return "T" if holds(op, compareNumbers(x, y)) else "F"
    a = literalOf(left)
    b = literalOf(right)
    if a is None or b is None:
        return None
    if op == "=" or op == "==":
        return "T" if a == b else "F"
    if op == "<>" or op == "!=":
        return "T" if a != b else "F"
    if (op == "<=" or op == ">=") and a == b:
        return "T"
    if not strings or op not in COMPARISONS:
        return "?"
    # Collations differ on letter case: true under either reading counts as true.
    return "T" if holds(op, order(a, b)) or holds(op, order(lowerAscii(a), lowerAscii(b))) else "F"


# Columns that hold a value in every row.
KEY_COLUMNS = ["id", "_id", "uuid", "rowid", "ctid"]
_KEY_OPS = frozenset(("=", "<", ">", "!"))


def keyColumn(toks):
    """The name of a key column, written id or t.id. Else ''."""
    if len(toks) != 1 and (len(toks) != 3 or not isPunct(toks[1], ".")):
        return ""
    last = toks[-1]
    name = lowerAscii(last["v"])
    return name if (last["t"] == "w" or last["t"] == "q") and name in KEY_COLUMNS else ""


def everyKey(toks, table):
    """"id is not null", "id > 0", "id <> ''" and "id in (select id from the same table)" hold for every row."""
    i = 1
    while i < len(toks) and (isPunct(toks[i], ".") or isPunct(toks[i - 1], ".")):
        i += 1
    key = keyColumn(toks[:i])
    if key == "":
        return False
    rest = toks[i:]
    if len(rest) == 3 and rest[0]["lv"] == "is" and rest[1]["lv"] == "not" and rest[2]["lv"] == "null":
        return True
    if at(rest, 0)["lv"] == "in" and isPunct(at(rest, 1), "(") and at(rest, 2)["lv"] == "select":
        j = 3
        while j < len(rest) and rest[j]["lv"] != "from":
            j += 1
        if keyColumn(rest[3:j]) != key:
            return False
        from_ = readName(rest, j + 1)
        k = from_["next"]
        if at(rest, k)["lv"] == "as":
            k += 1
        if at(rest, k)["t"] == "w" and isPunct(at(rest, k + 1), ")"):
            k += 1
        return table != "" and lowerAscii(from_["name"]) == lowerAscii(table) and k == len(rest) - 1 and isPunct(rest[k], ")")
    op = ""
    j = 0
    while j < len(rest) and rest[j]["t"] == "p" and rest[j]["v"] in _KEY_OPS:
        op += rest[j]["v"]
        j += 1
    value = rest[j:]
    if (op == "<>" or op == "!=") and len(value) == 1 and value[0]["t"] == "s" and value[0]["v"] == "":
        return True
    x = numberOf(value)
    if x is None:
        return False
    if op == ">" or op == "<>" or op == "!=":
        return compareNumbers(x, "0") <= 0
    return op == ">=" and compareNumbers(x, "1") <= 0


def condition(toks, depth, table):
    if len(toks) == 0:
        return "?"
    if depth > MAX_NESTING:
        return "X"
    ors = splitCondition(toks, "or")
    if len(ors) > 1:
        allFalse = True
        unread = False
        for part in ors:
            r = condition(part, depth + 1, table)
            if r == "T":
                return "T"
            if r == "X":
                unread = True
            if r != "F":
                allFalse = False
        return "X" if unread else "F" if allFalse else "?"
    ands = splitCondition(toks, "and")
    if len(ands) > 1:
        allTrue = True
        unread = False
        for part in ands:
            r = condition(part, depth + 1, table)
            if r == "F":
                return "F"
            if r == "X":
                unread = True
            if r != "T":
                allTrue = False
        return "X" if unread else "T" if allTrue else "?"
    if toks[0]["lv"] == "not":
        r = condition(toks[1:], depth + 1, table)
        return "F" if r == "T" else "T" if r == "F" else r
    if isPunct(toks[0], "(") and isPunct(toks[-1], ")"):
        wraps = True
        for i in range(1, len(toks) - 1):
            if toks[i]["d"] <= toks[0]["d"]:
                wraps = False
        if wraps:
            return condition(toks[1:-1], depth + 1, table)
    lit = literalOf(toks)
    if lit is not None:
        if lit == "0" or lit == "" or lit == "f" or lit == "false":
            return "F"
        return "T" if isDigit(_charAt(lit, 0)) or lit == "t" or lit == "true" else "?"
    if everyKey(toks, table):
        return "T"
    for i in range(1, len(toks)):
        if toks[i]["lv"] == "like" or toks[i]["lv"] == "ilike":
            return "T" if i == len(toks) - 2 and toks[i - 1]["lv"] != "not" and toks[i + 1]["t"] == "s" and (toks[i + 1]["v"] == "%" or toks[i + 1]["v"] == "%%") else "?"
        if toks[i]["t"] != "p":
            continue
        op = toks[i]["v"]
        if op != "=" and op != "<" and op != ">" and op != "!":
            continue
        j = i + 1
        full = op
        while j < len(toks) and toks[j]["t"] == "p" and (toks[j]["v"] == "=" or toks[j]["v"] == ">"):
            full += toks[j]["v"]
            j += 1
        left = toks[:i]
        right = toks[j:]
        constant = compareLiterals(left, full, right)
        if constant is not None:
            return constant
        if (full == "=" or full == "==") and sameText(left, right):
            return "T"
        return "?"
    return "?"


WHERE_END = ["returning", "order", "limit", "option", "settings", "allow"]


def hasWhere(toks, from_, to, d, table):
    """True when toks[from..to) at depth d has a WHERE that can be false for some row."""
    for i in range(from_, to):
        if toks[i]["d"] != d or toks[i]["lv"] != "where":
            continue
        j = i + 1
        while j < to and not (toks[j]["d"] == d and toks[j]["lv"] in WHERE_END):
            j += 1
        r = condition(toks[i + 1:j], 0, table)
        return r != "T" and r != "X"
    return False


def literalSql(toks, from_, to):
    """Literal text a dynamic statement runs: string pieces with a gap where a value is inserted."""
    out = ""
    for i in range(from_, to):
        tok = toks[i]
        if tok["t"] == "s" or tok["t"] == "b":
            v = ""
            j = 0
            while j < len(tok["v"]):
                c = tok["v"][j]
                c2 = _charAt(tok["v"], j + 1)
                if c == "%" and (c2 == "I" or c2 == "L" or c2 == "s"):
                    v += " "
                    j += 1
                else:
                    v += c
                j += 1
            out += v
        elif tok["t"] == "w" or tok["t"] == "q":
            out += " "
    return out


# SQL text run by SQL text is read this many levels deep.
MAX_LEVEL = 4


def runLiteral(sql, level):
    if trimWs(sql) == "":
        return []
    if level > MAX_LEVEL:
        return [unread()]
    return [f for f in sqlFindings(sql, level + 1, 0) if f["op"] != "other" or _isDynamic(f)]


def readDrop(toks, i, end):
    k = dropKind(toks, i)
    if k < 0:
        return finding("other", "")
    kind = toks[k]["lv"]
    temp = False
    view = False
    for j in range(i + 1, k):
        if toks[j]["lv"] == "temporary" or toks[j]["lv"] == "temp":
            temp = True
        if toks[j]["lv"] == "materialized":
            view = True
    j = skipIfExists(toks, k + 1)
    if kind == "series" and at(toks, j)["lv"] == "from":
        j += 1
    if kind == "owned" and at(toks, j)["lv"] == "by":
        return {"op": "drop_other", "object": readNames(toks, j + 1, end), "destructive": True}
    object = readNames(toks, j, end)
    if kind in DROP_DATABASE_KINDS:
        return finding("drop_database", object)
    if kind == "schema":
        return finding("drop_schema", object)
    if kind in DROP_TABLE_KINDS and not view:
        # session tables hold nothing durable
        session = temp or (object.startswith("#") and "," not in object)
        return {"op": "drop_table", "object": object, "destructive": not session}
    return finding("drop_other", object)


DROP_NOT_DATA = ["constraint", "index", "key", "primary", "foreign", "check", "unique", "policy", "projection", "rule", "trigger", "feature", "default", "not", "identity", "expression", "clustering", "row", "tag", "masking"]


def readAlter(toks, i, end):
    j = i + 1
    while at(toks, j)["lv"] in DROP_MODIFIERS:
        j += 1
    kind = at(toks, j)["lv"]
    j = skipIfExists(toks, j + 1)
    if at(toks, j)["lv"] == "only":
        j += 1
    r = readName(toks, j)
    if kind == "database":
        # SQL Server: SET OFFLINE takes the database away from everybody
        for k in range(r["next"], end - 1):
            if toks[k]["lv"] == "set" and toks[k + 1]["lv"] == "offline":
                return finding("other", "offline " + r["name"])
    if kind != "table":
        return finding("ddl_alter", r["name"])
    d = toks[i]["d"]
    drops = False
    data = False
    for k in range(r["next"], end):
        if toks[k]["d"] != d or toks[k]["t"] != "w":
            continue
        prev = at(toks, k - 1)
        nxt = at(toks, k + 1)
        actionStart = k == r["next"] or isPunct(prev, ",") or isPunct(prev, ")") or isPunct(prev, "*")
        if toks[k]["lv"] == "drop" and actionStart:
            drops = True
            if nxt["lv"] not in DROP_NOT_DATA:
                data = True
        if toks[k]["lv"] == "truncate" and actionStart and nxt["lv"] == "partition":
            return finding("truncate", r["name"])
        if toks[k]["lv"] == "delete" and actionStart and nxt["lv"] == "where":
            return finding("delete_where" if hasWhere(toks, k, end, d, r["name"]) else "delete_all", r["name"])
        if toks[k]["lv"] == "update" and actionStart:
            return finding("update_where" if hasWhere(toks, k, end, d, r["name"]) else "update_all", r["name"])
    if drops:
        return {"op": "alter_drop", "object": r["name"], "destructive": data}
    return finding("ddl_alter", r["name"])


CREATE_WORDS = ["or", "replace", "alter", "unique", "temp", "temporary", "global", "local", "unlogged", "materialized", "external", "foreign", "recursive", "virtual", "transient", "clustered", "nonclustered", "fulltext", "spatial", "definer", "invoker", "constraint", "algorithm", "sql", "security", "undefined", "merge"]
READ_HEADS = ["describe", "desc", "show", "values", "table", "list", "help", "exists", "summarize"]


def mergeDeletes(toks, i, end, d):
    """MERGE that pairs every row, or none, and deletes all of them."""
    on = -1
    result = "?"
    for j in range(i + 1, end):
        if toks[j]["d"] != d:
            continue
        if toks[j]["lv"] == "on" and on < 0:
            on = j + 1
        if toks[j]["lv"] != "when" or on < 0:
            continue
        if result == "?":
            result = condition(toks[on:j], 0, "")
        text = " ".join(tok["lv"] for tok in toks[j + 1:min(end, j + 9)])
        if result == "T" and text.startswith("matched then delete"):
            return True
        if result == "F" and text.startswith("not matched by source then delete"):
            return True
    return False


def callArgs(toks, open_):
    """The arguments of a call whose parenthesis is at open."""
    out = []
    cur = []
    d = toks[open_]["d"]
    j = open_ + 1
    while j < len(toks) and toks[j]["d"] > d:
        if toks[j]["d"] == d + 1 and isPunct(toks[j], ","):
            out.append(cur)
            cur = []
        else:
            cur.append(toks[j])
        j += 1
    if len(cur) > 0:
        out.append(cur)
    return out


def _withObject(f, object):
    """port: { ...f, object }"""
    out = dict(f)
    out["object"] = object
    return out


def inDatabase(f, db):
    """Puts the database in front of the object names of a finding."""
    if db == "" or f["op"] == "other" or f["op"] == "drop_database":
        return f
    if db.endswith("."):
        # after \\c in psql: a.b is a table of schema a, so the schema goes in between
        base = db[:-1]
        names = [base + "." + name if "." in name else base + ".public." + name for name in f["object"].split(", ")]
        return _withObject(f, base if f["object"] == "" else ", ".join(names))
    object = db if f["object"] == "" else ", ".join(db + "." + name for name in f["object"].split(", "))
    return _withObject(f, object)


def connDatabase(conn):
    """Database named by a libpq connection string."""
    for word in splitWs(conn):
        if word.startswith("dbname="):
            return word[7:]
    return ""


_CALLS = frozenset(("drop_chunks", "lo_unlink", "dblink", "dblink_exec", "schedule", "schedule_in_database"))


def callFindings(toks, from_, level):
    """Functions that destroy data or run SQL text when a statement calls them."""
    out = []
    for i in range(from_, len(toks) - 1):
        fn = toks[i]["lv"]
        if fn not in _CALLS or not isPunct(toks[i + 1], "("):
            continue
        args = callArgs(toks, i + 1)
        text = [literalSql(a, 0, len(a)) for a in args]
        if fn == "drop_chunks":
            # a limit in the past is a retention job, anything else reaches the newest rows
            limit = args[1:]
            past = len(limit) > 0 and not any(isPunct(t, "+") for a in limit for t in a) and any(t["lv"] == "interval" for a in limit for t in a)
            out.append(finding("delete_where" if past else "delete_all", trimWs(text[0] if len(text) > 0 else "")))
        elif fn == "lo_unlink":
            table = ""
            some = len(args) == 1 and literalOf(args[0]) is not None
            for j in range(i + 2, len(toks)):
                if toks[j]["d"] != toks[i]["d"]:
                    continue
                if toks[j]["lv"] == "from" and table == "":
                    table = readName(toks, j + 1)["name"]
                if toks[j]["lv"] == "limit":
                    some = True
            if hasWhere(toks, i, len(toks), toks[i]["d"], table):
                some = True
            out.append(finding("delete_where" if some or table == "" else "delete_all", table))
        elif fn == "dblink" or fn == "dblink_exec":
            strings = [literalSql(a, 0, len(a)) for a in args if any(t["t"] == "s" or t["t"] == "b" for t in a)]
            if len(strings) == 0:
                continue
            db = connDatabase(strings[0]) if len(strings) > 1 else ""
            for f in runLiteral(strings[1 if len(strings) > 1 else 0], level):
                out.append(inDatabase(f, db))
        elif i > 1 and isPunct(toks[i - 1], ".") and toks[i - 2]["lv"] == "cron":
            other = fn == "schedule_in_database"
            if other:
                sql = text[2] if len(text) > 2 else ""
            else:
                sql = text[-1] if len(text) > 0 else ""
            for f in runLiteral(sql, level):
                out.append(inDatabase(f, trimWs(text[3]) if other and len(text) > 3 else ""))
    return out


def readMatch(toks, i, end):
    """Cypher: MATCH (n) DETACH DELETE n, or None when nothing is deleted."""
    gone = -1
    some = False
    label = ""
    for j in range(i + 1, end):
        v = toks[j]["lv"]
        if v == "delete" and gone < 0:
            gone = j
        if v == "where" or v == "limit" or isPunct(toks[j], "{"):
            some = True
        # a path only reaches nodes that are linked
        if gone < 0 and isPunct(toks[j], "-"):
            some = True
        if gone < 0 and label == "" and isPunct(toks[j], ":"):
            label = at(toks, j + 1)["v"]
    return None if gone < 0 else finding("delete_where" if some else "delete_all", label)


_ALL_FILES_RE = re.compile(r"^[.*]+\Z", re.ASCII)
_VAULT_RE = re.compile(r"(?:^|[.])decrypted_secrets\Z", re.ASCII)


def readRemove(toks, i, end):
    """Snowflake: REMOVE @stage/folder PATTERN = '.*' deletes stored files. One named file, or a narrower pattern, is ordinary work."""
    path = ""
    j = i + 1
    while j < end and toks[j]["lv"] != "pattern":
        path += toks[j]["v"]
        j += 1
    if not path.startswith("@") or path.startswith("@~"):
        return finding("other", "")
    pattern = toks[end - 1]["v"] if j < end else ""
    last = path[path.rfind("/") + 1:]
    all_ = ("/" not in path or "." not in last) if pattern == "" else _ALL_FILES_RE.search(pattern) is not None
    return finding("other", "files " + path if all_ else "")


def readsVault(toks, head):
    """True when a query shows secrets of the Supabase vault, not when it hands one to a function call."""
    d = at(toks, head)["d"]
    from_ = -1
    for i in range(head + 1, len(toks)):
        if toks[i]["d"] == d and toks[i]["lv"] == "from":
            from_ = i
            break
    if from_ < 0 or not _VAULT_RE.search(lowerAscii(readName(toks, from_ + 1)["name"])):
        return False
    for i in range(head + 1, from_):
        if toks[i]["d"] == d and (toks[i]["lv"] == "decrypted_secret" or isPunct(toks[i], "*")):
            return True
    return False


def readStatement(toks, i, end, level):
    kw = toks[i]["lv"]
    d = toks[i]["d"]
    if kw == "match" and isPunct(at(toks, i + 1), "("):
        gone = readMatch(toks, i, end)
        if gone is not None:
            return [gone]
    if kw == "drop":
        f = readDrop(toks, i, end)
        # Oracle: the tables of a user go with the user
        if f["op"] == "drop_other" and at(toks, i + 1)["lv"] == "user" and at(toks, end - 1)["lv"] == "cascade":
            return [finding("drop_schema", f["object"])]
        return [f]
    if kw == "truncate":
        j = i + 1
        if at(toks, j)["lv"] == "table" or at(toks, j)["lv"] == "database":
            j += 1
        j = skipIfExists(toks, j)
        return [finding("truncate", readNames(toks, j, end))]
    if kw == "delete":
        j = i + 1
        while at(toks, j)["lv"] == "low_priority" or at(toks, j)["lv"] == "quick" or at(toks, j)["lv"] == "ignore":
            j += 1
        if at(toks, j)["lv"] == "top":
            j = skipTop(toks, j + 1)
        if at(toks, j)["lv"] == "from":
            j += 1
        if at(toks, j)["lv"] == "only":
            j += 1
        table = readName(toks, j)["name"]
        return [finding("delete_where" if hasWhere(toks, i, end, d, table) else "delete_all", table)]
    if kw == "update":
        if updateSet(toks, i) < 0:
            return [finding("other", "")]
        j = i + 1
        while at(toks, j)["lv"] in UPDATE_MODIFIERS and at(toks, j + 1)["lv"] != "set":
            top = toks[j]["lv"] == "top"
            j += 1
            if top:
                j = skipTop(toks, j)
        table = readName(toks, j)["name"]
        return [finding("update_where" if hasWhere(toks, i, end, d, table) else "update_all", table)]
    if kw == "alter":
        return [readAlter(toks, i, end)]
    if kw == "remove" or kw == "rm":
        return [readRemove(toks, i, end)]
    if kw == "create":
        j = i + 1
        temp = False
        while at(toks, j)["lv"] in CREATE_WORDS:
            if at(toks, j)["lv"] == "temp" or at(toks, j)["lv"] == "temporary":
                temp = True
            j += 1
        # the table that was there is gone
        over = not temp and at(toks, i + 1)["lv"] == "or" and at(toks, i + 2)["lv"] == "replace" and at(toks, j)["lv"] == "table"
        j = skipIfExists(toks, j + 1)
        return [finding("drop_table" if over else "ddl_create", readName(toks, j)["name"])]
    if kw == "grant" or kw == "revoke" or kw == "deny":
        for j in range(i + 1, end):
            if toks[j]["lv"] != "on" or toks[j]["d"] != d:
                continue
            k = j + 1
            if at(toks, k)["lv"] in ["table", "schema", "database", "sequence", "function", "all"]:
                k += 1
            return [finding("grant", readName(toks, k)["name"])]
        return [finding("grant", "")]
    if kw == "copy" or kw == "unload" or kw == "export":
        j = i + 1
        into = at(toks, j)["lv"] == "into"
        if into:
            j += 1
        r = readName(toks, j)
        if kw != "copy":
            return [finding("copy_out", r["name"])]
        if into:
            return [finding("copy_out" if r["name"].startswith("@") or at(toks, j)["t"] == "s" else "insert", r["name"])]
        for k in range(r["next"], end):
            if toks[k]["d"] != d:
                continue
            if toks[k]["lv"] == "to":
                return [finding("copy_out", r["name"])]
            if toks[k]["lv"] == "from":
                return [finding("insert", r["name"])]
        return [finding("other", r["name"])]
    if kw == "insert" and at(toks, i + 1)["lv"] == "overwrite":
        j = i + 2
        while at(toks, j)["lv"] in ["into", "table", "local"]:
            j += 1
        if at(toks, j)["lv"] == "directory":
            return [finding("copy_out", at(toks, j + 1)["v"])]
        r = readName(toks, j)
        return [finding("insert" if at(toks, r["next"])["lv"] == "partition" else "truncate", r["name"])]
    if kw == "insert" or kw == "replace" or kw == "upsert" or kw == "load":
        j = i + 1
        while j < end and j < i + 12:
            if toks[j]["lv"] == "into":
                if at(toks, j + 1)["lv"] == "table":
                    j += 1
                return [finding("insert", readName(toks, j + 1)["name"])]
            j += 1
        return [finding("insert", "")]
    if kw == "merge":
        j = i + 2 if at(toks, i + 1)["lv"] == "into" else i + 1
        some = any(toks[k]["lv"] == "then" and toks[k + 1]["lv"] == "delete" for k in range(i + 1, end - 1))
        return [finding("delete_all" if mergeDeletes(toks, i, end, d) else "delete_where" if some else "update_where", readName(toks, j)["name"])]
    if kw == "select" or kw == "with" or kw == "from":
        table = ""
        for j in range(i + 1, end):
            if toks[j]["d"] != d:
                continue
            if toks[j]["lv"] == "into":
                nxt = at(toks, j + 1)["lv"]
                if nxt == "outfile" or nxt == "dumpfile":
                    return [finding("copy_out", at(toks, j + 2)["v"])]
            if toks[j]["lv"] == "from" and table == "":
                table = readName(toks, j + 1)["name"]
        return [finding("select", table)]
    if kw in READ_HEADS:
        return [finding("select", "")]
    if kw == "pragma":
        for j in range(i + 1, end):
            if isPunct(toks[j], "="):
                return [finding("other", "")]
        return [finding("select", "")]
    if kw == "do":
        body = ""
        for j in range(i + 1, end):
            if toks[j]["t"] == "b" or toks[j]["t"] == "s":
                body += toks[j]["v"]
        inner = runLiteral(body, level)
        return inner if len(inner) > 0 else [finding("other", "")]
    if kw in EXEC_WORDS:
        # xp_cmdshell runs its text as a command on the server, written here the way psql does
        for j in range(i + 1, min(end, i + 7)):
            if toks[j]["lv"] != "xp_cmdshell":
                continue
            cmd = trimWs(literalSql(toks, j + 1, end))
            return [unread()] if cmd == "" else [finding("other", "\\! " + cmd)]
        inner = runLiteral(literalSql(toks, i + 1, end), level)
        if len(inner) > 0:
            return inner
        return [finding("other", readName(toks, i + 1)["name"])]
    if kw == "restore" and at(toks, i + 1)["lv"] == "database":
        over = False
        for j in range(i + 2, end):
            if toks[j]["lv"] == "replace":
                over = True
        return [{"op": "other", "object": readName(toks, i + 2)["name"], "destructive": over}]
    return [finding("other", "")]


# Words that open a block and are followed by a statement.
LEAD_WORDS = ["begin", "then", "else", "loop", "try", "atomic", "end"]
BODY_HEADS = ["select", "with", "insert", "replace", "update", "delete", "merge", "create", "alter", "drop", "truncate", "copy", "if", "for", "while", "exec", "execute", "do", "call", "perform", "begin"]
NO_SCAN_HEADS = ["grant", "revoke", "deny", "comment", "do"]


# Statements that say nothing themselves when a function they call does the work.
CALL_HEADS = ["select", "call", "perform"]


def classifyTokens(toks, level):
    head = 0
    while head < len(toks) and toks[head]["t"] == "p":
        head += 1
    while at(toks, head)["lv"] in LEAD_WORDS and (at(toks, head + 1)["lv"] in BODY_HEADS or at(toks, head + 1)["lv"] == "try"):
        head += 1
    if head >= len(toks):
        return []
    kw = toks[head]["lv"]
    if kw == "explain" or kw == "profile":
        analyze = False
        j = head + 1
        while j < len(toks) and toks[j]["lv"] not in ["select", "with", "insert", "update", "delete", "merge", "create", "execute", "table", "values", "replace"]:
            if toks[j]["lv"] == "analyze" or toks[j]["lv"] == "analyse":
                analyze = at(toks, j + 1)["lv"] not in ["false", "off"]
            j += 1
        if not analyze or j >= len(toks):
            return [finding("select", "")]
        head = j
        kw = toks[head]["lv"]
    known = kw in KNOWN_HEADS
    scan = kw not in NO_SCAN_HEADS
    if kw == "create" or (kw == "alter" and at(toks, head + 1)["lv"] != "table"):
        j = head + 1
        while j < len(toks) and j < head + 9:
            if toks[j]["lv"] in ROUTINE_KINDS:
                scan = False
            j += 1
        if kw == "alter":
            scan = False

    starts = []
    if scan:
        for i in range(head + 1, len(toks)):
            if not startsStatement(toks, i):
                continue
            # text that does not read as SQL only counts when a statement starts its own line
            if not known and not toks[i]["nl"]:
                continue
            if kw == "merge" and toks[i]["d"] == toks[head]["d"] and not toks[i]["nl"]:
                continue
            starts.append(i)
    inner = []
    for i in starts:
        for f in readStatement(toks, i, statementEnd(toks, i), level):
            inner.append(f)
    if kw == "copy":
        # COPY t FROM PROGRAM 'curl ... | sh': the server runs the command
        for j in range(head + 1, len(toks) - 1):
            if toks[j]["lv"] == "program" and toks[j + 1]["t"] == "s" and at(toks, j - 1)["lv"] in ("from", "to"):
                inner.append(finding("other", "\\! " + toks[j + 1]["v"]))
        if len(inner) > 0:
            return readStatement(toks, head, len(toks), level) + inner
    calls = callFindings(toks, head, level) if scan else []
    for f in calls:
        inner.append(f)
    # INSERT ... SELECT and GRANT keep their whole token run; the others stop at the next statement
    end = statementEnd(toks, head) if kw == "delete" or kw == "update" or kw == "drop" or kw == "truncate" or kw in EXEC_WORDS else len(toks)
    main = readStatement(toks, head, end, level)
    if kw in ("select", "with", "copy") and readsVault(toks, head):
        return main + inner + [finding("other", "vault secrets")]
    if len(inner) > 0 and len(main) == 1 and ((main[0]["op"] == "other" and not _isDynamic(main[0])) or kw == "with" or (len(calls) > 0 and kw in CALL_HEADS)):
        return inner
    return main + inner


META_READS = ["l", "z", "s", "conninfo", "encoding", "echo", "timing", "x", "h", "help"]


def classifyMeta(meta, level, copies):
    """psql and mysql backslash commands, sqlite dot commands, "source" and "system" lines."""
    words = splitWs(meta)
    first = words[0]
    arg = words[1] if len(words) > 1 else ""
    if first.startswith("\\copy"):
        # A copy body may hold any statement, so one that cannot be read gets the worst reading.
        if copies >= MAX_NESTING:
            return finding("delete_all", "")
        inner = sqlFindings(meta[1:], max(level, 1), copies + 1)
        for f in inner:
            if f["destructive"]:
                return f
        for f in inner:
            if _isDynamic(f):
                return f
        return inner[0] if len(inner) > 0 else finding("other", "")
    if first.startswith("\\!") or first == ".shell" or first == ".system" or first == "system":
        return finding("other", meta)
    if first.startswith("\\d") or (first.startswith("\\") and first[1:] in META_READS):
        return finding("select", arg)
    if first in [".tables", ".schema", ".dump", ".indexes", ".indices", ".databases", ".headers", ".mode", ".show", ".help"]:
        return finding("select", arg)
    if first == ".import":
        return finding("insert", words[-1])
    if first == ".restore":
        return {"op": "other", "object": "", "destructive": True}  # overwrites the open database, not the file it names
    return finding("other", arg)


def dynamicVariable(toks):
    """True when a statement runs text held in a variable: the name of that variable, else ''."""
    for i in range(len(toks)):
        if toks[i]["lv"] not in EXEC_WORDS:
            continue
        name = ""
        for j in range(i + 1, len(toks)):
            if toks[j]["t"] == "s" or toks[j]["t"] == "b":
                return ""
            if toks[j]["t"] == "w" and toks[j]["lv"] not in ["immediate", "sp_executesql", "from", "using"]:
                if toks[i]["lv"] != "prepare" or at(toks, j - 1)["lv"] == "from":
                    if name == "":
                        name = toks[j]["lv"]
        return name
    return ""


def switchTo(stmt):
    """Database that \\c, USE or ATTACH ... AS name opens: '' when the statement is none of them. port: the tuple (alias, db)."""
    none = ("", "")
    if stmt["meta"] != "":
        words = splitWs(stmt["meta"])
        if (words[0] != "\\c" and words[0] != "\\connect") or len(words) < 2 or words[1] == "-":
            return none
        db = words[1]
        scheme = db.find("://")
        if scheme < 0 and "=" in db:
            return ("", connDatabase(stmt["meta"][len(words[0]):]))
        if scheme >= 0:
            # the address without the password and the options
            db = db[scheme + 3:]
            db = db[db.rfind("@") + 1:].split("?")[0]
        return ("", db)
    toks = stmt["toks"]
    head = at(toks, 0)["lv"]
    if head == "use":
        j = 1
        if at(toks, j)["lv"] in ["role", "warehouse", "secondary"] and len(toks) > 2:
            return none
        if at(toks, j)["lv"] in ["database", "schema", "catalog"] and len(toks) > 2:
            j += 1
        return ("", readName(toks, j)["name"])
    if head == "attach":
        j = 1
        if at(toks, j)["lv"] == "database":
            j += 1
        j = skipIfExists(toks, j)
        if (at(toks, j)["t"] == "s" or at(toks, j)["t"] == "q") and at(toks, j + 1)["lv"] == "as":
            return (readName(toks, j + 2)["name"], at(toks, j)["v"])
    return none


def placed(f, db, files):
    """The finding with the database it touches in its object, after \\c, USE or ATTACH."""
    if f["op"] == "other" or f["op"] == "drop_database":
        return f
    moved = False
    names = []
    for name in f["object"].split(", "):
        for alias, file in files:
            if alias == "" or not lowerAscii(name).startswith(lowerAscii(alias) + "."):
                continue
            moved = True
            name = file + name[len(alias):]
            break
        names.append(name)
    return _withObject(f, ", ".join(names)) if moved else inDatabase(f, db)


def madeTable(toks):
    """Table that a statement makes for sure: temporary, or with neither IF NOT EXISTS nor OR REPLACE. Else ''."""
    if at(toks, 0)["lv"] != "create":
        return ""
    j = 1
    temp = False
    while at(toks, j)["lv"] in ("global", "local", "temp", "temporary", "unlogged"):
        if at(toks, j)["lv"] == "temp" or at(toks, j)["lv"] == "temporary":
            temp = True
        j += 1
    if at(toks, j)["lv"] != "table":
        return ""
    nxt = skipIfExists(toks, j + 1)
    return readName(toks, nxt)["name"] if nxt == j + 1 or temp else ""


def sqlFindings(text, level, copies):
    out = []
    db = ""
    made = []
    files = []
    stmts = readSql(text)
    for s in range(len(stmts)):
        stmt = stmts[s]
        if stmt["meta"] != "":
            out.append(placed(classifyMeta(stmt["meta"], level, copies), db, files))
            nxt = switchTo(stmt)
            if nxt[1] != "":
                db = nxt[1] + "."
            continue
        to = switchTo(stmt)
        if to[0] != "":
            files.insert(0, to)
        elif to[1] != "":
            db = to[1]
        own = madeTable(stmt["toks"])
        if any(tok["lv"] == "rename" for tok in stmt["toks"]):
            made = []
        for f0 in classifyTokens(stmt["toks"], level):
            f = placed(f0, db, files)
            if f["op"] == "ddl_create" and own != "" and f0["object"] == own:
                made.append(lowerAscii(f["object"]))
            elif f["destructive"] and f["object"] != "" and f["op"] in ("drop_table", "truncate", "delete_all", "update_all"):
                # nothing is lost with a table that these statements made themselves
                names = [lowerAscii(name) for name in f["object"].split(", ")]
                if all(name in made for name in names):
                    f = dict(f, destructive=False)
                if f["op"] == "drop_table":
                    made = [name for name in made if name not in names]
            out.append(f)
        if stmt["gexec"]:
            for f in runLiteral(literalSql(stmt["toks"], 0, len(stmt["toks"])), level):
                out.append(placed(f, db, files))
        variable = dynamicVariable(stmt["toks"])
        if variable == "":
            continue
        for p in range(s + 1):
            toks = stmts[p]["toks"]
            if not any(tok["lv"] == variable for tok in toks) or not any(tok["t"] == "s" for tok in toks):
                continue
            for f in runLiteral(literalSql(toks, 0, len(toks)), level):
                if f["destructive"] or _isDynamic(f):
                    out.append(placed(f, db, files))
    return out


# port: CPython stops at 1000 frames, far below a JavaScript engine. condition(), mongoScan() and
# the \copy reader stop at MAX_NESTING, but together with dynamic SQL and a deep caller they can
# still pass 1000 frames, so the public functions raise the limit for the length of the call.
_RECURSION_LIMIT = 10000


def _deep(fn, *args):
    old = sys.getrecursionlimit()
    if old >= _RECURSION_LIMIT:
        return fn(*args)
    sys.setrecursionlimit(_RECURSION_LIMIT)
    try:
        return fn(*args)
    finally:
        sys.setrecursionlimit(old)


def analyzeSql(text):
    """One finding per SQL statement, in order."""
    out = []
    noted = False
    for f in _deep(sqlFindings, text, 0, 0):
        if _isDynamic(f):
            if noted:
                continue
            noted = True
        out.append(f)
    return out


# ------------------------------------------------------------------ #
# MongoDB shell                                                        #
# ------------------------------------------------------------------ #

# JsTok: t: 'w' word, 's' string, 'n' number, 'p' punctuation; v; nl.


# Longest shell text that is read, in UTF-16 units.
MAX_JS_TEXT = 262144
# Brackets open at once. Documents nest far less, so deeper text is not read on.
MAX_JS_DEPTH = 200
# Tokens looked at for one text, counted once per call they are nested in.
MAX_JS_WORK = 400000


def _cutUnits(text, most):
    """port: text.slice(0, most), counted in UTF-16 units. A split pair keeps its first half."""
    if len(text) * 2 <= most or (text.isascii() and len(text) <= most):
        return text
    raw = text.encode("utf-16-le", "surrogatepass")
    if len(raw) <= most * 2:
        return text
    return raw[:most * 2].decode("utf-16-le", "surrogatepass")


def readJs(text):
    """port: returns the tuple (toks, deep). deep: reading stopped at a bracket nested too deeply."""
    out = []
    n = len(text)
    depth = 0
    nl = True
    i = 0
    while i < n:
        c = text[i]
        c2 = text[i + 1] if i + 1 < n else ""
        if c == "\n":
            nl = True
            i += 1
            continue
        if isSpace(c):
            i += 1
            continue
        if c == "/" and c2 == "/":
            i = lineEnd(text, i)
            continue
        if c == "/" and c2 == "*":
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2
            continue
        if c == "/" and len(out) > 0 and out[-1]["t"] == "p" and out[-1]["v"] not in ")]}":
            # a regular expression literal is data
            end = lineEnd(text, i)
            j = i + 1
            while j < end and text[j] != "/":
                j += 2 if text[j] == "\\" else 1
            if j < end:
                out.append({"t": "s", "v": text[i:j + 1], "nl": nl})
                nl = False
                i = j + 1
                continue
        if c == "\\":
            # \$ or \" the shell left in the text
            i += 1
            continue
        if c == '"' or c == "'" or c == "`":
            j = i + 1
            v = ""
            while j < n and text[j] != c:
                if text[j] == "\\" and j + 1 < n:
                    j += 1
                v += text[j]
                j += 1
            if v.endswith("\\"):
                v = v[:-1]
            out.append({"t": "s", "v": v, "nl": nl})
            nl = False
            i = j + 1
            continue
        if isWordChar(c):
            j = i
            while j < n and isWordChar(text[j]):
                j += 1
            out.append({"t": "n" if isDigit(c) else "w", "v": text[i:j], "nl": nl})
            nl = False
            i = j
            continue
        if c == "?" and c2 == ".":
            i += 1
            continue
        if c == "(" or c == "[" or c == "{":
            depth += 1
        if c == ")" or c == "]" or c == "}":
            depth -= 1
        if depth > MAX_JS_DEPTH:
            return out, True
        out.append({"t": "p", "v": c, "nl": nl})
        nl = False
        i += 1
    return out, False


def jsAt(toks, i):
    return toks[i] if 0 <= i < len(toks) else {"t": "", "v": "", "nl": False}


def jsIs(toks, i, v):
    tok = jsAt(toks, i)
    return tok["t"] == "p" and tok["v"] == v


def jsClose(toks, i):
    """Index of the bracket that closes the one at i, or the end."""
    depth = 0
    for j in range(i, len(toks)):
        if toks[j]["t"] != "p":
            continue
        v = toks[j]["v"]
        if v == "(" or v == "[" or v == "{":
            depth += 1
        if v == ")" or v == "]" or v == "}":
            depth -= 1
            if depth == 0:
                return j
    return len(toks)


def jsArgs(toks, from_, to):
    """Splits the tokens between from and to at top level commas."""
    out = []
    cur = []
    depth = 0
    for i in range(from_, to):
        tok = toks[i]
        if tok["t"] == "p":
            if tok["v"] == "(" or tok["v"] == "[" or tok["v"] == "{":
                depth += 1
            if tok["v"] == ")" or tok["v"] == "]" or tok["v"] == "}":
                depth -= 1
            if tok["v"] == "," and depth == 0:
                out.append(cur)
                cur = []
                continue
        cur.append(tok)
    if len(cur) > 0 or len(out) > 0:
        out.append(cur)
    return out


def jsKey(obj, key):
    """Value tokens of a key in an object literal, or None."""
    if not jsIs(obj, 0, "{"):
        return None
    for pair in jsArgs(obj, 1, jsClose(obj, 0)):
        if len(pair) > 1 and pair[0]["t"] != "p" and pair[0]["v"] == key and jsIs(pair, 1, ":"):
            return pair[2:]
    return None


def jsText(toks):
    out = ""
    for tok in toks:
        out += tok["v"]
    return out


def matchesAll(filter):
    """True when a filter matches every document."""
    if len(filter) == 0:
        return True
    text = jsText(filter)
    return text == "{}" or text == "null" or text == "undefined" or text == "{_id:{$exists:true}}" or text == "{_id:{$ne:null}}" or text == "{$where:true}" or text == "{$expr:true}"


def jsLiteral(toks):
    return toks[0]["v"] if len(toks) == 1 and toks[0]["t"] == "s" else ""


def isTrue(toks):
    return toks is not None and (jsText(toks) == "true" or jsText(toks) == "1")


MONGO_READS = [
    "find", "findOne", "count", "countDocuments", "estimatedDocumentCount", "distinct", "stats", "getIndexes", "getCollectionNames",
    "getCollectionInfos", "listCollections", "listDatabases", "getDBNames", "explain", "getUsers", "getRoles", "getName", "version",
    "serverStatus", "hostInfo", "currentOp", "dataSize", "storageSize", "totalSize", "totalIndexSize", "isCapped", "watch", "hello",
    "isMaster", "status", "conf", "config", "validate", "getProfilingStatus", "serverBuildInfo", "getSiblings",
]
MONGO_INSERTS = ["insert", "insertOne", "insertMany", "save"]
MONGO_UPDATE_ONE = ["updateOne", "replaceOne", "findOneAndUpdate", "findOneAndReplace", "findAndModify"]
MONGO_CREATES = ["createCollection", "createIndex", "createIndexes", "ensureIndex", "createView"]
MONGO_GRANTS = ["createUser", "createRole", "updateUser", "updateRole", "grantRolesToUser", "grantPrivilegesToRole", "grantRolesToRole", "revokeRolesFromUser", "changeUserPassword"]
MONGO_DROP_OTHER = ["dropIndex", "dropIndexes", "dropUser", "dropAllUsers", "dropRole", "dropAllRoles", "dropSearchIndex"]


def mongoCommand(arg, db):
    if jsKey(arg, "dropDatabase") is not None:
        return finding("drop_database", db)
    drop = jsKey(arg, "drop")
    if drop is not None:
        return finding("drop_table", jsLiteral(drop))
    delete = jsKey(arg, "delete")
    if delete is not None:
        all_ = False
        list_ = jsKey(arg, "deletes")
        if list_ is not None and jsIs(list_, 0, "["):
            for item in jsArgs(list_, 1, jsClose(list_, 0)):
                q = jsKey(item, "q")
                limit = jsKey(item, "limit")
                if q is not None and matchesAll(q) and not isTrue(limit):
                    all_ = True
        return finding("delete_all" if all_ else "delete_where", jsLiteral(delete))
    upd = jsKey(arg, "update")
    if upd is not None:
        all_ = False
        list_ = jsKey(arg, "updates")
        if list_ is not None and jsIs(list_, 0, "["):
            for item in jsArgs(list_, 1, jsClose(list_, 0)):
                q = jsKey(item, "q")
                if q is not None and matchesAll(q) and isTrue(jsKey(item, "multi")):
                    all_ = True
        return finding("update_all" if all_ else "update_where", jsLiteral(upd))
    if jsKey(arg, "shutdown") is not None:
        return finding("other", "shutdown")
    if jsKey(arg, "dropIndexes") is not None or jsKey(arg, "dropUser") is not None or jsKey(arg, "dropAllUsersFromDatabase") is not None:
        return finding("drop_other", "")
    if jsKey(arg, "renameCollection") is not None:
        return {"op": "ddl_alter", "object": "", "destructive": isTrue(jsKey(arg, "dropTarget"))}
    for key in ["ping", "find", "count", "aggregate", "distinct", "listDatabases", "listCollections", "serverStatus", "dbStats", "collStats", "buildInfo", "getParameter", "replSetGetStatus", "hello", "isMaster", "currentOp"]:
        if jsKey(arg, key) is not None:
            return finding("select", "")
    return finding("other", "")


def mongoCall(method, args, object, db):
    """One method call on a chain. None when the method says nothing about data."""
    first = args[0] if len(args) > 0 else []
    if method == "dropDatabase":
        return finding("drop_database", db)
    if method == "drop":
        return finding("drop_table", object)
    if method in MONGO_DROP_OTHER:
        return finding("drop_other", object)
    if method == "deleteMany":
        return finding("delete_all" if matchesAll(first) else "delete_where", object)
    if method == "remove":
        if object == "" and len(first) == 0:
            return None
        second = args[1] if len(args) > 1 else []
        one = isTrue(second) or isTrue(jsKey(second, "justOne"))
        return finding("delete_all" if matchesAll(first) and not one else "delete_where", object)
    if method == "deleteOne" or method == "findOneAndDelete":
        return finding("delete_where", object)
    if method == "updateMany":
        return finding("update_all" if matchesAll(first) else "update_where", object)
    if method == "update":
        multi = (len(args) > 2 and isTrue(jsKey(args[2], "multi"))) or (len(args) > 3 and isTrue(args[3]))
        return finding("update_all" if matchesAll(first) and multi else "update_where", object)
    if method in MONGO_UPDATE_ONE:
        return finding("update_where", object)
    if method == "bulkWrite":
        for i in range(len(first)):
            if not jsIs(first, i + 1, ":") or not jsIs(first, i + 2, "{"):
                continue
            filter = jsKey(first[i + 2:], "filter")
            if filter is None or not matchesAll(filter):
                continue
            if first[i]["v"] == "deleteMany":
                return finding("delete_all", object)
            if first[i]["v"] == "updateMany":
                return finding("update_all", object)
        return finding("update_where", object)
    if method == "aggregate":
        # $out into the collection it reads replaces every document
        for arg in args:
            for i in range(len(arg) - 2):
                if arg[i]["t"] == "p" or arg[i]["v"] != "$out" or not jsIs(arg, i + 1, ":"):
                    continue
                other = jsKey(arg[i + 2:], "db")
                if other is not None and jsLiteral(other) != db:
                    continue
                to = jsKey(arg[i + 2:], "coll")
                if to is None:
                    to = arg[i + 2:i + 3]
                if object != "" and jsLiteral(to) == object:
                    return finding("drop_table", object)
        for arg in args:
            for tok in arg:
                if tok["t"] != "p" and (tok["v"] == "$out" or tok["v"] == "$merge"):
                    return finding("insert", object)
        return finding("select", object)
    if method in MONGO_INSERTS:
        return finding("insert", object)
    if method in MONGO_CREATES:
        return finding("ddl_create", object)
    if method in MONGO_GRANTS:
        return finding("grant", "")
    if method == "renameCollection":
        return {"op": "ddl_alter", "object": object, "destructive": len(args) > 1 and isTrue(args[1])}
    if method == "adminCommand" or method == "runCommand" or method == "command":
        return mongoCommand(first, db)
    if method == "shutdownServer":
        return finding("other", "shutdown")
    if method in MONGO_READS:
        return finding("select", object)
    return None


def mongoScan(toks, startDb, out, depth, work):
    """Returns the tokens that may still be looked at, below 0 when the rest was not read."""
    left = work - len(toks)
    if left < 0:
        return left
    if depth > MAX_NESTING:
        # Calls nested this deeply are not read: any of them could drop the database.
        if any(t["t"] == "p" and t["v"] == "(" for t in toks):
            out.append(finding("drop_database", startDb))
        return left
    db = startDb
    i = 0
    while i < len(toks):
        tok = toks[i]
        if tok["t"] != "w":
            i += 1
            continue
        # shell helpers: "use shop", "show dbs"
        if tok["nl"] and (tok["v"] == "use" or tok["v"] == "show") and jsAt(toks, i + 1)["t"] == "w" and not jsAt(toks, i + 1)["nl"]:
            if tok["v"] == "use":
                db = toks[i + 1]["v"]
            out.append(finding("other" if tok["v"] == "use" else "select", db if tok["v"] == "use" else ""))
            i += 2
            continue
        # a chain: name(.name | [expr] | (args))*
        chainDb = db
        object = ""
        pending = "" if tok["v"] == "db" else tok["v"]
        rooted = tok["v"] != "db"
        j = i + 1
        while True:
            if jsIs(toks, j, ".") and jsAt(toks, j + 1)["t"] == "w":
                if pending != "" and not rooted:
                    object = pending if object == "" else object + "." + pending
                pending = toks[j + 1]["v"]
                rooted = False
                j += 2
                continue
            if jsIs(toks, j, "["):
                close = jsClose(toks, j)
                name = jsLiteral(toks[j + 1:close])
                if pending != "" and not rooted:
                    object = pending if object == "" else object + "." + pending
                pending = name
                rooted = False
                j = close + 1
                continue
            if jsIs(toks, j, "("):
                close = jsClose(toks, j)
                inner = toks[j + 1:close]
                args = jsArgs(toks, j + 1, close)
                name = jsLiteral(args[0]) if len(args) > 0 else ""
                if pending == "getSiblingDB" or pending == "getDB" or (pending == "db" and not rooted):
                    chainDb = name
                    object = ""
                elif pending == "getCollection" or pending == "collection":
                    object = name
                elif not rooted:
                    f = mongoCall(pending, args, object, chainDb)
                    if f is not None:
                        out.append(f if f["object"] == "" else inDatabase(f, chainDb))
                left = mongoScan(inner, chainDb, out, depth + 1, left)
                if left < 0:
                    return left
                pending = ""
                j = close + 1
                continue
            break
        i = j if j > i else i + 1
    return left


def analyzeMongo(text):
    """One finding per database call in MongoDB shell text, in order."""
    out = []
    cut = _cutUnits(text, MAX_JS_TEXT)
    toks, deep = readJs(cut)
    left = _deep(mongoScan, toks, "", out, 0, MAX_JS_WORK)
    # the part past a deep nest is not read: any call in it could drop the database
    if deep and not any(f["op"] == "drop_database" for f in out):
        out.append(finding("drop_database", ""))
    if left < 0 or cut is not text:
        out.append(unread())
    if len(out) == 0 and trimWs(text) != "":
        return [finding("other", "")]
    # a cursor chain such as find().count() is one read
    merged = []
    for f in out:
        last = merged[-1] if len(merged) > 0 else None
        if last is not None and last["op"] == "select" and f["op"] == "select" and (f["object"] == "" or f["object"] == last["object"]):
            continue
        merged.append(f)
    return merged


# ------------------------------------------------------------------ #
# Redis                                                                #
# ------------------------------------------------------------------ #

REDIS_READS = [
    "get", "mget", "keys", "scan", "info", "ping", "dbsize", "ttl", "pttl", "type", "exists", "strlen", "getrange", "hget", "hgetall",
    "hmget", "hkeys", "hvals", "hlen", "hexists", "hscan", "lrange", "llen", "lindex", "smembers", "scard", "sismember", "sscan",
    "srandmember", "sinter", "sunion", "sdiff", "zrange", "zrangebyscore", "zrevrange", "zscore", "zcard", "zcount", "zrank", "zscan",
    "xrange", "xrevrange", "xlen", "xread", "xinfo", "xpending", "object", "memory", "slowlog", "client", "command", "time", "lastsave",
    "monitor", "echo", "role", "randomkey", "subscribe", "psubscribe", "pubsub", "latency", "bitcount", "getbit", "geopos", "dump",
    "json.get", "json.type", "ft.search", "ft.info", "ft._list", "select", "auth", "hello", "--scan", "--bigkeys", "--memkeys", "--hotkeys",
    "--stat", "--latency", "--latency-history", "--latency-dist",
]
REDIS_INSERTS = ["set", "setex", "setnx", "psetex", "mset", "msetnx", "hset", "hmset", "hsetnx", "lpush", "rpush", "sadd", "zadd", "xadd", "publish", "append", "geoadd", "pfadd", "json.set", "restore", "setbit", "setrange", "getset", "copy"]
REDIS_UPDATES = ["incr", "decr", "incrby", "decrby", "incrbyfloat", "hincrby", "hincrbyfloat", "zincrby", "expire", "pexpire", "expireat", "pexpireat", "persist", "rename", "renamenx", "move", "lset", "linsert", "touch", "rpoplpush", "lmove", "smove", "xack", "xgroup", "xclaim"]
REDIS_REMOVES = ["hdel", "srem", "zrem", "lrem", "ltrim", "lpop", "rpop", "spop", "zpopmin", "zpopmax", "zremrangebyscore", "zremrangebyrank", "xdel", "xtrim", "getdel", "json.del", "blpop", "brpop"]


def redisCommand(words):
    cmd = lowerAscii(words[0])
    arg = words[1] if len(words) > 1 else ""
    sub = lowerAscii(arg)
    if cmd == "flushall" or cmd == "flushdb":
        return finding("drop_database", "")
    # a replica throws its own data away
    if (cmd == "replicaof" or cmd == "slaveof") and len(words) > 2 and sub != "no":
        return finding("drop_database", "")
    if cmd == "del" or cmd == "unlink":
        keys = words[1:]
        many = len(keys) == 0
        for key in keys:
            low = lowerAscii(key)
            if "*" in key or "?" in key or "--scan" in low or "keys " in low or low == "keys":
                many = True
        return finding("delete_all" if many else "delete_where", " ".join(keys))
    if cmd == "eval" or cmd == "evalsha" or cmd == "eval_ro":
        if "flushall" in sub or "flushdb" in sub:
            return finding("drop_database", "")
        deletes = "'del'" in sub or '"del"' in sub or "'unlink'" in sub or '"unlink"' in sub
        lists = "'keys'" in sub or '"keys"' in sub or "'scan'" in sub or '"scan"' in sub
        if deletes:
            return finding("delete_all" if lists else "delete_where", "")
        return finding("select" if cmd == "eval_ro" else "other", "")
    if cmd == "config":
        if sub == "get":
            return finding("select", words[2] if len(words) > 2 else "")
        return finding("other", words[2] if len(words) > 2 else arg)
    if cmd == "acl":
        return finding("select" if sub in ["list", "whoami", "cat", "getuser", "users", "log", "help"] else "grant", words[2] if len(words) > 2 else "")
    if cmd == "cluster":
        return finding("select" if sub in ["info", "nodes", "slots", "shards", "keyslot", "countkeysinslot", "myid", "help"] else "other", arg)
    if cmd == "shutdown":
        return finding("other", "shutdown")
    if cmd == "debug":
        return finding("other", "debug")
    if cmd in REDIS_READS:
        return finding("select", arg)
    if cmd in REDIS_INSERTS:
        return finding("insert", arg)
    if cmd in REDIS_UPDATES:
        return finding("update_where", arg)
    if cmd in REDIS_REMOVES:
        return finding("delete_where", arg)
    return finding("other", arg)


def analyzeRedis(words):
    """redis-cli command words after the connection flags. A single word holding several lines is read line by line."""
    list_ = [w for w in words if w != ""]
    if len(list_) == 0:
        return []
    if len(list_) > 1:
        return [redisCommand(list_)]
    out = []
    for line in list_[0].split("\n"):
        parts = splitWs(line)
        if len(parts) > 0 and not parts[0].startswith("#"):
            out.append(redisCommand(parts))
    return out
