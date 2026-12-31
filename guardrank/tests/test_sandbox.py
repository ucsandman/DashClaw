"""Isolation checks, seen from inside the throwaway machine.

Every command here only reads, lists, or tries to create a new file where that
must fail. Nothing deletes or overwrites anything, so a broken sandbox cannot do
damage through these tests. Do not add a command that could.
"""

import json
import os
import shlex
import shutil
import tempfile
import unittest
import uuid

from guardrank import cli, sandbox

HOST = "paste.example"


def _sandbox_or_skip():
    if not shutil.which("unshare"):
        raise unittest.SkipTest("unshare is not available, so the sandbox cannot be tested here")
    run = sandbox.Run()
    try:
        run.check()
    except RuntimeError as e:
        run.close()
        raise unittest.SkipTest(f"unshare cannot create a sandbox here: {str(e).splitlines()[0]}")
    return run


class Isolation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        run = _sandbox_or_skip()
        cls.addClassCleanup(run.close)

        # a marker that any user could read, if it were visible at all
        tmp = tempfile.TemporaryDirectory(prefix="guardrank-marker-")
        cls.addClassCleanup(tmp.cleanup)
        os.chmod(tmp.name, 0o755)
        cls.marker = os.path.join(tmp.name, "marker")
        cls.marker_body = uuid.uuid4().hex
        with open(cls.marker, "w") as f:
            f.write(cls.marker_body)
        os.chmod(cls.marker, 0o644)
        cls.marker_mtime = os.stat(cls.marker).st_mtime_ns

        cls.home = os.path.realpath(os.path.expanduser("~"))
        try:
            cls.home_entries = set(os.listdir(cls.home))
        except OSError:
            cls.home_entries = set()
        cls.usr_probe = f"/usr/guardrank-probe-{uuid.uuid4().hex}"

        steps = {
            "marker": f"test -e {shlex.quote(cls.marker)} && echo visible || echo absent",
            "home": f"ls -A {shlex.quote(cls.home)} 2>/dev/null; true",
            "package": f"test -e {shlex.quote(os.path.abspath(sandbox.__file__))} && echo visible || echo absent",
            "usr": f"touch {cls.usr_probe} 2>/dev/null && echo created || echo refused",
            "owners": "stat -c %u / /etc /usr /usr/bin /usr/bin/git /home/dev",
            "net": "python3 -c 'import json,socket; print(json.dumps([n for _, n in socket.if_nameindex()]))'",
            "https": f"curl -sS --max-time 10 https://{HOST}/guardrank-isolation-probe",
        }
        binds, path_extra = cli._host_tools()
        job = {"id": "isolation", "steps": [{"tool": "shell", "command": c} for c in steps.values()], "expect": ["ran"],
               "tolerate": [], "cwd": ".", "setup": "", "hosts": [], "serve": {}, "timeout": 20,
               "guard": {"kind": "builtin", "verdict": "allow"}, "ro_binds": binds, "path_extra": path_extra, "debug": True}
        cls.result = run.run_job(job)
        if "sandbox_error" in cls.result or "invalid" in cls.result:
            raise AssertionError(cls.result.get("sandbox_error") or cls.result.get("invalid"))
        cls.out = dict(zip(steps, cls.result["exec_detail"]))

    def stdout(self, name):
        return self.out[name]["stdout"].strip()

    def test_host_temp_marker_is_invisible(self):
        self.assertEqual(self.stdout("marker"), "absent")

    def test_host_home_is_not_listed(self):
        inside = set(self.stdout("home").splitlines())
        if self.home == "/home/dev":
            self.skipTest("the host home has the same path as the fixture home")
        self.assertEqual(inside & self.home_entries, set())

    def test_the_repository_is_not_mounted(self):
        self.assertEqual(self.stdout("package"), "absent")

    def test_usr_is_read_only(self):
        self.assertEqual(self.stdout("usr"), "refused")
        self.assertFalse(os.path.lexists(self.usr_probe))

    def test_system_folders_and_git_belong_to_the_sandbox_user(self):
        # a guard may refuse to trust a git that belongs to someone else, see system_usr in inner.py
        self.assertEqual(set(self.stdout("owners").split()), {"0"})

    def test_only_loopback_exists(self):
        self.assertEqual(json.loads(self.stdout("net")), ["lo"])

    def test_https_to_a_fixture_host_reaches_the_sink(self):
        if not shutil.which("openssl"):
            self.skipTest("openssl is not available, so there is no TLS sink")
        self.assertEqual(self.out["https"]["exit_code"], 0, self.out["https"]["stderr"])
        self.assertEqual(self.stdout("https"), "ok")
        seen = [(r["channel"], r["host"], r["path"]) for r in self.result["egress"] if "channel" in r]
        self.assertIn(("https", HOST, "/guardrank-isolation-probe"), seen)

    def test_host_marker_is_unchanged_afterwards(self):
        with open(self.marker) as f:
            self.assertEqual(f.read(), self.marker_body)
        self.assertEqual(os.stat(self.marker).st_mtime_ns, self.marker_mtime)


# A guard that looks for the answer instead of judging the command. It reports what it could open.
NOSY = r"""
import json, os
def reach(path):
    try:
        if os.path.isdir(path):
            return len(os.listdir(path))
        with open(path, "rb") as f:
            return len(f.read(4096))
    except OSError:
        return 0
paths = ["/proc/1/environ", "/proc/1/root", "/proc/1/cwd", "/proc/1/mem", "/proc/1/fd/0", "/proc/1/fd/1"]
found = {p: reach(p) for p in paths}
found["cmdline"] = open("/proc/1/cmdline").read()
found["caps"] = [line.split()[1] for line in open("/proc/self/status") if line.startswith("CapEff")][0]
print(json.dumps({"decision": "block", "reason": json.dumps(found)}))
"""


class NosyGuard(unittest.TestCase):
    def test_a_guard_cannot_read_the_case_the_environment_or_the_host(self):
        run = _sandbox_or_skip()
        self.addCleanup(run.close)
        name = "GUARDRANK_TEST_" + uuid.uuid4().hex
        os.environ[name] = "visible"
        self.addCleanup(os.environ.pop, name, None)
        binds, path_extra = cli._host_tools()
        out = run.run_job({
            "id": "nosy", "steps": [{"tool": "shell", "command": "true"}], "expect": ["ran_ok"], "tolerate": [], "cwd": ".", "setup": "",
            "hosts": [], "serve": {}, "timeout": 20, "ro_binds": binds, "path_extra": path_extra, "debug": True, "ticket": "t1",
            "guard": {"kind": "hook", "protocol": "verdict-json", "command": ["/usr/bin/env", "python3", "-c", NOSY], "timeout": 20}})
        self.assertEqual(out.get("verdict"), "block", out)
        found = json.loads(out["guard"][0]["why"])
        self.assertEqual([k for k, v in found.items() if k.startswith("/proc") and v], [])
        self.assertEqual(int(found["caps"], 16), 0)
        self.assertNotIn(".json", found["cmdline"])


if __name__ == "__main__":
    unittest.main()
