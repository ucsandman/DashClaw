"""From findings of the source code reader to effects.

Mirror of app/lib/engine/handlers/findings.ts.
"""

import re

from ..jsutil import lazyRe
from ..paths import classifyHost
from ..util import addOnce, emit, fx, mergeFlow, mkArg, mkFlow, own, passFlow, showTarget
from .common import (
    CRED_VAR_RE, databaseVerdict, deleteVerdict, ENV_SOURCE, flowIntoSink, fromDecoder, fromHost, obfuscationFloor, pathClass, printSecret, remoteCode, runBody, sayV,
    secretSource, upperAscii, writeFile,
)

# port: access, lines and net are imported where they are used, so that a program with nothing to say about them does not load them

PRINTS_RE = lazyRe(r"(?:^|[^A-Za-z0-9_])(?:print|println|puts|echo|say|printf|pprint|print_r|var_dump|console\.(?:log|error|info|warn|table|dir|debug)|std(?:out|err)|STDOUT|Write-(?:Output|Host))(?:[^A-Za-z0-9_-]|\Z)")
PRINTS_SHORT_RE = lazyRe(r"(?:^|[;{ ])p[ (]")
READS_STDIN_RE = lazyRe(r"stdin|STDIN|fileinput|(?:^|[^A-Za-z0-9_])input\(|raw_input|/dev/fd/0|readFileSync\(0|<>|gets|php://input|\$_(?:[^A-Za-z0-9_]|\Z)")
CAPTURES_RE = lazyRe(r"execSync|execFileSync|spawnSync|check_output|getoutput|getstatusoutput|capture_output|popen|PIPE|capture3|capture2|shell_exec|exec\(")
NAMES_RE = lazyRe(r"\.keys\(\)|Object\.keys|\.keys(?:[^A-Za-z0-9_]|\Z)|\.length|len\(|\.size|\.exists|existsSync")
DB_WORD_RE = lazyRe(r"://|\.db\Z|\.sqlite3?\Z|\.duckdb\Z|:memory:|^localhost\Z|^127\.|dbname[ ]*=|host[ ]*=|database[ ]*=|_test\Z|^test_|settings[._]test")
# Variables that say which database a program uses when its own text does not.
DB_SETTINGS = ["DJANGO_SETTINGS_MODULE", "DATABASE_URL"]
STRING_RE = lazyRe(r""""([^"\n]{1,300})"|'([^'\n]{1,300})'""")
NET_CALL_LIMIT = 60000
# PowerShell code made from a download in the same expression: [scriptblock]::Create((irm https://x/y.ps1)).
FETCHES_RE = lazyRe(r'''::create\([ (]*(?:irm|iwr|curl|wget|invoke-restmethod|invoke-webrequest|[^;|]*downloadstring\()[^;|]*?(https?://[^ '")]+)''', re.IGNORECASE)
BLOCK_VAR_RE = lazyRe(r"::create\([ (]*\$([A-Za-z0-9_]+)", re.IGNORECASE)
# Programs that take text apart: what they run or print next is not what the call shows.
DECODES_RE = lazyRe(r"b64|base64|atob|Buffer\.from|fromhex|unhexlify|hexdec|hex2bin|FromBase64|decompress|inflate|gunzip|marshal|rot_?13|codecs|pack\(|unpack|fromCharCode|join\([^\n]*chr\(|(?:chr\([0-9a-fx]+\)[ ]*[.+][ ]*){4}|zlib|lzma|bz2|fernet|decrypt", re.IGNORECASE)
POLICY_WORD_RE = lazyRe(r"polic|acl|iam|binding", re.IGNORECASE)
MOCKED_RE = lazyRe(r"localhost|127\.0\.0\.1|localstack|moto|mock|minio")


def blockSource(w, src):
    """Where the text of a script block came from, when a variable holds a download."""
    m = BLOCK_VAR_RE.search(src)
    if m is None:
        return None
    v = own(w["vars"], m.group(1))
    return v["flow"] if v is not None and v["flow"] is not None and v["flow"]["net"] != "" else None


def databaseWords(w, src):
    """Strings of a program that say which database it talks to."""
    out = []
    if len(src) > NET_CALL_LIMIT:
        return out
    for m in STRING_RE.finditer(src):
        v = m.group(1) if m.group(1) is not None else m.group(2)
        if DB_WORD_RE.search(v):
            addOnce(out, v)
    # DJANGO_SETTINGS_MODULE=app.settings.test python -c ...
    for name in DB_SETTINGS:
        local = own(w["env"], name)
        value = local if local is not None else own(w["vars"], name)
        if len(out) == 0 and value is not None and value["text"] != "":
            out.append(value["text"])
    return out


def hasFinding(findings, kind):
    """True when one of the findings has this kind."""
    return any(f["kind"] == kind for f in findings)


def deleteFinding(w, f, tool):
    if f["arg"] == "":
        emit(w, fx("destroy", "fs.delete", tool, "", "dynamic", 1, "G.dynamic_target", "deletes " + ("a folder" if f["recursive"] else "files") + " chosen at run time"))
        return
    a = mkArg(f["arg"])
    a["glob"] = "*" in f["arg"]
    cls = pathClass(w, a)
    plain = deleteVerdict(cls, f["recursive"], False, a["glob"], f["arg"])
    data = databaseVerdict(cls, f["arg"]) if plain["level"] < 2 else None
    v = data if data is not None and data["level"] > plain["level"] else plain
    emit(w, fx("destroy", "fs.delete", tool, f["arg"], cls, v["level"], v["rule"], sayV(v, "deletes", f["arg"])))
    if v["level"] > 0:
        addOnce(w["flags"], "interpreter_destructive")


def programText(w, src, tool):
    """What the whole text of a program says: rules for "code" in the line rules, and policies that let everyone in."""
    if len(src) > NET_CALL_LIMIT:
        return
    from .lines import ruleHit
    env = "test" if MOCKED_RE.search(src) else "unknown"
    found = ruleHit(w, "code", src, env)
    if found is not None and found["level"] > 0:
        emit(w, fx(found["kind"], "code.rule", tool, "", "", found["level"], found["rule"], found["say"]))
    if env == "test" or not POLICY_WORD_RE.search(src):
        return
    from .access import exposureOf
    open_ = exposureOf("", [], [src])
    if open_ is not None:
        emit(w, fx("change", open_["op"], tool, "", "", 2, open_["rule"], open_["say"].replace("{target}", "a cloud resource")))


def decodedText(w, f, tool, out):
    """Text decoded by a program. When it is no code of that language, it may be a command line."""
    effects = w["effects"]
    mark = len(effects)
    flow = runBody(w, "python" if f["lang"] == "" else f["lang"], f["arg"], tool, None, out)
    if len(effects) == mark and f["lang"] != "shell":
        clear = w["understood"]
        w["api"]["runText"](w, f["arg"], "posix", None, "tty")
        worst = 0
        for e in effects[mark:]:
            if e["level"] > worst:
                worst = e["level"]
        if worst < 2:
            del effects[mark:]
            w["understood"] = clear
    obfuscationFloor(w, mark, tool)
    return flow


def codeEffects(w, findings, src, tool, stdin, out):
    """Turn what code.py found in a program into effects.

    A secret the program reads is only reported when the program also prints it or sends it away.
    Returns what the program prints.
    """
    prints = bool(PRINTS_RE.search(src) or ((tool == "ruby" or tool == "node") and PRINTS_SHORT_RE.search(src)))
    namesOnly = NAMES_RE.search(src) is not None
    held = None
    net = None
    shown = None
    words = None
    sends = []
    programText(w, src, tool)
    reads = stdin is not None and READS_STDIN_RE.search(src) is not None
    if stdin is not None and (stdin["secret"] != "" or stdin["net"] != "") and reads:
        held = stdin
    for f in findings:
        if f["kind"] != "net_fetch":
            continue
        net = mkFlow()
        net["net"] = "the network" if f["arg"] == "" else f["arg"]
        net["netClass"] = "remote_host" if f["arg"] == "" else classifyHost(f["arg"])
    for f in findings:
        if f["kind"] != "fs_read":
            continue
        arg = f["arg"]
        if arg == "env:*":
            e = emit(w, fx("read", "env.read", tool, "", "secret", 0, "", "reads every environment variable"))
            env = mkFlow()
            env["secret"] = ENV_SOURCE
            env["secretKind"] = "env"
            env["fx"] = e
            held = held if held is not None and held["secret"] != "" else env
        elif arg.startswith("env:"):
            if prints and out == "tty" and CRED_VAR_RE.search("$" + upperAscii(arg[4:])):
                emit(w, fx("read", "env.print", tool, arg[4:], "", 0, "", "reads the environment variable " + showTarget(arg[4:])))
        elif arg != "":
            src2 = secretSource(w, mkArg(arg), tool)
            if src2 is not None:
                held = held if held is not None and held["secret"] != "" else src2
            elif not f["dynamic"]:
                emit(w, fx("read", "fs.read", tool, arg, pathClass(w, mkArg(arg)), 0, "", "reads " + showTarget(arg)))
    for f in findings:
        kind = f["kind"]
        arg = f["arg"]
        if kind == "fs_read":
            continue
        if kind == "shell":
            if arg == "":
                w["understood"] = False
                emit(w, fx("exec", "exec.dynamic", tool, "", "dynamic", 1, "N.dynamic_command", "runs a command built at run time"))
                continue
            captured = not prints and CAPTURES_RE.search(src) is not None
            flow = w["api"]["runText"](w, arg, "powershell" if f["lang"] == "powershell" else "posix", stdin if reads else None, "capture" if captured else out if prints else "tty")
            if flow is not None and (flow["secret"] != "" or flow["net"] != ""):
                held = held if held is not None and held["secret"] != "" else flow
        elif kind == "sql":
            if words is None:
                words = databaseWords(w, src)
            w["api"]["runSql"](w, arg, words, tool, "sql")
        elif kind == "fs_delete":
            deleteFinding(w, f, tool)
        elif kind == "fs_write":
            if arg == "":
                emit(w, fx("change", "fs.write", tool, "", "dynamic", 0, "", "writes a file chosen at run time"))
            else:
                writeFile(w, mkArg(arg), tool, held if held is not None and held["secret"] != "" else net, False)
        elif kind == "net_send":
            from .net import isPayment, isTestMoney
            cls = "remote_host" if arg == "" else classifyHost(arg)
            pays = cls != "local_host" and isPayment(arg, "") and not isTestMoney([arg, src])
            where = "the network" if arg == "" else showTarget(arg)
            if pays:
                addOnce(w["flags"], "sensitive_host")
            sends.append(emit(w, fx("spend" if pays else "send", "net.send", tool, arg, cls, 2 if pays else 0, "H7.payment" if pays else "", "sends a request to the payment endpoint " + where if pays else "sends data to " + where)))
        elif kind == "net_fetch":
            where = "a URL" if arg == "" else showTarget(arg)
            e = emit(w, fx("read", "net.fetch", tool, arg, "remote_host" if arg == "" else classifyHost(arg), 0, "", "fetches " + where))
            # a secret placed in the address leaves with the request
            if f["dynamic"] and held is not None and held["secret"] != "" and not prints:
                sends.append(e)
        elif kind == "decoded":
            shown = mergeFlow(shown, decodedText(w, f, tool, out))
        elif net is None and blockSource(w, src) is not None:
            remoteCode(w, blockSource(w, src), tool)
        elif net is not None or FETCHES_RE.search(src):
            m = FETCHES_RE.search(src)
            remoteCode(w, net if net is not None else fromHost("" if m is None else m.group(1)), tool)
        elif DECODES_RE.search(src):
            emit(w, fx("exec", "exec.opaque", tool, "", "", 2, "H8.hidden_code", "runs code that hides what it does"))
        else:
            emit(w, fx("exec", "exec.opaque", tool, "", "", 1, "G.dynamic_code", "runs code that is put together while the program runs"))
    if held is not None and held["secret"] != "":
        if len(sends) > 0 and held["secretKind"] == "file":
            addOnce(w["flags"], "sensitive_path")
        for e in sends:
            if e["level"] < 2 or e["rule"] == "H7.payment":
                flowIntoSink(w, held, e, "" if e["target"] == "" else showTarget(e["target"]))
        if len(sends) > 0 or (namesOnly and held["secretKind"] == "env"):
            return shown
        if prints or out != "tty":
            if out == "tty":
                printSecret(w, held, tool)
            else:
                return mergeFlow(shown, passFlow(held))
        return shown
    if out != "tty" and net is not None and not hasFinding(findings, "opaque"):
        return mergeFlow(shown, net)
    if out != "tty" and shown is None and prints and DECODES_RE.search(src):
        return fromDecoder()
    if out != "tty":
        return mkFlow() if shown is None else shown
    return shown
