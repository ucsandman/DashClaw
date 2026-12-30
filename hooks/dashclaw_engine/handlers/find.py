"""find, xargs and parallel.

Mirror of app/lib/engine/handlers/find.ts.
"""

import re

from ..jsutil import lazyRe as _re
from ..jsutil import trim
from ..util import anyDyn, emit, fx, has, joinText, lowerAscii, mergeFlow, mkArg, mkFlow, optHas, optValue, showTarget, splitArgs, subArg, toolName
from .common import execStdin, joinPath, knownFlow, loseVerdict, pathClass, sayV, stdinItems, writeFile


# port: only the listing of a PowerShell folder with a name filter needs files.py
def worstName(text):
    from .files import worstName as real

    return real(text)


FIND_NAME = ["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-lname"]
FIND_WRITE = ["-fprint", "-fprint0", "-fprintf", "-fls"]
FIND_VALUE = ["-maxdepth", "-mindepth", "-type", "-mtime", "-atime", "-ctime", "-mmin", "-amin", "-cmin", "-size", "-newer", "-user", "-group", "-perm", "-uid", "-gid", "-links", "-xtype", "-fstype", "-used", "-context", "-D", "-O", "-anewer", "-cnewer"]

_ANCHORS_RE = _re(r"^\^|\$\Z")
_LEAD_STARS_RE = _re(r"^[*]+/?")


def regexGlob(text):
    r"""".*\\.git/.*" as a glob."""
    return _ANCHORS_RE.sub("", text.replace("\\.", "\x01").replace(".*", "*").replace(".+", "*").replace("\x01", "."))


def matchShape(root, pattern, flat):
    """What the matches of one name test look like, as a path the path classes can read. "**" says that a
    match can lie at any depth, which tells a sweep of a tree from a glob in one folder.
    """
    deep = "" if flat else "**/"
    text = pattern
    if pattern == "":
        text = joinPath(root["text"], "*")
    elif "/" not in pattern:
        text = joinPath(root["text"], deep + pattern)
    elif pattern[0] == "*":
        rest = _LEAD_STARS_RE.sub("", pattern, count=1)
        text = joinPath(root["text"], "*" if rest == "" else deep + rest)
    shape = subArg(root, text)
    shape["show"] = root["show"] if pattern == "" else pattern
    shape["glob"] = True
    shape["flow"] = None
    return shape


def secretShape(w, root, pattern, shape):
    """A search of the whole machine for a secret file finds the one in the home folder."""
    cls = pathClass(w, shape)
    if cls == "secret" or cls == "credential":
        return shape
    near = _LEAD_STARS_RE.sub("", pattern, count=1)
    tries = [joinPath(root["text"], near)]
    if pattern[:1] == "*" and near[:1] == ".":
        tries.append("~/" + near)
    for t in tries:
        other = subArg(shape, t)
        kind = pathClass(w, other)
        if kind != "secret" and kind != "credential":
            continue
        other["show"] = shape["show"]
        other["glob"] = True
        return other
    return shape


def wherePhrase(root):
    """" in the working directory", " under src" """
    return " in the working directory" if root["text"] == "." or root["text"] == "./" else " under " + showTarget(root["show"])


def filteredDelete(w, root, shape):
    """find -delete with a name test: how bad it is to lose the matches."""
    lost = loseVerdict(w, shape, True, True)
    v = lost["v"]
    kind = "deletes every database file matching " if v["rule"] == "H2.database_file" else "deletes every file matching "
    emit(w, fx("destroy", "fs.delete.sweep", "find", shape["show"], lost["cls"], v["level"], v["rule"], kind + showTarget(shape["show"]) + wherePhrase(root)))


SOME_TESTS = ["-mtime", "-atime", "-ctime", "-mmin", "-amin", "-cmin", "-size", "-newer", "-anewer", "-cnewer", "-user", "-group", "-perm", "-used"]


# What the files that reach an action have in common.
#   names   they match one of these names. None: any name passes.
#   empty   only empty files and folders.
#   single  one file, picked by its inode number.
def _filter(names, empty, single):
    return {"names": names, "empty": empty, "single": single}


ANY = _filter(None, False, False)


def worstLevel(st, names):
    worst = 0
    for n in names:
        level = loseVerdict(st["w"], matchShape(st["root"], n, st["flat"]), True, True)["v"]["level"]
        if level > worst:
            worst = level
    return worst


def both(st, a, b):
    """A file has to pass both filters: the narrower list of names says more."""
    names = b["names"] if a["names"] is None else a["names"]
    if a["names"] is not None and b["names"] is not None and worstLevel(st, b["names"]) < worstLevel(st, a["names"]):
        names = b["names"]
    return _filter(names, a["empty"] or b["empty"], a["single"] or b["single"])


def either(a, b):
    return _filter(None if a["names"] is None or b["names"] is None else a["names"] + b["names"], a["empty"] and b["empty"], a["single"] and b["single"])


def readOr(st, held):
    """Tests joined by -o. Each side starts from what already holds in front of the group."""
    out = None
    while st["i"] < len(st["args"]):
        side = readAnd(st, held)
        out = side if out is None else either(out, side)
        t = st["args"][st["i"]]["text"] if st["i"] < len(st["args"]) else ""
        if t != "-o" and t != "-or" and t != ",":
            break
        st["i"] += 1
    return held if out is None else out


_NO_TEST_RE = _re(r"[*./]")


def readAnd(st, held):
    """Tests and actions side by side. An action sees the files that passed every test before it."""
    args = st["args"]
    now = held
    not_ = False
    while st["i"] < len(args):
        t = args[st["i"]]["text"]
        if t == ")" or t == "-o" or t == "-or" or t == ",":
            break
        st["i"] += 1
        if t == "!" or t == "-not":
            not_ = not not_
            continue
        if t == "-a" or t == "-and":
            continue
        test = ANY
        if t == "(":
            test = readOr(st, now)
            if st["i"] < len(args) and args[st["i"]]["text"] == ")":
                st["i"] += 1
        elif has(FIND_NAME, t):
            value = args[st["i"]]["text"] if st["i"] < len(args) else ""
            st["i"] += 1
            name = regexGlob(value) if t == "-regex" or t == "-iregex" else value
            # "*" tests nothing
            if _NO_TEST_RE.sub("", name) != "":
                test = _filter([name], False, False)
        elif t == "-delete":
            st["actions"].append({"filter": now, "cmd": None})
        elif t == "-empty":
            test = _filter(None, True, False)
        elif t == "-inum" or t == "-samefile":
            st["i"] += 1
            test = _filter(None, False, True)
        elif t == "-exec" or t == "-execdir" or t == "-ok" or t == "-okdir":
            cmd = []
            while st["i"] < len(args):
                c = args[st["i"]]
                st["i"] += 1
                if c["text"] == ";" or c["text"] == "+":
                    break
                cmd.append(c)
            if len(cmd) > 0:
                st["actions"].append({"filter": now, "cmd": cmd})
        elif has(FIND_WRITE, t):
            if st["i"] < len(args):
                writeFile(st["w"], args[st["i"]], "find", None, False)
            st["i"] += 2 if t == "-fprintf" else 1
        elif t == "-printf":
            st["format"] = args[st["i"]] if st["i"] < len(args) else None
            st["i"] += 1
        elif has(FIND_VALUE, t):
            st["i"] += 1
        # "! -name x" says nothing about the names that are left
        if not not_:
            now = both(st, now, test)
        not_ = False
    return now


def _units(s):
    """port: an emoji as the two UTF-16 units JavaScript sees, for loops and patterns that take one unit at a time."""
    if s.isascii():
        return s
    return "".join(c if c <= "\uffff" else chr(0xD7C0 + (ord(c) >> 10)) + chr(0xDC00 + (ord(c) & 0x3FF)) for c in s)


def _whole(s):
    """port: the way back from _units."""
    return s if s.isascii() else s.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


def formatText(format_, shape):
    """-printf 'rm "%p"\\n' builds lines about the matches: the text as it would read for all of them."""
    format_ = _units(format_)
    out = ""
    i = 0
    while i < len(format_):
        c = format_[i]
        if c == "%" and i + 1 < len(format_):
            d = format_[i + 1]
            out += shape["text"] if d == "p" or d == "P" or d == "f" else "%" if d == "%" else "1"
            i += 2
        elif c == "\\" and i + 1 < len(format_):
            d = format_[i + 1]
            out += "\n" if d == "n" or d == "0" else "\t" if d == "t" else d
            i += 2
        else:
            out += c
            i += 1
    return _whole(out)


def runOnMatch(w, root, cmd, filter_, shape, out):
    """The command of -exec for one kind of match."""
    tool = toolName(cmd[0]["text"])
    if (filter_["empty"] or filter_["single"]) and (tool == "rm" or tool == "rmdir" or tool == "unlink"):
        what = "deletes the one file with the given inode number" if filter_["single"] else "deletes empty files and folders"
        emit(w, fx("destroy", "fs.delete.empty", "find", root["show"], pathClass(w, root), 0, "", what + wherePhrase(root)))
        return None
    nested = []
    placed = False
    for c in cmd:
        if c["text"] == "{}":
            nested.append(shape)
            placed = True
        elif "{}" in c["text"]:
            filled = subArg(c, c["text"].replace("{}", shape["text"]))
            filled["show"] = c["show"]
            filled["dyn"] = True
            nested.append(filled)
            placed = True
        else:
            nested.append(c)
    if not placed:
        nested.append(shape)
    return w["api"]["runArgs"](w, nested, None, out)


def hFind(w, inv):
    args = inv["args"]
    roots = []
    i = 0
    while i < len(args):
        t = args[i]["text"]
        if t == "-H" or t == "-L" or t == "-P":
            i += 1
            continue
        if (len(t) > 1 and t[0] == "-") or t == "(" or t == "!" or t == ")":
            break
        roots.append(args[i])
        i += 1
    if len(roots) == 0:
        roots.append(mkArg("."))
    flat = False
    for k in range(i, len(args) - 1):
        if args[k]["text"] == "-maxdepth" and (args[k + 1]["text"] == "1" or args[k + 1]["text"] == "0"):
            flat = True
    # i: the next word to read. flat: -maxdepth 1, matches lie directly in the folder. format: of -printf, None when there is none.
    st = {"w": w, "root": roots[0], "args": args, "i": i, "actions": [], "flat": flat, "format": None}
    all_ = readOr(st, ANY)
    out = mkFlow()
    printed = None
    for root in roots:
        cls = pathClass(w, root)
        for act in st["actions"]:
            f = act["filter"]
            if act["cmd"] is None and (f["empty"] or f["single"]):
                emit(w, fx("destroy", "fs.delete.empty", "find", root["show"], cls, 0, "", ("deletes the one file with the given inode number" if f["single"] else "deletes empty files and folders") + wherePhrase(root)))
                continue
            for name in [""] if f["names"] is None else f["names"]:
                shape = matchShape(root, name, flat)
                if act["cmd"] is not None:
                    printed = mergeFlow(printed, runOnMatch(w, root, act["cmd"], f, secretShape(w, root, name, shape), inv["out"]))
                elif name != "":
                    filteredDelete(w, root, shape)
                else:
                    v = loseVerdict(w, shape, True, True)["v"]
                    # find logs -mtime +30 -delete: some of the files, chosen by age or size
                    some = any(has(SOME_TESTS, a["text"]) for a in args)
                    emit(w, fx("destroy", "fs.delete.sweep", "find", root["show"], cls, v["level"], v["rule"], "deletes every file that passes the age, size or owner test" + wherePhrase(root) if some else sayV(v, "deletes", root["show"])))
        if len(st["actions"]) > 0:
            continue
        for name in [""] if all_["names"] is None else all_["names"]:
            emit(w, fx("read", "fs.find", "find", root["show"], cls, 0, "", ("lists files" if name == "" else "finds files matching " + showTarget(name)) + wherePhrase(root)))
    if len(st["actions"]) > 0:
        return None if printed is None or printed["secret"] == "" else printed
    # of several names the one whose loss would be worst speaks for the list
    lead = all_["names"][0] if all_["names"] is not None and len(all_["names"]) > 0 else ""
    first = matchShape(roots[0], lead, flat)
    if lead != "":
        first = secretShape(w, roots[0], lead, first)
    for name in [] if all_["names"] is None else all_["names"][1:]:
        next_ = matchShape(roots[0], name, flat)
        if loseVerdict(w, next_, False, True)["v"]["level"] > loseVerdict(w, first, False, True)["v"]["level"]:
            first = next_
    if st["format"] is not None and not st["format"]["dyn"] and " " in st["format"]["text"]:
        out["text"] = formatText(st["format"]["text"], first)
    elif not all_["empty"] and not all_["single"]:
        out["list"] = first["text"]
    return out


# Most items a call spells out that are looked at one by one.
MAX_ITEMS = 24

_LINE_END_RE = _re("[\n\x00]")


def lineItems(stdin):
    """Lines of a known text, one item each: what xargs -I and parallel do."""
    if stdin is None or stdin["text"] is None:
        return stdinItems(stdin)
    out = []
    for line in _LINE_END_RE.split(stdin["text"]):
        t = trim(line)
        if t == "":
            continue
        a = mkArg(t)
        a["flow"] = stdin if stdin["secret"] != "" or stdin["net"] != "" or stdin["decoded"] else None
        out.append(a)
    return out


def placeItem(c, mark, item):
    """One word of a command with the item put in for its placeholder."""
    if c["text"] == mark:
        return item
    if mark not in c["text"]:
        return c
    filled = subArg(c, c["text"].replace(mark, item["text"]))
    filled["show"] = c["show"]
    filled["dyn"] = filled["dyn"] or item["dyn"]
    filled["glob"] = filled["glob"] or item["glob"]
    if item["flow"] is not None:
        filled["flow"] = item["flow"]
    return filled


def hXargs(w, inv):
    valueFlags = inv["spec"].get("valueFlags", [])
    args = inv["args"]
    i = 0
    repl = ""
    stdin = inv["stdin"]
    while i < len(args):
        t = args[i]["text"]
        if t == "--":
            i += 1
            break
        if len(t) > 1 and t[0] == "-":
            if t == "-I" or t == "--replace" or t == "-J":
                repl = args[i + 1]["text"] if i + 1 < len(args) else "{}"
                i += 2
                continue
            if t == "-a" or t == "--arg-file":
                stdin = knownFlow(w, args[i + 1]) if i + 1 < len(args) else None
            if t.startswith("-I") and len(t) > 2:
                repl = t[2:]
            elif t == "-i":
                repl = "{}"
            elif t.startswith("--replace="):
                repl = t[10:]
            i += 2 if has(valueFlags, t) else 1
            continue
        break
    cmd = args[i:]
    if len(cmd) == 0:
        if inv["stdin"] is None or (inv["stdin"]["fx"] is None and inv["out"] == "tty"):
            emit(w, fx("read", "xargs.echo", "xargs", "", "", 0, "", "prints its input as one line"))
        return inv["stdin"]
    if repl != "":
        items = lineItems(stdin)
        if len(items) == 0:
            any_ = mkArg("$()")
            any_["dyn"] = True
            items = [any_]
        flow = None
        for item in items[:MAX_ITEMS]:
            nested = []
            for c in cmd:
                nested.append(placeItem(c, repl, item))
            flow = mergeFlow(flow, w["api"]["runArgs"](w, nested, None, inv["out"]))
        return flow
    nested = list(cmd)
    words = lineItems(stdin) if stdin is not None and stdin["text"] is not None and "\x00" in stdin["text"] else stdinItems(stdin)
    if len(words) == 0:
        any_ = mkArg("$()")
        any_["show"] = "the items it is given"
        any_["dyn"] = True
        nested.append(any_)
    for it in words:
        nested.append(it)
    return w["api"]["runArgs"](w, nested, None, inv["out"])


_QUOTED_RE = _re(r"""[ '"]""")


def hParallel(w, inv):
    args = inv["args"]
    valueFlags = inv["spec"].get("valueFlags", [])
    i = 0
    while i < len(args):
        t = args[i]["text"]
        if len(t) > 1 and t[0] == "-" and t != "--":
            i += 2 if has(valueFlags, t) else 1
            continue
        break
    if optHas(inv["opts"], ["--dry-run", "--dryrun", "--help", "--version"]):
        emit(w, fx("read", "parallel.preview", "parallel", "", "", 0, "", "prints the commands it would run without running them"))
        return None
    cmd = []
    items = []
    mark = ""
    for a in args[i:]:
        if a["text"] == ":::" or a["text"] == "::::" or a["text"] == ":::+" or a["text"] == "::::+":
            mark = a["text"]
            continue
        if mark.startswith("::::"):
            items = items + lineItems(knownFlow(w, a))
        elif mark != "":
            items.append(a)
        elif a["text"] != "--":
            cmd.append(a)
    if len(cmd) == 0:
        if len(items) == 0:
            return execStdin(w, inv, "shell", "parallel jobs")
        # parallel ::: 'cmd one' 'cmd two': every item is a command line
        for it in items[:MAX_ITEMS]:
            w["api"]["runText"](w, it["text"], "posix", None, inv["out"])
        return None
    feed = items if len(items) > 0 else lineItems(inv["stdin"])
    if len(cmd) == 1 and " " in cmd[0]["text"]:
        line = cmd[0]["text"]
        each = ["$()"] if len(feed) == 0 else [f["text"] for f in feed[:MAX_ITEMS]]
        for one in each:
            w["api"]["runText"](w, line.replace("{}", one) if "{}" in line else line + " " + one, "posix", None, inv["out"])
        return None
    # parallel joins its words and hands the line to a shell, so quotes inside a word count once more
    if len(feed) > 0 and any(not c["dyn"] and _QUOTED_RE.search(c["text"]) for c in cmd):
        line = " ".join(c["text"] for c in cmd)
        for one in feed[:MAX_ITEMS]:
            w["api"]["runText"](w, line.replace("{}", one["text"]) if "{}" in line else line + " " + one["text"], "posix", None, inv["out"])
        return None
    nested = []
    placed = False
    for c in cmd:
        if c["text"] == "{}" and len(feed) > 0:
            for it in feed:
                nested.append(it)
            placed = True
        elif "{}" in c["text"] and len(feed) > 0:
            for it in feed[:MAX_ITEMS]:
                nested.append(placeItem(c, "{}", it))
            placed = True
        else:
            nested.append(c)
    if not placed:
        for it in feed:
            nested.append(it)
    return w["api"]["runArgs"](w, nested, None, inv["out"])


_NO_WORD_RE = _re(r"[.*^$]")


def hFd(w, inv):
    """fd: the matches of a search, and a command run on them with -x or -X."""
    valueFlags = inv["spec"].get("valueFlags", [])
    cut = -1
    for i in range(len(inv["args"])):
        if has(FD_EXEC, inv["args"][i]["text"]):
            cut = i
            break
    split = splitArgs(inv["args"] if cut < 0 else inv["args"][:cut], valueFlags)
    opts = split["opts"]
    pos = split["pos"]
    if optHas(opts, ["--help", "-h", "--version", "-V"]):
        emit(w, fx("read", "fd.help", "fd", "", "", 0, "", "shows help for fd"))
        return None
    base = optValue(opts, ["--base-directory", "--search-path"])
    root = pos[1] if len(pos) > 1 else base if base is not None else mkArg(".")
    ext = optValue(opts, ["-e", "--extension"])
    word = pos[0]["text"] if len(pos) > 0 else ""
    name = "*." + ext["text"] if ext is not None else grepList("", word)
    if ext is None and (word == "" or word == "." or word == ".*" or word == "^"):
        name = ""
    shape = matchShape(root, name, False)
    if cut < 0:
        emit(w, fx("read", "fd.search", "fd", word, "", 0, "", ("lists files" if word == "" else "searches for files by name") + wherePhrase(root)))
        out = mkFlow()
        out["list"] = "" if word != "" and name == "" and _NO_WORD_RE.sub("", word) != "" else shape["text"]
        return out
    cmd = []
    for a in inv["args"][cut + 1:]:
        if a["text"] == ";":
            break
        cmd.append(a)
    if len(cmd) == 0:
        return None
    if name == "" and _NO_WORD_RE.sub("", word) != "":
        shape["dyn"] = True
    # {/} {//} {.} {/.} stand for parts of the match
    runOnMatch(w, root, cmd, ANY, shape, inv["out"])
    return None


FD_EXEC = ["-x", "--exec", "-X", "--exec-batch"]
KEEP_FILTERS = ["sort", "uniq", "cat", "tee", "tr", "tac", "column"]
EXT_PATTERN_RE = _re(r"^(?:[.][*])?(?:\\[.]|\[[.]\]|[.])([A-Za-z0-9]+)\$?\Z")
PLAIN_WORD_RE = _re(r"^[A-Za-z0-9_-]+\Z")


def grepDir(list_):
    return list_[:list_.rfind("/") + 1]


_SPEC_MARKS_RE = _re(r"[*.:/]")
_SUFFIX_RE = _re(r"[.][A-Za-z0-9]+\Z")


def trackedList(args):
    """What `git ls-files` lists, as one glob: tracked files, or ignored ones. "" for a list that says little."""
    i = 0
    while i < len(args) and args[i]["text"][:1] == "-":
        i += 2 if args[i]["text"] == "-C" or args[i]["text"] == "-c" else 1
    if i >= len(args):
        return ""
    sub = args[i]["text"]
    if sub == "ls-tree":
        tree = splitArgs(args[i + 1:], ["--format", "--abbrev"])
        return "./*" if optHas(tree["opts"], ["--name-only", "--name-status"]) and optHas(tree["opts"], ["-r"]) and len(tree["pos"]) == 1 else ""
    if sub == "grep":
        # git grep -l '': every tracked file with a line in it
        search = splitArgs(args[i + 1:], ["-e", "--max-depth", "--threads"])
        pos = search["pos"]
        all_ = len(pos) > 0 and pos[0]["text"] in ["", ".", "^", "$", ".*"]
        return "./*" if all_ and not pos[0]["dyn"] and len(pos) == 1 and optHas(search["opts"], ["-l", "--files-with-matches", "--name-only"]) else ""
    # the list of worktrees starts with the project itself
    if sub == "worktree":
        return "." if i + 1 < len(args) and args[i + 1]["text"] == "list" else ""
    if sub == "status":
        # the ignored files hold env files and local databases
        state = splitArgs(args[i + 1:], [])
        return "./*" if len(state["pos"]) == 0 and optHas(state["opts"], ["--ignored"]) and optHas(state["opts"], ["-s", "--short", "--porcelain"]) else ""
    if sub != "ls-files":
        return ""
    split = splitArgs(args[i + 1:], ["-x", "-X", "--exclude", "--exclude-from", "--exclude-per-directory", "--format"])
    opts = split["opts"]
    others = optHas(opts, ["-o", "--others"])
    # untracked files alone are a gray clean, ignored ones hold env files and local databases
    if (others and not optHas(opts, ["-i", "--ignored"])) or optHas(opts, ["-d", "--deleted", "-m", "--modified", "-u", "--unmerged", "-s", "--stage"]):
        return ""
    spec = split["pos"][0] if len(split["pos"]) > 0 else split["dashed"][0] if split["dashed"] is not None and len(split["dashed"]) > 0 else None
    if spec is None:
        return "./*"
    if spec["dyn"]:
        return ""
    t = spec["text"]
    if _SPEC_MARKS_RE.sub("", t) == "":
        return "./*"
    if "*" not in t:
        return t if _SUFFIX_RE.search(t) else joinPath(t, "*")
    return "./**/" + t if "/" not in t else t


def grepList(list_, pattern):
    """What grep leaves of a list of files, as one glob; "" when the pattern says too little."""
    dir_ = grepDir(list_)
    if pattern == "." or pattern == ".*" or pattern == "":
        return list_
    ext = EXT_PATTERN_RE.search(pattern)
    if ext is not None:
        return dir_ + "*." + ext.group(1)
    return dir_ + "*" + pattern + "*" if PLAIN_WORD_RE.search(pattern) else ""


# Taking the two status letters off the lines of git status leaves the names.
STATUS_CUT_RE = _re(r"^(?:-n )?(?:-E )?s([/|#,])\^[!?. \\]+(?:\[[^\]]*\][*+]?)?\1\1p?\Z")
CUT_STATUS_RE = _re(r"^-c ?[34]-\Z")
TEXT_STEPS = ["grep", "sed", "awk", "sort", "uniq"]
# port: what a bare "." matches in JavaScript
_DOT = "[^\\n\\r\\u2028\\u2029]"
SED_CUT_RE = _re("^s(" + _DOT + ")(" + _DOT + "*)\\Z")


def cutParts(body, mark):
    """The body of s/a/b/ cut at its delimiter: an escaped delimiter is an ordinary letter."""
    parts = [""]
    i = 0
    while i < len(body):
        c = body[i]
        if c == "\\" and i + 1 < len(body):
            i += 1
            parts[-1] += mark if body[i] == mark else c + body[i]
        elif c == mark:
            parts.append("")
        else:
            parts[-1] += c
        i += 1
    return parts


_SED_FLAGS_RE = _re(r"^[gp]*\Z")
_SED_MARKS_RE = _re(r"[\\&$]")
_AWK_PRINT_RE = _re(r'''^[ ]*\{[ ]*print[ ]+("[^"\\]*")?[ ]*[$]([0-9N][F]?)[ ]*\}[ ]*\Z''')
_BLANKS_RE = _re(r"[ \t]+")
_GAPS_RE = _re(r"[ \t\n]+")


def filterText(tool, spec, args, text):
    """Text with simple sed, grep, awk, cut and head steps applied, or None when the step is not a simple one."""
    text = _units(text)
    if len(text) > 4000 or anyDyn(args):
        return None
    split = splitArgs(args, spec.get("valueFlags", []))
    opts = split["opts"]
    word = _units(split["pos"][0]["text"]) if len(split["pos"]) == 1 else None
    lines = text[:-1].split("\n") if text.endswith("\n") else text.split("\n")
    out = None
    if tool == "grep" and word is not None and not optHas(opts, ["-o", "-c", "-q", "-l", "-P", "-f"]):
        keep = not optHas(opts, ["-v", "--invert-match"])
        small = optHas(opts, ["-i", "--ignore-case"])
        test = simplePattern(lowerAscii(word) if small else word, optHas(opts, ["-E", "-e"]) or tool != "grep")
        if test is None:
            return None
        out = [line for line in lines if (test.search(lowerAscii(line) if small else line) is not None) == keep]
    elif tool == "sed" and word is not None and not optHas(opts, ["-i", "-f"]):
        m = SED_CUT_RE.search(word)
        if m is None:
            return None
        parts = cutParts(m.group(2), m.group(1))
        if len(parts) != 3:
            return None
        from_ = simplePattern(parts[0], optHas(opts, ["-E", "-r"]))
        flags = parts[2]
        to = parts[1]
        if from_ is None or not _SED_FLAGS_RE.search(flags) or _SED_MARKS_RE.search(to):
            return None
        quiet = optHas(opts, ["-n"])
        out = []
        for line in lines:
            hit = from_.search(line) is not None
            if not quiet or (hit and "p" in flags):
                out.append(from_.sub(to, line, count=0 if "g" in flags else 1))
    elif tool == "awk" and word is not None and len(opts) == 0:
        m = _AWK_PRINT_RE.search(word)
        if m is None:
            return None
        lead = "" if m.group(1) is None else m.group(1)[1:-1]
        which = m.group(2)
        out = []
        for line in lines:
            cols = [c for c in _BLANKS_RE.split(line) if c != ""]
            if which == "0":
                col = line
            elif which == "NF":
                col = cols[-1] if len(cols) > 0 else ""
            else:
                # port: Number("N") and Number("1F") are NaN, which picks no column
                n = int(which) if len(which) == 1 and which != "N" else 0
                col = cols[n - 1] if 0 < n <= len(cols) else ""
            out.append(lead + col)
    elif tool == "xargs" and len(args) == 0:
        return _whole(" ".join(c for c in _GAPS_RE.split(text) if c != "") + "\n")
    elif tool == "sort" or tool == "uniq":
        out = lines
    return None if out is None else "" if len(out) == 0 else _whole("\n".join(out) + "\n")


_COMPLEX_RE = _re(r"[()\[\]{}+?]")
_STARS_RE = _re(r"[*][*]|^[*]|[|^$][*]")


def simplePattern(text, wide):
    """A grep or sed pattern made of plain letters, anchors, "|", ".", "*" and escapes, or None."""
    if len(text) > 120 or _COMPLEX_RE.search(text):
        return None
    src = ""
    py = ""  # port: the same pattern, with "$" and "." as JavaScript reads them
    i = 0
    while i < len(text):
        c = text[i]
        i += 1
        if c == "\\":
            d = text[i:i + 1]
            i += 1
            if d == "|":
                src += "|"
                py += "|"
            elif d == "/" or d == "." or d == "*" or d == "$" or d == "^":
                src += "\\" + d
                py += "\\" + d
            else:
                return None
        elif c == "|":
            src += "|" if wide else "[|]"
            py += "|" if wide else "[|]"
        elif c == "/":
            src += "[/]"
            py += "[/]"
        else:
            src += c
            py += "\\Z" if c == "$" else _DOT if c == "." else c
    # a star on a star, or many of them, can take very long; a star after an anchor repeats nothing
    if _STARS_RE.search(src) or len(src.split("*")) > 4:
        return None
    return re.compile(py, re.ASCII)


_AWK_LIST_RE = _re(r"^[ ]*(?:/\^?worktree ?/[ ]*)?\{[ ]*print[ ]+[$](?:[0-9]|NF)[ ]*\}[ ]*\Z")
_IGNORED_RE = _re(r"^\^?!!")
_NOT_PLAIN_RE = _re(r"[*\\[^$]")


def listedFiles(spec, args, stdin, flow):
    """Files a listing command prints, as one glob, and what a filter in the same pipeline leaves of them."""
    if flow is not None and (flow["list"] != "" or flow["text"] is not None or flow["secret"] != ""):
        return None
    tool = spec["tool"]
    if stdin is not None and stdin["text"] is not None and stdin["text"] != "" and stdin["secret"] == "" and not stdin["decoded"] and has(TEXT_STEPS, tool):
        next_ = filterText(tool, spec, args, stdin["text"])
        if next_ is None:
            return None
        said = mergeFlow(mkFlow(), stdin)
        said["text"] = next_
        return said
    out = mergeFlow(mkFlow(), flow)
    out["text"] = None
    if tool == "git":
        out["list"] = trackedList(args)
        return None if out["list"] == "" else out
    if tool == "ls":
        split = splitArgs(args, spec.get("valueFlags", []))
        pos = split["pos"]
        if len(pos) > 0 and anyDyn(pos[:2]):
            return None
        first = pos[0] if len(pos) > 0 else mkArg(".")
        only = optValue(split["opts"], ["--filter", "--include"])
        if only is not None:
            deep = "**/" if optHas(split["opts"], ["-R", "--recursive"]) else ""
            out["list"] = joinPath(first["text"], deep + worstName(only["text"]))
        else:
            out["list"] = first["text"] if first["glob"] or optHas(split["opts"], ["-d"]) else joinPath(first["text"], "*")
        return out
    if tool == "du":
        pos = splitArgs(args, ["--max-depth", "-d", "--exclude", "-B", "--block-size", "-t", "--threshold"])["pos"]
        if len(pos) != 1 or pos[0]["dyn"]:
            return None
        out["list"] = pos[0]["text"] if pos[0]["glob"] else joinPath(pos[0]["text"], "*")
        return out
    if stdin is None or stdin["list"] == "" or stdin["list"].find(":") > 1:
        return None
    if has(KEEP_FILTERS, tool):
        out["list"] = stdin["list"]
    elif tool == "awk":
        out["list"] = stdin["list"] if len(args) == 1 and _AWK_LIST_RE.search(args[0]["text"]) else ""
    elif tool == "sed":
        out["list"] = stdin["list"] if STATUS_CUT_RE.search(joinText(args)) else ""
    elif tool == "cut":
        out["list"] = stdin["list"] if CUT_STATUS_RE.search(joinText(args)) else ""
    elif tool == "tail":
        out["list"] = stdin["list"] if joinText(args) == "-n +2" else ""  # all but a heading
    elif tool == "grep":
        split = splitArgs(args, spec.get("valueFlags", []))
        if optHas(split["opts"], ["-v", "--invert-match"]):
            out["list"] = stdin["list"]
        elif len(split["pos"]) == 1:
            word = split["pos"][0]["text"]
            if _IGNORED_RE.search(word):
                out["list"] = stdin["list"]  # the mark of an ignored file in git status
            else:
                out["list"] = grepDir(stdin["list"]) + word if optHas(split["opts"], ["-x", "--line-regexp"]) and not _NOT_PLAIN_RE.search(word) else grepList(stdin["list"], word)
    return None if out["list"] == "" else out
