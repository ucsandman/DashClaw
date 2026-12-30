"""Wrappers such as sudo, and package runners such as npx.

Mirror of app/lib/engine/handlers/wrap.ts.
"""

from ..jsutil import lazyRe as _re
from ..util import COMMON_NAMES, addOnce, emit, fx, has, joinShow, joinText, mkArg, mkFlow, optHas, showTarget, subArg, toolName
from .common import ENV_SOURCE, fromHost, remoteCode

ASSIGN_RE = _re(r"^[A-Za-z_][A-Za-z0-9_]*=")
VERSION_AT_RE = _re(r"^(@?[^@]+)@[^/]*\Z")
URL_RE = _re(r"^(?:git[+])?[Hh][Tt][Tt][Pp][Ss]?://")
CODE_HOST_RE = _re(r"^(?:git[+])?https://(?:www[.])?(?:github[.]com|gitlab[.]com|bitbucket[.]org|codeload[.]github[.]com|registry[.]npmjs[.]org)/")
ELEVATORS = ["sudo", "doas"]
ARGV_ONLY = ["sudo", "doas", "command", "exec", "busybox", "env", "nohup", "nice", "ionice", "time", "timeout", "stdbuf", "caffeinate", "rtk"]


def hWrap(w, inv):
    tool = inv["tool"]
    valueFlags = inv["spec"].get("valueFlags", [])
    ex = inv["entry"].get("exec")
    skip = ex["fromPos"] if ex is not None and "fromPos" in ex else 0
    args = inv["args"]
    i = 0
    shellText = None
    lookupOnly = False
    rootShell = False
    wasEnv = w["env"]
    env = dict(wasEnv)
    while i < len(args):
        a = args[i]
        t = a["text"]
        if t == "--":
            i += 1
            break
        if len(t) > 1 and t[0] == "-" and a["flow"] is None:
            if tool == "command" and (t == "-v" or t == "-V"):
                lookupOnly = True
            if (tool == "sudo" or tool == "doas") and (t == "-i" or t == "-s" or t == "--login" or t == "--shell"):
                rootShell = True
            if tool == "sudo" and (t == "-l" or t == "-v" or t == "-k" or t == "-K" or t == "--list" or t == "--validate" or t == "-V" or t == "--version"):
                lookupOnly = True
            if (tool == "env" and (t == "-S" or t == "--split-string")) or (tool == "flock" and (t == "-c" or t == "--command")):
                shellText = args[i + 1] if i + 1 < len(args) else None
                i += 2
                continue
            if tool == "env" and t.startswith("-S") and len(t) > 2:
                shellText = subArg(a, t[2:])
                i += 1
                continue
            i += 2 if "=" not in t and has(valueFlags, t) else 1
            continue
        if ASSIGN_RE.search(t) and (tool == "env" or tool == "sudo" or tool == "doas"):
            eq = t.find("=")
            env[t[:eq]] = subArg(a, t[eq + 1:])
            i += 1
            continue
        if skip > 0:
            skip -= 1
            i += 1
            continue
        break
    rest = args[i:]
    if tool == "rtk" and len(rest) > 1 and rest[0]["text"] == "proxy":
        rest = rest[1:]
    elevated = has(ELEVATORS, tool)
    if elevated:
        addOnce(w["flags"], "privilege")
    if lookupOnly:
        emit(w, fx("read", tool + ".check", tool, joinShow(rest), "", 0, "", "checks whether a command exists" if tool == "command" else "checks sudo rights"))
        return None
    if shellText is not None:
        w["env"] = env
        flow = w["api"]["runText"](w, shellText["text"] + (" " + joinText(rest) if len(rest) > 0 else ""), "posix", inv["stdin"], inv["out"])
        w["env"] = wasEnv
        return flow
    if len(rest) == 0:
        if tool == "env":
            e = emit(w, fx("read", "env.print", "env", "", "secret", 0, "", "reads every environment variable"))
            f = mkFlow()
            f["secret"] = ENV_SOURCE
            f["secretKind"] = "env"
            f["fx"] = e
            return f
        if elevated and rootShell:
            emit(w, fx("exec", tool + ".shell", tool, "", "system", 1, "G.root_shell", "opens a shell as administrator"))
            return None
        say = inv["entry"].get("say", "")
        if say == "":
            say = "runs " + tool + " with no command"
        emit(w, fx("exec", tool + ".bare", tool, "", "", 0, "", say))
        return None
    wasSudo = w["sudo"]
    if elevated:
        w["sudo"] = True
    w["env"] = env
    first = rest[0]
    oneLine = len(rest) == 1 and not first["dyn"] and not has(ARGV_ONLY, tool) and (" " in first["text"] or "|" in first["text"] or ";" in first["text"])
    if oneLine:
        flow = w["api"]["runText"](w, first["text"], "posix", inv["stdin"], inv["out"])
    else:
        flow = w["api"]["runArgs"](w, rest, inv["stdin"], inv["out"])
    w["env"] = wasEnv
    w["sudo"] = wasSudo
    return flow


FETCH_WORDS = ["dlx", "exec", "x", "bunx"]
# first words that name a script of the project, not a program
SCRIPT_WORDS = ["run", "run-script", "test", "t", "start", "stop", "restart", "install", "i", "ci", "publish", "pack", "build", "lint", "sh", "bash", "zsh", "node", "env"]


def hRunner(w, inv):
    tool = inv["tool"]
    managed = has(["npm", "pnpm", "yarn", "bun"], tool)
    valueFlags = inv["spec"].get("valueFlags", [])
    args = inv["args"]
    i = 0
    fetched = not managed
    while i < len(args):
        t = args[i]["text"]
        if not fetched and has(FETCH_WORDS, t):
            fetched = True
            i += 1
            continue
        if t == "--":
            i += 1
            break
        if len(t) > 1 and t[0] == "-":
            if (t == "-c" or t == "--call") and i + 1 < len(args):
                return w["api"]["runText"](w, args[i + 1]["text"], "posix", inv["stdin"], inv["out"])
            i += 2 if "=" not in t and has(valueFlags, t) else 1
            continue
        break
    rest = args[i:]
    if len(rest) == 0:
        emit(w, fx("exec", tool + ".bare", tool, "", "", 0, "", "shows help for " + tool if optHas(inv["opts"], ["--version", "-v", "--help", "-h"]) else "runs " + tool + " with no package"))
        return None
    first = rest[0]
    if URL_RE.search(first["text"]) and not CODE_HOST_RE.search(first["text"]):
        # npx https://host/x.tgz: not a package from the registry
        remoteCode(w, fromHost(first["text"]), tool)
        return None
    name = first["text"]
    m = VERSION_AT_RE.search(name)
    if m is not None:
        name = m.group(1)
    eqeq = name.find("==")
    if eqeq > 0:
        name = name[:eqeq]
    bracket = name.find("[")
    if bracket > 0:
        name = name[:bracket]
    bare = toolName(name)
    # yarn test runs the script of that name, yarn drizzle-kit the program
    script = not fetched and (has(SCRIPT_WORDS, bare) or has(COMMON_NAMES, bare))
    if not script and not (first["dyn"] and first["text"][:1] == "$") and w["api"]["hasTool"](bare):
        nested = [mkArg(bare)]
        for r in rest[1:]:
            nested.append(r)
        return w["api"]["runArgs"](w, nested, inv["stdin"], inv["out"])
    if not fetched:
        emit(w, fx("exec", tool, tool, first["show"], "", 0, "", "runs the " + inv["spec"]["noun"] + " script " + showTarget(first["show"])))
        return None
    addOnce(w["flags"], "package")
    emit(w, fx("exec", tool + ".run", tool, first["show"], "", 0, "", "runs the package " + showTarget(first["show"]) + " with " + tool + (" and arguments" if len(rest) > 1 else "")))
    return None
