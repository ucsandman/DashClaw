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


# In these languages a backtick opens a plain string. In shell, Ruby, PHP, Perl, a
# Makefile or a CI file it runs a command, so any other file keeps it visible.
_BACKTICK_STRING_FILE_PATTERN = re.compile(r"\.(?:[cm]?[jt]sx?|go|vue|svelte|astro|html?)\Z", re.IGNORECASE)
# After a closing backtick comes an operator, a bracket, a quote, a space or a keyword. Such
# a value is code between two strings and stays visible, as does one with `${`.
_SCRUB_BACKTICK_PATTERN = re.compile(
    r"((?:password|token|secret)[ \t]*=[ \t]*)`(?!(?:as|in|instanceof|satisfies|implements)\b|[-\s()\[\]{},;.?:&|=<>+*/%^!\"'])"
    r"(?:[^`\\$\r\n]|\\(?![`\r\n])|\$(?!\{))+`", re.IGNORECASE)


def _scrub_backtick_values(text):
    """Mask backtick strings in source code. In `run('token=...')` the backtick
    belongs to a shell command, so nothing is masked after a quote on the same line.
    SDK parity: sdk-python/dashclaw/client.py _scrub_backtick_values."""
    lines, continued = [], False
    for line in text.split("\n"):
        skip, continued = continued, line.endswith(("\\", "\\\r"))
        if not skip:
            quote = re.search("[\"']", line)
            line = _SCRUB_BACKTICK_PATTERN.sub(
                lambda m, end=quote.start() if quote else len(line):
                m.group(1) + "`[REDACTED]`" if m.start() < end else m.group(0), line)
        lines.append(line)
    return "\n".join(lines)


# In a settings file `password= x` is a setting, while a shell runs x. A shell can
# source .env and .conf files, so those keep the rule for other text.
_SETTINGS_FILE_PATTERN = re.compile(r"\.(ini|cfg|properties|toml)\Z", re.IGNORECASE)
_SCRUB_SETTING_PATTERN = re.compile(
    r"(?<![^\n])(?<!\\\n)(?<!\\\r\n)([ \t]*)([a-z0-9_.:/-]*(?:password|token|secret)[ \t]*="
    r"(?:[ \t]*\\?\r?\n[ \t]+(?![\[#]|[a-z0-9_.:/-]+[ \t]*=[ \t]*[^\s=])|[ \t]+))"
    r"(?:(?!\$\(|`|>)[^\s&\"';|]+|\"(?!\$)(?:[^\"\\`$\r\n]|\\(?![\"`$\r\n])|\$(?![({]))+\"|'[^'\r\n]+')",
    re.IGNORECASE)


# An edit that lands in more places than this is not looked up place by place.
_MAX_EDIT_PLACES = 50


def _scrub_settings(text, path):
    """Mask `password= x`, and a value on the next line, in a settings file. Only a
    setting that starts its line counts: `command=sh -c "token= reboot"` runs
    something, and so may an indented line of an .ini or .cfg value or a line of a
    triple quoted string. SDK parity: sdk-python/dashclaw/client.py _scrub_settings."""
    file_type = _SETTINGS_FILE_PATTERN.search(path)
    if not file_type or '"""' in text or "'''" in text:
        return text
    indent_is_value = file_type.group(1).lower() in ("ini", "cfg")

    def mask(match):
        if match.group(1) and indent_is_value:
            return match.group(0)
        quote = match.group(0)[-1] if match.group(0)[-1] in "\"'" else ""
        return f"{match.group(1)}{match.group(2)}{quote}[REDACTED]{quote}"

    return _SCRUB_SETTING_PATTERN.sub(mask, text)


def scrub_file_values(text, path, before=""):
    """Mask the secret values that only the kind of file tells apart from a command.
    `before` is what stands in front of the text in its file: `token= reboot` is a
    setting at the start of a line and a command inside `command=sh -c "..."`."""
    if '"""' in before or "'''" in before:
        before = '"""\n' + before[before.rfind("\n") + 1:]
    else:
        last = before.rfind("\n")
        continued = before[:max(last, 0)].endswith("\\")
        before = ("\\\n" if continued else "") + before[last + 1:]
    masked = _scrub_settings(before + text, path)
    if _BACKTICK_STRING_FILE_PATTERN.search(path):
        masked = _scrub_backtick_values(masked)
    return masked[len(before):] if masked.startswith(before) else text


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
        found = {scrub_file_values(new, path, new.join(parts[:i])) for i in range(1, len(parts))} \
            if len(parts) <= _MAX_EDIT_PLACES else set()
        out.append(found.pop() if len(found) == 1 else new)
        original = new.join(parts) if parts else None
    return "\n".join(out)


def _mask_bearer(match):
    header, value = match.groups()
    if header or (len(value) >= 16 and any(c in "0123456789" for c in value)):
        return (header or "") + "Bearer [REDACTED]"
    return match.group(0)


def scrub_command_text(text):
    """Mask secret-looking substrings in text that runs: a command, script or statement."""
    if not text:
        return text
    text = scrub_quoted_values(text)
    for pattern, replacement in _PATTERNS:
        text = pattern.sub(replacement, text)
    text = _BEARER.sub(_mask_bearer, text)
    return _KEY_VALUE.sub(
        lambda m: m.group(0) if m.group(1) else m.group(2) + "=[REDACTED]", text)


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
