"""The secret mask for text that runs, shared by the hook scripts."""

import re

# A person approves the masked copy of a command, so its mask must never swallow
# the next command: `token=1;reboot`, `token= reboot` and
# PowerShell's `$token = Restart-Computer` all run something. The value ends at
# shell punctuation, a space after `=` counts only when one stands before it, and
# a bare assignment to a $variable is left alone. Every client shares these rules:
# __tests__/fixtures/act-masking-vectors.json.
_PATTERNS = [
    (re.compile(r"oc_live_[A-Za-z0-9_-]+"), "[REDACTED]"),
    (re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}"), "[REDACTED]"),
    (re.compile(r"ghp_[A-Za-z0-9]{20,}"), "[REDACTED]"),
]
# `x=Bearer reboot` runs reboot too. Outside an Authorization header, only a value
# that looks like a token is masked: 16 characters or more, with a digit.
_BEARER = re.compile(
    r"(Authorization[\"']?[ \t]*:[ \t]*[\"']?)?Bearer[ \t]+([A-Za-z0-9._-]+)", re.IGNORECASE)
_KEY_VALUE = re.compile(
    r"(\$[A-Za-z0-9_:{.\[\]]*)?(password|token|secret)(?:=|[ \t]+=[ \t]*)(?:[^\s&\"';|<>()`$\\]|\\(?![nrtcxu0-7]))+", re.IGNORECASE)


def _mask_bearer(match, keep):
    header, value = match.groups()
    if keep and keep(value):
        return match.group(0)
    if header or (len(value) >= 16 and any(c in "0123456789" for c in value)):
        return (header or "") + "Bearer [REDACTED]"
    return match.group(0)


def _mask_key_value(match, keep):
    if match.group(1) or (keep and keep(match.group(0).partition("=")[2])):
        return match.group(0)
    return match.group(2) + "=[REDACTED]"


def scrub_command_text(text, keep=None):
    """Mask secret-looking substrings in text that runs: a command, script or
    statement. `keep` may name values that are no secret (a placeholder)."""
    if not text:
        return text
    for pattern, replacement in _PATTERNS:
        text = pattern.sub(
            lambda m, r=replacement: m.group(0) if keep and keep(m.group(0)) else r, text)
    text = _BEARER.sub(lambda m: _mask_bearer(m, keep), text)
    return _KEY_VALUE.sub(lambda m: _mask_key_value(m, keep), text)
