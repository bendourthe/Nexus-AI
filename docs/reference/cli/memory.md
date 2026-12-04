# `nexus memory`

Audit and transfer live memory, or explicitly replay, decay, and compress captured memory snapshots. Output rules: [contract.md](contract.md). These commands do not require a running sidecar. Live audit/export/import use the canonical `memory.db` under `NEXUS_HOME` or the default `~/.nexus` directory.

## Subcommands

- `nexus memory audit [--since <ISO>] [--until <ISO>] [--tier <t>] [--scope <id>] [--session <id>] [--op <op>] [--limit <N>] [--format table|json|jsonl] [--json] [--source <replay.jsonl>]`
- `nexus memory export --out <file> [--scope <id>] [--tier semantic] [--since <ISO>] [--json]`
- `nexus memory import --in <file> (--scope <id> | --root) [--apply [--yes]] [--json]`
- `nexus memory export --source <replay.jsonl> --out <file> [--json]`
- `nexus memory import --replay --in <replay.jsonl> [--out <file>] [--json]`
- `nexus memory decay --now --source <jsonl> [--json]`
- `nexus memory compress --file <path> [--session <id>] [--model <name>] [--dry-run] [--json]`

`--source`, `--since`, `--until`, `--tier`, `--scope`, `--session`, `--op`, `--limit`, `--format`, `--out`, `--in`, `--file`, and `--model` are strings. `--now`, `--dry-run`, `--json`, `--root`, `--replay`, `--apply`, and `--yes` are booleans. `--format` wins over `--json` when they disagree, and the command warns on stderr.

## Live Audit

Audit records persist on the existing memory owner's SQLite connection, in the transaction that writes or deletes a memory. Retrieved memory rows also produce read records; index hydration and aggregate count queries do not represent user reads. Records include the operation time, tier, durable entry identity, available originating session/hook/tool identities, exact storage scope, and a secret-redacted preview of up to 120 characters. Missing historical provenance remains null. Rows are append-only through the audit API and survive memory deletion and restart.

The versioned audit migration uses its own schema marker in the same database. Unsupported versions and unversioned pre-existing audit tables are refused with their data preserved. An audit-insert failure rolls back the associated mutation and revision; a failed audited read returns an error. Querying the audit log does not recursively audit itself.

Without `--scope`, audit returns root records only. A scope ID selects that exact scope, including deleted memories from it. `--tier` accepts `working`, `episodic`, `semantic`, or `graph`; `--op` accepts `read`, `write`, or `delete`. Time bounds are inclusive. Rows retain insertion order, and a positive integer `--limit` caps the filtered result. Explicit `--source` reads a captured JSONL replay instead of opening the live database and applies the same scope/filter validation and preview redaction. It never becomes an automatic fallback when live storage is unavailable.

From a source checkout, run the TypeScript build before using live audit. The CLI uses the existing `MemoryStore` owner and installed native SQLite dependency. A missing database or dependency is an error and does not create an empty profile or start a model. Current-source support is internal-compatible; installed application qualification remains in the release plan.

## Live Transfer

Live transfer is explicitly partial: it includes semantic rows and excludes working, episodic and graph memory. Export defaults to the exact root scope; `--scope` selects one exact project scope. Import requires an explicit matching destination and previews without writes by default. `--apply` requests ordinary interactive confirmation, while `--apply --yes` explicitly authorizes unattended mutation. Existing IDs are rejected rather than overwritten.

The versioned format retains exact Float64 vector bytes and historical provenance claims. Effective imported provenance is unverified with zero confidence, and local corroboration starts at one; the original corroboration count is retained as a claim. Files are bounded, validated before memory writes and confined to the profile's `exports/` directory through the shared symlink-aware path guard. Export refuses to replace an existing file. See [memory-transfer.md](../memory-transfer.md) for the schema, bounds, transaction and trust rules.

Explicit export `--source` and import `--replay` use captured legacy JSONL instead of live memory. Their results declare replay mode. Replay never writes live memory and cannot accept `--apply` or `--yes`.

## JSON shape

`nexus memory audit --json` is JSON Lines, one audit row per line (the same shape as `--format json`). An empty result is an empty stream.

Live `nexus memory export --json` includes `{ "ok": true, "mode": "live", "rowCount": 2, "path": "<absolute>", "partial": true, "includedTiers": ["semantic"], "excludedTiers": ["working", "episodic", "graph"], "scopeId": null }`.

Live `nexus memory import --json` includes `mode`, `dryRun`, `imported`, `previewRows`, `scopeId`, partiality and provenance trust. An authorized one-row import reports `dryRun: false`, `imported: 1`, `skipped: 0` and `errors: 0`; preview reports zero imported rows.

`nexus memory decay --json` is `{ "scanned": 3, "kept": 2, "evicted": [] }`.

`nexus memory compress --json` is `{ "kind": "compressed", "entryId": "<id>", "chunkCount": 1, "model": "gemma4:e4b", "llmCalls": 1 }`.

## Errors

| Condition | stderr | exit |
|---|---|---|
| live memory database missing | `live memory database not found` | 2 |
| invalid audit tier, operation, limit, scope, time range, or format | `nexus memory audit:` with validation details | 2 |
| source or `--in` or `--file` path missing | `not found` | 2 |
| unparseable `--since` | `unparseable --since` | 2 |
| missing transfer file flag | `explicit file path` | 2 |
| transfer file outside the exports root, including symlink escape | `path traversal guard` | 2 |
| invalid schema, scope, dimension, duplicate ID, or over-limit transfer | memory transfer validation error | 2 |
| export destination already exists | `EEXIST` | 2 |
| live import lacks an explicit destination or mutation authorization form | destination or confirmation error | 2 |
| `nexus memory decay` without `--now` | `--now is required` | 2 |
| `nexus memory compress` failure other than dry-run | kind and message | 1 |
| unknown `nexus memory` subcommand | `unknown subcommand` | 2 |
