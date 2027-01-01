"""A stub DashClaw server and hook runners shared by the subprocess tests.

Not a test file. The stub answers from a table the test fills in and keeps every
request, so a test can say both what the hook decided and what it asked for.
"""

import json
import os
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
API_KEY = "oc_live_stub_key_that_must_never_be_printed"
NODE = shutil.which("node")


class StubServer:
    """`routes` maps "METHOD /path" (no query) to (status, body) or to a list of
    them, answered in order with the last one repeating, or to a function of the
    request body that returns one. A str body is sent raw."""

    def __init__(self, routes=None):
        self.routes = {"GET /api/health": (200, {"mode": "live"})}
        self.routes.update(routes or {})
        self.requests = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _answer(self):
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length) if length else b""
                stub.requests.append({
                    "method": self.command, "target": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": json.loads(raw) if raw else None,
                })
                path = self.path.split("?", 1)[0]
                if path.startswith("http://"):  # absolute form: we are the proxy
                    path = "/" + path.split("/", 3)[3]
                answer = stub.routes.get(self.command + " " + path, (404, {"error": "no route"}))
                if isinstance(answer, list):
                    answer = answer.pop(0) if len(answer) > 1 else answer[0]
                if callable(answer):
                    answer = answer(stub.requests[-1]["body"])
                status, body = answer
                data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.send_header("connection", "close")
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PATCH = _answer

            def do_CONNECT(self):
                stub.requests.append({"method": "CONNECT", "target": self.path, "headers": {}, "body": None})
                self.send_error(403)

            def log_message(self, *args):
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self._server.server_address[1]
        self.url = "http://127.0.0.1:%d" % self.port
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def close(self):
        self._server.shutdown()
        self._server.server_close()

    def sent(self, method, path):
        return [r for r in self.requests if r["method"] == method and r["target"].split("?", 1)[0].endswith(path)]


def hook_env(home, base_url, **overrides):
    """A clean environment: no DashClaw, proxy or .env settings leak in."""
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("DASHCLAW_") and not k.lower().endswith("_proxy")
           and not k.startswith("GIT_")}
    env.update({
        "DASHCLAW_DISABLE_DOTENV": "1",
        "HOME": home, "USERPROFILE": home, "TMPDIR": home, "TEMP": home, "TMP": home,
        "DASHCLAW_WORKSPACE": home,
        "DASHCLAW_BASE_URL": base_url, "DASHCLAW_API_KEY": API_KEY,
        "DASHCLAW_AGENT_ID": "test-agent", "DASHCLAW_GUARD_TIMEOUT": "5",
    })
    for key, value in overrides.items():
        if value is None:
            env.pop(key, None)
        else:
            env[key] = value
    return env


def payload(command="ls", tool="Bash", tool_input=None, **extra):
    data = {
        "hook_event_name": "PreToolUse", "tool_name": tool,
        "tool_input": tool_input if tool_input is not None else {"command": command},
        "tool_use_id": "toolu_1", "session_id": "session-1",
    }
    data.update(extra)
    return data


def run_python_hook(env, data, script="dashclaw_pretool.py", cwd=None):
    return _run([sys.executable, os.path.join(HOOKS_DIR, script)], env, data, cwd)


def path_without_python(home):
    """A PATH holding node and nothing else, which is what a machine without
    Python looks like to the launcher."""
    bin_dir = os.path.join(home, "bin")
    os.makedirs(bin_dir, exist_ok=True)
    link = os.path.join(bin_dir, os.path.basename(NODE))
    if not os.path.lexists(link):
        os.symlink(os.path.realpath(NODE), link)
    return bin_dir


def run_node_hook(env, data, script="dashclaw_pretool.py", hooks_dir=HOOKS_DIR, cwd=None):
    env = dict(env)
    env.setdefault("NODE_PATH", "")
    env["PATH"] = env.pop("TEST_PATH", None) or path_without_python(env["HOME"])
    return _run([NODE, os.path.join(hooks_dir, "run_hook.cjs"), script], env, data, cwd)


def _run(command, env, data, cwd):
    raw = data if isinstance(data, (bytes, str)) else json.dumps(data)
    return subprocess.run(
        command, input=raw.encode() if isinstance(raw, str) else raw, env=env,
        cwd=cwd or env["HOME"], capture_output=True, timeout=60,
    )
