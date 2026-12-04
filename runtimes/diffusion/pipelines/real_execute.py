"""On-host diffusion executors (v2.2.5 Phase 2).

CI and hosts without CUDA keep using the stub / fail-closed wrappers in
`base.select_executor`. This module is the real generate path: load
installer-provisioned weights from `~/.nexus/models/weights/<id>/` with
`local_files_only=True` (never a silent Hugging Face download) and run
diffusers. Missing GPU, missing weights, or a failed import become
`RuntimeNotReady` so the Node sidecar can fail before `complete`.

v2.2.9 T009: the not-ready reasons are typed, probed in a documented
order (torch/CUDA in THIS Python environment first, then weights for the
requested model id). Note that Ollama can drive the NVIDIA GPU through
its own runtime, so the app telemetry footer showing VRAM never proves
this diffusion venv has a CUDA torch build.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import traceback
import uuid
from pathlib import Path

from .. import vram_lifecycle
from . import base, load_progress
from .base import (
    ExecutionContext,
    PipelineOutput,
    RuntimeNotReady,
    models_root,
    resolve_weights_dir,
)
from .video_base import VideoExecutionContext, VideoPipelineOutput

__all__ = [
    "models_root",
    "resolve_weights_dir",
    "image_execute",
    "video_execute",
    "sana_video_execute",
    "is_sana_video_model",
    "gpu_ready",
    "allow_cpu",
]


def allow_cpu() -> bool:
    flag = os.environ.get("NEXUS_DIFFUSION_ALLOW_CPU", "").strip().lower()
    return flag in {"1", "true", "yes"}


def gpu_ready() -> bool:
    try:
        import torch  # type: ignore[import-not-found]

        return bool(getattr(torch, "cuda", None) and torch.cuda.is_available())
    except Exception:
        return False


def _require_accelerator() -> None:
    if gpu_ready() or allow_cpu():
        return
    raise base.accelerator_not_ready("image")


def decode_source_image(raw: str):
    """Decode a data URL, raw base64 PNG, or an existing filesystem path."""
    from PIL import Image  # type: ignore[import-not-found]

    payload = raw.strip()
    path = Path(payload)
    if len(payload) < 4096 and path.is_file():
        return Image.open(path).convert("RGB")
    if payload.startswith("data:") and "," in payload:
        payload = payload.split(",", 1)[1]
    data = base64.b64decode(payload)
    return Image.open(io.BytesIO(data)).convert("RGB")


def _decode_pil(raw: str):
    return decode_source_image(raw)


def _png_bytes(image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def _image_digest(raw: bytes) -> str:
    """Short content digest used to prove a restyle actually changed pixels.

    v2.4.4 Phase 3: two field cycles shipped a "restyle" that returned the
    previous PNG. A digest on the decoded source and on the produced PNG makes
    "the output is a clone of the input" an observable fact in `extra` and an
    assertable one in tests, instead of something only a human eye catches.
    """
    return hashlib.sha256(raw).hexdigest()[:16]


def _torch_dtype():
    import torch  # type: ignore[import-not-found]

    if gpu_ready() and hasattr(torch, "bfloat16"):
        return torch.bfloat16
    return torch.float32


def enable_decode_memory_savers(pipe) -> list[str]:
    """Decode the latent in tiles instead of all at once.

    v2.4.11 operator report: a 2048x2048 image ran for over ten minutes at
    100% GPU and never produced a picture. Sampling had finished; the VAE
    decode had not. Decoding a 2K latent in one piece needs several gigabytes
    of activations on top of the resident UNet, so on a 16 GB laptop card it
    spills into shared system memory and crawls -- the GPU looks pinned
    because it is, thrashing over PCIe.

    Tiling and slicing are the standard remedy: the decode runs in pieces that
    fit, with no visible difference in the output. They cost nothing on small
    images, so they are on for every run rather than gated on a size guess.

    Returns the names of what it managed to enable, for the log.
    """
    enabled: list[str] = []
    for name in ("enable_vae_tiling", "enable_vae_slicing", "enable_attention_slicing"):
        fn = getattr(pipe, name, None)
        if not callable(fn):
            continue
        try:
            fn()
            enabled.append(name)
        except Exception:  # noqa: BLE001 - a memory saver is never worth a failed run
            continue
    return enabled


def _move_pipe(pipe, offload_strategy: str) -> None:
    import torch  # type: ignore[import-not-found]

    enable_decode_memory_savers(pipe)
    if not gpu_ready():
        pipe.to("cpu")
        return
    if offload_strategy == "sequential_cpu_offload":
        # v2.17.0 T114 (DF-323): streaming the weights layer by layer is what
        # lets a model run under a VRAM cap below its size; whole-model offload
        # still puts the entire UNet on the GPU (11.4 GB under a 3 GB cap).
        sequential = getattr(pipe, "enable_sequential_cpu_offload", None)
        if callable(sequential):
            sequential()
            return
    if offload_strategy in {"model_cpu_offload", "sequential_cpu_offload"}:
        enable = getattr(pipe, "enable_model_cpu_offload", None)
        if callable(enable):
            enable()
            return
    pipe.to("cuda" if torch.cuda.is_available() else "cpu")


def _clip_frames_for_export(result) -> list:
    """Convert a Diffusers video output into a list of frames.

    WanPipeline returns a numpy batch of shape (1, frames, height, width, channels).
    Boolean tests on that array raise ValueError, so callers must use length.
    """
    raw = getattr(result, "frames", None)
    if raw is None:
        return []
    try:
        if len(raw) == 0:
            return []
        clip = raw[0]
        return [clip[index] for index in range(len(clip))]
    except TypeError:
        return []


def _align_spatial(value: int, multiple: int = 16) -> int:
    """Round spatial size down to a model-legal multiple, never below the multiple.

    Wan / Diffusers reject sizes that are not divisible by 16. The product
    contract still advertises 854x480, so the executor aligns at the GPU
    boundary instead of failing the advertised 480p preset.
    """
    aligned = (int(value) // multiple) * multiple
    return max(multiple, aligned)


#: Precision variants diffusers understands, in the order we prefer them.
#: `fp16` first because that is what the SDXL family ships; `bf16` is how the
#: SANA repos publish their weights (v2.4.11).
_WEIGHT_VARIANTS: tuple[str, ...] = ("fp16", "bf16")


def _detect_variant(weights: Path) -> str | None:
    """The precision variant these files are published under, if any.

    Diffusers names a variant file `<stem>.<variant>.safetensors`, and a
    SHARDED one `<stem>.<variant>-00001-of-0000N.safetensors` -- which is how
    SANA ships its text encoder. Matching only the first spelling is why a
    complete SANA directory still failed to load.
    """
    for variant in _WEIGHT_VARIANTS:
        for pattern in (f"*.{variant}.safetensors", f"*.{variant}-*.safetensors"):
            if next(weights.rglob(pattern), None) is not None:
                return variant
    return None


def negative_prompt_kwargs(model_id: str, negative: str | None) -> dict[str, object]:
    """How this family wants to be told about a negative prompt.

    Three contracts, learned the hard way (v2.4.11), each of which failed only
    AFTER the model had finished loading:

    * SANA types `negative_prompt` as `str` and runs it through a caption
      cleaner, so a `None` reaches `.lower()` -- `AttributeError: 'NoneType'
      object has no attribute 'lower'`.
    * SANA Sprint is guidance-distilled and has no such parameter at all;
      passing one is a `TypeError: unexpected keyword argument`.
    * SDXL treats `None` as "no negative conditioning", which is not the same
      as an empty string, so it keeps `None`.
    """
    lowered = model_id.lower()
    if "sprint" in lowered:
        return {}
    if lowered.startswith("sana"):
        return {"negative_prompt": negative or ""}
    return {"negative_prompt": negative or None}


def _pipeline_load_kwargs(weights: Path) -> dict[str, object]:
    kwargs: dict[str, object] = {
        "torch_dtype": _torch_dtype(),
        "local_files_only": True,
    }
    variant = _detect_variant(weights)
    if variant is not None:
        kwargs["variant"] = variant
    return kwargs


def _installed_diffusers_version() -> str:
    """Best-effort version string for the missing-class sentence."""
    try:
        import diffusers  # type: ignore[import-not-found]

        return str(getattr(diffusers, "__version__", "unknown"))
    except Exception:  # noqa: BLE001 - the sentence must never itself raise
        return "not installed"


def _import_diffusers_class(surface: str, name: str):
    """Import one Diffusers pipeline class or fail closed with a sentence.

    v2.4.4 Phase 4.2: the packaged venv pinned a Diffusers release that has no
    `SanaVideoPipeline`, and the raw `ImportError: cannot import name ...` was
    what reached the chat bubble. A missing class is a runtime that was never
    provisioned for this model, so it is reported as `diffusers-missing` with
    a sentence naming both the class and the version actually installed -- the
    two facts needed to tell a bad pin from a bad model directory.
    """
    try:
        module = __import__("diffusers", fromlist=[name])
        return getattr(module, name)
    except Exception as exc:  # noqa: BLE001 - typed not-ready, not a traceback
        raise RuntimeNotReady(
            f"{surface} runtime is not ready: diffusers-missing: the installed "
            f"diffusers ({_installed_diffusers_version()}) does not provide "
            f"{name}. Reinstall the media runtime from Settings.",
            kind="diffusers-missing",
        ) from exc


def _load_text_pipe(weights: Path, model_id: str):
    kwargs = _pipeline_load_kwargs(weights)
    if (weights / "model_index.json").is_file():
        if model_id.lower().startswith("sana"):
            # v2.4.11: Sprint is a distilled SANA with its own scheduler and
            # its own pipeline class; loading it as a plain SanaPipeline pairs
            # distilled weights with the wrong sampler.
            class_name = (
                "SanaSprintPipeline"
                if "sprint" in model_id.lower()
                else "SanaPipeline"
            )
            sana = _import_diffusers_class("image", class_name)
            return sana.from_pretrained(str(weights), **kwargs)
        family = _sdxl_family(weights, model_id)
        return _import_diffusers_class("image", family["text"]).from_pretrained(
            str(weights), **kwargs
        )
    checkpoints = sorted(weights.glob("*.safetensors"))
    if len(checkpoints) == 1 and not model_id.lower().startswith("sana"):
        from diffusers import (
            StableDiffusionXLPipeline,  # type: ignore[import-not-found]
        )

        return StableDiffusionXLPipeline.from_single_file(
            str(checkpoints[0]),
            **{key: value for key, value in kwargs.items() if key != "variant"},
        )
    raise RuntimeNotReady(
        f"image runtime is not ready: model-layout-invalid: {model_id} does not "
        "contain a complete pipeline or one supported SDXL checkpoint",
        kind="model-layout-invalid",
    )


#: v2.17.0 T070: explicit SDXL classes per mode. The AutoPipeline helpers
#: import every pipeline Diffusers knows; under the pinned diffusers 0.38.0
#: with transformers 4.53.2 that import fails (a Qwen3-VL pipeline needs a
#: newer transformers), which took down every SDXL generation. The admitted
#: non-SANA image models are SDXL, named by their model_index.json.
_SDXL_CLASSES = {
    "text": "StableDiffusionXLPipeline",
    "image": "StableDiffusionXLImg2ImgPipeline",
    "inpaint": "StableDiffusionXLInpaintPipeline",
}


def _sdxl_family(weights: Path, model_id: str) -> dict[str, str]:
    """The SDXL class names for a diffusers-layout model, or a typed refusal."""
    try:
        declared = json.loads((weights / "model_index.json").read_text("utf-8")).get(
            "_class_name"
        )
    except (OSError, ValueError) as exc:
        raise RuntimeNotReady(
            f"image runtime is not ready: model-layout-invalid: {model_id} has an "
            "unreadable model_index.json",
            kind="model-layout-invalid",
        ) from exc
    if declared not in set(_SDXL_CLASSES.values()):
        raise RuntimeNotReady(
            f"image runtime is not ready: model-layout-invalid: {model_id} declares "
            f"{declared!r}; this runtime loads SDXL pipelines only",
            kind="model-layout-invalid",
        )
    return _SDXL_CLASSES


def _load_image_pipe(weights: Path, model_id: str):
    text = _load_text_pipe(weights, model_id)
    if _is_sana(model_id):
        from diffusers import AutoPipelineForImage2Image  # type: ignore[import-not-found]

        return AutoPipelineForImage2Image.from_pipe(text)
    return _import_diffusers_class("image", _SDXL_CLASSES["image"]).from_pipe(text)


def _is_sana(model_id: str) -> bool:
    return model_id.lower().startswith("sana")


def _load_inpaint_pipe(weights: Path, model_id: str):
    text = _load_text_pipe(weights, model_id)
    if _is_sana(model_id):
        from diffusers import AutoPipelineForInpainting  # type: ignore[import-not-found]

        return AutoPipelineForInpainting.from_pipe(text)
    return _import_diffusers_class("image", _SDXL_CLASSES["inpaint"]).from_pipe(text)


#: v2.17.0 T069: the SDXL ControlNet pipeline for each image mode. Outpaint is
#: an inpaint over the widened canvas, so it shares the inpaint class.
_SDXL_CONTROLNET_PIPELINES: dict[str, str] = {
    "txt2img": "StableDiffusionXLControlNetPipeline",
    "img2img": "StableDiffusionXLControlNetImg2ImgPipeline",
    "inpaint": "StableDiffusionXLControlNetInpaintPipeline",
    "outpaint": "StableDiffusionXLControlNetInpaintPipeline",
}


def _controlnet_weights(model_id: str, control_model_id: str) -> Path:
    """The installed ControlNet directory that fits `model_id`, or a refusal.

    v2.17.0 T075: checked before the load phase as well as inside it, so a
    missing or incompatible ControlNet refuses without importing diffusers.
    """
    control_weights = resolve_weights_dir(control_model_id)
    if control_weights is None:
        raise RuntimeNotReady(
            "image runtime is not ready: controlnet-missing: ControlNet "
            f"{control_model_id} is not installed at "
            f"{base.expected_weights_dir(control_model_id)}",
            kind="controlnet-missing",
        )
    expected = "SanaControlNetModel" if _is_sana(model_id) else "ControlNetModel"
    found = _controlnet_class_name(control_weights)
    if found != expected:
        # An SDXL ControlNet on a SANA base (or the reverse) fails inside
        # diffusers with a shape error after a full load.
        raise RuntimeNotReady(
            "image runtime is not ready: controlnet-incompatible: ControlNet "
            f"{control_model_id} ({found or 'unknown type'}) does not fit "
            f"{model_id}, which needs a {expected}",
            kind="controlnet-incompatible",
        )
    return control_weights


def _load_controlnet_pipe(
    weights: Path, model_id: str, mode: str, control_model_id: str
):
    """Load the base model with an installed ControlNet, or fail closed.

    The ControlNet is read from its own installer weights directory with
    `local_files_only=True`; a requested ControlNet that is not installed is a
    typed failure, never a silent run without the conditioning.
    """
    control_weights = _controlnet_weights(model_id, control_model_id)
    if _is_sana(model_id):
        if mode != "txt2img":
            raise RuntimeNotReady(
                f"image runtime is not ready: mode-unsupported: {model_id} takes "
                "a ControlNet only for text-to-image",
                kind="mode-unsupported",
            )
        model_class = _import_diffusers_class("image", "SanaControlNetModel")
        pipeline_class = _import_diffusers_class("image", "SanaControlNetPipeline")
    else:
        model_class = _import_diffusers_class("image", "ControlNetModel")
        pipeline_class = _import_diffusers_class(
            "image", _SDXL_CONTROLNET_PIPELINES[mode]
        )
    controlnet = model_class.from_pretrained(
        str(control_weights),
        torch_dtype=_torch_dtype(),
        local_files_only=True,
        variant=_controlnet_variant(control_weights),
    )
    # v2.17.0 T075: `DiffusionPipeline.from_pipe` defaults torch_dtype to
    # float32 and casts every component to it (diffusers 0.36.0
    # pipeline_utils.py), which doubled SDXL + ControlNet to 17.8 GiB and made
    # a 16 GB card spill into system memory at about 129 s per step.
    return pipeline_class.from_pipe(
        _load_text_pipe(weights, model_id),
        controlnet=controlnet,
        torch_dtype=_torch_dtype(),
    )


def _condition_image(control, size: tuple[int, int]):
    """The ControlNet conditioning image, preprocessed when one was asked for.

    v2.17.0 T075: a preprocessor returns a real PNG or raises a typed
    `PreprocessorError`; both that and an undecodable conditioning image are
    reported as a typed refusal, never fed to the ControlNet. Runs before any
    model loads, so a refusal costs no load time.
    """
    from PIL import Image  # type: ignore[import-not-found]

    from .. import preprocessors

    try:
        image = decode_source_image(control.condition_image)
    except Exception as exc:  # noqa: BLE001 - any decode failure is the same refusal
        raise RuntimeNotReady(
            "image runtime is not ready: condition-image-invalid: the "
            f"conditioning image could not be decoded ({type(exc).__name__})",
            kind="condition-image-invalid",
        ) from exc
    if control.preprocessor != "none":
        run = {
            "canny": preprocessors.canny_edges,
            "depth": preprocessors.depth_map,
            "pose": preprocessors.pose_keypoints,
        }[control.preprocessor]
        try:
            produced = run(_png_bytes(image))
        except preprocessors.PreprocessorError as exc:
            raise RuntimeNotReady(
                f"image runtime is not ready: {exc.kind}: {exc}", kind=exc.kind
            ) from exc
        image = Image.open(io.BytesIO(produced)).convert("RGB")
    return image.resize(size)


def _controlnet_class_name(control_weights: Path) -> str:
    """`_class_name` from an installed ControlNet's config.json, or ''."""
    try:
        config = json.loads((control_weights / "config.json").read_text("utf-8"))
    except (OSError, ValueError):
        return ""
    name = config.get("_class_name") if isinstance(config, dict) else None
    return name if isinstance(name, str) else ""


def _controlnet_variant(control_weights: Path) -> str | None:
    """`fp16` when only the fp16 safetensors file is installed (T075 layout)."""
    full = control_weights / "diffusion_pytorch_model.safetensors"
    half = control_weights / "diffusion_pytorch_model.fp16.safetensors"
    return "fp16" if half.is_file() and not full.is_file() else None


def _lora_file(lora_id: str) -> Path | None:
    """The installed LoRA file for `lora_id` under `<models_root>/loras/`."""
    name = lora_id.split(":", 1)[1] if lora_id.startswith("lora:") else lora_id
    root = models_root() / "loras"
    safe = base._SAFE_DIR.sub("-", name)
    for stem in dict.fromkeys((name, safe)):
        candidate = root / f"{stem}.safetensors"
        if candidate.is_file():
            return candidate
        folder = root / stem
        if folder.is_dir():
            files = sorted(folder.glob("*.safetensors"))
            if len(files) == 1:
                return files[0]
    return None


def _apply_loras(pipe, loras, model_id: str) -> list[dict[str, object]]:
    """Load each requested LoRA from local disk and set its weight.

    A LoRA the user picked is either applied or the job fails with a typed
    reason; it is never dropped silently, which is what the runtime did before
    v2.17.0 T069 (the field was parsed and then ignored).
    """
    # A weight-0 LoRA is off. It is not loaded at all: wrapping the layers
    # with PEFT changed the picture even at scaling 0.0 (live T069 run, mean
    # pixel difference 5.7 against no LoRA at the same seed).
    loras = [ref for ref in loras if ref.weight != 0]
    if not loras:
        return []
    if _is_sana(model_id):
        raise RuntimeNotReady(
            f"image runtime is not ready: lora-unsupported: {model_id} does not "
            "take LoRAs",
            kind="lora-unsupported",
        )
    import importlib.util

    if importlib.util.find_spec("peft") is None:
        raise RuntimeNotReady(
            "image runtime is not ready: lora-backend-missing: this media "
            "runtime has no peft, which LoRAs need. Reinstall the media "
            "runtime from Settings.",
            kind="lora-backend-missing",
        )
    applied: list[dict[str, object]] = []
    names: list[str] = []
    for index, ref in enumerate(loras):
        path = _lora_file(ref.id)
        if path is None:
            raise RuntimeNotReady(
                f"image runtime is not ready: lora-missing: LoRA {ref.id} is not "
                f"installed under {models_root() / 'loras'}",
                kind="lora-missing",
            )
        adapter = f"nexus_lora_{index}"
        pipe.load_lora_weights(
            str(path.parent),
            weight_name=path.name,
            adapter_name=adapter,
            local_files_only=True,
        )
        names.append(adapter)
        applied.append(
            {
                "id": ref.id,
                "weight": ref.weight,
                "digest": _image_digest(path.read_bytes()),
            }
        )
    pipe.set_adapters(names, adapter_weights=[ref.weight for ref in loras])
    return applied


def _decode_mask(raw: str, size: tuple[int, int]):
    """The repaint mask as an L image of `size`: 255 repaints, 0 keeps.

    The painted mask is a transparent canvas with a translucent brush, so the
    painted area is wherever alpha is above zero. A SAM2 candidate is an opaque
    grayscale mask, read by luminance.
    """
    from PIL import Image  # type: ignore[import-not-found]

    payload = raw.strip()
    if payload.startswith("data:") and "," in payload:
        payload = payload.split(",", 1)[1]
    image = Image.open(io.BytesIO(base64.b64decode(payload)))
    has_alpha = image.mode in {"RGBA", "LA"} or "transparency" in image.info
    alpha = image.convert("RGBA").getchannel("A") if has_alpha else None
    if alpha is not None and alpha.getextrema()[0] < 255:
        mask = alpha.point(lambda value: 255 if value > 0 else 0)
    else:
        mask = image.convert("L").point(lambda value: 255 if value > 127 else 0)
    mask = mask.resize(size, Image.NEAREST)
    if mask.getextrema()[1] == 0:
        raise RuntimeNotReady(
            "image runtime is not ready: mask-empty: the mask marks nothing to repaint",
            kind="mask-empty",
        )
    return mask


def _outpaint_canvas(source, direction: str, pixels: int):
    """Widen `source` by `pixels` toward `direction` and mask the new strip.

    The new strip is seeded by stretching the source edge so the inpaint starts
    from matching colors, and the mask reaches a short band back into the
    source so the seam is regenerated instead of left as a hard edge.
    """
    from PIL import Image  # type: ignore[import-not-found]

    width, height = source.size
    pad = max(8, (int(pixels) + 7) // 8 * 8)
    band = min(32, max(8, pad // 4))
    horizontal = direction in {"left", "right"}
    size = (width + pad, height) if horizontal else (width, height + pad)
    canvas = Image.new("RGB", size)
    mask = Image.new("L", size, 0)
    if direction == "left":
        edge = source.crop((0, 0, 1, height)).resize((pad, height))
        canvas.paste(edge, (0, 0))
        canvas.paste(source, (pad, 0))
        mask.paste(255, (0, 0, pad + band, height))
    elif direction == "right":
        edge = source.crop((width - 1, 0, width, height)).resize((pad, height))
        canvas.paste(source, (0, 0))
        canvas.paste(edge, (width, 0))
        mask.paste(255, (width - band, 0, width + pad, height))
    elif direction == "top":
        edge = source.crop((0, 0, width, 1)).resize((width, pad))
        canvas.paste(edge, (0, 0))
        canvas.paste(source, (0, pad))
        mask.paste(255, (0, 0, width, pad + band))
    else:
        edge = source.crop((0, height - 1, width, height)).resize((width, pad))
        canvas.paste(source, (0, 0))
        canvas.paste(edge, (0, height))
        mask.paste(255, (0, height - band, width, height + pad))
    return canvas, mask


def _load_mode_pipe(weights: Path, model_id: str, mode: str, control):
    if control is not None:
        return _load_controlnet_pipe(weights, model_id, mode, control.model_id)
    if mode == "img2img":
        return _load_image_pipe(weights, model_id)
    if mode in {"inpaint", "outpaint"}:
        return _load_inpaint_pipe(weights, model_id)
    return _load_text_pipe(weights, model_id)


def _keep_unmasked(generated, init, mask):
    """Put the original pixels back outside the (softened) repaint mask.

    The VAE round trip shifts every pixel a little, so without this an inpaint
    also repaints the parts of the picture the user did not mark.
    """
    from PIL import Image, ImageFilter  # type: ignore[import-not-found]

    soft = mask.filter(ImageFilter.GaussianBlur(4))
    return Image.composite(generated.resize(init.size), init, soft)


#: Applied only when the caller sends no strength at all. Kept as a named
#: constant so `strength=0` stays distinguishable from "unset" (v2.4.4 P3.2).
DEFAULT_IMG2IMG_STRENGTH = 0.75


def _seeded_generator(seed: int) -> dict:
    """Pipeline kwargs carrying a seeded generator, or `{}` when torch is absent.

    v2.4.4 Phase 3.2: `image_execute` never forwarded the seed, so an image
    edit was unreproducible and a bad restyle could not be re-run and compared.
    Returned as kwargs rather than a value so a torch-less environment (the
    stub executor, and the unit tests) still runs the same code path instead
    of failing on an import it does not need.
    """
    try:
        import torch  # type: ignore[import-not-found]
    except Exception:  # noqa: BLE001 - seeding is best-effort, never fatal
        return {}
    device = "cuda" if gpu_ready() else "cpu"
    return {"generator": torch.Generator(device=device).manual_seed(seed)}


def image_execute(ctx: ExecutionContext) -> PipelineOutput:
    """Run a real txt2img / img2img (and friends) or raise RuntimeNotReady."""
    _require_accelerator()
    model_id = ctx.params.model_id
    weights = resolve_weights_dir(model_id)
    if weights is None:
        raise RuntimeNotReady(
            base.weights_missing_message("image", model_id), kind="weights-missing"
        )
    if ctx.mode == "img2img" and model_id.lower().endswith("-int4"):
        raise RuntimeNotReady("img2img is not supported for INT4 SANA weights")
    if (
        model_id.lower().endswith("-int4")
        and not (weights / "model_index.json").is_file()
    ):
        # v2.17.0 T069: the INT4 download is the quantized transformer alone.
        # It needs the nunchaku kernels plus a SANA text encoder and DC-AE
        # VAE, which this install does not provide; say that instead of the
        # generic "layout invalid" the SDXL fallback used to report.
        raise RuntimeNotReady(
            f"image runtime is not ready: int4-runtime-missing: {model_id} needs "
            "the nunchaku INT4 runtime and a SANA text encoder and VAE, which "
            "this install does not include. Pick SANA 1.6B 2K or SANA Sprint.",
            kind="int4-runtime-missing",
        )
    if ctx.mode in {"inpaint", "outpaint"} and _is_sana(model_id):
        # Diffusers ships no SANA inpaint pipeline. Say so before loading
        # anything instead of running an SDXL-only class on SANA weights.
        raise RuntimeNotReady(
            f"image runtime is not ready: mode-unsupported: {model_id} has no "
            f"{ctx.mode} pipeline. Pick an SDXL model such as RealVisXL or "
            "Juggernaut XL.",
            kind="mode-unsupported",
        )
    source_digest: str | None = None
    strength: float | None = None
    # Bound before the `try` so the `finally` can always drop them, including
    # on the paths that raise before a pipeline is ever loaded.
    pipe = None
    result = None
    try:
        seeded = _seeded_generator(ctx.params.seed)
        width, height = ctx.params.width, ctx.params.height
        mode_kwargs: dict[str, object] = {}
        repaint = None
        if ctx.mode in {"img2img", "inpaint", "outpaint"}:
            if not ctx.params.source_image:
                raise RuntimeNotReady(f"{ctx.mode} requires source image bytes")
            source = _decode_pil(ctx.params.source_image)
            source_digest = _image_digest(_png_bytes(source))
            if ctx.mode == "img2img":
                # v2.4.4 Phase 3.2: an explicit None check, not `or`. A caller that
                # deliberately sends strength 0 used to be silently rewritten to
                # 0.75, so the number the UI chose never reached the pipeline.
                strength = (
                    DEFAULT_IMG2IMG_STRENGTH
                    if ctx.params.strength is None
                    else ctx.params.strength
                )
                mode_kwargs = {"image": source, "strength": strength}
            else:
                if ctx.mode == "inpaint":
                    init = source
                    mask = _decode_mask(ctx.params.mask or "", source.size)
                    strength = 0.85 if ctx.params.strength is None else ctx.params.strength
                else:
                    init, mask = _outpaint_canvas(
                        source, ctx.params.direction or "right", ctx.params.pixels or 128
                    )
                    strength = 1.0
                # The pipeline runs at the source (or widened canvas) size, not
                # the form's txt2img size, so the edit lines up with the original.
                width = _align_spatial(init.width, 8)
                height = _align_spatial(init.height, 8)
                mode_kwargs = {"image": init, "mask_image": mask, "strength": strength}
                repaint = (init, mask)
        control = ctx.params.control_net
        condition = None
        if control is not None:
            # v2.17.0 T075: preprocess and resolve the ControlNet before
            # loading, so an unavailable preprocessor, a bad conditioning
            # image, or a missing or incompatible ControlNet refuses first.
            condition = _condition_image(control, (width, height))
            _controlnet_weights(model_id, control.model_id)
        base.emit_stage(ctx.job_id, "loading")
        with load_progress.track_model_load(ctx.job_id, weights):
            pipe = _load_mode_pipe(weights, model_id, ctx.mode, control)
            loras_applied = _apply_loras(pipe, ctx.params.loras, model_id)
        _move_pipe(pipe, ctx.offload_strategy)
        # A cancel that arrived while the weights loaded stops here, before
        # any sampling step runs.
        base.raise_if_cancelled(ctx.job_id)
        base.emit_stage(ctx.job_id, "generating")
        if control is not None:
            # SDXL text-to-image takes the conditioning as `image`; every
            # other ControlNet pipeline keeps `image` for the source.
            key = (
                "image"
                if ctx.mode == "txt2img" and not _is_sana(model_id)
                else "control_image"
            )
            mode_kwargs[key] = condition
            mode_kwargs["controlnet_conditioning_scale"] = control.weight
        result = pipe(
            prompt=ctx.params.prompt,
            **negative_prompt_kwargs(model_id, ctx.params.negative_prompt),
            **mode_kwargs,
            num_inference_steps=ctx.params.steps,
            guidance_scale=ctx.params.cfg_scale,
            width=width,
            height=height,
            **seeded,
            **base.step_callback_kwargs(pipe, ctx.job_id, ctx.params.steps),
        )
        image = result.images[0]
        if repaint is not None:
            image = _keep_unmasked(image, *repaint)
        png = _png_bytes(image)
        output_digest = _image_digest(png)
        if source_digest is not None and output_digest == source_digest:
            # Fail closed rather than present the previous picture as a new
            # one. Screenshots 3 across two cycles were exactly this: a turn
            # that looked successful and had changed nothing.
            raise RuntimeNotReady(
                "image runtime is not ready: unchanged-output: the edit "
                "returned the source image unchanged",
                kind="unchanged-output",
            )
        return PipelineOutput(
            png_bytes=png,
            extra={
                "stubbed": False,
                "mode": ctx.mode,
                "jobId": ctx.job_id,
                "sourceDigest": source_digest,
                "outputDigest": output_digest,
                "strength": strength,
                "loras": loras_applied,
                "controlNet": (
                    None
                    if control is None
                    else {
                        "modelId": control.model_id,
                        "preprocessor": control.preprocessor,
                        "weight": control.weight,
                        "conditioningDigest": _image_digest(_png_bytes(condition)),
                    }
                ),
            },
        )
    except RuntimeNotReady:
        raise
    except Exception as exc:  # noqa: BLE001 - surface as typed not-ready
        traceback.print_exc()
        raise RuntimeNotReady(
            f"image runtime is not ready: {type(exc).__name__}: {exc}"
        ) from exc
    finally:
        # v2.4.8 follow-up: give the VRAM back so the chat model can come back
        # onto the GPU. Without this the torch caching allocator kept the SDXL
        # weights' worth of VRAM reserved between jobs.
        #
        # v2.4.9 correction: dropping the references here is what makes the
        # sweep effective, and the v2.4.8 version did not do it. The success
        # path returns from inside the `try`, so this frame is still alive
        # when `finally` runs and `pipe` -- which owns the weights -- is still
        # bound. `torch.cuda.empty_cache()` returns only the allocator blocks
        # no live tensor holds, so sweeping with `pipe` still bound freed the
        # transient activations and left the weights resident, which is the
        # opposite of what the comment above claimed. The video path never had
        # this bug: it runs the pipeline in a nested frame that has already
        # exited by the time `vram_scope` sweeps.
        # `del`, not `= None`: unbinding is what this line is for, and saying so
        # explicitly reads better than an assignment nothing consumes. Both names
        # are bound before the `try`, so this can never raise NameError.
        del pipe, result
        vram_lifecycle.release_vram()


_SANA_VIDEO_LAYOUT_FILES = (
    "model_index.json",
    "scheduler/scheduler_config.json",
    "text_encoder/config.json",
    "tokenizer/tokenizer_config.json",
    "transformer/config.json",
    "vae/config.json",
)


def is_sana_video_model(model_id: str) -> bool:
    """True for SANA-Video catalog ids (not image SANA)."""
    return model_id.lower().startswith("sana-video")


def _require_video_accelerator() -> None:
    if gpu_ready() or allow_cpu():
        return
    raise base.accelerator_not_ready("video")


def _missing_video_layout_file(weights: Path, model_id: str) -> Path | None:
    if is_sana_video_model(model_id):
        for relative in _SANA_VIDEO_LAYOUT_FILES:
            candidate = weights / relative
            if not candidate.is_file():
                return candidate
        return None
    index = weights / "model_index.json"
    if not index.is_file():
        return index
    return None


def _require_video_layout(weights: Path, model_id: str) -> None:
    missing = _missing_video_layout_file(weights, model_id)
    if missing is None:
        return
    raise RuntimeNotReady(
        f"video runtime is not ready: model-layout-invalid: {model_id} is "
        f"missing {missing.name} at {missing}",
        kind="model-layout-invalid",
    )


def _load_video_pipeline(kind: str, weights: Path):
    kwargs: dict[str, object] = {
        "torch_dtype": _torch_dtype(),
        "local_files_only": True,
    }
    if kind == "sana":
        sana_video = _import_diffusers_class("video", "SanaVideoPipeline")
        return sana_video.from_pretrained(str(weights), **kwargs)
    if kind == "sana-image":
        # v2.17.0 T079: the same SANA-Video weights (tokenizer, Gemma2 text
        # encoder, VAE, transformer, scheduler) conditioned on a first frame;
        # a continuation segment starts from the prior clip's real last frame.
        sana_image = _import_diffusers_class("video", "SanaImageToVideoPipeline")
        return sana_image.from_pretrained(str(weights), **kwargs)
    classes = {
        "wan-image": "WanImageToVideoPipeline",
        "ltx": "LTXPipeline",
        "ltx-image": "LTXImageToVideoPipeline",
        "svd": "StableVideoDiffusionPipeline",
        "cogvideo": "CogVideoXPipeline",
        "cogvideo-image": "CogVideoXImageToVideoPipeline",
    }
    if kind in classes:
        pipeline = _import_diffusers_class("video", classes[kind])
        return pipeline.from_pretrained(str(weights), **kwargs)
    from diffusers import WanPipeline  # type: ignore[import-not-found]

    return WanPipeline.from_pretrained(str(weights), **kwargs)


def _video_pipeline_class(kind: str):
    """The pipeline class for a two-phase (DF-318) kind."""
    if kind == "wan-image":
        return _import_diffusers_class("video", "WanImageToVideoPipeline")
    from diffusers import WanPipeline  # type: ignore[import-not-found]

    return WanPipeline


def video_execute(ctx: VideoExecutionContext) -> VideoPipelineOutput:
    """Run a real text/image-to-video job or raise RuntimeNotReady."""
    if is_sana_video_model(ctx.params.model_id):
        return sana_video_execute(ctx)
    model_id = ctx.params.model_id
    image_input = ctx.params.mode == "image2video"
    if model_id == "wan2.2-ti2v-5b":
        kind = "wan-image" if image_input else "wan"
    elif model_id == "wan2.1-t2v-1.3b" and not image_input:
        kind = "wan"
    elif model_id == "ltx-video":
        kind = "ltx-image" if image_input else "ltx"
    elif model_id in {"svd", "stable-video-diffusion"} and image_input:
        kind = "svd"
    elif model_id in {"cogvideox-2b", "cogvideox-5b"} and not image_input:
        kind = "cogvideo"
    elif model_id == "cogvideox-5b-i2v" and image_input:
        kind = "cogvideo-image"
    else:
        raise RuntimeNotReady(
            f"video runtime is not ready: mode-unsupported: {model_id} / {ctx.params.mode}",
            kind="mode-unsupported",
        )
    return _run_real_video(ctx, kind)


def sana_video_execute(ctx: VideoExecutionContext) -> VideoPipelineOutput:
    """Load a SANA-Video pipeline for sana-video* ids. Never uses WanPipeline."""
    return _run_real_video(
        ctx, "sana-image" if ctx.params.mode == "image2video" else "sana"
    )


#: Pipelines whose text encoder (umt5-xxl, about 11 GB in bf16, stored as
#: 22 GB of float32 shards for Wan 2.1) is needed once per job, and whose
#: transformer is loaded by the class named here.
_TWO_PHASE_TRANSFORMERS = {
    "wan": "WanTransformer3DModel",
    "wan-image": "WanTransformer3DModel",
}
#: GPU memory left free beside a resident transformer for activations and the VAE.
_GPU_HEADROOM_BYTES = 2 * 2**30


def _safetensors_bf16_bytes(folder: Path) -> int:
    """The bf16 size of the safetensors in `folder` (float32 shards count half)."""
    total = 0
    for shard in sorted(folder.glob("*.safetensors")):
        size = shard.stat().st_size
        try:
            with shard.open("rb") as handle:
                length = int.from_bytes(handle.read(8), "little")
                header = json.loads(handle.read(length))
            dtypes = {
                value.get("dtype")
                for key, value in header.items()
                if key != "__metadata__"
            }
            if dtypes == {"F32"}:
                size //= 2
        except (OSError, ValueError):
            # An unreadable header leaves the full shard size as the conservative estimate.
            pass
        total += size
    return total


def _uses_two_phase_load(kind: str, weights: Path) -> bool:
    return kind in _TWO_PHASE_TRANSFORMERS and any(
        (weights / "transformer").glob("*.safetensors")
    )


def _encode_prompt_alone(kind: str, weights: Path, params) -> dict[str, object]:
    """Phase 1: load only the tokenizer and text encoder, encode on the GPU, free them.

    v2.17.0 T114 (DF-318): on a 32 GB laptop (RTX 3080 Ti Laptop, 16 GB) with
    about 10 GB of free commit, loading the whole Wan pipeline into RAM for
    model CPU offload ended in 0xC0000005 at the first step (Wan 2.1, worker at
    31.4 GB private) or MemoryError while reading a transformer shard (Wan 2.2).
    The encoder is needed once per job, so it never shares RAM with the rest.
    """
    import gc

    import torch  # type: ignore[import-not-found]

    pipeline = _video_pipeline_class(kind)
    skip: dict[str, object] = {"transformer": None, "vae": None}
    if kind == "wan-image":
        skip["image_encoder"] = None
    encoder_pipe = pipeline.from_pretrained(
        str(weights), torch_dtype=_torch_dtype(), local_files_only=True, **skip
    )
    encoder_pipe.text_encoder.to("cuda")
    with torch.no_grad():
        positive, negative = encoder_pipe.encode_prompt(
            prompt=params.prompt,
            negative_prompt=params.negative_prompt or None,
            do_classifier_free_guidance=params.cfg_scale > 1.0,
            device="cuda",
        )
    del encoder_pipe
    gc.collect()
    torch.cuda.empty_cache()
    embeds: dict[str, object] = {"prompt_embeds": positive}
    if negative is not None:
        embeds["negative_prompt_embeds"] = negative
    return embeds


def _load_denoiser(kind: str, weights: Path):
    """Phase 2: the pipeline without its text encoder.

    The transformer loads straight onto the GPU, shard by shard, when its bf16
    size plus headroom fits the free GPU memory, so it never sits in RAM (Wan
    2.2 5B: 9.3 GB of bf16 from 18.6 GB of float32 shards; a 17-frame 480p clip
    peaked at 15.1 GB of 16 GB). Otherwise it loads to RAM for CPU offload.
    Returns the pipeline and whether its transformer is GPU-resident.
    """
    import diffusers  # type: ignore[import-not-found]
    import torch  # type: ignore[import-not-found]

    transformer_cls = getattr(diffusers, _TWO_PHASE_TRANSFORMERS[kind])
    free, _total = torch.cuda.mem_get_info()
    need = _safetensors_bf16_bytes(weights / "transformer")
    resident = 0 < need <= free - _GPU_HEADROOM_BYTES
    transformer = transformer_cls.from_pretrained(
        str(weights),
        subfolder="transformer",
        torch_dtype=_torch_dtype(),
        local_files_only=True,
        **({"device_map": "cuda"} if resident else {}),
    )
    pipe = _video_pipeline_class(kind).from_pretrained(
        str(weights),
        text_encoder=None,
        tokenizer=None,
        transformer=transformer,
        torch_dtype=_torch_dtype(),
        local_files_only=True,
    )
    return pipe, resident


def _place_resident_pipe(pipe) -> None:
    """Move the small remaining components beside a GPU-resident transformer."""
    enable_decode_memory_savers(pipe)
    for name in ("vae", "image_encoder"):
        component = getattr(pipe, name, None)
        if component is not None:
            component.to("cuda")


def _run_real_video(ctx: VideoExecutionContext, kind: str) -> VideoPipelineOutput:
    _require_video_accelerator()
    model_id = ctx.params.model_id
    weights = resolve_weights_dir(model_id)
    if weights is None:
        raise RuntimeNotReady(
            base.weights_missing_message("video", model_id), kind="weights-missing"
        )
    _require_video_layout(weights, model_id)
    if ctx.params.mode != "text2video" and kind not in {
        "wan-image",
        "ltx-image",
        "svd",
        "cogvideo-image",
        "sana-image",
    }:
        raise RuntimeNotReady(
            "video runtime is not ready: mode-unsupported: "
            f"{model_id} supports text2video only",
            kind="mode-unsupported",
        )
    temporary = Path(ctx.output_path).with_name(
        f".{Path(ctx.output_path).name}.{uuid.uuid4().hex}.partial.mp4"
    )
    try:
        import torch  # type: ignore[import-not-found]
        from diffusers.utils import export_to_video  # type: ignore[import-not-found]

        base.emit_stage(ctx.job_id, "loading")
        prompt_embeds: dict[str, object] | None = None
        resident = False
        with load_progress.track_model_load(ctx.job_id, weights):
            if gpu_ready() and _uses_two_phase_load(kind, weights):
                # DF-318: the text encoder and the transformer never share RAM.
                prompt_embeds = _encode_prompt_alone(kind, weights, ctx.params)
                base.raise_if_cancelled(ctx.job_id)
                pipe, resident = _load_denoiser(kind, weights)
            else:
                pipe = _load_video_pipeline(kind, weights)
        base.raise_if_cancelled(ctx.job_id)
        if resident:
            _place_resident_pipe(pipe)
        else:
            _move_pipe(pipe, ctx.offload_strategy)
        base.emit_stage(ctx.job_id, "generating")
        requested_frames = max(1, ctx.params.duration_seconds * ctx.params.fps)
        temporal = getattr(pipe, "vae_scale_factor_temporal", 4)
        num_frames = ((requested_frames - 1 + temporal - 1) // temporal) * temporal + 1
        # SANA-Video rejects sizes that are not multiples of 32 (its VAE
        # compresses 32x spatially), so 854x480 becomes 832x480 here.
        spatial = (
            32 if model_id == "wan2.2-ti2v-5b" or kind in {"sana", "sana-image"} else 16
        )
        width = _align_spatial(ctx.params.width, spatial)
        height = _align_spatial(ctx.params.height, spatial)
        limits = {
            "wan2.1-t2v-1.3b": (81, 5),
            "wan2.2-ti2v-5b": (121, 5),
            "sana-video-2b-720p": (97, 4),
        }
        limit = limits.get(model_id)
        if limit and (num_frames > limit[0] or ctx.params.duration_seconds > limit[1]):
            raise RuntimeNotReady(
                f"video runtime is not ready: clip-limit-exceeded: {model_id} permits "
                f"at most {limit[0]} generated frames / {limit[1]} seconds per segment",
                kind="clip-limit-exceeded",
            )
        generator_device = "cuda" if gpu_ready() else "cpu"
        kwargs = {
            "prompt": ctx.params.prompt,
            "negative_prompt": ctx.params.negative_prompt or None,
            "num_inference_steps": ctx.params.steps,
            "guidance_scale": ctx.params.cfg_scale,
            "width": width,
            "height": height,
            ("frames" if kind in {"sana", "sana-image"} else "num_frames"): num_frames,
            "generator": torch.Generator(device=generator_device).manual_seed(
                ctx.params.seed
            ),
            **base.step_callback_kwargs(pipe, ctx.job_id, ctx.params.steps),
        }
        if ctx.params.mode == "image2video":
            try:
                kwargs["image"] = decode_source_image(ctx.params.source_image).resize(
                    (width, height)
                )
            except Exception as exc:
                raise RuntimeNotReady(
                    "video runtime is not ready: source-image-invalid: cannot decode source image",
                    kind="source-image-invalid",
                ) from exc
        if kind in {"sana", "sana-image"}:
            # SANA normalizes negative captions as strings, including the
            # empty caption. None fails before the first denoising step.
            kwargs["negative_prompt"] = ctx.params.negative_prompt
            # The size is already aligned above. Resolution binning would
            # render at a bin size and resize back, and that resize misreads
            # the decoded layout of the LTX2-VAE weights (a shape error after
            # the full denoising run).
            kwargs["use_resolution_binning"] = False
        if kind == "svd":
            for key in ("prompt", "negative_prompt", "guidance_scale"):
                kwargs.pop(key, None)
            kwargs["fps"] = ctx.params.fps
        if prompt_embeds is not None:
            kwargs.pop("prompt", None)
            kwargs.pop("negative_prompt", None)
            kwargs.update(prompt_embeds)
        result = pipe(**kwargs)
        base.raise_if_cancelled(ctx.job_id)
        frames = _clip_frames_for_export(result)
        if len(frames) == 0:
            raise RuntimeNotReady(
                "video runtime is not ready: zero-frames: the model returned no frames",
                kind="zero-frames",
            )
        output = Path(ctx.output_path)
        output.parent.mkdir(parents=True, exist_ok=True)
        export_to_video(frames, str(temporary), fps=ctx.params.fps)
        if not temporary.is_file() or temporary.stat().st_size < 12:
            raise RuntimeNotReady(
                "video runtime is not ready: encode-failed: "
                "no finalized video was written",
                kind="encode-failed",
            )
        with temporary.open("rb") as handle:
            signature = handle.read(12)
        if signature[4:8] != b"ftyp":
            raise RuntimeNotReady(
                "video runtime is not ready: encode-failed: "
                "output is not an MP4 container",
                kind="encode-failed",
            )
        base.raise_if_cancelled(ctx.job_id)
        os.replace(temporary, output)
        return VideoPipelineOutput(
            mp4_path=ctx.output_path,
            frame_previews=[],
            extra={
                "stubbed": False,
                "method": ctx.params.mode,
                "jobId": ctx.job_id,
                "frames": len(frames),
                "requestedWidth": ctx.params.width,
                "requestedHeight": ctx.params.height,
                "width": width,
                "height": height,
                "pipeline": kind,
            },
        )
    except RuntimeNotReady:
        raise
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        raise RuntimeNotReady(
            f"video runtime is not ready: {type(exc).__name__}: {exc}"
        ) from exc
    finally:
        temporary.unlink(missing_ok=True)
