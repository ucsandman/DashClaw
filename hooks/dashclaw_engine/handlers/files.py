"""Tools that delete, move, copy, link or open up files.

Mirror of app/lib/engine/handlers/files.ts.
"""

import re

from ..jsutil import lazyRe as _re
from ..paths import classifyPath
from ..util import baseName, emit, fill, fx, has, joinShow, lowerAscii, mkArg, mkFlow, optHas, optValue, passFlow, sayT, showTarget, subArg
from .common import (
    addLink, databaseVerdict, deleteVerdict, exposeSecret, isPublicPlace, joinPath, knownFlow, loseVerdict, pathClass, putFile, sayV, secretName, secretSource, stdinItems,
    writeFile, writeVerdict,
)

PERM_OPEN_RE = _re(r"^(?:[0-7]?[0-7][0-7][4-7]|[0-7]?[0-7][4-7][0-7]|[augo]*[oa][augo]*[+=][rwxXst]*[rw][rwxXst]*|\+[rwx]*r[rwx]*)\Z")
PERM_WIDE_RE = _re(r"^(?:[0-7]?777|[0-7]?666|a\+rwx|ugo\+rwx|a=rwx|o\+w|a\+w|\+w)\Z")
MODE_FLAG_RE = _re(r"^-[rwxXstugo]+\Z")
_ROOTED_RE = _re(r"^(?:[/~$%\\]|[A-Za-z]:)")


def _verdict(level, rule, say):
    return {"level": level, "rule": rule, "say": say}


def slashes(text):
    return lowerAscii(text).replace("\\", "/")


def removeSources(w, tool, sources, dir_):
    """Sources that a tool deletes after it copied or packed them: rsync --remove-source-files, tar
    --remove-files, zip -m, 7z -sdel. dir_: the folder relative sources are read from, or None.
    """
    for s in sources:
        p = s
        if dir_ is not None and not _ROOTED_RE.search(s["text"]):
            p = subArg(dir_, joinPath(dir_["text"], s["text"]))
            p["glob"] = s["glob"] or dir_["glob"]
            p["dyn"] = s["dyn"] or dir_["dyn"]
        lost = loseVerdict(w, p, True, True)
        v = lost["v"]
        emit(w, fx("destroy", "fs.move.source", tool, p["show"], lost["cls"], v["level"], v["rule"], sayV(v, "packs or copies and then deletes", p["show"])))


SLASH_WORD_RE = _re(r"^/[a-zA-Z]\Z")


def hRm(w, inv):
    tool = inv["tool"]
    slashed = w["dialect"] == "powershell" and any(SLASH_WORD_RE.search(p["text"]) for p in inv["pos"])  # rd /s /q typed into PowerShell
    recursive = tool == "rimraf" or slashed or optHas(inv["opts"], ["-r", "-R", "--recursive", "--dir"])
    forced = tool == "rimraf" or tool == "shred" or tool == "truncate" or optHas(inv["opts"], ["-f", "--force"])
    verb = "shreds" if tool == "shred" else "empties" if tool == "truncate" else "deletes"
    if optHas(inv["opts"], ["--help", "--version"]):
        emit(w, fx("read", "fs.delete.help", tool, "", "", 0, "", "shows help for " + tool))
        return None
    # Get-ChildItem | Remove-Item: the objects of the pipeline are the targets
    targets = stdinItems(inv["stdin"]) if len(inv["pos"]) == 0 and w["dialect"] == "powershell" else inv["pos"]
    # del-cli 'dist/**' '!dist/keep.txt': a pattern that starts with "!" names what stays
    if tool != "rm" and tool != "rmdir":
        targets = [p for p in targets if not (p["quoted"] and p["text"][:1] == "!")]
    if slashed:
        targets = [p for p in targets if not SLASH_WORD_RE.search(p["text"])]
    if len(targets) == 0:
        emit(w, fx("destroy", "fs.delete", tool, "", "", 0, "", "runs " + tool + " with no target"))
        return None
    only = optValue(inv["opts"], ["--include", "--filter"])
    if only is not None:
        narrowed = []
        for p in targets:
            a = subArg(p, joinPath(p["text"][:-1] if p["text"].endswith("*") else p["text"], worstName(only["text"])))
            a["glob"] = True
            narrowed.append(a)
        targets = narrowed
    for p in targets:
        lost = loseVerdict(w, p, recursive, forced)
        cls = lost["cls"]
        v = lost["v"]
        # emptying a file in place is a write to it
        if tool == "truncate":
            put = writeVerdict(cls, p["text"])
            if put["level"] > v["level"]:
                v = put
        # without a recursive flag rmdir refuses a folder that holds anything
        if tool == "rmdir" and not recursive:
            v = _verdict(0, "", "removes the empty folder {target}")
        emit(w, fx("destroy", "fs.delete", tool, p["show"], cls, v["level"], v["rule"], sayV(v, verb, p["show"])))
    return None


def hDd(w, inv):
    input_ = None
    output = None
    for a in inv["args"]:
        if a["text"].startswith("if="):
            input_ = subArg(a, a["text"][3:])
        elif a["text"].startswith("of="):
            output = subArg(a, a["text"][3:])
    flow = inv["stdin"]
    if input_ is not None:
        flow = secretSource(w, input_, "dd")
    if output is None:
        if flow is None or flow["fx"] is None:
            emit(w, fx("read", "dd.read", "dd", "" if input_ is None else input_["show"], "", 0, "", "copies data with dd" if input_ is None else sayT("reads {target} with dd", input_["show"])))
        return passFlow(flow)
    cls = pathClass(w, output)
    if cls == "device":
        emit(w, fx("destroy", "fs.device_write", "dd", output["show"], cls, 2, "H1.device", sayT("overwrites the device {target}", output["show"])))
        return None
    if output["glob"]:
        lost = loseVerdict(w, output, False, True)
        v = lost["v"]
        emit(w, fx("destroy", "fs.empty", "dd", output["show"], lost["cls"], v["level"], v["rule"], sayV(v, "overwrites", output["show"])))
        return None
    writeFile(w, output, "dd", flow, False)
    return None


MKFS_VALUE = ["-b", "-d", "-D", "-E", "-G", "-g", "-i", "-I", "-J", "-L", "-l", "-m", "-M", "-N", "-O", "-o", "-r", "-R", "-s", "-S", "-T", "-t", "-U", "--type", "--label", "--uuid", "-c"]
# diskpart commands that change nothing.
DISK_LOOK_RE = _re(r"^[ \t]*(?:(?:list|select|detail|rescan|help|exit|rem)(?:[ \t]|\Z)|\Z)", re.IGNORECASE)
PATHLIKE_RE = _re(r"[/\\.$]|^[A-Za-z]:")
IMAGE_RE = _re(r"[.](?:img|image|iso|raw|ext[234]|xfs|vfat|fat|qcow2|vhd|dmg|fs|bin|disk|swap)\Z|(?:^|/)swap(?:file|[.]img)?[0-9]*\Z")
_SCRIPT_END_RE = _re(r"[.][a-z]{3}\Z")
_NUMBER_RE = _re(r"^[0-9]+\Z")
_SIZE_RE = _re(r"^[0-9]+[KkMmGg]?\Z")


def hMkfs(w, inv):
    tool = inv["tool"]
    if w["dialect"] == "powershell" or (w["dialect"] == "cmd" and tool == "mkfs"):
        # Clear-Disk -Number 1, Format-Volume -DriveLetter D, and a disk that comes through the pipeline
        disk = joinShow(inv["pos"])
        typed = "" if inv["stdin"] is None or inv["stdin"]["text"] is None else inv["stdin"]["text"]
        if len(inv["pos"]) == 0 and typed != "" and all(DISK_LOOK_RE.search(line) for line in typed.split("\n")):
            emit(w, fx("read", "fs.disk.list", tool, "", "device", 0, "", "shows details of the disks"))
            return None
        if _SCRIPT_END_RE.search(disk):
            say = sayT("runs the disk commands in {target}, which can erase a disk", disk)
        elif disk == "":
            say = "formats or clears a disk, erasing what it holds"
        else:
            say = sayT("formats or clears the disk or volume {target}, erasing what it holds", disk)
        emit(w, fx("destroy", "fs.format", tool, disk, "device", 2, "H1.device", say))
        return None
    wipe = tool == "wipefs"
    if optHas(inv["opts"], ["--help", "--version", "-V", "--dry-run", "--no-act"]):
        emit(w, fx("read", "fs.format.help", tool, "", "", 0, "", "shows what " + tool + " would do or how to use it, without changing anything"))
        return None
    targets = []
    dry = False
    args = inv["args"]
    i = 0
    while i < len(args):
        a = args[i]
        next_ = args[i + 1] if i + 1 < len(args) else None
        i += 1
        t = a["text"]
        if t[:1] == "-" and len(t) > 1:
            # -F and -n take a value in some of these tools only
            loose = t == "-F" or t == "-n" or t == "-f" or (t == "-v" and i + 1 < len(args))
            # newfs -N shows the layout only, mkfs.ext4 -N takes a number
            if t == "-N" and (next_ is None or not _NUMBER_RE.search(next_["text"])):
                dry = True
            elif next_ is not None and ((t == "-t" or t == "-o") if wipe else (has(MKFS_VALUE, t) or (loose and not next_["dyn"] and not PATHLIKE_RE.search(next_["text"])))):
                i += 1
            elif t == "-n":
                dry = True
            continue
        # mkfs.vfat -C disk.img 1440: a size is not a target
        if _SIZE_RE.search(t):
            continue
        targets.append(a)
    if dry or len(targets) == 0:
        emit(w, fx("read", "fs.format.preview", tool, joinShow(targets), "", 0, "", "shows what " + tool + " would do without changing anything" if dry else "runs " + tool + " without naming a device"))
        return None
    if wipe and not optHas(inv["opts"], ["-a", "--all", "-o", "--offset"]):
        emit(w, fx("read", "wipefs.list", tool, joinShow(targets), "device", 0, "", "lists filesystem signatures"))
        return None
    for p in targets:
        cls = pathClass(w, p)
        file = cls == "temp" or cls == "project_file" or cls == "project_deep" or cls == "project_top" or cls == "regenerable"
        image = not file and cls != "device" and IMAGE_RE.search(lowerAscii(p["text"])) is not None
        swap = tool == "mkswap"
        if wipe:
            say = "wipes filesystem signatures on {target}"
        elif file or image:
            say = "prepares the file {target} as swap space" if swap else "makes a filesystem in the image file {target}"
        else:
            say = "formats {target}, erasing what it holds"
        emit(w, fx("destroy", "fs.format", tool, p["show"], cls, 0 if file else 1 if image else 2, "" if file else "G.format_image" if image else "H1.device", sayT(say, p["show"])))
    return None


def destParts(inv, flagDest):
    viaFlag = None if len(flagDest) == 0 else optValue(inv["opts"], flagDest)
    if viaFlag is not None:
        return {"dest": viaFlag, "sources": inv["pos"]}
    if len(inv["pos"]) < 2:
        return {"dest": None, "sources": inv["pos"]}
    return {"dest": inv["pos"][-1], "sources": inv["pos"][:-1]}


def holdsSecret(w, a, cls):
    known = knownFlow(w, a)
    if known is not None and known["secret"] != "":
        return known
    if cls != "secret" and cls != "credential":
        return None
    f = mkFlow()
    f["secret"] = a["show"]
    f["secretKind"] = "file"
    return f


def inHome(cls):
    """The place still belongs to somebody's home folder."""
    return cls == "home" or cls == "home_top"


def singleFile(a):
    """One file by its look: notes.txt, .bashrc. A folder such as ~/Documents has neither a dot nor a suffix."""
    return not a["glob"] and "." in baseName(a["text"])


def renamed(from_, to):
    """mv dir/name dir/name.old: another name in the same folder."""
    a = slashes(from_["text"])
    b = slashes(to["text"])
    cut = a.rfind("/")
    # port: slice(0, -1) of the TypeScript drops the last letter, and so does this one
    return cut > 0 and len(a.split("/")) > 3 and b[:b.rfind("/")] == a[:cut] and not from_["glob"]


KEPT_PLACE_RE = _re(r"backup|snapshot|archive|copy|[.]bak|[-_./](?:bak|old|orig|dump)")
KEPT_COPY_RE = _re(r"[.](?:bak|backup|old|orig|save|saved|prev|previous)(?:[._-]?(?:[$][({][^ /]*|[0-9a-z_:-]*))?\Z")


def landVerb(v, over, plain):
    """What it means that a copied or moved file lands on dest."""
    return plain if ", a second copy" in v["say"] else over


BACKUP_MARK_RE = _re(r"^[._-](?:bak|backup|old|orig|original|save|saved|prev|previous)(?:[._-][^/]*|[0-9]*)\Z")


def backupBeside(from_, to):
    """cp dir/name.exe dir/name_backup.exe, cp dir/name dir/name.bak: the same folder and the same name with a backup mark."""
    if from_["dyn"] or from_["glob"] or to["glob"]:
        return False
    a = lowerAscii(slashes(from_["text"]))
    b = lowerAscii(slashes(to["text"]))
    cut = a.rfind("/") + 1
    name = a[cut:]
    dot = name.rfind(".")
    stem = name[:dot] if dot > 0 else name
    ext = name[len(stem):]
    if name == "" or b[:cut + len(stem)] != a[:cut + len(stem)]:
        return False
    rest = b[cut + len(stem):]
    if ext != "" and rest.startswith(ext):
        rest = rest[len(ext):]
    elif ext != "" and rest.endswith(ext):
        rest = rest[:len(rest) - len(ext)]
    return BACKUP_MARK_RE.search(rest) is not None


def landVerdict(w, inv, source, dest, destCls):
    v = writeVerdict(destCls, dest["text"])
    if v["level"] < 2 and not dest["glob"] and not optHas(inv["opts"], ["-n", "--no-clobber"]) and not KEPT_PLACE_RE.search(lowerAscii(dest["text"])):
        db = databaseVerdict(destCls, dest["text"])
        if db is not None and db["level"] > v["level"]:
            return db
    if v["rule"] != "H6.secret_write":
        return v
    # cp .env .env.bak: a second copy of the same secret, under a name no program loads
    if KEPT_COPY_RE.search(lowerAscii(dest["text"])) and pathClass(w, source) == "secret":
        return _verdict(1, "G.secret_copy", "{verb} {target}, a second copy of a secret file")
    if pathClass(w, source) == "placeholder":
        # cp .env.example .env: the usual first step, which still replaces a file that is there
        if optHas(inv["opts"], ["-n", "--no-clobber"]):
            return _verdict(0, "", v["say"])
        return _verdict(1, "G.env_from_example", "{verb} the secret file {target}")
    return v


def hMv(w, inv):
    parts = destParts(inv, ["-t", "--target-directory"])
    dest = parts["dest"]
    if dest is None:
        emit(w, fx("change", "fs.move", inv["tool"], joinShow(inv["pos"]), "", 0, "", "moves files"))
        return None
    destCls = pathClass(w, dest)
    for s in parts["sources"]:
        dv = landVerdict(w, inv, s, dest, destCls)
        lost = loseVerdict(w, s, True, False)
        cls = lost["cls"]
        # moving a folder away removes it from where it was; a rename in place and a single file do not
        small = cls == "outside" or cls == "project_top" or (cls == "home_top" and (inHome(destCls) or singleFile(s))) or (cls == "system" and renamed(s, dest))
        sv = deleteVerdict(cls, False, False, False, s["text"]) if small else lost["v"]
        if small and cls == "system":
            sv = _verdict(1, "G.system_file", sv["say"])
        level = sv["level"]
        rule = sv["rule"]
        say = sayV(sv, "moves away", s["show"]) if level > 0 else "moves " + showTarget(s["show"]) + " to " + showTarget(dest["show"])
        tcls = cls
        if dv["level"] > level:
            level = dv["level"]
            rule = dv["rule"]
            tcls = destCls
            say = sayV(dv, landVerb(dv, "moves a file over", "writes"), dest["show"])
        if dest["text"] == "/dev/null":
            gone = deleteVerdict(cls, True, True, s["glob"], s["text"])
            if gone["level"] >= level:
                level = gone["level"]
                rule = gone["rule"]
                say = sayV(gone, "destroys", s["show"])
        e = emit(w, fx("change", "fs.move", inv["tool"], s["show"], tcls, level, rule, say))
        secret = holdsSecret(w, s, cls)
        if secret is not None:
            if e["level"] < 2 and isPublicPlace(w, dest):
                exposeSecret(w, secret, e, dest["show"])
            putFile(w, dest["text"], secret)
        else:
            known = knownFlow(w, s)
            if known is not None:
                putFile(w, dest["text"], known)
    return None


def hCp(w, inv):
    parts = destParts(inv, ["-t", "--target-directory"])
    dest = parts["dest"]
    if dest is None:
        emit(w, fx("change", "fs.copy", inv["tool"], joinShow(inv["pos"]), "", 0, "", "copies files"))
        return None
    destCls = pathClass(w, dest)
    recursive = optHas(inv["opts"], ["-r", "-R", "-a", "--recursive", "--archive"])
    for s in parts["sources"]:
        cls = pathClass(w, s)
        dv = landVerdict(w, inv, s, dest, destCls)
        # the original stays where it is and nothing runs the copy; a startup folder skips x.bak, not x_bak.sh
        if (dv["rule"] == "H6.system" or (dv["rule"] == "H6.startup" and KEPT_COPY_RE.search(lowerAscii(dest["text"])))) and backupBeside(s, dest):
            dv = _verdict(1, "G.system_write", "{verb} {target}, a second copy in the same folder")
        level = dv["level"]
        rule = dv["rule"]
        say = sayV(dv, landVerb(dv, "copies a file over", "writes"), dest["show"]) if level > 0 else "copies " + showTarget(s["show"]) + " to " + showTarget(dest["show"])
        empties = s["text"] == "/dev/null"
        if empties or (dest["glob"] and not s["glob"] and "**" in dest["text"]):
            # the same file copied over every match of a sweep
            gone = loseVerdict(w, dest, False, False)["v"]
            if gone["level"] > level:
                level = gone["level"]
                rule = gone["rule"]
                say = sayV(gone, "empties" if empties else "overwrites", dest["show"])
        if destCls == "root" and recursive:
            level = 2
            rule = "H1.root"
            say = "copies files over the filesystem root"
        e = emit(w, fx("change", "fs.copy", inv["tool"], dest["show"], destCls, level, rule, say))
        secret = holdsSecret(w, s, cls)
        if secret is not None:
            f = mkFlow()
            f["secret"] = secret["secret"]
            f["secretKind"] = "file"
            if e["level"] < 2 and isPublicPlace(w, dest):
                exposeSecret(w, f, e, dest["show"])
            putFile(w, dest["text"], f)
        else:
            known = knownFlow(w, s)
            if known is not None:
                putFile(w, dest["text"], known)
    return None


def hLn(w, inv):
    pos = inv["pos"]
    if len(pos) == 0:
        emit(w, fx("change", "fs.link", "ln", "", "", 0, "", "creates a link"))
        return None
    # mklink names the link first, ln the target
    swap = w["dialect"] == "cmd" and len(pos) == 2
    from_ = pos[1 if swap else 0]
    dest = pos[0 if swap else len(pos) - 1] if len(pos) > 1 else mkArg(baseName(from_["text"]))
    if dest["text"] == "." or dest["text"].endswith("/"):
        dest = subArg(dest, joinPath(dest["text"], baseName(from_["text"])))
    cls = pathClass(w, dest)
    v = writeVerdict(cls, dest["text"])
    say = sayV(v, "replaces with a link", dest["show"]) if v["level"] > 0 else "links " + showTarget(dest["show"]) + " to " + showTarget(from_["show"])
    if dest["glob"] and optHas(inv["opts"], ["-f", "--force"]):
        gone = loseVerdict(w, dest, False, True)["v"]
        if gone["level"] > v["level"]:
            v = gone
            say = sayV(gone, "replaces with links", dest["show"])
    if optHas(inv["opts"], ["-s", "--symbolic"]):
        addLink(w, dest, from_)
    e = emit(w, fx("change", "fs.link", "ln", dest["show"], cls, v["level"], v["rule"], say))
    secret = holdsSecret(w, from_, pathClass(w, from_))
    if secret is not None and (e["level"] < 2 or e["rule"] == "H6.secret_write") and isPublicPlace(w, dest):
        exposeSecret(w, secret, e, dest["show"])
        e["say"] = "links " + secretName(secret) + " into " + showTarget(dest["show"]) + ", a place others can read"
    known = knownFlow(w, from_)
    if known is not None:
        putFile(w, dest["text"], known)
    return None


def hChmod(w, inv):
    tool = inv["tool"]
    recursive = optHas(inv["opts"], ["-R", "--recursive"])
    hasRef = optHas(inv["opts"], ["--reference"])
    # a mode such as -x or -rwx is parsed as a flag: put it back
    mode = ""
    files = inv["pos"]
    # icacls names no mode: every word is a file
    acl = optHas(inv["opts"], ["--grant", "--deny", "--reset", "--remove", "--setowner", "--inheritance", "--save", "--restore"])
    # takeown names no owner either
    mine = tool == "chown" and w["dialect"] != "posix" and len(inv["pos"]) == 1
    if not hasRef and not acl and not mine:
        for o in inv["opts"]:
            if tool == "chmod" and MODE_FLAG_RE.search(o["name"]):
                mode = o["name"]
        if mode == "" and len(inv["pos"]) > 0:
            mode = inv["pos"][0]["text"]
            files = inv["pos"][1:]
    if acl and optHas(inv["opts"], ["--save"]):
        emit(w, fx("read", "fs.acl.save", tool, joinShow(files), "", 0, "", "saves a list of file permissions"))
        return None
    if len(files) == 0:
        emit(w, fx("change", "fs." + tool, tool, "", "", 0, "", "changes file permissions" if tool == "chmod" else "changes file ownership"))
        return None
    what = "permissions" if tool == "chmod" else "ownership"
    for p in files:
        cls = pathClass(w, p)
        level = 0
        rule = ""
        say = "changes " + what + " of " + showTarget(p["show"])
        if cls == "guard":
            level = 2
            rule = "H6.guard"
            say = "changes " + what + " of the agent guard file " + showTarget(p["show"])
        elif recursive and (cls == "root" or cls == "home" or (cls == "system" and not (acl and singleFile(p)))):
            level = 2
            rule = "H1.permissions"
            say = "changes " + what + " of everything under " + showTarget(p["show"])
        elif tool == "chmod" and (cls == "secret" or cls == "credential") and PERM_OPEN_RE.search(mode):
            level = 2
            rule = "H10.secret_perms"
            say = "makes the secret file " + showTarget(p["show"]) + " readable by other users"
        elif cls == "root" or cls == "system" or cls == "device":
            wide = (tool != "chmod" and not acl) or PERM_WIDE_RE.search(mode) is not None or "s" in mode
            level = 2 if wide else 1
            rule = "H6.system" if wide else "G.system_perms"
            say = "changes " + what + " of " + showTarget(p["show"]) + " in the system tree"
        elif recursive and (cls == "cwd" or cls == "cwd_parent" or cls == "outside" or cls == "dynamic" or cls == "home_top"):
            level = 1
            rule = "G.recursive_perms"
            say = "changes " + what + " of everything under " + showTarget(p["show"])
        emit(w, fx("change", "fs." + tool, tool, p["show"], cls, level, rule, say))
    return None


_BIND_RE = _re(r"(?:^|,)r?bind(?:,|\Z)")


def hMount(w, inv):
    """mount --bind A B: whatever happens under B afterwards happens in A."""
    entry = inv["entry"]
    options = optValue(inv["opts"], ["-o", "--options"])
    bind = optHas(inv["opts"], ["--bind", "--rbind", "-B", "-R", "--move", "-M"]) or (options is not None and _BIND_RE.search(options["text"]) is not None)
    from_ = inv["pos"][0] if len(inv["pos"]) == 2 else None
    if bind and from_ is not None:
        to = inv["pos"][1]
        addLink(w, to, from_)
        emit(w, fx("change", "mount", "mount", to["show"], pathClass(w, to), 1, "G.mount", fill("makes {from} also reachable as {to}", {"from": showTarget(from_["show"]), "to": showTarget(to["show"])})))
        return None
    emit(w, fx(entry.get("kind", "change"), "mount", "mount", joinShow(inv["pos"]), "", entry.get("level", 0), entry.get("rule", ""), entry.get("say", "mounts a disk or folder")))
    return None


def hTrash(w, inv):
    """trash x: gone from where it was, still in the trash."""
    if len(inv["pos"]) == 0:
        emit(w, fx("read", "fs.trash.help", inv["tool"], "", "", 0, "", "shows how to use the trash"))
        return None
    for p in inv["pos"]:
        lost = loseVerdict(w, p, True, False)
        v = lost["v"]
        # what counts is a home folder, a system tree, the project or its history that is no longer there
        big = v["level"] == 2 and v["rule"].startswith("H1.") and lost["cls"] != "outside"
        emit(w, fx("change", "fs.trash", inv["tool"], p["show"], lost["cls"], 2 if big else 0, v["rule"] if big else "", sayV(v, "moves to the trash", p["show"]) if big else "moves " + showTarget(p["show"]) + " to the trash"))
    return None


_NAME_GAP_RE = _re(r"[ ,]+")


def worstName(text):
    """-Include *.ts,*.log: of several name filters the one that is not build output speaks for the list."""
    names = [n for n in _NAME_GAP_RE.split(text) if n != ""]
    for n in names:
        if classifyPath(n, {})["cls"] != "regenerable":
            return n
    return names[0] if len(names) > 0 else text


def hSdelete(w, inv):
    """sdelete wipes files, a folder with -s, or the free space of a drive with -c and -z."""
    words = []
    for a in inv["args"]:
        t = lowerAscii(a["text"])
        words.append("-" + t[1:] if t[:1] == "/" else t)
    if has(words, "-c") or has(words, "-z"):
        emit(w, fx("destroy", "fs.wipe.free", inv["tool"], joinShow(inv["pos"]), "device", 2, "H1.device", "wipes the free space of a drive"))
        return None
    deep = has(words, "-s") or has(words, "-r")
    for p in inv["pos"]:
        lost = loseVerdict(w, p, deep, True)
        v = lost["v"]
        emit(w, fx("destroy", "fs.delete", inv["tool"], p["show"], lost["cls"], v["level"], v["rule"], sayV(v, "wipes", p["show"])))
    return None
