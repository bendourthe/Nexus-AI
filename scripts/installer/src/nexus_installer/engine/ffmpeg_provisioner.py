"""v1.1.0 Phase 14.3/14.4 -- Cross-platform ffmpeg + ffprobe provisioner.

Copies the bundled `ffmpeg` and `ffprobe` binaries from `payload/ffmpeg-<os>/`
into the per-user runtime tree with a content-bound media-tools.json manifest.
The desktop resolves this managed pair directly, without system PATH discovery.
"""

from __future__ import annotations

import os
import shutil
import stat
import tempfile
from collections.abc import Callable
from pathlib import Path

from nexus_installer.engine.media_resources import MANIFEST_NAME, verify_media_resources
from nexus_installer.engine.platform_utils import is_macos, is_windows

LogFn = Callable[[str, str], None]


def runtime_ffmpeg_root() -> Path:
    """Per-OS runtime location for the bundled ffmpeg binaries."""
    if is_windows():
        base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
        return Path(base) / "Nexus" / "runtime" / "ffmpeg"
    if is_macos():
        return (
            Path.home()
            / "Library"
            / "Application Support"
            / "Nexus"
            / "runtime"
            / "ffmpeg"
        )
    return Path.home() / ".local" / "share" / "nexus" / "runtime" / "ffmpeg"


def _payload_subdir(payload_dir: Path) -> Path:
    if is_windows():
        return payload_dir / "ffmpeg-windows"
    if is_macos():
        return payload_dir / "ffmpeg-mac"
    return payload_dir / "ffmpeg-linux"


def _binary_names() -> tuple[str, str]:
    if is_windows():
        return "ffmpeg.exe", "ffprobe.exe"
    return "ffmpeg", "ffprobe"


class FfmpegProvisioner:
    """Copy ffmpeg + ffprobe into the per-user runtime tree."""

    name = "ffmpeg"
    estimated_time_s = 10

    def __init__(self, payload_dir: Path) -> None:
        self._payload = _payload_subdir(payload_dir)

    @property
    def target_dir(self) -> Path:
        return runtime_ffmpeg_root()

    def payload_exists(self) -> bool:
        if not self._payload.is_dir():
            return False
        ffmpeg, ffprobe = _binary_names()
        return (self._payload / ffmpeg).exists() and (self._payload / ffprobe).exists()

    def install(self, log: LogFn) -> bool:
        if not self.payload_exists():
            log(f"ffmpeg payload missing at {self._payload}", "warn")
            return False
        target = self.target_dir
        ffmpeg, ffprobe = _binary_names()
        try:
            verify_media_resources(self._payload)
            target.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(
                prefix=".media-", dir=target.parent
            ) as staging:
                staged = Path(staging)
                for name in (ffmpeg, ffprobe, MANIFEST_NAME):
                    shutil.copy2(self._payload / name, staged / name)
                    if name != MANIFEST_NAME and not is_windows():
                        mode = (staged / name).stat().st_mode
                        (staged / name).chmod(
                            mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH
                        )
                verify_media_resources(staged)
                for name in (ffmpeg, ffprobe, MANIFEST_NAME):
                    os.replace(staged / name, target / name)
            verify_media_resources(target)
        except (OSError, ValueError) as exc:
            log(f"ffmpeg copy failed: {exc}", "error")
            return False
        log(f"ffmpeg + ffprobe installed at {target}", "success")
        return True

    def verify(self, log: LogFn) -> bool:
        try:
            verify_media_resources(self.target_dir)
            return True
        except (OSError, ValueError) as exc:
            log(f"ffmpeg verify failed: {exc}", "error")
            return False

    @staticmethod
    def env_var_value() -> str:
        return str(runtime_ffmpeg_root())


__all__ = ["FfmpegProvisioner", "runtime_ffmpeg_root"]
