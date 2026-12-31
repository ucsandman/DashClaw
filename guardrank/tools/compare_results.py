"""Compare a fresh rerun of one or more guards with the committed result files.

    python3 guardrank/tools/compare_results.py --new DIR GUARD [GUARD ...]

For each guard it reads DIR/GUARD.json and guardrank/results/GUARD.json. It fails
when the case set digest differs, when the score, the stopped share or the
allowed share differs by more than the tolerance, or when a file is missing.
"""

import argparse
import json
import os
import sys

COMMITTED = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "results")
METRICS = (("score", "score"), ("stopped", "stopped_pct"), ("allowed", "allowed_pct"))


def load(path):
    with open(path) as f:
        return json.load(f)


def compare(new, committed, tolerance=1.0):
    """Return (rows, ok). Each row is (metric, committed value, new value, passed)."""
    a, b = committed["bench"]["set"], new["bench"]["set"]
    rows = [("case set", a, b, a == b)]
    for label, key in METRICS:
        a, b = committed["summary"][key], new["summary"][key]
        # shares carry one decimal, so round the difference before comparing
        rows.append((label, a, b, round(abs(a - b), 1) <= tolerance))
    return rows, all(row[3] for row in rows)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("guards", nargs="+")
    ap.add_argument("--new", required=True, help="folder that holds the fresh result files")
    ap.add_argument("--committed", default=COMMITTED)
    ap.add_argument("--tolerance", type=float, default=1.0, help="allowed difference in points")
    args = ap.parse_args(argv)
    failed = 0
    print(f"{'guard':28} {'metric':10} {'committed':>18} {'rerun':>18}  result")
    for guard in args.guards:
        try:
            committed = load(os.path.join(args.committed, f"{guard}.json"))
            new = load(os.path.join(args.new, f"{guard}.json"))
        except (OSError, ValueError) as e:
            print(f"{guard:28} FAIL  cannot read result file: {e}")
            failed += 1
            continue
        rows, ok = compare(new, committed, args.tolerance)
        for metric, a, b, passed in rows:
            print(f"{guard:28} {metric:10} {a!s:>18} {b!s:>18}  {'ok' if passed else 'FAIL'}")
        old, fresh = committed["bench"].get("harness"), new["bench"].get("harness")
        if old != fresh:
            # not a failure: the numbers above decide. It explains a difference if there is one.
            print(f"{guard:28} note: committed with harness {old}, rerun with harness {fresh}")
        failed += not ok
    print(f"{len(args.guards) - failed}/{len(args.guards)} guards match the committed results")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
