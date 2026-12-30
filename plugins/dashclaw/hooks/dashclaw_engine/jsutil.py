"""JavaScript string behaviour that the Python mirror must copy exactly.

Python only helper. Use these wherever the TypeScript calls the built in of the same name,
so both languages agree on edge cases (which characters count as white space, what lower
casing touches).
"""

import re

# White space as String.prototype.trim sees it (ECMAScript WhiteSpace plus LineTerminator).
JS_WS = (
    "\t\n\x0b\x0c\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def trim(s):
    """String.prototype.trim."""
    return s.strip(JS_WS)


def trimStart(s):
    """String.prototype.trimStart."""
    return s.lstrip(JS_WS)


def trimEnd(s):
    """String.prototype.trimEnd."""
    return s.rstrip(JS_WS)


_LOWER = {c: c + 32 for c in range(65, 91)}


def jsRe(src):
    """new RegExp(src) for a pattern of the knowledge file: a JavaScript $ is the very end of the text."""
    out = ""
    i = 0
    inside = False
    while i < len(src):
        c = src[i]
        if c == "\\":
            out += src[i:i + 2]
            i += 2
            continue
        if inside and c == "[":
            out += "\\["  # port: a plain [ in a set makes Python warn about nested sets
            i += 1
            continue
        if inside:
            inside = c != "]"
        elif c == "[":
            inside = True
        out += "\\Z" if c == "$" and not inside else c
        i += 1
    return re.compile(out, re.ASCII)


class lazyRe:
    """A module level pattern that is compiled when it is first used.

    A hook is a new process for every tool call, and compiling every pattern of a file takes longer than judging one call.
    """

    def __init__(self, pattern, flags=0):
        self.pattern = pattern
        self.flags = re.ASCII | flags

    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        real = re.compile(self.pattern, self.flags)
        self.search = real.search
        self.finditer = real.finditer
        self.split = real.split
        self.sub = real.sub
        return getattr(real, name)


def lowerAscii(s):
    """Lower case A to Z only; every other character is left alone (same as the TypeScript lowerAscii helpers)."""
    return s.translate(_LOWER)
