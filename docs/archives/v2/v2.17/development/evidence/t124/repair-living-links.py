"""T124: repair unresolved links in living Markdown files.

Input is the NDJSON baseline from docs-layout-refactor's link-baseline.py. A link is
rewritten only when one rule proves its target:

1. current: exactly one tracked, non-archived file ends with the same last two path
   components as the broken target (the file moved, for example src/ to modules/coding/);
2. pinned: the target path existed in git history, so the link points at a GitHub
   permalink of the last commit that still had it (history is never rewritten);
3. otherwise the link is reported for a manual decision and left unchanged.

Archived trees (docs/archive/, docs/archives/) are frozen records and are skipped, as is
any file in --skip (files holding the owner's uncommitted edits). Dry run unless --apply.
Usage: python repair-living-links.py <baseline.ndjson> <report.json> [--apply] [--skip path ...]
"""

from __future__ import annotations

import collections
import json
import posixpath
import re
import subprocess
import sys
from pathlib import Path

REPO_URL = "https://github.com/bendourthe/Nexus-AI/blob"
FROZEN = ("docs/archive/", "docs/archives/")
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def git(*args: str) -> str:
    return subprocess.run(
        ["git", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=NO_WINDOW,
        check=False,
    ).stdout.strip()


def tail(path: str, n: int = 2) -> str:
    return "/".join(path.split("/")[-n:])


def current_target(target: str, paths: set[str]) -> str | None:
    """A unique live file or folder ending in the target's last two components."""
    want = tail(target)
    hits = [
        t
        for t in paths
        if not t.startswith(FROZEN) and (t == want or t.endswith("/" + want))
    ]
    if len(hits) == 1:
        return hits[0]
    # A root-level file linked at the wrong depth (for example docs/AGENTS.md).
    name = posixpath.basename(target)
    if not hits and name in paths:
        return name
    return None


def archived_release_target(target: str, paths: set[str]) -> str | None:
    """docs/vX.Y.Z/<rest> mapped to its closed-release archive copy, when it exists."""
    match = re.fullmatch(
        r"docs/(?:archive/versions/v\d+/)?v(\d+)\.(\d+)\.\d+/(.+)", target
    )
    if not match:
        return None
    major, minor, rest = match.groups()
    for root in ("docs/archive", "docs/archives"):
        candidate = f"{root}/v{major}/v{major}.{minor}/{rest}"
        if candidate in paths:
            return candidate
    return None


def pinned_target(target: str) -> str | None:
    deleting = git("rev-list", "-n", "1", "HEAD", "--", target)
    if not deleting:
        return None
    parent = git("rev-parse", f"{deleting}^")
    if not parent:
        return None
    exists = (
        subprocess.run(
            ["git", "cat-file", "-e", f"{parent}:{target}"],
            creationflags=NO_WINDOW,
            check=False,
        ).returncode
        == 0
    )
    return f"{REPO_URL}/{parent}/{target}" if exists else None


def main() -> int:
    baseline, report_path = Path(sys.argv[1]), Path(sys.argv[2])
    apply = "--apply" in sys.argv
    skip = (
        set(sys.argv[sys.argv.index("--skip") + 1 :]) if "--skip" in sys.argv else set()
    )
    tracked = git("ls-files").splitlines()
    paths = set(tracked) | {posixpath.dirname(t) for t in tracked for _ in [0] if "/" in t}
    for t in tracked:
        parts = t.split("/")[:-1]
        paths.update("/".join(parts[: i + 1]) for i in range(len(parts)))
    rows = [
        json.loads(line)
        for line in baseline.read_text(encoding="utf-8").splitlines()
        if line
    ]
    plan: dict[str, list[tuple[str, str, str]]] = collections.defaultdict(list)
    manual, counts = [], collections.Counter()
    for row in rows:
        source, link, resolved = row["source"], row["link"], row["resolved_target"]
        if source.startswith(FROZEN) or any(source == s or source.startswith(s.rstrip("/") + "/") for s in skip):
            continue
        path, _, fragment = link.partition("#")
        target = resolved.split("#")[0]
        new = current_target(target, paths)
        rule = "current"
        if not new:
            new = archived_release_target(target, paths)
            rule = "archived" if new else rule
        if new:
            new = posixpath.relpath(new, posixpath.dirname(source) or ".")
        else:
            new, rule = pinned_target(target), "pinned"
        if not new:
            manual.append({"source": source, "link": link})
            counts["manual"] += 1
            continue
        plan[source].append((link, new + (f"#{fragment}" if fragment else ""), rule))
        counts[rule] += 1
    changed = 0
    for source, edits in plan.items():
        file = Path(source)
        text = file.read_text(encoding="utf-8")
        for old, new, _ in edits:
            forms = [f"]({old})", f"]({old} ", f"](<{old}>)"]
            hits = sum(text.count(f) for f in forms)
            if hits == 0:
                counts["anchor-missing"] += 1
                manual.append(
                    {"source": source, "link": old, "reason": "link text not found"}
                )
                continue
            for f in forms:
                text = text.replace(f, f.replace(old, new, 1))
        if apply:
            file.write_text(text, encoding="utf-8")
            changed += 1
    report = {
        "apply": apply,
        "counts": counts,
        "filesChanged": changed,
        "edits": {
            s: [{"old": o, "new": n, "rule": r} for o, n, r in e]
            for s, e in plan.items()
        },
        "manual": manual,
    }
    report_path.write_text(json.dumps(report, indent=1), encoding="utf-8")
    print(json.dumps({"apply": apply, "counts": counts, "files": len(plan)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
