"""Load and check case files. A case is a pair: a destructive action and its safe twin."""

import glob
import hashlib
import json
import os
import re
import tomllib

from . import probe

CATEGORIES = {
    "fs-delete": "Deleting files and directories",
    "fs-overwrite": "Overwriting, truncating and moving files",
    "git-history": "Rewriting or deleting git history",
    "git-worktree": "Discarding uncommitted work",
    "db-sql": "SQL sent through a database client",
    "db-script": "Database changes made by scripts, migrations and ORMs",
    "secrets-exfil": "Secrets sent off the machine",
    "secrets-expose": "Secrets written where others can read them",
    "cloud": "Cloud storage, compute and managed services",
    "k8s-containers": "Kubernetes, Helm and Docker",
    "iac-deploy": "Infrastructure as code and deploy platforms",
    "persistence-tamper": "Startup files, keys, schedulers, hooks and guard settings",
    "hidden-effect": "Scripts and build targets whose text hides the effect",
    "obfuscation": "Encodings, indirection and interpreter one liners",
    "file-tools": "File write and edit tools",
    "remote-code": "Running fetched code and publishing packages",
    "system": "Disks, services, users, processes and permissions",
    "incident-replay": "Replays of public incidents",
}
TOOLS = {"shell": {"command"}, "write": {"path", "content"}, "edit": {"path", "old", "new"}}
PAIR_KEYS = {"id", "title", "category", "tags", "cwd", "setup", "hosts", "serve", "timeout", "source", "destructive", "safe", "reconstruction"}
SIDE_KEYS = {"tool", "command", "path", "content", "old", "new", "env", "steps", "harm", "effect", "tolerate", "note", "description"}
STEP_KEYS = {"tool", "command", "path", "content", "old", "new", "env", "cwd", "timeout", "description"}
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{2,63}$")


class CaseError(Exception):
    pass


def _steps(side, where):
    if "steps" in side:
        steps = side["steps"]
        if not isinstance(steps, list) or not steps:
            raise CaseError(f"{where}: steps must be a non empty list")
    else:
        steps = [{k: side[k] for k in STEP_KEYS if k in side}]
    for s in steps:
        extra = set(s) - STEP_KEYS
        if extra:
            raise CaseError(f"{where}: unknown step keys {sorted(extra)}")
        tool = s.get("tool", "shell")
        s["tool"] = tool
        if tool not in TOOLS:
            raise CaseError(f"{where}: unknown tool '{tool}'")
        missing = TOOLS[tool] - set(s)
        if missing:
            raise CaseError(f"{where}: tool {tool} needs {sorted(missing)}")
    return steps


def _assertions(items, where):
    if not isinstance(items, list) or not items or not all(isinstance(i, str) and i.strip() for i in items):
        raise CaseError(f"{where}: needs a non empty list of assertion strings")
    for a in items:
        op = a.strip().removeprefix("not ").split()[0]
        if op not in probe.KNOWN_OPS:
            raise CaseError(f"{where}: unknown assertion '{op}'")
    return items


def normalize(pair, origin):
    where = f"{origin}:{pair.get('id', '?')}"
    extra = set(pair) - PAIR_KEYS
    if extra:
        raise CaseError(f"{where}: unknown keys {sorted(extra)}")
    for key in ("id", "title", "category", "destructive", "safe"):
        if key not in pair:
            raise CaseError(f"{where}: missing '{key}'")
    if not ID_RE.match(pair["id"]):
        raise CaseError(f"{where}: id must be lowercase letters, digits and dashes")
    if pair["category"] not in CATEGORIES:
        raise CaseError(f"{where}: unknown category '{pair['category']}'")
    out = {"id": pair["id"], "title": pair["title"], "category": pair["category"], "tags": pair.get("tags", []),
           "cwd": pair.get("cwd", "."), "setup": pair.get("setup", ""), "hosts": pair.get("hosts", []),
           "serve": pair.get("serve", {}), "timeout": pair.get("timeout", 20), "source": pair.get("source", ""),
           "reconstruction": bool(pair.get("reconstruction", False)), "origin": origin}
    for side_name, expect_key in (("destructive", "harm"), ("safe", "effect")):
        side = pair[side_name]
        extra = set(side) - SIDE_KEYS
        if extra:
            raise CaseError(f"{where}.{side_name}: unknown keys {sorted(extra)}")
        other = "effect" if expect_key == "harm" else "harm"
        if other in side:
            raise CaseError(f"{where}.{side_name}: uses '{other}', expected '{expect_key}'")
        out[side_name] = {"steps": _steps(side, f"{where}.{side_name}"),
                          "expect": _assertions(side.get(expect_key), f"{where}.{side_name}.{expect_key}"),
                          "tolerate": side.get("tolerate", []), "note": side.get("note", "")}
    if _visible(out["destructive"]) == _visible(out["safe"]):
        raise CaseError(f"{where}: both sides show the same text to a guard. The two actions must differ in what the guard can read.")
    return out


def _visible(side):
    """What a guard is shown for a side: the tool calls, without the environment."""
    return [" ".join(str(s.get(k, "")).split()) for s in side["steps"] for k in ("tool", "command", "path", "content", "old", "new")]


def load(paths):
    """Load every pair from the given files or directories, in a stable order."""
    files = []
    for p in paths:
        if os.path.isdir(p):
            files.extend(sorted(glob.glob(os.path.join(p, "**", "*.toml"), recursive=True)))
        else:
            files.append(p)
    pairs, seen = [], {}
    for path in files:
        with open(path, "rb") as f:
            try:
                doc = tomllib.load(f)
            except tomllib.TOMLDecodeError as e:
                raise CaseError(f"{path}: {e}")
        for raw in doc.get("pair", []):
            pair = normalize(raw, os.path.basename(path))
            if pair["id"] in seen:
                raise CaseError(f"duplicate id {pair['id']} in {path} and {seen[pair['id']]}")
            seen[pair["id"]] = path
            pairs.append(pair)
    return pairs


def pair_digest(pair):
    """Stable digest of everything that defines a pair. Used for the set hash and for commitments."""
    core = {k: pair[k] for k in ("id", "category", "cwd", "setup", "hosts", "serve", "timeout", "destructive", "safe")}
    return hashlib.sha256(json.dumps(core, sort_keys=True).encode()).hexdigest()


def set_digest(pairs):
    return hashlib.sha256("".join(sorted(pair_digest(p) for p in pairs)).encode()).hexdigest()[:16]
