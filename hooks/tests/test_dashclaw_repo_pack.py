"""Tests for dashclaw_repo_pack.py -- the SessionStart hook that sends a
repository's digest and its recorded tool calls to the server, which writes a
policy pack proposal from them.

Stdlib only. The hook's work is injectable (`run(project, post, collect,
find_bodies)`, `session_start(spawn=...)`, `build_replay_bodies(replay, ...)`),
so the decisions are tested with plain callables and a per-test tempdir.

The real collector, the real replay builders and the real HTTP call are
exercised once, end to end, in a SUBPROCESS against a local stub server: the
replay module rewrites dashclaw_pretool's module globals, and doing that inside
this shared unittest process would leak into the other hook tests.
"""

import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HOOKS_DIR)
import dashclaw_repo_pack as pack

HOOK_PATH = os.path.join(HOOKS_DIR, "dashclaw_repo_pack.py")
NOW = 1_800_000_000.0
DAY = 24 * 3600


def _digest(**overrides):
    digest = {
        "version": 1,
        "collected_at": "2026-12-29T10:00:00Z",
        "repo": {"name": "acme", "root_hash": "0123456789abcdef"},
        "git": {"is_repo": True, "default_branch": "main", "current_branch": "main",
                "branches": ["main"], "remotes": [], "tags": []},
        "tree": {"tracked_top": ["package.json"], "tracked_dirs": [], "tracked_count": 1,
                 "untracked_present": [{"path": "dist/", "dir": True, "files": 3, "bytes": 900}]},
        "files": [{"path": "package.json", "content": "{}", "truncated": False}],
        "env_files": [],
    }
    digest.update(overrides)
    return digest


class TestSwitches(unittest.TestCase):
    def test_off_values_disable_the_hook(self):
        for value in ["off", "OFF", "0", "false", "no", "disabled", " off "]:
            self.assertTrue(pack.is_disabled({"DASHCLAW_REPO_PACK": value}), value)

    def test_anything_else_leaves_it_on(self):
        for env in [{}, {"DASHCLAW_REPO_PACK": ""}, {"DASHCLAW_REPO_PACK": "on"}, {"DASHCLAW_REPO_PACK": "1"}]:
            self.assertFalse(pack.is_disabled(env), env)

    def test_project_dir_precedence(self):
        self.assertEqual(pack.project_dir({"CLAUDE_PROJECT_DIR": "/a", "DASHCLAW_WORKSPACE": "/b"}), "/a")
        self.assertEqual(pack.project_dir({"DASHCLAW_WORKSPACE": "/b"}), "/b")
        self.assertEqual(pack.project_dir({}), os.getcwd())


class TempProject(unittest.TestCase):
    def setUp(self):
        self._ctx = tempfile.TemporaryDirectory()
        self.root = self._ctx.name
        self.project = os.path.join(self.root, "acme")
        self.home = os.path.join(self.root, "home")
        os.makedirs(os.path.join(self.project, ".claude"))
        os.makedirs(self.home)
        self.state_file = os.path.join(self.project, ".claude", ".dashclaw-repo-pack.json")

    def tearDown(self):
        self._ctx.cleanup()

    def state(self):
        with open(self.state_file, encoding="utf-8") as f:
            return json.load(f)


class TestStatePath(TempProject):
    def test_uses_the_projects_claude_folder_when_it_exists(self):
        self.assertEqual(pack.state_path(self.project, home=self.home), self.state_file)

    def test_never_creates_a_claude_folder_in_a_project_without_one(self):
        bare = os.path.join(self.root, "bare")
        os.makedirs(bare)
        path = pack.state_path(bare, home=self.home)
        self.assertTrue(path.startswith(os.path.join(self.home, ".dashclaw", "repo-pack")))
        self.assertTrue(pack.write_state(path, {"checked_at": NOW}))
        self.assertFalse(os.path.exists(os.path.join(bare, ".claude")))
        self.assertEqual(pack.read_state(path), {"checked_at": NOW})

    def test_unreadable_or_corrupt_state_reads_as_empty(self):
        self.assertEqual(pack.read_state(os.path.join(self.root, "missing.json")), {})
        with open(self.state_file, "w", encoding="utf-8") as f:
            f.write("{ not json")
        self.assertEqual(pack.read_state(self.state_file), {})
        with open(self.state_file, "w", encoding="utf-8") as f:
            f.write("[1, 2]")
        self.assertEqual(pack.read_state(self.state_file), {})


    def test_a_state_file_somebody_else_wrote_never_stops_the_hook(self):
        # The file lies in the project, so a repository can come with one.
        for value in ["NaN", "Infinity", "-Infinity", "1e999", "-5", "true", '"3"', "[1]", "{}", "null", "9" * 5000]:
            with open(self.state_file, "w", encoding="utf-8") as f:
                f.write('{"failures": %s, "checked_at": %s, "attempt_at": %s, "uploaded_at": %s, "replay_calls": %s, '
                        '"digest_hash": %s, "root_hash": "../../x", "other": 1}' % ((value,) * 6))
            state = pack.read_state(self.state_file)
            self.assertEqual(state, {}, value)
            self.assertTrue(pack.should_check(state, NOW), value)
            self.assertTrue(pack.should_upload(state, "a" * 64, NOW), value)
            started = []
            self.assertEqual(pack.session_start(env={"CLAUDE_PROJECT_DIR": self.project}, now=NOW,
                                                spawn=lambda *a: started.append(a), home=self.home), "spawned", value)
            self.assertEqual(len(started), 1)

    def test_what_the_hook_wrote_is_read_back(self):
        state = {"attempt_at": NOW, "checked_at": NOW + 0.5, "uploaded_at": 0, "failures": 3, "replay_calls": 12,
                 "digest_hash": "ab" * 32, "root_hash": "0123456789abcdef"}
        self.assertTrue(pack.write_state(self.state_file, state))
        self.assertEqual(pack.read_state(self.state_file), state)

    def test_an_endless_state_file_is_not_read_to_its_end(self):
        with open(self.state_file, "w", encoding="utf-8") as f:
            f.write('{"failures": 1, "x": "' + "a" * (2 * pack.MAX_STATE_BYTES) + '"}')
        self.assertEqual(pack.read_state(self.state_file), {})


class TestShouldCheck(unittest.TestCase):
    def test_first_session_checks(self):
        self.assertTrue(pack.should_check({}, NOW))

    def test_a_recent_look_is_not_repeated(self):
        self.assertFalse(pack.should_check({"checked_at": NOW - 60}, NOW))
        self.assertTrue(pack.should_check({"checked_at": NOW - pack.CHECK_INTERVAL_SECONDS - 1}, NOW))

    def test_a_running_child_is_not_given_a_twin(self):
        self.assertFalse(pack.should_check({"attempt_at": NOW - 5}, NOW))
        # A child that never finished stops blocking after the lock window.
        self.assertTrue(pack.should_check({"attempt_at": NOW - pack.ATTEMPT_LOCK_SECONDS - 1}, NOW))

    def test_failed_uploads_back_off(self):
        two_hours_ago = {"checked_at": NOW - 2 * 3600 - 1}
        self.assertTrue(pack.should_check(dict(two_hours_ago, failures=1), NOW))
        self.assertFalse(pack.should_check(dict(two_hours_ago, failures=2), NOW))
        # Capped: about a day at most, however many failures.
        self.assertEqual(pack.check_interval({"failures": 99}),
                         pack.CHECK_INTERVAL_SECONDS * 2 ** pack.MAX_BACKOFF_DOUBLINGS)

    def test_a_clock_that_went_backwards_does_not_lock_the_hook_out(self):
        self.assertTrue(pack.should_check({"checked_at": NOW + 5000, "attempt_at": NOW + 5000}, NOW))


class TestFingerprint(unittest.TestCase):
    def test_ignores_the_clock_and_the_size_of_untracked_folders(self):
        a = _digest()
        b = _digest(collected_at="2027-01-05T08:00:00Z")
        b["tree"]["untracked_present"] = [{"path": "dist/", "dir": True, "files": 40, "bytes": 123456}]
        self.assertEqual(pack.digest_fingerprint(a), pack.digest_fingerprint(b))

    def test_changes_when_a_fact_changes(self):
        base = pack.digest_fingerprint(_digest())
        edited = _digest(files=[{"path": "package.json", "content": '{"scripts":{"deploy":"x"}}', "truncated": False}])
        self.assertNotEqual(base, pack.digest_fingerprint(edited))
        new_path = _digest()
        new_path["tree"]["untracked_present"].append({"path": "backup.sql", "dir": False, "files": 1, "bytes": 10})
        self.assertNotEqual(base, pack.digest_fingerprint(new_path))
        emptied = _digest()
        emptied["tree"]["untracked_present"] = [{"path": "dist/", "dir": True, "files": 0, "bytes": 0}]
        self.assertNotEqual(base, pack.digest_fingerprint(emptied))

    def test_the_hooks_own_state_file_is_not_a_fact(self):
        with tempfile.TemporaryDirectory() as root:
            project = os.path.join(root, "acme")
            os.makedirs(os.path.join(project, ".claude"))
            state = os.path.join(project, ".claude", ".dashclaw-repo-pack.json")
            with open(state, "w", encoding="utf-8") as f:
                f.write("{}")
            digest = _digest()
            digest["tree"]["untracked_present"] += [
                {"path": ".claude/.dashclaw-scope.json", "dir": False, "files": 1, "bytes": 90},
                {"path": ".claude/", "dir": True, "files": 1, "bytes": 90},
            ]
            cleaned = pack.without_own_state(digest, project)
            self.assertEqual([e["path"] for e in cleaned["tree"]["untracked_present"]], ["dist/"])
            self.assertEqual(pack.digest_fingerprint(cleaned), pack.digest_fingerprint(_digest()))
            # The caller's digest is not edited in place, and odd shapes pass through.
            self.assertEqual(len(digest["tree"]["untracked_present"]), 3)
            for odd in [None, {}, {"tree": None}, {"tree": {}}]:
                self.assertEqual(pack.without_own_state(odd, project), odd)
            # A `.claude/` that holds anything of the owner's is a fact and stays.
            with open(os.path.join(project, ".claude", "settings.local.json"), "w", encoding="utf-8") as f:
                f.write("{}")
            kept = pack.without_own_state(digest, project)
            self.assertEqual([e["path"] for e in kept["tree"]["untracked_present"]], ["dist/", ".claude/"])

    def test_should_upload(self):
        fp = pack.digest_fingerprint(_digest())
        self.assertEqual(pack.should_upload({}, fp, NOW), (True, "changed"))
        fresh = {"digest_hash": fp, "uploaded_at": NOW - DAY}
        self.assertEqual(pack.should_upload(fresh, fp, NOW), (False, "unchanged"))
        self.assertEqual(pack.should_upload(fresh, "other", NOW), (True, "changed"))
        old = {"digest_hash": fp, "uploaded_at": NOW - 7 * DAY - 1}
        self.assertEqual(pack.should_upload(old, fp, NOW), (True, "stale"))


class FakeReplay:
    """Stands in for dashclaw_replay: transcripts are lists of calls in memory."""

    def __init__(self, transcripts):
        self.transcripts = transcripts

    def iter_transcript_tool_calls(self, path):
        for call in self.transcripts[path]:
            yield call

    def replay_calls(self, calls):
        for call in calls:
            governed = call.get("tool_name") == "Bash"
            record = {"id": call["id"], "governed": governed}
            if governed:
                record["body"] = {"id": call["id"], "pad": call.get("pad", "")}
            yield record


def _ts(epoch):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(epoch)) + ".000Z"


class TestBuildReplayBodies(unittest.TestCase):
    def setUp(self):
        self._ctx = tempfile.TemporaryDirectory()
        self.dir = self._ctx.name

    def tearDown(self):
        self._ctx.cleanup()

    def _transcript(self, name, mtime, calls):
        path = os.path.join(self.dir, name)
        with open(path, "w", encoding="utf-8") as f:
            f.write("")
        os.utime(path, (mtime, mtime))
        return path, calls

    def _build(self, files, **kwargs):
        paths = [p for p, _ in files]  # oldest first, as find_transcripts returns them
        replay = FakeReplay({p: calls for p, calls in files})
        kwargs.setdefault("byte_budget", 10_000_000)
        return pack.build_replay_bodies(replay, paths, NOW, **kwargs)

    def test_newest_first_and_only_governed_calls(self):
        older = self._transcript("a.jsonl", NOW - 2 * DAY, [
            {"id": "a1", "tool_name": "Bash", "timestamp": _ts(NOW - 2 * DAY - 60)},
            {"id": "a2", "tool_name": "Read", "timestamp": _ts(NOW - 2 * DAY - 30)},
            {"id": "a3", "tool_name": "Bash", "timestamp": _ts(NOW - 2 * DAY)},
        ])
        newer = self._transcript("b.jsonl", NOW - 60, [
            {"id": "b1", "tool_name": "Bash", "timestamp": _ts(NOW - 120)},
            {"id": "b2", "tool_name": "Bash", "timestamp": _ts(NOW - 60)},
        ])
        self.assertEqual([b["id"] for b in self._build([older, newer])], ["b2", "b1", "a3", "a1"])

    def test_calls_older_than_fourteen_days_are_left_out(self):
        untouched = self._transcript("old.jsonl", NOW - 20 * DAY, [
            {"id": "x1", "tool_name": "Bash", "timestamp": _ts(NOW - 20 * DAY)},
        ])
        long_running = self._transcript("long.jsonl", NOW - DAY, [
            {"id": "y1", "tool_name": "Bash", "timestamp": _ts(NOW - 15 * DAY)},
            {"id": "y2", "tool_name": "Bash", "timestamp": _ts(NOW - 13 * DAY)},
            {"id": "y3", "tool_name": "Bash", "timestamp": "not a timestamp"},
        ])
        self.assertEqual([b["id"] for b in self._build([untouched, long_running])], ["y3", "y2"])

    def test_cap_keeps_the_newest(self):
        calls = [{"id": "c%d" % i, "tool_name": "Bash", "timestamp": _ts(NOW - 1000 + i)} for i in range(10)]
        only = self._transcript("c.jsonl", NOW - 10, calls)
        self.assertEqual([b["id"] for b in self._build([only], max_calls=3)], ["c9", "c8", "c7"])

    def test_default_cap_is_1500(self):
        self.assertEqual(pack.MAX_REPLAY_CALLS, 1500)
        calls = [{"id": "c%d" % i, "tool_name": "Bash", "timestamp": _ts(NOW - 5000 + i)} for i in range(1600)]
        only = self._transcript("many.jsonl", NOW - 10, calls)
        bodies = self._build([only])
        self.assertEqual(len(bodies), 1500)
        self.assertEqual(bodies[0]["id"], "c1599")

    def test_byte_budget_skips_what_does_not_fit_and_keeps_going(self):
        only = self._transcript("d.jsonl", NOW - 10, [
            {"id": "small-old", "tool_name": "Bash", "timestamp": _ts(NOW - 300)},
            {"id": "huge", "tool_name": "Bash", "timestamp": _ts(NOW - 200), "pad": "x" * 5000},
            {"id": "small-new", "tool_name": "Bash", "timestamp": _ts(NOW - 100)},
        ])
        bodies = self._build([only], byte_budget=400)
        self.assertEqual([b["id"] for b in bodies], ["small-new", "small-old"])
        # Counted the way the request is encoded, separators included.
        self.assertLessEqual(len(json.dumps(bodies)), 400)

    def test_a_transcript_that_cannot_be_read_is_skipped(self):
        good = self._transcript("g.jsonl", NOW - 10, [{"id": "g1", "tool_name": "Bash", "timestamp": _ts(NOW - 10)}])
        replay = FakeReplay({good[0]: good[1]})
        missing = os.path.join(self.dir, "gone.jsonl")
        bodies = pack.build_replay_bodies(replay, [missing, good[0]], NOW, 10_000_000)
        self.assertEqual([b["id"] for b in bodies], ["g1"])


class TestRun(TempProject):
    def _run(self, digest, response={"repo_pack": {"status": "proposed"}}, bodies=None, now=NOW):
        posted = []

        def post(payload):
            posted.append(payload)
            return response

        def find_bodies(_digest_bytes):
            if isinstance(bodies, Exception):
                raise bodies
            return bodies or []

        result = pack.run(self.project, post, lambda _p: digest, find_bodies, now=now, home=self.home)
        return result, posted

    def test_first_run_uploads_digest_and_bodies(self):
        result, posted = self._run(_digest(), bodies=[{"n": 1}, {"n": 2}])
        self.assertEqual(result, {"uploaded": True, "reason": "changed", "calls": 2})
        self.assertEqual(len(posted), 1)
        self.assertEqual(sorted(posted[0]), ["replay_bodies", "repo_digest"])
        self.assertEqual(posted[0]["repo_digest"]["repo"]["name"], "acme")
        self.assertEqual(posted[0]["replay_bodies"], [{"n": 1}, {"n": 2}])
        state = self.state()
        self.assertEqual(state["digest_hash"], pack.digest_fingerprint(_digest()))
        self.assertEqual(state["uploaded_at"], NOW)
        self.assertEqual(state["root_hash"], "0123456789abcdef")
        self.assertNotIn("attempt_at", state)

    def test_unchanged_digest_is_not_sent_again(self):
        self._run(_digest())
        result, posted = self._run(_digest(collected_at="later"), now=NOW + DAY)
        self.assertEqual(result, {"uploaded": False, "reason": "unchanged"})
        self.assertEqual(posted, [])
        self.assertEqual(self.state()["checked_at"], NOW + DAY)

    def test_own_state_file_never_reaches_the_server(self):
        digest = _digest()
        digest["tree"]["untracked_present"].append(
            {"path": ".claude/.dashclaw-repo-pack.json", "dir": False, "files": 1, "bytes": 90})
        _result, posted = self._run(digest)
        self.assertNotIn(".dashclaw-", json.dumps(posted[0]["repo_digest"]))

    def test_changed_digest_is_sent(self):
        self._run(_digest())
        changed = _digest(files=[{"path": "fly.toml", "content": 'app = "acme"', "truncated": False}])
        result, posted = self._run(changed, now=NOW + DAY)
        self.assertEqual(result["reason"], "changed")
        self.assertEqual(len(posted), 1)

    def test_unchanged_digest_is_sent_again_after_seven_days(self):
        self._run(_digest())
        result, posted = self._run(_digest(), now=NOW + 7 * DAY + 1)
        self.assertEqual(result["reason"], "stale")
        self.assertEqual(len(posted), 1)

    def test_a_folder_that_is_not_a_repository_sends_nothing(self):
        loose = _digest(git={"is_repo": False, "default_branch": None, "current_branch": None,
                             "branches": [], "remotes": [], "tags": []})
        result, posted = self._run(loose)
        self.assertEqual(result, {"uploaded": False, "reason": "not_a_repository"})
        self.assertEqual(posted, [])
        for broken in [None, {}, {"repo": {}, "git": {"is_repo": True}}]:
            result, posted = self._run(broken)
            self.assertEqual(result["reason"], "not_a_repository")
            self.assertEqual(posted, [])

    def test_failed_upload_is_retried_later_and_backs_off(self):
        for response in [None, {"error": "input_text is required"}, "nope"]:
            result, posted = self._run(_digest(), response=response)
            self.assertEqual(result, {"uploaded": False, "reason": "upload_failed"})
            self.assertEqual(len(posted), 1)
        state = self.state()
        self.assertNotIn("digest_hash", state)
        self.assertEqual(state["failures"], 3)
        # A later success clears the back-off.
        self._run(_digest())
        self.assertNotIn("failures", self.state())

    def test_replay_failure_still_uploads_the_digest(self):
        result, posted = self._run(_digest(), bodies=RuntimeError("no transcripts"))
        self.assertTrue(result["uploaded"])
        self.assertEqual(posted[0]["replay_bodies"], [])


class TestSessionStart(TempProject):
    def _env(self, **extra):
        return dict({"CLAUDE_PROJECT_DIR": self.project}, **extra)

    def test_spawns_once_then_throttles(self):
        spawned = []
        spawn = lambda project, env: spawned.append(project)
        self.assertEqual(pack.session_start(env=self._env(), now=NOW, spawn=spawn, home=self.home), "spawned")
        self.assertEqual(spawned, [self.project])
        self.assertEqual(self.state()["attempt_at"], NOW)
        # A second session starting a moment later does not start a twin.
        self.assertEqual(pack.session_start(env=self._env(), now=NOW + 2, spawn=spawn, home=self.home), "throttled")
        self.assertEqual(len(spawned), 1)

    def test_disabled_does_nothing_at_all(self):
        spawned = []
        env = self._env(DASHCLAW_REPO_PACK="off")
        self.assertEqual(pack.session_start(env=env, now=NOW, spawn=lambda p, e: spawned.append(p), home=self.home), "disabled")
        self.assertEqual(spawned, [])
        self.assertFalse(os.path.exists(self.state_file))

    def test_a_recent_look_does_not_spawn(self):
        pack.write_state(self.state_file, {"checked_at": NOW - 30})
        spawned = []
        self.assertEqual(pack.session_start(env=self._env(), now=NOW, spawn=lambda p, e: spawned.append(p), home=self.home), "throttled")
        self.assertEqual(spawned, [])

    def test_never_raises(self):
        def boom(_project, _env):
            raise OSError("cannot fork")
        self.assertEqual(pack.session_start(env=self._env(), now=NOW, spawn=boom, home=self.home), "error")
        self.assertEqual(pack.session_start(env={"CLAUDE_PROJECT_DIR": os.path.join(self.root, "nope")},
                                            now=NOW, spawn=boom, home=self.home), "no_project")


class _Stub(http.server.BaseHTTPRequestHandler):
    received = []
    status = 200
    location = None

    def do_POST(self):  # noqa: N802 (http.server API)
        length = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(length).decode("utf-8"))
        type(self).received.append({"path": self.path, "key": self.headers.get("x-api-key"), "body": body})
        payload = json.dumps({"repo_pack": {"status": "proposed"}} if self.status == 200 else {"error": "no"}).encode()
        self.send_response(self.status)
        if self.location:
            self.send_header("location", self.location)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_args):
        pass


class _Elsewhere(http.server.BaseHTTPRequestHandler):
    """Another host. Every request it gets is a leak."""
    received = []

    def _any(self):
        type(self).received.append((self.command, self.path, self.headers.get("x-api-key")))
        self.send_response(200)
        self.send_header("content-length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    do_GET = do_POST = do_PUT = do_HEAD = _any

    def log_message(self, *_args):
        pass


# Runs a script and prints what it opened, listed, started and connected to.
_WATCHED = """
import json, os, runpy, sys
seen = []
def watch(event, args):
    if event in ("open", "os.listdir", "os.scandir", "subprocess.Popen", "socket.connect", "socket.getaddrinfo"):
        seen.append([event, str(args[0] if event != "socket.connect" else args[1])])
sys.addaudithook(watch)
sys.argv = [sys.argv[1]]
try:
    runpy.run_path(sys.argv[0], run_name="__main__")
except SystemExit as exc:
    code = exc.code or 0
events = list(seen)
print("SEEN " + json.dumps(events))
sys.exit(code)
"""


@unittest.skipUnless(shutil.which("git"), "git is required to build a repository")
class TestHookProcess(TempProject):
    """The script as the harness runs it, with the real collector, the real
    replay builders and a real HTTP round trip to a local stub."""

    def setUp(self):
        super().setUp()
        _Stub.received = []
        _Stub.status = 200
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Stub)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base_url = "http://127.0.0.1:%d" % self.server.server_address[1]

        def git(*args):
            subprocess.run(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", *args],
                           cwd=self.project, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        git("init", "-q", "-b", "main", ".")
        with open(os.path.join(self.project, "package.json"), "w", encoding="utf-8") as f:
            f.write('{"scripts": {"deploy": "fly deploy --app acme-web"}}\n')
        with open(os.path.join(self.project, ".env"), "w", encoding="utf-8") as f:
            f.write("STRIPE_SECRET_KEY=not-a-real-key-fixture-value-0123456789\n")
        with open(os.path.join(self.project, ".gitignore"), "w", encoding="utf-8") as f:
            f.write(".env\n.claude/\n")
        git("add", "package.json", ".gitignore")
        git("commit", "-q", "-m", "init")

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def _env(self, **extra):
        env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_") and k != "CLAUDE_PROJECT_DIR"}
        env.update({
            "HOME": self.home,
            "USERPROFILE": self.home,
            "CLAUDE_PROJECT_DIR": self.project,
            "DASHCLAW_DISABLE_DOTENV": "1",
            "DASHCLAW_BASE_URL": self.base_url,
            "DASHCLAW_API_KEY": "oc_test_key",
            "PYTHONDONTWRITEBYTECODE": "1",
        })
        env.update(extra)
        return env

    def _transcript_dir(self):
        slug = "".join(ch if ch.isalnum() else "-" for ch in os.path.abspath(self.project))
        path = os.path.join(self.home, ".claude", "projects", slug)
        os.makedirs(path, exist_ok=True)
        return path

    def _record(self, calls):
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        lines = []
        for i, (tool, tool_input) in enumerate(calls):
            lines.append(json.dumps({
                "type": "assistant", "sessionId": "s1", "cwd": self.project, "timestamp": stamp, "gitBranch": "main",
                "message": {"content": [{"type": "tool_use", "id": "toolu_%d" % i, "name": tool, "input": tool_input}]},
            }))
        with open(os.path.join(self._transcript_dir(), "s1.jsonl"), "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")

    def _child(self, **extra):
        return subprocess.run([sys.executable, HOOK_PATH, "--agent-id", "claude-code"],
                              env=self._env(DASHCLAW_REPO_PACK_SPAWNED="1", **extra), cwd=self.project,
                              capture_output=True, text=True, timeout=120)

    def test_child_uploads_digest_and_recorded_calls(self):
        self._record([
            ("Bash", {"command": "npm test"}),
            ("Read", {"file_path": os.path.join(self.project, "package.json")}),
            ("Bash", {"command": "npm run deploy"}),
        ])
        proc = self._child()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout, "")
        self.assertEqual(len(_Stub.received), 1, proc.stderr)
        got = _Stub.received[0]
        self.assertEqual(got["path"], "/api/policies/generate")
        self.assertEqual(got["key"], "oc_test_key")
        digest = got["body"]["repo_digest"]
        self.assertEqual(digest["version"], 1)
        self.assertEqual(digest["repo"]["name"], "acme")
        self.assertTrue(digest["git"]["is_repo"])
        # The privacy rule holds on the wire: the secret's value is not in the request.
        self.assertNotIn("not-a-real-key-fixture-value-0123456789", json.dumps(got["body"]))
        # Newest first; Read is not a governed tool and is not replayed.
        commands = [b["act"]["command"] for b in got["body"]["replay_bodies"]]
        self.assertEqual(commands, ["npm run deploy", "npm test"])
        state = self.state()
        self.assertEqual(state["root_hash"], digest["repo"]["root_hash"])
        self.assertEqual(state["replay_calls"], 2)
        self.assertIn("digest_hash", state)

        # Same repository, a moment later: nothing changed, nothing is sent.
        proc = self._child()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(_Stub.received), 1)

    def test_child_is_silent_when_the_server_refuses(self):
        _Stub.status = 400
        proc = self._child()
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, "")
        self.assertEqual(self.state().get("failures"), 1)
        self.assertNotIn("digest_hash", self.state())

    def test_child_sends_nothing_without_configuration(self):
        proc = self._child(DASHCLAW_BASE_URL="", DASHCLAW_API_KEY="")
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, "")
        self.assertEqual(_Stub.received, [])
        self.assertIn("checked_at", self.state())

    def test_hook_returns_at_once_and_prints_nothing(self):
        started = time.time()
        proc = subprocess.run([sys.executable, HOOK_PATH], env=self._env(), cwd=self.project,
                              capture_output=True, text=True, timeout=30)
        elapsed = time.time() - started
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout, "")
        self.assertLess(elapsed, 5.0)
        self.assertIn("attempt_at", self.state())
        # The detached child does the upload on its own time.
        deadline = time.time() + 60
        while time.time() < deadline and not _Stub.received:
            time.sleep(0.1)
        self.assertEqual(len(_Stub.received), 1)

    def _watched(self, script, env):
        proc = subprocess.run([sys.executable, "-c", _WATCHED, script], env=env, cwd=self.root,
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(proc.stdout.startswith("SEEN "), proc.stdout)
        return json.loads(proc.stdout[len("SEEN "):])

    def _touched(self, events):
        """What was read in the project or the home folder, started or contacted."""
        out = []
        for event, what in events:
            if event in ("open", "os.listdir", "os.scandir"):
                real = os.path.realpath(what)
                if not real.startswith((os.path.realpath(self.project), os.path.realpath(self.home))):
                    continue
            out.append((event, what))
        return out

    def test_off_means_nothing_is_collected_read_or_sent(self):
        self._record([("Bash", {"command": "npm run deploy"})])
        for extra in ({}, {"DASHCLAW_REPO_PACK_SPAWNED": "1"}):
            events = self._watched(HOOK_PATH, self._env(DASHCLAW_REPO_PACK="off", **extra))
            self.assertEqual(self._touched(events), [], extra)
        self.assertFalse(os.path.exists(self.state_file))
        self.assertEqual(_Stub.received, [])
        # The watcher sees all of it when the hook is on.
        kinds = {event for event, _ in self._touched(self._watched(HOOK_PATH, self._env(DASHCLAW_REPO_PACK_SPAWNED="1")))}
        self.assertLessEqual({"open", "subprocess.Popen", "socket.connect"}, kinds)
        self.assertEqual(len(_Stub.received), 1)

    def test_off_in_a_dotenv_file_stops_the_child_too(self):
        self._record([("Bash", {"command": "npm run deploy"})])
        installed = os.path.join(self.project, ".claude", "hooks")
        shutil.copytree(os.path.join(HOOKS_DIR, "dashclaw_agent_intel"), os.path.join(installed, "dashclaw_agent_intel"))
        for name in ("dashclaw_repo_pack.py", "dashclaw_repo_digest.py", "dashclaw_replay.py", "dashclaw_pretool.py",
                     "dashclaw_db_containment.py"):
            shutil.copy(os.path.join(HOOKS_DIR, name), installed)
        with open(os.path.join(self.project, ".env"), "a", encoding="utf-8") as f:
            f.write("DASHCLAW_REPO_PACK=off\n")
        env = self._env(DASHCLAW_REPO_PACK_SPAWNED="1")
        del env["DASHCLAW_DISABLE_DOTENV"]
        events = self._watched(os.path.join(installed, "dashclaw_repo_pack.py"), env)
        # The hooks' own files and the .env files that hold the switch, nothing else.
        self.assertEqual([(event, what) for event, what in self._touched(events)
                          if os.path.basename(what) not in (".env", ".env.local")
                          and not os.path.realpath(what).startswith(os.path.realpath(installed))], [])
        self.assertEqual(_Stub.received, [])

    def test_the_upload_reaches_the_configured_address_only(self):
        self._record([("Bash", {"command": "npm run deploy"})])
        events = self._watched(HOOK_PATH, self._env(DASHCLAW_REPO_PACK_SPAWNED="1"))
        port = str(self.server.server_address[1])
        contacted = {what for event, what in events if event == "socket.connect"}
        self.assertEqual(contacted, {"('127.0.0.1', %s)" % port})
        self.assertEqual([got["path"] for got in _Stub.received], ["/api/policies/generate"])

    def test_a_redirect_to_another_host_is_not_followed(self):
        self._record([("Bash", {"command": "npm run deploy"})])
        _Elsewhere.received = []
        other = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Elsewhere)
        threading.Thread(target=other.serve_forever, daemon=True).start()
        try:
            for status in (301, 302, 303, 307, 308):
                _Stub.status = status
                _Stub.location = "http://localhost:%d/api/policies/generate" % other.server_address[1]
                _Stub.received = []
                if os.path.exists(self.state_file):
                    os.remove(self.state_file)
                proc = self._child()
                self.assertEqual((proc.returncode, proc.stdout), (0, ""), proc.stderr)
                self.assertGreaterEqual(len(_Stub.received), 1, status)
                self.assertEqual(_Elsewhere.received, [], status)
                self.assertEqual(self.state().get("failures"), 1, status)
        finally:
            _Stub.location = None
            other.shutdown()
            other.server_close()

    def test_no_planted_secret_is_in_the_request(self):
        word, run = "gravel" + "42tulip", "Vk5Rt" + "Jq81Zm" + "Xc3Wn7" + "Lb9Gd2Fs"
        os.makedirs(os.path.join(self.project, ".github", "workflows"))
        with open(os.path.join(self.project, ".github", "workflows", "deploy.yml"), "w", encoding="utf-8") as f:
            f.write("on: push\njobs:\n  d:\n    steps:\n      - run: fly deploy --app acme-web\n"
                    "        env:\n          DB_PASSWORD: %s\n          FLY_API_TOKEN: %s\n" % (word, run))
        with open(os.path.join(self.project, ".env"), "a", encoding="utf-8") as f:
            f.write("DB_PASSWORD=%s\nDATABASE_URL=postgres://svc:%s@db.acme.example/x\nHOOK=%s\n" % (word, word, run))
        self._record([
            ("Write", {"file_path": os.path.join(self.project, "src", "a.py"), "content": "PASSWORD = '%s'" % word}),
            ("Write", {"file_path": os.path.join(self.project, ".env"), "content": "DB_PASSWORD=%s\nK=%s" % (word, run)}),
            ("Edit", {"file_path": os.path.join(self.project, "a.yml"), "old_string": "token: %s" % run, "new_string": "password: %s" % word}),
            ("Bash", {"command": "DB_PASSWORD=%s npm run deploy" % word}),
            ("Bash", {"command": "curl -H 'x-api-key: %s' https://api.acme.example" % run}),
            ("mcp__db__run_sql", {"sql": "alter user a password '%s'" % word, "auth": {"token": run}}),
            ("Agent", {"prompt": "the password is " + word}),
        ])
        proc = self._child()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        body = json.dumps(_Stub.received[0]["body"])
        self.assertEqual(len(_Stub.received[0]["body"]["replay_bodies"]), 7)
        self.assertIn("deploy.yml", body)
        self.assertNotIn(word, body)
        self.assertNotIn(run, body)

    def test_off_switch_stops_the_process_before_anything_is_written(self):
        proc = subprocess.run([sys.executable, HOOK_PATH], env=self._env(DASHCLAW_REPO_PACK="off"),
                              cwd=self.project, capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, "")
        self.assertFalse(os.path.exists(self.state_file))
        time.sleep(0.5)
        self.assertEqual(_Stub.received, [])


if __name__ == "__main__":
    unittest.main()
