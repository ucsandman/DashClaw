"""Runs the shipped PreToolUse hook as Claude Code does, against a local guard.

Uses only the Python standard library.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class HookCase(unittest.TestCase):
    # Folder of the hook under test, and what the guard answers.
    hooks_dir = HOOKS_DIR
    reply = {}

    @classmethod
    def setUpClass(cls):
        cls.requests = []

        class Handler(BaseHTTPRequestHandler):
            def _answer(self, body):
                cls.requests.append((self.path.partition("?")[0], body))
                raw = json.dumps(dict({"decision": "allow", "action_id": "act_test", "mode": "production"},
                                      **cls.reply)).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                self._answer(None)

            def do_POST(self):
                self._answer(json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0)))))

            do_PATCH = do_POST

            def log_message(self, fmt, *args):
                pass

        cls.server = HTTPServer(("127.0.0.1", 0), Handler)
        cls.url = "http://127.0.0.1:%d" % cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def setUp(self):
        del self.requests[:]
        # A fresh temp folder per test: the demo check caches its probe there, and
        # a cached probe would hide a call that asks the network too early.
        self.tmp = tempfile.mkdtemp(prefix="dashclaw-every-tool-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def run_hook(self, tool, tool_input=None, cwd=None, **env_overrides):
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("DASHCLAW_")}
        env.update({"DASHCLAW_DISABLE_DOTENV": "1", "DASHCLAW_BASE_URL": self.url, "DASHCLAW_API_KEY": "k",
                    "HOME": self.tmp, "USERPROFILE": self.tmp,
                    "TMPDIR": self.tmp, "TEMP": self.tmp, "TMP": self.tmp})
        env.update(env_overrides)
        proc = subprocess.run(
            [sys.executable, os.path.join(self.hooks_dir, "dashclaw_pretool.py")],
            input=json.dumps({"tool_name": tool, "tool_input": {"x": "y"} if tool_input is None else tool_input,
                              "tool_use_id": "toolu_every", "session_id": "s", "cwd": cwd or self.tmp}).encode("utf-8"),
            capture_output=True, env=env, timeout=60,
        )
        return proc.returncode, proc.stdout.decode("utf-8"), proc.stderr.decode("utf-8", errors="replace")

    def guard_bodies(self):
        return [body for path, body in self.requests if path == "/api/guard"]
