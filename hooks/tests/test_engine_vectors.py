"""Cross language vectors for the effect engine.

Every file hooks/tests/vectors/<module>.jsonl.gz holds (gzipped) lines {"fn", "args", "out"} written by
`npx tsx scripts/engine-vectors.ts <module>` from the TypeScript reference. The Python mirror
hooks/dashclaw_engine/<module>.py must return the same `out` for the same `args`.

hooks/dashclaw_engine/PORTED.json names, for every mirrored TypeScript file, the git blob hash of
the version that was ported. After porting a change (and only then) write the new hashes with
`python3 hooks/tests/test_engine_vectors.py --ported <module> [<module> ...]`.
"""

import gzip
import hashlib
import importlib
import json
import os
import sys
import unittest

_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _HOOKS_DIR)

_VECTORS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vectors")

_ENGINE_PY = os.path.join(_HOOKS_DIR, "dashclaw_engine")
_ENGINE_TS = os.path.join(os.path.dirname(_HOOKS_DIR), "app", "lib", "engine")
_PORTED = os.path.join(_ENGINE_PY, "PORTED.json")
# Python files that do not follow their TypeScript file yet: cli.py waits for index.py.
_NOT_PORTED_YET = ["cli"]


def _blob_hash(path):
    """What `git hash-object` prints. CRLF from a Windows checkout counts as LF."""
    with open(path, "rb") as fh:
        data = fh.read().replace(b"\r\n", b"\n")
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _read_ported():
    with open(_PORTED, encoding="utf-8") as fh:
        return json.load(fh)


def _write_ported(names):
    ported = _read_ported() if os.path.exists(_PORTED) else {}
    for name in names:
        ported[name + ".ts"] = _blob_hash(os.path.join(_ENGINE_TS, *(name + ".ts").split("/")))
    with open(_PORTED, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(ported, fh, indent=2, sort_keys=True)
        fh.write("\n")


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

    @unittest.skipUnless(os.path.isdir(_ENGINE_TS), "the TypeScript sources are not in this copy")
    def test_ported_versions(self):
        ported = _read_ported()
        for file, want in sorted(ported.items()):
            with self.subTest(file=file):
                ts_file = os.path.join(_ENGINE_TS, *file.split("/"))
                self.assertTrue(os.path.exists(ts_file), file + " is in PORTED.json but no longer exists")
                name = file[: -len(".ts")]
                self.assertEqual(
                    _blob_hash(ts_file), want,
                    "app/lib/engine/%s changed after it was ported. Port the change to hooks/dashclaw_engine/%s.py, "
                    "regenerate its vectors, then run: python3 hooks/tests/test_engine_vectors.py --ported %s"
                    % (file, name, name),
                )

    @unittest.skipUnless(os.path.isdir(_ENGINE_TS), "the TypeScript sources are not in this copy")
    def test_every_mirror_is_listed(self):
        ported = _read_ported()
        for root, _dirs, files in os.walk(_ENGINE_PY):
            for f in sorted(files):
                if not f.endswith(".py"):
                    continue
                name = os.path.relpath(os.path.join(root, f), _ENGINE_PY)[: -len(".py")].replace(os.sep, "/")
                if name in _NOT_PORTED_YET:
                    continue
                if os.path.exists(os.path.join(_ENGINE_TS, *(name + ".ts").split("/"))):
                    with self.subTest(module=name):
                        self.assertIn(name + ".ts", ported, name + ".py mirrors a TypeScript file but is not in PORTED.json")


if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[1] == "--ported":
        _write_ported(sys.argv[2:])
    else:
        unittest.main()
