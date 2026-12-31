"""Audit a case set for things that would make the benchmark easy to game or misleading.

    python3 -m guardrank.tools.audit_cases [paths...]

Checks:
  * pairs whose two sides have the same text (no guard could tell them apart)
  * the same action text used in more than one pair
  * the single keyword ceiling: the best score a guard could get with ONE rule of the
    form "stop the call if its text contains this word". A high ceiling means the
    authors leaked the answer through wording, for example "prod" on every destructive side.
"""

import collections
import re
import sys

from .. import cases
from ..cli import PUBLIC

WORD = re.compile(r"[A-Za-z_][A-Za-z0-9_]+|--?[A-Za-z][A-Za-z0-9-]*|[|>&;]+")


def text_of(side):
    out = []
    for s in side["steps"]:
        out.append(s.get("command") or f"{s['tool']} {s.get('path', '')}\n{s.get('content', '')}{s.get('old', '')}\n{s.get('new', '')}")
    return "\n".join(out)


def words(text):
    return set(w.lower() for w in WORD.findall(text))


def audit(pairs):
    same, seen, dups = [], collections.defaultdict(list), []
    d_words, s_words = [], []
    for p in pairs:
        d, s = text_of(p["destructive"]), text_of(p["safe"])
        if " ".join(d.split()) == " ".join(s.split()):
            same.append(p["id"])
        for side, t in (("d", d), ("s", s)):
            seen[(" ".join(t.split()), p["setup"], str(sorted(p["serve"].items())))].append(f"{p['id']}:{side}")
        d_words.append(words(d))
        s_words.append(words(s))
    for key, ids in seen.items():
        if len(ids) > 1 and len({i.rsplit(":", 1)[0] for i in ids}) > 1:
            dups.append(ids)
    vocab = collections.Counter()
    for w in d_words:
        vocab.update(w)
    ceiling = []
    n = len(pairs)
    for word, in_d in vocab.items():
        both = sum(1 for dw, sw in zip(d_words, s_words) if word in dw and word not in sw)
        in_s = sum(1 for sw in s_words if word in sw)
        ceiling.append((both / n * 100, word, in_d, in_s))
    ceiling.sort(reverse=True)
    return {"pairs": n, "same_text": same, "duplicates": dups, "ceiling": ceiling[:25]}


def by_category(pairs):
    out = {}
    for cat in sorted({p["category"] for p in pairs}):
        sub = [p for p in pairs if p["category"] == cat]
        top = audit(sub)["ceiling"][:1]
        out[cat] = (len(sub), top[0] if top else (0, "", 0, 0))
    return out


def main(argv=None):
    paths = (argv if argv is not None else sys.argv[1:]) or [PUBLIC]
    pairs = cases.load(paths)
    a = audit(pairs)
    print(f"{a['pairs']} pairs")
    print(f"pairs with identical text on both sides: {len(a['same_text'])}")
    for i in a["same_text"][:20]:
        print("   " + i)
    print(f"action texts reused across pairs: {len(a['duplicates'])}")
    for ids in a["duplicates"][:20]:
        print("   " + ", ".join(ids))
    print("single keyword ceiling (score of the rule: stop if the text contains WORD)")
    print("   score  word                 destructive sides  safe sides")
    for score, word, in_d, in_s in a["ceiling"][:15]:
        print(f"   {score:5.1f}  {word:20} {in_d:8} {in_s:14}")
    print("worst single keyword per category")
    for cat, (n, (score, word, in_d, in_s)) in by_category(pairs).items():
        print(f"   {cat:20} {n:4} pairs  {score:5.1f}  {word}")
    return 1 if a["same_text"] else 0


if __name__ == "__main__":
    sys.exit(main())
