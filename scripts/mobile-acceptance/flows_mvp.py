"""The three MVP scenarios of the build spec, on the real /approve page."""
from __future__ import annotations

import statemachine as sm
from checks import UnrelatedPending, check_bystander, check_continuation, check_decision, check_pending
from drivers import DriverError
from fixture import Approval
from runner import CaseContext, Run

DENY_NOTE = "Denied by the mobile acceptance harness"
#: Below this many CSS pixels a control is not usable with a thumb (WCAG 2.5.8 target size, minimum).
MIN_CONTROL_PX = 24
#: Driver errors raised before anything was sent. Every other error after a tap is ambiguous.
NOT_SENT = {"card_not_found", "control_not_found", "control_disabled", "selector_ambiguous", "bad_request", "no_page",
            "decision_already_submitted", "not_started", "not_launched", "unavailable", "unsupported", "stopped"}

SIGN_IN_HELP = {
    "signed_out": "The phone is signed out. Sign in to DashClaw on the phone by hand, then run this again.",
    "authenticated_non_admin": "The signed in person is not an admin, so they cannot answer approvals. Sign in as an admin, then run this again.",
    "demo": "This DashClaw runs in demo mode, where approvals are read only.",
}


def open_queue(ctx: CaseContext, *, allow_demo: bool = False) -> dict:
    """/approve is in front and a person who may answer is signed in."""
    with ctx.check("approve_foreground", "/approve is open and an admin is signed in", "mobile_render") as a:
        seen = ctx.driver.open_approve()
        if seen.get("auth") == "signed_out" and "sign_in" in ctx.driver.capabilities and ctx.run.target.is_local:
            # Only the disposable stack's own generated password is ever typed by the harness.
            seen = ctx.driver.sign_in()
        auth = seen.get("auth")
        a.observed = {**seen, "help": SIGN_IN_HELP.get(str(auth))}
        a.passed = auth == "authenticated_admin" or (allow_demo and auth == "demo")
    return seen


def find_fixture_card(ctx: CaseContext, approval: Approval, timeout_ms: int = 12000) -> dict:
    """The one card that carries this fixture's marker, showing what is being asked."""
    policy_name = str((ctx.run.fixtures.policy or {}).get("policy_name"))
    expected = {"cards": 1, "goal": approval.goal, "policy": policy_name}
    with ctx.check("phone_card_visible", expected, "mobile_render") as a:
        found = ctx.driver.find_card(approval.marker, timeout_ms)
        cards = found.get("cards") or []
        card = cards[0] if len(cards) == 1 else {}
        text = str(card.get("text") or "")
        a.observed = {"cards": found.get("count"), "goal": card.get("goal"), "agent": card.get("agent"),
                      "policy_shown": policy_name in text, "waited_ms": found.get("waited_ms"), "reloaded": found.get("reloaded")}
        a.passed = (found.get("count") == 1 and card.get("goal") == approval.goal and bool(card.get("agent"))
                    and "test" in str(card.get("agent")).lower() and policy_name in text)
    with ctx.check("phone_control_unique", f"one Allow and one Deny control named for {approval.action_id}", "mobile_render") as a:
        a.observed = {"allow": card.get("allow_controls"), "deny": card.get("deny_controls")}
        a.passed = (card.get("allow_controls") == [f"Allow action {approval.action_id}"]
                    and card.get("deny_controls") == [f"Deny action {approval.action_id}"])
    return card


def submit(ctx: CaseContext, send) -> dict:
    """Send one decision from the phone, at most once.

    The state moves to DECISION_SUBMITTED before the tap. If the harness dies
    in the middle, the record says a decision may be out, and nothing taps
    again. A lost answer is reported as ambiguous and settled by reading the
    backend.
    """
    ctx.machine.require_phone_mutation_allowed()
    ctx.go(sm.DECISION_SUBMITTED)
    try:
        return send()
    except DriverError as err:
        if err.kind in NOT_SENT:
            raise
        return {"submitted": True, "ambiguous": True, "http_status": None, "reason": f"{err.kind}: {err.message}"}


def check_submitted(ctx: CaseContext, result: dict, ok_statuses: tuple[int, ...] = (200,)) -> None:
    with ctx.check("phone_decision_submitted", {"answered_with": list(ok_statuses), "ambiguous": False}, "mobile_action", fatal=False) as a:
        a.observed = {k: result.get(k) for k in ("control", "http_status", "ui_confirmed", "ambiguous", "reason", "shown") if k in result}
        # A physical phone shows no HTTP status. There the card leaving the queue is the confirmation.
        answered = result.get("http_status") in ok_statuses or (result.get("http_status") is None and result.get("ui_confirmed") is True)
        a.passed = bool(result.get("submitted")) and not result.get("ambiguous") and answered


def decide_from_the_queue(ctx: CaseContext, decision: str) -> None:
    """The whole round trip on /approve: created, shown, tapped, recorded, resumed (or not)."""
    bystander = ctx.create("a second request that must stay untouched")
    approval = ctx.create("approval round trip" if decision == "allow" else "denial round trip")
    unrelated = UnrelatedPending(ctx, [approval], None)
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)

    open_queue(ctx)
    ctx.go(sm.PHONE_SURFACE_READY)
    find_fixture_card(ctx, approval)
    check_fits_the_screen(ctx)
    ctx.shoot("pending", f"The request waiting on /approve ({ctx.id})")
    ctx.go(sm.CARD_CONFIRMED)

    note = DENY_NOTE if decision == "deny" else None
    result = submit(ctx, lambda: ctx.driver.decide_on_card(approval.marker, approval.action_id, decision, note))
    check_submitted(ctx, result)

    # From here on the backend is the authority, whatever the tap reported.
    check_decision(ctx, approval, decision, actor_prefix=None, note=note)
    ctx.go(sm.BACKEND_RECONCILED)
    with ctx.check("phone_card_gone", "the card left the queue", "mobile_render", fatal=False) as a:
        a.observed = ctx.driver.wait_card_gone(approval.marker, 8000)
        a.passed = bool(a.observed.get("gone"))
    ctx.shoot("resolved", f"The queue after the answer ({ctx.id})")

    check_continuation(ctx, approval, worker, runs=decision == "allow")
    unrelated.check()
    check_bystander(ctx, bystander)
    ctx.go(sm.CONTINUATION_VERIFIED)


def check_fits_the_screen(ctx: CaseContext) -> dict:
    """Long ids and policy names must wrap. A page that grows wider than the phone pushes its controls out of reach."""
    layout: dict = {}
    with ctx.check("no_horizontal_overflow", "the page is no wider than the screen", "mobile_render", fatal=False) as a:
        layout = ctx.driver.layout()
        a.observed = {"viewport": layout.get("viewport_width"), "page": layout.get("scroll_width"), "off_screen": layout.get("off_screen_controls")}
        a.passed = bool(layout.get("viewport_width")) and not layout.get("horizontal_overflow") and not layout.get("off_screen_controls")
    return layout


def smoke(ctx: CaseContext) -> None:
    """The phone surface without deciding anything. Read only, so it may run on any target."""
    seen = open_queue(ctx, allow_demo=True)
    with ctx.check("authentication_recognized", "a known sign in state", "mobile_render") as a:
        a.observed = seen.get("auth")
        a.passed = seen.get("auth") in ("authenticated_admin", "demo")
    with ctx.check("realtime_healthy", "Realtime connected", "mobile_render", fatal=False) as a:
        a.observed = seen.get("realtime_label")
        a.passed = a.observed == "Realtime connected"
    with ctx.check("queue_state_known", "empty or pending", "mobile_render", fatal=False) as a:
        a.observed = {"state": seen.get("list_state"), "count": seen.get("count_text")}
        a.passed = seen.get("list_state") in ("empty", "pending")
    ctx.shoot("queue", "The approval queue on the phone")

    layout = check_fits_the_screen(ctx)
    with ctx.check("controls_usable", f"every control is named and at least {MIN_CONTROL_PX} pixels tall and wide", "mobile_render", fatal=False) as a:
        controls = [c for c in layout.get("controls") or [] if not c.get("disabled")]
        small = [c for c in controls if c["tag"] in ("button", "input", "textarea") and (c["height"] < MIN_CONTROL_PX or c["width"] < MIN_CONTROL_PX)]
        a.observed = {"controls": len(controls), "unnamed": layout.get("unnamed_controls"), "too_small": [c["name"] for c in small]}
        a.passed = bool(controls) and not small and not layout.get("unnamed_controls")

    if "page_states" in ctx.driver.capabilities:
        states = ctx.driver.page_states()
        for name, text in (("loading", "Loading pending actions…"), ("error", "Failed to load pending actions."), ("retry", "Retry"),
                           ("empty", "All clear"), ("pending", "1 action awaiting your decision"), ("resolved", "All clear")):
            with ctx.check(f"state_{name}", text, "mobile_render", fatal=False) as a:
                a.observed = states.get(name)
                a.passed = a.observed == text
        with ctx.check("recovers_after_retry", "empty or pending", "mobile_render", fatal=False) as a:
            a.observed = states.get("recovered")
            a.passed = a.observed in ("empty", "pending")
    else:
        ctx.rec.skip("page_states", "every queue state shown", f"the {ctx.driver.name} driver cannot show states on demand", "mobile_render")
    # Nothing was created or decided, so there is no decision to reconcile.
    for state in sm.ORDER[sm.ORDER.index(sm.FIXTURE_CREATED):sm.ORDER.index(sm.EVIDENCE_WRITTEN)]:
        ctx.go(state, "read only scenario")


def run_mvp(run: Run) -> None:
    name = run.manifest.name
    bodies = {
        "approval-happy-path": lambda ctx: decide_from_the_queue(ctx, "allow"),
        "denial-path": lambda ctx: decide_from_the_queue(ctx, "deny"),
        "smoke": smoke,
    }
    result = run.run_case(name, bodies[name], kind=name)
    # A manifest names its checkpoints. One that never ran is a failure, not a detail.
    passed = {r.name for r in result.records if r.status == "passed"}
    missing = [c for c in run.manifest.checkpoints if c not in passed]
    if missing and result.status == "pass":
        result.status, result.boundary, result.reason = "fail", "evidence", f"checkpoints without a passing assertion: {', '.join(missing)}"
