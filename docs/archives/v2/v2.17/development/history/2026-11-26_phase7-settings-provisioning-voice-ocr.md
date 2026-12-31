# Phase 7 Settings, Provisioning, Voice and OCR

## Entry

Started November 25, 2026, on codex/v217-local-agent-completion at deff0773 (the Phase 6 commit), in the same worktree and under the same approvals, and continued across several sessions until November 26. This is a non-final phase: one local commit, no push and no remote run.

## Owner Decisions

- Application icon, pillar icons, favorite-model removal and the shared extension settings store (November 25), recorded in the product decisions.
- Neutral installer category headings kept (DF-123).
- Docling not adopted, under the run's instruction excluding new model admissions and runtimes.
- Edit-guard diffs that hold only the agent's own changes are accepted after the full diff is shown.

## Plan Delta

Each item stayed inside its task's approved scope:

- T083: custom model specs with unsafe weight paths are refused before any file or network effect.
- T084: the Nexus AI mark is the application icon everywhere.
- T085: the VS Code extension and the desktop share one settings store.
- T086: Save As and Browse go through native dialogs; relative paths are refused.
- T087: the Qwen 3.8 family guard covers every identity field; a model without native tool support is retried without tools; Ollama pulls are verified against the advertised digest.
- T088: dead provisioning code removed; catalog source revisions pinned; placeholder pins refused at payload fetch; a build receipt bundled; the media lock fixed (safetensors, a yanked av).
- T089: the model card grammar reconciled to the v2.4.8 installer-parity decision and measured in a real browser.
- T090: data transfer became a real restore with a capped streaming reader, consistent store snapshots and a journaled swap at the next start.
- T091: host probe tests found and fixed a Linux GPU naming bug; a long Python path no longer overflows the Welcome page.
- T092: hung synthesis is reclaimed; a pinned CPU media target makes voice installable without a GPU target; audio health needs the engine package; stray think closers are dropped; barge-in timing marks; a spoken lead-in lowered medium time to first audio from 4,448 to 3,254 ms (V-1 still fails against 2,000 ms).
- T093: the OCR set is pinned in the managed environment; both `parse_document` hosts use the recorded interpreter; true page totals reach both tools and the desktop; Unlimited-OCR repaired; stderr drained.
- T094: a non-object version reply no longer crashes the Ollama version check.

## Troubleshooting

- Every measured voice turn produced no audio. Cause: `main.ts` dispatches each request with a shallow copy of the handler context, and the voice job registry was created lazily on a copy. Fix: build it in `createHandlerContext`. The same pattern remains for tuning and video enhancement (DF-271).
- After the first hung-synthesis fix, a cold Kokoro load (22 s, longer under GPU contention) was retired as a hang in a loop. Fix: the runtime announces `speak.started` after loading, and the 30 s per-segment bound starts there; the load has its own 120 s bound.
- The first lead-in rule used a backtracking regex that made a long streamed list 15 times slower; it was replaced by a linear check and the latency was measured again.
- Unlimited-OCR failed in four successive ways (missing tokenizer and modules in the catalog, missing runtime packages, a call that did not match the model's API, raw grounding tags in the output); each was fixed in turn. A parse then hung because the OCR client never read the child's stderr; both runtime clients now drain it.
- Hard-linked copies of model files under %TEMP% vanished between runs (very likely the temp-folder cleanup removing old-timestamped files); the isolated model root was moved out of %TEMP%. The original install was untouched.
- Commands that did not start in the worktree were blocked by the console-window guard and were re-run from the worktree.

## Out of Scope

New known gaps: DF-269, DF-270, DF-271, DF-272, DF-273, WN-31, WN-32, WN-33 and WN-34. Four existing ruff findings sit in files this phase does not change.

## Handoff

Next: Phase 8 (T096 onward). Installed and hardware qualification for this phase's work stays with T115 and T120. The reference host's Unlimited-OCR install needs its six missing files before those runs (DF-272).
