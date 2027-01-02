"""Written-paths ledger — script-then-execute composition detection (spec
docs/plans/2026-08-06-script-then-execute-spec.md).

PostToolUse records paths this session wrote; PreToolUse looks up the path a
Bash/PowerShell call is about to execute and, on a TTL-fresh hit, grades the
script's CONTENT with the same classifiers that grade inline commands. The
composition signal itself never escalates risk (F5 lesson): it only routes a
content grade onto executes that would otherwise never get one.

State is a per-session JSON temp file, instance-suffixed like the containment
session state, holding path + timestamp only — content is read from disk at
execute time so the grade covers the bytes that will actually run. All I/O is
fail-soft: a corrupt or unwritable ledger degrades to pre-spec behavior.
"""

import json
import ntpath
import os
import posixpath
import re
import sys
import tempfile
import time
from collections import namedtuple

from .bash_classifier import (
    _INLINE_ESCAPE_HATCH_RE,
    _RAW_DEVICE_WRITE_RE,
    _SPEND_CLI_RE,
    _SPEND_GENERIC_URL_RE,
    _SPEND_URL_RE,
    classify_bash,
)
from .command_parser import WRAPPERS
from .spend_lookups import without_harmless_addresses

_SESSION_ID_SAFE_RE = re.compile(r"[^A-Za-z0-9._-]")
_GIT_BASH_DRIVE_RE = re.compile(r"^/([a-zA-Z])(/|$)")

_MAX_ENTRIES = 500
_CONTENT_CAP_BYTES = 256 * 1024
_DEFAULT_TTL_MINUTES = 60

_SHELL_EXTS = {".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd"}
_INTERP_EXTS = {".py", ".js", ".mjs", ".cjs", ".ts", ".rb", ".pl"}

# Extensions that mark a token as an executable script even when the token
# carries no path separator — `cmd /c x.bat` and bare `x.cmd` execute a file
# the same as `./x.sh` does (MoltFire probe, 2026-08-06). Also the recovery
# hook for Windows forms the bash tokenizer mangled: `.\x.bat` reaches the
# parser as `.x.bat`, separators gone.
_SCRIPT_EXTS = _SHELL_EXTS | _INTERP_EXTS


def _has_script_ext(token):
    return os.path.splitext(token.lower())[1] in _SCRIPT_EXTS

# Interpreters whose first positional target is the script they execute, with
# the inline-eval flags that mean "no script file involved".
_EXEC_INTERPRETERS = {
    "bash": {"-c"},
    "sh": {"-c"},
    "zsh": {"-c"},
    "dash": {"-c"},
    "ksh": {"-c"},
    "python": {"-c", "-m"},
    "python2": {"-c", "-m"},
    "python3": {"-c", "-m"},
    "node": {"-e", "--eval", "-p", "--print"},
    "ruby": {"-e"},
    "perl": {"-e", "-E"},
}


# Words that may stand before the program that writes.
_PREFIXES = WRAPPERS | {"{", "!", "if", "then", "elif", "else", "while", "until", "do", "exec", "command", "builtin", "coproc"}
# Writing to one of these changes nothing on the machine. "-" is standard output.
_NO_FILE_RE = re.compile(r"(?:-|&.*|/dev/(?:null|stdout|stderr|tty)|nul|\$null)\Z", re.IGNORECASE | re.DOTALL)
_COPIES_DESCRIPTOR_RE = re.compile(r"&[ \t]*(?:[0-9]+|-)(?=\Z|[ \t\r\n;|&()])")
_HERE_DOCUMENT_RE = re.compile(r"<<(-?)[ \t]*((?:[^ \t\n'\"\\<>|;&()]|'[^'\n]*'|\"[^\"\n]*\"|\\[^\n])+)")
_MARK_QUOTES_RE = re.compile(r"'([^']*)'|\"([^\"]*)\"|\\(.)", re.DOTALL)
_MAX_NESTING = 3
_MAX_OPEN_DOCUMENTS = 20  # looking for ends that are not there must not take long
# The flags before `o` and `O` take no value, so `-so FILE` and `-soFILE` name a file.
_OUTPUT_FLAGS = {
    "curl": re.compile(r"(?:--output(?:=(.+))?|-[#0-9afgijklnpqsvGIJLMNRSZ]*o(.*))\Z", re.DOTALL),
    "wget": re.compile(r"(?:--output-document(?:=(.+))?|-[bcdhkmnpqrvxNS]*O(.*))\Z", re.DOTALL),
}


# An open bracket or double quote. closer: the character that ends it. around: the
# command that goes on after it, if any. literal: the text is a word, not commands.
# double: a double quote is open, so ' is no quote. quoted: somewhere in a double quote.
_Open = namedtuple("_Open", "closer around literal double quoted arithmetic start")
_GROUND = _Open(None, None, False, False, False, False, 0)
_ESCAPED_QUOTE_RE = re.compile(r"'([^'\\]*(?:\\.[^'\\]*)*)'", re.DOTALL)  # the part of $'it\'s' after the $
_PLAIN_TEXT_RE = re.compile(r"[A-Za-z0-9_./,:=+%@~-]+")


def _shell_segments(command, powershell=False, nesting=0):
    """(words, written files) of each simple command in a shell line. It is not a
    shell parser. Text it takes for a comment or a here document is read as
    commands too, on its own: a shell may run it, or this reader may be wrong, and
    a name too many is better than a hidden write. Only inside double quotes it is
    not, because that is how agents write commit messages.
    shellSegments of pretool_fallback.cjs is the same code."""
    escape = "`" if powershell else "\\"
    segments = []
    aside = []
    words, writes = [], []
    word = None
    redirect = None  # ">" when the next word is a file to write, "<" when it is one to read
    documents = []  # (mark, tabs may precede it) of the here documents that start after this line
    top, stack = _GROUND, []
    unclosed = set()
    open_documents = i = 0

    def end_word():
        nonlocal word, redirect
        if word is None:
            return
        if not redirect:
            words.append(word)
        elif redirect == ">" and not _NO_FILE_RE.match(word):
            writes.append(word)
        word = redirect = None

    def end_segment():
        nonlocal words, writes, redirect
        end_word()
        redirect = None
        if words or writes:
            segments.append((words, writes))
        words, writes = [], []

    def open_commands(closer, around, arithmetic=False):
        nonlocal words, writes, word, redirect, top
        if around:
            words, writes, word, redirect = [], [], None, None
        else:
            end_segment()
        stack.append(top)
        top = _Open(closer, around, False, False, top.quoted, arithmetic, i)

    def open_text(closer, double):
        nonlocal top
        stack.append(top)
        top = _Open(closer, None, True, double, double or top.quoted, False, i)

    while i < len(command):
        plain = _PLAIN_TEXT_RE.match(command, i)
        if plain:
            word = (word or "") + plain.group()
            i = plain.end()
            continue
        ch, before, after = command[i], command[i - 1:i], command[i + 1:i + 2]
        if ch == escape:
            if top.double and not powershell and after not in ('"', "\\", "$", "`", "\n"):
                word = (word or "") + ch
            else:
                i += 1
                word = word if after == "\n" else (word or "") + after
        elif ch == top.closer:
            if top.literal:
                word = (word or "") + ("" if ch == '"' else ch)
            else:
                end_segment()
                if top.around:
                    words, writes, word, redirect = top.around
            top = stack.pop()
        elif (ch == "'" and not top.double) or (ch == '"' and powershell and before == "@"):
            text, end = (None, i) if ch in unclosed else _quoted(command, i, powershell)
            if text is None:
                unclosed.add(ch)  # an apostrophe, not a quote: it must not hide what follows
            word = (word or "") + (text or "")
            i = end
        elif ch == '"':
            word = word or ""
            if nesting < _MAX_NESTING:
                open_text('"', True)
        elif ch == "$" and after == "(":
            i += 1
            open_commands(")", (words, writes, (word or "") + "$", redirect), command[i + 1:i + 2] == "(")
        elif ch == "$" and nesting < _MAX_NESTING and (after == "{" or (after == "[" and not powershell)):
            i += 1
            word = (word or "") + ch + after
            open_text("}" if after == "{" else "]", top.double)
        elif ch == "`" and not powershell:
            open_commands("`", (words, writes, (word or "") + "$", redirect))
        elif top.literal:
            word = (word or "") + ch
        elif ch == "(":
            # The command around <( ) and >( ) goes on after it.
            open_commands(")", (words, writes, None, None) if before in ("<", ">") else None, "(" in (before, after))
        elif ch == "#" and word is None and not top.arithmetic and nesting < _MAX_NESTING and (
                i == 0 or before in " \t\n;&|()`" or (powershell and before in "{}")):
            end = command.find("\n", i)
            end = len(command) if end < 0 else end
            if not top.quoted:
                aside.append(command[i + 1:end])
            i = end - 1
        elif powershell and ch == "<" and after == "#" and nesting < _MAX_NESTING and "<#" not in unclosed:
            end = command.find("#>", i)
            if end < 0:
                unclosed.add("<#")
            else:
                aside.append(command[i + 2:end])
                i = end + 1
        elif ch == ">" and nesting and before in ("-", "=") and after in (" ", "\t", "\n", "("):
            word = (word or "") + ch  # an arrow in the text of a script or a note
        elif ch == ">":
            if re.match(r"(?:[0-9]+|\*)\Z", word or ""):
                word = None  # the 2 in 2>file is a descriptor
            end_word()
            while command[i + 1:i + 2] in (">", "|"):
                i += 1
            if command[i + 1:i + 2] == "&" and not _COPIES_DESCRIPTOR_RE.match(command, i + 1):
                i += 1  # `>& file` writes the file
            redirect = ">"
        elif ch == "<":
            text = command.startswith("<<<", i)
            here = None if powershell or text or top.arithmetic else _HERE_DOCUMENT_RE.match(command, i)
            end_word()
            if here:
                documents.append((_MARK_QUOTES_RE.sub(lambda m: m[1] or m[2] or m[3] or "", here[2]), here[1] == "-"))
                i = here.end() - 1
            else:
                i += 2 if text else 0
                redirect = "<"
        elif ch == "&" and after == ">":
            end_word()
        elif ch == "&" and redirect and word is None:
            word = "&"  # >&1 copies a descriptor, it writes no file
        elif ch in ";|&\n)" or (powershell and ch in "{}"):
            end_segment()
            if ch == "\n" and documents:
                if nesting < _MAX_NESTING and open_documents < _MAX_OPEN_DOCUMENTS:
                    end, missing = _after_here_documents(command, i, documents, _MAX_OPEN_DOCUMENTS - open_documents)
                    open_documents += missing
                    if not top.quoted:
                        aside.append(command[i + 1:end])
                    i = end
                documents = []
        elif ch in " \t\r\f\v":
            end_word()
        else:
            word = (word or "") + ch
        i += 1
    stack.append(top)
    # What never closed was no quote or bracket, so what follows it is read again as commands.
    aside += [command[o.start + 1:] for o in stack if o.literal][:1]
    end_segment()
    for around in [o.around for o in reversed(stack) if o.around]:
        words, writes, word, redirect = around
        end_segment()
    for text in aside:
        segments += _shell_segments(text, powershell, nesting + 1)
    return segments


def _quoted(command, start, powershell):
    """(text, end) of the single quoted text or PowerShell here string that starts at
    `start`. The text is None when nothing closes it."""
    quote = command[start]
    if powershell and command[start - 1:start] == "@" and re.match(r"[ \t\r]*\n", command[start + 1:start + 9]):
        end = command.find("\n" + quote + "@", start)
        return (command[start + 1:end], end + 2) if end > 0 else (None, start)
    if not powershell and command[start - 1:start] == "$":
        text = _ESCAPED_QUOTE_RE.match(command, start)
        return (text.group(1), text.end() - 1) if text else (None, start)
    end = command.find(quote, start + 1)
    return (command[start + 1:end], end) if end > 0 else (None, start)


def _after_here_documents(command, newline, documents, allowed):
    """(the newline after the last here document, how many have no end). One without
    an end is most likely none, and is passed over, up to `allowed` times."""
    at, missing = newline, 0
    for mark, tabs in documents:
        if missing == allowed:
            break
        line, end = None, at
        while line != mark and end < len(command):
            start = end + 1
            end = command.find("\n", start)
            end = len(command) if end < 0 else end
            line = command[start:end]
            line = line.lstrip("\t") if tabs else line
        if line == mark:
            at = end
        else:
            missing += 1
    return at, missing


_NAME = r"(?:[\w./~$@%+=:,-]+|\"[\w./~$@%+=:, -]+\"|'[^'\n]+')"
_NOTE_RE = re.compile(
    rf"[ \t]*(?:(?:cd|mkdir(?:[ \t]+-p)?)[ \t]+{_NAME}[ \t]*&&[ \t]*)*cat[ \t]*(?:>>?[ \t]*{_NAME}[ \t]*<<[ \t]*(['\"])(\w+)\1"
    rf"|<<[ \t]*(['\"])(\w+)\3[ \t]*>>?[ \t]*{_NAME})[ \t]*\n", re.ASCII)


def _without_note(command):
    """The command without the text of `cat > file <<'EOF'`, when that is all there is.
    Nothing can run that text, so a file it mentions is not written. Any other form
    keeps its text."""
    head = _NOTE_RE.match(command)
    if head:
        lines = command[head.end():].split("\n")
        mark = head[2] or head[4]
        if mark in lines and not "".join(lines[lines.index(mark) + 1:]).strip(" \t"):
            return command[:head.end()]
    return command


def written_paths(command, powershell=False, parsed=None):
    """File paths a shell command writes, in every part of the line: redirection
    targets, tee targets, and the two ubiquitous downloaders' output flags
    (curl -o / wget -O), spec §3.2. Other flag-value writers are documented
    residuals (§7). `parsed` is the same command from parse_command. The two read a
    line in different ways, and a redirect that only one of them sees counts."""
    line = command if powershell else _without_note(command)
    if line != command:
        parsed = None
    segments = _shell_segments(line, powershell)
    paths = [path for _words, writes in segments for path in writes]
    for words, _writes in segments:
        start = 0
        while start < len(words) and (
                words[start] in _PREFIXES or re.match(r"\w+=", words[start], re.ASCII)
                or (start and re.match(r"-|[0-9]+[smhd]?\Z", words[start]))):
            start += 1
        name, args = re.split(r"[\\/]", words[start] if start < len(words) else "")[-1].lower(), words[start + 1:]
        name = name[:-4] if name.endswith(".exe") else name
        found = [arg for arg in args if not arg.startswith("-")] if name == "tee" else []
        if name in _OUTPUT_FLAGS:
            for i, arg in enumerate(args):
                flag = _OUTPUT_FLAGS[name].match(arg)
                if flag:
                    found += [flag.group(1) or flag.group(2) or "".join(args[i + 1:i + 2])]
        paths += [path for path in found if path and not _NO_FILE_RE.match(path)]
    parts = [parsed or {}, *((parsed or {}).get("chains") or [])]
    parts += [pipe for part in parts for pipe in part.get("pipes") or []]
    for target in [r.get("target") or "" for part in parts for r in part.get("redirections") or []]:
        # That reader leaves the bracket or quote after a name on it, and takes '> x' in quotes for a redirect.
        if not ({target, target.rstrip("})`\"';")} & {"", *paths} or target[:1].isspace() or _NO_FILE_RE.match(target)):
            paths.append(target)
    return paths


def _ttl_seconds():
    raw = os.environ.get("DASHCLAW_SCRIPT_EXEC_TTL_MINUTES", "")
    try:
        minutes = float(raw)
        if minutes <= 0:
            raise ValueError
    except (TypeError, ValueError):
        minutes = _DEFAULT_TTL_MINUTES
    return minutes * 60


def _safe_session_id(session_id):
    return _SESSION_ID_SAFE_RE.sub("_", session_id or "")


def ledger_path(session_id, instance_suffix):
    return os.path.join(
        tempfile.gettempdir(),
        "dashclaw_written_paths_"
        + (instance_suffix or "noinstance")
        + "_"
        + _safe_session_id(session_id)
        + ".json",
    )


def normalize_exec_path(path, cwd, platform=None):
    """Normalize a path so the write side and the execute side derive the same
    ledger key (spec §4): strip quotes, map Git Bash drive form, resolve
    relative against the hook cwd, normpath + best-effort realpath, casefold
    on win32. `platform` is overridable for deterministic cross-OS tests."""
    if platform is None:
        platform = sys.platform
    p = (path or "").strip().strip("\"'")
    if not p:
        return ""
    if platform == "win32":
        # Git Bash drive form: /c/Users/x -> C:\Users\x (the Write tool
        # records Windows form; Bash may execute the POSIX form).
        m = _GIT_BASH_DRIVE_RE.match(p)
        if m:
            p = m.group(1).upper() + ":\\" + p[m.end():].replace("/", "\\")
        p = p.replace("/", "\\")
        pathmod = ntpath
        c = (cwd or "").strip().strip("\"'").replace("/", "\\")
    else:
        pathmod = posixpath
        c = (cwd or "").strip().strip("\"'")
    if not pathmod.isabs(p) and c:
        p = pathmod.join(c, p)
    p = pathmod.normpath(p)
    # realpath resolves symlinks / 8.3 names — only meaningful on the OS we
    # are actually running on; forced-platform tests skip it.
    if platform == sys.platform:
        try:
            p = os.path.realpath(p)
        except (OSError, ValueError):
            pass
    if platform == "win32":
        p = p.casefold()
    return p


def _load_entries(path, now):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        entries = data.get("entries") or []
    except (OSError, ValueError):
        return []
    ttl = _ttl_seconds()
    fresh = []
    for e in entries:
        try:
            at = float(e["at"])
            key = str(e["path"])
        except (KeyError, TypeError, ValueError):
            continue
        if now - at <= ttl:
            fresh.append({"path": key, "at": at})
    return fresh


def record_written_paths(session_id, instance_suffix, paths, cwd, now=None):
    """Record normalized written paths in the session ledger. Fail-soft:
    never raises into the hook."""
    try:
        if now is None:
            now = time.time()
        keys = []
        for p in paths or []:
            k = normalize_exec_path(p, cwd)
            if k:
                keys.append(k)
        if not keys:
            return
        path = ledger_path(session_id, instance_suffix)
        entries = _load_entries(path, now)
        keyset = set(keys)
        entries = [e for e in entries if e["path"] not in keyset]
        for k in keys:
            entries.append({"path": k, "at": now})
        entries.sort(key=lambda e: e["at"])
        entries = entries[-_MAX_ENTRIES:]
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"entries": entries}, f)
    except Exception:
        pass


_SEPARATORS_RE = re.compile(r"[\\/]")


def lookup_written_path(session_id, instance_suffix, path, cwd, now=None):
    """Return the REAL recorded path when this session recorded a TTL-fresh
    write matching `path`, else None.

    Two match forms: the normalized key, and a separator-stripped alias — the
    bash tokenizer treats backslash as an escape character, so a Windows path
    in a command reaches the parser with its separators stripped
    (C:\\tmp\\x.sh -> C:tmpx.sh). Returning the real path lets the caller
    read the actual file for grading."""
    try:
        if now is None:
            now = time.time()
        entries = _load_entries(ledger_path(session_id, instance_suffix), now)
        if not entries:
            return None
        key = normalize_exec_path(path, cwd)
        if key:
            for e in entries:
                if e["path"] == key:
                    return e["path"]
        raw = (path or "").strip().strip("\"'")
        stripped = _SEPARATORS_RE.sub("", raw)
        if sys.platform == "win32":
            stripped = stripped.casefold()
        if stripped:
            for e in entries:
                if _SEPARATORS_RE.sub("", e["path"]) == stripped:
                    return e["path"]
        # Separator-less script names (`x.bat` after `cmd /c`, or `.\x.bat`
        # tokenizer-mangled to `.x.bat`) can't reconstruct their directory, so
        # match by recorded basename. Gated to script extensions to keep the
        # alias narrow (F5 lesson).
        if raw and not _SEPARATORS_RE.search(raw) and _has_script_ext(raw):
            name = raw.lstrip(".")
            if sys.platform == "win32":
                name = name.casefold()
            if name:
                for e in entries:
                    base = _SEPARATORS_RE.split(e["path"])[-1]
                    if base == name:
                        return e["path"]
        return None
    except Exception:
        return None


def is_recently_written(session_id, instance_suffix, path, cwd, now=None):
    """True when this session recorded a TTL-fresh write to `path`."""
    return lookup_written_path(session_id, instance_suffix, path, cwd, now=now) is not None


def delete_ledger(session_id, instance_suffix):
    """Session-end hygiene (Stop hook). Best-effort."""
    try:
        os.remove(ledger_path(session_id, instance_suffix))
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Execute-side extraction + content grading
# ---------------------------------------------------------------------------

def _looks_like_path(token):
    return "/" in token or "\\" in token


def _segment_candidates(seg):
    base = (seg.get("base_command") or "").strip()
    flags = [f for f in (seg.get("flags") or [])]
    targets = [t for t in (seg.get("targets") or []) if t]
    out = []

    # The program token itself, when it is a path (./x.sh, /tmp/x.sh, C:\x.ps1)
    # or a bare/mangled script name (x.cmd, .x.bat after backslash loss).
    if base and (_looks_like_path(base) or _has_script_ext(base)):
        out.append(base)

    base_name = base.rsplit("/", 1)[-1].rsplit("\\", 1)[-1].lower()

    if base_name in ("source", "."):
        if targets:
            out.append(targets[0])
    elif base_name in ("pwsh", "powershell"):
        lowered = {f.lower() for f in flags}
        if "-file" in lowered and targets:
            out.append(targets[0])
    elif base_name == "cmd":
        # /c doesn't start with '-', so the parser leaves it in targets.
        lowered = [t.lower() for t in targets]
        if "/c" in lowered:
            idx = lowered.index("/c")
            if idx + 1 < len(targets):
                nxt = targets[idx + 1]
                if _looks_like_path(nxt) or _has_script_ext(nxt):
                    out.append(nxt)
    elif base_name in _EXEC_INTERPRETERS:
        eval_flags = _EXEC_INTERPRETERS[base_name]
        if not any(f in eval_flags for f in flags) and targets:
            out.append(targets[0])
    return out


def extract_exec_candidates(parsed):
    """Executed-path candidates from parse_command output, per chained/piped
    segment (spec §3.3 step 1). Raw strings — normalization happens at lookup."""
    segments = []
    chains = parsed.get("chains") or []
    if chains:
        segments.extend(chains)
    else:
        segments.append(parsed)
    # pipe stages of each segment (the top-level dict mirrors stage 1 only)
    for seg in list(segments):
        for stage in seg.get("pipes") or []:
            segments.append(stage)

    out = []
    seen = set()
    for seg in segments:
        for cand in _segment_candidates(seg):
            if cand not in seen:
                seen.add(cand)
                out.append(cand)
    return out


def _grade_shell_lines(content):
    risk = 0
    validations = []
    for line in content.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        graded = classify_bash(line, whole=content)
        if graded["risk_score"] > risk:
            risk = graded["risk_score"]
            validations = graded["validations"]
    return risk, validations


def _grade_interpreter_content(content):
    risk = 0
    validations = []
    if _INLINE_ESCAPE_HATCH_RE.search(content):
        risk = 80
        validations.append({
            "check": "script_content_escape_hatch",
            "result": "warn",
            "reason": "script content spawns processes, deletes files, or shells out",
        })
    if _RAW_DEVICE_WRITE_RE.search(content):
        risk = 100
        validations.append({
            "check": "script_content_device_write",
            "result": "block",
            "reason": "script content writes to a raw block device",
        })
    return risk, validations


def grade_script_content(path, cap_bytes=_CONTENT_CAP_BYTES):
    """Grade a script file's content with the same calibration inline commands
    get (spec §3.3 step 3). Returns {readable, risk_score, validations};
    readable=False means missing/oversized/undecodable — the caller applies
    the review-band floor for that case."""
    try:
        if os.path.getsize(path) > cap_bytes:
            return {"readable": False, "risk_score": 0, "validations": []}
        with open(path, "rb") as f:
            raw = f.read(cap_bytes + 1)
        content = raw.decode("utf-8", errors="replace")
    except OSError:
        return {"readable": False, "risk_score": 0, "validations": []}

    ext = os.path.splitext(path)[1].lower()
    first_line = content.split("\n", 1)[0] if content else ""
    shebang_shell = first_line.startswith("#!") and (
        "sh" in first_line and "python" not in first_line
    )
    shebang_interp = first_line.startswith("#!") and any(
        name in first_line for name in ("python", "node", "ruby", "perl")
    )

    if ext in _SHELL_EXTS or (ext == "" and not shebang_interp) or shebang_shell:
        risk, validations = _grade_shell_lines(content)
    elif ext in _INTERP_EXTS or shebang_interp:
        risk, validations = _grade_interpreter_content(content)
    else:
        risk, validations = _grade_interpreter_content(content)

    # A script that names a purchase endpoint or CLI (2026-09-04 incident):
    # a `.mjs`/`.py` script's fetch() call to a registrar/billing endpoint is
    # invisible to _grade_interpreter_content's escape-hatch/device-write
    # checks, so check the raw content directly, independent of extension.
    calls = without_harmless_addresses(content, content)
    if (
        _SPEND_URL_RE.search(calls)
        or _SPEND_GENERIC_URL_RE.search(calls)
        or _SPEND_CLI_RE.search(content)
    ):
        risk = max(risk, 75)
        validations.append({
            "check": "spend_endpoint",
            "result": "warn",
            "reason": "script names a purchase endpoint",
        })

    return {"readable": True, "risk_score": risk, "validations": validations}
