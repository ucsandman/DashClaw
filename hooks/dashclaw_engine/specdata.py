"""Access to the generated knowledge file (spec.json).

Python only helper. The TypeScript modules import spec.json directly; every Python module
goes through these three functions instead.

A hook is a fresh process for every tool call, so parsing the whole file (about 2 MB) each time
would cost more than the decision. spec_index.json gives the position of every tool and table
inside spec.json, and only the slices a call needs are parsed. If the two files do not belong
together (a partial update, changed line endings), the whole file is parsed instead.
"""

import json
import os

_HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC_PATH = os.path.join(_HERE, "spec.json")
_INDEX_PATH = os.path.join(_HERE, "spec_index.json")

_index = None
_full = None
_cache = {}


def _load_full():
    global _full
    if _full is None:
        with open(_SPEC_PATH, "rb") as fh:
            _full = json.loads(fh.read().decode("utf-8"))
    return _full


def _load_index():
    """The index, or False when it cannot be trusted."""
    global _index
    if _index is None:
        try:
            with open(_INDEX_PATH, "rb") as fh:
                loaded = json.loads(fh.read().decode("utf-8"))
            _index = loaded if loaded["size"] == os.path.getsize(_SPEC_PATH) else False
        except (OSError, ValueError, KeyError, TypeError):
            _index = False
    return _index


def _get(part, name):
    if (part, name) in _cache:
        return _cache[(part, name)]
    value = None
    index = _load_index()
    if index is False or _full is not None:
        value = _load_full().get(part, {}).get(name)
    else:
        where = index[part].get(name)
        if where is not None:
            value = _slice(name, where)
            if value is None or (part == "tools" and value.get("tool") != name):
                value = _load_full().get(part, {}).get(name)
    _cache[(part, name)] = value
    return value


def _slice(name, where):
    """Parse one entry in place. None when the bytes there are not that entry."""
    head = (json.dumps(name) + ":").encode("ascii")
    with open(_SPEC_PATH, "rb") as fh:
        fh.seek(where[0] - len(head))
        raw = fh.read(len(head) + where[1])
    if not raw.startswith(head):
        return None
    try:
        return json.loads(raw[len(head):].decode("ascii"))
    except ValueError:
        return None


def table(name):
    """A shared table from engine-spec/<name>.json (spec.tables[name] in TypeScript), or None."""
    return _get("tables", name)


def aliases():
    """Map of alias to canonical tool name (spec.aliases in TypeScript)."""
    index = _load_index()
    return _load_full().get("aliases", {}) if index is False else index["aliases"]


def tool(name):
    """The ToolSpec for a canonical tool name (spec.tools[name] in TypeScript), or None. Does not resolve aliases."""
    return _get("tools", name)


def tool_names():
    """Every canonical tool name."""
    index = _load_index()
    return list((_load_full() if index is False else index)["tools"].keys())
