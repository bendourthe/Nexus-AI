"""Depth preprocessor.

A depth map needs an estimator model. Nexus admits none (v2.17.0 T075 owner
decision), so this refuses with a typed reason instead of downloading one or
returning placeholder bytes. A ready-made depth map can still be supplied as
the conditioning image with preprocessor `none`.
"""

from __future__ import annotations

from .errors import PreprocessorUnavailable


def depth_map(image_bytes: bytes) -> bytes:
    del image_bytes
    raise PreprocessorUnavailable(
        "depth",
        "no depth estimator is installed in this media runtime; supply a ready "
        "depth map with preprocessor 'none'",
    )
