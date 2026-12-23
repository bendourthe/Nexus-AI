"""Keep native installer builds within the installer's supported Qt range."""

import shlex
import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("platform", ["linux", "macos"])
def test_build_respects_pyqt_requirement(platform: str) -> None:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))[
        "project"
    ]
    requirement = next(
        dep for dep in project["dependencies"] if dep.startswith("PyQt5>")
    )
    script = (ROOT / "build" / f"build-{platform}.sh").read_text(encoding="utf-8")
    commands = [
        shlex.split(line) for line in script.splitlines() if "pip install" in line
    ]
    assert len(commands) == 1
    command = commands[0]
    assert requirement in command
    assert "||" not in command
    assert "set -euo pipefail" in script
