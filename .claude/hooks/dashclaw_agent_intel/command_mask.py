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
# Text in which nothing is called by name: an .env file. `password=ab(cd` is a
# password there, but a shell that reads the file still runs `$(reboot)` and anything
# between backticks.
_DATA_VALUE = re.compile(
    r"(password|token|secret)(?:=|[ \t]+=[ \t]*)(?!\$\(|`|>)(?:[^\s&\"';|`$]|\$(?!\())+", re.IGNORECASE)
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
    """Mask one `token=value` match in an .env file."""
    return _DATA_VALUE.sub(r"\1=[REDACTED]", match.group(0))


# In a settings file `password= x` is a setting, while a shell runs x. A shell can
# source .env and .conf files, so those keep the rule for other text.
_SETTINGS_FILE_PATTERN = re.compile(r"\.(ini|cfg|properties|toml)\Z", re.IGNORECASE)
_SCRUB_SETTING_PATTERN = re.compile(
    r"(?<![^\n])(?<!\\\n)(?<!\\\r\n)([ \t]*)([a-z0-9_./-]*(?:password|token|secret)[ \t]*=)"
    r"(?:([ \t]+)((?!\$\(|`|>)(?:[^\s&\"';|\\]|\\(?!\r?\n|\Z))+"
    r"|\"(?!\$)(?:[^\"\\`$\r\n]|\\(?![\"`$\r\n])|\$(?![({]))+\"|'[^'\r\n]+')"
    r"|([ \t]*(\\?)\r?\n[ \t]+)(?![a-z0-9_./-]+[ \t]*=[ \t]*[^\s=])[a-z0-9_.+/=~-]+(?=[ \t]*(?:\r?\n|\Z)))",
    re.IGNORECASE)


def _scrub_settings(text, path):
    """Mask `password= x`, and a value on the next line, in a settings file. Only a
    setting that starts its line counts: `command=sh -c "token= reboot"` runs
    something, and so may an indented line of an .ini or .cfg value or a line of a
    triple quoted string. An excerpt may start in the middle of a line, so its start
    does not count, and TOML has no bare text, so there a bare word is no setting.
    Only .ini and .cfg carry a value over to the next line without a backslash.
    SDK parity: sdk-python/dashclaw/client.py _scrub_settings."""
    file_type = _SETTINGS_FILE_PATTERN.search(path)
    if not file_type or '"""' in text or "'''" in text:
        return text
    kind = file_type.group(1).lower()
    is_ini = kind in ("ini", "cfg")

    def mask(match):
        indent, key, space, value, next_line, backslash = match.groups()
        if match.start() == 0 or (is_ini and indent):
            return match.group(0)
        if next_line:
            carried = kind != "toml" and (is_ini or backslash)
            return f"{indent}{key}{next_line}[REDACTED]" if carried else match.group(0)
        quote = value[0] if value[0] in "\"'" else ""
        if kind == "toml" and not quote:
            return match.group(0)
        return f"{indent}{key}{space}{quote}[REDACTED]{quote}"

    return _SCRUB_SETTING_PATTERN.sub(mask, text)


# An edit that lands in more places than this is not looked up place by place.
_MAX_EDIT_PLACES = 50


def scrub_file_values(text, path, before="", after=""):
    """Mask the setting values in a settings file. Any other text comes back as it is.
    `before` and `after` are what stands around the text in its file: `token= reboot`
    is a setting at the start of a line and a command inside `command=sh -c "..."`.
    `before` is None when it is not known, and then the start is left alone."""
    around = (before or "") + "\n" + after
    if '"""' in around or "'''" in around:
        return text
    lead, rest = "", after.split("\n", 1)[0]
    if before is not None:
        above, _, line = before.rpartition("\n")
        lead = ("\\" if above.endswith("\\") else "") + "\n" + line
    masked = _scrub_settings(lead + text + rest, path)
    if not (masked.startswith(lead) and masked.endswith(rest)):
        return text
    return masked[len(lead):len(masked) - len(rest)]


def scrub_edit_values(edits, path, original):
    """Mask the new text of each edit as if the whole file were written. `original`
    is the file before the edits, or None when it could not be read. An edit whose
    place in the file is not certain stays as it is."""
    out = []
    for edit in edits:
        old, new = str(edit.get("old_string") or ""), str(edit.get("new_string") or "")
        parts = original.split(old) if original and old else []
        if original == "" and not old:
            parts = ["", ""]
        found = {scrub_file_values(new, path, new.join(parts[:i]), new.join(parts[i:])) for i in range(1, len(parts))} \
            if len(parts) <= _MAX_EDIT_PLACES else set()
        out.append(found.pop() if len(found) == 1 else new)
        original = new.join(parts) if parts else None
    return "\n".join(out)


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
