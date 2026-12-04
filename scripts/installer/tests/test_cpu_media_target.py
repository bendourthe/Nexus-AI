"""v2.17.0 T092 (WN-10): a pinned CPU media target for hosts without a GPU target.

Voice (Whisper STT, Kokoro TTS) shares the media environment. Before this, a
host with no GPU, or a GPU with no pinned wheels, got UNSUPPORTED_GPU and no
environment, so voice fell back to a bare interpreter without its packages.
"""

from __future__ import annotations

import importlib.util
import json
import re
from pathlib import Path
from unittest.mock import patch

import pytest

from nexus_installer.engine import diffusion_venv_provisioner as dvp

REPO_ROOT = Path(__file__).resolve().parents[3]
CPU_TARGETS = {"win-x64-cpu": "win_amd64", "linux-x64-cpu": "linux_x86_64"}


def _lock() -> dict:
    manifest, _fingerprint = dvp.load_diffusion_manifest()
    return manifest


@pytest.mark.parametrize(("key", "platform_tag"), sorted(CPU_TARGETS.items()))
def test_cpu_target_pins_hashed_cpu_wheels_for_each_supported_abi(
    key: str, platform_tag: str
) -> None:
    target = _lock()["targets"][key]
    assert target["backend"] == "cpu"
    assert target["torchIndexUrl"] == "https://download.pytorch.org/whl/cpu"
    assert target["torchRequirements"] == [
        "torch==2.5.1",
        "torchvision==0.20.1",
        "torchaudio==2.5.1",
    ]
    artifacts = target["referenceArtifacts"]
    for abi in ("cp311", "cp312"):
        names = sorted(a["name"] for a in artifacts if a["pythonAbi"] == abi)
        assert names == ["torch", "torchaudio", "torchvision"]
    for artifact in artifacts:
        assert re.fullmatch(r"[0-9a-f]{64}", artifact["sha256"])
        assert artifact["size"] > 0
        assert artifact["url"].startswith("https://download-r2.pytorch.org/whl/cpu/")
        assert artifact["filename"].endswith(
            f"+cpu-{artifact['pythonAbi']}-{artifact['pythonAbi']}-{platform_tag}.whl"
        )
    assert len({a["sha256"] for a in artifacts}) == len(artifacts)


@pytest.mark.parametrize(
    ("os_name", "vendor", "expected"),
    [
        ("windows", "nvidia", "win-x64-nvidia"),
        ("windows", "none", "win-x64-cpu"),
        ("windows", "", "win-x64-cpu"),
        ("windows", "intel", "win-x64-cpu"),
        ("windows", "amd", "win-x64-cpu"),
        ("linux", "nvidia", "linux-x64-nvidia"),
        ("linux", "none", "linux-x64-cpu"),
        ("macos", "apple", "mac-x64-apple"),
        ("macos", "none", None),
    ],
)
def test_host_selects_its_gpu_target_or_the_cpu_target(
    os_name: str, vendor: str, expected: str | None
) -> None:
    targets = dict.fromkeys(
        [
            "win-x64-nvidia",
            "linux-x64-nvidia",
            "mac-x64-apple",
            "win-x64-cpu",
            "linux-x64-cpu",
        ],
        {},
    )
    with (
        patch("platform.machine", return_value="AMD64"),
        patch.object(dvp, "is_windows", return_value=os_name == "windows"),
        patch.object(dvp, "is_macos", return_value=os_name == "macos"),
    ):
        assert dvp.select_diffusion_target(targets, vendor) == expected


def test_no_cpu_target_still_reports_an_unsupported_gpu(tmp_path: Path) -> None:
    lock = json.loads(
        (REPO_ROOT / "scripts/installer/build/versions.lock.json").read_text("utf-8")
    )
    for key in CPU_TARGETS:
        del lock["diffusion"]["targets"][key]
    path = tmp_path / "versions.lock.json"
    path.write_text(json.dumps(lock), "utf-8")
    provisioner = dvp.DiffusionVenvProvisioner(tmp_path, python_executable="python")
    with (
        patch.object(dvp, "is_windows", return_value=True),
        patch.object(dvp, "is_macos", return_value=False),
    ):
        result = provisioner.provision_verified(
            lambda *_: None, gpu_vendor="none", manifest_path=path
        )
    assert result.failure_code == "UNSUPPORTED_GPU"


def test_cpu_target_with_a_placeholder_hash_is_rejected(tmp_path: Path) -> None:
    lock = json.loads(
        (REPO_ROOT / "scripts/installer/build/versions.lock.json").read_text("utf-8")
    )
    lock["diffusion"]["targets"]["win-x64-cpu"]["referenceArtifacts"][0]["sha256"] = (
        "0" * 64
    )
    path = tmp_path / "versions.lock.json"
    path.write_text(json.dumps(lock), "utf-8")
    with pytest.raises(ValueError, match="win-x64-cpu contains an unverified artifact"):
        dvp.load_diffusion_manifest(path)


def test_in_place_repair_finds_the_cpu_target() -> None:
    spec = importlib.util.spec_from_file_location(
        "media_repair", REPO_ROOT / "runtimes/diffusion/repair.py"
    )
    assert spec and spec.loader
    repair = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(repair)
    with (
        patch("platform.machine", return_value="AMD64"),
        patch.object(repair.sys, "platform", "win32"),
    ):
        assert repair._target_key("cpu") == "win-x64-cpu"
        assert repair._target_key("cuda") == "win-x64-nvidia"
    with (
        patch("platform.machine", return_value="x86_64"),
        patch.object(repair.sys, "platform", "linux"),
    ):
        assert repair._target_key("cpu") == "linux-x64-cpu"
