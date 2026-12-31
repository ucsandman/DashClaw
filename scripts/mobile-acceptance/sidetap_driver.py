"""The SideTap driver: the physical iPhone path of the build spec.

STATUS: not proven. SideTap and its command line contract were not available
where this was written. Everything that talks to SideTap is in one function,
`call_sidetap`, and the shape it expects is written down there. If SideTap
answers in any other shape, the driver stops before it touches the phone. It
never guesses and it never reports a tap it did not see land.

Rules it keeps, from the spec's interaction rules:
  The fixture's marker and the action id select a control. Never a position,
  never "the first card".
  SideTap's own STOP file ends the run before the next operation.
  Signing in, Face ID and passcodes are the person's job.
  A decision is tapped at most once. The harness then asks DashClaw.

Environment:
  SIDETAP_BIN      the SideTap executable, when it is not on PATH as `sidetap`
  SIDETAP_HOME     SideTap's folder, the one that holds .state/STOP
  SIDETAP_APP      what to open on the phone (default DashClaw, the installed app)
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Callable

from drivers import DoctorCheck, Driver, DriverError, DriverUnavailable

CALL_TIMEOUT_SECONDS = 45
Element = dict[str, Any]


def call_sidetap(binary: str, operation: str, arguments: dict[str, Any], timeout: float = CALL_TIMEOUT_SECONDS) -> Any:
    """The only place that runs SideTap. ASSUMED CONTRACT, to be confirmed against the owner's install.

        <binary> call <operation> <arguments as one JSON object>
        stdout, last line: {"ok": true, "result": ...}
                       or  {"ok": false, "error": {"kind": "...", "message": "..."}}

    Operations used, with the names the build spec gives them:
        doctor()               {"device": {"name", "connected", "unlocked"}, "viewer_approved"}
        screen_info()          {"width", "height"} in points
        open_app(name)         {}
        ocr()                  {"elements": [{"text", "role", "x", "y", "width", "height"}]} in points
        wait_for_text(text, timeout_ms)   {"found": bool}
        tap_text(text, exact)  {"tapped": bool}
        screenshot(path)       {"path"}
    """
    try:
        done = subprocess.run([binary, "call", operation, json.dumps(arguments)],
                              capture_output=True, text=True, encoding="utf-8", timeout=timeout)
    except FileNotFoundError as err:
        raise DriverUnavailable(f"SideTap could not be started: {binary} does not exist") from err
    except subprocess.TimeoutExpired as err:
        raise DriverError("timeout", f"SideTap gave no answer to {operation} in {timeout:.0f}s") from err
    except OSError as err:
        raise DriverUnavailable(f"SideTap could not be started: {err}") from err
    lines = done.stdout.strip().splitlines()
    try:
        answer = json.loads(lines[-1]) if lines else None
    except ValueError:
        answer = None
    if not isinstance(answer, dict) or not isinstance(answer.get("ok"), bool):
        raise DriverUnavailable(
            f"SideTap answered {operation} in a shape this driver does not know (exit code {done.returncode}). "
            "Compare call_sidetap in scripts/mobile-acceptance/sidetap_driver.py with the installed SideTap.")
    if not answer["ok"]:
        error = answer.get("error") or {}
        kind = str(error.get("kind") or "sidetap_error")
        raise DriverError("stopped" if kind.lower() == "stop" else kind, str(error.get("message") or "SideTap refused"))
    return answer.get("result")


def pick_control(elements: list[Element], label: str) -> Element:
    """The one control whose accessible name is exactly `label`. None or several is an error, never a guess."""
    found = [e for e in elements if str(e.get("text") or "").strip() == label and str(e.get("role") or "").lower() in ("button", "link")]
    if len(found) != 1:
        raise DriverError("control_not_found" if not found else "selector_ambiguous",
                          f'expected exactly one control named "{label}", found {len(found)}', {"count": len(found)})
    return found[0]


def cards_with(elements: list[Element], marker: str) -> list[dict[str, Any]]:
    """The queue cards that carry a marker, read from a flat accessibility tree.

    A card runs from its goal heading down to its own Allow and Deny controls,
    so the text between two headings belongs to the first of them.
    """
    ordered = sorted(elements, key=lambda e: (float(e.get("y") or 0), float(e.get("x") or 0)))
    headings = [i for i, e in enumerate(ordered) if str(e.get("role") or "").lower() == "heading"]
    cards = []
    for n, start in enumerate(headings):
        if marker not in str(ordered[start].get("text") or ""):
            continue
        part = ordered[start:headings[n + 1] if n + 1 < len(headings) else len(ordered)]
        texts = [str(e.get("text") or "").strip() for e in part if e.get("text")]
        cards.append({
            "goal": texts[0], "agent": texts[1] if len(texts) > 1 else None, "text": "\n".join(texts),
            "allow_controls": [t for t in texts if t.startswith("Allow action ")],
            "deny_controls": [t for t in texts if t.startswith("Deny action ")],
        })
    return cards


class SideTapDriver(Driver):
    name = "sidetap"
    capabilities: frozenset[str] = frozenset()

    def __init__(self, base_url: str, env: dict[str, str] | None = None,
                 call: Callable[[str, dict[str, Any]], Any] | None = None) -> None:
        env = dict(os.environ) if env is None else env
        self.base_url = base_url
        self.app = env.get("SIDETAP_APP") or "DashClaw"
        self.binary = env.get("SIDETAP_BIN") or shutil.which("sidetap", path=env.get("PATH"))
        self.home = Path(env["SIDETAP_HOME"]) if env.get("SIDETAP_HOME") else None
        self._call = call or (lambda operation, arguments: call_sidetap(str(self.binary), operation, arguments))
        self._has_call = call is not None
        self._screenshots: Path | None = None
        self._tapped: set[str] = set()

    def _stopped(self) -> bool:
        return self.home is not None and (self.home / ".state" / "STOP").exists()

    def _op(self, operation: str, **arguments: Any) -> Any:
        if self._stopped():
            raise DriverError("stopped", "SideTap's STOP file is present, so the run ends here")
        return self._call(operation, arguments)

    # ── lifecycle ────────────────────────────────────────────────────────────
    def doctor(self) -> list[DoctorCheck]:
        """Each dependency in order. After the first one that is missing, the rest say they were not checked."""
        checks: list[DoctorCheck] = []

        def add(name: str, ok: bool, detail: str, fix: str) -> bool:
            blocked = next((c.name for c in checks if not c.ok), None)
            if blocked:
                checks.append(DoctorCheck(name, False, f"not checked, because {blocked} failed"))
                return False
            checks.append(DoctorCheck(name, ok, detail, None if ok else fix))
            return ok

        has_binary = self._has_call or bool(self.binary and Path(self.binary).exists())
        add("binary", has_binary, str(self.binary) if self.binary else "sidetap is not on PATH and SIDETAP_BIN is not set",
            "Install SideTap, then put it on PATH or set SIDETAP_BIN to its executable.")
        has_home = bool(self.home and self.home.is_dir())
        add("home", has_home, str(self.home) if self.home else "SIDETAP_HOME is not set, so its STOP file could not be respected",
            "Set SIDETAP_HOME to SideTap's folder (the one that holds .state).")
        add("not_stopped", not self._stopped(), "no STOP file" if not self._stopped() else "the STOP file is present",
            "SideTap was stopped on purpose. Remove its .state/STOP file when you want it to run again.")
        facts: dict[str, Any] = {}
        problem = None
        if all(c.ok for c in checks):
            try:
                facts = self._op("doctor") or {}
                if not isinstance(facts, dict) or not isinstance(facts.get("device"), dict):
                    problem = "SideTap's doctor did not describe a device"
            except DriverError as err:
                problem = err.message
        add("contract", problem is None, problem or "doctor answered in the expected shape",
            "Compare call_sidetap in sidetap_driver.py with the installed SideTap.")
        device = facts.get("device") if isinstance(facts, dict) else None
        device = device if isinstance(device, dict) else {}
        add("device_connected", device.get("connected") is True, str(device.get("name") or "no device"),
            "Connect the iPhone by USB, unlock it and trust this computer.")
        add("device_unlocked", device.get("unlocked") is True, "unlocked" if device.get("unlocked") is True else "locked or unknown",
            "Unlock the iPhone and keep it awake.")
        add("viewer_approved", facts.get("viewer_approved") is True if isinstance(facts, dict) else False, "approved by a person" if facts.get("viewer_approved") is True else "not approved",
            "Open the SideTap viewer and approve this session there. The harness never does that for you.")
        return checks

    def start(self, screenshots_dir: Path) -> dict[str, Any]:
        for check in self.doctor():
            if not check.ok:
                raise DriverUnavailable(f"SideTap is not ready: {check.name}: {check.detail}. {check.fix or ''}".strip())
        self._screenshots = screenshots_dir
        screen = self._op("screen_info")
        device = self._op("doctor")["device"]
        return {"device": device.get("name"), "viewport": {"width": screen.get("width"), "height": screen.get("height")},
                "browser": f"{self.app} on the phone", "has_touch": True}

    def stop(self) -> None:
        """Nothing to close. SideTap and its viewer belong to the person who started them."""

    # ── the /approve queue ───────────────────────────────────────────────────
    def _elements(self) -> list[Element]:
        seen = self._op("ocr")
        elements = seen.get("elements") if isinstance(seen, dict) else None
        if not isinstance(elements, list):
            raise DriverUnavailable("SideTap's ocr did not return a list of elements")
        return elements

    def open_approve(self) -> dict[str, Any]:
        self._op("open_app", name=self.app)
        self._op("wait_for_text", text="Approvals", timeout_ms=15000)
        texts = [str(e.get("text") or "").strip() for e in self._elements()]

        def shows(text: str) -> bool:
            return any(text in t for t in texts)

        if shows("Sign in to DashClaw") or shows("Sign in to approve actions"):
            return {"auth": "signed_out"}
        if "Approvals" not in texts:
            return {"auth": "unknown", "text": "the approval page is not in front"}
        auth = ("demo" if shows("approvals are read-only") else "authenticated_non_admin" if shows("Admin access required to approve actions")
                else "authenticated_admin")
        count = next((t for t in texts if "awaiting your decision" in t), None)
        state = "error" if shows("Failed to load pending actions") else "empty" if shows("All clear") else "pending" if count else "unknown"
        return {"auth": auth, "list_state": state, "count_text": count,
                "realtime_label": next((t for t in texts if t.startswith("Realtime ")), None)}

    def sign_in(self) -> dict[str, Any]:
        raise DriverError("no_credentials", "sign in to DashClaw on the phone by hand. The harness never types a password or uses Face ID.")

    def find_card(self, marker: str, timeout_ms: int = 0) -> dict[str, Any]:
        started = time.monotonic()
        while True:
            cards = cards_with(self._elements(), marker)
            waited = int((time.monotonic() - started) * 1000)
            if cards or waited >= timeout_ms:
                return {"marker": marker, "count": len(cards), "cards": cards, "waited_ms": waited, "reloaded": False}
            time.sleep(0.5)

    def _tap(self, label: str) -> None:
        pick_control(self._elements(), label)  # raises unless exactly one control has this name
        answer = self._op("tap_text", text=label, exact=True)
        if not isinstance(answer, dict) or answer.get("tapped") is not True:
            raise DriverError("tap_unconfirmed", f'SideTap did not confirm the tap on "{label}"')

    def decide_on_card(self, marker: str, action_id: str, decision: str, note: str | None = None) -> dict[str, Any]:
        if decision not in ("allow", "deny"):
            raise DriverError("bad_request", "decision must be allow or deny")
        if action_id in self._tapped:
            raise DriverError("decision_already_submitted", f"a decision for {action_id} was already tapped. It is never repeated.")
        count = len(cards_with(self._elements(), marker))
        if count != 1:
            raise DriverError("card_not_found" if count == 0 else "selector_ambiguous", f"expected exactly one card carrying {marker}, found {count}")
        verb = "Allow" if decision == "allow" else "Deny"
        control = f"{verb} action {action_id}"
        pick_control(self._elements(), control)
        if decision == "deny":
            self._tap(control)
            self._op("wait_for_text", text="Confirm deny", timeout_ms=5000)
            pick_control(self._elements(), "Confirm deny")
        self._tapped.add(action_id)  # from here on, whatever happens, this is never tapped again
        self._tap("Confirm deny" if decision == "deny" else control)
        gone = self.wait_card_gone(marker, 8000)["gone"]
        # The phone shows no HTTP status. The card leaving the queue is the page's own sign that DashClaw accepted the answer.
        return {"submitted": True, "ambiguous": not gone, "http_status": None, "ui_confirmed": gone, "control": control,
                "reason": None if gone else "the card was still on screen after the tap"}

    def wait_card_gone(self, marker: str, timeout_ms: int) -> dict[str, Any]:
        started = time.monotonic()
        while True:
            gone = not cards_with(self._elements(), marker)
            waited = int((time.monotonic() - started) * 1000)
            if gone or waited >= timeout_ms:
                return {"gone": gone, "waited_ms": waited}
            time.sleep(0.4)

    def layout(self) -> dict[str, Any]:
        width = float(self._op("screen_info")["width"])
        elements = self._elements()
        controls = [{"name": str(e.get("text") or "").strip(), "tag": "button", "width": round(float(e.get("width") or 0)),
                     "height": round(float(e.get("height") or 0)), "right": round(float(e.get("x") or 0) + float(e.get("width") or 0)), "disabled": False}
                    for e in elements if str(e.get("role") or "").lower() == "button"]
        page = max([width, *(float(e.get("x") or 0) + float(e.get("width") or 0) for e in elements)])
        return {"viewport_width": width, "scroll_width": page, "horizontal_overflow": page > width + 1, "controls": controls,
                "unnamed_controls": sum(1 for c in controls if not c["name"]), "off_screen_controls": [c["name"] for c in controls if c["right"] > width + 1]}

    def screenshot(self, name: str, page: str = "dashclaw", action_id: str | None = None) -> str | None:
        """The approval page only. A phone screen can show private things, so nothing else is ever photographed."""
        if page != "dashclaw" or self._screenshots is None:
            return None
        try:
            if not any(str(e.get("text") or "").strip() == "Approvals" for e in self._elements()):
                return None
            path = self._screenshots / f"{name}.png"
            self._op("screenshot", path=str(path))
            return str(path) if path.is_file() else None
        except DriverError:
            return None
