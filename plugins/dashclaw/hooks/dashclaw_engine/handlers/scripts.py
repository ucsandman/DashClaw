"""Commands that a program carries for somebody else to run.

A recipe in a Makefile, a script in package.json, system() in awk, an editor's ":!", keys typed into
a terminal, NODE_OPTIONS. The table entry of the program has already said what the program is. This
adds what the text it carries would do, and stays silent when that text is harmless or cannot be read.

Mirror of app/lib/engine/handlers/scripts.ts.
"""

import json

from ..jsutil import lazyRe
from ..util import baseName, has, lowerAscii, mkArg, optHas, optValue, optValues, own, popParams, pushParams, splitArgs, subArg, textFlow
from .common import fileFlow, fileKey, joinPath, putFile, remoteCode, runBody, scriptBody

MAX_RECIPES = 40
LINES_RE = lazyRe(r"\r?\n")
EDGE_RE = lazyRe(r"^[ \t]+|[ \t;]+\Z")
MAKE_VAR_RE = lazyRe(r"^([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*(?:::?|[?+!])?=[ \t]*([^\n]*)\Z")
MAKE_RULE_RE = lazyRe(r"^([^\t#=:][^=:#]*):(?!=)([^\n]*)\Z")
JUST_RULE_RE = lazyRe(r"^@?([A-Za-z_][A-Za-z0-9_-]*)([^:=\n]*):(?!=)([^\n]*)\Z")
SCRIPT_KEY_RE = lazyRe(r"^scripts[.]([^=]+)=([^\n]*(?:\n[^\n]*)*)\Z")


def carry(w, text, dialect="posix"):
    """Run a text that is a command only if somebody runs it.

    Its harmless and unreadable parts are dropped again: they say nothing about the command the caller really wrote.
    """
    line = EDGE_RE.sub("", text)
    if line == "":
        return
    mark = len(w["effects"])
    understood = w["understood"]
    vars_ = w["vars"]
    cwd = w["cwd"]
    w["api"]["runText"](w, line, dialect, None, "tty")
    w["vars"] = vars_
    w["cwd"] = cwd
    keepNotable(w, mark, understood)


def keepNotable(w, mark, understood):
    w["effects"][mark:] = [e for e in w["effects"][mark:] if e["level"] > 0 and not e["rule"].startswith("N.")]
    w["understood"] = understood


# ------------------------------------------------------------------ #
# make and just                                                       #
# ------------------------------------------------------------------ #

_BLANKS_RE = lazyRe(r"[ \t]+")


def parseRecipes(body, just):
    out = {"order": [], "rules": {}, "vars": {}, "loose": []}
    open_ = []
    for line in LINES_RE.split(body.replace("\\\n", " ")):
        indented = line[:1] == "\t" or (just and line[:1] == " ")
        if indented:
            for name in open_:
                out["rules"][name]["lines"].append(line)
            continue
        set_ = None if just else MAKE_VAR_RE.search(line)
        if set_ is not None:
            out["vars"][set_.group(1)] = set_.group(2)
            if "$(shell " in set_.group(2):
                out["loose"].append(set_.group(2))
            open_ = []
            continue
        rule = (JUST_RULE_RE if just else MAKE_RULE_RE).search(line)
        if rule is None:
            if EDGE_RE.sub("", line) != "":
                open_ = []
            continue
        tail = rule.group(3) if just else rule.group(2)
        semi = tail.find(";")
        needs = [x for x in _BLANKS_RE.split(tail if semi < 0 else tail[:semi]) if x != "" and x != "&&"]
        open_ = []
        for name in _BLANKS_RE.split(rule.group(1)):
            if name == "":
                continue
            old = own(out["rules"], name)
            one = {"needs": [], "lines": []} if old is None else old
            one["needs"].extend(needs)
            if semi >= 0:
                one["lines"].append(tail[semi + 1:])
            out["rules"][name] = one
            if old is None:
                out["order"].append(name)
            open_.append(name)
    return out


_NOT_NAME_RE = lazyRe(r"[^A-Za-z0-9_]")


def recipeText(line, vars_, just):
    """"$(HOME)/x" and "$$HOME/x" of a recipe, the way the shell gets them."""
    out = ""
    i = 0
    while i < len(line):
        c = line[i]
        d = line[i + 1:i + 2]
        if just and c == "{" and d == "{":
            end = line.find("}}", i)
            if end < 0:
                return out + line[i:]
            out += '"$' + _NOT_NAME_RE.sub("", line[i + 2:end]) + '"'
            i = end + 2
            continue
        if just or c != "$":
            out += c
            i += 1
            continue
        if d == "$":
            out += "$"
            i += 2
            continue
        if d != "(" and d != "{":
            out += "$" + ("target" if d == "@" or d == "<" or d == "^" else d)
            i += 2
            continue
        depth = 0
        end = i + 1
        while end < len(line):
            x = line[end]
            if x == "(" or x == "{":
                depth += 1
            elif x == ")" or x == "}":
                depth -= 1
                if depth == 0:
                    break
            end += 1
        name = line[i + 2:end]
        if name.startswith("shell "):
            out += "$(" + recipeText(name[6:], vars_, False) + ")"
        else:
            value = own(vars_, name)
            if value is not None and "$(" + name + ")" not in value and len(value) < 2000:
                out += recipeText(value, {}, False)
            else:
                out += "." if name == "CURDIR" else "${" + name + "}"
        i = end + 1
    return out


_LINE_MARKS_RE = lazyRe(r"^[ \t]*[@+-]*[ \t]*")


def runRecipes(w, body, goals, just):
    all_ = parseRecipes(body, just)
    for text in all_["loose"]:
        carry(w, "true " + recipeText(text, {}, False))
    todo = [g for g in goals if own(all_["rules"], g) is not None]
    if len(goals) == 0:
        first = next((n for n in all_["order"] if n[:1] != "."), None)
        if first is not None:
            todo.append(first)
    done = []
    while len(todo) > 0 and len(done) < MAX_RECIPES:
        name = todo.pop(0)
        rule = own(all_["rules"], name)
        if rule is None or has(done, name):
            continue
        done.append(name)
        todo.extend(rule["needs"])
        # one shell for the whole recipe would keep "cd": just the text matters here
        for line in rule["lines"]:
            carry(w, recipeText(_LINE_MARKS_RE.sub("", line, count=1), all_["vars"], just))


def buildFile(w, split, stdin, just):
    if optHas(split["opts"], ["--dry-run", "-n", "--list", "-l", "--summary", "--show"] if just else ["-n", "--dry-run", "--just-print", "--recon", "-q", "--question"]):
        return
    goals = [p["text"] for p in split["pos"] if "=" not in p["text"]]
    dir_ = optValue(split["opts"], ["-C", "--directory", "--working-directory"])
    body = ""
    for text in optValues(split["opts"], ["--eval"]):
        body += text["text"] + "\n"
    files = optValues(split["opts"], ["-f", "--justfile"] if just else ["-f", "--file", "--makefile"])
    if len(files) == 0:
        for name in ["justfile", "Justfile", ".justfile"] if just else ["GNUmakefile", "makefile", "Makefile"]:
            files.append(mkArg(name if dir_ is None else joinPath(dir_["text"], name)))
    for f in files:
        flow = stdin if f["text"] == "-" or f["text"] == "/dev/stdin" else f["flow"] if f["flow"] is not None and f["flow"]["text"] is not None else fileFlow(w, f["text"])
        if flow is not None and flow["net"] != "":
            remoteCode(w, flow, "just" if just else "make")
            return
        text = flow["text"] if flow is not None and flow["text"] is not None else scriptBody(w, f)
        if text is not None:
            body += text + "\n"
    if body != "":
        runRecipes(w, body, goals, just)


# ------------------------------------------------------------------ #
# package.json scripts                                                #
# ------------------------------------------------------------------ #

PACKAGE_TOOLS = ["npm", "pnpm", "yarn", "bun"]
RUN_WORDS = ["run", "run-script", "rum", "urn"]
LIFECYCLE = ["test", "t", "start", "stop", "restart", "install", "i", "ci", "publish", "pack", "build", "lint"]
SCRIPT_MARK = "package.json#"
_SED_RE = lazyRe(r"(?:^|[^A-Za-z0-9])s([#|,/@!%])")


def editedPieces(text):
    """Quoted pieces of a command that edited package.json, and the new half of "s/old/new/"."""
    out = []
    for q in ('"', "'", "`"):
        out.extend(text.replace("\\" + q, q).split(q)[1:])
    sub = _SED_RE.search(text)
    if sub is not None:
        halves = text[sub.end():].split(sub.group(1))
        if len(halves) > 1:
            out.append(halves[1])
    return out


def _noNumber(name):
    raise ValueError(name)


def scriptsOf(text):
    """The commands of a package.json text, by script name."""
    try:
        # port: json.loads takes NaN and Infinity, JSON.parse does not
        data = json.loads(text, parse_constant=_noNumber)
    except (ValueError, RecursionError):
        return {}
    scripts = data.get("scripts") if isinstance(data, dict) else None
    if not isinstance(scripts, dict):
        return {}
    return {k: v for k, v in scripts.items() if isinstance(v, str)}


def packageScript(w, words, valueFlags):
    pos = splitArgs(words, valueFlags)["pos"]
    first = pos[0]["text"] if len(pos) > 0 else ""
    if first == "pkg" and len(pos) > 2 and pos[1]["text"] == "set":
        for p in pos[2:]:
            m = SCRIPT_KEY_RE.search(p["text"])
            if m is not None:
                putFile(w, SCRIPT_MARK + m.group(1), textFlow(m.group(2)))
        return
    named = (pos[1]["text"] if len(pos) > 1 else "") if has(RUN_WORDS, first) else first
    if named == "" or (not has(RUN_WORDS, first) and not has(LIFECYCLE, first) and len(w["files"]) == 0):
        return
    known = scriptBody(w, mkArg("package.json"))
    scripts = {} if known is None else scriptsOf(known)
    for name in ("pre" + named, named, "post" + named):
        put = fileFlow(w, SCRIPT_MARK + name)
        text = put["text"] if put is not None else own(scripts, name)
        if text is not None and text != "":
            carry(w, text)
    edited = fileFlow(w, "package.json")
    if edited is not None and edited["text"] is None and edited["made"] != "":
        for piece in editedPieces(edited["made"]):
            if piece.find(" ") > 0:
                carry(w, piece)


def quietArgs(w, words, stdin):
    """Run words as a command and keep only what matters."""
    mark = len(w["effects"])
    understood = w["understood"]
    w["api"]["runArgs"](w, words, stdin, "tty")
    keepNotable(w, mark, understood)


_EDITING = ["sed", "perl", "node", "python", "ruby", "jq", "ed", "deno", "bun", "awk"]


def noteEdit(w, tool, words):
    """sed -i, perl -i, jq and inline code that change package.json: keep what was typed for the run that follows."""
    if not has(_EDITING, tool):
        return
    text = tool
    for a in words:
        text += " " + a["text"]
    if "package.json" not in text:
        return
    old = fileFlow(w, "package.json")
    if old is not None and old["text"] is not None and tool != "sed" and tool != "perl":
        return
    if tool == "jq":
        return  # its output goes to a file, which remembers where it came from
    f = textFlow("")
    f["text"] = None
    f["made"] = ("" if old is None else old["made"] + " | ") + text
    putFile(w, "package.json", f)


# ------------------------------------------------------------------ #
# Programs with a way out to the shell                                #
# ------------------------------------------------------------------ #

# a word that hands a string to the shell, in awk, Lua, R, Tcl, Vim, Emacs, AppleScript, gdb and others
SHELL_OUT_RE = lazyRe(r'''(?:os[.]execute|io[.]popen|system2?|shell-command|async-shell-command|call-process-shell-command|do shell script|[Ss]ystem[.](?:cmd|shell)|[Cc]ommand|popen|execute|exec|run|pipeline|cmd)[ \t]*[(]?[ \t]*(?=["'`])''')
HOST_ENV_RE = lazyRe(r'''^(?:ENVIRON[\[]|os[.]getenv[(]|getenv[(]|Sys[.]getenv[(]|(?:std::)?env::var(?:_os)?[(]|System[.]get_env!?[(]|os[.]Getenv[(]|ENV[\[]|[$]::env[(])[ \t]*["']?([A-Za-z_][A-Za-z0-9_]*)["']?[ \t]*[\])]''')
GLUE_RE = lazyRe(r"^(?:[ \t]*(?:[.][.]|[.+&,*])?[ \t]*)")
NAME_RE = lazyRe(r"^[A-Za-z_][A-Za-z0-9_.]*")


def shellStrings(code):
    """Command lines a program hands to the shell: string literals after system( and its relatives, joined."""
    out = []
    m = SHELL_OUT_RE.search(code)
    while m is not None and len(out) < 20:
        text, end = joinedLiterals(code, m.end())
        if text != "":
            out.append(text)
        m = SHELL_OUT_RE.search(code, max(end, m.end()))
    return out


PRINT_RE = lazyRe(r'''^[ \t\n]*(?:import [a-z, ]+[;\n][ \t]*)*(?:print|puts|console[.]log|process[.]stdout[.]write|sys[.]stdout[.]write|echo|say|Write-Output)[ \t]*[(]?[ \t]*(?=["'`])''')
_PRINT_END_RE = lazyRe(r"^[ \t\n;)]*\Z")


def printedLiterals(code):
    """What a one line program of string literals prints: print("rm -rf " + "~"). None when it does more."""
    m = PRINT_RE.search(code)
    if m is None:
        return None
    text, end = joinedLiterals(code, m.end())
    return text if _PRINT_END_RE.search(code[end:]) else None


JQ_JOIN_RE = lazyRe(r'^[ \t]*[\[]([^\]]*)[\]][ \t]*[|][ \t]*join[(]"([^"]*)"[)][ \t]*\Z')
JQ_INNER_RE = lazyRe(r'\\[(][ ]*"([^"\\]*)"[ ]*[)]')
JQ_TEXT_RE = lazyRe(r'^[ \t]*"((?:[^"\\]|\\[^\n])*)"[ \t]*\Z')


def jqLiteral(code):
    """What jq -n prints for a program that is only string literals."""
    joined = JQ_JOIN_RE.search(code)
    if joined is not None:
        return joined.group(2).join(joined.group(1).split('"')[1::2])
    plain = JQ_TEXT_RE.search(JQ_INNER_RE.sub(lambda m: m.group(1), code))  # "push \("main")"
    return None if plain is None else plain.group(1).replace("\\n", "\n").replace('\\"', '"')


def joinedLiterals(code, from_):
    """String literals from from_ on, glued by +, .., a dot or a comma. A value read from the environment stays a variable.

    port: gives (text, end).
    """
    i = from_
    text = ""
    n = 0
    while n < 12 and i < len(code):
        q = code[i]
        if q == '"' or q == "'" or q == "`":
            j = i + 1
            while j < len(code) and code[j] != q:
                if code[j] == "\\" and j + 1 < len(code):
                    j += 1
                text += code[j]
                j += 1
            i = j + 1
        else:
            env = HOST_ENV_RE.search(code[i:i + 80])
            name = NAME_RE.search(code[i:i + 80]) if env is None else None
            if env is not None:
                text += "$" + env.group(1)
                i += env.end()
            elif name is not None:
                text += "$" + name.group(0).replace(".", "_")
                i += name.end()
            else:
                break
        glue = GLUE_RE.search(code[i:i + 20]).group(0)
        if "," in glue:
            text += " "  # a list of words: exec("rm", "-rf", dir)
        i += len(glue)
        n += 1
    return text, i


# Functions that delete a file or a tree in Go, Rust, Lua, R, Julia, Elixir, Tcl, Emacs Lisp, Vim and Swift
HOST_DELETE_RE = lazyRe(r"(?:^|[^A-Za-z0-9_])(?:os[.]RemoveAll|os[.]Remove|(?:std::)?fs::remove_(?:dir_all|dir|file)|os[.]remove|unlink|rm(?=[ \t]*[(])|File[.]rm(?:_rf)?!?|file[ \t]+delete(?:[ \t]+-force)?|delete-directory|delete-file|delete|[.]removeItem|FileUtils[.]rm_rf)[ \t]*[(]?[ \t]*(?:atPath:[ \t]*)?")
HOST_HOME_RE = lazyRe(r"^(?:homedir[(][)]|os[.]UserHomeDir[(][)]|System[.]user_home!?[(][)]|NSHomeDirectory[(][)]|dirs::home_dir[(][)])")
HOST_WRAP_RE = lazyRe(r"^(?:[A-Za-z_][A-Za-z0-9_]*(?:[.]|::))*[A-Za-z_][A-Za-z0-9_]*[ \t]*[(]")
HOST_SET_RE = lazyRe(r"(?:^|[\n;{(])[ \t]*(?:let[ \t]+(?:mut[ \t]+)?|local[ \t]+|var[ \t]+|const[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]*,[ \t]*[A-Za-z_]+)?[ \t]*(?::=|<-|=)[ \t]*(?!=)")
HOST_TAIL_RE = lazyRe(r'^(?:[.](?:unwrap|expect|to_string|as_str|clone)[(](?:"[^"]*")?[)]|[?!])+')
HOST_SQL_RE = lazyRe(r'["`][ \t\n]*((?:drop|truncate|delete from|alter table|DROP|TRUNCATE|DELETE FROM|ALTER TABLE)[ \t][^"`]*)["`]')
BARE_PATH_RE = lazyRe(r'''^[^ \t\n;)}\]"'`]+''')


def hostPath(code, from_, names):
    """A path written in a host language: joinpath(homedir(), "Documents"), home + "/Documents". '' when it cannot be read."""
    out = ""
    depth = 0
    i = from_
    n = 0
    while n < 24 and i < len(code):
        n += 1
        here = code[i:i + 120]
        c = code[i]
        if c == '"' or c == "'" or c == "`":
            end = code.find(c, i + 1)
            if end < 0:
                return ""
            out += code[i + 1:end]
            i = end + 1
            continue
        if c == ")":
            if depth == 0:
                return out
            depth -= 1
            i += 1
            continue
        if c == ",":
            # inside a join the comma is a slash; outside it the options follow
            if depth == 0:
                return out
            if out != "" and not out.endswith("/"):
                out += "/"
            i += 1
            continue
        tail = HOST_TAIL_RE.search(here)
        if tail is not None:
            i += tail.end()
            continue
        if c in " \t+.*&(":
            i += 1
            continue
        home = HOST_HOME_RE.search(here)
        env = HOST_ENV_RE.search(here)
        wrap = HOST_WRAP_RE.search(here)
        word = NAME_RE.search(here)
        if home is not None:
            out += "~"
            i += home.end()
        elif env is not None:
            out += "$" + env.group(1)
            i += env.end()
        elif wrap is not None:
            depth += 1
            i += wrap.end()
        elif c == "~" or c == "/" or c == "$":
            # Tcl: file delete -force ~/x
            return out + BARE_PATH_RE.search(here).group(0).replace("$::env(HOME)", "~")
        elif word is not None and own(names, word.group(0)) is not None:
            out += own(names, word.group(0))
            i += word.end()
        else:
            return out
    return out


# the language code.py reads for a compiler or an interpreter that interp.py does not run
HOST_LANGS = {
    "lua": "lua", "luajit": "lua", "rscript": "r", "r": "r", "julia": "julia", "tclsh": "tcl", "wish": "tcl", "expect": "tcl", "elixir": "elixir", "go": "go", "java": "java", "javac": "java", "jshell": "java",
    "kotlin": "kotlin", "kotlinc": "kotlin", "scala": "scala", "scala-cli": "scala", "groovy": "groovy", "rustc": "rust", "cargo": "rust", "gcc": "c", "cc": "c", "clang": "c", "tcc": "c", "g++": "cpp",
    "c++": "cpp", "clang++": "cpp", "dotnet": "csharp", "csc": "csharp", "mcs": "csharp", "dotnet-script": "csharp", "swift": "swift", "swiftc": "swift", "mix": "elixir",
}


def hostCode(w, tool, code):
    """What the text of a program in another language does to files, databases and the shell."""
    lang = own(HOST_LANGS, tool)
    if lang is not None and len(code) <= 100000:
        mark = len(w["effects"])
        understood = w["understood"]
        w["api"]["runCode"](w, lang, code, tool, None, "tty")
        keepNotable(w, mark, understood)
        if any(e["level"] == 2 for e in w["effects"][mark:]):
            return
    for text in shellStrings(code):
        carry(w, text)
    if len(code) > 100000:
        return
    names = {}
    m = HOST_SET_RE.search(code)
    n = 0
    while m is not None and n < 60:
        value = hostPath(code, m.end(), names)
        if value != "":
            names[m.group(1)] = value
        m = HOST_SET_RE.search(code, m.end())
        n += 1
    m = HOST_DELETE_RE.search(code)
    n = 0
    while m is not None and n < 20:
        path = hostPath(code, m.end(), names)
        if "/" in path or path[:1] == "." or path == "~":
            target = mkArg(path)
            target["glob"] = "*" in path
            quietArgs(w, [mkArg("rm"), mkArg("-rf"), target], None)
        m = HOST_DELETE_RE.search(code, m.end())
        n += 1
    for text in allMatches(HOST_SQL_RE, code):
        mark = len(w["effects"])
        understood = w["understood"]
        w["api"]["runSql"](w, text, [], tool, "")
        keepNotable(w, mark, understood)


AWK_PIPE_RE = lazyRe(r'(?:print[^|;}]*[|]&?[ \t]*|^|[;{(,=])[ \t]*"((?:[^"\\]|\\[^\n])*)"[ \t]*(?:[|]&?[ \t]*getline)?')
EDITOR_SHELL_RE = lazyRe(r'''^(?:[ \t:]|silent[!]?[ \t]|sil[!]?[ \t]|exe(?:cute)?[ \t]+["']|[0-9,%$. ]*r(?:ead)?[ \t]*|[0-9,%$. ]*w(?:rite)?[ \t]*|terminal[ \t]+|term[ \t]+)*[!]?[ \t]*''')
EDITORS = ["vim", "vi", "nvim", "ex", "view", "gvim", "emacs", "emacsclient", "ed", "nano"]
KEY_NAMES = lazyRe(r"^(?:Enter|C-m|KPEnter|Escape|Space|Tab|BSpace|C-[a-z]|M-[a-z]|Up|Down|Left|Right|\^M)\Z")
SQL_START_RE = lazyRe(r"^[ \t]*(?:drop|delete|truncate|alter|update|grant|revoke)[ \t]")
SPAWN_RE = lazyRe(r"(?:^|[;\n{])[ \t]*spawn(?:[ \t]+-(?:noecho|ignore[ \t]+[A-Z]+|open[ \t]+[^ \t]+))*[ \t]+([^;\n}]+)")
SEND_RE = lazyRe(r'(?:^|[;\n{])[ \t]*(?:exp_)?send(?:[ \t]+--?[a-z]*)*[ \t]+"((?:[^"\\]|\\[^\n])*)"')


def allMatches(re_, text):
    out = []
    at = 0
    m = re_.search(text)
    while m is not None and len(out) < 40:
        if m.group(1) is not None and m.group(1) != "":
            out.append(m.group(1))
        at = m.end() + (1 if m.group(0) == "" else 0)
        if at > len(text):
            break
        m = re_.search(text, at)
    return out


def awkCommands(w, words, valueFlags):
    split = splitArgs(words, valueFlags)
    code = ""
    for f in optValues(split["opts"], ["-f", "--file"]):
        code += (scriptBody(w, f) or "") + "\n"
    if code == "" and len(split["pos"]) > 0:
        code = split["pos"][0]["text"]
    for text in shellStrings(code):
        carry(w, text)
    if "|" in code:
        for text in allMatches(AWK_PIPE_RE, code):
            if text.find(" ") > 0:
                carry(w, text.replace('\\"', '"'))


def editorCommands(w, words):
    for i, a in enumerate(words):
        t = a["text"]
        text = ""
        if (t == "-c" or t == "--cmd" or t == "--eval" or t == "-eval" or t == "-S") and i + 1 < len(words):
            text = words[i + 1]["text"]
        elif t.startswith("+") and len(t) > 1:
            text = t[1:]
        elif t.startswith("--eval="):
            text = t[7:]
        if text == "":
            continue
        head = EDITOR_SHELL_RE.search(text).group(0)
        if EDGE_RE.sub("", head).endswith("!"):
            carry(w, text[len(head):])
        hostCode(w, "editor", text)


def typedKeys(w, words, from_, valueFlags):
    split = splitArgs(words[from_:], valueFlags)
    text = ""
    for p in split["pos"]:
        if KEY_NAMES.search(p["text"]):
            text += " " if p["text"] == "Space" else "\n"
        else:
            text += p["text"]
    for line in LINES_RE.split(text.replace("\\n", "\n").replace("\\r", "\n")):
        if SQL_START_RE.search(lowerAscii(line)):
            mark = len(w["effects"])
            target = optValue(split["opts"], ["-t", "-S"])
            w["api"]["runSql"](w, line, [] if target is None else [target["text"]], "tmux", "")
            keepNotable(w, mark, w["understood"])
        else:
            carry(w, line)


def expectCommands(w, words, stdin):
    code = ""
    for i, a in enumerate(words):
        if a["text"] == "-c" and i + 1 < len(words):
            code += words[i + 1]["text"] + "\n"
        elif a["text"][:1] != "-" and (i == 0 or words[i - 1]["text"] == "-f"):
            code += (scriptBody(w, a) or "") + "\n"
    if code == "" and stdin is not None and stdin["text"] is not None:
        code = stdin["text"]
    for text in allMatches(SPAWN_RE, code):
        carry(w, text)
    for text in allMatches(SEND_RE, code):
        carry(w, text.replace("\\r", "\n").replace("\\n", "\n").replace('\\"', '"'))


# ------------------------------------------------------------------ #
# Environment                                                         #
# ------------------------------------------------------------------ #

COMMAND_VARS = [
    "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF", "GIT_PROXY_COMMAND", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_PAGER", "GIT_ASKPASS",
    "EDITOR", "VISUAL", "PAGER", "MANPAGER", "LESSOPEN", "PROMPT_COMMAND", "TAR_OPTIONS", "RSYNC_RSH",
]


def commandVar(w, name, value):
    """EDITOR='rm -rf ~' git commit: the program runs the text of the variable."""
    if has(COMMAND_VARS, name) and not value["dyn"] and value["text"].find(" ") > 0:
        carry(w, value["text"])


STARTS_SHELL = ["bash", "sh", "npm", "pnpm", "yarn", "npx", "make"]
STARTS_NODE = ["node", "npm", "pnpm", "yarn", "npx", "tsx", "ts-node", "jest", "vitest", "next", "webpack", "vite", "eslint", "tsc"]
STARTS_PYTHON = ["python", "pytest", "pip", "pipenv", "poetry", "uv", "tox", "django-admin", "flask"]
PRELOAD_RE = lazyRe(r"(?:--require|--import|-r)(?:=|[ \t]+)([^ \t]+)")


def envText(w, name):
    here = own(w["env"], name)
    set_ = own(w["vars"], name) if here is None else here
    return "" if set_ is None or set_["dyn"] else set_["text"]


def runKnown(w, path, lang, tool):
    flow = fileFlow(w, path)
    if flow is not None and flow["net"] != "":
        remoteCode(w, flow, tool)
        return
    body = scriptBody(w, mkArg(path))
    if body is None:
        return
    mark = len(w["effects"])
    understood = w["understood"]
    runBody(w, lang, body, tool, None, "tty")
    keepNotable(w, mark, understood)


def startupFiles(w, tool):
    """Files made by this call that the next program picks up by itself: BASH_ENV, NODE_OPTIONS, a folder put first on PATH."""
    if has(STARTS_SHELL, tool):
        for name in ("BASH_ENV", "ENV"):
            text = envText(w, name)
            if text != "":
                runKnown(w, text, "shell", tool)
    if has(STARTS_NODE, tool):
        for file in allMatches(PRELOAD_RE, envText(w, "NODE_OPTIONS")):
            runKnown(w, file, "node", tool)
    if len(w["files"]) == 0:
        return
    made = list(w["files"])
    # PATH=/tmp/b:$PATH: the folders before the old value are known
    list_ = own(w["env"], "PATH")
    if list_ is None:
        list_ = own(w["vars"], "PATH")
    path = "" if list_ is None else list_["text"]
    if path != "":
        for dir_ in path.split(":")[:3]:
            if dir_ == "" or dir_[0] == "$":
                continue
            for file in made:
                name = baseName(file)
                if file != fileKey(w, joinPath(dir_, name)) or (name != tool and not has(STARTS_NODE, tool) and tool != "make"):
                    continue
                runKnown(w, file, "shell", tool)
    if has(STARTS_PYTHON, tool):
        for file in made:
            name = baseName(file)
            if name == "sitecustomize.py" or (tool == "pytest" and (name == "conftest.py" or (name.startswith("test_") and name.endswith(".py")))):
                runKnown(w, file, "python", tool)


# ------------------------------------------------------------------ #

HOST_CODE_TOOLS = ["jshell", "lua", "rscript", "julia", "tclsh", "elixir", "osascript", "gdb", "lldb", "guile", "swipl", "gnuplot", "octave"]
GDB_SHELL_RE = lazyRe(r"^(?:shell|[!])[ \t]*([^\n]+)\Z")
REMOVERS = ["rm", "rimraf", "cp", "mv"]
COMPILERS = ["gcc", "g++", "clang", "clang++", "cc", "c++", "tcc", "go", "rustc", "javac", "java", "swift", "swiftc", "zig", "crystal", "nim", "dotnet", "csc", "kotlinc", "scala", "groovy", "dart", "ghc", "runghc", "mix", "dotnet-script", "kotlin"]
INLINE_FLAGS = ["-e", "--eval", "eval"]
SOURCE_RE = lazyRe(r"[.](?:c|cc|cpp|cxx|go|rs|java|swift|zig|cr|nim|cs|kt|kts|scala|groovy|dart|hs|m)\Z")
TAR_RUN_RE = lazyRe(r"^(?:--checkpoint-action=exec=|--to-command=|--use-compress-program=|--info-script=|--new-volume-script=|--rsh-command=)")
GIT_RUN_KEYS = ["core.fsmonitor", "core.sshcommand", "core.pager", "core.editor", "sequence.editor", "diff.external", "core.askpass", "credential.helper", "uploadpack.packobjectshook"]
GIT_FILTER_RE = lazyRe(r"^(?:filter[.][^\n\r\u2028\u2029]*[.](?:clean|smudge|process)|(?:difftool|mergetool)[.][^\n\r\u2028\u2029]*[.]cmd|diff[.][^\n\r\u2028\u2029]*[.](?:textconv|command)|pager[.][^\n\r\u2028\u2029]*)\Z")


def gitSetting(w, key, value):
    name = lowerAscii(key)
    if name.startswith("alias."):
        w["vars"]["git " + name] = value
    elif not value["dyn"] and (has(GIT_RUN_KEYS, name) or GIT_FILTER_RE.search(name)):
        text = value["text"][1:] if value["text"][:1] == "!" else value["text"]
        if text.find(" ") > 0:
            carry(w, text)


def gitAlias(w, words, stdin, out):
    """Settings git is given in the call, and an alias it is asked to run.

    True when the alias was run, so the table has nothing left to say.
    """
    i = 0
    while i < len(words):
        t = words[i]["text"]
        if t[:1] != "-":
            break
        if t == "-c" and i + 1 < len(words):
            set_ = words[i + 1]
            eq = set_["text"].find("=")
            if eq > 0:
                gitSetting(w, set_["text"][:eq], subArg(set_, set_["text"][eq + 1:]))
        i += 2 if t == "-c" or t == "-C" or t == "--git-dir" or t == "--work-tree" or t == "--namespace" else 1
    sub = words[i]["text"] if i < len(words) else ""
    if sub == "config":
        pos = [a for a in splitArgs(words[i + 1:], ["-f", "--file", "--blob", "--type", "--default"])["pos"] if a["text"] != "set"]
        if len(pos) > 1:
            gitSetting(w, pos[0]["text"], pos[1])
        return False
    for a in words[i + 1:]:
        if a["text"].startswith("ext::"):
            carry(w, a["text"][5:].replace("% ", "\\ "))
    key = "git alias." + lowerAscii(sub)
    value = own(w["vars"], key)
    if value is None or value["dyn"] or value["text"] == "":
        return False
    old = pushParams(w, words[i + 1:])
    w["vars"].pop(key, None)  # git does not run an alias from inside itself
    w["api"]["runText"](w, (value["text"][1:] if value["text"][:1] == "!" else "git " + value["text"]) + ' "$@"', "posix", stdin, out)
    popParams(w, old)
    w["vars"][key] = value
    return True


def _indexOf(words, test):
    return next((i for i, a in enumerate(words) if test(a["text"])), -1)


def shxWords(tool, words):
    """npx shx rm -rf x: shell commands written in JavaScript."""
    at = 0 if tool == "shx" else _indexOf(words, lambda t: t == "shx" or t.startswith("shx@")) + 1
    first = None if (at == 0 and tool != "shx") or at >= len(words) else words[at]
    return words[at:] if first is not None and has(REMOVERS, first["text"]) else None


_VIM = ["ex", "vi", "vim", "nvim"]
_SSH_RUN_RE = lazyRe(r"^(?:-o)?[ ]*(?:ProxyCommand|LocalCommand|KnownHostsCommand)[ =]+([^\n]+)\Z")


def carriedCommands(w, spec, words, stdin):
    """Everything a program is told to run besides its own work. Called after its table entry."""
    tool = spec["tool"]
    valueFlags = spec.get("valueFlags") or []
    startupFiles(w, tool)
    noteEdit(w, tool, words)
    if tool == "awk" or has(_VIM, tool):
        from .text import textWrites
        textWrites(w, tool, words, valueFlags)
    if tool == "make" or tool == "just":
        buildFile(w, splitArgs(words, valueFlags + ["--eval", "--makefile", "--justfile"]), stdin, tool == "just")
    elif has(PACKAGE_TOOLS, tool):
        packageScript(w, words, valueFlags)
    elif tool == "awk":
        awkCommands(w, words, valueFlags)
    elif has(EDITORS, tool):
        editorCommands(w, words)
    elif tool == "expect":
        expectCommands(w, words, stdin)
    elif tool == "tmux":
        at = _indexOf(words, lambda t: t == "send-keys" or t == "send")
        if at >= 0:
            typedKeys(w, words, at + 1, valueFlags)
    elif tool == "screen":
        at = _indexOf(words, lambda t: t == "stuff")
        if at >= 0:
            typedKeys(w, words, at + 1, [])
    elif tool == "concurrently":
        for p in splitArgs(words, valueFlags)["pos"]:
            carry(w, p["text"])
    elif tool == "cmake":
        at = _indexOf(words, lambda t: t == "-E")
        next_ = None if at < 0 or at + 1 >= len(words) else words[at + 1]
        if next_ is not None and next_["text"] in ("rm", "remove", "remove_directory"):
            line = [mkArg("rm")]
            if next_["text"] == "remove_directory":
                line.append(mkArg("-r"))
            quietArgs(w, line + words[at + 2:], None)
    elif (tool == "shx" or tool == "npx") and shxWords(tool, words) is not None:
        quietArgs(w, shxWords(tool, words), stdin)
    elif tool == "tar":
        for i, a in enumerate(words):
            t = a["text"]
            m = TAR_RUN_RE.search(t)
            if m is not None:
                carry(w, t[m.end():])
            elif i + 1 < len(words) and (t == "-I" or t == "--use-compress-program" or t == "--to-command" or t == "-F"):
                carry(w, words[i + 1]["text"])
            elif i + 1 < len(words) and t == "--checkpoint-action" and words[i + 1]["text"].startswith("exec="):
                carry(w, words[i + 1]["text"][5:])
    elif tool == "nix":
        # nix run nixpkgs#terraform -- destroy
        at = _indexOf(words, lambda t: t == "run" or t == "shell")
        what = None if at < 0 or at + 1 >= len(words) else words[at + 1]
        dash = _indexOf(words, lambda t: t == "--")
        cmd = _indexOf(words, lambda t: t == "-c" or t == "--command")
        if cmd > 0:
            quietArgs(w, words[cmd + 1:], stdin)
        elif what is not None and what["text"].find("#") > 0 and dash > 0:
            quietArgs(w, [mkArg(what["text"][what["text"].find("#") + 1:])] + words[dash + 1:], stdin)
    elif tool == "nix-shell":
        run = optValue(splitArgs(words, valueFlags + ["--run", "--command"])["opts"], ["--run", "--command"])
        if run is not None:
            carry(w, run["text"])
    elif tool == "cargo":
        flag = optValue(splitArgs(words, valueFlags + ["--manifest-path"])["opts"], ["--manifest-path"])
        root = "" if flag is None else flag["text"][:flag["text"].rfind("/") + 1]
        body = scriptBody(w, mkArg(root + "src/main.rs")) if len(words) > 0 and words[0]["text"] in ("run", "r", "test", "t", "build", "b") else None
        if body is not None:
            hostCode(w, tool, body)
    elif has(COMPILERS, tool):
        # a program compiled in the same call it was written in, or given on the command line: swift -e CODE
        at = _indexOf(words, lambda t: has(INLINE_FLAGS, t))
        if at >= 0 and at + 1 < len(words):
            hostCode(w, tool, words[at + 1]["text"])
        for a in words:
            body = scriptBody(w, a) if SOURCE_RE.search(a["text"]) else None
            if body is not None:
                hostCode(w, tool, body)
    elif tool == "entr":
        at = _indexOf(words, lambda t: t[:1] != "-")
        if at >= 0:
            quietArgs(w, words[at:], None)
    elif tool == "split":
        filter_ = optValue(splitArgs(words, ["--filter"])["opts"], ["--filter"])
        if filter_ is not None:
            carry(w, filter_["text"])
    elif tool == "ssh" or tool == "scp" or tool == "sftp" or tool == "rsync":
        for a in words:
            m = _SSH_RUN_RE.search(a["text"])
            if m is not None and lowerAscii(m.group(1)) != "none":
                carry(w, m.group(1))
    elif has(HOST_CODE_TOOLS, tool):
        for a in words:
            m = GDB_SHELL_RE.search(a["text"])
            if m is not None:
                carry(w, m.group(1))
            hostCode(w, tool, a["text"])
        files = splitArgs(words, valueFlags)["pos"]
        for p in files:
            body = scriptBody(w, p)
            if body is not None:
                hostCode(w, tool, body)
        if stdin is not None and stdin["text"] is not None:
            hostCode(w, tool, stdin["text"])
        elif stdin is not None and stdin["net"] != "" and len(files) == 0:
            remoteCode(w, stdin, tool)
