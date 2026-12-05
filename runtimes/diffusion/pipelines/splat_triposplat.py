"""TripoSplat single-image Gaussian splat generate (`diffusion.splat.generate`).

Runs the official inference modules vendored under
`runtimes/diffusion/vendor/triposplat` (see its NOTICE.md) against the
catalog-pinned weights. Every refusal is typed and happens before a model
loads: malformed request, undecodable source image, missing weights, a weight
file whose sha256 differs from its pin, or no CUDA device. Cancel is checked
at every sampler step. The splat is written to a temporary file, validated as
whole 32-byte rows and moved into place.

Zero outbound: weights load from local safetensors only.
"""

from __future__ import annotations

import hashlib
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, Optional

from .. import vram_lifecycle
from . import base
from .base import RuntimeNotReady

METHOD = "diffusion.splat.generate"
MODEL_ID = "triposplat"
CODE_REVISION = "d8db9e018b413dd9c4a9fe22463781bf98e8e68d"
WEIGHTS_REVISION = "56a96e603204ec410c4da60c13ea4fa09a2169a9"
#: Measured peak 4.93 GB for 262,144 Gaussians on an RTX 3080 Ti (T074).
ESTIMATED_VRAM_GB = 5.0
SPLAT_ROW_BYTES = 32
#: The upstream pipeline rounds other counts and prints a note to stdout, which
#: is this runtime's JSON-RPC channel; so other counts are refused instead.
GAUSSIAN_MULTIPLE = 32
MIN_GAUSSIANS = 32768
MAX_GAUSSIANS = 262144

#: The files the official pipeline reads, with their pinned sha256. Equal to
#: the catalog's `triposplat` weights.files (a test keeps the two in sync).
REQUIRED_FILES: Dict[str, str] = {
    "background_removal/birefnet.safetensors": "9ab37426bf4de0567af6b5d21b16151357149139362e6e8992021b8ce356a154",
    "clip_vision/dino_v3_vit_h.safetensors": "a29ef35101a16966972a0d50732a6f3a608ff7cfffb2afa9bbe9007cb842cc53",
    "diffusion_models/triposplat_fp16.safetensors": "c870b97ac1d6bc9177608a5ec625e19ef9f3c5019aa68f64b0fb7803abcd6d20",
    "vae/flux2-vae.safetensors": "d64f3a68e1cc4f9f4e29b6e0da38a0204fe9a49f2d4053f0ec1fa1ca02f9c4b5",
    "vae/triposplat_vae_decoder_fp16.safetensors": "ed0d0c3d43b599e326845d0ec70f3cf77be9a55e2d97627ac3b34d2830763cc8",
}

_VERIFIED: Dict[str, tuple[int, int, str]] = {}
_VERIFY_LOCK = threading.Lock()


def _refuse(kind: str, detail: str) -> RuntimeNotReady:
    return RuntimeNotReady(f"splat runtime is not ready: {kind}: {detail}", kind=kind)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_weights(weights: Path) -> None:
    """Every pinned file exists and matches its sha256 (cached per size and mtime)."""
    for rel, pinned in REQUIRED_FILES.items():
        path = weights / rel
        if not path.is_file():
            raise _refuse("model-layout-invalid", f"{MODEL_ID} is missing {rel}")
        stat = path.stat()
        key = str(path)
        with _VERIFY_LOCK:
            cached = _VERIFIED.get(key)
        if (
            cached
            and cached[:2] == (stat.st_size, stat.st_mtime_ns)
            and cached[2] == pinned
        ):
            continue
        actual = _sha256(path)
        if actual != pinned:
            raise _refuse(
                "weights-mismatch",
                f"{rel} sha256 {actual} does not match its pin {pinned}",
            )
        with _VERIFY_LOCK:
            _VERIFIED[key] = (stat.st_size, stat.st_mtime_ns, pinned)


def _parse(payload: dict) -> Dict[str, Any]:
    job_id = payload.get("jobId")
    source = payload.get("sourcePath")
    output = payload.get("outputPath")
    if not isinstance(job_id, str) or not job_id:
        raise _refuse("invalid-params", "jobId is required")
    if (
        not isinstance(source, str)
        or not source
        or not isinstance(output, str)
        or not output
    ):
        raise _refuse("invalid-params", "sourcePath and outputPath are required")
    source_path, output_path = Path(source).resolve(), Path(output).resolve()
    if output_path.suffix != ".splat" or output_path == source_path:
        raise _refuse("invalid-params", "outputPath must be a separate .splat file")
    seed = payload.get("seed", 0)
    gaussians = payload.get("numGaussians", MAX_GAUSSIANS)
    steps = payload.get("steps", 20)
    if not all(
        isinstance(v, int) and not isinstance(v, bool) for v in (seed, gaussians, steps)
    ):
        raise _refuse("invalid-params", "seed, numGaussians and steps must be integers")
    if not MIN_GAUSSIANS <= gaussians <= MAX_GAUSSIANS or gaussians % GAUSSIAN_MULTIPLE:
        raise _refuse(
            "invalid-params",
            f"numGaussians must be a multiple of 32 in [{MIN_GAUSSIANS}, {MAX_GAUSSIANS}]",
        )
    if not 1 <= steps <= 50:
        raise _refuse("invalid-params", "steps must be in [1, 50]")
    return {
        "job_id": job_id,
        "source": source_path,
        "output": output_path,
        "seed": seed,
        "gaussians": gaussians,
        "steps": steps,
    }


def _open_source(source: Path):
    from PIL import Image  # type: ignore[import-not-found]

    if not source.is_file():
        raise _refuse("source-missing", "the source image is missing")
    try:
        with Image.open(source) as probe:
            probe.verify()
        return Image.open(source).convert("RGBA")
    except Exception as exc:  # noqa: BLE001 - any decode failure is the same refusal
        raise _refuse("source-image-invalid", "cannot decode the source image") from exc


def generate(
    payload: dict, now: Callable[[], float] = time.perf_counter
) -> Dict[str, Any]:
    """Run one job; raise RuntimeNotReady with a typed kind on any refusal."""
    request = _parse(payload)
    job_id = request["job_id"]
    image = _open_source(request["source"])
    weights = base.resolve_weights_dir(MODEL_ID)
    if weights is None:
        raise _refuse(
            "weights-missing", base.weights_missing_message("splat", MODEL_ID)
        )
    verify_weights(weights)
    import torch  # type: ignore[import-not-found]

    if not torch.cuda.is_available():
        raise base.accelerator_not_ready("splat")
    output: Path = request["output"]
    temporary = output.with_name(f".{output.name}.{uuid.uuid4().hex}.partial")
    started = now()
    try:
        with vram_lifecycle.vram_scope(
            model_id=MODEL_ID, model_size_gb=ESTIMATED_VRAM_GB
        ) as scope:
            from ..vendor.triposplat.triposplat import TripoSplatPipeline  # type: ignore[import-not-found]

            torch.cuda.reset_peak_memory_stats()
            base.emit_stage(job_id, "loading")
            pipe = TripoSplatPipeline(
                ckpt_path=str(weights / "diffusion_models/triposplat_fp16.safetensors"),
                decoder_path=str(
                    weights / "vae/triposplat_vae_decoder_fp16.safetensors"
                ),
                dinov3_path=str(weights / "clip_vision/dino_v3_vit_h.safetensors"),
                flux2_vae_encoder_path=str(weights / "vae/flux2-vae.safetensors"),
                rmbg_path=str(weights / "background_removal/birefnet.safetensors"),
                device="cuda",
            )
            scope["pipe"] = pipe
            loaded = now()
            base.raise_if_cancelled(job_id)
            if request["gaussians"] % pipe.decoder.gaussians_per_point:
                raise _refuse(
                    "invalid-params",
                    f"numGaussians must be a multiple of {pipe.decoder.gaussians_per_point}",
                )
            base.emit_stage(job_id, "generating")

            def on_step(step: int, total: int) -> None:
                base.raise_if_cancelled(job_id)
                base.emit_stage(
                    job_id, "generating", step=int(step), totalSteps=int(total)
                )

            gaussian, _prepared = pipe.run(
                image,
                seed=request["seed"],
                steps=request["steps"],
                num_gaussians=request["gaussians"],
                callback=on_step,
            )
            base.raise_if_cancelled(job_id)
            data = gaussian.to_splat_bytes()
            peak = int(torch.cuda.max_memory_allocated())
        count = len(data) // SPLAT_ROW_BYTES
        if not data or len(data) % SPLAT_ROW_BYTES or count > MAX_GAUSSIANS:
            raise _refuse(
                "invalid-output",
                f"the model returned {len(data)} bytes, not whole 32-byte rows",
            )
        output.parent.mkdir(parents=True, exist_ok=True)
        temporary.write_bytes(data)
        base.raise_if_cancelled(job_id)
        os.replace(temporary, output)
        finished = now()
        return {
            "ok": True,
            "jobId": job_id,
            "outputPath": str(output),
            "gaussians": count,
            "outputBytes": len(data),
            "loadMs": round((loaded - started) * 1000),
            "generateMs": round((finished - loaded) * 1000),
            "peakVramBytes": peak,
            "backend": MODEL_ID,
            "codeRevision": CODE_REVISION,
            "weightsRevision": WEIGHTS_REVISION,
        }
    finally:
        temporary.unlink(missing_ok=True)


def handle(params: Optional[dict]) -> Dict[str, Any]:
    payload = params or {}
    job_id = payload.get("jobId") if isinstance(payload.get("jobId"), str) else ""
    outcome: Optional[Dict[str, Any]] = None
    try:
        outcome = generate(payload)
    except RuntimeNotReady as exc:
        outcome = {
            "ok": False,
            "error": getattr(exc, "error", "runtime-not-ready"),
            "kind": getattr(exc, "kind", "runtime-not-ready"),
            "message": str(exc),
        }
    except Exception as exc:  # noqa: BLE001 - surface as a JSON-RPC error, never a crash
        outcome = {
            "ok": False,
            "error": "execution-failed",
            "message": f"{type(exc).__name__}: {exc}",
        }
    finally:
        if job_id:
            base.clear_cancel(job_id)
    # The pipeline is unreachable only once generate() has returned and, after
    # a cancel or OOM, once the except block holding its traceback has ended;
    # sweep here so the weights do not stay reserved (same fix as base.py, T069).
    vram_lifecycle.release_vram()
    return outcome


def register(handlers: Dict[str, Callable]) -> None:
    handlers[METHOD] = handle


if __name__ == "__main__":  # pragma: no cover - benchmark entry point
    import json
    import sys

    print(json.dumps(handle(json.loads(sys.argv[1]))))
