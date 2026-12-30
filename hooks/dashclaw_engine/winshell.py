"""PowerShell and cmd.exe parsers. Python mirror of app/lib/engine/winshell.ts.

The conventions of the tree are described there. Neither parser throws.

# port: JavaScript indexes UTF-16 units. newState splits every astral character into its two
# surrogates, so the look ahead limits and indexes match, and the entry points join them again.
# port: the inner character loops take a whole run of ordinary characters at once. The result
# is the same as one at a time, without the quadratic string copying.
"""

import re

from .jsutil import lowerAscii


class State:
    __slots__ = ("s", "i", "ok", "depth", "names", "loop", "group")

    def __init__(self, s, i, ok, depth, names, loop, group):
        self.s = s
        self.i = i
        self.ok = ok
        self.depth = depth
        # Lower case variable name to the spelling reported.
        self.names = names
        # cmd: loop variables in scope.
        self.loop = loop
        # cmd: open parentheses.
        self.group = group


# One token of a PowerShell expression (Tok) is a dict {"op", "parts", "raw"}: an operator,
# or an operand when op is ''.

MAX_DEPTH = 40
# Longest look ahead for a type literal or a brace inside a word. Keeps the parser linear.
LOOK = 400

KNOWN_NAMES = [
    "HOME", "PWD", "PSScriptRoot", "env:USERPROFILE", "env:HOME", "env:APPDATA", "env:LOCALAPPDATA",
    "env:TEMP", "env:TMP", "env:SystemRoot", "env:windir", "env:SystemDrive", "env:ProgramFiles",
    "env:ProgramData", "env:HOMEDRIVE", "env:HOMEPATH", "env:PUBLIC", "env:PATH",
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "SystemRoot", "windir", "SystemDrive",
    "ProgramFiles", "ProgramData", "HOMEDRIVE", "HOMEPATH", "PUBLIC", "PATH", "CD",
]

_ASTRAL_RE = re.compile("[\U00010000-\U0010ffff]")

# ------------------------------------------------------------------ #
# Shared helpers                                                     #
# ------------------------------------------------------------------ #


# port: helpers for the UTF-16 view of the source
def _pair(m):
    n = ord(m.group(0)) - 0x10000
    return chr(0xD800 + (n >> 10)) + chr(0xDC00 + (n & 0x3FF))


# port: joins surrogate pairs again in every string of a finished tree
def _points(value):
    if isinstance(value, str):
        return value.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")
    if isinstance(value, list):
        return [_points(x) for x in value]
    if isinstance(value, dict):
        return {k: _points(v) for k, v in value.items()}
    return value


_EOL_RE = re.compile(r"\r\n?")


def newState(src):
    names = {}
    for n in KNOWN_NAMES:
        names[lowerAscii(n)] = n
    s = _EOL_RE.sub("\n", src)
    if s.startswith("\ufeff"):
        s = s[1:]
    s = _ASTRAL_RE.sub(_pair, s)
    return State(s, 0, True, 0, names, [], 0)


def subState(p, src):
    return State(src, 0, True, p.depth + 1, p.names, p.loop, 0)


def at(p, i):
    """Character at i, '' past the end."""
    return p.s[i] if 0 <= i < len(p.s) else ""


def has(p, text):
    return p.s.startswith(text, p.i)


def canonName(p, name):
    key = lowerAscii(name)
    known = p.names.get(key)
    if known is not None:
        return known
    p.names[key] = name
    return name


def soleLit(parts):
    """The only literal of a one part word, else None."""
    return parts[0] if len(parts) == 1 and parts[0]["t"] == "lit" else None


def trimEnd(s, chars):
    """Cut the characters of `chars` from the end."""
    return s.rstrip(chars)


def lastPart(parts):
    return parts[-1] if parts else None


def pushLit(parts, v, q):
    """Append literal text, joined to the previous run when the quoting is the same."""
    last = parts[-1] if parts else None
    if last is not None and last["t"] == "lit" and last["q"] == q:
        parts[-1] = {"t": "lit", "v": last["v"] + v, "q": q}
    else:
        parts.append({"t": "lit", "v": v, "q": q})


def pushAll(parts, more):
    # port: a list is never appended to itself by the callers
    parts.extend(more)


def litWord(raw, v):
    return {"raw": raw, "parts": [{"t": "lit", "v": v, "q": 0}]}


def isLiteral(parts):
    for x in parts:
        if x["t"] != "lit":
            return False
    return True


def litText(parts):
    return "".join([x["v"] for x in parts if x["t"] == "lit"])


def simple(words, redirects):
    return {"k": "simple", "assigns": [], "words": words, "redirects": redirects}


def compound(k, bodies, name, items):
    return {"k": k, "bodies": bodies, "name": name, "items": items, "redirects": []}


def scriptOf(cmds, ok):
    return {"items": [{"pipeline": {"cmds": cmds, "bang": False}, "sep": ""}], "ok": ok}


def isDigit(c):
    return "0" <= c <= "9" and c != ""


def isLetter(c):
    return ("a" <= c <= "z") or ("A" <= c <= "Z")


# port: sets, not strings, because '' in "abc" is True in Python
_SQ = frozenset(["'", "\u2018", "\u2019", "\u201a", "\u201b"])
_DQ = frozenset(['"', "\u201c", "\u201d", "\u201e"])
_DASH = frozenset(["-", "\u2013", "\u2014", "\u2015"])
_BLANK = frozenset([" ", "\t", "\u00a0", "\f", "\v"])


def isSq(c):
    return c in _SQ


def isDq(c):
    return c in _DQ


def isDash(c):
    return c in _DASH


def isBlank(c):
    return c in _BLANK


def isNameChar(c):
    if c == "":
        return False
    if isLetter(c) or isDigit(c) or c == "_":
        return True
    return c > "\u00bf" and not isSq(c) and not isDq(c) and not isDash(c)


def lettersAt(p, i):
    """Run of ASCII letters at i, lower case."""
    j = i
    while isLetter(at(p, j)):
        j += 1
    return lowerAscii(p.s[i:j])


# ------------------------------------------------------------------ #
# PowerShell: blanks, comments, terminators                          #
# ------------------------------------------------------------------ #


def psBlanks(p):
    """Blanks, line continuations and comments. Stops at a newline."""
    while p.i < len(p.s):
        c = at(p, p.i)
        if isBlank(c):
            p.i += 1
        elif c == "`" and at(p, p.i + 1) == "\n":
            p.i += 2
        elif c == "#":
            while p.i < len(p.s) and at(p, p.i) != "\n":
                p.i += 1
        elif c == "<" and at(p, p.i + 1) == "#":
            end = p.s.find("#>", p.i + 2)
            if end < 0:
                p.ok = False
                p.i = len(p.s)
            else:
                p.i = end + 2
        else:
            return


def psLines(p):
    psBlanks(p)
    while at(p, p.i) == "\n":
        p.i += 1
        psBlanks(p)


_PS_TERM = frozenset(["", "\n", ";", "|", "&", ")", "}"])


def psTerm(c):
    return c in _PS_TERM


_PS_KEYWORD_END = frozenset(["", "\n", "(", "{", ";", "}", ")", "#", "`"]) | _BLANK


def psKeyword(p):
    """Keyword at the cursor in lower case, '' when the text there is an ordinary word."""
    w = lettersAt(p, p.i)
    if w == "":
        return ""
    if at(p, p.i + len(w)) in _PS_KEYWORD_END:
        return w
    return ""


def psNext(p, words):
    """Move past one of the words when it comes next, even on a later line."""
    save = p.i
    ok = p.ok
    psLines(p)
    w = psKeyword(p)
    if w != "" and w in words:
        p.i += len(w)
        return w
    p.i = save
    p.ok = ok
    return ""


# ------------------------------------------------------------------ #
# PowerShell: scripts and statements                                 #
# ------------------------------------------------------------------ #


def psScript(p, stop):
    """Statements up to the stop character ('' for the end of the text), which is not consumed."""
    items = []
    saved = p.ok
    p.ok = True
    while True:
        psLines(p)
        c = at(p, p.i)
        if c == "":
            if stop != "":
                p.ok = False
            break
        if c == stop:
            break
        if c == ";":
            p.i += 1
            continue
        if c == ")" or c == "}" or c == "|" or has(p, "&&"):
            p.ok = False
            for it in items[-1:]:
                if it["sep"] == "":
                    it["sep"] = ";"
            p.i += 1
            continue
        before = p.i
        psStatement(p, items)
        if p.i == before:
            p.ok = False
            p.i += 1
    out = {"items": items, "ok": p.ok}
    p.ok = saved and p.ok
    return out


def psBlock(p, close):
    """Nested script. The cursor is on the opening character."""
    p.i += 1
    if p.depth >= MAX_DEPTH:
        p.ok = False
        return {"items": [], "ok": False}
    p.depth += 1
    out = psScript(p, close)
    p.depth -= 1
    if at(p, p.i) == close:
        p.i += 1
    return out


def psStatement(p, items):
    if at(p, p.i) == ":" and isNameChar(at(p, p.i + 1)):
        p.i += 1
        while isNameChar(at(p, p.i)):
            p.i += 1
        psLines(p)
    pipeline = psPipeline(p)
    psBlanks(p)
    sep = ";"
    if at(p, p.i) == "\n":
        psContinues(p)
    c = at(p, p.i)
    if has(p, "&&"):
        sep = "&&"
        p.i += 2
    elif has(p, "||"):
        sep = "||"
        p.i += 2
    elif c == "&":
        sep = "&"
        p.i += 1
    elif c == ";" or c == "\n":
        p.i += 1
    elif c == "" or c == ")" or c == "}":
        sep = ""
    if len(pipeline["cmds"]) > 0:
        items.append({"pipeline": pipeline, "sep": sep})


def psContinues(p):
    """At a newline: move to a pipe or a chain operator that starts a later line."""
    save = p.i
    ok = p.ok
    psLines(p)
    if at(p, p.i) == "|" or has(p, "&&"):
        return
    p.i = save
    p.ok = ok


def psPipeline(p):
    cmds = []
    while True:
        for c in psCommand(p, len(cmds) == 0):
            cmds.append(c)
        psBlanks(p)
        if at(p, p.i) == "\n":
            psContinues(p)
        if at(p, p.i) != "|" or at(p, p.i + 1) == "|":
            break
        p.i += 1
        psLines(p)
        if psTerm(at(p, p.i)) and at(p, p.i) != "&":
            p.ok = False
            break
    return {"cmds": cmds, "bang": False}


def psCommand(p, first):
    """One pipeline element. A parenthesised pipeline can give several commands, `param()` none."""
    psBlanks(p)
    c = at(p, p.i)
    n = at(p, p.i + 1)
    called = False
    if c == "&" and n != "&":
        called = True
    elif c == "." and (isBlank(n) or isSq(n) or isDq(n) or n == "(" or n == "{" or n == "$"):
        called = True
    if called:
        p.i += 1
        psBlanks(p)
        c = at(p, p.i)
    if c == "{":
        return [psGroup(p)]
    if called:
        return [psSimple(p)]
    if first:
        if c == "[":
            psAttributes(p)
        kw = psKeyword(p)
        if kw != "":
            save = p.i
            out = psKeywordCommand(p, kw)
            if out is not None:
                return out
            p.i = save
    if psExprStart(p):
        return psExprCommand(p)
    return [psSimple(p)]


def psAttributes(p):
    """[CmdletBinding()] param(...): move past the attributes when a parameter list follows them."""
    save = p.i
    ok = p.ok
    while at(p, p.i) == "[":
        end = psTypeEnd(p)
        if end < 0:
            break
        p.i = end
        psLines(p)
    if psKeyword(p) == "param":
        return
    p.i = save
    p.ok = ok


def psGroup(p):
    """A block run as a command, with its arguments."""
    body = psBlock(p, "}")
    rest = psSimple(p)
    bodies = []
    if len(rest["words"]) > 0:
        parts = []
        raws = []
        for w in rest["words"]:
            if len(parts) > 0:
                pushLit(parts, ",", 0)
                raws.append(" ")
            pushAll(parts, w["parts"])
            raws.append(w["raw"])
        raw = "".join(raws)
        assign = {"name": canonName(p, "args"), "value": {"raw": raw, "parts": parts}}
        bodies.append(scriptOf([{"k": "simple", "assigns": [assign], "words": [], "redirects": []}], True))
    bodies.append(body)
    out = compound("group", bodies, "", [])
    out["redirects"] = rest["redirects"]
    return out


def psBody(p):
    """Body in braces, after optional blank lines."""
    psLines(p)
    if at(p, p.i) == "{":
        return psBlock(p, "}")
    p.ok = False
    return {"items": [], "ok": False}


def psCond(p):
    """Condition in parentheses."""
    psLines(p)
    if at(p, p.i) != "(":
        p.ok = False
        return {"items": [], "ok": False}
    out = psBlock(p, ")")
    for it in out["items"]:
        for cmd in it["pipeline"]["cmds"]:
            if cmd["k"] == "simple" and cmd["words"] and cmd["words"][0]["raw"] == "":
                cmd["words"][0] = litWord("", "test")
    return out


_FUNC_SCOPE_RE = re.compile(r"^(?:[Gg]lobal|[Ss]cript|[Ll]ocal|[Pp]rivate):", re.ASCII)


def psKeywordCommand(p, kw):
    """Statements that start with a keyword. None: the word is an ordinary command here."""
    p.i += len(kw)
    afterWord = p.i
    psLines(p)
    c = at(p, p.i)
    if kw == "if" or kw == "while" or kw == "switch" or kw == "for" or kw == "foreach":
        if kw != "switch" and c != "(":
            return None
        if kw == "if":
            return [psIf(p)]
        if kw == "while":
            cond = psCond(p)
            return [compound("loop", [cond, psBody(p)], "", [])]
        if kw == "for":
            head = psCond(p)
            return [compound("loop", [head, psBody(p)], "", [])]
        if kw == "foreach":
            return [psForeach(p)]
        return psSwitch(p)
    if kw == "do" or kw == "try":
        if c != "{":
            return None
        bodies = [psBody(p)]
        if kw == "do":
            if psNext(p, ["while", "until"]) != "":
                bodies.append(psCond(p))
            else:
                p.ok = False
            return [compound("loop", bodies, "", [])]
        while True:
            w = psNext(p, ["catch", "finally"])
            if w == "":
                break
            psLines(p)
            while at(p, p.i) == "[":
                end = psTypeEnd(p)
                if end < 0:
                    break
                p.i = end
                psLines(p)
                if at(p, p.i) == ",":
                    p.i += 1
                psLines(p)
            bodies.append(psBody(p))
        return [compound("group", bodies, "", [])]
    if kw == "function" or kw == "filter" or kw == "workflow" or kw == "configuration":
        start = p.i
        while p.i < len(p.s):
            x = at(p, p.i)
            if isBlank(x) or x == "(" or x == "{" or psTerm(x):
                break
            p.i += 1
        name = _FUNC_SCOPE_RE.sub("", p.s[start:p.i], count=1)
        psLines(p)
        if name == "" or (at(p, p.i) != "(" and at(p, p.i) != "{"):
            return None
        bodies = []
        if at(p, p.i) == "(":
            params = psParams(p)
            if params is not None:
                bodies.append(scriptOf([params], True))
        bodies.append(psBody(p))
        return [compound("func", bodies, name, [])]
    if kw == "param":
        if c != "(":
            return None
        params = psParams(p)
        return [] if params is None else [params]
    if (kw == "begin" or kw == "process" or kw == "end" or kw == "clean" or kw == "dynamicparam" or kw == "trap"
            or kw == "data" or kw == "inlinescript" or kw == "parallel" or kw == "sequence"):
        if kw == "trap" and c == "[":
            end = psTypeEnd(p)
            if end >= 0:
                p.i = end
            psLines(p)
        if at(p, p.i) != "{":
            return None
        return [compound("group", [psBody(p)], "", [])]
    if kw == "class" or kw == "enum":
        while p.i < len(p.s) and not psTerm(at(p, p.i)) and at(p, p.i) != "{":
            p.i += 1
        if at(p, p.i) != "{":
            return None
        p.ok = False
        return [compound("group", [psBody(p)], "", [])]
    if kw == "using":
        w = psKeyword(p)
        if w != "namespace" and w != "module" and w != "assembly":
            return None
        while p.i < len(p.s) and at(p, p.i) != "\n" and at(p, p.i) != ";":
            p.i += 1
        return []
    if kw == "return" or kw == "throw":
        p.i = afterWord
        psBlanks(p)
        if psTerm(at(p, p.i)) and at(p, p.i) != "&":
            return [simple([litWord(kw, kw)], [])]
        if p.depth >= MAX_DEPTH:
            return None
        p.depth += 1
        out = psCommand(p, True)
        p.depth -= 1
        return out
    return None


def psIf(p):
    bodies = [psCond(p)]
    bodies.append(psBody(p))
    while True:
        w = psNext(p, ["elseif", "else"])
        if w == "":
            break
        if w == "elseif" or psNext(p, ["if"]) != "":
            bodies.append(psCond(p))
            bodies.append(psBody(p))
            continue
        bodies.append(psBody(p))
        break
    return compound("if", bodies, "", [])


def psForeach(p):
    """foreach ($x in list) { }. The cursor is on the parenthesis."""
    p.i += 1
    psLines(p)
    name = ""
    if at(p, p.i) == "$":
        v = psVar(p, 0)
        if v["t"] == "var":
            name = v["name"]
    if name == "" or psNext(p, ["in"]) == "":
        p.ok = False
    # The list ends at the closing parenthesis, so it is read as a block without its opener.
    start = p.i
    p.i -= 1
    lst = psBlock(p, ")")
    raw = trimEnd(p.s[start:p.i], " \t\n)").lstrip(" \t\n")
    v = psValueOf(lst)
    items = []
    if v is not None:
        items = psElems(v["parts"], raw)
    elif len(lst["items"]) > 0:
        items = [{"raw": raw, "parts": [{"t": "cmd", "script": lst, "q": 0}]}]
    return compound("for", [psBody(p)], name, items)


def psSwitch(p):
    items = []
    while isDash(at(p, p.i)):
        w = psArg(p)
        psBlanks(p)
        if lowerAscii(litText(w["parts"])) == "-file" and not psTerm(at(p, p.i)):
            items.append(psArg(p))
            psBlanks(p)
    if at(p, p.i) == "(":
        start = p.i
        script = psBlock(p, ")")
        items.append(psScriptWord(script, p.s[start:p.i]))
    psLines(p)
    if len(items) == 0 or at(p, p.i) != "{":
        return None
    p.i += 1
    bodies = []
    if p.depth >= MAX_DEPTH:
        p.ok = False
        return [compound("case", bodies, "", items)]
    p.depth += 1
    while True:
        psLines(p)
        c = at(p, p.i)
        if c == "" or c == "}":
            break
        if c == ";":
            p.i += 1
            continue
        before = p.i
        if c == "{":
            bodies.append(psBlock(p, "}"))
        else:
            parts = []
            if isSq(c) or isDq(c) or c == "$" or c == "(" or c == "[":
                pushAll(parts, psPrimary(p))
            else:
                psWordParts(p, parts)
            if not isLiteral(parts):
                word = {"raw": p.s[before:p.i], "parts": parts}
                bodies.append(scriptOf([simple([litWord("", "test"), word], [])], True))
        psLines(p)
        if at(p, p.i) == "{":
            bodies.append(psBlock(p, "}"))
        else:
            p.ok = False
        if p.i == before:
            p.i += 1
    p.depth -= 1
    if at(p, p.i) == "}":
        p.i += 1
    else:
        p.ok = False
    return [compound("case", bodies, "", items)]


def psParams(p):
    """Parameter list. Defaults are assignments; None when there are none."""
    out = simple([], [])
    p.i += 1
    if p.depth >= MAX_DEPTH:
        p.ok = False
        return None
    p.depth += 1
    while True:
        psLines(p)
        c = at(p, p.i)
        if c == "" or c == ")":
            break
        if c == ",":
            p.i += 1
            continue
        if c == "[":
            end = psTypeEnd(p)
            if end >= 0:
                p.i = end
                continue
        if c == "$":
            v = psVar(p, 0)
            psLines(p)
            if at(p, p.i) == "=":
                p.i += 1
                psLines(p)
                start = p.i
                toks = psExpr(p, True)
                if v["t"] == "var":
                    out["assigns"].append({"name": v["name"], "value": psToksWord(toks, p.s[start:p.i])})
            elif v["t"] == "var":
                out["assigns"].append({"name": v["name"], "value": {"raw": "", "parts": []}})
            continue
        p.ok = False
        p.i += 1
    p.depth -= 1
    if at(p, p.i) == ")":
        p.i += 1
    else:
        p.ok = False
    if len(out["assigns"]) == 0:
        return None
    # the word tells a parameter list from plain assignments
    out["words"].append(litWord("param", "param"))
    return out


# ------------------------------------------------------------------ #
# PowerShell: command mode                                           #
# ------------------------------------------------------------------ #


def psSimple(p):
    words = []
    redirects = []
    while True:
        psBlanks(p)
        c = at(p, p.i)
        if psTerm(c):
            break
        if psRedirect(p, redirects):
            continue
        if has(p, "--%") and (isBlank(at(p, p.i + 3)) or at(p, p.i + 3) == ""):
            p.i += 3
            psVerbatim(p, words)
            break
        before = p.i
        w = psArg(p)
        if p.i == before:
            p.ok = False
            p.i += 1
            continue
        words.append(w)
    return simple(words, redirects)


def psVerbatim(p, words):
    """Text after the stop parsing token: plain words up to a pipe or the end of the line."""
    while True:
        while isBlank(at(p, p.i)):
            p.i += 1
        c = at(p, p.i)
        if c == "" or c == "\n" or c == "|":
            return
        start = p.i
        parts = []
        quoted = False
        while True:
            c = at(p, p.i)
            if c == "" or c == "\n" or (not quoted and (isBlank(c) or c == "|")):
                break
            if c == '"':
                quoted = not quoted
                pushLit(parts, "", 2)
                p.i += 1
            elif c == "%":
                n = len(parts)
                cmdVar(p, parts, 2 if quoted else 0)
                last = lastPart(parts)
                if len(parts) > n and last is not None and last["t"] == "var":
                    parts[-1] = {"t": "var", "name": canonName(p, "env:" + last["name"]), "op": last["op"], "q": last["q"]}
            else:
                pushLit(parts, c, 2 if quoted else 0)
                p.i += 1
        if quoted:
            p.ok = False
        words.append({"raw": p.s[start:p.i], "parts": parts})


def psRedirect(p, redirects):
    """Reads one redirection when there is one at the cursor."""
    j = p.i
    c = at(p, j)
    fd = None
    every = False  # port: `all` in the TypeScript
    if isDigit(c) or c == "*":
        if c == "*":
            every = True
        else:
            fd = ord(c) - 48
        j += 1
        c = at(p, j)
        if c != ">":
            return False
    if c == "<":
        # PowerShell reserves '<'; the text is still read as an input file.
        p.ok = False
        p.i = j + 1
        psBlanks(p)
        redirects.append({"fd": None, "op": "<", "target": psArg(p), "heredoc": None, "heredocQuoted": False})
        return True
    if c != ">":
        return False
    j += 1
    op = ">"
    if at(p, j) == ">":
        op = ">>"
        j += 1
    elif at(p, j) == "&" and isDigit(at(p, j + 1)):
        d = at(p, j + 1)
        p.i = j + 2
        redirects.append({"fd": fd, "op": ">&", "target": litWord(d, d), "heredoc": None, "heredocQuoted": False})
        return True
    if every:
        op = "&" + op
    p.i = j
    psBlanks(p)
    if psTerm(at(p, p.i)):
        p.ok = False
    target = psArg(p)
    if lowerAscii(target["raw"]) == "$null":
        target = litWord(target["raw"], "/dev/null")
    redirects.append({"fd": fd, "op": op, "target": target, "heredoc": None, "heredocQuoted": False})
    return True


def psArg(p):
    """One argument. A comma list is one word."""
    start = p.i
    parts = []
    end = p.i
    while True:
        psWordParts(p, parts)
        end = p.i
        ok = p.ok
        psBlanks(p)
        if at(p, p.i) != ",":
            p.i = end
            p.ok = ok
            break
        p.i += 1
        end = p.i
        if len(parts) > 0:
            pushLit(parts, ",", 0)
        psLines(p)
        if psTerm(at(p, p.i)):
            break
    return {"raw": p.s[start:end], "parts": parts}


# port: a run of characters that psWordParts would append one at a time
_PS_WORD_RUN = re.compile(r"""[^ \t\u00a0\f\v\n;|&(){}<>,`'"$@\u2018\u2019\u201a\u201b\u201c\u201d\u201e]+""")


def psWordParts(p, parts):
    """Reads the pieces of one word in command mode and appends them."""
    first = True
    c0 = at(p, p.i)
    if c0 == "~":
        n = at(p, p.i + 1)
        if n == "/" or n == "\\" or n == "," or isBlank(n) or psTerm(n):
            parts.append({"t": "tilde", "v": ""})
            p.i += 1
            first = False
    elif c0 != "-" and isDash(c0):
        pushLit(parts, "-", 0)
        p.i += 1
        first = False
    while p.i < len(p.s):
        c = at(p, p.i)
        if isBlank(c) or psTerm(c) or c == "," or c == ">" or c == "<":
            return
        if c == "`":
            if at(p, p.i + 1) == "\n":
                return
            pushLit(parts, psEscape(p), 0)
        elif isSq(c):
            psSingle(p, parts)
        elif isDq(c):
            psDouble(p, parts)
        elif c == "$":
            if at(p, p.i + 1) == "(":
                psDollarParen(p, parts, 0)
            elif first:
                start = p.i
                pushAll(parts, psPostfix(p, start, [psVar(p, 0)], False))
            else:
                v = psVar(p, 0)
                if v["t"] == "lit":
                    pushLit(parts, v["v"], 0)
                else:
                    parts.append(v)
        elif c == "(":
            if not first:
                return
            start = p.i
            pushAll(parts, psPostfix(p, start, psParen(p), False))
        elif c == "@" and first:
            psAt(p, parts)
        elif c == "{":
            prev = "" if first else at(p, p.i - 1)
            end = psBraceEnd(p) if at(p, p.i + 1) == "{" or prev == "@" or prev == "^" or prev == "=" else -1
            if end < 0:
                if first:
                    parts.append({"t": "cmd", "script": psBlock(p, "}"), "q": 0})
                return
            pushLit(parts, p.s[p.i:end], 0)
            p.i = end
        else:
            run = _PS_WORD_RUN.match(p.s, p.i)
            if run is not None:
                pushLit(parts, run.group(0), 0)
                p.i = run.end()
            else:
                pushLit(parts, c, 0)
                p.i += 1
        first = False


def psBraceEnd(p):
    """End of a blank free `{...}` inside a word such as HEAD@{1}, or -1."""
    depth = 0
    j = p.i
    top = p.i + LOOK
    while j < len(p.s) and j < top:
        c = at(p, j)
        if isBlank(c) or c == "\n":
            return -1
        if c == "{":
            depth += 1
        if c == "}":
            depth -= 1
            if depth == 0:
                return j + 1
        j += 1
    return -1


_PS_ESCAPES = {"n": "\n", "r": "\r", "t": "\t", "0": "\0", "a": "\x07", "b": "\b", "f": "\f", "v": "\v"}
_HEX = frozenset("0123456789abcdefABCDEF")


def psEscape(p):
    """Backtick escape. The cursor is on the backtick."""
    c = at(p, p.i + 1)
    p.i += 2
    if c == "":
        p.i = len(p.s)
        p.ok = False
        return ""
    if c in _PS_ESCAPES:
        return _PS_ESCAPES[c]
    if c == "u" and at(p, p.i) == "{":
        j = p.i + 1
        code = 0
        while j < p.i + 7 and at(p, j) in _HEX:
            code = code * 16 + int(at(p, j), 16)
            j += 1
        if at(p, j) == "}" and j > p.i + 1 and code <= 0x10FFFF and (code < 0xD800 or code > 0xDFFF):
            p.i = j + 1
            return chr(code)
    return c


def psSingle(p, parts):
    p.i += 1
    v = []
    while True:
        c = at(p, p.i)
        if c == "":
            p.ok = False
            break
        p.i += 1
        if isSq(c):
            if not isSq(at(p, p.i)):
                break
            p.i += 1
        v.append(c)
    parts.append({"t": "lit", "v": "".join(v), "q": 1})


def psDouble(p, parts):
    p.i += 1
    psExpandable(p, parts, True)


# port: runs of characters that psExpandable would append one at a time
_PS_QUOTED_RUN = re.compile(r'[^"\u201c\u201d\u201e`$]+')
_PS_HERE_RUN = re.compile(r"[^`$]+")


def psExpandable(p, parts, quoted):
    """Text with expansions, up to the closing quote (quoted) or the end of the text (here string)."""
    out = []
    plain = _PS_QUOTED_RUN if quoted else _PS_HERE_RUN
    while True:
        c = at(p, p.i)
        if c == "":
            if quoted:
                p.ok = False
            break
        if quoted and isDq(c):
            p.i += 1
            if not isDq(at(p, p.i)):
                break
            pushLit(out, c, 2)
            p.i += 1
        elif c == "`":
            if at(p, p.i + 1) == "\n":
                pushLit(out, "\n", 2)
                p.i += 2
            else:
                pushLit(out, psEscape(p), 2)
        elif c == "$" and at(p, p.i + 1) == "(":
            psDollarParen(p, out, 2)
        elif c == "$":
            v = psVar(p, 2)
            if v["t"] == "lit":
                pushLit(out, v["v"], 2)
            else:
                out.append(v)
        else:
            run = plain.match(p.s, p.i)
            pushLit(out, run.group(0), 2)
            p.i = run.end()
    if len(out) == 0:
        out.append({"t": "lit", "v": "", "q": 2})
    pushAll(parts, out)


def psVar(p, q):
    """Variable at the cursor. A dollar sign that starts nothing is a literal."""
    p.i += 1
    c = at(p, p.i)
    if c == "{":
        end = p.s.find("}", p.i)
        if end < 0:
            p.ok = False
            p.i += 1
            return {"t": "lit", "v": "${", "q": q}
        name = p.s[p.i + 1:end]
        p.i = end + 1
        return {"t": "var", "name": psName(p, name), "op": "", "q": q}
    if c == "$" or c == "?" or c == "^":
        p.i += 1
        return {"t": "var", "name": c, "op": "", "q": q}
    if not isNameChar(c):
        return {"t": "lit", "v": "$", "q": q}
    start = p.i
    while isNameChar(at(p, p.i)):
        p.i += 1
    if at(p, p.i) == ":" and isNameChar(at(p, p.i + 1)):
        p.i += 1
        while isNameChar(at(p, p.i)):
            p.i += 1
    text = p.s[start:p.i]
    low = lowerAscii(text)
    if low == "true" or low == "false" or low == "null":
        return {"t": "lit", "v": "$" + low, "q": q}
    return {"t": "var", "name": psName(p, text), "op": "", "q": q}


def psName(p, text):
    """Reported name of a variable: scope dropped, usual spelling."""
    k = text.find(":")
    if k > 0:
        scope = lowerAscii(text[:k])
        rest = text[k + 1:]
        if scope == "env":
            return canonName(p, "env:" + rest)
        if scope in ("global", "script", "local", "private", "using", "variable"):
            return canonName(p, rest)
    return canonName(p, text)


def psDollarParen(p, parts, q):
    """`$(...)`. A plain value inside is used directly, anything else is a command part."""
    p.i += 1
    script = psBlock(p, ")")
    v = psValueOf(script)
    if v is not None:
        plain = True
        for x in v["parts"]:
            if x["t"] != "lit" and x["t"] != "var":
                plain = False
        if plain:
            for x in v["parts"]:
                if x["t"] == "lit":
                    pushLit(parts, x["v"], q)
                elif x["t"] == "var":
                    parts.append({"t": "var", "name": x["name"], "op": x["op"], "q": q})
            return
    parts.append({"t": "cmd", "script": script, "q": q})


def psParen(p):
    """`(...)` as a value."""
    script = psBlock(p, ")")
    v = psValueOf(script)
    if v is not None:
        return v["parts"]
    return [{"t": "cmd", "script": script, "q": 0}]


def psValueOf(script):
    """The value of a script that is one bare expression, else None."""
    if not script["ok"] or len(script["items"]) != 1:
        return None
    item = script["items"][0]
    if len(item["pipeline"]["cmds"]) != 1:
        return None
    c = item["pipeline"]["cmds"][0]
    if c["k"] != "simple" or len(c["redirects"]) > 0 or len(c["words"]) != 2:
        return None
    head = c["words"][0]
    value = c["words"][1]
    if head["raw"] != "" or litText(head["parts"]) != "Write-Output":
        return None
    return value


def psScriptWord(script, raw):
    v = psValueOf(script)
    if v is not None:
        return {"raw": raw, "parts": v["parts"]}
    return {"raw": raw, "parts": [{"t": "cmd", "script": script, "q": 0}]}


def psAt(p, parts):
    """Everything that starts with '@': arrays, hash tables, here strings, splatting."""
    n = at(p, p.i + 1)
    if n == "(":
        p.i += 1
        start = p.i - 1
        pushAll(parts, psPostfix(p, start, psParen(p), False))
        return
    if n == "{":
        psHash(p, parts)
        return
    if isSq(n) or isDq(n):
        j = p.i + 2
        while isBlank(at(p, j)):
            j += 1
        if at(p, j) == "\n":
            q = "'" if isSq(n) else '"'
            end = p.s.find("\n" + q + "@", j)
            body = ""
            if end < 0:
                p.ok = False
                body = p.s[j + 1:]
                p.i = len(p.s)
            else:
                body = p.s[j + 1:end] if end > j else ""
                p.i = end + 3
            if q == "'":
                parts.append({"t": "lit", "v": body, "q": 1})
            else:
                sub = subState(p, body)
                psExpandable(sub, parts, False)
                if not sub.ok:
                    p.ok = False
            return
    if isNameChar(n):
        v = psVar(p, 0)
        parts.append(v)
        return
    pushLit(parts, "@", 0)
    p.i += 1


def psHash(p, parts):
    """`@{ key = value; ... }` as one word that keeps the parts of its values."""
    p.i += 2
    pushLit(parts, "@{", 0)
    if p.depth >= MAX_DEPTH:
        p.ok = False
        return
    p.depth += 1
    count = 0
    while True:
        psLines(p)
        c = at(p, p.i)
        if c == "" or c == "}":
            break
        if c == ";":
            p.i += 1
            continue
        if c == ")" or c == "|" or c == "&" or c == "=":
            p.ok = False
            p.i += 1
            continue
        if count > 0:
            pushLit(parts, ";", 0)
        count += 1
        before = p.i
        if isSq(c) or isDq(c) or c == "$" or c == "(" or c == "[":
            pushAll(parts, psPrimary(p))
        else:
            while p.i < len(p.s) and at(p, p.i) != "=" and not isBlank(at(p, p.i)) and not psTerm(at(p, p.i)):
                p.i += 1
            pushLit(parts, p.s[before:p.i], 0)
        psBlanks(p)
        if at(p, p.i) == "=":
            p.i += 1
            pushLit(parts, "=", 0)
            psLines(p)
            pushAll(parts, psValue(p)["parts"])
        if p.i == before:
            p.ok = False
            p.i += 1
    p.depth -= 1
    if at(p, p.i) == "}":
        p.i += 1
    else:
        p.ok = False
    pushLit(parts, "}", 0)


# ------------------------------------------------------------------ #
# PowerShell: expression mode                                        #
# ------------------------------------------------------------------ #


_PS_NUMBER_RE = re.compile(r"^[0-9.]+(?:[KkMmGgTtPp][Bb])?\Z|^0[Xx][0-9A-Fa-f]+\Z", re.ASCII)


def psExprStart(p):
    """True when the statement at the cursor is an expression, not a command."""
    c = at(p, p.i)
    n = at(p, p.i + 1)
    if c == "$" or c == "(" or c == "@" or c == "," or c == "!" or isSq(c) or isDq(c):
        return True
    if c == "[":
        return psTypeEnd(p) >= 0
    if c == "+" or isDash(c):
        if n == "$" or n == "(" or isDigit(n) or n == c:
            return True
        w = lettersAt(p, p.i + 1)
        return w in ("not", "bnot", "join", "split", "csplit", "isplit")
    if isDigit(c):
        j = p.i
        while isNameChar(at(p, j)) or at(p, j) == ".":
            j += 1
        x = at(p, j)
        if not (isBlank(x) or psTerm(x) or x == "," or x == "+" or x == "-" or x == "*" or x == "/"):
            return False
        return _PS_NUMBER_RE.search(p.s[p.i:j]) is not None
    return False


def psTypeEnd(p):
    """End of the type literal at the cursor (after its bracket), or -1."""
    depth = 0
    j = p.i
    top = p.i + LOOK
    if not (isLetter(at(p, j + 1)) or isBlank(at(p, j + 1)) or at(p, j + 1) == "_"):
        return -1
    while j < len(p.s) and j < top:
        c = at(p, j)
        if c == "[":
            depth += 1
        if c == "]":
            depth -= 1
            if depth == 0:
                return j + 1
        j += 1
    return -1


def psAssignHead(p):
    """Assignment at the cursor: the names, and the position and text of the operator. Look ahead only."""
    save = p.i
    names = []
    out = None
    ok = p.ok
    while True:
        while isBlank(at(p, p.i)):
            p.i += 1
        if at(p, p.i) == "[":
            end = psTypeEnd(p)
            if end < 0:
                break
            p.i = end
            continue
        if at(p, p.i) != "$" or at(p, p.i + 1) == "(":
            break
        v = psVar(p, 0)
        name = v["name"] if v["t"] == "var" else litText([v])[1:]
        tail = p.i
        while p.i < tail + LOOK:
            c = at(p, p.i)
            if c == "." and isNameChar(at(p, p.i + 1)):
                p.i += 1
                while isNameChar(at(p, p.i)):
                    p.i += 1
            elif c == "[":
                j = p.i
                depth = 0
                while j < len(p.s) and j < tail + LOOK:
                    if at(p, j) == "[":
                        depth += 1
                    if at(p, j) == "]":
                        depth -= 1
                    if depth == 0 or at(p, j) == "\n":
                        break
                    j += 1
                if at(p, j) != "]":
                    break
                p.i = j + 1
            else:
                break
        name += p.s[tail:p.i]
        names.append(name)
        while isBlank(at(p, p.i)):
            p.i += 1
        if at(p, p.i) == ",":
            p.i += 1
            continue
        c = at(p, p.i)
        n = at(p, p.i + 1)
        if c == "=" and n != "=":
            out = {"names": names, "op": "=", "end": p.i + 1}
        elif c in ("+", "-", "*", "/", "%") and n == "=":
            out = {"names": names, "op": c + "=", "end": p.i + 2}
        elif has(p, "??="):
            out = {"names": names, "op": "??=", "end": p.i + 3}
        elif (has(p, "++") or has(p, "--")) and len(names) == 1:
            out = {"names": names, "op": c + c, "end": p.i + 2}
        break
    p.i = save
    p.ok = ok
    return out


def psValue(p):
    """The statement on the right of '=' as one word."""
    start = p.i
    if p.depth >= MAX_DEPTH:
        p.ok = False
        return {"raw": "", "parts": []}
    p.depth += 1
    saved = p.ok
    p.ok = True
    c = at(p, p.i)
    parts = []
    if c == "{":
        parts = psPrimary(p)
        p.ok = p.ok and saved
    elif psTerm(c) and c != "&":
        p.ok = False
    else:
        pipeline = psPipeline(p)
        script = {"items": [{"pipeline": pipeline, "sep": ""}] if len(pipeline["cmds"]) > 0 else [], "ok": p.ok}
        p.ok = saved and p.ok
        parts = psScriptWord(script, "")["parts"]
    p.depth -= 1
    return {"raw": p.s[start:p.i], "parts": parts}


def psExprCommand(p):
    """A statement in expression mode: an assignment, a call, or a printed value."""
    head = psAssignHead(p)
    if head is not None:
        assigns = []
        start = p.i
        p.i = head["end"]
        value = {"raw": p.s[start:p.i], "parts": []}
        if head["op"] != "++" and head["op"] != "--":
            psLines(p)
            value = psValue(p)
        for name in head["names"]:
            parts = value["parts"]
            if head["op"] != "=" and head["op"] != "??=":
                parts = [{"t": "var", "name": name, "op": "", "q": 0}]
                pushAll(parts, value["parts"])
            assigns.append({"name": name, "value": {"raw": value["raw"], "parts": parts}})
        return [{"k": "simple", "assigns": assigns, "words": [], "redirects": []}]
    start = p.i
    toks = psExpr(p, False)
    text = trimEnd(p.s[start:p.i], " \t")
    redirects = []
    psBlanks(p)
    while psRedirect(p, redirects):
        psBlanks(p)
    if len(toks) == 1 and toks[0]["op"] == "":
        only = toks[0]
        if len(only["parts"]) == 1 and only["parts"][0]["t"] == "cmd" and len(only["parts"][0]["script"]["items"]) > 0:
            script = only["parts"][0]["script"]
            item = script["items"][0]
            cmds = item["pipeline"]["cmds"]
            cmd = cmds[0] if cmds else None
            if len(script["items"]) == 1 and cmd is not None and (len(redirects) == 0 or len(cmds) == 1):
                for r in redirects:
                    cmd["redirects"].append(r)
                return cmds
            group = compound("group", [script], "", [])
            group["redirects"] = redirects
            return [group]
    return [psToksCommand(toks, text, redirects)]


_PS_TRANSFORM_RE = re.compile(r"^-(?:[ic]?(?:replace|split)|join|f)\Z", re.ASCII)


def psIsTransform(op):
    return _PS_TRANSFORM_RE.search(op) is not None


def psToksCommand(toks, text, redirects):
    """The command that stands for an expression."""
    if len(toks) == 1 and toks[0]["op"] == "":
        only = toks[0]
        return simple([litWord("", "Write-Output"), {"raw": only["raw"], "parts": only["parts"]}], redirects)
    transform = False
    for t in toks:
        if psIsTransform(t["op"]):
            transform = True
    if transform:
        return simple([litWord(text, text)] + psNested(toks), redirects)
    words = [litWord("", "test")]
    for t in toks:
        words.append(litWord(t["op"], t["op"]) if t["op"] != "" else {"raw": t["raw"], "parts": t["parts"]})
    return simple(words, redirects)


def psToksWord(toks, raw):
    """An expression as one word."""
    if not toks:
        return {"raw": raw, "parts": []}
    only = toks[0]
    if len(toks) == 1 and only["op"] == "":
        return {"raw": raw, "parts": only["parts"]}
    return {"raw": raw, "parts": [{"t": "cmd", "script": scriptOf([psToksCommand(toks, raw, [])], True), "q": 0}]}


def psNested(toks):
    """Operands that hold a variable or a command."""
    out = []
    for t in toks:
        if t["op"] == "" and not isLiteral(t["parts"]):
            out.append({"raw": t["raw"], "parts": t["parts"]})
    return out


_PS_ONE_OPS = frozenset(["+", "*", "/", "%", "=", "?", ":", "!"])


def psExpr(p, lines):
    """Reads an expression and folds what is literal. With lines true, newlines are blanks."""
    toks = []
    operand = False
    while True:
        if lines or (len(toks) > 0 and not operand):
            psLines(p)
        else:
            psBlanks(p)
        c = at(p, p.i)
        n = at(p, p.i + 1)
        if psTerm(c) or c == "]" or c == ">":
            break
        if (c == "*" or isDigit(c)) and n == ">":
            break
        if c == ",":
            if operand:
                break
            p.i += 1
            continue
        if isDash(c) and isLetter(n):
            w = lettersAt(p, p.i + 1)
            p.i += 1 + len(w)
            toks.append({"op": "-" + w, "parts": [], "raw": ""})
            operand = False
            continue
        if operand or c == "!" or ((c == "+" or isDash(c)) and not isDigit(n)):
            op = ""
            if has(p, "..") or has(p, "??") or has(p, "==") or has(p, "++") or has(p, "--"):
                op = p.s[p.i:p.i + 2]
            elif isDash(c):
                op = "-"
            elif c in _PS_ONE_OPS:
                op = c
            if op != "":
                p.i += len(op)
                toks.append({"op": op, "parts": [], "raw": ""})
                operand = False
                continue
            p.ok = False
            if c == "<":
                p.i += 1
                continue
        start = p.i
        parts = psList(p, lines)
        if p.i == start:
            p.ok = False
            p.i += 1
            continue
        toks.append({"op": "", "parts": parts, "raw": p.s[start:p.i]})
        operand = True
    return psFold(toks)


def psList(p, lines):
    """Operands joined by commas, as the parts of one word."""
    parts = psPrimary(p)[:]
    while True:
        save = p.i
        ok = p.ok
        if lines:
            psLines(p)
        else:
            psBlanks(p)
        if at(p, p.i) != ",":
            p.i = save
            p.ok = ok
            return parts
        p.i += 1
        pushLit(parts, ",", 0)
        psLines(p)
        c = at(p, p.i)
        if psTerm(c) or c == "]":
            return parts
        pushAll(parts, psPrimary(p))


_PS_CHAR_RE = re.compile(r"^(?:[0-9]{1,5}|0[Xx][0-9A-Fa-f]{1,4})\Z", re.ASCII)


def psPrimary(p):
    """One operand with its casts, members, indexes and calls."""
    cast = ""
    while at(p, p.i) == "[":
        end = psTypeEnd(p)
        if end < 0:
            break
        start = p.i
        text = p.s[start:end]
        p.i = end
        if has(p, "::"):
            return psPostfix(p, start, [{"t": "lit", "v": text, "q": 0}], True)
        psBlanks(p)
        c = at(p, p.i)
        if not (c == "$" or c == "(" or c == "@" or c == "[" or c == "{" or c == "-" or isSq(c) or isDq(c) or isDigit(c)):
            return [{"t": "lit", "v": text, "q": 0}]
        cast = lowerAscii(text)
    start = p.i
    c = at(p, p.i)
    parts = []
    if c == "$":
        if at(p, p.i + 1) == "(":
            psDollarParen(p, parts, 0)
        else:
            parts.append(psVar(p, 0))
    elif isSq(c):
        psSingle(p, parts)
    elif isDq(c):
        psDouble(p, parts)
    elif c == "(":
        parts = psParen(p)
    elif c == "@":
        psAt(p, parts)
    elif c == "{":
        parts.append({"t": "cmd", "script": psBlock(p, "}"), "q": 0})
    elif isDigit(c) or (isDash(c) and isDigit(at(p, p.i + 1))):
        p.i += 1
        while isNameChar(at(p, p.i)) or (at(p, p.i) == "." and isDigit(at(p, p.i + 1))):
            p.i += 1
        parts.append({"t": "lit", "v": p.s[start:p.i], "q": 0})
    else:
        while p.i < len(p.s):
            x = at(p, p.i)
            if not (isNameChar(x) or x in ("\\", "/", ":", ".", "-", "*", "~", "[")):
                break
            p.i += 1
        parts.append({"t": "lit", "v": p.s[start:p.i], "q": 0})
        return parts
    parts = psPostfix(p, start, parts, True)
    code0 = soleLit(parts)
    if cast == "[char]" and code0 is not None:
        v = code0["v"]
        if _PS_CHAR_RE.search(v):
            code = int(v[2:], 16) if v[:2] in ("0x", "0X") else int(v, 10)
            if code < 0xD800:
                return [{"t": "lit", "v": chr(code), "q": 1}]
    return parts


def psPostfix(p, start, base, expr):
    """Members, indexes and calls after an operand that starts at `start`."""
    tail = p.i
    nested = []
    call = False
    if not isLiteral(base):
        nested.append({"raw": p.s[start:p.i], "parts": base})
    while True:
        c = at(p, p.i)
        n = at(p, p.i + 1)
        if c == "[":
            if p.depth >= MAX_DEPTH:
                p.ok = False
                break
            before = p.i
            p.i += 1
            p.depth += 1
            words = psNested(psExpr(p, True))
            p.depth -= 1
            if at(p, p.i) != "]":
                # Not an index: `$x[` in the middle of plain text.
                p.ok = False
                if p.i == before + 1:
                    break
                continue
            p.i += 1
            for w in words:
                nested.append(w)
                for x in w["parts"]:
                    if x["t"] == "cmd":
                        call = True
            continue
        stat = c == ":" and n == ":"
        if not stat and c != ".":
            break
        m = at(p, p.i + 2) if stat else n
        if not (isNameChar(m) or isSq(m) or isDq(m) or m == "$" or m == "("):
            break
        p.i += 2 if stat else 1
        if stat:
            call = True
        if isNameChar(m):
            while isNameChar(at(p, p.i)):
                p.i += 1
        else:
            frm = p.i  # port: `from` in the TypeScript
            parts = []
            if isSq(m):
                psSingle(p, parts)
            elif isDq(m):
                psDouble(p, parts)
            elif m == "$" and at(p, p.i + 1) != "(":
                parts.append(psVar(p, 0))
            elif m == "$":
                psDollarParen(p, parts, 0)
            else:
                pushAll(parts, psParen(p))
            if not isLiteral(parts):
                nested.append({"raw": p.s[frm:p.i], "parts": parts})
        if at(p, p.i) == "(":
            call = True
            psCallArgs(p, nested)
        elif at(p, p.i) == "{":
            call = True
            frm = p.i
            script = psBlock(p, "}")
            nested.append({"raw": p.s[frm:p.i], "parts": [{"t": "cmd", "script": script, "q": 0}]})
    if expr and (has(p, "++") or has(p, "--")):
        p.i += 2
    if p.i == tail:
        return base
    if not call and len(base) == 1:
        b = base[0]
        if b["t"] == "var":
            return [{"t": "var", "name": b["name"], "op": b["op"] + p.s[tail:p.i], "q": b["q"]}]
        if b["t"] == "cmd":
            return base
    text = p.s[start:p.i]
    return [{"t": "cmd", "script": scriptOf([simple([litWord(text, text)] + nested, [])], True), "q": 0}]


def psCallArgs(p, nested):
    """Arguments of a method call. Those that are not literal are added to nested."""
    p.i += 1
    if p.depth >= MAX_DEPTH:
        p.ok = False
        return
    p.depth += 1
    while True:
        psLines(p)
        c = at(p, p.i)
        if c == "":
            p.ok = False
            break
        if c == ")":
            p.i += 1
            break
        before = p.i
        for w in psNested(psExpr(p, True)):
            for e in psElems(w["parts"], w["raw"]):
                if not isLiteral(e["parts"]):
                    nested.append(e)
        if at(p, p.i) == ",":
            p.i += 1
        elif at(p, p.i) != ")" and at(p, p.i) != "":
            p.ok = False
            p.i += 1
        elif p.i == before:
            p.i += 1
    p.depth -= 1


def psElems(parts, raw):
    """Split the parts of a list at its unquoted commas."""
    out = []
    cur = []
    commas = False
    for x in parts:
        if x["t"] == "lit" and x["q"] == 0 and "," in x["v"]:
            commas = True
            begun = False
            for bit in x["v"].split(","):
                if begun:
                    if len(cur) > 0:
                        out.append({"raw": litText(cur), "parts": cur})
                    cur = []
                begun = True
                if bit != "":
                    cur.append({"t": "lit", "v": bit, "q": 0})
        else:
            cur.append(x)
    if len(cur) > 0:
        out.append({"raw": litText(cur), "parts": cur})
    if not commas:
        return [{"raw": raw, "parts": parts}]
    for w in out:
        if not isLiteral(w["parts"]):
            w["raw"] = raw
    return out


_PS_DIGITS_RE = re.compile(r"^[0-9.]+\Z", re.ASCII)


def psIsNumber(parts):
    x = soleLit(parts)
    return x is not None and x["q"] == 0 and _PS_DIGITS_RE.search(x["v"]) is not None


def psFold(toks):
    """Fold `+`, `..`, `-f` and `-join` over their operands."""
    out = []
    k = 0
    while k < len(toks):
        t = toks[k]
        before = out[-1] if out else None
        after = toks[k + 1] if k + 1 < len(toks) else None
        left = before if before is not None and before["op"] == "" else None
        right = after if after is not None and after["op"] == "" else None
        parts = None
        if t["op"] != "" and right is not None:
            if left is not None and t["op"] == "+" and not (psIsNumber(left["parts"]) and psIsNumber(right["parts"])):
                parts = left["parts"]
                pushAll(parts, right["parts"])
            elif left is not None and t["op"] == "..":
                parts = left["parts"][:]
                pushLit(parts, "..", 0)
                for x in right["parts"]:
                    if x["t"] == "lit":
                        pushLit(parts, x["v"], x["q"])
                    else:
                        parts.append(x)
            elif left is not None and t["op"] == "-f" and isLiteral(left["parts"]):
                parts = psFormat(litText(left["parts"]), psElems(right["parts"], right["raw"]))
            elif t["op"] == "-join":
                src = left if left is not None else right
                elems = psElems(src["parts"], src["raw"])
                sep = right["parts"] if left is not None else []
                if isLiteral(sep) and (len(elems) > 1 or isLiteral(src["parts"])):
                    parts = []
                    for e in elems:
                        if len(parts) > 0 and litText(sep) != "":
                            parts.append({"t": "lit", "v": litText(sep), "q": 1})
                        pushAll(parts, e["parts"])
        if parts is not None and right is not None:
            raw = left["raw"] + " " + t["op"] + " " + right["raw"] if left is not None else t["op"] + " " + right["raw"]
            if left is not None:
                out.pop()
            out.append({"op": "", "parts": parts, "raw": raw})
            k += 2
            continue
        out.append(t)
        k += 1
    return out


_PS_FORMAT_ITEM_RE = re.compile(r"^[ ]*([0-9]{1,3})[^{}]*\Z", re.ASCII)


def psFormat(fmt, args):
    """The -f operator. None when the format has an item that is not there."""
    out = []
    i = 0
    while i < len(fmt):
        c = fmt[i]
        if (c == "{" or c == "}") and fmt[i + 1:i + 2] == c:
            pushLit(out, c, 2)
            i += 2
        elif c == "{":
            end = fmt.find("}", i)
            m = None if end < 0 else _PS_FORMAT_ITEM_RE.search(fmt[i + 1:end])
            if m is None:
                return None
            k = int(m.group(1), 10)
            if k >= len(args):
                return None
            pushAll(out, args[k]["parts"])
            i = end + 1
        else:
            pushLit(out, c, 2)
            i += 1
    return out


# ------------------------------------------------------------------ #
# cmd.exe                                                            #
# ------------------------------------------------------------------ #

# Commands whose switches may be glued to the name: rd/s/q, cmd/c.
CMD_GLUED = [
    "del", "erase", "rd", "rmdir", "dir", "copy", "xcopy", "robocopy", "move", "cmd", "cmd.exe", "format",
    "shutdown", "taskkill", "start", "type", "md", "mkdir", "attrib", "tree", "find", "findstr", "sort", "cipher",
]

# Built in commands that also split their arguments at ',', ';' and '='.
CMD_DELIMS = ["del", "erase", "rd", "rmdir", "md", "mkdir", "copy", "move", "ren", "rename", "type"]


def cmdBlanks(p):
    while p.i < len(p.s):
        c = at(p, p.i)
        if isBlank(c):
            p.i += 1
        elif c == "^" and at(p, p.i + 1) == "\n":
            p.i += 2
        else:
            return


def cmdLines(p):
    cmdBlanks(p)
    while at(p, p.i) == "\n":
        p.i += 1
        cmdBlanks(p)


def cmdTerm(p, c):
    return c == "" or c == "\n" or c == "&" or c == "|" or (c == ")" and p.group > 0)


_CMD_KEYWORD_END = frozenset(["", "\n", "(", "^", "&", "|", "<", ">", ",", ";", "=", "/", ")", '"']) | _BLANK


def cmdKeyword(p):
    """Keyword at the cursor in lower case, '' when the text there is an ordinary word."""
    w = lettersAt(p, p.i)
    if w == "":
        return ""
    if at(p, p.i + len(w)) in _CMD_KEYWORD_END:
        return w
    return ""


def cmdScript(p, line):
    """Commands to the end of the text, of the group, or (line true) of the line."""
    items = []
    saved = p.ok
    p.ok = True
    while True:
        if line:
            cmdBlanks(p)
        else:
            cmdLines(p)
        c = at(p, p.i)
        if c == "" or c == "\n" or (c == ")" and p.group > 0):
            break
        if c == ")" or c == "&" or c == "|":
            p.ok = False
            p.i += 1
            continue
        before = p.i
        cmdStatement(p, items)
        if p.i == before:
            p.ok = False
            p.i += 1
    out = {"items": items, "ok": p.ok}
    p.ok = saved and p.ok
    return out


def cmdBlock(p):
    """`( ... )`. The cursor is on the parenthesis."""
    p.i += 1
    if p.depth >= MAX_DEPTH:
        p.ok = False
        return {"items": [], "ok": False}
    p.depth += 1
    p.group += 1
    out = cmdScript(p, False)
    p.group -= 1
    p.depth -= 1
    if at(p, p.i) == ")":
        p.i += 1
    else:
        p.ok = False
        out["ok"] = False
    return out


def cmdBody(p):
    """Body of if, else and for: a group, or the rest of the line."""
    cmdBlanks(p)
    if at(p, p.i) == "(":
        return cmdBlock(p)
    if p.depth >= MAX_DEPTH:
        p.ok = False
        return {"items": [], "ok": False}
    p.depth += 1
    out = cmdScript(p, True)
    p.depth -= 1
    if len(out["items"]) == 0:
        p.ok = False
    return out


def cmdStatement(p, items):
    pipeline = {"cmds": [], "bang": False}
    while True:
        c = cmdCommand(p)
        if c is not None:
            pipeline["cmds"].append(c)
        cmdBlanks(p)
        if at(p, p.i) != "|" or at(p, p.i + 1) == "|":
            break
        p.i += 1
        cmdBlanks(p)
        if cmdTerm(p, at(p, p.i)):
            p.ok = False
            break
    sep = ";"
    c = at(p, p.i)
    if has(p, "&&"):
        sep = "&&"
        p.i += 2
    elif has(p, "||"):
        sep = "||"
        p.i += 2
    elif c == "&":
        # '&' only separates commands in cmd, it does not start a background job.
        p.i += 1
    elif c == "" or (c == ")" and p.group > 0):
        sep = ""
    if len(pipeline["cmds"]) > 0:
        items.append({"pipeline": pipeline, "sep": sep})


def cmdSkipLine(p):
    while p.i < len(p.s) and at(p, p.i) != "\n":
        p.i += 1


def cmdCommand(p):
    while True:
        cmdBlanks(p)
        x = at(p, p.i)
        if x != "@" and x != "," and x != ";" and x != "=":
            break
        p.i += 1
    c = at(p, p.i)
    if c == ":":
        cmdSkipLine(p)
        return None
    if c == "(":
        out = compound("group", [cmdBlock(p)], "", [])
        cmdRedirects(p, out["redirects"])
        return out
    kw = cmdKeyword(p)
    if kw == "rem":
        cmdSkipLine(p)
        return None
    save = p.i
    if kw == "if":
        return cmdIf(p)
    if kw == "for":
        out = cmdFor(p)
        if out is not None:
            return out
        p.i = save
        p.ok = False
    if kw == "set":
        return cmdSet(p)
    return cmdSimple(p)


def cmdRedirects(p, redirects):
    cmdBlanks(p)
    while cmdRedirect(p, redirects):
        cmdBlanks(p)


_CMD_NUL_RE = re.compile(r"^[Nn][Uu][Ll]:?\Z", re.ASCII)


def cmdRedirect(p, redirects):
    j = p.i
    fd = None
    if isDigit(at(p, j)):
        fd = ord(at(p, j)) - 48
        j += 1
    c = at(p, j)
    if c != ">" and c != "<":
        return False
    j += 1
    op = c
    if c == ">" and at(p, j) == ">":
        op = ">>"
        j += 1
    if at(p, j) == "&" and isDigit(at(p, j + 1)):
        d = at(p, j + 1)
        p.i = j + 2
        redirects.append({"fd": fd, "op": c + "&", "target": litWord(d, d), "heredoc": None, "heredocQuoted": False})
        return True
    p.i = j
    cmdBlanks(p)
    if cmdTerm(p, at(p, p.i)):
        p.ok = False
    target = cmdWord(p, "")
    if _CMD_NUL_RE.search(target["raw"]):
        target = litWord(target["raw"], "/dev/null")
    redirects.append({"fd": fd, "op": op, "target": target, "heredoc": None, "heredocQuoted": False})
    return True


def cmdSimple(p):
    words = []
    redirects = []
    while True:
        cmdBlanks(p)
        if cmdTerm(p, at(p, p.i)):
            break
        if cmdRedirect(p, redirects):
            continue
        before = p.i
        w = cmdWord(p, ",;=" if len(words) == 0 else "")
        if p.i == before:
            p.i += 1
            continue
        words.append(w)
    return simple(cmdFix(words, 0), redirects)


# port: a run of characters that cmdWord would append one at a time, whatever the stops are
_CMD_WORD_RUN = re.compile(r'[^ \t\u00a0\f\v\n&|()<>^"%!,;=]+')


def cmdWord(p, stops):
    """One word. Characters in `stops` end it when they are not quoted."""
    start = p.i
    parts = []
    while p.i < len(p.s):
        c = at(p, p.i)
        if isBlank(c) or cmdTerm(p, c) or c == "<" or c == ">":
            break
        if has(p, "==") if stops == "==" else c in stops:
            break
        if c == "^":
            if at(p, p.i + 1) == "\n":
                p.i += 2
            else:
                pushLit(parts, at(p, p.i + 1), 0)
                p.i = min(p.i + 2, len(p.s))
        elif c == '"':
            cmdQuoted(p, parts)
        elif c == "%" or c == "!":
            cmdVar(p, parts, 0)
        else:
            run = _CMD_WORD_RUN.match(p.s, p.i)
            if run is not None:
                pushLit(parts, run.group(0), 0)
                p.i = run.end()
            else:
                pushLit(parts, c, 0)
                p.i += 1
    return {"raw": p.s[start:p.i], "parts": parts}


# port: a run of characters that cmdQuoted would append one at a time
_CMD_QUOTED_RUN = re.compile(r'[^\n"\\&|<>%!]+')


def cmdQuoted(p, parts):
    """Double quoted text. `\\"` is an escaped quote for the program that is started, but
    closes the string for cmd. It is read as an escape unless what follows shows a
    path that ends in a backslash ("C:\\dir\\" /q).
    """
    out = []
    opened = False  # port: `open` in the TypeScript
    p.i += 1
    while True:
        c = at(p, p.i)
        if c == "" or c == "\n":
            p.ok = False
            break
        if c == '"':
            p.i += 1
            break
        if c == "\\":
            j = p.i
            while at(p, j) == "\\":
                j += 1
            n = j - p.i
            slashes = p.s[p.i:j]
            if at(p, j) == '"' and n % 2 == 1:
                x = at(p, j + 1)
                if opened or not (isBlank(x) or x in ("", "\n", "&", "|", "<", ">", ")")):
                    pushLit(out, slashes[1:] + '"', 2)
                    opened = not opened
                    p.i = j + 1
                    continue
            pushLit(out, slashes, 2)
            p.i = j
            continue
        if opened and (c == "&" or c == "|" or c == "<" or c == ">"):
            # cmd sees this operator outside quotes.
            p.ok = False
            break
        if c == "%" or c == "!":
            cmdVar(p, out, 2)
            continue
        run = _CMD_QUOTED_RUN.match(p.s, p.i)
        if run is not None:
            pushLit(out, run.group(0), 2)
            p.i = run.end()
        else:
            pushLit(out, c, 2)
            p.i += 1
    if len(out) == 0:
        out.append({"t": "lit", "v": "", "q": 2})
    pushAll(parts, out)


def cmdVar(p, parts, q):
    """`%NAME%`, `!NAME!`, `%1`, `%*`, `%i` and `%%i`. A sign that starts nothing is a literal."""
    c = at(p, p.i)
    j = p.i + 1
    if c == "%":
        batch = at(p, j) == "%"
        if batch:
            j += 1
        mods = ""
        if at(p, j) == "~":
            m = j + 1
            while isLetter(at(p, m)):
                m += 1
            if isDigit(at(p, m)):
                parts.append({"t": "var", "name": at(p, m), "op": p.s[j:m], "q": q})
                p.i = m + 1
                return
            if m > j + 1 and (batch or at(p, m - 1) in p.loop):
                mods = p.s[j:m - 1]
                if mods == "~":
                    mods = ""
                parts.append({"t": "var", "name": at(p, m - 1), "op": mods, "q": q})
                p.i = m
                return
        if batch:
            if isLetter(at(p, j)):
                parts.append({"t": "var", "name": at(p, j), "op": "", "q": q})
                p.i = j + 1
            else:
                pushLit(parts, "%", q)
                p.i = j
            return
        x = at(p, j)
        if x == "*" or (isDigit(x) and not isNameChar(at(p, j + 1))):
            parts.append({"t": "var", "name": x, "op": "", "q": q})
            p.i = j + 1
            return
    while isNameChar(at(p, j)) or at(p, j) in ("(", ")", "-", "."):
        j += 1
    name = p.s[p.i + 1:j]
    if name != "" and at(p, j) == c:
        parts.append({"t": "var", "name": canonName(p, name), "op": "", "q": q})
        p.i = j + 1
        return
    if name != "" and at(p, j) == ":":
        e = j + 1
        while e < len(p.s) and e < j + LOOK and at(p, e) != c and at(p, e) != "\n":
            e += 1
        op = p.s[j:e]
        if at(p, e) == c and (op.startswith(":~") or "=" in op):
            parts.append({"t": "var", "name": canonName(p, name), "op": op, "q": q})
            p.i = e + 1
            return
    if c == "%" and at(p, p.i + 1) != "" and at(p, p.i + 1) in p.loop:
        parts.append({"t": "var", "name": at(p, p.i + 1), "op": "", "q": q})
        p.i += 2
        return
    pushLit(parts, c, q)
    p.i += 1


def cmdPlain(w):
    """Text of a word that is one unquoted run, else ''."""
    x = soleLit(w["parts"])
    return x["v"] if x is not None and x["q"] == 0 else ""


# port: `.` in JavaScript stops at every line terminator
_CMD_DOTTED_RE = re.compile(r"^(echo|cd|chdir)([.:(+\[\]\\/][^\n\r\u2028\u2029]*)\Z", re.ASCII)
_CMD_DELIM_RE = re.compile(r"[,;=]")


def cmdFix(inp, nest):
    """Split glued names and switches, and drop `call` and the options of `start`."""
    frm = 0  # port: `from` in the TypeScript
    head = inp[0] if len(inp) > 0 else None
    nxt = inp[1] if len(inp) > 1 else None
    while head is not None and nxt is not None and lowerAscii(cmdPlain(head)) == "call" and not cmdPlain(nxt).startswith(":"):
        frm += 1
        head = nxt
        nxt = inp[frm + 1] if frm + 1 < len(inp) else None
    if head is None:
        return []
    text = cmdPlain(head)
    name = lowerAscii(text)
    rest = inp[frm + 1:]
    m = _CMD_DOTTED_RE.search(name)
    if m is not None and name != "echo.exe":
        cut = 4 if name.startswith("echo") else 5 if name.startswith("chdir") else 2
        tail = text[cut + (1 if cut == 4 else 0):]
        head = litWord(text[:cut], text[:cut])
        name = name[:cut]
        if tail != "":
            rest = [litWord(tail, tail)] + rest
    else:
        k = text.find("/")
        if k > 0 and name[:k] in CMD_GLUED:
            head = litWord(text[:k], text[:k])
            name = name[:k]
            rest = [litWord(text[k:], text[k:])] + rest
    if name in CMD_DELIMS:
        out = []
        for w in rest:
            t = cmdPlain(w)
            if t == "":
                out.append(w)
                continue
            for bit in _CMD_DELIM_RE.split(t):
                if bit == "":
                    continue
                for b in cmdSwitches(bit):
                    out.append(w if b == t else litWord(b, b))
        return [head] + out
    if name == "start" and nest < 4:
        k = 0
        for w in rest[0:1]:
            if len(rest) > 1 and w["raw"].startswith('"'):
                k = 1
        while k < len(rest):
            t = ""
            for w in rest[k:k + 1]:
                t = lowerAscii(cmdPlain(w))
            if not t.startswith("/"):
                break
            k += 1
            if t == "/d" or t == "/affinity" or t == "/node" or t == "/machine":
                k += 1
        return [head] + cmdFix(rest[k:], nest + 1)
    return [head] + rest


_CMD_SWITCHES_RE = re.compile(r"^([^/]*)((?:[/][a-zA-Z](?:[:][a-zA-Z-]*)?)+)\Z", re.ASCII)


def cmdSwitches(t):
    """`/s/q` and `C:\\x/s/q` as separate words."""
    m = _CMD_SWITCHES_RE.search(t)
    if m is None:
        return [t]
    out = []
    path = m.group(1)
    if path != "":
        out.append(path)
    for s in m.group(2).split("/"):
        if s != "":
            out.append("/" + s)
    return out


_CMD_SLASH_I_RE = re.compile(r"^[/][Ii]\Z", re.ASCII)
_CMD_COMPARE_RE = re.compile(r"^(?:equ|neq|lss|leq|gtr|geq)\Z", re.ASCII)


def cmdIf(p):
    p.i += 2
    bang = False
    words = [litWord("", "test")]
    while True:
        cmdBlanks(p)
        if _CMD_SLASH_I_RE.search(p.s[p.i:p.i + 2]):
            p.i += 2
            continue
        if cmdKeyword(p) != "not":
            break
        bang = not bang
        p.i += 3
    kw = cmdKeyword(p)
    if kw == "exist" or kw == "defined" or kw == "errorlevel":
        p.i += len(kw)
        cmdBlanks(p)
        flag = "-e" if kw == "exist" else "-n" if kw == "defined" else "-ge"
        words.append(litWord("", flag))
        words.append(cmdWord(p, ""))
    else:
        words.append(cmdWord(p, "=="))
        cmdBlanks(p)
        if has(p, "=="):
            p.i += 2
            words.append(litWord("==", "="))
        else:
            op = cmdKeyword(p)
            if not _CMD_COMPARE_RE.search(op):
                p.ok = False
            else:
                p.i += len(op)
                words.append(litWord(op, "=" if op == "equ" else "!=" if op == "neq" else "-" + op))
        cmdBlanks(p)
        words.append(cmdWord(p, ""))
    cond = {"items": [{"pipeline": {"cmds": [simple(words, [])], "bang": bang}, "sep": ""}], "ok": True}
    bodies = [cond, cmdBody(p)]
    save = p.i
    cmdLines(p)
    if cmdKeyword(p) == "else":
        p.i += 4
        bodies.append(cmdBody(p))
    else:
        p.i = save
    out = compound("if", bodies, "", [])
    cmdRedirects(p, out["redirects"])
    return out


def cmdFor(p):
    """The for command. None when its head cannot be read."""
    p.i += 3
    mode = ""
    root = None
    cmdBlanks(p)
    while at(p, p.i) == "/":
        mode = lowerAscii(at(p, p.i + 1))
        p.i += 2
        cmdBlanks(p)
        if mode == "f" and at(p, p.i) != "%":
            cmdWord(p, "")
        if mode == "r" and at(p, p.i) != "%":
            root = cmdWord(p, "")
        # The root of /r can itself be a variable: %CD%.
        if mode == "r" and root is None and isNameChar(at(p, p.i + 2)) and at(p, p.i + 1) != "%":
            root = cmdWord(p, "")
        cmdBlanks(p)
    if at(p, p.i) != "%":
        return None
    while at(p, p.i) == "%":
        p.i += 1
    name = at(p, p.i)
    if not isLetter(name):
        return None
    p.i += 1
    cmdBlanks(p)
    if cmdKeyword(p) != "in":
        return None
    p.i += 2
    cmdBlanks(p)
    if at(p, p.i) != "(":
        return None
    p.i += 1
    items = cmdForItems(p, mode, root)
    if at(p, p.i) != ")":
        return None
    p.i += 1
    cmdLines(p)
    if cmdKeyword(p) != "do":
        return None
    p.i += 2
    outer = p.loop
    p.loop = outer + [name]
    if mode == "f":
        # Tokens after the first go to the letters that follow.
        for k in range(1, 10):
            x = chr(ord(name) + k)
            if isLetter(x):
                p.loop.append(x)
    body = cmdBody(p)
    p.loop = outer
    out = compound("for", [body], name, items)
    cmdRedirects(p, out["redirects"])
    return out


def cmdForItems(p, mode, root):
    """The set of a for command. Leaves the cursor on the closing parenthesis."""
    cmdLines(p)
    c = at(p, p.i)
    if mode == "f" and (c == "'" or c == "`"):
        j = p.i + 1
        end = -1
        while j < len(p.s):
            if at(p, j) == c:
                k = j + 1
                while isBlank(at(p, k)) or at(p, k) == "\n":
                    k += 1
                if at(p, k) == ")":
                    end = j
                    break
                j = k
                continue
            j += 1
        if end < 0 or p.depth >= MAX_DEPTH:
            p.ok = False
            return []
        raw = p.s[p.i:end + 1]
        text = []
        quoted = False
        k = p.i + 1
        while k < end:
            x = at(p, k)
            if x == '"':
                quoted = not quoted
            if x == "^" and not quoted and k + 1 < end:
                k += 1
                text.append(at(p, k))
            else:
                text.append(x)
            k += 1
        sub = subState(p, "".join(text))
        script = cmdScript(sub, False)
        if not script["ok"]:
            p.ok = False
        p.i = end + 1
        cmdLines(p)
        return [{"raw": raw, "parts": [{"t": "cmd", "script": script, "q": 0}]}]
    items = []
    p.group += 1
    while True:
        cmdLines(p)
        x = at(p, p.i)
        if x == "" or x == ")":
            break
        if x == "," or x == ";" or x == "=":
            p.i += 1
            continue
        before = p.i
        w = cmdWord(p, ",;=")
        if p.i == before:
            p.ok = False
            p.i += 1
            continue
        if mode == "f" and not w["raw"].startswith('"'):
            script = scriptOf([simple([litWord("", "type"), w], [])], True)
            items.append({"raw": w["raw"], "parts": [{"t": "cmd", "script": script, "q": 0}]})
        elif mode == "r":
            parts = [{"t": "lit", "v": ".", "q": 0}] if root is None else root["parts"][:]
            # every folder below it: a pattern matches at any depth
            pushLit(parts, "\\**\\" if "*" in w["raw"] else "\\", 0)
            pushAll(parts, w["parts"])
            items.append({"raw": w["raw"], "parts": parts})
        else:
            items.append(w)
    p.group -= 1
    return items


def cmdSet(p):
    """`set X=value`, `set "X=value"`, `set /a`, `set /p`, and `set` alone."""
    start = p.i
    p.i += 3
    head = litWord(p.s[start:p.i], "set")
    mode = ""
    cmdBlanks(p)
    while at(p, p.i) == "/" and isLetter(at(p, p.i + 1)):
        mode = lowerAscii(at(p, p.i + 1))
        p.i += 2
        cmdBlanks(p)
    frm = p.i  # port: `from` in the TypeScript
    parts = []
    quoted = False
    if at(p, p.i) == '"':
        cmdQuoted(p, parts)
        while not cmdTerm(p, at(p, p.i)) and at(p, p.i) != "<" and at(p, p.i) != ">":
            p.i += 1
    else:
        while p.i < len(p.s):
            c = at(p, p.i)
            if c == "\n" or (not quoted and (cmdTerm(p, c) or c == "<" or c == ">")):
                break
            if c == '"':
                quoted = not quoted
                p.i += 1
            elif c == "^" and not quoted:
                if at(p, p.i + 1) != "\n":
                    pushLit(parts, at(p, p.i + 1), 2)
                p.i = min(p.i + 2, len(p.s))
            elif c == "%" or c == "!":
                cmdVar(p, parts, 2)
            else:
                pushLit(parts, c, 2)
                p.i += 1
        if quoted:
            p.ok = False
    raw = trimEnd(p.s[frm:p.i], " \t")
    redirects = []
    cmdRedirects(p, redirects)
    first = parts[0] if parts else None
    eq = first["v"].find("=") if first is not None and first["t"] == "lit" else -1
    if first is None or first["t"] != "lit" or eq <= 0:
        return simple([head, {"raw": raw, "parts": parts}] if len(parts) > 0 else [head], redirects)
    name = trimEnd(first["v"][:eq], "-+*/%&^|<> \t")
    value = []
    if len(first["v"]) > eq + 1:
        value.append({"t": "lit", "v": first["v"][eq + 1:], "q": 2})
    pushAll(value, parts[1:])
    last = lastPart(value)
    if last is not None and last["t"] == "lit":
        value[-1] = {"t": "lit", "v": trimEnd(last["v"], " \t"), "q": 2}
    if len(value) == 0:
        value.append({"t": "lit", "v": "", "q": 2})
    out = simple([], redirects)
    if mode == "p" and redirects and redirects[0]["op"] == "<":
        # The value is read from the file, not from the prompt text.
        value = [{"t": "cmd", "script": scriptOf([simple([litWord("", "type")], redirects)], True), "q": 0}]
        out["redirects"] = []
    out["assigns"].append({"name": canonName(p, name), "value": {"raw": raw[raw.find("=") + 1:], "parts": value}})
    return out


# ------------------------------------------------------------------ #
# Entry points                                                       #
# ------------------------------------------------------------------ #


def parsePowerShell(src):
    out = psScript(newState(src), "")
    return _points(out) if _ASTRAL_RE.search(src) else out  # port: see newState


def parseCmd(src):
    p = newState(src)
    out = cmdScript(p, False)
    return _points(out) if _ASTRAL_RE.search(src) else out  # port: see newState
