"""Pose preprocessor.

A pose map needs a keypoint model. Nexus admits none (v2.17.0 T075 owner
decision), so this refuses with a typed reason instead of downloading one or
returning placeholder bytes. A ready-made pose map can still be supplied as
the conditioning image with preprocessor `none`.
"""

from __future__ import annotations

from .errors import PreprocessorUnavailable


def pose_keypoints(image_bytes: bytes) -> bytes:
    del image_bytes
    raise PreprocessorUnavailable(
        "pose",
        "no pose estimator is installed in this media runtime; supply a ready "
        "pose map with preprocessor 'none'",
    )
