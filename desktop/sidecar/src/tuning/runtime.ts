/**
 * v2.1.0 Phase 5 -- sidecar fine-tuning runtime.
 *
 * Orchestration is Nexus-owned. Unsloth is invoked only through the trainer
 * (bounded local subprocess when NEXUS_TUNING_LIVE=1, refusal otherwise).
 */

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { TuningJobStore, type TuningJob } from "../../../../core/tuning/jobStore.js";
import { TuningProvisioner, type ProvisionState } from "../../../../core/tuning/provisioner.js";
import { buildDataset, type DatasetBuildResult } from "../../../../core/tuning/datasetBuilder.js";
import { runTuningJob, type OllamaImportPort, type Trainer, type ImportedModelRegistrar } from "../../../../core/tuning/orchestrator.js";
import { type EvalPort } from "../../../../core/tuning/evalGate.js";
import { createLiveTrainer } from "./liveTrainer.js";
import { createOllamaCreatePort } from "./ollamaImport.js";
import { trainedModelRegistrar } from "./registerTrainedModel.js";
import { runTuningCommand } from "./commandRunner.js";
import { recipeForVram } from "../../../../core/tuning/recipes.js";
import { admittedTuningGguf, filterTuningBaseModels, type TuningBaseModel } from "../../../../core/tuning/baseModels.js";
import { evaluateTrainingHardware, type TrainingHost } from "../../../../core/tuning/hardwareGate.js";
import { UNSLOTH_PINS } from "../../../../core/tuning/licensePins.js";
import { GpuScheduler } from "../../../../core/scheduler/GpuScheduler.js";
import { InProcessTelemetryBus } from "../../../../core/telemetry/TelemetryBus.js";
import type { ModelSpec } from "../../../../core/registry/catalog.js";
import { loadCatalog } from "../../../../core/registry/catalog.js";
import { nexusHome } from "../../../../core/storage/paths.js";

export function hostFromEnv(
  platform: NodeJS.Platform = process.platform,
): TrainingHost {
  const osFamily =
    platform === "win32" ? "windows" : platform === "darwin" ? "macos" : platform === "linux" ? "linux" : "unknown";
  const gpuVendor = (process.env.NEXUS_GPU_VENDOR ?? "none").toLowerCase();
  const parsed = Number(process.env.NEXUS_VRAM_GB ?? "0");
  const vramGB = Number.isFinite(parsed) ? parsed : 0;
  return { osFamily, gpuVendor, vramGB };
}

export interface TuningRuntime {
  status(hardware?: TuningHardwareOverride): Promise<{
    supported: boolean;
    reason: string;
    provisionStatus: ProvisionState["status"];
    provisionError: string | null;
    vramGB: number;
    gpuVendor: string;
    osFamily: string;
    pins: { name: string; version?: string; license: string }[];
  }>;
  provision(hardware?: TuningHardwareOverride): Promise<{ ok: boolean } & Awaited<ReturnType<TuningRuntime["status"]>>>;
  preflight(): Promise<{ ok: boolean; message: string }>;
  buildDataset(params: { sources: readonly string[]; id?: string }): Promise<DatasetBuildResult>;
  listJobs(states?: readonly TuningJob["state"][]): readonly TuningJob[];
  startJob(params: {
    id?: string;
    baseModelId: string;
    datasetId: string;
    datasetPath: string;
  }): Promise<TuningJob>;
  cancelJob(id: string): TuningJob | undefined;
  listBaseModels(hostVramGB?: number): Promise<TuningBaseModel[]>;
}

export interface TuningHardwareOverride {
  readonly hostVramGB?: number;
  readonly gpuVendor?: string;
}

export interface TuningRuntimeOptions {
  readonly host?: TrainingHost;
  readonly homeDirFn?: () => string;
  readonly store?: TuningJobStore;
  readonly provisioner?: TuningProvisioner;
  readonly scheduler?: GpuScheduler;
  readonly trainer?: Trainer;
  readonly evalPort?: EvalPort;
  readonly ollama?: OllamaImportPort;
  readonly registerImported?: ImportedModelRegistrar;
  readonly extractPdf?: (path: string) => string | null | Promise<string | null>;
  readonly catalogModels?: readonly ModelSpec[];
  readonly now?: () => Date;
  readonly telemetry?: import("../../../../core/telemetry/TelemetryBus.js").TelemetryBus;
}

function defaultEvalPort(): EvalPort {
  return {
    async score() {
      throw new Error("tuning-real-evaluation-required");
    },
  };
}

export function createTuningRuntime(opts: TuningRuntimeOptions = {}): TuningRuntime {
  let host = opts.host ?? hostFromEnv();
  const homeDirFn = opts.homeDirFn;
  const root = path.join(nexusHome(homeDirFn), "tuning");
  const store =
    opts.store ??
    new TuningJobStore({
      filePath: path.join(root, "jobs.json"),
      homeDirFn,
      now: opts.now,
    });
  const provisionerForHost = () =>
    opts.provisioner ??
    new TuningProvisioner({
      host,
      root,
      homeDirFn,
      runner: runTuningCommand,
    });
  const scheduler =
    opts.scheduler ??
    new GpuScheduler({
      telemetry: opts.telemetry ?? new InProcessTelemetryBus(),
      vramProvider: () => host.vramGB || 24,
    });
  const trainer = opts.trainer ?? createLiveTrainer(root, async (id) => {
    const models = opts.catalogModels ?? (await loadCatalog()).models;
    return admittedTuningGguf(models, id, { hostVramGB: host.vramGB });
  },() => recipeForVram(host.vramGB), (id, checkpointPath) => { store.patch(id, { checkpointPath }); });
  const evalPort = opts.evalPort ?? defaultEvalPort();
  const ollama =
    opts.ollama !== undefined
      ? opts.ollama
      : process.env.VITEST === "true"
        ? undefined
        : createOllamaCreatePort();
  const aborts = new Map<string, AbortController>();
  const registerImported = opts.registerImported ?? (opts.trainer === undefined && opts.ollama === undefined && ollama ? trainedModelRegistrar(async () => opts.catalogModels ?? (await loadCatalog()).models, homeDirFn) : undefined);
  const cancels = new Map<string, () => void>();

  function applyHardware(hardware?: TuningHardwareOverride): void {
    if (!hardware) return;
    const vramGB = hardware.hostVramGB;
    const gpuVendor = hardware.gpuVendor?.trim().toLowerCase();
    if (typeof vramGB !== "number" || !Number.isFinite(vramGB) || !gpuVendor) return;
    host = { ...host, vramGB, gpuVendor };
  }

  async function snapshot(hardware?: TuningHardwareOverride) {
    applyHardware(hardware);
    const gate = evaluateTrainingHardware(host);
    const state = provisionerForHost().state();
    return {
      supported: gate.supported,
      reason: gate.reason,
      provisionStatus: state.status,
      provisionError: state.error ?? null,
      vramGB: host.vramGB,
      gpuVendor: host.gpuVendor,
      osFamily: host.osFamily,
      pins: UNSLOTH_PINS.provisioned.map((p) => ({
        name: p.name,
        version: p.version,
        license: p.license,
      })),
    };
  }

  return {
    status: snapshot,
    async provision(hardware) {
      applyHardware(hardware);
      const state = await provisionerForHost().provision();
      const next = await snapshot();
      return { ...next, ok: state.status === "ready" || state.status === "unsupported" };
    },
    preflight: () => provisionerForHost().preflight(),
    buildDataset(params) {
      return buildDataset({
        sources: params.sources,
        id: params.id,
        homeDirFn,
        now: opts.now,
        extractPdf: opts.extractPdf,
      });
    },
    listJobs(states) {
      const jobs = store.list();
      if (!states || states.length === 0) return jobs;
      const allow = new Set(states);
      return jobs.filter((j) => allow.has(j.state));
    },
    async startJob(params) {
      const id = params.id ?? `tune-${randomUUID()}`;
      const existing = store.get(id);
      if (existing) {
        if (existing.baseModelId !== params.baseModelId || existing.datasetId !== params.datasetId || existing.datasetPath !== params.datasetPath) throw new Error("tuning-job-inputs-changed");
        if (aborts.has(id)) return existing;
        if (existing.state === "failed" && existing.checkpointPath) store.patch(id, { state: "queued", error: null });
        else if (existing.state !== "queued") return existing;
      }
      const job = store.enqueue({
        id,
        baseModelId: params.baseModelId,
        datasetId: params.datasetId,
        datasetPath: params.datasetPath,
      });
      const ctl = new AbortController();
      aborts.set(id, ctl);
      const recipe = recipeForVram(host.vramGB || 16);
      try {
        const handle = await scheduler.enqueue({
          moduleId: "tuning",
          jobType: "qlora",
          estimatedVramGB: recipe.vramGB,
          priority: "background",
          id,
          modelId: params.baseModelId,
          run: async (signal) => {
            const linked = new AbortController();
            const onAbort = () => linked.abort();
            ctl.signal.addEventListener("abort", onAbort);
            signal.addEventListener("abort", onAbort);
            if (ctl.signal.aborted || signal.aborted) linked.abort();
            try {
              return await runTuningJob({
                store,
                jobId: id,
                trainer,
                evalPort,
                ollama,
                registerImported,
                signal: linked.signal,
              });
            } finally {
              ctl.signal.removeEventListener("abort", onAbort);
              signal.removeEventListener("abort", onAbort);
              aborts.delete(id);
            }
          },
        });
        cancels.set(id, handle.cancel);
        if (ctl.signal.aborted) handle.cancel();
        void handle.completion.catch((error: unknown) => {
          store.patch(id, { state: "failed", error: ctl.signal.aborted ? "cancelled" : error instanceof Error ? error.message : String(error) });
        }).finally(() => {
          cancels.delete(id);
          aborts.delete(id);
        });
      } catch (err) {
        aborts.delete(id);
        return (
          store.patch(id, {
            state: "failed",
            error: err instanceof Error ? err.message : String(err),
          }) ?? job
        );
      }
      return store.get(id) ?? job;
    },
    cancelJob(id) {
      aborts.get(id)?.abort();
      cancels.get(id)?.();
      return store.cancel(id);
    },
    async listBaseModels(hostVramGB) {
      const models =
        opts.catalogModels ??
        (await loadCatalog()).models;
      return filterTuningBaseModels(models, { hostVramGB: hostVramGB ?? host.vramGB });
    },
  };
}
