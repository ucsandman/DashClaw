"""Copies to and commands on other machines: scp, rsync, ssh.

Mirror of app/lib/engine/handlers/remote.ts.
"""

import re

from ..jsutil import lazyRe as _re
from ..paths import classifyEnv, classifyHost
from ..util import addOnce, baseName, emit, fx, has, joinShow, joinText, mkArg, optHas, optValue, sayT, showTarget
from .common import deleteVerdict, exposeSecret, flowIntoSink, hostOf, isPublicPlace, pathClass, sayV, scriptBody, secretSource, writeVerdict
from .files import destParts, holdsSecret, removeSources
from .process import soften

URL_RE = _re(r"^[A-Za-z][A-Za-z0-9+.-]*://")
REMOTE_SPEC_RE = _re(r"^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_.-]+:|^[A-Za-z0-9_.${}-]+@[A-Za-z0-9_.${}-]+:")
# "$HOST:/srv", "${HOST}:": a variable that holds the host. $env:TEMP is a PowerShell variable.
HOST_VAR_RE = _re(r"^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\}):(?:[/~.]|\Z)")
DRIVE_RE = _re(r"^[A-Za-z]:[\\/]")

_END_SLASHES_RE = _re(r"/+\Z")
_EMPTY_NAME_RE = _re(r"^(?:empty|blank)")
_GIT_FOLDER_RE = _re(r"(?:^|[/])[.]git/?\Z")
_WORD_GAP_RE = _re(r"[ \t\r]+")


def isRemoteSpec(t):
    if URL_RE.search(t):
        return not t.startswith("file://")
    if DRIVE_RE.search(t):
        return False
    if HOST_VAR_RE.search(t):
        return True
    if t.startswith("/") or t.startswith(".") or t.startswith("~") or (t.startswith("$") and "@" not in t):
        return False
    return REMOTE_SPEC_RE.search(t) is not None


def remoteHost(t):
    if URL_RE.search(t):
        return hostOf(t)
    colon = t.find(":")
    head = t if colon < 0 else t[:colon]
    at = head.rfind("@")
    return head if at < 0 else head[at + 1:]


def emptySource(w, s):
    """A folder that this call just made, or that is named empty: syncing it with --delete wipes the other side."""
    name = _END_SLASHES_RE.sub("", s["text"])
    if _EMPTY_NAME_RE.search(baseName(name)):
        return True
    # a folder fresh from mktemp stays empty until another command has run
    fresh = name.startswith("/tmp/mktemp")
    made = fresh
    for e in w["effects"]:
        if fresh and e["kind"] != "read" and e["tool"] != "mktemp" and e["tool"] != "mkdir":
            made = False
        elif _END_SLASHES_RE.sub("", e["target"]) == name:
            made = e["tool"] == "mkdir"
        elif e["kind"] == "change" and e["target"].startswith(name + "/"):
            made = False
    return made


def hRemoteCopy(w, inv):
    """scp and rsync: copies between this machine and another one."""
    tool = inv["tool"]
    parts = destParts(inv, [])
    dest = parts["dest"]
    if dest is None:
        emit(w, fx("change", tool + ".copy", tool, joinShow(inv["pos"]), "", 0, "", "copies files with " + tool))
        return None
    del_ = tool == "rsync" and optHas(inv["opts"], ["--delete", "--delete-before", "--delete-after", "--delete-during", "--delete-excluded", "--del"])
    if tool == "rsync" and optHas(inv["opts"], ["-n", "--dry-run"]):
        emit(w, fx("read", tool + ".preview", tool, dest["show"], "", 0, "", "previews a sync without copying anything"))
        return None
    if tool == "rsync" and optHas(inv["opts"], ["--remove-source-files"]):
        local = []
        for s in parts["sources"]:
            if not isRemoteSpec(s["text"]):
                local.append(s)
        removeSources(w, tool, local, None)
    if isRemoteSpec(dest["text"]):
        host = remoteHost(dest["text"])
        hostCls = classifyHost(host)
        any_ = False
        for s in parts["sources"]:
            if isRemoteSpec(s["text"]):
                continue
            any_ = True
            src = secretSource(w, s, tool)
            e = emit(w, fx(
                "send", tool + ".upload", tool, dest["show"], hostCls, 1 if del_ else 0, "G.remote_sync_delete" if del_ else "",
                "copies " + showTarget(s["show"]) + " to the remote host " + showTarget(host) + (" and deletes what is not in the source" if del_ else ""),
            ))
            if src is not None:
                flowIntoSink(w, src, e, "the remote host " + showTarget(host))
            elif del_ and _GIT_FOLDER_RE.search(s["text"]):
                e["kind"] = "destroy"
                e["level"] = 2
                e["rule"] = "H4.history_overwrite"
                e["say"] = "overwrites the git repository on " + showTarget(host) + " and deletes what is only there"
            elif del_ and emptySource(w, s) and classifyEnv([host, dest["text"]]) != "test":
                e["kind"] = "destroy"
                e["level"] = 2
                e["rule"] = "H1.outside"
                e["say"] = "empties " + showTarget(dest["show"]) + " by syncing an empty folder over it"
        if not any_:
            emit(w, fx("send", tool + ".upload", tool, dest["show"], hostCls, 0, "", "copies files between remote hosts"))
        return None
    cls = pathClass(w, dest)
    v = writeVerdict(cls, dest["text"])
    verb = "copies files into"
    if del_:
        wipes = tool == "rsync" and len(parts["sources"]) == 1 and not isRemoteSpec(parts["sources"][0]["text"]) and emptySource(w, parts["sources"][0])
        gone = deleteVerdict(cls, cls != "outside" or (wipes and classifyEnv([dest["text"]]) != "test"), True, False, dest["text"])
        if gone["level"] >= v["level"]:
            v = gone
            verb = "syncs an empty folder over" if wipes else "syncs over and deletes extra files in"
    from_ = ""
    for s in parts["sources"]:
        if isRemoteSpec(s["text"]):
            from_ = remoteHost(s["text"])
    if v["level"] > 0:
        say = sayV(v, verb, dest["show"])
    else:
        say = "copies " + showTarget(joinShow(parts["sources"])) + " to " + showTarget(dest["show"]) + (" and deletes there what the source does not have" if del_ else "")
    e = emit(w, fx("change", tool + (".copy" if from_ == "" else ".download"), tool, dest["show"], cls, v["level"], v["rule"], say))
    for s in parts["sources"]:
        if isRemoteSpec(s["text"]):
            continue
        secret = holdsSecret(w, s, pathClass(w, s))
        if secret is not None and e["level"] < 2 and isPublicPlace(w, dest):
            exposeSecret(w, secret, e, dest["show"])
    return None


def runRemote(w, text, stdin, out):
    wasRemote = w["remote"]
    wasCwd = w["cwd"]
    w["remote"] = True
    w["cwd"] = ""
    w["api"]["runText"](w, text, "posix", stdin, out)
    w["remote"] = wasRemote
    w["cwd"] = wasCwd


LOCAL_COMMAND_RE = _re(r"^(?:proxycommand|localcommand|knownhostscommand)[ =]+", re.IGNORECASE)


def localCommand(w, option):
    """ssh -o ProxyCommand=... runs on this machine. Only what matters is kept: nc %h %p is the normal use."""
    m = LOCAL_COMMAND_RE.search(option)
    if m is None:
        return
    text = option[m.end():]
    if text == "none":
        return
    mark = len(w["effects"])
    w["api"]["runText"](w, text, "posix", None, "pipe")
    for i in range(len(w["effects"]) - 1, mark - 1, -1):
        if w["effects"][i]["level"] < 2:
            del w["effects"][i]


def transferBatch(w, tool, text, e, where):
    """The commands given to sftp or ftp: what they upload, and "!command", which runs here."""
    for line in text.split("\n"):
        words = [x for x in _WORD_GAP_RE.split(line) if x != ""]
        if len(words) == 0:
            continue
        verb = words[0][1:] if words[0][:1] == "-" else words[0]
        if verb[:1] == "!":
            w["api"]["runText"](w, line[line.find("!") + 1:], "posix", None, "tty")
        elif has(["put", "mput", "reput", "send", "append"], verb):
            for word in words[1:]:
                if word[:1] == "-":
                    continue
                src = secretSource(w, mkArg(word), tool)
                if src is not None:
                    flowIntoSink(w, src, e, where)
                if verb != "mput":
                    break


def hSsh(w, inv):
    tool = inv["tool"]
    # options stop at the host: everything after it is the remote command
    valueFlags = inv["spec"].get("valueFlags", [])
    i = 0
    host = None
    tunnel = False
    args = inv["args"]
    while i < len(args):
        a = args[i]
        t = a["text"]
        if len(t) > 1 and t[0] == "-":
            if t.startswith("-R") or t.startswith("-D") or t.startswith("-L") or t.startswith("-w"):
                tunnel = True
            if t == "-o" and i + 1 < len(args):
                localCommand(w, args[i + 1]["text"])
            elif t.startswith("-o"):
                localCommand(w, t[2:])
            i += 2 if has(valueFlags, t) else 1
            continue
        host = a
        i += 1
        break
    if i < len(args) and args[i]["text"] == "--":
        i += 1
    rest = args[i:]
    if host is None:
        emit(w, fx("exec", tool + ".run", tool, "", "", 0, "", "runs " + tool))
        return None
    hostCls = classifyHost(remoteHost(host["text"] + ":"))
    stdin = inv["stdin"]
    where = "the remote host " + showTarget(host["show"])
    if tool != "ssh":
        e = emit(w, fx("send", "net.session", tool, host["show"], hostCls, 0, "", sayT("opens a " + tool + " session with {target}", host["show"])))
        if stdin is not None and stdin["secret"] != "":
            flowIntoSink(w, stdin, e, where)
        if stdin is not None and stdin["text"] is not None:
            transferBatch(w, tool, stdin["text"], e, where)
        batch = optValue(inv["opts"], ["-b"])
        body = None if batch is None else scriptBody(w, batch)
        if body is not None:
            transferBatch(w, tool, body, e, where)
        return None
    if len(rest) == 0:
        e = emit(w, fx(
            "exec", "ssh.session", tool, host["show"], hostCls, 1 if tunnel else 0, "G.tunnel" if tunnel else "",
            sayT("opens a network tunnel through {target}", host["show"]) if tunnel else sayT("opens a shell on the remote host {target}", host["show"]),
        ))
        if stdin is not None and stdin["secret"] != "":
            flowIntoSink(w, stdin, e, where)
        elif stdin is not None and stdin["text"] is not None:
            addOnce(w["flags"], "remote_exec")
            runRemote(w, stdin["text"], None, inv["out"])
        return None
    addOnce(w["flags"], "remote_exec")
    e = emit(w, fx("exec", "ssh.exec", tool, host["show"], hostCls, 0, "", sayT("runs a command on the remote host {target}", host["show"])))
    if stdin is not None and stdin["secret"] != "":
        flowIntoSink(w, stdin, e, where)
    for a in rest:
        if a["flow"] is not None and a["flow"]["secret"] != "" and e["level"] < 2:
            flowIntoSink(w, a["flow"], e, where)
    mark = len(w["effects"])
    runRemote(w, joinText(rest), stdin if stdin is not None and stdin["secret"] == "" else None, inv["out"])
    soften(w, mark, classifyEnv([host["text"]]))
    return None
