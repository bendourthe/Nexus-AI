"""Stage a verified, host-matched encoder pair before freezing."""

from __future__ import annotations

import argparse
import hashlib
import shutil
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from nexus_installer.engine.media_resources import (  # noqa: E402
    MANIFEST_NAME,
    host_identity,
    inspect_media_resources,
    verify_media_resources,
    write_media_manifest,
)

WINDOWS_BUILD = "ffmpeg-N-129501-g48f73e9288-win64-gpl"
WINDOWS_ARCHIVE_URL = (
    "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/"
    f"autobuild-2026-12-04-12-45/{WINDOWS_BUILD}.zip"
)
WINDOWS_ARCHIVE_SHA256 = (
    "cb0323c3696f540cf547076ad32bbaf932cd502c066e80dff79aba497e2586f7"
)


def stage(source: Path, dest: Path) -> None:
    identity = (
        verify_media_resources(source)
        if (source / MANIFEST_NAME).exists()
        else inspect_media_resources(source)
    )
    if dest.exists() and any(dest.iterdir()):
        if verify_media_resources(dest) != identity:
            raise ValueError(
                "Staged media identity differs; choose an empty destination"
            )
        return
    dest.mkdir(parents=True, exist_ok=True)
    for entry in identity["binaries"].values():
        shutil.copy2(source / entry["file"], dest / entry["file"])
    write_media_manifest(dest)
    if verify_media_resources(dest) != identity:
        raise ValueError("Media source changed during staging")


def stage_pinned_windows(dest: Path) -> None:
    if host_identity() != ("win32", "x64"):
        raise ValueError("The pinned FFmpeg build requires Windows x64")

    with TemporaryDirectory(prefix="nexus-windows-media-") as directory:
        source = Path(directory)
        archive = source / "ffmpeg.zip"
        with (
            urlopen(WINDOWS_ARCHIVE_URL, timeout=60) as response,
            archive.open("wb") as output,
        ):
            shutil.copyfileobj(response, output)
        with archive.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if digest != WINDOWS_ARCHIVE_SHA256:
            raise ValueError(f"Pinned FFmpeg archive SHA-256 mismatch: {digest}")

        with ZipFile(archive) as bundle:
            for name in ("ffmpeg.exe", "ffprobe.exe"):
                with (
                    bundle.open(f"{WINDOWS_BUILD}/bin/{name}") as entry,
                    (source / name).open("wb") as output,
                ):
                    shutil.copyfileobj(entry, output)
        stage(source, dest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--source", type=Path)
    source.add_argument("--pinned-windows", action="store_true")
    parser.add_argument("--dest", type=Path, required=True)
    args = parser.parse_args()
    if args.pinned_windows:
        stage_pinned_windows(args.dest.resolve())
    else:
        stage(args.source.resolve(), args.dest.resolve())
