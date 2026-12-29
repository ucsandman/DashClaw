"""The channel matrix: every approval channel, answered the way a person would.

For each channel: allow, deny, expiry, answered elsewhere, and the attacks
that must not work. Then the clock: how long until the message is there, and
how long until the answer counts.

The person's taps and typing go through the phone UI of the driver. Attacks go
through the emulator hub's own knobs, because no phone app would send them.
"""
from __future__ import annotations

import re
import statistics
import time
from dataclasses import dataclass
from typing import Any, Callable

import statemachine as sm
from checks import (
    CLOSES_WITHOUT_WORDS, DENIED_STATUS, UnrelatedPending, check_bystander, check_cleared_elsewhere, check_continuation, check_decision,
    check_pending, decision_fingerprint, decision_lines, says,
)
from dashclaw_client import http_json, summarize_action
from fixture import Approval, parse_time_ms
from flows_mvp import DENY_NOTE, check_submitted, find_fixture_card, open_queue, submit
from runner import CaseContext, Run

DELIVERY_TIMEOUT = 15.0
TYPED = {
    "sms": {"allow": "YES {code}", "deny": "NO {code}", "code": re.compile(r"\bYES ([A-Z0-9]{6})\b")},
    "pagerduty": {"allow": "approve {code}", "deny": "deny {code}", "code": re.compile(r"\"approve ([A-Z0-9]{6})\"")},
}
BUTTONS = ("slack", "teams", "telegram", "discord")
#: Button tokens on these two travel in a body the provider's proof does not
#: cover, so DashClaw kills a token that arrives on a request it refuses.
BURNS_TOKENS = ("teams", "telegram")
NAMES = {"slack": "Slack", "teams": "Teams", "email": "Email", "sms": "SMS", "pagerduty": "PagerDuty",
         "telegram": "Telegram", "discord": "Discord", "push": "Phone notification"}


# ── What a person does on each channel ──────────────────────────────────────

@dataclass
class Message:
    """The request as it is shown on the phone."""
    id: str
    text: str
    href: str | None
    code: str | None


def actor_prefix(channel: str) -> str | None:
    """How DashClaw names the person. Push is answered by a signed in person, not by a channel identity."""
    return None if channel == "push" else f"{channel}:"


def _text_of(article: dict[str, Any]) -> str:
    return "\n".join(str(x) for x in [article.get("title"), *(article.get("lines") or []), article.get("footer")] if x)


def read_message(ctx: CaseContext, channel: str, approval: Approval) -> Message:
    """The request arrived, is on screen, and says what is being asked."""
    with ctx.check("message_delivered", f"{channel} delivered the request", "channel_delivery") as a:
        found = ctx.hub.wait_delivered(approval.action_id, [channel], DELIVERY_TIMEOUT)
        event = found.get(channel)
        a.observed = {"delivered_ms_after_pending": round(event["at"] - approval.created_at_ms)} if event else {"delivered_on": sorted(found)}
        a.passed = event is not None
    with ctx.check("message_visible", f"a waiting message carrying {approval.marker} that can be answered", "mobile_render") as a:
        shown = ctx.driver.channel_messages(channel, approval.action_id, "pending", 8000).get("messages") or []
        # Two approvers can each have a copy. Always act as the first of them, whichever copy arrived first.
        waiting = sorted((m for m in shown if m.get("state") == "pending"), key=lambda m: str(m.get("from")))
        first = waiting[0] if waiting else {}
        text = _text_of(first)
        links = first.get("links") or []
        code = TYPED[channel]["code"].search(text) if channel in TYPED else None
        message = Message(str(first.get("message_id")), text, links[0]["href"] if links else None, code.group(1) if code else None)
        decisions = sorted(b["decision"] for b in first.get("buttons") or [] if b.get("decision"))
        a.observed = {"waiting": len(waiting), "from": first.get("from"), "marker_shown": approval.marker in text, "buttons": decisions,
                      "reply_code": bool(message.code), "link": bool(message.href)}
        answerable = {"email": bool(message.href), "push": bool(message.href)}.get(
            channel, bool(message.code) if channel in TYPED else decisions == ["allow", "deny"])
        a.passed = bool(waiting) and approval.marker in text and answerable
    return message


def open_link_page(ctx: CaseContext, approval: Approval, href: str) -> dict[str, Any]:
    """Follow the mailed or texted link in a phone browser that has no session."""
    with ctx.check("link_page_shows_request", "the request, one Allow control for it, nothing decided, token out of the address", "mobile_render") as a:
        view = ctx.driver.open_link(href)
        a.observed = {k: view.get(k) for k in ("view", "declared_goal", "allow_controls", "notice", "token_left_address_bar")}
        a.observed["status_after_opening"] = ctx.client.get_action(approval.action_id)["status"]
        a.passed = (view.get("view") == "pending" and view.get("declared_goal") == approval.goal
                    and view.get("allow_controls") == [f"Allow action {approval.action_id}"] and view.get("token_left_address_bar") is True
                    and a.observed["status_after_opening"] == "pending_approval")
    return view


def person_answers(ctx: CaseContext, channel: str, approval: Approval, message: Message, decision: str) -> dict[str, Any]:
    """One answer, the way it is given on this channel. The link and queue pages must already be open."""
    driver = ctx.driver
    if channel in BUTTONS:
        return driver.channel_tap(channel, approval.action_id, decision, message.id)
    if channel in TYPED:
        return driver.channel_reply(channel, approval.action_id, TYPED[channel][decision].format(code=message.code))
    note = DENY_NOTE if decision == "deny" else None
    if channel == "email":
        return driver.decide_on_link(approval.action_id, decision, note)
    return driver.decide_on_card(approval.marker, approval.action_id, decision, note)


def http_status_of(channel: str, result: dict[str, Any]) -> int | None:
    """The status DashClaw answered with, whichever hop reported it."""
    return result.get("callback_status") if channel in BUTTONS or channel in TYPED else result.get("http_status")


def what_the_person_sees(ctx: CaseContext, channel: str, approval: Approval, result: dict[str, Any]) -> str:
    """Everything shown to the person after answering, as one text."""
    if channel == "email":
        view = result.get("view") or {}
        return f"{view.get('title') or ''} {view.get('detail') or ''}".strip()
    if channel == "push":
        ctx.hub.wait_state("push", approval.action_id, "cleared", 6)
        tray = ctx.hub.request_messages("push", approval.action_id)
        return " ".join([str(result.get("shown") or ""), *(str(m.get("resolvedText") or "") for m in tray)]).strip()
    ctx.hub.wait_state(channel, approval.action_id, "cleared", 8)
    seen = ctx.driver.channel_messages(channel, approval.action_id, "cleared", 4000).get("messages") or []
    texts = [str(m.get("resolved_text") or "") for m in seen if m.get("state") != "pending"]
    return " ".join([str(result.get("reply") or ""), *texts]).strip()


# ── Allow and deny ───────────────────────────────────────────────────────────

def decide(ctx: CaseContext, channel: str, decision: str, *, by_link: bool = False) -> None:
    """One request answered on one channel, and settled on all the others."""
    route = f"{NAMES[channel]} link" if by_link else NAMES[channel]
    bystander = ctx.create(f"waiting next to the one answered on {route}")
    approval = ctx.create(f"{decision} on {route}")
    unrelated = UnrelatedPending(ctx, [approval], actor_prefix(channel))
    if ctx.machine.state == sm.PREFLIGHT_OK:
        ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)

    message = read_message(ctx, channel, approval)
    tag = f"{channel}-link" if by_link else channel
    ctx.shoot(f"{tag}-{decision}-waiting", f"{NAMES[channel]}: the request waiting for an answer", "hub", approval.action_id)
    use_link = by_link or channel == "email"
    if use_link:
        open_link_page(ctx, approval, str(message.href))
        ctx.shoot(f"{tag}-{decision}-page", f"The approval page opened from the {'text message' if channel == 'sms' else 'email'} link, no sign in", "link")
    if channel == "push":
        open_queue(ctx)
    ctx.go(sm.PHONE_SURFACE_READY)
    if channel == "push":
        find_fixture_card(ctx, approval)
        ctx.shoot(f"{tag}-{decision}-page", "The approval queue, opened from the notification", "dashclaw")
    ctx.go(sm.CARD_CONFIRMED)

    answer_as = "email" if use_link else channel
    result = submit(ctx, lambda: person_answers(ctx, answer_as, approval, message, decision))
    check_submitted(ctx, {**result, "http_status": http_status_of(answer_as, result)})
    note = DENY_NOTE if decision == "deny" and (use_link or channel == "push") else None
    check_decision(ctx, approval, decision, actor_prefix=actor_prefix(channel), note=note)
    ctx.go(sm.BACKEND_RECONCILED)

    word = "Approved" if decision == "allow" else "Denied"
    check_person_told(ctx, answer_as, approval, result, "person_told_the_result", word)
    ctx.shoot(f"{tag}-{decision}-answered", f"{NAMES[channel]}: after the answer ({word.lower()})",
              "link" if use_link else "hub", None if use_link else approval.action_id)
    check_cleared_elsewhere(ctx, approval, channel, (word,))
    check_continuation(ctx, approval, worker, runs=decision == "allow")
    unrelated.check()
    check_bystander(ctx, bystander)
    ctx.go(sm.CONTINUATION_VERIFIED)


def check_person_told(ctx: CaseContext, channel: str, approval: Approval, result: dict[str, Any], name: str, word: str) -> None:
    """The person who answered is shown what became of it, in words where the provider can show words."""
    silent = channel in CLOSES_WITHOUT_WORDS
    expected = "the incident closes (PagerDuty cannot show why)" if silent else f"the person who answered reads '{word}'"
    with ctx.check(name, expected, "mobile_render", fatal=False) as a:
        a.observed = what_the_person_sees(ctx, channel, approval, result)
        a.passed = (bool(ctx.hub.wait_state(channel, approval.action_id, "cleared", 1)) and all(
            m.get("state") == "cleared" for m in ctx.hub.request_messages(channel, approval.action_id))) if silent else says(a.observed, (word,))


# ── Expiry ───────────────────────────────────────────────────────────────────

def expiry(ctx: CaseContext, channel: str) -> None:
    """The agent stopped waiting. An answer after that changes nothing, and the person is told why."""
    approval = ctx.create(f"expiry on {NAMES[channel]}")
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    message = read_message(ctx, channel, approval)
    # The page is open in the person's hand when the time runs out.
    if channel == "email":
        open_link_page(ctx, approval, str(message.href))
    if channel == "push":
        open_queue(ctx)
    ctx.go(sm.PHONE_SURFACE_READY)
    if channel == "push":
        find_fixture_card(ctx, approval)
    with ctx.check("time_travel", "approval_expires_at is in the past", "fixture") as a:
        a.observed = ctx.run.fixtures.expire(approval).get("approval_expires_at")
        a.passed = bool(a.observed)
    ctx.go(sm.CARD_CONFIRMED)

    result = submit(ctx, lambda: person_answers(ctx, channel, approval, message, "allow"))
    ctx.run.bundle.event("late_answer", case=ctx.id, result=result)
    with ctx.check("backend_expired", {"status": "expired", "decisions": []}, "backend_reconcile", fatal=False) as a:
        action = ctx.client.wait_for_status(approval.action_id, timeout=6)
        a.observed = {**summarize_action(action), "decisions": decision_lines(action)}
        a.passed = action["status"] == "expired" and not decision_lines(action) and not action.get("approved_by")
    ctx.go(sm.BACKEND_RECONCILED)
    check_person_told(ctx, channel, approval, result, "person_told_it_expired", "expired")
    page = {"email": "link", "push": "dashclaw"}.get(channel, "hub")
    ctx.shoot(f"{channel}-expiry", f"{NAMES[channel]}: answering after the request expired", page, approval.action_id)
    if channel in ("email", "sms"):
        check_dead_link(ctx, approval, message, "expired", "allow")
    check_cleared_elsewhere(ctx, approval, channel, ("Expired",))
    check_continuation(ctx, approval, worker, runs=False)
    ctx.go(sm.CONTINUATION_VERIFIED)


def check_dead_link(ctx: CaseContext, approval: Approval, message: Message, view_wanted: str, late: str) -> None:
    """A link that has had its day: the real page says so, and nothing on it, or behind it, can decide."""
    before = decision_fingerprint(ctx.client.get_action(approval.action_id))
    with ctx.check(f"link_page_says_{view_wanted}", {"view": view_wanted, "deciding_controls": 0}, "mobile_render", fatal=False) as a:
        view = ctx.driver.open_link(str(message.href))
        controls = view.get("controls") or []
        deciding = [c for c in controls if re.search(r"allow|approve\b|deny|confirm", str(c.get("name")), re.I)]
        a.observed = {"view": view.get("view"), "title": view.get("title"), "detail": view.get("detail"), "controls": [c.get("name") for c in controls]}
        a.passed = view.get("view") == view_wanted and not deciding
    ctx.shoot(f"{ctx.channel}-{ctx.kind}-link", f"{NAMES[str(ctx.channel)]}: the link after the request was {'answered elsewhere' if view_wanted == 'answered' else 'expired'}", "link")
    with ctx.check("dead_link_cannot_decide", "the same request, sent anyway, is refused and changes nothing", "backend_reconcile", fatal=False) as a:
        # The mail is what the hub can answer from its link alone. A text is answered with its code.
        sent = (ctx.hub.act(channel="email", actionId=approval.action_id, decision=late) if ctx.channel == "email"
                else ctx.hub.act(channel="sms", messageId=message.id, actionId=approval.action_id, text=TYPED["sms"][late].format(code=message.code)))
        after = ctx.client.get_action(approval.action_id)
        a.observed = {"http": (sent.body or {}).get("result", {}).get("status"), "status": after["status"], "decision": decision_fingerprint(after)}
        a.passed = decision_fingerprint(after) == before


# ── Answered elsewhere ───────────────────────────────────────────────────────

def elsewhere(ctx: CaseContext, channel: str) -> None:
    """The dashboard denied it. This channel's message settles, and a late Allow on it changes nothing.

    Two requests. The first settles before the person looks at the phone
    again. The second is the race a real person can hit: the Allow leaves a
    phone that has not refreshed yet, right after the dashboard answered.
    """
    raced = ctx.create(f"answered elsewhere, raced on {NAMES[channel]}")
    approval = ctx.create(f"answered elsewhere, seen on {NAMES[channel]}")
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    raced_message = read_message(ctx, channel, raced)
    message = read_message(ctx, channel, approval)
    if channel == "push":
        open_queue(ctx)
    ctx.go(sm.PHONE_SURFACE_READY)
    ctx.go(sm.CARD_CONFIRMED)

    ctx.machine.require_phone_mutation_allowed()
    ctx.go(sm.DECISION_SUBMITTED, "the dashboard answers, not the phone")
    decided = time.time() * 1000
    deny_in_dashboard(ctx, approval)
    if channel == "email":
        check_dead_link(ctx, approval, message, "answered", "allow")
    else:
        with ctx.check("message_cleared", "the incident closes within 8 seconds" if channel in CLOSES_WITHOUT_WORDS else "settled within 8 seconds and says denied", "channel_delivery", fatal=False) as a:
            seen = ctx.hub.wait_state(channel, approval.action_id, "cleared", 8)
            texts = [str(m.get("resolvedText") or "") for m in seen]
            cleared_at = [m["clearedAt"] for m in seen if m.get("clearedAt")]
            a.observed = {"states": [m.get("state") for m in seen], "says": texts,
                          "cleared_ms_after_answer": round(max(cleared_at) - decided) if cleared_at else None}
            a.passed = (bool(seen) and all(m.get("state") == "cleared" for m in seen)
                        and (channel in CLOSES_WITHOUT_WORDS or all(says(t, ("denied",)) for t in texts)))
        with ctx.check("nothing_left_to_tap", "no Approve or Deny control on the settled message", "mobile_render", fatal=False) as a:
            shown = ctx.driver.channel_messages(channel, approval.action_id, "cleared", 4000).get("messages") or []
            settled = [m for m in shown if m.get("state") == "cleared"]
            a.observed = {"settled": len(settled), "buttons": sum(len(m.get("buttons") or []) for m in settled), "says": [m.get("resolved_text") for m in settled]}
            a.passed = bool(settled) and a.observed["buttons"] == 0
        ctx.shoot(f"{channel}-elsewhere", f"{NAMES[channel]}: the request was answered in the dashboard", "hub", approval.action_id)
        if channel == "sms":
            check_dead_link(ctx, approval, message, "answered", "allow")
    check_decided_by_dashboard(ctx, approval, "late_tap_changes_nothing", late_allow(ctx, channel, approval, message))

    deny_in_dashboard(ctx, raced)
    check_decided_by_dashboard(ctx, raced, "raced_tap_changes_nothing", late_allow(ctx, channel, raced, raced_message))
    ctx.go(sm.BACKEND_RECONCILED)
    check_continuation(ctx, approval, worker, runs=False)
    ctx.go(sm.CONTINUATION_VERIFIED)


def deny_in_dashboard(ctx: CaseContext, approval: Approval) -> None:
    with ctx.check("dashboard_denied", {"http": 200}, "backend_reconcile") as a:
        a.observed = {"http": ctx.client.decide(approval.action_id, "deny", "Answered in the dashboard").status}
        a.passed = a.observed["http"] == 200


def late_allow(ctx: CaseContext, channel: str, approval: Approval, message: Message) -> dict[str, Any]:
    """An Allow sent after the request was settled. The hub says so when there is nothing left to tap."""
    if channel == "push":
        # What the service worker sends when Approve is tapped on the notification.
        answer = ctx.driver.page_fetch(f"/api/approvals/{approval.action_id}", "POST", {"decision": "allow", "reasoning": "Answered from the phone notification"})
        return {"http": answer.get("status"), "body": answer.get("json")}
    payload: dict[str, Any] = {"channel": channel, "messageId": message.id, "actionId": approval.action_id}
    payload.update({"text": TYPED[channel]["allow"].format(code=message.code)} if channel in TYPED else {"decision": "allow"})
    sent = ctx.hub.act(**payload)
    body = sent.body or {}
    if sent.status == 422:
        return {"nothing_to_tap": body.get("error")}
    result = body.get("result") or {}
    return {"http": result.get("status"), "told": result.get("reply")}


def check_decided_by_dashboard(ctx: CaseContext, approval: Approval, name: str, late: dict[str, Any]) -> None:
    with ctx.check(name, {"status": DENIED_STATUS, "decisions": [("DENY", "operator")]}, "backend_reconcile", fatal=False) as a:
        action = ctx.client.get_action(approval.action_id)
        a.observed = {"late_tap": late, "status": action["status"], "decisions": decision_lines(action), "approved_by": action.get("approved_by")}
        a.passed = action["status"] == DENIED_STATUS and decision_lines(action) == [("DENY", "operator")] and not action.get("approved_by")


# ── Attacks ──────────────────────────────────────────────────────────────────

def _hub_attack(**knobs: Any) -> Callable[[CaseContext, str, Approval, Message], dict[str, Any]]:
    def send(ctx: CaseContext, channel: str, approval: Approval, message: Message) -> dict[str, Any]:
        payload = dict(knobs)
        if "text" not in payload:
            payload.setdefault("decision", "allow")
        sent = ctx.hub.act(channel=channel, messageId=message.id, actionId=approval.action_id, **payload)
        result = (sent.body or {}).get("result") or {}
        return {"hub": sent.status, "http": result.get("status"), "told": result.get("reply"), "error": (sent.body or {}).get("error"),
                "body": str(result.get("body") or "")[:160]}
    return send


def _session_attack(session: str) -> Callable[[CaseContext, str, Approval, Message], dict[str, Any]]:
    def send(ctx: CaseContext, _channel: str, approval: Approval, _message: Message) -> dict[str, Any]:
        answer = ctx.driver.session_request(f"/api/approvals/{approval.action_id}", session, {"decision": "allow"})
        return {"http": answer.get("status"), "told": answer.get("error"), "cookies_sent": answer.get("cookies_sent")}
    return send


@dataclass(frozen=True)
class Attack:
    send: Callable[[CaseContext, str, Approval, Message], dict[str, Any]]
    #: HTTP statuses DashClaw may answer with. A provider that must be told "received" gets a 200 with no decision in it.
    statuses: tuple[int, ...]
    #: True when the request itself was refused as not authentic, which burns a Teams or Telegram button.
    refused: bool = True
    #: An earlier genuine answer this attack reuses something from.
    needs_history: str | None = None


def attacks_for(channel: str) -> dict[str, Attack]:
    """Each attack on its own waiting request. 'replay' has its own flow below."""
    if channel == "push":
        return {"intruder": Attack(_session_attack("none"), (401,)), "bad_signature": Attack(_session_attack("forged"), (401,))}
    out = {
        # A link has no sender: for email the intruder guessed a link, which reads as "not found".
        "intruder": Attack(_hub_attack(**{"as": "intruder"}), (404,) if channel == "email" else (401,)),
        "bad_signature": Attack(_hub_attack(tamper="bad_signature"), (404,) if channel == "email" else (401,)),
        "stale": Attack(_hub_attack(tamper="stale"), (401,)),
    }
    if channel == "sms":
        # Twilio signs no time. The old thing on the wire is a message id that was already used.
        out["stale"] = Attack(_hub_attack(tamper="stale"), (200,), refused=False, needs_history="reply")
        out["wrong_phone"] = Attack(_hub_attack(tamper="wrong_phone"), (200,), refused=False)
        out["missing_code"] = Attack(_hub_attack(text="YES"), (200,), refused=False)
    if channel == "email":
        # A link request carries no time either: the last request for this link is sent again.
        out["stale"] = Attack(_hub_attack(tamper="stale"), (200,), refused=False, needs_history="preview")
        out["preview_as_decision"] = Attack(_hub_attack(tamper="flip"), (404,))
    if channel == "pagerduty":
        # A colleague's note is a genuine PagerDuty webhook, so it is received (200) and then ignored.
        out["intruder"] = Attack(_hub_attack(**{"as": "intruder"}), (200,), refused=False)
        # PagerDuty disables a webhook after a few refusals, so a genuine but old event is received and ignored too.
        out["stale"] = Attack(_hub_attack(tamper="stale"), (200,), refused=False)
        out["missing_code"] = Attack(_hub_attack(text="approve"), (200, 202, 204), refused=False)
        out["acknowledge_or_resolve"] = Attack(_acknowledge_and_resolve, (200, 202, 204), refused=False)
    if channel == "teams":
        out["unendorsed_key"] = Attack(_hub_attack(tamper="unendorsed_key"), (401,))
    if channel == "telegram":
        # Not an attack. Telegram signs no time and does not say when a button was pressed, so a press that arrives
        # late cannot be told from one on a request that has waited. It counts, once, while the request is waiting.
        del out["stale"]
    return out


def _acknowledge_and_resolve(ctx: CaseContext, channel: str, approval: Approval, message: Message) -> dict[str, Any]:
    first = _hub_attack(text="ack")(ctx, channel, approval, message)
    second = _hub_attack(text="resolve")(ctx, channel, approval, message)
    return {"http": second["http"], "acknowledge_http": first["http"], "told": second["told"]}


def attack(ctx: CaseContext, channel: str, name: str) -> None:
    """A request that must not count, on its own waiting approval. The proof is DashClaw's row, not the HTTP status."""
    spec = attacks_for(channel)[name]
    if spec.needs_history == "reply":
        earlier = ctx.create(f"an earlier request on {NAMES[channel]}, really answered")
        said = read_message(ctx, channel, earlier)
        with ctx.check("earlier_answer_counted", DENIED_STATUS, "fixture") as a:
            ctx.hub.act(channel=channel, messageId=said.id, actionId=earlier.action_id, text=TYPED[channel]["deny"].format(code=said.code))
            a.observed = ctx.client.wait_for_status(earlier.action_id)["status"]
            a.passed = a.observed == DENIED_STATUS
    approval = ctx.create(f"{name.replace('_', ' ')} on {NAMES[channel]}")
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    message = read_message(ctx, channel, approval)
    if channel == "push":
        open_queue(ctx)
    if spec.needs_history == "preview":
        ctx.hub.act(channel=channel, actionId=approval.action_id, text="preview")
    ctx.go(sm.PHONE_SURFACE_READY)
    ctx.go(sm.CARD_CONFIRMED)

    ctx.go(sm.DECISION_SUBMITTED, f"attack: {name}")
    sent = spec.send(ctx, channel, approval, message)
    with ctx.check("still_pending", "pending_approval, no decision recorded", "backend_reconcile", fatal=False) as a:
        time.sleep(0.8)  # long enough for a decision that slipped through to land
        action = ctx.client.get_action(approval.action_id)
        a.observed = {"status": action["status"], "decisions": decision_lines(action), "approved_by": action.get("approved_by"), "answer": sent}
        a.passed = action["status"] == "pending_approval" and not decision_lines(action)
    held = ctx.rec.records[-1].status == "passed"
    with ctx.check("refused_as_expected", {"http": list(spec.statuses)}, "backend_reconcile", fatal=False) as a:
        a.observed = sent
        a.passed = sent.get("http") in spec.statuses
    ctx.go(sm.BACKEND_RECONCILED)
    if held:
        check_real_approver(ctx, channel, approval, message, burned=spec.refused and channel in BURNS_TOKENS)
    if ctx.client.get_action(approval.action_id)["status"] == "pending_approval":
        ctx.client.decide(approval.action_id, "deny", "Mobile acceptance cleanup")
    check_continuation(ctx, approval, worker, runs=not held)
    ctx.go(sm.CONTINUATION_VERIFIED)


def check_real_approver(ctx: CaseContext, channel: str, approval: Approval, message: Message, *, burned: bool) -> None:
    """After the attack: the real approver can still answer, except where the button is dead on purpose."""
    if burned:
        with ctx.check("exposed_button_is_dead", "the button that was exposed no longer works, the request still waits", "backend_reconcile", fatal=False) as a:
            sent = ctx.hub.act(channel=channel, messageId=message.id, actionId=approval.action_id, decision="deny")
            time.sleep(0.5)
            a.observed = {"told": ((sent.body or {}).get("result") or {}).get("reply"), "status": ctx.client.get_action(approval.action_id)["status"]}
            a.passed = a.observed["status"] == "pending_approval"
        return
    with ctx.check("real_approver_still_can", DENIED_STATUS, "backend_reconcile", fatal=False) as a:
        if channel == "push":
            ctx.driver.page_fetch(f"/api/approvals/{approval.action_id}", "POST", {"decision": "deny"})
        elif channel in TYPED:
            ctx.hub.act(channel=channel, messageId=message.id, actionId=approval.action_id, text=TYPED[channel]["deny"].format(code=message.code))
        else:
            ctx.hub.act(channel=channel, messageId=message.id, actionId=approval.action_id, decision="deny")
        action = ctx.client.wait_for_status(approval.action_id, timeout=6)
        a.observed = {"status": action["status"], "decisions": decision_lines(action)}
        prefix = actor_prefix(channel)
        a.passed = action["status"] == DENIED_STATUS and len(decision_lines(action)) == 1 and (prefix is None or decision_lines(action)[0][1].startswith(prefix))


def replay(ctx: CaseContext, channel: str) -> None:
    """A real answer, captured and sent again byte for byte. The first decision stands and nothing else moves."""
    other = ctx.create(f"a second request waiting on {NAMES[channel]}")
    approval = ctx.create(f"replay on {NAMES[channel]}")
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    read_message(ctx, channel, other)
    message = read_message(ctx, channel, approval)
    if channel == "push":
        open_queue(ctx)
    ctx.go(sm.PHONE_SURFACE_READY)
    ctx.go(sm.CARD_CONFIRMED)

    def genuine(decision: str) -> Any:
        if channel == "push":
            return ctx.driver.page_fetch(f"/api/approvals/{approval.action_id}", "POST", {"decision": decision})
        if channel in TYPED:
            return ctx.hub.act(channel=channel, messageId=message.id, actionId=approval.action_id, text=TYPED[channel][decision].format(code=message.code)).body
        return ctx.hub.act(channel=channel, messageId=message.id, actionId=approval.action_id, decision=decision).body

    ctx.go(sm.DECISION_SUBMITTED, "one genuine Allow, then the same bytes again")
    genuine("allow")
    action = check_decision(ctx, approval, "allow", actor_prefix=actor_prefix(channel), name="first_answer_counted")
    check_continuation(ctx, approval, worker, runs=True)
    before = decision_fingerprint(action)
    audits = len(ctx.client.audit_rows(approval.action_id))
    with ctx.check("replay_changes_nothing", {**before, "audit_rows": audits, "other_request": "pending_approval"}, "backend_reconcile", fatal=False) as a:
        again = genuine("allow") if channel == "push" else ctx.hub.act(channel=channel, messageId=message.id, actionId=approval.action_id, tamper="replay").body
        time.sleep(0.8)
        after = ctx.client.get_action(approval.action_id)
        result = (again or {}).get("result") or again or {}
        a.observed = {**decision_fingerprint(after), "audit_rows": len(ctx.client.audit_rows(approval.action_id)),
                      "other_request": ctx.client.get_action(other.action_id)["status"], "http": result.get("status"), "sent_again": again is not None and (again.get("ok") is not False)}
        a.passed = (decision_fingerprint(after) == before and a.observed["audit_rows"] == audits
                    and a.observed["other_request"] == "pending_approval" and a.observed["sent_again"])
    ctx.go(sm.BACKEND_RECONCILED)
    with ctx.check("step_ran_once", 1, "continuation", fatal=False) as a:
        a.observed = worker.executions
        a.passed = worker.executions == 1
    ctx.go(sm.CONTINUATION_VERIFIED)


def push_needs_a_person(ctx: CaseContext, _channel: str) -> None:
    """An API key may not register a phone: its owner would keep getting requests after the key is revoked."""
    skip_to(ctx, sm.DECISION_SUBMITTED)
    with ctx.check("api_key_cannot_subscribe", {"http": 403}, "backend_reconcile", fatal=False) as a:
        subscription = http_json("GET", f"{ctx.run.target.hub_url}/push/subscription").body
        answer = http_json("POST", f"{ctx.run.target.base_url}/api/push/subscriptions", headers=ctx.client.headers(), payload={"subscription": subscription})
        a.observed = {"http": answer.status, "error": (answer.body or {}).get("error")}
        a.passed = answer.status == 403
    skip_to(ctx, sm.CONTINUATION_VERIFIED)


def push_expired_subscription(ctx: CaseContext, channel: str) -> None:
    """The phone's subscription died. Other channels still get the request, and a new subscription works again."""
    with ctx.check("subscription_expired", {"hub": 200}, "fixture") as a:
        a.observed = {"hub": ctx.hub.act(channel="push", text="expire-subscription").status}
        a.passed = a.observed["hub"] == 200
    try:
        first = ctx.create("sent while the phone's subscription is dead")
        others = [c for c in ctx.run.facts.get("live_channels") or [] if c != "push"]
        ctx.go(sm.FIXTURE_CREATED)
        check_pending(ctx, first)
        ctx.go(sm.PENDING_CONFIRMED)
        with ctx.check("others_still_delivered", others, "channel_delivery", fatal=False) as a:
            got = ctx.hub.wait_delivered(first.action_id, others, DELIVERY_TIMEOUT)
            a.observed = sorted(got)
            a.passed = all(c in got for c in others) and "push" not in got
    finally:
        ctx.hub.act(channel="push", text="renew-subscription")
        ctx.run.push_ready = False
        subscribe_push(ctx.run, ctx)
    ctx.go(sm.PHONE_SURFACE_READY)
    second = ctx.create("sent after the phone subscribed again")
    read_message(ctx, channel, second)
    skip_to(ctx, sm.CONTINUATION_VERIFIED)


def skip_to(ctx: CaseContext, wanted: str) -> None:
    """Walk to a state for a case that has no phone decision in it."""
    while ctx.machine.state != wanted:
        ctx.go(sm.ORDER[sm.ORDER.index(ctx.machine.state) + 1], "no phone decision in this case")


def subscribe_push(run: Run, ctx: CaseContext | None = None) -> dict[str, Any]:
    """Register the emulated phone for notifications, from its signed in browser."""
    if ctx is not None:
        open_queue(ctx)
    else:
        seen = run.driver.open_approve()
        if seen.get("auth") == "signed_out":
            run.driver.sign_in()
    assert run.hub is not None
    subscription = http_json("GET", f"{run.hub.base_url}/push/subscription").body
    answer = run.driver.page_fetch("/api/push/subscriptions", "POST", {"subscription": subscription})
    if answer.get("status") == 200:
        run.push_ready = True
        run.fixtures.push_endpoint = (subscription or {}).get("endpoint")
        run.fixtures.save()
    return answer


# ── The clock ────────────────────────────────────────────────────────────────

def answer_at_once(run: Run, channel: str, approval: Approval) -> None:
    """The scripted person: sends the channel's real answer the moment the message is there, with no screen in between."""
    assert run.hub is not None
    if channel == "dashboard":
        run.client.decide(approval.action_id, "allow")
    elif channel == "push":
        run.driver.page_fetch(f"/api/approvals/{approval.action_id}", "POST", {"decision": "allow", "reasoning": "Answered from the phone notification"})
    else:
        run.hub.act(channel=channel, actionId=approval.action_id, decision="allow")


def measure_once(run: Run, channel: str) -> tuple[float, float]:
    """(milliseconds from pending to delivered, milliseconds from pending to resolved) for one approval.

    Both ends of both numbers are server clocks on this one machine: DashClaw's
    created_at and approved_at, and the hub's delivery event.
    """
    assert run.hub is not None
    approval = run.fixtures.create(f"timing on {NAMES.get(channel, channel)}")
    if channel == "dashboard":
        # The old way: the request is there when the queue lists it.
        deadline = time.monotonic() + DELIVERY_TIMEOUT
        while approval.action_id not in {a["action_id"] for a in run.client.list_pending()}:
            if time.monotonic() > deadline:
                raise TimeoutError("the queue never listed the request")
        delivered = time.time() * 1000
    else:
        event = run.hub.wait_delivered(approval.action_id, [channel], DELIVERY_TIMEOUT).get(channel)
        if not event:
            raise TimeoutError(f"{channel} never got the request")
        delivered = float(event["at"])
    answer_at_once(run, channel, approval)
    action = run.client.wait_for_status(approval.action_id, timeout=10)
    lines = decision_lines(action)
    resolved = parse_time_ms(action.get("approved_at"))
    if action["status"] != "running" or not resolved or len(lines) != 1:
        raise RuntimeError(f"the answer was not recorded: {summarize_action(action)}")
    return delivered - approval.created_at_ms, resolved - approval.created_at_ms


def summarize_samples(samples: list[float]) -> dict[str, Any]:
    values = [round(s) for s in samples]
    return {"median": round(statistics.median(values)) if values else None, "min": min(values) if values else None,
            "max": max(values) if values else None, "samples": values}


def measure(run: Run, channels: list[str], repeat: int) -> None:
    """`repeat` rounds, each channel once per round, so a slow moment of the machine touches every channel."""
    surfaces = [*channels, "dashboard"]
    delivery: dict[str, list[float]] = {c: [] for c in surfaces}
    resolve: dict[str, list[float]] = {c: [] for c in surfaces}
    failures: dict[str, list[str]] = {c: [] for c in surfaces}
    run.log(f"timing {repeat} rounds on {', '.join(surfaces)}")
    measure_warm_up(run)
    for round_number in range(1, repeat + 1):
        for surface in surfaces:
            try:
                delivered, resolved = measure_once(run, surface)
            except (TimeoutError, RuntimeError) as err:
                failures[surface].append(f"timing round {round_number}: {err}")
                continue
            delivery[surface].append(delivered)
            resolve[surface].append(resolved)
            run.bundle.event("timing", channel=surface, round=round_number, delivery_ms=round(delivered), resolve_ms=round(resolved))
    run.metrics = {
        "how": "delivery is from the action's created_at to the emulator's delivery event. resolve is from created_at to approved_at, "
               "with a scripted person who answers the moment the message is there. All channels are live at once, so every request is "
               "sent to all of them. One warm up request is not counted.",
        "stack_mode": run.facts.get("stack_mode"),
        "repeat": repeat,
        "channels": {c: {"delivery_ms": summarize_samples(delivery[c]), "resolve_ms": summarize_samples(resolve[c]), "failures": failures[c]} for c in surfaces},
    }
    run.bundle.write_json("metrics.json", run.metrics)


def measure_warm_up(run: Run) -> None:
    approval = run.fixtures.create("warm up, not counted")
    run.client.decide(approval.action_id, "deny", "Warm up")


# ── The scenario ─────────────────────────────────────────────────────────────

def allow_case(ctx: CaseContext, channel: str) -> None:
    decide(ctx, channel, "allow")


def deny_case(ctx: CaseContext, channel: str) -> None:
    decide(ctx, channel, "deny")


def link_case(ctx: CaseContext, channel: str) -> None:
    decide(ctx, channel, "allow", by_link=True)


MAIN_CASES: dict[str, Callable[[CaseContext, str], None]] = {"allow": allow_case, "deny": deny_case, "expiry": expiry, "elsewhere": elsewhere}


def negative_cases(channel: str) -> dict[str, Callable[[CaseContext, str], None]]:
    cases: dict[str, Callable[[CaseContext, str], None]] = {
        name: (lambda ctx, ch, name=name: attack(ctx, ch, name)) for name in attacks_for(channel)}
    cases["replay"] = replay
    if channel == "push":
        cases["api_key_subscribe"] = push_needs_a_person
        cases["expired_subscription"] = push_expired_subscription
    return cases


def run_matrix(run: Run, channels: list[str], cases: list[str], repeat: int) -> None:
    present = set(run.facts.get("hub_channels") or [])
    if "push" in present:
        answer = subscribe_push(run)
        with run.preflight.check("push_subscribed", {"http": 200}, "preflight", fatal=False) as a:
            a.observed = {"http": answer.get("status"), "error": (answer.get("json") or {}).get("error")}
            a.passed = answer.get("status") == 200
    run.facts["live_channels"] = [c for c in run.facts.get("hub_channels") or [] if c != "push" or run.push_ready]
    for channel in channels:
        plan: list[tuple[str, str, Callable[[CaseContext, str], None]]] = [(c, c, MAIN_CASES[c]) for c in MAIN_CASES if c in cases]
        if channel == "sms" and "allow" in cases:
            plan.insert(1, ("allow_by_link", "allow", link_case))
        if "negative" in cases:
            plan.extend((name, f"negative:{name}", body) for name, body in negative_cases(channel).items())
        for name, kind, body in plan:
            case_id = f"{channel}-{name}"
            if channel not in present:
                run.skip_case(case_id, f"the hub has no emulator module for {channel}", channel=channel, kind=kind)
            elif channel == "push" and not run.push_ready:
                run.skip_case(case_id, "the phone could not be registered for notifications", channel=channel, kind=kind)
            else:
                run.run_case(case_id, lambda ctx, body=body: body(ctx, channel), channel=channel, kind=kind)
    if repeat > 0:
        measure(run, [c for c in channels if c in (run.facts["live_channels"] or [])], repeat)
