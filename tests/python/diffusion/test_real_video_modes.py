"""T070 loader contracts and job-owned video cancellation controls."""

from dataclasses import replace
from pathlib import Path
import sys
import types

import pytest
from PIL import Image

from runtimes.diffusion.pipelines import base, real_execute, video_base, video_params


@pytest.fixture
def video_stack(tmp_path, monkeypatch):
    calls = {}
    weights = tmp_path / "weights"
    weights.mkdir()
    monkeypatch.setattr(real_execute, "resolve_weights_dir", lambda _: weights)
    monkeypatch.setattr(real_execute, "_require_video_layout", lambda *_: None)
    monkeypatch.setattr(real_execute, "_require_video_accelerator", lambda: None)
    monkeypatch.setattr(real_execute, "_move_pipe", lambda *_: None)
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: False)

    class Generator:
        def __init__(self, **_):
            pass

        def manual_seed(self, seed):
            return self

    class Pipe:
        def __call__(self, **kwargs):
            calls["generate"] = kwargs
            return types.SimpleNamespace(frames=[[Image.new("RGB", (16, 16))]])

    def load(kind, _):
        calls["loader"] = kind
        return Pipe()

    monkeypatch.setattr(real_execute, "_load_video_pipeline", load)
    monkeypatch.setitem(sys.modules, "torch", types.SimpleNamespace(Generator=Generator))
    utils = types.ModuleType("diffusers.utils")

    def export(frames, path, fps):
        Path(path).write_bytes(b"\x00\x00\x00\x18ftypisomdata")

    utils.export_to_video = export
    monkeypatch.setitem(sys.modules, "diffusers.utils", utils)
    source = tmp_path / "source.png"
    Image.new("RGB", (24, 24), "red").save(source)

    def context(model_id, mode="text2video"):
        params = video_params.parse(mode, {
            "modelId": model_id, "prompt": "a moving red square",
            "width": 854, "height": 480, "durationSeconds": 1,
            "fps": 12, "steps": 2, "cfgScale": 5, "seed": 42,
            "sourceImage": str(source),
        })
        return video_base.VideoExecutionContext(
            job_id="t070-control", params=params,
            offload_strategy="model_cpu_offload",
            output_path=str(tmp_path / "output.mp4"),
        )

    yield calls, context
    base.clear_cancel("t070-control")


def test_sana_uses_pinned_frames_argument(video_stack):
    calls, context = video_stack
    real_execute.video_execute(context("sana-video-2b-720p"))
    assert calls["loader"] == "sana"
    assert calls["generate"]["frames"] == 13
    assert calls["generate"]["negative_prompt"] == ""
    assert "num_frames" not in calls["generate"]


def test_ti2v_image_is_passed_to_image_pipeline(video_stack):
    calls, context = video_stack
    real_execute.video_execute(context("wan2.2-ti2v-5b", "image2video"))
    assert calls["loader"] == "wan-image"
    assert calls["generate"]["image"].getpixel((0, 0)) == (255, 0, 0)
    assert calls["generate"]["width"] % 32 == 0
    assert calls["generate"]["height"] % 32 == 0


@pytest.mark.parametrize(("model_id", "mode", "loader"), [
    ("ltx-video", "text2video", "ltx"),
    ("ltx-video", "image2video", "ltx-image"),
    ("svd", "image2video", "svd"),
    ("cogvideox-2b", "text2video", "cogvideo"),
    ("cogvideox-5b-i2v", "image2video", "cogvideo-image"),
])
def test_historical_families_do_not_silently_load_wan(video_stack, model_id, mode, loader):
    calls, context = video_stack
    real_execute.video_execute(context(model_id, mode))
    assert calls["loader"] == loader


def test_cancel_during_load_prevents_generation_and_output(video_stack, monkeypatch):
    calls, context = video_stack
    original_load = real_execute._load_video_pipeline

    def cancel_load(*args):
        pipe = original_load(*args)
        base.request_cancel("t070-control")
        return pipe

    monkeypatch.setattr(real_execute, "_load_video_pipeline", cancel_load)
    ctx = context("wan2.1-t2v-1.3b")
    with pytest.raises(base.JobCancelled):
        real_execute.video_execute(ctx)
    assert "generate" not in calls
    assert not Path(ctx.output_path).exists()


def test_text_only_model_rejects_image_input_before_loading(video_stack):
    calls, context = video_stack
    with pytest.raises(base.RuntimeNotReady) as exc:
        real_execute.video_execute(context("wan2.1-t2v-1.3b", "image2video"))
    assert exc.value.kind == "mode-unsupported"
    assert "loader" not in calls


@pytest.mark.parametrize(("model_id", "duration", "fps"), [
    ("wan2.1-t2v-1.3b", 5, 24),
    ("wan2.2-ti2v-5b", 6, 24),
    ("sana-video-2b-720p", 5, 24),
])
def test_over_limit_segment_never_samples_or_publishes(video_stack, model_id, duration, fps):
    calls, context = video_stack
    ctx = context(model_id)
    ctx = replace(ctx, params=replace(ctx.params, duration_seconds=duration, fps=fps))
    with pytest.raises(base.RuntimeNotReady) as exc:
        real_execute.video_execute(ctx)
    assert exc.value.kind == "clip-limit-exceeded"
    assert "generate" not in calls
    assert not Path(ctx.output_path).exists()
