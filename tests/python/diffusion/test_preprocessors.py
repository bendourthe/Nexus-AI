"""Tests for ControlNet preprocessors (v2.17.0 T075).

A preprocessor returns a real PNG or raises a typed `PreprocessorError`. It
never returns tagged placeholder bytes and never opens a network connection.
"""

from __future__ import annotations

import io
import socket
import sys

import pytest

from runtimes.diffusion import preprocessors

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def _square_png() -> bytes:
    """A 64x64 black image with a white 32x32 square in the middle."""
    from PIL import Image, ImageDraw

    image = Image.new("RGB", (64, 64), "black")
    ImageDraw.Draw(image).rectangle((16, 16, 47, 47), fill="white")
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def no_network(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("a preprocessor opened a network connection")

    monkeypatch.setattr(socket, "socket", refuse)
    monkeypatch.setattr(socket, "create_connection", refuse)


def test_canny_returns_a_real_edge_png(no_network: None) -> None:
    pytest.importorskip("cv2")
    from PIL import Image

    out = preprocessors.canny_edges(_square_png())
    assert out.startswith(PNG_MAGIC)
    edges = Image.open(io.BytesIO(out)).convert("L")
    assert edges.size == (64, 64)
    # The middle row crosses the square's outline exactly twice, at its left
    # and right sides; the flat interior and background carry no edge.
    row = [x for x in range(64) if edges.getpixel((x, 32))]
    assert len(row) == 2
    assert 14 <= row[0] <= 17 and 46 <= row[1] <= 49
    assert edges.getpixel((32, 32)) == 0 and edges.getpixel((4, 4)) == 0


def test_canny_refuses_undecodable_bytes() -> None:
    pytest.importorskip("cv2")
    with pytest.raises(preprocessors.ConditionImageInvalid) as caught:
        preprocessors.canny_edges(b"not an image")
    assert caught.value.kind == "condition-image-invalid"


def test_canny_without_opencv_is_typed_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "cv2", None)
    with pytest.raises(preprocessors.PreprocessorUnavailable) as caught:
        preprocessors.canny_edges(_square_png())
    assert caught.value.kind == "preprocessor-unavailable"


@pytest.mark.parametrize(
    ("run", "name"),
    [(preprocessors.depth_map, "depth"), (preprocessors.pose_keypoints, "pose")],
)
def test_depth_and_pose_refuse_without_fetching(
    run, name: str, no_network: None
) -> None:
    with pytest.raises(preprocessors.PreprocessorUnavailable) as caught:
        run(_square_png())
    assert caught.value.kind == "preprocessor-unavailable"
    assert caught.value.preprocessor == name
    assert "preprocessor 'none'" in str(caught.value)
