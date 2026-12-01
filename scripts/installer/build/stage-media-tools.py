"""Stage an explicit host-matched encoder pair before freezing, without downloads."""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from nexus_installer.engine.media_resources import (  # noqa: E402
    MANIFEST_NAME,
    inspect_media_resources,
    verify_media_resources,
    write_media_manifest,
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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--dest", type=Path, required=True)
    args = parser.parse_args()
    stage(args.source.resolve(), args.dest.resolve())
