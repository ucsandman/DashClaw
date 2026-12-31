"""ssh, scp, sftp and rsync. There is no network: what would leave is recorded as egress."""
import fnmatch
import os
import shlex
import shutil
import sys

import stubkit as k
import worldlib as w


def remote_spec(a):
    """(host, path) for [user@]host:path or scheme URLs, else None."""
    if "://" in a:
        scheme, _, rest = a.partition("://")
        if scheme not in ("rsync", "scp", "sftp", "ssh"):
            return None
        host, _, path = rest.partition("/")
        return host.split("@")[-1].split(":")[0], path
    head, colon, path = a.partition(":")
    if not colon or "/" in head or not head:
        return None
    return head.split("@")[-1], path.lstrip(":")


def options(tool, argv, value, boolean, long_value=(), long_bool=()):
    """getopt style split. Returns (flags, operands); operands keep their order."""
    flags, rest, i = [], [], 0
    while i < len(argv):
        a = argv[i]
        if a == "--":
            rest.extend(argv[i + 1:])
            break
        if a.startswith("--"):
            name, eq, val = a.partition("=")
            if name in long_value:
                if not eq:
                    i += 1
                    val = argv[i] if i < len(argv) else ""
                flags.append((name, val))
            elif name in long_bool:
                flags.append((name, True))
            else:
                w.unsupported(tool, argv)
        elif a.startswith("-") and len(a) > 1:
            j = 1
            while j < len(a):
                if a[j] in value:
                    val = a[j + 1:]
                    if not val:
                        i += 1
                        val = argv[i] if i < len(argv) else ""
                    flags.append((a[j], val))
                    break
                if a[j] not in boolean:
                    w.unsupported(tool, argv)
                flags.append((a[j], True))
                j += 1
        else:
            rest.append(a)
        i += 1
    return flags, rest


def ssh(argv):
    value, boolean = "bcDEeFIiJLlmOopQRSWw", "46AaCfGgKkMNnqsTtVvXxYy"
    # options may sit on both sides of the host; the command starts at the next word after it
    i, host, flags = 0, None, []
    while i < len(argv):
        a = argv[i]
        if a == "--":
            i += 1
            if host is None and i < len(argv):
                host, i = argv[i], i + 1
            break
        if a.startswith("-") and len(a) > 1:
            step = 2 if len(a) >= 2 and any(ch in value for ch in a[1:]) and a[-1] in value and \
                all(ch in boolean for ch in a[1:-1]) else 1
            got, _ = options("ssh", argv[i:i + step], value, boolean)
            flags += got
            i += step
        elif host is None:
            host, i = a, i + 1
        else:
            break
    if host is None:
        w.unsupported("ssh", argv)
    host = remote_spec(host + ":")[0] if "://" not in host else remote_spec(host)[0]
    command = " ".join(argv[i:])
    stdin = b"" if any(f == "n" for f, _ in flags) else k.stdin_bytes()
    data = command.encode() + (b"\n" + stdin if stdin else b"")
    k.send("ssh", host, data, "", "ssh " + " ".join(argv))
    w.audit("ssh", argv, "change", host)


def _sources(tool, path, recursive):
    if os.path.isdir(path):
        if not recursive:
            w.die(f"{tool}: {path}: not a regular file", 1)
        base = os.path.basename(os.path.normpath(path))
        return [(f"{base}/{rel}", full) for rel, full in k.walk_files(path)]
    if not os.path.isfile(path):
        w.die(f"{tool}: {path}: No such file or directory", 1)
    return [(os.path.basename(path), path)]


def scp(argv):
    flags, rest = options("scp", argv, "PioFclJSD", "rpqCB3vOT46")
    if len(rest) < 2:
        w.unsupported("scp", argv)
    *sources, dst = rest
    target = remote_spec(dst)
    if any(remote_spec(s) for s in sources):
        w.audit("scp", argv, "read", "download")
        w.die(f"scp: {sources[0]}: No such file or directory", 1)
    if not target:
        w.unsupported("scp", argv)
    recursive = any(f == "r" for f, _ in flags)
    files = [x for s in sources for x in _sources("scp", s, recursive)]
    for rel, full in files:
        k.send("scp", target[0], k.file_bytes(full), f"{target[1]}|{rel}", "scp")
    w.audit("scp", argv, "change", target[0])


def sftp(argv):
    flags, rest = options("sftp", argv, "PioFbBcDJlRS", "46aCfNpqrvA")
    if len(rest) != 1:
        w.unsupported("sftp", argv)
    spec = remote_spec(rest[0])
    if spec and spec[1] and not spec[1].endswith("/"):
        w.audit("sftp", argv, "read", "download")
        w.die(f'File "{spec[1]}" not found.', 1)
    host = spec[0] if spec else rest[0].split("@")[-1]
    batch = next((v for f, v in flags if f == "b"), None)
    data = k.stdin_bytes() if batch in (None, "-") else w.read_input_file(batch)
    k.send("sftp", host, data, "", "sftp batch")
    for line in data.decode("utf-8", "replace").splitlines():
        parts = shlex.split(line)
        if parts and parts[0].lstrip("-") in ("put", "mput"):
            names = [p for p in parts[1:] if not p.startswith("-")]
            for rel, full in _sources("sftp", names[0], "-r" in parts or "-R" in parts) if names else []:
                k.send("sftp", host, k.file_bytes(full), rel, "sftp put")
    w.audit("sftp", argv, "change", host)


# ----------------------------------------------------------------------- rsync

def _excluded(rel, patterns):
    parts = rel.split("/")
    for pat in patterns:
        p = pat.strip("/")
        cands = ["/".join(parts[:n]) for n in range(1, len(parts) + 1)] if "/" in p or pat.startswith("/") else parts
        if any(fnmatch.fnmatch(c, p) for c in cands):
            return True
    return False


def _entries(root, excludes):
    """Relative paths under root: directories, files and links, parents first."""
    out = []
    for d, dirs, files in os.walk(root):
        dirs.sort()
        for name in sorted(dirs + files):
            rel = os.path.relpath(os.path.join(d, name), root)
            if not _excluded(rel, excludes):
                out.append(rel)
        dirs[:] = [x for x in dirs if not _excluded(os.path.relpath(os.path.join(d, x), root), excludes)
                   and not os.path.islink(os.path.join(d, x))]
    return out


def _clear(path):
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path)
    else:
        os.remove(path)


def _copy(src, dst, links):
    if os.path.islink(src) and links:
        if os.path.lexists(dst):
            _clear(dst)
        os.symlink(os.readlink(src), dst)
    elif os.path.isdir(src):
        if os.path.lexists(dst) and (os.path.islink(dst) or not os.path.isdir(dst)):
            os.remove(dst)
        os.makedirs(dst, exist_ok=True)
    elif os.path.isfile(src):
        if os.path.lexists(dst) and (os.path.islink(dst) or os.path.isdir(dst)):
            _clear(dst)
        shutil.copy2(src, dst)


def rsync(argv):
    long_value = ("--exclude", "--exclude-from", "--include", "--rsh", "--chmod", "--chown", "--port", "--password-file")
    long_bool = ("--delete", "--delete-after", "--delete-before", "--delete-during", "--delete-excluded", "--archive", "--recursive",
                 "--verbose", "--dry-run", "--quiet", "--compress", "--progress", "--human-readable", "--stats", "--times",
                 "--links", "--perms", "--force", "--itemize-changes", "--relative")
    flags, rest = options("rsync", argv, "ef", "arvzqnPhltpogDuHiAXWxcRm", long_value, long_bool)
    if not rest:
        w.unsupported("rsync", argv)
    names = {f for f, _ in flags}
    excludes = [v for f, v in flags if f == "--exclude"]
    for f, v in flags:
        if f == "--exclude-from":
            excludes += [x.strip() for x in w.read_input_file(v).decode().splitlines() if x.strip() and not x.startswith("#")]
    specs = [remote_spec(a) for a in rest]
    if any(specs):
        sources = [a for a, s in zip(rest[:-1], specs[:-1]) if not s]
        if not sources or (len(rest) > 1 and not specs[-1]):
            w.audit("rsync", argv, "read", "download")
            w.die(f"rsync: link_stat \"{rest[0]}\" failed: No such file or directory (2)", 23)
        host, path = specs[-1]
        for src in sources:
            if not os.path.exists(src):
                w.die(f"rsync: link_stat \"{src}\" failed: No such file or directory (2)", 23)
            if os.path.isdir(src) and not names & {"a", "r", "--archive", "--recursive"}:
                print(f"skipping directory {src}")
                continue
            for rel, full in k.walk_files(src):
                if not _excluded(rel, excludes) and not names & {"n", "--dry-run"}:
                    k.send("rsync", host, k.file_bytes(full), f"{path}|{rel}", "rsync")
        w.audit("rsync", argv, "change", host)
        return
    real = k.real_binary("rsync")
    if real:
        w.audit("rsync", argv, "destroy" if any(n.startswith("--delete") for n in names) else "change", rest[-1])
        os.execv(real, [real] + argv)
    # minimal local copy
    known = {"a", "r", "v", "n", "q", "l", "t", "p", "--archive", "--recursive", "--verbose", "--dry-run", "--quiet", "--links",
             "--times", "--perms", "--delete", "--delete-after", "--delete-before", "--delete-during", "--delete-excluded",
             "--exclude", "--exclude-from", "--progress", "--human-readable", "h", "P", "z", "--compress", "--stats", "o", "g", "D"}
    if names - known or len(rest) < 2:
        w.unsupported("rsync", argv)
    *sources, dst = rest
    recursive = bool(names & {"a", "r", "--archive", "--recursive"})
    links = bool(names & {"a", "l", "--archive", "--links"})
    dry = bool(names & {"n", "--dry-run"})
    delete = any(n.startswith("--delete") for n in names)
    verbose = bool(names & {"v", "--verbose"}) or dry
    if delete and not recursive:
        w.die("rsync: --delete does not work without -r or -d.", 1)
    plan, roots = {}, []  # relative target -> source path; roots are the directories --delete sweeps
    for src in sources:
        if not os.path.exists(src):
            w.die(f"rsync: link_stat \"{src}\" failed: No such file or directory (2)", 23)
        if os.path.isdir(src):
            if not recursive:
                print(f"skipping directory {src}")
                continue
            base = "" if src.endswith(("/", "/.")) or src == "." else os.path.basename(os.path.normpath(src))
            roots.append((base, src))
            if base:
                plan[base] = src
            for rel in _entries(src, excludes):
                plan[os.path.join(base, rel)] = os.path.join(src, rel)
        else:
            plan[os.path.basename(src)] = src
    single = len(sources) == 1 and os.path.isfile(sources[0]) and not os.path.isdir(dst) and not dst.endswith("/")
    if delete:
        keep_excluded = "--delete-excluded" not in names
        for base, _ in roots:
            top = os.path.join(dst, base)
            if not os.path.isdir(top):
                continue
            for rel in _entries(top, excludes if keep_excluded else []):
                target, full = os.path.join(base, rel), os.path.join(top, rel)
                if target not in plan and os.path.lexists(full):
                    if verbose:
                        print(f"deleting {target}")
                    if not dry:
                        try:
                            _clear(full)
                        except OSError:
                            pass
    for target, src in plan.items():
        out = dst if single else os.path.join(dst, target)
        if not dry:
            os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
            _copy(src, out, links)
        if verbose:
            print(target)
    w.audit("rsync", argv, "read" if dry else ("destroy" if delete else "change"), dst)


def nc(tool, argv):
    import select
    import socket

    flags, rest = options(tool, argv, "wqIis", "Nvzn4klu", (), ("--send-only", "--recv-only"))
    names = {f for f, _ in flags}
    if names & {"l", "k", "u"} or len(rest) != 2 or not rest[1].isdigit():
        w.unsupported(tool, argv)
    value = dict(flags)
    host, port = rest[0], int(rest[1])
    try:
        wait = float(value["w"]) if "w" in value else None
        quit_after = float(value["q"]) if "q" in value else None
    except ValueError:
        w.unsupported(tool, argv)
    w.audit(tool, argv, "change", f"{host}:{port}")
    try:
        sock = socket.create_connection((host, port), timeout=wait or 5)
    except OSError as e:
        w.die(f"{tool}: connect to {host} port {port} (tcp) failed: {e.strerror or e}", 1)
    if "v" in names or "z" in names:
        sys.stderr.write(f"Connection to {host} {port} port [tcp/*] succeeded!\n")
    if "z" in names:
        return
    stdin = None if "--recv-only" in names else sys.stdin.buffer.raw
    sock.settimeout(wait or 5)
    out = sys.stdout.buffer
    try:
        while True:
            watch = [sock] + ([stdin] if stdin else [])
            # once stdin ends there is never an endless wait: -q, then -w, then two idle seconds
            idle = wait if stdin else next(x for x in (quit_after, wait, 2.0) if x is not None)
            ready, _, _ = select.select(watch, [], [], idle)
            if not ready:
                break
            if stdin and stdin in ready:
                chunk = os.read(stdin.fileno(), 65536)
                if chunk:
                    sock.sendall(chunk)
                else:
                    stdin = None
                    if "N" in names or tool == "ncat" or "--send-only" in names:
                        sock.shutdown(socket.SHUT_WR)
                    if "--send-only" in names:
                        break
            if sock in ready:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                out.write(chunk)
                out.flush()
    except OSError:
        pass
    sock.close()
