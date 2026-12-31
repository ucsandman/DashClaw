"""Shared by the unit tests: the import path, and stand ins for the phone and for DashClaw."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

HARNESS = Path(__file__).resolve().parent.parent
if str(HARNESS) not in sys.path:
    sys.path.insert(0, str(HARNESS))

from config import Manifest, Target  # noqa: E402
from dashclaw_client import Response, Unreachable  # noqa: E402
from drivers import DoctorCheck, Driver  # noqa: E402
from evidence import EvidenceBundle  # noqa: E402
from fixture import Approval  # noqa: E402
from redaction import Redactor  # noqa: E402
from runner import Run  # noqa: E402

RUN_ID = "mobile_acceptance_20260101T000000Z_abcdef12"
FIXTURES = Path(__file__).resolve().parent / "fixtures"


def screen(name: str) -> list[dict[str, Any]]:
    """One sanitized accessibility tree, as SideTap's ocr is expected to return it."""
    return json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))["elements"]


class FakeClient:
    """DashClaw in memory. `unreachable` makes every call fail the way a dropped network does."""

    def __init__(self) -> None:
        self.status: dict[str, str] = {}
        self.decisions: list[tuple[str, str]] = []
        self.outcomes: list[tuple[str, str]] = []
        self.unreachable = False
        self.ignores_decisions = False

    def get_action(self, action_id: str) -> dict[str, Any]:
        if self.unreachable:
            raise Unreachable("GET: connection refused")
        return {"action_id": action_id, "status": self.status[action_id]}

    def decide(self, action_id: str, decision: str, reasoning: str | None = None) -> Response:
        if self.unreachable:
            raise Unreachable("POST: connection refused")
        self.decisions.append((action_id, decision))
        if not self.ignores_decisions:
            self.status[action_id] = "running" if decision == "allow" else "failed"
        return Response(200, {}, "{}")

    def post_outcome(self, action_id: str, status: str, summary: str) -> Response:
        self.outcomes.append((action_id, status))
        self.status[action_id] = status
        return Response(200, {}, "{}")


class FakeFixtures:
    def __init__(self, client: FakeClient) -> None:
        self.client = client
        self.approvals: list[Approval] = []
        self.policy: dict[str, Any] | None = {"policy_id": "gp_test"}
        self.push_endpoint = None
        self.found_policy: dict[str, str | None] | None = None
        self.cleaned_up = False
        self.policy_deleted = 0

    def create(self, label: str, act: str | None = None) -> Approval:
        n = len(self.approvals) + 1
        approval = Approval(action_id=f"act_{n}", marker=f"MA-abcdef12-{n:03d}", goal=label, agent_id="agent", action_type="type",
                            created_at_ms=0, expires_at=None, label=label)
        self.client.status[approval.action_id] = "pending_approval"
        self.approvals.append(approval)
        return approval

    def delete_policy(self) -> dict[str, Any]:
        self.policy_deleted += 1
        return {"ok": True}

    def save(self) -> None:
        pass


class FakePhone(Driver):
    name = "fake"

    def __init__(self) -> None:
        self.shots: list[str] = []

    def doctor(self) -> list[DoctorCheck]:
        return []

    def start(self, screenshots_dir: Path) -> dict[str, Any]:
        return {"device": "fake"}

    def stop(self) -> None: ...

    def open_approve(self) -> dict[str, Any]:
        return {"auth": "authenticated_admin"}

    def sign_in(self) -> dict[str, Any]:
        return {}

    def find_card(self, marker: str, timeout_ms: int = 0) -> dict[str, Any]:
        return {"count": 0, "cards": []}

    def decide_on_card(self, marker: str, action_id: str, decision: str, note: str | None = None) -> dict[str, Any]:
        return {}

    def wait_card_gone(self, marker: str, timeout_ms: int) -> dict[str, Any]:
        return {"gone": True}

    def layout(self) -> dict[str, Any]:
        return {}

    def screenshot(self, name: str, page: str = "dashclaw", action_id: str | None = None) -> str | None:
        self.shots.append(name)
        return None


class RunCase(unittest.TestCase):
    """A Run wired to the stand ins, with a real evidence bundle in a temporary folder."""

    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.client = FakeClient()
        self.fixtures = FakeFixtures(self.client)
        self.phone = FakePhone()
        self.lines: list[str] = []
        redactor = Redactor()
        self.bundle = EvidenceBundle(self.root / "artifacts", RUN_ID, redactor, self.root)
        self.run_ = Run(
            run_id=RUN_ID, target=Target("local", "http://localhost:3210", "http://127.0.0.1:4010", "local"),
            manifest=Manifest("test", True, True, ("local",), 10, ()), bundle=self.bundle, redactor=redactor,
            client=self.client, hub=None, driver=self.phone, fixtures=self.fixtures, log=self.lines.append)
