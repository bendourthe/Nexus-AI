/**
 * v2.1 DF-16 -- sidecar EvalPort backed by GoldenTaskRunner.
 *
 * Lives in the sidecar so `core/tuning` never imports `modules/coding`.
 * A model-bound live driver is required; missing tasks never score as a pass.
 */

import type { EvalPort } from "../../../../core/tuning/evalGate.js";
import {
  runGoldenTask,
  type GoldenRunOptions,
  type AgentDriver,
} from "../../../../modules/coding/evaluation/GoldenTaskRunner.js";
import type { GoldenTaskSpec } from "../../../../modules/coding/evaluation/goldenTaskLoader.js";
import { loadOptimizerVisibleTasks } from "../../../../modules/coding/evaluation/goldenSplit.js";

export interface GoldenEvalPortOptions {
  readonly tasksDir?: string;
  readonly snapshotRoot?: string;
  readonly loadTasks?: (dir: string) => readonly GoldenTaskSpec[];
  readonly runTask?: (
    spec: GoldenTaskSpec,
    options: GoldenRunOptions,
  ) => Promise<{ readonly passed: boolean; readonly failures?: readonly string[] }>;
  readonly limit?: number;
  readonly driverFor?: (modelId: string) => AgentDriver | Promise<AgentDriver>;
  readonly afterTask?: () => Promise<void>;
  /** Always runs once a model's tasks end, so a resident model worker is released. */
  readonly afterModel?: (modelId: string) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly onResult?: (modelId: string, task: GoldenTaskSpec, result: { readonly passed: boolean }) => void;
}

/** Agent failures caused by the model's own answers, not by the evaluation runtime. */
// Model outcomes score as failed tasks; any other agent failure is a runtime
// fault that stops the gate. v2.17.0 T111 (owner decision): an error-burst
// guard ending, the model's own run of failing tool calls, is a model outcome.
const MODEL_OUTCOME = /^agent: (task timed out after \d+ms$|The model reached the reply limit of \d+ tokens before finishing|Error-burst guard: \d+ consecutive tool errors\. )/;

export function createGoldenEvalPort(opts: GoldenEvalPortOptions = {}): EvalPort {
  const limit = opts.limit ?? 3;
  const load = opts.loadTasks ?? loadOptimizerVisibleTasks;
  const run = opts.runTask ?? runGoldenTask;
  return {
    async score(modelId: string): Promise<number> {
      opts.signal?.throwIfAborted();
      const dir = opts.tasksDir ?? "";
      const tasks = dir ? load(dir).slice(0, limit) : [];
      if (tasks.length === 0) throw new Error("tuning-golden-tasks-missing");
      if (!opts.driverFor) throw new Error("tuning-live-golden-driver-missing");
      let passed = 0;
      try {
        const driver = await opts.driverFor(modelId);
        if (!driver) throw new Error("tuning-live-golden-driver-missing");
        for (const spec of tasks) {
          opts.signal?.throwIfAborted();
          let result;
          try {
            result = await run(spec, { mode: "live", driver, snapshotRoot: opts.snapshotRoot ?? dir });
          } finally { await opts.afterTask?.(); }
          opts.signal?.throwIfAborted();
          opts.onResult?.(modelId, spec, result);
          // A task the model did not finish in time, or whose reply overran the
          // reply limit, is a failed task (a quality result); any other agent
          // error is a runtime failure and stops the gate.
          if (result.failures?.some((failure) => failure.startsWith("agent: ") && !MODEL_OUTCOME.test(failure))) throw new Error("tuning-golden-runtime-failed");
          if (result.passed) passed += 1;
        }
      } finally { await opts.afterModel?.(modelId); }
      if (!modelId.endsWith("#adapter") && passed === 0) throw new Error("tuning-golden-base-no-passes");
      return passed / tasks.length;
    },
  };
}
