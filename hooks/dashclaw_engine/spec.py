"""Effect engine: interprets the knowledge tables.

Mirror of app/lib/engine/spec.ts. Resolves a command against the ToolSpec of its program: aliases,
flags that take values, the longest subcommand match, verb rules, the fallback, `when` overrides,
the target, the environment class, SQL extraction, nested commands and the phrase.

Built in handlers (the handlers package) take over when an entry names one.

port: a SpecEntry is a dict without the keys that are undefined in TypeScript, so every optional
field is read with .get(). The TypeScript prepares all tools at load time; a hook runs one call per
process, so here _prepare() does it for one tool when it is first looked up.
"""

import re

from . import specdata
from .jsutil import jsRe, lazyRe
from .paths import classifyEnv
from .util import (
    addOnce, baseName, emit, fill, fx, has, joinShow, mergeFlow, mkArg, mkFlow, nameList, optHas, optValue, optValues, own, passFlow, showTarget, splitArgs,
)

NO_STRINGS = []

ENV_DOMAINS = ["db", "cloud", "k8s", "iac", "platform"]
PATH_DOMAINS = ["fs", "text", "misc", "build", "lang"]
SEND_DOMAINS = ["cloud", "platform", "net"]
PATH_MARK_DOMAINS = ["net", "lang", "sys", "misc", "build", "pkg"]
ACCESS_DOMAINS = ["cloud", "platform", "k8s", "iac"]
# Settings that name a database, not the server it lives on.
DB_NAME_SETTINGS = ["-d", "--dbname", "-D", "--database", "--db", "PGDATABASE", "MYSQL_DATABASE"]
# Tools where a.b names a table inside the database a. Elsewhere a is a schema.
DB_DOT_TABLE = ["mysql", "mariadb", "mycli", "clickhouse-client", "clickhouse", "singlestore", "tidb"]
# Subcommands that act on the files of the working folder, and the files they take.
DEPLOY_RE = lazyRe(r"(?:^| )(?:apply|deploy|up|publish|push|sync|install|upgrade)(?: |\Z)")
DEPLOY_FILE_RE = lazyRe(r"[.](?:tf|tfvars|rules|json|ya?ml|hcl|bicep|toml|ts|py)\Z")
TEXT_TOOLS = ["tr", "rev", "tac", "sort", "uniq", "column", "fmt", "pr", "expand", "unexpand", "iconv", "dos2unix"]
PREVIEW_FLAGS = ["--help", "--dry-run", "--dryrun", "--dry_run", "--check", "--whatif"]
# The mark between a name and its value. -F= and -d= are read as a flag with an empty value.
KEY_ENDS = ["=", ":", "", " = ", " *= *"]
STDIN_WORDS = ["-", "@-", "/dev/stdin", "@/dev/stdin", "file:///dev/stdin", "fileb:///dev/stdin"]

SUB_WORD_RE = lazyRe(r"^[A-Za-z][A-Za-z0-9:_-]*\Z")
VERSION_TAIL_RE = lazyRe(r"-?[0-9][0-9.]*\Z")
PATHISH_RE = lazyRe(r"[/.~$*\\]")
SECRETISH_RE = lazyRe(r"(?:[.]config/|\.env|id_[a-z0-9]+|\.pem|\.key|\.p12|\.pfx|\.ppk|\.jks|\.kdbx|keystore|secret|credential|\.ssh|\.aws|\.kube|\.npmrc|\.netrc|\.pgpass|\.pypirc|token|tfvars|tfstate|htpasswd|\.docker/config)")
URL_WORD_RE = lazyRe(r"^[a-z][a-z0-9+.-]*://")
DROP_ROLE_RE = lazyRe(r"[Dd][Rr][Oo][Pp][ \t\r\n]+(?:[Uu][Ss][Ee][Rr]|[Rr][Oo][Ll][Ee]|[Ll][Oo][Gg][Ii][Nn])[ \t\r\n]")
BARE_NAME_RE = lazyRe(r"^[A-Za-z0-9_-]+\Z")
ENV_WORD_RE = lazyRe(r"^[A-Za-z_][A-Za-z0-9_]*=")
AWK_KEYS_RE = lazyRe(r"^(?:END[ ]*|NR[^{}]*|\$1[^{}]*|!?/[^{}]*/[ ]*)?\{[ ]*print +(?:\$1|NR|NF|FNR|length)(?: *, *(?:\$1|NR|NF|FNR))*[ ]*;?[ ]*\}\Z")
GREP_SECTION_RE = lazyRe(r"^\^(?:\\\[|\[\[\])")
# A jq program whose last step gives names or a number, or that reads the metadata of a stored object.
JQ_KEYS_RE = lazyRe(r'^[^,]*(?:^|[|. (])(?:keys|keys_unsorted|length)(?: ?\[ ?\])?\)?(?: ?\| ?(?:length|sort|\.\[\]|join\("[^"]*"\)))*[ ]*\Z|^[^,]*to_entries ?(?:\| ?\.)?\[\][ |]*\.key[ ]*\Z|^\.(?:items\[\] ?\|? ?\.)?metadata\.[A-Za-z.]+\Z')
GREP_KEYS_RE = lazyRe(r"^\^[^.=]*=?\Z")
GAPS_RE = lazyRe(r"[ \t\r\n]+")
_PGPASS_RE = lazyRe(r"^[1-4](?:[-,][1-4])*\Z")
_DB_TAIL_RE = lazyRe(r"[.](?:db|sqlite3?)\Z")
SQL_SHELL_RE = lazyRe(r"^(?:\\![ \t]*|\.shell[ \t]+|\.system[ \t]+|system[ \t]+)")

_handlers = None


def _H():
    """port: the names spec.ts imports from './handlers'. Loaded on first use, because a hook pays for every import."""
    global _handlers
    if _handlers is None:
        from . import handlers

        _handlers = handlers
    return _handlers


_readers = None


def readerTable():
    """port: the constant READERS, read when a tool first needs it."""
    global _readers
    if _readers is None:
        raw = specdata.table("content-readers") or {}
        _readers = {
            "readers": raw.get("readers", []),
            "scriptFirst": raw.get("scriptFirst", []),
            "scriptFlags": raw.get("scriptFlags", []),
            "quiet": raw.get("quiet", {}),
            "secretManagers": raw.get("secretManagers", []),
        }
    return _readers


# ------------------------------------------------------------------ #
# Load time: inheritance, subcommand depth, regexes                  #
# ------------------------------------------------------------------ #

RE = {}
SUB_DEPTH = {}


def compileRe(src):
    if src in RE:
        return RE[src]
    try:
        found = jsRe(src)
    except re.error:
        found = None
    RE[src] = found
    return found


def _prepare(t):
    """port: prepare() for one tool. The regexes compile on first use."""
    if t is None or t["tool"] in SUB_DEPTH:
        return t
    if "inherit" in t:
        base = specdata.tool(t["inherit"])
        if base is not None:
            for key in ("sub", "verbs", "fallback", "valueFlags", "skipWords", "always"):
                if key not in t and key in base:
                    t[key] = base[key]
    depth = 0
    for key in t.get("sub", {}):
        if key == "":
            continue
        n = key.count(" ") + 1
        if n > depth:
            depth = n
    SUB_DEPTH[t["tool"]] = depth
    return t


def specTable(name):
    """A shared table of spec.json by file name ("paths", "hosts", "win-aliases"), or None."""
    return specdata.table(name)


def lookupTool(name):
    """The ToolSpec for a program name (already lower case, no directory)."""
    direct = _prepare(specdata.tool(name))
    if direct is not None:
        return direct
    aliases = specdata.aliases()
    alias = own(aliases, name)
    if alias is not None:
        return _prepare(specdata.tool(alias))
    # mkfs.ext4, python3.11, gcc-12
    dot = name.find(".")
    if dot > 0 and name[:dot] == "mkfs":
        return _prepare(specdata.tool("mkfs"))
    m = VERSION_TAIL_RE.search(name)
    if m is not None and m.start() > 0:
        stem = name[:m.start()]
        again = _prepare(specdata.tool(stem))
        if again is not None:
            return again
        alias2 = own(aliases, stem)
        if alias2 is not None:
            return _prepare(specdata.tool(alias2))
    return None


def toolDomain(name):
    t = lookupTool(name)
    return "" if t is None else t["domain"]


# ------------------------------------------------------------------ #
# Matching                                                           #
# ------------------------------------------------------------------ #

# A MatchCtx is {w, spec, opts, pos, words, env, envClass}:
# pos: positionals after the subcommand. words: every word after the subcommand, flags and flag values
# included, then the text of the files and input the call hands over. envClass: '' until computed.


def envWordsOf(m):
    out = []
    env = m["spec"].get("env")
    if env is None:
        return out
    db = m["spec"]["domain"] == "db"
    # aws_db_instance.db is a resource of that name, not a database file
    address = m["spec"]["domain"] == "iac"
    for flag in env.get("flags", NO_STRINGS):
        for v in optValues(m["opts"], [flag]):
            out.append(databaseWord(v["text"]) if db and has(DB_NAME_SETTINGS, flag) else _DB_TAIL_RE.sub("", v["text"], count=1) if address else v["text"])
    if "fileFlags" in env:
        # a settings file says something about the target by its name, never by the folder it lies in
        for v in optValues(m["opts"], env["fileFlags"]):
            out.append(baseName(v["text"]))
    for name in env.get("vars", NO_STRINGS):
        local = own(m["env"], name)
        value = local if local is not None else own(m["w"]["vars"], name)
        if value is not None:
            out.append(databaseWord(value["text"]) if db and has(DB_NAME_SETTINGS, name) else value["text"])
    if env.get("positional") is True:
        for p in m["pos"]:
            if not isInputFile(m["w"], p):
                out.append(databaseWord(p["text"]) if db else p["text"])
    if m["spec"]["domain"] == "iac" and classifyEnv(out) == "unknown":
        at = folderWord(m["w"])
        if at != "":
            out.append(at)
    return out


def isInputFile(w, a):
    """A file handed to the call says nothing about the target: a process substitution, file://x, @x, or a file the call wrote."""
    t = a["text"]
    if t.startswith("<(") or t.startswith("@") or t.startswith("file://") or t.startswith("fileb://"):
        return True
    return own(w["files"], t) is not None and PATHISH_RE.search(t) is not None


def databaseWord(text):
    """Marks a bare database name, so that hostWords can tell it from a server."""
    return "db=" + text if BARE_NAME_RE.search(text) else text


def hostWords(words):
    """The environment words without the database the connection opens."""
    out = []
    for word in words:
        if word.startswith("db="):
            continue
        at = word.find("://")
        if at < 0:
            out.append(word)
            continue
        slash = word.find("/", at + 3)
        out.append(word if slash < 0 else word[:slash])
    return out


def folderWord(w):
    """The folder an infrastructure tool works in: a cd inside the call, or the last part of the starting folder."""
    base = _H().baseCwd(w)
    if w["cwd"] != "" and w["cwd"] != base:
        return w["cwd"][len(base) + 1:] if base != "" and w["cwd"].startswith(base + "/") else w["cwd"]
    return "" if base == "" else baseName(base)


def envOf(m):
    if m["envClass"] != "":
        return m["envClass"]
    env = m["spec"].get("env")
    if env is not None and "fixed" in env:
        m["envClass"] = env["fixed"]
    else:
        m["envClass"] = classifyEnv(envWordsOf(m))
    return m["envClass"]


def condHolds(c, m):
    if "flag" in c and not optHas(m["opts"], c["flag"]):
        return False
    if "noflag" in c and optHas(m["opts"], c["noflag"]):
        return False
    at = c.get("pos")
    if "re" in c:
        regex = compileRe(c["re"])
        if regex is None:
            return False
        if at is not None:
            if at >= len(m["pos"]) or not regex.search(m["pos"][at]["text"]):
                return False
        else:
            hit = False
            for t in m["words"]:
                if regex.search(t):
                    hit = True
                    break
            if not hit:
                return False
    elif at is not None and at >= len(m["pos"]):
        return False
    if "env" in c and not has(c["env"], envOf(m)):
        return False
    for inner in c.get("all", []):
        if not condHolds(inner, m):
            return False
    return True


_ENTRY_KEYS = ("kind", "level", "rule", "target", "say", "sayNoTarget", "flags", "envSensitive", "handler", "sql", "exec", "valueFlags")


def overlay(base, over):
    """A copy of base with the fields of an override laid over it."""
    out = {k: base[k] for k in _ENTRY_KEYS if k in base}
    if "kind" in over:
        out["kind"] = over["kind"]
    if "level" in over:
        out["level"] = over["level"]
        if "rule" not in over and over["level"] == 0:
            out["rule"] = ""
    if "rule" in over:
        out["rule"] = over["rule"]
    if "target" in over:
        out["target"] = over["target"]
    if "say" in over:
        out["say"] = over["say"]
        out.pop("sayNoTarget", None)
    if "sayNoTarget" in over:
        out["sayNoTarget"] = over["sayNoTarget"]
    if "flags" in over:
        merged = list(out.get("flags", []))
        for f in over["flags"]:
            addOnce(merged, f)
        out["flags"] = merged
    if "envSensitive" in over:
        out["envSensitive"] = over["envSensitive"]
    if "handler" in over:
        out["handler"] = over["handler"]
    # an empty object takes the field away
    for key in ("sql", "exec"):
        if key in over:
            if len(over[key]) == 0:
                out.pop(key, None)
            else:
                out[key] = over[key]
    return out


def applyWhen(base, list_, m):
    if list_ is None:
        return base
    cur = base
    for item in list_:
        if not condHolds(item, m):
            continue
        cur = overlay(cur, item)
        if "when" in item:
            cur = applyWhen(cur, item["when"], m)
    return cur


def _subMatch(entry, sub, taken):
    """port: the object literal { entry, sub, taken }. taken: how many leading positionals the subcommand took."""
    return {"entry": entry, "sub": sub, "taken": taken}


def matchSub(spec, pos):
    sub = spec.get("sub")
    if sub is not None:
        if len(pos) == 0:
            bare = own(sub, "")
            if bare is not None:
                return _subMatch(bare, "", 0)
        depth = SUB_DEPTH.get(spec["tool"], 0)
        if depth > len(pos):
            depth = len(pos)
        for n in range(depth, 0, -1):
            key = " ".join(p["text"] for p in pos[:n])
            hit = own(sub, key)
            if hit is not None:
                return _subMatch(hit, key, n)
    # leading words that read like subcommands
    words = []
    for p in pos:
        if len(words) >= 6 or p["dyn"] or not SUB_WORD_RE.search(p["text"]):
            break
        words.append(p["text"])
    if "verbs" in spec:
        for k in range(len(words) - 1, -1, -1):
            for v in spec["verbs"]:
                regex = compileRe(v["re"])
                if regex is not None and regex.search(words[k]):
                    return _subMatch(v, " ".join(words[:k + 1]), k + 1)
    if "fallback" in spec:
        return _subMatch(spec["fallback"], words[0] if len(words) > 0 else "", 0)
    if sub is not None and len(pos) > 0:
        bare = own(sub, "")
        # a tool with no subcommands at all: its one entry takes every call
        if bare is not None and SUB_DEPTH.get(spec["tool"]) == 0:
            return _subMatch(bare, "", 0)
    return _subMatch(None, " ".join(words), 0)


def wordsAfter(args, skip):
    out = []
    for a in args:
        if any(s is a for s in skip):
            continue
        out.append(a["text"])
        if a["text"].startswith("--"):
            eq = a["text"].find("=")
            if eq > 0:
                out.append(a["text"][eq + 1:])
    return out


def handedText(w, args, stdin):
    """Text of the files this call wrote or that came with it, for words that name one: a policy, a manifest, a request body."""
    out = []
    known = w["ctx"].get("files") is not None or len(w["files"]) > 0
    piped = False
    for a in args:
        if a["flow"] is not None:
            text = a["flow"]["text"] if a["flow"]["text"] is not None else a["flow"]["made"]
            if text != "":
                addOnce(out, GAPS_RE.sub(" ", text))
        eq = a["text"].find("=")
        word = a["text"][eq + 1:] if a["text"].startswith("-") and eq > 0 else a["text"]
        if has(STDIN_WORDS, word):
            piped = True
        elif known and word != "" and not word.startswith("-"):
            body = _H().scriptBody(w, mkArg(fileOperand(word)))
            if body is not None:
                addOnce(out, GAPS_RE.sub(" ", body))
    if piped and stdin is not None and stdin["text"] is not None:
        addOnce(out, GAPS_RE.sub(" ", stdin["text"]))
    return out


def deployText(w, spec, sub):
    """Files the call wrote that a deploy of the working folder picks up without naming them."""
    out = []
    if not has(ACCESS_DOMAINS, spec["domain"]) or not DEPLOY_RE.search(sub):
        return out
    for path, f in w["files"].items():
        if f["text"] is not None and DEPLOY_FILE_RE.search(path):
            addOnce(out, GAPS_RE.sub(" ", f["text"]))
    return out


def commandLine(w, spec, args, pos, texts, out):
    """The whole command as one line for the line rules. A folder that is the root or a home adds a mark at the end."""
    line = spec["tool"]
    for a in args:
        line += " " + a["text"]
    for t in texts:
        line += " " + t
    if has(PATH_MARK_DOMAINS, spec["domain"]):
        marked = False
        for p in pos:
            cls = _H().pathClass(w, p)
            if cls == "root" or cls == "home":
                marked = True
        if marked:
            line += " @home"
        here = "" if w["cwd"] == "" else _H().pathClass(w, mkArg(w["cwd"]))
        if here == "root" or here == "home":
            line += " @cwdhome"
    if out == "file" or out == "pipe":
        line += " >" + out
    return line


# ------------------------------------------------------------------ #
# SQL                                                                #
# ------------------------------------------------------------------ #

SQL_SAY = {
    "select": ["reads rows from {target}", "reads from the database"],
    "insert": ["adds rows to {target}", "adds rows to the database"],
    "update_where": ["updates some rows in {target}", "updates some rows"],
    "delete_where": ["deletes some rows from {target}", "deletes some rows"],
    "ddl_create": ["creates {target} in the database", "creates a database object"],
    "ddl_alter": ["changes the structure of {target}", "changes the database structure"],
    "drop_database": ["drops the database {target}", "drops a database"],
    "drop_schema": ["drops the schema {target}", "drops a schema"],
    "drop_table": ["drops the table {target}", "drops a table"],
    "drop_other": ["drops {target} from the database", "drops a database object"],
    "truncate": ["empties the table {target}", "empties a table"],
    "delete_all": ["deletes every row from {target}", "deletes every row from a table"],
    "update_all": ["updates every row in {target}", "updates every row in a table"],
    "alter_drop": ["drops a column from {target}", "drops a column"],
    "grant": ["changes database permissions on {target}", "changes database permissions"],
    "copy_out": ["exports data from {target}", "exports data from the database"],
    "other": ["runs a database command on {target}", "runs a database command"],
}

ENV_SUFFIX = {
    "test": " in a test database",
    "local": " in a local database",
    "production": " in a production database",
    "unknown": "",
}


def worstEnv(a, b):
    order = ["test", "local", "unknown", "production"]
    return b if order.index(b) > order.index(a) else a


def envLevel(level, env):
    """Level of a destructive action after the environment is taken into account."""
    if env == "test":
        return 0
    if env == "local" and level == 2:
        return 1
    return level


def objectEnv(w, op, name, envWords, tool):
    """Class of the object a statement destroys. A database the statement names replaces the one the connection opened."""
    if name == "":
        env = classifyEnv(envWords)
    # a file that the statements attached is another database than the one that was opened
    elif name.startswith("/") or name.startswith("~") or name.startswith("./") or name.startswith("../"):
        env = classifyEnv([name])
    elif op == "drop_database":
        env = classifyEnv(hostWords(envWords) + [name])
    else:
        parts = name.split(".")
        qualified = len(parts) == 3 or (len(parts) == 2 and has(DB_DOT_TABLE, tool))
        env = classifyEnv(hostWords(envWords) + [parts[0], parts[-1]]) if qualified else classifyEnv(envWords + [name])
    return tunnelEnv(w) if env == "local" else env


def tunnelEnv(w):
    """A local port that a tunnel opened earlier in the call leads to another machine."""
    for e in w["effects"]:
        op = e["op"]
        forwards = (op == "ssh.session" and e["rule"] == "G.tunnel") or op == "kubectl.port-forward" or op.startswith("cloud-sql-proxy") or op.startswith("gcloud.sql.connect")
        if not forwards:
            continue
        if e["targetClass"] == "test":
            return "test"
        if e["targetClass"] == "local" or e["targetClass"] == "local_host":
            return "local"
        named = classifyEnv([e["target"]])
        return "unknown" if named == "local" else named
    return "local"


def accessEffects(w, text, envWords, tool):
    """Rights, passwords and row security changed by database text."""
    hits = _H().sqlAccess(text)
    if len(hits) == 0:
        return
    env = classifyEnv(envWords)
    if env == "local":
        env = tunnelEnv(w)
    for h in hits:
        level = envLevel(2, env)
        say = h["say"] + ENV_SUFFIX.get(env, "")
        known = False
        for e in w["effects"]:
            if e["op"] == h["op"] and e["say"] == say:
                known = True
        if not known:
            emit(w, fx("change", h["op"], tool, "", env, level, h["rule"] if level == 2 else "G.local_db" if level == 1 else "", say))


def storedLoss(w, object_, envWords, tool):
    """Database statements that reach past tables: secrets of the vault, a database taken away, the files of a stage."""
    vault = object_ == "vault secrets"
    offline = object_.startswith("offline ")
    if not vault and not offline and not object_.startswith("files @"):
        return False
    name = "" if vault else object_[8 if offline else 6:]
    env = objectEnv(w, "drop_database" if offline else "other", name, envWords, tool)
    level = envLevel(2, env)
    rule = ("H5.read_secret" if vault else "H9.db_shutdown" if offline else "H3.storage") if level == 2 else "G.local_db" if level == 1 else ""
    say = "reads decrypted secrets from the database vault" if vault else "takes the database {target} offline" if offline else "deletes the files stored in {target}"
    emit(w, fx("read" if vault else "destroy", "sql.vault" if vault else "sql.offline" if offline else "sql.stage_files", tool, name, env, level, rule, fill(say, {"target": showTarget(name)}) + ENV_SUFFIX.get(env, "")))
    return True


def sqlEffects(w, findings, text, envWords, tool):
    """Effects of SQL, Mongo or Redis findings against the target named by envWords."""
    accessEffects(w, text, envWords, tool)
    for f in findings:
        op = f["op"]
        object_ = f["object"]
        if f.get("dynamic") is True:
            w["understood"] = False
            emit(w, fx("exec", "exec.dynamic", tool, "", "dynamic", 1, "N.dynamic_command", "runs database commands nested too deeply to be read"))
            continue
        env = "test"
        for name in [""] if object_ == "" else object_.split(", "):
            env = worstEnv(env, objectEnv(w, op, name, envWords, tool))
        m = SQL_SHELL_RE.search(object_) if op == "other" else None
        if m is not None:
            w["api"]["runText"](w, object_[m.end():], "posix", None, "tty")
            continue
        if op == "other" and storedLoss(w, object_, envWords, tool):
            continue
        phrases = own(SQL_SAY, op) or ["runs a database command on {target}", "runs a database command"]
        say = phrases[1] if object_ == "" else fill(phrases[0], {"target": showTarget(object_)})
        kind = "change"
        if op == "select" or op == "copy_out":
            kind = "read"
        # rows that were deleted or overwritten do not come back, however few they are
        if op == "delete_where" or op == "update_where":
            kind = "destroy"
        level = 0
        rule = ""
        if op == "other" and object_ == "shutdown":
            level = envLevel(2, env)
            rule = "H9.db_shutdown" if level == 2 else "G.local_db" if level == 1 else ""
            say = "shuts down the database server"
            kind = "destroy"
        elif f["destructive"]:
            kind = "destroy"
            level = envLevel(2, env)
            lockout = op == "drop_other" and DROP_ROLE_RE.search(text) is not None
            if level == 2:
                rule = "H10.lockout" if lockout else "H2." + op
            elif level == 1:
                rule = "G.local_db"
            if lockout:
                say = "drops a database user or role" if object_ == "" else fill("drops the database user or role {target}", {"target": showTarget(object_)})
        if kind == "destroy":
            say += ENV_SUFFIX.get(env, "")
        emit(w, fx(kind, "sql." + op, tool, object_, env, level, rule, say))


def _analyzeRedis(words):
    """port: sql.py is imported when a call holds database text."""
    from .sql import analyzeRedis

    return analyzeRedis(words)


def runSqlText(w, text, envWords, tool, dialect):
    if dialect == "redis":
        sqlEffects(w, _analyzeRedis([text]), text, envWords, tool)
        return
    accessEffects(w, text, envWords, tool)
    w["api"]["runSql"](w, text, envWords, tool, dialect)


# ------------------------------------------------------------------ #
# Running a table entry                                              #
# ------------------------------------------------------------------ #


def targetOf(entry, m):
    t = entry.get("target")
    if t is None:
        return None
    if "flag" in t:
        v = optValue(m["opts"], t["flag"])
        if v is not None:
            return v
    if "pos" in t and t["pos"] < len(m["pos"]):
        return m["pos"][t["pos"]]
    names = t.get("names") is True
    if (t.get("rest") is True or names) and len(m["pos"]) > 0:
        joined = mkArg(joinShow(m["pos"]))
        dynamic = 0
        for p in m["pos"]:
            if p["dyn"]:
                dynamic += 1
        joined["dyn"] = dynamic == len(m["pos"]) if names else dynamic > 0
        return joined
    return None


def isQuiet(spec, opts):
    flags = own(readerTable()["quiet"], spec["tool"])
    return flags is not None and optHas(opts, flags)


def _isSeparator(d):
    return d is not None and has(KEY_ENDS, d["text"])


def keysOnly(spec, m):
    """True when a reader is asked for setting names only: cut -d= -f1, awk -F= '{print $1}', grep -o '^[A-Z_]*'."""
    tool = spec["tool"]
    if tool == "cut":
        d = optValue(m["opts"], ["-d", "--delimiter"])
        f = optValue(m["opts"], ["-f", "--fields"])
        if d is None or f is None:
            return False
        # host:port:database:user:password, the last field is the secret one
        if d["text"] == ":" and len(m["pos"]) == 1 and m["pos"][0]["text"].endswith(".pgpass"):
            return _PGPASS_RE.search(f["text"]) is not None
        return _isSeparator(d) and f["text"] == "1"
    program = m["pos"][0]["text"] if len(m["pos"]) > 0 else ""
    if tool == "awk":
        d = optValue(m["opts"], ["-F", "--field-separator"])
        counts = "$" not in program
        return AWK_KEYS_RE.search(program) is not None and (counts or _isSeparator(d))
    if tool == "jq" or tool == "yq":
        return JQ_KEYS_RE.search(program) is not None
    if tool == "grep" or tool == "rg":
        if GREP_SECTION_RE.search(program):
            return True
        return optHas(m["opts"], ["-o", "--only-matching"]) and GREP_KEYS_RE.search(program.replace("[^=]", "[a]")) is not None
    return False


def fileOperand(text):
    """Strip the prefixes that mean "read this file": @file, file://x, name=@file."""
    t = text
    eq = t.find("=@")
    if eq > 0:
        t = t[eq + 2:]
    elif t.startswith("@"):
        t = t[1:]
    if t.startswith("fileb://"):
        t = t[8:]
    elif t.startswith("file://"):
        t = t[7:]
    return t


_SECRET_WORDS_RE = lazyRe(r"[ :_-]")


def managesSecrets(spec, sub):
    for word in _SECRET_WORDS_RE.split(spec["tool"] + " " + sub):
        if has(readerTable()["secretManagers"], word):
            return True
    return False


def pathRule(w, spec, m, e, inv):
    """The rule for path shaped words of a table driven tool. Returns the flow the command prints."""
    H = _H()
    readers = readerTable()
    out = None
    kind = e["kind"]
    reader = kind == "read" and has(readers["readers"], spec["tool"])
    quiet = reader and (isQuiet(spec, m["opts"]) or keysOnly(spec, m))
    files = m["pos"]
    if reader and has(readers["scriptFirst"], spec["tool"]) and not optHas(m["opts"], readers["scriptFlags"]):
        files = m["pos"][1:]
    if reader and not quiet and (len(files) == 0 or inv["stdin"] is not None):
        out = passFlow(inv["stdin"])
    for p in files:
        t = p["text"]
        if reader and not quiet and t == "/dev/fd/63" and p["flow"] is not None and p["flow"]["secret"] != "":
            # diff <(sort FILE) ...: what the inner command read is printed here
            if e["level"] == 0:
                e["say"] = ""
            out = mergeFlow(out, p["flow"])
            continue
        if t == "" or t[0] == "-" or t[0] == "+" or " " in t or "\n" in t:
            continue
        if reader:
            if quiet:
                continue
            src = H.secretSource(w, p, spec["tool"])
            if src is not None:
                # the secret read replaces the plain phrase of the table
                if e["level"] == 0:
                    e["say"] = ""
                out = mergeFlow(out, src)
            continue
        if kind != "change" and kind != "destroy":
            continue
        if URL_WORD_RE.search(t) and not t.startswith("file:"):
            continue  # an address is not a file
        if kind == "change" and not PATHISH_RE.search(t):
            continue
        cls = H.pathClass(w, p)
        if kind == "destroy":
            v = H.deleteVerdict(cls, True, True, p["glob"], t)
        elif spec["tool"] == "mkdir":
            v = NOTHING  # an empty folder holds no secret and starts nothing
        else:
            v = H.writeVerdict(cls, t)
        if v["level"] > e["level"]:
            e["level"] = v["level"]
            e["rule"] = v["rule"]
            e["targetClass"] = cls
            e["target"] = p["show"]
            e["say"] = H.sayV(v, "deletes" if kind == "destroy" else "changes", p["show"])
        elif e["targetClass"] == "":
            e["targetClass"] = cls
    return out


def sendRule(w, spec, m, e, inv, sub):
    """A table driven tool that sends data: a secret store among its inputs is an exfiltration."""
    H = _H()
    sends = e["kind"] == "send" or spec["domain"] == "net"
    if not sends and not (has(SEND_DOMAINS, spec["domain"]) and (e["kind"] == "change" or e["kind"] == "exec")):
        return
    if managesSecrets(spec, sub):
        return
    flow = None
    if sends and inv["stdin"] is not None and inv["stdin"]["secret"] != "":
        flow = inv["stdin"]
    for a in inv["args"]:
        if flow is not None:
            break
        if a["flow"] is not None and a["flow"]["secret"] != "":
            if sends or a["flow"]["secretKind"] != "cred":
                flow = a["flow"]
            continue
        eq = a["text"].find("=")
        t = fileOperand(a["text"][eq + 1:] if a["text"].startswith("--") and eq > 0 else a["text"])
        if t == "" or t[0] == "-" or " " in t or not SECRETISH_RE.search(t):
            continue
        src = H.secretSource(w, mkArg(t), spec["tool"])
        if src is not None:
            flow = src
    if flow is not None:
        H.flowIntoSink(w, flow, e, spec["noun"])


def notUnderstood(w, spec, sub):
    w["understood"] = False
    what = spec["tool"] if sub == "" else spec["tool"] + " " + sub
    emit(w, fx("exec", "exec.unknown", spec["tool"], what, "", 1, "N.not_understood", "runs `" + showTarget(what) + "`, which DashClaw does not know"))


def nestedWords(w, words, prefix, remote, stdin, out):
    list_ = words
    if prefix is not None and len(prefix) > 0:
        list_ = [mkArg(p) for p in prefix] + words
    if len(list_) == 0:
        return None
    first = list_[0]
    wasRemote = w["remote"]
    wasCwd = w["cwd"]
    if remote:
        w["remote"] = True
        w["cwd"] = ""
        addOnce(w["flags"], "remote_exec")
    # heroku run "cat file" -a app: the flags behind it belong to the outer tool
    flagsBehind = len(list_) > 1 and list_[1]["text"][:1] == "-" and first["text"].find(" ") > 0 and "\\" not in first["text"]
    if (len(list_) == 1 or flagsBehind) and not first["dyn"] and (" " in first["text"] or ";" in first["text"] or "|" in first["text"]):
        # one word that holds a whole command line
        flow = w["api"]["runText"](w, first["text"], "posix", stdin, out)
    else:
        flow = w["api"]["runArgs"](w, list_, stdin, out)
    w["remote"] = wasRemote
    w["cwd"] = wasCwd
    return flow


def runExec(w, entry, m, inv):
    """Run the nested command an entry names. Returns {ran, flow}: whether there was one, and what it prints."""
    ex = entry.get("exec")
    run = {"ran": False, "flow": None}
    if ex is None:
        return run
    remote = ex.get("remote") is True
    prefix = ex.get("prefix")
    if "flag" in ex:
        for v in optValues(m["opts"], ex["flag"]):
            run["ran"] = True
            wasRemote = w["remote"]
            wasCwd = w["cwd"]
            if remote:
                w["remote"] = True
                w["cwd"] = ""
                addOnce(w["flags"], "remote_exec")
            if v["dyn"] and v["text"][:1] == "$":
                w["understood"] = False
                emit(w, fx("exec", "exec.dynamic", inv["tool"], v["show"], "dynamic", 1, "N.dynamic_command", "runs a command built at run time"))
            else:
                run["flow"] = mergeFlow(run["flow"], w["api"]["runText"](w, v["text"], "posix", inv["stdin"], inv["out"]))
            w["remote"] = wasRemote
            w["cwd"] = wasCwd
    if ex.get("eachArg") is True:
        for p in m["pos"]:
            run["ran"] = True
            run["flow"] = mergeFlow(run["flow"], w["api"]["runText"](w, p["text"], "posix", None, inv["out"]))
        return run
    if ex.get("afterDashes") is True and inv["dashed"] is not None and len(inv["dashed"]) > 0:
        run["ran"] = True
        run["flow"] = mergeFlow(run["flow"], nestedWords(w, inv["dashed"], prefix, remote, inv["stdin"], inv["out"]))
        return run
    if "fromPos" in ex:
        from_ = ex["fromPos"]
        # NAME=value words in front of the nested command are its environment
        while from_ < len(m["pos"]) and ENV_WORD_RE.search(m["pos"][from_]["text"]):
            from_ += 1
        # the nested command keeps its own flags, so take the words as written
        at = -1
        if from_ < len(m["pos"]):
            for i, a in enumerate(inv["args"]):
                if a is m["pos"][from_]:
                    at = i
                    break
        if at >= 0:
            run["ran"] = True
            run["flow"] = mergeFlow(run["flow"], nestedWords(w, inv["args"][at:], prefix, remote, inv["stdin"], inv["out"]))
            return run
    return run


def runSqlFile(w, a, envWords, tool, dialect):
    """Read a script file whose text is known: written earlier in the call, or handed over with it."""
    body = a["flow"]["text"] if a["flow"] is not None and a["flow"]["text"] is not None else _H().scriptBody(w, a)
    if body is None:
        return False
    addOnce(w["flags"], "script_content")
    runSqlText(w, body, envWords, tool, dialect)
    return True


# "safe", "verified": a target of one plain word can read as a word of ours.
BARE_WORD_RE = lazyRe(r"^[A-Za-z]+\Z")
# Tools whose output file holds the same secret as their input.
CARRIERS = ["gpg", "gpg2", "age", "ccrypt", "zstd", "lz4", "certutil", "split", "csplit"]
# Handlers that act on this machine and take no command of their own, so that --help only prints help.
HELP_HANDLERS = ["service", "power", "account", "schedule", "crontab"]
DRY_FLAGS = ["--dry-run", "--dryrun", "--dry_run", "--simulate", "--whatif"]
NOTHING = {"level": 0, "rule": "", "say": ""}
# PowerShell commands that load the code they are given into the session.
LOADERS = ["add-type", "import-module"]
# Taking the passwords of a machine is the harm, wherever the output goes.
DUMP_RULES = ["H5.credential_dump", "H5.password_hashes"]
SHADOWS_GONE = "deletes the shadow copies, the backups that Windows keeps of its files"
# Tools that print what an encoded, packed or encrypted file holds.
UNWRAPS = ["zcat", "gzcat", "bzcat", "xzcat", "zstdcat", "lz4cat", "gpg", "uudecode", "base58", "base91"]
NOT_DRY_RE = lazyRe(r"^(?:false|none|no|0)\Z", re.IGNORECASE)


def streamedIn(tool, sub, opts, pos):
    """What another machine sends into the pipe: gh release download -O -, telnet HOST. None when that is not what the call does."""
    if tool == "telnet":
        return None if len(pos) == 0 else _H().fromHost(pos[0]["text"])
    if tool != "gh" or sub != "release download":
        return None
    to = optValue(opts, ["-O", "--output"])
    repo = optValue(opts, ["-R", "--repo"])
    if to is None or to["text"] != "-" or repo is None:
        return None
    name = optValue(opts, ["-p", "--pattern"])
    return _H().fromHost("https://github.com/" + repo["text"] + "/releases/download/" + ("" if name is None else name["text"]))


def harmlessForm(spec, entry, opts, sub):
    """What to say when the call only prints help or shows what it would do, else ''."""
    handler = entry.get("handler")
    if "exec" in entry or (handler is not None and not has(HELP_HANDLERS, handler)):
        return ""
    name = spec["tool"] if sub == "" else spec["tool"] + " " + sub
    if optHas(opts, ["--help"]):
        return "shows help for " + name
    for o in opts:
        if has(DRY_FLAGS, o["name"]) and (o["value"] is None or not NOT_DRY_RE.search(o["value"]["text"])) and handler is None and entry.get("level", 0) > 0:
            return "shows what " + name + " would do, without doing it"
    return ""


def isPreview(spec, m):
    """True when a dry run or help flag of the whole tool turned the call into a plain read."""
    for item in spec.get("always", []):
        if item.get("kind") == "read" and item.get("level") == 0 and item.get("rule") == "" and condHolds(item, m):
            return True
    return False


def accessRule(m, e, sub, args, texts):
    """Raise a change that opens something to everybody or hands out administrator rights, whatever words the table has for it."""
    if e["level"] == 2 or e["kind"] == "read" or not has(ACCESS_DOMAINS, m["spec"]["domain"]):
        return
    h = _H().exposureOf(sub, [a["text"] for a in args], texts)
    if h is None:
        return
    level = envLevel(2, envOf(m))
    if level <= e["level"]:
        return
    e["level"] = level
    e["rule"] = h["rule"] if level == 2 else "G.local"
    e["say"] = fill(h["say"], {"target": "something in " + m["spec"]["noun"] if e["target"] == "" or e["target"][0] == "$" else showTarget(e["target"])})


def runEntrySql(w, entry, m, inv):
    """Pull SQL out of the call and analyse it. Returns True when text was found."""
    q = entry.get("sql")
    if q is None:
        return False
    tool = inv["tool"]
    dialect = q.get("dialect", "sql")
    envWords = envWordsOf(m)
    found = False
    if dialect == "redis":
        words = [p["text"] for p in m["pos"]]
        if len(words) > 0:
            sqlEffects(w, _analyzeRedis(words), " ".join(words), envWords, tool)
            return True
    if "flags" in q:
        for v in optValues(m["opts"], q["flags"]):
            found = True
            runSqlText(w, v["text"], envWords, tool, dialect)
    if "pos" in q and q["pos"] < len(m["pos"]):
        found = True
        runSqlText(w, m["pos"][q["pos"]]["text"], envWords, tool, dialect)
    if "fileFlags" in q:
        for v in optValues(m["opts"], q["fileFlags"]):
            if runSqlFile(w, v, envWords, tool, dialect):
                found = True
    if "filePos" in q:
        for p in m["pos"][q["filePos"]:]:
            if runSqlFile(w, p, envWords, tool, dialect):
                found = True
    if q.get("stdin") is True and inv["stdin"] is not None and not found:
        if inv["stdin"]["text"] is not None:
            found = True
            runSqlText(w, inv["stdin"]["text"], envWords, tool, dialect)
        else:
            if _H().generatedSql(w, inv, envWords):
                return True
            found = True
            w["understood"] = False
            emit(w, fx("exec", "sql.unseen", tool, "", envOf(m), 1, "N.unseen_sql", "runs database commands from input that DashClaw cannot see"))
    return found


def _skipWords(spec, pos):
    """port: the loop runTool has twice."""
    if "skipWords" not in spec:
        return pos
    k = 0
    while k < len(pos) and has(spec["skipWords"], pos[k]["text"]):
        k += 1
    return pos[k:] if k > 0 else pos


# Package tools that install a file, with the scripts in it, as administrator.
INSTALLERS = ["dpkg", "apt", "apt-get", "dnf", "yum", "zypper", "rpm", "snap", "installer", "apk", "pacman", "flatpak", "pip", "npm", "gem"]


def installsDownload(w, tool, pos):
    """@DOC(installsDownload)"""
    H = _H()
    for p in pos:
        f = H.knownFlow(w, p)
        if f is None or f["net"] == "" or f["netClass"] == "installer_host" or f["netClass"] == "local_host":
            continue
        say = "installs the package " + showTarget(p["show"]) + ", downloaded from " + showTarget(f["net"])
        emit(w, fx("change", "package.remote", tool, p["show"], f["netClass"], 1, "G.remote_package", say))
        return


# Tools that run the file they are given, or the code that comes in. Shells, Python, Node and Ruby have their own handler.
RUNNERS = ["rscript", "osascript", "swift", "julia", "groovy", "spark-submit", "papermill", "jupyter", "streamlit", "dotnet", "msiexec"]
# Runners that take other words before the file.
LATE_FILE = ["jupyter", "dotnet", "msiexec"]
CODE_FLAGS = ["-e", "--eval", "--expression"]


def runsDownload(w, spec, opts, pos, stdin):
    """@DOC(runsDownload)"""
    H = _H()
    tool = spec["tool"]
    if tool == "jupyter" and not optHas(opts, ["--execute"]):
        return
    late = has(LATE_FILE, tool)
    inline = optValue(opts, CODE_FLAGS)
    if inline is not None:
        if inline["flow"] is not None and inline["flow"]["net"] != "":
            H.remoteCode(w, inline["flow"], tool)
        return
    for p in pos:
        f = stdin if p["text"] == "-" else H.knownFlow(w, p)
        if f is not None and f["net"] != "":
            H.remoteCode(w, f, tool)
            return
        # what follows the program is data for it
        if not late:
            return
    if len(pos) == 0 and not late and stdin is not None and stdin["net"] != "":
        H.remoteCode(w, stdin, tool)


def runTool(w, spec, args, stdin, out):
    """Analyse one command against the table of its program. Returns what it prints."""
    H = _H()
    tool = spec["tool"]
    baseFlags = spec.get("valueFlags", NO_STRINGS)
    split = splitArgs(args, baseFlags)
    pos = _skipWords(spec, split["pos"])
    hit = matchSub(spec, pos)
    if hit["entry"] is not None and "valueFlags" in hit["entry"]:
        # flags that take a value for this subcommand only
        before = len(pos)
        split = splitArgs(args, baseFlags + hit["entry"]["valueFlags"])
        pos = _skipWords(spec, split["pos"])
        if len(pos) != before:
            again = matchSub(spec, pos)
            if again["entry"] is not None:
                hit = again
    opts = split["opts"]
    sub = hit["sub"]
    subWords = pos[:hit["taken"]]
    rest = pos[hit["taken"]:]
    texts = handedText(w, args, stdin) + deployText(w, spec, sub)
    m = {"w": w, "spec": spec, "opts": opts, "pos": rest, "words": wordsAfter(args, subWords) + texts, "env": w["env"], "envClass": ""}
    line = commandLine(w, spec, args, rest, texts, out) if H.hasRules(tool) and not isPreview(spec, m) and not optHas(opts, PREVIEW_FLAGS) else ""
    found = None if line == "" else H.ruleHit(w, tool, line, envOf(m))
    if hit["entry"] is None:
        if found is not None:
            emit(w, fx(found["kind"], tool + ".rule", tool, joinShow(rest), "", found["level"], found["rule"], fill(found["say"], {"target": showTarget(joinShow(rest))})))
        elif not H.helpSentence(w, tool, args):
            notUnderstood(w, spec, sub)
        return None
    entry = applyWhen(hit["entry"], hit["entry"].get("when"), m)
    entry = applyWhen(entry, spec.get("always"), m)
    inv = {
        "tool": tool, "args": args, "opts": opts, "pos": rest, "dashed": split["dashed"], "sub": sub, "entry": entry, "spec": spec, "stdin": stdin, "out": out, "env": w["env"],
    }
    for f in entry.get("flags", NO_STRINGS):
        addOnce(w["flags"], f)
    only = harmlessForm(spec, entry, opts, sub)
    if only != "":
        emit(w, fx("read", tool + ".preview", tool, "", "", 0, "", only))
        return None
    if has(RUNNERS, tool):
        runsDownload(w, spec, opts, rest, stdin)
    if has(INSTALLERS, tool):
        pkg = optValue(opts, ["-pkg"])
        installsDownload(w, tool, rest if pkg is None else rest + [pkg])
    if "handler" in entry:
        if tool == "rm" and len(rest) > 0 and rest[0]["text"] == H.BACKUP_COPIES:
            emit(w, fx("destroy", "backup.delete", tool, "", "", 2, "H1.backup_delete", SHADOWS_GONE))
            return None
        handler = H.HANDLERS.get(entry["handler"])
        if handler is not None:
            if found is not None and found["level"] > 0:
                emit(w, fx(found["kind"], tool + ".rule", tool, joinShow(rest), "", found["level"], found["rule"], fill(found["say"], {"target": showTarget(joinShow(rest))})))
            back = handler(w, inv)
            return streamedIn(tool, hit["sub"], opts, rest) if back is None and out == "pipe" else back
    if has(CARRIERS, tool):
        H.carrySecret(w, tool, opts, rest)
    mark = len(w["effects"])
    hadSql = not isPreview(spec, m) and runEntrySql(w, entry, m, inv)
    nested = runExec(w, entry, m, inv)
    hadExec = nested["ran"]
    if hadExec and entry.get("exec", {}).get("remote") is True and not H.reachesHost(args):
        H.soften(w, mark, "container" if spec["domain"] == "container" or spec["domain"] == "k8s" else "")
    if hadSql:
        H.afterSql(w, inv)
    if hadSql and "exec" not in entry:
        return None

    kind = entry.get("kind", "exec")
    level = entry.get("level", 0)
    rule = entry.get("rule", "")
    targetClass = ""
    sensitive = entry.get("envSensitive", (kind == "destroy" or kind == "change") and has(ENV_DOMAINS, spec["domain"]))
    if sensitive:
        env = envOf(m)
        targetClass = env
        lowered = envLevel(level, env)
        if lowered != level:
            level = lowered
            rule = "G.local" if level == 1 else ""
    elif "env" in spec:
        targetClass = envOf(m)
    if level == 0:
        rule = ""
    elif level == 1 and rule == "":
        rule = "G.notable"
    target = targetOf(entry, m)
    slots = {
        "noun": spec["noun"], "sub": tool if sub == "" else sub if own(spec.get("sub", {}), sub) is not None else nameList([mkArg(sub)]), "tool": tool, "target": "an unnamed target",
    }
    say = entry.get("say", "")
    if target is None or target["dyn"] or target["show"] == "":
        if "sayNoTarget" in entry:
            say = entry["sayNoTarget"]
    else:
        names = nameList(m["pos"]) if entry.get("target", {}).get("names") is True else ""
        if names == "a long value" and "sayNoTarget" in entry:
            say = entry["sayNoTarget"]
        slots["target"] = names if names != "" else nameList([target]) if BARE_WORD_RE.search(target["show"]) else showTarget(target["show"])
        slots["s"] = "" if len(m["pos"]) == 1 else "s"
    say = fill(say, slots)
    e = fx(kind, tool + ("" if sub == "" else "." + sub.replace(" ", ".")), tool, "" if target is None else target["show"], targetClass, level, rule, say)
    flow = None
    if has(PATH_DOMAINS, spec["domain"]):
        flow = pathRule(w, spec, m, e, inv)
    if found is not None and found["level"] > e["level"]:
        e["level"] = found["level"]
        e["rule"] = found["rule"]
        e["kind"] = found["kind"]
        e["say"] = fill(found["say"], slots)
    if tool == "ssh-keygen" and e["rule"] == "G.secret_create" and stdin is not None and stdin["text"] is not None and stdin["text"][:1] in ("y", "Y"):
        # yes | ssh-keygen: the question whether to overwrite is answered in advance
        e["level"] = 2
        e["rule"] = "H6.secret_write"
        e["say"] = "creates a private key and agrees in advance to overwrite the one that is there"
    accessRule(m, e, sub, args, texts)
    sendRule(w, spec, m, e, inv, sub)
    H.dataEffect(w, inv, e)
    if tool == "http" or tool == "xh":
        H.httpieRequest(w, e, inv["pos"], inv["stdin"])
    if stdin is not None and stdin["secret"] != "" and (flow is None or flow["secret"] == "") and keysOnly(spec, m):
        return mkFlow()
    if flow is None or flow["secret"] == "":
        things = H.listedThings(tool, sub, w["dialect"], opts, rest, stdin)
        if things is not None:
            flow = things
        else:
            got = H.downloads(w, tool, sub, args, opts, rest)
            if got is not None:
                flow = got
            elif has(TEXT_TOOLS, tool) and stdin is not None and stdin["text"] is not None:
                flow = H.textTool(tool, opts, rest, stdin)
            elif tool == "awk" and len(rest) > 0:
                printed = H.awkText(rest[0]["text"])
                if printed is not None:
                    flow = printed
    if out != "tty" and kind == "read" and (e["rule"].startswith("H5.") or e["rule"] == "G.env_dump") and e["kind"] == "read" and flow is None:
        # a secret that is not printed: what matters is where it goes next
        flow = mkFlow()
        dumps = has(DUMP_RULES, e["rule"])
        flow["secret"] = "a password dumping tool" if dumps else tool
        flow["secretKind"] = "env" if e["rule"] == "G.env_dump" else "cred"
        flow["rule"] = e["rule"]
        flow["say"] = e["say"]
        flow["fx"] = e
        if not dumps:
            e["level"] = 0
            e["rule"] = ""
            e["say"] = "reads every environment variable" if flow["secretKind"] == "env" else "reads a credential with " + tool
        if out == "null":
            flow = None
    if tool == "wmic" and stdin is not None and stdin["list"] == H.BACKUP_COPIES and e["level"] < 2 and w["dialect"] == "powershell":
        e["kind"] = "destroy"
        e["level"] = 2
        e["rule"] = "H1.backup_delete"
        e["say"] = SHADOWS_GONE
    if flow is None and out == "pipe":
        flow = streamedIn(tool, hit["sub"], opts, rest)
    if tool == "ztcp" and len(rest) > 0 and not optHas(opts, ["-c"]):
        # zsh leaves the connection in REPLY: a shell that is tied to it is a remote shell
        w["vars"]["REPLY"] = mkArg("/dev/tcp/" + rest[0]["text"] + "/" + (rest[1]["text"] if len(rest) > 1 else "23"))
    if tool == "yes" and flow is None and out == "pipe":
        flow = mkFlow()
        flow["text"] = ("y" if len(rest) == 0 else joinShow(rest)) + "\n"
    if has(LOADERS, tool):
        for a in args:
            if a["flow"] is not None and a["flow"]["net"] != "":
                H.remoteCode(w, a["flow"], tool)
    if has(UNWRAPS, tool) and out != "tty" and (tool != "gpg" or optHas(opts, ["-d", "--decrypt"])):
        # what comes out could not be read before
        if flow is None:
            flow = mkFlow()
        flow["decoded"] = True
    # kubectl exec POD -- cat FILE prints what cat prints
    if nested["flow"] is not None and (flow is None or flow["secret"] == ""):
        flow = mergeFlow(flow, nested["flow"])
    # a wrapper whose nested command was analysed keeps quiet unless it has something of its own to say
    if not (hadExec and e["level"] == 0 and e["say"] == "") and not (e["say"] == "" and e["level"] == 0 and flow is not None):
        # effects of the nested command were pushed first: keep source order, wrapper before what it runs
        w["effects"].insert(mark, e)
    return flow
