"""Last resort sentences: engine-spec/programs.json. Mirror of app/lib/engine/handlers/programs.ts.

Runs only when no table and no handler knows the command. It can add a sentence
for a command that would otherwise be "not known", it never touches an effect
that is already there, and it returns False whenever part of the call says that
the command may do something else than its name promises.

  cmdlets   PowerShell cmdlets with a sentence of their own
  nouns     what a cmdlet noun stands for: the verb gives the rest
  programs  small programs that do one thing, whatever their arguments are
  patterns  the same for a family of program names
  code      programs of that list that also take source text as an argument

An entry is [kind, say] or [kind, say, level, rule].
"""

import re

from ..specdata import table as specTable
from ..util import emit, fx, has, lowerAscii, mkArg, own, showTarget, textFlow, toolName
from .common import pathClass, writeFile

# port: a hook is a new process for every call, so the table and the family patterns are read on first use
_table = None
_patterns = None

# The approved verbs that only read or shape data, and how a sentence starts with them.
READ_VERBS = {
    "get": "reads {n}", "find": "searches for {n}", "search": "searches for {n}", "test": "checks {n}", "measure": "measures {n}", "compare": "compares {n}",
    "resolve": "looks up {n}", "wait": "waits for {n}",
}
# Verbs that say enough about a noun nobody listed.
OPEN_READS = ["get", "find", "search", "measure", "compare", "resolve"]
# The approved verbs that change something. What they change is named, how far it goes is not known: a warning.
CHANGE_VERBS = {
    "set": "changes {n}", "new": "creates {n}", "add": "adds {n}", "update": "updates {n}", "register": "registers {n}", "enable": "turns on {n}", "rename": "renames {n}",
    "import": "imports {n}", "export": "exports {n}", "connect": "connects to {n}", "restore": "restores {n}", "copy": "copies {n}", "move": "moves {n}", "save": "saves {n}",
    "publish": "publishes {n}", "install": "installs {n}", "mount": "mounts {n}", "edit": "edits {n}", "grant": "grants access to {n}", "repair": "repairs {n}",
    "optimize": "optimizes {n}", "resume": "resumes {n}", "restart": "restarts {n}", "start": "starts {n}", "push": "pushes {n}", "limit": "limits {n}", "initialize": "prepares {n}",
}
# The approved verbs that take something away or stop it.
DESTROY_VERBS = {
    "remove": "removes {n}", "clear": "clears {n}", "uninstall": "uninstalls {n}", "disable": "turns off {n}", "stop": "stops {n}", "unregister": "unregisters {n}",
    "reset": "resets {n}", "revoke": "revokes {n}", "dismount": "unmounts {n}", "disconnect": "disconnects from {n}", "suspend": "suspends {n}", "block": "blocks {n}",
}
# Changes that need a listed noun: the verb alone does not say what is started, sent or let in.
CLOSED_CHANGES = ["start", "restart", "connect", "push", "publish", "install", "import", "export", "limit", "initialize", "repair", "optimize"]

CMDLET_RE = re.compile(r"^([a-z]+)-([a-z][a-z0-9]*)\Z", re.ASCII)
WRITTEN_CMDLET_RE = re.compile(r"^[A-Z][A-Za-z]*-[A-Z][A-Za-z0-9]*\Z", re.ASCII)
# Nouns whose reading is a harm of its own, and nouns of attack tools.
TOUCHY_NOUN_RE = re.compile(r"cred|secret|passw|hash|token|ticket|keystroke|keylog|lsa|^sam|dump|vault|^system\Z|shell|exploit|inject|cookie|browser|spoof|payload|bypass|kerbero|roast|screenshot|backdoor|persist|malicious|aadint", re.ASCII)
# Parameters that make a reading cmdlet act: a file it writes, a repair, a script it runs.
ACTING_PARAM_RE = re.compile(r"^-(?:out|destination|dest|export|repair|remediate|fix|enable|disable|reset|remove|delete|clear|set|scriptblock|command|filepath|action|install|save|update|download)", re.ASCII)
PREVIEW_PARAMS = ["-whatif", "-whatif:$true", "-?"]
# Effects after which any name may stand for code that came from somewhere else.
FOREIGN_OP_RE = re.compile(r"^(?:exec[.](?:remote_script|decoded|dynamic|hidden)|shell[.](?:eval|script)|eval[.]|powershell[.]script|source)", re.ASCII)
FOREIGN_FILE_RE = re.compile(r"[/\\$]|[.]ps(?:m|d)?1\Z", re.ASCII)

HELP_WORDS = ["--help", "-help", "-?", "/?", "help"]
VERSION_WORDS = ["--version", "-version", "version"]
# Places a small program has no business with. When one is named, its one sentence is not the whole story.
TOUCHY_CLASSES = ["secret", "credential", "guard", "startup", "device", "githook", "vcs", "home_top"]
PATHISH_RE = re.compile(r"[/.~\\]", re.ASCII)
# An argument that hands a program a command of its own to run.
HANDS_CODE_RE = re.compile(r"(?:^|[^A-Za-z0-9_.])(?:ba|z|da|k|c|tc|fi)?sh(?:[^A-Za-z0-9_.-]|\Z)|[Ss]ystem[ ]?\(|exec[ ]?\(|exec[ ]|spawn|popen|`|\$\(", re.ASCII)
# The same for a program that takes code of its own, "fzf --bind 'enter:execute(rm {})'": any common command counts.
COMMAND_RE = re.compile(r"(?:^|[^A-Za-z0-9_.-])(?:rm|mv|dd|curl|wget|nc|ncat|python[0-9.]*|perl|ruby|node|sudo|eval|exec|execute|execute-silent|become|kill|chmod|git|docker|kubectl)[ (]", re.ASCII)
# "--list-services": the program only lists something, whatever its sentence says.
LIST_FLAG_RE = re.compile(r"^--(?:list|show|dump|print|describe|check|dry-run|simulate)(?:-[a-z-]+)?\Z", re.ASCII)
# Of the programs that take code, those whose standard input is text to show or to pick from.
STDIN_IS_DATA = ["fzf", "peco", "gum", "dialog", "feh", "cowsay"]
SHADOW_DELETE_RE = re.compile(r"(?:^|\n)[ \t]*delete[ \t]+shadows", re.ASCII)
# Source text handed to an interpreter, which this file does not read.
CODE_FLAGS = ["-e", "-E", "-c", "-i", "-r", "-f", "--eval", "--execute", "--exec", "--command", "--print", "-p", "-pe", "-ne"]
# Flags that make a program that only reads change something as well.
WRITE_FLAG_RE = re.compile(r"^--?(?:write|fix|in-?place|delete|remove|set|update|refactor|upload|kill|clear|reset|apply|install)", re.ASCII)
BLOCK_PARAMS = ["-scriptblock", "-action", "-expression", "-initializationscript", "-script", "-filterscript", "-process", "-begin", "-end"]
# Flags that hand a program something to run.
RUN_FLAG_RE = re.compile(r"^--?(?:exec(?:ute)?|shell|command|cmd|eval|script|hook|run-command|[a-z]+-script|on-[a-z-]+|post-[a-z-]+|pre-[a-z-]+)(?:=|\Z)", re.ASCII)
# Parameters that make a cmdlet work on another machine.
REMOTE_PARAMS = ["-computername", "-cn", "-cimsession", "-session", "-hostname", "-vmname"]
PATCH_TOOLS = ["apply_patch", "applypatch", "apply-patch"]
PATCH_FILE_RE = re.compile(r"^[*]{3} (Update File|Add File|Delete File|Move to): ([^ ][^\r\n]*[^ \r]|[^ \r])[ \r]*\Z", re.ASCII)
SUB_WORD_RE = re.compile(r"^[a-z][a-z0-9:_-]*\Z", re.ASCII)


def programTable():
    # port: the constant TABLE, kept after the first call
    global _table
    if _table is None:
        table = specTable("programs")
        _table = {
            "cmdlets": table["cmdlets"] if table is not None and "cmdlets" in table else {},
            "code": table["code"] if table is not None and "code" in table else [],
            "nouns": table["nouns"] if table is not None and "nouns" in table else {},
            "patterns": table["patterns"] if table is not None and "patterns" in table else [],
            "programs": table["programs"] if table is not None and "programs" in table else {},
        }
    return _table


def programPatterns():
    # port: the constant PATTERNS, kept after the first call. "$" of the table is "\Z" here.
    global _patterns
    if _patterns is None:
        _patterns = []
        for p in programTable()["patterns"]:
            _patterns.append(re.compile(p[0][:-1] + r"\Z" if p[0].endswith("$") else p[0], re.ASCII))
    return _patterns


def programRow(tool):
    """The row of a program: by its name, else by the family its name belongs to."""
    row = own(programTable()["programs"], tool)
    if row is not None:
        return row
    patterns = programPatterns()
    for i in range(len(patterns)):
        p = programTable()["patterns"][i]
        if patterns[i].search(tool):
            return [p[1], p[2]]
    return None


def emitRow(w, op, tool, row):
    level = row[2] if len(row) > 2 else 0
    rule = row[3] if len(row) > 3 else ""
    # A change this table warns about is not promised to be reversible, so it is an 'exec'.
    kind = "exec" if level > 0 and row[0] == "change" else row[0]
    emit(w, fx(kind, op, tool, "", "", level, rule, row[1]))
    return True


def definedHere(w, lower):
    """True when the call itself gives the name a meaning: its body decides, not its name."""
    for name in w["funcs"]:
        if lowerAscii(name) == lower:
            return True
    return False


def loadedCode(w):
    """True when the call ran or loaded code that may have defined the name."""
    for e in w["effects"]:
        if FOREIGN_OP_RE.search(e["op"]):
            return True
        if e["tool"] == "import-module" and FOREIGN_FILE_RE.search(e["target"]):
            return True
        if e["tool"] == "install-module":
            return True
    return False


def actingParam(args):
    for a in args:
        if a["block"] is not None:
            return True
        if not a["quoted"] and ACTING_PARAM_RE.search(lowerAscii(a["text"])):
            return True
    return False


def hasParam(args, names):
    for a in args:
        if not a["quoted"] and has(names, lowerAscii(a["text"])):
            return True
    return False


def runBlocks(w, args):
    """The script blocks a cmdlet is given run sooner or later: "Register-ArgumentCompleter -ScriptBlock { ... }"."""
    for a in args:
        if a["block"] is not None:
            w["api"]["runArgs"](w, [a], None, "tty")


def unreadBlock(args):
    """True when a cmdlet is given code by name, "-ScriptBlock $code": nobody read it."""
    for i in range(len(args) - 1):
        value = args[i + 1]
        if has(BLOCK_PARAMS, lowerAscii(args[i]["text"])) and value["block"] is None and value["dyn"]:
            return True
    return False


def cmdletRow(w, op, noun, row, args):
    """A row of the cmdlet table, corrected by the parameters that change what every cmdlet does."""
    said = row
    if hasParam(args, REMOTE_PARAMS):
        said = row[:]
        said[1] = row[1].replace("this computer", "the named computer", 1)
    emitRow(w, op, "powershell", said)
    runBlocks(w, args)
    if hasParam(args, ["-restart"]):
        if noun == "computer":
            emit(w, fx("exec", "power", "powershell", "", "", 2, "H9.power", "restarts the computer"))
        else:
            emit(w, fx("exec", "power", "powershell", "", "", 1, "G.power", "restarts the computer when that is needed"))
    return True


def nounWritten(name):
    """ "PSBreakpoint" as written, for a noun nobody listed."""
    return name[name.find("-") + 1:]


def cmdletSentence(w, name, lower, args):
    m = CMDLET_RE.search(lower)
    if m is None:
        return False
    verb = m.group(1)
    noun = m.group(2)
    row = own(programTable()["cmdlets"], lower)
    known = own(programTable()["nouns"], noun)
    read = own(READ_VERBS, verb)
    change = own(CHANGE_VERBS, verb)
    destroy = own(DESTROY_VERBS, verb)
    if row is None and read is None and change is None and destroy is None:
        return False
    op = "cmdlet." + verb + "." + noun
    if row is not None or known is not None:
        for a in args:
            if not has(PREVIEW_PARAMS, lowerAscii(a["text"])):
                continue
            emit(w, fx("read", op, "powershell", "", "", 0, "", "previews " + name + " without changing anything"))
            return True
    if unreadBlock(args):
        return False
    if row is not None:
        return cmdletRow(w, op, noun, row, args)
    if known is None and (TOUCHY_NOUN_RE.search(noun) or loadedCode(w)):
        return False
    what = nounWritten(name) + " information with " + name if known is None else known
    if read is not None:
        if known is None and not has(OPEN_READS, verb):
            return False
        if actingParam(args):
            return False
        emit(w, fx("read", op, "powershell", "", "", 0, "", read.replace("{n}", what, 1)))
        return True
    if known is None and change is not None and has(CLOSED_CHANGES, verb):
        return False
    thing = nounWritten(name) + " with " + name if known is None else known
    if change is None:
        emit(w, fx("destroy", op, "powershell", "", "", 1, "N.cmdlet_change", destroy.replace("{n}", thing, 1)))
    else:
        emit(w, fx("exec", op, "powershell", "", "", 1, "N.cmdlet_change", change.replace("{n}", thing, 1)))
    runBlocks(w, args)
    return True


def asksForHelp(args):
    """ "tool --help", "tool sub --version": the program is asked about itself and nothing else."""
    if len(args) == 0 or len(args) > 4:
        return ""
    last = args[-1]["text"]
    for i in range(len(args) - 1):
        a = args[i]
        if a["dyn"] or not SUB_WORD_RE.search(a["text"]):
            return ""
    if has(HELP_WORDS, last) or (len(args) == 1 and last == "-h"):
        return "help"
    if has(VERSION_WORDS, last) and (len(args) == 1 or last != "version"):
        return "version"
    return ""


def programSentence(w, name, args, stdin):
    tool = toolName(name)
    row = programRow(tool)
    if row is None:
        return False
    if stdin is not None and (stdin["secret"] != "" or stdin["net"] != "" or stdin["decoded"]):
        return False
    code = has(programTable()["code"], tool)
    piped = stdin["text"] if stdin is not None and stdin["text"] is not None else ""
    if tool == "diskshadow" and SHADOW_DELETE_RE.search(lowerAscii(piped)):
        emit(w, fx("destroy", "diskshadow.delete", tool, "", "", 2, "H1.backup_delete", "deletes Windows shadow copy backups"))
        return True
    if (code and stdin is not None and not has(STDIN_IS_DATA, tool)) or HANDS_CODE_RE.search(piped):
        return False
    lists = "list" in row[1] or "show" in row[1] or "check" in row[1]
    for a in args:
        if a["block"] is not None or HANDS_CODE_RE.search(a["text"]):
            return False
        if code and (has(CODE_FLAGS, a["text"]) or COMMAND_RE.search(a["text"])):
            return False
        if RUN_FLAG_RE.search(a["text"]) or (LIST_FLAG_RE.search(a["text"]) and (not lists or a["text"].startswith("--list-"))):
            return False
        if row[0] == "read" and WRITE_FLAG_RE.search(a["text"]):
            return False
        if a["flow"] is not None and (a["flow"]["secret"] != "" or a["flow"]["net"] != ""):
            return False
        eq = a["text"].find("=")
        word = a["text"][eq + 1:] if a["text"][:1] == "-" and eq > 0 else a["text"]
        if word == "" or word[:1] == "-" or a["dyn"] or not PATHISH_RE.search(word):
            continue
        cls = pathClass(w, {"text": word, "show": word, "dyn": False, "glob": a["glob"], "quoted": a["quoted"], "flow": None, "block": None, "items": None})
        if has(TOUCHY_CLASSES, cls) or (cls == "system" and row[0] != "read"):
            return False
    return emitRow(w, tool, tool, row)


def helpSentence(w, tool, args):
    """A known program with no entry for these words, asked only for its help or version
    ("vault -v", "dotnet --help"). False when it is asked for anything else.
    """
    asked = asksForHelp(args)
    if asked == "" and len(args) == 1 and has(["-v", "-V"], args[0]["text"]):
        asked = "version"
    if asked == "":
        return False
    emit(w, fx("read", tool + "." + asked, tool, "", "", 0, "", "shows help for " + tool if asked == "help" else "shows the version of " + tool))
    return True


def patchFiles(w, tool, args, stdin):
    """apply_patch, the edit command of coding agents: the patch text names each file it
    touches. Every file gets the verdict of a write or a delete. False when no text is there.
    """
    text = stdin["text"] if stdin is not None and stdin["text"] is not None else ""
    if text == "" and len(args) == 1 and not args[0]["dyn"]:
        text = args[0]["text"]
    if "*** Begin Patch" not in text:
        return False
    lines = text.split("\n")
    found = 0
    for i in range(len(lines)):
        m = PATCH_FILE_RE.search(lines[i])
        if m is None:
            continue
        act = m.group(1)
        file = mkArg(m.group(2))
        found += 1
        if act == "Delete File":
            w["api"]["runArgs"](w, [mkArg("rm"), file], None, "")
            continue
        added = []
        for k in range(i + 1, len(lines)):
            line = lines[k]
            if line.startswith("*** "):
                break
            if line.startswith("+"):
                added.append(line[1:])
        flow = textFlow("\n".join(added))
        if act == "Add File":
            writeFile(w, file, tool, flow, False)
            continue
        e = writeFile(w, file, tool, flow, True)
        e["say"] = e["say"].replace("appends to ", "writes to " if act == "Move to" else "changes ", 1)
    return found > 0


def describeUnknown(w, name, args, stdin):
    """Say what an unknown command does when its name tells. False when nothing true can be said."""
    lower = lowerAscii(name)
    if definedHere(w, lower):
        return False
    if w["dialect"] == "powershell" or WRITTEN_CMDLET_RE.search(name):
        if cmdletSentence(w, name, lower, args):
            return True
    if has(PATCH_TOOLS, toolName(name)) and patchFiles(w, toolName(name), args, stdin):
        return True
    asked = asksForHelp(args) if SUB_WORD_RE.search(toolName(name)) else ""
    if asked != "":
        emit(w, fx("exec", "exec." + asked, toolName(name), "", "", 0, "", "asks `" + showTarget(name) + "` for its help text" if asked == "help" else "asks `" + showTarget(name) + "` for its version"))
        return True
    return programSentence(w, name, args, stdin)
