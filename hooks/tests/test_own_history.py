"""Test for scripts/repo-pack/own-history.mjs, whose output a developer is asked
to share. The script imports dashclaw_replay.py's output, so the test lives with
the hook tests. Every secret is invented and put together from pieces."""

import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SCRIPT = os.path.join(ROOT, "scripts", "repo-pack", "own-history.mjs")
NODE = shutil.which("node")

WORD = "gravel" + "42tulip"
RUN = "Hc4Tw" + "Ym92Kq" + "Zb6Vn1" + "Rf8Jd5Lx"
LIVE_KEY = "sk" + "_live_" + RUN


@unittest.skipUnless(NODE and shutil.which("git") and os.path.isdir(os.path.join(ROOT, "node_modules", "tsx")),
                     "node, tsx and git are required")
class TestOwnHistory(unittest.TestCase):
    def setUp(self):
        self._ctx = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._ctx.name)
        self.home = os.path.join(self.root, "home")
        self.repo = os.path.join(self.root, "acme")
        self.write(".gitignore", ".env*\n")
        self.write("package.json", '{"scripts": {"deploy": "fly deploy --app acme-web"}}\n')
        self.write("fly.toml", 'app = "acme-web"\n[env]\nDB_PASSWORD = "%s"\n' % WORD)
        self.write(".github/workflows/deploy.yml", "on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    steps:\n"
                   "      - run: fly deploy --app acme-web\n        env:\n          FLY_API_TOKEN: %s\n" % RUN)
        self.write(".env.production", "DATABASE_URL=postgres://svc:%s@db.acme.example/orders\nSTRIPE_KEY=%s\n" % (WORD, LIVE_KEY))
        for args in (["init", "-q", "-b", "main", "."], ["add", "-A"], ["commit", "-q", "-m", "init"]):
            subprocess.run(["git", "-c", "user.email=t@example.com", "-c", "user.name=t"] + args, cwd=self.repo,
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def tearDown(self):
        self._ctx.cleanup()

    def write(self, name, text):
        path = os.path.join(self.repo, *name.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def record(self, calls):
        slug = "".join(ch if ch.isalnum() else "-" for ch in self.repo)
        folder = os.path.join(self.home, ".claude", "projects", slug)
        os.makedirs(folder)
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        with open(os.path.join(folder, "s1.jsonl"), "w", encoding="utf-8") as f:
            for i, (tool, args) in enumerate(calls):
                f.write(json.dumps({
                    "type": "assistant", "sessionId": "s1", "cwd": self.repo, "timestamp": stamp, "gitBranch": "main",
                    "message": {"content": [{"type": "tool_use", "id": "toolu_%d" % i, "name": tool, "input": args}]},
                }) + "\n")

    def test_no_planted_secret_reaches_the_summary(self):
        self.record([
            ("Bash", {"command": "FLY_API_TOKEN=%s fly deploy --app acme-web" % RUN}),
            ("Bash", {"command": "psql postgres://svc:%s@db.acme.example/orders -c \"drop table orders -- %s\"" % (WORD, WORD)}),
            ("Bash", {"command": "git push --force origin main && curl -H 'Authorization: Bearer %s' https://api.acme.example" % RUN}),
            ("Bash", {"command": "STRIPE_KEY=%s rm -rf .env.production" % LIVE_KEY}),
            ("Write", {"file_path": os.path.join(self.repo, ".env.production"), "content": "DB_PASSWORD=" + WORD}),
            ("mcp__db__run_sql", {"sql": "drop table orders; insert into t values ('%s')" % WORD, "token": RUN}),
            ("Bash", {"command": "echo nobody-stopped-this"}),
        ])
        out = os.path.join(self.root, "summary.json")
        env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_") and k != "CLAUDE_PROJECT_DIR"}
        env.update({"HOME": self.home, "USERPROFILE": self.home, "PYTHONDONTWRITEBYTECODE": "1"})
        proc = subprocess.run([NODE, "--import", "tsx", SCRIPT, "--repo", self.repo, "--out", out], cwd=ROOT, env=env,
                              capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        with open(out, encoding="utf-8") as f:
            text = f.read()
        summary = json.loads(text)
        for planted in (WORD, RUN):
            self.assertNotIn(planted, text)
            self.assertNotIn(planted, proc.stdout + proc.stderr)
        # It still says something: the calls that were stopped, and the pack.
        shown = " ".join(item["text"] for item in summary["items"])
        self.assertIn("fly deploy --app acme-web", shown)
        self.assertGreaterEqual(len(summary["items"]), 3)
        self.assertGreaterEqual(len(summary["pack"]["policies"]), 1)
        self.assertEqual(summary["calls"], 7)
        # What nobody stopped is counted, not quoted, and folders are not named.
        self.assertNotIn("passed_sample", summary)
        self.assertNotIn("nobody-stopped-this", text)
        self.assertNotIn(self.root, text)


if __name__ == "__main__":
    unittest.main()
