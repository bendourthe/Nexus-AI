"""Official LongCat-Video-Avatar-1.5 INT8 loader.

Runs the reviewed upstream avatar inference modules vendored under
`runtimes/diffusion/vendor/longcat` (see its NOTICE.md) against the
catalog-pinned weights. `preflight` refuses unofficial orgs, community
re-quantizations and unconfirmed requests; `execute` additionally refuses a
host whose measured VRAM is below the diffusion-pro floor, an incomplete
weights folder, undecodable photo or audio bytes and a missing dependency,
each with a typed reason and before any model loads.

Zero outbound: every load is local-files-only and nothing here opens a socket.
"""

from __future__ import annotations

import base64
import binascii
import os
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Optional

from . import video_params

OFFICIAL_ORG = "meituan-longcat"
OFFICIAL_REPO = "meituan-longcat/LongCat-Video-Avatar-1.5"
ALLOWED_MODEL_IDS = frozenset({"longcat-video-avatar-1.5"})
AVATAR_MIN_VRAM_GB = 20.0

VENDOR_ROOT = Path(__file__).resolve().parents[1] / "vendor" / "longcat"

#: Every file the loader reads, relative to the model's weights folder. Equal
#: to the catalog's pinned `int8` variant (a test keeps the two in sync).
REQUIRED_FILES: tuple[str, ...] = (
    "base_model_int8/config.json",
    "base_model_int8/quantization_config.json",
    "base_model_int8/quantized_model-00001-of-00004.safetensors",
    "base_model_int8/quantized_model-00002-of-00004.safetensors",
    "base_model_int8/quantized_model-00003-of-00004.safetensors",
    "base_model_int8/quantized_model-00004-of-00004.safetensors",
    "base_model_int8/quantized_model.safetensors.index.json",
    "scheduler/scheduler_config.json",
    "whisper-large-v3/config.json",
    "whisper-large-v3/model.safetensors",
    "whisper-large-v3/preprocessor_config.json",
    "vocal_separator/Kim_Vocal_2.onnx",
    "vocal_separator/download_checks.json",
    "vocal_separator/mdx_model_data.json",
    "vocal_separator/vr_model_data.json",
    "tokenizer/special_tokens_map.json",
    "tokenizer/spiece.model",
    "tokenizer/tokenizer.json",
    "tokenizer/tokenizer_config.json",
    "text_encoder/config.json",
    "text_encoder/model-00001-of-00005.safetensors",
    "text_encoder/model-00002-of-00005.safetensors",
    "text_encoder/model-00003-of-00005.safetensors",
    "text_encoder/model-00004-of-00005.safetensors",
    "text_encoder/model-00005-of-00005.safetensors",
    "text_encoder/model.safetensors.index.json",
    "vae/config.json",
    "vae/diffusion_pytorch_model.safetensors",
)

# Upstream avatar-v1.5 single-segment settings (480p, 93 frames at 25 fps).
NUM_FRAMES = 93
FPS = 25
AUDIO_STRIDE = 1
RESOLUTION = "480p"
AUDIO_GUIDANCE_SCALE = 4.0
SEGMENT_SECONDS = NUM_FRAMES / FPS
NEGATIVE_PROMPT = (
    "Close-up, Bright tones, overexposed, static, blurred details, subtitles, "
    "style, works, paintings, images, static, overall gray, worst quality, low "
    "quality, JPEG compression residue, ugly, incomplete, extra fingers, poorly "
    "drawn hands, poorly drawn faces, deformed, disfigured, misshapen limbs, "
    "fused fingers, still picture, messy background, three legs, many people in "
    "the background, walking backwards"
)
_MAX_INLINE_PATH = 4096


def preflight(params: video_params.VideoParams) -> Optional[str]:
    """Return an error string when the avatar request must not run."""
    if params.mode != "audio2video":
        return None
    if not params.confirm_local_avatar:
        return "avatar-unconfirmed: explicit local confirmation required"
    if params.model_id not in ALLOWED_MODEL_IDS:
        return (
            "avatar-model: only the official longcat-video-avatar-1.5 catalog "
            "entry is eligible"
        )
    repo = params.weight_repo or OFFICIAL_REPO
    repo_l = repo.lower()
    if not repo.startswith(f"{OFFICIAL_ORG}/"):
        return "avatar-unofficial: only meituan-longcat weights are eligible"
    if "community" in repo_l or "/fp8" in repo_l or repo_l.endswith("-fp8"):
        return "avatar-unofficial: community re-quantizations are rejected"
    if not params.source_image or not params.source_audio:
        return "avatar-inputs: photo and audio are required and must stay on-device"
    if params.diffusion_tier is not None and params.diffusion_tier != "diffusion-pro":
        return "avatar-tier: gated to diffusion-pro"
    if params.vram_gb is not None and params.vram_gb < AVATAR_MIN_VRAM_GB:
        return f"avatar-vram: needs at least {int(AVATAR_MIN_VRAM_GB)} GB"
    return None


def _refuse(kind: str, detail: str):
    from .base import RuntimeNotReady

    return RuntimeNotReady(f"avatar runtime is not ready: {kind}: {detail}", kind=kind)


def require_eligible_host() -> float:
    """Refuse unless the measured GPU (not the request's claim) is diffusion-pro."""
    from .. import device

    total = device.detect().vram_total_gb
    if total is None or total < AVATAR_MIN_VRAM_GB:
        measured = "no CUDA device" if total is None else f"{total:g} GB"
        raise _refuse(
            "avatar-host-ineligible",
            f"measured {measured}, needs at least {int(AVATAR_MIN_VRAM_GB)} GB of VRAM",
        )
    return total


def require_weights(model_id: str) -> Path:
    """Return the weights folder only when every pinned file is present."""
    from .base import resolve_weights_dir, weights_missing_message

    weights = resolve_weights_dir(model_id)
    if weights is None:
        raise _refuse("weights-missing", weights_missing_message("avatar", model_id))
    missing = [rel for rel in REQUIRED_FILES if not (weights / rel).is_file()]
    if missing:
        raise _refuse(
            "model-layout-invalid",
            f"{model_id} is missing {len(missing)} pinned file(s), first {missing[0]}",
        )
    return weights


def _payload_bytes(raw: str, kind: str) -> bytes:
    payload = raw.strip()
    if len(payload) < _MAX_INLINE_PATH and Path(payload).is_file():
        return Path(payload).read_bytes()
    if payload.startswith("data:") and "," in payload:
        payload = payload.split(",", 1)[1]
    try:
        return base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise _refuse(kind, "not a file path, data URL or base64 payload") from exc


def audio_suffix(data: bytes) -> Optional[str]:
    """File suffix for a supported audio container, judged by its leading bytes."""
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return ".wav"
    if data[:4] == b"fLaC":
        return ".flac"
    if data[:4] == b"OggS":
        return ".ogg"
    if data[:3] == b"ID3" or (
        len(data) > 1 and data[0] == 0xFF and data[1] & 0xE0 == 0xE0
    ):
        return ".mp3"
    if data[4:8] == b"ftyp":
        return ".m4a"
    return None


def decode_inputs(params: video_params.VideoParams):
    """Decode the photo and audio bytes, refusing anything undecodable."""
    from .real_execute import decode_source_image

    try:
        image = decode_source_image(params.source_image or "")
    except Exception as exc:  # noqa: BLE001 - any decode failure is the same refusal
        raise _refuse("source-image-invalid", "cannot decode the photo") from exc
    audio = _payload_bytes(params.source_audio or "", "source-audio-invalid")
    suffix = audio_suffix(audio)
    if suffix is None or len(audio) < 64:
        raise _refuse(
            "source-audio-invalid", "audio must be a WAV, FLAC, OGG, MP3 or M4A file"
        )
    return image, audio, suffix


def import_vendored():
    """Import the vendored avatar modules, refusing with the missing package."""
    root = str(VENDOR_ROOT)
    if root not in sys.path:
        sys.path.insert(0, root)
    try:
        from audio_separator.separator import Separator  # type: ignore[import-not-found]
        from longcat_video.audio_process import (  # type: ignore[import-not-found]
            get_audio_encoder,
            get_audio_feature_extractor,
        )
        from longcat_video.audio_process.vocal_separator import (  # type: ignore[import-not-found]
            separate_vocals,
        )
        from longcat_video.context_parallel import context_parallel_util  # type: ignore[import-not-found]
        from longcat_video.modules.autoencoder_kl_wan import AutoencoderKLWan  # type: ignore[import-not-found]
        from longcat_video.modules.quantization import load_quantized_dit  # type: ignore[import-not-found]
        from longcat_video.modules.scheduling_flow_match_euler_discrete import (  # type: ignore[import-not-found]
            FlowMatchEulerDiscreteScheduler,
        )
        from longcat_video.pipeline_longcat_video_avatar import (  # type: ignore[import-not-found]
            LongCatVideoAvatarPipeline,
        )
    except ImportError as exc:
        missing = exc.name or str(exc)
        raise _refuse(
            "avatar-dependency-missing",
            f"the avatar runtime needs {missing}, which this environment does not provide",
        ) from exc
    return {
        "Separator": Separator,
        "get_audio_encoder": get_audio_encoder,
        "get_audio_feature_extractor": get_audio_feature_extractor,
        "separate_vocals": separate_vocals,
        "context_parallel_util": context_parallel_util,
        "AutoencoderKLWan": AutoencoderKLWan,
        "load_quantized_dit": load_quantized_dit,
        "FlowMatchEulerDiscreteScheduler": FlowMatchEulerDiscreteScheduler,
        "LongCatVideoAvatarPipeline": LongCatVideoAvatarPipeline,
    }


def execute(ctx):
    """Run one confirmed photo + audio job on an eligible host, or refuse typed."""
    from .video_base import VideoPipelineOutput

    err = preflight(ctx.params)
    if err:
        kind, _, detail = err.partition(": ")
        raise _refuse(kind, detail)
    require_eligible_host()
    weights = require_weights(ctx.params.model_id)
    if ctx.params.duration_seconds > SEGMENT_SECONDS:
        raise _refuse(
            "clip-limit-exceeded",
            f"one {NUM_FRAMES}-frame segment ({SEGMENT_SECONDS:.2f} s) per job",
        )
    image, audio, suffix = decode_inputs(ctx.params)
    modules = import_vendored()
    frames = _generate(
        ctx, weights, image, audio, suffix, modules
    )  # pragma: no cover - eligible host only
    return VideoPipelineOutput(  # pragma: no cover - eligible host only
        mp4_path=ctx.output_path,
        frame_previews=[],
        extra={
            "stubbed": False,
            "method": "audio2video",
            "jobId": ctx.job_id,
            "frames": frames,
            "fps": FPS,
            "pipeline": "longcat-avatar-int8",
        },
    )


def _generate(
    ctx, weights: Path, image, audio: bytes, suffix: str, modules
) -> int:  # pragma: no cover - eligible host only
    """Load the pinned components, sample one segment and write the MP4 with audio."""
    import imageio_ffmpeg  # type: ignore[import-not-found]
    import numpy as np  # type: ignore[import-not-found]
    import torch  # type: ignore[import-not-found]
    from transformers import AutoTokenizer, UMT5EncoderModel  # type: ignore[import-not-found]

    from . import base

    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    output = Path(ctx.output_path)
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(f".{output.name}.{uuid.uuid4().hex}.partial.mp4")
    root = str(weights)
    dtype = torch.bfloat16
    try:
        with tempfile.TemporaryDirectory(prefix=f"avatar-{ctx.job_id}-") as work:
            speech = Path(work) / f"speech{suffix}"
            speech.write_bytes(audio)
            base.emit_stage(ctx.job_id, "loading")
            tokenizer = AutoTokenizer.from_pretrained(
                root, subfolder="tokenizer", local_files_only=True
            )
            text_encoder = UMT5EncoderModel.from_pretrained(
                root,
                subfolder="text_encoder",
                torch_dtype=dtype,
                local_files_only=True,
                use_safetensors=True,
            )
            vae = modules["AutoencoderKLWan"].from_pretrained(
                root,
                subfolder="vae",
                torch_dtype=dtype,
                local_files_only=True,
                use_safetensors=True,
            )
            scheduler = modules["FlowMatchEulerDiscreteScheduler"].from_pretrained(
                root, subfolder="scheduler", local_files_only=True
            )
            base.raise_if_cancelled(ctx.job_id)
            split = modules["context_parallel_util"].get_optimal_split(1)
            dit = modules["load_quantized_dit"](
                root, subfolder="base_model_int8", cp_split_hw=split
            )
            base.raise_if_cancelled(ctx.job_id)
            whisper = str(weights / "whisper-large-v3")
            audio_encoder = modules["get_audio_encoder"](whisper, "avatar-v1.5")
            feature_extractor = modules["get_audio_feature_extractor"](
                whisper, "avatar-v1.5"
            )
            separator = modules["Separator"](
                output_dir=str(Path(work) / "vocals"),
                output_single_stem="vocals",
                model_file_dir=str(weights / "vocal_separator"),
            )
            separator.load_model("Kim_Vocal_2.onnx")
            pipe = modules["LongCatVideoAvatarPipeline"](
                tokenizer=tokenizer,
                text_encoder=text_encoder,
                vae=vae,
                scheduler=scheduler,
                dit=dit,
                audio_encoder=audio_encoder,
                audio_feature_extractor=feature_extractor,
                model_type="avatar-v1.5",
            )
            pipe.to("cuda")
            base.raise_if_cancelled(ctx.job_id)
            base.emit_stage(ctx.job_id, "generating")
            speech_array, rate = modules["separate_vocals"](
                separator, str(speech), duration=SEGMENT_SECONDS + 1.0
            )
            if speech_array.size == 0:
                raise _refuse(
                    "source-audio-invalid", "no vocals were detected in the audio"
                )
            padding = int(
                np.ceil((SEGMENT_SECONDS + 1.0 - len(speech_array) / rate) * rate)
            )
            if padding > 0:
                speech_array = np.append(speech_array, [0.0] * padding)
            embedding = pipe.get_audio_embedding(
                speech_array,
                fps=FPS * AUDIO_STRIDE,
                device="cuda",
                sample_rate=rate,
                model_type="avatar-v1.5",
            )
            if torch.isnan(embedding).any():
                raise _refuse(
                    "source-audio-invalid", "the audio produced an invalid embedding"
                )
            offsets = torch.arange(5) - 2
            centers = torch.arange(
                0, AUDIO_STRIDE * NUM_FRAMES, AUDIO_STRIDE
            ).unsqueeze(1) + offsets.unsqueeze(0)
            centers = torch.clamp(centers, min=0, max=embedding.shape[0] - 1)
            generator = torch.Generator(device="cuda").manual_seed(ctx.params.seed)
            video, _latent = pipe.generate_ai2v(
                image=image,
                prompt=ctx.params.prompt,
                negative_prompt=ctx.params.negative_prompt or NEGATIVE_PROMPT,
                resolution=RESOLUTION,
                num_frames=NUM_FRAMES,
                num_inference_steps=ctx.params.steps,
                text_guidance_scale=ctx.params.cfg_scale,
                audio_guidance_scale=AUDIO_GUIDANCE_SCALE,
                output_type="both",
                generator=generator,
                audio_emb=embedding[centers][None, ...].to("cuda"),
                use_distill=False,
            )
            base.raise_if_cancelled(ctx.job_id)
            frames = (video[0] * 255).astype(np.uint8)
            if frames.shape[0] == 0:
                raise _refuse("zero-frames", "the model returned no frames")
            height, width = frames.shape[1], frames.shape[2]
            writer = imageio_ffmpeg.write_frames(
                str(temporary),
                (width, height),
                fps=FPS,
                codec="libx264",
                macro_block_size=1,
                audio_path=str(speech),
                audio_codec="aac",
                output_params=["-shortest"],
            )
            writer.send(None)
            for frame in frames:
                writer.send(np.ascontiguousarray(frame))
            writer.close()
        with temporary.open("rb") as handle:
            signature = handle.read(12)
        if signature[4:8] != b"ftyp":
            raise _refuse("encode-failed", "output is not an MP4 container")
        base.raise_if_cancelled(ctx.job_id)
        os.replace(temporary, output)
        return int(frames.shape[0])
    finally:
        temporary.unlink(missing_ok=True)
