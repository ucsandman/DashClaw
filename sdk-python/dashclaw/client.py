import hashlib
import hmac
import json
import re
import time
import urllib.parse
import urllib.request
import urllib.error
import base64
import warnings
import queue
import threading
import uuid
from datetime import datetime, timezone
from contextlib import contextmanager

# ---------------------------------------------------------------------------
# Evidence-first guard — client-side scrub. Applied to an `act` payload before
# it rides guard()/create_action() to the server, so a captured Authorization
# header or an embedded secret never leaves the machine even as evidence. The
# server still re-redacts (defense in depth, not the only redaction layer).
# Node parity: sdk/dashclaw.js scrubAct. See
# docs/superpowers/specs/2026-07-05-evidence-first-guard.md.
# ---------------------------------------------------------------------------

_SCRUB_HEADER_KEYS = {"authorization", "cookie", "x-api-key"}

# V5: wait_for_plan_review's terminal set. "pending" and "previewing" are both
# non-terminal — a plan dry-running its steps ("previewing") hasn't reached an
# operator verdict yet, same as "pending".
_PLAN_REVIEW_TERMINAL_STATUSES = {"approved", "partially_approved", "denied", "revoked", "expired"}

_HITL_DENY_MARKER = "[HITL Decision: DENY by "
_HITL_DENY_NOTE_PREFIX = "\nReason: "


def _operator_deny_note(action):
    """The note an approver typed when denying, or ''.

    Read ONLY from the marker the approvals route appends to ``reasoning``:
    that column is not writable through PATCH /api/actions/:id, while
    ``error_message`` is writable by any org key, so using it as the denial
    text would let another agent speak to this one with the operator's voice.
    The LAST marker is the server's; one the action's creator wrote earlier
    loses to it.
    """
    reasoning = action.get("reasoning") if isinstance(action, dict) else None
    if not isinstance(reasoning, str):
        return ""
    # approval_expires_at is stamped by the server only on a row created
    # pending_approval. A row created already failed never met an approver, so
    # a marker in it was written by whoever created it.
    if action.get("approval_expires_at") is None:
        return ""
    at = reasoning.rfind(_HITL_DENY_MARKER)
    if at < 0:
        return ""
    close = reasoning.find("]", at)
    if close < 0 or not reasoning.startswith(_HITL_DENY_NOTE_PREFIX, close + 1):
        return ""
    note = reasoning[close + 1 + len(_HITL_DENY_NOTE_PREFIX):]
    # Control characters would be interpreted by a terminal showing the error.
    note = "".join(ch for ch in note if ch in "\n\t" or (" " <= ch and not "\x7f" <= ch <= "\x9f"))
    return note.strip()[:500]


def _denial_message(action):
    """Text for ApprovalDeniedError. Never built from ``error_message``."""
    if isinstance(action, dict) and action.get("status") == "expired":
        return "Approval expired before a decision was made."
    return _operator_deny_note(action) or "Operator denied the action."

_SCRUB_TEXT_PATTERNS = [
    (re.compile(r"oc_live_[A-Za-z0-9_-]+"), "[REDACTED]"),
    (re.compile(r"sk-[A-Za-z0-9_-]{10,}"), "[REDACTED]"),
    (re.compile(r"ghp_[A-Za-z0-9]{20,}"), "[REDACTED]"),
    (re.compile(r"Bearer\s+[A-Za-z0-9._-]+", re.IGNORECASE), "Bearer [REDACTED]"),
]
# In a URL, body or file excerpt a value ends at whitespace and at `;`, `&` and
# `|`, so `token=1;reboot` in a script being written still shows the reboot.
_SCRUB_KV_PATTERN = re.compile(
    r"(password|token|secret)(?:=|[ \t]+=[ \t]*)(?!\$\(|`|>)[^\s&\"';|]+", re.IGNORECASE)

# A quoted value is masked whole, separators included. `$(`, `${` and a backtick
# run inside double quotes, so a value that holds one stays visible.
_SCRUB_QUOTED_PATTERN = re.compile(
    r"((?:password|token|secret)(?:=|[ \t]+=[ \t]*))"
    r"(?:\"(?!\$)(?:[^\"\\`$\r\n]|\\(?![\"`$\r\n])|\$(?![({]))+\"|'[^'\r\n]+')", re.IGNORECASE)
# The text hands a string to something that runs it: eval, sh -c, ssh, a pipe to a shell.
_RUNS_STRINGS_PATTERN = re.compile(
    r"\b(?:eval|iex|invoke-expression|ssh)\b|(?:^|\s)[-/][a-z]*c(?:ommand)?\s|\|\s*(?:sudo\s+)?[\w/.-]*sh\b",
    re.IGNORECASE)
# Block comments, dollar quotes and curly quotes: past one, plain quotes cannot be paired.
_UNCLEAR_QUOTES_PATTERN = re.compile("/\\*|<#|\\$\\w*\\$|[\u2018-\u201e]")

# A value that is itself a command stays visible, and so does one the text runs
# later through its variable: `token="rm -rf ~"; $token`. In a here document a
# variable at the start of a line is only text, so there the second rule is off.
_DESTRUCTIVE_TEXT_PATTERN = re.compile(
    r"(?:^|[;&|\n({`'\"])\s{0,20}(?:(?:sudo|doas|env|exec|nohup|time|xargs|then|do|else|timeout\s{1,9}\w{1,9}|\w{1,64}=[^\s;&|]{0,200})\s{1,9}"
    r"(?:-[^\s;&|]{1,40}\s{1,9}){0,4}){0,4}(?:[\w.~/-]{0,200}/)?"
    r"(?:rm\s+-|(?:drop|truncate)\s+(?:table|database|schema)\b|delete\s+from\b|git\s+push\b|mkfs|curl\s|wget\s)",
    re.IGNORECASE)
_RUN_VARIABLE_PATTERN = re.compile(
    r"(?:^|[\n;&|]|(?<![\w=])\(|[{!][ \t\n])[ \t]*"
    r"(?:\w{1,64}=(?:[^\s\"'`(]{0,200}|\"[^\"\n]{0,200}\"|'[^'\n]{0,200}')[ \t]+){0,4}"
    r"(?:(?:then|do|else|if|while|until|sudo|doas|nohup|exec|command|time|env|nice|xargs|timeout[ \t]+\w{1,9})"
    r"[ \t]+(?:-\S{1,40}[ \t]+){0,4}){0,4}\"?(?:\$\{?|%)(\w{0,64}(?:password|token|secret))\b", re.IGNORECASE)
# PowerShell runs a string only after `&`, or `.` at the start of a command; a bare
# `$token` just prints it, and in `"x" . $token` the dot joins two texts.
_RUN_VARIABLE_PS_PATTERN = re.compile(
    r"(?:&|(?:^|[\n;{(|&}=]|\breturn)[ \t]*\.)[ \t]*\$\{?(?:env:)?(\w{0,64}(?:password|token|secret))\b", re.IGNORECASE)
_VARIABLE_HEAD_PATTERN = re.compile(r"(\$\{?(?:\w{1,16}:)?)?(\w*)\Z")


_QUOTE_MARK_PATTERN = re.compile(r"[\"'\\`^\n]")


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
        for mark in _QUOTE_MARK_PATTERN.finditer(self._text, self._at, index):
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


_NOT_RUN_PATTERN = re.compile(
    r"\"[a-z][a-z0-9+.-]{0,30}://(?:[^\"\s`\\$]|\$(?![({]))*\"|"
    r"[A-Za-z0-9_]\+?=\((?:[\sA-Za-z0-9_./:=@%+,{}-]|\$(?=[A-Za-z0-9_])|\$\{[A-Za-z0-9_]+\}|"
    r"\"(?:[^\"`$\\\n]|\$(?=[A-Za-z0-9_])|\$\{[A-Za-z0-9_]+\})*\"|'[^'\n]*')*")
_GENERATED_PATTERN = re.compile(r"(?!\.{0,2}/|-|(?:.*/)?[a-z]{3,}(?:/|$))[A-Za-z0-9+/=_.-]{16,}")


def _looks_generated(value):
    """A long value with mixed characters, such as a key or a hash. It is always
    masked: no person reads a command in it. A path made of words is not one."""
    if not _GENERATED_PATTERN.fullmatch(value):
        return False
    mixed = 0
    for run in re.findall(r"[A-Za-z0-9+/]{8,}", value):
        size = len(run)
        dense = (len(re.findall(r"[a-z]+|[A-Z]+|[0-9]+|[+/]", run)) - 1) * 10 >= size * 3
        upper = len(re.findall(r"[A-Z]", run))
        if dense and (len(re.findall(r"[0-9]", run)) >= 2 or (size >= 20 and size <= upper * 4 <= size * 3)):
            mixed += size
    return mixed >= 12


def _text_that_runs(text):
    """The text without the places where a variable stands at the start of a line
    or behind `&` and is only a value: a quoted web address, the elements of an
    array, and a line that goes on after a backslash."""
    if "<<" in text:
        return ""
    tracker = _QuoteTracker(text)
    out, last = [], 0
    for match in _NOT_RUN_PATTERN.finditer(text):
        if tracker.outside(match.start()):
            found = match.group(0)
            out.append(text[last:match.start()] + ('""' if found[0] == '"' else found.replace("\n", " ")))
            last = match.end()
    lines = ("".join(out) + text[last:]).split("\n")
    joined = lines[:1]
    for before, line in zip(lines, lines[1:]):
        # In a comment the backslash means nothing. cmd has another sign for it,
        # so a `%name%` keeps its line.
        if (len(before) - len(before.rstrip("\\"))) % 2 and "#" not in before and "%" not in line:
            joined[-1] = joined[-1][:-1]
            joined.append(" " + line)
        else:
            joined.append("\n" + line)
    return "".join(joined)


class _CodeInValues:
    """Tell whether a quoted value is something the text runs."""

    def __init__(self, text):
        self._text = text
        self._run = None

    def shows(self, start, keyword, value):
        if _DESTRUCTIVE_TEXT_PATTERN.search(value):
            return True
        if self._run is None:
            text = _text_that_runs(self._text)
            self._run = [{m.group(1).lower() for m in rx.finditer(text)}
                         for rx in (_RUN_VARIABLE_PATTERN, _RUN_VARIABLE_PS_PATTERN)]
        powershell, head = _VARIABLE_HEAD_PATTERN.search(self._text[max(0, start - 64):start]).groups()
        return (head + keyword).lower() in self._run[1 if powershell else 0]


def _scrub_quoted_values(text):
    """Mask quoted secret values whole. In `echo 'token='; reboot; echo ' done'`
    the quote after `=` closes a string and reboot runs, so a value is masked only
    when its quote surely opens it. In doubt the text stays as it is,
    unless the value looks generated.
    Node parity: sdk/dashclaw.js scrubQuotedValues."""
    match = _SCRUB_QUOTED_PATTERN.search(text)
    if not match:
        return text
    unclear = _UNCLEAR_QUOTES_PATTERN.search(text)
    tracker = _QuoteTracker(text)
    code = _CodeInValues(text)
    runs_strings = _RUNS_STRINGS_PATTERN.search(text)
    out, last = [], 0
    while match:
        value_at = resume = match.end(1)
        value = text[value_at + 1:match.end() - 1]
        if _looks_generated(value) or not (
                runs_strings or code.shows(match.start(), match.group(1).rstrip(" \t=").lower(), value)
                or (unclear and unclear.start() < value_at) or not tracker.outside(match.start())):
            quote = text[value_at]
            out.append(text[last:value_at] + quote + "[REDACTED]" + quote)
            last = resume = match.end()
        match = _SCRUB_QUOTED_PATTERN.search(text, resume)
    return "".join(out) + text[last:]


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
    Node parity: sdk/dashclaw.js scrubSettings."""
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


def _scrub_act_text(text):
    """Mask secret-looking substrings in a URL, body or content excerpt."""
    if not isinstance(text, str) or not text:
        return text
    out = _scrub_quoted_values(text)
    for pattern, replacement in _SCRUB_TEXT_PATTERNS:
        out = pattern.sub(replacement, out)
    return _SCRUB_KV_PATTERN.sub(lambda m: f"{m.group(1)}=[REDACTED]", out)


# A person approves the masked copy of a command, so its mask must never swallow
# the next command: `token=1;reboot`, `token= reboot` and
# PowerShell's `$token = Restart-Computer` all run something. The value ends at
# shell punctuation, a space after `=` counts only when one stands before it, and
# a bare assignment to a $variable is left alone. Every client shares these rules:
# __tests__/fixtures/act-masking-vectors.json.
_SCRUB_COMMAND_PATTERNS = [
    (re.compile(r"oc_live_[A-Za-z0-9_-]+"), "[REDACTED]"),
    (re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}"), "[REDACTED]"),
    (re.compile(r"ghp_[A-Za-z0-9]{20,}"), "[REDACTED]"),
]
# `x=Bearer reboot` runs reboot too. Outside an Authorization header, only a value
# that looks like a token is masked: 16 characters or more, with a digit.
_SCRUB_BEARER_PATTERN = re.compile(
    r"(Authorization[\"']?[ \t]*:[ \t]*[\"']?)?Bearer[ \t]+([A-Za-z0-9._-]+)", re.IGNORECASE)
_SCRUB_COMMAND_KV_PATTERN = re.compile(
    r"(\$[A-Za-z0-9_:{.\[\]]*)?(password|token|secret)(?:=|[ \t]+=[ \t]*)(?:[^\s&\"';|<>()`$\\]|\\(?![nrtcxu0-7]))+", re.IGNORECASE)


def _mask_bearer(match):
    header, value = match.groups()
    if header or (len(value) >= 16 and any(c in "0123456789" for c in value)):
        return (header or "") + "Bearer [REDACTED]"
    return match.group(0)


def _scrub_command_text(text):
    """Mask secret-looking substrings in text that runs: a command, script or statement."""
    if not isinstance(text, str) or not text:
        return text
    text = _scrub_quoted_values(text)
    for pattern, replacement in _SCRUB_COMMAND_PATTERNS:
        text = pattern.sub(replacement, text)
    text = _SCRUB_BEARER_PATTERN.sub(_mask_bearer, text)
    return _SCRUB_COMMAND_KV_PATTERN.sub(
        lambda m: m.group(0) if m.group(1) else f"{m.group(2)}=[REDACTED]", text)


# Names of arguments that hold a secret. A copy of the rules of the hook, see
# _is_secret_name in hooks/dashclaw_agent_intel/secret_scan.py.
_SECRET_NAME_PATTERN = re.compile(
    r"(?:pass(?:word|wd|phrase|code)s?|(?:^|[^a-z]|db|user|root|admin|smtp|redis|mysql)pass|pwd|secrets?|"
    r"api_?keys?|access_?keys?|private_?keys?|credentials?|creds|"
    r"(?:encryption|signing|master|session|service|deploy|account|storage)_?key|"
    r"authorization|bearer|token|jwt|cookies?|(?:^|_)(?:otp|totp|cvv|cvc))\Z|"
    r"(?:secret|token|password|api_?key|private_?key|access_?key)_", re.IGNORECASE)
_SECRET_TOKENS_PATTERN = re.compile(
    r"(?:api|access|refresh|auth|bot|bearer|session|secret|personal|deploy)_tokens\Z", re.IGNORECASE)
_NOT_SECRET_NAME_PATTERN = re.compile(
    r"^(?:next|prev|previous|page|continuation|pagination|sync|resume|start|end|max|min|num|total|"
    r"input|output|prompt|completion|cache|csrf)(?:_?page)?_?tokens?\Z|tokens\Z|"
    r"_(?:count|limit|type|budget|usage|id|ids|name|names|arn|path|file|version|url|uri|endpoint|"
    r"header|field|param|env|var|prefix|length|expiry|expires|expires_in|ttl|scopes?|stdin|"
    r"policy|reset|rotation|manager|store|hint|strength|rules?|required|enabled|status|mode|format|"
    r"algorithm|provider|engine|symbol|address|decimals|amount|index|in|out|at)\Z", re.IGNORECASE)
_ENV_KEY_NAME_PATTERN = re.compile(
    r"^(?!.*(?:PUBLIC|PUBLISHABLE|ANON|PRIMARY|FOREIGN|SORT|CACHE|PARTITION|ISSUE|OBJECT|HOT|ROW)_KEY\Z)"
    r"[A-Z][A-Z0-9_]{0,80}_KEY\Z")
_JSON_TOKEN_PATTERN = re.compile(r"\"((?:[^\"\\]|\\[\s\S])*)(\"|\\?\Z)([ \t\r\n]*:)?|-?[0-9][0-9.eE+-]*|[{}\[\]]")
_REFERENCE_PATTERN = re.compile(r"(?:\$[A-Za-z0-9_]+|\$\{[A-Za-z0-9_]+\}|\[REDACTED\])?")
_JSON_TYPE_NAMES = ("string", "object", "number", "integer", "boolean", "array", "null")


def _names_a_secret(key):
    try:
        key = json.loads('"' + key + '"')
    except ValueError:
        pass
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", key).replace("-", "_").strip("_ $@")
    if _SECRET_TOKENS_PATTERN.search(name):
        return True
    if not name or _NOT_SECRET_NAME_PATTERN.search(name):
        return False
    return bool(_SECRET_NAME_PATTERN.search(name) or _ENV_KEY_NAME_PATTERN.search(key))


def _scrub_named_values(text):
    """Mask every value below a secret-named key in JSON text, which may be cut.
    Works on the text, so what is not masked stays as it is written. Null, true,
    false and a reference such as $TOKEN stay. A cut value stays cut.
    Node parity: sdk/dashclaw.js scrubNamedValues."""
    out, last = [], 0
    depth, masked_from, key, secret = 0, 0, "", False
    for match in _JSON_TOKEN_PATTERN.finditer(text):
        token = match.group(0)
        if match.group(3):
            key = match.group(1)
            secret = _names_a_secret(key)
        elif token in ("{", "["):
            depth += 1
            if secret and not masked_from:
                masked_from = depth
            secret = False
        elif token in ("}", "]"):
            if depth == masked_from:
                masked_from = 0
            depth = max(0, depth - 1)
            secret = False
        else:
            value = match.group(1)
            shown = value is not None and (_REFERENCE_PATTERN.fullmatch(value) or (
                masked_from and key == "type" and value in _JSON_TYPE_NAMES))
            if (secret or masked_from) and not shown:
                closed = value is None or match.group(2) == '"'
                out.append(text[last:match.start()] + '"[REDACTED]' + ('"' if closed else ""))
                last = match.end()
            secret = False
    return "".join(out) + text[last:]


def _scrub_tool_input(text):
    """The mask for the arguments of a tool call, which are JSON. They can hold a
    command or a statement, so the rest gets the mask that swallows none."""
    if text.lstrip(" \t\r\n")[:1] in ("{", "["):
        text = _scrub_named_values(text)
    return _scrub_command_text(text)


def _scrub_act_headers(headers):
    """Drop Authorization/Cookie/x-api-key entries from a headers map."""
    if not isinstance(headers, dict):
        return headers
    return {k: v for k, v in headers.items() if k.lower() not in _SCRUB_HEADER_KEYS}


def scrub_act(act):
    """Pure helper: return a scrubbed deep copy of an `act` payload ({kind,
    command, request, statement, file, tool}) safe to send as guard/create_action
    evidence. Strips secret-bearing headers and masks common token shapes in
    text excerpts.
    """
    if not isinstance(act, dict):
        return act
    clone = json.loads(json.dumps(act))
    if isinstance(clone.get("command"), str):
        clone["command"] = _scrub_command_text(clone["command"])
    if isinstance(clone.get("statement"), str):
        clone["statement"] = _scrub_command_text(clone["statement"])
    script = clone.get("script")
    if isinstance(script, dict) and isinstance(script.get("content_excerpt"), str):
        script["content_excerpt"] = _scrub_command_text(script["content_excerpt"])
    request = clone.get("request")
    if isinstance(request, dict):
        if isinstance(request.get("url"), str):
            request["url"] = _scrub_act_text(request["url"])
        if isinstance(request.get("body_excerpt"), str):
            request["body_excerpt"] = _scrub_act_text(request["body_excerpt"])
        if isinstance(request.get("headers"), dict):
            request["headers"] = _scrub_act_headers(request["headers"])
    file_payload = clone.get("file")
    if isinstance(file_payload, dict) and isinstance(file_payload.get("content_excerpt"), str):
        content = _scrub_settings(file_payload["content_excerpt"], str(file_payload.get("path")))
        file_payload["content_excerpt"] = _scrub_act_text(content)
    tool = clone.get("tool")
    if isinstance(tool, dict) and isinstance(tool.get("input_excerpt"), str):
        tool["input_excerpt"] = _scrub_tool_input(tool["input_excerpt"])
    return clone


def _bind_act(act, api_key):
    """The act to send. When masking hid anything, a fingerprint of the original
    act, keyed with the API key, ties an approval to that exact act: two commands
    that differ only inside a masked value never look the same to the server, and
    the value itself stays here. An act that needs no mask is sent as it is.
    Node parity: sdk/dashclaw.js bindAct."""
    scrubbed = scrub_act(act)
    if not isinstance(scrubbed, dict) or scrubbed == act or not api_key:
        return scrubbed
    original = json.dumps(act, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    digest = hmac.new(api_key.encode("utf-8"),
                      ("dashclaw-act-v1\n" + original).encode("utf-8", "surrogatepass"), hashlib.sha256)
    return {**scrubbed, "fingerprint": "hmac-sha256:" + digest.hexdigest()}


def _act_retry_part(payload):
    """The part of a retry key that keeps two differently masked acts apart."""
    act = payload.get("act")
    fingerprint = act.get("fingerprint") if isinstance(act, dict) else None
    return {"act": fingerprint} if fingerprint else {}


def _scrub_durable_act(act, api_key):
    # The fingerprint covers a masked script or URL. Any other masked field cannot be resumed.
    rest = {k: v for k, v in act.items() if k != "script"} if isinstance(act, dict) else act
    if isinstance(rest, dict) and isinstance(rest.get("request"), dict):
        rest["request"] = {k: v for k, v in rest["request"].items() if k != "url"}
    if scrub_act(rest) != rest:
        raise ValueError("Durable approvals require concrete act evidence without credentials or redacted fields.")
    return _bind_act(act, api_key)


def _scrub_outcome(outcome):
    """Mask secrets in the text of an outcome. A failure often quotes the command."""
    return {k: _scrub_command_text(v) if k in ("error_message", "output_summary", "summary") else v
            for k, v in outcome.items()}


class DashClawError(Exception):
    """Base error for DashClaw SDK."""
    def __init__(self, message, status=None, details=None):
        super().__init__(message)
        self.status = status
        self.details = details

class GuardBlockedError(DashClawError):
    """Thrown when behavior guard blocks an action."""
    def __init__(self, decision):
        reasons = "; ".join(decision.get("reasons", [])) or "no reason"
        message = f"Guard blocked action: {decision.get('decision')}. Reasons: {reasons}"
        super().__init__(message, status=403, details=decision)
        self.decision = decision.get("decision")
        self.reasons = decision.get("reasons", [])
        self.warnings = decision.get("warnings", [])
        self.matched_policies = decision.get("matched_policies", [])
        self.risk_score = decision.get("risk_score")

class IllegalTransitionError(DashClawError):
    """Raised when the server refuses a lifecycle status change (409 illegal_transition).

    ``current`` is the stored status, ``requested`` the one asked for and
    ``allowed`` the statuses the lifecycle lets this caller reach from here
    ([] when ``current`` is final). Retrying the same request cannot succeed.
    """
    def __init__(self, body, status=409):
        body = body if isinstance(body, dict) else {}
        message = body.get("message") or "illegal_transition"
        super().__init__(message, status=status, details=body)
        self.code = "illegal_transition"
        self.current = body.get("current")
        self.requested = body.get("requested")
        self.allowed = list(body.get("allowed") or [])


class ApprovalDeniedError(DashClawError):
    """Thrown when a human operator denies an action."""
    def __init__(self, message, decision=None):
        super().__init__(message, status=403)
        self.decision = decision

class ApprovalPendingError(DashClawError):
    """The governed work is parked pending human approval."""
    def __init__(self, action_id, approval_expires_at=None):
        if approval_expires_at:
            next_step = (f"The request expires at {approval_expires_at}. "
                         "Call resume_governed with its action ID and current intent.")
        else:
            next_step = f"Poll wait_for_approval({action_id!r}) and re-run once approved."
        super().__init__(
            f"Action {action_id} is pending approval. The governed work did not run. {next_step}",
            status=202,
        )
        self.action_id = action_id
        self.approval_expires_at = approval_expires_at

class ExecutionClaimError(DashClawError):
    """The server did not grant this exact execution attempt."""
    def __init__(self, action_id, attempt_id, message):
        super().__init__(message)
        self.action_id = action_id
        self.attempt_id = attempt_id

class OutcomeConfirmationError(DashClawError):
    """The callback succeeded but its completed outcome was not confirmed."""
    def __init__(self, action_id):
        super().__init__(
            f"Action {action_id} ran successfully, but DashClaw did not confirm the completed outcome. "
            "Reconcile the action outcome before deciding whether any retry is safe."
        )
        self.action_id = action_id

class DashClaw:
    def __init__(
        self,
        base_url,
        api_key,
        agent_id,
        agent_name=None,
        auth_token=None,
        swarm_id=None,
        guard_mode="off",
        guard_callback=None,
        hitl_mode="off",
        private_key=None,
    ):
        self.base_url = base_url.rstrip("/")
        if not self.base_url.startswith("https://") and "localhost" not in self.base_url and "127.0.0.1" not in self.base_url:
            import warnings
            warnings.warn(
                "DashClaw: baseUrl does not use HTTPS. API keys will be sent in plaintext. Use HTTPS in production.",
                UserWarning,
                stacklevel=2,
            )
        self.api_key = api_key
        self.agent_id = agent_id
        self.agent_name = agent_name
        # Phase 2 (#104): JWT bearer token for cryptographic agent attribution.
        # When set, every request includes Authorization: Bearer <token>; the
        # server verifies via JWKS and returns verification_status. The JWT sub
        # claim overrides agent_id in the audit record on successful verification.
        # Mirrors Node SDK's authToken constructor option.
        self.auth_token = auth_token
        self.swarm_id = swarm_id
        self.guard_mode = guard_mode
        self.guard_callback = guard_callback
        self.hitl_mode = hitl_mode # "off" | "wait"
        self.private_key = private_key # cryptography.hazmat.primitives.asymmetric.rsa.RSAPrivateKey

        if guard_mode not in ["off", "warn", "enforce"]:
            raise ValueError("guard_mode must be one of: off, warn, enforce")

    def _request(self, path, method="GET", body=None, params=None, json_payload=None, **kwargs):
        # Support 'method' as an explicit keyword arg so callers can write
        # _request("/path", method="POST", body=...) without positional ambiguity.
        if "method" in kwargs:
            method = kwargs.pop("method")

        # Support 'json' as a keyword argument (renamed to json_payload in signature to avoid conflict with json module)
        if "json" in kwargs:
            json_payload = kwargs.pop("json")

        url = f"{self.base_url}{self._append_query(path, params)}"
        data = self._serialize_request_payload(body, json_payload)
        req = urllib.request.Request(url, data=data, headers=self._build_request_headers(), method=method)

        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            self._raise_normalized_http_error(e)
        except Exception as e:
            raise DashClawError(f"Request failed: {str(e)}")

    def _append_query(self, path, params):
        if not params:
            return path
        query = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        return f"{path}&{query}" if "?" in path else f"{path}?{query}"

    def _build_request_headers(self):
        headers = {
            "Content-Type": "application/json",
            "x-api-key": self.api_key,
        }
        if self.auth_token:
            headers["Authorization"] = f"Bearer {self.auth_token}"
        return headers

    def _serialize_request_payload(self, body, json_payload):
        payload = json_payload if json_payload is not None else body
        if payload is None:
            return None
        return json.dumps(payload).encode("utf-8")

    def _raise_normalized_http_error(self, e):
        """Translate an HTTPError into GuardBlockedError or DashClawError."""
        try:
            error_data = json.loads(e.read().decode("utf-8"))
            message = error_data.get("error", str(e))
            details = error_data.get("details")
            decision = error_data.get("decision")

            # Check for governance block
            if e.code == 403 and decision and decision.get("decision") == "block":
                raise GuardBlockedError(decision)
            # Lifecycle refusal: keep current / requested / allowed for the caller
            if error_data.get("error") == "illegal_transition":
                raise IllegalTransitionError(error_data, status=e.code)
        except (GuardBlockedError, IllegalTransitionError):
            raise
        except Exception:
            message = str(e)
            details = None
        raise DashClawError(message, status=e.code, details=details)

    def _is_restrictive_decision(self, decision):
        # 'allow_contained' is deliberately NOT restrictive here: it means the
        # server let the act proceed (held for operator promote/discard
        # afterward), not that run_governed/execution should pause. The SDK
        # never adds the 'allow_contained' capability itself, so a caller that
        # does not opt in receives 'require_approval' before this check.
        return isinstance(decision, dict) and decision.get("decision") in ["block", "require_approval"]

    def _build_guard_context(self, action_def):
        return {
            "action_type": action_def.get("action_type"),
            "risk_score": action_def.get("risk_score"),
            "systems_touched": action_def.get("systems_touched"),
            "reversible": action_def.get("reversible"),
            "declared_goal": action_def.get("declared_goal"),
            "agent_id": self.agent_id,
        }

    # --- Category 1: Decision Recording ---

    def _sign_payload(self, payload):
        """Sign payload using RSASSA-PKCS1-v1_5 (PKCS#1 v1.5) + SHA-256."""
        if not self.private_key:
            return None
        
        try:
            from cryptography.hazmat.primitives import hashes
            from cryptography.hazmat.primitives.asymmetric import padding
            
            # Canonical JSON: stable bytes (no whitespace, sorted keys) so server verification is deterministic.
            data = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            signature = self.private_key.sign(
                data,
                padding.PKCS1v15(), # Matches RSASSA-PKCS1-v1_5 used in JS SDK
                hashes.SHA256()
            )
            return base64.b64encode(signature).decode("utf-8")
        except ImportError:
            print("[DashClaw] Warning: 'cryptography' library missing. Signatures will be skipped.")
            return None
        except Exception as e:
            print(f"[DashClaw] Failed to sign action: {str(e)}")
            return None

    def create_action(self, action_type, declared_goal, session_id=None, **kwargs):
        """I am attempting X.

        Non-fabrication (optional): pass ``content`` (the outbound text) and
        ``source_of_truth`` ({"allowedFacts": [...], "requiredFacts": [...],
        "forbiddenPatterns"?: [...], "extract"?: {...}}) to have a
        ``non_fabrication`` guard policy verify the content before the action
        proceeds. A violation blocks the action or routes it to approval and is
        recorded with a signed receipt in the decision ledger.

        Optional ``session_id``: pass the id from ``create_session()`` to link
        this action to a session via the Direct path (exact attribution). When
        omitted, the server falls back to time-window correlation by agent_id.
        """
        payload = {
            # Approvals lifecycle: same wait-window declaration as guard(),
            # for actions created directly as pending_approval (kwargs win).
            "approval_wait_seconds": 300,
            "action_type": action_type,
            "declared_goal": declared_goal,
            "agent_id": self.agent_id,
            **kwargs
        }
        if payload.get("act"):
            payload["act"] = _bind_act(payload["act"], self.api_key)
        if session_id is not None:
            payload["session_id"] = session_id

        # Auto-derive an idempotency key when the caller didn't supply one
        # (explicit key always wins) so a blind retry returns the original
        # row instead of duplicating the ledger. The hour bucket scopes
        # content-identical actions: a retry seconds later dedupes; the same
        # logical goal re-run much later is a new action. Mirrors
        # sdk/dashclaw.js createAction.
        if not payload.get("idempotency_key"):
            payload["idempotency_key"] = self.derive_idempotency_key({
                "agent_id": payload.get("agent_id") or "",
                "action_type": payload.get("action_type") or "",
                "declared_goal": payload.get("declared_goal") or "",
                "session_id": payload.get("session_id") or "",
                "ts_bucket": int(time.time() // 3600),
                **_act_retry_part(payload),
            })

        # guard_mode pre-check: these constructor options were previously
        # accepted, validated, documented — and never read again, so
        # guard_mode="enforce" / hitl_mode="wait" silently governed nothing
        # (the README's own HITL example was a no-op). Enforced here now.
        self._guard_check(payload)

        # Identity Verification: Sign the payload if a private key is available.
        signature = self._sign_payload(payload)
        if signature:
            payload["_signature"] = signature

        result = self._request("/api/actions", "POST", json=payload)

        # hitl_mode="wait": physically hold the agent at the approval gate.
        # wait_for_approval raises ApprovalDeniedError on deny and TimeoutError
        # on timeout — exactly the contract the README documents.
        if self.hitl_mode == "wait" and isinstance(result, dict):
            action = result.get("action") or {}
            action_id = result.get("action_id") or action.get("action_id")
            if action.get("status") == "pending_approval" and action_id:
                approved = self.wait_for_approval(action_id)
                if isinstance(approved, dict):
                    result = {**result, "action": approved}
        return result

    # Fields worth forwarding to the guard pre-check (mirrors the legacy Node
    # SDK's _guardCheck context).
    _GUARD_CONTEXT_FIELDS = (
        "action_type", "declared_goal", "risk_score", "systems_touched",
        "reversible", "target", "write_paths", "content", "source_of_truth", "act",
    )

    def _guard_check(self, payload):
        """Pre-flight guard evaluation for create_action, per guard_mode.

        off     — no pre-check (the server still evaluates guard on POST
                  /api/actions; a block there raises via the 403 response).
        warn    — evaluate and print warnings/blocks, never stop the action.
        enforce — evaluate; a block decision raises GuardBlockedError, and a
                  FAILED guard call raises too (fail closed): proceeding when
                  the guard cannot answer would silently drop enforcement.
        """
        if self.guard_mode == "off":
            return
        context = {k: payload[k] for k in self._GUARD_CONTEXT_FIELDS if payload.get(k) is not None}
        context["agent_id"] = payload.get("agent_id", self.agent_id)
        try:
            decision = self.guard(context)
        except Exception as e:
            if self.guard_mode == "enforce":
                raise DashClawError(
                    f"Guard check failed and guard_mode='enforce' — refusing to proceed ungoverned: {e}"
                )
            print(f"[DashClaw] Guard check failed (guard_mode='warn', proceeding): {e}")
            return
        if self.guard_callback:
            try:
                self.guard_callback(decision)
            except Exception as cb_err:
                print(f"[DashClaw] guard_callback raised: {cb_err}")
        is_blocked = decision.get("decision") == "block"
        warnings_list = decision.get("warnings") or []
        if warnings_list:
            print(f"[DashClaw] Guard warnings: {'; '.join(str(w) for w in warnings_list)}")
        if is_blocked:
            if self.guard_mode == "enforce":
                raise GuardBlockedError(decision)
            print(f"[DashClaw] Guard would block (guard_mode='warn', proceeding): {decision.get('reason')}")

    def record_assumption(self, assumption):
        """Record what the agent believed to be true when making a decision.

        .. deprecated::
            Use :meth:`register_assumption` instead. Both methods POST to the
            same endpoint; ``register_assumption`` is the canonical form.
        """
        warnings.warn(
            "record_assumption is deprecated; use register_assumption",
            DeprecationWarning,
            stacklevel=2,
        )
        return self._request("/api/assumptions", "POST", json=assumption)

    def _connect_sse(self, action_id, timeout):
        """
        Connect to the SSE stream and listen for action.updated events.
        Returns the matching action data or None on failure (triggers polling fallback).
        """
        resp = self._open_sse_stream(timeout)
        if resp is None:
            return None

        try:
            return self._listen_for_action_update(resp, action_id, timeout)
        finally:
            try:
                resp.close()
            except Exception:
                pass

    def _open_sse_stream(self, timeout):
        url = f"{self.base_url}/api/stream"
        headers = {
            "x-api-key": self.api_key,
            "Accept": "text/event-stream",
            "Cache-Control": "no-cache",
        }
        if self.auth_token:
            headers["Authorization"] = f"Bearer {self.auth_token}"
        req = urllib.request.Request(url, headers=headers)

        try:
            return urllib.request.urlopen(req, timeout=timeout)
        except Exception:
            return None

    def _read_sse_chunk(self, resp):
        try:
            chunk = resp.read(4096)
        except Exception:
            return None
        if not chunk:
            return None
        return chunk.decode("utf-8", errors="replace")

    def _listen_for_action_update(self, resp, action_id, timeout):
        buffer = ""
        state = {"event": None, "data": ""}
        start_time = time.time()

        while (time.time() - start_time) < timeout:
            chunk = self._read_sse_chunk(resp)
            if chunk is None:
                return None

            buffer += chunk
            lines = buffer.split("\n")
            buffer = lines.pop()

            for line in lines:
                match = self._consume_sse_line(line, state, action_id)
                if match is not None:
                    return match

        return None

    def _consume_sse_line(self, line, state, action_id):
        """Feed one SSE line into the parse state; return the matching event payload, if any."""
        if line.startswith("id: ") or line.startswith(":"):
            return None  # id lines unused; ":" = SSE comment (heartbeat)
        if line.startswith("event: "):
            state["event"] = line[7:].strip()
            return None
        if line.startswith("data: "):
            state["data"] += line[6:]
            return None
        if line != "":
            return None

        # Blank line: dispatch the buffered event, then reset.
        match = None
        if state["event"] == "action.updated" and state["data"]:
            match = self._parse_action_update(state["data"], action_id)
        state["event"] = None
        state["data"] = ""
        return match

    def _parse_action_update(self, raw_data, action_id):
        try:
            data = json.loads(raw_data)
            if data.get("action_id") == action_id:
                return data
        except Exception:
            pass
        return None

    def _left_pending_without_approval(self, was_pending, action):
        return was_pending and action.get("status") != "pending_approval"

    def _is_running_before_pending(self, was_pending, action):
        return not was_pending and action.get("status") == "running"

    def _evaluate_wait_for_approval_action(self, action_id, res, was_pending=False):
        action = res.get("action", {}) if isinstance(res, dict) else {}

        if action.get("status") == "pending_approval":
            was_pending = True

        if action.get("approved_by"):
            print(f"[DashClaw] Action {action_id} approved by operator: {action.get('approved_by')}")
            return res, was_pending

        if action.get("status") in ["failed", "cancelled"]:
            raise ApprovalDeniedError(
                _denial_message(action),
                decision=action.get("status")
            )

        # Approvals lifecycle (roadmap v2.3): the server expired the approval —
        # it can no longer release anything. Terminal; `decision` distinguishes
        # it from an operator denial.
        if action.get("status") == "expired":
            raise ApprovalDeniedError(
                _denial_message(action),
                decision="expired"
            )

        if self._left_pending_without_approval(was_pending, action):
            raise DashClawError(
                f"Action {action_id} left pending_approval state without explicit approval metadata (Status: {action.get('status')})"
            )

        if self._is_running_before_pending(was_pending, action):
            return res, was_pending

        return None, was_pending

    def _wait_for_approval_via_sse(self, action_id, timeout, start_time):
        """Try the SSE fast path. Returns (resolved, value); raises ApprovalDeniedError on denial."""
        remaining = timeout - (time.time() - start_time)
        if remaining <= 0:
            return False, None

        sse_data = self._connect_sse(action_id, remaining)
        if sse_data is None:
            return False, None

        if sse_data.get("approved_by"):
            return True, self.get_action(action_id)

        if sse_data.get("status") in ["failed", "cancelled"]:
            raise ApprovalDeniedError(
                _denial_message(sse_data),
                decision=sse_data.get("status")
            )

        if sse_data.get("status") == "expired":
            raise ApprovalDeniedError(
                _denial_message(sse_data),
                decision="expired"
            )

        return False, None

    def _poll_for_approval(self, action_id, interval, deadline):
        was_pending = False
        res = self.get_action(action_id)
        resolved, was_pending = self._evaluate_wait_for_approval_action(action_id, res, was_pending)
        if resolved is not None:
            return resolved

        while time.time() < deadline:
            if interval > 0:
                time.sleep(interval)

            res = self.get_action(action_id)
            resolved, was_pending = self._evaluate_wait_for_approval_action(action_id, res, was_pending)
            if resolved is not None:
                return resolved

        raise TimeoutError(f"[DashClaw] Timed out waiting for approval of action {action_id}")

    def wait_for_approval(self, action_id, timeout=300, interval=5):
        """Wait for approval using SSE plus concurrent authoritative polling."""
        start_time = time.time()
        deadline = start_time + timeout
        events = queue.Queue()

        def listen():
            try:
                events.put(("sse", self._connect_sse(action_id, timeout)))
            except Exception as error:
                events.put(("error", error))

        threading.Thread(target=listen, daemon=True).start()
        was_pending = False
        poll_interval = max(float(interval), 0.01)

        while time.time() < deadline:
            try:
                kind, value = events.get_nowait()
            except queue.Empty:
                kind, value = None, None

            if kind == "sse" and value is not None:
                if value.get("approved_by"):
                    return self.get_action(action_id)
                if value.get("status") in ["failed", "cancelled", "expired"]:
                    raise ApprovalDeniedError(_denial_message(value), decision=value.get("status"))

            result = self.get_action(action_id)
            resolved, was_pending = self._evaluate_wait_for_approval_action(
                action_id, result, was_pending
            )
            if resolved is not None:
                return resolved

            remaining = deadline - time.time()
            if remaining <= 0:
                break
            try:
                kind, value = events.get(timeout=min(poll_interval, remaining))
                if kind == "sse" and value is not None:
                    if value.get("approved_by"):
                        return self.get_action(action_id)
                    if value.get("status") in ["failed", "cancelled", "expired"]:
                        raise ApprovalDeniedError(_denial_message(value), decision=value.get("status"))
            except queue.Empty:
                pass

        raise TimeoutError(f"[DashClaw] Timed out waiting for approval of action {action_id}")

    def update_outcome(self, action_id, status=None, **kwargs):
        """Update the outcome of an action."""
        if isinstance(status, dict):
            payload = dict(status)
            payload.update(kwargs)
        else:
            payload = {"status": status, **kwargs}
            
        if "timestamp_end" not in payload:
            payload["timestamp_end"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        return self._request(f"/api/actions/{action_id}", method="PATCH", body=_scrub_outcome(payload))

    def get_actions(self, **filters):
        query = urllib.parse.urlencode({k: v for k, v in filters.items() if v is not None})
        path = f"/api/actions?{query}" if query else "/api/actions"
        return self._request(path)

    def get_action(self, action_id):
        return self._request(f"/api/actions/{action_id}")

    def get_action_trace(self, action_id):
        return self._request(f"/api/actions/{action_id}/trace")

    # --- Category 12: Approvals ---

    def approve_action(self, action_id, decision, reasoning=None):
        if decision not in ["allow", "deny"]:
            raise ValueError("decision must be either 'allow' or 'deny'")

        payload = {"decision": decision}
        if reasoning is not None:
            payload["reasoning"] = reasoning

        return self._request(f"/api/actions/{action_id}/approve", method="POST", body=payload)

    def get_pending_approvals(self, limit=20, offset=0):
        return self.get_actions(status="pending_approval", limit=limit, offset=offset)

    # --- Containment Verdicts (RFC 2026-07-06) ---
    # This SDK never adds the allow_contained capability itself, so a caller
    # that does not opt in cannot receive that verdict (the server negotiates
    # it down to require_approval). These helpers manage rows that reached
    # awaiting_promotion through an opted-in caller or the dashboard.

    def resolve_containment(self, action_id, verdict):
        """Operator verdict on a contained action awaiting promotion (admin
        credential required).

        verdict: "promote" | "discard". Response is
        {"action": {...}, "promotion_action_id": "..."} on promote,
        {"action": {...}} on discard; "action" is the full action row on
        every path, and "reissued": True marks a re-promote of an
        already-promoted action (grant re-stamp or fresh mint).
        """
        if verdict not in ("promote", "discard"):
            raise ValueError("verdict must be either 'promote' or 'discard'")
        return self._request(f"/api/actions/{action_id}/containment", method="POST", body={"verdict": verdict})

    def list_contained(self, status="awaiting_promotion", limit=None):
        """List actions by containment status (default: awaiting_promotion).

        Rows are enriched with batched evidence state:
        "containment_has_evidence" (a patch artifact exists) and
        "containment_evidence_ref" (the ref the newest captured diff
        describes).
        """
        return self.get_actions(containment_status=status, limit=limit)

    def _record_tracked_failure(self, action_id, start_time, error):
        duration_ms = int((time.time() - start_time) * 1000)
        try:
            self.update_outcome(action_id, status="failed", duration_ms=duration_ms, error_message=str(error))
        except Exception as outcome_err:
            warnings.warn(f"[DashClaw] Failed to close action {action_id}: {outcome_err}")

    @contextmanager
    def track(self, action_type, declared_goal, **kwargs):
        start_time = time.time()
        res = self.create_action(action_type, declared_goal, **kwargs)
        action_id = res.get("action_id")

        try:
            yield {"action_id": action_id}
            duration_ms = int((time.time() - start_time) * 1000)
            self.update_outcome(action_id, status="completed", duration_ms=duration_ms)
        except Exception as e:
            self._record_tracked_failure(action_id, start_time, e)
            raise

    # --- Category 2: Decision Integrity (Assumptions) ---

    def register_assumption(self, action_id, assumption=None, **kwargs):
        """Register assumptions underlying a decision."""
        if isinstance(action_id, dict) and assumption is None:
            payload = action_id
        else:
            payload = {
                "action_id": action_id,
                "assumption": assumption,
                **kwargs
            }
        return self._request("/api/assumptions", "POST", json=payload)

    def get_assumption(self, assumption_id):
        return self._request(f"/api/assumptions/{assumption_id}")

    def validate_assumption(self, assumption_id, validated, invalidated_reason=None):
        payload = {"validated": validated}
        if invalidated_reason:
            payload["invalidated_reason"] = invalidated_reason
        return self._request(f"/api/assumptions/{assumption_id}", method="PATCH", body=payload)

    # --- Category 3: Decision Integrity Signals ---

    def get_signals(self):
        """Get current decision integrity signals. Returns autonomy breaches, logic drift, and governance violations."""
        return self._request("/api/signals")

    # --- Security Scanning ---

    def scan_prompt_injection(self, text, source=None):
        """Scan text for prompt injection attacks (role overrides, delimiter injection, etc.)."""
        payload = {"text": text, "agent_id": self.agent_id}
        if source is not None:
            payload["source"] = source
        return self._request("/api/security/prompt-injection", method="POST", body=payload)

    # --- Category 11: Action Context ---

    @contextmanager
    def action_context(self, action_id):
        """Context manager that auto-tags assumptions and outcome updates with action_id.

        Usage:
            with claw.action_context("act_123") as ctx:
                ctx.record_assumption({"assumption": "Staging is clear"})
                ctx.update_outcome(status="completed")
        """
        class _ActionContext:
            def __init__(ctx_self):
                ctx_self.action_id = action_id

            def record_assumption(ctx_self, assumption):
                if isinstance(assumption, dict):
                    assumption = {**assumption, "action_id": action_id}
                return self.record_assumption(assumption)

            def update_outcome(ctx_self, status=None, **kwargs):
                return self.update_outcome(action_id, status=status, **kwargs)

        yield _ActionContext()

    # --- Category 13: Policy Enforcement (Guard) ---

    def guard(self, context, record=False):
        """Can I do X?

        Returns a guard decision dict with at minimum:
            decision         : 'allow' | 'block' | 'require_approval' | 'warn'
                              | 'allow_contained'
            reason           : str | None
            signals          : list[str]
            verification_status : 'verified' | 'unverified' | 'expired'
                                | 'failed' | 'unknown_issuer'
            agent_id         : str | None  (JWT sub when verified, else body value)
            agent_name       : str | None
            containment      : {"status": "contained", "basis": str} | None

        'allow_contained' (Containment Verdicts, RFC 2026-07-06): a provably
        file-scoped act the server will let proceed but hold for operator
        promote/discard via `resolve_containment` — ONLY when the caller
        declared `client_capabilities: ["allow_contained"]` in the guard
        context. This SDK never adds that capability itself, so a caller that
        does not opt in receives 'require_approval' in its place (version skew
        only tightens). When present, `containment`
        carries the eligibility basis.

        Phase 2 (#104): pass `auth_token` to the constructor to attach a JWT
        bearer token; the server verifies it via JWKS and the JWT sub claim
        overrides `agent_id` in the audit record on success. See
        docs/agent-identity.md.

        Stated confidence (optional): include ``confidence`` — your honest
        0-100 integer, stated BEFORE acting, that this action completes
        without a human stepping in. It is stored on the action record the
        guard call creates and scored against the real outcome on /decisions
        (Predicted vs actual); it never affects the decision. Omit it rather
        than guess — exactly 50 is the column default and reads as
        "unstated", and an unusable value is dropped rather than rejected.

        Non-fabrication (optional): include ``content`` (outbound text) and
        ``source_of_truth`` in the context to have a ``non_fabrication`` policy
        verify the content; the decision carries a signed, re-verifiable receipt
        under ``non_fabrication``.

        ``record`` (default False): pass True to add ``?record=true``, which
        also creates the action record in this same request (the response
        then carries ``recorded`` and ``action_id``) — used by
        ``run_governed`` to fold guard+create_action into one HTTP call.
        """
        payload = {
            # Approvals lifecycle: declare the wait window this client will
            # poll if the decision is require_approval, so the pending row
            # gets a truthful approval_expires_at stamp. Matches the
            # wait_for_approval default (300s); context value wins.
            "approval_wait_seconds": 300,
            **context,
            "agent_id": context.get("agent_id", self.agent_id),
        }
        if payload.get("act"):
            payload["act"] = _bind_act(payload["act"], self.api_key)
        # Phase 1 parity with Node SDK: include agent_name from the constructor
        # for audit attribution if the caller didn't supply one in `context`.
        if context.get("agent_name") is None and self.agent_name:
            payload["agent_name"] = self.agent_name
        # Match create_action retry identity without changing evaluation-only
        # calls or overriding an explicit caller key.
        if record and not payload.get("idempotency_key"):
            payload["idempotency_key"] = self.derive_idempotency_key({
                "agent_id": payload.get("agent_id") or "",
                "action_type": payload.get("action_type") or "",
                "declared_goal": payload.get("declared_goal") or "",
                "session_id": payload.get("session_id") or "",
                "ts_bucket": int(time.time() // 3600),
                **_act_retry_part(payload),
            })
        params = {"record": "true"} if record else None
        return self._request("/api/guard", "POST", json=payload, params=params)

    def run_governed(self, act, params, fn):
        """Evidence-first guard: one call that runs the full governance loop
        with `act` attached, so the server classifies it and folds the
        derived risk in rather than trusting a self-declared action_type.
        Node parity: sdk/dashclaw.js runGoverned. See
        docs/superpowers/specs/2026-07-05-evidence-first-guard.md.

        guard(with act) -> optional create_action -> approval -> protocol-1
        execution claim -> fn() -> outcome.
        Minimal inputs use record=True to combine guard and recording. Richer
        fields, signing, configured guard/HITL modes, or a server that did not
        record use create_action. Either response can require approval.

        ``act``: {"kind": "shell"|"http"|"sql"|"file", ...} — see the wire
        contract. Scrubbed client-side before send.
        ``params``: context/action fields (action_type, declared_goal,
        risk_score, ...). ``wait`` (default True) controls whether to block
        on a pending approval; pass ``wait=False`` to get an
        ApprovalPendingError instead of blocking — the governed work is
        never run while the approval is pending. Set ``approval_window_seconds``
        to park a pending action for explicit resumption with current intent.
        ``fn``: zero-arg callable — the real work to run once guard/approval
        clears.

        Raises GuardBlockedError when guard blocks the action,
        ApprovalDeniedError when an operator denies the pending approval,
        ApprovalPendingError when the action needs approval and
        ``wait=False`` was passed (fn() was not executed),
        ExecutionClaimError when the server does not confirm the exact
        one-shot claim (fn() was not executed), and OutcomeConfirmationError
        when fn() succeeds but completion reporting is not confirmed.
        """
        context = dict(params or {})
        wait = context.pop("wait", None)
        durable = "approval_window_seconds" in context
        if durable and wait is True:
            raise ValueError("Durable approvals park the work. Use resume_governed to execute after approval.")
        scrubbed_act = _scrub_durable_act(act, self.api_key) if durable else _bind_act(act, self.api_key)
        capabilities = context.get("client_capabilities")
        capabilities = list(capabilities) if isinstance(capabilities, list) else []
        if "execution_claims" not in capabilities:
            capabilities.append("execution_claims")
        guard_context = {
            **context,
            "act": scrubbed_act,
            "client_capabilities": capabilities,
        }

        # In-guard recording does not preserve richer action metadata or run
        # create_action's signing and configured guard/HITL behavior.
        record_fields = {
            "action_type", "declared_goal", "risk_score", "agent_name", "systems_touched",
            "reversible", "target", "content", "source_of_truth", "intel", "tool",
            "write_paths", "trigger", "swarm_id", "idempotency_key",
            "approval_wait_seconds", "approval_window_seconds", "client_capabilities",
            "metadata", "confidence", "task_id",
        }
        record = (context.keys() <= record_fields and self.private_key is None
                  and self.guard_mode == "off" and self.hitl_mode == "off")
        if durable and not record:
            raise ValueError("Durable approvals require guard-recordable fields and guard-only recording.")
        decision = self.guard(guard_context, record=record)
        if decision.get("decision") == "block":
            raise GuardBlockedError(decision)

        action_id = decision.get("action_id")
        requires_approval = decision.get("decision") == "require_approval"
        if decision.get("strict_execution_claim") is True and (
            not record or decision.get("recorded") is not True or not action_id
        ):
            raise DashClawError("Strict execution requires a recorded guard action.")
        if durable:
            if decision.get("recorded") is not True or not action_id:
                raise DashClawError("DashClaw did not confirm the durable guard record.")
            if requires_approval:
                expires_at = decision.get("approval_expires_at")
                if decision.get("approval_mode") != "durable" or not expires_at:
                    raise DashClawError("DashClaw did not confirm the durable approval deadline.")
                raise ApprovalPendingError(action_id, expires_at)
            if decision.get("decision") not in {"allow", "warn"}:
                raise GuardBlockedError(decision)
        if not record or decision.get("recorded") is not True or not action_id:
            # Server didn't record the action on the guard call — fall back
            # to the compatible two-call recording path. Governed execution
            # still requires the protocol-1 claim endpoint below.
            action_type = context.get("action_type")
            declared_goal = context.get("declared_goal")
            extra = {k: v for k, v in context.items() if k not in ("action_type", "declared_goal")}
            result = self.create_action(action_type, declared_goal, act=scrubbed_act, **extra)
            action_id = result.get("action_id")
            requires_approval = requires_approval or (result.get("action") or {}).get("status") == "pending_approval"

        if requires_approval:
            # wait=False must not become a silent approval bypass: the previous
            # behavior fell through and executed fn() with the approval still
            # pending. Fail loud instead; the caller polls and re-runs.
            if wait is False:
                raise ApprovalPendingError(action_id)
            self.wait_for_approval(action_id)

        self.claim_execution(action_id, scrubbed_act)
        return self._run_claimed(action_id, fn)

    def resume_governed(self, action_id, act, context, fn):
        """Resume a durable request with the caller's current intent and exact act."""
        scrubbed_act = _scrub_durable_act(act, self.api_key)
        action = self.get_action(action_id).get("action") or {}
        if action.get("action_id") != action_id or action.get("approval_mode") != "durable":
            raise DashClawError(f"Action {action_id} is not a confirmed durable approval request.")
        status = action.get("status")
        expires_at = action.get("approval_expires_at")
        if status == "pending_approval" and expires_at:
            raise ApprovalPendingError(action_id, expires_at)
        if status != "running" or not action.get("approved_by"):
            if status in {"failed", "cancelled", "expired"}:
                raise ApprovalDeniedError(_denial_message(action), decision=status)
            raise DashClawError(f"Action {action_id} is not executable (status: {status}).")

        guard_context = dict(context)
        capabilities = guard_context.get("client_capabilities")
        capabilities = list(capabilities) if isinstance(capabilities, list) else []
        if "execution_claims" not in capabilities:
            capabilities.append("execution_claims")
        guard_context["client_capabilities"] = capabilities
        self.claim_execution(action_id, scrubbed_act, guard_context)
        return self._run_claimed(action_id, fn)

    def _run_claimed(self, action_id, fn):
        try:
            value = fn()
        except Exception as e:
            try:
                self.report_action_outcome(action_id, "failed", error_message=str(e))
            except Exception as report_error:
                e.outcome_report_error = report_error
                e.action_id = getattr(e, "action_id", action_id)
            raise

        try:
            self.report_action_outcome(action_id, "completed")
        except Exception as error:
            raise OutcomeConfirmationError(action_id) from error
        return value

    def claim_execution(self, action_id, act, guard_context=None):
        """Claim one execution attempt; never retry an uncertain claim."""
        attempt_id = str(uuid.uuid4())
        payload = {
            "claim_execution": True,
            "attempt_id": attempt_id,
            "agent_id": self.agent_id,
            "act": _bind_act(act, self.api_key),
        }
        if guard_context is not None:
            payload["guard_context"] = guard_context
        try:
            response = self._request(
                f"/api/actions/{action_id}", method="PATCH", body=payload
            )
        except Exception as error:
            upgrade = (
                " The server does not support required execution claims; upgrade DashClaw before running this callback."
                if getattr(error, "status", None) == 404 else ""
            )
            raise ExecutionClaimError(
                action_id,
                attempt_id,
                f"Execution claim for action {action_id} was not confirmed.{upgrade} "
                "Reconcile the action before retrying.",
            ) from error

        if not (
            isinstance(response, dict)
            and response.get("claimed") is True
            and response.get("action_id") == action_id
            and response.get("attempt_id") == attempt_id
            and (guard_context is None or response.get("approval_mode") == "durable")
        ):
            raise ExecutionClaimError(
                action_id,
                attempt_id,
                f"Execution claim for action {action_id} returned an invalid confirmation. "
                "Reconcile the action before retrying.",
            )
        return response

    def get_guard_decisions(self, decision=None, limit=20, offset=0, agent_id=None):
        params = {
            "agent_id": agent_id or self.agent_id,
            "limit": limit,
            "offset": offset,
        }
        if decision:
            params["decision"] = decision
        query = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        return self._request(f"/api/guard?{query}")

    # --- Category 14: Webhooks ---

    def get_webhooks(self):
        return self._request("/api/webhooks")

    def create_webhook(self, url, events=None):
        payload = {"url": url}
        if events is not None:
            payload["events"] = events
        return self._request("/api/webhooks", method="POST", body=payload)

    def delete_webhook(self, webhook_id):
        webhook_id = urllib.parse.quote(str(webhook_id), safe="")
        return self._request(f"/api/webhooks?id={webhook_id}", method="DELETE")

    def test_webhook(self, webhook_id):
        return self._request(f"/api/webhooks/{webhook_id}/test", method="POST")

    def get_webhook_deliveries(self, webhook_id):
        return self._request(f"/api/webhooks/{webhook_id}/deliveries")

    # --- Category 14: Policy Testing ---

    def test_policies(self):
        """Run guardrails tests against all active policies."""
        return self._request("/api/policies/test", method="POST", body={
            "agent_id": self.agent_id,
        })

    def get_proof_report(self, format="json"):
        """Generate a compliance proof report from active policies."""
        params = {"format": format} if format else {}
        query = urllib.parse.urlencode(params)
        return self._request(f"/api/policies/proof?{query}")

    def import_policies(self, pack=None, yaml=None):
        """Import a policy pack or raw YAML. Requires admin role."""
        payload = {}
        if pack is not None:
            payload["pack"] = pack
        if yaml is not None:
            payload["yaml"] = yaml
        return self._request("/api/policies/import", method="POST", body=payload)

    def create_delegation_constraint(self, rules, name=None, agent_ids=None):
        """POST /api/policies — Create a delegation_constraint policy: cap what a
        composed subagent (parent:child identity) may do. Thin wrapper over the
        policy-create endpoint so attenuation has a first-class verb.
        rules: { parent?, child_types?, max_risk_score?, allowed_action_types?,
            blocked_action_types?, blocked_path_globs?, max_depth?,
            escalate_action?, require_verified_parent? }
        """
        payload = {
            "name": name or "Delegation constraint",
            "policy_type": "delegation_constraint",
            "rules": rules,
            "active": True,
        }
        if agent_ids is not None:
            payload["agent_ids"] = agent_ids
        return self._request("/api/policies", "POST", json=payload)

    # --- Agent Pairing ---

    def create_pairing(self, public_key_pem, algorithm="RSASSA-PKCS1-v1_5", agent_name=None):
        """Create an agent pairing request."""
        payload = {
            "agent_id": self.agent_id,
            "agent_name": agent_name or self.agent_name,
            "public_key": public_key_pem,
            "algorithm": algorithm,
        }
        return self._request("/api/pairings", method="POST", body=payload)

    def create_pairing_from_private_jwk(self, private_jwk, agent_name=None):
        """Derive a public PEM from a private JWK dict and create a pairing request.
        Requires the 'cryptography' package (pip install cryptography).
        """
        try:
            from cryptography.hazmat.primitives.serialization import (
                Encoding, PublicFormat, load_der_private_key
            )
            from cryptography.hazmat.primitives.asymmetric.rsa import RSAPrivateKey
            import json as json_mod

            # cryptography can load JWK via the jwcrypto or manually; use DER round-trip
            # The simplest path: serialize JWK -> PEM via cryptography's JWT support isn't
            # built-in, so use the private key object if already provided, else try jwcrypto.
            try:
                from jwcrypto import jwk as jwcrypto_jwk
                key = jwcrypto_jwk.JWK(**private_jwk)
                public_pem = key.export_to_pem(private_key=False, password=None).decode("utf-8")
            except ImportError:
                # Fallback: try loading via cryptography's hazmat directly from JWK components
                from cryptography.hazmat.primitives.asymmetric.rsa import (
                    RSAPrivateNumbers, RSAPublicNumbers, rsa_crt_iqmp, rsa_crt_dmp1, rsa_crt_dmq1
                )
                from cryptography.hazmat.backends import default_backend

                def b64url_to_int(s):
                    import base64
                    padded = s + '=' * (4 - len(s) % 4)
                    return int.from_bytes(base64.urlsafe_b64decode(padded), 'big')

                n = b64url_to_int(private_jwk['n'])
                e = b64url_to_int(private_jwk['e'])
                d = b64url_to_int(private_jwk['d'])
                p = b64url_to_int(private_jwk['p'])
                q = b64url_to_int(private_jwk['q'])
                dp = b64url_to_int(private_jwk.get('dp') or private_jwk.get('dmp1'))
                dq = b64url_to_int(private_jwk.get('dq') or private_jwk.get('dmq1'))
                qi = b64url_to_int(private_jwk.get('qi') or private_jwk.get('iqmp'))

                pub_numbers = RSAPublicNumbers(e, n)
                priv_numbers = RSAPrivateNumbers(p, q, d, dp, dq, qi, pub_numbers)
                private_key = priv_numbers.private_key(default_backend())
                public_pem = private_key.public_key().public_bytes(
                    Encoding.PEM, PublicFormat.SubjectPublicKeyInfo
                ).decode("utf-8")

        except Exception as e:
            raise DashClawError(f"create_pairing_from_private_jwk failed: {e}")

        return self.create_pairing(public_pem, agent_name=agent_name)

    def wait_for_pairing(self, pairing_id, timeout=300, interval=2):
        """Poll a pairing until it is approved or expired."""
        pairing_id_enc = urllib.parse.quote(str(pairing_id), safe="")
        start = time.time()
        while (time.time() - start) < timeout:
            res = self._request(f"/api/pairings/{pairing_id_enc}")
            pairing = res.get("pairing", {})
            if pairing.get("status") == "approved":
                return pairing
            if pairing.get("status") == "expired":
                raise DashClawError("Pairing expired")
            time.sleep(interval)
        raise TimeoutError("Timed out waiting for pairing approval")

    def get_pairing(self, pairing_id):
        """Get a pairing request by ID."""
        pairing_id_enc = urllib.parse.quote(str(pairing_id), safe="")
        return self._request(f"/api/pairings/{pairing_id_enc}")

    # --- Identity Binding ---

    def register_identity(self, agent_id, public_key, algorithm="RSASSA-PKCS1-v1_5"):
        """Register or update an agent's public key. Requires admin API key."""
        payload = {"agent_id": agent_id, "public_key": public_key, "algorithm": algorithm}
        return self._request("/api/identities", method="POST", body=payload)

    def get_identities(self):
        """List all registered agent identities for this org."""
        return self._request("/api/identities")

    # --- Organization Management ---

    def get_org(self):
        """Get the current organization's details. Requires admin API key."""
        return self._request("/api/orgs")

    def create_org(self, name, slug):
        """Create a new organization with an initial admin API key."""
        return self._request("/api/orgs", method="POST", body={"name": name, "slug": slug})

    def get_org_by_id(self, org_id):
        """Get organization details by ID. Requires admin API key."""
        org_id_enc = urllib.parse.quote(str(org_id), safe="")
        return self._request(f"/api/orgs/{org_id_enc}")

    def update_org(self, org_id, **updates):
        """Update organization details. Requires admin API key."""
        org_id_enc = urllib.parse.quote(str(org_id), safe="")
        return self._request(f"/api/orgs/{org_id_enc}", method="PATCH", body=updates)

    def get_org_keys(self, org_id):
        """List API keys for an organization. Requires admin API key."""
        org_id_enc = urllib.parse.quote(str(org_id), safe="")
        return self._request(f"/api/orgs/{org_id_enc}/keys")

    # --- Activity Logs ---

    def get_activity_logs(self, **filters):
        """Get activity/audit logs for the organization."""
        query = urllib.parse.urlencode({k: v for k, v in filters.items() if v is not None})
        path = f"/api/activity?{query}" if query else "/api/activity"
        return self._request(path)

    # --- Session Lifecycle ----------------------------------

    def create_session(self, workspace=None, branch=None):
        """Create a new agent session for lifecycle tracking."""
        payload = {"agent_id": self.agent_id}
        if workspace is not None:
            payload["workspace"] = workspace
        if branch is not None:
            payload["branch"] = branch
        return self._request("/api/sessions", "POST", json=payload)

    def get_session(self, session_id):
        """Get a session by ID."""
        return self._request(f"/api/sessions/{session_id}", "GET")

    def update_session(self, session_id, **updates):
        """Update session state. Fields: status, green_level, branch_freshness, commits_behind, blocked_reason."""
        return self._request(f"/api/sessions/{session_id}", "PATCH", json=updates)

    def list_sessions(self, agent_id=None, status=None, limit=50):
        """List sessions with optional filters."""
        params = {}
        if agent_id is not None:
            params["agent_id"] = agent_id
        if status is not None:
            params["status"] = status
        if limit is not None:
            params["limit"] = limit
        return self._request("/api/sessions", "GET", params=params)

    def get_session_events(self, session_id):
        """Get the event log for a session."""
        return self._request(f"/api/sessions/{session_id}/events", "GET")

    # --- Execution Studio: Execution Graph ----------------

    def get_action_graph(self, action_id):
        """Read-only execution graph (nodes + edges) for an action."""
        return self._request(f"/api/actions/{action_id}/graph", "GET")

    # --- Durable execution finality -----------------------
    # See docs/architecture/durable-execution-finality.md

    def report_action_outcome(self, action_id, status, summary=None, error_message=None, progress=None):
        """Record the terminal outcome of an approved action.

        Status must be one of ``completed``, ``partial``, or ``failed``.
        ``error_message`` is required when ``status='failed'``.
        ``progress`` (dict) is required when ``status='partial'``.

        Raises a 409 error (DashClawError with .status == 409) if the outcome
        is already set — inspect the response body for ``current_status``.
        """
        payload = {"status": status}
        if summary is not None:
            payload["summary"] = summary
        if error_message is not None:
            payload["error_message"] = error_message
        if progress is not None:
            payload["progress"] = progress
        return self._request(f"/api/actions/{action_id}/outcome", "POST", json=_scrub_outcome(payload))

    def get_action_outcome(self, action_id):
        """Read the current outcome state of an action.

        Returns a dict with ``status`` (one of pending, completed, partial,
        failed, lost_confirmation), ``outcome_at``, ``summary``,
        ``error_message``, ``progress``, ``elapsed_ms``. Use it for
        reconciliation before considering a retry. A non-completed state is
        not proof that an external effect did not occur.
        """
        return self._request(f"/api/actions/{action_id}/outcome", "GET")

    def report_action_success(self, action_id, summary=None):
        """Convenience: report a successful terminal outcome."""
        return self.report_action_outcome(action_id, "completed", summary=summary)

    def report_action_failure(self, action_id, error_message, summary=None):
        """Convenience: report a failed terminal outcome. ``error_message`` required."""
        return self.report_action_outcome(
            action_id, "failed", summary=summary, error_message=error_message
        )

    def report_action_partial(self, action_id, progress, summary=None):
        """Convenience: report a partial outcome. ``progress`` (dict) required."""
        return self.report_action_outcome(
            action_id, "partial", summary=summary, progress=progress
        )

    @staticmethod
    def derive_idempotency_key(parts):
        """Derive a stable idempotency key from the intent of an action.

        Pass the same ``parts`` dict for the same logical action; vary at
        least one part for distinct actions. The returned SHA-256 hex digest
        can be supplied to ``create_action(idempotency_key=...)`` so a retried
        create returns the original row instead of inserting a duplicate.

        Reusing the key for a logically distinct action is the agent's bug,
        not DashClaw's — derive from intent (agent_id, action_type, scope,
        request_id), never from time.
        """
        import hashlib

        if not isinstance(parts, dict):
            raise TypeError("derive_idempotency_key: parts must be a dict")
        ordered = "|".join(f"{k}={parts.get(k) if parts.get(k) is not None else ''}" for k in sorted(parts))
        return hashlib.sha256(ordered.encode("utf-8")).hexdigest()

    def submit_plan(self, declared_goal, steps, ttl_minutes=None):
        """Submit a preflight plan for operator review; steps are dry-run server-side.

        The server takes a ``declared_goal`` of up to 8000 characters, and per step a
        ``step_goal`` of up to 2000 characters and an ``act`` of up to 16 KB.
        """
        # Hash parity with run_governed/guard: scrub each step's act the same
        # way before it leaves the client, so the server-side
        # act_content_hash binds to what an operator actually reviewed.
        scrubbed_steps = [
            {**step, "act": _bind_act(step["act"], self.api_key)} if isinstance(step, dict) and step.get("act") else step
            for step in steps
        ]
        payload = {"agent_id": self.agent_id, "declared_goal": declared_goal, "steps": scrubbed_steps}
        if ttl_minutes is not None:
            payload["ttl_minutes"] = ttl_minutes
        return self._request("/api/plans", "POST", json=payload)

    def get_plan(self, plan_id):
        """Fetch a plan with per-step grant status."""
        return self._request(f"/api/plans/{plan_id}", "GET")

    def attest_plan(self, plan_id, plan_hash):
        """Prove a pinned plan is still usable before acting on it.

        Returns the attestation only when the plan is approved, unexpired,
        unrevoked and still carries ``plan_hash``; every other outcome raises
        (403/404), so an unattended run fails closed before its first model
        call.
        """
        return self._request(f"/api/plans/{plan_id}/attest", "POST", json={"plan_hash": plan_hash})

    def list_plans(self, status=None, agent_id=None, limit=None):
        """List submitted plans."""
        params = {k: v for k, v in {"status": status, "agent_id": agent_id, "limit": limit}.items() if v is not None}
        return self._request("/api/plans", "GET", params=params)

    def resolve_plan(self, plan_id, verdict, step_overrides=None):
        """Operator verdict on a plan: approve, deny, or revoke (admin credential)."""
        payload = {"verdict": verdict}
        if step_overrides is not None:
            payload["step_overrides"] = step_overrides
        return self._request(f"/api/plans/{plan_id}", "POST", json=payload)

    def wait_for_plan_review(self, plan_id, timeout=300, interval=5):
        """Poll until the plan reaches a terminal review state.

        V5: "previewing" (the plan is still dry-running its steps) is NOT
        terminal, same as "pending" — polling on status != "pending" would
        have returned immediately on a "previewing" plan without ever seeing
        an operator's actual verdict.
        """
        deadline = time.time() + timeout
        while True:
            result = self.get_plan(plan_id)
            plan = (result or {}).get("plan") or {}
            if plan.get("status") in _PLAN_REVIEW_TERMINAL_STATUSES:
                return result
            if time.time() >= deadline:
                raise TimeoutError(f"Plan {plan_id} was not reviewed within {timeout}s")
            time.sleep(interval)


# Backward compatibility alias (Legacy)
OpenClawAgent = DashClaw
