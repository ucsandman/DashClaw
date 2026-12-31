"""The reader that turns a job log back into a result file."""

import base64
import gzip
import hashlib
import unittest

from guardrank.tools.result_from_log import extract


def log(name, body, digest=None):
    data = base64.b64encode(gzip.compress(body)).decode()
    lines = [f"GUARDRANK-FILE {name}"] + ["GUARDRANK-DATA " + data[i:i + 40] for i in range(0, len(data), 40)]
    lines.append("GUARDRANK-END " + (digest or hashlib.sha256(body).hexdigest()))
    return "\n".join("2026-12-29T22:00:00.1234567Z " + line for line in ["other output"] + lines)


class ResultFromLog(unittest.TestCase):
    def test_round_trip(self):
        body = b'{"summary": {"score": 1.0}}\n' * 50
        self.assertEqual(list(extract(log("a-guard.json", body))), [("a-guard.json", body)])

    def test_a_changed_body_is_refused(self):
        with self.assertRaises(ValueError):
            list(extract(log("a-guard.json", b"{}", "0" * 64)))

    def test_a_path_is_refused(self):
        with self.assertRaises(ValueError):
            list(extract(log("../a.json", b"{}")))


if __name__ == "__main__":
    unittest.main()
