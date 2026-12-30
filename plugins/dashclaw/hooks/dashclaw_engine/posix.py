"""Effect engine: posix shell parser. Python mirror of app/lib/engine/posix.ts.

parsePosix(src) reads sh / bash / zsh text into the shared syntax tree of types.ts. It never
throws: on syntax it cannot read it skips forward and sets ok to false.

# port: JavaScript indexes UTF-16 units. parsePosix splits every astral character into its two
# surrogates, so indexes and one unit steps (backslash and the ANSI-C control escape) match, and joins them again on
# the way out.
# port: the inner loops of double quotes and balanced scans take a whole run of ordinary
# characters at once. The result is the same as one at a time, without quadratic copying.
"""

import re
import sys
from decimal import Decimal

STOP_PAREN = 1
STOP_BRACE = 2
STOP_THEN = 4
STOP_ELIF = 8
STOP_ELSE = 16
STOP_FI = 32
STOP_DO = 64
STOP_DONE = 128
STOP_ESAC = 256
STOP_CASE = 512

MAX_DEPTH = 40

CLOSERS = {
    "}": STOP_BRACE,
    "then": STOP_THEN,
    "elif": STOP_ELIF,
    "else": STOP_ELSE,
    "fi": STOP_FI,
    "do": STOP_DO,
    "done": STOP_DONE,
    "esac": STOP_ESAC,
}


# port: the mutable parser state (PState). A pending heredoc is a dict {"r", "delim", "strip"}.
class PState:
    __slots__ = ("s", "i", "n", "ok", "pending", "depth")

    def __init__(self, s, i, n, ok, pending, depth):
        self.s = s
        self.i = i
        self.n = n
        self.ok = ok
        self.pending = pending
        self.depth = depth


# port: sets, because '' in "abc" is True in Python
_BLANK = frozenset((" ", "\t", "\r"))
_META = frozenset((" ", "\t", "\r", "\n", ";", "&", "|", "<", ">", "(", ")"))
_PLAIN_STOP = _META | frozenset(("\\", "'", '"', "$", "`", "~"))
_SPECIAL_VARS = frozenset(("@", "*", "#", "?", "$", "!", "-"))
_DOUBLE_SPECIAL_RE = re.compile(r'["\\$`]')
_BALANCE_RE = re.compile(r"""[\\'"(){}]""")
_ASTRAL_RE = re.compile("[\U00010000-\U0010ffff]")
_SURROGATE_RE = re.compile("[\ud800-\udfff]")


# port: helpers for the UTF-16 view of the source
def _pair(m):
    n = ord(m.group(0)) - 0x10000
    return chr(0xD800 + (n >> 10)) + chr(0xDC00 + (n & 0x3FF))


def _join(s):
    if _SURROGATE_RE.search(s) is None:
        return s
    return s.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


# port: joins surrogate pairs again in every string of a finished tree
def _points(value):
    if isinstance(value, str):
        return _join(value)
    if isinstance(value, list):
        return [_points(x) for x in value]
    if isinstance(value, dict):
        return {k: _points(v) for k, v in value.items()}
    return value


def isBlank(c):
    return c in _BLANK


def isMeta(c):
    return c in _META


def isDigit(c):
    return "0" <= c <= "9"


def isNameStart(c):
    return ("a" <= c <= "z") or ("A" <= c <= "Z") or c == "_"


def isNameChar(c):
    return isNameStart(c) or isDigit(c)


def isHex(c):
    return isDigit(c) or ("a" <= c <= "f") or ("A" <= c <= "F")


def isOctal(c):
    return "0" <= c <= "7"


# port: String.prototype.charAt for indexes that are never negative
def _charAt(s, k):
    return s[k] if k < len(s) else ""


def at(st, k):
    j = st.i + k
    return st.s[j] if j < st.n else ""


def startsAt(st, text):
    return st.s.startswith(text, st.i)


def emptyScript(ok):
    return {"items": [], "ok": ok}


def pushLit(parts, v, q):
    if len(parts) > 0:
        last = parts[-1]
        if last["t"] == "lit" and last["q"] == q:
            last["v"] = last["v"] + v
            return
    parts.append({"t": "lit", "v": v, "q": q})


# port: the body of wordLiteral, without joining surrogates (heredoc delimiters are compared
# with split source lines)
def _literal(w):
    out = []
    for p in w["parts"]:
        t = p["t"]
        if t == "lit":
            out.append(p["v"])
        elif t == "var":
            out.append("$" + p["name"])
        elif t == "tilde":
            out.append("~" + p["v"])
        elif t == "arith":
            out.append(p["v"])
    return "".join(out)


def wordLiteral(w):
    """Quote removed text of a word, with expansions left as their source form."""
    return _join(_literal(w))


def plainText(w):
    """True when the word is one plain unquoted literal."""
    if len(w["parts"]) != 1:
        return ""
    p = w["parts"][0]
    if p["t"] != "lit" or p["q"] != 0:
        return ""
    return p["v"]


# ------------------------------------------------------------------ #
# Blanks, comments, newlines, heredoc bodies                         #
# ------------------------------------------------------------------ #


def skipBlanks(st):
    while st.i < st.n:
        c = at(st, 0)
        if c in _BLANK:
            st.i += 1
        elif c == "\\" and at(st, 1) == "\n":
            st.i += 2
        elif c == "\\" and at(st, 1) == "\r" and at(st, 2) == "\n":
            st.i += 3
        elif c == "#":
            end = st.s.find("\n", st.i)
            st.i = st.n if end < 0 else end
        else:
            break


def readHeredocs(st):
    pending = st.pending
    st.pending = []
    for p in pending:
        body = []
        while st.i < st.n:
            end = st.s.find("\n", st.i)
            if end < 0:
                end = st.n
            line = st.s[st.i:end]
            st.i = end + 1 if end < st.n else end
            if line.endswith("\r"):
                line = line[:-1]
            probe = line
            if p["strip"]:
                probe = probe.lstrip("\t")
            if probe == p["delim"]:
                break
            body.append((probe if p["strip"] else line) + "\n")
        p["r"]["heredoc"] = "".join(body)


def skipNewlines(st):
    """Skip blanks, comments and newlines. A newline hands pending heredocs their bodies."""
    while st.i < st.n:
        skipBlanks(st)
        if at(st, 0) == "\n":
            st.i += 1
            if len(st.pending) > 0:
                readHeredocs(st)
        else:
            break


def peekToken(st):
    """The run of non meta characters at the cursor, used to spot reserved words."""
    j = st.i
    while j < st.n and st.s[j] not in _META:
        j += 1
    return st.s[st.i:j]


# ------------------------------------------------------------------ #
# Words                                                              #
# ------------------------------------------------------------------ #


def parseSingle(st, parts):
    # cursor on the opening quote
    end = st.s.find("'", st.i + 1)
    if end < 0:
        pushLit(parts, st.s[st.i + 1:], 1)
        st.i = st.n
        st.ok = False
        return
    pushLit(parts, st.s[st.i + 1:end], 1)
    st.i = end + 1


_ANSI_SIMPLE = {
    "n": "\n", "t": "\t", "r": "\r", "a": "\x07", "b": "\x08", "e": "\x1b", "E": "\x1b",
    "f": "\x0c", "v": "\x0b",
}


def parseAnsi(st, parts):
    # cursor on the quote after the dollar
    st.i += 1
    out = []
    closed = False
    while st.i < st.n:
        c = at(st, 0)
        if c == "'":
            st.i += 1
            closed = True
            break
        if c != "\\":
            out.append(c)
            st.i += 1
            continue
        d = at(st, 1)
        st.i += 2
        if d in _ANSI_SIMPLE:
            out.append(_ANSI_SIMPLE[d])
        elif d == "x":
            hexa = ""
            while len(hexa) < 2 and isHex(at(st, 0)):
                hexa += at(st, 0)
                st.i += 1
            if hexa == "":
                out.append("\\x")
            else:
                out.append(chr(int(hexa, 16)))
        elif d == "u" or d == "U":
            most = 4 if d == "u" else 8
            hexa = ""
            while len(hexa) < most and isHex(at(st, 0)):
                hexa += at(st, 0)
                st.i += 1
            code = -1 if hexa == "" else int(hexa, 16)
            if code < 0 or code > 0x10FFFF:
                out.append("\\" + d + hexa)
            else:
                out.append(_ASTRAL_RE.sub(_pair, chr(code)))  # port: String.fromCodePoint
        elif isOctal(d):
            octal = d
            while len(octal) < 3 and isOctal(at(st, 0)):
                octal += at(st, 0)
                st.i += 1
            out.append(chr(int(octal, 8) % 256))
        elif d == "c":
            if st.i < st.n:
                st.i += 1
        elif d == "":
            out.append("\\")
        else:
            out.append(d)
    if not closed:
        st.ok = False
    pushLit(parts, "".join(out), 1)


def scanBalanced(st, opener, close):
    """Text of a balanced region ending at close, starting after an opener already consumed. Returns None when unbalanced."""
    depth = 1
    j = st.i
    while j < st.n:
        # port: jump to the next character that can matter
        m = _BALANCE_RE.search(st.s, j)
        if m is None:
            return None
        j = m.start()
        c = st.s[j]
        if c == "\\":
            j += 2
            continue
        if c == "'":
            e = st.s.find("'", j + 1)
            if e < 0:
                return None
            j = e + 1
            continue
        if c == '"':
            k = j + 1
            while k < st.n and st.s[k] != '"':
                if st.s[k] == "\\":
                    k += 1
                k += 1
            if k >= st.n:
                return None
            j = k + 1
            continue
        if c == opener:
            depth += 1
        elif c == close:
            depth -= 1
            if depth == 0:
                text = st.s[st.i:j]
                st.i = j + 1
                return text
        j += 1
    return None


def parseSubstitution(st):
    # cursor after the opening parenthesis
    if st.depth >= MAX_DEPTH:
        st.ok = False
        skipped = scanBalanced(st, "(", ")")
        if skipped is None:
            st.i = st.n
        return emptyScript(False)
    st.depth += 1
    script = parseList(st, STOP_PAREN)
    st.depth -= 1
    if at(st, 0) == ")":
        st.i += 1
    else:
        st.ok = False
        script["ok"] = False
    return script


def parseBacktick(st, parts, q):
    # cursor on the opening backtick
    st.i += 1
    buf = []
    closed = False
    while st.i < st.n:
        c = at(st, 0)
        if c == "`":
            st.i += 1
            closed = True
            break
        if c == "\\":
            d = at(st, 1)
            if d == "`" or d == "\\" or d == "$" or (q == 2 and d == '"'):
                buf.append(d)
                st.i += 2
                continue
        buf.append(c)
        st.i += 1
    if not closed:
        st.ok = False
    inner = "".join(buf)
    if st.depth >= MAX_DEPTH:
        script = emptyScript(False)
    else:
        sub = PState(inner, 0, len(inner), True, [], st.depth + 1)
        script = parseList(sub, 0)
        if not sub.ok:
            script["ok"] = False
    if not script["ok"]:
        st.ok = False
    parts.append({"t": "cmd", "script": script, "q": q})


def parseBraceVar(st, parts, q):
    # cursor on the opening brace after the dollar
    st.i += 1
    body = scanBalanced(st, "{", "}")
    if body is None:
        pushLit(parts, "${" + st.s[st.i:], q)
        st.i = st.n
        st.ok = False
        return
    k = 0
    prefix = ""
    first = _charAt(body, 0)
    if (first == "#" or first == "!") and len(body) > 1:
        prefix = first
        k = 1
    name = ""
    if isNameStart(_charAt(body, k)):
        start = k
        while k < len(body) and isNameChar(body[k]):
            k += 1
        name = body[start:k]
    elif k < len(body):
        start = k
        first_digit = isDigit(body[k])
        k += 1
        # port: the TypeScript tests isDigit(name), a string comparison, so a name starting
        # with "9" stops at one digit
        while first_digit and (body[start] != "9" or k - start == 1) and k < len(body) and isDigit(body[k]):
            k += 1
        name = body[start:k]
    if name == "":
        st.ok = False
    parts.append({"t": "var", "name": name, "op": prefix + body[k:], "q": q})


def parseDollar(st, parts, q):
    # cursor on the dollar
    d = at(st, 1)
    if d == "(":
        if at(st, 2) == "(":
            save = st.i
            st.i += 3
            text = scanBalanced(st, "(", ")")
            if text is not None and at(st, 0) == ")":
                st.i += 1
                parts.append({"t": "arith", "v": text})
                return
            st.i = save
        st.i += 2
        script = parseSubstitution(st)
        parts.append({"t": "cmd", "script": script, "q": q})
        return
    if d == "{":
        st.i += 1
        parseBraceVar(st, parts, q)
        return
    if d == "'" and q == 0:
        st.i += 1
        parseAnsi(st, parts)
        return
    if d == '"' and q == 0:
        st.i += 1
        parseDouble(st, parts)
        return
    if isNameStart(d):
        j = st.i + 1
        while j < st.n and isNameChar(st.s[j]):
            j += 1
        parts.append({"t": "var", "name": st.s[st.i + 1:j], "op": "", "q": q})
        st.i = j
        return
    if isDigit(d) or d in _SPECIAL_VARS:
        parts.append({"t": "var", "name": d, "op": "", "q": q})
        st.i += 2
        return
    pushLit(parts, "$", q)
    st.i += 1


def parseDouble(st, parts):
    # cursor on the opening quote
    st.i += 1
    any_ = False
    closed = False
    while st.i < st.n:
        c = at(st, 0)
        if c == '"':
            st.i += 1
            closed = True
            break
        any_ = True
        if c == "\\":
            d = at(st, 1)
            if d == "$" or d == "`" or d == '"' or d == "\\":
                pushLit(parts, d, 2)
                st.i += 2
            elif d == "\n":
                st.i += 2
            else:
                pushLit(parts, "\\", 2)
                st.i += 1
        elif c == "$":
            parseDollar(st, parts, 2)
        elif c == "`":
            parseBacktick(st, parts, 2)
        else:
            # port: the whole run of ordinary characters
            m = _DOUBLE_SPECIAL_RE.search(st.s, st.i)
            j = st.n if m is None else m.start()
            pushLit(parts, st.s[st.i:j], 2)
            st.i = j
    if not closed:
        st.ok = False
    if not any_:
        pushLit(parts, "", 2)


def tildeAllowed(parts):
    if len(parts) == 0:
        return True
    if len(parts) != 1:
        return False
    p = parts[0]
    if p["t"] != "lit" or p["q"] != 0:
        return False
    # NAME=~ and NAME=a:~ in an assignment
    v = p["v"]
    last = v[-1] if v else ""
    if last != "=" and last != ":":
        return False
    eq = v.find("=")
    if eq <= 0 or not isNameStart(v[0]):
        return False
    for k in range(1, eq):
        if not isNameChar(v[k]):
            return False
    return True


EXTGLOB_RE = re.compile(r"^\([A-Za-z0-9_.,|*?/-]+\)")


def parseWord(st):
    """Read one word at the cursor. Returns None when the cursor is on a meta character."""
    start = st.i
    parts = []
    while st.i < st.n:
        c = at(st, 0)
        if c in _META:
            if (c == "<" or c == ">") and at(st, 1) == "(":
                st.i += 2
                script = parseSubstitution(st)
                parts.append({"t": "proc", "script": script, "dir": c})
                continue
            if c == "(":
                # rm !(keep.txt): a pattern of extglob, never the start of a subshell
                group = EXTGLOB_RE.match(st.s[st.i:st.i + 200])
                last = parts[-1] if parts else None
                if group is not None and last is not None and last["t"] == "lit" and last["q"] == 0 and last["v"][-1:] != "" and last["v"][-1:] in "!?*+@":
                    pushLit(parts, group.group(0), 0)
                    st.i += len(group.group(0))
                    continue
            break
        if c == "\\":
            d = at(st, 1)
            if d == "":
                pushLit(parts, "\\", 0)
                st.i += 1
            elif d == "\n":
                st.i += 2
            else:
                pushLit(parts, d, 1)
                st.i += 2
        elif c == "'":
            parseSingle(st, parts)
        elif c == '"':
            parseDouble(st, parts)
        elif c == "$":
            parseDollar(st, parts, 0)
        elif c == "`":
            parseBacktick(st, parts, 0)
        elif c == "~" and tildeAllowed(parts):
            j = st.i + 1
            while j < st.n:
                u = st.s[j]
                if isNameChar(u) or u == "." or u == "-":
                    j += 1
                else:
                    break
            after = _charAt(st.s, j)
            if after == "" or after == "/" or isMeta(after) or after == ":":
                parts.append({"t": "tilde", "v": st.s[st.i + 1:j]})
                st.i = j
            else:
                pushLit(parts, "~", 0)
                st.i += 1
        else:
            # plain run
            j = st.i + 1
            while j < st.n and st.s[j] not in _PLAIN_STOP:
                j += 1
            pushLit(parts, st.s[st.i:j], 0)
            st.i = j
    if st.i == start:
        return None
    return {"raw": st.s[start:st.i], "parts": parts}


# ------------------------------------------------------------------ #
# Redirections                                                       #
# ------------------------------------------------------------------ #

REDIR_OPS = ["<<<", "<<-", "&>>", "<<", "<&", "<>", ">>", ">&", ">|", "&>", "<", ">"]


def redirectAhead(st):
    """Length of the fd digits when a redirect starts at the cursor, -1 when none does."""
    j = st.i
    while j < st.n and isDigit(st.s[j]):
        j += 1
    c = _charAt(st.s, j)
    fdLen = j - st.i
    if c == "<" or c == ">":
        if _charAt(st.s, j + 1) == "(" and fdLen == 0:
            return -1
        return fdLen
    if fdLen == 0 and c == "&" and _charAt(st.s, j + 1) == ">":
        return 0
    return -1


# port: parseInt(digits, 10) as JSON.stringify prints it (a double, null when infinite)
def _jsInt(digits):
    v = float(digits)
    if v <= 9007199254740992.0:
        return int(v)
    if v == float("inf"):
        return None
    if v < 1e21:
        return int(Decimal(repr(v)))
    return v


def parseRedirect(st, fdLen):
    fd = None
    if fdLen > 0:
        fd = _jsInt(st.s[st.i:st.i + fdLen])
        st.i += fdLen
    op = ""
    for cand in REDIR_OPS:
        if startsAt(st, cand):
            op = cand
            break
    st.i += len(op)
    skipBlanks(st)
    target = parseWord(st)
    if target is None:
        st.ok = False
        target = {"raw": "", "parts": []}
    r = {"fd": fd, "op": op, "target": target, "heredoc": None, "heredocQuoted": False}
    if op == "<<" or op == "<<-":
        quoted = False
        for p in target["parts"]:
            if p["t"] == "lit" and p["q"] != 0:
                quoted = True
        r["heredocQuoted"] = quoted
        r["heredoc"] = ""
        st.pending.append({"r": r, "delim": _literal(target), "strip": op == "<<-"})
    return r


def parseRedirects(st):
    out = []
    while st.i < st.n:
        skipBlanks(st)
        fdLen = redirectAhead(st)
        if fdLen < 0:
            break
        out.append(parseRedirect(st, fdLen))
    return out


# ------------------------------------------------------------------ #
# Simple commands                                                    #
# ------------------------------------------------------------------ #


def asAssign(w):
    """Split NAME=value into an Assign, or return None."""
    p = w["parts"][0] if w["parts"] else None
    if p is None or p["t"] != "lit" or p["q"] != 0:
        return None
    v = p["v"]
    if not isNameStart(_charAt(v, 0)):
        return None
    k = 1
    while k < len(v) and isNameChar(v[k]):
        k += 1
    # NAME[index]=value
    if _charAt(v, k) == "[":
        close = v.find("]", k)
        if close < 0:
            return None
        k = close + 1
    append = _charAt(v, k) == "+"
    if append:
        k += 1
    if _charAt(v, k) != "=":
        return None
    nameEnd = 1
    while nameEnd < len(v) and isNameChar(v[nameEnd]):
        nameEnd += 1
    name = v[:nameEnd]
    rest = v[k + 1:]
    parts = []
    if rest != "":
        parts.append({"t": "lit", "v": rest, "q": 0})
    parts.extend(w["parts"][1:])
    eq = w["raw"].find("=")
    a = {"name": name, "value": {"raw": w["raw"][eq + 1:], "parts": parts}}
    if append:
        a["append"] = True  # NAME+=value
    return a


def parseArrayValue(st, a):
    # cursor on the opening parenthesis of NAME=( ... )
    start = st.i
    st.i += 1
    parts = []
    closed = False
    while st.i < st.n:
        skipNewlines(st)
        if at(st, 0) == ")":
            st.i += 1
            closed = True
            break
        w = parseWord(st)
        if w is None:
            if st.i < st.n:
                st.i += 1
            st.ok = False
            continue
        if len(parts) > 0:
            parts.append({"t": "lit", "v": " ", "q": 0})
        parts.extend(w["parts"])
    if not closed:
        st.ok = False
    a["value"] = {"raw": st.s[start:st.i], "parts": parts}


def parseSimple(st):
    cmd = {"k": "simple", "assigns": [], "words": [], "redirects": []}
    while st.i < st.n:
        skipBlanks(st)
        if st.i >= st.n:
            break
        fdLen = redirectAhead(st)
        if fdLen >= 0:
            cmd["redirects"].append(parseRedirect(st, fdLen))
            continue
        w = parseWord(st)
        if w is None:
            break
        if len(cmd["words"]) == 0:
            a = asAssign(w)
            if a is not None:
                if len(a["value"]["parts"]) == 0 and at(st, 0) == "(":
                    parseArrayValue(st, a)
                cmd["assigns"].append(a)
                continue
        cmd["words"].append(w)
    return cmd


# ------------------------------------------------------------------ #
# Compound commands                                                  #
# ------------------------------------------------------------------ #


def compound(k, bodies, name, items):
    return {"k": k, "bodies": bodies, "name": name, "items": items, "redirects": []}


def expectWord(st, word):
    skipNewlines(st)
    if peekToken(st) == word:
        st.i += len(word)
        return True
    # "do" and "then" may follow a semicolon the list parser already consumed
    st.ok = False
    return False


def parseIf(st):
    st.i += 2
    bodies = []
    bodies.append(parseList(st, STOP_THEN))
    expectWord(st, "then")
    bodies.append(parseList(st, STOP_ELIF | STOP_ELSE | STOP_FI))
    while st.i < st.n:
        tok = peekToken(st)
        if tok == "elif":
            st.i += 4
            bodies.append(parseList(st, STOP_THEN))
            expectWord(st, "then")
            bodies.append(parseList(st, STOP_ELIF | STOP_ELSE | STOP_FI))
        elif tok == "else":
            st.i += 4
            bodies.append(parseList(st, STOP_FI))
        else:
            break
    expectWord(st, "fi")
    return compound("if", bodies, "", [])


def parseLoop(st, wordLen):
    st.i += wordLen
    bodies = []
    bodies.append(parseList(st, STOP_DO))
    expectWord(st, "do")
    bodies.append(parseList(st, STOP_DONE))
    expectWord(st, "done")
    return compound("loop", bodies, "", [])


def parseFor(st, wordLen):
    st.i += wordLen
    skipBlanks(st)
    name = ""
    items = []
    if startsAt(st, "(("):
        st.i += 2
        text = scanBalanced(st, "(", ")")
        if text is None or at(st, 0) != ")":
            st.ok = False
        else:
            st.i += 1
            # no loop variable: the header itself, so a walker can tell "for ((;;))" from a counted loop
            name = "((" + text + "))"
    else:
        w = parseWord(st)
        if w is None:
            st.ok = False
        else:
            name = _literal(w)
        skipNewlines(st)
        if peekToken(st) == "in":
            st.i += 2
            while st.i < st.n:
                skipBlanks(st)
                item = parseWord(st)
                if item is None:
                    break
                items.append(item)
    skipBlanks(st)
    if at(st, 0) == ";":
        st.i += 1
    bodies = []
    skipNewlines(st)
    if peekToken(st) == "{":
        st.i += 1
        bodies.append(parseList(st, STOP_BRACE))
        expectWord(st, "}")
    else:
        expectWord(st, "do")
        bodies.append(parseList(st, STOP_DONE))
        expectWord(st, "done")
    return compound("for", bodies, name, items)


def parseCase(st):
    st.i += 4
    skipBlanks(st)
    items = []
    subject = parseWord(st)
    if subject is None:
        st.ok = False
    else:
        items.append(subject)
    expectWord(st, "in")
    bodies = []
    while st.i < st.n:
        skipNewlines(st)
        if st.i >= st.n:
            st.ok = False
            break
        if peekToken(st) == "esac":
            break
        before = st.i
        # the patterns of an arm follow the subject as one word for each body
        patterns = ""
        if at(st, 0) == "(":
            st.i += 1
        # patterns up to the closing parenthesis
        while st.i < st.n:
            skipBlanks(st)
            c = at(st, 0)
            if c == ")" or c == "\n" or c == "":
                break
            if c == "|":
                st.i += 1
                continue
            pat = parseWord(st)
            if pat is None:
                st.i += 1
                st.ok = False
            else:
                patterns += ("" if patterns == "" else "|") + pat["raw"]
        if at(st, 0) == ")":
            st.i += 1
        else:
            st.ok = False
        items.append({"raw": patterns, "parts": [{"t": "lit", "v": patterns, "q": 1}]})
        bodies.append(parseList(st, STOP_ESAC | STOP_CASE))
        skipBlanks(st)
        if startsAt(st, ";;&"):
            st.i += 3
        elif startsAt(st, ";;"):
            st.i += 2
        elif startsAt(st, ";&"):
            st.i += 2
        if st.i == before:
            st.i += 1
            st.ok = False
    expectWord(st, "esac")
    return compound("case", bodies, "", items)


def parseCond(st):
    # [[ ... ]]: operators inside are plain words
    cmd = {"k": "simple", "assigns": [], "words": [], "redirects": []}
    cmd["words"].append({"raw": "[[", "parts": [{"t": "lit", "v": "[[", "q": 0}]})
    st.i += 2
    closed = False
    while st.i < st.n:
        skipNewlines(st)
        if st.i >= st.n:
            break
        if peekToken(st) == "]]":
            st.i += 2
            cmd["words"].append({"raw": "]]", "parts": [{"t": "lit", "v": "]]", "q": 0}]})
            closed = True
            break
        c = at(st, 0)
        if isMeta(c) and not ((c == "<" or c == ">") and at(st, 1) == "("):
            j = st.i
            while j < st.n and isMeta(st.s[j]) and not isBlank(st.s[j]) and st.s[j] != "\n":
                j += 1
            op = st.s[st.i:j]
            cmd["words"].append({"raw": op, "parts": [{"t": "lit", "v": op, "q": 0}]})
            st.i = j
            continue
        w = parseWord(st)
        if w is None:
            st.i += 1
            st.ok = False
        else:
            cmd["words"].append(w)
    if not closed:
        st.ok = False
    cmd["redirects"] = parseRedirects(st)
    return cmd


def parseArithCommand(st):
    # cursor on "((": returns None when it is really a nested subshell
    save = st.i
    st.i += 2
    text = scanBalanced(st, "(", ")")
    if text is None or at(st, 0) != ")":
        st.i = save
        return None
    st.i += 1
    raw = st.s[save:st.i]
    cmd = {"k": "simple", "assigns": [], "words": [{"raw": raw, "parts": [{"t": "lit", "v": raw, "q": 0}]}], "redirects": []}
    cmd["redirects"] = parseRedirects(st)
    return cmd


def funcBody(st, name):
    skipNewlines(st)
    body = parseCommand(st)
    script = {"items": [{"pipeline": {"cmds": [body], "bang": False}, "sep": ""}], "ok": True}
    return compound("func", [script], name, [])


def parseCommand(st):
    skipBlanks(st)
    if st.depth >= MAX_DEPTH:
        st.ok = False
        st.i = st.n
        return {"k": "simple", "assigns": [], "words": [], "redirects": []}
    c = at(st, 0)
    if c == "(":
        if at(st, 1) == "(":
            arith = parseArithCommand(st)
            if arith is not None:
                return arith
        st.i += 1
        st.depth += 1
        body = parseList(st, STOP_PAREN)
        st.depth -= 1
        if at(st, 0) == ")":
            st.i += 1
        else:
            st.ok = False
        sub = compound("subshell", [body], "", [])
        sub["redirects"] = parseRedirects(st)
        return sub
    tok = peekToken(st)
    if tok == "coproc":
        # coproc [NAME] command: the command runs in the background
        st.i += 6
        skipBlanks(st)
        save = st.i
        name = peekToken(st)
        if name != "" and name != "{" and name != "(":
            st.i += len(name)
            skipBlanks(st)
            if peekToken(st) != "{" and at(st, 0) != "(":
                st.i = save
        if at(st, 0) == "(":
            st.depth += 1
            run = parseCommand(st)
            st.depth -= 1
            return run
        tok = peekToken(st)
    out = None
    st.depth += 1
    if tok == "{":
        st.i += 1
        body = parseList(st, STOP_BRACE)
        expectWord(st, "}")
        out = compound("group", [body], "", [])
    elif tok == "if":
        out = parseIf(st)
    elif tok == "while":
        out = parseLoop(st, 5)
    elif tok == "until":
        out = parseLoop(st, 5)
    elif tok == "for":
        out = parseFor(st, 3)
    elif tok == "select":
        out = parseFor(st, 6)
    elif tok == "case":
        out = parseCase(st)
    elif tok == "function":
        st.i += 8
        skipBlanks(st)
        w = parseWord(st)
        name = "" if w is None else _literal(w)
        if w is None:
            st.ok = False
        skipBlanks(st)
        if at(st, 0) == "(":
            st.i += 1
            skipBlanks(st)
            if at(st, 0) == ")":
                st.i += 1
            else:
                st.ok = False
        out = funcBody(st, name)
    elif tok == "[[":
        st.depth -= 1
        return parseCond(st)
    if out is not None:
        st.depth -= 1
        more = parseRedirects(st)
        for r in more:
            out["redirects"].append(r)
        return out
    simple = parseSimple(st)
    st.depth -= 1
    if at(st, 0) == "(" and len(simple["words"]) == 1 and len(simple["assigns"]) == 0 and len(simple["redirects"]) == 0:
        # name() body
        j = st.i + 1
        while j < st.n and isBlank(st.s[j]):
            j += 1
        if _charAt(st.s, j) == ")":
            name = _literal(simple["words"][0])
            st.i = j + 1
            st.depth += 1
            fn = funcBody(st, name)
            st.depth -= 1
            return fn
    return simple


# ------------------------------------------------------------------ #
# Pipelines and lists                                                #
# ------------------------------------------------------------------ #


def parsePipeline(st):
    pipe = {"cmds": [], "bang": False}
    skipBlanks(st)
    while peekToken(st) == "!":
        pipe["bang"] = not pipe["bang"]
        st.i += 1
        skipBlanks(st)
    pipe["cmds"].append(parseCommand(st))
    while st.i < st.n:
        skipBlanks(st)
        if at(st, 0) != "|" or at(st, 1) == "|":
            break
        st.i += 1
        if at(st, 0) == "&":
            st.i += 1
        skipNewlines(st)
        if st.i >= st.n:
            st.ok = False
            break
        pipe["cmds"].append(parseCommand(st))
    return pipe


def isEmptyCommand(c):
    if c is None:
        return True
    if c["k"] != "simple":
        return False
    return len(c["words"]) == 0 and len(c["assigns"]) == 0 and len(c["redirects"]) == 0


def parseList(st, stop):
    items = []
    while st.i < st.n:
        skipNewlines(st)
        if st.i >= st.n:
            break
        c = at(st, 0)
        if c == ")":
            if (stop & STOP_PAREN) != 0:
                break
            st.ok = False
            st.i += 1
            continue
        if c == ";":
            if (at(st, 1) == ";" or at(st, 1) == "&") and (stop & STOP_CASE) != 0:
                break
            st.ok = False
            st.i += 1
            continue
        if (c == "&" and at(st, 1) != ">") or c == "|":
            st.ok = False
            st.i += 1
            continue
        tok = peekToken(st)
        closer = CLOSERS.get(tok)  # port: plain dict lookup
        if closer is not None:
            if (stop & closer) != 0:
                break
            st.ok = False
        before = st.i
        pipeline = parsePipeline(st)
        skipBlanks(st)
        sep = ""
        d = at(st, 0)
        if d == "\n":
            sep = ";"
        elif startsAt(st, "&&"):
            sep = "&&"
            st.i += 2
        elif startsAt(st, "||"):
            sep = "||"
            st.i += 2
        elif d == ";":
            if at(st, 1) != ";" and at(st, 1) != "&":
                sep = ";"
                st.i += 1
            elif (stop & STOP_CASE) == 0:
                sep = ";"
                st.i += 2
                st.ok = False
        elif d == "&" and at(st, 1) != ">":
            sep = "&"
            st.i += 1
        if st.i == before:
            # nothing was read: skip one character so the loop always advances
            st.i += 1
            st.ok = False
            continue
        if len(pipeline["cmds"]) == 1 and isEmptyCommand(pipeline["cmds"][0]):
            st.ok = False
            continue
        items.append({"pipeline": pipeline, "sep": sep})
    last = items[-1] if items else None
    if last is not None and last["sep"] == ";":
        # a trailing newline or semicolon is not an operator
        trailing = True
        j = st.i
        while j < st.n:
            ch = st.s[j]
            if not isBlank(ch) and ch != "\n":
                trailing = False
                break
            j += 1
        if trailing or st.i >= st.n:
            last["sep"] = ""
    return {"items": items, "ok": True}


# port: nesting is bounded by MAX_DEPTH, but one level takes several Python frames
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


# port: the try block of parsePosix, so that _deep covers the parse and _points
def _parse(src):
    s = _ASTRAL_RE.sub(_pair, src)
    st = PState(s, 0, len(s), True, [], 0)
    script = parseList(st, 0)
    if len(st.pending) > 0:
        readHeredocs(st)
    script["ok"] = st.ok and script["ok"]
    return _points(script)


def parsePosix(src):
    """Parse posix shell text. Never throws."""
    try:
        return _deep(_parse, src)
    except Exception:  # port: RecursionError included
        return emptyScript(False)
