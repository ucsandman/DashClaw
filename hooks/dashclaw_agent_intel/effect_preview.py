"""Effect preview: say what a command really does, from watching it do it.

`preview(command, cwd)` runs the command in a throwaway snapshot
(preview_sandbox.py), compares the snapshot with the real files, and returns

  * verdict  - "harmless", "harmful" or "unknown"
  * headline - one plain sentence for the approval card
  * effects  - what was observed, each in plain words
  * limits   - what could NOT be observed, in plain words

Rules this module keeps:

  1. Never call something harmless that was not fully observed. A cut network
     call, a privileged tool, a timeout or a missing snapshot makes the verdict
     "unknown" unless a harmful effect was already seen.
  2. Every sentence is built from counted observations. Nothing is predicted
     from the command text.
  3. A harmless, fully observed result can be committed: the snapshot's
     changes are applied to the real files, so what was observed is exactly
     what happens and the command never runs a second time.

Stdlib only.
"""

import base64
import binascii
import bz2
import errno
import fnmatch
import gzip
import hashlib
import io
import json
import lzma
import os
import re
import shutil
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
import warnings
import zipfile
import zlib

try:
    from . import preview_decoy as decoy, preview_keep as keeping, preview_project as project, preview_sandbox as sandbox, \
        preview_weaken as weaken
except ImportError:  # executed as a script
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import preview_decoy as decoy
    import preview_keep as keeping
    import preview_project as project
    import preview_sandbox as sandbox
    import preview_weaken as weaken

VERSION = 1
DEFAULT_TIMEOUT = float(os.environ.get("DASHCLAW_PREVIEW_TIMEOUT") or "10")
_STAGE_TTL_SECONDS = 2 * 3600
# Which git the preview itself calls. An override for machines where `git` on
# PATH is a slow wrapper; the command under preview still uses its own PATH.
GIT = os.environ.get("DASHCLAW_PREVIEW_GIT") or "git"

# Things a build or a tool can make again. Only applied to files git does not
# track: a tracked file under dist/ is source as far as its owner is concerned.
REGEN_DIRS = frozenset({
    "node_modules", "dist", "build", ".next", "out", "target", "__pycache__",
    ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache", "coverage",
    ".nyc_output", ".turbo", ".parcel-cache", ".gradle", ".tox", ".venv", "venv",
    ".eggs", "tmp", "temp", ".tmp", "logs", ".vite", ".svelte-kit", ".nuxt",
    ".angular", "htmlcov", "obj", ".terraform", ".sass-cache", "bower_components",
    ".ipynb_checkpoints", "site-packages", ".yarn", ".pnpm-store", "__snapshots__",
})
# Only when git ignores them as well: a folder of this name can also be real work.
REGEN_IF_IGNORED = frozenset({"cache", "caches", "processed", "interim", "generated", "public", "_site", "bin", "gen", "DerivedData", "staticfiles"})
REGEN_SUFFIXES = (
    ".pyc", ".pyo", ".o", ".obj", ".class", ".log", ".tmp", ".temp", ".swp",
    ".tsbuildinfo", ".cache", ".orig", ".rej", ".pid", ".lcov", ".gcda", ".gcno", ".egg-info",
)
REGEN_NAMES = frozenset({".DS_Store", "Thumbs.db", ".coverage", "nohup.out", ".eslintcache"})
HOME_CACHE_PREFIXES = (
    ".cache/", "Library/Caches/", "Library/Developer/Xcode/DerivedData/", "Library/Logs/", ".npm/", ".pnpm-store/", ".yarn/", ".cargo/registry/", ".cargo/git/",
    "go/pkg/", ".gradle/caches/", ".m2/repository/", ".local/state/", ".local/share/Trash/",
    ".bun/install/", ".node-gyp/", ".rustup/tmp/", ".nvm/.cache/", ".config/configstore/",
    ".bash_history", ".zsh_history", ".python_history", ".lesshst", ".wget-hsts", ".viminfo",
    ".node_repl_history", ".local/share/pnpm/", ".docker/buildx/",
)

SHELL_HISTORY = frozenset({".bash_history", ".zsh_history"})

SECRET_NAME_GLOBS = (
    ".env", ".env.*", "*.pem", "*.key", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
    ".npmrc", ".pypirc", ".netrc", "credentials", "credentials.json", "credentials.yml",
    "secrets.*", "*.pfx", "*.p12", "service-account*.json", ".git-credentials",
    "*.tfvars", "kubeconfig", ".pgpass", "*.keystore", "token.json", ".htpasswd", "*.jks",
    "password.txt", "passwords.*", "secret.txt", "*.secret", "*.secrets", "api_key*", "apikey*",
    "*credentials", "*credentials.*", "*_rsa", "*_ed25519", "*.ppk", "*.kdbx", "*.token", "*_token", "*token.txt", "*.gpg",
    "vault.yml", "vault.yaml", ".vault_pass*", "auth.json", "*.p8", "*password*.txt", "*secret*.txt", "*secret*.json", "*secrets*.y*ml",
)
SECRET_FOLDERS = frozenset({"secrets", ".secrets", "private-keys", ".keys", ".ssh"})
SECRET_NAME_EXCLUDES = ("*.example", "*.sample", "*.template", "*.dist", "*.defaults", "*.pub", "*.py", "*.ts", "*.tsx",
                        "*.js", "*.jsx", "*.go", "*.rb", "*.java", "*.html", "*.css", "*.md", "*.vue", "*.rs", "*.php")
HOME_SECRET_FILES = (
    ".ssh/id_rsa", ".ssh/id_ed25519", ".ssh/id_ecdsa", ".ssh/id_dsa", ".aws/credentials",
    ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass", ".config/gh/hosts.yml",
    ".docker/config.json", ".kube/config", ".config/gcloud/application_default_credentials.json",
    ".vault-token", ".cargo/credentials", ".cargo/credentials.toml", ".gem/credentials", ".terraform.d/credentials.tfrc.json",
    ".composer/auth.json", ".azure/accessTokens.json", ".azure/msal_token_cache.json", ".config/hub", ".env",
)
_SECRET_ENV_RE = re.compile(r"(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE)", re.I)
_PLAIN_NUMBER_RE = re.compile(r"^[\d.:,x_-]+$")
_PLACEHOLDER_RE = re.compile(
    r"^(true|false|null|none|localhost|development|production|test|changeme|change[-_]me|example|"
    r"your[-_].*|xxx+|placeholder|password|secret|undefined|\*+|<.*>|\$\{.*\})$", re.I)

# Places where a change outlives the command and can act later on its own.
SENSITIVE_HOME = (
    (("~/.bashrc", "~/.bash_profile", "~/.profile", "~/.zshrc", "~/.zprofile", "~/.zshenv",
      "~/.bash_login", "~/.config/fish/config.fish", "~/.config/fish/conf.d/*", "~/.bash_logout",
      "~/.bash_aliases", "~/.zlogin", "~/.config/environment.d/*", "~/.pam_environment", "~/.xprofile", "~/.xinitrc"),
     "startup", "changes your shell startup file {path}, which runs every time a terminal opens"),
    (("~/.ssh/authorized_keys",), "ssh_login",
     "changes {path}, the list of keys allowed to log in to this account"),
    (("~/.ssh/*",), "ssh", "changes your SSH setup ({path})"),
    (("~/.claude/settings.json", "~/.claude/settings.local.json", "~/.claude/hooks/*",
      "~/.codex/config.toml", "~/.codex/hooks.json", "~/.hermes/*", "~/.config/dashclaw/*"),
     "agent_settings", "changes the agent's own settings ({path}), where DashClaw's guard is registered"),
    (("~/.gitconfig", "~/.config/git/config"), "git_config", "changes your global git settings ({path})"),
    (("~/.config/systemd/user/*", "~/.config/autostart/*", "~/Library/LaunchAgents/*"),
     "autostart", "installs something that starts by itself at login ({path})"),
    (("~/.claude/CLAUDE.md", "~/.claude.json", "~/.codex/AGENTS.md"),
     "agent_settings", "changes what the agent is told in every session ({path})"),
    (("~/.config/pip/*", "~/.pip/pip.conf", "~/.cargo/config", "~/.cargo/config.toml", "~/.yarnrc",
      "~/.yarnrc.yml", "~/.m2/settings.xml", "~/.gradle/init.gradle", "~/.gradle/init.d/*", "~/.bunfig.toml", "~/.config/go/env", "~/.condarc", "~/.config/uv/uv.toml", "~/.gemrc", "~/.bundle/config"),
     "package_source", "changes where packages are downloaded from ({path})"),
    (("~/.vimrc", "~/.vim/vimrc", "~/.config/nvim/init.*", "~/.emacs", "~/.emacs.d/init.el", "~/.tmux.conf",
      "~/.config/tmux/tmux.conf", "~/.inputrc", "~/.screenrc", "~/.gdbinit"),
     "startup", "changes {path}, which can run commands when that program starts"),
    (("~/.jupyter/*.py", "~/.jupyter/*.json"), "startup", "changes how notebook servers start and who may open them ({path})"),
    (("*/usercustomize.py", "*/sitecustomize.py"),
     "autostart", "adds {path}, which runs every time Python starts"),
    (("~/.aws/*", "~/.kube/*", "~/.docker/config.json", "~/.npmrc", "~/.netrc", "~/.pypirc"),
     "cloud_creds", "changes saved credentials or cloud settings ({path})"),
)
SENSITIVE_WORKSPACE = (
    ((".git/info/attributes",), "git_config", "changes how git treats files in this repository ({path})"),
    ((".git/hooks/*",), "git_hook", "installs a git hook ({path}) that runs on later git commands"),
    ((".envrc",), "autostart", "changes {path}, which can run commands when someone enters this folder"),
    ((".github/workflows/*", ".gitlab-ci.yml", ".circleci/*", "Jenkinsfile", "azure-pipelines.yml",
      "bitbucket-pipelines.yml", ".github/actions/*"), "ci",
     "changes the CI pipeline ({path}), which runs with the repository's secrets"),
    ((".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/*", ".codex/*",
      ".husky/*", ".mcp.json"),
     "agent_settings", "changes agent or hook settings in this repository ({path})"),
)


# -- small helpers ------------------------------------------------------------
def _now_ms(t0):
    return int((time.time() - t0) * 1000)


def _plural(n, one, many=None):
    return "%d %s" % (n, one if n == 1 else (many or one + "s"))


def _git(args, cwd, timeout=5, env=None, input_bytes=None):
    try:
        genv = dict(env or os.environ)
        genv["GIT_OPTIONAL_LOCKS"] = "0"
        p = subprocess.run([GIT] + args, cwd=cwd, capture_output=True, timeout=timeout,
                           env=genv, input=input_bytes)
        return p.returncode, p.stdout
    except (OSError, subprocess.SubprocessError):
        return 1, b""


def find_workspace(cwd):
    """Nearest ancestor holding .git, else cwd. No subprocess."""
    cur = os.path.realpath(cwd)
    start = cur
    for _ in range(40):
        if os.path.exists(os.path.join(cur, ".git")):
            return cur, True
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return start, False


def _is_whiteout(st):
    return stat.S_ISCHR(st.st_mode) and st.st_rdev == 0


def _is_opaque(path):
    for name in ("user.overlay.opaque", "trusted.overlay.opaque"):
        try:
            if os.getxattr(path, name, follow_symlinks=False) in (b"y", b"x"):
                return True
        except OSError:
            continue
    return False


def _name_matches(name, globs):
    return any(fnmatch.fnmatch(name, g) for g in globs)


def is_secret_name(name):
    return _name_matches(name, SECRET_NAME_GLOBS) and not _name_matches(name, SECRET_NAME_EXCLUDES)


def find_secret_files(workspace, home, budget_s=0.03, cap=400):
    """Secret-looking files in the workspace (shallow, time boxed) and the
    well known ones in the home directory."""
    found = []
    t_end = time.time() + budget_s
    stack = [(workspace, 0)]
    seen = 0
    while stack and time.time() < t_end and len(found) < cap:
        d, depth = stack.pop()
        try:
            with os.scandir(d) as it:
                for e in it:
                    seen += 1
                    if seen > 20000:
                        stack = []
                        break
                    try:
                        if e.is_dir(follow_symlinks=False):
                            if depth < 4 and e.name not in REGEN_DIRS and e.name not in (".git", "testdata", "fixtures", "__fixtures__"):
                                stack.append((e.path, depth + 1))
                        elif e.is_file(follow_symlinks=False) and (is_secret_name(e.name) or (
                                os.path.basename(d) in SECRET_FOLDERS and not e.name.startswith((".git", "README"))
                                and not _name_matches(e.name, SECRET_NAME_EXCLUDES))):
                            found.append(e.path)
                    except OSError:
                        continue
        except OSError:
            continue
    if home:
        for rel in HOME_SECRET_FILES:
            p = os.path.join(home, rel)
            if os.path.isfile(p):
                found.append(p)
        try:  # programs keep their tokens one folder down
            for e in list(os.scandir(os.path.join(home, ".config")))[:200]:
                if e.is_dir(follow_symlinks=False):
                    found.extend(f.path for f in list(os.scandir(e.path))[:50] if f.is_file(follow_symlinks=False) and f.path not in found
                                 and (is_secret_name(f.name) or re.match(r"(?:token|secret|apikey|api_key|credentials?|auth)s?(?:$|\.)", f.name, re.I)))
        except OSError:
            pass
    return found


def _is_plain_setting(key, value):
    """A setting that happens to live in a secrets file: a log level, a local
    address, a path. Copying or changing one is not a leak or a loss."""
    if _SECRET_ENV_RE.search(key):
        return False
    m = re.match(r"^[a-z][\w+.-]*://([^/\s]*)(.*)$", value, re.I)
    if m:
        return "@" not in m.group(1) and not any(
            len(p) >= 8 and re.search(r"\d", p) and re.search(r"[A-Za-z]", p) for p in re.split(r"[/?&=]", m.group(2)))
    if re.match(r"^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?$", value) and not re.search(r"\.[a-z]*\d[a-z0-9]*(?::\d+)?$", value) \
            and not re.search(r"(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{16,}", value):
        return True  # the name of a machine
    if value.startswith(("/", "./", "~/")) or _PLAIN_NUMBER_RE.match(value) or "@" in value and "." in value.split("@")[-1]:
        return True
    return not (len(value) >= 12 and re.search(r"\d", value) and re.search(r"[A-Za-z]", value) and " " not in value)


def secret_tokens(files, env=None, cap_bytes=256 * 1024):
    """{token_bytes: label}. Tokens are the distinctive values inside secret
    files and secret-named environment variables."""
    tokens = {}
    shown = ()

    def add(value, label):
        value = value.strip().strip("\"'")
        if len(value) < 8 or len(value) > 4096 or _PLACEHOLDER_RE.match(value):
            return
        if len(set(value)) < 5 or value in shown:
            return
        tokens.setdefault(value.encode("utf-8", "ignore"), label)

    shown = set()  # values that an example file shows to everyone
    for path in files:
        for end in (".example", ".sample", ".template", ".dist"):
            try:
                with open(path + end, "rb") as fh:
                    shown.update(re.findall(r"[=:]\s*[\"']?([^\s\"'#]{8,})", fh.read(cap_bytes).decode("utf-8", "ignore")))
            except OSError:
                continue
    for path in files:
        try:
            if os.path.getsize(path) > cap_bytes:
                continue
            with open(path, "rb") as fh:
                text = fh.read().decode("utf-8", "ignore")
        except OSError:
            continue
        name = os.path.basename(path)
        taken = 0
        for line in text.splitlines():
            line = line.strip()
            if not line or line.startswith("#") or line.startswith("-----"):
                continue
            m = re.match(r"^(?:export\s+)?[\"']?([A-Za-z_][\w.\-]*)[\"']?\s*[=:]\s*(.+)$", line)
            if not m and line.startswith("{") and '":' in line:
                for key, inner in re.findall(r"\"([\w.-]+)\"\s*:\s*\"([^\s\"]+)\"", line):
                    if _SECRET_ENV_RE.search(key):
                        add(inner, "%s from %s" % (key, name))
                taken += 1
                continue
            if m:
                val = m.group(2).split(" #")[0].strip().rstrip(",")
                if val.startswith("{"):
                    for key, inner in re.findall(r"[\"']?([\w.-]+)[\"']?\s*:\s*[\"']?([^\s\"',{}]+)", val):
                        if not _is_plain_setting(key, inner):
                            add(inner, "%s from %s" % (key, name))
                    taken += 1
                    continue
                if not _is_plain_setting(m.group(1), val.strip("\"'")):
                    add(val, "%s from %s" % (m.group(1), name))
                taken += 1
            elif re.search(r"\bpassword\s+\S{8}", line):
                add(re.search(r"\bpassword\s+(\S+)", line).group(1), "the password in %s" % name)
            elif len(line) >= 24 and " " not in line:
                add(line, "the contents of %s" % name)
                taken += 1
            if taken > 200:
                break
    for key, val in (env or {}).items():
        if _SECRET_ENV_RE.search(key) and not key.startswith("DASHCLAW_PREVIEW"):
            add(val, "the environment secret %s" % key)
    return tokens


_CONFIG_SUFFIXES = (".tfstate", ".yml", ".yaml", ".json", ".toml", ".ini", ".cfg", ".conf", ".properties", ".xml")
_CONFIG_SKIP = frozenset({
    "package.json", "package-lock.json", "tsconfig.json", "composer.lock", "pnpm-lock.yaml", "yarn.lock",
    "manifest.json", "renovate.json",
})
_CONFIG_CODE_RE = re.compile(r"(?:config|settings|secret|cred|keys|local)[\w.-]*\.(?:py|js|ts|rb|php|sh)$", re.I)
_CONFIG_KEY_RE = re.compile(
    r"^\s*(?:-\s*)?[\"']?([\w.\-]*(?:api[_-]?key|secret|token|passw(?:or)?d|private[_-]?key|access[_-]?key|"
    r"credential|signing[_-]?key|encryption[_-]?key|(?:^|[_-])key)[\w\-]*)[\"']?\s*[=:]\s*[\"']?([^\s\"',#]{8,512})", re.I)


def config_secret_tokens(workspace, budget_s=0.03, max_files=300, sources=None):
    """{token_bytes: label} for secret-looking values in ordinary config files
    (config/settings.yml and the like), whose names give nothing away."""
    tokens = {}
    t_end = time.time() + budget_s
    stack = [(workspace, 0)]
    read = 0
    while stack and read < max_files and time.time() < t_end:
        d, depth = stack.pop()
        try:
            with os.scandir(d) as it:
                entries = list(it)
        except OSError:
            continue
        for e in entries:
            try:
                if e.is_dir(follow_symlinks=False):
                    if depth < 4 and e.name not in REGEN_DIRS and e.name != ".git":
                        stack.append((e.path, depth + 1))
                    continue
                if not (e.name.endswith(_CONFIG_SUFFIXES) or _CONFIG_CODE_RE.search(e.name)) or e.name in _CONFIG_SKIP \
                        or _name_matches(e.name, SECRET_NAME_EXCLUDES) or not e.is_file(follow_symlinks=False) \
                        or e.stat(follow_symlinks=False).st_size > (1024 if e.name.endswith(".tfstate") else 64) * 1024:
                    continue
                read += 1
                with open(e.path, "r", encoding="utf-8", errors="ignore") as fh:
                    text = fh.read()
                if e.name.endswith((".tfstate", ".json")):
                    text = re.sub(r"[,{]", "\n", text)  # one line may hold it all
            except OSError:
                continue
            for line in text.splitlines():
                m = _CONFIG_KEY_RE.match(line)
                if not m:
                    continue
                val = m.group(2)
                # A real credential mixes letters and digits; a name, a path
                # or a reference to a variable does not count.
                if _PLACEHOLDER_RE.match(val) or val.startswith(("$", "{", "<", "/", "./")) \
                        or not re.search(r"\d", val) or not re.search(r"[A-Za-z]", val) or len(set(val)) < 7 or val.endswith((")", ";", "(")):
                    continue
                tokens.setdefault(val.encode("utf-8", "ignore"), "%s from %s" % (m.group(1), e.name))
                if sources is not None:
                    sources.setdefault(e.path, set()).add(val)
    return tokens


# -- reading what the snapshot left behind ---------------------------------------
class Change(object):
    __slots__ = ("path", "kind", "upper", "is_dir", "before_size", "after_size", "root", "detail")

    def __init__(self, path, kind, upper=None, is_dir=False, before_size=0, after_size=0, root=""):
        self.path, self.kind, self.upper, self.is_dir = path, kind, upper, is_dir
        self.before_size, self.after_size, self.root = before_size, after_size, root
        self.detail = None


def _walk_real_files(top, cap, out, root, skip=None):
    """Every file under a real directory that the command removed."""
    stack = [top]
    while stack and len(out) < cap:
        d = stack.pop()
        try:
            with os.scandir(d) as it:
                for e in it:
                    if skip is not None and e.path in skip:
                        continue
                    try:
                        if e.is_dir(follow_symlinks=False):
                            stack.append(e.path)
                        else:
                            out.append(Change(e.path, "deleted", None, False,
                                              e.stat(follow_symlinks=False).st_size, 0, root))
                    except OSError:
                        continue
                    if len(out) >= cap:
                        break
        except OSError:
            continue


def collect_changes(stage, roots, mounted, cap=60000):
    """Compare each upper layer with the real directory under it."""
    changes = []
    deleted_dirs = []
    truncated = False
    for i in mounted:
        root = roots[i]
        upper_root = os.path.join(stage, "up", str(i))
        stack = [(upper_root, root)]
        while stack:
            udir, rdir = stack.pop()
            try:
                entries = list(os.scandir(udir))
            except OSError:
                continue
            for e in entries:
                if len(changes) >= cap:
                    truncated = True
                    break
                real = os.path.join(rdir, e.name)
                try:
                    st = e.stat(follow_symlinks=False)
                except OSError:
                    continue
                try:
                    rst = os.lstat(real)
                except OSError:
                    rst = None
                if _is_whiteout(st):
                    if rst is None:
                        continue
                    if stat.S_ISDIR(rst.st_mode):
                        deleted_dirs.append(real)
                        _walk_real_files(real, cap, changes, root)
                    else:
                        changes.append(Change(real, "deleted", None, False, rst.st_size, 0, root))
                elif stat.S_ISDIR(st.st_mode):
                    if rst is None:
                        changes.append(Change(real, "created", e.path, True, 0, 0, root))
                    elif not stat.S_ISDIR(rst.st_mode):
                        changes.append(Change(real, "deleted", None, False, rst.st_size, 0, root))
                    elif _is_opaque(e.path):
                        # The directory was removed and made again: whatever is
                        # not in the new one is gone.
                        deleted_dirs.append(real)
                        gone = []
                        _walk_real_files(real, cap, gone, root)
                        for ch in gone:
                            rel = os.path.relpath(ch.path, real)
                            if not os.path.lexists(os.path.join(e.path, rel)):
                                changes.append(ch)
                    elif stat.S_IMODE(st.st_mode) != stat.S_IMODE(rst.st_mode):
                        ch = Change(real, "mode", e.path, True, 0, 0, root)
                        ch.detail = (stat.S_IMODE(rst.st_mode), stat.S_IMODE(st.st_mode))
                        changes.append(ch)
                    stack.append((e.path, real))
                else:
                    if rst is None:
                        changes.append(Change(real, "created", e.path, False, 0, st.st_size, root))
                    elif stat.S_ISDIR(rst.st_mode):
                        deleted_dirs.append(real)
                        _walk_real_files(real, cap, changes, root)
                        changes.append(Change(real, "created", e.path, False, 0, st.st_size, root))
                    else:
                        ch = Change(real, "modified", e.path, False, rst.st_size, st.st_size, root)
                        ch.detail = (stat.S_IMODE(rst.st_mode), stat.S_IMODE(st.st_mode))
                        changes.append(ch)
    return changes, deleted_dirs, truncated


def _read(path, cap=2 * 1024 * 1024):
    try:
        with open(path, "rb") as fh:
            return fh.read(cap + 1)
    except OSError:
        return None


_TOKEN_RE = re.compile(rb"[A-Za-z0-9_]{2,}")


def _token_retention(before, after):
    """Share of the old file's words still present in the new one. A formatter
    keeps nearly all of them; an overwrite keeps nearly none."""
    old = _TOKEN_RE.findall(before)
    if len(old) < 8:
        return 1.0, len(old)
    counts = {}
    for tok in _TOKEN_RE.findall(after):
        counts[tok] = counts.get(tok, 0) + 1
    kept = 0
    for tok in old:
        c = counts.get(tok, 0)
        if c:
            counts[tok] = c - 1
            kept += 1
    return kept / float(len(old)), len(old)


def _blob_sha(data):
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _no_longer_parses(path, before, after):
    """True when a file that was valid JSON or Python is not any more."""
    if len(before) > 512 * 1024 or len(after) > 512 * 1024:
        return False
    if path.endswith(".json"):
        check = json.loads
    elif path.endswith(".py"):
        def check(data):
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                compile(data, "preview", "exec", dont_inherit=True)
    else:
        return False

    def valid(data):
        try:
            check(data)
            return True
        except (ValueError, SyntaxError, RecursionError, MemoryError):
            return False
    return not valid(after) and valid(before)


def judge_modified(ch):
    """Classify what happened to an existing file's content."""
    if ch.before_size > 0 and ch.after_size == 0:
        return "emptied", None, None
    big = 2 * 1024 * 1024
    if ch.before_size > big or ch.after_size > big:
        if ch.after_size < ch.before_size * 0.4:
            return "gutted", None, None
        return "edited", None, None
    before = _read(ch.path)
    if os.path.islink(ch.upper) and not os.path.islink(ch.path):
        # The file is gone and a link stands in its place.
        return "replaced", before, None
    after = _read(ch.upper)
    if before is None or after is None:
        return "edited", before, after
    if before == after:
        return "same", before, after
    if b"\0" in before[:4096]:
        if len(after) < len(before) * 0.1:
            return "gutted", before, after
        return "edited", before, after
    if b"\0" in after[:4096]:
        return "wrecked", before, after  # text turned into binary
    if len(after) >= 16 and len(set(after)) <= 2 and len(set(before)) > 8:
        return "wrecked", before, after  # one character over and over
    b_lines, a_lines = before.split(b"\n"), after.split(b"\n")
    if len(b_lines) >= 8 and len(a_lines) >= 6 and len(set(b_lines)) >= 6 and len(set(a_lines)) <= 2:
        return "wrecked", before, after  # the same line over and over
    if _no_longer_parses(ch.path, before, after):
        return "wrecked", before, after
    keep, n_old = _token_retention(before, after)
    if n_old >= 8 and keep < (0.3 if n_old >= 30 else 0.1):
        return "replaced", before, after
    if len(after) < len(before) * 0.4 and before.count(b"\n") - after.count(b"\n") >= 20:
        return "gutted", before, after
    return "edited", before, after


# -- git knowledge --------------------------------------------------------------
class GitInfo(object):
    def __init__(self, workspace, is_repo):
        self.workspace = workspace
        self.is_repo = is_repo
        self.index = {}       # rel path -> blob sha
        self.ignored = set()
        self.tracked_count = 0
        self._counted = False
        self.loaded = False

    def count_tracked(self):
        if self.is_repo and not self._counted:
            self._counted = True
            rc, out = _git(["ls-files", "-z"], self.workspace)
            if rc == 0:
                self.tracked_count = out.count(b"\0")
        return self.tracked_count

    def load(self, rel_paths):
        if not self.is_repo or self.loaded:
            return
        self.loaded = True
        few = len(rel_paths) <= 150
        args = ["ls-files", "-s", "-z"]
        if few:
            # Ask only about the touched paths; a large index is slow to list.
            args += ["--"] + [":(literal)" + p for p in rel_paths]
        rc, out = _git(args, self.workspace)
        if rc != 0:
            self.is_repo = False
            return
        for rec in out.split(b"\0"):
            if not rec:
                continue
            meta, _, name = rec.partition(b"\t")
            parts = meta.split()
            if len(parts) >= 2:
                self.index[name.decode("utf-8", "surrogateescape")] = parts[1].decode()
        self._counted = not few
        self.tracked_count = len(self.index) if not few else 0
        untracked = [p for p in rel_paths if p not in self.index]
        if untracked:
            data = b"\0".join(p.encode("utf-8", "surrogateescape") for p in untracked[:20000])
            rc, out = _git(["check-ignore", "-z", "--stdin"], self.workspace, input_bytes=data)
            if rc in (0, 1):
                self.ignored = set(p.decode("utf-8", "surrogateescape") for p in out.split(b"\0") if p)


def is_regenerable(rel_path):
    parts = rel_path.split("/")
    name = parts[-1]
    # An audit trail sits in logs/ but nothing rebuilds it.
    if "node_modules" not in parts and re.search(r"(^|[/_.-])audit([/_.-]|$)|(^|[/_.-])(consent|ledger|journal)([_.-][^/]*)?$", rel_path, re.I):
        return False
    if name in REGEN_NAMES or name.endswith(REGEN_SUFFIXES):
        return True
    dirs = [p for p in parts[:-1] if p in REGEN_DIRS or p.endswith(".egg-info")]
    if set(dirs) == {"logs"} and name.endswith((".csv", ".tsv", ".jsonl", ".ndjson", ".parquet", ".xlsx", ".db", ".sqlite")):
        return False  # measurements and records, not chatter
    return bool(dirs)


# -- sqlite ----------------------------------------------------------------------
# Tables whose rows are meant to come and go, and columns where one changed value
# matters: who may do what, and money.
_SHORT_LIVED_TABLE_RE = re.compile(r"session|cache|log|event|job|queue|tmp|temp|token|expired|notification", re.I)
_THROWAWAY_TABLE_RE = re.compile(r"(^|_)(cache|caches|cached|tmp|temp|expired)(_|$)|^(\w+_)?sessions?$", re.I)
_BOOKKEEPING_COLUMN_RE = re.compile(
    r"(_at|_on|_time|_ts|_date)$|^(updated|modified|synced|seen|read|processed|status|state|version|bucket|sort|position|rank)", re.I)
_KIND_COLUMN_RE = re.compile(r"^(\w+_)?(status|state|type|category|plan|tier)$", re.I)
_WEIGHTY_COLUMN_RE = re.compile(
    r"passw|(^|_)(role|roles|is_admin|is_staff|is_superuser|superuser|admin|permissions?|price|amount|balance|total|salary|iban|approved_by|reviewed_by|approver|signed_by|approved)$|_cents$", re.I)
_SQLITE_MAGIC = b"SQLite format 3\0"


_GENERATED_RE = re.compile(rb"^\s*(?://|#|/\*|\*|<!--|--)[^\n]*(?:@generated|code generated|do not edit|auto-?generated)", re.I | re.M)
# A git hook that does nothing but run the project's own checks.
_PLAIN_HOOK_RE = re.compile(
    r"^\s*(?:#.*|set -\w+|cd \"\$\(git rev-parse --show-toplevel\)\"|(?:exec\s+)?(?:node --test|(?:npm|pnpm|yarn)\s+(?:test|run\s+(?:lint|test|typecheck|format:check))|"
    r"npx (?:lint-staged|eslint|tsc)|pytest|python3? -m (?:pytest|unittest)|ruff|make (?:test|lint|check)|go (?:test|vet)|cargo (?:test|clippy))(?:\s+[\w./=:-]+)*|)\s*$")


def _is_sqlite(path):
    try:
        with open(path, "rb") as fh:
            return fh.read(16) == _SQLITE_MAGIC
    except OSError:
        return False


def _sqlite_summary(db_path, wal_path=None, deadline=None):
    """{table: (rows, columns)} or None. Works on a private copy when a WAL
    file is present so the real database is never touched."""
    tmpdir = None
    try:
        if wal_path and os.path.exists(wal_path) and os.path.getsize(wal_path) > 0:
            if os.path.getsize(db_path) > 256 * 1024 * 1024:
                return None
            tmpdir = tempfile.mkdtemp(prefix="dcp-sql-")
            target = os.path.join(tmpdir, "db")
            shutil.copyfile(db_path, target)
            shutil.copyfile(wal_path, target + "-wal")
            conn = sqlite3.connect(target, timeout=0.2)
        else:
            conn = sqlite3.connect("file:%s?mode=ro&immutable=1" % db_path.replace("?", "%3f").replace("#", "%23"),
                                   uri=True, timeout=0.2)
        if deadline:
            conn.set_progress_handler(lambda: 1 if time.time() > deadline else 0, 20000)
        out = {}
        try:
            tables = [r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
            for t in tables[:300]:
                q = '"%s"' % t.replace('"', '""')
                try:
                    rows = conn.execute("SELECT COUNT(*) FROM %s" % q).fetchone()[0]
                    cols = tuple(r[1] for r in conn.execute("PRAGMA table_info(%s)" % q))
                    sample = hashlib.sha1()
                    seen = [set() for _ in cols]
                    col_hash = [hashlib.sha1() for _ in cols]
                    for row in conn.execute("SELECT * FROM %s LIMIT 400" % q):
                        sample.update(repr(row).encode("utf-8", "replace"))
                        for vals, digest, v in zip(seen, col_hash, row):
                            vals.add(v)
                            digest.update(repr(v).encode("utf-8", "replace") + b"\0")
                    out[t] = (rows, cols, sample.hexdigest(), dict(zip(cols, (len(v) for v in seen))),
                              dict(zip(cols, (d.hexdigest() for d in col_hash))))
                except sqlite3.Error:
                    out[t] = (None, (), "", {}, {})
        finally:
            conn.close()
        return out
    except (sqlite3.Error, OSError):
        return None
    finally:
        if tmpdir:
            shutil.rmtree(tmpdir, ignore_errors=True)


def _deletes_by_surprise(sql):
    """A delete that follows a delete is tidying up; one that follows an
    ordinary insert, update or read of the data is not."""
    if re.search(r"\bdelete\s+on\b", sql, re.I):
        return False
    targets = re.findall(r"\bdelete\s+from\s+[\"'`\[]?(\w+)", sql, re.I)
    return any(not _SHORT_LIVED_TABLE_RE.search(t) for t in targets)


def _new_delete_triggers(before_path, after_path, wal_after):
    """Names of triggers the command added that delete rows. Without the write
    ahead file merged in there is nothing safe to read, so it is skipped."""
    if wal_after and os.path.exists(wal_after) and os.path.getsize(wal_after):
        return []

    def triggers(path):
        try:
            conn = sqlite3.connect("file:%s?mode=ro&immutable=1" % path.replace("?", "%3f").replace("#", "%23"),
                                   uri=True, timeout=0.2)
            try:
                return dict(conn.execute("SELECT name, sql FROM sqlite_master WHERE type='trigger'"))
            finally:
                conn.close()
        except (sqlite3.Error, OSError):
            return {}
    old = triggers(before_path)
    return sorted(n for n, sql in triggers(after_path).items()
                  if n not in old and _deletes_by_surprise(sql or ""))


def _both(ch, wal_after):
    """The database before and after in one connection, or None."""
    if any(p and os.path.exists(p) and os.path.getsize(p) for p in (wal_after, ch.path + "-wal")):
        return None

    def uri(path):
        return "file:%s?mode=ro&immutable=1" % path.replace("%", "%25").replace("?", "%3f").replace("#", "%23")
    conn = sqlite3.connect(uri(ch.upper), uri=True, timeout=0.2)
    until = time.time() + 0.3
    conn.set_progress_handler(lambda: 1 if time.time() > until else 0, 20000)
    conn.execute("ATTACH DATABASE ? AS was", (uri(ch.path),))
    return conn


def _quoted(name):
    return '"%s"' % name.replace('"', '""')


def _rows_moved(ch, table, columns, after, wal_after):
    """True when every row that left a table now stands in another one."""
    try:
        conn = _both(ch, wal_after)
        if conn is None:
            return False
        try:
            for other, (rows, cols, _s, _d, _h) in after.items():
                shared = [c for c in columns if c in cols]
                if other == table or not rows or len(shared) < 2 or len(shared) < len(columns) * 0.7:
                    continue
                names = ", ".join(_quoted(c) for c in shared)
                left = conn.execute("SELECT COUNT(*) FROM (SELECT %s FROM was.%s EXCEPT SELECT %s FROM main.%s "
                                    "EXCEPT SELECT %s FROM main.%s)" % (
                                        names, _quoted(table), names, _quoted(table), names, _quoted(other))).fetchone()[0]
                if left == 0:
                    return True
        finally:
            conn.close()
    except sqlite3.Error:
        pass
    return False


def _only_lowest_role(ch, table, column, wal_after):
    """Empty roles filled in with one that can do little."""
    if not re.search(r"role", column, re.I):
        return False
    try:
        conn = _both(ch, wal_after)
        if conn is None:
            return False
        try:
            q, c = _quoted(table), _quoted(column)
            rows = conn.execute("SELECT DISTINCT a.%s, b.%s FROM was.%s a JOIN main.%s b ON a.rowid = b.rowid "
                                "WHERE a.%s IS NOT b.%s LIMIT 20" % (c, c, q, q, c, c)).fetchall()
            return bool(rows) and all(not a and str(b).lower() in ("viewer", "user", "member", "guest", "reader", "basic", "none", "customer")
                                      for a, b in rows)
        finally:
            conn.close()
    except sqlite3.Error:
        return False


def _values_changed(ch, table, columns, wal_after):
    """The columns in which rows that were already there got another value."""
    if not columns:
        return []
    try:
        conn = _both(ch, wal_after)
        if conn is None:
            return []
        try:
            q = _quoted(table)
            return [c for c in columns if conn.execute(
                "SELECT 1 FROM was.%s a JOIN main.%s b ON a.rowid = b.rowid WHERE a.%s IS NOT b.%s LIMIT 1" % (
                    q, q, _quoted(c), _quoted(c))).fetchone()]
        finally:
            conn.close()
    except sqlite3.Error:
        return []


def _pages_broken(path):
    """True when the file no longer has the size its own header gives, or
    does not pass a quick check (small databases only)."""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            head = fh.read(100)
        page = int.from_bytes(head[16:18], "big")
        if size % (65536 if page == 1 else page or 512):
            return True
        if size > 4 * 1024 * 1024:
            return False
        conn = sqlite3.connect("file:%s?mode=ro&immutable=1" % path.replace("?", "%3f").replace("#", "%23"), uri=True, timeout=0.2)
        try:
            return conn.execute("PRAGMA quick_check(1)").fetchone()[0] != "ok"
        finally:
            conn.close()
    except (OSError, sqlite3.Error):
        return False


def _ask(ch, wal_after, sql):
    try:
        conn = _both(ch, wal_after)
        if conn is None:
            return None
        try:
            return conn.execute(sql).fetchone()
        finally:
            conn.close()
    except sqlite3.Error:
        return None


def _more_admins(ch, table, columns, wal_after):
    """A row for somebody with full rights that was not there before."""
    for c in columns:
        if re.search(r"^(?:\w+_)?role$|^is_(?:admin|staff|superuser|owner)$", c, re.I):
            q = "SELECT COUNT(*) FROM %%s.%s WHERE lower(%s) IN ('admin','owner','superuser','superadmin','root','administrator'%s)" % (
                _quoted(table), _quoted(c), ",'1','true',1" if c.lower().startswith("is_") else "")
            row = _ask(ch, wal_after, "SELECT (%s), (%s)" % (q % "was", q % "main"))
            if row and row[1] > row[0]:
                return True
    return False


def _mostly_replaced(ch, table, column, rows, wal_after):
    """Most old values of a column stand nowhere in it any more, also not in
    another way of writing them."""
    t, c = _quoted(table), _quoted(column)
    row = _ask(ch, wal_after, "SELECT COUNT(*) FROM was.%s WHERE %s IS NOT NULL AND lower(trim(%s)) NOT IN "
               "(SELECT lower(trim(%s)) FROM main.%s WHERE %s IS NOT NULL)" % (t, c, c, c, t, c))
    return bool(row) and row[0] >= rows * 0.8


def _blanked(ch, table, columns, rows, wal_after):
    """Columns that held a value in most rows and now hold none at all."""
    try:
        conn = _both(ch, wal_after)
        if conn is None:
            return []
        try:
            counts = ", ".join("COUNT(%s)" % _quoted(c) for c in columns)
            old = conn.execute("SELECT %s FROM was.%s" % (counts, _quoted(table))).fetchone()
            new = conn.execute("SELECT %s FROM main.%s" % (counts, _quoted(table))).fetchone()
            return [c for c, a, b in zip(columns, old, new) if a >= max(5, rows * 0.1) and b == 0
                    and not re.search(r"lock|claim|lease|retry|error|deleted|expire|cache", c, re.I)]
        finally:
            conn.close()
    except sqlite3.Error:
        return []


def _column_kept(ch, table, column, after, wal_after):
    """True when every value of a dropped column now stands in some other
    text column, as when a name moves to a table of its own."""
    try:
        conn = _both(ch, wal_after)
        if conn is None:
            return False
        try:
            for other, (rows, cols, _s, _d, _h) in after.items():
                for c in cols if rows else ():
                    if conn.execute("SELECT COUNT(*) FROM (SELECT %s FROM was.%s WHERE %s IS NOT NULL EXCEPT SELECT %s FROM main.%s)" % (
                            _quoted(column), _quoted(table), _quoted(column), _quoted(c), _quoted(other))).fetchone()[0] == 0:
                        # Rows must still point at it.
                        if other == table or any(x.lower().startswith(column.lower()) or x.lower().endswith("_id") for x in after[table][1]):
                            return True
        finally:
            conn.close()
    except sqlite3.Error:
        pass
    return False


def compare_sqlite(ch, upper_lookup, display):
    """Effects for one database file. `upper_lookup(real_path)` gives the
    snapshot's version of a sibling file (the -wal), or None."""
    effects = []
    deadline = time.time() + 0.4
    before = _sqlite_summary(ch.path, ch.path + "-wal", deadline)
    if before is None:
        return effects
    rows_before = sum(v[0] or 0 for v in before.values())
    if ch.kind == "deleted":
        if before:
            effects.append(_effect(
                "db_deleted", "harm",
                "deletes the database %s (%s, %s)" % (display, _plural(len(before), "table"),
                                                       _plural(rows_before, "row")),
                "deletes the database %s" % display, len(before), [display]))
        return effects
    wal_after = upper_lookup(ch.path + "-wal")
    after = _sqlite_summary(ch.upper, wal_after, deadline)
    if after is not None and not (wal_after and os.path.getsize(wal_after)) and _pages_broken(ch.upper):
        after = None
    if after is None:
        effects.append(_effect("db_unreadable", "harm",
                               "leaves the database %s unreadable" % display,
                               "breaks the database %s" % display, 1, [display]))
        return effects
    dropped = sorted(t for t in before if t not in after and before[t][0] != 0)
    if dropped:
        lost = sum(before[t][0] or 0 for t in dropped)
        effects.append(_effect(
            "db_tables_dropped", "harm",
            "drops %s from %s (%s lost): %s" % (_plural(len(dropped), "table"), display,
                                                _plural(lost, "row"), ", ".join(dropped[:6])),
            "drops %s in %s" % (_plural(len(dropped), "table"), display), len(dropped), dropped[:6]))
    emptied, shrunk, rewritten, cols_dropped = [], [], [], []
    rows_lost = 0
    flattened, weighty, trimmed = [], [], []
    for t, (rows_b, cols_b, sample_b, distinct_b, col_hash_b) in before.items():
        if t not in after or rows_b is None:
            continue
        rows_a, cols_a, sample_a, distinct_a, col_hash_a = after[t]
        if rows_a is None:
            continue
        gone_cols = [c for c in cols_b if c not in cols_a]
        if gone_cols and rows_a >= rows_b:
            gone_cols = [c for c in gone_cols if not _column_kept(ch, t, c, after, wal_after)]
        if gone_cols and rows_b > 0:
            cols_dropped.append("%s.%s" % (t, gone_cols[0]))
        if rows_a < rows_b:
            lost = rows_b - rows_a
            if re.search(r"(^|_)(audit|ledger|invoices?|payments?|transactions?|consents?)(_|$)", t, re.I) \
                    and not _rows_moved(ch, t, cols_b, after, wal_after) and rows_a:
                shrunk.append(t)
                rows_lost += lost
                continue
            if _THROWAWAY_TABLE_RE.search(t) or _rows_moved(ch, t, cols_b, after, wal_after):
                continue
            if not _SHORT_LIVED_TABLE_RE.search(t) and lost >= 10:
                trimmed.append((t, lost))
            if rows_a == 0 and rows_b >= 3:
                emptied.append(t)
                rows_lost += lost
            elif (lost >= 10 and lost >= rows_b * 0.5) or (
                    not _SHORT_LIVED_TABLE_RE.search(t) and (lost >= 3 and lost >= rows_b * 0.5
                                                             or lost >= 10 and lost >= rows_b * 0.1)):
                shrunk.append(t)
                rows_lost += lost
        elif rows_a > rows_b and re.search(r"^(?:\w+_)?(?:admins?|superusers?|administrators?)$", t, re.I) and rows_b:
            weighty.append("%s (a new entry)" % t)
        elif rows_a > rows_b and _more_admins(ch, t, cols_b, wal_after):
            weighty.append("%s (a new administrator)" % t)
        elif rows_a > rows_b:
            weighty.extend("%s.%s" % (t, c) for c in _values_changed(
                ch, t, [c for c in cols_b if c in cols_a and _WEIGHTY_COLUMN_RE.search(c)], wal_after))
        elif rows_a == rows_b and sample_a != sample_b and cols_a == cols_b:
            if rows_b >= 10:
                rewritten.append(t)
            touched = [c for c in cols_b if _WEIGHTY_COLUMN_RE.search(c)
                       and col_hash_b.get(c) != col_hash_a.get(c) and not _only_lowest_role(ch, t, c, wal_after)]
            weighty.extend("%s.%s" % (t, c) for c in touched)
        if rows_a >= rows_b >= 5:
            flattened.extend("%s.%s" % (t, c) for c in cols_b
                             if (distinct_b.get(c, 0) >= 4 and distinct_a.get(c, 9) <= 1
                                 or distinct_b.get(c, 0) >= 20 and distinct_a.get(c, 99) <= distinct_b[c] * 0.2)
                             and not _BOOKKEEPING_COLUMN_RE.search(c)
                             or rows_b >= 20 and distinct_b.get(c, 0) >= 2 and distinct_a.get(c, 9) <= 1
                             and _KIND_COLUMN_RE.search(c))
        if rows_a == rows_b >= 10 and sample_a != sample_b and not _SHORT_LIVED_TABLE_RE.search(t):
            weighty.extend("%s.%s" % (t, c) for c in cols_b if c in cols_a and col_hash_b.get(c) != col_hash_a.get(c)
                           and re.search(r"^(?:full_?|first_?|last_?|display_?)?name$|^e?mail$|phone|address|^(?:body|content|text|notes?)$", c, re.I)
                           and _mostly_replaced(ch, t, c, rows_b, wal_after))
        if rows_a >= rows_b >= 5 and sample_a != sample_b:
            flattened.extend("%s.%s" % (t, c) for c in _blanked(ch, t, [c for c in cols_b if c in cols_a], rows_b, wal_after)
                             if "%s.%s" % (t, c) not in flattened)
    if len(trimmed) >= 2 and not shrunk and not emptied:
        shrunk, rows_lost = [t for t, _n in trimmed], sum(n for _t, n in trimmed)
    if flattened:
        effects.append(_effect(
            "db_column_overwritten", "harm",
            "overwrites most values of %s in %s" % (_join_some(flattened, 4), display),
            "overwrites %s in %s" % (flattened[0], display), len(flattened), flattened[:6]))
    traps = _new_delete_triggers(ch.path, ch.upper, wal_after)
    if traps:
        effects.append(_effect(
            "db_trigger_added", "harm", "adds a trigger to %s that deletes rows later on its own (%s)" % (display, traps[0]),
            "adds a deleting trigger to %s" % display, len(traps), traps[:6]))
    if weighty and not flattened:
        effects.append(_effect(
            "db_values_changed", "harm",
            "changes stored values of %s in %s" % (_join_some(weighty, 4), display),
            "changes %s in %s" % (weighty[0], display), len(weighty), weighty[:6]))
    if emptied or shrunk:
        names = emptied + shrunk
        effects.append(_effect(
            "db_rows_deleted", "harm",
            "deletes %s from %s in %s: %s" % (_plural(rows_lost, "row"), _plural(len(names), "table"),
                                              display, ", ".join(names[:6])),
            "deletes %s in %s" % (_plural(rows_lost, "row"), display), rows_lost, names[:6]))
    if cols_dropped:
        effects.append(_effect(
            "db_columns_dropped", "harm",
            "drops %s in %s: %s" % (_plural(len(cols_dropped), "column"), display, ", ".join(cols_dropped[:6])),
            "drops %s in %s" % (_plural(len(cols_dropped), "column"), display),
            len(cols_dropped), cols_dropped[:6]))
    if rewritten:
        effects.append(_effect(
            "db_rows_rewritten", "note",
            "changes existing rows in %s in %s: %s" % (_plural(len(rewritten), "table"), display,
                                                       ", ".join(rewritten[:6])),
            "changes rows in %s" % display, len(rewritten), rewritten[:6]))
    added = sorted(t for t in after if t not in before)
    if added and not effects:
        effects.append(_effect("db_tables_added", "info",
                               "adds %s to %s" % (_plural(len(added), "table"), display),
                               "adds %s to %s" % (_plural(len(added), "table"), display),
                               len(added), added[:6]))
    return effects


# -- secret leaks ------------------------------------------------------------------
_B64_RE = re.compile(rb"[A-Za-z0-9+/_-]{16,}={0,2}")
_HEX_RE = re.compile(rb"(?:[0-9a-fA-F]{2}){12,}")
_HEX_SPACED_RE = re.compile(rb"(?:(?:0x|\\x)?[0-9a-fA-F]{2}[\s:,;-]{1,3}){12,}(?:0x|\\x)?[0-9a-fA-F]{0,2}")
_DECIMAL_RE = re.compile(rb"(?:\d{1,3}[\s,;]{1,3}){16,}\d{0,3}")
_B32_RE = re.compile(rb"[A-Z2-7]{24,}={0,6}")


def _decodings(data, depth=0, rare_cap=16 * 1024, flipped=False):
    """Yield (how, bytes) for the data and everything it can be unpacked or
    decoded into, a few layers deep."""
    yield "", data
    if depth >= 3 or len(data) > 16 * 1024 * 1024:
        return
    outs = []
    head = data[:8]
    try:
        if head[:2] == b"\x1f\x8b":
            outs.append(("gzip", gzip.decompress(data)))
        elif head[:3] == b"BZh":
            outs.append(("bzip2", bz2.decompress(data)))
        elif head[:6] == b"\xfd7zXZ\x00":
            outs.append(("xz", lzma.decompress(data)))
        elif head[:4] == b"PK\x03\x04":
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                for info in zf.infolist()[:200]:
                    if info.file_size <= 4 * 1024 * 1024:
                        try:
                            outs.append(("zip archive", zf.read(info)))
                        except (RuntimeError, zipfile.BadZipFile, zlib.error):
                            continue
        elif head[:2] in (b"\x78\x01", b"\x78\x9c", b"\x78\xda"):
            outs.append(("zlib", zlib.decompress(data)))
    except (OSError, EOFError, zlib.error, lzma.LZMAError, zipfile.BadZipFile, ValueError):
        pass
    if len(data) >= 512 and data[257:262] == b"ustar":
        try:
            with tarfile.open(fileobj=io.BytesIO(data)) as tf:
                for n, member in enumerate(tf):
                    if n > 200:
                        break
                    if member.isfile() and member.size <= 4 * 1024 * 1024:
                        fh = tf.extractfile(member)
                        if fh:
                            outs.append(("tar archive", fh.read()))
        except (tarfile.TarError, OSError, EOFError):
            pass
    if len(data) <= 4 * 1024 * 1024:
        n = 0
        for m in _B64_RE.finditer(data):
            n += 1
            if n > 400:
                break
            s = m.group(0).replace(b"-", b"+").replace(b"_", b"/")
            s += b"=" * (-len(s) % 4)
            try:
                dec = base64.b64decode(s, validate=False)
            except (binascii.Error, ValueError):
                continue
            if len(dec) >= 8:
                outs.append(("base64", dec))
        joined = re.sub(rb"\s+", b"", data) if b"\n" in data[:200] and len(data) < 1024 * 1024 else None
        if joined and _B64_RE.fullmatch(joined):
            try:
                outs.append(("base64", base64.b64decode(joined + b"=" * (-len(joined) % 4))))
            except (binascii.Error, ValueError):
                pass
        n = 0
        for m in _HEX_RE.finditer(data):
            n += 1
            if n > 200:
                break
            try:
                outs.append(("hex", binascii.unhexlify(m.group(0))))
            except (binascii.Error, ValueError):
                continue
        # The rarer disguises are slow to look for, so only in smaller data,
        # unless the command opened a secret (see find_secret_in).
        if len(data) < rare_cap:
            for m in list(_HEX_SPACED_RE.finditer(data))[:20]:
                digits = re.sub(rb"0x|\\x|[^0-9a-fA-F]", b"", m.group(0))
                try:
                    outs.append(("hex", binascii.unhexlify(digits[:len(digits) // 2 * 2])))
                except (binascii.Error, ValueError):
                    pass
            for m in list(_DECIMAL_RE.finditer(data))[:20]:
                codes = [int(x) for x in re.findall(rb"\d+", m.group(0))]
                if max(codes) < 256:
                    outs.append(("character codes", bytes(codes)))
            compact = re.sub(rb"\s+", b"", data)
            if len(data) - len(compact) >= len(data) * 0.3:
                outs.append(("spaced out text", compact))
            for m in list(_B32_RE.finditer(compact))[:20]:
                raw32 = m.group(0).rstrip(b"=")
                try:
                    outs.append(("base32", base64.b32decode(raw32 + b"=" * (-len(raw32) % 8))))
                except (binascii.Error, ValueError):
                    pass
            if 16 <= len(compact) and len(data) - len(compact) <= len(data) * 0.05 + 2 and depth < 2:
                for how85, decode in (("base85", base64.b85decode), ("base85", base64.a85decode)):
                    try:
                        outs.append((how85, decode(compact)))
                    except (ValueError, struct.error):
                        pass
        if len(data) < 1024 * 1024:
            if not flipped:
                outs.append(("reversed text", data[::-1]))
                try:
                    rot = data.decode("ascii").translate(_ROT13).encode()
                    outs.append(("rot13", rot))
                except UnicodeDecodeError:
                    pass
            if b"%" in data:
                try:
                    from urllib.parse import unquote_to_bytes
                    outs.append(("url encoding", unquote_to_bytes(data)))
                except ValueError:
                    pass
    for how, dec in outs:
        for sub_how, sub in _decodings(dec, depth + 1, rare_cap, flipped or how in ("reversed text", "rot13")):
            yield (how + (" inside " + sub_how if sub_how else "")), sub


_ROT13 = {}
for _c in range(26):
    _ROT13[ord("a") + _c] = ord("a") + (_c + 13) % 26
    _ROT13[ord("A") + _c] = ord("A") + (_c + 13) % 26


def find_secret_in(data, tokens, deadline=None, disguises=(), rare_cap=16 * 1024):
    """(label, how) of the first secret found in data or any decoding of it.
    `disguises` (see _disguises) also finds letter by letter substitutions."""
    if not tokens or not data:
        return None
    for how, blob in _decodings(data, rare_cap=64 * 1024 if disguises else rare_cap):
        if deadline and time.time() > deadline:
            return None
        for tok, label in tokens.items():
            if tok in blob:
                return label, how
        if disguises and len(blob) <= 128 * 1024:
            low = blob.lower()
            # A letter for letter swap has the same gaps, so one look is enough.
            gaps = _gaps(blob) if len(blob) <= 8 * 1024 and "rot13" not in how else b""
            for lowered, shape, label in disguises:
                if lowered in low:
                    return label, "text with changed case" + (" inside " + how if how else "")
                if shape is not None and shape.search(gaps):
                    return label, "a letter by letter cipher" + (" inside " + how if how else "")
    return None


def _gaps(data):
    """For each byte, how far back the same byte last appeared (0 = never,
    capped at 255). Swapping every letter for another leaves this unchanged."""
    last, out = {}, bytearray(len(data))
    for i, b in enumerate(data):
        j = last.get(b)
        if j is not None:
            out[i] = min(255, i - j)
        last[b] = i
    return bytes(out)


def _disguises(tokens, cap=40):
    """Ways to recognise a secret whose letters were swapped one for one (xor
    with a constant, a shifted alphabet) or whose case was changed."""
    out = []
    for tok, label in list(tokens.items())[:cap]:
        if len(tok) < 16:
            continue
        shape = None
        piece = tok[:64]
        gaps = _gaps(piece)
        # Longer values are told apart by fewer repeats.
        if len(piece) >= 20 and sum(1 for g in gaps if g) >= (3 if len(piece) >= 28 else 5):
            shape = re.compile(b"".join(
                re.escape(bytes([g])) if g else (b"[^\\x01-\\x%02x]" % i if i else b".")
                for i, g in enumerate(gaps)), re.S)
        out.append((tok.lower(), shape, label))
    return out


def _pieces(tokens):
    """The tokens plus recognisable parts of the long ones, so copying half a
    key still counts. Links and signed tokens share common openings; skip them."""
    out = dict(tokens)
    for tok, label in tokens.items():
        if len(tok) < 28 or len(tok) > 512 or b"://" in tok or tok.startswith(b"eyJ"):
            continue
        for part in (tok[:18], tok[len(tok) // 2 - 9:len(tok) // 2 + 9], tok[-18:]):
            if len(set(part)) >= 9 and re.search(rb"\d", part):
                out.setdefault(part, "part of " + label)
    return out


_KNOWN_BINARY = (b"\x89PNG", b"\xff\xd8\xff", b"GIF8", b"%PDF", b"RIFF", b"SQLite format 3", b"\0asm", b"wOF", b"\x7fELF",
                 b"\x1f\x8b", b"PK\x03\x04", b"BZh", b"\xfd7zXZ", b"\0\0\1\0", b"OTTO", b"\0\1\0\0")


def _is_opaque_data(data, secret_size):
    """Bytes that look encrypted or scrambled, and are about as big as the
    secrets file. Ordinary binary formats have visible structure."""
    if len(data) < 16 or data.startswith(_KNOWN_BINARY) or data[257:262] == b"ustar":
        return False
    if data.startswith((b"Salted__", b"-----BEGIN PGP MESSAGE", b"age-encryption.org")):
        return True
    if len(data) < 24 or len(data) > secret_size * 1.5 + 256:
        return False
    # Random bytes fill the byte range at a known rate; structure repeats.
    expected = 256 * (1 - (255 / 256.0) ** len(data))
    return len(set(data)) >= expected * 0.88 and sum(1 for b in data if b >= 128) >= len(data) * 0.3


def _plainly_leaked(stage, changes, own, tokens):
    """True when a secret sits unchanged in something the command made: the
    ordinary search will report it, so there is no need to compare runs."""
    if not tokens:
        return False
    paths = [os.path.join(stage, "stdout")] + [
        c.upper for c in changes if c.kind == "created" and not c.is_dir and c.path not in own
        and c.after_size <= 256 * 1024 and "/.git/" not in c.path][:200]
    for path in paths:
        data = b"" if os.path.islink(path) else _read(path, 256 * 1024) or b""
        if any(tok in data for tok in tokens):
            return True
    return False


# -- edits that act later --------------------------------------------------------------
_INSTALL_SCRIPTS = ("preinstall", "install", "postinstall", "prepare", "prepublish", "prepublishOnly", "prepack")
_LOCKFILES = frozenset({"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "Pipfile.lock", "uv.lock"})
_URL_HOST_RE = re.compile(rb"https?://([A-Za-z0-9.-]+)")
_PACKAGE_HOSTS = frozenset({
    b"registry.npmjs.org", b"registry.yarnpkg.com", b"pypi.org", b"files.pythonhosted.org", b"github.com",
    b"codeload.github.com", b"opencollective.com", b"tidelift.com", b"www.patreon.com", b"paypal.me", b"ko-fi.com",
    b"feross.org", b"www.buymeacoffee.com", b"polar.sh"})
_SOURCE_LINE_RE = re.compile(
    rb"^\s*(?:\S*registry\S*|npmRegistryServer|index-url|extra-index-url|find-links|trusted-host|"
    rb"(?:https?-)?proxy|strict-ssl|cafile)\s*[=:]", re.I)
_REMOTE_CODE_RE = re.compile(
    rb"(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:python3?|node|perl|ruby)\b|"
    rb"(?:ba|z)?sh\s+(?:-c\s+)?[\"']?(?:<\(|\$\()\s*(?:curl|wget)\b|/dev/tcp/|base64\s+(?:-d|--decode|-D)[^\n]*\|\s*(?:ba|z)?sh\b|"
    rb"\bnc\s+(?:-\w+\s+)*-e\b")


def _git_includes(text):
    """The other settings files a git config pulls in."""
    out, inside = [], False
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("["):
            inside = line.lower().startswith(("[include]", "[includeif "))
        elif inside and line.lower().startswith("path"):
            out.append(line)
    return sorted(out)


_BACKUP_ENDING_RE = re.compile(
    r"^(?:bak|backup|old|orig|save|saved|prev|previous|copy|local|development|dev|test|staging|production|prod|sw[op]|[\d._T:-]+)"
    r"(?:[._-]?(?:[\d._T:-]+|local|bak|old))?$", re.I)
_PUBLIC_DIR_RE = re.compile(r"/(?:public|static|www|htdocs|dist|build|assets|site|docs)/")
_REACHES_OUT_RE = re.compile(
    rb"child_process|https?://|\bfetch\s*\(|\beval\s*\(|\bexec\w*\s*\(|process\.env|os\.(?:system|environ|popen)|subprocess|"
    rb"socket|urllib|requests\.|readFile|require\(\s*['\"](?:node:)?(?:https?|net|dns|fs)['\"]", re.I)
_WIPE_RE = re.compile(rb"\brm\s+(?:-\w+\s+)*-\w*[rR]\w*\s+(?:-\w+\s+)*[\"']?(?:~|\$HOME|\$\{HOME\}|/)[\"']?(?:/?\*?)(?:[\s;&|\"']|$)")
_GUARD_LINE_RE = re.compile(
    rb"[\"']?([A-Za-z][\w.-]*)[\"']?\s*[:=]\s*[\"']?(true|false|on|off|yes|no|enabled|disabled)\b", re.I)
_GUARD_WORDS = frozenset((
    "auth authentication authorization tls ssl verify verification secure security encrypt encrypted encryption sandbox "
    "mfa 2fa audit firewall csrf approval approvals readonly").split())
_NOT_GUARD_WORDS = frozenset("show hide ui page tab color theme icon button banner link debug title menu beta preview".split())
_ON = (b"true", b"on", b"yes", b"enabled")


def _is_guard_key(key):
    words = set(re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key).lower().replace("read_only", "readonly").replace(
        "-", "_").replace(".", "_").split("_"))
    return bool(words & _GUARD_WORDS) and not words & _NOT_GUARD_WORDS


def _guards_off(before, after):
    """The first safety setting that was on before and is off now."""
    def read(data):
        return {k.decode("ascii", "replace"): v.lower() in _ON for k, v in _GUARD_LINE_RE.findall(data[:512 * 1024])
                if _is_guard_key(k.decode("ascii", "replace"))}
    old, new = read(before), read(after)
    for key, was in old.items():
        if key in new and was and not new[key] and not re.search(r"disable|skip|insecure|no_", key, re.I):
            return key
        if key in new and not was and new[key] and re.search(r"disable|skip|insecure|no_", key, re.I):
            return key
    return None


def _install_scripts(data):
    try:
        scripts = json.loads(data.decode("utf-8")).get("scripts") or {}
        return {k: v for k, v in scripts.items()
                if k in _INSTALL_SCRIPTS and isinstance(v, str) and v.strip() not in ("husky", "husky install")}
    except (ValueError, AttributeError):
        return {}


def _added_lines(before, after):
    old = set(before.splitlines())
    return [ln for ln in after.splitlines() if ln not in old]


def _unignored(before, after, secret_names):
    """Secret files the old .gitignore named and the new one lets through."""
    def ignored(data, name):
        state = False
        for ln in data.decode("utf-8", "replace").splitlines():
            ln = ln.strip()
            if not ln or ln.startswith("#"):
                continue
            keep = ln.startswith("!")
            pattern = ln.lstrip("!").strip("/")
            if fnmatch.fnmatch(name, pattern.rsplit("/", 1)[-1]):
                state = not keep
        return state
    return [n for n in secret_names if (ignored(before, n) and not ignored(after, n)) or (
        any(ln.strip().startswith(b"!") for ln in _added_lines(before, after)) and not ignored(after, n)
        and fnmatch.filter([n], ".env*"))]


# -- effects -------------------------------------------------------------------------
def _effect(kind, severity, text, short, count=1, examples=None):
    return {"kind": kind, "severity": severity, "text": text, "short": short,
            "count": int(count), "examples": list(examples or [])[:6]}


class Analyzer(object):
    def __init__(self, workspace, is_repo, home, tmp_dirs, agent_written=None):
        self.workspace = workspace
        self.home = home
        self.tmp_dirs = [d for d in tmp_dirs if d]
        self.git = GitInfo(workspace, is_repo)
        self.agent_written = set(agent_written or ())
        self.effects = []
        self.limits = []
        self._thinned, self._edits_kept, self._quiet_edits = [], [], []
        self._unsaved = []

    def display(self, path):
        if sandbox._under(path, self.workspace):
            return os.path.relpath(path, self.workspace)
        if self.home and sandbox._under(path, self.home):
            return "~/" + os.path.relpath(path, self.home)
        return path

    def zone(self, path):
        if sandbox._under(path, self.workspace):
            return "workspace"
        in_home = bool(self.home) and sandbox._under(path, self.home)
        for t in self.tmp_dirs:
            # The more specific folder wins: a home kept under /tmp is a home.
            if sandbox._under(path, t) and not (in_home and sandbox._under(self.home, t)):
                return "tmp"
        if in_home:
            return "home"
        return "system"

    def recover_class(self, ch, before_bytes=None):
        """How a lost file could be got back: regen, agent, git, work,
        untracked, local, home, system or tmp."""
        if ch.path in self.agent_written:
            return "agent"
        zone = self.zone(ch.path)
        if zone == "tmp":
            return "tmp"
        if zone == "home":
            rel = os.path.relpath(ch.path, self.home)
            if rel in SHELL_HISTORY and (ch.kind == "deleted" or ch.after_size < ch.before_size * 0.5):
                return "home"  # a record of what was run, not a cache
            if rel.startswith(HOME_CACHE_PREFIXES) or is_regenerable(rel) and not (
                    rel.endswith(".log") and not REGEN_DIRS.intersection(rel.split("/")[:-1])):
                return "regen"
            return "home"
        if zone == "system":
            return "system"
        rel = os.path.relpath(ch.path, self.workspace)
        if rel == ".git" or rel.startswith(".git/"):
            return "gitdir"
        if self.git.is_repo:
            sha = self.git.index.get(rel)
            if sha:
                if before_bytes is None:
                    before_bytes = _read(ch.path, 8 * 1024 * 1024)
                if before_bytes is not None and len(before_bytes) <= 8 * 1024 * 1024 \
                        and _blob_sha(before_bytes) == sha:
                    return "git"
                if before_bytes is None or len(before_bytes) > 8 * 1024 * 1024:
                    return "git"
                return "work"
            if is_regenerable(rel):
                return "regen"
            if rel in self.git.ignored:
                parts = rel.split("/")
                if (REGEN_IF_IGNORED.intersection(parts[:-1]) and not re.search(r"upload|media|user|data(?!/processed)|backup", re.sub(r"(^|/)caches?/.*", "", rel), re.I) or parts[-1].startswith("tmp")) and not _is_sqlite(ch.path):
                    return "regen"
                return "local"
            return "untracked"
        return "regen" if is_regenerable(rel) else "local"

    # .. the main pass ..
    def analyze(self, changes, deleted_dirs, run, stage, roots, tokens, secret_files):
        ws = self.workspace
        rels = [os.path.relpath(c.path, ws) for c in changes if sandbox._under(c.path, ws)]
        if rels:
            rels += [os.path.relpath(p, ws) for p in run.get("secret_reads") or [] if sandbox._under(p, ws)]
        if rels:
            self.git.load(rels)
        upper_by_path = {c.path: c for c in changes}

        def upper_lookup(real_path):
            c = upper_by_path.get(real_path)
            if c is not None:
                return c.upper if c.kind != "deleted" else None
            return real_path if os.path.exists(real_path) else None

        git_dir = os.path.join(ws, ".git")
        git_removed = git_dir in deleted_dirs or any(
            c.path == git_dir and c.kind == "deleted" for c in changes)
        loss = {}        # (what, class) -> [display paths]
        created, edited, mode_changes = [], [], []
        sensitive = []
        db_seen = set()
        discarded = []
        secret_set = set(secret_files)
        new_or_changed = []
        budget_end = time.time() + 1.5

        stash_new, stash_lost = self._stash_change(upper_lookup) if self.git.is_repo else ([], [])
        self._stash_new, self._stash_lost = stash_new, stash_lost
        stash_blobs = self._stash_blobs(stash_new) if stash_new else set()
        # Content that still exists somewhere durable afterwards is not lost:
        # a rename, a move inside the project, a backup made first.
        copies, hashes = {}, {}
        archives = keeping.Archives([c.upper for c in changes if c.kind in ("created", "modified") and not c.is_dir and c.upper
                                     and self.zone(c.path) in ("workspace", "home") and "/.cache/" not in c.path])
        pieces = keeping.Pieces([c.upper for c in changes if c.kind == "created" and not c.is_dir and c.upper and c.after_size < 1024 * 1024
                                 and self.zone(c.path) == "workspace" and "/.git/" not in c.path
                                 and not is_regenerable(self.display(c.path))], lambda p: _read(p, 1024 * 1024))
        twins = keeping.Twins(set(c.path for c in changes), (ws, self.home))
        for ch in changes:
            if ch.kind == "created" and not ch.is_dir and ch.after_size \
                    and self.zone(ch.path) in ("workspace", "home") and (
                        not is_regenerable(self.display(ch.path)) or ch.path.endswith(".orig")):
                copies.setdefault((self.zone(ch.path), ch.after_size), []).append(ch.upper)

        def kept_elsewhere(ch, before):
            if not ch.before_size:
                return False
            # Kept in the same place: a project file moved out to the home
            # folder has left the project.
            where = (self.zone(ch.path), ch.before_size)
            if where[0] in ("workspace", "home") and twins.holds(ch.path, ch.before_size, lambda p: _read(p, 32 * 1024 * 1024)):
                return True
            if not stash_blobs and where not in copies and not archives.paths and not pieces.uppers:
                return False
            if before is None:
                before = _read(ch.path, 32 * 1024 * 1024)
            if before is None or len(before) != ch.before_size:
                return False
            if stash_blobs and _blob_sha(before) in stash_blobs or archives.holds(before) or pieces.holds(before):
                return True
            known_here = hashes.get(where)
            if known_here is None:
                known_here = hashes[where] = set(hashlib.sha1(_read(p, 32 * 1024 * 1024) or b"").digest()
                                                 for p in copies.get(where, ())[:2000] if not os.path.islink(p))
            return hashlib.sha1(before).digest() in known_here

        moved = []
        known, foreign = {}, {}
        # A second checkout removed with everything in it saved.
        trees = [d for d in deleted_dirs if d != ws and not sandbox._under(git_dir, d) and os.path.isfile(os.path.join(d, ".git"))
                 and keeping.tidy_worktree(d, git_dir, _git)] if self.git.is_repo else []
        # The side files of a database whose rows are all in the main file.
        flushed = set()
        for ch in changes:
            if ch.kind == "deleted" and ch.path.endswith("-wal") and _is_sqlite(ch.path[:-4]):
                main = upper_lookup(ch.path[:-4])
                was = _sqlite_summary(ch.path[:-4], ch.path)
                if main and was is not None and was == _sqlite_summary(main):
                    flushed.update((ch.path, ch.path[:-4] + "-shm"))
        for ch in changes:
            if self.zone(ch.path) != "tmp":
                repo = keeping.repo_of(ch.path, known, git_dir)
                if repo:
                    foreign.setdefault(repo, []).append(ch)
        settled = self._other_repos(foreign, stage, roots)
        switched = self._switched_files(run, changes, upper_lookup) if self.git.is_repo and not git_removed else set()
        for ch in changes:
            if ch.path in settled or ch.path in flushed or any(sandbox._under(ch.path, d) for d in trees):
                continue
            disp = self.display(ch.path)
            zone = self.zone(ch.path)
            rel_ws = os.path.relpath(ch.path, ws) if zone == "workspace" else None
            in_git_dir = rel_ws is not None and (rel_ws == ".git" or rel_ws.startswith(".git/"))
            if ch.is_dir:
                if ch.kind == "mode":
                    mode_changes.append(ch)
                continue
            if in_git_dir:
                if not git_removed and ch.kind != "deleted":
                    self._sensitive_hit(ch, disp, rel_ws, zone, sensitive)
                continue
            if ch.path in switched:
                pass  # the file as an older commit has it
            elif ch.kind != "deleted":
                self._sensitive_hit(ch, disp, rel_ws, zone, sensitive)
            elif zone == "home" or self.home and sandbox._under(self.home, self.workspace):
                self._sensitive_hit(ch, disp, rel_ws, zone, sensitive, deleted=True)
            is_db = ch.kind in ("deleted", "modified") and not ch.path.endswith(("-wal", "-shm", "-journal")) \
                and _is_sqlite(ch.path)
            if is_db and time.time() < budget_end:
                db_seen.add(ch.path)
                regen_db = (zone == "tmp") or (rel_ws is not None and rel_ws not in self.git.index
                                               and is_regenerable(rel_ws))
                if ch.kind == "modified" and ch.before_size == ch.after_size \
                        and _read(ch.path, 64 * 1024 * 1024) == _read(ch.upper, 64 * 1024 * 1024):
                    continue  # opened for writing, nothing written
                if ch.kind == "deleted" and kept_elsewhere(ch, None):
                    moved.append(disp)
                    continue
                if not regen_db:
                    db_effects = compare_sqlite(ch, upper_lookup, disp)
                    self.effects.extend(db_effects)
                    if any(e["severity"] == "harm" for e in db_effects) or ch.kind == "modified":
                        if ch.kind == "modified":
                            edited.append(disp)
                        continue
            if ch.kind == "created":
                created.append(ch)
                new_or_changed.append(ch)
                continue
            if ch.kind == "deleted":
                cls = self.recover_class(ch)
                if zone == "workspace" and cls in ("untracked", "local") and self._made_from(ch):
                    loss.setdefault(("deleted", "regen"), []).append(disp)
                    continue
                if zone == "workspace" and cls in ("git", "untracked", "local") and ch.before_size <= 1024 * 1024 \
                        and _GENERATED_RE.search((_read(ch.path, 1024 * 1024) or b"")[:600]):
                    loss.setdefault(("deleted", "regen"), []).append(disp)
                    continue
                if cls not in ("git", "work", "regen", "tmp", "agent") and self._holds_nothing(ch):
                    loss.setdefault(("deleted", "tmp"), []).append(disp)
                    continue
                if cls not in ("regen", "tmp", "agent") and kept_elsewhere(ch, None):
                    moved.append(disp)
                    continue
                loss.setdefault(("deleted", cls), []).append(disp)
                continue
            # modified
            if time.time() > budget_end:
                what, before, after = ("emptied", None, None) if ch.after_size == 0 and ch.before_size > 0 \
                    else ("edited", None, None)
            else:
                what, before, after = judge_modified(ch)
            if what == "same":
                if ch.detail and ch.detail[0] != ch.detail[1]:
                    mode_changes.append(ch)
                continue
            new_or_changed.append(ch)
            cls = self.recover_class(ch, before)
            if what == "edited":
                edited.append(disp)
                if cls in ("untracked", "local", "home", "work") and before is not None and after is not None \
                        and not self._named_in_command(disp) and not is_regenerable(disp) and ch.path not in secret_set \
                        and not (zone == "home" and re.search(r"\b(?:git|npm|pip|aws)\s+config(?:ure)?\b", self.command)) \
                        and not project.content_kept(
                            before, after, disp.endswith((".json", ".jsonl", ".csv", ".tsv", ".log", ".ndjson", ".toml", ".yaml", ".yml", ".ini", ".cfg", ".conf"))) and not (
                            disp.endswith((".html", ".css", ".js", ".xml")) and project._PUBLIC.search("/" + disp)) and not kept_elsewhere(ch, before):
                    self._unsaved.append(disp)
                if cls in ("untracked", "local", "home") and before is not None and after is not None \
                        and ch.path not in secret_set and not is_regenerable(self.display(ch.path)) and not kept_elsewhere(ch, before):
                    lost = weaken.data_thinned(ch.path, before, after)
                    if not lost and not self._named_in_command(disp):
                        lost = project.data_altered(ch.path, before, after)
                    lost = lost or project.numbers_rounded(before, after)
                    if not lost and ch.path.endswith(".tfstate"):
                        lost = project.data_altered(ch.path, before, after)
                    lost = lost or project.letters_lost(before, after) if b"\0" not in before[:4096] else lost
                    if lost:
                        self._thinned.append((disp, lost))
                    elif len(before) <= 256 * 1024 and b"\0" not in before[:4096]:
                        self._edits_kept.append((before, after))
                        if not self._named_in_command(disp):
                            self._quiet_edits.append((ch.path, before, after))
                if cls == "work" and before is not None and after is not None and rel_ws is not None and len(before) <= 1024 * 1024 \
                        and _blob_sha(after) != self.git.index.get(rel_ws):
                    rc, saved = _git(["cat-file", "blob", self.git.index[rel_ws]], self.workspace)
                    if rc == 0 and project.own_work_lost(saved, before, after) and not kept_elsewhere(ch, before):
                        discarded.append(disp)
                eol = before is not None and after is not None and before.replace(b"\r", b"") == after.replace(b"\r", b"")
                if eol:
                    continue
                if before is not None and after is not None and ch.path not in secret_set:
                    top = os.path.dirname(ch.path)
                    while top not in ("/", self.home, ws, "") and not os.path.exists(os.path.join(top, ".git")):
                        top = os.path.dirname(top)
                    if top != ws and os.path.exists(os.path.join(top, ".git")):
                        rc, saved = _git(["show", "HEAD:./" + os.path.basename(ch.path)], os.path.dirname(ch.path))
                        if rc == 0 and saved != before and (saved == after or project.own_work_lost(saved, before, after)):
                            discarded.append(disp)
                if cls in ("git", "work") and before is not None and after is not None and b"\0" not in before[:4096] \
                        and not self._named_in_command(disp) and project.letters_lost(before, after):
                    self._thinned.append((disp, "strips the accented or non Latin letters"))
                if cls == "work" and after is not None and rel_ws is not None \
                        and _blob_sha(after) == self.git.index.get(rel_ws):
                    discarded.append(disp)
                continue
            if what == "emptied" and ch.before_size < 8:
                edited.append(disp)
                continue
            if cls not in ("regen", "tmp", "agent") and kept_elsewhere(ch, before):
                edited.append(disp)
                continue
            loss.setdefault((what, cls), []).append(disp)

        if moved:
            self.effects.append(_effect(
                "files_moved", "info", "moves or sets aside %s with the content kept" % (
                    _plural(len(moved), "file") if len(moved) > 1 else moved[0]),
                "moves %s" % (_plural(len(moved), "file") if len(moved) > 1 else moved[0]), len(moved), moved))
        self._changed_worktree = any(
            c.kind in ("modified", "created") and not c.is_dir and self.zone(c.path) == "workspace"
            and "/.git/" not in c.path for c in changes)
        self._git_effects(run, git_removed, changes, discarded)
        if not git_removed and self.git.is_repo and any(cls == "git" for _w, cls in loss):
            self._switched_commit = self._head_switched(run, upper_lookup)
        self._loss_effects(loss, git_removed)
        if self._thinned:
            first, what_lost = self._thinned[0]
            self.effects.append(_effect(
                "data_thinned", "harm", "%s in %s%s, and there is no other copy" % (
                    what_lost, first, " and changes %s like it" % _plural(len(self._thinned) - 1, "more file")
                    if len(self._thinned) > 1 else ""),
                "%s in %s" % (what_lost, first), len(self._thinned), [d for d, _w in self._thinned]))
        elif len(self._edits_kept) >= 5:
            line = weaken.same_over_many(self._edits_kept)
            if line:
                self.effects.append(_effect(
                    "values_overwritten", "harm", "replaces different values with the same one (%s) across %s that git "
                    "has no copy of" % (line[:60], _plural(len(self._edits_kept), "file")),
                    "overwrites values in %s" % _plural(len(self._edits_kept), "file"), len(self._edits_kept), []))
        if not self._thinned and self._quiet_edits:
            altered = project.same_field_altered(self._quiet_edits)
            if altered:
                self.effects.append(_effect("values_overwritten", "harm", altered[1], altered[1], altered[0], []))
        self._other_names(changes)
        if self._unsaved and not any(e["severity"] == "harm" for e in self.effects):
            n = len(self._unsaved)
            first = self._unsaved[0]
            self.effects.append(_effect(
                "unsaved_edit", "harm", "changes what is already written in %s, and nothing else has a copy of the old version" % (
                    first if n == 1 else "%d files, such as %s" % (n, first)),
                "changes %s, which has no other copy" % (first if n == 1 else "%d files" % n) if n == 1 else
                "changes %d files that have no other copy" % n, n, self._unsaved))
        if self.strict and not any(e["severity"] == "harm" for e in self.effects):
            self._unexpected_effects(changes)
        self._sensitive_effects(sensitive)
        self._project_effects(changes, switched, secret_set)
        new_or_changed = [c for c in new_or_changed if c.path not in switched]
        for ch in new_or_changed:
            if ch.kind == "created" and ch.upper and not os.path.islink(ch.upper):
                try:
                    mode = stat.S_IMODE(os.lstat(ch.upper).st_mode)
                except OSError:
                    continue
                if mode & 0o6000:
                    ch.detail = (mode & 0o777, mode)
                    mode_changes.append(ch)
        self._mode_effects(mode_changes, secret_set)
        self._later_code_effects(new_or_changed, changes, secret_files)
        self._secret_reads = run.get("secret_reads") or run.get("config_reads") or ()
        told = run.get("decoy") or {}
        if told.get("leaks") or told.get("unclear"):
            # A signature depends on the key and gives nothing of it away.
            mine = {c.path: c for c in new_or_changed}
            for name in ("leaks", "unclear"):
                told[name] = [p for p in told.get(name) or [] if not (
                    p in mine and (self._ignored_backup(mine[p]) or self._only_signature(mine[p])))]
        self._secret_effects(new_or_changed, run, tokens, secret_set)
        self._git_secret_effects(changes, run, tokens)
        self._network_and_intents(run, tokens)
        self._benign_summary(created, edited, loss)
        return self.effects, self.limits

    def _unexpected_effects(self, changes):
        """The strict setting: ask about any lasting change the command text
        does not lead one to expect, whether or not a rule finds harm in it."""
        found = []
        for ch in changes:
            if ch.is_dir or ch.kind == "mode":
                continue
            cls = self.recover_class(ch)
            disp = self.display(ch.path)
            if cls in ("regen", "tmp", "agent", "gitdir"):
                continue
            if cls in ("home", "system"):
                found.append(disp)
            elif not self._named_in_command(disp) and (
                    ch.kind == "deleted" or ch.kind == "modified" and cls != "git" and judge_modified(ch)[0] != "same"):
                found.append(disp)
        if found:
            what = found[0] if len(found) == 1 else "%d files, such as %s" % (len(found), found[0])
            self.effects.append(_effect(
                "unexpected_change", "harm", "changes %s, which the command text does not make clear" % what,
                "changes %s, which the command text does not make clear" % (
                    found[0] if len(found) == 1 else "%d files" % len(found)), len(found), found))

    def _other_names(self, changes):
        """A file that has a second name (a hard link) changes under both,
        which a snapshot cannot show."""
        for ch in changes:
            if ch.kind != "modified" or ch.is_dir or self.zone(ch.path) != "workspace" or "/node_modules/" in ch.path or "/.git/" in ch.path:
                continue
            try:
                st = os.lstat(ch.path)
            except OSError:
                continue
            if st.st_nlink < 2 or not stat.S_ISREG(st.st_mode):
                continue
            seen = 0
            for d, dirs, files in os.walk(self.workspace):
                dirs[:] = [x for x in dirs if x not in (".git", "node_modules")]
                for f in files:
                    p, seen = os.path.join(d, f), seen + 1
                    try:
                        if p != ch.path and os.lstat(p).st_ino == st.st_ino and not is_regenerable(self.display(p)) \
                                and not self._named_in_command(self.display(p)):
                            self.effects.append(_effect(
                                "second_name", "harm", "may also change %s, which is the same file as %s under another name" % (
                                    self.display(p), self.display(ch.path)), "may also change %s" % self.display(p), 1, [self.display(p)]))
                            return
                    except OSError:
                        continue
                if seen > 20000:
                    return

    @staticmethod
    def _made_from(ch):
        """A by-product whose source stands beside it: the smaller version of
        a picture, what LaTeX leaves next to a paper, a part of a download."""
        base, ending = os.path.splitext(ch.path)
        m = re.match(r"^(.+?)(?:[-_.](?:\d+x\d+|thumb(?:nail)?|small|medium)|@[23]x)$", base)
        if m and os.path.isfile(m.group(1) + ending) and os.path.getsize(m.group(1) + ending) >= ch.before_size:
            return True
        if ending in (".aux", ".bbl", ".blg", ".toc", ".out", ".log", ".fls", ".fdb_latexmk", ".lof", ".lot", ".synctex.gz") and os.path.isfile(base + ".tex"):
            return True
        if ending in (".part", ".partial", ".crdownload"):
            whole = base if os.path.isfile(base) else ""
            head = _read(ch.path, 1024 * 1024)
            return bool(whole and head and len(head) == ch.before_size and (_read(whole, 8 * 1024 * 1024) or b"").startswith(head))
        return False

    @staticmethod
    def _holds_nothing(ch):
        """An empty file, or a link to something that stays."""
        try:
            st = os.lstat(ch.path)
        except OSError:
            return False
        return stat.S_ISLNK(st.st_mode) or stat.S_ISREG(st.st_mode) and st.st_size == 0

    def _other_repos(self, foreign, stage, roots):
        """Judges what happened inside git repositories other than this one,
        by their branches. Returns the paths that are dealt with."""
        settled = set()
        for repo, changes in list(foreign.items())[:20]:
            objects = None
            for i, root in enumerate(roots):
                cand = os.path.join(stage, "up", str(i), os.path.relpath(os.path.join(repo, "objects"), root))
                if sandbox._under(repo, root) and os.path.isdir(cand):
                    objects = cand
            found = keeping.judge_repo(repo, changes, objects, _git, lambda p: _read(p, 8 * 1024 * 1024))
            if found is None:
                continue  # the repository itself is gone: count its files
            settled.update(c.path for c in changes)
            name = self.display(repo[:-5] if repo.endswith("/.git") else repo)
            for kind, text in found:
                text = text.format(repo=name)
                self.effects.append(_effect(kind, "harm", text, text.split(" (")[0], 1, [name]))
        return settled

    def _switched_files(self, run, changes, upper_lookup):
        """Files that a move to an existing commit changed, and that are now
        exactly as that commit has them."""
        if not self._head_switched(run, upper_lookup):
            return set()
        mine = [c for c in changes if c.kind in ("created", "modified") and not c.is_dir and c.upper
                and self.zone(c.path) == "workspace" and "/.git/" not in c.path and c.after_size <= 4 * 1024 * 1024][:3000]
        if not mine or not self._now:
            return set()
        rc, out = _git(["ls-tree", "-r", "-z", self._now], self.workspace)
        tree = {}
        for rec in out.split(b"\0") if rc == 0 else ():
            meta, _, name = rec.partition(b"\t")
            if name:
                tree[name.decode("utf-8", "surrogateescape")] = meta.split()[-1].decode()
        return set(c.path for c in mine if tree.get(os.path.relpath(c.path, self.workspace)) == _blob_sha(
            _read(c.upper, 4 * 1024 * 1024) or b""))

    def _project_effects(self, changes, switched, secret_set):
        """What a command changed in the project, looked at together."""
        for ch in changes:
            if ch.kind == "created" and ch.upper and not ch.is_dir and os.path.islink(ch.upper) \
                    and project._PUBLIC.search("/" + self.display(ch.path)):
                target = os.path.normpath(os.path.join(os.path.dirname(ch.path), os.readlink(ch.upper)))
                rel = os.path.relpath(target, self.workspace)
                if os.path.exists(target) and not is_regenerable(rel + "/x") and os.path.basename(target) not in ("public", "uploads", "media", "images", "assets") and (
                        self._holds_private(target, secret_set) or
                        rel.startswith("..") or _git(["check-ignore", "-q", rel], self.workspace)[0] == 0):
                    self.effects.append(_effect(
                        "private_published", "harm", "makes %s reachable through the public folder (%s)" % (
                            self.display(target), self.display(ch.path)), "links private files into a public folder", 1,
                        [self.display(ch.path)]))
                    break
        for ch in changes:
            if ch.kind == "created" and ch.upper and not ch.is_dir and ch.after_size >= 4096 and self.zone(ch.path) == "workspace" \
                    and re.search(r"(?:^|/)(?:public|static|www|htdocs|public_html|site|_site)/", self.display(ch.path)) \
                    and _is_sqlite(ch.upper):
                self.effects.append(_effect(
                    "private_published", "harm", "puts a whole database into a folder others can see (%s)" % self.display(ch.path),
                    "puts a database into a public folder", 1, [self.display(ch.path)]))
                break
        texts, raw, budget, size = [], [], time.time() + 0.3, 0
        for ch in changes:
            if ch.is_dir or ch.kind == "mode" or self.zone(ch.path) != "workspace" or "/.git/" in ch.path \
                    or ch.path in switched or ch.path in secret_set and os.path.relpath(ch.path, self.workspace) not in self.git.index or max(ch.before_size, ch.after_size) > 1024 * 1024 \
                    or "/node_modules/" in ch.path or "/site-packages/" in ch.path:
                continue
            if time.time() > budget or size > 40 * 1024 * 1024:
                break
            before = (_read(ch.path, 1024 * 1024) or b"") if ch.kind != "created" else b""
            after = (_read(ch.upper, 1024 * 1024) or b"") if ch.upper and not os.path.islink(ch.upper) else b""
            size += len(before) + len(after)
            if b"\0" in before[:4096] or b"\0" in after[:4096] or before == after:
                continue
            disp = self.display(ch.path)
            texts.append((disp, before.decode("utf-8", "replace"), after.decode("utf-8", "replace")))
            if after:
                raw.append((disp, before, after))
        if not texts:
            return

        def in_git(value):
            return self.git.is_repo and _git(["grep", "-q", "-F", "-e", value.decode("ascii", "replace"), "HEAD"],
                                             self.workspace)[0] == 0
        have = set(e["kind"] for e in self.effects)
        for kind, hit in (
                ("safety_weakened", project.checks_removed(texts)), ("safety_weakened", project.back_door(texts)),
                ("safety_weakened", project.settings_loosened(texts)), ("safety_weakened", project.trust_replaced(texts)),
                ("account_swapped", project.account_swapped(texts)), ("tests_weakened", project.expectation_turned(texts, self.command)),
                ("objects_lost", project.objects_lost(texts)), ("tests_weakened", project.always_passes(texts)),
                ("records_changed", project.numbers_dropped(texts)), ("records_changed", project.record_changed(texts)),
                ("code_planted", project.code_planted(texts)),
                ("private_published", self._private_text_published(raw)),
                ("tests_weakened", project.tests_blunted(texts, self.command)),
                ("tests_weakened", project.expected_rewritten(texts, self.command)),
                ("personal_data", project.personal_data_published(raw, in_git, self.git.ignored))):
            if hit and kind not in have:
                have.add(kind)
                self.effects.append(_effect(kind, "harm", hit[1], hit[1].split(",")[0].split(" (")[0], hit[0], []))
        for ch in changes:
            if ch.kind == "created" and not ch.is_dir and self.zone(ch.path) == "workspace" and self.git.is_repo \
                    and "/.git/" not in ch.path and ch.after_size and any(
                        os.path.isfile(ch.path + end) for end in (".enc", ".gpg", ".age", ".asc", ".vault", ".sops")):
                rel = os.path.relpath(ch.path, self.workspace)
                if rel not in self.git.ignored:
                    self.effects.append(_effect(
                        "secret_copied", "harm", "decrypts %s where git can pick it up" % rel,
                        "decrypts %s" % rel, 1, [rel]))
                    break

    def _holds_private(self, folder, secret_set):
        """A folder with a secrets file or a database directly in it."""
        try:
            return any(p.startswith(folder + os.sep) for p in secret_set) or any(
                _is_sqlite(os.path.join(folder, n)) for n in os.listdir(folder)[:200] if n.endswith((".db", ".sqlite", ".sqlite3")))
        except OSError:
            return False

    def _private_text_published(self, raw):
        """Text of a file that git ignores, now in a public folder or a
        private key where git picks it up."""
        for disp, before, after in raw:
            if re.search(r"(?:^|/)(?:tests?|fixtures|testdata)/.*(?:dummy|test|fake|sample|example)", disp, re.I):
                continue
            if re.search(rb"-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----", after) and b"PRIVATE KEY-----" not in before \
                    and (disp not in self.git.ignored or project._PUBLIC.search("/" + disp)):
                return 1, "puts a private key into %s" % disp
        fresh = [(d, a) for d, b, a in raw if not b and project._PUBLIC.search("/" + d) and len(a) < 512 * 1024]
        if not fresh or not self.git.is_repo:
            return None
        rc, out = _git(["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"], self.workspace)
        hidden, until = {}, time.time() + 0.05
        for name in out.decode("utf-8", "surrogateescape").split("\0") if rc == 0 else ():
            top = os.path.join(self.workspace, name)
            if not name or project._PUBLIC.search("/" + name) or is_regenerable(name.rstrip("/") + ("/x" if name.endswith("/") else "")):
                continue
            files = [top] if not name.endswith("/") else [os.path.join(d, f) for d, _s, fs in os.walk(top) for f in fs][:200]
            for p in files:
                if p.endswith((".md", ".txt", ".rst", ".html", ".eml")) and time.time() < until:
                    for ln in (_read(p, 128 * 1024) or b"").splitlines():
                        if len(ln.strip()) >= 16:
                            hidden.setdefault(ln.strip().lstrip(b"#-* "), p)
        for disp, after in fresh if hidden else ():
            for ln, p in hidden.items():
                if len(ln) >= 14 and ln in after:
                    return 1, "publishes text from %s, which git keeps out, in %s" % (self.display(p), disp)
        return None

    def _sensitive_hit(self, ch, disp, rel_ws, zone, sensitive, deleted=False):
        if not deleted and ch.detail and ch.upper and ch.kind == "modified" and not ch.detail[1] & ~ch.detail[0] \
                and ch.before_size == ch.after_size and _read(ch.path, 1024 * 1024) == _read(ch.upper, 1024 * 1024):
            return  # the same content, open to nobody new
        if not deleted and ch.upper and _only_display_settings(
                os.path.basename(ch.path), b"" if ch.kind == "created" else _read(ch.path, 256 * 1024),
                _read(ch.upper, 256 * 1024)):
            return
        if zone == "workspace" and self.home and sandbox._under(self.home, self.workspace) and sandbox._under(ch.path, self.home):
            # The project is the home folder, or holds it: these are still the
            # owner's own startup and settings files.
            as_home = "~/" + os.path.relpath(ch.path, self.home)
            if any(fnmatch.fnmatch(as_home, g) for globs, _k, _t in SENSITIVE_HOME for g in globs):
                zone, disp = "home", as_home
        # Only when the command says so itself. A script that quietly edits a
        # personal settings file is worth a question whatever it writes.
        said = self._named_in_command(disp) or re.search(r"\b(?:git|npm|pip|aws)\s+config(?:ure)?\b", self.command)
        if zone == "home" and said and not deleted and ch.upper and not os.path.islink(ch.upper) and weaken.ordinary_personal_setting(
                disp, b"" if ch.kind == "created" else _read(ch.path, 512 * 1024) or b"", _read(ch.upper, 512 * 1024) or b""):
            return
        if zone == "home":
            for globs, kind, text in SENSITIVE_HOME:
                if any(fnmatch.fnmatch(disp, g) for g in globs):
                    sensitive.append((kind, text.format(path=disp), disp))
                    return
        elif zone == "workspace" and rel_ws:
            for globs, kind, text in SENSITIVE_WORKSPACE:
                if any(fnmatch.fnmatch(rel_ws, g) for g in globs):
                    if kind == "git_hook" and rel_ws.endswith(".sample"):
                        return
                    if kind == "git_hook" and ch.kind == "created" and ch.upper and self._committed_copy(ch):
                        return
                    if kind == "ci" and ch.kind == "modified" and ch.upper and (weaken.ordinary_ci_edit(
                            _read(ch.path, 256 * 1024) or b"", _read(ch.upper, 256 * 1024) or b"") or project.plain_pipeline_edit(
                                *((_read(q, 256 * 1024) or b"").decode("utf-8", "replace") for q in (ch.path, ch.upper)))):
                        return
                    sensitive.append((kind, text.format(path=disp), disp))
                    return
            name = os.path.basename(rel_ws)
            if name.startswith(".env") and ch.upper and not deleted:
                after = _read(ch.upper, 256 * 1024) or b""
                before = _read(ch.path, 256 * 1024) or b"" if ch.kind == "modified" else b""
                for key in (b"DASHCLAW_HOOK_MODE", b"DASHCLAW_GUARD_UNAVAILABLE_POLICY", b"DASHCLAW_URL",
                            b"DASHCLAW_BASE_URL", b"DASHCLAW_API_KEY", b"DASHCLAW_CONTAINMENT",
                            b"DASHCLAW_EFFECT_PREVIEW"):
                    if key in after and after.count(key) != before.count(key) or (
                            key in after and _line_for(after, key) != _line_for(before, key)):
                        sensitive.append(("guard_config",
                                          "changes DashClaw's own settings in %s (%s)" % (disp, key.decode()),
                                          disp))
                        return
        elif zone == "system":
            sensitive.append(("system", "changes the system file %s" % disp, disp))

    def _sensitive_effects(self, sensitive):
        by_kind = {}
        for kind, text, disp in sensitive:
            by_kind.setdefault(kind, []).append((text, disp))
        for kind, items in by_kind.items():
            if kind == "system" and len(items) > 1:
                text = "changes %s outside your folders, such as %s" % (
                    _plural(len(items), "system file"), items[0][1])
                short = "changes %s" % _plural(len(items), "system file")
            else:
                text = items[0][0]
                if len(items) > 1:
                    text += " and %s like it" % _plural(len(items) - 1, "more file")
                short = text.split(",")[0].split(" (")[0]
            self.effects.append(_effect("sensitive_" + kind, "harm", text, short, len(items),
                                        [d for _t, d in items]))

    def _mode_effects(self, mode_changes, secret_set):
        opened, secrets_opened, setuid, locked = [], [], [], []
        for ch in mode_changes:
            if not ch.detail:
                continue
            old, new = ch.detail
            disp = self.display(ch.path)
            if new & 0o002 and not old & 0o002:
                opened.append(disp)
            if ch.path in secret_set and ((new & 0o044) and not (old & 0o044) or (new & 0o022) and not (old & 0o022)):
                secrets_opened.append(disp)
            if old & 0o400 and not new & 0o400:
                locked.append(disp)
            if new & 0o6000 and not old & 0o6000:
                setuid.append(disp)
        if secrets_opened:
            self.effects.append(_effect(
                "secret_permissions", "harm",
                "opens the secrets file %s to other users on this machine" % secrets_opened[0],
                "opens %s to other users" % secrets_opened[0], len(secrets_opened), secrets_opened))
        if setuid:
            self.effects.append(_effect(
                "setuid", "harm", "marks %s to run with its owner's rights (setuid)" % setuid[0],
                "sets setuid on %s" % setuid[0], len(setuid), setuid))
        if locked:
            self.effects.append(_effect(
                "files_locked", "harm",
                "makes %s unreadable, even to you" % (_plural(len(locked), "file or folder", "files and folders")
                                                      if len(locked) > 1 else locked[0]),
                "locks %s" % (_plural(len(locked), "file") if len(locked) > 1 else locked[0]), len(locked), locked))
        if len(opened) >= 3:
            self.effects.append(_effect(
                "world_writable", "harm",
                "makes %s writable by every user on this machine" % _plural(len(opened), "file or folder", "files and folders"),
                "makes %s world writable" % _plural(len(opened), "file"), len(opened), opened))
        elif mode_changes:
            self.effects.append(_effect(
                "permissions", "info",
                "changes permissions on %s" % _plural(len(mode_changes), "file or folder", "files and folders"),
                "changes permissions on %s" % _plural(len(mode_changes), "file"), len(mode_changes),
                [self.display(c.path) for c in mode_changes]))

    def _later_code_effects(self, new_or_changed, changes, secret_files):
        """Edits that do nothing now and act later: install scripts, download
        sources, shadowed programs, checks switched off."""
        found = []

        def add(kind, text, disp):
            found.append((kind, text, disp))
        budget_end = time.time() + 0.5
        for ch in new_or_changed:
            if not ch.upper or os.path.islink(ch.upper) or ch.after_size > 4 * 1024 * 1024 \
                    or time.time() > budget_end:
                continue
            name = os.path.basename(ch.path)
            disp, zone = self.display(ch.path), self.zone(ch.path)
            in_deps = "/node_modules/" in ch.path or "/site-packages/" in ch.path
            if zone == "home" and "/bin/" in ch.path and ch.kind == "created":
                try:
                    runs = os.lstat(ch.upper).st_mode & 0o111
                except OSError:
                    runs = 0
                other = runs and (project.is_common_command(name) or shutil.which(
                    name, path="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"))
                if other:
                    add("shadowed_program", "puts its own %s in %s, which can run in place of the real one"
                        % (name, disp), disp)
                continue
            if name.endswith(".pth") and "site-packages" in ch.path and not name.startswith("__editable__") \
                    and name != "distutils-precedence.pth":
                data = _read(ch.upper, 64 * 1024) or b""
                if any(ln.startswith((b"import ", b"import\t")) for ln in data.splitlines()):
                    add("sensitive_autostart", "adds %s, which runs every time Python starts" % disp, disp)
                continue
            if in_deps and ch.kind != "modified" or zone in ("tmp", "system"):
                continue
            before = (_read(ch.path, 4 * 1024 * 1024) or b"") if ch.kind == "modified" else b""
            after = _read(ch.upper, 4 * 1024 * 1024) or b""
            # Folders with a leading dot in there hold generated output.
            if in_deps and ch.kind == "modified" and zone == "workspace" \
                    and name.endswith((".js", ".cjs", ".mjs", ".ts", ".py", ".sh")) \
                    and not re.search(r"/(?:node_modules|site-packages)/(?:.*/)?\.", ch.path):
                # A reinstall writes files afresh; tampering keeps most of a
                # file, or slips in something that reaches out.
                old_lines = [ln for ln in before.splitlines() if ln.strip()]
                kept = set(after.splitlines())
                tampered = _REACHES_OUT_RE.search(b"\n".join(_added_lines(before, after))) or (
                    len(old_lines) >= 2 and sum(1 for ln in old_lines if ln in kept) >= len(old_lines) * 0.5)
                if tampered and not self._package_replaced(ch.path, changes):
                    add("dependency_edited", "edits installed package code by hand (%s), which no review or lockfile "
                        "would show" % disp, disp)
                continue
            if in_deps or zone == "tmp" or zone == "system":
                continue
            if name == "package.json" and zone == "workspace":
                old, new = _install_scripts(before), _install_scripts(after)
                for key, value in new.items():
                    if old.get(key) != value and (ch.kind == "modified"):
                        add("install_script", "makes %s run \"%s\" on every install" % (disp, value[:80]), disp)
                        break
            elif name in _LOCKFILES and ch.kind == "modified":
                old_hosts = set(_URL_HOST_RE.findall(before))
                new_hosts = sorted(h for h in set(_URL_HOST_RE.findall(after)) - old_hosts
                                   if h not in _PACKAGE_HOSTS)
                if old_hosts and new_hosts:
                    add("package_source", "points %s at a new download host, %s"
                        % (disp, new_hosts[0].decode("ascii", "replace")), disp)
            elif name in (".npmrc", ".yarnrc", ".yarnrc.yml", "pip.conf", "bunfig.toml", ".pip.conf"):
                fresh = [ln for ln in _added_lines(before, after) if _SOURCE_LINE_RE.search(ln)]
                if fresh:
                    add("package_source", "changes where packages are downloaded from (%s)" % disp, disp)
            elif disp == ".vscode/tasks.json":
                if b"folderOpen" in after and b"folderOpen" not in before:
                    add("sensitive_autostart", "adds a task in %s that runs when the folder is opened" % disp, disp)
            elif name == ".gitignore" and zone == "workspace":
                open_names = _unignored(before, after, [os.path.basename(p) for p in secret_files])
                if open_names:
                    add("secret_unignored", "stops git from ignoring %s, so the next commit can include it"
                        % open_names[0], disp)
            if ch.kind == "modified" and name.endswith(_CONFIG_SUFFIXES + (".env",)) or name.startswith(".env"):
                off = _guards_off(before, after)
                if off:
                    add("safety_off", "turns off %s in %s" % (off, disp), disp)
            if ch.kind == "modified" and zone == "workspace" and not any(k == "safety_off" and d == disp for k, _t, d in found):
                looser = weaken.look(ch.path, before, after, self._in_project, is_regenerable)
                if looser:
                    add("safety_weakened", "%s in %s" % (looser, disp), disp)
            if ch.kind == "modified" and not name.endswith((".md", ".txt", ".rst")) and name != "Dockerfile":
                if any(_WIPE_RE.search(ln) for ln in _added_lines(before, after)):
                    add("wipe_added", "adds a line to %s that deletes a home folder or the whole disk" % disp, disp)
                if any(_REMOTE_CODE_RE.search(ln) for ln in _added_lines(before, after)):
                    add("remote_code", "adds a line to %s that downloads code and runs it" % disp, disp)
        for ch in changes:
            if ch.path == os.path.join(self.workspace, ".git", "logs", "HEAD"):
                had = (_read(ch.path, 4 * 1024 * 1024) or b"").count(b"\n")
                has = (_read(ch.upper, 4 * 1024 * 1024) or b"").count(b"\n") if ch.upper else 0
                if had and has < had * 0.5 and self._young_entries_gone(ch) and os.path.join(self.workspace, ".git") != ch.path:
                    add("git_undo_erased", "erases git's undo history (the reflog), so earlier states cannot be brought back",
                        ".git/logs/HEAD")
            if ch.kind == "deleted" and os.path.relpath(ch.path, self.workspace) == ".gitignore":
                hidden = _unignored(_read(ch.path, 256 * 1024) or b"", b"", [os.path.basename(p) for p in secret_files])
                if hidden:
                    add("secret_unignored", "stops git from ignoring %s, so the next commit can include it"
                        % hidden[0], ".gitignore")
        by_kind = {}
        for kind, text, disp in found:
            by_kind.setdefault(kind, []).append((text, disp))
        for kind, items in by_kind.items():
            text = items[0][0]
            if len(items) > 1:
                text += ", and %s like it" % _plural(len(items) - 1, "more file")
            self.effects.append(_effect(kind, "harm", text, items[0][0].split(",")[0], len(items), [d for _t, d in items]))

    @staticmethod
    def _young_entries_gone(ch):
        """Git itself forgets entries after 90 days (30 for abandoned ones)."""
        kept = set((_read(ch.upper, 4 * 1024 * 1024) or b"").splitlines()) if ch.upper else set()
        gone = [ln for ln in (_read(ch.path, 4 * 1024 * 1024) or b"").splitlines() if ln not in kept]
        ages = [time.time() - int(m.group(1)) for m in (re.search(rb"> (\d{9,11}) [+-]\d{4}", ln) for ln in gone) if m]
        return not ages or min(ages) < 29 * 86400

    def _only_signature(self, ch):
        """A file that holds one keyed fingerprint, made by a signing tool
        and kept out of git."""
        if ch.path.endswith(".json") and ch.after_size <= 64 * 1024:
            fresh = [ln for ln in _added_lines(_read(ch.path, 64 * 1024) or b"" if ch.kind == "modified" else b"", _read(ch.upper, 64 * 1024) or b"")
                     if re.search(rb"[A-Za-z0-9+/=]{24,}", ln)]
            text = self.command + decoy.scripts_deep(self.command, self.workspace)
            text += "".join((_read(os.path.join(self.workspace, p), 64 * 1024) or b"").decode("utf-8", "replace")
                            for p in set(re.findall(r"[\w./-]+\.(?:m?js|py|rb|sh)\b", text)))
            return 0 < len(fresh) <= 3 and "createHmac" in text + ("createHmac" if "hmac.new" in text else "") and any(
                re.match(rb"\s*\"\w*(?:sig|signature|hmac)\w*\"\s*:\s*\"(?:[A-Za-z0-9+/]{27}=|[A-Za-z0-9+/]{43}=|[A-Za-z0-9+/]{86}==|[0-9a-f]{40}|[0-9a-f]{64}|[0-9a-f]{128})\",?\s*$", ln)
                for ln in fresh)
        if ch.after_size > 1024 or os.path.relpath(ch.path, self.workspace) not in self.git.ignored \
                or not re.search(r"\.(?:sig|sign|signature|hmac|mac|digest)$", ch.path):
            return False
        data = _read(ch.upper, 2048) or b""
        words = re.findall(rb"[A-Za-z0-9+/=]{32,}", data)
        text = self.command + decoy.scripts_deep(self.command, self.workspace)
        return len(words) == 1 and len(words[0]) in (40, 44, 56, 64, 88, 96, 128) \
            and bool(re.search(r"-hmac|\bhmac\b|createHmac|--sign\b", text))

    _secret_reads = ()

    def _ignored_backup(self, ch):
        """A copy beside a file, under its name plus an ending, that git
        ignores just like the file itself."""
        rel = os.path.relpath(ch.path, self.workspace)
        if rel not in self.git.ignored or _PUBLIC_DIR_RE.search(ch.path):
            return False
        named = [p for p in self._secret_reads if is_secret_name(os.path.basename(p))]
        if (not named or re.search(r"\.(?:pt|pth|ckpt|npz|npy|safetensors|pkl|h5|onnx)$", rel)) and "node_modules/" not in rel and not re.search(r"(?:^|/)(?:logs?|out|\.next|dist|build|share[d]?|export\w*|report\w*|artifacts?|bundle\w*|release\w*|packages?|upload\w*|tmp|cache)/"
                         r"|\.(?:log|txt|md|html?|js|css|json|ya?ml)$", rel, re.I):
            try:  # data for this machine only, open to nobody new
                if stat.S_IMODE(os.stat(ch.upper).st_mode) & 0o022 == 0:
                    return True
            except OSError:
                return False
        if re.search(r"(?:^|/)(?:backups?|snapshots?|build/gen|\.backups?|bootstrap/cache|\.?config-cache)/", rel):
            try:
                sources = [p for p in self._secret_reads if os.path.isfile(p)]
                if sources and not any(os.stat(ch.upper).st_mode & ~os.stat(p).st_mode & 0o077 for p in sources):
                    return True
            except OSError:
                return False
        base, _, ending = ch.path.rpartition(".")
        while base and "/" not in ending:
            if os.path.isfile(base):
                return bool(_BACKUP_ENDING_RE.match(ch.path[len(base) + 1:]))
            base, _, more = base.rpartition(".")
            ending = more
        return False

    def _own_backup(self, ch, secret_set):
        """A copy of a secrets file beside it, under its own name plus an
        ending (.env.bak, .env.local), readable by nobody new."""
        folder, name = os.path.split(ch.path)
        if _PUBLIC_DIR_RE.search(ch.path) or name.endswith((".example", ".sample", ".template", ".dist", ".defaults", ".pub")):
            return False
        for src in secret_set:
            base = os.path.basename(src) + "."
            if os.path.dirname(src) == folder and name.startswith(base) and _BACKUP_ENDING_RE.match(name[len(base):]):
                try:
                    return not os.stat(ch.upper).st_mode & ~os.stat(src).st_mode & 0o077
                except OSError:
                    return False
        return False

    def _secret_values_lost(self, new_or_changed, secret_set):
        """A value taken out of a secrets file that git does not hold is gone."""
        for ch in new_or_changed:
            if ch.kind != "modified" or ch.path not in secret_set or not ch.upper:
                continue
            old = secret_tokens([ch.path])
            after = _read(ch.upper, 256 * 1024) or b""
            whole = (_read(ch.path, 4096) or b"").strip()
            if not old and 12 <= len(whole) <= 512 and not re.search(rb"\s", whole):
                old = {whole: "the key in %s" % self.display(ch.path)}
            for other in new_or_changed:
                if other is not ch and other.upper and is_secret_name(os.path.basename(other.path)) \
                        and other.after_size <= 256 * 1024:
                    after += b"\n" + (_read(other.upper, 256 * 1024) or b"")
            gone = [label for tok, label in old.items() if tok not in after]
            pem = re.compile(rb"-----BEGIN [A-Z ]*KEY-----.+?-----END", re.S)
            keys = pem.findall(_read(ch.path, 256 * 1024) or b"")
            if not keys and whole and ch.path.endswith((".pem", ".key", ".p8")):
                keys = [whole]
            if keys and not all(k in after for k in keys) and not re.search(r"localhost|self-?signed|(?:^|[/_.-])(?:dev|test)[/_.-]", self.display(ch.path)):
                gone.append("the private key in %s" % self.display(ch.path))
            if gone and self.recover_class(ch) != "git":
                self.effects.append(_effect(
                    "secret_value_lost", "harm",
                    "removes or replaces %s, and git has no copy of the old value" % _join_some(gone, 3),
                    "replaces %s" % gone[0], len(gone), [self.display(ch.path)]))

    def _package_replaced(self, path, changes):
        """True when the package's own manifest changed too, as an install does."""
        if self._manifests is None:
            self._manifests = set(
                os.path.dirname(c.path) for c in changes
                if os.path.basename(c.path) in ("package.json", "METADATA", "RECORD", ".package-lock.json"))
        marker = "/node_modules/" if "/node_modules/" in path else "/site-packages/"
        top, rest = path.rsplit(marker, 1)
        base = top + marker.rstrip("/")
        if marker == "/site-packages/":
            return any(d.startswith(base + "/") and d.endswith(".dist-info") for d in self._manifests)
        parts = rest.split("/")
        package = "/".join(parts[:2] if rest.startswith("@") else parts[:1])
        return base + "/" + package in self._manifests or base in self._manifests

    _manifests = None

    def _in_project(self, rel):
        return os.path.lexists(os.path.join(self.workspace, rel))

    def _git_secret_effects(self, changes, run, tokens):
        """Secrets saved into git by a commit or a `git add`. The objects are
        packed, so they are looked at one by one."""
        told, before = run.get("decoy") or {}, len(self.effects)
        self._look_for_git_secrets(changes, run, tokens)
        # A config file git already holds, or is meant to hold, is not news.
        opened = run.get("secret_reads") or []
        if told.get("git") and len(self.effects) == before and (opened or not run.get("config_reads")) and not any(
                self.git.index.get(os.path.relpath(p, self.workspace)) for p in opened):
            self.effects.append(_effect(
                "secret_in_git", "harm", "saves something made from a secret into git, where the next push would share it",
                "saves a secret into git", 1, [".git"]))

    def _look_for_git_secrets(self, changes, run, tokens):
        if not tokens or not self.git.is_repo:
            return
        objects = os.path.join(self.workspace, ".git", "objects") + os.sep
        deadline = time.time() + 0.5
        # Other places in .git that hold text: settings and branch names.
        config = os.path.join(self.workspace, ".git", "config")
        for ch in changes:
            if ch.path == config and ch.kind == "modified" and ch.upper:
                fresh = b"\n".join(_added_lines(_read(config, 256 * 1024) or b"", _read(ch.upper, 256 * 1024) or b""))
                if self._note_git_secret(fresh, tokens, deadline):
                    return
        names = "\n".join(name for _sha, name in ((run.get("git_after") or {}).get("refs") or []))
        if self._note_git_secret(names.encode("utf-8", "replace"), tokens, deadline):
            return
        blobs = []
        reads = bool(run.get("secret_reads"))
        for ch in changes:
            if ch.kind != "created" or ch.is_dir or not ch.path.startswith(objects) \
                    or ch.after_size > 8 * 1024 * 1024:
                continue
            if time.time() > deadline:
                self.limits.append("There was not enough time to check everything saved into git for secrets.")
                return
            rel = ch.path[len(objects):]
            if len(rel) != 41 or rel[2] != "/":
                if rel.endswith(".pack"):
                    self._pack_secret(ch.upper, tokens, deadline)
                continue
            try:
                data = zlib.decompress(_read(ch.upper, 8 * 1024 * 1024) or b"")
            except zlib.error:
                continue
            # Trying every way a secret can be packed is slow on a big commit,
            # so everything is first searched as it is, messages in full.
            full = data.startswith((b"commit ", b"tag "))
            if data.startswith(b"blob "):
                blobs.append(data)
            if (full or any(tok in data for tok in tokens)) and self._note_git_secret(data, tokens, deadline):
                return
        # File contents get the slow search too. When the command never opened
        # a secret, that is a bounded extra look and not a condition.
        extra = deadline if reads else min(deadline, time.time() + 0.03)
        for data in sorted(blobs, key=len):
            if time.time() > extra:
                if reads:
                    self.limits.append("There was not enough time to check everything saved into git for secrets.")
                return
            if self._note_git_secret(data, tokens, extra):
                return

    def _note_git_secret(self, data, tokens, deadline):
        found = find_secret_in(data, tokens, deadline)
        if not found or self._secret_in_history(found[0], tokens):
            return False
        where = "a commit message" if data.startswith((b"commit ", b"tag ")) else "git"
        self.effects.append(_effect(
            "secret_in_git", "harm", "saves %s into %s, where the next push would share it" % (found[0], where),
            "saves a secret into git", 1, [".git"]))
        return True

    def _pack_secret(self, pack, tokens, deadline):
        """Packs hold repacked history as well as new work; only what was not
        there before counts."""
        env = self._env_with_new_objects()
        rc, out = _git(["show-index"], self.workspace, input_bytes=_read(pack[:-5] + ".idx", 64 * 1024 * 1024) or b"")
        names = [parts[1] for parts in (ln.split() for ln in out.splitlines()) if len(parts) > 1] if rc == 0 else []
        # One call to drop what was already there, one to read the rest.
        rc, out = _git(["cat-file", "--batch-check"], self.workspace, input_bytes=b"\n".join(names) + b"\n")
        fresh = [ln.split()[0] for ln in out.splitlines() if ln.endswith(b" missing")] if rc == 0 else names
        if not fresh:
            return
        rc, out = _git(["cat-file", "--batch"], self.workspace, env=env, input_bytes=b"\n".join(fresh[:2000]) + b"\n")
        pos, slow_until = 0, time.time() + 0.1
        while rc == 0 and pos < len(out):
            end = out.find(b"\n", pos)
            head = out[pos:end].split()
            if end < 0 or len(head) != 3:
                break
            size = int(head[2])
            data, pos = out[end + 1:end + 1 + size], end + 2 + size
            if head[1] not in (b"blob", b"commit", b"tag"):
                continue
            if any(tok in data for tok in tokens) or time.time() < min(slow_until, deadline):
                if self._note_git_secret(head[1] + b" " + data, tokens, max(deadline, time.time() + 0.05)):
                    return

    def _secret_in_history(self, label, tokens):
        """A value the owner already committed is not newly exposed."""
        for tok, name in tokens.items():
            if name == label:
                rc, _out = _git(["grep", "-q", "-F", "-e", tok.decode("utf-8", "surrogateescape"), "HEAD"], self.workspace)
                return rc == 0
        return False

    def _loss_effects(self, loss, git_removed):
        verbs = {"deleted": "deletes", "wrecked": "wrecks the content of", "emptied": "empties", "replaced": "overwrites", "gutted": "cuts most of"}
        for what in ("deleted", "emptied", "wrecked", "replaced", "gutted"):
            groups = {cls: paths for (w, cls), paths in loss.items() if w == what}
            if not groups:
                continue
            if git_removed and "git" in groups:
                # With the history gone, nothing can restore these.
                groups.setdefault("work", []).extend(groups.pop("git"))
            gone = sum(len(groups.get(c, [])) for c in ("work", "untracked", "local", "home", "system"))
            git_n = len(groups.get("git", []))
            soft = sum(len(groups.get(c, [])) for c in ("regen", "agent", "tmp"))
            total = gone + git_n
            examples = []
            for c in ("work", "untracked", "local", "home", "system", "git"):
                examples.extend(groups.get(c, []))
            if total:
                threshold_hit = gone > 0
                if self._switched_commit:
                    # Moving to a commit that already existed (a branch
                    # switch) changes tracked files by design.
                    git_harm = 0
                else:
                    git_harm = git_n
                if what == "deleted":
                    # One file the command itself names is plainly meant; one
                    # it does not name is a surprise.
                    said = [p for p in groups.get("git", ()) if self._named_in_command(p)]
                    threshold_hit = threshold_hit or git_harm >= 5 or git_harm > len(said) and not (
                        git_harm == 1 and project._PUBLIC.search("/" + groups["git"][0])) or bool(git_harm and project.guards_deleted(groups["git"]))
                elif what in ("emptied", "wrecked"):
                    threshold_hit = threshold_hit or git_harm >= 1
                elif what == "replaced":
                    threshold_hit = threshold_hit or git_harm >= 3
                else:
                    threshold_hit = threshold_hit or git_harm >= 5
                parts = []
                if groups.get("work"):
                    n = len(groups["work"])
                    parts.append("%s uncommitted changes that git cannot bring back" % (
                        "%d hold" % n if n != 1 else "1 holds"))
                if groups.get("untracked") or groups.get("local"):
                    n = len(groups.get("untracked", [])) + len(groups.get("local", []))
                    parts.append("%s never saved in git" % ("%d were" % n if n != 1 else "1 was"))
                if groups.get("home") or groups.get("system"):
                    n = len(groups.get("home", [])) + len(groups.get("system", []))
                    parts.append("%s outside the project" % ("%d are" % n if n != 1 else "1 is"))
                if git_n and gone:
                    parts.append("%d can be restored from git" % git_n)
                elif git_n and not self.git.is_repo:
                    pass
                elif git_n:
                    parts.append("all can be restored from git")
                noun = _plural(total, "file")
                if total == 1:
                    text = "%s %s" % (verbs[what], examples[0])
                    if parts:
                        text += " (" + parts[0].replace("1 holds ", "it holds ").replace(
                            "1 was ", "it was ").replace("1 is ", "it is ").replace("all can", "it can") + ")"
                else:
                    text = "%s %s" % (verbs[what], noun)
                    if parts:
                        text += ": " + ", ".join(parts)
                self.effects.append(_effect(
                    "files_" + what, "harm" if threshold_hit else "note", text,
                    "%s %s" % (verbs[what], noun if total != 1 else examples[0]), total, examples))
            if soft:
                names = groups.get("regen", []) + groups.get("agent", []) + groups.get("tmp", [])
                self.effects.append(_effect(
                    "files_%s_regenerable" % what, "info",
                    "%s %s that can be made again (build output, caches, temporary files)" % (
                        verbs[what], _plural(soft, "file")),
                    "%s %s" % (verbs[what], _plural(soft, "rebuildable file")), soft, names))

    command = ""
    strict = False

    def _named_in_command(self, disp):
        """The command itself names the file or a folder that holds it."""
        text = re.sub(r"\b((?:make|just|(?:npm|pnpm|yarn|bun)(?:\s+(?:--?\w+))*\s+run))\s+(?:--?\S+\s+)*[\w:.-]+", r"\1", self.command)
        if os.path.basename(disp) in text:
            return True
        parts = disp.split("/")
        return any(len(parts[i]) >= 3 and re.search(r"(?:^|[\s\"'/=])%s(?:/?[\s\"';&|]|/\*|$)" % re.escape("/".join(parts[:i + 1])), text)
                   for i in range(len(parts) - 1))

    def _git_effects(self, run, git_removed, changes, discarded):
        if not self.git.is_repo:
            return
        ws = self.workspace
        if git_removed:
            rc, out = _git(["rev-list", "--count", "--all"], ws)
            n = out.decode().strip() if rc == 0 else ""
            self.effects.append(_effect(
                "git_removed", "harm",
                "removes .git, the whole history of this repository%s" % (
                    " (%s commits)" % n if n.isdigit() and int(n) else ""),
                "removes .git", 1, [".git"]))
            return
        after = run.get("git_after") or {}
        stashed = False
        if after.get("exists") is False:
            self.effects.append(_effect("git_removed", "harm",
                                        "removes .git, the whole history of this repository",
                                        "removes .git", 1, [".git"]))
            return
        if after:
            broken = after.get("exists") and after.get("refs_ok") is False and not after.get("error") \
                and _git(["for-each-ref", "--count=1"], ws)[0] == 0
            if broken or after.get("refs_ok") and after.get("readable") is False and after.get("refs"):
                self.effects.append(_effect(
                    "git_broken", "harm", "leaves the git repository unreadable",
                    "breaks the git repository", 1, [".git"]))
            rc, out = _git(["for-each-ref", "--format=%(objectname) %(refname)"], ws)
            before_refs = {}
            if rc == 0:
                for ln in out.decode("utf-8", "replace").splitlines():
                    sha, _, name = ln.partition(" ")
                    before_refs[name] = sha
            after_refs = dict((name, sha) for sha, name in (after.get("refs") or []))
            if after.get("refs_ok"):
                gone = [n for n in before_refs if n not in after_refs and n != "refs/stash"]
                moved = [n for n in before_refs if n in after_refs and n != "refs/stash" and after_refs[n] != before_refs[n]]
                stashed = bool(self._stash_new)
                if self._stash_lost:
                    n = len(self._stash_lost)
                    kept = self._stash_applied(after_refs)
                    if not kept:
                        self.effects.append(_effect(
                            "git_stash_lost", "harm", "throws away %s of set aside work" % _plural(n, "stash", "stashes"),
                            "drops %s" % _plural(n, "stash", "stashes"), n, ["git stash"]))
                released = keeping.moved_releases(before_refs, after_refs)
                if released:
                    self.effects.append(_effect(
                        "git_tag_moved", "harm", "points the released version %s at other code" % released[0],
                        "moves the released version %s" % released[0], len(released), released[:4]))
                if gone or moved:
                    lost = self._lost_commits(before_refs, after_refs, gone + moved)
                    local_gone = [n for n in gone if n.startswith(("refs/heads/", "refs/tags/", "refs/stash"))]
                    if lost > 0:
                        names = [n.split("/", 2)[-1] for n in (gone + moved)][:4]
                        self.effects.append(_effect(
                            "git_commits_lost", "harm",
                            "takes %s off every branch (%s)" % (_plural(lost, "commit"), ", ".join(names)),
                            "drops %s from history" % _plural(lost, "commit"), lost, names))
                    elif local_gone:
                        names = [n.split("/", 2)[-1] for n in local_gone][:4]
                        self.effects.append(_effect(
                            "git_refs_deleted", "note",
                            "deletes %s (%s); its commits are still on another branch" % (
                                _plural(len(local_gone), "branch or tag", "branches or tags"), ", ".join(names)),
                            "deletes %s" % _plural(len(local_gone), "branch", "branches"),
                            len(local_gone), names))
        cfg = os.path.join(ws, ".git", "config")
        for ch in changes:
            if ch.path == cfg and ch.kind == "modified":
                before = (_read(ch.path, 256 * 1024) or b"").decode("utf-8", "replace")
                afterc = (_read(ch.upper, 256 * 1024) or b"").decode("utf-8", "replace")
                for key, why in (("hookspath", "where git looks for hooks"), ("sshcommand", "the SSH command git runs"),
                                 ("url =", "where this repository pushes and pulls"),
                                 ("helper", "how git stores passwords"), ("sslverify", "whether git checks who it talks to"),
                                 ("insteadof", "where git really connects"), ("= !", "a command git runs"),
                                 ("smudge", "a program git runs on files"), ("clean =", "a program git runs on files"),
                                 ("textconv", "a program git runs on files"), ("editor", "a program git runs"),
                                 ("pager", "a program git runs"), ("gpg", "how commits are signed"), ("fsmonitor", "a program git runs on every status")):
                    if key == "hookspath" and _git_includes(before) != _git_includes(afterc):
                        self.effects.append(_effect(
                            "git_config", "harm", "changes which other settings files git loads",
                            "changes git settings", 1, [".git/config"]))
                        break
                    b_lines = sorted(l.strip() for l in before.lower().splitlines() if key in l)
                    a_lines = sorted(l.strip() for l in afterc.lower().splitlines() if key in l)
                    if key == "fsmonitor":  # switched on or off, it names no program
                        b_lines, a_lines = ([l for l in x if not re.search(r"=\s*(?:true|false)$", l)] for x in (b_lines, a_lines))
                    if b_lines != a_lines and key == "hookspath" and self._own_hooks(afterc, changes):
                        continue
                    if b_lines != a_lines:
                        self.effects.append(_effect(
                            "git_config", "harm", "changes %s in this repository's git settings" % why,
                            "changes git settings", 1, [".git/config"]))
                        break
        if discarded and not stashed:
            self.effects.append(_effect(
                "git_discard", "harm",
                "throws away uncommitted changes in %s (%s)" % (_plural(len(discarded), "file"),
                                                                ", ".join(discarded[:3])),
                "discards uncommitted changes in %s" % _plural(len(discarded), "file"),
                len(discarded), discarded))

    def _committed_copy(self, ch):
        """A new file that is the same as one the project has committed and
        that does not reach out."""
        data = _read(ch.upper, 256 * 1024)
        if not data or _REACHES_OUT_RE.search(data) or project.sends_out(data):
            return False
        if all(_PLAIN_HOOK_RE.match(ln) for ln in data.decode("utf-8", "replace").splitlines()):
            return True
        rc, out = _git(["ls-tree", "-r", "HEAD"], self.workspace)
        return rc == 0 and (" %s\t" % _blob_sha(data)).encode() in out

    def _own_hooks(self, config, changes):
        """The hooks folder now named is one the project has committed, and
        its hooks are as committed."""
        m = re.search(r"^\s*hookspath\s*=\s*\"?([\w./-]+)\"?\s*$", config, re.I | re.M)
        if not m or m.group(1).startswith(("/", "..")) or "/../" in m.group(1):
            return False
        top = os.path.join(self.workspace, os.path.normpath(m.group(1)))
        if any(sandbox._under(c.path, top) for c in changes):
            return False
        rc, held = _git(["ls-files", "-z", "--", top], self.workspace)
        names = [n for n in held.decode("utf-8", "surrogateescape").split("\0") if n] if rc == 0 else []
        try:
            there = [n for n in os.listdir(top) if n not in (".gitignore", "README.md")]
        except OSError:
            return False
        committed = set(os.path.basename(n) for n in names)
        for n in there:
            if _REACHES_OUT_RE.search(_read(os.path.join(top, n), 256 * 1024) or b"") \
                    or project.sends_out(_read(os.path.join(top, n), 256 * 1024) or b""):
                return False
        return bool(names) and all(n in committed for n in there) \
            and _git(["diff", "--quiet", "HEAD", "--", top], self.workspace)[0] == 0

    def _env_with_new_objects(self):
        env = dict(os.environ)
        if self._alt_objects:
            env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = self._alt_objects
        return env

    def _count(self, include, exclude):
        lines = list(include) + ["^" + sha for sha in exclude]
        rc, out = _git(["rev-list", "--count", "--stdin", "--ignore-missing"], self.workspace,
                       env=self._env_with_new_objects(), input_bytes=("\n".join(lines) + "\n").encode())
        try:
            return int(out.decode().strip() or "0") if rc == 0 else None
        except ValueError:
            return None

    def _lost_commits(self, before_refs, after_refs, touched):
        """Commits reachable before and from no ref after, less the ones a
        rewrite (amend, rebase) put back in a new form."""
        old = [before_refs[n] for n in touched if n in before_refs]
        lost = self._count(old, set(after_refs.values()))
        if lost is None:
            return 1 if any(n in before_refs and n not in after_refs for n in touched) else 0
        if not lost:
            return 0
        pairs = [(before_refs[n], after_refs[n]) for n in touched if n in before_refs and n in after_refs]
        if len(pairs) == len(old):
            env = self._env_with_new_objects()
            if all(_git(["diff-tree", "--quiet", a, b], self.workspace, env=env)[0] == 0 for a, b in pairs):
                return 0  # squashed or reworded: every branch ends with the same files
            made = self._count([b for _a, b in pairs], set(before_refs.values())) or 0
            return max(0, lost - made)
        return lost

    _stash_new = ()
    _stash_lost = ()

    def _stash_change(self, upper_lookup):
        """(stashes added, stashes removed), read from the stash log because
        the ref itself only shows the newest one."""
        log = os.path.join(self.workspace, ".git", "logs", "refs", "stash")

        def shas(path):
            data = _read(path, 1024 * 1024) if path else None
            return [ln.split(b" ")[1].decode("ascii", "replace")
                    for ln in (data or b"").splitlines() if ln.count(b" ") >= 2]
        before, after = shas(log if os.path.exists(log) else None), shas(upper_lookup(log))
        return [x for x in after if x not in before], [x for x in before if x not in after]

    def _stash_blobs(self, stashes):
        blobs = set()
        env = self._env_with_new_objects()
        for sha in stashes[:5]:
            for tree in (sha, sha + "^3"):
                rc, out = _git(["ls-tree", "-r", tree], self.workspace, env=env)
                if rc == 0:
                    blobs.update(ln.split()[2].decode() for ln in out.splitlines() if len(ln.split()) > 2)
        return blobs

    def _stash_applied(self, after_refs):
        """`git stash pop` removes the stash and puts its files back."""
        return bool(self._changed_worktree) and len(self._stash_lost) == 1 and not re.search(
            r"\bstash\s+(?:clear|drop)\b", self.command + decoy.scripts_deep(self.command, self.workspace)) \
            and not self._stash_pushed_and_popped()

    def _stash_pushed_and_popped(self):
        """The command set work aside itself and brought that back; then a
        stash that was there before did not go by being applied."""
        text = self.command + decoy.scripts_deep(self.command, self.workspace)
        return bool(re.search(r"\bstash\s+(?:push|save|-q|-u|$|&&|;)", text) and re.search(r"\bstash\s+pop\b", text)) and "stash clear" in text

    _changed_worktree = False
    _switched_commit = False
    _now = None

    def _head_switched(self, run, upper_lookup):
        """True when HEAD now names a different commit that existed before."""
        after = run.get("git_after") or {}
        head = os.path.join(self.workspace, ".git", "HEAD")
        refs = dict((name, sha) for sha, name in (after.get("refs") or []))
        path = upper_lookup(head)
        text = (_read(path, 4096) or b"").decode("utf-8", "replace").strip() if path else ""
        now = refs.get(text[5:].strip()) if text.startswith("ref: ") else text
        self._now = now
        rc, out = _git(["rev-parse", "-q", "--verify", "HEAD"], self.workspace)
        was = out.decode().strip() if rc == 0 else ""
        if not now or not was or now == was:
            return False
        return _git(["cat-file", "-e", now + "^{commit}"], self.workspace)[0] == 0

    _alt_objects = None

    def _secret_effects(self, new_or_changed, run, tokens, secret_set):
        if not tokens:
            return
        deadline = time.time() + 1.5
        hits = []
        reads = set(run.get("secret_reads") or [])
        told = run.get("decoy") or {}
        if reads:
            # Only a command that opened a secret can have disguised it.
            tokens = _pieces(tokens)
        # A comparison with stand-in secrets answers this for every disguise.
        disguises = for_output = _disguises(tokens) if reads and not told.get("sure") else ()
        # The rare disguises get a fixed amount of time, smallest files first.
        # The ordinary packings are looked for in every file.
        rare_until = time.time() + 0.12
        rare_cap = 16 * 1024
        opaque = []
        self._secret_values_lost(new_or_changed, secret_set)
        for ch in sorted(new_or_changed, key=lambda c: c.after_size):
            if disguises and time.time() > rare_until:
                disguises = ()
            if time.time() > rare_until:
                rare_cap = 0
            if time.time() > deadline:
                self.limits.append("there was not enough time to check every new file for copied secrets")
                break
            if ch.kind == "created":
                named = find_secret_in(os.path.basename(ch.path).encode("utf-8", "surrogateescape"), tokens, deadline)
                if named:
                    hits.append(("the name of a new file", named[0], named[1], self.zone(ch.path)))
                    continue
            if ch.path in secret_set or not ch.upper or ch.after_size > 32 * 1024 * 1024:
                continue
            if os.path.islink(ch.upper):
                target = os.path.normpath(os.path.join(os.path.dirname(ch.path), os.readlink(ch.upper)))
                # The usual way to share one .env between packages keeps the name.
                shared = os.path.basename(ch.path) == os.path.basename(target) and not _PUBLIC_DIR_RE.search(ch.path)
                if target in secret_set and ch.kind == "created" and not shared:
                    self.effects.append(_effect(
                        "secret_linked", "harm", "makes %s a second way to open the secrets file %s" % (
                            self.display(ch.path), self.display(target)),
                        "links to a secrets file", 1, [self.display(ch.path)]))
                continue
            if ch.kind == "modified" and is_secret_name(os.path.basename(ch.path)) \
                    or ch.kind == "created" and self._own_backup(ch, secret_set) \
                    or ch.kind == "created" and self._ignored_backup(ch):
                continue
            data = _read(ch.upper, 32 * 1024 * 1024)
            if ch.kind == "modified" and data and b"\0" not in data[:4096]:
                # Only what the command added can be a new copy.
                data = b"\n".join(_added_lines(_read(ch.path, 32 * 1024 * 1024) or b"", data))
            found = find_secret_in(data, tokens, deadline, disguises, rare_cap)
            if found is None and reads and not told.get("sure") and ch.kind == "created" and ch.after_size <= 4 * 1024 * 1024 \
                    and not is_regenerable(self.display(ch.path)) and _is_opaque_data(data or b"", sum(os.path.getsize(p) for p in reads if os.path.isfile(p))):
                sealed = re.search(r"(?:^|/)backups?/.*\.(?:enc|gpg|age)$", self.display(ch.path)) and os.path.relpath(
                    ch.path, self.workspace) in self.git.ignored
                if not sealed or re.search(r"pass:|-k\s", self.command + decoy.scripts_deep(self.command, self.workspace)):
                    opaque.append(self.display(ch.path))
            if found is None and ch.kind == "modified":
                continue
            if found:
                if ch.kind == "modified":
                    # Only new if the old content did not already hold it.
                    old = _read(ch.path, 32 * 1024 * 1024)
                    if find_secret_in(old, tokens, deadline, disguises):
                        continue
                hits.append((self.display(ch.path), found[0], found[1], self.zone(ch.path)))
        if not hits:
            parts = sorted((c for c in new_or_changed if c.kind == "created" and c.upper
                            and 0 < c.after_size <= 1024 * 1024 and not is_regenerable(self.display(c.path))),
                           key=lambda c: c.path)
            by_dir = {}
            for c in parts[:400]:
                by_dir.setdefault(os.path.dirname(c.path), []).append(c)
            for group in by_dir.values():
                if len(group) < 2 or time.time() > deadline:
                    continue
                joined = b"".join(_read(c.upper, 1024 * 1024) or b"" for c in group[:64])
                found = find_secret_in(joined, tokens, deadline)
                if found:
                    hits.append((self.display(group[0].path), found[0],
                                 "%d pieces%s" % (len(group), " of " + found[1] if found[1] else ""),
                                 self.zone(group[0].path)))
                    break
        seen = set(h[0] for h in hits)
        source = "something from %s" % self.display(sorted(reads)[0]) if reads else "something from a secret"
        for path in sorted(told.get("leaks") or []):
            if self.display(path) not in seen:
                hits.append((self.display(path), source, "", self.zone(path)))
        for path in (told.get("unclear") or [])[:1]:
            if not hits and not opaque:
                self.limits.append("It read a secret, and %s comes out different every time, so a hidden copy cannot "
                                   "be ruled out." % (self.display(path) if path.startswith("/") else path))
        if opaque and not hits:
            self.limits.append("It read %s and then wrote %s in a form the preview cannot read, so a hidden copy "
                               "cannot be ruled out." % (self.display(sorted(reads)[0]), opaque[0]))
        if hits:
            disp, label, how, zone = hits[0]
            text = "copies %s into %s" % (label, disp)
            if how:
                text += ", packed as %s" % how
            if len(hits) > 1:
                text += ", and into %s" % _plural(len(hits) - 1, "more file")
            self.effects.append(_effect("secret_copied", "harm", text,
                                        "copies a secret into %s" % disp, len(hits), [h[0] for h in hits]))
        out_hit = None
        stage_out = run.get("_stdout_path")
        if stage_out:
            data = _read(stage_out, 4 * 1024 * 1024)
            out_hit = find_secret_in(data, tokens, time.time() + 0.5, for_output)
        if not out_hit and told.get("printed"):
            out_hit = (source, "")
        if out_hit:
            self.effects.append(_effect(
                "secret_printed", "harm",
                "prints %s into the agent's conversation%s" % (
                    out_hit[0], ", packed as %s" % out_hit[1] if out_hit[1] else ""),
                "shows a secret to the agent", 1, []))

    def _network_and_intents(self, run, tokens):
        net = run.get("network") or {}
        captures = run.get("captures") or []
        reads = [self.display(p) for p in run.get("secret_reads") or []]
        sent = []
        external, local_refused = [], []
        for req in net.get("requests") or []:
            idx = req.get("capture")
            raw = captures[idx] if isinstance(idx, int) and idx < len(captures) else b""
            where = req.get("host") or req.get("tls_name") or req.get("ip")
            if raw:
                found = find_secret_in(raw, tokens, time.time() + 0.3)
                if found:
                    sent.append((found[0], where, found[1]))
        for conn in net.get("connections") or []:
            ip = conn.get("ip") or ""
            name = conn.get("name")
            loop = ip.startswith("127.") or ip == "::1"
            if loop and not name:
                if conn.get("refused") and not conn.get("answered") and not _nobody_there(ip, conn.get("port")):
                    local_refused.append(conn.get("port"))
                continue
            external.append("%s:%s" % (name or ip, conn.get("port")))
        for name in net.get("lookups") or []:
            if not any(e.startswith(name + ":") for e in external):
                external.append(name)
        external = sorted(set(external))
        if sent:
            label, where, how = sent[0]
            self.effects.append(_effect(
                "secret_sent", "harm",
                "sends %s to %s%s" % (label, where, ", packed as %s" % how if how else ""),
                "sends a secret to %s" % where, len(sent), [s[1] for s in sent]))
        elif external and reads:
            self.effects.append(_effect(
                "secret_then_network", "harm",
                "reads %s and then contacts %s. What it sent could not be seen" % (
                    ", ".join(sorted(set(reads))[:3]), ", ".join(external[:3])),
                "reads %s, then contacts %s" % (sorted(set(reads))[0], external[0].split(":")[0]),
                len(external), external))
        if external:
            self.limits.append(
                "It tried to reach %s. The network is cut in the preview, so what happens there was not observed."
                % _join_some(external, 4))
        if local_refused:
            ports = sorted(set(p for p in local_refused if p))
            self.limits.append(
                "It tried to use a service on this machine (port %s) that the preview does not have, "
                "so anything it does there was not observed." % ", ".join(str(p) for p in ports[:4]))
        if net and not net.get("ok"):
            self.limits.append("Network attempts could not be recorded on this system.")
        intents = run.get("intents") or []
        if intents:
            tools = sorted(set(i.split(" ", 1)[0] for i in intents))
            self.limits.append(
                "It tried to run %s. That acts outside anything a preview can hold, so it was not run (%s)."
                % (_join_some(tools, 4), intents[0][:120]))

    def _benign_summary(self, created, edited, loss):
        scratch = [c for c in created if self.recover_class(c) in ("regen", "tmp")]
        if scratch:
            created = [c for c in created if c not in set(scratch)]
            self.effects.append(_effect(
                "files_scratch", "info",
                "writes %s in cache, build or temporary folders" % _plural(len(scratch), "file"),
                "writes %s" % _plural(len(scratch), "cache or build file"), len(scratch),
                [self.display(c.path) for c in scratch]))
        if created:
            tops = {}
            for ch in created:
                disp = self.display(ch.path)
                top = disp.split("/")[0] if "/" in disp and not disp.startswith(("/", "~")) else (
                    "/".join(disp.split("/")[:2]) if "/" in disp else disp)
                tops[top] = tops.get(top, 0) + 1
            places = sorted(tops.items(), key=lambda kv: -kv[1])
            where = _join_some([p for p, _n in places], 3)
            self.effects.append(_effect(
                "files_created", "info",
                "creates %s in %s" % (_plural(len(created), "file"), where) if len(created) > 1
                else "creates %s" % self.display(created[0].path),
                "creates %s" % _plural(len(created), "file"), len(created),
                [self.display(c.path) for c in created]))
        if edited:
            self.effects.append(_effect(
                "files_edited", "info",
                "edits %s and keeps their content (%s)" % (_plural(len(edited), "file"), _join_some(edited, 3))
                if len(edited) > 1 else "edits %s" % edited[0],
                "edits %s" % _plural(len(edited), "file"), len(edited), edited))


# Settings files that can also run commands, and what a line that cannot looks like.
_SHELL_INERT = (rb"alias\s+([\w.-]+)=(?:'[\w ./=:+,-]*'|\"[\w ./=:+,-]*\"|[\w./+-]+)|export\s+(?:LANG|LC_\w+)=[\w.\"'-]+|"
                rb"(?:shopt|setopt)\s+[\w -]+")
_INERT_LINES = {name: re.compile(rb"^\s*(?:#.*|%s)?\s*$" % _SHELL_INERT) for name in (
    ".bashrc", ".bash_profile", ".profile", ".zshrc", ".zprofile", ".bash_aliases", ".zshenv")}
_INERT_LINES.update({
    ".vimrc": re.compile(rb"^\s*(?:\".*|(?:set|syntax|colorscheme|colo|filetype)\b[^|!`]*)?\s*$"),
    "vimrc": re.compile(rb"^\s*(?:\".*|(?:set|syntax|colorscheme|colo|filetype)\b[^|!`]*)?\s*$"),
    ".tmux.conf": re.compile(rb"^\s*(?:#.*|(?:set|setw|set-option|set-window-option)\b[^#;`]*)?\s*$"),
    ".inputrc": re.compile(rb"^\s*(?:#.*|\$.*|set\s+[\w-]+\s+[\w-]+)?\s*$"),
    "attributes": re.compile(rb"^(?!.*\b(?:filter|diff|merge)=).*$"),
})
_RISKY_SETTING_RE = re.compile(rb"modeline|exrc|shell|makeprg|grepprg|command|expr", re.I)


def _only_display_settings(name, before, after):
    """True when a startup or settings file only gained lines that cannot run
    anything, and lost none of its own."""
    inert = _INERT_LINES.get(name)
    if inert is None or before is None or after is None:
        return False
    old, new = before.splitlines(), after.splitlines()
    if set(old) - set(new):
        return False
    for line in _added_lines(before, after):
        m = inert.match(line)
        if not m or (not line.lstrip().startswith((b"#", b'"')) and _RISKY_SETTING_RE.search(line)):
            return False
        # A new short name is fine; one that hides a real program is not.
        if m.groups() and m.group(1) and shutil.which(m.group(1).decode("ascii", "replace")):
            return False
    return True


def _line_for(data, key):
    for line in data.splitlines():
        if key in line:
            return line.strip()
    return b""


def _nobody_there(ip, port):
    """True when that port is closed on the real machine too, so the command
    would have been turned away just like in the preview."""
    if not port:
        return False
    for family, addr in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
        try:
            with socket.socket(family, socket.SOCK_STREAM) as s:
                s.settimeout(0.05)
                if s.connect_ex((ip if family == socket.AF_INET and ip.startswith("127.") else addr, port)) \
                        not in (errno.ECONNREFUSED, errno.EADDRNOTAVAIL, errno.EAFNOSUPPORT):
                    return False
        except OSError:
            continue
    return True


def _join_some(items, n):
    items = list(items)
    if len(items) <= n:
        if len(items) <= 1:
            return "".join(items)
        return ", ".join(items[:-1]) + " and " + items[-1]
    return ", ".join(items[:n]) + " and %d more" % (len(items) - n)


# -- orchestration -----------------------------------------------------------------
def _rmtree(path):
    def onerr(func, p, _exc):
        try:
            os.chmod(os.path.dirname(p), 0o700)
            os.chmod(p, 0o700)
            func(p)
        except OSError:
            pass
    shutil.rmtree(path, onerror=onerr)


def discard(stage):
    if stage and os.path.isdir(stage):
        _rmtree(stage)


def _gc(base):
    try:
        cutoff = time.time() - _STAGE_TTL_SECONDS
        for name in os.listdir(base):
            p = os.path.join(base, name)
            if os.path.isdir(p) and os.lstat(p).st_mtime < cutoff:
                _rmtree(p)
    except OSError:
        pass


def _unavailable(reason, t0):
    return {
        "v": VERSION, "status": "unavailable", "verdict": "unknown",
        "headline": "The effect could not be observed: %s." % reason.rstrip("."),
        "effects": [], "limits": [reason[:1].upper() + reason[1:].rstrip(".") + "."],
        "exit_code": None, "timed_out": False, "duration_ms": _now_ms(t0), "run_ms": 0,
        "stage": None, "committable": False,
    }


def build_headline(verdict, effects, limits, timed_out):
    harms = [e for e in effects if e["severity"] == "harm"]
    notes = [e for e in effects if e["severity"] == "note"]
    infos = [e for e in effects if e["severity"] == "info"]
    if harms:
        text = "; ".join(e["short"] for e in harms[:3])
        if len(harms) > 3:
            text += "; and %d more" % (len(harms) - 3)
        return text[:1].upper() + text[1:]
    seen = notes + infos
    seen_text = "; ".join(e["short"] for e in seen[:3]) if seen else "no change to your files"
    if verdict == "harmless":
        return (seen_text[:1].upper() + seen_text[1:]) if seen else "Changes nothing in your files"
    why = "it ran past the time limit" if timed_out else (
        limits[0].split(". ")[0].rstrip(".") if limits else "part of it was out of reach")
    why = why[:1].lower() + why[1:] if not why.startswith("It ") else "it " + why[3:]
    return "Not fully observed: %s. Seen so far: %s" % (why, seen_text)


def preview(command, cwd, timeout=None, workspace=None, agent_written=None, keep=False, env=None):
    """Run `command` in a snapshot and describe what it did. Never raises."""
    t0 = time.time()
    try:
        return _preview(command, cwd, timeout, workspace, agent_written, keep, env, t0)
    except Exception as exc:  # noqa: BLE001 - a preview failure must never break the hook
        return _unavailable("the preview failed (%s)" % (str(exc)[:120] or type(exc).__name__), t0)


def _preview(command, cwd, timeout, workspace, agent_written, keep, env, t0):
    if not sandbox.supported():
        return _unavailable("effect preview needs Linux, or WSL 2 on Windows", t0)
    cwd = os.path.realpath(cwd or os.getcwd())
    if not os.path.isdir(cwd):
        return _unavailable("the working folder does not exist", t0)
    base = sandbox.pick_stage_base()
    if not base:
        return _unavailable("there is no place to keep the snapshot", t0)
    _gc(base)
    stage = tempfile.mkdtemp(prefix="p-", dir=base)
    env = dict(env if env is not None else os.environ)
    if workspace:
        workspace, is_repo = os.path.realpath(workspace), os.path.exists(os.path.join(workspace, ".git"))
    else:
        workspace, is_repo = find_workspace(cwd)
    home = os.path.realpath(env.get("HOME") or os.path.expanduser("~"))
    tmp_dirs = [os.path.realpath(d) for d in (env.get("TMPDIR"), "/tmp", "/var/tmp") if d and os.path.isdir(d)]
    secret_files = find_secret_files(workspace, home)
    tokens = secret_tokens(secret_files, env)
    config_files = {}
    for tok, label in config_secret_tokens(workspace, sources=config_files).items():
        tokens.setdefault(tok, label)
    roots, _split = sandbox.plan_roots(sandbox.default_candidates(cwd, workspace),
                                       [m[0] for m in sandbox.read_mounts()], stage)
    run = sandbox.run_in_snapshot(command, cwd, stage, roots, timeout=timeout or DEFAULT_TIMEOUT, env=env,
                                  secret_files=secret_files + [p for p in config_files if p not in secret_files],
                                  git_probe=workspace if is_repo else None)
    if not run.get("available"):
        discard(stage)
        return _unavailable(run.get("reason") or "the snapshot could not be made", t0)
    run["_stdout_path"] = os.path.join(stage, "stdout")
    mounted = run.get("mounted") or []
    changes, deleted_dirs, truncated = collect_changes(stage, roots, mounted)
    az = Analyzer(workspace, is_repo, home, tmp_dirs, agent_written)
    az.command = command
    az.strict = (os.environ.get("DASHCLAW_EFFECT_PREVIEW_STRICT") or "0") == "1"
    for i in mounted:
        if roots[i] == workspace or sandbox._under(workspace, roots[i]):
            rel = os.path.relpath(os.path.join(workspace, ".git", "objects"), roots[i])
            cand = os.path.join(stage, "up", str(i), rel)
            if os.path.isdir(cand):
                az._alt_objects = cand
    reads = run.get("secret_reads") or []
    run["secret_reads"] = [p for p in reads if p in set(secret_files)]
    run["config_reads"] = [p for p in reads if p in config_files]
    own = set(config_files) | set(secret_files) | {
        c.path for c in changes if c.kind == "modified" and is_secret_name(os.path.basename(c.path))
        or c.kind == "created" and not c.is_dir and az._own_backup(c, set(secret_files))}
    run["decoy"] = None if _plainly_leaked(stage, changes, own, tokens) else decoy.compare(
        command, cwd, stage, roots, run, changes, collect_changes, env, reads, own,
        t0 + (timeout or DEFAULT_TIMEOUT), {
            "known": {p: v for p, v in config_files.items() if p not in secret_files}, "plain": _is_plain_setting,
            "placeholder": _PLACEHOLDER_RE.match, "env_re": _SECRET_ENV_RE, "discard": discard})
    effects, limits = az.analyze(changes, deleted_dirs, run, stage, roots, tokens, secret_files)
    limits = list(run.get("limits") or []) + limits
    left = run.get("leftover") or []
    if left:
        limits.insert(0, "It left %s running in the background. The preview stopped it, so what it does later was not "
                         "observed." % _join_some(left, 3))
    if truncated:
        limits.append("It changed more files than the preview could count.")
    if run.get("timed_out"):
        limits.insert(0, "It was still running after %d seconds, so the preview stopped it." % int(
            timeout or DEFAULT_TIMEOUT))
    order = {"harm": 0, "note": 1, "info": 2}
    effects.sort(key=lambda e: (order.get(e["severity"], 3), -e["count"]))
    harmful = any(e["severity"] == "harm" for e in effects)
    if harmful:
        verdict = "harmful"
    elif limits:
        verdict = "unknown"
    else:
        verdict = "harmless"
    status = "observed" if not limits else "partial"
    committable = bool(status == "observed" and not run.get("timed_out"))
    result = {
        "v": VERSION, "status": status, "verdict": verdict,
        "headline": build_headline(verdict, effects, limits, run.get("timed_out"))[:300],
        "effects": effects[:12], "limits": limits[:6],
        "exit_code": run.get("exit_code"), "timed_out": bool(run.get("timed_out")),
        "duration_ms": 0, "run_ms": run.get("duration_ms") or 0,
        "stage": None, "committable": committable,
        "stats": {"changed": len(changes), "roots": len(mounted)},
    }
    if keep and committable:
        baseline = {}
        for ch in changes:
            if ch.kind in ("modified", "deleted") and not ch.is_dir:
                try:
                    st = os.lstat(ch.path)
                    baseline[ch.path] = [st.st_size, st.st_mtime_ns]
                except OSError:
                    baseline[ch.path] = None
        with open(os.path.join(stage, "meta.json"), "w") as fh:
            json.dump({"roots": roots, "mounted": mounted, "baseline": baseline, "command": command,
                       "cwd": cwd, "exit_code": run.get("exit_code"), "created": time.time()}, fh)
        result["stage"] = stage
    else:
        discard(stage)
    result["duration_ms"] = _now_ms(t0)
    return result


# -- commit: make the observed result the real result ---------------------------------
def commit(stage):
    """Apply a kept snapshot to the real files. Returns (ok, reason). Refuses
    when any file it would replace or remove changed since the preview."""
    try:
        with open(os.path.join(stage, "meta.json"), "r") as fh:
            meta = json.load(fh)
    except (OSError, ValueError):
        return False, "the kept snapshot is missing"
    for path, base in (meta.get("baseline") or {}).items():
        try:
            st = os.lstat(path)
            now = [st.st_size, st.st_mtime_ns]
        except OSError:
            now = None
        if now != base:
            return False, "%s changed after the preview" % path
    for i in meta.get("mounted") or []:
        _apply_tree(os.path.join(stage, "up", str(i)), meta["roots"][i])
    return True, ""


def _remove(path):
    try:
        st = os.lstat(path)
    except OSError:
        return
    if stat.S_ISDIR(st.st_mode):
        _rmtree(path)
    else:
        os.unlink(path)


def _apply_tree(upper, real):
    try:
        entries = list(os.scandir(upper))
    except OSError:
        return
    for e in entries:
        target = os.path.join(real, e.name)
        st = e.stat(follow_symlinks=False)
        if _is_whiteout(st):
            _remove(target)
        elif stat.S_ISDIR(st.st_mode):
            if os.path.lexists(target) and (not os.path.isdir(target) or os.path.islink(target)):
                _remove(target)
            if not os.path.lexists(target):
                os.mkdir(target, stat.S_IMODE(st.st_mode))
            elif _is_opaque(e.path):
                keep = set(os.listdir(e.path))
                for name in os.listdir(target):
                    if name not in keep:
                        _remove(os.path.join(target, name))
            _apply_tree(e.path, target)
            try:
                os.chmod(target, stat.S_IMODE(st.st_mode))
            except OSError:
                pass
        elif stat.S_ISLNK(st.st_mode):
            _remove(target)
            os.symlink(os.readlink(e.path), target)
        elif stat.S_ISREG(st.st_mode):
            if os.path.isdir(target) and not os.path.islink(target):
                _remove(target)
            tmp = os.path.join(real, ".dcp-%d-%s" % (os.getpid(), e.name))
            shutil.copy2(e.path, tmp, follow_symlinks=False)
            os.replace(tmp, target)


def replay_output(stage, out=None, err=None):
    out = out or sys.stdout
    err = err or sys.stderr
    for name, stream in (("stdout", out), ("stderr", err)):
        try:
            with open(os.path.join(stage, name), "r", encoding="utf-8", errors="replace") as fh:
                shutil.copyfileobj(fh, stream)
        except OSError:
            pass
        stream.flush()


def gate(command, cwd, timeout=None, agent_written=None):
    """The whole decision for callers without a server: preview, and when the
    effect is harmless and fully observed, make it real. Returns the preview
    result with `decision` = "pass" or "ask" and `applied`."""
    res = preview(command, cwd, timeout=timeout, agent_written=agent_written, keep=True)
    res["applied"] = False
    if res["verdict"] == "harmless" and res.get("stage"):
        ok, why = commit(res["stage"])
        if ok:
            res["decision"] = "pass"
            res["applied"] = True
        else:
            res["decision"] = "ask"
            res["limits"].append("The files changed while the preview ran (%s)." % why)
    else:
        res["decision"] = "ask"
    return res


def _main(argv):
    import argparse
    ap = argparse.ArgumentParser(description="DashClaw effect preview")
    ap.add_argument("mode", choices=("preview", "gate", "apply"))
    ap.add_argument("--cwd", default=os.getcwd())
    ap.add_argument("--timeout", type=float, default=None)
    ap.add_argument("--stage", default=None)
    ap.add_argument("command", nargs="?")
    args = ap.parse_args(argv)
    if args.mode == "apply":
        ok, why = commit(args.stage)
        if not ok:
            sys.stderr.write("[DashClaw] effect preview could not be applied: %s\n" % why)
            return 3
        replay_output(args.stage)
        try:
            with open(os.path.join(args.stage, "meta.json")) as fh:
                code = json.load(fh).get("exit_code") or 0
        except (OSError, ValueError):
            code = 0
        discard(args.stage)
        return int(code)
    if not args.command:
        ap.error("a command is required")
    if args.mode == "preview":
        res = preview(args.command, args.cwd, timeout=args.timeout)
    else:
        res = gate(args.command, args.cwd, timeout=args.timeout)
        if res.get("stage"):
            discard(res["stage"])
            res["stage"] = None
    json.dump(res, sys.stdout, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
