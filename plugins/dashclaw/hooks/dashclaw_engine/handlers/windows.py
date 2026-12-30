"""PowerShell and cmd started as programs.

Mirror of app/lib/engine/handlers/windows.ts.
"""

from ..jsutil import lazyRe as _re
from ..util import emit, fx, joinText, lowerAscii
from .common import dynamicCommand, execStdin, heldAfterUnknown, hiddenCode, obfuscationFloor
from .decode import decodeBase64raw, utf16le
from .interp import runFile

PS_VALUE_PARAMS = ["executionpolicy", "windowstyle", "workingdirectory", "configurationname", "inputformat", "outputformat", "version", "settingsfile", "custompipename"]

SWITCHES = ["/c", "/k", "/r", "//c", "//k", "//r"]

_TWO_SLASHES_RE = _re(r"^//[A-Za-z?]+\Z")


def oneSlash(a):
    return dict(a, text=a["text"][1:], show=a["text"][1:]) if _TWO_SLASHES_RE.search(a["text"]) else a


def psParamIs(name, full):
    return len(name) > 0 and full.startswith(name)


def hWinShell(w, inv):
    tool = inv["tool"]
    args = inv["args"]
    if tool == "cmd":
        for i in range(len(args)):
            t = lowerAscii(args[i]["text"])
            if t in SWITCHES:
                # Git Bash writes //c for /c, and doubles the slash of every switch after it
                rest = [oneSlash(a) for a in args[i + 1:]] if t.startswith("//") else args[i + 1:]
                if len(rest) == 0:
                    break
                return w["api"]["runText"](w, joinText(rest), "cmd", inv["stdin"], inv["out"])
        emit(w, fx("exec", "cmd.interactive", tool, "", "", 0, "", "starts a Windows command prompt"))
        return None
    i = 0
    while i < len(args):
        a = args[i]
        t = lowerAscii(a["text"])
        if t[:1] != "-" and t[:1] != "/":
            break
        name = t[1:]
        if psParamIs(name, "encodedcommand") or name == "ec":
            payload = args[i + 1] if i + 1 < len(args) else None
            bytes_ = None if payload is None or payload["dyn"] else decodeBase64raw(payload["text"])
            if bytes_ is None:
                hiddenCode(w, tool)
                return None
            mark = len(w["effects"])
            w["api"]["runText"](w, utf16le(bytes_), "powershell", inv["stdin"], inv["out"])
            obfuscationFloor(w, mark, tool)
            return None
        if psParamIs(name, "command"):
            rest = args[i + 1:]
            if len(rest) == 0:
                break
            one = rest[0]
            if len(rest) == 1 and one["dyn"] and one["text"][:1] == "$" and (one["flow"] is None or one["flow"]["text"] is None):
                if not heldAfterUnknown(w, one, "powershell", inv["stdin"], inv["out"]):
                    dynamicCommand(w, tool, one)
                return None
            if one["text"] == "-":
                i = len(args)
                break
            return w["api"]["runText"](w, joinText(rest), "powershell", inv["stdin"], inv["out"])
        if psParamIs(name, "file"):
            file = args[i + 1] if i + 1 < len(args) else None
            return None if file is None else runFile(w, tool, file, args[i + 2:], "powershell", "PowerShell", inv["out"])
        takesValue = name == "ep" or name == "wd" or name == "w" or name == "ex"
        for p in PS_VALUE_PARAMS:
            if len(name) > 1 and psParamIs(name, p):
                takesValue = True
        i += 2 if takesValue else 1
    if i < len(args):
        first = args[i]
        if lowerAscii(first["text"]).endswith(".ps1"):
            return runFile(w, tool, first, args[i + 1:], "powershell", "PowerShell", inv["out"])
        return w["api"]["runText"](w, joinText(args[i:]), "powershell", inv["stdin"], inv["out"])
    if inv["stdin"] is not None:
        return execStdin(w, inv, "powershell", "PowerShell")
    emit(w, fx("exec", tool + ".interactive", tool, "", "", 0, "", "starts PowerShell"))
    return None
