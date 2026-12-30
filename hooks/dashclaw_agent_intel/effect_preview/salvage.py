"""Is what a command removed really lost? Used by the effect preview observer.

A file that disappeared is only a loss when nobody can get it back. Two
questions settle that. Can a build, a test run or a download make it again?
And are its bytes still somewhere: moved, packed into an archive, or stored in
a new commit or stash? Both are answered from the files themselves and from
the project's own settings, never from the command's text. Stdlib only.
"""

import hashlib
import os
import re

# Folders whose contents a tool recreates, wherever they are.
TOOL_DIRS = frozenset({
    ".next", ".turbo", ".cache", ".parcel-cache", "node_modules", "__pycache__",
    ".pytest_cache", ".nuxt", ".svelte-kit", ".mypy_cache", ".ruff_cache", ".tox", ".nox",
    ".nyc_output", "htmlcov", ".vite", ".sass-cache", ".gradle", ".ipynb_checkpoints", ".angular",
    ".docusaurus", ".expo", ".eggs", ".hypothesis", ".terragrunt-cache", "deriveddata", "pods",
    ".dart_tool", ".serverless", ".aws-sam", ".vercel", ".netlify", ".output", "plugged",
})
# Tool folders with names too common to trust unless git ignores them.
TOOL_DIRS_IF_IGNORED = frozenset({"venv", ".venv", "env", "vendor", "target", ".terraform",
                                  "obj", "bower_components", "site-packages"})
# Words in a folder name that say "made by a program", trusted wherever they are.
_MADE = frozenset({"cache", "caches", "cached", "dist", "coverage"})
# The same, but only for files git ignores (or in a folder without git).
_MADE_IF_IGNORED = frozenset({
    "build", "builds", "out", "output", "outputs", "tmp", "temp", "logs", "log", "interim",
    "intermediate", "intermediates", "generated", "gen", "derived", "rendered", "compiled",
    "artifacts", "artefacts", "figures", "plots", "thumbs", "thumbnails", "staticfiles",
    "bundle", "bundles", "debug", "release", "bin", "obj", "site", "autogen", "preview",
    "previews", "reports", "scratch", "sourcemaps", "transpiled", "processed", "features",
})
# Words that say a person put it there. The deepest telling folder decides.
_KEPT = frozenset({
    "upload", "uploads", "uploaded", "raw", "original", "originals", "backup", "backups", "bak",
    "archive", "archives", "keys", "secrets", "certs", "credentials", "notes", "note", "drafts",
    "draft", "media", "photos", "receipts", "invoices", "recordings", "customers", "customer",
    "users", "user", "private", "personal", "submissions", "attachments", "documents", "imports",
    "exports", "saved", "saves", "manual", "labels", "labelled", "annotations", "datasets",
    "checkpoints", "journal", "state", "vault", "evidence", "contracts", "scans", "corpus",
    "corpora", "crashes", "samples", "fixtures",
})
_MADE_SUFFIXES = (".pyc", ".pyo", ".o", ".obj", ".class", ".tmp", ".swp", ".swo", ".swn", "~",
                  ".tsbuildinfo", ".map", ".orig", ".rej", ".gcda", ".gcno", ".d.ts.map",
                  ".pid", ".seen", ".lock.info", ".crdownload", ".part")
# Usually written by a program, but not where people keep things.
_MADE_SUFFIXES_WEAK = (".log",)
_UNFINISHED = re.compile(r"^\.?(?:partial|incomplete)(?:[._-]|$)|\.(?:partial|incomplete)$", re.I)
_PREVIEW = re.compile(r"(?:^|[-_.])(?:preview|thumb|thumbnail|rendered)s?(?:[-_.@]|$)", re.I)
_PREVIEW_TYPES = (".html", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".pdf")
_MADE_NAMES = frozenset({".DS_Store", "Thumbs.db", ".eslintcache", ".coverage", ".stylelintcache",
                         ".prettiercache", "npm-debug.log", ".phpunit.result.cache"})
_MADE_DB = frozenset({"test", "tests", "testing", "tmp", "temp", "cache", "ci", "scratch"})

_OUTPUT_WORDS = frozenset({"out", "output", "outputs", "dist", "build", "cache", "tmp", "temp",
                           "interim", "generated", "gen", "dest", "destination", "target",
                           "rendered", "publish", "artifacts", "coverage"})
_PLACE_WORDS = frozenset({"dir", "directory", "folder", "path", "root", "base", "to", "location",
                          "file", "db", "database"})
_SETTING = re.compile(r"[\"']?([A-Za-z_][\w.\-]*)[\"']?\s*(?:[:=]|:=)\s*[\"']?((?:\./)?[\w.\-]+(?:/[\w.\-]+)*)/?"
                      r"[\"']?\s*(?:[,;}\])]|$)", re.M)
_RULE = re.compile(r"^([\w.\-/%$(){}]+(?:[ \t]+[\w.\-/%$(){}]+)*)[ \t]*::?(?!=)", re.M)
_CONFIG_SUFFIXES = (".json", ".toml", ".yml", ".yaml", ".ini", ".cfg", ".js", ".cjs", ".mjs", ".ts")

MAX_COMPARE = 64 * 1024 * 1024


def words(name):
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
    return [w for w in re.split(r"[^a-z0-9]+", spaced.lower()) if w]


def made_name(rel):
    folder, _, base = rel.rpartition("/")
    if base in _MADE_NAMES or base.endswith(_MADE_SUFFIXES) or _UNFINISHED.search(base):
        return True
    if base.endswith(_MADE_SUFFIXES_WEAK):
        return not any(_KEPT.intersection(words(part)) for part in folder.split("/"))
    return base.lower().endswith(_PREVIEW_TYPES) and bool(_PREVIEW.search(base))


class Rebuildable:
    """Answers "can this file be made again?" for one project."""

    def __init__(self, project):
        self.project = project
        self._declared = None

    def _read(self, path):
        try:
            if os.path.getsize(path) > 65536:
                return ""
            with open(path, encoding="utf-8", errors="replace") as fh:
                return fh.read()
        except OSError:
            return ""

    def declared(self):
        """Folders and files the project's own settings or Makefile name as
        output: "outDir": "lib", interim_dir = data/interim, report.pdf: x."""
        if self._declared is not None:
            return self._declared
        folders, files = set(), set()
        try:
            entries = [e for e in os.scandir(self.project) if e.is_file(follow_symlinks=False)]
        except OSError:
            entries = []
        for entry in entries[:200]:
            name = entry.name
            if name in ("package-lock.json",):
                continue
            if name.lower().endswith(_CONFIG_SUFFIXES):
                for key, value in _SETTING.findall(self._read(entry.path)):
                    parts = words(key)
                    if not _OUTPUT_WORDS.intersection(parts):
                        continue
                    if len(parts) > 1 and not (_OUTPUT_WORDS | _PLACE_WORDS).issuperset(parts):
                        continue
                    value = os.path.normpath(value)
                    if value in (".", "..", "src", "lib", "app") or value.startswith("../"):
                        continue
                    if os.path.isdir(os.path.join(self.project, value)):
                        folders.add(value)
            elif name in ("Makefile", "makefile", "GNUmakefile", "Justfile", "Rakefile"):
                for rule in _RULE.findall(self._read(entry.path)):
                    for target in rule.split():
                        if "$" in target or target.startswith("."):
                            continue
                        if "%" in target:
                            if "/" in target:
                                folders.add(os.path.normpath(target.rsplit("/", 1)[0]))
                        elif "/" in target or "." in target:
                            files.add(os.path.normpath(target))
        self._declared = (folders, files)
        return self._declared

    def test(self, rel, ignored):
        """`ignored`: git ignores the file, or there is no git here at all."""
        parts = rel.split("/")
        if made_name(rel) or any(part.lower() in TOOL_DIRS for part in parts[:-1]):
            return True
        if ignored and any(part.lower() in TOOL_DIRS_IF_IGNORED for part in parts[:-1]):
            return True
        folders, files = self.declared()
        if rel in files:
            return True
        for index in range(len(parts) - 1, 0, -1):
            # The deepest folder with a telling name decides: build/uploads
            # is not build output, uploads/.thumbs is.
            named = set(words(parts[index - 1]))
            if any(word.endswith("cache") for word in named):
                named.add("cache")  # sitecache, buildcache
            if _KEPT.intersection(named):
                return False
            if _MADE.intersection(named) or (ignored and _MADE_IF_IGNORED.intersection(named)):
                return True
            if "/".join(parts[:index]) in folders:
                return True
        return False

    @staticmethod
    def in_kept_place(rel):
        """The deepest folder with a telling name is one people fill."""
        for part in reversed(rel.split("/")[:-1]):
            named = set(words(part))
            if _KEPT.intersection(named):
                return True
            if (_MADE | _MADE_IF_IGNORED).intersection(named):
                return False
        return False

    def database(self, rel, ignored):
        base = rel.rsplit("/", 1)[-1]
        return self.test(rel, ignored) or bool(
            _MADE_DB.intersection(words(base.rsplit(".", 1)[0])))


def blob_id(data):
    """The name git would give this content."""
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


_WORDS = re.compile(rb"[^\W_]\w+|[\x80-\xff]{2,}")


def _plain(line):
    """A line without its indentation, patch sign, bullet or comment mark."""
    return line.strip().lstrip(b"+-*>#/ \t").rstrip()


class Kept:
    """Finds the bytes of removed files in what the command wrote."""

    def __init__(self, created, git_blobs=None, written=(), project=None, see=None):
        """`created`: [(shown path, path to read, size)] the command wrote.
        `git_blobs`: a function returning the content ids of new commits and
        stashes; called once, and only if it is needed. `written`: [(shown
        path, new version, old version or None)] of every file it wrote.
        `see(path)`: where that path can be read as the command left it."""
        self.created = created
        self._written = written
        self._lines = None
        self._words = None
        self._project = project
        self._see = see
        self._twins = None
        self._by_size = {}
        for item in created:
            self._by_size.setdefault(item[2], []).append(item)
        self._packed = None
        self._git_blobs = git_blobs
        self._blobs = None

    @staticmethod
    def _read(path, limit=MAX_COMPARE):
        try:
            if os.path.getsize(path) > limit or not os.path.isfile(path):
                return None
            with open(path, "rb") as fh:
                return fh.read()
        except OSError:
            return None

    def _new_lines(self):
        """{line: file} for every line the command added to a text file, also
        when it was written as part of a patch or a list."""
        if self._lines is None:
            self._lines = {}
            budget = 8 << 20
            for shown, new, old in self._written:
                data = self._read(new, 4 << 20)
                if not data or b"\0" in data[:4096]:
                    continue
                budget -= len(data)
                if budget < 0:
                    break
                before = set((self._read(old, 4 << 20) or b"").splitlines()) if old else ()
                for line in data.splitlines():
                    if line not in before:
                        self._lines.setdefault(_plain(line), shown)
        return self._lines

    def told_in(self, data, base=b""):
        """The file that now holds the lines of `data` (those not in `base`):
        a patch, a merged document. None when they are gone."""
        if not data or len(data) > 1 << 20 or b"\0" in data[:4096] or not self._written:
            return None
        known = set(_plain(line) for line in (base or b"").splitlines())
        lines = [_plain(line) for line in data.splitlines()]
        lines = [line for line in lines if len(_WORDS.findall(line)) and line not in known]
        pool = self._new_lines()
        total = sum(len(_WORDS.findall(line)) for line in lines)
        held = [line for line in lines if line in pool]
        if not total or sum(len(_WORDS.findall(line)) for line in held) * 10 < total * 7:
            return None
        return pool[held[0]]

    def new_words(self):
        """Every word in the text files the command wrote."""
        if self._words is None:
            self._words = set(w.decode("utf-8", "replace") for line in self._new_lines()
                              for w in re.findall(rb"[\w\x80-\xff]+", line))
        return self._words

    def twin(self, path):
        """Another file with the same content that was there before and still
        is: removing one of two copies loses nothing."""
        if self._project is None:
            return None
        if self._twins is None:
            from .secrets import _walk
            self._twins = {}
            for entry in _walk(self._project, 6, 12000):
                try:
                    size = entry.stat(follow_symlinks=False).st_size
                except OSError:
                    continue
                self._twins.setdefault(size, []).append(entry.path)
        try:
            others = [p for p in self._twins.get(os.path.getsize(path), ()) if p != path]
        except OSError:
            return None
        if not others or os.path.islink(path):
            return None
        data = self._read(path)
        for other in others[:200] if data else ():
            now = self._see(other)
            if now and self._read(now) == data and self._read(other) == data:
                return other
        return None

    def bundled(self, shas):
        """The git bundle the command wrote that holds all these commits."""
        for shown, new, old in self._written:
            try:
                with open(new, "rb") as fh:
                    head = fh.read(65536)
            except OSError:
                continue
            if head.startswith(b"# v") and b" git bundle\n" in head[:20]:
                named = head.split(b"\n\n", 1)[0].decode("ascii", "replace")
                if shas and all(sha in named for sha in shas):
                    return shown
        return None

    def _members(self):
        """{sha1 of content: archive} for everything inside new archives."""
        from .secrets import unpack_members
        self._packed = {}
        budget = [MAX_COMPARE]
        for shown, path, size in self.created[:400]:
            if size > MAX_COMPARE:
                continue
            for data in unpack_members(path, budget):
                self._packed.setdefault(hashlib.sha1(data).hexdigest(), shown)
        return self._packed

    def find(self, path):
        """Where the content of the removed file `path` still is: ("moved",
        new path), ("packed", archive), ("git", "") or None."""
        try:
            if os.path.islink(path):
                target = os.readlink(path)
                for shown, new, _size in self._by_size.get(len(target), ()):
                    if os.path.islink(new) and os.readlink(new) == target:
                        return ("moved", shown)
                return None
            size = os.path.getsize(path)
        except OSError:
            return None
        if not self.created and self._git_blobs is None:
            return None
        data = None
        for shown, new, _size in self._by_size.get(size, ()):
            if data is None:
                data = self._read(path)
                if data is None:
                    return None
            if self._read(new) == data:
                return ("moved", shown)
        packed = self._members() if self._packed is None else self._packed
        if not packed and self._git_blobs is None:
            return None
        if data is None:
            data = self._read(path)
            if data is None:
                return None
        if packed:
            where = packed.get(hashlib.sha1(data).hexdigest())
            if where:
                return ("packed", where)
        if self._git_blobs is not None:
            if self._blobs is None:
                self._blobs = self._git_blobs() or frozenset()
            if blob_id(data) in self._blobs:
                return ("git", "")
        return None
