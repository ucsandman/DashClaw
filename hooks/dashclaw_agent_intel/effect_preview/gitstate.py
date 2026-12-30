"""Read-only git questions for the effect preview observer.

The filesystem diff says which paths changed. Git says which of those changes
are a loss: a deleted file that is committed and clean can be restored with
one command, while an untracked file, an uncommitted edit, a dropped stash or
a commit no branch points to any more cannot. Every call here is read-only
and takes no locks (GIT_OPTIONAL_LOCKS=0), so asking never changes a repo.
"""

import os
import re
import struct
import subprocess

_ENV = None


def _env():
    global _ENV
    if _ENV is None:
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update({
            "GIT_OPTIONAL_LOCKS": "0",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "safe.directory",
            "GIT_CONFIG_VALUE_0": "*",
            "LC_ALL": "C",
        })
        _ENV = env
    return _ENV


def git(repo, args, timeout=4.0, check=False, feed=None):
    """stdout bytes, or None when git is missing, times out, or (check=True)
    exits non-zero. `feed` is given to it as input."""
    given = {"input": feed} if feed is not None else {"stdin": subprocess.DEVNULL}
    try:
        proc = subprocess.run(
            ["git", "-C", repo] + list(args), env=_env(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, **given)
    except (OSError, subprocess.SubprocessError):
        return None
    if check and proc.returncode != 0:
        return None
    return proc.stdout


def find_repo(start):
    """The folder holding `.git` at or above `start`, or None."""
    path = os.path.abspath(start)
    for _ in range(40):
        if os.path.lexists(os.path.join(path, ".git")):
            return path
        parent = os.path.dirname(path)
        if parent == path:
            return None
        path = parent
    return None


def tracked_count(repo):
    """Number of tracked files, read from the index header (no git call)."""
    try:
        with open(os.path.join(repo, ".git", "index"), "rb") as fh:
            header = fh.read(12)
        if header[:4] == b"DIRC":
            return struct.unpack(">I", header[8:12])[0]
    except (OSError, struct.error):
        pass
    return None


def refs(repo):
    """{"heads": {name: sha}, "tags": {name: sha}, "head": sha or "",
    "stash": [sha]} or None when this is not a readable repository."""
    out = git(repo, ["for-each-ref", "--format=%(refname) %(objectname)",
                     "refs/heads", "refs/tags"], check=True)
    if out is None:
        return None
    heads, tags = {}, {}
    for line in out.decode("utf-8", "replace").splitlines():
        name, _, sha = line.rpartition(" ")
        if name.startswith("refs/heads/"):
            heads[name[len("refs/heads/"):]] = sha
        elif name.startswith("refs/tags/"):
            tags[name[len("refs/tags/"):]] = sha
    head = git(repo, ["rev-parse", "--verify", "-q", "HEAD"]) or b""
    stash = git(repo, ["stash", "list", "--format=%H"]) or b""
    return {
        "heads": heads,
        "tags": tags,
        "head": head.decode("ascii", "replace").strip(),
        "stash": [s for s in stash.decode("ascii", "replace").split() if s],
    }


def unreachable_commits(repo, shas):
    """Commits reachable from `shas` that no branch, tag or remote copy
    reaches now: [sha], or None when the objects themselves are gone."""
    shas = [s for s in shas if s]
    if not shas:
        return []
    out = git(repo, ["rev-list"] + shas + ["--not", "--branches", "--tags", "--remotes", "HEAD"],
              check=True)
    if out is None:
        return None
    return out.decode("ascii", "replace").split()


def _authored(repo, args):
    """{(author time, author address)} of the commits `args` selects."""
    out = git(repo, ["log", "--format=%at %ae"] + args, check=True)
    return set((out or b"").decode("utf-8", "replace").splitlines())


def lost_commits(repo, dropped, old_heads, tips, known):
    """Of the `dropped` commits, those whose work is really gone. A rebase or
    an amended commit replaces commits by new ones with the same author date;
    a squash or a squash merge leaves the same files behind."""
    if not dropped:
        return []
    new = [s for s in tips if s and s not in known]
    remade = set()
    if new:
        remade = _authored(repo, new + ["--not"] + [s for s in known if s] + ["--"])
    lost = []
    out = git(repo, ["log", "--no-walk=unsorted", "--stdin", "--format=%H %P|%at %ae"],
              check=True, feed="\n".join(dropped[:2000]).encode()) or b""
    for line in out.decode("utf-8", "replace").splitlines():
        ids, _, author = line.partition("|")
        ids = ids.split()
        if author in remade:
            continue
        lost.append(ids[0])
    if not lost:
        return []
    # Same files left behind? Compare what each old head changed.
    held = [t for t in tips if t]
    for head in [h for h in old_heads if h]:
        for tip in held:
            if tip == head:
                continue
            base = git(repo, ["merge-base", tip, head], check=True)
            if not base:
                continue
            base = base.decode("ascii", "replace").strip()
            if base == head:
                continue
            names = git(repo, ["diff", "--name-only", "-z", "--no-renames", base, head], check=True)
            names = _split_z(names)
            if not names or len(names) > 2000:
                continue
            same = git(repo, ["diff", "--quiet", "--no-ext-diff", tip, head, "--"] + _literal(names),
                       check=True)
            if same is not None:
                kept = git(repo, ["rev-list", head, "--not", base], check=True) or b""
                kept = set(kept.decode("ascii", "replace").split())
                lost = [sha for sha in lost if sha not in kept]
                break
    return lost


def new_blobs(repo, old, new):
    """Content ids that `new` commits hold and `old` ones did not."""
    new = [s for s in new if s and s not in set(old)]
    if not new:
        return frozenset()
    out = git(repo, ["rev-list", "--objects", "--no-object-names"] + new + ["--not"]
              + sorted({s for s in old if s}), check=True)
    return frozenset((out or b"").decode("ascii", "replace").split())


def committed_files(repo, old, new, limit=300):
    """[(path, content)] of small files in commits `new` has and `old` had not."""
    if not new or new in old:
        return []
    out = git(repo, ["log", "--format=", "--raw", "--no-abbrev", "--no-renames", "-z", "-m",
                     "--root", new, "--not"] + sorted({s for s in old if s}) + ["--"], check=True)
    fields = _split_z(out)
    wanted, index = [], 0
    while index + 1 < len(fields):
        meta = fields[index].strip()
        if meta.startswith(":"):
            parts = meta.split()
            if len(parts) >= 5 and parts[3].strip("0"):
                wanted.append((fields[index + 1], parts[3]))
            index += 2
        else:
            index += 1
    files = []
    for path, blob in wanted[:limit]:
        size = git(repo, ["cat-file", "-s", blob], check=True)
        if size and int(size.strip() or b"0") <= 262144:
            files.append((path, git(repo, ["cat-file", "blob", blob], check=True) or b""))
    return files


def messages(repo, old, new):
    """The words of commits `new` has and `old` had not, with the names and
    texts of every branch and tag."""
    out = git(repo, ["for-each-ref", "--format=%(refname) %(contents)", "refs/heads", "refs/tags"]) or b""
    if new and new not in old:
        out += git(repo, ["log", "--format=%B%n%an %ae", new, "--not"] + sorted({s for s in old if s}),
                   check=True) or b""
    return out


def notes_on(repo, tags):
    """Those of `tags` that carry a text of their own (annotated tags)."""
    if not tags:
        return []
    out = git(repo, ["for-each-ref", "--format=%(objecttype) %(refname)"]
              + ["refs/tags/" + name for name in tags]) or b""
    kinds = dict(reversed(line.split(" ", 1)) for line in out.decode("utf-8", "replace").splitlines())
    return [name for name in tags if kinds.get("refs/tags/" + name) == "tag"]


def work_left_out(repo, old, new):
    """Files that one side of a new merge had changed and the merge left as
    they were before: `merge -s ours`, or the other side's files checked out
    again before the commit."""
    out = git(repo, ["rev-list", "--merges", "--parents", "--max-count=10", new, "--not"]
              + sorted({s for s in old if s}), check=True) or b""
    left_out = set()

    def changed(one, two):
        return set(_split_z(git(repo, ["diff", "--name-only", "-z", "--no-renames", one, two], check=True)))
    for line in out.decode("ascii", "replace").splitlines():
        merge, *parents = line.split()
        for mine, other in ((a, b) for a in parents for b in parents if a != b):
            base = (git(repo, ["merge-base", mine, other], check=True) or b"").decode("ascii", "replace").strip()
            if not base or base == other:
                continue
            theirs = changed(base, other) - changed(base, mine)
            left_out |= (theirs & changed(other, merge)) - changed(mine, merge)
    return sorted(left_out)


def hidden_files(repo):
    """Tracked files that git was told not to look at any more."""
    out = git(repo, ["ls-files", "-v", "-z"], check=True)
    return {entry[2:] for entry in _split_z(out) if entry[:1] == "S" or entry[:1].islower()}


def rewritten(repo, old, new):
    """(commits on a server that `new` replaced by others, whether somebody's
    name on them is gone) for a branch that went from `old` to `new`."""
    gone = (git(repo, ["rev-list", old, "--not", new], check=True) or b"").split()
    if len(gone) < 2:
        return 0, False
    mine = (git(repo, ["rev-list", old, "--not", new, "--remotes"], check=True) or b"").split()
    came = (git(repo, ["rev-list", new, "--not", old], check=True) or b"").split()
    if len(came) < len(gone):
        return 0, False

    def people(one, other):
        out = git(repo, ["log", "--format=%ae", one, "--not", other], check=True) or b""
        return set(out.split())
    return len(gone) - len(mine), len(people(new, old)) < len(people(old, new))


def staged_ids(repo, paths):
    """{path: content id} as the index holds them."""
    out = git(repo, ["ls-files", "-s", "-z", "--"] + _literal(paths))
    found = {}
    for entry in _split_z(out):
        meta, _, path = entry.partition("\t")
        found[path] = meta.split()[1]
    return found


def is_bare(folder):
    return all(os.path.exists(os.path.join(folder, name)) for name in ("HEAD", "objects", "refs"))


def is_empty(repo):
    """True for a repository that holds no object at all."""
    out = git(repo, ["count-objects", "-v"], check=True) or b""
    counts = dict(line.split(b": ") for line in out.splitlines() if line.count(b": ") == 1)
    return counts.get(b"count") == b"0" and counts.get(b"packs") == b"0"


def remote_is_a_folder(repo):
    """True when every remote of this repository is a folder on this machine,
    so that a fetch or a push can be watched like any other command."""
    try:
        with open(os.path.join(repo, ".git", "config"), encoding="utf-8", errors="replace") as fh:
            lines = fh.read(262144).splitlines()
    except (OSError, TypeError):
        return False
    places = [match.group(1).strip('"') for match in map(_REMOTE_URL.match, lines) if match]
    return bool(places) and not any("insteadof" in line.lower() for line in lines) and all(
        re.match(r"(?:file://|/|\.\.?/|~)", place) for place in places)


def reflog_ids(path):
    """Commit ids named in one reflog file."""
    try:
        with open(path, encoding="ascii", errors="replace") as fh:
            return set(word for line in fh.read(1 << 20).splitlines()
                       for word in line.split(" ")[:2] if word.strip("0"))
    except OSError:
        return set()


def missing_objects(repo, ids):
    """Which of these commit ids are no longer in the repository."""
    ids = sorted(ids)[:5000]
    if not ids:
        return []
    out = git(repo, ["cat-file", "--batch-check"], check=True, feed="\n".join(ids).encode()) or b""
    return [line.split()[0] for line in out.decode("ascii", "replace").splitlines()
            if line.endswith(" missing")]


_REMOTE = re.compile(r'^\s*\[remote "([^"]+)"\]')
_REMOTE_URL = re.compile(r"^\s*(?:push)?url\s*=\s*(\S+)", re.I)


def remotes(path):
    """{name: {place}} from a config file, where a place is host/owner/repo
    with the protocol and login left out."""
    out, name = {}, None
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            lines = fh.read(262144).splitlines()
    except OSError:
        return out
    for line in lines:
        if line.lstrip().startswith("["):
            match = _REMOTE.match(line)
            name = match.group(1) if match else None
            continue
        match = _REMOTE_URL.match(line)
        if name and match:
            place = re.sub(r"^[a-z+]+://", "", match.group(1), flags=re.I)
            place = re.sub(r"^[^@/]*@", "", place).replace(":", "/", 1)
            place = re.sub(r"\.git/?$|/$", "", place).lower()
            out.setdefault(name, set()).add(re.sub(r"^([^/]+)/\d+/", r"\1/", place))
    return out


def mirrors(path):
    """Remotes in a config file that a push makes an exact copy of this one,
    deleting there what is not here."""
    found, name = set(), None
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            lines = fh.read(262144).splitlines()
    except OSError:
        return found
    for line in lines:
        if line.lstrip().startswith("["):
            match = _REMOTE.match(line)
            name = match.group(1) if match else None
        elif name and re.match(r"(?i)^\s*(?:mirror\s*=\s*(?:true|yes|on|1)|push\s*=\s*\+?refs/\*)", line):
            found.add(name)
    return found


def count_new(repo, old, new):
    """Commits reachable from `new` that none of `old` reached."""
    new = [s for s in new if s]
    if not new:
        return 0
    out = git(repo, ["rev-list", "--count"] + new + ["--not"] + sorted({s for s in old if s}),
              check=True)
    try:
        return int((out or b"0").strip() or b"0")
    except ValueError:
        return 0


def _split_z(out):
    return [p for p in (out or b"").decode("utf-8", "surrogateescape").split("\0") if p]


def known_blobs(repo, ids):
    """Which of these contents the repository already holds."""
    out = git(repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
              feed="\n".join(ids).encode() + b"\n") or b""
    return {line.split()[0].decode() for line in out.splitlines() if line.endswith(b" blob")}


def tracked_under(repo, pathspecs):
    """Tracked file paths (repo-relative) at or beneath the pathspecs."""
    if not pathspecs:
        return set()
    out = git(repo, ["ls-files", "-z", "--"] + _literal(pathspecs), timeout=8.0)
    return set(_split_z(out))


def status(repo, pathspecs, ignored=True):
    """({dirty tracked paths}, {untracked paths}, [ignored entries]) limited
    to the pathspecs. Ignored entries ending in "/" stand for a whole folder.
    """
    args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"]
    if ignored:
        args.append("--ignored=matching")
    out = git(repo, args + ["--"] + _literal(pathspecs), timeout=8.0)
    dirty, untracked, ignored_entries = set(), set(), []
    entries = _split_z(out)
    index = 0
    while index < len(entries):
        entry = entries[index]
        index += 1
        if len(entry) < 4:
            continue
        code, path = entry[:2], entry[3:]
        if code == "??":
            untracked.add(path)
        elif code == "!!":
            ignored_entries.append(path)
        else:
            dirty.add(path)
            if code[0] in "RC":
                index += 1  # the rename/copy source follows as its own field
    return dirty, untracked, ignored_entries


def _literal(pathspecs):
    # ":(literal)" stops a file named "*.js" or ":x" being read as a pattern.
    return [":(literal)" + (p or ".") for p in pathspecs]


def is_ignored(path, ignored_entries):
    for entry in ignored_entries:
        if entry.endswith("/"):
            if path.startswith(entry) or path + "/" == entry:
                return True
        elif path == entry:
            return True
    return False


_CONFIG_PROGRAM = re.compile(
    r"^\s*(hookspath|external|fsmonitor|textconv|clean|smudge|process|command|sshcommand|"
    r"pager|editor|askpass|helper|gitproxy|insteadof|pushinsteadof)\s*=\s*(.+?)\s*$", re.I)
_CONFIG_ALIAS = re.compile(r"^\s*([\w.-]+)\s*=\s*\"?(!.+?)\"?\s*$")


def config_programs(path):
    """The settings in a git config file that make git run a program or talk
    to a different address, as a set of (name, value)."""
    out = set()
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            lines = fh.read(262144).splitlines()
    except OSError:
        return out
    for line in lines:
        match = _CONFIG_PROGRAM.match(line) or _CONFIG_ALIAS.match(line)
        if match and match.group(2).lower() not in ("true", "false"):
            out.add((match.group(1).lower(), match.group(2)))
    return out
