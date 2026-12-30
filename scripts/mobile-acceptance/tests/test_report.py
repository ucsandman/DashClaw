"""The summary file and the command line's own rules."""
import contextlib
import io
import unittest

import support
import cli
from assertions import AssertionRecord
from config import CHANNELS, ConfigError
from flows_matrix import negative_cases, summarize_samples
from report import build_latest
from runner import CaseResult, Shot


def result(channel, kind, status="pass"):
    records = [] if status == "pass" else [AssertionRecord("wrong", "failed", 1, 2, "", 0)]
    return CaseResult(f"{channel}-{kind}", channel, kind, status, records, [], 1, shots=[Shot("artifacts/x.png", "caption", channel)])


class Latest(support.RunCase):
    def test_the_exact_shape(self):
        self.run_.results = [result("slack", k) for k in ("allow", "deny", "expiry", "elsewhere", "negative:replay", "strict:high_risk")]
        self.run_.metrics = {"channels": {"slack": {"delivery_ms": {"median": 5, "samples": [5]}, "resolve_ms": {"median": 9, "samples": [9]}, "failures": []}}}
        latest = build_latest(self.run_)
        self.assertEqual(list(latest), ["ranAt", "runId", "channels", "screenshots"])
        self.assertEqual(set(latest["channels"]), set(CHANNELS))
        self.assertEqual(latest["channels"]["slack"], {
            "allow": "pass", "deny": "pass", "expiry": "pass", "elsewhere": "pass", "negative": {"replay": "pass"}, "strict": {"high_risk": "pass"},
            "deliveryMs": {"median": 5, "samples": [5]}, "resolveMs": {"median": 9, "samples": [9]}, "failures": []})
        self.assertEqual(set(latest["screenshots"][0]), {"channel", "file", "caption"})

    def test_verdicts_are_readable_and_free_text_is_redacted(self):
        self.run_.redactor.add("hunter2hunter2")
        bad = CaseResult("slack-bad_signature", "slack", "negative:bad_signature", "fail", [], [], 1, boundary="fixture", reason="saw hunter2hunter2")
        self.run_.results = [bad, result("push", "negative:api_key_subscribe")]
        latest = build_latest(self.run_)["channels"]
        self.assertEqual((latest["slack"]["negative"], latest["push"]["negative"]), ({"bad_signature": "fail"}, {"api_key_subscribe": "pass"}))
        self.assertNotIn("hunter2hunter2", str(latest))

    def test_not_run_and_skipped_are_never_a_pass(self):
        self.run_.results = [result("slack", "allow", "skipped")]
        latest = build_latest(self.run_)["channels"]
        self.assertEqual((latest["slack"]["allow"], latest["slack"]["deny"], latest["push"]["allow"]), ("fail", "fail", "fail"))
        self.assertIn("push-allow: not run", latest["push"]["failures"])

    def test_one_failed_case_fails_its_cell(self):
        self.run_.results = [result("sms", "allow"), result("sms", "allow", "fail")]
        self.assertEqual(build_latest(self.run_)["channels"]["sms"]["allow"], "fail")


class Attacks(unittest.TestCase):
    def test_every_channel_faces_a_stranger_a_forgery_and_a_replay(self):
        for channel in CHANNELS:
            with self.subTest(channel=channel):
                self.assertLessEqual({"intruder", "bad_signature", "replay"}, set(negative_cases(channel)))

    def test_old_requests_are_an_attack_wherever_the_provider_gives_a_way_to_tell(self):
        self.assertEqual({c for c in CHANNELS if "stale" not in negative_cases(c)}, {"telegram", "push"})


class CommandLine(unittest.TestCase):
    def test_lists(self):
        self.assertEqual(cli.pick(None, CHANNELS, ["x"], "channel"), ["x"])
        self.assertEqual(cli.pick("sms, slack", CHANNELS, [], "channel"), ["slack", "sms"])
        self.assertEqual(cli.pick("none", CHANNELS, ["x"], "channel"), [])
        with self.assertRaises(ConfigError):
            cli.pick("fax", CHANNELS, [], "channel")

    def refused(self, *argv):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            code = cli.main(list(argv))
        return code, err.getvalue()

    def test_production_is_refused_before_anything_is_contacted(self):
        for scenario in ("approval-happy-path", "denial-path", "matrix", "latency", "demo-approval", "teardown"):
            with self.subTest(scenario=scenario):
                code, said = self.refused(scenario, "--target", "https://dashclaw.io")
                self.assertEqual(code, cli.EXIT_REFUSED)
                self.assertIn("localhost", said)

    def test_the_matrix_needs_the_emulator_driver(self):
        code, said = self.refused("matrix", "--driver", "sidetap")
        self.assertEqual(code, cli.EXIT_REFUSED)
        self.assertIn("emulator driver", said)

    def test_a_value_left_behind_by_a_swallowed_option_stops_the_run(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
            cli.main(["matrix", "slack"])
        self.assertEqual(caught.exception.code, 2)

    def test_samples(self):
        self.assertIsNone(summarize_samples([])["median"])
        self.assertEqual(summarize_samples([30, 10, 20])["median"], 20)


if __name__ == "__main__":
    unittest.main()
