"""The SideTap driver without SideTap: selection, the single tap, and failing closed."""
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from support import screen
import sidetap_driver
from drivers import DriverError, DriverUnavailable
from sidetap_driver import SideTapDriver, call_sidetap, cards_with, pick_control

MARKER = "MA-abcdef12-001"


class Selection(unittest.TestCase):
    def test_the_marker_selects_the_card_not_its_place_on_screen(self):
        cards = cards_with(screen("queue-two-cards"), MARKER)
        self.assertEqual(len(cards), 1)
        self.assertEqual((cards[0]["allow_controls"], cards[0]["deny_controls"]), (["Allow action act_1"], ["Deny action act_1"]))
        self.assertEqual(cards[0]["agent"], "test-mobile-acceptance-abcdef12")

    def test_no_card_is_no_card(self):
        self.assertEqual(cards_with(screen("queue-one-card"), "MA-abcdef12-002"), [])

    def test_a_control_must_be_the_only_one_with_its_name(self):
        self.assertEqual(pick_control(screen("queue-two-cards"), "Allow action act_1")["y"], 550)
        for name, label, kind in (("queue-ambiguous", "Allow action act_1", "selector_ambiguous"), ("queue-one-card", "Allow", "control_not_found"),
                                  ("queue-one-card", "Allow action act_11", "control_not_found")):
            with self.subTest(label=label), self.assertRaises(DriverError) as caught:
                pick_control(screen(name), label)
            self.assertEqual(caught.exception.kind, kind)


class Phone:
    """Answers operations from a fixture screen and remembers the taps."""

    def __init__(self, name, fail_on_tap=False):
        self.elements = screen(name)
        self.fail_on_tap = fail_on_tap
        self.taps = []

    def __call__(self, operation, arguments):
        if operation == "ocr":
            return {"elements": self.elements}
        if operation == "tap_text":
            self.taps.append(arguments["text"])
            if self.fail_on_tap:
                raise DriverError("timeout", "no answer")
            self.elements = [e for e in self.elements if "act_1" not in e["text"] and MARKER not in e["text"]]
            return {"tapped": True}
        return {"found": True}


class Tapping(unittest.TestCase):
    def test_one_tap_on_the_exact_control(self):
        phone = Phone("queue-two-cards")
        result = SideTapDriver("http://localhost", env={}, call=phone).decide_on_card(MARKER, "act_1", "allow")
        self.assertEqual(phone.taps, ["Allow action act_1"])
        self.assertTrue(result["ui_confirmed"])
        self.assertIsNone(result["http_status"], "a phone cannot know the HTTP status, so none is claimed")

    def test_an_ambiguous_tap_is_never_repeated(self):
        phone = Phone("queue-one-card", fail_on_tap=True)
        driver = SideTapDriver("http://localhost", env={}, call=phone)
        for kind in ("timeout", "decision_already_submitted"):
            with self.assertRaises(DriverError) as caught:
                driver.decide_on_card(MARKER, "act_1", "allow")
            self.assertEqual(caught.exception.kind, kind)
        self.assertEqual(len(phone.taps), 1)

    def test_two_matching_cards_mean_no_tap(self):
        phone = Phone("queue-ambiguous")
        with self.assertRaises(DriverError) as caught:
            SideTapDriver("http://localhost", env={}, call=phone).decide_on_card(MARKER, "act_1", "allow")
        self.assertEqual((caught.exception.kind, phone.taps), ("selector_ambiguous", []))


class FailingClosed(unittest.TestCase):
    def test_without_sidetap_the_doctor_names_the_binary_and_start_refuses(self):
        driver = SideTapDriver("http://localhost", env={"PATH": ""})
        checks = driver.doctor()
        self.assertEqual(checks[0].name, "binary")
        self.assertFalse(any(c.ok for c in checks))
        with self.assertRaises(DriverUnavailable) as caught:
            driver.start(Path("."))
        self.assertIn("SIDETAP_BIN", caught.exception.message)

    def test_the_stop_file_ends_everything(self):
        with tempfile.TemporaryDirectory() as home:
            Path(home, ".state").mkdir()
            Path(home, ".state", "STOP").touch()
            phone = Phone("queue-one-card")
            driver = SideTapDriver("http://localhost", env={"SIDETAP_HOME": home}, call=phone)
            with self.assertRaises(DriverError) as caught:
                driver.decide_on_card(MARKER, "act_1", "allow")
            self.assertEqual((caught.exception.kind, phone.taps), ("stopped", []))
            self.assertFalse(next(c for c in driver.doctor() if c.name == "not_stopped").ok)

    def test_a_locked_phone_is_named(self):
        with tempfile.TemporaryDirectory() as home:
            driver = SideTapDriver("http://localhost", env={"SIDETAP_HOME": home},
                                   call=lambda *_: {"device": {"name": "phone", "connected": True, "unlocked": False}, "viewer_approved": True})
            self.assertEqual(next(c.name for c in driver.doctor() if not c.ok), "device_unlocked")

    def test_an_unknown_answer_is_never_read_as_success(self):
        for stdout in ("", "done", "[]", '{"success": true}', '{"ok": "yes"}'):
            done = subprocess.CompletedProcess([], 0, stdout, "")
            with self.subTest(stdout=stdout), mock.patch.object(sidetap_driver.subprocess, "run", return_value=done), self.assertRaises(DriverUnavailable):
                call_sidetap("sidetap", "tap_text", {})


if __name__ == "__main__":
    unittest.main()
