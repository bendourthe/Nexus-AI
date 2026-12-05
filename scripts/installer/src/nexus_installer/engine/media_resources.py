"""Content-bound identity for the bundled media tools, without PATH discovery."""

from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import struct
import sys
import sysconfig
from pathlib import Path
from typing import TypedDict

from nexus_installer.engine.platform_utils import run_command

MANIFEST_NAME = "media-tools.json"


class MediaBinary(TypedDict):
    file: str
    sha256: str
    version: str


class MediaManifest(TypedDict):
    schemaVersion: int
    platform: str
    architecture: str
    binaries: dict[str, MediaBinary]


def host_identity() -> tuple[str, str]:
    system = "win32" if sys.platform == "win32" else sys.platform
    machine = (
        platform.machine()
        or os.environ.get("PROCESSOR_ARCHITECTURE", "")
        or sysconfig.get_platform().removeprefix("win-")
    ).lower()
    arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(
        machine
    )
    if system not in {"win32", "linux", "darwin"} or arch is None:
        raise ValueError(f"Unsupported media host: {system}/{machine}")
    return system, arch


def binary_architectures(file: Path, system: str) -> set[str]:
    with file.open("rb") as stream:
        header = stream.read(4096)
        if system == "win32" and header[:2] == b"MZ" and len(header) >= 64:
            offset = struct.unpack_from("<I", header, 60)[0]
            if offset > 1024 * 1024:
                raise ValueError("Invalid PE header offset")
            stream.seek(offset)
            pe = stream.read(6)
            if pe[:4] == b"PE\0\0" and len(pe) == 6:
                arch = {0x8664: "x64", 0xAA64: "arm64"}.get(
                    struct.unpack_from("<H", pe, 4)[0]
                )
                if arch:
                    return {arch}
        if (
            system == "linux"
            and header[:4] == b"\x7fELF"
            and len(header) >= 20
            and header[4] == 2
            and header[5] in {1, 2}
        ):
            arch = {62: "x64", 183: "arm64"}.get(
                struct.unpack_from("<H" if header[5] == 1 else ">H", header, 18)[0]
            )
            if arch:
                return {arch}
        if system == "darwin" and len(header) >= 8:
            magic = header[:4]
            if magic in {b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf"}:
                cpu = struct.unpack_from("<I" if magic[0] == 0xCF else ">I", header, 4)[
                    0
                ]
                arch = {0x1000007: "x64", 0x100000C: "arm64"}.get(cpu)
                if arch:
                    return {arch}
            if magic in {b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"}:
                count = struct.unpack_from(">I", header, 4)[0]
                stride = 20 if magic[-1] == 0xBE else 32
                if 0 < count <= 16 and len(header) >= 8 + count * stride:
                    return {
                        arch
                        for index in range(count)
                        if (
                            arch := {0x1000007: "x64", 0x100000C: "arm64"}.get(
                                struct.unpack_from(">I", header, 8 + index * stride)[0]
                            )
                        )
                    }
    raise ValueError(f"Unrecognized {system} media executable: {file.name}")


def _digest(file: Path) -> str:
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inspect_media_resources(root: Path) -> MediaManifest:
    """Inspect exact local files before generating a build-time manifest."""
    system, arch = host_identity()
    binaries: dict[str, MediaBinary] = {}
    for tool in ("ffmpeg", "ffprobe"):
        file = root / (tool + (".exe" if system == "win32" else ""))
        if (
            file.is_symlink()
            or not file.is_file()
            or arch not in binary_architectures(file, system)
        ):
            raise ValueError(f"Missing or wrong-architecture media executable: {file}")
        code, stdout, stderr = run_command(
            [str(file.resolve()), "-version"], timeout=15
        )
        lines = (stdout or stderr).splitlines()
        version = lines[0].strip() if lines else ""
        if code != 0 or not version.startswith(f"{tool} version "):
            raise ValueError(f"Media version probe failed: {file}")
        binaries[tool] = {
            "file": file.name,
            "sha256": _digest(file),
            "version": version,
        }
    return {
        "schemaVersion": 1,
        "platform": system,
        "architecture": arch,
        "binaries": binaries,
    }


def write_media_manifest(root: Path) -> MediaManifest:
    """Build/staging action; never repairs an installed manifest during use."""
    manifest = inspect_media_resources(root)
    target = root / MANIFEST_NAME
    with target.open("x", encoding="utf-8") as stream:
        json.dump(manifest, stream, indent=2)
        stream.write("\n")
    return manifest


def verify_media_resources(root: Path) -> MediaManifest:
    """Refuse changed files before executing even a version probe."""
    value = json.loads((root / MANIFEST_NAME).read_text(encoding="utf-8"))
    system, arch = host_identity()
    if (
        not isinstance(value, dict)
        or set(value) != {"schemaVersion", "platform", "architecture", "binaries"}
        or value.get("schemaVersion") != 1
        or type(value.get("schemaVersion")) is not int
        or value.get("platform") != system
        or value.get("architecture") != arch
    ):
        raise ValueError("Unsupported or mismatched media manifest")
    binaries = value.get("binaries")
    if not isinstance(binaries, dict) or set(binaries) != {"ffmpeg", "ffprobe"}:
        raise ValueError("Media manifest requires both tools")
    for tool, entry in binaries.items():
        expected_name = tool + (".exe" if system == "win32" else "")
        if (
            not isinstance(entry, dict)
            or set(entry) != {"file", "sha256", "version"}
            or entry.get("file") != expected_name
            or not isinstance(entry.get("sha256"), str)
            or not re.fullmatch(r"[a-f0-9]{64}", entry["sha256"])
            or not isinstance(entry.get("version"), str)
            or not entry["version"].startswith(f"{tool} version ")
        ):
            raise ValueError(f"Invalid media manifest entry: {tool}")
        file = root / expected_name
        if file.is_symlink() or not file.is_file() or _digest(file) != entry["sha256"]:
            raise ValueError(f"Media hash mismatch or missing binary: {tool}")
        if arch not in binary_architectures(file, system):
            raise ValueError(f"Media architecture mismatch: {tool}")
    observed = inspect_media_resources(root)
    if observed != value:
        raise ValueError("Media version or content differs from its manifest")
    return observed
