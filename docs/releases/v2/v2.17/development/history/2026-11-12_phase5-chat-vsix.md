# Phase 5 Desktop Chat and VSIX Integration

## Entry

Started November 12, 2026, in Claude Code, on codex/v217-local-agent-completion at e38dadec (the Phase 4 commit), in the same worktree and under the same approvals. This is a non-final phase: one local commit, no push and no remote run.

## Owner Decisions

Three were taken in this session and recorded in [product decisions](../v2.17.0-product-decisions.md): durable sidecar Agents folders (DF-94), re-baselining `package.json` to fix its listing description, and keeping the desktop model card at one action (no Pin control).

## Plan Delta

Each item stayed inside its task's approved scope:

- T055: the commands VS Code generated from the pre-rename container and view IDs were not forwarded; they now are. The listing description no longer claims the shim ends in v1.2.0.
- T056: an artifact form submit or link click navigated the whole app window (the shell has no navigation guard and the CSP sets no form-action); the artifact now keeps both inside itself.
- T057: model titling never ran: `ChatSessionManager.completeOnce` did not exist, so every title was the fallback, and the Chat page never named the model. Rail rows can now move by keyboard.
- T059: the bell's dot showed on the empty state and two components polled the inbox separately.
- T060: search now covers message contents with continuation labels and folder scope, and the Dashboard search reaches the sidecar and opens the exact chat.
- T061: Agents folders moved into the sidecar beside `sessions.json`, with a revision check and a one-time import.
- T062: an inferred reasoning / output split was shown as exact.
- T063: the coding request budget names its categories, and the Coding meter measures the complete request.
- T066: the extension's daemon pipe is never served, so a loopback editor bridge on the existing control surface was added; it is opt-in (`nexus.coding.desktopProxy`) until the proxy panels reach parity.
- T067: the desktop slash list now uses the shared projection; its copy inserted ambiguous text for two skills with one name.

## Troubleshooting

- The sidecar bundle's `better-sqlite3` targets the installer's Node 22.11.0 (ABI 127); harnesses run it on `%LOCALAPPDATA%/Nexus/runtime/node/node.exe`.
- VS Code started as plain Node under `ELECTRON_RUN_AS_NODE=1`; the installed-VSIX checks run with it removed for the child only.
- Killing a headless Edge launcher left its child processes running; 73 were stopped by profile name, and the lesson is in agent memory.
- A real-engine Chat layout harness did not complete (scripted sends did not submit); it produced no evidence and the rendered predicates stay open.

## Out of Scope

Recorded as known gaps: DF-265 (proxy opt-in and panel parity), DF-266 (the pipe transport), DF-267 (Chat request accounting), BG-16 (agentic export), BG-17 (schedules not loaded after a restart), BG-18 (made-up recent projects on the Dashboard) and WN-28 (the CLI token lookup).
