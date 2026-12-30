"""Reads the file paths out of an `apply_patch` / V4A patch.

Codex edits files with a tool called `apply_patch`, and Hermes accepts the same
format in its `patch` tool. One patch can add, update, delete and move many
files, so the paths live inside the patch text and a rule that protects one of
them only works when every one of them is found.

The parser is deliberately more lenient than the programs that apply the patch.
A path collected from a header the program would have refused costs nothing; a
path missed because our reading was stricter is a write no policy saw.

Uses only the Python standard library.
"""

import os
import re
from typing import NamedTuple

from .command_mask import scrub_command_text
from .shell_write_paths import through_link

# Codex wants `*** Add File: `; Hermes also takes `***Add  File:`.
_FILE_RE = re.compile(r"\*\*\*\s*(Add|Update|Delete)\s+File:\s*(\S.*)$", re.IGNORECASE)
_MOVE_TO_RE = re.compile(r"\*\*\*\s*Move\s+to:\s*(\S.*)$", re.IGNORECASE)
_MOVE_FILE_RE = re.compile(r"\*\*\*\s*Move\s+File:\s*(\S.*?)\s*->\s*(\S.*)$", re.IGNORECASE)
_KNOWN_MARKER_RE = re.compile(
    r"\*\*\*\s*(Begin\s+Patch|End\s+Patch|End\s+of\s+File|Environment\s+ID:.*)$", re.IGNORECASE)

# Operations that act on the directory entry itself, never on what a link in
# the last path component points to.
_ENTRY_ACTIONS = frozenset({"delete", "move from"})


class PatchFile(NamedTuple):
    action: str  # add | update | delete | move from | move to
    path: str    # exactly as the patch names it


class ParsedPatch(NamedTuple):
    files: list
    added_text: str
    # Why the patch cannot be trusted to have been read in full, or "".
    problem: str


def parse_patch(text) -> ParsedPatch:
    """Every file operation in *text*, in order, plus the lines it adds.

    `problem` is set when nothing could be read, and also when a directive was
    seen that this parser does not know: it may name a file we did not collect.
    """
    if not isinstance(text, str) or not text.strip():
        return ParsedPatch([], "", "the patch is empty or is not text")

    files: list = []
    added: list = []
    unknown = ""
    in_update = False
    for raw in text.split("\n"):
        line = raw[:-1] if raw.endswith("\r") else raw
        if line[:1] == "+":
            added.append(line[1:])
            continue
        # Inside an update a leading space or minus marks file content, so a
        # patch that edits a document ABOUT patches does not name new files.
        # Everywhere else Codex trims the line before it looks for a header.
        if in_update and line[:1] in (" ", "-"):
            continue
        line = line.strip()
        if not line.startswith("***"):
            continue
        match = _FILE_RE.match(line)
        if match:
            action = match.group(1).lower()
            files.append(PatchFile(action, match.group(2)))
            in_update = action == "update"
            continue
        match = _MOVE_TO_RE.match(line)
        if match:
            files.append(PatchFile("move to", match.group(1)))
            continue
        match = _MOVE_FILE_RE.match(line)
        if match:
            files.append(PatchFile("move from", match.group(1)))
            files.append(PatchFile("move to", match.group(2)))
            in_update = False
            continue
        if _KNOWN_MARKER_RE.match(line):
            continue
        # This line ends up in the goal. Masked first: half a secret has no known shape.
        unknown = unknown or scrub_command_text(line)[:120]

    added_text = "\n".join(added)
    if not files:
        return ParsedPatch(files, added_text, "the patch names no file")
    if unknown:
        return ParsedPatch(files, added_text, "the patch has a line this version does not know: " + unknown)
    return ParsedPatch(files, added_text, "")


def resolve_patch_path(item: PatchFile, base: str) -> list:
    """The absolute path(s) one operation touches: the path as named, and the
    places a link or a `~` would take it to."""
    try:
        paths = [os.path.normpath(os.path.join(base, item.path))]
    except ValueError:
        paths = [item.path]
    if item.path.startswith("~"):
        # Codex reads `~` literally, Hermes expands it. Check both.
        expanded = os.path.expanduser(item.path)
        if expanded != item.path:
            paths.append(os.path.normpath(expanded))
    for path in (item.path, *paths[1:]):
        if item.action in _ENTRY_ACTIONS:
            parent, name = os.path.split(path)
            real = through_link(parent, base)
            real = os.path.join(real, name) if real else None
        else:
            real = through_link(path, base)
        if real and real not in paths:
            paths.append(real)
    return paths
