# TripoSplat Inference Modules

`model.py` and `triposplat.py` are the official inference code of [VAST-AI-Research/TripoSplat](https://github.com/VAST-AI-Research/TripoSplat) at commit `d8db9e018b413dd9c4a9fe22463781bf98e8e68d`, checked against the upstream git blob ids before copying. `runtimes/diffusion/pipelines/splat_triposplat.py` is the only importer.

## License

MIT, Copyright (c) 2026 VAST, reproduced in [LICENSE](LICENSE).

## Review

- Weights load only through `safetensors.torch.load_file`; there is no pickle, network, subprocess or dynamic code execution.
- Imports: numpy, torch, torchvision, safetensors, pillow and tqdm, all already in the media runtime.

## Changes From Upstream

- `triposplat.py`: `from model import (` becomes `from .model import (`, so the generic module name `model` cannot resolve to another module on `sys.path`.
- `model.py`: the deferred `from triposplat import _build_gaussians` becomes `from .triposplat import _build_gaussians`, for the same reason.
- `__init__.py` is a Nexus package marker.

## Left Out

- `run_example.py`, `run_gradio.py`, `README.md`, `.gitignore` and `static/`: examples, a web demo, documentation images and a standalone viewer.

[vendor-manifest.json](vendor-manifest.json) records the git blob id and the upstream and vendored sha256 of every file. A test fails if a vendored file no longer matches it.
