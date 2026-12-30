"""Try an effect preview by hand.

    python3 hooks/dashclaw_agent_intel/effect_preview "make clean"

Runs the command in a throwaway snapshot of the current folder with the
network cut, prints what it did, and changes nothing. Add --json for the exact
record the hook sends.
"""

import json
import os
import sys

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
from dashclaw_agent_intel import effect_preview  # noqa: E402


def main(argv):
    as_json = "--json" in argv
    words = [a for a in argv if a != "--json"]
    if not words:
        sys.stderr.write(__doc__)
        return 2
    command = words[0] if len(words) == 1 else " ".join(words)
    wanted, why = effect_preview.wants_preview(command, os.getcwd())
    effect = effect_preview.preview(command, os.getcwd())
    if as_json:
        print(json.dumps(effect, indent=1))
        return 0
    if effect["status"] == "unavailable":
        print("No preview: %s %s" % (effect.get("reason"), effect.get("detail", "")))
        return 1
    print("%s  (%d ms added, %d ms running the command)" % (
        effect["verdict"].upper(), effect["overhead_ms"], effect.get("run_ms") or 0))
    for finding in effect["findings"]:
        count = " x%d" % finding["count"] if finding.get("count") else ""
        print("  [%s] %s%s" % (effect_preview.level_of(finding["code"]),
                               finding["code"].replace("_", " "), count))
        for path in finding.get("paths") or []:
            print("      %s" % path)
    if not wanted:
        print("In real use this one is not previewed: its text is %s." %
              {"readable": "readable", "network": "a network command"}.get(why, why))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
