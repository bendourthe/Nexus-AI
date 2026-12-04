/**
 * v2.1.0 Phase 5 -- QLoRA job orchestration (Nexus-owned). The Unsloth
 * library is invoked only through the injected trainer.
 */

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { assertTuningGguf } from "./gguf.js";
import { decideEvalGate, type EvalPort, type EvalScores } from "./evalGate.js";
import type { TuningJob, TuningJobStore } from "./jobStore.js";

export interface TrainerResult {
  readonly checkpointPath: string;
  readonly exportPath?: string;
  readonly evalScores?: EvalScores;
  /** Live model-bound golden evaluator. Loss scores above are diagnostic only. */
  readonly evalPort?: EvalPort;
}

export interface Trainer {
  run(job: TuningJob, signal: AbortSignal): Promise<TrainerResult>;
}

export interface OllamaImportPort {
  importGguf(ggufPath: string, name: string, signal?: AbortSignal): Promise<void>;
  removeImported?(name: string): Promise<void>;
}

export type ImportedModelRegistrar = (job: TuningJob, trained: TrainerResult, modelId: string, evalDelta: number, signal: AbortSignal) => Promise<void>;

export interface RunTuningOptions {
  readonly store: TuningJobStore;
  readonly evalPort: EvalPort;
  readonly trainer: Trainer;
  readonly ollama?: OllamaImportPort;
  readonly registerImported?: ImportedModelRegistrar;
  readonly signal?: AbortSignal;
  readonly maxRegression?: number;
  /** When set, claim this queued id instead of the oldest queued row. */
  readonly jobId?: string;
}

export function stubTrainer(_rootDir: string): Trainer {
  return {
    async run() {
      throw new Error("stub-training-disabled");
    },
  };
}

function claimJob(store: TuningJobStore, jobId?: string): TuningJob | undefined {
  if (!jobId) return store.claimNext();
  const current = store.get(jobId);
  if (!current || current.state !== "queued") return undefined;
  return store.patch(jobId, { state: "running" });
}

export async function runTuningJob(opts: RunTuningOptions): Promise<TuningJob> {
  const claimed = claimJob(opts.store, opts.jobId);
  if (!claimed) {
    throw new Error("No queued tuning job.");
  }
  const signal = opts.signal ?? new AbortController().signal;
  try {
    if (signal.aborted) throw new Error("cancelled");
    const trained = await opts.trainer.run(claimed, signal);
    if (signal.aborted) throw new Error("cancelled");
    opts.store.patch(claimed.id, {
      checkpointPath: trained.checkpointPath,
      exportPath: trained.exportPath ?? null,
    });
    const evaluation = trained.evalPort ?? opts.evalPort;
    const base = await evaluation.score(claimed.baseModelId);
    const adapter = await evaluation.score(`${claimed.baseModelId}#adapter`);
    if (![base, adapter].every((score) => Number.isFinite(score) && score >= 0 && score <= 1)) throw new Error("tuning-eval-invalid");
    if (signal.aborted) throw new Error("cancelled");
    const { decision, delta } = decideEvalGate({ base, adapter }, opts.maxRegression);
    if (decision === "quarantine") {
      return opts.store.patch(claimed.id, {
        state: "quarantined",
        evalDelta: delta,
        error: `adapter regressed by ${delta.toFixed(3)} vs base`,
      })!;
    }
    if (!trained.exportPath) {
      return opts.store.patch(claimed.id, {
        state: "export-failed",
        evalDelta: delta,
        error: "trainer produced no GGUF",
      })!;
    }
    let importedModelId: string | undefined;
    try {
        assertTuningGguf(trained.exportPath);
        if (opts.ollama) {
          const modelId = `nexus-ft-${randomUUID()}`;
          importedModelId = modelId;
          await opts.ollama.importGguf(trained.exportPath, modelId, signal);
          signal.throwIfAborted();
          writeFileSync(`${trained.exportPath}.import.json`, JSON.stringify({ jobId: claimed.id, modelId, exportPath: trained.exportPath }), { flag: "wx" });
          await opts.registerImported?.(claimed, trained, modelId, delta, signal);
          signal.throwIfAborted();
        }
      } catch (err) {
        let error = err instanceof Error ? err.message : String(err);
        if (importedModelId && opts.ollama?.removeImported) {
          try { await opts.ollama.removeImported(importedModelId); }
          catch (cleanupError) { error += `; tuning-import-cleanup-failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`; }
        }
        return opts.store.patch(claimed.id, {
          state: "export-failed",
          evalDelta: delta,
          exportPath: trained.exportPath,
          error,
        })!;
    }
    return opts.store.patch(claimed.id, {
      state: "done",
      evalDelta: delta,
      exportPath: trained.exportPath,
    })!;
  } catch (err) {
    return opts.store.patch(claimed.id, {
      state: "failed",
      error: err instanceof Error ? err.message : String(err),
    })!;
  }
}
