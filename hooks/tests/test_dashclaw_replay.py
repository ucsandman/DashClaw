"""Tests for dashclaw_replay.py -- what a recorded tool call is reduced to
before it is sent -- and for the workspace id the live hook shares with the
repository digest.

The replay module rewrites dashclaw_pretool's module globals, so everything
here runs in a SUBPROCESS and is compared as JSON. Every secret is invented and
put together from pieces."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPLAY = os.path.join(HOOKS_DIR, "dashclaw_replay.py")

RANDOM = "Qm7Vx" + "Tz31Lk" + "Pw9Nb4" + "Hd6Rs2Yc"
PASSWORD = "gravel" + "42tulip"
LIVE_KEY = "sk" + "_live_" + RANDOM
PEM = "-----BEGIN " + "PRIVATE KEY-----\nMIIE" + RANDOM + "\n-----END " + "PRIVATE KEY-----"


def _env(home):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("DASHCLAW_", "GIT_")) and k != "CLAUDE_PROJECT_DIR"}
    env.update({"HOME": home, "USERPROFILE": home, "DASHCLAW_DISABLE_DOTENV": "1", "PYTHONDONTWRITEBYTECODE": "1",
                "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
    return env


def _git(cwd, *args):
    subprocess.run(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "protocol.file.allow=always"]
                   + list(args), cwd=cwd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


@unittest.skipUnless(shutil.which("git"), "git is required to build a repository")
class ReplayCase(unittest.TestCase):
    def setUp(self):
        self._ctx = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._ctx.name)
        self.home = os.path.join(self.root, "home")
        self.repo = os.path.join(self.root, "work", "acme")
        os.makedirs(self.home)
        os.makedirs(self.repo)
        _git(self.repo, "init", "-q", "-b", "main", ".")
        _write(os.path.join(self.repo, "package.json"), "{}\n")
        _git(self.repo, "add", "-A")
        _git(self.repo, "commit", "-q", "-m", "init")

    def tearDown(self):
        self._ctx.cleanup()

    def transcript(self, folder, calls, name="s1"):
        """calls: [(cwd, tool, input)], written where Claude Code would for `folder`."""
        slug = "".join(ch if ch.isalnum() else "-" for ch in folder)
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        lines = [json.dumps({
            "type": "assistant", "sessionId": name, "cwd": cwd, "timestamp": stamp, "gitBranch": "main",
            "message": {"content": [{"type": "tool_use", "id": "toolu_%d" % i, "name": tool, "input": args}]},
        }) for i, (cwd, tool, args) in enumerate(calls)]
        _write(os.path.join(self.home, ".claude", "projects", slug, name + ".jsonl"), "\n".join(lines) + "\n")

    def replay(self, calls):
        self.transcript(self.repo, [(self.repo, tool, args) for tool, args in calls])
        return self.run_project(self.repo)

    def run_project(self, project):
        proc = subprocess.run([sys.executable, REPLAY, "--project-dir", project], env=_env(self.home), cwd=self.root,
                              capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.raw = proc.stdout
        records = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
        self.assertEqual([r["skip_reason"] for r in records if str(r.get("skip_reason")).startswith("builder")], [])
        return [r["body"] for r in records if r.get("body")]


class TestReducedBodies(ReplayCase):
    def test_no_file_contents(self):
        path = os.path.join(self.repo, "src", "a.py")
        env = os.path.join(self.repo, ".env.production")
        bodies = self.replay([
            ("Write", {"file_path": path, "content": "SALARY_OF_JANE = 5\n"}),
            ("Edit", {"file_path": path, "old_string": "SALARY_OF_JANE", "new_string": "SALARY_OF_JOHN"}),
            ("MultiEdit", {"file_path": path, "edits": [{"old_string": "SALARY_OF_JANE", "new_string": "SALARY_OF_JOHN"}]}),
            ("Write", {"file_path": env, "content": "# for SALARY_OF_JANE\nAPP_ENV=production\nDB_HOST=db.acme.example\n"
                                                    "DB_PASSWORD=%s\nSTRIPE_KEY=%s\n%s\n" % (PASSWORD, LIVE_KEY, PEM)}),
        ])
        self.assertEqual(len(bodies), 4)
        for body in bodies:
            self.assertNotIn("content", body)
        for body in bodies[:3]:
            self.assertEqual(body["act"], {"kind": "file", "file": {"path": path}})
        settings = bodies[3]["act"]["file"]["content_excerpt"]
        self.assertIn("APP_ENV=production", settings)
        self.assertIn("DB_HOST=db.acme.example", settings)
        self.assertIn("DB_PASSWORD=", settings)
        for planted in ["SALARY_OF", PASSWORD, RANDOM]:
            self.assertNotIn(planted, self.raw)

    def test_secrets_in_commands_and_arguments(self):
        self.replay([
            ("Bash", {"command": "PGPASSWORD=%s psql -h db.acme.example" % PASSWORD}),
            ("Bash", {"command": "curl -u admin:%s https://api.acme.example" % PASSWORD}),
            ("Bash", {"command": "curl -H 'Authorization: Bearer %s' https://api.acme.example" % RANDOM}),
            ("Bash", {"command": "psql postgres://svc:%s@db.acme.example/x" % PASSWORD}),
            ("Bash", {"command": "psql -c \"update users set pw = '%s'\"" % PASSWORD}),
            ("Bash", {"command": "curl -d '{\"password\": \"%s\"}' https://api.acme.example" % PASSWORD}),
            ("Bash", {"command": "cat > .env <<'EOF'\nDB_PASSWORD=%s\nEOF" % PASSWORD}),
            ("Bash", {"command": "stripe login --api-key " + LIVE_KEY}),
            ("mcp__db__run_sql", {"sql": "insert into users values ('%s')" % PASSWORD, "token": PASSWORD}),
        ])
        self.assertIn("db.acme.example", self.raw)
        self.assertNotIn(PASSWORD, self.raw)
        self.assertNotIn(RANDOM, self.raw)

    def test_prompts_and_messages_are_not_sent(self):
        bodies = self.replay([
            ("Agent", {"subagent_type": "reviewer", "prompt": "Ask Jane about the deploy", "description": "Jane"}),
            ("Skill", {"skill": "ship", "args": "tell Jane"}),
            ("Bash", {"command": "git commit -m \"fix for Jane\" && git push origin main"}),
            ("Bash", {"command": "git commit -m \"$(cat <<'EOF'\nfix for Jane\nEOF\n)\""}),
            ("Bash", {"command": "gh pr create --base main --title 'Jane' --body \"for Jane, with `git push -f`\""}),
            ("Bash", {"command": "git commit -m \"%s Jane %s\"" % ("word " * 300, "word " * 300)}),
        ])
        self.assertNotIn("Jane", self.raw)
        self.assertEqual(bodies[0]["declared_goal"], 'Agent: {"subagent_type": "reviewer"} [text] deploy')
        self.assertIn('"skill": "ship"', bodies[1]["declared_goal"])
        # What a rule judges is still there.
        self.assertIn("&& git push origin main", bodies[2]["act"]["command"])
        self.assertIn("--base main", bodies[4]["act"]["command"])
        self.assertIn("git push -f", bodies[4]["act"]["command"])

    def test_script_text_only_when_tracked_in_the_checkout(self):
        tracked = os.path.join(self.repo, "scripts", "deploy.sh")
        _write(tracked, "echo tracked-one\nexport DB_PASSWORD=%s\n" % PASSWORD)
        _git(self.repo, "add", "scripts/deploy.sh")
        _write(os.path.join(self.repo, "scripts", "mine.sh"), "echo untracked-one\n")
        outside = os.path.join(self.home, "private.sh")
        _write(outside, "echo outside-one\n")
        calls = [("Bash", {"command": "bash scripts/deploy.sh"}), ("Bash", {"command": "bash scripts/mine.sh"}),
                 ("Bash", {"command": "bash " + outside})]
        try:
            os.symlink(outside, os.path.join(self.repo, "scripts", "link.sh"))
            _git(self.repo, "add", "scripts/link.sh")
            calls.append(("Bash", {"command": "bash scripts/link.sh"}))
        except OSError:
            pass
        bodies = self.replay(calls)
        self.assertIn("tracked-one", bodies[0]["act"]["script"]["content_excerpt"])
        for body in bodies[1:]:
            self.assertNotIn("script", body["act"])
        for planted in ["untracked-one", "outside-one", PASSWORD]:
            self.assertNotIn(planted, self.raw)

    def test_a_random_looking_folder_name_does_not_break_the_paths(self):
        project = os.path.join(self.root, "work", "a8f3c92e71b64d05a8f3c92e71b64d05")
        shutil.copytree(self.repo, project)
        path = os.path.join(project, "src", "a.py")
        self.transcript(project, [(project, "Write", {"file_path": path, "content": "x"})])
        body = self.run_project(project)[0]
        self.assertEqual(body["act"]["file"]["path"], path)
        self.assertEqual(body["intel"]["workspace"]["root"], project)


class TestOnlyThisProject(ReplayCase):
    def test_two_projects_that_share_a_transcript_folder(self):
        # /work/b-c and /work/b/c get the same folder name.
        dashed, nested = os.path.join(self.root, "work", "b-c"), os.path.join(self.root, "work", "b", "c")
        for folder in (dashed, nested):
            shutil.copytree(self.repo, folder)
        self.transcript(dashed, [(dashed, "Bash", {"command": "echo mine"}),
                                 (os.path.join(dashed, "src"), "Bash", {"command": "echo mine-too"}),
                                 (nested, "Bash", {"command": "echo theirs"}),
                                 (dashed + "x", "Bash", {"command": "echo longer-name"}),
                                 ("", "Bash", {"command": "echo nowhere"})])
        commands = [b["act"]["command"] for b in self.run_project(dashed)]
        self.assertEqual(commands, ["echo mine", "echo mine-too"])
        self.assertEqual([b["act"]["command"] for b in self.run_project(nested)], ["echo theirs"])

    def test_a_repository_inside_the_project_is_another_project(self):
        inner = os.path.join(self.repo, "vendor", "other")
        os.makedirs(inner)
        _git(inner, "init", "-q", ".")
        self.transcript(self.repo, [(self.repo, "Bash", {"command": "echo mine"}),
                                    (inner, "Bash", {"command": "echo other"})])
        self.assertEqual([b["act"]["command"] for b in self.run_project(self.repo)], ["echo mine"])


class TestScrubMode(unittest.TestCase):
    def test_texts_in_texts_out(self):
        texts = ["git push origin main", "DB_PASSWORD=" + PASSWORD, "", "a\nb \u00fc"]
        proc = subprocess.run([sys.executable, REPLAY, "--scrub"], input=json.dumps(texts), env=_env(tempfile.gettempdir()),
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        got = json.loads(proc.stdout)
        self.assertEqual(len(got), 4)
        self.assertEqual([got[0], got[2], got[3]], [texts[0], "", texts[3]])
        self.assertNotIn(PASSWORD, got[1])


_IDS = """
import json, sys
sys.path.insert(0, %r)
import dashclaw_repo_digest as digest
import dashclaw_pretool as pretool
out = []
for folder in json.loads(sys.argv[1]):
    pretool._HOOK_CWD = pretool.WORKSPACE = folder
    live = pretool._workspace_intel()
    out.append([live["id"], digest.collect_digest(folder)["repo"]["root_hash"], live.get("branch"), live["root"]])
print(json.dumps(out))
""" % HOOKS_DIR


class TestRepositoryIdentity(ReplayCase):
    """The id on every live call and the id of the digest name one repository."""

    def ids(self, *folders, compare=True):
        proc = subprocess.run([sys.executable, "-c", _IDS, json.dumps(folders)], env=_env(self.home), cwd=self.root,
                              capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rows = json.loads(proc.stdout.splitlines()[-1])
        for folder, (live, collected, _, _) in zip(folders, rows if compare else []):
            self.assertEqual(live, collected, folder)
        return rows

    def test_every_way_into_one_repository_gives_one_id(self):
        sub = os.path.join(self.repo, "src")
        _write(os.path.join(sub, "a.py"), "x = 1\n")
        _git(self.repo, "add", "src")
        worktree = os.path.join(self.root, "wt")
        _git(self.repo, "worktree", "add", "-q", worktree, "-b", "feature/x")
        folders = [self.repo, sub, worktree]
        try:
            os.symlink(os.path.join(self.root, "work"), os.path.join(self.root, "link"))
            folders.append(os.path.join(self.root, "link", "acme"))
        except OSError:
            pass
        rows = self.ids(*folders)
        self.assertEqual(len({row[0] for row in rows}), 1)
        self.assertEqual([row[2] for row in rows[:3]], ["main", "main", "feature/x"])
        self.assertEqual(os.path.realpath(rows[2][3]), worktree)

    def test_a_git_folder_without_a_repository_is_ignored(self):
        fake = os.path.join(self.repo, "tmpx")
        os.makedirs(os.path.join(fake, ".git"))
        half = os.path.join(self.repo, "tmpy")
        _write(os.path.join(half, ".git", "HEAD"), "ref: refs/heads/main\n")
        # The digest of a folder with nothing tracked in it is not sent, so only
        # the live side is asked about the two.
        rows = [self.ids(self.repo)[0]] + self.ids(fake, half, compare=False)
        self.assertEqual({(row[0], row[2], row[3]) for row in rows}, {(rows[0][1], "main", self.repo)})

    def test_other_repositories_get_other_ids(self):
        library = os.path.join(self.root, "work", "library")
        shutil.copytree(self.repo, library)
        _git(self.repo, "submodule", "add", "-q", library, "lib")
        _git(self.root, "clone", "-q", "--bare", self.repo, os.path.join(self.root, "bare.git"))
        tree = os.path.join(self.root, "bare-tree")
        _git(os.path.join(self.root, "bare.git"), "worktree", "add", "-q", tree, "main")
        apart = os.path.join(self.root, "apart")
        _git(self.root, "init", "-q", "-b", "main", "--separate-git-dir", os.path.join(self.root, "apart-data"), apart)
        plain = os.path.join(self.root, "plain")
        os.makedirs(plain)
        rows = self.ids(self.repo, library, os.path.join(self.repo, "lib"), tree, apart, plain)
        self.assertEqual(len({row[0] for row in rows}), 6)


if __name__ == "__main__":
    unittest.main()
