# LTX-2 preflight 1

## Windows host on 2026-12-19

The 16 GB tier lists `wan2.1-t2v-1.3b` as its default in the [job map](../../../../../reference/model-acceptance.md). This trial targets synchronized sound. The [official card](https://huggingface.co/Lightricks/LTX-2) and [file listing](https://huggingface.co/Lightricks/LTX-2/tree/main) identify `ltx-2-19b-distilled.safetensors` at 43.3 GB. That checkpoint alone exceeds the shared 40 GB download cap and available storage. The FP8 variant at 27.1 GB leaves less than 0.6 GB for additional components and scratch files. No alternative loader or component bundle is qualified.

PowerShell Get-PSDrive reported 27,671,113,728 free bytes on C. Win32_OperatingSystem reported 8,849,276 KiB of available RAM. The nvidia-smi inventory showed 16,173 MiB free of 16,384 MiB on an NVIDIA GeForce RTX 3080 Ti Laptop GPU. These are preflight readings only.

## Stop

HOLD before setup. No artifact acquired or executed. No verified immutable component set, license clearance, dependency lock, loader review, offline proof or reviewer booking. The 80 GB additional disk and three-hour shared limits include a 15-minute cleanup reserve. Changing GPU tiers cannot resolve the shared cap. No fallback attempted.
