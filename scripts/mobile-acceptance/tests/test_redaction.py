import json
import unittest

import support  # noqa: F401
from redaction import MARK, Redactor


class Redaction(unittest.TestCase):
    def test_known_secrets_go_wherever_they_appear(self):
        out = Redactor(["super-secret-value"]).text("key=super-secret-value and again super-secret-value")
        self.assertNotIn("super-secret-value", out)

    def test_link_tokens_keep_six_characters(self):
        out = Redactor().text("open http://localhost:3210/approve?link=dcl1.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB now")
        self.assertIn("link=dcl1.A…", out)
        self.assertNotIn("AAAAAAA", out)
        self.assertNotIn("BBBB", out)

    def test_a_link_token_behind_the_hash_goes_too(self):
        for asked in ("link=1", "link=1&d=allow"):
            with self.subTest(asked=asked):
                out = Redactor().text(f"open http://localhost:3210/approve?{asked}#dcl1.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB now")
                self.assertNotIn("AAAA", out)
                self.assertNotIn("BBBB", out)
                self.assertTrue(out.endswith(" now"))

    def test_patterns(self):
        for raw, leak in {
            "Authorization: Bearer abcdefghijklmnop": "abcdefghijklmnop",
            "https://api.telegram.org/bot123456:AAEabcdefghi/sendMessage": "AAEabcdefghi",
            "v0=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef": "0123456789abcdef",
            "call +15005550101": "+15005550101",
            "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJl": "c2lnbmF0dXJl",
        }.items():
            with self.subTest(raw=raw):
                self.assertNotIn(leak, Redactor().text(raw))

    def test_a_phone_number_keeps_its_last_four(self):
        self.assertEqual(Redactor().text("+15005550101"), "+•••0101")

    def test_secret_keys_inside_records(self):
        record = {"headers": {"x-api-key": "short", "Cookie": "a=b"}, "nested": [{"password": "p"}], "status": "running", "token_left_address_bar": True}
        out = Redactor().data(record)
        self.assertEqual(out["headers"], {"x-api-key": MARK, "Cookie": MARK})
        self.assertEqual(out["nested"][0]["password"], MARK)
        self.assertEqual((out["status"], out["token_left_address_bar"]), ("running", True))
        self.assertEqual(record["headers"]["Cookie"], "a=b", "the original is left alone")
        json.dumps(out)


if __name__ == "__main__":
    unittest.main()
