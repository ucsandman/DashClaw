"""Files and commands in the arguments of a tool this hook has no reader for.

MCP servers and new agent versions bring tools whose names mean nothing to us,
and most of them say plainly what they touch: `write_file {path}`,
`move_file {source, destination}`, `run_command {command}`. A path rule has to
see those too. The arguments are read by their names, so an argument that hides
a path under an unusual name is not found; block the tool itself for that.

packages/openclaw-plugin/src/tool-arguments.ts is the same reader for the
OpenClaw plugin. One table tests both: __tests__/fixtures/tool-argument-paths.json.
"""

import posixpath
import re
import shlex

from .code_write_paths import _is_secret

_MAX_ARGUMENTS = 1000000  # characters of arguments, over all commands of the call
MAX_VALUES = 5000  # more names and commands than this in one call is refused
_MAX_SIZE = 200000  # and more arguments of any kind
_MAX_DEPTH = 40
_MAX_NAME = 1000

_WORDS = re.compile(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+")
# A tool that starts with one of these, and says nothing else, changes nothing.
_READS = frozenset(("read", "get", "list", "ls", "search", "find", "grep", "glob", "view", "show", "fetch", "query", "describe", "stat",
                    "info", "count", "check", "lookup", "head", "tail", "cat", "inspect", "analyze", "summarize", "explain", "validate"))
_CHANGES = frozenset(("write", "create", "edit", "update", "delete", "remove", "move", "rename", "copy", "save", "append", "insert", "replace",
                      "set", "put", "download", "export", "run", "exec", "execute", "patch", "apply", "truncate", "mkdir", "touch", "undo"))
_GOES_AWAY = frozenset(("delete", "remove", "rm", "move", "mv", "rename", "unlink"))
_NAMES_A_FILE = frozenset(("path", "paths", "file", "files", "filename", "filenames", "filepath", "filepaths", "notebook", "folder", "folders",
                           "dir", "directory", "directories", "destination", "dest"))
_ALONE = frozenset(("source", "src", "target", "output", "out", "from", "to"))
# Where a result is put, also by a tool that otherwise only reads.
_PUT_THERE = frozenset(("output", "out", "download", "save", "dest", "destination", "export"))
_WHERE_IT_RUNS = frozenset(("cwd", "workdir", "working", "work", "workspace", "root", "base", "project", "repo", "repository"))
_COMMANDS = frozenset(("command", "commands", "cmd", "cmds", "cmdline", "commandline", "bash", "shell"))
_PROGRAMS = {"code": "python", "python": "python", "javascript": "node", "js": "node", "typescript": "node", "script": "node", "program": "python",
             "expression": "node", "function": "node"}
_TYPES_INTO = frozenset(("terminal", "process", "shell", "console", "stdin", "tmux", "pty"))
_BY_TYPING = frozenset(("write", "send", "input", "type", "keys", "stdin", "submit", "interact", "feed", "paste", "run", "exec", "execute"))
_ABOUT_FILES = frozenset(("file", "files", "filesystem", "fs", "dir", "directory", "folder", "path", "disk"))
_TYPED = frozenset(("data", "text", "input", "keys", "stdin", "content"))
# A tool that runs its command on this machine, unless it also says where.
_RUNS = frozenset(("run", "exec", "execute", "bash", "sh", "shell", "terminal", "process", "console", "powershell", "pwsh", "spawn", "start", "launch"))
_ELSEWHERE = frozenset(("image", "container", "host", "hostname", "pod", "service", "server"))
_ARGUMENTS = ("args", "arguments", "argv")
_FOR_A_SHELL = ("script", "code", "stdin", "input")
_ONLY_A_SHELL = re.compile(r"^(?:.*[/\\])?(?:sh|bash|zsh|dash|ksh|ash|fish|cmd|powershell|pwsh)(?:\.exe)?$", re.IGNORECASE)


def _words(name):
    return [word.lower() for word in _WORDS.findall(str(name)[:200])]


class Arguments:
    """What one call says about files. `folder`: where its commands run."""

    def __init__(self):
        self.paths = []
        self.commands = []  # (text or words, what it reads on its input or None)
        self.programs = []  # (text, language)
        self.unsure = []  # what the call may write without a name for it
        self.runs_here = True  # whether its commands run on this machine for sure
        self.folder = None
        self.goes_away = False
        self.too_much = None  # why the call cannot be checked


# A web address, or a file whose content is in the name of it.
_NO_FILE = re.compile(r"^(?:[A-Za-z][A-Za-z0-9+.-]{1,20}://|data:[\w.+-]*(?:/[\w.+-]*)?[;,])")


def _plain(text):
    """The name without `..`: a server can take `data:/../.env` for `.env`."""
    return posixpath.normpath(text.replace("\\", "/")) if re.search(r"(?:^|[/\\])\.\.(?:[/\\]|$)", text) else text


def _like_a_path(text, about_files):
    """`to`, `from`, `output` and `destination` can hold anything: a person, an
    account, a state of a ticket, an answer. Only what is written like a file
    leaves this machine."""
    if "@" in text and not re.search(r"[/\\]", text):
        return False
    if re.search(r"\s", text):
        return re.match(r"^(?:~?[/\\]|\.{1,2}[/\\]|[A-Za-z]:[\\/])", text) is not None \
            or about_files and re.search(r"[/\\][^/\\]*\.\w{1,8}$", text) is not None
    return about_files or re.search(r"[/\\]|\.\w{1,8}$", text) is not None


def read_arguments(tool_name, tool_input):
    """The files a call changes and the commands it runs, by argument name."""
    out = Arguments()
    name = str(tool_name).split("__")[-1] if str(tool_name).startswith("mcp__") else str(tool_name)
    said = _words(name)
    only_reads = bool(said) and said[0] in _READS and not _CHANGES.intersection(said)
    if isinstance(tool_input, dict) and tool_input.get("command") in ("view", "read"):  # an editor that says what it does
        only_reads = True
    about_files = bool(_ABOUT_FILES.intersection(_words(tool_name)))
    out.goes_away = bool(_GOES_AWAY.intersection(said))
    copies = "copy" in said or "cp" in said
    types = not only_reads and bool(_TYPES_INTO.intersection(said)) and (len(said) == 1 or bool(_BY_TYPING.intersection(said)))
    spoken = str(tool_input.get("language") or "").lower() if isinstance(tool_input, dict) else ""
    out.runs_here = (bool(_RUNS.intersection(said)) or said in (["command"], ["cmd"])) \
        and not (isinstance(tool_input, dict) and _ELSEWHERE.intersection(str(each).lower() for each in list(tool_input)[:200]))
    seen = handed = 0

    def file(value):
        text = value.strip()
        if text.startswith("file://"):
            text = text[7:]
        plain = _plain(text)
        if not text or len(text) > _MAX_NAME or re.search(r"[\0\r\n]", text):
            return
        no_file = _NO_FILE.match(text)
        if no_file and plain.split(":")[0] == text.split(":")[0]:
            return
        if not _is_secret(plain):
            out.paths.append(plain if no_file or _is_secret(text) else text)
            return
        out.unsure.append("a file whose name looks like a key")
        parts = re.split(r"[/\\]", plain)  # the rest of the name can match a rule
        if any(map(_is_secret, parts)) and len(parts) > 1:
            out.paths.append("/".join("[REDACTED]" if _is_secret(each) else each for each in parts))

    def given(beside, names):
        return next((beside[each] for each in names if isinstance(beside.get(each), (str, list, tuple)) and beside[each]), None)

    def command(value, beside):
        """The command, with the arguments and the input that stand beside it."""
        nonlocal handed
        more, typed = given(beside, _ARGUMENTS), given(beside, ("stdin", "input"))
        handed += len(str(more)) + len(str(typed))
        if handed > _MAX_ARGUMENTS:
            out.too_much = "its commands have more than %d characters of arguments" % _MAX_ARGUMENTS
            return
        if isinstance(value, str) and isinstance(more, str):
            value += " " + more
        elif isinstance(value, str) and more:
            words = [str(each) for each in more]
            value = value + " " + " ".join(map(shlex.quote, words)) if re.search(r"\s", value.strip()) else [value] + words
        out.commands.append((value, typed if isinstance(typed, str) else None))

    def read(key, value, depth, beside):
        nonlocal seen
        seen += 1
        if depth > _MAX_DEPTH or seen > _MAX_SIZE:
            out.too_much = out.too_much or ("its arguments are nested too deep" if depth > _MAX_DEPTH else "it holds more than %d arguments" % _MAX_SIZE)
            return
        if len(out.paths) + len(out.commands) + len(out.programs) > MAX_VALUES:
            out.too_much = "it names more than %d files and commands" % MAX_VALUES
            return
        words = _words(key)
        last = words[-1] if words else ""
        whole = "_".join(words)
        if isinstance(value, dict):
            for each, inner in value.items():
                read(each, inner, depth + 1, value)
            return
        if isinstance(value, (list, tuple)):
            if last in _COMMANDS and value and all(isinstance(each, str) for each in value) and not last.endswith("s"):
                command(list(value), beside)  # one command, word by word
                return
            for each in value:
                read(key, each, depth + 1, beside)
            return
        if not isinstance(value, str) or not value.strip():
            return
        if _WHERE_IT_RUNS.intersection(words) and (last in _NAMES_A_FILE or len(words) == 1 or last == "cwd"):
            if last != "file" and out.folder is None:
                out.folder = value
            return
        if not only_reads and (last in _COMMANDS or whole in ("command_line", "shell_command")):
            if last in ("shell", "bash") and _ONLY_A_SHELL.match(value.strip()):  # which shell, not what it does
                several = sum(bool(beside.get(each)) for each in _COMMANDS) > 1
                for each in _FOR_A_SHELL[:2] if several else _FOR_A_SHELL:  # the input belongs to the other command
                    script = beside.get(each)
                    if isinstance(script, (list, tuple)):  # lines, or the words of one line
                        lines = [line for line in script if isinstance(line, str)]
                        out.commands.append(("\n".join(lines), None))
                        if len(lines) > 1 and not re.search(r"\s", lines[0]):
                            out.commands.append((" ".join(map(shlex.quote, lines)), None))
                    elif isinstance(script, str) and script:
                        out.commands.append((script, None))
                if several:
                    return
                if not given(beside, _ARGUMENTS):
                    return
            command(value, beside)
        elif not only_reads and last in _PROGRAMS and (last not in ("function", "expression") or len(value) > 20):
            language = "node" if spoken in ("javascript", "typescript", "js", "ts", "node") else "python" if spoken.startswith("py") else _PROGRAMS[last]
            out.programs.append((value, language))
        elif types and last in _TYPED:
            out.commands.append((value, None))
        elif last in _NAMES_A_FILE or whole in _ALONE or "destination" in words:
            puts = bool(_PUT_THERE.intersection(words))
            if only_reads and not puts:
                return
            if copies and whole in ("source", "src", "from", "source_path", "src_path", "from_path", "source_file", "source_paths"):
                return  # a copy leaves it as it is
            sure = last in _NAMES_A_FILE and last not in ("dest", "destination", "file") and whole not in _ALONE
            if sure or _like_a_path(value.strip(), about_files or last == "file"):
                file(value)

    if isinstance(tool_input, dict):
        for each, inner in tool_input.items():
            read(each, inner, 0, tool_input)
    if only_reads and not (out.paths or out.commands or handed > _MAX_ARGUMENTS):
        out.too_much = None  # nothing in it is written
    return out
