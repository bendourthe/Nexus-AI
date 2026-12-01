"""v2.17.0 T088 (DF-190): every payload on a shipping selected path is pinned.

The Windows installer's selected paths and the identity each one relies on:

* Node: downloaded from the pinned ``platforms.win-x64.node`` URL + SHA-256.
* Ollama: ``OLLAMA_WINDOWS_URL`` at the pinned tag, checked against
  ``OLLAMA_WINDOWS_SHA256`` and an Authenticode signer before it runs.
* PyTorch wheels (which carry the CUDA runtime; no separate CUDA payload is
  installed): the diffusion target's pinned reference artifacts.
* Python: the source interpreter is not bundled; each CUDA diffusion target
  pins a complete hashed artifact set per supported Python ABI (cp311, cp312),
  and an unsupported ABI is refused (PYTHON_ABI_UNSUPPORTED).
* ffmpeg/ffprobe: frozen from the verified media payload (hash, version,
  architecture) and bound by the build receipt.

The legacy ``python``/``cuda_runtime``/``ffmpeg``/wheel-set placeholders in the
lock are used only by ``fetch-payload.py``, which now refuses them.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from nexus_installer.engine import ollama_installer as oi

BUILD = Path(__file__).resolve().parents[1] / "build"
LOCK = json.loads((BUILD / "versions.lock.json").read_text("utf-8"))
SPEC = (BUILD / "nexus-installer.spec").read_text("utf-8")
SHA = re.compile(r"[a-f0-9]{64}")
ZERO = "0" * 64


def _real(value: object) -> bool:
    return isinstance(value, str) and SHA.fullmatch(value) is not None and value != ZERO


def test_windows_node_is_pinned() -> None:
    node = LOCK["platforms"]["win-x64"]["node"]
    assert _real(node["sha256"])
    assert node["url"].startswith("https://nodejs.org/dist/v22.11.0/")


def test_ollama_downloads_are_pinned_to_one_tag() -> None:
    assert _real(oi.OLLAMA_WINDOWS_SHA256)
    assert _real(oi.OLLAMA_LINUX_SHA256)
    assert f"/download/{oi.OLLAMA_PINNED_TAG}/" in oi.OLLAMA_WINDOWS_URL
    assert f"/download/{oi.OLLAMA_PINNED_TAG}/" in oi.OLLAMA_LINUX_URL
    assert oi.TRUSTED_WINDOWS_SIGNERS
    pinned_version = oi.OLLAMA_PINNED_TAG.lstrip("v")
    assert pinned_version == oi.MIN_OLLAMA_VERSION


def test_cuda_targets_pin_hashed_artifacts_per_python_abi() -> None:
    targets = LOCK["diffusion"]["targets"]
    assert "win-x64-nvidia" in targets
    for key, target in targets.items():
        if target.get("backend") != "cuda":
            # The macOS MPS target pins exact versions from PyPI but no hashes
            # (recorded as an open gap in the T088 evidence).
            requirements = target.get("torchRequirements") or []
            assert requirements, key
            assert all(re.fullmatch(r"[a-z]+==[0-9.]+", r) for r in requirements), key
            continue
        artifacts = target.get("referenceArtifacts") or []
        assert artifacts, key
        for artifact in artifacts:
            assert _real(artifact["sha256"]), (key, artifact["name"])
            assert artifact["url"].startswith("https://"), (key, artifact["name"])
        by_abi: dict[str, set[str]] = {}
        for artifact in artifacts:
            by_abi.setdefault(artifact["pythonAbi"], set()).add(artifact["name"])
        # Each supported interpreter ABI gets the complete pinned set.
        assert len({frozenset(names) for names in by_abi.values()}) == 1, (key, by_abi)


def test_media_tools_are_verified_and_receipt_bound_at_freeze() -> None:
    verify_at = SPEC.index("verify_media_resources(_media_payload)")
    append_at = SPEC.index(
        'datas.append((str(_media_payload), f"payload/{_media_payload.name}"))'
    )
    assert verify_at < append_at < SPEC.index("write_build_receipt(datas")
