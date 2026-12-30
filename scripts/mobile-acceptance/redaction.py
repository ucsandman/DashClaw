"""Keep secrets out of logs and evidence.

Everything the harness writes to disk or prints goes through a Redactor first.
Two layers: exact values the run knows are secret (the API key, the admin
password, the hub's signing secrets), and patterns for things whose value is
not known ahead of time (a token in a URL, a bearer header, a phone number).
"""
from __future__ import annotations

import re
from typing import Any, Iterable

MARK = "[redacted]"

# Query parameters that carry a credential. The first six characters stay so a
# reader can still tell two tokens apart.
_URL_TOKEN = re.compile(
    r"([?&](?:link|token|access_token|ott|code|key|api_key|secret|sig|signature|auth)=)"
    r"([^&\s\"'<>]{6})[^&\s\"'<>]+",
    re.IGNORECASE,
)
# An approval link carries its token behind the #: .../approve?link=1&d=allow#dcl1.<id>.<mac>
_LINK_TOKEN = re.compile(r"\b(dcl1\.[A-Za-z0-9_-])[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]+)?")
# Telegram puts the bot token in the path: /bot<id>:<token>/sendMessage
_BOT_PATH = re.compile(r"/bot\d+:[A-Za-z0-9_-]{6,}")
_AUTH_SCHEME = re.compile(r"\b(Bearer|Basic|Bot|SharedAccessSignature)\s+[A-Za-z0-9._~+/=:-]{6,}", re.IGNORECASE)
_JWT = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}")
_KEYLIKE = re.compile(r"\b(dc_test_|oc_live_|oc_test_|xox[abp]-|sk-|SG\.|re_)[A-Za-z0-9._-]{8,}")
_PHONE = re.compile(r"(?<![\w.])\+\d{3,11}(\d{4})(?!\d)")
_SLACK_SIG = re.compile(r"\bv[01]=[0-9a-f]{32,}", re.IGNORECASE)

# Dictionary keys whose whole value is a secret, whatever it looks like.
_SECRET_KEY = re.compile(
    r"(password|passwd|secret|api[_-]?key|x-api-key|authorization|cookie|signature|"
    r"private[_-]?key|auth[_-]?token|bot[_-]?token|access[_-]?token|session|credential)",
    re.IGNORECASE,
)
# Keys that match the pattern above but are plain facts, not credentials.
_SAFE_KEYS = {"secrets_file", "has_nextauth_secret", "has_encryption_key", "token_left_address_bar"}


def keep_prefix(value: str, keep: int = 6) -> str:
    """First characters of a secret, so two of them can be told apart in a report."""
    if len(value) <= keep:
        return MARK
    return f"{value[:keep]}…{MARK}"


class Redactor:
    def __init__(self, secrets: Iterable[str] = ()) -> None:
        self._secrets: list[str] = []
        self.add(*secrets)

    def add(self, *secrets: str | None) -> None:
        for secret in secrets:
            if isinstance(secret, str) and len(secret) >= 6 and secret not in self._secrets:
                self._secrets.append(secret)
        # Longest first, so a secret that contains another is replaced whole.
        self._secrets.sort(key=len, reverse=True)

    def text(self, value: str) -> str:
        out = value
        for secret in self._secrets:
            if secret in out:
                out = out.replace(secret, keep_prefix(secret, 4))
        out = _URL_TOKEN.sub(lambda m: f"{m.group(1)}{m.group(2)}…{MARK}", out)
        out = _LINK_TOKEN.sub(lambda m: f"{m.group(1)}…{MARK}", out)
        out = _BOT_PATH.sub(f"/bot{MARK}", out)
        out = _AUTH_SCHEME.sub(lambda m: f"{m.group(1)} {MARK}", out)
        out = _JWT.sub(f"eyJ…{MARK}", out)
        out = _KEYLIKE.sub(lambda m: f"{m.group(1)}{MARK}", out)
        out = _SLACK_SIG.sub(f"v0={MARK}", out)
        out = _PHONE.sub(lambda m: f"+•••{m.group(1)}", out)
        return out

    def data(self, value: Any, key: str | None = None) -> Any:
        """A deep copy of `value` with every secret taken out."""
        if key is not None and key not in _SAFE_KEYS and _SECRET_KEY.search(key):
            if value in (None, "", False, True) or isinstance(value, (int, float)):
                return value
            return MARK
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, dict):
            return {str(k): self.data(v, str(k)) for k, v in value.items()}
        if isinstance(value, (list, tuple, set)):
            return [self.data(v) for v in value]
        return value
