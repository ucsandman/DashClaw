import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

import support  # noqa: F401
from config import (
    CHANNELS, ConfigError, SetupSentinel, TargetRefused, check_scenario_allowed, classify_target, list_manifests, load_manifest,
    new_run_id, parse_manifest, resolve_target, run_identity,
)

GOOD = {"name": "demo", "mutates_dashclaw": True, "requires_phone": True, "allowed_targets": ["local"], "checkpoints": ["one"]}


class Targets(unittest.TestCase):
    def test_classification(self):
        for url, wanted in {
            "http://localhost:3210": "local", "http://127.0.0.1:3000": "local", "http://[::1]:3000": "local",
            "https://dashclaw-git-x.vercel.app": "preview", "https://staging.example.com": "staging",
            "https://dashclaw.io": "production", "https://example.com": "production",
            # Names that only look local are not local.
            "http://localhost.example.com": "production", "http://127.0.0.1.example.com": "production",
            "http://user@example.com:3210": "production", "ftp://localhost": "production", "nonsense": "production", "": "production",
        }.items():
            with self.subTest(url=url):
                self.assertEqual(classify_target(url), wanted)

    def test_the_default_is_the_local_stack(self):
        target = resolve_target(None, None, None, env={})
        self.assertEqual((target.base_url, target.klass), ("http://localhost:3210", "local"))

    def test_calling_a_public_address_local_is_refused(self):
        with self.assertRaises(ConfigError):
            resolve_target("local", "https://dashclaw.io", None, env={})

    def test_a_named_target_needs_an_address(self):
        with self.assertRaises(ConfigError):
            resolve_target("production", None, None, env={})

    def test_mutating_scenarios_are_refused_everywhere_but_local(self):
        for url in ("https://dashclaw.io", "https://staging.example.com", "https://x.vercel.app"):
            target = resolve_target(url, None, None, env={})
            for manifest in list_manifests():
                with self.subTest(url=url, scenario=manifest.name):
                    if manifest.mutates_dashclaw:
                        with self.assertRaises(TargetRefused):
                            check_scenario_allowed(manifest, target)
                    else:
                        check_scenario_allowed(manifest, target)

    def test_a_manifest_cannot_talk_its_way_onto_production(self):
        manifest = parse_manifest({**GOOD, "allowed_targets": ["local", "production"]})
        with self.assertRaises(TargetRefused):
            check_scenario_allowed(manifest, resolve_target("https://dashclaw.io", None, None, env={}))


class Manifests(unittest.TestCase):
    def test_the_shipped_scenarios_load(self):
        self.assertEqual({m.name for m in list_manifests()}, {"approval-happy-path", "denial-path", "smoke", "matrix", "latency"})
        self.assertFalse(load_manifest("smoke").mutates_dashclaw)
        self.assertEqual(len(CHANNELS), 8)

    def test_bad_manifests_are_refused(self):
        for change in ({"surprise": 1}, {"mutates_dashclaw": "no"}, {"allowed_targets": ["moon"]}, {"allowed_targets": []},
                       {"checkpoints": "one"}, {"fixture_ttl_minutes": -1}, {"fixture_ttl_minutes": True}, {"name": "../x"}, {"options": 3}):
            with self.subTest(change=change), self.assertRaises(ConfigError):
                parse_manifest({**GOOD, **change})
        with self.assertRaises(ConfigError):
            parse_manifest({k: v for k, v in GOOD.items() if k != "mutates_dashclaw"})

    def test_a_scenario_name_is_never_a_path(self):
        for name in ("../secrets", "a/b", "", "unknown-one"):
            with self.subTest(name=name), self.assertRaises(ConfigError):
                load_manifest(name)


class RunIds(unittest.TestCase):
    def test_shape_and_identity(self):
        run_id = new_run_id(datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc), "abcdef12")
        self.assertEqual(run_id, "mobile_acceptance_20260102T030405Z_abcdef12")
        identity = run_identity(run_id)
        self.assertEqual(identity.agent_id, "test-mobile-acceptance-abcdef12")
        self.assertEqual(identity.marker(7), "MA-abcdef12-007")
        with self.assertRaises(ConfigError):
            run_identity("someone-elses-run")

    def test_two_runs_in_the_same_second_differ(self):
        now = datetime.now(timezone.utc)
        self.assertNotEqual(new_run_id(now), new_run_id(now))


class Sentinel(unittest.TestCase):
    def test_it_is_forgotten_when_its_inputs_change(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder, "driver.mjs")
            file.write_text("one")
            sentinel = SetupSentinel(Path(folder, "sentinel.json"))
            first = sentinel.content_hash(["3.13"], [file])
            sentinel.write(first, {"checks": []})
            self.assertEqual(sentinel.read(first), {"checks": []})
            file.write_text("two")
            self.assertIsNone(sentinel.read(sentinel.content_hash(["3.13"], [file])))


if __name__ == "__main__":
    unittest.main()
