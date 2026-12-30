#!/usr/bin/env python3
"""Repository digest collector for the repo pack generator.

Gathers FACTS about a repository on the developer's machine and prints them as
one JSON object (`RepoDigest`, app/lib/repo-pack/types.ts). The server works
out what production is from those facts; this file interprets nothing.

  git         default branch, current branch, branch names, remotes with
              credentials removed, recent tags
  tree        top-level tracked entries, tracked directories to depth 3, and
              what is on disk that git does not track (ignored or untracked)
  files       text of whitelisted config and script files, scrubbed and capped
  env_files   for every dotenv style file: the KEYS, and for each value only
              its SHAPE (url without credentials, a short plain value under a
              key that does not name a secret, or just a length)

What is kept out of the digest, each line held by hooks/tests/test_repo_digest.py:

  - a literal beside a name that says secret (`password`, `pw`, `token`, `-p`),
    in settings, code, commands, headers and addresses, and every literal on a
    line or in a table column of documentation that mentions a credential
  - every value of a Kubernetes Secret, the body of a PEM block, the login and
    password of an address
  - a token of 8 or more characters that reads as generated, wherever it stands.
    This is a rate, not a promise: of random tokens of letters and digits fewer
    than 1 in 50 pass at 8 characters and fewer than 1 in 500 from 16 on;
    passwords with punctuation in them pass more often, and so does a label of
    lower case letters in a host name
  - e-mail addresses, phone, card, IBAN and social security shaped numbers
  - files git ignores, as text (settings files among them are read the strict
    way, value by value), key files, and anything a link leads to outside the
    checkout

What can pass: a secret made of ordinary words that stands where nothing says
it is one, and one shorter than 8 characters in the same place.

Standard library only, no network, never raises on odd input. Everything is
capped: one `git ls-files` for the tracked list, one for what is untracked, and
no deep walk of node_modules or any other heavy directory.

Usage:
  python3 dashclaw_repo_digest.py --repo <path> [--pretty]

Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md
"""

import argparse
import collections
import hashlib
import itertools
import json
import math
import os
import re
import stat
import subprocess
import sys
import time

DIGEST_VERSION = 1

# Set by tests only. None: the first git on PATH that lies outside the project.
GIT_BIN = None

# ── caps ────────────────────────────────────────────────────────────────────

GIT_TIMEOUT_SECONDS = 8.0
MAX_TRACKED_PATHS = 300000       # tracked paths looked at; the count itself is exact
MAX_BRANCHES = 60
MAX_TAGS = 20
MAX_REMOTES = 20
MAX_NAME_CHARS = 200
MAX_TRACKED_TOP = 300
MAX_TRACKED_DIRS = 400
TRACKED_DIR_DEPTH = 3

MAX_UNTRACKED = 200
MAX_OTHERS_READ = 20000          # raw untracked entries taken from git
UNTRACKED_COUNT_CAP = 2000       # stop counting one directory after this many entries
HEAVY_COUNT_CAP = 400            # node_modules and friends: listed, barely looked at
HEAVY_WALK_DEPTH = 2
HEAVY_PER_DIR = 40               # entries read from any one directory inside a heavy one
UNTRACKED_WALK_BUDGET = 40000    # directory entries looked at across the whole run
UNTRACKED_SOFT_SECONDS = 1.2     # past this, remaining directories get a token look
ROOT_UNTRACKED_PER_PARENT = 120
UNTRACKED_PER_PARENT = 12
LOOSE_PATHS_PER_DIR = 1500
LOOSE_PATHS_TOTAL = 6000
LOOSE_PATH_DEPTH = 5

WALK_MAX_ENTRIES = 6000          # not a repository: bounded walk instead of git
WALK_MAX_DEPTH = 5

FILE_CAP_BYTES = 24 * 1024
FILE_READ_SLACK = 2048
TOTAL_FILES_BYTES = 640 * 1024    # as JSON; with the rest of the digest about 700 KB at most
README_RESERVE_BYTES = 48 * 1024  # scripts stop short of the total so the README still fits
MAX_REFERENCED_EXTRA = 12         # files read only because an included manifest names them
MAX_FILES = 400
FILES_SOFT_SECONDS = 6.0

MAX_ENV_FILES = 40
ENV_DEPTH = 3
ENV_READ_BYTES = 128 * 1024
MAX_ENV_VARS = 400
MAX_ENV_KEY_CHARS = 80
PLAIN_MAX_CHARS = 64
URL_PATH_MAX_CHARS = 256


# ── names ───────────────────────────────────────────────────────────────────

# Directories that are listed when present but never walked deeply. The server
# decides what is regenerable; this set only bounds the work done here.
HEAVY_DIR_NAMES = frozenset([
    "node_modules", "bower_components", "jspm_packages", ".pnpm-store", ".yarn",
    ".venv", "venv", "virtualenv", ".virtualenv", "__pycache__", ".mypy_cache",
    ".pytest_cache", ".ruff_cache", ".tox", ".nox", ".eggs", "site-packages",
    "target", ".next", ".nuxt", ".svelte-kit", ".output", ".turbo", ".parcel-cache",
    ".cache", ".vite", ".angular", "dist", "build", "out", "coverage", ".nyc_output",
    "htmlcov", ".gradle", ".m2", ".idea", ".terraform", ".terragrunt-cache",
    ".serverless", ".aws-sam", "cdk.out", ".vercel", ".netlify", ".wrangler",
    ".expo", "Pods", "DerivedData", ".dart_tool", ".pub-cache", "vendor", ".bundle",
    "obj", "tmp", "temp", ".tmp", "_build", "deps", ".stack-work", "elm-stuff",
    ".git", ".hg", ".svn", ".gitnexus", ".docusaurus", ".astro", ".vinxi",
    "storybook-static", ".pytype", ".ipynb_checkpoints", ".sass-cache", "logs",
])
_JUNK_FILE_NAMES = frozenset([".ds_store", "thumbs.db", "desktop.ini", ".coverage"])
_JUNK_FILE_EXTS = frozenset([
    ".pyc", ".pyo", ".o", ".obj", ".class", ".tmp", ".swp", ".swo", ".tsbuildinfo",
    ".log", ".pid", ".orig", ".rej", ".lock",
])
# A directory whose only tracked content is one of these is, for a delete,
# as good as untracked: git brings back the placeholder and nothing else.
_PLACEHOLDER_NAMES = frozenset([
    ".gitkeep", ".keep", ".gitignore", ".gitattributes", ".placeholder", ".empty",
    ".emptydir", ".npmignore",
])
# Path components under which a whitelisted name is somebody else's project.
_VENDORED = frozenset([
    "node_modules", "bower_components", "vendor", "third_party", "third-party",
    ".terraform", ".git", "__pycache__", "site-packages", ".venv", "venv", "Pods",
    "testdata", "fixtures", "__fixtures__", "__snapshots__", "__mocks__",
])
_LONG_LIVED_BRANCH = re.compile(
    r"^(?:main|master|trunk|develop|development|dev|staging|stage|stg|uat|qa|preprod|"
    r"prod|production|live|stable|deploy.*|release.*|hotfix.*|gh-pages|next|canary|beta)$",
    re.IGNORECASE,
)

_SCRIPT_DIRS = frozenset(["scripts", "bin", "script", "tools", "ops", "deploy", "hack", "ci", ".ci", "devops"])
_SCRIPT_EXTS = frozenset([".sh", ".bash", ".zsh", ".ps1", ".py", ".js", ".mjs", ".cjs", ".ts", ".rb"])
_ROOT_SCRIPT_EXTS = frozenset([".sh", ".bash", ".zsh", ".ps1"])
_K8S_DIRS = frozenset([
    "k8s", "kubernetes", "kube", "deploy", "deployment", "deployments", "manifests",
    "charts", "chart", "helm", "overlays", "base", "kustomize", "argocd", "gitops",
    "clusters", "environments", "envs",
])
_INVENTORY_DIRS = frozenset(["inventory", "inventories"])
_ENV_DIRS = frozenset(["env", "envs", ".env", ".envs", "environments", "dotenv", "env.d", ".env.d"])
_NOT_ENV_EXTS = frozenset([
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".py", ".rb", ".go", ".rs",
    ".md", ".yml", ".yaml", ".toml", ".enc", ".gpg", ".age", ".asc", ".php", ".java",
    ".cs", ".html", ".css", ".lock", ".tf", ".tfvars", ".hcl", ".xml", ".ps1",
])
_ENV_TEMPLATE_WORDS = ("example", "sample", "template", "dist", "defaults", "tpl")
_KEY_MATERIAL = re.compile(
    r"(?:^id_(?:rsa|dsa|ecdsa|ed25519)|\.pem$|\.key$|\.p12$|\.pfx$|\.jks$|\.keystore$|\.tfstate(?:\.backup)?$)",
    re.IGNORECASE,
)

# group -> (rank, max files). Lower rank is read first and is the last to be
# dropped when the total budget runs out; scripts and the README go last.
_GROUPS = {
    "deploy": (0, 80),
    "pkg": (1, 12),
    "task": (1, 30),
    "ci": (2, 40),
    "container": (3, 30),
    "kustomize": (4, 40),
    "k8s": (4, 60),
    "iac": (4, 60),
    "inventory": (4, 30),
    "alias": (4, 12),
    "data": (5, 12),
    "lang": (5, 40),
    "release": (5, 10),
    "config": (6, 30),
    "ignore": (6, 6),
    "envtpl": (6, 10),
    "dotnet": (7, 12),
    "dag": (7, 20),
    "probe": (6, 12),
    "script": (8, 70),
    "readme": (9, 1),
    "docs": (10, 30),
}

# Config groups where a git-ignored file, or one named for secrets, is scrubbed
# the strict way (every value judged as an env value would be).
_STRICT_GROUPS = frozenset(["deploy", "k8s", "kustomize", "iac", "inventory", "data", "config", "envtpl"])
# Groups with free text or code: a file here that git ignores is not sent.
_TRACKED_ONLY_GROUPS = frozenset(["docs", "readme", "script", "container", "ci", "lang", "alias", "dag"])
_MCP_FILES = frozenset([".mcp.json", "mcp.json"])

# Exact basenames (lower-cased) that are whitelisted wherever they sit.
_EXACT = {
    "package.json": "pkg",
    "pnpm-workspace.yaml": "task", "turbo.json": "task", "nx.json": "task", "lerna.json": "task",
    "makefile": "task", "gnumakefile": "task", "justfile": "task", ".justfile": "task",
    "app.json": "deploy", "vercel.json": "deploy", "now.json": "deploy", "netlify.toml": "deploy",
    "render.yaml": "deploy", "render.yml": "deploy", "railway.json": "deploy", "railway.toml": "deploy",
    "wrangler.toml": "deploy", "wrangler.json": "deploy", "wrangler.jsonc": "deploy",
    "samconfig.toml": "deploy", "template.yml": "deploy", "template.yaml": "deploy",
    "cdk.json": "deploy", "firebase.json": "deploy", ".firebaserc": "deploy",
    "eas.json": "deploy", "app.config.js": "deploy", "app.config.ts": "deploy",
    "skaffold.yaml": "deploy", "skaffold.yml": "deploy", "capfile": "deploy",
    "heroku.yml": "deploy", "app.yaml": "deploy", "amplify.yml": "deploy",
    "buildspec.yml": "deploy", "appspec.yml": "deploy", "apphosting.yaml": "deploy",
    "zappa_settings.json": "deploy", "dockerrun.aws.json": "deploy", "tiltfile": "deploy",
    "task-definition.json": "deploy", "taskdef.json": "deploy", "task-def.json": "deploy",
    ".gitlab-ci.yml": "ci", "bitbucket-pipelines.yml": "ci", ".travis.yml": "ci", ".drone.yml": "ci",
    "containerfile": "container",
    "kustomization.yaml": "kustomize", "kustomization.yml": "kustomize", "kustomization": "kustomize",
    "chart.yaml": "k8s", "helmfile.yaml": "k8s", "helmfile.yml": "k8s",
    "dbt_project.yml": "data", "profiles.yml": "data",
    "workflow_settings.yaml": "data", "dataform.json": "data", "magefile.go": "task",
    # which database a migration tool points at (beyond the listed set)
    "schema.prisma": "data", "prisma.config.ts": "data", "alembic.ini": "data", "database.json": "data",
    "drizzle.config.js": "data", "drizzle.config.ts": "data", "drizzle.config.mjs": "data",
    "knexfile.js": "data", "knexfile.ts": "data", "ormconfig.json": "data", "ormconfig.js": "data",
    "ormconfig.ts": "data", ".sequelizerc": "data", "flyway.conf": "data", "liquibase.properties": "data",
    "pyproject.toml": "lang", "setup.cfg": "lang", "tox.ini": "lang", "noxfile.py": "lang",
    "tasks.py": "lang", "fabfile.py": "lang", "manage.py": "lang", "composer.json": "lang",
    "rakefile": "lang", "mix.exs": "lang", "cargo.toml": "lang", "go.mod": "lang",
    "release-please-config.json": "release", ".goreleaser.yml": "release", ".goreleaser.yaml": "release",
    "directory.build.props": "dotnet",
    "deploy.php": "deploy", "envoy.blade.php": "deploy", "fastfile": "deploy", "appfile": "deploy",
    "dagster_cloud.yaml": "deploy", "dagster_cloud.yml": "deploy", ".mcp.json": "deploy", "mcp.json": "deploy",
    "ansible.cfg": "inventory", "vagrantfile": "container",
    "codemagic.yaml": "ci", "bitrise.yml": "ci", "appveyor.yml": "ci", ".appveyor.yml": "ci",
    "build.gradle": "lang", "build.gradle.kts": "lang", "settings.gradle": "lang", "settings.gradle.kts": "lang",
    "gradle.properties": "lang", "pom.xml": "lang", "pubspec.yaml": "lang", "gemfile": "lang",
    "agents.md": "docs", "claude.md": "docs", "contributing.md": "docs",
    ".gitignore": "ignore", ".dockerignore": "ignore",
    # which host an alias word stands for (`wp @site`, `ssh bellows`)
    "wp-cli.yml": "alias", "wp-cli.local.yml": "alias", "ssh_config": "alias",
}
# (parent directory, basename) pairs whitelisted only in that place.
_IN_PARENT = {
    ("supabase", "config.toml"): "deploy",
    (".circleci", "config.yml"): "ci",
    (".changeset", "config.json"): "release",
    ("config", "database.yml"): "data",
    ("config", "deploy.rb"): "deploy",
    (".ssh", "config"): "alias",
    ("ssh", "config"): "alias",
    ("properties", "launchsettings.json"): "config",
}
_NAME_PREFIXES = (
    "dockerfile", "docker-compose", "compose", "procfile", "jenkinsfile", "fly", "serverless",
    "azure-pipelines", "cloudbuild", "pulumi", ".releaserc", "release.config", "readme",
    "inventory", "hosts", "taskfile", "values", "deploy", ".env", "env.",
    "releasing", "release", "deployment", "operations", "runbook",
)
# Where a stack keeps per-environment settings that no tool name gives away
# (beyond the listed set; bounded like everything else).
_CONFIG_DIRS = frozenset([
    "config", "conf", "configs", "settings", "environments", "envs", "env", "infra", "ops", ".kamal",
    "deploy", "deployment", ".aws", "aws", "ecs",
])
_CONFIG_EXTS = frozenset([".yml", ".yaml", ".json", ".toml", ".ini", ".cfg", ".conf", ".properties", ".exs"])
_INTERESTING_EXTS = frozenset([
    ".yml", ".yaml", ".tf", ".tfvars", ".hcl", ".mk", ".toml", ".rake", ".csproj", ".sln",
    ".ini", ".dockerfile", ".env", ".json", ".cfg", ".conf", ".properties", ".exs",
    ".md", ".php", ".gemspec", ".go",
]) | _SCRIPT_EXTS
# CI systems that keep a folder of pipelines.
_CI_DIRS = frozenset([".circleci", ".semaphore", ".woodpecker", ".buildkite", "cloudbuild", ".azure-pipelines",
                      ".pipelines", "azure-pipelines", ".teamcity"])
# Docs that say where things run come first; there is room for the rest too.
_DOC_HINT = re.compile(
    r"deploy|releas|environ|server|infra|prod|operat|runbook|restor|backup|database|host|stag|migrat|on-?call|"
    r"architect|setup|getting|develop|access|account", re.IGNORECASE)
# A settings file at the root, named for a product nobody listed, is read when
# it has a block that maps names to places.
_TARGET_BLOCK = re.compile(
    r"^[ \t]*(?:\[{1,2}[\w.\-\"]{0,80}(?:connections?|targets?|environments?|envs?|profiles?|stages?|deployments?)\b|"
    r"[\"']?(?:connections?|targets?|environments?|envs?|profiles?|stages?|deployments?)[\"']?[ \t]*:)", re.I | re.M)
# An Ansible playbook at the root: a list whose items name `hosts:`.
_PLAY_LIST = re.compile(r"\A(?:[ \t]*(?:#[^\n]*|---[^\n]*)?\n)*- ")
_PLAY_HOSTS = re.compile(r"^(?:- |  ?[ \t]*)hosts[ \t]*:[ \t]*\S", re.MULTILINE)
_ANSIBLE_VAULT = "$ANSIBLE_VAULT;"
_PY_MODULE = re.compile(r"\bpython[0-9.]*[ \t]+(?:-[A-Za-z][ \t]+)*-m[ \t]+([A-Za-z_][\w.]*)")
_DOC_NAMES = re.compile(r"^(?:releasing|release|deploy|deployment|deploying|operations|runbook)[a-z_\-]*\.(?:md|rst|txt)$")
# A file an included manifest names (`node tools/push.js`, `-f ops/site.yml`)
# is read too, when it is one of these kinds.
# Code and config only: a data file a script loads (seed rows, a dump) can
# hold personal data and is never read on the strength of a mention.
_REFERENCED_EXTS = _SCRIPT_EXTS | frozenset([".yml", ".yaml", ".toml", ".php", ".pl"])
# Paths that say they hold key material. Never read because something names
# them; a whitelisted config file with such a name is scrubbed the strict way.
_SENSITIVE_PATH = re.compile(
    r"(?:^|/)(?:keys?|secrets?|credentials?|certs?|private|\.ssh|\.aws|\.gnupg)(?:/|$)|"
    r"secret|credential|private[_\-]?key|service[_\-]?account|keyfile|id_rsa|token|"
    r"\.(?:pem|key|p12|pfx|jks|keystore|enc|gpg|age)$|\.tfstate",
    re.IGNORECASE)
# Text that is itself a credential file, whatever it is called.
_CREDENTIAL_FILE = re.compile(
    r"\"private_key\"\s{0,20}:|\"type\"\s{0,20}:\s{0,20}\"service_account\"|-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[ \t]{0,20}\n[A-Za-z0-9+/=\s]{200}")
_PATH_TOKEN = re.compile(r"[A-Za-z0-9_@][A-Za-z0-9_.@\-]*(?:/[A-Za-z0-9_.@\-]+)*")
_SCRIPT_NAME_HINT = re.compile(
    r"deploy|release|publish|ship|prod|migrat|seed|reset|backup|restore|sync|rollback|rollout|"
    r"provision|infra|bootstrap|setup|clean|destroy|drop|purge|promote|push|db|launch|start",
    re.IGNORECASE,
)


# ── git ─────────────────────────────────────────────────────────────────────

# Nothing in a checkout may start a program or choose which one runs: its own
# git settings are not trusted to (a file system monitor, hooks, a bare
# repository hidden in a folder), and git itself is never taken from inside it.
_GIT_SAFE = ("-c", "core.quotepath=false", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
             "-c", "safe.bareRepository=explicit")
_GIT_ENV_KEEP = (
    "HOME", "XDG_CONFIG_HOME", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SYSTEMROOT", "SYSTEMDRIVE",
    "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "GIT_CEILING_DIRECTORIES",
    "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
)
_GIT_FOUND = {}


def _search_path():
    """The absolute entries of PATH."""
    entries = [e.strip().strip("\"") for e in os.environ.get("PATH", "").split(os.pathsep)]
    return [e for e in entries if e and os.path.isabs(e)]


def _git_env():
    """What git needs to find its files, and nothing else of this process: no
    DASHCLAW_ variable, no token, no GIT_DIR that points elsewhere."""
    env = dict((k, os.environ[k]) for k in _GIT_ENV_KEEP if k in os.environ)
    env["PATH"] = os.pathsep.join(_search_path())
    env["GIT_OPTIONAL_LOCKS"] = "0"     # read only: never take the index lock
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["LC_ALL"] = "C"
    return env


def _project_of(path):
    """The outermost folder around `path` that has a `.git`, or `path`."""
    here = os.path.realpath(path)
    found = here
    while True:
        if os.path.lexists(os.path.join(here, ".git")):
            found = here
        parent = os.path.dirname(here)
        if parent == here:
            return found
        here = parent


def _inside(path, folder):
    path, folder = os.path.normcase(path), os.path.normcase(folder)
    return path == folder or path.startswith(folder.rstrip(os.sep) + os.sep)


def _git_program(cwd):
    """The absolute path of git, taken from PATH entries outside the project,
    or None. (Windows would also look in the current folder.)"""
    if GIT_BIN:
        return GIT_BIN
    project = _project_of(cwd)
    memo = (project, os.environ.get("PATH", ""))
    if memo not in _GIT_FOUND:
        names = ("git.exe", "git.cmd") if os.name == "nt" else ("git",)
        _GIT_FOUND[memo] = None
        for entry in _search_path():
            for name in names:
                full = os.path.join(entry, name)
                if not os.path.isfile(full) or not os.access(full, os.X_OK):
                    continue
                if _GIT_FOUND[memo] is None and not (
                        _inside(entry, project) or _inside(os.path.realpath(entry), project) or _inside(os.path.realpath(full), project)):
                    _GIT_FOUND[memo] = full
    return _GIT_FOUND[memo]


def _git_argv(cwd, args):
    program = _git_program(cwd)
    if not program:
        raise OSError("no git outside the project")
    return [program] + list(_GIT_SAFE) + list(args)


def _git(cwd, args, timeout=GIT_TIMEOUT_SECONDS, data=None, ok_codes=(0,)):
    """stdout bytes of one git command, or None on any failure."""
    try:
        proc = subprocess.run(
            _git_argv(cwd, args), cwd=cwd, input=data,
            stdin=None if data is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=timeout, env=_git_env(),
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    if proc.returncode not in ok_codes:
        return None
    return proc.stdout


def _git_batch(cwd, commands, timeout=GIT_TIMEOUT_SECONDS):
    """Run several read-only git commands at once; {name: stdout bytes or None}.
    Started together because a git spawn is slow on some platforms and none of
    these depends on another."""
    deadline = time.monotonic() + timeout
    procs = {}
    for name, args in commands.items():
        try:
            procs[name] = subprocess.Popen(
                _git_argv(cwd, args), cwd=cwd, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=_git_env(),
            )
        except (OSError, ValueError, subprocess.SubprocessError):
            procs[name] = None
    out = {}
    for name, proc in procs.items():
        if proc is None:
            out[name] = None
            continue
        try:
            data, _ = proc.communicate(timeout=max(0.2, deadline - time.monotonic()))
            out[name] = data if proc.returncode == 0 else None
        except (subprocess.SubprocessError, OSError, ValueError):
            out[name] = None
            try:
                proc.kill()
                proc.communicate(timeout=1)
            except (subprocess.SubprocessError, OSError, ValueError):
                pass
    return out


def _text(raw):
    return raw.decode("utf-8", "replace") if raw else ""


def _split_z(raw):
    return [p for p in _text(raw).split("\0") if p]


_SCHEME_URL = re.compile(r"^([A-Za-z][A-Za-z0-9+.\-]{1,31})://(\S*)$")
_SCP_WITH_PASSWORD = re.compile(r"^[^@/\s:]+:\S*@(?=[A-Za-z0-9._\-]+:(?![\\/]))")
_SCP_URL = re.compile(r"^(?:([^@/\s:]+)@)?([A-Za-z0-9._\-]+|\[[0-9A-Fa-f:.]+\]):(?![\\/])(\S*)$")
_SAFE_LOGIN = re.compile(r"^[a-z_][a-z0-9_.\-]{0,31}$")
_SSH_SCHEMES = frozenset(["ssh", "git+ssh", "ssh+git", "rsync", "sftp"])


def clean_remote_url(url):
    """A remote URL with any credential removed.

    `https://user:token@host/x` becomes `https://host/x`. A login name survives
    only on ssh style remotes (`git@`, `dokku@`), where it is part of the
    address and not a credential, and only when it is a short ordinary name.
    Query and fragment are dropped. A local path is reduced to its last
    segment: another directory on this machine is nobody's business."""
    url = (url or "").strip()
    if not url:
        return ""
    m = _SCHEME_URL.match(url)
    if m:
        scheme, body = m.group(1).lower(), m.group(2)
        cut = _userinfo_end(body, scheme)
        info, rest = (body[:cut], body[cut + 1:]) if cut >= 0 else ("", body)
        rest = re.split(r"[?#;]", rest)[0]
        hostport, slash, path = rest.partition("/")
        if scheme == "file" or not hostport:
            return "file:" + _blank_ids(rest.rstrip("/").rpartition("/")[2] or "")
        login = ""
        if info and scheme in _SSH_SCHEMES:
            name = info.partition(":")[0]
            if _SAFE_LOGIN.match(name) and not _value_is_noise(name):
                login = name + "@"
        return _blank_ids("%s://%s%s%s" % (scheme, login, hostport, _remote_path(slash + path)))
    if re.match(r"^[A-Za-z]:[\\/]", url) or url.startswith(("/", ".", "~", "\\")):
        return "file:" + _blank_ids(re.split(r"[\\/]", url.rstrip("\\/"))[-1] or "")
    m = _SCP_URL.match(_SCP_WITH_PASSWORD.sub("", url))
    if m:
        name, host, path = m.group(1) or "", m.group(2), m.group(3)
        login = name + "@" if _SAFE_LOGIN.match(name) and not _value_is_noise(name) else ""
        return _blank_ids("%s%s:%s" % (login, host, _remote_path(path.partition("?")[0].partition("#")[0])))
    return "file:" + _blank_ids(re.split(r"[\\/]", url.rstrip("\\/"))[-1] or "")


def _blank_ids(text):
    """The net over one short name, provider ids excepted."""
    return _blank(text, _net_spans(text), "REDACTED")


def _remote_path(path):
    return "/".join("REDACTED" if len(p) > 64 or _has_token_shape(p) else p for p in path[:400].split("/"))


def _remote_names(remotes):
    """The owner and repository names of the remotes, which are sent anyway:
    the same names stay readable in files."""
    out = set()
    for remote in remotes:
        path = re.sub(r"^[a-z+]*://[^/]*|^[^/:]*:", "", remote["url"])
        out.update(p for p in re.sub(r"\.git$", "", path).split("/") if re.match(r"^[A-Za-z]+(?:[\-_.][A-Za-z]+)*$", p) and "REDACTED" not in p)
    return frozenset(p for p in out if len(p) >= 6)


_DIGIT_INSIDE = re.compile(r"(?<![A-Za-z])([A-Za-z]{2,40})[0-9]([a-z]{2,40})")


def _nameable(name):
    """True when a branch, tag or path can be sent: nothing in it reads as
    generated and it holds no address of a person."""
    if any(not (_is_word(m.group(1)) or _is_word(m.group(2))) and len(m.group(0)) > 4 for m in _DIGIT_INSIDE.finditer(name)):
        return False                      # Br4nchSecret
    return "@" not in name and not _value_is_noise(name) or not (_net_spans(name) or _EMAIL.search(name))


def _strip_remote(refname, remotes):
    """refs/remotes/origin/feat/x -> feat/x (longest matching remote name wins)."""
    rest = refname[len("refs/remotes/"):]
    for name in remotes:
        if rest.startswith(name + "/"):
            return rest[len(name) + 1:]
    return rest.partition("/")[2]


def _git_facts(out):
    """The `git` block from the outputs of the batch."""
    remotes = []
    init_default = None
    for record in _split_z(out.get("config")):
        key, _, value = record.partition("\n")
        low = key.lower()
        if low == "init.defaultbranch":
            init_default = value.strip() or None
        elif low.startswith("remote.") and low.endswith(".url"):
            name = key[len("remote."):-len(".url")]
            if name and _nameable(name) and all(r["name"] != name for r in remotes):
                remotes.append({"name": name[:MAX_NAME_CHARS], "url": clean_remote_url(value)[:1000]})
    remote_names = sorted((r["name"] for r in remotes), key=len, reverse=True)

    current = _text(out.get("head")).strip() or None
    if current and not _nameable(current):
        current = None

    default = None
    other_default = None
    local, tracking = [], []
    for line in _text(out.get("refs")).split("\n"):
        refname, _, symref = line.partition("\t")
        refname = refname.strip()
        if refname.startswith("refs/heads/"):
            local.append(refname[len("refs/heads/"):])
        elif refname.startswith("refs/remotes/"):
            short = _strip_remote(refname, remote_names)
            if short == "HEAD" or refname.endswith("/HEAD"):
                target = symref.strip()
                if target.startswith("refs/remotes/"):
                    name = _strip_remote(target, remote_names)
                    if refname == "refs/remotes/origin/HEAD":
                        default = name
                    elif other_default is None:
                        other_default = name
                continue
            if short:
                tracking.append(short)

    seen = set()
    names = []
    for name in local + tracking:
        if name and name not in seen and _nameable(name):
            seen.add(name)
            names.append(name)
    if default is None:
        default = other_default
    if default is not None and not _nameable(default):
        default = None
    if default is None:
        if init_default and init_default in seen:
            default = init_default
        else:
            for guess in ("main", "master", "trunk"):
                if guess in seen:
                    default = guess
                    break

    # Under the cap, keep what a pack needs most: the default branch, the
    # checked out one, long-lived names, then the most recently committed.
    ordered = []
    for name in [default, current] + [n for n in names if _LONG_LIVED_BRANCH.match(n)] + names:
        if name and name not in ordered:
            ordered.append(name)
            if len(ordered) >= MAX_BRANCHES:
                break

    tags = [t.strip() for t in _text(out.get("tags")).split("\n") if t.strip() and _nameable(t.strip())]
    return {
        "is_repo": True,
        "default_branch": default[:MAX_NAME_CHARS] if default else None,
        "current_branch": current[:MAX_NAME_CHARS] if current else None,
        "branches": [n[:MAX_NAME_CHARS] for n in ordered],
        "remotes": remotes[:MAX_REMOTES],
        "tags": [t[:MAX_NAME_CHARS] for t in tags[:MAX_TAGS]],
    }


# ── does a token read as a name ─────────────────────────────────────────────
#
# The net is not a list of secret shapes. A token is kept when it can be
# written down in clearly fewer bits as words, short numbers and pronounceable
# letters than as random characters; everything else of 8 or more characters
# is blanked. For a random token the chance of saving N bits is at most
# 2 to the power of -N, whatever its length or alphabet, so the thresholds
# below are leak rates (measured in hooks/tests/test_repo_digest.py).

REDACTED = "[REDACTED]"
SECRET_MIN = 8                   # shorter tokens are left to the position rules
_NEED_BITS = 1.0                 # letters mixed with digits or symbols
_NEED_BITS_LETTERS = -1.0        # letters only: rarer secret, commoner name
_NEED_BITS_SYMBOLS = 3.0         # with !#$%^&*?@ in it: also how code and patterns look
_MAX_RUN = 200                   # one unbroken run this long is never a name
_ALNUM_RUN = re.compile(r"[A-Za-z0-9]+")
_ATOM = re.compile(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[A-Z]|[0-9]+")
_HEX_ONLY = re.compile(r"^(?:[0-9a-f]+|[0-9A-F]+)$")
_DIGITS = re.compile(r"[0-9]+")
_HEX_STRETCH = re.compile(r"(?=[a-f]{0,11}[0-9])(?=[0-9]{0,11}[a-f])[0-9a-f]{12}")
_LETTERS_FIRST = re.compile(r"[A-Z]?[a-z]{4,24}(?=[a-z]{0,3}[0-9A-Z])|[A-Z]?[a-z]{4,}")
_YEAR = re.compile(r"^(?:19|20)[0-9]{2}$")
_DATE_NUMBER = re.compile(r"^(?:19|20)[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])?(?:[0-5][0-9]){0,2}$")
_ROUND_NUMBER = re.compile(r"^[0-9]{1,8}00000*$|^(?:2147483647|4294967295|4294967296|31536000|2147483648)$")
_LETTER_PIECE = 48               # letters priced in one go; longer runs are cut


class _Speller(object):
    """Prices a run of lower case letters: the cheapest way to write it as
    vocabulary words and spelled out stretches, in bits. The spelling model
    (which letter follows which two) is learned from the vocabulary itself."""

    def __init__(self, common, rest):
        self.words = dict((w, 1.5 + math.log(max(len(common), 2), 2)) for w in common)
        for word in rest:
            self.words.setdefault(word, 2.0 + math.log(max(len(rest), 2), 2))
        letters = "abcdefghijklmnopqrstuvwxyz"
        one = collections.Counter()
        two = collections.defaultdict(collections.Counter)
        three = collections.defaultdict(collections.Counter)
        for word in self.words:
            if len(word) < 3:
                continue
            padded = "^^" + word
            for i in range(2, len(padded)):
                one[padded[i]] += 1
                two[padded[i - 1]][padded[i]] += 1
                three[padded[i - 2:i]][padded[i]] += 1
        total = float(sum(one.values()) + 26)
        single = dict((c, (one[c] + 1) / total) for c in letters)
        pair = {}
        for first in "^" + letters:
            seen = two[first]
            count, kinds = sum(seen.values()), len(seen)
            for c in letters:
                pair[first + c] = (seen[c] + kinds * single[c]) / (count + kinds) if count else single[c]
        self.after = {}
        for a in "^" + letters:
            for b in "^" + letters:
                if a != "^" and b == "^":
                    continue
                seen = three.get(a + b)
                count, kinds = (sum(seen.values()), len(seen)) if seen else (0, 0)
                self.after[a + b] = dict(
                    (c, -math.log((seen[c] + kinds * pair[b + c]) / (count + kinds) if count else pair[b + c], 2))
                    for c in letters)
        self.memo = {}

    def bits(self, letters):
        got = self.memo.get(letters)
        if got is not None:
            return got
        if len(letters) > _LETTER_PIECE:
            return sum(self.bits(letters[i:i + _LETTER_PIECE]) for i in range(0, len(letters), _LETTER_PIECE))
        size = len(letters)
        best = [0.0] + [1e9] * size
        words, after = self.words, self.after
        for i in range(size):
            here = best[i]
            for j in range(i + 2, min(size, i + 16) + 1):
                price = words.get(letters[i:j])
                if price is not None and here + price < best[j]:
                    best[j] = here + price
            context = "^^"
            price = here + 4.1
            for j in range(i, size):
                c = letters[j]
                price += after[context][c]
                context = context[1] + c
                if price < best[j + 1]:
                    best[j + 1] = price
        if len(self.memo) < 100000:
            self.memo[letters] = best[size]
        return best[size]


_SPELLER = []


def _speller():
    if not _SPELLER:
        named = _STRONG_PARTS | _WEAK_PARTS | _LOGIN_PARTS | _PLAIN_KEYS | _ABOUT_PARTS | _ACTION_PARTS | _COMMAND_WORDS
        _SPELLER.append(_Speller(_COMMON_WORDS.split(), _OTHER_WORDS.split() + sorted(w for w in named if w.isalpha() and len(w) > 2)))
    return _SPELLER[0]


def _is_word(piece):
    """In the vocabulary: `orders`, `Prod`, `STAGING`."""
    return piece.lower() in _speller().words


def _atom_bits(atom):
    if atom.isdigit():
        return 10.0 if _YEAR.match(atom) else 4.0 + 3.32 * len(atom)
    low = atom.lower()
    return _speller().bits(low) + (0.4 if low == atom else 1.6)


def _saved_bits(token):
    """Bits saved by writing the token as words and numbers instead of as
    random characters of the smallest alphabet that holds it."""
    lower = upper = digit = other = 0
    for c in token:
        if c.isdigit():
            digit = 10
        elif "a" <= c <= "z":
            lower = 26
        elif "A" <= c <= "Z":
            upper = 26
        elif c in "-_+/.=~":
            other = max(other, 2)
        else:
            other = 32
    alphabet = lower + upper + digit
    if digit and alphabet == 36 and _HEX_ONLY.match("".join(_ALNUM_RUN.findall(token))):
        alphabet = 16
    cost = 0.0
    for atom in _ATOM.findall(token):
        cost += _atom_bits(atom)
    for c in token:
        if not c.isalnum():
            cost += 2.3 if c in "-_+/.=~" else 6.0
    return math.log(max(alphabet + other, 2), 2) * len(token) - cost


def _ordinary_number(digits):
    """A date, a timestamp, a round number: not a card, a code or an account."""
    return (len(digits) < SECRET_MIN or bool(_DATE_NUMBER.match(digits)) or bool(_ROUND_NUMBER.match(digits))
            or len(set(digits)) <= 2)


_RUN_MEMO = {}


def _run_is_random(run):
    """True when one unbroken run of 8 or more letters and digits reads as
    generated. `production`, `OrdersApi`, `ubuntu2204`, `Summer2024` and
    `20261229` read as names; `a1b2c3d4`, `x7Kp2mQ9` and `qhwjzkxv` do not."""
    if len(run) < SECRET_MIN:
        return False
    got = _RUN_MEMO.get(run)
    if got is None:
        got = _judge_run(run)
        if len(_RUN_MEMO) < 200000:
            _RUN_MEMO[run] = got
    return got


def _judge_run(run):
    if run.isdigit():
        return not _ordinary_number(run)
    if len(set(run)) <= 3:
        return False                      # xxxxxxxx, 0000000a, YYYYMMDD: a placeholder
    if len(run) > _MAX_RUN or any(len(d) >= SECRET_MIN and not _ordinary_number(d) for d in _DIGITS.findall(run)):
        return True
    need = _NEED_BITS_LETTERS if run.isalpha() else _NEED_BITS
    if _saved_bits(run) < need:
        return True
    if _HEX_STRETCH.search(run) or (len(run) >= 12 and len(_DIGITS.findall(run)) >= 3):
        return True                       # no name goes back to digits three times
    glued = _LETTERS_FIRST.match(run)
    if glued:                             # tokenx7kp2mq9vt4s
        for size in range(len(glued.group(0)), 3, -1):
            if _is_word(run[:size]):
                rest = run[size:]
                if len(rest) >= SECRET_MIN and not rest.isalpha() and _saved_bits(rest) < need:
                    return True
                break
    # A word glued to a token (`tokenX7Kp2mQ9vT4s`): judge what is left when
    # the vocabulary words at both ends are taken off.
    atoms = _ATOM.findall(run)
    first, last = 0, len(atoms)
    while first < last and len(atoms[first]) >= 4 and _is_word(atoms[first]):
        first += 1
    while last > first and len(atoms[last - 1]) >= 4 and _is_word(atoms[last - 1]):
        last -= 1
    core = "".join(atoms[first:last])
    if core == run or len(core) < SECRET_MIN:
        return False
    return not core.isdigit() and _saved_bits(core) < need


_UNIT = re.compile(r"[A-Za-z0-9+/_\-=.~]{8,}")
_PIECE = re.compile(r"[A-Za-z0-9]+")
_SOLID, _SMALL, _ODD, _BAD = range(4)
# v1beta1, the 20T09 of a timestamp, 1200x630, the 2vcpu of a machine size
_NUMBER_FORM = re.compile(r"^v?[0-9]{1,3}(?:alpha|beta|rc|preview)[0-9]{0,3}$|^[0-3][0-9]T[0-2][0-9]$|^[0-9]{2,4}x[0-9]{2,4}$|"
                          r"^[0-9]{1,4}(?:vcpus?|cpus?|[kmgt]b?)$|^e2e$")
_UUID_SEGMENT = re.compile(r"(?<![A-Za-z0-9\-_+])[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}(?![A-Za-z0-9\-_+])")
_REVISION_TAIL = re.compile(r"(?:[\^~][0-9]{0,2})+$")                                          # v1.18.3^ HEAD~2
_CHAR_CLASS = re.compile(r"(?:a-z|A-Z|0-9|a-f|A-F){2,4}")                                # [a-zA-Z0-9]
_ALNUM_ONLY = re.compile(r"[^A-Za-z0-9]+")
_JOINT = re.compile(r"[\-_/+]{1,4}\Z")          # what holds base64 text together


def _piece_kind(piece):
    """What one piece between two separators is: a word or number (SOLID), too
    short to say (SMALL), 4 to 7 characters of noise (ODD), or a token (BAD)."""
    size = len(piece)
    if size >= SECRET_MIN:
        return _BAD if _run_is_random(piece) and not _NUMBER_FORM.match(piece) else _SOLID
    if size <= 3 and (piece.isdigit() or not _is_word(piece)):
        return _SMALL
    if piece.isdigit() or _is_word(piece) or _NUMBER_FORM.match(piece):
        return _SOLID
    return _ODD if _saved_bits(piece) < (_NEED_BITS_LETTERS if piece.isalpha() else _NEED_BITS) else _SOLID


def _noise_in(unit, solid=None):
    """[(start, end)] of the parts of one unit that read as generated.

    A unit is a token with its separators: `orders-api-prod`, a path, base64
    text. Each stretch that only `-`, `_`, `/` and `+` hold together is judged
    twice: piece by piece, and as a whole when a piece looks odd, so no
    separator hides a token. What stands beside a token without being a word
    goes with it."""
    if "a-z" in unit or "0-9" in unit or "A-Z" in unit:
        unit = _CHAR_CLASS.sub(lambda m: "." * len(m.group(0)), unit)
    out = []
    if unit.count("-") >= 4 and len(unit) > 36:
        def lift(m):                      # a UUID between other parts of a path stands for itself
            if not (solid and solid(m.start(), m.end())) and _noise_in(m.group(0)):
                out.append(m.span())
            return "." * len(m.group(0))
        unit = _UUID_SEGMENT.sub(lift, unit)
    pieces = [(m.start(), m.end(), m.group(0)) for m in _PIECE.finditer(unit)]
    kinds = [_SOLID if solid and solid(s, e) else _piece_kind(p) for s, e, p in pieces]
    if max(kinds or [_SOLID]) == _SOLID:
        return out
    first = 0
    while first < len(pieces):
        last = first
        while last + 1 < len(pieces) and _JOINT.match(unit, pieces[last][1], pieces[last + 1][0]):
            last += 1
        out.extend(_noise_in_stretch(unit, pieces[first:last + 1], kinds[first:last + 1]))
        first = last + 1
    size = len(unit)
    grown = []
    for start, end in out:
        while end < size and unit[end] == "=":
            end += 1                      # base64 padding belongs to the token
        grown.append((start, end))
    return sorted(grown)


def _reads_as_noise(text):
    bare = _ALNUM_ONLY.sub("", text)
    return len(set(bare)) > 3 and _saved_bits(text) < (_NEED_BITS_LETTERS if bare.isalpha() else _NEED_BITS)


def _noise_in_stretch(unit, pieces, kinds):
    start, end = pieces[0][0], pieces[-1][1]
    whole = unit[start:end]
    odd, bad = kinds.count(_ODD), kinds.count(_BAD)
    classes = any(c.isupper() for c in whole) + any(c.islower() for c in whole) + any(c.isdigit() for c in whole)
    mixed = classes == 3
    signs = (start > 0 and unit[start - 1] in "-_/+") + (end < len(unit) and unit[end] in "-_/+")
    if (mixed or (classes > 1 and odd)) and end - start < SECRET_MIN <= end - start + signs and _reads_as_noise(whole):
        return [(start, end)]             # `+cumWd2j`: the eighth character is a sign
    if len(pieces) > 1 and end - start >= SECRET_MIN and (odd or bad or mixed or "+" in whole):
        one_case = (whole == whole.lower() or "_" in whole and whole == whole.upper()) and not any(c.isdigit() for c in whole)
        # nimble_csv, ATLAS_ENV: letters of one case, one rare word in a name.
        if (not one_case or odd + bad > 1) and _reads_as_noise(whole):
            return [(start, end)]
    if not (odd or bad):
        return []
    out = []
    index = 0
    while index < len(pieces):
        stop = index + 1
        if kinds[index] != _SOLID:
            while stop < len(pieces) and kinds[stop] != _SOLID:
                stop += 1
            group = kinds[index:stop]
            left, right = pieces[index][0], pieces[stop - 1][1]
            part = unit[left:right]
            letters = part == part.lower() and not any(c.isdigit() for c in part)
            if _BAD in group or (_ODD in group and right - left >= SECRET_MIN and (not letters or group.count(_ODD) > 1)
                                 and _reads_as_noise(part)):
                out.append((left, right))
        index = stop
    return out


_SYMBOL_UNIT = re.compile(r"[!#-&*-+\--:=?-Z^_a-z~]{8,80}")          # no quotes, brackets, commas
_UNIT_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_.\-]{0,60}[=:]+")
_PERCENT = re.compile(r"%(?:2[0-9A-Fa-f]|3[A-Fa-f]|40|5[BbDdFf])")                          # %2B in an address
_SCOPED_NAME = re.compile(r"^@[a-z0-9\-]{2,30}/(?=[a-z])")                                    # @types/node
_VERSION_LIKE = re.compile(r"^v?[0-9]{1,4}(?:\.[0-9]{1,6}){0,3}[.!:?]?$")
_UNIT_INSTANCE = re.compile(r"^[a-z]+(?:-[a-z]+)*@[a-z]{2,12}[0-9]{0,2}$")                   # wg-quick@wg0
_ACTION_TAG = re.compile(r"@v?[0-9]{1,3}(?:\.[0-9]{1,3}){0,2}$")                            # setup-beam@v1
_PASSWORD_SYMBOL = re.compile(r"[!#$%^&*?@~]")


def _symbol_noise(unit):
    """True for a password with symbols in it: `aB3$dE6^gH9.jK2!mN5p`. The
    symbols cut it into pieces no rule above looks at."""
    key = _UNIT_KEY.match(unit)
    if key and (key.group(0).rstrip("=:").isupper() or any(_is_word(p) for p in _PIECE.findall(key.group(0)))):
        unit = unit[key.end():]
    unit = unit.replace("**", "")         # bold text
    unit = _CHAR_CLASS.sub("-", _PERCENT.sub("-", _SCOPED_NAME.sub("", _ACTION_TAG.sub("", unit))))
    bare = unit.strip("*?")
    revision = _REVISION_TAIL.sub("", bare)
    if revision != bare and (_VERSION_LIKE.match(revision) or _is_plain_name(revision)):
        return False
    if _is_word(bare) or _VERSION_LIKE.match(bare) or _UNIT_INSTANCE.match(bare) or ("/" in bare and not _PASSWORD_SYMBOL.search(bare)):
        return False                      # v5.0.0*, docs/*.md?
    if len(unit) < SECRET_MIN or not _PASSWORD_SYMBOL.search(unit) or "REDACTED" in unit:
        return False
    if any(c.isdigit() for c in unit) + any(c.islower() for c in unit) + any(c.isupper() for c in unit) < 2:
        return False
    at = 0
    parts = []                            # what stands between ordinary words
    for m in _PIECE.finditer(unit):
        if len(m.group(0)) >= 4 and _is_word(m.group(0)):
            parts.append(unit[at:m.start()])
            at = m.end()
    parts.append(unit[at:])
    return any(len(p) >= SECRET_MIN and _PASSWORD_SYMBOL.search(p) and any(c.isalpha() for c in p)
               and _saved_bits(p.strip("-_/.")) < _NEED_BITS_SYMBOLS for p in parts)


def _value_is_noise(value):
    """True when any part of a short value reads as generated."""
    if any(_noise_in(m.group(0)) for m in _UNIT.finditer(value)):
        return True
    return any(_symbol_noise(m.group(0)) for m in _SYMBOL_UNIT.finditer(value))


# ── provider identifiers ────────────────────────────────────────────────────
#
# Hosting platforms name a project by a generated id: a Supabase project ref is
# twenty random letters and also its public host name. A rule has to carry that
# name and it opens nothing by itself. Each entry is one provider's exact shape
# in one place where only that id stands. There is no general "something id"
# entry: an app id or a service id of an unknown product can be its key.

_Q = r"[\"']?"
_FLAG = r"[ \t=]" + _Q
_UUID_TEXT = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_END = r"(?![A-Za-z0-9])"
_START = r"(?<![A-Za-z0-9])"

# A host label or a provider's own flag or prefix. The id is known from here on
# and is kept in other files too (a docs table that lists project refs).
_ID_ESTABLISHED = [
    # Supabase
    ("project-ref", re.compile(r"--project-ref" + _FLAG + r"([a-z]{20})" + _END)),
    ("supabase.", re.compile(_START + r"([a-z]{20})\.(?:functions\.|storage\.)?supabase\.(?:co|in|com)" + _END)),
    ("postgres.", re.compile(_START + r"postgres\.([a-z]{20})(?=[:@])")),
    ("api.supabase.com", re.compile(r"\bapi\.supabase\.com/v1/projects/([a-z]{20})" + _END)),
    # AWS
    ("--distribution-id", re.compile(r"--distribution-id" + _FLAG + r"(E[0-9A-Z]{12,13})" + _END)),
    (".cloudfront.net", re.compile(_START + r"(d[0-9a-z]{12,13})\.cloudfront\.net")),
    ("hosted", re.compile(r"(?:--hosted-zone-id" + _FLAG + r"|hostedzone/)(Z[0-9A-Z]{8,31})" + _END)),
    (".dkr.ecr.", re.compile(_START + r"([0-9]{12})\.dkr\.ecr\.")),
    ("arn:aws", re.compile(r"\barn:aws[a-z\-]{0,10}:[a-z0-9\-]{1,30}:[a-z0-9\-]{0,20}:([0-9]{12})(?=[:/])")),
    ("amazonaws.com", re.compile(
        r"\.((?:cluster-(?:ro-|custom-)?)?[a-z0-9]{12})\.[a-z]{2}(?:-[a-z]{2,9}){1,2}-[0-9]\."
        r"(?:rds|docdb|neptune|redshift)\.amazonaws\.com")),
    (".execute-api.", re.compile(_START + r"([a-z0-9]{10})\.execute-api\.")),
    (".elb.", re.compile(_START + r"(?:[a-z0-9]{1,32}-){1,8}([0-9]{8,10})\.[a-z0-9\-]{9,16}\.elb\.amazonaws\.com")),
    ("-", re.compile(_START + r"((?:i|vpc|subnet|sg|ami|rtb|igw|nat|eni|vol|snap|fs|fsmt|tgw|acl|vpce|eipalloc|lt|pl)-"
                     r"(?:[0-9a-f]{17}|[0-9a-f]{8}))" + _END)),
    # Google Cloud: Cloud Run hosts, Composer buckets, project numbers in a resource path
    (".run.app", re.compile(r"-([a-z0-9]{10})-[a-z]{2}\.a\.run\.app")),
    (".run.app", re.compile(r"-([0-9]{11,13})\.[a-z0-9\-]{8,24}\.run\.app")),
    ("-bucket", re.compile(_START + r"[a-z]{2,12}-[a-z]{4,12}[0-9]{1,2}-[a-z0-9]{1,30}(?:-[a-z0-9]{1,30}){0,3}-([0-9a-f]{8})-bucket"
                           + _END)),
    ("projects/", re.compile(r"\bprojects/([0-9]{10,13})/")),
    # Azure
    ("subscriptions/", re.compile(r"/subscriptions/(" + _UUID_TEXT + ")" + _END)),
    ("--subscription", re.compile(r"--subscription" + _FLAG + "(" + _UUID_TEXT + ")" + _END)),
    (".azurewebsites.net", re.compile(r"-([a-z0-9]{16})\.[a-z0-9]{4,24}-[0-9]{2}\.azurewebsites\.net")),
    # Neon, Render, Vercel, Heroku, DigitalOcean, Railway
    ("-", re.compile(_START + r"((?:ep|br)-[a-z]{2,12}-[a-z]{2,12}-[a-z0-9]{5,8})" + _END)),
    ("-", re.compile(_START + r"((?:srv|crn|dpg|red)-[a-z0-9]{20}(?:-a)?)" + _END)),
    ("_", re.compile(_START + r"(prj_[A-Za-z0-9]{24,32}|team_[A-Za-z0-9]{24}|dpl_[A-Za-z0-9]{26,32})" + _END)),
    (".herokuapp.com", re.compile(r"-([0-9a-f]{12})\.herokuapp\.com")),
    ("-do-user-", re.compile(r"-do-user-([0-9]{5,9})-[0-9]{1,3}\.")),
    ("railway", re.compile(r"\brailway\b[^\n]{0,80}?[ \t]--(?:project|service|environment)" + _FLAG + "(" + _UUID_TEXT + ")" + _END)),
    ("u.expo.dev/", re.compile(r"\bu\.expo\.dev/(" + _UUID_TEXT + ")" + _END)),
    # Managed databases that put a generated label in the host name
    (".tsdb.cloud.timescale.com", re.compile(_START + r"([a-z0-9]{10}\.[a-z0-9]{10})\.tsdb\.cloud\.timescale\.com")),
    (".clickhouse.cloud", re.compile(_START + r"([a-z0-9]{10})\.[a-z0-9\-]{5,20}\.(?:aws|gcp|azure)\.clickhouse\.cloud")),
    (".found.io", re.compile(_START + r"([0-9a-f]{32})\.[a-z0-9.\-]{5,40}\.found\.io")),
    # Cloudflare
    (".r2.cloudflarestorage.com", re.compile(_START + r"([0-9a-f]{32})\.r2\.cloudflarestorage\.com")),
]

# Under the provider's own key. Kept in that place only.
_KEYED = r"[\"']?[ \t]{0,40}(?:=>|:=|\?=|[:=])[ \t]{0,40}[\"']?"
_ID_KEYED = [
    ("project_ref", re.compile(r"project_ref" + _KEYED + r"([a-z]{20})" + _END, re.IGNORECASE)),
    ("supabase", re.compile(r"supabase_project_(?:ref|id)" + _KEYED + r"([a-z]{20})" + _END, re.IGNORECASE)),
    ("distribution", re.compile(r"distribution[_\-]?id" + _KEYED + r"(E[0-9A-Z]{12,13})" + _END, re.IGNORECASE)),
    ("zone", re.compile(r"zone[_\-]?id" + _KEYED + r"(Z[0-9A-Z]{8,31})" + _END, re.IGNORECASE)),
    ("account", re.compile(r"(?:account|account[_\-]?id|account[_\-]?ids|accounts|owners)" + _KEYED + r"(?:\[[ \t]{0,8}[\"']?)?([0-9]{12})" + _END,
                           re.IGNORECASE)),
    ("--account", re.compile(r"--account(?:-id)?" + _FLAG + r"([0-9]{12})" + _END)),
    ("project", re.compile(r"project[_\-]?id" + _KEYED + r"([a-z]{3,12}-[a-z]{3,12}-[0-9]{8})" + _END, re.IGNORECASE)),
    ("--project-id", re.compile(r"--project-id" + _FLAG + r"([a-z]{3,12}-[a-z]{3,12}-[0-9]{8})" + _END)),
    ("atlas", re.compile(r"atlas_(?:project|org|group)_id" + _KEYED + r"([0-9a-f]{24})" + _END, re.IGNORECASE)),
]
# Cloudflare ids are 32 hex characters, which is also what many API keys are:
# read as ids only under Cloudflare's own variable names, or in a file that is
# plainly a Worker's settings.
_ID_CLOUDFLARE_VAR = re.compile(
    r"(?:cloudflare|cf)_(?:account|zone|kv_namespace|namespace)_id" + _KEYED + r"([0-9a-f]{32})" + _END, re.IGNORECASE)
_ID_WORKER_KEY = re.compile(r"(?<![A-Za-z0-9_\-])(?:account_id|zone_id|id|preview_id)" + _KEYED + r"([0-9a-f]{32})" + _END)
_WORKER_FILE = re.compile(r"\bcompatibility_date\b|\bkv_namespaces\b|\bworkers_dev\b")
_ID_SUPABASE_FILE = re.compile(r"^project_id[ \t]{0,40}=[ \t]{0,40}\"([a-z]{20})\"", re.MULTILINE)
_SUPABASE_FILE = re.compile(r"^\[(?:api|db|studio|auth)(?:\.[a-z_.]{1,40})?\]", re.MULTILINE)
_UUID_ANY = re.compile(_START + _UUID_TEXT + _END)
_UUID_KEY = re.compile(r"([A-Za-z][A-Za-z0-9_.\-]{0,60}?)[\"']?[ \t]{0,20}(?:=>|:=|\?=|[:=])?[ \t]{0,20}[\"']?$")
_UUID_NAME = re.compile(r"(?:^|[_\-.a-z])(?:id|ids|uuid|ref|tenant|subscription|environment|project|service|site|zone)$", re.IGNORECASE)


def _keyed_spans(text, low, whole):
    """Ids under a provider's own configuration key. `whole` is the file the
    text is from: some keys count only in that provider's file."""
    spans = []
    for marker, pattern in _ID_KEYED:
        if marker in low:
            spans.extend(m.span(1) for m in pattern.finditer(text) if not _hard_lead(text, m.start()))
    if "cloudflare" in low or "cf_" in low:
        spans.extend(m.span(1) for m in _ID_CLOUDFLARE_VAR.finditer(text))
    if _WORKER_FILE.search(whole):
        spans.extend(m.span(1) for m in _ID_WORKER_KEY.finditer(text))
    if "project_id" in text and _SUPABASE_FILE.search(whole):
        spans.extend(m.span(1) for m in _ID_SUPABASE_FILE.finditer(text))
    return spans


def _id_spans(text, known=()):
    """Where a provider's identifier stands: sorted [(start, end)]."""
    spans = []
    for marker, pattern in _ID_ESTABLISHED:
        if marker in text:
            spans.extend(m.span(1) for m in pattern.finditer(text))
    low = text.lower()
    spans.extend(_keyed_spans(text, low, text))
    for m in _UUID_ANY.finditer(text):
        lead = _UUID_KEY.search(text, max(0, m.start() - 80), m.start())
        if lead and _UUID_NAME.search(lead.group(1)) and _secret_level(lead.group(1)) == _NOT_SECRET:
            spans.append(m.span())
    for value in known:
        if len(value) < 6 or value not in text:
            continue
        at = text.find(value)
        while at >= 0:
            stop = at + len(value)
            if (at == 0 or not text[at - 1].isalnum()) and (stop == len(text) or not text[stop].isalnum()):
                spans.append((at, stop))
            at = text.find(value, stop)
    spans.extend(_account_spans(text))
    if "neon" in low:
        spans.extend(m.span(1) for m in _NEON_PROJECT.finditer(text))
    if "snowflake" in low or "warehouse" in low:
        spans.extend(m.span(1) for m in _SNOWFLAKE.finditer(text))
    for marker, pattern in _NAME_PLACES:
        if marker in text:
            spans.extend(m.span(1) for m in pattern.finditer(text))
    spans.sort()
    return spans


_ECR_VARIABLE = re.compile(r"\$\{?([A-Za-z_][A-Za-z0-9_]{0,60})\}?\.dkr\.ecr\.")
# An AWS account number is how production is called in many repositories:
# twelve digits on a line that says account, profile, role, AWS, ARN or ECR,
# or in a table, list or map such a line opens.
_TWELVE = re.compile(r"(?<![0-9A-Za-z.\-+])[0-9]{12}(?![0-9A-Za-z\-])")
_ACCOUNT_TALK = re.compile(r"account|(?<![A-Za-z])aws(?![a-z])|(?<![a-z])profiles?(?![a-z])|(?<![a-z])roles?(?![a-z])|(?<![A-Za-z])(?:iam|arn|ecr|sso)(?![a-z])", re.IGNORECASE)
_LISTED = re.compile(r"^[ \t]*(?:\||[-*+][ \t]|[0-9]{1,2}[.)][ \t]|[\"']?[\w.\-]+[\"']?[ \t]*(?:=>|[:=])|[\"'\[{]?[0-9]{12})")
_ACCOUNT_LOOK_BACK = 3000
_NEON_PROJECT = re.compile(_START + r"([a-z]{3,12}-[a-z]{3,12}-[0-9]{8})" + _END)
_SNOWFLAKE = re.compile(r"(?:account|snowflake_account)" + _KEYED + r"([a-z]{2,3}[0-9]{5}(?:\.[a-z0-9\-]{2,20}){0,2})" + _END, re.IGNORECASE)


def _account_spans(text):
    """Where an AWS account number stands. Once one place names it as an
    account, the same digits are that name in the whole text."""
    numbers = {}
    named = set()
    for m in _TWELVE.finditer(text):
        number = m.group(0)
        numbers.setdefault(number, []).append(m.span())
        if number not in named and len(numbers[number]) <= 20 and _names_account(text, m.start()):
            named.add(number)
    return [span for number in named for span in numbers[number]]


def _names_account(text, pos):
    floor = max(0, pos - _ACCOUNT_LOOK_BACK)
    start = text.rfind("\n", floor, pos) + 1
    line = text[max(start, pos - 400):min(_line_end(text, pos), pos + 400)]
    if _ACCOUNT_TALK.search(line):
        return True
    if not start or not _LISTED.match(line):
        return False
    blank = False
    for above in reversed(text[floor:start - 1].split("\n")[-40:]):
        if not above.strip():
            if blank:
                return False
            blank = True
            continue
        if _ACCOUNT_TALK.search(above[:400]):
            return True
        if not _LISTED.match(above):
            return False                  # the line that opens the list says something else
    return False

# Places where only a published name stands: the owner of a repository or an
# action, a package beside its version. Letters only, so a key does not pass.
# Also the number of a CI run and the name a cluster gives a pod.
_POD_TAIL = r"-[bcdf-hj-np-tv-z2456789]{8,10}-[bcdf-hj-np-tv-z2456789]{5}"
_NAME_PLACES = [
    ("gh run", re.compile(r"\bgh run (?:watch|view|rerun|cancel|download|delete)[ \t]+([0-9]{8,12})" + _END)),
    ("kubectl", re.compile(r"\bkubectl\b[^\n;&|]{0,200}?[ \t](?:pods?[ /]|logs[ \t]|exec[ \t]|port-forward[ \t])(?:-[a-z]{1,2}[ \t]+|--[a-z]+[ \t]+){0,3}"
                           r"(?:pod/)?([a-z][a-z0-9]{0,20}(?:-[a-z0-9]{1,20}){0,5}" + _POD_TAIL + ")" + _END)),
    ("crash-", re.compile(r"/(crash-[0-9a-f]{40})" + _END)),              # what a fuzzer calls its input
    ("bitbucket.org", re.compile(r"\bbitbucket\.org[/:]([A-Za-z][a-z]*(?:-[a-z]+)*)(?=/)")),
    ("gitlab.com", re.compile(r"\bgitlab\.com[/:]([A-Za-z][a-z]*(?:-[a-z]+)*)(?=/)")),
    ("github", re.compile(r"\bgithub(?:usercontent)?\.com[/:]([A-Za-z][a-z]*(?:-[a-z]+)*(?:/[A-Za-z][a-z]*(?:[\-_][a-z]+)*)?)(?![A-Za-z0-9_\-])")),
    ("ghcr.io/", re.compile(r"\bghcr\.io/([a-z]+(?:-[a-z]+)*)(?=/)")),
    ("io.github.", re.compile(r"\bio\.github\.([a-z]+(?:-[a-z]+)*)(?=[/.])")),
    ("uses:", re.compile(r"\buses:[ \t]*[\"']?([A-Za-z][a-z]*(?:-[a-z]+)*/[A-Za-z][a-z]*(?:[\-_][a-z]+)*)(?=[@/])")),
    ("\":", re.compile(r"\"(@?[a-z]+(?:[\-./][a-z]+)*)\"[ \t]{0,4}:[ \t]{0,4}\"(?:[\^~>=<v ]{0,3}[0-9]{1,4}(?:\.[0-9x]{1,6}){0,2}[\w.\-]{0,20}|\*|latest|workspace:[\w.*^~]{0,12})\"")),
]


def _hard_lead(text, start):
    """True when the key an id pattern matched inside says secret
    (`SECRET_PROJECT_ID`)."""
    lead = re.search(r"[A-Za-z0-9_\-]{0,40}$", text[max(0, start - 40):start]).group(0)
    return bool(_HARD_WORD.search(lead))


_HARD_WORD = re.compile(r"secret|token|password|private|credential", re.IGNORECASE)


def public_ids(text):
    """Provider ids that a host label, a provider's flag, its own prefix or its
    own configuration key establishes in `text`. The same value stays readable
    in every other file of the repository."""
    found = set()
    whole = text
    # An id worth keeping is one the net would blank: only those lines matter.
    lines = []
    last = -1
    for start, unit, _ in _noisy_units(text):
        begin = text.rfind("\n", 0, start) + 1
        if begin != last:
            last = begin
            lines.append(text[begin:_line_end(text, start + len(unit))])
    for m in _ECR_VARIABLE.finditer(text) if ".dkr.ecr." in text else ():
        # `$ACCOUNT.dkr.ecr...`: the host label is a variable set nearby.
        found.update(re.findall(r"\b" + m.group(1) + r"[\"']?[ \t]{0,20}[:=][ \t]{0,20}[\"']?([0-9]{12})(?![0-9A-Za-z])", text))
    text = "\n".join(lines)
    for marker, pattern in _ID_ESTABLISHED:
        if marker in text:
            found.update(m.group(1) for m in pattern.finditer(text))
    found.update(text[start:end] for start, end in _keyed_spans(text, text.lower(), whole))
    found.update(whole[start:end] for start, end in _account_spans(whole))
    return found


def _is_provider_id(key, value):
    """True when `KEY=value` is one of the forms above and nothing else."""
    if key == "project_id" and re.match(r"^[a-z]{20}$", value):
        return True                       # a Supabase ref, as its own tools name it
    if key.lower() in ("account", "snowflake_account") and re.match(r"^[a-z]{2,3}[0-9]{5}\.[a-z]{2,9}(?:-[a-z0-9]{1,9}){1,3}$", value):
        return True                       # a Snowflake account with its region
    text = key + "=" + value
    at = len(key) + 1
    return any(start <= at and end >= len(text) for start, end in _id_spans(text))


# ── which names say secret ──────────────────────────────────────────────────

# STRONG: whatever literal is paired with it is blanked, however ordinary.
# WEAK: blanked unless the literal reads as a plain name without digits.
# ABOUT: says something about a secret (its name, its file, its length); only
# a literal that is no plain name is blanked. LOGIN: may hold `user:value`.
_NOT_SECRET, _ABOUT, _LOGIN, _WEAK, _STRONG = range(5)

_STRONG_PARTS = frozenset("""
    password passwords passwd passwds passphrase passphrases passcode passcodes passwort pwd pwds pw pws pswd psw pass
    secret secrets token tokens credential credentials cred creds psk pin pins otp totp community phrase mnemonic
    apikey apikeys apitoken authtoken authkey accesskey secretkey privatekey masterkey signingkey encryptionkey
    licensekey licencekey deploykey sshkey userpass requirepass masterauth bearer salt pepper hmac nonce
    storepass keypass connectionstring connstring connstr
""".split())
_STRONG_ENDINGS = ("password", "passwd", "passphrase", "passcode", "secret", "token", "apikey", "credentials", "pwd", "psk",
                   "pass", "pw")
_NOT_ENDINGS = frozenset(["bypass", "compass", "trespass", "encompass", "surpass", "overpass", "underpass", "webpack"])
_WEAK_PARTS = frozenset("""
    auth authorization authentication signature signing encryption encrypt cookie cookies session sessions seed
    license licence cert certificate webhook dsn jwt master private kms sig
""".split())
_LOGIN_PARTS = frozenset(["login", "logins", "basicauth", "userinfo", "admin", "htpasswd", "auths", "users", "accounts", "admins"])
# Beside one of these, a value with digits and capitals is that login's
# password: `"root": "Wonder1and"`.
_LOGIN_NAMES = frozenset(["admin", "administrator", "root", "user", "username", "login", "sa", "superuser", "postgres", "sysadmin", "operator"])
# `<word>_key`: which words make it an ordinary key.
_PLAIN_KEYS = frozenset("""
    parameter option attribute primary foreign sort partition hash range cache object routing group natural unique index translation row column map
    dict config json yaml label selector topic message idempotency lookup restore public host tag metric event lock
    composite cluster clustering order field name the a an each any every first last next object prop property state
    s3 bucket redis dedupe dedup surrogate business join search setting settings registry env variable var param
    arrow enter escape tab shift ctrl hot short i18n locale turbo nx github artifact save dependency dependencies
""".split())
# Last words that turn a secret's name into a statement about it.
_ABOUT_PARTS = frozenset("""
    name names file files filename path paths dir directory folder url uri uris endpoint env var variable header headers
    field fields param parameter prefix suffix length len size ttl expiry expires expiration timeout lifetime type types
    algorithm alg version versions enabled disabled required optional count limit arn ref refs regex pattern format
    policy policies rotation scope scopes manager store stores provider providers issuer audience id ids kind class
    method strategy source hasher hashers bucket host region app stage database namespace project engine backend mount role usage budget
    model reset request response service server client handler helper util utils tool tools command script job task test
    tests check validator length reminder screen page form input label placeholder description comment note help hint
    through thru book port driver style parser reader writer exchange endpoint refresh rate map template key_ref
    max min days hours minutes seconds window interval attempts retries strength rules rule reuse history example
""".split())
# First words of a command or a predicate, not of a stored value.
_ACTION_PARTS = frozenset("""
    get fetch read load find check verify validate reset rotate revoke delete remove list print show forgot has is
    needs requires generate detect scan lint mask redact hide ask prompt describe count compare encode decode parse
""".split())
_ENV_PARTS = frozenset("""
    prod production live staging stage stg dev development test qa uat local default old new current next previous base
    value val plain plaintext text raw string str main primary secondary admin root user db database app api hash hashed
    sha256 bcrypt md5 encrypted enc b64 base64 data dev ci
""".split())
_KEY_PART = re.compile(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[A-Z]|[0-9]+")
_LEVEL_MEMO = {}
_SECRET_STEM = re.compile(
    r"pass|pwd|pswd|psw|secret|token|cred|psk|pin|otp|community|phrase|mnemonic|key|bearer|salt|pepper|hmac|nonce|pw|"
    r"auth|sign|encr|cookie|session|seed|licen|cert|hook|dsn|jwt|master|private|kms|login|userinfo|admin|conn|users|accounts", re.IGNORECASE)


def _secret_level(word):
    """What a key, flag or variable name says about the value beside it."""
    got = _LEVEL_MEMO.get(word)
    if got is None:
        got = _judge_word(word) if len(word) <= 80 and _SECRET_STEM.search(word) else _NOT_SECRET
        if len(_LEVEL_MEMO) < 100000:
            _LEVEL_MEMO[word] = got
    return got


_KEY_LIKE = re.compile(r"key|token|secret|credential")


def _part_is_strong(part, before):
    if part in _STRONG_PARTS:
        return True
    if part.endswith(_STRONG_ENDINGS) and part not in _NOT_ENDINGS and len(part) > 3:
        return True
    return part in ("key", "keys") and before is not None and before not in _PLAIN_KEYS and not before.isdigit()


def _judge_word(word):
    parts = [p.lower() for p in _KEY_PART.findall(word)]
    while parts and parts[-1].isdigit():
        parts.pop()                       # password2, token_3
    if not parts:
        return _NOT_SECRET
    strong = [i for i, part in enumerate(parts) if _part_is_strong(part, parts[i - 1] if i else None)]
    # `pass`, `pin`, `phrase` and `community` are ordinary words unless the
    # name ends in them: pass-through, pin-versions, community.general.ufw.
    strong = [i for i in strong if parts[i] not in ("pass", "pin", "pins", "phrase", "community", "nonce", "pw")
              or all(p in _ENV_PARTS for p in parts[i + 1:])]
    if strong:
        if parts[0] in _ACTION_PARTS and len(parts) > 1:
            return _ABOUT
        rest = parts[strong[-1] + 1:]
        if rest in (["id"], ["ids"]) and not _KEY_LIKE.search(parts[strong[-1]]):
            return _STRONG                # DB_PWD_ID names no provider's id
        if not rest or all(p in _ENV_PARTS for p in rest):
            return _STRONG
        return _ABOUT if rest[-1] in _ABOUT_PARTS or rest[-1][:-1] in _ABOUT_PARTS or not _HARD_WORD.search(word) else _STRONG
    if "key" in parts and parts[-1] in _ABOUT_PARTS and _PLAIN_KEYS.isdisjoint(parts[:-1]):
        return _ABOUT
    if parts[-1] in _LOGIN_PARTS:
        return _LOGIN
    if parts[-1] in _WEAK_PARTS or (len(parts) > 1 and parts[-2] in _WEAK_PARTS and parts[-1] in _ENV_PARTS):
        return _WEAK if parts[0] not in _ACTION_PARTS else _ABOUT
    return _NOT_SECRET


def _ends_in_secret(word):
    """The last thing the name says is the secret itself: `DB_PASSWORD`,
    `set_password`, `TOKEN_PROD`, not `hold-secret-writes`."""
    parts = [p.lower() for p in _KEY_PART.findall(word)]
    while parts and (parts[-1].isdigit() or parts[-1] in _ENV_PARTS):
        parts.pop()
    return bool(parts) and _part_is_strong(parts[-1], parts[-2] if len(parts) > 1 else None)


# ── what a literal is ───────────────────────────────────────────────────────

# A value that is a name or an expression and holds no literal.
_REFERENCE = re.compile(r"""^(?:
        \$\{\{[^{}\n]*\}\}                       # ${{ secrets.X }}
      | \{\{[^\n]*\}\}                           # {{ .Values.x }}
      | \$\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)?   # $(command), also cut short
      | \$\{[A-Za-z_]\w*:?[-=]\$\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*(?:\)\}?)?   # ${NAME:-$(command)}
      | `[^`\n]*\$?[^`\n]*`(?=$)                 # `command`
      | \$\{!?[A-Za-z_][\w.\[\]@*\-]*\}          # ${NAME} ${config.apiKey}
      | \$\{[A-Za-z_]\w*:?[?+][^{}\n]*\}         # ${NAME:?message}
      | \$\{(?:env|self|opt|ssm|cf|s3|file|sls|aws|param|vault|secretsmanager)(?:\([^()\n]*\))?:[^{}\n]*\}   # ${env:NAME}
      | \$\{[A-Za-z_]\w*:?-\$\{?[A-Za-z_]\w*\}?\} # ${NAME:-$OTHER}
      | \$[A-Z_][A-Z0-9_]* | \$[a-z_][A-Za-z_]*     # $NAME $name, not $ecret1
      | \$env:[A-Za-z_]\w*
      | \$[0-9@*\#?]
      | %[A-Za-z_]\w*%
      | %\([A-Za-z_]\w*\)s | %[sdv] | \{[A-Za-z_][\w.]*\} | \{\}
      | <%[^\n]*%> | \#\{[^{}\n]*\}
      | <[A-Za-z][^<>\n]*>                       # <your-token>: a placeholder
      | \[[A-Za-z][A-Za-z _\-]*\]
    )$""", re.VERBOSE)
_REFERENCE_PART = re.compile(
    r"\$\{\{[^{}\n]*\}\}|\{\{[^{}\n]*\}\}|\$\([^()\n]*\)|\$\{!?[A-Za-z_][\w.\[\]@*\-]*\}|\$\{[A-Za-z_]\w*:?[?+][^{}\n]*\}|"
    r"\$[A-Za-z_]\w*|%\([A-Za-z_]\w*\)s|#\{[^{}\n]*\}|<%[^%\n]*%>|\{[A-Za-z_][\w.]*\}")
_NO_VALUE = frozenset("""
    none null nil undefined true false yes no on off read write admin-read inherit required optional string str number int
    integer bool boolean any object bytes float array list dict text varchar uuid never always default auto void unknown
    self this type function async await new return lambda const let var
""".split())
_VERSION_RANGE = re.compile(r"^[\^~<>=v ]*[0-9]+(?:\.[0-9x*]+){1,3}(?:[\-+][0-9A-Za-z.\-]{1,30})?$|^(?:workspace|npm|file|link):|^\*$|^latest$")
_CODE_EXPRESSION = re.compile(r"""^(?:
        !?[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[[^\[\]\n]{0,60}\])+   # config.apiKey, os.environ["X"]
      | !?[A-Za-z_$][\w$.:]*[!?]?\(.*                                          # a call
      | (?:await|new|function|lambda|require|typeof|async)\b.*
      | ![A-Z][A-Za-z:]*(?:\s.*)?                                          # !Ref !Sub !GetAtt
      | &?[\w.]*\{.*
    )$""", re.VERBOSE)
# `correct.horse.battery` is written like `config.api.key`: a dotted row of
# plain words is code only when it starts the way settings do, or says secret.
_DOTTED_WORDS = re.compile(r"^[a-z]+(?:\.[a-z]+)+$")
_CODE_ROOTS = frozenset("""
    config conf cfg settings env process var vars local locals data module self this os sys app args argv options opts ctx context
    secrets each request req event params props state session user client db inputs input steps needs job matrix github runner
    values item result response res rails application system import meta ansible hostvars lookup output outputs
""".split())


def _is_code(value):
    if not _CODE_EXPRESSION.match(value):
        return False
    return not _DOTTED_WORDS.match(value) or value.partition(".")[0] in _CODE_ROOTS or _secret_level(value) >= _WEAK


_PATH_VALUE = re.compile(r"^(?:[A-Za-z][A-Za-z0-9+.\-]{1,31}://|(?:~|\.{1,2})?/[\w.\-]+/|\.{0,2}/?(?:[\w\-]+/)*[\w\-]+\."
                         r"(?:json|pem|key|crt|cer|p12|pfx|jks|keystore|ya?ml|txt|conf|ini|toml|sh|js|mjs|ts|py|rb|sql|enc|gpg|env)$)")
_PLAIN_PIECES = re.compile(r"[^A-Za-z0-9]+")
_CONSTANT_NAME = re.compile(r"^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$")
_COMMAND_WORDS = frozenset("""
    node npm npx pnpm yarn bun bunx deno tsx ts-node python python3 pip poetry uv ruby bundle rake
    rails php composer go cargo make sh bash zsh pwsh powershell docker docker-compose kubectl helm
    terraform tofu aws gcloud gsutil bq az fly flyctl heroku vercel netlify wrangler serverless sls firebase supabase
    git echo cd rm cp mv mkdir cat curl wget env cross-env dotenv export set sudo exec eslint prettier
    tsc vitest jest next vite webpack rollup turbo nx lerna prisma drizzle-kit knex sequelize typeorm
    dbt psql mysql mongosh redis-cli ssh scp rsync cap kamal ansible ansible-playbook pulumi cdk sam
    eas expo gh just task time test sleep open start concurrently run-s run-p npm-run-all rimraf shx
    wait-on dotnet mvn gradle ./gradlew mix iex cargo-make invoke fab tox nox pytest railway render doctl gitlab glab
    skaffold argocd istioctl kustomize kubeseal sops vault op doppler infisical chamber gem twine hatch flit
    systemctl service journalctl launchctl brew apt apt-get yum dnf apk choco winget nomad consul packer vagrant
    pg_dump pg_restore mysqldump mongodump mongorestore sqlite3 clickhouse-client snowsql artisan ./artisan wp drush
""".split())


def _is_reference(value):
    """True when a value is a name or an expression, not a literal: `$TOKEN`,
    `${{ secrets.X }}`, `{{ .Values.x }}`, `<your-token>`, `true`."""
    value = value.strip()
    return not value or value.lower() in _NO_VALUE or bool(_REFERENCE.match(value)) or bool(_VERSION_RANGE.match(value))


# What a tool is pointed at, never what it signs in with: a flag, a file or a
# folder, a host. Every part has to read as a name.
_FLAG_WORD = re.compile(r"^--?[a-z][a-z\-]{0,40}(?:=[a-z]{1,20})?$|^-[A-Za-z]$|^--[a-z][a-z\-]{0,40}$")
_ROOTED_PATH = re.compile(r"^(?:~|\.{1,2})?/[\w.\-@*]+(?:/[\w.\-@*]+)*/?$|^~/?$|^\.[a-z][\w\-]*(?:/[\w.\-@*]+)+/?$")
_FILE_NAME = re.compile(r"^(?:[\w.\-@]+/)*[\w.\-@]+\.(?:json|pem|key|crt|cer|pub|p12|pfx|jks|keystore|ya?ml|txt|conf|cfg|ini|toml|sh|ps1|bat|js|mjs|cjs|ts|tsx|"
                        r"jsx|py|rb|go|rs|php|java|kt|cs|sql|csv|enc|gpg|age|env|md|tf|tfvars|lock|log|html|xml|gradle|properties|tgz|zip|gz|dump)$")
_TOP_LABELS = (r"com|net|org|io|dev|app|co|cloud|ai|sh|me|tv|gg|eu|uk|de|fr|nl|be|es|it|pt|pl|se|no|dk|fi|ch|at|ie|us|ca|au|nz|jp|kr|in|br|mx|za|"
               r"info|biz|gov|edu|mil|int|tech|site|online|store|page|run|local|localhost|internal|intranet|lan|corp|home|test|example|invalid|arpa|cluster|svc")
_PLAIN_HOST = re.compile(r"^(?:\*\.)?(?:[A-Za-z0-9_](?:[A-Za-z0-9_\-]*[A-Za-z0-9_])?\.)+(?:" + _TOP_LABELS + r")(?::[0-9]{1,5})?(?:/[\w.\-/]*)?$|"
                         r"^[0-9]{1,3}(?:\.[0-9]{1,3}){3}(?::[0-9]{1,5}|/[0-9]{1,2})?$|^localhost(?::[0-9]{1,5})?$")


def _is_place(value):
    """`--all`, `~/.bashrc`, `config/deploy.yml`, `db.acme.example:5432`."""
    if _FLAG_WORD.match(value):
        return True
    if not (_ROOTED_PATH.match(value) or _FILE_NAME.match(value) or _PLAIN_HOST.match(value)):
        return False
    if re.match(r"^[0-9.:/]+$", value):
        return True
    return all(len(p) < 4 or _is_plain_name(p) for p in re.split(r"[/.:~@*]", value) if p)


def _looks_like_command(text):
    words = text.strip().split(None, 2)
    if len(words) < 2:
        return False
    first = words[0].rstrip(":")
    return (first.lower() in _COMMAND_WORDS or first.startswith(("./", "../")) or bool(re.match(r"^[\w./\-]+\.(?:sh|ps1|py|rb|js|mjs|ts|bat|cmd)$", first))
            or " && " in text or " || " in text or " | " in text)


def _is_plain_name(value, digits=True):
    """`orders-prod-tls`, `prod/db/password`, `auth_v2`: words, short numbers
    and versions. `NamePw29`, `Hunter22x` and `ABCD-1234-EFGH` are not."""
    if not value or len(value) > 120 or re.search(r"[^A-Za-z0-9_\-./:@*]", value) or _value_is_noise(value):
        return False
    letters = False
    for piece in _PLAIN_PIECES.split(value):
        if not piece:
            continue
        if piece.isalpha():
            if piece.isupper() and len(piece) >= 4 and not _is_word(piece) and any(c.isdigit() for c in value):
                return False              # ABCD-1234-EFGH
            letters = True
        elif piece.isdigit():
            if not digits or len(piece) > 4:
                return False
        elif len(piece) > 3 or not digits:
            return False
    return letters


def _names_a_secret(value):
    """A list item or value that is itself the NAME of a secret or a variable:
    `DB_PASSWORD`, `RAILS_MASTER_KEY`, `db_password`."""
    if _CONSTANT_NAME.match(value):
        return not _value_is_noise(value) and sum(1 for p in value.split("_") if p.isalpha() and len(p) > 1) > 1
    return (_secret_level(value) in (_STRONG, _ABOUT) and bool(re.match(r"^[a-z]+(?:[_\-/.][a-z]+)+$", value)))


def _partly_literal(value):
    """True when a value mixes references with a literal remainder:
    `$(cat x)Suffix9`. `Bearer ${TOKEN}` and `${USER}:${PASS}` do not."""
    rest = _REFERENCE_PART.sub(" ", value)
    if rest == value:
        return True
    return any(len(p) >= 3 and not _is_plain_name(p, digits=False) for p in re.split(r"[\s:@/,;=&?|]+", rest) if p)


def _literal_is_secret(level, value, quoted, key=""):
    """Whether a literal that stands beside a name of this level is blanked."""
    value = value.strip()
    if not value or REDACTED in value or value in ("REDACTED", "-", "\\", "*"):
        return False
    if _is_reference(value) or not any(c.isalnum() for c in value):
        return False
    if not _partly_literal(value):
        return False
    if _PATH_VALUE.match(value) or _names_a_secret_constant(value) or _DOTTED_CODE.match(value):
        return False
    if _is_place(value):
        return False
    if key.lower() == "postgres" and re.match(r"^[0-9]{1,2}(?![0-9A-Za-z])", value):
        return False                      # an image and its tag
    if key == "secretKey" and re.match(r"^[a-z]+(?:[_\-][a-z]+)+$", value) and _is_plain_name(value):
        return False                      # an ExternalSecret names its entries this way
    if key.lower() in _LOGIN_NAMES and re.search(r"[0-9]", value) and re.search(r"[A-Za-z]", value) and (
            re.search(r"[A-Z]", value) or not _reads_as_name(value)) and not _HOST_LITERAL.match(value) and not re.search(r"\s", value):
        return True
    if re.search(r"(?:^|[_\-.a-z])(?:auth|login|userinfo|credentials?)$", key, re.IGNORECASE) and re.match(r"^[^\s:/$]{1,64}:[^\s/$][^\s]*$", value) \
            and not _HOST_PORT.match(value):
        return True                       # auth: "admin:hunter"
    if level == _LOGIN:
        return bool(re.match(r"^[^\s:/$]+[:/][^\s/$][^\s]*$", value)) and not re.match(r"^[^:]+:[0-9]{1,5}$", value)
    if not quoted and (_is_code(value) or re.match(r"^/[\^(\[\\].*/[a-z]*$", value)):
        return False
    if level == _ABOUT:
        if re.search(r"\s", value):
            return False
        return not (_is_plain_name(value) or re.match(r"^[0-9.,]+[a-z]{0,7}$", value))
    if re.search(r"\s", value) and _looks_like_command(value):
        return False
    if level == _WEAK:
        scheme = re.match(r"^(?:Basic|Bearer|Token|Digest|ApiKey)[ \t]+(\S+)$", value, re.IGNORECASE)
        if scheme:
            return not _is_reference(scheme.group(1)) and _partly_literal(scheme.group(1))
        if re.match(r"^[0-9.]{1,6}[a-z]{0,2}$", value) or _LICENCE_NAME.match(value) or _COMMAND_SIGNATURE.match(value):
            return False
        if re.search(r"\s", value):
            return any(not _is_plain_name(p.strip(".,;:()"), digits=False) for p in value.split() if len(p) > 3)
        return not _is_plain_name(value, digits=False)
    # STRONG from here on
    if key.lower() == "pass" and not quoted and re.match(r"^[0-9]{1,2}$", value):
        return False                      # for (let pass = 0; ...)
    if re.match(r"^[0-9]+$", value) and re.search(r"tokens|^max|^min", key, re.IGNORECASE):
        return False                      # max_tokens: 4096
    if not quoted and re.match(r"^[a-z_$][A-Za-z_$]*$", value) and _secret_level(value) >= _WEAK and key and value != key \
            and re.search(r"[a-z][A-Z]|_", value):
        return False                      # token: authToken, password=db_password
    return True


_HOST_PORT = re.compile(r"^(?:localhost|[a-z0-9\-]+(?:\.[a-z0-9\-]+)+):[0-9]{1,5}$")
_DOTTED_CODE = re.compile(r"^[a-z_]+(?:\.[a-z_]+)+\.[A-Z][A-Za-z0-9]+$")          # django.contrib.auth.hashers.X
_LICENCE_NAME = re.compile(
    r"^[( ]*(?:MIT|ISC|Unlicense|UNLICENSED|WTFPL|Zlib|0BSD|(?:Apache|BSD|A?GPL|LGPL|MPL|CC|CC0|EPL|BSL|Artistic|EUPL)[ \-]?[\w.\- ]{0,30}|"
    r"[Pp]roprietary|SEE LICENSE IN [\w.\-]+)(?:[) ]+(?:OR|AND|WITH)[( ]+[\w.\- ]{2,40})*[) ]*$")
_COMMAND_SIGNATURE = re.compile(r"^[a-z][a-z\-]*(?::[a-z][a-z\-]*)+(?:\s*(?:\{[^{}\n]*\}|#.*)?)*\s*$")   # Laravel: `orders:sync {--force}`


def _names_a_secret_constant(value):
    if not _CONSTANT_NAME.match(value) or not _names_a_secret(value):
        return False
    pieces = value.lower().split("_")
    if _SECRET_STEM.search(value):
        return True
    return not re.search(r"[0-9]", value) and (pieces[-1] in _ABOUT_PARTS or pieces[-1] in _NAMING_KEY)


# ── the literal beside a secret's name ──────────────────────────────────────

_STRING_OPEN = re.compile(r"(?:[bBrRuUfF]{1,2}|\$|@|[~]r)?(\\{0,3})(\"\"\"|'''|[\"'`])")
_STRING_BODY = {
    "\"": re.compile(r"(?:[^\"\\\n]|\\.)*\""),
    "'": re.compile(r"(?:[^'\\\n]|\\.)*'"),
    "`": re.compile(r"(?:[^`\\\n]|\\.)*`"),
}
_MULTILINE_MAX = 6000
_HEREDOC = re.compile(r"<<[\-~]?[ \t]{0,4}\\?([\"']?)([A-Za-z_][A-Za-z0-9_]{0,40})\1")
_BLOCK_SCALAR = re.compile(r"[|>][+\-0-9]{0,2}[ \t]*(?:#[^\n]*)?(?=\n)")
_STRING_JOIN = re.compile(r"[ \t]*(?:\\?\n[ \t]*|[+.][ \t]*(?:\n[ \t]*)?)?(?=[\"'])")


def _string_at(text, pos):
    """(content start, content end, position after) of a quoted literal that
    opens at pos, or None. Understands escaped quotes (a JSON string inside a
    shell word), triple quotes and a value that runs over several lines."""
    m = _STRING_OPEN.match(text, pos)
    if not m:
        return None
    escape, quote = m.group(1), m.group(2)
    start = m.end()
    if len(quote) == 3 or escape:
        closer = escape + quote
        end = text.find(closer, start, start + _MULTILINE_MAX)
        if end < 0 or (escape and "\n" in text[start:end]):
            end = text.find("\n", start)
            end = len(text) if end < 0 else end
            return start, end, end
        return start, end, end + len(closer)
    body = _STRING_BODY[quote].match(text, start)
    if body:
        return start, body.end() - 1, body.end()
    # Not closed on this line: a value over several lines, or a stray quote.
    line_end = text.find("\n", start)
    line_end = len(text) if line_end < 0 else line_end
    end = text.find(quote, line_end, start + _MULTILINE_MAX)
    if end > 0 and (end + 1 >= len(text) or text[end + 1] in "\n\r;,)} \t"):
        return start, end, end + 1
    return start, line_end, line_end


def _indent_of(text, pos):
    line = text.rfind("\n", 0, pos) + 1
    at = line
    while at < pos and text[at] in " \t":
        at += 1
    return at - line


def _lead_of(text, start):
    """What stands before `start` on its line; a mark that matches nothing
    when the line is too long to be written by hand."""
    line = text.rfind("\n", max(0, start - 400), start)
    if line < 0 and start > 400:
        return "\0"
    return text[line + 1:start]


def _line_end(text, pos):
    end = text.find("\n", pos)
    return len(text) if end < 0 else end


def _deeper_block(text, pos, indent):
    """(start, end) of the lines after pos that are indented deeper than
    `indent` (blank lines included), or None."""
    start = _line_end(text, pos) + 1
    at = start
    last = None
    while at < len(text):
        end = _line_end(text, at)
        line = text[at:end]
        bare = line.strip()
        if bare:
            if len(line) - len(line.lstrip(" \t")) <= indent:
                break
            last = end
        at = end + 1
    if last is None:
        return None
    while start < last and text[start] in " \t\n":
        start += 1
    return start, last


def _heredoc_body(text, opener):
    """(start, end) of the body of a heredoc opened at a _HEREDOC match."""
    start = _line_end(text, opener.end()) + 1
    word = opener.group(2)
    at = start
    while at < len(text):
        end = _line_end(text, at)
        if text[at:end].strip().rstrip(";)") == word:
            break
        at = end + 1
    return (start, min(max(at - 1, start), len(text))) if start < len(text) else None


# Keys inside a secret's own block that describe it and hold no value.
_DESCRIBING_KEYS = frozenset("""
    name names key keys type kind description desc ref from file path mount target source sensitive required optional generator
    external env environment variable label namespace provider engine length nullable valuefrom secretkeyref secretname format title
    policy algorithm version versions region id arn enabled created uid gid mode plan status sub store storename backend manager project projectid
    vault driver service functionname in scheme bearerformat serviceaccount serviceaccountname issuer audience host hostname port url endpoint username user role
""".split())
_NAME_CALL = re.compile(r"(?:^|[._])(?:from_name|from_secret_name|lookup|get_secret|secret_name|ref|fromSecretName\w*|from_?env|get_?env|require_?env)$", re.IGNORECASE)
_FLOW_TOKEN = re.compile(r"[\"'`]|[\[\]{}(),]|[^\s\"'`\[\]{}(),]+")
_FLOW_KEY = re.compile(r"(?<![ \t])[ \t]*(?:=>|[:=](?!=))")


def _container_literals(text, pos):
    """Literals of a bracketed value opened at pos: [(start, end, quoted, key)]
    and the position after it. Keys of an inner map are not literals."""
    out = []
    depth = 0
    key = called = ""
    # Brackets opened inside brackets are walked again: bounded for a text
    # that is nothing else.
    limit = min(len(text), pos + (_MULTILINE_MAX if _WALKED[0] < _WALK_MAX else 200))
    at = pos
    while at < limit:
        m = _FLOW_TOKEN.search(text, at, limit)
        if not m:
            break
        token = m.group(0)
        at = m.end()
        if token in "[{(":
            depth += 1
            if token == "(" and called and _NAME_CALL.search(called) and depth > 1:
                close = text.find(")", at, min(limit, at + 300))
                if close > 0:             # Secret.from_name("grader-aws") names one
                    at = close
            called = ""
            continue
        called = token
        if token in "]})":
            depth -= 1
            if depth <= 0:
                break
            key = ""
            continue
        if token == ",":
            key = ""
            continue
        if token in "\"'`":
            got = _string_at(text, m.start())
            if not got:
                continue
            start, end, at = got
            if _FLOW_KEY.match(text, at):
                key = text[start:end]
                continue
            out.append((start, end, True, key))
            continue
        if token in (":", "=", "=>") or token.startswith(("#", "//")):
            if token.startswith(("#", "//")):
                at = _line_end(text, m.start())
            continue
        if token.endswith(":") or _FLOW_KEY.match(text, at):
            key = token.rstrip(":").strip("\"'")
            continue
        start = m.start()
        glued = re.match(r"([\w.\-]+)[:=](?=.)", token)     # {password:x} [KEY=x]
        if glued and "://" not in token:
            key = glued.group(1)
            start += glued.end()
        out.append((start, m.end(), False, key))
    _WALKED[0] += at - pos
    return out, at


_WALKED = [0]                             # characters walked for the text at hand
_WALK_MAX = 1000000


_LINK = re.compile(
    r"(\\{0,3}[\"'`])?[ \t]{0,4}([\])]{0,2})[ \t]*"
    r"(=>|:=|\?\?=|\|\|=|\?=|\+=|!==?|===?|=~|=|<<<|:-|:\?|:\+|:|,|\|\||\?\?|>|\(|or(?=[ \t][\"'])|-(?=[^\s\-]))?[ \t]*")
_SAYS = re.compile(r"[ \t]{1,8}(?:[A-Za-z\-]{1,14}[ \t]{1,4}){0,5}?(?:is|are|was)(?:[ \t]{1,4}(?:set[ \t]{1,4}to|just|now|always))?[ \t]{0,4}:?[ \t]{1,8}|"
                   r"[ \t]{1,8}(?:[A-Za-z\-]{1,14}[ \t]{1,4}){0,4}[A-Za-z\-]{1,14}[ \t]{0,4}[:=][ \t]{1,8}")
_BARE = re.compile(r"[^\s\"'`<>]+")
_NEXT_PAIR = re.compile(r"[,;&][A-Za-z_][\w.\-]{0,60}[:=]|&&|\|\||;$|\|")
_LINE_LEAD = re.compile(r"^[\s\-#/*;>+.@]*(?:(?:export|set|setx|local|declare(?:[ \t]+-\w)?|readonly|let|const|var|val|static|"
                        r"private|final|String|ENV|ARG|define|-)[ \t]+)*[\"'\[]?$")
_VALUE_WORDS = r"(?:value|default|default_?value|val|parameter_?value|secret_?string|plaintext|content|initial_?value|string_?value|data)"
_VALUE_KEY = re.compile(r"(?:^|(?<=[\s{,<(\"']))" + _VALUE_WORDS + r"[\"']?[ \t]*(=>|[:=>])[ \t]*", re.IGNORECASE | re.MULTILINE)
_NAME_LEAD = re.compile(
    r"(?:^|[\s{,(<\"'\-])(?:name|key|variable|parameter_?key|parameter_?name|param|id|env|entry|field|output)[\"'>]{0,2}[ \t]*"
    r"(?:=>|[:=])?[ \t]*\\?[\"']?(?:[\w.\-/]{1,60}[./])?$", re.IGNORECASE)
_NEXT_NAME = re.compile(r"(?:^|[\s{,<\"'\-])(?:name|key|variable|parameter_?key)[\"'>]?[ \t]*(?:=>|[:=>])", re.IGNORECASE)
_NEIGHBOUR_CHARS = 500
_AUTH_CALL = re.compile(
    r"^(?:.*[._\-])?(?:(?:with_?|set_?|http)?basic_?auth|create_?super_?user|create_?user|connect|mysqli?_connect|mysqli|pdo|"
    r"authenticate|log_?in|sign_?in|make_?password|hash_?password|pscredential|username_?password\w*|bcrypt|"
    r"git_?credentials?)$", re.IGNORECASE)
_HASH_MAKE = re.compile(r"\b(?:Hash::make|Password::(?:make|hash)|password_hash|withBasicAuth|bcrypt)$")
_HOST_LITERAL = re.compile(r"^(?:[a-z][a-z0-9+.\-]*://.*|localhost|[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+(?::[0-9]+)?|:memory:)$")


def _spans_of_value(text, start, end, level, quoted, key):
    """The part of one literal to blank: nothing, all of it, or only the
    fallback inside `${NAME:-fallback}`."""
    value = text[start:end]
    fallback = re.match(r"^\s*\$\{[A-Za-z_][\w.\-]*(?::[-=]|[-=]|:(?![?+]))([^{}\n]*)\}\s*$", value)
    if fallback and not _is_reference(value):
        if fallback.group(1) and _literal_is_secret(level, fallback.group(1), True, key):
            return [(start + fallback.start(1), start + fallback.end(1))]
        return []
    if _literal_is_secret(level, value, quoted, key):
        lead = len(value) - len(value.lstrip())
        return [(start + lead, start + len(value.rstrip()))]
    return []


def _trimmed(value):
    """The value without the punctuation that follows it: `x,` `x);` but not
    `${NAME}`."""
    while value:
        last = value[-1]
        if last in ",;" or (last in ")}]" and value.count(last) > value.count("({["[")}]".index(last)])):
            value = value[:-1]
        else:
            break
    return value


def _value_spans(text, pos, level, key, sep=":", line_value=False, typed=False):
    """Spans to blank for the value that starts at pos."""
    size = len(text)
    if pos >= size:
        return []
    c = text[pos]
    if c == "#" and text[pos - 1:pos] in tuple(" \t"):
        return []                         # KEY=   # a comment
    if c == "\n":
        return _next_line_spans(text, pos, level, key)
    got = _string_at(text, pos)
    if got:
        spans = []
        first = True
        while got:
            start, end, after = got
            if first or level >= _WEAK:
                spans.extend(_spans_of_value(text, start, end, level, True, key))
            first = False
            join = _STRING_JOIN.match(text, after)
            # `"abc" "def"`, `"abc" + "def"`: one value in several pieces.
            got = _string_at(text, join.end()) if join and spans and sep not in (",", " ") else None
        return spans
    if c in "[{(":
        if level == _ABOUT:
            return []                     # SECRET_PATTERNS = [...]
        literals, _ = _container_literals(text, pos)
        judged = max(level, _STRONG) if level == _WEAK and c in "([" else level
        people = level == _LOGIN and c == "{"
        spans = []
        for start, end, quoted, inner in literals:
            low = inner.lower()
            if low in _DESCRIBING_KEYS:
                continue
            value = text[start:end]
            if _names_a_secret(value) and not inner:
                continue                  # a list of secret names
            if not quoted and (c == "(" or not _reads_as_literal(value)):
                continue                  # an expression; plain YAML is read by its own walk
            own = max(judged, _secret_level(inner))
            if people and inner and re.search(r"[0-9]", value) and not value.isdigit():
                own = _STRONG             # users = { alice = "Wonder1and" }
            spans.extend(_spans_of_value(text, start, end, own, quoted, inner or key))
        return spans
    here = _HEREDOC.match(text, pos)
    if here:
        body = _heredoc_body(text, here)
        return [body] if body and level >= _WEAK else []
    block = _BLOCK_SCALAR.match(text, pos)
    if block and sep == ":":
        body = _deeper_block(text, pos, _indent_of(text, pos))
        return [body] if body and level >= _WEAK else []
    end = min(_line_end(text, pos), pos + 2000)
    rest = text[pos:end]
    if re.match(r"<[A-Za-z][^<>\n]{0,80}>", rest):
        return []                         # <your-token>
    inside = re.match(r"\$\{([^{}\n]*[ \t][^{}\n]*)\}", rest)
    if inside and not re.match(r"\$\{[A-Za-z_]\w*:?[-=?+]", rest):
        spans = []                        # `token=${ready ? "x" : key}`
        at = pos + 2
        while at < pos + inside.end(1):
            got = _string_at(text, at) if text[at] in "\"'`" else None
            if got:
                spans.extend(_spans_of_value(text, got[0], min(got[1], pos + inside.end(1)), _WEAK, True, key))
            at = max(got[2], at + 1) if got else at + 1
        return spans
    comment = re.search(r"(?<![ \t])[ \t]+#", rest)
    if comment:
        rest = rest[:comment.start()]
    rest = rest.rstrip()
    bare = _BARE.match(text, pos, pos + len(rest))
    if not bare:
        return []
    token = bare.group(0)
    if token == "ConvertTo-SecureString":
        return []                         # _command_spans reads its argument
    if not typed and token.lower().rstrip(",;)") in _NO_VALUE and len(token) < len(rest):
        # `password: str = "x"`, `token string = "x"`: the value comes later.
        later = re.compile(r"[ \t]*(?:\|[ \t]*\w+[ \t]*)?=[ \t]*").match(text, bare.end(), end)
        return _value_spans(text, later.end(), level, key, "=", typed=True) if later else []
    if _in_comment(text, pos):
        if _is_sentence(rest):
            return []                     # TOKEN: what it is for, in a comment
        rest = re.split(r"[,;]\s", rest)[0]     # password: x, server web1
    whole = line_value and not re.search(r"[\"'`{}()<>]", rest) and not rest.endswith((";", ","))
    if not re.search(r"\s", rest):
        whole = True
    if whole and not re.search(r"\s", rest):
        cut = _NEXT_PAIR.search(rest)
        value = rest[:cut.start()] if cut else rest
        value = _trimmed(value)
        if not _DOTTED_WORDS.match(value) and _CODE_EXPRESSION.match(value):
            return []
        quote = re.search(r"[\"'`<>]", value)
        if quote:
            value = value[:quote.start()]
    elif whole:
        value = rest
    else:
        cut = _NEXT_PAIR.search(token)
        value = _trimmed(token[:cut.start()] if cut else token)
    if not value or value[0] in "=~>*&|!" and not value[1:2].isalnum():
        return []
    return _spans_of_value(text, pos, pos + len(value), level, False, key)


def _in_comment(text, pos):
    return _lead_of(text, pos).lstrip().startswith(("#", "//", "*", "/*", ";", "--"))


def _is_sentence(value):
    words = value.split()
    return len(words) > 3 and any(w.lower().strip(".,;:()") in _GLUE_WORDS for w in words) and not any(_reads_as_literal(w.strip(".,;:()")) for w in words)


_GLUE_WORDS = frozenset("a an the and or of to in is it on at by if as no be do for from with this that are not when one only never must can so into via per".split())


def _next_line_spans(text, pos, level, key):
    """The value of `key:` when it stands on the following line or lines."""
    indent = _indent_of(text, pos)
    spans = []
    at = pos + 1
    for _ in range(60):
        end = _line_end(text, at)
        line = text[at:end]
        bare = line.strip()
        if at > len(text):
            break
        if not bare:
            if spans or end >= len(text):
                break
            at = end + 1
            continue
        lead = len(line) - len(line.lstrip(" \t"))
        start = at + lead
        item = bare.startswith("- ")
        if item and lead >= indent:
            inner = start + 2
            got = _string_at(text, inner)
            value = (got[0], got[1]) if got else (inner, at + len(line.rstrip()))
            word = text[value[0]:value[1]]
            if not re.match(r"^[\w.\-]+[:=]", word) and not _names_a_secret(word):
                spans.extend(_spans_of_value(text, value[0], value[1], level, bool(got), key))
            at = end + 1
            continue
        if spans or level < _WEAK:
            break
        if bare[0] in "\"'" and (lead > indent or text[pos - 1:pos] in ":="):
            got = _string_at(text, start)
            if got and not _FLOW_KEY.match(text, got[2]):
                spans.extend(_spans_of_value(text, got[0], got[1], level, True, key))
        elif lead > indent and not re.match(r"^[#/\[{<]|^[\w.\-\"']+[ \t]*(?::(?:\s|$)|=)", bare):
            spans.extend(_spans_of_value(text, start, at + len(line.rstrip()), level, False, key))
        break
    return spans


def _neighbour_spans(text, start, end, level, key):
    """`name: DB_PASSWORD` beside `value: x`, `variable "x" { default = "y" }`,
    `<name>k</name><value>v</value>`: the literal of the sibling."""
    stop = min(len(text), end + _NEIGHBOUR_CHARS)
    block = re.compile(r"[\"']?[ \t]*\{").match(text, end)
    after = _NEXT_NAME.search(text, end, stop)
    if after:
        stop = after.start()
    depth = 0
    for m in re.compile(r"[{}]").finditer(text, end, stop):
        depth += 1 if m.group(0) == "{" else -1
        if depth < 0 or (block and depth == 0):
            stop = m.start()
            break
    spans = []
    for m in _VALUE_KEY.finditer(text, end, stop):
        spans.extend(_sibling_value(text, m, level, key))
    back = max(0, start - _NEIGHBOUR_CHARS)
    opened = max(text.rfind("{", back, start), text.rfind("- ", back, start), text.rfind("}", back, start), back)
    for m in _VALUE_KEY.finditer(text, opened, start):
        spans.extend(_sibling_value(text, m, level, key))
    return spans


def _sibling_value(text, m, level, key):
    if m.group(1) == ">":
        stop = text.find("<", m.end())
        return _spans_of_value(text, m.end(), stop, level, True, key) if stop > 0 else []
    return _value_spans(text, m.end(), level, key, ":", True)


def _call_spans(text, pos, level, key):
    """String arguments of a call whose name says it takes a secret."""
    if not re.compile(r"[\"'`]").search(text, pos, pos + 1000):
        return []
    literals, _ = _container_literals(text, pos)
    spans = []
    if level == _NOT_SECRET and re.search(r"(?:connect|mysqli|pdo)$", key, re.IGNORECASE):
        literals = [item for item in literals if item[2]][1:]       # the first is where, not who
    elif re.search(r"log_?in$", key, re.IGNORECASE):
        quoted = [item for item in literals if item[2]]
        literals = quoted[1:] or quoted
    for start, end, quoted, inner in literals:
        if not quoted or (inner and _secret_level(inner) < _WEAK):
            continue
        value = text[start:end]
        if level == _NOT_SECRET and _HOST_LITERAL.match(value):
            continue
        spans.extend(_spans_of_value(text, start, end, _WEAK if level == _WEAK else _STRONG, True, key))
    return spans


def _pair_spans(text):
    """Every literal that stands beside a name that says secret."""
    spans = _paired(text)
    if not spans or not _CODE_LINE.search(text):
        return spans
    # In program text a bare word is a variable: `token = authToken`.
    return [s for s in spans if not _is_variable(text, s[0], s[1])]


def _is_variable(text, start, end):
    value = text[start:end]
    before = text[start - 1:start]
    if before in tuple("\"'`\\") or not _IDENTIFIER.match(value) or _reads_as_literal(value) and not re.search(r"[a-z][A-Z]", value):
        return False
    lead = _lead_of(text, start)
    return not re.search(r"(?:^|[ \t;])[A-Z][A-Z0-9_]*=$", lead)          # a shell line in a heredoc


_ASCII_LOWER = dict((ord(c), ord(c) + 32) for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ")


def _lowered(text):
    """Lower case with every character still at its place."""
    low = text.lower()
    return low if len(low) == len(text) else text.translate(_ASCII_LOWER)


def _paired(text):
    spans = []
    done = 0
    size = len(text)
    seen = 0
    for m in _KEY_STEM.finditer(_lowered(text)):
        if m.start() < seen:
            continue
        start = m.start()
        low = max(seen, start - 80)
        while start > low and text[start - 1] in _KEY_CHARS:
            start -= 1
        seen = _KEY_REST.match(text, m.end()).end()
        while text[start] in ".-":
            start += 1
        if start < done:
            continue
        word = text[start:seen].rstrip(".-")
        if "-" in word and text[max(0, start - 2):start] == "${":
            word = word.partition("-")[0]          # ${NAME-fallback}
        end = start + len(word)
        if word in ("PWD", "OLDPWD") and text[max(0, start - 2):start].endswith(("$", "${")):
            continue                      # the folder a shell is in
        level = _secret_level(word)
        if level == _NOT_SECRET and word.lower() in _LOGIN_NAMES:
            level = _LOGIN
        if level == _NOT_SECRET:
            if end < size and text[end] == "(" and len(word) < 60 and (
                    _AUTH_CALL.match(word) or (word in ("make", "hash") and _HASH_MAKE.search(text, max(0, start - 12), end))):
                spans.extend(_call_spans(text, end, _NOT_SECRET, word))
            continue
        got = _spans_beside(text, start, end, word, level)
        if got:
            spans.extend(got)
            done = max(done, max(e for _, e in got))
    return spans


_STORING_CALLS = frozenset(["push", "add", "append", "set", "update", "create", "put", "store", "write", "insert", "new"])
# Words the walk stops at; everything around them that can be part of a name
# is taken along.
_KEY_STEM = re.compile(
    _SECRET_STEM.pattern + r"|connect|mysqli|pdo|authenticate|sign_?in|log_?in|superuser|create_?user|root|operator|postgres|"
    r"user|\bsa\b|make|hash")
_KEY_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-")
_KEY_REST = re.compile(r"[A-Za-z0-9_.\-]*")
# Flags that take the name of a stored secret, not the secret.
_STORE_FLAGS = frozenset(["secret", "secrets", "set-secrets", "update-secrets", "remove-secrets", "secret-id", "secret-name", "token-name"])
_CODE_LINE = re.compile(
    r"^(?:import[ \t{]|from[ \t]+\S+[ \t]+import\b|(?:export[ \t]+)?(?:default|const|let|var|function|async|abstract|interface)[ \t]|def[ \t]+\w+|class[ \t]+\w+|"
    r"package[ \t]+\w+|using[ \t]+\w|<\?php|#!.*(?:node|python|ruby|php|tsx|deno|bun)|module\.exports)", re.MULTILINE)
_IDENTIFIER = re.compile(r"^[A-Za-z_$][\w$]*(?:(?:\.|\?\.|::)[A-Za-z_$][\w$]*)*[;,)}\]]*$")


def _spans_beside(text, start, end, word, level):
    before = text[start - 1] if start else "\n"
    if text[max(0, start - 2):start] == "//":
        return []                         # the login of an address: _url_spans
    if before == "-" and word[0] == "p" and text[start - 2:start - 1] in tuple(" \t") and word[1:] in _STRONG_PARTS:
        return []                         # mysql -ppassword: _command_spans
    flag = before == "-" and (start < 2 or text[start - 2] in "- \t\n\"'`[,(=")
    if flag and word.lower().endswith("-stdin"):
        return []                         # takes no value: what follows is the server
    if before == "<" and level >= _WEAK:
        inner = re.compile(r"[^<>\n]{0,200}>([^<]{1,2000})</").match(text, end)
        return _spans_of_value(text, inner.start(1), inner.end(1), level, True, word) if inner else []
    spans = []
    if level >= _LOGIN and _NAME_LEAD.search(text, max(0, start - 80), start):
        spans = _neighbour_spans(text, start, end, level, word)
    link = _LINK.match(text, end)
    closed, bracket, op = link.group(1), link.group(2), link.group(3)
    pos = link.end()
    if op is None:
        if pos == end:
            return spans
        if closed and not flag:
            # `resource "random_password" "db"` is a label, "--token", "x" is not.
            return spans
        if not flag and (before in "/\\~" or bracket[:1] == ")" or _FILE_NAME.match(word)):
            return spans                  # scp config/production.key web1:/srv
        quoted = pos < len(text) and text[pos] in "\"'`"
        lead = _lead_of(text, start)
        if quoted and level >= _WEAK:
            return spans + _value_spans(text, pos, _WEAK if word.lower() in ("pass", "pin") else level, word, " ")
        if flag and word.lower() in _STORE_FLAGS:
            level = _WEAK                 # gcloud ... --secret orders-db-url
            if _MOUNTED.match(text, pos):
                return spans              # --set-secrets DB=orders-db-url:latest
        if flag and level >= _WEAK and pos < len(text) and text[pos] not in "-\n":
            return spans + _value_spans(text, pos, level, word, " ")
        if level == _STRONG:
            return spans + _spoken_spans(text, end, pos, lead, word)
        return spans
    if op in ("(",):
        owner, _, method = word.rpartition(".")
        if not closed and link.group(0)[:1] == "(" and (_AUTH_CALL.match(word) or method == "auth"):
            return spans + _call_spans(text, end, _NOT_SECRET if method != "auth" else _WEAK, word)
        if closed or bracket or link.group(0)[:1] != "(" or not (
                _ends_in_secret(method) or (owner and _ends_in_secret(owner) and method.lower() in _STORING_CALLS)):
            return spans
        return spans + _call_spans(text, pos - (len(link.group(0)) - link.group(0).rfind("(")), level, word)
    if op == "-":
        # ${NAME-fallback}
        if before != "{" or closed:
            return spans
        op = ":-"
    if op in (":-", ":?", ":+"):
        if before != "{" and not (op == ":-" and before in "{"):
            op, pos = ":", end + len(link.group(0)) - len(link.group(0).lstrip()) + 1
        elif op == ":-":
            stop = min(_line_end(text, pos), text.find("}", pos) if text.find("}", pos) >= 0 else len(text))
            return spans + (_spans_of_value(text, pos, stop, level, True, word) if stop > pos else [])
        else:
            return spans
    if op == ">":
        if closed and _NAME_LEAD.search(text, max(0, start - 80), start):
            stop = text.find("<", pos)
            return spans + (_spans_of_value(text, pos, stop, level, True, word) if stop > 0 else [])
        return spans
    lead_of_key = _lead_of(text, start)
    if op == "=" and pos == link.end() and text[pos:pos + 1] in tuple("\"'`") and lead_of_key.rstrip("-")[-1:] == text[pos] and not closed:
        # `"--password=" + "x"`: the quote closes, the value is the next string.
        join = _STRING_JOIN.match(text, pos + 1)
        return spans + (_value_spans(text, join.end(), level, word, " ") if join and join.end() > pos + 1 else [])
    if op == ",":
        if not (flag or closed or before == ":") or not _ends_in_secret(word) or text[pos:pos + 1] not in tuple("\"'`\\"):
            return spans                  # f(secret, 'message') is no pair
        if closed and not flag:
            item = _string_at(text, pos)
            if item and re.match(r"[ \t]{0,8}:", text[item[2]:item[2] + 9]):
                return spans              # {"branch": "fix/null-key", "target": "main"}
        if closed and not flag and re.search(r"[\"'],\s*[\"']$", lead_of_key):
            level = _WEAK                 # ("user", "password", "warehouse"): a list of names
        return spans + _value_spans(text, pos, level, word, ",")
    if op in ("||", "??", "or", "!=", "!==", "==", "===", "=~"):
        return spans + (_value_spans(text, pos, level, word, ",") if text[pos:pos + 1] in tuple("\"'`") else [])
    if op == "<<<":
        return spans + _value_spans(text, pos, level, word, "=")
    if text[max(0, start - 4):start].rstrip("\"' ").endswith("?"):
        return spans                      # `ok ? 'PASS' : 'FAIL'` is not a pair
    if op == ":" and before in "/\\" and pos == end + 1 and re.compile(r"/|(?:ro|rw|z|Z|cached|delegated|nocopy)(?![\w\-])").match(text, pos):
        return spans                      # -v ./secrets:/run/secrets:ro
    if op == ":" and pos == end + 1 and _REFSPEC.search(_lead_of(text, start)):
        return spans                      # git push origin fix/token-2fa:main
    if op == ":" and not closed and pos == end + 1 and before in " \t\"'`" and _TASK_VERB.match(text, pos):
        return spans                      # bin/rails credentials:edit
    if op == ":" and text[pos:pos + 1] == ":" or text[pos:pos + 2] == "//":
        return spans                      # Password::rule, token://
    lead = _lead_of(text, start)
    if flag and word.lower() in _STORE_FLAGS:
        level = min(level, _WEAK)
        if _MOUNTED.match(text, pos):
            return spans
    if text[pos:pos + 1] == "\n" and _DECLARES.search(lead):
        return spans                      # class FakeSession:
    spaced = op == ":" or text[end:pos].count(" ") > 0 or "." in word
    return spans + _value_spans(text, pos, level, word, op, spaced and bool(_LINE_LEAD.match(lead)))


_MOUNTED = re.compile(r"[A-Z/][\w./\-]{0,80}=[a-z]+(?:[_\-][a-z]+){1,8}(?::(?:latest|[0-9]{1,3}))?(?=[,\s\"']|$)")
_DECLARES = re.compile(r"\b(?:class|def|function|func|fn|struct|interface|module|namespace|enum|trait)[ \t]+$")
_STORE_NOUN = re.compile(r"\b(?:kubectl|oc|k|k3s|kubecolor|docker|podman)[ \t][^\n;|]{0,200}?\b(?:get|delete|describe|edit|patch|label|annotate|create|rm|inspect)[ \t]+$")
_REFSPEC = re.compile(r"\bgit[ \t]+(?:push|fetch|pull)\b[^\n;|&]{0,300}$")
_TASK_VERB = re.compile(r"(?:show|edit|set|unset|get|list|add|remove|rotate|create|destroy|delete|sync|push|pull|diff|check|validate|refresh|revoke|generate|install|"
                        r"import|export|fetch|encrypt|decrypt|purge|clear|setup|init)(?![A-Za-z0-9_])(?!:[^\s])")


def _spoken_spans(text, end, pos, lead, word):
    """`password hunter2`, `the staging password is hunter2`, `ENV PW x`."""
    stop = _line_end(text, end)
    if pos >= stop:
        return []
    bare = _BARE.match(text, pos, stop)
    directive = word.lower() in ("requirepass", "masterauth") or re.match(
        r"^\s*(?:ENV|ARG|setx|machine\b.*|login\b.*|default\b.*|.*configure set)[ \t]*(?:[^\n]*[ \t])?$", lead)
    if not directive and not lead.strip() and word == "password":
        before = text[:max(0, end - len(word) - len(lead) - 1)].rpartition("\n")[2] if end < 100000 else ""
        directive = re.match(r"^\s*(?:machine|login|account)[ \t]+\S", before)       # .netrc over several lines
    if directive and bare:
        return _spans_of_value(text, pos, bare.end(), _STRONG, False, word)
    if bare:
        value = bare.group(0).rstrip(".,;:)!?")
        if _STORE_NOUN.search(lead) and word.lower() in ("secret", "secrets", "certificate", "serviceaccount"):
            return []                     # kubectl delete secret orders-db-v2
        if re.match(r"^--?[A-Za-z][\w\-]*(?:=|$)|^[A-Za-z_]\w*=", value):
            return []                     # the next flag or setting is read on its own
        alone = not lead.strip(" \t-#*/") and text[bare.end():stop].strip() == ""
        if _PLACE_AT_HOST.match(value) or _DOC_FILE.match(value) and _names_something(value):
            return []
        if _reads_as_literal(value) or (alone and not _is_word(value) and value.isalnum()):
            return _spans_of_value(text, pos, pos + len(value), _STRONG, False, word)
    says = _SAYS.match(text, end, stop)
    if not says:
        return []
    pos = says.end()
    if text[pos:pos + 1] in tuple("\"'`"):
        return _value_spans(text, pos, _STRONG, word, " ")
    bare = _BARE.match(text, pos, stop)
    value = bare.group(0).rstrip(".,;:)!?") if bare else ""
    if value and (_reads_as_literal(value) or not (
            _is_word(value) or value.lower() in _PREDICATES or value.lower().endswith(("ed", "ing", "s", "ly", "able", "ible")))):
        return _spans_of_value(text, pos, pos + len(value), _STRONG, False, word)
    return []


_PLACE_AT_HOST = re.compile(r"^[a-z][a-z0-9_\-]{0,31}@(?:[A-Za-z0-9\-]+\.)+[A-Za-z0-9\-]+(?::[\w./~\-]*)?$")      # deploy@web1.acme.example:/tmp/
_PREDICATES = frozenset("""
    unset empty missing null wrong absent gone there here not what how set read kept valid invalid stale fresh known unknown random
    secret public private long short present one a an the your my our per in on at of by for from to as only also never always
""".split())


def _reads_as_literal(value):
    """A word in running text that is no word: digits in it, mixed case that
    no name has, or a symbol in the middle."""
    if len(value) < 3 or _is_reference(value) or _CONSTANT_NAME.match(value) or _PATH_VALUE.match(value):
        return False
    if re.match(r"^v?[0-9]+(?:[.\-/:][0-9]+)*[a-z%]{0,2}$", value):
        return False                      # a version, a date, a size
    if re.search(r"[A-Za-z]", value) and re.search(r"[0-9]", value):
        return not re.match(r"^(?:[Oo][Aa]uth[12]|[Aa]uth0|[1L](?:ast)?[Pp]ass(?:word)?|sha(?:1|256|512)|SHA-?(?:1|256|512)|k8s|K8s|S3|EC2|v[0-9]+)$", value)
    return bool(re.search(r"[A-Za-z0-9][!#$%^&*+=?~][A-Za-z0-9]", value))


def _blank(text, spans, mark=REDACTED):
    """The text with every span replaced. A span is (start, end) or (start,
    end, replacement); spans that overlap become one, so no edge of a secret is
    left between them. Line breaks inside a span stay, so a line number still
    points at the same place."""
    if not spans:
        return text
    merged = []
    for span in sorted(set(spans), key=lambda s: (s[0], -s[1], len(s) > 2 and s[2] != REDACTED)):
        start, end = span[0], span[1]
        if end <= start:
            continue
        if merged and start < merged[-1][1]:
            if end > merged[-1][1]:
                merged[-1][1], merged[-1][2] = end, mark
            continue
        merged.append([start, end, span[2] if len(span) > 2 else mark])
    out = []
    at = 0
    for start, end, shown in merged:
        out.append(text[at:start])
        out.append(shown + "\n" * text.count("\n", start, end))
        at = end
    out.append(text[at:])
    return "".join(out)


# ── formats with a real structure ───────────────────────────────────────────
#
# JSON and YAML are walked, not matched line by line: a value is judged by
# every key above it, by the `name:` beside it, and by the kind of document it
# is in. Both walks yield (start, end, key, keys above, node, quoted) for each
# scalar; `node` tells which map it belongs to.

_JSON_TOKEN = re.compile(r"\"(?:[^\"\\\n]|\\.)*\"|//[^\n]*|/\*|[{}\[\]:,]|[^\s{}\[\]:,\"/]+|/|\"")
_JSON_DEPTH = 60


def _json_scalars(text):
    """The scalars of a JSON (or JSON with comments) text with their places,
    or None when it is not one."""
    out = []
    stack = []                            # [is map, node, key, expects key]
    nodes = 0
    keys = []
    at = 0
    size = len(text)
    while at < size:
        m = _JSON_TOKEN.search(text, at)
        if not m:
            break
        token = m.group(0)
        at = m.end()
        if token.startswith("//"):
            continue
        if token == "/*":
            close = text.find("*/", at)
            at = size if close < 0 else close + 2
            continue
        if token in "{[":
            if len(stack) >= _JSON_DEPTH:
                return None
            if stack and stack[-1][0]:
                keys.append(stack[-1][2])
            else:
                keys.append(None)
            nodes += 1
            stack.append([token == "{", nodes, "", token == "{"])
            continue
        if token in "}]":
            if not stack or stack[-1][0] != (token == "}"):
                return None
            stack.pop()
            keys.pop()
            continue
        if not stack:
            return None
        top = stack[-1]
        if token == ",":
            top[3] = top[0]
            continue
        if token == ":":
            if not top[0]:
                return None
            top[3] = False
            continue
        quoted = token[0] == "\""
        if token == "\"" or token == "/":
            return None
        if top[3]:
            if not quoted:
                return None
            top[2] = _json_string(token)
            continue
        above = [k for k in keys if k]
        if not top[0] and not above:
            above = [""]
        key = top[2] if top[0] else above[-1]
        start, end = (m.start() + 1, m.end() - 1) if quoted else m.span()
        out.append((start, end, key, above, top[1] if top[0] else 0, quoted))
    return out if not stack else None


def _json_string(token):
    try:
        got = json.loads(token)
        return got if isinstance(got, str) else ""
    except ValueError:
        return token.strip("\"")


_YAML_KEY = re.compile(r"(\"(?:[^\"\\\n]|\\.)*\"|'[^'\n]*'|\?[ \t]+[^\s:#][^:\n]*|(?:@(?=[A-Za-z])|[^\s:#\"'\[\]{},|>&*!%@`])[^:\n]*(?::(?![\s])[^:\n]*)*)[ \t]*:(?=[ \t\n]|$)")
_YAML_LINE = re.compile(r"^[ \t]*(?:-[ \t]+)*(?:[\"']?[\w./*\-]+[\"']?[ \t]*:(?:[ \t]|$)|-[ \t]+\S|---|\.\.\.$|#|$|\{\{)")


def _looks_like_yaml(text):
    seen = hits = 0
    for line in text[:6000].split("\n")[:120]:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        seen += 1
        hits += bool(_YAML_LINE.match(line))
    return seen > 0 and hits * 2 >= seen


def _yaml_scalars(text):
    """The scalars of a YAML text with their places, by indentation. It knows
    nested maps and lists, block and folded text, quoted and flow values, and
    plain text that runs on; it does not resolve anchors or tags."""
    out = []
    stack = []                            # [column, key, node]
    nodes = [0]
    at = 0
    size = len(text)

    def push(column, key, fresh=False):
        while stack and stack[-1][0] > column:
            stack.pop()
        if stack and stack[-1][0] == column and not fresh:
            stack[-1][1] = key
        else:
            while stack and stack[-1][0] >= column:
                stack.pop()
            nodes[0] += 1
            stack.append([column, key, nodes[0]])

    def add(start, end, quoted, key=None, node=None, extra=()):
        while end > start and text[end - 1] in " \t\r":
            end -= 1
        if end > start:
            above = [k for _, k, _ in stack[:-1] if k] + list(extra)
            own = stack[-1][1] if stack else ""
            if key is None:
                out.append((start, end, own, above, stack[-1][2] if stack else 0, quoted))
            else:
                out.append((start, end, key, above + ([own] if own else []), node or 0, quoted))

    def flow(pos):
        literals, after = _container_literals(text, pos)
        nodes[0] += 1
        for start, end, quoted, inner in literals:
            if inner:
                add(start, end, quoted, inner, _flow_node(text, pos, start))
            else:
                add(start, end, quoted)
        return after

    while at < size:
        end = _line_end(text, at)
        line = text[at:end]
        pos = at
        while pos < end and text[pos] in " \t":
            pos += 1
        body = text[pos:end]
        if not body.strip() or body[0] == "#" or body.startswith("{{"):
            at = end + 1
            continue
        if body.startswith("---") or line == "...":
            del stack[:]
            pos += 3
            if text[pos:pos + 1] not in " \t" or not text[pos:end].strip():
                at = end + 1
                continue
        item = False
        while text[pos:pos + 2] in ("- ", "-\t") or text[pos:end] == "-":
            column = pos - at
            # An item under `key:` may stand at the key's own column.
            while stack and (stack[-1][0] > column or stack[-1][1] is None and stack[-1][0] == column):
                stack.pop()
            stack.append([column + 0.5, None, 0])
            pos += 1
            while pos < end and text[pos] in " \t":
                pos += 1
            item = True
        column = pos - at
        found = _YAML_KEY.match(text, pos, end) if pos < end else None
        if found:
            push(column, found.group(1).strip("\"'"), fresh=item)
            pos = found.end()
            while pos < end and text[pos] in " \t":
                pos += 1
        elif not item:
            # Text that runs on from the line above.
            while stack and stack[-1][0] >= column and column > 0:
                stack.pop()
        tag = re.compile(r"(?:(?:!!?[\w:\-]*|&[\w\-]+)[ \t]+)+").match(text, pos, end)
        if tag:
            pos = tag.end()
        if pos >= end or text[pos] == "#":
            at = end + 1
            continue
        c = text[pos]
        if c in "[{" and text[pos:pos + 2] != "{{":
            after = flow(pos)
            at = max(_line_end(text, max(after - 1, pos)), end) + 1
            continue
        if _BLOCK_SCALAR.match(text, pos):
            indent = _indent_of(text, pos) if not found else min(column, _indent_of(text, pos) + (column if item else 0))
            block = _deeper_block(text, pos, indent)
            if block:
                add(block[0], block[1], False)
                at = _line_end(text, block[1]) + 1
                continue
            at = end + 1
            continue
        if c in "\"'":
            got = _string_at(text, pos)
            if got:
                add(got[0], got[1], True)
                at = _line_end(text, got[2]) + 1
                continue
        comment = re.compile(r"(?<![ \t])[ \t]+#").search(text, pos, end)
        add(pos, comment.start() if comment else end, False)
        at = end + 1
    return out


def _flow_node(text, opened, start):
    """A number that tells the maps of one flow value apart."""
    return -(max(text.rfind("{", opened, start), opened) + 1)


_NAME_KEYS = frozenset(["name", "key", "parameterkey", "parametername", "parameter_key", "variable", "envname", "env_name", "id"])
_VALUE_KEYS = frozenset(["value", "default", "defaultvalue", "default_value", "val", "parametervalue", "parameter_value",
                         "secretstring", "plaintext", "content", "stringvalue", "initialvalue", "data", "text"])


def _scalar_spans(text, scalars, strict):
    """Which scalars of a walked document to blank."""
    names = {}
    for start, end, key, _, node, _ in scalars:
        if node and key and key.lower() in _NAME_KEYS and end - start <= 80:
            level = _secret_level(text[start:end])
            if level >= _LOGIN:
                names[node] = max(level, names.get(node, 0))
    spans = []
    for start, end, key, above, node, quoted in scalars:
        value = text[start:end]
        low = (key or "").lower()
        block = "\n" in value
        level = _secret_level(key) if key else _NOT_SECRET
        if low in _VALUE_KEYS and node in names:
            level = max(level, names[node])
        parents = [_secret_level(k) for k in above]
        if level < _STRONG and _STRONG in parents and low not in _DESCRIBING_KEYS and (
                low in _VALUE_KEYS or level != _ABOUT):
            level = _STRONG
        if level < _STRONG and above and low not in _DESCRIBING_KEYS and above[-1].lower() in (
                "users", "accounts", "logins", "admins", "basic_auth_users") and re.search(r"[0-9]", value) \
                and not re.match(r"^[0-9]+$", value) and not block:
            level = _STRONG               # users: {alice: Wonder1and}
        if level == _NOT_SECRET and not strict:
            continue
        if level == _STRONG and _is_script_name(above, key):
            continue
        if block:
            if level >= _WEAK:
                spans.append((start, end))
            continue
        if level != _NOT_SECRET:
            if not key and _names_a_secret(value):
                continue
            if _names_a_secret(value) and low == (above[-1].lower() if above else ""):
                continue
            got = _spans_of_value(text, start, end, level, quoted, key or "")
            if got:
                spans.extend(got)
                continue
        if strict and not _is_reference(value) and not (low in ("secretkey", "key", "name") and _names_a_secret_constant(value)):
            fact = env_fact(key or (above[-1] if above else "VALUE"), value)
            if fact["shape"] == "secret" and not _names_an_entry(above, low, value):
                spans.append((start, end))
    return spans


def _names_an_entry(above, key, value):
    """`remoteRef: {key: orders-db-url}`: the name of an entry in a vault."""
    return (key in ("key", "name", "property", "version") and bool(above) and above[-1].lower().endswith("ref")
            and _is_plain_name(value, digits=False))


def _is_script_name(above, key):
    """`scripts: {"reset-password": "node ..."}`: the name of a command."""
    return bool(above) and above[-1].lower() in ("scripts", "tasks", "commands", "script") and _secret_level(key) != _NOT_SECRET


# A Kubernetes Secret, in any of the ways one is written: nothing in it but
# what it is and what its keys are called.

_K8S_SECRET_LINE = re.compile(r"^([ \t]*)((?:-[ \t]+)*)[\"']?kind[\"']?[ \t]*:[ \t]*[\"']?Secret[\"']?[ \t]*,?[ \t]*(?:#.*)?$", re.MULTILINE)
_K8S_SECRET_ANY = re.compile(r"[\"']?kind[\"']?[ \t]*:[ \t\n]*[\"']?Secret[\"']?(?![A-Za-z])")
_K8S_KEY_LINE = re.compile(r"^([ \t]*)([\"']?[A-Za-z0-9_.\-/]+[\"']?)[ \t]*:(?:[ \t]+(.*))?$")
_K8S_NAME = re.compile(r"^[\"']?[A-Za-z0-9][A-Za-z0-9.\-/]{0,80}[\"']?$")
_K8S_KEEP = frozenset(["apiVersion", "kind"])


def _scrub_k8s_secrets(text):
    """Every `kind: Secret` in a text, reduced to apiVersion, kind, its name
    and namespace, and the names of its keys."""
    if "Secret" not in text or not _K8S_SECRET_ANY.search(text):
        return text
    text = _scrub_k8s_json(text)
    if not _K8S_SECRET_LINE.search(text):
        return text
    lines = text.split("\n")
    done = -1
    for index in range(len(lines)):
        if index <= done:
            continue
        m = _K8S_SECRET_LINE.match(lines[index])
        if not m:
            continue
        column = len(m.group(1)) + len(m.group(2))
        first = index
        if not m.group(2):
            while first > max(0, done + 1) and _in_k8s_doc(lines[first - 1], column):
                first -= 1
            before = lines[first - 1] if first > 0 else ""
            lead = re.match(r"^[ \t]*(?:-[ \t]+)+", before)
            if lead and len(lead.group(0)) == column and first > done + 1:
                first -= 1                # the `- apiVersion: v1` that opens a list item
        last = index
        ends = _heredoc_word(lines, first)
        while last + 1 < len(lines) and _in_k8s_doc(lines[last + 1], column) and lines[last + 1].strip() != ends:
            last += 1
        lines[first:last + 1] = _k8s_secret_lines(lines[first:last + 1], column)
        done = last
    return "\n".join(lines)


def _heredoc_word(lines, index):
    if index > 0:
        m = _HEREDOC.search(lines[index - 1])
        if m:
            return m.group(2)
    return None


def _in_k8s_doc(line, column):
    if not line.strip():
        return True
    if re.match(r"^(?:---|\.\.\.)", line):
        return False
    return len(line) - len(line.lstrip(" \t")) >= column


def _k8s_secret_lines(lines, column):
    out = []
    top = ""
    deeper = None                         # column of the text under a key without a map
    for line in lines:
        lead = re.match(r"^[ \t]*(?:-[ \t]+)*", line).group(0)
        if not line.strip():
            out.append("")
            continue
        indent = len(lead)
        if deeper is not None and indent > deeper:
            out.append(" " * indent + REDACTED)
            continue
        deeper = None
        m = _K8S_KEY_LINE.match(" " * indent + line[indent:])
        if not m:
            out.append(lead + ("#" if line[indent:indent + 1] == "#" else REDACTED))
            continue
        key, value = m.group(2).strip("\"'"), (m.group(3) or "").strip()
        if _value_is_noise(key):
            out.append(lead + REDACTED)
            deeper = indent
            continue
        if indent <= column:
            top = key
        plain = bool(_K8S_NAME.match(value)) and not _value_is_noise(value)
        if not value:
            out.append(lead + m.group(2) + ":")
        elif plain and ((indent <= column and key in _K8S_KEEP) or (top == "metadata" and indent > column and key in ("name", "namespace"))):
            out.append(lead + m.group(2) + ": " + value)
        else:
            out.append(lead + m.group(2) + ": " + REDACTED)
            deeper = indent               # a block, a flow or a value that runs on
    return out


def _scrub_k8s_json(text):
    """The same for a Secret written as JSON or as a flow map."""
    at = 0
    out = []
    while True:
        m = _K8S_SECRET_ANY.search(text, at)
        if not m:
            break
        start = _enclosing_brace(text, m.start(), at)
        if start is None or re.match(r"[ \t]*(?:\n|#|$)", text[m.end():m.end() + 200]) and "\n" in text[start:m.start()] \
                and not re.search(r"[\"']$", text[m.start():m.start() + 1]):
            out.append(text[at:m.end()])
            at = m.end()
            continue
        literals, after = _container_literals(text, start)
        spans = []
        depth_keys = _json_scalars(text[start:after])
        if depth_keys is not None:
            for s, e, key, above, _, _ in depth_keys:
                keep = (not above and key in _K8S_KEEP) or (above == ["metadata"] and key in ("name", "namespace"))
                if not keep or _value_is_noise(text[start + s:start + e]):
                    spans.append((start + s, start + e))
            piece = _blank(text[at:after], [(s - at, e - at) for s, e in spans])
        else:
            for s, e, _, key in literals:
                if key not in ("apiVersion", "kind", "name", "namespace") or _value_is_noise(text[s:e]):
                    spans.append((s, e))
            piece = _blank(text[at:after], [(s - at, e - at) for s, e in spans])
        out.append(piece)
        at = after
    out.append(text[at:])
    return "".join(out)


def _enclosing_brace(text, pos, floor):
    """The `{` of the map that holds pos, or None."""
    depth = 0
    for m in reversed(list(re.compile(r"[{}]").finditer(text, max(floor, pos - _MULTILINE_MAX), pos))):
        if m.group(0) == "}":
            depth += 1
        elif depth == 0:
            return m.start()
        else:
            depth -= 1
    return None


# ── commands that take a secret as a plain argument ─────────────────────────
#
# `--password x` and `TOKEN=x cmd` are read as pairs above. These are the ones
# whose flag or position does not say secret.

_SHELL_WORD = re.compile(r"(?:[^\s\"'`|;&<>()\\]+|\\.|\"(?:[^\"\\\n]|\\.)*\"|'[^'\n]*'|[\"'`])+|[|;&<>()]+")
# command -> flags whose value is a secret; "+" marks a value glued to the flag.
_MYSQL = ("+-p",)
_MONGO = ("-p",)
_LDAP = ("-w", "+-w")
_SECRET_FLAGS = {
    "sshpass": ("-p", "+-p"), "redis-cli": ("-a", "--pass"), "redis-server": ("--requirepass", "--masterauth"),
    "mysql": _MYSQL, "mysqldump": _MYSQL, "mysqladmin": _MYSQL, "mariadb": _MYSQL, "mariadb-dump": _MYSQL,
    "mysqlimport": _MYSQL, "mycli": ("+-p", "-p"),
    "mongo": _MONGO, "mongosh": _MONGO, "mongodump": _MONGO, "mongorestore": _MONGO, "mongoimport": _MONGO, "mongoexport": _MONGO,
    "twine": ("-p",), "az": ("-p",), "openssl": ("-k", "-K", "-pass", "-passin", "-passout"),
    "gpg": ("--passphrase",), "gpg2": ("--passphrase",), "sqlcmd": ("-P", "+-P"), "bcp": ("-P", "+-P"), "cqlsh": ("-p",),
    "ldapsearch": _LDAP, "ldapadd": _LDAP, "ldapmodify": _LDAP, "snmpwalk": ("-c",), "snmpget": ("-c",),
    "zip": ("-P", "+-P"), "unzip": ("-P", "+-P"), "7z": ("+-p",), "7za": ("+-p",),
    "keytool": ("-storepass", "-keypass", "-srcstorepass"), "jarsigner": ("-storepass", "-keypass"), "signtool": ("/p",),
    "cf": ("-p",), "oc": ("-p",), "nuget": ("-ApiKey", "-k"), "dotnet": ("-k", "--api-key"), "influx": ("-t", "-p"),
    "mosquitto_pub": ("-P",), "mosquitto_sub": ("-P",), "psftp": ("-pw",), "plink": ("-pw",), "pscp": ("-pw",),
    "useradd": ("-p",), "usermod": ("-p",),
}
_LOGIN_COMMANDS = frozenset(["docker", "podman", "buildah", "skopeo", "helm", "oras", "crane", "nerdctl", "regctl"])
_USER_FLAGS = {"curl": ("-u", "--user", "-U", "--proxy-user"), "http": ("-a", "--auth"), "https": ("-a", "--auth"),
               "xh": ("-a", "--auth"), "smbclient": ("-U", "--user"), "ab": ("-A",), "hey": ("-a",), "influx": ("-u",), "lftp": ("-u",)}
_STORE_VERBS = re.compile(r"(?:^|[ :])(?:secrets?|secret-version|env|vars?|variables?|config|kv|parameters?|put-parameter|secretsmanager|ssm)(?:[ :]|$)")
_VALUE_FLAGS = frozenset(["--value", "--secret-string", "--body", "-b", "--data", "--string-value", "--secret-value", "--content"])
_PIPE_SINK = re.compile(
    r"--password-stdin|--passphrase-fd|--with-(?:registry-|access-)?token|\bchpasswd\b|\bpasswd\b[^\n|]{0,40}--stdin|"
    r"\bsudo\b[^\n|]{0,40}[ \t]-S\b|--stdin\b|\bsecrets?[ \t]+(?:set|put|create|add|versions)|"
    r"\bvercel[ \t]+env[ \t]+add|\bkubeseal\b|\bwrangler\b[^\n|]{0,40}\bput\b|\bgpg\b|\bopenssl\b|\bvault\b|\bbase64\b|"
    r"\bdocker[ \t]+login\b|\bpass[ \t]+insert\b|\bop[ \t]+(?:item|signin)|\bkinit\b|\bcryptsetup\b|\bansible-vault\b")
_CREDENTIAL_TARGET = re.compile(
    r"(?:>|tee\b)[^\n|;&]{0,120}(?:\.pgpass|[._]netrc|\.npmrc|\.pypirc|\.git-credentials|\.my\.cnf|htpasswd|\.dockercfg|docker/config\.json|"
    r"credentials?\b|passw(?:or)?d|secret|token|id_rsa|id_ed25519|\.pem\b|\.key\b|service[_\-]account|\.gem/)", re.IGNORECASE)
_STORE_COMMANDS = ("aws", "vault", "kubectl", "gh", "glab", "heroku", "fly", "flyctl", "netlify", "doppler", "supabase", "railway",
                   "eas", "vercel", "wrangler", "firebase", "gcloud", "htpasswd", "convox", "chamber", "credstash", "consul", "npm",
                   "echo", "printf", "net", "ConvertTo-SecureString")
_COMMAND_NAMES = re.compile(
    r"(?<![A-Za-z0-9_.\-])(?:" + "|".join(sorted(
        (re.escape(n) for n in set(_SECRET_FLAGS) | _LOGIN_COMMANDS | set(_USER_FLAGS) | set(_STORE_COMMANDS)), key=len, reverse=True))
    + r")(?![A-Za-z0-9_.\-/:=])")
_PAIR_WORD = re.compile(r"^([A-Za-z_][\w.\-/]*)=(.*)$", re.DOTALL)
_STATEMENT_WORDS = 80
_SQL_IDENTIFIED = re.compile(r"\bidentified[ \t]{1,8}(?:with[ \t]{1,8}\S{1,60}[ \t]{1,8})?by[ \t]{1,8}(?:password[ \t]{1,8})?(?=[\"'])", re.IGNORECASE)
_STATEMENT_COMMANDS = 60


def _word_literal(text, start, end, key=""):
    """Spans for one shell word taken as a secret: the quotes around it stay."""
    while start < end and text[start] in "\\\"'":
        start += 1
    while end > start and text[end - 1] in "\\\"',;)]}":
        end -= 1
    if start >= end or text[start] in "-@":
        return []
    return _spans_of_value(text, start, end, _STRONG, True, key)


def _command_spans(text):
    spans = []
    stop = -1
    for m in _COMMAND_NAMES.finditer(text):
        if m.end() >= stop:
            stop = _statement_end(text, m.end())
            count = 0
            sinks = None
        count += 1
        if count > _STATEMENT_COMMANDS:
            continue
        if m.group(0) in ("echo", "printf"):
            if sinks is None:
                sinks = max([s.end() for p in (_PIPE_SINK, _CREDENTIAL_TARGET) for s in p.finditer(text, m.end(), stop)] or [-1])
            if sinks < 0:
                continue                  # nothing on this line takes a secret
        spans.extend(_one_command(text, m.group(0), m.end(), stop))
    if "<<" in text:
        spans.extend(_heredoc_spans(text))
    for m in _SQL_IDENTIFIED.finditer(text):
        spans.extend(_value_spans(text, m.end(), _STRONG, "password", " "))
    return spans


def _statement_end(text, pos):
    """End of the line, or of the last one a backslash continues."""
    limit = min(len(text), pos + 4000)
    end = text.find("\n", pos, limit)
    while end > 0 and text[max(pos, end - 3):end].rstrip().endswith("\\"):
        end = text.find("\n", end + 1, limit)
    return limit if end < 0 else end


def _one_command(text, name, pos, stop):
    words = []
    for m in _SHELL_WORD.finditer(text, pos, stop):
        word = m.group(0)
        if word[0] in "|;&<>()":
            break
        words.append((word, m.start(), m.end()))
        if len(words) >= _STATEMENT_WORDS:
            break
    if not words:
        return []
    if name in ("echo", "printf"):
        rest = text[words[-1][2]:stop]
        if not (_PIPE_SINK.search(rest) or _CREDENTIAL_TARGET.search(rest)):
            return []
        out = []
        for word, start, end in words:
            if not word.startswith("-") and word.strip("\"'") not in ("%s", "%s\\n", "\\n"):
                out.extend(_echo_spans(text, start, end))
        return out
    plain = [w.strip("\"'\\,") for w, _, _ in words]
    flags = tuple(_SECRET_FLAGS.get(name, ()))
    users = _USER_FLAGS.get(name, ())
    if name in _LOGIN_COMMANDS and "login" in plain[:4]:
        flags += ("-p",)
    if name == "az" and not {"login", "ad", "acr", "sql"} & set(plain[:3]):
        flags = ()
    if name in ("oc", "cf", "dotnet", "influx") and not {"login", "auth", "push", "write", "query"} & set(plain[:4]):
        flags = ()
    stores = bool(_STORE_VERBS.search(" ".join(plain[:4])))
    out = []
    for index, word in enumerate(plain):
        _, start, end = words[index]
        following = words[index + 1] if index + 1 < len(words) else None
        for flag in flags:
            if flag[0] == "+":
                if word.startswith(flag[1:]) and len(word) >= len(flag):
                    out.extend(_word_literal(text, text.find(flag[1:], start) + len(flag) - 1, end))
            elif word == flag and following:
                out.extend(_pass_spec(text, following[1], following[2]))
            elif word.startswith(flag + "="):
                out.extend(_pass_spec(text, text.find("=", start) + 1, end))
        for flag in users:
            if word == flag and following:
                out.extend(_user_spans(text, following[1], following[2]))
            elif flag.startswith("--"):
                if word.startswith(flag + "="):
                    out.extend(_user_spans(text, text.find("=", start) + 1, end))
            elif word.startswith(flag) and len(word) > len(flag):
                out.extend(_user_spans(text, text.find(flag, start) + len(flag), end))
        if stores and word in _VALUE_FLAGS and following:
            out.extend(_word_literal(text, following[1], following[2]))
        elif stores and word.startswith(("--value=", "--secret-string=", "--body=")):
            out.extend(_word_literal(text, text.find("=", start) + 1, end))
        elif word.startswith("--from-literal") and "secret" in plain[:12]:
            glued = "=" in word
            where = start + len("--from-literal=") if glued else (following[1] if following else end)
            stop_at = end if glued else (following[2] if following else end)
            equals = text.find("=", where, stop_at)
            if equals > 0:
                out.extend(_word_literal(text, equals + 1, stop_at))
    out.extend(_store_spans(text, name, plain, words))
    return out


def _pass_spec(text, start, end):
    """`pass:x` of openssl, or the value itself."""
    word = text[start:end].strip("\"'")
    if re.match(r"^(?:env|file|fd|stdin)(?::|$)", word):
        return []
    if word.startswith("pass:"):
        start = text.find("pass:", start) + 5
    return _word_literal(text, start, end)


def _user_spans(text, start, end):
    """The password half of `user:password`."""
    value = text[start:end]
    lead = re.match(r"^[\"']?(?:\$\{[^{}]*\}|[^:%{}])*", value).end()
    if lead >= len(value) or value[lead] not in ":%":
        return []
    return _word_literal(text, start + lead + 1, end)


def _echo_spans(text, start, end):
    value = text[start:end].strip("\"'")
    pair = re.match(r"^[^\s:=$]{1,60}[:=]", value)
    if pair and not re.search(r"\s", value):
        start = text.find(pair.group(0), start) + len(pair.group(0))
    return _word_literal(text, start, end)


def _store_spans(text, name, plain, words):
    """Values handed to a store of secrets or settings by position."""
    out = []
    joined = " ".join(plain[:4])

    def take(index):
        if index < len(words):
            out.extend(_word_literal(text, words[index][1], words[index][2]))

    if name == "aws" and "configure" in plain[:3] and "set" in plain:
        at = plain.index("set")
        if len(words) > at + 2 and _secret_level(plain[at + 1].rpartition(".")[2]) >= _WEAK:
            take(at + 2)
    elif name == "htpasswd" and len(plain) > 2 and any(re.match(r"^-[a-zA-Z]*b", w) for w in plain):
        take(len(words) - 1)
    elif (name == "vault" and re.match(r"^(?:kv (?:put|patch)|write)\b", joined)) or (
            name in ("fly", "flyctl", "doppler", "supabase", "wrangler", "convox")
            and re.search(r"\bsecrets? (?:set|import)\b|\benv set\b", joined)):
        for index, (_, start, end) in enumerate(words):
            pair = _PAIR_WORD.match(plain[index])
            if pair and not plain[index].startswith("-"):
                out.extend(_word_literal(text, text.find("=", start) + 1, end))
    elif name == "vault" and plain[0] == "login" and len(plain) > 1:
        take(len(words) - 1)
    elif name in ("netlify", "railway", "npm", "chamber", "credstash", "consul", "heroku", "gh") and re.search(
            r"\b(?:env:set|config set|variables set|kv put|write|put)\b", joined):
        for index, word in enumerate(plain[:-1]):
            if not word.startswith("-") and "=" not in word and _secret_level(re.split(r"[/:]", word)[-1]) >= _WEAK:
                take(index + 1)
    elif name == "ConvertTo-SecureString":
        for index, word in enumerate(plain[:3]):
            if not word.startswith("-"):
                take(index)
                break
    elif name == "net" and plain[0] == "user" and len(plain) > 2:
        take(2)
    return out


def _heredoc_spans(text):
    """The body of a heredoc that is written to a credential file or fed to a
    command that reads a password, and a here-string fed to one."""
    spans = []
    for m in _HEREDOC.finditer(text):
        line = _lead_of(text, m.start()) + text[m.start():min(_line_end(text, m.end()), m.end() + 300)]
        if "kubeseal" not in line and (_CREDENTIAL_TARGET.search(line) or _PIPE_SINK.search(line)):
            body = _heredoc_body(text, m)
            if body and body[1] > body[0]:
                spans.append(body)
    for m in re.compile(r"<<<[ \t]{0,20}").finditer(text):
        if _PIPE_SINK.search(_lead_of(text, m.start())):
            spans.extend(_value_spans(text, m.end(), _STRONG, "stdin", "="))
    return spans


# ── credentials in addresses ────────────────────────────────────────────────

_URL_START = re.compile(r"\b([A-Za-z][A-Za-z0-9+.\-]{1,31})://")
_URL_RUN = re.compile(r"(?:\$\{\{[^{}\n]{0,200}\}\}|\$\{[^{}\n]{0,200}\}|\$\([^()\n]{0,200}\)|\{\{[^{}\n]{0,200}\}\}|<[A-Za-z_\-]{1,40}>|[^\s\"'`<>])+")
_URL_MAX = 2048
_HOST_AFTER_AT = re.compile(
    r"(?:\[[0-9A-Fa-f:.]{2,60}\]|localhost|[A-Za-z0-9_\-]{1,63}(?:\.[A-Za-z0-9_\-]{1,63}){0,12}\.[A-Za-z][A-Za-z0-9\-]{0,62}|[0-9]{1,3}(?:\.[0-9]{1,3}){3}|"
    r"[\$%{<][^/@]{0,200})\.?(?::[0-9]{1,5}|:\$[^/@]{0,100})?(?=[/?#,;:)\]]|$)")
_HOST_LABEL_PORT = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.\-]{0,200}(?::[0-9]{1,5})?(?=[/?#,;)\]]|$)")
_BARE_CREDENTIAL = re.compile(
    r"(?<![A-Za-z0-9_.\-/:@$%+{])([A-Za-z0-9_][A-Za-z0-9_.\-]{0,63}):([^\s\"'`<>:@/]{1,200}(?:[@/][^\s\"'`<>:@/]{1,100}){0,3})@"
    r"(?=(?:[A-Za-z0-9\-]{1,63}\.){1,8}[A-Za-z]{2,24}(?![A-Za-z0-9])|[0-9]{1,3}(?:\.[0-9]{1,3}){3}|localhost\b)")
_PLAIN_LOGINS = frozenset("""
    git hg svn user username root admin oauth2 x-access-token x-token-auth gitlab-ci-token token deploy ubuntu ec2-user centos
    debian www-data www app postgres mysql redis default guest api service azureuser core opc fedora vagrant dokku forge ploi
    ansible jenkins runner build ci web ops sftp ftp backup rails node docker pi nginx apache release publish bitnami administrator
    deployer worker db database svc staging production prod _json_key _json_key_base64 aws oauth2accesstoken pat x-oauth-basic
""".split())


_SERVICE_ACCOUNT = re.compile(r":[a-z0-9\-]{1,63}@[a-z0-9.\-]{1,80}\.gserviceaccount\.com")


def _url_spans(text):
    """Userinfo of every URL: a literal password, a token used as the login,
    also when an unescaped password holds `@` or `/`."""
    spans = []
    at = 0
    while True:
        m = _URL_START.search(text, at)
        if not m:
            break
        at = m.end()
        run = _URL_RUN.match(text, at, min(len(text), at + _URL_MAX))
        if not run:
            continue
        body = run.group(0)
        cut = _userinfo_end(body, m.group(1).lower())
        if cut <= 0:
            continue
        info = body[:cut]
        colon = _split_userinfo(info)
        login = info if colon < 0 else info[:colon]
        password = "" if colon < 0 else info[colon + 1:]
        web = m.group(1).lower() in ("http", "https", "git+https", "ws", "wss")
        if password and not _is_reference(password) and _partly_literal(password) and password not in ("REDACTED", REDACTED):
            spans.append((at + colon + 1, at + cut, "REDACTED"))
        if login and not _is_reference(login) and _partly_literal(login) and login.lower() not in _PLAIN_LOGINS:
            if (web and (colon < 0 or password in ("", "x-oauth-basic", "x", "X"))) or not _is_login_name(login):
                spans.append((at, at + len(login), "REDACTED"))
    if "@" in text:
        for m in _BARE_CREDENTIAL.finditer(text):
            password = m.group(2)
            if m.group(1).lower() in ("mailto", "npm", "ssh", "pkg", "docker", "sip", "tel"):
                continue
            if m.group(1) in ("serviceAccount", "user", "group", "principal") and _SERVICE_ACCOUNT.match(text, m.end(1)):
                continue                  # --member=serviceAccount:deployer@acme.iam.gserviceaccount.com
            if not _is_reference(password) and _partly_literal(password) and "REDACTED" not in password:
                spans.append((m.start(2), m.end(2), "REDACTED"))
    return spans


def _userinfo_end(body, scheme):
    """Where the userinfo of an address ends (the index of its `@`), or -1."""
    if "@" not in body:
        return -1
    slash = body.find("/")
    head = body if slash < 0 else body[:slash]
    first = head.rfind("@")
    colon = _split_userinfo(head if first < 0 else head[:first])
    if first < 0:
        # No `@` before the path. `host:8080/@scope` is a path; `user:pa/ss@host`
        # is a password with a slash in it.
        if colon < 0 or re.match(r"^[0-9]{1,5}$", head[colon + 1:]) or not head[:colon]:
            if not (colon == 0 and scheme.startswith(("redis", "amqp", "postgres", "mysql", "mongo"))):
                return -1
    elif colon < 0:
        return first
    if first >= 0 and not _partly_literal(head[colon + 1:first]):
        return first                      # `x:${TOKEN}@host/repo@branch`
    last = -1
    at = body.find("@")
    while at >= 0:
        if _HOST_AFTER_AT.match(body, at + 1) or _HOST_LABEL_PORT.match(body, at + 1):
            last = at
        at = body.find("@", at + 1)
    return last if last >= 0 else first


def _split_userinfo(info):
    """Index of the `:` between login and password, outside `${A:-b}`."""
    depth = 0
    for index, c in enumerate(info):
        if c in "{(":
            depth += 1
        elif c in "})":
            depth = max(0, depth - 1)
        elif c == ":" and not depth:
            return index
    return -1


def _is_login_name(login):
    """`orders_app`, `jane.doe`: words, not `x7Kp2mQ9` or `Summer2024`. A
    Supabase pooler login carries the project ref."""
    if re.match(r"^postgres\.[a-z]{20}$", login):
        return True
    return bool(re.match(r"^[A-Za-z][A-Za-z0-9_.%\-]{0,62}$", login)) and _is_plain_name(login.replace("%", "."))


# ── personal data ───────────────────────────────────────────────────────────

_EMAIL = re.compile(r"(?<![A-Za-z0-9._%+])([A-Za-z0-9_][A-Za-z0-9._%+\-]{0,63})@((?:[A-Za-z0-9\-]{1,63}\.){1,8}[A-Za-z]{2,24})(?![A-Za-z0-9\-])")
_ADDRESS_AT = re.compile(r"(?<![A-Za-z0-9._%+@/])([A-Za-z0-9_][A-Za-z0-9._\-]{0,63})@([0-9]{1,3}(?:\.[0-9]{1,3}){3}|[A-Za-z][A-Za-z0-9\-]{1,62})(?![A-Za-z0-9.@\-])")
_SSH_LEAD = re.compile(r"\b(?:ssh|scp|sftp|rsync|autossh|mosh|ssh-copy-id|sshpass|ansible_host|ansible_ssh_host|git|remote|repo|repository|server|role|roles|host|hosts|"
                       r"hostname|set_remote|ssh_command)\b[^\n@]{0,200}$|^[ \t]{0,60}-?[ \t]{0,60}[\"']?$", re.IGNORECASE)
# On the command line of one of these user@host is a machine to go to.
_REMOTE_TOOL = re.compile(r"(?:^|[\s;&|(\"'`=$])(?:ssh|scp|sftp|rsync|autossh|mosh|ssh-copy-id|sshfs|sshpass|ssh-keyscan|docker[ ]-H|docker[ ]context|"
                          r"ansible|ansible-playbook|cap|kamal|dokku|psql|pg_dump|mysql|mysqldump|git[ ](?:clone|remote|push|pull|fetch|ls-remote|submodule)|unison|croc|lftp|borg|restic|rclone)[ \t][^\n;|]{0,300}$")
_MAIL_LEAD = re.compile(r"(?:e-?mail|--(?:author|committer|to|from|cc|reply-to|notify|subscriber))[\"']?[ \t]*[=:]?[ \t]*[\"']?$", re.IGNORECASE)
_ROLE_LOGINS = frozenset("dev admin test tester user root ops info support demo noreply no-reply hello staging local".split())
_ADDRESS_FLAG = re.compile(r"[ \t]--[a-z][a-z_\-]{0,30}(?:=|[ \t]+)[\"']?$")
_MAIL_DOMAIN = re.compile(r"(?:^|\.)(?:gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|proton|protonmail|pm|gmx|web|aol|fastmail|hey|zoho|"
                          r"mail|posteo|mailbox|tutanota|yandex|qq|163|126|t-online|orange|wanadoo|libero)\.(?:com|net|org|de|me|fr|it|ru|co\.uk|cn)$", re.IGNORECASE)
_PHONE = re.compile(
    r"(?<![A-Za-z0-9_.\-/+=])(?:"
    r"\+[1-9][0-9]{0,2}[ .\-]?(?:\(0?[0-9]{1,4}\)[ .\-]?)?[0-9]{1,4}(?:[ .\-]?[0-9]{2,4}){2,4}"
    r"|\(?[2-9][0-9]{2}\)?[ .\-][0-9]{3}[ .\-][0-9]{4}"
    r"|\(?0[1-9][0-9]{0,4}\)?[ /\-][0-9]{2,8}(?:[ \-][0-9]{2,8}){0,4})(?![A-Za-z0-9_\-/]|\.[0-9])")
_CARD = re.compile(r"(?<![A-Za-z0-9_.\-/])(?:[0-9]{4}[ \-]){2,4}[0-9]{1,7}(?![A-Za-z0-9_\-/]|\.[0-9])|"
                   r"(?<![A-Za-z0-9_.\-/])3[47][0-9]{2}[ \-][0-9]{6}[ \-][0-9]{5}(?![A-Za-z0-9])")
_CARD_RUN = re.compile(r"(?<![A-Za-z0-9_.\-/])[3-6][0-9]{12,18}(?![A-Za-z0-9_\-/]|\.[0-9])")
_IBAN = re.compile(r"(?<![A-Za-z0-9_\-/])[A-Z]{2}[0-9]{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,3})?(?![A-Za-z0-9_\-/])")
_SSN = re.compile(r"(?<![A-Za-z0-9_.\-/])[0-9]{3}[\- ][0-9]{2}[\- ][0-9]{4}(?![A-Za-z0-9_\-/]|\.[0-9])")
_PEOPLE = re.compile(r"^[ \t]*[\"']?(?:authors?|maintainers?|contributors?|contact|owner_?name|assignees?)[\"']?[ \t]*(?:=>|[:=])[ \t]*", re.MULTILINE | re.IGNORECASE)


def _personal_spans(text):
    """E-mail addresses, phone, card, bank account and social security shaped
    numbers, and who wrote a package."""
    spans = []
    if "@" in text:
        for pattern in (_EMAIL, _ADDRESS_AT):
            for m in pattern.finditer(text):
                spans.extend(_address_spans(text, m, pattern is _EMAIL))
    numbers = _NUMBER_LINE.finditer(text)
    for line in numbers:
        spans.extend((line.start() + s, line.start() + e) for s, e in _number_spans(line.group(0)))
    for m in _IBAN.finditer(text):
        bare = m.group(0).replace(" ", "")
        if len(bare) >= 15 and sum(1 for c in bare if c.isdigit()) >= 8:
            spans.append(m.span())
    for m in _PEOPLE.finditer(text):
        if text[m.end():m.end() + 1] in tuple("\"'["):
            spans.extend(_value_spans(text, m.end(), _STRONG, "author", "="))
    return spans


# A line with nine digits that only spaces, dots, dashes and brackets part.
_NUMBER_LINE = re.compile(r"^[^\n]*?(?:[0-9][ .\-()/]{0,3}){9}[^\n]*$", re.MULTILINE)


def _luhn(digits):
    """The check digit every card number ends in."""
    total = 0
    for index, c in enumerate(reversed(digits)):
        n = int(c) * (2 if index % 2 else 1)
        total += n - 9 if n > 9 else n
    return total % 10 == 0


def _number_spans(text):
    spans = []
    for m in _PHONE.finditer(text):
        digits = sum(1 for c in m.group(0) if c.isdigit())
        if 9 <= digits <= 15:
            spans.append(m.span())
    for m in _CARD.finditer(text):
        digits = sum(1 for c in m.group(0) if c.isdigit())
        if digits >= 13 or (digits == 12 and not re.search(r"account|aws", _lead_of(text, m.start()), re.IGNORECASE)):
            spans.append(m.span())
    spans.extend(m.span() for m in _SSN.finditer(text))
    spans.extend(m.span() for m in _CARD_RUN.finditer(text) if _luhn(m.group(0)))
    return spans


_USERINFO_LEAD = re.compile(r"://[^\s/@]{0,190}$")


def _address_spans(text, m, dotted):
    login, host = m.group(1), m.group(2)
    low = login.lower()
    after = text[m.end():m.end() + 1]
    if low == "git" or host.endswith("gserviceaccount.com"):
        return []
    if text[max(0, m.start() - 7):m.start()].lower().endswith("mailto:"):
        return [m.span()]
    if text[max(0, m.start() - 1):m.start()] == ":" and low != "git":
        return [(m.start(1), m.end(1), "REDACTED")]
    if _USERINFO_LEAD.search(text, max(0, m.start() - 200), m.start()):
        return []                         # the password of an address: _url_spans keeps the host
    if dotted and re.search(r"\.(?:js|ts|mjs|cjs|py|rb|go|sh|md|json|ya?ml|txt|service|timer|socket|target|png|svg|css)$", host) and after != ":":
        return []                         # pkg@file.js, backup@orders.service
    lead = _lead_of(text, m.start())
    if _MAIL_DOMAIN.search(host):
        return [m.span()]
    if low in _ROLE_LOGINS and re.search(r"\.(?:test|invalid|localhost)$", host.lower()):
        return []                         # dev@shop.test: a reserved name, nobody's address
    if _MAIL_LEAD.search(lead):           # --admin_email=jane@acme.example: the person goes, the host stays in a command
        return [(m.start(1), m.end(1), "REDACTED")] if _REMOTE_TOOL.search(lead) or _ADDRESS_FLAG.search(lead) else [m.span()]
    address = (after == ":" or not dotted and host[0].isdigit() or text[max(0, m.start() - 3):m.start()] == "://"
               or bool(_SSH_LEAD.search(lead)) or bool(_REMOTE_TOOL.search(lead)))
    if not dotted and not address:
        return []
    if re.match(r"^postgres\.[a-z]{20}$", login):
        return []                         # a Supabase pooler login
    if address or (low in _PLAIN_LOGINS and (not dotted or host.count(".") >= 2)):
        if low in _PLAIN_LOGINS or _is_reference(login) or _is_login_name(login):
            return []                     # the login part of an ssh address
        return [(m.start(1), m.end(1), "REDACTED")]
    return [m.span()]


# ── phrases that are keys ───────────────────────────────────────────────────

_LETTER_GROUPS = re.compile(r"(?<![A-Za-z0-9])[a-z]{4}(?:[ \-][a-z]{4}){3,7}(?![A-Za-z0-9])")
_WORD_ROW = re.compile(r"(?<![A-Za-z0-9])(?<![a-z][ \t,])[a-z]{3,8}(?:[ \t,]{1,2}[a-z]{3,8}){11,23}(?![A-Za-z0-9])")
_LISTING = re.compile(r"\.PHONY|install|add|depends|packages|require|targets", re.IGNORECASE)
_STOP_WORDS = frozenset("""
    the and for you are not with this that from have has was were will can may its into then than when what which who how
    all any each but use used using your our their they them one two also only more most some such per via out off over
    does did done been being about after before under above where there here while should must would could these those
""".split())


def _phrase_spans(text):
    """An application password in letter groups (`abcd efgh ijkl mnop`) and a
    recovery phrase: twelve or more words in a row that make no sentence."""
    spans = []
    for m in _LETTER_GROUPS.finditer(text):
        words = re.split(r"[ \-]", m.group(0))
        if sum(1 for w in words if not _is_word(w)) * 2 > len(words):
            spans.append(m.span())
    for m in _WORD_ROW.finditer(text):
        words = re.split(r"[ \t,]+", m.group(0))
        if re.match(r"[ \t,]+[a-z]", text[m.end():m.end() + 4]) or _LISTING.search(_lead_of(text, m.start())):
            continue
        if not _STOP_WORDS.intersection(words) and len(set(words)) > len(words) * 3 // 4:
            spans.append(m.span())
    return spans


# ── the net ─────────────────────────────────────────────────────────────────

_UNIT_MEMO = {}


def _noisy_units(text):
    """[(start, unit, [(start, end) in the unit])] of the units with noise."""
    out = []
    for m in _UNIT.finditer(text):
        unit = m.group(0)
        got = _UNIT_MEMO.get(unit)
        if got is None:
            got = _noise_in(unit)
            if len(_UNIT_MEMO) < 200000 and len(unit) < 400:
                _UNIT_MEMO[unit] = got
        if got:
            out.append((m.start(), unit, got))
    return out


# A label of a host name is looked at more kindly: names nobody else uses are
# usual there (`tm-web2.oakhurst.example`), letters-only secrets are not.
_HOST_IN_UNIT = re.compile(r"(?<![A-Za-z0-9._\-])(?:[a-z0-9][a-z0-9\-]{0,62}\.){1,8}(?:" + _TOP_LABELS + r")(?![A-Za-z0-9_\-]|\.[A-Za-z0-9])")
_NEED_BITS_HOST = -6.0


def _host_labels(unit, noise):
    """The places in `noise` that are letters-only labels of a host name."""
    if "." not in unit:
        return []
    hosts = [m.span() for m in _HOST_IN_UNIT.finditer(unit)]
    return [(s, e) for s, e in noise if any(a <= s and e <= b for a, b in hosts)
            and e - s <= 14 and unit[s:e].isalpha() and _saved_bits(unit[s:e]) >= _NEED_BITS_HOST]


def host_names(text):
    """The labels only their host name keeps readable. The same word stays
    readable elsewhere (`oakhurst` in a bucket name)."""
    found = set()
    for _, unit, noise in _noisy_units(text):
        found.update(unit[s:e] for s, e in _host_labels(unit, noise))
    return found


def _net_spans(text, known=()):
    """Every token that reads as generated, wherever it stands, except the
    identifiers a provider gives out (_id_spans)."""
    spans = []
    noisy = _noisy_units(text)
    ids = _id_spans(text, known) if noisy else []
    index = 0
    for base, unit, got in noisy:
        stop = base + len(unit)
        while index < len(ids) and ids[index][1] <= base:
            index += 1
        inside = []
        look = index
        while look < len(ids) and ids[look][0] < stop:
            inside.append(ids[look])
            look += 1
        if inside:
            got = _noise_in(unit, lambda s, e: any(a <= base + s and base + e <= b for a, b in inside))
        labels = _host_labels(unit, got) if got else []
        for start, end in got:
            if (start, end) not in labels:
                spans.append((base + start, base + end))
    done = 0
    for m in _PASSWORD_SYMBOL.finditer(text):
        start = m.start()
        if start < done:
            continue
        low = max(done, start - 80)
        while start > low and text[start - 1] not in _UNIT_EDGES:
            start -= 1
        unit = _SYMBOL_UNIT.match(text, start)
        if unit:
            done = unit.end()
            word = unit.group(0)
            address = re.match(r"[A-Za-z][A-Za-z0-9+.\-]{1,31}://[^/?#]*", word)
            if address:                   # the login part is read by _url_spans
                start, word = start + address.end(), word[address.end():]
            if text[done:done + 1] in ("{", "("):
                word = word.rstrip("$")   # arn:aws:s3:::${BUCKET}
            if _symbol_noise(word):
                spans.append((start, start + len(word)))
    return spans


_UNIT_EDGES = frozenset(" \t\r\n\"'`<>(){}[]|;,\\")


# ── running text ────────────────────────────────────────────────────────────
#
# Documentation holds secrets in sentences and tables, where no `key: value`
# marks them. On a line, in a table column, or under a heading that mentions a
# credential, whatever is not a word, a variable name, a host, a path, a flag
# or a command is blanked.

_CREDENTIAL_TALK = re.compile(
    r"(?<![A-Za-z])(?:pass(?:word|wd|code|phrase|key)s?|pass(?=[ \t`*]*(?:[:=|]|is\b|was\b))|pins?(?=[ \t`*]*(?:[:=|]|is\b|was\b|[0-9]{3}))|(?<=[A-Za-z]/)pass|(?<=[A-Za-z][ ]/[ ])pass|(?-i:PINs?)|pwds?|pws?|psk|otp|secrets?|tokens?|credentials?|creds?|log-?ins?(?=[ \t]*(?:[:=|]|is\b))|"
    r"(?:test|admin|demo|root|shared|default)[ ]log-?ins?|(?:log|sign)[ ]?(?:on|in)[ ](?:with|as)|api[ _\-]?keys?|(?:access|license|licence|private|recovery|activation|product|master|service|encryption|"
    r"signing|deploy|ssh|client|admin|account|publishable|security)[ _\-]?(?:keys?|codes?|phrases?|answers?)|"
    r"(?:door|gate|alarm|entry|unlock|backup|verification)[ \-]?codes?|codes?[ ]is|keys?[ ]is|key:|seed[ ]phrase|mnemonic|community[ ]string|"
    r"wi-?fi|combination|auth[ ]code|bearer|username|user[ ]name)(?![A-Za-z])", re.IGNORECASE)
_CODE_SPAN = re.compile(r"(`{1,2})([^`\n]+)\1|\"([^\"\n]{1,200})\"|(?<![A-Za-z0-9])'([^'\n]{1,200})'(?![A-Za-z0-9])|\u201c([^\u201d\n]{1,200})\u201d")
_PROSE_WORD = re.compile(r"[^\s|`\"<>()\[\]\u201c\u201d*,;]+")
_TABLE_RULE = re.compile(r"^[ \t]{0,40}\|?[ \t]{0,40}:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$")
_FENCE = re.compile(r"^[ \t]*(?:```|~~~)")
_HEADING = re.compile(r"^#{1,6}[ \t]+(.*)$")
_DOC_FILE = re.compile(r"^(?:\.{0,2}/|~/)?(?:[\w.@\-<>*]+/)*[\w.@\-<>*]*\.[a-z][a-z0-9.]{0,24}$|^(?:\.{0,2}/|~/)[\w./@\-<>*]*$|^(?:[\w.@\-<>*]+/)+[\w.@\-<>*]*$")


def _names_something(value, seen=frozenset()):
    """A literal on a credential line that is no credential: a variable, a
    host, a path, a flag, a reference, a command, a call, or a name one of the
    configuration files sent before already uses."""
    value = value.strip()
    if not value or value in seen or value.lower() in _FLAG_WORDS or _is_reference(value) or REDACTED in value or "REDACTED" in value:
        return True
    if value.startswith("-"):
        flag = re.match(r"^(--?[A-Za-z][A-Za-z\-]*)(?:[= ](?:<[^<>]*>|\$\w+|\.{3}|([a-z]+)))?$", value)
        return bool(flag) and (not flag.group(2) or (_is_word(flag.group(2)) and flag.group(1) != "-p" and _secret_level(flag.group(1)) == _NOT_SECRET))
    if _value_is_noise(value):
        return False
    if re.search(r"\s", value):
        return _looks_like_command(value) or not any(_reads_as_literal(w.strip(".,;:()")) for w in value.split())
    setting = re.match(r"^([A-Za-z_][\w.\-]*)=([A-Za-z]+|[0-9]{1,3})$", value)
    if setting and _secret_level(setting.group(1)) == _NOT_SECRET:
        return not setting.group(2).isalpha() or _is_word(setting.group(2)) or setting.group(2).lower() in _FLAG_WORDS
    if re.match(r"^:[0-9]{2,5}$|^[0-9]{1,3}-[a-z]+$|^[a-z]+(?:_+[a-z]+)*_{1,2}\*$", value):
        return True                       # :3000, 41-method, mcp__*
    if _CONSTANT_NAME.match(value) or re.match(r"^[A-Z][A-Z0-9]*_\*$", value):
        return not re.search(r"[0-9]{3}", value)
    if re.match(r"^[A-Za-z_]\w*=$", value) or re.match(r"^[a-z][a-z+]*://", value):
        return True
    if _HOST_LITERAL.match(value) and "." in value:
        return True
    if _DOC_FILE.match(value):
        return all(_is_plain_name(p) or len(p) < 4 for p in re.split(r"[/.<>*]", value) if p)
    if re.match(r"^[A-Za-z_][\w.]*\(.*\)$", value):
        return True
    return value.lower() in _COMMAND_WORDS or _secret_level(value) != _NOT_SECRET and _is_plain_name(value, digits=False)


def _prose_spans(text, seen=frozenset()):
    spans = []
    lines = text.split("\n")
    at = 0
    starts = []
    for line in lines:
        starts.append(at)
        at += len(line) + 1
    section = False
    fenced = False
    pending = False                       # the line before ended in `password:`
    header = None                         # cells of a table that hold credentials
    for index, line in enumerate(lines):
        base = starts[index]
        bare = line.strip()
        if _FENCE.match(line):
            fenced = not fenced
            if not fenced:
                pending = False
            continue
        if not bare:
            header = None
            if not fenced and pending != "wait":
                pending = False
            continue
        if pending == "wait":
            pending = True
        heading = None if fenced else _HEADING.match(line)
        talks = bool(_CREDENTIAL_TALK.search(line))
        if heading:
            section = talks
        if "|" in line and not fenced:
            cells = _cells(line)
            if index + 1 < len(lines) and _TABLE_RULE.match(lines[index + 1]) and "-" in lines[index + 1]:
                header = [bool(_CREDENTIAL_TALK.search(line[s:e])) or line[s:e].strip(" \t*`_").lower() in ("pass", "pin", "pins") for s, e in cells]
                continue
            if _TABLE_RULE.match(line):
                continue
            if header and any(header):
                for (s, e), marked in zip(cells, header):
                    if marked:
                        spans.extend(_cell_spans(text, base + s, base + e, seen))
        if len(line) > 4000:
            line = line[:4000]
        if talks or section or pending:
            command = _looks_like_command(bare.lstrip("$> ").strip()) and not re.match(r"^[A-Z][a-z]+ ", bare)
            if not command or not fenced:
                spans.extend(_literal_spans(line, base, seen, alone=bool(pending)))
        if talks and bare.rstrip("*_ ").endswith(":"):
            pending = "wait"
    return spans


def _cells(line):
    out = []
    start = 0
    for m in re.compile(r"(?<!\\)\|").finditer(line):
        if m.start() > start or out:
            out.append((start, m.start()))
        start = m.end()
    if line[start:].strip():
        out.append((start, len(line)))
    return out


def _cell_spans(text, start, end, seen):
    """A cell of a column headed `Password`: everything but a name goes."""
    raw = text[start:end]
    value = raw.strip().strip("`*_\"' ")
    if not value or not any(c.isalnum() for c in value):
        return []
    if _names_something(value, seen) and not re.match(r"^[A-Za-z0-9\-]+$", value) or value in seen or _CONSTANT_NAME.match(value):
        return []
    if re.search(r"\s", value) and all(_is_word(w.strip(".,;:()'`/")) or len(w) < 4 for w in value.split()):
        return []                         # `see the vault`
    lead = raw.find(value)
    return [(start + lead, start + lead + len(value))]


_TALK_VALUE = re.compile(r"(?:pass(?:word|code|phrase)?|pwd?|pin|psk|secret|token|key|phrase|wi-?fi|credentials?|code)[ \t*_]{0,4}(?::|=|\bis\b)[ \t*_]{0,4}$", re.IGNORECASE)
_LOGIN_AS = re.compile(r"\b(?:log|sign)(?:s|ged|ging|ing)?[ ]?(?:on|in)[ ]as\b|\busernames?\b|\buser[ ]names?\b", re.IGNORECASE)


def _literal_spans(line, base, seen, alone):
    spans = []
    taken = []
    # "Log in as `orders_ro`" names a role; nothing else on the line says secret.
    roles = bool(_LOGIN_AS.search(line)) and not _CREDENTIAL_TALK.search(_LOGIN_AS.sub(" ", line))
    for m in _CODE_SPAN.finditer(line):
        group = next(g for g in (2, 3, 4, 5) if m.group(g) is not None)
        taken.append(m.span())
        value = m.group(group)
        said = _TALK_VALUE.search(line, max(0, m.start() - 60), m.start())
        if said and re.search(r"\s", value) and not (_looks_like_command(value) or _is_reference(value) or REDACTED in value):
            spans.append((base + m.start(group), base + m.end(group)))
            continue                      # wifi: `beach house`
        if _names_something(value, seen) or roles and re.match(r"^[a-z]+(?:[_\-][a-z]+)*$", value) and _is_plain_name(value, digits=False):
            continue
        if group != 2 and re.search(r"\s", value):
            continue
        if group != 2 and _is_word(value) and value[:1].isupper():
            continue                      # "Settings"
        spans.append((base + m.start(group), base + m.end(group)))
    body = line.strip().lstrip("-*>+ ").strip()
    for m in _PROSE_WORD.finditer(line):
        if any(s < m.end() and m.start() < e for s, e in taken):
            continue
        word = m.group(0).rstrip(".:!?'")
        lead = len(word) - len(word.lstrip("'"))
        word = word.lstrip("'")
        setting = re.match(r"[A-Za-z_][\w.\-]{0,60}=(?=.)", word)
        if setting and _secret_level(setting.group(0)[:-1]) != _NOT_SECRET:
            lead += setting.end()         # DB_PASSWORD=x: the name stays
            word = word[setting.end():]
        if not word or _names_something(word, seen) and not re.match(r"^[0-9]+$", word):
            continue
        number = re.match(r"^[0-9]{4,}$", word)
        if (number and not re.search(r"\bport[ \t]*$|:$", line[:m.start()], re.IGNORECASE)) or _reads_as_literal(word) or (
                alone and body == word and not _is_word(word)):
            spans.append((base + m.start() + lead, base + m.start() + lead + len(word)))
        elif "/" in word and not _DOC_FILE.match(word):
            for piece in re.finditer(r"[^/]+", word):
                if _reads_as_literal(piece.group(0)):
                    spans.append((base + m.start() + lead + piece.start(), base + m.start() + lead + piece.end()))
    return spans


# ── urls ────────────────────────────────────────────────────────────────────

_UNSURE = object()      # looks like a URL, cannot be taken apart safely -> secret
_URL_HEAD = re.compile(r"^([A-Za-z][A-Za-z0-9+.\-]{1,31})://(.*)$", re.S)
_NEXT_URL = re.compile(r"[,;|\s][A-Za-z][A-Za-z0-9+.\-]{1,31}://")
_HOST_OK = re.compile(r"^[A-Za-z0-9._\-]*$")
_HOST6_OK = re.compile(r"^[0-9A-Fa-f:.%a-z]+$")
_TEMPLATE_NAME = re.compile(r"^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$")
_PATH_SECRET_KEY = re.compile(r"HOOK|SECRET|TOKEN|PASSWORD|PRIVATE|SIGN", re.IGNORECASE)
_DB_SCHEME = re.compile(
    r"^(?:postgres(?:ql)?(?:\+\w+)?|mysql(?:\+\w+)?|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|"
    r"clickhouse|cockroachdb|oracle|sqlite|dsn|s3|gs)$", re.IGNORECASE)
_KEYWORD_DSN = re.compile(r"(?:^|[;\s])([A-Za-z][A-Za-z ]{1,18})=([^;\s]*)")


def _clean_url_path(path, key="", scheme=""):
    """The path of a URL with any generated-looking segment blanked.

    A generated segment is a capability (a webhook, a deploy hook). The one
    exception is the name Heroku gives a database (`d7kq2m9xw3zv1a`)."""
    if not path or (key and _PATH_SECRET_KEY.search(key)):
        return ""
    out = []
    size = 0
    for segment in path.split("/"):
        if segment and _path_part_is_noise(segment, scheme):
            segment = REDACTED
        size += len(segment) + 1
        if size > URL_PATH_MAX_CHARS:
            break
        out.append(segment)
    return "/".join(out)


def _keyword_dsn(value):
    """`host=db port=5432 dbname=orders password=...` and the ADO.NET
    `Server=...;Database=...;Password=...` form. Only host, port and database
    name are read; every other pair is ignored."""
    if "=" not in value or "://" in value:
        return None
    pairs = {}
    for name, val in _KEYWORD_DSN.findall(value):
        pairs.setdefault(name.strip().lower(), val.strip().strip("'\""))
    host = pairs.get("host") or pairs.get("server") or pairs.get("data source") or pairs.get("hostname")
    dbname = pairs.get("dbname") or pairs.get("database") or pairs.get("initial catalog")
    if not host or len(pairs) < 2:
        return None
    if host.lower().startswith("tcp:"):
        host = host[4:]
    port = pairs.get("port")
    if "," in host:
        host, _, port = host.partition(",")
    elif ":" in host:
        host, _, port = host.partition(":")
    if not _HOST_OK.match(host) or not host:
        return None
    port_number = int(port) if port and port.isdigit() and len(port) <= 5 and int(port) <= 65535 else None
    return {
        "shape": "url", "scheme": "dsn", "host": _blank_ids(host.lower()), "port": port_number,
        "path": _clean_url_path("/" + dbname, "", "dsn") if dbname and _HOST_OK.match(dbname) else "",
    }


def parse_url(value, key=""):
    """{scheme, host, port, path} for a URL or DSN, None when the value is not
    one, or _UNSURE when it looks like one and cannot be split with confidence.

    User, password, query and fragment are never returned. The cases that
    could put a password fragment into host, port or path (a `/`, `?` or `#`
    inside an unescaped password) come back as _UNSURE."""
    v = (value or "").strip()
    if v[:5].lower() == "jdbc:":
        v = v[5:]
        thin = re.match(r"^oracle:thin:[^@]*@(?://)?(.*)$", v, re.I)
        if thin:
            v = "oracle://" + re.sub(r"^([^:/]+:[0-9]+):", r"\1/", thin.group(1))
    m = _URL_HEAD.match(v)
    if not m:
        return _keyword_dsn(v)
    scheme = m.group(1).lower()
    rest = m.group(2)
    nxt = _NEXT_URL.search(rest)          # a list of URLs: read the first
    if nxt:
        rest = rest[:nxt.start()].rstrip(",;| \t\r\n")
    if re.search(r"\s", rest):
        return _UNSURE
    cut = len(rest)
    for mark in "?#;":
        i = rest.find(mark)
        if i >= 0:
            cut = min(cut, i)
    tail = rest[cut:]
    rest = rest[:cut]
    slash = rest.find("/")
    authority = rest if slash < 0 else rest[:slash]
    path = "" if slash < 0 else rest[slash:]
    if "@" in path or ("@" in tail and "@" not in authority):
        return _UNSURE
    hostport = authority.rpartition("@")[2].split(",")[0]     # mongodb seed list: the first
    if hostport.startswith("["):
        end = hostport.find("]")
        if end < 0:
            return _UNSURE
        host = hostport[1:end]
        port = hostport[end + 1:]
        if port and not port.startswith(":"):
            return _UNSURE
        port = port[1:]
        if not _HOST6_OK.match(host):
            return _UNSURE
        host = host.lower()
    else:
        host, _, port = hostport.partition(":")
        if ":" in port:
            return _UNSURE
        if _TEMPLATE_NAME.match(host):
            pass                              # ${DB_HOST}: a name, kept as written
        elif _HOST_OK.match(host):
            host = host.lower()
        else:
            return _UNSURE
    if not port or _TEMPLATE_NAME.match(port):
        port_number = None
    elif port.isdigit() and len(port) <= 5 and int(port) <= 65535:
        port_number = int(port)
    else:
        return _UNSURE
    return {"shape": "url", "scheme": scheme, "host": _blank_ids(host), "port": port_number,
            "path": _clean_url_path(path, key, scheme)}


def _path_part_is_noise(segment, scheme=""):
    if _DB_SCHEME.match(scheme or "") and re.match(r"^d[0-9a-z]{13,14}$", segment):
        return False                      # a Heroku database name
    return len(segment) > 64 or _has_token_shape(segment) or _value_is_noise(segment)


def _format_url(fact):
    host = fact["host"]
    if ":" in host:
        host = "[%s]" % host
    port = ":%d" % fact["port"] if fact.get("port") is not None else ""
    return "%s://%s%s%s" % (fact["scheme"], host, port, fact.get("path") or "")


# ── one setting: may its value be shown ─────────────────────────────────────
#
# A value is `plain` only when it is one of the things listed here. Anything
# else is sent as its length.

_FLAG_WORDS = frozenset("""
    true false yes no on off enabled disabled none null nil auto default always never 0 1 debug info warn warning error trace verbose silent
    prod production live staging stage stg dev development test testing qa uat local preprod sandbox preview demo canary beta alpha main master
""".split())
_REGION = re.compile(
    r"^(?:(?:us|eu|ap|sa|ca|me|af|il|cn|mx)(?:-gov)?-(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-?[0-9]{1,2}[a-z]?|"
    r"(?:us|europe|asia|australia|northamerica|southamerica|me|africa)-(?:north|south|east|west|central|northeast|northwest|southeast|southwest)[0-9]{1,2}(?:-[a-f])?|"
    r"(?:north|south|east|west|central|uk|japan|france|germany|australia|canada|brazil|korea|india|norway|switzerland|uae|southafrica)"
    r"(?:us|europe|eastasia|east|west|north|south|central|asia|india|southeast|eastus|westus)?[0-9]?|[a-z]{3}[0-9]?|[a-z]{3}[0-9]-[a-z][0-9])$")
_NUMBER_VALUE = re.compile(r"^[+\-]?[0-9]{1,6}(?:\.[0-9]{1,6})?$|^(?:[1-9][0-9]*000|2147483647)$")
_AMOUNT = re.compile(r"^[0-9]{1,6}(?:\.[0-9]{1,3})?[ ]?(?:ms|s|m|h|d|w|y|min|sec|hours?|days?|minutes?|seconds?|k|kb|mb|gb|tb|ki|mi|gi|b|%|rpm|rps|px|x)$", re.IGNORECASE)
_VERSION_VALUE = re.compile(r"^v?[0-9]{1,4}(?:\.[0-9x]{1,5}){1,3}(?:-(?:alpine|slim|bookworm|bullseye|jammy|focal|buster|lts|rc|beta|alpha|dev|canary)[.0-9]{0,4})?$")
_DATE_VALUE = re.compile(r"^(?:19|20)[0-9]{2}-[01][0-9]-[0-3][0-9](?:T[0-9:.]{5,12}Z?)?$")
_HOST_VALUE = re.compile(
    r"^(?=.{1,190}$)(?:localhost|[0-9]{1,3}(?:\.[0-9]{1,3}){3}(?:/[0-9]{1,2})?|\*?\.?[A-Za-z0-9_](?:[A-Za-z0-9_\-]*)(?:\.[A-Za-z0-9_\-]+)*\.[A-Za-z][A-Za-z\-]{1,23}|"
    r"[A-Za-z][A-Za-z0-9\-]*(?=:[0-9]))(?::[0-9]{1,5})?$")
_PATH_LIKE_VALUE = re.compile(r"^(?:~|\.{1,2})?/?(?:[A-Za-z0-9_.\-@]+/)*[A-Za-z0-9_.\-@]+/?$")
_IMAGE_VALUE = re.compile(r"^(?:[a-z0-9.\-]+(?::[0-9]{2,5})?/)?(?:[a-z0-9._\-]+/){0,4}[a-z0-9._\-]+(?::[A-Za-z0-9._\-]{1,60})?$")
_KEY_FILE_VALUE = re.compile(r"^(?:~/|\.{1,2}/|/)?(?:[a-z][a-z_.\-]*/)+[A-Za-z][A-Za-z_\-]*\.(?:json|pem|key|crt|cer|p12|pfx|jks|keystore)$")   # where a key file lies
_CODE_KEY = frozenset(["code", "codes", "pin", "otp", "cvv", "cvc", "ssn", "phone", "tel", "telephone", "mobile", "fax", "sms", "card", "iban", "bic", "unlock",
                       "tax", "vat", "passport", "birthday", "dob", "combination", "answer", "customer", "member", "employee"])
_NAMING_KEY = frozenset("""
    host hostname hosts server servers domain domains db database dbname schema table bucket buckets container project app application name names
    namespace cluster stage env environment region zone location service services image images tag release branch repo repository registry queue
    topic stream index collection keyspace channel prefix suffix model provider driver engine adapter backend mode type kind class role user
    username account org organization team tenant workspace site store profile target dataset warehouse lake catalog crate package module function
    lambda worker job pipeline theme locale lang language timezone tz platform arch os distro version runtime stack instance size tier plan group
    network vpc subnet dir directory path file root home folder url uri endpoint origin origins issuer realm audience connection client policy
    scope scopes algorithm format level strategy plugin preset agent id ids slug
""".split())


# cairn-trails-71c2e: words and the short tail Firebase and Google Cloud add
_GOOGLE_PROJECT = re.compile(r"^[a-z]{3,20}(?:-[a-z]{2,20}){0,3}-[0-9a-z]{4,6}$")


def _env_plain(key, value):
    v = value.strip()
    if not v or len(v) > PLAIN_MAX_CHARS or "\n" in v or "://" in v:
        return False
    level = _secret_level(key)
    if re.search(r"tokens", key, re.IGNORECASE) and re.search(r"(?:^|[_\-])(?:max|min|limit|count|budget|total)(?:[_\-]|$)|^max[A-Z]", key, re.IGNORECASE) \
            and re.match(r"^[0-9]{1,7}$", v):
        return True                       # MAX_TOKENS=4096
    if _HARD_WORD.search(key) or level in (_WEAK, _STRONG, _LOGIN):
        if level == _WEAK and _KEY_PART.findall(key)[-1].lower() in _NAMING_KEY and not _HARD_WORD.search(key):
            return _is_plain_name(v, digits=False)
        return bool((_KEY_FILE_VALUE.match(v) if level == _STRONG else level == _WEAK and _PATH_VALUE.match(v)) and "/" in v and _is_plain_name(re.sub(r"[/.~]", "-", v)))
    if _is_provider_id(key, v):
        return True
    if level == _ABOUT and not (_is_plain_name(v) or _NUMBER_VALUE.match(v) or _AMOUNT.match(v) or _PATH_VALUE.match(v)):
        return False
    if re.search(r"[^A-Za-z0-9 _\-./:,@+*%~$={}()]", v) or _has_token_shape(v):
        return False
    if v[0] in "${<%" and _is_reference(v):
        return False                      # a template to fill in: says nothing
    parts = [p.lower() for p in _KEY_PART.findall(key)]
    if v.lower() in _FLAG_WORDS or _REGION.match(v) or re.match(r"^:[0-9]{2,5}$|^\.{1,2}/?$", v):
        return True
    if not {"user", "username", "login"}.isdisjoint(parts):
        return _is_plain_name(v, digits=False)
    if v[0] == "$" and "/" in v:          # $HOME/.cache/tool
        return all(_reads_as_name(p) for p in re.split(r"[/.]", _REFERENCE_PART.sub("", v)) if p)
    coded = not _CODE_KEY.isdisjoint(parts)
    if _NUMBER_VALUE.match(v):
        return not coded
    if _AMOUNT.match(v) or _VERSION_VALUE.match(v) or _DATE_VALUE.match(v):
        return True
    if "," in v:
        items = [p.strip() for p in v.split(",") if p.strip()]
        return 0 < len(items) <= 12 and all(_env_plain(key, p) for p in items)
    if _net_spans(key + "=" + v):
        return False
    for start, end in reversed(_id_spans(v)):
        v = v[:start] + "id" + v[end:]    # a provider's id inside a name counts as a word
    if re.search(r"\s|@(?!/)|%|=|[{}()$]", v) and not re.match(r"^@[a-z0-9\-]+/[a-z0-9\-]+$", v):
        return False
    if _HOST_VALUE.match(v):
        return True
    if re.match(r"^file:[\w./\-]{1,60}\.(?:db|sqlite3?)$", v):
        return True                       # a database in a local file; noise was ruled out above
    naming = not _NAMING_KEY.isdisjoint(parts)
    if ":" in v:
        return naming and bool(_IMAGE_VALUE.match(v)) and ("/" in v or not {"image", "tag", "container"}.isdisjoint(parts))
    if "/" in v and _PATH_LIKE_VALUE.match(v):
        return all(_reads_as_name(p) for p in re.split(r"[/.]", v) if p)
    if not {"project", "projects", "firebase", "gcp"}.isdisjoint(parts) and _GOOGLE_PROJECT.match(v):
        return True
    if not {"id", "ids", "issue", "ticket", "ref"}.isdisjoint(parts) and re.match(r"^[A-Z]{2,6}-[0-9]{1,5}$", v):
        return True                       # a ticket: PLAT-412
    if naming and not coded:
        return all(_reads_as_name(p) for p in v.split(".")) and any(c.isalpha() for c in v)
    # A key that says nothing about what it holds: a name of one or two parts.
    # Three words in a row are how a passphrase is written.
    return _is_plain_name(v) and sum(1 for p in _PLAIN_PIECES.split(v) if p and not p.isdigit()) <= 2


def _reads_as_name(value):
    """Under a key that names something: `orders-prod`, `postgres15`,
    `gpt-4o-mini`. Not a licence number, not a word with a year glued on."""
    if _is_plain_name(value) or re.match(r"^[0-9]{1,4}$", value):
        return True
    if re.search(r"[^A-Za-z0-9_\-]", value) or _value_is_noise(value):
        return False
    pieces = [p for p in _PLAIN_PIECES.split(value) if p]
    odd = [p for p in pieces if not (p.isalpha() or p.isdigit() or len(p) <= 3)]
    if any(p.isupper() and len(p) >= 3 and not _is_word(p) for p in pieces if p.isalpha()):
        return False
    return len(odd) <= 1 and all(re.match(r"^[a-z]+[0-9]{1,3}[a-z]?$|^[0-9]{1,4}[a-z]{1,5}$", p) for p in odd)


def env_fact(key, value):
    """One EnvVarFact. The value itself is returned only under `plain`."""
    value = value if isinstance(value, str) else ""
    if not value.strip():
        return {"key": key, "shape": "empty"}
    secret = {"key": key, "shape": "secret", "length": len(value)}
    url = parse_url(value, key)
    if url is _UNSURE:
        return secret
    if url is not None:
        fact = {"key": key}
        fact.update(url)
        return fact
    return {"key": key, "shape": "plain", "value": value} if _env_plain(key, value) else secret


# ── scrubbing file text ─────────────────────────────────────────────────────

# Mirrored verbatim from hooks/dashclaw_pretool.py, so a key the live hook
# recognizes is never sent either. Not imported: importing the live hook loads
# .env files and freezes settings taken from the environment.
# hooks/tests/test_repo_digest.py fails if the two drift. Applied with care
# (_edge_sub): a match must start on a word edge, so `register-task-definition`
# is not read as an `sk-` key, and never spans two lines. The hook's
# `password=value` pattern is not repeated here: _pair_spans covers it.
_ACT_SCRUB_PATTERNS = [
    (re.compile(r"oc_live_[A-Za-z0-9_-]+"), "[REDACTED]"),
    # Not after two letters: `describe-task-definition` is not a key.
    (re.compile(r"(?<![A-Za-z]{2})sk-[A-Za-z0-9_-]{10,}"), "[REDACTED]"),
    (re.compile(r"ghp_[A-Za-z0-9]{20,}"), "[REDACTED]"),
    (re.compile(r"Bearer\s+[A-Za-z0-9._-]+", re.IGNORECASE), "Bearer [REDACTED]"),
]
_ACT_MARKERS = ("oc_live_", "sk-", "ghp_", "bearer")     # lower-case substring tests, same order

# Provider-shaped tokens, beyond the mirrored set. One alternation, one pass.
_TOKEN_SHAPES = re.compile("|".join((
    r"(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}(?![A-Za-z0-9])",
    r"gh[pousr]_[A-Za-z0-9]{20,}",
    r"github_pat_[A-Za-z0-9_]{20,}",
    r"glpat-[A-Za-z0-9_\-]{16,}",
    r"xox[abeoprs]-[A-Za-z0-9\-]{10,}",
    r"(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}",
    r"whsec_[A-Za-z0-9]{8,}",
    r"AIza[0-9A-Za-z_\-]{30,}",
    r"eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}(?:\.[A-Za-z0-9_\-]{4,})?",
    r"npm_[A-Za-z0-9]{30,}",
    r"SG\.[A-Za-z0-9_\-]{16,}\.[A-Za-z0-9_\-]{16,}",
    r"dop_v1_[a-f0-9]{32,}",
    r"(?:dckr_pat|shpat|shpss|hf|pypi|flyv1|fo1)[_\-][A-Za-z0-9_\-=.]{16,}",
)))
_ALNUM_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")


def _on_edge(text, start):
    return start == 0 or text[start - 1] not in _ALNUM_CHARS


def _has_token_shape(value):
    """True when a provider-shaped token (or one of the hook's own shapes)
    starts on a word edge anywhere in the value."""
    for pattern in [_TOKEN_SHAPES] + [p for p, _ in _ACT_SCRUB_PATTERNS]:
        for match in pattern.finditer(value):
            if _on_edge(value, match.start()):
                return True
    return False


def _edge_sub(pattern, replacement, text):
    def repl(match):
        if "\n" in match.group(0) or not _on_edge(text, match.start()):
            return match.group(0)
        if " " in match.group(0) and _is_word(match.group(0).split()[-1]):
            return match.group(0)         # "bearer tokens" in a sentence
        return replacement
    return pattern.sub(repl, text)


_PEM_BEGIN = re.compile(r"-----BEGIN ([A-Z0-9 ]{0,40})-----")
_PEM_END = re.compile(r"-----END [A-Z0-9 ]{0,40}-----")
_PEM_MAX_CHARS = 16384


def _scrub_pem(text):
    if "-----BEGIN " not in text:
        return text
    out = []
    pos = 0
    while True:
        begin = _PEM_BEGIN.search(text, pos)
        if not begin:
            break
        end = _PEM_END.search(text, begin.end(), begin.end() + _PEM_MAX_CHARS)
        stop = end.end() if end else min(len(text), begin.end() + _PEM_MAX_CHARS)
        label = begin.group(1)
        # Keep the line shape: a key written on one line (escaped \n inside a
        # string) stays on one line.
        gap = "\n" if "\n" in text[begin.end():stop] else ""
        out.append(text[pos:begin.start()])
        out.append("-----BEGIN %s-----%s%s%s-----END %s-----" % (label, gap, REDACTED, gap, label))
        pos = stop
    out.append(text[pos:])
    return "".join(out)


_STRICT_ASSIGN = re.compile(
    r"""^(?P<head>[ \t]*(?:-[ \t]+)?(?:export[ \t]+|set[ \t]+)?["']?(?P<key>[A-Za-z_][A-Za-z0-9_.\-]*)["']?[ \t]*[=:][ \t]*)(?P<rest>.*)$""")


def _strict_spans(text):
    """Line by line, treat every `key = value` as an env file would be: a value
    stays only when it is plain, a URL is rebuilt without its credentials,
    anything else is blanked. For env templates and for settings files that git
    ignores, where a real secret is likeliest."""
    spans = []
    base = 0
    for line in text.split("\n"):
        here = base
        base += len(line) + 1
        m = _STRICT_ASSIGN.match(line)
        if not m or line.lstrip().startswith(("#", "//", ";")):
            continue
        start = m.start("rest")
        got = _string_at(line, start)
        if got:
            start, end = got[0], got[1]
        else:
            comment = re.search(r"(?<!\s)\s+#", line[start:])
            end = start + comment.start() if comment else len(line.rstrip())
            if line[end - 1:end] == ",":
                end -= 1
        value = line[start:end]
        if not value or (not got and value[0] in "[{(|>&*!") or _is_reference(value):
            continue
        spans.extend(_strict_value(m.group("key"), value, here + start, here + end))
    return spans


def _strict_value(key, value, start, end):
    if key in ("secretKey", "key", "name") and _names_a_secret_constant(value):
        return []                         # the name of an entry, not the entry
    fact = env_fact(key, value)
    if fact["shape"] == "url":
        shown = _format_url(fact)
        return [(start, end, shown)] if shown != value.strip() else []
    return [(start, end, REDACTED)] if fact["shape"] == "secret" else []


def scrub_text(text, strict=False, known=frozenset(), prose=False, seen=frozenset()):
    """File text with secrets blanked. Four nets, in this order:

      1. whole blocks: PEM bodies, Kubernetes Secret documents
      2. position: any literal paired with a name that says secret, in text, in
         JSON and YAML, in commands, in the login part of an address; with
         `strict`, every value that env_fact would not show
      3. personal data, and with `prose` the literals beside credential words
      4. every remaining token of 8 or more characters that reads as generated

    `known` holds provider ids established elsewhere (public_ids); `seen` holds
    names that configuration files sent before already use."""
    if not text:
        return text
    _WALKED[0] = 0
    text = _scrub_pem(text)
    text = _scrub_k8s_secrets(text)
    low = text.lower()
    for (pattern, replacement), marker in zip(_ACT_SCRUB_PATTERNS, _ACT_MARKERS):
        if marker in low:
            text = _edge_sub(pattern, replacement, text)
    text = _edge_sub(_TOKEN_SHAPES, REDACTED, text)

    spans = list(_url_spans(text)) if "://" in text or "@" in text else []
    spans.extend(_pair_spans(text))
    spans.extend(_command_spans(text))
    spans.extend(_personal_spans(text))
    scalars = None
    if text.lstrip()[:1] in "{[":
        scalars = _json_scalars(text)
    if scalars is None and not prose and _looks_like_yaml(text):
        scalars = _yaml_scalars(text)
    if scalars is not None:
        spans.extend(_scalar_spans(text, scalars, strict))
    if strict:
        entries = set((s, e) for s, e, key, above, _, _ in scalars or () if key and _names_an_entry(above, key.lower(), text[s:e]))
        spans.extend(span for span in _strict_spans(text) if span[:2] not in entries)
    if prose:
        spans.extend(_prose_spans(text, seen))
    text = _blank(text, spans)
    return _blank(text, _net_spans(text, known) + _phrase_spans(text))


# ── reading ─────────────────────────────────────────────────────────────────

def _full(root, rel):
    return os.path.join(root, *rel.split("/"))


def _resolved(root, root_real, rel):
    """The path a tracked name really leads to, relative to the checkout, or
    None when it leaves it: a link, or a file under a linked folder, is judged
    by what it points at, never by what it is called."""
    if "\ufffd" in rel or "\0" in rel:
        return None
    try:
        real = os.path.realpath(_full(root, rel))
    except (OSError, ValueError):
        return None
    if real == root_real or not _inside(real, root_real):
        return None
    inner = real[len(root_real.rstrip(os.sep)) + 1:]
    return inner.replace(os.sep, "/") if os.sep != "/" else inner


def _read_bytes(root_real, rel, limit):
    """(bytes read, file size) of a regular file at a path _resolved gave, or
    None. A link put there in the meantime is not followed."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        handle = os.open(_full(root_real, rel), flags)
    except (OSError, ValueError):
        return None
    try:
        info = os.fstat(handle)
        if not stat.S_ISREG(info.st_mode):
            return None
        with os.fdopen(os.dup(handle), "rb") as stream:
            return stream.read(limit), info.st_size
    except (OSError, ValueError):
        return None
    finally:
        os.close(handle)


def _decode(raw):
    """Text of a file, or None when it is binary."""
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        try:
            return raw.decode("utf-16").replace("\r\n", "\n")
        except UnicodeError:
            return None
    if b"\0" in raw[:8192]:
        return None
    if raw.startswith(b"\xef\xbb\xbf"):
        raw = raw[3:]
    text = raw.decode("utf-8", "replace")
    if text.count("\ufffd") > max(8, len(text) // 20):
        return None
    return text.replace("\r\n", "\n")


def _read_text(root_real, rel, cap=FILE_CAP_BYTES):
    """(text, truncated) with the text NOT yet scrubbed, or None."""
    got = _read_bytes(root_real, rel, cap + FILE_READ_SLACK + 1)
    if got is None:
        return None
    raw, size = got
    text = _decode(raw)
    if text is None:
        return None
    return text, (size > len(raw))


def _drop_partial_tail(text):
    """Cut back to the last line end (or the last space on a one-line file), so
    a token the cut went through is dropped whole instead of left in half."""
    cut = text.rfind("\n")
    if cut >= 0:
        return text[:cut + 1]
    return re.sub(r"\S*$", "", text)


def _cap_text(text, read_cut, cap=FILE_CAP_BYTES):
    """(text, truncated). Applied AFTER scrubbing: a redaction changes lengths,
    and the scrubber must see a token whole before the cap can split it."""
    truncated = bool(read_cut)
    if read_cut:
        text = _drop_partial_tail(text)
    if len(text) > cap:
        text = _drop_partial_tail(text[:cap])
        truncated = True
    return text, truncated


# ── tree ────────────────────────────────────────────────────────────────────

def _tree_summary(root, tracked):
    top_files = set()
    dirnames = set()
    for path in tracked:
        cut = path.rfind("/")
        if cut < 0:
            top_files.add(path)
        else:
            dirnames.add(path[:cut])
    top_dirs = set()
    dirs = set()
    for name in dirnames:
        parts = name.split("/", TRACKED_DIR_DEPTH)[:TRACKED_DIR_DEPTH]
        top_dirs.add(parts[0])
        acc = ""
        for part in parts:
            acc = part if not acc else acc + "/" + part
            dirs.add(acc)
    # A submodule is one index entry that is a directory on disk.
    if len(top_files) <= MAX_TRACKED_TOP * 2:
        for name in list(top_files):
            try:
                if os.path.isdir(_full(root, name)) and not os.path.islink(_full(root, name)):
                    top_files.discard(name)
                    top_dirs.add(name)
            except (OSError, ValueError):
                pass
    top = sorted(d + "/" for d in top_dirs)[:MAX_TRACKED_TOP]
    top += sorted(top_files)[:max(0, MAX_TRACKED_TOP - len(top))]
    shallow_first = sorted(dirs, key=lambda d: (d.count("/"), d))[:MAX_TRACKED_DIRS]
    return sorted(top), sorted(shallow_first)


def _real_tracked_dirs(tracked):
    """Directories holding at least one tracked file that is not a placeholder."""
    direct = set()
    for path in tracked:
        cut = path.rfind("/")
        if cut > 0 and path[cut + 1:] not in _PLACEHOLDER_NAMES:
            direct.add(path[:cut])
    closure = set()
    for name in direct:
        while name and name not in closure:
            closure.add(name)
            name = name.rpartition("/")[0]
    return closure


def _is_heavy(root, rel_dir):
    name = rel_dir.rstrip("/").rpartition("/")[2]
    if name in HEAVY_DIR_NAMES or name.endswith(".egg-info"):
        return True
    try:
        return os.path.isfile(os.path.join(_full(root, rel_dir.rstrip("/")), "pyvenv.cfg"))
    except (OSError, ValueError):
        return False


def _is_junk(rel, is_dir):
    name = rel.rstrip("/").rpartition("/")[2]
    if is_dir:
        return name in HEAVY_DIR_NAMES or name.endswith(".egg-info")
    low = name.lower()
    dot = low.rfind(".")
    return low in _JUNK_FILE_NAMES or (dot > 0 and low[dot:] in _JUNK_FILE_EXTS)


def _measure_dir(root, rel_dir, cap, max_depth, budget, loose=None, per_dir=None):
    """(files, bytes) under one directory by a bounded breadth-first look.

    Stops after `cap` directory entries, reads at most `per_dir` entries of
    any one directory, never follows a link, never enters a nested .git. Both
    numbers are lower bounds once a cap is hit. When `loose` is a list,
    shallow file paths are appended to it (bounded) so whitelisted and env
    files inside an untracked directory are still found."""
    files = 0
    size = 0
    seen = 0
    collected = 0
    queue = collections.deque([(rel_dir.rstrip("/"), 0)])
    while queue and seen < cap and budget[0] > 0:
        rel, depth = queue.popleft()
        take = min(cap - seen + 1, per_dir or cap + 1)
        try:
            with os.scandir(_full(root, rel)) as listing:
                entries = sorted(itertools.islice(listing, take), key=lambda e: e.name)
        except (OSError, ValueError):
            continue
        for entry in entries:
            seen += 1
            budget[0] -= 1
            if seen > cap or budget[0] <= 0:
                break
            try:
                if entry.is_dir(follow_symlinks=False):
                    if entry.name != ".git" and (max_depth is None or depth < max_depth):
                        queue.append((rel + "/" + entry.name, depth + 1))
                    continue
                files += 1
                size += entry.stat(follow_symlinks=False).st_size
            except (OSError, ValueError):
                continue
            if loose is not None and collected < LOOSE_PATHS_PER_DIR and len(loose) < LOOSE_PATHS_TOTAL:
                path = rel + "/" + entry.name
                if path.count("/") < LOOSE_PATH_DEPTH:
                    loose.append(path)
                    collected += 1
    return files, size


def _untracked_present(root, others, tracked, started):
    """(entries, loose file paths) from git's list of what it does not track.

    `others` is already collapsed by git to the top-most untracked directory.
    Two things are added here. Flood control: a directory that only keeps a
    placeholder (`uploads/.gitkeep`) and holds many untracked children becomes
    one entry for the directory; any other parent keeps a bounded number of
    children. And sizes, by a bounded look."""
    real_dirs = _real_tracked_dirs(tracked)
    by_parent = collections.OrderedDict()
    loose = []
    for path in others[:MAX_OTHERS_READ]:
        if "\ufffd" in path:
            continue
        is_dir = path.endswith("/")
        clean = path.rstrip("/")
        if not clean:
            continue
        if not is_dir:
            loose.append(clean)       # every loose file is a whitelist / env candidate
        by_parent.setdefault(clean.rpartition("/")[0], []).append((clean, is_dir))

    plain = []          # (rel, is_dir, children or None)
    for parent, children in by_parent.items():
        limit = ROOT_UNTRACKED_PER_PARENT if not parent else UNTRACKED_PER_PARENT
        if len(children) <= limit:
            plain.extend((rel, is_dir, None) for rel, is_dir in children)
        elif parent and parent not in real_dirs:
            plain.append((parent, True, children))
        else:
            children.sort(key=lambda c: (
                not (not c[1] and _env_candidate(c[0])), _is_junk(c[0], c[1]), not c[1], c[0]))
            plain.extend((rel, is_dir, None) for rel, is_dir in children[:limit])

    def rank(item):
        rel, is_dir, _ = item
        depth = rel.count("/")
        if not is_dir and _env_candidate(rel) == 2:
            tier = 0                  # an untracked env file is never crowded out
        elif depth == 0:
            tier = 1
        else:
            tier = 3 if _is_junk(rel, is_dir) else 2
        return (tier, depth, not is_dir, rel)

    plain.sort(key=rank)
    budget = [UNTRACKED_WALK_BUDGET]
    found = []                        # shallow files seen inside untracked directories
    entries = []
    for rel, is_dir, children in plain[:MAX_UNTRACKED]:
        late = time.monotonic() - started > UNTRACKED_SOFT_SECONDS
        files = 0
        size = 0
        if children is not None:
            for child, child_is_dir in children[:UNTRACKED_COUNT_CAP]:
                if child_is_dir:
                    got = _measure_dir(root, child, 50 if late else UNTRACKED_COUNT_CAP // 4, None, budget, found)
                    files += got[0]
                    size += got[1]
                else:
                    try:
                        size += os.lstat(_full(root, child)).st_size
                        files += 1
                    except (OSError, ValueError):
                        pass
        elif is_dir:
            if _is_heavy(root, rel):
                files, size = _measure_dir(root, rel, 50 if late else HEAVY_COUNT_CAP, HEAVY_WALK_DEPTH, budget,
                                           per_dir=HEAVY_PER_DIR)
            else:
                files, size = _measure_dir(root, rel, 50 if late else UNTRACKED_COUNT_CAP, None, budget, found)
        else:
            try:
                size = os.lstat(_full(root, rel)).st_size
                files = 1
            except (OSError, ValueError):
                continue
        entries.append({"path": rel + "/" if is_dir else rel, "dir": bool(is_dir), "files": files, "bytes": size})
    entries.sort(key=lambda e: e["path"])
    return entries, loose + found


def _walk_tree(root):
    """Not a repository: a bounded breadth-first walk stands in for git.
    Heavy directories are reported, not entered. (files, heavy directories)."""
    files = []
    heavy = []
    seen = 0
    queue = collections.deque([("", 0)])
    while queue and seen < WALK_MAX_ENTRIES:
        rel, depth = queue.popleft()
        try:
            with os.scandir(_full(root, rel) if rel else root) as listing:
                entries = sorted(itertools.islice(listing, WALK_MAX_ENTRIES - seen + 1), key=lambda e: e.name)
        except (OSError, ValueError):
            continue
        for entry in entries:
            seen += 1
            if seen > WALK_MAX_ENTRIES:
                break
            path = rel + "/" + entry.name if rel else entry.name
            try:
                if entry.is_dir(follow_symlinks=False):
                    if entry.name == ".git":
                        continue
                    if _is_heavy(root, path):
                        heavy.append(path)
                    elif depth < WALK_MAX_DEPTH:
                        queue.append((path, depth + 1))
                    continue
            except (OSError, ValueError):
                continue
            files.append(path)
    return files, heavy


# ── whitelisted files ───────────────────────────────────────────────────────

def _is_env_template(low):
    if not (low.startswith((".env", "env.", "env-", "env_")) or low.endswith(".env")):
        return False
    return any(word in low for word in _ENV_TEMPLATE_WORDS)


# Nothing in these is read, but for the alias lines of an ssh configuration.
_KEY_FOLDERS = frozenset([".ssh", ".gnupg", ".git"])


def _in_build_folder(path):
    """A script kept in `build/`, a folder that is often generated: not deep,
    and program text only at its top."""
    parts = path.lower().split("/")
    if parts[0] != "build" or len(parts) > 4:
        return False
    return parts[-1].endswith((".sh", ".bash", ".zsh", ".ps1", ".py", ".rb")) or (len(parts) == 2 and ".min." not in parts[-1])


def classify_path(path):
    """The whitelist group of a repository-relative path, or None."""
    cut = path.rfind("/")
    low = (path[cut + 1:] if cut >= 0 else path).lower()
    group = _EXACT.get(low)
    dot = low.rfind(".")
    ext = low[dot:] if dot > 0 else ""
    if group is None and ext and ext not in _INTERESTING_EXTS and not low.startswith(_NAME_PREFIXES):
        return None

    dirs = path.split("/")[:-1]
    depth = len(dirs)
    if depth and not _VENDORED.isdisjoint(dirs):
        return None
    lowdirs = [d.lower() for d in dirs]
    parent = lowdirs[-1] if dirs else ""
    if depth and not _KEY_FOLDERS.isdisjoint(lowdirs):
        return "alias" if (parent, low) == (".ssh", "config") and depth <= 4 else None
    if low.endswith(".site.yml") and lowdirs[-2:] == ["drush", "sites"]:
        return "alias" if depth <= 6 else None

    if group is not None:
        if group == "kustomize" or group == "k8s":
            return group if depth <= 8 else None
        if group == "ignore":
            return group if depth <= 1 else None
        return group if depth <= 4 else None
    in_parent = _IN_PARENT.get((parent, low))
    if in_parent:
        return in_parent if depth <= 4 else None

    if _is_env_template(low) and ext not in _NOT_ENV_EXTS:
        return "envtpl" if depth <= ENV_DEPTH else None

    if ext in (".yml", ".yaml"):
        if lowdirs[-2:] == [".github", "workflows"] or parent in _CI_DIRS or lowdirs[-2:] == [".gitlab", "ci"]:
            return "ci"
        if low in ("action.yml", "action.yaml") and lowdirs[:2] == [".github", "actions"]:
            return "ci"               # a local composite action a workflow calls
        if low.startswith(("docker-compose", "compose")):
            return "container" if depth <= 4 else None
        if low.startswith(("azure-pipelines", "cloudbuild")):
            return "ci" if depth <= 4 else None
        if low.startswith("serverless"):
            return "deploy" if depth <= 4 else None
        if low.startswith("pulumi"):
            return "iac" if depth <= 8 else None
        if low.startswith("taskfile"):
            return "task" if depth <= 4 else None
        if low.startswith((".releaserc", ".goreleaser")):
            return "release"
        if parent == "config" and low.startswith("deploy"):
            return "deploy" if depth <= 4 else None
        if (low.startswith(("hosts", "inventory")) or parent in _INVENTORY_DIRS
                or "group_vars" in lowdirs or "host_vars" in lowdirs):
            return "inventory" if depth <= 6 else None
        if low in ("deploy.yaml", "deploy.yml") and depth == 0:
            return "deploy"
        if low.startswith(("values", "helmfile")) or not _K8S_DIRS.isdisjoint(lowdirs):
            return "k8s" if depth <= 8 else None
        return _config_group(low, ext, lowdirs, depth)
    if ext in (".tf", ".tfvars", ".hcl") or low.endswith(".tfvars.json"):
        if low == ".terraform.lock.hcl":
            return None
        return "iac" if depth <= 8 else None
    if ext == ".mk":
        return "task" if depth <= 4 else None
    if ext == ".toml":
        if low.startswith("fly"):
            return "deploy" if depth <= 4 else None
        return _config_group(low, ext, lowdirs, depth)
    if ext == ".rake":
        return "lang" if lowdirs[-2:] == ["lib", "tasks"] else None
    if ext in (".csproj", ".sln"):
        return "dotnet" if depth <= 4 else None
    if ext == ".ini":
        if low.startswith(("hosts", "inventory")):
            return "inventory" if depth <= 5 else None
        return _config_group(low, ext, lowdirs, depth)
    if low.startswith("dockerfile") or ext == ".dockerfile":
        return "container" if depth <= 4 else None
    if low.startswith("procfile"):
        return "deploy" if depth <= 4 else None
    if low.startswith("jenkinsfile"):
        return "ci" if depth <= 4 else None
    if low.startswith((".releaserc", "release.config.")):
        return "release" if depth <= 2 else None
    if low.startswith("serverless") and ext in (".ts", ".js"):
        return "deploy" if depth <= 4 else None
    if ext == ".rb" and lowdirs[-2:] == ["config", "deploy"]:
        return "deploy"
    if low.startswith("readme") and depth == 0:
        return "readme"
    if ext == ".md":
        if low == "readme.md":
            return "docs" if depth <= 3 else None
        return "docs" if depth == 1 and lowdirs[0] in ("docs", "doc") or (depth == 0 and _DOC_NAMES.match(low)) else None
    if ext == ".gemspec":
        return "lang" if depth <= 2 else None
    if ext == ".go":
        return "task" if parent == "magefiles" and depth <= 3 and not low.endswith("_test.go") else None
    if ext == ".py" and "dags" in lowdirs[-2:] and depth <= 4 and low != "__init__.py":
        return "dag"
    if ext == ".php":
        return "script" if lowdirs[-3:] == ["app", "console", "commands"] else None
    if ext == ".rst" or ext == ".txt":
        return "docs" if _DOC_NAMES.match(low) and (depth == 0 or (depth == 1 and lowdirs[0] in ("docs", "doc"))) else None
    if not ext and (low.startswith("inventory") or parent in _INVENTORY_DIRS
                    or (low == "hosts" and ("ansible" in lowdirs or depth == 0))):
        return "inventory" if depth <= 5 else None
    if ext in _SCRIPT_EXTS or (not ext and not low.startswith(".")):
        if depth == 0:
            return "script" if ext in _ROOT_SCRIPT_EXTS else None
        if depth <= 5 and not _SCRIPT_DIRS.isdisjoint(lowdirs[:3]):
            return "script"
        if ext in _ROOT_SCRIPT_EXTS and "jobs" in lowdirs[:3] and depth <= 5:
            return "script"
        if ext in _SCRIPT_EXTS and _in_build_folder(path):
            return "script"           # build/ship.ps1; tracked files only
        if ext == ".py" and lowdirs[-2:] == ["management", "commands"] and low != "__init__.py":
            return "script"
        if ext in (".py", ".rb") and parent in ("settings", "environments") and depth <= 4:
            return "config"           # Django settings modules, Rails environments
        return None
    return _config_group(low, ext, lowdirs, depth)


def _config_group(low, ext, lowdirs, depth):
    if ext not in _CONFIG_EXTS:
        return None
    if low.startswith(("appsettings", "application")) and depth <= 5:
        return "config"               # .NET appsettings.*.json, Spring application-*.yml
    if 0 < depth <= 4 and not _CONFIG_DIRS.isdisjoint(lowdirs[:2]):
        return "config"
    if depth == 0 and ext in (".toml", ".yml", ".yaml") and not low.startswith("."):
        return "probe"                # read only when it maps names to places
    return None


def _spread(paths):
    """Round-robin across parent directories, shallow first, so a cap keeps
    something from every environment folder instead of the first one whole."""
    by_dir = collections.OrderedDict()
    for path in sorted(paths, key=lambda p: (p.count("/"), p)):
        by_dir.setdefault(path.rpartition("/")[0], []).append(path)
    out = []
    index = 0
    while True:
        added = False
        for items in by_dir.values():
            if index < len(items):
                out.append(items[index])
                added = True
        if not added:
            return out
        index += 1


def _order_group(group, paths):
    if group == "config":
        return _spread(paths)
    if group in ("k8s", "kustomize"):
        values = [p for p in paths if p.rpartition("/")[2].lower().startswith(("values", "kustomization"))]
        chosen = set(values)
        rest = [p for p in paths if p not in chosen]
        return _spread(values) + _spread(rest)
    if group == "iac":
        def tier(path):
            low = path.lower()
            name = low.rpartition("/")[2]
            base = 0 if (".tfvars" in name or name.startswith("pulumi")) else (
                1 if name in ("backend.tf", "main.tf", "providers.tf", "provider.tf", "versions.tf", "terragrunt.hcl") else 2)
            return base + (3 if "/modules/" in "/" + low else 0)
        tiers = collections.OrderedDict()
        for path in sorted(paths, key=tier):
            tiers.setdefault(tier(path), []).append(path)
        out = []
        for items in tiers.values():
            out.extend(_spread(items))
        return out
    if group == "readme":
        order = {"readme.md": 0, "readme": 1, "readme.rst": 2, "readme.txt": 3, "readme.markdown": 4}
        return sorted(paths, key=lambda p: (order.get(p.lower(), 9), p))
    if group == "docs":
        agents = ("agents.md", "claude.md", "contributing.md")
        return sorted(paths, key=lambda p: (
            p.rpartition("/")[2].lower() not in agents or "/" in p,
            not _DOC_HINT.search(p), p.count("/"), p))
    return sorted(paths, key=lambda p: (p.count("/"), p))


def _ignored_paths(root, paths):
    """Which of these untracked paths git ignores (one call, only when asked)."""
    if not paths:
        return set()
    raw = _git(root, ["check-ignore", "-z", "--stdin"], data="\0".join(paths).encode("utf-8", "replace"),
               ok_codes=(0, 1), timeout=4.0)
    return set(paths) if raw is None else set(_split_z(raw))   # no answer: treat them all as ignored


_PROSE_GROUPS = frozenset(["docs", "readme"])
_SEEN_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_.\-]{2,60}[A-Za-z0-9]")


def _link_is_fair(group, path, real, named_by_manifest):
    """A link is read only when its target would be read under its own name, or
    is a script a manifest names."""
    if _env_like(real):
        return group == "envtpl" and classify_path(real) == "envtpl"
    if classify_path(real):
        return True
    return named_by_manifest and group == "script" and not _SENSITIVE_PATH.search(real)


# Files of which only named facts are sent, rebuilt from checked pieces.

_FACT_ADDRESS = re.compile(
    r"^(?:([a-z][a-z0-9+.\-]{1,20})://)?(?:([^@/\s]{1,64})@)?([A-Za-z0-9_](?:[A-Za-z0-9_.\-]{0,190}[A-Za-z0-9])?)(?::([0-9]{1,5}))?(?::?(~?/[^\s?#]*))?$")
_FACT_PATH = re.compile(r"^(?:~|\.{1,2})?/?[A-Za-z0-9_.\-]+(?:/[A-Za-z0-9_.\-]+)*/?$")
_WP_KEYS = ("ssh", "http", "url", "path", "user")
_DRUSH_KEYS = ("host", "user", "root", "uri")


def _fact_address(value, known):
    """`user@host:port/path` with only a plain login, or None."""
    m = _FACT_ADDRESS.match(value.strip().rstrip("/") or "-")
    if not m:
        return None
    scheme, login, host, port, path = m.groups()
    login = (login or "").partition(":")[0]
    out = (scheme + "://" if scheme else "") + (login + "@" if login and _is_login_name(login) else "") + host
    out += (":" + port if port else "") + (path if path and _FACT_PATH.match(path) else "")
    return _blank(out, _net_spans(out, known), "REDACTED")


def _alias_facts(path, text, known):
    """Alias words with their host, user and path from a WP-CLI, Drush or ssh
    configuration. Every other line comes back empty, so line numbers hold."""
    lines = text.split("\n")
    out = [""] * len(lines)
    low = path.lower()
    if not low.endswith(".yml"):
        for index, line in enumerate(lines):
            m = re.match(r"^[ \t]*(Host|HostName|User|Match)(?:[ \t]+|[ \t]*=[ \t]*)(\S.*)$", line, re.IGNORECASE)
            if not m:
                continue
            word = m.group(1).lower()
            if word == "match":
                out[index] = "Host *"     # what follows belongs to no alias
            elif word == "host":
                names = [n for n in m.group(2).replace("\"", "").split() if re.match(r"^[A-Za-z0-9_.*?!\-]{1,80}$", n) and not _value_is_noise(n)]
                out[index] = "Host " + (" ".join(names) or "*")
            else:
                value = m.group(2).strip().strip("\"")
                fact = _fact_address(value, known) if word == "hostname" else (value if _is_login_name(value) else None)
                if fact:
                    out[index] = "  %s %s" % ("HostName" if word == "hostname" else "User", fact)
        return "\n".join(out)
    wp = low.rpartition("/")[2].startswith("wp-cli")
    keys = _WP_KEYS if wp else _DRUSH_KEYS
    opened = {}
    for index, line in enumerate(lines):
        m = re.match(r"^[\"']?(@?[A-Za-z0-9_.\-]{1,80})[\"']?[ \t]*:", line)
        if m and not _value_is_noise(m.group(1)):
            opened.setdefault(m.group(1), index)
    grouped = collections.OrderedDict()
    for start, end, key, above, _, _ in _yaml_scalars(text):
        if len(above) != 1 or key not in keys or above[0] not in opened or (wp and not above[0].startswith("@")):
            continue
        value = text[start:end]
        if key == "user":
            fact = value if _is_login_name(value) else None
        elif key in ("path", "root"):
            fact = value if _FACT_PATH.match(value) and not _value_is_noise(value) else None
        else:
            fact = _fact_address(value, known)
        if fact:
            grouped.setdefault(above[0], []).append((text.count("\n", 0, start), key, fact))
    for name, found in grouped.items():
        at = opened[name]
        if any(line <= at for line, _, _ in found):
            out[at] = "%s: {%s}" % (json.dumps(name), ", ".join("%s: %s" % (k, json.dumps(v)) for _, k, v in found))
            continue
        out[at] = json.dumps(name) + ":"
        for line, key, fact in found:
            out[line] = "  %s: %s" % (key, json.dumps(fact))
    return "\n".join(out)


def _mcp_facts(text, known):
    """Which tool servers a project starts: names, command names, hosts and
    provider project ids. Arguments, headers and variables are not sent."""
    try:
        parsed = json.loads(text)
    except ValueError:
        return None
    servers = {}
    if isinstance(parsed, dict):
        servers = parsed.get("mcpServers") or parsed.get("servers") or {}
    out = {}
    for name, entry in (servers.items() if isinstance(servers, dict) else ()):
        if not isinstance(entry, dict) or not re.match(r"^[A-Za-z0-9 _.@/\-]{1,80}$", name) or _value_is_noise(name) or _EMAIL.search(name):
            continue
        fact = {}
        command = entry.get("command")
        if isinstance(command, str):
            command = re.split(r"[\\/]", command.strip().split(" ")[0])[-1]
            if command.lower() in _COMMAND_WORDS or _is_plain_name(command, digits=False):
                fact["command"] = command
        whole = json.dumps(entry, ensure_ascii=False)
        hosts = []
        for m in _URL_START.finditer(whole):
            run = _URL_RUN.match(whole, m.end(), min(len(whole), m.end() + _URL_MAX))
            address = parse_url(m.group(0) + run.group(0)) if run else None
            if address and address is not _UNSURE and address["host"] and "$" not in address["host"] and address["host"] not in hosts:
                hosts.append(address["host"])
        if hosts:
            fact["hosts"] = hosts[:10]
        ids = sorted(i for i in public_ids(whole + "\n" + "\n".join(_mcp_flags(entry))) | set(k for k in known if k in whole))
        if ids:
            fact["ids"] = ids[:10]
        out[name] = fact
    return json.dumps({"mcpServers": out}, indent=2, sort_keys=True) + "\n"


def _mcp_flags(entry):
    """The argument list as command text, so `"--project-ref", "x"` reads as
    a flag with its value."""
    args = entry.get("args")
    return [" ".join(a for a in args if isinstance(a, str))] if isinstance(args, list) else []


_IDS_FILES = 260
_IDS_ENV_FILES = 12
_IDS_SECONDS = 1.5
_IDS_OF = {}                              # checkout -> the ids its files establish


def _established_ids(root, root_real, groups, paths, ignored):
    """(ids, paths read): the provider ids of every file that may be packed
    and of the env files, whose addresses are sent as facts."""
    started = time.monotonic()
    ids = set()
    asked = set()
    wanted = []
    for group in sorted(groups, key=lambda g: (_GROUPS[g][0], g)):
        wanted.extend(_order_group(group, groups[group])[:_GROUPS[group][1]])
    wanted = wanted[:_IDS_FILES] + [p for p in paths if _env_like(p)][:_IDS_ENV_FILES]
    for path in wanted:
        if time.monotonic() - started > _IDS_SECONDS:
            break
        real = _resolved(root, root_real, path)
        if real is None or real in asked or (path in ignored and not _env_like(path)) or _KEY_MATERIAL.search(real.rpartition("/")[2]):
            continue
        got = _read_text(root_real, real)
        if got is None:
            continue
        asked.add(real)
        ids |= public_ids(got[0]) | host_names(got[0])
    _IDS_OF[root_real] = frozenset(ids)
    return ids, asked


def repository_ids(root):
    """The provider ids the files of a checkout establish, for a text about it
    that is scrubbed on its own (a recorded command). Worked out once."""
    try:
        root = os.path.abspath(root)
        root_real = os.path.realpath(root)
        if root_real not in _IDS_OF:
            _IDS_OF[root_real] = frozenset()
            tracked = _split_z(_git(root, ["ls-files", "-z"], timeout=10.0))
            groups = {}
            for path in tracked[:MAX_TRACKED_PATHS]:
                group = classify_path(path)
                if group:
                    groups.setdefault(group, []).append(path)
            _established_ids(root, root_real, groups, tracked + sorted(os.listdir(root)), set())
        return _IDS_OF[root_real]
    except Exception:
        return frozenset()


def _modules_of(text):
    """The files that `python -m reverse_etl.push_arr` can stand for."""
    out = []
    for module in _PY_MODULE.findall(text):
        stem = module.strip(".").replace(".", "/")
        for prefix in ("", "src/"):
            out.extend((prefix + stem + ".py", prefix + stem + "/__main__.py"))
    return list(collections.OrderedDict.fromkeys(out))


def _readme_text(root, root_real, groups, tracked_set):
    for path in _order_group("readme", groups.get("readme", []))[:1]:
        real = _resolved(root, root_real, path) if path in tracked_set else None
        got = _read_text(root_real, real) if real in tracked_set else None
        if got:
            return got[0]
    return ""


def _collect_files(root, root_real, tracked, tracked_set, loose, is_repo, started, names=frozenset()):
    """DigestFile entries, highest priority group first, inside every cap."""
    groups = {}
    for path in tracked:
        group = classify_path(path)
        if group:
            groups.setdefault(group, []).append(path)
    loose_listed = set()
    for path in loose:
        if path in tracked_set or path in loose_listed:
            continue
        group = classify_path(path)
        if group and group != "alias" and not (group == "script" and _in_build_folder(path)):
            loose_listed.add(path)
            groups.setdefault(group, []).append(path)

    ignored = _ignored_paths(root, sorted(loose_listed)) if is_repo and loose_listed else set()

    files = []
    total = 0
    blob = []
    ids = set()
    seen = frozenset()
    # First every id, then the texts: an id one file establishes stays
    # readable in the files packed before it too.
    ids, asked = _established_ids(root, root_real, groups, tracked + loose, ignored)
    groups.setdefault("script", [])
    ordered = sorted(groups, key=lambda g: (_GROUPS[g][0], g))
    named = set()
    for group in ordered:
        limit = _GROUPS[group][1]
        paths = groups[group]
        ceiling = TOTAL_FILES_BYTES - (README_RESERVE_BYTES if group == "script" else 0)
        if group == "script":
            text = "\n".join(blob)
            named = set(_PATH_TOKEN.findall(text))
            named.update(_modules_of(text))
            listed_already = set()
            for items in groups.values():
                listed_already.update(items)
            extra = []
            for path in tracked:          # tracked only: an ignored file is not read on a mention
                if (path in named and path not in listed_already and not _env_like(path)
                        and not _SENSITIVE_PATH.search(path)):
                    dot = path.rfind(".")
                    ext = path[dot:].lower() if dot > path.rfind("/") else ""
                    if ext in (_REFERENCED_EXTS if "/" in path else _SCRIPT_EXTS):
                        extra.append(path)
            extra.sort(key=lambda p: (not _SCRIPT_NAME_HINT.search(p.rpartition("/")[2]), p.count("/"), p))
            extra = set(extra[:MAX_REFERENCED_EXTRA])
            # A module only the README runs comes last: it takes no other's place.
            late = [p for p in _modules_of(_readme_text(root, root_real, groups, tracked_set))
                    if p in tracked_set and p not in listed_already and p not in extra
                    and not _SENSITIVE_PATH.search(p)][:MAX_REFERENCED_EXTRA - len(extra)]
            # Named by a manifest first (script folders, then the extras), then
            # names that say deploy / release / migrate, then the rest.
            paths = sorted(paths + sorted(extra), key=lambda p: (
                p not in named and p.rpartition("/")[2] not in text,
                p in extra,
                not _SCRIPT_NAME_HINT.search(p.rpartition("/")[2]),
                p.count("/"), p)) + late
        else:
            paths = _order_group(group, paths)
        if group in _PROSE_GROUPS and not seen:
            seen = frozenset(w for f in files for w in _SEEN_NAME.findall(f["content"]))
        taken = 0
        for path in paths:
            if taken >= limit or len(files) >= MAX_FILES:
                break
            if total >= ceiling or time.monotonic() - started > FILES_SOFT_SECONDS:
                break
            base = path.rpartition("/")[2]
            real = _resolved(root, root_real, path)
            if real is None or not _nameable(path):
                continue
            untracked = path in ignored or (real != path and real not in tracked_set)
            if real != path and not _link_is_fair(group, path, real, named_by_manifest=path in named):
                continue
            if group == "alias" and not is_repo or untracked and group in _TRACKED_ONLY_GROUPS:
                continue
            if any(_KEY_MATERIAL.search(p.rpartition("/")[2]) or (group != "envtpl" and _env_candidate(p) == 2) for p in (path, real)):
                continue                      # key material and real env files: never as text
            if group == "dotnet" and not base.lower().endswith(".props"):
                files.append({"path": path, "content": "", "truncated": True})   # the name is the fact
                taken += 1
                continue
            got = _read_text(root_real, real)
            if got is None:
                continue
            text, truncated = got
            if group == "script" and "." not in base and not text.startswith("#!"):
                continue                      # an extensionless file that is not a script
            if _CREDENTIAL_FILE.search(text):
                continue                      # a key file under an innocent name
            if text.startswith(_ANSIBLE_VAULT):
                # Encrypted. That it is a vault is the fact; its body is not sent.
                files.append({"path": path, "content": _ANSIBLE_VAULT + "\n", "truncated": True})
                taken += 1
                continue
            play = group == "probe" and bool(_PLAY_LIST.match(text) and _PLAY_HOSTS.search(text))
            if group == "probe" and not play and not _TARGET_BLOCK.search(text):
                continue
            strict = (group == "envtpl" or (group == "probe" and (untracked or not play))
                      or (group in _STRICT_GROUPS and (untracked or _SENSITIVE_PATH.search(path) is not None
                                                       or _SENSITIVE_PATH.search(real) is not None)))
            if real not in asked:
                ids |= public_ids(text)
            try:
                if group == "alias":
                    content = _alias_facts(real, text, ids | names)
                elif base.lower() in _MCP_FILES:
                    content = _mcp_facts(text, ids)
                else:
                    content = scrub_text(text, strict=strict, known=ids | names, prose=group in _PROSE_GROUPS, seen=seen)
            except Exception:             # a text that breaks the net is not sent
                content = None
            if content is None:
                continue
            content, truncated = _cap_text(content, truncated and group != "alias")
            # Counted as it will travel: JSON escaping is part of the size.
            size = len(json.dumps(content))
            if total + size > ceiling:
                continue                      # too big for what is left; a smaller one may fit
            total += size
            taken += 1
            files.append({"path": path, "content": content, "truncated": bool(truncated)})
            if _GROUPS[group][0] < _GROUPS["script"][0]:
                blob.append(content)
    return files


# ── env files ───────────────────────────────────────────────────────────────

def _env_candidate(path):
    """0 not an env file, 1 maybe (the content must parse as one), 2 by name."""
    low_path = path.lower()
    if "env" not in low_path or path.count("/") > ENV_DEPTH:
        return 0
    dirs = low_path.split("/")
    low = dirs.pop()
    if dirs and not (_VENDORED.isdisjoint(dirs) and _KEY_FOLDERS.isdisjoint(dirs)):
        return 0
    dot = low.rfind(".")
    ext = low[dot:] if dot > 0 else ""
    if low == ".env" or low in (".envrc", ".flaskenv"):
        return 2
    if low.startswith((".env.", ".env-", ".env_")):
        return 0 if ext in _NOT_ENV_EXTS else 2
    if low.endswith(".env") and len(low) > 4:
        return 2
    if low == "env" or low.startswith("env."):
        return 0 if ext in _NOT_ENV_EXTS else 1
    if dirs and dirs[-1] in _ENV_DIRS:
        return 0 if ext in _NOT_ENV_EXTS else 1
    return 0


def _env_like(path):
    """Env candidates plus the dotenv files that do not say `env` in their
    path (`.kamal/secrets`)."""
    strength = _env_candidate(path)
    if not strength and path.startswith(".kamal/secrets") and path.count("/") == 1:
        return 1
    return strength


_ENV_LINE = re.compile(r"^[ \t]*(?:export[ \t]+|set[ \t]+)?([A-Za-z_][A-Za-z0-9_.\-]*)[ \t]*=[ \t]?(.*)$")
_ENV_MAX_CONTINUATION = 400


def parse_env(text):
    """(pairs, assignment lines, other lines) from dotenv text.

    `export KEY=value`, single, double and backtick quotes (a quoted value may
    run over several lines), `#` comments. A line that is not an assignment is
    skipped, and so is one whose key reads as generated: the continuation of a
    multi-line secret must never be taken for a variable name."""
    pairs = collections.OrderedDict()
    assigned = 0
    other = 0
    lines = text.split("\n")
    index = 0
    while index < len(lines):
        line = lines[index]
        index += 1
        stripped = line.strip()
        if not stripped or stripped[0] in "#;" or stripped.startswith("//"):
            continue
        m = _ENV_LINE.match(line)
        if not m:
            other += 1
            continue
        key = m.group(1)
        rest = m.group(2).strip()
        if rest[:1] in ("\"", "'", "`"):
            quote = rest[0]
            close = rest.find(quote, 1)
            while close > 0 and quote == "\"" and rest[close - 1] == "\\":
                close = rest.find(quote, close + 1)
            if close > 0:
                value = rest[1:close]
            else:
                # Opening quote with no close on this line: a multi-line value.
                parts = [rest[1:]]
                look = index
                found = False
                while look < len(lines) and look - index < _ENV_MAX_CONTINUATION:
                    end = lines[look].find(quote)
                    if end >= 0:
                        parts.append(lines[look][:end])
                        found = True
                        look += 1
                        break
                    parts.append(lines[look])
                    look += 1
                if found:
                    index = look
                    value = "\n".join(parts)
                else:
                    value = rest[1:]
        else:
            hash_at = re.search(r"\s#", rest)
            value = rest[:hash_at.start()].rstrip() if hash_at else rest
        if len(key) > MAX_ENV_KEY_CHARS or _value_is_noise(key):
            other += 1
            continue
        assigned += 1
        if key in pairs or len(pairs) < MAX_ENV_VARS:
            pairs[key] = value
    return list(pairs.items()), assigned, other


def _collect_env_files(root, root_real, tracked, tracked_set, loose, tracked_known):
    candidates = {}
    for path in tracked:
        strength = _env_like(path)
        if strength:
            candidates[path] = strength
    for path in loose:
        if path not in candidates:
            strength = _env_like(path)
            if strength:
                candidates[path] = strength
    out = []
    for path in sorted(candidates, key=lambda p: (p.count("/"), p)):
        if len(out) >= MAX_ENV_FILES:
            break
        real = _resolved(root, root_real, path)
        if real is None or not _nameable(path) or (real != path and not _env_like(real)):
            continue
        got = _read_bytes(root_real, real, ENV_READ_BYTES)
        if got is None:
            continue
        text = _decode(got[0])
        if text is None:
            continue
        pairs, assigned, other = parse_env(text)
        if candidates[path] == 1 and (not pairs or assigned < other):
            continue
        out.append({
            "path": path,
            "tracked": bool(tracked_known and path in tracked_set),
            "vars": [env_fact(key[:MAX_ENV_KEY_CHARS], value) for key, value in pairs],
        })
    return out


# ── the digest ──────────────────────────────────────────────────────────────

def _repo_identity(root, is_repo):
    """(name, root_hash). The hash is the workspace id the live hook sends, so
    both sides must follow one rule: the folder that holds the repository's
    common `.git`, which every linked worktree shares. Where the common
    directory is not called `.git` (a submodule, a bare repository with
    worktrees, --separate-git-dir) it is that directory itself, or all
    submodules of one repository would share an id. Outside git, the folder."""
    name = os.path.basename(root.rstrip("\\/")) or root
    path = os.path.realpath(root)
    common = _text(_git(root, ["rev-parse", "--git-common-dir"], timeout=4.0)).strip() if is_repo else ""
    if common:
        common = os.path.realpath(os.path.join(root, common))
        path = common
        if os.path.basename(common) == ".git":
            path = os.path.dirname(common)
            name = os.path.basename(path) or name
    return name, hashlib.sha256(path.encode("utf-8", "replace")).hexdigest()[:16]


def _empty_digest(root, is_repo=False):
    try:
        name, root_hash = _repo_identity(root, is_repo)
    except (OSError, ValueError):
        name, root_hash = os.path.basename(root), hashlib.sha256(root.encode("utf-8", "replace")).hexdigest()[:16]
    return {
        "version": DIGEST_VERSION,
        "collected_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "repo": {
            "name": name[:MAX_NAME_CHARS],
            "root_hash": root_hash,
        },
        "git": {
            "is_repo": False, "default_branch": None, "current_branch": None,
            "branches": [], "remotes": [], "tags": [],
        },
        "tree": {"tracked_top": [], "tracked_dirs": [], "tracked_count": 0, "untracked_present": []},
        "files": [],
        "env_files": [],
    }


def _resolve_root(path):
    """(root, is_repo). The git top level when `path` is inside a work tree
    that actually tracks something under it; otherwise the path itself."""
    top = _text(_git(path, ["rev-parse", "--show-toplevel"], timeout=4.0)).strip()
    if not top:
        return path, False
    top = os.path.realpath(top)
    here = os.path.realpath(path)
    # `core.worktree` in a repository's own settings can name any folder.
    if not _inside(here, top) or not os.path.lexists(os.path.join(top, ".git")):
        return path, False
    if os.path.normcase(top) == os.path.normcase(here):
        return top, True
    # A directory that merely sits under somebody else's repository (a home
    # directory kept in git, say) is not that repository.
    probe = _git(here, ["ls-files", "-z", "--", "."], timeout=4.0)
    if probe:
        return top, True
    return path, False


def _fill(digest, root, is_repo, started):
    root_real = os.path.realpath(root)
    tracked = []
    others = []
    listed = False
    if is_repo:
        out = _git_batch(root, {
            "head": ["symbolic-ref", "-q", "--short", "HEAD"],
            "refs": ["for-each-ref", "--sort=-committerdate", "--format=%(refname)%09%(symref)",
                     "refs/heads", "refs/remotes"],
            "tags": ["for-each-ref", "--sort=-creatordate", "--count=%d" % MAX_TAGS,
                     "--format=%(refname:strip=2)", "refs/tags"],
            "config": ["config", "-z", "--get-regexp", r"^(remote\..*\.url|init\.defaultbranch)$"],
            "tracked": ["ls-files", "-z"],
            "others": ["ls-files", "-z", "--others", "--directory", "--no-empty-directory"],
        })
        try:
            digest["git"] = _git_facts(out)
        except Exception:
            digest["git"]["is_repo"] = True
        if out.get("tracked") is not None:
            listed = True
            named = _split_z(out["tracked"])
            # A name that is not UTF-8 cannot be sent; it still counts as a file.
            tracked = [p for p in named if "\ufffd" not in p]
            others = [p for p in _split_z(out.get("others")) if "\ufffd" not in p]

    tree = digest["tree"]
    loose = []
    if listed:
        tree["tracked_count"] = len(named)
        tracked = tracked[:MAX_TRACKED_PATHS]
        try:
            tree["tracked_top"], tree["tracked_dirs"] = _tree_summary(root, tracked)
        except Exception:
            pass
        try:
            tree["untracked_present"], loose = _untracked_present(root, others, tracked, started)
        except Exception:
            pass
    else:
        # No usable git: the tree is whatever a bounded walk finds, and the
        # heavy directories it would not enter are what is listed as untracked.
        try:
            tracked, heavy = _walk_tree(root)
        except Exception:
            tracked, heavy = [], []
        tree["tracked_count"] = len(tracked)
        try:
            tree["tracked_top"], tree["tracked_dirs"] = _tree_summary(root, tracked)
            budget = [UNTRACKED_WALK_BUDGET]
            for rel in heavy[:MAX_UNTRACKED]:
                files, size = _measure_dir(root, rel, HEAVY_COUNT_CAP, HEAVY_WALK_DEPTH, budget,
                                           per_dir=HEAVY_PER_DIR)
                tree["untracked_present"].append({"path": rel + "/", "dir": True, "files": files, "bytes": size})
        except Exception:
            pass

    # A name can be a secret too (a cache folder named after a token).
    tree["tracked_top"] = [p for p in tree["tracked_top"] if _nameable(p)]
    tree["tracked_dirs"] = [p for p in tree["tracked_dirs"] if _nameable(p)]
    tree["untracked_present"] = [e for e in tree["untracked_present"] if _nameable(e["path"])]

    tracked_set = frozenset(tracked)
    try:
        digest["files"] = _collect_files(root, root_real, tracked, tracked_set, loose, listed, started,
                                         _remote_names(digest["git"]["remotes"]))
    except Exception:
        pass
    try:
        digest["env_files"] = _collect_env_files(root, root_real, tracked, tracked_set, loose, listed)
    except Exception:
        pass


def collect_digest(repo_path):
    """The RepoDigest of one repository as a plain dict. Never raises."""
    started = time.monotonic()
    try:
        path = os.path.abspath(os.fspath(repo_path) if repo_path else os.getcwd())
    except Exception:
        path = str(repo_path)
    if not os.path.isdir(path):
        return _empty_digest(path)
    try:
        root, is_repo = _resolve_root(path)
    except Exception:
        root, is_repo = path, False
    digest = _empty_digest(root, is_repo)
    try:
        _fill(digest, root, is_repo, started)
    except Exception:
        pass
    return digest


# ── vocabulary ──────────────────────────────────────────────────────────────
#
# Words repositories are named with, commonest first in the short list. They
# are also the sample the spelling model in _Speller is learned from.

_COMMON_WORDS = """
    about above access action add added additional after all allow allowed allows already also always an and any api
    append apply are arg args argument arguments array as associated at available back base based be because been
    before being between binary both break build but by cache call called can cannot case change check class clear
    client code com command common complete conditions config contain containing contains content contents context
    continue copy copyright core could count create created creates current custom data date def default define
    defined delete description details different dir directly directory disable do docs documentation does done each
    either else empty encoding end ensure error errors even event example except exception existing exists expected
    fail failed false field fields file files filter find first flag flags following for form format found from full
    function generate generated get github given global group handle has have help here how html http https id if
    ignore implementation implied import in include included includes including index info information init input
    instance instead int internal into invalid io is issues it its join json just keep key keys kind kubernetes
    kustomize last later len length level lib library license like line list load local location log long main make
    map match max may means message method min missing mode modify module more most multiple must name names need
    needed new next no non none not note now null number object of on once one only open option optional options or
    order org original os other otherwise out output over own package parent parse parser part pass passed path
    point possible prefix print process property provide provided public range raw re read ref reference relative
    release remove replace request require required reserved result return returned returns right rights root run
    same see self set should since single size skip so software some sort source spec special specific specified
    specify split src standard start state status still store str strict string strings sub such super support
    supported system table target test tests text than that the their them then there these they this those through
    time to true try two type types under unknown unless up update uri url us use used user uses using utf valid
    value values version versions via want was way we what when where whether which while will with within without
    work would write writing written www you your
"""
_OTHER_WORDS = """
    aab aarch abandon abc ability able abruptly absolute abstract accept accepted accepts according account
    accounting accounts achieve achieved acl acme acquire acquiring across actions active actual actually
    adapted adapter adapters adaptive adding addition addr address adds adguard adheres adjacent adjusted
    adjusts admin adopted advance advanced advances advancing advantage advertise advertised advised
    advisories advisory affects affiliates affinity africa again against agent agents aggregator agnostic
    agreed airbrake airflow akamai aks alembic alert alertmanager alerts algolia algorithm alias alibaba
    almalinux along alpha alpine alternative amazon amazonaws amber ambient ambiguity ambiguous amd america
    amount amplitude analogous analysis analytics analyze analyzed analyzer analyzes analyzing anchors ancient
    android angular animals annoying anonymize anonymous another ansible answering answers anthropic anything
    anyway apac apache apk apollo app appear appears apple applicable applicants application applications
    applied applies appointments appropriate apps appsync appveyor appwrite april arbitrarily arbitrary
    archive archives argocd argparse argv arising arm around arp articles artifact artifacts artisan ascii
    asia assemble assembly assert asset assets assign assigned assistant assume assumed assumes astro async
    asyncapi athena atomics attached attaches attachment attacks attempt attempts attr attribute attributes au
    aud audio audit audits augment augments august aurora australia auth auth0 authentication author
    authorization authors auto autocrlf automatically autoprefixer autumn auxiliary avatar avoid avro awaited
    aware aws axios azure babel backblaze backend backfill backup backups backward backwards bad bakery
    balance bar barrier basename basic basis basket bastion batch bazelisk beam bear become becomes bedrock
    begin beginning behavior below benchmarks beneath benefit benefits best beta better big bigdecimal
    bigquery billing bin bind binding birch birthday bit bitbucket bitnami bitrise bits bitwise black blade
    blank blazing blindly blob block blocks blue body boilerplate book booking bookings bookworm bool boolean
    bootstrap bot bottleneck bound braintree branch brazil breadth brevity brew broadcasts broken broker
    brokerage browserslist bsd btn bubbled bucket buckets budgets buf buffer bug bugfixes bugs bugsnag
    bugzilla builder buildkit buildkite builds built builtin bullseye bundle bundler buster byte bytes cached
    cad caddy cafe california callable callback caller calling calls campaigns campus canada canary candidates
    canonical capacitor capacity capistrano capital capture care cargo carriage carried carrier carries cart
    cases cassandra cast catalog catalogue catch category cause caused caveats cedar ceiling celery celerybeat
    centos central certain certbot cfg chai chain changed changelog changeme changes changeset changesets
    changing char character characters chargebacks chars chat checked checking checkout checks chef chf child
    children choice choices choose chrome chromium chunk cidr ciphers circleci circuit circular circumflex
    circumvent city cjs claimed claims clamped classes classroom claude clause clean cleanly cleanup clerk cli
    clickhouse clinic clipboard clipped clippy clobber clojure clone close closed closing cloud cloudamqp
    cloudbuild cloudfare cloudflare cloudflared cloudformation cloudfront cloudinary cloudinit cloudrun
    cloudsql cloudtrail cloudwatch cls cmd coalesce coalesced cobra cockroach cockroachdb cocoapods codecov
    codemagic codes coding coerced coerces coercion coffeescript cognito collect collection collections
    collector colon color column combined come comes comma commands comment comments commit commitlint compare
    comparison compatibility compatible compile compiled compiler completed complex compliance component
    components compose composer compute concise conda condition conf configuration configure configured
    conflict connect connection consider considered consistent console const constant constants construct
    constructor consul consumer contained container containerd contentful contoso contract contracts
    contributors control convenience conversion convert converted converter converts convex cookiejar cookies
    coordinator copied copies copper copying cordova correct correctly corresponding corrupt corrupted cors
    cosmos cosmosdb couchbase couchdb counter coupon courier courses courtesy coverage coveralls cowboy cpu
    craft crashed crashes crates crawler crawlers creating creation credo criterion cron crontab cross crypto
    crystal csp csrf csv currency currently cursors customer customers cypress daemons dagster daily damages
    dart dashboard dashboards dashclaw databricks datadog dataflow dataproc day dayjs db dbt de deadbeef deal
    debian debug debugging december decided decides decimal decimals decipher decode deepest deepwiki defaults
    defines definition definitions degrade degrees del delayed deleted delta dependabot dependencies
    dependency depending depends deploy deployed deployer deploying deployment deployments deprecated
    deprecation deps depth derived desc describe described describing deserializer desired desktop despite
    dest destination destroy destroys desugar detailed detect detected determine determined determines dev
    devcontainer development dhcp diagnose diagnosis diagnostic diagnostics diagonal diagram dialyzer diamond
    dict dictionary did diff difference digest digit digital digitalocean direct directories directus dirname
    disabled discard disclaimer discord discount discuss discussed disk dispatch dispatcher display disrupt
    dist distribute distributed distribution distroless django dkr dlq dns doc dock docker dockerfile
    dockerhub doctrine document documentdb documents doing dokku domain doorbell dot double dovecot down
    downloads dragons dramatiq drawing drift drizzle drop dropped drupal drush dublin duckdb due dump
    duplicate during dynamic dynamo dynamodb eagle earlier early easier east echo eclipse ecr ecs ecto edge
    edit editorial editors effect efficiency efficient efforts egress eight eks elapsed elapses elasticache
    elasticsearch element elements elif eligible elixir ellipsis elliptic eloquent email embedded emea emit
    emitted emphasis employees emulator emulators enable enabled encode encoded encountered encrypted
    encryption endian endpoint ends enforcing engine english enough enrollment ensures enter entire entity
    entries entry enum env environ environment envoy envoyer eof ephemeral epilogue episodes episodic epsilon
    equal equivalent ergonomic erlang err errno erroneous esbuild escape eslint eslintrc etc etl eu euclidean
    eur europe eval evaluate evaluates evaluator evening eventbridge events ever every everything exact
    exactly examples exceptions exchange exclude exclusive exec executable execute execution exercise
    exercises exercising exhaust exist exit exogenous exp expand expect expired expiring explicit explicitly
    expo export exporter exports express expression expressions ext extend extended extends extension
    extensions external extra extract extranet eyeballs eyebrow eyebrows facility factory failover fails
    failure falcon fall fallback familiar families fargate farm fast fastapi faster fastify fastlane fastly
    fatal favorite feature features february federal fedora feed fern fetch few filament filename fill final
    finally finish finished firebase firebaseapp firefox firestore firewall fitness five fivetran fix fixed
    fixtures flake flamegraph flask flavors fleet flexible flink flipped float floor fluentbit fluentd flush
    flutter flux fluxcd fly flyway flywheel fmt fn focal follow followed follows foo footgun forbids force
    forcibly forest forex forge formats formatted formatter forms forward forwarder four fox fr fragile
    fragment frame france frankfurt fraud free freight freshly freshness friday friendly friends frontend
    frozenset ftp fulfills fully func functionality functions further future fuzzing gallery game games gamma
    garbage garden gateway gatsby gbp gcp gcr gemfile gemspec gen general generates generating generator
    generic genuine geographic geography geometric geometry germany getattr gets ggshield ghcr gigabyte
    gigalixir gin git gitea gitlab gitleaks give gives gke glob globex glue gmail gnu go going golang golangci
    golden good goodbye google goreleaser gorilla got governing grabbed grades gradient gradle gradlew gradual
    grafana grammar granted graphic graphics graphql greater greatly green greyscale groovy groups grpc
    guarantee guarantees guidance gunicorn gymnastics gzipped had half hand handled handler handlers handles
    handling hapi happen happens haproxy harbor harbour hard hash hashicorp hasura hatch having hawk head
    header headers health healthcheck healthz heartbeat heavily hello helm helmfile helper helpers heroku
    hetzner hex hexadecimal hibernate hidden hierarchy high higher hill hitl hobbyist hoisted hold holdings
    holds home homeassistant homelab homogeneous honeycomb honored hook hooks horizon hospital host hotel
    hourly house however hsts hubspot hundreds husky hydrogen hyperlink hyphenated hyphens hypothetical ibm
    icmp identical identifier identify identity idx ignored illegal image imap imgix immediately immich
    implement implementations implemented implements implicit important imported importer imports inbox inc
    indent indexer india indicate indicates indicating indirect individual influxdb infringe ingest ingestion
    ingress inherit inhibit ini initech initial initialize initialized injects inline inner innocuous insert
    inside insights inspect inspector inspired install installation installed instances integer intended
    intercom interface interpreted interrupt intranet inventory invoice invoices invoke invoked ionic ipa
    iphone ipsum ipv ireland iron isalnum isinstance iso isort issuance issue issuing istio item items iter
    iterate iteration iterator itself jackson jaeger jakarta jammy january japan japanese java javascript
    jellyfin jenkins jest jetstack jetty job jobs joi joomla journal jpegoptim jpy jsdelivr jsx july june
    junit jupyter justify jwks kafka kamal kappa keeps kept kernels keycloak keyword keywords kibana killing
    kilobyte kinesis kitchen knex know known koa kotlin kube kubeconfig kubectl kubeflow kubelet kubeseal
    kustomization kwargs label labels labs lake lambda language laravel large largely larger latest latin
    latitude launched launches launchpad law layouts ldap leading least leave ledger left lefthook legacy
    lenient less lessons let letsencrypt lexical liable licensed licenses lifecycle likely limit limitation
    limitations limited lines link linkerd links linode linter linux liquibase listed listener lists literal
    liveness livewire livez loadbalancer loaded loader loads loadtest locale localhost locations lock lodash
    log4j logback logging logic logistics logrotate logs logstash loki lombok london longer look looking looks
    lookup loop loosely lorem low lower loyalty luigi luminance mac machine made madrid magento magic
    magnitude mailbox mailchimp mailer mailgun mailhog mailpit major makes making mamba manage managed manager
    manifest manifests manually many maple mapping maps march mariadb mark marked market marketing markets
    marshal mask matched matches matching math matrix maven maximum maybe md mdx mean meaning mechanism
    mechanisms media medic meilisearch member members memcached memoize memoized memory memorystore mercurial
    merge meridian messages messaging meta metadata methods metric metrics micronaut microsoft middleware
    might migrate migration migrations milan minifier minikube minimal minimum minio minor mirrored mirroring
    mirrors miscellaneous mismatch mit mix mixpanel mixture mjs mlflow mnemonic mocha mockito mod model modem
    modification modified modules mojibake moment monday mongo mongodb mongoose mongosh monitor monitoring
    monorepo monotonic monthly mood morning mountain move mozilla mqtt msg mssql mtu much multi mumbai music
    musl mutex my mydumper mypy mysql mysqladmin mysqldump naively named namespace namespaces narrowed
    narrower narrowly nat native nats natural navigate navigator ndjson necessary needs negative neighbor
    neither neo4j neon nested nestjs net netlify network neutral never newline newrelic newsletter newsroom
    nextcloud nextjs nginx ngrok night nightly nimble nine noble node nodejs nodelay nodemon nodes nomad
    nonroot nor normal normalize normally north northcentral northeast northwest northwind notebook nothing
    notice notification notifications notifier notify november nox npm num numbers numeric numpy nurse nuxt
    oak oauth obj objects obscure observe obsolete obtain obvious obviously occupancy occupied occur occurs
    ocean octane october off offset ohio oidc ok okta old older omega omitted ones op openai openapi opened
    opening opensearch openshift opentelemetry openvpn operation operations operator opsgenie opt optimizer
    optionally opts oracle orchestrator ordered orders ordinarily ordinary oregon organize organized orgs orig
    origin orphaned osaka oslo others otter our ourselves outbox outside overridden override overrides
    overwrite ovh owner pack packages packer page pagerduty pair pairs pandas paperless paradigm param
    parameter parameters params parcel paris parquet parsed parsers parses parsing partial particular partner
    partners parts passing passphrase password patch paths patient patients pattern payments payouts paypal
    payroll pdflatex pdm peering penalty pending per percona perform performance perhaps periodic periods
    permission permissions permitted permute person pest pgbouncer pgcrypto pgvector pharmacy phi philosophy
    phoenix photo phpstan phpunit phrases physical picked pickled pickling pihole pilot pinecone pingdom pipe
    pipeline pipelines pipenv pixel pkcs pkg place placeholder plain plainly planetscale platform platforms
    plausible playground playlists playwright please plex plug plugin plugins plus pngquant pnpm pocketbase
    podcast podfile podman poetry pointer points policies policy poller polyfill polyfills polymorphic
    polynomial pop popular port portal portfolio pos position positional positive posix possibly post postcss
    postfix postgres postgresql posthog postmark powered powerful powerpc pre prefect prefer preferred prepare
    preprod prescriptions present preserve prettier prettierrc pretty prev prevent preview previous previously
    pricing primarily primary principal principals prints prior priority prisma privacy private probably
    problem problems proc processed processing procurement prod produce producer production profile profiles
    profits program progress prohibit project projects prometheus prompt proper properly properties proto
    protobuf protocol provides proxied proxies proxmox proxy psalm pseudo pseudocode psi psql psycopg publish
    publisher pubspec pubsub pull pulsar pulumi puma punycode puppet puppeteer purchasing purge purpose
    purposes push put py pydantic pylint pytest python qa qdrant quadratic quantity quantum quarkus quay query
    queue queued queues quickly quote quoted quotes rabbitmq radians rails railway raise raised raises
    rakefile rancher random rapidly raspberry rather ratings raven rbac react readable reader readiness
    reading readonly reads ready readyz real really reason reasons rebar receipt receive received recipes
    reclaim reclaimed recognised recognize recognized recognizes recommendation recommendations recommended
    reconcile reconciliation record recruiting rector recursive red redacted redeploy redis redpanda redshift
    reduce redux refer references referrals refunds regardless regex regexp regional register registered
    registry regular reindex reject related relations relaxed relay releaser releases relevant remain
    remaining reminders remix remote removed removes removing render renderer renovate repeated replaced
    replacement replay replica replicas report reporting reports repository represent representation
    represented representing represents req requested requests requires res reservation reservations reset
    reshape resolve resolved resource resources response rest restore restriction resulting results ret retain
    retention retrieve retry returning reuse reverse reviews revisit rewards rewinds rfc rho rigorous risk
    river roadmap robin rocky role roles rollback rollbar rollout rollup roughly round route router rsassa
    rspec rsyslog rtt rubocop ruby rubygems ruff rule rules runner running runs runtime rust rustfmt safe
    sagemaker sail salesforce saltstack saml samsung sandbox sanitize sanitizes sanity sass satisfiable
    satisfied satisfies satisfy satisfying saturday savannah save sbin sbx scala scaleway scan scenario
    scenarios scheduled scheduler scheme school scipy scissors scope scraper scratch script scripts scrutiny
    scss scylla sealed search second seconds secp secrecy secrets section sections security seeder seeds seems
    seen segfault segment select selected semantic semantics semaphore semgrep send sendgrid sense sent sentry
    seoul sep separate separated separator september seq sequelize sequence serde serializer serious server
    serverless service services sets setting settings settled settlement setup seven several sftp sha shadows
    shall shard shards share shared shebang shell shields shift ship shipment shipments shipping shop shopify
    short show shuffle shutdown shutting side sidecar sidekiq sigma sign signal signature signatures signed
    signify silver similar simple simply simulator sinatra singapore six skaffold skeleton skipped skipping
    sky skypilot slack slash slf4j slice slim small smartctl smoke sms smtp smuggled snapshot snapshots
    sniffing snippet snippets snmpwalk snowflake snyk socket solaris solutions something sometimes sonarqube
    sops sorted sources south southcentral southeast southwest space spaces spanner spark sparrow spawned
    spawning specifically specification specifies specifying specs speedup speedups spelled spinnaker spring
    springboot spurious sql sqlalchemy sqlfluff sqlite squared squarespace squeezed squid ssh sshd ssl st
    stable stack staging stamped standby starlette started starting starts startswith stat statement
    statements static staticmethod statuspage stderr stdin stdout step stg stockholm stone stop storage stored
    storefront storybook strapi strategy stream streaming strip stripe strongly struct structure stubbed
    students studio stuff style stylelint subclass subclasses subject subnet subnets subnetwork subscriber
    subscription subscriptions subsequent subset succeed success successfully suddenly suffix suitable sum
    summary summer sunday supabase supplied supplier suppliers supporting supports sure surface surfaced
    survive survives svelte sveltejs sveltekit swagger swapped swaps swift switch sydney symbol symbols
    symfony symlinked sync syncer synology synonym synopsis syntax sys systemctl systemd systems tab tabular
    tag tags tailscale tailwind tailwindcss take taken takes tally talosctl tampered tarball tarballs
    tarpaulin taxonomy tcp teachers team teamcity teams tearing technical technique techniques technologies
    technology tekton telegram telemetry telephone tell temp template tempo temporarily temporary ten tenant
    tenants terminology terms terraform terragrunt testflight testing textual tflint tfstate tfvars theme
    themes theorem therefore theta thing things third thoroughly though thread three throttle throttled throw
    thumbnail thumbnails thursday thus ticket ticketing tickets tide tidy tilt timeline timeout times
    timescale timesheets timestamp timezone title tls tmp todo together toggles token tokens tokio tokyo
    tomcat toml tone too tool toolkit tools tooltip top topic topics topology total touches touching town tox
    trace tracing track trade trades traefik traffic trail trailing trails transcoder transfers transform
    transformer translate transpiler travel travis treasury treat treated tree trigger trim trivy trixie
    truenas trying ts tsv tsx tuesday tunnels tuple turbo turborepo turn turso tutorials twig twilio txt
    typeorm typescript typesense typically typing uat ubuntu udp uint uintptr uk umbrella unable unambiguous
    unbalanced uncaught undefined underlying underwriting unexpected unfairly unhealthy unicode unifi
    uniformly union unique unit unix unlike unlocks unmarshal unmasked unmount unpaired unrecognised
    unrecognized unsafe unsatisfied unsupported until untouched unused unusual updated updates updating
    upgrade upgraded upgrades upload uploads upon upper upstash usage usd useful users usr usually util
    utilities utility utils uvicorn vacuum vagrant val valgrind validate validation validator valkey vanilla
    vapor var variable variables variety various varnish vars vault vcpu vectors vehicles vendor vendors
    verbatim verbose vercel verify very video view village violate violates viper virginia virtual virtualenv
    visible visited visitor visitors vite vitess vitest vlan vnet vocabulary void volatile volumes voluntary
    volunteers vouchers vpc vue vultr wait waiting waitpid walk wallet warehouse warn warning warnings
    warranties warranty wasabi wasteful watchdog watcher ways weakref weaviate web webhook webhooks webpack
    website wednesday weekday weekly weights weirdly welcome well were west whatever wheel whitespace whole
    whose why width wifi wildcard willow win windows winter wireguard wizard wkhtmltopdf wolf woocommerce wood
    word wordpress words worker workers workflow workflows working works workspace workspaces world wrangler
    wrap wrapped wrapper writable writer writes wrong xcode xml xsltproc xxx yaml yarn yes yet yield yields
    youtube yup zeitwerk zendesk zero zeta zigbee zinc zip zipkin zod zookeeper zurich zustand
"""


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--repo", default=".", help="repository to digest (default: current directory)")
    parser.add_argument("--pretty", action="store_true", help="indent the JSON")
    args = parser.parse_args(argv)
    digest = collect_digest(args.repo)
    # ASCII only: a console code page must never be able to fail the write.
    text = json.dumps(digest, indent=2 if args.pretty else None, ensure_ascii=True,
                      separators=None if args.pretty else (",", ":"))
    sys.stdout.write(text + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
