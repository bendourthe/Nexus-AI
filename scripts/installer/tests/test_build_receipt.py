"""v2.17.0 T088 (DF-190): the frozen build receipt binds every bundled resource."""

from __future__ import annotations

import json
import re
import shutil
from pathlib import Path

import pytest

from nexus_installer.engine.build_receipt import (
    build_receipt,
    receipt_resources,
    verify_build_receipt,
    write_build_receipt,
)

SPEC = Path(__file__).resolve().parents[1] / "build" / "nexus-installer.spec"


def _sources(tmp_path: Path) -> list[tuple[str, str]]:
    (tmp_path / "src" / "runtimes" / "diffusion").mkdir(parents=True)
    (tmp_path / "src" / "runtimes" / "diffusion" / "main.py").write_text("print(1)\n")
    (tmp_path / "src" / "runtimes" / "README.md").write_text("runtimes\n")
    (tmp_path / "src" / "catalog.json").write_text('{"models": []}\n')
    (tmp_path / "src" / "ffmpeg.exe").write_bytes(b"MZ fake encoder")
    return [
        (str(tmp_path / "src" / "catalog.json"), "core/registry"),
        (str(tmp_path / "src" / "runtimes"), "runtimes"),
        (str(tmp_path / "src" / "ffmpeg.exe"), "payload/ffmpeg-windows"),
    ]


def _bundle(tmp_path: Path, receipt: dict) -> Path:
    """Lay the files out as the frozen bundle would."""
    bundle = tmp_path / "bundle"
    sources = {
        "core/registry/catalog.json": tmp_path / "src" / "catalog.json",
        "runtimes/diffusion/main.py": tmp_path
        / "src"
        / "runtimes"
        / "diffusion"
        / "main.py",
        "runtimes/README.md": tmp_path / "src" / "runtimes" / "README.md",
        "payload/ffmpeg-windows/ffmpeg.exe": tmp_path / "src" / "ffmpeg.exe",
    }
    for entry in receipt["resources"]:
        target = bundle / entry["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(sources[entry["path"]], target)
    return bundle


def test_receipt_lists_every_file_with_its_digest(tmp_path: Path) -> None:
    receipt = build_receipt(_sources(tmp_path), version="2.17.0", source_commit="abc")
    assert [e["path"] for e in receipt["resources"]] == [
        "core/registry/catalog.json",
        "payload/ffmpeg-windows/ffmpeg.exe",
        "runtimes/README.md",
        "runtimes/diffusion/main.py",
    ]
    assert receipt["resourceCount"] == 4
    assert all(re.fullmatch(r"[a-f0-9]{64}", e["sha256"]) for e in receipt["resources"])


def test_an_exact_bundle_verifies(tmp_path: Path) -> None:
    receipt = build_receipt(_sources(tmp_path), version="2.17.0", source_commit="abc")
    assert verify_build_receipt(_bundle(tmp_path, receipt), receipt) == []


def test_changed_and_missing_files_are_reported(tmp_path: Path) -> None:
    receipt = build_receipt(_sources(tmp_path), version="2.17.0", source_commit="abc")
    bundle = _bundle(tmp_path, receipt)
    (bundle / "payload" / "ffmpeg-windows" / "ffmpeg.exe").write_bytes(
        b"MZ other encoder"
    )
    (bundle / "runtimes" / "README.md").unlink()
    assert sorted(verify_build_receipt(bundle, receipt)) == [
        "changed: payload/ffmpeg-windows/ffmpeg.exe",
        "missing: runtimes/README.md",
    ]


def test_an_edited_receipt_is_refused(tmp_path: Path) -> None:
    receipt = build_receipt(_sources(tmp_path), version="2.17.0", source_commit="abc")
    bundle = _bundle(tmp_path, receipt)
    receipt["resources"] = receipt["resources"][1:]
    assert "does not match its own digest" in verify_build_receipt(bundle, receipt)[0]


def test_a_missing_resource_or_path_collision_fails_the_build(tmp_path: Path) -> None:
    datas = _sources(tmp_path)
    with pytest.raises(ValueError, match="missing"):
        receipt_resources([*datas, (str(tmp_path / "absent.bin"), ".")])
    (tmp_path / "other").mkdir()
    (tmp_path / "other" / "catalog.json").write_text('{"different": true}\n')
    with pytest.raises(ValueError, match="Two different files"):
        receipt_resources(
            [*datas, (str(tmp_path / "other" / "catalog.json"), "core/registry")]
        )


def test_written_receipt_round_trips(tmp_path: Path) -> None:
    out = tmp_path / "build" / "build-receipt.json"
    written = write_build_receipt(
        _sources(tmp_path), out, version="2.17.0", source_commit="abc"
    )
    assert json.loads(out.read_text("utf-8")) == written


def test_spec_writes_the_receipt_after_every_other_resource() -> None:
    text = SPEC.read_text("utf-8")
    receipt_at = text.index("write_build_receipt(datas")
    appends = [m.start() for m in re.finditer(r"datas\.append\(", text)]
    assert appends[-1] > receipt_at
    assert all(at < receipt_at for at in appends[:-1])
    assert "datas.append((str(_receipt_path), RECEIPT_DIR))" in text
    assert text.index("a = Analysis(") > appends[-1]
