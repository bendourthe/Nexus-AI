"""LongCat avatar loader controls: vendored bytes, pinned manifest and typed refusals.

These prove the control contract only. No avatar weights load and no talking-head
media is produced here; real output is owned by the eligible-host qualification.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import sys
from pathlib import Path

import pytest

from runtimes.diffusion import device
from runtimes.diffusion.pipelines import (
    base,
    longcat_avatar,
    video_audio2video,
    video_params,
)

REPO = Path(__file__).resolve().parents[3]
VENDOR = REPO / "runtimes" / "diffusion" / "vendor" / "longcat"
MODEL_ID = "longcat-video-avatar-1.5"
WAV = b"RIFF" + (100).to_bytes(4, "little") + b"WAVEfmt " + b"\0" * 88


def _png() -> str:
    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", (8, 8), (10, 20, 30)).save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


def _request(**overrides):
    request = {
        "modelId": MODEL_ID,
        "prompt": "a person speaking",
        "negativePrompt": "",
        "width": 854,
        "height": 480,
        "durationSeconds": 3,
        "fps": 24,
        "steps": 8,
        "cfgScale": 4.0,
        "sampler": "euler_a",
        "seed": 1,
        "sourceImage": _png(),
        "sourceAudio": "data:audio/wav;base64," + base64.b64encode(WAV).decode(),
        "confirmLocalAvatar": True,
        "diffusionTier": "diffusion-pro",
        "vramGB": 24,
    }
    request.update(overrides)
    return request


class _Ctx:
    def __init__(self, tmp_path: Path, **overrides) -> None:
        self.job_id = "avatar-test"
        self.params = video_params.parse("audio2video", _request(**overrides))
        self.offload_strategy = "keep_on_gpu"
        self.output_path = str(tmp_path / "out" / "avatar-test.mp4")


def _host(monkeypatch, vram_gb):
    monkeypatch.setattr(
        device,
        "detect",
        lambda: device.DeviceInfo("2.x", "12.x", "test gpu", vram_gb, vram_gb),
    )


def _weights(tmp_path: Path, monkeypatch, files=longcat_avatar.REQUIRED_FILES) -> Path:
    root = tmp_path / "models"
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(root))
    weights = root / "weights" / MODEL_ID
    weights.mkdir(parents=True)
    for rel in files:
        (weights / rel).parent.mkdir(parents=True, exist_ok=True)
        (weights / rel).write_bytes(b"x")
    return weights


def _kind(excinfo) -> str:
    return getattr(excinfo.value, "kind", "")


def test_vendored_files_match_the_reviewed_manifest():
    manifest = json.loads((VENDOR / "vendor-manifest.json").read_text(encoding="utf-8"))
    assert manifest["revision"] == "58eb336edc5c8c63389838727e40b8c18434e54e"
    on_disk = {
        p.relative_to(VENDOR).as_posix()
        for p in VENDOR.rglob("*")
        if p.is_file()
        and p.name not in {"vendor-manifest.json", "NOTICE.md"}
        and "__pycache__" not in p.parts
    }
    assert on_disk == set(manifest["files"])
    for rel, entry in manifest["files"].items():
        data = (VENDOR / rel).read_bytes().replace(b"\r\n", b"\n")
        assert hashlib.sha256(data).hexdigest() == entry["vendoredSha256"], rel
    for rel in manifest["excluded"]:
        assert not (VENDOR / rel).exists(), rel


def test_vendored_tree_has_no_process_network_or_pickle_paths():
    for path in VENDOR.rglob("*.py"):
        text = path.read_text(encoding="utf-8")
        assert "subprocess" not in text, path
        assert "import openai" not in text and "from openai" not in text, path
        for line in text.splitlines():
            if "torch.load(" in line:
                assert "weights_only=True" in line, path
            if (
                "from_pretrained(" in line
                and "Wav2Vec2Config" not in line
                and "#" not in line.split("from_pretrained")[0]
            ):
                assert "local_files_only=True" in line, (path, line)


def test_required_files_equal_the_catalog_pins():
    catalog = json.loads(
        (REPO / "core" / "registry" / "catalog.json").read_text(encoding="utf-8")
    )
    entry = next(m for m in catalog["models"] if m["id"] == MODEL_ID)
    assert entry["source"]["revision"] == "92016c71d5d318d0f5d84e4db30015a571484ab6"
    files = entry["weights"]["variants"][0]["files"]
    assert tuple(f["path"] for f in files) == longcat_avatar.REQUIRED_FILES
    sibling = {f["path"].split("/")[0] for f in files if "repo" in f}
    assert sibling == {"tokenizer", "text_encoder", "vae"}
    for item in files:
        if "repo" in item:
            assert item["repo"] == "meituan-longcat/LongCat-Video"
            assert item["revision"] == "03b55529b1d1d4045f5fbe14d65c8c6e8116b278"
    assert not any(f["path"].endswith((".bin", ".msgpack")) for f in files)


@pytest.mark.parametrize("vram", [16.0, None])
def test_an_ineligible_host_refuses_even_when_the_request_claims_24_gb(
    tmp_path, monkeypatch, vram
):
    _host(monkeypatch, vram)
    _weights(tmp_path, monkeypatch)
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        longcat_avatar.execute(_Ctx(tmp_path))
    assert _kind(excinfo) == "avatar-host-ineligible"
    assert not (tmp_path / "out").exists()


def test_missing_and_incomplete_weights_refuse(tmp_path, monkeypatch):
    _host(monkeypatch, 24.0)
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path / "empty"))
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        longcat_avatar.execute(_Ctx(tmp_path))
    assert _kind(excinfo) == "weights-missing"
    _weights(tmp_path, monkeypatch, files=longcat_avatar.REQUIRED_FILES[:-1])
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        longcat_avatar.execute(_Ctx(tmp_path))
    assert _kind(excinfo) == "model-layout-invalid"
    assert "vae/diffusion_pytorch_model.safetensors" in str(excinfo.value)


@pytest.mark.parametrize(
    ("overrides", "kind"),
    [
        (
            {
                "sourceAudio": "data:audio/wav;base64,"
                + base64.b64encode(b"not audio" * 10).decode()
            },
            "source-audio-invalid",
        ),
        ({"sourceAudio": "%%% not base64 %%%"}, "source-audio-invalid"),
        (
            {
                "sourceImage": "data:image/png;base64,"
                + base64.b64encode(b"not an image").decode()
            },
            "source-image-invalid",
        ),
        ({"durationSeconds": 5}, "clip-limit-exceeded"),
    ],
)
def test_bad_inputs_refuse_before_any_model_loads(
    tmp_path, monkeypatch, overrides, kind
):
    _host(monkeypatch, 24.0)
    _weights(tmp_path, monkeypatch)
    monkeypatch.setattr(
        longcat_avatar, "import_vendored", lambda: pytest.fail("models must not load")
    )
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        longcat_avatar.execute(_Ctx(tmp_path, **overrides))
    assert _kind(excinfo) == kind


def test_a_missing_dependency_refuses_with_its_name(tmp_path, monkeypatch):
    _host(monkeypatch, 24.0)
    _weights(tmp_path, monkeypatch)
    monkeypatch.setitem(sys.modules, "audio_separator", None)
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        longcat_avatar.execute(_Ctx(tmp_path))
    assert _kind(excinfo) == "avatar-dependency-missing"
    assert "audio_separator" in str(excinfo.value)
    assert not (tmp_path / "out").exists()


def test_request_refusals_are_typed():
    ctx = type("Ctx", (), {})()
    ctx.params = video_params.parse(
        "audio2video", _request(diffusionTier="diffusion-high")
    )
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        longcat_avatar.execute(ctx)
    assert _kind(excinfo) == "avatar-tier"


@pytest.mark.parametrize(
    ("data", "suffix"),
    [
        (WAV, ".wav"),
        (b"fLaC" + b"\0" * 8, ".flac"),
        (b"OggS" + b"\0" * 8, ".ogg"),
        (b"ID3" + b"\0" * 8, ".mp3"),
        (bytes([0xFF, 0xFB]) + b"\0" * 8, ".mp3"),
        (b"\0\0\0\x20ftypM4A " + b"\0" * 4, ".m4a"),
        (b"<html>" + b"\0" * 8, None),
    ],
)
def test_audio_containers_are_judged_by_their_bytes(data, suffix):
    assert longcat_avatar.audio_suffix(data) == suffix


def test_a_cuda_host_routes_audio2video_to_the_longcat_loader(tmp_path, monkeypatch):
    _host(monkeypatch, 16.0)
    _weights(tmp_path, monkeypatch)
    monkeypatch.setenv("NEXUS_VIDEO_OUTPUT_DIR", str(tmp_path / "videos"))
    monkeypatch.setattr(base, "can_run_real", lambda: True)
    handlers: dict = {}
    video_audio2video.register(handlers)
    out = handlers["diffusion.video.audio2video"](
        {"jobId": "avatar-route", "mode": "audio2video", "request": _request()}
    )
    assert out["ok"] is False
    assert out["error"] == "runtime-not-ready"
    assert "avatar-host-ineligible" in out["message"]
    assert not (tmp_path / "videos" / "avatar-route.mp4").exists()
