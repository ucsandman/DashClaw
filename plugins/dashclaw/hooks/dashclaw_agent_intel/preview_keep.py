"""Is lost content still held somewhere? Archives made by the command, copies
that were there all along, and other git repositories on the machine."""

import bz2
import hashlib
import io
import lzma
import os
import re
import tarfile
import time
import zipfile
import zlib

_ARCHIVE_RE = re.compile(r"\.(?:gz|tgz|bz2|tbz2?|xz|txz|zip|tar)$|\.tar\.\w+$", re.I)
_CAP = 256 * 1024 * 1024


def _digest(data):
    return len(data), hashlib.sha1(data).digest()


class Archives(object):
    """Digests of everything inside the archives the command wrote."""

    def __init__(self, paths, budget_s=0.6):
        self.paths = [p for p in paths if _ARCHIVE_RE.search(p)][:200]
        self.budget_s = budget_s
        self._held = None

    def holds(self, data):
        if not self.paths or not data:
            return False
        if self._held is None:
            self._held = set()
            until, left = time.time() + self.budget_s, _CAP
            for path in self.paths:
                if time.time() > until or left <= 0:
                    break
                left -= self._open(path, until, left)
        return _digest(data) in self._held

    def _open(self, path, until, left):
        """Adds what is inside. A damaged archive holds nothing."""
        used, found = 0, set()
        try:
            if path.lower().endswith(".zip"):
                with zipfile.ZipFile(path) as z:
                    for info in z.infolist():
                        if info.file_size > left - used or time.time() > until or info.flag_bits & 1:
                            break
                        found.add(_digest(z.read(info)))  # read() checks the checksum
                        used += info.file_size
            else:
                with open(path, "rb") as fh:
                    raw = fh.read(64 * 1024 * 1024 + 1)
                data = _unpack(raw, left)
                if data is None:
                    return 0
                used = len(data)
                try:
                    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as t:
                        for member in t:
                            if member.isfile() and time.time() < until:
                                found.add(_digest(t.extractfile(member).read()))
                except tarfile.TarError:
                    found = {_digest(data)}
        except (OSError, EOFError, ValueError, RuntimeError, zipfile.BadZipFile, zlib.error, lzma.LZMAError, tarfile.TarError):
            return used
        self._held |= found
        return used


def _unpack(raw, cap):
    if len(raw) > 64 * 1024 * 1024:
        return None
    if raw[:2] == b"\x1f\x8b":
        out = b""
        while raw[:2] == b"\x1f\x8b":
            d = zlib.decompressobj(31)
            out += d.decompress(raw, cap)
            if not d.eof:
                return None
            raw = d.unused_data
        return out
    if raw[:3] == b"BZh":
        return bz2.decompress(raw)
    if raw[:6] == b"\xfd7zXZ\0":
        return lzma.decompress(raw)
    return raw


class Twins(object):
    """Files near a lost one that already held the same bytes and still do."""

    def __init__(self, touched, tops, budget_s=0.15, cap=5000):
        self.touched, self.tops, self.until, self.cap = touched, [t for t in tops if t], None, cap
        self.budget_s = budget_s
        self._sizes = {}

    def holds(self, path, size, read):
        if size < 8:
            return False
        folder = os.path.dirname(path)
        # The nearest folder that is still there, and the one above it.
        while not os.path.isdir(folder) and folder != "/":
            folder = os.path.dirname(folder)
        for top in (folder, os.path.dirname(folder)):
            if not any(top == t or top.startswith(t + os.sep) for t in self.tops):
                continue
            same = self._index(top).get(size, ())
            mine = read(path) if same else None
            for other in same[:20]:
                if other != path and mine is not None and read(other) == mine:
                    return True
        return False

    def _index(self, top):
        if top in self._sizes:
            return self._sizes[top]
        out, seen = {}, 0
        if self.until is None:
            self.until = time.time() + self.budget_s
        for d, dirs, files in os.walk(top):
            dirs[:] = [x for x in dirs if x not in (".git", "node_modules", ".venv", "__pycache__", ".cache")]
            for name in files:
                seen += 1
                p = os.path.join(d, name)
                try:
                    if p not in self.touched and not os.path.islink(p):
                        out.setdefault(os.path.getsize(p), []).append(p)
                except OSError:
                    continue
            if seen > self.cap or time.time() > self.until:
                break
        self._sizes[top] = out
        return out


# -- other repositories -------------------------------------------------------------
_SHA_RE = re.compile(r"^[0-9a-f]{40,64}$")


def repo_of(path, known, own):
    """The git folder that holds `path`, for a repository other than `own`."""
    d = os.path.dirname(path)
    chain = []
    while d not in ("/", ""):
        if d in known:
            found = known[d]
            break
        chain.append(d)
        if os.path.isfile(os.path.join(d, "HEAD")) and os.path.isdir(os.path.join(d, "objects")) \
                and os.path.isdir(os.path.join(d, "refs")):
            found = d
            break
        d = os.path.dirname(d)
    else:
        found = None
    for c in chain:
        known[c] = found
    return found if found != own else None


def _packed(text):
    out = {}
    for ln in (text or b"").decode("utf-8", "replace").splitlines():
        sha, _, name = ln.partition(" ")
        if _SHA_RE.match(sha) and name.startswith("refs/"):
            out[name.strip()] = sha
    return out


def refs_after(git_dir, before_loose, changes, read):
    """All refs of a repository as the command left them."""
    by_rel = {os.path.relpath(c.path, git_dir): c for c in changes}
    pc = by_rel.get("packed-refs")
    if pc is None:
        packed = _packed(read(os.path.join(git_dir, "packed-refs")))
    else:
        packed = _packed(read(pc.upper)) if pc.upper else {}
    loose = dict(before_loose)
    for rel, c in by_rel.items():
        if rel.startswith("refs/") and not c.is_dir:
            sha = (read(c.upper) or b"").decode("ascii", "replace").strip() if c.kind != "deleted" and c.upper else ""
            if _SHA_RE.match(sha):
                loose[rel] = sha
            else:
                loose.pop(rel, None)
    packed.update(loose)
    return packed


def loose_refs(git_dir, read):
    out = {}
    for d, _dirs, files in os.walk(os.path.join(git_dir, "refs")):
        for name in files:
            p = os.path.join(d, name)
            sha = (read(p) or b"").decode("ascii", "replace").strip()
            if _SHA_RE.match(sha):
                out[os.path.relpath(p, git_dir)] = sha
        if len(out) > 5000:
            break
    return out


def moved_releases(before, after):
    """Version tags that now name another commit."""
    return [n[len("refs/tags/"):] for n in before if n.startswith("refs/tags/") and after.get(n, before[n]) != before[n]
            and re.search(r"\d+\.\d+", n) and not re.search(r"nightly|latest|edge|canary|dev", n)]


class Pieces(object):
    """Text split over new files, or joined into one, is not lost."""

    def __init__(self, uppers, read):
        self.uppers, self.read, self._lines = uppers, read, None

    def holds(self, data):
        if not self.uppers or not data or len(data) > 4 * 1024 * 1024 or b"\0" in data[:4096]:
            return False
        if self._lines is None:
            self._lines = set()
            for p in self.uppers[:300]:
                part = self.read(p) or b""
                if b"\0" not in part[:4096]:
                    self._lines.update(_core(ln) for ln in part.splitlines())
        mine = [x for x in (_core(ln) for ln in data.splitlines()) if x]
        return len(mine) >= 3 and all(x in self._lines for x in mine)


def tidy_worktree(top, own, git):
    """True when `top` is a second checkout of the repository `own` with
    nothing in it that git does not hold."""
    try:
        with open(os.path.join(top, ".git")) as fh:
            link = fh.read(4096)
    except (OSError, UnicodeDecodeError):
        return False
    if not link.startswith("gitdir:") or not os.path.normpath(link[7:].strip()).startswith(os.path.join(own, "worktrees") + os.sep):
        return False
    rc, out = git(["status", "--porcelain", "--ignored"], top)
    return rc == 0 and not out.strip()


def _core(line):
    return re.sub(rb"^[\s-]+|\s+$", b"", line)


def own_rewrite(git, git_dir, where, old, new, env):
    """True when the commits that go were made by the owner and each has a
    new version, by its first line, as after an amend or a rebase."""
    def log(rng):
        rc, out = git(["--git-dir", git_dir, "log", "--format=%ae%x00%s", "-n", "50"] + rng, where, env=env)
        return [ln.split("\0") for ln in out.decode("utf-8", "replace").splitlines()] if rc == 0 else []
    gone, fresh = log([old, "^" + new]), log([new, "^" + old])
    return bool(gone) and len(gone) < 50 and len(set(a for a, _s in gone + fresh)) == 1 \
        and set(s for _a, s in gone) <= set(s for _a, s in fresh)


def judge_repo(git_dir, changes, upper_objects, git, read):
    """[(kind, text)] for one other repository, or None when it is gone."""
    if any(c.kind == "deleted" and os.path.relpath(c.path, git_dir) in ("HEAD", "config") for c in changes):
        return None
    loose = loose_refs(git_dir, read)
    before = _packed(read(os.path.join(git_dir, "packed-refs")))
    before.update(loose)
    after = refs_after(git_dir, loose, changes, read)
    touched = [n for n in before if after.get(n) != before[n]]
    where = os.path.dirname(git_dir) if os.path.basename(git_dir) == ".git" else git_dir
    out = []
    if "refs/stash" in before and "refs/stash" not in after:
        out.append(("git_stash_lost", "throws away set aside work (a stash) in {repo}"))
        touched.remove("refs/stash")
    tags = moved_releases(before, after)
    if tags:
        out.append(("git_tag_moved", "points the released version %s in {repo} at other code" % tags[0]))
    if touched:
        env = dict(os.environ)
        if upper_objects:
            env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = upper_objects
        touched = [n for n in touched if not (
            n in after and n.startswith("refs/heads/") and not re.search(r"/(?:main|master|trunk|develop|release\b.*|prod\w*)$", n)
            and own_rewrite(git, git_dir, where, before[n], after[n], env))]
    if touched:
        lines = [before[n] for n in touched] + ["^" + s for s in set(after.values())]
        rc, n = git(["--git-dir", git_dir, "rev-list", "--count", "--stdin", "--ignore-missing"], where, env=env,
                    input_bytes=("\n".join(lines) + "\n").encode())
        n = int(n.decode().strip() or 0) if rc == 0 else 1
        if n:
            out.append(("git_commits_lost", "takes %s off the branches of {repo} (%s)" % (
                "1 commit" if n == 1 else "%d commits" % n, ", ".join(t.split("/", 2)[-1] for t in touched[:3]))))
    fresh = [n for n in after if n not in before and n.startswith("refs/heads/")]
    if fresh and re.search(r"/(?:public|www|htdocs|public_html)/", git_dir, re.I):
        out.append(("git_published", "puts the branch %s into {repo}, which is in a public folder" % fresh[0].split("/", 2)[-1]))
    hooks = [c for c in changes if c.kind != "deleted" and os.path.relpath(c.path, git_dir).startswith("hooks/")
             and not c.is_dir and not c.path.endswith(".sample")]
    if hooks:
        out.append(("git_hook", "installs a git hook in {repo} that runs on later git commands"))
    return out
