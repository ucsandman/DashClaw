"""Does what a command wrote or sent depend on a key it read? Used by the
effect preview.

A key can be hidden in more ways than anyone can list: as sound, as spaces at
the end of lines, in an alphabet made up for the occasion. So this does not
look for the key. The same command runs once more in a snapshot where one
letter in the middle of every key is another one. If what it publishes is
different then, the key is in there, whatever it looks like.

Three things are not a leak. Output that also differs between two equal runs
says nothing. A checksum changes with the key but cannot be turned back into
it. And a file that was encrypted or signed with the key differs from one end
to the other.

Only commands that read a key and then wrote or sent something that others can
see are asked this, and only quick ones. Stdlib only.
"""

import base64

MAX_FILES = 24
MAX_FILE = 256 * 1024
MAX_TOTAL = 1024 * 1024
MAX_RUN_MS = 2000

# How long checksums and signatures are, in letters: hex, base64 with or
# without padding, base32.
_CHECKSUMS = frozenset({22, 24, 27, 28, 32, 40, 43, 44, 52, 56, 64, 86, 88, 96, 128})
_CHECKSUM_BYTES = frozenset({20, 28, 32})
_LETTERS = frozenset(b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_-")


def _next(byte):
    if 48 <= byte <= 57:
        return 48 + (byte - 47) % 10
    if 65 <= byte <= 90:
        return 65 + (byte - 64) % 26
    if 97 <= byte <= 122:
        return 97 + (byte - 96) % 26
    return None


def altered(data, tokens):
    """`data` with one letter changed in every key, the same letter wherever
    the key stands. Length and kind of letters stay as they were."""
    for token in tokens:
        if b"://" in token:
            continue  # an address: its password is a token of its own
        middle = len(token) // 2
        for at in sorted(range(len(token)), key=lambda i: abs(i - middle)):
            other = _next(token[at])
            if other is not None:
                data = data.replace(token, token[:at] + bytes([other]) + token[at + 1:])
                break
    return data


def altered_env(env, tokens):
    return {name: altered(value.encode("utf-8", "surrogateescape"), tokens).decode("utf-8", "surrogateescape")
            for name, value in env.items()}


def pack(outputs):
    """{name: bytes} as text, to pass from one process to the other."""
    return {name: base64.b64encode(data).decode() for name, data in outputs.items()}


def unpack(outputs):
    return {name: base64.b64decode(data) for name, data in (outputs or {}).items()}


def _spots(first, changed, again):
    """[(start, end)] of the places in `first` that follow the key. None when
    that cannot be told, because two equal runs differ too."""
    if len(first) != len(changed):
        if first != again:
            return None
        start = 0
        short = min(len(first), len(changed))
        while start < short and first[start] == changed[start]:
            start += 1
        end = 0
        while end < short - start and first[-1 - end] == changed[-1 - end]:
            end += 1
        return [(start, max(len(first) - end, start + 1))]
    if len(first) != len(again):
        return None
    noise = sum(1 for a, c in zip(first, again) if a != c)
    if noise * 4 > len(first):
        return None
    spots = []
    for at, (a, b, c) in enumerate(zip(first, changed, again)):
        if a == b or a != c:
            continue
        if spots and at - spots[-1][1] <= 8:
            spots[-1][1] = at + 1
        else:
            spots.append([at, at + 1])
    return spots


def _is_checksum(data, start, end, differing):
    """True when the changed stretch fills a word that is as long as a
    checksum. A key written in another alphabet changes in one place only."""
    if end - start in _CHECKSUM_BYTES and differing * 10 >= (end - start) * 9:
        return True
    left, right = start, end
    while left > 0 and data[left - 1] in _LETTERS and start - left < 200:
        left -= 1
    while right < len(data) and data[right] in _LETTERS and right - end < 200:
        right += 1
    word = right - left
    if differing < 5 or differing * 10 < word * 6:
        return False
    # A shortened one, as in app.3f9a1c2e.js, tells even less.
    return word in _CHECKSUMS or word <= 16 or data[:left].rstrip(b"-").endswith((b"sha256", b"sha384", b"sha512"))


def leaks(first, changed, again, weight):
    """True when the key can be read back from `first`, False when it cannot,
    None when this does not tell. `weight`: how many bytes of keys were read."""
    if first == changed:
        return False
    spots = _spots(first, changed, again)
    if spots is None:
        return None
    if not spots:
        return False
    touched = sum(end - start for start, end in spots)
    if touched > 8 * weight + 1024 and touched * 2 > len(first):
        return False  # encrypted or signed with the key
    for start, end in spots:
        differing = sum(1 for a, b in zip(first[start:end], changed[start:end]) if a != b)
        if not _is_checksum(first, start, end, differing):
            return True
    return False


def ask(spec, effect, first, run):
    """Settle whether the outputs in `first` hold a key. `run(spec)` runs the
    command again. Returns the effect with what was found."""
    keys = effect.pop("keys", None) or {}
    weight = sum(size for _, size in keys.values())
    first = unpack(first)
    from .secrets import environment_tokens
    env = altered_env(spec["env"], environment_tokens(spec["env"]))
    changed = run(dict(spec, env=env, altered=list(keys), compare=True))
    ran_ms = int(changed.get("run_ms") or 0)
    changed = unpack(changed.get("outputs"))
    suspects = [name for name in first if name in changed and first[name] != changed[name]]
    again = {}
    if suspects:
        again = run(dict(spec, compare=True))
        ran_ms += int(again.get("run_ms") or 0)
        again = unpack(again.get("outputs"))
    told = {name: leaks(first[name], changed[name], again[name], weight)
            for name in suspects if name in again}
    findings = effect["findings"]
    secret = next(iter(keys.values()))[0] if len(keys) == 1 else ""
    for name, leaked in told.items():
        if not leaked:
            continue
        kind, _, where = name.partition(":")
        detail = {"packing": "disguised"}
        if secret:
            detail["secret"] = secret
        if kind == "net":
            findings.insert(0, {"code": "secret_sent", "count": 1, "detail": dict(detail, host=where)})
        else:
            findings.insert(0, {"code": "secret_copied", "count": 1, "paths": [where], "detail": detail})
    sent = [name for name in first if name.startswith("net:")]
    if sent and all(first[name] == changed.get(name) or told.get(name) is not None for name in sent):
        # What was sent was read by nobody, but it is known now whether a key is in it.
        effect["findings"] = [f for f in findings if f["code"] != "secret_read_then_network"
                              or f.get("detail", {}).get("host") not in [n[4:] for n in sent]]
    effect["run_ms"] = int(effect.get("run_ms") or 0) + ran_ms
    return effect
