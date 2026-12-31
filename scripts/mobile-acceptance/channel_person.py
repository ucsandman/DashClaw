"""What a person does and sees on each channel: read the request, answer it, and be told what became of it."""
from __future__ import annotations

import re
import time
from dataclasses import dataclass
from typing import Any

from checks import CLOSES_WITHOUT_WORDS, DENIED_STATUS, decision_lines, says
from fixture import Approval
from flows_mvp import DENY_NOTE
from policy import LOCAL_ADMIN_ID, SERVER_LINKED
from runner import CaseContext

DELIVERY_TIMEOUT = 15.0
TYPED = {
    "sms": {"allow": "YES {code}", "deny": "NO {code}", "code": re.compile(r"\bYES ([A-Z0-9]{6})\b")},
    "pagerduty": {"allow": "approve {code}", "deny": "deny {code}", "code": re.compile(r"\"approve ([A-Z0-9]{6})\"")},
}
#: How many messages one request makes. The second approver of these three has a copy of their own.
COPIES = {"teams": 2, "email": 2, "sms": 2}
BUTTONS = ("slack", "teams", "telegram", "discord")
NAMES = {"slack": "Slack", "teams": "Teams", "email": "Email", "sms": "SMS", "pagerduty": "PagerDuty",
         "telegram": "Telegram", "discord": "Discord", "push": "Phone notification"}


@dataclass
class Message:
    """The request as it is shown on the phone."""
    id: str
    text: str
    href: str | None
    code: str | None


def actor_prefix(channel: str, linked: bool = False) -> str | None:
    """How the action row starts the name of the person who answered here.

    Push is answered by a signed in person. An approver who is linked to a
    DashClaw account is that account, and on Telegram and Discord the server
    always links them.
    """
    if channel == "push":
        return None
    return LOCAL_ADMIN_ID if linked or channel in SERVER_LINKED else f"{channel}:"


def signed_by(channel: str, linked: bool = False) -> dict[str, str | None]:
    """What check_decision must find: whose answer it was, and the channel it came from."""
    return {"actor_prefix": actor_prefix(channel, linked), "answered_on": channel}


def text_of(article: dict[str, Any]) -> str:
    return "\n".join(str(x) for x in [article.get("title"), *(article.get("lines") or []), article.get("footer")] if x)


def every_copy(ctx: CaseContext, channel: str, approval: Approval) -> list[dict[str, Any]]:
    """Every approver's copy, as the phone shows it. The screen follows the hub a moment later, so wait for both."""
    copies = COPIES.get(channel, 1)
    ctx.hub.wait_messages(channel, approval.action_id, copies)
    deadline = time.monotonic() + 3
    while True:
        shown = ctx.driver.channel_messages(channel, approval.action_id, None, 8000).get("messages") or []
        if len(shown) >= copies or time.monotonic() >= deadline:
            return shown
        time.sleep(0.1)


def read_message(ctx: CaseContext, channel: str, approval: Approval, words: str | None = None) -> Message:
    """The request arrived, is on screen, says what is being asked (`words`, else its marker), and can be answered."""
    words = words or approval.marker
    with ctx.check("message_delivered", f"{channel} delivered the request", "channel_delivery") as a:
        found = ctx.hub.wait_delivered(approval.action_id, [channel], DELIVERY_TIMEOUT)
        event = found.get(channel)
        a.observed = {"delivered_ms_after_pending": round(event["at"] - approval.created_at_ms)} if event else {"delivered_on": sorted(found)}
        a.passed = event is not None
    with ctx.check("message_visible", f"a waiting message carrying '{words}' that can be answered", "mobile_render") as a:
        # Two approvers can each have a copy. Always act as the first of them, so wait for both copies and not just for one.
        ctx.hub.wait_messages(channel, approval.action_id, COPIES.get(channel, 1), 8)
        deadline = time.monotonic() + 3
        while True:
            shown = ctx.driver.channel_messages(channel, approval.action_id, "pending", 8000).get("messages") or []
            waiting = sorted((m for m in shown if m.get("state") == "pending"), key=lambda m: str(m.get("from")))
            if len(waiting) >= COPIES.get(channel, 1) or time.monotonic() >= deadline:
                break
            time.sleep(0.1)
        first = waiting[0] if waiting else {}
        text = text_of(first)
        links = first.get("links") or []
        code = TYPED[channel]["code"].search(text) if channel in TYPED else None
        message = Message(str(first.get("message_id")), text, links[0]["href"] if links else None, code.group(1) if code else None)
        decisions = sorted(b["decision"] for b in first.get("buttons") or [] if b.get("decision"))
        a.observed = {"waiting": len(waiting), "from": first.get("from"), "words_shown": words in text, "buttons": decisions,
                      "reply_code": bool(message.code), "link": bool(message.href)}
        answerable = bool(message.href) if channel == "email" else bool(message.code) if channel in TYPED else decisions == ["allow", "deny"]
        a.passed = bool(waiting) and words in text and answerable
    return message


def open_link_page(ctx: CaseContext, approval: Approval, href: str, words: str | None = None) -> dict[str, Any]:
    """Follow the mailed or texted link in a phone browser that has no session.

    The page shows what the agent asked for, or with `words` only that fixed
    description and nothing the agent wrote.
    """
    with ctx.check("link_page_shows_request", "the request, one Allow control for it, nothing decided, token out of the address", "mobile_render") as a:
        view = ctx.driver.open_link(href)
        a.observed = {k: view.get(k) for k in ("view", "declared_goal", "allow_controls", "notice", "token_left_address_bar")}
        a.observed["status_after_opening"] = ctx.client.get_action(approval.action_id)["status"]
        shown = not view.get("declared_goal") and words in str(view.get("title")) if words else view.get("declared_goal") == approval.goal
        a.observed["title"] = view.get("title")
        a.passed = (view.get("view") == "pending" and shown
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


def press_notification(ctx: CaseContext, approval: Approval, decision: str) -> dict[str, Any]:
    """What public/sw.js sends when a button on the notification is tapped, from the signed in browser."""
    return ctx.driver.page_fetch(f"/api/approvals/{approval.action_id}", "POST",
                                 {"decision": decision, "via": "push", "reasoning": "Answered from the phone notification"})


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
    # A text is answered in the reply itself. Whether the older texts on the phone settle is checked by itself.
    ctx.hub.wait_state(channel, approval.action_id, "cleared", 2 if channel == "sms" else 8)
    seen = ctx.driver.channel_messages(channel, approval.action_id, "cleared", 4000).get("messages") or []
    texts = [str(m.get("resolved_text") or "") for m in seen if m.get("state") != "pending"]
    return " ".join([str(result.get("reply") or ""), *texts]).strip()


def check_person_told(ctx: CaseContext, channel: str, approval: Approval, result: dict[str, Any], name: str, word: str) -> None:
    """The person who answered is shown what became of it, in words where the provider can show words."""
    silent = channel in CLOSES_WITHOUT_WORDS
    expected = "the incident closes (PagerDuty cannot show why)" if silent else f"the person who answered reads '{word}'"
    with ctx.check(name, expected, "mobile_render", fatal=False) as a:
        a.observed = what_the_person_sees(ctx, channel, approval, result)
        a.passed = (bool(ctx.hub.wait_state(channel, approval.action_id, "cleared", 1)) and all(
            m.get("state") == "cleared" for m in ctx.hub.request_messages(channel, approval.action_id))) if silent else says(a.observed, (word,))


# ── The dashboard, next to the phone ─────────────────────────────────────────

def deny_in_dashboard(ctx: CaseContext, approval: Approval) -> None:
    with ctx.check("dashboard_denied", {"http": 200}, "backend_reconcile") as a:
        a.observed = {"http": ctx.client.decide(approval.action_id, "deny", "Answered in the dashboard").status}
        a.passed = a.observed["http"] == 200


def check_decided_by_dashboard(ctx: CaseContext, approval: Approval, name: str, late: dict[str, Any]) -> None:
    with ctx.check(name, {"status": DENIED_STATUS, "decisions": [("DENY", "operator")]}, "backend_reconcile", fatal=False) as a:
        action = ctx.client.get_action(approval.action_id)
        a.observed = {"late_tap": late, "status": action["status"], "decisions": decision_lines(action), "approved_by": action.get("approved_by")}
        a.passed = action["status"] == DENIED_STATUS and decision_lines(action) == [("DENY", "operator")] and not action.get("approved_by")
