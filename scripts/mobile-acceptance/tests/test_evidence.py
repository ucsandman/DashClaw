import json
import tempfile
import unittest
from pathlib import Path

import support
from assertions import CaseFailed, Recorder
from evidence import DuplicateRunId, EvidenceBundle, build_outcome, decide_status
from redaction import Redactor


class Outcome(unittest.TestCase):
    def test_exact_fields(self):
        outcome = build_outcome(support.RUN_ID, "completed", "fine", 12, "artifacts/x", needs_review=False, error=None)
        self.assertEqual(list(outcome), ["task_id", "status", "summary", "cost_usd", "duration_ms", "artifacts", "needs_review", "error"])
        self.assertEqual(outcome["task_id"], support.RUN_ID)
        with self.assertRaises(ValueError):
            build_outcome(support.RUN_ID, "great", "", 0, "", needs_review=False, error=None)

    def test_status_never_flatters(self):
        def status(**changes):
            base = dict(cancelled=False, failed_required=0, cases_failed=0, cases_skipped=0, cases_passed=3, evidence_ok=True)
            return decide_status(**{**base, **changes})
        self.assertEqual(status(), "completed")
        self.assertEqual(status(cases_skipped=1), "partial")
        self.assertEqual(status(cases_failed=1, failed_required=1), "partial")
        self.assertEqual(status(cases_failed=1, cases_passed=0), "failed")
        self.assertEqual(status(evidence_ok=False), "failed")
        self.assertEqual(status(cancelled=True, evidence_ok=False), "cancelled")


class Bundle(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def bundle(self):
        return EvidenceBundle(self.root, support.RUN_ID, Redactor(["hunter2hunter2"]), self.root)

    def test_a_run_id_is_used_once(self):
        self.bundle()
        with self.assertRaises(DuplicateRunId):
            self.bundle()

    def test_what_is_written_is_redacted_and_whole(self):
        bundle = self.bundle()
        self.assertIn("outcome.json", bundle.verify())
        recorder = Recorder("case")
        with recorder.check("one", "x", "fixture") as a:
            a.observed = {"said": "hunter2hunter2", "when": Path("not json")}
            a.passed = True
        bundle.event("started", note="hunter2hunter2")
        bundle.write_assertions(recorder.records)
        bundle.write_report("hunter2hunter2")
        bundle.write_outcome({"error": "hunter2hunter2"})
        self.assertEqual(bundle.verify(), [])
        for file in bundle.dir.iterdir():
            if file.is_file():
                self.assertNotIn("hunter2hunter2", file.read_text(encoding="utf-8"), file.name)
        record = json.loads((bundle.dir / "assertions.json").read_text(encoding="utf-8"))[0]
        for key in ("name", "status", "expected", "observed", "started_at", "duration_ms", "artifact_refs"):
            self.assertIn(key, record)

    def test_a_missing_file_is_a_problem(self):
        bundle = self.bundle()
        bundle.write_outcome({"a": 1})
        self.assertEqual(bundle.verify(["outcome.json", "report.md"]), ["report.md"])


class Checks(unittest.TestCase):
    def test_a_check_that_never_says_passed_has_failed(self):
        recorder = Recorder("case")
        with recorder.check("forgotten", 1, "fixture", fatal=False):
            pass
        self.assertEqual(recorder.records[0].status, "failed")
        self.assertFalse(recorder.ok)

    def test_an_error_inside_a_check_is_a_failure_even_after_passed_was_set(self):
        recorder = Recorder("case")
        with self.assertRaises(CaseFailed) as caught, recorder.check("breaks", 1, "backend_pending") as a:
            a.passed = True
            raise RuntimeError("boom")
        self.assertEqual(caught.exception.boundary, "backend_pending")
        self.assertIn("boom", str(recorder.records[0].observed))

    def test_ctrl_c_is_not_swallowed(self):
        with self.assertRaises(KeyboardInterrupt), Recorder("case").check("x", 1, "fixture", fatal=False):
            raise KeyboardInterrupt


if __name__ == "__main__":
    unittest.main()
