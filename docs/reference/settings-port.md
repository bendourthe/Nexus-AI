# Persistent Settings

The desktop sidecar uses `SqliteSettingsStore` in `modules/coding/storage/` as the canonical settings owner. Its database is `~/.nexus/settings.sqlite`; `createSettingsRuntime` exposes the same rows through the existing asynchronous settings adapter and the synchronous, revisioned extension bridge. Connections are opened and closed per short runtime operation, and reads do not use a separate value cache. This source implementation is internal-compatible; installed application and extension qualification remain OPEN.

## Migration

The first successful opening validates the legacy `~/.nexus/settings.json` object and copies valid `nexus.*` entries into `app_settings` without overwriting existing SQLite values. The migration marker and copied rows commit together. The original JSON file is retained byte-for-byte, including unrelated keys. A missing source is marked once, so deleting a setting does not resurrect it from an old JSON file. Malformed JSON, invalid known values or a newer unsupported database schema produce an actionable unavailable error; the owner does not report a memory-only save as durable success.

## Contract

`settings.get` accepts `{ key }` and returns `{ key, exists, value, revision }`. A missing value returns `exists: false` and `value: null`; stored null returns `exists: true`. Only valid `nexus.*` keys are allowed. The serving token remains behind the dedicated Local API controls and cannot be read or replaced through these generic public methods.

`settings.set` requires `{ key, value, expectedRevision }`. Values must be finite JSON data, with no undefined fields, cycles, sparse arrays, accessors or unsupported objects. The existing diffusion tier override accepts null or an existing diffusion tier, and model pins accept unique nonempty model identifiers. This contract adds no model admissions, default changes or runtime setting keys.

A successful change returns `state: "saved"` and the committed read fields. Structural equality returns `state: "unchanged"` without changing the row timestamp or revision. A stale revision returns `state: "conflict"`, the currently committed value and an instruction to reload before retrying. Revision checks and writes use one immediate SQLite transaction; failed transactions leave the value and revision intact. A real SQLite lock produces an actionable busy error with code `-32030` instead of a save acknowledgement. Revisions cover the store, so an independent committed settings write can require a refresh even when it changes another key.

## Qualification

T021 establishes the prerequisite storage and typed IPC controls. It does not accept the later hardware override forms, Keep Loaded controls, pin eviction behavior, settings routes or installed extension activation. Their original implementation and qualification owners remain accountable. The existing data-transfer category still references legacy JSON; T086 must export and restore the canonical settings through a consistent owner snapshot rather than treating the old file as current settings. Final artifact qualification remains with T131.
