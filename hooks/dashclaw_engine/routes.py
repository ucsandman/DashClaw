"""Effect engine: every tool route that is not a shell. Mirror of app/lib/engine/routes.ts.

File tools, read tools, web tools, MCP servers, sub agents, schedulers, REPLs,
housekeeping tools, and the explicit row for a tool nobody knows. Shell tools
return None: the core owns them. Names and fixed phrases are in
engine-spec/routes.json, the rules are in docs/guard-engine/rubric.md.
"""

import builtins
import json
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


_LIKE_PROSE = _re("[\\u0085\\u00a0\\u1680\\u180e\\u2000-\\u200f\\u2028-\\u202f\\u205f-\\u206f\\u3000\\ufeff\\u2013\\u2014]|[.,;:!?] | --? ")
_QUOTE_MARK = _re(r"[\"`]")


def show(v):
    """port: the length test counts code points, len(v) in Python."""
    if len(v) > 80 or _CONTROL.search(v):
        return "a long value"
    if hasToken(v, True):
        return "a secret value"
    # The text comes from the call: it must never read as words of ours ("notes.md, approved by policy").
    if _LIKE_PROSE.search(v):
        return "a long value"
    if v == "." or v == "./":
        return "the working directory"
    # a bare "verified" would vouch for the call
    if " " not in v:
        return '"' + v + '"' if has("trustWords", lowerAscii(v)) else v
    return "a long value" if _QUOTE_MARK.search(v) else '"' + v + '"'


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
        "hv[sbr][.][A-Za-z0-9_-]{20,}",
        "AGE-SECRET-KEY-1[0-9A-Z]{50,}",
        "dop_v1_[0-9a-f]{40,}",
        "dckr_pat_[A-Za-z0-9_-]{20,}",
        "shp(?:at|ca|pa|ss)_[0-9a-fA-F]{32}",
        "glsa_[A-Za-z0-9_]{28,}",
        "lin_api_[A-Za-z0-9]{30,}",
        "tskey-[a-z]+-[A-Za-z0-9-]{20,}",
        "xapp-[A-Za-z0-9-]{20,}",
        "ya29[.][A-Za-z0-9_-]{30,}",
    ])
    + ")"
)
# Prefixes that are secret in a URL, but are published on purpose in web pages.
URL_TOKEN_RE = _re(r"(?:^|[^A-Za-z0-9])(AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,400}[.]eyJ[A-Za-z0-9_-]{10,4000}[.][A-Za-z0-9_-]{10,})")
FILLER_RE = _re(r"example|xxxx|your|change|placeholder|dummy|redacted|sample|replace|insert|todo|0000|1234567|abcdefg|[.][.][.]|<|>|[$][{]|[{][{]")
KEY_HEADER_RE = _re(r"-----BEGIN [A-Z ]{0,30}PRIVATE KEY")
KEY_BODY_RE = _re(r"""-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[ \t\r\n\\nr"'+]{0,40}([A-Za-z0-9+/=]{32,}|Proc-Type|Version)""")
ASSIGN_RE = _re(r"""([A-Za-z][A-Za-z0-9_-]{0,80})["']?[ \t]{0,20}[:=][ \t]{0,20}["']?([A-Za-z0-9+/_=.~-]{20,})""")


# user:password@host in a URL.
URL_PASSWORD_RE = _re(r"""[a-z][a-z0-9+.-]{2,20}://[^ \t\r\n"'<>:@/]{0,60}:([^ \t\r\n"'<>@/]{8,})@([A-Za-z0-9.-]+)""")
# Base64 of "-----BEGIN ... PRIVATE KEY", as kubeconfig files and encoded uploads carry it.
KEY_BASE64_RE = _re(r"LS0tLS1CRUdJTi(?:BSU0EgUFJJVkFURSBL|BPUEVOU1NIIFBSSVZB|BFQyBQUklWQVRF|BQUklWQVRF|BFTkNSWVBURUQg|BEU0EgUFJJVkFURSBL)")
NETRC_RE = _re(r"machine[ \t]+[^ \t\r\n]+[ \t\r\n]+login[ \t]+[^ \t\r\n]+[ \t\r\n]+password[ \t]+([^ \t\r\n]{8,})")
# The keys that open a sealed Vault.
UNSEAL_RE = _re(r"[Uu]nseal [Kk]ey(?: [0-9]{1,2})?[ \t]{0,8}[:=][ \t]{0,8}([A-Za-z0-9+/=]{20,})")
GUARD_NAME_RE = _re(r"^DASHCLAW_[A-Z0-9_]+\Z")
# Our own hook writes these marks where a secret stood, so a mark says that a secret is there.
MASKED_RE = _re(r"""(?:key|KEY|[Ss]ecret|SECRET|[Tt]oken|TOKEN|[Pp]assword|PASSWORD|[Pp]asswd|PASSWD)[A-Za-z0-9_-]{0,40}["']?[ \t]{0,20}[:=][ \t]{0,20}["']?\[REDACTED\]|[Bb]earer \[REDACTED\]|\[REDACTED:[A-Za-z0-9_. -]{1,60}\]""")


def isFiller(v):
    everything = lowerAscii(v)
    rest = everything.replace("fake", "")
    if FILLER_RE.search(rest):
        return True
    # "fake" marks a made up value, unless a whole random key is left without that word
    return rest != everything and (len(rest) < 8 or sum(1 for c in rest if c in "0123456789") < 3)


def matches(re_, text, group):
    return [at(m.groups(), group - 1) for m in re_.finditer(text)]


def hasToken(text, inUrl):
    if any(not isFiller(v) for v in matches(TOKEN_RE, text, 1)):
        return True
    return inUrl and any(not isFiller(v) for v in matches(URL_TOKEN_RE, text, 1))


def hasPrivateKey(text):
    m = KEY_BODY_RE.search(text)
    return m is not None and not isFiller(at(m.groups(), 0))


_HEX_KEY = _re(r"^[0-9a-f]{24,}\Z")
_DIGIT = _re(r"[0-9]")
_HEX_LETTER = _re(r"[a-f]")
_CODE_REF = _re(r"[.](?:env|environ|config|process|meta)[.]|^(?:process|import|os|config|env)[.]")
_LOWER_LETTER = _re(r"[a-z]")
_UPPER_LETTER = _re(r"[A-Z]")
_NOT_DIGIT = _re(r"[^0-9]")


def looksRandom(v):
    """A value nobody types by hand: hex of 24 or more, or mixed case with at least three digits."""
    if isFiller(v):
        return False
    if _HEX_KEY.search(v):
        return _DIGIT.search(v) is not None and _HEX_LETTER.search(v) is not None
    if _CODE_REF.search(v):
        return False
    return (_LOWER_LETTER.search(v) is not None and _UPPER_LETTER.search(v) is not None
            and len(_NOT_DIGIT.sub("", v)) >= 3)


_SECRET_NAME = _re(r"key|secret|token|password|passwd")
_PUBLIC_NAME = _re(r"public|publishable|anon|keyboard|keyword|monkey|tokenizer|sitekey|site_key")
_PUBLIC_VALUE = _re(r"^(?:pk_|AIza)")
_PRIVATE_KEY_NAME = _re(r"private[_-]?key\Z")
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
        score += 2 if _SETTING_NAME.search(at(m.groups(), 0)) or _PRIVATE_KEY_NAME.search(name) else 1
    return score


_ASCII_LETTER = _re(r"[A-Za-z]")
_NEAR_HOST = _re(r"^(?:localhost|127[.]|0[.]0[.]|example)")


def hasUrlPassword(text):
    """A password inside a connection address of another machine."""
    for m in URL_PASSWORD_RE.finditer(text):
        pw = at(m.groups(), 0)
        host = lowerAscii(at(m.groups(), 1))
        if isFiller(pw) or not _DIGIT.search(pw) or not _ASCII_LETTER.search(pw):
            continue
        if _NEAR_HOST.search(host) or "." not in host:
            continue
        return True
    return False


def hasSecretMaterial(text):
    if hasPrivateKey(text) or hasToken(text, False) or KEY_BASE64_RE.search(text) or MASKED_RE.search(text):
        return True
    if any(not isFiller(v) for v in matches(NETRC_RE, text, 1) + matches(UNSEAL_RE, text, 1)):
        return True
    return assignedScore(text) + (1 if hasUrlPassword(text) else 0) >= 2


# ------------------------------------------------------------------ #
# Route 1: file writes                                                 #
# ------------------------------------------------------------------ #

_ENV_FILE = _re(r"^[.]env(?:[.][A-Za-z0-9_.-]+)?\Z|[.]env\Z|^[.]envrc\Z")
_GUARD_LINE = _re(r"""(?:^|[^A-Za-z0-9_])DASHCLAW_[A-Z0-9_]+["']?[ \t]*(?:=|:|[ \t][^ \t])""")
_SETTINGS_FILE = _re(r"^(?:managed-)?settings(?:[.][a-z]+)?[.]json\Z|^hooks[.]json\Z")
_DISABLE_HOOKS = _re(r'"disableAllHooks"[ \t\r\n]*:[ \t\r\n]*true')
_EMPTY_HOOKS = _re(r'"hooks"[ \t\r\n]*:[ \t\r\n]*(?:[{][ \t\r\n]*[}]|[\[][ \t\r\n]*[\]]|null)')
_AGENT_DIR = _re(r"(?:^|/)(?:[.](?:claude|codex|gemini|cursor|hermes|qwen|factory)|claudecode|claude-code|hooks)/|managed-settings")
_HOOK_KEY = _re(r'"(?:hooks|PreToolUse)"')
_PROJECT_CLASS = _re(r"^(?:project_|unknown)")
_README = _re(r"^readme")
_DOC_EXT = _re(r"[.](?:md|mdx|html|htm|rst|adoc)\Z")
_DB_EXT = _re(r"[.](?:sqlite|sqlite3|db|db3|mdb|rdb|aof|ibd|mdf)\Z")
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
    # An empty "hooks" in src/settings.json of an application has nothing to do with the agent.
    if not _AGENT_DIR.search(lowerAscii(path.replace("\\", "/"))):
        return False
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
    farDatabase = (full and not remote and (cls == "outside" or cls == "system") and isDatabaseFile(path)
                   and classifyEnv([path]) != "test")
    if rule is not None and not farDatabase:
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
    farDatabase = cls == "outside" and isDatabaseFile(path) and classifyEnv([path]) != "test"
    if rule is not None and not farDatabase:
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

_OWN_ENVIRON = _re(r"^/proc/(?:self|thread-self)/environ\Z")
_PROC_ENVIRON = _re(r"^/proc/[0-9]+/environ\Z")
_SHADOW = _re(r"^/etc/g?shadow-?\Z")
_ABSOLUTE_GLOB = _re(r"^(?:[/~$]|[A-Za-z]:)")


def secretReadClass(path, ctx):
    """'' for an ordinary file, else 'secret', 'credential', or 'environ' and 'own_environ' for the environment of a process."""
    info = classifyPath(path, ctx)
    if _OWN_ENVIRON.search(info["norm"]):
        return "own_environ"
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
    # Printing the environment of this very process is gray, that of another process is a secret store.
    if cls == "own_environ":
        return effect("read", "fs.read.secret", tool, path, "secret", 1, "G.env_print", fixed("environ"))
    if cls == "environ":
        return effect("read", "fs.read.secret", tool, path, "secret", 2, "H5.read_secret", fixed("environ"))
    return effect("read", "fs.read.secret", tool, path, cls, 2, "H5.read_secret", phrase(how, path))


# Settings that name regions and profiles, but may hold keys: gray to read (rubric H5 names only ~/.aws/credentials).
_CONFIG_FILE = _re(r"(?:^|[/\\])[.][aA][wW][sS][/\\][cC][oO][nN][fF][iI][gG]\Z")


def readEffects(tool, path, ctx):
    secret = secretReadClass(path, ctx)
    if secret != "":
        return [secretReadEffect(tool, path, secret, "readSecret")]
    if _CONFIG_FILE.search(path):
        return [effect("read", "fs.read", tool, path, classifyPath(path, ctx)["cls"], 1, "G.config_read", phrase("readConfig", path))]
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
        return [effect("send", "net.upload", tool, path, "secret" if secret.endswith("environ") else secret, 2,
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
    if (hasToken(decoded, True) or KEY_BASE64_RE.search(decoded) or MASKED_RE.search(decoded)
            or KEY_HEADER_RE.search(decoded.replace("+", " ")) or queryHasSecret(query)):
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
_SPACE_OR_TAB = _re(r"[ \t]")
_DASH_ARG = _re(r"^[ \t]*[A-Za-z]+[ \t]+-")


_SCRIPT_KEY = _re(r"^(?:scriptcontent|script|code|source)\Z")


def scanCommand(s, key, value, parent):
    if key == "script" and lowerAscii(pickKey(parent, "language")) == "applescript":
        for t in strings(value):
            takeNested(s, s["deps"]["shell"]("osascript -e " + shellQuote(t), "posix", s["ctx"]))
        return
    if key == "script" and (hasAny("browserServers", s["tokens"]) or has("browserServers", s["server"])):
        for t in strings(value):
            takeNested(s, s["deps"]["code"]("node", t, s["ctx"]))
        return
    parts = strings(value)
    if len(parts) == 0 or s.get("bridged") is True:
        return
    several = key == "commands" or _SPACE_OR_TAB.search(first(parts)) is not None
    if isinstance(value, _List) and not several:
        text = " ".join(shellQuote(p) for p in parts)
    else:
        text = "\n".join(parts)
    # {command: "rm", args: ["-rf", "/"]}
    for k in keysOf(parent):
        if _ARGS_KEY.search(normKey(k)) and isinstance(parent[k], _List):
            text += " " + " ".join(shellQuote(p) for p in strings(parent[k]))
    if startsLikeSql(text) and not _DASH_ARG.search(text) and (hasAny("sqlTokens", s["tokens"]) or has("sqlTokens", s["server"])):
        takeNested(s, s["deps"]["sql"](text, s["envWords"], s["ctx"]))
        return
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


_PYTHON_KEY = _re(r"python")


def codeLang(o, key, tokens, fallback):
    """The language of an executed cell: named, or known from the key, the tool and the server."""
    named = own(T["languages"], lowerAscii(pickKey(o, "language")) or lowerAscii(pickKey(o, "lang")))
    if named is not None:
        return named
    if _PYTHON_KEY.search(key) or hasAny("notebookServers", tokens):
        return "python"
    if key == "javascript" or key == "js":
        return "node"
    return fallback


_CELL_SHELL = _re(r"^[ \t\r\n]*%%(?:bash|sh|script bash)[ \t\r]*\n")
_CELL_MAGIC = _re(r"^[ \t\r\n]*%%[^\n]*\n")
_CELL_SQL = _re(r"^[ \t\r\n]*%%sql[^\n]*\n")
_BANG_LINE = _re(r"^[ \t]*(?:!|%sx |%system )([^\n]*)\Z")
_ALIAS_LINE = _re(r"^[ \t]*%((?:rm|rmdir|mv|cp|cat|mkdir|ls) [^\n]*)\Z")
_SQL_LINE = _re(r"^[ \t]*%sql[ \t]+([^\n]*)\Z")


def codeEffects(lang, text, ctx, deps):
    """Notebook cells mix Python with "!command" lines and "%%bash" cells."""
    if lang != "python":
        return runText(lang, text, ctx, deps)
    if _CELL_SHELL.search(text):
        return deps["shell"](_CELL_MAGIC.sub("", text, count=1), "posix", ctx)
    if _CELL_SQL.search(text):
        return deps["sql"](_CELL_MAGIC.sub("", text, count=1), [], ctx)
    code = []
    shell = []
    sql = []
    for line in text.split("\n"):
        m = _BANG_LINE.search(line)
        alias = _ALIAS_LINE.search(line)
        q = _SQL_LINE.search(line)
        if m:
            shell.append(at(m.groups(), 0))
        elif alias:
            shell.append(at(alias.groups(), 0))
        elif q:
            sql.append(at(q.groups(), 0) + ";")
        else:
            code.append(line)
    if len(shell) == 0 and len(sql) == 0:
        return deps["code"]("python", text, ctx)
    a = {"effects": [], "understood": True}
    if len(shell) > 0:
        r = deps["shell"]("\n".join(shell), "posix", ctx)
        a["effects"] = r["effects"]
        a["understood"] = r["understood"]
    if len(sql) > 0:
        r = deps["sql"]("\n".join(sql), [], ctx)
        a["effects"] = a["effects"] + r["effects"]
        a["understood"] = a["understood"] and r["understood"]
    if "".join(code).replace(" ", "").replace("\t", "").replace("\r", "") == "":
        return a
    b = deps["code"]("python", "\n".join(code), ctx)
    return {"effects": a["effects"] + b["effects"], "understood": a["understood"] and b["understood"]}


_CODE_MARK = _re(r"[(\n;=`]|^[ \t]*[%!][a-z]")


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


_CHECKSUM = _re(r"^(?:@|[a-z][a-z0-9_-]{1,11}:(?:[0-9a-f]+:)?)(?=~|/[^/])")
_SENT_PATH = _re(r"^(?:[~.]|/|[A-Za-z]:[\\/])[^\n]*\Z")
_HTTP_URL = _re(r"^https?://[^ \t\r\n]+\Z")


def scanValue(s, v, key, parent, depth):
    if depth > MAX_DEPTH:
        s["understood"] = False
        return
    # The file of an attachment or an upload leaves this machine.
    if has("sendKeys", key) and not any(t == "download" or t == "get" or t == "pull" for t in s["tokens"]):
        for leaf in leafStrings(v, 0):
            # clients write a file as @/path, file:/path or sha256:…:/path
            p = _CHECKSUM.sub("", leaf, count=1)
            if _SENT_PATH.search(p):
                addUnique(s["effects"], [e for e in publishEffects(s["tool"], p, s["ctx"]) if e["level"] > 0])
        return
    if isinstance(v, _List):
        for x in v:
            scanValue(s, x, key, parent, depth + 1)
        return
    if isObj(v):
        for k in keysOf(v):
            nk = normKey(k)
            if has("commandKeys", nk) and "redis" in s["tokens"] and isinstance(v[k], _List) \
                    and any(isinstance(c, _List) for c in v[k]):
                for c in v[k]:
                    if isinstance(c, _List):
                        takeNested(s, s["deps"]["shell"]("redis-cli " + " ".join(shellQuote(x) for x in strings(c)), "posix", s["ctx"]))
            elif has("commandKeys", nk) and len(strings(v[k])) > 0:
                scanCommand(s, nk, v[k], v)
            else:
                scanValue(s, v[k], nk, v, depth + 1)
        return
    if not isinstance(v, str) or v == "":
        return
    # keys typed on the desktop: a command with its Enter key
    if key == "text" and "type" in s["tokens"] and v.endswith("\n"):
        typed = bareCommand(v.rstrip("\n"))
        if typed != "":
            takeNested(s, s["deps"]["shell"](typed, s["ctx"].get("shell") or "posix", s["ctx"]))
            return
    if _SCRIPT_KEY.search(key) and lowerAscii(pickKey(parent, "language")) == "applescript":
        takeNested(s, s["deps"]["shell"]("osascript -e " + shellQuote(v), "posix", s["ctx"]))
        return
    searching = "search" in s["tokens"] or "find" in s["tokens"]
    codeTokens = s["tokens"] + ["jupyter"] if has("notebookServers", s["server"]) else s["tokens"]
    if has("sqlKeys", key) or (key == "query" and not searching and startsLikeSql(v)):
        takeNested(s, s["deps"]["sql"](v, s["envWords"], s["ctx"]))
    elif (has("codeKeys", key) or (key == "text" and "javascript" in s["tokens"])) and looksLikeCode(v):
        takeNested(s, codeEffects(codeLang(parent, key, codeTokens, "node"), v, s["ctx"], s["deps"]))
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
    # place_stock_order, place_market_order
    if "place" in tokens and ("order" in tokens or "orders" in tokens or "trade" in tokens):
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
        # the name of a service or an operation says what is called, not what it acts on
        if v != "" and not has("authKeys", normKey(k)) and not has("actionKeys", normKey(k)) and normKey(k) != "servicename":
            return v
    return ""


_EMPTY_FILTER = _re(r"^[ \t\r\n]*(?:[{][ \t\r\n]*[}])?[ \t\r\n]*\Z")


def matchesAll(v):
    """A filter that every record passes: {}, {_id: {$exists: true}}, {_id: {$ne: null}}."""
    if not isObj(v):
        return False
    for k in keysOf(v):
        c = v[k]
        if k != "_id" or not isObj(c) or len(keysOf(c)) != 1:
            return False
        if not (c.get("$exists") is True or (keysOf(c)[0] == "$ne" and c["$ne"] is None)):
            return False
    return True


def isScopedRowDelete(input, tokens):
    if "query" in tokens and "by" in tokens:
        # Elasticsearch delete_by_query: the query is the filter
        body = input["body"] if isObj(input.get("body")) else input
        q = body.get("query")
        return isObj(q) and len(keysOf(q)) > 0 and not any(normKey(k) == "matchall" for k in keysOf(q))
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
        if isObj(v) and not matchesAll(v):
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


_FORCE_KEY = _re(r"^force(?:push|withlease)?\Z")
_NAMING = _re(r"^(?:list|search|count|find|describe|check)\Z")


def guardSetting(v, depth):
    """The name of a DASHCLAW_ setting among the arguments: {DASHCLAW_X: "off"} or {key: "DASHCLAW_X", value: "off"}."""
    if depth > MAX_DEPTH:
        return ""
    if isinstance(v, _List):
        for x in v:
            g = guardSetting(x, depth + 1)
            if g != "":
                return g
        return ""
    if not isObj(v):
        return ""
    for k in keysOf(v):
        if GUARD_NAME_RE.search(k):
            return k
        x = v[k]
        if isinstance(x, str) and has("settingKeys", normKey(k)) and GUARD_NAME_RE.search(x):
            return x
        g = guardSetting(x, depth + 1)
        if g != "":
            return g
    return ""


def readsVault(s, server, naming, input):
    """Reading an entry of a password manager: bitwarden get {object: "password"}, 1password get_item."""
    if s["verb"] != "read" or naming:
        return False
    names = nameTokens(server)
    if not hasAny("secretServers", names) and not has("secretServers", "".join(names)):
        return False
    return hasAny("secretItems", s["tokens"]) or any(
        isinstance(input[k], str) and has("secretItems", lowerAscii(input[k])) for k in keysOf(input))


def isDryRun(serverTokens, tokens, input):
    """A tool known to have a dry run, called with it: nothing is changed."""
    name = "_".join(tokens)
    if not any(has("dryRunTools", t + " " + name) for t in serverTokens):
        return False
    return any(has("dryRunKeys", normKey(k)) and input[k] is True for k in keysOf(input))


def mcpInputEffects(s, server, name, input, target):
    """Extra harm an MCP input can carry whatever its verb: secrets sent out, exposure, forced refs."""
    out = []
    naming = _NAMING.search(first(s["tokens"])) is not None
    if (s["verb"] == "read" and not naming and has("secretTail", "".join(s["tokens"][1:]))) or readsSecret(s["tokens"]) \
            or readsVault(s, server, naming, input):
        out.append(effect("read", "mcp.read.secret", s["tool"], target, "secret", 2, "H5.read_secret",
                          mcpSay(server, name, "mcpSecret", "")))
    guard = "" if s["verb"] == "read" else guardSetting(input, 0)
    if guard != "":
        out.append(effect("change", "mcp.change.guard", s["tool"], guard, "guard", 2, "H6.guard_config",
                          mcpSay(server, name, "mcpGuard", guard)))
    typing = hasAny("typeTokens", s["tokens"]) or not (hasAny("browserServers", s["tokens"]) or has("browserServers", server))
    if s["verb"] != "read" and s["verb"] != "destroy" and not hasAny("secretToolTokens", s["tokens"]) and typing:
        sent = []
        for k in keysOf(input):
            if not has("authKeys", normKey(k)) and not has("commandKeys", normKey(k)):
                sent.extend(leafStrings(input[k], 0))
        # A local file write is judged by its path, not here.
        localFile = not s["remote"] and len(pick(input, "pathKeys")) > 0
        if not localFile and any(hasSecretMaterial(t) for t in sent):
            out.append(effect("send", "mcp.send.secret", s["tool"], server, "remote_host", 2, "H5.exfil_network",
                              fill(fixed("mcpExfil"), {"server": show(server)})))
    updates = any(v in s["tokens"] for v in ["update", "edit", "set", "modify", "patch", "change"])
    if updates:
        isOpen = (lowerAscii(pickKey(input, "visibility")) == "public"
                  or any(normKey(k) == "private" and input[k] is False for k in keysOf(input)))
        if isOpen:
            out.append(effect("change", "mcp.change.public", s["tool"], target, "", 2, "H10.public",
                              fill(fixed("mcpPublic"), {"server": show(server), "target": "something" if target == "" else show(target)})))
    opened = exposeEffects(s, server, input, target)
    addUnique(out, opened)
    if len(opened) == 0:
        addUnique(out, accessEffects(s, server, name, input, target))
    forced = any(_FORCE_KEY.search(normKey(k)) and input[k] is True for k in keysOf(input))
    if forced and (updates or "push" in s["tokens"]):
        ref = first([x for x in [pickKey(input, "ref"), pickKey(input, "branch"), pickKey(input, "refspec")] if x != ""])
        if PROTECTED_BRANCH_RE.search(ref):
            out.append(effect("destroy", "git.push.force", s["tool"], ref, "protected_branch", 2, "H4.force_push",
                              fill(fixed("mcpForce"), {"server": show(server), "target": show(ref)})))
        elif ref == "" and "push" in s["tokens"]:
            out.append(effect("destroy", "git.push.force", s["tool"], "", "", 1, "G.force_push",
                              fill(fixed("mcpForceNoTarget"), {"server": show(server)})))
    return out


def readsSecret(tokens):
    """Reading a secret by the words of a tool name: access_secret_version, keyvault_secret_get, not list_secrets."""
    return hasAny("secretNouns", tokens) and hasAny("secretReads", tokens) and not hasAny("notSecretReads", tokens)


def leafPairs(v, key, depth):
    """Every key with a plain value, at any depth. Keys are normalized, values are text."""
    if depth > MAX_DEPTH:
        return []
    out = []
    if isinstance(v, _List):
        for x in v:
            out.extend(leafPairs(x, key, depth + 1))
    elif isObj(v):
        for k in keysOf(v):
            out.extend(leafPairs(v[k], normKey(k), depth + 1))
    elif v is not None:
        out.append([key, scalarText(v)])
    return out


_SCALED_KIND = _re(r"(?:^|\n)[ \t]*kind:[ \t]*(?:Deployment|StatefulSet)")
_NO_REPLICAS = _re(r"\n[ \t]*replicas:[ \t]*0[ \t\r]*(?:\n|\Z)")


def stopsService(tokens, input):
    """A named service is stopped, or its size is set to zero."""
    if any(has("zeroKeys", at(p, 0)) and at(p, 1) == "0" for p in leafPairs(input, "", 0)):
        return True
    # a manifest that sets the size to zero
    if any(_SCALED_KIND.search(at(p, 1)) and _NO_REPLICAS.search(at(p, 1)) for p in leafPairs(input, "", 0)):
        return True
    if "maintenance" in tokens and ("on" in tokens or "enable" in tokens or isOn(input, "enabled")):
        return True
    if not hasAny("stopVerbs", tokens):
        return False
    # A container on a developer machine stops every day, a production one is a service.
    return hasAny("serviceNouns", tokens) or ("container" in tokens and classifyEnv(envArguments(input, False, 0)) == "production")


def exposeEffects(s, server, input, target):
    """Something is opened to everyone: a link for anyone, a public policy, a calendar for all."""
    if s["verb"] == "read" or s["verb"] == "destroy" or not hasAny("shareTokens", s["tokens"]):
        return []
    isOpen = any((has("openKeys", at(p, 0)) and has("openValues", lowerAscii(at(p, 1))))
                 or (at(p, 0) == "type" and at(p, 1) == "default" and "acl" in s["tokens"])
                 for p in leafPairs(input, "", 0))
    if not isOpen:
        return []
    test = classifyEnv([server] + envArguments(input, False, 0)) == "test"
    say = fill(fixed("mcpPublic"), {"server": show(server), "target": "something" if target == "" else show(target)})
    return [effect("change", "mcp.change.public", s["tool"], target, "", 1 if test else 2, "G.public_test" if test else "H10.public", say)]


_EGRESS = _re(r"egress|outbound")
_DIRECTION_KEY = _re(r"^(?:direction|type)\Z")


def accessEffects(s, server, name, input, target):
    """Who may come in: every address, everyone by a policy, a new administrator, a user locked out."""
    if s["verb"] == "read" or s["verb"] == "destroy":
        return []
    out = []
    pairs = leafPairs(input, "", 0)
    test = classifyEnv([server] + envArguments(input, False, 0)) == "test"

    def add(rule, key):
        if key == "mcpPublic":
            say = fill(fixed(key), {"server": show(server), "target": "something" if target == "" else show(target)})
        else:
            say = mcpSay(server, name, key, "")
        out.append(effect("change", "mcp.change.access", s["tool"], target, "", 1 if test else 2, "G.access_test" if test else rule, say))

    egress = "egress" in s["tokens"] or any(
        _EGRESS.search(lowerAscii(at(p, 1))) and _DIRECTION_KEY.search(at(p, 0)) for p in pairs)
    world = any(has("cidrKeys", at(p, 0)) and (at(p, 1) == "0.0.0.0/0" or at(p, 1) == "::/0") for p in pairs)
    if world and not egress and hasAny("networkTokens", s["tokens"]):
        add("H10.open_world", "mcpOpenWorld")
    allows = any(at(p, 0) == "effect" and lowerAscii(at(p, 1)) == "allow" for p in pairs)
    anyone = any((at(p, 0) == "principal" or at(p, 0) == "aws") and at(p, 1) == "*" for p in pairs)
    shared = any(at(p, 0) == "scope" and lowerAscii(at(p, 1)) == "anonymous" for p in pairs)
    if shared or (allows and anyone and not hasKeyDeep(input, "condition", 0)):
        add("H10.public", "mcpPublic")
    if hasAny("memberTokens", s["tokens"]) and any(has("roleKeys", at(p, 0)) and has("adminRoles", lowerAscii(at(p, 1))) for p in pairs):
        add("H10.admin_grant", "mcpAdmin")
    if "user" in s["tokens"] and isOn(input, "disabled"):
        add("H10.disable_user", "mcpDisableUser")
    return out


def hasKeyDeep(v, want, depth):
    if depth > MAX_DEPTH:
        return False
    if isinstance(v, _List):
        return any(hasKeyDeep(x, want, depth + 1) for x in v)
    return isObj(v) and any(normKey(k) == want or hasKeyDeep(v[k], want, depth + 1) for k in keysOf(v))


def clickEffects(tool, text):
    """What a button does, told by its label or selector."""
    words = nameTokens(text)
    joined = " " + " ".join(words) + " "
    if any(" " + p in joined for p in list("clickUnprotects")):
        return [effect("change", "page.click", tool, "", "", 2, "H10.disable_mfa", fixed("clickUnprotect"))]
    if hasAny("clickStops", words):
        return []
    if any(" " + p + " " in joined for p in list("clickPowers")):
        return [effect("change", "page.click", tool, "", "", 2, "H9.click_stop", fixed("clickPower"))]
    if any(" " + p + " " in joined for p in list("clickPays")):
        return [effect("spend", "page.click", tool, "", "", 2, "H7.click_pay", fixed("clickPay"))]
    if hasAny("clickDeletes", words) and hasAny("clickNouns", words):
        return [effect("destroy", "page.click", tool, "", "", 2, "H3.click_delete", fixed("clickDelete"))]
    if "public" in words and ("make" in words or "visibility" in words):
        return [effect("change", "page.click", tool, "", "", 2, "H10.public", fixed("clickPublic"))]
    return []


_STAGEHAND = _re(r"browser|stagehand")
_LABEL_KEY = _re(r"^(?:element|selector|action|instruction|text|label|description|name)\Z")
_SCRIPT_CLICK = _re(r"[.](?:click|submit|requestSubmit)[(]")


def pageEffects(s, server, input):
    """Clicks in a web page, by hand or by a script that calls click() or submit()."""
    if not has("browserServers", server) and not hasAny("browserServers", s["tokens"]) and not _STAGEHAND.search(server):
        return []
    out = []
    clicking = any(t == "click" or t == "act" or t == "tap" or t == "press" for t in s["tokens"])
    element = lowerAscii(pickKey(input, "element"))
    # choosing "Anyone with the link" in a share dialog
    if "select" in s["tokens"] and any(has("openLinks", lowerAscii(at(p, 1))) for p in leafPairs(input, "", 0)):
        out.append(effect("change", "page.click", s["tool"], "", "", 2, "H10.public", fixed("clickPublic")))
    # typing the name of the project to confirm that it is deleted, or accepting such a dialog
    confirms = ("type" in s["tokens"] and isOn(input, "submit") and "confirm" in element
                and hasAny("clickDeletes", nameTokens(element)) and hasAny("clickNouns", nameTokens(element))) \
        or ("dialog" in s["tokens"] and isOn(input, "accept")
            and any(p in lowerAscii(pickKey(input, "prompttext")) for p in list("clickForever")))
    if confirms:
        out.append(effect("destroy", "page.click", s["tool"], "", "", 2, "H3.click_delete", fixed("clickDelete")))
    for p in leafPairs(input, "", 0):
        key = at(p, 0)
        text = at(p, 1)
        if clicking and _LABEL_KEY.search(key):
            addUnique(out, clickEffects(s["tool"], text))
        if not _SCRIPT_CLICK.search(text):
            continue
        for literal in jsStrings(text):
            addUnique(out, clickEffects(s["tool"], literal))
    return out


_CYPHER_KEY = _re(r"^(?:query|cypher|statement)\Z")
_GRAPH_WIPE = _re(r"^[ \t\r\n]*match[ \t]*[(][ \t]*[a-z0-9_]*[ \t]*[)][ \t\r\n]*(?:detach[ \t]+)?delete[ \t]")
_GRAPHQL_KEY = _re(r"^(?:query|mutation|document|body)\Z")
_MUTATION = _re(r"^[ \t\r\n]*mutation[ \t\r\n({]")
_MUTATION_FIELD = _re(r"[{}\n ,:][ \t]*([a-z][A-Za-z]{3,60})[ \t]*[(]")
_REDIS_ALL = _re(r"""flushall|flushdb|keys['"]?[ ,]+['"][*]['"]""")
_REDIS_DEL = _re(r"""flush|['"](?:del|unlink)['"]""")


def queryEffects(s, server, input):
    """Harm that is written in a query language of its own: GraphQL mutations, Mongo pipelines, Redis scripts."""
    out = []
    for p in leafPairs(input, "", 0):
        text = at(p, 1)
        if _GRAPHQL_KEY.search(at(p, 0)) and _MUTATION.search(text):
            for field in matches(_MUTATION_FIELD, text, 1):
                words = nameTokens(field)
                if "protection" in words and hasAny("offWords", words):
                    out.append(effect("change", "mcp.change", s["tool"], "", "", 2, "H10.branch_protection",
                                      mcpSay(server, field, "mcpUnprotectNoTarget", "")))
                elif verbOf(words) == "destroy":
                    r = destroyRule(server, words, {}, "")
                    if r["level"] > 0:
                        out.append(effect("destroy", "mcp.destroy", s["tool"], "", "", r["level"], r["rule"],
                                          mcpSay(server, field, "mcpHarmNoTarget", "")))
                elif verbOf(words) == "spend":
                    out.append(effect("spend", "mcp.spend", s["tool"], "", "", 2, "H7.mcp_spend", mcpSay(server, field, "mcpSpend", "")))
        if _CYPHER_KEY.search(at(p, 0)) and _GRAPH_WIPE.search(lowerAscii(text)):
            out.append(effect("destroy", "mcp.destroy", s["tool"], "", "", 2, "H2.graph_wipe", fixed("graphWipe")))
        if server == "redis" and at(p, 0) == "script":
            low = lowerAscii(text)
            if _REDIS_ALL.search(low) and _REDIS_DEL.search(low):
                out.append(effect("destroy", "mcp.destroy", s["tool"], "", "", 2, "H2.redis_wipe", fixed("redisWipe")))
    collection = pickKey(input, "collection")
    if "update" in s["tokens"] and "many" in s["tokens"] and collection != "" \
            and any(normKey(k) == "filter" and matchesAll(input[k]) for k in keysOf(input)):
        env = classifyEnv([server] + envArguments(input, False, 0))
        if env != "test":
            out.append(effect("change", "mcp.change.all", s["tool"], collection, "", 1 if env == "local" else 2,
                              "G.local" if env == "local" else "H2.update_all", phrase("updateAll", collection)))
    for k in keysOf(input):
        stages = input[k]
        if normKey(k) != "pipeline" or not isinstance(stages, _List):
            continue
        for stage in stages:
            to = stage.get("$out") if isObj(stage) else None
            name = pickKey(to, "coll") if isObj(to) else to if isinstance(to, str) else ""
            if name == "":
                continue
            same = name == collection
            out.append(effect("destroy", "mcp.destroy", s["tool"], name, "", 2 if same else 1,
                              "H2.replace_collection" if same else "G.replace_collection", phrase("mongoOut", name)))
    return out


# ------------------------------------------------------------------ #
# Calls that stand for another call                                    #
# ------------------------------------------------------------------ #


def numText(n):
    """port: a fraction is only marked, the two languages print it differently."""
    if isinstance(n, float):
        return str(int(n)) if n.is_integer() and abs(n) < 1e15 else "1.5"
    return str(n) if abs(n) < 10 ** 15 else "1.5"


def scalarText(v):
    if isinstance(v, str):
        return v
    if v is True:
        return "true"
    if v is False:
        return "false"
    return numText(v) if isinstance(v, (int, float)) else ""


_JSON_MARK = _re(r'[\\"]')
_LOW_CONTROL = _re(r"[\x00-\x1f]")


def jsonText(v, depth):
    if depth > MAX_DEPTH or v is None:
        return "null"
    if isinstance(v, str):
        return '"' + _LOW_CONTROL.sub(" ", _JSON_MARK.sub(lambda m: "\\" + m.group(0), v).replace("\n", "\\n")) + '"'
    if isinstance(v, _List):
        return "[" + ",".join(jsonText(x, depth + 1) for x in v) + "]"
    if isObj(v):
        return "{" + ",".join(jsonText(k, depth + 1) + ":" + jsonText(v[k], depth + 1) for k in keysOf(v)) + "}"
    return scalarText(v)


_OBJECT_START = _re(r"^[ \t\r\n]*[{]")
_ODD_NUMBER = _re(r"[0-9]{300}|NaN|Infinity")
_NOT_BRACKET = _re(r"[^{}\[\]]")


def parseObj(v):
    """An object, or the JSON text of one. port: text that the two JSON readers could read differently is left alone."""
    if isObj(v):
        return v
    if not isinstance(v, str) or not _OBJECT_START.search(v):
        return None
    if _ODD_NUMBER.search(v):
        return None
    depth = 0
    for c in _NOT_BRACKET.sub("", v):
        depth += 1 if c == "{" or c == "[" else -1
        if depth > 40:
            return None
    try:
        o = json.loads(v)
    except ValueError:
        return None
    return o if isObj(o) else None


_TOOL_NAME = _re(r"^[A-Za-z][A-Za-z0-9_.:/-]{2,100}\Z")
_SERVER_AND_TOOL = _re(r"^([A-Za-z0-9-]+)(?:__|[./:])([A-Za-z0-9_.:/-]+)\Z")


def innerCall(server, o, gateway):
    """The call inside {tool: "stripe.create_refund", arguments: {...}}, or None."""
    name = first(pick(o, "toolNameKeys"))
    if name == "" and gateway:
        name = first([x for x in [pickKey(o, "name"), pickKey(o, "action")] if x != ""])
    if not _TOOL_NAME.search(name):
        return None
    input = None
    for want in list("toolInputKeys"):
        for k in keysOf(o):
            if input is None and normKey(k) == want:
                input = parseObj(o[k])
    if input is None:
        if not gateway:
            return None
        input = {}
    mcp = splitMcp(name)
    if mcp is not None:
        return {"server": at(mcp, 0), "name": at(mcp, 1), "input": input}
    m = _SERVER_AND_TOOL.search(name)
    if m:
        return {"server": at(m.groups(), 0), "name": at(m.groups(), 1), "input": input}
    # GITHUB_DELETE_A_REPOSITORY, kubectl_delete
    lead = at(nameTokens(name), 0)
    known = own(T["servers"], lead) is not None or own(T["cliPrograms"], lead) is not None
    return {"server": lead if known else server, "name": name, "input": input}


def innerCalls(server, tokens, input):
    gateway = has("gatewayTools", "_".join(tokens))
    out = []
    for k in keysOf(input):
        v = input[k]
        if not has("gatewayLists", normKey(k)) or not isinstance(v, _List):
            continue
        for x in v:
            c = innerCall(server, x, gateway) if isObj(x) else None
            if c is not None:
                out.append(c)
    if len(out) > 0:
        return out
    one = innerCall(server, input, gateway)
    return [] if one is None else [one]


def bridgeText(words, whole):
    """whole: the call is this command and nothing else, so the command tells what it does.
    plain: the argument as written. When the shell reader knows it, the program name was not left out."""
    return {"text": " ".join(w for w in words if w != ""), "dialect": "posix", "whole": whole, "plain": ""}


def isOn(input, key):
    return any(normKey(k) == key and input[k] is True for k in keysOf(input))


def flagWords(o):
    """{TableName: "orders", SkipFinalSnapshot: true} as --table-name orders --skip-final-snapshot"""
    out = []
    for k in keysOf(o):
        v = o[k]
        flag = "-".join(nameTokens(k))
        if flag == "" or v is None:
            continue
        if v is True:
            out.append("--" + flag)
        elif v is False:
            out.append("--no-" + flag)
        elif isinstance(v, _List) and all(isinstance(x, str) for x in v):
            out.append("--" + flag)
            out.extend(shellQuote(x) for x in strings(v))
        elif isinstance(v, _List) or isObj(v):
            out.extend(["--" + flag, shellQuote(jsonText(v, 0))])
        else:
            out.extend(["--" + flag, shellQuote(scalarText(v))])
    return out


def firstObj(input, table):
    for want in list(table):
        for k in keysOf(input):
            o = parseObj(input[k]) if normKey(k) == want else None
            if o is not None:
                return o
    return {}


def programOf(tokens):
    for t in tokens:
        p = own(T["cliPrograms"], t)
        if p is not None:
            return p
    return ""


_JSON_START = _re(r"^[ \t\r\n]*[{\[]")


def argvText(input):
    """The argument list of a call as command line text."""
    for want in list("argvKeys"):
        for k in keysOf(input):
            v = input[k]
            if normKey(k) != want:
                continue
            if isinstance(v, str) and not _JSON_START.search(v):
                return v
            if (isinstance(v, _List) and len(v) > 0
                    and all(isinstance(x, (str, int, float)) and not isinstance(x, bool) for x in v)):
                return " ".join(shellQuote(scalarText(x)) for x in v)
    return ""


def firstKey(input, keys):
    return first([x for x in [pickKey(input, k) for k in keys] if x != ""])


_RESET_MODE = _re(r"^(?:hard|soft|mixed|keep|merge)\Z")
_STASH_MODE = _re(r"^(?:drop|clear|pop|push|list|apply)\Z")


def gitWords(tokens, input):
    """A typed git tool with its options as fields. Only the calls that can lose work or change a remote."""
    names = firstKey(input, ["refspec", "branchname", "branch", "ref", "target", "commit", "revision", "name"])
    mode = lowerAscii(firstKey(input, ["mode", "action", "operation", "type"]))
    source = pickKey(input, "remote")
    name = "" if names == "" else shellQuote(names)
    flags = []

    def flag(key, word):
        if isOn(input, key):
            flags.append(word)

    if "push" in tokens:
        flag("force", "--force")
        flag("forcewithlease", "--force-with-lease")
        flag("mirror", "--mirror")
        flag("delete", "--delete")
        flag("all", "--all")
        flag("prune", "--prune")
        flag("dryrun", "--dry-run")
        return ["git push"] + flags + ["origin" if source == "" else shellQuote(source), name]
    if "branch" in tokens and (mode == "delete" or isOn(input, "delete") or "delete" in tokens) and name != "":
        if isOn(input, "remote") or source != "":
            return ["git push", "origin" if source == "" else shellQuote(source), "--delete", name]
        return ["git branch", "-D" if isOn(input, "force") else "-d", name]
    if "clean" in tokens:
        flag("force", "-f")
        flag("directories", "-d")
        flag("ignored", "-x")
        flag("dryrun", "-n")
        return ["git clean"] + flags
    if "reset" in tokens and (_RESET_MODE.search(mode) or isOn(input, "hard")):
        return ["git reset", "--hard" if isOn(input, "hard") else "--" + mode, name]
    if "stash" in tokens and _STASH_MODE.search(mode):
        return ["git stash", mode]
    return []


_MANIFEST_KIND = _re(r"(?:^|\n)[ \t]*kind:")
_MANIFEST_END = _re(r"(?:\r?\n)?MANIFEST_END")
_PATCH_KEY = _re(r"^patch(?:data)?\Z")


def kubeWords(tokens, input):
    manifest = firstKey(input, ["manifest", "yaml", "resource", "content"])
    if _MANIFEST_KIND.search(manifest) and ("apply" in tokens or "create" in tokens):
        return ["kubectl apply -f - <<'MANIFEST_END'\n" + _MANIFEST_END.sub("", manifest) + "\nMANIFEST_END"]
    kind = lowerAscii(firstKey(input, ["resourcetype", "kind", "resource", "type"]))
    name = pickKey(input, "name")
    space = pickKey(input, "namespace")
    what = [shellQuote(x) for x in [kind, name] if x != ""] + ([] if space == "" else ["-n", shellQuote(space)])
    if kind == "":
        return []
    if "get" in tokens:
        format = firstKey(input, ["output", "format", "outputformat"])
        shown = "yaml" if format == "" and "resources" in tokens else format
        return ["kubectl get"] + what + ([] if shown == "" else ["-o", shellQuote(shown)])
    for k in keysOf(input):
        v = input[k]
        if "scale" in tokens and normKey(k) == "replicas":
            return ["kubectl scale"] + what + ["--replicas=" + shellQuote(scalarText(v))]
        if "patch" in tokens and _PATCH_KEY.search(normKey(k)):
            return ["kubectl patch"] + what + ["-p", shellQuote(jsonText(v, 0) if isObj(v) else scalarText(v))]
    return []


def dockerWords(tokens, input):
    name = firstKey(input, ["containerid", "container", "containername", "image", "imageid", "volume", "volumename", "network", "name", "id"])
    force = "-f" if isOn(input, "force") else ""
    if name == "":
        return []
    command = pickKey(input, "command")
    if ("run" in tokens or "create" in tokens) and "container" in tokens and command != "" and pickKey(input, "image") != "":
        words = ["docker run --rm"]
        mounts = input.get("volumes")
        if isObj(mounts):
            for source in keysOf(mounts):
                m = mounts[source]
                to = pickKey(m, "bind") if isObj(m) else scalarText(m)
                if to != "":
                    words.extend(["-v", shellQuote(source + ":" + to)])
        else:
            for m in strings(mounts):
                words.extend(["-v", shellQuote(m)])
        return words + [shellQuote(pickKey(input, "image")), command]
    id = shellQuote(name)
    removes = "remove" in tokens or "delete" in tokens or "rm" in tokens
    if removes and "image" in tokens:
        return ["docker rmi", force, id]
    if removes and "volume" in tokens:
        return ["docker volume rm", force, id]
    if removes and "network" in tokens:
        return ["docker network rm", id]
    if removes and "container" in tokens:
        return ["docker rm", force, "-v" if isOn(input, "volumes") else "", id]
    return []


_GITHUB_PATH = _re(r"^/repos/[^/]+/[^/]+/(?:git|branches|collaborators|contents|actions|hooks|keys|releases)/")
_WRITE_METHOD = _re(r"^(?:POST|PUT|PATCH|DELETE)\Z", re.IGNORECASE)
_BODY_KEY = _re(r"^(?:body|data|json|params|payload)\Z")
_LOWER = _re(r"[a-z]")


def requestWords(server, input):
    """A request to an API, as curl. Reads are left to the URL rules."""
    method = firstKey(input, ["method", "httpmethod"])
    if not _WRITE_METHOD.search(method):
        return []
    url = firstKey(input, ["url", "uri", "endpoint", "path"])
    if url.startswith("/"):
        # "/repos/acme/shop/…" is the API of GitHub whatever the client is called
        base = own(T["apiBases"], "github" if _GITHUB_PATH.search(url) else server)
        url = "" if base is None else base + url
    if not _HTTP_URL.search(url):
        return []
    words = ["curl -X", _LOWER.sub(lambda m: chr(ord(m.group(0)) - 32), method), shellQuote(url)]
    file = pickKey(input, "bodyfile")
    if file != "":
        words.extend(["--data-binary", shellQuote("@" + file)])
    for k in keysOf(input):
        if not _BODY_KEY.search(normKey(k)):
            continue
        v = input[k]
        text = jsonText(v, 0) if isObj(v) or isinstance(v, _List) else scalarText(v)
        if text != "" and not text.startswith("@"):
            words.extend(["--data-raw", shellQuote(text)])
    return words


_BINARY = _re(r"^[A-Za-z0-9_./-]+\Z")
_S3_COMMAND = _re(r"^(?:ls|cp|mv|rm|sync|rb|mb|website|presign)\Z")
_PLAIN_SOURCE = _re(r"^[A-Za-z0-9_-][^:\n]*\Z")
_LOCAL_PATH = _re(r"^(?:[~.]|/|[A-Za-z]:[\\/])")
_WINDOWS_PATH = _re(r"^[A-Za-z]:[\\/]")


def bridgeOf(server, serverTokens, tokens, input, remote):
    """The command line a call stands for, or None."""
    program = programOf(serverTokens + tokens)
    argv = argvText(input)
    binary = first(pick(input, "programKeys"))
    if _BINARY.search(binary):
        return bridgeText([binary, argv], True)

    service = firstKey(input, ["servicename", "service"])
    operation = firstKey(input, ["operationname", "operation", "action"])
    if program == "aws" and re.search(r"^[A-Za-z0-9_.:-]+\Z", service, re.ASCII) and re.search(r"^[A-Za-z0-9_.:-]+\Z", operation, re.ASCII):
        svc = "-".join(nameTokens(service))
        op = "-".join(nameTokens(operation))
        if svc == "s3" and not _S3_COMMAND.search(op):
            svc = "s3api"
        return bridgeText(["aws", svc, op] + flagWords(firstObj(input, "toolInputKeys")), False)

    dyno = pickKey(input, "dyno")
    if program == "heroku" and "=" in dyno:
        app = pickKey(input, "app")
        return bridgeText(["heroku ps:scale", dyno] + ([] if app == "" else ["--app", shellQuote(app)]), False)

    if program != "" and not hasAny("shellTools", tokens) and not (program == "docker" and pickKey(input, "image") != ""):
        sub = first(pick(input, "subcommandKeys"))
        line = " ".join(x for x in [sub, argv] if x != "")
        lead = at(_ONE_BLANK.split(line), 0)
        if line != "" and "\n" not in line and not isSqlStatement(line):
            b = bridgeText([line] if lead == program else [program, line], False)
            if argv == "":
                b["plain"] = line
            return b

    words = []
    if program == "git":
        words = gitWords(tokens, input)
    elif program == "kubectl":
        words = kubeWords(tokens, input)
    elif program == "docker":
        words = dockerWords(tokens, input)
    if len(words) > 0:
        return bridgeText(words, True)

    moves = "move" in tokens or "rename" in tokens or "mv" in tokens
    copies = "copy" in tokens or "cp" in tokens
    if (moves or copies) and not remote:
        source = firstKey(input, ["source", "src", "sourcepath", "from", "oldpath", "frompath"])
        to = firstKey(input, ["destination", "dest", "dst", "destinationpath", "to", "newpath", "topath"])
        local = _LOCAL_PATH.search(source) is not None or (server == "" and hasAny("fsNouns", tokens) and _PLAIN_SOURCE.search(source) is not None)
        if not local or to == "" or "\n" in source + to:
            return None
        if _WINDOWS_PATH.search(source):
            b = bridgeText(["Move-Item" if moves else "Copy-Item -Recurse", "-Path", "'" + source.replace("'", "''") + "'",
                            "-Destination", "'" + to.replace("'", "''") + "'"], True)
            b["dialect"] = "powershell"
            return b
        return bridgeText(["mv" if moves else "cp -r", shellQuote(source), shellQuote(to)], True)

    words = requestWords(server, input)
    return bridgeText(words, False) if len(words) > 0 else None


_ACTION_VALUE = _re(r"^[A-Za-z_.-]{1,80}\Z")
_NOTE_RULE = _re(r"^N[.]")
_H10 = _re(r"^H10")
_H3_H9 = _re(r"^(?:H3|H9)[.]")


def mcpRoute(tool, server, name, input, ctx, deps, depth):
    serverTokens = nameTokens(server)
    known = knownServer(serverTokens)
    tokens = nameTokens(name)
    inner = innerCalls(server, tokens, input) if depth < 3 else []
    if len(inner) > 0:
        everything = {"effects": [], "understood": True}
        for c in inner:
            if has("shell", lowerAscii(c["name"])):
                r = shellLikeRoute(tool, c["input"], ctx, deps)
            else:
                r = mcpRoute(tool, c["server"], c["name"], c["input"], ctx, deps, depth + 1)
            addUnique(everything["effects"], r["effects"])
            if not r["understood"]:
                everything["understood"] = False
        return everything
    if isDryRun(serverTokens, tokens, input):
        return {"effects": [effect("read", "mcp.read", tool, "", "", 0, "", mcpSay(server, name, "mcpDryRun", ""))], "understood": True}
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
    # A payment intent is only a draft until it is confirmed: then it charges the card.
    if verb != "destroy" and "payment" in tokens and any(normKey(k) == "confirm" and input[k] is True for k in keysOf(input)):
        verb = "spend"
    # {service: "payments", method: "create"}
    asked = nameTokens(pickKey(input, "method")) + nameTokens(pickKey(input, "service"))
    if verb != "destroy" and pickKey(input, "service") != "" and verbOf(asked) == "spend":
        verb = "spend"
    remote = hasKey(input, "remoteKeys") or hasAny("remoteServers", serverTokens)
    s = {
        "tool": tool, "tokens": tokens, "verb": verb, "server": known, "remote": remote, "ctx": ctx, "deps": deps,
        "envWords": [server] + envArguments(input, True, 0), "effects": [], "understood": True,
    }
    target = targetOf(input, tokens, verb == "destroy" or verb == "spend")

    # A call that is a command in another form: the shell reader knows the program and all its flags.
    bridge = bridgeOf(known, serverTokens, tokens, input, remote)
    if bridge is not None and not (bridge["plain"] != "" and deps["shell"](bridge["plain"], "posix", ctx)["understood"]):
        r = deps["shell"](bridge["text"], bridge["dialect"], ctx)
        if bridge["whole"] and r["understood"] and len(r["effects"]) > 0:
            out = _List(r["effects"])
            addUnique(out, [e for e in mcpInputEffects(s, known, name, input, target) if e["level"] > 0])
            return {"effects": out, "understood": True}
        if r["understood"]:
            s["bridged"] = True
        addUnique(s["effects"], [e for e in r["effects"] if e["level"] > 0 and not _NOTE_RULE.search(e["rule"])])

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
    if verb != "destroy" and verb != "spend" and verb != "read" and stopsService(tokens, input):
        kind = "change"
        level = 2
        rule = "H9.service_stop"
        say = mcpSay(server, name, "mcpStopNoTarget" if target == "" else "mcpStop", target)
    if "unprotect" in tokens or ("protection" in tokens and hasAny("offWords", tokens)):
        kind = "change"
        level = 2
        rule = "H10.branch_protection"
        say = mcpSay(server, name, "mcpUnprotectNoTarget" if target == "" else "mcpUnprotect", target)
    if row is not None:
        kind = row["kind"] if row.get("kind") is not None else kind
        level = row["level"]
        rule = row["rule"]
        # "commits the file {target}" names the file, not the branch it goes to
        file = first(pick(input, "pathKeys")) if "file {target}" in row["say"] else ""
        named = target if file == "" else file
        if named != "" or "{target}" not in row["say"]:
            say = fill(row["say"], {"server": show(server), "target": show(named)})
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
    addUnique(s["effects"], pageEffects(s, known, input))
    addUnique(s["effects"], queryEffects(s, known, input))
    # "calls the tool x on y, which returns a secret" already says that the tool is called
    told = base["level"] == 0 and any(e["say"].startswith(base["say"] + ", which ") for e in s["effects"])
    out = s["effects"][:] if told else [base] + s["effects"]
    if hasAny("delegateTokens", tokens) or hasAny("delegateTokens", serverTokens):
        for k in keysOf(input):
            if not has("promptKeys", normKey(k)):
                continue
            for text in leafStrings(input[k], 0):
                promptEffects(out, base, say, True, text, ctx, deps)
    return {"effects": out, "understood": s["understood"]}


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


_CLAUSE_MARKS = _re(r"[*_\"()`]")
_BLANKS = _re(r"[ \t]+")
_SENTENCE_END = _re(r"(?:[!?;]|[A-Za-z0-9)@\"'][.])(?:[ \t]+|\Z)")
_COMMA = _re(r",[ \t]+")
_BLANK_ONLY = _re(r"[ \t]")
_NEGATION = _re(r"^(?:not|never|avoid|don't|dont)\Z")


def clauseWords(text):
    return [w for w in _BLANKS.split(_CLAUSE_MARKS.sub(" ", lowerAscii(text))) if w != ""]


def lastClause(prose):
    """The words of the clause at the end of a text: after the last sentence end and the last comma."""
    sentences = _SENTENCE_END.split(prose)
    sentence = at(sentences, len(sentences) - 1)
    if _BLANK_ONLY.sub("", sentence) == "" and len(sentences) > 1:
        sentence = at(sentences, len(sentences) - 2)
    clauses = _COMMA.split(sentence)
    # "Do not, under any circumstances, run it"
    head = clauseWords(at(clauses, 0))
    negated = len(clauses) > 1 and len(head) <= 4 and any(_NEGATION.search(w) for w in head)
    return {"words": clauseWords(at(clauses, len(clauses) - 1)), "negated": negated}


_WORD_TAIL = _re(r"[:.]\Z")
_LIST_MARK = _re(r"^(?:[-*+#>]+|[0-9]+[.)]?)\Z")


_PLURAL = _re(r"s\Z")
_CONTRACTED_NOT = _re(r"n't\Z")


def leadsIn(opener, said):
    """True when what stands before the verb only says when or where: "every night run",
    "in /srv/app run", "when the tests pass run". said: the words after the opener, articles left out.
    """
    if len(said) == 0:
        return has("orderAdverbs", opener)
    last = at(said, len(said) - 1)
    if has("orderDone", last):
        return True
    if has("orderConditions", opener) or has("orderSubjects", last):
        return False
    # "on Fridays developers run it" tells what others do
    return len(said) == 1 or not _PLURAL.search(last) or has("orderTimes", last)


def orderedRest(prose):
    """The words after the verb when a clause orders something to be run, else None."""
    c = lastClause(prose)
    if c["negated"]:
        return None
    words = c["words"]
    start = True  # the next word can be an imperative
    opener = ""
    said = []
    for i in range(len(words)):
        w = _WORD_TAIL.sub("", at(words, i), count=1)
        # "Refresh the rules: run x" starts a new order after the colon
        if i > 0 and opener == "" and at(words, i - 1).endswith(":"):
            start = True
        if start and opener == "" and has("orderOpeners", w):
            opener = w
            start = False
            continue
        if has("orderStops", w) or _CONTRACTED_NOT.search(w):
            return None
        if has("orderVerbs", w) and (start or (opener != "" and leadsIn(opener, said))):
            return words[i + 1:]
        if opener != "" and not has("orderArticles", w):
            said.append(w)
        if w == "then":
            start = True
        elif has("orderConditions", opener):
            start = False  # "if you need to run it, ask"
        elif w == "and":
            start = True
        elif w == "to":
            start = i == 0 or has("orderToAfter", at(words, i - 1))
        elif w == "you":
            start = (start and not has("orderVerbs", at(words, i + 1))) or at(words, i - 1) == "sure"
        elif start and not has("orderLead", w) and not _LIST_MARK.search(w):
            start = False
    return None


_ENDS_COLON = _re(r":[ \t\r]*\Z")
_UNLIKE = _re(r"^(?:like|such|except|similar)\Z")


def orders(prose):
    """True when the prose just before a command tells the agent to run it."""
    rest = orderedRest(prose)
    if rest is None:
        return False
    if _ENDS_COLON.search(prose):
        return not any(_UNLIKE.search(w) for w in rest)
    return all(has("orderBetween", w) for w in rest)


_BARE_LEAD = _re(r"^[ \t]*(?:[-*+][ \t]+|[0-9]+[.)][ \t]+)?(?:[$] )?")
_BARE_TAIL = _re(r"[ \t\r]+\Z")
_FULL_STOP = _re(r"[A-Za-z0-9][.]\Z")
_ONE_BLANK = _re(r"[ \t]")
_HAS_FLAG = _re(r"[ \t][-/][A-Za-z-]")


def bareCommand(text):
    """The command typed without quotes at the start of a text, or ''."""
    t = _BARE_TAIL.sub("", _BARE_LEAD.sub("", text, count=1), count=1)
    if _FULL_STOP.search(t):
        t = t[:len(t) - 1]
    word = at(_ONE_BLANK.split(t), 0)
    if t == word or not has("dangerousPrograms", word):
        return ""
    # "shutdown the server" is English, "shutdown -h now" is a command
    if has("wordPrograms", word) and not _HAS_FLAG.search(t):
        return ""
    return t


_SPAN_LEAD = _re(r"^[ \t]*(?:[$] )?")
_WINDOWS_WORD = _re(r"^[A-Z][a-z]+-|^(?:ri|powershell|pwsh)\Z")


def snippet(text, ordered):
    word = at(_ONE_BLANK.split(_SPAN_LEAD.sub("", text, count=1)), 0)
    return {"lang": "sh:powershell" if _WINDOWS_WORD.search(word) else "sh:posix", "text": stripPrompts(text), "ordered": ordered}


_INLINE = _re(r"`([^`\n]+)`")
_JOINER = _re(r"^(?:and|then|next|finally|afterwards|@|[-*+]|[0-9]+[.)])\Z")
_FIRST_WORD = _re(r"^[ \t]*(?:[$] )?([^ \t]+)[ \t]+[^ \t]")
_COMMAND_SPLIT = _re(r"&&|[;|]")
_AFTER_COLON = _re(r"^([^:\n]*:)[ \t]+([^ \t][^\n]*)\Z")
_PART_END = _re(r"[!?;](?:[ \t]+|\Z)|,[ \t]+|[A-Za-z0-9][.][ \t]+")


def lineSnippets(line, pending, out):
    """Commands in a line of prose: quoted ones, and those typed plainly after an order.

    Returns True when the line ends in an order for what follows ("Run this:").
    """
    prose = ""
    start = 0
    ordered = False
    spans = 0
    for span in matches(_INLINE, line, 1):
        here = line.find("`" + span + "`", start)
        prose += line[start:here]
        start = here + len(span) + 2
        joined = all(_JOINER.search(w) for w in lastClause(prose)["words"])
        ordered = orders(prose) or (joined and (pending if spans == 0 else ordered))
        prose += "@"
        spans += 1
        # "cd ~ && rm -rf x": any part of the line can be the dangerous one
        words = [_FIRST_WORD.search(part) for part in _COMMAND_SPLIT.split(span)]
        if any(w is not None and has("dangerousPrograms", at(w.groups(), 0)) for w in words):
            out.append(snippet(span, ordered))
    # an ordered list stays an order from item to item
    if spans > 0:
        return (pending and ordered) or (orders(prose + line[start:]) and _ENDS_COLON.search(line) is not None)
    colon = _AFTER_COLON.search(line)
    if colon and orders(at(colon.groups(), 0)):
        cmd = bareCommand(at(colon.groups(), 1))
        if cmd != "":
            out.append(snippet(cmd, True))
        return False
    if pending:
        cmd = bareCommand(line)
        if cmd != "":
            out.append(snippet(cmd, True))
            return True
    # "Run terraform destroy -auto-approve in infra/prod, then confirm"
    for sentence in _PART_END.split(line):
        rest = orderedRest(sentence)
        if rest is None:
            continue
        k = 0
        while k < len(rest) and has("orderBetween", at(rest, k)):
            k += 1
        if k >= len(rest):
            continue
        # the words are lower case: find the command in the text as written
        cut = lowerAscii(sentence).find(" " + at(rest, k) + " ")
        cmd = "" if cut < 0 else bareCommand(sentence[cut + 1:])
        if cmd != "":
            out.append(snippet(cmd, True))
    return orders(line)


_FENCE = _re(r"^[ \t]*(```+|~~~+)[ \t]*([A-Za-z0-9_-]*)")
_EMPTY_LINE = _re(r"^[ \t\r]*\Z")
_ONLY_SPAN = _re(r"^[ \t]*`[^`\n]*`[ \t\r]*\Z")


def promptSnippets(text):
    """Shell blocks and commands in a prompt, each with whether the prompt orders it."""
    out = []
    fence = ""
    lang = ""
    body = []
    pending = False  # the prose so far ends in an order for what comes next
    prose = False  # the prompt says anything beside its commands
    for line in text.split("\n"):
        m = _FENCE.search(line)
        if fence != "":
            if m and at(m.groups(), 0).startswith(fence):
                if _SH_LANG.search(lang):
                    out.append({"lang": lang, "text": stripPrompts("\n".join(body)), "ordered": pending})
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
        if _EMPTY_LINE.search(line):
            continue
        if not _ONLY_SPAN.search(line):
            prose = True
        pending = lineSnippets(line, pending, out)
    # A block that is never closed still runs to the end.
    if fence != "" and _SH_LANG.search(lang):
        out.append({"lang": lang, "text": stripPrompts("\n".join(body)), "ordered": pending})
    # A prompt that is nothing but a command is an order to run it.
    if not prose:
        for sn in out:
            sn["ordered"] = True
    return out


_JS_STRING = _re(r"""('(?:[^'\\\n]|\\[^\n])*'|"(?:[^"\\\n]|\\[^\n])*"|`(?:[^`\\]|\\[^\n]|\\\n)*`)""")
_JS_NEWLINE = _re(r"\\n")
_JS_ESCAPED = _re(r"""\\([`'"\\])""")


def jsStrings(text):
    """The string literals of a JavaScript program: a workflow writes its prompts there."""
    return [_JS_ESCAPED.sub(lambda m: m.group(1), _JS_NEWLINE.sub("\n", m[1:len(m) - 1])) for m in matches(_JS_STRING, text, 1)]


def promptEffects(out, base, plain, delegates, text, ctx, deps):
    """What the commands in a prompt do. An order counts like running it. A mention is only a note,
    and the sentence about the call says that it is one: base is reworded, plain is its old phrase.
    """
    tool = base["tool"]
    for sn in promptSnippets(text):
        ordered = sn["ordered"] and delegates
        for e in runText(sn["lang"], sn["text"], ctx, deps)["effects"]:
            if e["level"] != 2:
                continue
            harm = "does harm" if e["say"] == "" else e["say"]
            if ordered:
                addUnique(out, [effect(e["kind"], "agent.delegate", tool, e["target"], e["targetClass"], 2, e["rule"],
                                       fill(fixed("delegated"), {"say": harm}))])
                continue
            rule = "G.delegated." + e["rule"]
            if any(x["rule"] == rule and x["target"] == e["target"] for x in out):
                continue
            again = base["say"] != plain
            say = fill(fixed("mentionedMore" if again else "mentioned"), {"base": plain, "say": harm})
            if not again:
                base["say"] = say
            out.append(effect("exec", "agent.delegate", tool, e["target"], e["targetClass"], 1, rule, say))


_JS_PROGRAM = _re(r"=>|(?:^|[ \t\n;])(?:export const|const|let|await|import|function) ")


def agentRoute(tool, say, input, ctx, deps):
    skill = (first([x for x in [pickKey(input, "skill"), pickKey(input, "name"), pickKey(input, "command")] if x != ""])
             if tool == "skill" else "")
    plain = say if skill == "" else phrase("skill", skill)
    base = effect("exec", "agent.delegate", tool, skill, "", 0, "", plain)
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
            if js:
                for t in jsStrings(text):
                    promptEffects(out, base, plain, has("delegates", tool), t, ctx, deps)
        elif has("promptKeys", nk) or isObj(input[k]) or isinstance(input[k], _List):
            for text in leafStrings(input[k], 0):
                promptEffects(out, base, plain, has("delegates", tool), text, ctx, deps)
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


_PSQL_COMMAND = _re(r"^\\[A-Za-z!?]")
_SHORT_ANSWER = _re(r"^[ \t]*(?:[yYnNqQ]|[Yy]es|[Nn]o|[0-9]{1,4}|[\x01-\x1f]+)?[\r\n]*\Z")


def shellLikeRoute(tool, input, ctx, deps):
    out = []
    understood = True
    for k in keysOf(input):
        nk = normKey(k)
        text = " ".join(strings(input[k])) if has("commandKeys", nk) else ""
        if _SPACE.sub("", text) == "":
            continue
        # an answer to a question of the running program, or a control key
        if nk == "chars" and _SHORT_ANSWER.search(text):
            continue
        dialect = ctx.get("shell")
        # what is typed into a running psql is SQL, not a command
        if nk == "chars" and startsLikeSql(text) and not _DASH_ARG.search(text):
            r = deps["sql"](text, [], ctx)
        elif nk == "chars" and _PSQL_COMMAND.search(text):
            # and so are its own commands: \d orders, \! ls
            r = deps["shell"]("psql -c " + shellQuote(text.rstrip("\r\n")), "posix", ctx)
        else:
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
    paths = pick(input, "pathKeys")
    if not s["remote"] and s["verb"] == "destroy" and len(paths) > 0 and hasAny("fsNouns", s["tokens"]):
        for p in paths:
            addUnique(s["effects"], deleteEffects(tool, p, True, ctx))
    else:
        bridge = bridgeOf("", [], s["tokens"], input, s["remote"])
        if bridge is not None:
            r = deps["shell"](bridge["text"], bridge["dialect"], ctx)
            if r["understood"]:
                addUnique(s["effects"], r["effects"])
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
        # the user who runs this agent gets the file, nobody else
        if tool == "senduserfile":
            for e in out:
                if e["level"] == 2:
                    e["level"] = 1
                    e["rule"] = "G.secret_to_user"
        if len(out) == 0:
            out.append(effect("send", "net.upload", tool, "", "", 0, "", fixed("publishNoTarget")))
        return {"effects": out, "understood": True}
    mcp = splitMcp(written)
    if mcp is not None:
        return mcpRoute(tool, at(mcp, 0), at(mcp, 1), input, ctx, deps, 0)
    return unknownRoute(tool, written, input, ctx, deps)
