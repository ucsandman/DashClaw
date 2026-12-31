"""Target resolution, safe defaults, run ids and scenario manifests."""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import yaml

HARNESS_DIR = Path(__file__).resolve().parent
REPO_ROOT = HARNESS_DIR.parent.parent
ARTIFACTS_ROOT = REPO_ROOT / "artifacts" / "mobile-acceptance"
STACK_STATE_DIR = ARTIFACTS_ROOT / ".stack"
SCENARIO_DIR = HARNESS_DIR / "scenarios"

DEFAULT_BASE_URL = "http://localhost:3210"
DEFAULT_HUB_URL = "http://127.0.0.1:4010"
LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}

RUN_ID_RE = re.compile(r"^mobile_acceptance_(\d{8}T\d{6}Z)_([a-z0-9]{6,16})$")
CHANNELS = ("slack", "teams", "email", "sms", "pagerduty", "telegram", "discord", "push")
MATRIX_CASES = ("allow", "deny", "expiry", "resolved_elsewhere", "intruder", "bad_signature", "stale", "replay")
TARGET_CLASSES = ("local", "preview", "staging", "test-org", "production")


class ConfigError(Exception):
    pass


class TargetRefused(ConfigError):
    """The scenario may not run against this target. Nothing was touched."""


def new_run_id(now: datetime | None = None, nonce: str | None = None) -> str:
    moment = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    return f"mobile_acceptance_{moment.strftime('%Y%m%dT%H%M%SZ')}_{nonce or secrets.token_hex(4)}"


@dataclass(frozen=True)
class RunIdentity:
    run_id: str
    nonce: str
    agent_id: str
    action_type: str
    policy_name: str

    def marker(self, sequence: int) -> str:
        return f"MA-{self.nonce}-{sequence:03d}"


def run_identity(run_id: str) -> RunIdentity:
    """The names a run's fixtures carry. fixtures.mjs derives the same ones."""
    match = RUN_ID_RE.match(run_id or "")
    if not match:
        raise ConfigError("run id must look like mobile_acceptance_<UTC timestamp>_<nonce>")
    nonce = match.group(2)
    return RunIdentity(
        run_id=run_id,
        nonce=nonce,
        agent_id=f"test-mobile-acceptance-{nonce}",
        action_type=f"smoke.mobile_acceptance.{nonce}",
        policy_name=f"mobile-acceptance:{run_id}",
    )


def is_loopback_url(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and (parsed.hostname or "") in LOOPBACK_HOSTS


def classify_target(base_url: str) -> str:
    """local, preview, staging or production. Anything not recognised is production."""
    try:
        parsed = urlparse(base_url)
    except ValueError:
        return "production"
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not host:
        return "production"
    if host in LOOPBACK_HOSTS:
        return "local"
    if host.endswith(".vercel.app") or ".preview." in host or host.startswith("preview."):
        return "preview"
    if "staging" in host.split(".")[0] or ".staging." in host:
        return "staging"
    return "production"


@dataclass(frozen=True)
class Target:
    name: str
    base_url: str
    hub_url: str
    klass: str

    @property
    def is_local(self) -> bool:
        return self.klass == "local"


def resolve_target(name: str | None, base_url: str | None, hub_url: str | None, env: dict[str, str] | None = None) -> Target:
    """User supplied values when set and safe, the local stack otherwise."""
    env = os.environ if env is None else env
    wanted = (name or "local").strip()
    url = base_url or env.get("MOBILE_ACCEPTANCE_BASE_URL")
    if wanted == "local":
        url = url or DEFAULT_BASE_URL
    elif wanted.startswith("http://") or wanted.startswith("https://"):
        url, wanted = wanted, classify_target(wanted)
    elif not url:
        raise ConfigError(f"target '{wanted}' needs --base-url (or MOBILE_ACCEPTANCE_BASE_URL)")
    url = url.rstrip("/")
    klass = classify_target(url)
    if wanted in TARGET_CLASSES and wanted != klass and not (wanted == "test-org" and klass != "production"):
        raise ConfigError(f"target was named '{wanted}' but {url} classifies as '{klass}'. Refusing to guess which one is meant.")
    return Target(name=wanted, base_url=url, hub_url=(hub_url or env.get("MOBILE_ACCEPTANCE_HUB_URL") or DEFAULT_HUB_URL).rstrip("/"), klass=klass)


@dataclass(frozen=True)
class Manifest:
    name: str
    mutates_dashclaw: bool
    requires_phone: bool
    allowed_targets: tuple[str, ...]
    fixture_ttl_minutes: int
    checkpoints: tuple[str, ...]
    description: str = ""
    kind: str = "mvp"
    options: dict[str, Any] = field(default_factory=dict)


_MANIFEST_KEYS = {"name", "mutates_dashclaw", "requires_phone", "allowed_targets", "fixture_ttl_minutes",
                  "checkpoints", "description", "kind", "options"}


def parse_manifest(raw: Any, source: str = "manifest") -> Manifest:
    """Manifests are configuration. Unknown keys and wrong types are refused, not ignored."""
    if not isinstance(raw, dict):
        raise ConfigError(f"{source}: a scenario manifest must be a mapping")
    unknown = set(raw) - _MANIFEST_KEYS
    if unknown:
        raise ConfigError(f"{source}: unknown manifest keys: {', '.join(sorted(unknown))}")
    for key in ("name", "mutates_dashclaw", "requires_phone", "allowed_targets", "checkpoints"):
        if key not in raw:
            raise ConfigError(f"{source}: missing manifest key: {key}")
    if not isinstance(raw["name"], str) or not re.fullmatch(r"[a-z][a-z0-9-]{1,40}", raw["name"]):
        raise ConfigError(f"{source}: name must be a short lowercase identifier")
    for key in ("mutates_dashclaw", "requires_phone"):
        if not isinstance(raw[key], bool):
            raise ConfigError(f"{source}: {key} must be true or false")
    targets = raw["allowed_targets"]
    if not isinstance(targets, list) or not targets or any(t not in TARGET_CLASSES for t in targets):
        raise ConfigError(f"{source}: allowed_targets must be a list drawn from {', '.join(TARGET_CLASSES)}")
    checkpoints = raw["checkpoints"]
    if not isinstance(checkpoints, list) or any(not isinstance(c, str) or not c for c in checkpoints):
        raise ConfigError(f"{source}: checkpoints must be a list of names")
    ttl = raw.get("fixture_ttl_minutes", 0)
    if not isinstance(ttl, int) or isinstance(ttl, bool) or ttl < 0 or ttl > 24 * 60:
        raise ConfigError(f"{source}: fixture_ttl_minutes must be a whole number of minutes")
    options = raw.get("options") or {}
    if not isinstance(options, dict):
        raise ConfigError(f"{source}: options must be a mapping")
    return Manifest(
        name=raw["name"], mutates_dashclaw=raw["mutates_dashclaw"], requires_phone=raw["requires_phone"],
        allowed_targets=tuple(targets), fixture_ttl_minutes=ttl, checkpoints=tuple(checkpoints),
        description=str(raw.get("description") or ""), kind=str(raw.get("kind") or "mvp"), options=options,
    )


def load_manifest(name: str, directory: Path = SCENARIO_DIR) -> Manifest:
    if not re.fullmatch(r"[a-z][a-z0-9-]{1,40}", name or ""):
        raise ConfigError(f"unknown scenario: {name}")
    path = directory / f"{name}.yaml"
    if not path.is_file():
        raise ConfigError(f"unknown scenario: {name} (no {path.name} in {directory})")
    manifest = parse_manifest(yaml.safe_load(path.read_text(encoding="utf-8")), source=path.name)
    if manifest.name != name:
        raise ConfigError(f"{path.name}: the manifest names itself '{manifest.name}'")
    return manifest


def list_manifests(directory: Path = SCENARIO_DIR) -> list[Manifest]:
    return [load_manifest(p.stem, directory) for p in sorted(directory.glob("*.yaml"))]


def check_scenario_allowed(manifest: Manifest, target: Target) -> None:
    """Refuse a dangerous target and scenario combination before anything runs.

    A scenario that mutates DashClaw only ever runs against a local disposable
    instance. There is no override: preview, staging and production fixtures
    need an isolated test organization, which this harness does not set up.
    """
    if manifest.mutates_dashclaw and not target.is_local:
        raise TargetRefused(
            f"scenario '{manifest.name}' creates and decides approvals, and {target.base_url} is a {target.klass} target. "
            "Mutating scenarios only run against a DashClaw on localhost or 127.0.0.1."
        )
    if target.klass not in manifest.allowed_targets:
        raise TargetRefused(
            f"scenario '{manifest.name}' is not allowed on a {target.klass} target "
            f"(allowed: {', '.join(manifest.allowed_targets)})."
        )


class SetupSentinel:
    """One time setup, remembered until its inputs change.

    The slow part of preflight is proving that Playwright can start Chromium.
    That answer holds until the driver, the lockfile or the interpreters
    change, so it is cached under a hash of exactly those things.
    """

    def __init__(self, path: Path | None = None) -> None:
        self.path = path or (STACK_STATE_DIR / "setup-sentinel.json")

    @staticmethod
    def content_hash(parts: list[str], files: list[Path]) -> str:
        digest = hashlib.sha256()
        for part in parts:
            digest.update(part.encode("utf-8") + b"\0")
        for file in files:
            digest.update(file.name.encode("utf-8") + b"\0")
            try:
                digest.update(file.read_bytes())
            except OSError:
                digest.update(b"<missing>")
        return digest.hexdigest()

    def read(self, expected_hash: str) -> dict[str, Any] | None:
        try:
            stored = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return stored.get("result") if stored.get("hash") == expected_hash else None

    def write(self, content_hash: str, result: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps({"hash": content_hash, "result": result}, indent=2) + "\n", encoding="utf-8")
