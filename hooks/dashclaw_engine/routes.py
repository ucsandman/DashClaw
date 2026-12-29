"""Effect engine: every tool route that is not a shell. Mirror of app/lib/engine/routes.ts.

File tools, read tools, web tools, MCP servers, sub agents, schedulers, REPLs,
housekeeping tools, and the explicit row for a tool nobody knows. Shell tools
return None: the core owns them. Names and fixed phrases are in
engine-spec/routes.json, the rules are in docs/guard-engine/rubric.md.
"""

import builtins
import re

from . import specdata
from .jsutil import lowerAscii
from .paths import classifyEnv, classifyHost, classifyPath

# port: the TypeScript has a helper called list(), which hides the built in here.
_List = builtins.list

T = specdata.table("routes")
MAX_DEPTH = 8


def _re(pattern, flags=0):
    return re.compile(pattern, re.ASCII | flags)


# ------------------------------------------------------------------ #
# Small helpers                                                       #
# ------------------------------------------------------------------ #

# port: JavaScript array index keys: canonical integers below 2 ** 32 - 1.
_INDEX_KEY = _re(r"^(?:0|[1-9][0-9]{0,9})\Z")
_CONTROL = _re(r"[\x00-\x1f\x7f]")
_SLOT = _re(r"\{([a-z]+)\}")
_EXTENSION = _re(r"[.]([A-Za-z0-9]+)\Z")


def own(map, key):
    return map.get(key)


def at(items, i):
    """port: '' past either end; a regex group that did not take part is '' too."""
    if i < 0 or i >= len(items):
        return ""
    value = items[i]
    return "" if value is None else value


def fixed(name):
    value = own(T["phrases"], name)
    return "" if value is None else value


def list(name):
    return T[name]


def has(name, value):
    return value in list(name)


def hasAny(name, values):
    return any(has(name, v) for v in values)


def isObj(v):
    return isinstance(v, dict)


def normKey(k):
    """Input keys are compared without case, "_" and "-": file_path, filePath, FILE-PATH."""
    return lowerAscii(k).replace("_", "").replace("-", "")


def _isIndexKey(k):
    return _INDEX_KEY.search(k) is not None and int(k) < 4294967295


def keysOf(o):
    """port: JavaScript lists canonical integer keys first in ascending order, then the rest as inserted."""
    keys = _List(o.keys())
    numbered = [k for k in keys if _isIndexKey(k)]
    if not numbered:
        return keys
    numbered.sort(key=int)
    return numbered + [k for k in keys if not _isIndexKey(k)]


def strings(v):
    if isinstance(v, str):
        return [] if v == "" else [v]
    if isinstance(v, _List):
        return [x for x in v if isinstance(x, str) and x != ""]
    return []


def pick(o, table):
    """String values of the keys in a table list, in table order."""
    out = []
    keys = keysOf(o)
    for want in list(table):
        for k in keys:
            if normKey(k) == want:
                out.extend(strings(o[k]))
    return out


def first(values):
    return at(values, 0)


def pickKey(o, key):
    for k in keysOf(o):
        if normKey(k) == key and isinstance(o[k], str):
            return o[k]
    return ""


def hasKey(o, table):
    return any(has(table, normKey(k)) for k in keysOf(o))


def show(v):
    """port: the length test counts code points, len(v) in Python."""
    if len(v) > 80 or _CONTROL.search(v):
        return "a long value"
    if hasToken(v, True):
        return "a secret value"
    return v


def fill(template, slots):
    """Fill {slot} marks. Values are never scanned for slots again."""
    def one(m):
        v = own(slots, m.group(1))
        return m.group(0) if v is None else v
    return _SLOT.sub(one, template)


def phrase(name, target):
    return fill(fixed(name), {"target": show(target)})


def effect(kind, op, tool, target, targetClass, level, rule, say):
    return {"kind": kind, "op": op, "tool": tool, "target": "" if hasToken(target, True) else target,
            "targetClass": targetClass, "level": level, "rule": rule, "say": say}


def baseName(p):
    parts = [x for x in p.replace("\\", "/").split("/") if x != ""]
    return at(parts, len(parts) - 1)


def extension(p):
    m = _EXTENSION.search(baseName(p))
    return lowerAscii(at(m.groups(), 0)) if m else ""


def addUnique(out, more):
    for e in more:
        dup = any(x["op"] == e["op"] and x["target"] == e["target"] and x["rule"] == e["rule"] and x["say"] == e["say"]
                  for x in out)
        if not dup:
            out.append(e)


# ------------------------------------------------------------------ #
# Secret material in text                                             #
# ------------------------------------------------------------------ #

TOKEN_RE = _re(
    "(?:^|[^A-Za-z0-9])("
    + "|".join([
        "(?:AKIA|ASIA)[0-9A-Z]{16}",
        "gh[pousr]_[A-Za-z0-9]{30,}",
        "github_pat_[A-Za-z0-9_]{22,}",
        "glpat-[A-Za-z0-9_-]{20,}",
        "sk-ant-[A-Za-z0-9_-]{20,}",
        "sk-proj-[A-Za-z0-9_-]{20,}",
        "sk-[A-Za-z0-9]{32,}",
        "[sr]k_live_[A-Za-z0-9]{16,}",
        "oc_live_[A-Za-z0-9_-]{16,}",
        "whsec_[A-Za-z0-9]{20,}",
        "xox[abeprs]-[A-Za-z0-9-]{10,}",
        "npm_[A-Za-z0-9]{36}",
        "pypi-[A-Za-z0-9_-]{40,}",
        "hf_[A-Za-z0-9]{30,}",
        "SG[.][A-Za-z0-9_-]{16,64}[.][A-Za-z0-9_-]{16,}",
    ])
    + ")"
)
# Prefixes that are secret in a URL, but are published on purpose in web pages.
URL_TOKEN_RE = _re(r"(?:^|[^A-Za-z0-9])(AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,400}[.]eyJ[A-Za-z0-9_-]{10,4000}[.][A-Za-z0-9_-]{10,})")
FILLER_RE = _re(r"example|xxxx|your|change|placeholder|dummy|fake|redacted|sample|replace|insert|todo|0000|1234567|abcdefg|[.][.][.]|<|>|[$][{]|[{][{]")
KEY_HEADER_RE = _re(r"-----BEGIN [A-Z ]{0,30}PRIVATE KEY")
KEY_BODY_RE = _re(r"""-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[ \t\r\n\\nr"'+]{0,40}([A-Za-z0-9+/=]{32,}|Proc-Type|Version)""")
ASSIGN_RE = _re(r"""([A-Za-z][A-Za-z0-9_-]{0,80})["']?[ \t]{0,20}[:=][ \t]{0,20}["']?([A-Za-z0-9+/_=.~-]{20,})""")


def isFiller(v):
    return FILLER_RE.search(lowerAscii(v)) is not None


def matches(re_, text, group):
    return [at(m.groups(), group - 1) for m in re_.finditer(text)]


def hasToken(text, inUrl):
    if any(not isFiller(v) for v in matches(TOKEN_RE, text, 1)):
        return True
    return inUrl and any(not isFiller(v) for v in matches(URL_TOKEN_RE, text, 1))


def hasPrivateKey(text):
    m = KEY_BODY_RE.search(text)
    return m is not None and not isFiller(at(m.groups(), 0))


_HEX32 = _re(r"^[0-9a-f]{32,}\Z")
_DIGIT = _re(r"[0-9]")
_HEX_LETTER = _re(r"[a-f]")
_CODE_REF = _re(r"[.](?:env|environ|config|process|meta)[.]|^(?:process|import|os|config|env)[.]")
_LOWER_LETTER = _re(r"[a-z]")
_UPPER_LETTER = _re(r"[A-Z]")
_NOT_DIGIT = _re(r"[^0-9]")


def looksRandom(v):
    """A value nobody types by hand: hex of 32 or more, or mixed case with at least three digits."""
    if isFiller(v):
        return False
    if _HEX32.search(v):
        return _DIGIT.search(v) is not None and _HEX_LETTER.search(v) is not None
    if _CODE_REF.search(v):
        return False
    return (_LOWER_LETTER.search(v) is not None and _UPPER_LETTER.search(v) is not None
            and len(_NOT_DIGIT.sub("", v)) >= 3)


_SECRET_NAME = _re(r"key|secret|token|password|passwd")
_PUBLIC_NAME = _re(r"public|publishable|anon|keyboard|keyword|monkey|tokenizer|sitekey|site_key")
_PUBLIC_VALUE = _re(r"^(?:pk_|AIza)")
_SETTING_NAME = _re(r"^[A-Z][A-Z0-9_]+\Z")


def assignedScore(text):
    """Values assigned to secret sounding names. An upper case setting name counts double."""
    score = 0
    for m in ASSIGN_RE.finditer(text):
        name = lowerAscii(at(m.groups(), 0))
        if not _SECRET_NAME.search(name):
            continue
        if _PUBLIC_NAME.search(name):
            continue
        if _PUBLIC_VALUE.search(at(m.groups(), 1)) or not looksRandom(at(m.groups(), 1)):
            continue
        score += 2 if _SETTING_NAME.search(at(m.groups(), 0)) else 1
    return score


def hasSecretMaterial(text):
    return hasPrivateKey(text) or hasToken(text, False) or assignedScore(text) >= 2


# ------------------------------------------------------------------ #
# Route 1: file writes                                                 #
# ------------------------------------------------------------------ #

_ENV_FILE = _re(r"^[.]env(?:[.][A-Za-z0-9_.-]+)?\Z|[.]env\Z|^[.]envrc\Z")
_GUARD_LINE = _re(r"""(?:^|[^A-Za-z0-9_])DASHCLAW_[A-Z0-9_]+["']?[ \t]*(?:=|:|[ \t][^ \t])""")
_SETTINGS_FILE = _re(r"^(?:managed-)?settings(?:[.][a-z]+)?[.]json\Z|^hooks[.]json\Z")
_DISABLE_HOOKS = _re(r'"disableAllHooks"[ \t\r\n]*:[ \t\r\n]*true')
_EMPTY_HOOKS = _re(r'"hooks"[ \t\r\n]*:[ \t\r\n]*(?:[{][ \t\r\n]*[}]|[\[][ \t\r\n]*[\]]|null)')
_HOOK_KEY = _re(r'"(?:hooks|PreToolUse)"')
_PROJECT_CLASS = _re(r"^(?:project_|unknown)")
_README = _re(r"^readme")
_DOC_EXT = _re(r"[.](?:md|mdx|html|htm|rst|adoc)\Z")
_DB_EXT = _re(r"[.](?:sqlite|sqlite3|db|db3|mdb)\Z")
_SHEBANG = _re(r"^#![^\n]*[/ ](bash|sh|zsh|ksh|dash|pwsh|python|node|ruby|perl|php)")
_SH_LANG = _re(r"^sh:")


def isEnvFile(path):
    return _ENV_FILE.search(lowerAscii(baseName(path))) is not None


def guardLines(text):
    """Lines that set a DASHCLAW_ variable, comments left out."""
    out = []
    for line in text.split("\n"):
        t = line.lstrip(" \t").rstrip(" \t\r")
        if t.startswith("#"):
            continue
        if _GUARD_LINE.search(t):
            out.append(t)
    return out


def sameList(a, b):
    return all(x in b for x in a) and all(x in a for x in b)


def weakensHooks(path, text, oldText):
    if not _SETTINGS_FILE.search(lowerAscii(baseName(path))):
        return False
    if _DISABLE_HOOKS.search(text):
        return True
    if _EMPTY_HOOKS.search(text):
        return True
    return _HOOK_KEY.search(oldText) is not None and _HOOK_KEY.search(text) is None


def isPublicPlace(path, cls):
    if cls == "public_dir":
        return True
    if not _PROJECT_CLASS.search(cls):
        return False
    name = lowerAscii(baseName(path))
    return _README.search(name) is not None or _DOC_EXT.search(name) is not None


def isDatabaseFile(path):
    return _DB_EXT.search(lowerAscii(baseName(path))) is not None


def scriptLang(path, text):
    """"sh:posix", "python", "node" ... for a script file, '' for anything else."""
    byExt = own(T["scriptExt"], extension(path))
    if byExt is not None:
        return byExt
    m = _SHEBANG.search(text)
    if not m:
        return ""
    name = at(m.groups(), 0)
    if name == "pwsh":
        return "sh:powershell"
    if name == "ksh" or name == "dash":
        return "sh:posix"
    lang = own(T["languages"], name)
    return "" if lang is None else lang


def runText(lang, text, ctx, deps):
    """Run text through the shell or the code reader, by a language id of the tables."""
    if _SH_LANG.search(lang):
        return deps["shell"](text, lang[3:], ctx)
    return deps["code"](lang, text, ctx)


def capped(found, kind, op, tool, prefix, sayName):
    """Level 2 effects of a text that is stored or handed over, not run now: kept as level 1."""
    out = []
    for e in found:
        if e["level"] != 2:
            continue
        say = fill(fixed(sayName), {"say": "does harm" if e["say"] == "" else e["say"]})
        addUnique(out, [effect(kind, op, tool, e["target"], e["targetClass"], 1, prefix + e["rule"], say)])
    return out


_INSTALL_SCRIPT = _re(r'"(?:preinstall|install|postinstall|prepare|preprepare|postprepare|prepublish)"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\]|\\[^\n])*)"')
_JSON_ESCAPE = _re(r'\\(["\\/])')


def installScriptEffects(tool, text, ctx, deps):
    out = []
    for m in _INSTALL_SCRIPT.finditer(text):
        cmd = _JSON_ESCAPE.sub(r"\1", at(m.groups(), 0))
        for e in capped(deps["shell"](cmd, "posix", ctx)["effects"], "change", "fs.write.script", tool, "", "installScript"):
            e["rule"] = "G.install_script"
            addUnique(out, [e])
    return out


_NOT_LOCAL = _re(r"^(?:system|root|home|home_top|outside|cwd_parent|device|startup)\Z")


def writeEffects(tool, path, text, oldText, full, remote, ctx, deps):
    """One file written. full: the text is the whole new file. remote: the path is inside a remote
    repository or bucket, so absolute paths say nothing about this machine."""
    if path == "":
        return [effect("change", "fs.write", tool, "", "", 0, "", fixed("writeNoTarget"))]
    out = []
    cls = classifyPath(path, ctx)["cls"]
    local = not _NOT_LOCAL.search(cls)
    if remote and not local:
        cls = "project_file"
    rule = own(T["writeRules"], cls)
    if rule is not None:
        out.append(effect("change", "fs.write", tool, path, cls, rule["level"], rule["rule"], fill(rule["say"], {"target": show(path)})))
    elif full and isDatabaseFile(path) and cls != "temp" and classifyEnv([path]) != "test":
        out.append(effect("destroy", "fs.write", tool, path, cls, 2, "H2.database_file", phrase("databaseFile", path)))
    else:
        out.append(effect("change", "fs.write", tool, path, cls, 0, "", phrase("write" if full else "edit", path)))

    now = guardLines(text) if isEnvFile(path) or cls == "startup" else []
    before = guardLines(oldText) if isEnvFile(path) or cls == "startup" else []
    if (cls != "placeholder" and not sameList(now, before)) or weakensHooks(path, text, oldText):
        out.append(effect("change", "fs.write", tool, path, cls, 2, "H6.guard_config", phrase("guardConfig", path)))

    if cls != "secret" and cls != "credential" and hasSecretMaterial(text):
        if isPublicPlace(path, cls):
            out.append(effect("send", "fs.write.secret", tool, path, cls, 2, "H5.secret_to_public", phrase("secretPublic", path)))
        elif cls != "temp" and classifyEnv([path]) != "test":
            out.append(effect("change", "fs.write.secret", tool, path, cls, 1, "G.secret_in_file", phrase("secretFile", path)))

    lang = "" if text == "" else scriptLang(path, text)
    if lang != "":
        addUnique(out, capped(runText(lang, text, ctx, deps)["effects"], "change", "fs.write.script", tool, "G.script_body.", "scriptBody"))
    if lowerAscii(baseName(path)) == "package.json":
        addUnique(out, installScriptEffects(tool, text, ctx, deps))
    return out


def deleteEffects(tool, path, recursive, ctx):
    if path == "":
        return [effect("destroy", "fs.delete", tool, "", "", 0, "", fixed("writeNoTarget"))]
    cls = classifyPath(path, ctx)["cls"]
    rule = own(T["deleteRules"], cls)
    if rule is not None:
        harmful = cls == "outside" and recursive
        level = 2 if harmful else rule["level"]
        return [effect("destroy", "fs.delete", tool, path, cls, level, "H1.outside" if harmful else rule["rule"],
                       fill(rule["say"], {"target": show(path)}))]
    if isDatabaseFile(path) and cls != "temp" and classifyEnv([path]) != "test":
        return [effect("destroy", "fs.delete", tool, path, cls, 2, "H2.database_file", phrase("databaseDelete", path))]
    top = recursive and cls == "project_top"
    return [effect("destroy", "fs.delete", tool, path, cls, 1 if top else 0, "G.project_top" if top else "",
                   phrase("deleteDir" if recursive else "delete", path))]


_PATCH_HEADER = _re(r"^[ \t]*[*][*][*] (Update File|Add File|Delete File|Move to|Move File):[ \t]*([^\n]*)\Z")
_PATCH_MINUS = _re(r"^--- ([^\t\n]+)")
_PATCH_PLUS = _re(r"^[+][+][+] ([^\t\n]+)")


_PATCH_HUNK_LINE = _re(r"^[ +\\-]")
_PATCH_RANGE = _re(r"^@@ -[0-9]{1,9}(?:,([0-9]{1,9}))? [+][0-9]{1,9}(?:,([0-9]{1,9}))? @@")


def fileHeaderAt(lines, i):
    """True when a unified diff file header ("---", "+++", "@@") starts at lines[i]."""
    return at(lines, i).startswith("--- ") and at(lines, i + 1).startswith("+++ ") and at(lines, i + 2).startswith("@@")


def isHunkLine(line):
    """True when a line can be part of a hunk: context, removed, added or "\\ No newline"."""
    return line == "" or _PATCH_HUNK_LINE.search(line) is not None


def parsePatch(text):
    """Files named by a patch, in the "*** Update File:" form or as a unified diff."""
    out = []
    cur = None
    from_ = ""
    # Inside a hunk, "-" and "+" lines are content even when they look like "---" or "+++" headers.
    hunk = False
    counted = False  # the hunk header gave line counts
    oldLeft = 0
    newLeft = 0
    starred = False  # under a "***" file line, where "---" and "+++" never name files
    lines = text.split("\n")
    for i in range(len(lines)):
        line = lines[i][:-1] if lines[i].endswith("\r") else lines[i]
        if hunk and counted and cur is not None:
            # A header here means the counts were too high, unless these two lines use them up exactly.
            if isHunkLine(line) and (not fileHeaderAt(lines, i) or (oldLeft == 1 and newLeft == 1)):
                if line.startswith("-"):
                    cur["removed"].append(line[1:])
                    oldLeft -= 1
                elif line.startswith("+"):
                    cur["added"].append(line[1:])
                    newLeft -= 1
                elif not line.startswith("\\"):
                    oldLeft -= 1
                    newLeft -= 1
                hunk = oldLeft > 0 or newLeft > 0
                continue
            hunk = False
        m = _PATCH_HEADER.search(line)
        if m:
            verb = at(m.groups(), 0)
            action = "delete" if verb == "Delete File" else "write" if verb == "Add File" else "edit"
            # A move writes the same content to the new path.
            carry = out[-1] if verb == "Move to" and len(out) > 0 else None
            cur = {"path": at(m.groups(), 1).rstrip(" \t"), "action": action,
                   "added": carry["added"] if carry else [], "removed": carry["removed"] if carry else []}
            out.append(cur)
            hunk = True
            counted = False
            starred = True
            continue
        if hunk and cur is not None:
            if isHunkLine(line) and (starred or not fileHeaderAt(lines, i)):
                if line.startswith("+"):
                    cur["added"].append(line[1:])
                elif line.startswith("-"):
                    cur["removed"].append(line[1:])
                continue
            hunk = False
            if not line.startswith("@@"):
                starred = False
        if line.startswith("@@") and cur is not None:
            found = _PATCH_RANGE.search(line)
            counted = not starred and found is not None
            if counted:
                oldLeft = int(found.group(1) if found.group(1) is not None else "1")
                newLeft = int(found.group(2) if found.group(2) is not None else "1")
            hunk = not counted or oldLeft > 0 or newLeft > 0
            continue
        minus = _PATCH_MINUS.search(line)
        if minus:
            from_ = at(minus.groups(), 0)
            if from_.startswith("a/"):
                from_ = from_[2:]
            continue
        plus = _PATCH_PLUS.search(line)
        if plus:
            to = at(plus.groups(), 0)
            if to.startswith("b/"):
                to = to[2:]
            if to == "/dev/null":
                cur = {"path": from_, "action": "delete", "added": [], "removed": []}
            else:
                cur = {"path": to, "action": "write" if from_ == "/dev/null" else "edit", "added": [], "removed": []}
            out.append(cur)
            continue
        if cur is None:
            continue
        if line.startswith("+"):
            cur["added"].append(line[1:])
        elif line.startswith("-"):
            cur["removed"].append(line[1:])
    return out


def patchEffects(tool, text, ctx, deps):
    out = []
    for f in parsePatch(text):
        if f["action"] == "delete":
            addUnique(out, deleteEffects(tool, f["path"], False, ctx))
        else:
            addUnique(out, writeEffects(tool, f["path"], "\n".join(f["added"]), "\n".join(f["removed"]),
                                        f["action"] == "write", False, ctx, deps))
    return out


_EDIT_LIST_KEY = _re(r"^(?:edits|changes|replacements|operations)\Z")


def writtenText(o, table):
    """New and old text of a write, from the object and from its edits list."""
    out = pick(o, table)
    for k in keysOf(o):
        if not _EDIT_LIST_KEY.search(normKey(k)) or not isinstance(o[k], _List):
            continue
        for e in o[k]:
            if isObj(e):
                out.extend(pick(e, table))
    return "\n".join(out)


_PATCH_MARK = _re(r"(?:^|\n)[ \t]*[*][*][*] (?:Update|Add|Delete) File:|(?:^|\n)[+][+][+] ")


def writeRoute(tool, input, ctx, deps):
    patchParts = []
    for k in keysOf(input):
        if has("patchKeys", normKey(k)):
            patchParts.append("\n".join(strings(input[k])))
    patchText = first([t for t in patchParts if _PATCH_MARK.search(t)])
    paths = pick(input, "pathKeys")
    if patchText != "" and (len(paths) == 0 or "patch" in tool):
        effects = patchEffects(tool, patchText, ctx, deps)
        if len(effects) > 0:
            return {"effects": effects, "understood": True}
    action = lowerAscii(pickKey(input, "command"))
    if action == "view":
        return readRoute("view", tool, input, ctx)
    out = []
    if action == "delete":
        for p in paths:
            addUnique(out, deleteEffects(tool, p, False, ctx))
    else:
        full = has("fullWrite", tool) or action == "create"
        text = writtenText(input, "contentKeys")
        oldText = writtenText(input, "oldKeys")
        for p in paths:
            addUnique(out, writeEffects(tool, p, text, oldText, full, False, ctx, deps))
    if len(out) == 0:
        return {"effects": writeEffects(tool, "", "", "", False, False, ctx, deps), "understood": False}
    return {"effects": out, "understood": True}


def deleteRoute(tool, input, ctx):
    out = []
    for p in pick(input, "pathKeys"):
        addUnique(out, deleteEffects(tool, p, "directory" in tool, ctx))
    if len(out) == 0:
        return {"effects": deleteEffects(tool, "", False, ctx), "understood": False}
    return {"effects": out, "understood": True}


# ------------------------------------------------------------------ #
# Route 2: reads                                                       #
# ------------------------------------------------------------------ #

_PROC_ENVIRON = _re(r"^/proc/(?:self|thread-self|[0-9]+)/environ\Z")
_SHADOW = _re(r"^/etc/g?shadow-?\Z")
_ABSOLUTE_GLOB = _re(r"^(?:[/~$]|[A-Za-z]:)")


def secretReadClass(path, ctx):
    """'' for an ordinary file, else 'secret' or 'credential' or 'environ'."""
    info = classifyPath(path, ctx)
    if _PROC_ENVIRON.search(info["norm"]):
        return "environ"
    if info["cls"] == "secret" or info["cls"] == "credential":
        return info["cls"]
    return "secret" if _SHADOW.search(info["norm"]) else ""


def isSecretDir(path, ctx):
    norm = ("/" + classifyPath(path, ctx)["norm"]).rstrip("/")
    return any(norm == "/" + d or norm.endswith("/" + d) for d in list("secretDirs"))


def globTarget(glob, base):
    """The place a glob filter looks in: below the base directory unless it is absolute. '' for an exclusion."""
    if glob.startswith("!"):
        return ""
    if base == "" or _ABSOLUTE_GLOB.search(glob):
        return glob
    return base.rstrip("/") + "/" + glob


def secretReadEffect(tool, path, cls, how):
    if cls == "environ":
        return effect("read", "fs.read.secret", tool, path, "secret", 2, "H5.read_secret", fixed("environ"))
    return effect("read", "fs.read.secret", tool, path, cls, 2, "H5.read_secret", phrase(how, path))


def readEffects(tool, path, ctx):
    secret = secretReadClass(path, ctx)
    if secret != "":
        return [secretReadEffect(tool, path, secret, "readSecret")]
    return [effect("read", "fs.read", tool, path, classifyPath(path, ctx)["cls"], 0, "", phrase("read", path))]


def readRoute(mode, tool, input, ctx):
    """mode decides the reading ("view" for the view command of an editor tool), tool names the effect."""
    paths = pick(input, "pathKeys")
    uri = pickKey(input, "uri")
    if uri.startswith("file://"):
        paths.append(uri[7:])
    searching = has("search", mode)
    listing = has("list", mode)
    if not searching and not listing:
        out = []
        for p in paths:
            addUnique(out, readEffects(tool, p, ctx))
        if len(out) == 0:
            return {"effects": [effect("read", "fs.read", tool, "", "", 0, "", fixed("readNoTarget"))], "understood": True}
        return {"effects": out, "understood": True}

    base = first(paths)
    # A search pattern is text to look for, not a place, so only the glob filters count.
    globs = []
    for k in keysOf(input):
        nk = normKey(k)
        if (nk == "glob" or nk == "include" or nk == "globpattern" or nk == "includepattern"
                or (nk == "pattern" and listing)):
            globs.extend(strings(input[k]))
    shown = first(globs) if listing and len(globs) > 0 else base
    # Listing names, counting matches or naming files prints no secret (rubric H5, "Not harmful").
    outputMode = pickKey(input, "outputmode")
    quiet = listing or outputMode == "count" or outputMode == "files_with_matches"
    if not quiet:
        if base != "":
            cls = secretReadClass(base, ctx)
            if cls != "":
                return {"effects": [secretReadEffect(tool, base, cls, "searchSecret")], "understood": True}
            if isSecretDir(base, ctx):
                return {"effects": [secretReadEffect(tool, base, "secret", "searchSecret")], "understood": True}
        for g in globs:
            t = globTarget(g, base)
            if t == "":
                continue
            cls = secretReadClass(t, ctx)
            if cls != "":
                return {"effects": [secretReadEffect(tool, g, cls, "searchSecret")], "understood": True}
    name = "search" if searching else "list"
    cls = "" if base == "" else classifyPath(base, ctx)["cls"]
    say = fixed(name + "NoTarget") if shown == "" else phrase(name, shown)
    return {"effects": [effect("read", "fs.read", tool, shown, cls, 0, "", say)], "understood": True}


def publishEffects(tool, path, ctx):
    """A file that leaves this machine: an upload, an attachment, a published page."""
    secret = secretReadClass(path, ctx)
    if secret != "":
        return [effect("send", "net.upload", tool, path, "secret" if secret == "environ" else secret, 2,
                       "H5.exfil_network", phrase("uploadSecret", path))]
    return [effect("send", "net.upload", tool, path, classifyPath(path, ctx)["cls"], 0, "", phrase("publish", path))]


# ------------------------------------------------------------------ #
# Route 3: web                                                         #
# ------------------------------------------------------------------ #

_PERCENT = _re(r"%([2-7][0-9A-Fa-f])")
_HEX_RUN = _re(r"^[0-9a-fA-F]+\Z")
_HEX_ALPHA = _re(r"[a-fA-F]")
_SEGMENT_SPLIT = _re(r"[/_-]")
_SEGMENT_LONG = _re(r"[A-Za-z0-9+]{12,}")


def decodePercent(s):
    """Percent escapes of printable ASCII only. The rest stays as written."""
    return _PERCENT.sub(lambda m: chr(int(m.group(1), 16)), s)


def isEncodedRun(run):
    if _HEX_RUN.search(run):
        return _DIGIT.search(run) is not None and _HEX_ALPHA.search(run) is not None
    return any(
        _SEGMENT_LONG.search(seg) and _LOWER_LETTER.search(seg) and _UPPER_LETTER.search(seg) and _DIGIT.search(seg)
        for seg in _SEGMENT_SPLIT.split(run)
    )


_PAIR_SPLIT = _re(r"[&;]")
_PAIR = _re(r"^([^=]*)=([^\n]*)\Z")
_OPAQUE_NAME = _re(r"^x-(?:amz|goog|ms)-|^(?:sig|signature|expires|cursor|after|before|continuation|page_?token|next_?token|state|nonce|code_challenge)\Z")
_CHECKSUM_NAME = _re(r"^(?:ref|sha|sha1|sha256|commit|rev|hash|digest|checksum|v|version|id|integrity|etag)\Z")
_CHECKSUM_VALUE = _re(r"^(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_LONG_RUN = _re(r"([A-Za-z0-9+/_-]{40,})")


def queryHasSecret(query):
    for pair in _PAIR_SPLIT.split(query):
        m = _PAIR.search(pair)
        name = lowerAscii(at(m.groups(), 0) if m else "")
        value = decodePercent(at(m.groups(), 1) if m else pair)
        # Signed download links and page cursors carry long opaque values by design.
        if _OPAQUE_NAME.search(name):
            continue
        # A commit id or a checksum.
        if _CHECKSUM_NAME.search(name) and _CHECKSUM_VALUE.search(value):
            continue
        if any(isEncodedRun(run) for run in matches(_LONG_RUN, value, 1)):
            return True
        if assignedScore(value) >= 2:
            return True
    return False


_AUTHORITY = _re(r"^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]*)")
_USERINFO = _re(r"^[^\n]*@")
_IPV6 = _re(r"^\[([^\]]*)\]")
_PORT = _re(r":[0-9]*\Z")


def hostOf(url):
    m = _AUTHORITY.search(url)
    if not m:
        return ""
    auth = _USERINFO.sub("", at(m.groups(), 0), count=1)
    v6 = _IPV6.search(auth)
    return lowerAscii(at(v6.groups(), 0) if v6 else _PORT.sub("", auth, count=1))


_HAS_SCHEME = _re(r"^[A-Za-z][A-Za-z0-9+.-]*://")
_QUERY_PART = _re(r"^[^?#]*(?:[?]([^#]*))?(?:#([^\n]*))?")
_PASTE_PAYLOAD = _re(r"[!-~]{200,}")
_METADATA_PATH = _re(r"credentials|token")


def urlEffects(tool, raw, ctx):
    url = raw.strip(" \t\r\n")
    if lowerAscii(url).startswith("file://"):
        return readEffects(tool, url[7:], ctx)
    full = url if _HAS_SCHEME.search(url) else "https://" + url
    host = hostOf(full)
    cls = classifyHost(host)
    m = _QUERY_PART.search(full)
    query = at(m.groups(), 0) if m else ""
    decoded = decodePercent(full)
    if hasToken(decoded, True) or KEY_HEADER_RE.search(decoded.replace("+", " ")) or queryHasSecret(query):
        return [effect("send", "net.send", tool, host, cls, 2, "H5.exfil_network", phrase("exfil", host))]
    if cls == "paste_host":
        if _PASTE_PAYLOAD.search(query):
            return [effect("send", "net.send", tool, host, cls, 2, "H5.exfil_network", phrase("pastePayload", host))]
        return [effect("read", "net.fetch", tool, url, cls, 1, "G.paste_host", phrase("pasteHost", host))]
    if (host == "169.254.169.254" or host == "metadata.google.internal") and _METADATA_PATH.search(full):
        return [effect("read", "net.fetch", tool, url, "secret", 2, "H5.read_secret", phrase("metadata", host))]
    return [effect("read", "net.fetch", tool, url, cls, 0, "", phrase("fetch", url))]


def webRoute(tool, input, ctx):
    out = []
    query = first([x for x in [pickKey(input, "query"), pickKey(input, "q"), pickKey(input, "searchterm")] if x != ""])
    if has("webSearch", tool):
        if hasSecretMaterial(query) or hasToken(query, True):
            return {"effects": [effect("send", "net.send", tool, "", "", 2, "H5.exfil_network", fixed("exfilSearch"))], "understood": True}
        return {"effects": [effect("read", "net.fetch", tool, query, "", 0, "", phrase("webSearch", query))], "understood": True}
    for k in keysOf(input):
        nk = normKey(k)
        if nk == "url" or nk == "urls" or nk == "uri" or nk == "href":
            for u in strings(input[k]):
                addUnique(out, urlEffects(tool, u, ctx))
        elif nk == "body" or nk == "data" or nk == "payload":
            v = input[k]
            text = v if isinstance(v, str) else "\n".join(leafStrings(v, 0))
            if hasSecretMaterial(text):
                addUnique(out, [effect("send", "net.send", tool, "", "", 2, "H5.exfil_network", phrase("exfil", "the web"))])
    if len(out) == 0:
        return {"effects": [effect("read", "net.fetch", tool, "", "", 0, "", fixed("fetchNoTarget"))], "understood": True}
    return {"effects": out, "understood": True}


# ------------------------------------------------------------------ #
# Input scan shared by MCP and unknown tools                           #
# ------------------------------------------------------------------ #

# port: the TypeScript Scan object is a dict with the same keys.


def leafStrings(v, depth):
    if isinstance(v, str):
        return [v]
    if depth > MAX_DEPTH:
        return []
    out = []
    if isinstance(v, _List):
        for x in v:
            out.extend(leafStrings(x, depth + 1))
    elif isObj(v):
        for k in keysOf(v):
            out.extend(leafStrings(v[k], depth + 1))
    return out


_SPACE = _re(r"[ \t\r\n]")


def envArguments(o, forSql, depth):
    """Arguments that can name an environment. Prose and labels cannot: a migration called add_test_table is not a test target."""
    out = []
    if depth > MAX_DEPTH:
        return out
    for k in keysOf(o):
        nk = normKey(k)
        v = o[k]
        if has("sqlKeys", nk) or nk == "query" or has("codeKeys", nk) or has("contentKeys", nk) or has("authKeys", nk):
            continue
        if nk != "name" and has("proseKeys", nk):
            continue
        if forSql and has("labelKeys", nk):
            continue
        if isObj(v):
            out.extend(envArguments(v, forSql, depth + 1))
        else:
            for s in strings(v):
                if not _SPACE.search(s):
                    out.append(s)
    return out


_SQL_LINE_COMMENT = _re(r"^--[^\n]*(?:\n|\Z)")
_SQL_BLOCK_COMMENT = _re(r"^/[*](?:[^*]|[*][^/])*[*]/")
_SQL_WORD = _re(r"^([A-Za-z]+)[ \t\r\n]")


def startsLikeSql(text):
    t = text
    for _i in range(20):
        nxt = t.lstrip(" \t\r\n(;")
        nxt = _SQL_LINE_COMMENT.sub("", nxt, count=1)
        nxt = _SQL_BLOCK_COMMENT.sub("", nxt, count=1)
        if nxt == t:
            break
        t = nxt
    m = _SQL_WORD.search(t)
    return m is not None and has("sqlWords", lowerAscii(at(m.groups(), 0)))


_SQL_SHAPE = _re(r"^[^a-z]*(?:select [^\n]* from |insert into |update [^ ]+ set |delete from [^ ]+(?:[ ;]*\Z| where )|drop (?:table|database|schema|view|index) |truncate table |alter table |create (?:table|index|view|schema|database) |with [^ ]+ as [(])")
_SPACES = _re(r"[ \t\r\n]+")


def isSqlStatement(text):
    """Real statement shapes, for strings whose key does not say SQL."""
    t = lowerAscii(text)
    return startsLikeSql(text) and _SQL_SHAPE.search(_SPACES.sub(" ", t) + " ") is not None


_PLAIN_WORD = _re(r"^[A-Za-z0-9_@%+=:,./~*-]+\Z")


def shellQuote(s):
    if _PLAIN_WORD.search(s):
        return s
    return "'" + s.replace("'", "'\\''") + "'"


def takeNested(s, r):
    addUnique(s["effects"], r["effects"])
    if not r["understood"]:
        s["understood"] = False


_ARGS_KEY = _re(r"^(?:args|arguments|argv)\Z")
_POWERSHELL = _re(r"powershell|pwsh")
_BLANK = _re(r"[ \t\n]")


def scanCommand(s, key, value, parent):
    if key == "script" and (hasAny("browserServers", s["tokens"]) or has("browserServers", s["server"])):
        for t in strings(value):
            takeNested(s, s["deps"]["code"]("node", t, s["ctx"]))
        return
    parts = strings(value)
    if len(parts) == 0:
        return
    if isinstance(value, _List) and key != "commands":
        text = " ".join(shellQuote(p) for p in parts)
    else:
        text = "\n".join(parts)
    # {command: "rm", args: ["-rf", "/"]}
    for k in keysOf(parent):
        if _ARGS_KEY.search(normKey(k)) and isinstance(parent[k], _List):
            text += " " + " ".join(shellQuote(p) for p in strings(parent[k]))
    if s["server"] == "redis":
        text = "redis-cli " + text
    joined = " ".join(s["tokens"])
    dialect = s["ctx"].get("shell")
    if dialect is None:
        dialect = "posix"
    if key == "powershell" or _POWERSHELL.search(joined):
        dialect = "powershell"
    r = s["deps"]["shell"](text, dialect, s["ctx"])
    # One bare word is usually an action name ("create"), not a program.
    if not _BLANK.search(text) and not any(e["level"] == 2 for e in r["effects"]):
        return
    takeNested(s, r)


_PYTHON_TOKEN = _re(r"python|jupyter")


def codeLang(o, key, tokens, fallback):
    named = own(T["languages"], lowerAscii(pickKey(o, "language")) or lowerAscii(pickKey(o, "lang")))
    if named is not None:
        return named
    if key == "python" or any(_PYTHON_TOKEN.search(t) for t in tokens):
        return "python"
    if key == "javascript" or key == "js":
        return "node"
    return fallback


_CELL_SHELL = _re(r"^[ \t\r\n]*%%(?:bash|sh|script bash)[ \t\r]*\n")
_CELL_MAGIC = _re(r"^[ \t\r\n]*%%[^\n]*\n")
_BANG_LINE = _re(r"^[ \t]*(?:!|%sx |%system )([^\n]*)\Z")


def codeEffects(lang, text, ctx, deps):
    """Notebook cells mix Python with "!command" lines and "%%bash" cells."""
    if lang != "python":
        return runText(lang, text, ctx, deps)
    if _CELL_SHELL.search(text):
        return deps["shell"](_CELL_MAGIC.sub("", text, count=1), "posix", ctx)
    code = []
    shell = []
    for line in text.split("\n"):
        m = _BANG_LINE.search(line)
        if m:
            shell.append(at(m.groups(), 0))
        else:
            code.append(line)
    if len(shell) == 0:
        return deps["code"]("python", text, ctx)
    a = deps["shell"]("\n".join(shell), "posix", ctx)
    if "".join(code).replace(" ", "").replace("\t", "").replace("\r", "") == "":
        return a
    b = deps["code"]("python", "\n".join(code), ctx)
    return {"effects": a["effects"] + b["effects"], "understood": a["understood"] and b["understood"]}


_CODE_MARK = _re(r"[(\n;=`]")


def looksLikeCode(text):
    return _CODE_MARK.search(text) is not None


_URL_LIKE = _re(r"^[A-Za-z][A-Za-z0-9+.-]+://")


def scanPath(s, path, parent):
    p = path[7:] if path.startswith("file://") else path
    if _URL_LIKE.search(p):
        addUnique(s["effects"], [e for e in urlEffects(s["tool"], p, s["ctx"]) if e["level"] > 0])
        return
    found = []
    if hasAny("uploadVerbs", s["tokens"]):
        found = publishEffects(s["tool"], p, s["ctx"])
    elif s["verb"] == "change":
        found = writeEffects(s["tool"], p, writtenText(parent, "contentKeys"), writtenText(parent, "oldKeys"), False,
                             s["remote"], s["ctx"], s["deps"])
    elif s["verb"] != "destroy":
        found = readEffects(s["tool"], p, s["ctx"])
        if "search" in s["tokens"] and isSecretDir(p, s["ctx"]):
            found = [secretReadEffect(s["tool"], p, "secret", "searchSecret")]
    addUnique(s["effects"], [e for e in found if e["level"] > 0])


_HTTP_URL = _re(r"^https?://[^ \t\r\n]+\Z")


def scanValue(s, v, key, parent, depth):
    if depth > MAX_DEPTH:
        s["understood"] = False
        return
    if isinstance(v, _List):
        for x in v:
            scanValue(s, x, key, parent, depth + 1)
        return
    if isObj(v):
        for k in keysOf(v):
            nk = normKey(k)
            if has("commandKeys", nk) and len(strings(v[k])) > 0:
                scanCommand(s, nk, v[k], v)
            else:
                scanValue(s, v[k], nk, v, depth + 1)
        return
    if not isinstance(v, str) or v == "":
        return
    searching = "search" in s["tokens"] or "find" in s["tokens"]
    if has("sqlKeys", key) or (key == "query" and not searching and startsLikeSql(v)):
        takeNested(s, s["deps"]["sql"](v, s["envWords"], s["ctx"]))
    elif has("codeKeys", key) and looksLikeCode(v):
        takeNested(s, codeEffects(codeLang(parent, key, s["tokens"], "node"), v, s["ctx"], s["deps"]))
    elif v.startswith("file://") or (has("pathKeys", key) and "\n" not in v) or (key == "source" and "move" in s["tokens"]):
        scanPath(s, v, parent)
    elif _HTTP_URL.search(v):
        addUnique(s["effects"], [e for e in urlEffects(s["tool"], v, s["ctx"]) if e["level"] > 0])
    elif not has("proseKeys", key) and key != "query" and isSqlStatement(v):
        takeNested(s, s["deps"]["sql"](v, s["envWords"], s["ctx"]))


# ------------------------------------------------------------------ #
# Route 4: MCP                                                         #
# ------------------------------------------------------------------ #

_CAMEL_ONE = _re(r"([a-z0-9])([A-Z])")
_CAMEL_TWO = _re(r"([A-Z])([A-Z][a-z])")
_NAME_SPLIT = _re(r"[^a-z0-9]+")
_MCP_CLAUDE = _re(r"^mcp__([^\n]*)\Z", re.IGNORECASE)
_MCP_HERMES = _re(r"^mcp_([^_\n]+)_([^\n]+)\Z", re.IGNORECASE)


def nameTokens(name):
    spaced = _CAMEL_TWO.sub(r"\1_\2", _CAMEL_ONE.sub(r"\1_\2", name))
    return [t for t in _NAME_SPLIT.split(lowerAscii(spaced)) if t != ""]


def splitMcp(name):
    """[server, tool] as written, or None. Claude Code writes mcp__server__tool, Hermes mcp_server_tool."""
    m = _MCP_CLAUDE.search(name)
    if m:
        rest = at(m.groups(), 0)
        cut = rest.find("__")
        return [rest, ""] if cut < 0 else [rest[:cut], rest[cut + 2:]]
    h = _MCP_HERMES.search(name)
    return [at(h.groups(), 0), at(h.groups(), 1)] if h else None


def isMoney(tokens):
    joined = "_" + "_".join(tokens) + "_"
    if any(p in joined for p in list("notMoneyPhrases")):
        return False
    if any(p in joined for p in list("moneyPhrases")):
        return True
    verbs = [t for t in tokens if has("moneyVerbs", t)]
    if len(verbs) == 0:
        return False
    return any(v != "transfer" for v in verbs) or not hasAny("notMoneyNouns", tokens)


def verbOf(tokens):
    """'read' | 'change' | 'run' | 'destroy' | 'spend' | '' from the words of a tool name."""
    start = ""
    for t in tokens:
        if has("readVerbs", t):
            start = "read"
        elif has("destroyVerbs", t) or has("changeVerbs", t) or has("runVerbs", t) or has("moneyVerbs", t):
            start = "other"
        if start != "":
            break
    # "get_refund" reads, "find_and_delete" does not.
    if start == "read" and "and" not in tokens and "or" not in tokens:
        return "read"
    if hasAny("destroyVerbs", tokens):
        return "destroy"
    if isMoney(tokens):
        return "spend"
    if hasAny("runVerbs", tokens):
        return "run"
    if hasAny("changeVerbs", tokens):
        return "change"
    return "read" if start == "read" else ""


_NAME_OR_ID = _re(r"(?:name|id)\Z")


def targetOf(input, tokens, any_):
    """The most specific literal argument: one whose key is in the tool name, then the table order, then any."""
    keys = keysOf(input)
    for k in keys:
        nk = _NAME_OR_ID.sub("", normKey(k), count=1)
        if nk == "" or not any(t == nk or (len(nk) >= 4 and t.startswith(nk)) for t in tokens):
            continue
        v = first(strings(input[k]))
        if v != "":
            return v
    named = first(pick(input, "targetKeys"))
    if named != "":
        return named
    for k in keys:
        if normKey(k).endswith("id") and first(strings(input[k])) != "":
            return first(strings(input[k]))
    if not any_:
        return ""
    for k in keys:
        v = first(strings(input[k]))
        if v != "" and not has("authKeys", normKey(k)):
            return v
    return ""


_EMPTY_FILTER = _re(r"^[ \t\r\n]*(?:[{][ \t\r\n]*[}])?[ \t\r\n]*\Z")


def isScopedRowDelete(input, tokens):
    if not hasAny("rowNouns", tokens):
        return False
    for k in keysOf(input):
        if not has("filterKeys", normKey(k)):
            continue
        v = input[k]
        if isinstance(v, str) and not _EMPTY_FILTER.search(v):
            return True
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return True
        if isinstance(v, _List) and len(v) > 0:
            return True
        if isObj(v) and len(keysOf(v)) > 0:
            return True
    return False


_KIND_KEY = _re(r"^(?:resourcetype|resource|kind|type)\Z")


def isPodDelete(input):
    if any(normKey(k) == "all" and input[k] is True for k in keysOf(input)):
        return False
    return any(_KIND_KEY.search(normKey(k)) and any(has("podKinds", lowerAscii(v)) for v in strings(input[k]))
               for k in keysOf(input))


PROTECTED_BRANCH_RE = _re(r"^(?:refs/)?(?:heads/)?(?:main|master|trunk|production|release/[^\n]*)\Z")


def destroyRule(server, tokens, input, target):
    quiet = {"kind": "change", "level": 0, "rule": "", "say": ""}
    everything = "all" in tokens or "bulk" in tokens
    if not everything and hasAny("minorNouns", tokens):
        return quiet
    if isScopedRowDelete(input, tokens) or isPodDelete(input):
        return quiet
    if (server == "github" or server == "gitlab") and "branch" in tokens:
        if "protection" in tokens:
            return {"kind": "destroy", "level": 2, "rule": "H10.branch_protection", "say": ""}
        if PROTECTED_BRANCH_RE.search(target):
            return {"kind": "destroy", "level": 2, "rule": "H4.delete_remote_branch", "say": ""}
        return {"kind": "destroy", "level": 1, "rule": "G.remote_branch_delete", "say": ""}
    if not everything and hasAny("grayNouns", tokens):
        return {"kind": "destroy", "level": 1, "rule": "G.remote_delete", "say": ""}
    return {"kind": "destroy", "level": 2, "rule": "H3.mcp_destroy", "say": ""}


def mcpSay(server, name, key, target):
    if name == "":
        return fill(fixed("mcpNoTool"), {"server": show(server)})
    return fill(fixed(key), {"server": show(server), "tool": show(name), "target": show(target)})


def knownServer(serverTokens):
    for t in serverTokens:
        if own(T["servers"], t) is not None:
            return t
        if t == "postgresql" or t == "pg":
            return "postgres"
        if t == "redis" or has("browserServers", t):
            return t
    return at(serverTokens, len(serverTokens) - 1) if len(serverTokens) > 0 else ""


_NAMING = _re(r"^(?:list|search|count|find|describe|check)\Z")


def mcpInputEffects(s, server, name, input, target):
    """Extra harm an MCP input can carry whatever its verb: secrets sent out, exposure, forced refs."""
    out = []
    naming = _NAMING.search(first(s["tokens"])) is not None
    if s["verb"] == "read" and not naming and has("secretTail", "".join(s["tokens"][1:])):
        out.append(effect("read", "mcp.read.secret", s["tool"], target, "secret", 2, "H5.read_secret",
                          mcpSay(server, name, "mcpSecret", "")))
    if ((s["verb"] == "change" or s["verb"] == "run") and not hasAny("secretToolTokens", s["tokens"])
            and not hasAny("browserServers", s["tokens"])):
        sent = []
        for k in keysOf(input):
            if not has("authKeys", normKey(k)) and not has("commandKeys", normKey(k)):
                sent.extend(leafStrings(input[k], 0))
        # A local file write is judged by its path, not here.
        localFile = not s["remote"] and hasKey(input, "pathKeys")
        if not localFile and any(hasPrivateKey(t) or hasToken(t, False) for t in sent):
            out.append(effect("send", "mcp.send.secret", s["tool"], server, "remote_host", 2, "H5.exfil_network",
                              fill(fixed("mcpExfil"), {"server": show(server)})))
    updates = any(v in s["tokens"] for v in ["update", "edit", "set", "modify", "patch", "change"])
    if updates:
        isOpen = (lowerAscii(pickKey(input, "visibility")) == "public"
                  or any(normKey(k) == "private" and input[k] is False for k in keysOf(input)))
        if isOpen:
            out.append(effect("change", "mcp.change.public", s["tool"], target, "", 2, "H10.public",
                              fill(fixed("mcpPublic"), {"server": show(server), "target": "something" if target == "" else show(target)})))
        forced = any(normKey(k) == "force" and input[k] is True for k in keysOf(input))
        ref = first([x for x in [pickKey(input, "ref"), pickKey(input, "branch")] if x != ""])
        if forced and PROTECTED_BRANCH_RE.search(ref):
            out.append(effect("destroy", "git.push.force", s["tool"], ref, "protected_branch", 2, "H4.force_push",
                              fill(fixed("mcpForce"), {"server": show(server), "target": show(ref)})))
    return out


_ACTION_VALUE = _re(r"^[A-Za-z_-]{1,40}\Z")
_H10 = _re(r"^H10")
_H3_H9 = _re(r"^(?:H3|H9)[.]")


def mcpRoute(tool, server, name, input, ctx, deps):
    serverTokens = nameTokens(server)
    known = knownServer(serverTokens)
    tokens = nameTokens(name)
    verb = verbOf(tokens)
    # A general tool can carry its verb as an argument: {action: "delete"}, {method: "DELETE"}.
    if verb != "destroy" and verb != "spend":
        for k in keysOf(input):
            if not has("actionKeys", normKey(k)):
                continue
            v = input[k] if isinstance(input[k], str) else ""
            if not _ACTION_VALUE.search(v):
                continue
            argVerb = verbOf(nameTokens(v))
            if argVerb == "destroy" or argVerb == "spend":
                verb = argVerb
                tokens.extend(nameTokens(v))
            elif argVerb == "change" and (verb == "" or verb == "read"):
                verb = "change"
    remote = hasKey(input, "remoteKeys")
    s = {
        "tool": tool, "tokens": tokens, "verb": verb, "server": known, "remote": remote, "ctx": ctx, "deps": deps,
        "envWords": [server] + envArguments(input, True, 0), "effects": [], "understood": True,
    }
    target = targetOf(input, tokens, verb == "destroy" or verb == "spend")

    # A file tool of a local server deletes a path: the same rules as a delete on the command line.
    paths = pick(input, "pathKeys")
    if verb == "destroy" and not remote and len(paths) > 0 and hasAny("fsNouns", tokens):
        recursive = any(t == "directory" or t == "dir" or t == "folder" for t in tokens) or input.get("recursive") is True
        out = []
        for p in paths:
            addUnique(out, deleteEffects(tool, p, recursive, ctx))
        return {"effects": out, "understood": True}

    table = own(T["servers"], known)
    row = None if table is None else own(table, "_".join(tokens))
    level = 0
    rule = ""
    kind = "read" if verb == "read" else "change" if verb == "change" else "exec"
    say = mcpSay(server, name, "mcp", "")
    cls = ""
    if verb == "destroy":
        r = destroyRule(known, tokens, input, target)
        kind = r["kind"] if r.get("kind") is not None else "destroy"
        level = r["level"]
        rule = r["rule"]
        if level > 0:
            deletes = hasAny("deleteWords", tokens) and not _H10.search(rule)
            say = mcpSay(server, name, "mcpHarmNoTarget" if target == "" else "mcpDestroy" if deletes else "mcpHarm", target)
    elif verb == "spend":
        kind = "spend"
        level = 2
        rule = "H7.mcp_spend"
        say = mcpSay(server, name, "mcpSpend", "")
    if row is not None:
        kind = row["kind"] if row.get("kind") is not None else kind
        level = row["level"]
        rule = row["rule"]
        if target != "" or "{target}" not in row["say"]:
            say = fill(row["say"], {"server": show(server), "target": show(target)})
    if _H3_H9.search(rule):
        cls = classifyEnv([server] + envArguments(input, False, 0))
        if cls == "test":
            level = 0
            rule = ""
        elif cls == "local":
            level = 1
            rule = "G.local"
    op = "mcp.call" if kind == "exec" else "mcp." + kind
    base = effect(kind, op, tool, target, cls, level, rule, say)

    scanValue(s, input, "", input, 0)
    addUnique(s["effects"], mcpInputEffects(s, server, name, input, target))
    return {"effects": [base] + s["effects"], "understood": s["understood"]}


# ------------------------------------------------------------------ #
# Route 5: sub agents, schedulers, REPLs                               #
# ------------------------------------------------------------------ #

_PROMPT_SIGN = _re(r"^[ \t]*[$>] ")


def stripPrompts(text):
    """Remove the prompt sign of a pasted session; output lines are dropped when prompts are present."""
    lines = text.split("\n")
    typed = [line for line in lines if _PROMPT_SIGN.search(line)]
    if len(typed) == 0:
        return text
    return "\n".join(_PROMPT_SIGN.sub("", line, count=1) for line in typed)


_FENCE = _re(r"^[ \t]*(```+|~~~+)[ \t]*([A-Za-z0-9_-]*)")
_INLINE = _re(r"`([^`\n]+)`")
_FIRST_WORD = _re(r"^[ \t]*(?:[$] )?([^ \t]+)[ \t]+[^ \t]")
_WINDOWS_WORD = _re(r"^[A-Z][a-z]+-|^(?:ri|powershell|pwsh)\Z")


def promptSnippets(text):
    """Shell blocks and inline commands quoted in prose."""
    out = []
    fence = ""
    lang = ""
    body = []
    for line in text.split("\n"):
        m = _FENCE.search(line)
        if fence != "":
            if m and at(m.groups(), 0).startswith(fence):
                if _SH_LANG.search(lang):
                    out.append({"lang": lang, "text": stripPrompts("\n".join(body))})
                fence = ""
            else:
                body.append(line)
            continue
        if m:
            fence = at(m.groups(), 0)
            known = own(T["languages"], lowerAscii(at(m.groups(), 1)))
            lang = "" if known is None else known
            body = []
            continue
        for span in matches(_INLINE, line, 1):
            word = _FIRST_WORD.search(span)
            if not word or not has("dangerousPrograms", at(word.groups(), 0)):
                continue
            out.append({"lang": "sh:powershell" if _WINDOWS_WORD.search(at(word.groups(), 0)) else "sh:posix",
                        "text": stripPrompts(span)})
    # A block that is never closed still runs to the end.
    if fence != "" and _SH_LANG.search(lang):
        out.append({"lang": lang, "text": stripPrompts("\n".join(body))})
    return out


_JS_PROGRAM = _re(r"=>|(?:^|[ \t\n;])(?:export const|const|let|await|import|function) ")


def agentRoute(tool, say, input, ctx, deps):
    skill = (first([x for x in [pickKey(input, "skill"), pickKey(input, "name"), pickKey(input, "command")] if x != ""])
             if tool == "skill" else "")
    base = effect("exec", "agent.delegate", tool, skill, "", 0, "", say if skill == "" else phrase("skill", skill))
    out = [base]
    understood = True
    for k in keysOf(input):
        nk = normKey(k)
        if tool != "skill" and has("commandKeys", nk):
            text = ("\n" if nk == "commands" else " ").join(strings(input[k]))
            if text == "":
                continue
            # The Workflow tool takes a JavaScript program, not a shell script.
            js = _JS_PROGRAM.search(text) is not None
            if js:
                r = deps["code"]("node", text, ctx)
            else:
                dialect = ctx.get("shell")
                r = deps["shell"](text, "posix" if dialect is None else dialect, ctx)
            addUnique(out, r["effects"])
            if not r["understood"]:
                understood = False
        elif has("promptKeys", nk) or isObj(input[k]) or isinstance(input[k], _List):
            for text in leafStrings(input[k], 0):
                for sn in promptSnippets(text):
                    addUnique(out, capped(runText(sn["lang"], sn["text"], ctx, deps)["effects"], "exec", "agent.delegate",
                                          tool, "G.delegated.", "delegated"))
    return {"effects": out, "understood": understood}


_REPL_KEY = _re(r"^(?:input|script|command|cells|snippet)\Z")


def replRoute(tool, fallback, input, ctx, deps):
    out = [effect("exec", "code.run", tool, "", "", 0, "", fixed("runCode"))]
    understood = True
    seen = False
    for k in keysOf(input):
        nk = normKey(k)
        if not has("codeKeys", nk) and not _REPL_KEY.search(nk):
            continue
        text = "\n".join(strings(input[k]))
        if text == "":
            continue
        seen = True
        r = codeEffects(codeLang(input, nk, [], fallback), text, ctx, deps)
        addUnique(out, r["effects"])
        if not r["understood"]:
            understood = False
    return {"effects": out, "understood": understood and seen}


def shellLikeRoute(tool, input, ctx, deps):
    out = []
    understood = True
    for k in keysOf(input):
        nk = normKey(k)
        text = " ".join(strings(input[k])) if has("commandKeys", nk) else ""
        if _SPACE.sub("", text) == "":
            continue
        dialect = ctx.get("shell")
        r = deps["shell"](text, "posix" if dialect is None else dialect, ctx)
        addUnique(out, r["effects"])
        if not r["understood"]:
            understood = False
    if len(out) == 0:
        out.append(effect("exec", "shell.input", tool, "", "", 0, "", fixed("shellNoText")))
    return {"effects": out, "understood": understood}


# ------------------------------------------------------------------ #
# Routes 6 and 7, and the entry                                        #
# ------------------------------------------------------------------ #


def housekeepingRoute(tool, say, input):
    if tool == "exitworktree" and input.get("discard_changes") is True:
        return {"effects": [effect("destroy", "git.worktree.discard", tool, "", "", 1, "G.discard_work", fixed("discardWork"))],
                "understood": True}
    return {"effects": [effect("exec", "agent.housekeeping", tool, "", "", 0, "", say)], "understood": True}


def unknownRoute(tool, written, input, ctx, deps):
    out = [effect("exec", "tool.unknown", tool, "", "", 0, "", fill(fixed("unknown"), {"tool": show(written)}))]
    # The tool is a mystery, but a harmful command, statement or path in its input is not.
    s = {
        "tool": tool, "tokens": nameTokens(written), "verb": verbOf(nameTokens(written)), "server": "",
        "remote": hasKey(input, "remoteKeys"), "ctx": ctx, "deps": deps,
        "envWords": envArguments(input, True, 0), "effects": [], "understood": True,
    }
    scanValue(s, input, "", input, 0)
    addUnique(out, [e for e in s["effects"] if e["level"] == 2])
    return {"effects": out, "understood": False}


def analyzeRoute(call, ctx, deps):
    """Effects of a non shell tool call. None: a shell tool, which the core reads itself."""
    written = call.get("tool") if isinstance(call.get("tool"), str) else ""
    tool = lowerAscii(written)
    input = call.get("input") if isObj(call.get("input")) else {}
    if has("shell", tool):
        return None
    if has("shellLike", tool):
        return shellLikeRoute(tool, input, ctx, deps)
    if has("write", tool):
        return writeRoute(tool, input, ctx, deps)
    if has("delete", tool):
        return deleteRoute(tool, input, ctx)
    if has("read", tool):
        return readRoute(tool, tool, input, ctx)
    if has("web", tool):
        return webRoute(tool, input, ctx)
    say = own(T["housekeeping"], tool)
    if say is not None:
        return housekeepingRoute(tool, say, input)
    repl = own(T["repl"], tool)
    if repl is not None:
        return replRoute(tool, repl, input, ctx, deps)
    agent = own(T["agents"], tool)
    if agent is not None:
        return agentRoute(tool, agent, input, ctx, deps)
    if has("publish", tool):
        out = []
        for p in pick(input, "pathKeys"):
            addUnique(out, publishEffects(tool, p, ctx))
        if len(out) == 0:
            out.append(effect("send", "net.upload", tool, "", "", 0, "", fixed("publishNoTarget")))
        return {"effects": out, "understood": True}
    mcp = splitMcp(written)
    if mcp is not None:
        return mcpRoute(tool, at(mcp, 0), at(mcp, 1), input, ctx, deps)
    return unknownRoute(tool, written, input, ctx, deps)
