"""Decide whether a command needs an effect preview.

Three answers:
  * readable:  every part of the command is on a short list of commands that
               only read (ls, cat, grep, git status...) and nothing is
               redirected into a file. Its text already says what it does, so
               no preview and no added wait.
  * network:   every part that could change anything talks to another machine
               (curl, git push, npm install). With the network cut there is
               nothing to observe there. But some of these also run scripts
               from this project (an npm postinstall, a git pre-push hook);
               local_scripts() names those so they can be previewed alone.
  * preview:   anything else. A script, a Makefile target, an interpreter, or
               a command that writes or deletes: run it in the snapshot.

The read-only test is deliberately strict. Anything it cannot parse or does
not recognise gets a preview.
"""

import json
import os
import re
import shlex

_READ_ONLY = frozenset({
    "ls", "cat", "head", "tail", "grep", "egrep", "fgrep", "rg", "ag", "wc", "pwd", "cd",
    "which", "type", "whoami", "id", "date", "printenv", "stat", "file", "du", "df",
    "ps", "sort", "uniq", "cut", "tr", "jq", "test", "[", "true", "false", "echo", "printf",
    "basename", "dirname", "realpath", "readlink", "tree", "diff", "cmp", "comm", "nl",
    "column", "hostname", "uname", "sleep", "seq", "md5sum", "sha1sum", "sha256sum",
    "sha512sum", "cksum", "strings", "hexdump", "xxd", "od", "nproc", "free", "uptime",
    "tty", "locale", "getconf", "fd", "tac", "rev", "fold", "expand", "pushd", "popd",
    "dirs", "export", "set", "unset", "wait", ":", "less", "more", "bat",
    "Get-Content", "Get-ChildItem", "Get-Location", "Select-String", "Test-Path",
})
_GIT_READ_ONLY = frozenset({
    "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "blame", "describe",
    "shortlog", "cat-file", "grep", "for-each-ref", "merge-base", "name-rev", "count-objects",
    "whatchanged", "check-ignore", "var", "version", "help", "rev-list", "show-ref",
    "diff-tree", "diff-index", "diff-files",
})
# Options that make an otherwise read-only command write a file or start
# another program.
_WRITING_OPTIONS = {
    "sort": ("-o", "--output", "--compress-program"),
    "tree": ("-o",),
    "fd": ("-x", "-X", "--exec"),
    "rg": ("--pre", "--hostname-bin"),
    "ag": ("--pager",),
    "bat": ("--pager",),
    "date": ("-s", "--set"),
    "file": ("-C", "--compile"),
    "git": ("--output", "--ext-diff", "--exec-path", "--open-files-in-pager", "-O", "-c",
            "--config-env", "--textconv"),
    "xxd": ("-r",),
}
# Commands whose second plain argument is a file they write.
_SECOND_ARGUMENT_WRITES = frozenset({"uniq", "xxd", "hostname"})
# Variables that decide which program a plain name or git runs.
_STEERING_VARIABLE = re.compile(
    r"^(PATH|LD_\w+|DYLD_\w+|BASH_ENV|ENV|SHELLOPTS|PROMPT_COMMAND|PS4|GIT_\w+|\w*PAGER|"
    r"LESSOPEN|LESSCLOSE|EDITOR|VISUAL|NODE_OPTIONS|PYTHON\w+|PERL5\w+|RUBYOPT)$")
_SAFE_SED = re.compile(
    r"^(\d+|\$)?(,(\d+|\$))?p$|^\d+(,(\d+|\$))?[dq]$|^/[^/]*/(,/[^/]*/)?[pd]$|"
    r"^s([/|#,])(?:(?!\4).)*\4(?:(?!\4).)*\4[gpI0-9]*$")
_SYSTEM_FOLDERS = ("/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/sbin", "/usr/sbin")
_VERSION_FLAGS = frozenset({"-v", "-V", "--version", "-h", "--help"})
# These read a file from the project before they look at their arguments.
_READS_PROJECT_FIRST = frozenset({"make", "gmake", "just", "task", "rake", "gradle", "mvn"})
_FIND_ACTIONS = frozenset({"-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0",
                           "-fprintf", "-fls"})
_WRAPPERS = frozenset({"time", "nice", "command", "builtin", "nohup", "stdbuf", "ionice"})
_NETWORK = frozenset({
    "curl", "wget", "ssh", "scp", "sftp", "ftp", "nc", "ncat", "telnet", "ping", "dig",
    "nslookup", "host", "gh", "aws", "gcloud", "gsutil", "az", "kubectl", "helm", "terraform",
    "tofu", "pulumi", "doctl", "heroku", "vercel", "netlify", "fly", "flyctl", "supabase",
    "firebase", "wrangler", "psql", "mysql", "redis-cli", "mongosh", "mongo", "apt",
    "apt-get", "yum", "dnf", "brew", "apk", "pacman", "snap", "docker", "podman",
})
_NETWORK_SUB = {
    "git": frozenset({"push", "pull", "fetch", "clone", "ls-remote"}),
    "npm": frozenset({"install", "i", "ci", "add", "publish", "update", "audit", "login",
                      "view", "info", "outdated"}),
    "pnpm": frozenset({"install", "i", "add", "publish", "update", "dlx", "fetch"}),
    "yarn": frozenset({"install", "add", "publish", "upgrade", "dlx"}),
    "bun": frozenset({"install", "add", "publish", "update"}),
    "pip": frozenset({"install", "download"}),
    "pip3": frozenset({"install", "download"}),
    "uv": frozenset({"sync", "add", "lock", "pip"}),
    "poetry": frozenset({"install", "add", "update", "lock", "publish"}),
    "cargo": frozenset({"install", "add", "update", "fetch", "publish"}),
    "go": frozenset({"get", "install"}),
    "gem": frozenset({"install", "push"}),
    "bundle": frozenset({"install", "update"}),
    "composer": frozenset({"install", "update", "require"}),
}
_CONTROL = frozenset({"|", "||", "&&", ";", "&", "|&", "\n"})


def _tokens(command):
    """Shell words and operators. shlex treats a newline as a space, but to a
    shell it ends a command, so each line is read on its own; a quote that
    spans lines then fails to parse, which means "preview it"."""
    tokens = []
    for line in command.replace("\\\n", " ").replace("\r", "\n").split("\n"):
        if line.lstrip().startswith("#"):
            continue
        lexer = shlex.shlex(line, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens.extend(lexer)
        tokens.append("\n")
    return tokens


def _segments(tokens):
    segment = []
    for token in tokens:
        if token in _CONTROL:
            if segment:
                yield segment
            segment = []
        else:
            segment.append(token)
    if segment:
        yield segment


def _strip_prefix(words):
    """Drop leading VAR=value assignments and transparent wrappers. Returns
    None when an assignment changes which program will run."""
    index = 0
    while index < len(words):
        word = words[index]
        name = word.split("=", 1)[0]
        if "=" in word and name.replace("_", "a").isalnum() and not name[0].isdigit():
            if _STEERING_VARIABLE.match(name):
                return None
            index += 1
        elif word in _WRAPPERS:
            index += 1
        elif word == "timeout" and index + 1 < len(words):
            index += 2
        elif word == "env" and index + 1 < len(words) and not words[index + 1].startswith("-"):
            index += 1
        else:
            break
    return words[index:]


def _has_option(args, options):
    for arg in args:
        for option in options:
            if arg == option or (option.startswith("--") and arg.startswith(option + "=")):
                return True
            # Short options can be glued together (`-uo out`) or to a value.
            if len(option) == 2 and arg.startswith("-") and not arg.startswith("--") \
                    and option[1] in arg[1:]:
                return True
    return False


def _sed_reads_only(args):
    script_seen = False
    index = 0
    while index < len(args):
        arg = args[index]
        if arg in ("-n", "-E", "-r", "-s", "-u", "--quiet", "--silent", "--regexp-extended"):
            index += 1
            continue
        if arg in ("-e", "--expression"):
            index += 1
            if index >= len(args) or not all(_SAFE_SED.match(p.strip()) for p in args[index].split(";")):
                return False
            script_seen = True
        elif arg.startswith("-") and arg != "-":
            return False
        elif not script_seen:
            if not all(_SAFE_SED.match(part.strip()) for part in arg.split(";")):
                return False
            script_seen = True
        index += 1
    return script_seen


def _segment_kind(words):
    """'read', 'network' or 'effect' for one simple command."""
    # Redirections: anything written to a real file is an effect.
    cleaned = []
    index = 0
    while index < len(words):
        word = words[index]
        if word and set(word) <= set("<>&") and (">" in word or "<" in word):
            target = words[index + 1] if index + 1 < len(words) else ""
            if "<<" in word:
                return "effect"  # heredoc: body is not tokenised here
            if ">" in word:
                dup = word.endswith("&") and (target.isdigit() or target == "-")
                if not dup and target != "/dev/null":
                    return "effect"
            index += 2
            continue
        cleaned.append(word)
        index += 1
    # A trailing fd number left by `2>&1` style splits is not an argument.
    if any("$(" in w or "`" in w or w.startswith(("<(", ">(")) for w in cleaned):
        return "effect"
    words = _strip_prefix(cleaned)
    if words is None:
        return "effect"
    if not words or words == ["env"]:
        return "read"
    # A path only counts as the tool it is named after in a system folder.
    base = words[0]
    if "/" in base and os.path.dirname(base) in _SYSTEM_FOLDERS:
        base = os.path.basename(base)
    args = words[1:]
    if _has_option(args, _WRITING_OPTIONS.get(base, ())):
        return "effect"
    if base in _SECOND_ARGUMENT_WRITES and \
            len([a for a in args if not a.startswith("-")]) > (0 if base == "hostname" else 1):
        return "effect"
    if base in ("export", "set") and any(
            _STEERING_VARIABLE.match(a.split("=", 1)[0]) for a in args):
        return "effect"
    if base in _READ_ONLY:
        return "read"
    if base == "find":
        return "effect" if any(a in _FIND_ACTIONS for a in args) else "read"
    if base == "sed":
        return "read" if _sed_reads_only(args) else "effect"
    if base == "awk":
        return "effect" if any(c in " ".join(args) for c in (">", "system", "|", "@")) or \
            _has_option(args, ("-f", "-i", "--file", "--include", "-l", "--load", "-E", "--exec")) \
            else "read"
    sub = next((a for a in args if not a.startswith("-")), "")
    if base == "git":
        if sub in _GIT_READ_ONLY:
            return "read"
        if sub in ("branch", "tag", "stash", "remote", "config", "worktree", "reflog"):
            rest = [a for a in args if a != sub]
            if sub == "stash":
                return "read" if rest[:1] in (["list"], ["show"]) else "effect"
            if sub == "config":
                return "read" if any(a in ("--get", "--list", "-l", "--get-all", "--get-regexp")
                                     for a in rest) else "effect"
            if sub in ("remote", "worktree", "reflog"):
                return "read" if not [a for a in rest if not a.startswith("-")] or rest[:1] in (
                    ["show"], ["list"], ["-v"], ["get-url"]) else "effect"
            # branch / tag: listing forms only
            if any(a in ("-d", "-D", "-m", "-M", "-f", "--delete", "--move", "--force", "-c", "-C",
                         "-a", "-s", "-u", "--set-upstream-to", "--unset-upstream", "--edit-description")
                   and not (sub == "branch" and a == "-a") for a in rest):
                return "effect"
            positional = [a for a in rest if not a.startswith("-")]
            return "read" if not positional or any(a in ("--list", "-l", "--contains", "--merged",
                                                         "--no-merged", "--points-at") for a in rest) \
                else "effect"
        if sub in _NETWORK_SUB["git"]:
            return "network"
        return "effect"
    if base in _NETWORK:
        return "network"
    if base in _NETWORK_SUB and sub in _NETWORK_SUB[base]:
        return "network"
    if args and "/" not in base and base not in _READS_PROJECT_FIRST and \
            all(a in _VERSION_FLAGS for a in args):
        return "read"
    return "effect"


def _git_runs_project_code(cwd):
    """True when this repository's own config makes a plain `git status` or
    `git diff` start a program (a file system monitor, a diff driver)."""
    from .gitstate import config_programs, find_repo
    repo = find_repo(cwd)
    return bool(repo) and any(
        name in ("external", "fsmonitor", "textconv", "clean", "smudge", "process", "command")
        for name, _value in config_programs(os.path.join(repo, ".git", "config")))


_SENDERS = frozenset({"curl", "wget", "nc", "ncat", "telnet", "http", "https", "xh"})
_FILE_ARGUMENT = re.compile(r"^(?:-d|-F|-T|-K|--config|--data(?:-\w+)?|--json|--form|--upload-file|--post-file|--body-file)"
                            r"(?:=|$)|^-[dF]@|^[\w.-]*=@|^@|^-T.|^-\w*K")

# These name a file without an @ in front.
_WHOLE_FILE = re.compile(r"^(?:-T|-\w*K|--config|--upload-file|--post-file|--body-file)")


def _hands_over_files(tokens):
    """True for a network command that is given something from this machine:
    curl -d @file, cat x | nc, scp .env. What it sends can be watched even
    though nobody answers."""
    from .secrets import is_secret_name
    piped, segment = False, []
    for token in tokens + ["\n"]:
        if token not in _CONTROL:
            segment.append(token)
            continue
        words = _strip_prefix(segment) or []
        if words and _segment_kind(segment) == "network":
            base = os.path.basename(words[0])
            if base in _SENDERS and (piped or "<" in words or any(
                    _FILE_ARGUMENT.match(w) and (_WHOLE_FILE.match(w) or "@" in w or "<" in after)
                    or w.startswith("@") or "=@" in w
                    for w, after in zip(words[1:], words[2:] + [""]))):
                return True
            if any(is_secret_name(os.path.basename(w.lstrip("@").partition(":")[0].rstrip("/")))
                   for w in words[1:] if not w.startswith("-") and "://" not in w):
                return True
        piped = token in ("|", "|&") and bool(words)
        segment = []
    return False


def _only_to_a_folder(tokens, cwd):
    """True when all that looks like network here is git talking to a remote
    that is a folder on this machine."""
    from .gitstate import find_repo, remote_is_a_folder
    for segment in _segments(tokens):
        if _segment_kind(segment) != "network":
            continue
        words = _strip_prefix(segment) or []
        if words[:1] != ["git"] or "clone" in words or any("://" in w or "@" in w for w in words):
            return False
    return remote_is_a_folder(find_repo(cwd))


def wants_preview(command, cwd=None):
    """(True, "effect") when the command should be previewed; otherwise
    (False, "readable" | "network" | "empty")."""
    if not command or not command.strip():
        return False, "empty"
    try:
        tokens = _tokens(command)
    except ValueError:
        return True, "effect"
    kinds = set()
    uses_git = False
    for segment in _segments(tokens):
        if segment and segment[0] in ("(", ")", "{", "}", "!"):
            segment = [w for w in segment if w not in ("(", ")", "{", "}", "!")]
        if any("(" in w and set(w) <= set("()") or w == ")" for w in segment):
            return True, "effect"
        uses_git = uses_git or "git" in segment
        kinds.add(_segment_kind(segment))
    if "effect" in kinds:
        return True, "effect"
    if uses_git and cwd and _git_runs_project_code(cwd):
        return True, "effect"
    if "network" in kinds:
        if _hands_over_files(tokens):
            return True, "effect"
        if uses_git and cwd and _only_to_a_folder(tokens, cwd):
            return True, "effect"
        return False, "network"
    return False, "readable"


_NODE_INSTALL = {
    "npm": frozenset({"install", "i", "ci", "add", "update", "publish"}),
    "pnpm": frozenset({"install", "i", "add", "update", "publish"}),
    "yarn": frozenset({"install", "add", "upgrade", "publish", ""}),
    "bun": frozenset({"install", "add", "update", "publish"}),
}
_LIFECYCLE = ("preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare")
_PUBLISH_LIFECYCLE = ("prepublishOnly", "prepack", "prepare", "postpack", "publish", "postpublish")


def local_scripts(command, cwd):
    """For a command that mostly talks to another machine: a shell command
    that runs just the parts of it that are scripts in this project, or None.
    `npm install` runs the project's own install scripts; `git push` runs its
    pre-push hook. The real command would run them out of sight."""
    from .gitstate import find_repo
    parts = []
    try:
        segments = list(_segments(_tokens(command)))
    except ValueError:
        return None
    for segment in segments:
        words = _strip_prefix(segment) or []
        if not words:
            continue
        base = words[0]
        sub = next((a for a in words[1:] if not a.startswith("-")), "")
        if base == "cd" and len(words) == 2:
            parts.append(("cd", words[1]))
        elif base in _NODE_INSTALL and sub in _NODE_INSTALL[base] and \
                "--ignore-scripts" not in words:
            folder = cwd
            for kind, value in parts:
                if kind == "cd":
                    folder = os.path.join(folder, os.path.expanduser(value))
            try:
                with open(os.path.join(folder, "package.json"), encoding="utf-8") as fh:
                    scripts = json.load(fh).get("scripts") or {}
            except (OSError, ValueError, AttributeError):
                continue
            names = _PUBLISH_LIFECYCLE if sub == "publish" else _LIFECYCLE
            for name in names:
                if isinstance(scripts, dict) and scripts.get(name):
                    parts.append(("run", "PATH=\"$PWD/node_modules/.bin:$PATH\" sh -c %s"
                                  % shlex.quote(str(scripts[name]))))
        elif base == "git" and sub in ("push", "pull") and "--no-verify" not in words:
            repo = find_repo(cwd)
            hooks = _hooks_folder(repo) if repo else None
            for hook in (("pre-push",) if sub == "push" else ("post-merge", "post-checkout")):
                path = os.path.join(hooks, hook) if hooks else ""
                if path and os.path.isfile(path) and os.access(path, os.X_OK):
                    parts.append(("run", "(cd %s && %s origin url </dev/null)"
                                  % (shlex.quote(repo), shlex.quote(path))))
    if not any(kind == "run" for kind, _value in parts):
        return None
    return "; ".join("cd " + shlex.quote(os.path.expanduser(value)) if kind == "cd" else value
                     for kind, value in parts)


def _hooks_folder(repo):
    folder = os.path.join(repo, ".git", "hooks")
    try:
        with open(os.path.join(repo, ".git", "config"), encoding="utf-8", errors="replace") as fh:
            match = re.search(r"(?im)^\s*hookspath\s*=\s*(.+?)\s*$", fh.read(65536))
    except OSError:
        return None
    if match:
        folder = os.path.join(repo, os.path.expanduser(match.group(1).strip('"')))
    return folder if os.path.isdir(folder) else None
