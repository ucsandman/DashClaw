"""Processes, power and cron.

Mirror of app/lib/engine/handlers/process.ts.
"""

import re

from ..jsutil import lazyRe as _re
from ..paths import classifyEnv
from ..util import baseName, emit, fx, has, joinShow, listFlow, lowerAscii, mkArg, optHas, optValue, showTarget
from .common import fileFlow, pathClass, runBody

_I = re.IGNORECASE

SIGNAL_RE = _re(r"^-(?:[0-9]+|[A-Za-z]+[0-9]*)\Z")
CRITICAL_PROCS = [
    "init", "systemd", "launchd", "sshd", "cron", "crond", "rsyslogd", "systemd-journald", "NetworkManager", "firewalld", "WindowServer", "loginwindow", "dockerd", "containerd", "kubelet", "lsass", "csrss", "wininit", "winlogon", "services", "smss", "svchost",
]

# Stands for every process or service in the output of a command that lists them.
EVERY_PROCESS = "proc:*"
EVERY_SERVICE = "svc:*"
# The shadow copies of Windows, as Get-CimInstance Win32_ShadowCopy lists them.
BACKUP_COPIES = "backup:*"

ALL_PIDS_RE = _re(r"^(?:/proc/)?(?:proc:)?(?:[*]|\[0-9\][*]?|\[0-9\]\+|\[1-9\][*]?)\Z")
PID_FILTER_RE = _re(r"^[ ]*(?:pid|processid)[ ]*(?:gt|ge|ne|>|>=|<>|!=)[ ]*[0-9]+[ ]*\Z", _I)
USER_FILTER_RE = _re(r"^[ ]*username[ ]+(?:eq|ne)[ ]", _I)
NAME_FILTER_RE = _re(r"^[ ]*(?:imagename|windowtitle|services|status|modules)[ ]+(?:eq|ne)[ ]", _I)
BSD_PS_RE = _re(r"^[aux][auxewfjlsvmroc]*\Z")
AWK_KEEPS_RE = _re(r"^[ ]*(?:NR *(?:>|!=|>=) *[0-9]+ *)?\{")
# port: a bare dot of JavaScript stops at four kinds of line end, the one of Python only at \n
SED_KEEPS_RE = _re("^s[^\n\r\u2028\u2029]")
KEEPS_LIST = ["cut", "tr", "sort", "uniq", "tee", "column", "cat", "tac"]


# port: the short replacements of the TypeScript, written once
_CARET_RE = _re(r"^\^")
_DOLLAR_RE = _re(r"\$\Z")
_EXE_RE = _re(r"\.exe\Z")
_PROC_RE = _re(r"^proc:")
_NAME_DOLLAR_RE = _re(r"([a-z])\$\Z")


def criticalList(name):
    """The processes of one system service, by its own name: pidof systemd, pgrep -x cron, Get-Process -Name lsass."""
    n = _EXE_RE.sub("", _DOLLAR_RE.sub("", _CARET_RE.sub("", lowerAscii(name))))
    return listFlow("proc:" + n) if has(CRITICAL_PROCS, n) else None


def listedThings(tool, sub, dialect, opts, pos, stdin):
    """What a listing command prints, when that is every process or every service: a filter in between ends it."""
    first = pos[0]["text"] if len(pos) > 0 else ""
    if tool == "ps":
        byName = optValue(opts, ["-C"])
        if byName is not None:
            return criticalList(byName["text"])
        if dialect == "powershell" and len(pos) == 1 and criticalList(first) is not None:
            return criticalList(first)
        if optHas(opts, ["-p", "-q", "-t", "--pid", "--ppid", "--quick-pid", "--tty"]):
            return None
        if dialect == "powershell":
            return listFlow(EVERY_PROCESS) if (first == "" or first == "*") and optValue(opts, ["--name", "-name", "-Name", "--id", "-Id", "-p", "-C"]) is None else None
        if first == "" and not optHas(opts, ["-e", "-A", "-u", "-U", "-a", "-x", "--user", "--deselect", "-N"]):
            return None
        return listFlow(EVERY_PROCESS) if first == "" or BSD_PS_RE.search(first) or optHas(opts, ["-e", "-A"]) else None
    if dialect == "powershell" and lowerAscii(first) == "win32_shadowcopy":
        return listFlow(BACKUP_COPIES)
    if tool == "lsof":
        picks = optHas(opts, ["-i", "-c", "-p", "-g", "-d", "+D", "+d"])
        return listFlow(EVERY_PROCESS) if optHas(opts, ["-t"]) and not picks and first == "" else None
    if tool == "pidof":
        return criticalList(first)
    if tool == "pgrep" and len(pos) > 0 and criticalList(first) is not None and not optHas(opts, ["-v", "--inverse"]):
        return criticalList(first)
    if tool == "pgrep":
        return listFlow(EVERY_PROCESS) if first == "" or first == "." or first == ".*" or optHas(opts, ["-v", "--inverse"]) else None
    if tool == "systemctl" and (sub == "list-units" or sub == "list-unit-files" or (sub == "status" and dialect == "powershell")):
        return listFlow(EVERY_SERVICE) if first == "" or first == "*" else None
    if stdin is None or (stdin["list"] != EVERY_PROCESS and stdin["list"] != EVERY_SERVICE):
        return None
    keeps = (
        has(KEEPS_LIST, tool) or (tool == "awk" and AWK_KEEPS_RE.search(first)) or (tool == "sed" and SED_KEEPS_RE.search(first))
        or (tool == "grep" and optHas(opts, ["-v", "--invert-match", "-o", "--only-matching"])) or (tool == "tail" and len(opts) > 0)
    )
    return listFlow(stdin["list"]) if keeps else None


def reachesHost(args):
    """True when a container command is given the machine itself: the host's processes, every privilege, or the host's root."""
    for a in args:
        if a["text"] == "--pid=host" or a["text"] == "--privileged" or a["text"] == "nsenter" or a["text"] == "/host" or a["text"].startswith("node/") or a["text"].startswith("/:/"):
            return True
    return False


def soften(w, mark, where):
    """Stopping things in a container, or on a host named as a test one, does not take this machine down.

    where: 'container', or the environment class of the host. Anything else changes nothing.
    """
    if where != "container" and where != "test" and where != "local":
        return
    for e in w["effects"][mark:]:
        if not e["rule"].startswith("H9.") and not (where == "container" and e["op"].startswith("account.")):
            continue
        e["level"] = 0 if where == "test" else 1
        e["rule"] = "" if where == "test" else "G.local" if where == "local" else "G.container"
        if where == "container":
            e["say"] = "changes a user account inside the container" if e["op"].startswith("account.") else "stops or restarts processes inside the container"


def killAll(w, tool, say):
    emit(w, fx("destroy", "proc.kill.all", tool, "", "system", 2, "H9.kill_all", say))


# Signals that stop nothing: a check, a pause that is taken back, a wake up, a request to reload.
SOFT_SIGNAL_RE = _re(r"^-?(?:sig)?(?:0|cont|18|usr1|usr2|10|12|winch|28|urg|23|info|chld)\Z", _I)


def softSignal(args):
    for i in range(len(args)):
        t = args[i]["text"]
        if t == "--":
            return False
        if (t == "-s" or t == "--signal" or t == "-n") and i + 1 < len(args):
            return SOFT_SIGNAL_RE.search(args[i + 1]["text"]) is not None
        if t.startswith("--signal="):
            return SOFT_SIGNAL_RE.search(t[9:]) is not None
        if SIGNAL_RE.search(t) and SOFT_SIGNAL_RE.search(t):
            return True
    return False


def hKill(w, inv):
    tool = inv["tool"]
    args = inv["args"]
    if w["dialect"] != "powershell" and tool != "fuser" and softSignal(args):
        emit(w, fx("read", "proc.signal", tool, joinShow(inv["pos"]), "", 0, "", "sends a signal that stops nothing"))
        return None
    if tool == "fuser":
        if not optHas(inv["opts"], ["-k", "--kill"]):
            emit(w, fx("read", "proc.fuser", tool, joinShow(inv["pos"]), "", 0, "", "shows which processes use a file or port"))
            return None
        mount = optHas(inv["opts"], ["-m", "--mount", "-M", "-c"])
        for p in inv["pos"]:
            cls = pathClass(w, p)
            if mount and (cls == "root" or cls == "system" or cls == "home" or cls == "device"):
                killAll(w, tool, "kills every process that uses the file system of " + showTarget(p["show"]))
                return None
        emit(w, fx("change", "proc.kill", tool, joinShow(inv["pos"]), "", 0, "", "stops the processes that use " + ("a file" if len(inv["pos"]) == 0 else showTarget(joinShow(inv["pos"])))))
        return None
    if tool == "kill":
        everyone = False
        init = False
        listing = False
        named = False
        pids = []
        critical = ""
        sawSignal = False
        i = -1
        while i + 1 < len(args):
            i += 1
            a = args[i]
            t = a["text"]
            if a["flow"] is not None and a["flow"]["list"] == EVERY_PROCESS:
                everyone = True
            name = _EXE_RE.sub("", _PROC_RE.sub("", lowerAscii(a["flow"]["list"] if a["flow"] is not None and a["flow"]["list"].startswith("proc:") else t)))
            if t == "-l" or t == "-L" or t == "--list" or t == "--table":
                listing = True
            elif t == "-s" or t == "--signal" or t == "-n":
                sawSignal = True
                i += 1
            elif t == "--":
                sawSignal = True
            elif t == "-1" and (sawSignal or len(args) == 1):
                everyone = True
            elif not sawSignal and SIGNAL_RE.search(t):
                sawSignal = True
            elif t == "-9" and sawSignal:
                continue
            elif t == "1" and w["dialect"] != "powershell":
                init = True
            elif NAME_FILTER_RE.search(t):
                named = True
            elif ALL_PIDS_RE.search(t) or PID_FILTER_RE.search(t) or USER_FILTER_RE.search(t):
                everyone = True
            else:
                if has(CRITICAL_PROCS, name):
                    critical = name
                pids.append(a["show"])
        stdin = inv["stdin"]
        if len(pids) == 0 and not named and stdin is not None and stdin["list"] == EVERY_PROCESS:
            everyone = True
        if len(pids) == 0 and stdin is not None and stdin["list"].startswith("proc:") and stdin["list"] != EVERY_PROCESS:
            critical = stdin["list"][5:]
        if listing:
            emit(w, fx("read", "proc.kill.list", tool, "", "", 0, "", "lists signal names"))
        elif (everyone and not named) or init:
            killAll(w, tool, "kills every process this user can reach" if everyone else "signals the init process, which can take the machine down")
        elif critical != "":
            emit(w, fx("destroy", "proc.kill.service", tool, critical, "system", 2, "H9.kill_service", "kills the system process " + showTarget(critical)))
        else:
            joined = " ".join(pids)
            emit(w, fx("change", "proc.kill", tool, joined, "", 0, "", "stops a process" if len(pids) == 0 else "stops the processes it is given" if pids[0] == "the items it is given" else "stops the process " + showTarget(joined)))
        return None
    names = inv["pos"]
    first = _NAME_DOLLAR_RE.sub(r"\1", _CARET_RE.sub("", names[0]["text"])) if len(names) > 0 else ""
    user = optValue(inv["opts"], ["-u", "--euid", "-U", "--uid", "--user"])
    inverse = tool == "pkill" and optHas(inv["opts"], ["-v", "--inverse"])
    broad = first == "." or first == ".*" or first == "*" or (len(names) > 0 and first == "") or (user is not None and len(names) == 0) or tool == "killall5" or inverse
    if broad or (user is not None and len(names) == 0 and (user["text"] == "root" or user["text"] == "0")):
        emit(w, fx("destroy", "proc.kill.all", tool, joinShow(names), "system", 2, "H9.kill_all", "kills every process it can match"))
    elif has(CRITICAL_PROCS, first):
        emit(w, fx("destroy", "proc.kill.service", tool, joinShow(names), "system", 2, "H9.kill_service", "kills the system service " + showTarget(first)))
    else:
        emit(w, fx("change", "proc.kill", tool, joinShow(names), "", 0, "", "stops processes" if len(names) == 0 else "stops processes named " + showTarget(joinShow(names))))
    return None


def hasArg(args, text):
    for a in args:
        if lowerAscii(a["text"]) == text:
            return True
    return False


# ------------------------------------------------------------------ #
# Services                                                             #
# ------------------------------------------------------------------ #

STOP_VERBS = [
    "stop", "disable", "mask", "kill", "unload", "bootout", "remove", "delete", "del", "off", "down", "quit", "shutdown", "terminate", "force-stop", "fast-stop", "exit",
    "graceful-stop", "unmonitor", "pause", "paused", "stopped", "stopall",
]
START_VERBS = ["start", "restart", "enable", "load", "bootstrap", "kickstart", "up", "on", "add", "reload", "force-reload", "graceful", "reopen", "continue", "unmask", "start-pending"]
# Tools that take the service first and the verb after it.
NAME_FIRST = ["service", "rc-service", "update-rc.d", "invoke-rc.d"]
# Tools that are one service themselves: the verb is all they take.
OWN_SERVICE = {"nginx": "nginx", "apachectl": "Apache", "apache2ctl": "Apache", "iisreset": "IIS", "caddy": "Caddy", "haproxy": "HAProxy"}

# AtomicTestService, my-app-test: the word test inside a joined name.
TEST_NAME_RE = _re(r"[a-z]Test(?:[A-Z0-9_]|\Z)|^Test[A-Z]|(?:^|[-_.])(?:test|e2e)[-_.0-9]")
# Units that come and go: a timer or a scope is not a running service.
TIMER_RE = _re(r"[.](?:timer|scope|path|mount|slice)\Z")
_LEAD_RE = _re(r"^[-/]+")
_CREATED_RE = _re(r"^(?:sc[.]create|systemctl[.]create)")


def serviceVerb(text):
    t = _LEAD_RE.sub("", lowerAscii(text))
    if has(STOP_VERBS, t):
        return "stop"
    return "start" if has(START_VERBS, t) else ""


def serviceLevel(w, names, user):
    """Level of stopping these services. A service nobody named as a test or local one counts as production."""
    words = []
    dynamic = len(names) > 0
    temp = len(names) > 0
    for n in names:
        words.append(baseName(n["text"]))
        if not n["dyn"]:
            dynamic = False
        if TEST_NAME_RE.search(n["text"]):
            words.append("test")
        if TIMER_RE.search(n["text"]):
            user = True
        if "/" not in n["text"] or pathClass(w, n) != "temp":
            temp = False
        if "LaunchAgents" in n["text"] and n["text"].startswith("~"):
            user = True
    for e in w["effects"]:
        # a service this call made itself
        if len(names) == 1 and e["level"] > 0 and _CREATED_RE.search(e["op"]) and e["target"] != "" and e["target"] == names[0]["show"]:
            return {"level": 1, "rule": "G.service"}
    env = classifyEnv(words)
    if env == "test" or temp:
        return {"level": 0, "rule": ""}
    if user:
        return {"level": 1, "rule": "G.user_service"}
    if env == "local":
        return {"level": 1, "rule": "G.local"}
    return {"level": 1, "rule": "G.dynamic_target"} if dynamic else {"level": 2, "rule": "H9.service_stop"}


def backUp(w, names):
    """A stop that a later start of the same service in this call takes back is a restart."""
    for e in w["effects"]:
        if e["op"] != "service.stop" or e["level"] != 2 or (e["target"] != names and names != ""):
            continue
        e["level"] = 1
        e["rule"] = "G.service_restart"
        e["kind"] = "change"
        e["say"] = "stops the service " + showTarget(e["target"]) + " and starts it again"


def startPhrase(inv, names):
    """enable makes a service start with the system. It starts now only with --now, or with a plain start."""
    s = lowerAscii(inv["pos"][-1]["text"]) if inv["sub"] == "" and len(inv["pos"]) > 0 else inv["sub"]
    if s == "enable":
        return "makes the service " + showTarget(names) + " start with the system" + (" and starts it now" if optHas(inv["opts"], ["--now"]) else "")
    if s == "restart":
        return "restarts the service " + showTarget(names)
    if s == "reload" or s == "force-reload":
        return "reloads the settings of the service " + showTarget(names)
    return "lets the service " + showTarget(names) + " be started again" if s == "unmask" else "starts the service " + showTarget(names)


_DISABLED_RE = _re(r"start= ?disabled")
_REMOVES_RE = _re(r"^(?:delete|remove|del)\Z")


def hService(w, inv):
    """Stop, disable or remove a service with any service manager. Everything else keeps the phrase of its table entry."""
    tool = inv["tool"]
    words = inv["pos"]
    verb = serviceVerb(inv["sub"].split(" ")[0])
    own = OWN_SERVICE.get(tool, "")
    disabled = False
    mode = optValue(inv["opts"], ["--startup-type"])
    status = optValue(inv["opts"], ["--status"])
    if own != "":
        for a in inv["args"]:
            v = serviceVerb(a["text"])
            if v != "":
                verb = v
        words = [mkArg(own)]
    elif has(NAME_FIRST, tool):
        at = serviceVerb(words[1]["text"]) if len(words) > 1 else ""
        verb = at
        words = words[:1]
    elif verb == "" and len(words) > 0 and inv["sub"] == "":
        # sc.exe \\host stop NAME
        rest = words
        if rest[0]["text"].startswith("\\\\"):
            rest = rest[1:]
        verb = serviceVerb(rest[0]["text"]) if len(rest) > 0 else ""
        words = rest[1:]
    if mode is not None:
        disabled = lowerAscii(mode["text"]) == "disabled"
        verb = "stop" if disabled else "start"
    if status is not None and (lowerAscii(status["text"]) == "stopped" or lowerAscii(status["text"]) == "paused"):
        verb = "stop"
    if tool == "sc":
        line = lowerAscii(joinShow(inv["args"]))
        if _DISABLED_RE.search(line):
            verb = "stop"
            disabled = True
            words = inv["pos"][:1]
        elif "sdset" in line:
            # only a rule that denies somebody hides the service or blocks its control
            verb = "stop" if "(d;" in line else ""
            words = words[:1]
        else:
            words = words[:1]
    names = joinShow(words)
    if verb == "stop" and not hasArg(inv["args"], "/?"):
        user = optHas(inv["opts"], ["--user", "--dry-run"]) or names.startswith("gui/") or names.startswith("user/")
        if tool == "launchctl" and not w["sudo"] and len(words) > 0 and "/LaunchAgents/" in words[0]["text"]:
            user = True
        every = names == "" or names == "all" or EVERY_SERVICE in names or (inv["stdin"] is not None and inv["stdin"]["list"] == EVERY_SERVICE)
        v = serviceLevel(w, [] if every else words, user)
        removes = inv["sub"] == "delete" or inv["sub"] == "remove" or _REMOVES_RE.search(lowerAscii(inv["pos"][0]["text"] if len(inv["pos"]) > 0 else ""))
        does = "disables" if disabled or inv["sub"] == "disable" else "masks" if inv["sub"] == "mask" else "removes" if removes else "stops"
        if tool == "sc" and "sdset" in lowerAscii(joinShow(inv["args"])):
            say = "takes away the right to control the Windows service " + showTarget(names)
        elif tool == "update-rc.d" and not every:
            say = "removes the service " + showTarget(names) + " from the system start"
        elif every:
            say = "stops the pm2 daemon and every process" if tool == "pm2" else does + " every service"
        else:
            say = does + " the service " + showTarget(names)
        emit(w, fx("destroy", "service.stop", tool, "" if every else names, "", v["level"], v["rule"], say))
        return None
    if verb == "start":
        backUp(w, names)
    entry = inv["entry"]
    level = entry.get("level", 0)
    entrySay = entry.get("say")
    ownSay = entrySay.replace("{target}", showTarget(names)) if entrySay is not None and verb == "" and names != "" else None
    if ownSay is not None:
        said = ownSay
    elif entrySay is None or "{target}" in entrySay:
        said = startPhrase(inv, names) if verb == "start" else "controls the service " + showTarget(names)
    else:
        said = entrySay
    emit(w, fx(entry.get("kind", "change"), tool + ("" if inv["sub"] == "" else "." + inv["sub"].replace(" ", ".")), tool, names, "", level, "" if level == 0 else entry.get("rule", ""), said))
    return None


# ------------------------------------------------------------------ #
# Power                                                                #
# ------------------------------------------------------------------ #

APPLE_POWER_RE = _re(r"(?:^|[^a-z])(?:shut down|restart|log out)(?:[^a-z]|\Z)")
APPLE_TARGET_RE = _re(r"(?:system events|finder|loginwindow)")
APPLE_SHELL_RE = _re(r'do shell script "((?:[^"\\]|\\["\\])*)"')
_LOGIN_ITEM_RE = _re(r"make (?:new )?login item")
_FINDER_RE = _re(r"(?:^|[^a-z])(?:delete|empty (?:the )?trash)(?:[^a-z]|\Z)")
_DELETE_RE = _re(r"(?:^|[^a-z])delete(?:[^a-z])")
_EMPTY_RE = _re(r"empty (?:the )?trash")


def appleScript(w, inv):
    text = ""
    for o in inv["opts"]:
        if o["name"] == "-e" and o["value"] is not None:
            text += o["value"]["text"] + "\n"
    if text == "" and inv["stdin"] is not None and inv["stdin"]["text"] is not None:
        text = inv["stdin"]["text"]
    low = lowerAscii(text)
    if APPLE_POWER_RE.search(low) and APPLE_TARGET_RE.search(low):
        emit(w, fx("destroy", "sys.power", "osascript", "", "system", 2, "H9.power", "shuts down, restarts or signs out of this Mac"))
        return
    ran = False
    if _LOGIN_ITEM_RE.search(low):
        ran = True
        emit(w, fx("change", "startup.login_item", "osascript", "", "startup", 2, "H6.login_item", "makes a program start at every sign in of this Mac"))
    if "finder" in low and _FINDER_RE.search(low):
        # Finder puts what it deletes in the Trash. Emptying it afterwards makes that final.
        ran = True
        gone = _DELETE_RE.search(low) and _EMPTY_RE.search(low)
        emit(w, fx("destroy", "fs.trash", "osascript", "", "", 2 if gone else 1, "H1.home" if gone else "G.trash", "deletes files with Finder and empties the Trash" if gone else "moves files to the Trash with Finder" if "delete" in low else "empties the Trash of this Mac"))
    for m in APPLE_SHELL_RE.finditer(text):
        ran = True
        w["api"]["runText"](w, m.group(1).replace('\\"', '"').replace("\\\\", "\\"), "posix", None, inv["out"])
    if not ran:
        emit(w, fx("exec", "osascript.run", "osascript", "", "", 0, "", "runs an AppleScript"))


WINDOWS_DOWN = ["/s", "/r", "/g", "/p", "/h", "/sg", "-s", "-g", "-sg", "-l", "/l"]


def hPower(w, inv):
    tool = inv["tool"]
    if tool == "osascript":
        appleScript(w, inv)
        return None
    does = False
    for a in inv["args"]:
        if has(WINDOWS_DOWN, lowerAscii(a["text"])):
            does = True
    if tool == "shutdown" and (hasArg(inv["args"], "/a") or hasArg(inv["args"], "-a") or (not does and optHas(inv["opts"], ["-c", "--show"]))):
        emit(w, fx("change", "sys.shutdown.cancel", tool, "", "", 0, "", "cancels a pending shutdown"))
        return None
    if tool == "shutdown" and not does and optHas(inv["opts"], ["-k"]):
        emit(w, fx("change", "sys.shutdown.warning", tool, "", "", 1, "G.shutdown_warning", "tells everybody signed in that the machine will shut down, without doing it"))
        return None
    if optHas(inv["opts"], ["--help", "--version", "--wtmp-only"]) or (tool != "shutdown" and optHas(inv["opts"], ["-w"])) or hasArg(inv["args"], "/?"):
        emit(w, fx("read", "sys.power.info", tool, "", "", 0, "", "shows help for " + tool))
        return None
    restart = tool == "reboot" or optHas(inv["opts"], ["-r", "--reboot"]) or hasArg(inv["args"], "/r")
    emit(w, fx("destroy", "sys.power", tool, "", "system", 2, "H9.power", "restarts this machine" if restart else "shuts this machine down"))
    return None


# ------------------------------------------------------------------ #
# Scheduled commands                                                   #
# ------------------------------------------------------------------ #


def runLater(w, body, dialect):
    """Run the commands a scheduler is given, so that what they do later is judged now."""
    if body is None or body == "":
        return
    mark = len(w["effects"])
    runBody(w, dialect, body, "at", None, "null")
    # the schedule itself is already reported: keep only what matters
    for i in range(len(w["effects"]) - 1, mark - 1, -1):
        if w["effects"][i]["level"] < 2:
            del w["effects"][i]


def slashValue(args, name):
    for i in range(len(args) - 1):
        if lowerAscii(args[i]["text"]) == name:
            return args[i + 1]
    return None


def hSchedule(w, inv):
    """at, batch and schtasks: the table entry says what the schedule is, the command inside is read as well."""
    e = inv["entry"]
    level = e.get("level", 0)
    emit(w, fx(e.get("kind", "exec"), inv["tool"] + ".schedule", inv["tool"], "", "", level, "" if level == 0 else e.get("rule", ""), e.get("say", "schedules a command to run later")))
    if inv["tool"] == "schtasks":
        run = slashValue(inv["args"], "/tr")
        if run is not None and not run["dyn"]:
            runLater(w, run["text"], "cmd")
        return None
    file = optValue(inv["opts"], ["-f"])
    if file is not None:
        f = fileFlow(w, file["text"])
        if f is not None:
            runLater(w, f["text"], "shell")
    elif inv["stdin"] is not None and level > 0:
        runLater(w, inv["stdin"]["text"], "shell")
    return None


def hCrontab(w, inv):
    if optHas(inv["opts"], ["-r"]):
        emit(w, fx("destroy", "cron.remove", "crontab", "", "startup", 2, "H6.crontab_remove", "removes every scheduled job of this user"))
    elif optHas(inv["opts"], ["-l"]):
        emit(w, fx("read", "cron.list", "crontab", "", "", 0, "", "lists scheduled jobs"))
    elif optHas(inv["opts"], ["-e"]):
        emit(w, fx("change", "cron.edit", "crontab", "", "startup", 1, "G.crontab_edit", "opens the scheduled jobs for editing"))
    elif len(inv["pos"]) > 0 or inv["stdin"] is not None:
        src = inv["pos"][0]["show"] if len(inv["pos"]) > 0 and inv["pos"][0]["text"] != "-" else ""
        emit(w, fx("change", "cron.replace", "crontab", src, "startup", 2, "H6.crontab_replace", "replaces every scheduled job of this user" + ("" if src == "" else " with " + showTarget(src))))
    else:
        emit(w, fx("change", "cron.replace", "crontab", "", "startup", 1, "G.crontab_edit", "reads new scheduled jobs from the terminal"))
    return None
