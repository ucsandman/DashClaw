"""How the harness reads DashClaw's answers."""
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

import support  # noqa: F401
import dashclaw_client
from checks import decision_lines, says, stored_actor
from dashclaw_client import ContractError, DashClawClient, Response, Unreachable, parse_action
from fixture import parse_time_ms


class Parsing(unittest.TestCase):
    def test_an_action_needs_an_id_and_a_status(self):
        self.assertEqual(parse_action({"action": {"action_id": "a", "status": "running"}}, "x")["status"], "running")
        for body in (None, [], {}, {"action": None}, {"action": {"action_id": "a"}}, {"action": {"action_id": 1, "status": "x"}}):
            with self.subTest(body=body), self.assertRaises(ContractError):
                parse_action(body, "x")

    def test_decision_lines(self):
        action = {"reasoning": "why\n[HITL Decision: DENY by email:a***@example.com]\n[HITL Decision: ALLOW by operator]"}
        self.assertEqual([tuple(x) for x in decision_lines(action)], [("DENY", "email:a***@example.com"), ("ALLOW", "operator")])
        self.assertEqual(decision_lines({"reasoning": None}), [])

    def test_personal_ids_are_expected_masked(self):
        self.assertEqual(stored_actor("sms:+15005550102"), "sms:*0102")
        self.assertEqual(stored_actor("email:ada.approver@example.com"), "email:a***@example.com")
        self.assertEqual(stored_actor("slack:U0AEA8A649A"), "slack:U0AEA8A649A")

    def test_small_readers(self):
        self.assertTrue(says("Resolved. denied by x", ("Denied",)))
        self.assertFalse(says(None, ("Denied",)))
        self.assertEqual(parse_time_ms("1970-01-01T00:00:01.500Z"), 1500)
        self.assertIsNone(parse_time_ms("soon"))


class DropsEverything(BaseHTTPRequestHandler):
    """Reads the request, then hangs up without an answer: the ambiguous network failure."""
    seen: list[str] = []

    def _drop(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        DropsEverything.seen.append(self.command)
        self.connection.close()

    do_GET = do_POST = _drop

    def log_message(self, *_args):
        pass


class Retries(unittest.TestCase):
    def setUp(self):
        DropsEverything.seen = []
        self.server = HTTPServer(("127.0.0.1", 0), DropsEverything)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.client = DashClawClient(f"http://127.0.0.1:{self.server.server_port}", "key-for-tests")

    def test_a_decision_is_sent_once_even_when_no_answer_comes(self):
        with self.assertRaises(Unreachable):
            self.client.decide("act_1", "allow")
        self.assertEqual(DropsEverything.seen, ["POST"])

    def test_a_read_is_tried_again(self):
        with mock.patch.object(dashclaw_client.time, "sleep"), self.assertRaises(Unreachable):
            self.client.get_action("act_1")
        self.assertEqual(DropsEverything.seen, ["GET"] * dashclaw_client.READ_RETRIES)

    def test_an_unknown_decision_is_never_sent(self):
        with self.assertRaises(ValueError):
            self.client.decide("act_1", "maybe")
        self.assertEqual(DropsEverything.seen, [])


class Shapes(unittest.TestCase):
    def test_a_wrong_shape_is_a_contract_error_with_the_status(self):
        client = DashClawClient("http://localhost:1", None)
        with mock.patch.object(dashclaw_client, "http_json", return_value=Response(200, {"items": []}, "{}")):
            with self.assertRaises(ContractError) as caught:
                client.list_pending()
        self.assertEqual(caught.exception.status, 200)


if __name__ == "__main__":
    unittest.main()
