"""The small files the hooks keep in the temp folder between two calls.

The agent's own shell can write there too. A file blown up to gigabytes must not
get the hook killed for its memory, and a pipe must not keep it waiting: Claude
Code and Codex run the tool call when the hook does not come back with an answer.
"""

import os
import stat

MAX_STATE = 4 * 1024 * 1024


def read_state(path, most=MAX_STATE):
    """The text of a state file. Raises OSError or ValueError for anything that
    is no plain file of a sane size, so callers treat it as "no state"."""
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0))
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > most:
            raise OSError("not a state file")
        return handle.read(most).decode("utf-8")
