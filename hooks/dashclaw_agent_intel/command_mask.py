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

# A quoted value is masked whole, separators included. `$(`, `${` and a backtick
# run inside double quotes, so a value that holds one stays visible.
_QUOTED = re.compile(
    r"((?:password|token|secret)(?:=|[ \t]+=[ \t]*))"
    r"(?:\"(?!\$)(?:[^\"\\`$\r\n]|\\(?![\"`$\r\n])|\$(?![({]))+\"|'[^'\r\n]+')", re.IGNORECASE)
# The text hands a string to something that runs it: eval, sh -c, ssh, a pipe to a shell.
RUNS_STRINGS = re.compile(
    r"\b(?:eval|iex|invoke-expression|ssh)\b|(?:^|\s)[-/][a-z]*c(?:ommand)?\s|\|\s*(?:sudo\s+)?[\w/.-]*sh\b",
    re.IGNORECASE)
# Block comments, dollar quotes and curly quotes: past one, plain quotes cannot be paired.
_UNCLEAR_QUOTES = re.compile("/\\*|<#|\\$\\w*\\$|[\u2018-\u201e]")

# A value that is itself a command stays visible, and so does one the text runs
# later through its variable: `token="rm -rf ~"; $token`. In a here document a
# variable at the start of a line is only text, so there the second rule is off.
DESTRUCTIVE_TEXT = re.compile(
    r"\brm\s+-|\b(?:drop|truncate)\s+(?:table|database|schema)\b|\bdelete\s+from\b|\bgit\s+push\b|\bmkfs|\bcurl\s|\bwget\s",
    re.IGNORECASE)
_RUN_VARIABLE = re.compile(
    r"(?:^|[\n;&|]|(?<![\w=])\(|[{!][ \t\n])[ \t]*"
    r"(?:\w{1,64}=(?:[^\s\"'`(]{0,200}|\"[^\"\n]{0,200}\"|'[^'\n]{0,200}')[ \t]+){0,4}"
    r"(?:(?:then|do|else|if|while|until|sudo|doas|nohup|exec|command|time|env|nice|xargs|timeout[ \t]+\w{1,9})"
    r"[ \t]+(?:-\S{1,40}[ \t]+){0,4}){0,4}\"?(?:\$\{?|%)(\w{0,64}(?:password|token|secret))\b", re.IGNORECASE)
# PowerShell runs a string only after `&` or `.`; a bare `$token` just prints it.
_RUN_VARIABLE_PS = re.compile(
    r"(?:&|(?:^|[\s;])\.)[ \t]*\$\{?(?:env:)?(\w{0,64}(?:password|token|secret))\b", re.IGNORECASE)
_VARIABLE_HEAD = re.compile(r"(\$\{?(?:\w{1,16}:)?)?(\w*)\Z")


_QUOTE_MARK = re.compile(r"[\"'\\`^\n]")


class _QuoteTracker:
    """Tell whether an index is outside quotes. Shells disagree about escapes, and
    a comment may hold a lone apostrophe, so every reading of the text has to
    agree. Indexes must be asked for in ascending order."""

    def __init__(self, text):
        self._text = text
        self._at = 0
        # [escape character, restarts on each line, open quote, escaped index]
        self._readings = [[escape, per_line, "", -1]
                          for escape in ("", "\\", "`", "^") for per_line in (False, True)]

    def outside(self, index):
        for mark in _QUOTE_MARK.finditer(self._text, self._at, index):
            at, char = mark.start(), mark.group()
            for reading in self._readings:
                escape, per_line, quote, escaped = reading
                if per_line and char == "\n":
                    reading[2] = ""
                elif at == escaped:
                    pass
                elif char == escape and quote != "'":
                    reading[3] = at + 1
                elif quote:
                    if char == quote:
                        reading[2] = ""
                elif char in "\"'":
                    reading[2] = char
        self._at = index
        return not any(quote or escaped == index for _, _, quote, escaped in self._readings)


class CodeInValues:
    """Tell whether a quoted value is something the text runs."""

    def __init__(self, text):
        self._text = text
        self._run = None
        self._runs_strings = None

    def runs_strings(self):
        if self._runs_strings is None:
            self._runs_strings = bool(RUNS_STRINGS.search(self._text))
        return self._runs_strings

    def shows(self, start, keyword, value):
        if DESTRUCTIVE_TEXT.search(value):
            return True
        if self._run is None:
            text = "" if "<<" in self._text else self._text
            self._run = [{m.group(1).lower() for m in rx.finditer(text)}
                         for rx in (_RUN_VARIABLE, _RUN_VARIABLE_PS)]
        powershell, head = _VARIABLE_HEAD.search(self._text[max(0, start - 64):start]).groups()
        return (head + keyword).lower() in self._run[1 if powershell else 0]


def scrub_quoted_values(text, keep=None):
    """Mask quoted secret values whole. In `echo 'token='; reboot; echo ' done'`
    the quote after `=` closes a string and reboot runs, so a value is masked only
    when its quote surely opens it. In doubt the text stays as it is. `keep` may
    name values that are no secret, as in scrub_command_text.
    SDK parity: sdk/dashclaw.js scrubQuotedValues."""
    match = _QUOTED.search(text)
    if not match or RUNS_STRINGS.search(text):
        return text
    unclear = _UNCLEAR_QUOTES.search(text)
    tracker = _QuoteTracker(text)
    code = CodeInValues(text)
    out, last = [], 0
    while match:
        value_at = resume = match.end(1)
        value = text[value_at + 1:match.end() - 1]
        kept = (keep and keep(value)) or code.shows(match.start(), match.group(1).rstrip(" \t=").lower(), value)
        if not kept and not (unclear and unclear.start() < value_at) and tracker.outside(match.start()):
            quote = text[value_at]
            out.append(text[last:value_at] + quote + "[REDACTED]" + quote)
            last = resume = match.end()
        match = _QUOTED.search(text, resume)
    return "".join(out) + text[last:]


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
    text = scrub_quoted_values(text, keep)
    for pattern, replacement in _PATTERNS:
        text = pattern.sub(
            lambda m, r=replacement: m.group(0) if keep and keep(m.group(0)) else r, text)
    text = _BEARER.sub(lambda m: _mask_bearer(m, keep), text)
    return _KEY_VALUE.sub(lambda m: _mask_key_value(m, keep), text)
