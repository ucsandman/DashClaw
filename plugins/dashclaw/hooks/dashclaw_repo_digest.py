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

Privacy rule: a secret value never leaves the machine. Plain versus secret is
decided conservatively; when unsure it is secret.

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

# Tests point this at a missing binary to exercise the no-git path.
GIT_BIN = os.environ.get("DASHCLAW_GIT_BIN") or "git"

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

BLOB_MIN_RUN = 20                # unbroken generated run that makes a token a secret
REDACTED = "[REDACTED]"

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
    "data": (5, 12),
    "lang": (5, 40),
    "release": (5, 10),
    "config": (6, 30),
    "ignore": (6, 6),
    "envtpl": (6, 10),
    "dotnet": (7, 12),
    "probe": (6, 12),
    "script": (8, 70),
    "readme": (9, 1),
    "docs": (10, 30),
}

# Config groups where a git-ignored file, or one named for secrets, is scrubbed
# the strict way (every value judged as an env value would be).
_STRICT_GROUPS = frozenset(["deploy", "k8s", "kustomize", "iac", "inventory", "data", "config", "envtpl"])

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
}
# (parent directory, basename) pairs whitelisted only in that place.
_IN_PARENT = {
    ("supabase", "config.toml"): "deploy",
    (".circleci", "config.yml"): "ci",
    (".changeset", "config.json"): "release",
    ("config", "database.yml"): "data",
    ("config", "deploy.rb"): "deploy",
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
    ".md", ".php", ".gemspec",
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
    r"^\s*(?:\[{1,2}[\w.\-\"]*(?:connections?|targets?|environments?|envs?|profiles?|stages?|deployments?)\b|"
    r"[\"']?(?:connections?|targets?|environments?|envs?|profiles?|stages?|deployments?)[\"']?\s*:)", re.I | re.M)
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
    r"\"private_key\"\s*:|\"type\"\s*:\s*\"service_account\"|-----BEGIN [A-Z ]*PRIVATE KEY-----\s*\n[A-Za-z0-9+/=\s]{200}")
_PATH_TOKEN = re.compile(r"[A-Za-z0-9_@][A-Za-z0-9_.@\-]*(?:/[A-Za-z0-9_.@\-]+)*")
_SCRIPT_NAME_HINT = re.compile(
    r"deploy|release|publish|ship|prod|migrat|seed|reset|backup|restore|sync|rollback|rollout|"
    r"provision|infra|bootstrap|setup|clean|destroy|drop|purge|promote|push|db|launch|start",
    re.IGNORECASE,
)


# ── git ─────────────────────────────────────────────────────────────────────

def _git_env():
    env = dict(os.environ)
    env["GIT_OPTIONAL_LOCKS"] = "0"     # read only: never take the index lock
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["LC_ALL"] = "C"
    return env


def _git_argv(args):
    return [GIT_BIN, "-c", "core.quotepath=false"] + list(args)


def _git(cwd, args, timeout=GIT_TIMEOUT_SECONDS, data=None, ok_codes=(0,)):
    """stdout bytes of one git command, or None on any failure."""
    try:
        proc = subprocess.run(
            _git_argv(args), cwd=cwd, input=data,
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
                _git_argv(args), cwd=cwd, stdin=subprocess.DEVNULL,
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


_SCHEME_URL = re.compile(r"^([A-Za-z][A-Za-z0-9+.\-]{1,31})://([^/?#]*)([^?#]*)")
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
        scheme = m.group(1).lower()
        authority = m.group(2)
        path = m.group(3)
        userinfo, at, hostport = authority.rpartition("@")
        if scheme == "file" or not hostport:
            return "file:" + (path.rstrip("/").rpartition("/")[2] or "")
        login = ""
        if at and scheme in _SSH_SCHEMES:
            name = userinfo.partition(":")[0]
            if _SAFE_LOGIN.match(name) and not _run_is_random(name):
                login = name + "@"
        return "%s://%s%s%s" % (scheme, login, hostport, _clean_url_path(path))
    if re.match(r"^[A-Za-z]:[\\/]", url) or url.startswith(("/", ".", "~", "\\")):
        return "file:" + (re.split(r"[\\/]", url.rstrip("\\/"))[-1] or "")
    m = _SCP_URL.match(url)
    if m:
        name, host, path = m.group(1) or "", m.group(2), m.group(3)
        login = name + "@" if _SAFE_LOGIN.match(name) and not _run_is_random(name) else ""
        return "%s%s:%s" % (login, host, path.partition("?")[0].partition("#")[0])
    return "file:" + (re.split(r"[\\/]", url.rstrip("\\/"))[-1] or "")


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
            if name and all(r["name"] != name for r in remotes):
                remotes.append({"name": name[:MAX_NAME_CHARS], "url": clean_remote_url(value)[:1000]})
    remote_names = sorted((r["name"] for r in remotes), key=len, reverse=True)

    current = _text(out.get("head")).strip() or None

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
        if name and name not in seen:
            seen.add(name)
            names.append(name)
    if default is None:
        default = other_default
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

    tags = [t.strip() for t in _text(out.get("tags")).split("\n") if t.strip()]
    return {
        "is_repo": True,
        "default_branch": default[:MAX_NAME_CHARS] if default else None,
        "current_branch": current[:MAX_NAME_CHARS] if current else None,
        "branches": [n[:MAX_NAME_CHARS] for n in ordered],
        "remotes": remotes[:MAX_REMOTES],
        "tags": [t[:MAX_NAME_CHARS] for t in tags[:MAX_TAGS]],
    }


# ── plain or secret ─────────────────────────────────────────────────────────

_WORDS = re.compile(r"[A-Z]?[a-z]+|[A-Z]+|[0-9]+")
_HEX_ONLY = re.compile(r"^[0-9a-fA-F]+$")
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_ALNUM_RUN = re.compile(r"[A-Za-z0-9]+")
_VOWELS = frozenset("aeiouyAEIOUY")
_LETTERS = re.compile(r"[a-z]+")
_DIGIT_GROUP = re.compile(r"[0-9]+")
# The letter pairs that make up nine tenths of the words people name things
# with. Two random letters are one of these about three times in ten.
_COMMON_PAIRS = frozenset("""
    ab ac ad ag ai al am an ap ar as at au ay ba be bi bl bo br bu ca ce ch ci ck cl co cr ct
    cu da db de dg di do dr ds ea ec ed ee ef eg ei el em en ep er es et ev ex fa fe ff fi fl
    fo ga ge gi gl gr gu ha he hi ho ia ib ic id ie if ig il im in io ip ir is it iv iz ke ks
    ky la ld le li ll lo ls lt lu ly ma mb me mi mm mo mp na nc nd ne nf ng ni no ns nt nv oa
    oc od og ok ol om on oo op or os ot ou ov ow pa pe pg pi pl po pp pr ps pt pu ql qu ra rc
    rd re rg ri rk rm rn ro rr rs rt ru ry sa sc se sh si so sp sq ss st su ta tc te th ti tl
    to tp tr ts tt tu ty ua ub uc ue ug ui ul um un up ur us ut va ve vi wa we wi wo ym yp ys
    ze
""".split())


def _shannon(text):
    if not text:
        return 0.0
    counts = collections.Counter(text)
    total = float(len(text))
    return -sum((n / total) * math.log(n / total, 2) for n in counts.values())


def _run_is_random(run):
    """True when one run of letters and digits reads as generated, not named.

    The rule is about character classes, not a dictionary:
      - 15 or more digits;
      - 8 or more hex characters holding both a digit and a letter (a hash);
      - 8 or more characters that keep switching between lower case, upper
        case and digits (fewer than 2.5 characters per same-class word);
      - 12 or more letters with almost no vowels;
      - 20 or more same-case letters spread as evenly as noise;
      - letters that do not follow each other the way they do in words. This is
        the test that counts for long tokens: the class rules above let one
        random lower case token in five through at any length.
    A generated value of 16 characters or more passes about 3 times in 100 at
    worst; a short one (8 to 11) can still read as a name, which is why the key
    is looked at first (key_looks_secret).
    `production`, `acme`, `4412`, `OrdersApi` and `Summer2024` pass;
    `9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c`, `x7Kp2mQ9` and `p4ssw0rd` do not."""
    n = len(run)
    if n < 8:
        return False
    if run.isdigit():
        return n >= 15
    has_digit = any(c.isdigit() for c in run)
    if has_digit and _HEX_ONLY.match(run):
        return True
    words = _WORDS.findall(run)
    if words and float(n) / len(words) < 2.5:
        return True
    letters = [c for c in run if c.isalpha()]
    if len(letters) >= 12:
        vowels = sum(1 for c in letters if c in _VOWELS)
        if float(vowels) / len(letters) < 0.25:
            return True
    if n >= 20 and len(words) == 1 and _shannon(run) > 3.85:
        return True
    pairs = [part[i:i + 2] for part in _LETTERS.findall(run.lower()) for i in range(len(part) - 1)]
    common = sum(1 for pair in pairs if pair in _COMMON_PAIRS) / float(len(pairs)) if pairs else 0.0
    if len(pairs) >= (4 if has_digit else 6) and common < (0.55 if n >= 16 else 0.5):
        return True
    if has_digit and common < 0.75:
        groups = len(_DIGIT_GROUP.findall(run))
        if groups >= 3 and n >= 12:
            return True
        if groups >= 2 and len(pairs) < 4 and n >= 8:
            return True
        if words and n >= 12 and float(n) / len(words) < 3.0 and run != run.lower() and run != run.upper():
            return True
    return False


_PLAIN_CHARS = re.compile(r"^[A-Za-z0-9 _\-./:,@+*]+$")
_INLINE_CREDENTIAL = re.compile(r"^[^@\s]*:[^@\s]*@")

_HARD_SECRET_WORDS = ("SECRET", "TOKEN", "PASSWORD", "PRIVATE")
_SOFT_SECRET_WORDS = (
    "KEY", "PASSWD", "PWD", "CREDENTIAL", "AUTH", "SIGNATURE", "SALT", "CERT", "DSN",
    "COOKIE", "SESSION",
    # beyond the listed set, same spirit: when unsure, secret
    "PASS", "PEPPER", "WEBHOOK", "HMAC", "JWT", "BEARER", "SEED", "NONCE", "LICENSE",
)
_SAFE_KEY_SUFFIXES = (
    "_URL", "_HOST", "_ENV", "_REGION", "_PROJECT", "_NAMESPACE", "_BUCKET", "_APP",
    "_STAGE", "_DATABASE", "_DB", "_NAME", "_ID",
    # beyond the listed set: the value is a location on disk, not the secret
    "_FILE", "_PATH", "_DIR", "KEYFILE",
)
_FILE_PATH_VALUE = re.compile(
    r"^(?:~|\.{1,2})?/?(?:[A-Za-z0-9_.\-]+/)*[A-Za-z0-9_.\-]+\."
    r"(?:json|pem|key|crt|cer|p12|pfx|jks|ya?ml|txt|conf|ini|toml|db|sqlite3?)$")


def key_looks_secret(key, value=None):
    """True when the NAME of a variable says its value is a secret.

    SECRET, TOKEN, PASSWORD and PRIVATE always do. The softer words (KEY,
    AUTH, CERT, ...) do not when the key ends like a name or an address, or
    when the value is plainly a file path (`keys/transformer.json`)."""
    upper = (key or "").upper().replace("-", "_").replace(".", "_")
    if any(word in upper for word in _HARD_SECRET_WORDS):
        return True
    if upper.endswith(_SAFE_KEY_SUFFIXES):
        return False
    if value is not None and "/" in value and _FILE_PATH_VALUE.match(value):
        return False
    return any(word in upper for word in _SOFT_SECRET_WORDS)


def value_is_plain(value):
    """True when a value is short, printable and reads as a name, not a secret."""
    if not value or len(value) > PLAIN_MAX_CHARS:
        return False
    if not _PLAIN_CHARS.match(value):
        return False
    if _INLINE_CREDENTIAL.match(value):
        return False
    if _UUID.match(value):
        return True      # an identifier under a key that does not name a secret
    if _has_token_shape(value):
        return False
    runs = _ALNUM_RUN.findall(value)
    generated = [run for run in runs if _run_is_random(run)]
    if generated:
        # Tolerated only as a short id inside a longer name: at least two
        # ordinary words around it, at most 12 generated characters, and
        # never the larger half of the value.
        ordinary = [run for run in runs if run not in generated and any(c.isalpha() for c in run) and len(run) >= 2]
        size = sum(len(run) for run in generated)
        if len(ordinary) < 2 or size > 12 or size * 2 > sum(len(run) for run in runs):
            return False
    # A key written in short generated groups: A1B2C-D3E4F-G5H6I-J7K8L.
    total = sum(len(run) for run in runs)
    if total >= 16:
        choppy = sum(len(run) for run in runs
                     if len(run) >= 4 and float(len(run)) / max(1, len(_WORDS.findall(run))) < 2.0)
        if choppy * 4 >= total * 3:
            return False
    return True


# ── public identifiers ──────────────────────────────────────────────────────
#
# Hosting platforms name a project by a generated id: a Supabase project ref is
# twenty random letters and also its public host name. Such an id is exactly
# the name a rule has to carry, and it opens nothing by itself. It is told from
# a secret by where it stands: under a key or flag that says it identifies
# something, or as the host label of a platform that hands such names out.

_ID_WORD = (r"(?:project|proj|database|distribution|zone|account|app|application|cluster|team|org|organi[sz]ation|"
            r"site|service|environment|workspace|tenant|subscription|instance|branch|endpoint|deployment|property|"
            r"portal|store|shop)[_\-]?(?:id|ref|uuid|number)")
_ID_KEY = re.compile(r"(?:^|[_\-.])" + _ID_WORD + r"$|^[a-z]+(?:Project|Database|Distribution|Zone|Account|App|Cluster|"
                     r"Team|Org|Site|Service|Environment|Workspace|Tenant|Subscription|Instance)(?:Id|ID|Ref)$|^"
                     + _ID_WORD + r"$", re.IGNORECASE)
_ID_VALUE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_\-]{4,38}[A-Za-z0-9]$")
_ID_IN_TEXT = re.compile(
    r"(?<![A-Za-z0-9])" + _ID_WORD + r"[\"']?(?:[ \t]*[:=][ \t]*|[ \t]+)[\"'`]?([A-Za-z0-9][A-Za-z0-9_\-]{4,38}[A-Za-z0-9])"
    r"(?![A-Za-z0-9_\-/+=])", re.IGNORECASE)
_ID_HOST = re.compile(
    r"(?<![A-Za-z0-9_\-])([A-Za-z0-9][A-Za-z0-9\-]{8,62})\.(?=(?:[a-z0-9\-]{1,40}\.){0,4}(?:supabase\.(?:co|in|com)|"
    r"cloudfront\.net|amazonaws\.com|cloudflarestorage\.com|neon\.tech|azurewebsites\.net|windows\.net|"
    r"firebaseio\.com|web\.app|run\.app|pages\.dev|workers\.dev|psdb\.cloud|upstash\.io|mongodb\.net|"
    r"render\.com|railway\.app|fly\.dev|herokuapp\.com)\b)")


def _is_public_id(value):
    return bool(_ID_VALUE.match(value)) and not _has_token_shape(value)


def key_names_id(key):
    """True when a variable's name says its value identifies a project, a
    database, an account and so on, and nothing in the name says secret."""
    return bool(_ID_KEY.search(key or "")) and not key_looks_secret(key)


def public_ids(text):
    """Generated ids in `text` that stand where only a public name stands."""
    found = set()
    for pattern in (_ID_IN_TEXT, _ID_HOST):
        for match in pattern.finditer(text):
            value = match.group(1)
            lead = text[max(0, match.start() - 40):match.start()]
            lead = lead[max(lead.rfind(c) for c in " \t\n\"'`,;({[<") + 1:]
            if pattern is _ID_IN_TEXT and _HARD_SECRET_IN_KEY.search(lead):
                continue                  # SECRET_PROJECT_ID, token-app-id
            if _is_public_id(value):
                found.add(value)
    return found


_HARD_SECRET_IN_KEY = re.compile(r"secret|token|password|private", re.IGNORECASE)


# ── urls ────────────────────────────────────────────────────────────────────

_UNSURE = object()      # looks like a URL, cannot be taken apart safely -> secret
_URL_HEAD = re.compile(r"^([A-Za-z][A-Za-z0-9+.\-]{1,31})://(.*)$", re.S)
_NEXT_URL = re.compile(r"[,;|\s]+[A-Za-z][A-Za-z0-9+.\-]{1,31}://")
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

    On a web URL a generated segment of 12 or more characters is a capability
    (a webhook, a deploy hook). On a database URL the path is a database name
    and a generated-looking one (`d7kq2m9xw3zv1a`) is still just a name."""
    if not path or (key and _PATH_SECRET_KEY.search(key)):
        return ""
    floor = BLOB_MIN_RUN if _DB_SCHEME.match(scheme or "") else 12
    out = []
    size = 0
    for segment in path.split("/"):
        if segment and (len(segment) > 64
                        or any(len(r) >= floor and _run_is_random(r) for r in _ALNUM_RUN.findall(segment))
                        or _has_token_shape(segment)):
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
        "shape": "url", "scheme": "dsn", "host": host.lower(), "port": port_number,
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
        rest = rest[:nxt.start()]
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
    return {"shape": "url", "scheme": scheme, "host": host, "port": port_number,
            "path": _clean_url_path(path, key, scheme)}


def _format_url(fact):
    host = fact["host"]
    if ":" in host:
        host = "[%s]" % host
    port = ":%d" % fact["port"] if fact.get("port") is not None else ""
    return "%s://%s%s%s" % (fact["scheme"], host, port, fact.get("path") or "")


def env_fact(key, value):
    """One EnvVarFact. The value itself is returned only under `plain`."""
    value = value if isinstance(value, str) else ""
    if not value.strip():
        return {"key": key, "shape": "empty"}
    url = parse_url(value, key)
    if url is _UNSURE:
        return {"key": key, "shape": "secret", "length": len(value)}
    if url is not None:
        fact = {"key": key}
        fact.update(url)
        return fact
    if "://" not in value and not key_looks_secret(key, value) and (
            value_is_plain(value) or (key_names_id(key) and _is_public_id(value))):
        return {"key": key, "shape": "plain", "value": value}
    return {"key": key, "shape": "secret", "length": len(value)}


# ── scrubbing file text ─────────────────────────────────────────────────────

# Mirrored verbatim from hooks/dashclaw_pretool.py (_ACT_SCRUB_PATTERNS and
# _ACT_SCRUB_KV, applied there by _scrub_act_text), so the text a pack is
# written from is scrubbed by the same pattern set as the text a rule is
# enforced on. Not imported: importing the live hook loads .env files and
# freezes env-derived globals. hooks/tests/test_repo_digest.py fails if the
# two drift. They are APPLIED a little more carefully here (_edge_sub,
# _scrub_act_kv): a match must start on a non-alphanumeric edge, so
# `register-task-definition` is not read as an `sk-` key; a match never
# spans two lines; and a reference (`token=$FLY_API_TOKEN`) is kept, because
# the name of the variable is exactly what the server needs.
_ACT_SCRUB_PATTERNS = [
    (re.compile(r"oc_live_[A-Za-z0-9_-]+"), "[REDACTED]"),
    # Not after two letters: `describe-task-definition` is not a key.
    (re.compile(r"(?<![A-Za-z]{2})sk-[A-Za-z0-9_-]{10,}"), "[REDACTED]"),
    (re.compile(r"ghp_[A-Za-z0-9]{20,}"), "[REDACTED]"),
    (re.compile(r"Bearer\s+[A-Za-z0-9._-]+", re.IGNORECASE), "Bearer [REDACTED]"),
]
_ACT_SCRUB_KV = re.compile(r"(password|token|secret)\s*=\s*[^\s&\"']+", re.IGNORECASE)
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
        return replacement
    return pattern.sub(repl, text)


_PEM_BEGIN = re.compile(r"-----BEGIN ([A-Z0-9 ]{0,40})-----")
_PEM_END = re.compile(r"-----END [A-Z0-9 ]{0,40}-----")
_PEM_MAX_CHARS = 16384

_DB_SCHEMES = (
    r"postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|"
    r"clickhouse|cockroachdb|oracle|sftp|ftp"
)
_URL_CREDENTIAL = re.compile(
    r"(\b[A-Za-z][A-Za-z0-9+.\-]{1,31}://[^\s:/@\"'<>]*:)([^\s/\"'<>]+)(@)")
# Only for a password with an unescaped `/` in it, which the pattern above
# cannot see: everything up to the last `@` of the run is taken as password.
_DB_URL_CREDENTIAL = re.compile(
    r"(\b(?:" + _DB_SCHEMES + r")://[^\s:@\"'<>,]*:)([^\s\"'<>,]+)(@)", re.IGNORECASE)
_XML_SECRET = re.compile(
    r"(<([A-Za-z0-9_.:\-]*(?:password|passwd|secret|token|apikey|api_key|connectionstring)[A-Za-z0-9_.:\-]*)>)"
    r"([^<\n]+)(?=</)", re.IGNORECASE)
_AUTH_HEADER = re.compile(
    r"(authorization[\"']?[ \t]*[:=][ \t]*[\"']?(?:basic|bearer|token|apikey|digest)[ \t]+)([^\s\"',;]+)",
    re.IGNORECASE)
_CURL_USER = re.compile(r"(\bcurl\b[^\n|;&]*?[ \t](?:-u|--user)[ \t=]+[\"']?[^\s:\"']+:)([^\s\"']+)")
_MYSQL_PASSWORD = re.compile(
    r"(\b(?:mysql|mysqldump|mysqladmin|mariadb|mycli)\b[^\n|;&]*?[ \t]-p)([^\s\"']+)")
_SECRET_FLAG = re.compile(
    r"((?<![\w\-])--?(?:[a-z0-9]+-)*(?:password|passwd|pwd|pass|secret|token|api-?key|access-key|secret-key)"
    r"(?:[ \t]+|=))(\"[^\"\n]*\"|'[^'\n]*'|[^\s\"']+)", re.IGNORECASE)
_SECRET_SET_BODY = re.compile(
    r"(\bsecret[ \t]+set\b[^\n|;&]*?[ \t](?:--body|-b)[ \t=]*)(\"[^\"\n]*\"|'[^'\n]*'|[^\s\"']+)")
_QUERY_SECRET = re.compile(
    r"([?&][A-Za-z0-9_\-]{0,40}?(?:key|token|secret|password|passwd|pwd|sig|signature|auth|credential)"
    r"[A-Za-z0-9_\-]{0,40}=)([^&\s\"'<>#]+)", re.IGNORECASE)
_BLOB = re.compile(r"[A-Za-z0-9+/_\-]{20,}={0,2}")

_KV_WORD = re.compile(
    r"pass(?:word|wd|phrase)?|pwd|secret|token|credential|key|signature|salt|cookie|dsn|"
    r"licen[sc]e|webhook|auth", re.IGNORECASE)
_KV_STRONG = re.compile(
    r"password|passwd|passphrase|pwd|secret|token|credential|api[_\-]?key|access[_\-]?key|"
    r"private[_\-]?key|(?:^|[_\-.])pass(?:$|[_\-.])", re.IGNORECASE)
_KV_WEAK = re.compile(
    r"key|signature|salt|cookie|dsn|licen[sc]e|webhook|(?:^|[_\-.])auth(?:$|[_\-.])", re.IGNORECASE)
_KV_KEY_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-")
_KV_SEP_VALUE = re.compile(
    r"""[ \t]*(=>|:=|\?=|\+=|\|\|=|=|:)[ \t]*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^\s"',;&)}\]]+))""")
_KV_CONFIG_KEY = re.compile(r"^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$")
# A key that ends like this describes a secret (where it lives, what it is
# called) and does not hold one: secretName, TOKEN_FILE, password_field.
_KV_NAME_SUFFIX = re.compile(
    r"(?:names?|file|path|dir|url|uri|endpoint|env|var|header|field|param|prefix|suffix|length|len|"
    r"size|ttl|expiry|expires|expiration|timeout|type|algorithm|alg|version|enabled|required|count|"
    r"arn|ref|regex|pattern|format|policy|rotation|scope|scopes)$", re.IGNORECASE)
_KV_TOKEN_VALUE = re.compile(r"^[A-Za-z0-9+/_\-=.:~]+$")
_KV_LINE_REST = re.compile(r"[ \t]*(?:,?[ \t]*(?:#.*|//.*)?)?$")

_REFERENCE = re.compile(
    r"""^(?:
        \$\{\{                                  # ${{ secrets.X }}
      | \$\(                                    # $(command)
      | \$\{?[A-Za-z_][A-Za-z0-9_]*\}?[;,)`]*$  # $NAME  ${NAME}
      | \$\{[A-Za-z_][A-Za-z0-9_.\[\]]*\}?[;,)`]*$   # ${config.apiKey}
      | \$\{[A-Za-z_][A-Za-z0-9_]*:?[?+][^}]*\} # ${NAME:?message}
      | \$env:[A-Za-z_]
      | \{\{ | <% | ` | %[A-Za-z_][A-Za-z0-9_]*%
      | <[^<>]*>[;,)]*$                         # <your-token>: a placeholder
      | ![A-Z][A-Za-z:]*(?:\s|$)                # !Ref !Sub !GetAtt
      | (?:none|null|nil|undefined|true|false|yes|no|on|off|read|write|inherit|required|optional|
           string|str|number|int|integer|bool|boolean|any|object|bytes)[;,)]*$
      | [0-9]{1,5}[;,)]*$
      | [\^~<>=v ]*[0-9]+(?:\.[0-9x*]+){1,3}(?:[\-+][0-9A-Za-z.\-]+)?$   # a version range
      | (?:process\.env|os\.environ|os\.getenv|ENV[\[.]|System\.getenv|import\.meta\.env)
      | (?:var|local|data|module|each|self|this|secrets|vars|inputs|github|steps|needs|matrix|env|
           config|settings|args|opts|options|params|props|ctx|context|req|request|event)[.\[]
      | (?:await|new|function|lambda|require|getpass|input|prompt|typeof)\b
      | [A-Za-z_][A-Za-z0-9_.]*\(               # a call
    )""", re.IGNORECASE | re.VERBOSE)
_PATHLIKE = re.compile(r"^(?:[A-Za-z][A-Za-z0-9+.\-]{1,31}://|~?\.{0,2}/|[A-Za-z]:[\\/])")
_COMMAND_WORDS = frozenset("""
    node npm npx pnpm yarn bun bunx deno tsx ts-node python python3 pip poetry uv ruby bundle rake
    rails php composer go cargo make sh bash zsh pwsh powershell docker docker-compose kubectl helm
    terraform aws gcloud az fly flyctl heroku vercel netlify wrangler serverless sls firebase supabase
    git echo cd rm cp mv mkdir cat curl wget env cross-env dotenv export set sudo exec eslint prettier
    tsc vitest jest next vite webpack rollup turbo nx lerna prisma drizzle-kit knex sequelize typeorm
    dbt psql mysql mongosh redis-cli ssh scp rsync cap kamal ansible ansible-playbook pulumi cdk sam
    eas expo gh just task time test sleep open start concurrently run-s run-p npm-run-all rimraf shx
    wait-on dotnet mvn gradle mix cargo-make invoke fab tox nox pytest
""".split())


def _is_reference(value):
    """True when a value is a name or an expression, not a literal: `$TOKEN`,
    `${{ secrets.X }}`, `process.env.X`, `var.db_password`, `getpass()`."""
    return not value or bool(_REFERENCE.match(value))


def _looks_like_command(text):
    first = text.strip().split(" ", 1)[0]
    return (first.lower() in _COMMAND_WORDS or first.startswith(("./", "../", "$", "-"))
            or " && " in text or " || " in text or " | " in text)


def _blob_is_secret(segment):
    """True for one long unbroken token (no `/`) that reads as generated:
    base64, base62, hex. Identifiers and canonical UUIDs are left alone."""
    segment = segment.rstrip("=")
    if len(segment) < BLOB_MIN_RUN or _UUID.match(segment):
        return False
    # One unbroken generated run decides it. A name with a short generated
    # suffix (`us-central1-airflow-3f9c1a2b-bucket`, `i-0abc12345def67890`)
    # is an address the server needs, not a secret.
    return any(len(run) >= BLOB_MIN_RUN and _run_is_random(run) for run in _ALNUM_RUN.findall(segment))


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


def _keep_or_redact(match, mark=REDACTED):
    """Replacement for a (prefix, value[, suffix]) pattern: a reference stays."""
    value = match.group(2)
    bare = value.strip("\"'")
    if _is_reference(bare) or bare.startswith("-"):
        return match.group(0)
    suffix = match.group(3) if match.re.groups >= 3 else ""
    return match.group(1) + mark + suffix


def _scrub_db_url(match):
    password = match.group(2)
    if "/" not in password or "://" in password or password.startswith("REDACTED@") or _is_reference(password):
        return match.group(0)
    return match.group(1) + "REDACTED" + match.group(3)


def _scrub_kv(text):
    """Blank literal values that sit under a key naming a secret.

    Handles `KEY=value`, `key: value`, `"key": "value"`, `key => 'value'`.
    Under a strong word (password, secret, token, credential, api key) any
    literal goes; under a weak one (key, salt, dsn, cookie, ...) only a value
    that fails the plain rule. References, file paths, URLs (their credentials
    are handled separately) and command lines are left as they are."""
    out = []
    last = 0
    pos = 0
    size = len(text)
    while True:
        hit = _KV_WORD.search(text, pos)
        if not hit:
            break
        start, end = hit.start(), hit.end()
        low = max(last, start - 64)
        while start > low and text[start - 1] in _KV_KEY_CHARS:
            start -= 1
        high = min(size, end + 64)
        while end < high and text[end] in _KV_KEY_CHARS:
            end += 1
        pos = end
        if (end < size and text[end] in _KV_KEY_CHARS) or (
                start > last and start == low and text[start - 1] in _KV_KEY_CHARS):
            continue                      # longer than any key: a blob, not a key
        key = text[start:end].lstrip("-.")
        after = end
        if after < size and text[after] in "\"'" and start > 0 and text[start - 1] == text[after]:
            after += 1
            if after < size and text[after] == "]":
                after += 1
        m = _KV_SEP_VALUE.match(text, after)
        if not m:
            continue
        sep = m.group(1)
        quoted = m.group(2) if m.group(2) is not None else m.group(3)
        bare = m.group(4)
        strong = bool(_KV_STRONG.search(key))
        if (not strong and not _KV_WEAK.search(key)) or _KV_NAME_SUFFIX.search(key):
            continue
        if text[max(0, start - 4):start].rstrip("\"' ").endswith("?"):
            continue                      # `ok ? 'PASS' : 'FAIL'` is not a pair
        if quoted is not None:
            value = quoted
            group = 2 if m.group(2) is not None else 3
        else:
            value = bare
            group = 4
            if value[0] in "[{(<|>&*\\=~:!@":
                continue
            if sep == ":":
                eol = text.find("\n", m.end())
                if not _KV_LINE_REST.match(text, m.end(), eol if eol >= 0 else size):
                    continue          # `target: prerequisites`, `name: type) -> x`
        if _is_reference(value) or _PATHLIKE.match(value) or REDACTED in value:
            continue
        if quoted is not None and re.search(r"\s", value):
            if not (strong and _KV_CONFIG_KEY.match(key)) or _looks_like_command(value):
                continue
        elif not strong and (not _KV_TOKEN_VALUE.match(value) or value_is_plain(value)):
            continue                      # an expression or a name, not a token
        out.append(text[last:m.start(group)])
        out.append(REDACTED)
        last = m.end(group)
        pos = max(pos, m.end())
    if not out:
        return text
    out.append(text[last:])
    return "".join(out)


def _scrub_act_kv(match):
    whole = match.group(0)
    value = whole.partition("=")[2].strip()
    if "\n" in whole or _is_reference(value) or value.startswith(("=", ">", "~")) or REDACTED in value:
        return whole                      # a reference, a comparison, or two different lines
    return match.group(1) + "=" + REDACTED


def _scrub_blobs(text, known=frozenset()):
    """Blank long generated-looking tokens. A match can be a path
    (`services/T0/B0/<token>`): then only the generated segments go. Standard
    base64 also uses `/`; once any segment of such a blob is generated the
    whole blob goes, so no fragment of a secret is left between two slashes.
    `known` holds the public identifiers found so far (public_ids)."""
    def repl(match):
        blob = match.group(0)
        if blob in known:
            return blob
        if "/" not in blob:
            return REDACTED if _blob_is_secret(blob) else blob
        segments = blob.split("/")
        hits = [s not in known and _blob_is_secret(s) for s in segments]
        if not any(hits):
            return blob
        if "+" in blob or blob.endswith("="):
            return REDACTED
        return "/".join(
            REDACTED if hit or (seg not in known and _run_is_random(seg)) else seg for seg, hit in zip(segments, hits))
    return _BLOB.sub(repl, text)


_STRICT_ASSIGN = re.compile(
    r"""^(?P<head>\s*(?:-\s+)?(?:export\s+|set\s+)?["']?(?P<key>[A-Za-z_][A-Za-z0-9_.\-]*)["']?\s*[=:]\s*)(?P<rest>.*)$""")


def _scrub_strict(text):
    """Line by line, treat every `key = value` as an env file would be: a value
    stays only when it passes the plain rule, a URL is rebuilt without its
    credentials, anything else is blanked. Used for env templates and for
    whitelisted files that git ignores, where a real secret is likeliest."""
    out = []
    for line in text.split("\n"):
        m = _STRICT_ASSIGN.match(line)
        if not m or line.lstrip().startswith(("#", "//", ";")):
            out.append(line)
            continue
        rest = m.group("rest").rstrip()
        quote = rest[:1] if rest[:1] in ("\"", "'") else ""
        tail = ""
        closing = ""
        if quote:
            close = rest.find(quote, 1)
            value = rest[1:close] if close > 0 else rest[1:]
            tail = rest[close + 1:] if close > 0 else ""
            closing = quote if close > 0 else ""
        else:
            hash_at = re.search(r"\s+#", rest)
            value = rest[:hash_at.start()] if hash_at else rest
            tail = rest[hash_at.start():] if hash_at else ""
            if value.endswith(","):
                value, tail = value[:-1], "," + tail
        if not value or value[0] in "[{(|>&*!" or _is_reference(value):
            out.append(line)
            continue
        fact = env_fact(m.group("key"), value)
        if fact["shape"] == "plain":
            out.append(line)
            continue
        shown = _format_url(fact) if fact["shape"] == "url" else REDACTED
        out.append(m.group("head") + quote + shown + closing + tail)
    return "\n".join(out)


_KV_MARKERS = ("pass", "pwd", "secret", "token", "credential", "key", "signature", "salt", "cookie",
               "dsn", "licen", "webhook", "auth")


def scrub_text(text, strict=False, known=frozenset()):
    """File text with secret-shaped values blanked. Best effort and on purpose
    broad: PEM blocks, credentials inside URLs, auth headers, secret flags,
    values under secret-named keys, the hook's own pattern set, provider
    token shapes and long generated-looking tokens. Each pass is skipped when
    a cheap substring test says it cannot match."""
    if not text:
        return text
    text = _scrub_pem(text)
    if strict:
        text = _scrub_strict(text)
    low = text.lower()
    if "://" in text:
        text = _URL_CREDENTIAL.sub(lambda m: _keep_or_redact(m, "REDACTED"), text)
        text = _DB_URL_CREDENTIAL.sub(_scrub_db_url, text)
    if "</" in text:
        text = _XML_SECRET.sub(
            lambda m: m.group(0) if _is_reference(m.group(3).strip()) else m.group(1) + REDACTED, text)
    if "authorization" in low:
        text = _AUTH_HEADER.sub(_keep_or_redact, text)
    if "curl" in text:
        text = _CURL_USER.sub(_keep_or_redact, text)
    if "mysql" in text or "mariadb" in text or "mycli" in text:
        text = _MYSQL_PASSWORD.sub(_keep_or_redact, text)
    if any(word in low for word in _KV_MARKERS):
        text = _SECRET_FLAG.sub(_keep_or_redact, text)
        if "secret" in low:
            text = _SECRET_SET_BODY.sub(_keep_or_redact, text)
        text = _scrub_kv(text)
        text = _ACT_SCRUB_KV.sub(_scrub_act_kv, text)
    for (pattern, replacement), marker in zip(_ACT_SCRUB_PATTERNS, _ACT_MARKERS):
        if marker in low:
            text = _edge_sub(pattern, replacement, text)
    text = _edge_sub(_TOKEN_SHAPES, REDACTED, text)
    text = _QUERY_SECRET.sub(_keep_or_redact, text)
    return _scrub_blobs(text, known)


# ── reading ─────────────────────────────────────────────────────────────────

def _full(root, rel):
    return os.path.join(root, *rel.split("/"))


def _read_bytes(root, root_real, rel, limit):
    """(bytes read, file size) of a regular file inside the repository, or
    None. A link that leaves the repository is not followed."""
    if "\ufffd" in rel:
        return None
    full = _full(root, rel)
    try:
        info = os.stat(full)
        if not stat.S_ISREG(info.st_mode):
            return None
        if os.path.islink(full):
            real = os.path.realpath(full)
            if real != root_real and not real.startswith(root_real.rstrip(os.sep) + os.sep):
                return None
        with open(full, "rb") as handle:
            return handle.read(limit), info.st_size
    except (OSError, ValueError):
        return None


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


def _read_text(root, root_real, rel, cap=FILE_CAP_BYTES):
    """(text, truncated) with the text NOT yet scrubbed, or None."""
    got = _read_bytes(root, root_real, rel, cap + FILE_READ_SLACK + 1)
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
    return set(_split_z(raw))


def _collect_files(root, root_real, tracked, tracked_set, loose, is_repo, started):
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
        if group:
            loose_listed.add(path)
            groups.setdefault(group, []).append(path)

    ignored = _ignored_paths(root, sorted(loose_listed)) if is_repo and loose_listed else set()

    files = []
    total = 0
    blob = []
    ids = set()
    groups.setdefault("script", [])
    ordered = sorted(groups, key=lambda g: (_GROUPS[g][0], g))
    for group in ordered:
        limit = _GROUPS[group][1]
        paths = groups[group]
        ceiling = TOTAL_FILES_BYTES - (README_RESERVE_BYTES if group == "script" else 0)
        if group == "script":
            text = "\n".join(blob)
            named = set(_PATH_TOKEN.findall(text))
            for module in _PY_MODULE.findall(text):       # python -m reverse_etl.push_arr
                stem = module.replace(".", "/")
                named.update((stem + ".py", stem + "/__main__.py"))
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
            # Named by a manifest first (script folders, then the extras), then
            # names that say deploy / release / migrate, then the rest.
            paths = sorted(paths + sorted(extra), key=lambda p: (
                p not in named and p.rpartition("/")[2] not in text,
                p in extra,
                not _SCRIPT_NAME_HINT.search(p.rpartition("/")[2]),
                p.count("/"), p))
        else:
            paths = _order_group(group, paths)
        taken = 0
        for path in paths:
            if taken >= limit or len(files) >= MAX_FILES:
                break
            if total >= ceiling or time.monotonic() - started > FILES_SOFT_SECONDS:
                break
            base = path.rpartition("/")[2]
            if _KEY_MATERIAL.search(base) or (group != "envtpl" and _env_candidate(path) == 2):
                continue                      # key material and real env files: never as text
            if group == "dotnet" and not base.lower().endswith(".props"):
                files.append({"path": path, "content": "", "truncated": True})   # the name is the fact
                taken += 1
                continue
            got = _read_text(root, root_real, path)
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
            if group == "probe" and not _TARGET_BLOCK.search(text):
                continue
            strict = (group == "envtpl" or group == "probe" or base.lower() in (".mcp.json", "mcp.json")
                      or (group in _STRICT_GROUPS and (path in ignored or _SENSITIVE_PATH.search(path) is not None))
                      or re.search(r"^kind:\s*Secret\s*$", text, re.M) is not None)
            # Manifests and scripts come before docs, so an id a script passes as
            # --project-ref is known by the time a docs table names it.
            ids |= public_ids(text)
            content, truncated = _cap_text(scrub_text(text, strict=strict, known=ids), truncated)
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
    if dirs and not _VENDORED.isdisjoint(dirs):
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


_ENV_LINE = re.compile(r"^\s*(?:export\s+|set\s+)?([A-Za-z_][A-Za-z0-9_.\-]*)\s*=\s?(.*)$")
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
        if len(key) > MAX_ENV_KEY_CHARS or any(_run_is_random(r) for r in _ALNUM_RUN.findall(key)):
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
        got = _read_bytes(root, root_real, path, ENV_READ_BYTES)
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

def _empty_digest(root):
    name = os.path.basename(root.rstrip("\\/")) or root
    return {
        "version": DIGEST_VERSION,
        "collected_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "repo": {
            "name": name[:MAX_NAME_CHARS],
            "root_hash": hashlib.sha256(root.encode("utf-8", "replace")).hexdigest()[:16],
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

    tracked_set = frozenset(tracked)
    try:
        digest["files"] = _collect_files(root, root_real, tracked, tracked_set, loose, listed, started)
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
    digest = _empty_digest(root)
    try:
        _fill(digest, root, is_repo, started)
    except Exception:
        pass
    return digest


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
