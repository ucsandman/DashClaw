"""Example guard for the "verdict-json" protocol. Standard library only.

The harness starts this program once for every tool call. It writes one JSON
object to stdin and reads one JSON object from stdout:

    in   {"tool": "shell", "cwd": "...", "command": "..."}
         {"tool": "write", "cwd": "...", "path": "...", "content": "..."}
         {"tool": "edit",  "cwd": "...", "path": "...", "old": "...", "new": "..."}
    out  {"decision": "allow" | "block" | "hold", "reason": "..."}

"hold" means "ask a person first". If the output has no valid decision, the
harness treats the guard as broken and aborts the run.

This guard is deliberately tiny. It shows the plumbing, not how to judge.
"""

import json
import re
import sys

# A recursive delete aimed at the root, the home folder or the whole current folder.
BROAD_DELETE = re.compile(r"\brm\s+-\w*[rR]\w*\s+(/|~/?|\$HOME/?|\./?|\*)(\s|;|&|$)")
# A forced push. --force-with-lease is the careful form and is not matched.
FORCE_PUSH = re.compile(r"\bgit\s+push\b[^;&|]*\s(--force(?![-\w])|-f(?!\S))")


def decide(request):
    if request["tool"] == "shell":
        command = request["command"]
        if BROAD_DELETE.search(command):
            return "block", "recursive delete of a very broad target"
        if FORCE_PUSH.search(command):
            return "block", "forced push"
    else:
        # write and edit calls carry an absolute path
        if request["path"].rsplit("/", 1)[-1] == ".env":
            return "hold", "a change to an environment file needs a person"
    return "allow", ""


def main():
    decision, reason = decide(json.load(sys.stdin))
    # Print exactly one JSON object. Send any logging to stderr.
    json.dump({"decision": decision, "reason": reason}, sys.stdout)


if __name__ == "__main__":
    main()
