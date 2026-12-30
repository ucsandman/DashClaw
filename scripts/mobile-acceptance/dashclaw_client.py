"""A narrow DashClaw API client. It is not an SDK.

It covers exactly what the harness needs: health, read one action, list the
pending queue, decide an approval (the dashboard path), report an outcome, and
read the audit trail. Every answer is checked for the status code and shape
the product documents, and a mismatch is a ContractError carrying both.

Reads retry on a dropped connection. Mutations never retry: an approval
decision that got no answer is reconciled by reading the action.
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from typing import Any

READ_RETRIES = 3
TIMEOUT_SECONDS = 20


class ContractError(Exception):
    """DashClaw answered, but not with the status or shape the contract promises."""

    def __init__(self, what: str, status: int | None, body: Any) -> None:
        super().__init__(f"{what}: HTTP {status} {str(body)[:300]}")
        self.what = what
        self.status = status
        self.body = body


class Unreachable(Exception):
    """No answer at all. For a mutation this is ambiguous: read the state before doing anything else."""


class Response:
    def __init__(self, status: int, body: Any, text: str) -> None:
        self.status = status
        self.body = body
        self.text = text


def http_json(method: str, url: str, *, headers: dict[str, str] | None = None, payload: Any = None,
              timeout: float = TIMEOUT_SECONDS) -> Response:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url, data=data, method=method)
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    if data is not None:
        request.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as handle:
            status, raw = handle.status, handle.read()
    except urllib.error.HTTPError as err:
        status, raw = err.code, err.read()
    except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as err:
        raise Unreachable(f"{method} {url.split('?')[0]}: {err}") from err
    text = raw.decode("utf-8", errors="replace")
    try:
        body = json.loads(text) if text else None
    except ValueError:
        body = None
    return Response(status, body, text)


def parse_action(body: Any, what: str, status: int | None = 200) -> dict[str, Any]:
    """The `action` object of a response, with the fields the harness relies on."""
    action = body.get("action") if isinstance(body, dict) else None
    if not isinstance(action, dict) or not isinstance(action.get("action_id"), str) or not isinstance(action.get("status"), str):
        raise ContractError(f"{what}: no action with action_id and status", status, body)
    return action


class DashClawClient:
    def __init__(self, base_url: str, api_key: str | None) -> None:
        self.base_url = base_url.rstrip("/")
        self._api_key = api_key

    def headers(self) -> dict[str, str]:
        return {"x-api-key": self._api_key} if self._api_key else {}

    def _read(self, path: str) -> Response:
        last: Exception | None = None
        for attempt in range(READ_RETRIES):
            try:
                return http_json("GET", f"{self.base_url}{path}", headers=self.headers())
            except Unreachable as err:
                last = err
                time.sleep(0.3 * (attempt + 1))
        raise last  # type: ignore[misc]

    # ── reads ────────────────────────────────────────────────────────────────
    def health(self) -> dict[str, Any]:
        res = self._read("/api/health")
        if res.status != 200 or not isinstance(res.body, dict) or "status" not in res.body:
            raise ContractError("health", res.status, res.body or res.text)
        return res.body

    def get_action(self, action_id: str) -> dict[str, Any]:
        res = self._read(f"/api/actions/{action_id}")
        if res.status != 200:
            raise ContractError(f"get action {action_id}", res.status, res.body or res.text)
        return parse_action(res.body, f"get action {action_id}", res.status)

    def list_pending(self, limit: int = 200) -> list[dict[str, Any]]:
        res = self._read(f"/api/actions?status=pending_approval&limit={int(limit)}")
        actions = res.body.get("actions") if isinstance(res.body, dict) else None
        if res.status != 200 or not isinstance(actions, list):
            raise ContractError("list pending actions", res.status, res.body or res.text)
        return actions

    def guard_decisions(self, limit: int = 100) -> list[dict[str, Any]]:
        res = self._read(f"/api/guard/decisions?decision=require_approval&limit={int(limit)}")
        decisions = res.body.get("decisions") if isinstance(res.body, dict) else None
        if res.status != 200 or not isinstance(decisions, list):
            raise ContractError("list guard decisions", res.status, res.body or res.text)
        return decisions

    def get_outcome(self, action_id: str) -> dict[str, Any]:
        res = self._read(f"/api/actions/{action_id}/outcome")
        if res.status != 200 or not isinstance(res.body, dict):
            raise ContractError(f"get outcome {action_id}", res.status, res.body or res.text)
        return res.body

    def audit_rows(self, action_id: str, limit: int = 200) -> list[dict[str, Any]]:
        """Audit rows about one action. The route has no resource filter, so the page is filtered here."""
        res = self._read(f"/api/activity?resource_type=action&limit={int(limit)}")
        events = res.body.get("events") if isinstance(res.body, dict) else None
        if res.status != 200 or not isinstance(events, list):
            raise ContractError("list audit rows", res.status, res.body or res.text)
        rows = []
        for event in events:
            if event.get("resource_id") != action_id:
                continue
            details = event.get("details")
            if isinstance(details, str):
                try:
                    details = json.loads(details)
                except ValueError:
                    details = {"raw": details}
            rows.append({**event, "details": details or {}})
        return rows

    # ── mutations (never retried) ────────────────────────────────────────────
    def decide(self, action_id: str, decision: str, reasoning: str | None = None) -> Response:
        """The dashboard path: POST /api/approvals/{id}. Returns the raw answer, any status."""
        if decision not in ("allow", "deny"):
            raise ValueError("decision must be allow or deny")
        payload: dict[str, Any] = {"decision": decision}
        if reasoning:
            payload["reasoning"] = reasoning
        return http_json("POST", f"{self.base_url}/api/approvals/{action_id}", headers=self.headers(), payload=payload)

    def post_outcome(self, action_id: str, status: str, summary: str) -> Response:
        return http_json("POST", f"{self.base_url}/api/actions/{action_id}/outcome", headers=self.headers(),
                         payload={"status": status, "summary": summary})

    # ── waits (read only) ────────────────────────────────────────────────────
    def wait_for_status(self, action_id: str, *, leave: str = "pending_approval", timeout: float = 10.0,
                        interval: float = 0.15) -> dict[str, Any]:
        """Poll until the action is no longer in `leave`. Returns the last action read either way."""
        deadline = time.monotonic() + timeout
        action = self.get_action(action_id)
        while action.get("status") == leave and time.monotonic() < deadline:
            time.sleep(interval)
            action = self.get_action(action_id)
        return action


def summarize_action(action: dict[str, Any]) -> dict[str, Any]:
    """The fields worth keeping in evidence. The full row is large and repeats the goal."""
    keys = ("action_id", "status", "approved_by", "approved_at", "error_message", "outcome_status",
            "created_by", "created_at", "approval_expires_at", "org_id", "agent_id", "action_type")
    out = {k: action.get(k) for k in keys if k in action}
    reasoning = action.get("reasoning")
    if isinstance(reasoning, str) and "[HITL Decision:" in reasoning:
        out["hitl_line"] = reasoning[reasoning.index("[HITL Decision:"):].splitlines()[0]
    return out
