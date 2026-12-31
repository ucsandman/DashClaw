"""The run state machine from the build spec.

    CREATED -> PREFLIGHT_OK -> FIXTURE_CREATED -> PENDING_CONFIRMED
      -> PHONE_SURFACE_READY -> CARD_CONFIRMED -> DECISION_SUBMITTED
      -> BACKEND_RECONCILED -> CONTINUATION_VERIFIED -> EVIDENCE_WRITTEN
      -> CLEANED_UP

Any state may enter FAILED_SAFE. Once a decision tap has happened, nothing may
touch the phone again until the backend has been asked what it recorded:
`require_phone_mutation_allowed` is the guard every decision tap goes through.
"""
from __future__ import annotations

from typing import Callable

CREATED = "CREATED"
PREFLIGHT_OK = "PREFLIGHT_OK"
FIXTURE_CREATED = "FIXTURE_CREATED"
PENDING_CONFIRMED = "PENDING_CONFIRMED"
PHONE_SURFACE_READY = "PHONE_SURFACE_READY"
CARD_CONFIRMED = "CARD_CONFIRMED"
DECISION_SUBMITTED = "DECISION_SUBMITTED"
BACKEND_RECONCILED = "BACKEND_RECONCILED"
CONTINUATION_VERIFIED = "CONTINUATION_VERIFIED"
EVIDENCE_WRITTEN = "EVIDENCE_WRITTEN"
CLEANED_UP = "CLEANED_UP"
FAILED_SAFE = "FAILED_SAFE"

ORDER = [
    CREATED, PREFLIGHT_OK, FIXTURE_CREATED, PENDING_CONFIRMED, PHONE_SURFACE_READY,
    CARD_CONFIRMED, DECISION_SUBMITTED, BACKEND_RECONCILED, CONTINUATION_VERIFIED,
    EVIDENCE_WRITTEN, CLEANED_UP,
]
TERMINAL = {CLEANED_UP, FAILED_SAFE}


class IllegalTransition(Exception):
    pass


class PhoneMutationRefused(Exception):
    """A decision tap was asked for when one is already unreconciled."""


class StateMachine:
    def __init__(self, on_transition: Callable[[str, str, str | None], None] | None = None) -> None:
        self.state = CREATED
        self.history: list[str] = [CREATED]
        self.failure_reason: str | None = None
        self._on_transition = on_transition

    def can_transition(self, to: str) -> bool:
        if self.state in TERMINAL:
            return False
        if to == FAILED_SAFE:
            return True
        if to not in ORDER:
            return False
        return ORDER.index(to) == ORDER.index(self.state) + 1

    def transition(self, to: str, note: str | None = None) -> None:
        if not self.can_transition(to):
            raise IllegalTransition(f"illegal transition {self.state} -> {to}")
        previous, self.state = self.state, to
        self.history.append(to)
        if self._on_transition:
            self._on_transition(previous, to, note)

    def fail(self, reason: str) -> None:
        """Enter FAILED_SAFE once. A second failure keeps the first reason."""
        if self.state == FAILED_SAFE:
            return
        if self.state == CLEANED_UP:
            raise IllegalTransition("a cleaned up run cannot fail")
        self.failure_reason = reason
        self.transition(FAILED_SAFE, reason)

    @property
    def decision_submitted(self) -> bool:
        return DECISION_SUBMITTED in self.history

    @property
    def reconciled(self) -> bool:
        return BACKEND_RECONCILED in self.history

    def require_phone_mutation_allowed(self) -> None:
        """Raise unless a decision tap is allowed right now.

        It is allowed exactly once, with the fixture's control confirmed on
        screen. After the tap, whatever happened on the wire, the only way
        forward is to read the backend.
        """
        if self.decision_submitted:
            raise PhoneMutationRefused(
                "a decision was already submitted from the phone in this case. "
                "It is never repeated: reconcile with DashClaw first."
            )
        if self.state != CARD_CONFIRMED:
            raise PhoneMutationRefused(
                f"a decision tap needs the fixture's control confirmed on screen (state is {self.state})"
            )
