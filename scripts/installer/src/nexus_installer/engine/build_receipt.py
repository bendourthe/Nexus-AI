"""v2.17.0 T088 (DF-190) -- one receipt binding every frozen installer resource.

The spec validates each resource on its own (catalog invariants, the pinned
lock, the desktop payload source stamp, the managed media manifest, the Hub
snapshot pin). This receipt records, at freeze time, the bundle path, SHA-256
and size of every file passed to PyInstaller as data, and travels inside the
executable as ``installer-build/build-receipt.json``. ``verify_build_receipt``
checks an unpacked bundle against it; any missing or changed file is reported.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable
from pathlib import Path, PurePosixPath
from typing import Any

RECEIPT_NAME = "build-receipt.json"
RECEIPT_DIR = "installer-build"
SCHEMA_VERSION = 1


def _sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _bundle_path(dest_dir: str, relative: PurePosixPath) -> str:
    base = PurePosixPath(dest_dir.replace("\\", "/"))
    joined = relative if str(base) in ("", ".") else base / relative
    return joined.as_posix()


def receipt_resources(datas: Iterable[tuple[str, str]]) -> list[dict[str, Any]]:
    """Expand PyInstaller ``datas`` into one sorted entry per bundled file."""
    resources: dict[str, dict[str, Any]] = {}
    for source_text, dest_dir in datas:
        source = Path(source_text)
        if source.is_dir():
            files = [p for p in source.rglob("*") if p.is_file()]
            pairs = [
                (p, PurePosixPath(p.relative_to(source).as_posix())) for p in files
            ]
        elif source.is_file():
            pairs = [(source, PurePosixPath(source.name))]
        else:
            raise ValueError(f"Frozen resource is missing: {source}")
        for file, relative in pairs:
            bundle = _bundle_path(dest_dir, relative)
            entry = {
                "path": bundle,
                "sha256": _sha256(file),
                "bytes": file.stat().st_size,
            }
            previous = resources.get(bundle)
            if previous is not None and previous["sha256"] != entry["sha256"]:
                raise ValueError(
                    f"Two different files map to one bundle path: {bundle}"
                )
            resources[bundle] = entry
    return [resources[key] for key in sorted(resources)]


def build_receipt(
    datas: Iterable[tuple[str, str]], *, version: str, source_commit: str
) -> dict[str, Any]:
    resources = receipt_resources(datas)
    canonical = json.dumps(resources, sort_keys=True, separators=(",", ":")).encode(
        "utf-8"
    )
    return {
        "schemaVersion": SCHEMA_VERSION,
        "version": version,
        "sourceCommit": source_commit,
        "resourceCount": len(resources),
        "resourcesSha256": hashlib.sha256(canonical).hexdigest(),
        "resources": resources,
    }


def write_build_receipt(
    datas: Iterable[tuple[str, str]],
    out_path: Path,
    *,
    version: str,
    source_commit: str,
) -> dict[str, Any]:
    receipt = build_receipt(datas, version=version, source_commit=source_commit)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(receipt, indent=1) + "\n", encoding="utf-8")
    return receipt


def verify_build_receipt(
    bundle_root: Path, receipt: dict[str, Any] | None = None
) -> list[str]:
    """Problems found comparing ``bundle_root`` with its receipt; empty when exact."""
    if receipt is None:
        receipt = json.loads(
            (bundle_root / RECEIPT_DIR / RECEIPT_NAME).read_text("utf-8")
        )
    if receipt.get("schemaVersion") != SCHEMA_VERSION or not isinstance(
        receipt.get("resources"), list
    ):
        return ["The build receipt is malformed."]
    resources = receipt["resources"]
    canonical = json.dumps(resources, sort_keys=True, separators=(",", ":")).encode(
        "utf-8"
    )
    problems: list[str] = []
    if hashlib.sha256(canonical).hexdigest() != receipt.get("resourcesSha256"):
        problems.append(
            "The build receipt's resource list does not match its own digest."
        )
    for entry in resources:
        file = bundle_root / Path(*PurePosixPath(entry["path"]).parts)
        if not file.is_file():
            problems.append(f"missing: {entry['path']}")
        elif file.stat().st_size != entry["bytes"] or _sha256(file) != entry["sha256"]:
            problems.append(f"changed: {entry['path']}")
    return problems


__all__ = [
    "RECEIPT_DIR",
    "RECEIPT_NAME",
    "build_receipt",
    "receipt_resources",
    "verify_build_receipt",
    "write_build_receipt",
]
