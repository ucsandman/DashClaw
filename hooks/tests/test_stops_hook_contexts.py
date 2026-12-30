"""Pins the hook half of the public /stops pages.

app/lib/stops/hook-contexts.generated.json stores, for every literal tool call
in the /stops catalog, the guard context the PreToolUse hook built for it. The
server half (__tests__/unit/stops-verdicts.test.js) recomputes every verdict
from those stored contexts. This test closes the loop: it rebuilds every
context from the stored literal with the real hook code and compares.

If this fails after a change to the hook's classification, the pages would be
showing a verdict the hook no longer leads to. Run `npm run stops:generate`,
read the diff of hook-contexts.generated.json, and commit it.
"""

import json
import os
import subprocess
import sys
import unittest

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
_HELPER = os.path.join(_REPO_ROOT, "scripts", "stops", "hook_contexts.py")
_STORED = os.path.join(_REPO_ROOT, "app", "lib", "stops", "hook-contexts.generated.json")
_REGENERATE = "Run `npm run stops:generate` and commit hook-contexts.generated.json."


def _load_stored():
    with open(_STORED, "r", encoding="utf-8") as handle:
        return json.load(handle)


def _recompute(stored):
    """Run the helper in its own process. The hook reads its configuration
    into module constants at import time, so a clean interpreter is the only
    way to get the reference environment regardless of what other tests in
    this run have already imported."""
    payload = [
        {"id": run_id, "tool": run["tool"], "input": run["input"]}
        for run_id, run in sorted(stored["runs"].items())
    ]
    result = subprocess.run(
        [sys.executable, "-B", _HELPER],
        input=json.dumps(payload).encode("utf-8"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=_REPO_ROOT,
        timeout=300,
    )
    if result.returncode != 0:
        raise AssertionError(
            "hook_contexts.py failed: " + result.stderr.decode("utf-8", "replace")[-2000:]
        )
    return json.loads(result.stdout.decode("utf-8"))


def _strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)


@unittest.skipIf(
    os.name == "nt",
    "The stored hook contexts are pinned on POSIX. The hook normalises file "
    "paths with the host path rules, so they are compared in CI and on "
    "Linux or macOS only.",
)
class TestStopsHookContexts(unittest.TestCase):
    maxDiff = None

    @classmethod
    def setUpClass(cls):
        cls.stored = _load_stored()
        cls.recomputed = _recompute(cls.stored)

    def test_catalog_is_not_empty(self):
        self.assertGreater(len(self.stored["runs"]), 0)

    def test_reference_environment_is_the_stored_one(self):
        self.assertEqual(
            self.recomputed["referenceEnv"],
            self.stored["referenceEnv"],
            "The reference environment changed. " + _REGENERATE,
        )

    def test_every_run_reaches_the_guard(self):
        for run_id in sorted(self.stored["runs"]):
            with self.subTest(run=run_id):
                built = self.recomputed["contexts"][run_id]
                self.assertTrue(
                    built["governed"],
                    "The hook no longer sends this tool call to the guard, so "
                    "the stored verdicts for it describe nothing. " + _REGENERATE,
                )

    def test_every_hook_context_matches_the_stored_one(self):
        for run_id, run in sorted(self.stored["runs"].items()):
            with self.subTest(run=run_id):
                built = self.recomputed["contexts"][run_id]
                self.assertEqual(
                    built.get("context"),
                    run["context"],
                    "The hook now builds a different guard context for this "
                    "literal tool call. " + _REGENERATE,
                )

    def test_stored_contexts_carry_the_literal_they_were_built_from(self):
        """A context that does not carry its own command or path could be
        paired with the wrong literal without anything noticing."""
        for run_id, run in sorted(self.stored["runs"].items()):
            with self.subTest(run=run_id):
                literal = run["input"].get("command") or run["input"].get("file_path")
                self.assertTrue(literal, "every run has a command or a file_path")
                self.assertTrue(
                    any(literal in text for text in _strings(run["context"])),
                    "the stored context does not contain its literal",
                )


if __name__ == "__main__":
    unittest.main()
