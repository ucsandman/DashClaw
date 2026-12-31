"""Client for the emulator hub's control API (scripts/mobile-acceptance/emulators/hub.mjs)."""
from __future__ import annotations

import time
from typing import Any

from dashclaw_client import Response, Unreachable, http_json


#: The env setting that names a channel's approvers. The first of them is the person who acts.
APPROVER_LISTS = {"slack": "SLACK_APPROVER_USER_IDS", "teams": "TEAMS_APPROVER_AAD_IDS", "email": "APPROVAL_EMAIL_TO",
                  "sms": "SMS_APPROVER_NUMBERS", "pagerduty": "PAGERDUTY_APPROVER_USER_IDS",
                  "telegram": "TELEGRAM_ADMIN_CHAT_ID", "discord": "DISCORD_APPROVER_USER_ID"}


class HubError(Exception):
    pass


class HubClient:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")

    def _get(self, path: str) -> Any:
        res = http_json("GET", f"{self.base_url}{path}", timeout=10)
        if res.status != 200 or res.body is None:
            raise HubError(f"hub GET {path}: HTTP {res.status} {res.text[:200]}")
        return res.body

    def health(self) -> dict[str, Any]:
        return self._get("/_control/health")

    def channels(self) -> list[str]:
        return list(self.health().get("channels") or [])

    def state(self, channel: str) -> dict[str, Any]:
        return self._get(f"/_control/state?channel={channel}")

    def timeline(self) -> list[dict[str, Any]]:
        return list(self._get("/_control/timeline").get("events") or [])

    def received(self, channel: str, since_ms: float) -> list[str]:
        """What DashClaw put on the wire to this provider since then, body by body, exactly as it came in."""
        rows = self._get(f"/_control/received?since={int(since_ms)}").get("received") or []
        return [str(r.get("body") or "") for r in rows if r.get("channel") == channel]

    def approver(self, channel: str) -> str:
        """Who DashClaw says the first approver of a channel is, as `channel:id`. The rest of that answer is secret and stays here."""
        listed = str(self._get("/_control/env").get(APPROVER_LISTS[channel]) or "")
        first = listed.split(",")[0].strip()
        if not first:
            raise HubError(f"the hub names no approver for {channel}")
        return f"{channel}:{first}"

    def captures(self) -> list[dict[str, Any]]:
        return list(self._get("/_control/captures").get("captures") or [])

    def act(self, **payload: Any) -> Response:
        """POST /_control/act. A 422 means the module had nothing to act on, and says why."""
        body = {k: v for k, v in payload.items() if v is not None}
        return http_json("POST", f"{self.base_url}/_control/act", payload=body, timeout=30)

    # ── reading messages ─────────────────────────────────────────────────────
    def messages(self, channel: str, action_id: str) -> list[dict[str, Any]]:
        return [m for m in (self.state(channel).get("messages") or []) if m.get("actionId") == action_id]

    def request_messages(self, channel: str, action_id: str) -> list[dict[str, Any]]:
        """The approval request itself, not the replies and notes filed under the same action."""
        return [m for m in self.messages(channel, action_id) if m.get("state") in ("pending", "cleared")]

    def deliveries(self, action_id: str) -> dict[str, dict[str, Any]]:
        """First 'delivered' event per channel for one action."""
        first: dict[str, dict[str, Any]] = {}
        for event in self.timeline():
            if event.get("kind") == "delivered" and event.get("actionId") == action_id:
                first.setdefault(event["channel"], event)
        return first

    def wait_delivered(self, action_id: str, channels: list[str], timeout: float = 10.0) -> dict[str, dict[str, Any]]:
        """Wait until every named channel has a delivery for the action, or the time is up."""
        deadline = time.monotonic() + timeout
        found = self.deliveries(action_id)
        while not all(c in found for c in channels) and time.monotonic() < deadline:
            time.sleep(0.05)
            found = self.deliveries(action_id)
        return found

    def wait_messages(self, channel: str, action_id: str, copies: int = 1, timeout: float = 15.0) -> list[dict[str, Any]]:
        """Wait until the channel shows this many messages about the action, whether they can be answered or not."""
        deadline = time.monotonic() + timeout
        seen = self.messages(channel, action_id)
        while len(seen) < copies and time.monotonic() < deadline:
            time.sleep(0.05)
            seen = self.messages(channel, action_id)
        return seen

    def wait_state(self, channel: str, action_id: str, wanted: str, timeout: float = 8.0) -> list[dict[str, Any]]:
        """Wait until every request message for the action on this channel is in `wanted`. Returns what was last seen."""
        deadline = time.monotonic() + timeout
        seen = self.request_messages(channel, action_id)
        while not (seen and all(m.get("state") == wanted for m in seen)) and time.monotonic() < deadline:
            time.sleep(0.1)
            seen = self.request_messages(channel, action_id)
        return seen


def view_text(message: dict[str, Any]) -> str:
    """Everything a person could read in one message."""
    parts = [message.get("title"), *(message.get("lines") or []), message.get("code"), message.get("footer"),
             message.get("resolvedText")]
    return "\n".join(str(p) for p in parts if p)


__all__ = ["HubClient", "HubError", "Unreachable", "view_text"]
