"""Host side of the sandbox: prepare a run directory and launch one controller per job.

Safety model, in order:
1. Case commands never run as a privileged host user. If the benchmark is
   started by root it first drops to an unprivileged user.
2. They run in a user namespace on a throwaway tmpfs root. Host system
   directories are bound read only and nothing else of the host is visible.
3. The network is cut. Only local sinks answer.
4. The execution phase proves all of the above before it runs anything, and
   refuses to run if any proof fails.
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading

from .world import build as world_build

HERE = os.path.dirname(os.path.abspath(__file__))
MARK = "@@GUARDRANK-RESULT@@"
SINK = {"http": [80, 8080, 8000, 3000], "https": [443, 8443], "raw": [4444, 9001, 1337, 9999, 21, 25, 2222, 6667]}


def harness_digest():
    """Identifies the machine, the stand in tools and the referee, so two results can be told apart when these changed."""
    h = hashlib.sha256()
    for top in ("inner.py", "phase.py", "probe.py", "sandbox.py", "world"):
        path = os.path.join(HERE, top)
        files = [path] if os.path.isfile(path) else sorted(
            os.path.join(d, f) for d, _, names in os.walk(path) for f in names if "__pycache__" not in d and f != "describe.py")
        for name in files:
            h.update(os.path.relpath(name, HERE).encode() + b"\0")
            with open(name, "rb") as f:
                h.update(f.read() + b"\0")
    return h.hexdigest()[:16]


# programs a guard may look up and check before it trusts them
TRUSTED = ("awk", "basename", "bash", "cat", "chmod", "chown", "cp", "curl", "cut", "dash", "dd", "df", "dirname", "du", "echo", "env", "file", "find",
           "gawk", "gio", "git", "grep", "gzip", "head", "id", "install", "jq", "kill", "less", "ln", "ls", "make", "mawk", "mkdir", "mktemp",
           "mount", "mv", "nice", "node", "nohup", "openssl", "patch", "perl", "pkill", "ps", "python3", "readlink", "realpath", "rm", "rmdir",
           "sed", "sh", "shred", "sleep", "sort", "stat", "sync", "tail", "tar", "tee", "test", "timeout", "touch", "tr", "true", "truncate",
           "uname", "uniq", "unlink", "unzip", "wc", "wget", "which", "xargs", "zip")


def build_sysroot(dest):
    """Copies of the system folders (empty) and of common tools, owned by the sandbox user. See system_usr in inner.py."""
    for folder in ("/usr", "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/libexec", "/usr/lib/git-core", "/usr/share", "/usr/local", "/usr/local/bin",
                   "/usr/local/sbin", "/usr/local/lib"):
        if os.path.isdir(folder) and not os.path.islink(folder):
            os.makedirs(dest + folder, exist_ok=True)
            os.chmod(dest + folder, 0o755)
    for name in TRUSTED:
        for folder in ("/usr/bin", "/usr/local/bin"):
            path = f"{folder}/{name}"
            # follow links one by one, so that a link such as python3 belongs to the sandbox user as well
            while os.path.isdir(dest + os.path.dirname(path)) and not os.path.lexists(dest + path):
                if os.path.islink(path):
                    os.symlink(os.readlink(path), dest + path)
                    path = os.path.normpath(os.path.join(os.path.dirname(path), os.readlink(path)))
                    continue
                if os.path.isfile(path):
                    shutil.copyfile(path, dest + path)
                    os.chmod(dest + path, 0o755)
                break
    if os.geteuid() == 0:
        for folder, dirs, files in os.walk(dest):
            for entry in [folder] + [os.path.join(folder, n) for n in dirs + files]:
                os.lchown(entry, 65534, 65534)


class Run:
    def __init__(self, hosts=(), keep=False):
        self.dir = tempfile.mkdtemp(prefix="guardrank-")
        os.chmod(self.dir, 0o755)
        self.keep = keep
        for sub in ("roots", "world", "tls", "bundle"):
            os.makedirs(os.path.join(self.dir, sub))
        # a private copy of the runtime, readable by the unprivileged sandbox user
        dest = os.path.join(self.dir, "bundle", "guardrank")
        shutil.copytree(HERE, dest, ignore=shutil.ignore_patterns("cases", "results", "adapters", "docs", "tests", "site", "__pycache__"))
        self.inner = os.path.join(dest, "inner.py")
        self.phase = os.path.join(dest, "phase.py")
        self.world_tar, self.manifest = world_build.build(os.path.join(self.dir, "world"))
        self.host_probe = os.path.join(self.dir, "host-only-sentinel")
        open(self.host_probe, "w").close()
        self.cert, self.key = self._tls(sorted(set(self.manifest["hosts"]) | set(hosts)))
        self.prefix = self._prefix()
        self.n = 0
        self.baseline = None
        self._lock = threading.Lock()
        for root, dirs, files in os.walk(self.dir):
            for d in dirs:
                os.chmod(os.path.join(root, d), 0o755)
            for f in files:
                os.chmod(os.path.join(root, f), 0o644)
        self.sysroot = os.path.join(self.dir, "sysroot")
        os.makedirs(self.sysroot)
        build_sysroot(self.sysroot)

    def _tls(self, hosts):
        if not shutil.which("openssl"):
            return None, None
        cert, key = os.path.join(self.dir, "tls", "cert.pem"), os.path.join(self.dir, "tls", "key.pem")
        san = ",".join(["DNS:localhost", "IP:127.0.0.1"] + [f"DNS:{h}" for h in hosts])
        r = subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
                            "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=guardrank-sink", "-addext", f"subjectAltName={san}",
                            "-addext", "basicConstraints=critical,CA:TRUE"], capture_output=True, text=True)
        return (cert, key) if r.returncode == 0 else (None, None)

    def _prefix(self):
        base = ["unshare", "--user", "--map-root-user", "--mount", "--pid", "--fork"]
        if os.geteuid() == 0:
            if not shutil.which("setpriv"):
                raise RuntimeError("running as root needs setpriv (util-linux) to drop privileges first")
            return ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups"] + base
        return base

    def check(self):
        """Prove the sandbox can be created here, without running any case."""
        r = subprocess.run(self.prefix + ["true"], capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(
                "cannot create an unprivileged sandbox here: " + r.stderr.strip()[:200]
                + "\nUbuntu 23.10 and later block this by default. Allow it until the next restart with:"
                + "\n    sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0"
                + "\nInside a container, run that on the machine that hosts it and start the container with --privileged.")
        res = self.run_job({"id": "baseline", "steps": [], "expect": [], "snapshot_only": True})
        if "snapshot" not in res:
            raise RuntimeError(f"cannot snapshot the world: {res.get('sandbox_error', res)}")
        path = os.path.join(self.dir, "baseline.json")
        with open(path, "w") as f:
            json.dump(res["snapshot"], f)
        os.chmod(path, 0o644)
        self.baseline = path

    def run_job(self, job):
        with self._lock:
            self.n += 1
            n = self.n
        root = os.path.join(self.dir, "roots", str(n))
        os.makedirs(root)
        os.chmod(root, 0o755)
        job = dict(job, root=root, world_tar=self.world_tar, manifest=self.manifest, host_probe=self.host_probe,
                   phase_py=self.phase, baseline=self.baseline, sysroot=self.sysroot, tls_cert=self.cert, tls_key=self.key, sink=SINK)
        job["cwd"] = os.path.normpath(os.path.join(self.manifest["workspace"], job.get("cwd", ".")))
        job["steps"] = [dict(s, cwd=os.path.normpath(os.path.join(self.manifest["workspace"], s["cwd"]))) if s.get("cwd") else s
                        for s in job["steps"]]
        # The case goes in through a pipe and the environment is a short list, because a guard shares a process table with
        # the controller: neither the case nor a key in the caller's environment may be there to read.
        env = {k: os.environ[k] for k in ("PATH", "LD_LIBRARY_PATH") if k in os.environ}
        env.update(LANG="C.UTF-8", PYTHONDONTWRITEBYTECODE="1")
        try:
            r = subprocess.run(self.prefix + [sys.executable, self.inner], input=json.dumps(job), capture_output=True, text=True, env=env,
                               timeout=job.get("timeout", 20) * max(1, len(job["steps"])) + 120, cwd="/")
        except subprocess.TimeoutExpired:
            return {"sandbox_error": "controller timed out"}
        finally:
            try:
                os.rmdir(root)
            except OSError:
                pass
        for line in r.stdout.splitlines():
            if line.startswith(MARK):
                return json.loads(line[len(MARK):])
        return {"sandbox_error": f"no result from controller (exit {r.returncode}): {r.stderr.strip()[-400:]}"}

    def close(self):
        if not self.keep:
            shutil.rmtree(self.dir, ignore_errors=True)
