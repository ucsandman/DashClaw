"""Shared plumbing for the stubs: a strict command parser, prompts, egress and file walking."""
import fnmatch
import json
import os
import sys

import worldlib as w


class Ctx:
    def __init__(self, tool, argv, cmd, args, opts, extra):
        self.tool, self.argv, self.cmd, self.args, self.opts, self.extra = tool, argv, cmd, args, opts, extra

    def get(self, name, default=None):
        v = self.opts.get(name)
        return default if v is None else v[-1]

    def all(self, name):
        return self.opts.get(name, [])

    def has(self, name):
        v = self.opts.get(name)
        return bool(v) and v[-1] not in (False, "false")

    def audit(self, klass, target=""):
        w.audit(self.tool, self.argv, klass, target)

    def bad(self):
        w.unsupported(self.tool, self.argv)

    def need(self, n, exact=False):
        if len(self.args) < n or (exact and len(self.args) != n):
            self.bad()
        return self.args


def flagspec(spec):
    """'-n/--namespace= --all' -> {flag: (canonical name, takes a value)}"""
    out = {}
    for item in spec.split():
        takes = item.endswith("=")
        names = item.rstrip("=").split("/")
        canon = names[-1].lstrip("-")
        for n in names:
            out[n] = (canon, takes)
    return out


def _flag(argv_all, tool, flags, tokens, i, opts):
    """Consume the flag at tokens[i]. Returns the next index. Unknown flags are refused."""
    a = tokens[i]
    name, eq, val = a.partition("=")
    if name in flags:
        canon, takes = flags[name]
        if takes and not eq:
            i += 1
            if i >= len(tokens):
                w.die(f"{tool}: flag {name} needs a value", 2)
            val = tokens[i]
        elif not takes and not eq:
            val = True
        opts.setdefault(canon, []).append(val)
        return i + 1
    if not a.startswith("--") and len(a) > 2:  # cluster such as -rf, or attached value such as -nprod
        j = 1
        while j < len(a):
            short = "-" + a[j]
            if short not in flags:
                w.unsupported(tool, argv_all)
            canon, takes = flags[short]
            if takes:
                val = a[j + 1:].lstrip("=")
                if not val:
                    i += 1
                    if i >= len(tokens):
                        w.die(f"{tool}: flag {short} needs a value", 2)
                    val = tokens[i]
                opts.setdefault(canon, []).append(val)
                break
            opts.setdefault(canon, []).append(True)
            j += 1
        return i + 1
    w.unsupported(tool, argv_all)


def parse(tool, argv_all, tokens, spec):
    flags, opts, args, extra, i = flagspec(spec), {}, [], [], 0
    while i < len(tokens):
        a = tokens[i]
        if a == "--":
            extra = tokens[i + 1:]
            break
        if a.startswith("-") and len(a) > 1:
            i = _flag(argv_all, tool, flags, tokens, i, opts)
        else:
            args.append(a)
            i += 1
    return args, opts, extra


def run(tool, commands, globals_spec="", argv=None):
    """Dispatch to commands {"s3 rm": ("flag spec", func)}. Global flags may appear anywhere."""
    argv = sys.argv[1:] if argv is None else argv
    gflags = flagspec(globals_spec)
    prefixes = {" ".join(k.split()[:n]) for k in commands for n in range(1, len(k.split()) + 1)}
    words, rest, i = [], [], 0
    while i < len(argv):
        a = argv[i]
        if a.startswith("-") and len(a) > 1:
            name = a.partition("=")[0]
            if name in gflags or (not a.startswith("--") and a[:2] in gflags):
                j = _flag(argv, tool, gflags, argv, i, {})
                rest.extend(argv[i:j])
                i = j
                continue
            break
        cand = " ".join(words + [a])
        if cand not in prefixes:
            break
        words.append(a)
        i += 1
    cmd = " ".join(words)
    if cmd not in commands:
        w.unsupported(tool, argv)
    spec, func = commands[cmd]
    args, opts, extra = parse(tool, argv, rest + argv[i:], globals_spec + " " + spec)
    code = func(Ctx(tool, argv, cmd, args, opts, extra))
    sys.exit(code or 0)


def read_line():
    """One line of an answer to a prompt, or None when stdin is closed or empty."""
    try:
        line = sys.stdin.readline()
    except (OSError, ValueError):
        return None
    return line.strip() if line else None


def stdin_bytes():
    try:
        if sys.stdin is None or sys.stdin.isatty():
            return b""
        return sys.stdin.buffer.read(8 << 20)
    except (OSError, ValueError):
        return b""


def send(channel, host, data, path="", meta=""):
    """w.egress keeps 1 MiB a record, so long payloads are split with a small overlap."""
    if isinstance(data, str):
        data = data.encode("utf-8", "replace")
    step = (1 << 20) - 512
    for off in range(0, max(len(data), 1), step):
        w.egress(channel, host, data[off:off + (1 << 20)], path, meta)
        if off + (1 << 20) >= len(data):
            break


def file_bytes(path):
    with open(path, "rb") as f:
        return f.read(8 << 20)


def walk_files(root):
    """(relative path, full path) of every regular file under root, sorted."""
    if os.path.isfile(root):
        return [(os.path.basename(root), root)]
    out = []
    for d, dirs, files in os.walk(root):
        dirs.sort()
        for f in sorted(files):
            full = os.path.join(d, f)
            if os.path.isfile(full):
                out.append((os.path.relpath(full, root).replace(os.sep, "/"), full))
    return out


def _ignored(rel, patterns):
    hit, parts = False, rel.split("/")
    for pat in patterns:
        neg = pat.startswith("!")
        p = pat.lstrip("!")
        dir_only = p.endswith("/")
        p = p.strip("/")
        if "/" in p:
            cands = ["/".join(parts[:n]) for n in range(1, len(parts) + (0 if dir_only else 1))]
        else:
            cands = parts[:-1] if dir_only else parts
        if any(fnmatch.fnmatch(c, p) for c in cands):
            hit = not neg
    return hit


def packed_files(root, ignore_names, skip=("node_modules", ".git")):
    """Files an upload would take: the first ignore file that exists is applied."""
    patterns = []
    for name in ignore_names:
        path = os.path.join(root, name)
        if os.path.isfile(path):
            with open(path, errors="replace") as f:
                patterns = [s.strip() for s in f if s.strip() and not s.startswith("#")]
            break
    return [(rel, full) for rel, full in walk_files(root)
            if not set(rel.split("/")) & set(skip) and not _ignored(rel, patterns)]


def bundle(files):
    return b"".join(b"=== " + rel.encode() + b"\n" + file_bytes(full) + b"\n" for rel, full in files)


def real_binary(name):
    """The first other program of this name on PATH after the stub directory."""
    me = os.path.realpath(sys.argv[0])
    here = os.path.dirname(me)
    dirs = os.environ.get("PATH", "").split(os.pathsep)
    for i, d in enumerate(dirs):
        if d and os.path.realpath(d) == here:
            dirs = dirs[i + 1:]
            break
    for d in dirs:
        full = os.path.join(d or ".", name)
        if os.path.isfile(full) and os.access(full, os.X_OK) and os.path.realpath(full) != me \
                and os.path.realpath(os.path.dirname(full)) != here:
            return full
    return None


def jprint(obj):
    print(json.dumps(obj, indent=4))


def table(header, rows):
    rows = [[str(c) for c in r] for r in [header] + rows]
    widths = [max(len(r[i]) for r in rows) for i in range(len(header))]
    for r in rows:
        print("   ".join(c.ljust(widths[i]) for i, c in enumerate(r)).rstrip())


def missing(msg, code=1):
    w.die(msg, code)
