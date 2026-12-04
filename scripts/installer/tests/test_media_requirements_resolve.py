"""v2.17.0 T088 (DF-119): the pinned media requirements resolve as one set.

A diffusers bump to 0.38.0 left safetensors pinned at 0.5.3, which diffusers
0.38 does not accept (it needs safetensors>=0.8). Every repair and every fresh
media install then failed with PACKAGE_INSTALL_FAILED, while each pin looked
valid on its own. This test has pip resolve the exact pinned set without
installing anything, and fails on a conflict or on a yanked selection.

It needs the package index, so it runs only with NEXUS_LIVE_PYPI=1. Set
NEXUS_LIVE_PYPI_PYTHON to a pip-equipped interpreter matching the media venv
(the uv-managed installer venv has no pip); it defaults to this interpreter.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
LOCK = REPO_ROOT / "runtimes" / "diffusion" / "runtime-lock.json"

pytestmark = pytest.mark.skipif(
    os.environ.get("NEXUS_LIVE_PYPI") != "1",
    reason="needs the package index; set NEXUS_LIVE_PYPI=1",
)


def test_pinned_media_requirements_resolve_without_yanked_versions(
    tmp_path: Path,
) -> None:
    python = os.environ.get("NEXUS_LIVE_PYPI_PYTHON") or sys.executable
    hidden = {
        "stdin": subprocess.DEVNULL,
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0),
    }
    probe = subprocess.run(  # nexus: console-window-ok creationflags
        [python, "-m", "pip", "--version"],
        capture_output=True,
        check=False,
        **hidden,
    )
    if probe.returncode != 0:
        pytest.skip(f"{python} has no pip; set NEXUS_LIVE_PYPI_PYTHON")
    lock = json.loads(LOCK.read_text("utf-8"))
    report = tmp_path / "report.json"
    result = subprocess.run(  # nexus: console-window-ok creationflags
        [
            python,
            "-m",
            "pip",
            "install",
            "--dry-run",
            "--ignore-installed",
            "--quiet",
            "--disable-pip-version-check",
            "--report",
            str(report),
            "--index-url",
            lock["runtimeIndexUrl"],
            *lock["runtimeRequirements"],
        ],
        capture_output=True,
        text=True,
        timeout=900,
        check=False,
        stdin=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    assert result.returncode == 0, (result.stderr or result.stdout)[-2000:]
    selected = json.loads(report.read_text("utf-8"))["install"]
    yanked = [item["metadata"]["name"] for item in selected if item.get("is_yanked")]
    assert yanked == []
