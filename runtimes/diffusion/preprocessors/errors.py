"""Typed preprocessor failures (v2.17.0 T075).

A preprocessor either returns a real PNG or raises one of these. It never
returns tagged placeholder bytes, so a caller cannot mistake a stub for a
conditioning image.
"""

from __future__ import annotations


class PreprocessorError(RuntimeError):
    """Base class. `kind` is the typed reason the runtime reports."""

    kind = "preprocessor-failed"

    def __init__(self, preprocessor: str, message: str) -> None:
        super().__init__(f"{preprocessor}: {message}")
        self.preprocessor = preprocessor


class PreprocessorUnavailable(PreprocessorError):
    """The preprocessor cannot run on this install (missing library or weights)."""

    kind = "preprocessor-unavailable"


class ConditionImageInvalid(PreprocessorError):
    """The conditioning image bytes could not be decoded."""

    kind = "condition-image-invalid"
