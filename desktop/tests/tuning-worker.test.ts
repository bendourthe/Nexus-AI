import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOllamaCreatePort, importTimeoutMs } from "../sidecar/src/tuning/ollamaImport";
import { createLiveTrainer } from "../sidecar/src/tuning/liveTrainer";
import { createTuningRuntime } from "../sidecar/src/tuning/runtime";
import { createGoldenEvalPort } from "../sidecar/src/tuning/goldenEvalPort";
import { trainedModelRegistrar } from "../sidecar/src/tuning/registerTrainedModel";
import { loadCatalog } from "../../core/registry/catalog";
import { ModelStorage } from "../../core/registry/ModelStorage";
import { NexusModelRegistry } from "../../core/registry/NexusModelRegistry";
import { GpuScheduler } from "../../core/scheduler/GpuScheduler";
import { InProcessTelemetryBus } from "../../core/telemetry/TelemetryBus";
import { TuningJobStore } from "../../core/tuning/jobStore";
import { runTuningJob, stubTrainer } from "../../core/tuning/orchestrator";
import { controlGguf, controlTrainer } from "../../tests/fixtures/tuningTrainer";

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

function context() {
  const dir = mkdtempSync(join(tmpdir(), "tuning-worker-control-"));
  const store = new TuningJobStore({ filePath: join(dir, "jobs.json") });
  const job = store.enqueue({ id: "control", baseModelId: "tiny", datasetId: "control", datasetPath: "unused" });
  return { dir, store, job };
}

describe("tuning production refusals", () => {
  it("never selects fake training when the live gate is off", async () => {
    vi.stubEnv("NEXUS_TUNING_LIVE", "0");
    const { dir, job } = context();
    await expect(createLiveTrainer(dir, async () => "a".repeat(64)).run(job, new AbortController().signal)).rejects.toThrow("tuning-live-disabled");
    await expect(stubTrainer(dir).run(job, new AbortController().signal)).rejects.toThrow("stub-training-disabled");
  });
  it("refuses an unadmitted model before spawning", async () => {
    vi.stubEnv("NEXUS_TUNING_LIVE", "1");
    const { dir, job } = context();
    await expect(createLiveTrainer(dir, async () => null).run(job, new AbortController().signal)).rejects.toThrow("not-admitted");
  });
  it("does not pass NaN eval or import a regressed candidate", async () => {
    const { dir, store } = context();
    const imported = vi.fn();
    const result = await runTuningJob({ store, trainer: controlTrainer(dir), evalPort: { async score() { return NaN; } }, ollama: { importGguf: imported } });
    expect(result.state).toBe("failed");
    expect(result.error).toBe("tuning-eval-invalid");
    expect(imported).not.toHaveBeenCalled();
  });
  it("never substitutes diagnostic loss scores for the golden gate", async () => {
    const { dir, store } = context();
    const trainer = controlTrainer(dir);
    const imported = vi.fn();
    const job = await runTuningJob({ store, trainer: { async run(job, signal) { return { ...await trainer.run(job, signal), evalScores: { base: 1, adapter: 1 } }; } }, evalPort: { async score(id) { return id.endsWith("#adapter") ? 0 : 1; } }, ollama: { importGguf: imported } });
    expect(job.state).toBe("quarantined");
    expect(imported).not.toHaveBeenCalled();
  });
  it("cleans up only the generated import on a late cancellation", async () => {
    const { dir, store } = context();
    const signal = new AbortController();
    const removeImported = vi.fn(async () => undefined);
    const registered = vi.fn();
    const job = await runTuningJob({ store, signal: signal.signal, trainer: controlTrainer(dir), evalPort: { async score() { return 1; } }, registerImported: registered, ollama: { async importGguf() { signal.abort(); }, removeImported } });
    expect(job.state).toBe("export-failed");
    expect(removeImported).toHaveBeenCalledWith(expect.stringMatching(/^nexus-ft-/));
    expect(registered).not.toHaveBeenCalled();
  });
  it("requires a live model driver even when a fake task runner would pass", async () => {
    const port = createGoldenEvalPort({ tasksDir: "control", loadTasks: () => [{ id: "control" } as never], runTask: async () => ({ passed: true }) });
    await expect(port.score("base")).rejects.toThrow("tuning-live-golden-driver-missing");
  });
  it("refuses a golden runtime failure before aggregate scoring", async () => {
    const port = createGoldenEvalPort({ tasksDir: "control", loadTasks: () => [{ id: "control" } as never], driverFor: () => ({ async run() { return {}; } }), runTask: async () => ({ passed: false, failures: ["agent: model process exited"] }) });
    await expect(port.score("base#adapter")).rejects.toThrow("tuning-golden-runtime-failed");
  });
  it("scores an error-burst guard ending as a failed task, not a runtime failure", async () => {
    const burst = "agent: Error-burst guard: 4 consecutive tool errors. Terminating this turn. The session is still open.";
    const port = createGoldenEvalPort({ tasksDir: "control", loadTasks: () => [{ id: "control" } as never], driverFor: () => ({ async run() { return {}; } }), runTask: async () => ({ passed: false, failures: [burst] }) });
    await expect(port.score("base#adapter")).resolves.toBe(0);
  });
  it("registers structural control metadata through the existing local manifest owner", async () => {
    const { dir, job } = context();
    const catalog = await loadCatalog();
    const parent = catalog.models.find((model) => model.type === "llm");
    expect(parent).toBeDefined();
    const trained = await controlTrainer(dir).run(job, new AbortController().signal);
    const id = "nexus-ft-33333333-3333-4333-8333-333333333333";
    await trainedModelRegistrar(async () => catalog.models, () => dir)({ ...job, baseModelId: parent!.id }, trained, id, 0.1, new AbortController().signal);
    const registry = new NexusModelRegistry({ catalog, storage: new ModelStorage(join(dir, ".nexus", "models")) });
    const row = (await registry.list()).find((model) => model.id === id);
    expect(row?.installed).toBe(true);
    expect(row?.tags).toContain("dataset:control");
    expect(row?.toolCallingVerified).toBeUndefined();
    expect(catalog.models.some((model) => model.id === id)).toBe(false);
  });
  it("returns the job id promptly, holds the lane through cancellation, then admits the next job", async () => {
    const { dir, store } = context();
    const scheduler = new GpuScheduler({ telemetry: new InProcessTelemetryBus(), vramProvider: () => 24 });
    let trainingSignal: AbortSignal | undefined;
    let exited!: () => void;
    const runtime = createTuningRuntime({ homeDirFn: () => dir, store, scheduler, host: { osFamily: "windows", gpuVendor: "nvidia", vramGB: 24 }, trainer: { run: async (_job, signal) => {
      trainingSignal = signal;
      return new Promise((_resolve, reject) => { exited = () => reject(new Error("cancelled")); });
    } }, evalPort: { async score() { throw new Error("must not evaluate cancelled job"); } } });
    const job = await runtime.startJob({ id: "running-control", baseModelId: "tiny", datasetId: "control", datasetPath: "unused" });
    expect(job.id).toBe("running-control");
    await vi.waitFor(() => expect(trainingSignal).toBeDefined());
    const next = vi.fn(async () => undefined);
    const queued = await scheduler.enqueue({ id: "next", moduleId: "image", jobType: "control", estimatedVramGB: 1, priority: "background", run: next });
    runtime.cancelJob(job.id);
    expect(trainingSignal?.aborted).toBe(true);
    expect(next).not.toHaveBeenCalled();
    exited();
    await queued.completion;
    expect(next).toHaveBeenCalledTimes(1);
    expect(store.get(job.id)?.state).toBe("failed");
    expect(store.get(job.id)?.error).toBe("cancelled");
  });
});

describe("owned Ollama import", () => {
  function fixture() {
    const { dir } = context();
    const file = join(dir, "control.gguf");
    writeFileSync(file, controlGguf());
    return file;
  }
  it("scales the import limit with the export size", () => {
    expect(importTimeoutMs(1024)).toBe(60000);
    expect(importTimeoutMs(5_403_157_856)).toBe(276000);
  });
  it("rejects a fake export before invoking Ollama", async () => {
    const file = fixture();
    writeFileSync(file, "GGUF-STUB\n");
    const spawn = vi.fn();
    await expect(createOllamaCreatePort(spawn).importGguf(file, "control")).rejects.toThrow("invalid-gguf");
    expect(spawn).not.toHaveBeenCalled();
  });
  it.each(["cancel", "timeout"])("waits for child exit after %s and does not report success", async (mode) => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) });
    const spawn = vi.fn(() => child) as unknown as typeof import("node:child_process").spawn;
    const controller = new AbortController();
    const pending = createOllamaCreatePort(spawn).importGguf(fixture(), "control", controller.signal);
    const assertion = expect(pending).rejects.toThrow(mode === "cancel" ? "cancelled" : "tuning-import-timeout");
    if (mode === "cancel") controller.abort(); else await vi.advanceTimersByTimeAsync(60000);
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit("close", 0);
    await assertion;
  });
});
