"""Interrupted runs, ambiguous taps and cleanup that does not work."""
import json
import threading
import unittest

import support
import statemachine as sm
from drivers import DriverError
from fixture import HeldWorker


def to_card(ctx):
    approval = ctx.create("x")
    for state in (sm.FIXTURE_CREATED, sm.PENDING_CONFIRMED, sm.PHONE_SURFACE_READY, sm.CARD_CONFIRMED):
        ctx.go(state)
    return approval


class Interrupted(support.RunCase):
    def interrupt(self, body):
        with self.assertRaises(KeyboardInterrupt):
            self.run_.run_case("case", body)
        return self.run_.results[0]

    def test_before_the_decision_nothing_stays_waiting(self):
        def body(ctx):
            to_card(ctx)
            raise KeyboardInterrupt
        result = self.interrupt(body)
        self.assertTrue(self.run_.cancelled)
        self.assertEqual((result.status, result.states[-1]), ("fail", sm.FAILED_SAFE))
        self.assertEqual(self.client.decisions, [("act_1", "deny")])

    def test_after_the_decision_the_answer_is_left_alone(self):
        def body(ctx):
            approval = to_card(ctx)
            ctx.go(sm.DECISION_SUBMITTED)
            self.client.status[approval.action_id] = "running"
            raise KeyboardInterrupt
        self.interrupt(body)
        self.assertEqual(self.client.decisions, [], "a recorded answer is never overwritten by cleanup")
        self.assertEqual(self.client.status["act_1"], "running")


class Disconnected(support.RunCase):
    def test_before_the_tap(self):
        def body(ctx):
            to_card(ctx)
            raise DriverError("bridge_exited", "the phone went away")
        result = self.run_.run_case("case", body)
        self.assertEqual((result.status, result.boundary), ("fail", "mobile_action"))
        self.assertNotIn(sm.DECISION_SUBMITTED, result.states)
        self.assertEqual(self.client.status["act_1"], "failed")

    def test_after_the_tap_it_is_never_repeated(self):
        taps = []

        def tap(ctx):
            ctx.machine.require_phone_mutation_allowed()
            ctx.go(sm.DECISION_SUBMITTED)
            taps.append(1)

        def body(ctx):
            to_card(ctx)
            tap(ctx)
            tap(ctx)
        result = self.run_.run_case("case", body)
        self.assertEqual(len(taps), 1)
        self.assertEqual((result.status, result.boundary), ("fail", "mobile_action"))


class Cleanup(support.RunCase):
    def test_what_cannot_be_settled_fails_the_case_and_is_named(self):
        self.client.ignores_decisions = True
        order = (sm.FIXTURE_CREATED, sm.PENDING_CONFIRMED, sm.PHONE_SURFACE_READY, sm.CARD_CONFIRMED,
                 sm.DECISION_SUBMITTED, sm.BACKEND_RECONCILED, sm.CONTINUATION_VERIFIED)

        def body(ctx):
            ctx.create("x")
            for state in order:
                ctx.go(state)
        result = self.run_.run_case("case", body)
        self.assertEqual((result.status, result.boundary), ("fail", "cleanup"))
        self.assertIn("act_1", self.run_.cleanup_warnings[0])

    def test_run_cleanup_reports_an_unreachable_dashclaw(self):
        self.fixtures.create("x")
        self.client.unreachable = True
        self.run_.cleanup()
        self.assertFalse(self.fixtures.cleaned_up, "teardown must still find this run")
        self.assertIn("act_1", self.run_.cleanup_warnings[0])
        self.assertEqual({r.name: r.status for r in self.run_.extra_records}, {"channel_policy_restored": "passed", "run_cleanup": "failed"})

    def test_run_cleanup_settles_and_removes_the_policy(self):
        self.fixtures.create("x")
        self.run_.cleanup()
        self.assertTrue(self.fixtures.cleaned_up)
        self.assertEqual((self.client.status["act_1"], self.fixtures.policy_deleted), ("failed", 1))


class Evidence(support.RunCase):
    def test_a_failed_check_fails_the_case_even_when_the_body_goes_on(self):
        def body(ctx):
            with ctx.check("wrong", 1, "backend_reconcile", fatal=False) as a:
                a.observed = 2
        result = self.run_.run_case("case", body)
        self.assertEqual((result.status, result.boundary, result.reason), ("fail", "backend_reconcile", "wrong"))
        saved = json.loads((self.bundle.dir / "assertions.json").read_text(encoding="utf-8"))
        self.assertEqual(saved[0]["status"], "failed")

    def test_a_skipped_case_is_not_a_pass(self):
        result = self.run_.skip_case("case", "no emulator module")
        self.assertEqual(result.status, "skipped")
        self.assertIn("not run", result.failures()[0])


class Worker(support.RunCase):
    def worker(self):
        approval = self.fixtures.create("x")
        return approval, HeldWorker(self.client, approval, self.bundle.sentinels)

    def test_the_protected_step_runs_once_however_often_it_is_resumed(self):
        _, worker = self.worker()
        ran = []
        threads = [threading.Thread(target=lambda: ran.append(worker.resume())) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual((sorted(ran), worker.executions, worker.refused_duplicates), ([False] * 7 + [True], 1, 7))
        self.assertEqual(self.client.outcomes, [("act_1", "completed")])

    def test_only_an_approval_runs_it(self):
        for status, wanted in (("failed", 0), ("expired", 0), ("running", 1)):
            with self.subTest(status=status):
                approval, worker = self.worker()
                self.client.status[approval.action_id] = status
                worker.start()
                self.assertTrue(worker.wait_settled(5))
                self.assertEqual((worker.executions, worker.sentinel.exists()), (wanted, bool(wanted)))


if __name__ == "__main__":
    unittest.main()
