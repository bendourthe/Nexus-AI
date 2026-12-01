"""v2.17.0 T093 (WN-11): the managed environment installs a pinned OCR set.

rapidocr-onnxruntime depends on the non-headless `opencv-python`, whose 5.x line
needs numpy 2; unpinned, it moved this environment off the lock's numpy 1.26.4.
The pins below were resolved together with the full media lock for cp311 and
cp312 on win_amd64, manylinux_2_28 (cp312) and macOS arm64 before adoption.
"""

from __future__ import annotations

from nexus_installer.engine import diffusion_venv_provisioner as dvp

OCR_PINS = {
    "rapidocr-onnxruntime": "1.4.4",
    "opencv-python": "4.11.0.86",
    "onnxruntime": "1.22.1",
    "pypdfium2": "4.30.1",
    "python-docx": "1.2.0",
    "python-pptx": "1.0.2",
    "openpyxl": "3.1.5",
}


def _pins() -> dict[str, str]:
    manifest, _fingerprint = dvp.load_diffusion_manifest()
    pins: dict[str, str] = {}
    for requirement in manifest["runtimeRequirements"]:
        if "==" in requirement:
            name, version = requirement.split("==", 1)
            pins[name.strip().lower()] = version.strip()
    return pins


def test_every_ocr_package_is_pinned_exactly() -> None:
    pins = _pins()
    assert {name: pins.get(name) for name in OCR_PINS} == OCR_PINS


def test_opencv_builds_agree_and_numpy_stays_on_the_lock() -> None:
    pins = _pins()
    assert pins["opencv-python"] == pins["opencv-python-headless"]
    assert pins["numpy"] == "1.26.4"


def test_unlimited_ocr_installs_its_tokenizer_and_every_imported_module() -> None:
    # The entry once listed only the weights, config and two modeling files:
    # the tokenizer failed ("not a string") and the model code's imports of
    # configuration_deepseek_v2, deepencoder and conversation could not resolve.
    import json
    from pathlib import Path

    catalog = json.loads(
        (Path(__file__).resolve().parents[3] / "core/registry/catalog.json").read_text(
            "utf-8"
        )
    )
    items = (
        catalog
        if isinstance(catalog, list)
        else catalog.get("models", catalog.get("entries"))
    )
    entry = next(item for item in items if item["id"] == "unlimited-ocr-3b")
    files = {f["path"]: f["sha256"] for f in entry["weights"]["files"]}
    required = {
        "tokenizer.json",
        "tokenizer_config.json",
        "special_tokens_map.json",
        "processor_config.json",
        "modeling_unlimitedocr.py",
        "modeling_deepseekv2.py",
        "configuration_deepseek_v2.py",
        "deepencoder.py",
        "conversation.py",
    }
    assert required <= set(files)
    assert all(
        len(files[name]) == 64 and set(files[name]) != {"0"} for name in required
    )


def test_unlimited_ocr_runtime_packages_are_pinned() -> None:
    pins = _pins()
    assert {name: pins.get(name) for name in ("matplotlib", "einops", "easydict")} == {
        "matplotlib": "3.10.3",
        "einops": "0.8.1",
        "easydict": "1.13",
    }


def test_torch_is_not_part_of_the_runtime_requirements() -> None:
    # torch comes only from each target's hash-verified wheels.
    assert not {"torch", "torchvision", "torchaudio"} & set(_pins())
