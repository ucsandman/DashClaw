"""Shells, interpreters, source and eval.

Mirror of app/lib/engine/handlers/interp.ts.
"""

import re

from ..jsutil import lazyRe
from ..util import addOnce, baseName, emit, fx, has, mergeFlow, mkArg, optHas, own, popParams, pushParams, sayT, showTarget, splitArgs, subArg, toolName
from .common import (
    dynamicCommand, editFile, execStdin, fromHost, heldAfterUnknown, hiddenCode, knownFlow, LETTERS_RE, obfuscationFloor, loseVerdict, pathClass, remoteCode, runBody, sayV,
)


def hSource(w, inv):
    file = inv["args"][0] if len(inv["args"]) > 0 else None
    if file is None:
        emit(w, fx("exec", "shell.source", "source", "", "", 0, "", "loads a file into the shell"))
        return None
    if file["text"] == "-" or file["text"] == "/dev/stdin":
        return execStdin(w, inv, "shell", "an interactive shell")
    lang = "powershell" if w["dialect"] == "powershell" else "posix"
    known = file["flow"]
    if known is None or (known["net"] == "" and known["text"] is None and not known["decoded"]):
        known = knownFlow(w, file)
    if known is not None and known["net"] != "":
        remoteCode(w, known, "source")
        return None
    if known is not None and known["text"] is not None:
        mark = len(w["effects"])
        w["api"]["runText"](w, known["text"], lang, None, inv["out"])
        if known["decoded"]:
            obfuscationFloor(w, mark, "source")
        elif len(w["effects"]) == mark:
            emit(w, fx("exec", "shell.source", "source", file["show"], "", 0, "", sayT("runs the commands in {target} in this shell", file["show"])))
        return None
    if known is not None and known["decoded"]:
        hiddenCode(w, "source")
        return None
    files = w["ctx"].get("files")
    body = None if files is None else own(files, file["text"])
    if body is not None:
        addOnce(w["flags"], "script_content")
        mark = len(w["effects"])
        w["api"]["runText"](w, body, lang, None, inv["out"])
        if len(w["effects"]) == mark:
            emit(w, fx("exec", "shell.source", "source", file["show"], "", 0, "", sayT("runs the commands in {target} in this shell", file["show"])))
        return None
    cls = pathClass(w, file)
    if cls == "secret" or cls == "placeholder" or "env" in baseName(file["text"]):
        emit(w, fx("read", "shell.source.env", "source", file["show"], cls, 0, "", sayT("loads environment variables from {target}", file["show"])))
        return None
    emit(w, fx("exec", "shell.source", "source", file["show"], cls, 0, "", sayT("runs the commands in {target} in this shell", file["show"])))
    return None


def hEval(w, inv):
    args = inv["args"]
    # "irm URL | iex": Invoke-Expression runs what it is piped
    if len(args) == 0 and inv["stdin"] is not None and w["dialect"] == "powershell":
        return execStdin(w, inv, "powershell", "PowerShell")
    if len(args) == 0:
        emit(w, fx("exec", "shell.eval", "eval", "", "", 0, "", "evaluates an empty command"))
        return None
    decoded = False
    for a in args:
        flow = a["flow"]
        if flow is not None and flow["decoded"]:
            decoded = True
        if a["dyn"] and (flow is None or flow["text"] is None):
            # the text comes from a program or a variable nobody set in this call
            if len(args) == 1 and heldAfterUnknown(w, a, "posix" if w["dialect"] == "cmd" else w["dialect"], inv["stdin"], inv["out"]):
                return None
            wire = own(w["files"], "&tcp")
            if flow is not None and (flow["net"] != "" or flow["decoded"]):
                dynamicCommand(w, "eval", a)
            elif wire is not None:
                emit(w, fx("exec", "net.reverse_shell", "eval", wire["net"], "network", 2, "H8.reverse_shell", "runs the commands that " + showTarget(wire["net"]) + " sends, which gives remote control of this machine"))
            else:
                emit(w, fx("exec", "shell.eval", "eval", a["show"], "dynamic", 1, "G.eval_output", "evaluates the output of another command as shell code"))
            return None
    mark = len(w["effects"])
    text = ""
    for a in args:
        text += ("" if text == "" else " ") + (a["flow"]["text"] if a["flow"] is not None and a["flow"]["text"] is not None else a["text"])
    flow = w["api"]["runText"](w, text, "posix" if w["dialect"] == "cmd" else w["dialect"], inv["stdin"], inv["out"])
    if decoded:
        obfuscationFloor(w, mark, "eval")
    return flow


def scriptNoun(noun, file):
    """"shell script " or "program ": a file run by its path without a script extension may be either."""
    return "program " if noun == "program" or PROGRAM_FILE_RE.search(file) else noun + " script "


_LAST_LINES_RE = lazyRe(r"[\r\n]+\Z")


def runFile(w, tool, script, rest, lang, noun, out):
    """Run a script file: its body when the call or the caller supplied it, else say what runs."""
    if URL_RE.search(script["text"]):
        # deno run https://host/x.ts
        remoteCode(w, fromHost(script["text"]), tool)
        return None
    source = script["flow"]
    # $p = Join-Path $dir x.ps1; & $p: the known text is the name of the file, not what is in it
    if source is not None and source["text"] is not None and source["net"] == "" and _LAST_LINES_RE.sub("", source["text"], count=1) == script["text"]:
        source = None
    if source is None or (source["net"] == "" and source["text"] is None and not source["decoded"]):
        source = knownFlow(w, script)
    if source is not None:
        if source["net"] != "":
            remoteCode(w, source, tool)
            return None
        if source["text"] is None and source["decoded"]:
            hiddenCode(w, tool)
            return None
    body = source["text"] if source is not None else None
    decoded = body is not None and source is not None and source["decoded"]
    files = w["ctx"].get("files")
    if body is None and files is not None:
        body = own(files, script["text"])
        if body is not None:
            addOnce(w["flags"], "script_content")
    if body is not None:
        mark = len(w["effects"])
        text = body
        if lang == "shell":
            flow = withParams(w, [script] + rest, lambda: runBody(w, lang, text, tool, None, out))
        else:
            flow = runBody(w, lang, text, tool, None, out)
        if decoded:
            obfuscationFloor(w, mark, tool)
        elif len(w["effects"]) == mark:
            emit(w, fx("exec", tool + ".script", tool, script["show"], "", 0, "", "runs the " + scriptNoun(noun, script["text"]) + showTarget(script["show"])))
        return flow
    if script["dyn"] and script["text"][:1] == "$":
        file = baseName(script["text"].replace("\\", "/"))
        if file == script["text"] or file == "" or "$" in file or "*" in file:
            dynamicCommand(w, tool, script)
        else:
            # "$DIR/x.py": the same as any other script nobody has shown us
            emit(w, fx("exec", tool + ".script", tool, script["show"], "dynamic", 0, "", "runs the " + scriptNoun(noun, file) + showTarget(file) + " from a folder chosen at run time"))
        return None
    cls = pathClass(w, script)
    emit(w, fx("exec", tool + ".script", tool, script["show"], cls, 0, "", "runs the " + scriptNoun(noun, script["text"]) + showTarget(script["show"]) + (" with arguments" if len(rest) > 0 else "")))
    return None


# -i, -pi, -npi.bak: switches of perl and ruby that take no value, then i.
IN_PLACE_RE = lazyRe(r"^-[acnplswW0]*i")
URL_RE = lazyRe(r"^[Hh][Tt][Tt][Pp][Ss]?://")

SHELL_VALUE = ["-o", "-O", "+o", "+O", "--rcfile", "--init-file"]

CHECK_FLAGS = {
    "shell": lazyRe(r"^-[efuvx]*n[efuvx]*\Z"),
    "php": lazyRe(r"^(?:-l|--syntax-check)\Z"),
    "ruby": lazyRe(r"^-w?c\Z"),
    "node": lazyRe(r"^(?:-c|--check)\Z"),
}


def checksOnly(w, inv, lang, noun):
    """bash -n, php -l, ruby -c, node --check: reads the code and runs none of it."""
    flag = own(CHECK_FLAGS, lang)
    args = inv["args"]
    at = -1 if flag is None else next((i for i, a in enumerate(args) if flag.search(a["text"])), -1)
    if at < 0:
        return False
    for a in args[:at]:
        if a["text"][:1] != "-" or a["text"] == "--":
            return False  # the words of a script come after it
    file = args[at + 1] if at + 1 < len(args) else None
    known = file is not None and file["text"][:1] != "-"
    emit(w, fx("read", inv["tool"] + ".check", inv["tool"], file["show"] if known else "", "", 0, "", "checks the syntax of " + (showTarget(file["show"]) if known else noun + " code") + " without running it"))
    return True


def withParams(w, params, run):
    """Run a nested shell whose $0, $1, ... are these words."""
    if len(params) == 0:
        return run()
    old = pushParams(w, params[1:])
    w["vars"]["0"] = params[0]
    flow = run()
    popParams(w, old)
    return flow


def hShell(w, inv):
    args = inv["args"]
    if checksOnly(w, inv, "shell", "shell"):
        return None
    i = 0
    cmd = None
    script = None
    wantCmd = False
    fromStdin = False
    while i < len(args):
        a = args[i]
        t = a["text"]
        if a["flow"] is None or t[:1] == "-":
            if t == "--":
                i += 1
                break
            if t == "-c" or t == "--command" or (LETTERS_RE.search(t) and "c" in t):
                wantCmd = True
                i += 1
                continue
            # "bash -s -- --yes": the script comes on standard input and the words after it are its arguments
            if LETTERS_RE.search(t) and "s" in t:
                fromStdin = True
            if has(SHELL_VALUE, t):
                i += 2
                continue
            if len(t) > 1 and (t[0] == "-" or t[0] == "+"):
                i += 1
                continue
        break
    if i < len(args):
        if wantCmd:
            cmd = args[i]
        elif not fromStdin:
            script = args[i]
    if not fromStdin and optHas(inv["opts"], ["--version", "--help"]) and cmd is None and script is None:
        emit(w, fx("read", inv["tool"] + ".info", inv["tool"], "", "", 0, "", "shows the shell version or help"))
        return None
    if cmd is not None:
        cflow = cmd["flow"]
        if cmd["dyn"] and (cflow is None or cflow["text"] is None) and cmd["text"][:1] == "$":
            if heldAfterUnknown(w, cmd, "posix", inv["stdin"], inv["out"]):
                return None
            dynamicCommand(w, inv["tool"], cmd)
            return None
        mark = len(w["effects"])
        text = cflow["text"] if cflow is not None and cflow["text"] is not None else cmd["text"]
        flow = withParams(w, args[i + 1:], lambda: w["api"]["runText"](w, text, "posix", inv["stdin"], inv["out"]))
        if cflow is not None and cflow["decoded"]:
            obfuscationFloor(w, mark, inv["tool"])
        elif len(w["effects"]) == mark:
            emit(w, fx("exec", inv["tool"] + ".inline", inv["tool"], "", "", 0, "", "runs an empty shell command"))
        return flow
    if script is not None and script["text"] != "-" and script["text"] != "/dev/stdin":
        return runFile(w, inv["tool"], script, args[i + 1:], "shell", "shell", inv["out"])
    # "bash -s -- a b": the words left are the arguments of the script on standard input
    rest = args[i:] if fromStdin else []
    return withParams(w, [] if len(rest) == 0 else [mkArg(inv["tool"])] + rest, lambda: execStdin(w, inv, "shell", "an interactive shell"))


# tool: [language, noun, code flags..., '|', flags that take a value...]
INTERP = {
    "python": ["python", "Python", "-c", "|", "-W", "-X", "-Q", "--check-hash-based-pycs"],
    "node": ["node", "Node", "-e", "--eval", "-p", "--print", "|", "-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--inspect-port", "--env-file", "--max-old-space-size", "--input-type", "--title"],
    "deno": ["node", "Deno", "|"],
    "zx": ["node", "zx", "-e", "--eval", "|", "--shell", "--prefix", "--postfix", "--cwd", "--ext"],
    "tsx": ["node", "TypeScript", "-e", "--eval", "-p", "--print", "|", "-r", "--require", "--import", "--tsconfig", "-C", "--conditions"],
    "ts-node": ["node", "TypeScript", "-e", "--eval", "-p", "--print", "|", "-r", "--require", "-P", "--project", "-O", "--compiler-options"],
    "bun": ["node", "Bun", "-e", "--eval", "-p", "--print", "|", "-r", "--preload", "--cwd", "--config"],
    "ruby": ["ruby", "Ruby", "-e", "|", "-r", "-I", "-C", "-E", "-K", "-W", "-x", "-F"],
    "perl": ["perl", "Perl", "-e", "-E", "|", "-I", "-M", "-m", "-F", "-x", "-C", "-0"],
    "php": ["php", "PHP", "-r", "|", "-d", "-c", "-z", "-S", "-t", "-B", "-R", "-E", "-F"],
}

DENO_SUBS = {
    "test": "runs the Deno tests", "fmt": "formats code with Deno", "lint": "lints code with Deno", "check": "type checks code with Deno", "task": "runs a Deno task",
    "install": "installs dependencies with Deno", "add": "installs dependencies with Deno", "cache": "downloads dependencies", "compile": "compiles a Deno program", "repl": "starts Deno",
    "info": "shows module information", "doc": "shows documentation", "bench": "runs Deno benchmarks", "upgrade": "upgrades Deno", "init": "creates a Deno project", "serve": "runs a Deno server",
    "publish": "publishes a package to JSR", "remove": "removes a dependency", "uninstall": "removes a dependency", "coverage": "reports test coverage", "types": "prints Deno type definitions",
    "vendor": "copies dependencies into the project", "jupyter": "runs the Deno Jupyter kernel", "completions": "prints shell completions", "lsp": "starts the Deno language server",
}

DENO_READS = ["test", "check", "lint", "info", "doc", "types", "coverage", "completions"]


def gluedAt(t, codeFlags, valueFlags, python):
    """Where the value starts in a cluster such as "-e'code'", "-ne'code'" or "-mhttp.server"; 0 when nothing is glued on."""
    if len(t) < 3 or t[1] == "-":
        return 0
    for k in range(1, len(t) - 1):
        c = t[k]
        if has(codeFlags, "-" + c) or (python and c == "m"):
            return k + 1
        if has(valueFlags, "-" + c) or not ("a" <= c <= "z" or "A" <= c <= "Z" or "0" <= c <= "9"):
            return 0
    return 0


GLUED_LANGS = ["python", "ruby", "perl", "php"]

PROGRAM_FILE_RE = lazyRe(r"[.](?:exe|com|msi|bin|run|appimage)\Z", re.IGNORECASE)
PRINTS_RE = lazyRe(r"print|say|puts|write|\$<|(?:^|[^a-z])p[ (]")
READS_INPUT_RE = lazyRe(r"stdin|STDIN|(?:^|[^A-Za-z0-9_])input\(|readFileSync\(0|/dev/fd/0|php://input|gets|<>")
SYSTEM_CALL_RE = lazyRe(r"system|popen|subprocess|child_process|execSync|spawn|shell_exec|passthru")


def hInterp(w, inv):
    tool = inv["tool"]
    stdin = inv["stdin"]
    out = inv["out"]
    api = w["api"]
    effects = w["effects"]
    row = own(INTERP, tool)
    conf = ["", inv["spec"]["noun"], "|"] if row is None else row
    lang = conf[0]
    noun = conf[1]
    bar = conf.index("|")
    codeFlags = conf[2:bar]
    valueFlags = conf[bar + 1:]
    args = inv["args"][:]
    if checksOnly(w, inv, lang, noun):
        return None
    i = 0
    ran = False
    inPlace = False
    empties = False
    script = None
    said = None
    mark = len(effects)
    if tool == "deno":
        sub = args[0]["text"] if len(args) > 0 else ""
        if sub == "eval":
            split = splitArgs(args[1:], ["--ext", "--config", "-c", "--import-map", "--env-file"])
            for p in split["pos"]:
                ran = True
                said = mergeFlow(said, api["runCode"](w, "node", p["text"], "deno", stdin, out))
            if ran and len(effects) == mark:
                emit(w, fx("exec", "deno.eval", "deno", "", "", 0, "", "runs inline Deno code"))
            if ran:
                return said
        if sub == "run":
            i = 1
        else:
            say = own(DENO_SUBS, sub)
            if say is not None:
                publish = sub == "publish" and not optHas(inv["opts"], ["--dry-run"])
                emit(w, fx("read" if has(DENO_READS, sub) else "exec", "deno." + sub, "deno", "", "", 1 if publish else 0, "G.publish" if publish else "", say))
                return None
    while i < len(args):
        a = args[i]
        t = a["text"]
        if t == "--":
            i += 1
            # curl x | php -- --install-dir=bin: the words are for the script on standard input
            if i < len(args) and (lang != "php" or stdin is None):
                script = args[i]
            break
        if t == "-":
            i += 1
            break
        if t[:1] == "-" and has(GLUED_LANGS, lang):
            cut = gluedAt(t, codeFlags, valueFlags, lang == "python")
            if cut > 0:
                args[i:i + 1] = [mkArg(t[:cut]), subArg(a, t[cut:])]
                continue
        if len(t) > 1 and t[0] == "-" and a["flow"] is None:
            bundleCode = t[1] != "-" and LETTERS_RE.search(t) and has(codeFlags, "-" + t[-1])
            if has(codeFlags, t) or bundleCode:
                if (lang == "perl" or lang == "ruby") and "i" in t and t[1] != "-":
                    inPlace = True
                code = args[i + 1] if i + 1 < len(args) else None
                # perl -i -ne '': nothing is printed, so every file ends up empty
                bundles = "".join(x["text"] for x in args[:i + 1] if LETTERS_RE.search(x["text"]))
                if code is not None and not code["dyn"] and "n" in bundles and "p" not in bundles and not PRINTS_RE.search(code["text"]):
                    empties = True
                i += 2
                if code is not None:
                    ran = True
                    cflow = code["flow"]
                    if code["dyn"] and code["text"][:1] == "$" and (cflow is None or cflow["text"] is None):
                        dynamicCommand(w, tool, code)
                    else:
                        before = len(effects)
                        said = mergeFlow(said, api["runCode"](w, lang, cflow["text"] if cflow is not None and cflow["text"] is not None else code["text"], tool, stdin, out))
                        if cflow is not None and cflow["decoded"]:
                            obfuscationFloor(w, before, tool)
                        opaque = any(e["rule"] == "G.dynamic_code" or e["rule"] == "N.dynamic_command" for e in effects[before:])
                        if stdin is not None and (stdin["net"] != "" or stdin["text"] is not None or stdin["decoded"]) and opaque and READS_INPUT_RE.search(code["text"]):
                            # curl x | python -c "exec(sys.stdin.read())": the code is what comes in
                            execStdin(w, inv, "shell" if SYSTEM_CALL_RE.search(code["text"]) else lang, noun)
                continue
            if tool == "python" and (t == "-m" or (LETTERS_RE.search(t) and t.endswith("m"))):
                mod = args[i + 1] if i + 1 < len(args) else None
                if mod is None:
                    break
                rest = args[i + 2:]
                # python -m git_filter_repo is git-filter-repo
                name = toolName(mod["text"])
                dashed = name.replace("_", "-")
                known = name if api["hasTool"](name) else dashed if api["hasTool"](dashed) else ""
                if not (mod["dyn"] and mod["text"][:1] == "$") and known != "":
                    return api["runArgs"](w, [mkArg(known)] + rest, stdin, out)
                emit(w, fx("exec", "python.module", tool, mod["show"], "", 0, "", "runs the Python module " + showTarget(mod["show"]) + (" with arguments" if len(rest) > 0 else "")))
                return None
            if (lang == "perl" or lang == "ruby") and IN_PLACE_RE.search(t):
                inPlace = True
            if "=" not in t and has(valueFlags, t):
                i += 2
            else:
                i += 1
            continue
        script = a
        break
    if ran:
        if inPlace:
            for p in args[i:]:
                if empties:
                    lost = loseVerdict(w, p, False, True)
                    emit(w, fx("destroy", "fs.empty", tool, p["show"], lost["cls"], lost["v"]["level"], lost["v"]["rule"], sayV(lost["v"], "empties", p["show"])))
                    continue
                editFile(w, p, tool)
        if len(effects) == mark:
            emit(w, fx("exec", tool + ".inline", tool, "", "", 0, "", "runs inline " + noun + " code"))
        return said
    if script is not None:
        rest = args[i + 1:]
        name = toolName(script["text"])
        dynamic = script["dyn"] and script["text"][:1] == "$"
        files = w["ctx"].get("files")
        if name != tool and not dynamic and script["flow"] is None and api["hasTool"](name) and (files is None or own(files, script["text"]) is None):
            # python manage.py flush, ruby bin/rails db:drop, node node_modules/.bin/prisma
            return api["runArgs"](w, [mkArg(name)] + rest, stdin, out)
        return runFile(w, tool, script, rest, lang, noun, out)
    if stdin is not None:
        return execStdin(w, inv, lang, noun)
    emit(w, fx("exec", tool + ".repl", tool, "", "", 0, "", "shows the " + noun + " version or help" if optHas(inv["opts"], ["--version", "-V", "-v", "--help", "-h"]) else "starts " + noun))
    return None
