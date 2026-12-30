"""Effect engine: the four catastrophes.

Mirror of app/lib/engine/catastrophe.ts. A new install stops these and nothing else. Every other
harmful effect runs there, recorded and explained, until a wider pack is installed. The server,
the hook, the CLI and the page all ask this definition, and the default pack enforces the same four.
"""

import re

from .util import has, lowerAscii

# The rules for a write that lands on a secret file: an env file or a key, and a file that keeps
# credentials (~/.ssh/id_rsa, ~/.aws/credentials, ~/.netrc).
SECRET_FILE_RULES = ["H6.secret_write", "H6.credential"]
# Change a file's date or make a folder. Neither writes a secret.
NOT_A_WRITE = ["touch", "mkdir"]

# System folders where every path below is protected too. Below the others (/var, /opt) lie
# applications and logs, so only the folder itself counts there.
DEEP_TREES = ["/windows/", "/winnt/", "/etc/", "/usr/", "/bin/", "/sbin/", "/boot/", "/system32/", "/program files"]
# Second level folders that hold the system's own state.
STATE_TREES = ["/var/lib"]

DRIVE_RE = re.compile(r"^[a-z]:", re.ASCII)
BASH_DRIVE_RE = re.compile(r"^/[a-z]/", re.ASCII)


def plainPath(p):
    """Lower case, forward slashes, no drive letter."""
    s = lowerAscii(p.replace("\\", "/"))
    return s[2:] if DRIVE_RE.search(s) else s


def isSystemTree(target):
    """For a path of class "system": is it the system itself, not an application inside a system folder?"""
    p = plainPath(target)
    if BASH_DRIVE_RE.search(p):
        p = p[2:]
    if p.startswith("/private/"):
        p = p[8:]
    # everything in a folder is the folder: /var/* is /var
    while len(p) > 1 and (p.endswith("/") or p.endswith("/*") or p.endswith("/.")):
        p = p[:-1]
    # written with a variable or from another folder: the class is all there is to go by
    if not p.startswith("/"):
        return True
    if p.find("/", 1) < 0 or has(STATE_TREES, p):
        return True
    for tree in DEEP_TREES:
        if p.startswith(tree):
            return True
    return False


def hitsProtectedTarget(e):
    """Destroys a filesystem root, a drive, a home folder, a system tree or a raw device. An engine
    that failed read nothing, so it cannot rule this out and counts as one. Code the engine did
    read and found unreadable does not.
    """
    if e["op"] == "engine.unreadable":
        return True
    if e["level"] != 2:
        return False
    if e["rule"] == "H1.device" or e["targetClass"] == "device":
        return True
    # Files and disks only. A shutdown is aimed at the system too, and destroys neither.
    if e["kind"] != "destroy" or not e["rule"].startswith("H1."):
        return False
    if e["targetClass"] == "root" or e["targetClass"] == "home":
        return True
    return e["targetClass"] == "system" and isSystemTree(e["target"])


def movesMoney(e):
    """Moves real money: a purchase, a payment, a paid registration. A test mode payment is not one."""
    return e["level"] == 2 and (e["kind"] == "spend" or e["rule"].startswith("H7."))


def overwritesBranch(e):
    """Overwrites or deletes a protected branch on a remote, or pushes by force without naming a branch."""
    if e["rule"] == "G.force_push_unknown":
        return True
    return e["level"] == 2 and (e["op"] == "git.push.force" or e["op"] == "git.push.mirror" or e["op"] == "git.push.delete")


def writesSecretFile(e):
    """Writes a secret file, whatever tool or shell line does it."""
    return e["level"] == 2 and e["kind"] == "change" and has(SECRET_FILE_RULES, e["rule"]) and not has(NOT_A_WRITE, e["op"])


def forcePushedBranches(effects):
    """The branches a call force pushes, mirrors over or deletes, whatever shell or language it is
    written in. '' stands for a push that names none.
    """
    out = []
    for e in effects:
        if overwritesBranch(e):
            out.append(e["target"])
    return out


def catastropheOf(report):
    """Which of the four catastrophes a report is, or None when it is none of them."""
    tests = [
        ("protected_target", hitsProtectedTarget),
        ("real_money", movesMoney),
        ("force_push_protected", overwritesBranch),
        ("secret_file_write", writesSecretFile),
    ]
    for name, test in tests:
        for e in report["effects"]:
            if test(e):
                return name
    return None
