"""Every file a shell command writes, moves or deletes, as absolute paths.

A protected path rule compares file names. `command_parser` describes the first
command of a line, so `cd secrets && echo x > config` or `printf x | tee .env`
used to reach the guard with no file name at all, and the rule never fired.

This is a reader, not a shell. It covers the ways a coding agent normally
writes a file from the command line. It cannot see a write that happens inside
a program (`python -c "open(...)"`, a build script, `tar x`), so a path rule is
one layer and not a sandbox. A write it sees but cannot name (`xargs rm`, an
unknown variable) is reported in `unresolved`, never passed over in silence.

The command text is hostile input: every loop here has a limit, and reaching
one sets `refused`, which the hook treats as a block.
"""

import fnmatch
import glob
import os
import re
import time
from itertools import islice

MAX_PATHS = 100  # how many write_paths the guard takes in one call
MAX_NAMES = 2000  # more names than this in one command is refused
MAX_COMMAND = 200000
_MAX_SECONDS = 4.0
_MAX_DEPTH = 6
_MAX_VALUE = 4096
_MAX_GLOB = 500
_MAX_WALK = 500
_MAX_CWDS = 4
# Folders a build recreates. Listing what is in them would drown the rest.
_SKIP_FOLDERS = frozenset(("node_modules", ".git", ".next", "dist", "build", "out", "target", "__pycache__", ".venv", "venv", "coverage", ".turbo", ".cache"))


_TOO_SLOW = "it takes too long to read"


class TooMuch(Exception):
    """The command is larger than this reader is willing to follow."""

_OPS = ("&>>", "<<<", "<<-", "&>", ">>", ">|", ">&", "<<", "<>", "<&", "&&", "||", "|&", ">", "<", "|", "&", ";", "(", ")", "\n")
_WRITE_OPS = frozenset(("&>>", "&>", ">>", ">|", ">&", ">", "<>"))
_READ_OPS = frozenset(("<", "<<<", "<&"))
_SEPARATORS = frozenset(("&&", "||", "|&", "|", "&", ";", "\n"))

_SHELLS = frozenset(("sh", "bash", "zsh", "dash", "ksh", "ash"))
_POWERSHELLS = frozenset(("powershell", "pwsh"))
_KEYWORDS = frozenset(("if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "fi", "done", "esac", "coproc"))
# Wrapper name -> its flags that take a separate value.
_WRAPPERS = {
    "sudo": ("-u", "-g", "-h", "-p", "-C", "-T", "-U", "--user", "--group"), "doas": ("-u", "-C"),
    "env": ("-u", "--unset", "-C", "--chdir"), "nohup": (), "time": ("-f", "-o"), "nice": ("-n",),
    "ionice": ("-c", "-n", "-p"), "timeout": ("-s", "-k", "--signal", "--kill-after"), "command": (), "builtin": (),
    "exec": ("-a",), "stdbuf": ("-i", "-o", "-e"), "xargs": ("-n", "-I", "-P", "-L", "-d", "-a", "-s", "-E"), "setsid": (),
    "busybox": (), "toybox": (),
}
# Every operand is written or removed. Value: flags that take a separate value.
_ALL_OPERANDS = {
    "tee": (), "touch": ("-d", "-r", "-t", "--date", "--reference"), "rm": (), "rmdir": (), "unlink": (),
    "shred": ("-n", "-s", "--iterations", "--size"), "truncate": ("-s", "-r", "--size", "--reference"),
    "del": (), "erase": (),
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
_PS_ASSIGNMENT = re.compile(r"^\$([A-Za-z_]\w*)(?:=(.*))?$", re.DOTALL)
_VARIABLE = re.compile(r"\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))")
_BRACES = re.compile(r"\{([^{}]*,[^{}]*)\}")
_NOT_FILES = re.compile(r"^(?:/dev/(?:null|stdout|stderr|stdin|tty|fd/.*)|nul|\$null|-|\d+-?)$", re.IGNORECASE)


class _Word(str):
    """A word, with whether any of it was quoted (then it is no glob)."""
    quoted = False


_HEREDOC = re.compile(r"<<-?[ \t]*(?:'([^'\n]*)'|\"([^\"\n]*)\"|\\\\?([^\s;&|<>()'\"]+))")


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


def _matching_paren(text, start):
    """Index after the ")" that closes the "(" just before `start`.

    Knows quotes and here documents: `$(cat <<'EOF' ... don't ... EOF)` is how
    coding agents write a commit message, and the apostrophe is only text."""
    depth, i, quote, markers = 1, start, None, []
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
        elif ch == "<" and text.startswith("<<", i) and not text.startswith("<<<", i):
            found = _HEREDOC.match(text, i)
            if found:
                markers.append(next(g for g in found.groups() if g is not None))
                i = found.end()
                continue
        elif ch == "<" and text.startswith("<<<", i):
            i += 3
            continue
        elif ch == "\n" and markers:
            i += 1
            for marker in markers:
                _, i = _here_document(text, i, marker)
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
    end = _matching_paren(text[start:line if line >= 0 else start + 400], 1) + start
    return end if text[end - 2:end] == "))" else None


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


def _lex(text, powershell, stop_at=None):
    """Words, operators, here documents and command substitutions.

    Returns (tokens, substitutions). A token is ("word", _Word), ("op", str) or
    ("heredoc", body)."""
    tokens, inner, pending = [], [], []
    buf, started, quoted = [], False, False
    escape = "`" if powershell else "\\"
    i, n = 0, len(text)

    def flush():
        nonlocal buf, started, quoted
        if started:
            word = _Word("".join(buf))
            word.quoted = quoted
            if tokens and tokens[-1] in (("op", "<<"), ("op", "<<-")):
                pending.append((str(word), quoted))
            tokens.append(("word", word))
        buf, started, quoted = [], False, False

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
        op = next((o for o in _OPS if text.startswith(o, i)), None)
        if op:
            # "2>" and "{fd}>" name a descriptor, not a word.
            if op[0] in "<>" and started and not quoted and "".join(buf).isdigit():
                buf, started = [], False
            flush()
            i += len(op)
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


class _Reader:
    def __init__(self, cwd, home):
        self.found = []
        self.unresolved = []
        self.home = home
        self.cwds = [cwd] if cwd else []
        self.previous = None
        self.folders = []
        self.vars = {"HOME": home, "PWD": cwd or ""}
        self.loops = {}
        self.input = None  # what a pipe or <<< hands to the command being read
        self.reads_script = False  # it is a shell that takes its script from there
        self.stop_at = time.monotonic() + _MAX_SECONDS

    def add(self, path):
        if len(self.found) >= MAX_NAMES:
            raise TooMuch("it writes more than %d files" % MAX_NAMES)
        if time.monotonic() > self.stop_at:
            raise TooMuch(_TOO_SLOW)
        self.found.append(path)

    def cannot_name(self, what):
        if what not in self.unresolved and len(self.unresolved) < 5:
            self.unresolved.append(what)

    # -- names ---------------------------------------------------------------

    def set(self, name, value):
        if len(value) <= _MAX_VALUE:
            self.vars[name] = value
        else:
            self.vars.pop(name, None)

    def expand(self, word):
        text = str(word)
        if "$" in text:
            text = _VARIABLE.sub(lambda m: self.vars.get(m.group(1) or m.group(2), m.group(0)), text)
            if len(text) > _MAX_VALUE * 4:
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
                words = [w.replace(spelled[1], v).replace(spelled[0], v) for w in words for v in values]
                self.check_count(words)
        names = [self.expand(each) for each in words]
        if getattr(word, "quoted", False):
            return names
        finished, waiting = [], names
        while waiting:
            name = waiting.pop()
            braces = _BRACES.search(name)
            if not braces:
                finished.append(name)
                continue
            parts = braces.group(1).split(",")
            self.check_count(finished, waiting, parts)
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

    def read(self, text, powershell=False, depth=0):
        if not text:
            return
        if depth > _MAX_DEPTH:
            raise TooMuch("its commands are nested too deep")
        tokens, inner = _lex(text, powershell, self.stop_at)
        for part in inner:
            self.nested(part, powershell, depth)
        words, stack, i = [], [], 0
        given, chain, waiting = None, [[False]], []

        def finish():
            """Read the command in `words`, with the input it is given."""
            nonlocal words
            self.input, self.reads_script = given, False
            self.command(words, powershell, depth)
            if self.reads_script:  # so is what stands before it in the pipe
                for each in chain:
                    each[0] = True
            words = []

        while i < len(tokens):
            kind, value = tokens[i]
            i += 1
            if kind == "word":
                words.append(value)
            elif kind == "heredoc":
                if waiting and waiting.pop(0)[0]:
                    self.nested(value, False, depth)
            elif value in ("<<", "<<-"):
                waiting.append(chain[-1])
                i += 1  # the marker
            elif value in _READ_OPS:
                if value == "<<<" and i < len(tokens) and tokens[i][0] == "word":
                    given = self.expand(tokens[i][1])
                i += 1  # the file that is read
            elif value in _WRITE_OPS:
                if i < len(tokens) and tokens[i][0] == "word":
                    if not self.in_test(words):
                        target = tokens[i][1]
                        if not (value == ">&" and re.match(r"^\d+-?$|^-$", target)):
                            self.write(target)
                    i += 1
            elif value == "(":
                finish()
                stack.append((list(self.cwds), list(self.folders)))
            elif value == ")":
                finish()
                if stack:
                    self.cwds, self.folders = stack.pop()
            elif value in ("|", "|&"):
                output = self.output(words)
                finish()
                given = output
                chain.append([False])
            elif value in _SEPARATORS:
                finish()
                given, chain = None, [[False]]
        finish()

    @staticmethod
    def in_test(words):
        """Between [[ and ]] a > compares. `echo [[ > file` still writes."""
        first = next((w for w in words if w not in _KEYWORDS), None)
        return first == "[[" and "]]" not in words

    def output(self, words):
        """What a command prints into a pipe, if the line itself says so."""
        words = [w for w in words if w not in _KEYWORDS]
        name = self.program(words[0]) if words else ""
        args = [self.expand(w) for w in words[1:]]
        if name == "echo":
            while args and re.match(r"^-[neE]+$", args[0]):
                args = args[1:]
            return _ansi(" ".join(args)) if any("\\" in a for a in args) else " ".join(args)
        if name == "printf" and args:
            text, rest = _ansi(args[0]), args[1:]
            while rest and re.search(r"%[a-z]", text):
                text, rest = re.sub(r"%[a-z]", lambda _: rest[0], text, count=1), rest[1:]
            return " ".join([text] + rest)
        return _UNKNOWN if name else None

    def command(self, words, powershell, depth):
        words = list(words)
        if not powershell and words[:1] == ["function"]:  # function f { rm x; }
            words = words[2:]
        while words:  # each round takes off a keyword, an assignment or a wrapper
            if time.monotonic() > self.stop_at:
                raise TooMuch(_TOO_SLOW)
            if words[0] in _KEYWORDS:
                words = words[1:]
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
            if name not in _WRAPPERS:
                break
            value_flags, words = _WRAPPERS[name], words[1:]
            while words and (words[0].startswith("-") or (name == "env" and _ASSIGNMENT.match(words[0]))):
                words = words[2:] if words[0] in value_flags else words[1:]
            if name == "timeout":
                words = words[1:]
            if name == "xargs" and words:
                before = len(self.found)
                self.run(self.program(words[0]), words[1:], powershell, depth)
                if len(self.found) > before or self.program(words[0]) in _WRITERS:
                    self.cannot_name("the files xargs hands to %s" % str(words[0])[:40])
                return
        if words:
            name = self.program(words[0])
            if len(words) > 1 and name.startswith("$") and not powershell:
                self.cannot_name("the files %s changes" % name[:40])
            self.run(name, words[1:], powershell, depth)

    def program(self, word):
        text = self.expand(word)
        found = _WHICH.match(text)  # $(which rm) x
        name = re.split(r"[\\/]", found.group(1) if found else text)[-1].lower()
        return name[:-4] if name.endswith((".exe", ".cmd")) else name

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
        elif name in _SHELLS:
            self.reads_script = _from_input(args)
            if self.reads_script and self.input is _UNKNOWN:
                self.cannot_name("what %s reads from the pipe" % name)
            elif self.reads_script and self.input:
                self.nested(self.input, False, depth)
            for i, arg in enumerate(args):
                if re.match(r"^-[a-z]*c[a-z]*$", arg) and i + 1 < len(args):
                    script = next((a for a in args[i + 1:] if not a.startswith("-")), "")
                    self.nested(str(script), False, depth)
                    break
        elif name in _POWERSHELLS:
            for i, arg in enumerate(args):
                if arg.lower() in ("-command", "-c") and i + 1 < len(args):
                    self.nested(" ".join(args[i + 1:]), True, depth)
                    break
        elif name == "cmd":
            at = next((i for i, a in enumerate(args) if a.lower() in ("/c", "/k", "//c")), None)
            if at is not None:
                self.nested(" ".join(args[at + 1:]), False, depth)
        elif name in _PS_WRITES or (powershell and name in ("rm", "del", "erase", "cp", "copy", "mv", "move")):
            alias = {"rm": "ri", "del": "ri", "erase": "ri", "cp": "cpi", "copy": "cpi", "mv": "mi", "move": "mi"}.get(name, name)
            self.cmdlet(alias, args)
        elif name in _ALL_OPERANDS:
            operands, flags = _operands(args, _ALL_OPERANDS[name])
            if name in _PACKERS and any(re.match(r"^(?:-[a-zA-Z0-9]*[cklt][a-zA-Z0-9]*|--stdout|--keep|--list|--test)$", f) for f in flags):
                return
            whole = name == "rmdir" or (name == "rm" and any(re.match(r"^(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)$", f) for f in flags))
            for operand in operands:
                if not (name in ("del", "erase") and re.match(r"^/[a-zA-Z]$", operand)):
                    self.write(operand, folder=whole)
                if name in _PACKERS:  # gunzip x.gz writes x
                    plain = re.sub(r"\.(?:gz|bz2|xz)$", "", operand)
                    self.write(_Word(plain if plain != operand else operand + ".gz"))
        elif name in _TO_DESTINATION:
            self.to_destination(name, args)
        elif name in ("sed", "perl"):
            self.in_place(name, args)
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
            elif i + 1 < len(args) and (arg == "--file" or re.match(r"^-[a-zA-Z]*f$", arg) or (i == 0 and re.match(r"^[a-zA-Z]*f[a-zA-Z]*$", arg))):
                self.write(args[i + 1])

    def find(self, args, powershell, depth):
        """find ROOTS [-name PATTERN] -delete | -exec COMMAND {} ;"""
        at = next((i for i, a in enumerate(args) if a.startswith("-") or a in ("(", "!")), len(args))
        roots, tests = args[:at] or [_Word(".")], args[at:]
        names = [tests[i + 1] for i, a in enumerate(tests[:-1]) if a in ("-name", "-iname")]
        spelled = [tests[i + 1] for i, a in enumerate(tests[:-1]) if a in ("-path", "-wholename", "-ipath")]
        action = next((i for i, a in enumerate(tests) if a in ("-exec", "-execdir", "-ok", "-okdir")), None)
        if "-delete" in tests:
            command = None
        elif action is not None:
            command = tests[action + 1:]
            if not command or (self.program(command[0]) not in _WRITERS and self.program(command[0]) not in _SHELLS):
                return
            if self.program(command[0]) in ("sed", "perl") and not any(_IN_PLACE[self.program(command[0])].match(a) for a in command[1:]):
                return
        else:
            return
        for word in spelled:
            self.write(word)
        for root in roots:
            for name in self.names(root):
                for path in self.resolve(name):
                    found = self.below(path, names)
                    for each in found:
                        self.add(each)
                    if not found:
                        self.add(os.path.join(path, names[0] if len(names) == 1 else ""))
        if command is not None:
            self.cannot_name("the files find hands to %s" % str(command[0])[:40])

    def nested(self, script, powershell, depth):
        saved = (list(self.cwds), list(self.folders), self.input, self.reads_script)
        self.read(script, powershell, depth + 1)
        self.cwds, self.folders, self.input, self.reads_script = saved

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
            glued = None if arg.startswith("--") or arg == "-" + letter else re.match(r"^-[A-Za-z]*?%s(.*)$" % letter, arg)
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


_UNKNOWN = "\0"  # a pipe whose text the line does not show
_WHICH = re.compile(r"^(?:\$\(|`)\s*(?:which|command\s+-v|type\s+-p)\s+([\w./\\-]+)\s*(?:\)|`)$")
_PACKERS = frozenset(("gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz"))


def _from_input(args):
    """Does a shell started with these arguments read its script from a pipe?"""
    for arg in args:
        if re.match(r"^-[a-z]*c[a-z]*$", arg):
            return False
        if arg == "-s" or arg == "-":
            return True
        if not arg.startswith("-"):
            return False
    return True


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


def shell_write_paths(command, cwd=None, powershell=False):
    """Paths `command` writes, moves or deletes, without repeats.

    A path inside `cwd` is listed twice, relative and absolute, because a rule
    can be written either way. Where a name goes through a symbolic link the
    real file is listed too. `unresolved` names writes the reader saw but could
    not resolve. `refused` is a reason why the command cannot be checked at all:
    treat it as a block. The list can be longer than MAX_PATHS."""
    result = WritePaths()
    if not isinstance(command, str) or not command.strip():
        return result
    reader = _Reader(cwd or None, os.path.expanduser("~"))
    try:
        if len(command) > MAX_COMMAND:
            raise TooMuch("it is longer than %d characters" % MAX_COMMAND)
        reader.read(command, powershell)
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
