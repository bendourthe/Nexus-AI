"""
v1.16.0 Phase 3 (adoption item A5) -- Baidu Unlimited-OCR (CUDA VLM) engine.

The quality half of the pair: a 3B vision-language model that parses a whole
multi-page document in one pass and preserves layout as markdown. MIT-licensed,
CUDA-first (the publisher documents NVIDIA only), and the single place in Nexus
that executes model-supplied Python.

Supply-chain posture -- all three controls are load-bearing:

  1. **Pinned revision.** The catalog entry MUST carry a 40-hex
     ``source.revision``; ``validateSpec`` and the Python puller both refuse a
     ``trustRemoteCode`` entry without one. The weights on disk are therefore a
     specific commit, not whatever ``main`` points at today.
  2. **Local files only.** The loader runs with ``local_files_only=True`` against
     the registry directory, so loading can never silently re-fetch code from the
     network at inference time.
  3. **Sandboxed process.** ``trust_remote_code`` executes only here, inside the
     Python runtime the Tauri shell spawns -- never in the Node sidecar and never
     in the renderer.

A bounded generation window (``max_length``) is enforced so a hostile or
pathological document cannot drive an unbounded decode.
"""

from __future__ import annotations

import contextlib
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Optional

from ..documents import DocumentError, load_pages
from .base import ParsedDocument, ParsedPage, ProgressFn

MODEL_DIR_NAME = "unlimited-ocr-3b"

#: The publisher's documented decode ceiling for the 32K-context model.
DEFAULT_MAX_LENGTH = 32768

#: v2.17.0 T093: the publisher's documented multi-page call (model card at the
#: pinned revision): one `<image>` token, the `base` preset at 1024 px (crop
#: presets are single-image only), and its repetition guards.
MULTI_PAGE_PROMPT = "<image>Multi page parsing."
MULTI_PAGE_IMAGE_SIZE = 1024
NO_REPEAT_NGRAM_SIZE = 35
NGRAM_WINDOW = 1024
#: `infer_multi` joins pages as "<PAGE>\n" + "\n<PAGE>\n".join(pages).
PAGE_MARKER = "<PAGE>"

#: Grounding tags the model emits around each block. The publisher strips them
#: only when it saves results (`re_match` in modeling_unlimitedocr.py); without
#: that, "<|det|>title [x, y, x, y]<|/det|>" lands in the reader's text.
_REF_TAG = re.compile(r"<\|ref\|>(.*?)<\|/ref\|><\|det\|>.*?<\|/det\|>", re.DOTALL)
_DET_TAG = re.compile(r"<\|det\|>\s*([A-Za-z_][\w-]*)\s*\[[^\]]+\]\s*<\|/det\|>", re.DOTALL)
#: Image regions become a placeholder: the publisher links a saved crop, and
#: this runtime saves none.
IMAGE_PLACEHOLDER = "[image]"


def default_models_root() -> Path:
    override = os.environ.get("NEXUS_MODELS_ROOT")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".nexus" / "models"


def resolve_model_dir(model_dir: Optional[str] = None) -> Path:
    if model_dir:
        return Path(model_dir).expanduser()
    return default_models_root() / "weights" / MODEL_DIR_NAME


class UnlimitedOcrEngine:
    """Whole-document parsing via the model's own `infer_multi`."""

    name = "unlimited-ocr"

    def __init__(
        self,
        model_dir: Path,
        *,
        max_length: int = DEFAULT_MAX_LENGTH,
    ) -> None:
        self._model_dir = model_dir
        self._max_length = max_length
        self._model = None
        self._tokenizer = None

    def _load(self) -> None:
        if self._model is not None:
            return
        if not self._model_dir.is_dir():
            raise DocumentError(
                "model-not-installed",
                (
                    "the Unlimited-OCR document model is not installed. "
                    "Install it from Settings > Models, or use the RapidOCR "
                    "document model on a host without an NVIDIA GPU."
                ),
            )
        try:
            import torch  # type: ignore[import-not-found]
            from transformers import (  # type: ignore[import-not-found]
                AutoModel,
                AutoTokenizer,
            )
        except Exception as exc:
            raise DocumentError(
                "engine-unavailable",
                f"PyTorch/transformers are not installed: {exc}",
            ) from exc

        if not (getattr(torch, "cuda", None) and torch.cuda.is_available()):
            raise DocumentError(
                "unavailable-on-host",
                (
                    "Unlimited-OCR requires an NVIDIA GPU with CUDA. "
                    "Use the RapidOCR document model on this host."
                ),
            )

        try:  # pragma: no cover - requires real weights + CUDA
            # trust_remote_code is REQUIRED by this model and is confined to this
            # sandboxed process. local_files_only pins us to the already-verified,
            # revision-pinned files on disk.
            self._tokenizer = AutoTokenizer.from_pretrained(
                str(self._model_dir), trust_remote_code=True, local_files_only=True
            )
            # The model's own inference code moves its inputs to CUDA.
            self._model = (
                AutoModel.from_pretrained(
                    str(self._model_dir),
                    trust_remote_code=True,
                    local_files_only=True,
                    use_safetensors=True,
                    torch_dtype=torch.bfloat16,
                )
                .eval()
                .cuda()
            )
        except Exception as exc:
            raise DocumentError(
                "execution-failed", f"could not load Unlimited-OCR: {exc}"
            ) from exc

    def parse(
        self,
        document_base64: str,
        *,
        dpi: Optional[int] = None,
        max_pages: int = 200,
        progress: Optional[ProgressFn] = None,
    ) -> ParsedDocument:
        # Rasterize first: this validates the payload and bounds the page count
        # BEFORE a multi-GB model is pulled into VRAM.
        pages = load_pages(document_base64, dpi=dpi, max_pages=max_pages)
        self._load()

        total = len(pages)
        if progress is not None:
            progress(0, total)

        try:  # pragma: no cover - requires real weights + CUDA
            with tempfile.TemporaryDirectory(prefix="nexus-ocr-") as work:
                paths = []
                for page in pages:
                    target = Path(work) / f"page_{page.index + 1:04d}.png"
                    target.write_bytes(page.png)
                    paths.append(str(target))
                # The model streams its text to stdout, which carries this
                # runtime's JSON-RPC replies; route that chatter to stderr.
                with contextlib.redirect_stdout(sys.stderr):
                    raw = self._model.infer_multi(  # type: ignore[union-attr]
                        self._tokenizer,
                        prompt=MULTI_PAGE_PROMPT,
                        image_files=paths,
                        output_path=str(Path(work) / "out"),
                        image_size=MULTI_PAGE_IMAGE_SIZE,
                        max_length=self._max_length,
                        no_repeat_ngram_size=NO_REPEAT_NGRAM_SIZE,
                        ngram_window=NGRAM_WINDOW,
                        save_results=False,
                    )
        except Exception as exc:
            raise DocumentError(
                "execution-failed", f"Unlimited-OCR inference failed: {exc}"
            ) from exc

        text = _output_text(raw)
        parsed = _split_pages(text, total)
        if progress is not None:
            progress(total, total)
        markdown = "\n\n".join(page.text for page in parsed) or None
        return ParsedDocument(
            pages=tuple(parsed), engine=self.name, markdown=markdown
        )


def _output_text(raw: object) -> str:
    """`infer_multi` returns (text, output_tokens); older code returned text."""
    if isinstance(raw, tuple) and raw and isinstance(raw[0], str):
        return raw[0]
    return str(raw) if raw is not None else ""


def _clean_page(text: str) -> str:
    """Remove grounding tags, keeping a placeholder where an image was."""

    def replace(match: re.Match[str]) -> str:
        return IMAGE_PLACEHOLDER if match.group(1).strip() == "image" else ""

    cleaned = _DET_TAG.sub(replace, _REF_TAG.sub(replace, text))
    return cleaned.replace("\\coloneqq", ":=").replace("\\eqqcolon", "=:").strip()


def _split_pages(text: str, total: int) -> list[ParsedPage]:
    """Split the model's `<PAGE>`-joined output into per-page records.

    The pages are trusted only when the marker yields exactly one part per
    input page; otherwise the whole output is attributed to page 0, because
    inventing page boundaries would be worse than admitting the output is
    document-level.
    """
    parts = text.split(PAGE_MARKER)
    if parts and not parts[0].strip():
        parts = parts[1:]
    if len(parts) == total and total > 0:
        return [ParsedPage(index=i, text=_clean_page(part)) for i, part in enumerate(parts)]
    return [ParsedPage(index=0, text=_clean_page(text.replace(PAGE_MARKER, "")))]


def build_unlimited_ocr_engine(model_dir: Optional[str] = None) -> UnlimitedOcrEngine:
    return UnlimitedOcrEngine(resolve_model_dir(model_dir))
