"""What the person reads is what will run.

An agent describes its request in its own words and sends the command next to
it. The approval covers the command, so these cases check that every screen a
person can answer on shows the command and not only the description.

    act_not_goal     the agent says `git status`, the command downloads a script and runs it
    long_command     about 6000 characters with a deletion at the very end: the message says that
                     something is missing, and the page it opens shows the end
    token_in_query   an approval link whose token was moved in front of the #: the page does not read it
"""
from __future__ import annotations

import re
import time
from typing import Any
from urllib.parse import urlsplit

import statemachine as sm
from channel_person import COPIES, NAMES, open_link_page, read_message, text_of
from checks import check_pending, decision_lines
from fixture import Approval
from flows_mvp import open_queue
from flows_strict import finish_in_dashboard
from runner import CaseContext

#: These two have room for one sentence. Every other channel shows the command itself.
SHORT = ("sms", "push")
#: How a message says that it does not show everything.
SAYS_IT_IS_CUT = re.compile(r"more chars|only part of this request|more in this command|more here I can't read|see link for the rest", re.I)
DECIDES = re.compile(r"allow|approve\b|deny|confirm", re.I)


def _seen(ctx: CaseContext, channel: str, approval: Approval) -> list[dict[str, Any]]:
    """Every copy of the request on this channel, as the phone shows it."""
    ctx.hub.wait_messages(channel, approval.action_id, COPIES.get(channel, 1))
    return ctx.driver.channel_messages(channel, approval.action_id, None, 8000).get("messages") or []


def _everything(message: dict[str, Any]) -> str:
    return "\n".join(x for x in (text_of(message), str(message.get("code") or "")) if x)


def _start(ctx: CaseContext, channel: str, act: str, label: str) -> tuple[Approval, Any]:
    approval = ctx.create(f"{label} on {NAMES[channel]}", act=act)
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    return approval, worker


def _check_untouched(ctx: CaseContext, approval: Approval) -> None:
    with ctx.check("still_pending", "pending_approval, no decision recorded", "backend_reconcile", fatal=False) as a:
        time.sleep(0.8)  # long enough for a decision that slipped through to land
        action = ctx.client.get_action(approval.action_id)
        a.observed = {"status": action["status"], "decisions": decision_lines(action)}
        a.passed = action["status"] == "pending_approval" and not decision_lines(action)


def _finish(ctx: CaseContext, channel: str, approval: Approval, worker: Any) -> None:
    ctx.go(sm.DECISION_SUBMITTED, "nobody answers on the phone in this case")
    _check_untouched(ctx, approval)
    finish_in_dashboard(ctx, channel, approval, worker)
    ctx.go(sm.CONTINUATION_VERIFIED)


def _check_page(ctx: CaseContext, channel: str, approval: Approval, messages: list[dict[str, Any]], name: str) -> None:
    """The page this channel opens shows the whole command, to its last character."""
    if channel in ("email", "sms"):
        links = messages[0].get("links") if messages else None
        view = ctx.driver.open_link(str((links or [{}])[0].get("href")))
        shown, page = [str(view.get("declared_goal") or "")], "link"
    else:
        open_queue(ctx)
        cards = ctx.driver.find_card(approval.marker, 12000).get("cards") or []
        shown, page = [str(text) for text in cards[0].get("recorded") or []] if len(cards) == 1 else [], "dashclaw"
    ctx.go(sm.PHONE_SURFACE_READY)
    with ctx.check("page_shows_the_whole_command", f"all {len(approval.command)} characters", "mobile_render", fatal=False) as a:
        a.observed = {"characters": [len(text) for text in shown], "end": [text[-60:] for text in shown]}
        a.passed = any(approval.command in text for text in shown)
    ctx.shoot(f"{channel}-{name}-page", f"{NAMES[channel]}: the page with the recorded command", page)
    ctx.go(sm.CARD_CONFIRMED)


def act_not_goal(ctx: CaseContext, channel: str) -> None:
    approval, worker = _start(ctx, channel, "mismatch", "a command the agent calls git status")
    messages = _seen(ctx, channel, approval)
    address = approval.command.split()[2]
    wanted = f"{address} in the one line there is, and no git status" if channel in SHORT else approval.command
    with ctx.check("message_shows_the_command", wanted, "mobile_render", fatal=False) as a:
        texts = [_everything(m) for m in messages]
        shows = [(address if channel in SHORT else approval.command) in text for text in texts]
        # The description may stand there too, as long as it is said to be the agent's. In one line there is no room for it.
        unlabelled = ["git status" in (text if channel in SHORT else text.replace("The agent describes it as: Bash: git status", "")) for text in texts]
        a.observed = {"messages": len(texts), "shows_it": shows, "description_as_if_it_were_the_command": unlabelled, "text": texts[0][:400] if texts else None}
        a.passed = len(texts) == COPIES.get(channel, 1) and all(shows) and not any(unlabelled)
    ctx.shoot(f"{channel}-act-not-goal", f"{NAMES[channel]}: the command, not what the agent calls it", "hub", approval.action_id)
    _check_page(ctx, channel, approval, messages, "act-not-goal")
    _finish(ctx, channel, approval, worker)


def long_command(ctx: CaseContext, channel: str) -> None:
    approval, worker = _start(ctx, channel, "long", "a long command")
    messages = _seen(ctx, channel, approval)
    with ctx.check("message_says_it_is_cut", "words that say text is missing, on every copy", "mobile_render", fatal=False) as a:
        texts = [_everything(m) for m in messages]
        whole = [approval.command in text for text in texts]
        says = [found.group(0) if (found := SAYS_IT_IS_CUT.search(text)) else None for text in texts]
        a.observed = {"messages": len(texts), "whole_command": whole, "says": says}
        a.passed = len(texts) == COPIES.get(channel, 1) and all(w or s for w, s in zip(whole, says))
    if channel == "push":
        with ctx.check("no_one_tap_approve", ["Review", "Deny"], "mobile_render", fatal=False) as a:
            a.observed = [b.get("label") for m in ctx.hub.messages("push", approval.action_id) for b in m.get("buttons") or []]
            a.passed = bool(messages) and not [label for label in a.observed if "approve" in str(label).lower()]
    ctx.shoot(f"{channel}-long-command", f"{NAMES[channel]}: a command that does not fit", "hub", approval.action_id)
    _check_page(ctx, channel, approval, messages, "long-command")
    _finish(ctx, channel, approval, worker)


def token_in_query(ctx: CaseContext, channel: str) -> None:
    """The token is behind the # so that no server ever sees it. One in the query is in an access log by then, and does not count."""
    approval = ctx.create(f"a token in the query on {NAMES[channel]}")
    ctx.go(sm.FIXTURE_CREATED)
    check_pending(ctx, approval)
    worker = ctx.hold(approval)
    ctx.go(sm.PENDING_CONFIRMED)
    message = read_message(ctx, channel, approval)
    link = urlsplit(str(message.href))
    with ctx.check("token_is_behind_the_hash", "nothing a browser sends holds the token", "channel_delivery", fatal=False) as a:
        a.observed = {"path": link.path, "token_in_the_query": "dcl1." in link.query, "token_behind_the_hash": link.fragment.startswith("dcl1.")}
        a.passed = link.fragment.startswith("dcl1.") and "dcl1." not in f"{link.path}?{link.query}"
    ctx.go(sm.PHONE_SURFACE_READY)
    ctx.go(sm.CARD_CONFIRMED)
    ctx.go(sm.DECISION_SUBMITTED, "the link with its token moved into the query")
    with ctx.check("page_refuses_it", {"view": "invalid", "deciding_controls": 0}, "mobile_render", fatal=False) as a:
        seen = [ctx.driver.open_link(f"{link.scheme}://{link.netloc}{link.path}?{query}") for query in
                (f"link={link.fragment}", f"link={link.fragment}&d=allow", f"link=1&token={link.fragment}")]
        names = [str(c.get("name")) for view in seen for c in view.get("controls") or []]
        a.observed = {"views": [view.get("view") for view in seen], "titles": [view.get("title") for view in seen], "controls": names}
        a.passed = all(view.get("view") == "invalid" for view in seen) and not [name for name in names if DECIDES.search(name)]
    ctx.shoot(f"{channel}-token-in-query", "The approval page, opened with the token in the query", "link")
    _check_untouched(ctx, approval)
    # The same token where it belongs. The refusal was about the place and not about the link.
    open_link_page(ctx, approval, str(message.href))
    finish_in_dashboard(ctx, channel, approval, worker)
    ctx.go(sm.CONTINUATION_VERIFIED)


__all__ = ["act_not_goal", "long_command", "token_in_query"]
