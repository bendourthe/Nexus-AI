# muse-inference loopback adapter (user-managed recipe)

*v2.21.7 Phase 1 (`T002`). **Platform gate**: `muse-inference` supports only **macOS 26.2+ (Apple Silicon)** and **Linux (NVIDIA CUDA 13.2 or AMD ROCm 10.0)**; **Windows x64 is unsupported**. Nexus talks to a user-started `muse-inference serve` process solely over localhost through [`LocalAdapterRegistry`](../../modules/coding/llm/LocalAdapterRegistry.ts).*

**Support tier**: the adapter registry is `supported`. Live chat against a user-started `muse-inference serve` instance is `internal-compatible` (`not proven here`). See [evidence-and-support-tiers.md](../archive/v1/v1.4/development/evidence-and-support-tiers.md) and the source comparison [v2.21.7-comparison-muse-inference-flito-caramel2.md](../releases/v2/v2.21/comparisons/v2.21.7-comparison-muse-inference-flito-caramel2.md).

## What this recipe is not

- **Not a bundled runtime or installer payload.** Nexus never bundles `muse-inference`, ExecuTorch, or third-party agent launchers, and never auto-installs or pulls model weights for you.
- **Not an outbound network path.** Any non-loopback endpoint (`0.0.0.0`, LAN IP, remote `https://`, or non-HTTP scheme such as `file://`) is rejected by `LocalAdapterRegistry` citing the `AGENTS.md` MCP Registry Policy.
- **Not a replacement for `v2.21.6` or `DF-43`.** Registering a loopback adapter does not substitute for `v2.21.6`'s Ollama Glimmer 1.5 GGUF trial and does not lift the `DF-43` vision hold (`vision` remains omitted / `false`).

Canonical example file: [examples/muse-inference-loopback-adapter.json](./examples/muse-inference-loopback-adapter.json). Sibling recipe: [llamacpp-loopback-adapter.md](./llamacpp-loopback-adapter.md).

## 1. Run `muse-inference serve` on loopback (you own this process)

Install and manage `muse-inference` yourself on a supported macOS 26.2+ Apple Silicon or Linux CUDA/ROCm host. Nexus intentionally omits unpinned `uv pip install` or `muse-inference pull` commands against mutable `main`.

Important safety notes before starting the server:

- **Pin or verify local exports.** Upstream `models.yaml` pulls Glimmer 1.5 from mutable `revision: main` without a `sha256` pin. Prefer local verified exports passed explicitly with `--model /path/to/verified-export`.
- **Do not use `muse-inference launch`.** That subcommand mutates `~/.pi/agent/extensions/` symlinks and injects placeholder API keys into third-party agent configs. Use `muse-inference serve` on loopback only.
- **Loopback is unauthenticated on the local host.** `http://127.0.0.1:8000` is reachable by other local processes running on the same machine; bind loopback only and never bind `0.0.0.0`.

Confirm the server before registering it: `GET http://127.0.0.1:8000/v1/models` must return HTTP 200 with a JSON object containing a `data` array of loaded models.

## 2. Register the adapter (`nexus.llm.localAdapters`)

The registry consumes `{ name, protocol, endpoint, label?, capabilities? }`. Use `protocol: "openai"` and `endpoint: "http://127.0.0.1:8000"` (without a trailing `/v1`, because the OpenAI client appends `/v1/chat/completions` and `/v1/models`).

Canonical example ([examples/muse-inference-loopback-adapter.json](./examples/muse-inference-loopback-adapter.json)):

```json
{
  "name": "muse-inference",
  "label": "Meta muse-inference (loopback)",
  "protocol": "openai",
  "endpoint": "http://127.0.0.1:8000",
  "capabilities": { "chat": true }
}
```

### Desktop (`~/.nexus/settings.json`) and VS Code (`nexus.llm.localAdapters`)

Add the manifest to `nexus.llm.localAdapters` and set `nexus.llm.backend` to `"muse-inference"`, then restart the desktop sidecar or reload the VS Code window:

```json
{
  "nexus.llm.backend": "muse-inference",
  "nexus.llm.localAdapters": [
    {
      "name": "muse-inference",
      "label": "Meta muse-inference (loopback)",
      "protocol": "openai",
      "endpoint": "http://127.0.0.1:8000",
      "capabilities": { "chat": true }
    }
  ]
}
```

## 3. What Nexus rejects

`validateLocalAdapterManifest` and `LocalAdapterRegistry.createClient()` enforce [`isLoopbackEndpoint`](../../modules/coding/llm/loopback.ts) and reject any non-loopback or non-HTTP endpoint citing the `AGENTS.md` MCP Registry Policy:

- `http://0.0.0.0:8000` (wildcard bind, rejected)
- `http://192.168.1.50:8000` (LAN address, rejected)
- `https://api.example.com` (remote host, rejected)
- `file:///etc/passwd` (non-HTTP scheme, rejected)
