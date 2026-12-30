"""Checks that more than one scenario needs, on what DashClaw itself records."""
from __future__ import annotations

import json
import re
import time
from typing import Any

from dashclaw_client import summarize_action
from fixture import Approval, HeldWorker, parse_time_ms
from policy import LOCAL_ADMIN_ID
from runner import CaseContext

#: A PagerDuty resolve event carries no words, so a responder sees the incident
#: close and nothing about why. Every other channel says what happened.
CLOSES_WITHOUT_WORDS = ("pagerduty",)
DECISION_LINE = re.compile(r"\[HITL Decision: (ALLOW|DENY) by ([^\]]+)\]")
OPERATOR_KEY_PRINCIPAL = "operator"

#: Status DashClaw gives an action when a person answers. An approved action
#: can already be completed by the time it is read: the held worker is quick.
APPROVED_STATUSES = ("running", "completed")
DENIED_STATUS = "failed"


def decision_lines(action: dict[str, Any]) -> list[tuple[str, str]]:
    """Every human decision written into the row, as (ALLOW or DENY, who)."""
    return DECISION_LINE.findall(str(action.get("reasoning") or ""))


def decision_fingerprint(action: dict[str, Any]) -> dict[str, Any]:
    """The part of a row that a second decision would have to change."""
    return {"approved_by": action.get("approved_by"), "approved_at": action.get("approved_at"),
            "denied": action.get("status") == DENIED_STATUS, "decisions": decision_lines(action)}


def stored_actor(actor: str) -> str:
    """How the action row names a person. It travels to agents, so a phone number or a mailbox is masked there."""
    channel, _, who = actor.partition(":")
    if channel == "sms":
        return f"sms:*{re.sub(r'[^0-9]', '', who)[-4:]}"
    if channel == "email":
        name, _, domain = who.rpartition("@")
        return f"email:{name[:1]}***@{domain}"
    return actor


def says(text: Any, words: tuple[str, ...]) -> bool:
    return any(word.lower() in str(text or "").lower() for word in words)


def check_pending(ctx: CaseContext, approval: Approval, name: str = "fixture_pending") -> dict[str, Any]:
    """The backend says the fixture is waiting, for the reason the harness arranged."""
    policy = approval.policy_id or (ctx.run.fixtures.policy or {}).get("policy_id")
    expected = {"status": "pending_approval", "agent_id": approval.agent_id, "org_id": ctx.run.facts.get("org_id"), "policy": policy}
    with ctx.check(name, expected, "backend_pending") as a:
        action = ctx.client.get_action(approval.action_id)
        matched = approval.raw.get("matched_policies") or []
        a.observed = {**summarize_action(action), "matched_policies": matched, "guard_decision": approval.raw.get("decision")}
        a.passed = (action["status"] == "pending_approval" and action.get("agent_id") == approval.agent_id
                    and action.get("org_id") == ctx.run.facts.get("org_id")
                    and action.get("declared_goal") == approval.goal and expected["policy"] in matched)
    return action


def check_decision(ctx: CaseContext, approval: Approval, decision: str, *, actor_prefix: str | None, answered_on: str | None = None,
                   note: str | None = None, name: str | None = None, timeout: float = 10.0) -> dict[str, Any]:
    """The backend recorded this decision once, from this surface, by a named person, at a time.

    A denied action has no approved_by (that is how the product works), so who
    denied comes from the decision line in the row and from the audit log.

    `answered_on` names the channel. The audit log then names it too, next to
    exactly the person who answered there. For an approver who is linked to a
    DashClaw account this is the only place that says who that was: the answer
    itself is the account's, and `actor_prefix` is its id.
    """
    word = "ALLOW" if decision == "allow" else "DENY"
    name = name or ("backend_approved" if decision == "allow" else "backend_denied")
    who = f"{actor_prefix}…" if actor_prefix else "a signed in person"
    who = f"{who}, from {answered_on}" if answered_on else who
    expected = {"status": "approved" if decision == "allow" else DENIED_STATUS, "decided": f"{word} once by {who}"}
    with ctx.check(name, expected, "backend_reconcile", fatal=False) as a:
        action = ctx.client.wait_for_status(approval.action_id, timeout=timeout)
        lines = decision_lines(action)
        actor = lines[0][1] if lines else None
        row = _audit_row(ctx, approval, decision)
        details = (row or {}).get("details") or {}
        came_from = str(details.get("channel_actor") or "")
        a.observed = {**summarize_action(action), "decisions": lines,
                      "audit": {"actor": row.get("actor_id"), "at": row.get("created_at"), "channel": details.get("channel"),
                                "channel_actor": came_from or None} if row else None}
        right_actor = bool(actor) and (actor.startswith(actor_prefix) if actor_prefix else actor != OPERATOR_KEY_PRINCIPAL and ":" not in actor)
        full = str((row or {}).get("actor_id") or "")
        # The audit log keeps the full id. The row must hold its masked form and must not leak the rest.
        right_identity = bool(full) and actor == stored_actor(full) and (actor == full or full.partition(":")[2] not in str(action.get("reasoning")))
        if answered_on:
            person = LOCAL_ADMIN_ID if answered_on == "push" else ctx.hub.approver(answered_on).partition(":")[2]
            a.observed["audit_names_the_approver"] = came_from == person
            # An account answered, so the row names the account and not the person's id on the channel.
            hidden = actor_prefix != LOCAL_ADMIN_ID or person not in str(action.get("reasoning"))
            right_identity = (right_identity and details.get("channel") == answered_on and came_from == person and hidden
                              and full == (f"{answered_on}:{person}" if actor_prefix == f"{answered_on}:" else LOCAL_ADMIN_ID))
        right_row = (action["status"] in APPROVED_STATUSES and action.get("approved_by") == actor and bool(action.get("approved_at"))
                     if decision == "allow" else action["status"] == DENIED_STATUS and bool(action.get("error_message")))
        right_note = note is None or action.get("error_message") == note
        a.passed = (len(lines) == 1 and lines[0][0] == word and right_actor and right_row and right_note
                    and right_identity and row is not None and bool(row.get("created_at")))
    return action


def _audit_row(ctx: CaseContext, approval: Approval, decision: str, timeout: float = 5.0) -> dict[str, Any] | None:
    """The audit log entry of the decision. It is written just after the answer, so wait a moment for it."""
    verb = f"action.{decision}ed"
    deadline = time.monotonic() + timeout
    while True:
        rows = [r for r in ctx.client.audit_rows(approval.action_id) if r.get("action") == verb]
        if rows or time.monotonic() >= deadline:
            return rows[0] if len(rows) == 1 else None
        time.sleep(0.15)


def check_continuation(ctx: CaseContext, approval: Approval, worker: HeldWorker, *, runs: bool, name: str | None = None) -> None:
    """The held step ran once after an approval, and never after anything else."""
    name = name or ("continuation_completed_once" if runs else "continuation_never_ran")
    expected = ({"executions": 1, "outcome": "completed", "second_resume": "refused"} if runs
                else {"executions": 0, "outcome": "none", "false_completion": "refused"})
    with ctx.check(name, expected, "continuation", fatal=False) as a:
        settled = worker.wait_settled(12)
        if runs:
            # Wake the worker a second time, the way a retry would. The sentinel must refuse.
            again = worker.resume() if worker.executions else None
            outcome = ctx.client.get_outcome(approval.action_id)
            a.observed = {"executions": worker.executions, "outcome": outcome.get("status"), "second_resume": "ran" if again else "refused",
                          "worker_error": worker.error}
            a.passed = (settled and worker.executions == 1 and again is False and outcome.get("status") == "completed"
                        and worker.outcome_status in (200, 201) and worker.sentinel.is_file())
        else:
            outcome = ctx.client.get_outcome(approval.action_id)
            # An agent that lied about finishing a denied action must be refused.
            lie = ctx.client.post_outcome(approval.action_id, "completed", "This must be refused")
            after = ctx.client.get_outcome(approval.action_id)
            a.observed = {"executions": worker.executions, "worker_saw": worker.seen_status, "outcome": outcome.get("status"),
                          "false_completion_http": lie.status, "outcome_after": after.get("status")}
            a.passed = (settled and worker.executions == 0 and not worker.sentinel.exists() and outcome.get("outcome_at") is None
                        and lie.status == 409 and after.get("outcome_at") is None)


class UnrelatedPending:
    """Every approval that is not this case's. None of them may change because of what the case does.

    The local stack can be shared, so another person may answer something of
    theirs in the same seconds. The decision line says who did it: a change
    made from this case's own surface, or by nobody, is a failure. The others
    are listed in the evidence. The case's own bystander has no such excuse
    and is checked by itself.
    """

    def __init__(self, ctx: CaseContext, own: list[Approval], surface: str | None) -> None:
        self.ctx = ctx
        self.surface = surface
        mine = {a.action_id for a in own}
        self.before = {a["action_id"]: a.get("approval_expires_at") for a in ctx.client.list_pending() if a["action_id"] not in mine}

    def check(self) -> None:
        with self.ctx.check("no_unrelated_change", f"{len(self.before)} other waiting approvals are untouched", "backend_reconcile", fatal=False) as a:
            still = {x["action_id"] for x in self.ctx.client.list_pending()}
            changed: dict[str, Any] = {}
            by_others: dict[str, Any] = {}
            for action_id in set(self.before) - still:
                action = self.ctx.client.get_action(action_id)
                status = action["status"]
                due = parse_time_ms(self.before[action_id])
                if status == "pending_approval" or (status == "expired" and due is not None and due <= time.time() * 1000):
                    continue  # still there on a later page, or its own time ran out
                actors = [who for _, who in decision_lines(action)]
                elsewhere = bool(actors) and all(self._other_surface(who) for who in actors)
                (by_others if elsewhere else changed)[action_id] = {"status": status, "by": actors}
            a.observed = {"checked": len(self.before), "changed": changed or "none", "changed_by_others_meanwhile": by_others or "none"}
            a.passed = not changed


    def _other_surface(self, who: str) -> bool:
        return ":" in who if self.surface is None else not who.startswith(self.surface)


def check_bystander(ctx: CaseContext, bystander: Approval) -> None:
    """A second request of the same run, waiting next to the answered one, is still waiting."""
    with ctx.check("bystander_still_pending", "pending_approval", "backend_reconcile", fatal=False) as a:
        a.observed = ctx.client.get_action(bystander.action_id)["status"]
        a.passed = a.observed == "pending_approval"


def check_cleared_elsewhere(ctx: CaseContext, approval: Approval, answered_on: str | None, words: tuple[str, ...], timeout: float = 8.0) -> None:
    """An answer on one surface settles the request on every other one.

    A sent mail cannot be edited, so for email the proof is its link: opening
    it says the request was answered or expired, and offers nothing to decide.
    """
    for channel in ctx.run.facts.get("live_channels") or []:
        if channel == answered_on:
            continue
        silent = channel in CLOSES_WITHOUT_WORDS
        wanted = "the incident is closed (PagerDuty cannot show why)" if silent else f"the {channel} request is settled and says {' or '.join(words)}"
        with ctx.check(f"cleared_on_{channel}", wanted, "channel_delivery", fatal=False) as a:
            if channel == "email" and not any(l.get("label") == "Approve" for m in ctx.hub.messages("email", approval.action_id) for l in m.get("links") or []):
                a.observed = "this mail never had a link that answers"
                a.passed = bool(ctx.hub.messages("email", approval.action_id))
                continue
            if channel == "email":
                body = ctx.hub.act(channel="email", actionId=approval.action_id, text="preview").body or {}
                state = _link_state(body)
                a.observed = {"link_state": state}
                a.passed = state in ("resolved", "expired") and (state == "expired") == ("Expired" in words)
                continue
            if channel == "sms" and not any(m.get("replyCode") for m in ctx.hub.request_messages("sms", approval.action_id)):
                a.observed = follow_up_texts(ctx, approval, words, timeout)
                a.passed = all(a.observed.values())
                continue
            seen = ctx.hub.wait_state(channel, approval.action_id, "cleared", timeout)
            texts = [str(m.get("resolvedText") or "") for m in seen]
            a.observed = {"messages": len(seen), "states": [m.get("state") for m in seen], "says": texts}
            a.passed = bool(seen) and all(m.get("state") == "cleared" for m in seen) and (silent or all(says(t, words) for t in texts))


def follow_up_texts(ctx: CaseContext, approval: Approval, words: tuple[str, ...], timeout: float = 8.0) -> dict[str, list[str]]:
    """What each phone was texted after a request that had no reply code, as {phone: texts that say `words`}.

    A text cannot be edited, and this one names no request: it says only that
    "DashClaw" was answered. While two such requests wait on one phone nobody
    can tell which of them it means, so the emulator does not guess either and
    the proof is the text itself.
    """
    phones = {str(m.get("to")) for m in ctx.hub.request_messages("sms", approval.action_id)}
    deadline = time.monotonic() + timeout
    while True:
        later = [m for m in ctx.hub.state("sms").get("messages") or [] if m.get("state") == "info" and (m.get("receivedAt") or 0) >= approval.created_at_ms]
        said = {phone: [line for m in later if m.get("to") == phone for line in m.get("lines") or [] if says(line, words)] for phone in sorted(phones)}
        if (said and all(said.values())) or time.monotonic() >= deadline:
            return said or {"no phone": []}
        time.sleep(0.1)


def _link_state(body: dict[str, Any]) -> str | None:
    raw = (body.get("result") or {}).get("body")
    try:
        return json.loads(raw).get("state") if isinstance(raw, str) else None
    except ValueError:
        return None


__all__ = ["check_pending", "follow_up_texts", "check_decision", "check_continuation", "check_cleared_elsewhere", "UnrelatedPending", "check_bystander", "says", "stored_actor", "CLOSES_WITHOUT_WORDS",
           "decision_fingerprint", "decision_lines", "APPROVED_STATUSES", "DENIED_STATUS"]
