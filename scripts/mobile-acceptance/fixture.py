"""Test fixtures: the run's policy, its approvals, its run state and the held worker.

Every approval is made through fixtures.mjs, which goes through the same
public API a governed agent uses. The run state file lists every action this
run created. It is what `teardown` reads after an interrupted run, and it is
the allowlist fixtures.mjs checks before it moves an expiry time.
"""
from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from config import HARNESS_DIR, REPO_ROOT, RunIdentity, run_identity
from dashclaw_client import ContractError, DashClawClient, Unreachable
from emulator_driver import find_node

FIXTURES_SCRIPT = HARNESS_DIR / "fixtures.mjs"
RUN_STATE_NAME = "run-state.json"


class FixtureError(Exception):
    pass


class FixtureRefused(FixtureError):
    """A safety rule in fixtures.mjs said no. Nothing was changed."""


def parse_time_ms(value: str | None) -> float | None:
    """An API timestamp as epoch milliseconds."""
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp() * 1000
    except ValueError:
        return None


@dataclass
class Approval:
    action_id: str
    marker: str
    goal: str
    agent_id: str
    action_type: str
    created_at_ms: float
    expires_at: str | None
    label: str
    raw: dict[str, Any] = field(default_factory=dict)
    #: The policy that holds it, when that is not the run's own one.
    policy_id: str | None = None

    @property
    def command(self) -> str:
        """What will run, when the request says so. The goal is only what the agent calls it."""
        return str(self.raw.get("command") or "")

    @property
    def agent_text(self) -> list[str]:
        """What the agent wrote. A channel with the strict default may carry none of it."""
        return [str(x) for x in self.raw.get("agent_text") or []]


class Fixtures:
    def __init__(self, base_url: str, api_key: str, run_id: str, state_path: Path, ttl_minutes: int = 10) -> None:
        self.base_url = base_url
        self.identity: RunIdentity = run_identity(run_id)
        self.state_path = state_path
        self.ttl_minutes = ttl_minutes
        self.policy: dict[str, Any] | None = None
        self.approvals: list[Approval] = []
        self.push_endpoint: str | None = None
        #: What the channel policy was before this run changed it. Kept until it is put back.
        self.found_policy: dict[str, str | None] | None = None
        self.review_policy: dict[str, Any] | None = None
        self.agent_key_id: str | None = None
        self.agent_key: str | None = None
        self._reviews = 0
        self.cleaned_up = False
        self._env = {**os.environ, "MOBILE_ACCEPTANCE_API_KEY": api_key}

    def _run(self, *args: str) -> dict[str, Any]:
        node = find_node()
        if not node:
            raise FixtureError("node was not found on PATH")
        try:
            done = subprocess.run([node, str(FIXTURES_SCRIPT), *args], cwd=str(REPO_ROOT), env=self._env,
                                  capture_output=True, text=True, encoding="utf-8", timeout=90)
        except subprocess.TimeoutExpired as err:
            raise FixtureError(f"fixtures.mjs {args[0]} gave no answer in 90s") from err
        try:
            answer = json.loads(done.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError) as err:
            raise FixtureError(f"fixtures.mjs {args[0]} answered nothing readable: {done.stderr.strip()[:300]}") from err
        if not answer.get("ok"):
            kind = FixtureRefused if answer.get("refused") else FixtureError
            raise kind(f"fixtures.mjs {args[0]}: {answer.get('error')}")
        return answer

    def save(self) -> None:
        state = {
            "run_id": self.identity.run_id,
            "target": {"base_url": self.base_url},
            "policy_id": (self.policy or {}).get("policy_id"),
            "review_policy_id": (self.review_policy or {}).get("policy_id"),
            "agent_key_id": self.agent_key_id,
            "found_channel_policy": self.found_policy,
            "actions": [{"action_id": a.action_id, "marker": a.marker, "label": a.label} for a in self.approvals],
            "push_endpoint": self.push_endpoint,
            "cleaned_up": self.cleaned_up,
        }
        self.state_path.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")

    def ensure_policy(self) -> dict[str, Any]:
        """The one policy that holds this run's test action type, for this run's test agent only."""
        if self.policy is None:
            self.policy = self._run("policy", "--dashclaw", self.base_url, "--run-id", self.identity.run_id)
            self.save()
        return self.policy

    def create(self, label: str, *, high_risk: bool = False, act: str | None = None) -> Approval:
        """`act` sends a command next to the description: 'mismatch' or 'long' (acts.mjs)."""
        self.ensure_policy()
        marker = self.identity.marker(len(self.approvals) + 1)
        made = self._run("approval", "--dashclaw", self.base_url, "--run-id", self.identity.run_id, "--marker", marker,
                         "--label", label, "--wait-seconds", str(self.ttl_minutes * 60), *(["--high-risk"] if high_risk else []),
                         *(["--act", act] if act else []))
        return self._keep(made, marker, label, None)

    def create_review(self, label: str) -> Approval:
        """A request that a channel with the strict default may answer, asked for by an agent with a key of its own."""
        if self.review_policy is None:
            self.review_policy = self._run("review-policy", "--dashclaw", self.base_url, "--run-id", self.identity.run_id)
            self.save()
        if self.agent_key is None:
            made = self._run("agent-key", "--dashclaw", self.base_url, "--run-id", self.identity.run_id)
            self.agent_key_id, self.agent_key = made["key_id"], made["raw_key"]
            self._env["MOBILE_ACCEPTANCE_AGENT_KEY"] = self.agent_key
            self.save()
        self._reviews += 1
        made = self._run("review", "--dashclaw", self.base_url, "--run-id", self.identity.run_id, "--number", str(self._reviews),
                         "--wait-seconds", str(self.ttl_minutes * 60))
        return self._keep(made, self.identity.marker(len(self.approvals) + 1), label, self.review_policy["policy_id"])

    def _keep(self, made: dict[str, Any], marker: str, label: str, policy_id: str | None) -> Approval:
        approval = Approval(
            action_id=made["action_id"], marker=marker, goal=made["declared_goal"], agent_id=made["agent_id"],
            action_type=made["action_type"], created_at_ms=parse_time_ms(made.get("created_at")) or float(made["client_received_at_ms"]),
            expires_at=made.get("approval_expires_at"), label=label, raw=made, policy_id=policy_id,
        )
        self.approvals.append(approval)
        self.save()
        return approval

    def expire(self, approval: Approval) -> dict[str, Any]:
        """Time travel for one approval this run created. fixtures.mjs enforces every safety rule again."""
        self.save()
        return self._run("expire", "--dashclaw", self.base_url, "--run-state", str(self.state_path), "--action", approval.action_id)

    def delete_policy(self) -> dict[str, Any] | None:
        """Remove the policies of this run and revoke its agent key. None when there was nothing."""
        done = None
        for policy in (self.policy, self.review_policy):
            if policy is not None:
                done = self._run("policy-delete", "--dashclaw", self.base_url, "--policy-id", str(policy["policy_id"]))
        if self.agent_key_id:
            done = self._run("agent-key-revoke", "--dashclaw", self.base_url, "--key-id", self.agent_key_id)
        return done


def settle_leftovers(client: DashClawClient, action_ids: list[str]) -> list[str]:
    """Deny every listed action that is still waiting. Returns the ones that could not be settled."""
    left = []
    for action_id in action_ids:
        try:
            if client.get_action(action_id)["status"] != "pending_approval":
                continue
            client.decide(action_id, "deny", "Mobile acceptance cleanup")
            if client.get_action(action_id)["status"] == "pending_approval":
                left.append(action_id)
        except (ContractError, Unreachable):
            left.append(action_id)
    return left


class HeldWorker(threading.Thread):
    """The agent that is waiting for the answer.

    It polls GET /api/actions/{id}, the way a governed agent waits. On an
    approval it runs the protected step once: it creates a sentinel file that
    may exist only once, then reports a harmless completed outcome. On
    anything else it runs nothing.
    """

    POLL_SECONDS = 0.25

    def __init__(self, client: DashClawClient, approval: Approval, sentinels: Path,
                 event: Callable[..., None] | None = None) -> None:
        super().__init__(name=f"held-worker-{approval.marker}", daemon=True)
        self.client = client
        self.approval = approval
        self.sentinel = sentinels / f"{approval.marker}.json"
        self.executions = 0
        self.refused_duplicates = 0
        self.seen_status: str | None = None
        self.outcome_status: int | None = None
        self.error: str | None = None
        self._event = event or (lambda *_a, **_k: None)
        self._halt = threading.Event()
        self._settled = threading.Event()

    def run(self) -> None:
        while not self._halt.is_set():
            try:
                self.seen_status = self.client.get_action(self.approval.action_id)["status"]
            except (ContractError, Unreachable) as err:
                self.error = str(err)[:200]
            if self.seen_status not in (None, "pending_approval"):
                if self.seen_status == "running":
                    self.resume()
                break
            self._halt.wait(self.POLL_SECONDS)
        self._settled.set()

    def resume(self) -> bool:
        """Run the protected step. True when it ran, False when it had already run."""
        try:
            with self.sentinel.open("x", encoding="utf-8") as handle:
                json.dump({"marker": self.approval.marker, "action_id": self.approval.action_id, "at_ms": int(time.time() * 1000)}, handle)
        except FileExistsError:
            self.refused_duplicates += 1
            self._event("continuation_refused", marker=self.approval.marker, reason="the sentinel already exists")
            return False
        self.executions += 1
        self._event("continuation_ran", marker=self.approval.marker, action_id=self.approval.action_id)
        try:
            self.outcome_status = self.client.post_outcome(
                self.approval.action_id, "completed", f"Sentinel written for {self.approval.marker}").status
        except Unreachable as err:
            self.error = str(err)[:200]
        return True

    def wait_settled(self, timeout: float = 10.0) -> bool:
        return self._settled.wait(timeout)

    def halt(self) -> None:
        self._halt.set()
