"""What each channel may answer, changed the way an admin changes it.

policy.mjs signs in with the local admin password and saves the settings. An
API key is refused for this on purpose, and the harness proves that too. What
was set before the run is written to the run state before the first change, so
an interrupted run can still be put back by `teardown`.
"""
from __future__ import annotations

import json
import os
import subprocess
from typing import Any

from config import CHANNELS, HARNESS_DIR, REPO_ROOT
from emulator_driver import find_node

POLICY_SCRIPT = HARNESS_DIR / "policy.mjs"
LINKS_KEY = "APPROVAL_APPROVER_LINKS"
ROUTING_KEY = "REMOTE_APPROVAL_ROUTING"
#: The account a sign in with the local admin password gets.
LOCAL_ADMIN_ID = "usr_local_admin"
#: An account id that no organization has.
NOT_AN_ADMIN_ID = "usr_not_an_admin"
#: Their one approver is linked to a DashClaw account on the server, not in the settings.
SERVER_LINKED = ("telegram", "discord")


class PolicyError(Exception):
    pass


def switch_key(channel: str) -> str:
    return f"DASHCLAW_APPROVALS_ANY_{channel.upper()}"


POLICY_KEYS = (*(switch_key(c) for c in CHANNELS), LINKS_KEY, ROUTING_KEY)


def every_channel_open() -> dict[str, str | None]:
    """Every channel answers any request, nobody is linked in the settings, nothing is routed away."""
    return {**{switch_key(c): "true" for c in CHANNELS}, LINKS_KEY: None, ROUTING_KEY: None}


def every_channel_strict(links: dict[str, str] | None = None) -> dict[str, str | None]:
    """The product default, with these approvers linked to a DashClaw account."""
    return {**{key: None for key in POLICY_KEYS}, LINKS_KEY: json.dumps(links) if links else None}


class ChannelPolicy:
    def __init__(self, base_url: str, admin_password: str | None, api_key: str | None) -> None:
        self._password = admin_password
        self._env = {**os.environ, "DASHCLAW_URL": base_url, "MOBILE_ACCEPTANCE_ADMIN_PASSWORD": admin_password or "",
                     "MOBILE_ACCEPTANCE_API_KEY": api_key or ""}
        #: What the last change left behind, so an identical one is not sent again.
        self.now: dict[str, str | None] | None = None

    def _run(self, command: str, stdin: Any = None) -> dict[str, Any]:
        node = find_node()
        if not node:
            raise PolicyError("node was not found on PATH")
        if not self._password:
            raise PolicyError("no admin password to sign in with. Start the stack, or set MOBILE_ACCEPTANCE_ADMIN_PASSWORD.")
        try:
            done = subprocess.run([node, str(POLICY_SCRIPT), command], cwd=str(REPO_ROOT), env=self._env, input="" if stdin is None else json.dumps(stdin),
                                  capture_output=True, text=True, encoding="utf-8", timeout=120)
            return json.loads(done.stdout.strip().splitlines()[-1])
        except (subprocess.TimeoutExpired, ValueError, IndexError) as err:
            raise PolicyError(f"policy.mjs {command} gave no answer: {type(err).__name__}") from err

    def read(self) -> dict[str, str | None]:
        answer = self._run("read")
        if not answer.get("ok"):
            raise PolicyError(str(answer.get("error")))
        self.now = dict(answer["settings"])
        return dict(self.now)

    def apply(self, wanted: dict[str, str | None]) -> dict[str, str | None]:
        """Save what differs, then read all of it back."""
        now = self.now or self.read()
        changes = {key: value for key, value in wanted.items() if now.get(key) != value}
        if changes:
            answer = self._run("apply", changes)
            if not answer.get("ok"):
                self.now = None  # some of it may have been saved
                raise PolicyError(str(answer.get("error")))
            self.now = dict(answer["settings"])
        wrong = {key: self.now.get(key) for key, value in wanted.items() if (self.now or {}).get(key) != value}
        if wrong:
            raise PolicyError(f"these settings did not take the value that was saved: {', '.join(sorted(wrong))}")
        return dict(self.now or {})

    def key_refused(self) -> dict[str, Any]:
        """Every widening write, tried with an API key."""
        return self._run("key-refused")


__all__ = ["ChannelPolicy", "PolicyError", "switch_key", "every_channel_open", "every_channel_strict", "POLICY_KEYS", "LINKS_KEY", "ROUTING_KEY",
           "LOCAL_ADMIN_ID", "NOT_AN_ADMIN_ID", "SERVER_LINKED"]
