# Phase 6 Media and Tuning Production Contracts

## Entry

Started November 13, 2026, on codex/v217-local-agent-completion at 29f2c4af (the Phase 5 commit), in the same worktree and under the same approvals, and continued across several sessions until November 25. This is a non-final phase: one local commit, no push and no remote run.

## Owner Decisions

- Edit-guard baselines for files written by earlier sessions were accepted after review, and for the rest of the run a guard diff that holds only the agent's own task-record lines is accepted after its summary is shown.
- Cleanup: the leftover fine-tuned Ollama model and four tuning GGUF files (21.6 GB) were deleted.
- Wan 2.2: download and qualify the admitted model; after the download proved unusable, repoint its catalog entry to the pinned diffusers release and remove the 31.8 GB original-layout install.
- Historical LTX-Video, SVD and CogVideoX timings and the SD 1.5 / SDXL Turbo tier defaults were declined for v2.17: those models are not admitted and the run forbids new admissions.

## Plan Delta

Each item stayed inside its task's approved scope:

- T069: inpaint, outpaint, LoRA and ControlNet payloads became real on the managed runtime, with GPU cancel and the tier override.
- T070: the diffusers 0.38.0 pin (needed by the pinned SANA-Video weights) broke every SDXL generation, because the AutoPipeline helpers import a pipeline that needs a newer transformers. SDXL now loads through its explicit classes, chosen from the weights' `model_index.json`. The admitted Wan 2.2 entry pointed at a layout the runtime cannot load, and was repointed by owner decision; a real image-to-video clip then ran on this 16 GB card.
- T071: pinned models survive media eviction live, and the measured 360 MiB after a cancel is the warm runtime process (the allocator returns to a fixed 8 MiB cache, with no growth).
- T072 to T077: tuning, the LongCat avatar refusal path, Gaussian splats, conditioning, ordered media job streams and video assets, each with live evidence.
- T078: window capture needs an approved, time-limited grant; image-edit access answers the same for owned and missing images until a person decides; exports refuse links on their path; render answers must echo a one-time token. Two CLI leftovers from T041 were fixed.
- T079: a continued segment runs image-to-video from the verified prior clip's real last frame. SANA-Video sizes are aligned to 32 with resolution binning off, because the binning resize failed every 480p clip after denoising.
- T080: page tests for the backend-down banner, native IPC tests through the real Tauri import, Video Lab stop and failure tests, and a notice census. A Windows lock defect that could lose a concurrent model-ownership update was found under full-suite load and fixed.
- T081: intake alias resolution is now exercised through a junction and an 8.3 short path, and `tests/python/README.md` names the canonical Python test home.

## Troubleshooting

- The installed media venv still has diffusers 0.36.0 and cannot load the SANA-Video weights; live runs used a disposable 0.38.0 overlay on `PYTHONPATH` only (WN-29).
- A live harness ended its sidecar on the job stream's four-minute window, not on the job's end, and a second harness kept its sidecar holding port 11500. That port collision caused nine suite failures that disappeared once the harness was stopped.
- Vitest 4 fake timers freeze both `performance.now()` and `Date.now()`, which disproved the first explanation for the MT-28 Video2X flake. The flake did not recur, so its cause stays open; the test now prints the probe's result instead of hanging.
- The host slept during model downloads; each download failed after wake with a bare `terminated` and resumed on retry (BG-19).
- The in-app installer refuses layout-2 media models by design, so Wan 2.2 was installed with the installer's own weights puller, which verifies every file against its pin.
- The formatter reflowed unrelated lines in two Python files after edits; those hunks were restored to their committed form.

## Out of Scope

Recorded as known gaps: BG-19 (download failure after host sleep), BG-20 (SANA image-to-image has no pipeline), DF-268 (Wan 2.2's VRAM figure) and WN-29 (installed venvs below the diffusers pin). Excluded from the commit: `docs/DEVLOG.md`, the private console-window fix, an unrelated `headlessTools` dry-run change, the installer `work-t023-v2` build outputs and a generated `unsloth_compiled_cache` folder.

## Handoff

Next is Phase 7 (T083 onward) on the same branch. The edit-guard session is `v217-resume-20261113`. Live media runs need the diffusers 0.38.0 overlay until the installer runs again on this host, and harness sidecars must set `NEXUS_SERVING_PORT` or be stopped before the full suite runs.
