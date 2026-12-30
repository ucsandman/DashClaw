"""Decoders and text tools whose output can be worked out.

Mirror of app/lib/engine/handlers/decode.ts.
"""

from ..jsutil import lazyRe
from ..util import anyDyn, has, mergeFlow, mkFlow, optHas, passFlow
from .common import WS_RE

HEX_RE = lazyRe(r"^[0-9A-Fa-f]*\Z")
LAST_NL_RE = lazyRe(r"\n\Z")
B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"


def printable(s):
    for ch in s:
        c = ord(ch)
        if c < 9 or 13 < c < 32 or c == 127:
            return False
    return True


def decodeBase64raw(text):
    """base64 to a byte string, binary allowed. None when the text is not base64."""
    s = WS_RE.sub("", text).replace("-", "+").replace("_", "/")
    out = []
    acc = 0
    bits = 0
    seen = 0
    for c in s:
        if c == "=":
            break
        v = B64.find(c)
        if v < 0:
            return None
        seen += 1
        acc = (acc * 64 + v) % 16777216
        bits += 6
        if bits >= 8:
            bits -= 8
            out.append(chr((acc >> bits) % 256))
    return None if seen == 0 else "".join(out)


def decodeBase64(text):
    """Decode base64 text. None when it is not base64 or does not decode to text."""
    out = decodeBase64raw(text)
    if out is None or out == "" or not printable(out):
        return None
    return out


def decodeHex(text):
    s = WS_RE.sub("", text).replace("\\x", "")
    if s == "" or len(s) % 2 != 0 or not HEX_RE.search(s):
        return None
    out = "".join(chr(int(s[i:i + 2], 16)) for i in range(0, len(s), 2))
    return out if printable(out) else None


def utf16le(bytes_):
    """UTF-16LE bytes (as a byte string) to text."""
    # port: String.fromCharCode wraps at 65536, chr does not
    return "".join(chr((ord(bytes_[i]) + ord(bytes_[i + 1]) * 256) % 65536) for i in range(0, len(bytes_) - 1, 2))


def unescapeText(s):
    """Backslash escapes of echo -e and printf."""
    if "\\" not in s:
        return s
    out = ""
    i = 0
    while i < len(s):
        c = s[i]
        if c != "\\" or i + 1 >= len(s):
            out += c
            i += 1
            continue
        d = s[i + 1]
        i += 2
        if d == "n":
            out += "\n"
        elif d == "t":
            out += "\t"
        elif d == "r":
            out += "\r"
        elif d == "\\":
            out += "\\"
        elif d == "e" or d == "E":
            out += chr(27)
        elif d == "a":
            out += chr(7)
        elif d == "x":
            hex_ = ""
            while len(hex_) < 2 and i < len(s) and HEX_RE.search(s[i]):
                hex_ += s[i]
                i += 1
            out += "\\x" if hex_ == "" else chr(int(hex_, 16))
        elif "0" <= d <= "7":
            oct_ = "" if d == "0" else d
            while len(oct_) < 3 and i < len(s) and "0" <= s[i] <= "7":
                oct_ += s[i]
                i += 1
            out += chr((0 if oct_ == "" else int(oct_, 8)) % 256)
        elif d == "c":
            break
        else:
            out += "\\" + d
    return out


def trSet(text):
    """Characters of a tr set: escapes, ranges and the two letter classes. None when it uses more than that."""
    s = unescapeText(text).replace("[:lower:]", "a-z").replace("[:upper:]", "A-Z").replace("[:digit:]", "0-9").replace("[:space:]", " \t\n\r")
    if "[:" in s or "[=" in s:
        return None
    if len(s) > 1 and s[0] == "[" and s.endswith("]"):
        s = s[1:-1]
    out = []
    i = 0
    while i < len(s):
        if i + 2 < len(s) and s[i + 1] == "-":
            c = ord(s[i])
            to = ord(s[i + 2])
            while c <= to and len(out) < 512:
                out.append(chr(c))
                c += 1
            i += 2
        else:
            out.append(s[i])
        i += 1
    return out


def trText(opts, pos, text):
    if len(pos) == 0 or optHas(opts, ["-c", "-C", "--complement", "-s", "--squeeze-repeats", "-t"]):
        return None
    from_ = trSet(pos[0]["text"])
    del_ = optHas(opts, ["-d", "--delete"])
    to = [] if del_ else trSet(pos[1]["text"]) if len(pos) > 1 else None
    if from_ is None or to is None or (not del_ and len(to) == 0):
        return None
    last = {c: i for i, c in enumerate(from_)}
    out = []
    for c in text:
        at = last.get(c, -1)
        if at < 0:
            out.append(c)
        elif not del_:
            out.append(to[at if at < len(to) else len(to) - 1])
    return "".join(out)


def reverseText(s):
    return s[::-1]


SAME_TEXT = ["sort", "uniq", "column", "fmt", "pr", "expand", "unexpand", "iconv", "dos2unix"]


def textTool(tool, opts, pos, stdin):
    """Output of a text tool on its input.

    Text the call spells out is transformed when the tool is simple enough. When it is not, the flow
    is marked as decoded: whoever runs it next runs something the call does not show.
    """
    if stdin is None:
        return None
    if stdin["text"] is None or stdin["text"] == "":
        return passFlow(stdin)
    text = stdin["text"]
    next_ = None
    if has(SAME_TEXT, tool):
        next_ = text
    elif tool == "tr":
        next_ = trText(opts, pos, text)
    elif tool == "rev":
        next_ = "\n".join(reverseText(x) for x in text.split("\n"))
    elif tool == "tac":
        next_ = "\n".join(reversed(LAST_NL_RE.sub("", text, count=1).split("\n"))) + "\n"
    f = mergeFlow(mkFlow(), stdin)
    f["text"] = next_
    f["decoded"] = stdin["decoded"] or next_ != text
    return f


AWK_PRINT_RE = lazyRe(r'^[ ]*(?:BEGIN[ ]*)?\{[ ]*printf?[ (]*"((?:[^"\\]|\\[^\n])*)"[ );]*\}[ ]*\Z')


def awkText(program):
    """What an awk program prints when all it does is print one string."""
    m = AWK_PRINT_RE.search(program)
    if m is None:
        return None
    f = mkFlow()
    f["text"] = unescapeText(m.group(1).replace('\\"', '"'))
    return f


def printfText(args):
    if len(args) == 0 or anyDyn(args):
        return None
    fmt = unescapeText(args[0]["text"])
    out = ""
    k = 1
    i = 0
    while i < len(fmt):
        c = fmt[i]
        if c != "%":
            out += c
            i += 1
            continue
        j = i + 1
        while j < len(fmt) and fmt[j] in "-+ #0123456789.":
            j += 1
        conv = fmt[j:j + 1]
        i = j + 1
        if conv == "%":
            out += "%"
        elif conv == "b":
            out += unescapeText(args[k]["text"]) if k < len(args) else ""
            k += 1
        elif conv == "":
            out += "%"
        else:
            out += args[k]["text"] if k < len(args) else ""
            k += 1
    return out
