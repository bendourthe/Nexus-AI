# Nexus Coding module

Per the v1.0.0 cycle plan ([../../docs/versions/v1/v1.0.0/plans/phase-02-rebrand-and-core-extraction.md](../../docs/archive/v1/v1.0/plans/phase-02-rebrand-and-core-extraction.md) sub-task 2.3), the Agentic AI Coding pillar of Nexus is hosted here.

**Current state (v2.17.0):** the engine lives here. The v2.17.0 relocation (T052) moved the last two engine sub-trees, `src/storage/` and `src/tools/`, into this module; the two SQLite helpers that the Chat pillar also uses (`sqliteFts`, `embeddingUtils`) and the permission helper behind `dbPermissions` moved into [`../../core/storage/`](../../core/storage/) so no pillar imports another. `core/**` may not import from `modules/**`.

Only the VS Code host adapters remain under [`../../src/`](../../src/): `extension.ts` (the `main` entry in `package.json`), `activation/`, `desktop/` and the webview `panels/`.

```
modules/coding/
  agents/  autonomy/  browser/  chat/  commands/  config/  documents/
  evaluation/  guardrails/  llm/  mcp/  observability/  orchestration/
  routing/  runtime/  sandbox/  security/  skilloptimizer/  skills/
  storage/        (from src/storage/, v2.17.0)
  tools/          (from src/tools/, v2.17.0)
  utils/
```

The shared-core surfaces (ModelRegistry, MemoryHub, TelemetryBus, SkillCatalog) live alongside this module under [`../../core/`](../../core/) and are consumed by every pillar.
