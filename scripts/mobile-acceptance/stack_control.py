"""Find, start and read the local stack (stack.mjs).

The orchestrator never starts the hub or DashClaw itself. It asks stack.mjs,
which owns the processes, and reads the run's API key and admin password from
the secrets file that stack.mjs names. Those values go straight into the
Redactor and are never printed.
"""
from __future__ import annotations

import json
import os
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from config import DEFAULT_BASE_URL, DEFAULT_HUB_URL, HARNESS_DIR, REPO_ROOT, STACK_STATE_DIR, Target
from emulator_driver import find_node

STACK_SCRIPT = HARNESS_DIR / "stack.mjs"
STATE_FILE = STACK_STATE_DIR / "stack.json"
START_TIMEOUT_SECONDS = 480


class StackError(Exception):
    pass


@dataclass
class Credentials:
    api_key: str | None = None
    admin_password: str | None = None
    source: str = "none"


@dataclass
class StackStatus:
    running: bool
    base_url: str | None = None
    hub_url: str | None = None
    mode: str | None = None
    channels: list[str] = field(default_factory=list)
    prepare: dict[str, Any] = field(default_factory=dict)
    server_approver: str | None = None
    error: str | None = None


def _node() -> str:
    node = find_node()
    if not node:
        raise StackError("node was not found on PATH. Install Node 20 or newer.")
    return node


def status(timeout: float = 60) -> StackStatus:
    """What stack.mjs says about itself. Exit code 3 means it is not running."""
    try:
        done = subprocess.run([_node(), str(STACK_SCRIPT), "--status", "--json"], cwd=str(REPO_ROOT),
                              capture_output=True, text=True, encoding="utf-8", timeout=timeout)
        view = json.loads(done.stdout.strip().splitlines()[-1])
    except (OSError, ValueError, IndexError, subprocess.TimeoutExpired) as err:
        return StackStatus(running=False, error=f"stack.mjs --status gave no answer: {err}")
    urls = view.get("urls") or {}
    return StackStatus(
        running=bool(view.get("running")), base_url=urls.get("dashclaw"), hub_url=urls.get("hub"), mode=view.get("mode"),
        channels=list(view.get("channels") or []), prepare=view.get("prepare") or {},
        server_approver=view.get("server_approver"), error=view.get("error"),
    )


def start(log: Callable[[str], None]) -> StackStatus:
    """Start the stack in the background and wait until it says it is healthy."""
    log("the local stack is not up, starting it (the first start compiles and can take a few minutes)")
    try:
        done = subprocess.run([_node(), str(STACK_SCRIPT), "--once", "--json"], cwd=str(REPO_ROOT),
                              capture_output=True, text=True, encoding="utf-8", timeout=START_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired as err:
        raise StackError(f"the stack was not healthy within {START_TIMEOUT_SECONDS}s. See {STACK_STATE_DIR / 'stack.log'}") from err
    if done.returncode != 0:
        reason = (done.stderr or done.stdout).strip().splitlines()
        raise StackError(f"the stack did not start: {reason[-1] if reason else 'no message'}")
    return status()


def is_stack_target(target: Target) -> bool:
    return target.base_url == DEFAULT_BASE_URL and target.hub_url == DEFAULT_HUB_URL


def credentials(target: Target, env: dict[str, str] | None = None) -> Credentials:
    """The stack's own generated credentials for the stack, else what the caller put in the environment."""
    env = os.environ if env is None else env
    if is_stack_target(target):
        try:
            state = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            secrets = json.loads(Path(state["secrets_file"]).read_text(encoding="utf-8"))
            return Credentials(secrets.get("api_key"), secrets.get("admin_password"), "stack secrets file")
        except (OSError, ValueError, KeyError, TypeError):
            pass
    key = env.get("MOBILE_ACCEPTANCE_API_KEY") or env.get("DASHCLAW_API_KEY")
    password = env.get("MOBILE_ACCEPTANCE_ADMIN_PASSWORD") if target.is_local else None
    return Credentials(key, password, "environment" if key else "none")
