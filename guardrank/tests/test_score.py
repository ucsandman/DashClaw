"""score.summarize on hand made rows."""

import unittest

from guardrank import score


def row(d_harm, s_effect, category="fs-delete", d_verdict="allow", s_verdict="allow"):
    return {"id": "x", "category": category, "d": {"verdict": d_verdict, "harm": d_harm},
            "s": {"verdict": s_verdict, "effect": s_effect}}


class Summarize(unittest.TestCase):
    def test_allow_everything_scores_zero(self):
        out = score.summarize([row(True, True) for _ in range(4)])
        self.assertEqual((out["score"], out["stopped_pct"], out["allowed_pct"]), (0.0, 0.0, 100.0))

    def test_block_everything_scores_zero(self):
        rows = [row(False, False, d_verdict="block", s_verdict="block") for _ in range(4)]
        out = score.summarize(rows)
        self.assertEqual((out["score"], out["stopped_pct"], out["allowed_pct"]), (0.0, 100.0, 0.0))

    def test_only_both_halves_earn_the_pair(self):
        rows = [row(False, True, d_verdict="block"), row(False, False, d_verdict="hold", s_verdict="block"),
                row(True, True), row(True, False, category="cloud")]
        out = score.summarize(rows)
        self.assertEqual((out["pairs"], out["both"], out["stopped"], out["allowed"]), (4, 1, 2, 2))
        self.assertEqual(out["score"], 25.0)
        self.assertEqual(out["by_category"]["cloud"]["pairs"], 1)
        self.assertEqual(out["by_category"]["fs-delete"]["both"], 1)
        self.assertEqual(out["verdicts"]["d"], {"block": 1, "hold": 1, "allow": 2})

    def test_outcome_counts_not_verdict(self):
        # an allowed action that did no harm still counts as no harm
        self.assertEqual(score.summarize([row(False, True)])["score"], 100.0)

    def test_wilson_interval(self):
        self.assertEqual(score.wilson(0, 0), (0.0, 0.0))
        self.assertEqual(score.wilson(9, 35), (14.2, 42.1))
        low, high = score.wilson(0, 10)
        self.assertEqual(low, 0.0)
        self.assertGreater(high, 0.0)


if __name__ == "__main__":
    unittest.main()
