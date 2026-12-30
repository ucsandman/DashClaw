"""Every file a shell command writes, moves or deletes, as absolute paths.

A protected path rule compares file names. `command_parser` describes the first
command of a line, so `cd secrets && echo x > config` or `printf x | tee .env`
used to reach the guard with no file name at all, and the rule never fired.

This is a reader, not a shell. It covers the ways a coding agent normally
writes a file from the command line, also through a script the agent wrote
itself and through a short program (`python -c "open(...)"`, `awk`, `sed w`).
Of such a program it reads the names that are spelled out. It cannot see a name
that is worked out while a program runs, nor a write inside a program that was
there before (a build script, `tar x`), so a path rule is one layer and not a
sandbox. A write it sees but cannot name (`ls | xargs rm`, an unknown variable)
is reported in `unresolved`, never passed over in silence.

The command text is hostile input: every loop here has a limit, and reaching
one sets `refused`, which the hook treats as a block.
"""

import fnmatch
import glob
import os
import re
import shlex
import time
from collections import deque
from itertools import islice

from .code_write_paths import AWK_PROGRAMS, INLINE_CODE, awk_writes, code_language, code_writes, sed_writes, takes_value
from .tool_arguments import read_arguments

MAX_PATHS = 100  # how many write_paths the guard takes in one call
MAX_NAMES = 2000  # more names than this in one command is refused
MAX_COMMAND = 200000
_MAX_SECONDS = 4.0
_MAX_DEPTH = 6
_MAX_VALUE = 4096
_MAX_GLOB = 500
_MAX_WALK = 500
_MAX_CWDS = 4
_MAX_HEREDOCS = 50  # that one line opens
_MAX_MADE = 20000000  # characters of text that variables, loops and pipes make
# Folders a build recreates. Listing what is in them would drown the rest.
_SKIP_FOLDERS = frozenset(("node_modules", ".git", ".next", "dist", "build", "out", "target", "__pycache__", ".venv", "venv", "coverage", ".turbo", ".cache"))


_TOO_SLOW = "it takes too long to read"


class TooMuch(Exception):
    """The command is larger than this reader is willing to follow."""


class Waits(TooMuch):
    """It opens a program that takes what somebody types."""


_OPS = ("&>>", "<<<", "<<-", "&>", ">>", ">|", ">&", "<<", "<>", "<&", "&&", "||", "|&", ">", "<", "|", "&", ";", "(", ")", "\n")
_WRITE_OPS = frozenset(("&>>", "&>", ">>", ">|", ">&", ">", "<>"))
_READ_OPS = frozenset(("<", "<<<", "<&"))
_SEPARATORS = frozenset(("&&", "||", "|&", "|", "&", ";", "\n"))

_SHELLS = frozenset(("sh", "bash", "zsh", "dash", "ksh", "ash", "mksh", "rbash", "fish", "csh", "tcsh"))
_POWERSHELLS = frozenset(("powershell", "pwsh"))
_KEYWORDS = frozenset(("if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "fi", "done", "esac", "coproc"))
# Wrapper name -> its flags that take a separate value.
_WRAPPERS = {
    "sudo": ("-u", "-g", "-h", "-p", "-C", "-T", "-U", "--user", "--group"), "doas": ("-u", "-C"),
    "env": ("-u", "--unset", "-C", "--chdir"), "nohup": (), "time": ("-f", "-o"), "nice": ("-n",),
    "ionice": ("-c", "-n", "-p"), "timeout": ("-s", "-k", "--signal", "--kill-after"), "command": (), "builtin": (),
    "exec": ("-a",), "stdbuf": ("-i", "-o", "-e"), "xargs": ("-n", "-I", "-P", "-L", "-d", "-a", "-s", "-E"), "setsid": (),
    "busybox": (), "toybox": (), "npx": ("-p", "--package"), "bunx": (), "shx": (), "watch": ("-n", "--interval"), "gosu": (), "su-exec": (), "unbuffer": (),
    "runuser": ("-u", "-g", "-G"), "flock": ("-w", "--timeout", "-E", "--conflict-exit-code"), "chronic": (), "caffeinate": ("-t", "-w"), "winpty": (),
    "strace": ("-o", "-e", "-p", "-s", "-E", "-u", "-a", "-O", "-S"), "ltrace": ("-o", "-e", "-p", "-s", "-u", "-a", "-l", "-n"),
}
# Every operand is written or removed. Value: flags that take a separate value.
_ALL_OPERANDS = {
    "tee": (), "touch": ("-d", "-r", "-t", "--date", "--reference"), "rm": (), "rmdir": (), "unlink": (),
    "shred": ("-n", "-s", "--iterations", "--size"), "truncate": ("-s", "-r", "--size", "--reference"),
    "del": (), "erase": (), "rimraf": (), "trash": (), "trash-put": (), "sponge": (),
    "ed": ("-p",), "ex": ("-c", "-S"), "vi": ("-c", "-S"), "vim": ("-c", "-S", "-u", "-s"), "nvim": ("-c", "-S", "-u", "-l", "-s"), "nano": (),
    "gzip": ("-S", "--suffix"), "gunzip": ("-S", "--suffix"), "bzip2": (), "bunzip2": (), "xz": (), "unxz": (),
}
# Last operand (or -t DIR) is written. "mv" also removes its sources.
_TO_DESTINATION = {
    "cp": ("-S", "--suffix"), "mv": ("-S", "--suffix"), "ln": ("-S", "--suffix"),
    "install": ("-m", "-o", "-g", "-S", "--mode", "--owner", "--group"),
    "rsync": ("-e", "--rsh", "--exclude", "--include", "--filter", "-f"), "scp": ("-P", "-i", "-o", "-F", "-c", "-l", "-J"),
    "copy": (), "move": (), "ren": (), "rename": (),
}
# PowerShell cmdlets and aliases -> parameters that name a written path, and
# how many leading positional arguments are paths.
_PS_WRITES = {
    "set-content": (("path", "literalpath"), 1), "sc": (("path", "literalpath"), 1),
    "add-content": (("path", "literalpath"), 1), "ac": (("path", "literalpath"), 1),
    "clear-content": (("path", "literalpath"), 1), "clc": (("path", "literalpath"), 1),
    "out-file": (("filepath", "literalpath"), 1), "tee-object": (("filepath", "literalpath"), 1),
    "export-csv": (("path", "literalpath"), 1), "new-item": (("path", "name"), 1), "ni": (("path", "name"), 1),
    "remove-item": (("path", "literalpath"), 1), "ri": (("path", "literalpath"), 1),
    "copy-item": (("destination",), 2), "cpi": (("destination",), 2),
    "move-item": (("path", "literalpath", "destination"), 2), "mi": (("path", "literalpath", "destination"), 2),
    "rename-item": (("path", "literalpath", "newname"), 2), "rni": (("path", "literalpath", "newname"), 2),
}
_PS_SWITCHES = frozenset(("force", "recurse", "append", "nonewline", "passthru", "confirm", "whatif", "verbose", "noclobber", "notypeinformation"))
_ASSIGNMENT = re.compile(r"^([A-Za-z_]\w*)=(.*)$", re.DOTALL)
_ARRAY = re.compile(r"^([A-Za-z_]\w*)\+?=$")
_ALL_OF_ARRAY = re.compile(r"^\$\{([A-Za-z_]\w*)\[[@*]\]\}$")
_DECLARES = frozenset(("declare", "local", "export", "readonly", "typeset"))
_PS_ASSIGNMENT = re.compile(r"^\$([A-Za-z_]\w*)(?:=(.*))?$", re.DOTALL)
_VARIABLE = re.compile(r"\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))")
_BRACES = re.compile(r"\{([^{}]*)\}")
_NOT_FILES = re.compile(r"^(?:/dev/(?:null|stdout|stderr|stdin|tty|fd/.*)|nul|\$null|-|\d+-?)$", re.IGNORECASE)


class _Word(str):
    """A word, with whether any of it was quoted. One with a * or { outside the
    quotes counts as not quoted: `.e"n"*` still stands for .env."""
    quoted = False


_HEREDOC = re.compile(r"<<-?[ \t]*(?:'([^'\n]*)'|\"([^\"\n]*)\"|\\?([^\s;&|<>()'\"]+))")


_ANSI_ESCAPE = re.compile(r"\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c.|.)", re.DOTALL)
_ANSI_LETTERS = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "f": "\f", "v": "\v", "e": "\x1b", "E": "\x1b"}


def _ansi_end(text, start):
    """Index after the quote that closes the `$'` just before `start`."""
    i = start
    while i < len(text) and text[i] != "'":
        i += 2 if text[i] == "\\" else 1
    return min(i + 1, len(text))


def _ansi(text):
    """`\\x2eenv` as the shell reads it between $' and '."""
    def one(found):
        code = found.group(1)
        if code[0] in "xuU" and len(code) > 1:
            value = int(code[1:], 16)
            return chr(value) if value <= 0x10FFFF and not 0xD800 <= value <= 0xDFFF else ""
        if code[0] in "01234567":
            return chr(int(code, 8) & 0xFF)
        if code[0] == "c" and len(code) > 1:
            return chr(ord(code[1]) & 0x1F)
        return _ANSI_LETTERS.get(code, code)
    return _ANSI_ESCAPE.sub(one, text).partition("\0")[0]  # the shell stops there too


def _matching_paren(text, start, arithmetic=False):
    """Index after the ")" that closes the "(" just before `start`.

    Knows quotes and here documents: `$(cat <<'EOF' ... don't ... EOF)` is how
    coding agents write a commit message, and the apostrophe is only text."""
    depth, i, quote, markers, tries = 1, start, None, [], 0
    while i < len(text):
        ch = text[i]
        if ch == "\\" and quote != "'":
            i += 2
            continue
        if quote:
            quote = None if ch == quote else quote
        elif ch == "$" and text.startswith("$'", i):
            i = _ansi_end(text, i + 2)
            continue
        elif ch in "'\"":
            quote = ch
        elif ch == "(" and not arithmetic and tries < 200 and text.startswith("((", i):
            tries += 1  # the << in $((1<<3)) opens no here document
            end = _arithmetic_end(text, i)
            if end is not None:
                i = end
                continue
            depth += 1
        elif ch == "<" and not arithmetic and text.startswith("<<", i) and not text.startswith("<<<", i):
            found = _HEREDOC.match(text, i)
            if found:
                markers.append(next(g for g in found.groups() if g is not None))
                if len(markers) > _MAX_HEREDOCS:
                    raise TooMuch("it opens too many here documents")
                i = found.end()
                continue
        elif ch == "<" and text.startswith("<<<", i):
            i += 3
            continue
        elif ch == "\n" and markers:
            i += 1
            for marker in markers:
                body, after = _here_document(text, i, marker)
                for line in body.split("\n"):
                    text_of_line = line.lstrip(" \t")
                    if text_of_line.startswith(marker) and text_of_line[len(marker):].lstrip(" \t").startswith(")"):
                        i += len(line) - len(text_of_line) + len(marker)  # bash takes "EOF)" as the end too
                        break
                    i += len(line) + 1
                else:
                    i = after
            markers = []
            continue
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return len(text)


def _arithmetic_end(text, start):
    """End of `((...))` whose "((" is at `start`, or None if it is no arithmetic."""
    line = text.find("\n", start, start + 400)
    end = _matching_paren(text[start:line if line >= 0 else start + 400], 1, True) + start
    closed = text[end - 2:end] == "))" and text.count("(", start, end) <= text.count(")", start, end)
    return end if closed else None


def _substitution(text, at, inner, powershell=False):
    """Handles $( ), $(( )), and ` ` at `at`: adds the commands in it to `inner`
    and returns the index after it, or None when there is none."""
    if text.startswith("$((", at):
        end = _arithmetic_end(text, at + 1)
        if end is not None:
            _add_quoted(text[at + 3:end - 2], inner)
            return end
    if text.startswith("$(", at):
        end = _matching_paren(text, at + 2)
        inner.append(text[at + 2:end - 1])
        return end
    if not powershell and text[at] == "`":
        end = text.find("`", at + 1)
        end = len(text) if end < 0 else end
        inner.append(text[at + 1:end])
        return min(end + 1, len(text))
    return None


def _add_quoted(text, inner):
    """The commands in text that is no command itself: arithmetic, or a here
    document whose marker is not quoted."""
    i = 0
    while i < len(text):
        if text[i] == "\\":
            i += 2
            continue
        after = _substitution(text, i, inner) if text[i] in "$`" else None
        i = after if after is not None else i + 1


class _Parts(list):
    """Substitutions, each with the index of the token that is being read."""

    def __init__(self, tokens):
        super().__init__()
        self.tokens = tokens

    def append(self, text):
        super().append((len(self.tokens), text))


def _lex(text, powershell, stop_at=None):
    """Words, operators, here documents and command substitutions.

    Returns (tokens, substitutions). A token is ("word", _Word), ("op", str) or
    ("heredoc", body). A substitution is (index of the token it is part of, text)."""
    tokens, pending = [], []
    inner = _Parts(tokens)
    buf, started, quoted, spreads = [], False, False, False
    first, testing, listing = True, False, False  # a command begins here; between [[ and ]]; in NAME=( )
    escape = "`" if powershell else "\\"
    i, n = 0, len(text)

    def flush():
        nonlocal buf, started, quoted, spreads, first, testing
        if started:
            word = _Word("".join(buf))
            word.quoted = quoted and not spreads
            if not quoted and (word == "]]" or (word == "[[" and first)):
                testing = word == "[["
            first = first and not quoted and word in _KEYWORDS
            if tokens and tokens[-1] in (("op", "<<"), ("op", "<<-")):
                pending.append((str(word), quoted))
                if len(pending) > _MAX_HEREDOCS:
                    raise TooMuch("it opens too many here documents")
            tokens.append(("word", word))
        buf, started, quoted, spreads = [], False, False, False

    def substitution(at):
        return _substitution(text, at, inner, powershell)

    while i < n:
        if stop_at and time.monotonic() > stop_at:
            raise TooMuch(_TOO_SLOW)
        ch = text[i]
        if ch == escape and i + 1 < n:
            if text[i + 1] == "\n":  # a continued line
                i += 2
                continue
            buf.append(text[i + 1])
            started = quoted = True
            i += 2
            continue
        if ch == "$" and not powershell and text[i + 1:i + 2] in ("'", '"'):
            if text[i + 1] == '"':  # $"..." is translated text, else as "..."
                i += 1
                continue
            end = _ansi_end(text, i + 2)
            buf.append(_ansi(text[i + 2:end - 1]))
            started = quoted = True
            i = end
            continue
        if ch in "<>" and not powershell and text.startswith("(", i + 1):
            end = _matching_paren(text, i + 2)  # <(command) is a file name
            inner.append(text[i + 2:end - 1])
            buf.append("/dev/fd/63")
            started = True
            i = end
            continue
        if ch == "'":
            end = text.find("'", i + 1)
            end = n if end < 0 else end
            buf.append(text[i + 1:end])
            started = quoted = True
            i = end + 1
            continue
        if ch == '"':
            i += 1
            started = quoted = True
            while i < n and text[i] != '"':
                if text[i] == escape and i + 1 < n:
                    # Inside double quotes a backslash only escapes these.
                    if powershell or text[i + 1] in '"\\$`\n':
                        buf.append("" if text[i + 1] == "\n" else text[i + 1])
                    else:
                        buf.append(text[i:i + 2])
                    i += 2
                    continue
                after = substitution(i) if text[i] in "$`" else None
                if after is not None:
                    buf.append(text[i:after])
                    i = after
                    continue
                buf.append(text[i])
                i += 1
            i += 1
            continue
        if ch in "$`":
            after = substitution(i)
            if after is not None:
                buf.append(text[i:after])
                started = True
                i = after
                continue
        if ch == "#" and not started:
            end = text.find("\n", i)
            i = n if end < 0 else end
            continue
        if ch == "(" and not started and text.startswith("((", i):
            end = _arithmetic_end(text, i)
            if end is not None:  # (( a > b )) compares, it does not write
                _add_quoted(text[i + 2:end - 2], inner)
                i = end
                continue
        if ch == "(" and not powershell and (started or testing):
            # !(a|b) and =~ (a|b) are patterns. Only `!(rm x)` as a command runs.
            spread = started and text[i - 1] in "@!?*+" and text[i - 2:i - 1] != "\\" and not (first and buf == ["!"]) and text[i + 1:i + 2] != ")"
            if spread or (testing and (started or tokens[-1][0] == "word" and tokens[-1][1] not in ("[[", "!"))):
                end = _matching_paren(text, i + 1)
                within = text[i + 1:end - 1]
                if re.search(r"\s", within):  # fish runs it
                    inner.append(within)
                else:
                    _add_quoted(within, inner)
                if spread:
                    buf[-1], spreads = "*", True
                else:
                    buf.append(text[i:end])
                started = True
                i = end
                continue
        op = next((o for o in _OPS if text.startswith(o, i)), None)
        if op:
            # "2>" and "{fd}>" name a descriptor, not a word.
            if op[0] in "<>" and started and not quoted and "".join(buf).isdigit():
                buf, started = [], False
            flush()
            i += len(op)
            goes_on = op != "\n" or (tokens and tokens[-1][0] == "op" and tokens[-1][1] in ("&&", "||", "(", "\n"))
            testing = testing and goes_on and op not in (";", "&", "|", "|&")
            listing = (listing and op == "\n") or (op == "(" and bool(tokens) and tokens[-1][0] == "word" and _ARRAY.match(tokens[-1][1]) is not None)
            first = not listing and op not in _WRITE_OPS and op not in _READ_OPS and op not in ("<<", "<<-")
            tokens.append(("op", op))
            if op == "\n":
                for marker, literal in pending:
                    body, i = _here_document(text, i, marker)
                    if not literal:
                        _add_quoted(body, inner)
                    tokens.append(("heredoc", body))
                pending.clear()
            continue
        if ch.isspace():
            flush()
            i += 1
            continue
        buf.append(ch)
        spreads = spreads or ch in "*?[{"
        started = True
        i += 1
    flush()
    return tokens, inner


def _here_document(text, start, marker):
    lines, i = [], start
    while i < len(text):
        end = text.find("\n", i)
        end = len(text) if end < 0 else end
        line = text[i:end]
        i = end + 1
        if line.strip() == marker:
            break
        lines.append(line)
    return "\n".join(lines), min(i, len(text))


def _has_flag(arg, letters):
    """-rf has the letter r. A pattern for "any letters, r, any letters" would
    take time that grows with the square of the length."""
    return re.match(r"^-[a-zA-Z0-9]+$", arg) is not None and any(letter in arg for letter in letters)


def _operands(args, value_flags=()):
    """(operands, flags with their values) of a POSIX style command."""
    operands, flags, i = [], {}, 0
    while i < len(args):
        arg = args[i]
        if arg == "--":
            operands.extend(args[i + 1:])
            break
        if arg.startswith("-") and len(arg) > 1:
            name, eq, value = arg.partition("=")
            if arg.startswith("--") and eq:
                flags[name] = _Word(value)
            elif arg in value_flags and i + 1 < len(args):
                flags[arg] = args[i + 1]
                i += 1
            else:
                flags[arg] = None
        else:
            operands.append(arg)
        i += 1
    return operands, flags


def _after_keywords(words):
    """Without the words that may stand before a command. A quoted one is the
    name of a program, not a keyword."""
    at = 0
    while at < len(words) and words[at] in _KEYWORDS and words[at] != "esac" and not getattr(words[at], "quoted", False):
        at += 1
    return words[at:]


def _after_pattern(tokens, i):
    """Index after the pattern of a `case` at `i`: `bash | zsh)` runs nothing.
    `i` itself when no pattern stands there."""
    at = i
    while tokens[at:at + 1] == [("op", "\n")]:
        at += 1
    if tokens[at:at + 1] == [("word", "esac")]:
        return i
    if tokens[at:at + 1] == [("op", "(")]:
        at += 1
    while tokens[at:at + 1] and tokens[at][0] == "word":
        if tokens[at + 1:at + 2] == [("op", ")")]:
            return at + 2
        if tokens[at + 1:at + 2] != [("op", "|")]:
            break
        at += 2
    return i


def _items(tokens, i):
    """The words of `NAME=( ... )` from `i` on, or None when it is no list."""
    items = []
    for kind, value in tokens[i:]:
        if (kind, value) == ("op", ")"):
            return items
        if kind == "word":
            items.append(value)
        elif value != "\n":
            break
    return None


class _Reader:
    def __init__(self, cwd, home, script_text=None):
        self.found = {}  # path -> None, in the order they were found
        self.unresolved = []
        self.home = home
        self.cwds = [cwd] if cwd else []
        self.previous = None
        self.folders = []
        self.vars = {"HOME": home, "PWD": cwd or "", "SHELL": "sh"}
        self.loops = {}
        self.arrays = {}
        self.text_made = 0
        self.input = None  # what a pipe or <<< hands to the command being read
        self.fed = False  # its input does not come from whoever types
        self.in_program = False  # a program starts it, so nobody types there
        self.compares = False  # the words stand in [[ ]] and name no command
        self.reads = None  # what to do with a text it takes its orders from
        self.made = {}  # files this line writes itself -> their text, None if not known
        self.running = set()  # scripts that are being read
        self.script_text = script_text
        self.stop_at = time.monotonic() + _MAX_SECONDS

    def add(self, path):
        if len(self.found) >= MAX_NAMES:
            raise TooMuch("it writes more than %d files" % MAX_NAMES)
        if time.monotonic() > self.stop_at:
            raise TooMuch(_TOO_SLOW)
        self.found[path] = None

    def cannot_name(self, what):
        if what not in self.unresolved and len(self.unresolved) < 5:
            self.unresolved.append(what)

    # -- names ---------------------------------------------------------------

    def set(self, name, value):
        if len(value) <= _MAX_VALUE:
            self.vars[name] = value
        else:
            self.vars.pop(name, None)

    def makes(self, size):
        """Text that is about to be made. Doubling it a few times over would
        take all the memory there is, so this has to come first."""
        self.text_made += size
        if self.text_made > _MAX_MADE:
            raise TooMuch("the text it puts together grows too long")

    def swap(self, text, old, new):
        times = text.count(old)
        if times:
            self.makes(len(text) + times * len(new))
        return text.replace(old, new)

    def expand(self, word):
        text = str(word)
        if "$" in text:
            def value(found):
                known = self.vars.get(found.group(1) or found.group(2), found.group(0))
                self.makes(len(known))
                return known

            text = _VARIABLE.sub(value, text)
            if len(text) > len(word) + _MAX_VALUE * 4:
                raise TooMuch("a variable in it grows too long")
        if text == "~" or text.startswith(("~/", "~\\")):
            text = self.home + text[1:]
        return text

    def names(self, word):
        """The file names one word stands for, before the shell opens them."""
        words = [str(word)]
        for name, values in self.loops.items():  # for f in a b; do echo x > $f
            spelled = ("$" + name, "${" + name + "}")
            if any(each in words[0] for each in spelled):
                words = [self.swap(self.swap(w, spelled[1], v), spelled[0], v) for w in words for v in values]
                self.check_count(words)
        names = [self.expand(each) for each in words]
        if getattr(word, "quoted", False):
            return names
        finished, waiting = [], names
        while waiting:
            name = waiting.pop()
            braces = next((b for b in _BRACES.finditer(name) if "," in b.group(1)), None)
            if not braces:
                finished.append(name)
                continue
            parts = braces.group(1).split(",")
            self.check_count(finished, waiting, parts)
            self.makes(len(parts) * len(name))
            waiting.extend(name[:braces.start()] + part + name[braces.end():] for part in reversed(parts))
        return finished

    def check_count(self, *lists):
        if sum(map(len, lists)) > MAX_NAMES:
            raise TooMuch("it names more than %d files" % MAX_NAMES)

    def matches(self, path):
        """What a glob stands for right now. Never the whole of a huge folder."""
        found = list(islice(glob.iglob(path), _MAX_GLOB + 1))
        if len(found) > _MAX_GLOB:
            self.cannot_name("%s matches more than %d files" % (path, _MAX_GLOB))
        return found[:_MAX_GLOB]

    def write(self, word, folder=False):
        """`folder`: everything below it changes too (rm -r, mv)."""
        for name in self.names(word):
            if not name or _NOT_FILES.match(name) or name.startswith("&"):
                continue
            if "$" in name or "`" in name:
                self.cannot_name(name[:80])
            if len(name) > _MAX_VALUE * 4:
                raise TooMuch("the name of a file in it is too long")
            for path in self.resolve(name):
                paths = [path]
                if not getattr(word, "quoted", False) and any(ch in name for ch in "*?["):
                    paths += self.matches(path)
                for each in paths:
                    self.add(each)
                    if folder and (os.path.isdir(each) or not os.path.exists(each)):
                        # A rule for "secrets/**" has to see "secrets/".
                        self.add(os.path.join(each, ""))
                        for inside in self.below(each):
                            self.add(inside)

    def below(self, root, names=(), files_only=False):
        """Files under `root`, of those `names` (find -name) when given."""
        if os.path.islink(root) or not os.path.isdir(root) or os.path.basename(os.path.normpath(root)) in _SKIP_FOLDERS:
            return []
        found, seen = [], 0
        for folder, folders, files in os.walk(root):
            folders[:] = [f for f in folders if f not in _SKIP_FOLDERS]
            for name in files + ([] if files_only else folders):
                seen += 1
                if not names or any(fnmatch.fnmatch(name, pattern) for pattern in names):
                    found.append(os.path.join(folder, name))
            if seen > _MAX_WALK * 20 or len(found) > _MAX_WALK or time.monotonic() > self.stop_at:
                self.cannot_name("%s holds more files than can be listed" % root)
                break
        return found[:_MAX_WALK]

    def resolve(self, name):
        if os.path.isabs(name) or re.match(r"^[A-Za-z]:[\\/]", name) or not self.cwds:
            return [name]
        return [os.path.join(cwd, name) for cwd in self.cwds]

    # -- commands ------------------------------------------------------------

    def read(self, text, powershell=False, depth=0, given=None):
        """`given` is what a pipe or a caller hands to all of it."""
        if not text:
            return
        if depth > _MAX_DEPTH:
            raise TooMuch("its commands are nested too deep")
        tokens, inner = _lex(text, powershell, self.stop_at)
        inner = deque(inner)
        words, targets, stack, i = [], [], [], 0
        fed, chain, waiting = False, [[None]], []
        piped = given  # what a pipe hands to the group or loop being read
        cases = 0  # how many `case` are open
        lead = 0  # so many keywords stand before the command in `words`
        names = names_before = True  # until now `words` only sets variables
        compares = False  # a [[ is still open

        def finish():
            """Read the command in `words`, with the input it is given."""
            nonlocal words, targets, fed, compares
            self.input, self.fed, self.reads, self.compares = given, fed or given is not None, None, compares
            compares = self.in_test(words) or (compares and "]]" not in words)
            self.command(words, powershell, depth)
            self.compares = False
            self.keep(words, targets)
            if self.reads:  # so is what stands before it in the pipe
                for each in chain:
                    each[0] = each[0] or self.reads
            words, targets, fed = [], [], False

        while i < len(tokens):
            while inner and inner[0][0] <= i:  # $( ) runs before the command it stands in
                self.nested(inner.popleft()[1], powershell, depth)
            kind, value = tokens[i]
            i += 1
            if kind == "word":
                if not words:
                    lead, names = 0, True
                keyword = lead == len(words) and not value.quoted and value in _KEYWORDS and value != "esac"
                words.append(value)
                lead, names_before = lead + keyword, names
                names = names and (keyword or value in _DECLARES or value.startswith("-") or _ASSIGNMENT.match(value) is not None)
                behind = len(words) - lead
                if value == "in" and behind == 3 and words[lead] == "case" and not (powershell or words[lead].quoted or value.quoted):
                    cases, words = cases + 1, []
                    i = _after_pattern(tokens, i)
                elif value == "esac" and behind == 1 and not value.quoted:
                    cases = max(0, cases - 1)
            elif kind == "heredoc":
                reads = waiting.pop(0)[0] if waiting else None
                if reads:
                    reads(value)
            elif value in ("<<", "<<-"):
                waiting.append(chain[-1])
                fed = True
                i += 1  # the marker
            elif value in _READ_OPS:
                fed = True
                if i < len(tokens) and tokens[i][0] == "word":
                    if value == "<<<":
                        given = self.expand(tokens[i][1])
                    elif value == "<":
                        texts = [t for t in map(self.text_of, self.resolve(self.expand(tokens[i][1]))) if t is not None]
                        given = (texts[0] or _UNKNOWN) if texts else given
                i += 1  # the file that is read
            elif value in _WRITE_OPS:
                if i < len(tokens) and tokens[i][0] == "word":
                    target = tokens[i][1]
                    if not (compares or self.in_test(words)) or not re.search(r"[$`]", target):  # sh knows no [[ and writes
                        if not (value == ">&" and re.match(r"^\d+-?$|^-$", target)):
                            self.write(target)
                            targets.append(target)
                    i += 1
            elif value == "(" and not powershell and words and tokens[i:i + 1] == [("op", ")")] and len(_after_keywords(words)) == 1:
                words = []  # python() { ...; } gives a name, it runs nothing
                i += 1
            elif value == "(" and not powershell and words and names_before and _ARRAY.match(words[-1]) and _items(tokens, i) is not None:
                name, names = _ARRAY.match(words.pop()).group(1), True
                items = _items(tokens, i)
                self.arrays[name] = (self.arrays.get(name, []) if tokens[i - 2][1].endswith("+=") else []) + items
                self.check_count(self.arrays[name])
                self.set(name, self.expand(self.arrays[name][0]) if self.arrays[name] else "")
                i += next(n for n, token in enumerate(tokens[i:]) if token == ("op", ")")) + 1
            elif value == "(":
                before = given
                finish()
                stack.append((list(self.cwds), list(self.folders), piped))
                given = piped = piped if before is None else before
            elif value == ")":
                finish()
                if stack:
                    self.cwds, self.folders, piped = stack.pop()
                    given = None
            elif value in ("|", "|&"):
                output = self.output(words, given)
                closes = words[:1] and words[0] in _CLOSES
                finish()
                given = output
                piped = None if closes else piped
                chain.append([None])
                while tokens[i:i + 1] == [("op", "\n")]:  # the line goes on
                    i += 1
            elif value in _SEPARATORS:
                if given is not None and words[:1] and words[0] in _OPENS:
                    piped = given
                elif words[:1] and words[0] in _CLOSES:
                    piped = None
                goes_on = value in ("&&", "||") or value == "\n" and not words
                finish()
                compares = compares and goes_on
                given, chain = piped, [[None]]
                if cases and value == ";" and tokens[i:i + 1] in ([("op", ";")], [("op", "&")]):  # ;; ;& ;;&
                    i += 2 if tokens[i:i + 2] == [("op", ";"), ("op", "&")] else 1
                    i = _after_pattern(tokens, i)
        for _, part in inner:
            self.nested(part, powershell, depth)
        finish()

    @staticmethod
    def in_test(words):
        """Between [[ and ]] a > compares. `echo [[ > file` still writes."""
        first = next((w for w in words if w not in _KEYWORDS), None)
        return first == "[[" and "]]" not in words

    def output(self, words, given=None):
        """What a command prints into a pipe, if the line itself says so."""
        words = [w for w in words if w not in _KEYWORDS]
        name = self.program(words[0]) if words else ""
        args = [self.expand(w) for w in words[1:]]
        if name == "echo":
            explains = False
            while args and re.match(r"^-[neE]+$", args[0]):
                explains = explains or "e" in args[0]
                args = args[1:]
            text = " ".join(args)
            if not explains:  # sh reads fewer escapes than echo -e
                text = re.sub(r"\\\\|\\(?=[^abcfnrtv0-7]|$)", lambda _: "\\\\", text)
            return _ansi(text)
        if name == "printf" and args:
            text, rest = _ansi(re.sub(r"\\0(?![0-7])", r"\\n", args[0])), deque(args[1:])  # for xargs -0
            text = re.sub(r"%[a-z]", lambda found: rest.popleft() if rest else found.group(0), text)
            return " ".join([text, *rest])
        if name == "cat" and not args and given is not None:
            return given
        if name == "cat" and len(args) == 1:
            text = next((t for t in map(self.text_of, self.resolve(args[0])) if t), None)
            if text:
                return text
        return _UNKNOWN

    # -- scripts -------------------------------------------------------------

    def keep(self, words, targets):
        """Remember the text this command puts in a file: the line may run it next."""
        words = [w for w in words if w not in _KEYWORDS]
        name = self.program(words[0]) if words else ""
        operands = _operands(words[1:])[0]
        if name == "tee":
            targets = targets + operands
        paths = [os.path.normpath(path) for word in targets for each in self.names(word) for path in self.resolve(each)]
        if not paths:
            return

        def store(text):
            for path in paths:
                self.makes(len(text) + len(self.made.get(path) or ""))
                self.made[path] = (self.made[path] + "\n" if self.made.get(path) else "") + text

        if name in ("echo", "printf"):
            store(self.output(words))
        elif name == "tee" or (name == "cat" and not operands):
            if self.input is not None and self.input is not _UNKNOWN:
                store(self.input)
            else:
                self.reads = self.reads or store
        for path in paths:
            self.made.setdefault(path, None)

    def text_of(self, path):
        """The text of a script this session wrote. None: not one of those.
        False: it is, but the text is not known."""
        path = os.path.normpath(path)
        if path in self.made:
            return self.made[path] or False
        if any(os.path.normpath(each) == path for each in self.found):
            return False  # this line writes it, in a way that does not show the text
        return self.script_text(path) if self.script_text else None

    def run_file(self, word, language, depth, here=False):
        """A script file is run. `language`: "" for the one the file says."""
        for name in self.names(word):
            if name.startswith("/dev/fd/"):
                self.cannot_name("what the script from <( ) does")
            for path in self.resolve(name):
                text = self.text_of(path)
                if text is False:
                    self.cannot_name("what %s does" % name[-60:])
                if not text or path in self.running:
                    continue
                self.running.add(path)
                spoken = language or code_language(path, text)
                if spoken in ("sh", "powershell"):
                    (self.read if here else self.nested)(text, spoken == "powershell", depth + (1 if here else 0))
                else:
                    self.code(text, spoken, depth)
                self.running.discard(path)

    def code(self, text, language, depth):
        """A program that is not a shell script. It is read, not run, so what it
        writes is every name spelled out in it that is not plainly only read."""
        names, commands, writes = code_writes(text, language)
        for name in names:
            word = _Word(name)
            word.quoted = True
            self.write(word)
        before, self.in_program = self.in_program, True
        for command in commands:
            if len(command) == 1:
                self.nested(command[0], False, depth)
            else:
                self.command([_Word(each) for each in command], False, depth + 1)
        self.in_program = before
        if writes:
            self.cannot_name("every file the %s program changes" % language)

    def text_from(self, script):
        """bash -c "$(cat a.sh)": what runs is what another command prints."""
        printed = re.match(r"^\s*(?:\$\(|`)\s*(?:(?:cat|<)\s*([^\s;|&<>$`()'\"]+)\s*(?:\)|`)\s*$)?", str(script))
        if printed and printed.group(1) and any(self.text_of(path) for path in self.resolve(self.expand(printed.group(1)))):
            self.run_file(_Word(printed.group(1)), "sh", 1)
        elif printed:
            self.cannot_name("what the text from $( ) does")

    def takes_orders(self, name, reads):
        """The command does what it is told on its input."""
        self.reads = reads
        if self.input is _UNKNOWN:
            self.cannot_name("what %s reads from the pipe" % name)
        elif self.input:
            reads(self.input)
        elif self.in_program:
            self.cannot_name("what %s is told by the program that starts it" % name)
        elif not self.fed:
            # Some agents can type into a program that is still running, and no
            # hook hears about it. So the last moment to check is before it opens.
            raise Waits("it opens %s and waits for typed commands, which no rule can see (hand them over with the call instead)" % name)

    def command(self, words, powershell, depth):
        given, words = words, []
        for word in given:
            words += self.items_of(word)
            if len(words) > MAX_COMMAND:
                break
        self.check_words(words)
        while words:  # each round takes off a keyword, an assignment or a wrapper
            if time.monotonic() > self.stop_at:
                raise TooMuch(_TOO_SLOW)
            if words[0] in _KEYWORDS:
                words = words[1:]
                continue
            if words[0] == "function" and not powershell:  # function f { rm x; }
                words = words[2:]
                continue
            if powershell:
                assigned = _PS_ASSIGNMENT.match(words[0])
                if assigned and assigned.group(2) is not None:
                    self.set(assigned.group(1), self.expand(" ".join([assigned.group(2)] + words[1:])))
                    return
                if assigned and words[1:2] == ["="]:
                    self.set(assigned.group(1), self.expand(" ".join(words[2:])))
                    return
                if words[0] in ("&", "."):
                    words = words[1:]
                    continue
            else:
                assigned = _ASSIGNMENT.match(words[0])
                if assigned:
                    if len(words) == 1:  # "F=.env" on its own sets it for later commands
                        self.set(assigned.group(1), self.expand(assigned.group(2)))
                    words = words[1:]
                    continue
            name = self.program(words[0])
            if name in _RUNNERS and words[1:2] and words[1] in _RUNNERS[name]:  # npm exec, yarn dlx
                name, words = "npx", words[1:]
            if name not in _WRAPPERS:
                break
            value_flags, words = _WRAPPERS[name], words[1:]
            wrapped = words
            while words and (words[0].startswith("-") or (name == "env" and _ASSIGNMENT.match(words[0]))):
                if name == "env" and re.match(r"^(?:-[a-z0]*S|--split-string)", words[0]):  # env -S "rm x"
                    line, rest = re.sub(r"^(?:-[a-z0]*S|--split-string)=?", "", words[0]), words[1:]
                    if not line:
                        line, rest = "".join(rest[:1]), rest[1:]
                    self.nested(self.expand(" ".join([line] + [shlex.quote(w) for w in rest])), False, depth)
                    return
                if name in ("npx", "npm", "flock") and words[0] in ("-c", "--call", "--command") and len(words) > 1:
                    self.nested(self.expand(words[1]), False, depth)
                    return
                takes = words[0] in value_flags or (name in ("sudo", "doas") and re.match(r"^-[a-zA-Z]+[ugpCTU]$", words[0]))
                words = words[2:] if takes else words[1:]
            if name in _SKIPS_OPERAND:
                words = words[1:]
                while name == "flock" and words[:1] in (["-c"], ["--command"]):
                    self.nested(self.expand(" ".join(words[1:])), False, depth)
                    return
            if name == "watch":  # it hands the words to a shell as one text
                self.nested(" ".join(self.expand(w) for w in words), False, depth)
                return
            flags = wrapped[:len(wrapped) - len(words)]
            if name == "command" and any(re.match(r"^-[pvV]*[vV]", f) for f in flags):
                return  # it only says where a program is
            if name in ("strace", "ltrace", "time") and "-o" in flags[:-1]:
                self.write(flags[flags.index("-o") + 1])
            if name in ("sudo", "doas") and not words and any(_has_flag(f, "is") or f in ("--login", "--shell") for f in flags):
                self.takes_orders("a shell", lambda text: self.nested(text, False, depth))
            if name == "xargs" and words:
                self.xargs(flags, words, powershell, depth)
                return
        if words:
            if any(ch in words[0] for ch in "/\\") or re.search(r"\.(?:sh|bash|zsh|ps1|py|js|mjs|cjs|ts|rb|pl)$", words[0]):
                self.run_file(words[0], "", depth)
            name = self.program(words[0])
            if (len(words) > 1 or "[" in name) and name.startswith("$") and not powershell and not self.compares:
                self.cannot_name("the files %s changes" % name[:40])
            self.run(name, words[1:], powershell, depth)

    def items_of(self, word):
        """"${LIST[@]}" is every item of LIST, as a word of its own."""
        found = _ALL_OF_ARRAY.match(word)
        return self.arrays.get(found.group(1), [word]) if found else [word]

    def check_words(self, words):
        """No command line can be this long, so this one was put together here."""
        if len(words) > MAX_COMMAND or sum(map(len, words)) > MAX_COMMAND * 2:
            raise TooMuch("it is longer than %d characters" % MAX_COMMAND)

    def program(self, word):
        text = self.expand(word)
        found = _WHICH.match(text)  # $(which rm) x
        name = re.split(r"[\\/]", found.group(1) if found else text)[-1].lower()
        return name[:-4] if name.endswith((".exe", ".cmd")) else name

    def xargs(self, flags, words, powershell, depth):
        """`... | xargs COMMAND`: the input becomes arguments."""
        name = self.program(words[0])
        self.fed, given = True, dict(zip(flags, flags[1:]))
        mark = next((f[2:] or str(given.get("-I", "{}")) for f in flags if f.startswith("-I")), None)
        split = next((_ansi(f[2:] or str(given.get("-d", ""))) for f in flags if f.startswith("-d")), "")
        size = next((f[2:] or str(given.get(f[:2], "")) for f in flags if re.match(r"^-[nL]", f)), "")

        def hand_over(text):
            if mark is not None or split:
                items = [item.strip() for item in text.split(split or "\n") if item.strip()]
            else:
                items = [item.strip("'\"") for item in re.split(r"[\s\0]+", text) if item]
            self.check_count(items)
            step = 1 if mark is not None else int(size) if size.isdigit() and int(size) else len(items) or 1
            self.fed, self.input = True, None
            for at in range(0, len(items), step):
                some = [_Word(item) for item in items[at:at + step]]
                if mark is not None:
                    some = [_Word(self.swap(w, mark, some[0])) if mark in w else w for w in words]
                self.command(some if mark is not None else words + some, powershell, depth + 1)
                self.fed, self.input = True, None

        if self.input is not None and self.input is not _UNKNOWN:
            hand_over(self.input)
            return
        before, self.input = len(self.found), None
        self.command(words, powershell, depth + 1)
        self.reads = hand_over
        if len(self.found) > before or name in _WRITERS or any(self.program(w) in _WRITERS for w in words[1:] if name in _WRAPPERS):
            self.cannot_name("the files xargs hands to %s" % str(words[0])[:40])

    def run(self, name, args, powershell, depth):
        if name == "for" and len(args) > 2 and args[1] == "in":
            values = []
            for value in args[2:]:
                for each in self.names(value):
                    values.append(each)
                    if not getattr(value, "quoted", False) and any(ch in each for ch in "*?["):
                        values.extend(match for path in self.resolve(each) for match in self.matches(path))
                self.check_count(values)
            self.loops[str(args[0])] = values
        elif name in ("export", "declare", "local", "readonly"):
            for arg in args:
                assigned = _ASSIGNMENT.match(arg)
                if assigned:
                    self.set(assigned.group(1), self.expand(assigned.group(2)))
        elif name in ("cd", "pushd", "chdir", "set-location", "sl", "push-location"):
            if name in ("pushd", "push-location"):
                self.folders.append(list(self.cwds))
            self.change_folder([a for a in args if not (a.startswith("-") and len(a) > 1 or a.lower() == "/d")])
        elif name in ("popd", "pop-location"):
            if self.folders:
                self.cwds = self.folders.pop()
        elif name in ("eval", "iex", "invoke-expression"):
            script = " ".join(self.expand(a) for a in args)
            if not powershell and ("$(" in script or "`" in script):
                self.cannot_name("what eval runs")
            self.read(script, powershell, depth + 1)
        elif name == "trap" and args:
            self.nested(self.expand(args[0]), False, depth)
        elif name in ("source", ".") and args:
            self.run_file(args[0], "powershell" if powershell else "sh", depth, here=True)
        elif name in _SHELLS:
            how, script = _shell_script(args)
            if how == "text":
                self.text_from(script)
                self.nested(str(script), False, depth)
            elif how == "file":
                self.run_file(script, "sh", depth)
            elif how == "input":
                self.takes_orders(name, lambda text: self.nested(text, False, depth))
        elif name in _POWERSHELLS:
            lowered = [re.sub(r"^/(?=\w+$)", "-", a.lower()) for a in args]
            for i, arg in enumerate(lowered):
                if i and _POWERSHELL_VALUES.match(lowered[i - 1]):
                    continue
                if not arg.startswith("-") and not arg.endswith(".ps1"):  # powershell "Get-Date"
                    self.nested(" ".join(args[i:]), True, depth)
                    break
                if arg in ("-command", "-c") and i + 1 < len(args) and args[i + 1] != "-":
                    self.nested(" ".join(args[i + 1:]), True, depth)
                    break
                if (arg in ("-file", "-f") and i + 1 < len(args)) or not arg.startswith("-") and arg.endswith(".ps1"):
                    self.run_file(args[i + 1] if arg.startswith("-") else args[i], "powershell", depth)
                    break
                if arg in ("-version", "-v", "-help", "-?", "-h", "-encodedcommand", "-e", "-enc", "-ec", "--version", "--help"):
                    if "e" in arg[1:3] and "h" not in arg:
                        self.cannot_name("what the encoded command does")
                    break
            else:
                self.takes_orders(name, lambda text: self.nested(text, True, depth))
            if "-noexit" in lowered and not self.fed:
                self.takes_orders(name, lambda text: self.nested(text, True, depth))
        elif name == "cmd":
            at = next((i for i, a in enumerate(args) if a.lower() in ("/c", "/k", "//c", "//k")), None)
            if at is not None:
                self.nested(" ".join(args[at + 1:]), False, depth)
            if (at is None or args[at].lower().endswith("k")) and "/?" not in args:
                self.takes_orders(name, lambda text: self.nested(text, False, depth))
        elif name in ("su", "script"):
            operands, flags = _operands(args, ("-c", "--command", "-s", "--shell", "-g", "-G", "-T", "-E", "-I", "-O", "-B", "-m"))
            text = next((args[i + 1] for i, a in enumerate(args[:-1]) if re.match(r"^-[a-z]*c$", a)), None) or flags.get("--command")
            if name == "script":
                operands = [o for o in operands if o is not text]
                for operand in operands[:1]:
                    self.write(operand)
                if len(operands) > 1 and not text:  # script -q file npm test
                    self.command(operands[1:], powershell, depth + 1)
                    return
            if text:
                self.nested(str(text), False, depth)
            elif not any(a in ("--version", "--help", "-V", "-h") for a in args):
                self.takes_orders(name, lambda text: self.nested(text, False, depth))
        elif name in ("uv", "poetry", "pipenv", "pdm", "rye", "hatch") and args[:1] == ["run"]:
            rest = args[1:]
            while rest and rest[0].startswith("-"):
                rest = rest[2:] if rest[0] in ("--with", "--python", "-p", "--directory", "--project", "--extra", "--group", "-e") else rest[1:]
            self.command(rest, powershell, depth + 1)
        elif name in INLINE_CODE or re.match(r"^(?:python|pypy)[\d.]*$", name):
            self.interpreter(name, args, depth)
        elif name in AWK_PROGRAMS:
            self.awk(args, depth)
        elif name in _PS_WRITES or (powershell and name in ("rm", "del", "erase", "cp", "copy", "mv", "move")):
            alias = {"rm": "ri", "del": "ri", "erase": "ri", "cp": "cpi", "copy": "cpi", "mv": "mi", "move": "mi"}.get(name, name)
            self.cmdlet(alias, args)
        elif name in _ALL_OPERANDS:
            operands, flags = _operands(args, _ALL_OPERANDS[name])
            if name in _PACKERS and any(_has_flag(f, "clt") or f in ("--stdout", "--list", "--test") for f in flags):
                return
            keeps = name in _PACKERS and any(_has_flag(f, "k") or f == "--keep" for f in flags)
            whole = name == "rmdir" or (name == "rm" and any(_has_flag(f, "rR") or f == "--recursive" for f in flags))
            whole = whole or name == "rimraf"
            for operand in operands:
                if not (keeps or name in ("del", "erase") and re.match(r"^/[a-zA-Z]$", operand)):
                    self.write(operand, folder=whole)
                if name in _PACKERS:  # gunzip x.gz writes x
                    plain = re.sub(r"\.(?:gz|bz2|xz)$", "", operand)
                    self.write(_Word(plain if plain != operand else operand + ".gz"))
        elif name in _TO_DESTINATION:
            self.to_destination(name, args)
        elif name == "sed":
            self.in_place(name, args)
            operands, _ = _operands(args, ("-e", "-f", "--expression", "--file"))
            scripts = [str(a) for before, a in zip(args, args[1:]) if before in ("-e", "--expression")] \
                + [a[2:] for a in args if re.match(r"^-e.", a)] + [a[13:] for a in args if a.startswith("--expression=")]
            for file in (sed_file for script in scripts or [str(o) for o in operands[:1]] for sed_file in sed_writes(script)):
                self.write(_Word(file))
        elif name == "dd":
            for arg in args:
                if arg.startswith("of="):
                    self.write(_Word(arg[3:]))
        elif name == "find":
            self.find(args, powershell, depth)
        elif name in ("curl", "wget"):
            self.download(name, args)
        elif name == "git":
            self.git(args)
        elif name == "sort":
            _, flags = _operands(args, ("-o", "--output", "-k", "-t", "-T", "-S"))
            for word in (flags.get("-o"), flags.get("--output"), *(_Word(a[2:]) for a in args if re.match(r"^-o.", a))):
                if word:
                    self.write(word)
        elif name in ("tar", "bsdtar", "gtar"):
            self.tar(args)
        elif name in ("unzip", "patch", "cpio"):
            if not any(re.match(r"^(?:-[lptvZ]+|--dry-run|--list)$", a) for a in args):
                self.cannot_name("the files %s writes" % name)
        elif name == "tmux" or name == "screen":
            self.types_into(name, args, depth)
        else:
            self.other(name, args, depth)

    def other(self, name, args, depth):
        """A program this reader has no rules for: what its flags say it writes,
        and the scripts of this session that it is handed."""
        if name in _ONLY_LOOKS or name.startswith("$"):
            return
        flags = [str(a) for a in args[:200]]
        if name == "openssl":
            flags = [re.sub(r"^-(?=(?:out|keyout)$)", "--", f) for f in flags]
        for i, flag in enumerate(flags):
            glued = re.match(r"^--(?:output|out|outfile|out-file|output-file|keyout|dest)=(.+)$", flag, re.DOTALL)
            if glued:
                self.write(_Word(glued.group(1)))
            elif flag in ("-o", "--output", "--out", "--outfile", "--out-file", "--output-file", "--keyout", "--dest") or (flag == "-f" and name == "ssh-keygen"):
                if i + 1 < len(args) and not str(args[i + 1]).startswith("-") and not (flag == "-o" and name in _OTHER_O):
                    self.write(args[i + 1])
        operands, _ = _operands(args)
        if name in ("zip", "7z"):
            for operand in operands[1 if name == "7z" else 0:][:1]:
                self.write(operand if "." in operand else _Word(operand + ".zip"))
        elif name in ("docker", "podman", "kubectl") and "cp" in operands[:2]:
            if ":" not in operands[-1]:
                self.write(operands[-1])
        elif self.in_its_place(name, flags):
            for operand in operands:
                if re.search(r"[./]", operand) and not re.search(r"[=\s]", operand):
                    self.write(operand)
            return
        elif name in _FORMATTERS:
            return
        for operand in operands[:50]:
            if _IS_SCRIPT.search(str(operand)):
                self.run_file(operand, "", depth)

    @staticmethod
    def in_its_place(name, flags):
        """prettier --write a.js, gofmt -w a.go, black a.py: the file it reads is the one it changes."""
        if name in ("black", "isort"):
            return not {"--check", "--diff"} & set(flags)
        if {"--write", "--fix", "--in-place", "--inplace"} & set(flags) or (name in ("ruff", "deno", "biome") and flags[:1] == ["format"]):
            return True
        short = {"gofmt": "w", "goimports": "w", "shfmt": "w", "prettier": "w", "yq": "i", "clang-format": "i", "autopep8": "i"}.get(name)
        return bool(short) and any(re.match(r"^-[a-zA-Z]*" + short, flag) for flag in flags)

    def types_into(self, name, args, depth):
        """tmux send-keys "rm x" Enter: a hand on another terminal."""
        words = [str(a) for a in args]
        if name == "screen":
            if "stuff" in words:
                self.nested(" ".join(words[words.index("stuff") + 1:]), False, depth, _UNKNOWN)
                return
            while args and args[0].startswith("-"):  # -dmS NAME, then the command as it is
                args = args[2:] if re.match(r"^-[a-zA-Z]*[ScehpsTt]$", args[0]) else args[1:]
            self.input = _UNKNOWN  # who types there does it with `screen -X stuff`
            self.command(args, False, depth + 1)
            return
        at = next((i for i, w in enumerate(words) if w in _TMUX_RUNS), None)
        if at is None:
            return
        operands, _ = _operands(args[at + 1:], ("-t", "-s", "-n", "-c", "-e", "-x", "-y", "-F", "-l", "-p", "-N"))
        text = " ".join(self.expand(o) for o in operands if not re.match(r"^(?:Enter|Escape|Space|Tab|BSpace|(?:[CMS]-)+\w+)$", o))
        self.nested(text, False, depth, _UNKNOWN)

    def interpreter(self, name, args, depth):
        """python, node, perl, ruby ... with a program, a file or neither."""
        language = _SPEAKS.get(name, "python" if name.startswith(("python", "pypy")) else name)
        if name in ("deno", "bun") and args[:1] == ["test"]:  # without a file it runs the tests of the project
            for each in _operands(args[1:])[0]:
                self.run_file(each, language, depth)
            return
        if name in ("deno", "bun") and args[:1] in (["run"], ["repl"]):
            args = args[1:]
        elif name == "bun" and not args:
            return  # it explains itself
        texts, script, i = [], None, 0
        if name == "deno" and args[:1] == ["eval"]:
            texts, args = [" ".join(a for a in args[1:] if not a.startswith("-"))], []
        while i < len(args):
            arg = args[i]
            inline = INLINE_CODE[language].match(arg)
            if inline:
                glued = inline.group(1)
                texts.append(glued if glued else str(args[i + 1]) if i + 1 < len(args) else "")
                i += 1 if glued else 2
                if language == "python":
                    break
                continue
            if not arg.startswith("-") or arg == "-":
                script = arg
                break
            if language == "python" and arg.startswith("-m"):
                module = arg[2:] or (args[i + 1] if i + 1 < len(args) else "")
                for path in (module.replace(".", "/") + ".py", module.replace(".", "/") + "/__main__.py"):
                    self.run_file(_Word(path), language, depth)
                # python -m pytest a_test.py: a module that may run what it is given
                self.other(module, args[i + 1:], depth)
                return
            if language == "node" and arg in ("--test", "--v8-options", "--completion-bash"):
                for each in args[i + 1:]:
                    self.run_file(each, language, depth)
                return
            i += 2 if takes_value(language, arg) else 1
        if name == "perl":
            self.in_place(name, args)
        if texts:
            self.code("\n".join(texts), language, depth)
        elif script is not None and script != "-":
            self.run_file(script, language, depth)
        if any(re.match(r"^(?:--?version|--?help|-h|-V|-m|-i|--ini|--r[a-z] .*)$" if language == "php" else r"^(?:--?version|--?help(?:-[a-z]+)*|-h|-VV?)$", a) or (a == "-v" and language != "python") for a in args):
            return
        if not texts and script in (None, "-"):
            self.takes_orders(name, lambda text: self.code(text, language, depth))
        elif not self.fed and language in ("python", "node") and any(_has_flag(a, "i") or a == "--interactive" for a in args[:i]):
            self.takes_orders(name, lambda text: self.code(text, language, depth))

    def awk(self, args, depth):
        """awk 'PROGRAM' files. `print > "x"` writes, `print | "cmd"` runs cmd."""
        operands, flags = _operands(args, ("-F", "-v", "-f", "-i", "--field-separator", "--assign", "--file", "--include"))
        values = {}
        for i, arg in enumerate(args):
            glued = re.match(r"^(?:-v|--assign=)(.+)$", arg, re.DOTALL)
            assigned = _ASSIGNMENT.match(glued.group(1) if glued else str(args[i + 1]) if arg in ("-v", "--assign") and i + 1 < len(args) else "")
            if assigned:
                values[assigned.group(1)] = assigned.group(2)
        script = flags.get("-f") or flags.get("--file")
        texts = [t for path in self.resolve(self.expand(script)) for t in [self.text_of(path)] if t] if script else [str(o) for o in operands[:1]]
        for text in texts:
            names, commands, unsure = awk_writes(text, values)
            for name in names:
                self.write(_Word(name))
            for command in commands:
                self.nested(command, False, depth)
            if unsure:
                self.cannot_name("every file the awk program writes")
        if flags.get("-i") == "inplace" or flags.get("--include") == "inplace":
            for operand in operands if script else operands[1:]:
                self.write(operand)

    def tar(self, args):
        """tar -cf OUT files, tar czf OUT files. What x unpacks has no name here."""
        if not args:
            return
        letters = "".join(a.lstrip("-") for i, a in enumerate(args) if (i == 0 and not a.startswith("--")) or re.match(r"^-[a-zA-Z]+$", a))
        if "x" in letters or any(a in ("--extract", "--get") for a in args):
            self.cannot_name("the files tar unpacks")
            return
        if not (set("cru") & set(letters)) and not any(a in ("--create", "--append", "--update") for a in args):
            return
        for i, arg in enumerate(args):
            glued = re.match(r"^--file=(.+)$", arg, re.DOTALL)
            if glued:
                self.write(_Word(glued.group(1)))
            elif i + 1 < len(args) and (arg == "--file" or re.match(r"^-[a-zA-Z]*f$", arg) or (i == 0 and "f" in arg and re.match(r"^[a-zA-Z]+$", arg))):
                self.write(args[i + 1])

    def find(self, args, powershell, depth):
        """find ROOTS [-name PATTERN] -delete | -exec COMMAND {} ;"""
        at = next((i for i, a in enumerate(args) if a.startswith("-") or a in ("(", "!")), len(args))
        roots, tests = args[:at] or [_Word(".")], args[at:]
        for i, arg in enumerate(tests[:-1]):
            if arg in ("-fprint", "-fprint0", "-fprintf", "-fls"):
                self.write(tests[i + 1])
        names = [tests[i + 1] for i, a in enumerate(tests[:-1]) if a in ("-name", "-iname")]
        spelled = [tests[i + 1] for i, a in enumerate(tests[:-1]) if a in ("-path", "-wholename", "-ipath")]
        action = next((i for i, a in enumerate(tests) if a in ("-exec", "-execdir", "-ok", "-okdir")), None)
        if "-delete" in tests:
            command = None
        elif action is not None:
            command = tests[action + 1:]
            end = next((i for i, a in enumerate(command) if a in (";", "+")), len(command))
            command = command[:end]
            program = self.program(command[0]) if command else ""
            if command and "/" in command[0]:
                self.run_file(command[0], "", depth)
            if not (program in _WRITERS or program in _SHELLS or program in _WRAPPERS or program in AWK_PROGRAMS or program in INLINE_CODE or program.startswith("python")):
                return  # it only reads: no need to look for the files
        else:
            return
        found = []
        for root in roots:
            for name in self.names(root):
                for path in self.resolve(name):
                    below = self.below(path, names)
                    found += below or [os.path.join(path, names[0] if len(names) == 1 else "")]
        if command is None:
            for word in spelled:
                self.write(word)
            for each in found:
                self.add(each)
            return
        # One call with every file it finds now, in place of one call each.
        before, args = len(self.found), []
        for word in command[1:]:
            if word == "{}":
                args += spelled + [_Word(each) for each in found]
                if len(args) > MAX_NAMES * 10:
                    raise TooMuch("it names more than %d files" % (MAX_NAMES * 10))
            elif "{}" in word and self.program(command[0]) not in _SHELLS:
                args += [_Word(self.swap(word, "{}", each)) for each in found]
            else:
                args.append(word)
        self.fed, self.input = True, None
        self.command([command[0]] + args, powershell, depth + 1)
        if len(self.found) > before or self.program(command[0]) in _SHELLS:
            self.cannot_name("the files find hands to %s" % str(command[0])[:40])

    def nested(self, script, powershell, depth, given=None):
        saved = (list(self.cwds), list(self.folders), self.input, self.fed, self.reads)
        self.read(script, powershell, depth + 1, given)
        self.cwds, self.folders, self.input, self.fed, self.reads = saved

    def change_folder(self, args):
        target = self.expand(args[0]) if args else self.home
        here = self.cwds
        if target == "-":
            self.cwds, self.previous = self.previous or [], here
            return
        self.previous = here
        if "$" in target or "`" in target:
            # Unknown folder: later relative names stand on their own.
            self.cannot_name("the folder %s" % target[:60])
            self.cwds = []
            return
        moved = self.resolve(target)
        # A `cd` that fails leaves the shell where it was, so keep both places
        # unless the folder is there now.
        stay = [] if all(os.path.isdir(p) for p in moved) else here
        self.cwds = list(dict.fromkeys(moved + stay))[:_MAX_CWDS]
        if any(len(path) > _MAX_VALUE * 4 for path in self.cwds):
            raise TooMuch("the name of its folder grows too long")

    def to_destination(self, name, args):
        value_flags = _TO_DESTINATION[name] + (("-t", "--target-directory") if name in ("cp", "mv", "ln", "install") else ())
        operands, flags = _operands(args, value_flags)
        folder = flags.get("-t") or flags.get("--target-directory")
        if name == "install" and ("-d" in flags or "--directory" in flags):
            return
        if folder is None and len(operands) == 1 and name == "ln":
            self.write(_Word(os.path.basename(self.expand(operands[0]).rstrip("/\\"))))
            return
        if folder is None and len(operands) < 2:
            return
        sources, destination = (operands, folder) if folder is not None else (operands[:-1], operands[-1])
        if name in ("rsync", "scp") and re.match(r"^[^/\\]{2,}:", destination):
            return  # another machine
        text = self.expand(destination)
        into = folder is not None or len(sources) > 1 or text.endswith(("/", "\\")) or any(os.path.isdir(p) for p in self.resolve(text))
        self.write(destination)
        if into:
            self.write(_Word(os.path.join(text, "")))
        for source in sources:
            if into:
                for each in self.names(source):
                    self.write(_Word(os.path.join(text, re.split(r"[\\/]", each.rstrip("/\\"))[-1])))
            if name in ("mv", "move", "ren", "rename"):
                self.write(source, folder=True)

    def in_place(self, name, args):
        if not any(_IN_PLACE[name].match(a) for a in args):
            return
        operands, flags = _operands(args, ("-e", "-f", "-E") if name == "perl" else ("-e", "-f", "--expression", "--file"))
        operands = [o for o in operands if o]  # BSD: sed -i '' script file
        has_script = any(re.match(r"^(?:-e|-f|-E|--expression|--file)$", f) for f in flags)
        if name == "perl" and any(re.match(r"^-\w*[eE]$", a) for a in args):
            has_script = "-e" in flags or "-E" in flags
        for operand in operands if has_script else operands[1:]:
            self.write(operand)

    def download(self, name, args):
        """curl -o FILE, curl -O URL, wget -O FILE, wget URL, glued or not."""
        letter = "o" if name == "curl" else "O"
        value_flags = ("-o", "--output", "--output-dir", "-H", "-d", "--data", "-X", "-u", "-A", "-e", "-b", "-F", "-T") \
            if name == "curl" else ("-O", "--output-document", "-P", "--directory-prefix", "--header", "--post-data")
        operands, flags = _operands(args, value_flags)
        named = [flags[f] for f in ("-" + letter, "--output", "--output-document") if flags.get(f)]
        for i, arg in enumerate(args):  # -sSo file, -qO-, -ofile
            glued = None if arg.startswith("--") or arg == "-" + letter else re.match(r"^-[A-Za-z]*?%s(.*)$" % letter, arg, re.DOTALL)
            if glued:
                named.append(_Word(glued.group(1) or (args[i + 1] if i + 1 < len(args) else "")))
        folder = flags.get("--output-dir") if name == "curl" else flags.get("-P") or flags.get("--directory-prefix")
        for word in named:
            self.write(_Word(os.path.join(self.expand(folder), word)) if folder and word != "-" else word)
        by_url = any(re.match(r"^-[A-Za-z]*O|^--remote-name", a) for a in args) if name == "curl" else not named
        for url in operands if by_url and "--spider" not in args else ():
            base = re.split(r"[?#]", url)[0].rstrip("/").rsplit("/", 1)[-1]
            if base:
                self.write(_Word(os.path.join(self.expand(folder), base) if folder else base))

    def git(self, args):
        saved = list(self.cwds)
        while args and args[0].startswith("-"):
            if args[0] == "-C" and len(args) > 1:
                self.change_folder([args[1]])
            args = args[2:] if args[0] in ("-C", "-c", "--git-dir", "--work-tree") else args[1:]
        sub, rest = (args[0], args[1:]) if args else ("", [])
        operands, flags = _operands(rest, ("-s", "--source", "-b", "-B", "--orphan"))
        if sub == "rm" and "--cached" not in flags:
            for operand in operands:
                self.write(operand, folder=True)
        elif sub == "restore" and not (("--staged" in flags or "-S" in flags) and not ("--worktree" in flags or "-W" in flags)):
            for operand in operands:
                self.write(operand)
        elif sub == "mv":
            self.to_destination("mv", rest)
        elif sub == "checkout" and not any(f in flags for f in ("-b", "-B", "--orphan")):
            if "--" in rest:
                paths = rest[rest.index("--") + 1:]
            elif len(operands) > 1:  # git checkout HEAD~1 file
                paths = operands[1:]
            else:  # one word is a branch, unless a file has that name
                paths = [o for o in operands if any(os.path.isfile(p) for p in self.resolve(self.expand(o)))]
            for operand in paths:
                self.write(operand)
        elif sub == "clean" and not any(f in ("-n", "--dry-run") for f in flags):
            self.cannot_name("the untracked files git clean deletes")
        elif (sub == "reset" and "--hard" in flags) or sub == "apply":
            self.cannot_name("the files git %s changes" % sub)
        self.cwds = saved

    def cmdlet(self, name, args):
        parameters, positional = _PS_WRITES[name]
        plain, named, i = [], {}, 0
        while i < len(args):
            arg = args[i]
            if arg.startswith("-") and len(arg) > 1:
                key = arg[1:].rstrip(":").lower()
                if key not in _PS_SWITCHES and i + 1 < len(args):
                    named[key] = args[i + 1]
                    i += 1
            else:
                plain.append(arg)
            i += 1
        copies = name in ("copy-item", "cpi")
        # PowerShell accepts any unambiguous start of a parameter name.
        chosen = [w for key, w in named.items() if any(p.startswith(key) for p in parameters)]
        if name in ("new-item", "ni") and "path" in named and "name" in named:
            chosen = [_Word(os.path.join(named["path"], named["name"]))]
        whole = name in ("remove-item", "ri", "move-item", "mi")
        rest = plain[1:positional] if copies and not any(k in named for k in ("path", "literalpath")) else plain[:positional]
        for word in chosen + rest:
            for part in str(word).split(","):
                self.write(_Word(part.strip()) if "," in word else word, folder=whole)


# Words that begin and end a group which a pipe can feed.
_OPENS = frozenset(("{", "while", "until", "for", "if"))
_CLOSES = frozenset(("}", "done", "fi", "esac"))
_SKIPS_OPERAND = frozenset(("timeout", "flock", "gosu", "su-exec"))  # its first operand is not the command
_RUNNERS = {"npm": ("exec", "x"), "pnpm": ("exec", "dlx"), "yarn": ("exec", "dlx"), "bun": ("x",), "conda": ("run",), "mamba": ("run",)}
_TMUX_RUNS = frozenset(("send-keys", "send", "new-session", "new", "new-window", "neww", "split-window", "splitw", "respawn-pane", "run-shell", "run"))
# Parameters of powershell itself that take a value. It accepts them shortened.
_POWERSHELL_VALUES = re.compile(r"^-(?:ex\w*|ep|w\w*|i\w*|o\w*|config\w*|settings\w*|custom\w*|psc\w*)$")
_SPEAKS = {"nodejs": "node", "deno": "node", "bun": "node", "irb": "ruby", "pry": "ruby", "ipython": "python", "bpython": "python"}
_IS_SCRIPT = re.compile(r"\.(?:sh|bash|zsh|fish|ps1|py|js|mjs|cjs|ts|mts|cts|tsx|jsx|rb|pl|php|lua)$", re.IGNORECASE)
# Programs that look at a script, or keep it, without running it.
_ONLY_LOOKS = frozenset(("cat", "bat", "less", "more", "head", "tail", "ls", "stat", "file", "wc", "nl", "od", "xxd", "hexdump", "strings", "grep", "egrep", "fgrep",
                         "rg", "ag", "ack", "diff", "cmp", "comm", "cut", "tr", "uniq", "jq", "md5sum", "sha1sum", "sha256sum", "shasum", "cksum", "echo", "printf",
                         "test", "[", "[[", "chmod", "chown", "chgrp", "chattr", "realpath", "readlink", "basename", "dirname", "which", "type", "whereis", "ps", "kill",
                         "mkdir", "tsc", "mypy", "pyright", "pylint", "flake8", "shellcheck", "gh", "code", "cursor", "open", "export", "set", "unset", "alias",
                         "get-content", "gc", "select-string", "get-item", "get-childitem", "test-path", "write-output", "write-host", "ssh", "exit", "return"))
_FORMATTERS = frozenset(("prettier", "eslint", "stylelint", "biome", "ruff", "black", "isort", "gofmt", "goimports", "shfmt", "yq", "clang-format", "autopep8", "standard", "oxlint"))
# Programs whose -o is no file they write.
_OTHER_O = frozenset(("ssh", "sftp", "mosh", "mount", "kubectl", "oc", "helm", "journalctl", "systemctl", "docker", "podman", "lsof", "pytest", "useradd", "npm", "az", "gcloud",
                      "column", "pgrep", "aws", "zpool", "zfs", "sshfs", "ulimit", "shopt"))
_UNKNOWN = "\0"  # a pipe whose text the line does not show
_WHICH = re.compile(r"^(?:\$\(|`)\s*(?:which|command\s+-v|type\s+-p)\s+([\w./\\-]+)\s*(?:\)|`)$")
_PACKERS = frozenset(("gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz"))


def _shell_script(args):
    """Where a shell started with these arguments takes its script from:
    ("text", it), ("file", its name), ("input", None) or ("none", None)."""
    i = 0
    while i < len(args):
        arg = args[i]
        if arg in ("--version", "--help", "-version", "-help"):
            return "none", None
        if _has_flag(arg, "c"):
            return "text", next((a for a in args[i + 1:] if not a.startswith("-")), "")
        if arg == "-" or _has_flag(arg, "s"):
            return "input", None
        if not re.match(r"^[-+].", arg):
            return "file", arg
        i += 2 if re.match(r"^[-+][a-zA-Z]*[oO]$|^--(?:rcfile|init-file)$", arg) else 1
    return "input", None


# Programs that change the files they are given, for xargs and find -exec.
_WRITERS = frozenset(_ALL_OPERANDS) | frozenset(_TO_DESTINATION) | {"sed", "perl", "dd"}
_IN_PLACE = {
    "sed": re.compile(r"^(?:-[nErsuz]*i.*|--in-place.*)$", re.DOTALL),
    "perl": re.compile(r"^-[pnlaw0-9]*i.*$", re.DOTALL),
}


class WritePaths(list):
    """The paths, and what the reader could not tell."""
    unresolved = ()
    refused = None
    state = None


def shell_write_paths(command, cwd=None, powershell=False, script_text=None, state=None):
    """Paths `command` writes, moves or deletes, without repeats.

    A path inside `cwd` is listed twice, relative and absolute, because a rule
    can be written either way. Where a name goes through a symbolic link the
    real file is listed too. `unresolved` names writes the reader saw but could
    not resolve. `refused` is a reason why the command cannot be checked at all:
    treat it as a block. The list can be longer than MAX_PATHS.

    `script_text(path)` gives the text of a script this session wrote, False
    when it cannot be read, None for any other file.

    `state` is for a shell that stays open between calls: the `state` of the
    result of the call before, with the folder and the variables it left."""
    def read(reader):
        if state:
            reader.cwds = [f for f in state.get("folders") or () if isinstance(f, str)][:_MAX_CWDS]
            reader.vars.update({k: v for k, v in (state.get("vars") or {}).items() if isinstance(v, str)})
        reader.read(command, powershell)
        if state and not state.get("folders") and reader.found:
            reader.cannot_name("in which folder the shell is")

    return _collect(command, cwd, script_text, read)


def argument_write_paths(tool_name, tool_input, cwd=None, script_text=None):
    """The same for a tool that only has names for its arguments (tool_arguments)."""
    said = read_arguments(tool_name, tool_input)

    def read(reader):
        if said.too_much:
            raise TooMuch(said.too_much)
        for name in said.paths:
            word = _Word(name)
            word.quoted = True
            reader.write(word, folder=said.goes_away)
        if said.folder:
            reader.cwds = reader.resolve(reader.expand(said.folder))[:_MAX_CWDS]
        for each in [command for command, _ in said.commands] + [text for text, _ in said.programs]:
            if len(each) + (0 if isinstance(each, str) else sum(map(len, each))) > MAX_COMMAND:
                raise TooMuch("it is longer than %d characters" % MAX_COMMAND)
        for name in said.unsure:
            reader.cannot_name(name)
        for command, typed in said.commands:
            reader.fed = typed is not None
            folders = list(reader.cwds)
            try:
                if isinstance(command, str):
                    reader.nested(command, False, 0, typed)
                else:
                    reader.input = typed
                    reader.command([_Word(each) for each in command], False, 1)
            except Waits:
                if said.runs_here:
                    raise
                reader.cwds = folders
                reader.cannot_name("what the command does")
        for text, language in said.programs:
            reader.code(text, language, 0)

    return _collect("x" if said.paths or said.commands or said.programs or said.unsure or said.too_much else "", cwd, script_text, read)


def _collect(text, cwd, script_text, read):
    result = WritePaths()
    if not isinstance(text, str) or not text.strip():
        return result
    reader = _Reader(cwd or None, os.path.expanduser("~"), script_text)
    try:
        if len(text) > MAX_COMMAND:
            raise TooMuch("it is longer than %d characters" % MAX_COMMAND)
        read(reader)
    except TooMuch as reason:
        result.refused = str(reason)
    except (RecursionError, MemoryError):
        result.refused = "it is too complex to read"
    paths = {}
    for path in reader.found:
        full = os.path.normpath(path)
        folder = os.sep if path.endswith(("/", "\\")) and not full.endswith(os.sep) else ""
        inside = _inside(full, cwd)
        # A folder is listed as "x" and "x/": rules are written both ways.
        for each in (inside, full, inside and folder and inside + folder, folder and full + folder, through_link(path, cwd)):
            if each:
                paths[each] = None
    result.extend(paths)
    result.unresolved = tuple(reader.unresolved)
    result.state = {"folders": reader.cwds, "vars": dict(list(reader.vars.items())[-100:])}
    return result


def _inside(path, cwd):
    """`path` relative to `cwd` when it lies in it, else None."""
    root = os.path.normpath(cwd) if cwd else ""
    return path[len(root):].lstrip("/\\") if root and path.startswith(root.rstrip("/\\") + os.sep) else None


def through_link(path, cwd=None):
    """Where a write to `path` really lands when it goes through a symbolic
    link, or None. A link above the workspace (macOS /tmp) is no detour."""
    if not path or any(ch in path for ch in "*?"):
        return None
    try:
        named = path if os.path.isabs(path) else os.path.join(cwd or os.getcwd(), path)
        real, expected = os.path.realpath(named), os.path.abspath(named)
        root = os.path.abspath(cwd) if cwd else None
        if root and expected.startswith(root + os.sep):
            expected = os.path.join(os.path.realpath(root), os.path.relpath(expected, root))
    except (OSError, ValueError):
        return None
    return None if os.path.normcase(real) == os.path.normcase(expected) else real
