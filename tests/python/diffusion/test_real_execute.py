"""Tests for the v2.2.5 fail-closed generate path (no GPU required)."""

from __future__ import annotations

import json
import sys
import types
from pathlib import Path

import pytest
from runtimes.diffusion.pipelines import base, real_execute, video_base, video_params


def test_resolve_weights_dir_returns_none_when_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    assert real_execute.resolve_weights_dir("sana-1.6b-int4") is None


def test_resolve_weights_dir_finds_safe_and_raw_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    target = tmp_path / "weights" / "sana-1.6b-int4"
    target.mkdir(parents=True)
    (target / "model_index.json").write_text("{}", encoding="utf-8")
    assert real_execute.resolve_weights_dir("sana-1.6b-int4") == target


def _image_ctx(model_id: str = "sana-1.6b-1024") -> base.ExecutionContext:
    return base.ExecutionContext(
        job_id="job-1",
        mode="txt2img",
        params=base.params.parse(
            "txt2img",
            {
                "modelId": model_id,
                "prompt": "a fox",
                "width": 64,
                "height": 64,
                "steps": 1,
                "cfgScale": 1.0,
                "sampler": "euler_a",
                "seed": 1,
            },
        ),
        offload_strategy="cpu",
    )


def _video_ctx(model_id: str = "ltx-video") -> video_base.VideoExecutionContext:
    return video_base.VideoExecutionContext(
        job_id="j",
        params=video_params.parse(
            "text2video",
            {
                "modelId": model_id,
                "prompt": "x",
                "width": 854,
                "height": 480,
                "durationSeconds": 1,
                "fps": 12,
                "steps": 8,
                "cfgScale": 3.5,
                "sampler": "euler_a",
                "seed": 0,
            },
        ),
        offload_strategy="cpu",
        output_path="/tmp/x.mp4",
    )


def test_image_execute_fails_closed_without_gpu(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: False)
    monkeypatch.setattr(real_execute, "allow_cpu", lambda: False)
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "no-gpu")
    with pytest.raises(base.RuntimeNotReady, match="GPU not available"):
        real_execute.image_execute(_image_ctx())


def test_image_execute_fails_when_weights_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute.image_execute(_image_ctx())
    message = str(excinfo.value)
    assert "weights for model sana-1.6b-1024 not found at" in message
    assert str(tmp_path) in message
    assert excinfo.value.kind == "weights-missing"


def test_fail_closed_executor_returns_runtime_not_ready_envelope(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "no-cuda-torch")
    runner = base.PipelineRunner(
        mode="txt2img", execute=base.fail_closed_execute("txt2img")
    )
    out = runner.run(
        {
            "jobId": "job-closed",
            "mode": "txt2img",
            "request": {
                "modelId": "sana-1.6b-1024",
                "prompt": "a fox",
                "width": 64,
                "height": 64,
                "steps": 1,
                "cfgScale": 1.0,
                "sampler": "euler_a",
                "seed": 1,
            },
        }
    )
    assert out["ok"] is False
    assert out["error"] == "runtime-not-ready"
    assert "not ready" in out["message"]
    # v2.17.0 T076 (DF-92): the typed reason rides beside the message.
    assert out["kind"] == "cuda-torch-missing"


def test_typed_kind_survives_the_json_rpc_wire(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    """v2.17.0 T076 (DF-92): Python -> stdout JSON-RPC keeps `kind`."""
    import json

    from runtimes.diffusion import main

    monkeypatch.setattr(base, "torch_cuda_state", lambda: "no-gpu")
    runner = base.PipelineRunner(
        mode="txt2img", execute=base.fail_closed_execute("txt2img")
    )
    request = {
        "jsonrpc": "2.0",
        "id": 7,
        "method": "txt2img",
        "params": {
            "jobId": "job-wire",
            "request": {
                "modelId": "sana-1.6b-1024",
                "prompt": "a fox",
                "width": 64,
                "height": 64,
                "steps": 1,
                "cfgScale": 1.0,
                "sampler": "euler_a",
                "seed": 1,
            },
        },
    }
    main.dispatch(json.dumps(request), {"txt2img": runner.run})
    line = [ln for ln in capsys.readouterr().out.splitlines() if '"id": 7' in ln][-1]
    result = json.loads(line)["result"]
    assert result["kind"] == "gpu-not-available"
    assert result["message"].startswith("image runtime is not ready: GPU not available")


def test_video_select_executor_fail_closes_when_stub_disallowed(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(base, "allow_stub", lambda: False)
    monkeypatch.setattr(base, "can_run_real", lambda: False)
    fn = video_base.select_executor("text2video", real=None)
    ctx = video_base.VideoExecutionContext(
        job_id="j",
        params=video_params.parse(
            "text2video",
            {
                "modelId": "ltx-video",
                "prompt": "x",
                "width": 854,
                "height": 480,
                "durationSeconds": 1,
                "fps": 12,
                "steps": 8,
                "cfgScale": 3.5,
                "sampler": "euler_a",
                "seed": 0,
            },
        ),
        offload_strategy="cpu",
        output_path="/tmp/x.mp4",
    )
    with pytest.raises(base.RuntimeNotReady, match="not ready"):
        fn(ctx)


def test_select_executor_fail_closes_when_stub_disallowed(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(base, "allow_stub", lambda: False)
    monkeypatch.setattr(base, "can_run_real", lambda: False)
    fn = base.select_executor("txt2img", real=None)
    with pytest.raises(base.RuntimeNotReady):
        fn(
            base.ExecutionContext(
                job_id="j",
                mode="txt2img",
                params=base.params.parse(
                    "txt2img",
                    {
                        "modelId": "sdxl-turbo",
                        "prompt": "x",
                        "width": 64,
                        "height": 64,
                        "steps": 1,
                        "cfgScale": 1.0,
                        "sampler": "euler_a",
                        "seed": 1,
                    },
                ),
                offload_strategy="cpu",
            )
        )


# ---------------------------------------------------------------------------
# v2.2.9 T009 -- typed runtime-not-ready reasons (image + video)
# ---------------------------------------------------------------------------


def test_fail_closed_image_reports_cuda_torch_missing(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "no-cuda-torch")
    fn = base.fail_closed_execute("txt2img")
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        fn(_image_ctx())
    message = str(excinfo.value)
    assert "no CUDA torch in the diffusion Python environment" in message
    assert "Ollama" in message
    assert message.startswith("image runtime is not ready")
    assert excinfo.value.kind == "cuda-torch-missing"
    assert "weights" not in message


def test_fail_closed_image_reports_weights_missing_with_id_and_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "ok")
    fn = base.fail_closed_execute("txt2img")
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        fn(_image_ctx("sdxl-turbo"))
    message = str(excinfo.value)
    assert "weights for model sdxl-turbo not found at" in message
    assert str(tmp_path) in message
    assert message.startswith("image runtime is not ready")
    assert excinfo.value.kind == "weights-missing"
    assert "CUDA torch" not in message


def test_fail_closed_image_reports_gpu_not_available(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "no-gpu")
    fn = base.fail_closed_execute("txt2img")
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        fn(_image_ctx())
    message = str(excinfo.value)
    assert "GPU not available" in message
    assert "no usable CUDA device" in message
    assert excinfo.value.kind == "gpu-not-available"


def test_probe_order_reports_cuda_before_weights(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """When BOTH CUDA torch and weights are missing, exactly one kind wins."""
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "no-cuda-torch")
    exc = base.classify_runtime_not_ready("image", "sdxl-turbo")
    assert exc.kind == "cuda-torch-missing"
    assert "weights" not in str(exc)


def test_fail_closed_video_reports_cuda_torch_missing(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "no-cuda-torch")
    fn = video_base.fail_closed_execute("text2video")
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        fn(_video_ctx())
    message = str(excinfo.value)
    assert message.startswith("video runtime is not ready")
    assert "no CUDA torch in the diffusion Python environment" in message
    assert "Ollama" in message
    assert excinfo.value.kind == "cuda-torch-missing"


def test_fail_closed_video_reports_weights_missing_with_id_and_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "ok")
    fn = video_base.fail_closed_execute("text2video")
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        fn(_video_ctx("ltx-video"))
    message = str(excinfo.value)
    assert message.startswith("video runtime is not ready")
    assert "weights for model ltx-video not found at" in message
    assert str(tmp_path) in message
    assert excinfo.value.kind == "weights-missing"


def test_fail_closed_video_reports_gpu_not_available(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "no-gpu")
    fn = video_base.fail_closed_execute("text2video")
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        fn(_video_ctx())
    message = str(excinfo.value)
    assert message.startswith("video runtime is not ready")
    assert "GPU not available" in message
    assert excinfo.value.kind == "gpu-not-available"


def test_video_weights_missing_in_real_execute_names_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute.video_execute(_video_ctx("ltx-video"))
    message = str(excinfo.value)
    assert "weights for model ltx-video not found at" in message
    assert excinfo.value.kind == "weights-missing"


def test_torch_cuda_state_classifies_fake_torch(monkeypatch: pytest.MonkeyPatch):
    import sys
    import types

    fake = types.ModuleType("torch")
    fake.version = types.SimpleNamespace(cuda=None)
    monkeypatch.setitem(sys.modules, "torch", fake)
    assert base.torch_cuda_state() == "no-cuda-torch"

    fake.version = types.SimpleNamespace(cuda="12.1")
    fake.cuda = types.SimpleNamespace(is_available=lambda: False)
    assert base.torch_cuda_state() == "no-gpu"

    fake.cuda = types.SimpleNamespace(is_available=lambda: True)
    assert base.torch_cuda_state() == "ok"


def test_stub_stays_pytest_gated(monkeypatch: pytest.MonkeyPatch):
    """Stub output is pytest-only: the env flag alone never enables it on a
    real host (v2.2.9 Goal-review fix: the flag used to be an OR-gate)."""
    monkeypatch.delenv("NEXUS_DIFFUSION_ALLOW_STUB", raising=False)
    assert base.allow_stub() is True  # pytest sets PYTEST_CURRENT_TEST
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    assert base.allow_stub() is False
    monkeypatch.setenv("NEXUS_DIFFUSION_ALLOW_STUB", "1")
    assert base.allow_stub() is False  # flag without pytest: still no stub


def test_typed_messages_are_ascii_only(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("NEXUS_MODELS_ROOT", "nexus-models-root")
    for kind in ("image", "video"):
        for message in (
            base.cuda_torch_missing_message(kind),
            base.weights_missing_message(kind, "sdxl-turbo"),
            base.gpu_unavailable_message(kind),
        ):
            message.encode("ascii")


def test_sdxl_single_checkpoint_uses_from_single_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    checkpoint = tmp_path / "model.safetensors"
    checkpoint.write_bytes(b"weights")
    calls: list[tuple[str, dict[str, object]]] = []

    class FakeSdxl:
        @staticmethod
        def from_single_file(path: str, **kwargs):
            calls.append((path, kwargs))
            return "pipe"

    fake = types.ModuleType("diffusers")
    fake.StableDiffusionXLPipeline = FakeSdxl
    monkeypatch.setitem(sys.modules, "diffusers", fake)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")

    assert real_execute._load_text_pipe(tmp_path, "realvisxl-v5") == "pipe"
    assert calls == [
        (
            str(checkpoint),
            {"torch_dtype": "bf16", "local_files_only": True},
        )
    ]


def test_sdxl_fp16_diffusers_layout_requests_variant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    (tmp_path / "model_index.json").write_text(
        '{"_class_name": "StableDiffusionXLPipeline"}', encoding="utf-8"
    )
    unet = tmp_path / "unet"
    unet.mkdir()
    (unet / "diffusion_pytorch_model.fp16.safetensors").write_bytes(b"weights")
    calls: list[tuple[str, dict[str, object]]] = []

    class FakeSdxl:
        @staticmethod
        def from_pretrained(path: str, **kwargs):
            calls.append((path, kwargs))
            return "pipe"

    fake = types.ModuleType("diffusers")
    fake.StableDiffusionXLPipeline = FakeSdxl
    monkeypatch.setitem(sys.modules, "diffusers", fake)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")

    assert real_execute._load_text_pipe(tmp_path, "realvisxl-v5") == "pipe"
    assert calls == [
        (
            str(tmp_path),
            {"torch_dtype": "bf16", "local_files_only": True, "variant": "fp16"},
        )
    ]


def test_partial_sana_layout_fails_before_model_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    (tmp_path / "transformer").mkdir()
    (tmp_path / "transformer" / "diffusion_pytorch_model.safetensors").write_bytes(
        b"partial"
    )
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute._load_text_pipe(tmp_path, "sana-1.6b-1024")
    assert excinfo.value.kind == "model-layout-invalid"


def test_clip_frames_for_export_does_not_boolean_test_numpy_batch():
    class AmbiguousArray(list):
        def __bool__(self):
            raise ValueError(
                "The truth value of an array with more than one element is ambiguous."
            )

    batch = AmbiguousArray([AmbiguousArray([object(), object()])])
    result = types.SimpleNamespace(frames=batch)
    frames = real_execute._clip_frames_for_export(result)
    assert len(frames) == 2


def test_align_spatial_makes_advertised_480p_legal_for_wan():
    assert real_execute._align_spatial(854) == 848
    assert real_execute._align_spatial(480) == 480
    assert real_execute._align_spatial(1280) == 1280
    assert real_execute._align_spatial(720) == 720
    assert real_execute._align_spatial(15) == 16


def test_wan_video_uses_complete_pipeline_and_atomically_finalizes_mp4(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    models = tmp_path / "models"
    weights = models / "weights" / "wan2.1-t2v-1.3b"
    weights.mkdir(parents=True)
    (weights / "model_index.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(models))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")

    calls: dict[str, object] = {}

    class FakeGenerator:
        def __init__(self, device: str):
            calls["generator_device"] = device

        def manual_seed(self, seed: int):
            calls["seed"] = seed
            return self

    torch = types.ModuleType("torch")
    torch.Generator = FakeGenerator
    torch.cuda = types.SimpleNamespace(is_available=lambda: True)

    class FakePipe:
        def to(self, device: str):
            calls["device"] = device

        def __call__(self, **kwargs):
            calls["kwargs"] = kwargs
            return types.SimpleNamespace(frames=[[object(), object()]])

    class FakeWanPipeline:
        @staticmethod
        def from_pretrained(path: str, **kwargs):
            calls["load"] = (path, kwargs)
            return FakePipe()

    diffusers = types.ModuleType("diffusers")
    diffusers.WanPipeline = FakeWanPipeline
    utils = types.ModuleType("diffusers.utils")

    def export_to_video(_frames, path: str, fps: int):
        calls["fps"] = fps
        Path(path).write_bytes(b"\x00\x00\x00\x18ftypisomdata")

    utils.export_to_video = export_to_video
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "diffusers", diffusers)
    monkeypatch.setitem(sys.modules, "diffusers.utils", utils)

    output = tmp_path / "result.mp4"
    ctx = _video_ctx("wan2.1-t2v-1.3b")
    ctx = video_base.VideoExecutionContext(
        job_id=ctx.job_id,
        params=ctx.params,
        offload_strategy=ctx.offload_strategy,
        output_path=str(output),
    )
    result = real_execute.video_execute(ctx)

    assert result.mp4_path == str(output)
    assert output.read_bytes()[4:8] == b"ftyp"
    assert calls["kwargs"]["num_frames"] == 13
    assert calls["kwargs"]["width"] == 848
    assert calls["kwargs"]["height"] == 480
    assert calls["fps"] == 12
    assert not list(tmp_path.glob("*.partial.mp4"))
    assert result.extra["pipeline"] == "wan"


def test_move_pipe_streams_layers_for_sequential_offload(monkeypatch: pytest.MonkeyPatch):
    """v2.17.0 T114 (DF-323): sequential offload must not fall back to whole-model offload."""
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    monkeypatch.setitem(
        sys.modules, "torch", types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: True))
    )
    calls: list[str] = []

    class Pipe:
        def enable_sequential_cpu_offload(self):
            calls.append("sequential")

        def enable_model_cpu_offload(self):
            calls.append("model")

        def to(self, device):
            calls.append(f"to:{device}")

    real_execute._move_pipe(Pipe(), "sequential_cpu_offload")
    real_execute._move_pipe(Pipe(), "model_cpu_offload")
    real_execute._move_pipe(Pipe(), "keep_on_gpu")
    assert calls == ["sequential", "model", "to:cuda"]


def _two_phase_wan(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, free_vram: int):
    """Fakes for the DF-318 two-phase Wan load; returns the recorded events and pipes."""
    models = tmp_path / "models"
    weights = models / "weights" / "wan2.1-t2v-1.3b"
    (weights / "transformer").mkdir(parents=True)
    (weights / "model_index.json").write_text("{}", encoding="utf-8")
    header = json.dumps(
        {"w": {"dtype": "F32", "shape": [1], "data_offsets": [0, 4]}}
    ).encode()
    (weights / "transformer" / "diffusion_pytorch_model.safetensors").write_bytes(
        len(header).to_bytes(8, "little") + header + b"\x00" * 4
    )
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(models))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")
    events: list[str] = []

    class FakeGenerator:
        def __init__(self, device: str):
            pass

        def manual_seed(self, seed: int):
            return self

    class NoGrad:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    torch = types.ModuleType("torch")
    torch.Generator = FakeGenerator
    torch.no_grad = NoGrad
    torch.cuda = types.SimpleNamespace(
        is_available=lambda: True,
        empty_cache=lambda: events.append("empty_cache"),
        mem_get_info=lambda: (free_vram, 16 * 2**30),
    )

    class Part:
        def __init__(self, name: str):
            self.name = name

        def to(self, device: str):
            events.append(f"{self.name}.to:{device}")

    class EncoderPipe:
        text_encoder = Part("text_encoder")

        def encode_prompt(self, **kwargs):
            events.append(f"encode:{kwargs['prompt']}")
            return "POS", "NEG"

    class DenoisePipe:
        vae = Part("vae")
        image_encoder = None
        kwargs: dict[str, object] = {}

        def enable_model_cpu_offload(self):
            events.append("offload")

        def __call__(self, **kwargs):
            DenoisePipe.kwargs = kwargs
            return types.SimpleNamespace(frames=[[object(), object()]])

    class FakeWanPipeline:
        @staticmethod
        def from_pretrained(path: str, **kwargs):
            if kwargs.get("transformer", "absent") is None:
                assert kwargs["vae"] is None
                events.append("load:encoder")
                return EncoderPipe()
            assert (
                kwargs["text_encoder"] is None
                and kwargs["transformer"] == "TRANSFORMER"
            )
            events.append("load:denoiser")
            return DenoisePipe()

    class FakeTransformer:
        @staticmethod
        def from_pretrained(path: str, **kwargs):
            events.append(f"load:transformer:{kwargs.get('device_map')}")
            return "TRANSFORMER"

    diffusers = types.ModuleType("diffusers")
    diffusers.WanPipeline = FakeWanPipeline
    diffusers.WanTransformer3DModel = FakeTransformer
    utils = types.ModuleType("diffusers.utils")
    utils.export_to_video = lambda _frames, path, fps: Path(path).write_bytes(
        b"\x00\x00\x00ftypisomdata"
    )
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "diffusers", diffusers)
    monkeypatch.setitem(sys.modules, "diffusers.utils", utils)
    ctx = _video_ctx("wan2.1-t2v-1.3b")
    ctx = video_base.VideoExecutionContext(
        job_id=ctx.job_id,
        params=ctx.params,
        offload_strategy="model_cpu_offload",
        output_path=str(tmp_path / "result.mp4"),
    )
    real_execute.video_execute(ctx)
    return events, DenoisePipe.kwargs


def test_wan_video_encodes_alone_then_loads_transformer_onto_gpu(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """v2.17.0 T114 (DF-318): encoder and transformer never share system RAM."""
    events, kwargs = _two_phase_wan(tmp_path, monkeypatch, free_vram=15 * 2**30)
    order = [e for e in events if e.startswith(("load:", "encode:", "text_encoder"))]
    assert order == [
        "load:encoder",
        "text_encoder.to:cuda",
        "encode:x",
        "load:transformer:cuda",
        "load:denoiser",
    ]
    assert "vae.to:cuda" in events and "offload" not in events
    assert (
        kwargs["prompt_embeds"] == "POS" and kwargs["negative_prompt_embeds"] == "NEG"
    )
    assert "prompt" not in kwargs and "negative_prompt" not in kwargs


def test_wan_video_offloads_the_transformer_when_the_gpu_has_no_room(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    events, kwargs = _two_phase_wan(tmp_path, monkeypatch, free_vram=1 * 2**30)
    assert "load:transformer:None" in events
    assert "offload" in events and "vae.to:cuda" not in events
    assert kwargs["prompt_embeds"] == "POS"


def test_safetensors_bf16_bytes_halves_float32_shards(tmp_path: Path):
    for name, dtype in (("a.safetensors", "F32"), ("b.safetensors", "BF16")):
        header = json.dumps(
            {"w": {"dtype": dtype, "shape": [2], "data_offsets": [0, 8]}}
        ).encode()
        (tmp_path / name).write_bytes(
            len(header).to_bytes(8, "little") + header + b"\x00" * 8
        )
    a = (tmp_path / "a.safetensors").stat().st_size
    b = (tmp_path / "b.safetensors").stat().st_size
    assert real_execute._safetensors_bf16_bytes(tmp_path) == a // 2 + b


def test_wan_video_rejects_partial_raw_layout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    models = tmp_path / "models"
    weights = models / "weights" / "wan2.1-t2v-1.3b"
    weights.mkdir(parents=True)
    (weights / "diffusion_pytorch_model.safetensors").write_bytes(b"partial")
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(models))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute.video_execute(_video_ctx("wan2.1-t2v-1.3b"))
    assert excinfo.value.kind == "model-layout-invalid"
    assert "model_index.json" in str(excinfo.value)


def test_is_sana_video_model_does_not_match_image_sana():
    assert real_execute.is_sana_video_model("sana-video-2b-720p") is True
    assert real_execute.is_sana_video_model("sana-video") is True
    assert real_execute.is_sana_video_model("sana-1.6b-1024") is False
    assert real_execute.is_sana_video_model("wan2.1-t2v-1.3b") is False


def _write_sana_video_layout(weights: Path) -> None:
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


def test_sana_video_incomplete_tree_names_model_index(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    models = tmp_path / "models"
    weights = models / "weights" / "sana-video-2b-720p"
    weights.mkdir(parents=True)
    transformer = weights / "transformer"
    transformer.mkdir()
    (transformer / "diffusion_pytorch_model-00001-of-00002.safetensors").write_bytes(
        b"partial"
    )
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(models))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute.video_execute(_video_ctx("sana-video-2b-720p"))
    message = str(excinfo.value)
    assert excinfo.value.kind == "model-layout-invalid"
    assert "model_index.json" in message
    assert "sana-video-2b-720p" in message
    assert "WanPipeline" not in message


def test_sana_video_names_later_missing_layout_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    models = tmp_path / "models"
    weights = models / "weights" / "sana-video-2b-720p"
    weights.mkdir(parents=True)
    for relative in (
        "model_index.json",
        "scheduler/scheduler_config.json",
        "text_encoder/config.json",
        "tokenizer/tokenizer_config.json",
        "transformer/config.json",
    ):
        target = weights / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("{}", encoding="utf-8")
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(models))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute.video_execute(_video_ctx("sana-video-2b-720p"))
    message = str(excinfo.value)
    assert excinfo.value.kind == "model-layout-invalid"
    assert "config.json" in message
    assert "vae" in message.replace("\\", "/")


def test_sana_video_complete_fixture_does_not_call_wan_pipeline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    models = tmp_path / "models"
    weights = models / "weights" / "sana-video-2b-720p"
    weights.mkdir(parents=True)
    _write_sana_video_layout(weights)
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(models))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")

    calls: dict[str, object] = {}

    class FakeGenerator:
        def __init__(self, device: str):
            calls["generator_device"] = device

        def manual_seed(self, seed: int):
            calls["seed"] = seed
            return self

    torch = types.ModuleType("torch")
    torch.Generator = FakeGenerator
    torch.cuda = types.SimpleNamespace(is_available=lambda: True)

    class FakePipe:
        def to(self, device: str):
            calls["device"] = device

        def __call__(self, **kwargs):
            calls["kwargs"] = kwargs
            return types.SimpleNamespace(frames=[[object(), object()]])

    class FakeSanaVideoPipeline:
        @staticmethod
        def from_pretrained(path: str, **kwargs):
            calls["load"] = (path, kwargs)
            return FakePipe()

    class FakeWanPipeline:
        @staticmethod
        def from_pretrained(path: str, **kwargs):
            raise AssertionError("WanPipeline must not load SANA-Video")

    diffusers = types.ModuleType("diffusers")
    diffusers.SanaVideoPipeline = FakeSanaVideoPipeline
    diffusers.WanPipeline = FakeWanPipeline
    utils = types.ModuleType("diffusers.utils")

    def export_to_video(_frames, path: str, fps: int):
        calls["fps"] = fps
        Path(path).write_bytes(b"\x00\x00\x00\x18ftypisomdata")

    utils.export_to_video = export_to_video
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "diffusers", diffusers)
    monkeypatch.setitem(sys.modules, "diffusers.utils", utils)

    output = tmp_path / "sana.mp4"
    ctx = _video_ctx("sana-video-2b-720p")
    ctx = video_base.VideoExecutionContext(
        job_id=ctx.job_id,
        params=ctx.params,
        offload_strategy=ctx.offload_strategy,
        output_path=str(output),
    )
    result = real_execute.video_execute(ctx)

    assert result.mp4_path == str(output)
    assert output.read_bytes()[4:8] == b"ftyp"
    assert calls["load"][0] == str(weights)
    assert calls["load"][1]["local_files_only"] is True
    assert result.extra["pipeline"] == "sana"
    assert not list(tmp_path.glob("*.partial.mp4"))


def test_sana_video_image2video_conditions_on_the_source_frame(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """v2.17.0 T079: a continuation segment runs SanaImageToVideoPipeline on the same weights."""
    import base64
    import io

    from PIL import Image

    models = tmp_path / "models"
    weights = models / "weights" / "sana-video-2b-720p"
    weights.mkdir(parents=True)
    _write_sana_video_layout(weights)
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(models))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")
    calls: dict[str, object] = {}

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

    class FakeSanaImageToVideoPipeline:
        @staticmethod
        def from_pretrained(path: str, **kwargs):
            calls["load"] = path
            return FakePipe()

    class FakeSanaVideoPipeline:
        @staticmethod
        def from_pretrained(path: str, **kwargs):
            raise AssertionError(
                "text-to-video must not load for an image-conditioned segment"
            )

    diffusers = types.ModuleType("diffusers")
    diffusers.SanaImageToVideoPipeline = FakeSanaImageToVideoPipeline
    diffusers.SanaVideoPipeline = FakeSanaVideoPipeline
    utils = types.ModuleType("diffusers.utils")
    utils.export_to_video = lambda _frames, path, fps: Path(path).write_bytes(
        b"\x00\x00\x00\x18ftypisomdata"
    )
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "diffusers", diffusers)
    monkeypatch.setitem(sys.modules, "diffusers.utils", utils)

    buffer = io.BytesIO()
    Image.new("RGB", (64, 36), (200, 40, 10)).save(buffer, format="PNG")
    frame = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()
    output = tmp_path / "segment-2.mp4"
    ctx = video_base.VideoExecutionContext(
        job_id="j2",
        params=video_params.parse(
            "image2video",
            {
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
                "sourceImage": frame,
                "continueFrom": {
                    "priorJobId": "j1",
                    "segmentIndex": 1,
                    "segmentCount": 3,
                },
            },
        ),
        offload_strategy="cpu",
        output_path=str(output),
    )
    result = real_execute.video_execute(ctx)

    assert calls["load"] == str(weights)
    assert result.extra["pipeline"] == "sana-image"
    image = calls["kwargs"]["image"]
    assert image.size == (calls["kwargs"]["width"], calls["kwargs"]["height"])
    assert image.getpixel((0, 0)) == (200, 40, 10)
    assert "frames" in calls["kwargs"] and "num_frames" not in calls["kwargs"]
    assert isinstance(calls["kwargs"]["negative_prompt"], str)


def test_sana_video_missing_class_is_runtime_not_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    models = tmp_path / "models"
    weights = models / "weights" / "sana-video-2b-720p"
    weights.mkdir(parents=True)
    _write_sana_video_layout(weights)
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(models))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: True)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")

    torch = types.ModuleType("torch")
    torch.Generator = object
    torch.cuda = types.SimpleNamespace(is_available=lambda: True)
    diffusers = types.ModuleType("diffusers")
    utils = types.ModuleType("diffusers.utils")
    utils.export_to_video = lambda *_args, **_kwargs: None
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "diffusers", diffusers)
    monkeypatch.setitem(sys.modules, "diffusers.utils", utils)

    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute.sana_video_execute(_video_ctx("sana-video-2b-720p"))
    assert "SanaVideoPipeline" in str(excinfo.value)
    assert excinfo.value.kind == "diffusers-missing"


def test_decode_source_image_opens_an_existing_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    png = tmp_path / "fox.png"
    png.write_bytes(b"stub")
    opened: dict[str, object] = {}

    class FakeImg:
        def convert(self, mode: str) -> str:
            opened["mode"] = mode
            return "rgb"

    class FakeImage:
        @staticmethod
        def open(target: object) -> FakeImg:
            opened["target"] = str(target)
            return FakeImg()

    pil = types.ModuleType("PIL")
    pil.Image = FakeImage  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "PIL", pil)
    monkeypatch.setitem(sys.modules, "PIL.Image", FakeImage)
    assert real_execute.decode_source_image(str(png)) == "rgb"
    assert opened["mode"] == "RGB"
    assert opened["target"] == str(png)


# --- v2.4.4 Phase 3 (T012): restyle identity on the GPU path ----------------
#
# Field screenshot 3 showed "Make the puppy black" returning the tan puppy
# unchanged, twice. Three defects in `image_execute` could each cause it: a
# `strength or 0.75` that rewrote a caller's real value, a seed that was never
# forwarded so the generator was unseeded, and no check at all that the output
# differed from the input. These tests pin all three.


def _img2img_ctx(strength, tmp_path: Path) -> base.ExecutionContext:
    from PIL import Image  # type: ignore[import-not-found]
    import base64 as _b64
    import io as _io

    buf = _io.BytesIO()
    Image.new("RGB", (8, 8), (200, 170, 120)).save(buf, format="PNG")
    source = _b64.b64encode(buf.getvalue()).decode("ascii")
    request = {
        "modelId": "sana-1.6b-1024",
        "prompt": "Keep the same composition. Change the puppy's fur to black.",
        "width": 8,
        "height": 8,
        "steps": 1,
        "cfgScale": 1.0,
        "sampler": "euler_a",
        "seed": 4242,
        "sourceImage": source,
        "strength": strength,
    }
    return base.ExecutionContext(
        job_id="job-restyle",
        mode="img2img",
        params=base.params.parse("img2img", request),
        offload_strategy="cpu",
    )


class _RecordingPipe:
    """Stub pipeline that records kwargs and returns a chosen image."""

    def __init__(self, image):
        self._image = image
        self.kwargs = None

    def __call__(self, **kwargs):
        self.kwargs = kwargs
        return types.SimpleNamespace(images=[self._image])


class _FakeGenerator:
    def __init__(self, device: str):
        self.device = device
        self._seed = None

    def manual_seed(self, seed: int):
        self._seed = seed
        return self

    def initial_seed(self) -> int:
        return self._seed


def _install_fake_torch(monkeypatch: pytest.MonkeyPatch) -> None:
    """torch is not installed in the unit environment; the seed contract is."""
    fake = types.ModuleType("torch")
    fake.Generator = lambda device="cpu": _FakeGenerator(device)  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "torch", fake)


def _prepare(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, pipe) -> None:
    _install_fake_torch(monkeypatch)
    weights = tmp_path / "weights" / "sana-1.6b-1024"
    weights.mkdir(parents=True)
    (weights / "model_index.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: False)
    monkeypatch.setattr(real_execute, "allow_cpu", lambda: True)
    monkeypatch.setattr(real_execute, "_load_image_pipe", lambda *a, **k: pipe)
    monkeypatch.setattr(real_execute, "_move_pipe", lambda *a, **k: None)


def test_restyle_forwards_exact_strength_and_seeded_generator(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from PIL import Image  # type: ignore[import-not-found]

    pipe = _RecordingPipe(Image.new("RGB", (8, 8), (10, 10, 10)))
    _prepare(monkeypatch, tmp_path, pipe)

    out = real_execute.image_execute(_img2img_ctx(0.85, tmp_path))

    assert pipe.kwargs is not None
    assert pipe.kwargs["strength"] == 0.85
    # The seed must actually reach the pipeline; an unseeded generator makes a
    # restyle unreproducible and its failures undiagnosable.
    assert pipe.kwargs["generator"] is not None
    assert pipe.kwargs["generator"].initial_seed() == 4242
    assert out.extra["mode"] == "img2img"
    assert out.extra["strength"] == 0.85


def test_restyle_does_not_rewrite_a_deliberate_zero_strength(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from PIL import Image  # type: ignore[import-not-found]

    pipe = _RecordingPipe(Image.new("RGB", (8, 8), (10, 10, 10)))
    _prepare(monkeypatch, tmp_path, pipe)

    real_execute.image_execute(_img2img_ctx(0.0, tmp_path))

    # `strength or 0.75` silently turned a real 0 into 0.75, so the value the
    # UI chose was not the value the pipeline ran.
    assert pipe.kwargs["strength"] == 0.0


def test_restyle_fails_closed_when_the_pipeline_echoes_the_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from PIL import Image  # type: ignore[import-not-found]

    # A pipeline that returns the source unchanged is exactly the observed
    # field behavior. It must be an error, not a successful-looking turn.
    echo = Image.new("RGB", (8, 8), (200, 170, 120))
    pipe = _RecordingPipe(echo)
    _prepare(monkeypatch, tmp_path, pipe)

    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute.image_execute(_img2img_ctx(0.85, tmp_path))
    assert excinfo.value.kind == "unchanged-output"
    assert "unchanged" in str(excinfo.value)


def test_restyle_reports_source_and_output_digests(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from PIL import Image  # type: ignore[import-not-found]

    pipe = _RecordingPipe(Image.new("RGB", (8, 8), (10, 10, 10)))
    _prepare(monkeypatch, tmp_path, pipe)

    out = real_execute.image_execute(_img2img_ctx(0.85, tmp_path))

    assert out.extra["sourceDigest"]
    assert out.extra["outputDigest"]
    assert out.extra["outputDigest"] != out.extra["sourceDigest"]


def test_txt2img_reports_no_source_digest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from PIL import Image  # type: ignore[import-not-found]

    pipe = _RecordingPipe(Image.new("RGB", (8, 8), (10, 10, 10)))
    weights = tmp_path / "weights" / "sana-1.6b-1024"
    weights.mkdir(parents=True)
    (weights / "model_index.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    monkeypatch.setattr(real_execute, "gpu_ready", lambda: False)
    monkeypatch.setattr(real_execute, "allow_cpu", lambda: True)
    monkeypatch.setattr(real_execute, "_load_text_pipe", lambda *a, **k: pipe)
    monkeypatch.setattr(real_execute, "_move_pipe", lambda *a, **k: None)
    _install_fake_torch(monkeypatch)

    out = real_execute.image_execute(_image_ctx())

    assert out.extra["sourceDigest"] is None
    assert out.extra["outputDigest"]
    # A fresh generation has nothing to compare against, so the clone guard
    # must not fire on it.
    assert pipe.kwargs["generator"].initial_seed() == 1



# --- v2.4.4 Phase 4 (T016): honest missing-class errors -------------------
#
# Field screenshot 4 put a raw `ImportError: cannot import name
# 'SanaVideoPipeline' from 'diffusers'` straight into the chat bubble. A
# missing pipeline class means the media runtime was provisioned from a pin
# that does not carry it, so it is a typed `diffusers-missing` not-ready with
# a sentence naming the class and the installed version. Image SANA is probed
# the same way; before this phase it had no guard at all and leaked the raw
# error through the generic exception wrapper.


def _diffusers_without(monkeypatch: pytest.MonkeyPatch, *missing: str) -> None:
    fake = types.ModuleType("diffusers")
    fake.__version__ = "0.34.0"
    for name in ("SanaPipeline", "SanaVideoPipeline", "WanPipeline"):
        if name not in missing:
            setattr(fake, name, object())
    monkeypatch.setitem(sys.modules, "diffusers", fake)


def test_missing_sana_video_class_is_typed_not_a_traceback(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    _diffusers_without(monkeypatch, "SanaVideoPipeline")
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: None)

    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute._load_video_pipeline("sana", tmp_path)

    assert excinfo.value.kind == "diffusers-missing"
    message = str(excinfo.value)
    assert "SanaVideoPipeline" in message
    # The installed version is the fact that separates a bad pin from a bad
    # model directory, so the sentence must carry it.
    assert "0.34.0" in message
    # No raw import traceback text in a user-visible sentence.
    assert "cannot import name" not in message


def test_missing_image_sana_class_is_typed_too(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    _diffusers_without(monkeypatch, "SanaPipeline")
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: None)
    (tmp_path / "model_index.json").write_text("{}", encoding="utf-8")

    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute._load_text_pipe(tmp_path, "sana-1.6b-1024")

    assert excinfo.value.kind == "diffusers-missing"
    assert "SanaPipeline" in str(excinfo.value)


def test_present_sana_video_class_is_used_and_never_wan(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    calls: list[str] = []

    class _Sana:
        @staticmethod
        def from_pretrained(path, **kwargs):
            calls.append("sana")
            return "sana-pipe"

    class _Wan:
        @staticmethod
        def from_pretrained(path, **kwargs):
            calls.append("wan")
            return "wan-pipe"

    fake = types.ModuleType("diffusers")
    fake.__version__ = "0.36.0"
    fake.SanaVideoPipeline = _Sana
    fake.WanPipeline = _Wan
    monkeypatch.setitem(sys.modules, "diffusers", fake)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: None)

    assert real_execute._load_video_pipeline("sana", tmp_path) == "sana-pipe"
    assert calls == ["sana"]


def test_torch_too_old_is_a_typed_accelerator_failure(
    monkeypatch: pytest.MonkeyPatch,
):
    # v2.4.8 Phase 8: operator evidence 2026-09-07 -- torch 2.3.0+cu121 passed
    # every probe and the first video generate raised
    # "module 'torch.nn' has no attribute 'RMSNorm'".
    monkeypatch.setattr(base, "torch_cuda_state", lambda: "torch-too-old")
    failure = base.accelerator_not_ready("video")
    assert failure.kind == "torch-too-old"
    assert "older than 2.4" in str(failure)
    assert "Settings > Video" in str(failure)
    classified = base.classify_runtime_not_ready("video", None)
    assert classified.kind == "torch-too-old"
    assert base.torch_too_old("2.3.0+cu121") is True
    assert base.torch_too_old("2.4.0") is False
    assert base.torch_too_old("2.5.1+cu121") is False
    assert base.torch_too_old("") is False
    assert base.torch_too_old("nightly") is False


def test_emit_stage_forwards_through_the_installed_sink():
    seen: list[dict] = []
    base.set_progress_sink(seen.append)
    try:
        base.emit_stage("job-1", "loading")
        base.emit_stage("job-1", "generating")
        base.emit_stage("", "loading")  # no job id: nothing emitted
    finally:
        base.set_progress_sink(None)
    assert seen == [
        {"kind": "progress", "jobId": "job-1", "stage": "loading"},
        {"kind": "progress", "jobId": "job-1", "stage": "generating"},
    ]
    base.emit_stage("job-2", "loading")  # no sink: silently ignored

def test_decode_memory_savers_are_enabled_on_every_pipe():
    """v2.4.11: a 2K decode ran for ten minutes at 100% GPU and never finished.

    Tiling and slicing let the VAE decode in pieces that fit the card. They are
    enabled for every run: they cost nothing on a small image, and the run that
    needs them is the one nobody predicted.
    """
    calls: list[str] = []

    class _Pipe:
        def enable_vae_tiling(self):
            calls.append("tiling")

        def enable_vae_slicing(self):
            calls.append("slicing")

    assert real_execute.enable_decode_memory_savers(_Pipe()) == [
        "enable_vae_tiling",
        "enable_vae_slicing",
    ]
    assert calls == ["tiling", "slicing"]


def test_decode_memory_savers_survive_a_pipe_that_refuses():
    """A saver that raises must never take the generation down with it."""

    class _Pipe:
        def enable_vae_tiling(self):
            raise RuntimeError("unsupported on this backend")

        def enable_vae_slicing(self):
            return None

    assert real_execute.enable_decode_memory_savers(_Pipe()) == ["enable_vae_slicing"]


def test_decode_memory_savers_tolerate_a_bare_pipe():
    assert real_execute.enable_decode_memory_savers(object()) == []

def test_detects_the_bf16_variant_including_sharded_weights(tmp_path: Path):
    """v2.4.11: SANA publishes bf16, and shards its text encoder.

    `_pipeline_load_kwargs` only knew `*.fp16.safetensors`, so a complete SANA
    directory loaded with no variant at all and diffusers looked for files that
    are not in the repo.
    """
    (tmp_path / "transformer").mkdir()
    (tmp_path / "text_encoder").mkdir()
    (tmp_path / "transformer" / "diffusion_pytorch_model.bf16.safetensors").write_bytes(b"w")
    (tmp_path / "text_encoder" / "model.bf16-00001-of-00002.safetensors").write_bytes(b"w")

    assert real_execute._detect_variant(tmp_path) == "bf16"


def test_prefers_fp16_when_a_model_ships_both(tmp_path: Path):
    (tmp_path / "unet").mkdir()
    (tmp_path / "unet" / "diffusion_pytorch_model.fp16.safetensors").write_bytes(b"w")
    (tmp_path / "unet" / "diffusion_pytorch_model.bf16.safetensors").write_bytes(b"w")
    assert real_execute._detect_variant(tmp_path) == "fp16"


def test_no_variant_for_plainly_named_weights(tmp_path: Path):
    """Sana Sprint ships one precision under the default names."""
    (tmp_path / "vae").mkdir()
    (tmp_path / "vae" / "diffusion_pytorch_model.safetensors").write_bytes(b"w")
    assert real_execute._detect_variant(tmp_path) is None
