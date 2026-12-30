"""Rules that need more than one word of a command: engine-spec/line-rules.json.

Mirror of app/lib/engine/handlers/lines.ts.

Each rule is a regex over the whole command line in lower case, with single spaces.
"""

from .. import specdata
from ..jsutil import jsRe
from ..jsutil import lazyRe as _re
from ..util import has, lowerAscii, own

COMPILED = {}
GAPS_RE = _re(r"[ \t\r\n]+")


def lineRules():
    table = specdata.table("line-rules")
    return [] if table is None or table.get("rules") is None else table["rules"]


RULES = lineRules()


def matches(src, line):
    re_ = own(COMPILED, src)
    if re_ is None:
        re_ = jsRe(src)
        COMPILED[src] = re_
    return re_.search(line) is not None


def ruleHit(w, tool, line, env):
    """The strongest rule for this command line, with its level after the environment is taken into account. None when none holds."""
    best = None
    low = ""
    raw = ""
    for r in RULES:
        if not has(r["tools"], tool) or (best is not None and best["level"] >= r["level"]):
            continue
        if raw == "":
            raw = GAPS_RE.sub(" ", line) + " "
            low = lowerAscii(raw)
        text = raw if r.get("cased") is True else low
        if not matches(r["re"], text) or (r.get("not") is not None and matches(r["not"], text)):
            continue
        level = r["level"]
        if r.get("env") is not False and level > 0:
            if env == "test":
                continue
            if env == "local" and level == 2:
                level = 1
        best = {"kind": r.get("kind", "change"), "level": level, "rule": r["rule"] if level == r["level"] else "G.local", "say": r["say"]}
    return best


def hasRules(tool):
    """True when a rule exists for the tool, so that callers can skip the work of building the line."""
    for r in RULES:
        if has(r["tools"], tool):
            return True
    return False
