# Python Tests

Every Python test for the local runtimes lives under this folder, one subfolder per runtime:

- `diffusion/`: the image and video diffusion runtime (`runtimes/diffusion/`), including the SANA-Video regressions in `test_sana_video.py`, `test_pipelines_sana.py` and `test_sana_video_size.py`.
- `audio/`: the speech and audio runtime.
- `ocr/`: the document OCR runtime.
- `tuning/`: the fine-tuning runtime.

`tests/python/diffusion/` is the canonical home for diffusion runtime tests. Do not add a co-located `runtimes/diffusion/tests/` folder: the archived v1.1 Phase 13 plan names `runtimes/diffusion/tests/test_sana_video.py`, but that path was never created and is superseded by `tests/python/diffusion/test_sana_video.py` (v2.17.0 NI-13).

## Discovery

CI runs the suite from the repository root:

```bash
python -m pytest tests/python -q
```

`conftest.py` in this folder puts the repository root on `sys.path`, so `runtimes.diffusion.*` imports without an install step. There is no root pytest configuration; the path argument is the discovery root.
