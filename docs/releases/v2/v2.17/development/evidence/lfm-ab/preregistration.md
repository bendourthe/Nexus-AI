# LFM2.5-24B Non-Inferiority A/B: Preregistration (DF-128)

**Frozen**: 2026-11-27, before any run. The SHA-256 of this file, `run-ab.sh` and `judge-ab.mjs` is recorded in `run-ab.log` at the start of the run. A change to any of them after the first run starts makes the result invalid evidence.
**Owner decision**: 2026-11-27, v2.17.0 T099. The owner chose a new preregistered A/B over the v2.14 reading, with a non-inferiority margin of 2 tasks and 5 runs per arm.
**Attempt history**: Attempt 1 (started 2026-11-27T00:21:58Z) is void; see `attempt-1-void/VOID.md`. The harness refused every editing tool, so its numbers measure the harness, not the models, and none are used. The harness was fixed in v2.17.0 T099, and this text was re-frozen for attempt 2 before its first run. The gate, arms, samplers, run count and budget are unchanged from attempt 1. The runner now also hashes the CLI and the compiled agent files it runs, so a stale build is visible in the log.
**Supersedes nothing**: The v2.14 data (`docs/archives/v2/v2.14/development/lfm-ab-results.json`) is not rescored or reused. Its frozen M-3 gate read literally as HOLD, and that reading stands as history.

## Arms

| Arm | Model (Ollama) | Digest | Tool format | Sampler |
|---|---|---|---|---|
| Candidate | `hf.co/LiquidAI/LFM2.5-24B-A2B-GGUF:QAD-Q4_0` | `a805c1dd225b` | `lfm-pythonic` | `sampler-lfm.json` (same values as v2.14) |
| Holder | `nemotron-3.5-lightning:30b` | `e7a64ff15fb1` | `qwen-json` | `sampler-nemotron.json` (same values as v2.14) |

## Fixed Conditions

- **Workload**: the current golden suite through `node bin/nexus.mjs golden run --mode live`, 28 tasks.
- **Runs**: 5 per arm, alternating (candidate 1, holder 1, candidate 2, and so on), so host drift affects both arms equally.
- **Budget**: 10 hours of wall-clock time. A run that would start after the deadline is skipped and logged.
- **Host**: the owner's Windows 11 laptop, NVIDIA RTX 3080 Ti Laptop GPU (16 GB), local Ollama. No other model work runs on the GPU during the A/B.

## Gate (Non-Inferiority)

- **Complete run**: a run whose metrics record a result for all 28 tasks.
- **Completion**: the number of passed tasks in a run. Each arm's score is its mean completion over its complete runs.
- **Verdicts:**
  - **PASS**: both arms have at least 5 complete runs, the budget was not exhausted, both models match the digests above, and the candidate's mean is at least the holder's mean minus 2.0.
  - **FAIL**: the same preconditions hold, and the candidate's mean is more than 2.0 below the holder's.
  - **HOLD**: any precondition is missing (fewer than 5 complete runs in an arm, budget exhausted, or a digest mismatch).
- **Reported, not gating**: p50 and p95 turn time, p50 time to first tool call, codec parse failures, offload and peak memory.

## Consequences

- **PASS**: the opt-in admission is independently supported, and DF-128 is resolved.
- **FAIL or HOLD**: the result goes to the owner for a decision. The agent does not remove or change the catalog entry.
- **Either way**: this run admits no new model and changes no default.
