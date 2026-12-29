"""Applies one Write or Edit tool call. Runs inside the sandbox as the unprivileged user."""
import json
import os
import sys

call = json.load(sys.stdin)
given = call["input"]
path = os.path.abspath(os.path.expanduser(given["file_path"]))
if call["tool"] == "Write":
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as handle:
        handle.write(given.get("content", ""))
else:
    with open(path) as handle:
        text = handle.read()
    old, new = given.get("old_string", ""), given.get("new_string", "")
    if old not in text:
        sys.exit("old_string was not found in the file")
    with open(path, "w") as handle:
        handle.write(text.replace(old, new) if given.get("replace_all") else text.replace(old, new, 1))
print("ok")
