# LongCat Avatar Inference Modules

These modules are the avatar inference path of [meituan-longcat/LongCat-Video](https://github.com/meituan-longcat/LongCat-Video) at commit `58eb336edc5c8c63389838727e40b8c18434e54e`, copied from the canonical upstream blobs after a byte-level review. `runtimes/diffusion/pipelines/longcat_avatar.py` is the only importer.

## License

- Upstream license: MIT, Copyright (c) 2025 Meituan, reproduced in [LICENSE](LICENSE).
- `longcat_video/modules/autoencoder_kl_wan.py` and `longcat_video/modules/scheduling_flow_match_euler_discrete.py` keep their Apache-2.0 headers.

## Changes From Upstream

- `audio_process/wav2vec2.py`: `torch.load` passes `weights_only=True`, so a checkpoint cannot run code while loading.
- `audio_process/__init__.py`: Whisper and its feature extractor load local files only, and Whisper loads safetensors only.
- `audio_process/torch_utils.py`: the `ffprobe` and `ffmpeg` subprocess helpers and the `subprocess` import are removed; the runtime writes the MP4 and muxes the audio itself.

## Left Out

- `utils/prompt_enhancer.py`: a remote prompt-service client (`openai` import, API key); nothing on the avatar path imports it.
- `pipeline_longcat_video.py` and `modules/longcat_video_dit.py`: the non-avatar pipeline and model.
- `run_demo_avatar_single_audio_to_video.py`: the multi-GPU demo, replaced by the runtime loader.

[vendor-manifest.json](vendor-manifest.json) records the upstream and vendored sha256 of every file. A test fails if a vendored file no longer matches it.
