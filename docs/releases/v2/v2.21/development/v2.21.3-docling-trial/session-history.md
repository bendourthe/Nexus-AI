# Document trial history

## Protocol integrity

The frozen Windows input used CRLF and SHA-256 `c6b24dd7a4417ac40ffd183cdaeef920baac9b7ae8b108d4873704e0a6814596`. Git normalizes the same 169 line endings to LF in the stored protocol, with SHA-256 `8ec7dfba91a446a5730603b0a68dc78334743c49628250afd789bffe6bc0bfab`. Restoring CRLF reproduces the frozen bytes. The staged measurements and all four ground-truth files matched the original bytes without conversion.

## Run observations

2026-12-20. Verified the seven pinned inputs, installed hash-checked wheels in an isolated Windows environment and froze the [protocol](protocol.md) in both drafts. Generated four synthetic pages and ran the Nexus RapidOCR engine followed by Granite on CUDA and CPU. The [result](outcome.md) is below bar for invoice recall and column order. Rechecked the raw outputs against both saved copies, recomputed table cells independently and confirmed all process exit codes were zero. The first monitor setup stopped before inference while waiting for idle GPU samples. The successful run waited for five timestamped readings. The trial finished inside two hours. The measured free-space decrease was about 9 GB, with no continuous peak-disk measurement. No product code or CI change. Automatic approval review rejected temporary environment cleanup. The phase commit remains open.

2026-12-19. Inspected the official model card, file metadata, existing OCR requirements and prior bake-off. The [preflight](protocol.md) identified missing configuration digests before downloads. No installed environment changed. Independent verification, model row reconciliation and a phase commit remain pending. No CI change.
