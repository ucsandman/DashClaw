"""The command line of the harness. mobile_acceptance.py at the repo root calls main()."""
from __future__ import annotations

import argparse
import json
import sys
import time
from typing import Any

import stack_control
from assertions import CaseFailed
from config import (
    ARTIFACTS_ROOT, CHANNELS, REPO_ROOT, ConfigError, Manifest, SetupSentinel, Target, TargetRefused, check_scenario_allowed,
    is_loopback_url, list_manifests, load_manifest, new_run_id, resolve_target, run_identity,
)
from dashclaw_client import ContractError, DashClawClient, Unreachable
from drivers import DoctorCheck, Driver, DriverError
from emulator_driver import BRIDGE, DEFAULT_DEVICE, EmulatorDriver
from evidence import EvidenceBundle, EvidenceError, build_outcome, decide_status
from fixture import RUN_STATE_NAME, FixtureError, Fixtures, settle_leftovers
from flows_matrix import MAIN_CASES, run_matrix
from flows_mvp import run_mvp
from hub_client import HubClient, HubError
from policy import ChannelPolicy, PolicyError
from redaction import Redactor
from report import build_report, matrix_table, timing_table, write_latest
from runner import FAIL, PASS, SKIP, Run
from sidetap_driver import SideTapDriver

EXIT_OK, EXIT_FAILED, EXIT_REFUSED, EXIT_CANCELLED = 0, 1, 2, 130
COMMANDS = ("doctor", "dry", "teardown", "demo-approval", "list")
MATRIX_GROUPS = (*MAIN_CASES, "negative", "strict")


class Preflight(Exception):
    """Something the run needs is missing. Nothing was created."""


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="npm run test:mobile --", description="DashClaw mobile acceptance harness.",
        epilog="Scenarios: " + ", ".join(m.name for m in list_manifests()) + ". Commands: " + ", ".join(COMMANDS) + ".")
    parser.add_argument("scenario", help="a scenario name or a command")
    parser.add_argument("extra", nargs="?", help="the scenario to describe, for dry")
    parser.add_argument("--target", help="local (default), preview, staging, production, or a URL")
    parser.add_argument("--base-url", help="the DashClaw under test")
    parser.add_argument("--hub-url", help="the emulator hub")
    parser.add_argument("--driver", choices=("emulator", "sidetap"), default="emulator")
    parser.add_argument("--device", default=DEFAULT_DEVICE, help="phone profile for the emulator driver")
    parser.add_argument("--headed", action="store_true", help="show the browser the emulator driver uses")
    parser.add_argument("--channels", help="matrix only: a comma separated list of channels")
    parser.add_argument("--cases", help=f"matrix only: a comma separated list from {', '.join(MATRIX_GROUPS)}, or none")
    parser.add_argument("--repeat", type=int, help="matrix only: timing rounds per channel (0 skips the timing)")
    parser.add_argument("--no-stack", action="store_true", help="do not start the local stack when it is down")
    parser.add_argument("--fresh", action="store_true", help="repeat the one time setup checks")
    parser.add_argument("--json", action="store_true", help="print the outcome record as JSON on the last line")
    args = parser.parse_args(argv)
    if args.extra and args.scenario != "dry":
        # An option that npm or PowerShell swallowed leaves its value behind. Running without the option would be a surprise.
        parser.error(f"unexpected argument: {args.extra}. With options, call: node scripts/mobile-acceptance/run.mjs {args.scenario} ...")
    return args


def pick(raw: str | None, allowed: tuple[str, ...], default: list[str], what: str) -> list[str]:
    if raw is None:
        return default
    wanted = [x.strip() for x in raw.split(",") if x.strip()]
    if wanted == ["none"]:
        return []
    unknown = [x for x in wanted if x not in allowed]
    if unknown:
        raise ConfigError(f"unknown {what}: {', '.join(unknown)} (known: {', '.join(allowed)})")
    return [x for x in allowed if x in wanted]


class Log:
    """Prefixed, redacted lines."""

    def __init__(self, redactor: Redactor) -> None:
        self.redactor = redactor

    def __call__(self, message: str) -> None:
        print(f"[mobile] {self.redactor.text(message)}", flush=True)


def make_driver(args: argparse.Namespace, target: Target, password: str | None) -> Driver:
    if args.driver == "sidetap":
        return SideTapDriver(target.base_url)
    return EmulatorDriver(target.base_url, target.hub_url if target.is_local else None, password, device=args.device, headed=args.headed)


# ── Preflight ────────────────────────────────────────────────────────────────

def bring_up(args: argparse.Namespace, target: Target, log: Log) -> stack_control.StackStatus | None:
    """The local stack, started when it is down. A target of the caller's own is left alone."""
    if not stack_control.is_stack_target(target):
        return None
    seen = stack_control.status()
    if seen.running:
        return seen
    if args.no_stack:
        raise Preflight("the local stack is not running and --no-stack was given. Start it with: npm run channels:demo")
    return stack_control.start(log)


def driver_checks(args: argparse.Namespace, driver: Driver) -> list[DoctorCheck]:
    """The driver's own dependencies. The slow browser probe is remembered until its inputs change."""
    if driver.name != "emulator":
        return driver.doctor()
    sentinel = SetupSentinel()
    key = sentinel.content_hash([sys.version, args.device, str(stack_control.find_node())],
                                [BRIDGE, REPO_ROOT / "package-lock.json"])
    known = None if args.fresh else sentinel.read(key)
    if known:
        return [DoctorCheck(**c) for c in known["checks"]]
    checks = driver.doctor()
    if all(c.ok for c in checks):
        sentinel.write(key, {"checks": [c.to_dict() for c in checks]})
    return checks


def preflight(run: Run, args: argparse.Namespace) -> bool:
    """Everything checked before a fixture exists. Each check is an assertion in the evidence."""
    rec, facts = run.preflight, run.facts
    with rec.check("target_is_allowed", "a target this scenario may run on", "preflight", fatal=False) as a:
        a.observed = {"base_url": run.target.base_url, "class": run.target.klass, "mutates": run.manifest.mutates_dashclaw}
        check_scenario_allowed(run.manifest, run.target)
        a.passed = True
    with rec.check("dashclaw_healthy", "healthy", "preflight", fatal=False) as a:
        health = run.client.health()
        database = ((health.get("checks") or {}).get("database") or {}).get("status")
        a.observed = {"status": health.get("status"), "database": database}
        a.passed = database in (None, "healthy")
        facts["dashclaw_version"] = health.get("version")
    if run.manifest.mutates_dashclaw:
        with rec.check("api_key_and_organization", "the run's API key reads one organization's actions", "preflight", fatal=False) as a:
            run.client.list_pending(1)
            org = (run.hub.health().get("org") if run.hub else None) or "org_default"
            facts["org_id"] = org
            a.observed = {"organization": org}
            a.passed = True
    if run.hub and run.manifest.kind == "matrix":
        with rec.check("hub_healthy", "the hub is up and points at this DashClaw", "preflight", fatal=False) as a:
            health = run.hub.health()
            facts["hub_channels"] = health.get("channels")
            a.observed = {"dashclaw": health.get("dashclaw"), "channels": health.get("channels")}
            a.passed = health.get("dashclaw") == run.target.base_url
    checks = driver_checks(args, run.driver)
    with rec.check("driver_ready", f"every {run.driver.name} driver dependency is present", "preflight", fatal=False) as a:
        a.observed = {c.name: c.detail if c.ok else f"MISSING: {c.detail}. {c.fix or ''}" for c in checks}
        a.passed = all(c.ok for c in checks)
    if rec.failed:
        return False
    with rec.check("phone_connected", "the phone answers", "preflight", fatal=False) as a:
        phone = run.driver.start(run.bundle.screenshots)
        facts["device"] = phone.get("device")
        facts["browser"] = phone.get("browser")
        a.observed = {k: phone.get(k) for k in ("device", "viewport", "browser", "has_touch")}
        a.passed = bool(phone.get("device"))
    return not rec.failed


# ── Running a scenario ───────────────────────────────────────────────────────

def run_scenario(args: argparse.Namespace, manifest: Manifest) -> int:
    redactor = Redactor()
    log = Log(redactor)
    target = resolve_target(args.target, args.base_url, args.hub_url)
    check_scenario_allowed(manifest, target)
    is_matrix = manifest.kind == "matrix"
    channels = pick(args.channels, CHANNELS, list(CHANNELS), "channel")
    default_cases = [str(c) for c in manifest.options.get("cases", MATRIX_GROUPS)]
    cases = pick(args.cases, MATRIX_GROUPS, default_cases, "case")
    repeat = args.repeat if args.repeat is not None else int(manifest.options.get("repeat", 5))
    if is_matrix and args.driver != "emulator":
        raise ConfigError("the channel matrix needs the emulator driver: a physical phone cannot open the provider emulators")
    if repeat < 0 or repeat > 100:
        raise ConfigError("--repeat must be between 0 and 100")

    stack = bring_up(args, target, log)
    creds = stack_control.credentials(target)
    redactor.add(creds.api_key, creds.admin_password)
    if manifest.mutates_dashclaw and not creds.api_key:
        raise Preflight(f"no API key for {target.base_url}. Set MOBILE_ACCEPTANCE_API_KEY.")

    run_id = new_run_id()
    bundle = EvidenceBundle(ARTIFACTS_ROOT, run_id, redactor, REPO_ROOT)
    driver = make_driver(args, target, creds.admin_password)
    run = Run(
        run_id=run_id, target=target, manifest=manifest, bundle=bundle, redactor=redactor,
        # A read only scenario needs no key, so none is sent to the target.
        client=DashClawClient(target.base_url, creds.api_key if manifest.mutates_dashclaw else None), hub=HubClient(target.hub_url) if target.is_local and stack else None,
        driver=driver, fixtures=Fixtures(target.base_url, creds.api_key or "", run_id, bundle.dir / RUN_STATE_NAME, manifest.fixture_ttl_minutes or 10),
        log=log, policy=ChannelPolicy(target.base_url, creds.admin_password, creds.api_key) if is_matrix else None,
    )
    run.facts["stack_mode"] = stack.mode if stack else None
    run.facts["server_approver"] = stack.server_approver if stack else None
    started = time.monotonic()
    log(f"{manifest.name} on {target.base_url} with the {driver.name} driver")
    log(f"evidence: {bundle.artifact_ref}")
    bundle.event("run_started", run_id=run_id, scenario=manifest.name, target=target.base_url, driver=driver.name)
    error: str | None = None
    try:
        if preflight(run, args):
            if is_matrix:
                run_matrix(run, channels, cases, repeat)
            else:
                run_mvp(run)
        else:
            error = "preflight: " + "; ".join(f"{r.name}: {r.observed}" for r in run.preflight.failed)
    except KeyboardInterrupt:
        run.cancelled = True
        log("interrupted, cleaning up")
    except (DriverError, HubError, ContractError, Unreachable, FixtureError, PolicyError, CaseFailed) as err:
        error = f"{type(err).__name__}: {err}"
    finally:
        try:
            if manifest.mutates_dashclaw:
                run.cleanup()
        finally:
            driver.stop()
    outcome = finish(run, started, error)
    complete = is_matrix and not run.cancelled and set(channels) == set(CHANNELS) and set(cases) == set(MATRIX_GROUPS) and repeat > 0
    if complete and not error:
        log(f"summary: {bundle.rel(write_latest(run, ARTIFACTS_ROOT))}")
    if run.results and is_matrix:
        print(f"\n{matrix_table(run)}\n")
    if run.metrics.get("channels"):
        print(f"{timing_table(run)}\n")
    log(f"{outcome['status'].upper()}: {outcome['summary']}")
    for line in (line for r in run.results for line in r.failures()):
        log(f"  {line}")
    if error:
        log(f"  {error}")
    log(f"report: {bundle.artifact_ref}/report.md")
    if args.json:
        print(json.dumps(redactor.data(outcome), ensure_ascii=False))
    if run.cancelled:
        return EXIT_CANCELLED
    return EXIT_OK if outcome["status"] == "completed" else EXIT_FAILED


def finish(run: Run, started: float, error: str | None) -> dict[str, Any]:
    """Write the bundle, prove it is whole, and only then call the run a success."""
    passed = sum(1 for r in run.results if r.status == PASS)
    failed = sum(1 for r in run.results if r.status == FAIL)
    skipped = sum(1 for r in run.results if r.status == SKIP)
    timing_failures = [f for part in ("channels", "strict_channels") for c in (run.metrics.get(part) or {}).values() for f in c["failures"]]
    failed_required = sum(1 for r in run.records if r.status == "failed" and r.required) + len(timing_failures) + (1 if error else 0)

    def write(evidence_ok: bool) -> dict[str, Any]:
        status = decide_status(cancelled=run.cancelled, failed_required=failed_required, cases_failed=failed, cases_skipped=skipped,
                               cases_passed=passed, evidence_ok=evidence_ok)
        parts = [f"{passed} of {len(run.results)} cases passed"]
        if failed:
            parts.append(f"{failed} failed")
        if skipped:
            parts.append(f"{skipped} skipped")
        summary = f"{run.manifest.name}: {', '.join(parts)}"
        first = next((f"{r.id}: {r.boundary}: {r.reason}" for r in run.results if r.status == FAIL), None)
        reason = error or first or (f"timing: {timing_failures[0]}" if timing_failures else None) or (None if evidence_ok else "evidence could not be written")
        if run.cancelled:
            reason = "interrupted by the operator"
        outcome = build_outcome(run.run_id, status, summary, int((time.monotonic() - started) * 1000), run.bundle.artifact_ref,
                                needs_review=status != "completed" or bool(run.cleanup_warnings), error=reason)
        run.bundle.write_assertions(run.records)
        run.bundle.write_json("cases.json", [r.to_dict() for r in run.results])
        run.bundle.write_report(build_report(run, status, summary))
        run.bundle.write_outcome(outcome)
        return outcome

    run.bundle.event("run_finished", passed=passed, failed=failed, skipped=skipped, error=error)
    outcome = write(True)
    problems = run.bundle.verify()
    if problems:
        run.log(f"evidence problem: {'; '.join(problems)}")
        outcome = write(False)
    return outcome


# ── Commands ─────────────────────────────────────────────────────────────────

def cmd_doctor(args: argparse.Namespace) -> int:
    """Every dependency, checked and explained. Changes nothing and starts nothing."""
    target = resolve_target(args.target, args.base_url, args.hub_url)
    checks: list[DoctorCheck] = [DoctorCheck("python", sys.version_info >= (3, 10), sys.version.split()[0], "Install Python 3.10 or newer.")]
    creds = stack_control.Credentials()
    if stack_control.is_stack_target(target):
        seen = stack_control.status()
        checks.append(DoctorCheck("local_stack", seen.running, f"{seen.mode}, channels: {', '.join(seen.channels)}" if seen.running else (seen.error or "not running"),
                                  "Run a scenario (it starts the stack by itself) or: npm run channels:demo"))
        for channel, result in (seen.prepare or {}).items():
            checks.append(DoctorCheck(f"prepare_{channel}", bool(result.get("ok")), "handshake done" if result.get("ok") else str(result.get("error"))))
    creds = stack_control.credentials(target)
    checks.append(DoctorCheck("api_key", bool(creds.api_key), f"from {creds.source}", "Start the stack, or set MOBILE_ACCEPTANCE_API_KEY."))
    client = DashClawClient(target.base_url, creds.api_key)
    try:
        health = client.health()
        checks.append(DoctorCheck("dashclaw", True, f"{target.base_url} ({target.klass}) version {health.get('version')}"))
        client.list_pending(1)
        checks.append(DoctorCheck("api_key_accepted", True, "the key reads the pending queue"))
    except (Unreachable, ContractError) as err:
        checks.append(DoctorCheck("dashclaw", False, str(err), "Is DashClaw running, and is this its API key?"))
    driver = make_driver(args, target, creds.admin_password)
    checks.extend(DoctorCheck(f"{driver.name}_{c.name}", c.ok, c.detail, c.fix) for c in driver.doctor())
    redactor = Redactor([x for x in (creds.api_key, creds.admin_password) if x])
    for c in checks:
        print(redactor.text(f"{'ok  ' if c.ok else 'FAIL'}  {c.name:<30} {c.detail}"))
        if not c.ok and c.fix:
            print(f"      {'':<30} {c.fix}")
    good = all(c.ok for c in checks)
    print("\nReady." if good else "\nNot ready. Fix the first line that says FAIL, then run doctor again.")
    return EXIT_OK if good else EXIT_FAILED


def cmd_dry(args: argparse.Namespace) -> int:
    """Say what would happen, and check that it would be allowed. Contacts nothing."""
    names = [args.extra] if args.extra else [m.name for m in list_manifests()]
    target = resolve_target(args.target, args.base_url, args.hub_url)
    refused = False
    for name in names:
        manifest = load_manifest(name)
        try:
            check_scenario_allowed(manifest, target)
            verdict = "would run"
        except TargetRefused as err:
            verdict, refused = f"REFUSED: {err}", True
        identity = run_identity(new_run_id())
        print(f"{manifest.name}: {verdict}")
        print(f"  {manifest.description}")
        print(f"  target {target.base_url} ({target.klass}), driver {args.driver}, changes DashClaw: {'yes' if manifest.mutates_dashclaw else 'no'}")
        if manifest.mutates_dashclaw:
            print(f"  would create policy {identity.policy_name} for agent {identity.agent_id} only")
            print(f"  each request expires by itself after {manifest.fixture_ttl_minutes} minutes and the grace DashClaw adds")
        print(f"  checkpoints: {', '.join(manifest.checkpoints)}")
    print("Nothing was contacted or changed.")
    return EXIT_REFUSED if refused else EXIT_OK


def cmd_teardown(args: argparse.Namespace) -> int:
    """Settle what interrupted runs left behind, from their own run state files."""
    target = resolve_target(args.target, args.base_url, args.hub_url)
    if not target.is_local:
        raise TargetRefused("teardown only touches a DashClaw on localhost or 127.0.0.1")
    creds = stack_control.credentials(target)
    redactor = Redactor([x for x in (creds.api_key, creds.admin_password) if x])
    log = Log(redactor)
    files = sorted(ARTIFACTS_ROOT.glob(f"mobile_acceptance_*/{RUN_STATE_NAME}")) if ARTIFACTS_ROOT.is_dir() else []
    open_runs = []
    for file in files:
        try:
            state = json.loads(file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not state.get("cleaned_up") and state.get("target", {}).get("base_url") == target.base_url:
            open_runs.append((file, state))
    if not open_runs:
        log("nothing to clean up")
        return EXIT_OK
    if not creds.api_key:
        raise Preflight(f"no API key for {target.base_url}. Start the stack, or set MOBILE_ACCEPTANCE_API_KEY.")
    client = DashClawClient(target.base_url, creds.api_key)
    client.health()
    bad = 0
    for file, state in open_runs:
        fixtures = Fixtures(target.base_url, creds.api_key, state["run_id"], file)
        left = settle_leftovers(client, [a["action_id"] for a in state.get("actions") or []])
        problem = None
        for name, key in (("policy", "policy_id"), ("review_policy", "review_policy_id")):
            if state.get(key):
                setattr(fixtures, name, {"policy_id": state[key]})
        fixtures.agent_key_id = state.get("agent_key_id")
        try:
            fixtures.delete_policy()
            if state.get("found_channel_policy"):
                ChannelPolicy(target.base_url, creds.admin_password, creds.api_key).apply(state["found_channel_policy"])
                state["found_channel_policy"] = None
        except (FixtureError, PolicyError) as err:
            problem = str(err)
        if left or problem:
            bad += 1
            log(f"WARNING {state['run_id']}: still waiting: {', '.join(left) or 'none'}. {problem or ''}")
            continue
        state["cleaned_up"] = True
        file.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
        log(f"cleaned up {state['run_id']}")
    return EXIT_FAILED if bad else EXIT_OK


def cmd_demo_approval(args: argparse.Namespace) -> int:
    """One waiting request for a person to answer by hand, on any channel."""
    target = resolve_target(args.target, args.base_url, args.hub_url)
    if not is_loopback_url(target.base_url):
        raise TargetRefused("demo-approval only runs against a DashClaw on localhost or 127.0.0.1")
    redactor = Redactor()
    log = Log(redactor)
    bring_up(args, target, log)
    creds = stack_control.credentials(target)
    redactor.add(creds.api_key, creds.admin_password)
    if not creds.api_key:
        raise Preflight(f"no API key for {target.base_url}. Set MOBILE_ACCEPTANCE_API_KEY.")
    run_id = new_run_id()
    folder = ARTIFACTS_ROOT / run_id
    folder.mkdir(parents=True)
    fixtures = Fixtures(target.base_url, creds.api_key, run_id, folder / RUN_STATE_NAME, ttl_minutes=60)
    approval = fixtures.create("answer me on any channel")
    # The policy has done its work: the request is held. Removing it now leaves nothing to clean up but the answer.
    fixtures.delete_policy()
    fixtures.policy = None
    fixtures.save()
    log(f"a request is waiting: {approval.marker} ({approval.action_id})")
    print(f"\n  Phone approval app   {target.base_url}/approve")
    try:
        for channel in HubClient(target.hub_url).channels():
            print(f"  {channel:<20} {target.hub_url}/app/{channel}")
    except (HubError, Unreachable):
        print("  The emulator hub is not up, so only the phone approval app shows it.")
    print("\nA channel answers it only when its switch is on. Every other one shows it and points to DashClaw. Turn them all on with:")
    print("  node scripts/mobile-acceptance/policy.mjs --open")
    print("before you create the request, answer it on any channel, and watch it settle on all the others.")
    print("Waiting for your answer. Ctrl+C stops waiting, the request stays.\n")
    client = DashClawClient(target.base_url, creds.api_key)
    try:
        while True:
            action = client.wait_for_status(approval.action_id, timeout=3600, interval=0.5)
            if action["status"] != "pending_approval":
                break
    except KeyboardInterrupt:
        log("still waiting for an answer. Clean up later with: npm run test:mobile -- teardown")
        return EXIT_OK
    fixtures.cleaned_up = True
    fixtures.save()
    from checks import decision_lines
    lines = decision_lines(action)
    log(f"{lines[0][0]} by {lines[0][1]}" if lines else f"it ended as {action['status']}")
    return EXIT_OK


def cmd_list(_args: argparse.Namespace) -> int:
    for m in list_manifests():
        print(f"{m.name:<22} {m.description}")
    return EXIT_OK


def main(argv: list[str]) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")  # a Windows console may not be UTF-8
    args = parse_args(argv)
    try:
        if args.scenario == "doctor":
            return cmd_doctor(args)
        if args.scenario == "dry":
            return cmd_dry(args)
        if args.scenario == "teardown":
            return cmd_teardown(args)
        if args.scenario == "demo-approval":
            return cmd_demo_approval(args)
        if args.scenario == "list":
            return cmd_list(args)
        return run_scenario(args, load_manifest(args.scenario))
    except (ConfigError, EvidenceError) as err:
        print(f"[mobile] refused: {err}", file=sys.stderr)
        return EXIT_REFUSED
    except (Preflight, stack_control.StackError, FixtureError, ContractError, Unreachable) as err:
        print(f"[mobile] not ready: {err}", file=sys.stderr)
        return EXIT_FAILED
    except KeyboardInterrupt:
        return EXIT_CANCELLED


__all__ = ["main"]
