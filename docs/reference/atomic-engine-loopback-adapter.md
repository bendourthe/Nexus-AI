# atomic-engine loopback adapter (user-managed MoE offloading recipe)

*v2.21.8 Phase 1 (A2). Documents how a user who already runs [`AtomicBot-ai/atomic-engine`](https://github.com/AtomicBot-ai/atomic-engine) locally can register its OpenAI-compatible loopback server through [`LocalAdapterRegistry`](../../modules/coding/llm/LocalAdapterRegistry.ts). This page does **not** bundle `atomic-engine`, does not install C++ or CUDA build toolchains, does not open the extreme-low-bit or patient-tier gates, and does not add any catalog entry.*

Nexus talks to local runtimes through [`LocalAdapterRegistry`](../../modules/coding/llm/LocalAdapterRegistry.ts). Ollama and LM Studio ship as built-in manifests. Any other OpenAI-compatible or Ollama-native server on **this machine** is a user-registered `nexus.llm.localAdapters` entry. You start `atomic-engine` yourself and register its loopback endpoint; Nexus never bundles, downloads, or auto-starts the binary.

The same loopback guard used by the llama.cpp and Muse Inference recipes ([`loopback.ts`](../../modules/coding/llm/loopback.ts)) rejects any non-loopback `endpoint` with an error citing the `AGENTS.md` MCP Registry Policy. Since `v2.21.7`, the shared OpenAI loopback wire helper ([`openAiWire.ts`](../../modules/coding/llm/openAiWire.ts)) also guards client overrides and normalizes OpenAI Chat Completions responses across `LocalAdapterRegistry`, `LmStudioClient`, and `headlessOpenAiClient`.

**Support tier**: the adapter registry is `supported`. Live chat against `atomic-engine` is `internal-compatible` (`not proven here`). See [evidence-and-support-tiers.md](../archive/v1/v1.4/development/evidence-and-support-tiers.md). Source comparison: [v2.21.8 comparison](../releases/v2/v2.21/comparisons/v2.21.8-comparison-personaplex-atomic-hy41-fcc-stemfission.md).

## What this recipe is not

- **Not a bundled runtime.** Nexus does not bundle `atomic-engine` binaries, does not install Visual Studio Build Tools or the CUDA Toolkit, and never executes `START-HERE.bat` or `setup.sh`.
- **Not an extreme-low-bit or patient-tier enablement.** Nexus does not admit `AD-IQ2_XS` or other extreme-low-bit quants into `core/registry/catalog.json`, and keeps [`patientTier.ts`](../../core/registry/patientTier.ts) (`nexus.llm.patientTier.enabled` default `false`) and [`extremeLowBit.ts`](../../core/registry/extremeLowBit.ts) gates closed.
- **Not an outbound path.** Binding `--host 0.0.0.0` or pointing at a LAN or remote HTTPS host is rejected at registration by `LocalAdapterRegistry`. Bind loopback (`127.0.0.1`) only.

Sibling recipes: [llamacpp-loopback-adapter.md](./llamacpp-loopback-adapter.md) and [muse-inference-loopback-adapter.md](../guides/muse-inference-loopback-adapter.md). ADR: [0019-local-adapter-registry.md](../adr/0019-local-adapter-registry.md). Canonical example file: [examples/atomic-engine-loopback-adapter.json](./examples/atomic-engine-loopback-adapter.json).

## 1. Start atomic-engine on loopback (you own this process)

`atomic-engine` supports Windows 11 (NVIDIA CUDA), Linux (CUDA/ROCm), and macOS (Apple Metal), and serves OpenAI-compatible Chat Completions at `http://127.0.0.1:8080/v1`. Consult the upstream `AtomicBot-ai/atomic-engine` documentation for your platform's build and launch flags.

Operational notes to keep in mind before connecting Nexus:

- **Bind loopback only (`127.0.0.1`)**: never start `atomic-engine` with `--host 0.0.0.0` or expose it on a LAN interface.
- **Local unauthenticated port**: localhost port `8080` is unauthenticated to other local processes running on the same machine. Treat the port as shared-host accessible and shut the server down when not in use.
- **Single-request concurrency (`qwen4-poly`)**: `qwen4-poly` serves one request at a time; concurrent background requests from other clients will queue or stall behind an active generation.
- **MICRO expert-skipping**: `atomic-engine`'s MICRO expert-skipping optimization can alter model outputs compared to full-precision or unskipped runs. Validate output quality on your own coding or chat prompts before relying on it.

Confirm the server locally before registering it: `GET http://127.0.0.1:8080/v1/models` should list the loaded model.

## 2. Register the adapter (manifest lives in settings)

The registry consumes `{ name, protocol, endpoint, label?, capabilities? }`. Set `protocol` to `"openai"` and `endpoint` to `"http://127.0.0.1:8080"` (without a trailing `/v1`, because the OpenAI client appends `/v1/chat/completions`).

Canonical example (also at [examples/atomic-engine-loopback-adapter.json](./examples/atomic-engine-loopback-adapter.json)):

```json
{
  "name": "atomic-engine",
  "label": "AtomicBot atomic-engine (loopback)",
  "protocol": "openai",
  "endpoint": "http://127.0.0.1:8080",
  "capabilities": { "chat": true }
}
```

### Desktop (`~/.nexus/settings.json`)

Add the manifest to `nexus.llm.localAdapters` and select `"atomic-engine"` as `nexus.llm.backend`. Invalid or non-loopback entries are skipped with a warning and never abort startup.

```json
{
  "nexus.llm.backend": "atomic-engine",
  "nexus.llm.localAdapters": [
    {
      "name": "atomic-engine",
      "label": "AtomicBot atomic-engine (loopback)",
      "protocol": "openai",
      "endpoint": "http://127.0.0.1:8080",
      "capabilities": { "chat": true }
    }
  ]
}
```

### VS Code / Cursor (`nexus.llm.localAdapters`)

Add the same object to the contributed `nexus.llm.localAdapters` setting and set `nexus.llm.backend` to `"atomic-engine"`, then restart the desktop sidecar or reload the VS Code window so the registry rebuilds.

## 3. What Nexus rejects

`validateLocalAdapterManifest` (backed by [`isLoopbackEndpoint`](../../modules/coding/llm/loopback.ts)) fails closed on any non-loopback or non-HTTP endpoint and cites the `AGENTS.md` MCP Registry Policy:

- `http://0.0.0.0:8080` (wildcard bind, rejected)
- `http://192.168.1.50:8080` (LAN address, rejected)
- `https://api.example.com` (remote host, rejected)
- `file:///etc/passwd` (non-HTTP scheme, rejected)

There is no settings flag that weakens or bypasses this check.
