"""Typed assertion results, in the record shape the build spec requires.

    {"name", "status": "passed|failed|skipped", "expected", "observed",
     "started_at", "duration_ms", "artifact_refs"}

Two extra fields ride along: `case` (which scenario case the check belongs to)
and `boundary` (which failure boundary from the spec it guards).
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone
from typing import Any

PASSED = "passed"
FAILED = "failed"
SKIPPED = "skipped"

BOUNDARIES = (
    "preflight", "fixture", "backend_pending", "mobile_render", "mobile_action",
    "backend_reconcile", "continuation", "evidence", "cleanup",
    # Added for the channel matrix: a provider never got the message.
    "channel_delivery",
)


def rfc3339(ts: float | None = None) -> str:
    moment = datetime.fromtimestamp(time.time() if ts is None else ts, tz=timezone.utc)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


@dataclass
class AssertionRecord:
    name: str
    status: str
    expected: Any
    observed: Any
    started_at: str
    duration_ms: int
    artifact_refs: list[str] = field(default_factory=list)
    case: str | None = None
    boundary: str | None = None
    required: bool = True

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class CaseFailed(Exception):
    """A required assertion failed and the case cannot go on."""

    def __init__(self, boundary: str, name: str, detail: str = "") -> None:
        super().__init__(f"{boundary}: {name}{f' ({detail})' if detail else ''}")
        self.boundary = boundary
        self.name = name


class _Open:
    """One assertion being evaluated. Set `observed` and `passed` inside the block."""

    def __init__(self, recorder: "Recorder", name: str, expected: Any, boundary: str, fatal: bool, required: bool) -> None:
        self._recorder = recorder
        self.name = name
        self.expected = expected
        self.boundary = boundary
        self.fatal = fatal
        self.required = required
        self.observed: Any = None
        self.passed: bool = False
        self.artifact_refs: list[str] = []
        self._started = time.time()
        self._clock = time.monotonic()

    def __enter__(self) -> "_Open":
        return self

    def __exit__(self, exc_type, exc, _tb) -> bool:
        if exc is not None and not isinstance(exc, Exception):
            return False  # KeyboardInterrupt and friends pass straight through
        if isinstance(exc, CaseFailed):
            return False
        if exc is not None:
            self.passed = False
            self.observed = {"error": f"{type(exc).__name__}: {exc}", "observed_before_error": self.observed}
        record = AssertionRecord(
            name=self.name,
            status=PASSED if self.passed else FAILED,
            expected=self.expected,
            observed=self.observed,
            started_at=rfc3339(self._started),
            duration_ms=int((time.monotonic() - self._clock) * 1000),
            artifact_refs=list(self.artifact_refs),
            case=self._recorder.case,
            boundary=self.boundary,
            required=self.required,
        )
        self._recorder.add(record)
        if not self.passed and self.fatal:
            raise CaseFailed(self.boundary, self.name, _brief(self.observed)) from exc
        return exc is not None  # a recorded, non fatal error does not propagate


def _brief(value: Any) -> str:
    text = str(value)
    return text if len(text) <= 240 else f"{text[:240]}…"


class Recorder:
    """Collects assertion records for one case. `sink` receives each record as it lands."""

    def __init__(self, case: str | None = None, sink=None) -> None:
        self.case = case
        self.records: list[AssertionRecord] = []
        self._sink = sink

    def add(self, record: AssertionRecord) -> None:
        self.records.append(record)
        if self._sink:
            self._sink(record)

    def check(self, name: str, expected: Any, boundary: str, *, fatal: bool = True, required: bool = True) -> _Open:
        if boundary not in BOUNDARIES:
            raise ValueError(f"unknown failure boundary: {boundary}")
        return _Open(self, name, expected, boundary, fatal, required)

    def skip(self, name: str, expected: Any, reason: str, boundary: str) -> AssertionRecord:
        record = AssertionRecord(
            name=name, status=SKIPPED, expected=expected, observed=f"skipped: {reason}",
            started_at=rfc3339(), duration_ms=0, case=self.case, boundary=boundary, required=False,
        )
        self.add(record)
        return record

    @property
    def failed(self) -> list[AssertionRecord]:
        return [r for r in self.records if r.status == FAILED and r.required]

    @property
    def ok(self) -> bool:
        return not self.failed
