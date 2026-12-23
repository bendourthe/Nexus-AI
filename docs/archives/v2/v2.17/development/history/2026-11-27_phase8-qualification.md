# Phase 8 Qualification and Watch Decisions

## Entry

Started November 26, 2026, on codex/v217-local-agent-completion at df1cb8eb (the Phase 7 commit), in the same worktree and under the same approvals, and continued until November 27. This is a non-final phase: one local commit, no push and no remote run.

## Owner Decisions

- MT-6: v2.2.9 per-phase coverage accepted as unrecoverable; AGENTS.md now requires a coverage receipt at every phase boundary, starting with this phase.
- DF-117: the README CLI tools section joins the feature-drift contract. DF-118 stays operator-run. WN-19 and DF-204 closed.
- DF-17, DF-18, DF-23 closed as standing policy. DF-149 tier-fit checks adopted with named exceptions. DF-140, DF-143 to DF-146 and DF-148 closed with reopen conditions kept.
- DF-128: a new preregistered non-inferiority A/B; after its FAIL, the LFM2.5 24B-A2B entry is kept unchanged and DF-128 closes on the evidence.
- Live golden runs and optimizer rollouts use a scoped workspace approver.
- DF-30 keep the folder name; QG-6 documented as an advisory no-op; DF-37 held for lack of demand; DF-31 trigger met, with an audio-input proposal carried to the next plan.
- WN-8: qualify on the installed VS Code 1.148; after the ABI defect was shown, repin the VSIX to Electron 43 and raise engines.vscode to 1.139. QG-12's exit bar is the Electron run in the real host. DF-167 uses installed substitutes, labeled as such. DF-244 and DF-259 closed.

## Plan Delta

Each item stayed inside its task's approved scope:

- T096-T098: data decisions, a CLI inventory checked in both directions, the decision-evaluation contract held, and a no-listener test for the in-process code graph.
- T099: model-acceptance policy text, an origin invariant test, tier-fit checks, and the golden harness approval regression fix (shared `workspaceApproval` module).
- T100-T102, T104: context and long-context records, the declined-models watch table, the conditional register, and the local-serving prerequisite, with live MiniCPM and Gemma 4 audio probes.
- T103: the absent-HNSW guard in PrunedDenseIndex and a real-embedder 100k qualification (FAIL on storage).
- T105: the VSIX Electron 43 repin across the build, manifest, installer gate, runtime verifier and tests, proven in the installed 1.148 extension host; DF-167 substitute trajectories.
- T106: DF-258 held; no pre-adoption headless agent exists to replay.
- T107: once VS Code 1.148 became supported, the installer's VS Code row showed an unbreakable CLI path; it now wraps at path separators with the full text in the tooltip, as T091 did for the Python path.

## Troubleshooting

- A/B attempt 1 scored near zero for both models. Cause: since commit 0ae0908d, headless hosts with no approval callback refuse editing tools, and the live golden CLI and optimizer rollouts had none. The attempt was voided and the harness fixed with the owner's approval.
- After `TaskStop`, the A/B shell loop kept running on Windows; its processes were found by command line and stopped.
- A run of the root suite with an empty file list started the whole suite by accident and was stopped.
- The first DF-167 probe predated the harness fix and was voided; a second was superseded when assistant-text logging was added. Both are kept under evidence/df167.
- The T103 smoke run exposed the Pruned tier's per-query cost (one CPU embedding per visited node), which is recorded as a finding rather than worked around.
- A guard test first deleted one node from a limit-plus-one corpus and so tested the limit itself; it now adds two.
- An evidence JSON file carried a stray closing brace from an earlier edit; all v2.17 evidence files now parse.
- Escaped newlines in inline Python were decoded by the tool layer; the edits were rebuilt with chr(92).

## Out of Scope

New known gaps: DF-274, DF-275, WN-35, WN-36 and WN-37 (the installer Welcome-fit test fails on this host, also on the committed Phase 7 source). The known-gaps summary table is stale (last updated November 6) and is left for the closeout recount.

## Handoff

Next: Phase 9 (T108 onward). DF-272's Unlimited-OCR repair remains owed before T115 and T120. The VSIX for release must be built with the repinned scripts/build-vsix.ps1; T126 relabels the release.yml smoke step (WN-36).
