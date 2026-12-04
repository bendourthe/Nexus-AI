"""Canny edge preprocessor (OpenCV).

Returns the edge map as a PNG. OpenCV ships in the media runtime, so no model
weights and no network access are involved.
"""

from __future__ import annotations

from .errors import ConditionImageInvalid, PreprocessorUnavailable


def canny_edges(image_bytes: bytes, low: int = 100, high: int = 200) -> bytes:
    """Edge map of an encoded image (PNG, JPEG, ...) as PNG bytes.

    Raises `PreprocessorUnavailable` when OpenCV is not installed and
    `ConditionImageInvalid` when the bytes are not a decodable image.
    """
    try:
        import cv2  # type: ignore[import-not-found]
        import numpy as np  # type: ignore[import-not-found]
    except ImportError as exc:
        raise PreprocessorUnavailable(
            "canny", "OpenCV is not installed in this media runtime"
        ) from exc
    decoded = cv2.imdecode(np.frombuffer(image_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
    if decoded is None:
        raise ConditionImageInvalid(
            "canny", "the conditioning image could not be decoded"
        )
    edges = cv2.Canny(decoded, low, high)
    success, encoded = cv2.imencode(".png", edges)
    if not success:
        raise ConditionImageInvalid("canny", "the edge map could not be encoded as PNG")
    return bytes(encoded.tobytes())
