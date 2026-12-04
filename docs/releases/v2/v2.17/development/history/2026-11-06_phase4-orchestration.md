# Phase 4 Orchestration, Hub, Graph and Residency

## Entry

Started November 6, 2026 (America/Los_Angeles), on codex/v217-local-agent-completion at bb6b660bf71cf04d8eacf33b506d9a5d5c9ce18f. This is a non-final phase of the approved full run. Existing worktrees and all unrelated edits remain in place; no remote publication occurs at this phase boundary.

## Queue assessment

The installed source helper C:/Users/bdour/.nexus-hub/src/scripts/enumerate_plan_queue.py --root . --json returned exit 0. Its full output is retained in the private phase4-queue.json receipt. It found only v2.16.1 release-completion (in progress, 11 construction tasks checked, published, closeout pending) and v2.17.0 local-product-completion (in progress, 36/131 construction tasks checked). No unreadable or undeclared-status plans were reported.

v2.16.1 has ordering impact on publication and shared closeout metadata, including docs/todos.md, docs/DEVLOG.md, the active/archived release ledgers and integration/release records. Its literal source paths scripts/extract-release-notes.mjs and .github/workflows/release.yml are not phase 4 implementation targets. No phase 4 task depends on a new v2.16 source change; approved T002/T004/T021 dependencies are already implemented and locally committed. Native acceptance still flags T007/T014/T026 and global gates. These remain explicit unresolved predicates, not authorization to alter otherwise-correct source for credit.

Recommendation: continue v2.17 phase 4 implementation serially in this existing isolated worktree, reconcile the v2.16 native closeout before publication, then perform the final integrated release gate. There are no eligible parallel plans: v2.16 closeout shares coordinator-owned records and has an unresolved native compatibility prerequisite. Compatibility beyond these two enumerated plans is not asserted. Impact judgment: phase 4 repairs actual skill, process, graph and scheduler boundaries used by local coding; that user impact supports continuing implementation while closeout remains independently tracked. No renumbering, scope changes or speed claim.

## Model preflight

The phase records frontier/max. Retain that recommendation; no supported host model enumeration/switch action is exposed. Continue on the current model without a silent downgrade. Verification has high edge-case density: redirect/link traversal, concurrent catalog and session revisions, child-process cancellation, native watchers and durable model residency. Original installed/hardware predicates stay OPEN until their designated observation.

## Plan delta

Entry assessment: Incomplete implementation, consistent with the approved plan. T037's initial-host-only redirect check, link-following lexical destination guard, non-atomic writes and Hub-only skills list require bounded corrections in the named installer/CLI owners. Source assessment is not acceptance. Additional findings and the phase gate will be recorded here as implemented.

Deltas found during implementation, each kept inside the approved task scope:

- T052: the original DF-206 row put `src/storage` into `core/storage`, but those files import Coding modules, so that home would make `core` import `modules`. Storage moved to `modules/coding/storage`; the two SQLite helpers the Chat pillar also uses moved to `core/storage`, and the chmod helper was split (core function, Coding wrapper with its logger). Panels, activation, desktop helpers and `extension.ts` stay under `src` as VS Code host adapters.
- T052: the relocation broke three silent paths that no compiler sees: the CLI's compiled `MemoryStore` path, the registry AST audit's handler folder (it skipped silently), and the frozen embedding-evaluation source loader (a moved file raised ENOENT before its Git fallback). All three were fixed at the root; the evaluation loader now reads every pinned source in one batched Git process.
- T053: depended on T052 for its owner path, so it was ticked after the relocation. Token claims in the five-step workload are relabeled as a UTF-8 byte proxy; real counters stay open.
- T051 DF-25: counting only the pass-state continue meant the budget could never trip. Unparsable-only turns now count in both channels; a final answer does not.
- T051 DF-84: no agent image or video tool existed. An opt-in desktop `generate_image` was built (off by default, CONFIRM tier); `generate_video` and every live GPU run stay open. The extension has no diffusion runtime, so it registers no handler.
- T051 DF-174: the `StreamingPipeline` stream path never runs in production, so the keep-alive resolver now feeds both agent loops. The extension Models tab was unwired and is now live; a desktop pin control would change the recorded one-action card design and is left as an open product decision.
- Phase rules: `sandbox.yml` and `nightly.yml` path edits made for the relocation were reverted from this non-final phase and handed to the final pipeline reconciliation (T126).

## Session 2026-11-12

Continued in Claude Code after the Codex session reached its usage limit; same worktree, branch and approvals. Completed T040-T054. Gate before the move: root suite 7177 of 7223 passed with 12 known failures; desktop 2656 of 2659. After the phase: root 7205 of 7248, with every remaining failure already failing before the phase; desktop 2668 of 2671. One local phase commit, with the private console-window fix kept out of it hunk by hunk. Evidence: [phase 4 summary](../v2.17.0-phase4-evidence.md).
