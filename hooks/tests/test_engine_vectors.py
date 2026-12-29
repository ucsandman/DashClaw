"""Cross language vectors for the effect engine.

Every file hooks/tests/vectors/<module>.jsonl.gz holds (gzipped) lines {"fn", "args", "out"} written by
`npx tsx scripts/engine-vectors.ts <module>` from the TypeScript reference. The Python mirror
hooks/dashclaw_engine/<module>.py must return the same `out` for the same `args`.
"""

import gzip
import importlib
import json
import os
import sys
import unittest

_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _HOOKS_DIR)

_VECTORS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vectors")


def _plain(value):
    """Round trip through JSON so tuples become lists and keys become strings."""
    return json.loads(json.dumps(value))


def _fake_effect(op, target):
    hold = "HOLD" in target
    return {"kind": "exec", "op": op, "tool": "fake", "target": target, "targetClass": "",
            "level": 2 if hold else 0, "rule": "H1.fake" if hold else "", "say": ""}


# Stand in for RouteDeps, the same fake as scripts/engine-vectors.ts: an argument "@deps" becomes this.
_FAKE_DEPS = {
    "shell": lambda text, dialect, ctx=None: {"effects": [_fake_effect("fake.shell", dialect + ":" + text)], "understood": "OPAQUE" not in text},
    "code": lambda lang, src, ctx=None: {"effects": [_fake_effect("fake.code", lang + ":" + src)], "understood": "OPAQUE" not in src},
    "sql": lambda text, envWords, ctx=None: {"effects": [_fake_effect("fake.sql", text + "|" + ",".join(envWords))], "understood": "OPAQUE" not in text},
}


def _with_deps(args):
    return [_FAKE_DEPS if a == "@deps" else a for a in args]


class EngineVectors(unittest.TestCase):
    maxDiff = None

    def test_vectors(self):
        names = sorted(
            f[: -len(".jsonl.gz")] for f in os.listdir(_VECTORS) if f.endswith(".jsonl.gz")
        ) if os.path.isdir(_VECTORS) else []
        only = os.environ.get("ENGINE_VECTORS", "")
        if only:
            names = [n for n in names if n in only.split(",")]
        for name in names:
            py_file = os.path.join(_HOOKS_DIR, "dashclaw_engine", name + ".py")
            if not os.path.exists(py_file):
                continue  # mirror not written yet
            mod = importlib.import_module("dashclaw_engine." + name)
            bad = []
            total = 0
            with gzip.open(os.path.join(_VECTORS, name + ".jsonl.gz"), "rt", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    row = json.loads(line)
                    total += 1
                    try:
                        got = _plain(getattr(mod, row["fn"])(*_with_deps(row["args"])))
                    except Exception as err:  # report as a mismatch, keep going
                        got = {"__error__": type(err).__name__ + ": " + str(err)}
                    if got != row["out"]:
                        bad.append((row["fn"], row["args"], row["out"], got))
            with self.subTest(module=name):
                self.assertGreater(total, 0, name + ": vector file is empty")
                if bad:
                    fn, args, want, got = bad[0]
                    self.fail(
                        "%s: %d of %d vectors differ. First: %s(%s)\n  want %s\n  got  %s"
                        % (name, len(bad), total, fn, json.dumps(args)[:400], json.dumps(want)[:600], json.dumps(got)[:600])
                    )


if __name__ == "__main__":
    unittest.main()
