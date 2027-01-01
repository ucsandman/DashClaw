"""A request to a DashClaw server on this machine never goes to a proxy.

Company machines set HTTP_PROXY and HTTPS_PROXY for everything. urllib then sent
http://localhost:3000 to the proxy, which cannot reach the user's own machine,
so every guard call failed. Each behaviour is checked for the Python hook and
for the Node fallback, because both must read the environment the same way.
"""

import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from hook_stub import NODE, StubServer, hook_env, payload, run_node_hook, run_python_hook  # noqa: E402
from dashclaw_agent_intel import http_client  # noqa: E402

DEAD_PROXY = "http://127.0.0.1:1"
ALLOW = {"POST /api/guard": (200, {"decision": "allow", "recorded": True, "action_id": "act_1"})}


class LoopbackProxyTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = temp.name

    def runners(self):
        yield "python", run_python_hook
        if NODE and os.name != "nt":
            yield "node", run_node_hook

    def stub(self, routes):
        server = StubServer(routes)
        self.addCleanup(server.close)
        return server

    def test_a_loopback_guard_call_ignores_a_dead_proxy(self):
        for name, run in self.runners():
            for host in ("localhost", "127.0.0.1"):
                with self.subTest(runner=name, host=host):
                    server = self.stub(ALLOW)
                    done = run(hook_env(self.home, "http://%s:%d" % (host, server.port),
                                        HTTP_PROXY=DEAD_PROXY, http_proxy=DEAD_PROXY,
                                        HTTPS_PROXY=DEAD_PROXY, https_proxy=DEAD_PROXY), payload())
                    self.assertEqual(done.returncode, 0, done.stderr.decode())
                    self.assertEqual(len(server.sent("POST", "/api/guard")), 1)

    def test_another_host_still_goes_to_the_proxy(self):
        for name, run in self.runners():
            with self.subTest(runner=name):
                proxy = self.stub(ALLOW)
                done = run(hook_env(self.home, "http://dashclaw.example.invalid", HTTP_PROXY=proxy.url), payload())
                self.assertEqual(done.returncode, 0, done.stderr.decode())
                guard = proxy.sent("POST", "/api/guard")
                self.assertEqual([r["target"] for r in guard],
                                 ["http://dashclaw.example.invalid/api/guard?record=true"])

    def test_a_slow_health_probe_does_not_send_a_proxied_server_to_the_preflight(self):
        # The direct connection the preflight opens does not exist behind a
        # proxy, so it called a reachable server unreachable and blocked.
        proxy = self.stub({**ALLOW, "GET /api/health": (503, {})})
        done = run_python_hook(hook_env(self.home, "http://dashclaw.example.invalid", HTTP_PROXY=proxy.url), payload())
        self.assertEqual(done.returncode, 0, done.stderr.decode())

    def test_an_https_server_is_reached_through_connect(self):
        for name, run in self.runners():
            with self.subTest(runner=name):
                proxy = self.stub({})
                done = run(hook_env(self.home, "https://dashclaw.example.invalid", HTTPS_PROXY=proxy.url), payload())
                self.assertEqual(done.returncode, 2)  # this proxy refuses the tunnel
                self.assertIn("dashclaw.example.invalid:443",
                              [r["target"] for r in proxy.requests if r["method"] == "CONNECT"])

    def test_no_proxy_is_honoured_for_another_host(self):
        for name, run in self.runners():
            with self.subTest(runner=name):
                proxy = self.stub(ALLOW)
                done = run(hook_env(self.home, "http://dashclaw.example.invalid", HTTP_PROXY=proxy.url,
                                    NO_PROXY="other.test, .example.invalid"), payload())
                self.assertEqual(done.returncode, 2)
                self.assertEqual(proxy.requests, [])


class LoopbackUrlTests(unittest.TestCase):
    def test_which_urls_are_this_machine(self):
        for url in ("http://localhost:3000", "http://LOCALHOST", "https://localhost/x", "http://127.0.0.1:3000",
                    "http://127.8.9.10", "http://[::1]:3000/api"):
            self.assertTrue(http_client.is_loopback_url(url), url)
        for url in ("http://localhost.evil.test", "http://127.0.0.1.evil.test", "http://10.0.0.1", "http://evil.test/?localhost",
                    "http://localhost@evil.test", "http://[::2]", "", None):
            self.assertFalse(http_client.is_loopback_url(url), url)

    def test_the_environment_still_decides_for_other_hosts(self):
        with mock.patch.dict(os.environ, {"http_proxy": DEAD_PROXY, "no_proxy": "inside.test"}, clear=True):
            self.assertTrue(http_client.uses_proxy("http://outside.test"))
            self.assertFalse(http_client.uses_proxy("http://inside.test"))
            self.assertFalse(http_client.uses_proxy("https://outside.test"))
            self.assertFalse(http_client.uses_proxy("http://localhost:3000"))


if __name__ == "__main__":
    unittest.main()
