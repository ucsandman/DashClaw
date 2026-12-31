"""The phone, as the orchestrator sees it.

Two drivers implement this interface:

  emulator   Chromium with a phone device descriptor, driven through the Node
             Playwright bridge (emulator_driver.py and emulator-driver.mjs).
             It drives the real /approve page and the emulator hub's provider
             apps. This is the default and the only one that proves channels.
  sidetap    The physical iPhone path from the build spec (sidetap_driver.py).

Operations are semantic. A caller names the fixture's unique marker and the
action id, never a position on screen.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path
from typing import Any


class DriverError(Exception):
    """The phone could not do what was asked. `kind` says why in one word."""

    def __init__(self, kind: str, message: str, detail: dict[str, Any] | None = None) -> None:
        super().__init__(f"{kind}: {message}")
        self.kind = kind
        self.message = message
        self.detail = detail or {}


class Unsupported(DriverError):
    def __init__(self, message: str) -> None:
        super().__init__("unsupported", message)


class DriverUnavailable(DriverError):
    """The driver cannot run at all here (missing binary, no device). Fails closed."""

    def __init__(self, message: str) -> None:
        super().__init__("unavailable", message)


@dataclass
class DoctorCheck:
    name: str
    ok: bool
    detail: str
    fix: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "ok": self.ok, "detail": self.detail, "fix": self.fix}


# How a tap result is read everywhere: `ambiguous` true means the tap was sent
# and no answer was seen. It is never sent again.
DecisionResult = dict


class Driver(ABC):
    name = "abstract"
    #: What this driver can do beyond the /approve queue.
    capabilities: frozenset[str] = frozenset()

    @abstractmethod
    def doctor(self) -> list[DoctorCheck]:
        """Every dependency this driver needs, checked one by one."""

    @abstractmethod
    def start(self, screenshots_dir: Path) -> dict[str, Any]:
        """Connect to the phone. Returns facts about it (device, viewport)."""

    @abstractmethod
    def stop(self) -> None: ...

    # ── the /approve queue ───────────────────────────────────────────────────
    @abstractmethod
    def open_approve(self) -> dict[str, Any]:
        """Bring /approve to the foreground. Returns {"auth": signed_out | authenticated_admin | ...}."""

    @abstractmethod
    def sign_in(self) -> dict[str, Any]:
        """Sign in with the run's admin password, where the driver is allowed to."""

    @abstractmethod
    def find_card(self, marker: str, timeout_ms: int = 0) -> dict[str, Any]:
        """Cards carrying the marker: {"count", "cards": [{"goal", "agent", "text", "allow_controls", ...}]}."""

    @abstractmethod
    def decide_on_card(self, marker: str, action_id: str, decision: str, note: str | None = None) -> DecisionResult: ...

    @abstractmethod
    def wait_card_gone(self, marker: str, timeout_ms: int) -> dict[str, Any]: ...

    @abstractmethod
    def layout(self) -> dict[str, Any]: ...

    @abstractmethod
    def screenshot(self, name: str, page: str = "dashclaw", action_id: str | None = None) -> str | None:
        """Save a screenshot at a named checkpoint. Returns its path, or None when none could be taken."""

    # ── optional surfaces ────────────────────────────────────────────────────
    def page_states(self) -> dict[str, Any]:
        raise Unsupported(f"the {self.name} driver cannot show the loading and error states on demand")

    def page_fetch(self, path: str, method: str = "GET", body: Any = None) -> dict[str, Any]:
        raise Unsupported(f"the {self.name} driver cannot call an API from the signed in page")

    def session_request(self, path: str, session: str, body: Any = None, method: str = "POST") -> dict[str, Any]:
        raise Unsupported(f"the {self.name} driver cannot send a request without the phone's session")

    def push_control(self) -> dict[str, Any]:
        raise Unsupported(f"the {self.name} driver cannot read the notification control")

    def channel_messages(self, channel: str, action_id: str, state: str | None = None, timeout_ms: int = 0) -> dict[str, Any]:
        raise Unsupported(f"the {self.name} driver does not drive provider apps")

    def channel_tap(self, channel: str, action_id: str, decision: str, message_id: str | None = None) -> DecisionResult:
        raise Unsupported(f"the {self.name} driver does not drive provider apps")

    def channel_reply(self, channel: str, action_id: str, text: str) -> DecisionResult:
        raise Unsupported(f"the {self.name} driver does not drive provider apps")

    def open_link(self, url: str) -> dict[str, Any]:
        raise Unsupported(f"the {self.name} driver does not open approval links")

    def decide_on_link(self, action_id: str, decision: str, note: str | None = None) -> DecisionResult:
        raise Unsupported(f"the {self.name} driver does not open approval links")

    def console_errors(self) -> list[dict[str, Any]]:
        return []
