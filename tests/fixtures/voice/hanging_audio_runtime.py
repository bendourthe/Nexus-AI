"""v2.17.0 T092 (WN-13) fixture: the real audio runtime with one hung call.

Runs `runtimes.audio.main` unchanged (reader, synthesis and transcription
lanes, JSON-RPC framing). Only the Kokoro segment source is replaced: a text
that contains HANG_MARK blocks forever inside synthesis, exactly like a native
call that never returns, so a cancel flag cannot reach it. Any other text
yields one short silent segment. No weights or media packages are needed.
"""

from __future__ import annotations

import sys
import threading
from collections.abc import Iterator
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from runtimes.audio import engines, main  # noqa: E402

HANG_MARK = "HANG-FOREVER"
_NEVER = threading.Event()


def _segments(text: str) -> Iterator[bytes]:
    if HANG_MARK in text:
        _NEVER.wait()
    yield b"\x00\x00" * 240


engines._kokoro_pipeline = lambda: None
engines._pcm_segments = _segments

if __name__ == "__main__":
    main.main()
