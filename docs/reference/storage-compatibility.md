# Legacy Compatibility

## Storage

Application data uses `~/.nexus/`; the separate Hub catalog uses `~/.nexus-ai/catalog/`. Workspace caches use `.nexus/`, with documented purpose-specific outputs such as `.nexus-output/`. The historical storage callers already use these locations. Remaining `.gemma-code` references serve explicit migration, diagnostics, ignore rules, secret protection and compatibility tests.

The TypeScript [filesystem import helper](../../core/storage/StorageMigration.ts) and its [Python counterpart](../../scripts/installer/src/nexus_installer/engine/storage_migration.py) are deliberately retained APIs. Neither is wired into current application startup. They are separate from SQLite schema migrations. On Windows an explicit import copies eligible legacy files and preserves the old directory; retry with an existing canonical directory leaves its newer data unchanged. The existing POSIX copy/symlink behavior is retained.

Removal requires a supported-upgrade policy and evidence that supported legacy states no longer need import. No removal release is currently declared. Legacy data is not a cleanup target merely because the new directory exists. [Doctor](cli/doctor.md) inventories state without changing it; an old directory or historical marker does not prove a complete or current copy.

## Settings

[SettingsCompat](../../modules/coding/config/SettingsCompat.ts) retains the 65 aliases in [the key map](../../modules/coding/config/settingsKeyMap.ts). Canonical explicit workspace-folder, workspace and user values take precedence, followed by explicit legacy values and then the caller's fallback. Schema defaults do not hide an explicit legacy value. Each legacy key warns once per shim session.

All 58 retained legacy Settings UI properties name their mapped canonical key and explain that the alias remains supported for compatibility. Obsolete v1.1/v1.2 removal promises have been removed. Existing property names, types, defaults and alias mappings are unchanged. Some mapped canonical names are runtime configuration keys without a separate manifest Settings UI entry; this work does not introduce new settings to expose them.

## Secret Protection

Canonical `.nexus/mcp.json` protection also applies to the legacy `.gemma-code/mcp.json` directory alias, including nested and Windows-separated paths. Classification checks the original path as well, preserving explicit user deny patterns. This does not move or rewrite files. Runtime guards protect `read_file`; the optional repository hook gates Bash, Write and Edit. Both matchers retain the same generated secret-pattern list.
