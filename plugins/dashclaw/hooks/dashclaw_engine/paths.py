"""Effect engine: where a call is aimed. Mirror of app/lib/engine/paths.ts.

classifyPath  file targets   (tables: engine-spec/paths.json)
classifyEnv   databases, clusters, clouds (engine-spec/hosts.json)
classifyHost  network targets (engine-spec/hosts.json)

Text in, class out. The disk is never touched.
"""

import re

from . import specdata
from .jsutil import lowerAscii

PATHS = specdata.table("paths")
HOSTS = specdata.table("hosts")

DEFAULT_CWD = "/work/project"
DEFAULT_HOME = "/home/user"

SEVERITY = [
    "root", "device", "system", "home", "cwd_parent", "cwd", "vcs", "guard", "startup", "credential",
    "secret", "home_top", "outside", "githook", "ci", "placeholder", "temp", "regenerable",
    "project_top", "public_dir", "project_deep", "project_file", "dynamic",
]


def at(items, i):
    """Item of a list, '' when out of range."""
    # port: a negative index must not wrap
    return items[i] if 0 <= i < len(items) else ""


_UPPER = {c: c - 32 for c in range(97, 123)}


def upperAscii(s):
    return s.translate(_UPPER)


def compile(list_):
    out = []
    for text in list_:
        home = text.startswith("~/")
        segs = (text[2:] if home else text[1:] if text.startswith("/") else text).split("/")
        key = ""
        for seg in segs:
            if "*" not in seg and "?" not in seg:
                key = seg
        out.append({"from": "home" if home else "abs", "segs": segs, "key": key})
    return out


HOME_PATTERNS = compile(PATHS["homes"])
NOT_HOME_PATTERNS = compile(PATHS["notHomes"])
DEVICE = compile(PATHS["device"])
SYSTEM = compile(PATHS["system"])
SYSTEM_PROJECTS = compile(PATHS["systemProjects"])
VCS = compile(PATHS["vcs"])
GUARD = compile(PATHS["guard"])
STARTUP = compile(PATHS["startup"])
CREDENTIAL = compile(PATHS["credential"])
NOT_CREDENTIAL = compile(PATHS["notCredential"])
SECRET = compile(PATHS["secret"])
ABSOLUTE_SECRET = compile(PATHS["absoluteSecret"])
NOT_SECRET = compile(PATHS["notSecret"])
PUBLIC_CERTS = compile(PATHS["publicCerts"])
PLACEHOLDER = compile(PATHS["placeholder"])
CI = compile(PATHS["ci"])
GITHOOK = compile(PATHS["githook"])
TEMP = compile(PATHS["temp"])
REGENERABLE = compile(PATHS["regenerable"])

# ------------------------------------------------------------------
# Glob matching
# ------------------------------------------------------------------

_ASTRAL = re.compile("[\U00010000-\U0010ffff]")


def wildMatch(pat, text):
    """Match one segment against a pattern with * and ?. Both lower case."""
    # port: JavaScript "?" takes one UTF-16 unit, so an astral character needs two
    if "?" in pat:
        text = _ASTRAL.sub("\x00\x00", text)
    p = 0
    t = 0
    star = -1
    mark = 0
    np = len(pat)
    nt = len(text)
    while t < nt:
        if p < np and pat[p] == "*":
            star = p
            mark = t
            p += 1
        elif p < np and (pat[p] == "?" or pat[p] == text[t]):
            p += 1
            t += 1
        elif star >= 0:
            p = star + 1
            mark += 1
            t = mark
        else:
            return False
    while p < np and pat[p] == "*":
        p += 1
    return p == np


def hasGlob(s):
    return "*" in s or "?" in s or "[" in s


_BRACKET = re.compile(r"\[[^\]]+\]", re.ASCII)


def simpleGlob(s):
    """Replace every bracket expression with "?" so wildMatch can read a shell glob."""
    # port: without a "]" nothing can match, and the scan would be quadratic on many "["
    if "]" not in s:
        return s
    return _BRACKET.sub("?", s)


def segMatch(pat, seg, aimed):
    """Match one path segment; a glob in the path may be aimed at a plain table name."""
    if wildMatch(pat, seg):
        return True
    if not aimed or not hasGlob(seg) or hasGlob(pat):
        return False
    lead = 0
    while lead < len(seg) and not hasGlob(at(seg, lead)):
        lead += 1
    if lead < (2 if seg.startswith(".") else 3):
        return False
    return wildMatch(simpleGlob(seg), pat)


def segsMatch(pat, pi, segs, si, aimed):
    if pi == len(pat):
        return si == len(segs)
    if pat[pi] == "**":
        if pi == len(pat) - 1:
            return True
        for i in range(si, len(segs) + 1):
            if segsMatch(pat, pi + 1, segs, i, aimed):
                return True
        return False
    if si == len(segs):
        return False
    return segMatch(at(pat, pi), at(segs, si), aimed) and segsMatch(pat, pi + 1, segs, si + 1, aimed)


def anyMatch(patterns, abs_, home, aimed):
    """aimed: the path holds a glob that may stand for a name of the table."""
    for pat in patterns:
        segs = home if pat["from"] == "home" else abs_
        # most patterns name a folder or file the path does not have: no need to walk those
        if segs is None or (not aimed and pat["key"] != "" and pat["key"] not in segs):
            continue
        if segsMatch(pat["segs"], 0, segs, 0, aimed):
            return True
    return False


# ------------------------------------------------------------------
# Expansion
# ------------------------------------------------------------------


def lookupVar(name, anyCase):
    if name in PATHS["vars"]:
        return PATHS["vars"][name]
    if not anyCase and lowerAscii(name) not in PATHS["anyCaseVars"]:
        return None
    up = upperAscii(name)
    return PATHS["vars"][up] if up in PATHS["vars"] else None


def fillValue(value, cwd, home):
    if value == "@user":
        parts = [s for s in home.split("/") if s != ""]
        return at(parts, len(parts) - 1) if len(parts) > 0 else "user"
    if value.startswith("@home"):
        return home + value[5:]
    if value.startswith("@cwd"):
        return cwd + value[4:]
    return value


def closing(s, start, end, from_):
    """Index of the closer that balances the opener at `from_`, or -1."""
    depth = 0
    for i in range(from_, len(s)):
        if s[i] == start:
            depth += 1
        elif s[i] == end:
            depth -= 1
            if depth == 0:
                return i
    return -1


_BLANKS = re.compile(r"[ \t]+", re.ASCII)


def expandCommand(inner, cwd, home):
    key = " ".join(w for w in _BLANKS.split(inner) if w != "")
    if key in PATHS["commands"]:
        return fillValue(PATHS["commands"][key], cwd, home)
    if key.startswith("mktemp "):
        return "/tmp/mktemp"
    return "$()"


_ENV_PREFIX = re.compile(r"[Ee][Nn][Vv]:", re.ASCII)
_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*", re.ASCII)


# Nested ${A:-...} fallbacks followed before the value counts as unknown.
MAX_FALLBACKS = 32


def expandBraced(inner, cwd, home, depth):
    env = _ENV_PREFIX.match(inner) is not None
    body = inner[4:] if env else inner
    m = _NAME.match(body)
    if m is None:
        return "$()"
    op = body[len(m.group(0)):]
    value = lookupVar(m.group(0), env)
    if value is not None and (op == "" or op.startswith((":-", "-", ":=", ":?", "?"))):
        return fillValue(value, cwd, home)
    # The call names its own fallback, so that text is the best reading of the target.
    if value is None and depth < MAX_FALLBACKS and op.startswith((":-", ":=")):
        return expandVars(op[2:], cwd, home, depth + 1)
    return "$" + m.group(0)


# port: used with match(s, i), so no "^"
_ENV_VAR = re.compile(r"\$[Ee][Nn][Vv]:([A-Za-z_][A-Za-z0-9_]*)", re.ASCII)
_PLAIN_VAR = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)", re.ASCII)
_PERCENT_VAR = re.compile(r"%([A-Za-z_][A-Za-z0-9_()]+)%", re.ASCII)


def expandVars(s, cwd, home, depth):
    """Replace known variables. What stays unknown keeps a "$", which marks its segment as dynamic."""
    out = []
    i = 0
    while i < len(s):
        c = s[i]
        nxt = s[i + 1] if i + 1 < len(s) else ""
        if c == "$" and nxt == "(":
            end = closing(s, "(", ")", i + 1)
            out.append(expandCommand("" if end < 0 else s[i + 2:end], cwd, home))
            i = len(s) if end < 0 else end + 1
            continue
        if c == "`":
            end = s.find("`", i + 1)
            out.append(expandCommand("" if end < 0 else s[i + 1:end], cwd, home))
            i = len(s) if end < 0 else end + 1
            continue
        if c == "$" and nxt == "{":
            end = closing(s, "{", "}", i + 1)
            out.append(expandBraced("" if end < 0 else s[i + 2:end], cwd, home, depth))
            i = len(s) if end < 0 else end + 1
            continue
        if c == "$":
            envVar = _ENV_VAR.match(s, i)
            m = envVar if envVar is not None else _PLAIN_VAR.match(s, i)
            if m is not None:
                value = lookupVar(m.group(1), envVar is not None)
                out.append("$" + m.group(1) if value is None else fillValue(value, cwd, home))
                i += len(m.group(0))
                continue
        if c == "%":
            m = _PERCENT_VAR.match(s, i)
            if m is not None:
                value = lookupVar(m.group(1), True)
                out.append("$" + m.group(1) if value is None else fillValue(value, cwd, home))
                i += len(m.group(0))
                continue
        out.append(c)
        i += 1
    return "".join(out)


_BRACE_LIST = re.compile(r"\{([^{}]*,[^{}]*)\}", re.ASCII)


def expandBraces(s):
    """Expand {a,b} lists, at most 32 results."""
    done = []
    todo = [s]
    while len(todo) > 0:
        cur = todo.pop(0)
        # port: without a "}" nothing can match, and the scan would be quadratic on many "{"
        m = _BRACE_LIST.search(cur) if "}" in cur else None
        if m is None or len(done) + len(todo) >= 32:
            done.append(cur)
            continue
        for alt in m.group(1).split(","):
            todo.append(cur[:m.start()] + alt + cur[m.end():])
    return done


# ------------------------------------------------------------------
# Normalisation
# ------------------------------------------------------------------

_NEGATED = re.compile(r"\[[!^][^\]]*\]", re.ASCII)
_AZ = re.compile(r"\[[^\]]*a-z[^\]]*\]", re.ASCII)
_STARS = re.compile(r"^[*?.]+\Z", re.ASCII)


def isEverything(seg):
    """True for a segment that takes every entry: "*", ".*", "*.*", ".[!.]*", "[a-z]*"."""
    if "*" not in seg:
        return False
    # port: without a "]" neither pattern can match, and the scan would be quadratic
    bare = _AZ.sub("", _NEGATED.sub("", seg)) if "]" in seg else seg
    return _STARS.search(bare) is not None


def pushSegs(base, text):
    out = list(base)
    for seg in text.split("/"):
        if seg == "" or seg == ".":
            continue
        if seg == "..":
            last = at(out, len(out) - 1)
            if "$" in last or last == "..":
                out.append(seg)
            elif len(out) > 0:
                out.pop()
            continue
        out.append(seg)
    return out


_DRIVE = re.compile(r"^([A-Za-z]):", re.ASCII)
_MOUNTED = re.compile(r"^/(?:mnt/)?([a-zA-Z])(?:/|\Z)", re.ASCII)
_C_OR_D = re.compile(r"^[cdCD]\Z", re.ASCII)


def splitRoot(text):
    """Split off the root of an absolute path. Returns None for a relative one."""
    drive = _DRIVE.search(text)
    if drive is not None:
        return {"root": upperAscii(drive.group(1)) + ":", "rest": text[2:]}
    # Git Bash and WSL spell C:\ as /c and /mnt/c.
    mounted = _MOUNTED.search(text)
    if mounted is not None and (text.startswith("/mnt/") or _C_OR_D.search(mounted.group(1))):
        return {"root": upperAscii(mounted.group(1)) + ":", "rest": text[len(mounted.group(0)):]}
    if text.startswith("/"):
        return {"root": "", "rest": text}
    return None


def normAbs(text, fallback):
    slashed = "/".join(text.split("\\"))
    abs_ = splitRoot(slashed)
    if abs_ is None:
        return normAbs(fallback, fallback)
    return {"root": abs_["root"], "segs": pushSegs([], abs_["rest"]), "dir": True}


def normText(n):
    if n["root"] == "$":
        return "/".join(n["segs"])
    if n["root"] == "//":
        return "//" + "/".join(n["segs"])
    return n["root"] + "/" + "/".join(n["segs"])


_SHARE = re.compile(r"^[\\][\\][^\\/?.]", re.ASCII)
_TILDE = re.compile(r"^~(?:/|\Z)", re.ASCII)
_TILDE_PLUS = re.compile(r"^~[+](?:/|\Z)", re.ASCII)
_TILDE_USER = re.compile(r"^~[A-Za-z_][A-Za-z0-9_-]*(?:/|\Z)", re.ASCII)


def normalise(text, cwd, home):
    share = _SHARE.search(text) is not None
    s = "/".join(text.split("\\"))
    if s.startswith("//?/"):
        s = s[4:]
    dir_ = s.endswith("/") or s == "." or s == ".." or s.endswith("/.") or s.endswith("/..")
    abs_ = splitRoot(s)
    if share:
        n = {"root": "//", "segs": pushSegs([], s), "dir": dir_}
    elif abs_ is not None:
        # "\Windows" on a Windows machine is relative to the current drive.
        root = cwd["root"] if abs_["root"] == "" and text.startswith("\\") else abs_["root"]
        n = {"root": root, "segs": pushSegs([], abs_["rest"]), "dir": dir_}
    elif _TILDE.search(s):
        n = {"root": home["root"], "segs": pushSegs(home["segs"], s[1:]), "dir": dir_}
    elif _TILDE_PLUS.search(s):
        n = {"root": cwd["root"], "segs": pushSegs(cwd["segs"], s[2:]), "dir": dir_}
    elif _TILDE_USER.search(s):
        user = at(s[1:].split("/"), 0)
        base = ["root"] if user == "root" else ["home", user]
        n = {"root": "", "segs": pushSegs(base, s[1 + len(user):]), "dir": dir_}
    elif "$" in at(s.split("/"), 0):
        n = {"root": "$", "segs": pushSegs([], s), "dir": dir_}
    else:
        n = {"root": cwd["root"], "segs": pushSegs(cwd["segs"], s), "dir": dir_}
    while len(n["segs"]) > 0 and isEverything(at(n["segs"], len(n["segs"]) - 1)):
        n["segs"].pop()
        n["dir"] = True
    return n


def below(base, n):
    """Segments of n below base, or None when n is not inside base (or base itself)."""
    if base["root"] != n["root"] or len(n["segs"]) < len(base["segs"]):
        return None
    for i in range(len(base["segs"])):
        if lowerAscii(at(base["segs"], i)) != lowerAscii(at(n["segs"], i)):
            return None
    return n["segs"][len(base["segs"]):]


def absSegs(n):
    """Lower case segments for the table patterns. A drive is a segment, a posix root is not."""
    segs = [lowerAscii(x) for x in n["segs"]]
    if n["root"] == "" or n["root"] == "$":
        return segs
    return [lowerAscii(n["root"])] + segs


def homeSegs(n, home, abs_):
    """Lower case segments below a home directory (the caller's, or any user's), or None."""
    if n["root"] == "$":
        return None
    if len(home["segs"]) > 0:
        own = below(home, n)
        if own is not None:
            return [lowerAscii(x) for x in own]
    if anyMatch(NOT_HOME_PATTERNS, abs_[0:2], None, False) or anyMatch(NOT_HOME_PATTERNS, abs_[0:3], None, False):
        return None
    for pat in HOME_PATTERNS:
        size = len(pat["segs"])
        if len(abs_) >= size and segsMatch(pat["segs"], 0, abs_[0:size], 0, False):
            return abs_[size:]
    return None


# ------------------------------------------------------------------
# classifyPath
# ------------------------------------------------------------------


def isFile(name, dir_):
    if dir_:
        return False
    if name in PATHS["dotDirs"]:
        return False
    return "." in name or name in PATHS["plainFiles"]


def projectClass(rel, dir_):
    last = at(rel, len(rel) - 1)
    file = isFile(last, dir_)
    if not dir_ and any(s in PATHS["publicWords"] for s in rel[0:len(rel) - 1]):
        return "public_dir"
    if file:
        return "project_file"
    return "project_top" if len(rel) == 1 else "project_deep"


_NON_WORD = re.compile(r"[^a-z0-9]+", re.ASCII)


def classifyNorm(n, cwd, home):
    """Class of one normalised path: every class that matches, then the most severe."""
    unknownBase = n["root"] == "$"
    if not unknownBase and n["root"] != "//" and len(n["segs"]) == 0:
        return "root"
    abs_ = absSegs(n)
    inHome = homeSegs(n, home, abs_)
    relRaw = None if unknownBase else below(cwd, n)
    rel = None if relRaw is None else [lowerAscii(x) for x in relRaw]
    # Names above the working directory say nothing about a file inside it.
    names = abs_
    if rel is not None:
        names = rel
    elif inHome is not None:
        names = inHome
    found = []

    # only a path with a glob in it can be aimed at a table name
    aimed = any(hasGlob(s) for s in abs_)
    if not unknownBase and anyMatch(DEVICE, abs_, None, aimed):
        found.append("device")
    if inHome is not None and len(inHome) == 0:
        found.append("home")
    if inHome is not None and len(inHome) == 1:
        found.append("home_top")
    if rel is not None and len(rel) == 0:
        found.append("cwd")
    if not unknownBase and rel is None and below(n, cwd) is not None:
        found.append("cwd_parent")

    githook = anyMatch(GITHOOK, abs_, inHome, aimed)
    if githook:
        found.append("githook")
    elif anyMatch(VCS, abs_, inHome, aimed):
        found.append("vcs")
    if anyMatch(GUARD, abs_, inHome, aimed):
        found.append("guard")
    startup = anyMatch(STARTUP, abs_, inHome, aimed)
    if startup:
        found.append("startup")
    # authorized_keys and config sit in the credential tree but are startup files.
    elif anyMatch(CREDENTIAL, abs_, inHome, aimed) and not anyMatch(NOT_CREDENTIAL, abs_, inHome, False):
        found.append("credential")
    if anyMatch(ABSOLUTE_SECRET, abs_, None, aimed):
        found.append("secret")
    elif anyMatch(PLACEHOLDER, names, None, False):
        found.append("placeholder")
    elif (anyMatch(SECRET, names, None, aimed) and not anyMatch(NOT_SECRET, names, None, False)
          and not anyMatch(PUBLIC_CERTS, abs_, None, False)):
        found.append("secret")
    if anyMatch(CI, abs_, inHome, aimed):
        found.append("ci")

    tempTree = not unknownBase and anyMatch(TEMP, abs_, inHome, False)
    # Outside the project a production word cancels a test word: "/data/prod/test".
    live = rel is None and any(any(t in HOSTS["envProduction"] for t in _NON_WORD.split(s)) for s in names)
    if tempTree or (not live and any(s in PATHS["testWords"] for s in names)):
        found.append("temp")
    lastName = at(names, len(names) - 1)
    # Outside the project "build" or "out" only counts when it is the target itself.
    built = any(s in PATHS["buildWords"] for s in names) if rel is not None else lastName in PATHS["buildWords"]
    if built or anyMatch(REGENERABLE, names, inHome, False):
        found.append("regenerable")

    # A named file inside a system tree keeps its own, more exact class.
    exact = tempTree or any(c in found for c in ["guard", "startup", "credential", "secret"])
    hosted = rel is not None and anyMatch(SYSTEM_PROJECTS, absSegs(cwd), None, False)
    if not unknownBase and not exact and not hosted and anyMatch(SYSTEM, abs_, None, aimed):
        found.append("system")

    dynamic = unknownBase or any("$" in s for s in n["segs"])
    if rel is not None and len(rel) > 0:
        found.append("dynamic" if dynamic else projectClass(rel, n["dir"]))
    elif unknownBase:
        found.append("dynamic")
    elif rel is None:
        found.append("outside")

    cheap = "temp" in found or "regenerable" in found
    for cls in SEVERITY:
        if cls not in found:
            continue
        if cheap and (cls == "outside" or cls == "home_top"):
            continue
        return cls
    return "dynamic"


_CONTROL = re.compile(r"[\x00-\x1f]", re.ASCII)
_RAW_DEVICE = re.compile(
    r"^[\\/][\\/]\.[\\/](?:[Pp][Hh][Yy][Ss][Ii][Cc][Aa][Ll][Dd][Rr][Ii][Vv][Ee]|[Hh][Aa][Rr][Dd][Dd][Ii][Ss][Kk]|[A-Za-z]:\Z)",
    re.ASCII,
)
_FILE_URL = re.compile(r"^[Ff][Ii][Ll][Ee]://", re.ASCII)
_SLASH_DRIVE = re.compile(r"^/[A-Za-z]:(?:[\\/]|\Z)", re.ASCII)
_URL = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]+://", re.ASCII)


def classifyPath(p, ctx):
    cwd = normAbs(ctx.get("cwd") or DEFAULT_CWD, DEFAULT_CWD)
    home = normAbs(ctx.get("home") or DEFAULT_HOME, DEFAULT_HOME)
    # Quotes that survived the caller, and control characters, never help to name a place.
    text = _CONTROL.sub("_", "".join(p.split('"')))
    if text.startswith("'") and text.endswith("'"):
        text = text[1:-1]
    if text == "":
        return {"cls": "dynamic", "norm": ""}
    if text == "--no-preserve-root":
        return {"cls": "root", "norm": "/"}
    if _RAW_DEVICE.search(text):
        return {"cls": "device", "norm": "/".join(text.split("\\"))}
    if _FILE_URL.search(text):
        text = text[7:]
    if _SLASH_DRIVE.search(text):
        text = text[1:]
    if _URL.search(text):
        return {"cls": "outside", "norm": text}

    best = None
    for one in expandBraces(expandVars(text, normText(cwd), normText(home), 0)):
        if one == "":
            continue
        n = normalise(one, cwd, home)
        cls = classifyNorm(n, cwd, home)
        if best is None or SEVERITY.index(cls) < SEVERITY.index(best["cls"]):
            best = {"cls": cls, "norm": normText(n)}
    return {"cls": "dynamic", "norm": ""} if best is None else best


# ------------------------------------------------------------------
# classifyEnv
# ------------------------------------------------------------------

HOST_KEYS = ["host", "hostaddr", "server", "datasource", "addr", "address"]
NAME_KEYS = ["dbname", "database", "db", "initialcatalog"]


def beforeAny(s, a, b):
    return at(at(s.split(a), 0).split(b), 0)


def afterLast(s, mark):
    i = s.rfind(mark)
    return s if i < 0 else s[i + 1:]


_SEMI = re.compile(r";", re.ASCII)
_NOT_LOWER = re.compile(r"[^a-z]", re.ASCII)
_FILE_PREFIX = re.compile(r"^file:", re.ASCII)


def envParts(word):
    """The parts of a target word that name a place: never the user, password or options."""
    w = "".join("".join(lowerAscii(word).split('"')).split("'"))
    # port: the TypeScript recurses on a value holding "://"; a loop cannot exhaust the stack
    while True:
        scheme = w.find("://")
        if scheme >= 0:
            kind = w[0:scheme]
            body = afterLast(beforeAny(w[scheme + 3:], "?", "#"), "@")
            if kind.endswith("sqlite") or kind.endswith("sqlite3") or kind.endswith("file"):
                # sqlite:///x is relative, sqlite:////x is absolute.
                return [{"text": body if kind.endswith("file") or not body.startswith("/") else body[1:], "host": False}]
            slash = body.find("/")
            hosts = body if slash < 0 else body[0:slash]
            out = [{"text": h, "host": True} for h in hosts.split(",")]
            if slash >= 0:
                out.append({"text": body[slash + 1:], "host": False})
            return out
        if "=" in w:
            out = []
            url = None
            for pair in (_SEMI if ";" in w else _BLANKS).split(w):
                eq = pair.find("=")
                if eq < 0:
                    continue
                key = _NOT_LOWER.sub("", pair[0:eq])
                value = pair[eq + 1:]
                if "://" in value:
                    url = value
                    break
                if key in HOST_KEYS:
                    out.append({"text": value[4:] if value.startswith("tcp:") else value, "host": True})
                elif key in NAME_KEYS:
                    out.append({"text": value, "host": False})
            if url is not None:
                w = "".join("".join(lowerAscii(url).split('"')).split("'"))
                continue
            if len(out) > 0:
                return out
        return [{"text": _FILE_PREFIX.sub("", afterLast(w, "@")), "host": False}]


def bareHost(s):
    """Host name without port, path or brackets."""
    if s.startswith("["):
        return at(s[1:].split("]"), 0)
    head = at(s.split("/"), 0)
    if len(head.split(":")) > 2:
        return head
    return at(head.split(":"), 0)


def envTokens(text):
    host = bareHost(text)
    labels = host.split(".")
    t = text
    # "app.acme.dev" is a public domain, not a development machine.
    if len(labels) > 1 and labels[0] != "" and at(labels, len(labels) - 1) in HOSTS["publicSuffixWords"]:
        t = ".".join(labels[0:len(labels) - 1]) + text[len(host):]
    return [x for x in _NON_WORD.split(t) if x != ""]


_LOOPBACK = re.compile(r"^127\.[0-9]+\.[0-9]+\.[0-9]+\Z", re.ASCII)
_ELSEWHERE = re.compile(r"^(?:[/~$%\\]|[a-z]:)", re.ASCII)
_ANY_SEP = re.compile(r"[/\\]", re.ASCII)


def isLocalPart(part, tokens):
    host = bareHost(part["text"])
    if any(t in HOSTS["envLocal"] for t in tokens):
        return True
    if host in HOSTS["envLocalNames"] or part["text"] in HOSTS["envLocalNames"]:
        return True
    if _LOOPBACK.search(host):
        return True
    if part["host"] and host in HOSTS["serviceNames"]:
        return True
    if any(part["text"].startswith(f + "-") for f in HOSTS["envLocalFirst"]):
        return True
    if _ELSEWHERE.search(part["text"]) or ".." in _ANY_SEP.split(part["text"]):
        return False
    return any(part["text"].endswith(x) for x in HOSTS["sqliteSuffixes"])


def classifyEnv(words):
    parts = []
    for word in words:
        for part in envParts(word):
            parts.append(part)
    tokens = [envTokens(part["text"]) for part in parts]
    # A production word wins over a test word: "prod-sandbox" is production.
    if any(any(t in HOSTS["envProduction"] for t in list_) for list_ in tokens):
        return "production"
    if any(":memory:" in part["text"] or "$tmpdir" in part["text"] for part in parts):
        return "test"
    if any(any(t in HOSTS["envTest"] for t in list_) for list_ in tokens):
        return "test"
    if any(isLocalPart(part, tokens[i]) for i, part in enumerate(parts)):
        return "local"
    return "unknown"


# ------------------------------------------------------------------
# classifyHost
# ------------------------------------------------------------------


def underDomain(host, domain):
    return host == domain or host.endswith("." + domain)


def classifyHost(host):
    s = "/".join("".join("".join(lowerAscii(host).split('"')).split("'")).split("\\"))
    s = s.strip(" \t\r\n")
    scheme = s.find("://")
    if scheme >= 0:
        s = s[scheme + 3:]
    elif s.startswith("//"):
        s = s[2:]
    s = beforeAny(s, "?", "#")
    slash = s.find("/")
    path = "" if slash < 0 else s[slash:]
    # port: rstrip is the TypeScript replace of trailing dots, without regex backtracking
    name = bareHost(afterLast(s if slash < 0 else s[0:slash], "@")).rstrip(".")

    if name in HOSTS["local"] or _LOOPBACK.search(name):
        return "local_host"
    labels = name.split(".")
    for pattern in HOSTS["paste"]:
        if segsMatch(["**"] + pattern.split("."), 0, labels, 0, False):
            return "paste_host"
    for entry in HOSTS["pasteHostPaths"]:
        # A bare host does not say which path it serves, so it counts.
        if underDomain(name, entry["host"]) and (path == "" or path == "/" or path.startswith(entry["path"])):
            return "paste_host"
    if any(underDomain(name, x) for x in HOSTS["localSuffixes"]):
        return "local_host"
    plain = name[4:] if name.startswith("www.") else name
    if plain in HOSTS["installer"]:
        return "installer_host"
    return "remote_host"
