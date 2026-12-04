"""Stage and verify desktop payload bytes against build-time source content."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path

STAGED_FILENAME = "Nexus-Desktop-Setup.exe"
MANIFEST_FILENAME = "manifest.json"
IDENTITY_FILENAME = "desktop-payload.json"
SOURCE_STAMP_FILENAME = "desktop-source-stamp.json"
SOURCE_POLICY_PATH = "desktop/payload-source-inputs.json"


class StageError(ValueError):
    """The desktop payload cannot be frozen into NexusSetup.exe."""


def _object_file(path: Path) -> dict[str, object]:
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError, ValueError) as exc:
        raise StageError(f"Payload metadata is unreadable: {path}") from exc
    if not isinstance(value, dict):
        raise StageError(f"Payload metadata must be an object: {path}")
    return value


def _relative_path(value: object) -> str:
    if (
        not isinstance(value, str)
        or not value
        or "\\" in value
        or ":" in value
        or any(ord(char) < 32 for char in value)
        or any(part in ("", ".", "..") for part in value.split("/"))
    ):
        raise StageError("Payload source paths must stay inside the repository")
    return value


def _digest(value: object) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value):
        raise StageError("Payload metadata has an invalid SHA-256 digest")
    return value


def _source_digest(files: list[dict[str, str]]) -> str:
    encoded = json.dumps(files, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _strings(value: object, field: str) -> list[str]:
    if not isinstance(value, list) or not value:
        raise StageError(f"Desktop source policy has invalid {field}")
    result: list[str] = []
    for item in value:
        if (
            not isinstance(item, str)
            or not item
            or any(ord(char) < 32 for char in item)
        ):
            raise StageError(f"Desktop source policy has invalid {field}")
        result.append(item)
    return result


def source_snapshot(repo_root: Path) -> list[dict[str, str]]:
    """Hash the same explicit source inputs used by the desktop build."""
    root = repo_root.resolve(strict=True)
    policy = _object_file(root / SOURCE_POLICY_PATH)
    if (
        set(policy) != {"schemaVersion", "paths", "extensions", "skipDirs"}
        or policy.get("schemaVersion") != 1
    ):
        raise StageError("Desktop source policy is missing or unsupported")
    paths = _strings(policy["paths"], "paths")
    extensions = set(_strings(policy["extensions"], "extensions"))
    skips = set(_strings(policy["skipDirs"], "skipDirs"))
    files: dict[str, dict[str, str]] = {}

    def visit(target: Path) -> None:
        if target.is_symlink() or not target.resolve(strict=True).is_relative_to(root):
            raise StageError("Desktop source input is a link or leaves the repository")
        if target.is_dir():
            for child in target.iterdir():
                if (
                    child.name not in skips
                    and child.relative_to(root).as_posix() not in skips
                ):
                    visit(child)
        elif target.is_file() and target.suffix.lower() in extensions:
            name = _relative_path(target.relative_to(root).as_posix())
            files[name] = {"path": name, "sha256": sha256_file(target)}

    try:
        for name in paths:
            visit(root / _relative_path(name))
    except OSError as exc:
        raise StageError(
            "Desktop source input is unavailable; restore it and rebuild"
        ) from exc
    if not files:
        raise StageError("Desktop source input manifest is empty")
    return [
        files[name] for name in sorted(files, key=lambda name: name.encode("utf-8"))
    ]


def verify_source_stamp(
    bundle: Path,
    stamp_path: Path,
    version: str,
    *,
    repo_root: Path | None = None,
    original_name: str | None = None,
) -> dict[str, object]:
    """Verify build provenance and bytes, optionally against current source."""
    stamp = _object_file(stamp_path)
    required = {
        "schemaVersion",
        "version",
        "platform",
        "sourceSha256",
        "sourceFiles",
        "gitHead",
        "uncommittedSource",
        "payloadName",
        "payloadSha256",
        "payloadBytes",
        "builtAt",
    }
    if (
        set(stamp) != required
        or type(stamp.get("schemaVersion")) is not int
        or stamp["schemaVersion"] != 1
    ):
        raise StageError(
            "Desktop source stamp is missing or unsupported; rebuild the desktop"
        )
    if (
        stamp["version"] != version
        or stamp["platform"] != "win32"
        or stamp["payloadName"] != (original_name or bundle.name)
    ):
        raise StageError(
            "Desktop source stamp version, platform or payload name mismatch"
        )
    if (
        not isinstance(stamp["gitHead"], str)
        or not re.fullmatch(r"[a-f0-9]{40,64}", stamp["gitHead"])
        or type(stamp["uncommittedSource"]) is not bool
    ):
        raise StageError("Desktop source stamp has invalid source identity")
    if not isinstance(stamp["builtAt"], str):
        raise StageError("Desktop source stamp has no build time")
    try:
        datetime.fromisoformat(stamp["builtAt"].replace("Z", "+00:00"))
    except ValueError as exc:
        raise StageError("Desktop source stamp has invalid build time") from exc
    entries = stamp["sourceFiles"]
    if not isinstance(entries, list) or not entries:
        raise StageError("Desktop source stamp has no source files")
    files: list[dict[str, str]] = []
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {"path", "sha256"}:
            raise StageError("Desktop source stamp has invalid source records")
        files.append(
            {"path": _relative_path(entry["path"]), "sha256": _digest(entry["sha256"])}
        )
    names = [entry["path"] for entry in files]
    if names != sorted(
        set(names), key=lambda name: name.encode("utf-8")
    ) or _source_digest(files) != _digest(stamp["sourceSha256"]):
        raise StageError("Desktop source stamp source digest mismatch")
    if type(stamp["payloadBytes"]) is not int or stamp["payloadBytes"] <= 0:
        raise StageError("Desktop source stamp has invalid payload size")
    try:
        if bundle.stat().st_size != stamp["payloadBytes"] or sha256_file(
            bundle
        ) != _digest(stamp["payloadSha256"]):
            raise StageError("Desktop payload checksum mismatch against build stamp")
    except OSError as exc:
        raise StageError("Desktop payload bytes are unavailable") from exc
    if repo_root is not None and (
        _object_file(repo_root / "package.json").get("version") != version
        or source_snapshot(repo_root) != files
    ):
        raise StageError(
            "Desktop bundle is stale relative to source; rebuild the desktop"
        )
    return stamp


def verify_embedded_payload(payload_dir: Path) -> dict[str, str]:
    """The freezer and installed consumer share this fail-closed verifier."""
    raw = _object_file(payload_dir / MANIFEST_FILENAME)
    if any(not isinstance(value, str) for value in raw.values()):
        raise StageError("Desktop payload manifest fields must be strings")
    manifest = {key: str(value) for key, value in raw.items()}
    if (
        manifest.get("filename") != STAGED_FILENAME
        or manifest.get("source_stamp") != SOURCE_STAMP_FILENAME
    ):
        raise StageError("Desktop payload manifest names are invalid")
    stamp_path = payload_dir / SOURCE_STAMP_FILENAME
    if sha256_file(stamp_path) != _digest(manifest.get("source_stamp_sha256")):
        raise StageError("Desktop source stamp checksum mismatch")
    stamp = verify_source_stamp(
        payload_dir / STAGED_FILENAME,
        stamp_path,
        manifest.get("version", ""),
        original_name=manifest.get("original_name", ""),
    )
    if (
        manifest.get("sha256") != stamp["payloadSha256"]
        or manifest.get("source_sha256") != stamp["sourceSha256"]
        or manifest.get("platform") != stamp["platform"]
    ):
        raise StageError("Desktop manifest does not match its source stamp")
    return manifest


def verify_staged_source(payload_dir: Path, repo_root: Path) -> dict[str, str]:
    """Refuse source changes between staging and the freezer's exit."""
    manifest = verify_embedded_payload(payload_dir)
    verify_source_stamp(
        payload_dir / STAGED_FILENAME,
        payload_dir / SOURCE_STAMP_FILENAME,
        manifest["version"],
        repo_root=repo_root,
        original_name=manifest["original_name"],
    )
    return manifest


def original_name_matches_version(original_name: str, version: str) -> bool:
    """True when the NSIS filename encodes exactly this product version.

    ``2.4.1`` must not match ``2.4.10``. The Tauri and release artifact names
    both use ``_{version}_`` (``Nexus AI Studio_2.4.1_x64-setup.exe``).
    """
    if not original_name or not version:
        return False
    token = f"_{version}_"
    suffix = f"_{version}"
    return token in original_name or original_name.rsplit(".", 1)[0].endswith(suffix)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def stage_desktop_payload(
    source: Path,
    dest_dir: Path,
    product_version: str,
    *,
    repo_root: Path | None = None,
    platform: str = "win32",
) -> dict[str, str]:
    """Copy ``source`` into ``dest_dir`` and write ``manifest.json``.

    Refuse missing or stale provenance before writing staging output.
    """
    source = Path(source)
    dest_dir = Path(dest_dir)
    if not source.is_file():
        raise StageError(
            f"desktop bundle not found: {source}. "
            "Build it first: cd desktop; npm run build:shell"
        )
    original_name = source.name
    if not original_name_matches_version(original_name, product_version):
        raise StageError(
            f"desktop bundle name {original_name!r} does not encode product "
            f"version {product_version!r}."
        )
    if repo_root is None:
        raise StageError(
            "Desktop source root is required; rebuild and stage with --repo-root"
        )
    stamp_path = source.parent / SOURCE_STAMP_FILENAME
    stamp = verify_source_stamp(
        source, stamp_path, product_version, repo_root=repo_root
    )

    dest_dir.mkdir(parents=True, exist_ok=True)
    digest = str(stamp["payloadSha256"])
    source_mtime = datetime.fromtimestamp(source.stat().st_mtime, tz=UTC)
    manifest = {
        "filename": STAGED_FILENAME,
        "original_name": original_name,
        "version": product_version,
        "sha256": digest,
        "platform": platform,
        "source_mtime_utc": source_mtime.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source_stamp": SOURCE_STAMP_FILENAME,
        "source_stamp_sha256": sha256_file(stamp_path),
        "source_sha256": str(stamp["sourceSha256"]),
    }
    lock = dest_dir / ".staging.lock"
    try:
        lock.touch(exist_ok=False)
        try:
            with tempfile.TemporaryDirectory(
                prefix=".payload-", dir=dest_dir
            ) as pending:
                pending_dir = Path(pending)
                shutil.copy2(source, pending_dir / STAGED_FILENAME)
                shutil.copy2(stamp_path, pending_dir / SOURCE_STAMP_FILENAME)
                (pending_dir / MANIFEST_FILENAME).write_text(
                    json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
                )
                verify_embedded_payload(pending_dir)
                verify_source_stamp(
                    source, stamp_path, product_version, repo_root=repo_root
                )
                for name in (STAGED_FILENAME, SOURCE_STAMP_FILENAME, MANIFEST_FILENAME):
                    os.replace(pending_dir / name, dest_dir / name)
        finally:
            lock.unlink(missing_ok=True)
    except FileExistsError as exc:
        raise StageError(
            "Desktop payload staging is already running; retry after it finishes"
        ) from exc
    return manifest


def desktop_payload_identity_path(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".nexus" / IDENTITY_FILENAME


def write_desktop_payload_identity(
    manifest: Mapping[str, str],
    *,
    home: Path | None = None,
) -> Path:
    """Persist the installer-embedded fingerprint under ``~/.nexus/``."""
    version = str(manifest.get("version") or "").strip()
    sha256 = str(manifest.get("sha256") or "").strip().lower()
    if not version or not sha256:
        raise StageError("desktop payload identity needs version and sha256")
    target = desktop_payload_identity_path(home)
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": version,
        "sha256": sha256,
        "original_name": str(manifest.get("original_name") or ""),
        "writtenAt": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    tmp = target.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, target)
    return target


def format_payload_label(version: str, sha256: str) -> str:
    if not version or not sha256:
        return "Desktop payload unknown"
    return f"Desktop payload {version} ({sha256[:12].lower()})"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Stage the current desktop NSIS bundle for PyInstaller."
    )
    parser.add_argument("--source", required=True, help="Path to the NSIS setup exe")
    parser.add_argument(
        "--dest", required=True, help="desktop-payload output directory"
    )
    parser.add_argument(
        "--version", required=True, help="Product version from package.json"
    )
    parser.add_argument(
        "--repo-root", default="", help="Repo root for source freshness"
    )
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Check staged bytes and current source without writing",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    source = Path(args.source)
    dest = Path(args.dest)
    try:
        if args.verify_only:
            if not args.repo_root:
                raise StageError("--verify-only requires --repo-root")
            manifest = verify_staged_source(dest, Path(args.repo_root))
            if manifest["version"] != args.version:
                raise StageError("Staged product version does not match --version")
        else:
            manifest = stage_desktop_payload(
                source,
                dest,
                args.version,
                repo_root=Path(args.repo_root) if args.repo_root else None,
            )
    except (StageError, OSError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    print(
        f"desktop payload staged: {manifest['original_name']} "
        f"v{manifest['version']} sha256 {manifest['sha256'][:12]}..."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
