# Durable Transcripts

`ChatExplorerStore` owns the Chat pillar's existing `chat_chat_messages` table and its revisioned transcript port. T022 establishes the revision owner; T035 connects production compaction and undo. Evidence is internal-compatible. Search, summary quality and installed Chat qualification remain with their designated owners.

## Ownership

Every transcript read returns its messages and an owner containing the chat, root, parent chat, parent split message, continuation ID, active family leaf, family revision and transcript revision. A continuation ID is assigned once when a chat is created or an older schema is migrated. A current database with a missing continuation identity is refused rather than assigned a replacement. Existing parent chains, depth and branch-point ownership are verified before a mutation.

Message writes advance the transcript revision. Switching the active leaf or creating a branch advances the family's revision, so switching away and back cannot revive an old turn's owner. Append and replacement accept an expected owner; a mismatch returns `state: "conflict"` with the current committed transcript. No stale mutation is applied. The legacy single-message API advances revisions too. Native or owned-stream rows require an expected owner and use the same compare-and-swap path; omitting that owner is refused.

## Transactions

`chat.transcript.read`, `chat.transcript.append`, `chat.transcript.replace` and `chat.transcript.undo` expose typed public sidecar methods. Replacement commits a snapshot, replacement messages, message count and revision in one immediate SQLite transaction. Snapshot rows retain the full stored message metadata. A real SQLite failure rolls back all of those changes. Busy or unavailable storage reports code `-32031` and instructs the caller to reload and retry.

The transcript read exposes `undoSnapshotId` only for an unused snapshot that still matches the current revision and family ownership. Undo remains available after restart and advances the revision when committed. Undo cannot overwrite a newer append or be replayed twice. Replacement and undo preserve existing branch-point messages unchanged; removing or changing a branch point is refused. Branch copying retains stored native history and message metadata while assigning message IDs belonging to the new chat.

## Compaction Controls

Chat compaction awaits pending saves and refuses streaming or unsaved differences. It reads the durable owner and replaces rows through the revision-checked port. Only committed rows appear in the UI. Recent messages retain full metadata. An in-progress mutation blocks another send or compaction for that chat. Restart hydration reads durable undo eligibility.

Committed replacement and undo refresh live Chat sessions and retire older streams. The next provider request reloads durable rows even without a submitted user-message ID. Undo cannot overwrite a newer append, changed family or spent snapshot. Branch anchors must remain unchanged.

The existing summary contains only an earlier-turn count. Useful bounded summarization remains mandatory under BG-15/T117; persistence evidence does not qualify context retention.

## Native History

Optional `nativeHistory` holds complete native message groups. Storage validates roles, IDs, tool names, JSON arguments and matching results before writing. Duplicate, missing, interleaved or orphaned tool groups are refused. The shared validator also runs at the existing coding provider-conversion boundary. Native payloads are bounded to one MiB, recognized secrets are redacted, and the redacted structure is validated again. Legacy text rows remain text rows; this port does not invent native history for them or enable a new OpenAI-compatible history converter.

## Active Turns

The desktop Chat manager captures the durable owner when a turn starts and includes that owner in stream frames and the final response. Its final-state check detects a replaced transcript. The client rejects changing ownership between frames or a mismatched final batch. The Chat page retains stable message IDs, serializes pending saves and passes the captured owner when saving the final reply. A stale reply write reports code `-32032` and remains unsaved. The next turn reads the durable replacement instead of continuing from the manager's stale in-memory history. Notices after a user message, such as visual-budget guidance, can remain in that turn; an already answered native or owned stream turn is refused before another provider call.

## Qualification

Local tests exercise actual SQLite files, independent connections, transaction failures, branch anchors, persisted snapshots and the actual Chat manager. Public RPC probes exercise a rebuilt sidecar across process restart. [T035 evidence](../releases/v2/v2.17/development/v2.17.0-compaction-evidence.json) records production component controls and 20 public RPCs across restart, with exact provider requests before/after undo. T035 establishes durable compaction UI integration; T060 owns branch-aware search, T033 owns bounded native Coding resume and its conditional backend compatibility work, and T057 owns remaining Chat integration. Original qualification remains with T112/T117, and final artifact acceptance remains with T131. Native application UI and real-model journeys are not proven by the port tests.
