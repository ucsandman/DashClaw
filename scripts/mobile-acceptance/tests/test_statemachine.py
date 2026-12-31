import unittest

import support  # noqa: F401
import statemachine as sm


def walked(to: str) -> sm.StateMachine:
    machine = sm.StateMachine()
    for state in sm.ORDER[1:sm.ORDER.index(to) + 1]:
        machine.transition(state)
    return machine


class Transitions(unittest.TestCase):
    def test_the_whole_legal_path(self):
        seen = []
        machine = sm.StateMachine(lambda a, b, note: seen.append((a, b)))
        for state in sm.ORDER[1:]:
            machine.transition(state)
        self.assertEqual(machine.history, sm.ORDER)
        self.assertEqual(seen, list(zip(sm.ORDER, sm.ORDER[1:])))

    def test_every_other_pair_is_illegal(self):
        for i, start in enumerate(sm.ORDER):
            for j, end in enumerate(sm.ORDER):
                if j == i + 1:
                    continue
                with self.subTest(start=start, end=end), self.assertRaises(sm.IllegalTransition):
                    walked(start).transition(end)

    def test_any_open_state_can_fail_safe_and_the_first_reason_stays(self):
        for state in sm.ORDER[:-1]:
            with self.subTest(state=state):
                machine = walked(state)
                machine.fail("first")
                machine.fail("second")
                self.assertEqual((machine.state, machine.failure_reason), (sm.FAILED_SAFE, "first"))
                with self.assertRaises(sm.IllegalTransition):
                    machine.transition(sm.CLEANED_UP)
        with self.assertRaises(sm.IllegalTransition):
            walked(sm.CLEANED_UP).fail("too late")


class PhoneMutation(unittest.TestCase):
    def test_it_is_allowed_only_with_the_control_confirmed(self):
        for state in sm.ORDER:
            with self.subTest(state=state):
                if state == sm.CARD_CONFIRMED:
                    walked(state).require_phone_mutation_allowed()
                else:
                    with self.assertRaises(sm.PhoneMutationRefused):
                        walked(state).require_phone_mutation_allowed()

    def test_a_failure_after_the_tap_does_not_open_it_again(self):
        machine = walked(sm.DECISION_SUBMITTED)
        machine.fail("the answer never came")
        with self.assertRaises(sm.PhoneMutationRefused):
            machine.require_phone_mutation_allowed()


if __name__ == "__main__":
    unittest.main()
