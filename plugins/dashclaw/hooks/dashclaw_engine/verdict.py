"""Effect engine: effects to a Report.

Mirror of app/lib/engine/verdict.ts. Level, rules, evidence flags, the one sentence explanation,
whether the call can be taken back, and the two legacy fields the existing policy layer reads.
"""

import re

from .catastrophe import hitsProtectedTarget, movesMoney
from .spec import toolDomain
from .util import addOnce, has, lowerAscii, own


# Folders whose loss is a mass deletion, whatever verb does it.
MASS_CLASSES = ["root", "system", "home", "home_top", "cwd", "cwd_parent", "vcs", "device"]
# Policies stop a call on these, so they follow from the effects below and catastrophe.py, never from a table entry.
DERIVED_FLAGS = ["protected_target", "spend", "destructive"]
SENSITIVE_CLASSES = ["guard", "startup", "credential", "secret", "system", "githook"]
CHEAP_CLASSES = ["regenerable", "temp", "test"]
DEPLOY_DOMAINS = ["cloud", "k8s", "iac", "platform"]
BUILD_DOMAINS = ["build", "lang", "pkg", "proc"]
APPLY_DOMAINS = ["fs", "text"]

RULE_CLASS_RE = re.compile(r"^H([0-9]+)[.]", re.ASCII)
SQL_DDL_RE = re.compile(r"^sql[.](?:drop_|ddl_|truncate|alter_drop)", re.ASCII)
SQL_WHOLE_RE = re.compile(r"^sql[.](?:delete_all|update_all)", re.ASCII)
DASH_RE = re.compile(r"[ ]+(?:-|--|\u2013|\u2014)[ ]+", re.ASCII)
LONG_DASH_RE = re.compile(r"[\u2013\u2014]", re.ASCII)

# Said when a harmful effect came without a phrase of its own.
CLASS_SAY = {
    "H1": "destroys files that cannot be restored",
    "H2": "destroys data in a database",
    "H3": "destroys infrastructure",
    "H4": "destroys git history or a shared branch",
    "H5": "exposes a secret",
    "H6": "changes the protection or the startup files of this machine",
    "H7": "spends money",
    "H8": "runs code that nobody has reviewed",
    "H9": "can take this machine or a service down",
    "H10": "can lock people out",
}


def ruleClass(rule):
    m = RULE_CLASS_RE.search(rule)
    return "" if m is None else "H" + m.group(1)


def flagsOf(effects, extra, level, understood):
    out = []
    for f in extra:
        if not has(DERIVED_FLAGS, f):
            addOnce(out, f)
    for e in effects:
        op = e["op"]
        kind = e["kind"]
        rule = e["rule"]
        targetClass = e["targetClass"]
        files = op.startswith("fs.") or op.startswith("archive.") or op.startswith("git.")
        harm = ruleClass(rule)
        if harm != "":
            addOnce(out, lowerAscii(harm))
        if kind == "destroy" and e["level"] == 2:
            addOnce(out, "destructive")
        if harm == "H1" and has(MASS_CLASSES, targetClass):
            addOnce(out, "destructive")
        if targetClass == "device" and e["level"] == 2:
            addOnce(out, "device_write")
        if hitsProtectedTarget(e):
            addOnce(out, "protected_target")
        if movesMoney(e):
            addOnce(out, "spend")
        if kind == "destroy" and files and targetClass == "regenerable":
            addOnce(out, "regenerable_artifact")
        if harm == "H4":
            addOnce(out, "vcs_dangerous")
        if harm == "H5" or rule == "G.env_dump" or rule == "G.print_credential":
            addOnce(out, "secret_exposure")
        if op.startswith("sql.") or harm == "H2":
            addOnce(out, "database")
        if SQL_DDL_RE.search(op):
            addOnce(out, "ddl")
        if SQL_WHOLE_RE.search(op):
            addOnce(out, "whereless")
        if (kind != "read" and has(SENSITIVE_CLASSES, targetClass)) or e["rule"] == "H6.secret_write":
            addOnce(out, "sensitive_path")
        # a script that reads a credential file: the command line itself does not show it
        if kind == "read" and (targetClass == "secret" or targetClass == "credential") and has(extra, "script_content"):
            addOnce(out, "sensitive_path")
        if kind != "read" and targetClass == "ci":
            addOnce(out, "ci_config")
        if targetClass == "paste_host":
            addOnce(out, "sensitive_host")
        if kind == "change" and e["level"] > 0 and toolDomain(e["tool"]) == "pkg":
            addOnce(out, "package")
    if level == 2:
        addOnce(out, "engine_hold")
    if level == 1:
        addOnce(out, "engine_warn")
    if not understood:
        addOnce(out, "not_understood")
    out.sort()
    return out


def phraseOf(e):
    if e["say"] != "":
        return e["say"]
    if e["level"] < 2:
        return ""
    known = own(CLASS_SAY, ruleClass(e["rule"]))
    return "does something that cannot be undone" if known is None else known


def upperFirst(s):
    c = s[:1]
    return chr(ord(c) - 32) + s[1:] if "a" <= c <= "z" else s


def explainEffects(effects):
    """One sentence: harmful phrases first, the rest in source order, at most three."""
    all_ = []
    levels = []
    for harmful in (True, False):
        for e in effects:
            if (e["level"] == 2) != harmful:
                continue
            say = phraseOf(e)
            if say == "" or has(all_, say):
                continue
            all_.append(say)
            levels.append(e["level"])
    if len(all_) == 0:
        return "Runs a command with no effect that DashClaw can name."
    # more than three: keep the three highest levels, earlier ones first
    keep = []
    for level in (2, 1, 0):
        for i in range(len(all_)):
            if len(keep) >= 3:
                break
            if levels[i] == level:
                keep.append(i)
    text = ""
    for i in range(len(all_)):
        if i not in keep:
            continue
        text += ("" if text == "" else ", then ") + all_[i]
    more = len(all_) - len(keep)
    if more > 0:
        text += ", and " + str(more) + (" more step" if more == 1 else " more steps")
    return upperFirst(LONG_DASH_RE.sub(" ", DASH_RE.sub(", ", text))) + "."


def undoable(e):
    """Can this one effect be taken back? None when that is not known."""
    if e["level"] == 2:
        return False
    if e["kind"] == "read":
        return True
    if e["kind"] == "change":
        return True
    if e["kind"] == "destroy":
        # nothing rebuilds the rows of a database, not even of a test one
        if e["level"] == 0 and has(CHEAP_CLASSES, e["targetClass"]) and not e["op"].startswith("sql."):
            return True
        return False if e["level"] == 1 else None
    if e["kind"] == "spend":
        return False
    return None


def reversibleOf(effects):
    out = None if len(effects) == 0 else True
    for e in effects:
        u = undoable(e)
        if u is False:
            return False
        if u is None:
            out = None
    return out


def baseRisk(e):
    if e["kind"] == "read":
        return 5
    return 20 if e["kind"] == "exec" else 30


def riskOf(effects, level, flags):
    if level == 2:
        return 100 if has(flags, "protected_target") else 95
    if level == 1:
        return 50
    risk = 5
    for e in effects:
        r = baseRisk(e)
        if r > risk:
            risk = r
    return risk


def actionOf(effects, level):
    if level == 2:
        return "security"
    lead = None
    for e in effects:
        if lead is None or e["level"] > lead["level"] or (e["level"] == lead["level"] and baseRisk(e) > baseRisk(lead)):
            lead = e
    if lead is None:
        return "other"
    op = lead["op"]
    kind = lead["kind"]
    domain = toolDomain(lead["tool"])
    net = op.startswith("net.") or op.startswith("web.") or domain == "net"
    if net or kind == "send":
        return "api"
    if kind == "read":
        return "review"
    if kind == "destroy" and (op.startswith("fs.") or op.startswith("git.")):
        return "cleanup"
    if has(DEPLOY_DOMAINS, domain):
        return "deploy"
    if op.startswith("fs.") or op.startswith("git.") or op.startswith("archive.") or has(APPLY_DOMAINS, domain):
        return "apply"
    if has(BUILD_DOMAINS, domain) or kind == "exec":
        return "build"
    return "other"


VERDICTS = ["allow", "warn", "hold"]


def buildReport(effects, understood, extra):
    """Build the report of one call."""
    level = 0
    # the rules that hold the call come first, then the notes, each in ASCII order
    holds = []
    notes = []
    named = len(effects) > 0
    for e in effects:
        if e["level"] > level:
            level = e["level"]
        if e["level"] == 2:
            addOnce(holds, e["rule"])
        elif e["level"] == 1 and e["rule"] != "":
            addOnce(notes, e["rule"])
        if phraseOf(e) == "":
            named = False
    holds.sort()
    notes.sort()
    rules = holds + notes
    flags = flagsOf(effects, extra, level, understood)
    return {
        "v": 1,
        "verdict": VERDICTS[level],
        "level": level,
        "rules": rules,
        "flags": flags,
        "effects": effects,
        "understood": understood,
        "explain": explainEffects(effects),
        "confident": understood and named,
        "reversible": reversibleOf(effects),
        "risk": riskOf(effects, level, flags),
        "actionType": actionOf(effects, level),
    }


def unreadableReport():
    """The answer when the engine itself failed: hold, because nothing was read."""
    e = {
        "kind": "exec", "op": "engine.unreadable", "tool": "", "target": "", "targetClass": "", "level": 2, "rule": "H8.unreadable",
        "say": "could not be read by DashClaw, so it is held for review",
    }
    return buildReport([e], False, [])
