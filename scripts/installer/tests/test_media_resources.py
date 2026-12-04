"""Manifest controls use explicitly synthetic executable headers and version probes."""

import json
import struct
from pathlib import Path

import pytest

from nexus_installer.engine import media_resources as media
from nexus_installer.engine.ffmpeg_provisioner import FfmpegProvisioner


@pytest.fixture
def candidate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(media, "host_identity", lambda: ("win32", "x64"))
    monkeypatch.setattr(
        media,
        "run_command",
        lambda argv, timeout: (0, Path(argv[0]).stem + " version controlled-1\n", ""),
    )
    header = bytearray(256)
    header[:2] = b"MZ"
    struct.pack_into("<I", header, 60, 128)
    header[128:132] = b"PE\0\0"
    struct.pack_into("<H", header, 132, 0x8664)
    for tool in ("ffmpeg", "ffprobe"):
        (tmp_path / f"{tool}.exe").write_bytes(header)
    media.write_media_manifest(tmp_path)
    return tmp_path


def test_controlled_manifest_roundtrip(candidate: Path) -> None:
    result = media.verify_media_resources(candidate)
    assert result["architecture"] == "x64"
    assert set(result["binaries"]) == {"ffmpeg", "ffprobe"}
    with pytest.raises(FileExistsError):
        media.write_media_manifest(candidate)


def test_hash_failure_precedes_execution(
    candidate: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (candidate / "ffprobe.exe").write_bytes(b"tampered")
    calls = []
    monkeypatch.setattr(
        media, "run_command", lambda *args, **kwargs: calls.append(args)
    )
    with pytest.raises(ValueError, match="hash mismatch"):
        media.verify_media_resources(candidate)
    assert calls == []


@pytest.mark.parametrize(
    "field,value",
    [
        ("architecture", "arm64"),
        ("schemaVersion", 2),
        ("schemaVersion", True),
        ("platform", "linux"),
    ],
)
def test_mismatched_manifest(candidate: Path, field: str, value: object) -> None:
    file = candidate / media.MANIFEST_NAME
    manifest = json.loads(file.read_text())
    manifest[field] = value
    file.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="mismatched"):
        media.verify_media_resources(candidate)


def test_wrong_binary_architecture(candidate: Path) -> None:
    file = candidate / "ffprobe.exe"
    header = bytearray(file.read_bytes())
    struct.pack_into("<H", header, 132, 0xAA64)
    file.write_bytes(header)
    manifest_file = candidate / media.MANIFEST_NAME
    manifest = json.loads(manifest_file.read_text())
    manifest["binaries"]["ffprobe"]["sha256"] = media._digest(file)
    manifest_file.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="architecture mismatch"):
        media.verify_media_resources(candidate)


def test_missing_binary(candidate: Path) -> None:
    (candidate / "ffmpeg.exe").unlink()
    with pytest.raises(ValueError, match="missing binary"):
        media.verify_media_resources(candidate)


def test_provisioner_retains_verified_manifest(
    candidate: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = candidate / "installed"
    monkeypatch.setattr(
        "nexus_installer.engine.ffmpeg_provisioner.runtime_ffmpeg_root", lambda: target
    )
    monkeypatch.setattr(
        "nexus_installer.engine.ffmpeg_provisioner.is_windows", lambda: True
    )
    provisioner = FfmpegProvisioner(candidate.parent)
    provisioner._payload = candidate
    logs = []
    result = provisioner.install(lambda text, level: logs.append((text, level)))
    assert result
    assert media.verify_media_resources(target) == media.verify_media_resources(
        candidate
    )
    result = provisioner.verify(lambda text, level: logs.append((text, level)))
    assert result
    (target / "ffprobe.exe").write_bytes(b"changed-after-install")
    result = provisioner.verify(lambda text, level: logs.append((text, level)))
    assert not result


def test_current_runtime_port_refuses_missing_payload(tmp_path: Path) -> None:
    from nexus_installer.engine.runtime_provisioner import provision_media_tools

    logs = []
    result = provision_media_tools(
        tmp_path, lambda text, level: logs.append((text, level))
    )
    assert not result
    assert any("ffmpeg payload missing" in text for text, _ in logs)
