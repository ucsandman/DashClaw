"""The small files the hooks keep in the temp folder between two calls.

The agent's own shell can write there too. A file blown up to gigabytes must not
get the hook killed for its memory, a pipe must not keep it waiting, and a link
must not make it write into another file: Claude Code and Codex run the tool
call when the hook does not come back with an answer.
"""

import os
import stat

MAX_STATE = 4 * 1024 * 1024


def _open(path, flags):
    """A plain file, or OSError. Opening a pipe would wait for its other end."""
    fd = os.open(path, flags | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0), 0o600)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise OSError("not a plain file: " + path)
    return fd


def read_state(path, most=MAX_STATE):
    """The text of a state file. Raises OSError or ValueError for anything that
    is no plain file of a sane size, so callers treat it as "no state"."""
    with os.fdopen(_open(path, os.O_RDONLY), "rb") as handle:
        if os.fstat(handle.fileno()).st_size > most:
            raise OSError("too long for a state file: " + path)
        return handle.read(most).decode("utf-8")


def read_tail(path, most):
    """The last `most` bytes of a plain file as text, without half a line."""
    with os.fdopen(_open(path, os.O_RDONLY), "rb") as handle:
        size = os.fstat(handle.fileno()).st_size
        if size > most:
            handle.seek(size - most)
        text = handle.read(most).decode("utf-8", "replace")
    return text.partition("\n")[2] if size > most else text


def write_state(path, text):
    """Put a new file in place of whatever has that name, link and pipe included."""
    mine = "%s.%d.new" % (path, os.getpid())
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(mine, flags, 0o600)
    except FileExistsError:  # left by a hook that was killed
        os.unlink(mine)
        fd = os.open(mine, flags, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(text.encode("utf-8", "surrogatepass"))
        os.replace(mine, path)
    except BaseException:
        os.unlink(mine)
        raise


def append_state(path, text):
    """Add to a plain file that has no other name."""
    if os.path.islink(path):
        raise OSError("a link: " + path)
    fd = _open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "ab", buffering=0) as handle:
        if os.fstat(fd).st_nlink > 1:
            raise OSError("has another name: " + path)
        handle.write(text.encode("utf-8", "surrogatepass"))
