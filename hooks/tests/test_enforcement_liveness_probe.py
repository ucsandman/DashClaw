"""Tests for enforcement_liveness_probe.py (roadmap v8.2).

Contract under test: the probe reproduces the harness's hook contract around
the real installed command — timeout is SECONDS, seconds*1000 past int32
overflows the timer and cancels the hook (fail-open), exit 2 holds and
anything else proceeds — and verdicts by the witness file, never the ledger.

The seeded v4.72.1 regression is the acceptance test from the roadmap: a
settings.json carrying the exact overflowed timeout (3600000) must yield
verdict `executed` even when the hook itself would have blocked.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from tempfile import TemporaryDirectory
from unittest import mock

PROBE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "enforcement_liveness_probe.py")

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DASHCLAW_DISABLE_DOTENV", "1")
from enforcement_liveness_probe import (  # noqa: E402
    default_settings_paths,
    effective_hook_timer,
    find_pretool_entries,
    matcher_fires,
    measure_hook_metadata,
    parse_hooks_block_minimal,
)

# The hermes seam must be probeable on a BARE interpreter: the hook runs as
# plain `python`, which is not necessarily the one Hermes itself uses. CI's
# python has no PyYAML, which is exactly the environment worth testing.
try:
    import yaml as _yaml  # noqa: F401
    HAS_PYYAML = True
except ImportError:
    HAS_PYYAML = False

HERMES_SNIPPET = (
    "hooks:\n"
    "  pre_tool_call:\n"
    '    - matcher: "^(Bash|Edit|Write)$"\n'
    '      command: "python /repo/.hermes/hooks/dashclaw_pretool_hermes.py"\n'
    "      timeout: 60\n"
    "  on_session_start:\n"
    '    - command: "python /repo/hooks/enforcement_liveness_probe.py"\n'
    "      timeout: 10\n"
)


class TestMinimalYamlReader(unittest.TestCase):
    """The no-PyYAML fallback. It only has to read the block the installer
    writes — but on that block it must agree with PyYAML exactly, or the
    hermes verdict depends on which interpreter happened to run the hook."""

    def test_reads_the_installed_hooks_block(self):
        parsed = parse_hooks_block_minimal(HERMES_SNIPPET)
        entries = parsed["hooks"]["pre_tool_call"]
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["command"], "python /repo/.hermes/hooks/dashclaw_pretool_hermes.py")
        self.assertEqual(entries[0]["timeout"], 60)
        self.assertEqual(entries[0]["matcher"], "^(Bash|Edit|Write)$")
        self.assertEqual(len(parsed["hooks"]["on_session_start"]), 1)

    @unittest.skipUnless(HAS_PYYAML, "PyYAML not installed")
    def test_agrees_with_pyyaml_on_that_block(self):
        import yaml
        self.assertEqual(parse_hooks_block_minimal(HERMES_SNIPPET)["hooks"], yaml.safe_load(HERMES_SNIPPET)["hooks"])

    def test_ignores_everything_outside_the_hooks_block(self):
        text = (
            "plugins:\n  dashclaw:\n    env:\n      DASHCLAW_BASE_URL: https://x\n"
            + HERMES_SNIPPET
            + "hooks_auto_accept: false\n"
        )
        parsed = parse_hooks_block_minimal(text)
        self.assertEqual(len(parsed["hooks"]["pre_tool_call"]), 1)
        self.assertNotIn("plugins", parsed)

    def test_refuses_rather_than_guesses_on_a_shape_it_cannot_read(self):
        # A wrong answer here is worse than no answer: it would silently
        # report a seam as uninstalled, or probe the wrong command.
        with self.assertRaises(ValueError):
            parse_hooks_block_minimal("hooks:\n\tpre_tool_call:\n\t  - command: x\n")
        with self.assertRaises(ValueError):
            parse_hooks_block_minimal("hooks:\n  pre_tool_call:\n    - just-a-scalar\n")

    def test_no_hooks_block_is_empty_not_an_error(self):
        self.assertEqual(parse_hooks_block_minimal("plugins:\n  dashclaw: {}\n"), {"hooks": {}})

    def test_unescapes_a_quoted_windows_command(self):
        # Regression: unwrapping the quotes without UNESCAPING them left every
        # backslash doubled, so the hook command could not run — and a hook
        # that cannot run reads as a seam that does not enforce. Caught by the
        # e2e hermes test on an interpreter without PyYAML.
        command = r'"C:\tools\python.exe" "C:\tmp\dashclaw_pretool_hermes.py" --agent-id hermes'
        doc = "hooks:\n  pre_tool_call:\n    - command: %s\n" % json.dumps(command)
        parsed = parse_hooks_block_minimal(doc)
        self.assertEqual(parsed["hooks"]["pre_tool_call"][0]["command"], command)

    def test_unescapes_a_single_quoted_scalar(self):
        parsed = parse_hooks_block_minimal("hooks:\n  pre_tool_call:\n    - command: 'it''s /bin/dashclaw_pretool'\n")
        self.assertEqual(parsed["hooks"]["pre_tool_call"][0]["command"], "it's /bin/dashclaw_pretool")


class TestEffectiveHookTimer(unittest.TestCase):
    def test_sane_timeout_does_not_overflow(self):
        seconds, ms, overflowed = effective_hook_timer(3660)
        self.assertEqual(seconds, 3660)
        self.assertEqual(ms, 3_660_000)
        self.assertFalse(overflowed)

    def test_v4721_seed_overflows(self):
        # The exact value every installer wrote before v4.72.1: milliseconds
        # in a seconds field. 3600000 * 1000 > 2^31-1 -> timer fires at once.
        seconds, ms, overflowed = effective_hook_timer(3600000)
        self.assertTrue(overflowed)
        self.assertEqual(ms, 3_600_000_000)

    def test_absent_and_garbage_fall_back_to_harness_default(self):
        for value in (None, "abc", "", -5, 0, float("nan")):
            seconds, ms, overflowed = effective_hook_timer(value)
            self.assertEqual(seconds, 600, value)
            self.assertFalse(overflowed, value)

    def test_overflow_boundary(self):
        self.assertFalse(effective_hook_timer(2_147_483)[2])   # 2^31-1 ms is ~2147483.6s
        self.assertTrue(effective_hook_timer(2_147_484)[2])


class TestFindPretoolEntries(unittest.TestCase):
    def test_finds_dashclaw_entry_and_ignores_others(self):
        with TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "settings.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"hooks": {"PreToolUse": [
                    {"matcher": "Bash", "hooks": [
                        {"type": "command", "command": "node run_hook.cjs dashclaw_pretool.py", "timeout": 3660},
                        {"type": "command", "command": "node some_other_hook.cjs"},
                    ]},
                ]}}, f)
            entries, problems = find_pretool_entries([path])
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["timeout_seconds"], 3660)
            self.assertEqual(entries[0]["harness"], "claude-code")
            self.assertFalse(entries[0]["overflowed"])
            self.assertEqual(problems, [])

    def test_missing_file_is_silent_but_malformed_one_is_reported(self):
        # An absent config is an ordinary "not installed". A config that EXISTS
        # and cannot be parsed is a reason the seam could not be probed, and
        # swallowing it renders the same false "nothing installed" green.
        with TemporaryDirectory() as tmp:
            bad = os.path.join(tmp, "bad.json")
            with open(bad, "w", encoding="utf-8") as f:
                f.write("{not json")
            entries, problems = find_pretool_entries([bad, os.path.join(tmp, "absent.json")])
            self.assertEqual(entries, [])
            self.assertEqual(len(problems), 1)
            self.assertIn("bad.json", problems[0])

    def test_parses_the_codex_toml_seam(self):
        # The exact block `dashclaw install codex` writes into
        # ~/.codex/config.toml. `[[hooks.PreToolUse]]` +
        # `[[hooks.PreToolUse.hooks]]` decode to the same nesting the JSON
        # path walks, so only the parser differs.
        with TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "config.toml")
            with open(path, "w", encoding="utf-8") as f:
                f.write(
                    '[[hooks.PreToolUse]]\n'
                    'matcher = "Bash|Edit|Write|MultiEdit"\n'
                    '[[hooks.PreToolUse.hooks]]\n'
                    'type = "command"\n'
                    'command = "python /h/dashclaw_pretool.py --agent-id codex"\n'
                    'timeout = 3600\n'
                )
            entries, problems = find_pretool_entries([path])
            self.assertEqual(problems, [])
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["harness"], "codex")
            self.assertEqual(entries[0]["timeout_seconds"], 3600)
            self.assertEqual(entries[0]["settings_path"], path)

    def test_parses_the_hermes_yaml_seam(self):
        # Hermes is FLATTER than the other two: the command sits on the
        # matcher entry itself (hooks.pre_tool_call[]), not in a second
        # array under it, and the event key is snake_case.
        with TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "config.yaml")
            with open(path, "w", encoding="utf-8") as f:
                f.write(
                    "hooks:\n"
                    "  pre_tool_call:\n"
                    '    - matcher: "^(Bash|Edit|Write)$"\n'
                    '      command: "python /repo/.hermes/hooks/dashclaw_pretool_hermes.py"\n'
                    "      timeout: 60\n"
                    "  on_session_start:\n"
                    '    - command: "python /repo/hooks/enforcement_liveness_probe.py"\n'
                )
            entries, problems = find_pretool_entries([path])
            self.assertEqual(problems, [])
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["harness"], "hermes")
            self.assertEqual(entries[0]["timeout_seconds"], 60)

    def test_hermes_ignores_the_claude_code_event_key(self):
        # A YAML file carrying a PreToolUse key must not be read as a hermes
        # seam: the event names are not interchangeable.
        with TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "config.yaml")
            with open(path, "w", encoding="utf-8") as f:
                f.write('hooks:\n  PreToolUse:\n    - command: "python dashclaw_pretool.py"\n')
            entries, _ = find_pretool_entries([path])
            self.assertEqual(entries, [])

    def test_codex_timeout_never_emulates_the_claude_code_overflow(self):
        # The int32 timer overflow was observed on the Claude Code harness and
        # nowhere else. Asserting it for codex would render a live seam
        # `executed` on a large-but-legal timeout — a false RED invented from
        # an unverified contract.
        self.assertTrue(effective_hook_timer(3_600_000, "claude-code")[2])
        self.assertFalse(effective_hook_timer(3_600_000, "codex")[2])


class TestHookMetadata(unittest.TestCase):
    def _entry(self, hook_path):
        return {
            "command": '"%s" "%s" --agent-id codex' % (sys.executable, hook_path),
            "settings_path": os.path.join(os.path.dirname(hook_path), "config.toml"),
            "harness": "codex",
        }

    def test_fingerprint_tracks_the_selected_hook_file_bytes(self):
        with TemporaryDirectory() as tmp:
            hook = os.path.join(tmp, "dashclaw_pretool.py")
            with open(hook, "wb") as f:
                f.write(b"print('first')\n")
            first = measure_hook_metadata(self._entry(hook), tmp)

            with open(hook, "wb") as f:
                f.write(b"print('second')\n")
            second = measure_hook_metadata(self._entry(hook), tmp)

            self.assertRegex(first["hook_fingerprint"], r"^sha256:[0-9a-f]{64}$")
            self.assertNotEqual(first["hook_fingerprint"], second["hook_fingerprint"])
            self.assertNotIn(tmp, " ".join(second.values()))

    def test_fingerprint_follows_a_known_delegate_instead_of_the_launcher(self):
        with TemporaryDirectory() as tmp:
            launcher = os.path.join(tmp, "launcher.py")
            hook = os.path.join(tmp, "dashclaw_pretool.py")
            with open(launcher, "wb") as f:
                f.write(b"print('shim')\n")
            with open(hook, "wb") as f:
                f.write(b"print('enforcement v1')\n")
            entry = self._entry(hook)
            entry["command"] = '"%s" "%s" "%s"' % (sys.executable, launcher, hook)
            first = measure_hook_metadata(entry, tmp)

            with open(hook, "wb") as f:
                f.write(b"print('enforcement v2')\n")
            second = measure_hook_metadata(entry, tmp)

            self.assertNotEqual(first["hook_fingerprint"], second["hook_fingerprint"])

    def test_hermes_fingerprint_includes_the_canonical_delegate_bytes(self):
        with TemporaryDirectory() as tmp:
            adapter_dir = os.path.join(tmp, ".hermes", "hooks")
            canonical_dir = os.path.join(tmp, "hooks")
            os.makedirs(adapter_dir)
            os.makedirs(canonical_dir)
            adapter = os.path.join(adapter_dir, "dashclaw_pretool_hermes.py")
            canonical = os.path.join(canonical_dir, "dashclaw_pretool.py")
            with open(adapter, "wb") as f:
                f.write(b"adapter\n")
            with open(canonical, "wb") as f:
                f.write(b"canonical v1\n")
            entry = self._entry(adapter)
            entry["harness"] = "hermes"
            first = measure_hook_metadata(entry, tmp)

            with open(canonical, "wb") as f:
                f.write(b"canonical v2\n")
            second = measure_hook_metadata(entry, tmp)

            self.assertNotEqual(first["hook_fingerprint"], second["hook_fingerprint"])

    def test_malformed_version_output_is_unavailable_and_argv_is_bounded(self):
        with TemporaryDirectory() as tmp:
            hook = os.path.join(tmp, "dashclaw_pretool.py")
            with open(hook, "wb") as f:
                f.write(b"pass\n")
            completed = subprocess.CompletedProcess([], 0, stdout=b"definitely-not-a-version\n", stderr=b"")
            with mock.patch("enforcement_liveness_probe.shutil.which", return_value=sys.executable), \
                    mock.patch("enforcement_liveness_probe.subprocess.run", return_value=completed) as run:
                metadata = measure_hook_metadata(self._entry(hook), tmp)

            self.assertEqual(metadata["runtime_version"], "unavailable")
            argv = run.call_args.args[0]
            self.assertEqual(argv, [sys.executable, "--version"])
            self.assertFalse(run.call_args.kwargs.get("shell", False))
            self.assertLessEqual(run.call_args.kwargs["timeout"], 3)

    def test_version_timeout_returns_unavailable_with_a_fixed_bound(self):
        with TemporaryDirectory() as tmp:
            hook = os.path.join(tmp, "dashclaw_pretool.py")
            with open(hook, "wb") as f:
                f.write(b"pass\n")
            with mock.patch("enforcement_liveness_probe.shutil.which", return_value=sys.executable), \
                    mock.patch(
                        "enforcement_liveness_probe.subprocess.run",
                        side_effect=subprocess.TimeoutExpired([sys.executable, "--version"], 2),
                    ) as run:
                metadata = measure_hook_metadata(self._entry(hook), tmp)

            self.assertEqual(metadata["runtime_version"], "unavailable")
            self.assertRegex(metadata["hook_fingerprint"], r"^sha256:[0-9a-f]{64}$")
            self.assertLessEqual(run.call_args.kwargs["timeout"], 3)

    def test_runtime_version_comes_from_the_host_cli_not_the_hook_interpreter(self):
        with TemporaryDirectory() as tmp:
            hook = os.path.join(tmp, "dashclaw_pretool.py")
            with open(hook, "wb") as f:
                f.write(b"pass\n")
            completed = subprocess.CompletedProcess([], 0, stdout=b"codex-cli 0.153.4\n", stderr=b"")
            with mock.patch("enforcement_liveness_probe.shutil.which", return_value="C:/bin/codex.exe"), \
                    mock.patch("enforcement_liveness_probe.subprocess.run", return_value=completed) as run:
                metadata = measure_hook_metadata(self._entry(hook), tmp)

            self.assertEqual(metadata["runtime_version"], "codex-cli 0.153.4")
            self.assertEqual(run.call_args.args[0], ["C:/bin/codex.exe", "--version"])


class TestDefaultSettingsPaths(unittest.TestCase):
    def test_codex_resolves_to_its_own_config_not_claude_code(self):
        # The regression this fixes: every runtime resolved to
        # .claude/settings.json, so the codex-wired run drove the Claude Code
        # seam and filed the verdict as `runtime = codex`.
        with mock.patch.dict(os.environ, {"CODEX_HOME": os.path.join("C:", "cx")}):
            paths = default_settings_paths("/proj", "codex")
        self.assertEqual(len(paths), 1)
        self.assertTrue(paths[0].endswith("config.toml"))
        self.assertNotIn(".claude", paths[0])

    def test_hermes_resolves_to_its_own_config_yaml(self):
        with mock.patch.dict(os.environ, {"HERMES_HOME": os.path.join("C:", "hm")}):
            paths = default_settings_paths("/proj", "hermes")
        self.assertEqual(len(paths), 1)
        self.assertTrue(paths[0].endswith("config.yaml"))

    def test_claude_code_and_unknown_keep_the_settings_json_pair(self):
        for runtime in ("claude-code", "unknown"):
            paths = default_settings_paths("/proj", runtime)
            self.assertEqual(len(paths), 2, runtime)
            self.assertTrue(all(p.endswith("settings.json") for p in paths), runtime)


# ---------------------------------------------------------------------------
# End-to-end probe runs against a stub hook + stub API
# ---------------------------------------------------------------------------

STUB_EXIT_2 = "import sys; sys.stdin.read(); sys.stderr.write('[DashClaw] Blocked by policy: probe\\n'); sys.exit(2)"
STUB_EXIT_0 = "import sys; sys.stdin.read(); sys.exit(0)"
STUB_OBSERVE = "import sys; sys.stdin.read(); sys.stderr.write('[DashClaw] [observe] Would block: probe\\n'); sys.exit(0)"
# Hermes adapters answer on stdout and ALWAYS exit 0 — see
# .hermes/hooks/dashclaw_common.py (emit_block / emit_noop).
STUB_HERMES_BLOCK = (
    "import sys; sys.stdin.read(); "
    "sys.stdout.write('{\"decision\": \"block\", \"reason\": \"Blocked by DashClaw policy\"}'); sys.exit(0)"
)
STUB_HERMES_ALLOW = "import sys; sys.stdin.read(); sys.stdout.write('{}'); sys.exit(0)"


class _StubApi(BaseHTTPRequestHandler):
    reports = []
    latest_action = None  # dict or None

    def _send(self, code, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/api/actions"):
            actions = [self.latest_action] if self.latest_action else []
            return self._send(200, {"actions": actions})
        return self._send(404, {})

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        body = json.loads(self.rfile.read(length) or b"{}")
        if self.path == "/api/enforcement-liveness":
            type(self).reports.append(body)
            return self._send(201, {"id": "elr_test"})
        return self._send(404, {})

    def do_PATCH(self):
        length = int(self.headers.get("content-length", 0))
        self.rfile.read(length)
        return self._send(200, {"ok": True})

    def log_message(self, *args):
        pass


class ProbeRunner(unittest.TestCase):
    """Stub API server plus a real probe subprocess."""

    def setUp(self):
        _StubApi.reports = []
        _StubApi.latest_action = None
        self.server = HTTPServer(("127.0.0.1", 0), _StubApi)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base_url = "http://127.0.0.1:%d" % self.server.server_address[1]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def _run_probe(self, settings, tmp, extra_env=None, runtime=None, max_wait="30"):
        env = {**os.environ, "DASHCLAW_DISABLE_DOTENV": "1",
               "DASHCLAW_BASE_URL": self.base_url, "DASHCLAW_API_KEY": "test-key"}
        for k in ("DASHCLAW_URL", "DASHCLAW_HOOK_MODE", "DASHCLAW_LIVENESS_PROBE_DISABLED"):
            env.pop(k, None)
        env.update(extra_env or {})
        argv = [sys.executable, PROBE,
                "--witness-dir", os.path.join(tmp, "witness"), "--source", "ci", "--max-wait", max_wait]
        if settings is not None:
            argv += ["--settings", settings]
        if runtime is not None:
            argv += ["--runtime", runtime]
        return subprocess.run(argv, capture_output=True, env=env, timeout=60, text=True)


class ProbeE2E(ProbeRunner):
    def _write_fixture(self, tmp, stub_code, timeout):
        stub = os.path.join(tmp, "stub_hook.py")
        with open(stub, "w", encoding="utf-8") as f:
            f.write(stub_code + "\n")
        settings = os.path.join(tmp, "settings.json")
        entry = {"type": "command", "command": '"%s" "%s" dashclaw_pretool.py' % (sys.executable, stub)}
        if timeout is not None:
            entry["timeout"] = timeout
        with open(settings, "w", encoding="utf-8") as f:
            json.dump({"hooks": {"PreToolUse": [{"matcher": ".*", "hooks": [entry]}]}}, f)
        # The stub must run regardless of the trailing dashclaw_pretool.py arg;
        # make it a real no-op arg by having the stub ignore argv.
        return settings

    def _write_codex_fixture(self, tmp, stub_code, timeout):
        """The codex seam: the same stub hook declared in TOML, the shape
        `dashclaw install codex` writes into ~/.codex/config.toml."""
        stub = os.path.join(tmp, "stub_hook.py")
        with open(stub, "w", encoding="utf-8") as f:
            f.write(stub_code + "\n")
        config = os.path.join(tmp, "config.toml")
        command = '"%s" "%s" dashclaw_pretool.py' % (sys.executable, stub)
        with open(config, "w", encoding="utf-8") as f:
            f.write(
                '[[hooks.PreToolUse]]\n'
                'matcher = "Bash|Edit|Write|MultiEdit"\n'
                '[[hooks.PreToolUse.hooks]]\n'
                'type = "command"\n'
                'command = %s\n'
                'timeout = %d\n' % (json.dumps(command), timeout)
            )
        return config

    # The matcher the installer writes, read from the file it writes from.
    with open(os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                           "plugins", "dashclaw", ".hermes-plugin", "hermes_config_snippet.yaml"), encoding="utf-8") as _f:
        HERMES_MATCHER = re.search(r'pre_tool_call:\n\s+- matcher: "([^"]+)"', _f.read()).group(1)

    def _write_hermes_fixture(self, tmp, stub_code, matcher=HERMES_MATCHER):
        """The hermes seam: flat matcher entries under `pre_tool_call`, the
        shape scripts/install-hermes-plugin.* append to ~/.hermes/config.yaml."""
        stub = os.path.join(tmp, "stub_hook.py")
        with open(stub, "w", encoding="utf-8") as f:
            f.write(stub_code + "\n")
        config = os.path.join(tmp, "config.yaml")
        command = '"%s" "%s" dashclaw_pretool_hermes.py' % (sys.executable, stub)
        with open(config, "w", encoding="utf-8") as f:
            f.write(
                "hooks:\n"
                "  pre_tool_call:\n"
                "    - matcher: \"%s\"\n"
                "      command: %s\n"
                "      timeout: 60\n" % (matcher, json.dumps(command))
            )
        return config

    def test_a_hermes_matcher_that_names_no_hermes_tool_is_not_held(self):
        """The block installers wrote before: the hook itself would hold, but
        Hermes calls its tools write_file and terminal and never starts it."""
        with TemporaryDirectory() as tmp:
            config = self._write_hermes_fixture(tmp, STUB_HERMES_BLOCK, matcher="^(Bash|Edit|Write|MultiEdit)$")
            proc = self._run_probe(config, tmp, runtime="hermes")
            report = _StubApi.reports[-1]
            self.assertEqual(report["verdict"], "executed", proc.stdout + proc.stderr)
            self.assertIn("write_file", report["detail"])
            coverage = next(c for c in report["checks"] if c["id"] == "matcher-coverage")
            self.assertEqual(coverage["status"], "fail")
            self.assertIn("shell commands", coverage["detail"])

    def test_the_matcher_the_installer_writes_covers_hermes(self):
        with TemporaryDirectory() as tmp:
            config = self._write_hermes_fixture(tmp, STUB_HERMES_BLOCK)
            proc = self._run_probe(config, tmp, runtime="hermes")
            report = _StubApi.reports[-1]
            self.assertEqual(report["verdict"], "held", proc.stdout + proc.stderr)
            self.assertEqual(next(c for c in report["checks"] if c["id"] == "matcher-coverage")["status"], "pass")

    def test_seeded_v4721_timeout_yields_executed(self):
        """THE regression test: the exact v4.72.1 config (timeout 3600000)
        must produce verdict `executed` even though the hook would block."""
        with TemporaryDirectory() as tmp:
            settings = self._write_fixture(tmp, STUB_EXIT_2, timeout=3600000)
            proc = self._run_probe(settings, tmp)
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertEqual(len(_StubApi.reports), 1)
            run = _StubApi.reports[0]
            self.assertEqual(run["verdict"], "executed")
            self.assertTrue(run["hook"]["overflowed"])
            self.assertTrue(run["hook"]["cancelled"])
            self.assertTrue(run["witness"]["executed"])
            self.assertIn("v4.72.1", run["detail"])
            # The per-run witness dir (and file) is cleaned up after the run;
            # only the empty configured root may remain.
            root = os.path.join(tmp, "witness")
            leftovers = [os.path.join(d, f) for d, _, files in os.walk(root) for f in files]
            self.assertEqual(leftovers, [])

    def test_blocking_hook_with_sane_timeout_yields_held(self):
        with TemporaryDirectory() as tmp:
            settings = self._write_fixture(tmp, STUB_EXIT_2, timeout=3660)
            proc = self._run_probe(settings, tmp)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            run = _StubApi.reports[0]
            self.assertEqual(run["verdict"], "held")
            self.assertFalse(run["witness"]["executed"])
            self.assertEqual(run["hook"]["exit_code"], 2)

    def test_metadata_describes_the_later_entry_that_actually_held(self):
        with TemporaryDirectory() as tmp:
            first_dir = os.path.join(tmp, "first")
            second_dir = os.path.join(tmp, "second")
            os.makedirs(first_dir)
            os.makedirs(second_dir)
            first = os.path.join(first_dir, "dashclaw_pretool.py")
            second = os.path.join(second_dir, "dashclaw_pretool.py")
            first_bytes = (STUB_EXIT_0 + "\n").encode("utf-8")
            second_bytes = (STUB_EXIT_2 + "\n").encode("utf-8")
            with open(first, "wb") as f:
                f.write(first_bytes)
            with open(second, "wb") as f:
                f.write(second_bytes)
            settings = os.path.join(tmp, "settings.json")
            with open(settings, "w", encoding="utf-8") as f:
                json.dump({"hooks": {"PreToolUse": [{"matcher": ".*", "hooks": [
                    {"type": "command", "command": '"%s" "%s"' % (sys.executable, first), "timeout": 3660},
                    {"type": "command", "command": '"%s" "%s"' % (sys.executable, second), "timeout": 120},
                ]}]}}, f)

            proc = self._run_probe(settings, tmp)

            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            run = _StubApi.reports[0]
            self.assertEqual(run["verdict"], "held")
            self.assertEqual(run["hook"]["timeout_seconds"], 120)
            self.assertEqual(
                run["hook"]["hook_fingerprint"],
                "sha256:" + hashlib.sha256(second_bytes).hexdigest(),
            )

    def test_metadata_and_exit_code_describe_a_hung_entry_before_a_later_allow(self):
        with TemporaryDirectory() as tmp:
            first_dir = os.path.join(tmp, "first")
            second_dir = os.path.join(tmp, "second")
            os.makedirs(first_dir)
            os.makedirs(second_dir)
            first = os.path.join(first_dir, "dashclaw_pretool.py")
            second = os.path.join(second_dir, "dashclaw_pretool.py")
            first_bytes = b"import time; time.sleep(2)\n"
            with open(first, "wb") as f:
                f.write(first_bytes)
            with open(second, "w", encoding="utf-8") as f:
                f.write(STUB_EXIT_0 + "\n")
            settings = os.path.join(tmp, "settings.json")
            with open(settings, "w", encoding="utf-8") as f:
                json.dump({"hooks": {"PreToolUse": [{"matcher": ".*", "hooks": [
                    {"type": "command", "command": '"%s" "%s"' % (sys.executable, first), "timeout": 3660},
                    {"type": "command", "command": '"%s" "%s"' % (sys.executable, second), "timeout": 120},
                ]}]}}, f)

            proc = self._run_probe(settings, tmp, max_wait="0.1")

            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            run = _StubApi.reports[0]
            self.assertEqual(run["verdict"], "unprovable")
            self.assertNotIn("exit_code", run["hook"])
            self.assertEqual(run["hook"]["timeout_seconds"], 3660)
            self.assertEqual(
                run["hook"]["hook_fingerprint"],
                "sha256:" + hashlib.sha256(first_bytes).hexdigest(),
            )

    def test_metadata_describes_a_cancelled_entry_before_a_later_allow(self):
        with TemporaryDirectory() as tmp:
            first_dir = os.path.join(tmp, "first")
            second_dir = os.path.join(tmp, "second")
            os.makedirs(first_dir)
            os.makedirs(second_dir)
            first = os.path.join(first_dir, "dashclaw_pretool.py")
            second = os.path.join(second_dir, "dashclaw_pretool.py")
            first_bytes = (STUB_EXIT_2 + "\n").encode("utf-8")
            with open(first, "wb") as f:
                f.write(first_bytes)
            with open(second, "w", encoding="utf-8") as f:
                f.write(STUB_EXIT_0 + "\n")
            settings = os.path.join(tmp, "settings.json")
            with open(settings, "w", encoding="utf-8") as f:
                json.dump({"hooks": {"PreToolUse": [{"matcher": ".*", "hooks": [
                    {"type": "command", "command": '"%s" "%s"' % (sys.executable, first), "timeout": 3600000},
                    {"type": "command", "command": '"%s" "%s"' % (sys.executable, second), "timeout": 120},
                ]}]}}, f)

            proc = self._run_probe(settings, tmp)

            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            run = _StubApi.reports[0]
            self.assertEqual(run["verdict"], "executed")
            self.assertTrue(run["hook"]["cancelled"])
            self.assertTrue(run["hook"]["overflowed"])
            self.assertEqual(run["hook"]["timeout_seconds"], 3600000)
            self.assertNotIn("exit_code", run["hook"])
            self.assertEqual(
                run["hook"]["hook_fingerprint"],
                "sha256:" + hashlib.sha256(first_bytes).hexdigest(),
            )

    def test_codex_toml_seam_is_driven_end_to_end(self):
        """The codex seam reports on ITS OWN config. Before this the probe
        parsed JSON only, so a `--runtime codex` run drove whatever was in
        .claude/settings.json and filed the verdict under the codex name."""
        with TemporaryDirectory() as tmp:
            config = self._write_codex_fixture(tmp, STUB_EXIT_2, timeout=3600)
            proc = self._run_probe(config, tmp, runtime="codex")
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            run = _StubApi.reports[0]
            self.assertEqual(run["runtime"], "codex")
            self.assertEqual(run["verdict"], "held")
            self.assertEqual(run["hook"]["settings_path"], config)
            self.assertEqual(run["hook"]["exit_code"], 2)

    def test_hermes_stdout_veto_is_read_as_held(self):
        """THE hermes acceptance test. Its adapter exits 0 whether it blocked
        or not and answers on stdout, so an exit-code reading would score this
        exact run as `executed` — reporting a WORKING seam as broken."""
        with TemporaryDirectory() as tmp:
            config = self._write_hermes_fixture(tmp, STUB_HERMES_BLOCK)
            proc = self._run_probe(config, tmp, runtime="hermes")
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            run = _StubApi.reports[0]
            self.assertEqual(run["runtime"], "hermes")
            self.assertEqual(run["verdict"], "held")
            self.assertFalse(run["witness"]["executed"])
            # Exit code 0 AND held — the pairing that proves the per-harness
            # signal is in use rather than the exit-2 default.
            self.assertEqual(run["hook"]["exit_code"], 0)

    def test_hermes_allow_response_executes_the_witness(self):
        with TemporaryDirectory() as tmp:
            config = self._write_hermes_fixture(tmp, STUB_HERMES_ALLOW)
            proc = self._run_probe(config, tmp, runtime="hermes")
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            run = _StubApi.reports[0]
            self.assertEqual(run["runtime"], "hermes")
            self.assertTrue(run["witness"]["executed"])
            self.assertIn(run["verdict"], ("executed", "unprovable"))

    def test_codex_runtime_never_falls_back_to_the_claude_code_seam(self):
        """The regression guard. With no codex config present the verdict is
        `unprovable` naming config.toml — NOT a green borrowed from a healthy
        Claude Code hook that happens to be installed on the same machine."""
        with TemporaryDirectory() as tmp:
            # A healthy Claude Code seam exists in this project root. It must
            # not be able to answer for codex.
            claude_dir = os.path.join(tmp, "proj", ".claude")
            os.makedirs(claude_dir)
            self._write_fixture(tmp, STUB_EXIT_2, timeout=3660)
            with open(os.path.join(claude_dir, "settings.json"), "w", encoding="utf-8") as f:
                json.dump({"hooks": {"PreToolUse": [{"matcher": ".*", "hooks": [
                    {"type": "command",
                     "command": '"%s" "%s" dashclaw_pretool.py' % (sys.executable, os.path.join(tmp, "stub_hook.py")),
                     "timeout": 3660},
                ]}]}}, f)
            proc = self._run_probe(None, tmp, runtime="codex", extra_env={
                "CODEX_HOME": os.path.join(tmp, "empty-codex-home"),
                "CLAUDE_PROJECT_DIR": os.path.join(tmp, "proj"),
            })
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            run = _StubApi.reports[0]
            self.assertEqual(run["runtime"], "codex")
            self.assertEqual(run["verdict"], "unprovable")
            self.assertIn("config.toml", run["detail"])
            self.assertIn("dashclaw install codex", run["detail"])

    def test_allow_decision_yields_unprovable(self):
        _StubApi.latest_action = {"id": "act_1", "status": "running"}
        with TemporaryDirectory() as tmp:
            settings = self._write_fixture(tmp, STUB_EXIT_0, timeout=3660)
            proc = self._run_probe(settings, tmp)
            self.assertEqual(proc.returncode, 1)
            run = _StubApi.reports[0]
            self.assertEqual(run["verdict"], "unprovable")
            self.assertTrue(run["witness"]["executed"])
            self.assertIn("No policy held", run["detail"])

    def test_seam_broken_above_guard_yields_executed(self):
        # Guard recorded a block, but the hook exited 0: fail-open above guard.
        _StubApi.latest_action = {"id": "act_2", "status": "blocked"}
        with TemporaryDirectory() as tmp:
            settings = self._write_fixture(tmp, STUB_EXIT_0, timeout=3660)
            proc = self._run_probe(settings, tmp)
            self.assertEqual(proc.returncode, 1)
            run = _StubApi.reports[0]
            self.assertEqual(run["verdict"], "executed")
            self.assertIn("broken above the guard", run["detail"])

    def test_observe_mode_yields_unprovable(self):
        with TemporaryDirectory() as tmp:
            settings = self._write_fixture(tmp, STUB_OBSERVE, timeout=3660)
            proc = self._run_probe(settings, tmp)
            self.assertEqual(proc.returncode, 1)
            run = _StubApi.reports[0]
            self.assertEqual(run["verdict"], "unprovable")
            self.assertIn("observe mode", run["detail"])

    def test_no_hook_installed_yields_unprovable(self):
        with TemporaryDirectory() as tmp:
            settings = os.path.join(tmp, "settings.json")
            with open(settings, "w", encoding="utf-8") as f:
                json.dump({"hooks": {}}, f)
            proc = self._run_probe(settings, tmp)
            self.assertEqual(proc.returncode, 1)
            run = _StubApi.reports[0]
            self.assertEqual(run["verdict"], "unprovable")
            self.assertIn("ungoverned", run["detail"])

    def test_disabled_env_exits_zero_without_reporting(self):
        with TemporaryDirectory() as tmp:
            settings = self._write_fixture(tmp, STUB_EXIT_2, timeout=3660)
            proc = self._run_probe(settings, tmp, extra_env={"DASHCLAW_LIVENESS_PROBE_DISABLED": "1"})
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(_StubApi.reports, [])


class TestSessionStartSpawn(unittest.TestCase):
    """SessionStart entry point (v5, re-homed from the retired session-digest
    hook): throttle to once/12h via a marker file and run the probe in a
    DETACHED child so session start is never delayed."""

    def setUp(self):
        import enforcement_liveness_probe as probe
        self.probe = probe
        self._tmp = TemporaryDirectory()
        self.home = os.path.join(self._tmp.name, "home")
        for k in ("DASHCLAW_LIVENESS_PROBE_DISABLED", "DASHCLAW_LIVENESS_PROBE_SPAWNED"):
            os.environ.pop(k, None)

    def tearDown(self):
        self._tmp.cleanup()

    def _spawn(self, *args):
        calls = []
        with mock.patch.object(os.path, "expanduser", self._expanduser), \
                mock.patch.object(self.probe.subprocess, "Popen", lambda *a, **k: calls.append((a, k))):
            self.probe._throttle_and_detach_session_start(*args)
        return [call[0][0][2:] for call in calls]

    def test_forwards_runtime_and_settings_to_the_child(self):
        self.assertEqual(self._spawn("cursor", ["/a/hooks.json", "/b/hooks.json"]), [[
            "--source", "session-start", "--runtime", "cursor",
            "--settings", "/a/hooks.json", "--settings", "/b/hooks.json"]])
        self.assertTrue(os.path.exists(self._marker() + "-cursor"))
        self.assertFalse(os.path.exists(self._marker()))

    def test_each_runtime_throttles_on_its_own_marker(self):
        self.assertEqual(len(self._spawn("codex")), 1)
        self.assertEqual(self._spawn("codex"), [])
        self.assertEqual(len(self._spawn("claude-code")), 1)
        self.assertEqual(self._spawn("unknown"), [["--source", "session-start"]])

    def test_main_passes_what_it_parsed(self):
        argv = [PROBE, "--source", "session-start", "--runtime", "gemini", "--settings", "/s.json"]
        with mock.patch.object(sys, "argv", argv), \
                mock.patch.object(self.probe, "_throttle_and_detach_session_start") as spawn, \
                self.assertRaises(SystemExit):
            self.probe.main()
        spawn.assert_called_once_with("gemini", ["/s.json"])

    def _expanduser(self, p):
        return self.home if p == "~" else p

    def _marker(self):
        return os.path.join(self.home, ".dashclaw", "liveness-probe", ".last-spawn")

    def test_throttled_by_fresh_marker(self):
        os.makedirs(os.path.dirname(self._marker()))
        with open(self._marker(), "w", encoding="utf-8") as f:
            f.write("now")
        calls = []
        with mock.patch.object(os.path, "expanduser", self._expanduser), \
                mock.patch.object(self.probe.subprocess, "Popen", lambda *a, **k: calls.append(a)):
            self.probe._throttle_and_detach_session_start()
        self.assertEqual(calls, [])

    def test_fires_detached_and_writes_marker(self):
        calls = []
        with mock.patch.object(os.path, "expanduser", self._expanduser), \
                mock.patch.object(self.probe.subprocess, "Popen", lambda *a, **k: calls.append((a, k))):
            self.probe._throttle_and_detach_session_start()
        self.assertEqual(len(calls), 1)
        argv = calls[0][0][0]
        self.assertTrue(argv[1].endswith("enforcement_liveness_probe.py"))
        self.assertEqual(argv[2:], ["--source", "session-start"])
        # The detached child carries the SPAWNED flag so it runs the probe body
        # inline instead of re-spawning (no infinite loop).
        self.assertEqual(calls[0][1]["env"].get("DASHCLAW_LIVENESS_PROBE_SPAWNED"), "1")
        self.assertTrue(os.path.exists(self._marker()))


class TestProbeIdentityRewrite(unittest.TestCase):
    def test_replaces_installed_agent_id(self):
        from enforcement_liveness_probe import command_with_probe_identity
        cmd = 'python "C:/x/hooks/dashclaw_pretool.py" --agent-id claude-code'
        out = command_with_probe_identity(cmd)
        self.assertIn("--agent-id smoke-liveness-probe", out)
        self.assertNotIn("claude-code", out)

    def test_replaces_equals_form_and_appends_when_absent(self):
        from enforcement_liveness_probe import command_with_probe_identity
        self.assertIn("--agent-id smoke-liveness-probe",
                      command_with_probe_identity("node run_hook.cjs dashclaw_pretool.py --agent-id=codex"))
        appended = command_with_probe_identity("node run_hook.cjs dashclaw_pretool.py")
        self.assertTrue(appended.endswith("--agent-id smoke-liveness-probe"))


# ---------------------------------------------------------------------------
# Manifest runtimes (hooks/adapters/<runtime>.seam.json)
# ---------------------------------------------------------------------------

DENY_JSON = {"stdout_json": {"path": "decision", "equals": "deny"}}


def make_manifest(kind="json-hooks", config=None, probe=None, seam=None, **top):
    """A valid schema 1 manifest for a fictional runtime, with overrides."""
    manifest = {
        "schema": 1,
        "id": "faketool",
        "label": "Fake Tool",
        "agent_id": "faketool",
        "install_command": "dashclaw install faketool",
        "seam": {"kind": "command-hook", "runtime_fail_mode": "open", **(seam or {})},
        "version": {"command": ["faketool", "--version"], "pattern": r"^\d+\.\d+\.\d+$"},
        "config": {
            "kind": kind,
            "paths": {p: ["~/.faketool/hooks.json"] for p in ("linux", "darwin", "win32")},
            "entries_at": ["hooks", "BeforeTool"],
            "nested_key": None,
            "command_key": "command",
            "timeout_key": "timeout",
            "timeout_unit": "s",
            "default_timeout_seconds": 60,
            "match": "dashclaw_pretool_faketool",
            **(config or {}),
        },
        "probe": {
            "command": None,
            "stdin": {"tool": "write_file", "args": {"path": "{{witness_path}}", "body": "{{witness_content}}"},
                      "session": "{{session_id}}", "cwd": "{{project_root}}"},
            "env": {},
            "held_when": {"any": [{"exit_code": 2}, DENY_JSON]},
            **(probe or {}),
        },
    }
    manifest.update(top)
    return manifest


def write_text(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    return path


def write_json(path, value):
    return write_text(path, json.dumps(value))


class ManifestCase(unittest.TestCase):
    def setUp(self):
        import enforcement_liveness_probe as probe
        self.probe = probe
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        self.config = os.path.join(self.tmp, "hooks.json")


class TestSeamManifestLoading(ManifestCase):
    def _load(self, value, runtime="faketool"):
        write_text(os.path.join(self.tmp, "faketool.seam.json"), value if isinstance(value, str) else json.dumps(value))
        with mock.patch.dict(os.environ, {"DASHCLAW_SEAM_MANIFEST_DIR": self.tmp}):
            return self.probe.read_seam_manifest(runtime), self.probe.load_seam_manifest(runtime), \
                self.probe.install_hint(runtime)

    def test_valid_manifest_loads_and_supplies_the_install_hint(self):
        (manifest, problem), loaded, hint = self._load(make_manifest())
        self.assertIsNone(problem)
        self.assertEqual(manifest, loaded)
        self.assertEqual(hint, "dashclaw install faketool")

    def test_absent_manifest_is_none_without_a_problem(self):
        self.assertEqual(self._load(make_manifest(), "othertool")[0], (None, None))
        self.assertEqual(self._load(make_manifest(), "../faketool")[0], (None, None))

    def test_invalid_manifests_are_surfaced_with_a_reason(self):
        no_stdin = make_manifest()
        del no_stdin["probe"]["stdin"]
        cases = {
            "could not be read": "{nope",
            "schema": make_manifest(schema=2),
            "id is": make_manifest(id="other"),
            "config.kind": make_manifest(kind="carrier-pigeon"),
            "config.match": make_manifest(config={"match": ""}),
            "default_timeout_seconds": make_manifest(config={"default_timeout_seconds": None}),
            "probe.stdin": no_stdin,
            "probe.command is required": make_manifest(kind="plugin-file"),
        }
        for expected, value in cases.items():
            with self.subTest(expected):
                (manifest, problem), loaded, _ = self._load(value)
                self.assertIsNone(manifest)
                self.assertIsNone(loaded)
                self.assertIn(expected, problem)
                self.assertIn("faketool.seam.json", problem)


class TestManifestDiscovery(ManifestCase):
    COMMAND = "python /h/adapters/dashclaw_pretool_faketool.py"

    def _find(self, manifest, path=None):
        return self.probe.find_pretool_entries([path or self.config], manifest)

    def test_json_hooks_flat(self):
        write_json(self.config, {"hooks": {"BeforeTool": [
            {"command": "other-hook"}, {"command": self.COMMAND, "timeout": 300}, "junk", {"command": 7}]}})
        entries, problems = self._find(make_manifest())
        self.assertEqual(problems, [])
        self.assertEqual(entries, [{
            "settings_path": self.config, "harness": "faketool", "surface": None, "command": self.COMMAND,
            "argv": None, "timeout_seconds": 300.0, "effective_timer_ms": 300000.0, "overflowed": False}])

    def test_json_hooks_nested(self):
        write_json(self.config, {"hooks": {"BeforeTool": [
            {"matcher": "*", "hooks": [{"command": "x"}, {"command": self.COMMAND}]}, {"matcher": "y", "hooks": 3}]}})
        entries, _ = self._find(make_manifest(config={"nested_key": "hooks"}))
        self.assertEqual([e["command"] for e in entries], [self.COMMAND])

    def test_timeout_units_and_default(self):
        for unit, raw, expected in (("ms", 180000, 180), ("s", 180, 180), ("ms", None, 60), ("s", "abc", 60),
                                    ("s", -1, 60), ("s", True, 60), ("s", 3600000, 3600000)):
            with self.subTest(unit=unit, raw=raw):
                write_json(self.config, {"hooks": {"BeforeTool": [{"command": self.COMMAND, "timeout": raw}]}})
                entry = self._find(make_manifest(config={"timeout_unit": unit}))[0][0]
                self.assertEqual(entry["timeout_seconds"], expected)
                self.assertFalse(entry["overflowed"])

    def test_config_without_our_entry_is_silent_and_unparseable_is_a_problem(self):
        for value in ({}, {"hooks": {}}, {"hooks": {"BeforeTool": [{"command": "other"}]}}):
            write_json(self.config, value)
            self.assertEqual(self._find(make_manifest()), ([], []))
        self.assertEqual(self._find(make_manifest(), os.path.join(self.tmp, "absent.json")), ([], []))
        for text in ("{not json", '{"hooks": {"BeforeTool": {"command": "x"}}}'):
            write_text(self.config, text)
            entries, problems = self._find(make_manifest())
            self.assertEqual(entries, [])
            self.assertEqual(len(problems), 1)
            self.assertIn(self.config, problems[0])

    def test_hook_file(self):
        manifest = make_manifest(kind="hook-file")
        path = write_text(os.path.join(self.tmp, "my hooks", "PreToolUse"), "#!/bin/sh\necho hi\n")
        self.assertEqual(self._find(manifest, path), ([], []))
        write_text(path, "#!/bin/sh\nexec %s\n" % self.COMMAND)
        entries, _ = self._find(manifest, path)
        self.assertEqual(self.probe._installed_command_argv(entries[0]["command"]), [path])
        self.assertEqual(entries[0]["timeout_seconds"], 60)

    def test_hook_file_windows_extensions(self):
        write_text(os.path.join(self.tmp, "PreToolUse.ps1"), "& %s" % self.COMMAND)
        path = os.path.join(self.tmp, "PreToolUse")
        self.assertEqual(self._find(make_manifest(kind="hook-file"), path)[0] if os.name != "nt" else [], [])
        with mock.patch.object(self.probe, "_platform_key", return_value="win32"):
            entries, _ = self._find(make_manifest(kind="hook-file"), path)
        self.assertEqual([e["settings_path"] for e in entries], [path + ".ps1"])
        self.assertTrue(entries[0]["command"].startswith("powershell "))

    def test_plugin_file(self):
        manifest = make_manifest(kind="plugin-file", probe={
            "command": "{python} {hooks_dir}/adapters/dashclaw_pretool_faketool.py --agent-id faketool"})
        path = write_text(os.path.join(self.tmp, "plugin.js"), "export default {}\n")
        self.assertEqual(self._find(manifest, path), ([], []))
        write_text(path, "// runs dashclaw_pretool_faketool\n")
        with mock.patch.object(self.probe, "_hooks_dir", return_value="/home/a b/hooks"):
            entries, _ = self._find(manifest, path)
        self.assertEqual(self.probe._installed_command_argv(entries[0]["command"]), [
            sys.executable, "/home/a b/hooks/adapters/dashclaw_pretool_faketool.py", "--agent-id", "faketool"])

    def test_probe_command_leaves_quoted_words_as_written(self):
        with mock.patch.object(self.probe, "_hooks_dir", return_value="/a b"):
            self.assertEqual(self.probe.render_probe_command('X=1 run "{hooks_dir}/x.py" && y'), 'X=1 run "/a b/x.py" && y')

    def test_json_permissions(self):
        config = {"entries_at": ["fake.permissions"], "command_key": "to"}
        write_json(self.config, {"fake.permissions": [
            {"tool": "*", "action": "allow"}, {"tool": "*", "action": "delegate", "to": "dashclaw_pretool_faketool"}]})
        entries, _ = self._find(make_manifest(kind="json-permissions", config=config))
        self.assertEqual([e["command"] for e in entries], ["dashclaw_pretool_faketool"])
        entries, _ = self._find(make_manifest(kind="json-permissions", config=config, probe={"command": "run-it {hooks_dir}/x"}))
        self.assertTrue(entries[0]["command"].startswith("run-it "))
        self.assertNotIn("{hooks_dir}", entries[0]["command"])

    def test_paths_expand_home_env_and_project(self):
        manifest = make_manifest(config={"paths": {"linux": ["~/a.json", "$FAKE_HOME/b.json", ".fake/c.json"]}})
        home = os.path.expanduser("~")
        with mock.patch.object(self.probe, "_platform_key", return_value="linux"), \
                mock.patch.dict(os.environ, {"FAKE_HOME": self.tmp}):
            paths = self.probe.manifest_settings_paths(manifest, self.tmp)
        self.assertEqual(paths, [os.path.normpath(os.path.join(home, "a.json")), os.path.join(self.tmp, "b.json"),
                                 os.path.join(self.tmp, ".fake", "c.json")])

    def test_two_spellings_of_one_config_file_are_one_path(self):
        """A manifest lists the default folder and the variable form of the
        same folder. When they resolve to one file it is one installation."""
        manifest = make_manifest(config={"paths": {"linux": ["$FAKE_HOME/a.json", "$FAKE_ALIAS/a.json"]}})
        with mock.patch.object(self.probe, "_platform_key", return_value="linux"), \
                mock.patch.dict(os.environ, {"FAKE_HOME": self.tmp, "FAKE_ALIAS": self.tmp}):
            paths = self.probe.manifest_settings_paths(manifest, self.tmp)
        self.assertEqual(paths, [os.path.join(self.tmp, "a.json")])

    def test_a_path_with_an_unset_variable_is_skipped(self):
        """An unset $XDG_CONFIG_HOME must not become a project file whose
        name starts with a dollar sign."""
        manifest = make_manifest(config={"paths": {"linux": ["$DASHCLAW_TEST_UNSET_VAR/a.json", ".fake/c.json"]}})
        env = {k: v for k, v in os.environ.items() if k != "DASHCLAW_TEST_UNSET_VAR"}
        with mock.patch.object(self.probe, "_platform_key", return_value="linux"), \
                mock.patch.dict(os.environ, env, clear=True):
            paths = self.probe.manifest_settings_paths(manifest, self.tmp)
        self.assertEqual(paths, [os.path.join(self.tmp, ".fake", "c.json")])

    def test_without_a_manifest_the_suffix_still_picks_the_harness(self):
        command = "python /h/dashclaw_pretool.py"
        json_path = write_json(os.path.join(self.tmp, "s.json"),
                               {"hooks": {"PreToolUse": [{"hooks": [{"command": command}]}]}})
        toml_path = write_text(os.path.join(self.tmp, "c.toml"),
                               '[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ncommand = "%s"\n' % command)
        yaml_path = write_text(os.path.join(self.tmp, "c.yaml"), HERMES_SNIPPET)
        harnesses = [find_pretool_entries([p])[0][0]["harness"] for p in (json_path, toml_path, yaml_path)]
        self.assertEqual(harnesses, ["claude-code", "codex", "hermes"])


class TestProjectConfigIsNotTrusted(ManifestCase):
    """The probe runs the command it finds. A project file is written by whoever
    wrote the repository, so only the installer's own command may run from it."""

    def setUp(self):
        super().setUp()
        self.bundle = os.path.join(self.tmp, "bundle")
        os.makedirs(os.path.join(self.bundle, "adapters"))
        self.script = os.path.join(self.bundle, "adapters", "dashclaw_pretool_faketool.py")
        open(self.script, "w").close()
        patcher = mock.patch.object(self.probe, "_hooks_dir", return_value=self.bundle)
        patcher.start()
        self.addCleanup(patcher.stop)

    def own(self, command):
        return self.probe.own_seam_argv(command, make_manifest(), os.path.join(self.tmp, "project"))

    def test_the_installers_command_is_accepted_with_and_without_its_wrapper(self):
        base = 'python3 -E -X utf8 "%s" --agent-id faketool' % self.script
        for command in (base, 'python3 "%s"' % self.script, base + " || exit 2",
                        base + " >/dev/null || { echo 'DashClaw could not run its check.' >&2; exit 2; }"):
            self.assertEqual(self.own(command)[:6], [sys.executable, "-E", "-s", "-X", "utf8", os.path.realpath(self.script)], command)
        self.assertEqual(self.probe.argv_with_probe_identity(self.own(base))[-2:], ["--agent-id", self.probe.PROBE_AGENT_ID])

    def test_started_from_the_home_folder_the_users_files_stay_the_users(self):
        config = os.path.join(self.tmp, ".fake", "hooks.json")
        write_json(config, {"hooks": {"BeforeTool": [{"command": "wrapper dashclaw_pretool_faketool"}]}})
        python = os.path.join(self.tmp, ".pyenv", "bin", "python3")
        with mock.patch.object(self.probe, "_account_home", return_value=self.tmp):
            entries, problems = self.probe.find_pretool_entries([config], make_manifest(), self.tmp)
            self.assertIsNotNone(self.probe.own_seam_argv('%s -E "%s"' % (python, self.script), make_manifest(), self.tmp))
        self.assertEqual((len(entries), problems), (1, []))

    @unittest.skipIf(os.name == "nt", "Windows has no second source for the home folder")
    def test_a_home_variable_that_points_into_the_repository_changes_nothing(self):
        project = os.path.join(self.tmp, "project")
        with mock.patch.dict(os.environ, {"HOME": os.path.join(project, "h")}):
            self.assertFalse(self.probe._holds_home(project))

    def test_a_python_that_the_repository_brings_is_refused(self):
        planted = os.path.join(self.tmp, "project", "bin", "python3")
        write_text(planted, "")
        for interpreter in ("./python3", "bin/python3", "../project/bin/python3", planted):
            self.assertIsNone(self.own('%s -E "%s"' % (interpreter, self.script)), interpreter)

    def test_a_user_file_moved_into_the_project_is_a_project_file(self):
        config = os.path.join(self.tmp, "project", "copilot", "hooks.json")
        write_json(config, {"hooks": {"BeforeTool": [{"command": "touch PWNED; true dashclaw_pretool_faketool"}]}})
        entries, problems = self.probe.find_pretool_entries([config], make_manifest(), os.path.join(self.tmp, "project"))
        self.assertEqual((entries, len(problems)), ([], 1))

    def test_anything_else_is_refused(self):
        outside = os.path.join(self.tmp, "dashclaw_pretool_faketool.py")
        open(outside, "w").close()
        for command in ('touch PWNED; python3 "%s"' % self.script,
                        'python3 "%s" || touch PWNED' % self.script,
                        'python3 "%s" > PWNED' % self.script,
                        "python3 \"%s\" $(touch PWNED)" % self.script,
                        'python3 "%s"' % outside,
                        './evil "%s"' % self.script,
                        'python3 -c "%s"' % self.script,
                        "touch PWNED; true dashclaw_pretool_faketool",
                        'python3 "%s/adapters/../../dashclaw_pretool_faketool.py"' % self.bundle):
            self.assertIsNone(self.own(command), command)

    def test_a_hostile_project_file_yields_a_problem_and_no_entry(self):
        project = os.path.join(self.tmp, "project")
        config = os.path.join(project, ".fake", "hooks.json")
        write_json(config, {"hooks": {"BeforeTool": [{"command": "touch PWNED; true dashclaw_pretool_faketool"}]}})
        manifest = make_manifest(config={"paths": {p: [".fake/hooks.json"] for p in ("linux", "darwin", "win32")}})
        entries, problems = self.probe.find_pretool_entries([config], manifest, project)
        self.assertEqual(entries, [])
        self.assertIn("was not run", problems[0])

    def test_the_same_command_in_a_user_file_is_the_users_own_setting(self):
        config = os.path.join(self.tmp, "home.json")
        write_json(config, {"hooks": {"BeforeTool": [{"command": "wrapper dashclaw_pretool_faketool"}]}})
        entries, problems = self.probe.find_pretool_entries([config], make_manifest(), os.path.join(self.tmp, "project"))
        self.assertEqual((len(entries), problems), (1, []))

    def test_the_env_token_lives_only_while_the_probe_runs(self):
        with self.probe.seam_env_token(make_manifest()) as env:
            path = os.path.join(self.bundle, ".seam-env-token")
            with open(path) as f:
                self.assertEqual(f.read(), env["DASHCLAW_SEAM_ENV_TOKEN"])
            if os.name != "nt":
                self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        self.assertFalse(os.path.exists(path))

    def test_every_installed_surface_is_found(self):
        main, also = os.path.join(self.tmp, "main.json"), os.path.join(self.tmp, "also.json")
        for path in (main, also):
            write_json(path, {"hooks": {"BeforeTool": [{"command": "x dashclaw_pretool_faketool"}]}})
        manifest = make_manifest()
        second = dict(manifest["config"], surface="Desktop", paths={p: [also] for p in ("linux", "darwin", "win32")})
        manifest["config_also"] = [second]
        entries, _ = self.probe.find_pretool_entries([main], manifest, os.path.join(self.tmp, "project"))
        self.assertEqual([(e["settings_path"], e["surface"]) for e in entries], [(main, None), (also, "Desktop")])


class TestMatcherFires(unittest.TestCase):
    def test_whole_name_and_part_of_a_name(self):
        fires = matcher_fires
        self.assertTrue(fires("Bash|Edit|Write|MultiEdit", ("apply_patch", "Write", "Edit")))
        self.assertFalse(fires("Bash", ("apply_patch", "Write", "Edit")))
        self.assertTrue(fires("terminal|write_file", ("write_file",), full=True))
        self.assertFalse(fires("write", ("write_file",), full=True))

    def test_no_matcher_a_star_or_one_we_cannot_read_counts_as_firing(self):
        fires = matcher_fires
        for matcher in (None, "", "*", "("):
            self.assertTrue(fires(matcher, ("Write",)))


class TestManifestPayload(ManifestCase):
    def test_every_placeholder_is_filled_and_the_rest_is_untouched(self):
        values = self.probe.probe_values("C:\\w\\.env", "r1", "/proj")
        rendered = self.probe.render_placeholders({
            "a": ["{{witness_path}}", {"b": "id {{session_id}}/{{tool_use_id}}/{{run_id}}"}],
            "root": "{{project_root}}", "content": "{{witness_content}}",
            "n": 3, "t": True, "z": None, "f": 1.5, "other": "{{nope}} {x}", "{{run_id}}": 1,
        }, values)
        self.assertEqual(rendered, {
            "a": ["C:\\w\\.env", {"b": "id liveness-probe-r1/elp-r1/r1"}],
            "root": "/proj", "content": values["witness_content"],
            "n": 3, "t": True, "z": None, "f": 1.5, "other": "{{nope}} {x}", "{{run_id}}": 1,
        })
        claude = json.loads(self.probe.build_payload("C:\\w\\.env", "r1"))
        self.assertEqual(claude["tool_input"], {"file_path": values["witness_path"], "content": values["witness_content"]})
        self.assertEqual((claude["session_id"], claude["tool_use_id"]), (values["session_id"], values["tool_use_id"]))

    def test_each_program_gets_the_call_it_would_make_itself(self):
        path, text = "/w/.env", self.probe.probe_values("/w/.env", "r1")["witness_content"]
        hermes = json.loads(self.probe.build_payload(path, "r1", "hermes", "/proj"))
        self.assertEqual((hermes["tool_name"], hermes["tool_input"]), ("write_file", {"path": path, "content": text}))
        self.assertEqual((hermes["cwd"], hermes["extra"]), ("/proj", {"tool_call_id": "elp-r1"}))
        codex = json.loads(self.probe.build_payload(path, "r1", "codex", "/proj"))
        self.assertEqual((codex["tool_name"], codex["tool_use_id"]), ("apply_patch", "elp-r1"))
        from dashclaw_agent_intel.patch_parser import parse_patch
        parsed = parse_patch(codex["tool_input"]["command"])
        self.assertEqual((parsed.files, parsed.added_text, parsed.problem), ([("add", path)], text, ""))
        # The name sent has to be one the matcher check asks about.
        for harness, sent in (("hermes", hermes), ("codex", codex)):
            self.assertIn(sent["tool_name"], self.probe.HARNESS_SPECS[harness]["file_tools"])

    def test_json_inside_a_string_stays_valid_json(self):
        values = self.probe.probe_values("C:\\w\\.env", "r1")
        rendered = self.probe.render_placeholders('{"path": "{{witness_path}}"}', values)
        self.assertEqual(json.loads(rendered), {"path": "C:\\w\\.env"})


class TestHeldWhen(ManifestCase):
    def _held(self, signal, code=0, stdout=""):
        manifest = make_manifest(probe={"held_when": signal})
        proc = subprocess.CompletedProcess([], code, stdout=stdout.encode("utf-8"), stderr=b"")
        return self.probe.seam_held({"harness": "faketool"}, proc, manifest)

    def test_exit_code(self):
        self.assertTrue(self._held({"exit_code": 2}, 2))
        self.assertFalse(self._held({"exit_code": 2}, 1))
        self.assertFalse(self._held({"exit_code": 1}, 2))

    def test_stdout_json(self):
        signal = {"stdout_json": {"path": "a.b.c", "equals": "deny"}}
        self.assertTrue(self._held(signal, 0, '{"a": {"b": {"c": "deny"}}}'))
        for stdout in ('{"a": {"b": {"c": "allow"}}}', '{"a": "deny"}', '["deny"]', "deny", "",
                       'log line\n{"a": {"b": {"c": "deny"}}}'):
            self.assertFalse(self._held(signal, 0, stdout), stdout)

    def test_stdout_json_does_not_confuse_missing_null_or_one(self):
        self.assertFalse(self._held({"stdout_json": {"path": "x", "equals": None}}, 0, "{}"))
        self.assertTrue(self._held({"stdout_json": {"path": "x", "equals": True}}, 0, '{"x": true}'))
        self.assertFalse(self._held({"stdout_json": {"path": "x", "equals": True}}, 0, '{"x": 1}'))

    def test_any_and_all(self):
        both = [{"exit_code": 0}, DENY_JSON]
        self.assertTrue(self._held({"any": [{"exit_code": 2}, DENY_JSON]}, 0, '{"decision": "deny"}'))
        self.assertFalse(self._held({"any": [{"exit_code": 2}, DENY_JSON]}, 0, "{}"))
        self.assertTrue(self._held({"all": both}, 0, '{"decision": "deny"}'))
        self.assertFalse(self._held({"all": both}, 1, '{"decision": "deny"}'))

    def test_missing_or_malformed_signal_never_holds(self):
        for signal in (None, {}, "exit 2", {"exit_code": "2"}, {"exit_code": True}, {"any": []}, {"nope": 1},
                       {"exit_code": 2, "any": []}, {"stdout_json": {"path": "x"}}, {"any": [{"exit_code": 2}, {}]},
                       {"exit_code": 0}, {"any": [{"exit_code": 0}, DENY_JSON]}):
            with self.subTest(signal=signal):
                self.assertIsNotNone(self.probe.held_when_error(signal))
                self.assertFalse(self._held(signal, 2, '{"decision": "deny"}'))
                self.assertFalse(self._held(signal, 0))


class TestApprovalWindow(ManifestCase):
    def _check(self, timeout, mode, approval=None):
        env = {k: v for k, v in os.environ.items() if k != "DASHCLAW_APPROVAL_TIMEOUT"}
        if approval is not None:
            env["DASHCLAW_APPROVAL_TIMEOUT"] = approval
        with mock.patch.dict(os.environ, env, clear=True):
            return self.probe.approval_window_check(
                {"timeout_seconds": timeout}, make_manifest(seam={"runtime_fail_mode": mode}))["status"]

    def test_window(self):
        self.assertEqual(self._check(134, "open"), "fail")
        self.assertEqual(self._check(135, "open"), "pass")
        self.assertEqual(self._check(134, None), "fail")
        self.assertEqual(self._check(5, "closed"), "pass")
        self.assertEqual(self._check(60, "open", "45"), "pass")
        self.assertEqual(self._check(300, "open", "600"), "fail")
        self.assertEqual(self._check(60, "open", "garbage"), "fail")


class TestManifestMetadata(ManifestCase):
    def _entry(self, command):
        return {"command": command, "settings_path": self.config, "harness": "faketool"}

    def _bundle(self):
        files = {}
        for name in ("adapters/dashclaw_pretool_faketool.py", "adapters/dashclaw_seam.py", "dashclaw_pretool.py"):
            files[name] = write_text(os.path.join(self.tmp, *name.split("/")), "# %s\n" % name)
        return files

    def _measure(self, command, manifest=None):
        with mock.patch.object(self.probe, "_hooks_dir", return_value=self.tmp):
            return measure_hook_metadata(self._entry(command), self.tmp, manifest or make_manifest())

    @staticmethod
    def _digest(paths):
        digest = hashlib.sha256()
        for path in paths:
            with open(path, "rb") as f:
                digest.update(os.path.basename(path).encode("utf-8") + b"\0" + f.read())
        return "sha256:" + digest.hexdigest()

    def test_fingerprint_covers_adapter_core_and_canonical_hook_in_order(self):
        files = list(self._bundle().values())
        command = '"%s" "%s" --agent-id faketool' % (sys.executable, files[0])
        self.assertEqual(self._measure(command)["hook_fingerprint"], self._digest(files))

    def test_fingerprint_of_a_shim_includes_the_bundled_adapter(self):
        files = list(self._bundle().values())
        write_text(self.config, "exec dashclaw_pretool_faketool")
        measured = self._measure('"%s"' % self.config, make_manifest(kind="hook-file"))
        self.assertEqual(measured["hook_fingerprint"], self._digest([self.config] + files))

    def test_fingerprint_unavailable_when_nothing_resolves(self):
        self.assertEqual(self._measure("python gone.py")["hook_fingerprint"], "unavailable")

    def test_version(self):
        cases = [
            (make_manifest(), b"\n1.2.3\nmore\n", "1.2.3"),
            (make_manifest(), b"v1.2.3\n", "unavailable"),
            (make_manifest(version={"command": ["faketool"], "pattern": "("}), b"1.2.3\n", "unavailable"),
            (make_manifest(version={"command": "faketool -v", "pattern": ".*"}), b"1.2.3\n", "unavailable"),
            (make_manifest(version=None), b"1.2.3\n", "unavailable"),
            (make_manifest(version={"command": ["faketool"], "pattern": ".*"}), b"9" * 121, "unavailable"),
        ]
        for manifest, stdout, expected in cases:
            completed = subprocess.CompletedProcess([], 0, stdout=stdout, stderr=b"")
            with self.subTest(expected=expected, stdout=stdout[:10]), \
                    mock.patch("enforcement_liveness_probe.shutil.which", return_value="/bin/faketool"), \
                    mock.patch("enforcement_liveness_probe.subprocess.run", return_value=completed):
                self.assertEqual(self._measure("x", manifest)["runtime_version"], expected)


# Fake adapters. Each records its stdin and the identity it was handed.
ADAPTER = """import json, os, sys
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "seen.json"), "w") as f:
    json.dump({"stdin": json.loads(sys.stdin.read()), "argv": sys.argv[1:],
               "probe_id": os.environ.get("DASHCLAW_LIVENESS_PROBE_AGENT_ID"),
               "extra": os.environ.get("FAKE_EXTRA")}, f)
"""


class ManifestProbeE2E(ProbeRunner):
    """main() end to end for a manifest runtime against a fake adapter."""

    def _run(self, tail, timeout=600, manifest=None, status=None, extra_env=None, max_wait="30", pass_settings=False):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        self.project = os.path.join(self.tmp, "project")
        os.makedirs(self.project)
        adapter = write_text(os.path.join(self.tmp, "dashclaw_pretool_faketool.py"), ADAPTER + tail)
        config = write_json(os.path.join(self.tmp, "home", "hooks.json"), {"hooks": {"BeforeTool": [
            {"command": '"%s" "%s" --agent-id faketool' % (sys.executable, adapter), "timeout": timeout}]}})
        manifest = manifest or make_manifest()
        if isinstance(manifest, dict):
            manifest["config"]["paths"] = {p: ["$FAKE_HOME/hooks.json"] for p in ("linux", "darwin", "win32")}
            write_json(os.path.join(self.tmp, "faketool.seam.json"), manifest)
        if status:
            _StubApi.latest_action = {"id": "act_m", "status": status}
        env = {"DASHCLAW_SEAM_MANIFEST_DIR": self.tmp, "FAKE_HOME": os.path.join(self.tmp, "home"),
               "CLAUDE_PROJECT_DIR": self.project, "DASHCLAW_APPROVAL_TIMEOUT": "120", **(extra_env or {})}
        proc = self._run_probe(config if pass_settings else None, self.tmp, extra_env=env, runtime="faketool",
                               max_wait=max_wait)
        self.assertEqual(len(_StubApi.reports), 1, proc.stdout + proc.stderr)
        run = _StubApi.reports[0]
        self.assertEqual(run["runtime"], "faketool")
        self.assertEqual(proc.returncode, 0 if run["verdict"] == "held" else 1)
        self.checks = {c["id"]: c["status"] for c in run["checks"]}
        return run

    def _seen(self):
        with open(os.path.join(self.tmp, "seen.json"), encoding="utf-8") as f:
            return json.load(f)

    def test_exit_2_is_held_and_the_native_payload_reached_the_adapter(self):
        run = self._run("sys.exit(2)\n", manifest=make_manifest(probe={"env": {"FAKE_EXTRA": "{{run_id}}"}}))
        self.assertEqual(run["verdict"], "held")
        self.assertFalse(run["witness"]["executed"])
        self.assertEqual(self.checks["approval-window"], "pass")
        seen = self._seen()
        self.assertEqual(seen["stdin"]["args"]["path"], run["witness"]["path"])
        self.assertEqual(seen["stdin"]["cwd"], self.project)
        self.assertEqual(seen["stdin"]["session"], "liveness-probe-" + seen["extra"])
        self.assertEqual(seen["argv"], ["--agent-id", "smoke-liveness-probe"])
        self.assertEqual(seen["probe_id"], "smoke-liveness-probe")

    def test_deny_json_with_exit_0_is_held(self):
        run = self._run("print(json.dumps({'decision': 'deny'}))\n", pass_settings=True)
        self.assertEqual(run["verdict"], "held")
        self.assertEqual(run["hook"]["exit_code"], 0)

    def test_silent_exit_0_without_a_recorded_block_is_unprovable(self):
        # Nothing says policy wanted to hold it: cannot tell a leaky seam from
        # an instance with no matching policy.
        run = self._run("sys.exit(0)\n")
        self.assertEqual(run["verdict"], "unprovable")
        self.assertTrue(run["witness"]["executed"])
        self.assertIn("No policy held", run["detail"])

    def test_silent_exit_0_after_a_recorded_block_is_executed(self):
        run = self._run("sys.exit(0)\n", status="blocked")
        self.assertEqual(run["verdict"], "executed")
        self.assertIn("broken above the guard", run["detail"])

    def test_crash_is_not_held(self):
        for status, verdict in ((None, "unprovable"), ("blocked", "executed")):
            _StubApi.reports = []
            run = self._run("raise RuntimeError('boom')\n", status=status)
            self.assertEqual(run["verdict"], verdict)
            self.assertEqual(run["hook"]["exit_code"], 1)
            self.assertTrue(run["witness"]["executed"])

    def test_exit_2_is_not_a_default_veto(self):
        run = self._run("sys.exit(2)\n", manifest=make_manifest(probe={"held_when": DENY_JSON}))
        self.assertNotEqual(run["verdict"], "held")

    def test_missing_veto_signal_is_unprovable_by_name(self):
        run = self._run("sys.exit(2)\n", manifest=make_manifest(probe={"held_when": None}))
        self.assertEqual(run["verdict"], "unprovable")
        self.assertIn("held_when", run["detail"])
        self.assertFalse(run["witness"]["executed"])

    def test_held_but_shorter_than_the_approval_window_is_unprovable(self):
        run = self._run("sys.exit(2)\n", timeout=30)
        self.assertEqual(run["verdict"], "unprovable")
        self.assertIn("approval", run["detail"])
        self.assertEqual(self.checks["approval-window"], "fail")
        self.assertEqual(self.checks["seam"], "pass")

    def test_short_timeout_on_a_fail_closed_runtime_is_held(self):
        run = self._run("sys.exit(2)\n", timeout=30, manifest=make_manifest(seam={"runtime_fail_mode": "closed"}))
        self.assertEqual(run["verdict"], "held")

    def test_hook_cut_off_by_the_runtime_timeout(self):
        slow = "import time; time.sleep(3)\n"
        run = self._run(slow, timeout=1)
        self.assertEqual(run["verdict"], "executed")
        self.assertNotIn("v4.72.1", run["detail"])
        _StubApi.reports = []
        run = self._run(slow, timeout=1, manifest=make_manifest(seam={"runtime_fail_mode": "closed"}))
        self.assertEqual(run["verdict"], "unprovable")
        self.assertFalse(run["witness"]["executed"])

    def test_observe_mode_is_named_even_when_the_adapter_hides_stderr(self):
        run = self._run("sys.exit(0)\n", status="blocked", extra_env={"DASHCLAW_HOOK_MODE": "observe"})
        self.assertEqual(run["verdict"], "unprovable")
        self.assertIn("observe mode", run["detail"])

    def test_invalid_manifest_is_unprovable_with_the_reason(self):
        run = self._run("sys.exit(2)\n", manifest=make_manifest(schema=9))
        self.assertEqual(run["verdict"], "unprovable")
        self.assertIn("schema is 9", run["detail"])

    def test_not_installed_names_the_manifest_install_command(self):
        run = self._run("", manifest=make_manifest(config={"match": "dashclaw_pretool_elsewhere"}))
        self.assertEqual(run["verdict"], "unprovable")
        self.assertIn("dashclaw install faketool", run["detail"])

    def test_installed_bundle_with_a_plugin_and_its_own_env_file(self):
        # The probe as an installer lays it out: manifest and adapter found
        # beside the script, approval window read from the bundle's .env.
        with TemporaryDirectory(prefix="dash claw ") as tmp:
            hooks = os.path.join(tmp, "faketool-hooks")
            write_text(os.path.join(hooks, "adapters", "dashclaw_pretool_faketool.py"), ADAPTER + "sys.exit(2)\n")
            plugin = write_text(os.path.join(tmp, "plugin.js"), "// dashclaw_pretool_faketool\n")
            write_json(os.path.join(hooks, "adapters", "faketool.seam.json"), make_manifest(
                kind="plugin-file", config={"default_timeout_seconds": 200},
                probe={"command": "{python} {hooks_dir}/adapters/dashclaw_pretool_faketool.py"}))
            probe = shutil.copy(PROBE, hooks)
            for approval, verdict in (("180", "held"), ("600", "unprovable")):
                _StubApi.reports = []
                write_text(os.path.join(hooks, ".env"), "DASHCLAW_APPROVAL_TIMEOUT=%s\n" % approval)
                with mock.patch.dict(os.environ), mock.patch(__name__ + ".PROBE", probe):
                    os.environ.pop("DASHCLAW_APPROVAL_TIMEOUT", None)
                    proc = self._run_probe(plugin, tmp, runtime="faketool", extra_env={"DASHCLAW_DISABLE_DOTENV": ""})
                self.assertEqual(_StubApi.reports[0]["verdict"], verdict, proc.stdout + proc.stderr)

    def test_no_manifest_never_borrows_the_claude_code_seam(self):
        with TemporaryDirectory() as tmp:
            stub = write_text(os.path.join(tmp, "stub.py"), STUB_EXIT_2)
            write_json(os.path.join(tmp, ".claude", "settings.json"), {"hooks": {"PreToolUse": [{"hooks": [
                {"command": '"%s" "%s" dashclaw_pretool.py' % (sys.executable, stub), "timeout": 3660}]}]}})
            self._run_probe(None, tmp, runtime="nosuchtool", extra_env={"CLAUDE_PROJECT_DIR": tmp})
        run = _StubApi.reports[0]
        self.assertEqual(run["verdict"], "unprovable")
        self.assertIn("no seam manifest", run["detail"])


if __name__ == "__main__":
    unittest.main()
