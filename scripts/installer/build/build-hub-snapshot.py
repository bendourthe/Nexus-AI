"""Build the bundled Nexus-Hub catalog snapshot (v2.2.0 Phase 3, 3.1).

Packs a synced `~/.nexus-ai/catalog/` tree (or any explicit catalog dir) into
`scripts/installer/build/hub-snapshot/catalog.tar.gz` plus a `manifest.json`
recording the tag and a REAL sha256.

v2.2.5 Phase 5: the packed tag must be the latest Hub release (GitHub
`/releases/latest`, overridable by `NEXUS_HUB_LATEST_TAG` in tests). Packing
a frozen 3.12.0 catalog while latest is newer is a hard failure, not a silent
ship. `--allow-stale` is the explicit escape hatch. A latest-tag API failure
also fails the pack job.

Why this exists: without a bundled snapshot the harness only arrives if the
sidecar's best-effort first-launch fetch succeeds, so an offline install ships
an app with no skills, no commands, and no rules. v1.10.0 removed an earlier
bundled baseline because its pins were placeholders (`REPLACE_ME`,
`example.invalid`); this builder therefore refuses to emit a manifest with a
placeholder digest, and `test_packaging.py` asserts the same invariant.

Usage:
    python scripts/installer/build/build-hub-snapshot.py [--catalog DIR] [--out DIR]

Exit codes: 0 built; 1 the source catalog is missing, unusable, or not latest.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

INSTALLER_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT = INSTALLER_ROOT / "build" / "hub-snapshot"
SNAPSHOT_NAME = "catalog.tar.gz"
MANIFEST_NAME = "manifest.json"
DEFAULT_UPSTREAM = "bendourthe/Nexus-Hub"
LATEST_TAG_ENV = "NEXUS_HUB_LATEST_TAG"

# Directories that must exist in a usable catalog: a snapshot without skills or
# commands would satisfy "catalog present" while delivering no harness at all.
REQUIRED_SUBDIRS = ("skills", "commands")
EXCLUDED_NAMES = {".git", "__pycache__", ".DS_Store", "node_modules"}


def default_catalog_dir() -> Path:
    override = os.environ.get("NEXUS_AI_HOME")
    base = Path(override) if override else Path.home() / ".nexus-ai"
    return base / "catalog"


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _read_tag(catalog: Path) -> str | None:
    manifest = catalog / "nexus-hub-version.json"
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    version = data.get("version")
    return version if isinstance(version, str) and version.strip() else None


def resolve_latest_tag(upstream: str = DEFAULT_UPSTREAM) -> str | None:
    """Latest Hub release tag. Tests inject `NEXUS_HUB_LATEST_TAG`."""
    override = os.environ.get(LATEST_TAG_ENV, "").strip()
    if override:
        return override
    url = f"https://api.github.com/repos/{upstream}/releases/latest"
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "nexus-hub-snapshot",
            "Accept": "application/vnd.github+json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except (
        OSError,
        urllib.error.URLError,
        TimeoutError,
        json.JSONDecodeError,
        ValueError,
    ):
        return None
    tag = data.get("tag_name") if isinstance(data, dict) else None
    if isinstance(tag, str) and tag.strip():
        return tag.strip()
    return None


def normalize_tag(tag: str | None) -> str:
    """Compare release tags without tripping over the `v` prefix.

    The two sides of the staleness check disagree on convention and always
    have: the synced catalog's `nexus-hub-version.json` records a BARE semver
    (`4.9.0`), while GitHub's `/releases/latest` returns `tag_name` with the
    prefix (`v4.9.0`). A raw `!=` therefore reported an up-to-date catalog as
    stale -- the build log read `catalog tag 4.9.0 is not latest (v4.9.0)`,
    naming the same release twice -- and every installer since shipped with no
    embedded Hub snapshot, silently falling back to an install-time sync.

    The unit tests missed it because their fixture wrote `"version": "v9.9.9"`,
    a prefixed form the real producer never emits. `test_build_hub_snapshot.py`
    now pins the bare form specifically.
    """
    text = (tag or "").strip()
    if text[:1] in {"v", "V"}:
        text = text[1:]
    return text


LOCK_PATH = INSTALLER_ROOT / "build" / "versions.lock.json"
PLACEHOLDER_SHA256 = "0" * 64


class SnapshotError(Exception):
    """A catalog or pin that must not become a bundled snapshot."""


def _tar_filter(info: tarfile.TarInfo) -> tarfile.TarInfo | None:
    parts = Path(info.name).parts
    if any(part in EXCLUDED_NAMES for part in parts):
        return None
    # v2.17.0 T047 (DF-81): a catalog holds only regular files and directories.
    # Packing a link would ship a pointer into the build host (or a hardlink
    # alias), so refuse instead of packing it.
    if info.issym() or info.islnk():
        raise SnapshotError(
            f"catalog entry is a link, refusing to pack it: {info.name}"
        )
    if not (info.isfile() or info.isdir()):
        raise SnapshotError(
            f"catalog entry is not a regular file or directory: {info.name}"
        )
    # Normalize ownership so the archive is reproducible across build hosts.
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    return info


def load_hub_pin(lock: Path = LOCK_PATH) -> dict[str, str]:
    """The pinned Hub release (`common.nexus_hub`: tag, url, sha256)."""
    data = json.loads(lock.read_text(encoding="utf-8"))
    pin = data.get("common", {}).get("nexus_hub")
    if not isinstance(pin, dict) or not all(
        isinstance(pin.get(k), str) for k in ("tag", "url", "sha256")
    ):
        raise SnapshotError(
            f"{lock} has no complete common.nexus_hub pin (tag, url, sha256)"
        )
    sha = pin["sha256"].lower()
    if (
        len(sha) != 64
        or any(c not in "0123456789abcdef" for c in sha)
        or sha == PLACEHOLDER_SHA256
    ):
        raise SnapshotError(
            "the Nexus-Hub pin has a placeholder or malformed sha256; "
            "pin the real release archive"
        )
    return {"tag": pin["tag"], "url": pin["url"], "sha256": sha}


def verify_pinned_archive(pin: dict[str, str]) -> None:
    """Download the pinned release archive and require its sha256 to match."""
    digest = hashlib.sha256()
    req = urllib.request.Request(
        pin["url"], headers={"User-Agent": "nexus-hub-snapshot"}
    )
    with urllib.request.urlopen(req, timeout=300) as resp:
        for chunk in iter(lambda: resp.read(1024 * 1024), b""):
            digest.update(chunk)
    actual = digest.hexdigest()
    if actual != pin["sha256"]:
        raise SnapshotError(
            f"pinned Nexus-Hub archive {pin['tag']} does not match its pin "
            f"(expected {pin['sha256'][:12]}..., got {actual[:12]}...)"
        )


def build_snapshot(
    catalog: Path,
    out_dir: Path,
    *,
    require_latest: bool = True,
    pin: dict[str, str] | None = None,
    verify_archive: bool = False,
) -> int:
    if not catalog.is_dir():
        print(f"ERROR: catalog directory not found: {catalog}", file=sys.stderr)
        print(
            "Run a sync first (node desktop/sidecar/dist/hub-catalog.js "
            "--sync-hub-catalog) or pass --catalog.",
            file=sys.stderr,
        )
        return 1
    missing = [d for d in REQUIRED_SUBDIRS if not (catalog / d).is_dir()]
    if missing:
        print(
            f"ERROR: catalog at {catalog} is missing required subdirs: "
            f"{', '.join(missing)}",
            file=sys.stderr,
        )
        return 1

    tag = _read_tag(catalog)
    # v2.17.0 T047 (DF-191): the snapshot must be the pinned release. The
    # catalog itself comes from a scanned `nexus skills sync` of that tag (so
    # the injection scan and quarantine still apply); the pin ties it to the
    # exact release archive.
    if pin is not None:
        if normalize_tag(tag) != normalize_tag(pin["tag"]):
            print(
                f"ERROR: catalog tag {tag or 'unknown'} is not the pinned Nexus-Hub "
                f"release {pin['tag']}. Sync the pinned tag, then pack.",
                file=sys.stderr,
            )
            return 1
        if verify_archive:
            try:
                verify_pinned_archive(pin)
            except (SnapshotError, OSError, urllib.error.URLError, TimeoutError) as exc:
                print(f"ERROR: {exc}", file=sys.stderr)
                return 1
    if require_latest:
        latest = resolve_latest_tag()
        if not latest:
            print(
                "ERROR: could not resolve the latest Nexus-Hub release tag. "
                "Refusing to pack a snapshot that might be frozen (v3.12.0 class). "
                f"Inject {LATEST_TAG_ENV} in tests, or retry when GitHub is reachable.",
                file=sys.stderr,
            )
            return 1
        if normalize_tag(tag) != normalize_tag(latest):
            print(
                f"ERROR: catalog tag {tag or 'unknown'} is not latest ({latest}). "
                "Refusing to embed a stale Hub snapshot. Sync latest, then pack.",
                file=sys.stderr,
            )
            return 1
    out_dir.mkdir(parents=True, exist_ok=True)
    archive = out_dir / SNAPSHOT_NAME

    # Write to a temp file then replace, so an interrupted build never leaves a
    # truncated archive that would still pass a "file exists" packaging check.
    fd, tmp_name = tempfile.mkstemp(
        prefix="hub-snapshot-", suffix=".tar.gz", dir=str(out_dir)
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        # PAX keeps paths over 100 bytes intact for any reader.
        with tarfile.open(tmp_path, "w:gz", format=tarfile.PAX_FORMAT) as tar:
            for entry in sorted(catalog.iterdir(), key=lambda p: p.name):
                if entry.name in EXCLUDED_NAMES:
                    continue
                tar.add(entry, arcname=entry.name, filter=_tar_filter)
        digest = _sha256(tmp_path)
        os.replace(tmp_path, archive)
    except SnapshotError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    finally:
        tmp_path.unlink(missing_ok=True)

    manifest = {
        "schemaVersion": 1,
        "archive": SNAPSHOT_NAME,
        "sha256": digest,
        "tag": tag,
        "builtAt": datetime.now(UTC).isoformat(),
        "sourceCatalog": str(catalog),
        "sizeBytes": archive.stat().st_size,
        **(
            {"pinnedTag": pin["tag"], "pinnedArchiveSha256": pin["sha256"]}
            if pin
            else {}
        ),
    }
    # Atomic like the archive: an interrupted build never leaves a manifest
    # that names a digest for a different (or missing) archive.
    manifest_tmp = out_dir / f".{MANIFEST_NAME}.tmp"
    manifest_tmp.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    os.replace(manifest_tmp, out_dir / MANIFEST_NAME)
    print(
        f"built {archive} ({manifest['sizeBytes'] / 1024:.0f} KB), "
        f"tag={tag or 'unknown'}, sha256={digest[:12]}..."
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build the bundled Nexus-Hub catalog snapshot."
    )
    parser.add_argument(
        "--catalog", type=Path, default=None, help="Source catalog directory."
    )
    parser.add_argument(
        "--out", type=Path, default=DEFAULT_OUT, help="Output directory."
    )
    parser.add_argument(
        "--allow-stale",
        action="store_true",
        help="Pack even when the catalog tag is not the latest Hub release.",
    )
    parser.add_argument(
        "--pin",
        action="store_true",
        help="Require the catalog tag to equal the versions.lock.json Nexus-Hub pin.",
    )
    parser.add_argument(
        "--verify-archive",
        action="store_true",
        help="With --pin, download the pinned release archive and verify its sha256.",
    )
    args = parser.parse_args(argv)
    pin = None
    if args.pin:
        try:
            pin = load_hub_pin()
        except (SnapshotError, OSError, json.JSONDecodeError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 1
    return build_snapshot(
        args.catalog or default_catalog_dir(),
        args.out,
        require_latest=not args.allow_stale,
        pin=pin,
        verify_archive=args.verify_archive,
    )


if __name__ == "__main__":
    raise SystemExit(main())
