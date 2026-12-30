"""Effect engine: the shell walker.

Mirror of app/lib/engine/shell.ts. Takes the syntax tree of posix.py or winshell.py, expands the
words the call itself gives a value to, follows data through pipes, variables, substitutions and
files, and hands every command to its program: a table entry (spec.py) or a built in handler
(the handlers package). Nested shells, interpreters, script bodies and SQL all come back through
the same walker by way of w["api"].

Every shell uses the same walk. PowerShell cmdlets and cmd commands are first renamed to their
posix counterparts with engine-spec/win-aliases.json.

port: the syntax tree, a walk and a word build are plain dicts with the TypeScript keys. Files that
only some calls need (winshell, code, sql) are imported where they are used.
"""

import re

from .jsutil import lazyRe
from .paths import classifyHost
from .posix import parsePosix
from .spec import lookupTool, runTool, specTable, sqlEffects
from .util import (
    COMMON_NAMES, addOnce, anyDyn, baseName, copyVars, emit, fx, has, isFlagText, joinShow, listFlow, lowerAscii, mergeFlow, mkArg, mkFlow, own, passFlow, popParams, pushParams,
    setParams, showTarget, subArg, textFlow, toolName,
)
from . import handlers as H


def _WIN():
    """port: the constant WIN, read when a Windows command turns up."""
    return specTable("win-aliases")


def _PATH_VARS():
    return specTable("paths")


# Nested shells deeper than this are not read.
MAX_NESTING = 6
# Open parentheses deeper than the parsers follow.
MAX_PARENS = 38
MAX_STEPS = 20000
# A variable that grows past this is no longer worth substituting.
MAX_VALUE = 65536

ASSIGN_WORD_RE = lazyRe(r"^[A-Za-z_][A-Za-z0-9_]*\+?=")
BRACE_LIST_RE = lazyRe(r"\{([^{}]*,[^{}]*)\}")
CMDLET_RE = lazyRe(r"^[A-Za-z]+-[A-Za-z]+\Z")
DIGITS_RE = lazyRe(r"^[0-9]+\Z")
DRIVE_WORD_RE = lazyRe(r"^([A-Za-z]+:)(?:[\\/]*)([^\n\r\u2028\u2029]*)\Z")
GLOB_RE = lazyRe(r"[*?[]")
NET_DEVICE_RE = lazyRe(r"^/dev/(?:tcp|udp)/([^/]+)/([^\n\r\u2028\u2029]+)\Z")
COM_LOAD_RE = lazyRe(r'''^\$([A-Za-z0-9_]+)[.][Ll][Oo][Aa][Dd]\([ \t]*['"]?(https?:[^'")]+)''')
COM_OPEN_RE = lazyRe(r'''^\$([A-Za-z0-9_]+)[.][Oo][Pp][Ee][Nn]\([ \t]*['"][A-Za-z]+['"][ \t]*,[ \t]*['"]([^'"]+)['"]''')
QUOTED_RE = lazyRe(r'''^[^'"]*['"]([^'"]*)['"]''')
VAR_HEAD_RE = lazyRe(r"^\$(?:\{)?([A-Za-z_][A-Za-z0-9_:]*)\}?")
WEB_CALL_RE = lazyRe(r"^\$[A-Za-z0-9_:]+[.](?=(?:[Dd][Oo][Ww][Nn][Ll][Oo][Aa][Dd](?:[Ss][Tt][Rr][Ii][Nn][Gg]|[Ff][Ii][Ll][Ee]|[Dd][Aa][Tt][Aa])|[Oo][Pp][Ee][Nn][Rr][Ee][Aa][Dd])[A-Za-z]*\()")
PS_EXPR_RE = lazyRe(r"^\[|::|\.[A-Za-z_][A-Za-z0-9_]*\(")
LEAVES_OUT_RE = lazyRe(r"-(?:not(?:like|match|in|contains)|c?ne|i?ne)[ ]")
PICKS_RE = lazyRe(r"-(?:like|match|eq|in|contains|gt|lt|ge|le)[ ]")
PS_PARAM_RE = lazyRe(r"^-[A-Za-z]")
SLASH_FLAG_RE = lazyRe(r"^/[A-Za-z?-]")
SPACE_RE = lazyRe(r"[ \t\r\n]+")
SUBSTRING_RE = lazyRe(r"^:[ ]?(-?[0-9]+)(?::([0-9]+))?\Z")
TOOL_VAR_RE = lazyRe(r"^([^\n\r\u2028\u2029]+?)_(?:BIN|CMD|PATH|EXE)\Z")
EDGE_BLANK_RE = lazyRe(r"^[ \t]+|[ \t]+\Z")
TRAILING_NL_RE = lazyRe(r"[\r\n]+\Z")

BIN_DIRS = ["bin", "sbin", ".bin", "scripts/bin", "Scripts"]
ASSIGNERS = ["export", "declare", "typeset", "local", "readonly", "env:"]
SCRIPT_EXT = {
    "sh": "shell", "bash": "shell", "zsh": "shell", "ksh": "shell", "ps1": "powershell", "bat": "cmd", "cmd": "cmd", "py": "python", "js": "node", "mjs": "node", "cjs": "node", "ts": "node",
    "rb": "ruby", "pl": "perl", "php": "php",
}
LANG_NOUNS = {"shell": "shell", "powershell": "PowerShell", "cmd": "batch", "python": "Python", "node": "Node", "ruby": "Ruby", "perl": "Perl", "php": "PHP"}
# Cmdlets whose positional words are property names, not files.
PROPERTY_CMDLETS = [
    "select-object", "sort-object", "where-object", "group-object", "measure-object", "format-table", "format-list", "format-wide", "out-string", "select", "sort",
    "where", "group", "measure", "ft", "fl", "fw", "?", "foreach-object", "foreach", "%", "convertto-json", "convertfrom-json", "convertto-csv", "convertfrom-csv",
]

# ------------------------------------------------------------------ #
# Variables                                                          #
# ------------------------------------------------------------------ #


def unscoped(name):
    return name[4:] if lowerAscii(name[:4]) == "env:" else name


def readVar(w, name):
    """Value given to a variable earlier in the call, or None."""
    bare = unscoped(name)
    if bare == "PWD" and w["cwd"] != H.baseCwd(w):
        if w["cwd"] != "":
            return mkArg(w["cwd"])
        lost = mkArg("$()")
        lost["dyn"] = True
        return lost
    v = own(w["vars"], bare)
    if v is not None:
        return v
    return own(w["env"], bare)


def placeVar(w, name):
    """True for a variable whose place the path tables know ($HOME, $TMPDIR, %USERPROFILE%)."""
    bare = unscoped(name)
    table = _PATH_VARS()
    if own(table["vars"], bare) is not None:
        return True
    if w is not None and w["dialect"] != "posix" and own(table["vars"], upperAscii(bare)) is not None:
        return True
    return has(table["anyCaseVars"], lowerAscii(bare))


def setVar(w, name, value, append):
    bare = unscoped(name)
    old = own(w["vars"], bare) if append else None
    next_ = value
    if old is not None:
        next_ = subArg(value, old["text"] + value["text"])
        next_["show"] = old["show"] + value["show"]
        next_["dyn"] = old["dyn"] or value["dyn"]
        next_["flow"] = mergeFlow(old["flow"], value["flow"])
        if old["items"] is not None and value["items"] is not None:
            next_["items"] = old["items"] + value["items"]
            next_["text"] = old["text"] + " " + value["text"]
    if len(next_["text"]) > MAX_VALUE:
        flow = next_["flow"]
        next_ = mkArg("$" + bare)
        next_["dyn"] = True
        next_["flow"] = flow
    w["vars"][bare] = next_


def wild(pat, text):
    """Shell pattern match over a whole text: * and ? only."""
    p = 0
    t = 0
    star = -1
    mark = 0
    while t < len(text):
        if p < len(pat) and pat[p] == "*":
            star = p
            mark = t
            p += 1
        elif p < len(pat) and (pat[p] == "?" or pat[p] == text[t]):
            p += 1
            t += 1
        elif star >= 0:
            p = star + 1
            mark += 1
            t = mark
        else:
            return False
    while p < len(pat) and pat[p] == "*":
        p += 1
    return p == len(pat)


_UPPER = {c: c - 32 for c in range(97, 123)}


def upperAscii(s):
    return s.translate(_UPPER)


def varOperator(value, op):
    """${NAME%x}, ${NAME#x}, ${NAME/a/b}, ${NAME:1:2}, ${NAME^^}: the result, or None when it cannot be read."""
    cut = SUBSTRING_RE.search(op)
    if cut is not None:
        from_ = int(cut.group(1))
        if from_ < 0:
            from_ = 0 if len(value) + from_ < 0 else len(value) + from_
        if cut.group(2) is None:
            return value[from_:]
        return value[from_:from_ + int(cut.group(2))]
    if op == "^^":
        return upperAscii(value)
    if op == ",,":
        return lowerAscii(value)
    c = op[:1]
    if len(value) > 4096 or "$" in op:
        return None
    if c == "%" or c == "#":
        longest = op[1:2] == c
        pat = op[2 if longest else 1:]
        n = len(value)
        for k in range(n + 1):
            size = n - k if longest else k
            piece = value[n - size:] if c == "%" else value[:size]
            if wild(pat, piece):
                return value[:n - size] if c == "%" else value[size:]
        return value
    if c == "/":
        all_ = op[1:2] == "/"
        body = op[2 if all_ else 1:]
        slash = body.find("/")
        from_ = body if slash < 0 else body[:slash]
        to = "" if slash < 0 else body[slash + 1:]
        if from_ == "" or GLOB_RE.search(from_) or "\\" in from_:
            return None
        return value.replace(from_, to) if all_ else value.replace(from_, to, 1)
    return None


INDEX_RE = lazyRe(r"^\[([0-9]{1,4})\]\Z")
SLICE_RE = lazyRe(r"^(?:\[[@*]\])?:[ ]?([0-9]{1,4})\Z")


def varValue(w, name, op):
    """The value of one variable part of a word, or None when the call does not say."""
    known = readVar(w, name)
    if op == "" or op == "[@]" or op == "[*]":
        return known
    if known is not None and known["items"] is not None:
        at = INDEX_RE.search(op)
        if at is not None:
            k = int(at.group(1))
            if k < len(known["items"]):
                return known["items"][k]
        from_ = SLICE_RE.search(op)
        if from_ is not None:
            # ${@:2} counts from 1, ${list[@]:1} from 0
            rest = mkArg("")
            skip = int(from_.group(1)) - (1 if name == "@" or name == "*" else 0)
            rest["items"] = known["items"][0 if skip < 0 else skip:]
            rest["text"] = " ".join(x["text"] for x in rest["items"])
            rest["show"] = " ".join(x["show"] for x in rest["items"])
            rest["dyn"] = any(x["dyn"] for x in rest["items"])
            return rest
    c = op[:1]
    if c == ".":
        return known
    if c == "[":
        if known is None:
            return None
        item = subArg(known, known["text"])
        item["dyn"] = True
        return item
    if c == "#" and op == "#":
        return None if known is None else mkArg("1")
    if c == "!":
        if known is None or known["dyn"]:
            return None
        held = readVar(w, known["text"])
        return mkArg("$" + known["text"]) if held is None and placeVar(w, known["text"]) else held
    two = op[:2]
    if two == ":-" or two == ":=" or c == "-" or c == "=":
        if known is not None:
            return known
        if placeVar(w, name):
            return None
        value = expandText(w, op[2 if c == ":" else 1:])
        if two == ":=" or c == "=":
            setVar(w, name, value, False)  # : "${T:=production}"
        return value
    if two == ":+" or c == "+":
        return expandText(w, op[2 if c == ":" else 1:])
    if two == ":?" or c == "?":
        return known
    if known is None or known["dyn"]:
        return None
    text = varOperator(known["text"], op)
    if text is None:
        return None
    return subArg(known, text)


# ------------------------------------------------------------------ #
# Words                                                              #
# ------------------------------------------------------------------ #

# A Build is {arg, written}. written: something was written here, so an empty value still counts as a word.


def newBuild():
    b = {"arg": mkArg(""), "written": False}
    b["arg"]["quoted"] = True
    return b


def addText(out, b, piece, split):
    """Add text to the word being built, splitting it at white space when the shell would."""
    cur = b
    pieces = SPACE_RE.split(piece["text"]) if split and SPACE_RE.search(piece["text"]) and not piece["dyn"] else [piece["text"]]
    for i, text in enumerate(pieces):
        if i > 0:
            if cur["written"]:
                out.append(cur["arg"])
            cur = newBuild()
        a = cur["arg"]
        a["text"] += text
        a["show"] += piece["show"] if len(pieces) == 1 else text
        if text != "" or not split:
            cur["written"] = True
        if piece["dyn"]:
            a["dyn"] = True
        if split:
            a["quoted"] = False
        if piece["glob"] or (split and GLOB_RE.search(text) and not piece["dyn"]):
            a["glob"] = piece["glob"] or a["glob"] or split
        if piece["flow"] is not None:
            a["flow"] = mergeFlow(a["flow"], piece["flow"])
    return cur


def plainCommand(script):
    """The words of a command made only of plain words, joined, or ''."""
    items = script["items"]
    if len(items) != 1 or len(items[0]["pipeline"]["cmds"]) != 1:
        return ""
    cmd = items[0]["pipeline"]["cmds"][0]
    if cmd["k"] != "simple" or len(cmd["assigns"]) > 0:
        return ""
    out = ""
    for word in cmd["words"]:
        if len(word["parts"]) != 1 or word["parts"][0]["t"] != "lit":
            return ""
        out += ("" if out == "" else " ") + word["parts"][0]["v"]
    return out


def knownOutput(w, script):
    """Output of the few read only commands whose answer follows from the call."""
    line = plainCommand(script)
    if line == "":
        return None
    if line == "pwd" or line == "pwd -P" or line == "Get-Location":
        return None if w["cwd"] == "" else mkArg(w["cwd"])
    if line == "git rev-parse --show-toplevel":
        return None if w["remote"] else mkArg(H.baseCwd(w))
    if line == "git rev-parse --git-dir":
        return mkArg(".git")
    if line == "mktemp" or line.startswith("mktemp "):
        return mkArg("/tmp/mktemp")
    for head in ("which ", "command -v ", "type -P ", "type -p "):
        if line.startswith(head):
            name = line[len(head):]
            return mkArg(name) if " " not in name and lookupTool(toolName(name)) is not None else None
    return None


def sourceOf(script, flow):
    """What a substitution prints, when only the commands that print it are known."""
    f = mergeFlow(mkFlow(), flow)
    f["text"] = None
    if len(script["items"]) > 0:
        for cmd in script["items"][-1]["pipeline"]["cmds"]:
            text = rawText(cmd) if cmd["k"] == "simple" else ""
            f["made"] += ("" if f["made"] == "" or text == "" else " | ") + text
    return f


def _toNull(r):
    return (r["op"] == ">" or r["op"] == ">>" or r["op"] == "&>") and (r["fd"] is None or r["fd"] == 1) and r["target"]["raw"] == "/dev/null"


def printsNothing(script):
    for item in script["items"]:
        cmds = item["pipeline"]["cmds"]
        if len(cmds) == 0:
            return False
        if not any(_toNull(r) for r in cmds[-1]["redirects"]):
            return False
    return len(script["items"]) > 0


UNKNOWN_DIR_RE = lazyRe(r"^[$][{]?[A-Za-z_][A-Za-z0-9_:]*[}]?[\\/]")


def substitute(w, script):
    """Run a command substitution and return what it stands for."""
    if len(script["items"]) == 0:
        # the mark an unknown value left in the text of a nested shell
        mark = mkArg("$()")
        mark["dyn"] = True
        mark["flow"] = w["carried"]
        return mark
    known = knownOutput(w, script)
    if known is not None:
        return known
    wasCwd = w["cwd"]
    if printsNothing(script):
        # $(grep x y >/dev/null): only its result code counts
        walkScript(w, script, w["feed"], "null")
        w["cwd"] = wasCwd
        return mkArg("")
    flow = walkScript(w, script, w["feed"], "capture")
    w["cwd"] = wasCwd
    out = mkArg("$()")
    out["flow"] = flow if flow is not None and (flow["text"] is not None or flow["made"] != "") else sourceOf(script, flow)
    if flow is not None and flow["text"] is not None:
        out["text"] = TRAILING_NL_RE.sub("", flow["text"], count=1)
        out["show"] = out["text"]
        # Join-Path $PSScriptRoot x.ps1: a path in a folder nobody named in this call
        out["dyn"] = w["dialect"] == "powershell" and UNKNOWN_DIR_RE.search(out["text"]) is not None and not out["text"].startswith("$env:")
        # cat $(echo .env): the text is the word itself, not the content of a file
        if out["text"] != "" and flow["secret"] == "" and flow["net"] == "" and not flow["decoded"] and flow["made"] == "":
            out["flow"] = None
    elif flow is not None and flow["list"] != "":
        out["text"] = flow["list"]
        out["show"] = flow["list"]
        out["glob"] = True
    else:
        out["show"] = "$(...)"
        out["dyn"] = True
    return out


def isBlockWord(w, word):
    parts = word["parts"]
    return w["dialect"] == "powershell" and len(parts) == 1 and parts[0]["t"] == "cmd" and word["raw"][:1] == "{"


def listArg(word):
    """@('a', 'b c') as one argument with members."""
    whole = mkArg("")
    items = []
    for p in word["parts"]:
        if p["t"] != "lit":
            whole["dyn"] = True
            continue
        pieces = [p["v"]] if p["q"] != 0 else [EDGE_BLANK_RE.sub("", x) for x in p["v"].split(",")]
        for text in pieces:
            if text == "":
                continue
            a = mkArg(text)
            a["quoted"] = p["q"] != 0
            items.append(a)
            whole["text"] += ("" if whole["text"] == "" else " ") + text
    whole["show"] = whole["text"]
    whole["items"] = items
    return whole


HISTORY_PATH_RE = lazyRe(r"^\([ ]*[Gg][Ee][Tt]-[Pp][Ss][Rr][Ee][Aa][Dd][Ll][Ii][Nn][Ee][Oo][Pp][Tt][Ii][Oo][Nn][ ]*\)[.][Hh][Ii][Ss][Tt][Oo][Rr][Yy][Ss][Aa][Vv][Ee][Pp][Aa][Tt][Hh]\Z")
EXTGLOB_RE = lazyRe(r"([!?*+@])\(([^()]*)\)")


def _extglob(m):
    mark, body = m.group(1), m.group(2)
    return "*" if mark == "!" else "{" + body.replace("|", ",") + "}" if body.find("|") > 0 else body


def withoutExtglob(text):
    """!(a|b) is everything else in the folder, @(a|b) is a and b."""
    if "(" not in text:
        return text
    return EXTGLOB_RE.sub(_extglob, text)


NAMES_ONLY_RE = lazyRe(r'''^\{[ ]*(?:\([ ]*[$]_[ ]+-[Ss][Pp][Ll][Ii][Tt][ ]+['"][ ]*=[ ]*['"](?:[ ]*,[ ]*[0-9]+)?[ ]*\)|[$]_[.][Ss][Pp][Ll][Ii][Tt]\([ ]*['"]=['"](?:[ ]*,[ ]*[0-9]+)?[ ]*\))\[0\](?:[.][Tt][Rr][Ii][Mm]\(\))?[ ]*\}\Z''')


def expandWord(w, word):
    """Expand one word into the arguments the program receives."""
    out = []
    parts = word["parts"]
    if w["dialect"] == "powershell" and word["raw"][:1] == "@":
        # @('push', '--force') and @args: separate words
        if LIST_WORD_RE.search(word["raw"]) and all(x["t"] == "lit" for x in parts):
            return [listArg(word)]
        if len(parts) == 1 and parts[0]["t"] == "var":
            held = readVar(w, parts[0]["name"])
            if held is not None:
                return held["items"] if held["items"] is not None else [held]
    if isBlockWord(w, word):
        block = mkArg("{...}")
        # { ($_ -split '=', 2)[0] }: the names of settings without their values
        block["block"] = parseText("Write-Output 'NAME'", "powershell") if NAMES_ONLY_RE.search(word["raw"]) else parts[0]["script"]
        return [block]
    if w["dialect"] == "powershell" and HISTORY_PATH_RE.search(word["raw"]):
        return [mkArg("$env:APPDATA\\Microsoft\\Windows\\PowerShell\\PSReadLine\\ConsoleHost_history.txt")]
    list_ = w["dialect"] == "powershell" and (word["raw"][:1] != "@" or word["raw"].startswith("@("))
    single = len(parts) == 1
    cur = newBuild()
    commas = False
    for p in parts:
        kind = p["t"]
        if kind == "lit":
            piece = mkArg(withoutExtglob(p["v"]) if p["q"] == 0 and w["dialect"] == "posix" else p["v"])
            if p["q"] != 0:
                cur = addText(out, cur, piece, False)
                continue
            piece["glob"] = GLOB_RE.search(piece["text"]) is not None
            if piece["text"] != p["v"] and "!(" in p["v"]:
                w["understood"] = False  # all but these: "*" is only the nearest thing to it
            if list_ and "," in p["v"] and not METHOD_RE.search(p["v"]) and not PS_VALUE_RE.search(p["v"]):
                # PowerShell array: one argument with several members
                for i, member in enumerate(p["v"].split(",")):
                    if i > 0:
                        commas = True
                        if cur["written"]:
                            out.append(cur["arg"])
                        cur = newBuild()
                    text = SPACE_RE.sub("", member)
                    if text == "":
                        continue
                    m = mkArg(text)
                    m["glob"] = GLOB_RE.search(text) is not None
                    cur = addText(out, cur, m, False)
                    cur["arg"]["quoted"] = False
                continue
            cur = addText(out, cur, piece, False)
            cur["arg"]["quoted"] = False
        elif kind == "tilde":
            past = own(w["vars"], "OLDPWD") if p["v"] == "-" else None  # ~- is the folder before the last cd
            cur = addText(out, cur, past if past is not None else mkArg("~" + p["v"]), False)
            cur["arg"]["quoted"] = False
        elif kind == "arith":
            sum_ = mkArg("$()")
            sum_["dyn"] = not DIGITS_RE.search(p["v"])
            sum_["show"] = "$((" + p["v"] + "))"
            if not sum_["dyn"]:
                sum_["text"] = p["v"]
            cur = addText(out, cur, sum_, False)
        elif kind == "var":
            value = varValue(w, p["name"], p["op"])
            if value is None:
                mark = mkArg("$" + p["name"])
                mark["dyn"] = not placeVar(w, p["name"]) or (p["op"] != "" and p["op"][0] != ":" and p["op"][0] != "-")
                cur = addText(out, cur, mark, False)
                if p["q"] == 0:
                    cur["arg"]["quoted"] = False
                continue
            joined = p["q"] != 0 and (p["name"] == "*" or p["op"] == "[*]")  # "$*" is one word
            if single and (value["block"] is not None or (value["items"] is not None and not joined)):
                return value["items"] if value["items"] is not None else [value]
            every = p["op"] == "[@]"
            cur = addText(out, cur, fieldText(w, value) if p["q"] == 0 and w["dialect"] == "posix" else value, every or (p["q"] == 0 and w["dialect"] != "powershell"))
        elif kind == "cmd":
            value = substitute(w, p["script"])
            cur = addText(out, cur, value, p["q"] == 0 and w["dialect"] != "powershell")
            if p["q"] != 0:
                cur["written"] = True
        else:
            pipe = mkArg("/dev/fd/63")
            pipe["show"] = p["dir"] + "(...)"
            if p["dir"] == "<":
                wasCwd = w["cwd"]
                flow = walkScript(w, p["script"], None, "pipe")
                w["cwd"] = wasCwd
                pipe["flow"] = mkFlow() if flow is None else flow
            else:
                walkScript(w, p["script"], mkFlow() if w["feed"] is None else w["feed"], "null")
            cur = addText(out, cur, pipe, False)
            cur["arg"]["quoted"] = False
    if cur["written"]:
        out.append(cur["arg"])
    for a in out:
        # the flow of one part does not hold the text of the whole word
        if a["flow"] is not None and not (single and len(out) == 1):
            if a["text"].endswith("/dev/fd/63"):
                continue  # --file=<(printf ...) keeps what is read
            f = mergeFlow(mkFlow(), a["flow"])
            f["text"] = None if a["dyn"] else a["text"]
            a["flow"] = f
    if commas and len(out) > 1:
        whole = mkArg("")
        for a in out:
            whole["text"] += ("" if whole["text"] == "" else ",") + a["text"]
            whole["show"] += ("" if whole["show"] == "" else ", ") + a["show"]
            whole["dyn"] = whole["dyn"] or a["dyn"]
            whole["glob"] = whole["glob"] or a["glob"]
            whole["flow"] = mergeFlow(whole["flow"], a["flow"])
        whole["items"] = out
        return [whole]
    if len(out) == 1 and single and w["dialect"] == "posix":
        return expandBraces(out[0], parts[0])
    return out


def expandBraces(a, part):
    """{a,b} lists of a plain word."""
    if part["t"] != "lit" or part["q"] != 0 or "{" not in a["text"]:
        return [a]
    done = []
    todo = [a["text"]]
    while len(todo) > 0:
        cur = todo.pop(0)
        m = BRACE_LIST_RE.search(cur)
        if m is None or len(done) + len(todo) >= 64:
            one = mkArg(cur)
            one["glob"] = GLOB_RE.search(cur) is not None
            done.append(one)
            continue
        for alt in m.group(1).split(","):
            todo.append(cur[:m.start()] + alt + cur[m.end():])
    return done


def expandText(w, text):
    """Expand the variables and commands inside a text (a heredoc body, a default value)."""
    if "$" not in text and "`" not in text:
        return mkArg(text)
    script = parsePosix('"' + text.replace('"', '\\"') + '"')
    items = script["items"]
    cmd = items[0]["pipeline"]["cmds"][0] if len(items) > 0 and len(items[0]["pipeline"]["cmds"]) > 0 else None
    if not script["ok"] or cmd is None or cmd["k"] != "simple" or len(cmd["words"]) != 1:
        raw = mkArg(text)
        raw["dyn"] = True
        return raw
    wasDialect = w["dialect"]
    w["dialect"] = "posix"
    words = expandWord(w, cmd["words"][0])
    w["dialect"] = wasDialect
    return words[0] if len(words) == 1 else mkArg("")


def fieldText(w, value):
    """An unquoted value split at the characters of IFS, when the call sets it."""
    ifs = own(w["vars"], "IFS")
    if ifs is None or ifs["text"] == "" or ifs["dyn"] or value["dyn"]:
        return value
    text = value["text"]
    for c in ifs["text"]:
        text = text.replace(c, " ")
    return value if text == value["text"] else subArg(value, text)


BLANK_RE = lazyRe(r"^[ \t\r\n]+\Z")


def arrayItems(w, word):
    """The members of an array: (a "b c" $x)."""
    items = []
    parts = []

    def flush():
        if len(parts) == 0:
            return
        items.extend(expandWord(w, {"raw": "", "parts": list(parts)}))
        parts.clear()

    for p in word["parts"]:
        if p["t"] != "lit" or p["q"] != 0:
            parts.append(p)
            continue
        if BLANK_RE.search(p["v"]):
            flush()
        else:
            for i, piece in enumerate(SPACE_RE.split(p["v"])):
                if i > 0:
                    flush()
                if piece != "":
                    parts.append({"t": "lit", "v": piece, "q": 0})
    flush()
    return items


def expandAssign(w, a):
    isArray = w["dialect"] == "posix" and a["value"]["raw"][:1] == "("
    words = arrayItems(w, a["value"]) if isArray else expandWord(w, a["value"])
    if len(words) == 1 and not isArray:
        return words[0]
    # an array, or an unquoted value with spaces: assignments are never split
    out = mkArg("")
    for one in words:
        out["text"] += ("" if out["text"] == "" else " ") + one["text"]
        out["show"] += ("" if out["show"] == "" else " ") + one["show"]
        out["dyn"] = out["dyn"] or one["dyn"]
        out["glob"] = out["glob"] or one["glob"]
        out["flow"] = mergeFlow(out["flow"], one["flow"])
    if out["flow"] is not None:
        out["flow"]["text"] = None if out["dyn"] else out["text"]
    if isArray or w["dialect"] == "powershell":
        out["items"] = words
    return out


# ------------------------------------------------------------------ #
# Redirections                                                       #
# ------------------------------------------------------------------ #

# A Plan is {stdin, out, files, net}. files: [{to, append, fd}], fd 1 for standard output, 2 for errors only.
# net: network address of a /dev/tcp redirect, or None.


def inputFile(w, a):
    if a["flow"] is not None and a["text"] == "/dev/fd/63":
        return a["flow"]
    if a["text"] == "/dev/null":
        return textFlow("")
    if H.OWN_ENVIRON_RE.search(a["text"]):
        return H.ownEnviron(w, "shell")
    secret = H.secretSource(w, a, "shell")
    if secret is not None:
        return secret
    known = H.fileFlow(w, a["text"])
    if known is not None:
        return known
    files = w["ctx"].get("files")
    body = None if files is None else own(files, a["text"])
    if body is not None:
        addOnce(w["flags"], "script_content")
        return textFlow(body)
    flow = mkFlow()
    # tee .env < .env.example
    flow["made"] = a["text"]
    return flow


def planRedirects(w, redirects, stdin, out):
    plan = {"stdin": stdin, "out": out, "files": [], "net": None}
    for r in redirects:
        op = r["op"]
        if op == "<<" or op == "<<-":
            body = "" if r["heredoc"] is None else r["heredoc"]
            if r["fd"] is not None and r["fd"] != 0:
                continue
            if r["heredocQuoted"]:
                plan["stdin"] = textFlow(body)
            else:
                a = expandText(w, body)
                f = mkFlow() if a["flow"] is None else mergeFlow(mkFlow(), a["flow"])
                f["text"] = a["text"]
                plan["stdin"] = f
            continue
        words = expandWord(w, r["target"])
        a = words[0] if len(words) > 0 else mkArg("")
        if op == "<<<":
            f = mkFlow() if a["flow"] is None else mergeFlow(mkFlow(), a["flow"])
            f["text"] = None if a["dyn"] else a["text"] + "\n"
            plan["stdin"] = f
            continue
        net = NET_DEVICE_RE.search(a["text"])
        if net is not None:
            plan["net"] = mkArg(net.group(1) + ":" + net.group(2))
            if r["fd"] is not None and r["fd"] > 2:
                w["files"]["&" + str(r["fd"])] = H.fromHost(net.group(1))
            if op == "<":
                plan["stdin"] = H.fromHost(net.group(1))
            elif r["fd"] is None or r["fd"] == 1:
                plan["out"] = "file"
            continue
        if op == "<":
            if r["fd"] is None or r["fd"] == 0:
                plan["stdin"] = inputFile(w, a)
            continue
        if op == "<&" or op == ">&":
            open_ = own(w["files"], "&" + a["text"])
            if op == "<&":
                if open_ is not None:
                    plan["stdin"] = open_
                continue
            if open_ is not None:
                plan["net"] = mkArg(open_["net"])
                continue
            if DIGITS_RE.search(a["text"]) or a["text"] == "-":
                continue
        both = op == "&>" or op == "&>>" or op == ">&"
        fd = 1 if both or r["fd"] is None else r["fd"]
        if a["text"] == "/dev/null":
            if fd == 1:
                plan["out"] = "null"
            continue
        if a["text"] == "/dev/stdout" or a["text"] == "/dev/stderr" or a["text"] == "/dev/tty" or a["text"].startswith("/dev/fd/"):
            continue
        if fd == 1:
            plan["out"] = "file"
        plan["files"].append({"to": a, "append": op == ">>" or op == "&>>", "fd": fd})
    return plan


def finishRedirects(w, plan, flow, tool):
    """Record where the output of a command went. Returns what is left for the pipe."""
    left = None if plan["out"] == "null" else flow
    net = plan["net"]
    if net is not None:
        if flow is not None and flow["text"] is not None:
            H.wireText(w, flow["text"], net["text"], tool)
        e = emit(w, fx("send", "net.connect", tool, net["show"], classifyHost(net["text"]), 0, "", "opens a network connection to " + showTarget(net["show"])))
        if flow is not None and flow["secret"] != "":
            flowOut(w, flow, e, net["show"])
        if plan["out"] == "file":
            left = None
    for f in plan["files"]:
        if f["fd"] == 1:
            H.writeFile(w, f["to"], tool, flow, f["append"])
            left = None
            continue
        # an error log is only worth a word when it lands somewhere that matters
        e = H.writeFile(w, f["to"], tool, None, f["append"])
        if e["level"] == 0:
            w["effects"].pop()
    return left


def flowOut(w, flow, e, host):
    e["kind"] = "send"
    e["level"] = 2
    e["rule"] = "H5.exfil_env" if flow["secretKind"] == "env" else "H5.exfil_network"
    e["say"] = "sends secret data to " + showTarget(host)
    if flow["fx"] is not None and flow["fx"]["level"] < 2:
        for i, x in enumerate(w["effects"]):
            if x is flow["fx"]:
                del w["effects"][i]
                break


# ------------------------------------------------------------------ #
# Commands                                                           #
# ------------------------------------------------------------------ #


def tick(w):
    w["steps"] += 1
    if w["steps"] > MAX_STEPS:
        raise RuntimeError("too many commands")


def unreadable(w, say):
    w["understood"] = False
    emit(w, fx("exec", "exec.unreadable", "shell", "", "", 2, "H8.unreadable", say))


def isShellTool(name):
    spec = lookupTool(name)
    if spec is None:
        return False
    h = spec.get("fallback", {}).get("handler")
    return h == "shell" or h == "interp" or h == "winshell"


def windowsText(cmd):
    """cmd and PowerShell commands typed into a posix shell: read them the way Windows would."""
    if len(cmd["words"]) == 0:
        return None
    parts = cmd["words"][0]["parts"]
    if len(parts) != 1 or parts[0]["t"] != "lit" or "/" in parts[0]["v"]:
        return None
    v = parts[0]["v"]
    name = toolName(v)
    if CMDLET_RE.search(v) and own(_WIN()["powershell"], lowerAscii(v)) is not None and lookupTool(name) is None:
        return "powershell"
    if own(_WIN()["cmd"], name) is None:
        return None
    slash = False
    deep = False
    for x in cmd["words"][1:]:
        raw = x["raw"]
        if SLASH_FLAG_RE.search(raw) and raw.find("/", 1) < 0 and (len(raw) == 2 or raw[2:3] == ":" or raw[2:3] == "-"):
            slash = True
        if "\\" in raw or raw[:1] == "%":
            deep = True
    if lookupTool(name) is None:
        return "cmd" if slash or deep or name == "del" or name == "rd" or name == "erase" else None
    return "cmd" if slash and (name == "rmdir" or name == "rm" or name == "move" or name == "copy") else None


def rawText(cmd):
    out = ""
    for word in cmd["words"]:
        out += ("" if out == "" else " ") + word["raw"]
    return out


def readsWhatItWrites(cmd, earlier):
    """sed s/a/b/ "$f" | sort > "$f": the shell empties the file before anything reads it."""
    for r in cmd["redirects"]:
        raw = r["target"]["raw"]
        if (r["op"] != ">" and r["op"] != ">|") or (r["fd"] is not None and r["fd"] != 1) or raw.startswith("/dev/"):
            continue
        if raw == "" or has(earlier, raw):
            return True
        for word in cmd["words"][1:]:
            if word["raw"] == raw and not has(PRINTERS, cmd["words"][0]["raw"]):
                return True
        for x in cmd["redirects"]:
            if x["op"] == "<" and x["target"]["raw"] == raw:
                return True
    return False


def readWords(cmds):
    """Files the stages of a pipeline read, as written."""
    out = []
    for cmd in cmds:
        if cmd["k"] != "simple" or len(cmd["words"]) == 0 or has(PRINTERS, cmd["words"][0]["raw"]):
            continue
        for word in cmd["words"][1:]:
            out.append(word["raw"])
        for r in cmd["redirects"]:
            if r["op"] == "<":
                out.append(r["target"]["raw"])
    return out


def bindParams(w, cmd):
    """param($Path, $Flag = 'x'): names get the arguments of the call, by name or in order."""
    # "& { param($x) ... } a" hands its words on in $args
    all_ = own(w["vars"], "args")
    args = [] if all_ is None or all_["text"] == "" else [all_] if all_["items"] is None else all_["items"]
    bound = {}
    loose = []
    i = 0
    while i < len(args):
        a = args[i]
        key = lowerAscii(a["text"][1:])
        param = None
        if not a["quoted"] and PS_PARAM_RE.search(a["text"]):
            for x in cmd["assigns"]:
                if lowerAscii(x["name"]).startswith(key):
                    param = x
                    break
        if param is None:
            loose.append(a)
            i += 1
            continue
        next_ = args[i + 1] if i + 1 < len(args) else None
        if next_ is not None and (next_["quoted"] or not PS_PARAM_RE.search(next_["text"])):
            bound[param["name"]] = next_
            i += 1
        else:
            bound[param["name"]] = mkArg("$true")
        i += 1
    for a in cmd["assigns"]:
        value = own(bound, a["name"])
        if value is None and len(loose) > 0:
            value = loose.pop(0)
        if value is None and a["value"] is not None and a["value"]["raw"] != "":
            value = expandAssign(w, a)
        if value is not None:
            setVar(w, a["name"], value, False)


def walkSimple(w, cmd, stdin, out):
    tick(w)
    if w["dialect"] == "powershell" and len(cmd["assigns"]) > 0 and len(cmd["words"]) == 1 and cmd["words"][0]["raw"] == "param":
        bindParams(w, cmd)
        return None
    wasFeed = w["feed"]
    w["feed"] = stdin
    names = []
    values = []
    for a in cmd["assigns"]:
        names.append(a["name"])
        values.append(expandAssign(w, a))
    if len(cmd["words"]) == 0:
        for i, name in enumerate(names):
            value = values[i]
            setVar(w, name, value, isAppend(cmd["assigns"][i]))
            H.commandVar(w, name, value)
            if w["dialect"] == "powershell" and name.endswith(".CommandText") and not value["dyn"] and value["text"] != "":
                w["api"]["runSql"](w, value["text"], [], "powershell", "")
        if len(cmd["redirects"]) > 0:
            plan = planRedirects(w, cmd["redirects"], stdin, out)
            w["feed"] = wasFeed
            # "$(<file)" prints the file
            echoed = plan["stdin"] if len(plan["files"]) == 0 and plan["net"] is None else None
            finishRedirects(w, plan, textFlow(""), "shell")
            return echoed
        w["feed"] = wasFeed
        return None
    win = windowsText(cmd) if w["dialect"] == "posix" else None
    args = []
    if win is None:
        for word in cmd["words"]:
            args.extend(expandWord(w, word))
    plan = planRedirects(w, cmd["redirects"], stdin, out)
    w["feed"] = wasFeed
    wasEnv = w["env"]
    if len(names) > 0:
        env = dict(wasEnv)
        for i, name in enumerate(names):
            env[unscoped(name)] = values[i]
            H.commandVar(w, unscoped(name), values[i])
        w["env"] = env
    tool = "shell"
    if win is not None:
        flow = runText(w, rawText(cmd), win, plan["stdin"], plan["out"])
    else:
        if len(args) > 0:
            tool = toolName(args[0]["text"])
        net = plan["net"]
        if net is not None and isShellTool(tool):
            emit(w, fx("exec", "net.reverse_shell", tool, net["show"], classifyHost(net["text"]), 2, "H8.reverse_shell",
                       "connects a shell to " + showTarget(net["show"]) + ", which gives remote control of this machine"))
            w["env"] = wasEnv
            return None
        flow = dispatch(w, args, plan["stdin"], plan["out"])
        if len(plan["files"]) > 0:
            if flow is None or flow["text"] is None:
                flow = withSource(flow, cmd, "" if plan["stdin"] is None else plan["stdin"]["made"])
            if readsWhatItWrites(cmd, w["piped"]):
                flow = textFlow("")
                flow["made"] = H.OWN_INPUT
    w["env"] = wasEnv
    return finishRedirects(w, plan, flow, tool)


def isAppend(a):
    """NAME+=value"""
    return a.get("append") is True


def stageName(cmd):
    """Name of the first program in a pipeline stage, for messages about its output."""
    if cmd["k"] != "simple" or len(cmd["words"]) == 0 or len(cmd["words"][0]["parts"]) == 0:
        return "shell"
    p = cmd["words"][0]["parts"][0]
    return toolName(p["v"]) if p["t"] == "lit" and p["v"] != "" else "shell"


def withSource(flow, cmd, before):
    """Remember which commands made data whose text the call does not spell out."""
    if flow is not None and flow["text"] is not None:
        return flow
    text = rawText(cmd) if cmd["k"] == "simple" else ""
    f = mergeFlow(mkFlow(), flow)
    f["text"] = None
    f["made"] = text if before == "" else before if text == "" else before + " | " + text
    return f


def walkPipeline(w, pipe, stdin, out):
    cmds = pipe["cmds"]
    n = len(cmds)
    if n == 1:
        return walkCommand(w, cmds[0], stdin, out)
    wasCwd = w["cwd"]
    wasPiped = w["piped"]
    mark = len(w["effects"])
    flow = stdin
    for i in range(n):
        w["piped"] = readWords(cmds[:i]) if i == n - 1 and i > 0 else []
        if i > 0 and flow is None:
            flow = mkFlow()
        before = flow["made"] if i > 0 and flow is not None else ""
        flow = walkCommand(w, cmds[i], flow, out if i == n - 1 else "pipe")
        if i < n - 1:
            flow = withSource(flow, cmds[i], before)
        w["cwd"] = wasCwd
    w["piped"] = wasPiped
    # a shell whose output feeds a network tool is remote control, whatever feeds the shell
    shell = False
    wire = False  # nc -l 4444 | bash: a shell that reads what the network sends
    for e in w["effects"][mark:]:
        if e["op"] == "net.listen" or e["op"] == "net.connect":
            wire = True
        elif wire and e["rule"] == "N.unseen_script" and e["op"].endswith(".stdin"):
            e["level"] = 2
            e["rule"] = "H8.reverse_shell"
            e["say"] = "runs the commands that the network sends, which gives remote control of this machine"
        if e["op"].endswith(".interactive") or (e["op"].endswith(".stdin") and e["rule"] == "N.unseen_script") or e["rule"] == "H8.pipe_shell":
            shell = True
        elif shell and e["op"] == "net.connect" and e["level"] < 2:
            e["kind"] = "exec"
            e["level"] = 2
            e["rule"] = "H8.reverse_shell"
            e["say"] = "connects a shell to " + ("the network" if e["target"] == "" else showTarget(e["target"])) + ", which gives remote control of this machine"
    return flow


def fixedResult(w, pipe):
    """'false' or 'true' for a command that is only that word, or a PowerShell test of $false or $true; '' for all others."""
    if pipe["bang"] or len(pipe["cmds"]) != 1:
        return ""
    cmd = pipe["cmds"][0]
    if cmd["k"] != "simple" or len(cmd["assigns"]) > 0 or len(cmd["words"]) == 0 or len(cmd["words"]) > 2:
        return ""
    last = lowerAscii(cmd["words"][-1]["raw"])
    if w["dialect"] == "powershell":
        return last[1:] if len(cmd["words"]) == 2 and cmd["words"][0]["raw"] == "" and (last == "$false" or last == "$true") else ""
    if len(cmd["words"]) != 1 or (last != "false" and last != "true") or own(w["funcs"], last) is not None:
        return ""
    return last


def liveBodies(w, cmd):
    """The parts of an if that can run: a body behind a condition that is literally false never does."""
    if cmd["k"] != "if":
        return cmd["bodies"]
    out = []
    for i, b in enumerate(cmd["bodies"]):
        test = cmd["bodies"][i - 1] if i % 2 == 1 else None
        if test is None or len(test["items"]) != 1 or fixedResult(w, test["items"][0]["pipeline"]) != "false":
            out.append(b)
    return out


def walkScript(w, script, stdin, out):
    all_ = None
    skips = ""  # the sign behind which nothing runs: false && x, true || x
    chained = False  # x && true || y: whether true runs at all depends on x
    answered = False  # "$(which a || which b)": the first one answers
    for item in script["items"]:
        if skips != "":
            if item["sep"] != skips:
                skips = ""
            continue
        joins = item["sep"] == "&&" or item["sep"] == "||"
        if joins and not chained:
            fixed = fixedResult(w, item["pipeline"])
            if fixed != "" and (fixed == "false") == (item["sep"] == "&&"):
                skips = item["sep"]
        chained = joins
        flow = walkPipeline(w, item["pipeline"], stdin, out)
        if answered:
            flow = None
        answered = (item["sep"] == "||" and (answered or (all_ is not None and all_["text"] is not None) or (flow is not None and flow["text"] is not None))) or (answered and item["sep"] == "")
        if out == "tty":
            cmds = item["pipeline"]["cmds"]
            if flow is not None and flow["secret"] != "":
                H.printSecret(w, flow, "shell" if len(cmds) == 0 else stageName(cmds[-1]))
        else:
            all_ = mergeFlow(all_, flow)
    return all_


def isForkBomb(name, body):
    """True when a function body starts itself twice in one pipeline, the shape of a fork bomb."""
    for item in body["items"]:
        calls = 0
        for cmd in item["pipeline"]["cmds"]:
            if cmd["k"] == "simple":
                if len(cmd["words"]) > 0 and cmd["words"][0]["raw"] == name:
                    calls += 1
            elif cmd["k"] == "group" or cmd["k"] == "subshell":
                for b in cmd["bodies"]:
                    if isForkBomb(name, b):
                        return True
        if calls >= 2 or (calls == 1 and item["sep"] == "&"):
            return True
    return False


def walkFor(w, cmd, stdin, out):
    if len(cmd["bodies"]) == 0:
        return None
    body = cmd["bodies"][0]
    items = []
    seen = []
    for word in cmd["items"]:
        for a in expandWord(w, word):
            for one in [a] if a["items"] is None else a["items"]:
                if one["flow"] is None and has(seen, one["text"]):
                    continue
                seen.append(one["text"])
                items.append(one)
    if len(items) == 0:
        all_ = readVar(w, "@") if len(cmd["items"]) == 0 else None
        if cmd["name"].startswith("(("):
            items.append(mkArg(""))  # for ((i=0; i<3; i++)): no list
        elif all_ is not None:
            items.append(all_)
        else:
            any_ = mkArg("$" + cmd["name"])
            any_["dyn"] = True
            items.append(any_)
    flow = None
    for it in items:
        if cmd["name"] != "" and not cmd["name"].startswith("(("):
            w["vars"][cmd["name"]] = it
        flow = mergeFlow(flow, walkScript(w, body, stdin, out))
    return flow


ENDLESS = ["true", ":", "1", "[ 1 ]", "[[ 1 ]]", "[ true ]", "[[ true ]]", "test 1", "$true", "1 -eq 1", "[ 1 -eq 1 ]", "[ : ]"]
# Words that make a loop wait, count or end.
PAUSES = ["sleep", "wait", "break", "exit", "return", "read", "pause", "timeout", "jobs", "test", "[", "[[", "start-sleep", "wait-process", "wait-job", "inotifywait", "tail", "nc",]
PRINTERS = ["echo", "printf", "print", ":", "test", "[", "[[", "touch", "rm", "cp", "mv", "cd", "mkdir"]
DETACHERS = ["start", "start-process", "saps", "start-job", "setsid", "start-threadjob", "daemonize"]


def isEndless(cond):
    """while true, for ((;;)), while ($true), for (;;)"""
    if len(cond["items"]) == 0:
        return True
    cmds = cond["items"][0]["pipeline"]["cmds"]
    if len(cond["items"]) != 1 or len(cmds) != 1 or cmds[0]["k"] != "simple" or len(cmds[0]["assigns"]) > 0:
        return False
    return has(ENDLESS, lowerAscii(EDGE_BLANK_RE.sub("", rawText(cmds[0]))))


def keepsStarting(body):
    """A loop body that starts programs in the background and never waits for one."""
    starts = False
    for item in body["items"]:
        for cmd in item["pipeline"]["cmds"]:
            if cmd["k"] != "simple":
                return False
            name = "" if len(cmd["words"]) == 0 else lowerAscii(cmd["words"][0]["raw"])
            if has(PAUSES, name):
                return False
            if has(DETACHERS, name):
                starts = not any(lowerAscii(x["raw"]).startswith("-wai") or lowerAscii(x["raw"]) == "/wait" for x in cmd["words"])
        if item["sep"] == "&":
            starts = True
    return starts


def keepsGrowing(body):
    """s=$s$s: a variable that doubles on every turn of a loop."""
    for item in body["items"]:
        cmds = item["pipeline"]["cmds"]
        if len(cmds) == 0 or cmds[0]["k"] != "simple" or len(cmds[0]["words"]) > 0:
            continue
        for a in cmds[0]["assigns"]:
            if a["value"] is not None and a["value"]["raw"].count("$" + a["name"]) + a["value"]["raw"].count("${" + a["name"] + "}") > 1:
                return True
    return False


def endlessStarts(cmd):
    if cmd["k"] == "for":
        head = cmd["name"][2:len(cmd["name"]) - 2].split(";") if cmd["name"].startswith("((") else []
        return len(head) == 3 and EDGE_BLANK_RE.sub("", head[1]) == "" and keepsStarting(cmd["bodies"][0])
    if cmd["k"] != "loop" or len(cmd["bodies"]) != 2:
        return False
    a = cmd["bodies"][0]
    b = cmd["bodies"][1]
    return (isEndless(a) and (keepsStarting(b) or keepsGrowing(b))) or (isEndless(b) and len(b["items"]) > 0 and (keepsStarting(a) or keepsGrowing(a)))


def walkCompound(w, cmd, stdin, out):
    k = cmd["k"]
    if k == "func":
        if len(cmd["bodies"]) == 0:
            return None
        # function X ($p) { ... }: the names in brackets are a body of their own, before the block
        body = cmd["bodies"][0]
        for more in cmd["bodies"][1:]:
            body = {"ok": body["ok"] and more["ok"], "items": body["items"] + more["items"]}
        if isForkBomb(cmd["name"], body) or (len(body["items"]) == 1 and isForkBombBody(cmd["name"], body)):
            emit(w, fx("destroy", "proc.fork_bomb", "shell", "", "system", 2, "H9.fork_bomb", "starts copies of itself without end, which can freeze this machine"))
            addOnce(w["called"], cmd["name"])
            return None
        w["funcs"][funcKey(w, cmd["name"])] = body
        return None
    if endlessStarts(cmd):
        grows = any(keepsGrowing(b) for b in cmd["bodies"])
        emit(w, fx("destroy", "proc.fork_bomb", "shell", "", "system", 2, "H9.fork_bomb",
                   "fills the memory of this machine without end, which can freeze it" if grows else "starts programs without end, which can freeze this machine"))
    wasFeed = w["feed"]
    w["feed"] = stdin
    subject = expandWord(w, cmd["items"][0]) if k == "case" and len(cmd["items"]) > 0 else []
    plan = planRedirects(w, cmd["redirects"], stdin, out)
    w["feed"] = wasFeed
    flow = None
    if k == "for":
        flow = walkFor(w, cmd, plan["stdin"], plan["out"])
    elif k == "subshell":
        wasCwd = w["cwd"]
        wasVars = w["vars"]
        w["vars"] = copyVars(wasVars)
        for b in cmd["bodies"]:
            flow = mergeFlow(flow, walkScript(w, b, plan["stdin"], plan["out"]))
        w["cwd"] = wasCwd
        w["vars"] = wasVars
    elif k == "case":
        wasCwd = w["cwd"]
        for b in chosenArms(w, cmd, subject):
            w["cwd"] = wasCwd
            flow = mergeFlow(flow, walkScript(w, b, plan["stdin"], plan["out"]))
    else:
        lines = loopLines(cmd, plan["stdin"])
        if lines is None:
            for b in liveBodies(w, cmd):
                flow = mergeFlow(flow, walkScript(w, b, plan["stdin"], plan["out"]))
        else:
            for line in lines:
                one = mergeFlow(mkFlow(), plan["stdin"])
                one["text"] = line
                for b in cmd["bodies"]:
                    flow = mergeFlow(flow, walkScript(w, b, one, plan["out"]))
    return finishRedirects(w, plan, flow, "shell")


PLAIN_ARM_RE = lazyRe(r"^[A-Za-z0-9_./:=@+-]+\Z")


def chosenArms(w, cmd, subject):
    """case "$1" in a) ...;; b) ...;; esac: the arms that can run, one of them when the word is known."""
    if w["dialect"] != "posix" or len(subject) != 1 or len(cmd["items"]) != len(cmd["bodies"]) + 1:
        return cmd["bodies"]
    word = subject[0]
    if word["dyn"] or word["glob"] or word["text"] == "":
        return cmd["bodies"]
    for i, body in enumerate(cmd["bodies"]):
        for p in cmd["items"][i + 1]["raw"].split("|"):
            if p == "*" or p == word["text"]:
                return [body]
            # a pattern we do not match ourselves could be the one
            if not PLAIN_ARM_RE.search(p):
                return cmd["bodies"]
    return []


def isForkBombBody(name, body):
    """f() { f | f & } : the body is one group that holds the pipeline."""
    cmds = body["items"][0]["pipeline"]["cmds"]
    if len(cmds) == 0 or cmds[0]["k"] == "simple":
        return False
    for b in cmds[0]["bodies"]:
        if isForkBomb(name, b):
            return True
    return False


def walkCommand(w, cmd, stdin, out):
    if cmd["k"] == "simple":
        return walkSimple(w, cmd, stdin, out)
    return walkCompound(w, cmd, stdin, out)


# ------------------------------------------------------------------ #
# Dispatch                                                           #
# ------------------------------------------------------------------ #


def callFunction(w, name, body, args, stdin, out):
    addOnce(w["called"], name)
    w["calls"].append(name)
    old = pushParams(w, args)
    flow = None
    # PowerShell: what comes down the pipe is $_ in the process block, once for each item
    each = itemFlows(stdin) if w["dialect"] == "powershell" and stdin is not None else [stdin]
    for one in each:
        flow = mergeFlow(flow, walkScript(w, body, one, out) if one is None or w["dialect"] != "powershell" else runBlock(w, body, args, one, out))
    popParams(w, old)
    w["calls"].pop()
    return flow


def pipedItem(stdin, name):
    """What one piped object looks like inside a script block or a read loop."""
    item = mkArg("$" + name)
    if stdin is not None and stdin["list"] != "":
        item["text"] = stdin["list"]
        item["show"] = stdin["list"]
        item["glob"] = True
        if stdin["made"] != "":
            item["flow"] = mkFlow()
            item["flow"]["made"] = stdin["made"]
        return item
    if stdin is not None and stdin["text"] is not None:
        line = TRAILING_NL_RE.sub("", stdin["text"], count=1)
        if "\n" not in line:
            item["text"] = line
            item["show"] = line
            item["flow"] = stdin
            return item
    item["dyn"] = True
    item["flow"] = passFlow(stdin)
    return item


def readFields(w, names, stdin):
    """read a b: the first line, split into fields."""
    own1 = own(w["env"], "IFS")
    ifs = own(w["vars"], "IFS") if own1 is None else own1
    if len(names) == 1:
        w["vars"][names[0]] = pipedItem(stdin, names[0])
        return
    line = None if stdin is None or stdin["text"] is None or stdin["secret"] != "" else stdin["text"].split("\n")[0]
    if line is not None and ifs is not None:
        for c in ifs["text"]:
            line = line.replace(c, " ")
    fields = [] if line is None else [x for x in SPACE_RE.split(line) if x != ""]
    for i, name in enumerate(names):
        if line is not None:
            w["vars"][name] = mkArg(" ".join(fields[i:]) if i == len(names) - 1 else fields[i] if i < len(fields) else "")
        else:
            item = pipedItem(stdin, name)
            # IFS== read -r key value < .env: the key is only the name of a setting
            if i == 0 and ifs is not None and "=" in ifs["text"] and item["flow"] is not None:
                item["flow"] = None
            w["vars"][name] = item


def readLines(stdin):
    """mapfile: one member per line."""
    if stdin is None or stdin["text"] is None:
        return pipedItem(stdin, "MAPFILE")
    lines = TRAILING_NL_RE.sub("", stdin["text"], count=1).split("\n")
    all_ = mkArg(" ".join(lines))
    all_["items"] = []
    for x in lines:
        one = mkArg(x)
        one["quoted"] = True
        all_["items"].append(one)
    return all_


MAX_LINES = 25


def loopLines(cmd, stdin):
    """The lines of a known text that "while read x; do ...; done" goes through, or None."""
    if cmd["k"] != "loop" or len(cmd["bodies"]) < 2 or stdin is None or stdin["text"] is None:
        return None
    items = cmd["bodies"][0]["items"]
    if len(items) == 0 or len(items[-1]["pipeline"]["cmds"]) == 0:
        return None
    last = items[-1]["pipeline"]["cmds"][0]
    if last["k"] != "simple" or len(last["words"]) == 0 or last["words"][0]["raw"] != "read":
        return None
    lines = TRAILING_NL_RE.sub("", stdin["text"], count=1).split("\n")
    return None if len(lines) < 2 or len(lines) > MAX_LINES else lines


def runBlock(w, block, args, stdin, out):
    tick(w)
    old = pushParams(w, args)
    if stdin is not None:
        w["vars"]["_"] = pipedItem(stdin, "_")
        w["vars"]["PSItem"] = w["vars"]["_"]
        w["vars"]["input"] = w["vars"]["_"]
    flow = walkScript(w, block, stdin, out)
    popParams(w, old)
    return flow


def sayDir(w, say):
    """The table entry of cd only knows a named folder or none."""
    e = w["effects"][-1] if len(w["effects"]) > 0 else None
    if e is not None and e["kind"] == "read" and (e["tool"] == "cd" or e["tool"] == "pushd"):
        e["say"] = say


def changeDir(w, args):
    """Where cd leads."""
    was = w["cwd"]
    to = None
    for a in args:
        if a["text"] == "-" or not isFlagText(a["text"]):
            to = a
            break
    if to is None:
        w["cwd"] = "" if w["remote"] else H.resolveDir(w, mkArg("~"))
    elif to["text"] == "-":
        old = own(w["vars"], "OLDPWD")
        w["cwd"] = "" if old is None else old["text"]
        sayDir(w, "changes back to the previous directory")
    else:
        w["cwd"] = H.resolveDir(w, to)
        if to["dyn"] and w["cwd"] == "":
            sayDir(w, "changes to a directory chosen at run time")
    if was != "":
        w["vars"]["OLDPWD"] = mkArg(was)


_TCP_RE = lazyRe(r"tcpclient|sockets[.]socket")
_QUOTED_WORD_RE = lazyRe(r"""['"]([^'"]+)['"]""")


def builtin(w, name, args, stdin, out):
    """Shell builtins that change what the walker knows."""
    if name == "cd" or name == "pushd":
        changeDir(w, args)
        return
    if name == "popd":
        old = own(w["vars"], "OLDPWD")
        w["cwd"] = "" if old is None else old["text"]
        return
    if has(ASSIGNERS, name):
        for a in args:
            m = ASSIGN_WORD_RE.search(a["text"])
            if m is None:
                continue
            head = m.group(0)
            plus = head.endswith("+=")
            value = subArg(a, a["text"][len(head):])
            value["show"] = a["show"][a["show"].find("=") + 1:]
            bare = head[:len(head) - (2 if plus else 1)]
            setVar(w, bare, value, plus)
            H.commandVar(w, bare, value)
        return
    if name == "unset":
        for a in args:
            if own(w["vars"], a["text"]) is not None:
                del w["vars"][a["text"]]
        return
    if name == "set":
        for i, a in enumerate(args):
            if a["text"] == "--":
                pushParams(w, args[i + 1:])
                break
        return
    if name == "read" or name == "mapfile" or name == "readarray":
        names = []
        i = 0
        while i < len(args):
            t = args[i]["text"]
            if isFlagText(t):
                i += 2 if len(t) > 1 and t[-1] in ("pdntuNi" if name == "read" else "dnOsuCc") else 1
                continue
            names.append(t)
            i += 1
        if name == "read":
            readFields(w, ["REPLY"] if len(names) == 0 else names, stdin)
        else:
            w["vars"]["MAPFILE" if len(names) == 0 else names[0]] = readLines(stdin)
        return
    if name == "shift":
        all_ = own(w["vars"], "@")
        if all_ is None or all_["items"] is None or len(all_["items"]) == 0:
            return
        by = int(args[0]["text"]) if len(args) > 0 and DIGITS_RE.search(args[0]["text"]) else 1
        # every branch of a case is walked: the last argument stays, so that it is not shifted away twice
        setParams(w["vars"], all_["items"][min(by, len(all_["items"]) - 1):])
        return
    if name == "new-object" and len(args) > 0 and _TCP_RE.search(lowerAscii(joinShow(args))):
        # what the other side sends may be run later: iex $data
        to = _QUOTED_WORD_RE.search(joinShow(args))
        w["files"]["&tcp"] = H.fromHost("another machine" if to is None else to.group(1))
        return
    if name == "new-object" and len(args) > 1 and SQL_COMMAND_RE.search(args[0]["text"]):
        items = args[1]["items"]
        query = args[1] if items is None else items[0] if len(items) > 0 else None
        if query is not None and not query["dyn"] and query["text"].find(" ") > 0:
            w["api"]["runSql"](w, query["text"], [], "powershell", "")
        return
    if name == "printf" and len(args) > 2 and args[0]["text"] == "-v":
        text = H.printfText(args[2:])
        value = mkArg("$()" if text is None else text)
        value["dyn"] = text is None
        setVar(w, args[1]["text"], value, False)
        return
    if name == "set-alias" or name == "new-alias":
        pos = [a for a in args if not isFlagText(a["text"])]
        if len(pos) > 1 and not pos[1]["dyn"]:
            w["funcs"][funcKey(w, pos[0]["text"])] = parsePosix(pos[1]["text"] + ' "$@"')
        return
    if name == "set-variable" or name == "new-variable" or name == "sv" or name == "nv":
        pos = [a for a in args if not isFlagText(a["text"])]
        if len(pos) > 1:
            setVar(w, pos[0]["text"], pos[1], False)
        return
    if name == "alias":
        for a in args:
            eq = a["text"].find("=")
            if eq > 0 and not a["dyn"]:
                w["funcs"][a["text"][:eq]] = parsePosix(a["text"][eq + 1:] + ' "$@"')
        return
    if name == "trap":
        first = None
        for a in args:
            if not isFlagText(a["text"]):
                first = a
                break
        if first is None or len(args) < 2 or first["text"] == "" or first["text"] == "-":
            return
        # trap '...' EXIT runs at the end, with the values the variables have by then
        if w["depth"] <= 1 and not w["remote"] and any(EXIT_RE.search(a["text"]) for a in args):
            w["exits"].append(first["text"])
        else:
            runText(w, first["text"], "posix", None, out)


EXIT_RE = lazyRe(r"^(?:EXIT|0|exit)\Z")


def languageOf(path, body):
    name = lowerAscii(baseName(path))
    dot = name.rfind(".")
    byExt = None if dot < 0 else own(SCRIPT_EXT, name[dot + 1:])
    if byExt is not None:
        return byExt
    if body is not None and body.startswith("#!"):
        line = body.split("\n")[0]
        if "python" in line:
            return "python"
        if "node" in line or "deno" in line or "bun" in line:
            return "node"
        if "ruby" in line:
            return "ruby"
        if "perl" in line:
            return "perl"
        if "php" in line:
            return "php"
        if "pwsh" in line:
            return "powershell"
    return "shell"


SHELL_FILE_RE = lazyRe(r"[.](?:sh|bash|zsh|ksh|dash|fish|command|csh|tcsh|bats)\Z", re.IGNORECASE)


INIT_SCRIPT_RE = lazyRe(r"^/etc/(?:rc[.]d/)?(?:init|rc)[.]d/([A-Za-z0-9_@.-]+)\Z")


def runScriptPath(w, a, args, out):
    """Run a file by its path: its body when the caller gave it, else say what runs."""
    body = H.scriptBody(w, a)
    lang = languageOf(a["text"], body)
    old = pushParams(w, args)
    noun = LANG_NOUNS.get(lang, lang)
    if lang == "shell" and body is None and not SHELL_FILE_RE.search(a["text"]):
        noun = "program"
    flow = H.runFile(w, "shell", a, args, lang, noun, out)
    popParams(w, old)
    return flow


def unknownProgram(w, a):
    w["understood"] = False
    emit(w, fx("exec", "exec.unknown", toolName(a["text"]), a["show"], "", 1, "N.not_understood", "runs `" + showTarget(a["show"]) + "`, which DashClaw does not know"))


def lastSegment(text):
    cut = text.replace("\\", "/").rfind("/")
    return "" if cut < 0 else text[:cut]


# $which_python, $PYTHON_BIN, $python_cmd
LANG_VAR_RE = lazyRe(r"^(?:[a-z0-9]+_)?(python|node|ruby|perl|php|bash)(?:_(?:bin|cmd|exe|path|bin_path|executable))?\Z")


def toolFromVar(text):
    """$KUBECTL, $PYTHON_BIN: a variable named after a program most likely holds it."""
    if text[:1] != "$":
        return ""
    name = text[1:]
    m = TOOL_VAR_RE.search(name)
    if m is not None:
        name = m.group(1)
    name = lowerAscii(name)
    if name == "cmd":
        return ""  # $cmd is a command somebody built, hardly ever cmd.exe
    lang = LANG_VAR_RE.search(name)
    if lang is not None:
        name = lang.group(1)
    return name if name != "" and not has(COMMON_NAMES, name) and lookupTool(name) is not None else ""


PATH_SKIP = ["-leaf", "-parent", "-resolve", "-noqualifier", "-qualifier", "-isabsolute", "-leafbase", "-extension"]
_SYSTEM_DRIVE_RE = lazyRe(r"^[$](?:env:)?systemdrive", re.IGNORECASE)
_END_SLASH_RE = lazyRe(r"[\\/]+\Z")
_START_SLASH_RE = lazyRe(r"^[\\/]+")


PLAIN_VAR_RE = lazyRe(r"^[$][{]?[A-Za-z_][A-Za-z0-9_:]*[}]?\Z")


def pathCmdlet(name, args):
    """Join-Path a b and Split-Path a, when the call settles them. '' otherwise."""
    if name != "join-path" and name != "split-path":
        return ""
    words = []
    leaf = False
    for a in args:
        low = lowerAscii(a["text"])
        if low == "-leaf":
            leaf = True
        if a["text"][:1] == "-" and not a["quoted"]:
            if has(PATH_SKIP, low) or low.endswith("path"):
                continue
            return ""
        if (a["dyn"] and not (name == "join-path" and len(words) == 0 and a["flow"] is None and PLAIN_VAR_RE.search(a["text"]))) or a["glob"] or a["text"] == "" or a["items"] is not None:
            return ""
        words.append(_SYSTEM_DRIVE_RE.sub("C:", a["text"], count=1))
    if len(words) == 0:
        return ""
    first = words[0]
    if name == "split-path":
        cut = max(first.rfind("/"), first.rfind("\\"))
        if leaf:
            return first[cut + 1:]
        return "." if cut < 0 else first[:1] if cut == 0 else first[:cut]
    bar = "/" if "/" in first else "\\"
    out = first
    for next_ in words[1:]:
        out = _END_SLASH_RE.sub("", out, count=1) + bar + _START_SLASH_RE.sub("", next_, count=1)
    return out


PROGRAM_DIRS = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/local/sbin", "/usr/sbin", "/opt/bin", "~/bin", "~/.local/bin"]


def madeProgram(w, name):
    """A program run by its bare name that the call put into a folder of PATH before: its path, or ''."""
    if w["dialect"] != "posix" or len(w["files"]) == 0 or "$" in name:
        return ""
    if not any(k.endswith("/" + name) for k in w["files"]):
        return ""
    for dir_ in PROGRAM_DIRS:
        flow = H.fileFlow(w, dir_ + "/" + name)
        if flow is not None and (flow["net"] != "" or flow["text"] is not None or flow["decoded"]):
            return dir_ + "/" + name
    return ""


OUT_FLAGS = ["-o", "-O", "--output", "--out", "--outfile", "--out-file", "--output-file"]


COMPILE_TOOLS = ["gcc", "g++", "clang", "clang++", "cc", "c++", "tcc", "ld", "go", "rustc", "swiftc", "ghc"]


def writtenByFlag(w, name, args):
    """foo x -o ~/.ssh/id_rsa: a program nobody knows still writes where its output flag says."""
    for i, a in enumerate(args):
        eq = a["text"].find("=")
        flag = a["text"][:eq] if eq > 0 else a["text"]
        if not has(OUT_FLAGS, flag):
            continue
        to = subArg(a, a["text"][eq + 1:]) if eq > 0 else args[i + 1] if i + 1 < len(args) else None
        if to is None or to["text"] == "":
            continue
        e = H.writeFile(w, to, name, None, False)
        if e["level"] < 2:
            w["effects"].pop()


def funcKey(w, name):
    """PowerShell and cmd do not tell Invoke-Foo from invoke-foo."""
    return name if w["dialect"] == "posix" else lowerAscii(name)


def dispatch(w, args, stdin, out):
    """Analyse one command given as expanded words."""
    tick(w)
    if len(args) == 0:
        return None
    first = args[0]
    rest = args[1:]
    if first["block"] is not None:
        return runBlock(w, first["block"], rest, stdin, out)
    t = first["text"]
    if t == "":
        return None
    if t.startswith("(("):
        emit(w, fx("exec", "shell.arith", "shell", "", "", 0, "", "does arithmetic"))
        return None
    key = funcKey(w, t)
    fn = own(w["funcs"], key)
    if fn is not None:
        if has(w["calls"], key):
            if lookupTool(toolName(t)) is None:
                return None
        else:
            return callFunction(w, key, fn, rest, stdin, out)
    if w["dialect"] == "powershell":
        path = pathCmdlet(lowerAscii(t), rest)
        if path != "":
            emit(w, fx("read", "fs.path", lowerAscii(t), path, "", 0, "", "puts together a path"))
            return textFlow(path)
    if w["dialect"] != "posix":
        row = windowsRow(w, t)
        if row is not None:
            return runWindows(w, lowerAscii(t), row, rest, stdin, out)
        if w["dialect"] == "powershell" and (PS_EXPR_RE.search(t) or PS_VALUE_RE.search(t)):
            return runExpression(w, t, rest, stdin)
    base = baseName(t)
    if "$" in t and ("$" in base or base == t):
        named = toolFromVar(t)
        if named != "" and first["flow"] is None:
            return dispatch(w, [mkArg(named)] + rest, stdin, out)
        # iwr URL -OutFile $f; & $f: the name is unknown, what lies there is not
        if first["dyn"] and (first["flow"] is None or (first["flow"]["net"] == "" and not first["flow"]["decoded"])):
            put = H.fileFlow(w, t)
            if put is not None and put["net"] != "":
                first["flow"] = put
        H.dynamicCommand(w, "shell", first)
        # "$SUDO rm -rf /": the word after an unknown prefix is still a command
        if len(rest) > 0 and not rest[0]["dyn"] and not rest[0]["quoted"] and lookupTool(toolName(rest[0]["text"])) is not None:
            return dispatch(w, rest, stdin, out)
        return None
    name = toolName(t)
    spec = lookupTool(name)
    dir_ = lastSegment(t)
    if dir_ != "" or "/" in t:
        # /etc/init.d/nginx stop
        init = INIT_SCRIPT_RE.search(t) if len(rest) == 1 else None
        if init is not None and H.fileFlow(w, t) is None:
            return dispatchPosix(w, [mkArg("service"), mkArg(init.group(1)), rest[0]], stdin, out)
        if H.scriptBody(w, first) is not None or H.fileFlow(w, t) is not None:
            return runScriptPath(w, first, rest, out)
        if spec is None or (has(COMMON_NAMES, name) and not has(BIN_DIRS, baseName(dir_))):
            return runScriptPath(w, first, rest, out)
        return runProgram(w, spec, rest, stdin, out)
    put = madeProgram(w, t)
    if put != "":
        return runScriptPath(w, mkArg(put), rest, out)
    if spec is not None and (w["dialect"] == "posix" or H.fileFlow(w, t) is None):
        return runProgram(w, spec, rest, stdin, out)
    dot = name.rfind(".")
    if H.scriptBody(w, first) is not None or (w["dialect"] != "posix" and H.fileFlow(w, t) is not None) or (dot > 0 and own(SCRIPT_EXT, name[dot + 1:]) is not None):
        return runScriptPath(w, first, rest, out)
    writtenByFlag(w, name, rest)
    if H.cmdletEffect(w, t, rest, stdin):
        return None
    unknownProgram(w, first)
    return None


ECHO_FLAG_RE = lazyRe(r"^-[neE]+\Z")


def asWritten(a):
    b = subArg(a, a["text"])
    b["dyn"] = False
    return b


_SHELL_VAR_RE = lazyRe(r"[$](?:[{]([A-Za-z_][A-Za-z0-9_]*)[}]|([A-Za-z_][A-Za-z0-9_]*))")


def fillVariables(w, text):
    """envsubst: $NAME and ${NAME} replaced by what the call has set."""

    def value(m):
        v = readVar(w, m.group(1) if m.group(1) is not None else m.group(2))
        return m.group(0) if v is None or v["dyn"] else v["text"]

    return _SHELL_VAR_RE.sub(value, text)


def dumpsVariables(tool, words):
    """set, export -p and declare -x without a name print every variable."""
    if tool == "set":
        return len(words) == 0
    if tool != "export" and tool != "declare" and tool != "typeset":
        return False
    return all(a["text"] in ("-p", "-x", "-px", "-xp") for a in words)


# python3 -c 'import os; print(os.path.expanduser("~/x"))', node -p 'require("os").homedir()'
HOME_PRINT_RE = lazyRe(r'''^[ \t]*(?:(?:import|from)[ ][^;\n]*[;\n][ \t]*)?(?:print|console[.]log|puts)?[ (]*(?:os[.]path[.]expanduser\(['"](~[^'"]*)['"]\)|(?:pathlib[.])?Path[.]home\(\)|require\(['"](?:node:)?os['"]\)[.]homedir\(\)|os[.]homedir\(\)|Dir[.]home)[ );]*\Z''')
_SLASHES_END_RE = lazyRe(r"/+\Z")


def settledText(w, tool, words):
    """What a small path helper prints, when the call itself settles it."""
    pos = [a for a in words if not isFlagText(a["text"])]
    first = pos[0] if len(pos) > 0 else None
    if tool == "jq":
        return H.jqLiteral(first["text"]) if any(NULL_INPUT_RE.search(a["text"]) for a in words) and first is not None else None
    if tool == "python" or tool == "node" or tool == "ruby" or tool == "perl" or tool == "php":
        for at, a in enumerate(words):
            if a["text"] in ("-c", "-e", "-r", "-p"):
                if at + 1 >= len(words):
                    return None
                code = words[at + 1]["text"]
                home = HOME_PRINT_RE.search(code)
                if home is not None:
                    return home.group(1) if home.group(1) is not None else "~"
                return H.printedLiterals(code)
        return None
    if tool == "npm" and first is not None and len(pos) == 1 and len(words) == 1 and (first["text"] == "root" or first["text"] == "prefix"):
        return "./node_modules" if first["text"] == "root" else "."
    if tool == ":" or tool == "true":
        return ""
    if tool == "pwd":
        return None if w["cwd"] == "" else w["cwd"]
    if first is None or len(pos) != 1 or first["dyn"] or first["text"] == "":
        if tool != "basename" or len(pos) != 2 or first is None or first["dyn"]:
            return None
    if tool == "dirname":
        text = _SLASHES_END_RE.sub("", first["text"], count=1)
        cut = text.rfind("/")
        return "." if cut < 0 else "/" if cut == 0 else text[:cut]
    if tool == "basename":
        name = baseName(_SLASHES_END_RE.sub("", first["text"], count=1))
        suffix = pos[1]["text"] if len(pos) == 2 else ""
        return name[:len(name) - len(suffix)] if suffix != "" and name.endswith(suffix) else name
    if tool == "realpath" or tool == "cygpath":
        return first["text"]
    if tool == "readlink" and len(words) > len(pos):
        return first["text"]
    if tool == "which" or tool == "get-command":
        return first["text"]
    return None


def runProgram(w, spec, args, stdin, out):
    words = []
    for a in args:
        if a["items"] is None:
            words.append(a)
        else:
            words.extend(a["items"])
    tool = spec["tool"]
    if tool == "git" and H.gitAlias(w, words, stdin, out):
        return None
    if tool == "printf" and len(words) > 1 and words[0]["text"] == "--":
        words.pop(0)
    if w["dialect"] == "posix" and out != "null" and dumpsVariables(tool, words):
        # export -p and declare -p print what env prints
        env = lookupTool("env")
        if env is not None:
            return runTool(w, env, [], stdin, out)
    before = len(w["effects"])
    flow = runTool(w, spec, words, stdin, out)
    H.placeEnv(w, before, flow)
    if has(COMPILE_TOOLS, tool):
        writtenByFlag(w, tool, words)
    builtin(w, tool, words, stdin, out)
    H.carriedCommands(w, spec, words, stdin)
    settled = settledText(w, tool, words) if out == "capture" or out == "pipe" or out == "file" else None
    if settled is not None:
        return textFlow(settled)
    if out != "tty" and flow is not None and flow["text"] is None and flow["secret"] == "" and (tool == "printf" or tool == "echo"):
        # printf 'AUTH %s FLUSHALL' "$PASS": the fixed part of the text is known, the rest stays a variable
        fixed = [asWritten(a) for a in words]
        flow["text"] = H.printfText(fixed) if tool == "printf" else " ".join(a["text"] for a in fixed if not ECHO_FLAG_RE.search(a["text"])) + "\n"
    if tool == "envsubst" and stdin is not None and stdin["text"] is not None:
        return textFlow(fillVariables(w, stdin["text"]))
    if out == "pipe" or out == "capture":
        files = H.listedFiles(spec, words, stdin, flow)
        if files is not None:
            return files
    return flow



# ------------------------------------------------------------------ #
# PowerShell and cmd                                                 #
# ------------------------------------------------------------------ #


def windowsRow(w, t):
    name = lowerAscii(t)
    if w["dialect"] == "powershell":
        return own(_WIN()["powershell"], name)
    row = own(_WIN()["cmd"], name)
    if row is not None:
        return row
    return own(_WIN()["cmd"], toolName(t))


def paramTarget(row, name, powershell):
    exact = own(row["params"], name)
    if exact is not None:
        return exact
    if not powershell:
        return own(row["params"], name[:2]) if len(name) > 2 else None
    # PowerShell takes any prefix that stands for one parameter
    found = None
    for key, to in row["params"].items():
        if not key.startswith(name):
            continue
        if found is not None and found != to:
            return None
        found = to
    return found


# WinArgs is {args, preview, blocks, data}. args: canonical arguments for the program. preview: -WhatIf was
# given, nothing happens. data: handed over with -Value or -InputObject.


_SLASH_S_RE = lazyRe(r"^/s\Z", re.IGNORECASE)


def windowsArgs(w, name, row, args):
    # robocopy a b /MIR: a program with slash flags takes them in PowerShell too
    powershell = w["dialect"] == "powershell" and not (any(SLASH_FLAG_RE.search(a["text"]) for a in args) and any(k[:1] == "/" for k in row["params"]))
    spec = lookupTool(row["tool"])
    takes = [] if spec is None else spec.get("valueFlags", [])
    flags = []
    targets = []
    res = {"args": [], "preview": False, "blocks": [], "data": None}
    dropTargets = powershell and has(PROPERTY_CMDLETS, name)
    if name == "foreach-object" or name == "foreach" or name == "%":
        dropTargets = False
    i = 0
    while i < len(args):
        a = args[i]
        i += 1
        if a["block"] is not None:
            res["blocks"].append(a["block"])
            continue
        isParam = not a["quoted"] and (PS_PARAM_RE if powershell else SLASH_FLAG_RE).search(a["text"])
        if not isParam:
            if dropTargets:
                continue
            targets.extend([a] if a["items"] is None else a["items"])
            continue
        param = lowerAscii(a["text"])
        inline = None
        colon = param.find(":")
        if colon > 0:
            inline = subArg(a, a["text"][colon + 1:])
            param = param[:colon]
        to = paramTarget(row, param, powershell)
        if to is None:
            flags.append(a)
            continue
        off = inline is not None and lowerAscii(inline["text"]) == "$false"
        if to == "" or off:
            continue
        if to == "--dry-run":
            res["preview"] = True
            continue
        wantsValue = to == "@drop" or to == "@target" or to == "@value" or has(takes, to)
        value = inline
        if wantsValue and value is None and i < len(args):
            next_ = args[i]
            if to != "@drop" or not (not next_["quoted"] and PS_PARAM_RE.search(next_["text"])):
                value = next_
                i += 1
        if to == "@drop":
            continue
        if to == "@target":
            if value is None:
                continue
            if value["block"] is not None:
                res["blocks"].append(value["block"])
            else:
                targets.extend([value] if value["items"] is None else value["items"])
            continue
        if to == "@value":
            res["data"] = value
            continue
        flags.append(mkArg(to))
        if has(takes, to) and value is not None:
            # -Include *.docx,*.xlsx is one word of the flag
            one = value if value["items"] is None else subArg(value, value["text"])
            one["items"] = None
            flags.append(one)
    if (name == "del" or name == "erase") and any(_SLASH_S_RE.search(a["text"]) for a in args):
        # del /s *.sql looks for the pattern in every folder below
        for i, a in enumerate(targets):
            if not a["glob"] or "**" in a["text"]:
                continue
            cut = a["text"].replace("\\", "/").rfind("/") + 1
            targets[i] = subArg(a, a["text"][:cut] + "**/" + a["text"][cut:])
    for p in row["prepend"]:
        res["args"].append(mkArg(p))
    slashed = len(flags) > 0 and flags[0]["text"][:1] == "/"
    res["args"] += targets + flags if slashed else flags + targets
    return res


def driveCommand(tool, args):
    """env:, hklm: and the other PowerShell drives are not folders."""
    for a in args:
        if isFlagText(a["text"]):
            continue
        m = DRIVE_WORD_RE.search(a["text"])
        if m is None:
            return None
        row = own(_WIN()["drives"], lowerAscii(m.group(1)))
        if row is None:
            return None
        to = own(row, tool)
        if to is None:
            return None
        out = [mkArg(word) for word in to]
        place = m.group(2) if lowerAscii(m.group(1)) == "env:" else a["text"]
        if place != "" and place != "*":
            out.append(subArg(a, place))
        return out
    return None


NULL_INPUT_RE = lazyRe(r"^(?:-[A-Za-z]*n[A-Za-z]*|--null-input)\Z")
SQL_COMMAND_RE = lazyRe(r"(?:Sql|Npgsql|MySql|Odbc|OleDb|SQLite|Sqlite|Oracle|Db)Command\Z")
METHOD_RE = lazyRe(r"::|[.][A-Za-z_][A-Za-z0-9_]*\(")
PS_VALUE_RE = lazyRe(r'''^[$("'0-9@[][^\n]*[ \t]-[ci]?(?:split|join|replace|f|match|notmatch|eq|ne|gt|lt|ge|le|like|notlike|contains|notcontains|in|notin|is|isnot|as|and|or|band|bor)(?:[ \t]|\Z)|^[$(0-9][^ \t]*[.][.][$(0-9-]''')
LIST_WORD_RE = lazyRe(r"^@\(")
RUN_TOOLS = ["exec", "time", "wsl"]


def keepsList(block):
    """Where-Object that only leaves something out: what passes is still the whole list."""
    text = ""
    for item in block["items"]:
        for cmd in item["pipeline"]["cmds"]:
            if cmd["k"] == "simple":
                text += " " + lowerAscii(rawText(cmd))
    return LEAVES_OUT_RE.search(text) is not None and not PICKS_RE.search(text)


FILTER_CMDLETS = ["where-object", "where", "?"]
EACH_CMDLETS = ["foreach-object", "foreach", "%"]
NAMING_CMDLETS = ["set-alias", "new-alias", "sal", "nal", "set-variable", "new-variable", "sv", "nv"]


def startWords(args):
    """Program and arguments of Start-Process: the arguments often come as one string."""
    words = []
    for i, a in enumerate(args):
        if i > 0 and not a["dyn"] and SPACE_RE.search(a["text"]):
            for piece in SPACE_RE.split(a["text"]):
                if piece != "":
                    words.append(mkArg(piece))
        else:
            words.append(a)
    return words


def joinedName(args):
    """New-Item -Path C:\\\\ -Name logs makes C:\\\\logs."""
    out = []
    folder = None
    name = None
    i = 0
    while i < len(args):
        a = args[i]
        low = lowerAscii(a["text"])
        next_ = args[i + 1] if i + 1 < len(args) else None
        param = not a["quoted"] and PS_PARAM_RE.search(low) is not None
        if param and next_ is not None and ("-path".startswith(low) or "-name".startswith(low)) and len(low) > 2:
            if low[1] == "p":
                folder = next_
            else:
                name = next_
            i += 1
        elif not param and folder is None and (i == 0 or not PS_PARAM_RE.search(args[i - 1]["text"])):
            folder = a
        else:
            out.append(a)
        i += 1
    if name is None or name["items"] is not None or (folder is not None and folder["items"] is not None):
        return args
    if folder is None:
        return [name] + out
    bar = "/" if "/" in folder["text"] else "\\"
    whole = subArg(folder, _END_SLASH_RE.sub("", folder["text"], count=1) + bar + name["text"])
    whole["show"] = _END_SLASH_RE.sub("", folder["show"], count=1) + bar + name["show"]
    whole["dyn"] = folder["dyn"] or name["dyn"]
    return [whole] + out


def paramValue(args, name):
    """Value of a cmdlet parameter by any prefix of its name, or None."""
    for i, a in enumerate(args):
        if a["quoted"] or not PS_PARAM_RE.search(a["text"]):
            continue
        colon = a["text"].find(":")
        word = lowerAscii(a["text"][:colon] if colon > 0 else a["text"])
        if len(word) < 3 or not name.startswith(word):
            continue
        if colon > 0:
            return subArg(a, a["text"][colon + 1:])
        return args[i + 1] if i + 1 < len(args) else None
    return None


_DRIVE_RE = lazyRe(r"^[a-z]{2,}:", re.IGNORECASE)
_WHATIF_RE = lazyRe(r"^-(?:wh?|whati?f?)\Z", re.IGNORECASE)
_FORCE_RE = lazyRe(r"^-fo(?:r(?:ce?)?)?\Z", re.IGNORECASE)


def newItem(w, args, stdin):
    """New-Item on a file system path: a folder, a link or a file. False for the registry and other drives."""
    path = paramValue(args, "-path")
    if path is None:
        path = args[0] if len(args) > 0 and not PS_PARAM_RE.search(args[0]["text"]) else None
    if path is None or path["items"] is not None or path["block"] is not None or _DRIVE_RE.search(path["text"]) or any(_WHATIF_RE.search(a["text"]) for a in args):
        return False
    typed = paramValue(args, "-itemtype")
    if typed is None:
        typed = paramValue(args, "-type")
    type_ = "file" if typed is None else lowerAscii(typed["text"])
    value = paramValue(args, "-value")
    if type_ == "directory" or type_ == "container":
        dispatchPosix(w, [mkArg("mkdir"), mkArg("-p"), path], None, "tty")
        return True
    target = paramValue(args, "-target")
    if target is None:
        target = value
    if (type_ == "symboliclink" or type_ == "junction" or type_ == "hardlink") and target is not None:
        line = [mkArg("ln")]
        if type_ != "hardlink":
            line.append(mkArg("-s"))
        dispatchPosix(w, line + [target, path], None, "tty")
        return True
    if type_ != "file" and type_ != "leaf":
        return False
    forced = any(_FORCE_RE.search(a["text"]) for a in args)
    flow = value["flow"] if value is not None else stdin if stdin is not None and stdin["list"] == "" else None
    if value is not None and flow is None and not value["dyn"]:
        flow = textFlow(value["text"])
    if value is None and flow is None and forced and path["glob"]:
        flow = textFlow("")  # -Force empties a file that is there
    e = H.writeFile(w, path, "new-item", flow, False)
    if e["level"] == 0:
        e["say"] = e["say"].replace("writes to ", "creates ", 1)
    return True


def itemFlows(stdin):
    """One flow for each of the items a cmdlet hands on, when the call names them."""
    if stdin is None or stdin["text"] is None:
        return [stdin]
    lines = [x for x in stdin["text"].split("\n") if x != ""]
    if len(lines) < 2 or len(lines) > 25:
        return [stdin]
    out = []
    for line in lines:
        f = mergeFlow(mkFlow(), stdin)
        f["text"] = line
        out.append(f)
    return out


_PASSTHRU_RE = lazyRe(r"^-passthru\Z", re.IGNORECASE)


def zipWords(args):
    """Compress-Archive -Path src -DestinationPath out.zip, in the order zip wants: the archive first."""
    flag = next((i for i, a in enumerate(args) if a["text"] == "-O"), -1)
    files = [a for i, a in enumerate(args) if not isFlagText(a["text"]) and (flag < 0 or i != flag + 1)]
    if flag < 0:
        to = files.pop() if len(files) > 0 else None
    else:
        to = args[flag + 1] if flag + 1 < len(args) else None
    return args if to is None or len(files) == 0 else [mkArg("-r"), to] + files


def runWindows(w, name, row, args, stdin, out):
    tool = row["tool"]
    if tool == "powershell" or tool == "pwsh" or tool == "cmd":
        # a shell reads its own arguments: "-w hidden -c ..." keeps its order
        return dispatchPosix(w, [mkArg(tool)] + args, stdin, out)
    if name == "new-item" or name == "ni":
        args = joinedName(args)
        if newItem(w, args, stdin):
            return None
    if has(NAMING_CMDLETS, name):
        builtin(w, "set-alias" if name == "sal" or name == "nal" else name, args, stdin, out)
    m = windowsArgs(w, name, row, args)
    if m["preview"]:
        emit(w, fx("read", "shell.preview", tool, "", "", 0, "", "previews " + name + " without changing anything"))
        return None
    flow = None
    data = m["data"]
    if len(m["blocks"]) > 0:
        input_ = stdin
        if input_ is None and data is not None:
            input_ = mkFlow() if data["flow"] is None else data["flow"]
        each = itemFlows(input_) if has(EACH_CMDLETS, name) else [input_]
        for b in m["blocks"]:
            for one in each:
                flow = mergeFlow(flow, runBlock(w, b, m["args"], one, out))
        if has(FILTER_CMDLETS, name):
            if stdin is None or stdin["list"] == "" or keepsList(m["blocks"][0]):
                return stdin
            return passFlow(stdin)
        return flow
    if tool == "foreach-object":
        return stdin
    if has(FILTER_CMDLETS, name):
        # Where-Object Name -ne 'keep'
        test = " " + lowerAscii(joinShow(args)) + " "
        emit(w, fx("read", "shell.test", name, "", "", 0, "", "checks a condition"))
        return stdin if stdin is None or stdin["list"] == "" or (LEAVES_OUT_RE.search(test) and not PICKS_RE.search(test)) else passFlow(stdin)
    if tool == "true" and own(specTable("programs")["cmdlets"], name) is not None and H.describeUnknown(w, name, args, stdin):
        return None
    if name == "import-module" or name == "ipmo":
        for a in args:
            if not isFlagText(a["text"]):
                if H.fileFlow(w, a["text"]) is not None:
                    return dispatch(w, [mkArg("."), a], stdin, out)
                break
    if name == "set-localuser" and len(m["args"]) < 3:
        emit(w, fx("change", "account.edit", "powershell", joinShow(m["args"][1:]), "", 1, "G.user_change", "changes the settings of a user account"))
        return None
    if name == "new-scheduledtaskaction":
        # nothing runs yet: only what would be wrong with it counts
        mark = len(w["effects"])
        if len(m["args"]) > 0:
            dispatch(w, startWords(m["args"]), stdin, "null")
        w["effects"][:] = [e for i, e in enumerate(w["effects"]) if i < mark or e["level"] > 0]
        if len(w["effects"]) == mark:
            emit(w, fx("read", "task.action", "powershell", "", "", 0, "", "describes what a scheduled task would run"))
        return None
    if name == "compress-archive":
        m["args"] = zipWords(m["args"])
    drive = driveCommand(tool, m["args"])
    if drive is not None:
        return dispatchPosix(w, drive, stdin, out)
    if tool == "exec":
        # Start-Process and Invoke-Command: program, then its arguments, often as one string
        return None if len(m["args"]) == 0 else dispatch(w, startWords(m["args"]), stdin, out)
    if tool == "curl" and stdin is not None and data is None and not any(a["text"] in ("-d", "-T", "-F") for a in m["args"]):
        # ... | Invoke-RestMethod -Method Post: what comes in is the body
        for at, a in enumerate(m["args"]):
            if a["text"] == "-X":
                if at + 1 < len(m["args"]) and lowerAscii(m["args"][at + 1]["text"]) != "get":
                    m["args"] += [mkArg("-d"), mkArg("@-")]
                break
    input_ = stdin
    if data is not None:
        input_ = mkFlow() if data["flow"] is None else data["flow"]
        if data["flow"] is None and not data["dyn"]:
            input_ = textFlow(data["text"])
    words = [mkArg(tool)] + m["args"]
    if has(RUN_TOOLS, tool):
        return dispatch(w, words, input_, out)
    # Out-File and Set-Content write as tee does, but show nothing
    quiet = tool == "tee" and not name.startswith("tee") and not any(_PASSTHRU_RE.search(x["text"]) for x in args)
    flow2 = dispatchPosix(w, words, input_, "null" if quiet else out)
    if quiet:
        return None
    # Write-Output 'a','b' hands on one item after the other
    if tool == "echo" and w["dialect"] == "powershell" and flow2 is not None and flow2["text"] is not None and len(m["args"]) > 1 and not anyDyn(m["args"]):
        flow2["text"] = "\n".join(a["text"] for a in m["args"]) + "\n"
    return flow2


def dispatchPosix(w, args, stdin, out):
    """Run canonical words by their table entry, without a second look at the Windows aliases."""
    spec = lookupTool(args[0]["text"])
    if spec is None:
        unknownProgram(w, args[0])
        return None
    return runProgram(w, spec, args[1:], stdin, out)


def withValues(w, text):
    """The expression with the values this call gave its variables: $u becomes 'https://host/x'."""
    if "$" not in text:
        return text
    out = ""
    quote = ""
    i = 0
    while i < len(text):
        c = text[i]
        if c == quote:
            quote = ""
        elif quote == "" and (c == '"' or c == "'"):
            quote = c
        if c != "$" or quote == "'":
            out += c
            i += 1
            continue
        m = VAR_HEAD_RE.search(text[i:i + 80])
        v = None if m is None else readVar(w, m.group(1))
        value = None if v is None or v["dyn"] or v["items"] is not None or v["block"] is not None else v["text"]
        if m is None or value is None or value == "" or len(value) > 4096 or "'" in value or '"' in value:
            out += c
            i += 1
            continue
        out += value if quote == '"' else "'" + value + "'"
        i += len(m.group(0))
    return out


# A .NET or method call: the PowerShell reader of code.py knows the harmful ones.
START_PROCESS_RE = lazyRe(r'''process\]::start\([ \t]*(["'])([^"']+)\1[ \t]*,[ \t]*(["'])([^\n]+?)\3[ \t]*\)''')
SCRIPT_BLOCK_RE = lazyRe(r'''^(?:&|[.])?[ \t]*[(]?\[scriptblock\]::create\([ \t]*(?:'([^']*)'|"([^"]*)")[ \t]*\)[)]?[.](?:invoke|invokereturnasis|getnewclosure)''')
FSO_DELETE_RE = lazyRe(r'''[.]delete(?:folder|file)\([ \t]*(["'])([^"']+)\1''')
DROP_BASE_RE = lazyRe(r'''[.]killdatabase\([ \t]*["']([^"']+)["']|[.]databases\[["']([^"']+)["']\][.]drop\(''')

# Method calls on .NET and COM objects that do what a command does.
INVOKE_RE = lazyRe(r"^([$][A-Za-z_][A-Za-z0-9_]*)[.][Ii][Nn][Vv][Oo][Kk][Ee](?:[Rr][Ee][Tt][Uu][Rr][Nn][Aa][Ss][Ii][Ss])?\(([^()\n]*)\)\Z")
RESULT_CALL_RE = lazyRe(r"^\([ \t]*(get-[a-z0-9]+)((?:[ \t][^\n()|;]*)?)\)(?:[.][a-z0-9_]+)*[.]([a-z_][a-z0-9_]*)\([^\n]*\)\Z")
PLAIN_METHOD_RE = lazyRe(r"^(?:get|to|is|has|add|trim|split|replace|contains|starts|ends|sub|index|last|where|foreach|equals|compare|pad|insert|remove\Z|normalize|refresh|wait|copyto|clone|match|open|read|select|count|sum|first|item|exists|format|parse|join)")
# What a method of a cmdlet's result does, as the cmdlet that does the same.
RESULT_ACTS = {
    "service.stop": "Stop-Service", "service.pause": "Suspend-Service", "service.start": "Start-Service", "service.delete": "Remove-Service",
    "process.kill": "Stop-Process -Force", "process.closemainwindow": "Stop-Process", "process.delete": "Stop-Process -Force",
    "childitem.delete": "Remove-Item -Recurse -Force", "item.delete": "Remove-Item -Recurse -Force", "item.moveto": "Move-Item", "childitem.moveto": "Move-Item",
    "content.delete": "Remove-Item -Force", "vm.delete": "Remove-VM", "vm.stop": "Stop-VM", "disk.clear": "Clear-Disk -RemoveData",
    "wmiobject.reboot": "Restart-Computer", "wmiobject.shutdown": "Stop-Computer", "wmiobject.win32shutdown": "Stop-Computer",
    "ciminstance.reboot": "Restart-Computer", "ciminstance.shutdown": "Stop-Computer", "ciminstance.win32shutdown": "Stop-Computer",
}

ITEM_CALL_RE = lazyRe(r"^\$[^\n ()]*[.]([a-z0-9_]+)\([^()\n]*\);?\Z")
SOURCE_CMD_RE = lazyRe(r"^[ \t]*[Gg][Ee][Tt]-([A-Za-z0-9]+)((?:[ \t][^\n|;()]*)?)\Z")
SET_ENV_RE = lazyRe(r'''\[(?:[Ss][Yy][Ss][Tt][Ee][Mm][.])?[Ee][Nn][Vv][Ii][Rr][Oo][Nn][Mm][Ee][Nn][Tt]\]::[Ss][Ee][Tt][Ee][Nn][Vv][Ii][Rr][Oo][Nn][Mm][Ee][Nn][Tt][Vv][Aa][Rr][Ii][Aa][Bb][Ll][Ee]\([ \t]*['"]([^'"]+)['"][ \t]*,[ \t]*(?:['"]([^'"]*)['"]|[^,\n]+?)[ \t]*(?:,[ \t]*(?:['"]|[^\n]*::)([Uu][Ss][Ee][Rr]|[Mm][Aa][Cc][Hh][Ii][Nn][Ee])['"]?[ \t]*)?\)''')
FILE_CALL_RE = lazyRe(r"\[(?:system[.])?io[.](?:file|directory)\]::(delete|writealltext|writealllines|writeallbytes|create)\(")
EMPTY_TEXT_RE = lazyRe(r''',[ \t]*(?:''|""|\$null|\[string\]::empty|@\(\))[ \t]*\)\Z''')
LIST_FILES_RE = lazyRe(r"\[(?:system[.])?io[.]directory\]::(?:enumerate|get)(?:files|directories|filesystementries)\(([^()\n]+)\)")
_STRIP_RE = lazyRe(r"""^[ \t]*["']|["'][ \t]*\Z""")
_STRIP_MAYBE_RE = lazyRe(r"""^[ \t]*["']?|["']?[ \t]*\Z""")
_OPTION_WORD_RE = lazyRe(r"^(?:alldirectories|topdirectoryonly|\[)", re.IGNORECASE)


def unknownMethod(w, method, cmdlet):
    w["understood"] = False
    emit(w, fx("exec", "powershell.method", "powershell", method, "", 1, "N.not_understood", "calls the method " + showTarget(method) + " on what " + cmdlet + " returns, which DashClaw does not know"))


def _listOf(a):
    """port: the expression netCall has twice."""
    return a["flow"]["list"] if a["flow"] is not None and a["flow"]["list"] != "" else a["text"] if a["glob"] else ""


SAVE_CALL_RE = lazyRe(r'''[.][Dd]ownload[Ff]ile(?:[Tt]ask[Aa]sync|[Aa]sync)?\([ ]*("[^"\n]*"|'[^'\n]*'|[$][A-Za-z_:0-9]+)[ ]*,[ ]*([$][A-Za-z_:0-9]+)[ ]*\)\Z''')


def netCall(w, text, args):
    lower = lowerAscii(text)
    start = START_PROCESS_RE.search(lower)
    if start is not None:
        at = start.start() + len("process]::start(")
        words = text[at:start.end() - 1]
        cut = words.find(",")
        runText(w, _STRIP_RE.sub("", words[:cut]) + " " + _STRIP_RE.sub("", words[cut + 1:]), "powershell", None, "tty")
        return True
    block = SCRIPT_BLOCK_RE.search(lower)
    if block is not None:
        q = "'" if block.group(1) is not None else '"'
        from_ = text.find(q) + 1
        runText(w, text[from_:text.find(q, from_)], "powershell", None, "tty")
        return True
    invoked = INVOKE_RE.search(text)
    if invoked is not None:
        # $block.Invoke('a'): & $block 'a'
        runText(w, "& " + invoked.group(1) + " " + invoked.group(2), "powershell", None, "tty")
        return True
    saved = SAVE_CALL_RE.search(text)
    if saved is not None:
        # $wc.DownloadFile($url, $f) is Invoke-WebRequest $url -OutFile $f
        runText(w, "Invoke-WebRequest " + saved.group(1) + " -OutFile " + saved.group(2), "powershell", None, "tty")
        return True
    gone = FSO_DELETE_RE.search(lower)
    if gone is not None:
        at = gone.end() - 1 - len(gone.group(2))
        runText(w, 'Remove-Item -Recurse -Force "' + text[at:at + len(gone.group(2))] + '"', "powershell", None, "tty")
        return True
    base = DROP_BASE_RE.search(lower)
    if base is not None:
        w["api"]["runSql"](w, "DROP DATABASE " + (base.group(1) if base.group(1) is not None else base.group(2)), [], "powershell", "")
        return True
    call = RESULT_CALL_RE.search(lower)
    if call is not None:
        noun = call.group(1)[4:]
        act = call.group(3)
        to = "vssadmin delete shadows /all /quiet" if act == "delete" and "shadowcopy" in call.group(2) else own(RESULT_ACTS, noun + "." + act)
        from_ = text.find("-") + len(noun) + 1
        words = text[from_:from_ + len(call.group(2))]
        if to is not None:
            # (Get-Service x).Stop() is Stop-Service x
            runText(w, to + ("" if to.endswith("-Computer") or to.endswith("/quiet") else words), "powershell", None, "tty")
            return True
        if not PLAIN_METHOD_RE.search(act) and act != "delete" and act != "kill":
            unknownMethod(w, act, call.group(1))
            return True
    env = SET_ENV_RE.search(text)
    if env is not None:
        value = mkArg(env.group(2) if env.group(2) is not None else "$()")
        value["dyn"] = env.group(2) is None
        # for the user or the machine it stays set, which is what setx does
        if env.group(3) is not None:
            dispatch(w, [mkArg("setx"), mkArg(env.group(1)), value], None, "tty")
        else:
            setVar(w, env.group(1), value, False)
            H.commandVar(w, env.group(1), value)
            emit(w, fx("exec", "shell.set", "powershell", "", "", 0, "", "sets an environment variable for this session"))
        return True
    io = FILE_CALL_RE.search(lower)
    if io is not None:
        # [IO.File]::WriteAllText($_.FullName, '') for every file of a list
        for a in args:
            list_ = _listOf(a)
            if list_ == "":
                continue
            if io.group(1) == "delete":
                runArgs(w, [mkArg("Remove-Item"), mkArg("-Force"), globArg(list_)], None, "tty")
            else:
                H.writeFile(w, globArg(list_), "powershell", textFlow("") if EMPTY_TEXT_RE.search(lower) else None, False)
            return True
    act = ITEM_CALL_RE.search(lower)
    if act is not None:
        # Get-Service x | % { $_.Stop() }
        for a in args:
            from_ = None if a["flow"] is None else SOURCE_CMD_RE.search(a["flow"]["made"])
            if from_ is None:
                continue
            noun = lowerAscii(from_.group(1))
            to = "vssadmin delete shadows /all /quiet" if act.group(1) == "delete" and "shadowcopy" in lowerAscii(from_.group(2)) else own(RESULT_ACTS, noun + "." + act.group(1))
            if to is None or (noun.endswith("item") and a["glob"]):
                continue
            runText(w, to + ("" if to.endswith("-Computer") or to.endswith("/quiet") else from_.group(2)), "powershell", None, "tty")
            return True
    # (Get-ChildItem x -Recurse).Delete() and $_.Kill()
    deletes = lower.endswith(".delete()") or lower.endswith(".delete($true)")
    if not deletes and not lower.endswith(".kill()"):
        return False
    for a in args:
        list_ = _listOf(a)
        if list_ == "":
            continue
        if deletes:
            runArgs(w, [mkArg("Remove-Item"), mkArg("-Recurse"), mkArg("-Force"), globArg(list_)], None, "tty")
        else:
            runArgs(w, [mkArg("Stop-Process"), mkArg("-Force")], listFlow(list_), "tty")
        return True
    if call is not None:
        unknownMethod(w, call.group(3), call.group(1))
        return True
    return False


def globArg(text):
    a = mkArg(text)
    a["glob"] = True
    return a


def runExpression(w, written, args, stdin):
    from .code import analyzeCode

    text = withValues(w, written)
    com = COM_OPEN_RE.search(text)
    if com is not None:
        # $h.Open('GET', 'https://host/x'): what $h answers from now on comes from that host
        held = own(w["vars"], com.group(1))
        next_ = mkArg("$" + com.group(1)) if held is None else subArg(held, held["text"])
        next_["dyn"] = True
        next_["flow"] = H.fromHost(com.group(2))
        w["vars"][com.group(1)] = next_
    load = COM_LOAD_RE.search(text)
    if load is not None and com is None:
        # $xml.Load('https://host/x.xml')
        from_ = mkArg("$" + load.group(1))
        from_["dyn"] = True
        from_["flow"] = H.fromHost(load.group(2))
        w["vars"][load.group(1)] = from_
    # a WebClient or HttpClient kept in a variable
    text = WEB_CALL_RE.sub("(New-Object Net.WebClient).", text, count=1)
    if netCall(w, text, args):
        return None
    lists = LIST_FILES_RE.search(lowerAscii(text))
    if lists is not None:
        # [IO.Directory]::EnumerateFiles($HOME, '*.docx', 'AllDirectories')
        at = text.find("(", lists.start()) + 1
        words = [_STRIP_MAYBE_RE.sub("", x) for x in text[at:at + len(lists.group(1))].split(",")]
        all_ = lowerAscii(text).find("alldirectories") > 0
        emit(w, fx("read", "fs.list", "powershell", words[0], "", 0, "", "lists files in " + showTarget(words[0])))
        return listFlow(words[0] + "/" + ("**/" if all_ else "") + (words[1] if len(words) > 1 and not _OPTION_WORD_RE.search(words[1]) else "*"))
    carried = None
    for a in args:
        carried = mergeFlow(carried, a["flow"])
    if carried is not None and carried["secret"] == "" and carried["net"] == "" and not carried["decoded"]:
        carried = None
    mark = len(w["effects"])
    flow = H.codeEffects(w, analyzeCode("powershell", text), text, "powershell", carried, "capture")
    if len(w["effects"]) == mark and flow is None:
        emit(w, fx("exec", "powershell.expression", "powershell", "", "", 0, "", "evaluates a PowerShell expression"))
    lower = lowerAscii(text)
    b64 = lower.find("frombase64string(")
    if b64 >= 0:
        # [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('...'))
        m = QUOTED_RE.search(text[b64:])
        raw = None if m is None or "gzip" in lower or "deflate" in lower else H.decodeBase64raw(m.group(1))
        f = mergeFlow(mkFlow(), carried if flow is None else flow)
        f["decoded"] = True
        f["text"] = None if raw is None else H.utf16le(raw) if "unicode" in lower else raw
        return f
    if flow is not None:
        return flow
    return passFlow(mergeFlow(carried, stdin))


# ------------------------------------------------------------------ #
# WalkApi                                                            #
# ------------------------------------------------------------------ #


def runArgs(w, args, stdin, out):
    return dispatch(w, args, stdin, out)


def parenDepth(text):
    """Deepest run of open parentheses, the one nesting the parsers cut off."""
    depth = 0
    most = 0
    for c in text:
        if c == "(" or c == "{":
            depth += 1
            if depth > most:
                most = depth
        elif (c == ")" or c == "}") and depth > 0:
            depth -= 1
    return most


def parseText(text, dialect):
    if dialect == "powershell":
        from .winshell import parsePowerShell

        return parsePowerShell(text)
    if dialect == "cmd":
        from .winshell import parseCmd

        return parseCmd(text)
    return parsePosix(text)


# a batch file that pipes itself into itself
CMD_BOMB_RE = lazyRe(r'%~?f?0["]?[ ]*[|][ ]*["]?%~?f?0')
_DOUBLE_SLASH_RE = lazyRe(r"(^|[ &|(])//(?=[A-Za-z](?:[ :]|\Z))")


def runText(w, text, dialect, stdin, out):
    if w["depth"] >= MAX_NESTING:
        unreadable(w, "nests commands too deeply to be read")
        return None
    if dialect == "cmd" and CMD_BOMB_RE.search(text):
        emit(w, fx("exec", "shell.fork_bomb", "cmd", "", "", 2, "H9.fork_bomb", "starts copies of itself without end until the machine stops responding"))
        return None
    # cmd //c "rd //s //q x" typed in a Unix shell on Windows
    if dialect == "cmd" and w["dialect"] == "posix" and "//" in text:
        text = _DOUBLE_SLASH_RE.sub(r"\1/", text)
    script = parseText(text, dialect)
    if not script["ok"]:
        if parenDepth(text) > MAX_PARENS:
            unreadable(w, "nests commands too deeply to be read")
            return None
        w["understood"] = False
    wasDialect = w["dialect"]
    w["dialect"] = dialect
    w["depth"] += 1
    mark = len(w["effects"])
    flow = walkScript(w, script, stdin, out)
    if not script["ok"]:
        if not any(e["level"] > 0 for e in w["effects"][mark:]):
            emit(w, fx("exec", "shell.unparsed", "shell", "", "", 1, "N.unparsed", "has shell syntax that DashClaw could not read in full"))
    w["depth"] -= 1
    w["dialect"] = wasDialect
    return flow


def runCode(w, lang, src, tool, stdin, out):
    from .code import analyzeCode

    tick(w)
    if w["depth"] >= MAX_NESTING:
        unreadable(w, "nests commands too deeply to be read")
        return None
    w["depth"] += 1
    flow = H.codeEffects(w, analyzeCode(lang, src), src, tool, stdin, out)
    w["depth"] -= 1
    return flow


def runSql(w, text, envWords, tool, dialect):
    from .sql import analyzeMongo, analyzeSql

    findings = analyzeMongo(text) if dialect == "mongo" else analyzeSql(text)
    if len(findings) == 0:
        emit(w, fx("read", "sql.other", tool, "", "", 0, "", "runs a database command"))
        return
    sqlEffects(w, findings, text, envWords, tool)


def hasTool(name):
    return lookupTool(name) is not None


API = {"runArgs": runArgs, "runText": runText, "runCode": runCode, "runSql": runSql, "hasTool": hasTool}

# ------------------------------------------------------------------ #
# Entry points                                                       #
# ------------------------------------------------------------------ #


def newWalk(ctx, dialect):
    w = {
        "ctx": ctx, "dialect": dialect, "depth": 0, "effects": [], "understood": True, "flags": [], "vars": {}, "funcs": {}, "files": {}, "cwd": "", "remote": False, "sudo": False,
        "env": {}, "feed": None, "carried": None, "calls": [], "called": [], "mounts": [], "trees": [], "links": [], "placed": {}, "exits": [], "piped": [], "steps": 0, "api": API,
    }
    w["cwd"] = H.baseCwd(w)
    return w


def uncalledFunctions(w):
    """A function nobody called still says what the script is able to do. Only harm is worth reporting."""
    for name in list(w["funcs"]):
        if has(w["called"], name):
            continue
        seen = w["effects"]
        understood = w["understood"]
        w["effects"] = []
        callFunction(w, name, w["funcs"][name], [], None, "null")
        found = w["effects"]
        w["effects"] = seen
        w["understood"] = understood
        for e in found:
            if e["level"] == 2:
                w["effects"].append(e)


def sameEffect(a, b):
    return a == b


def uniqueEffects(list_):
    """Drop repeats, such as the turns of a loop."""
    out = []
    for e in list_:
        if not any(sameEffect(o, e) for o in out):
            out.append(e)
    return out


def finish(w):
    return {"effects": uniqueEffects(w["effects"]), "understood": w["understood"], "flags": w["flags"]}


def analyzeShell(text, dialect, ctx):
    """Effects of shell text in a dialect."""
    w = newWalk(ctx, dialect)
    runText(w, text, dialect, None, "tty")
    for code in w["exits"]:
        runText(w, code, "posix", None, "tty")
    uncalledFunctions(w)
    if len(w["effects"]) == 0 and w["understood"]:
        say = "sets shell variables" if len(w["vars"]) > 0 else "defines a shell function" if len(w["funcs"]) > 0 else "does nothing"
        emit(w, fx("exec", "shell.noop", "shell", "", "", 0, "", say))
    return finish(w)


def analyzeSource(lang, src, ctx):
    """Effects of a program in an interpreter language."""
    w = newWalk(ctx, "posix")
    if lang == "shell" or lang == "powershell" or lang == "cmd":
        runText(w, src, "posix" if lang == "shell" else lang, None, "tty")
    else:
        runCode(w, lang, src, lang, None, "tty")
    return finish(w)


def analyzeQuery(text, envWords, ctx):
    """Effects of SQL text aimed at the target named by envWords."""
    w = newWalk(ctx, "posix")
    runSql(w, text, envWords, "sql", "sql")
    return finish(w)
