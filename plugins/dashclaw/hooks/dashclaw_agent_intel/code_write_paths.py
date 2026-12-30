"""The files a short program writes, read from its text.

An agent can write a file with `python -c "open('x', 'w')"` as easily as with
`echo > x`, so `shell_write_paths` hands such programs to this module. It does
not run or parse them. When a program holds anything that changes files, every
name spelled out in it counts as written, except where it is plainly only read.
A name that is worked out while the program runs (from parts, an argument, the
environment) is not seen, and the caller reports the program for that reason.

packages/openclaw-plugin/src/code-write-paths.ts is the same reader for the
OpenClaw plugin. One table tests both: __tests__/fixtures/shell-write-targets.json.

The text is hostile input, so no pattern here looks further than a fixed length.
"""

import re

from .command_mask import holds_secret, scrub_command_text

MAX_CODE_NAMES = 200

AWK_PROGRAMS = frozenset(("awk", "gawk", "mawk", "nawk"))

# Language -> the flag that hands over a program, glued to it or not.
_NODE = re.compile(r"^(?:-p?e|-p|--eval|--print)(?:=(.*))?$", re.DOTALL)
_PERL = re.compile(r"^-[nplawsWtTuUcSxX0-9]*[eE](.*)$", re.DOTALL)
INLINE_CODE = {
    "python": re.compile(r"^-[bBdEiIOPqsSuvx]*c(.*)$", re.DOTALL),
    "node": _NODE, "nodejs": _NODE, "deno": _NODE, "bun": _NODE,
    "perl": _PERL, "ruby": _PERL,
    "php": re.compile(r"^-r(.*)$", re.DOTALL),
    "lua": re.compile(r"^-e(.*)$", re.DOTALL),
    "irb": _PERL, "pry": _PERL, "ipython": _NODE, "bpython": _NODE,  # by name only, see _SPEAKS
}
_VALUE_FLAGS = {
    "python": ("-X", "-W"), "node": ("-r", "--require", "--import", "--loader", "--input-type", "-C", "--conditions"),
    "perl": ("-I",), "ruby": ("-I", "-r", "-C"), "php": ("-d", "-c", "-z"), "lua": ("-l",),
}


def takes_value(language, flag):
    return flag in _VALUE_FLAGS.get(language, ())


_BY_ENDING = {
    "py": "python", "pyw": "python", "js": "node", "mjs": "node", "cjs": "node", "ts": "node", "mts": "node",
    "rb": "ruby", "pl": "perl", "php": "php", "lua": "lua", "ps1": "powershell",
}


def code_language(path, text):
    """Which language a script is in: its first line decides, then its ending."""
    first = re.match(r"#![^\n]{0,200}", text)
    if first:
        spoken = re.search(r"\b(python|pypy|node|deno|bun|perl|ruby|php|lua|pwsh)", first.group(0))
        return {"pypy": "python", "deno": "node", "bun": "node", "pwsh": "powershell"}.get(spoken.group(1), spoken.group(1)) if spoken else "sh"
    return _BY_ENDING.get(path.rsplit(".", 1)[-1].lower(), "sh")


# Anything that changes a file, in Python, JavaScript, Perl, Ruby or PHP.
_MODE = r"(?=[\s\S]{0,400}?,\s{0,20}(?:mode\s{0,9}=\s{0,9})?[rbu]?['\"][rbtU]{0,3}[waxc+][rbt+]{0,3}['\"])"
_CHANGES = re.compile(
    r"(?:open|File)\w{0,20}\s{0,9}\(" + _MODE +
    r"|\.open\s{0,9}\(\s{0,9}(?:mode\s{0,9}=\s{0,9})?['\"][rbt]{0,3}[wax+]"
    r"|\bopen\b[^;\n]{0,200}['\"]\s{0,9}(?:\+[<>]|>|\|)"
    r"|\.(?:write_text|write_bytes|touch|unlink|rmdir|symlink_to|hardlink_to|mkdir|savefig|to_(?:csv|json|excel|parquet|pickle|html))\s{0,9}\("
    r"|\bos\.(?:remove|unlink|rename|renames|replace|rmdir|removedirs|truncate|symlink|link|open|mkfifo|makedirs|mkdir|system|popen|exec\w{0,4}|spawn\w{0,4}|posix_spawnp?)\b"
    r"|\b(?:shutil|subprocess|child_process|FileUtils|urlretrieve|FileHandler)\b"
    r"|\b(?:writeFile|appendFile|copyFile|createWriteStream|truncate|unlink|rename|symlink|rm|rmdir|cp|outputFile|writeJson|mkdir)(?:Sync)?\s{0,9}\("
    r"|\b(?:openSync|execSync|spawnSync|execFileSync|execFile|spawn)\s{0,9}\("
    r"|\b(?:Deno|Bun|File|IO)\.(?:write|append|remove|rename|copy|create|delete|unlink|binwrite|truncate|symlink|link|new|open)\w{0,20}"
    r"|\b(?:file_put_contents|shell_exec|passthru|proc_open|move_uploaded_file)\b"
    r"|(?<![\w.])(?:unlink|rename|system|exec|popen|copy|rmdir)\s{0,9}[('\"]")
_RUBY_PERL_COMMAND = re.compile(r"`([^`\n]{1,2000})`|(?:qx|%x)\s{0,9}[({\[/!|]([^)}\]/!|\n]{1,2000})")
_LITERAL = re.compile(r"'((?:\\.|[^'\\\n]){0,2000})'|\"((?:\\.|[^\"\\\n]){0,2000})\"|`((?:\\.|[^`\\]){0,2000})`", re.DOTALL)
# What stands before a name that is only read, looked up or printed.
_READ_BEFORE = re.compile(
    r"(?:readFile(?:Sync)?|createReadStream|readdir(?:Sync)?|existsSync|statSync|accessSync|require|import|from|exists|isfile|isdir|listdir|read_csv|read_json"
    r"|(?:File|IO)\.read\w{0,9}|file_get_contents|(?<!File)(?<!IO)(?<!Bun)\.write(?:lines)?|print|console\.\w{1,9}|getenv|environ|encode|decode|puts|echo"
    r"|load_dotenv|dotenv_values|read_(?:text|excel|parquet|table|pickle))\s{0,9}[(\[]?\s{0,9}[rbuf]{0,2}$|dotenv[^'\"\n]{0,40}\bpath\s{0,9}:\s{0,9}$")
_RUN_BEFORE = re.compile(
    r"(?:\bsystem|\bpopen\d?|\bPopen|\bsubprocess\.\w{1,20}|\brun|\bcheck_call|\bcheck_output|\bgetoutput|\bgetstatusoutput"
    r"|\bexec(?:Sync|File|FileSync|v|vp|l|lp)?|\bspawn(?:Sync)?|\bshell_exec|\bpassthru|\bproc_open)\s{0,9}\(?\s{0,9}[rbuf]{0,2}$")
_OPEN_BEFORE = re.compile(r"\bopen\w{0,9}\s{0,9}\(\s{0,9}[rbuf]{0,2}$")
_ONLY_READ_AFTER = re.compile(r"\s{0,9}(?:\)|,\s{0,9}(?:mode\s{0,9}=\s{0,9})?['\"]r[bt]?['\"]|,\s{0,9}encoding)")
_PATH_BEFORE = re.compile(r"\bPath\s{0,9}\(\s{0,9}[rbuf]{0,2}$")
_PATH_READ_AFTER = re.compile(r"\s{0,9}\)\s{0,9}\.\s{0,9}(?:read_|exists|is_|stat|glob|iterdir)")
_JOIN_BEFORE = re.compile(r"(?:\bjoin|\bresolve|\bPath|\bjoinpath)\s{0,9}\(\s{0,9}[rbuf]{0,2}$")
_A_MODE = re.compile(r"^(?:\+?[<>|]{1,2}|[rwaxbtU]{1,3}\+?[bt]?)$")
_NEVER_A_FILE = re.compile(r"^(?:utf-?8\S{0,4}|ascii|latin-?1|[\d.]{1,20}|[a-z][a-z0-9+.-]{1,20}://.{0,2000}|-)$", re.IGNORECASE | re.DOTALL)
_SHAPED = re.compile(r"^(?=.*(?:[/\\]|\.\w))[^\s'\"`{}<>|*?$%=,;()\[\]]{1,1000}$", re.DOTALL)
_ESCAPE = re.compile(r"\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]{1,6}\}|U[0-9a-fA-F]{8}|[0-7]{1,3}|.)", re.DOTALL)
_LETTERS = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "f": "\f", "v": "\v", "\n": ""}


# The word a value is given to: `token = "..."`, `{"apiKey": "..."}`, key="...".
_GIVEN_TO = re.compile(r"([A-Za-z_][\w-]{0,60})['\"]?\s{0,9}(?:=>|[:=])\s{0,9}[rbuf]{0,2}$")
_ENDING = re.compile(r"\.(?:env|txt|json|ya?ml|toml|ini|cfg|conf|key|pem|crt|p12|lock|md|csv|xml|html?|css|jsx?|tsx?|[cm]js|py|rb|pl|php|sh|ps1|go|rs|java|sql|db|sqlite3?|log|bak|tmp)$", re.IGNORECASE)
_TOKEN = re.compile(r"^(?:eyJ[\w-]{8,}\.[\w.-]{8,}|(?=[^a-z]*[a-z])(?=[^A-Z]*[A-Z])(?=[^0-9]*[0-9])[A-Za-z0-9+/=_-]{32,})$")


def _is_secret(name, before=""):
    """Whether a text from a program is a password or a key and no file name.
    The name of a file that a rule could protect is never taken for one."""
    if scrub_command_text(name) != name:
        return True
    a_path = _ENDING.search(name) or name.startswith((".", "/", "~")) or any(re.match(r"^[a-z]+$", part) for part in re.split(r"[/\\]", name)[:-1])
    if a_path:
        return False
    given = _GIVEN_TO.search(before)
    return bool(_TOKEN.match(name) or (given and holds_secret(given.group(1), "")))


def _plain(literal):
    """The text between the quotes as the program sees it."""
    def one(found):
        code = found.group(1)
        if code[0] in "xuU" and len(code) > 1:
            value = int(code[1:].strip("{}"), 16)
            return chr(value) if value <= 0x10FFFF and not 0xD800 <= value <= 0xDFFF else ""
        if code[0] in "01234567":
            return chr(int(code, 8) & 0xFF)
        return _LETTERS.get(code, code)
    return _ESCAPE.sub(one, literal) if "\\" in literal else literal


def _on_changing_lines(text):
    """[(start, end)] of the lines that hold something that changes files."""
    spans = []
    for found in _CHANGES.finditer(text):
        if not spans or found.start() >= spans[-1][1]:
            end = text.find("\n", found.end())
            spans.append((text.rfind("\n", 0, found.start()) + 1, len(text) if end < 0 else end))
    return spans


def code_writes(text, language):
    """(names, commands, writes) of a program.

    `commands` are the command lines it starts, each a list of words, or a list
    of one text for a shell to read. `writes` says that it changes files at all."""
    spans = _on_changing_lines(text)
    commands, names, chain = [], {}, None
    if language in ("perl", "ruby", "php"):
        commands = [[_plain(m.group(1) or m.group(2))] for m in _RUBY_PERL_COMMAND.finditer(text)][:MAX_CODE_NAMES]
    if not spans:
        return [], commands, bool(commands)
    at_span, last_end, words = 0, 0, None

    def keep(name, close, after_comma=False, before=""):
        name = name.strip()
        if language == "perl":
            name = re.sub(r"^\+?[<>]{1,2}\s*", "", name)
        if not name or len(name) > 1000 or (after_comma and _A_MODE.match(name)) or _NEVER_A_FILE.match(name) or re.search(r"[{}<>|*?$\n\t\0]", name):
            return
        # A file name with a space in it has a folder or an ending. Other text does not.
        plain = close and (not re.search(r"\s", name) or re.search(r"[/\\]|\.\w{1,8}$", name))
        if (plain or _SHAPED.match(name)) and len(names) < MAX_CODE_NAMES and not _is_secret(name, before):
            names[name] = None

    for found in _LITERAL.finditer(text):
        start, end = found.span()
        literal = _plain(next(g for g in found.groups() if g is not None))
        before, between = text[max(0, start - 60):start], text[last_end:start] if start - last_end < 40 else "\n"
        after = text[end:end + 60]
        last_end = end
        while at_span < len(spans) and spans[at_span][1] < start:
            at_span += 1
        close = at_span < len(spans) and spans[at_span][0] <= start
        # 'a' + 'b', join('a', 'b') and Path('a') / 'b' name one file.
        if chain and re.match(r"^\s*\+\s*[rbuf]{0,2}$" if language != "python" else r"^\s*(?:\+\s*)?[rbuf]{0,2}$", between) and between.count("\n") < 2:
            chain = (chain[0] + literal, chain[1])
            keep(chain[0], close)
        elif chain and (re.match(r"^\s*\)?\s*/\s*[rbuf]{0,2}$", between) or (chain[1] and re.match(r"^\s*,\s*[rbuf]{0,2}$", between))):
            chain = (chain[0].rstrip("/") + "/" + literal, chain[1])
            keep(chain[0], close)
        else:
            chain = (literal, bool(_JOIN_BEFORE.search(before)))
        # run(['cp', 'a', 'b']), spawn('cp', ['a', 'b']) and system('cp a b')
        if words is not None and re.match(r"^\s*,\s*\[?\s*[rbuf]{0,2}$", between):
            words.append(literal)
        elif _RUN_BEFORE.search(before.rstrip().rstrip("[").rstrip() if before.rstrip().endswith("[") else before) and len(commands) < MAX_CODE_NAMES:
            words = [literal]
            commands.append(words)
        else:
            words = None
        if words is not None or _READ_BEFORE.search(before) \
                or (_OPEN_BEFORE.search(before) and _ONLY_READ_AFTER.match(after)) \
                or (_PATH_BEFORE.search(before) and _PATH_READ_AFTER.match(after)):
            continue
        keep(literal, close, bool(re.search(r"[,=]\s{0,9}[rbu]?$", before)), before)
    return list(names), commands, True


_AWK_STRING = re.compile(r"\"((?:\\.|[^\"\\\n]){0,2000})\"", re.DOTALL)


def awk_writes(text, values):
    """(names, commands, unsure). `values`: what -v hands to the program."""
    names, commands, unsure = [], [], False
    # The text of a string is no code: "a > b" prints, it does not write.
    strings = []

    def aside(found):
        strings.append(_plain(found.group(1)))
        return "\x01%d\x01" % (len(strings) - 1)

    code = _AWK_STRING.sub(aside, text.replace("\x01", " "))
    for found in re.finditer(r"\bprintf?\b([^;}\n]{0,400})", code):
        rest = re.sub(r"\([^()]{0,400}\)", " ", found.group(1))
        for target in re.finditer(r">{1,2}\s{0,9}(?:\x01(\d+)\x01(\s{0,9}[^\s;}\x01|&])?|([A-Za-z_]\w{0,60})|(\S))?", rest):
            if target.group(1) and not target.group(2):
                names.append(strings[int(target.group(1))])
            elif target.group(3) in values:
                names.append(values[target.group(3)])
            else:
                unsure = True
    if unsure:  # a name the program works out: take every string for it
        names += [s for s in strings if s and not re.search(r"[\s\0{}*?$]", s) and not _is_secret(s)]
        names += [s for name, s in values.items() if s and not re.search(r"[\s\0{}*?$]", s) and not _is_secret(s, name + "=")]
    commands += [strings[int(m.group(1))] for m in re.finditer(r"\|&?\s{0,9}\x01(\d+)\x01", code)]
    commands += [strings[int(m.group(1))] for m in re.finditer(r"\bsystem\s{0,9}\(\s{0,9}\x01(\d+)\x01", code)]
    commands += [strings[int(m.group(1))] for m in re.finditer(r"\x01(\d+)\x01\s{0,9}\|\s{0,9}getline", code)]
    return list(dict.fromkeys(names))[:MAX_CODE_NAMES], commands[:MAX_CODE_NAMES], unsure


def sed_writes(script):
    """The files `w` names in a sed script: `/x/w file`, `s/a/b/w file`."""
    found = re.findall(r"(?:^|[;{}\n]|[\d$/|#,!~@:+])\s{0,9}[gpIiMme\d]{0,9}[wW][ \t]{1,9}([^\n]{1,1000})", script)
    names = []
    for name in found[:MAX_CODE_NAMES]:
        for each in {name, re.split(r"[;}]", name)[0]}:
            if each.strip():
                names.append(each.strip())
    return sorted(names)
