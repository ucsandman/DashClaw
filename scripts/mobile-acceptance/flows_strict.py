"""The strict default: what a channel shows and takes when nobody flipped its switch.

Every case here runs with the switch off and, except where a case is about
that link, with the channel's first approver linked to the signed in admin.

    high_risk        arrives as fixed words and a link to the review, with nothing on it that answers
    eligible_allow   the one kind of request a strict channel may answer (a plain `ls` that the guard
    eligible_deny    held, asked for by another principal) makes the whole round trip
    switched_off     sent while the switch was on, pressed after it was turned off: refused. A reply code works
                     again once the switch is back on, a mailed link does not
    not_an_admin     the person is linked to an account that is not an admin: refused
"""
from __future__ import annotations

import json
import re
import time
from typing import Any, Callable
from urllib.parse import unquote_plus

import statemachine as sm
from channel_person import (
    COPIES, NAMES, TYPED, Message, check_decided_by_dashboard, check_person_told, deny_in_dashboard, http_status_of, open_link_page, person_answers,
    press_notification, read_message, signed_by, text_of, what_the_person_sees,
)
from checks import (
    CLOSES_WITHOUT_WORDS, UnrelatedPending, check_bystander, check_cleared_elsewhere, check_continuation, check_decision, check_pending,
    decision_lines, follow_up_texts,
)
from dashclaw_client import http_json
from fixture import Approval
from flows_mvp import DENY_NOTE, check_submitted, open_queue, submit
from policy import LINKS_KEY, LOCAL_ADMIN_ID, NOT_AN_ADMIN_ID, SERVER_LINKED, every_channel_open, every_channel_strict, switch_key
from runner import CaseContext

#: The fixed description DashClaw gives `ls` (app/lib/remoteApprovals.ts).
REVIEW_WORDS = "List names in the current directory"
#: What only a message that can be answered carries, in the body DashClaw sent the provider.
ANSWERS_WITH = {"slack": ('"value"',), "teams": ("Action.Submit", "Action.Execute"), "telegram": ("callback_data",), "discord": ("custom_id",),
                "sms": ("Reply YES",), "pagerduty": ("reply_code",), "email": (), "push": ('"answerable":true',)}
#: A signed link, on any channel.
SIGNED_LINK = ("link=", "dcl1.")
OPEN_DASHCLAW = re.compile(r"open (?:it|this|the)\b.*\bin DashClaw|open DashClaw|answer this one in DashClaw", re.I | re.S)
REVIEW_REQUIRED = re.compile(r"review required|open DashClaw to review", re.I)


# ── Pieces ───────────────────────────────────────────────────────────────────

def links_for(ctx: CaseContext, channel: str, account: str) -> dict[str, str]:
    """This channel's first approver is this DashClaw account. Push and the two server linked channels need no setting."""
    return {} if channel in (*SERVER_LINKED, "push") else {ctx.hub.approver(channel): account}


def go_strict(ctx: CaseContext, channel: str, account: str = LOCAL_ADMIN_ID) -> None:
    with ctx.check("channel_is_strict", f"no switch is on, the approver is linked to {account}", "fixture") as a:
        links = links_for(ctx, channel, account)
        ctx.run.set_policy(every_channel_strict(links))
        a.observed = {"switches": "off", "links": sorted(links.values()) or "none in the settings"}
        a.passed = True


def on_the_wire(ctx: CaseContext, channel: str, approval: Approval) -> list[str]:
    """Every body DashClaw sent this provider about the request, readable whichever way it was encoded."""
    since = min(approval.created_at_ms, float(approval.raw.get("client_sent_at_ms") or approval.created_at_ms))
    bodies = ctx.hub.received(channel, since)
    return [both for both in (f"{body}\n{unquote_plus(body)}" for body in bodies) if approval.action_id in both]


def check_fixed_words(ctx: CaseContext, channel: str, approval: Approval, name: str = "carries_no_agent_text", required_bodies: int = 1) -> None:
    """Nothing the agent wrote is in anything that left DashClaw for this provider, visible or not."""
    with ctx.check(name, f"none of the agent's {len(approval.agent_text)} texts in any body sent to {NAMES[channel]}", "channel_delivery", fatal=False) as a:
        bodies = on_the_wire(ctx, channel, approval)
        leaked = [text for text in approval.agent_text if any(text in body for body in bodies)]
        a.observed = {"bodies_about_this_request": len(bodies), "leaked": leaked or "none"}
        a.passed = len(bodies) >= required_bodies and bool(approval.agent_text) and not leaked


def check_nothing_answers(ctx: CaseContext, channel: str, approval: Approval) -> None:
    """The request is there for the person to see, with no button, code or signed link, and with the way to the review."""
    copies = COPIES.get(channel, 1)
    with ctx.check("message_arrived", f"{copies} on {NAMES[channel]}", "channel_delivery") as a:
        seen = ctx.hub.wait_messages(channel, approval.action_id, copies)
        a.observed = {"messages": len(seen)}
        a.passed = len(seen) == copies
    shown = ctx.driver.channel_messages(channel, approval.action_id, None, 8000).get("messages") or []
    with ctx.check("nothing_on_it_answers", "no button that decides, no code, no signed link, on the screen or in the body", "mobile_render", fatal=False) as a:
        text = "\n".join(text_of(m) for m in shown)
        decisions = [b["decision"] for m in shown for b in m.get("buttons") or [] if b.get("decision") in ("allow", "deny")]
        hrefs = [link["href"] for m in shown for link in m.get("links") or []]
        code = any(typed["code"].search(text) for typed in TYPED.values())
        bodies = on_the_wire(ctx, channel, approval)
        inside = [mark for mark in (*ANSWERS_WITH[channel], *SIGNED_LINK) if any(mark in body for body in bodies)]
        a.observed = {"messages": len(shown), "buttons": decisions, "reply_code": code, "in_the_body": inside or "nothing that answers"}
        a.passed = len(shown) == copies and bool(bodies) and not decisions and not code and not inside
    with ctx.check("points_to_the_review", review_url(ctx, channel, approval), "mobile_render", fatal=False) as a:
        a.observed = {"links": hrefs, "asks_for_a_review": bool(REVIEW_REQUIRED.search(text)) if channel != "push" else "the notification offers Review"}
        a.passed = (len(hrefs) == copies and all(h == review_url(ctx, channel, approval) for h in hrefs)
                    and (channel == "push" or bool(REVIEW_REQUIRED.search(text))))


def review_url(ctx: CaseContext, channel: str, approval: Approval) -> str:
    base = ctx.run.target.base_url
    return f"{base}/approve?focus={approval.action_id}" if channel == "push" else f"{base}/approvals#approval-{approval.action_id}"


def check_still_waiting(ctx: CaseContext, approval: Approval, sent: dict[str, Any], statuses: tuple[int, ...]) -> None:
    """The genuine press was received and refused, and the request is as it was."""
    with ctx.check("still_pending", "pending_approval, no decision recorded", "backend_reconcile", fatal=False) as a:
        time.sleep(0.8)  # long enough for a decision that slipped through to land
        action = ctx.client.get_action(approval.action_id)
        a.observed = {"status": action["status"], "decisions": decision_lines(action), "approved_by": action.get("approved_by")}
        a.passed = action["status"] == "pending_approval" and not decision_lines(action) and not action.get("approved_by")
    with ctx.check("press_was_received_and_refused", {"http": list(statuses)}, "backend_reconcile", fatal=False) as a:
        a.observed = {"http": sent.get("http"), "code": sent.get("code")}
        a.passed = sent.get("http") in statuses and (sent.get("code") in (None, "REVIEW_REQUIRED"))


def press(ctx: CaseContext, channel: str, approval: Approval, message: Message, decision: str) -> dict[str, Any]:
    """One real answer, from the notification for push and the usual way everywhere else."""
    if channel == "push":
        answer = press_notification(ctx, approval, decision)
        body = answer.get("json") or {}
        return {"submitted": True, "ambiguous": False, "http_status": answer.get("status"), "http": answer.get("status"),
                "code": body.get("code"), "shown": body.get("error")}
    result = person_answers(ctx, channel, approval, message, decision)
    return {**result, "http": http_status_of(channel, result)}


#: What DashClaw answers a genuine press that it does not take. Slack, Teams, Telegram, Discord, Twilio and PagerDuty must be
#: told "received", so the refusal is in the words. A link and a notification are DashClaw's own and get a real 403.
REFUSED_WITH = {"email": (403,), "push": (403,)}


def check_told_to_open_dashclaw(ctx: CaseContext, channel: str, approval: Approval, result: dict[str, Any]) -> None:
    silent = channel in CLOSES_WITHOUT_WORDS
    wanted = "the incident stays open (PagerDuty cannot show why)" if silent else "the person who pressed is told to open DashClaw"
    with ctx.check("told_to_open_dashclaw", wanted, "mobile_render", fatal=False) as a:
        if silent:
            states = [m.get("state") for m in ctx.hub.request_messages(channel, approval.action_id)]
            a.observed = {"incident": states}
            a.passed = states == ["pending"]
            return
        if channel == "push":
            # Nothing is written on a notification that was tapped. The service worker opens the request in DashClaw instead.
            a.observed = str(result.get("shown"))
        else:
            a.observed = what_the_person_sees(ctx, channel, approval, result)
        a.passed = bool(OPEN_DASHCLAW.search(a.observed))


def finish_in_dashboard(ctx: CaseContext, channel: str, approval: Approval, worker: Any) -> None:
    """The request is still a person's to answer, in DashClaw. The message on the channel then settles in fixed words too."""
    ctx.go(sm.BACKEND_RECONCILED)
    deny_in_dashboard(ctx, approval)
    check_decided_by_dashboard(ctx, approval, "answered_in_dashclaw", {"http": "none, the dashboard answered"})
    check_continuation(ctx, approval, worker, runs=False)


# ── The cases ────────────────────────────────────────────────────────────────

def high_risk(ctx: CaseContext, channel: str) -> None:
    go_strict(ctx, channel)
    approval = ctx.create_high_risk(f"high risk under the strict default on {NAMES[channel]}")
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    check_nothing_answers(ctx, channel, approval)
    check_fixed_words(ctx, channel, approval)
    ctx.shoot(f"{channel}-strict-high-risk", f"{NAMES[channel]}: a high risk request under the strict default", "hub", approval.action_id)
    ctx.go(sm.PHONE_SURFACE_READY)
    ctx.go(sm.CARD_CONFIRMED)
    ctx.go(sm.DECISION_SUBMITTED, "there is nothing to press" if channel != "push" else "a press the notification does not offer")
    if channel == "push":
        # The one channel whose answer needs no code from the message: the same request, sent anyway by the signed in admin.
        open_queue(ctx)
        check_still_waiting(ctx, approval, press(ctx, channel, approval, Message("", "", None, None), "allow"), (403,))
    finish_in_dashboard(ctx, channel, approval, worker)
    if channel != "email":  # a mail that was sent cannot change
        with ctx.check("message_settled", "the message settles once DashClaw has the answer", "channel_delivery", fatal=False) as a:
            if channel == "sms":
                a.observed = follow_up_texts(ctx, approval, ("Denied",))
                a.passed = all(a.observed.values())
            else:
                seen = ctx.hub.wait_state(channel, approval.action_id, "cleared", 8)
                a.observed = {"states": [m.get("state") for m in seen], "says": [m.get("resolvedText") for m in seen]}
                a.passed = bool(seen) and all(m.get("state") == "cleared" for m in seen)
        check_fixed_words(ctx, channel, approval, "settled_without_agent_text")
    ctx.go(sm.CONTINUATION_VERIFIED)


def eligible(ctx: CaseContext, channel: str, decision: str) -> None:
    """The bounded request, answered on the channel by its approver, who is linked to an admin that did not create it."""
    go_strict(ctx, channel)
    bystander = ctx.create_review(f"a second bounded request next to the one on {NAMES[channel]}")
    approval = ctx.create_review(f"bounded request, {decision} on {NAMES[channel]}")
    unrelated = UnrelatedPending(ctx, [approval], signed_by(channel, linked=True)["actor_prefix"])
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    with ctx.check("created_by_someone_else", f"a principal that is not {LOCAL_ADMIN_ID}", "fixture") as a:
        a.observed = approval.raw.get("created_by")
        a.passed = str(a.observed).startswith("key_")
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    message = read_message(ctx, channel, approval, REVIEW_WORDS)
    check_fixed_words(ctx, channel, approval)
    if channel in COPIES:
        check_unlinked_copy(ctx, channel, approval)
    tag = f"{channel}-strict-{decision}"
    ctx.shoot(f"{tag}-waiting", f"{NAMES[channel]}: a bounded request that may be answered here", "hub", approval.action_id)
    if channel == "email":
        open_link_page(ctx, approval, str(message.href), REVIEW_WORDS)
    if channel == "push":
        open_queue(ctx)
    ctx.go(sm.PHONE_SURFACE_READY)
    ctx.go(sm.CARD_CONFIRMED)

    result = submit(ctx, lambda: press(ctx, channel, approval, message, decision))
    check_submitted(ctx, {**result, "http_status": result.get("http")})
    note = DENY_NOTE if decision == "deny" and channel == "email" else None
    check_decision(ctx, approval, decision, **signed_by(channel, linked=True), note=note)
    ctx.go(sm.BACKEND_RECONCILED)
    word = "Approved" if decision == "allow" else "Denied"
    check_person_told(ctx, channel, approval, result, "person_told_the_result", word)
    ctx.shoot(f"{tag}-answered", f"{NAMES[channel]}: the bounded request after the answer ({word.lower()})",
              "link" if channel == "email" else "hub", None if channel == "email" else approval.action_id)
    check_cleared_elsewhere(ctx, approval, channel, (word,))
    check_fixed_words(ctx, channel, approval, "settled_without_agent_text")
    check_continuation(ctx, approval, worker, runs=decision == "allow")
    unrelated.check()
    check_bystander(ctx, bystander)
    ctx.go(sm.CONTINUATION_VERIFIED)


def check_unlinked_copy(ctx: CaseContext, channel: str, approval: Approval) -> None:
    """The second approver is on the channel's list and linked to nobody. Their own copy of the same request offers no answer."""
    with ctx.check("unlinked_approver_cannot_answer", "one copy can be answered, the other only opens DashClaw", "mobile_render", fatal=False) as a:
        ctx.hub.wait_messages(channel, approval.action_id, COPIES[channel])
        shown = ctx.driver.channel_messages(channel, approval.action_id, None, 4000).get("messages") or []
        can = [bool(m.get("buttons")) or any("link=" in link["href"] for link in m.get("links") or []) or bool(
            channel in TYPED and TYPED[channel]["code"].search(text_of(m))) for m in shown]
        a.observed = {"copies": len(shown), "can_be_answered": sum(can)}
        a.passed = len(shown) == COPIES[channel] and sum(can) == 1


def switched_off(ctx: CaseContext, channel: str) -> None:
    """Sent in full with working buttons, and pressed for real after the admin turned the switch off."""
    with ctx.check("channel_was_open", "the switch is on when the request is sent", "fixture") as a:
        ctx.run.set_policy(every_channel_open())
        a.observed, a.passed = "on", True
    approval = ctx.create(f"sent before the switch went off on {NAMES[channel]}")
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    message = read_message(ctx, channel, approval)
    if channel == "email":
        open_link_page(ctx, approval, str(message.href))
    if channel == "push":
        open_queue(ctx)
    ctx.go(sm.PHONE_SURFACE_READY)
    with ctx.check("admin_turned_it_off", f"{switch_key(channel)} is 'false'", "fixture") as a:
        now = ctx.run.set_policy({**every_channel_open(), switch_key(channel): "false"})
        a.observed = now.get(switch_key(channel))
        a.passed = a.observed == "false"
    ctx.go(sm.CARD_CONFIRMED)
    result = submit(ctx, lambda: press(ctx, channel, approval, message, "allow"))
    check_still_waiting(ctx, approval, result, REFUSED_WITH.get(channel, (200,)))
    check_told_to_open_dashclaw(ctx, channel, approval, result)
    ctx.shoot(f"{channel}-strict-switched-off", f"{NAMES[channel]}: a press after the switch was turned off", "link" if channel == "email" else "hub",
              None if channel == "email" else approval.action_id)
    if channel in ("email", "sms"):
        check_link_page_refuses(ctx, approval, message)
    if channel in TYPED:
        check_works_again(ctx, channel, approval, message)
        ctx.go(sm.BACKEND_RECONCILED)
        check_continuation(ctx, approval, worker, runs=False)
    else:
        if channel == "email":
            check_link_stays_spent(ctx, approval, message)
        finish_in_dashboard(ctx, channel, approval, worker)
    ctx.go(sm.CONTINUATION_VERIFIED)


def check_works_again(ctx: CaseContext, channel: str, approval: Approval, message: Message) -> None:
    """The refusal did not use the code up. With the switch back on it answers, so it was the switch that refused."""
    ctx.run.set_policy(every_channel_open())
    ctx.hub.act(channel=channel, messageId=message.id, actionId=approval.action_id, text=TYPED[channel]["deny"].format(code=message.code))
    check_decision(ctx, approval, "deny", **signed_by(channel), name="same_answer_counts_when_on_again")


def check_link_stays_spent(ctx: CaseContext, approval: Approval, message: Message) -> None:
    """The refused answer spent the mailed link. With the switch back on, the same request sent again, or a new one with it, still decides nothing."""
    ctx.run.set_policy(every_channel_open())
    with ctx.check("refused_link_stays_spent", {"http": "refused, twice", "status": "pending_approval"}, "backend_reconcile", fatal=False) as a:
        again = [ctx.hub.act(channel="email", messageId=message.id, actionId=approval.action_id, **how).body
                 for how in ({"decision": "allow"}, {"decision": "deny"})]
        time.sleep(0.8)  # long enough for a decision that slipped through to land
        action = ctx.client.get_action(approval.action_id)
        a.observed = {"http": [((body or {}).get("result") or {}).get("status") for body in again], "status": action["status"], "decisions": decision_lines(action)}
        a.passed = (action["status"] == "pending_approval" and not decision_lines(action)
                    and all(isinstance(status, int) and 400 <= status < 500 for status in a.observed["http"]))


def check_link_page_refuses(ctx: CaseContext, approval: Approval, message: Message) -> None:
    """The signed link in the message, opened again: the page sends the person to DashClaw and offers no answer."""
    with ctx.check("link_page_says_review", {"view": "review", "deciding_controls": 0}, "mobile_render", fatal=False) as a:
        view = ctx.driver.open_link(str(message.href))
        names = [str(c.get("name")) for c in view.get("controls") or []]
        a.observed = {"view": view.get("view"), "title": view.get("title"), "controls": names, "status": ctx.client.get_action(approval.action_id)["status"]}
        a.passed = (view.get("view") == "review" and not [n for n in names if re.search(r"allow|approve\b|deny|confirm", n, re.I)]
                    and a.observed["status"] == "pending_approval")


def not_an_admin(ctx: CaseContext, channel: str) -> None:
    """Two requests. One was sent while the approver was an admin and is pressed after they stopped being one. The other was sent after."""
    if channel == "push":
        return push_from_a_member(ctx)
    pressable = channel not in SERVER_LINKED
    if pressable:
        go_strict(ctx, channel)
        first = ctx.create_review(f"sent while the {NAMES[channel]} approver was an admin")
    else:
        go_strict(ctx, channel, NOT_AN_ADMIN_ID)
        first = ctx.create_review(f"the {NAMES[channel]} approver is no admin")
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, first)
    worker = ctx.hold(first)
    ctx.go(sm.PENDING_CONFIRMED)
    message = read_message(ctx, channel, first, REVIEW_WORDS) if pressable else None
    if channel == "email" and message:
        open_link_page(ctx, first, str(message.href), REVIEW_WORDS)
    ctx.go(sm.PHONE_SURFACE_READY)
    if message:
        with ctx.check("approver_is_no_admin_now", {LINKS_KEY: NOT_AN_ADMIN_ID}, "fixture") as a:
            now = ctx.run.set_policy(every_channel_strict(links_for(ctx, channel, NOT_AN_ADMIN_ID)))
            a.observed = {LINKS_KEY: sorted(json.loads(now.get(LINKS_KEY) or "{}").values())}
            a.passed = a.observed[LINKS_KEY] == [NOT_AN_ADMIN_ID]
    ctx.go(sm.CARD_CONFIRMED)
    if message:
        result = submit(ctx, lambda: press(ctx, channel, first, message, "allow"))
        check_still_waiting(ctx, first, result, REFUSED_WITH.get(channel, (200,)))
        check_told_to_open_dashclaw(ctx, channel, first, result)
        second = ctx.create_review(f"sent after the {NAMES[channel]} approver stopped being an admin")
        check_pending(ctx, second, "second_fixture_pending")
    else:
        ctx.go(sm.DECISION_SUBMITTED, "there is nothing to press")
        second = first
    check_nothing_answers(ctx, channel, second)
    check_fixed_words(ctx, channel, second)
    ctx.shoot(f"{channel}-strict-not-an-admin", f"{NAMES[channel]}: the approver is linked to an account that is not an admin", "hub", second.action_id)
    finish_in_dashboard(ctx, channel, first, worker)
    ctx.go(sm.CONTINUATION_VERIFIED)


def push_from_a_member(ctx: CaseContext) -> None:
    """A notification is answered by the signed in person, so there is no link to point elsewhere.

    The local stack can only sign in as its admin. The nearest real thing is
    the agent's own key, whose role is member: the same request from a
    principal without the admin role.
    """
    go_strict(ctx, "push")
    approval = ctx.create_review("answered from the notification route by a member")
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    read_message(ctx, "push", approval, REVIEW_WORDS)
    ctx.go(sm.PHONE_SURFACE_READY)
    ctx.go(sm.CARD_CONFIRMED)
    ctx.go(sm.DECISION_SUBMITTED, "a member's answer")
    answer = http_json("POST", f"{ctx.run.target.base_url}/api/approvals/{approval.action_id}",
                       headers={"x-api-key": str(ctx.run.fixtures.agent_key)}, payload={"decision": "allow", "via": "push"})
    check_still_waiting(ctx, approval, {"http": answer.status}, (403,))
    finish_in_dashboard(ctx, "push", approval, worker)
    ctx.go(sm.CONTINUATION_VERIFIED)


# ── The plan ─────────────────────────────────────────────────────────────────

def strict_cases(channel: str, server_link_works: bool = True) -> dict[str, Callable[[CaseContext, str], None]]:
    """`server_link_works` is false on a stack started with --server-approver naming an account that is not an admin."""
    linked_by_server = channel in SERVER_LINKED
    if linked_by_server and not server_link_works:
        return {"not_an_admin": not_an_admin}
    cases: dict[str, Callable[[CaseContext, str], None]] = {
        "high_risk": high_risk,
        "eligible_allow": lambda ctx, ch: eligible(ctx, ch, "allow"),
        "eligible_deny": lambda ctx, ch: eligible(ctx, ch, "deny"),
        "switched_off": switched_off,
    }
    if not linked_by_server:
        cases["not_an_admin"] = not_an_admin
    return cases


def strict_cases_left_out(channel: str, server_link_works: bool = True) -> str | None:
    """What a run cannot show about a channel, in words, for the report."""
    if channel in SERVER_LINKED and server_link_works:
        return (f"{channel}: an approver who is not an admin, because the server names that account when it starts. "
                f"Show it with: node scripts/mobile-acceptance/stack.mjs --once --server-approver {NOT_AN_ADMIN_ID}, then "
                "node scripts/mobile-acceptance/run.mjs matrix --channels telegram,discord --cases strict --repeat 0")
    return None


__all__ = ["strict_cases", "strict_cases_left_out"]
