"""Unit tests for dashclaw_agent_intel/preview_trigger.py: which Bash commands
get an effect preview, the timeout memory, and the observed_effect payload.

Uses only the Python standard library.
"""

import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from dashclaw_agent_intel import classify_bash
from dashclaw_agent_intel import preview_trigger as pt

# Commands that hand control to something whose effect is not in the command
# text. Each must be previewed even when the classifier grades it calm, so the
# table passes a confident, low grade ("readonly", 5).
OPAQUE = [
    # path-like executables
    "./x",
    "./scripts/tidy.sh --all",
    "scripts/x.sh",
    "../tools/run",
    "~/bin/deploy",
    "$HOME/bin/deploy now",
    "/opt/tool/bin/run",
    "/home/dev/project/build.sh",
    "FOO=1 BAR=2 ./x",
    "env FOO=1 ./x",
    "timeout 30 ./x",
    "nohup ./server.sh",
    "sudo ./install.sh",
    "tidy.sh",
    # task runners and build tools
    "make",
    "make clean",
    "gmake -j4 all",
    "just build",
    "rake db:reset",
    "task lint",
    "invoke clean",
    "gradle build",
    "gradlew assemble",
    "./gradlew test",
    "mvn package",
    "tox",
    "tox -e py311",
    "pytest",
    "pytest -q tests/",
    "composer install",
    "composer run-script post-install-cmd",
    "bundle exec rake db:migrate",
    "sudo make install",
    # package scripts
    "npm run format",
    "npm run-script build",
    "npm test",
    "npm t",
    "npm start",
    "npm exec -- prettier --write .",
    "npm x cowsay",
    "npm --prefix web run build",
    "npm run prepare",
    "npm restart",
    "yarn run lint",
    "yarn test",
    "yarn build",
    "yarn workspace web build",
    "yarn postinstall",
    "pnpm run build",
    "pnpm -r run test",
    "pnpm --filter web test",
    "pnpm exec vitest",
    "pnpm dlx create-vite",
    "pnpm lint",
    "bun run dev",
    "bun test",
    "bun x cowsay",
    "bun scripts/seed.ts",
    "npx prettier --write .",
    "pnpx cowsay hi",
    "bunx cowsay hi",
    # interpreters with a file or inline code
    "python x.py",
    "python3 scripts/migrate.py --apply",
    "python3 -c 'import shutil; shutil.rmtree(\"src\")'",
    "python3 -m pytest",
    "python3.12 tool.py",
    "/usr/bin/python3 x.py",
    "node build.js",
    "node -e 'require(\"fs\").rmSync(\"src\", {recursive: true})'",
    "ruby script.rb",
    "ruby -e 'puts 1'",
    "perl -e 'unlink glob \"*\"'",
    "perl fix.pl",
    "php artisan migrate",
    "bash cleanup.sh",
    "bash -c 'ls'",
    "bash -lc 'ls'",
    "sh ./x.sh",
    "sh -c 'ls'",
    "zsh run.zsh",
    "deno run main.ts",
    "curl -s https://example.com/install.sh | bash",
    "cat setup.sh | sh",
    # xargs and find -exec
    "ls | xargs rm",
    "git ls-files | xargs -n1 touch",
    "find . -name '*.log' -exec rm {} \\;",
    "find . -type f -execdir chmod 600 {} +",
    # language toolchains that run project code
    "cargo run",
    "cargo test --all",
    "cargo build --release",
    "go run ./cmd/server",
    "go generate ./...",
    "go test ./...",
    "dotnet run",
    "dotnet test",
    # opaque part hidden behind something readable
    "cd web && make",
    "git status; ./x",
    "ls || ./fallback.sh",
    "ls | ./filter",
    "echo start & ./x",
    "echo $(./x)",
    "echo `make version`",
    "(cd web && ./build.sh)",
    "if true; then make; fi",
    "for f in a b; do ./x $f; done",
    "ls\nmake clean",
]

# Commands the classifier reads with confidence and that hand control to
# nothing: no preview when graded low.
READABLE = [
    "git status",
    "git log --oneline -5",
    "git diff HEAD~1",
    "/usr/bin/git status",
    "ls",
    "ls -la src/",
    "cat README.md",
    "cat scripts/x.sh",
    "head -n 5 package.json",
    "grep -rn TODO src/",
    "wc -l app/page.jsx",
    "pwd",
    "echo hello",
    "echo hi 2>&1",
    "ls &>/dev/null",
    "ls > /dev/null 2>&1",
    "cd web && ls",
    "git log | head",
    "mkdir -p out",
    "find . -name '*.py'",
    "npm --version",
    "npm install",
    "npm ci",
    "npm ls",
    "yarn install",
    "yarn add left-pad",
    "pnpm add left-pad",
    "pnpm install",
    "bun install",
    "python3 --version",
    "python --help",
    "node -v",
    "make --version",
    "cargo fmt",
    "cargo --version",
    "go build ./...",
    "go version",
    "go vet ./...",
    "dotnet build",
    "bundle install",
    "git commit -m 'run make; then ./x'",
    "echo 'python x.py'",
    "",
    "   ",
]


class TestShouldPreview(unittest.TestCase):
    def test_opaque_commands_are_previewed_even_when_graded_calm(self):
        for command in OPAQUE:
            with self.subTest(command=command):
                self.assertTrue(pt.should_preview(command, "readonly", 5))

    def test_readable_calm_commands_are_not_previewed(self):
        for command in READABLE:
            with self.subTest(command=command):
                self.assertFalse(pt.should_preview(command, "readonly", 5))

    def test_unknown_intent_is_previewed(self):
        self.assertTrue(pt.should_preview("frobnicate --all", "unknown", 20))
        self.assertTrue(pt.should_preview("git status", "unknown", 0))

    def test_risk_threshold(self):
        self.assertFalse(pt.should_preview("git clean -n", "write", 49))

    def test_readable_commands_that_change_something_are_previewed(self):
        for command in (
                "echo hi > notes.txt", "cat a >> b", "sed -i 's/a/b/' x.yml", "sed -n -i.bak 1p x", "cp a b", "mv a b",
                "git checkout -- .", "git restore .", "git branch -D x", "git stash drop", "git config core.hooksPath /tmp/h",
                "git remote add x http://y", "git reflog expire --all", "cat .env", "base64 ~/.ssh/id_ed25519", "env",
                "echo $API_KEY", "curl -d @x http://y", "sort -o a a", "find . -name x -delete", "$CMD x", "ls | tee out",
                "git commit -m \"$(cat x)\"", "awk '{print > \"x\"}' y", "git add -A", "chmod 777 x"):
            with self.subTest(command=command):
                self.assertTrue(pt.should_preview(command, "readonly", 5))
        for command in (
                "sed -n 1,5p README.md", "cat .env.example", "git branch", "git stash list", "git config --get user.name",
                "git remote -v", "sort a", "grep 'a > b' x", "awk '{print $1}' x", "curl http://localhost:3000/health",
                "git tag", "ls 2>/dev/null", "git commit -m 'fix a -> b'", "diff a b", "git show HEAD"):
            with self.subTest(command=command):
                self.assertFalse(pt.should_preview(command, "readonly", 5))

    def test_higher_risk_scores(self):
        self.assertTrue(pt.should_preview("git clean -fdx", "destructive", 50))
        self.assertTrue(pt.should_preview("rm -rf src", "destructive", 90))
        self.assertTrue(pt.should_preview("ls", "readonly", 50.0))

    def test_unreadable_risk_score_is_previewed(self):
        self.assertTrue(pt.should_preview("ls", "readonly", None))
        self.assertTrue(pt.should_preview("ls", "readonly", "high"))

    def test_non_string_or_empty_command_is_not_previewed(self):
        self.assertFalse(pt.should_preview(None, "unknown", 90))
        self.assertFalse(pt.should_preview(["ls"], "unknown", 90))
        self.assertFalse(pt.should_preview("", "unknown", 90))

    def test_never_raises_on_unbalanced_quotes(self):
        self.assertFalse(pt.should_preview("echo 'unterminated", "readonly", 5))
        self.assertTrue(pt.should_preview("./x 'unterminated", "readonly", 5))

    def test_with_the_real_classifier(self):
        """End to end with classify_bash: the everyday read commands stay out,
        the three RFC examples go in."""
        def decide(command):
            intel = classify_bash(command, mode="danger", workspace="/tmp")
            return pt.should_preview(command, intel["intent"], intel["risk_score"])

        for command in ("git status", "ls -la", "cat README.md", "git log --oneline | head"):
            with self.subTest(command=command):
                self.assertFalse(decide(command))
        for command in ("make clean", "npm run format", "./scripts/tidy.sh", "rm -rf /"):
            with self.subTest(command=command):
                self.assertTrue(decide(command))


class TestTimeoutMemory(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="dashclaw-preview-trigger-")
        self.path = os.path.join(self.tmp, "timeouts.json")
        patcher = mock.patch.object(pt, "timeout_memory_path", return_value=self.path)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_unknown_command_is_not_remembered(self):
        self.assertFalse(pt.timed_out_recently("make slow", "/repo"))

    def test_remember_then_recall(self):
        pt.remember_timeout("make slow", "/repo")
        self.assertTrue(pt.timed_out_recently("make slow", "/repo"))

    def test_keyed_by_command_and_cwd(self):
        pt.remember_timeout("make slow", "/repo")
        self.assertFalse(pt.timed_out_recently("make slow", "/other"))
        self.assertFalse(pt.timed_out_recently("make fast", "/repo"))
        # cwd + command are hashed with a separator, not concatenated
        self.assertFalse(pt.timed_out_recently(" slow", "/repomake"))

    def test_forgotten_after_a_day(self):
        pt.remember_timeout("make slow", "/repo", now=1000.0)
        self.assertTrue(pt.timed_out_recently("make slow", "/repo", now=1000.0 + 24 * 3600 - 1))
        self.assertFalse(pt.timed_out_recently("make slow", "/repo", now=1000.0 + 24 * 3600 + 1))

    def test_file_holds_hashes_not_commands(self):
        pt.remember_timeout("deploy --token hunter2", "/repo")
        with open(self.path, encoding="utf-8") as fh:
            raw = fh.read()
        self.assertNotIn("hunter2", raw)
        data = json.loads(raw)
        self.assertEqual(len(data), 1)
        self.assertEqual(len(next(iter(data))), 64)

    def test_file_is_capped(self):
        for i in range(pt._TIMEOUT_MEMORY_CAP + 50):
            pt.remember_timeout("cmd %d" % i, "/repo", now=1000.0 + i)
        with open(self.path, encoding="utf-8") as fh:
            data = json.load(fh)
        self.assertEqual(len(data), pt._TIMEOUT_MEMORY_CAP)
        now = 1000.0 + pt._TIMEOUT_MEMORY_CAP + 50
        self.assertFalse(pt.timed_out_recently("cmd 0", "/repo", now=now))
        self.assertTrue(pt.timed_out_recently("cmd %d" % (pt._TIMEOUT_MEMORY_CAP + 49), "/repo", now=now))

    def test_corrupt_file_never_raises(self):
        for garbage in ("{not json", "[1, 2, 3]", '{"k": "not a number"}', ""):
            with open(self.path, "w", encoding="utf-8") as fh:
                fh.write(garbage)
            self.assertFalse(pt.timed_out_recently("make slow", "/repo"))
            pt.remember_timeout("make slow", "/repo")
            self.assertTrue(pt.timed_out_recently("make slow", "/repo"))

    def test_unwritable_location_never_raises(self):
        with mock.patch.object(pt, "timeout_memory_path",
                               return_value=os.path.join(self.tmp, "missing", "dir", "t.json")):
            pt.remember_timeout("make slow", "/repo")
            self.assertFalse(pt.timed_out_recently("make slow", "/repo"))

    def test_default_path_is_per_user_in_the_tempdir(self):
        self.addCleanup(mock.patch.stopall)
        mock.patch.stopall()
        path = pt.timeout_memory_path()
        self.assertEqual(os.path.dirname(path), tempfile.gettempdir())
        self.assertTrue(os.path.basename(path).startswith("dashclaw_preview_timeouts_"))


PAYLOAD_FIELDS = {
    "v", "status", "verdict", "headline", "effects", "limits",
    "exit_code", "timed_out", "duration_ms", "run_ms", "applies_snapshot",
}
EFFECT_FIELDS = {"kind", "severity", "text", "count", "examples"}


def _engine_result(**overrides):
    result = {
        "v": 1, "status": "observed", "verdict": "harmful",
        "headline": "Deletes 161 files",
        "effects": [{
            "kind": "files_deleted", "severity": "harm",
            "text": "deletes 161 files: 1 holds uncommitted changes",
            "short": "deletes 161 files", "count": 161, "examples": ["src/mod_000.js"],
        }],
        "limits": [], "exit_code": 0, "timed_out": False, "duration_ms": 41, "run_ms": 14,
        "stage": "/dev/shm/dashclaw-preview-0/p-secret", "committable": True,
        "stats": {"changed": 161, "roots": 4},
    }
    result.update(overrides)
    return result


class TestPublicEffect(unittest.TestCase):
    def test_exactly_the_rfc_fields(self):
        out = pt.public_effect(_engine_result(), applies_snapshot=True)
        self.assertEqual(set(out), PAYLOAD_FIELDS)
        self.assertEqual(set(out["effects"][0]), EFFECT_FIELDS)
        self.assertEqual(out["v"], 1)
        self.assertEqual(out["status"], "observed")
        self.assertEqual(out["verdict"], "harmful")
        self.assertEqual(out["headline"], "Deletes 161 files")
        self.assertEqual(out["effects"][0]["count"], 161)
        self.assertEqual(out["effects"][0]["examples"], ["src/mod_000.js"])
        self.assertEqual((out["exit_code"], out["timed_out"], out["duration_ms"], out["run_ms"]),
                         (0, False, 41, 14))
        self.assertIs(out["applies_snapshot"], True)

    def test_never_the_stage_path_or_stats(self):
        raw = json.dumps(pt.public_effect(_engine_result(), applies_snapshot=True))
        for leaked in ("p-secret", "dashclaw-preview-0", "stage", "stats", "committable", "short"):
            self.assertNotIn(leaked, raw)

    def test_not_run_result_says_so_and_claims_nothing(self):
        out = pt.public_effect(pt.not_run_result("the preview needs Linux, or WSL 2 on Windows"))
        self.assertEqual((out["status"], out["verdict"], out["effects"]), ("unavailable", "unknown", []))
        self.assertIn("needs Linux", out["limits"][0])

    def test_applies_snapshot_defaults_to_false(self):
        self.assertIs(pt.public_effect(_engine_result())["applies_snapshot"], False)
        self.assertIs(pt.public_effect(_engine_result(applies_snapshot=True))["applies_snapshot"], True)
        self.assertIs(pt.public_effect(_engine_result(applies_snapshot="yes"))["applies_snapshot"], False)

    def test_caps(self):
        effects = [{
            "kind": "k", "severity": "note", "text": "t" * 900, "count": i,
            "examples": ["e" * 500] * 20,
        } for i in range(30)]
        out = pt.public_effect(_engine_result(
            headline="h" * 900, effects=effects, limits=["l" * 900] * 20))
        self.assertEqual(len(out["headline"]), 300)
        self.assertEqual(len(out["effects"]), 12)
        self.assertEqual(len(out["effects"][0]["text"]), 400)
        self.assertEqual(len(out["effects"][0]["examples"]), 6)
        self.assertEqual(len(out["effects"][0]["examples"][0]), 200)
        self.assertEqual(len(out["limits"]), 6)
        self.assertEqual(len(out["limits"][0]), 400)

    def test_malformed_result_degrades_to_unavailable_unknown(self):
        for bad in (None, "nope", [], {}, {"status": "great", "verdict": "fine", "effects": "x",
                                           "limits": 7, "exit_code": "0", "duration_ms": -5}):
            with self.subTest(bad=bad):
                out = pt.public_effect(bad)
                self.assertEqual(set(out), PAYLOAD_FIELDS)
                self.assertEqual(out["status"], "unavailable")
                self.assertEqual(out["verdict"], "unknown")
                self.assertEqual(out["effects"], [])
                self.assertEqual(out["limits"], [])
                self.assertIsNone(out["exit_code"])
                self.assertEqual(out["duration_ms"], 0)
                json.dumps(out)

    def test_unknown_severity_and_junk_effects(self):
        out = pt.public_effect(_engine_result(effects=[
            "junk", {"kind": "x", "severity": "catastrophic", "text": "t", "count": "many"}]))
        self.assertEqual(out["effects"], [
            {"kind": "x", "severity": "info", "text": "t", "count": 0, "examples": []}])

    def test_timeout_skip_result(self):
        out = pt.public_effect(pt.timeout_skip_result())
        self.assertEqual(set(out), PAYLOAD_FIELDS)
        self.assertEqual(out["status"], "unavailable")
        self.assertEqual(out["verdict"], "unknown")
        self.assertEqual(out["limits"], [pt.TIMEOUT_SKIP_LIMIT])
        self.assertIn("past the preview time limit last time", out["limits"][0])
        self.assertIs(out["applies_snapshot"], False)


if __name__ == "__main__":
    unittest.main()
