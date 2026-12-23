"""Check a failed pip-audit report without suppressing the original advisory."""

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

START = datetime(2026, 12, 22, 5, 27, tzinfo=timezone.utc)
EXPIRES = START + timedelta(days=7)
ADVISORIES = {"CVE-2026-137940", "GHSA-rr9w-vmjp-9cg9"}


def accepted(report, now):
    if not START <= now < EXPIRES:
        return False
    found = False
    for dep in report["dependencies"]:
        if (not dep.get("name") or not dep.get("version") or "skip_reason" in dep
                or not isinstance(dep.get("vulns"), list)):
            return False
        for vuln in dep["vulns"]:
            if (dep["name"].lower() != "pillow" or dep["version"] != "13.0.0"
                    or vuln.get("id") not in ADVISORIES or vuln.get("fix_versions") != []):
                return False
            found = True
    return found


if __name__ == "__main__":
    report = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    if sys.argv[2] != "1" or not accepted(report, datetime.now(timezone.utc)):
        raise SystemExit("Audit failure outside the approved Pillow exception")
    print(f"::warning::Pillow 13.0.0 CVE-2026-137940 remains unpatched. Exception expires {EXPIRES.isoformat()}")
