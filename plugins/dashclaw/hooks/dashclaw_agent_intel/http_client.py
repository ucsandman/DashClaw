"""HTTP retry helper shared by every DashClaw hook script.

The Vercel and Neon cold start path can take 3 to 6 seconds combined,
which exceeds the timeout each hook uses for a single request. Without
retries, one cold start blocks a tool call, drops an action update, or
loses a token attribution. Three attempts with exponential backoff absorb
the common case while keeping the worst case bounded.

The latency-critical guard call overrides the retry count via
DASHCLAW_GUARD_RETRIES (default 0: a single attempt, so an unreachable
instance fails closed in ~one connect timeout instead of ~8s of retries
and backoff per tool call).

Stdlib only. No third party dependencies.
"""

import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

# ---------------------------------------------------------------------------
# Proxies
# ---------------------------------------------------------------------------

_LOOPBACK_V4_RE = re.compile(r"127(\.\d{1,3}){1,3}\Z")

# Built on first use: an opener that never talks to a proxy.
_direct_opener = None


def _host_of(url):
    try:
        return (urllib.parse.urlsplit(url).hostname or "").lower()
    except (ValueError, AttributeError, TypeError):
        return ""


def is_loopback_url(url):
    """True when the URL names this machine: localhost, 127.0.0.0/8 or ::1."""
    host = _host_of(url)
    return host in ("localhost", "::1") or bool(_LOOPBACK_V4_RE.match(host))


def uses_proxy(url):
    """True when open_url would send a request for this URL through a proxy."""
    if is_loopback_url(url):
        return False
    try:
        parts = urllib.parse.urlsplit(url)
        return bool(urllib.request.getproxies().get(parts.scheme)
                    and not urllib.request.proxy_bypass(parts.netloc.rpartition("@")[2]))
    except Exception:
        return False


def open_url(req, timeout):
    """urlopen, except that a request to this machine never uses a proxy.

    Company machines often set HTTP_PROXY and HTTPS_PROXY for everything and
    leave localhost out of NO_PROXY. urllib then hands http://localhost:3000 to
    the proxy, which looks for a DashClaw server on ITS localhost, so every
    guard call failed on a machine whose own server was running fine. For any
    other host the environment decides, exactly as before."""
    global _direct_opener
    if not is_loopback_url(getattr(req, "full_url", "")):
        return urllib.request.urlopen(req, timeout=timeout)
    if _direct_opener is None:
        _direct_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return _direct_opener.open(req, timeout=timeout)


def env_retries(name, default):
    """Read a retry-count env var. Clamps to >= 0; bad values fall back."""
    raw = os.environ.get(name, "")
    try:
        value = int(raw) if raw != "" else default
    except ValueError:
        return default
    return max(0, value)


def request_with_retry(req, timeout, retries=2):
    """open_url the given Request with up to retries+1 attempts.

    Returns the response body as bytes on success. Raises the final
    exception when every attempt fails. Sleeps 0.4 seconds after the
    first failure and 0.8 seconds after the second before retrying.

    Worst case latency when the API is down: 1.2 seconds of sleep plus
    one timeout per attempt. Best case when the first attempt succeeds:
    same as a single urlopen call. Cold start case where one attempt
    fails and the next succeeds: roughly 0.4 seconds of extra latency
    on top of the successful attempt.
    """
    last_exc = None
    for attempt in range(retries + 1):
        try:
            with open_url(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            # Transient-only retries: a non-transient 4xx (auth failure,
            # validation error) fails identically on every attempt —
            # retrying burns latency and duplicates work downstream.
            # 408 (request timeout) and 429 (rate limit) stay retryable,
            # as do all 5xx.
            if exc.code < 500 and exc.code not in (408, 429):
                raise
            last_exc = exc
            if attempt < retries:
                time.sleep(0.4 * (2 ** attempt))
        except Exception as exc:
            last_exc = exc
            if attempt < retries:
                time.sleep(0.4 * (2 ** attempt))
    if last_exc is not None:
        raise last_exc
    return b""


# ---------------------------------------------------------------------------
# Payload sanitation
# ---------------------------------------------------------------------------

# Depth beyond which a payload is left alone. Hook payloads nest a handful of
# levels; anything deeper is not evidence worth rewriting.
_MAX_SANITIZE_DEPTH = 16


def _is_unstorable(ch):
    code = ord(ch)
    # NUL, and any UTF-16 surrogate code point. A Python str stores astral
    # characters as one code point, so a surrogate here is always an unpaired
    # half that survived a lenient decode.
    return code == 0 or (0xD800 <= code <= 0xDFFF)


def strip_unstorable(value, depth=0):
    """Drop characters Postgres cannot store from a JSON-shaped payload.

    A NUL or an unpaired surrogate anywhere in an act, a guard context or an
    outcome summary makes the server's whole INSERT fail: 22021 "invalid byte
    sequence for encoding UTF8: 0x00" on a text parameter, and 22P05
    "unsupported Unicode escape sequence" once the stored JSON is cast to
    jsonb. On 2026-09-14 one NUL inside a source file a governed session was
    editing blocked five tool calls (the execution claim 500'd, so the hook
    reported an ambiguous claim) and left five action rows stuck in 'running'
    (the outcome PATCH 500'd).

    The server strips the same characters in app/lib/validate.js; this is the
    client half, so an older server is protected too and the round trip is
    never spent on a payload that cannot be stored.

    A clean string is returned unchanged; containers are rebuilt.
    """
    if isinstance(value, str):
        if not any(_is_unstorable(ch) for ch in value):
            return value
        return "".join(ch for ch in value if not _is_unstorable(ch))
    if depth >= _MAX_SANITIZE_DEPTH:
        return value
    if isinstance(value, dict):
        return {strip_unstorable(k, depth + 1): strip_unstorable(v, depth + 1)
                for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        cleaned = [strip_unstorable(item, depth + 1) for item in value]
        return cleaned if isinstance(value, list) else tuple(cleaned)
    return value


def encode_json_body(body):
    """JSON-encode a request body after stripping unstorable characters.

    Every hook that POSTs or PATCHes governance state goes through this, so
    the sanitation cannot be forgotten on a new call site.
    """
    if body is None:
        return None
    return json.dumps(strip_unstorable(body)).encode("utf-8")
