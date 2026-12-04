"""Exercise source provenance through the real producer and payload consumer."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from nexus_installer.engine.desktop_payload import (
    SOURCE_STAMP_FILENAME,
    StageError,
    sha256_file,
    source_snapshot,
    stage_desktop_payload,
    verify_embedded_payload,
    verify_staged_source,
)
from nexus_installer.engine.desktop_provisioner import DesktopProvisioner
from nexus_installer.installer_state import InstallerState

from .payload_stamp_fixtures import source_tree, staged_fixture, stamp_bundle


@pytest.mark.parametrize("change", ["modify", "add", "delete"])
def test_same_timestamp_source_change_refuses_before_staging(
    tmp_path: Path,
    change: str,
) -> None:
    repo = source_tree(tmp_path / "source")
    bundle = tmp_path / "Nexus_2.4.1_x64-setup.exe"
    bundle.write_bytes(b"synthetic-unit-payload")
    stamp_bundle(repo, bundle)
    source = repo / "core" / "engine.ts"
    original_time = source.stat().st_mtime_ns
    if change == "modify":
        source.write_text("changed source", encoding="utf-8")
        os.utime(source, ns=(original_time, original_time))
    elif change == "add":
        (repo / "core" / "new.ts").write_text("new source", encoding="utf-8")
    else:
        source.unlink()
    os.utime(bundle, None)
    dest = tmp_path / "out"
    with pytest.raises(StageError, match="stale"):
        stage_desktop_payload(bundle, dest, "2.4.1", repo_root=repo)
    assert not dest.exists()


@pytest.mark.parametrize(
    "damage", ["missing", "json", "payload", "version", "digest", "path", "duplicate"]
)
def test_invalid_stamp_refuses_before_staging(tmp_path: Path, damage: str) -> None:
    repo = source_tree(tmp_path / "source")
    bundle = tmp_path / "Nexus_2.4.1_x64-setup.exe"
    bundle.write_bytes(b"synthetic-unit-payload")
    stamp_path = stamp_bundle(repo, bundle)
    stamp = json.loads(stamp_path.read_text(encoding="utf-8"))
    if damage == "missing":
        stamp_path.unlink()
    elif damage == "json":
        stamp_path.write_text("{", encoding="utf-8")
    elif damage == "payload":
        bundle.write_bytes(b"damaged-unit-payload")
    else:
        if damage == "version":
            stamp["version"] = "0.0.0"
        elif damage == "digest":
            stamp["sourceSha256"] = "0" * 64
        elif damage == "path":
            stamp["sourceFiles"][0]["path"] = "../outside.ts"
        else:
            stamp["sourceFiles"].append(stamp["sourceFiles"][0])
        stamp_path.write_text(json.dumps(stamp), encoding="utf-8")
    dest = tmp_path / "out"
    with pytest.raises(StageError):
        stage_desktop_payload(bundle, dest, "2.4.1", repo_root=repo)
    assert not dest.exists()


def test_existing_stager_lock_and_payload_are_preserved(tmp_path: Path) -> None:
    payload = staged_fixture(tmp_path)
    before = {item.name: item.read_bytes() for item in payload.iterdir()}
    lock = payload / ".staging.lock"
    lock.write_text("other writer", encoding="utf-8")
    with pytest.raises(StageError, match="already running"):
        stage_desktop_payload(
            tmp_path / "Nexus-Desktop_2.1.0_x64-setup.exe",
            payload,
            "2.1.0",
            repo_root=tmp_path / "source",
        )
    assert lock.read_text(encoding="utf-8") == "other writer"
    assert all((payload / name).read_bytes() == data for name, data in before.items())


def test_freezer_rechecks_source_without_changing_staged_bytes(tmp_path: Path) -> None:
    payload = staged_fixture(tmp_path)
    repo = tmp_path / "source"
    before = {item.name: item.read_bytes() for item in payload.iterdir()}
    assert verify_staged_source(payload, repo)["version"] == "2.1.0"
    (repo / "core" / "engine.ts").write_text("post-staging edit", encoding="utf-8")
    with pytest.raises(StageError, match="stale"):
        verify_staged_source(payload, repo)
    assert all((payload / name).read_bytes() == data for name, data in before.items())


def test_frozen_consumer_refuses_tampered_stamp_without_dispatch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = staged_fixture(tmp_path)
    (payload / SOURCE_STAMP_FILENAME).write_text("{}", encoding="utf-8")
    monkeypatch.setattr(
        "nexus_installer.engine.desktop_provisioner.embedded_payload_dir",
        lambda: payload,
    )
    dispatched: list[str] = []
    monkeypatch.setattr(
        DesktopProvisioner,
        "_dispatch_install",
        lambda *args: dispatched.append("called"),
    )
    state = InstallerState()
    assert DesktopProvisioner().install(state, lambda *args: None) is False
    assert dispatched == []
    assert state.step_failures


def _run(args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # nexus: console-window-ok creationflags sets CREATE_NO_WINDOW below
        args,
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )


def test_actual_node_producer_matches_python_and_refuses_midbuild_edits(
    tmp_path: Path,
) -> None:
    actual_root = Path(__file__).resolve().parents[3]
    repo = source_tree(tmp_path / "source")
    git = shutil.which("git")
    node = shutil.which("node")
    assert git and node, "Git and Node are required to verify the build producer"
    # Shared clone provides a real existing HEAD without creating a test commit.
    _run(
        [
            git,
            "clone",
            "--shared",
            "--no-checkout",
            str(actual_root),
            str(tmp_path / "git-source"),
        ],
        tmp_path,
    )
    shutil.move(str(tmp_path / "git-source" / ".git"), repo / ".git")
    bundle = tmp_path / "Nexus_2.4.1_x64-setup.exe"
    bundle.write_bytes(b"synthetic-cross-language-payload")
    module = (actual_root / "scripts" / "desktop-source-stamp.mjs").as_uri()
    producer = (
        f"import {{captureSourceSnapshot,writeSourceStamp}} from {json.dumps(module)};"
        " const root=process.argv[1],bundle=process.argv[2];"
        " const before=captureSourceSnapshot(root);"
        " writeSourceStamp(root,bundle,before);console.log(JSON.stringify(before));"
    )
    result = _run(
        [node, "--input-type=module", "-e", producer, str(repo), str(bundle)], repo
    )
    before = json.loads(result.stdout)
    assert before["files"] == source_snapshot(repo)
    assert before["dirty"] is True
    if os.name == "nt":
        stage_desktop_payload(bundle, tmp_path / "out", "2.4.1", repo_root=repo)
        assert verify_embedded_payload(tmp_path / "out")["sha256"] == sha256_file(
            bundle
        )
    else:
        with pytest.raises(StageError, match="platform"):
            stage_desktop_payload(bundle, tmp_path / "out", "2.4.1", repo_root=repo)
    (bundle.parent / SOURCE_STAMP_FILENAME).unlink()
    refused = (
        "import fs from 'node:fs';"
        f"import {{captureSourceSnapshot,writeSourceStamp}} from {json.dumps(module)};"
        " const root=process.argv[1],bundle=process.argv[2];"
        " const before=captureSourceSnapshot(root);"
        " fs.writeFileSync(root+'/core/engine.ts','edited during build');"
        " try {writeSourceStamp(root,bundle,before);process.exitCode=5;}"
        " catch(e) {if(!String(e).includes('changed during the build')) throw e;}"
    )
    _run([node, "--input-type=module", "-e", refused, str(repo), str(bundle)], repo)
    assert not (bundle.parent / SOURCE_STAMP_FILENAME).exists()
