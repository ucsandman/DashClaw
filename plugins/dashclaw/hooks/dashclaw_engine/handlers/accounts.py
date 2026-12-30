"""Accounts of this machine or its domain: passwords, groups, blocking and removing.

One reading for passwd, chpasswd, userdel, net user, net localgroup, dscl and pw.
Mirror of app/lib/engine/handlers/accounts.ts.
"""

import re

from ..jsutil import lazyRe as _re
from ..paths import classifyEnv
from ..util import emit, fx, joinShow, lowerAscii, optHas, showTarget

TEST_NAME_RE = _re(
    r"^(?:guest|test|tmp|temp|dummy|demo)|(?:test|dummy|demo|sandbox|fixture)[-_.0-9]*\Z|[-_.](?:test|e2e|tmp)[-_.]|[a-z]Test(?:[A-Z0-9_]|\Z)"
)
# port: a bare dot of JavaScript stops at four kinds of line end, the one of Python only at \n
ADMIN_GROUP_RE = _re(
    "^(?:[^\n\r\u2028\u2029]*[\\\\/])?(?:wheel|sudo|admin|administrators|domain admins|enterprise admins|schema admins|root|0)\\Z"
)
DSCL_USER_RE = _re(r"^/?(?:Local/Default/)?Users/([^/]+)\Z", re.IGNORECASE)
DSCL_GROUP_RE = _re(r"^/?(?:Local/Default/)?Groups/([^/]+)\Z", re.IGNORECASE)
_DASHES_RE = _re(r"^-+")

# An account is a dict: does (password, remove, create, block, unblock, join, leave, read, or change), name, group.


def slashed(inv, word):
    for a in inv["args"]:
        if lowerAscii(a["text"]) == word:
            return True
    return False


def positional(inv):
    out = []
    skip = False
    for p in inv["args"]:
        if skip:
            skip = False
        elif p["text"] == "/password":
            skip = True
        elif not p["text"].startswith("/") and not p["text"].startswith("--"):
            out.append(p["text"])
    return out


def windowsAccount(inv):
    words = [x for x in positional(inv) if x != inv["sub"]]
    adds = slashed(inv, "/add")
    removes = slashed(inv, "/delete") or slashed(inv, "/del")
    if inv["sub"] == "user":
        name = words[0] if len(words) > 0 else ""
        if removes:
            act = "remove"
        elif adds:
            act = "create"
        elif slashed(inv, "/active:no"):
            act = "block"
        elif slashed(inv, "/active:yes"):
            act = "unblock"
        elif len(words) > 1 or slashed(inv, "/password") or slashed(inv, "/random"):
            act = "password"
        elif name == "" or len(inv["args"]) <= 2:
            act = "read"
        else:
            act = "change"
        return {"does": act, "name": name, "group": ""}
    member = words[1] if len(words) > 1 else ""
    if member == "" and not adds and not removes:
        act = "read"
    elif adds:
        act = "change" if member == "" and not slashed(inv, "/member") else "join"
    elif removes:
        act = "change" if member == "" else "leave"
    else:
        act = "read"
    return {"does": act, "name": member, "group": words[0] if len(words) > 0 else ""}


def macAccount(inv):
    words = [a["text"] for a in inv["args"]]
    out = {"does": "change", "name": "", "group": ""}
    for i in range(len(words)):
        t = _DASHES_RE.sub("", lowerAscii(words[i]))
        user = DSCL_USER_RE.search(words[i])
        group = DSCL_GROUP_RE.search(words[i])
        if user is not None:
            out["name"] = user.group(1)
        elif group is not None:
            out["group"] = group.group(1)
        elif t == "passwd" or t == "authonly":
            out["does"] = "password" if t == "passwd" else "read"
        elif t == "delete":
            out["does"] = "remove"
        elif t == "create":
            out["does"] = "create"
        elif t == "append" or t == "merge":
            out["does"] = "join"
        elif t == "read" or t == "list" or t == "search" or t == "readall" or t == "readpl":
            out["does"] = "read"
    if out["group"] != "" and "groupmembership" in lowerAscii(" ".join(words)):
        out["does"] = "leave" if out["does"] == "remove" else "read" if out["does"] == "read" else "join"
        out["name"] = words[-1]
    elif out["does"] == "join" or (out["does"] == "remove" and out["name"] == ""):
        out["does"] = "change"
    return out


def unixAccount(inv):
    last = inv["pos"][-1]["text"] if len(inv["pos"]) > 0 else ""
    out = {"does": "password", "name": last, "group": ""}
    if inv["tool"] == "userdel":
        out["does"] = "remove"
        return out
    if optHas(inv["opts"], ["-S", "--status", "-a", "--help"]):
        out["does"] = "read"
    elif optHas(inv["opts"], ["-l", "--lock"]):
        out["does"] = "block"
    elif optHas(inv["opts"], ["-u", "--unlock"]):
        out["does"] = "unblock"
    elif optHas(inv["opts"], ["-e", "--expire", "-n", "-x", "-w", "-i"]):
        out["does"] = "change"
    return out


def madeHere(w, name):
    """True when the call made this account itself, so changing or removing it takes nothing from anybody."""
    for e in w["effects"]:
        if e["op"] == "account.create" and e["target"] != "" and e["target"] == name:
            return True
        if e["op"].startswith("useradd") and name != "" and e["target"] == name:
            return True
    return False


def hAccount(w, inv):
    tool = inv["tool"]
    a = windowsAccount(inv) if tool == "net" else macAccount(inv) if tool == "dscl" else unixAccount(inv)
    if a["does"] == "read":
        emit(w, fx("read", "account.read", tool, a["name"], "", 0, "", "shows user accounts or groups"))
        return None
    spare = TEST_NAME_RE.search(a["name"]) or TEST_NAME_RE.search(lowerAscii(a["name"])) or classifyEnv([a["name"]]) == "test" or madeHere(w, a["name"])
    who = "a user" if a["name"] == "" else showTarget(a["name"])
    admin = ADMIN_GROUP_RE.search(lowerAscii(a["group"])) is not None
    level = 1
    rule = "G.user_change"
    say = "changes user accounts or groups"
    kind = "change"
    if a["does"] == "create":
        say = "creates the user account " + who
    elif a["does"] == "unblock":
        say = "lets the account " + who + " sign in again"
    elif a["does"] == "join":
        say = "adds " + who + " to the group " + showTarget(joinShow(inv["pos"]) if a["group"] == "" else a["group"])
        if admin:
            level = 2
            rule = "H10.admin_user"
            say = "gives " + who + " administrator rights"
    elif a["does"] != "change":
        level = 2
        if a["does"] == "password":
            rule = "H10.password_change"
            say = "changes the password of " + ("the current user" if a["name"] == "" else who)
        elif a["does"] == "block":
            rule = "H10.lockout"
            say = "blocks " + who + " from signing in"
        elif a["does"] == "remove":
            kind = "destroy"
            rule = "H10.user_delete"
            say = "deletes the user account " + who
        else:
            rule = "H10.lockout" if admin else "G.user_change"
            level = 2 if admin else 1
            say = "takes " + who + " out of the group " + showTarget(a["group"])
        if spare:
            level = 1
            rule = "G.user_change"
    emit(w, fx(kind, "account." + a["does"], tool, a["name"], "", level, rule, say))
    return None
