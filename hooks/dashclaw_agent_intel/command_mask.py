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
_RUNS_STRINGS = re.compile(
    r"\b(?:eval|iex|invoke-expression|ssh)\b|(?:^|\s)[-/][a-z]*c(?:ommand)?\s|\|\s*(?:sudo\s+)?[\w/.-]*sh\b",
    re.IGNORECASE)
# Block comments, dollar quotes and curly quotes: past one, plain quotes cannot be paired.
_UNCLEAR_QUOTES = re.compile("/\\*|<#|\\$\\w*\\$|[\u2018-\u201e]")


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


def scrub_quoted_values(text):
    """Mask quoted secret values whole. In `echo 'token='; reboot; echo ' done'`
    the quote after `=` closes a string and reboot runs, so a value is masked only
    when its quote surely opens it. In doubt the text stays as it is.
    SDK parity: sdk/dashclaw.js scrubQuotedValues."""
    match = _QUOTED.search(text)
    if not match or _RUNS_STRINGS.search(text):
        return text
    unclear = _UNCLEAR_QUOTES.search(text)
    tracker = _QuoteTracker(text)
    out, last = [], 0
    while match:
        value_at = resume = match.end(1)
        if not (unclear and unclear.start() < value_at) and tracker.outside(match.start()):
            quote = text[value_at]
            out.append(text[last:value_at] + quote + "[REDACTED]" + quote)
            last = resume = match.end()
        match = _QUOTED.search(text, resume)
    return "".join(out) + text[last:]


# `token = wipe(disk)` and PowerShell's `$token = Restart-Computer` run something, so
# they stay visible. This is what follows a name that is called: also
# `wipe<Disk>(disk)`, `(token = wipe)()` and, with blanks around the `=` as in code,
# `token = wipe (disk)`. `password=abc (staging)` is a note next to a password.
_CALLED = re.compile(r"(?:<[^()`\r\n]{0,200}>|\)+)?([ \t]*)\(")
_TEXT_PART = re.compile(
    r"(password|token|secret)(?:=|[ \t]+=[ \t]*)(?!\$\(|`|>)(?:[^\s&\"';|(),`<$]|\$(?!\())+", re.IGNORECASE)
# Nothing in an .env file is called by name: `password=ab(cd` is a password there.
ENV_FILE = re.compile(
    r"\.env(?:[.-](?!(?:[^\\/]*\.)?(?:[cm]?[jt]sx?|py|rb|sh|ps1|php|pl|lua)\Z)[^\\/]*)?\Z", re.IGNORECASE)
_VARIABLE_CHARS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_:.[]")


def _is_called(text, start, end):
    """Whether the value that ends here is a name that is called. `abc\\(` is an escaped bracket."""
    call = text[end - 1] != "\\" and _CALLED.match(text, end)
    return bool(call) and (not call.group(1) or text[text.index("=", start) - 1] in " \t")


def _is_variable(text, index):
    """Whether a key is the end of a `$variable`. In a URL `?$skiptoken=` is a parameter."""
    while index and text[index - 1] in _VARIABLE_CHARS:
        index -= 1
    before = text[max(index - 3, 0):index]
    return before.endswith("$") and not before.endswith("?$") and (
        not before.endswith("&$") or before == "&&$")


def mask_text_value(match):
    """Mask one `token=value` match in a written file, unless it runs something. In
    `f(token=abc,x=wipe())` only the value before the comma is masked.
    SDK parity: sdk/dashclaw.js maskTextValue."""
    text, found, index = match.string, match.group(0), match.start()
    if _is_variable(text, index):
        return found
    name_end = index + (found + "<").index("<")
    if not re.search("[(`]", found) and not _is_called(text, index, name_end):
        return match.group(1) + "=[REDACTED]"
    return _TEXT_PART.sub(
        lambda m: m.group(0) if _is_called(text, index + m.start(), index + m.end()) else m.group(1) + "=[REDACTED]", found)


def mask_env_value(match):
    """Mask one `token=value` match in an .env file. A shell that reads the file runs
    `$(reboot)` and anything between backticks, so that part stays visible."""
    found = match.group(0)
    runs = re.search(r"\$\(|`", found)
    if runs and found[:runs.start()].rstrip().endswith("="):
        return found
    return match.group(1) + "=[REDACTED]" + (found[runs.start():] if runs else "")


def _mask_bearer(match):
    header, value = match.groups()
    if header or (len(value) >= 16 and any(c in "0123456789" for c in value)):
        return (header or "") + "Bearer [REDACTED]"
    return match.group(0)


def scrub_command_text(text, is_result=False):
    """Mask secret-looking substrings in text that runs: a command, script or statement.
    `is_result` is for what came out of it: nothing runs there, so nothing is a call."""
    if not text:
        return text
    text = scrub_quoted_values(text)
    for pattern, replacement in _PATTERNS:
        text = pattern.sub(replacement, text)
    text = _BEARER.sub(_mask_bearer, text)
    return _KEY_VALUE.sub(
        lambda m: m.group(0) if m.group(1) or (not is_result and _is_called(m.string, m.start(), m.end()))
        else m.group(2) + "=[REDACTED]", text)


_SECRET_KEY = re.compile(r"(?:password|passwd|token|secret|api[_-]?key|authorization)$", re.IGNORECASE)


def scrub_values(value, key=""):
    """Mask every string inside a tool input, each on its own, before it becomes
    JSON: there a line break is two plain characters and no longer ends a value."""
    if _SECRET_KEY.search(key) and value not in (None, ""):
        return "[REDACTED]"
    if isinstance(value, dict):
        return {k: scrub_values(v, str(k)) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub_values(v) for v in value]
    return scrub_command_text(value) if isinstance(value, str) else value
