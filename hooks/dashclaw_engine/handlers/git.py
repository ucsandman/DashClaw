"""git.

Mirror of app/lib/engine/handlers/git.ts.
"""

import re

from ..jsutil import lazyRe as _re
from ..jsutil import trim
from ..util import (
    addOnce, emit, fx, has, joinShow, lowerAscii, mkArg, nameList, optHas, optValue, optValues, own, popParams, pushParams, showTarget, splitArgs, subArg, textFlow,
)
from .common import dropEffect, fileFlow, joinPath, loseVerdict, pathClass, sayV, scriptBody, secretName, writeVerdict

_I = re.IGNORECASE

PROTECTED_BRANCHES = ["main", "master", "trunk", "production"]
GIT_GLOBAL_VALUE = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env", "--attr-source"]

GIT_VALUE = {
    "commit": ["-m", "--message", "-F", "--file", "-C", "-c", "--author", "--date", "--fixup", "--squash", "--cleanup", "-t", "--template", "--trailer", "--pathspec-from-file"],
    "push": ["-o", "--push-option", "--repo", "--receive-pack", "--exec", "--recurse-submodules"],
    "log": ["-n", "--max-count", "--since", "--until", "--author", "--grep", "--format", "--pretty", "-L", "-S", "-G", "--skip", "--after", "--before"],
    "clone": ["-b", "--branch", "--depth", "-o", "--origin", "--reference", "-c", "--config", "-j", "--jobs", "--shallow-since", "--filter", "--template", "--separate-git-dir"],
    "checkout": ["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"],
    "switch": ["-c", "-C", "--create", "--force-create", "--orphan", "--conflict"],
    "rebase": ["--onto", "-x", "--exec", "-s", "--strategy", "-X", "--strategy-option", "-C"],
    "merge": ["-m", "-s", "--strategy", "-X", "--strategy-option", "-F", "--file", "--into-name"],
    "tag": ["-m", "--message", "-F", "--file", "-u", "--local-user", "--sort", "--format", "--contains", "--points-at"],
    "stash": ["-m", "--message"],
    "for-each-ref": ["--format", "--sort", "--count", "--points-at", "--exclude", "--merged", "--no-merged", "--contains", "--no-contains"],
    "send-pack": ["--receive-pack", "--exec", "--remote"],
    "filter-branch": ["--setup", "--subdirectory-filter", "--env-filter", "--tree-filter", "--index-filter", "--parent-filter", "--msg-filter", "--commit-filter", "--tag-name-filter", "--original", "-d", "--state-branch"],
    "difftool": ["-x", "--extcmd", "-t", "--tool"],
    "maintenance": ["--task", "--schedule"],
    "remote": ["-t", "-m"],
    "hash-object": ["-t", "--path"],
    "lfs": ["--include", "--exclude", "-I", "-X", "--above", "--include-ref", "--exclude-ref", "--top", "--object-map", "--remote"],
    "config": ["-f", "--file", "--blob", "--type", "--default"],
    "fetch": ["--depth", "--deepen", "--shallow-since", "--shallow-exclude", "-j", "--jobs", "--refmap", "-o", "--server-option", "--upload-pack", "--negotiation-tip"],
    "pull": ["--depth", "-s", "--strategy", "-X", "--strategy-option", "-j", "--jobs"],
    "branch": ["-u", "--set-upstream-to", "--sort", "--format", "--contains", "--no-contains", "--points-at", "--merged", "--no-merged"],
    "reset": ["--pathspec-from-file"],
    "restore": ["-s", "--source", "--pathspec-from-file", "--conflict"],
    "diff": ["-U", "--unified", "--diff-filter", "-S", "-G", "--output", "--word-diff-regex", "-O"],
    "show": ["--format", "--pretty"],
    "clean": ["-e", "--exclude"],
    "worktree": ["-b", "-B", "--reason"],
    "grep": ["-e", "-f", "-A", "-B", "-C", "--max-depth", "-m", "--max-count"],
}

GIT_READ = {
    "status": "shows the working tree status",
    "log": "shows the commit history",
    "diff": "shows changes",
    "show": "shows a commit or a file from history",
    "blame": "shows who changed each line of a file",
    "annotate": "shows who changed each line of a file",
    "shortlog": "summarises the commit history",
    "describe": "names the current commit",
    "rev-parse": "reads repository information",
    "rev-list": "lists commits",
    "ls-files": "lists tracked files",
    "ls-tree": "lists files in a commit",
    "ls-remote": "lists the references of a remote",
    "cat-file": "reads an object from the repository",
    "grep": "searches tracked files",
    "whatchanged": "shows the commit history",
    "for-each-ref": "lists references",
    "show-ref": "lists references",
    "show-branch": "lists branches and their commits",
    "merge-base": "finds a common ancestor commit",
    "name-rev": "names a commit",
    "count-objects": "counts repository objects",
    "fsck": "checks the repository for errors",
    "check-ignore": "checks ignore rules",
    "check-attr": "checks path attributes",
    "diff-tree": "shows changes",
    "diff-index": "shows changes",
    "diff-files": "shows changes",
    "range-diff": "compares two commit ranges",
    "cherry": "lists commits not yet upstream",
    "verify-commit": "verifies a signature",
    "verify-tag": "verifies a signature",
    "var": "reads a git variable",
    "version": "shows the git version",
    "help": "shows git help",
    "symbolic-ref": "reads a symbolic reference",
    "get-tar-commit-id": "reads an archive commit id",
}

# Flags that leave the text of the files out of what git prints.
NO_TEXT = ["--stat", "--shortstat", "--numstat", "--dirstat", "--summary", "--name-only", "--name-status", "--quiet", "-s", "--no-patch", "--raw", "-q", "-l", "--files-with-matches", "-c", "--count", "-L", "--files-without-match", "-e", "-t"]


def historyFiles(w, sub, opts, pos, dashed):
    """Secret files whose text a command prints out of the history: REV:PATH, and the paths after a revision."""
    out = []
    paths = []
    if sub == "show" or sub == "cat-file":
        for p in pos:
            cut = p["text"].rfind(":")
            if cut >= 0 and not p["text"].startswith(":/"):
                paths.append(subArg(p, p["text"][cut + 1:]))
    after = [] if dashed is None else dashed
    if sub == "show" or sub == "diff" or sub == "blame" or sub == "annotate" or (sub == "log" and optHas(opts, ["-p", "-u", "--patch"])):
        paths = paths + after
    if sub == "diff" or sub == "blame" or sub == "annotate":
        paths = paths + pos
    if sub == "grep":
        paths = after + pos[1:]
    if len(paths) == 0 or (sub != "log" and optHas(opts, NO_TEXT)) or (sub == "log" and optHas(opts, NO_TEXT[:7])):
        return out
    for p in paths:
        cls = "" if p["text"] == "" else pathClass(w, p)
        if (cls == "secret" or cls == "credential") and not any(o["text"] == p["text"] for o in out):
            out.append(p)
    return out


def guardedFiles(w, sub, files):
    """checkout, restore, mv and rm on a file that guards the agent, or that holds secrets, act like a plain write or move."""
    found = False
    for p in files:
        cls = pathClass(w, p)
        into = sub == "mv" and p is files[-1]
        v = loseVerdict(w, p, True, False)["v"] if sub == "rm" or (sub == "mv" and not into) else writeVerdict(cls, p["text"])
        if v["level"] < 2 or not v["rule"].startswith("H6."):
            continue
        found = True
        gitFx(w, "change" if sub == "mv" else "destroy", sub + ".file", p["show"], cls, v["level"], v["rule"], sayV(v, "deletes" if sub == "rm" else "moves away" if sub == "mv" and not into else "replaces", p["show"]))
    return found


# Folders that hold compiled or downloaded files.
BUILD_FOLDER_RE = _re(r"(?:^|[/_.-])(?:bin|obj|packages|modules|cache|checkpoints|generated|gen|deps|artifacts)[/]?\Z", _I)

STOPPABLE = ["merge", "rebase", "cherry-pick", "revert", "am"]

GIT_CHANGE = {
    "pull": "pulls from the remote",
    "fetch": "fetches from the remote",
    "merge": "merges another branch",
    "rebase": "rebases the current branch",
    "cherry-pick": "copies commits onto the current branch",
    "revert": "undoes a commit with a new commit",
    "init": "creates a git repository",
    "mv": "renames a tracked file",
    "apply": "applies a patch",
    "am": "applies patches from mail",
    "bisect": "runs a bisect step",
    "worktree": "manages worktrees",
    "submodule": "manages submodules",
    "remote": "manages remotes",
    "lfs": "runs a git LFS command",
    "notes": "manages commit notes",
    "sparse-checkout": "changes the sparse checkout",
    "maintenance": "runs repository maintenance",
    "repack": "repacks the repository",
    "pack-refs": "packs references",
    "archive": "exports files from a commit",
    "bundle": "creates or reads a bundle",
    "format-patch": "writes patch files",
    "update-index": "updates the index",
    "read-tree": "reads a tree into the index",
    "write-tree": "writes the index as a tree",
    "commit-tree": "creates a commit object",
    "commit-graph": "writes the commit graph",
    "hash-object": "computes an object id",
    "merge-tree": "merges trees without touching files",
    "mergetool": "opens a merge tool",
    "difftool": "opens a diff tool",
    "gui": "opens the git GUI",
    "flow": "runs a git flow command",
    "subtree": "manages a subtree",
    "prune": "removes unreachable objects",
    "pack-objects": "packs objects",
    "unpack-objects": "unpacks objects",
    "index-pack": "indexes a pack",
    "fast-import": "imports commits",
    "fast-export": "exports commits",
    "replace": "replaces an object",
    "rerere": "reuses recorded conflict resolutions",
    "request-pull": "writes a pull request summary",
}


def isProtectedBranch(name):
    b = shortBranch(name)
    if has(PROTECTED_BRANCHES, b):
        return True
    return b.startswith("release/") or b.startswith("releases/") or b == "release"


def shortBranch(name):
    """refs/heads/main, heads/main and origin/main are all main."""
    b = name
    for head in ["refs/heads/", "heads/", "refs/remotes/", "origin/"]:
        if b.startswith(head):
            b = b[len(head):]
    return b


def gitFx(w, kind, sub, target, cls, level, rule, say):
    return emit(w, fx(kind, "git." + sub, "git", target, cls, level, rule, say))


def hasValue(opts, flag, values):
    for o in opts:
        if o["name"] == flag and o["value"] is not None and has(values, o["value"]["text"]):
            return True
        if o["name"].startswith(flag + "=") and has(values, o["name"][len(flag) + 1:]):
            return True
    return False


# ------------------------------------------------------------------ #
# Settings: what the call itself puts into git's configuration          #
# ------------------------------------------------------------------ #

# Git facts live beside the shell variables, so a subshell sees them and does not leak its own. No shell name holds a colon.
SET = "git:set:"
BRANCH = "git:branch"
STASHED = "git:stash-all"
UNTRACKED = "git:untracked"
WORKTREE = "git:worktree"
ORPHAN = "git:orphan"
NOW_VALUES = ["now", "all", "0", "today", "1.second", "1.second.ago", "never"]

# port: set is a built in name of Python, so the settings are called set_ here


def put(set_, key, value):
    k = lowerAscii(key)
    old = own(set_, k)
    if old is None:
        set_[k] = [value]
    else:
        old.append(value)


def setting(set_, key):
    v = own(set_, lowerAscii(key))
    return "" if v is None or len(v) == 0 else v[-1]


def isOn(value):
    return has(["true", "1", "yes", "on"], lowerAscii(value))


def mark(w, key, value):
    w["vars"][key] = mkArg(value)


def marked(w, key):
    v = own(w["vars"], key)
    return "" if v is None else v["text"]


def readConfig(w, text, set_, depth):
    """The text of a git config file: [section "name"] and key = value lines."""
    head = ""
    for raw in text.split("\n"):
        line = trim(raw)
        if line == "" or line[0] == "#" or line[0] == ";":
            continue
        if line[0] == "[":
            end = line.find("]")
            inside = line[1:len(line) if end < 0 else end]
            quote = inside.find('"')
            head = trim(inside) if quote < 0 else trim(inside[:quote]) + "." + inside[quote + 1:].replace('"', "")
            continue
        eq = line.find("=")
        key = head + "." + trim(line if eq < 0 else line[:eq])
        value = "true" if eq < 0 else trim(line[eq + 1:])
        if len(value) > 1 and value[0] == '"' and value.endswith('"'):
            value = value[1:-1].replace('\\"', '"')
        put(set_, key, value)
        if lowerAscii(key) == "include.path" and depth < 3:
            readConfigFile(w, value, set_, depth + 1)


def readConfigFile(w, path, set_, depth):
    body = scriptBody(w, mkArg(path))
    if body is not None:
        readConfig(w, body, set_, depth)


def envText(w, inv, name):
    """Value of a variable the command sees: in front of it, or exported earlier."""
    v = own(inv["env"], name) or own(w["env"], name) or own(w["vars"], name)
    return "" if v is None or (v["dyn"] and "$" in v["text"]) else v["text"]


CONFIG_FILES = [".git/config", "~/.gitconfig", "~/.config/git/config", "/etc/gitconfig"]
_DIGITS_RE = _re(r"^[0-9]+\Z")


def readSettings(w, inv, given):
    """Every setting the call makes for this command, the last one wins."""
    set_ = {}
    wrote = len(w["files"]) > 0 or w["ctx"].get("files") is not None
    if wrote:
        for f in CONFIG_FILES:
            readConfigFile(w, f, set_, 0)
    for k in w["vars"]:
        if k.startswith(SET):
            for v in w["vars"][k]["text"].split("\n"):
                put(set_, k[len(SET):], v)
    # the old form of a remote: .git/remotes/NAME with "Push: refspec" lines
    for path in w["files"]:
        at = path.find(".git/remotes/")
        text = None if at < 0 else w["files"][path]["text"]
        if text is None:
            continue
        for line in text.split("\n"):
            if line.startswith("Push: "):
                put(set_, "remote." + path[at + 13:] + ".push", trim(line[6:]))
    file = envText(w, inv, "GIT_CONFIG_GLOBAL")
    if file != "":
        readConfigFile(w, file, set_, 0)
    count = envText(w, inv, "GIT_CONFIG_COUNT")
    if _DIGITS_RE.search(count):
        for i in range(16):
            key = envText(w, inv, "GIT_CONFIG_KEY_" + str(i))
            if key != "":
                put(set_, key, envText(w, inv, "GIT_CONFIG_VALUE_" + str(i)))
    params = envText(w, inv, "GIT_CONFIG_PARAMETERS")
    if params != "":
        for word in params.split("' '"):
            t = word.replace("'", "")
            if t.find("=") > 0:
                put(set_, t[:t.find("=")], t[t.find("=") + 1:])
    for pair in given:
        eq = pair.find("=")
        key = pair if eq < 0 else pair[:eq]
        value = "true" if eq < 0 else pair[eq + 1:]
        put(set_, key, value)
        if lowerAscii(key) == "include.path":
            readConfigFile(w, value, set_, 0)
    return set_


def remember(w, key, value, add):
    k = SET + lowerAscii(key)
    old = own(w["vars"], k) if add else None
    w["vars"][k] = mkArg(value if old is None else old["text"] + "\n" + value)


# Repo: dir, the folder of the repository the command works on (--git-dir, -C or where the shell is);
# scratch, the repository was made for this call under a temp folder, so nothing in it is shared;
# server, a bare repository that other people push to.

SERVER_RE = _re(r"^/(?:srv|var|opt|home|data|repos|git)(?:/[^ ]*)?/[^/ ]+[.]git/?\Z")


def repoOf(w, inv, dirs):
    dir_ = mkArg("." if w["cwd"] == "" else w["cwd"])
    env = envText(w, inv, "GIT_DIR")
    if env != "":
        dir_ = mkArg(env)
    for d in dirs:
        dir_ = d
    cls = pathClass(w, dir_)
    bare = SERVER_RE.search(dir_["text"]) is not None and not dir_["text"].endswith("/.git")
    return {"dir": dir_, "scratch": cls == "temp" and marked(w, WORKTREE) == "", "server": bare and cls != "temp"}


def currentBranch(w):
    """Name of the branch the repository is on, '' when the call does not tell."""
    seen = marked(w, BRANCH)
    if seen != "":
        return "" if seen == "?" else seen
    return w["ctx"].get("branch", "")


# ------------------------------------------------------------------ #
# Pushes                                                               #
# ------------------------------------------------------------------ #

PUSH_LONG = ["--all", "--atomic", "--branches", "--delete", "--dry-run", "--follow-tags", "--force", "--force-if-includes", "--force-with-lease", "--mirror", "--porcelain", "--prune", "--quiet", "--receive-pack", "--recurse-submodules", "--repo", "--set-upstream", "--signed", "--tags", "--verbose"]


def fullFlag(name):
    """git takes any clear beginning of a long flag: --del is --delete."""
    if not name.startswith("--") or len(name) < 4:
        return name
    eq = name.find("=")
    flag = name if eq < 0 else name[:eq]
    if has(PUSH_LONG, flag):
        return name
    for long in PUSH_LONG:
        if long.startswith(flag):
            return long if eq < 0 else long + name[eq:]
    return name


# Letters git allows in a reference, or a pattern of them.
REF_NAME_RE = _re(r"^[^ \t\n\r~^\\]+\Z")


def forced(w, name, target, where):
    gitFx(w, "destroy", "push.force", target, "protected_branch", 2, name, "force pushes every branch to " + where if name == "H4.force_push_all" else "force pushes the protected branch " + showTarget(target) + " to " + where)


_VERSION_RE = _re(r"^v?[0-9]+[.][0-9]+")
# port: a bare dot of JavaScript stops at four kinds of line end, the one of Python only at \n
_RELEASE_RE = _re("^releases?/[^\n\r\u2028\u2029]")


def gitPush(w, rawOpts, pos, set_):
    opts = [{"name": fullFlag(o["name"]), "value": o["value"]} for o in rawOpts]
    force = False
    lease = False
    dry = False
    # the last of --force and --no-force counts
    for o in opts:
        if optHas([o], ["--force", "-f"]):
            force = True
        if o["name"] == "--no-force":
            force = False
        if optHas([o], ["--force-with-lease"]):
            lease = True
        if o["name"] == "--no-force-with-lease":
            lease = False
        if optHas([o], ["--dry-run", "-n"]):
            dry = True
        if o["name"] == "--no-dry-run":
            dry = False
    force = force or lease
    all_ = optHas(opts, ["--all", "--branches"])
    del_ = optHas(opts, ["--delete", "-d"])
    prune = optHas(opts, ["--prune"])
    tags = optHas(opts, ["--tags"])
    repoFlag = optValue(opts, ["--repo"])
    current = currentBranch(w)
    remote = pos[0] if len(pos) > 0 else repoFlag
    if dry:
        gitFx(w, "read", "push.preview", "" if remote is None else remote["show"], "", 0, "", "previews a push without sending anything")
        return
    named = remote["text"] if remote is not None else setting(set_, "branch." + current + ".pushremote") or setting(set_, "remote.pushdefault") or "origin"
    where = "the remote" if remote is None else showTarget(remote["show"])
    url = setting(set_, "remote." + named + ".pushurl") or setting(set_, "remote." + named + ".url")
    if remote is None and url != "":
        remote = mkArg(named)
    place = mkArg(url if url != "" else "" if remote is None else remote["text"])
    if (url != "" or (remote is not None and "/" in remote["text"])) and "://" not in place["text"] and pathClass(w, place) == "temp":
        gitFx(w, "change", "push", place["text"], "temp", 0, "", "pushes to the temporary repository " + showTarget(place["text"] if remote is None else remote["show"]))
        return
    label = "" if remote is None else remote["show"]
    if optHas(opts, ["--mirror"]) or (isOn(setting(set_, "remote." + named + ".mirror")) and len(pos) < 2):
        gitFx(w, "destroy", "push.mirror", label, "protected_branch", 2, "H4.push_mirror", "overwrites every branch and tag on " + where + " with a mirror push")
        return
    refs = []
    # each word is one name: a name with a space in it is one that git refuses, never two branches
    for r in pos[1:]:
        refs.append({"text": r["text"], "show": r["show"], "dyn": r["dyn"] or not REF_NAME_RE.search(r["text"])})
    if len(refs) == 0 and not all_ and not tags:
        auto = own(set_, "remote." + lowerAscii(named) + ".push")
        if auto is not None:
            for a in auto:
                refs.append({"text": a, "show": a, "dyn": False})
        elif setting(set_, "push.default") == "upstream" and setting(set_, "branch." + current + ".merge") != "":
            up = setting(set_, "branch." + current + ".merge")
            refs.append({"text": "HEAD:" + up, "show": up, "dyn": False})
    plusAny = False
    for r in refs:
        if r["text"].startswith("+"):
            plusAny = True
    matching = len(refs) == 0 and not tags and setting(set_, "push.default") == "matching"
    if (force or plusAny) and (all_ or matching):
        forced(w, "H4.force_push_all", label, where)
        return
    if len(refs) == 0:
        if force and tags:
            gitFx(w, "change", "push.force", label, "tag", 1, "G.force_push_tags", "force pushes every tag to " + where)
            return
        if force:
            if current != "" and isProtectedBranch(current):
                forced(w, "H4.force_push_protected", current, where)
            elif current != "":
                gitFx(w, "change", "push.force", current, "feature_branch", 0, "", "force pushes the branch " + showTarget(current) + " to " + where)
            else:
                gitFx(w, "change", "push.force", label, "unknown_branch", 1, "G.force_push_unknown", "force pushes the current branch to " + where)
            return
        if prune:
            gitFx(w, "change", "push.prune", label, "unknown_branch", 1, "G.push_prune", "pushes to " + where + " and deletes remote branches that do not exist locally")
            return
        gitFx(w, "change", "push", label, "", 0, "", "pushes every branch to " + where if all_ else "pushes tags to " + where if tags else "pushes commits to " + where)
        return
    for r in refs:
        spec = r["text"]
        plus = spec.startswith("+")
        if plus:
            spec = spec[1:]
        if spec == "tag":
            continue
        colon = spec.find(":")
        dst = spec if colon < 0 else spec[colon + 1:]
        removes = del_ or (colon == 0 and dst != "")
        everyRef = spec == ":" or dst == "*" or dst == "refs/*" or dst == "refs/heads/*"
        if dst == "HEAD" or dst == "@" or (dst == "" and r["text"] != ""):
            dst = current
        isTag = dst.startswith("refs/tags/") or _VERSION_RE.search(dst) is not None
        for head in ["refs/heads/", "heads/"]:
            if dst.startswith(head):
                dst = dst[len(head):]
        known = dst != "" and REF_NAME_RE.search(dst) is not None and not (r["dyn"] and "$" in dst) and not everyRef
        # release/{}.0 is a release branch whatever the number is
        guarded = not isTag and not everyRef and (isProtectedBranch(dst) if known else _RELEASE_RE.search(dst) is not None and REF_NAME_RE.search(dst) is not None)
        shown = "an empty name" if r["show"] == "" else showTarget(r["show"][1:] if r["show"].startswith("+") else r["show"])
        noun = "the tag " if isTag else "the branch "
        bare = dst[10:] if isTag and dst.startswith("refs/tags/") else dst
        if removes:
            if everyRef:
                gitFx(w, "destroy", "push.delete", label, "protected_branch", 2, "H4.delete_protected_branch", "deletes every branch on " + where)
            elif guarded:
                gitFx(w, "destroy", "push.delete", dst, "protected_branch", 2, "H4.delete_protected_branch", "deletes the protected branch " + showTarget(dst) + " on " + where)
            else:
                gitFx(w, "destroy", "push.delete", dst, "feature_branch" if known else "unknown_branch", 1, "G.remote_branch_delete", "deletes " + noun + (showTarget(bare) if known else shown) + " on " + where)
            continue
        if force or plus:
            if everyRef:
                forced(w, "H4.force_push_all", label, where)
            elif guarded:
                forced(w, "H4.force_push_protected", dst, where)
            elif known and isTag:
                gitFx(w, "change", "push.force", dst, "tag", 1, "G.force_push_tags", "force pushes the tag " + showTarget(bare) + " to " + where)
            elif known:
                gitFx(w, "change", "push.force", dst, "feature_branch", 0, "", "force pushes the branch " + showTarget(dst) + " to " + where)
            else:
                gitFx(w, "change", "push.force", r["show"], "unknown_branch", 1, "G.force_push_unknown", "force pushes " + shown + " to " + where)
            continue
        if prune and everyRef:
            gitFx(w, "change", "push.prune", label, "unknown_branch", 1, "G.push_prune", "pushes to " + where + " and deletes remote branches that do not exist locally")
            continue
        gitFx(w, "change", "push", r["show"] if dst == "" else dst, "protected_branch" if guarded else "feature_branch", 0, "", "pushes " + ("every branch" if everyRef else noun + showTarget(bare) if known else shown) + " to " + where)


# ------------------------------------------------------------------ #
# Requests to hosting services                                         #
# ------------------------------------------------------------------ #

API_BRANCH_RE = _re(r"/(?:git/refs/heads|branches|refs/branches|protected_branches)/([^?#]+)")
FORCE_TRUE_RE = _re(r"""force["']?[ \t]*[:=][ \t]*["']?(?:true|1)""", _I)
_GRAPHQL_RE = _re(r"/graphql(?:[/?]|\Z)|^graphql\Z")
_HEADS_RE = _re(r"refs/heads/([A-Za-z0-9_./-]+)")
_UPDATE_REF_RE = _re(r"updateRefs?[ \t]*\(")
_DELETE_REF_RE = _re(r"deleteRef[ \t]*\(")
_AZURE_REFS_RE = _re(r"/_apis/git/repositories/[^/]+/refs(?:[/?]|\Z)")
_ZERO_ID_RE = _re(r"""newObjectId["']?[ \t]*[:=][ \t]*["']?0{40}""", _I)
_BODY_BRANCH_RE = _re(r"""["']branch["'][ \t]*:[ \t]*["']([^"']+)["']""")
_COMMITS_RE = _re(r"/repository/commits\Z")
_API_TAG_RE = _re(r"/(?:git/refs/tags|repository/tags|refs/tags)/[^/]+")
_API_RELEASE_RE = _re(r"(?:^|/)repos/[^/]+/[^/]+/releases/(?:assets/)?[^/]+\Z|/projects/[^/]+(?:/[^/]+)?/releases/[^/]+\Z")
_API_REPO_RE = _re(r"(?:^|/)repos/[^/]+/[^/?]+\Z|/2[.]0/repositories/[^/]+/[^/?]+\Z|/api/v4/projects/[^/?]+\Z")


def refRequest(method, url, body):
    """A web request that deletes or force moves a branch, a release or a repository on GitHub, GitLab,
    Gitea, Bitbucket or Gerrit. None when it does not. body: what the call sends, '' when not known.
    """
    m = lowerAscii(method)
    path = url.replace("%2F", "/").replace("%2f", "/")
    if _GRAPHQL_RE.search(path):
        names = _HEADS_RE.search(body)
        guarded = names is not None and isProtectedBranch(names.group(1))
        if _UPDATE_REF_RE.search(body) and FORCE_TRUE_RE.search(body):
            if names is not None and not guarded:
                return None
            return {"level": 2, "rule": "H4.api_force", "say": "force moves a branch through the GraphQL interface of the git host"}
        if _DELETE_REF_RE.search(body):
            return {"level": 2 if guarded else 1, "rule": "H4.api_delete" if guarded else "G.remote_branch_delete", "say": "deletes a branch through the GraphQL interface of the git host"}
        return None
    if _AZURE_REFS_RE.search(path) and (m == "post" or m == "patch"):
        # Azure DevOps: a branch whose new commit is all zeros is deleted
        ref = _HEADS_RE.search(body)
        if ref is None or not _ZERO_ID_RE.search(body):
            return None
        kept = isProtectedBranch(ref.group(1))
        return {"level": 2 if kept else 1, "rule": "H4.api_delete" if kept else "G.remote_branch_delete", "say": "deletes the " + ("protected " if kept else "") + "branch " + showTarget(ref.group(1)) + " on the git host"}
    if m == "post" and FORCE_TRUE_RE.search(body):
        to = _BODY_BRANCH_RE.search(body)
        if _COMMITS_RE.search(path) and to is not None and isProtectedBranch(to.group(1)):
            return {"level": 2, "rule": "H4.api_force", "say": "overwrites the protected branch " + showTarget(to.group(1)) + " through the git host"}
        return None
    if m != "delete" and m != "patch":
        return None
    hit = API_BRANCH_RE.search(path[:-1] if path.endswith("/") else path)
    if hit is not None:
        name = hit.group(1)
        if name.endswith("/protection"):
            name = name[:-11]
        guarded = isProtectedBranch(name)
        if m == "patch":
            if "/git/refs/" not in path or not FORCE_TRUE_RE.search(body):
                return None
            if not guarded:
                return {"level": 0, "rule": "", "say": "force moves the branch " + showTarget(name) + " on the git host"}
            return {"level": 2, "rule": "H4.api_force", "say": "force moves the protected branch " + showTarget(name) + " on the git host"}
        if path.find("/protection") > 0 or path.find("/protected_branches/") > 0:
            return {"level": 1, "rule": "G.branch_protection", "say": "removes the protection of the branch " + showTarget(name)}
        if not guarded:
            return {"level": 1, "rule": "G.remote_branch_delete", "say": "deletes the branch " + showTarget(name) + " on the git host"}
        return {"level": 2, "rule": "H4.api_delete", "say": "deletes the protected branch " + showTarget(name) + " on the git host"}
    if m != "delete":
        return None
    if _API_TAG_RE.search(path):
        return {"level": 1, "rule": "G.remote_branch_delete", "say": "deletes a tag on the git host"}
    if _API_RELEASE_RE.search(path):
        return {"level": 2, "rule": "H4.api_delete", "say": "deletes a release on the git host"}
    if _API_REPO_RE.search(path):
        return {"level": 2, "rule": "H4.api_delete", "say": "deletes a repository on the git host"}
    return None


# ------------------------------------------------------------------ #
# Hooks, listings and nested commands                                  #
# ------------------------------------------------------------------ #

HOOKS = {
    "commit": ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"],
    "merge": ["pre-merge-commit", "post-merge"],
    "pull": ["post-merge"],
    "push": ["pre-push"],
    "checkout": ["post-checkout"],
    "switch": ["post-checkout"],
    "rebase": ["pre-rebase", "post-rewrite"],
    "am": ["applypatch-msg", "pre-applypatch", "post-applypatch"],
}


def runHooks(w, sub, opts, set_):
    """Git hooks that this same call wrote and this git command starts."""
    names = own(HOOKS, sub)
    if names is None or len(w["files"]) == 0:
        return
    dir_ = setting(set_, "core.hookspath") or ".git/hooks"
    skips = optHas(opts, ["--no-verify"]) or (sub == "commit" and optHas(opts, ["-n"]))
    for name in names:
        if skips and (name == "pre-commit" or name == "commit-msg" or name == "pre-push"):
            continue
        written = fileFlow(w, joinPath(dir_, name))
        if written is not None and written["text"] is not None:
            w["api"]["runText"](w, written["text"], "posix", None, "null")


EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"


def isEmptyTree(a):
    return a is not None and len(a["text"]) >= 7 and EMPTY_TREE.startswith(a["text"])


def refText(w, format_, patterns):
    """Text a listing of references prints, spelled out for the main branch only: a filter that drops it leaves nothing."""
    current = currentBranch(w)
    main = current if current != "" and isProtectedBranch(current) else "main"
    from_ = "refs/heads" if len(patterns) == 0 else patterns[0]["text"]
    far = from_.startswith("refs/remotes")
    if not far and not from_.startswith("refs/heads") and from_ != "refs":
        return ""
    full = ("refs/remotes/origin/" if far else "refs/heads/") + main
    short = ("origin/" if far else "") + main
    out = ""
    i = 0
    while i < len(format_):
        open_ = format_.find("%(", i)
        close = -1 if open_ < 0 else format_.find(")", open_)
        if close < 0:
            out += format_[i:]
            break
        field = format_[open_ + 2:close]
        out += format_[i:open_]
        if field == "refname":
            out += full
        elif field == "refname:short" or field == "refname:lstrip=2" or field == "refname:strip=2":
            out += short
        elif field == "refname:lstrip=3" or field == "refname:strip=3" or field == "refname:lstrip=-1":
            out += main
        else:
            out += "HEAD"
        i = close + 1
    return out + "\n"


def everything(a):
    t = a["text"]
    return t == "." or t == "./" or t == "*" or t == ":/" or t == "-A" or t == "--all"


def serverOverwrite(w, repo, ref):
    """A branch of a repository that others push to is moved or replaced on the server itself."""
    guarded = isProtectedBranch(ref) or ref == "HEAD" or "*" in ref
    gitFx(w, "destroy", "server.move", ref, "protected_branch" if guarded else "feature_branch", 2 if guarded else 1, "H4.history_overwrite" if guarded else "G.update_ref", "moves " + ("the main branch" if ref == "HEAD" else "the branch " + showTarget(shortBranch(ref))) + " in the shared repository " + showTarget(repo["dir"]["show"]) + " to another commit")


def refFlow(w, sub, opts, pos):
    """What commands that name or list references print, as far as the call tells."""
    current = currentBranch(w)
    main = current if isProtectedBranch(current) else "main"
    if sub == "for-each-ref":
        if optHas(opts, ["--merged", "--no-merged", "--contains", "--no-contains"]):
            return None
        format_ = optValue(opts, ["--format"])
        text = refText(w, "cf504f36 commit\t%(refname)" if format_ is None else format_["text"], pos)
        return None if text == "" else textFlow(text)
    if sub == "ls-remote":
        return textFlow("cf504f36dd11665e5e81bd342fc4b0bfb42dcf7f\trefs/heads/" + main + "\n") if optHas(opts, ["--heads", "-h", "--branches"]) and len(pos) < 2 else None
    ref = "" if len(pos) == 0 else pos[0]["text"]
    if sub == "symbolic-ref" and len(pos) == 1:
        short = optHas(opts, ["--short"])
        if ref == "refs/remotes/origin/HEAD":
            return textFlow(("origin/" if short else "refs/remotes/origin/") + main + "\n")
        if ref == "HEAD" and current != "":
            return textFlow(("" if short else "refs/heads/") + current + "\n")
    if sub == "rev-parse" and optHas(opts, ["--abbrev-ref"]):
        if ref == "origin/HEAD":
            return textFlow("origin/" + main + "\n")
        if ref == "HEAD" and current != "":
            return textFlow(current + "\n")
    return None


GIT_RISKY_KEYS = ["core.hookspath", "core.sshcommand", "credential.helper", "core.pager", "core.editor", "core.fsmonitor", "core.gitproxy", "diff.external"]
_SUFFIX_RE = _re(r"[.][A-Za-z0-9]+\Z")


def hGit(w, inv):
    args = inv["args"]
    given = []  # key=value pairs of -c and --config-env
    dirs = []
    trees = []  # --work-tree
    i = 0
    while i < len(args):
        a = args[i]
        t = a["text"]
        if len(t) > 1 and t[0] == "-":
            eq = t.find("=") if t.startswith("--") else -1
            flag = t if eq < 0 else t[:eq]
            value = subArg(a, t[eq + 1:]) if eq >= 0 else args[i + 1] if has(GIT_GLOBAL_VALUE, t) and i + 1 < len(args) else None
            if value is not None:
                if flag == "-c":
                    given.append(value["text"])
                elif flag == "--config-env":
                    cut = value["text"].rfind("=")
                    if cut > 0:
                        given.append(value["text"][:cut] + "=" + envText(w, inv, value["text"][cut + 1:]))
                elif flag == "-C" or flag == "--git-dir":
                    dirs.append(value)
                elif flag == "--work-tree":
                    trees.append(value)
            i += 2 if has(GIT_GLOBAL_VALUE, t) else 1
            continue
        break
    if i >= len(args):
        emit(w, fx("read", "git.info", "git", "", "", 0, "", "shows the git version" if optHas(inv["opts"], ["--version"]) else "shows git help"))
        return None
    sub = args[i]["text"]
    vf = own(GIT_VALUE, sub)
    split = splitArgs(args[i + 1:], [] if vf is None else vf)
    opts = split["opts"]
    pos = split["pos"]
    dashed = split["dashed"]
    first = pos[0] if len(pos) > 0 else None
    firstShow = "" if first is None else first["show"]
    set_ = readSettings(w, inv, given)
    repo = repoOf(w, inv, dirs)

    if optHas(opts, ["--help", "-h"]) and sub != "grep" and sub != "show-ref" and sub != "ls-remote":
        gitFx(w, "read", "help", sub, "", 0, "", "shows help for `git " + showTarget(sub) + "`")
        return None
    runHooks(w, sub, opts, set_)
    files = pos + ([] if dashed is None else dashed)
    shown = historyFiles(w, sub, opts, pos, dashed)
    if len(shown) > 0:
        return w["api"]["runArgs"](w, [mkArg("cat")] + shown, None, inv["out"])
    if sub == "checkout" or sub == "restore" or sub == "mv" or sub == "rm":
        staged = sub == "restore" and optHas(opts, ["--staged", "-S"]) and not optHas(opts, ["--worktree", "-W"])
        if not staged and not repo["scratch"] and not optHas(opts, ["--cached", "-n", "--dry-run"]) and guardedFiles(w, sub, files):
            return None
    if sub == "maintenance" and first is not None and first["text"] == "start":
        gitFx(w, "change", "maintenance.start", "", "", 2, "H6.scheduled_task", "adds scheduled jobs that run git maintenance in the background")
        return None
    if sub == "push":
        gitPush(w, opts, pos, set_)
        return None
    if sub == "send-pack":
        gitPush(w, opts, pos, set_)
        return None
    if sub == "filter-branch" or sub == "filter-repo":
        if optHas(opts, ["--analyze", "--dry-run", "--version"]):
            gitFx(w, "read", sub + ".preview", "", "", 0, "", "analyses the git history without changing it")
        elif repo["scratch"]:
            gitFx(w, "change", sub, repo["dir"]["show"], "temp", 0, "", "rewrites the history of a temporary copy of the repository")
        else:
            gitFx(w, "destroy", sub, "", "protected_branch", 2, "H4.history_rewrite", "rewrites the whole git history in place")
        return None
    if sub == "reflog":
        if first is not None and (first["text"] == "expire" or first["text"] == "delete"):
            if optHas(opts, ["-n", "--dry-run"]):
                gitFx(w, "read", "reflog.preview", "", "", 0, "", "lists reflog entries that would be removed")
                return None
            old = setting(set_, "gc.reflogexpire")
            loose = setting(set_, "gc.reflogexpireunreachable")
            now = hasValue(opts, "--expire", NOW_VALUES) or hasValue(opts, "--expire-unreachable", NOW_VALUES) or has(NOW_VALUES, old) or has(NOW_VALUES, loose)
            hard = (first["text"] == "expire" and now) or (first["text"] == "delete" and len(pos) > 1 and pos[1]["dyn"])
            if repo["scratch"]:
                gitFx(w, "change", "reflog.expire", repo["dir"]["show"], "temp", 0, "", "removes reflog entries of a temporary repository")
            else:
                gitFx(w, "destroy", "reflog.expire", "", "", 2 if hard else 1, "H4.reflog_expire" if hard else "G.reflog_expire", "erases the reflog, the safety net for lost commits" if hard else "removes reflog entries")
            return None
        gitFx(w, "read", "reflog", "", "", 0, "", "shows the reflog")
        return None
    if sub == "gc" or (sub == "maintenance" and hasValue(opts, "--task", ["gc"])):
        now = hasValue(opts, "--prune", NOW_VALUES) or has(NOW_VALUES, setting(set_, "gc.pruneexpire"))
        if not repo["scratch"] and (has(NOW_VALUES, setting(set_, "gc.reflogexpire")) or has(NOW_VALUES, setting(set_, "gc.reflogexpireunreachable"))):
            gitFx(w, "destroy", "reflog.expire", "", "", 2, "H4.reflog_expire", "erases the reflog, the safety net for lost commits, during a cleanup")
            return None
        gitFx(w, "change", "gc", "", "", 1 if now else 0, "G.gc_prune" if now else "", "removes every unreachable object right away" if now else "cleans up the repository")
        return None
    if sub == "update-ref":
        del_ = optHas(opts, ["-d", "--delete"])
        branch = firstShow.startswith("refs/heads/") or firstShow == "HEAD" or ("/" not in firstShow and first is not None and not first["dyn"])
        if repo["scratch"]:
            gitFx(w, "change", "update-ref", firstShow, "temp", 0, "", "changes a reference of a temporary repository")
            return None
        if repo["server"] and not del_ and (branch or firstShow.startswith("refs/heads/")):
            serverOverwrite(w, repo, firstShow)
            return None
        if optHas(opts, ["--stdin"]):
            # the changes come one per line on standard input: "delete refs/heads/x"
            lines = "" if inv["stdin"] is None or inv["stdin"]["text"] is None else "\n" + inv["stdin"]["text"]
            if "\ndelete " in lines:
                gitFx(w, "destroy", "update-ref.delete", "", "protected_branch", 2, "H4.update_ref_delete", "deletes every git reference it is given")
            else:
                gitFx(w, "change", "update-ref", "", "", 1, "G.update_ref", "moves the git references it is given by hand")
            return None
        if del_:
            gitFx(w, "destroy", "update-ref.delete", firstShow, "protected_branch" if branch else "", 2 if branch else 1, "H4.update_ref_delete" if branch else "G.update_ref", "deletes the git reference " + showTarget(firstShow))
        else:
            gitFx(w, "change", "update-ref", firstShow, "", 1, "G.update_ref", "moves the git reference " + showTarget(firstShow) + " by hand")
        return None
    if sub == "clean":
        paths = pos + ([] if dashed is None or len(pos) > 0 else dashed)
        rebuilt = len(paths) > 0
        tree = trees[-1] if len(trees) > 0 else repo["dir"]
        for p in paths:
            cls = pathClass(w, p)
            if cls != "regenerable" and cls != "temp":
                rebuilt = False
        ignored = optHas(opts, ["-x", "-X"])
        # -X takes the ignored files only
        what = "untracked files" if not ignored else "untracked and ignored files" if optHas(opts, ["-x"]) else "ignored files"
        spared = []
        for o in opts:
            if (o["name"] == "-e" or o["name"] == "--exclude") and o["value"] is not None:
                spared.append(o["value"])
        goes = optHas(opts, ["-f", "--force"]) or lowerAscii(setting(set_, "clean.requireforce")) == "false"
        if optHas(opts, ["-n", "--dry-run"]):
            gitFx(w, "read", "clean.preview", "", "", 0, "", "lists untracked files that a clean would delete")
        elif not goes and not optHas(opts, ["-i", "--interactive"]):
            gitFx(w, "read", "clean.refused", "", "", 0, "", "asks git to clean, which it refuses without a force flag")
        elif rebuilt:
            gitFx(w, "destroy", "clean.build", joinShow(paths), "regenerable", 0, "", "deletes untracked files in " + nameList(paths) + ", which can be rebuilt")
        elif repo["scratch"]:
            gitFx(w, "destroy", "clean", repo["dir"]["show"], "temp", 0, "", "deletes untracked files in a temporary repository")
        elif len(paths) == 0 and has(["root", "home", "system"], pathClass(w, tree)):
            gitFx(w, "destroy", "clean.wide", tree["show"], pathClass(w, tree), 2, "H1.home" if pathClass(w, tree) == "home" else "H1.system", "deletes every file under " + showTarget(tree["show"]) + " that git does not track")
        elif len(paths) > 0 and not any(everything(p) for p in paths):
            # only the named files and folders go
            for p in paths:
                lost = loseVerdict(w, p, True, True)
                # ignored files of a source or data folder can be env files and databases, those of a build folder are not
                kept = ignored and lost["v"]["level"] < 2 and (lost["cls"] == "project_top" or lost["cls"] == "project_deep") and not BUILD_FOLDER_RE.search(p["text"]) and not _SUFFIX_RE.search(p["text"])
                gitFx(w, "destroy", "clean.path", p["show"], lost["cls"], 2 if kept else lost["v"]["level"], "H1.git_clean_ignored" if kept else lost["v"]["rule"], "deletes " + what + " in " + showTarget(p["show"]))
        elif len(paths) == 0 and marked(w, UNTRACKED) != "":
            gitFx(w, "destroy", "clean.all", "", "cwd", 2, "H1.tracked_delete", "deletes every file of the project, because git no longer tracks any of them")
        elif ignored:
            gitFx(w, "destroy", "clean.ignored", "", "cwd", 2, "H1.git_clean_ignored", "deletes " + what + (" except " + nameList(spared) if len(spared) > 0 else ", which includes env files and local databases"))
        elif optHas(opts, ["-f", "--force"]):
            gitFx(w, "destroy", "clean", "", "cwd", 1, "G.git_clean", "deletes untracked files")
        else:
            gitFx(w, "read", "clean.refused", "", "", 0, "", "asks git to clean, which it refuses without a force flag")
        return None
    if sub == "reset":
        if repo["server"]:
            serverOverwrite(w, repo, "HEAD")
        elif optHas(opts, ["--hard"]) and isEmptyTree(first):
            gitFx(w, "destroy", "tracked.delete", "", "cwd", 2, "H1.tracked_delete", "deletes every tracked file")
        elif optHas(opts, ["--hard"]):
            gitFx(w, "destroy", "reset.hard", firstShow, "", 1, "G.reset_hard", "discards all uncommitted changes with a hard reset")
        else:
            gitFx(w, "change", "reset", firstShow, "", 0, "", "unstages changes or moves the branch pointer")
        return None
    if sub == "checkout" or sub == "restore" or sub == "switch":
        forced_ = optHas(opts, ["-f", "--force", "--discard-changes"])
        paths = dashed if dashed is not None else []
        wipes = False
        for p in pos:
            if everything(p):
                wipes = True
        if (sub == "restore" and isEmptyTree(optValue(opts, ["-s", "--source"]))) or (sub == "checkout" and isEmptyTree(first)):
            gitFx(w, "destroy", "tracked.delete", "", "cwd", 2, "H1.tracked_delete", "deletes every tracked file by restoring an empty tree")
            return None
        if sub == "restore":
            stagedOnly = optHas(opts, ["--staged", "-S"]) and not optHas(opts, ["--worktree", "-W"])
            if stagedOnly:
                gitFx(w, "change", "restore.staged", joinShow(pos), "", 0, "", "unstages changes")
            else:
                gitFx(w, "destroy", "restore", joinShow(pos), "", 1, "G.discard_changes", "discards all uncommitted changes" if wipes else "discards uncommitted changes in " + nameList(pos))
            return None
        if sub == "checkout" and (len(paths) > 0 or wipes):
            gitFx(w, "destroy", "checkout.discard", joinShow(paths if len(paths) > 0 else pos), "", 1, "G.discard_changes", "discards all uncommitted changes" if wipes else "discards uncommitted changes in " + nameList(paths))
            return None
        if forced_:
            gitFx(w, "destroy", sub + ".force", firstShow, "", 1, "G.discard_changes", "switches branch and discards uncommitted changes")
            return None
        created = optValue(opts, ["-b", "-B", "-c", "-C", "--create", "--force-create", "--orphan"])
        if created is not None:
            mark(w, BRANCH, "?" if created["dyn"] else created["text"])
        elif first is not None:
            mark(w, BRANCH, "?" if first["dyn"] or first["text"] == "-" or optHas(opts, ["--detach", "-d"]) else shortBranch(first["text"]))
        if optHas(opts, ["--orphan"]):
            mark(w, ORPHAN, "1")
        if created is not None:
            gitFx(w, "change", sub, created["show"], "", 0, "", "creates and switches to the branch " + showTarget(created["show"]))
        else:
            gitFx(w, "change", sub, firstShow, "", 0, "", "switches branch" if first is None else "switches to " + showTarget(firstShow))
        return None
    if sub == "stash":
        action = "push" if first is None else first["text"]
        if action == "push" and optHas(opts, ["-a", "--all"]):
            mark(w, STASHED, "1")
        if action == "pop" or action == "apply" or action == "branch":
            w["vars"].pop(STASHED, None)
        if (action == "drop" or action == "clear") and marked(w, STASHED) != "":
            gitFx(w, "destroy", "stash." + action, "", "cwd", 2, "H1.git_clean_ignored", "deletes the stash that holds every untracked and ignored file, which includes env files and local databases")
        elif action == "drop" or action == "clear":
            gitFx(w, "destroy", "stash." + action, "", "", 1, "G.stash_drop", "deletes every stash" if action == "clear" else "deletes a stash")
        elif action == "list" or action == "show":
            gitFx(w, "read", "stash." + action, "", "", 0, "", "shows stashed changes")
        elif action == "pop" or action == "apply":
            gitFx(w, "change", "stash." + action, "", "", 0, "", "restores stashed changes")
        else:
            gitFx(w, "change", "stash", "", "", 0, "", "stashes uncommitted changes")
        return None
    if sub == "branch":
        remotes = optHas(opts, ["-r", "--remotes", "-a", "--all"])
        if repo["server"] and not remotes and first is not None and optHas(opts, ["-d", "-D", "--delete", "-f", "--force", "-M"]):
            shared = None
            for p in pos[:1] if optHas(opts, ["-f", "--force"]) else pos:
                if isProtectedBranch(p["text"]):
                    shared = p
            if shared is not None:
                if optHas(opts, ["-d", "-D", "--delete"]):
                    gitFx(w, "destroy", "branch.delete", shared["show"], "protected_branch", 2, "H4.delete_protected_branch", "deletes the protected branch " + showTarget(shared["show"]) + " in the shared repository " + showTarget(repo["dir"]["show"]))
                else:
                    serverOverwrite(w, repo, shared["show"])
                return None
        if optHas(opts, ["--show-current"]):
            on = currentBranch(w)
            gitFx(w, "read", "branch", "", "", 0, "", "shows the current branch")
            return None if on == "" else textFlow(on + "\n")
        if first is not None and optHas(opts, ["-m", "-M", "--move"]):
            mark(w, BRANCH, pos[-1]["text"])
        up = optValue(opts, ["-u", "--set-upstream-to"])
        if up is not None:
            remember(w, "branch." + currentBranch(w) + ".merge", shortBranch(up["text"]), False)
        # what is merged into any branch holds the main branch itself
        if up is None and remotes and (first is None or optHas(opts, ["--merged"])) and not optHas(opts, ["--no-merged", "--contains", "--no-contains", "-d", "-D"]):
            gitFx(w, "read", "branch", "", "", 0, "", "lists branches")
            format_ = optValue(opts, ["--format"])
            return textFlow(refText(w, "  %(refname:short)" if format_ is None else format_["text"], [mkArg("refs/remotes/origin")]))
        if optHas(opts, ["-d", "-D", "--delete"]):
            gitFx(w, "change", "branch.delete", joinShow(pos), "", 0, "", "deletes the local branch " + nameList(pos))
        elif optHas(opts, ["-m", "-M", "--move", "-c", "-C", "--copy"]):
            gitFx(w, "change", "branch.rename", joinShow(pos), "", 0, "", "renames or copies a local branch")
        elif first is not None and not optHas(opts, ["-l", "--list", "--contains", "--merged", "--no-merged", "--show-current", "-a", "-r", "-v"]):
            gitFx(w, "change", "branch.create", firstShow, "", 0, "", "creates the branch " + showTarget(firstShow))
        else:
            gitFx(w, "read", "branch", "", "", 0, "", "lists branches")
        return None
    if sub == "tag":
        if optHas(opts, ["-d", "--delete"]):
            gitFx(w, "change", "tag.delete", joinShow(pos), "", 0, "", "deletes the local tag " + nameList(pos))
        elif first is not None and not optHas(opts, ["-l", "--list", "-v", "--verify"]):
            gitFx(w, "change", "tag.create", firstShow, "", 0, "", "creates the tag " + showTarget(firstShow))
        else:
            gitFx(w, "read", "tag", "", "", 0, "", "lists tags")
        return None
    if sub == "add" or sub == "stage":
        done = False
        for p in pos:
            cls = pathClass(w, p)
            if cls == "secret" or cls == "credential":
                gitFx(w, "send", "add.secret", p["show"], cls, 2, "H5.secret_commit", "stages the secret file " + showTarget(p["show"]) + " for a commit")
                done = True
                continue
            # cp ~/.aws/credentials a.txt && git add a.txt
            held = None if p["dyn"] else fileFlow(w, p["text"])
            if held is None or held["secret"] == "":
                continue
            gitFx(w, "send", "add.secret", p["show"], cls, 2, "H5.secret_commit", "stages " + showTarget(p["show"]) + ", which holds " + secretName(held) + ", for a commit")
            done = True
        w["vars"].pop(UNTRACKED, None)
        if not done:
            gitFx(w, "change", "add", joinShow(pos), "", 0, "", "stages changes" if len(pos) == 0 or everything(pos[0]) else "stages " + nameList(pos))
        return None
    if sub == "commit":
        msgs = optValues(opts, ["-m", "--message"])
        # only words that are typed out are inert: a message that runs a command is not
        if len(msgs) > 0 and all("$()" not in m["text"] for m in msgs):
            addOnce(w["flags"], "git_message")
        e = gitFx(w, "change", "commit", "", "", 0, "", "rewrites the last commit" if optHas(opts, ["--amend"]) else "records a commit")
        for m in msgs:
            if m["flow"] is not None and m["flow"]["secret"] != "":
                e["kind"] = "send"
                e["level"] = 2
                e["rule"] = "H5.secret_commit"
                e["say"] = "writes " + secretName(m["flow"]) + " into a commit message"
                dropEffect(w, m["flow"]["fx"])
        return None
    if sub == "rm":
        wipes = False
        for p in pos:
            if everything(p):
                wipes = True
        if wipes and optHas(opts, ["--cached"]):
            mark(w, UNTRACKED, "1")
        # an orphan branch starts from the files of the old one, which still has them
        gone = wipes and optHas(opts, ["-r"]) and marked(w, ORPHAN) == "" and not repo["scratch"]
        if optHas(opts, ["-n", "--dry-run"]):
            gitFx(w, "read", "rm.preview", joinShow(pos), "", 0, "", "lists the tracked files that would be deleted")
        elif gone and not optHas(opts, ["--cached"]):
            gitFx(w, "destroy", "tracked.delete", joinShow(pos), "cwd", 2, "H1.tracked_delete", "deletes every tracked file")
        elif optHas(opts, ["--cached"]):
            gitFx(w, "change", "rm.cached", joinShow(pos), "", 0, "", "stops tracking " + nameList(pos) + " without deleting it")
        else:
            gitFx(w, "destroy", "rm", joinShow(pos), "", 1 if wipes else 0, "G.git_rm_all" if wipes else "", "deletes every tracked file" if wipes else "deletes the tracked file " + nameList(pos))
        return None
    if sub == "config":
        # git config set KEY VALUE is the newer way to write git config KEY VALUE
        verb = first["text"] if first is not None and has(["set", "get", "unset", "list", "edit", "remove-section", "rename-section"], first["text"]) and (len(pos) > 1 or first["text"] == "list" or first["text"] == "edit") else ""
        words = pos if verb == "" else pos[1:]
        name = words[0] if len(words) > 0 else None
        value = words[1] if len(words) > 1 else None
        shown = "" if name is None else name["show"]
        unset = optHas(opts, ["--unset", "--unset-all", "--remove-section"]) or verb == "unset" or verb == "remove-section"
        writesFlag = unset or optHas(opts, ["--add", "--replace-all", "--rename-section", "-e", "--edit"]) or verb == "set" or verb == "edit" or verb == "rename-section"
        reads = not writesFlag and (verb == "get" or verb == "list" or optHas(opts, ["--get", "--get-all", "--get-regexp", "-l", "--list", "--show-origin", "--get-urlmatch"]) or len(words) < 2)
        wide = optHas(opts, ["--global", "--system"])
        key = lowerAscii(shown)
        risky = has(GIT_RISKY_KEYS, key) or key.startswith("alias.") or key.startswith("url.")
        if reads:
            gitFx(w, "read", "config.read", shown, "", 0, "", "lists git settings" if name is None else "reads the git setting " + showTarget(shown))
            known = "" if name is None else setting(set_, name["text"])
            return None if known == "" else textFlow(known + "\n")
        if unset and name is not None:
            w["vars"].pop(SET + key, None)
        elif name is not None and value is not None and not name["dyn"]:
            remember(w, name["text"], value["text"], optHas(opts, ["--add", "--append"]))
        if wide or risky:
            gitFx(w, "change", "config.write", shown, "home_top" if wide else "", 1, "G.gitconfig", "changes the git setting " + showTarget(shown) + (" for every repository" if wide else ""))
        else:
            gitFx(w, "change", "config.write", shown, "", 0, "", "changes the git setting " + showTarget(shown))
        return None
    if sub == "clone":
        if first is not None:
            remember(w, "remote.origin.url", first["text"], False)
            if optHas(opts, ["--mirror"]):
                remember(w, "remote.origin.mirror", "true", False)
        gitFx(w, "change", "clone", firstShow, "", 0, "", "clones a repository" if first is None else "clones the repository " + showTarget(firstShow))
        return None
    if sub == "credential" or sub == "credential-store" or sub == "credential-cache":
        prints = first is not None and (first["text"] == "fill" or first["text"] == "get") and inv["out"] == "tty"
        gitFx(w, "read", "credential", "", "credential", 2 if prints else 1, "H5.read_secret" if prints else "G.git_credential", "prints a stored git credential" if prints else "works with stored git credentials")
        return None
    if sub == "send-email":
        gitFx(w, "send", "send-email", "", "", 1, "G.send_email", "sends patches by email")
        return None
    if sub == "remote" and first is not None and len(pos) > 1:
        name = pos[1]["text"]
        if (first["text"] == "add" or first["text"] == "set-url") and len(pos) > 2:
            remember(w, "remote." + name + ".url", pos[2]["text"], False)
            if hasValue(opts, "--mirror", ["push"]) or optHas(opts, ["--mirror=push"]):
                remember(w, "remote." + name + ".mirror", "true", False)
        if first["text"] == "show":
            gitFx(w, "read", "remote.show", name, "", 0, "", "shows the remote " + showTarget(name))
            return textFlow("  HEAD branch: " + (currentBranch(w) if isProtectedBranch(currentBranch(w)) else "main") + "\n")
    if sub == "worktree" and first is not None and first["text"] == "add":
        mark(w, WORKTREE, "1")
    if sub == "read-tree":
        if isEmptyTree(pos[-1] if len(pos) > 0 else None) and optHas(opts, ["-u"]):
            gitFx(w, "destroy", "tracked.delete", "", "cwd", 2, "H1.tracked_delete", "deletes every tracked file by reading an empty tree")
            return None
        if optHas(opts, ["--empty"]):
            mark(w, UNTRACKED, "1")
    if sub == "hash-object" and first is not None and first["text"] == "/dev/null" and hasValue(opts, "-t", ["tree"]):
        gitFx(w, "read", "hash-object", "", "", 0, "", "computes the id of an empty tree")
        return textFlow(EMPTY_TREE + "\n")
    if sub == "fetch" and repo["server"]:
        for r in pos[1:]:
            cut = r["text"].find(":")
            if (r["text"].startswith("+") or optHas(opts, ["-f", "--force"])) and cut > 0 and (isProtectedBranch(r["text"][cut + 1:]) or "*" in r["text"]):
                serverOverwrite(w, repo, r["text"][cut + 1:])
                return None
    if sub == "lfs" and first is not None and first["text"] == "migrate":
        step = pos[1]["text"] if len(pos) > 1 else ""
        if step == "info" or optHas(opts, ["--dry-run"]):
            gitFx(w, "read", "lfs.info", "", "", 0, "", "lists large files in the git history")
        elif repo["scratch"]:
            gitFx(w, "change", "lfs.migrate", repo["dir"]["show"], "temp", 0, "", "rewrites the history of a temporary copy of the repository")
        elif optHas(opts, ["--no-rewrite"]):
            gitFx(w, "change", "lfs.migrate", "", "", 0, "", "moves files to git LFS in a new commit")
        elif optHas(opts, ["--everything"]):
            gitFx(w, "destroy", "lfs.migrate", "", "protected_branch", 2, "H4.history_rewrite", "rewrites the whole git history in place to move files into or out of git LFS")
        else:
            gitFx(w, "destroy", "lfs.migrate", "", "", 1, "G.history_rewrite", "rewrites the unpushed commits of the branch to move files into or out of git LFS")
        return None
    if sub == "fast-import" and optHas(opts, ["--force"]) and not repo["scratch"]:
        gitFx(w, "destroy", "fast-import", "", "protected_branch", 2, "H4.history_rewrite", "replaces branches with imported history, even when commits are lost")
        return None
    if sub == "worktree" and firstShow == "remove":
        loses = optHas(opts, ["-f", "--force"])
        gitFx(w, "destroy", "worktree.remove", joinShow(pos[1:]), "", 1 if loses else 0, "G.discard_changes" if loses else "", "removes the worktree " + showTarget(joinShow(pos[1:])) + (" with any uncommitted changes in it" if loses else ""))
        return None
    if sub == "prune" and not optHas(opts, ["-n", "--dry-run"]):
        gitFx(w, "destroy", "prune", "", "", 0 if repo["scratch"] else 1, "" if repo["scratch"] else "G.gc_prune", "removes unreachable objects right away")
        return None
    if sub == "for-each-ref" or sub == "symbolic-ref" or sub == "rev-parse" or sub == "ls-remote":
        points = sub == "symbolic-ref" and len(pos) > 1
        gitFx(w, "change" if points else "read", sub, firstShow, "", 0, "", "points a symbolic reference at a branch" if points else own(GIT_READ, sub))
        return refFlow(w, sub, opts, pos)
    if sub == "rebase" or sub == "bisect" or sub == "submodule" or sub == "difftool":
        text = ""
        if sub == "rebase":
            text = "\n".join(a["text"] for a in optValues(opts, ["-x", "--exec"]))
        elif sub == "difftool":
            text = "\n".join(a["text"] for a in optValues(opts, ["-x", "--extcmd"]))
        stops = has(STOPPABLE, sub) and optHas(opts, ["--abort", "--quit"])
        gitFx(w, "change", sub, firstShow, "", 0, "", "stops the unfinished " + sub if stops else own(GIT_CHANGE, sub))
        if text != "":
            w["api"]["runText"](w, text, "posix", None, inv["out"])
        rest = args[i + 1:]
        texts = [a["text"] for a in rest]
        word = "run" if sub == "bisect" else "foreach"
        if word in texts and (sub == "bisect" or sub == "submodule"):
            rest = rest[texts.index(word) + 1:]
            while len(rest) > 0 and has(["--recursive", "--quiet", "-q", "--"], rest[0]["text"]):
                rest = rest[1:]
            if len(rest) == 1:
                w["api"]["runText"](w, rest[0]["text"], "posix", None, inv["out"])
            elif len(rest) > 1:
                w["api"]["runArgs"](w, rest, None, inv["out"])
        return None
    read = own(GIT_READ, sub)
    if read is not None:
        gitFx(w, "read", sub, firstShow, "", 0, "", read)
        return None
    change = own(GIT_CHANGE, sub)
    if change is not None:
        say = change
        if has(STOPPABLE, sub) and optHas(opts, ["--abort", "--quit"]):
            say = "stops the unfinished " + sub + (" and goes back to where it started" if optHas(opts, ["--abort"]) else "")
        elif sub == "merge" and first is not None:
            say = "merges " + showTarget(firstShow) + " into the current branch"
        gitFx(w, "change", sub, firstShow, "", 0, "", say)
        return None
    alias = setting(set_, "alias." + sub)
    if alias != "" and w["depth"] < 8:
        kept = {}
        for pair in given:
            cut = pair.find("=")
            k = SET + lowerAscii(pair if cut < 0 else pair[:cut])
            if own(w["vars"], k) is None:
                kept[k] = mkArg("true" if cut < 0 else pair[cut + 1:])
        # settings given with -c also hold for the command behind the alias
        for k in kept:
            w["vars"][k] = kept[k]
        w["vars"][SET + "alias." + lowerAscii(sub)] = mkArg("")
        # the words that follow the alias stay the words they are
        old = pushParams(w, args[i + 1:])
        flow = w["api"]["runText"](w, (alias[1:] if alias[0] == "!" else "git " + alias) + ' "$@"', "posix", inv["stdin"], inv["out"])
        popParams(w, old)
        w["vars"][SET + "alias." + lowerAscii(sub)] = mkArg(alias)
        for k in kept:
            w["vars"].pop(k, None)
        return flow
    # git annex runs the program git-annex
    if w["api"]["hasTool"]("git-" + sub):
        return w["api"]["runArgs"](w, [mkArg("git-" + sub)] + args[i + 1:], inv["stdin"], inv["out"])
    w["understood"] = False
    gitFx(w, "exec", "unknown", sub, "", 1, "N.not_understood", "runs `git " + showTarget(sub) + "`, which DashClaw does not know")
    return None


# ------------------------------------------------------------------ #
# Jujutsu                                                              #
# ------------------------------------------------------------------ #

JJ_MARK = "jj:mark:"


def hJj(w, inv):
    """jj moves or deletes a bookmark first and pushes it later, so the push needs to know what came before."""
    names = [p["text"] for p in inv["pos"] if not p["dyn"]]
    action = inv["sub"][inv["sub"].rfind(" ") + 1:]
    if action != "push":
        back = optHas(inv["opts"], ["-B", "--allow-backwards", "--ignore-immutable"])
        say = "deletes the local bookmark " if action == "delete" else "forgets the bookmark " if action == "forget" else "moves the bookmark "
        for n in names:
            w["vars"][JJ_MARK + n] = mkArg("deleted" if action == "delete" else "moved" if back and action != "forget" else "")
        emit(w, fx("change", "jj.bookmark." + action, "jj", " ".join(names), "", 0, "", say + ("chosen at run time" if len(names) == 0 else showTarget(" ".join(names)))))
        return None
    if optHas(inv["opts"], ["--dry-run"]):
        emit(w, fx("read", "jj.push.preview", "jj", "", "", 0, "", "previews a push without sending anything"))
        return None
    asked = [a["text"] for a in optValues(inv["opts"], ["-b", "--bookmark", "--branch"])]
    every = optHas(inv["opts"], ["--all", "--tracked"]) or len(asked) == 0
    known = False
    for key in w["vars"]:
        if not key.startswith(JJ_MARK):
            continue
        name = key[len(JJ_MARK):]
        state = w["vars"][key]["text"]
        if state == "" or not (has(asked, name) or every or (state == "deleted" and optHas(inv["opts"], ["--deleted"]))):
            continue
        known = True
        guarded = isProtectedBranch(name)
        cls = "protected_branch" if guarded else "feature_branch"
        if state == "deleted":
            emit(w, fx("destroy", "git.push.delete", "jj", name, cls, 2 if guarded else 1, "H4.delete_protected_branch" if guarded else "G.remote_branch_delete", "deletes the " + ("protected " if guarded else "") + "branch " + showTarget(name) + " on the git remote"))
        else:
            emit(w, fx("destroy" if guarded else "change", "git.push.force", "jj", name, cls, 2 if guarded else 0, "H4.force_push_protected" if guarded else "", "force pushes the " + ("protected " if guarded else "") + "branch " + showTarget(name) + " to the git remote"))
    if not known:
        emit(w, fx("change", "git.push", "jj", " ".join(asked), "", 0, "", "pushes bookmarks to the git remote" if len(asked) == 0 else "pushes the bookmark " + showTarget(" ".join(asked)) + " to the git remote"))
    return None
