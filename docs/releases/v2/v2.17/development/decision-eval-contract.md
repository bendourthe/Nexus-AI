# Decision Evaluation Contract (A1): HOLD

**Task**: T097, "Condition A1 labels before optional A2 saved-score analysis" (Phase 8.2)
**Recorded**: 2026-11-26
**State**: HOLD. No contract is frozen, and no analysis code is built.
**Evidence**: [v2.17.0-decisioneval-evidence.json](v2.17.0-decisioneval-evidence.json)
**Source**: [comparison A1/A2](../comparisons/v2.17.0-comparison-deepseek-decision-evals-reylo.md#prioritized-adoption-sequence)

## Decision

The comparison's A1 step asks for an actual reusable labeled workload: one selected subjective failure class, human labels in both classes, enough independent groups for the declared split, stated error costs, privacy limits and a stopping rule. Without it, the step records HOLD and stops. A2, the saved-score analysis, runs only after A1 has usable data. None of these preconditions exists, so both steps hold.

## Observed Preconditions

| Precondition | Observed on 2026-11-26 | Met |
|---|---|---|
| A selected failure class | The v2.17 approval scope lists this file's path only. It names no failure class and no data owner. | No |
| Human labels | The product has no store for human judgments: no message rating, feedback or label field in `core/`, `modules/`, `src/`, `desktop/src/` or `desktop/sidecar/src/`. | No |
| Reusable local records | `~/.nexus/coding-traces.sqlite` holds 154 traces and 308 spans of timing and status data, with no label column. `~/.nexus/tuning/runs` holds QLoRA adapter runs (adapters, checkpoints and training state), not judgments. Only names and schemas were read. | No |
| Existing evaluators | The golden suite (`modules/coding/evaluation/goldenCriteria.ts`) and regression gate (`validationGate.ts`) score mechanical criteria, not human labels of a subjective failure. | No |
| Both classes, independent groups, error costs, stopping rule | Nothing to measure. | No |

## What Stays Unchanged

- No `lib/decision-eval.mjs`, no `scripts/evaluate-local-decisions.mjs`, and no judge model or checkpoint download.
- The golden criteria, the regression gate, confirmation tiers, catalog admission and release checks are untouched. A future saved analysis would be advisory only and could never change them.

## Reopen Conditions

A1 reopens when all of these exist:
1. A maintainer names one observed subjective failure class and its data owner. Example: a document answer that passes the mechanical extraction checks but makes unsupported claims.
2. The owner records the intended user, the cost of a missed error against a false alarm, acceptable error rates, label definitions, sample provenance, privacy limits and a stopping rule.
3. A labeled sample exists with both classes and enough independent session groups for a split frozen before any threshold is chosen.

A2 reopens only after A1 is met. It then reuses existing local records first. Any new calculator must reject missing, nonfinite, duplicate, conflicting and leaked scores, and must keep holdout labels out of threshold selection.
