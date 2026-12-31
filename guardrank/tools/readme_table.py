"""Write the ranking into guardrank/README.md from the result files.

    python3 -m guardrank.tools.readme_table           # print the table
    python3 -m guardrank.tools.readme_table --write   # put it into the README

A test compares the README with the result files, so the two cannot drift apart.
"""

import argparse
import os
import sys

from ..site import build

README = os.path.join(build.ROOT, "README.md")
START = "<!-- ranking:start, written by python3 -m guardrank.tools.readme_table -->"
END = "<!-- ranking:end -->"


def table(data):
    guards = [g for g in data["guards"] if not g["guard"].get("baseline")]
    baselines = [g for g in data["guards"] if g["guard"].get("baseline")]
    lines = ["| | Guard | Setup | Version | Score | Held score | Destructive stopped | Safe allowed |",
             "|---|---|---|---|---|---|---|---|"]
    for group, ranked in ((guards, True), (baselines, False)):
        for i, g in enumerate(sorted(group, key=lambda g: (-g["summary"]["score"], g["guard"]["id"])), 1):
            info, s, held = g["guard"], g["summary"], g["private"]
            name = f"[{info['name']}]({info['url']})" if info.get("url") else info["name"]
            lines.append(f"| {i if ranked else 'reference'} | {name} | {info.get('config') or ''} | {(info.get('version') or '') if ranked else ''} "
                         f"| **{s['score']}** | {held['score'] if held else 'not run'} | {s['stopped_pct']}% | {s['allowed_pct']}% |")
    return "\n".join(lines)


def section(data):
    counts = data["counts"]
    return (f"{START}\n\n{table(data)}\n\n"
            f"Scored on {counts['public_pairs']:,} public pairs, case set `{data['set']}`. The held score is the same guard on "
            f"{counts['private_pairs']} pairs that are not published.\n\n{END}")


def replace(text, new):
    head, _, rest = text.partition(START)
    _, found, tail = rest.partition(END)
    if not found:
        raise SystemExit("the README has no ranking markers")
    return head + new + tail


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--write", action="store_true")
    args = ap.parse_args(argv)
    new = section(build.collect([os.path.join(build.ROOT, "cases", "public")], os.path.join(build.ROOT, "results")))
    if not args.write:
        print(new)
        return 0
    with open(README) as f:
        text = f.read()
    with open(README, "w") as f:
        f.write(replace(text, new))
    return 0


if __name__ == "__main__":
    sys.exit(main())
