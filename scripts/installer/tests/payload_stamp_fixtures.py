"""Synthetic payload fixtures, never installed-build qualification evidence."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from nexus_installer.engine.desktop_payload import (
    SOURCE_STAMP_FILENAME,
    sha256_file,
    source_snapshot,
    stage_desktop_payload,
)


def source_tree(root: Path, version: str = "2.4.1") -> Path:
    (root / "desktop").mkdir(parents=True)
    (root / "core").mkdir()
    (root / "core" / "engine.ts").write_text(
        "export const value = 1;", encoding="utf-8"
    )
    (root / "package.json").write_text(
        json.dumps({"version": version}), encoding="utf-8"
    )
    policy = {
        "schemaVersion": 1,
        "paths": ["core", "package.json", "desktop/payload-source-inputs.json"],
        "extensions": [".ts", ".json"],
        "skipDirs": ["target"],
    }
    (root / "desktop" / "payload-source-inputs.json").write_text(
        json.dumps(policy), encoding="utf-8"
    )
    return root


def stamp_bundle(root: Path, bundle: Path, version: str = "2.4.1") -> Path:
    files = source_snapshot(root)
    digest = hashlib.sha256(
        json.dumps(files, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()
    stamp = {
        "schemaVersion": 1,
        "version": version,
        "platform": "win32",
        "sourceSha256": digest,
        "sourceFiles": files,
        "gitHead": "a" * 40,
        "uncommittedSource": True,
        "payloadName": bundle.name,
        "payloadSha256": sha256_file(bundle),
        "payloadBytes": bundle.stat().st_size,
        "builtAt": "2026-11-05T00:00:00Z",
    }
    target = bundle.parent / SOURCE_STAMP_FILENAME
    target.write_text(json.dumps(stamp), encoding="utf-8")
    return target


def staged_fixture(
    root: Path, content: bytes = b"bundle-bytes", version: str = "2.1.0"
) -> Path:
    repo = source_tree(root / "source", version)
    bundle = root / f"Nexus-Desktop_{version}_x64-setup.exe"
    bundle.write_bytes(content)
    stamp_bundle(repo, bundle, version)
    target = root / "desktop-payload"
    stage_desktop_payload(bundle, target, version, repo_root=repo)
    return target
