import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import * as path from "node:path";
import type { Trainer, TrainerResult } from "../../../../core/tuning/orchestrator.js";
import { safeDirName } from "../../../../core/registry/installedProbe.js";
import { ollamaModelsDir } from "../../../../core/registry/ollamaDigest.js";
import { venvPython } from "../../../../core/tuning/provisioner.js";
import { readRuntimeConfig, runtimeConfigPath } from "../runtimeConfig.js";
import { assertTuningGguf } from "../../../../core/tuning/gguf.js";
import { recipeForVram, type QloraRecipe } from "../../../../core/tuning/recipes.js";
import { HeadlessAgentDriver } from "../../../../modules/coding/runtime/HeadlessAgentDriver.js";
import { createHeadlessTools } from "../../../../modules/coding/runtime/headlessTools.js";
import { createWorkspaceFileApproval } from "./gateApproval.js";
import { killTree, tuningWorkerProcessOptions } from "./killTree.js";
import { createGoldenEvalPort } from "./goldenEvalPort.js";
import { createWorkerEvalClient } from "./workerEvalClient.js";
import { UNSLOTH_PINS } from "../../../../core/tuning/licensePins.js";

/**
 * Run one Python worker to completion. Cancellation and the deadline kill it;
 * a failing worker's last stderr line may carry a typed error code.
 */
function runWorker(python: string, args: readonly string[], cwd: string, signal: AbortSignal, timeoutMs: number, timeoutError: string, onLine?: (line: string, kill: (error: Error) => void) => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(python, args, { ...tuningWorkerProcessOptions, cwd, windowsHide: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1" } });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-8192); });
    let failure: Error | undefined;
    const kill = (error: Error) => { failure = error; killTree(child); };
    if (child.stderr && onLine) createInterface({ input: child.stderr }).on("line", (line) => onLine(line, kill));
    const abort = () => kill(new Error("cancelled"));
    const timer = setTimeout(() => kill(new Error(timeoutError)), timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
    child.once("error", (error) => { cleanup(); reject(error); });
    child.once("close", (code) => {
      cleanup();
      if (failure) { reject(failure); return; }
      if (code !== 0) {
        let reason = `tuning-worker-failed:${code ?? "signal"}`;
        try {
          const detail = JSON.parse(stderr.trim().split(/\r?\n/).at(-1) ?? "") as { error?: unknown };
          if (typeof detail.error === "string" && /^[a-z][a-z0-9-]{0,100}$/.test(detail.error)) reason = detail.error;
        } catch { /* Raw library logs never become UI error text. */ }
        reject(new Error(reason));
      } else resolve();
    });
  });
}

/**
 * `admittedGguf` returns the catalog-pinned sha256 of the admitted base model's
 * GGUF, or null when the model is not an admitted tuning base.
 */
export function createLiveTrainer(root: string, admittedGguf: (id: string) => Promise<string | null>, recipeForHost: () => QloraRecipe = () => recipeForVram(16), onCheckpoint?: (id: string, checkpoint: string) => void): Trainer {
  return {
    async run(job, signal): Promise<TrainerResult> {
      signal.throwIfAborted();
      if (process.env.NEXUS_TUNING_LIVE !== "1") throw new Error("tuning-live-disabled");
      const digest = await admittedGguf(job.baseModelId);
      if (!digest) throw new Error("tuning-base-model-not-admitted");
      const config = readRuntimeConfig(runtimeConfigPath());
      const cwd = process.env.NEXUS_TUNING_CWD ?? config?.diffusionCwd;
      const modelsRoot = process.env.NEXUS_MODELS_ROOT ?? config?.modelsRoot;
      const python = venvPython(root);
      const override = process.env.NEXUS_TUNING_GGUF_CONVERTER;
      const converter = override ?? path.join(root, "converter", "convert_hf_to_gguf.py");
      if (!existsSync(python)) throw new Error("tuning-python-missing");
      if (!cwd || !existsSync(path.join(cwd, "runtimes", "tuning", "train.py"))) throw new Error("tuning-worker-missing");
      if (!modelsRoot) throw new Error("tuning-models-root-missing");
      if (override && (!path.isAbsolute(override) || !existsSync(override))) throw new Error("tuning-local-converter-missing");
      // The default converter is the manifest-pinned llama.cpp export; a reused
      // install costs nothing, a missing one is fetched and verified file by file.
      if (!override) await runWorker(python, ["-m", "runtimes.tuning.provision_converter", "--dest", path.dirname(converter)], cwd, signal, 10 * 60 * 1000, "tuning-converter-provision-timeout");
      const base = path.join(modelsRoot, "weights", safeDirName(job.baseModelId));
      const source = path.join(ollamaModelsDir(), "blobs", `sha256-${digest}`);
      if (!existsSync(path.join(base, "nexus-prepared.json")) && !existsSync(source)) throw new Error("tuning-base-model-not-installed");
      // Training weights are always derived from, and receipted against, the
      // admitted GGUF; a reused folder skips work, a foreign one refuses.
      await runWorker(python, ["-m", "runtimes.tuning.prepare", "--source", source, "--sha256", digest, "--out", base, "--converter", converter], cwd, signal, 60 * 60 * 1000, "tuning-preparation-timeout");
      signal.throwIfAborted();
      // An opaque run directory prevents caller-controlled ids or retries from
      // overwriting another job's checkpoint. Source inputs are never deleted.
      const runs = path.join(root, "runs");
      mkdirSync(runs, { recursive: true });
      if (job.checkpointPath) {
        const relative = path.relative(realpathSync(runs), realpathSync(job.checkpointPath));
        if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("tuning-checkpoint-outside-job-runs");
      }
      const out = path.join(runs, randomUUID());
      const pins = `${out}.pins.json`;
      writeFileSync(pins, JSON.stringify(UNSLOTH_PINS), { flag: "wx" });
      const started = Date.now();
      const recipe = recipeForHost();
      try {
        await runWorker(python, ["-m", "runtimes.tuning.train", "--job-id", job.id, "--dataset", job.datasetPath, "--base-model", base, "--out", out, "--converter", converter, "--pins", pins, "--rank", String(recipe.loraRank), "--seq-len", String(recipe.seqLen), "--accum", String(recipe.accum), ...(job.checkpointPath ? ["--resume", job.checkpointPath] : [])], cwd, signal, 30 * 60 * 1000, "tuning-timeout", (line, kill) => {
          let event: { kind?: unknown; jobId?: unknown; path?: unknown };
          try { event = JSON.parse(line) as typeof event; } catch { return; }
          if (event.kind !== "checkpoint" || event.jobId !== job.id || typeof event.path !== "string") return;
          const checkpoint = path.resolve(event.path);
          if (path.dirname(checkpoint) !== out || !/^checkpoint-[0-9]+$/.test(path.basename(checkpoint))) return;
          try { onCheckpoint?.(job.id, checkpoint); } catch { kill(new Error("tuning-checkpoint-record-failed")); }
        });
        signal.throwIfAborted();
        const receipt = JSON.parse(readFileSync(path.join(out, "result.json"), "utf8")) as TrainerResult & { ok?: boolean; provenance?: { adapterBeforeSha256?: string; adapterAfterSha256?: string; datasetSha256?: string } };
        if (!receipt.ok || receipt.exportPath !== path.join(out, "model.gguf") || receipt.checkpointPath !== path.join(out, "adapter") || !receipt.evalScores || !receipt.provenance?.adapterAfterSha256 || receipt.provenance.adapterBeforeSha256 === receipt.provenance.adapterAfterSha256 || receipt.provenance.datasetSha256 !== createHash("sha256").update(readFileSync(job.datasetPath)).digest("hex")) throw new Error("tuning-worker-receipt-invalid");
        assertTuningGguf(receipt.exportPath);
        let evaluator: ReturnType<typeof createWorkerEvalClient> | undefined;
        const evalPort = createGoldenEvalPort({
          tasksDir: process.env.NEXUS_GOLDEN_TASKS_DIR ?? path.join(cwd, "tests", "golden", "tasks"),
          snapshotRoot: process.env.NEXUS_GOLDEN_SNAPSHOT_ROOT ?? path.join(cwd, "tests", "golden", "snapshots"),
          signal,
          async driverFor(modelId) {
            await evaluator?.close();
            evaluator = createWorkerEvalClient({ python, cwd, base, pins, ...(modelId.endsWith("#adapter") ? { adapter: receipt.checkpointPath } : {}), runs: out, signal });
            // Load before the first task starts so its time limit measures answers, not loading.
            await evaluator.ready();
            const approval = createWorkspaceFileApproval();
            const agent = new HeadlessAgentDriver({ llm: evaluator.client, model: job.baseModelId, tools: createHeadlessTools({ guards: { confirm: approval.confirm, signal } }), llmOptions: { temperature: 0, num_ctx: evaluator.contextTokens(), num_predict: 2048 } });
            return { run: (ctx) => approval.during(ctx.workdir, () => agent.run(ctx)) };
          },
          async afterTask() { await evaluator?.drain(); },
          async afterModel() { await evaluator?.close(); evaluator = undefined; },
          onResult(modelId, task, result) {
            appendFileSync(path.join(out, "golden-results.jsonl"), JSON.stringify({ jobId: job.id, modelId, taskId: task.id, taskSha256: createHash("sha256").update(JSON.stringify(task)).digest("hex"), result }) + "\n");
          },
        });
        return { ...receipt, evalPort };
      } catch (error) {
        if (existsSync(out)) writeFileSync(path.join(out, "failure.json"), JSON.stringify({ jobId: job.id, error: error instanceof Error ? error.message : String(error), elapsedMs: Date.now() - started, partialArtifacts: true }));
        throw error;
      }
    },
  };
}
