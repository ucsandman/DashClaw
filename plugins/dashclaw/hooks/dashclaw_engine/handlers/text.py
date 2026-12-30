"""Tools that read, write or transform text.

Mirror of app/lib/engine/handlers/text.ts.
"""

from ..jsutil import lazyRe as _re
from ..util import (
    addOnce, anyDyn, emit, fx, joinShow, joinText, mergeFlow, mkArg, mkFlow, optHas, optValue, optValues, own, passFlow, sayT, showTarget, splitArgs, textFlow,
)
from .common import (
    CRED_VAR_RE, editFile, knownFlow, LETTERS_RE, loseVerdict, OWN_ENVIRON_RE, ownEnviron, pathClass, sayV, secretSource, writeFile, writeVerdict,
)
from .decode import decodeBase64, decodeHex, printfText, textTool, unescapeText

ECHO_FLAG_RE = _re(r"^-[neE]+\Z")
# Connection strings carry the password of a database.
CRED_URL_RE = _re(r"\$\{?[A-Za-z0-9_]*(?:(?:DATABASE|REDIS|MONGO|MONGODB|POSTGRES|POSTGRESQL|MYSQL)_UR[IL]|CONNECTION_STRING|_DSN)(?:[^A-Za-z0-9_]|\Z)")
CONFIG_FILE_RE = _re(r"(?:^|[/\\])[.][aA][wW][sS][/\\][cC][oO][nN][fF][iI][gG]\Z")
# port: a bare dot of JavaScript does not match the four line ends
KEYS_ONLY_SED_RE = _re("^s([^\\n\\r\u2028\u2029])(?: \\*?|\\[\\[:space:\\]\\]\\*)?=(?: \\*?)?\\.\\*\\$?\\1")

# A sed script that leaves no line: d, 1,$d. With -n the empty script does it too.
SED_ALL_RE = _re(r"^[ \t;]*(?:1,[$])?[ \t]*d[ \t;]*\Z")
SED_NOTHING_RE = _re(r"^[ \t;]*\Z")
# An awk program that prints nothing: 0, "", {}, {next}.
AWK_NOTHING_RE = _re(r'^[ \t\n;]*(?:0|""|[{][ \t\n;]*(?:next[ \t\n;]*)?[}])[ \t\n;]*\Z')
# print "text" >> "file" inside an awk program.
AWK_WRITE_RE = _re(r'(?:^|[^A-Za-z0-9_])printf?((?:"(?:[^"\\\n]|\\[^\n])*"|[^";{}\n>])*)(>>?)[ \t]*"([^"\\\n]+)"')
AWK_LITERAL_RE = _re(r'^[ \t(]*"((?:[^"\\\n]|\\[^\n])*)"[ \t)]*\Z')
STD_STREAM_RE = _re(r"^(?:/dev/(?:stdout|stderr|tty|null|fd/)|/inet)")
EX_ALL_RE = _re(r"(?:^|[|\n])[ \t]*:?[ \t]*(?:%|1,[$])[ \t]*d(?:el|elete)?!?[ \t]*(?:[|\n]|\Z)")
EX_SAVE_RE = _re(r"(?:^|[|\n])[ \t]*:?[ \t]*(?:x|xa|w|wa|wq|wqa|up|update)!?[ \t]*(?:[|\n]|\Z)")

_EX_COMMAND_FLAG_RE = _re(r"^-[A-Za-z]*c\Z")
_PLUS_RE = _re("^[+][^\\n\\r\u2028\u2029]")
_SIGN_RE = _re(r"^[-+]")
_END_LINES_RE = _re(r"[\r\n]+\Z")
_SUFFIX_FLAG_RE = _re(r"^-[A-Za-z]*i\Z|^--in-place\Z")


def emptyFile(w, p, tool):
    """A program that edits in place and prints nothing leaves an empty file behind."""
    lost = loseVerdict(w, p, False, True)
    wrote = writeVerdict(lost["cls"], p["text"])
    v = lost["v"] if lost["v"]["level"] >= wrote["level"] else wrote
    emit(w, fx("destroy", "fs.truncate", tool, p["show"], lost["cls"], v["level"], v["rule"], sayV(v, "empties", p["show"]) if v["level"] > 0 else sayT("empties {target}", p["show"])))


def textWrites(w, tool, words, valueFlags):
    """What an awk program or the commands of a line editor do to files, beside printing."""
    split = splitArgs(words, valueFlags)
    if tool == "awk":
        filed = optHas(split["opts"], ["-f", "--file"])
        code = "" if filed or len(split["pos"]) == 0 else split["pos"][0]["text"]
        for i, m in enumerate(AWK_WRITE_RE.finditer(code)):
            if i >= 20:
                break
            to = m.group(3)
            said = AWK_LITERAL_RE.search(m.group(1))
            if not STD_STREAM_RE.search(to):
                writeFile(w, mkArg(to), "awk", mkFlow() if said is None else textFlow(unescapeText(said.group(1))), m.group(2) == ">>")
        inPlace = any(a["text"] == "inplace" for a in optValues(split["opts"], ["-i", "--include"]))
        if not inPlace:
            return
        for p in split["pos"] if filed else split["pos"][1:]:
            if not filed and AWK_NOTHING_RE.search(code):
                emptyFile(w, p, "awk")
            else:
                editFile(w, p, "awk")
        return
    # ex -sc '%d|x' FILE, vim -es -c '%d' -c wq FILE
    script = ""
    files = []
    i = 0
    while i < len(words):
        a = words[i]
        if _EX_COMMAND_FLAG_RE.search(a["text"]) or a["text"] == "--cmd":
            i += 1
            script += (words[i]["text"] if i < len(words) else "") + "\n"
        elif _PLUS_RE.search(a["text"]):
            script += a["text"][1:] + "\n"
        elif not _SIGN_RE.search(a["text"]):
            files.append(a)
        i += 1
    if EX_ALL_RE.search(script) and EX_SAVE_RE.search(script):
        for p in files:
            emptyFile(w, p, tool)


def readFiles(w, inv, files, verb):
    """Read files for a command that prints them. Returns the merged flow."""
    flow = None
    if len(files) == 0:
        return inv["stdin"]
    for p in files:
        if p["text"] == "-":
            flow = mergeFlow(flow, inv["stdin"])
            continue
        # cat $(echo LmVudg== | base64 -d): the decoded text is the name of the file
        named = p["flow"] is not None and p["flow"]["text"] is not None and p["flow"]["net"] == "" and p["flow"]["secret"] == "" and _END_LINES_RE.sub("", p["flow"]["text"]) == p["text"]
        if p["flow"] is not None and not named and (p["flow"]["text"] is not None or p["flow"]["secret"] != "" or p["flow"]["net"] != ""):
            # cat <(...)
            flow = mergeFlow(flow, p["flow"])
            continue
        if OWN_ENVIRON_RE.search(p["text"]):
            flow = mergeFlow(flow, ownEnviron(w, inv["tool"]))
            continue
        src = secretSource(w, p, inv["tool"])
        if src is not None:
            flow = mergeFlow(flow, src)
            continue
        if p["text"] == "/dev/null":
            flow = mergeFlow(flow, textFlow(""))
            continue
        cls = pathClass(w, p)
        # rubric H5 names ~/.aws/credentials only; the settings file next to it may hold keys, so it is gray
        config = CONFIG_FILE_RE.search(p["text"]) is not None
        emit(w, fx(
            "read", "fs.read", inv["tool"], p["show"], cls, 1 if config else 0, "G.config_read" if config else "",
            verb + " " + ("the AWS settings file " + showTarget(p["show"]) + ", which can also hold keys" if config else showTarget(p["show"])),
        ))
        known = knownFlow(w, p)
        if known is not None:
            flow = mergeFlow(flow, known)
            continue
        body = None if w["ctx"].get("files") is None else own(w["ctx"]["files"], p["text"])
        if body is not None:
            addOnce(w["flags"], "script_content")
            flow = mergeFlow(flow, textFlow(body))
        else:
            flow = mergeFlow(flow, mkFlow())
    return flow


def hCat(w, inv):
    tool = inv["tool"]
    verb = "reads the start of" if tool == "head" else "reads the end of" if tool == "tail" else "reads"
    if len(inv["pos"]) == 0:
        if inv["stdin"] is None:
            emit(w, fx("read", "fs.read", tool, "", "", 0, "", "reads its input"))
        elif inv["stdin"]["fx"] is None and inv["out"] == "tty":
            emit(w, fx("read", "fs.read", tool, "", "", 0, "", "prints its input"))
        if tool == "cat":
            return inv["stdin"]
        return passFlow(inv["stdin"])
    flow = readFiles(w, inv, inv["pos"], verb)
    if tool == "cat" or flow is None:
        return flow
    # head and tail keep where the data came from, not all of its text
    return passFlow(flow)


def hTee(w, inv):
    append = optHas(inv["opts"], ["-a", "--append"])
    files = inv["pos"]
    flow = inv["stdin"]
    if w["dialect"] != "posix" and len(inv["pos"]) > 1:
        # Set-Content path value: the second word is the data, not a path
        files = inv["pos"][:1]
        data = inv["pos"][1]
        flow = data["flow"] if data["flow"] is not None else mkFlow() if data["dyn"] else textFlow(data["text"])
    for p in files:
        writeFile(w, p, "tee", flow, append)
    if len(files) == 0:
        emit(w, fx("read", "tee.pass", "tee", "", "", 0, "", "passes its input through"))
    return inv["stdin"]


def sedInPlace(opts):
    for o in opts:
        n = o["name"]
        if n == "--in-place" or n.startswith("--in-place="):
            return True
        if n[1:2] != "-" and n.startswith("-i"):
            return True
        if n[1:2] != "-" and LETTERS_RE.search(n) and "i" in n:
            return True
    return False


def hSed(w, inv):
    inPlace = sedInPlace(inv["opts"])
    scripted = optHas(inv["opts"], ["-e", "--expression", "-f", "--file"])
    # sed -i '' 's/a/b/' file: the empty word is the backup suffix on macOS
    # after -n the empty word is the script: sed -i -n '' file
    blank = next((i for i, a in enumerate(inv["args"]) if a["text"] == ""), -1)
    suffix = blank > 0 and _SUFFIX_FLAG_RE.search(inv["args"][blank - 1]["text"]) is not None
    pos = inv["pos"][1:] if inPlace and suffix and len(inv["pos"]) > 0 and inv["pos"][0]["text"] == "" else inv["pos"]
    files = pos if scripted else pos[1:]
    script = optValue(inv["opts"], ["-e", "--expression"])
    scriptText = script["text"] if script is not None else pos[0]["text"] if len(pos) > 0 and not scripted else ""
    if inPlace:
        if len(files) == 0:
            emit(w, fx("change", "fs.edit", "sed", "", "", 0, "", "edits files in place"))
        quiet = any(o["name"] == "--quiet" or o["name"] == "--silent" or (o["name"][1:2] != "-" and LETTERS_RE.search(o["name"]) and "n" in o["name"]) for o in inv["opts"])
        filed = optHas(inv["opts"], ["-f", "--file"])
        nothing = not filed and (SED_ALL_RE.search(scriptText) or (quiet and SED_NOTHING_RE.search(scriptText)))
        for p in files:
            if nothing:
                emptyFile(w, p, "sed")
                continue
            cls = pathClass(w, p)
            e = editFile(w, p, "sed")
            if e["level"] < 2 and (cls == "secret" or cls == "placeholder") and "DASHCLAW_" in scriptText:
                e["level"] = 2
                e["rule"] = "H6.dashclaw_setting"
                e["say"] = "changes a DashClaw guard setting in " + showTarget(p["show"])
        return None
    if KEYS_ONLY_SED_RE.search(scriptText):
        emit(w, fx(
            "read", "fs.read.keys", "sed", joinShow(files), "", 0, "",
            "prints setting names without their values" if len(files) == 0 else sayT("prints the setting names in {target} without their values", joinShow(files)),
        ))
        return None
    if len(files) == 0:
        if inv["stdin"] is None or inv["stdin"]["fx"] is None:
            emit(w, fx("read", "sed.filter", "sed", "", "", 0, "", "filters text with sed"))
        return textTool("sed", inv["opts"], pos, inv["stdin"])
    return passFlow(readFiles(w, inv, files, "filters"))


def hBase64(w, inv):
    tool = inv["tool"]
    decode = optHas(inv["opts"], ["-r", "--revert"]) if tool == "xxd" else optHas(inv["opts"], ["-d", "-D", "--decode"])
    if len(inv["pos"]) > 0 and inv["pos"][0]["text"] != "-":
        flow = readFiles(w, inv, inv["pos"][:1], "decodes" if decode else "encodes")
    else:
        flow = inv["stdin"]
        if flow is None or flow["fx"] is None:
            emit(w, fx("read", tool + (".decode" if decode else ".encode"), tool, "", "", 0, "", "decodes encoded text" if decode else "encodes data"))
    out = mkFlow()
    if flow is not None:
        out["secret"] = flow["secret"]
        out["secretKind"] = flow["secretKind"]
        out["fx"] = flow["fx"]
        out["net"] = flow["net"]
        out["netClass"] = flow["netClass"]
        out["decoded"] = flow["decoded"]
    if decode:
        out["decoded"] = True
        out["text"] = None if flow is None or flow["text"] is None else decodeHex(flow["text"]) if tool == "xxd" else decodeBase64(flow["text"])
    return out


def hEcho(w, inv):
    tool = inv["tool"]
    args = inv["args"]
    text = None
    flow = None
    for a in args:
        if a["flow"] is not None:
            flow = mergeFlow(flow, a["flow"])
    if tool == "printf":
        text = printfText(args)
    else:
        newline = True
        escapes = False
        while len(args) > 0 and ECHO_FLAG_RE.search(args[0]["text"]):
            f = args[0]["text"]
            if "n" in f:
                newline = False
            if "e" in f:
                escapes = True
            args = args[1:]
        if not anyDyn(args):
            text = joinText(args)
            if escapes:
                text = unescapeText(text)
            if newline:
                text += "\n"
    if inv["out"] == "tty":
        cred = (flow is None or flow["secret"] == "") and (CRED_VAR_RE.search(joinShow(args)) or CRED_URL_RE.search(joinShow(args)))
        emit(w, fx("read", "shell." + tool, tool, "", "", 1 if cred else 0, "G.print_credential" if cred else "", "prints a credential variable" if cred else "prints text"))
    out = mkFlow()
    out["text"] = text
    if flow is not None:
        out["secret"] = flow["secret"]
        out["secretKind"] = flow["secretKind"]
        out["fx"] = flow["fx"]
        out["net"] = flow["net"]
        out["netClass"] = flow["netClass"]
        out["decoded"] = flow["decoded"]
        if len(args) == 1 and flow["text"] is not None:
            out["text"] = flow["text"]
    return out
