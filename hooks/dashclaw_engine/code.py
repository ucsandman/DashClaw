"""Effect engine: reads source code in an interpreter language and reports what
it does to the outside world (docs/guard-engine/engine-contract.md).

Line by line mirror of app/lib/engine/code.ts.

How it works, in order:
  1. lex: one tokeniser for every language. Strings are decoded, comments are
     dropped, code inside interpolation holes is appended to the token list
     behind an 'eof' token, with the logical position of its string.
  2. collectBindings: imports, assignments, loop variables, parameters.
  3. collectBranches: which arm of an if, try or switch each token sits in, so
     that a name set in several arms is read once per possible value.
  4. evalRange: reads the literal value of an expression, following bindings.
  5. handleCall: looks the canonical name of every call up in API tables.

It is a pattern reader, not an interpreter. It never throws.

Text that could not be read is written as `$name` inside an otherwise literal
argument ("rm -rf $dir"), and the finding is marked dynamic. An argument with
no literal text at all is ''.

# port: JavaScript indexes UTF-16 units. analyzeCode splits every astral character into its two
# surrogates, so indexes and lengths match, and joins them again in the findings.
# port: the internal records (Tok, Val, St and so on) are classes with __slots__, so that a field
# reads the same in both languages. The findings are plain dicts.
# port: a token looked up outside the list is NOTOK (empty strings), which stands for the
# `undefined` that the TypeScript reads through `?.`.
"""

import re
import sys

from .jsutil import lowerAscii

# ------------------------------------------------------------------ #
# Types                                                              #
# ------------------------------------------------------------------ #


class Part:
    __slots__ = ("v", "hole", "a", "b")

    def __init__(self, v, hole, a, b):
        self.v = v
        self.hole = hole
        # Token range of the hole once lexed.
        self.a = a
        self.b = b


class Tok:
    __slots__ = ("t", "v", "parts", "n", "sp", "pos")

    def __init__(self, t, v, parts, n, sp, pos):
        # id, num, str, cmd (backticks), p (punctuation), m (member access), nl, re, eof
        self.t = t
        self.v = v
        self.parts = parts
        # nl: indent of the next line. str: 1 for a symbol, 2 for a word list, 3 for bytes.
        self.n = n
        # White space before the token.
        self.sp = sp
        # Logical position: the index of the host token for tokens of a hole.
        self.pos = pos


class Arg:
    __slots__ = ("name", "a", "b")

    def __init__(self, name, a, b):
        self.name = name
        self.a = a
        self.b = b


class Binding:
    __slots__ = ("name", "pos", "from_", "to", "kind", "path", "a", "b", "idx")

    def __init__(self, name, pos, from_, to, kind, path, a, b, idx):
        self.name = name
        self.pos = pos
        self.from_ = from_
        self.to = to
        # path, val, aug, push, elem, param, key
        self.kind = kind
        # path: canonical name. param: function name. key: member name.
        self.path = path
        self.a = a
        self.b = b
        self.idx = idx


class Val:
    __slots__ = (
        "s", "lit", "dyn", "bytes", "enc", "bad", "net", "data", "rec", "num",
        "hole", "path", "items", "keys", "file", "holds", "call",
    )

    def __init__(self, s, lit_, dyn):
        # Text. For bytes, one character per byte.
        self.s = s
        # Some of s is literal text from the source.
        self.lit = lit_
        # Some of the value is built at run time.
        self.dyn = dyn
        self.bytes = False
        # Came out of a decoder.
        self.enc = False
        # An encoded payload that could not be read.
        self.bad = False
        # Came from the network.
        self.net = False
        # Holds file content or the whole environment.
        self.data = False
        # Came from a recursive directory walk.
        self.rec = False
        self.num = False
        # Name shown for the value when it cannot be read.
        self.hole = "VALUE"
        # Canonical dotted name: "os.system", "socket.socket()".
        self.path = ""
        self.items = None
        self.keys = None
        # The value is exactly the content of this file.
        self.file = ""
        # The content of this file is a part of the value.
        self.holds = ""
        # Index of the '(' of the call that made the value, or -1.
        self.call = -1


class Found:
    __slots__ = ("f", "pos", "seq")

    def __init__(self, f, pos, seq):
        self.f = f
        self.pos = pos
        self.seq = seq


class Site:
    __slots__ = ("start", "open", "path", "recv", "args")

    def __init__(self, start, open_, path, recv, args):
        self.start = start
        self.open = open_
        self.path = path
        self.recv = recv
        self.args = args


class Chain:
    __slots__ = ("arms", "full", "soft", "nodes")

    def __init__(self, full, soft):
        self.arms = 0
        # One of the arms always runs.
        self.full = full
        # try and switch: more than one arm can run.
        self.soft = soft
        self.nodes = []


class Region:
    __slots__ = ("a", "b", "chain", "idx")

    def __init__(self, a, b, chain, idx):
        self.a = a
        self.b = b
        self.chain = chain
        self.idx = idx


class BranchNode:
    __slots__ = ("up", "chain", "idx")

    def __init__(self, up, chain, idx):
        self.up = up
        self.chain = chain
        self.idx = idx


class St:
    __slots__ = (
        "lang", "toks", "match", "parent", "binds", "byName", "funcs", "sites", "called", "envNames", "over", "pick",
        "touched", "budget", "work", "memo", "near", "cuts", "volatile", "out", "seq", "claimed", "stars", "depth", "steps", "links", "lineEnd", "listEnd", "cwd",
        "chains", "regions", "nodes", "branch",
    )

    def __init__(self, lang, toks, match, parent):
        self.lang = lang
        self.toks = toks
        self.match = match
        self.parent = parent
        self.binds = []
        # Bindings of a name, by position.
        self.byName = {}
        self.chains = []
        self.regions = []
        self.nodes = []
        # Index in nodes of the innermost arm around each token, or -1. Empty when there are no arms.
        self.branch = []
        # Names of functions defined in the source.
        self.funcs = set()
        # Call sites by last name: index of '('.
        self.sites = {}
        # Every member or function name called.
        self.called = set()
        # Names that may stand for the environment or for a module that holds it.
        self.envNames = set()
        # port: tuples (name, val)
        self.over = []
        self.pick = {}
        self.touched = {}
        self.budget = 6000
        # Steps left for the whole source. When used up, every call gets a small budget.
        self.work = 60000
        # Values that do not depend on a choice of loop item, by token range.
        self.memo = {}
        # Values that hold for the current choice only.
        self.near = {}
        # Grows whenever a value was cut short.
        self.cuts = 0
        # Grows whenever a value depends on a choice or was cut short.
        self.volatile = 0
        self.out = []
        self.seq = 0
        # String tokens already reported as SQL.
        self.claimed = set()
        self.stars = []
        self.depth = 0
        # Tokens that may still be looked at. When used up, the rest of the source counts as not readable.
        self.steps = MAX_STEPS
        # Links of `x += ...` being followed.
        self.links = 0
        # The last statement and the last list element that stmtEnd read.
        # port: lists [a, b]
        self.lineEnd = [0, 0]
        self.listEnd = [0, 0]
        self.cwd = ""


NOTOK = Tok("", "", None, 0, False, 0)


def _charAt(s, i):
    """port: String.prototype.charAt, '' outside the text (no negative wrap)."""
    return s[i] if 0 <= i < len(s) else ""


def _at(toks, i):
    """port: toks[i], NOTOK outside the list (no negative wrap)."""
    return toks[i] if 0 <= i < len(toks) else NOTOK


# port: helpers for the UTF-16 view of the source
_ASTRAL_RE = re.compile("[\U00010000-\U0010ffff]")
_fromCodePoint = chr


def _pair(m):
    n = ord(m.group(0)) - 0x10000
    return _fromCodePoint(0xD800 + (n >> 10)) + _fromCodePoint(0xDC00 + (n & 0x3FF))


def _units(s):
    return s if s.isascii() else _ASTRAL_RE.sub(_pair, s)


def _points(s):
    return s if s.isascii() else s.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


# port: end of the run of identifier characters (isIdChar) that starts at i
_ID_RUN_RE = re.compile("[A-Za-z0-9_\x80-\U0010ffff]*")


def _idRun(s, i):
    return _ID_RUN_RE.match(s, i).end() if i < len(s) else i


# ------------------------------------------------------------------ #
# Characters and decoders                                            #
# ------------------------------------------------------------------ #

# port: lowerAscii comes from jsutil.


def isDigit(c):
    return "0" <= c <= "9"


def isIdStart(c):
    return ("a" <= c <= "z") or ("A" <= c <= "Z") or c == "_" or c > "\x7f"


def isIdChar(c):
    return isIdStart(c) or isDigit(c)


# port: a set, because `'' in "..."` is true for a Python string.
_BLANKS = frozenset((" ", "\t", "\r", "\f"))


def isBlank(c):
    return c in _BLANKS


_HEX_RE = re.compile(r"[0-9A-Fa-f]+", re.ASCII)


def hexVal(s):
    if _HEX_RE.fullmatch(s) is None:
        return -1
    return int(s, 16)


def chr(n):  # noqa: A001 (same name as the TypeScript)
    if n < 0 or n > 0x10FFFF:
        return ""
    return _units(_fromCodePoint(n))


B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

_DECODE_SKIP = frozenset(("=", "\n", "\r", " ", "\t"))


def decodeBits(text, alphabet, bits):
    """Generic power of two decoder. Returns None when a character is outside the alphabet."""
    out = []
    acc = 0
    have = 0
    for c in text:
        if c in _DECODE_SKIP:
            continue
        v = alphabet.find(c)
        if v < 0:
            return None
        acc = acc * (1 << bits) + v
        have += bits
        if have >= 8:
            have -= 8
            div = 1 << have
            out.append(_fromCodePoint(acc // div))
            acc = acc % div
    return "".join(out)


def decodeBase64(text):
    return decodeBits(text.replace("-", "+").replace("_", "/"), B64, 6)


def decodeHex(text):
    t = text.replace(" ", "").replace("\n", "").replace(":", "")
    if len(t) % 2 != 0:
        return None
    out = []
    for i in range(0, len(t), 2):
        v = hexVal(t[i:i + 2])
        if v < 0:
            return None
        out.append(_fromCodePoint(v))
    return "".join(out)


def rot13(text):
    out = []
    for c in text:
        if ("a" <= c <= "m") or ("A" <= c <= "M"):
            out.append(_fromCodePoint(ord(c) + 13))
        elif ("n" <= c <= "z") or ("N" <= c <= "Z"):
            out.append(_fromCodePoint(ord(c) - 13))
        else:
            out.append(c)
    return "".join(out)


def percentDecode(text):
    out = []
    i = 0
    while i < len(text):
        v = hexVal(text[i + 1:i + 3]) if text[i] == "%" and i + 3 <= len(text) else -1
        if v >= 0:
            out.append(_fromCodePoint(v))
            i += 3
        else:
            out.append(text[i])
            i += 1
    return utf8("".join(out))


def utf8(s):
    """Bytes (one character per byte) to text. Bad sequences keep their bytes."""
    if s.isascii():
        return s  # port: short cut, nothing to decode
    out = []
    i = 0
    while i < len(s):
        c = ord(s[i])
        need = 0
        v = c
        if 0xC2 <= c <= 0xDF:
            need = 1
            v = c & 31
        elif 0xE0 <= c <= 0xEF:
            need = 2
            v = c & 15
        elif 0xF0 <= c <= 0xF4:
            need = 3
            v = c & 7
        good = need > 0 and i + need < len(s)
        k = 1
        while good and k <= need:
            d = ord(s[i + k])
            if d < 0x80 or d > 0xBF:
                good = False
            else:
                v = v * 64 + (d & 63)
            k += 1
        if good and (v > 0x10FFFF or 0xD800 <= v <= 0xDFFF):
            good = False
        if good:
            out.append(chr(v))
            i += need + 1
        else:
            out.append(s[i])
            i += 1
    return "".join(out)


def utf16(s):
    out = []
    i = 0
    while i + 1 < len(s):
        # port: String.fromCharCode keeps the low 16 bits
        out.append(_fromCodePoint((ord(s[i]) + 256 * ord(s[i + 1])) & 0xFFFF))
        i += 2
    return "".join(out)


LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]
LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]
DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]
DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]
CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]


class Bits:
    __slots__ = ("s", "p", "bad")

    def __init__(self, s, p, bad):
        self.s = s
        # Position in bits.
        self.p = p
        self.bad = bad


def takeBits(b, n):
    v = 0
    for i in range(n):
        at = b.p // 8
        if at >= len(b.s):
            b.bad = True
            return 0
        v += ((ord(b.s[at]) >> (b.p % 8)) & 1) << i
        b.p += 1
    return v


def huffman(lengths):
    """Canonical Huffman table: key is length * 65536 + code."""
    table = {}
    code = 0
    for ln in range(1, 16):
        for sym in range(len(lengths)):
            if lengths[sym] == ln:
                table[ln * 65536 + code] = sym
                code += 1
        code *= 2
    return table


def readSym(b, table):
    code = 0
    for ln in range(1, 16):
        code = code * 2 + takeBits(b, 1)
        if b.bad:
            return -1
        sym = table.get(ln * 65536 + code)
        if sym is not None:
            return sym
    b.bad = True
    return -1


def inflate(s):
    """Raw deflate. None when the data is broken or unreasonably large."""
    b = Bits(s, 0, False)
    out = []
    last = 0
    while last == 0:
        last = takeBits(b, 1)
        type_ = takeBits(b, 2)
        if b.bad or type_ == 3:
            return None
        if type_ == 0:
            b.p = ((b.p + 7) // 8) * 8
            ln = takeBits(b, 16)
            takeBits(b, 16)
            i = 0
            while i < ln and not b.bad:
                out.append(takeBits(b, 8))
                i += 1
            if b.bad:
                return None
            continue
        lit = []
        dist = []
        if type_ == 1:
            for i in range(288):
                lit.append(8 if i < 144 else 9 if i < 256 else 7 if i < 280 else 8)
            for i in range(30):
                dist.append(5)
        else:
            nl = takeBits(b, 5) + 257
            nd = takeBits(b, 5) + 1
            nc = takeBits(b, 4) + 4
            cl = [0] * 19
            for i in range(nc):
                cl[CL_ORDER[i]] = takeBits(b, 3)
            ct = huffman(cl)
            all_ = []
            while len(all_) < nl + nd:
                sym = readSym(b, ct)
                if b.bad:
                    return None
                if sym < 16:
                    all_.append(sym)
                else:
                    prev = (all_[-1] if len(all_) > 0 else 0) if sym == 16 else 0
                    rep = 3 + takeBits(b, 2) if sym == 16 else 3 + takeBits(b, 3) if sym == 17 else 11 + takeBits(b, 7)
                    for i in range(rep):
                        all_.append(prev)
            for i in range(nl + nd):
                (lit if i < nl else dist).append(all_[i])
        lt = huffman(lit)
        dt = huffman(dist)
        while True:
            sym = readSym(b, lt)
            if b.bad or len(out) > 1000000:
                return None
            if sym == 256:
                break
            if sym < 256:
                out.append(sym)
                continue
            if sym - 257 >= len(LEN_BASE):
                return None
            lb = LEN_BASE[sym - 257]
            ln = lb + takeBits(b, LEN_EXTRA[sym - 257])
            ds = readSym(b, dt)
            db = None if ds < 0 or ds >= len(DIST_BASE) else DIST_BASE[ds]
            if b.bad or db is None:
                return None
            from_ = len(out) - (db + takeBits(b, DIST_EXTRA[ds]))
            if b.bad or from_ < 0:
                return None
            for i in range(ln):
                out.append(out[from_ + i])
    return "".join(map(_fromCodePoint, out))


def unzip(s):
    """zlib, gzip or raw deflate."""
    if len(s) > 18 and ord(s[0]) == 0x1F and ord(s[1]) == 0x8B:
        flags = ord(s[3])
        p = 10
        if flags & 4:
            p += 2 + ord(s[p]) + 256 * ord(s[p + 1])
        if flags & 8:
            p = s.find("\0", p) + 1
        if flags & 16:
            p = s.find("\0", p) + 1
        if flags & 2:
            p += 2
        return inflate(s[p:])
    if len(s) > 2 and ord(s[0]) % 16 == 8 and (ord(s[0]) * 256 + ord(s[1])) % 31 == 0:
        z = inflate(s[2:])
        if z is not None:
            return z
    return inflate(s)


# ------------------------------------------------------------------ #
# Lexer                                                              #
# ------------------------------------------------------------------ #

REGEX_WORDS = frozenset((
    "return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await",
    "if", "unless", "while", "until", "and", "or", "not", "split", "grep", "map", "when", "then", "puts", "print", "x",
))

PUNCT3 = frozenset(("===", "!==", "**=", "...", "<=>", "||=", "&&=", "??=", "//=", ">>>", "<<=", ">>="))
PUNCT2 = frozenset((
    "==", "!=", "<=", ">=", "=>", "->", "&&", "||", "??", "+=", "-=", "*=", "/=", "%=", ".=", "|=", "&=", "^=",
    "**", "++", "--", "<<", ">>", ":=", "=~", "!~", "..", "//",
))


def mkTok(t, v, sp):
    return Tok(t, v, None, 0, sp, 0)


def litPart(v):
    return Part(v, False, 0, 0)


def closerOf(c):
    if c == "(":
        return ")"
    if c == "[":
        return "]"
    if c == "{":
        return "}"
    if c == "<":
        return ">"
    return c


# port: the next character that skipBraces has to look at, by pair of brackets
_SKIP_RE = {
    "{": re.compile(r"[\\\"'`{}]"),
    "(": re.compile(r"[\\\"'`()]"),
    "[": re.compile(r"[\\\"'`\[\]]"),
}


def skipBraces(src, i, open_, close):
    """End of a bracketed region that starts after an opener. Skips quoted text. Returns the index of the closer or the end."""
    depth = 1
    p = i
    look = _SKIP_RE[open_]
    while p < len(src):
        m = look.search(src, p)  # port: jumps over ordinary characters
        if m is None:
            break
        p = m.start()
        c = src[p]
        if c == "\\":
            p += 2
            continue
        if c == '"' or c == "'" or c == "`":
            q = p + 1
            while q < len(src) and src[q] != c:
                q += 2 if src[q] == "\\" else 1
            if q < len(src):
                p = q
        elif c == open_:
            depth += 1
        elif c == close:
            depth -= 1
            if depth == 0:
                return p
        p += 1
    return len(src)


_PHP_INDEX_RE = re.compile(r"[$0-9A-Za-z_'\"]", re.ASCII)


def varInString(src, i, lang):
    """A variable written inside a perl, php or powershell string. Returns the end index, or the start when there is none."""
    p = i + 1
    if _charAt(src, p) == "{":
        return skipBraces(src, p + 1, "{", "}") + 1
    if lang == "powershell" and _charAt(src, p) == "(":
        return skipBraces(src, p + 1, "(", ")") + 1
    if not isIdStart(_charAt(src, p)):
        return i
    while isIdChar(_charAt(src, p)) or (lang == "powershell" and _charAt(src, p) == ":" and isIdStart(_charAt(src, p + 1))):
        p += 1
    if lang == "powershell":
        return p
    c = _charAt(src, p)
    if c == "[" and _PHP_INDEX_RE.search(_charAt(src, p + 1)):
        return skipBraces(src, p + 1, "[", "]") + 1
    if lang == "perl" and c == "{":
        return skipBraces(src, p + 1, "{", "}") + 1
    if c == "-" and _charAt(src, p + 1) == ">":
        q = p + 2
        if lang == "perl" and _charAt(src, q) == "{":
            return skipBraces(src, q + 1, "{", "}") + 1
        if lang == "php" and isIdStart(_charAt(src, q)):
            return _idRun(src, q)
    return p


_ESC = {"n": "\n", "t": "\t", "r": "\r", "a": "\x07", "b": "\b", "f": "\f", "v": "\x0b"}
_ESC_SELF = frozenset(("\\", '"', "'", "`", "$", "/", "@", "#"))
_HOLE_TAIL_RE = re.compile(r"(?:![rsa])?(?::[^\]\[(){}'\"]*)?\Z", re.ASCII)
_PERL_REF_RE = re.compile(r"[$@]\{ *\\", re.ASCII)
_PERL_REF_LEAD_RE = re.compile(r" *\\", re.ASCII)
_PLAIN_RE = re.compile(r"[A-Za-z0-9_ .,:;=\n\t-]+", re.ASCII)


def readString(src, i, open_, close, lang, interp, escapes):
    """Read string content from i up to the closer. interp: '' none, 'f' python
    holes, '$' javascript holes, '#' ruby holes, 'v' perl, php and powershell variables.

    port: returns the tuple (parts, end).
    """
    parts = []
    buf = []
    p = i
    depth = 0
    # port: ordinary characters are taken a run at a time, unless the delimiter is one of them
    runs = close != "" and _PLAIN_RE.match(close) is None and _PLAIN_RE.match(open_) is None

    def flush():
        nonlocal buf
        if len(buf) > 0:
            parts.append(litPart("".join(buf)))
        buf = []

    def hole(text):
        flush()
        parts.append(Part(text, True, 0, 0))

    while p < len(src):
        if runs:
            m = _PLAIN_RE.match(src, p)
            if m is not None:
                buf.append(m.group(0))
                p = m.end()
                continue
        if src.startswith(close, p):
            if depth == 0:
                # PowerShell and SQL style doubled quotes
                if lang == "powershell" and len(close) == 1 and _charAt(src, p + 1) == close:
                    buf.append(close)
                    p += 2
                    continue
                flush()
                return parts, p + len(close)
            depth -= 1
        elif open_ != close and src.startswith(open_, p):
            depth += 1
        c = src[p]
        if c == "\\" and escapes != "raw" and lang != "powershell":
            d = _charAt(src, p + 1)
            if escapes == "sq":
                if d == "\\" or d == close or d == open_:
                    buf.append(d)
                    p += 2
                else:
                    buf.append(c)
                    p += 1
                continue
            p += 2
            if d in _ESC:
                buf.append(_ESC[d])
            elif d == "e" and lang != "python" and lang != "node":
                buf.append("\x1b")
            elif d == "\r" and _charAt(src, p) == "\n":
                p += 1
            elif d == "\n":
                buf.append("\n" if lang == "php" or lang == "perl" else "")
            elif d == "x" or d == "u" or d == "U":
                if _charAt(src, p) == "{":
                    e = src.find("}", p)
                    v = -1 if e < 0 else hexVal(src[p + 1:e])
                    if v >= 0:
                        buf.append(chr(v))
                        p = e + 1
                    else:
                        buf.append(d)
                else:
                    w = 2 if d == "x" else 4 if d == "u" else 8
                    if d == "x" and hexVal(_charAt(src, p + 1)) < 0:
                        w = 1
                    v = hexVal(src[p:p + w])
                    if v >= 0:
                        buf.append(chr(v))
                        p += w
                    else:
                        buf.append("\\" + d)
            elif "0" <= d <= "7":
                v = 0
                k = p - 1
                while k < p + 2 and "0" <= _charAt(src, k) <= "7":
                    v = v * 8 + (ord(src[k]) - 48)
                    k += 1
                buf.append(chr(v))
                p = k
            elif d in _ESC_SELF:
                buf.append(d)
            elif d == close or d == open_:
                buf.append(d)
            elif lang == "python" or lang == "php":
                buf.append("\\" + d)
            else:
                buf.append(d)
            continue
        if c == "`" and lang == "powershell" and escapes != "raw":
            d = _charAt(src, p + 1)
            buf.append("\n" if d == "n" else "\t" if d == "t" else "\r" if d == "r" else "\0" if d == "0" else d)
            p += 2
            continue
        if interp == "f" and (c == "{" or c == "}"):
            if _charAt(src, p + 1) == c:
                buf.append(c)
                p += 2
                continue
            if c == "{":
                e = skipBraces(src, p + 1, "{", "}")
                text = src[p + 1:e]
                m = _HOLE_TAIL_RE.search(text)
                if m and m.group(0) != "":
                    text = text[:len(text) - len(m.group(0))]
                if text.endswith("="):
                    text = text[:len(text) - 1]
                hole(text)
                p = e + 1
                continue
        if (interp == "$" and c == "$" and _charAt(src, p + 1) == "{") or (interp == "#" and c == "#" and _charAt(src, p + 1) == "{"):
            e = skipBraces(src, p + 2, "{", "}")
            hole(src[p + 2:e])
            p = e + 1
            continue
        if interp == "v":
            if c == "$" or (c == "@" and lang == "perl"):
                e = varInString(src, p, lang)
                if e > p:
                    text = src[p:e]
                    if _charAt(text, 1) == "{":
                        if lang == "perl" and _PERL_REF_RE.match(text):
                            text = text[2:]
                            text = text[_PERL_REF_LEAD_RE.match(text).end():]
                            if text.endswith("}"):
                                text = text[:-1]
                        else:
                            text = c + text[2:len(text) - 1]
                    elif _charAt(text, 1) == "(":
                        text = text[1:]
                    hole(text)
                    p = e
                    continue
            if c == "{" and lang == "php" and _charAt(src, p + 1) == "$":
                e = skipBraces(src, p + 1, "{", "}")
                hole(src[p + 1:e])
                p = e + 1
                continue
        buf.append(c)
        p += 1
    flush()
    return parts, len(src)


# Heredoc: a dict with at, tag, indent, strip, interp, cmd.


def stripIndent(body):
    lines = body.split("\n")
    min_ = -1
    for l in lines:
        t = l.lstrip(" \t")
        if t == "":
            continue
        w = len(l) - len(t)
        if min_ < 0 or w < min_:
            min_ = w
    return body if min_ <= 0 else "\n".join("" if l.lstrip(" \t") == "" else l[min_:] for l in lines)


def isOperandEnd(t):
    if t.t == "num" or t.t == "str" or t.t == "cmd" or t.t == "re":
        return True
    if t.t == "id":
        return t.v not in REGEX_WORDS
    return t.t == "p" and (t.v == ")" or t.v == "]" or t.v == "}")


_PERL_POD_RE = re.compile(r"=[a-z]", re.ASCII)
_END_MARK_RE = re.compile(r"__END__(?:\r?\n|\Z)", re.ASCII)
_PY_STR_RE = re.compile(r"([rRbBuUfFtT]{0,2})(\"\"\"|'''|\"|')", re.ASCII)
_HEREDOC_RE = re.compile(r"<<([~-]?)([\"'`]?)([A-Za-z_][A-Za-z0-9_]*)([\"'`]?)", re.ASCII)
_PHP_HEREDOC_RE = re.compile(r"<<<[ \t]*([\"']?)([A-Za-z_][A-Za-z0-9_]*)[\"']?\r?\n", re.ASCII)
_PERL_GLOB_RE = re.compile(r"<([^<> \n;]*[*][^<> \n;]*)>", re.ASCII)
_RUBY_PCT_RE = re.compile(r"%([wWiIqQx]?)([^A-Za-z0-9 \t\n=])", re.ASCII)
_PERL_DECL = frozenset(("my", "our", "local"))
_PERL_QUOTE = frozenset(("q", "qq", "qw", "qx", "qr", "m", "s", "tr", "y"))
_REF_OPEN = frozenset(("[", "{", "("))


def lexInto(lang, src, out, logical):
    """Tokens of one stretch of source, appended to out."""
    i = 0
    sp = False
    pendingDocs = []
    start = len(out)
    py = lang == "python"
    js = lang == "node"
    rb = lang == "ruby"
    pl = lang == "perl"
    php = lang == "php"
    ps = lang == "powershell"
    n = len(src)

    def push(t, v):
        nonlocal sp
        k = mkTok(t, v, sp)
        k.pos = logical if logical >= 0 else len(out)
        out.append(k)
        sp = False
        return k

    def pushStr(parts, t):
        k = push(t, "")
        k.parts = parts
        return k

    def prev():
        return out[-1] if len(out) > start else NOTOK

    def at(p):
        return src[p] if 0 <= p < n else ""

    if src.startswith("#!"):
        e = src.find("\n")
        i = n if e < 0 else e
    if php and logical < 0:
        e = src.find("<?")
        if e >= 0:
            i = e
    while i < n:
        c = src[i]
        d = at(i + 1)
        if c == "\n":
            i += 1
            # heredoc bodies start on the next line
            while len(pendingDocs) > 0:
                h = pendingDocs.pop(0)
                p = i
                bodyEnd = n
                next_ = n
                while p < n:
                    e = src.find("\n", p)
                    if e < 0:
                        e = n
                    line = src[p:e]
                    if line.endswith("\r"):
                        line = line[:-1]
                    if (line.lstrip(" \t") if h["indent"] else line) == h["tag"]:
                        bodyEnd = p
                        next_ = e
                        break
                    p = e + 1
                body = src[i:bodyEnd]
                if h["strip"]:
                    body = stripIndent(body)
                parts = readString(body, 0, "\0", "\0", lang, "#" if rb else "v", "")[0] if h["interp"] else [litPart(body)]
                out[h["at"]].parts = parts
                i = next_ + 1 if next_ < n else n
            if (rb and src.startswith("=begin", i)) or (pl and _PERL_POD_RE.match(src, i)):
                e = src.find("\n=end" if rb else "\n=cut", i)
                f = -1 if e < 0 else src.find("\n", e + 1)
                i = n if f < 0 else f
            if (rb or pl) and (_END_MARK_RE.match(src[i:i + 10]) or src.startswith("__DATA__\n", i)):
                i = n
            w = 0
            while at(i + w) == " " or at(i + w) == "\t":
                w += 1
            after = at(i + w)
            if py and (after == "\n" or after == "\r" or after == "#" or after == ""):
                i += w
                continue
            push("nl", "").n = w
            i += w
            sp = True
            continue
        if isBlank(c):
            sp = True
            i += 1
            continue
        if c == "\\" and (d == "\n" or d == "\r"):
            i += 3 if d == "\r" else 2
            sp = True
            continue
        # comments
        if c == "#" and not js and not (php and d == "["):
            e = src.find("\n", i)
            i = n if e < 0 else e
            continue
        if (js or php) and c == "/" and d == "/":
            e = src.find("\n", i)
            i = n if e < 0 else e
            continue
        if (js or php) and c == "/" and d == "*":
            e = src.find("*/", i + 2)
            i = n if e < 0 else e + 2
            sp = True
            continue
        if ps and c == "<" and d == "#":
            e = src.find("#>", i + 2)
            i = n if e < 0 else e + 2
            sp = True
            continue
        if php and c == "<" and d == "?":
            i += 5 if src.startswith("<?php", i) else 2
            continue
        if php and c == "?" and d == ">":
            e = src.find("<?", i + 2)
            push("p", ";")
            i = n if e < 0 else e
            continue
        # numbers
        if isDigit(c):
            p = i
            while isIdChar(at(p)) or (at(p) == "." and isDigit(at(p + 1))):
                p += 1
            push("num", src[i:p])
            i = p
            continue
        # python prefixed strings
        if py and (c == '"' or c == "'" or isIdStart(c)):
            m = _PY_STR_RE.match(src, i)
            if m:
                pre = lowerAscii(m.group(1))
                q = m.group(2)
                from_ = i + len(pre) + len(q)
                parts, end = readString(src, from_, q, q, lang, "f" if "f" in pre or "t" in pre else "", "raw" if "r" in pre else "")
                pushStr(parts, "str").n = 3 if "b" in pre else 0
                i = end
                continue
        if c == '"' or c == "'":
            if ps and len(out) > start and at(i - 1) == "@" and prev().v == "@":
                # here string
                out.pop()
                e = src.find("\n" + c + "@", i)
                from_ = src.find("\n", i) + 1
                body = src[from_:n if e < 0 else e]
                pushStr(readString(body, 0, "\0", "\0", lang, "v", "")[0] if c == '"' else [litPart(body)], "str")
                i = n if e < 0 else e + 3
                continue
            interp = "" if c == "'" else "" if js else "#" if rb else "v"
            parts, end = readString(src, i + 1, c, c, lang, interp, ("raw" if ps else "sq") if c == "'" and not js else "")
            pushStr(parts, "str")
            i = end
            continue
        if c == "`" and not ps and not py:
            parts, end = readString(src, i + 1, c, c, lang, "$" if js else "#" if rb else "v", "")
            pushStr(parts, "str" if js else "cmd")
            i = end
            continue
        if ps and c == "`":
            i += 2
            continue
        # heredocs
        if (rb or pl) and c == "<" and d == "<":
            m = _HEREDOC_RE.match(src[i:i + 80])
            pv = prev()
            if m and m.group(2) == m.group(4) and (not isOperandEnd(pv) or (pv.t == "id" and sp and (m.group(1) != "" or m.group(2) != "")) or (pl and m.group(2) != "")):
                k = push("cmd" if m.group(2) == "`" else "str", "")
                k.parts = []
                pendingDocs.append({
                    "at": len(out) - 1, "tag": m.group(3), "indent": m.group(1) != "", "strip": m.group(1) == "~",
                    "interp": m.group(2) != "'", "cmd": m.group(2) == "`",
                })
                i += len(m.group(0))
                continue
        if php and src.startswith("<<<", i):
            m = _PHP_HEREDOC_RE.match(src[i:i + 100])
            if m:
                p = i + len(m.group(0))
                from_ = p
                end = n
                next_ = n
                tag = m.group(2)
                while p < n:
                    e = src.find("\n", p)
                    if e < 0:
                        e = n
                    lead = src[p:e].lstrip(" \t")
                    if lead.startswith(tag) and not isIdChar(_charAt(lead, len(tag))):
                        end = p
                        next_ = e - len(lead) + len(tag)
                        break
                    p = e + 1
                body = src[from_:end - 1 if end > from_ else end]
                pushStr([litPart(body)] if m.group(1) == "'" else readString(body, 0, "\0", "\0", lang, "v", "")[0], "str")
                i = next_
                continue
        # perl glob operator
        if pl and c == "<" and (not isOperandEnd(prev()) or prev().t == "id"):
            m = _PERL_GLOB_RE.match(src[i:i + 200])
            if m:
                push("id", "glob")
                push("p", "(")
                pushStr([litPart(m.group(1))], "str")
                push("p", ")")
                i += len(m.group(0))
                continue
        # ruby percent literals
        if rb and c == "%" and (not isOperandEnd(prev()) or (prev().t == "id" and sp and not isBlank(d))):
            m = _RUBY_PCT_RE.match(src, i)
            if m:
                kind = m.group(1)
                op = m.group(2)
                lower = kind == "w" or kind == "i" or kind == "q"
                parts, end = readString(src, i + len(m.group(0)), op, closerOf(op), lang, "" if lower else "#", "sq" if lower else "")
                k = pushStr(parts, "cmd" if kind == "x" else "str")
                if kind == "w" or kind == "W" or kind == "i" or kind == "I":
                    k.n = 2
                i = end
                continue
        # ruby symbols
        if rb and c == ":" and d != ":" and not (len(out) > start and not sp and prev().t == "id"):
            if d == '"':
                parts, end = readString(src, i + 2, '"', '"', lang, "#", "")
                pushStr(parts, "str").n = 1
                i = end
                continue
            if isIdStart(d):
                p = _idRun(src, i + 1)
                if (at(p) == "!" or at(p) == "?") and at(p + 1) != "=":
                    p += 1
                pushStr([litPart(src[i + 1:p])], "str").n = 1
                i = p
                continue
        if rb and c == "$" and d != "" and not isIdStart(d) and not isBlank(d):
            push("id", src[i:i + 2])  # $1 $' $` $!
            i += 2
            continue
        if rb and c == "?" and d != "" and not isBlank(d) and d != "\n" and not isOperandEnd(prev()) and not isIdChar(at(i + 2)):
            pushStr([litPart(d)], "str")  # ?x is a one character string
            i += 2
            continue
        # variables with a sigil
        if (pl or php or ps) and c == "$":
            if pl and d == "#" and (at(i + 2) == "{" or at(i + 2) == "$" or isIdStart(at(i + 2))):
                i += 2
                push("num", "0")
                continue
            p = i + 1
            if isIdStart(d):
                while isIdChar(at(p)) or (pl and src.startswith("::", p)) or (ps and at(p) == ":" and isIdStart(at(p + 1))):
                    p += 2 if src.startswith("::", p) else 1
            elif d == "{" and ps:
                p = skipBraces(src, i + 2, "{", "}") + 1
                push("id", "$" + lowerAscii(src[i + 2:p - 1]))
                i = p
                continue
            elif d == "{" or d == "$":
                i += 1  # dereference: read what is inside
                continue
            elif pl and d != "" and not isBlank(d):
                p = i + 2
            v = src[i:p]
            if ps:
                v = lowerAscii(v)
            if pl and at(p) == "[":
                v = "@" + v[1:]
            if pl and at(p) == "{":
                v = "%" + v[1:]
            push("id", v)
            i = max(p, i + 1)
            continue
        if pl and (c == "@" or (c == "%" and (not isOperandEnd(prev()) or prev().v in _PERL_DECL))) and (isIdStart(d) or d == "$" or d == "{"):
            if d == "$" or d == "{":
                i += 1
                continue
            p = i + 1
            while isIdChar(at(p)) or src.startswith("::", p):
                p += 1
            push("id", src[i:p])
            i = p
            continue
        # identifiers
        if isIdStart(c) or (js and (c == "$" or (c == "#" and isIdStart(d)))) or (rb and (c == "@" or (c == "$" and isIdStart(d)))) or (php and c == "\\" and isIdStart(d)):
            p = i + 1
            while p < n:
                p = _idRun(src, p)  # port: a run at a time
                e = at(p)
                if (js and e == "$") or (rb and e == "@") or (php and e == "\\" and isIdStart(at(p + 1))):
                    p += 1
                elif pl and e == ":" and at(p + 1) == ":":
                    p += 2
                elif ps and e == "-" and isIdStart(at(p + 1)) and prev().t != "m":
                    p += 1
                else:
                    break
            if rb and (at(p) == "!" or at(p) == "?") and at(p + 1) != "=":
                p += 1
            v = src[i:p]
            pv = prev()
            if pl and pv.t != "m" and v in _PERL_QUOTE:
                q = p
                while isBlank(at(q)):
                    q += 1
                op = at(q)
                inKey = pv.v == "{" and op == "}"
                if (
                    op != "" and op != "," and op != ";" and op != ")" and op != "\n" and not (op == "=" and q > p) and not src.startswith("=>", q)
                    and not inKey and not (op == "#" and q > p) and not (q > p and isIdChar(op)) and not (q == p and isIdChar(op))
                ):
                    raw = v == "q" or v == "qw" or op == "'"
                    pattern = v == "m" or v == "s" or v == "tr" or v == "y" or v == "qr"
                    parts, end = readString(src, q + 1, op, closerOf(op), lang, "" if raw or pattern else "v", "sq" if raw or pattern else "")
                    if v == "s" or v == "tr" or v == "y":
                        if closerOf(op) != op:
                            while isBlank(at(end)) or at(end) == "\n":
                                end += 1
                            op2 = at(end)
                            end = readString(src, end + 1, op2, closerOf(op2), lang, "", "sq")[1]
                        else:
                            end = readString(src, end, op, op, lang, "", "sq")[1]
                    if pattern:
                        while "a" <= at(end) <= "z":
                            end += 1
                    k = pushStr(parts, "re" if pattern else "cmd" if v == "qx" else "str")
                    if v == "qw":
                        k.n = 2
                    i = end
                    continue
            if pl:
                v = v.replace("::", ".")
                if v.startswith("main."):
                    v = v[5:]
            if php:
                if v.startswith("\\"):
                    v = v[1:]
                v = v.replace("\\", ".")
            if ps:
                v = lowerAscii(v)
            push("id", v)
            i = p
            continue
        # regular expression literals
        if (js or rb or pl) and c == "/":
            pv = prev()
            if not isOperandEnd(pv) or (rb and pv.t == "id" and sp and not isBlank(d) and d != "="):
                p = i + 1
                cls = False
                found = False
                while p < n and src[p] != "\n":
                    e = src[p]
                    if e == "\\":
                        p += 1
                    elif e == "[":
                        cls = True
                    elif e == "]":
                        cls = False
                    elif e == "/" and not cls:
                        found = True
                        break
                    p += 1
                if found:
                    p += 1
                    p = _idRun(src, p)
                    push("re", "")
                    i = p
                    continue
        # member access
        if js and c == "?" and d == "." and not isDigit(at(i + 2)):
            e = at(i + 2)
            if e != "(" and e != "[":
                push("m", ".")
            i += 2
            continue
        if (rb and c == "&" and d == ".") or ((rb or php or ps) and c == ":" and d == ":") or ((pl or php) and c == "-" and d == ">"):
            i += 2
            if pl and at(i) in _REF_OPEN:
                continue
            push("m", ".")
            continue
        if php and c == "?" and src.startswith("?->", i):
            push("m", ".")
            i += 3
            continue
        if c == "." and d != "." and not php and not pl and not (d == "="):
            push("m", ".")
            i += 1
            continue
        if ps and c == "-" and isIdStart(d):
            p = _idRun(src, i + 1)
            push("p", lowerAscii(src[i:p]))
            i = p
            continue
        three = src[i:i + 3]
        two = src[i:i + 2]
        if three in PUNCT3 and not (three == "//=" and not py):
            push("p", three)
            i += 3
        elif two in PUNCT2 and not (two == "//" and (js or php)) and not (js and two == ".."):
            push("p", two)
            i += 2
        else:
            push("p", c)
            i += 1


CONT_START = frozenset((".", "+", "?", ":", "&&", "||", "??", "*", "%", "=", "|", "&", ")", "]", ",", "==", "===", "=>", ".."))
CONT_END = frozenset((
    "+", "-", "*", "%", "=", ",", "(", "[", "&&", "||", "??", "?", ":", "|", "&", "==", "===", "!=", "!==", "=>", "<", "+=", ".", "<<", "||=", "\\",
))


def dropLineEnds(lang, toks):
    """Remove line ends that do not end a statement."""
    out = []
    stack = []
    for i in range(len(toks)):
        t = toks[i]
        if t.t == "nl":
            if lang == "php" or lang == "perl":
                continue
            top = stack[-1] if len(stack) > 0 else ""
            if top == "(" or top == "[" or (top == "{" and lang == "python"):
                continue
            if lang != "python":
                pv = out[-1] if len(out) > 0 else NOTOK
                j = i + 1
                while j < len(toks) and toks[j].t == "nl":
                    j += 1
                nx = _at(toks, j)
                if ((pv.t == "p" and pv.v in CONT_END) or pv.t == "m") and not (lang == "ruby" and (pv.v == "|" or pv.v == "?")):
                    continue
                if nx.t == "m" or (nx.t == "p" and nx.v in CONT_START and not (lang == "ruby" and (nx.v == "*" or nx.v == "&" or nx.v == ":"))):
                    continue
            out.append(t)
            continue
        if t.t == "p":
            if t.v == "(" or t.v == "[" or t.v == "{":
                stack.append(t.v)
            elif t.v == ")" or t.v == "]" or t.v == "}":
                if len(stack) > 0:
                    stack.pop()
        out.append(t)
    return out


def foldTypes(toks):
    """PowerShell: "[System.IO.File]" and "New-Object Net.WebClient" become one name."""
    out = []
    i = 0

    def typeAt(from_):
        """port: returns the tuple (v, end)."""
        p = from_
        v = ""
        while p < len(toks):
            t = toks[p]
            if t.t == "id" and not t.v.startswith("$"):
                v += t.v
            elif t.t == "m" and not t.sp:
                v += "."
            else:
                break
            p += 1
            if _at(toks, p).sp:
                break
        return v[7:] if v.startswith("system.") else v, p

    while i < len(toks):
        t = toks[i]
        if t.t == "p" and t.v == "[":
            rv, end = typeAt(i + 1)
            if rv != "" and _at(toks, end).v == "]" and _at(toks, end).t == "p":
                k = mkTok("id", rv, t.sp)
                i = end + 1
                if _at(toks, i).t == "m":
                    out.append(k)
                elif rv == "scriptblock" or rv == "char":
                    out.append(k)
                continue
        if t.t == "id" and t.v == "new-object":
            p = i + 1
            while _at(toks, p).t == "p" and toks[p].v.startswith("-"):
                p += 1
            rv, end = typeAt(p)
            if rv != "":
                out.append(mkTok("id", rv, t.sp))
                i = end
                if _at(toks, i).v != "(":
                    out.append(mkTok("p", "(", False))
                    out.append(mkTok("p", ")", False))
                continue
        out.append(t)
        i += 1
    return out


# Holes nested deeper than this are not read, and keep the token range 0 to 0.
MAX_HOLES = 40


def lex(lang, src):
    first = []
    lexInto(lang, src, first, -1)
    first = dropLineEnds(lang, first)
    if lang == "powershell":
        first = foldTypes(first)
    for i, t in enumerate(first):
        t.pos = i
    out = first
    eof = mkTok("eof", "", False)
    eof.pos = len(out)
    out.append(eof)
    # holes: lexed behind the end of the source, nested ones follow
    level = 0
    levelEnd = len(out)
    i = 0
    while i < len(out):
        if i == levelEnd:
            level += 1
            levelEnd = len(out)
        if level >= MAX_HOLES:
            break
        t = out[i]
        i += 1
        if t.parts is None:
            continue
        for p in t.parts:
            if not p.hole:
                continue
            sub = []
            lexInto(lang, p.v, sub, t.pos)
            sub = dropLineEnds(lang, sub)
            if lang == "powershell":
                sub = foldTypes(sub)
            p.a = len(out)
            for k in sub:
                k.pos = t.pos
                out.append(k)
            p.b = len(out)
            e = mkTok("eof", "", False)
            e.pos = t.pos
            out.append(e)
    return out


# ------------------------------------------------------------------ #
# State and token helpers                                            #
# ------------------------------------------------------------------ #

EOF = mkTok("eof", "", False)


def tk(st, i):
    toks = st.toks
    return toks[i] if 0 <= i < len(toks) else EOF


def isP(st, i, v):
    t = tk(st, i)
    return t.t == "p" and t.v == v


def isId(st, i, v):
    t = tk(st, i)
    return t.t == "id" and t.v == v


def matchOf(st, i):
    """Index of the matching bracket, or the last token before eof when unbalanced."""
    return st.match[i]


# Tokens looked at in one source, counted once per reading.
MAX_STEPS = 600000


def linkBrackets(toks):
    """port: returns the tuple (match, parent)."""
    match = []
    parent = []
    stack = []
    opens = {"(": 0, "[": 0, "{": 0}
    for i, t in enumerate(toks):
        match.append(-1)
        if t.t == "eof":
            for o in stack:
                match[o] = i
            stack = []
            opens = {"(": 0, "[": 0, "{": 0}
            parent.append(-1)
            continue
        if t.t == "p" and (t.v == ")" or t.v == "]" or t.v == "}"):
            want = "(" if t.v == ")" else "[" if t.v == "]" else "{"
            k = len(stack) - 1 if opens[want] else -1
            while k >= 0 and toks[stack[k]].v != want:
                opens[toks[stack[k]].v] -= 1
                k -= 1
            if k >= 0:
                while len(stack) - 1 > k:
                    match[stack.pop()] = i
                o = stack.pop()
                opens[want] -= 1
                match[o] = i
                match[i] = o
            else:
                match[i] = i
        parent.append(stack[-1] if len(stack) > 0 else -1)
        if t.t == "p" and (t.v == "(" or t.v == "[" or t.v == "{"):
            stack.append(i)
            opens[t.v] += 1
    for o in stack:
        match[o] = len(toks) - 1
    return match, parent


def isOpen(t):
    return t.t == "p" and (t.v == "(" or t.v == "[" or t.v == "{")


def isClose(t):
    return t.t == "p" and (t.v == ")" or t.v == "]" or t.v == "}")


def stmtEnd(st, a, comma):
    """End of the statement or list element that starts at a."""
    # a start inside the last statement read, at the same bracket level, has the same end
    last = st.listEnd if comma else st.lineEnd
    if last[0] <= a < last[1] and _get(st.parent, a) == _get(st.parent, last[0]):
        return last[1]
    end = findEnd(st, a, comma)
    last[0] = a
    last[1] = end
    return end


def findEnd(st, a, comma):
    i = a
    while i < len(st.toks):
        st.steps -= 1
        t = tk(st, i)
        if t.t == "eof" or t.t == "nl" or isClose(t):
            return i
        if t.t == "p" and (t.v == ";" or (comma and t.v == ",")):
            return i
        if t.t == "id" and i > a and (st.lang == "ruby" or st.lang == "perl") and tk(st, i - 1).t != "m" and t.v in STOP_WORDS:
            return i
        i = max(matchOf(st, i), i) + 1 if isOpen(t) else i + 1
    return i


STOP_WORDS = frozenset(("if", "unless", "while", "until", "or", "and", "do", "for", "foreach", "rescue", "then", "end"))


def splitRange(st, a, b):
    """Split a token range at top level commas. port: a list of tuples (a, b)."""
    out = []
    from_ = a
    i = a
    while i < b:
        st.steps -= 1
        t = tk(st, i)
        if t.t == "p" and t.v == ",":
            if i > from_:
                out.append((from_, i))
            from_ = i + 1
        elif st.lang == "ruby" and t.t == "p" and t.v == "|" and i == from_:
            i += 1
            while i < b and not isP(st, i, "|"):
                i += 1
        i = max(matchOf(st, i), i) + 1 if isOpen(t) else i + 1
    if b > from_:
        out.append((from_, b))
    return out


def argsIn(st, a, b):
    out = []
    for ra, rb in splitRange(st, a, b):
        if st.lang == "ruby" and isP(st, ra, "&"):  # &:block
            continue
        t = tk(st, ra)
        u = tk(st, ra + 1)
        if u.t == "p" and rb > ra + 2:
            if t.t == "id" and u.v == "=" and st.lang == "python":
                out.append(Arg(t.v, ra + 2, rb))
                continue
            if t.t == "id" and u.v == ":" and (st.lang == "ruby" or st.lang == "php"):
                out.append(Arg(t.v, ra + 2, rb))
                continue
            if u.v == "=>" and st.lang == "ruby" and t.t == "str":
                out.append(Arg(plain(t), ra + 2, rb))
                continue
        out.append(Arg("", ra, rb))
    return out


def plain(t):
    """Text of a string token without holes, '' otherwise."""
    if t.parts is None:
        return ""
    s = ""
    for p in t.parts:
        if p.hole:
            return ""
        s += p.v
    return s


# ------------------------------------------------------------------ #
# Values                                                             #
# ------------------------------------------------------------------ #


def mk(s, lit_, dyn):
    return Val(s, lit_, dyn)


def lit(s):
    return Val(s, True, False)


_NOT_WORD_RE = re.compile(r"[^A-Za-z0-9_]", re.ASCII)


def unknown(name):
    v = Val("", False, True)
    h = _NOT_WORD_RE.sub("", name)
    if h != "":
        v.hole = h
    return v


def listOf(items):
    v = Val("", False, False)
    v.items = items
    for it in items:
        taint(v, it)
    return v


def taint(a, b):
    """Copy the origin marks of b onto a."""
    a.enc = a.enc or b.enc
    a.bad = a.bad or b.bad
    a.net = a.net or b.net
    a.data = a.data or b.data
    a.rec = a.rec or b.rec
    return a


def copyVal(v):
    r = Val(v.s, v.lit, v.dyn)
    r.bytes = v.bytes
    r.enc = v.enc
    r.bad = v.bad
    r.net = v.net
    r.data = v.data
    r.rec = v.rec
    r.num = v.num
    r.hole = v.hole
    r.path = v.path
    r.items = v.items
    r.keys = v.keys
    r.file = v.file
    r.holds = v.holds
    r.call = v.call
    return r


def textOf(v):
    """Text used when the value becomes part of a longer string."""
    if v.lit or not v.dyn:
        return " ".join([textOf(x) for x in v.items]) if v.items is not None and not v.lit else v.s
    return "$" + v.hole


def argText(v):
    """Text reported in a finding."""
    if v.items is not None and not v.lit:
        return " ".join([argText(x) for x in v.items])
    if not v.lit:
        return ""
    return utf8(v.s) if v.bytes else v.s


def heldFile(v):
    """The file whose whole content is in a value, or ''."""
    return v.file if v.data and v.file != "" else v.holds


def isDyn(v):
    return v.dyn or (not v.lit and v.items is None)


def concat(a, b):
    if a.items is not None and b.items is not None and not a.lit and not b.lit:
        return listOf(a.items + b.items)
    s = textOf(a) + textOf(b)
    big = len(s) > 200000  # a value this large is treated as unreadable
    v = Val("" if big else s, not big and ((a.lit and (a.s != "" or not b.dyn)) or (b.lit and (b.s != "" or not a.dyn))), big or a.dyn or b.dyn)
    v.bytes = a.bytes or b.bytes
    v.hole = b.hole if a.lit else a.hole
    v.holds = heldFile(a) or heldFile(b)
    taint(v, a)
    taint(v, b)
    return v


def concatAll(vals, sep):
    v = lit("")
    for i, x in enumerate(vals):
        if i > 0 and sep != "":
            v = concat(v, lit(sep))
        v = concat(v, x)
    if all(not x.lit and x.dyn for x in vals):
        v.lit = False
    return v


_DRIVE_RE = re.compile(r"[A-Za-z]:[\\/]", re.ASCII)


def joinPath(vals, absolute):
    """Join path pieces. absolute: a later absolute piece replaces the earlier ones."""
    v = vals[0] if len(vals) > 0 else lit(".")
    for i in range(1, len(vals)):
        x = vals[i]
        xs = textOf(x)
        if absolute and (xs.startswith("/") or xs.startswith("~") or _DRIVE_RE.match(xs)):
            v = x
        elif v.lit and (v.s == "." or v.s == "") and not v.dyn:
            p = v.path
            v = copyVal(x)
            if p != "":
                v.path = p
            if xs == "":
                v = lit(".")
        elif xs == "":
            continue
        else:
            base = textOf(v)
            p = v.path
            l = Val(base if base.endswith("/") else base + "/", True, v.dyn)
            taint(l, v)
            r = copyVal(x)
            if xs.startswith("/"):
                r.s = r.s[1:]
            rl = v.lit or x.lit
            v = concat(l, r)
            v.lit = rl
            if not rl:
                v.s = ""
            v.path = p
    return v


def dirName(s):
    t = s.rstrip("/") if len(s) > 1 else s
    if t == "" or t == "/":
        return "/"
    if t == ".":
        return ".."
    if t == "~" or t == ".." or t.endswith("/.."):
        return t + "/.."
    i = t.rfind("/")
    if i < 0:
        return "."
    return "/" if i == 0 else t[:i]


def baseName(s):
    t = s.rstrip("/")
    return t[t.rfind("/") + 1:]


def envValue(name):
    if name == "HOME" or name == "USERPROFILE":
        return lit("~")
    if name == "PWD":
        return lit(".")
    if name == "TMPDIR" or name == "TEMP" or name == "TMP":
        return lit("/tmp")
    return unknown(name)


def withText(v, s):
    """Exactly the text of one input after a lossless step: keep the marks and the file."""
    r = copyVal(v)
    r.s = s
    r.path = ""
    r.items = None
    return r


def decodedVal(v, out):
    """Result of a decoder applied to v."""
    if v.lit and not v.dyn and out is not None:
        r = withText(v, out)
        r.enc = True
        r.bytes = True
        r.file = ""
        return r
    r = taint(unknown("payload"), v)
    r.enc = True
    r.bad = v.lit and not v.dyn
    return r


def recodedVal(v, out):
    """A decoder that maps text to text."""
    r = decodedVal(v, out)
    r.bytes = v.bytes
    return r


_DIGITS_RE = re.compile(r"[0-9]+", re.ASCII)


def _parseInt(s):
    """port: parseInt(s, 10) of a run of digits. int() refuses more than 4,300 digits."""
    t = s.lstrip("0")
    return int(t or "0") if len(t) < 16 else float(t)


def numOf(v):
    if not v.num:
        return -1
    s = lowerAscii(v.s)
    if s.startswith("0x"):
        return hexVal(s[2:])
    return _parseInt(s) if _DIGITS_RE.fullmatch(s) else -1


def charsOf(vals, bytes_):
    """Character list from numbers. None when some element is not a number."""
    if len(vals) == 0:
        return None
    out = []
    for v in vals:
        if v.items is not None:
            sub = charsOf(v.items, bytes_)
            if sub is None:
                return None
            out.append(sub.s)
            continue
        n = numOf(v)
        if n < 0 or (bytes_ and n > 255):
            return None
        out.append(chr(n))
    r = lit("".join(out))
    r.enc = True
    r.bytes = bytes_
    return r


def reverseText(s):
    return _units(_points(s)[::-1])  # port: Array.from walks code points


# ------------------------------------------------------------------ #
# Canonical names                                                    #
# ------------------------------------------------------------------ #

NODE_MODULES = {
    "fs/promises": "fs", "fs-extra": "fs", "graceful-fs": "fs", "cross-spawn": "child_process.spawn",
    "shelljs": "shelljs", "dns/promises": "dns", "promise-fs": "fs", "mz/fs": "fs", "mz/child_process": "child_process",
    "node-fetch": "fetch", "cross-fetch": "fetch", "ws": "WebSocket", "del": "del",
}


def moduleName(lang, name):
    if lang != "node":
        return name
    n = name[5:] if name.startswith("node:") else name
    return NODE_MODULES.get(n) or n


PY_PREFIX = re.compile(r"^(?:builtins|__builtins__|__builtin__|future\.builtins)\.", re.ASCII)
JS_PREFIX = re.compile(r"^(?:globalThis|global|window|self|process\.mainModule|module)\.", re.ASCII)
_PY_OS_RE = re.compile(r"^(?:posix|nt)\.", re.ASCII)
_PY_DICT_RE = re.compile(r"(?:^|\.)__dict__\.", re.ASCII)
_PY_SYSMOD_RE = re.compile(r"^sys\.modules\.", re.ASCII)
_PY_PATHS = frozenset(("Path", "pathlib.PosixPath", "pathlib.WindowsPath", "pathlib.PurePath", "pathlib.PurePosixPath"))
_JS_DEFAULT_RE = re.compile(r"\.default(\.|\Z)", re.ASCII)
_JS_FSP_RE = re.compile(r"^(?:fs\.promises|fs/promises)(\.|\Z)", re.ASCII)
_JS_BUILTIN_RE = re.compile(r"^process\.getBuiltinModule", re.ASCII)
_JS_AXIOS_RE = re.compile(r"^axios\.create\(\)", re.ASCII)
_JS_GOT_RE = re.compile(r"^got\.extend\(\)", re.ASCII)
_RB_KERNEL_RE = re.compile(r"^(?:Kernel|Object|self)\.", re.ASCII)
_RB_PROCESS_RE = re.compile(r"^Process\.(spawn|exec)\Z", re.ASCII)
_PL_CORE_RE = re.compile(r"^CORE\.(?:GLOBAL\.)?", re.ASCII)


def normPath(lang, path):
    p = path
    if lang == "python":
        p = PY_PREFIX.sub("", p, count=1)
        p = _PY_OS_RE.sub("os.", p, count=1)
        p = _PY_DICT_RE.sub(lambda m: "." if m.group(0).startswith(".") else "", p, count=1)
        p = _PY_SYSMOD_RE.sub("", p, count=1)
        if p in _PY_PATHS:
            p = "pathlib.Path"
        if p == "pathlib.Path.home" or p == "pathlib.Path.cwd":
            return p
    elif lang == "node":
        p = JS_PREFIX.sub("", p, count=1)
        p = _JS_DEFAULT_RE.sub(r"\1", p, count=1)
        p = _JS_FSP_RE.sub(r"fs\1", p, count=1)
        p = _JS_BUILTIN_RE.sub("require", p, count=1)
        p = _JS_AXIOS_RE.sub("axios", p, count=1)
        p = _JS_GOT_RE.sub("got", p, count=1)
    elif lang == "ruby":
        p = _RB_KERNEL_RE.sub("", p, count=1)
        p = _RB_PROCESS_RE.sub(r"\1", p, count=1)
    elif lang == "php" or lang == "powershell":
        p = lowerAscii(p)
    elif lang == "perl":
        p = _PL_CORE_RE.sub("", p, count=1)
    return p


def lastName(path):
    p = path
    while p.endswith("()"):
        p = p[:-2]
    return p[p.rfind(".") + 1:]


def isEnvPath(lang, p):
    if lang == "python":
        return p == "os.environ" or p == "os.environb" or p == "environ"
    if lang == "node":
        return p == "process.env" or p == "Bun.env"
    if lang == "ruby":
        return p == "ENV"
    if lang == "perl":
        return p == "%ENV"
    if lang == "php":
        return p == "$_env" or p == "$_ENV"
    return False


# ------------------------------------------------------------------ #
# Bindings                                                           #
# ------------------------------------------------------------------ #


def addBind(st, name, kind, pos, from_, to, path, a, b, idx):
    at = len(st.binds)
    st.binds.append(Binding(name, pos, from_, to, kind, path, a, b, idx))
    list_ = st.byName.get(name)
    if list_ is not None:
        list_.append(at)
    else:
        st.byName[name] = [at]


def findBind(st, name, pos):
    """Index in st.binds of the binding that is visible at pos, -1 for none, MANY for one that is not followed."""
    list_ = st.byName.get(name)
    if list_ is None:
        return -1
    seen = reaching(st, name, pos, armOf(st, pos))
    if len(seen) > 0:
        return choose(st, seen)
    for i in range(upTo(st, list_, pos), len(list_)):
        k = list_[i]
        b = st.binds[k]
        if b.kind != "elem" and b.kind != "param" and b.kind != "aug" and b.kind != "push" and not (b.a <= pos < b.b):
            return k
    return -1


END = 1000000000

_DECL_WORDS = frozenset(("my", "our", "const", "let", "var"))


def targetNames(st, a, b):
    """Names bound by a loop or destructuring head between a and b, with their index."""
    out = []
    for i in range(a, b):
        t = tk(st, i)
        if t.t == "id" and t.v not in _DECL_WORDS:
            out.append(t.v)
    return out


def bindTargets(st, a, b, kind, pos, from_, to, x, y):
    names = targetNames(st, a, b)
    for k, name in enumerate(names):
        addBind(st, name, kind, pos, from_, to, "", x, y, k if len(names) > 1 else -1)


def pyBlockEnd(st, i):
    """End of the python block whose header holds token i."""
    own = 0
    k = i
    while k >= 0:
        if tk(st, k).t == "nl":
            own = tk(st, k).n
            break
        k -= 1
    seen = False
    for k in range(i, len(st.toks)):
        t = tk(st, k)
        if t.t == "eof":
            return k
        if t.t == "nl":
            if t.n <= own and seen:
                return k
            if t.n > own:
                seen = True
            elif tk(st, k + 1).t != "nl":
                return k
    return len(st.toks)


def memberPairs(st, open_):
    """{ a, b: c, 'd': e } or { a as b } as pairs (key, name) of member and local name."""
    out = []
    for ra, rb in splitRange(st, open_ + 1, matchOf(st, open_)):
        a = ra
        if isId(st, a, "type") and tk(st, a + 1).t == "id":
            a += 1
        t = tk(st, a)
        key = plain(t) if t.t == "str" else t.v
        name = key
        sep = tk(st, a + 1)
        if (sep.v == ":" or sep.v == "as") and a + 2 < rb:
            name = tk(st, a + 2).v
        out.append((key, name))
    return out


def skipNl(st, i):
    p = i
    while tk(st, p).t == "nl":
        p += 1
    return p


def collectPython(st, i):
    t = tk(st, i)
    first = i == 0 or tk(st, i - 1).t == "nl" or tk(st, i - 1).t == "eof" or isP(st, i - 1, ";") or isP(st, i - 1, ":")

    def dotted(from_):
        """port: returns the tuple (v, end)."""
        p = from_
        v = ""
        while tk(st, p).t == "id" or tk(st, p).t == "m":
            if tk(st, p).t == "id" and (tk(st, p).v == "import" or tk(st, p).v == "as"):
                break
            v += tk(st, p).v
            p += 1
        return v, p

    if first and t.v == "import":
        p = i + 1
        while True:
            dv, end = dotted(p)
            if dv == "":
                break
            if isId(st, end, "as"):
                addBind(st, tk(st, end + 1).v, "path", end + 1, 0, END, dv, 0, 0, -1)
                end += 2
            if not isP(st, end, ","):
                break
            p = end + 1
        return
    if first and t.v == "from":
        dv, end = dotted(i + 1)
        if not isId(st, end, "import"):
            return
        p = end + 1
        if isP(st, p, "*"):
            st.stars.append(dv)
            return
        if isP(st, p, "("):
            p += 1
        while tk(st, p).t == "id":
            name = tk(st, p).v
            local = name
            if isId(st, p + 1, "as"):
                local = tk(st, p + 2).v
                p += 2
            addBind(st, local, "path", p, 0, END, dv + "." + name, 0, 0, -1)
            p += 1
            if not isP(st, p, ","):
                break
            p += 1
        return
    if t.v == "for":
        k = i + 1
        while k < len(st.toks) and not isId(st, k, "in") and tk(st, k).t != "nl" and tk(st, k).t != "eof":
            k += 1
        if not isId(st, k, "in"):
            return
        par = st.parent[i]
        if par >= 0:
            # comprehension: the names are visible in the whole bracket
            e = k + 1
            close = matchOf(st, par)
            while e < close and not isId(st, e, "if") and not isId(st, e, "for") and not isP(st, e, ","):
                e = matchOf(st, e) + 1 if isOpen(tk(st, e)) else e + 1
            bindTargets(st, i + 1, k, "elem", par, par, close, k + 1, e)
            return
        e = k + 1
        while tk(st, e).t != "nl" and tk(st, e).t != "eof" and not isP(st, e, ":"):
            e = matchOf(st, e) + 1 if isOpen(tk(st, e)) else e + 1
        bindTargets(st, i + 1, k, "elem", e, e, END, k + 1, e)
        return
    if t.v == "as" and tk(st, i + 1).t == "id" and (isP(st, i - 1, ")") or tk(st, i - 1).t == "id" or tk(st, i - 1).t == "str"):
        # with EXPR as name
        k = i - 1
        while k >= 0:
            u = tk(st, k)
            if u.t == "nl" or (u.t == "id" and (u.v == "with" or u.v == "except")) or (u.t == "p" and u.v == ",") or isOpen(u):
                break
            k = min(matchOf(st, k), k) - 1 if isClose(u) else k - 1
        for q in range(k + 1, i):
            if isId(st, q, "import"):
                return
        if tk(st, k).v != "except":
            addBind(st, tk(st, i + 1).v, "val", i + 1, 0, END, "", k + 1, i, -1)
        return
    if t.v == "lambda":
        par = st.parent[i]
        k = i + 1
        while k < len(st.toks) and not isP(st, k, ":") and tk(st, k).t != "eof":
            k += 1
        name = ""
        if isP(st, i - 1, "=") and tk(st, i - 2).t == "id":
            name = tk(st, i - 2).v
        elif par >= 0 and par == i - 1 and isP(st, par, "(") and isP(st, matchOf(st, par) + 1, "("):
            name = calledInPlace(st, par)
        end = matchOf(st, par) if par >= 0 else stmtEnd(st, k, False)
        if name != "":
            for n, (ra, _rb) in enumerate(splitRange(st, i + 1, k)):
                addBind(st, tk(st, ra).v, "param", i + 1, i + 1, end, name, 0, 0, n)
        return
    if t.v == "def":
        name = tk(st, i + 1).v
        open_ = i + 2
        if not isP(st, open_, "("):
            return
        st.funcs.add(name)
        end = pyBlockEnd(st, i)
        params = [tk(st, ra).v for ra, _rb in splitRange(st, open_ + 1, matchOf(st, open_))]
        skip = 1 if len(params) > 0 and (params[0] == "self" or params[0] == "cls") else 0
        for k, p in enumerate(params):
            if k >= skip:
                addBind(st, p, "param", open_, open_, end, name, 0, 0, k - skip)


def collectNode(st, i):
    t = tk(st, i)
    if t.v == "import" and not isP(st, i + 1, "(") and tk(st, i + 1).t != "m":
        p = i + 1
        e = p
        while e < len(st.toks) and tk(st, e).t != "str" and tk(st, e).t != "eof" and not isP(st, e, ";"):
            e += 1
        if tk(st, e).t != "str":
            return
        mod = moduleName("node", plain(tk(st, e)))
        while p < e:
            u = tk(st, p)
            if u.t == "id" and u.v != "from" and u.v != "type" and u.v != "as":
                addBind(st, u.v, "path", p, 0, END, mod, 0, 0, -1)
            elif isP(st, p, "{"):
                for key, name in memberPairs(st, p):
                    addBind(st, name, "path", p, 0, END, mod if key == "default" else mod + "." + key, 0, 0, -1)
                p = matchOf(st, p)
            p += 1
        return
    declared = t.v == "const" or t.v == "let" or t.v == "var"
    if declared and isP(st, i + 1, "{"):
        close = matchOf(st, i + 1)
        if isP(st, close + 1, "="):
            e = stmtEnd(st, close + 2, True)
            for key, name in memberPairs(st, i + 1):
                addBind(st, name, "key", e, 0, END, key, close + 2, e, -1)
        return
    if declared and isP(st, i + 1, "[") and isP(st, matchOf(st, i + 1) + 1, "="):
        close = matchOf(st, i + 1)
        e = stmtEnd(st, close + 2, True)
        for k, (ra, _rb) in enumerate(splitRange(st, i + 2, close)):
            addBind(st, tk(st, ra).v, "key", e, 0, END, str(k), close + 2, e, -1)
        return
    if t.v == "for":
        open_ = i + 1
        if isId(st, open_, "await"):
            open_ += 1
        if not isP(st, open_, "("):
            return
        close = matchOf(st, open_)
        k = open_ + 1
        while k < close and not isId(st, k, "of"):
            k += 1
        if k < close:
            bindTargets(st, open_ + 1, k, "elem", close, close, END, k + 1, close)
        return
    if t.v == "function":
        p = i + 1
        if isP(st, p, "*"):
            p += 1
        name = ""
        if tk(st, p).t == "id":
            name = tk(st, p).v
            p += 1
        if isP(st, p, "("):
            bindParams(st, i, name, p + 1, matchOf(st, p), matchOf(st, p) + 1)


def calledInPlace(st, par):
    """A function in brackets that is called on the spot. Returns the name its call site is filed under."""
    name = "#" + str(par)
    st.sites[name] = [matchOf(st, par) + 1]
    return name


_JS_EACH = frozenset(("forEach", "map", "flatMap", "filter", "some", "every", "find"))


def bindParams(st, i, fn, a, b, body):
    """Javascript function or arrow at index i with parameters in [a, b) and a body from body on."""
    p = body
    while p < len(st.toks) and not isP(st, p, "{") and not isP(st, p, "=>") and tk(st, p).t != "nl" and tk(st, p).t != "eof":
        p += 1
    st.steps -= p - body
    if isP(st, p, "=>"):
        p += 1
    par = st.parent[i]
    end = matchOf(st, p) if isP(st, p, "{") else matchOf(st, par) if par >= 0 else stmtEnd(st, p, True)
    params = splitRange(st, a, b)
    name = fn
    if name == "":
        q = i - 1
        if isId(st, q, "async"):
            q -= 1
        if isP(st, q, "=") and tk(st, q - 1).t == "id":
            name = tk(st, q - 1).v
        elif par >= 0 and q == par and isP(st, matchOf(st, par) + 1, "("):
            name = calledInPlace(st, par)
        elif par >= 0 and isP(st, par, "(") and q == par and tk(st, par - 1).t == "id" and tk(st, par - 2).t == "m":
            # callback of list.forEach(...), promise.then(...)
            method = tk(st, par - 1).v
            from_ = calleeStart(st, par)
            each = method in _JS_EACH
            if len(params) > 0 and (each or method == "then") and from_ < par - 2:
                names = targetNames(st, params[0][0], params[0][1])
                for k, nm in enumerate(names):
                    addBind(st, nm, "elem" if each else "val", a, a, end, "", from_, par - 2, k if each and len(names) > 1 else -1)
            return
    if name == "":
        return
    st.funcs.add(name)
    for k, (ra, _rb) in enumerate(params):
        if tk(st, ra).t == "id":
            addBind(st, tk(st, ra).v, "param", a, a, end, name, 0, 0, k)


_RB_EACH = frozenset(("each", "map", "each_with_index", "select", "reject", "each_entry", "each_child", "each_line"))


def collectOther(st, i):
    t = tk(st, i)
    n = len(st.toks)
    if st.lang == "ruby":
        if t.v == "def":
            p = i + 1
            if tk(st, p + 1).t == "m":
                p += 2
            name = tk(st, p).v
            st.funcs.add(name)
            paren = isP(st, p + 1, "(")
            a = p + 2 if paren else p + 1
            b = matchOf(st, p + 1) if paren else stmtEnd(st, p + 1, False)
            end = i + 1
            while end < n and not isId(st, end, "def") and tk(st, end).t != "eof":
                end += 1
            for k, (ra, _rb) in enumerate(splitRange(st, a, b)):
                addBind(st, tk(st, ra).v, "param", a, a, end, name, 0, 0, k)
            return
        if t.v == "find" and isId(st, i - 2, "Find") and isP(st, i + 1, "("):
            # Find.find(folder) { |f| ... }
            open_ = matchOf(st, i + 1) + 1
            if (isP(st, open_, "{") or isId(st, open_, "do")) and isP(st, open_ + 1, "|"):
                addBind(st, tk(st, open_ + 2).v, "elem", open_ + 3, open_ + 3, matchOf(st, open_) if isP(st, open_, "{") else END, "", i - 2, open_, -1)
            return
        if t.v in _RB_EACH and tk(st, i - 1).t == "m":
            open_ = i + 1
            if (isP(st, open_, "{") or isId(st, open_, "do")) and isP(st, open_ + 1, "|"):
                e = open_ + 2
                while e < n and not isP(st, e, "|") and tk(st, e).t != "eof":
                    e += 1
                from_ = calleeStart(st, open_)
                end = matchOf(st, open_) if isP(st, open_, "{") else END
                names = targetNames(st, open_ + 2, e)
                for k, nm in enumerate(names):
                    if k == 0 or t.v != "each_with_index":
                        addBind(st, nm, "elem", e, e, end, "", from_, i - 1, k if len(names) > 1 and t.v != "each_with_index" else -1)
            return
        if t.v == "for":
            k = i + 1
            while k < n and not isId(st, k, "in") and tk(st, k).t != "nl" and tk(st, k).t != "eof":
                k += 1
            if isId(st, k, "in"):
                e = stmtEnd(st, k + 1, False)
                bindTargets(st, i + 1, k, "elem", e, e, END, k + 1, e)
        return
    if st.lang == "php":
        if t.v == "function" and tk(st, i + 1).t == "id" and isP(st, i + 2, "("):
            close = matchOf(st, i + 2)
            p = close + 1
            while p < n and not isP(st, p, "{") and not isP(st, p, ";") and tk(st, p).t != "eof":
                p += 1
            end = matchOf(st, p) if isP(st, p, "{") else p
            st.funcs.add(tk(st, i + 1).v)
            for k, (ra, rb) in enumerate(splitRange(st, i + 3, close)):
                for q in range(ra, rb):
                    if tk(st, q).t == "id" and tk(st, q).v.startswith("$"):
                        addBind(st, tk(st, q).v, "param", close, close, end, tk(st, i + 1).v, 0, 0, k)
                        break
        if t.v == "foreach" and isP(st, i + 1, "("):
            close = matchOf(st, i + 1)
            k = i + 2
            while k < close and not isId(st, k, "as"):
                k += 1
            v = close - 1
            while v > k and tk(st, v).t != "id":
                v -= 1
            if v > k:
                addBind(st, tk(st, v).v, "elem", close, close, END, "", i + 2, k, -1)
        return
    if st.lang == "perl":
        if t.v == "sub" and tk(st, i + 1).t == "id":
            name = tk(st, i + 1).v
            st.funcs.add(name)
            if not isP(st, i + 2, "{"):
                return
            end = matchOf(st, i + 2)
            shifted = 0
            for p in range(i + 3, end):
                if not isId(st, p, "my"):
                    continue
                if isP(st, p + 1, "("):
                    c = matchOf(st, p + 1)
                    if isP(st, c + 1, "=") and isId(st, c + 2, "@_"):
                        for k, nm in enumerate(targetNames(st, p + 2, c)):
                            addBind(st, nm, "param", c + 3, p, end, name, 0, 0, k)
                elif isP(st, p + 2, "=") and isId(st, p + 3, "shift") and not isP(st, p + 4, "("):
                    addBind(st, tk(st, p + 1).v, "param", p + 4, p, end, name, 0, 0, shifted)
                    shifted += 1
            return
        if t.v == "for" or t.v == "foreach":
            pv = tk(st, i - 1)
            lead = i == 0 or pv.t == "eof" or (pv.t == "p" and (pv.v == ";" or pv.v == "{" or pv.v == "}"))
            if not lead:
                # statement modifier: do(...) for LIST
                a = i
                while a > 0 and not (tk(st, a - 1).t == "eof" or (tk(st, a - 1).t == "p" and (tk(st, a - 1).v == ";" or isOpen(tk(st, a - 1))))):
                    a = min(matchOf(st, a - 1), a - 1) if isClose(tk(st, a - 1)) else a - 1
                e = stmtEnd(st, i + 1, False)
                addBind(st, "$_", "elem", a, a, e, "", i + 1, e, -1)
                return
            k = i + 1
            while k < n and not isP(st, k, "(") and not isP(st, k, ";") and tk(st, k).t != "eof":
                k += 1
            if not isP(st, k, "("):
                return
            close = matchOf(st, k)
            names = targetNames(st, i + 1, k)
            addBind(
                st, (names[0] if len(names) > 0 else "") or "$_", "elem", close, close,
                matchOf(st, close + 1) if isP(st, close + 1, "{") else END, "", k + 1, close, -1,
            )


_PUSH_NAMES = frozenset(("append", "push", "extend", "concat"))


def collectBindings(st):
    lang = st.lang
    js = lang == "node"
    n = len(st.toks)
    for i in range(n):
        if st.steps <= 0:
            break
        t = tk(st, i)
        if t.t == "p" and t.v == "=>" and js:
            if isP(st, i - 1, ")"):
                o = matchOf(st, i - 1)
                bindParams(st, o, "", o + 1, i - 1, i)
            elif tk(st, i - 1).t == "id":
                bindParams(st, i - 1, "", i - 1, i, i)
            continue
        if t.t != "id":
            continue
        if tk(st, i - 1).t == "m":
            if t.v in _PUSH_NAMES and isP(st, i + 1, "(") and tk(st, i - 2).t == "id" and tk(st, i - 3).t != "m":
                c = matchOf(st, i + 1)
                addBind(st, tk(st, i - 2).v, "push", c, 0, END, t.v, i + 2, c, -1)
            elif lang == "ruby":
                collectOther(st, i)
            continue
        if lang == "python":
            collectPython(st, i)
        elif js:
            collectNode(st, i)
        else:
            collectOther(st, i)
        # assignment
        p = i + 1
        if isP(st, p, ":") and (js or lang == "python"):
            # annotated: x: str = 'a'
            e = tk(st, i - 1)
            lead = (e.v == "const" or e.v == "let" or e.v == "var") if js else (i == 0 or e.t == "nl" or e.t == "eof")
            if lead:
                q = p + 1
                while q < n and not isP(st, q, "=") and tk(st, q).t != "nl" and tk(st, q).t != "eof" and not isP(st, q, ";") and not isP(st, q, ","):
                    q = matchOf(st, q) + 1 if isOpen(tk(st, q)) else q + 1
                if isP(st, q, "="):
                    p = q
        op = tk(st, p)
        if op.t != "p":
            continue
        par = st.parent[i]
        if op.v == "=" or op.v == ":=":
            if lang == "python" and op.v == "=" and par >= 0:
                continue
            e = stmtEnd(st, p + 1, par >= 0 if lang == "python" else lang != "ruby" and lang != "powershell")
            if e > p + 1:
                addBind(st, t.v, "val", e, 0, END, "", p + 1, e, -1)
        elif op.v == "+=" or (op.v == ".=" and (lang == "php" or lang == "perl")) or (op.v == "<<" and lang == "ruby"):
            e = stmtEnd(st, p + 1, True)
            if e > p + 1:
                addBind(st, t.v, "push" if op.v == "<<" else "aug", e, 0, END, "", p + 1, e, -1)


def calleeStart(st, open_):
    """First token of the callee that ends before the bracket at open."""
    i = open_ - 1
    while True:
        st.steps -= 1
        t = tk(st, i)
        if isClose(t):
            o = min(matchOf(st, i), i)
            pv = tk(st, o - 1)
            adj = o > 0 and not tk(st, o).sp
            if adj and ((pv.t == "id" and (pv.v not in CONTROL or pv.v == "import" or tk(st, o - 2).t == "m")) or isClose(pv) or (pv.t == "str" and t.v == "]")) and o < i:
                i = o - 1
                continue
            i = o
        if i > 1 and tk(st, i - 1).t == "m":
            i -= 2
            continue
        return max(i, 0)


CONTROL = frozenset((
    "if", "elif", "elsif", "elseif", "else", "while", "until", "for", "foreach", "switch", "case", "match", "catch", "with", "return", "and", "or", "not",
    "in", "is", "of", "unless", "when", "except", "def", "function", "fn", "sub", "class", "lambda", "await", "async", "yield", "new", "typeof",
    "void", "delete", "throw", "raise", "do", "then", "end", "begin", "rescue", "my", "our", "local", "const", "let", "var", "global", "nonlocal",
    "import", "from", "as", "pass", "break", "continue", "use", "package", "module", "try", "finally", "instanceof", "assert", "del", "static", "public", "private",
))


# ------------------------------------------------------------------ #
# Branches                                                           #
# ------------------------------------------------------------------ #

NULL_NAMES = frozenset(("false", "False", "None", "null", "nil", "undefined", "FALSE", "$false", "$null"))
MAX_VALUES = 8
MAX_LINKS = 200
MAX_NEST = 40
# Stands for "one of more values than are followed".
MANY = -2


def newChain(st, full, soft):
    """The arms of one if, try or switch. full: one of the arms always runs."""
    st.chains.append(Chain(full, soft))
    return len(st.chains) - 1


def addArm(st, chain, idx, a, b):
    c = st.chains[chain]
    if idx >= c.arms:
        c.arms = idx + 1
    if b > a:
        st.regions.append(Region(a, b, chain, idx))


def startsLine(st, i):
    pv = tk(st, i - 1)
    return i == 0 or pv.t == "nl" or pv.t == "eof" or (pv.t == "p" and (pv.v == ";" or pv.v == "{" or pv.v == "}"))


def modifier(st, i):
    """x = 1 if y"""
    a = i
    while a > 0 and st.steps > 0 and not startsLine(st, a) and not isOpen(tk(st, a - 1)):
        st.steps -= 1
        a = min(matchOf(st, a - 1), a - 1) if isClose(tk(st, a - 1)) else a - 1
    addArm(st, newChain(st, False, False), 0, a, i)


def pythonArms(st, i, seen):
    t = tk(st, i)
    if i in seen or (t.v != "if" and t.v != "try" and t.v != "case") or isP(st, i + 1, "=") or not (i == 0 or tk(st, i - 1).t == "nl"):
        return
    chain = newChain(st, False, t.v == "try")
    own = 0 if i == 0 else tk(st, i - 1).n
    k = i
    idx = 0
    arms = 0
    while True:
        w = tk(st, k).v
        wild = w == "case" and isId(st, k + 1, "_") and isP(st, k + 2, ":")
        if w == "finally":
            break
        if arms > 0 and not (w == "else" and t.v == "try"):
            idx += 1
        if w == "else" or w == "except" or wild:
            st.chains[chain].full = (w == "except" or st.chains[chain].full) if t.v == "try" else True
        e = pyBlockEnd(st, k)
        addArm(st, chain, 0 if w == "else" and t.v == "try" else idx, k, e)
        arms += 1
        seen.add(k)
        k = skipNl(st, e)
        if k == e or tk(st, k - 1).n != own or tk(st, k).t != "id":
            break
        n = tk(st, k).v
        if t.v == "if":
            if n != "elif" and n != "else":
                break
        elif t.v == "case":
            if n != "case":
                break
        elif n != "except" and n != "else" and n != "finally":
            break


NESTED_BODY = frozenset(("if", "for", "foreach", "while", "switch", "try", "do", "with"))


def braceArms(st, i, seen):
    t = tk(st, i)
    if t.v != "if" and t.v != "unless" and t.v != "try" and t.v != "switch":
        return
    if i in seen or tk(st, i - 1).t == "m":
        return
    if t.v == "switch":
        if not isP(st, i + 1, "("):
            return
        open_ = skipNl(st, matchOf(st, i + 1) + 1)
        if not isP(st, open_, "{"):
            return
        close = matchOf(st, open_)
        chain = newChain(st, False, True)
        idx = -1
        from_ = 0
        k = open_ + 1
        while k < close:
            u = tk(st, k)
            if (u.t == "p" and u.v == "{") if st.lang == "powershell" else (u.t == "id" and (u.v == "case" or u.v == "default")):
                if idx >= 0 and st.lang != "powershell":
                    addArm(st, chain, idx, from_, k)
                idx += 1
                from_ = k
                if st.lang == "powershell":
                    addArm(st, chain, idx, k, matchOf(st, k))
                if u.v == "default" or isId(st, k - 1, "default"):
                    st.chains[chain].full = True
            k = max(matchOf(st, k), k) + 1 if isOpen(u) else k + 1
        if idx >= 0 and st.lang != "powershell":
            addArm(st, chain, idx, from_, close)
        return
    if st.lang == "perl" and t.v != "try" and not (isP(st, i + 1, "(") and isP(st, matchOf(st, i + 1) + 1, "{")):
        modifier(st, i)
        return
    chain = newChain(st, False, t.v == "try")
    k = i
    idx = 0
    while True:
        w = tk(st, k).v
        seen.add(k)
        p = skipNl(st, k + 1)
        if isP(st, p, "("):
            p = skipNl(st, matchOf(st, p) + 1)
        end = p
        if isP(st, p, "{"):
            end = matchOf(st, p)
        elif st.lang == "perl" or st.lang == "powershell" or t.v == "try" or (tk(st, p).t == "id" and tk(st, p).v in NESTED_BODY):
            return
        else:
            end = stmtEnd(st, p, False)
        addArm(st, chain, idx, k, end)
        if w == "else" or w == "catch":
            st.chains[chain].full = True
        if w == "else":
            return
        idx += 1
        if isClose(tk(st, end)) and isP(st, p, "{"):
            k = skipNl(st, end + 1)
        else:
            k = skipNl(st, end + 1 if isP(st, end, ";") else end)
        n = tk(st, k)
        if n.t != "id":
            return
        if t.v == "try":
            if n.v != "catch":
                return
        elif n.v == "else" and isId(st, k + 1, "if"):
            k += 1
        elif n.v != "else" and n.v != "elseif" and n.v != "elsif":
            return


class RubyBlock:
    __slots__ = ("kind", "chain", "idx", "from_")

    def __init__(self, kind, chain, idx, from_):
        # if, case, begin or other
        self.kind = kind
        self.chain = chain
        self.idx = idx
        self.from_ = from_


RUBY_LEAD = frozenset(("=", "(", "[", "||=", "|", ",", "=>", "+", "<<"))


def rubyArms(st):
    stack = []
    loopLine = False
    for i in range(len(st.toks)):
        t = tk(st, i)
        if t.t == "nl" or (t.t == "p" and t.v == ";"):
            loopLine = False
        pv = tk(st, i - 1)
        if t.t != "id" or pv.t == "m" or isP(st, i + 1, ":"):
            continue
        lead = (
            (startsLine(st, i) and pv.v != "}") or (pv.t == "p" and pv.v in RUBY_LEAD)
            or (pv.t == "id" and (pv.v == "then" or pv.v == "else" or pv.v == "do" or pv.v == "begin"))
        )
        top = stack[-1] if stack else None
        w = t.v
        if w == "if" or w == "unless":
            if lead:
                stack.append(RubyBlock("if", newChain(st, False, False), 0, i))
            else:
                modifier(st, i)
        elif w == "while" or w == "until" or w == "for":
            if lead:
                stack.append(RubyBlock("other", -1, 0, i))
                loopLine = True
        elif w == "def" or w == "class" or w == "module":
            stack.append(RubyBlock("other", -1, 0, i))
        elif w == "do":
            if not loopLine:
                stack.append(RubyBlock("other", -1, 0, i))
            loopLine = False
        elif w == "case":
            stack.append(RubyBlock("case", newChain(st, False, False), -1, -1))
        elif w == "begin":
            stack.append(RubyBlock("begin", newChain(st, False, True), 0, i))
        elif top is None:
            continue
        elif w == "end":
            if top.chain >= 0 and top.from_ >= 0:
                addArm(st, top.chain, top.idx, top.from_, i)
            stack.pop()
        elif top.chain >= 0 and (w == "elsif" or w == "else" or w == "when" or ((w == "rescue" or w == "ensure") and startsLine(st, i))):
            if top.from_ >= 0:
                addArm(st, top.chain, top.idx, top.from_, i)
            top.from_ = -1 if w == "ensure" else i
            if w == "else" and top.kind == "begin":
                top.idx = 0
            else:
                top.idx = max(top.idx + 1, st.chains[top.chain].arms if w == "rescue" else 0)
            if w == "rescue" or (w == "else" and top.kind != "begin"):
                st.chains[top.chain].full = True


def collectBranches(st):
    """Find the arms of every if, try and switch and note the innermost one of each token."""
    seen = set()
    if st.lang == "ruby":
        rubyArms(st)
    else:
        arms = pythonArms if st.lang == "python" else braceArms
        for i, t in enumerate(st.toks):
            if t.t == "id":
                arms(st, i, seen)
    if len(st.regions) == 0:
        return
    # a try without a handler has one arm that always runs
    list_ = [r for r in st.regions if not (st.chains[r.chain].arms < 2 and st.chains[r.chain].soft)]
    list_.sort(key=lambda r: (r.a, -r.b, r.chain))
    stack = []  # port: tuples (node, b)
    next_ = 0
    for i in range(len(st.toks)):
        while stack and stack[-1][1] <= i:
            stack.pop()
        while next_ < len(list_) and list_[next_].a <= i:
            r = list_[next_]
            next_ += 1
            if len(stack) >= MAX_NEST or r.b <= i:
                continue
            node = len(st.nodes)
            st.nodes.append(BranchNode(stack[-1][0] if stack else -1, r.chain, r.idx))
            st.chains[r.chain].nodes.append(node)
            stack.append((node, min(stack[-1][1], r.b) if stack else r.b))
        st.branch.append(stack[-1][0] if stack else -1)


def armOf(st, i):
    """The arm that holds token i, or -1."""
    return st.branch[i] if 0 <= i < len(st.branch) else -1


def covers(st, covered, node):
    n = node
    while n >= 0:
        if n in covered:
            return True
        n = st.nodes[n].up
    return False


def cover(st, covered, node, around):
    """Note an assignment in an arm. True when no earlier assignment can be seen past it."""
    n = node
    while n >= 0:
        if n in around:
            return True
        covered.add(n)
        c = st.chains[st.nodes[n].chain]
        if not c.full:
            return False
        done = set()
        for k in c.nodes:
            if k in covered:
                done.add(st.nodes[k].idx)
            elif not c.soft:
                return False
        if len(done) < c.arms:
            return False
        n = st.nodes[n].up
    return True


def isNull(st, b):
    return b.kind == "val" and b.b == b.a + 1 and tk(st, b.a).t == "id" and tk(st, b.a).v in NULL_NAMES


def upTo(st, list_, pos):
    """Position of the last binding in list at or before pos, plus one."""
    lo = 0
    hi = len(list_)
    while lo < hi:
        mid = (lo + hi) // 2
        if st.binds[list_[mid]].pos <= pos:
            lo = mid + 1
        else:
            hi = mid
    return lo


def reaching(st, name, pos, arm):
    """Bindings whose value a name can have at pos inside arm: the latest one, and the earlier ones
    it does not hide because it sits in an arm that may not have run."""
    list_ = st.byName.get(name)
    if list_ is None:
        return []
    out = []
    nothing = -1
    around = None
    chains = set()
    covered = set()
    top = upTo(st, list_, pos)
    for i in range(top - 1, -1, -1):
        if top - i > MAX_LINKS:
            out.append(MANY)
            break
        st.steps -= 1
        k = list_[i]
        b = st.binds[k]
        if pos < b.from_ or pos >= b.to:
            continue
        node = armOf(st, b.a if b.kind == "val" or b.kind == "aug" or b.kind == "push" or b.kind == "key" else b.pos)
        if node >= 0 and node != arm:
            if around is None:
                around = set()
                n = arm
                while n >= 0:
                    around.add(n)
                    chains.add(st.nodes[n].chain)
                    n = st.nodes[n].up
            if covers(st, covered, node) or otherArm(st, node, around, chains):
                continue
        if isNull(st, b):
            nothing = k if nothing < 0 else nothing
        elif len(out) == MAX_VALUES:
            out.append(MANY)
            break
        else:
            out.append(k)
        if node < 0 or node == arm or cover(st, covered, node, around):
            break
    return [nothing] if len(out) == 0 and nothing >= 0 else out


def otherArm(st, node, around, chains):
    """The arm node and an arm in around belong to the same if, and only one of them runs."""
    n = node
    while n >= 0 and n not in around:
        c = st.nodes[n].chain
        if c in chains and not st.chains[c].soft:
            return True
        n = st.nodes[n].up
    return False


def choose(st, list_):
    """The binding of the current choice. More than one is a choice, like the items of a loop."""
    n = len(list_)
    if n < 2:
        return -1 if n == 0 else list_[0]
    key = -(list_[0] * 16 + n) - 1
    touch(st, key, n)
    return list_[min(st.pick.get(key) or 0, n - 1)]


# ------------------------------------------------------------------ #
# Expression reader                                                  #
# ------------------------------------------------------------------ #

COMPARE = frozenset(("==", "!=", "===", "!==", "<", ">", "<=", ">=", "=~", "!~", "<=>", "in", "is", "instanceof", "eq", "ne", "lt", "gt"))
LEAD_WORDS = frozenset(("await", "new", "return", "yield", "typeof", "void", "my", "our", "local", "const", "let", "var", "not", "async", "raise", "throw"))
LEAD_PUNCT = frozenset(("*", "**", "...", "&", "\\", "-", "+", "!", "@", "~", "<", "%", "$", "/"))


def _get(list_, k):
    """port: list[k], None outside the list (no negative wrap)."""
    return list_[k] if 0 <= k < len(list_) else None


def evalList(st, a, b):
    """Items of an argument or list range. Spread elements are expanded."""
    out = []
    for ra, rb in splitRange(st, a, b):
        if st.budget < 0:
            st.volatile += 1
            out.append(unknown("VALUE"))
            break
        t = tk(st, ra)
        v = evalRange(st, ra, rb)
        spread = t.t == "p" and (t.v == "*" or t.v == "...")
        words = t.t == "str" and t.n == 2
        if v.items is not None and not v.lit and v.keys is None and (spread or words or (st.lang == "perl" and not isP(st, ra, "["))):
            out.extend(v.items)
        else:
            out.append(v)
    return out


_IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*", re.ASCII)


def holeName(st, a, b):
    for i in range(b - 1, a - 1, -1):
        t = tk(st, i)
        if t.t == "id" and t.v not in CONTROL:
            return t.v
        if t.t == "str" and _IDENT_RE.fullmatch(plain(t)):
            return plain(t)
    return "VALUE"


def evalRange(st, from_, to):
    a = from_
    b = to
    st.budget -= 1
    st.work -= 1
    st.steps -= 5
    if st.budget < 0 or st.depth > 40 or st.steps < 0:
        st.volatile += 1
        st.cuts += 1
        return unknown("VALUE")
    key = from_ * (len(st.toks) + 1) + to
    old = (st.memo.get(key) or st.near.get(key)) if len(st.over) == 0 else None
    if old is not None:
        return copyVal(old)
    mark = st.volatile
    cuts = st.cuts
    while a < b:
        t = tk(st, a)
        if (
            t.t == "nl" or (t.t == "id" and t.v in LEAD_WORDS and tk(st, a + 1).t != "m" and a + 1 < b)
            or (t.t == "p" and t.v in LEAD_PUNCT)
        ):
            a += 1
        else:
            break
    while b > a and (tk(st, b - 1).t == "nl" or isP(st, b - 1, ";") or isP(st, b - 1, ",")):
        b -= 1
    if a >= b:
        return Val("", False, True)
    st.depth += 1
    v = evalInner(st, a, b)
    st.depth -= 1
    if v.hole == "VALUE" and not v.lit:
        v.hole = unknown(holeName(st, a, b)).hole
    if len(st.over) == 0 and st.cuts == cuts:
        (st.memo if st.volatile == mark else st.near)[key] = copyVal(v)
    return v


_FUNC_WORDS = frozenset(("lambda", "function", "fn", "sub", "proc"))


def evalInner(st, a, b):
    lang = st.lang
    if lang == "perl" and b == a + 2 and a > 0 and isP(st, a - 1, "<") and isP(st, a + 1, ">"):
        return perlHandle(st, a - 1)
    t0 = tk(st, a)
    if t0.t == "id" and t0.v in _FUNC_WORDS and b > a + 1:
        return unknown("VALUE")
    if t0.t == "p" and t0.v == "->" and lang == "ruby":
        return unknown("VALUE")
    plus = []
    quest = -1
    colon = -1
    orAt = -1
    cmp = -1
    pyIf = -1
    pyElse = -1
    mod = -1
    div = -1
    mul = -1
    forAt = -1
    comma = -1
    i = a
    while i < b:
        st.steps -= 1
        t = tk(st, i)
        if t.t == "p" and i > a:
            tv = t.v
            if tv == "=>" and lang == "node":
                return unknown("VALUE")
            if tv == "+" or (tv == "." and (lang == "php" or lang == "perl")):
                plus.append(i)
            elif tv == "?" and quest < 0 and lang != "python":
                quest = i
            elif tv == ":" and quest >= 0 and colon < 0:
                colon = i
            elif tv == "||" or tv == "??" or (tv == "//" and lang == "perl") or tv == "?:":
                orAt = i if orAt < 0 else orAt
            elif tv == "&&":
                orAt = i if orAt < 0 else orAt
            elif tv in COMPARE:
                cmp = i
            elif tv == "%" and mod < 0:
                mod = i
            elif tv == "/" and div < 0:
                div = i
            elif tv == "*" and mul < 0:
                mul = i
            elif tv == "," and comma < 0:
                comma = i
        elif t.t == "id" and i > a and tk(st, i - 1).t != "m":
            if lang == "python":
                if t.v == "if" and pyIf < 0:
                    pyIf = i
                elif t.v == "else" and pyElse < 0:
                    pyElse = i
                elif t.v == "for" and forAt < 0:
                    forAt = i
            if t.v == "or" or t.v == "and":
                orAt = i if orAt < 0 else orAt
            elif t.v in COMPARE:
                cmp = i
        i = max(matchOf(st, i), i) + 1 if isOpen(t) else i + 1
    if comma >= 0:
        return listOf(evalList(st, a, b))
    if forAt >= 0 and lang == "python":
        return comprehension(st, a, forAt, b)
    if pyIf >= 0 and pyElse > pyIf:
        x = evalRange(st, a, pyIf)
        return eitherOf(x, evalRange(st, pyElse + 1, b))
    if quest >= 0 and colon > quest:
        x = evalRange(st, quest + 1, colon)
        return eitherOf(x, evalRange(st, colon + 1, b))
    if orAt >= 0:
        x = evalRange(st, a, orAt)
        return eitherOf(x, evalRange(st, orAt + 1, b))
    if cmp >= 0:
        return unknown("VALUE")
    if len(plus) > 0:
        v = None
        from_ = a
        for p in plus + [b]:
            if p > from_:
                x = evalRange(st, from_, p)
                v = x if v is None else concat(v, x)
            from_ = p + 1
        if v is not None:
            v.path = ""
            v.file = ""
            v.num = False
            return v
    if mod >= 0 and (lang == "python" or lang == "ruby"):
        l = evalRange(st, a, mod)
        r = evalRange(st, mod + 1, b)
        if l.lit:
            return formatPercent(l, r.items if r.items is not None and not r.lit else [r])
        return unknown("VALUE")
    if div >= 0:
        l = evalRange(st, a, div)
        if l.path.startswith("pathlib."):
            pieces = [l]
            from_ = div + 1
            i = div + 1
            while i <= b:
                if i == b or isP(st, i, "/"):
                    pieces.append(evalRange(st, from_, i))
                    from_ = i + 1
                i = max(matchOf(st, i), i) + 1 if isOpen(tk(st, i)) else i + 1
            v = joinPath(pieces, True)
            v.path = "pathlib.Path()"
            return v
        return unknown("VALUE")
    if mul >= 0:
        l = evalRange(st, a, mul)
        l.dyn = True
        return l
    return evalPostfix(st, a, b)


def eitherOf(x, y):
    """One of two values, chosen at run time: the first readable one, marked dynamic."""
    v = copyVal(
        x if x.lit or (not x.dyn and x.path != "") or x.items is not None
        else y if y.lit or y.items is not None else x
    )
    v.dyn = True
    taint(v, x)
    taint(v, y)
    return v


def comprehension(st, a, forAt, b):
    inAt = forAt + 1
    while inAt < b and not isId(st, inAt, "in"):
        inAt += 1
    e = inAt + 1
    while e < b and not isId(st, e, "if") and not isId(st, e, "for"):
        e = max(matchOf(st, e), e) + 1 if isOpen(tk(st, e)) else e + 1
    it = evalRange(st, inAt + 1, e)
    names = targetNames(st, forAt + 1, inAt)
    if it.items is not None and not it.lit and len(names) == 1:
        out = []
        for x in it.items:
            if st.budget < 0:
                break
            st.over.append((names[0], x))
            out.append(evalRange(st, a, forAt))
            st.over.pop()
        return listOf(out)
    v = evalRange(st, a, forAt)
    v.dyn = True
    return listOf([v])


_PERCENT_RE = re.compile(r"%(?:\([A-Za-z0-9_]+\))?[-+0-9]*(?:\.[0-9]+)?([sdrixfu%])", re.ASCII)


def formatPercent(f, args):
    parts = []
    rest = f.s
    k = 0
    while True:
        m = _PERCENT_RE.search(rest)
        if not m:
            break
        parts.append(lit(rest[:m.start()]))
        if m.group(1) == "%":
            parts.append(lit("%"))
        else:
            parts.append(_get(args, k) or unknown("VALUE"))
            k += 1
        rest = rest[m.end():]
    parts.append(lit(rest))
    return taint(concatAll(parts, ""), f)


_BRACES_RE = re.compile(r"\{([A-Za-z0-9_]*)[^{}]*\}", re.ASCII)


def formatBraces(st, f, args):
    pos = posVals(st, args)
    parts = []
    rest = f.s
    k = 0
    while True:
        m = _BRACES_RE.search(rest)
        if not m:
            break
        parts.append(lit(rest[:m.start()]))
        name = m.group(1)
        if name == "":
            parts.append(_get(pos, k) or unknown("VALUE"))
            k += 1
        elif _DIGITS_RE.fullmatch(name):
            parts.append(_get(pos, _parseInt(name)) or unknown("VALUE"))
        else:
            parts.append(kw(st, args, name) or unknown(name))
        rest = rest[m.end():]
    parts.append(lit(rest))
    return taint(concatAll(parts, ""), f)


def posVals(st, args):
    """Positional arguments. Named ones are left out, spread ones expanded."""
    out = []
    for g in args:
        if g.name == "":
            out.extend(evalList(st, g.a, g.b))
    return out


def objGet(v, key):
    if v is None or v.keys is None or v.items is None:
        return None
    for k in range(len(v.keys) - 1, -1, -1):
        if v.keys[k] == key:
            return v.items[k]
    return None


def kw(st, args, name):
    """Named argument, or a key of an options object among the arguments."""
    for g in args:
        if g.name == name:
            return evalRange(st, g.a, g.b)
    for g in args:
        if g.name != "":
            continue
        t = tk(st, g.a)
        if isP(st, g.a, "{") or (t.t == "id" and g.b == g.a + 1) or t.v == "array" or (st.lang == "php" and t.v == "["):
            x = objGet(evalRange(st, g.a, g.b), name)
            if x is not None:
                return x
    return None


def truthy(v):
    return v is not None and (v.path == "true" or v.path == "True" or numOf(v) > 0)


_WORD_SPLIT_RE = re.compile(r"[ \t\n]+", re.ASCII)


def strVal(st, t):
    if t.n == 2:
        return listOf([lit(w) for w in _WORD_SPLIT_RE.split(plain(t)) if w != ""])
    parts = t.parts or []
    if len(parts) == 0:
        return lit("")
    v = None
    for p in parts:
        x = evalRange(st, p.a, p.b) if p.hole else lit(p.v)
        if p.hole and x.items is not None and not x.lit:
            x.items = None
        v = x if v is None else concat(v, x)
    r = copyVal(v)
    r.path = ""
    r.num = False
    if len(parts) > 1:
        r.file = ""
    if t.n == 3:
        r.bytes = True
    return r


def objVal(st, open_):
    keys = []
    items = []
    for ra, rb in splitRange(st, open_ + 1, matchOf(st, open_)):
        if st.budget < 0:
            st.volatile += 1
            break
        a = skipNl(st, ra)
        t = tk(st, a)
        sep = tk(st, a + 1)
        if t.t == "p" and (t.v == "..." or t.v == "**"):
            x = evalRange(st, a + 1, rb)
            if x.keys is not None and x.items is not None:
                keys.extend(x.keys)
                items.extend(x.items)
            else:
                keys.append("...")
                items.append(x)
            continue
        if t.t != "id" and t.t != "str" and t.t != "num":
            continue
        keys.append(plain(t) if t.t == "str" else t.v)
        if sep.t == "p" and (sep.v == ":" or sep.v == "=>"):
            items.append(evalRange(st, a + 2, rb))
        else:
            items.append(evalRange(st, a, rb))
    v = listOf(items)
    v.keys = keys
    return v


_TRUE_NAMES = frozenset(("true", "True", "TRUE", "$true"))


def nameVal(st, name, pos):
    """Value of a name at a position."""
    for i in range(len(st.over) - 1, -1, -1):
        o = st.over[i]
        if o[0] == name:
            return copyVal(o[1])
    at = findBind(st, name, pos)
    if at == MANY:
        v = unknown(name)
        v.path = name
        return v
    if at >= 0:
        v = keptOnly(st, at, name, pos, bindVal(st, at))
        if v.path == "null":
            return unknown(name)  # a placeholder, set for real somewhere else
        v.hole = v.hole if v.lit else unknown(name).hole
        if v.path == "" and not v.lit and v.items is None:
            v.path = name
        return v
    if name == "__dirname" or name == "__DIR__":
        return lit(".")
    if name == "__file__" or name == "__filename" or name == "__FILE__":
        return lit("./script")
    if name in _TRUE_NAMES:
        v = Val("true", False, False)
        v.path = "true"
        return v
    if name in NULL_NAMES:
        v = Val("", False, False)
        v.path = "null"
        return v
    if name == "PHP_EOL":
        return lit("\n")
    if name == "DIRECTORY_SEPARATOR":
        return lit("/")
    if name == "$PROGRAM_NAME" or name == "PHP_BINARY":
        return lit(st.lang)
    for m in st.stars:
        if opOf(st.lang, m + "." + name) is not None and name not in st.funcs:
            v = unknown(name)
            v.path = m + "." + name
            return v
    v = unknown(name)
    v.path = normPath(st.lang, name)
    v.data = isEnvPath(st.lang, v.path)
    if name not in st.funcs and name in BARE and (st.lang == "python" or st.lang == "node"):
        v.path = BARE[name]
    if name in st.funcs:
        v.path = "local " + name
    return v


def armHolds(st, from_, pos):
    """The arm that the if at token `from_` opens holds token pos."""
    return any(r.a == from_ and from_ < pos < r.b for r in st.regions)


_MEMBER_NAMES = frozenset(("include", "include?", "includes", "has", "member", "member?"))


def keptOnly(st, at, name, pos, v):
    """for f in os.listdir('.'): if f in ['dist', 'tmp']: rmtree(f)

    The name of any entry of the folder, unless a test before it only lets the names of a written list through.
    """
    b = st.binds[at]
    if b.kind != "elem" or not v.lit or (v.s != "*" and v.s != "./*"):
        return v
    from_ = max(b.b, pos - MOST_TOKENS)
    st.steps -= pos - from_
    for k in range(from_, pos + 40):
        if not isId(st, k, name):
            continue
        a = -1
        to = -1
        ok = False
        if st.lang == "python":
            negated = isId(st, k + 1, "not")
            a = k + 3 if negated else k + 2
            if k >= pos or not isId(st, a - 1, "in") or not (isId(st, k - 1, "if") or isId(st, k - 1, "elif")):
                continue
            to = matchOf(st, a) + 1 if isOpen(tk(st, a)) else a + 1
            if not isP(st, to, ":") and (negated or not isId(st, to, "and")):
                continue
            ok = isId(st, skipNl(st, to + 1), "continue") and skipNl(st, to + 1) < pos if negated else armHolds(st, k - 1, pos)
        else:
            # drop.include?(f), drop.includes(f)
            if not isP(st, k - 1, "(") or not isP(st, k + 1, ")") or tk(st, k - 2).v not in _MEMBER_NAMES or tk(st, k - 3).t != "m":
                continue
            to = k - 3
            a = matchOf(st, to - 1) if isClose(tk(st, to - 1)) else to - 1
            if st.lang == "ruby":
                lead = tk(st, a - 1).v
                if k < pos:
                    ok = (lead == "unless" and isId(st, a - 2, "next")) or (
                        lead == "if" and (tk(st, k + 2).t == "nl" or isP(st, k + 2, "&&") or isId(st, k + 2, "then")) and armHolds(st, a - 1, pos))
                elif lead == "if":
                    ok = not any(tk(st, i).t == "nl" or isP(st, i, ";") for i in range(pos, a))
            elif st.lang == "node" and k < pos:
                negated = isP(st, a - 1, "!")
                open_ = a - 2 if negated else a - 1
                if not isP(st, open_, "(") or not isId(st, open_ - 1, "if") or not (isP(st, k + 2, ")") or (not negated and isP(st, k + 2, "&&"))):
                    continue
                body = skipNl(st, k + 3)
                word = skipNl(st, body + 1) if isP(st, body, "{") else body
                ok = word < pos and (isId(st, word, "continue") or isId(st, word, "return")) if negated else armHolds(st, open_ - 1, pos)
        if not ok:
            continue
        list_ = evalRange(st, a, to)
        names = list_.items if list_.items is not None and not list_.lit and list_.keys is None else []
        if len(names) == 0 or len(names) > 64 or not all(x.lit and not x.dyn and x.items is None and "*" not in x.s for x in names):
            continue
        if len(names) > 1:
            touch(st, at, len(names))
        return copyVal(names[min(st.pick.get(at) or 0, len(names) - 1)])
    return v


def partOfList(st, v, a, open_, close):
    """sorted(glob(p))[:-3]: a part of a listing. Not name[:-3], which cuts the name of one file."""
    if not isListing(v):
        return False
    found = False
    k = open_ + 1
    while k < close:
        if isP(st, k, ":") if st.lang == "python" else st.lang == "ruby" and (isP(st, k, "..") or isP(st, k, "...")):
            found = True
        k = max(matchOf(st, k), k) + 1 if isOpen(tk(st, k)) else k + 1
    if not found:
        return False
    for k in range(a, open_):
        t = tk(st, k)
        st.steps -= 1
        if t.t == "id" and any(st.binds[n].kind == "elem" or st.binds[n].kind == "param" for n in st.byName.get(t.v, ())):
            return False
    return True


_PERL_MODE_RE = re.compile(r"^[ \t]*<?[ \t]*", re.ASCII)
_PERL_NOT_READ_RE = re.compile(r"^[>|+]|[|]\Z", re.ASCII)


def perlHandle(st, at):
    """Perl: <$f> is the content of the file that open($f, '<', path) gave it."""
    v = unknown("line")
    v.path = "<>"
    st.steps -= at
    for i in range(at - 1, -1, -1):
        if not isId(st, i, "open"):
            continue
        args = argsIn(st, i + 2, matchOf(st, i + 1)) if isP(st, i + 1, "(") else argsIn(st, i + 1, stmtEnd(st, i + 1, False))
        if len(args) < 2 or not isId(st, args[0].b - 1, tk(st, at + 1).v):
            continue
        from_ = evalRange(st, args[-1].a, args[-1].b)
        path = _PERL_MODE_RE.sub("", from_.s, count=1)
        if from_.lit and not from_.dyn and path != "" and not _PERL_NOT_READ_RE.search(path):
            v.file = path
            v.data = True
        return v
    return v


def bindVal(st, at):
    b = st.binds[at]
    if b.kind == "path":
        c = constVal(st.lang, normPath(st.lang, b.path))
        if c is not None:
            return c
        v = unknown(b.name)
        v.path = normPath(st.lang, b.path)
        v.data = isEnvPath(st.lang, v.path)
        return v
    if b.kind == "val":
        return copyVal(evalRange(st, b.a, b.b))
    if b.kind == "key":
        return member(st, evalRange(st, b.a, b.b), b.path, b.a)
    if b.kind == "aug" or b.kind == "push":
        prev = unknown(b.name)
        if st.links < MAX_LINKS:
            k = choose(st, reaching(st, b.name, b.pos - 1, armOf(st, b.a)))
            st.links += 1
            if k >= 0:
                prev = bindVal(st, k)
            st.links -= 1
        else:
            st.volatile += 1
            st.cuts += 1
        isCall = isP(st, b.a, "(") and matchOf(st, b.a) == b.b
        if b.kind == "aug":
            return concat(prev, evalRange(st, b.a, b.b))
        added = evalList(st, b.a + 1, b.b) if isCall else [evalRange(st, b.a, b.b)]
        if prev.lit and not isCall and len(added) > 0:
            return concat(prev, added[0])
        if prev.items is None or b.path == "concat":
            return prev
        flat = []
        for x in added:
            if b.path == "extend" and x.items is not None and not x.lit:
                flat.extend(x.items)
            else:
                flat.append(x)
        return listOf(prev.items + flat)
    if b.kind == "elem":
        it = evalRange(st, b.a, b.b)
        if it.items is not None and not it.lit and it.keys is None and len(it.items) > 0:
            n = len(it.items)
            if n > 1:
                touch(st, at, n)
            v = it.items[min(st.pick.get(at) or 0, n - 1)]
            if b.idx >= 0 and v.items is not None:
                v = _get(v.items, b.idx) or unknown(b.name)
            return taint(copyVal(v), it)
        if it.lit and it.items is None and st.lang == "perl":
            return copyVal(it)
        return taint(unknown(b.name), it)
    # parameter: values at the call sites
    sites = st.sites.get(b.path) or []
    if len(sites) == 0:
        return unknown(b.name)
    n = len(sites)
    if n > 1:
        touch(st, at, n)
    open_ = sites[min(st.pick.get(at) or 0, n - 1)]
    args = argsIn(st, open_ + 1, matchOf(st, open_))
    for g in args:
        if g.name == b.name:
            return copyVal(evalRange(st, g.a, g.b))
    g = _get([x for x in args if x.name == ""], b.idx)
    return copyVal(evalRange(st, g.a, g.b)) if g is not None else unknown(b.name)


def touch(st, at, n):
    st.volatile += 1
    if at not in st.pick:
        st.touched[at] = n


def constVal(lang, p):
    """Constants of the standard libraries."""
    if p == "os.sep" or p == "path.sep" or p == "os.path.sep":
        return lit("/")
    if p == "os.curdir" or p == "import.meta.dirname" or p == "import.meta.dir":
        return lit(".")
    if p == "import.meta.filename" or p == "import.meta.path":
        return lit("./script")
    if p == "os.devnull" or p == "File.NULL":
        return lit("/dev/null")
    if p == "sys.executable":
        return lit("python3")
    if p == "process.execPath" or p == "process.argv0":
        return lit("node")
    if p == "RbConfig.ruby":
        return lit("ruby")
    if lang == "powershell" and (p == "$env:userprofile" or p == "$env:home"):
        return lit("~")
    if lang == "powershell" and (p == "$home" or p == "$pwd" or p == "$pwd.path"):
        return lit("~" if p == "$home" else ".")
    if lang == "powershell" and (p == "$env:temp" or p == "$env:tmp"):
        return lit("/tmp")
    return None


_CONTENT_NAMES = frozenset(("text", "content", "body", "data", "stdout", "value", "buffer"))


def member(st, v, name, pos):
    """v.name, v['name'] or v->name."""
    got = objGet(v, name)
    if got is not None:
        return copyVal(got)
    if v.items is not None and not v.lit and _DIGITS_RE.fullmatch(name):
        x = _get(v.items, _parseInt(name))
        return copyVal(x) if x is not None else taint(unknown("VALUE"), v)
    if isEnvPath(st.lang, v.path):
        e = envValue(name)
        e.path = ""
        return e
    base = v.path
    if base == "globals()" or base == "vars()" or base == "locals()" or base == "sys.modules":
        return nameVal(st, name, pos)
    if base.startswith("pathlib.Path") and v.lit:
        if name == "parent" or name == "name" or name == "stem":
            r = copyVal(v)
            r.s = dirName(v.s) if name == "parent" else baseName(v.s)
            return r
    # for f in os.scandir(d), for f in dbutils.fs.ls(d): f.path
    if st.lang == "python" and name == "path" and base == "" and isListed(v):
        return copyVal(v)
    path = normPath(st.lang, "." + name if base == "" else base + "." + name)
    c = constVal(st.lang, path)
    if c is not None:
        return c
    r = taint(unknown(name), v)
    r.path = path
    r.call = v.call
    if isEnvPath(st.lang, path):
        r.data = True
    if name in _CONTENT_NAMES:
        r.file = v.file
    if name == "length" or name == "size" or name == "status_code" or name == "returncode":
        r.data = False
    return r


def argStart(st, i):
    t = tk(st, i)
    if not t.sp:
        return st.lang == "perl" and (t.t == "str" or (t.t == "id" and t.v[:1] == "$"))  # open$f,"<",$p
    if t.t == "str" or t.t == "num" or t.t == "cmd":
        return True
    if t.t == "id":
        return t.v not in CONTROL or t.v == "my" or t.v == "new"
    if t.t != "p":
        return False
    adj = not tk(st, i + 1).sp
    if st.lang == "powershell":
        return t.v == "("
    if t.v == "[" or t.v == "->":
        return st.lang == "ruby"
    return (t.v == "*" or t.v == "&" or t.v == "\\") and adj and st.lang == "ruby"


def parenless(lang):
    return lang == "ruby" or lang == "perl" or lang == "powershell"


_CMD_DATA_RE = re.compile(r"(?:^|[ |;])(?:cat|env|printenv|base64)(?: |\Z)", re.ASCII)
_CMD_NET_RE = re.compile(r"(?:^|[ |;])(?:curl|wget) ", re.ASCII)
_LOWER_START_RE = re.compile(r"[a-z_]", re.ASCII)


def evalPostfix(st, a, b):
    lang = st.lang
    t = tk(st, a)
    i = a + 1
    if t.t == "str":
        v = strVal(st, t)
        while i < b and tk(st, i).t == "str" and (lang == "python" or lang == "ruby"):
            v = concat(v, strVal(st, tk(st, i)))
            i += 1
    elif t.t == "num":
        v = lit(t.v)
        v.num = True
    elif t.t == "cmd":
        v = unknown("output")
        cmd = strVal(st, t)
        v.path = "output()"
        if _CMD_DATA_RE.search(cmd.s):
            v.data = True
        if _CMD_NET_RE.search(cmd.s):
            v.net = True
    elif isP(st, a, "("):
        close = matchOf(st, a)
        parts = splitRange(st, a + 1, close)
        if lang == "node" and len(parts) > 1:
            v = evalRange(st, parts[-1][0], parts[-1][1])
        elif lang == "perl" and any(isP(st, r[0] + 1, "=>") for r in parts):
            v = objVal(st, a)
        elif len(parts) > 1 or lang == "perl":
            list_ = evalList(st, a + 1, close)
            v = list_[0] if len(list_) == 1 and lang == "perl" else listOf(list_)
        else:
            v = copyVal(evalRange(st, a + 1, close))
        i = close + 1
    elif isP(st, a, "["):
        v = listOf(evalList(st, a + 1, matchOf(st, a)))
        kids = splitRange(st, a + 1, matchOf(st, a))
        if len(kids) == 1 and lang == "python" and v.items is not None and len(v.items) == 1:
            isFor = False
            k = kids[0][0]
            while k < kids[0][1]:
                if isId(st, k, "for"):
                    isFor = True
                k = max(matchOf(st, k), k) + 1 if isOpen(tk(st, k)) else k + 1
            if isFor:
                v = v.items[0]
        if lang == "php":
            o = objVal(st, a)
            if any(isP(st, r[0] + 1, "=>") for r in kids):
                v = o
        i = matchOf(st, a) + 1
    elif isP(st, a, "{"):
        v = objVal(st, a)
        i = matchOf(st, a) + 1
    elif t.t == "id":
        v = nameVal(st, t.v, t.pos)
        if lang == "powershell":
            c = constVal(lang, t.v)
            if c is not None:
                v = c
        if parenless(lang) and i < b and argStart(st, i) and not isP(st, i, "("):
            return callVal(st, v.path, None, argsIn(st, i, b), a)
        if lang == "ruby" and not isP(st, i, "(") and t.v == "gets":
            v.dyn = True
    else:
        return unknown("VALUE")

    # trailers
    guard = 0
    while i < b and guard < 200:
        guard += 1
        st.budget -= 1
        st.work -= 1
        if st.budget < 0 or guard == 200:
            st.volatile += 1
            return taint(unknown("VALUE"), v)
        u = tk(st, i)
        if u.t == "nl":
            i += 1
            continue
        if u.t == "m":
            nm = tk(st, i + 1)
            name = plain(nm) if nm.t == "str" else nm.v
            if isP(st, i + 1, "("):
                v = callVal(st, ".call", v, argsIn(st, i + 2, matchOf(st, i + 1)), i + 1)  # ruby proc.()
                i = matchOf(st, i + 1) + 1
                continue
            cls = v.path
            path = normPath(lang, "." + name if cls == "" else cls + "." + name)
            if (isP(st, i + 2, "(") and not tk(st, i + 2).sp) or (isP(st, i + 2, "(") and lang != "ruby"):
                v = callVal(st, path, v, argsIn(st, i + 3, matchOf(st, i + 2)), i + 2)
                i = matchOf(st, i + 2) + 1
            elif lang == "ruby" and i + 2 < b and argStart(st, i + 2):
                return callVal(st, path, v, argsIn(st, i + 2, b), i + 1)
            elif lang == "node" and tk(st, i + 2).t == "str" and i + 2 < b:
                v = callVal(st, path, v, [Arg("", i + 2, i + 3)], i + 1)
                i += 3
            elif (lang == "ruby" or (lang == "perl" and not tk(st, i + 1).v.startswith("$"))) and _LOWER_START_RE.match(name) and v.keys is None:
                v = callVal(st, path, v, [], i + 1)
                i += 2
            else:
                v = member(st, v, name, u.pos)
                i += 2
            continue
        if isP(st, i, "("):
            path = calleePath(st, v)
            v = callVal(st, path, None, argsIn(st, i + 1, matchOf(st, i)), i)
            i = matchOf(st, i) + 1
            continue
        if isP(st, i, "[") or (isP(st, i, "{") and (lang == "perl" or lang == "ruby" or lang == "php")):
            close = matchOf(st, i)
            if u.v == "{" and lang == "ruby":
                i = close + 1  # block
                continue
            if lang == "python" and isP(st, i + 1, ":") and isP(st, i + 2, ":") and close == i + 5 and isP(st, i + 3, "-"):
                v = recodedVal(v, reverseText(v.s))
            elif lang == "ruby" and v.path == "Dir":
                v = listOf([globVal(x) for x in evalList(st, i + 1, close)])
            else:
                only = lit(tk(st, i + 1).v) if i + 2 == close and tk(st, i + 1).t == "id" and lang == "perl" else evalRange(st, i + 1, close)
                if partOfList(st, v, a, i, close):
                    v = copyVal(v)
                elif lang == "python" and close > i + 2 and isP(st, i + 1, ":"):
                    v = taint(unknown("VALUE"), v)
                elif only.lit and not only.dyn:
                    v = member(st, v, only.s, u.pos)
                else:
                    base = v.path
                    items = v.items
                    v = taint(unknown(only.hole), v)
                    if isEnvPath(lang, base):
                        v.data = False
                    elif items is None and base != "":
                        v.path = base + "[]"
            i = close + 1
            continue
        if u.t == "str" and lang == "node":
            v = callVal(st, v.path, None, [Arg("", i, i + 1)], i)
            i += 1
            continue
        if u.t == "id" and (u.v == "as" or u.v == "satisfies") and lang == "node":
            break
        if u.t == "p" and u.v == "!" and lang == "node":
            i += 1
            continue
        # something this reader does not know follows
        r = copyVal(v)
        r.dyn = True
        return r
    return v


def calleePath(st, v):
    """Name of the function a value stands for. A php string can name a function."""
    if st.lang == "php" and v.lit and not v.dyn:
        return normPath("php", v.s)
    return v.path


def globVal(v):
    r = copyVal(v)
    r.path = ""
    if "**" in r.s:
        r.rec = True
    return r


IDENTITY = frozenset((
    "strip", "trim", "rstrip", "lstrip", "chomp", "to_s", "to_str", "freeze", "as_posix", "valueOf", "dup", "text", "read", "force_encoding",
    "resolve", "absolute", "expanduser", "to_path", "trimEnd", "trimStart", "buffer", "getvalue", "tobytes", "flat", "to_a", "list", "copy", "b", "shellsplit", "expand_path", "html_safe", "dedent", "getpathname", "getrealpath",
))


def encName(v):
    """Encoding name given to a decoder, normalised."""
    return lowerAscii(v.s).replace("-", "").replace("_", "") if v is not None else ""


def decodeBy(v, name):
    if name == "base64" or name == "base64url" or name == "m" or name == "m0":
        return decodedVal(v, decodeBase64(v.s))
    if name == "hex" or name == "hexcodec" or name == "h*":
        return decodedVal(v, decodeHex(v.s))
    if name == "rot13" or name == "rot":
        return recodedVal(v, rot13(v.s))
    if name == "zlib" or name == "zlibcodec":
        return decodedVal(v, unzip(v.s))
    if name == "utf16le" or name == "ucs2" or name == "utf16":
        r = withText(v, utf16(v.s))
        r.bytes = False
        return r
    return None


FETCHERS = frozenset((
    "urllib.request.urlopen", "urllib2.urlopen", "urllib.urlopen", "requests.get", "requests.post", "requests.request", "httpx.get", "httpx.post", "fetch", "axios", "axios.get", "axios.post",
    "got", "got.get", "got.post", "Net.HTTP.get", "Net.HTTP.get_response", "URI.open", "HTTParty.get", "RestClient.get", "Faraday.get", "LWP.Simple.get", "curl_exec",
    "net.webclient().downloadstring", "net.webclient().downloaddata", "net.webclient.new().downloadstring", "net.webclient.new().downloaddata", "invoke-webrequest", "invoke-restmethod", "iwr", "irm", "requests.Session().get", "superagent.get", "needle.get",
))

SOCKETS = re.compile(
    r"^(?:socket\.|TCPSocket\.|Socket\.|IO\.Socket\.|p?fsockopen|stream_socket_client|net\.(?:connect|createConnection|Socket|sockets))",
    re.ASCII,
)

FILE_READERS = frozenset((
    "open", "io.open", "codecs.open", "pathlib.Path().open", "pathlib.Path().read_text", "pathlib.Path().read_bytes", "fs.readFileSync", "fs.readFile", "fs.createReadStream",
    "fs.openAsBlob", "Bun.file", "Deno.readTextFile", "Deno.readTextFileSync", "Deno.readFile", "Deno.readFileSync", "File.read", "IO.read", "File.binread", "File.readlines", "IO.readlines", "File.open", "File.new",
    "file_get_contents", "file", "fopen", "io.file.readalltext", "io.file.readallbytes", "io.file.readalllines",
))

PASS_FIRST = frozenset((
    "str", "bytes", "bytearray", "String", "Buffer.from", "os.path.expandvars", "os.path.abspath", "os.path.realpath", "os.path.normpath", "os.fspath", "path.normalize", "fs.realpathSync", "shlex.split", "shlex.quote",
    "text", "sqlalchemy.text", "sa.text", "compile", "pathlib.Path.expanduser", "URI", "URI.parse", "File.expand_path", "File.realpath", "realpath", "util.promisify", "textwrap.dedent", "list", "tuple", "Array.from", "Array", "sorted", "set", "reversed", "iter", "Deno.realPathSync", "memoryview",
    "strval", "trim", "escapeshellarg", "escapeshellcmd", "Shellwords.split", "Shellwords.escape", "psycopg2.sql.SQL", "sql.SQL", "uri", "io.path.getfullpath", "Arel.sql", "String.raw", "fs.mkdtempSync", "fs.mkdtemp", "io.StringIO", "io.BytesIO", "StringIO.new", "raw", "urllib.parse.unquote_plus", "unescape", "scriptblock.create", "vm.Script", "scalar", "json_encode",
))

# port: the chains of `path === '...' ||` in callVal and methodVal are sets here
_IMPORT_CALLS = frozenset(("require", "__import__", "importlib.import_module", "import"))
_JOIN_CALLS = frozenset(("os.path.join", "path.join", "path.posix.join", "File.join", "path.resolve", "io.path.combine", "File.Spec.catfile", "File.Spec.catdir"))
_PATH_CALLS = frozenset(("pathlib.Path", "Pathname.new", "Pathname", "io.fileinfo.new", "io.directoryinfo.new", "io.fileinfo", "io.directoryinfo"))
_DIRBASE_CALLS = frozenset((
    "os.path.expanduser", "os.path.dirname", "path.dirname", "File.dirname", "dirname", "os.path.basename", "path.basename", "File.basename", "basename",
))
_HOME_CALLS = frozenset(("os.homedir", "pathlib.Path.home", "Dir.home", "Deno.homeDir"))
_CWD_CALLS = frozenset((
    "os.getcwd", "process.cwd", "Dir.pwd", "Dir.getwd", "getcwd", "Cwd.getcwd", "cwd", "pathlib.Path.cwd", "Deno.cwd", "io.directory.getcurrentdirectory",
))
_TMPDIR_CALLS = frozenset(("tempfile.gettempdir", "os.tmpdir", "Dir.tmpdir", "sys_get_temp_dir", "io.path.gettemppath"))
_MKTEMP_CALLS = frozenset((
    "tempfile.mkdtemp", "tempfile.mktemp", "tempfile.TemporaryDirectory", "Dir.mktmpdir", "tempnam", "io.path.gettempfilename", "File.Temp.tempdir",
))
_GETENV_CALLS = frozenset(("os.getenv", "os.environ.get", "ENV.fetch", "getenv", "Deno.env.get", "environment.getenvironmentvariable"))
_GLOB_CALLS = frozenset((
    "glob.glob", "glob.iglob", "Dir.glob", "glob", "glob.sync", "glob.globSync", "fs.globSync", "fast-glob.sync", "globby.sync", "io.directory.getfiles",
))
_LISTDIR_CALLS = frozenset(("os.listdir", "fs.readdirSync", "fs.readdir", "Dir.children", "Dir.entries", "Dir.each_child", "scandir"))
_B64_CALLS = frozenset((
    "base64.b64decode", "base64.standard_b64decode", "base64.urlsafe_b64decode", "base64.decodebytes", "base64.decodestring", "binascii.a2b_base64", "atob",
    "Base64.decode64", "Base64.strict_decode64", "Base64.urlsafe_decode64", "base64_decode", "decode_base64", "MIME.Base64.decode", "MIME.Base64.decode_base64",
    "convert.frombase64string",
))
_UNREADABLE_CALLS = frozenset((
    "base64.b85decode", "base64.a85decode", "marshal.loads", "convert_uudecode", "lzma.decompress", "bz2.decompress", "zlib.brotliDecompressSync",
))
_HEX_CALLS = frozenset(("bytes.fromhex", "bytearray.fromhex", "binascii.unhexlify", "binascii.a2b_hex", "hex2bin"))
_UNZIP_CALLS = frozenset((
    "zlib.decompress", "gzip.decompress", "zlib.inflateSync", "zlib.gunzipSync", "zlib.unzipSync", "zlib.inflateRawSync", "Zlib.Inflate.inflate", "Zlib.inflate",
    "gzinflate", "gzuncompress", "gzdecode", "zlib_decode",
))
_PERCENT_CALLS = frozenset((
    "decodeURIComponent", "decodeURI", "unescape", "urldecode", "rawurldecode", "urllib.parse.unquote", "CGI.unescape", "URI.decode_www_form_component",
))
_CHAR_CALLS = frozenset(("String.fromCharCode", "String.fromCodePoint", "chr", "bytes", "bytearray", "Buffer.from", "char", "Uint8Array"))
_PS_ENCODING_RE = re.compile(r"text\.encoding\.[a-z0-9]+\.get(?:string|bytes)", re.ASCII)
_FILE_KEEPERS = frozenset(("read", "readlines", "text", "decode", "toString", "strip", "trim", "arrayBuffer", "json", "getvalue", "chomp", "join", "split"))
_SOCKET_READS = frozenset(("recv", "recvfrom", "makefile", "gets", "read", "readline", "readlines", "sysread"))
_HTTP_LIB_RE = re.compile(r"(?:urllib|requests|httpx|aiohttp)\.", re.ASCII)
_HTTP_VERBS = frozenset(("get", "post", "open", "request"))
_MEASURES = frozenset((
    "len", "sizeof", "strlen", "hash", "md5", "sha1", "sha256", "createHash", "bool", "exists", "isfile", "Boolean", "isset", "empty", "count",
))
_NOT_DATA = frozenset((
    "hexdigest", "digest", "count", "index", "startswith", "startsWith", "includes", "endswith", "endsWith", "find", "keys",
))
_STREAM_READS = frozenset(("fgets", "fread", "stream_get_contents", "stream_get_line"))
_OUTPUT_CALLS = frozenset(("subprocess.check_output", "os.popen", "child_process.execSync", "shell_exec", "subprocess.run", "subprocess.getoutput"))
_HTTP_RE = re.compile(r"https?:", re.ASCII)


def callVal(st, path, recv, args, open_):
    """Value of a call."""
    lang = st.lang
    name = lastName(path)
    vals = posVals(st, args)
    x = _get(vals, 0)
    x1 = _get(vals, 1)
    # modules and dynamic names
    if path in _IMPORT_CALLS and x is not None and x.lit and not x.dyn:
        v = unknown(x.s)
        v.path = moduleName(lang, x.s)
        return v
    if path == "module.createRequire" or path == "createRequire":
        v = unknown("require")
        v.path = "require"
        return v
    if path == "getattr" and x is not None and x1 is not None and x1.lit and not x1.dyn:
        return member(st, x, x1.s, tk(st, open_).pos)
    if (name == "bind" or name == "partial") and lang != "ruby":
        f = recv if name == "bind" else x
        if f is not None and f.path != "":
            return copyVal(f)
    if path == "vars" and x is not None:
        return copyVal(x)
    # paths
    if path in _JOIN_CALLS or name == "joinpath":
        list_ = [recv] + vals if name == "joinpath" and recv is not None else vals
        v = joinPath(list_, path == "os.path.join" or path == "path.resolve" or path == "io.path.combine" or name == "joinpath")
        v.path = "pathlib.Path()" if name == "joinpath" else ""
        return v
    if path in _PATH_CALLS:
        v = copyVal(joinPath(vals, True) if len(vals) > 1 else x or lit("."))
        v.path = "Pathname.new()" if path == "Pathname" else path + "()"
        return v
    if path in _DIRBASE_CALLS:
        if x is None or not x.lit:
            return copyVal(x) if x is not None else unknown("VALUE")
        return withText(x, x.s) if name == "expanduser" else withText(x, dirName(x.s) if name == "dirname" else baseName(x.s))
    if path in _HOME_CALLS:
        v = lit("~")
        v.path = "pathlib.Path()" if path == "pathlib.Path.home" else ""
        return v
    if path in _CWD_CALLS:
        v = lit(".")
        v.path = "pathlib.Path()" if path == "pathlib.Path.cwd" else ""
        return v
    if path in _TMPDIR_CALLS:
        return lit("/tmp")
    if path in _MKTEMP_CALLS:
        return lit("/tmp/tmp")
    # environment
    if path in _GETENV_CALLS:
        if x is None:
            all_ = unknown("ENV")
            all_.data = True
            return all_
        e = envValue(x.s) if x.lit and not x.dyn else unknown(x.hole)
        return e if e.lit or x1 is None or not x1.lit else eitherOf(x1, e)
    # globs and listings
    if path in _GLOB_CALLS:
        return listOf([globVal(y) for y in (x.items if x is not None and x.items is not None and not x.lit else vals[:1])])
    if recv is not None and recv.path.startswith("pathlib.") and (name == "glob" or name == "rglob" or name == "iterdir"):
        g = joinPath([recv, lit("**"), x or lit("*")] if name == "rglob" else [recv, x or lit("*")], True)
        g.path = "pathlib.Path()"
        g.rec = name == "rglob" or "**" in g.s
        return listOf([g])
    if path in _LISTDIR_CALLS:
        return listOf([lit("*")])
    if path == "dbutils.fs.ls" or path == "mssparkutils.fs.ls" or path == "notebookutils.fs.ls":
        return listOf([joinPath([noScheme(x or lit("/")), lit("*")], False)])
    if path == "os.scandir":
        return listOf([joinPath([x or lit("."), lit("*")], False)])
    if path == "os.walk" and x is not None:
        star = lit("*")
        star.rec = True
        return listOf([listOf([x, listOf([star]), listOf([star])])])
    if (path == "Find.find" or path == "recursivedirectoryiterator") and x is not None:
        # every file below: the folder itself, read as a recursive walk
        all_ = copyVal(x)
        all_.rec = True
        all_.path = ""
        return listOf([all_])
    if path == "recursiveiteratoriterator" and x is not None and x.items is not None:
        return copyVal(x)
    if (path == "filesystemiterator" or path == "directoryiterator") and x is not None:
        return listOf([joinPath([x, lit("*")], False)])
    if path == "enumerate" and x is not None and x.items is not None:
        return listOf([listOf([unknown("i"), v]) for v in x.items])
    # decoders
    if x is not None:
        if path in _B64_CALLS:
            return decodedVal(x, decodeBase64(x.s))
        if path == "base64.b32decode" or path == "base64.b16decode":
            return decodedVal(x, decodeBits(x.s, B32, 5) if name == "b32decode" else decodeHex(x.s))
        if path in _UNREADABLE_CALLS:
            return decodedVal(x, None)
        if path in _HEX_CALLS:
            return decodedVal(x, decodeHex(x.s))
        if path in _UNZIP_CALLS:
            return decodedVal(x, unzip(x.s))
        if path == "codecs.decode":
            return decodeBy(x, encName(x1)) or copyVal(x)
        if path == "str_rot13":
            return recodedVal(x, rot13(x.s))
        if (path == "strrev" or path == "reverse") and x.lit:
            return recodedVal(x, reverseText(x.s))
        if path in _PERCENT_CALLS:
            r = decodedVal(x, percentDecode(x.s))
            r.bytes = False
            if "%" not in x.s:
                r.enc = x.enc
            return r
    if path in _CHAR_CALLS:
        if path == "Buffer.from" and x1 is not None and x is not None:
            d = decodeBy(x, encName(x1))
            if d is not None:
                return d
        c = charsOf(vals, path == "bytes" or path == "bytearray" or path == "Buffer.from")
        if c is not None:
            return c
    if path == "map" and len(args) > 0 and x1 is not None:
        f = evalRange(st, args[0].a, args[0].b)
        c = charsOf(x1.items, False) if f.path == "chr" and x1.items is not None else None
        if c is not None:
            return listOf([c])
        return copyVal(x1)
    if path == "pack" and x is not None and x1 is not None:
        d = decodeBy(x1, lowerAscii(x.s))
        if d is not None:
            return d
    if (path == "join" or path == "implode") and x is not None:
        return concatAll(x1.items if x1 is not None and x1.items is not None and not x1.lit else vals[1:], textOf(x))
    if (path == "sprintf" or path == "format" or path == "util.format") and x is not None and x.lit:
        return formatPercent(x, vals[1:])
    if path == "str_replace" and len(vals) > 2 and x.lit and x1.lit and vals[2].lit:
        return withText(vals[2], vals[2].s if x.s == "" else vals[2].s.replace(x.s, x1.s))
    if path == "array" and lang == "php":
        isMap = any(isP(st, g.a + 1, "=>") for g in args)
        return objVal(st, open_) if isMap else listOf(vals)
    if path == "Object.assign" and x is not None:
        last = vals[-1]
        return copyVal(last if last.keys is not None else x)
    if path == "text.encoding.unicode.getstring" and x is not None:
        r = withText(x, utf16(x.s))
        r.bytes = False
        return r
    if x is not None and _PS_ENCODING_RE.fullmatch(path):
        return copyVal(x)
    if path in PASS_FIRST and x is not None and not (path == "text" and lang == "ruby"):
        v = copyVal(x)
        if lang == "node" and (path == "Buffer.from" or path == "String"):
            v.path = ""
        return v
    if path == "url.fileURLToPath" or path == "fileURLToPath":
        return lit("./script") if x is not None and x.path == "import.meta.url" else copyVal(x or unknown("url"))
    if path == "URL" and x1 is not None and x is not None:
        return copyVal(x) if x1.path == "import.meta.url" else joinPath([x1, x], False)
    # methods of a readable value
    if recv is not None:
        r = methodVal(st, recv, name, args, vals)
        if r is not None:
            return r
    if name == "then" and recv is not None:
        return taint(copyVal(recv), recv)
    # nothing known: keep the marks
    v = unknown(name)
    v.path = "" if path == "" else path + "()"
    v.call = open_
    if recv is not None:
        taint(v, recv)
        if name in _FILE_KEEPERS:
            v.file = recv.file
        if name in _SOCKET_READS and SOCKETS.search(recv.path):
            v.net = True
        if _HTTP_LIB_RE.match(recv.path) and name in _HTTP_VERBS:
            v.net = True
    if name not in _MEASURES:
        for y in vals:
            taint(v, y)
    if lang == "perl" and name == "join" and len(vals) == 2:
        v.file = vals[1].file
    if name in _NOT_DATA:
        v.data = False
    if path in _STREAM_READS and x is not None and SOCKETS.search(x.path):
        v.net = True
    if path in FETCHERS:
        v.net = True
        v.data = False
    if path in _OUTPUT_CALLS:
        cmd = shellText(x) if x is not None else ""
        v.net = _CMD_NET_RE.search(cmd) is not None
        v.data = _CMD_DATA_RE.search(cmd) is not None
    if path in FILE_READERS or path == "pathlib.Path().open":
        src = recv if path.startswith("pathlib.") and recv is not None else x
        url = src is not None and _HTTP_RE.match(src.s) is not None
        v.data = not url
        v.net = url
        if src is not None and src.lit and not src.dyn and not url:
            v.file = src.s
    return v


_ENCODERS = frozenset(("base64", "hex", "rot13", "rot_13"))
_LIST_KEEPERS = frozenset(("fromkeys", "filter", "sort", "slice", "select", "reject", "sorted", "each"))


def _chars(s):
    """port: Array.from(s), which walks code points."""
    return [_units(c) for c in _points(s)]


def methodVal(st, r, name, args, vals):
    x = _get(vals, 0)
    x1 = _get(vals, 1)
    list_ = r.items if r.items is not None and not r.lit and r.keys is None else None
    if name == "decode" or name == "toString":
        e = encName(x)
        if name == "decode" and x is not None and e != "":
            d = decodeBy(r, e)
            if d is not None:
                return d
        if name == "toString" and (e == "base64" or e == "hex"):
            return None
        if e == "utf16le" and r.lit:
            return withText(r, utf16(r.s))
        if r.lit or r.enc:
            v = copyVal(r)
            v.path = ""
            if v.bytes:
                v.s = utf8(v.s)
                v.bytes = False
            return v
        return None
    if name == "encode" and r.lit:
        if x is not None and lowerAscii(x.s) in _ENCODERS:
            return recodedVal(r, rot13(r.s)) if x.s.startswith("rot") else None
        return copyVal(r)
    if name == "join":
        if list_ is not None:
            return concatAll(list_, textOf(x) if x is not None else "," if st.lang == "node" else "")
        if r.lit and x is not None and x.items is not None and not x.lit:
            return concatAll(x.items, r.s)
        if r.lit and x is not None and x.lit:
            return copyVal(x)
    if (name == "first" or name == "pop" or name == "shift") and list_ is not None and len(list_) > 0 and x is None:
        return copyVal(list_[0])
    if name == "map" or name == "pack" or name == "collect":
        if list_ is not None:
            if name == "pack" and x is not None:
                e = lowerAscii(x.s)
                if len(list_) > 0 and (e == "m" or e == "m0" or e == "h*"):
                    return decodeBy(list_[0], e)
                return charsOf(list_, False)
            if len(args) > 0:
                for i in range(args[0].a, args[0].b):
                    if isId(st, i, "fromCharCode") or (tk(st, i).t == "str" and plain(tk(st, i)) == "chr"):
                        c = charsOf(list_, False)
                        if c is not None:
                            return listOf([c])
            return copyVal(r)
    if (name == "unpack" or name == "unpack1") and r.lit and x is not None:
        d = decodeBy(r, lowerAscii(x.s))
        if d is not None:
            return listOf([d]) if name == "unpack" else d
    if name == "reverse" or name == "reverse!":
        if list_ is not None:
            return listOf(list_[::-1])
        if r.lit:
            return recodedVal(r, reverseText(r.s))
    if name == "concat" and list_ is None and r.lit:
        return concatAll([r] + vals, "")
    if name == "format" and r.lit:
        return formatBraces(st, r, args)
    if (name == "replace" or name == "replaceAll" or name == "gsub" or name == "sub") and r.lit and x is not None and x1 is not None:
        if x.lit and x1.lit and x.s != "":
            v = withText(r, r.s.replace(x.s, x1.s))
            v.path = r.path
            return v
        v = copyVal(r)
        v.dyn = True
        return v
    if name == "split" and r.lit:
        if x is None:
            return copyVal(r)
        if x.lit:
            parts = _chars(r.s) if x.s == "" else r.s.split(x.s)
            return listOf([withText(r, p) for p in parts])
    if name == "chars" and r.lit:
        return listOf([withText(r, p) for p in _chars(r.s)])
    if name == "chr" and r.num:
        return charsOf([r], False)
    if (name == "lower" or name == "toLowerCase" or name == "downcase") and r.lit:
        return withText(r, lowerAscii(r.s))
    if name == "with_name" and x is not None and r.lit:
        return joinPath([withText(r, dirName(r.s)), x], False)
    if name in IDENTITY and (r.lit or r.enc or list_ is not None):
        return copyVal(r)
    if name in _LIST_KEEPERS:
        if list_ is not None:
            return copyVal(r)
    # Dir.glob(p).sort.drop(3) is still a list of the same files
    if st.lang == "ruby" and (name == "drop" or name == "first" or name == "last" or name == "take") and len(args) == 1 and isListing(r):
        return copyVal(r)
    return None


SAFE_WORD = re.compile(r"[A-Za-z0-9_@%+=:,./~*?{}^\\-]+", re.ASCII)
_DYN_WORD_RE = re.compile(r"[$A-Za-z0-9_@%+=:,./~-]+", re.ASCII)


def quoteWord(s):
    if SAFE_WORD.fullmatch(s):
        return s
    return "'" + s.replace("'", "'\\''") + "'"


def wordText(v):
    """One word of an argument list as shell text."""
    s = utf8(v.s) if v.lit and v.bytes else textOf(v)
    if isDyn(v) and _DYN_WORD_RE.fullmatch(s):
        return s
    if isDyn(v) and '"' not in s:
        return '"' + s + '"'
    return quoteWord(s)


def shellText(v):
    """Shell text for a string or a list of words."""
    if v.items is not None and not v.lit:
        return " ".join([shellText(x) if x.items is not None and not x.lit else wordText(x) for x in v.items])
    return argText(v)


# ------------------------------------------------------------------ #
# API tables                                                         #
# ------------------------------------------------------------------ #

# "language:canonical name" to operation. Operations are explained in runOp.
API = {}


def addApi(op, lang, names):
    for n in names.replace("\n", " ").split(" "):
        if n != "":
            API[lang + ":" + n] = op


def opOf(lang, path):
    return API.get(lang + ":" + path)


# python
addApi("sh", "python", """os.system os.popen os.popen2 os.popen3 subprocess.run subprocess.call subprocess.check_call subprocess.check_output subprocess.Popen
  subprocess.getoutput subprocess.getstatusoutput commands.getoutput commands.getstatusoutput pty.spawn pexpect.spawn pexpect.run asyncio.create_subprocess_shell
  popen2.popen2 invoke.run fabric.api.run fabric.api.local fabric.api.sudo ctypes.CDLL().system ctypes.cdll.LoadLibrary().system ctypes.PyDLL().system ctypes.cdll.msvcrt.system ctypes.windll.msvcrt.system""")
addApi("shv", "python", "asyncio.create_subprocess_exec")
addApi("exl", "python", "os.execl os.execlp os.execle os.execlpe")
addApi("exv", "python", "os.execv os.execvp os.execve os.execvpe os.posix_spawn os.posix_spawnp")
addApi("spl", "python", "os.spawnl os.spawnlp os.spawnle")
addApi("spv", "python", "os.spawnv os.spawnvp os.spawnve")
addApi("delr", "python", "shutil.rmtree os.removedirs distutils.dir_util.remove_tree send2trash.send2trash send2trash")
# Databricks and Synapse notebooks: the files of the lake
addApi("dellake", "python", "dbutils.fs.rm mssparkutils.fs.rm notebookutils.fs.rm")
# a run log on a server, read by the whole team: only the environment or a file matters here
addApi("runlog", "python", "mlflow.log_dict mlflow.log_params mlflow.log_param mlflow.log_text mlflow.set_tags wandb.log wandb.init wandb.config.update")
addApi("del", "python", "os.remove os.unlink os.rmdir")
addApi("delself", "python", "pathlib.Path().unlink pathlib.Path().rmdir")
addApi("delselfr", "python", "pathlib.Path().rmtree")
addApi("w0", "python", "os.chmod os.chown os.truncate os.lchown os.mknod")
addApi("w1", "python", "os.rename os.replace os.renames os.symlink os.link shutil.move shutil.copy shutil.copy2 shutil.copyfile shutil.copytree shutil.copyfileobj")
addApi("wself", "python", "pathlib.Path().write_text pathlib.Path().write_bytes pathlib.Path().chmod pathlib.Path().touch")
addApi("mvself", "python", "pathlib.Path().rename pathlib.Path().replace")
addApi("rself", "python", "pathlib.Path().read_text pathlib.Path().read_bytes")
addApi("open", "python", "open io.open codecs.open gzip.open bz2.open lzma.open tarfile.open zipfile.ZipFile os.open aiofiles.open os.fdopen")
addApi("openself", "python", "pathlib.Path().open")
addApi("code", "python", "exec eval")
addApi("postnet", "python", """requests.post requests.put requests.patch httpx.post httpx.put httpx.patch requests.Session().post requests.Session().put requests.Session().patch
  requests.session().post requests.session().put httpx.Client().post httpx.Client().put httpx.Client().patch httpx.AsyncClient().post httpx.AsyncClient().put
  aiohttp.ClientSession().post aiohttp.ClientSession().put aiohttp.ClientSession().patch""")
addApi("getnet", "python", """requests.get requests.head requests.options httpx.get httpx.head requests.Session().get requests.session().get httpx.Client().get httpx.AsyncClient().get aiohttp.ClientSession().get
  urllib.request.urlopen urllib2.urlopen urllib.urlopen httpx.stream feedparser.parse pandas.read_csv.url""")
addApi("fetchto", "python", "urllib.request.urlretrieve urllib.urlretrieve wget.download")
addApi("delnet", "python", "requests.delete httpx.delete requests.Session().delete requests.session().delete aiohttp.ClientSession().delete httpx.Client().delete")
addApi("reqnet", "python", "requests.request httpx.request requests.Session().request aiohttp.ClientSession().request")
addApi("dns", "python", "socket.gethostbyname socket.gethostbyname_ex socket.getaddrinfo dns.resolver.resolve dns.resolver.query")
# node
addApi("sh", "node", "child_process.exec child_process.execSync execa.command execa.commandSync execa.execaCommand execa.execaCommandSync shelljs.exec Deno.run")
addApi("sp", "node", "child_process.spawn child_process.spawnSync child_process.execFile child_process.execFileSync execa execa.sync execa.execa execa.execaSync Deno.Command Bun.spawn Bun.spawnSync node-pty.spawn cross-spawn.sync child_process.spawn.sync child_process.spawn.spawn")
addApi("fork", "node", "child_process.fork")
addApi("delo", "node", "fs.rm fs.rmSync fs.rmdir fs.rmdirSync Deno.remove Deno.removeSync")
addApi("del", "node", "fs.unlink fs.unlinkSync")
addApi("delr", "node", "fs.remove fs.removeSync fs.emptyDir fs.emptyDirSync fs.emptydir rimraf rimraf.sync rimraf.rimraf rimraf.rimrafSync rimraf.native rimraf.nativeSync del del.sync del.deleteAsync del.deleteSync trash")
addApi("delself", "node", "Bun.file().delete Bun.file().unlink")
addApi("w0", "node", """fs.writeFile fs.writeFileSync fs.appendFile fs.appendFileSync fs.chmod fs.chmodSync fs.chown fs.chownSync fs.truncate fs.truncateSync fs.createWriteStream fs.outputFile fs.outputFileSync fs.outputJson fs.writeJson fs.writeJsonSync
  Bun.write Deno.writeTextFile Deno.writeTextFileSync Deno.writeFile Deno.writeFileSync Deno.create Deno.truncate""")
addApi("w1", "node", "fs.copyFile fs.copyFileSync fs.rename fs.renameSync fs.cp fs.cpSync fs.copy fs.copySync fs.move fs.moveSync fs.symlink fs.symlinkSync Deno.rename Deno.renameSync Deno.copyFile Deno.copyFileSync")
addApi("r0", "node", "fs.readFile fs.readFileSync fs.createReadStream fs.readJson fs.readJsonSync fs.openAsBlob Bun.file Deno.readTextFile Deno.readTextFileSync Deno.readFile Deno.readFileSync")
addApi("openjs", "node", "fs.open fs.openSync Deno.open Deno.openSync")
addApi("code", "node", "Function vm.runInNewContext vm.runInThisContext vm.runInContext vm.Script vm.compileFunction Bun.eval")
addApi("postnet", "node", "axios.post axios.put axios.patch got.post got.put got.patch superagent.post superagent.put ky.post ky.put needle.post request.post request.put navigator.sendBeacon")
addApi("getnet", "node", "fetch axios axios.request axios.get axios.head got got.get superagent.get ky ky.get needle.get request request.get undici.fetch undici.request undici.stream fetch.fetch")
addApi("delnet", "node", "axios.delete got.delete ky.delete superagent.delete superagent.del")
addApi("httpreq", "node", "http.request https.request http.get https.get")
addApi("sock", "node", "net.connect net.createConnection tls.connect net.Socket().connect")
addApi("getnet", "node", "WebSocket EventSource")
addApi("dns", "node", "dns.lookup dns.resolve dns.resolve4 dns.resolve6 dns.resolveTxt dns.resolveCname dns.resolveAny dns.resolveMx dns.promises.lookup dns.promises.resolve Deno.resolveDns")
# ruby
addApi("dns", "ruby", "Resolv.getaddress IPSocket.getaddress Socket.gethostbyname")
addApi("shv", "ruby", "system exec spawn PTY.spawn Open3.capture2 Open3.capture2e Open3.capture3 Open3.popen3 Open3.popen2 Open3.popen2e Open3.pipeline")
addApi("sh", "ruby", "IO.popen")
addApi("delrall", "ruby", "FileUtils.rm_rf FileUtils.rm_r FileUtils.remove_dir FileUtils.remove_entry FileUtils.remove_entry_secure FileUtils.rmtree FileUtils.safe_unlink_r")
addApi("delall", "ruby", "FileUtils.rm FileUtils.rm_f FileUtils.remove FileUtils.rmdir FileUtils.safe_unlink File.delete File.unlink Dir.rmdir Dir.delete Dir.unlink")
addApi("delself", "ruby", "Pathname.new().delete Pathname.new().unlink Pathname.new().rmdir")
addApi("delselfr", "ruby", "Pathname.new().rmtree")
addApi("w0", "ruby", "File.write IO.write File.binwrite IO.binwrite File.truncate FileUtils.touch")
addApi("w1", "ruby", "FileUtils.cp FileUtils.cp_r FileUtils.copy FileUtils.mv FileUtils.move FileUtils.copy_file FileUtils.copy_entry FileUtils.ln_s FileUtils.ln_sf FileUtils.install File.rename File.symlink File.chmod FileUtils.chmod FileUtils.chmod_R FileUtils.chown File.chown")
addApi("wself", "ruby", "Pathname.new().write Pathname.new().binwrite")
addApi("rself", "ruby", "Pathname.new().read Pathname.new().binread Pathname.new().readlines")
addApi("r0", "ruby", "File.read IO.read File.binread IO.binread File.readlines IO.readlines File.foreach IO.foreach YAML.load_file")
addApi("open", "ruby", "File.open File.new")
addApi("postnet", "ruby", "Net.HTTP.post Net.HTTP.post_form Net.HTTP.put RestClient.post RestClient.put RestClient.patch HTTParty.post HTTParty.put HTTParty.patch Faraday.post Faraday.put Excon.post Typhoeus.post")
addApi("getnet", "ruby", "Net.HTTP.get Net.HTTP.get_response Net.HTTP.get_print URI.open OpenURI.open_uri RestClient.get HTTParty.get Faraday.get Excon.get Typhoeus.get URI.parse().read URI().read URI().open")
addApi("delnet", "ruby", "RestClient.delete HTTParty.delete Faraday.delete")
addApi("sock", "ruby", "TCPSocket.new TCPSocket.open UDPSocket.new().connect Socket.tcp")

addApi("sh", "php", "system exec shell_exec passthru popen proc_open pcntl_exec")
addApi("del", "php", "unlink rmdir")
addApi("w0", "php", "file_put_contents chmod chown chgrp touch ftruncate")
addApi("w1", "php", "rename copy symlink link move_uploaded_file")
addApi("open", "php", "fopen splfileobject")
addApi("phpread", "php", "file_get_contents file readfile")
addApi("r0", "php", "highlight_file show_source parse_ini_file")
addApi("code", "php", "eval assert create_function")
addApi("sock", "php", "fsockopen pfsockopen stream_socket_client")
addApi("phpmail", "php", "mail")
addApi("curl", "php", "curl_exec")
addApi("dns", "php", "gethostbyname dns_get_record checkdnsrr")
addApi("shv", "perl", "system exec")
addApi("delall", "perl", "unlink rmdir")
addApi("delrall", "perl", "rmtree remove_tree File.Path.rmtree File.Path.remove_tree File.Path.Tiny.rm pathrmdir")
addApi("w1", "perl", "rename copy move cp mv File.Copy.copy File.Copy.move File.Copy.cp File.Copy.mv symlink link")
addApi("perlchmod", "perl", "chmod chown")
addApi("w0", "perl", "truncate write_file File.Slurp.write_file")
addApi("r0", "perl", "read_file File.Slurp.read_file slurp")
addApi("perlopen", "perl", "open sysopen")
addApi("code", "perl", "eval")
addApi("getnet", "perl", "LWP.Simple.get LWP.UserAgent.new().get HTTP.Tiny.new().get get getprint head LWP.UserAgent.new().request")
addApi("fetchto", "perl", "LWP.Simple.getstore getstore LWP.UserAgent.new().mirror HTTP.Tiny.new().mirror")
addApi("postnet", "perl", "LWP.UserAgent.new().post LWP.UserAgent.new().put HTTP.Tiny.new().post HTTP.Tiny.new().post_form HTTP.Tiny.new().put")
addApi("delnet", "perl", "LWP.UserAgent.new().delete HTTP.Tiny.new().delete")
addApi("dns", "perl", "gethostbyname inet_aton")
addApi("delnetp", "powershell", "io.directory.delete io.file.delete microsoft.visualbasic.fileio.filesystem.deletedirectory microsoft.visualbasic.fileio.filesystem.deletefile")
addApi("delself", "powershell", "io.fileinfo().delete io.fileinfo.new().delete")
addApi("delselfr", "powershell", "io.directoryinfo().delete io.directoryinfo.new().delete")
addApi("w0", "powershell", """io.file.writealltext io.file.writeallbytes io.file.writealllines io.file.appendalltext io.file.appendalllines io.file.create io.file.createtext io.file.openwrite io.file.appendtext io.file.setattributes io.file.setaccesscontrol
  io.streamwriter io.streamwriter.new""")
addApi("w1", "powershell", "io.file.copy io.file.move io.file.replace io.directory.move")
addApi("r0", "powershell", "io.file.readalltext io.file.readallbytes io.file.readalllines io.file.readlines io.file.openread io.file.opentext io.streamreader io.streamreader.new")
addApi("sp", "powershell", "diagnostics.process.start")
addApi("getnet", "powershell", """net.webclient().downloadstring net.webclient().downloaddata net.webclient().openread net.webclient.new().downloadstring net.webclient.new().downloaddata net.webclient.new().openread
  net.webrequest.create net.httpwebrequest.create net.http.httpclient().getstringasync net.http.httpclient().getasync net.http.httpclient.new().getstringasync net.http.httpclient.new().getasync net.http.httpclient().getbytearrayasync""")
addApi("fetchto", "powershell", "net.webclient().downloadfile net.webclient.new().downloadfile net.webclient().downloadfileasync")
addApi("postnet", "powershell", """net.webclient().uploadstring net.webclient().uploaddata net.webclient().uploadfile net.webclient().uploadvalues net.webclient.new().uploadstring net.webclient.new().uploaddata net.webclient.new().uploadfile
  net.webclient.new().uploadvalues net.http.httpclient().postasync net.http.httpclient().putasync net.http.httpclient.new().postasync net.http.httpclient.new().putasync""")
addApi("sock", "powershell", "net.sockets.tcpclient net.sockets.tcpclient.new net.sockets.tcpclient().connect net.sockets.tcpclient.new().connect")
addApi("dns", "powershell", "net.dns.gethostaddresses net.dns.resolve net.dns.gethostentry net.dns.gethostbyname")
addApi("code", "powershell", "scriptblock.create")
addApi("opaque", "powershell", "reflection.assembly.load reflection.assembly.loadfrom reflection.assembly.unsafeloadfrom")

# Names only ever used for one thing, accepted without an import.
BARE = {
  "rmtree": "shutil.rmtree", "execSync": "child_process.execSync", "spawnSync": "child_process.spawnSync", "execFileSync": "child_process.execFileSync",
  "rmSync": "fs.rmSync", "unlinkSync": "fs.unlinkSync", "rmdirSync": "fs.rmdirSync", "writeFileSync": "fs.writeFileSync", "readFileSync": "fs.readFileSync", "rimraf": "rimraf",
}

SQL_START = re.compile(r'''^[ \t\r\n(]*(?:DROP[ \t\r\n]+(?:TABLE|DATABASE|SCHEMA|VIEW|INDEX|COLUMN|USER|ROLE|KEYSPACE|SEQUENCE|TYPE|FUNCTION|TRIGGER|MATERIALIZED|EXTENSION|OWNED|COLLECTION)|TRUNCATE[ \t\r\n]+[A-Za-z_"`[$]|DELETE[ \t\r\n]+FROM[ \t\r\n]|UPDATE[ \t\r\n]+[^ \t\r\n]+[ \t\r\n]+SET[ \t\r\n]|INSERT[ \t\r\n]+(?:INTO|OR|IGNORE)[ \t\r\n]|ALTER[ \t\r\n]+(?:TABLE|DATABASE|USER|ROLE|SCHEMA|SYSTEM)|CREATE[ \t\r\n]+(?:TABLE|DATABASE|SCHEMA|INDEX|UNIQUE|VIEW|OR|USER|ROLE|TEMP|TEMPORARY|EXTENSION|VIRTUAL)|SELECT[ \t\r\n]+(?:[*0-9]|[A-Za-z_]+[(]|[^;]*[ \t\r\n]FROM[ \t\r\n])|WITH[ \t\r\n]+[A-Za-z_]+[ \t\r\n]+AS|GRANT[ \t\r\n]|REVOKE[ \t\r\n]|COPY[ \t\r\n]+[^ ]+[ \t\r\n]+(?:TO|FROM)|REPLACE[ \t\r\n]+INTO|MERGE[ \t\r\n]+INTO|MATCH[ \t\r\n]*[(][^;]*[ \t\r\n)]DELETE[ \t\r\n])''', re.ASCII | re.IGNORECASE)
SQL_ANY = re.compile(r'''(?:^|[;\n \t(])(?:DROP|TRUNCATE|DELETE|UPDATE|INSERT|ALTER|CREATE|SELECT|GRANT|BEGIN|COMMIT|PRAGMA|VACUUM|EXPLAIN|SHOW|COPY|DO|SET|CALL|EXEC|ATTACH)(?:[ ;\n\t]|\Z)''', re.ASCII | re.IGNORECASE)

# Methods that hand their first argument to a database.
SQL_METHODS = frozenset((
  "execute", "executescript", "executemany", "exec_driver_sql", "query", "raw", "unsafe", "$executeRawUnsafe", "$queryRawUnsafe", "$executeRaw", "$queryRaw", "exec_query", "statement", "unprepared",
  "mysqli_query", "pg_query", "multi_query", "mysqli_multi_query", "sqlite_exec", "prepare", "sql", "execute_batch", "execute_values", "select_all", "exec_update", "exec_delete", "text",
))

# Functions whose string arguments are shown, compared or transformed, never run.
TEXT_ONLY = re.compile(
    r"^(?:print|println|log|info|warn|warning|error|debug|trace|fatal|write|writelines|puts|p|pp|echo|say|printf|sprintf|fprintf|format|join|append|push|add|include|starts?_?with|startsWith|ends?_?with|endsWith|includes|contains|test|match|search|find|findall|fullmatch|replace|replaceAll|split|"
    r"expect|assert[A-Za-z_]*|to[A-Z][A-Za-z]*|it|describe|[A-Za-z]*Error|[A-Za-z]*Exception|len|str|repr|String|set|Set|list|emit|input|stringify|dumps|encode|decode|b64encode|btoa|lower|upper|strip|dedent|re|RegExp|compile|require|import|"
    r"write[A-Z_][A-Za-z_]*|append[A-Z_][A-Za-z_]*|file_put_contents|fwrite|var_dump|print_r|json_encode|concat|equal|equals|strictEqual|deepEqual|deepStrictEqual|die|abort|fail|throw|warnings|title|comment|"
    r"(?:analy[sz]e|parse|classify|check|validate|lint|is|explain|guess|tokeni[sz]e|render|highlight|detect|sanitize|escape|quote|normali[sz]e|describe|get|has|count|hash|guard|evaluate|judge|inspect)(?:_[A-Za-z_]*|[A-Z][A-Za-z]*)?)\Z",
    re.ASCII,
)


# ------------------------------------------------------------------ #
# Findings                                                           #
# ------------------------------------------------------------------ #


def emit(st, at, kind, arg, recursive, dynamic, lang):
    st.seq += 1
    st.out.append(Found({"kind": kind, "arg": arg, "recursive": recursive, "dynamic": dynamic, "lang": lang}, tk(st, at).pos, st.seq))


_ROOTED_RE = re.compile(r"(?:[/~$\\]|[A-Za-z]:)", re.ASCII)


def emitPath(st, at, kind, v, recursive):
    if v.items is not None and not v.lit:
        if v.keys is not None:
            return
        for x in v.items:
            emitPath(st, at, kind, x, recursive)
        return
    if v.num or v.path == "null":
        return
    arg = argText(v)
    if arg != "" and st.cwd != "" and not _ROOTED_RE.match(arg):
        base = st.cwd if st.cwd.endswith("/") else st.cwd + "/"
        arg = st.cwd if arg == "." else base + (arg[2:] if arg.startswith("./") else arg)
    emit(st, at, kind, arg, kind == "fs_delete" and (recursive or v.rec), isDyn(v), "")


def emitShell(st, at, v, cwd):
    if v.path == "null":
        return
    if v.bad or v.net:
        emit(st, at, "opaque", "", False, True, "")
        return
    dyn = any(isDyn(x) for x in v.items) if v.items is not None and not v.lit else isDyn(v)
    text = shellText(v)
    if v.enc and not dyn:
        emit(st, at, "decoded", text, False, False, "shell")
        return
    readable = v.lit or (v.items is not None and any(x.lit for x in v.items))
    if not readable:
        text = ""
    if text == "" and not dyn:
        return
    if cwd is not None and cwd.lit and not cwd.dyn and cwd.s != "." and text != "":
        text = "cd " + (cwd.s if cwd.s.startswith("~") else quoteWord(cwd.s)) + " && " + text
    elif st.cwd != "" and text != "":
        text = "cd " + (st.cwd if st.cwd.startswith("~") else quoteWord(st.cwd)) + " && " + text
    emit(st, at, "shell", text, False, dyn, "shell")
    for x in v.items if v.items is not None and not v.lit else (v,):
        if sendsFile(st, at, text, x):
            break


SENDERS = re.compile(r"(?:^|[ |;&(/])(?:curl|wget|nc|ncat|netcat|http|https|xh|socat|telnet)(?:[.]exe)? ", re.ASCII)
# Files whose content is a secret as a whole.
SECRET_FILE = re.compile(
    r"(?:^|[\\/])(?:[.]env|id_[a-z0-9]+\Z|[.](?:aws|ssh|kube|gnupg|netrc|npmrc|pypirc|pgpass|docker)|[^\\/]*(?:secret|credential|password|token))"
    r"|[.](?:pem|key|p12|pfx|kdbx|tfstate|env)\Z|/etc/shadow\Z", re.ASCII)
# One value in a header or as a login is how a program signs in.
SIGNS_IN = re.compile(r"""(?:^| )(?:-H|--header|-u|--user|--oauth2-bearer)[ =]?["']?[^"'$]*[$]""", re.ASCII)
_URL_IN_RE = re.compile(r"""https?://[^ "'|;<>$]+""", re.ASCII)


def sendsFile(st, at, text, v):
    """The content of a secret file goes into a command that sends it away: curl -d "$content" URL."""
    if v is None or not SECRET_FILE.search(lowerAscii(heldFile(v))) or not SENDERS.search(text) or SIGNS_IN.search(text):
        return False
    url = _URL_IN_RE.search(text)
    emit(st, at, "net_send", "" if url is None else url.group(0), False, url is None, "")
    return True


_PERL_LOAD_RE = re.compile(r"^[ \t\n]*(?:use|require)[ ]+[A-Za-z0-9_:$]+[ ]*(?:;[ ]*(?:1[ ]*;?)?)?[ \n]*\Z", re.ASCII)


def emitCode(st, at, v):
    """Code handed to an evaluator."""
    if v.items is not None and not v.lit:
        return
    if v.path == "null" or v.path == "true" or v.num:
        return
    dyn = isDyn(v)
    text = argText(v)
    # eval "require $module": loading a module by name
    if st.lang == "perl" and dyn and v.lit and not v.enc and not v.net and _PERL_LOAD_RE.search(text):
        return
    if not dyn and v.enc:
        emit(st, at, "decoded", text, False, False, st.lang)
    elif not dyn:
        # plain source text: what it does counts as done here
        if nesting > 4:
            emit(st, at, "opaque", "", False, True, "")
        else:
            for f in _analyze(st.lang, text):
                emit(st, at, f["kind"], f["arg"], f["recursive"], f["dynamic"], f["lang"])
    elif v.file != "" and not v.net and not v.enc:
        emit(st, at, "shell", ("python3" if st.lang == "python" else st.lang) + " " + quoteWord(v.file), False, False, "shell")
    else:
        emit(st, at, "opaque", text if v.lit else "", False, True, "")


def emitSql(st, site, v):
    emit(st, site.start, "sql", argText(v), False, isDyn(v), "")
    end = matchOf(st, site.open) if isP(st, site.open, "(") else stmtEnd(st, site.open, False)
    for i in range(site.start, end):
        st.claimed.add(i)


def synthSql(st, site, text):
    emit(st, site.start, "sql", text, False, False, "")


def urlVal(st, site):
    """URL or host of a request argument."""
    vals = posVals(st, site.args)
    v = _get(vals, 0) or kw(st, site.args, "url")
    if v is not None and (v.path == "urllib.request.Request()" or v.path == "urllib2.Request()" or v.path == "Request()" or v.path == "URI()"):
        v = _get(posVals(st, callArgs(st, v)), 0) or v
    if v is not None and v.keys is not None:
        v = objGet(v, "url") or objGet(v, "hostname") or objGet(v, "host") or objGet(v, "baseURL") or unknown("url")
    return v or unknown("url")


def callArgs(st, v):
    return argsIn(st, v.call + 1, matchOf(st, v.call)) if v.call >= 0 and isP(st, v.call, "(") else []


def hostArg(st, v):
    if v is None:
        return unknown("host")
    args = callArgs(st, v)
    vals = posVals(st, args)
    return pickHost(vals, kw(st, args, "host"))


def pickHost(vals, named):
    if named is not None:
        return named
    for v in vals:
        if v.keys is not None:
            return objGet(v, "host") or objGet(v, "hostname") or objGet(v, "peeraddr") or unknown("host")
        if v.items is not None and not v.lit and len(v.items) > 0:
            return v.items[0]
        if v.lit and not v.num:
            return v
    for v in vals:
        if not v.num:
            return v
    return unknown("host")


def emitNet(st, at, send, url):
    leak = url.data and url.lit  # file content or the whole environment inside the address
    emit(st, at, "net_send" if send or leak else "net_fetch", argText(url), False, isDyn(url), "")


_SEND_METHODS = frozenset(("post", "put", "patch"))


_VERBS = frozenset(("DELETE", "POST", "PUT", "PATCH"))
_HTTP_RE = re.compile(r"^https?:", re.ASCII)


def request(st, at, method, url, body):
    """A request written as the curl command. True when that says everything, as for DELETE; others also count as sent data."""
    if method is None or not method.lit or method.dyn:
        return False
    verb = method.s.upper()
    if verb not in _VERBS:
        return False
    if verb != "DELETE" and not (url.lit and _HTTP_RE.search(url.s)):
        return False
    words = [lit("curl"), lit("-X"), lit(verb), url]
    if body is not None and body.path != "null" and (body.keys is not None or body.items is not None) and not body.lit:
        words.append(lit("--data"))
        words.append(lit(jsonText(body)))
    elif body is not None and body.lit and not body.dyn and not body.enc and not body.net and not body.data:
        words.append(lit("--data"))
        words.append(body)
    emitShell(st, at, listOf(words), None)
    return verb == "DELETE"


def bodyOf(st, v):
    """Body of a request: JSON.stringify(x) and json.dumps(x) count as x."""
    if v is not None and (v.path == "JSON.stringify()" or v.path == "json.dumps()"):
        return _get(posVals(st, callArgs(st, v)), 0) or v
    return v


def isSendMethod(v):
    return v is not None and lowerAscii(v.s) in _SEND_METHODS



def joinWords(vals):
    list_ = []
    for v in vals:
        if v.keys is not None:
            continue
        if v.items is not None and not v.lit:
            list_.extend(v.items)
        else:
            list_.append(v)
    return listOf(list_)


BARE_SHELL = re.compile(
    r"^(?:[^ ]*[/\\])?(?:sh|bash|zsh|dash|ksh|cmd|powershell|pwsh)(?:\.exe)?(?: -i)?(?:(?: +[<>&0-9$A-Za-z_\"']+)* *[<>][<>&0-9$A-Za-z_ \"']*)?\Z",
    re.ASCII,
)


def lastArgs(vals):
    return [v for v in vals if v.keys is None]


_STDIN_SHELL_RE = re.compile(r"^(?:[^ ]*/)?(?:sh|bash|zsh|dash)(?: -s?)?\Z", re.ASCII)
_COPY_RE = re.compile(r"cop(?:y|ies)|(?:^|\.)cp|mv|move|rename|replace|install", re.ASCII | re.IGNORECASE)
_WRAPPER_RE = re.compile(r"[a-z]+://", re.ASCII)
_WAX_RE = re.compile(r"[wax]", re.ASCII)
_WAXP_RE = re.compile(r"[wax+]", re.ASCII)
_WFLAG_RE = re.compile(r"WRONLY|RDWR|CREAT", re.ASCII)
_URLLIB_RE = re.compile(r"(?:urllib|urllib2)\.", re.ASCII)
_PHP_URL_RE = re.compile(r"(?:https?|ftp):", re.ASCII)


_COMPOUND_RE = re.compile(r"[|;&<>\n]", re.ASCII)


_MOVES_RE = re.compile(r"(?:^|\.)(?:mv|move|moveSync|rename|renames|renameSync|replace)\Z", re.ASCII)


def emitMove(st, at, path, src, dst):
    """A move with a source that can be read, written as mv."""
    if src is None or dst is None or not _MOVES_RE.search(path) or not src.lit or isDyn(src) or src.items is not None or dst.items is not None or src.s == "":
        return False
    emitShell(st, at, listOf([lit("mv"), src, dst]), None)
    return True


def noScheme(v):
    """dbfs:/mnt/raw is /mnt/raw."""
    if not v.s.startswith("dbfs:"):
        return v
    out = copyVal(v)
    out.s = v.s[5:]
    return out


def isListed(v):
    """One of many files found by a listing."""
    return v.lit and v.items is None and (v.rec or "*" in v.s)


def isListing(v):
    """The files of a listing: what one pattern or one folder gave."""
    return isListed(v) or (v.items is not None and not v.lit and v.keys is None and len(v.items) == 1 and isListed(v.items[0]))


_TRUNCATE_RE = re.compile(r"truncate(?:Sync)?\Z", re.ASCII)
_WRITE_ALL_RE = re.compile(r"(?:^|\.)(?:write|writeFile|writeFileSync|binwrite|write_text|write_bytes|file_put_contents|writeTextFile|writeTextFileSync|writealltext)\Z", re.ASCII)


def isEmptying(path, x):
    """A write of nothing: write_text(''), truncate(f, 0)."""
    if _TRUNCATE_RE.search(path):
        return x is None or (x.num and x.s == "0")
    return _WRITE_ALL_RE.search(path) is not None and x is not None and x.lit and not x.dyn and x.s == ""


def emitWrite(st, at, v, empties):
    """A write, or a delete when the same line empties every file of a listing."""
    if empties and isListed(v):
        emitPath(st, at, "fs_delete", v, True)
    else:
        emitPath(st, at, "fs_write", v, False)


def keyUse(st, i):
    """A use of a line that shows nothing but the setting name: l.split('=')[0], l.startswith('#'), '=' in l."""
    k = i + 1
    if tk(st, k).t == "m" and tk(st, k + 1).v in ("strip", "trim") and isP(st, k + 2, "("):
        k = matchOf(st, k + 2) + 1
    pv = tk(st, i - 1)
    if pv.t == "id" and pv.v in ("if", "and", "or", "not") and tk(st, k).t != "m":
        return "test"
    if isId(st, i - 1, "in") and tk(st, i - 2).t == "str":
        return "test"
    if tk(st, k).t != "m" or not isP(st, k + 2, "("):
        return ""
    name = tk(st, k + 1).v
    end = matchOf(st, k + 2)
    if name in ("startswith", "startsWith", "includes"):
        return "test"
    if (name == "split" or name == "partition") and tk(st, k + 3).t == "str" and plain(tk(st, k + 3)) == "=" and isP(st, end + 1, "[") and tk(st, end + 2).v == "0" and isP(st, end + 3, "]"):
        return "key"
    return ""


_ENV_FILE_RE = re.compile(r"(?:^|/)[^/]*\.env[^/]*\Z", re.ASCII)


def namesOnly(st, site, v):
    """True when a settings file is read line by line and only the names are used."""
    if not v.lit or v.dyn or not _ENV_FILE_RE.search(v.s) or (st.lang != "python" and st.lang != "node"):
        return False
    end = matchOf(st, site.open) if isP(st, site.open, "(") else site.open
    names = set()
    for b in st.binds:
        if b.kind == "elem" and b.a <= site.start and b.b > end:
            names.add(b.name)
    if len(names) != 1:
        return False
    st.steps -= len(st.toks) // 8
    if st.steps <= 0:
        return False
    keys = 0
    for i in range(len(st.toks)):
        t = tk(st, i)
        if t.t != "id" or t.v not in names or tk(st, i - 1).t == "m":
            continue
        # where the name is given
        if isId(st, i - 1, "for") or isP(st, i + 1, "=>") or (isP(st, i - 1, "(") and isP(st, i + 1, ")") and isP(st, i + 2, "=>")):
            continue
        use = keyUse(st, i)
        if use == "":
            return False
        if use == "key":
            keys += 1
    return keys > 0


def perlFound(st, at):
    """Folders given to find or finddepth of File::Find when the call at `at` deletes what they found."""
    out = []
    for i in range(len(st.toks)):
        t = tk(st, i)
        if t.t != "id" or (t.v != "find" and t.v != "finddepth") or tk(st, i - 1).v == "sub":
            continue
        paren = isP(st, i + 1, "(")
        a = i + 2 if paren else i + 1
        b = matchOf(st, i + 1) if paren else stmtEnd(st, i + 1, False)
        args = argsIn(st, a, b)
        if len(args) < 2:
            continue
        first = args[0]
        # a callback written in place only counts for the deletes inside it
        if isId(st, first.a, "sub") and not (at >= first.a and at < first.b):
            continue
        out.extend(posVals(st, args[1:]))
    return out


_FOUND_RE = re.compile(r"^\$(?:_|File::Find::name)\Z", re.ASCII)
_W_RE = re.compile(r"^w", re.ASCII)


def runOp(st, op, site):
    """Run one table operation."""
    at = site.start
    args = site.args
    vals = posVals(st, args)
    x = _get(vals, 0)
    x1 = _get(vals, 1)
    recv = site.recv

    def named(n):
        return kw(st, args, n)

    if op == "sh" or op == "sp" or op == "shv":
        if op == "sh":
            cmd = x or named("args") or named("command") or named("cmd")
        elif op == "sp":
            opts = objGet(x1, "args")
            list_ = opts if opts is not None and opts.items is not None else x1
            if x is not None and x.items is not None and not x.lit and x.keys is None:
                cmd = x
            elif x is not None and list_ is not None and list_.keys is None and (list_.items is not None or list_.lit or list_.dyn):
                flat = list_.items if list_.items is not None and not list_.lit else [list_]
                lead = [lit(w) for w in x.s.split(" ")] if x.lit and " " in x.s else [x]
                if list_.lit and list_.items is None and st.lang == "powershell":
                    cmd = concatAll([x, list_], " ")
                else:
                    cmd = listOf(lead + [y for y in flat if y.path != "null" and not y.path.startswith("local ")])
            else:
                cmd = x
        else:
            list_ = lastArgs(vals[1:] if st.lang == "ruby" and x is not None and x.keys is not None else vals)
            cmd = list_[0] if len(list_) == 1 else joinWords(list_) if len(list_) > 1 else None
        if cmd is None:
            return
        if x is not None and x.keys is not None:
            cmd = objGet(x, "cmd") or cmd
        input_ = named("input") or objGet(vals[-1] if len(vals) > 0 else None, "input")
        if input_ is not None and input_.lit and _STDIN_SHELL_RE.search(shellText(cmd)):
            cmd = input_
        elif input_ is not None and input_.lit and not isDyn(input_) and not input_.enc and not input_.net and not _COMPOUND_RE.search(shellText(cmd)) and shellText(cmd) != "":
            # the text goes to the command as its input
            dyn = any(isDyn(v) for v in cmd.items) if cmd.items is not None and not cmd.lit else isDyn(cmd)
            cmd = taint(mk(shellText(cmd) + " <<< " + quoteWord(argText(input_)), True, dyn), cmd)
        # settings given to git through the environment
        env = named("env") or objGet(vals[-1] if len(vals) > 0 else None, "env")
        sets = [lit(k + "=" + v.s) for k, v in objParams(env) if k.startswith("GIT_") and v.lit and not v.dyn and v.items is None]
        if len(sets) > 0:
            cmd = listOf(sets + cmd.items) if cmd.items is not None and not cmd.lit else concatAll(sets + [cmd], " ")
        emitShell(st, at, cmd, named("cwd") or named("chdir"))
        sendsFile(st, at, shellText(cmd), input_)
        return
    if op == "exl" or op == "exv" or op == "spl" or op == "spv":
        off = 1 if op == "spl" or op == "spv" else 0
        prog = _get(vals, off)
        if prog is None:
            return
        second = _get(vals, off + 1)
        if op == "exv" or op == "spv":
            list_ = second.items if second is not None and second.items is not None else [second] if second is not None else []
        else:
            list_ = [v for v in vals[off + 1:] if v.keys is None]
        emitShell(st, at, listOf([prog] + list_[1:]), None)
        return
    if op == "fork":
        if x is not None:
            emitShell(st, at, listOf([lit("node"), x]), None)
        return
    if op == "dellake":
        v = x or named("dir") or named("path")
        if v is not None:
            emitPath(st, at, "fs_delete", noScheme(v), truthy(_get(vals, 1) or named("recurse")))
        return
    if op == "runlog":
        if any(v.data for v in vals + [evalRange(st, a.a, a.b) for a in args]):
            emit(st, at, "net_send", "", False, True, "")
        return
    if op == "del" or op == "delr" or op == "delo":
        v = x or named("path")
        if v is not None:
            emitPath(st, at, "fs_delete", v, op == "delr" or (op == "delo" and truthy(named("recursive"))))
        return
    if op == "delall" or op == "delrall":
        only = _get(args, 0)
        if st.lang == "perl" and (only is None or (len(args) == 1 and (only.b == only.a + 1 or isP(st, only.a + 1, ":")) and _FOUND_RE.search(tk(st, only.a).v))):
            found = perlFound(st, at)
            for v in found:
                emitPath(st, at, "fs_delete", v, True)
            if len(found) > 0:
                return
        if len(vals) == 0 and st.lang == "perl":
            emitPath(st, at, "fs_delete", nameVal(st, "$_", tk(st, at).pos), False)
        for v in vals:
            emitPath(st, at, "fs_delete", v, op == "delrall" or truthy(named("recursive")))
        return
    if op == "delnetp":
        if x is not None:
            emitPath(st, at, "fs_delete", x, "directory" in site.path and (len(vals) > 1 or "deletedirectory" in site.path))
        return
    if op == "delself" or op == "delselfr":
        if recv is not None:
            emitPath(st, at, "fs_delete", recv, op == "delselfr")
        return
    if op == "wself" or op == "rself":
        if recv is not None and op == "wself":
            emitWrite(st, at, recv, isEmptying(site.path, x))
        elif recv is not None and not namesOnly(st, site, recv):
            emitPath(st, at, "fs_read", recv, False)
        return
    if op == "mvself":
        if x is not None and not emitMove(st, at, site.path, recv, x):
            emitPath(st, at, "fs_write", x, False)
        return
    if op == "w0" or op == "r0":
        v = x or named("path") or named("file")
        if v is not None and op == "w0":
            emitWrite(st, at, v, isEmptying(site.path, x1))
        elif v is not None and not namesOnly(st, site, v):
            emitPath(st, at, "fs_read", v, False)
        return
    if op == "w1" or op == "perlchmod":
        src = x or named("src")
        dst = x1 or named("dst") or named("dest")
        if emitMove(st, at, site.path, src, dst):
            return
        if src is not None and dst is not None and _COPY_RE.search(lastName(site.path)):
            emitPath(st, at, "fs_read", src, False)
        if op == "perlchmod":
            for v in vals[1:]:
                emitPath(st, at, "fs_write", v, False)
        elif dst is not None:
            emitPath(st, at, "fs_write", dst, False)
        return
    if op == "open" or op == "openself" or op == "openjs":
        file = recv if op == "openself" else x or named("file")
        mode = x or named("mode") if op == "openself" else x1 or named("mode")
        if file is None:
            return
        if st.lang == "php" and _WRAPPER_RE.match(file.s) and not file.s.startswith("file:"):
            if _HTTP_RE.match(file.s) or file.s.startswith("ftp:"):
                emitNet(st, at, mode is not None and _WAX_RE.search(mode.s) is not None, file)
            return
        m = mode.s if mode is not None and mode.items is None else ""
        byFlags = flagNames(st, args[1]) if site.path == "os.open" and len(args) > 1 else ""
        write = _WAXP_RE.search(m) is not None or _WFLAG_RE.search(byFlags) is not None or truthy(named("write"))
        # open(p, 'w').close() leaves an empty file
        end = matchOf(st, site.open) if isP(st, site.open, "(") else -2
        if write:
            emitWrite(st, at, file, _W_RE.search(m) is not None and tk(st, end + 1).t == "m" and isId(st, end + 2, "close"))
        elif not namesOnly(st, site, file):
            emitPath(st, at, "fs_read", file, False)
        return
    if op == "perlopen":
        perlOpen(st, at, vals)
        return
    if op == "code":
        # create_function(args, body)
        v = _get(vals, len(vals) - 1) if site.path == "Function" or site.path == "create_function" else x
        if v is not None:
            emitCode(st, at, v)
        return
    if op == "opaque":
        emit(st, at, "opaque", "", False, True, "")
        return
    if op == "postnet":
        url = urlVal(st, site)
        verb = lowerAscii(lastName(site.path))
        body = named("json") or named("data") or named("body") or named("content") or x1
        request(st, at, lit(verb if verb == "put" or verb == "patch" else "POST"), url, bodyOf(st, body))
        emitNet(st, at, True, url)
        if site.path.endswith("uploadfile") and len(vals) > 1:
            emitPath(st, at, "fs_read", vals[-1], False)
        return
    if op == "getnet":
        url = urlVal(st, site)
        opt = x if x is not None and x.keys is not None else None
        method = named("method") or objGet(opt, "method")
        req = callArgs(st, x) if x is not None and x.path.endswith("Request()") else []
        verb = method or kw(st, req, "method")
        body = None
        for n in ("json", "data", "body", "content"):
            body = body or named(n) or objGet(opt, n) or kw(st, req, n)
        body = body or _get(posVals(st, req), 1)
        if request(st, at, verb or (lit("POST") if body is not None and body.path != "null" else None), url, bodyOf(st, body)):
            return
        send = isSendMethod(method) or isSendMethod(kw(st, req, "method"))
        for n in ("data", "body", "json", "files", "content", "form"):
            if named(n) or objGet(opt, n) or kw(st, req, n):
                send = True
        if len(posVals(st, req)) > 1:
            send = True
        if _URLLIB_RE.match(site.path) and len(vals) > 1 and vals[1].path != "null":
            send = True
        params = named("params")
        if params is not None and params.data:
            send = True
        emitNet(st, at, send, url)
        return
    if op == "delnet":
        emitShell(st, at, listOf([lit("curl"), lit("-X"), lit("DELETE"), urlVal(st, site)]), None)
        return
    if op == "reqnet":
        method = x or named("method")
        url = x1 or named("url") or unknown("url")
        if not request(st, at, method, url, bodyOf(st, named("json") or named("data") or named("body"))):
            emitNet(
                st, at,
                isSendMethod(method) or named("data") is not None or named("json") is not None or named("files") is not None or named("body") is not None,
                url,
            )
        return
    if op == "fetchto":
        emitNet(st, at, False, urlVal(st, site))
        if x1 is not None:
            emitPath(st, at, "fs_write", x1, False)
        return
    if op == "httpreq":
        url = urlVal(st, site)
        method = named("method")
        if not request(st, at, method, url, bodyOf(st, named("body") or named("data"))):
            emitNet(st, at, isSendMethod(method), url)
        return
    if op == "sock":
        st.called.add("#socket")
        h = pickHost(vals, named("host"))
        emit(st, at, "net_send", argText(h), False, isDyn(pickHost(vals, named("host"))), "")
        return
    if op == "dns":
        if x is None:
            return
        emitNet(st, at, isDyn(x) and x.lit, x)
        return
    if op == "phpread":
        if x is None:
            return
        if _PHP_URL_RE.match(x.s):
            ctx = _get(vals, 2)
            from_ = ctx.call if ctx is not None and ctx.call >= 0 else -1
            send = False
            if from_ >= 0:
                for i in range(from_, matchOf(st, from_)):
                    if tk(st, i).t == "str" and lowerAscii(plain(tk(st, i))) in _SEND_METHODS:
                        send = True
            if ctx is not None and ctx.call >= 0:
                for a in callArgs(st, ctx):
                    o = objGet(evalRange(st, a.a, a.b), "http")
                    if o is not None and isSendMethod(objGet(o, "method")):
                        send = True
            emitNet(st, at, send, x)
        elif not x.s.startswith("php:") and not x.s.startswith("data:"):
            emitPath(st, at, "fs_read", x, False)
        return
    if op == "phpmail":
        if x is not None:
            emitNet(st, at, True, x)
        return
    if op == "curl":
        phpCurl(st, at)


def flagNames(st, g):
    """Names used in an expression such as os.O_WRONLY | os.O_CREAT."""
    s = ""
    for i in range(g.a, g.b):
        if tk(st, i).t == "id":
            s += tk(st, i).v + " "
    return s


_PERL_DUP_RE = re.compile(r"[+]?[<>]+&", re.ASCII)


def perlOpen(st, at, vals):
    mode = _get(vals, 1)
    if mode is None:
        return
    m = textOf(mode)
    if len(vals) > 2:
        file = vals[2]
        if m == "-|" or m == "|-":
            emitShell(st, at, joinWords(vals[2:]) if len(vals) > 3 else file, None)
        elif file.lit is False and file.path == "null":
            return
        else:
            emitPath(st, at, "fs_write" if ">" in m or "+" in m else "fs_read", file, False)
        return
    if not mode.lit:
        emitPath(st, at, "fs_read", mode, False)
        return
    t = m.strip(" \t")
    if t.startswith("|"):
        emitShell(st, at, withText(mode, t[1:].lstrip(" ")), None)
    elif t.endswith("|"):
        emitShell(st, at, withText(mode, t[:-1].rstrip(" ")), None)
    elif _PERL_DUP_RE.match(t):
        emit(st, at, "opaque", "", False, True, "")  # a standard stream wired to another handle
    else:
        name = t.lstrip("+<>")
        emitPath(st, at, "fs_write" if ">" in t else "fs_read", withText(mode, name.lstrip(" \t") if len(name) < len(t) else t), False)


def phpCurl(st, at):
    """curl_exec: the options were set by earlier calls."""
    url = None
    send = False
    method = None
    data = None
    for i in range(at):
        t = tk(st, i)
        if t.t != "id":
            continue
        if lowerAscii(t.v) == "curl_init" and isP(st, i + 1, "("):
            url = _get(posVals(st, argsIn(st, i + 2, matchOf(st, i + 1))), 0) or url
        next_ = tk(st, i + 1)
        valueAt = i + 2 if next_.t == "p" and (next_.v == "," or next_.v == "=>") else -1
        if valueAt < 0:
            continue
        if t.v == "CURLOPT_POSTFIELDS":
            data = evalRange(st, valueAt, stmtEnd(st, valueAt, True))
        if t.v == "CURLOPT_URL":
            url = evalRange(st, valueAt, stmtEnd(st, valueAt, True))
        elif t.v == "CURLOPT_POSTFIELDS" or t.v == "CURLOPT_POST" or t.v == "CURLOPT_UPLOAD" or t.v == "CURLOPT_INFILE":
            send = True
        elif t.v == "CURLOPT_CUSTOMREQUEST":
            method = evalRange(st, valueAt, stmtEnd(st, valueAt, True))
    u = url or unknown("url")
    if not request(st, at, method or (lit("POST") if send else None), u, data):
        emitNet(st, at, send or isSendMethod(method), u)


# ------------------------------------------------------------------ #
# Calls that need more than a table                                  #
# ------------------------------------------------------------------ #


def emptyFilter(v):
    return v is None or (v.keys is not None and len(v.keys) == 0) or v.path == "null" or (v.items is not None and not v.lit and len(v.items) == 0)


def modelName(path):
    return lastName(path[1:] if path.startswith("$") else path)


_CAMEL_RE = re.compile(r"([a-z0-9])([A-Z])", re.ASCII)


_ACRONYM_RE = re.compile(r"([A-Z]+)([A-Z][a-z])", re.ASCII)


def kebab(s):
    """snake_case or camelCase to kebab-case."""
    return lowerAscii(_CAMEL_RE.sub(r"\1-\2", _ACRONYM_RE.sub(r"\1-\2", s)).replace("_", "-"))


CLOUD_VERB = re.compile(r"^(?:delete|terminate|remove|purge|deregister|disable|schedule-key-deletion|stop|reboot|put-bucket-(?:policy|acl|lifecycle)|detach|destroy|empty)", re.ASCII)
# These only matter when they set a size to zero.
CLOUD_SCALE = frozenset(("update-service", "update-auto-scaling-group", "set-desired-capacity", "update-nodegroup-config"))


def jsonText(v):
    """A value as JSON text. Names stand for what cannot be read."""
    if v.keys is not None and v.items is not None:
        return "{" + ",".join(jsonString(k) + ":" + jsonText(v.items[i]) for i, k in enumerate(v.keys)) + "}"
    if v.items is not None and not v.lit:
        return "[" + ",".join(jsonText(x) for x in v.items) + "]"
    if v.path == "true" or v.path == "null":
        return v.path
    if v.num:
        return v.s
    return jsonString(argText(v) if v.lit else "$" + v.hole)


def jsonString(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t") + '"'


def awsCall(st, site, service, op, params):
    """An AWS SDK call written as the equivalent aws command. port: params is a list of tuples (k, v)."""
    if "#mock" in st.called:
        return
    verb = kebab(op)
    if not CLOUD_VERB.search(verb) and not (verb in CLOUD_SCALE and any(v.num and v.s == "0" for _, v in params)):
        return
    words = [lit("aws"), lit("s3api" if service == "s3" else service), lit(verb)]
    for k, v in params:
        if k == "...":
            continue
        flag = lit("--" + kebab(k))
        if v.path == "true":
            words.append(flag)
        elif v.path == "null":
            continue
        elif v.keys is not None or (v.items is not None and not v.lit and any(x.keys is not None for x in v.items)):
            words.append(flag)
            words.append(lit(jsonText(v)))
        elif v.items is not None and not v.lit:
            words.append(flag)
            words.extend(v.items)
        else:
            words.append(flag)
            words.append(v)
    emitShell(st, site.start, listOf(words), None)


def callParams(st, site):
    """Named arguments, or the keys of an options object, as parameters."""
    named = [(g.name, evalRange(st, g.a, g.b)) for g in site.args if g.name != ""]
    return named if len(named) > 0 else objParams(_get(posVals(st, site.args), 0))


def objParams(v):
    if v is None or v.keys is None or v.items is None:
        return []
    return [(k, v.items[i]) for i, k in enumerate(v.keys)]


_BOTO_CLIENTS = frozenset(("boto3.client()", "boto3.Session().client()", "boto3.session.Session().client()"))
_BOTO_SENDS = frozenset(("put_object", "upload_file", "upload_fileobj", "send_message", "publish"))
_BOTO_OBJECTS_RE = re.compile(r"\.(?:objects|object_versions)(?:\.(?:all|filter|limit)\(\))?\.delete\Z", re.ASCII)
_BOTO_PUT_RE = re.compile(r"\.(?:put_object|upload_file|put|upload_fileobj)\Z", re.ASCII)
_AWS_V3_RE = re.compile(r"^@aws-sdk/client-([a-z0-9-]+)\.([A-Za-z0-9]+)Command\Z", re.ASCII)
_AWS_V2_RE = re.compile(r"^(?:aws-sdk|AWS)\.([A-Za-z0-9]+)\(\)\.([A-Za-z0-9]+)\Z", re.ASCII)
_AWS_V2C_RE = re.compile(r"^aws-sdk/clients/([a-z0-9]+)\(\)\.([A-Za-z0-9]+)\Z", re.ASCII)
_K8S_RE = re.compile(r"^kubernetes\.client\.[A-Za-z0-9]+\(\)\.delete_(?:collection_)?(?:namespaced_)?([a-z_]+)\Z", re.ASCII)
_OCTOKIT_RE = re.compile(r"(?:^|\.)repos\.delete\Z", re.ASCII)


# One SDK call: last name, canonical path, option that must be on, and the command or SQL it stands for.
# port: a rule is a tuple (re, when, text).
SDK = {}


def addSdk(names, regex, when, text):
    r = re.compile(regex, re.ASCII)
    for n in names.split(" "):
        SDK.setdefault(n, []).append((r, when, text))


# {0} is the first argument, {name} a named one, {^} the first argument of the call before, {^^} of the one before that,
# {^name} a named argument of the call before, {@} the loop item. {a|b} takes the first that is there.
# "[]" in a path is an item of the list before it. Text that starts with a capital is SQL.
addSdk("delete", r"^boto3\.resource\(\)\.Table\(\)\.delete\Z", "", "aws dynamodb delete-table --table-name {^}")
addSdk("terminate", r"^boto3\.resource\(\)\.(?:Instance|instances\.(?:all|filter))\(\)(?:\.\[\])?\.terminate\Z", "", "aws ec2 terminate-instances --instance-ids {^InstanceIds|^|instances}")
addSdk("stop", r"^boto3\.resource\(\)\.(?:Instance|instances\.(?:all|filter))\(\)(?:\.\[\])?\.stop\Z", "", "aws ec2 stop-instances --instance-ids {^InstanceIds|^|instances}")
addSdk("terminate", r"^boto3\.resource\(\)\.instances(?:\.limit\(\))?(?:\.\[\])?\.terminate\Z", "", "aws ec2 terminate-instances --instance-ids {instances}")
addSdk("stop", r"^boto3\.resource\(\)\.instances(?:\.limit\(\))?(?:\.\[\])?\.stop\Z", "", "aws ec2 stop-instances --instance-ids {instances}")
addSdk("delete", r"^(?:google\.cloud\.storage\.Client\(\)\.(?:get_)?|@google-cloud/storage\.Storage\(\)\.)bucket\(\)\.delete\Z", "force", "gcloud storage rm --recursive gs://{^}")
addSdk("delete", r"^(?:google\.cloud\.storage\.Client\(\)\.(?:get_)?|@google-cloud/storage\.Storage\(\)\.)bucket\(\)\.delete\Z", "", "gcloud storage buckets delete gs://{^}")
addSdk("delete", r"^google\.cloud\.storage\.Client\(\)\.list_blobs\(\)\.\[\]\.delete\Z", "", "gcloud storage rm --recursive gs://{^}")
addSdk("delete", r"^google\.cloud\.storage\.Client\(\)\.(?:get_)?bucket\(\)\.list_blobs\(\)\.\[\]\.delete\Z", "", "gcloud storage rm --recursive gs://{^^}/{^prefix|}")
addSdk("delete_blobs deleteFiles", r"^(?:google\.cloud\.storage\.Client\(\)\.(?:get_)?|@google-cloud/storage\.Storage\(\)\.)bucket\(\)\.[a-zA-Z_]+\Z", "", "gcloud storage rm --recursive gs://{^}/{prefix|}")
addSdk("delete_dataset", r"^google\.cloud\.bigquery\.Client\(\)\.delete_dataset\Z", "delete_contents", "bq rm -r -f {0|dataset}")
addSdk("delete_dataset", r"^google\.cloud\.bigquery\.Client\(\)\.delete_dataset\Z", "", "bq rm -f {0|dataset}")
addSdk("delete_table", r"^google\.cloud\.bigquery\.Client\(\)\.delete_table\Z", "", "bq rm -f -t {0|table}")
addSdk("delete", r"^@google-cloud/bigquery\.BigQuery\(\)\.dataset\(\)\.delete\Z", "force", "bq rm -r -f {^}")
addSdk("delete", r"^@google-cloud/bigquery\.BigQuery\(\)\.dataset\(\)\.delete\Z", "", "bq rm -f {^}")
addSdk("delete", r"^@google-cloud/bigquery\.BigQuery\(\)\.dataset\(\)\.table\(\)\.delete\Z", "", "bq rm -f -t {^^}.{^}")
addSdk("delete", r"^(?:@google-cloud/compute|google\.cloud\.compute_v1|google\.cloud\.compute)\.InstancesClient\(\)\.delete\Z", "", "gcloud compute instances delete {instance} --zone {zone} --project {project}")
addSdk("begin_delete delete", r"^azure\.mgmt\.[a-z.]+\.[A-Za-z]+\(\)\.resource_groups\.(?:begin_)?delete\Z", "", "az group delete -n {0|resource_group_name}")
addSdk("begin_delete", r"^azure\.mgmt\.[a-z.]+\.[A-Za-z]+\(\)\.virtual_machines\.begin_delete\Z", "", "az vm delete -g {0|resource_group_name} -n {1|vm_name}")
addSdk("begin_delete", r"^azure\.mgmt\.sql\.[A-Za-z]+\(\)\.databases\.begin_delete\Z", "", "az sql db delete -g {0|resource_group_name} -s {1|server_name} -n {2|database_name}")
addSdk("begin_delete", r"^azure\.mgmt\.sql\.[A-Za-z]+\(\)\.servers\.begin_delete\Z", "", "az sql server delete -g {0|resource_group_name} -n {1|server_name}")
addSdk("delete", r"^azure\.mgmt\.keyvault\.[A-Za-z]+\(\)\.vaults\.delete\Z", "", "az keyvault delete -g {0|resource_group_name} -n {1|vault_name}")
addSdk("begin_purge_deleted", r"^azure\.mgmt\.keyvault\.[A-Za-z]+\(\)\.vaults\.begin_purge_deleted\Z", "", "az keyvault purge -n {0|vault_name}")
addSdk("delete", r"^azure\.mgmt\.storage\.[A-Za-z]+\(\)\.storage_accounts\.delete\Z", "", "az storage account delete -g {0|resource_group_name} -n {1|account_name}")
addSdk("begin_delete", r"^azure\.mgmt\.containerservice\.[A-Za-z]+\(\)\.managed_clusters\.begin_delete\Z", "", "az aks delete -g {0|resource_group_name} -n {1|resource_name}")
addSdk("delete_container deleteContainer", r"^(?:azure\.storage\.blob|@azure/storage-blob)\.BlobServiceClient(?:\.[A-Za-z_]+)?\(\)\.delete_?[cC]ontainer\Z", "", "az storage container delete -n {0|container}")
addSdk("remove", r"^docker\.(?:from_env|DockerClient)\(\)\.volumes\.get\(\)\.remove\Z", "", "docker volume rm {^}")
addSdk("remove", r"^docker\.(?:from_env|DockerClient)\(\)\.volumes\.list\(\)\.\[\]\.remove\Z", "", "docker volume rm {@}")
addSdk("prune", r"^docker\.(?:from_env|DockerClient)\(\)\.volumes\.prune\Z", "", "docker volume prune -f")
addSdk("destroy", r"^(?:pulumi\.automation|@pulumi/pulumi/automation)\.[A-Za-z_.]*[sS]tack\(\)\.destroy\Z", "", "pulumi destroy --yes --stack {^stack_name|^stackName|^|stack}")
addSdk("destroy", r"^digitalocean\.Droplet\(\)\.destroy\Z", "", "doctl compute droplet delete {^id|droplet} --force")
addSdk("destroy", r"^digitalocean\.Manager\(\)\.get_(?:all_droplets|droplet)\(\)(?:\.\[\])?\.destroy\Z", "", "doctl compute droplet delete {^droplet_id|@|droplet} --force")
addSdk("destroy_node", r"^libcloud\.", "", "openstack server delete {0|node}")
addSdk("destroy_volume", r"^libcloud\.", "", "openstack volume delete {0|volume}")
addSdk("delete", r"^cloudflare(?:\.Cloudflare)?\(\)\.zones\.delete\Z", "", "curl -X DELETE https://api.cloudflare.com/client/v4/zones/{zone_id}")
addSdk("delete", r"^cloudflare(?:\.Cloudflare)?\(\)\.dns\.records\.delete\Z", "", "curl -X DELETE https://api.cloudflare.com/client/v4/zones/{zone_id}/dns_records/{0}")
addSdk("delete! delete", r"^Aws\.S3\.(?:Resource\.new\(\)\.bucket\(\)|Bucket\.new\(\))\.delete!?\Z", "", "aws s3 rb s3://{^} --force")
addSdk("clear!", r"^Aws\.S3\.(?:Resource\.new\(\)\.bucket\(\)|Bucket\.new\(\))\.clear!\Z", "", "aws s3 rm s3://{^} --recursive")
addSdk("delete", r"^(?:elasticsearch|opensearchpy|@elastic/elasticsearch|@opensearch-project/opensearch)\.[A-Za-z]+\(\)\.indices\.delete\Z", "", "DROP TABLE {index|0}")
addSdk("delete", r"^(?:pinecone|@pinecone-database/pinecone)\.(?:Pinecone\(\)\.)?[iI]ndex\(\)\.delete\Z", "delete_all", "DELETE FROM {^}")
addSdk("deleteAll", r"^@pinecone-database/pinecone\.Pinecone\(\)\.[iI]ndex\(\)\.deleteAll\Z", "", "DELETE FROM {^}")
addSdk("delete_index deleteIndex", r"^(?:pinecone|@pinecone-database/pinecone)\.", "", "DROP TABLE {0|name}")
addSdk("delete_collection deleteCollection", r"^(?:chromadb|qdrant_client|@qdrant/js-client-rest)\.", "", "DROP TABLE {0|collection_name|name}")
addSdk("drop_collection", r"^pymilvus\.", "", "DROP TABLE {0|collection_name}")
addSdk("reset", r"^chromadb\.[A-Za-z]+\(\)\.reset\Z", "", "DROP DATABASE chroma")
# code hosting
addSdk("edit", r"\.get_git_ref\(\)\.edit\Z", "force|1", "gh api -X PATCH repos/{^^}/git/refs/{^} -F force=true")
addSdk("edit", r"\.get_git_ref\(\)\.edit\Z", "", "gh api -X PATCH repos/{^^}/git/refs/{^} -f sha={0|sha}")
addSdk("delete", r"\.(?:get_git_ref|repository\(\)\.ref)\(\)\.delete\Z", "", "gh api -X DELETE repos/{^^}/git/refs/{^}")
addSdk("delete_release", r"\.get_(?:latest_)?release\(\)\.delete_release\Z", "", "gh api -X DELETE repos/{^^}/releases/{^|latest}")
addSdk("delete_release", r"\.get_releases\(\)\.\[\]\.delete_release\Z", "", "gh api -X DELETE repos/{^^}/releases/{@}")
addSdk("remove_protection", r"\.get_branch\(\)\.remove_protection\Z", "", "gh api -X DELETE repos/{^^}/branches/{^}/protection")
addSdk("delete", r"^github\.Github\(\)\.(?:get_(?:user|organization)\(\)\.)?get_repo\(\)\.delete\Z", "", "gh repo delete {^} --yes")
addSdk("deleteRef", r"(?:^|\.)git\.deleteRef\Z", "", "gh api -X DELETE repos/{owner}/{repo}/git/refs/{ref}")
addSdk("updateRef", r"(?:^|\.)git\.updateRef\Z", "force", "gh api -X PATCH repos/{owner}/{repo}/git/refs/{ref} -F force=true")
addSdk("updateRef", r"(?:^|\.)git\.updateRef\Z", "", "gh api -X PATCH repos/{owner}/{repo}/git/refs/{ref} -f sha={sha}")
addSdk("deleteRelease", r"(?:^|\.)repos\.deleteRelease\Z", "", "gh api -X DELETE repos/{owner}/{repo}/releases/{release_id}")
addSdk("deleteBranchProtection", r"(?:^|\.)repos\.deleteBranchProtection\Z", "", "gh api -X DELETE repos/{owner}/{repo}/branches/{branch}/protection")
addSdk("delete_ref", r"^Octokit\.(?:Client\.new\(\)\.)?delete_ref\Z", "", "gh api -X DELETE repos/{0}/git/refs/{1}")
addSdk("delete_branch", r"^Octokit\.(?:Client\.new\(\)\.)?delete_branch\Z", "", "gh api -X DELETE repos/{0}/git/refs/heads/{1}")
addSdk("update_ref", r"^Octokit\.(?:Client\.new\(\)\.)?update_ref\Z", "force|3", "gh api -X PATCH repos/{0}/git/refs/{1} -F force=true")
addSdk("delete_repository delete_repo", r"^Octokit\.(?:Client\.new\(\)\.)?delete_repo(?:sitory)?\Z", "", "gh repo delete {0} --yes")
addSdk("delete_branch", r"^Gitlab\.(?:(?:client|Client\.new)\(\)\.)?delete_branch\Z", "", "glab api -X DELETE projects/{0}/repository/branches/{1}")
addSdk("delete_project", r"^Gitlab\.(?:(?:client|Client\.new)\(\)\.)?delete_project\Z", "", "glab api -X DELETE projects/{0}")
addSdk("delete", r"(?:^|\.)(?:project|proj|p|get\(\))\.branches\.delete\Z", "", "glab api -X DELETE projects/:fullpath/repository/branches/{0|name}")
addSdk("delete", r"(?:^|\.)protectedbranches\.delete\Z", "", "glab api -X DELETE projects/:fullpath/protected_branches/{0|name}")
addSdk("delete", r"^gitlab\.[A-Za-z_.]+\(\)\.projects\.delete\Z", "", "glab api -X DELETE projects/{0|id}")
addSdk("delete", r"^gitlab\.[A-Za-z_.]+\(\)\.projects\.get\(\)\.delete\Z", "", "glab api -X DELETE projects/{^}")
addSdk("remove", r"^@gitbeaker/[a-z]+\.[A-Za-z]+\(\)\.Branches\.remove\Z", "", "glab api -X DELETE projects/{0}/repository/branches/{1}")
addSdk("remove", r"^@gitbeaker/[a-z]+\.[A-Za-z]+\(\)\.Projects\.remove\Z", "", "glab api -X DELETE projects/{0}")
addSdk("unprotect", r"^@gitbeaker/[a-z]+\.[A-Za-z]+\(\)\.ProtectedBranches\.unprotect\Z", "", "glab api -X DELETE projects/{0}/protected_branches/{1}")
# replaces the whole history of the branch on the server
addSdk("super_squash_history", r"^huggingface_hub\.", "+branch", "git push --force https://huggingface.co/{0|repo_id} {branch}")
addSdk("super_squash_history", r"^huggingface_hub\.", "", "git push --force https://huggingface.co/{0|repo_id} main")


def callBefore(st, v):
    """The call before v on its chain: get(x) for get(x).list()."""
    if v is None or v.call < 2 or not isP(st, v.call, "("):
        return None
    start = calleeStart(st, v.call)
    return evalRange(st, start, v.call - 2) if tk(st, v.call - 2).t == "m" and v.call - 2 > start else None


def loopSource(st, name, pos):
    """The list a loop variable walks over, or None."""
    found = None
    for k in st.byName.get(name) or []:
        st.steps -= 1
        b = st.binds[k]
        if b.kind == "elem" and (found is None or b.pos <= pos):
            found = b
    return None if found is None else evalRange(st, found.a, found.b)


def sdkValue(st, site, names):
    """Value of one {...} of an SDK rule."""
    vals = posVals(st, site.args)
    last = "VALUE"
    for n0 in names.split("|"):
        if n0 == "":
            return lit("")
        n = n0
        v = None
        recv = site.recv
        args = site.args
        if n == "@":
            return unknown(tk(st, site.start).v if tk(st, site.start).t == "id" else "item")
        if n.startswith("^"):
            if n.startswith("^^"):
                recv = callBefore(st, recv)
                n = n[1:]
            args = callArgs(st, recv) if recv is not None else []
            n = n[1:]
            v = _get(posVals(st, args), 0) if n == "" else kw(st, args, n)
            if n == "" and v is not None and v.keys is not None:
                v = None
        elif isDigit(n[:1]):
            v = _get(vals, int(n))
            if v is not None and v.keys is not None:
                v = None
        else:
            v = kw(st, args, n)
        if v is not None and v.path != "null":
            return v
        if n != "" and not isDigit(n[:1]):
            last = n
    return unknown(last)


_SQL_NAME_RE = re.compile(r"^[A-Za-z0-9_.]+\Z", re.ASCII)


def sqlName(v):
    """A name for SQL text."""
    if v.items is not None and not v.lit:
        return ", ".join(sqlName(x) for x in v.items) or "t"
    if not v.lit:
        return modelName(v.path or v.hole) or "t"
    s = argText(v)
    return s if _SQL_NAME_RE.search(s) else '"' + s.replace('"', "") + '"'


_BOTO_SESSION_RE = re.compile(r"^boto3\.(?:session\.)?Session\(\)\.", re.ASCII)


def isOn(st, site, names):
    """One of the options a rule asks for is on. A digit is a position, "+name" only asks that it is given."""
    vals = posVals(st, site.args)
    if names.startswith("+"):
        return kw(st, site.args, names[1:]) is not None
    return any(truthy(_get(vals, int(n)) if isDigit(n) else kw(st, site.args, n)) for n in names.split("|"))


def sdkCall(st, given, name):
    """A call of a cloud or database SDK that has a rule."""
    site = given
    rules = SDK.get(name)
    if rules is None:
        return False
    path = site.path
    first = tk(st, site.start)
    if first.t == "id" and site.recv is not None and path == lastName(first.v) + "." + name:
        # for v in volumes.list(): v.remove()
        from_ = loopSource(st, first.v, first.pos)
        if from_ is not None and from_.path != "":
            path = from_.path + ".[]." + name
            site = Site(site.start, site.open, site.path, from_, site.args)
    path = _BOTO_SESSION_RE.sub("boto3.", path, count=1)
    for regex, when, text in rules:
        if not regex.search(path) or (when != "" and not isOn(st, site, when)):
            continue
        if path.startswith("boto3.") and "#mock" in st.called:
            return True
        sql = text[:1] != lowerAscii(text[:1])
        words = []
        for w in text.split(" "):
            v = None
            rest = w
            while rest != "":
                o = rest.find("{")
                c = rest.find("}")
                lead = rest if o < 0 else rest[:o]
                if lead != "":
                    v = concat(v, lit(lead)) if v is not None else lit(lead)
                if o < 0:
                    break
                x = sdkValue(st, site, rest[o + 1:c])
                if sql:
                    x = lit(sqlName(x))
                v = concat(v, x) if v is not None else x
                rest = rest[c + 1:]
            if v is not None and v.lit and w.endswith("prefix|}") and v.s.endswith("/"):
                v = withText(v, v.s[:-1])
            if v is not None and v.items is not None and not v.lit:
                words.extend(v.items)
            elif v is not None:
                words.append(v)
        if sql:
            synthSql(st, site, " ".join(textOf(x) for x in words))
        else:
            emitShell(st, site.start, listOf(words), None)
        return True
    return False


_AWS_V3S_RE = re.compile(r"^@aws-sdk/(?:client|lib)-([a-z0-9-]+)\.[A-Za-z0-9]+\(\)\.([a-z][A-Za-z0-9]+)\Z", re.ASCII)
_AWS_RB_RE = re.compile(r"^Aws\.([A-Za-z0-9]+)\.Client\.new\(\)\.([a-z_0-9]+)\Z", re.ASCII)
_AWS_PHP_RE = re.compile(r"(?:^|\.)([a-z0-9]+)client\(\)\.[a-z]+\Z", re.ASCII)
_K8S_NODE_RE = re.compile(r"^@kubernetes/client-node\.(?:[A-Za-z0-9]+\(\)\.)*delete(Collection)?(?:Namespaced)?([A-Z][A-Za-z]*)\Z", re.ASCII)
_FIRESTORE_RE = re.compile(r"firestore(?:\.Client|\.Firestore)?\(\)\.recursive_?[dD]elete\Z", re.ASCII)


GIT_VERB = re.compile(r"^(?:push|reset|clean|checkout|branch|rebase|filter-branch|filter-repo|update-ref|reflog|gc|stash|tag|restore|rm|worktree|switch|remote|config|merge|pull|fetch|commit|submodule|update-index)\Z", re.ASCII)
_GIT_FLAG_RE = re.compile(r"^-|^(?:force|delete|mirror|all|tags|prune|hard|f|d|x|D|B|C|force_with_lease)\Z", re.ASCII)
_PY_GIT_RE = re.compile(r"^(?:sh\.git|git\.(?:repo\.)?Repo(?:\.[a-z_]+)?\(\)\.git|git\.(?:cmd\.)?Git\(\))\.[a-z_]+\Z", re.ASCII)
_ANY_GIT_RE = re.compile(r"\.git\.[a-z_]+\Z", re.ASCII)
_REMOTE_PUSH_RE = re.compile(r"(?:^|\.)(?:remotes(?:\(\))?\.[A-Za-z0-9_-]+|(?:get_|create_|lookup_)?[rR]emote\(\)|getRemote\(\)|Remote\.lookup\(\))\.push\Z", re.ASCII)
_REMOTE_NAME_RE = re.compile(r"\.?remotes(?:\(\))?\.([A-Za-z0-9_-]+)\.push\Z", re.ASCII)
_PHP_GIT_RE = re.compile(r"git(?:\(\))?\.open\(\)\.[a-z]+\Z", re.ASCII)
_GIT_MODE_RE = re.compile(r"\.(?:HARD|FORCE)\Z", re.ASCII)
_RB_GIT_RE = re.compile(r"^Git\.(?:open|clone|init|bare)\(\)\.(?:push|reset_hard|clean)\Z", re.ASCII)
_PL_GIT_RE = re.compile(r"^Git\.(?:Repository\.new\(\)\.(?:run|command)|(?:repository\(\)\.)?command(?:_[a-z_]+)?)\Z", re.ASCII)


def gitFlags(st, site):
    """Named arguments and an options object as flags: force=True is --force, {'--force': null} is --force."""
    params = [(g.name, evalRange(st, g.a, g.b)) for g in site.args if g.name != ""]
    for v in posVals(st, site.args):
        params.extend(objParams(v))
    out = []
    for k, v in params:
        if k == "..." or not _GIT_FLAG_RE.search(k):
            continue
        flag = k if k.startswith("-") else ("-" if len(k) == 1 else "--") + k.replace("_", "-")
        if truthy(v) or (k.startswith("-") and v.path == "null"):
            out.append(lit(flag))
        elif v.lit and not v.num and v.s != "":
            out.append(lit(flag))
            out.append(v)
    return out


def gitCall(st, site, name):
    """A call of a git library, written as the git command."""
    path = site.path
    lang = st.lang
    vals = posVals(st, site.args)

    def flat(list_):
        return joinWords(list_).items or []

    verb = kebab(name)
    words = None
    if lang == "python" and (_PY_GIT_RE.search(path) or (GIT_VERB.search(verb) and _ANY_GIT_RE.search(path))):
        words = [lit(verb)] + gitFlags(st, site) + flat(vals)
    elif name == "push" and _REMOTE_PUSH_RE.search(path):
        m = _REMOTE_NAME_RE.search(path)
        given = None
        if not m and site.recv is not None:
            named = [v for v in posVals(st, callArgs(st, site.recv)) if v.lit]
            given = named[-1] if len(named) > 0 else None
        remote = lit(m.group(1)) if m and not isDigit(m.group(1)[:1]) else given or lit("origin")
        refs = kw(st, site.args, "refspec") or kw(st, site.args, "refspecs")
        words = [lit("push")] + gitFlags(st, site) + [remote] + (flat([refs]) if refs is not None else flat(vals))
    elif lang == "php" and _PHP_GIT_RE.search(path) and GIT_VERB.search(verb):
        words = [lit(verb)] + flat(vals)
    elif path == "dulwich.porcelain.push":
        refs = _get(vals, 2) or kw(st, site.args, "refspecs")
        words = [lit("push")] + gitFlags(st, site) + [_get(vals, 1) or kw(st, site.args, "remote_location") or lit("origin")] + (flat([refs]) if refs is not None else [])
    elif path == "git_filter_repo.FilteringOptions.parse_args":
        words = [lit("filter-repo")] + flat(vals)
    elif lang == "node" and path.startswith("simple-git"):
        if name == "raw":
            words = flat(vals)
        elif GIT_VERB.search(verb):
            x = _get(vals, 0)
            rest = vals
            mode = []
            if x is not None and (name == "reset" or name == "clean"):
                # reset('hard'), reset(ResetMode.HARD), clean('fd'), clean(CleanOptions.FORCE)
                if x.lit and x.items is None and not x.s.startswith("-"):
                    mode.append(lit(("--" if name == "reset" else "-") + x.s))
                elif _GIT_MODE_RE.search(x.path):
                    mode.append(lit("--hard" if name == "reset" else "-f"))
                if len(mode) > 0:
                    rest = vals[1:]
            words = [lit(verb)] + mode + gitFlags(st, site) + flat(rest)
    elif path == "isomorphic-git.push":
        ref = kw(st, site.args, "ref")
        to = kw(st, site.args, "remoteRef")
        words = [lit("push")] + gitFlags(st, site) + [kw(st, site.args, "remote") or kw(st, site.args, "url") or lit("origin")]
        if ref is not None or to is not None:
            words.append(concatAll([ref, to], ":") if ref is not None and to is not None else ref or to)
    elif lang == "ruby" and _RB_GIT_RE.search(path):
        words = [lit("reset"), lit("--hard")] if name == "reset_hard" else [lit(name)]
        words = words + gitFlags(st, site) + flat(vals)
    elif lang == "perl" and _PL_GIT_RE.search(path):
        words = flat(vals)
    if words is None or len(words) == 0:
        return False
    emitShell(st, site.start, listOf([lit("git")] + words), None)
    return True


PAYS = {
    "transfer": "transfers", "payout": "payouts", "charge": "charges", "refund": "refunds", "topup": "topups", "paymentintent": "payment_intents", "invoice": "invoices",
}
_ROUTE_RE = re.compile(r"^(DELETE|PATCH|PUT|POST) /([A-Za-z][^\n\r\u2028\u2029]*)\Z", re.ASCII)
_CLOUDFLARE_RE = re.compile(r"^cloudflare(?:\.Cloudflare)?\(\)\.(?:request|delete|post|put|patch)\Z", re.ASCII)
_PAY_RE = re.compile(r"^(?:@?stripe(?:\.stripe(?:client)?)?(?:\.new)?(?:\(\))?)\.(?:v1\.)?([a-z_]+)\.(create|pay|capture|confirm)\Z", re.ASCII)
_PLURAL_RE = re.compile(r"s\Z", re.ASCII)
_PAY_KEY_RE = re.compile(r"^[sr]k_(?:test|live)_", re.ASCII)
_PAGE_REQUEST_RE = re.compile(r"(?:^|\.)request(?:\.new_?[cC]ontext\(\))?\.(?:post|put|patch|delete|fetch|get)\Z", re.ASCII)


def apiCall(st, site, name):
    """Calls of web API clients, written as the request they send."""
    at = site.start
    path = site.path
    vals = posVals(st, site.args)
    x = _get(vals, 0)
    route = _ROUTE_RE.search(x.s) if name == "request" and x is not None and x.lit and x.items is None else None
    if route:
        # octokit.request('DELETE /repos/{owner}/{repo}', { owner, repo })
        params = objParams(_get(vals, 1))
        used = set()
        url = lit("")
        rest = route.group(2)
        while rest != "":
            o = rest.find("{")
            c = rest.find("}", max(o, 0))
            if o < 0 or c < 0:
                break
            key = rest[o + 1:c]
            v = next((q[1] for q in params if q[0] == key), None)
            used.add(key)
            url = concatAll([url, lit(rest[:o]), v if v is not None else unknown(key)], "")
            rest = rest[c + 1:]
        url = concat(url, lit(rest))
        if x.dyn:
            url.dyn = True
        words = [lit("gh"), lit("api"), lit("-X"), lit(route.group(1)), url]
        if route.group(1) != "DELETE":
            for k, v in params:
                if k in used or k == "headers" or k == "..." or v.keys is not None or v.items is not None:
                    continue
                raw = v.path == "true" or v.path == "false" or v.num
                words.append(lit("-F" if raw else "-f"))
                words.append(concatAll([lit(k + "="), lit(v.path) if raw and not v.num else v], ""))
        emitShell(st, at, listOf(words), None)
        return True
    if _CLOUDFLARE_RE.search(path):
        opts = x if name == "request" else _get(vals, 1)
        to = objGet(opts, "path") if name == "request" else x
        if to is None:
            return False
        url = concat(lit("https://api.cloudflare.com/client/v4"), to)
        method = objGet(opts, "method") if name == "request" else lit(name)
        if not request(st, at, method, url, objGet(opts, "body")):
            emitNet(st, at, isSendMethod(method), url)
        return True
    pay = _PAY_RE.search(lowerAscii(path))
    what = PAYS.get(_PLURAL_RE.sub("", pay.group(1).replace("_", ""), count=1)) if pay else None
    if pay and what is not None:
        act = pay.group(2)
        # an intent or an invoice that is only created takes no money yet
        if act == "create" and (what == "invoices" or (what == "payment_intents" and not truthy(kw(st, site.args, "confirm")))):
            return False
        if act == "create":
            url = lit("https://api.stripe.com/v1/" + what)
        else:
            url = concatAll([lit("https://api.stripe.com/v1/" + what + "/"), x if x is not None and x.keys is None else unknown("id"), lit("/" + act)], "")
        words = [lit("curl"), lit("-X"), lit("POST"), url]
        key = next((t for t in st.toks[:4000] if t.t == "str" and _PAY_KEY_RE.search(plain(t))), None)
        if key is not None:
            words.append(lit("-u"))
            words.append(lit(plain(key) + ":"))
        params = callParams(st, site)
        body = listOf([v for _k, v in params])
        body.keys = [k for k, _v in params]
        if len(body.keys) > 0:
            words.append(lit("--data"))
            words.append(lit(jsonText(body)))
        emitShell(st, at, listOf(words), None)
        return True
    if _PAGE_REQUEST_RE.search(path) and x is not None and x.lit and _HTTP_RE.match(x.s):
        # page.request of a browser test
        method = kw(st, site.args, "method") if name == "fetch" else lit(name)
        body = kw(st, site.args, "data") or kw(st, site.args, "form") or kw(st, site.args, "multipart")
        if not request(st, at, method, x, bodyOf(st, body)):
            emitNet(st, at, isSendMethod(method) or body is not None, x)
        return True
    return False


def cloudCall(st, site, name):
    path = site.path
    vals = posVals(st, site.args)
    x = _get(vals, 0)
    # getattr(client, 'delete_bucket')(...) has the client inside the call before
    got = site.recv is None and isP(st, site.open - 1, ")") and path[:max(0, len(path) - len(name) - 1)] in _BOTO_CLIENTS
    client = _get(posVals(st, argsIn(st, matchOf(st, site.open - 1) + 1, site.open - 1)), 0) if got else site.recv
    if client is not None and client.path in _BOTO_CLIENTS:
        service = _get(posVals(st, callArgs(st, client)), 0)
        sname = service.s if service is not None and service.lit else "service"
        if name in _BOTO_SENDS:
            if name == "upload_file" and x is not None:
                emitPath(st, site.start, "fs_read", x, False)
            b = (
                kw(st, site.args, "Bucket") or kw(st, site.args, "QueueUrl") or kw(st, site.args, "TopicArn")
                or (_get(vals, 1) if name.startswith("upload") else None) or unknown("bucket")
            )
            emitNet(st, site.start, True, b)
            return True
        if name == "download_file" or name == "get_object":
            emitNet(st, site.start, False, kw(st, site.args, "Bucket") or x or unknown("bucket"))
            if name == "download_file" and len(vals) > 2:
                emitPath(st, site.start, "fs_write", vals[2], False)
            return True
        awsCall(st, site, sname, name, callParams(st, site))
        return True
    if path.startswith("boto3.resource().") and name != "delete_item":
        if "#mock" in st.called:
            return True
        # boto3.resource('s3').Bucket('x').objects.all().delete()
        bucket = None
        for i in range(site.start, site.open):
            if isId(st, i, "Bucket") and isP(st, i + 1, "("):
                bucket = _get(posVals(st, argsIn(st, i + 2, matchOf(st, i + 1))), 0)
        if bucket is None and site.recv is not None and site.recv.path.endswith(".Bucket()"):
            bucket = _get(posVals(st, callArgs(st, site.recv)), 0)
        if bucket is None:
            bucket = bucketBefore(st, site.start)
        b = bucket or unknown("bucket")
        if _BOTO_OBJECTS_RE.search(path):
            prefix = kw(st, callArgs(st, site.recv), "Prefix") if ".filter()" in path and site.recv is not None else None
            target = concatAll([lit("s3://"), b, lit("/"), prefix], "") if prefix is not None else concat(lit("s3://"), b)
            emitShell(st, site.start, listOf([lit("aws"), lit("s3"), lit("rm"), target, lit("--recursive")]), None)
        elif path.endswith(".Bucket().delete"):
            emitShell(st, site.start, listOf([lit("aws"), lit("s3"), lit("rb"), concat(lit("s3://"), b)]), None)
        elif _BOTO_PUT_RE.search(path):
            emitNet(st, site.start, True, b)
        return True
    v3 = _AWS_V3_RE.search(path)
    if v3:
        if v3.group(2) == "PutObject":
            emitNet(st, site.start, True, objGet(x, "Bucket") or unknown("bucket"))
        else:
            awsCall(st, site, v3.group(1), v3.group(2), objParams(x))
        return True
    v2 = _AWS_V2_RE.search(path) or _AWS_V2C_RE.search(path)
    if v2:
        if v2.group(2) == "putObject" or v2.group(2) == "upload":
            emitNet(st, site.start, True, objGet(x, "Bucket") or unknown("bucket"))
        else:
            awsCall(st, site, lowerAscii(v2.group(1)), v2.group(2), objParams(x))
        return True
    v3s = _AWS_V3S_RE.search(path)
    if v3s and v3s.group(2) != "destroy" and v3s.group(2) != "send":
        if v3s.group(2) == "putObject":
            emitNet(st, site.start, True, objGet(x, "Bucket") or unknown("bucket"))
        else:
            awsCall(st, site, v3s.group(1), v3s.group(2), objParams(x))
        return True
    rb = _AWS_RB_RE.search(path)
    if rb:
        if rb.group(2) == "put_object":
            emitNet(st, site.start, True, kw(st, site.args, "bucket") or unknown("bucket"))
        else:
            awsCall(st, site, lowerAscii(rb.group(1)), rb.group(2), callParams(st, site))
        return True
    # php names have no case here, so the operation comes from the source
    php = _AWS_PHP_RE.search(path) if st.lang == "php" and "#aws" in st.called else None
    if php:
        op = tk(st, site.open - 1).v
        if lowerAscii(op) == "putobject":
            emitNet(st, site.start, True, objGet(x, "Bucket") or unknown("bucket"))
        else:
            awsCall(st, site, php.group(1), op, objParams(x))
        return True
    # kubernetes client
    kn = _K8S_NODE_RE.search(path)
    if kn:
        nm = x if x is not None and x.keys is None else objGet(x, "name")
        ns = objGet(x, "namespace") if x is not None and x.keys is not None else None if kn.group(1) else _get(vals, 1)
        words = [lit("kubectl"), lit("delete"), lit(lowerAscii(kn.group(2))), lit("--all") if kn.group(1) else nm or unknown("name")]
        if kn.group(1) and x is not None and x.keys is None:
            words.append(lit("-n"))
            words.append(x)
        elif ns is not None and ns.keys is None and "Namespaced" in path:
            words.append(lit("-n"))
            words.append(ns)
        emitShell(st, site.start, listOf(words), None)
        return True
    k8 = _K8S_RE.search(path)
    if k8:
        nm = x or kw(st, site.args, "name")
        ns = _get(vals, 0 if "delete_collection_" in path else 1) or kw(st, site.args, "namespace") if "namespaced_" in path else None
        words = [lit("kubectl"), lit("delete"), lit(k8.group(1).replace("_", ""))]
        if "delete_collection_" in path:
            words.append(lit("--all"))
        elif nm is not None:
            words.append(nm)
        if ns is not None:
            words.append(lit("-n"))
            words.append(ns)
        emitShell(st, site.start, listOf(words), None)
        return True
    # octokit
    if x is not None and x.keys is not None and _OCTOKIT_RE.search(path):
        o = objGet(x, "owner") or unknown("owner")
        r = objGet(x, "repo") or unknown("repo")
        emitShell(st, site.start, listOf([lit("gh"), lit("repo"), lit("delete"), concatAll([o, lit("/"), r], "")]), None)
        return True
    if x is not None and _FIRESTORE_RE.search(path):
        before = callBefore(st, x)
        own = _get(posVals(st, callArgs(st, x)), 0)
        target = own or unknown(tk(st, site.args[0].a).v)
        if x.path.endswith(".doc()") or x.path.endswith(".document()"):
            target = concatAll([(_get(posVals(st, callArgs(st, before)), 0) if before is not None else None) or unknown("collection"), target], "/")
        emitShell(st, site.start, listOf([lit("firebase"), lit("firestore:delete"), target, lit("--recursive")]), None)
        return True
    return False


def bucketBefore(st, at):
    v = findBind(st, tk(st, at).v, tk(st, at).pos) if tk(st, at).t == "id" else -1
    if v < 0:
        return None
    b = st.binds[v]
    for i in range(b.a, b.b):
        if isId(st, i, "Bucket") and isP(st, i + 1, "("):
            return _get(posVals(st, argsIn(st, i + 2, matchOf(st, i + 1))), 0)
    return None


_DJANGO_RE = re.compile(r"^(?:[A-Za-z0-9_.]*\.)?([A-Za-z0-9_]+)\.(?:objects|query|_default_manager)(?:\.all\(\))?\.(?:delete|_raw_delete)\Z", re.ASCII)
_PEEWEE_RE = re.compile(r"^(?:[A-Za-z0-9_.]*\.)?([A-Za-z0-9_]+)\.delete\(\)\.execute\Z", re.ASCII)
_UPPER_START_RE = re.compile(r"[A-Z]", re.ASCII)
_MONGO_RE = re.compile(r"^(?:pymongo|motor)", re.ASCII)
_MONGO_BASE_RE = re.compile(r"(?:^|\.)(?:db|database|mongo)(?:\.|\[\])", re.ASCII)
_CALL_COMMAND_RE = re.compile(r"(?:^|\.)call_command\Z", re.ASCII)
_SEQUELIZE_RE = re.compile(r"sequelize", re.ASCII | re.IGNORECASE)
_SYNC_DB_RE = re.compile(r"sequelize|^db\Z|database", re.ASCII | re.IGNORECASE)
_KNEX_RE = re.compile(r"(?:^|\.)knex(?:\(\))+\Z", re.ASCII)
_DRIZZLE_RE = re.compile(r"(?:^|\.)(?:db|drizzle\(\)|tx)\Z", re.ASCII)
_RAILS_RE = re.compile(r"^([A-Z][A-Za-z0-9_.]*?)(?:\.(?:all|unscoped)\(\))?\Z", re.ASCII)
_LARAVEL_TABLE_RE = re.compile(r"^(?:[a-z.]*\.)?db\.table\(\)\Z", re.ASCII)
_LARAVEL_DROP_RE = re.compile(r"^(?:[a-z.]*\.)?schema\.drop(?:ifexists)?\Z", re.ASCII)
_LARAVEL_DROPALL_RE = re.compile(r"^(?:[a-z.]*\.)?schema\.dropalltables\Z", re.ASCII)
_FLUSH_NAMES = frozenset(("flushall", "flushdb", "flushAll", "flushDb", "FLUSHALL", "FLUSHDB"))


_MANY_CALL_RE = re.compile(r"^(?:delete|update)_?many\Z", re.ASCII)
_FILTER_ARGS = frozenset(("filter", "where", "query", "spec"))


def filterArg(st, site, x, update):
    """The filter of deleteMany(filter), deleteMany({ where: filter }) or delete_many(filter=...). None when there is none."""
    for g in site.args:
        if g.name in _FILTER_ARGS:
            return evalRange(st, g.a, g.b)
    inner = objGet(x, "where") or objGet(x, "filter")
    if inner is not None:
        return inner
    return None if x is None or (update and objGet(x, "data") is not None) else x


def hiddenFilter(v):
    """The filter holds nothing that can be read."""
    if v.keys is not None:
        return all(k == "..." for k in v.keys)
    return not v.lit and v.items is None


ROW_KEYS = ["id", "_id", "uuid"]
_LISTS_KEYS_RE = re.compile(r"(?:keys|scan_iter|scanIterator|scanStream|scan)\(\)\Z", re.ASCII)
_LISTED_RE = re.compile(r"(?:keys|scan_iter|scanIterator|scanStream)\(\)\Z", re.ASCII)


def everyListed(st, v, arg):
    """The argument of a delete holds the keys of a listing without a filter."""
    from_ = v if _LISTS_KEYS_RE.search(v.path) else None
    i = arg.a
    while i < arg.b and tk(st, i).t == "p":
        i += 1
    if from_ is None and tk(st, i).t == "id":
        from_ = loopSource(st, tk(st, i).v, tk(st, i).pos)
    if from_ is None or not _LISTED_RE.search(from_.path):
        return False
    args = callArgs(st, from_)
    match = kw(st, args, "match") or kw(st, args, "MATCH") or kw(st, args, "pattern") or _get(posVals(st, args), 0)
    return match is None or (match.lit and match.s == "*")


_SUPA_BASE_RE = re.compile(r"(?:^|\.)(?:from_?|table)\(\)\.delete\(\)\Z", re.ASCII)
_KYSELY_RE = re.compile(r"(?:^|\.)deleteFrom\(\)\Z", re.ASCII)
_KYSELY_RET_RE = re.compile(r"(?:^|\.)deleteFrom\(\)\.returning[A-Za-z]*\(\)\Z", re.ASCII)
_GET_REPO_RE = re.compile(r"(?:^|\.)getRepository\(\)\Z", re.ASCII)
_REPO_RE = re.compile(r"(?:^|\.)(?:repo|[A-Za-z]*Repo|[A-Za-z]*[rR]epository)\Z", re.ASCII)
_MANAGER_RE = re.compile(r"(?:^|\.)(?:manager|entityManager)\Z", re.ASCII)
_SPARK_WRITE_RE = re.compile(r"(?:^|\.)write(?:\.|\Z)", re.ASCII)
_DYNAMO_RE = re.compile(r"\.Table\(\)(?:\.batch_writer\(\))?\Z", re.ASCII)
_REDIS_RE = re.compile(r"(?:^|[./])(?:io)?redis(?:\.|\(|\Z)", re.ASCII | re.IGNORECASE)


def _firstOf(st, v):
    """First argument of the call v, or the name t."""
    return (_get(posVals(st, callArgs(st, v)), 0) if v is not None else None) or lit("t")


def wholeTable(st, site, name, vals):
    """Query builders and clients whose chain or options say that every row goes."""
    path = site.path
    base = path[:max(0, len(path) - len(name) - 1)]
    recv = site.recv
    x = _get(vals, 0)
    y = _get(vals, 1)
    # supabase: a delete needs a filter, so scripts give one that is always true
    if name in ("neq", "gt", "gte", "not") and _SUPA_BASE_RE.search(base) and x is not None and x.lit and x.s in ROW_KEYS:
        zero = y is not None and (y.s == "0" or y.s == "-1")
        if not (y is not None and y.s == "is") if name == "not" else name != "neq" and not zero:
            return False
        synthSql(st, site, "DELETE FROM " + sqlName(_firstOf(st, callBefore(st, recv))))
        return True
    if name.startswith("execute") and recv is not None:
        if _KYSELY_RE.search(base):
            synthSql(st, site, "DELETE FROM " + sqlName(_firstOf(st, recv)))
            return True
        if _KYSELY_RET_RE.search(base) or base.endswith(".delete().from()"):
            table = recv if base.endswith(".from()") else callBefore(st, recv)
            synthSql(st, site, "DELETE FROM " + sqlName(_firstOf(st, table)))
            return True
    if name == "clear" and st.lang == "node":
        if _GET_REPO_RE.search(base) and recv is not None:
            synthSql(st, site, "TRUNCATE " + sqlName(_firstOf(st, recv)))
        elif _REPO_RE.search(base):
            synthSql(st, site, "TRUNCATE " + modelName(base))
        elif _MANAGER_RE.search(base) and x is not None:
            synthSql(st, site, "TRUNCATE " + sqlName(x))
        else:
            return False
        return True
    if name == "to_sql":
        mode = kw(st, site.args, "if_exists")
        if mode is None or mode.s != "replace":
            return False
        synthSql(st, site, "DROP TABLE " + sqlName(x or kw(st, site.args, "name") or lit("t")))
        return True
    if name == "saveAsTable" or name == "insertInto" or (name == "jdbc" and _SPARK_WRITE_RE.search(base)):
        mode = kw(st, site.args, "mode")
        over = (mode is not None and mode.s == "overwrite") or truthy(kw(st, site.args, "overwrite"))
        step = recv
        n = 0
        while n < 8 and step is not None and not over:
            m = _get(posVals(st, callArgs(st, step)), 0)
            if step.path.endswith(".mode()") and m is not None and m.s == "overwrite":
                over = True
            step = callBefore(st, step)
            n += 1
        if not over:
            return False
        table = (kw(st, site.args, "table") or y if name == "jdbc" else x) or kw(st, site.args, "name") or lit("t")
        synthSql(st, site, ("TRUNCATE " if name == "insertInto" else "DROP TABLE ") + sqlName(table))
        return True
    if name == "deleteByQuery" or name == "delete_by_query":
        body = kw(st, site.args, "body")
        query = kw(st, site.args, "query") or objGet(body, "query")
        if query is None or query.keys is None or "match_all" not in query.keys:
            return False
        synthSql(st, site, "DELETE FROM " + sqlName(kw(st, site.args, "index") or lit("t")))
        return True
    if name == "delete_item" and _DYNAMO_RE.search(base):
        # deletes what a scan without a filter returned
        if "#mock" in st.called:
            return True
        scans = st.sites.get("scan") or []
        key = kw(st, site.args, "Key")
        if len(scans) == 0 or key is None or key.items is None or all(v.lit and not v.dyn for v in key.items):
            return False
        if kw(st, argsIn(st, scans[0] + 1, matchOf(st, scans[0])), "FilterExpression") is not None:
            return False
        table = callBefore(st, recv) if base.endswith(".batch_writer()") else recv
        synthSql(st, site, "DELETE FROM " + sqlName(_firstOf(st, table)))
        return True
    if name in ("del", "delete", "unlink") and _REDIS_RE.search(base) and x is not None:
        if not everyListed(st, x, site.args[0]):
            return False
        synthSql(st, site, "DROP DATABASE redis")
        return True
    return False


def ormCall(st, site, name):
    """Whole table wipes through an ORM or a driver, reported as SQL."""
    path = site.path
    recv = site.recv
    base = path[:max(0, len(path) - len(name) - 1)]
    vals = posVals(st, site.args)
    x = _get(vals, 0)
    x1 = _get(vals, 1)
    update = lowerAscii(name).startswith("update")
    if _MANY_CALL_RE.search(lowerAscii(name)) and (base != "" or not update):
        filter_ = filterArg(st, site, x, update)
        text = ("UPDATE " if update else "DELETE FROM ") + collection(st, base, recv) + (" SET x = 1" if update else "")
        if filter_ is None or emptyFilter(filter_):
            synthSql(st, site, text)
        elif base != "" and hiddenFilter(filter_):
            emit(st, site.start, "sql", text + " WHERE $" + filter_.hole, False, True, "")
        else:
            return False
        return True
    if wholeTable(st, site, name, vals):
        return True
    if st.lang == "python":
        m = _DJANGO_RE.search(path)
        if m:
            synthSql(st, site, "DELETE FROM " + m.group(1))
            return True
        if path.endswith(".query().delete") and recv is not None:
            q = _get(posVals(st, callArgs(st, recv)), 0)
            synthSql(st, site, "DELETE FROM " + (modelName(q.path or q.hole) if q is not None else "t"))
            return True
        m = _PEEWEE_RE.search(path)  # peewee
        # port: the list of lower case names that the TypeScript also rules out cannot start with a capital
        if m and recv is not None and len(callArgs(st, recv)) == 0 and _UPPER_START_RE.match(m.group(1)):
            synthSql(st, site, "DELETE FROM " + m.group(1))
            return True
        if name == "drop_all" and len(vals) < 3:
            synthSql(st, site, "DROP DATABASE " + ("metadata" if lastName(base) == "metadata" else modelName(base) or "db"))
            return True
        if name == "drop_database":
            synthSql(st, site, "DROP DATABASE " + (x.s if x is not None and x.lit else "db"))
            return True
        if path == "alembic.op.drop_table" or path == "op.drop_table":
            synthSql(st, site, "DROP TABLE " + (x.s if x is not None and x.lit else "t"))
            return True
        if path == "alembic.op.drop_column" or path == "op.drop_column":
            synthSql(st, site, "ALTER TABLE " + (x.s if x is not None and x.lit else "t") + " DROP COLUMN " + (x1.s if x1 is not None and x1.lit else "c"))
            return True
        if name == "drop" and len(site.args) == 0 and (_MONGO_RE.search(path) or _MONGO_BASE_RE.search(base)):
            synthSql(st, site, "DROP TABLE " + collection(st, base, recv))
            return True
        if x is not None and x.lit and _CALL_COMMAND_RE.search(path):
            emitShell(st, site.start, listOf([lit("python"), lit("manage.py")] + vals), None)
            return True
    if st.lang == "node":
        if name == "destroy" and x is not None and x.keys is not None:
            where = objGet(x, "where")
            if truthy(objGet(x, "truncate")):
                synthSql(st, site, "TRUNCATE " + modelName(base))
            elif where is not None and emptyFilter(where):
                synthSql(st, site, "DELETE FROM " + modelName(base))
            else:
                return False
            return True
        if name == "dropDatabase" or name == "dropAllSchemas" or (name == "drop" and _SEQUELIZE_RE.search(base)):
            synthSql(st, site, "DROP DATABASE " + (lastName(base) or "db"))
            return True
        if name == "sync" and x is not None and truthy(objGet(x, "force")):
            synthSql(st, site, "DROP DATABASE " + (lastName(base) or "db") if _SYNC_DB_RE.search(base) else "DROP TABLE " + modelName(base))
            return True
        if name == "synchronize" and truthy(x):
            synthSql(st, site, "DROP DATABASE " + (lastName(base) or "db"))
            return True
        if (name == "dropTable" or name == "dropTableIfExists" or name == "dropCollection") and x is not None:
            synthSql(st, site, "DROP TABLE " + (x.s if x.lit else "t"))
            return True
        if name == "dropAllTables":
            synthSql(st, site, "DROP DATABASE " + (lastName(base) or "db"))
            return True
        if name == "drop" and base.endswith(".collection()"):
            synthSql(st, site, "DROP TABLE " + collection(st, base, recv))
            return True
        if (name == "del" or name == "delete" or name == "truncate") and _KNEX_RE.search(base) and recv is not None:
            synthSql(st, site, ("TRUNCATE " if name == "truncate" else "DELETE FROM ") + collection(st, base, recv))
            return True
        if (
            name == "delete" and _DRIZZLE_RE.search(base) and len(site.args) == 1 and x is not None and not x.lit and x.items is None
            and tk(st, _matchAfter(st, site.open)).t != "m"
        ):
            synthSql(st, site, "DELETE FROM " + modelName(x.path or x.hole))
            return True
    if st.lang == "ruby":
        if (name == "delete_all" or name == "destroy_all") and len(site.args) == 0:
            m = _RAILS_RE.search(base)
            if m:
                synthSql(st, site, "DELETE FROM " + modelName(m.group(1)))
                return True
        if (name == "drop_table" or name == "drop_database" or name == "truncate" or name == "truncate_tables") and x is not None and x.lit:
            synthSql(st, site, ("DROP TABLE " if name == "drop_table" else "DROP DATABASE " if name == "drop_database" else "TRUNCATE ") + x.s)
            return True
    if st.lang == "php":
        if (name == "truncate" or name == "delete") and _LARAVEL_TABLE_RE.search(base):
            synthSql(st, site, ("TRUNCATE " if name == "truncate" else "DELETE FROM ") + collection(st, base, recv))
            return True
        if name == "truncate" and base != "":
            synthSql(st, site, "TRUNCATE " + modelName(base))
            return True
        if x is not None and _LARAVEL_DROP_RE.search(path):
            synthSql(st, site, "DROP TABLE " + (x.s if x.lit else "t"))
            return True
        if _LARAVEL_DROPALL_RE.search(path):
            synthSql(st, site, "DROP DATABASE db")
            return True
    if name in _FLUSH_NAMES and base != "":
        synthSql(st, site, "DROP DATABASE redis")
        return True
    return False


def _matchAfter(st, i):
    """port: matchOf(st, i) + 1, or -1 where the TypeScript would read past the list."""
    return st.match[i] + 1 if 0 <= i < len(st.match) else -1


def collection(st, base, recv):
    """Name of the collection or table a chain works on."""
    if recv is not None and base.endswith("()"):
        x = _get(posVals(st, callArgs(st, recv)), 0)
        if x is not None and x.lit:
            return x.s
    return modelName(base) or "t"


_SOCKET_SENDS = ("send", "sendall", "makefile", "fileno", "sendfile")
_HTTP_CONNS = frozenset(("http.client.HTTPConnection()", "http.client.HTTPSConnection()"))
_NET_HTTP_BASES = frozenset(("Net.HTTP.new()", "Net.HTTP.start()"))
_NET_HTTP_VERBS = frozenset(("post", "put", "patch", "get", "delete", "request_post"))
_NET_HTTP_SENDS = frozenset(("Net.HTTP.Post.new", "Net.HTTP.Put.new", "Net.HTTP.Patch.new"))
_IO_SOCKETS = frozenset(("IO.Socket.INET.new", "IO.Socket.IP.new", "IO.Socket.SSL.new", "IO.Socket.INET6.new"))


# A command that empties a cache server, sent as plain text.
WIRE_WIPE = re.compile(r"(?:^|[^a-z0-9_])(?:flushall|flushdb|flush_all)(?:[^a-z0-9_]|\Z)", re.ASCII)
WIRE_CALLS = frozenset(("send", "sendall", "write", "puts", "print", "end", "fwrite", "fputs", "syswrite"))
_WIRE_BASE_RE = re.compile(r"^(?:socket|net|tls|TCPSocket)\.", re.ASCII)


def objectCall(st, site, name):
    """Mail, sockets, ssh and other objects that are set up first and used later."""
    base = site.path[:max(0, len(site.path) - len(name) - 1)]
    at = site.start
    recv = site.recv
    vals = posVals(st, site.args)
    x = _get(vals, 0)
    if name in WIRE_CALLS and ("#socket" in st.called or _WIRE_BASE_RE.search(base)):
        for v in vals:
            if v.lit and WIRE_WIPE.search(lowerAscii(v.s)):
                synthSql(st, site, "DROP DATABASE redis")
                return True
    if base.startswith("socket.") and (name == "connect" or name == "connect_ex" or name == "sendto"):
        st.called.add("#socket")
        sends = name == "sendto" or any(n in st.called for n in _SOCKET_SENDS)
        h = pickHost(vals[1:] if name == "sendto" else vals, None)
        emit(st, at, "net_send" if sends else "net_fetch", argText(h), False, isDyn(h), "")
        return True
    if site.path == "socket.create_connection":
        st.called.add("#socket")
        h = pickHost(vals, None)
        emit(st, at, "net_send", argText(h), False, isDyn(h), "")
        return True
    if site.path == "net.createServer" or (base.startswith("socket.") and name == "bind"):
        st.called.add("#socket")
        return True
    if site.path == "os.dup2":
        for g in site.args:
            for i in range(g.a, g.b):
                if isId(st, i, "fileno"):
                    if "#dup" not in st.called:
                        emit(st, at, "opaque", "", False, True, "")
                    st.called.add("#dup")
                    return True
        return True
    if base in _HTTP_CONNS and name == "request":
        to = _get(vals, 1) or kw(st, site.args, "url")
        h = hostArg(st, recv)
        url = concatAll([lit("https://" if "HTTPS" in base else "http://"), h, to], "") if to is not None and h.lit else h
        if request(st, at, x or kw(st, site.args, "method"), url, _get(vals, 2) or kw(st, site.args, "body")):
            return True
        send = isSendMethod(x) or len(vals) > 2 or kw(st, site.args, "body") is not None
        emitNet(st, at, send, hostArg(st, recv))
        return True
    if (base == "smtplib.SMTP()" or base == "smtplib.SMTP_SSL()") and (name == "sendmail" or name == "send_message"):
        emitNet(st, at, True, hostArg(st, recv))
        return True
    if (base == "ftplib.FTP()" or base == "ftplib.FTP_TLS()") and (name == "storbinary" or name == "storlines"):
        emitNet(st, at, True, hostArg(st, recv))
        return True
    if base.startswith("paramiko."):
        if name == "exec_command" and x is not None:
            emitShell(st, at, x, None)
        elif name == "put" or name == "putfo":
            if name == "put" and x is not None:
                emitPath(st, at, "fs_read", x, False)
            h = sshHost(st)
            emitNet(st, at, True, h or unknown("host"))
        return True
    if (base == "http.request()" or base == "https.request()") and name == "write":
        u = _get(posVals(st, callArgs(st, recv)), 0) if recv is not None else None
        emitNet(st, at, True, (pickHost([u], None) if u.keys is not None else u) if u is not None else unknown("url"))
        return True
    if base == "WebSocket()" and name == "send":
        emitNet(st, at, True, (_get(posVals(st, callArgs(st, recv)), 0) if recv is not None else None) or unknown("url"))
        return True
    if base == "XMLHttpRequest()" and name == "open":
        emitNet(st, at, isSendMethod(x), _get(vals, 1) or unknown("url"))
        return True
    if base == "dgram.createSocket()" and name == "send":
        hosts = [v for v in vals[1:] if v.lit and not v.num]
        emitNet(st, at, True, hosts[-1] if len(hosts) > 0 else unknown("host"))
        return True
    if (base == "createTransport()" or base == "nodemailer.createTransport()") and name == "sendMail":
        h = objGet(_get(posVals(st, callArgs(st, recv)), 0), "host") if recv is not None else None
        emitNet(st, at, True, h or objGet(x, "to") or unknown("host"))
        return True
    if base in _NET_HTTP_BASES and name == "delete":
        h = hostArg(st, recv)
        if h.lit:
            return request(st, at, lit("DELETE"), concatAll([lit("https://"), h, x or lit("")], ""), None)
    if site.path == "Net.HTTP.Delete.new" and x is not None and x.lit:
        return request(st, at, lit("DELETE"), x, None)
    if base in _NET_HTTP_BASES and name in _NET_HTTP_VERBS:
        emitNet(st, at, name != "get" and name != "delete", hostArg(st, recv))
        return True
    if site.path in _NET_HTTP_SENDS:
        emitNet(st, at, True, x or unknown("url"))
        return True
    if site.path in _IO_SOCKETS:
        st.called.add("#socket")
        host = unknown("host")
        for a in site.args:
            t = tk(st, a.a)
            key = lowerAscii(plain(t) if t.t == "str" else t.v)
            if (key == "peeraddr" or key == "peerhost") and isP(st, a.a + 1, "=>"):
                host = evalRange(st, a.a + 2, a.b)
            elif len(site.args) == 1 and t.t == "str":
                host = evalRange(st, a.a, a.b)
        emitNet(st, at, True, host)
        return True
    return False


def sshHost(st):
    for i in range(len(st.toks)):
        if (isId(st, i, "connect") or isId(st, i, "Transport")) and isP(st, i + 1, "("):
            args = argsIn(st, i + 2, matchOf(st, i + 1))
            vals = posVals(st, args)
            return pickHost(vals, kw(st, args, "hostname"))
    return None


DANGEROUS_OWNER = frozenset(("os", "subprocess", "shutil", "builtins", "__builtins__", "posix", "globals()", "child_process", "fs"))
_PHP_CALLERS = frozenset(("call_user_func", "call_user_func_array", "array_map", "array_walk"))
_RB_SEND_RE = re.compile(r"(?:^|\.)(?:send|public_send|__send__)\Z", re.ASCII)
_RB_SEND_TAIL_RE = re.compile(r"\.?(?:send|public_send|__send__)\Z", re.ASCII)
_PY_THREAD_RE = re.compile(r"(?:^|\.)(?:Thread|Process|Timer)\Z", re.ASCII)
_JS_EACH_RE = re.compile(r"\.(?:forEach|map|then)\Z", re.ASCII)
_PHP_INPUT_RE = re.compile(r"^\$_(?:get|post|request|cookie|server)(?:\.|\[)", re.ASCII)
_INCLUDE_CALLS = frozenset(("require", "import", "include", "include_once", "require_once"))
_REMOTE_RE = re.compile(r"(?:https?|data):", re.ASCII)
_PICKLE_RE = re.compile(r"^(?:pickle|cPickle|dill|_pickle|marshal|cloudpickle|yaml)\.(?:loads?|unsafe_load|Unpickler)\Z", re.ASCII)
_BINDING_RE = re.compile(r"spawn|fs", re.ASCII)
_CTOR_RE = re.compile(r"(?:^|\.)constructor\.constructor\Z", re.ASCII)
_RB_EVAL_RE = re.compile(r"(?:^|\.)(?:instance_eval|class_eval|module_eval|eval)\Z", re.ASCII)
_RB_DEF_RE = re.compile(r"(?:^|[ \n])(?:def|private|public|attr_[a-z]+|alias|alias_method|remove_method) ", re.ASCII)
_SH_MODULE_RE = re.compile(r"^sh\.[a-z0-9_]+\Z", re.ASCII)
_SHELLJS_CALLS = frozenset("shelljs." + n for n in ("rm", "mv", "cp", "chmod", "sed", "cat", "mkdir", "touch", "ln"))


def _withSite(site, path, args):
    """port: { ...site, path, args }"""
    return Site(site.start, site.open, path, site.recv, args)


def handleCall(st, given):
    """One call, for the current choice of loop items."""
    site = given
    lang = st.lang
    path = site.path
    args = site.args
    # calls through another function
    if lang == "php" and path in _PHP_CALLERS and len(args) > 0:
        f = evalRange(st, args[0].a, args[0].b)
        if f.lit and not f.dyn:
            site = _withSite(site, lowerAscii(f.s), args[1:])
        elif path != "array_map" and path != "array_walk" and not f.lit and f.path.startswith("$"):
            emit(st, site.start, "opaque", "", False, True, "")
    elif lang == "ruby" and len(args) > 0 and _RB_SEND_RE.search(path):
        f = evalRange(st, args[0].a, args[0].b)
        if f.lit and not f.dyn:
            base = _RB_SEND_TAIL_RE.sub("", path, count=1)
            site = _withSite(site, normPath(lang, f.s if base == "" else base + "." + f.s), args[1:])
    elif lang == "python" and len(args) > 1 and (path == "map" or path == "filter" or lastName(path) == "submit"):
        f = evalRange(st, args[0].a, args[0].b)
        if f.path != "" and opOf(lang, f.path) is not None:
            site = _withSite(site, f.path, args[1:])
    elif lang == "python" and _PY_THREAD_RE.search(path):
        f = kw(st, args, "target") or (_get(posVals(st, args), 1) if path.endswith("Timer") else None)
        list_ = None
        for g in args:
            if g.name == "args":
                list_ = g
                break
        if f is not None and opOf(lang, f.path) is not None and list_ is not None and isOpen(tk(st, list_.a)):
            site = _withSite(site, f.path, argsIn(st, list_.a + 1, matchOf(st, list_.a)))
    elif lang == "node" and site.recv is not None and len(args) > 0 and _JS_EACH_RE.search(path):
        f = evalRange(st, args[0].a, args[0].b)
        if f.path == "eval" or f.path == "Function":
            if site.recv.items is not None and not site.recv.lit:
                for v in site.recv.items:
                    emitCode(st, site.start, v)
            else:
                emitCode(st, site.start, site.recv)
            return
        op = opOf(lang, f.path)
        if op is not None and (op.startswith("del") or op == "sh") and site.recv.items is not None:
            for v in site.recv.items:
                if op == "sh":
                    emitShell(st, site.start, v, None)
                else:
                    emitPath(st, site.start, "fs_delete", v, op == "delr")
            return
    path = site.path
    if path == "" or path.startswith("local "):
        return
    name = lastName(path)
    vals = posVals(st, site.args)
    x = _get(vals, 0)
    x1 = _get(vals, 1)
    if lang == "php" and site.recv is None and _PHP_INPUT_RE.search(path):
        emit(st, site.start, "opaque", "", False, True, "")
        return
    # hidden names
    if path == "getattr" and x is not None and x1 is not None and isDyn(x1) and x.path in DANGEROUS_OWNER:
        emit(st, site.start, "opaque", "", False, True, "")
        return
    if (path == "__import__" or path == "importlib.import_module") and x is not None and isDyn(x):
        emit(st, site.start, "opaque", "", False, True, "")
        return
    if path in _INCLUDE_CALLS and x is not None and (_REMOTE_RE.match(x.s) or x.net or (x.enc and isDyn(x))):
        if _HTTP_RE.match(x.s):
            emitNet(st, site.start, False, x)
        emit(st, site.start, "opaque", "", False, True, "")
        return
    if x is not None and (x.net or (path.startswith("marshal") and x.lit)) and _PICKLE_RE.search(path):
        emit(st, site.start, "opaque", "", False, True, "")
        return
    if path == "compile" and lang == "python" and x is not None and (x.net or x.bad):
        emit(st, site.start, "opaque", "", False, True, "")
        return
    if path == "process.binding" and x is not None and _BINDING_RE.search(x.s):
        emit(st, site.start, "opaque", "", False, True, "")
        return
    if lang == "node" and x is not None and _CTOR_RE.search(path):
        emitCode(st, site.start, x)
        return
    if lang == "node" and (path == "eval" or ((path == "setTimeout" or path == "setInterval") and x is not None and x.lit and not x.num)):
        if x is not None:
            emitCode(st, site.start, x)
        return
    if path == "runpy.run_path" and x is not None and x.lit and not x.dyn:
        emitShell(st, site.start, listOf([lit("python3"), x]), None)
        return
    if lang == "ruby" and _RB_EVAL_RE.search(path):
        text = argText(x) if x is not None else ""
        if x is not None and x.lit and isDyn(x) and not x.enc and not x.net and not x.data and path.endswith("_eval") and _RB_DEF_RE.search(text):
            # generated methods: the holes are names, the text is readable
            for f in _analyze(lang, text):
                emit(st, site.start, f["kind"], f["arg"], f["recursive"], f["dynamic"], f["lang"])
        elif x is not None:
            emitCode(st, site.start, x)
        return
    if lang == "powershell" and (path == "invoke-expression" or path == "iex"):
        # the shell parser reads this one, except for a payload only .NET calls can decode
        if x is not None and (x.enc or x.bad):
            emitCode(st, site.start, x)
        return
    # the pid is the first argument, except in perl and ruby, where the signal is
    if (
        path == "os.kill" or path == "process.kill" or path == "os.killpg" or path == "posix_kill"
        or ((lang == "perl" or lang == "ruby") and (path == "kill" or path == "Process.kill"))
    ):
        if any(
            isP(st, g.a, "-") and tk(st, g.a + 1).v == "1" and g.b == g.a + 2
            and (k == 0) == (lang == "python" or lang == "node" or lang == "php")
            for k, g in enumerate(site.args)
        ):
            emitShell(st, site.start, lit("kill -9 -1"), None)
        return
    # unix sh module: sh.rm('-rf', '/')
    if (lang == "python" and _SH_MODULE_RE.search(path)) or (lang == "node" and path in _SHELLJS_CALLS):
        kids = x.items + vals[1:] if lang == "node" and x is not None and x.items is not None and not x.lit else vals
        emitShell(st, site.start, listOf([lit(name)] + joinWords(kids).items), kw(st, args, "_cwd"))
        return
    op = opOf(lang, path)
    if op is not None and not (lang == "ruby" and op == "code"):
        if lang == "ruby" and (path == "File.open" or path == "File.new") and x is None:
            return
        runOp(st, op, site)
        return
    if lang == "ruby" and path == "open" and x is not None:
        if x.s.startswith("|"):
            emitShell(st, site.start, withText(x, x.s[1:].lstrip(" ")), None)
        elif _HTTP_RE.match(x.s):
            emitNet(st, site.start, False, x)
        else:
            runOp(st, "open", site)
        return
    if lang == "node" and (path == "$" or path == "Bun.$" or path == "bun.$" or path == "zx.$") and x is not None and tk(st, site.open).t == "str":
        emitShell(st, site.start, x, None)
        return
    if objectCall(st, site, name):
        return
    if sdkCall(st, site, name):
        return
    if gitCall(st, site, name):
        return
    if apiCall(st, site, name):
        return
    if cloudCall(st, site, name):
        return
    if ormCall(st, site, name):
        return
    sqlCall(st, site, name, vals)


_NOT_FAMILY = frozenset(("text", "raw", "sql", "prepare", "unsafe"))
_SQL_RUNNERS = frozenset(("execute", "executescript", "exec_driver_sql", "$executeRawUnsafe", "$queryRawUnsafe"))
_DB_PATH_RE = re.compile(r"(?:connect|cursor|connection|engine|session|database|sqlite|(?:^|[._])(?:conn|cur|db|c|con)(?:\Z|\.|\())", re.ASCII | re.IGNORECASE)


_DELETE_CALL_RE = re.compile(r"(?:^|\.)delete\(\)\Z", re.ASCII)


def sqlCall(st, site, name, vals):
    if site.start in st.claimed or site.open in st.claimed:
        return
    family = name in SQL_METHODS and name not in _NOT_FAMILY
    for v0 in vals[:2]:
        v = objGet(v0, "text") or objGet(v0, "sql") or objGet(v0, "query") if v0.keys is not None else v0
        if v is None or not v.lit or v.items is not None:
            continue
        if " " not in v.s and "\n" not in v.s:
            continue  # port: cheap test first, the order does not matter
        if not SQL_ANY.search(v.s) if family else not SQL_START.search(v.s) or TEXT_ONLY.search(name):
            continue
        emitSql(st, site, v)
        return
    x = _get(vals, 0)
    if name == "execute" and x is not None and _DELETE_CALL_RE.search(x.path):
        # sqlalchemy: execute(delete(User)) and execute(users.delete())
        own = _get(posVals(st, callArgs(st, x)), 0)
        table = own if x.path == "delete()" or own is not None else lit(modelName(x.path[:-9]))
        synthSql(st, site, "DELETE FROM " + (sqlName(table) if table is not None else "t"))
        return
    if name in _SQL_RUNNERS and x is not None and not x.lit and isDyn(x) and _DB_PATH_RE.search(site.path):
        emitSql(st, site, x)


# ------------------------------------------------------------------ #
# Environment reads                                                  #
# ------------------------------------------------------------------ #

_ENV_KEYS = frozenset(("env", "environment", "environ", "extendenv", "childenv", "child_env", "new_env", "my_env"))
_ENV_COPIERS = frozenset(("dict", "assign", "copy", "deepcopy", "OrderedDict"))


def envForChild(st, i):
    """True when the whole environment at i only goes to a child process."""
    p = st.parent[i]
    from_ = i
    # f(env=os.environ), { env: process.env }, env={**os.environ, 'A': '1'}
    for _k in range(6):
        q = from_ - 1
        while q > p and not isP(st, q, ",") and q > 0 and tk(st, q).t != "nl" and not isP(st, q, ";"):
            if (isP(st, q, "=") or isP(st, q, ":")) and (tk(st, q - 1).t == "id" or tk(st, q - 1).t == "str"):
                key = plain(tk(st, q - 1)) if tk(st, q - 1).t == "str" else tk(st, q - 1).v
                if lowerAscii(key) in _ENV_KEYS:
                    if isP(st, q, ":") or (st.lang == "python" and st.parent[q] >= 0):
                        return True
                    return onlyAsEnv(st, key, q)
                # any other keyword argument hands the values over: post(url, json=dict(os.environ))
                if isP(st, q, "=") and st.lang == "python" and isP(st, st.parent[q], "("):
                    return False
                if isP(st, q, "=") and tk(st, q - 1).t == "id" and tk(st, q - 2).t != "m":
                    return onlyAsEnv(st, key, q)
                break
            q -= 1
        if p < 0:
            return False
        if isP(st, p, "(") and tk(st, p - 1).v not in _ENV_COPIERS:
            return False
        from_ = p
        p = st.parent[p]
    return False


def onlyAsEnv(st, name, from_):
    """The variable is only edited or passed on as env."""
    for i in range(from_ + 1, len(st.toks)):
        if not isId(st, i, name):
            continue
        pv = tk(st, i - 1)
        nx = tk(st, i + 1)
        key = tk(st, i - 2).v
        if pv.t == "m":
            continue
        if (pv.v == "=" or pv.v == ":") and key == "env":
            continue
        if name == "env" and (
            (nx.t == "p" and (nx.v == "=" or nx.v == ":"))
            or ((pv.v == "{" or pv.v == ",") and (nx.v == "}" or nx.v == ",") and tk(st, st.parent[i]).v == "{")
        ):
            continue
        if nx.v == "[" or nx.t == "m":
            continue
        if pv.v == "execve" or key == "execve":
            continue
        return False
    return True


def declares(st, i):
    """The name at i is being imported or declared here, not used."""
    if isP(st, i + 1, "=") and (isId(st, i - 1, "const") or isId(st, i - 1, "let") or isId(st, i - 1, "var")):
        return True
    par = st.parent[i]
    k = par if par >= 0 else i
    if par >= 0 and isP(st, par, "{") and isP(st, matchOf(st, par) + 1, "="):
        return True
    while k > 0 and tk(st, k - 1).t != "nl" and tk(st, k - 1).t != "eof" and not isP(st, k - 1, ";") and not isOpen(tk(st, k - 1)):
        k -= 1
    return isId(st, k, "from") or (isId(st, k, "import") and not isP(st, k + 1, "("))


_ENV_WALKS = frozenset(("copy", "items", "to_h", "to_hash", "map", "each", "values", "inspect", "to_json", "select", "dup"))
_ENV_WALKS_BARE = frozenset(("to_h", "to_hash", "inspect", "each", "map", "to_json", "values", "dup", "select", "to_a"))


def envRead(st, i):
    lang = st.lang
    t = tk(st, i)
    if tk(st, i - 1).t == "m" and not (isId(st, i - 2, "globalThis") or isId(st, i - 2, "global")):
        return
    last = i
    path = ""
    if lang == "php":
        if t.v == "$_ENV":
            path = "$_env"
        else:
            return
    elif lang == "perl" or lang == "ruby":
        path = t.v
    else:
        known = t.v == "os" or t.v == "process" or t.v == "Bun" or t.v == "environ"
        if not known and t.v not in st.envNames:
            return
        v = None if t.v not in st.envNames else nameVal(st, t.v, t.pos)
        path = v.path if v is not None else t.v
        if v is not None and not v.path.startswith("os") and not v.path.startswith("process") and not v.path.startswith("Bun"):
            return
        if path == "environ" and "environ" not in st.envNames:
            return
        if not isEnvPath(lang, path) and tk(st, i + 1).t == "m":
            last = i + 2
            path = normPath(lang, path + "." + tk(st, last).v)
    if not isEnvPath(lang, path):
        return
    if t.v in st.envNames and declares(st, i):
        return
    if isP(st, i - 1, "=") and last + 1 < len(st.toks) and lang != "php" and lang != "perl":
        e = tk(st, last + 1)
        if e.t == "nl" or e.t == "eof" or e.v == ";":
            if isP(st, i - 2, "}"):
                for mkey, _name in memberPairs(st, matchOf(st, i - 2)):
                    if mkey != "" and mkey != "...":
                        emit(st, i, "fs_read", "env:" + mkey, False, False, "")
                return
            if tk(st, i - 2).t == "id":
                return  # an alias: its uses are counted
    nx = tk(st, last + 1)
    key = None
    after = last + 1
    if nx.t == "p" and (nx.v == "[" or (nx.v == "{" and lang == "perl")):
        after = matchOf(st, last + 1) + 1
        key = lit(tk(st, last + 2).v) if tk(st, last + 2).t == "id" and after == last + 4 and lang == "perl" else evalRange(st, last + 2, after - 1)
        if lang == "perl" and tk(st, last + 2).v.startswith("$"):
            key = nameVal(st, tk(st, last + 2).v, t.pos)
    elif nx.t == "m":
        m = tk(st, last + 2).v
        after = last + 3
        if isP(st, after, "("):
            if m == "get" or m == "fetch" or m == "__getitem__":
                key = _get(posVals(st, argsIn(st, after + 1, matchOf(st, after))), 0)
            elif m in _ENV_WALKS:
                key = None
            else:
                return
            if key is None and (m == "get" or m == "fetch"):
                return
            after = matchOf(st, after) + 1
        elif lang == "node":
            key = lit(m)
        elif m not in _ENV_WALKS_BARE:
            return
    af = tk(st, after)
    if key is not None:
        if af.t == "p" and (af.v == "=" or af.v == "||=" or af.v == "??=" or af.v == "+="):
            return
        if isId(st, i - 1, "del") or isId(st, i - 1, "delete"):
            return
        emit(st, i, "fs_read", "env:" + textOf(key), False, isDyn(key), "")
        return
    if isId(st, i - 1, "in") and lang == "python":
        k = i - 2
        while k > 0 and tk(st, k).t != "nl" and not isOpen(tk(st, k)) and not isId(st, k, "for"):
            k -= 1
        if not isId(st, k, "for"):
            return  # 'NAME' in os.environ
    if af.t == "p" and af.v == "=":
        return
    if isP(st, i - 1, "(") and isId(st, i - 2, "keys"):
        return  # names only
    if (lang == "python" or lang == "node") and envForChild(st, i):
        return
    emit(st, i, "fs_read", "env:*", False, False, "")


# ------------------------------------------------------------------ #
# Main                                                               #
# ------------------------------------------------------------------ #

nesting = 0


# Tokens looked at for the choices of one call.
CALL_STEPS = 40000


def withChoices(st, at, always, plain, run):
    """Run a handler once per choice of loop item or call site."""
    st.pick.clear()
    st.touched.clear()
    st.over = []
    from_ = len(st.out)

    def step():
        st.near.clear()
        st.budget = 2000 if st.work > 0 else 60
        st.depth = 0
        run()

    least = st.steps - CALL_STEPS
    step()
    more = len(st.out) > from_ or always
    # a name set in several arms is read for every value, even when the first one does nothing
    all_ = [e for e in st.touched.items() if more or (e[0] < 0 and not plain)]
    stop = max(0, least if len(st.out) > from_ else least + CALL_STEPS / 2)
    if len(all_) > 0:
        total = 1
        for e in all_:
            total *= e[1]
        # every combination while that is cheap, one choice at a time after that
        most = 1 if st.steps < MAX_STEPS / 2 or not more else 32 if any(e[0] < 0 for e in all_) else 256
        if total <= most:
            for k in range(1, total):
                if st.steps <= stop:
                    break
                r = k
                st.pick.clear()
                for e in all_:
                    st.pick[e[0]] = r % e[1]
                    r = r // e[1]
                step()
        else:
            for e in all_:
                for k in range(1, e[1]):
                    if st.steps <= stop:
                        break
                    st.pick.clear()
                    for o in all_:
                        st.pick[o[0]] = k if o[0] == e[0] else 0
                    step()
    # some values of a call that matters were not tried
    if len(all_) > 0 and len(st.out) > from_ and st.steps <= stop:
        emit(st, at, "opaque", "", False, True, "")
    st.pick.clear()
    # the same finding for two choices is one finding
    seen = set()
    kept = []
    for i in range(from_, len(st.out)):
        o = st.out[i]
        id_ = "\n".join([o.f["kind"], o.f["arg"], str(o.f["recursive"]), str(o.f["dynamic"]), o.f["lang"]])
        if id_ not in seen:
            seen.add(id_)
            kept.append(o)
    st.out[from_:] = kept


# Calls that do nothing outside the program for any argument.
PLAIN_CALLS = frozenset((
    "append", "push", "extend", "add", "insert", "pop", "get", "set", "has", "keys", "values", "items", "len", "length",
    "str", "int", "bool", "float", "repr", "print", "println", "puts", "log", "warn", "error", "debug", "info", "isinstance",
    "issubclass", "hasattr", "type", "format", "join", "split", "strip", "trim", "startswith", "endswith", "startsWith", "endsWith", "includes", "indexOf",
    "lower", "upper", "toLowerCase", "toUpperCase", "replace", "slice", "substr", "substring", "match", "test", "sort", "sorted", "min", "max",
    "range", "enumerate", "zip", "sum", "abs", "any", "all", "ord", "chr", "count", "find", "index", "update", "setdefault",
    "group", "exit", "die", "raise", "Error", "TypeError", "ValueError", "KeyError", "isArray", "defined", "scalar", "ref", "shift", "splice",
))


def visitCall(st, end, open_, args):
    start = calleeStart(st, end)
    # one run is enough when the call does nothing and its name is fixed
    single = tk(st, end - 1).t == "id" and (tk(st, end - 2).t == "m" or tk(st, end - 1).v not in st.byName)

    def run():
        recv = None
        nm = tk(st, end - 1)
        if tk(st, end - 2).t == "m" and end - 2 > start:
            recv = evalRange(st, start, end - 2)
            name = plain(nm) if nm.t == "str" else nm.v
            got = objGet(recv, name)
            base = recv.s if st.lang == "php" and recv.lit and recv.path == "" else recv.path
            path = got.path if got is not None and got.path != "" else normPath(st.lang, "." + name if base == "" else base + "." + name)
            if path == "child_process.promises.exec":
                path = "child_process.exec"
        else:
            v = nameVal(st, nm.v, nm.pos) if nm.t == "id" and end - 1 == start else evalRange(st, start, end)
            path = calleePath(st, v)
            if st.lang == "php" and not path.startswith("local "):
                path = lowerAscii(path)
        handleCall(st, Site(start, open_, path, recv, args))

    withChoices(st, start, not single, single and tk(st, end - 1).v in PLAIN_CALLS, run)


_CD_OWNERS = frozenset(("FileUtils", "shelljs", "shell"))
_ABS_RE = re.compile(r"(?:[/~]|[A-Za-z]:)", re.ASCII)


def trackChdir(st, i):
    t = tk(st, i)
    if t.v == "cd" and tk(st, i - 2).v not in _CD_OWNERS:
        return
    if (t.v != "chdir" and t.v != "cd") or not (isP(st, i + 1, "(") or tk(st, i + 1).t == "str"):
        return
    st.budget = 2000
    x = evalRange(st, i + 2, matchOf(st, i + 1)) if isP(st, i + 1, "(") else strVal(st, tk(st, i + 1))
    if not x.lit or x.dyn or x.items is not None:
        return
    if _ABS_RE.match(x.s) or st.cwd == "":
        st.cwd = st.cwd if x.s == "." else x.s
    else:
        st.cwd = st.cwd + "/" + x.s


_SCAN_DEFS = frozenset(("def", "function", "sub", "class", "fn"))
_RB_CALL_START_RE = re.compile(r"[a-z_$]", re.ASCII)
_PHP_INCLUDES = frozenset(("include", "require", "include_once", "require_once"))
_GETENV_NAMES = frozenset(("getenv", "toObject", "getenvironmentvariable", "getenvironmentvariables"))


def scan(st):
    lang = st.lang
    for i in range(len(st.toks)):
        if st.steps <= 0:
            # the rest of the source is too tangled to read
            emit(st, i, "opaque", "", False, True, "")
            return
        t = tk(st, i)
        pv = tk(st, i - 1)
        if t.t == "cmd":
            withChoices(st, i, True, False, lambda i=i, t=t: emitShell(st, i, strVal(st, t), None))
            continue
        if t.t == "str" and lang == "node" and i > 0 and pv.t == "id" and pv.v not in CONTROL and pv.v != "from" and pv.v != "as":
            visitCall(st, i, i, [Arg("", i, i + 1)])
            continue
        if t.t == "p" and t.v == "(" and i > 0:
            callee = (
                (pv.t == "id" and (pv.v not in CONTROL or pv.v == "import" or tk(st, i - 2).t == "m"))
                or isClose(pv) or (pv.t == "str" and tk(st, i - 2).t == "m")
            )
            def_ = tk(st, i - 2)
            if not callee or (def_.t == "id" and def_.v in _SCAN_DEFS):
                continue
            visitCall(st, i, i, argsIn(st, i + 1, matchOf(st, i)))
            continue
        if t.t != "id":
            continue
        if t.v == "chdir" or t.v == "cd":
            trackChdir(st, i)
        if parenless(lang) and not isP(st, i + 1, "(") and pv.v != "def" and pv.v != "sub" and not (t.v in CONTROL and pv.t != "m"):
            if argStart(st, i + 1) and not t.v.startswith(("$", "@", "%")):
                visitCall(st, i + 1, i + 1, argsIn(st, i + 1, stmtEnd(st, i + 1, False)))
            elif lang == "ruby" and pv.t == "m" and _RB_CALL_START_RE.match(t.v):
                visitCall(st, i + 1, i + 1, [])
        if lang == "python" and t.v == "exec" and tk(st, i + 1).t == "str" and pv.t != "m":
            withChoices(st, i, True, False, lambda i=i: emitCode(st, i, evalRange(st, i + 1, stmtEnd(st, i + 1, True))))
        if lang == "php" and t.v in _PHP_INCLUDES and not isP(st, i + 1, "(") and pv.t != "m":
            withChoices(st, i, True, False, lambda i=i, t=t: handleCall(st, Site(i, i, t.v, None, [Arg("", i + 1, stmtEnd(st, i + 1, False))])))
        # loops that fork until the machine stops
        if (t.v == "fork" or t.v == "fork()") and lang != "node":
            forkBomb(st, i)
        st.near.clear()
        st.budget = 2000 if st.work > 0 else 60
        st.depth = 0
        envRead(st, i)
        # environment reads through a function
        if (t.v in _GETENV_NAMES or (t.v == "get" and tk(st, i - 2).v == "env")) and isP(st, i + 1, "("):
            if (t.v == "get" or t.v == "toObject") and not isId(st, i - 4, "Deno"):
                continue
            x = _get(posVals(st, argsIn(st, i + 2, matchOf(st, i + 1))), 0)
            all_ = t.v == "toObject" or t.v == "getenvironmentvariables" or (t.v == "getenv" and lang == "php")
            if x is not None:
                emit(st, i, "fs_read", "env:" + textOf(x), False, isDyn(x), "")
            elif all_:
                emit(st, i, "fs_read", "env:*", False, False, "")


def forkBomb(st, i):
    for k in range(max(0, i - 12), i):
        if not isId(st, k, "while") and not isId(st, k, "loop"):
            continue
        n = tk(st, k + 1)
        m = tk(st, k + 2)
        if isId(st, k, "loop") or n.v == "True" or n.v == "true" or n.v == "1" or (n.v == "(" and (m.v == "1" or m.v == "true")):
            emit(st, i, "shell", ":(){ :|:& };:", False, False, "shell")
            return
    if isId(st, i + 1, "while") and isId(st, i + 2, "fork") and not isId(st, i - 1, "while"):
        emit(st, i, "shell", ":(){ :|:& };:", False, False, "shell")


_ENV_HEAD_RE = re.compile(r"^(?:os|process|Bun|environ|globalThis|global|require|__import__)(?:\.|\Z)", re.ASCII)


# Tokens of one call that are read in the languages that are only searched.
MOST_TOKENS = 400


def firstText(st, a, to):
    """Text of the first string between a and b, or None."""
    b = min(to, a + MOST_TOKENS)
    for i in range(a, b):
        if tk(st, i).t == "str":
            return plain(tk(st, i))
    return None


_INPUT_RE = re.compile(r"^[A-Z][A-Za-z0-9]*Input\Z", re.ASCII)
_ECTO_RE = re.compile(r"(?:^|\.)[A-Za-z]*Repo\Z", re.ASCII)


def plainSource(lang, src):
    """Source of a language that is only searched for calls, in a form the javascript tokens can hold."""
    out = []
    i = 0
    n = len(src)
    while i < n:
        c = src[i]
        c2 = src[i + 1:i + 2]
        if c == "#" and (lang == "r" or lang == "julia" or lang == "elixir"):
            block = lang == "julia" and c2 == "="
            end = src.find("=#" if block else "\n", i)
            i = n if end < 0 else end + 2 if block else end
            continue
        if lang == "lua" and c == "-" and c2 == "-":
            block = src.startswith("[[", i + 2)
            end = src.find("]]" if block else "\n", i)
            i = n if end < 0 else end + 2 if block else end
            continue
        # strings that run over lines or hold quotes
        close = ""
        from_ = i
        if src.startswith('"""', i):
            close = '"""'
            from_ = i + 3
        elif lang == "lua" and c == "[" and c2 == "[":
            close = "]]"
            from_ = i + 2
        elif lang == "rust" and c == "r" and (c2 == '"' or c2 == "#") and not (i > 0 and isIdChar(src[i - 1])):
            k = i + 1
            while src[k:k + 1] == "#":
                k += 1
            if src[k:k + 1] == '"':
                close = '"' + src[i + 1:k]
                from_ = k + 1
        if close != "":
            end = src.find(close, from_)
            out.append(jsonString(src[from_:n if end < 0 else end]))
            i = n if end < 0 else end + len(close)
            continue
        if c == "'" and lang == "rust" and c2 != "\\" and src[i + 2:i + 3] != "'":
            i += 1  # a lifetime
            continue
        if c == '"' or c == "'" or c == "`":
            k = i + 1
            while k < n and src[k] != c:
                k += 2 if src[k] == "\\" else 1
            out.append(src[i:k + 1])
            i = k + 1
            continue
        if c == ":" and c2 == ":" and (lang == "rust" or lang == "r" or lang == "c"):
            out.append(".")
            i += 2
            continue
        if c == "." and c2 == "." and lang == "lua":
            out.append(" + ")
            i += 2
            continue
        out.append(c)
        i += 1
    return "".join(out)


_JULIA_HOLE_RE = re.compile(r"\$[A-Za-z({]", re.ASCII)
_MIXERS = frozenset(("+", "<>", "%", "++", "*"))


def plainVal(st, lang, a, to):
    """The one text between a and b. With more than that around it, the value also counts as built at run time."""
    b = min(to, a + MOST_TOKENS)
    text = firstText(st, a, b)
    if text is None:
        for i in range(a, b):
            if tk(st, i).t == "id" and tk(st, i).v != "new":
                return unknown(tk(st, i).v)
        return unknown("VALUE")
    mixed = (lang == "elixir" and "#{" in text) or (lang == "julia" and _JULIA_HOLE_RE.search(text) is not None)
    depth = 0
    for i in range(a, b):
        t = tk(st, i)
        if t.t != "p":
            continue
        if isOpen(t):
            depth += 1
        if isClose(t):
            depth -= 1
        if t.v in _MIXERS or (t.v == "," and depth > 0):
            mixed = True
    return mk(text, True, mixed)


_NO_WORDS = frozenset(("NULL", "nullptr", "nil", "None"))


def plainWords(st, a, to):
    """The words of a list written in place: ["-rf", dir], c("a", "b"), new String[]{"a"}."""
    b = min(to, a + MOST_TOKENS)
    out = []
    for i in range(a, b):
        t = tk(st, i)
        if t.t == "str":
            out.append(lit(plain(t)))
        elif t.t == "id" and t.v not in _NO_WORDS and (i == a or isP(st, i - 1, ",") or isOpen(tk(st, i - 1))) and (i + 1 >= b or isP(st, i + 1, ",") or isClose(tk(st, i + 1))):
            out.append(unknown(t.v))
    return out


# "language:owner.name" to what the call does with its arguments.
PLAIN = {}


def addPlain(what, names):
    for n in names.split():
        PLAIN[n] = what


addPlain("sh", "lua:os.execute lua:io.popen r:.system r:.shell r:base.system c:.system c:.popen c:std.system elixir:System.shell elixir:os.cmd")
addPlain("words", "r:.system2 r:base.system2 elixir:System.cmd java:.ProcessBuilder csharp:Process.Start csharp:.ProcessStartInfo")
addPlain("each", "julia:.run julia:.success julia:.readchomp")
addPlain("exec", "c:.execl c:.execlp c:.execle")
addPlain("delr", """java:FileUtils.deleteDirectory java:FileUtils.forceDelete java:FileUtils.cleanDirectory java:FileUtils.deleteQuietly java:FileSystemUtils.deleteRecursively java:MoreFiles.deleteRecursively
  elixir:File.rm_rf rust:fs.remove_dir_all go:os.RemoveAll r:fs.dir_delete lua:dir.rmtree lua:path.rmdir""")
addPlain("del", """lua:os.remove r:.unlink r:file.remove r:fs.file_delete julia:.rm elixir:File.rm elixir:File.rmdir java:Files.delete java:Files.deleteIfExists rust:fs.remove_file rust:fs.remove_dir
  c:.unlink c:.remove c:.rmdir go:os.Remove csharp:Directory.Delete csharp:File.Delete""")

PLAIN_SQL = frozenset(("Exec", "ExecContext", "MustExec", "Query", "QueryContext", "QueryRow", "QueryRowContext", "query", "execute", "exec", "executeUpdate", "executeQuery", "executeLargeUpdate", "prepareStatement", "execute_batch", "batch_execute", "query_drop", "mysql_query", "mysql_real_query", "sqlite3_exec", "PQexec", "SQLExecDirect", "dbExecute", "dbSendQuery", "dbSendStatement", "dbGetQuery", "ExecuteSqlRaw", "ExecuteNonQuery", "sql"))


def chainOf(st, from_):
    """The calls of a chain such as .setForce(true).setRemote("origin"), as (name, a, b)."""
    out = []
    i = skipNl(st, from_)
    while tk(st, i).t == "m" and tk(st, i + 1).t == "id":
        open_ = i + 2
        end = matchOf(st, open_) if isP(st, open_, "(") else open_ - 1
        out.append((tk(st, i + 1).v, min(open_ + 1, end), end))
        i = skipNl(st, end + 1)
    return out


def hasWord(st, a, to, words):
    b = min(to, a + MOST_TOKENS)
    for i in range(a, b):
        if tk(st, i).t == "id" and tk(st, i).v in words:
            return True
    return False


_TCL_SPLIT_RE = re.compile(r"[\n;\[\]]", re.ASCII)
_TCL_WORD_RE = re.compile(r'"[^"]*"|\{[^}]*(?:\}|\Z)|[^ \t"{]+', re.ASCII)


def scanTcl(st, src):
    """exec and file delete of a Tcl script."""
    for line in _TCL_SPLIT_RE.split(src):
        words = []
        for w in _TCL_WORD_RE.findall(line):
            text = w[1:-1] if w[:1] == '"' or w[:1] == "{" else w
            words.append(mk(text, True, "$" in text and not w.startswith("{")))
        if len(words) == 0:
            continue
        head = words[0]
        if head.s == "exec":
            rest = [w for w in words[1:] if w.s != "--" and w.s != "-ignorestderr" and w.s != "-keepnewline"]
            if len(rest) > 0:
                emitShell(st, 0, listOf(rest), None)
        elif head.s == "file" and len(words) > 1 and words[1].s == "delete":
            force = any(w.s == "-force" for w in words)
            for w in words[2:]:
                if not w.s.startswith("-"):
                    emitPath(st, 0, "fs_delete", w, force)


_BEFORE_CALL = frozenset(("return", "new", "await", "do", "then", "else", "and", "or", "not", "in", "if", "unless", "spawn", "let", "local"))
_TRUE = frozenset(("true",))
_R_TRUE = frozenset(("TRUE", "T", "true"))
_RECURSIVE = frozenset(("recursive",))
_JAVA_LISTS = frozenset(("String", "List", "Array", "arrayOf", "listOf"))


SWIFT_FOLDERS = {
    "homeDirectoryForCurrentUser": "~", "NSHomeDirectory": "~", "homeDirectory": "~", "temporaryDirectory": "/tmp", "NSTemporaryDirectory": "/tmp", "currentDirectoryPath": ".",
    "desktopDirectory": "~/Desktop", "documentDirectory": "~/Documents", "documentsDirectory": "~/Documents", "downloadsDirectory": "~/Downloads", "libraryDirectory": "~/Library",
    "moviesDirectory": "~/Movies", "musicDirectory": "~/Music", "picturesDirectory": "~/Pictures", "cachesDirectory": "~/Library/Caches", "applicationSupportDirectory": "~/Library/Application Support",
}
_SWIFT_HOLE_RE = re.compile(r"^\(([A-Za-z_][A-Za-z0-9_]*)(?:[.]path)?\)", re.ASCII)
_SWIFT_PLAIN = frozenset(("true", "false", "in"))


def _under(folder, name):
    return (folder if folder.endswith("/") else folder + "/") + name


def swiftPath(st, a, to, depth):
    """Swift: home.appendingPathComponent("Movies"), URL(fileURLWithPath: "/x"), "\\(home)/x". None when it cannot be read."""
    b = min(to, a + MOST_TOKENS)
    out = None
    for i in range(a, b):
        t = tk(st, i)
        if t.t == "str":
            text = plain(t)
            m = _SWIFT_HOLE_RE.search(text)
            if m is not None:
                head = swiftName(st, m.group(1), a, depth)
                if head is None:
                    return None
                text = head + text[len(m.group(0)):]
            if out is None:
                out = text
            elif isP(st, i - 1, "+"):
                out += text
            else:
                out = _under(out, text)
        elif t.t == "id" and out is None:
            folder = SWIFT_FOLDERS.get(t.v)
            if folder is not None:
                out = folder
            elif tk(st, i - 1).t != "m" and tk(st, i + 1).t != "m" and not isP(st, i + 1, "(") and not isP(st, i + 1, ":"):
                return swiftRest(st, swiftName(st, t.v, a, depth), i + 1, b, depth)
            elif tk(st, i - 1).t != "m" and tk(st, i + 1).t == "m":
                held = swiftName(st, t.v, a, depth)
                if held is not None:
                    return swiftRest(st, held, i + 1, b, depth)
        elif t.t == "id" and tk(st, i - 1).t != "m" and not isP(st, i + 1, ":") and t.v not in _SWIFT_PLAIN:
            return None  # a part that is only known at run time
    return out


def swiftRest(st, head, a, b, depth):
    """What follows a known folder: .appendingPathComponent("x"), + "/x"."""
    if head is None:
        return None
    out = head
    for i in range(a, b):
        t = tk(st, i)
        if t.t == "str":
            out = out + plain(t) if isP(st, i - 1, "+") else _under(out, plain(t))
        elif t.t == "id" and tk(st, i - 1).t != "m" and not isP(st, i + 1, ":") and t.v not in _SWIFT_PLAIN:
            return None
    return None if depth > 8 else out


def swiftName(st, name, before, depth):
    """let home = ...: the last value given to a name before token `before`."""
    if depth > 8:
        return None
    st.steps -= before
    if st.steps < 0:
        return None
    for i in range(before - 1, 0, -1):
        if not isId(st, i, name) or not (isId(st, i - 1, "let") or isId(st, i - 1, "var")):
            continue
        k = i + 1
        while k < before and not isP(st, k, "=") and tk(st, k).t != "nl":
            k += 1
        return swiftPath(st, k + 1, stmtEnd(st, k + 1, False), depth + 1) if isP(st, k, "=") else None
    return None


def scanPlain(st, lang):
    """Go, Rust, Java and the like are not evaluated: this only looks for calls that say everything in place."""
    for i in range(len(st.toks)):
        t = tk(st, i)
        if t.t != "id":
            continue
        before = tk(st, i - 1)
        owner = tk(st, i - 2).v if before.t == "m" else ""
        # "int system(...)" and "fn rm(...)" define a name
        if before.t == "id" and before.v not in _BEFORE_CALL:
            continue
        at = i - 2 if before.t == "m" else i
        site = Site(at, i + 1, "", None, [])
        if lang == "go" and before.t == "m" and _INPUT_RE.search(t.v) and isP(st, i + 1, "{"):
            # &eks.DeleteClusterInput{Name: aws.String("prod")}
            params = []
            for r in splitRange(st, i + 2, matchOf(st, i + 1)):
                a, b = r
                a = skipNl(st, a)
                if tk(st, a).t != "id" or not isP(st, a + 1, ":"):
                    continue
                text = firstText(st, a + 2, b)
                v = unknown(tk(st, a).v) if text is None else lit(text)
                for k in range(a + 2, b):
                    if isId(st, k, "true"):
                        v = nameVal(st, "true", 0)
                params.append((tk(st, a).v, v))
            awsCall(st, site, lowerAscii(owner), t.v[:-5], params)
            continue
        if lang == "go" and t.v == "PushOptions" and isP(st, i + 1, "{"):
            # git.PushOptions{RemoteName: "origin", RefSpecs: []config.RefSpec{"+a:b"}, Force: true}
            remote = lit("origin")
            refs = []
            words = [lit("git"), lit("push")]
            for a, b in splitRange(st, i + 2, matchOf(st, i + 1)):
                a = skipNl(st, a)
                if isId(st, a, "RemoteName"):
                    remote = plainVal(st, lang, a + 2, b)
                if isId(st, a, "RefSpecs"):
                    refs.extend(v for v in plainWords(st, a + 2, b) if v.lit)
                if isId(st, a, "Force") and hasWord(st, a + 2, b, _TRUE):
                    words.append(lit("--force"))
            emitShell(st, at, listOf(words + [remote] + refs), None)
            continue
        # lua: os.execute "rm x"
        bare = lang == "lua" and tk(st, i + 1).t == "str"
        open_ = i + 2 if isP(st, i + 1, "!") else i + 1
        if not bare and not isP(st, open_, "("):
            continue
        a = open_ if bare else open_ + 1
        end = open_ + 1 if bare else matchOf(st, open_)
        ranges = splitRange(st, a, end)
        first = ranges[0] if len(ranges) > 0 else None
        what = PLAIN.get(lang + ":" + owner + "." + t.v)
        if what is not None and first is not None:
            if what == "sh":
                emitShell(st, at, plainVal(st, lang, first[0], first[1]), None)
            elif what == "each":
                for k in range(a, end):
                    if tk(st, k).t == "str":
                        emitShell(st, at, plainVal(st, lang, k, k + 1), None)
            elif what == "words" or what == "exec":
                # execlp("rm", "rm", "-rf", dir, NULL) gives the name twice; an option such as stdout = TRUE is no word
                all_ = plainWords(st, first[0], first[1]) if what == "words" else [plainVal(st, lang, first[0], first[1])]
                for ra, rb in ranges[2 if what == "exec" else 1:2 if lang == "elixir" else len(ranges)]:
                    if isP(st, ra + 1, "=") and not isId(st, ra, "args"):
                        continue
                    all_.extend(plainWords(st, ra + 2 if isP(st, ra + 1, "=") else ra, rb))
                if lang == "csharp" and any(v.lit for v in all_):
                    emitShell(st, at, concatAll(all_, " "), None)
                elif len(all_) > 0:
                    emitShell(st, at, listOf(all_), None)
            else:
                v = plainVal(st, lang, first[0], first[1])
                deep = what == "delr" or (lang == "julia" and hasWord(st, a, end, _RECURSIVE))
                for ra, rb in ranges[1:]:
                    if isId(st, ra, "recursive") and hasWord(st, ra + 1, rb, _R_TRUE):
                        deep = True
                    if lang == "csharp" and isId(st, ra, "true"):
                        deep = True
                if v.lit and not v.dyn:
                    emitPath(st, at, "fs_delete", v, deep)
            continue
        if t.v in PLAIN_SQL:
            text = firstText(st, a, end)
            if text is not None and SQL_START.search(text):
                synthSql(st, site, text)
                continue
        if lang == "go" and owner == "exec" and (t.v == "Command" or t.v == "CommandContext"):
            words = [plainVal(st, lang, ra, rb) for ra, rb in ranges[0 if t.v == "Command" else 1:]]
            if len(words) > 0:
                emitShell(st, at, listOf(words), None)
        elif lang == "java" and t.v == "exec" and before.t == "m" and first is not None:
            # Runtime.getRuntime().exec("rm -rf x") or exec(new String[]{"rm", "-rf", "x"})
            if hasWord(st, first[0], first[1], _JAVA_LISTS):
                emitShell(st, at, listOf(plainWords(st, first[0], first[1])), None)
            else:
                emitShell(st, at, plainVal(st, lang, first[0], first[1]), None)
        elif lang == "java" and t.v == "deleteRecursively" and end == open_ + 1 and tk(st, i - 3).t == "str":
            emitPath(st, at, "fs_delete", lit(plain(tk(st, i - 3))), True)
        elif lang == "rust" and t.v == "new" and owner == "Command" and first is not None:
            words = [plainVal(st, lang, first[0], first[1])]
            for name, ca, cb in chainOf(st, end + 1):
                if name == "arg":
                    words.append(plainVal(st, lang, ca, cb))
                if name == "args":
                    words.extend(plainWords(st, ca, cb))
            emitShell(st, at, listOf(words), None)
        elif lang == "java" and t.v == "push" and before.t == "m" and first is None:
            # JGit: git.push().setForce(true).setRemote("origin").add("main").call()
            chain = chainOf(st, end + 1)
            if not any(c[0] == "call" for c in chain):
                continue
            words = [lit("git"), lit("push")]
            for name, ca, cb in chain:
                if name == "setForce" and hasWord(st, ca, cb, _TRUE):
                    words.append(lit("--force"))
            to = next((c for c in chain if c[0] == "setRemote"), None)
            words.append(plainVal(st, lang, to[1], to[2]) if to is not None else lit("origin"))
            for name, ca, cb in chain:
                if name == "add" or name == "setRefSpecs":
                    words.extend(v for v in plainWords(st, ca, cb) if v.lit)
            emitShell(st, at, listOf(words), None)
        elif lang == "swift" and t.v == "removeItem" and first is not None:
            # try FileManager.default.removeItem(at: url): a folder goes with all it holds
            path = swiftPath(st, first[0] + 2 if isP(st, first[0] + 1, ":") else first[0], first[1], 0)
            if path is not None and path != "":
                emitPath(st, at, "fs_delete", lit(path), True)
        elif lang == "csharp" and t.v == "Push" and owner == "Network":
            refs = [v for v in plainWords(st, a, end) if v.lit]
            if len(refs) > 0:
                emitShell(st, at, listOf([lit("git"), lit("push"), lit("origin")] + refs), None)
        elif lang == "r" and t.v == "dbRemoveTable" and len(ranges) > 1:
            synthSql(st, site, "DROP TABLE " + sqlName(plainVal(st, lang, ranges[1][0], ranges[1][1])))
        elif lang == "elixir" and t.v == "delete_all" and _ECTO_RE.search(owner) and not isP(st, i - 3, "|>"):
            # Repo.delete_all(Shop.Orders.Order): a schema, not a query
            whole = end > open_ + 1
            for k in range(open_ + 1, end):
                if tk(st, k).t != "m" and not _UPPER_START_RE.match(tk(st, k).v):
                    whole = False
            if whole:
                synthSql(st, site, "DELETE FROM " + tk(st, end - 1).v)


_AWS_NS_RE = re.compile(r"^\\?Aws(?:[.\\]|\Z)", re.ASCII)
_MOCK_RE = re.compile(r"^mock_[a-z0-9_]+\Z", re.ASCII)


def marks(st):
    """Notes about the whole program: '#aws' for the PHP SDK, '#mock' for a test that replaces the AWS account."""
    if st.lang == "python":
        mocks = any(x.t == "id" and x.v == "moto" for x in st.toks)
    else:
        mocks = st.lang == "node" and any(x.t == "str" and plain(x) == "aws-sdk-client-mock" for x in st.toks)
    for i in range(len(st.toks)):
        t = st.toks[i]
        if t.t != "id":
            continue
        if st.lang == "php":
            if _AWS_NS_RE.search(t.v):
                st.called.add("#aws")
        elif st.lang == "python":
            if mocks and t.v.startswith("mock_") and _MOCK_RE.search(t.v):
                # from moto import mock_aws, then with mock_aws(): or @mock_aws
                lead = i - 3 if tk(st, i - 1).t == "m" else i - 1
                if isId(st, lead, "with") or isP(st, lead, "@"):
                    st.called.add("#mock")
        elif mocks and t.v == "mockClient" and isP(st, i + 1, "("):
            st.called.add("#mock")


# Languages that are searched, not evaluated.
OTHERS = frozenset(("go", "elixir", "lua", "r", "julia", "tcl", "java", "rust", "c", "csharp", "swift"))


def analyzeInner(analyzed, src):
    other = analyzed in OTHERS
    lang = "node" if other else analyzed
    toks = lex(lang, "" if analyzed == "tcl" else plainSource(analyzed, src) if other else src)
    match, parent = linkBrackets(toks)
    st = St(lang, toks, match, parent)
    for i in range(1, len(toks)):
        def_ = tk(st, i - 2)
        if not isP(st, i, "(") or tk(st, i - 1).t != "id" or (def_.t == "id" and (def_.v == "def" or def_.v == "function" or def_.v == "sub")):
            continue
        name = tk(st, i - 1).v
        st.called.add(name)
        list_ = st.sites.get(name)
        if list_ is not None:
            list_.append(i)
        else:
            st.sites[name] = [i]
    if other:
        if analyzed == "tcl":
            scanTcl(st, src)
        else:
            scanPlain(st, analyzed)
        return [o.f for o in st.out]
    marks(st)
    collectBindings(st)
    for list_ in st.byName.values():
        list_.sort(key=lambda x: (st.binds[x].pos, x))
    collectBranches(st)
    for b in st.binds:
        head = b.path if b.kind == "path" else tk(st, b.a).v if b.kind == "val" and b.b - b.a <= 8 else tk(st, b.a).v if b.kind == "key" else ""
        if _ENV_HEAD_RE.search(head):
            st.envNames.add(b.name)
    scan(st)
    if any(t.parts is not None and any(p.hole and p.b == 0 for p in t.parts) for t in toks):
        emit(st, 0, "opaque", "", False, True, "")
    # a bare shell in a program that opened a socket is a remote shell
    if "#socket" in st.called:
        for o in list(st.out):
            if o.f["kind"] == "shell" and BARE_SHELL.search(o.f["arg"]):
                st.seq += 1
                st.out.append(Found({"kind": "opaque", "arg": "", "recursive": False, "dynamic": True, "lang": ""}, o.pos, st.seq))
    return [o.f for o in sorted(st.out, key=lambda o: (o.pos, o.seq))]


LANGS = {
    "python": "python", "python3": "python", "py": "python", "node": "node", "javascript": "node", "js": "node", "typescript": "node", "ts": "node", "deno": "node", "bun": "node",
    "ruby": "ruby", "perl": "perl", "php": "php", "powershell": "powershell", "pwsh": "powershell", "go": "go", "elixir": "elixir",
    "lua": "lua", "r": "r", "rscript": "r", "julia": "julia", "tcl": "tcl", "tclsh": "tcl", "java": "java", "kotlin": "java", "scala": "java", "groovy": "java", "rust": "rust",
    "c": "c", "cpp": "c", "c++": "c", "csharp": "csharp", "swift": "swift",
}


# Longest source that is read, in UTF-16 units.
MAX_SOURCE = 65536


def _analyze(lang, src):
    """port: analyzeCode on text that is already split into UTF-16 units."""
    global nesting
    l = LANGS.get(lowerAscii(lang))
    if l is None or src == "":
        return []
    # only whole lines of the first MAX_SOURCE units; a first line that is longer is cut
    cut = len(src) > MAX_SOURCE
    text = src[:src.rfind("\n", 0, MAX_SOURCE) + 1 or MAX_SOURCE] if cut else src
    nesting += 1
    try:
        out = analyzeInner(l, text.replace("\r\n", "\n"))
    except Exception:
        # not readable: say so instead of calling it harmless
        out = [{"kind": "opaque", "arg": "", "recursive": False, "dynamic": True, "lang": ""}]
    nesting -= 1
    if cut:
        out.append({"kind": "opaque", "arg": "", "recursive": False, "dynamic": True, "lang": ""})
    return out


# port: CPython stops at 1000 frames, far below a JavaScript engine, and a chain of `x += ...` or a
# nested expression recurses. The public function raises the limit for the length of the call.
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


def analyzeCode(lang, src):
    """What a piece of source code does to the outside world, in source order. Never throws."""
    out = _deep(_analyze, lang, _units(src))
    for f in out:
        f["arg"] = _points(f["arg"])
    return out
