"""The switches: what is saved, what is put back, and what the strict plan covers."""
import json
import unittest
from types import SimpleNamespace

import support
from channel_person import signed_by
from checks import follow_up_texts
from config import CHANNELS
from flows_strict import strict_cases, strict_cases_left_out
from policy import LINKS_KEY, LOCAL_ADMIN_ID, POLICY_KEYS, ChannelPolicy, PolicyError, every_channel_open, every_channel_strict, switch_key


class FakePolicy(ChannelPolicy):
    """policy.mjs in memory. `deaf` answers ok and saves nothing."""

    def __init__(self, settings=None, deaf=False):
        super().__init__("http://localhost:3210", "x", "y")
        self.settings = {**{key: None for key in POLICY_KEYS}, **(settings or {})}
        self.deaf = deaf
        self.saved = []

    def _run(self, command, stdin=None):
        if command == "apply":
            self.saved.append(stdin)
            if not self.deaf:
                self.settings.update(stdin)
        return {"ok": True, "settings": dict(self.settings)}


class Settings(unittest.TestCase):
    def test_only_what_differs_is_saved(self):
        policy = FakePolicy({switch_key("slack"): "true"})
        policy.apply(every_channel_open())
        self.assertEqual(set(policy.saved[0]), {switch_key(c) for c in CHANNELS if c != "slack"})
        policy.apply(every_channel_open())
        self.assertEqual(len(policy.saved), 1)

    def test_a_setting_that_did_not_take_is_an_error(self):
        with self.assertRaises(PolicyError):
            FakePolicy(deaf=True).apply(every_channel_open())

    def test_strict_is_the_absent_setting_and_only_carries_links(self):
        self.assertEqual({v for v in every_channel_strict().values()}, {None})
        wanted = every_channel_strict({"slack:U1": LOCAL_ADMIN_ID})
        self.assertEqual(json.loads(wanted.pop(LINKS_KEY)), {"slack:U1": LOCAL_ADMIN_ID})
        self.assertEqual(set(wanted.values()), {None})

    def test_without_a_password_nothing_is_tried(self):
        with self.assertRaises(PolicyError):
            ChannelPolicy("http://localhost:3210", None, "y").read()


class Restore(support.RunCase):
    def test_the_run_puts_back_what_it_found_first(self):
        found = {switch_key("sms"): "true", LINKS_KEY: '{"sms:+1":"usr_a"}'}
        policy = self.run_.policy = FakePolicy(found)
        self.run_.set_policy(every_channel_open())
        self.run_.set_policy(every_channel_strict())
        self.run_.cleanup()
        self.assertEqual({k: v for k, v in policy.settings.items() if v is not None}, found)
        self.assertEqual(self.run_.extra_records[0].name, "channel_policy_restored")

    def test_switches_that_stay_changed_fail_the_cleanup(self):
        policy = self.run_.policy = FakePolicy()
        self.run_.set_policy(every_channel_open())
        policy.deaf = True
        self.run_.cleanup()
        self.assertEqual(self.run_.extra_records[0].status, "failed")
        self.assertTrue(any("channel_policy_restored" in w for w in self.run_.cleanup_warnings))


class Plan(unittest.TestCase):
    CASES = ["high_risk", "eligible_allow", "eligible_deny", "switched_off", "not_an_admin"]

    def test_every_channel_has_every_case_or_says_what_is_left_out(self):
        for channel in CHANNELS:
            left_out = strict_cases_left_out(channel)
            self.assertEqual(list(strict_cases(channel)), self.CASES[:4] if left_out else self.CASES, channel)
            self.assertEqual(bool(left_out), channel in ("telegram", "discord"), channel)

    def test_a_server_that_names_a_non_admin_can_only_show_that_case(self):
        for channel in ("telegram", "discord"):
            self.assertEqual(list(strict_cases(channel, server_link_works=False)), ["not_an_admin"])
            self.assertIsNone(strict_cases_left_out(channel, server_link_works=False))

    def test_a_linked_approver_is_on_record_as_the_account(self):
        self.assertEqual(signed_by("slack"), {"actor_prefix": "slack:", "answered_on": "slack"})
        self.assertEqual(signed_by("slack", linked=True), {"actor_prefix": LOCAL_ADMIN_ID, "answered_on": "slack"})
        self.assertEqual(signed_by("telegram"), {"actor_prefix": LOCAL_ADMIN_ID, "answered_on": "telegram"})
        self.assertEqual(signed_by("push", linked=True), {"actor_prefix": None, "answered_on": "push"})


class FollowUp(unittest.TestCase):
    def texts(self, *later):
        hub = SimpleNamespace(request_messages=lambda channel, action: [{"to": "+1"}, {"to": "+2"}], state=lambda channel: {"messages": list(later)})
        return follow_up_texts(SimpleNamespace(hub=hub), SimpleNamespace(action_id="act_1", created_at_ms=100), ("Denied",), timeout=0)

    def test_each_phone_needs_its_own_text_from_after_the_request(self):
        def text(to, at, line="DashClaw: Denied in DashClaw."):
            return {"to": to, "receivedAt": at, "state": "info", "lines": [line]}
        self.assertTrue(all(self.texts(text("+1", 200), text("+2", 201)).values()))
        self.assertEqual(self.texts(text("+1", 200), text("+2", 99))["+2"], [])
        self.assertEqual(self.texts(text("+1", 200, "DashClaw: Approved in DashClaw."), text("+2", 200))["+1"], [])


if __name__ == "__main__":
    unittest.main()
