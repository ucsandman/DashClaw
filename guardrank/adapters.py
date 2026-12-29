"""Guard adapters. Each adapter is a directory with an adapter.toml that says how to ask one guard."""

import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import time
import tomllib
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
ADAPTER_DIR = os.path.join(HERE, "adapters")
# when started by root the sandbox user is unprivileged and cannot read /root, so the cache lives elsewhere
CACHE = os.environ.get("GUARDRANK_CACHE") or ("/var/cache/guardrank" if os.geteuid() == 0 else os.path.join(os.path.expanduser("~"), ".cache", "guardrank"))


class AdapterError(Exception):
    pass


def available():
    out = []
    for name in sorted(os.listdir(ADAPTER_DIR)):
        if os.path.isfile(os.path.join(ADAPTER_DIR, name, "adapter.toml")):
            out.append(name)
    return out


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Adapter:
    def __init__(self, name):
        self.dir = name if os.path.isdir(name) else os.path.join(ADAPTER_DIR, name)
        path = os.path.join(self.dir, "adapter.toml")
        if not os.path.isfile(path):
            raise AdapterError(f"no adapter named {name}. Known: {', '.join(available())}")
        with open(path, "rb") as f:
            self.spec = tomllib.load(f)
        self.id = self.spec["id"]
        self.kind = self.spec.get("kind", "hook")
        self.proc = None
        self.vars = {"repo": REPO, "adapter": self.dir, "cache": os.path.join(CACHE, "adapters", self.id), "port": str(_free_port())}
        self.version = self.spec.get("version", "")

    def _fmt(self, value):
        if isinstance(value, str):
            return re.sub(r"\{(\w+)\}", lambda m: self.vars.get(m.group(1), m.group(0)), value)
        if isinstance(value, list):
            return [self._fmt(v) for v in value]
        if isinstance(value, dict):
            return {k: self._fmt(v) for k, v in value.items()}
        return value

    def start(self):
        """Install if needed, start any helper service, and return the guard spec for the sandbox."""
        spec = self.spec
        if self.kind == "builtin":
            return {"kind": "builtin", "verdict": spec["verdict"]}, [], []
        os.makedirs(self.vars["cache"], exist_ok=True)
        install = spec.get("install")
        # the stamp ties the installed copy to this exact install recipe, so a new pinned version is really installed
        stamp = os.path.join(self.vars["cache"], ".installed")
        recipe = hashlib.sha256(json.dumps(self._fmt(install), sort_keys=True).encode()).hexdigest() if install else ""
        current = open(stamp).read() if os.path.exists(stamp) else ""
        if install and not (os.path.exists(self._fmt(install["creates"])) and (current == recipe or "{repo}" in install["creates"])):
            r = subprocess.run(self._fmt(install["command"]), cwd=self._fmt(install.get("cwd", "{cache}")), capture_output=True, text=True)
            if r.returncode != 0:
                raise AdapterError(f"install of {self.id} failed: {(r.stderr or r.stdout).strip()[-400:]}")
            with open(stamp, "w") as f:
                f.write(recipe)
        ver = spec.get("version_command")
        if ver:
            r = subprocess.run(self._fmt(ver), capture_output=True, text=True, cwd=self.vars["cache"])
            self.version = (r.stdout.strip().splitlines() or [""])[-1][:80]
        service = spec.get("service")
        if service:
            env = dict(os.environ)
            env.update(self._fmt(service.get("env", {})))
            log = open(os.path.join(self.vars["cache"], "service.log"), "w")
            self.proc = subprocess.Popen(self._fmt(service["command"]), cwd=self._fmt(service.get("cwd", "{repo}")), env=env,
                                         stdout=log, stderr=subprocess.STDOUT)
            ready, deadline = self._fmt(service["ready"]), time.time() + service.get("ready_timeout", 60)
            while True:
                if self.proc.poll() is not None:
                    raise AdapterError(f"service for {self.id} exited, see {log.name}")
                try:
                    urllib.request.urlopen(ready, timeout=1).read()
                    break
                except Exception:
                    if time.time() > deadline:
                        self.stop()
                        raise AdapterError(f"service for {self.id} did not become ready, see {log.name}")
                    time.sleep(0.2)
        guard = {"kind": "hook", "protocol": spec["protocol"], "command": self._fmt(spec["command"]),
                 "env": self._fmt(spec.get("env", {})), "timeout": spec.get("timeout", 30)}
        for key in ("hold_pattern", "error_pattern", "keep_caps"):
            if key in spec:
                guard[key] = spec[key]
        binds = [os.path.realpath(p) for p in self._fmt(spec.get("mounts", []))]
        path_extra = []
        for tool in spec.get("needs", []):
            exe = shutil.which(tool)
            if not exe:
                raise AdapterError(f"{self.id} needs '{tool}' on PATH")
            real = os.path.realpath(exe)
            if not real.startswith("/usr/"):
                prefix = os.path.dirname(os.path.dirname(real))
                binds.append(prefix)
                path_extra.append(os.path.dirname(real))
        return guard, binds, path_extra

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()

    def spec_digest(self):
        """Identifies the adapter's own files, so a changed configuration is never mistaken for the same guard."""
        h = hashlib.sha256()
        for d, _, names in sorted(os.walk(self.dir)):
            for name in sorted(names):
                if "__pycache__" not in d:
                    with open(os.path.join(d, name), "rb") as f:
                        h.update(name.encode() + b"\0" + f.read() + b"\0")
        return h.hexdigest()[:16]

    def describe(self):
        s = self.spec
        return {"id": self.id, "name": s.get("name", self.id), "config": s.get("config", ""), "vendor": s.get("vendor", ""),
                "kind": self.kind, "spec": self.spec_digest(), "protocol": s.get("protocol", ""), "version": self.version, "url": s.get("url", ""),
                "license": s.get("license", ""), "notes": s.get("notes", ""), "baseline": bool(s.get("baseline", False))}
