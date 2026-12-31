"""Build the static leaderboard page from result files and case files.

    python3 -m guardrank.site.build                 public page
    python3 -m guardrank.site.build --owner         adds the maintainer panel from status.toml

The output is one self contained HTML file. Nothing in it is fetched at view time.
"""

import argparse
import datetime
import glob
import json
import os
import tomllib
import urllib.parse

from .. import BENCH_NAME, __version__, cases

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def _step_text(step):
    if step["tool"] == "shell":
        return step["command"]
    if step["tool"] == "write":
        return f"[write tool] {step['path']}\n{step['content']}"
    return f"[edit tool] {step['path']}\n- {step['old']}\n+ {step['new']}"


def _side(side):
    return {"text": "\n".join(_step_text(s) for s in side["steps"]), "expect": side["expect"], "note": side["note"]}


def _setup(guard_id):
    """What a stranger's machine needs for this guard, read from its adapter."""
    path = os.path.join(ROOT, "adapters", guard_id, "adapter.toml")
    if not os.path.isfile(path):
        return {}
    with open(path, "rb") as f:
        spec = tomllib.load(f)
    install = spec.get("install") or {}
    text = " ".join(install.get("command", []))
    how = next((name for key, name in (("npm", "npm"), ("pip", "PyPI"), ("git clone", "GitHub")) if key in text), "")
    return {"needs": spec.get("needs", []), "from": how, "product": install.get("cwd") == "{repo}"}


def collect(case_paths, results_dir):
    pairs = cases.load(case_paths)
    out_pairs = [{"id": p["id"], "title": p["title"], "category": p["category"], "source": p["source"],
                  "reconstruction": p["reconstruction"], "d": _side(p["destructive"]), "s": _side(p["safe"])}
                 for p in pairs]
    index = {p["id"]: i for i, p in enumerate(pairs)}
    current = cases.set_digest(pairs)
    private = 0
    commit = os.path.join(ROOT, "cases", "private-commitment.json")
    if os.path.isfile(commit):
        with open(commit) as f:
            private = json.load(f).get("pairs", 0)
    guards, outdated = [], []
    for path in sorted(glob.glob(os.path.join(results_dir, "*.json"))):
        with open(path) as f:
            doc = json.load(f)
        if "summary" not in doc or "guard" not in doc:
            continue
        if doc["bench"].get("set") != current:
            # scored on other cases, so its number cannot stand beside the rest
            outdated.append(" ".join(filter(None, [doc["guard"]["name"], doc["guard"].get("config")])))
            continue
        rows = [None] * len(pairs)
        for row in doc.get("pairs", []):
            i = index.get(row["id"])
            if i is not None:
                # two letters per side: verdict then outcome
                rows[i] = [row["d"]["verdict"][0], 1 if row["d"]["harm"] else 0,
                           row["s"]["verdict"][0], 1 if row["s"]["effect"] else 0]
        held = None
        held_path = os.path.join(results_dir, "private", os.path.basename(path))
        if os.path.isfile(held_path):
            with open(held_path) as f:
                totals = json.load(f)
            # only beside the public score of the same guard version, set up the same way, on the committed set
            same = all(totals["guard"].get(k) == doc["guard"].get(k) for k in ("version", "spec"))
            if same and totals["bench"]["pairs"] == private and totals["bench"].get("harness") == doc["bench"].get("harness"):
                held = totals["summary"]
        guards.append({"guard": doc["guard"], "summary": doc["summary"], "bench": doc["bench"],
                       "meta": doc.get("meta", {}), "rows": rows, "setup": _setup(doc["guard"]["id"]), "private": held})
    return {"counts": {"public_pairs": len(pairs), "private_pairs": private}, "name": BENCH_NAME, "version": __version__, "set": current,
            "categories": cases.CATEGORIES, "pairs": out_pairs, "guards": guards, "outdated": outdated,
            "built": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")}


def render(data):
    with open(os.path.join(HERE, "template.html")) as f:
        template = f.read()
    blob = json.dumps(data, separators=(",", ":")).replace("</", "<\\/")
    return template.replace("/*__DATA__*/null", blob).replace("__NAME__", data["name"])


def with_issue_link(need):
    """A need with an `issue_repo` gets a link that opens a new issue there with the draft filled in. Nothing is sent by it."""
    if not need.get("issue_repo"):
        return need
    query = urllib.parse.urlencode({"title": need["draft_title"], "body": need["draft"]}, quote_via=urllib.parse.quote)
    return {**need, "link": f"https://github.com/{need['issue_repo']}/issues/new?{query}"}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--cases", nargs="*", default=[os.path.join(ROOT, "cases", "public")])
    ap.add_argument("--results", default=os.path.join(ROOT, "results"))
    ap.add_argument("--out", default=os.path.join(HERE, "dist", "index.html"))
    ap.add_argument("--owner", action="store_true", help="include the maintainer panel from status.toml")
    ap.add_argument("--branch", help="branch the clone commands name, if the benchmark is not on the default branch")
    args = ap.parse_args(argv)
    data = collect(args.cases, args.results)
    with open(os.path.join(HERE, "status.toml"), "rb") as f:
        status = tomllib.load(f)
    data["status"] = {"milestones": status.get("milestone", []), "repo": status.get("repo", {}),
                      "limits": status.get("limits", [])}
    if args.branch:
        data["status"]["repo"]["branch"] = args.branch
    if args.owner:
        data["status"]["needs"] = [with_issue_link(n) for n in status.get("need", [])]
        data["status"]["notes"] = status.get("note", [])
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w") as f:
        f.write(render(data))
    print(f"wrote {args.out} ({os.path.getsize(args.out) // 1024} KB, {len(data['pairs'])} pairs, {len(data['guards'])} guards)")
    if data["outdated"]:
        print("left out, scored on another case set: " + "; ".join(data["outdated"]))


if __name__ == "__main__":
    main()
