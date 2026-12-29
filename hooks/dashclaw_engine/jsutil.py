"""JavaScript string behaviour that the Python mirror must copy exactly.

Python only helper. Use these wherever the TypeScript calls the built in of the same name,
so both languages agree on edge cases (which characters count as white space, what lower
casing touches).
"""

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


def lowerAscii(s):
    """Lower case A to Z only; every other character is left alone (same as the TypeScript lowerAscii helpers)."""
    return s.translate(_LOWER)
