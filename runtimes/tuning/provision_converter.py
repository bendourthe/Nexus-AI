"""Install the pinned llama.cpp HF-to-GGUF converter for the tuning export.

Only the files named in gguf-converter-manifest.json are extracted, each one
must match its pinned sha256, and the folder appears atomically. The archive's
own bytes are not trusted or pinned; GitHub does not guarantee them.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tarfile
from typing import IO
import urllib.request
import uuid

MANIFEST = Path(__file__).with_name("gguf-converter-manifest.json")
ENTRY = "convert_hf_to_gguf.py"
MAX_FILE_BYTES = 16 * 1024 * 1024


def load_manifest(file: Path = MANIFEST) -> dict:
    manifest = json.loads(file.read_text(encoding="utf-8"))
    files = manifest.get("files")
    if (
        not isinstance(files, dict)
        or ENTRY not in files
        or len(manifest.get("commit", "")) != 40
    ):
        raise ValueError("converter-manifest-invalid")
    for name in files:
        parts = Path(name).parts
        if Path(name).is_absolute() or ".." in parts or not parts:
            raise ValueError("converter-manifest-invalid")
    return manifest


def _marker(dest: Path) -> dict | None:
    try:
        marker = json.loads((dest / "nexus-converter.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return marker if isinstance(marker, dict) else None


def installed(dest: Path, manifest: dict) -> bool:
    # Every pinned file must be present, not only the entry script: a folder
    # provisioned from an older manifest at the same commit lacks the files
    # added later (v2.17.0 T111: the converter's own gguf-py).
    marker = _marker(dest)
    return (
        marker is not None
        and marker.get("commit") == manifest["commit"]
        and all((dest / name).is_file() for name in manifest["files"])
    )


def extract(archive: IO[bytes], manifest: dict, partial: Path) -> None:
    files: dict[str, str] = manifest["files"]
    found: set[str] = set()
    with tarfile.open(fileobj=archive, mode="r|gz") as stream:
        for member in stream:
            # GitHub archives nest everything under one "<repo>-<commit>/" folder.
            name = member.name.split("/", 1)[1] if "/" in member.name else ""
            if name not in files or not member.isfile() or name in found:
                continue
            if member.size > MAX_FILE_BYTES:
                raise ValueError("converter-file-mismatch")
            data = stream.extractfile(member).read()
            if hashlib.sha256(data).hexdigest() != files[name]:
                raise ValueError("converter-file-mismatch")
            target = partial / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            found.add(name)
    if found != set(files):
        raise ValueError("converter-files-missing")


def provision(
    dest: Path, opener=urllib.request.urlopen, manifest: dict | None = None
) -> dict:
    manifest = manifest or load_manifest()
    if installed(dest, manifest):
        return {"commit": manifest["commit"], "reused": True}
    # A folder this provisioner wrote (it carries the marker) but that is
    # incomplete or older is replaced atomically; anything else is refused.
    owned = dest.exists() and _marker(dest) is not None
    if dest.exists() and not owned:
        raise ValueError("converter-target-exists")
    partial = dest.parent / f".{dest.name}.partial-{uuid.uuid4().hex}"
    partial.mkdir(parents=True)
    try:
        try:
            with opener(manifest["archive"], timeout=60) as response:
                extract(response, manifest, partial)
        except (OSError, tarfile.TarError) as error:
            raise ValueError("converter-download-failed") from error
        marker = {
            "commit": manifest["commit"],
            "license": manifest["license"],
            "files": len(manifest["files"]),
        }
        (partial / "nexus-converter.json").write_text(
            json.dumps(marker), encoding="utf-8"
        )
        if owned:
            stale = dest.parent / f".{dest.name}.stale-{uuid.uuid4().hex}"
            os.replace(dest, stale)
            os.replace(partial, dest)
            shutil.rmtree(stale, ignore_errors=True)
        else:
            os.replace(partial, dest)
        return {"commit": manifest["commit"], "reused": False}
    finally:
        shutil.rmtree(partial, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nexus-tuning-provision-converter")
    parser.add_argument("--dest", required=True)
    args = parser.parse_args(argv)
    try:
        print(json.dumps({"ok": True, **provision(Path(args.dest))}))
        return 0
    except Exception as error:
        print(
            json.dumps(
                {"ok": False, "error": str(error), "type": type(error).__name__}
            ),
            file=sys.stderr,
        )
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
