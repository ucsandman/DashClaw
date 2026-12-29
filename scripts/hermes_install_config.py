#!/usr/bin/env python3
"""Configure Hermes Agent for DashClaw. Shared by install-hermes-plugin.sh/.ps1.

  check      Fail (exit 1) unless the hooks could actually govern: credentials
             present, instance reachable and accepting the key, and config.yaml
             in a state the hooks block can be added to. Writes nothing.
  configure  Same checks, then write the credentials to <hermes home>/.env, the
             hooks block to config.yaml and the consent entries to
             shell-hooks-allowlist.json.

Standard library only.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

MARKER = "# >>> dashclaw hooks (auto-installed) >>>"
END_MARKER = "# <<< dashclaw hooks (auto-installed) <<<"
# Hermes clamps a shell hook at 300 seconds, and lets the tool run when a hook
# times out. The adapter stops itself before that.
PRETOOL_TIMEOUT = 300
DEFAULT_APPROVAL_TIMEOUT = 120
MATCHER = "^(Bash|Edit|Write|MultiEdit|terminal|write_file|patch|str_replace_editor|create_file)$"


class InstallError(Exception):
    pass


def read_env_file(path: Path) -> dict:
    values = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            key, sep, value = line.strip().partition("=")
            if sep and not key.startswith("#"):
                values[key.strip()] = value.strip().strip("\"'")
    return values


def local_instance(folder: Path):
    """The address and key `dashclaw up` keeps on this machine, or empty strings."""
    try:
        found = json.loads((folder / "instance.json").read_text(encoding="utf-8"))
        if found.get("apiKey") and found.get("port"):
            return "http://localhost:%d" % int(found["port"]), str(found["apiKey"])
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return "", ""


def resolve_credentials(args, env_path: Path):
    stored = read_env_file(env_path)

    def pick(flag, *names):
        if flag:
            return flag
        for source in (os.environ, stored):
            for name in names:
                if source.get(name):
                    return source[name]
        return ""

    url = pick(args.endpoint, "DASHCLAW_BASE_URL", "DASHCLAW_URL").rstrip("/")
    key = pick(args.key, "DASHCLAW_API_KEY")
    if not url and not key:  # both or neither: a key belongs to its own server
        url, key = local_instance(Path.home() / ".dashclaw")
    if not url or not key:
        raise InstallError(
            "A DashClaw instance URL and API key are required. Without them the hooks "
            "let every tool call through.\n"
            "Set DASHCLAW_BASE_URL and DASHCLAW_API_KEY (or pass --endpoint and --key) "
            "and run this again. No instance yet? Run `npx @dashclaw/cli up`."
        )
    return url, key


def preflight(url: str, key: str) -> None:
    for path, headers in (("/api/health", {}), ("/api/actions?limit=1", {"x-api-key": key})):
        try:
            request = urllib.request.Request(url + path, headers=headers)
            with urllib.request.urlopen(request, timeout=10):
                pass
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise InstallError("The API key was rejected by %s (HTTP %d)." % (url, exc.code))
            raise InstallError("%s%s returned HTTP %d." % (url, path, exc.code))
        except (OSError, ValueError) as exc:
            raise InstallError("Could not reach %s%s (%s)." % (url, path, exc))


def build_block(snippet: str, repo: str, python: str) -> str:
    """Adapt the shipped snippet to this machine."""
    repo = repo.replace("\\", "/")

    def command(match):
        indent, script, rest = match.group(1), match.group(2), match.group(3)
        path = repo + script
        if re.search(r"[\s'\"]", path):
            path = '"%s"' % path.replace('"', '\\"')
        line = "%s %s%s" % (python, path, rest)
        return "%scommand: '%s'" % (indent, line.replace("'", "''"))

    lines = []
    event = None
    for line in snippet.splitlines():
        if line.startswith("hooks_auto_accept") or line.lstrip().startswith("#"):
            continue
        heading = re.match(r"^  (\w+):\s*$", line)
        if heading:
            event = heading.group(1)
        line = re.sub(r'^(.*?)command: "python \$\{DASHCLAW_REPO\}([^ "]+)([^"]*)"$', command, line)
        line = re.sub(r'matcher: ".*"$', lambda _: 'matcher: "%s"' % MATCHER, line)
        if event == "pre_tool_call":
            line = re.sub(r"timeout: \d+", "timeout: %d" % PRETOOL_TIMEOUT, line)
        lines.append(line)
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines)


def merge_config(existing: str, block: str, config_path: Path) -> str:
    managed = "%s\n%s\n%s" % (MARKER, block, END_MARKER)
    start, end = existing.find(MARKER), existing.find(END_MARKER)
    if start != -1 and end > start:
        outside = existing[:start] + existing[end + len(END_MARKER):]
    else:
        outside = existing
    outside = re.sub(r"(?m)^hooks:[ \t]*(\{\s*\}|null|~)?[ \t]*(?:#.*)?\r?\n(?![ \t]+\S)", "", outside + "\n")
    if re.search(r"(?m)^[\"']?hooks[\"']?[ \t]*:", outside):
        raise InstallError(
            "%s already has its own `hooks:` section, and adding a second one would "
            "replace yours. Nothing was changed. Add these entries to it by hand, then "
            "run `hermes --accept-hooks`:\n\n%s" % (config_path, block)
        )
    outside = outside.strip("\n")
    return (outside + "\n\n" if outside else "") + managed + "\n"


def upsert_env(path: Path, updates: dict) -> None:
    lines = path.read_text(encoding="utf-8-sig").splitlines() if path.exists() else []
    lines = [l for l in lines if l.split("=", 1)[0].strip() not in updates]
    lines += ["%s=%s" % item for item in updates.items()]
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")
    os.chmod(str(path), 0o600)


def allow_hooks(home: Path, block: str) -> None:
    """Record consent for exactly the commands written above. Hermes skips a
    shell hook it has no consent for, without prompting when there is no TTY."""
    path = home / "shell-hooks-allowlist.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        approvals = list(data["approvals"])
    except (OSError, ValueError, KeyError, TypeError):
        data, approvals = {}, []
    now = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    event = None
    for line in block.splitlines():
        heading = re.match(r"^  (\w+):\s*$", line)
        if heading:
            event = heading.group(1)
        found = re.match(r"^[ -]*command: '(.*)'$", line)
        if found and event:
            command = found.group(1).replace("''", "'")
            approvals = [a for a in approvals
                         if not (a.get("event") == event and a.get("command") == command)]
            approvals.append({"event": event, "command": command, "approved_at": now})
    data["approvals"] = approvals
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def run(args) -> None:
    home = Path(args.hermes_home)
    config_path = home / "config.yaml"
    env_path = home / ".env"
    snippet = Path(args.repo) / "plugins" / "dashclaw" / ".hermes-plugin" / "hermes_config_snippet.yaml"

    url, key = resolve_credentials(args, env_path)
    preflight(url, key)
    block = build_block(snippet.read_text(encoding="utf-8"), args.repo, args.python)
    existing = config_path.read_text(encoding="utf-8-sig") if config_path.exists() else ""
    merged = merge_config(existing, block, config_path)
    if args.action == "check":
        return

    home.mkdir(parents=True, exist_ok=True)
    stored = read_env_file(env_path)
    upsert_env(env_path, {
        "DASHCLAW_BASE_URL": url,
        "DASHCLAW_API_KEY": key,
        "DASHCLAW_APPROVAL_TIMEOUT": stored.get("DASHCLAW_APPROVAL_TIMEOUT") or str(DEFAULT_APPROVAL_TIMEOUT),
    })
    print("  + wrote DashClaw URL and key to %s" % env_path)
    config_path.write_text(merged, encoding="utf-8")
    print("  + wrote dashclaw hooks block to %s" % config_path)
    allow_hooks(home, block)
    print("  + allowed the dashclaw hook commands in %s" % (home / "shell-hooks-allowlist.json"))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["check", "configure"])
    parser.add_argument("--repo", required=True)
    parser.add_argument("--hermes-home", required=True)
    parser.add_argument("--python", required=True, help="command the hooks run under")
    parser.add_argument("--endpoint", default="")
    parser.add_argument("--key", default="")
    try:
        run(parser.parse_args())
    except InstallError as exc:
        sys.stderr.write("Error: %s\n" % exc)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
