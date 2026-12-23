# KV-cache trial preflight

## Host on 2026-12-19

The reference GPU is an NVIDIA GeForce RTX 3080 Ti Laptop GPU with 16,384 MiB VRAM. The installed Ollama client reports 0.32.15, matching the installer floor. The Startup shortcut targets `ollama app.exe`, consistent with tray startup. No running server version could be confirmed. Local SHA-256 values below identify installed tag manifests. They were not independently confirmed by a live server.

| Job from the [acceptance map](../../../../../reference/model-acceptance.md) | Tag | Manifest SHA-256 |
|---|---|---|
| 12 and 16 GB agentic default | gemma4:12b | 4eb23ef187e2c5462566d6a1d3bbbc2f1346d0b4327cbb66d58fffbcc9b2b05c |
| 16 GB coding fallback | gpt-oss:20b | 17052f91a42e97930aa6e28a6c6c06a983e6a58dbb00434885a0cf5313e376f7 |

## Preconditions

- "`/api/ps` on 11434 lists no loaded model" remains unverified. Numeric loopback GET requests to /api/ps, /api/tags and /api/version timed out. The client also reported no connection. An unreachable endpoint cannot prove an empty roster.
- "`nvidia-smi --query-compute-apps=pid,used_memory --format=csv` lists no other process" held at the observation instant. The output contained only column headers.
- "no pull is in progress" remains unconfirmed. No Ollama process was listed at the inventory instant.
- "a SHA-256 manifest of the model directory is taken before the trial and compared after it" was not reached. The two individual manifest hashes are insufficient for this check.

## Stop

Preflight HOLD. No trial instance started, no launcher ran and no model download, cache allocation, pilot or GPU benchmark occurred. The previous 128K metadata cannot establish long-context retrieval quality. No scored protocol was frozen.

Before a new attempt confirm the default service is reachable and idle, capture the complete directory manifest and isolate the trial server at 127.0.0.1:11500. Verify each applied cache type using allocation logs and directional VRAM change at 32K. Freeze identical planted facts at three depths, the passing golden roster and full-offload options for 32K and 128K after timing a pilot within the three-hour cap. Retain the thresholds and repeat order in the [plan](../../plans/v2.21.5-adoption-efficiency-clipy-infinitary.md).
