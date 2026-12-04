# File Memory Compression

Support tier: internal-compatible. Compression uses the selected owned local Coding model and shared embedder. It is opt-in and disabled by default. Installed application and real-model quality qualification remain open.

## Controls

In Coding, open Memory, enable "Compress files into memory", enter a workspace-relative path and select "Compress file". The equivalent command is `/memory-compress path/to/file`. The persistent boolean setting is `nexus.memory.compression.enabled`; normal revision-checked settings changes apply. The command rereads it before work and commit.

Missing path, file or model assets, malformed model output, disabled operation, cancellation and storage failure produce concrete outcomes. Disabled and missing-path requests start no inference or memory initialization. Workspace, secret-path and project deny rules apply before source reads.

## Records

A bounded regular UTF-8 file snapshot becomes at most 32 approximately 2,000-token source chunks, subject to a 10 MiB file cap. Each chunk is embedded independently. Hash-fallback, zero or non-finite vectors are refused. One visible low-trust aggregate and its source/vector children commit together under the canonical memory revision and audit owner. Recompression resets corroboration.

A stale producer, cancellation or failed audit preserves the last committed state. Search uses persisted source vectors and maps results to aggregate ownership. Confirmed Forget removes aggregate and children and invalidates retrieval after commit. Corrupt or incomplete child records fail visibly.

## Evidence

[T034 evidence](../releases/v2/v2.17/development/v2.17.0-memorycompress-evidence.json) records actual SQLite, restart, dense-index controls and shipped sidecar refusal behavior. Numeric vectors and loopback fixtures do not qualify neural quality. [Memory transfer](memory-transfer.md) remains a partial semantic-row format; this page does not claim a complete compression-child backup.
