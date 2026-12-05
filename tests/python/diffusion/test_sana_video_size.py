"""v2.17.0 T079: SANA-Video runs at a 32-aligned size without resolution binning.

The pipeline rejects sizes that are not multiples of 32, and its binning
resize misreads the LTX2-VAE decoded layout (a shape error after the whole
denoising run, observed live on this host). The executor therefore aligns the
size itself and turns binning off, for both text-to-video and the
image-to-video continuation path. No GPU required.
"""

from __future__ import annotations

import sys
import types
from pathlib import Path

import pytest
from runtimes.diffusion.pipelines import real_execute, video_base, video_params

PNG_1PX = (
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4"
    "nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
)


def _layout(weights: Path) -> None:
    for relative in (
        "model_index.json",
        "scheduler/scheduler_config.json",
        "text_encoder/config.json",
        "tokenizer/tokenizer_config.json",
        "transformer/config.json",
        "vae/config.json",
    ):
        target = weights / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("{}", encoding="utf-8")


@pytest.mark.parametrize("mode", ["text2video", "image2video"])
def test_sana_video_aligns_to_32_and_disables_binning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
):
    models = tmp_path / "models"
    _layout(models / "weights" / "sana-video-2b-720p")
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(models))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")
    calls: dict[str, dict] = {}

    class FakeGenerator:
        def __init__(self, device: str):
            pass

        def manual_seed(self, seed: int):
            return self

    torch = types.ModuleType("torch")
    torch.Generator = FakeGenerator
    torch.cuda = types.SimpleNamespace(is_available=lambda: True)

    class FakePipe:
        def to(self, device: str):
            pass

        def __call__(self, **kwargs):
            calls["kwargs"] = kwargs
            return types.SimpleNamespace(frames=[[object(), object()]])

    class FakeLoader:
        @staticmethod
        def from_pretrained(path: str, **kwargs):
            return FakePipe()

    diffusers = types.ModuleType("diffusers")
    diffusers.SanaVideoPipeline = FakeLoader
    diffusers.SanaImageToVideoPipeline = FakeLoader
    utils = types.ModuleType("diffusers.utils")
    utils.export_to_video = lambda _frames, path, fps: Path(path).write_bytes(
        b"\x00\x00\x00\x18ftypisomdata"
    )
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "diffusers", diffusers)
    monkeypatch.setitem(sys.modules, "diffusers.utils", utils)

    request = {
        "modelId": "sana-video-2b-720p",
        "prompt": "x",
        "width": 854,
        "height": 480,
        "durationSeconds": 1,
        "fps": 24,
        "steps": 8,
        "cfgScale": 3.5,
        "sampler": "flow-dpm-solver",
        "seed": 0,
    }
    if mode == "image2video":
        request["sourceImage"] = PNG_1PX
    ctx = video_base.VideoExecutionContext(
        job_id="j1",
        params=video_params.parse(mode, request),
        offload_strategy="cpu",
        output_path=str(tmp_path / "clip.mp4"),
    )
    real_execute.video_execute(ctx)

    kwargs = calls["kwargs"]
    assert (kwargs["width"], kwargs["height"]) == (832, 480)
    assert kwargs["width"] % 32 == 0 and kwargs["height"] % 32 == 0
    assert kwargs["use_resolution_binning"] is False
