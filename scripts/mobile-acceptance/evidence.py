"""The evidence bundle: artifacts/mobile-acceptance/<run-id>/.

    outcome.json      the final task outcome record
    report.md         the same story for a person
    assertions.json   every assertion record
    timeline.jsonl    every state transition and event, in order
    metrics.json      latency numbers, when a run measured any
    matrix.json       channel by case results, when a run had a matrix
    screenshots/      pending.png, resolved.png, failure.png and per case shots

Files are rewritten after every case, so an interrupted run still leaves a
bundle that says how far it got. Everything passes through the Redactor.
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any, Iterable

from assertions import AssertionRecord, FAILED, PASSED, SKIPPED, rfc3339
from redaction import Redactor

OUTCOME_STATUSES = ("completed", "failed", "partial", "cancelled")


class EvidenceError(Exception):
    pass


class DuplicateRunId(EvidenceError):
    pass


def build_outcome(
    run_id: str, status: str, summary: str, duration_ms: int, artifact_dir: str,
    *, needs_review: bool, error: str | None,
) -> dict[str, Any]:
    """The required final outcome record, with exactly the fields the spec names."""
    if status not in OUTCOME_STATUSES:
        raise ValueError(f"unknown outcome status: {status}")
    return {
        "task_id": run_id if run_id.startswith("mobile_acceptance_") else f"mobile_acceptance_{run_id}",
        "status": status,
        "summary": summary,
        "cost_usd": 0.0,
        "duration_ms": int(duration_ms),
        "artifacts": [artifact_dir],
        "needs_review": bool(needs_review),
        "error": error,
    }


def decide_status(*, cancelled: bool, failed_required: int, cases_failed: int, cases_skipped: int,
                  cases_passed: int, evidence_ok: bool) -> str:
    """Success is never reported when reconciliation, continuation or evidence writing failed."""
    if cancelled:
        return "cancelled"
    if failed_required or cases_failed or not evidence_ok:
        return "partial" if cases_passed and (cases_failed or failed_required) and evidence_ok else "failed"
    if cases_skipped:
        return "partial"
    return "completed"


class EvidenceBundle:
    def __init__(self, artifacts_root: Path, run_id: str, redactor: Redactor, repo_root: Path) -> None:
        self.run_id = run_id
        self.dir = artifacts_root / run_id
        self.repo_root = repo_root
        self.redactor = redactor
        self._started = time.monotonic()
        try:
            self.dir.mkdir(parents=True, exist_ok=False)
        except FileExistsError as exc:
            raise DuplicateRunId(f"a run with id {run_id} already has an evidence bundle") from exc
        self.screenshots = self.dir / "screenshots"
        self.screenshots.mkdir()
        self.sentinels = self.dir / "sentinels"
        self.sentinels.mkdir()
        self.timeline_path = self.dir / "timeline.jsonl"
        self.timeline_path.touch()
        self.write_errors: list[str] = []

    # Paths are recorded relative to the repo, the way the spec writes them.
    def rel(self, path: Path | str) -> str:
        path = Path(path)
        try:
            return path.resolve().relative_to(self.repo_root.resolve()).as_posix()
        except ValueError:
            return path.as_posix()

    @property
    def artifact_ref(self) -> str:
        return self.rel(self.dir)

    def event(self, event: str, **fields: Any) -> None:
        line = {"at": rfc3339(), "t_ms": int((time.monotonic() - self._started) * 1000), "event": event}
        line.update(self.redactor.data(fields))
        try:
            with self.timeline_path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(line, ensure_ascii=False, default=str) + "\n")
        except OSError as exc:
            self.write_errors.append(f"timeline: {exc}")

    def _write_json(self, name: str, payload: Any) -> None:
        target = self.dir / name
        tmp = self.dir / f".{name}.tmp"
        try:
            tmp.write_text(json.dumps(self.redactor.data(payload), indent=2, ensure_ascii=False, default=str) + "\n", encoding="utf-8")
            os.replace(tmp, target)
        except OSError as exc:
            self.write_errors.append(f"{name}: {exc}")

    def write_assertions(self, records: Iterable[AssertionRecord]) -> None:
        self._write_json("assertions.json", [r.to_dict() for r in records])

    def write_json(self, name: str, payload: Any) -> None:
        self._write_json(name, payload)

    def write_outcome(self, outcome: dict[str, Any]) -> None:
        self._write_json("outcome.json", outcome)

    def write_report(self, markdown: str) -> None:
        try:
            (self.dir / "report.md").write_text(self.redactor.text(markdown), encoding="utf-8")
        except OSError as exc:
            self.write_errors.append(f"report.md: {exc}")

    def verify(self, required: Iterable[str] = ("outcome.json", "report.md", "assertions.json", "timeline.jsonl")) -> list[str]:
        """Names of required files that are missing or empty. Empty list means the bundle is whole."""
        missing = [name for name in required if not (self.dir / name).is_file() or (self.dir / name).stat().st_size == 0]
        return missing + self.write_errors


def summarize(records: list[AssertionRecord]) -> dict[str, int]:
    return {
        "passed": sum(1 for r in records if r.status == PASSED),
        "failed": sum(1 for r in records if r.status == FAILED),
        "skipped": sum(1 for r in records if r.status == SKIPPED),
    }


def md_table(headers: list[str], rows: list[list[Any]]) -> str:
    line = lambda cells: "| " + " | ".join(str(c) for c in cells) + " |"
    return "\n".join([line(headers), line(["---"] * len(headers)), *[line(r) for r in rows]])
