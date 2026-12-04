"""v2.17.0 T070: SDXL loads through its explicit Diffusers classes, never AutoPipeline.

Under the pinned diffusers 0.38.0 with transformers 4.53.2, importing the
AutoPipeline helpers fails (they import a Qwen3-VL pipeline that needs a newer
transformers), which took down every SDXL generation in a live regression run.
These tests install a fake `diffusers` whose AutoPipeline attributes raise on
access, so any fallback to them fails the test. No GPU required.
"""

from __future__ import annotations

import sys
import types
from pathlib import Path

import pytest
from runtimes.diffusion.pipelines import base, real_execute


class _Raises(types.ModuleType):
    def __getattr__(self, name: str):
        if name.startswith("AutoPipeline"):
            raise ImportError(
                f"{name} must not be imported (auto_pipeline is broken under the pin)"
            )
        raise AttributeError(name)


def _sdxl(tmp_path: Path, declared: str = "StableDiffusionXLPipeline") -> Path:
    (tmp_path / "model_index.json").write_text(
        f'{{"_class_name": "{declared}"}}', encoding="utf-8"
    )
    return tmp_path


def _fake_diffusers(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, str, object]]:
    calls: list[tuple[str, str, object]] = []

    def cls(name: str):
        class Fake:
            @staticmethod
            def from_pretrained(path: str, **kwargs):
                calls.append((name, "from_pretrained", path))
                return f"{name}-pipe"

            @staticmethod
            def from_pipe(pipe):
                calls.append((name, "from_pipe", pipe))
                return f"{name}-pipe"

        return Fake

    fake = _Raises("diffusers")
    for name in (
        "StableDiffusionXLPipeline",
        "StableDiffusionXLImg2ImgPipeline",
        "StableDiffusionXLInpaintPipeline",
    ):
        setattr(fake, name, cls(name))
    monkeypatch.setitem(sys.modules, "diffusers", fake)
    monkeypatch.setattr(real_execute, "_torch_dtype", lambda: "bf16")
    return calls


def test_sdxl_text_image_and_inpaint_use_the_explicit_classes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    calls = _fake_diffusers(monkeypatch)
    weights = _sdxl(tmp_path)

    assert (
        real_execute._load_text_pipe(weights, "realvisxl-v5")
        == "StableDiffusionXLPipeline-pipe"
    )
    assert (
        real_execute._load_image_pipe(weights, "realvisxl-v5")
        == "StableDiffusionXLImg2ImgPipeline-pipe"
    )
    assert (
        real_execute._load_inpaint_pipe(weights, "juggernaut-xl-v9")
        == "StableDiffusionXLInpaintPipeline-pipe"
    )
    assert [c[:2] for c in calls] == [
        ("StableDiffusionXLPipeline", "from_pretrained"),
        ("StableDiffusionXLPipeline", "from_pretrained"),
        ("StableDiffusionXLImg2ImgPipeline", "from_pipe"),
        ("StableDiffusionXLPipeline", "from_pretrained"),
        ("StableDiffusionXLInpaintPipeline", "from_pipe"),
    ]


@pytest.mark.parametrize("declared", ["FluxPipeline", "StableDiffusionPipeline"])
def test_a_non_sdxl_diffusers_layout_is_a_typed_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, declared: str
):
    calls = _fake_diffusers(monkeypatch)
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute._load_text_pipe(_sdxl(tmp_path, declared), "realvisxl-v5")
    assert excinfo.value.kind == "model-layout-invalid"
    assert declared in str(excinfo.value)
    assert calls == []


def test_an_unreadable_model_index_is_a_typed_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    _fake_diffusers(monkeypatch)
    (tmp_path / "model_index.json").write_text("{not json", encoding="utf-8")
    with pytest.raises(base.RuntimeNotReady) as excinfo:
        real_execute._load_text_pipe(tmp_path, "realvisxl-v5")
    assert excinfo.value.kind == "model-layout-invalid"
