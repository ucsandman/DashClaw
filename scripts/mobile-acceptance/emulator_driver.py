"""The emulator driver: Chromium with a phone descriptor, through the Node bridge.

The bridge (emulator-driver.mjs) is started with an argv array and spoken to
over newline delimited JSON on its stdin and stdout. One request at a time.
"""
from __future__ import annotations

import json
import os
import queue
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any

from drivers import DoctorCheck, Driver, DriverError, DriverUnavailable

BRIDGE = Path(__file__).resolve().parent / "emulator-driver.mjs"
DEFAULT_DEVICE = "iPhone 14"
CALL_TIMEOUT_SECONDS = 60


def find_node() -> str | None:
    return shutil.which("node")


class Bridge:
    """The child process and its request and answer pipe."""

    def __init__(self, env: dict[str, str]) -> None:
        node = find_node()
        if not node:
            raise DriverUnavailable("node was not found on PATH")
        self._proc = subprocess.Popen(  # argv array, never a shell
            [node, str(BRIDGE)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=env, text=True, encoding="utf-8", bufsize=1,
        )
        self._answers: "queue.Queue[dict[str, Any] | None]" = queue.Queue()
        self._stderr: list[str] = []
        self._next_id = 0
        self._lock = threading.Lock()
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stdout(self) -> None:
        assert self._proc.stdout is not None
        for line in self._proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                self._answers.put(json.loads(line))
            except ValueError:
                self._stderr.append(line[:300])
        self._answers.put(None)  # the bridge is gone

    def _read_stderr(self) -> None:
        assert self._proc.stderr is not None
        for line in self._proc.stderr:
            self._stderr.append(line.rstrip()[:300])
            del self._stderr[:-50]

    def call(self, cmd: str, args: dict[str, Any] | None = None, timeout: float = CALL_TIMEOUT_SECONDS) -> dict[str, Any]:
        with self._lock:
            if self._proc.poll() is not None:
                raise DriverError("bridge_exited", f"the emulator bridge is not running ({'; '.join(self._stderr[-3:])})")
            self._next_id += 1
            request_id = self._next_id
            assert self._proc.stdin is not None
            try:
                self._proc.stdin.write(json.dumps({"id": request_id, "cmd": cmd, "args": args or {}}) + "\n")
                self._proc.stdin.flush()
            except (BrokenPipeError, OSError) as err:
                raise DriverError("bridge_exited", f"the emulator bridge closed its pipe: {err}") from err
            while True:
                try:
                    answer = self._answers.get(timeout=timeout)
                except queue.Empty as err:
                    raise DriverError("timeout", f"the emulator bridge did not answer '{cmd}' in {timeout:.0f}s") from err
                if answer is None:
                    raise DriverError("bridge_exited", f"the emulator bridge exited during '{cmd}' ({'; '.join(self._stderr[-3:])})")
                if answer.get("id") != request_id:
                    continue  # a late answer to a request that already timed out
                if answer.get("ok"):
                    return answer.get("result") or {}
                error = answer.get("error") or {}
                detail = {k: v for k, v in error.items() if k not in ("kind", "message")}
                raise DriverError(str(error.get("kind") or "driver_error"), str(error.get("message") or "unknown error"), detail)

    def close(self) -> None:
        if self._proc.poll() is None:
            try:
                self.call("close", timeout=10)
            except DriverError:
                pass
            try:
                if self._proc.stdin:
                    self._proc.stdin.close()
                self._proc.wait(timeout=8)
            except (subprocess.TimeoutExpired, OSError):
                self._proc.kill()


class EmulatorDriver(Driver):
    name = "emulator"
    capabilities = frozenset({"sign_in", "provider_apps", "link_page", "page_states", "page_fetch"})

    def __init__(self, base_url: str, hub_url: str | None, admin_password: str | None,
                 device: str = DEFAULT_DEVICE, headed: bool = False) -> None:
        self.base_url = base_url
        self.hub_url = hub_url
        self.device = device
        self.headed = headed
        self._admin_password = admin_password
        self._bridge: Bridge | None = None

    def _env(self) -> dict[str, str]:
        env = dict(os.environ)
        # The password travels in the child's environment, never in a request line.
        if self._admin_password:
            env["MOBILE_ACCEPTANCE_ADMIN_PASSWORD"] = self._admin_password
        else:
            env.pop("MOBILE_ACCEPTANCE_ADMIN_PASSWORD", None)
        return env

    def _call(self, cmd: str, **args: Any) -> dict[str, Any]:
        if not self._bridge:
            raise DriverError("not_started", "the emulator driver was not started")
        return self._bridge.call(cmd, {k: v for k, v in args.items() if v is not None})

    # ── lifecycle ────────────────────────────────────────────────────────────
    def doctor(self) -> list[DoctorCheck]:
        checks: list[DoctorCheck] = []
        node = find_node()
        checks.append(DoctorCheck("node", bool(node), node or "node was not found on PATH", None if node else "Install Node 20 or newer."))
        checks.append(DoctorCheck("bridge", BRIDGE.is_file(), str(BRIDGE), None if BRIDGE.is_file() else "scripts/mobile-acceptance/emulator-driver.mjs is missing."))
        if not node or not BRIDGE.is_file():
            return checks
        try:
            bridge = Bridge(self._env())
        except DriverError as err:
            checks.append(DoctorCheck("playwright_chromium", False, err.message, "Run: npx playwright install chromium"))
            return checks
        try:
            probe = bridge.call("probe", timeout=90)
            skipped = "; ".join(probe.get("skipped") or [])
            detail = f"Playwright {probe.get('playwright')} ({probe.get('origin')}), Chromium {probe.get('chromium')}"
            if skipped:
                detail += f". Not usable: {skipped}"
            checks.append(DoctorCheck("playwright_chromium", True, detail))
            has_device = self.device in (probe.get("devices") or [])
            checks.append(DoctorCheck("device_descriptor", has_device, self.device,
                                      None if has_device else "Use --device 'iPhone 14' or 'Pixel 7'."))
        except DriverError as err:
            checks.append(DoctorCheck("playwright_chromium", False, err.message, "Run: npx playwright install chromium"))
        finally:
            bridge.close()
        return checks

    def start(self, screenshots_dir: Path) -> dict[str, Any]:
        self._bridge = Bridge(self._env())
        try:
            return self._bridge.call("launch", {
                "device": self.device, "dashclawUrl": self.base_url, "hubUrl": self.hub_url,
                "screenshotsDir": str(screenshots_dir), "headed": self.headed,
            }, timeout=120)
        except DriverError:
            self.stop()
            raise

    def stop(self) -> None:
        if self._bridge:
            self._bridge.close()
            self._bridge = None

    # ── the /approve queue ───────────────────────────────────────────────────
    def open_approve(self) -> dict[str, Any]:
        return self._call("approve_open")

    def sign_in(self) -> dict[str, Any]:
        if not self._admin_password:
            raise DriverError("no_credentials", "no admin password is available for this target. Sign in by hand, then run again.")
        return self._call("sign_in")

    def find_card(self, marker: str, timeout_ms: int = 0) -> dict[str, Any]:
        return self._call("approve_find", marker=marker, timeoutMs=timeout_ms)

    def decide_on_card(self, marker: str, action_id: str, decision: str, note: str | None = None) -> dict[str, Any]:
        return self._call("approve_decide", marker=marker, actionId=action_id, decision=decision, note=note)

    def wait_card_gone(self, marker: str, timeout_ms: int) -> dict[str, Any]:
        return self._call("approve_wait_gone", marker=marker, timeoutMs=timeout_ms)

    def layout(self) -> dict[str, Any]:
        return self._call("approve_layout")

    def page_states(self) -> dict[str, Any]:
        return self._call("approve_states")

    def page_fetch(self, path: str, method: str = "GET", body: Any = None) -> dict[str, Any]:
        return self._call("page_fetch", path=path, method=method, body=body)

    def push_control(self) -> dict[str, Any]:
        return self._call("push_control")

    def session_request(self, path: str, session: str, body: Any = None, method: str = "POST") -> dict[str, Any]:
        return self._call("session_request", path=path, session=session, body=body, method=method)

    def screenshot(self, name: str, page: str = "dashclaw", action_id: str | None = None) -> str | None:
        try:
            return str(self._call("screenshot", name=name, page=page, actionId=action_id)["path"])
        except DriverError:
            return None

    # ── provider apps and links ──────────────────────────────────────────────
    def channel_messages(self, channel: str, action_id: str, state: str | None = None, timeout_ms: int = 0) -> dict[str, Any]:
        return self._call("hub_messages", channel=channel, actionId=action_id, state=state, timeoutMs=timeout_ms)

    def channel_tap(self, channel: str, action_id: str, decision: str, message_id: str | None = None) -> dict[str, Any]:
        return self._call("hub_tap", channel=channel, actionId=action_id, decision=decision, messageId=message_id)

    def channel_reply(self, channel: str, action_id: str, text: str) -> dict[str, Any]:
        return self._call("hub_reply", channel=channel, actionId=action_id, text=text)

    def open_link(self, url: str) -> dict[str, Any]:
        return self._call("link_open", url=url)

    def decide_on_link(self, action_id: str, decision: str, note: str | None = None) -> dict[str, Any]:
        return self._call("link_decide", actionId=action_id, decision=decision, note=note)

    def console_errors(self) -> list[dict[str, Any]]:
        try:
            return list(self._call("console_errors").get("errors") or [])
        except DriverError:
            return []
