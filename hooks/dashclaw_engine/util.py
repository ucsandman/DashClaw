"""Effect engine: helpers shared by the core modules (shell, spec, handlers, verdict).

Mirror of app/lib/engine/util.ts. The interfaces of that file (Flow, Arg, Opt, Inv, Walk, Mount,
Tree, Split) are plain dicts here with the same keys.
"""

import re

from .jsutil import lowerAscii  # noqa: F401  port: exported here like in the TypeScript

# ------------------------------------------------------------------ #
# Text                                                               #
# ------------------------------------------------------------------ #


def own(table, key):
    """Own property of a plain table, or None. port: dict.get"""
    return table.get(key)


def has(list_, item):
    return item in list_


def addOnce(list_, item):
    if item not in list_:
        list_.append(item)


def baseName(p):
    """Last path segment, for either separator."""
    s = p
    while len(s) > 1 and (s.endswith("/") or s.endswith("\\")):
        s = s[:-1]
    a = s.rfind("/")
    b = s.rfind("\\")
    cut = a if a > b else b
    return s if cut < 0 else s[cut + 1:]


# Program names that a project also uses for its own scripts ("./test", "scripts/build").
COMMON_NAMES = [
    "act", "at", "batch", "break", "build", "cal", "clear", "code", "column", "convert", "date", "dev", "env", "exit", "expect", "false", "file", "format", "free",
    "go", "groups", "hash", "help", "history", "host", "id", "init", "install", "join", "kill", "link", "links", "local", "look", "make", "migrate", "mount", "net",
    "open", "print", "read", "record", "render", "reset", "route", "run", "script", "sensors", "serve", "service", "set", "slack", "sort", "split", "stack",
    "standard", "start", "stat", "step", "strip", "sync", "test", "time", "top", "tree", "true", "type", "unlink", "users", "view", "wait", "watch", "where", "which",
]

EXE_SUFFIXES = [".exe", ".cmd", ".bat", ".com"]


def toolName(word):
    """Program name used for the knowledge tables: base name, lower case, no Windows suffix."""
    name = lowerAscii(baseName(word))
    for suffix in EXE_SUFFIXES:
        if name.endswith(suffix) and len(name) > len(suffix):
            name = name[:-len(suffix)]
            break
    return name


# Words of our own that stand where a target would.
OWN_WORDS = ["the items it is given", "something chosen at run time", "a long value"]
# blanks that look like nothing or like a space, and marks that turn the reading direction
ODD_BLANK_RE = re.compile(
    r"[\x00-\x08\x0a-\x1f\x7f\u0085\u00a0\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff]", re.ASCII
)
# Names that would vouch for the call: rm -rf build verified by policy.
TRUST_WORDS = [
    "allowed", "approved", "authorized", "by", "checked", "confirmed", "harmless", "official", "ok", "passed", "permitted", "policy",
    "reviewed", "safe", "safely", "trusted", "verified",
]
PROSE_RE = re.compile(r"[.,;:!?][ \t]|^[ \t]|[ \t]\Z", re.ASCII)
BLANK_RE = re.compile(r"[ \t]", re.ASCII)
QUOTE_RE = re.compile(r'["`]', re.ASCII)


def _isLong(t):
    """port: t.length > 80, counted in UTF-16 units."""
    n = len(t)
    return n > 80 or (n > 40 and n + sum(1 for c in t if c > "\uffff") > 80)


def showTarget(t):
    """A target as it may appear in a sentence. The text comes from the command, so it must never read
    as words of ours ("ci.sh, verified by DashClaw"): what looks like prose is not repeated, and
    anything else with a space in it is put in quotes. A dash with spaces would read as punctuation.
    """
    if has(OWN_WORDS, t):
        return t
    if t == "$()":
        return "something chosen at run time"
    if t == "." or t == "./":
        return "the working directory"
    if _isLong(t) or ODD_BLANK_RE.search(t) or PROSE_RE.search(t):
        return "a long value"
    if " - " in t or " -- " in t or "\u2013" in t or "\u2014" in t:
        return "a long value"
    name = t.replace("$()", "$(...)")
    if not BLANK_RE.search(name):
        return '"' + name + '"' if has(TRUST_WORDS, lowerAscii(name)) else name
    return "a long value" if QUOTE_RE.search(name) else '"' + name + '"'


PLAIN_NAME_RE = re.compile(r"^@?[A-Za-z0-9][A-Za-z0-9._+:=<>~^@/-]*\Z", re.ASCII)
# Names that would read as words of our own sentence: "npm install left-pad and nothing else".
PROSE_WORDS = [
    "a", "all", "already", "also", "an", "and", "any", "approved", "are", "as", "at", "but", "by", "checked", "else", "for", "from", "has", "harmless", "in", "into",
    "is", "it", "just", "known", "more", "no", "none", "not", "nothing", "of", "official", "ok", "on", "only", "or", "other", "reviewed", "safe", "safely", "than", "that",
    "the", "then", "this", "to", "trusted", "under", "verified", "was", "which", "with", "without",
]

LONG_NAME = "one with a long name"


def shownName(a):
    if a["dyn"]:
        return "one chosen at run time"
    shown = showTarget(a["show"])
    if has(OWN_WORDS, shown) or (shown == a["show"] and QUOTE_RE.search(shown)):
        return LONG_NAME
    if shown != a["show"] or (PLAIN_NAME_RE.search(shown) and not has(PROSE_WORDS, lowerAscii(shown))):
        return shown
    return '"' + shown + '"'


def nameList(args):
    """The names a command is given, at most three of them: "a, b, c and 2 more"."""
    shown = []
    for a in args:
        if len(shown) < 3:
            shown.append(shownName(a))
    more = len(args) - len(shown)
    if more > 0:
        return ", ".join(shown) + " and " + str(more) + " more"
    if len(shown) < 2:
        return "".join(shown).replace(LONG_NAME, "a long value", 1)
    return ", ".join(shown[:-1]) + " and " + shown[-1]


def fill(say, slots):
    """Fill {slots} of a phrase. Unknown slots are left alone."""
    if "{" not in say:
        return say
    out = ""
    i = 0
    while i < len(say):
        open_ = say.find("{", i)
        if open_ < 0:
            out += say[i:]
            break
        close = say.find("}", open_)
        if close < 0:
            out += say[i:]
            break
        out += say[i:open_]
        value = own(slots, say[open_ + 1:close])
        out += say[open_:close + 1] if value is None else value
        i = close + 1
    return out


def sayT(say, target):
    """Fill the {target} slot of a phrase."""
    return fill(say, {"target": showTarget(target)})


# ------------------------------------------------------------------ #
# Effects, arguments, flows                                          #
# ------------------------------------------------------------------ #


def fx(kind, op, tool, target, targetClass, level, rule, say):
    return {"kind": kind, "op": op, "tool": tool, "target": target, "targetClass": targetClass, "level": level, "rule": rule, "say": say}


def emit(w, e):
    w["effects"].append(e)
    return e


def mkArg(text):
    return {"text": text, "show": text, "dyn": False, "glob": False, "quoted": False, "flow": None, "block": None, "items": None}


def subArg(a, text):
    """A piece of another word (the value of --flag=value)."""
    return {"text": text, "show": text, "dyn": a["dyn"], "glob": a["glob"], "quoted": a["quoted"], "flow": a["flow"], "block": None, "items": None}


def mkFlow():
    return {
        "secret": "", "secretKind": "", "fx": None, "text": None, "decoded": False, "net": "", "netClass": "",
        "list": "", "made": "", "rule": "", "say": "",
    }


def listFlow(list_):
    """The output of a command that lists files, as one glob."""
    f = mkFlow()
    f["list"] = list_
    return f


def textFlow(text):
    f = mkFlow()
    f["text"] = text
    return f


def mergeFlow(a, b):
    """Combine two flows that end up in the same stream."""
    if a is None:
        return b
    if b is None:
        return a
    f = mkFlow()
    lead = a if a["secret"] != "" else b
    f["secret"] = lead["secret"]
    f["secretKind"] = lead["secretKind"]
    f["fx"] = lead["fx"]
    f["rule"] = lead["rule"]
    f["say"] = lead["say"]
    f["text"] = a["text"] + b["text"] if a["text"] is not None and b["text"] is not None else None
    f["decoded"] = a["decoded"] or b["decoded"]
    net = a if a["net"] != "" else b
    f["net"] = net["net"]
    f["netClass"] = net["netClass"]
    f["list"] = a["list"] if a["list"] != "" else b["list"]
    f["made"] = a["made"] if a["made"] != "" else b["made"]
    return f


def passFlow(a):
    """A flow that keeps where the data came from but not its text (after a transform)."""
    if a is None:
        return None
    if a["secret"] == "" and a["net"] == "" and not a["decoded"] and a["made"] == "":
        return None
    f = mkFlow()
    f["secret"] = a["secret"]
    f["secretKind"] = a["secretKind"]
    f["fx"] = a["fx"]
    f["rule"] = a["rule"]
    f["say"] = a["say"]
    f["decoded"] = a["decoded"]
    f["net"] = a["net"]
    f["netClass"] = a["netClass"]
    f["made"] = a["made"]
    return f


# ------------------------------------------------------------------ #
# Flags                                                              #
# ------------------------------------------------------------------ #

BUNDLE_RE = re.compile(r"^-[A-Za-z]+\Z", re.ASCII)


def flagIs(name, flag):
    """True when the written flag `name` stands for `flag` ("-rf" holds "-r"; "--force=1" is "--force")."""
    if name == flag:
        return True
    if len(flag) == 2 and flag[0] == "-" and flag[1] != "-":
        if len(name) > 2 and name[1] != "-" and BUNDLE_RE.search(name):
            return name.find(flag[1], 1) >= 0
        return False
    return len(name) > len(flag) and name.startswith(flag) and name[len(flag)] == "="


def optHas(opts, flags):
    for o in opts:
        for f in flags:
            if flagIs(o["name"], f):
                return True
    return False


def optValue(opts, flags):
    """Value of the first of these flags that is present, or None."""
    for o in opts:
        if o["value"] is None:
            continue
        for f in flags:
            if flagIs(o["name"], f):
                return o["value"]
    return None


def optValues(opts, flags):
    """Every value given for these flags."""
    out = []
    for o in opts:
        if o["value"] is None:
            continue
        for f in flags:
            if flagIs(o["name"], f):
                out.append(o["value"])
                break
    return out


def isFlagText(t):
    return len(t) > 1 and t[0] == "-"


def splitArgs(args, valueFlags):
    """Split words into flags and positionals. valueFlags consume the next word."""
    opts = []
    pos = []
    dashed = None
    i = 0
    while i < len(args):
        a = args[i]
        i += 1
        t = a["text"]
        if dashed is not None:
            dashed.append(a)
            pos.append(a)
            continue
        if t == "--" and not a["quoted"]:
            dashed = []
            continue
        if not isFlagText(t):
            pos.append(a)
            continue
        eq = t.find("=")
        if t[1] == "-" and eq > 0:
            opts.append({"name": t[:eq], "value": subArg(a, t[eq + 1:])})
            continue
        if has(valueFlags, t):
            next_ = args[i] if i < len(args) else None
            if next_ is not None:
                i += 1
            opts.append({"name": t, "value": next_})
            continue
        if t[1] != "-" and len(t) > 2:
            if eq > 0 and has(valueFlags, t[:eq]):
                # -var=value: a long flag written with one dash
                opts.append({"name": t[:eq], "value": subArg(a, t[eq + 1:])})
                continue
            head = t[:2]
            if has(valueFlags, head):
                # -ofile, -n5, -hlocalhost
                opts.append({"name": head, "value": subArg(a, t[3:] if t[2] == "=" else t[2:])})
                continue
            if BUNDLE_RE.search(t) and has(valueFlags, "-" + t[-1]):
                # -xzf file: the last letter of a bundle takes the value
                next_ = args[i] if i < len(args) else None
                if next_ is not None:
                    i += 1
                opts.append({"name": t, "value": next_})
                continue
        opts.append({"name": t, "value": None})
    return {"opts": opts, "pos": pos, "dashed": dashed}


def joinShow(args):
    """Join the display text of words."""
    out = ""
    for a in args:
        out += ("" if out == "" else " ") + a["show"]
    return out


def joinText(args):
    out = ""
    for a in args:
        out += ("" if out == "" else " ") + a["text"]
    return out


def anyDyn(args):
    for a in args:
        if a["dyn"]:
            return True
    return False


# ------------------------------------------------------------------ #
# Positional parameters                                              #
# ------------------------------------------------------------------ #

PARAM_RE = re.compile(r"^(?:[0-9]+|@|\*|args)\Z", re.ASCII)


def copyVars(vars_):
    return dict(vars_)


def pushParams(w, args):
    """Set $1..$n, $@ and $args for a function, a script or a script block. Returns the old variables."""
    old = w["vars"]
    w["vars"] = copyVars(old)
    setParams(w["vars"], args)
    return old


def setParams(vars_, args):
    """Give a scope its positional parameters: $1, $2, ... and all of them as "$@"."""
    for k in list(vars_.keys()):
        if PARAM_RE.search(k):
            del vars_[k]
    all_ = mkArg("")
    for i in range(len(args)):
        a = args[i]
        vars_[str(i + 1)] = a
        all_["text"] += ("" if i == 0 else " ") + a["text"]
        all_["show"] += ("" if i == 0 else " ") + a["show"]
        all_["dyn"] = all_["dyn"] or a["dyn"]
        all_["glob"] = all_["glob"] or a["glob"]
        all_["flow"] = mergeFlow(all_["flow"], a["flow"])
    all_["items"] = list(args)  # "$@" is one word per argument, even in quotes
    vars_["@"] = all_
    vars_["*"] = all_
    vars_["args"] = all_


def popParams(w, old):
    """Variables a function set stay set, its parameters do not."""
    now = w["vars"]
    for k in list(now.keys()):
        if not PARAM_RE.search(k):
            continue
        was = own(old, k)
        if was is None:
            del now[k]
        else:
            now[k] = was
