"""Offline controls only. No desktop, installation, network or inference."""

import shutil
import time
import tempfile
import unittest
from pathlib import Path

from capture import Recorder, Stopped, stop_check
from PIL import Image
from desktop import check_program, check_timers, clock, region_check
from plan import RUBRIC, cases, compare, estimate, save, summarize, validate
from run import assess, check_target, confirm, read, verify_files


class AcceptanceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.cfg = read(Path(__file__).with_name("example.json"))
        for key in ("installer", "app", "node", "portrait", "desk", "lake", "portrait_mask", "desk_mask"):
            self.cfg[key] = str(self.root / key)
        self.plan = list(cases(self.cfg))

    def test_independent_memory_and_attachment_answers(self):
        keys = [c["expect"] for c in self.plan if c.get("action") == "resume"]
        codes = [c["expect"].removeprefix("PK-") for c in self.plan if c.get("action") == "document"]
        self.assertEqual(len(keys + codes), 7)
        self.assertEqual(len(set(keys + codes)), 7)
        for answer in keys + codes:
            prompts = [c["prompt"] for c in self.plan if answer in c.get("prompt", "")]
            self.assertEqual(len(prompts), int(answer in keys))

    def test_clean_target_and_installed_version(self):
        app = self.root / "nexus-shell.exe"
        self.cfg["app"] = str(app)
        self.assertIsNone(check_target(self.cfg))
        app.touch()
        with self.assertRaisesRegex(ValueError, "clean test"):
            check_target(self.cfg)
        def version_info(path, key):
            self.assertEqual(path, str(app))
            self.assertEqual(key, "\\")
            return {"ProductVersionMS": (2 << 16) + 17, "ProductVersionLS": 2 << 16}
        self.cfg["version"] = "2.17.2"
        self.assertEqual(check_target(self.cfg, version_info), "2.17.2")
        self.cfg["version"] = "2.18.0"
        with self.assertRaisesRegex(ValueError, "does not match"):
            check_target(self.cfg, version_info)

    def test_matrix(self):
        validate(self.cfg)
        self.assertEqual(len(self.plan), 51)
        self.assertEqual(len({case["id"] for case in self.plan}), 51)
        self.assertEqual(estimate(self.cfg), (108, 460))
        self.cfg["image"] = ["same", "same"]
        with self.assertRaises(ValueError):
            validate(self.cfg)

    def test_confirmation_is_fresh_and_exact(self):
        prompts = []
        self.assertFalse(confirm(self.cfg, lambda p: prompts.append(p) or "yes"))
        self.assertFalse(confirm(self.cfg, lambda p: prompts[0].split(" to confirm")[0][5:]))
        self.assertTrue(confirm(self.cfg, lambda p: p.split(" to confirm")[0][5:]))

    def test_walkthroughs_add_review_and_downtime(self):
        self.cfg["walkthroughs"] = ["Session replay", "Plan mode"]
        validate(self.cfg)
        self.assertEqual(estimate(self.cfg), (110, 470))
        plan = list(cases(self.cfg))
        self.assertEqual([c["prompt"] for c in plan[-2:]], self.cfg["walkthroughs"])
        self.cfg["walkthroughs"].append("Plan mode")
        with self.assertRaises(ValueError):
            validate(self.cfg)

    def test_stop(self):
        stop_check(self.root)
        (self.root / "STOP").touch()
        with self.assertRaises(Stopped):
            stop_check(self.root)

    def test_repeat_tracks_changed_models_separately(self):
        result = compare({"findings": [{"id": "x", "model": "a"}, {"id": "y"}]},
                         {"findings": [{"id": "x", "model": "b"}, {"id": "z"}]})
        self.assertEqual(result, {"still_open": [], "new_or_changed": ["x", "z"], "no_longer_listed": ["y"]})

    def test_time_drift_and_estimates(self):
        self.assertEqual(clock("1:02:03 elapsed", "elapsed"), 3723)
        self.assertEqual(clock("00:12 left", "left"), 12)
        self.assertIsNone(clock("estimating", "left"))
        self.assertFalse(check_timers([(0, 0, 30), (20, 20, 10)], 30, True))
        for samples in ([], [(1, 1, None), (19, 19, None)], [(0, 0, 90), (20, 20, 88)],
                        [(0, 2, 28), (5, 0, 25)], [(0, 0, 30), (20, 38, 10)]):
            self.assertTrue(check_timers(samples, 30, True))

    def test_mask_separates_an_edit_from_global_replacement(self):
        src, mask, output = [self.root / x for x in ("input.png", "mask.png", "result.png")]
        image = Image.new("RGB", (100, 100), "white")
        image.save(src)
        region = Image.new("L", image.size, 0)
        region.paste(255, (10, 10, 40, 40))
        region.save(mask)
        self.assertEqual(region_check(src, src, mask)["inside"], 0)
        image.paste("green", mask=region)
        image.save(output)
        diff = region_check(src, output, mask)
        self.assertGreater(diff["inside"], 0.04)
        self.assertEqual(diff["outside"], 0)
        Image.new("RGB", image.size, "blue").save(output)
        self.assertGreater(region_check(src, output, mask)["outside"], 0.08)

    def test_agent_edit_and_wrong_implementation(self):
        path = self.root / "add.py"
        path.write_text("def add(a,b): return a+b\ndef subtract(a,b): return a-b")
        check_program(path, True)
        path.write_text("def add(a,b): return a-b")
        with self.assertRaises(ValueError):
            check_program(path)

    def test_all_cases_must_pass_every_dimension(self):
        case = self.plan[:1]
        records = {"installer": dict(status="observed", screens=["one.png"], issues=[])}
        review = {"installer": dict(scores=dict.fromkeys(RUBRIC, 100), reviewed=True, notes="Checked")}
        self.assertTrue(summarize(case, records, review)["passed"])
        self.assertFalse(summarize(self.plan, records, review)["passed"])
        review["installer"]["scores"]["accuracy"] = 89
        self.assertFalse(summarize(case, records, review)["passed"])
        review["installer"]["scores"]["accuracy"] = 100
        records["installer"]["issues"].append("Wrong output")
        self.assertFalse(summarize(case, records, review)["passed"])

    def test_still_cannot_replace_recording(self):
        Image.new("RGB", (20, 20), "blue").save(self.root / "still.png")
        with self.assertRaises(ValueError):
            verify_files(self.root, dict(screens=["still.png"], video="still.png"))

    def test_invalid_review_notes(self):
        records = {"installer": dict(status="observed", screens=["one.png"], issues=[])}
        for notes in [None, True, 4, "   "]:
            review = {"installer": dict(scores=dict.fromkeys(RUBRIC, 95), reviewed=True, notes=notes)}
            self.assertFalse(summarize(self.plan[:1], records, review)["passed"])

    def test_missing_evidence_and_open_inventory(self):
        save(self.root / "plan.json", self.plan[:1])
        save(self.root / "records.json", {"installer": dict(status="observed", screens=["one.png"], video="one.mp4", issues=[])})
        save(self.root / "reviews.json", {"installer": dict(scores=dict.fromkeys(RUBRIC, 100), reviewed=True, notes="<script>")})
        save(self.root / "inventory.json", ["Studio"])
        save(self.root / "coverage.json", {})
        self.assertFalse(assess(self.root)["passed"])
        self.assertNotIn("<script>", (self.root / "report.html").read_text())
        for name in ["one.png", "one.mp4"]:
            (self.root / name).write_bytes(b"fixture")
        self.assertFalse(assess(self.root)["passed"])
        save(self.root / "coverage.json", {"Studio": dict(observed="opened", score=95, evidence=["one.png"])})
        self.assertFalse(assess(self.root)["passed"])

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "Media tools missing")
    def test_verified_media_and_tampering(self):
        record = dict(status="observed", screens=[], issues=[])
        with Recorder(self.root, "installer", record) as capture:
            for i in range(6):
                capture.frame(Image.linear_gradient("L").rotate(i * 30), "sample" if i == 0 else None)
                time.sleep(0.25)
        record["hashes"] = verify_files(self.root, record)
        save(self.root / "plan.json", self.plan[:1])
        save(self.root / "records.json", {"installer": record})
        save(self.root / "reviews.json", {"installer": dict(scores=dict.fromkeys(RUBRIC, 95), reviewed=True, notes="Checked")})
        save(self.root / "inventory.json", ["Studio"])
        save(self.root / "coverage.json", {"Studio": dict(observed="opened", score=95, evidence=record["screens"])})
        self.assertTrue(assess(self.root)["passed"])
        save(self.root / "coverage.json", {"Studio": dict(observed="  ", score=95, evidence=record["screens"])})
        self.assertFalse(assess(self.root)["passed"])
        save(self.root / "coverage.json", {"Studio": dict(observed="opened", score=95, evidence=record["screens"])})
        Image.new("RGB", (100, 100), "blue").save(self.root / record["screens"][0])
        self.assertFalse(assess(self.root)["passed"])


if __name__ == "__main__":
    unittest.main()
