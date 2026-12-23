"""The post-merge shortcut requires proof for this exact tested tree."""

from unittest import TestCase

from scripts.verified_merge import verified_merge


class TestVerifiedMerge(TestCase):
    def setUp(self):
        self.head, self.tree, self.sha = "a" * 40, "b" * 40, "c" * 40
        self.pr = {
            "number": 230, "merged_at": "2026-12-21", "merge_commit_sha": self.sha,
            "base": {"ref": "develop"}, "head": {"sha": self.head},
        }
        self.run = {"id": 42, "conclusion": "success", "event": "pull_request", "head_sha": self.head}
        self.step = {"name": f"Validated PR 230 tree {self.tree}", "conclusion": "success"}
        self.job = {"name": "ci-required", "conclusion": "success", "steps": [self.step]}
        self.responses = {
            f"commits/{self.sha}/pulls": [self.pr],
            f"actions/workflows/ci.yml/runs?event=pull_request&head_sha={self.head}": {"workflow_runs": [self.run]},
            "actions/runs/42/jobs": {"jobs": [self.job]},
        }

    def verified(self):
        return verified_merge(self.responses.__getitem__, self.sha, "develop", self.tree)

    def test_verified(self):
        self.assertTrue(self.verified())

    def test_direct_push_or_unrelated_merge(self):
        self.pr["merge_commit_sha"] = "d" * 40
        self.assertFalse(self.verified())
        self.responses[f"commits/{self.sha}/pulls"] = []
        self.assertFalse(self.verified())

    def test_incomplete_or_mismatched_evidence(self):
        for obj, field, value in (
            (self.pr, "merged_at", None), (self.pr["base"], "ref", "main"),
            (self.run, "head_sha", "d" * 40), (self.run, "event", "push"),
            (self.run, "conclusion", "failure"), (self.job, "name", "other"),
            (self.job, "conclusion", "skipped"), (self.step, "conclusion", "skipped"),
            (self.step, "name", f"Validated PR 230 tree {'f' * 40}"),
            (self.step, "name", f"Validated PR 231 tree {self.tree}"),
        ):
            with self.subTest(field=field, value=value):
                before = obj[field]
                obj[field] = value
                self.assertFalse(self.verified())
                obj[field] = before
