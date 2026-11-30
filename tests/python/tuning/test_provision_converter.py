"""Converter provisioning controls over an in-memory archive; no network."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
from pathlib import Path
import tarfile

import pytest

from runtimes.tuning import provision_converter as pc

FILES = {
    "convert_hf_to_gguf.py": b"print('convert')\n",
    "conversion/__init__.py": b"SUFFIX = 1\n",
}


def manifest(files: dict[str, bytes] = FILES) -> dict:
    return {
        "commit": "a" * 40,
        "license": "MIT",
        "archive": "https://example.invalid/archive.tar.gz",
        "files": {
            name: hashlib.sha256(data).hexdigest() for name, data in files.items()
        },
    }


def opener_for(members: dict[str, bytes]):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name, data in {
            "repo-x/README": b"other",
            **{f"repo-x/{k}": v for k, v in members.items()},
        }.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    payload = buffer.getvalue()
    return lambda _url, timeout: contextlib.closing(io.BytesIO(payload))


def test_pinned_files_install_atomically_and_reuse(tmp_path: Path) -> None:
    dest = tmp_path / "converter"
    assert pc.provision(dest, opener_for(FILES), manifest())["reused"] is False
    assert (dest / "conversion/__init__.py").read_bytes() == FILES[
        "conversion/__init__.py"
    ]
    assert not (dest / "README").exists()
    assert (
        pc.provision(
            dest, lambda *_a, **_k: pytest.fail("network on reuse"), manifest()
        )["reused"]
        is True
    )


@pytest.mark.parametrize(
    ("members", "error"),
    [
        ({**FILES, "conversion/__init__.py": b"tampered"}, "converter-file-mismatch"),
        (
            {"convert_hf_to_gguf.py": FILES["convert_hf_to_gguf.py"]},
            "converter-files-missing",
        ),
    ],
)
def test_unverified_archive_leaves_nothing(tmp_path: Path, members, error) -> None:
    with pytest.raises(ValueError, match=error):
        pc.provision(tmp_path / "converter", opener_for(members), manifest())
    assert list(tmp_path.iterdir()) == []


def test_download_failure_is_typed(tmp_path: Path) -> None:
    def offline(*_args, **_kwargs):
        raise OSError("offline")

    with pytest.raises(ValueError, match="converter-download-failed"):
        pc.provision(tmp_path / "converter", offline, manifest())
    assert list(tmp_path.iterdir()) == []


def test_owned_converter_missing_a_pinned_file_is_replaced(tmp_path: Path) -> None:
    # v2.17.0 T111: a folder provisioned before gguf-py joined the manifest has
    # the same commit and entry script but lacks the new files; it must be
    # completed, not reused.
    dest = tmp_path / "converter"
    old = {"convert_hf_to_gguf.py": FILES["convert_hf_to_gguf.py"]}
    pc.provision(dest, opener_for(old), manifest(old))
    grown = {**FILES, "gguf-py/gguf/__init__.py": b"LOCAL = True\n"}
    assert pc.installed(dest, manifest(grown)) is False
    assert pc.provision(dest, opener_for(grown), manifest(grown))["reused"] is False
    assert (dest / "gguf-py/gguf/__init__.py").read_bytes() == b"LOCAL = True\n"
    assert pc.installed(dest, manifest(grown)) is True
    assert not list(tmp_path.glob(".converter.*"))


def test_foreign_destination_is_never_replaced(tmp_path: Path) -> None:
    dest = tmp_path / "converter"
    dest.mkdir()
    (dest / "user.txt").write_text("keep", encoding="utf-8")
    with pytest.raises(ValueError, match="converter-target-exists"):
        pc.provision(dest, opener_for(FILES), manifest())
    assert (dest / "user.txt").read_text(encoding="utf-8") == "keep"


def test_manifest_rejects_escaping_paths(tmp_path: Path) -> None:
    bad = {**manifest(), "files": {**manifest()["files"], "../evil.py": "0" * 64}}
    file = tmp_path / "m.json"
    file.write_text(json.dumps(bad), encoding="utf-8")
    with pytest.raises(ValueError, match="converter-manifest-invalid"):
        pc.load_manifest(file)


def test_committed_manifest_pins_the_entry_and_license() -> None:
    pinned = pc.load_manifest()
    assert pinned["license"] == "MIT" and "LICENSE" in pinned["files"]
    assert pinned["archive"].endswith(pinned["commit"])
