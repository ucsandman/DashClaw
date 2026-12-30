"""The report for a person, and the one machine readable matrix summary."""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from assertions import rfc3339
from config import CHANNELS
from evidence import md_table, summarize
from runner import FAIL, PASS, CaseResult, Run

LATEST_NAME = "latest-matrix.json"
MAIN = ("allow", "deny", "expiry", "elsewhere")
OLD_CHANNELS = ("telegram", "discord")


def _verdict(results: list[CaseResult]) -> str:
    """pass only when every case that stands behind this cell was seen to pass."""
    return PASS if results and all(r.status == PASS for r in results) else FAIL


def build_latest(run: Run, channels: list[str] | None = None) -> dict[str, Any]:
    """The owner page's input. The shape is fixed: see README.md, "The summary file"."""
    out: dict[str, Any] = {"ranAt": rfc3339(), "runId": run.run_id, "channels": {}, "screenshots": []}
    timed = run.metrics.get("channels") or {}
    for channel in channels or list(CHANNELS):
        mine = [r for r in run.results if r.channel == channel]
        numbers = timed.get(channel) or {}
        failures = [line for r in mine for line in r.failures()]
        failures += [f"{channel}: {line}" for line in numbers.get("failures") or []]
        for kind in MAIN:
            if not any(r.kind == kind for r in mine):
                failures.append(f"{channel}-{kind}: not run")
        negative = {r.kind.split(":", 1)[1]: _verdict([r]) for r in mine if r.kind.startswith("negative:")}
        strict = {r.kind.split(":", 1)[1]: _verdict([r]) for r in mine if r.kind.startswith("strict:")}
        out["channels"][channel] = {
            **{kind: _verdict([r for r in mine if r.kind == kind]) for kind in MAIN},
            "negative": negative,
            "strict": strict,
            "deliveryMs": _samples(numbers.get("delivery_ms")),
            "resolveMs": _samples(numbers.get("resolve_ms")),
            "failures": [run.redactor.text(line) for line in failures],
        }
        for result in mine:
            out["screenshots"].extend({"channel": channel, "file": s.file, "caption": run.redactor.text(s.caption)} for s in result.shots)
    # Only the free text is redacted. Redacting by key would hide the verdict of a case named "bad_signature".
    return out


def _samples(numbers: dict[str, Any] | None) -> dict[str, Any]:
    numbers = numbers or {}
    return {"median": numbers.get("median"), "samples": numbers.get("samples") or []}


def write_latest(run: Run, root: Path) -> Path:
    target = root / LATEST_NAME
    tmp = root / f".{LATEST_NAME}.tmp"
    tmp.write_text(json.dumps(build_latest(run), indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, target)
    return target


def _seconds(ms: Any) -> str:
    return "not measured" if ms is None else f"{ms / 1000:.2f}"


def matrix_table(run: Run) -> str:
    channels = [c for c in CHANNELS if any(r.channel == c for r in run.results)]
    rows = []
    for channel in channels:
        mine = [r for r in run.results if r.channel == channel]
        negative = [r for r in mine if r.kind.startswith("negative:")]
        strict = [r for r in mine if r.kind.startswith("strict:")]
        cells = []
        for kind in MAIN:
            these = [r for r in mine if r.kind == kind]
            cells.append("not run" if not these else "skipped" if any(r.status == "skipped" for r in these) else _verdict(these))
        rows.append([channel, *cells, *(f"{sum(1 for r in these if r.status == PASS)} of {len(these)} held" if these else "not run" for these in (negative, strict))])
    return md_table(["channel", "allow", "deny", "expiry", "elsewhere", "attacks", "strict default"], rows)


def timing_table(run: Run) -> str:
    rows = []
    for name, numbers in (run.metrics.get("channels") or {}).items():
        d, r = numbers["delivery_ms"], numbers["resolve_ms"]
        label = f"{name} (old)" if name in OLD_CHANNELS else "dashboard only (old baseline)" if name == "dashboard" else name
        rows.append([label, _seconds(d["median"]), f"{_seconds(d['min'])} to {_seconds(d['max'])}",
                     _seconds(r["median"]), f"{_seconds(r['min'])} to {_seconds(r['max'])}", len(r["samples"])])
    tables = md_table(["surface", "median s to an actionable message", "range", "median s to resolved", "range", "samples"], rows)
    strict = [[name, _seconds(d["median"]), f"{_seconds(d['min'])} to {_seconds(d['max'])}", len(d["samples"])]
              for name, d in ((name, numbers["delivery_ms"]) for name, numbers in (run.metrics.get("strict_channels") or {}).items())]
    return f"{tables}\n\n" + md_table(["under the strict default", "median s to an actionable message", "range", "samples"], strict) if strict else tables


def build_report(run: Run, status: str, summary: str) -> str:
    counts = summarize(run.records)
    lines = [
        f"# Mobile acceptance: {run.manifest.name}", "",
        f"Result: **{status}**. {summary}", "",
        md_table(["fact", "value"], [
            ["run id", run.run_id], ["target", f"{run.target.base_url} ({run.target.klass})"], ["driver", run.driver.name],
            *[[k.replace("_", " "), v if not isinstance(v, list) else ", ".join(map(str, v))] for k, v in run.facts.items() if v is not None],
            ["assertions", f"{counts['passed']} passed, {counts['failed']} failed, {counts['skipped']} skipped"],
        ]), "",
    ]
    if any(r.channel for r in run.results):
        lines += ["## Channel matrix", "", matrix_table(run), ""]
    if run.metrics.get("channels"):
        lines += ["## Time", "", timing_table(run), "", run.metrics.get("how", ""), run.metrics.get("strict_how", ""), ""]
    lines += ["## Cases", "", md_table(["case", "result", "seconds", "why"], [
        [r.id, r.status, f"{r.duration_ms / 1000:.1f}", (f"{r.boundary}: {r.reason}" if r.boundary else r.reason or "").replace("|", "/").replace("\n", " ")]
        for r in run.results]), ""]
    failed = [r for r in run.records if r.status == "failed"]
    if failed:
        lines += ["## Failed assertions", ""]
        for r in failed:
            lines += [f"### {r.case}: {r.name}", "", f"Boundary: {r.boundary}", "", "Expected:", "", "```json",
                      json.dumps(r.expected, indent=2, ensure_ascii=False, default=str), "```", "", "Observed:", "", "```json",
                      json.dumps(r.observed, indent=2, ensure_ascii=False, default=str), "```", ""]
    if run.cleanup_warnings:
        lines += ["## Cleanup warnings", "", *[f"* {w}" for w in run.cleanup_warnings], ""]
    shots = [s for r in run.results for s in r.shots]
    if shots:
        lines += ["## Screenshots", "", *[f"* [{s.caption}](screenshots/{Path(s.file).name})" for s in shots], ""]
    return "\n".join(lines)
