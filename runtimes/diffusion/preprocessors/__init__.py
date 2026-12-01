"""ControlNet preprocessors.

Each preprocessor reduces an encoded RGB image to the conditioning map a
ControlNet reads, returned as PNG bytes:

    - `canny` -> Canny edge map (OpenCV, real)
    - `depth` -> refuses: no depth estimator is admitted
    - `pose`  -> refuses: no pose estimator is admitted

A preprocessor never fetches a model and never returns placeholder bytes; it
returns a PNG or raises a `PreprocessorError` with a typed `kind`.
"""

from .canny import canny_edges
from .depth import depth_map
from .errors import ConditionImageInvalid, PreprocessorError, PreprocessorUnavailable
from .pose import pose_keypoints

__all__ = [
    "ConditionImageInvalid",
    "PreprocessorError",
    "PreprocessorUnavailable",
    "canny_edges",
    "depth_map",
    "pose_keypoints",
]
