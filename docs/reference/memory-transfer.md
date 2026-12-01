# Memory Transfer

The live transfer contract is semantic-memory-only. It excludes working state, episodic events and graph entities/relations explicitly. Export never reports those layers as transferred. Existing forensic JSONL helpers remain separate from the validated live format.

## Format Contract

Schema version 1 uses UTF-8 JSON Lines with one header followed by exactly the declared number of semantic rows. The header declares `kind: "nexus-memory-transfer"`, `schemaVersion: 1`, `partial: true`, `includedTiers: ["semantic"]`, `excludedTiers: ["working", "episodic", "graph"]`, `provenanceTrust: "unverified-assertions"`, `vectorEncoding: "float64-le"`, exact `scopeId`, export time, row count and vector dimensions. Unknown fields and unsupported versions are rejected.

Limits are 32 MiB per file, 10,000 rows, 65,536 characters per content field and 65,536 vector dimensions. A row contains its ID, semantic tier, memory type, session ID, text, vector base64 or null, exact scope, lifecycle/source provenance claims, creation/access timestamps, access/corroboration counts and relevance decay. Base64 must be canonical, every Float64 value must remain finite in the current Float32 retrieval representation, and non-null vectors must match the declared dimension. Export refuses a corpus beyond these bounds instead of silently truncating it.

## Mutation Contract

Import validates the entire file before any memory writes. Every row must match the explicit destination scope, and IDs must be unique both in the file and across the destination store. Existing IDs are rejected; import does not overwrite or merge them. Destination vector dimensions must agree. A batch uses the canonical memory transaction/revision/audit owner, checks the captured scope revision, and rolls back all inserts, audit rows and revisions on failure. Retrieval caches are invalidated after commit.

Provenance from a transfer is an unverified historical assertion. Original claims remain archived in the existing source-provenance JSON, so re-export can retain them. Effective imported source provenance is `llm_extracted` with zero confidence; effective lifecycle provenance records the import itself. Imported rows start with one local corroboration, so a claimed count cannot grant fact-tier status. Re-export includes the original count as `claimedCorroborationCount` alongside the current local count. Import does not grant a claim such as `tool_verified` local verification authority. Audit records use the actual import context and current audit time.

## CLI Contract

The live CLI opens the existing canonical `memory.db` under `NEXUS_HOME`, or `~/.nexus` when no explicit CLI home override is set. Import previews by default and requires `--apply` plus ordinary operator confirmation before mutation. `--apply --yes` is the explicit unattended authorization form. Import also requires an explicit destination choice, `--scope <id>` or `--root`, matching the header exactly. A missing database remains an error.

Transfer file paths are confined to the profile's `exports/` directory through the existing symlink-aware path guard. Export creates a private temporary file, flushes it, and publishes a hard link that refuses an existing destination. Mode 0600 applies where honored; Windows inherits the profile directory's access controls. Input bytes are bounded before parsing. No model, inference call, network service or new persistent runtime setting is needed for transfer.

## Qualification

This document freezes the T028 implementation contract before live transfer mutations. Construction and original requirement acceptance remain separate in the release ledger. Evidence must include actual-store round-trip and retrieval after restart, malformed/dimension/duplicate/cross-scope refusal, transaction rollback, provenance handling, path confinement and authorization controls.
