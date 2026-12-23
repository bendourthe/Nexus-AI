"""Synthetic checks only. No live drafts, network, model, or reviewer."""
import copy
import unittest

from verify_trial import PROTOCOL, digest, prepare, verify


class TrialChecks(unittest.TestCase):
    def setUp(self):
        self.briefs, self.plan = prepare(PROTOCOL.read_bytes())
        self.rows = []
        for attempt in self.plan["attempts"]:
            post = "Synthetic " + attempt["id"]
            self.rows.append(dict(attempt, attempt_id=attempt["id"], status="complete",
                                  output=post, output_sha256=digest(post), wall_ms=100,
                                  prompt_tokens=12, generated_tokens=5, ram_bytes=1024,
                                  peak_gpu_bytes=0, temperature=0, seed=2212, max_tokens=128,
                                  endpoint="http://127.0.0.1:11434", runtime_revision="fixture",
                                  model_digest="b" * 64))

    def test_pairing(self):
        pairs = verify(self.briefs, self.plan, self.rows)
        self.assertEqual(len(pairs), 24)
        self.assertEqual(pairs[0]["facts"], "The beta opens Tuesday for 12 volunteers.")
        self.assertEqual(pairs[16]["facts"], self.briefs[17])
        self.assertTrue(all(set(p) == {"case", "brief", "facts", "A", "B"} for p in pairs))
        presentation = [p["A"].endswith(":baseline") for p in pairs]
        generation = [r["id"].endswith(":baseline") for r in self.rows[2::2]]
        self.assertEqual((sum(presentation), sum(generation)), (12, 12))
        self.assertNotEqual(presentation, generation)

    def test_corrupted_ledger(self):
        for key, value in dict(attempt_id="0:baseline", status="failed", output="tampered",
                               id="0:baseline", input_sha256="x", system_sha256="x", wall_ms=90001,
                               temperature=False, seed=0, generated_tokens=129, prompt_tokens=0,
                               peak_gpu_bytes=-1, model_digest="a" * 64, runtime_revision="other",
                               endpoint="http://example.invalid:11434").items():
            with self.subTest(key=key), self.assertRaises(ValueError):
                rows = copy.deepcopy(self.rows)
                rows[-1][key] = value
                verify(self.briefs, self.plan, rows)
        with self.assertRaises(ValueError):
            verify(self.briefs, self.plan, self.rows[:-1])

    def test_pilot_format(self):
        self.assertEqual(verify(self.briefs, self.plan, self.rows[:2], pilot=True), [])
        with self.assertRaises(ValueError):
            verify(self.briefs, self.plan, self.rows, pilot=True)
        for post in (" ", "x" * 281, "first\nsecond", "Option A: a Option B: b"):
            with self.subTest(post=post), self.assertRaises(ValueError):
                self.rows[0].update(output=post, output_sha256=digest(post))
                verify(self.briefs, self.plan, self.rows[:2], pilot=True)


if __name__ == "__main__":
    unittest.main()
