"""Only the approved unpatched Pillow advisory can pass during its seven-day window."""

from datetime import timedelta
from unittest import TestCase

from scripts.pip_audit_gate import START, accepted


class TestAuditGate(TestCase):
    def setUp(self):
        self.vuln = {"id": "CVE-2026-137940", "fix_versions": []}
        self.dep = {"name": "Pillow", "version": "13.0.0", "vulns": [self.vuln]}
        self.report = {"dependencies": [self.dep]}

    def test_bounds_and_alias(self):
        self.assertFalse(accepted(self.report, START - timedelta(seconds=1)))
        self.assertTrue(accepted(self.report, START))
        self.vuln["id"] = "GHSA-rr9w-vmjp-9cg9"
        self.assertTrue(accepted(self.report, START + timedelta(days=7, seconds=-1)))
        self.assertFalse(accepted(self.report, START + timedelta(days=7)))

    def test_untouched_failures(self):
        for changed in ({"version": "13.0.1"}, {"name": "another"}, {"skip_reason": "unresolved"},
                        {"vulns": []}, {"vulns": [self.vuln, {"id": "other"}]},
                        {"vulns": [dict(self.vuln, fix_versions=["13.0.1"])]}):
            with self.subTest(changed=changed):
                self.assertFalse(accepted({"dependencies": [dict(self.dep, **changed)]}, START))
        for other in ({"skip_reason": "unresolved"}, {"vulns": [{"id": "other"}]}, {}):
            self.assertFalse(accepted({"dependencies": [self.dep, other]}, START))
        self.assertFalse(accepted({"dependencies": []}, START))
