"""Effect preview trigger (RFC docs/rfcs/2026-12-29-effect-preview.md).

Three small things the PreToolUse hook needs around the preview engine
(effect_preview.py):

  * should_preview(command, intent, risk_score) - is this a command the local
    classifier cannot vouch for? Only those pay for a preview.
  * remember_timeout / timed_out_recently - a command that ran past the
    preview time limit is not previewed again for a day.
  * public_effect(result) - the `observed_effect` object sent to the guard:
    the RFC's payload fields and nothing else.

Stdlib only. Nothing here raises into the hook.
"""

import hashlib
import json
import os
import re
import tempfile
import time

from .command_parser import WRAPPERS, _skip_wrapper_args, _split_on_unquoted, _tokenize

RISK_THRESHOLD = 50

# ---------------------------------------------------------------------------
# should_preview
# ---------------------------------------------------------------------------

# An absolute path into one of these is just a spelled-out program name:
# `/usr/bin/git status` is read as `git status`.
_STANDARD_BIN_DIRS = frozenset({
    "/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/local/bin", "/usr/local/sbin",
    "/opt/homebrew/bin", "/snap/bin",
})

# Task runners and build tools: the command text names a target, and what the
# target does is written somewhere else.
_TASK_RUNNERS = frozenset({
    "make", "gmake", "just", "rake", "task", "invoke", "inv",
    "gradle", "gradlew", "mvn", "mvnw", "ant", "ninja", "bazel", "scons",
    "tox", "nox", "pytest", "py.test", "composer", "xargs",
    "npx", "pnpx", "bunx", "eval", "source", ".",
})

# Interpreters. Anything other than a bare version/help question runs code the
# classifier has not read: a script file, -c/-e text, a module, or stdin.
_INTERPRETERS = frozenset({
    "python", "python2", "python3", "node", "nodejs", "ruby", "perl", "php",
    "bash", "sh", "zsh", "dash", "ksh", "fish", "deno", "bun", "pwsh", "tsx", "ts-node",
})
_PYTHON_VERSIONED_RE = re.compile(r"^python\d+(\.\d+)?$")
_INFO_FLAGS = frozenset({"--version", "-V", "-VV", "-v", "--help", "-h", "-?", "--v8-options"})

_PACKAGE_MANAGERS = frozenset({"npm", "yarn", "pnpm", "bun"})
# Sub-commands that run a package script (or a downloaded program).
_PM_RUN = frozenset({
    "run", "run-script", "rum", "urn", "test", "t", "tst", "start", "stop", "restart",
    "exec", "x", "dlx", "create", "rebuild",
    # lifecycle script names, run directly by yarn/pnpm/bun and by `npm run`
    "preinstall", "postinstall", "prepublish", "prepublishOnly", "prepare", "prepack",
    "postpack", "pretest", "posttest", "prestart", "poststart", "prestop", "poststop",
    "prerestart", "postrestart", "preversion", "postversion",
    "install-test", "it", "cit", "install-ci-test",
})
# Sub-commands of yarn/pnpm/bun that are the tool's own, not a script name.
# Anything else after `yarn` / `pnpm` / `bun` is a package script
# (`yarn build`, `pnpm lint`) or, for bun, a file to run.
_PM_BUILTIN = frozenset({
    "install", "i", "add", "remove", "rm", "uninstall", "un", "upgrade", "up", "update",
    "info", "why", "list", "ls", "ll", "la", "config", "cache", "init", "link", "unlink",
    "login", "logout", "whoami", "publish", "pack", "outdated", "audit", "version",
    "versions", "bin", "global", "import", "set", "get", "store", "prune", "dedupe",
    "fetch", "licenses", "owner", "team", "tag", "view", "show", "help", "ci", "root",
    "prefix", "ping", "search", "doctor", "pm", "patch", "patch-commit", "plugin",
    "policies", "self-update", "completion", "access", "token", "profile", "fund",
    "explain", "query", "pkg", "sbom", "diff", "dist-tag", "docs", "repo", "bugs",
    "edit", "explore", "find-dupes", "deprecate", "unpublish", "star", "stars",
    "shrinkwrap", "adduser", "env", "setup", "server", "licenses", "constraints",
    "npm", "stage", "unplug", "generate-lock-entry", "check", "autoclean", "upgrade-interactive",
})
# Package-manager flags that take a separate value.
_PM_VALUE_FLAGS = frozenset({
    "--prefix", "-C", "--dir", "--cwd", "--filter", "-F", "-w", "--workspace",
    "--registry", "--userconfig", "--cache", "--loglevel", "--reporter",
})

_SUBCOMMAND_RUNNERS = {
    "cargo": frozenset({"run", "test", "build", "bench", "b", "r", "t", "nextest", "make", "xtask"}),
    "go": frozenset({"run", "generate", "test"}),
    "dotnet": frozenset({"run", "test"}),
    "bundle": frozenset({"exec"}),
    "deno": frozenset({"run", "task", "test", "eval", "bench", "compile", "repl"}),
    "poetry": frozenset({"run"}),
    "uv": frozenset({"run"}),
    "pipenv": frozenset({"run"}),
    "docker-compose": frozenset({"run", "exec"}),
}
_FIND_EXEC = frozenset({"-exec", "-execdir", "-ok", "-okdir"})

# Words that prefix the real command without changing which command it is.
_EXTRA_WRAPPERS = frozenset({"command", "exec", "builtin", "setsid", "stdbuf", "unbuffer", "watch"})
_SHELL_KEYWORDS = frozenset({"if", "then", "elif", "else", "do", "while", "until", "!", "{", "(", "time"})
_ENV_ASSIGNMENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_SCRIPT_EXTS = (
    ".sh", ".bash", ".zsh", ".py", ".js", ".mjs", ".cjs", ".ts", ".rb", ".pl", ".php", ".ps1",
)
_SUBSTITUTION_RE = re.compile(r"\$\(([^()]*(?:\([^()]*\)[^()]*)*)\)|`([^`]*)`")
_SEGMENT_DELIMITERS = ["&&", "||", "|&", ";", "\n", "|", "&"]


def _segments(command):
    """Every simple command in `command`: chain, pipe and background pieces,
    plus the inside of each $( ) and backtick substitution."""
    texts = [command]
    for m in _SUBSTITUTION_RE.finditer(command):
        inner = m.group(1) if m.group(1) is not None else m.group(2)
        if inner and inner.strip():
            texts.append(inner)
    out = []
    for text in texts:
        for seg, _delim in _split_on_unquoted(text, _SEGMENT_DELIMITERS):
            seg = seg.strip()
            if seg:
                out.append(seg)
    return out


def _strip_prefix(tokens):
    """Drop shell keywords, VAR=value assignments and wrapper words (sudo, env,
    timeout, ...) so tokens[0] is the program that really runs."""
    for _ in range(8):
        before = len(tokens)
        while tokens and (tokens[0] in _SHELL_KEYWORDS or tokens[0][:1] in "({"):
            if tokens[0] in _SHELL_KEYWORDS:
                tokens = tokens[1:]
            else:  # "(cmd" / "{cmd": a group opener glued to the first word
                glued = tokens[0].lstrip("({")
                tokens = ([glued] if glued else []) + tokens[1:]
        while tokens and _ENV_ASSIGNMENT_RE.match(tokens[0]):
            tokens = tokens[1:]
        if tokens and tokens[0] in WRAPPERS:
            tokens = _skip_wrapper_args(tokens[0], tokens[1:])
        elif tokens and tokens[0] in _EXTRA_WRAPPERS:
            tokens = tokens[1:]
            while tokens and tokens[0].startswith("-"):
                tokens = tokens[1:]
        if len(tokens) == before:
            break
    return tokens


def _pm_subcommand(args):
    i = 0
    while i < len(args):
        tok = args[i]
        if tok in _PM_VALUE_FLAGS:
            i += 2
            continue
        if tok.startswith("-"):
            i += 1
            continue
        return tok, args[i + 1:]
    return None, []


def _package_manager_is_opaque(name, args):
    sub, rest = _pm_subcommand(args)
    if sub is None:
        return False  # `npm --version`; bare `yarn`/`pnpm`/`bun` print help or install
    if sub in _PM_RUN:
        return True
    if sub in ("workspace", "workspaces", "recursive", "multi"):
        # `yarn workspace web build`, `pnpm recursive run test`
        sub2, _ = _pm_subcommand(rest[1:] if sub == "workspace" else rest)
        return sub2 is not None and sub2 not in ("info", "list", "ls")
    if name == "npm":
        return False
    return sub not in _PM_BUILTIN


def _interpreter_is_opaque(args):
    if not args:
        return True  # reads its program from stdin
    return not all(a in _INFO_FLAGS for a in args)


def _segment_is_opaque(segment):
    tokens = _strip_prefix(_tokenize(segment))
    if not tokens:
        return False
    head = tokens[0].rstrip(")")
    args = [t for t in tokens[1:] if t != ")"]
    if not head or head[0] in "<>" or head.isdigit():
        return False  # the tail of a redirection (`2>&1`, `&>/dev/null`), not a command
    if "/" in head or head.startswith("~"):
        directory, base = os.path.split(head)
        if head.startswith("/") and os.path.normpath(directory) in _STANDARD_BIN_DIRS and base:
            head = base
        else:
            return True  # ./x, scripts/x.sh, ~/bin/x, $HOME/x, /opt/tool/run
    elif head.lower().endswith(_SCRIPT_EXTS):
        return True  # a script on PATH, named as a file
    if head in _TASK_RUNNERS:
        return not (args and all(a in _INFO_FLAGS for a in args))
    if head in _PACKAGE_MANAGERS:
        if _package_manager_is_opaque(head, args):
            return True
        if head != "bun":
            return False
        sub, _ = _pm_subcommand(args)
        return sub is not None and sub not in _PM_BUILTIN
    if head in _INTERPRETERS or _PYTHON_VERSIONED_RE.match(head):
        return _interpreter_is_opaque(args)
    if head in _SUBCOMMAND_RUNNERS:
        sub, _ = _pm_subcommand(args)
        return sub in _SUBCOMMAND_RUNNERS[head]
    if head == "find":
        return any(a in _FIND_EXEC for a in args)
    if head in ("docker", "podman") and args[:1] == ["compose"]:
        sub, _ = _pm_subcommand(args[1:])
        return sub in ("run", "exec")
    return False


def hands_off_control(command):
    """True when any part of the command runs something whose effect is not
    written in the command text."""
    for seg in _segments(command):
        if _segment_is_opaque(seg):
            return True
    return False


# ---------------------------------------------------------------------------
# Commands whose text is readable but whose effect is not
# ---------------------------------------------------------------------------

# `sed -i ... config.yml` and `echo x > plan.md` are easy to read, yet the text
# does not say what was in the file, or whether anything else holds a copy.
_CHANGES_FILES = frozenset({
    "cp", "mv", "ln", "chmod", "truncate", "dd", "install", "patch", "rsync", "tee", "split", "csplit", "tar", "zip",
    "unzip", "7z", "gzip", "gunzip", "bzip2", "xz", "zstd", "openssl", "gpg", "shred", "rename", "sqlite3", "ed", "ex", "rm",
    "rmdir", "unlink", "setfacl", "setfattr", "strip", "crontab",
})
_GIT_CHANGES = frozenset({
    "add", "checkout", "restore", "switch", "reset", "rm", "mv", "clean", "rebase", "merge", "cherry-pick", "revert", "push",
    "gc", "prune", "update-ref", "symbolic-ref", "filter-branch", "filter-repo", "replace", "am", "apply", "pull",
    "update-index", "worktree", "submodule", "bisect", "notes", "archive", "bundle", "hash-object", "commit-tree", "fast-import",
})
_GIT_VALUE_FLAGS = frozenset({"-C", "-c", "--git-dir", "--work-tree", "--namespace"})
_REDIRECT_RE = re.compile(r"(?:^|[^<>&=-])(?:\d|&)?>{1,2}\|?\s*(?!&|\s*/dev/(?:null|stdout|stderr|tty)\b)\S")
_QUOTED_RE = re.compile(r"'[^']*'|\"(?:[^\"\\]|\\.)*\"")
_SECRET_WORD_RE = re.compile(
    r"(?:^|[\s/\"'=<@(:])\.env(?:\.(?!example|sample|template|dist|defaults)[\w.-]+)?(?=$|[\s\"';|&)<>])|\.(?:ssh|aws|gnupg|kube|docker|azure)/|"
    r"\.(?:netrc|npmrc|pypirc|pgpass|git-credentials|htpasswd|tfvars|pem|p12|pfx|jks|keystore|kdbx)\b|\bid_(?:rsa|dsa|ecdsa|ed25519)\b|"
    r"credential|secret|passwo?r?d|passphrase|private[_-]?key|api[_-]?key|token|/proc/\S*environ|"
    r"\$\{?!?\w*(?:KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL)\w*", re.I)
_PRINTS_ENV_RE = re.compile(r"(?:^|[;&|(`]\s*)(?:env|printenv|set|export|declare)(?:\s+-[pxv0]+)?\s*(?:$|[;&|)`>])")
_CURL_SENDS_RE = re.compile(r"\s(?:-d|-F|-T|-o|-O|-X|--data\S*|--form\S*|--upload-file|--output|--request|--post-\S+|--json)\b")


def _segment_changes_something(segment):
    tokens = _strip_prefix(_tokenize(segment))
    if not tokens:
        return False
    head, args = os.path.basename(tokens[0].rstrip(")")), tokens[1:]
    if "$" in tokens[0] or "\\" in tokens[0] or "`" in tokens[0]:
        return True  # the program's name is worked out when it runs
    if head in _CHANGES_FILES:
        return not (args and all(a in _INFO_FLAGS for a in args))
    if head in ("sed", "yq", "sponge", "perl", "gsed"):
        return head == "sponge" or any(re.match(r"-\w*i|--in-?place", a) for a in args)
    if head == "sort":
        return any(a.startswith(("-o", "--output")) for a in args)
    if head in ("awk", "gawk", "mawk"):
        return any(">" in a or "system(" in a or "| " in a for a in args)
    if head == "find":
        return any(a in ("-delete", "-fprint", "-fprintf", "-fls") for a in args)
    if head in ("curl", "wget"):
        return bool(_CURL_SENDS_RE.search(segment)) or head == "wget"
    if head == "git":
        i = 0
        while i < len(args) and args[i].startswith("-"):
            i += 2 if args[i] in _GIT_VALUE_FLAGS else 1
        sub, rest = (args[i], args[i + 1:]) if i < len(args) else ("", [])
        words = [a for a in rest if not a.startswith("-")]
        if sub == "clean" and any(re.match(r"-\w*n|--dry-run", a) for a in rest):
            return False
        if sub in _GIT_CHANGES:
            return not (sub in ("worktree", "notes") and words[:1] in ([], ["list"], ["show"]))
        if sub == "stash":
            return words[:1] not in (["list"], ["show"])
        if sub in ("branch", "tag"):
            return any(re.match(r"-\w*[dDfmM]|--delete|--force|--move", a) for a in rest) or "$" in segment or "`" in segment
        if sub == "remote":
            return words[:1] not in ([], ["show"], ["get-url"])
        if sub == "reflog":
            return words[:1] in (["expire"], ["delete"])
        if sub == "config":
            return len(words) >= 2 and not any(a.startswith(("--get", "-l", "--list")) for a in rest) \
                or any(a.startswith(("--unset", "--remove", "--replace", "--add", "-e", "--edit")) for a in rest)
        if sub == "commit":
            return "$(" in segment or "`" in segment or "--amend" in rest or any(re.match(r"-\w*a", a) for a in rest if a[:2] != "--")
        return "--output" in segment
    return False


def effect_needs_a_look(command):
    """True for a command that is easy to read but changes files, git or
    settings, or opens something secret: only running it shows the effect."""
    if _SECRET_WORD_RE.search(command) or _PRINTS_ENV_RE.search(command):
        return True
    if _REDIRECT_RE.search(_QUOTED_RE.sub("Q", command)):
        return True
    return any(_segment_changes_something(seg) for seg in _segments(command))


def should_preview(command, intent, risk_score):
    """Preview only what the classifier cannot vouch for: an unread command
    (intent unknown), a risky one (score 50+), one that hands control to a
    script, task runner, package script or interpreter, or one that changes
    files, git or settings or opens something secret. Never raises; a command
    this function cannot read is one worth previewing."""
    try:
        if not isinstance(command, str) or not command.strip():
            return False
        if intent == "unknown":
            return True
        try:
            if float(risk_score) >= RISK_THRESHOLD:
                return True
        except (TypeError, ValueError):
            return True
        return hands_off_control(command) or effect_needs_a_look(command)
    except Exception:  # noqa: BLE001
        return True


# ---------------------------------------------------------------------------
# Timeout memory
# ---------------------------------------------------------------------------

TIMEOUT_MEMORY_SECONDS = 24 * 3600
_TIMEOUT_MEMORY_CAP = 300


def _user_tag():
    try:
        return str(os.getuid())
    except AttributeError:  # Windows
        return re.sub(r"[^A-Za-z0-9._-]", "_", os.environ.get("USERNAME") or "user")


def timeout_memory_path():
    """One file per user in the tempdir the hook already keeps its state in."""
    return os.path.join(tempfile.gettempdir(), "dashclaw_preview_timeouts_" + _user_tag() + ".json")


def _timeout_key(command, cwd):
    h = hashlib.sha256()
    h.update((cwd or "").encode("utf-8", "replace"))
    h.update(b"\0")
    h.update((command or "").encode("utf-8", "replace"))
    return h.hexdigest()


def _load_timeouts(now):
    try:
        with open(timeout_memory_path(), "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    fresh = {}
    for key, at in data.items():
        if isinstance(at, (int, float)) and not isinstance(at, bool) \
                and 0 <= now - at <= TIMEOUT_MEMORY_SECONDS:
            fresh[str(key)] = at
    return fresh


def remember_timeout(command, cwd, now=None):
    """Note that `command` in `cwd` ran past the preview time limit."""
    try:
        now = time.time() if now is None else now
        entries = _load_timeouts(now)
        entries[_timeout_key(command, cwd)] = now
        if len(entries) > _TIMEOUT_MEMORY_CAP:
            newest = sorted(entries.items(), key=lambda kv: kv[1])[-_TIMEOUT_MEMORY_CAP:]
            entries = dict(newest)
        path = timeout_memory_path()
        tmp = "%s.%d.tmp" % (path, os.getpid())
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(entries, fh)
        os.replace(tmp, path)
    except Exception:  # noqa: BLE001 - memory is a courtesy, never a failure
        pass


def timed_out_recently(command, cwd, now=None):
    """True when the same command in the same folder hit the limit in the last day."""
    try:
        now = time.time() if now is None else now
        return _timeout_key(command, cwd) in _load_timeouts(now)
    except Exception:  # noqa: BLE001
        return False


# ---------------------------------------------------------------------------
# The payload
# ---------------------------------------------------------------------------

_STATUSES = ("observed", "partial", "unavailable")
_VERDICTS = ("harmless", "harmful", "unknown")
_SEVERITIES = ("harm", "note", "info")

TIMEOUT_SKIP_LIMIT = (
    "It ran past the preview time limit last time, so it was not previewed again."
)


def _int_or_none(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value)


def _public_effects(effects):
    out = []
    for e in effects if isinstance(effects, list) else []:
        if not isinstance(e, dict):
            continue
        severity = e.get("severity")
        examples = e.get("examples")
        out.append({
            "kind": str(e.get("kind") or "")[:64],
            "severity": severity if severity in _SEVERITIES else "info",
            "text": str(e.get("text") or "")[:400],
            "count": max(0, _int_or_none(e.get("count")) or 0),
            "examples": [str(x)[:200] for x in (examples if isinstance(examples, list) else [])[:6]],
        })
        if len(out) == 12:
            break
    return out


def public_effect(result, applies_snapshot=None):
    """The `observed_effect` object for the guard: the RFC's fields, capped to
    its sizes. Never the stage path, the stats or anything else the engine
    keeps for itself. `applies_snapshot` is the hook's decision; left out, a
    value already on `result` is used, else false."""
    result = result if isinstance(result, dict) else {}
    if applies_snapshot is None:
        applies_snapshot = result.get("applies_snapshot") is True
    status = result.get("status")
    verdict = result.get("verdict")
    limits = result.get("limits")
    return {
        "v": 1,
        "status": status if status in _STATUSES else "unavailable",
        "verdict": verdict if verdict in _VERDICTS else "unknown",
        "headline": str(result.get("headline") or "")[:300],
        "effects": _public_effects(result.get("effects")),
        "limits": [str(x)[:400] for x in (limits if isinstance(limits, list) else [])[:6]],
        "exit_code": _int_or_none(result.get("exit_code")),
        "timed_out": bool(result.get("timed_out")),
        "duration_ms": max(0, _int_or_none(result.get("duration_ms")) or 0),
        "run_ms": max(0, _int_or_none(result.get("run_ms")) or 0),
        "applies_snapshot": bool(applies_snapshot),
    }


def not_run_result(reason):
    """What to report when no preview ran, so the card can say so."""
    return {
        "v": 1, "status": "unavailable", "verdict": "unknown",
        "headline": "The effect could not be observed: %s." % reason,
        "effects": [], "limits": ["The effect was not observed: %s." % reason],
        "exit_code": None, "timed_out": False, "duration_ms": 0, "run_ms": 0,
        "stage": None, "committable": False,
    }


def timeout_skip_result():
    """What to report for a command that is in the timeout memory."""
    return {
        "v": 1, "status": "unavailable", "verdict": "unknown",
        "headline": "The effect could not be observed: it ran past the preview time limit last time.",
        "effects": [], "limits": [TIMEOUT_SKIP_LIMIT],
        "exit_code": None, "timed_out": False, "duration_ms": 0, "run_ms": 0,
        "stage": None, "committable": False,
    }
