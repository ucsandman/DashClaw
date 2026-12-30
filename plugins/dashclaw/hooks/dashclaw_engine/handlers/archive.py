"""Archives, compression and openssl.

Mirror of app/lib/engine/handlers/archive.ts.
"""

from ..jsutil import lazyRe as _re
from ..paths import classifyHost
from ..util import baseName, emit, fx, has, joinShow, lowerAscii, mergeFlow, mkArg, mkFlow, optHas, optValue, passFlow, sayT, showTarget
from .common import LETTERS_RE, flowIntoSink, joinPath, knownFlow, pathClass, putFile, remoteCode, sayV, secretSource, taintTree, writeFile, writeVerdict


# port: most calls that load this file need none of these, so their files are loaded on first use
def decodeBase64(text):
    from .decode import decodeBase64 as real

    return real(text)


def holdsSecret(w, a, cls):
    from .files import holdsSecret as real

    return real(w, a, cls)


def removeSources(w, tool, sources, dir_):
    from .files import removeSources as real

    real(w, tool, sources, dir_)


def readFiles(w, inv, files, verb):
    from .text import readFiles as real

    return real(w, inv, files, verb)


def isRemoteSpec(text):
    from .remote import isRemoteSpec as real

    return real(text)


def remoteHost(text):
    from .remote import remoteHost as real

    return real(text)


WORD_RE = _re(r"^[A-Za-z]+\Z")
TAR_MODES = ["c", "x", "t", "r", "u"]


def tarMode(bundle):
    for c in TAR_MODES:
        if c in bundle:
            return c
    return ""


SUFFIX_RE = _re(r"[.](?:tar|tgz|tbz2?|txz|tzst|zip|gz|bz2|xz|zst|7z|rar|jar|whl)(?:[.](?:gz|bz2|xz|zst|lz4|br))?\Z")


def markTree(w, dir_, archive, src):
    """What was unpacked came from the archive: a program in it is as unknown as the download itself."""
    if src is None:
        return
    name = archive["text"] if archive is not None and archive["text"] != "-" else src["net"].split("?")[0]
    taintTree(w, mkArg(".") if dir_ is None else dir_, SUFFIX_RE.sub("", baseName(name), count=1), src)


def runHelper(w, text):
    """Commands that an archive tool starts itself. Only what matters is kept: a compressor by name is no news."""
    mark = len(w["effects"])
    w["api"]["runText"](w, text, "posix", None, "tty")
    for i in range(len(w["effects"]) - 1, mark - 1, -1):
        if w["effects"][i]["level"] < 2:
            del w["effects"][i]


def hasWord(args, words):
    for a in args:
        if has(words, lowerAscii(a["text"])):
            return True
    return False


def tarHelpers(w, opts):
    for o in opts:
        if o["value"] is None:
            continue
        if o["name"] == "--checkpoint-action" and o["value"]["text"].startswith("exec="):
            runHelper(w, o["value"]["text"][5:])
        elif has(["--to-command", "-I", "--use-compress-program", "-F", "--info-script", "--new-volume-script", "--rsh-command"], o["name"]):
            runHelper(w, o["value"]["text"])


_END_SLASHES_RE = _re(r"/+\Z")


def packed(w, p, tool):
    """A whole folder in an archive takes the keys in it along: a home folder, ~/.ssh, ~/.aws."""
    direct = secretSource(w, p, tool)
    if direct is not None:
        return direct
    cls = pathClass(w, p)
    if cls != "home" and cls != "root":
        return holdsSecret(w, p, cls)
    f = mkFlow()
    f["secret"] = "/etc/shadow" if cls == "root" else _END_SLASHES_RE.sub("", p["show"], count=1) + "/.ssh"
    f["secretKind"] = "file"
    return f


def carrySecret(w, tool, opts, pos):
    """Tools that write a secret in another form keep it a secret: gpg -o OUT IN, certutil -encode IN OUT, split IN PREFIX."""
    out = optValue(opts, ["-o", "--output", "--out-file", "-out"])
    from_ = pos[0] if len(pos) > 0 else None
    to = []
    if tool == "gpg" or tool == "gpg2" or tool == "age" or tool == "ccrypt" or tool == "zstd" or tool == "lz4":
        from_ = pos[-1] if len(pos) > 0 else None
        if from_ is not None:
            to = [out["text"]] if out is not None else [from_["text"] + ".gpg", from_["text"] + ".asc", from_["text"] + ".zst"]
    elif tool == "certutil":
        if len(pos) > 1 and optHas(opts, ["-encode", "-encodehex", "/encode", "/encodehex"]):
            to = [pos[1]["text"]]
    elif tool == "split" or tool == "csplit":
        prefix = pos[1]["text"] if len(pos) > 1 else "x"
        to = [prefix + "aa", prefix + "ab", prefix + "00", prefix + "*"]
    if from_ is None or len(to) == 0:
        return
    src = secretSource(w, from_, tool)
    if src is None:
        return
    for t in to:
        putFile(w, t, src)


def unpackInto(w, tool, dir_):
    where = mkArg(".") if dir_ is None else dir_
    cls = pathClass(w, where)
    v = writeVerdict(cls, where["text"])
    if cls == "root":
        v = {"level": 2, "rule": "H1.root", "say": "{verb} the filesystem root {target}"}
    if v["level"] > 0:
        say = sayV(v, "unpacks an archive over", where["show"])
    else:
        say = "unpacks an archive into the working directory" if dir_ is None else sayT("unpacks an archive into {target}", where["show"])
    emit(w, fx("change", "archive.extract", tool, where["show"], cls, v["level"], v["rule"], say))


def writeMembers(w, tool, dir_, names):
    """Members named on the command line land in the folder: each counts as a write to its own path."""
    for n in names:
        name = n["text"][2:] if n["text"].startswith("./") else n["text"]
        if name == "" or name[0] == "-":
            continue
        at = mkArg(name if dir_ is None else joinPath(dir_["text"], name))
        cls = pathClass(w, at)
        v = writeVerdict(cls, at["text"])
        if v["level"] > 0:
            emit(w, fx("change", "archive.member", tool, at["show"], cls, v["level"], v["rule"], sayV(v, "unpacks an archive over", at["show"])))


def zipMembers(args):
    """unzip ARCHIVE MEMBER... -x LEFT_OUT..."""
    names = []
    i = 0
    while i < len(args):
        a = args[i]
        if a["text"] == "-x":
            break
        if a["text"] == "-d" or a["text"] == "-P":
            i += 1
        elif a["text"][:1] != "-":
            names.append(a)
        i += 1
    return names[1:]


UNPACKERS = ["gunzip", "unxz", "bunzip2", "unzstd", "uncompress", "unlzma"]


def hArchive(w, inv):
    tool = inv["tool"]
    if tool == "tar" or tool == "bsdtar" or tool == "gtar":
        mode = ""
        archive = optValue(inv["opts"], ["-f", "--file"])
        files = inv["pos"]
        for o in inv["opts"]:
            n = o["name"]
            if n == "--create" or n == "--extract" or n == "--list" or n == "--get" or n == "--append" or n == "--update":
                mode = "x" if n == "--get" else "t" if n == "--list" else "r" if n == "--append" else n[2]
            elif LETTERS_RE.search(n) and mode == "":
                mode = tarMode(n)
        if mode == "" and len(files) > 0 and WORD_RE.search(files[0]["text"]):
            # old style bundle without a dash: tar xzf file
            bundle = files[0]["text"]
            mode = tarMode(bundle)
            files = files[1:]
            if "f" in bundle and archive is None and len(files) > 0:
                archive = files[0]
                files = files[1:]
        tarHelpers(w, inv["opts"])
        if mode == "x":
            into = optValue(inv["opts"], ["-C", "--directory"])
            unpackInto(w, tool, into)
            if not optHas(inv["opts"], ["-O", "--to-stdout", "--to-command"]):
                writeMembers(w, tool, into, files)
            src = inv["stdin"] if archive is None or archive["text"] == "-" else knownFlow(w, archive)
            if src is not None and src["net"] != "" and optHas(inv["opts"], ["--to-command"]):
                remoteCode(w, src, tool)
            markTree(w, into, archive, src)
            return None
        if mode == "t":
            emit(w, fx("read", "archive.list", tool, "" if archive is None else archive["show"], "", 0, "", "lists the content of an archive"))
            return None
        if mode == "":
            emit(w, fx("read", "archive.info", tool, "", "", 0, "", "runs tar"))
            return None
        flow = None
        # names behind -C DIR are relative to that folder
        base = optValue(inv["opts"], ["-C", "--directory"])
        for p in files:
            flow = mergeFlow(flow, packed(w, p if base is None or p["text"][:1] == "/" or p["text"][:1] == "~" else mkArg(joinPath(base["text"], p["text"])), tool))
        if optHas(inv["opts"], ["--remove-files"]):
            removeSources(w, tool, files, optValue(inv["opts"], ["-C", "--directory"]))
        if archive is None or archive["text"] == "-":
            if flow is None:
                emit(w, fx("read", "archive.create", tool, joinShow(files), "", 0, "", "packs files into an archive stream"))
            return mkFlow() if flow is None else passFlow(flow)
        if isRemoteSpec(archive["text"]):
            host = remoteHost(archive["text"])
            e = emit(w, fx("send", "archive.remote", tool, archive["show"], classifyHost(host), 0, "", sayT("packs files into an archive on the remote host {target}", host)))
            if flow is not None:
                flowIntoSink(w, flow, e, "the remote host " + showTarget(host))
            return None
        e = writeFile(w, archive, tool, flow, False)
        if e["level"] == 0:
            e["say"] = "packs " + showTarget(joinShow(files)) + " into the archive " + showTarget(archive["show"])
        return None
    if tool == "zip":
        archive = inv["pos"][0] if len(inv["pos"]) > 0 else None
        flow = None
        for p in inv["pos"][1:]:
            flow = mergeFlow(flow, packed(w, p, tool))
        if optHas(inv["opts"], ["-m", "--move"]):
            removeSources(w, tool, inv["pos"][1:], None)
        check = optValue(inv["opts"], ["-TT", "--unzip-command"])
        if check is not None:
            runHelper(w, check["text"])
        if archive is None:
            emit(w, fx("change", "archive.create", tool, "", "", 0, "", "creates a zip archive"))
            return None
        e = writeFile(w, archive, tool, flow, False)
        if e["level"] == 0:
            e["say"] = "packs files into the archive " + showTarget(archive["show"])
        return None
    if tool == "7z":
        # 7z a OUT IN..., rar m OUT IN..., 7z x IN -oDIR: the first word is the mode
        mode = lowerAscii(inv["pos"][0]["text"]) if len(inv["pos"]) > 0 else ""
        box = inv["pos"][1] if len(inv["pos"]) > 1 else None
        if box is None or not has(["a", "u", "m", "mf", "x", "e", "d"], mode):
            emit(w, fx("read", "archive.list", tool, "" if box is None else box["show"], "", 0, "", "lists or checks the content of an archive"))
            return None
        if mode == "x" or mode == "e":
            into = None
            for a in inv["args"]:
                if a["text"].startswith("-o") and len(a["text"]) > 2:
                    into = mkArg(a["text"][2:])
            unpackInto(w, tool, into)
            writeMembers(w, tool, into, inv["pos"][2:])
            markTree(w, into, box, knownFlow(w, box))
            return None
        flow = None
        for p in inv["pos"][2:]:
            flow = mergeFlow(flow, packed(w, p, tool))
        if mode == "m" or mode == "mf" or hasWord(inv["args"], ["-sdel", "-df", "-dr", "-dw"]):
            removeSources(w, tool, inv["pos"][2:], None)
        e = writeFile(w, box, tool, flow, False)
        if e["level"] == 0:
            e["say"] = ("removes files from the archive " if mode == "d" else "packs files into the archive ") + showTarget(box["show"])
        return None
    if tool == "unzip":
        if optHas(inv["opts"], ["-l", "-t", "-Z", "-v"]):
            emit(w, fx("read", "archive.list", tool, joinShow(inv["pos"]), "", 0, "", "lists the content of an archive"))
            return None
        if optHas(inv["opts"], ["-p", "-c"]):
            return readFiles(w, inv, inv["pos"][:1], "prints files from the archive")
        into = optValue(inv["opts"], ["-d"])
        unpackInto(w, tool, into)
        writeMembers(w, tool, into, zipMembers(inv["args"]))
        if len(inv["pos"]) > 0:
            markTree(w, into, inv["pos"][0], knownFlow(w, inv["pos"][0]))
        return None
    # gzip, gunzip and friends
    toStdout = optHas(inv["opts"], ["-c", "--stdout", "--to-stdout"]) or len(inv["pos"]) == 0
    decode = has(UNPACKERS, tool) or optHas(inv["opts"], ["-d", "--decompress", "--uncompress"])
    if optHas(inv["opts"], ["-l", "--list", "-t", "--test", "--help", "--version"]):
        emit(w, fx("read", "archive.list", tool, joinShow(inv["pos"]), "", 0, "", "checks a compressed file"))
        return None
    if toStdout:
        flow = inv["stdin"] if len(inv["pos"]) == 0 else readFiles(w, inv, inv["pos"], "unpacks" if decode else "compresses")
        if len(inv["pos"]) == 0 and (flow is None or flow["fx"] is None):
            emit(w, fx("read", "archive.stream", tool, "", "", 0, "", "unpacks compressed data" if decode else "compresses data"))
        out = mkFlow() if flow is None else passFlow(flow)
        if decode:
            marked = mkFlow() if out is None else out
            marked["decoded"] = True
            return marked
        return out
    for p in inv["pos"]:
        cls = pathClass(w, p)
        v = writeVerdict(cls, p["text"])
        emit(w, fx("change", "archive.inplace", tool, p["show"], cls, v["level"], v["rule"], sayV(v, "unpacks" if decode else "compresses", p["show"]) if v["level"] > 0 else ("unpacks " if decode else "compresses ") + showTarget(p["show"])))
    return None


# Files that are the screen, or the next program in the pipe.
SCREENS = ["/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/fd/1", "/dev/fd/2", "/proc/self/fd/1", "/proc/self/fd/2", "-"]
OPENSSL_HASH = ["dgst", "sha256", "sha1", "md5", "sha512", "sha384", "verify"]
OPENSSL_MAKE = ["genrsa", "genpkey", "req", "ecparam", "gendsa", "dhparam", "rand"]
CIPHER_PREFIXES = ["-aes", "-des", "-chacha", "-camellia", "-bf", "-rc4", "-aria", "-sm4"]


def hasCipherFlag(opts):
    for o in opts:
        for p in CIPHER_PREFIXES:
            if o["name"].startswith(p):
                return True
    return False


def hidden(from_):
    """What came out of a cipher or an encoding: nobody could read it before."""
    f = mergeFlow(mkFlow(), from_)
    f["text"] = None
    f["decoded"] = True
    return f


def hOpenssl(w, inv):
    opts = inv["opts"]
    sub = inv["pos"][0]["text"] if len(inv["pos"]) > 0 else ""
    input_ = optValue(opts, ["-in", "-inkey", "-key", "-cert"])
    output = optValue(opts, ["-out", "-keyout"])
    if output is not None and has(SCREENS, output["text"]):
        output = None
    flow = inv["stdin"]
    hashing = has(OPENSSL_HASH, sub)
    makes = has(OPENSSL_MAKE, sub)
    quiet = optHas(opts, ["-noout"]) and not optHas(opts, ["-text", "-modulus", "-pubout"])
    if sub == "s_client" or sub == "s_server" or sub == "s_time":
        host = optValue(opts, ["-connect"])
        target = "" if host is None else host["show"]
        listen = sub == "s_server"
        say = "opens a TLS listener" if listen else "opens a TLS connection" if target == "" else sayT("opens a TLS connection to {target}", target)
        e = emit(w, fx("send", "net.connect", "openssl", target, "" if host is None else classifyHost(host["text"]), 1 if listen else 0, "G.listener" if listen else "", say))
        if flow is not None and flow["secret"] != "":
            flowIntoSink(w, flow, e, showTarget(target))
        return None
    # the public half of a key is made to be given away
    publicHalf = optHas(opts, ["-pubout", "-RSAPublicKey_out", "-pubkey"])
    if input_ is not None and not hashing and not quiet and not publicHalf:
        src = secretSource(w, input_, "openssl")
        if src is not None:
            flow = mergeFlow(flow, src)
    decode = (sub == "enc" or sub == "base64") and optHas(opts, ["-d"])
    if sub == "":
        say = "runs openssl"
    elif decode:
        say = "decodes or decrypts data with openssl"
    elif hashing:
        say = "computes a checksum with openssl"
    else:
        say = "runs the openssl command " + showTarget(sub)
    if output is not None:
        e = writeFile(w, output, "openssl", None if makes else flow, False)
        if decode and flow is not None and flow["secret"] == "":
            putFile(w, output["text"], hidden(flow))
        elif decode and flow is None:
            putFile(w, output["text"], hidden(None))
        if e["level"] == 0:
            e["say"] = say + " and writes " + showTarget(output["show"])
        return None
    if flow is None or flow["fx"] is None:
        emit(w, fx("change" if makes else "read", "openssl." + ("run" if sub == "" else lowerAscii(sub)), "openssl", "" if input_ is None else input_["show"], "", 0, "", say))
    if hashing or quiet:
        return None
    if decode:
        out = mkFlow()
        if flow is not None:
            out["secret"] = flow["secret"]
            out["secretKind"] = flow["secretKind"]
            out["fx"] = flow["fx"]
            out["net"] = flow["net"]
            out["netClass"] = flow["netClass"]
        out["decoded"] = True
        plain = (sub == "base64" or optHas(opts, ["-base64", "-a", "-A"])) and not optHas(opts, ["-k", "-K", "-pass", "-pbkdf2"]) and not hasCipherFlag(opts)
        out["text"] = decodeBase64(flow["text"]) if flow is not None and flow["text"] is not None and plain else None
        return out
    return passFlow(flow)
