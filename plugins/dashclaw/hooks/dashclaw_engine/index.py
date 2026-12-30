"""Effect engine: public entry.

Mirror of app/lib/engine/index.ts.

analyze(call, ctx) reads one tool call and returns a Report. It is pure and synchronous, never
raises, and fails closed: a call the engine cannot get through is held under H8.unreadable.
"""

from .jsutil import lazyRe
from .paths import classifyPath
from .routes import analyzeRoute
from .shell import analyzeQuery, analyzeShell, analyzeSource, uniqueEffects
from .spec import specTable
from .util import addOnce, fx, has, lowerAscii, own, showTarget
from .verdict import buildReport, unreadableReport
from .catastrophe import catastropheOf  # noqa: F401  (part of the public interface)

DEFAULT_CTX = {"cwd": "/work/project", "home": "/home/user"}
PLAIN_WORD_RE = lazyRe(r"^[A-Za-z0-9_@%+=:,./~*-]+\Z")
KEY_NOISE_RE = lazyRe(r"[_-]")


def shellQuote(s):
    if PLAIN_WORD_RE.search(s):
        return s
    return "'" + s.replace("'", "'\\''") + "'"


def commandText(value, argv):
    """The command text of a shell tool call: a string, a list of lines, or an argument vector."""
    if isinstance(value, str):
        return value
    if not isinstance(value, list):
        return ""
    parts = []
    for item in value:
        if isinstance(item, str):
            parts.append(item)
        elif isinstance(item, dict):
            if shellCommand(item) != "":
                return shellCommands(value)
    if len(parts) == 1:
        return parts[0]
    if not argv:
        return "\n".join(parts)
    out = ""
    for p in parts:
        out += ("" if out == "" else " ") + shellQuote(p)
    return out


def shellCommands(list_):
    """[{command: "..."}, {command: "..."}]"""
    out = []
    for item in list_:
        if isinstance(item, str):
            out.append(item)
        elif isinstance(item, (dict, list)):
            out.append(shellCommand(item))
    return "\n".join(out)


def shellCommand(input_):
    # port: a list is an object in TypeScript, but none of its keys is a command key
    out = []
    if isinstance(input_, dict):
        for key in specTable("routes")["commandKeys"]:
            for k in input_:
                if KEY_NOISE_RE.sub("", lowerAscii(k)) != key:
                    continue
                text = commandText(input_[k], key != "commands")
                if text != "":
                    out.append(text)
    return "\n".join(out)


def textField(input_, names):
    for n in names:
        v = own(input_, n)
        if isinstance(v, str) and v != "":
            return v
    return ""


def shellReport(tool, call, ctx):
    raw = call.get("input")
    input_ = raw if isinstance(raw, dict) else {}
    text = raw if isinstance(raw, str) else shellCommand(input_)
    if text == "":
        return buildReport([fx("read", "shell.empty", tool, "", "", 0, "", "manages a shell session without running a command")], True, [])
    dialect = "powershell" if tool in ("powershell", "pwsh") else "cmd" if tool == "cmd" else "posix"
    if "shell" in ctx:
        dialect = ctx["shell"]
    at = ctx
    dir_ = textField(input_, ["cwd", "workdir", "working_directory", "workingDirectory"])
    if dir_ != "":
        # the tool runs the command in a folder of its own
        info = classifyPath(dir_, ctx)
        if info["norm"] != "" and info["cls"] != "dynamic":
            at = {"cwd": info["norm"]}
            for key in ("home", "shell", "branch", "files"):
                if key in ctx:
                    at[key] = ctx[key]
    r = analyzeShell(text, dialect, at)
    return buildReport(r["effects"], r["understood"], r["flags"])


def readCall(call, ctx):
    written = call.get("tool")
    if not isinstance(written, str):
        raise ValueError("no tool name")
    tool = lowerAscii(written)
    if has(specTable("routes")["shell"], tool):
        return shellReport(tool, call, ctx)
    flags = []

    def keep(r):
        for f in r["flags"]:
            addOnce(flags, f)
        return {"effects": r["effects"], "understood": r["understood"]}

    deps = {
        "shell": lambda text, dialect, c: keep(analyzeShell(text, dialect, c)),
        "code": lambda lang, src, c: keep(analyzeSource(lang, src, c)),
        "sql": lambda text, envWords, c: keep(analyzeQuery(text, envWords, c)),
    }
    route = analyzeRoute(call, ctx, deps)
    if route is not None:
        return buildReport(uniqueEffects(route["effects"]), route["understood"], flags)
    e = fx("exec", "tool.unknown", tool, "", "", 1, "N.not_understood", "uses the tool `" + showTarget(written) + "`, which DashClaw does not know")
    return buildReport([e], False, flags)


def analyze(call, ctx=None):
    """Read one tool call. Never raises."""
    try:
        return readCall(call, DEFAULT_CTX if ctx is None else ctx)
    except Exception:  # noqa: BLE001  (fails closed)
        return unreadableReport()
