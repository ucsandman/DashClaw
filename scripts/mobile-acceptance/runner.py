"""One harness run: its evidence, its phone, its fixtures and its cases.

A scenario is a list of cases. Each case gets its own recorder and its own
state machine, always ends in CLEANED_UP or FAILED_SAFE, and never leaves an
approval of its own waiting.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any, Callable

import statemachine as sm
from assertions import AssertionRecord, CaseFailed, Recorder
from config import Manifest, Target
from dashclaw_client import ContractError, DashClawClient, Unreachable
from drivers import Driver, DriverError
from evidence import EvidenceBundle
from fixture import Approval, FixtureError, Fixtures, HeldWorker, settle_leftovers
from hub_client import HubClient, HubError
from policy import ChannelPolicy, PolicyError
from redaction import Redactor

PASS, FAIL, SKIP = "pass", "fail", "skipped"

# How a raised error maps to the spec's failure boundaries.
_BOUNDARY_OF = (
    (FixtureError, "fixture"),
    (PolicyError, "fixture"),
    (HubError, "channel_delivery"),
    (DriverError, "mobile_action"),
    (sm.PhoneMutationRefused, "mobile_action"),
    (sm.IllegalTransition, "evidence"),
    (ContractError, "backend_reconcile"),
    (Unreachable, "backend_reconcile"),
)
EXPECTED_ERRORS = tuple(kind for kind, _ in _BOUNDARY_OF)


@dataclass
class Shot:
    file: str
    caption: str
    channel: str | None


@dataclass
class CaseResult:
    id: str
    channel: str | None
    kind: str
    status: str
    records: list[AssertionRecord]
    states: list[str]
    duration_ms: int
    boundary: str | None = None
    reason: str | None = None
    shots: list[Shot] = field(default_factory=list)

    def failures(self) -> list[str]:
        lines = [f"{self.id}: {r.name}: expected {_short(r.expected)}, observed {_short(r.observed)}"
                 for r in self.records if r.status == "failed" and r.required]
        if self.status == FAIL and not lines:
            lines.append(f"{self.id}: {self.boundary}: {self.reason}")
        if self.status == SKIP:
            lines.append(f"{self.id}: not run: {self.reason}")
        return lines

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "channel": self.channel, "case": self.kind, "status": self.status, "boundary": self.boundary,
                "reason": self.reason, "states": self.states, "duration_ms": self.duration_ms,
                "screenshots": [s.file for s in self.shots]}


def _short(value: Any) -> str:
    text = str(value)
    return text if len(text) <= 220 else f"{text[:220]}…"


class CaseContext:
    """What one case works with."""

    def __init__(self, run: "Run", case_id: str, channel: str | None, kind: str) -> None:
        self.run = run
        self.id = case_id
        self.channel = channel
        self.kind = kind
        self.rec = Recorder(case=case_id, sink=lambda r: run.bundle.event(
            "assertion", case=case_id, name=r.name, status=r.status, observed=r.observed))
        self.machine = sm.StateMachine(on_transition=lambda a, b, note: run.bundle.event(
            "state", case=case_id, previous=a, state=b, note=note))
        self.approvals: list[Approval] = []
        self.workers: list[HeldWorker] = []
        self.shots: list[Shot] = []

    # Shorthands for the things every case touches.
    @property
    def driver(self) -> Driver:
        return self.run.driver

    @property
    def client(self) -> DashClawClient:
        return self.run.client

    @property
    def hub(self) -> HubClient:
        assert self.run.hub is not None
        return self.run.hub

    def check(self, name: str, expected: Any, boundary: str, *, fatal: bool = True, required: bool = True):
        return self.rec.check(name, expected, boundary, fatal=fatal, required=required)

    def create(self, label: str, act: str | None = None) -> Approval:
        return self._created(self.run.fixtures.create(label, act=act))

    def create_high_risk(self, label: str) -> Approval:
        return self._created(self.run.fixtures.create(label, high_risk=True))

    def create_review(self, label: str) -> Approval:
        """A request the strict default lets a channel answer, made with the agent's own key."""
        approval = self._created(self.run.fixtures.create_review(label))
        self.run.redactor.add(self.run.fixtures.agent_key)
        return approval

    def _created(self, approval: Approval) -> Approval:
        self.approvals.append(approval)
        self.run.bundle.event("fixture_created", case=self.id, action_id=approval.action_id, marker=approval.marker, label=approval.label)
        return approval

    def hold(self, approval: Approval) -> HeldWorker:
        worker = HeldWorker(self.client, approval, self.run.bundle.sentinels, self.run.bundle.event)
        self.workers.append(worker)
        worker.start()
        return worker

    def shoot(self, name: str, caption: str, page: str = "dashclaw", action_id: str | None = None) -> str | None:
        path = self.driver.screenshot(name, page, action_id)
        if not path:
            return None
        ref = self.run.bundle.rel(path)
        self.shots.append(Shot(ref, caption, self.channel))
        self.run.bundle.event("screenshot", case=self.id, file=ref, caption=caption)
        return ref

    def go(self, state: str, note: str | None = None) -> None:
        self.machine.transition(state, note)


class Run:
    def __init__(self, *, run_id: str, target: Target, manifest: Manifest, bundle: EvidenceBundle, redactor: Redactor,
                 client: DashClawClient, hub: HubClient | None, driver: Driver, fixtures: Fixtures,
                 log: Callable[[str], None], policy: ChannelPolicy | None = None) -> None:
        self.run_id = run_id
        self.target = target
        self.manifest = manifest
        self.bundle = bundle
        self.redactor = redactor
        self.client = client
        self.hub = hub
        self.driver = driver
        self.fixtures = fixtures
        self.log = log
        self.policy = policy
        self.results: list[CaseResult] = []
        self.preflight = Recorder(case="preflight", sink=lambda r: bundle.event(
            "assertion", case="preflight", name=r.name, status=r.status, observed=r.observed))
        self.extra_records: list[AssertionRecord] = []
        self.metrics: dict[str, Any] = {}
        self.facts: dict[str, Any] = {}
        self.push_ready = False
        self.cancelled = False
        self.cleanup_warnings: list[str] = []

    @property
    def records(self) -> list[AssertionRecord]:
        return [*self.preflight.records, *(r for result in self.results for r in result.records), *self.extra_records]

    def run_case(self, case_id: str, body: Callable[[CaseContext], None], *, channel: str | None = None,
                 kind: str = "mvp") -> CaseResult:
        ctx = CaseContext(self, case_id, channel, kind)
        started = time.monotonic()
        boundary = reason = None
        self.bundle.event("case_started", case=case_id)
        ctx.go(sm.PREFLIGHT_OK)
        try:
            body(ctx)
            if ctx.rec.failed:
                first = ctx.rec.failed[0]
                boundary, reason = first.boundary, first.name
        except CaseFailed as err:
            boundary, reason = err.boundary, str(err)
        except EXPECTED_ERRORS as err:
            boundary = next(name for kind_, name in _BOUNDARY_OF if isinstance(err, kind_))
            reason = str(err)
        except KeyboardInterrupt:
            self.cancelled = True
            self._finish(ctx, started, "cancelled", "interrupted by the operator")
            raise
        return self._finish(ctx, started, boundary, reason)

    def _finish(self, ctx: CaseContext, started: float, boundary: str | None, reason: str | None) -> CaseResult:
        if boundary and ctx.machine.state not in sm.TERMINAL:
            ctx.machine.fail(f"{boundary}: {reason}")
            self._failure_shot(ctx)
        if not boundary:
            # Assertions so far are on disk before anything is torn down.
            self.bundle.write_assertions([*self.records, *ctx.rec.records])
            ctx.go(sm.EVIDENCE_WRITTEN)
        for worker in ctx.workers:
            worker.halt()
        left = settle_leftovers(self.client, [a.action_id for a in ctx.approvals])
        with ctx.check("cleanup_complete", "no approval of this case is still waiting", "cleanup", fatal=False) as a:
            a.observed = {"still_waiting": left} if left else "none waiting"
            a.passed = not left
        if left:
            self.cleanup_warnings.append(f"{ctx.id}: still waiting: {', '.join(left)}")
            boundary = boundary or "cleanup"
            reason = reason or "approvals were left waiting"
        if ctx.machine.state == sm.EVIDENCE_WRITTEN:
            ctx.go(sm.CLEANED_UP)
        result = CaseResult(
            id=ctx.id, channel=ctx.channel, kind=ctx.kind, status=FAIL if boundary else PASS, records=ctx.rec.records,
            states=list(ctx.machine.history), duration_ms=int((time.monotonic() - started) * 1000),
            boundary=boundary, reason=reason, shots=ctx.shots,
        )
        self.results.append(result)
        self.bundle.event("case_finished", case=ctx.id, status=result.status, boundary=boundary, reason=reason)
        self.bundle.write_assertions(self.records)
        self.log(f"{result.status.upper():<5} {ctx.id} ({result.duration_ms / 1000:.1f}s){f'  {reason}' if boundary else ''}")
        return result

    def _failure_shot(self, ctx: CaseContext) -> None:
        for page in ("dashclaw", "hub", "link"):
            name = f"{ctx.id}-failure-{page}" if ctx.channel else ("failure" if page == "dashclaw" else f"failure-{page}")
            action = ctx.approvals[-1].action_id if ctx.approvals else None
            ctx.shoot(name, f"What the phone showed when {ctx.id} failed ({page})", page, action)

    def skip_case(self, case_id: str, reason: str, *, channel: str | None = None, kind: str = "mvp") -> CaseResult:
        result = CaseResult(id=case_id, channel=channel, kind=kind, status=SKIP, records=[], states=[sm.CREATED],
                            duration_ms=0, reason=reason)
        self.results.append(result)
        self.bundle.event("case_skipped", case=case_id, reason=reason)
        self.log(f"SKIP  {case_id}  {reason}")
        return result

    def set_policy(self, wanted: dict[str, str | None]) -> dict[str, str | None]:
        """Change what the channels may answer. What was there before the first change is on disk before it is made."""
        if self.policy is None:
            raise PolicyError("this run has no way to change what a channel may answer")
        if self.fixtures.found_policy is None:
            self.fixtures.found_policy = self.policy.read()
            self.fixtures.save()
        return self.policy.apply(wanted)

    def restore_policy(self) -> str:
        """Put back what set_policy found."""
        if self.fixtures.found_policy is None:
            return "never changed"
        assert self.policy is not None
        try:
            self.policy.apply(self.fixtures.found_policy)
        except PolicyError as err:
            return f"NOT put back: {err}"
        self.fixtures.found_policy = None
        self.fixtures.save()
        return "put back"

    def cleanup(self) -> None:
        """Settle everything this run created, remove its policies and put the channel policy back. Failures become explicit warnings."""
        recorder = Recorder(case="cleanup")
        # First, so a failure further down cannot leave a channel answering more than its owner allows.
        with recorder.check("channel_policy_restored", "the channel policy is as this run found it", "cleanup", fatal=False) as a:
            a.observed = self.restore_policy()
            a.passed = not a.observed.startswith("NOT")
        with recorder.check("run_cleanup", "every approval settled and the test policy removed", "cleanup", fatal=False) as a:
            left = settle_leftovers(self.client, [x.action_id for x in self.fixtures.approvals])
            removed = self.fixtures.delete_policy()
            unsubscribed = self._unsubscribe_push()
            a.observed = {"still_waiting": left, "policy_removed": bool(removed) if self.fixtures.policy else "none was created",
                          "push_subscription_removed": unsubscribed}
            a.passed = not left and (removed is not None or self.fixtures.policy is None) and unsubscribed is not False
        if recorder.failed:
            self.cleanup_warnings.extend(f"{r.name}: {_short(r.observed)}" for r in recorder.failed)
        else:
            self.fixtures.cleaned_up = True
            self.fixtures.save()
        self.extra_records.extend(recorder.records)

    def _unsubscribe_push(self) -> bool | str:
        if not self.fixtures.push_endpoint:
            return "none was made"
        answer = self.driver.page_fetch("/api/push/subscriptions", "DELETE", {"endpoint": self.fixtures.push_endpoint})
        return answer.get("status") in (200, 204)
