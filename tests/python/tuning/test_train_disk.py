"""Disk-space refusals for the merge and export step; not trained-model proof."""

from __future__ import annotations

import errno
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from runtimes.tuning import train


def test_weights_bytes_counts_only_safetensors(tmp_path: Path) -> None:
    (tmp_path / "model.safetensors").write_bytes(b"x" * 10)
    (tmp_path / "config.json").write_bytes(b"{}")
    assert train.weights_bytes(tmp_path) == 10


def test_insufficient_space_refuses_before_writing(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(train.shutil, "disk_usage", lambda _: SimpleNamespace(free=99))
    with pytest.raises(ValueError, match="training-disk-space-insufficient"):
        train.require_disk_space(tmp_path, 100)
    train.require_disk_space(tmp_path, 99)


def test_a_full_disk_mid_export_is_reported_as_a_typed_error(
    tmp_path: Path, monkeypatch, capsys
) -> None:
    def full(_args):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(train, "train", full)
    monkeypatch.setattr(train, "hold_system_awake", lambda _active: None)
    code = train.main(
        [
            "--job-id",
            "j",
            "--dataset",
            "d",
            "--base-model",
            "b",
            "--out",
            str(tmp_path / "o"),
        ]
    )
    assert code == 2
    assert (
        json.loads(capsys.readouterr().err)["error"]
        == "training-disk-space-insufficient"
    )
