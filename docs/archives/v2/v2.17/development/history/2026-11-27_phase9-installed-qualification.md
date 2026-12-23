# Phase 9 Installed, Hardware and Offline Qualification

## Entry

Started November 27, 2026, on codex/v217-local-agent-completion at c8b814d1 (the Phase 8 commit), in the same worktree and under the same approvals. This is a non-final phase: one local commit, no push and no remote run.

## Owner Decisions

- Merge develop (the published v2.16.2 line, 45 commits) into the v2.17 branch before building the installed candidate, so Phase 9 evidence binds to the bytes that ship. Done as merge commit 4680cd58.
- T111: an error-burst guard ending counts as a failed task in the tuning golden gate; the trained model may be imported into the local Ollama and is removed after recording.

## Merge of develop

Fifteen conflicts, resolved as recorded in the merge commit message:

- Skills: v2.17's namespaced slash resolution combined with v2.16.2's bundled built-in skills; "builtin" joined the skill attribution namespace (core type, runner state and the toolCallHeader schema).
- README: develop's rewrite with the v2.17 VS Code range and the dropped SANA-ControlNet entries; the DF-117 feature-drift CLI region now reads the README Command line table under "## Developer Quick Start".
- Icons: develop's .ico, which v2.17's generator reproduces byte for byte from the refreshed brand source (the T084 brand evidence keeps its historical hash).
- v2.16 records: develop's archive is authoritative; the branch-only v2.16.1 closeout state and observed published-artifacts record are kept beside it.
- Known gaps: develop's Rust 1.100 entry became BG-21 because v2.17 had already used BG-11 to BG-20.

The four working-tree files that develop also changed were stashed by path and restored afterwards: the DEVLOG kept exactly its uncommitted hunks, the console-window hunk in launch-probe.mjs became redundant because develop's rewrite already hides every child window, and the Phase 9 known-gaps and todos edits were re-applied.

## Plan Delta

- T108: jsdom Canvas and media notices removed by return-identical stubs; ImagePromptForm no longer updates its parent during render; FolderTree uses padding longhands; the one coverage-load timeout (image-checkpoints) traced to 52 durable SQLite commits and given a measured 15 s budget; act() warnings carried as WN-38.
- T109, T110: not run (no macOS or Linux host; 16 GB host below the avatar model's 20 GB).
- T111: the production tuning path found two defects and fixed both: the pinned converter needed its own gguf-py (manifest, provisioner self-repair, module isolation in run_converter), and the golden gate stopped on error-burst endings.

## Troubleshooting

- The first T111 driver run launched the sidecar on system Node 24; the bundled better-sqlite3 needs the installer's Node 22.
- A readiness timer in the driver fired after the sidecar was already ready and aborted that attempt; the second driver kept running while a renamed log was re-created by the first, so two lines of run.jsonl belong to attempt 0.
- Live training is a documented opt-in (NEXUS_TUNING_LIVE=1); the first job without it was refused as designed.
- Escaped newlines in inline Python were decoded by the tool layer again; fixed with chr(92).
- The T108 loaded reproduction ran while three source files were being edited, so it is recorded as a mixed-revision census, not as verification.

## Session 2026-11-29: T112 to T121

### What ran

- Candidates p9f to p9w were built (vsix, version sync, shell, installer, smoke) and installed headlessly into an isolated home (USERPROFILE pointed at C:/NexusT9/home) with admitted weights hard-linked from the owner's store; the owner's media venv, runtimes and shell data were backed up first and are restored at the end of Phase 9.
- T112, T115, T117 and T119 closed on installed candidates (memory recall and Forget, interrupted Retry, compaction undo, Hub tool spans, search and compaction, reduced motion and idle CPU, 45 real-viewport cases).
- T114 qualified real GPU media on p9q to p9u (images, puppy recolor and restyle, Wan 2.1, SANA-Video and Wan 2.2 clips, the 20-job restart soak, the live-gpu smoke, health latency during generation).
- T120 observed ordinary-use egress on p9u to p9w with OS socket sampling of the shell, sidecar, Python workers and Ollama plus WebView2 NetLogs.

### Defects found and fixed

- DF-302 to DF-311: memory Forget view, interrupted Retry, context window growth, Chat search entry, long messages and context line, loading bar width, idle motion budget, reduced-motion beam, Store Python alias.
- DF-312 to DF-323 from T114: refused image reason, late terminal stream frame, stale switch prompt, Sprint settings on every model, oversized queue polls and the sidecar stdout death, instruction-style edit prompts, Wan memory, video defaults past the clip budget, continuation on text-only models, restart soak loss, the Video2X setting key, layer streaming ignoring the cap.
- DF-324 and DF-325 from T120: WebView2 component updater, WPAD and experimentation fetches; cold voice timeout.

### Owner decisions

- DF-304 Chat memory view, DF-302 Mark + Retry, DF-305 grow the window, DF-306 search in the Chat header, DF-307 long-message preview, DF-308 cap and pause motion.
- T114/T120 weights by hard link; DF-317 describe + mask if able; video memory: qualify now, harden next (WN-41); agents sized to hardware planned for the next release (WN-40); T120 online socket proof now, the disconnected run later (WN-42, evidence/t120/run-offline.ps1).

### Troubleshooting

- After every build the root better-sqlite3 binding is left on Electron's ABI (148); run `npm rebuild better-sqlite3` before any Node test run, or SQLite tests fail by the dozens.
- `npx vitest run` from the root also collects desktop tests; the canonical root command is `vitest run --config configs/vitest.config.ts`.
- The tool layer decodes backslash escape sequences in command text; scripts now build such bytes with `bytes([0])` and `chr(92)`.
- A formatter hook reflows untouched lines after Edit-tool edits in Python files; out-of-scope reflow was reverted so diffs contain only intended changes.
- Binary and large qualification artifacts (227 files, 64.7 MB) are kept outside git in Nexus-AI-retained-evidence/v2.17/t112 to t120 and pinned by SHA-256 in each evidence folder's retention.json.

### Open after this session

- WN-40 (hardware-sized parallel agents and a running-agent count), WN-41 (video load memory), WN-42 (one WebView2 runtime connection; disconnected run), DF-48 (Video2X needs a user install), masked SAM2 recolor (no weights), T109 and T110 (no macOS or Linux host; host below the avatar model's VRAM).
