"""v2.17.0 T069: inpaint, outpaint, LoRA and ControlNet on the real path.

These pin the decisions `image_execute` makes before and after the pipeline
call. The pipeline itself is a recording stub here; the GPU run with the
installed SDXL and SANA weights is recorded in
docs/releases/v2/v2.17/development/v2.17.0-diffusion-evidence.json.
"""

from __future__ import annotations

import base64
import io
import types
from pathlib import Path

import pytest
from PIL import Image

from runtimes.diffusion.pipelines import base, real_execute

SDXL = "realvisxl-v5"


def _b64(image: Image.Image) -> str:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _painted_mask(size: tuple[int, int], box: tuple[int, int, int, int]) -> str:
    """The MaskEditor export: transparent canvas, translucent white brush."""
    canvas = Image.new("RGBA", size, (0, 0, 0, 0))
    canvas.paste((255, 255, 255, 178), box)
    return _b64(canvas)


def _ctx(mode: str, model: str = SDXL, **extra) -> base.ExecutionContext:
    request = {
        "modelId": model,
        "prompt": "a red door",
        "width": 1024,
        "height": 1024,
        "steps": 2,
        "cfgScale": 5.0,
        "sampler": "euler_a",
        "seed": 7,
        **extra,
    }
    return base.ExecutionContext(
        job_id=f"job-{mode}",
        mode=mode,
        params=base.params.parse(mode, request),
        offload_strategy="cpu",
    )


class _Pipe:
    def __init__(self, color=(0, 0, 255)):
        self.color = color
        self.kwargs: dict | None = None
        self.loaded: list[tuple] = []
        self.adapters: tuple | None = None

    def __call__(self, **kwargs):
        self.kwargs = kwargs
        size = (kwargs["width"], kwargs["height"])
        return types.SimpleNamespace(images=[Image.new("RGB", size, self.color)])

    def load_lora_weights(self, path, **kwargs):
        self.loaded.append((path, kwargs))

    def set_adapters(self, names, adapter_weights):
        self.adapters = (names, adapter_weights)


@pytest.fixture
def host(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    for model in (SDXL, "sana-1.6b-2k"):
        weights = tmp_path / "weights" / model
        weights.mkdir(parents=True)
        (weights / "model_index.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
    monkeypatch.setattr(real_execute, "_require_accelerator", lambda: None)
    monkeypatch.setattr(real_execute, "_seeded_generator", lambda seed: {})
    monkeypatch.setattr(real_execute, "_move_pipe", lambda *a, **k: None)
    pipe = _Pipe()
    loads: list[str] = []

    def loader(name):
        def load(*args, **kwargs):
            loads.append(name)
            return pipe

        return load

    for name in ("_load_text_pipe", "_load_image_pipe", "_load_inpaint_pipe"):
        monkeypatch.setattr(real_execute, name, loader(name))
    return types.SimpleNamespace(root=tmp_path, pipe=pipe, loads=loads)


def test_inpaint_repaints_only_the_painted_area(host):
    source = Image.new("RGB", (64, 48), (200, 10, 10))
    out = real_execute.image_execute(
        _ctx(
            "inpaint",
            sourceImage=_b64(source),
            mask=_painted_mask((64, 48), (40, 0, 64, 48)),
        )
    )
    kwargs = host.pipe.kwargs
    assert host.loads == ["_load_inpaint_pipe"]
    # The edit runs at the source size, not the form's 1024 txt2img size.
    assert (kwargs["width"], kwargs["height"]) == (64, 48)
    assert kwargs["strength"] == 0.85
    mask = kwargs["mask_image"]
    assert mask.getpixel((50, 10)) == 255 and mask.getpixel((5, 10)) == 0
    result = Image.open(io.BytesIO(out.png_bytes)).convert("RGB")
    assert result.getpixel((5, 10)) == (200, 10, 10)  # untouched source pixel
    assert result.getpixel((60, 10)) == (0, 0, 255)  # repainted pixel
    assert out.extra["mode"] == "inpaint" and out.extra["loras"] == []


def test_inpaint_reads_an_opaque_segmentation_mask_by_luminance(host):
    source = Image.new("RGB", (32, 32), (10, 200, 10))
    seg = Image.new("L", (32, 32), 0)
    seg.paste(255, (0, 0, 16, 32))
    real_execute.image_execute(
        _ctx("inpaint", sourceImage=_b64(source), mask=_b64(seg))
    )
    mask = host.pipe.kwargs["mask_image"]
    assert mask.getpixel((4, 4)) == 255 and mask.getpixel((28, 4)) == 0


def test_empty_mask_fails_before_any_model_load(host):
    source = Image.new("RGB", (32, 32))
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute.image_execute(
            _ctx(
                "inpaint",
                sourceImage=_b64(source),
                mask=_painted_mask((32, 32), (0, 0, 0, 0)),
            )
        )
    assert err.value.kind == "mask-empty"
    assert host.loads == []


@pytest.mark.parametrize(
    ("direction", "size", "new_px", "kept_px"),
    [
        ("right", (64 + 64, 32), (120, 16), (2, 16)),
        ("left", (64 + 64, 32), (2, 16), (120, 16)),
        ("top", (64, 32 + 64), (32, 2), (32, 90)),
        ("bottom", (64, 32 + 64), (32, 90), (32, 2)),
    ],
)
def test_outpaint_widens_the_canvas_toward_the_direction(
    host, direction, size, new_px, kept_px
):
    source = Image.new("RGB", (64, 32), (220, 220, 0))
    out = real_execute.image_execute(
        _ctx("outpaint", sourceImage=_b64(source), direction=direction, pixels=60)
    )
    kwargs = host.pipe.kwargs
    assert host.loads == ["_load_inpaint_pipe"]
    assert (kwargs["width"], kwargs["height"]) == size  # 60 rounds up to 64
    assert kwargs["strength"] == 1.0
    assert kwargs["mask_image"].getpixel(new_px) == 255
    assert kwargs["mask_image"].getpixel(kept_px) == 0
    result = Image.open(io.BytesIO(out.png_bytes)).convert("RGB")
    assert result.size == size
    assert result.getpixel(new_px) == (0, 0, 255)
    assert result.getpixel(kept_px) == (220, 220, 0)


@pytest.mark.parametrize("mode", ["inpaint", "outpaint"])
def test_sana_refuses_inpaint_and_outpaint_before_loading(host, mode):
    extra = {"sourceImage": _b64(Image.new("RGB", (16, 16)))}
    extra.update(
        {"mask": _painted_mask((16, 16), (0, 0, 8, 8))}
        if mode == "inpaint"
        else {"direction": "left", "pixels": 32}
    )
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute.image_execute(_ctx(mode, model="sana-1.6b-2k", **extra))
    assert err.value.kind == "mode-unsupported"
    assert host.loads == []


def test_requested_lora_is_loaded_from_local_disk_with_its_weight(
    host, monkeypatch: pytest.MonkeyPatch
):
    loras = host.root / "loras"
    loras.mkdir()
    (loras / "detail-tweaker.safetensors").write_bytes(b"lora-bytes")
    import importlib.util

    monkeypatch.setattr(importlib.util, "find_spec", lambda name: object())
    out = real_execute.image_execute(
        _ctx("txt2img", loras=[{"id": "lora:detail-tweaker", "weight": 0.6}])
    )
    path, kwargs = host.pipe.loaded[0]
    assert Path(path) == loras
    assert kwargs["weight_name"] == "detail-tweaker.safetensors"
    assert kwargs["local_files_only"] is True
    assert host.pipe.adapters == (["nexus_lora_0"], [0.6])
    assert out.extra["loras"][0]["id"] == "lora:detail-tweaker"
    assert out.extra["loras"][0]["weight"] == 0.6


def test_missing_lora_or_backend_fails_instead_of_being_dropped(
    host, monkeypatch: pytest.MonkeyPatch
):
    import importlib.util

    ctx = _ctx("txt2img", loras=[{"id": "lora:absent", "weight": 1.0}])
    monkeypatch.setattr(importlib.util, "find_spec", lambda name: None)
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute.image_execute(ctx)
    assert err.value.kind == "lora-backend-missing"
    monkeypatch.setattr(importlib.util, "find_spec", lambda name: object())
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute.image_execute(ctx)
    assert err.value.kind == "lora-missing"
    assert host.pipe.kwargs is None  # the pipeline never ran without the LoRA


def test_sana_refuses_loras(host):
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute.image_execute(
            _ctx("txt2img", model="sana-1.6b-2k", loras=[{"id": "x", "weight": 1.0}])
        )
    assert err.value.kind == "lora-unsupported"


def _control(preprocessor: str = "none") -> dict:
    return {
        "modelId": "controlnet-sdxl-canny",
        "conditionImage": _b64(Image.new("RGB", (16, 16), (255, 255, 255))),
        "weight": 0.7,
        "preprocessor": preprocessor,
    }


def test_missing_controlnet_is_typed_not_silently_skipped(host):
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute.image_execute(_ctx("txt2img", controlNet=_control()))
    assert err.value.kind == "controlnet-missing"
    assert "controlnet-sdxl-canny" in str(err.value)
    assert host.pipe.kwargs is None
    # v2.17.0 T075: refused in preflight, before the base model loads.
    assert host.loads == []


@pytest.mark.parametrize(
    ("mode", "key"), [("txt2img", "image"), ("img2img", "control_image")]
)
def test_controlnet_conditioning_reaches_the_pipeline(
    host, monkeypatch: pytest.MonkeyPatch, mode, key
):
    seen: list[tuple] = []
    _install_controlnet(
        host.root, "ControlNetModel", ("diffusion_pytorch_model.safetensors",)
    )

    def load(weights, model_id, mode_, control_id):
        seen.append((mode_, control_id))
        return host.pipe

    monkeypatch.setattr(real_execute, "_load_controlnet_pipe", load)
    extra = (
        {"sourceImage": _b64(Image.new("RGB", (16, 16)))} if mode == "img2img" else {}
    )
    real_execute.image_execute(_ctx(mode, controlNet=_control(), **extra))
    kwargs = host.pipe.kwargs
    assert seen == [(mode, "controlnet-sdxl-canny")]
    assert kwargs["controlnet_conditioning_scale"] == 0.7
    assert kwargs[key].size == (kwargs["width"], kwargs["height"])


@pytest.mark.parametrize("preprocessor", ["depth", "pose"])
def test_an_unavailable_preprocessor_refuses_before_any_load(
    host, monkeypatch: pytest.MonkeyPatch, preprocessor
):
    # v2.17.0 T075: the real depth / pose preprocessors refuse (no estimator
    # is admitted); the refusal comes before the base model or ControlNet load.
    loads: list[tuple] = []
    monkeypatch.setattr(
        real_execute, "_load_controlnet_pipe", lambda *a: loads.append(a) or host.pipe
    )
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute.image_execute(_ctx("txt2img", controlNet=_control(preprocessor)))
    assert err.value.kind == "preprocessor-unavailable"
    assert preprocessor in str(err.value)
    assert loads == [] and host.loads == []
    assert host.pipe.kwargs is None


def test_an_undecodable_conditioning_image_refuses_before_any_load(
    host, monkeypatch: pytest.MonkeyPatch
):
    loads: list[tuple] = []
    monkeypatch.setattr(
        real_execute, "_load_controlnet_pipe", lambda *a: loads.append(a) or host.pipe
    )
    control = {
        **_control("canny"),
        "conditionImage": base64.b64encode(b"nope").decode(),
    }
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute.image_execute(_ctx("txt2img", controlNet=control))
    assert err.value.kind == "condition-image-invalid"
    assert loads == []


def test_canny_conditioning_reaches_the_pipeline_as_a_real_edge_map(
    host, monkeypatch: pytest.MonkeyPatch
):
    pytest.importorskip("cv2")
    _install_controlnet(
        host.root, "ControlNetModel", ("diffusion_pytorch_model.safetensors",)
    )
    monkeypatch.setattr(real_execute, "_load_controlnet_pipe", lambda *a: host.pipe)
    square = Image.new("RGB", (64, 64), "black")
    square.paste((255, 255, 255), (16, 16, 48, 48))
    control = {**_control("canny"), "conditionImage": _b64(square)}
    out = real_execute.image_execute(
        _ctx("txt2img", width=64, height=64, controlNet=control)
    )
    edges = host.pipe.kwargs["image"].convert("L")
    # The middle row crosses the square's outline at its two sides only.
    row = [x for x in range(64) if edges.getpixel((x, 32))]
    assert len(row) == 2 and 14 <= row[0] <= 17 and 46 <= row[1] <= 49
    recorded = out.extra["controlNet"]
    assert recorded["preprocessor"] == "canny"
    assert recorded["conditioningDigest"] == real_execute._image_digest(
        real_execute._png_bytes(host.pipe.kwargs["image"])
    )


class _FakeControlNet:
    calls: list[tuple] = []

    @classmethod
    def from_pretrained(cls, path, **kwargs):
        cls.calls.append((path, kwargs))
        return cls()


class _FakePipeline:
    @classmethod
    def from_pipe(cls, pipe, controlnet, **kwargs):
        return types.SimpleNamespace(pipe=pipe, controlnet=controlnet, kwargs=kwargs)


def _install_controlnet(root: Path, class_name: str, files: tuple[str, ...]) -> None:
    weights = root / "weights" / "controlnet-sdxl-canny"
    weights.mkdir(parents=True)
    (weights / "config.json").write_text(
        '{"_class_name": "%s"}' % class_name, encoding="utf-8"
    )
    for name in files:
        (weights / name).write_bytes(b"w")


@pytest.mark.parametrize(
    ("model", "class_name"),
    [("sana-1.6b-2k", "ControlNetModel"), (SDXL, "SanaControlNetModel")],
)
def test_a_controlnet_for_another_base_is_refused_before_loading(
    host, monkeypatch: pytest.MonkeyPatch, model, class_name
):
    _install_controlnet(
        host.root, class_name, ("diffusion_pytorch_model.fp16.safetensors",)
    )
    _FakeControlNet.calls = []
    monkeypatch.setattr(
        real_execute, "_import_diffusers_class", lambda *a: _FakeControlNet
    )
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute._load_controlnet_pipe(
            host.root / "weights" / model, model, "txt2img", "controlnet-sdxl-canny"
        )
    assert err.value.kind == "controlnet-incompatible"
    assert _FakeControlNet.calls == []


@pytest.mark.parametrize(
    ("files", "variant"),
    [
        (("diffusion_pytorch_model.fp16.safetensors",), "fp16"),
        (("diffusion_pytorch_model.safetensors",), None),
    ],
)
def test_an_fp16_only_controlnet_loads_with_the_fp16_variant(
    host, monkeypatch: pytest.MonkeyPatch, files, variant
):
    _install_controlnet(host.root, "ControlNetModel", files)
    _FakeControlNet.calls = []
    monkeypatch.setattr(
        real_execute,
        "_import_diffusers_class",
        lambda surface, name: (
            _FakeControlNet if name == "ControlNetModel" else _FakePipeline
        ),
    )
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "fp16-dtype")
    loaded = real_execute._load_controlnet_pipe(
        host.root / "weights" / SDXL, SDXL, "txt2img", "controlnet-sdxl-canny"
    )
    ((_path, kwargs),) = _FakeControlNet.calls
    assert kwargs["variant"] == variant and kwargs["local_files_only"] is True
    assert isinstance(loaded.controlnet, _FakeControlNet)
    # from_pipe would otherwise cast every component to float32.
    assert loaded.kwargs == {"torch_dtype": "fp16-dtype"}


class _SteppingPipe(_Pipe):
    """Runs the diffusers step callback like a real sampling loop."""

    def __init__(self, cancel_after: int, job_id: str):
        super().__init__()
        self.cancel_after = cancel_after
        self.job_id = job_id
        self.steps_run = 0

    def __call__(self, callback_on_step_end=None, **kwargs):
        for step in range(kwargs["num_inference_steps"]):
            self.steps_run += 1
            if step + 1 == self.cancel_after:
                base.request_cancel(self.job_id)
            callback_on_step_end(self, step, 0, {})
        return super().__call__(**kwargs)


def test_cancel_stops_sampling_at_the_next_step(host, monkeypatch: pytest.MonkeyPatch):
    stepping = _SteppingPipe(cancel_after=3, job_id="job-cancel")
    monkeypatch.setattr(real_execute, "_load_text_pipe", lambda *a, **k: stepping)
    runner = base.PipelineRunner(mode="txt2img", execute=real_execute.image_execute)
    monkeypatch.setattr(
        base.device,
        "choose_offload",
        lambda *a, **k: types.SimpleNamespace(strategy="none", reason="fits"),
    )
    out = runner.run(
        {
            "jobId": "job-cancel",
            "request": {
                "modelId": SDXL,
                "prompt": "a red door",
                "width": 64,
                "height": 64,
                "steps": 30,
                "cfgScale": 5.0,
                "sampler": "euler_a",
                "seed": 1,
            },
        }
    )
    assert out == {
        "ok": False,
        "error": "cancelled",
        "kind": "cancelled",  # v2.17.0 T076: typed kind on the envelope
        "message": "job job-cancel was cancelled",
    }
    assert stepping.steps_run == 3  # stopped at the step after the cancel
    base.raise_if_cancelled("job-cancel")  # the flag was cleared with the job


def test_cancel_during_load_never_samples(host, monkeypatch: pytest.MonkeyPatch):
    def load(*args, **kwargs):
        base.request_cancel("job-txt2img")
        return host.pipe

    monkeypatch.setattr(real_execute, "_load_text_pipe", load)
    with pytest.raises(base.JobCancelled):
        real_execute.image_execute(_ctx("txt2img"))
    assert host.pipe.kwargs is None
    base.clear_cancel("job-txt2img")


def test_job_cancel_is_answered_on_the_reader_thread():
    from runtimes.diffusion import main

    assert "job.cancel" in main.CONTROL_METHODS
    handlers = main.build_handlers()
    assert handlers["job.cancel"]({"jobId": "job-x"}) == {"ok": True, "jobId": "job-x"}
    with pytest.raises(base.JobCancelled):
        base.raise_if_cancelled("job-x")
    base.clear_cancel("job-x")
    assert handlers["job.cancel"]({}) == {"ok": False, "error": "invalid-job-id"}


def test_int4_names_what_it_is_missing_before_loading(host, tmp_path: Path):
    int4 = tmp_path / "weights" / "sana-1.6b-int4"
    int4.mkdir(parents=True)
    (int4 / "svdq-int4_r32-sana1.6b.safetensors").write_bytes(b"q")
    with pytest.raises(base.RuntimeNotReady) as err:
        real_execute.image_execute(_ctx("txt2img", model="sana-1.6b-int4"))
    assert err.value.kind == "int4-runtime-missing"
    assert "nunchaku" in str(err.value)
    assert host.loads == []


def test_runner_sweeps_vram_after_a_failed_job_releases_its_traceback(
    monkeypatch: pytest.MonkeyPatch,
):
    import gc
    import weakref

    class Weights:
        pass

    held: list = []
    alive_at_sweep: list[bool] = []

    def execute(ctx):
        weights = Weights()
        held.append(weakref.ref(weights))
        raise base.JobCancelled(
            ctx.job_id
        )  # the frame (and weights) ride the traceback

    def sweep():
        gc.collect()
        alive_at_sweep.append(held[0]() is not None)

    monkeypatch.setattr(base.vram_lifecycle, "release_vram", sweep)
    monkeypatch.setattr(
        base.device,
        "choose_offload",
        lambda *a, **k: types.SimpleNamespace(strategy="none", reason="fits"),
    )
    runner = base.PipelineRunner(mode="txt2img", execute=execute)
    out = runner.run(
        {
            "jobId": "job-oom",
            "request": {
                "modelId": SDXL,
                "prompt": "x",
                "width": 64,
                "height": 64,
                "steps": 1,
                "cfgScale": 1.0,
                "sampler": "euler_a",
                "seed": 1,
            },
        }
    )
    assert out["error"] == "cancelled"
    assert alive_at_sweep == [False]


def test_a_zero_weight_lora_is_not_loaded(host, monkeypatch: pytest.MonkeyPatch):
    import importlib.util

    monkeypatch.setattr(
        importlib.util, "find_spec", lambda name: None
    )  # would fail if loaded
    out = real_execute.image_execute(
        _ctx("txt2img", loras=[{"id": "lora:absent", "weight": 0}])
    )
    assert host.pipe.loaded == [] and host.pipe.adapters is None
    assert out.extra["loras"] == []
