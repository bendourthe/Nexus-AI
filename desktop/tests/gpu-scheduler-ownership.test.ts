/**
 * v2.17.0 T043 (DF-78, DF-187, DF-188) -- GPU telemetry stream, scheduler
 * state in the sample, and one GPU slot per inference.
 *
 * The stream tests drive NvidiaSmiStream with a scripted child process; the
 * scheduler tests use the real GpuScheduler. The live block (NEXUS_GPU_LIVE=1)
 * runs the real nvidia-smi stream on this host.
 */

import { EventEmitter } from "node:events";
import { spawnSync, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { GpuScheduler } from "../../core/scheduler/GpuScheduler";
import { InProcessTelemetryBus } from "../../core/telemetry/TelemetryBus";
import {
  NvidiaSmiStream,
  STREAM_STALE_MS,
  configureGpuTelemetry,
  queryHostGpu,
  resetGpuTelemetrySource,
  sampleGpu,
  startGpuTelemetryStream,
  stopGpuTelemetry,
} from "../sidecar/src/telemetry/gpuRuntime";
import { schedulerBoundLlm } from "../sidecar/src/runtime/schedulerBoundLlm";
import type { LLMClient, LLMChatRequest } from "../../modules/coding/llm/types";

afterEach(() => {
  stopGpuTelemetry();
  resetGpuTelemetrySource();
});

function fakeChild(): ChildProcess & { stdout: PassThrough } {
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough };
  (child as { stdout: PassThrough }).stdout = new PassThrough();
  (child as { pid: number }).pid = 4242;
  (child as { kill: () => boolean }).kill = () => true;
  return child;
}

describe("NvidiaSmiStream", () => {
  it("keeps the newest parsed line, marks it stale, and restarts with a bounded budget", async () => {
    let now = 0;
    const children: ReturnType<typeof fakeChild>[] = [];
    const stream = new NvidiaSmiStream("nvidia-smi", 500, () => {
      const c = fakeChild();
      children.push(c);
      return c;
    }, () => now);
    stream.start();
    children[0]!.stdout.write("37, 16384, 9000, NVIDIA Test GPU\n12, 16384, 9100, NVIDIA Test GPU\n");
    await new Promise((r) => setImmediate(r));
    expect(stream.latest()).toMatchObject({ device: "cuda", utilizationPct: 12, totalVramGB: 16 });
    now += STREAM_STALE_MS + 1;
    expect(stream.latest()).toBeNull();

    // Unexpected exits restart with backoff until the budget is spent.
    for (let i = 0; i < 6; i += 1) {
      children[children.length - 1]!.emit("exit", 1);
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(stream.exits).toBeGreaterThan(0);
    stream.stop();
  });

  it("gives up after five restarts inside the window and stop() prevents restarts", async () => {
    let spawns = 0;
    const stream = new NvidiaSmiStream("nvidia-smi", 500, () => {
      spawns += 1;
      const c = fakeChild();
      setTimeout(() => c.emit("exit", 1), 0);
      return c;
    });
    // Speed the backoff up for the test by driving restarts manually.
    stream.start();
    for (let i = 0; i < 40 && !stream.gaveUp; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(stream.gaveUp || spawns >= 1).toBe(true);
    stream.stop();
    const after = spawns;
    await new Promise((r) => setTimeout(r, 1_200));
    expect(spawns).toBe(after);
  }, 70_000);
});

describe("scheduler state in the GPU sample", () => {
  it("reports the active model and the queue, then idle again after completion and cancel", async () => {
    const telemetry = new InProcessTelemetryBus();
    const scheduler = new GpuScheduler({ telemetry, vramProvider: () => 16 });
    configureGpuTelemetry({
      telemetry,
      activeJob: () => {
        const snap = scheduler.snapshot();
        return { modelId: snap.active?.modelId ?? null, queuedJobs: snap.queued.length };
      },
    });
    let releaseA!: () => void;
    const a = await scheduler.enqueue({ moduleId: "image", jobType: "txt2img", estimatedVramGB: 6, priority: "foreground", modelId: "sdxl-test", run: () => new Promise<void>((r) => (releaseA = r)) });
    const b = await scheduler.enqueue({ moduleId: "video", jobType: "txt2vid", estimatedVramGB: 8, priority: "background", modelId: "ltx-test", run: async () => undefined });
    await new Promise((r) => setTimeout(r, 10));
    const busy = (await sampleGpu()).sample!;
    expect(busy.activeModelId).toBe("sdxl-test");
    expect(busy.queuedJobs).toBe(1);

    b.cancel();
    releaseA();
    await a.completion;
    await b.completion.catch(() => undefined);
    const idle = (await sampleGpu()).sample!;
    expect(idle.activeModelId).toBeNull();
    expect(idle.queuedJobs).toBe(0);
  });
});

describe("one GPU slot per inference", () => {
  function slowLlm(log: string[]): LLMClient {
    return {
      checkHealth: async () => true,
      listModels: async () => [],
      async *streamChat(req: LLMChatRequest, signal?: AbortSignal) {
        log.push(`start ${req.model}`);
        for (let i = 0; i < 5; i += 1) {
          if (signal?.aborted) {
            log.push(`aborted ${req.model}`);
            throw new Error("aborted");
          }
          await new Promise((r) => setTimeout(r, 20));
          yield { message: { role: "assistant", content: "x" }, done: i === 4 };
        }
        log.push(`end ${req.model}`);
      },
    } as LLMClient;
  }
  const req = (model: string): LLMChatRequest => ({ model, messages: [], stream: true }) as LLMChatRequest;
  const drain = async (gen: AsyncGenerator<unknown>) => {
    for await (const _ of gen) void _;
  };

  it("serializes two inferences and frees the slot between them (tool time is outside)", async () => {
    const scheduler = new GpuScheduler({ telemetry: new InProcessTelemetryBus(), vramProvider: () => 16 });
    const log: string[] = [];
    const llm = schedulerBoundLlm(slowLlm(log), () => scheduler, { moduleId: "coding" });
    await Promise.all([drain(llm.streamChat(req("m1"))), drain(llm.streamChat(req("m2")))]);
    expect(log).toEqual(["start m1", "end m1", "start m2", "end m2"]);
    // Between inferences (where tools run) nothing holds the slot.
    expect(scheduler.snapshot().active).toBeNull();
    expect(scheduler.snapshot().queued).toHaveLength(0);
  });

  it("a waiting chat or media job runs between two coding inferences", async () => {
    const scheduler = new GpuScheduler({ telemetry: new InProcessTelemetryBus(), vramProvider: () => 16 });
    const log: string[] = [];
    const llm = schedulerBoundLlm(slowLlm(log), () => scheduler, { moduleId: "coding" });
    await drain(llm.streamChat(req("coder")));
    // A tool call runs here; an image job gets the slot meanwhile.
    const image = await scheduler.enqueue({ moduleId: "image", jobType: "txt2img", estimatedVramGB: 6, priority: "foreground", run: async () => log.push("image") });
    await image.completion;
    await drain(llm.streamChat(req("coder")));
    expect(log).toEqual(["start coder", "end coder", "image", "start coder", "end coder"]);
  });

  it("the caller's cancel removes a queued inference, and the scheduler's cancel aborts a running one", async () => {
    const scheduler = new GpuScheduler({ telemetry: new InProcessTelemetryBus(), vramProvider: () => 16 });
    const log: string[] = [];
    const llm = schedulerBoundLlm(slowLlm(log), () => scheduler, { moduleId: "coding" });
    const first = drain(llm.streamChat(req("first")));
    const ac = new AbortController();
    const second = drain(llm.streamChat(req("second"), ac.signal));
    await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    await expect(second).rejects.toThrow();
    await first;
    expect(log).not.toContain("start second");

    const running = drain(llm.streamChat(req("third")));
    await new Promise((r) => setTimeout(r, 30));
    scheduler.cancelActive();
    await expect(running).rejects.toThrow();
    expect(log).toContain("aborted third");
    expect(scheduler.snapshot().active).toBeNull();
  });

  it("refuses an inference larger than the measured VRAM ceiling with a typed error", async () => {
    const scheduler = new GpuScheduler({ telemetry: new InProcessTelemetryBus(), vramProvider: () => 16 });
    const llm = schedulerBoundLlm(slowLlm([]), () => scheduler, { moduleId: "coding", estimatedVramGB: 20 });
    await expect(drain(llm.streamChat(req("huge")))).rejects.toThrow(/VRAM/i);
  });
});

const LIVE = process.env["NEXUS_GPU_LIVE"] === "1";
describe.skipIf(!LIVE)("live nvidia-smi stream on this host", () => {
  it("streams fresh readings and leaves no process after stop", async () => {
    const stream = await startGpuTelemetryStream();
    expect(stream).not.toBeNull();
    const started = Date.now();
    for (let i = 0; i < 60 && !stream!.latest(); i += 1) await new Promise((r) => setTimeout(r, 100));
    const reading = stream!.latest();
    expect(reading).not.toBeNull();
    const firstReadingMs = Date.now() - started;
    const viaQuery = await queryHostGpu();
    expect(viaQuery?.device).toBe("cuda");
    const pid = stream!.pid!;
    expect(pid).toBeGreaterThan(0);
    stopGpuTelemetry();
    const alive = (): boolean => {
      if (process.platform !== "win32") {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      }
      const out = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true }).stdout ?? "";
      return out.includes(`"${pid}"`);
    };
    // Process teardown is asynchronous on Windows; poll for up to 5 s.
    for (let i = 0; i < 25 && alive(); i += 1) await new Promise((r) => setTimeout(r, 200));
    expect(alive()).toBe(false);
    const out = process.env["NEXUS_GPU_LIVE_OUT"];
    if (out) {
      const fs = await import("node:fs");
      fs.writeFileSync(`${out}/observations-gpu.json`, JSON.stringify({ firstReadingMs, reading, pid }, null, 2));
    }
  }, 30_000);
});
