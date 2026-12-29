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


if __name__ == "__main__":
    unittest.main()
