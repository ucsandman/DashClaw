"""Tells a request that only looks something up, or starts a checkout on a local
test site, from one that can move money.

The client half of app/lib/guard/spend-lookups.ts: the same narrow rule, held to
the same cases by __tests__/fixtures/spend-lookups.json. Only a shape that is
known to be harmless is let through; whatever this file cannot read for certain
stays a spend.
"""

import re

# curl options that take no value and never change a GET into a write.
_CURL_FLAGS = "sSfLGiIkvNg"
_CURL_LONG_FLAGS = frozenset((
    "silent", "show-error", "fail", "location", "get", "include", "head", "insecure",
    "verbose", "no-buffer", "globoff", "compressed", "no-progress-meter",
))
# curl options with a value. `X`, `d` and `H` are checked further.
_CURL_VALUE_OPTIONS = {
    "H": "header", "u": "user", "m": "max-time", "o": "output", "w": "write-out",
    "A": "user-agent", "X": "request", "d": "data",
}
_CURL_LONG_VALUE_OPTIONS = frozenset(_CURL_VALUE_OPTIONS.values()) | {
    "data-raw", "data-urlencode", "connect-timeout", "retry",
}

_BARE_CHAR_RE = re.compile(r"[\w\-./:=,%+@\[\]?]", re.ASCII)
_NAME_START_RE = re.compile(r"[A-Za-z_]")
_NAME_RE = re.compile(r"[A-Za-z_]\w*", re.ASCII)
_SILENCED_OUTPUT_RE = re.compile(r"(?:[12]?>[ \t]*/dev/null|2>&1)(?=[\s|]|$)")
_SPACE_RE = re.compile(r"\s+")

# Written out in full, so an address either is one of these or is not.
_STRIPE_API_RE = re.compile(r"https://api\.stripe\.com/", re.IGNORECASE)
_STRIPE_DOCS_RE = re.compile(r"https?://docs\.stripe\.com(?:/[\w./#?=&%+-]*)?", re.IGNORECASE | re.ASCII)
_CHECKOUT_PAGE_RE = re.compile(
    r"https?://[a-z0-9.-]+(?::\d+)?/(?:[\w-]+/)*checkout/?", re.IGNORECASE | re.ASCII)
_LOCAL_CHECKOUT_RE = re.compile(
    r"https?://(?:localhost|127\.0\.0\.1)(?::\d+)?/(?:[\w-]+/)*checkout/?", re.IGNORECASE | re.ASCII)
_CURL_REDEFINED_RE = re.compile(r"\bcurl\s*\(\s*\)|\bfunction\s+curl\b|\balias\s", re.IGNORECASE)
_URL_IN_TEXT_RE = re.compile(r"https?://[^\s\"'<>)\]]+", re.IGNORECASE)

# Stripe's published test card. It is declined wherever payments are real.
_TEST_CARD = "4242424242424242"
_CARD_FIELD_RE = re.compile(r"card[-_ \[\]'\"]{0,3}(?:number|num)\b|\bcv[cv]\b", re.IGNORECASE)
_CARD_DIGITS_RE = re.compile(r"(?<!\d)\d(?:[ -]?\d){14,18}(?!\d)", re.ASCII)
# Live keys and sessions, and the ways to send a local address somewhere else.
_NOT_A_LOCAL_TEST_RE = re.compile(
    r"_live_|live_?mode|--(?:resolve|connect-to|config|proxy|preproxy|socks|unix-socket|abstract-unix)"
    r"|(?:https?|all)_proxy|curlrc", re.IGNORECASE)
_PROXY_OPTION_RE = re.compile(r"(?:^|\s)-[a-zA-Z]*[xK]")


def _read_word(text, start):
    """(value, end) of the shell word at `start`, made only of parts whose
    meaning is certain: single quotes, double quotes with plain variables, and
    bare text without shell characters. `end` is `start` when none begins there.
    None when a part could mean more than it says."""
    value = []
    at = start
    while at < len(text):
        char = text[at]
        if char == "'":
            close = text.find("'", at + 1)
            if close < 0:
                return None
            value.append(text[at + 1:close])
            at = close + 1
        elif char == '"':
            at += 1
            while text[at:at + 1] != '"':
                inner, following = text[at:at + 1], text[at + 1:at + 2]
                if inner in ("", "`"):
                    return None
                if inner == "\\":
                    if following not in ('"', "\\", "$", "`"):
                        return None
                    value.append(following)
                    at += 2
                elif inner == "$" and following == "{":
                    close = text.find("}", at)
                    if close < 0 or not _NAME_RE.fullmatch(text[at + 2:close]):
                        return None
                    value.append(text[at:close + 1])
                    at = close + 1
                else:
                    if inner == "$" and not _NAME_START_RE.match(following):
                        return None
                    value.append(inner)
                    at += 1
            at += 1
        elif _BARE_CHAR_RE.match(char):
            value.append(char)
            at += 1
        else:
            break
    return "".join(value), at


def _certain_words(text):
    """(words, rest) of the first command of a pipeline, or None when any part
    of it could mean more than it says. `rest` starts at the pipe."""
    words = []
    at = 0
    while at < len(text) and text[at] != "|":
        silenced = _SILENCED_OUTPUT_RE.match(text, at)
        if silenced:
            at = silenced.end()
        else:
            word = _read_word(text, at)
            if not word or word[1] == at:
                return None
            words.append(word[0])
            at = word[1]
        if at < len(text) and text[at] != "|":
            space = _SPACE_RE.match(text, at)
            if not space:
                return None
            at = space.end()
    return words, text[at:]


def _is_lookup(words):
    """True for one curl command that is certain to send a GET, either to
    Stripe's own API, where a GET never charges, or for a checkout page with no
    account, no data and no query attached."""
    if not words or words[0] != "curl":
        return False
    urls = []
    seen = {"get": False, "data": False, "account": False}

    def accept(name, value):
        if value is None:
            return False
        if name == "request":
            return value in ("GET", "HEAD")
        if name.startswith("data"):
            seen["data"] = True
        if name in ("user", "header"):
            seen["account"] = True
        if name == "header":
            return bool(
                re.match(r"[\w-]+:", value, re.ASCII)
                and "method" not in value.split(":", 1)[0].lower()
                and not re.search(r"[\r\n]", value)
            )
        return True

    rest = iter(words[1:])
    for word in rest:
        if word.startswith("--"):
            name = word[2:]
            if name == "get":
                seen["get"] = True
            if name in _CURL_LONG_FLAGS:
                continue
            if name not in _CURL_LONG_VALUE_OPTIONS or not accept(name, next(rest, None)):
                return False
        elif word.startswith("-"):
            if len(word) == 1:
                return False
            for k, letter in enumerate(word[1:], start=2):
                if letter == "G":
                    seen["get"] = True
                if letter in _CURL_FLAGS:
                    continue
                name = _CURL_VALUE_OPTIONS.get(letter)
                if not name or not accept(name, word[k:] or next(rest, None)):
                    return False
                break
        else:
            urls.append(word)
    if len(urls) != 1 or (seen["data"] and not seen["get"]):
        return False
    if _STRIPE_API_RE.match(urls[0]):
        return True
    return not seen["data"] and not seen["account"] and bool(_CHECKOUT_PAGE_RE.fullmatch(urls[0]))


def _looks_like_local_test(whole):
    """True when nothing in `whole` says that a checkout on this machine could
    take real money: no live key, no card but the test card, and no proxy."""
    if _NOT_A_LOCAL_TEST_RE.search(whole) or _PROXY_OPTION_RE.search(whole) or _CURL_REDEFINED_RE.search(whole):
        return False
    cards = [re.sub(r"[ -]", "", digits) for digits in _CARD_DIGITS_RE.findall(whole)]
    if any(digits != _TEST_CARD for digits in cards):
        return False
    return bool(cards) or not _CARD_FIELD_RE.search(whole)


def without_harmless_addresses(text, whole):
    """`text` without the addresses that cannot be a purchase: pages of Stripe's
    documentation, and `/checkout` on this machine in a local test."""
    def keep(match):
        url = match.group(0)
        harmless = _STRIPE_DOCS_RE.fullmatch(url) or (
            _LOCAL_CHECKOUT_RE.fullmatch(url) and _looks_like_local_test(whole))
        return "" if harmless else url
    return _URL_IN_TEXT_RE.sub(keep, text)


def purchase_text(command, whole):
    """The part of a command that can still name a purchase."""
    if not _CURL_REDEFINED_RE.search(whole):
        read = _certain_words(command.strip())
        if read and _is_lookup(read[0]):
            command = read[1]
    return without_harmless_addresses(command, whole)
