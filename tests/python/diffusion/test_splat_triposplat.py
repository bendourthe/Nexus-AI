"""TripoSplat handler controls: vendored bytes, pinned weights and typed refusals.

These prove the control contract only; the real GPU splat is recorded in
docs/releases/v2/v2.17/development/v2.17.0-splat-evidence.json.
"""

from __future__ import annotations

import hashlib
import io
import json
import sys
import types
from pathlib import Path

import pytest

from runtimes.diffusion import registry
from runtimes.diffusion.pipelines import base, splat_triposplat as splat

REPO = Path(__file__).resolve().parents[3]
VENDOR = REPO / "runtimes" / "diffusion" / "vendor" / "triposplat"


def _png(path: Path) -> Path:
    from PIL import Image

    Image.new("RGBA", (16, 16), (120, 90, 40, 255)).save(path)
    return path


def _weights(
    tmp_path: Path, monkeypatch, files=None, corrupt: str | None = None
) -> Path:
    root = tmp_path / "models"
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(root))
    weights = root / "weights" / "triposplat"
    pins = {}
    for rel in files if files is not None else splat.REQUIRED_FILES:
        data = rel.encode()
        (weights / rel).parent.mkdir(parents=True, exist_ok=True)
        (weights / rel).write_bytes(data + (b"tampered" if rel == corrupt else b""))
        pins[rel] = hashlib.sha256(data).hexdigest()
    monkeypatch.setattr(splat, "REQUIRED_FILES", {**splat.REQUIRED_FILES, **pins})
    splat._VERIFIED.clear()
    return weights


def _payload(tmp_path: Path, **over) -> dict:
    payload = {
        "jobId": "splat-test",
        "sourcePath": str(_png(tmp_path / "still.png")),
        "outputPath": str(tmp_path / "out" / "preview.splat"),
        "seed": 1,
        "numGaussians": 32768,
    }
    payload.update(over)
    return payload


def _fake_torch(monkeypatch, cuda: bool) -> None:
    fake = types.SimpleNamespace(
        cuda=types.SimpleNamespace(
            is_available=lambda: cuda,
            reset_peak_memory_stats=lambda: None,
            max_memory_allocated=lambda: 123,
        )
    )
    monkeypatch.setitem(sys.modules, "torch", fake)
    monkeypatch.setattr(
        base,
        "accelerator_not_ready",
        lambda kind: base.RuntimeNotReady(f"{kind}: no gpu", kind="gpu-not-available"),
    )


def test_vendored_files_match_the_reviewed_manifest():
    manifest = json.loads((VENDOR / "vendor-manifest.json").read_text(encoding="utf-8"))
    assert manifest["revision"] == "d8db9e018b413dd9c4a9fe22463781bf98e8e68d"
    for rel, entry in manifest["files"].items():
        data = (VENDOR / rel).read_bytes().replace(b"\r\n", b"\n")
        assert hashlib.sha256(data).hexdigest() == entry["vendoredSha256"], rel
    for line in (VENDOR / "model.py").read_text(encoding="utf-8").splitlines() + (
        VENDOR / "triposplat.py"
    ).read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        assert not stripped.startswith(
            ("from model ", "from triposplat ", "import model", "import triposplat")
        )
        assert (
            "torch.load(" not in stripped
            and "subprocess" not in stripped
            and "urlopen" not in stripped
        )


def test_required_files_equal_the_catalog_pins():
    catalog = json.loads(
        (REPO / "core" / "registry" / "catalog.json").read_text(encoding="utf-8")
    )
    entry = next(m for m in catalog["models"] if m["id"] == "triposplat")
    assert entry["source"]["revision"] == splat.WEIGHTS_REVISION
    assert {
        f["path"]: f["sha256"] for f in entry["weights"]["files"]
    } == splat.REQUIRED_FILES
    assert (
        entry["source"]["sha256"]
        == splat.REQUIRED_FILES["diffusion_models/triposplat_fp16.safetensors"]
    )


def test_the_method_is_registered():
    handlers: dict = {}
    registry.register_pipeline_handlers(handlers)
    assert splat.METHOD in handlers


@pytest.mark.parametrize(
    ("over", "kind"),
    [
        ({"jobId": ""}, "invalid-params"),
        ({"outputPath": "preview.ply"}, "invalid-params"),
        ({"numGaussians": 32769}, "invalid-params"),
        ({"numGaussians": 1024}, "invalid-params"),
        ({"steps": 0}, "invalid-params"),
        ({"seed": "1"}, "invalid-params"),
    ],
)
def test_malformed_requests_refuse_typed(tmp_path, over, kind):
    result = splat.handle(_payload(tmp_path, **over))
    assert result["ok"] is False and result["kind"] == kind


def test_an_undecodable_source_refuses(tmp_path):
    bad = tmp_path / "bad.png"
    bad.write_bytes(b"not an image")
    result = splat.handle(_payload(tmp_path, sourcePath=str(bad)))
    assert result["kind"] == "source-image-invalid"


def test_missing_incomplete_and_tampered_weights_refuse(tmp_path, monkeypatch):
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path / "none"))
    assert splat.handle(_payload(tmp_path))["kind"] == "weights-missing"
    names = list(splat.REQUIRED_FILES)
    _weights(tmp_path, monkeypatch, files=names[:-1])
    result = splat.handle(_payload(tmp_path))
    assert result["kind"] == "model-layout-invalid" and names[-1] in result["message"]


def test_a_file_that_differs_from_its_pin_refuses(tmp_path, monkeypatch):
    corrupt = "vae/flux2-vae.safetensors"
    _weights(tmp_path, monkeypatch, corrupt=corrupt)
    result = splat.handle(_payload(tmp_path))
    assert result["kind"] == "weights-mismatch" and corrupt in result["message"]


def test_no_cuda_refuses_before_any_model_loads(tmp_path, monkeypatch):
    _weights(tmp_path, monkeypatch)
    _fake_torch(monkeypatch, cuda=False)
    result = splat.handle(_payload(tmp_path))
    assert result["kind"] == "gpu-not-available"
    assert not (tmp_path / "out").exists()


def test_cancel_at_a_sampler_step_writes_nothing(tmp_path, monkeypatch):
    _weights(tmp_path, monkeypatch)
    _fake_torch(monkeypatch, cuda=True)

    class Pipeline:
        def __init__(self, **_kwargs):
            self.decoder = types.SimpleNamespace(gaussians_per_point=32)

        def run(self, _image, callback, **_kwargs):
            base.request_cancel("splat-test")
            callback(1, 20)
            raise AssertionError("sampling continued after cancel")

    fake = types.ModuleType("runtimes.diffusion.vendor.triposplat.triposplat")
    fake.TripoSplatPipeline = Pipeline
    monkeypatch.setitem(
        sys.modules, "runtimes.diffusion.vendor.triposplat.triposplat", fake
    )
    result = splat.handle(_payload(tmp_path))
    assert result["kind"] == "cancelled"
    assert not (tmp_path / "out" / "preview.splat").exists()
    assert (
        not list((tmp_path / "out").glob("*.partial"))
        if (tmp_path / "out").exists()
        else True
    )
    base.raise_if_cancelled("splat-test")  # the cancel mark is cleared for the next job


def test_a_good_run_writes_whole_rows_atomically(tmp_path, monkeypatch):
    _weights(tmp_path, monkeypatch)
    _fake_torch(monkeypatch, cuda=True)
    rows = b"\x01" * (32 * 32768)

    class Pipeline:
        def __init__(self, **_kwargs):
            self.decoder = types.SimpleNamespace(gaussians_per_point=32)

        def run(self, _image, callback, **_kwargs):
            callback(1, 1)
            return types.SimpleNamespace(to_splat_bytes=lambda: rows), None

    fake = types.ModuleType("runtimes.diffusion.vendor.triposplat.triposplat")
    fake.TripoSplatPipeline = Pipeline
    monkeypatch.setitem(
        sys.modules, "runtimes.diffusion.vendor.triposplat.triposplat", fake
    )
    result = splat.handle(_payload(tmp_path))
    assert result["ok"] is True and result["gaussians"] == 32768
    assert (tmp_path / "out" / "preview.splat").read_bytes() == rows
    assert (
        result["backend"] == "triposplat"
        and result["codeRevision"] == splat.CODE_REVISION
    )
