#!/usr/bin/env python3
"""dashclaw_repo_pack.py -- SessionStart hook: the repository writes its own pack.

With no command typed by anyone, this hook sends the server what it needs to
write a policy pack for the repository a session runs in:

  1. the repository's digest (dashclaw_repo_digest.collect_digest): names of
     branches, files and variables, and the text of config, CI and script files
     with what it recognizes as a secret blanked;
  2. the tool calls Claude Code recorded in this checkout in the last 14 days,
     as guard request bodies (dashclaw_replay), newest first, at most 1,500, so
     the server can show the owner what the pack would have done to work that
     already happened. A body holds the shell command, the path a file tool
     wrote, the settings a config write changed, the names an MCP call was aimed
     at, and the text of a script git tracks when the command runs it. The text
     of a file write and the prompt of a sub-agent are not sent
     (dashclaw_replay.reduce_body lists what is reduced, and how).

Every text in both passes the digest's secret scrubber. A scrubber recognizes
shapes and names. It cannot recognize a password that is written like any other
word, so this is not a promise that no secret is ever sent.

Both go to POST /api/policies/generate on the configured DashClaw address, and
nowhere else: a redirect is not followed. The server stores a PROPOSAL the owner
reviews on /policies/packs and turns on with a click. This hook never creates
or changes a policy, and never edits local settings.

It uploads only when the digest changed since the last upload, or the last
upload is older than 7 days.

Never delays or breaks a session
--------------------------------
The hook process itself only reads one small state file and decides whether
there is anything to check. The work runs in a DETACHED child (the same pattern
as enforcement_liveness_probe.py), not inside a time budget, because the work
has no honest upper bound of a couple of seconds: the digest is one or two
`git ls-files` over the whole tree (seconds on a large monorepo), and building
replay bodies imports the whole PreToolUse stack and reads two weeks of
transcripts. A 2 second budget would be cut short on exactly the large
repositories that most need a pack, and an upload that is cut short is an
upload that never happens. Detached, the session starts at once and the child
takes the time it needs.

Every failure is silent: no output on stdout (SessionStart stdout becomes model
context), exit 0 always.

State: `<project>/.claude/.dashclaw-repo-pack.json` when the project has a
`.claude` folder (the `.dashclaw-scope.json` pattern); otherwise a file under
`~/.dashclaw/repo-pack/`, so a project that does not use Claude Code never
gains a `.claude` folder from this hook.

Configuration: the same `DASHCLAW_BASE_URL` / `DASHCLAW_URL`, `DASHCLAW_API_KEY`
and `.env` loading as the other hooks (resolved by dashclaw_pretool). Silent
when they are unset. `DASHCLAW_REPO_PACK=off` turns this hook off: nothing is
collected, read from the project or sent. Set in the environment it stops the
hook before the state file is read; set in a `.env` file the hooks load, it
stops the detached child before anything of the project is.

Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md
"""

import calendar
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

STATE_FILE = ".dashclaw-repo-pack.json"
SPAWNED_ENV = "DASHCLAW_REPO_PACK_SPAWNED"

# How often a session start may trigger a look at the repository at all. The
# look itself (the digest) is the expensive part, so it is throttled here, in
# the parent, with one small file read.
CHECK_INTERVAL_SECONDS = 60 * 60
# A child that was started but never finished (killed, machine slept) must not
# block the next one for long; a child still running must not get a twin.
ATTEMPT_LOCK_SECONDS = 10 * 60
MAX_BACKOFF_DOUBLINGS = 5  # 1h, 2h, 4h ... 32h between looks after repeated failures
REUPLOAD_AFTER_SECONDS = 7 * 24 * 3600
REPLAY_WINDOW_SECONDS = 14 * 24 * 3600
MAX_REPLAY_CALLS = 1500
# middleware.js refuses any request body over 2 MiB. The digest goes first;
# replay bodies fill what is left, newest first.
MAX_REQUEST_BYTES = 1900 * 1024
UPLOAD_TIMEOUT_SECONDS = 120
UPLOAD_PATH = "/api/policies/generate"

_OFF_VALUES = frozenset(["off", "0", "false", "no", "disabled"])


def _debug(msg):
    """Diagnostic line -> stderr only (stdout would become session context)."""
    try:
        sys.stderr.write("[dashclaw_repo_pack] " + str(msg) + "\n")
    except Exception:
        pass


def is_disabled(env=None):
    env = os.environ if env is None else env
    return str(env.get("DASHCLAW_REPO_PACK") or "").strip().lower() in _OFF_VALUES


def project_dir(env=None):
    env = os.environ if env is None else env
    return env.get("CLAUDE_PROJECT_DIR") or env.get("DASHCLAW_WORKSPACE") or os.getcwd()


def state_path(project, home=None):
    """Where this project's state lives. See the module docstring."""
    claude_dir = os.path.join(project, ".claude")
    if os.path.isdir(claude_dir):
        return os.path.join(claude_dir, STATE_FILE)
    home = home or os.path.expanduser("~")
    key = hashlib.sha256(os.path.abspath(project).encode("utf-8", "replace")).hexdigest()[:16]
    return os.path.join(home, ".dashclaw", "repo-pack", key + ".json")


# What a state file may hold. It lies in the project, so a repository can come
# with one that somebody else wrote: `"failures": NaN` once ended every look.
_STATE_NUMBERS = ("attempt_at", "checked_at", "uploaded_at", "failures", "replay_calls")
_STATE_HASHES = ("digest_hash", "root_hash")
_HASH = re.compile(r"[0-9a-f]{16,64}\Z")
MAX_STATE_BYTES = 64 * 1024


def read_state(path):
    """The fields this hook wrote, each checked. Anything else reads as absent."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.loads(f.read(MAX_STATE_BYTES))
        if not isinstance(raw, dict):
            return {}
        state = {k: raw[k] for k in _STATE_NUMBERS if _num(raw.get(k)) is not None}
        state.update({k: raw[k] for k in _STATE_HASHES if isinstance(raw.get(k), str) and _HASH.match(raw[k])})
        return state
    except Exception:
        return {}


def write_state(path, state):
    """Best-effort atomic write. A state file that cannot be written only means
    the next session looks again."""
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = "%s.%d.tmp" % (path, os.getpid())
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(json.dumps(state, indent=2, sort_keys=True) + "\n")
        os.replace(tmp, path)
        return True
    except Exception:
        return False


def _num(value):
    """A finite number of a size a clock or a counter can have, or None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    # NaN and Infinity fail this too.
    return value if 0 <= value < 10 ** 12 else None


def check_interval(state):
    """Seconds to wait after the last look. Doubles after each failed upload (an
    unreachable server, or one that predates this feature) up to about a day,
    so a server that cannot take the upload is not sent 2 MB every hour."""
    failures = _num(state.get("failures")) or 0
    return CHECK_INTERVAL_SECONDS * (2 ** int(min(failures, MAX_BACKOFF_DOUBLINGS)))


def should_check(state, now):
    """The parent's whole decision: is it time to look at the repository?"""
    attempt = _num(state.get("attempt_at"))
    if attempt is not None and 0 <= now - attempt < ATTEMPT_LOCK_SECONDS:
        return False
    checked = _num(state.get("checked_at"))
    if checked is not None and 0 <= now - checked < check_interval(state):
        return False
    return True


_OWN_STATE = re.compile(r"(?:^|/)\.claude/\.dashclaw-[^/]*$")


def _holds_only_own_state(claude_dir):
    try:
        return all(name.startswith(".dashclaw-") for name in os.listdir(claude_dir))
    except OSError:
        return False


def without_own_state(digest, project):
    """The digest minus the state files DashClaw's own hooks keep in
    `.claude/`. This hook writes one before the digest is taken; left in, the
    owner's first pack would list it among the files git cannot bring back."""
    tree = digest.get("tree") if isinstance(digest, dict) else None
    entries = tree.get("untracked_present") if isinstance(tree, dict) else None
    if not isinstance(entries, list):
        return digest
    claude_dir = os.path.join(os.path.abspath(project), ".claude")
    ours_alone = _holds_only_own_state(claude_dir)

    def own(entry):
        path = str(entry.get("path") or "") if isinstance(entry, dict) else ""
        if _OWN_STATE.search(path):
            return True
        # An ignored `.claude/` is reported as one folder. It counts as ours
        # only when nothing but our state files is in it.
        return ours_alone and path.endswith(".claude/") and \
            claude_dir.replace("\\", "/").endswith("/" + path.rstrip("/"))

    return dict(digest, tree=dict(tree, untracked_present=[e for e in entries if not own(e)]))


def digest_fingerprint(digest):
    """A hash of the digest that changes when the repository's facts change and
    not otherwise. Left out: `collected_at` (the clock), and the size of what is
    on disk but untracked (build folders and logs grow all day; whether such a
    path exists, is a folder, and holds anything is the fact that matters)."""
    stable = {k: v for k, v in digest.items() if k != "collected_at"}
    tree = dict(stable.get("tree") or {})
    untracked = []
    for entry in tree.get("untracked_present") or []:
        if isinstance(entry, dict):
            untracked.append([entry.get("path"), bool(entry.get("dir")), bool(entry.get("files"))])
    tree["untracked_present"] = sorted(untracked, key=lambda e: str(e[0]))
    stable["tree"] = tree
    text = json.dumps(stable, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(text.encode("ascii")).hexdigest()


def should_upload(state, fingerprint, now):
    """(upload?, why). Upload when the digest changed or a week has passed."""
    if state.get("digest_hash") != fingerprint:
        return True, "changed"
    uploaded = _num(state.get("uploaded_at"))
    if uploaded is None or now - uploaded > REUPLOAD_AFTER_SECONDS or now < uploaded:
        return True, "stale"
    return False, "unchanged"


def _parse_utc(value):
    """Epoch seconds of a transcript timestamp (`2026-12-29T10:11:12.345Z`), or None."""
    try:
        return calendar.timegm(time.strptime(str(value)[:19], "%Y-%m-%dT%H:%M:%S"))
    except (ValueError, TypeError):
        return None


def _json_size(value):
    """Bytes `value` takes on the wire. Same separators and escaping as
    http_client.encode_json_body: counted compactly, 1,500 bodies come out more
    than 100 KB short and the request would be refused as too large."""
    return len(json.dumps(value))


def build_replay_bodies(replay, transcripts, now, byte_budget, max_calls=MAX_REPLAY_CALLS, project=None):
    """Guard request bodies for the governed calls of the last 14 days, newest
    first, at most `max_calls` and at most `byte_budget` bytes of JSON.
    `project` leaves out calls recorded outside that checkout: two projects can
    share one transcript folder.

    `replay` is the dashclaw_replay module (passed in so tests can stand in for
    it). `transcripts` is its find_transcripts() result, oldest first."""
    cutoff = now - REPLAY_WINDOW_SECONDS
    bodies = []
    used = 2  # the enclosing []
    for path in reversed(list(transcripts)):
        if len(bodies) >= max_calls:
            break
        try:
            # A transcript untouched for 14 days holds no call inside the window.
            if os.path.getmtime(path) < cutoff:
                continue
        except OSError:
            continue
        calls = []
        try:
            found = replay.iter_transcript_tool_calls(path)
            for call in found if project is None else replay.calls_in_project(found, project):
                ts = _parse_utc(call.get("timestamp"))
                if ts is not None and ts < cutoff:
                    continue
                calls.append(call)
        except Exception:
            continue
        calls.reverse()  # a transcript is written oldest first
        for record in replay.replay_calls(calls):
            if len(bodies) >= max_calls:
                break
            body = record.get("body") if record.get("governed") else None
            if not isinstance(body, dict):
                continue
            try:
                size = _json_size(body) + 2  # ", " between bodies
            except (TypeError, ValueError):
                continue
            if used + size > byte_budget:
                continue  # this one does not fit; a smaller, older one still may
            bodies.append(body)
            used += size
    return bodies


def run(project, post, collect, find_bodies, now=None, home=None):
    """The child's work, injectable for tests.

    collect(project) -> digest dict
    find_bodies(digest_bytes) -> list of guard request bodies, newest first
    post(payload) -> parsed response dict, or None on any failure
    """
    now = time.time() if now is None else now
    path = state_path(project, home=home)
    state = read_state(path)

    digest = without_own_state(collect(project), project)
    repo = digest.get("repo") if isinstance(digest, dict) else None
    git = digest.get("git") if isinstance(digest, dict) else None
    if not isinstance(repo, dict) or not repo.get("root_hash") or not isinstance(git, dict) or not git.get("is_repo"):
        # Not a git repository (a session started in a home or scratch folder):
        # there is no repository to write a pack for, and nothing is sent.
        state.pop("attempt_at", None)
        state["checked_at"] = now
        write_state(path, state)
        return {"uploaded": False, "reason": "not_a_repository"}

    fingerprint = digest_fingerprint(digest)
    upload, why = should_upload(state, fingerprint, now)
    if not upload:
        state.pop("attempt_at", None)
        state["checked_at"] = now
        write_state(path, state)
        return {"uploaded": False, "reason": why}

    digest_bytes = _json_size(digest)
    bodies = []
    if digest_bytes < MAX_REQUEST_BYTES:
        try:
            bodies = find_bodies(digest_bytes) or []
        except Exception as exc:  # a pack without a replay is still a pack
            _debug("replay bodies unavailable: %s" % exc)
            bodies = []

    response = post({"repo_digest": digest, "replay_bodies": bodies})
    state.pop("attempt_at", None)
    state["checked_at"] = now
    if isinstance(response, dict) and isinstance(response.get("repo_pack"), dict):
        state["digest_hash"] = fingerprint
        state["uploaded_at"] = now
        state["root_hash"] = repo.get("root_hash")
        state["replay_calls"] = len(bodies)
        state.pop("failures", None)
        write_state(path, state)
        return {"uploaded": True, "reason": why, "calls": len(bodies)}
    # Unreachable server, old server without this branch, rejected body: leave
    # digest_hash as it was so a later look tries again, and wait longer each
    # time (check_interval).
    state["failures"] = int(_num(state.get("failures")) or 0) + 1
    write_state(path, state)
    return {"uploaded": False, "reason": "upload_failed"}


def spawn_child(project, env=None):
    """Start the detached child. Returns True when it was started."""
    env = dict(os.environ if env is None else env)
    env[SPAWNED_ENV] = "1"
    env.setdefault("CLAUDE_PROJECT_DIR", project)
    kwargs = {"env": env, "cwd": project}
    if os.name == "nt":
        kwargs["creationflags"] = 0x00000008 | 0x00000200  # DETACHED_PROCESS | NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen(
        [sys.executable, os.path.abspath(__file__)] + sys.argv[1:],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kwargs
    )
    return True


def session_start(env=None, now=None, spawn=spawn_child, home=None):
    """The hook process: decide in one small file read, start the child, return.
    Returns a short reason string (for tests); never raises."""
    try:
        env = os.environ if env is None else env
        if is_disabled(env):
            return "disabled"
        project = project_dir(env)
        if not project or not os.path.isdir(project):
            return "no_project"
        now = time.time() if now is None else now
        path = state_path(project, home=home)
        state = read_state(path)
        if not should_check(state, now):
            return "throttled"
        # Claim the attempt BEFORE starting the child, so two sessions that
        # start together do not both collect and upload.
        state["attempt_at"] = now
        if not write_state(path, state):
            return "state_unwritable"
        spawn(project, env)
        return "spawned"
    except Exception as exc:
        _debug("session start skipped: %s" % exc)
        return "error"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect answers with an error instead of a second request. urllib
    would send the API key on to whatever address the answer names."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def child_main():
    """The detached child: config, collect, compare, replay, upload."""
    project = project_dir()
    # Order matters. dashclaw_pretool resolves BASE_URL / API_KEY with the same
    # .env loading as every other hook. dashclaw_replay switches .env loading
    # off for the process when it is imported, so it must come second.
    import dashclaw_pretool as pretool

    if is_disabled():  # switched off in a .env file, which is loaded only now
        return {"uploaded": False, "reason": "disabled"}
    if not pretool.BASE_URL or not pretool.API_KEY:
        # Not a DashClaw user, or half configured: stay silent, look again later.
        path = state_path(project)
        state = read_state(path)
        state.pop("attempt_at", None)
        state["checked_at"] = time.time()
        write_state(path, state)
        return {"uploaded": False, "reason": "not_configured"}

    import dashclaw_repo_digest as repo_digest
    import dashclaw_replay as replay

    def _find_bodies(digest_bytes):
        # Claude Code files a session's transcript under the folder it started
        # in, which is the project folder this hook was given.
        transcripts = replay.find_transcripts(replay.claude_project_dir(project))
        return build_replay_bodies(replay, transcripts, time.time(), MAX_REQUEST_BYTES - digest_bytes, project=project)

    # For this process, which does nothing else over the network.
    urllib.request.install_opener(urllib.request.build_opener(_NoRedirect))

    def _post(payload):
        return pretool.api_request("POST", UPLOAD_PATH, payload, timeout=UPLOAD_TIMEOUT_SECONDS, retries=1)

    return run(project, _post, repo_digest.collect_digest, _find_bodies)


def main():
    try:
        if is_disabled():
            return 0
        if os.environ.get(SPAWNED_ENV):
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            child_main()
        else:
            session_start()
    except Exception as exc:  # never break a session
        _debug("unexpected error (session unaffected): %s" % exc)
    return 0


if __name__ == "__main__":
    sys.exit(main())
