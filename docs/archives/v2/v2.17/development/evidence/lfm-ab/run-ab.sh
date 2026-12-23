#!/usr/bin/env bash
# v2.17.0 T099 (DF-128) -- preregistered non-inferiority A/B: LFM2.5-24B-A2B
# (QAD-Q4_0) against nemotron-3.5-lightning:30b on the current golden suite.
# Same harness as v2.14 T014 (alternating arms, per-run metrics, frozen
# budget); the gate is in preregistration.md and judge-ab.mjs.
# Usage (repo root): bash docs/releases/v2/v2.17/development/evidence/lfm-ab/run-ab.sh
set -euo pipefail

readonly HERE="docs/releases/v2/v2.17/development/evidence/lfm-ab"
readonly RUNS=5
readonly BUDGET_SECONDS=$((10 * 3600))
readonly LFM_MODEL="hf.co/LiquidAI/LFM2.5-24B-A2B-GGUF:QAD-Q4_0"
readonly HOLDER_MODEL="nemotron-3.5-lightning:30b"

start=$(date +%s)
deadline=$((start + BUDGET_SECONDS))
log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$HERE/run-ab.log" >&2; }

log "start runs=$RUNS budget=${BUDGET_SECONDS}s"
log "frozen $(sha256sum "$HERE/preregistration.md" "$HERE/run-ab.sh" "$HERE/judge-ab.mjs" "$HERE/sampler-lfm.json" "$HERE/sampler-nemotron.json" | tr '\n' ' ')"
log "harness $(sha256sum bin/nexus.mjs out/modules/coding/runtime/HeadlessAgentDriver.js out/modules/coding/runtime/workspaceApproval.js out/modules/coding/runtime/headlessGuards.js out/modules/coding/runtime/headlessTools.js | tr '\n' ' ')"
log "models $(ollama list | grep -E "LFM2.5-24B-A2B-GGUF:QAD-Q4_0|nemotron-3.5-lightning:30b" | awk '{print $1"="$2}' | tr '\n' ' ')"
for run in $(seq 1 "$RUNS"); do
  for arm in lfm nemotron; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      log "skip arm=$arm run=$run reason=budget-exhausted"
      continue
    fi
    if [ "$arm" = lfm ]; then model="$LFM_MODEL"; codec="lfm-pythonic"; else model="$HOLDER_MODEL"; codec="qwen-json"; fi
    log "begin arm=$arm run=$run"
    t0=$(date +%s)
    node bin/nexus.mjs golden run --mode live --json \
      --model "$model" --tool-format "$codec" \
      --options "$HERE/sampler-$arm.json" \
      --metrics "$HERE/metrics-$arm-run$run.json" \
      > "$HERE/results-$arm-run$run.jsonl" 2>> "$HERE/run-ab.log" || true
    log "end arm=$arm run=$run seconds=$(( $(date +%s) - t0 )) passed=$(grep -c '"passed":true' "$HERE/results-$arm-run$run.jsonl" || true)"
  done
done
log "done elapsed=$(( $(date +%s) - start ))s"
