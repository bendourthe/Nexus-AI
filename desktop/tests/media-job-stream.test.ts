/**
 * v2.17.0 T076 (DF-168 / DF-180 / DF-185 / DF-92): media job events reach the
 * native channel in order, once, with typed error kinds, and a cancel is a
 * terminal frame with nothing after it.
 */

import { describe, expect, it } from "vitest";
import { createUsablePng } from "../../core/image/WorkflowMetadata";
import { CodingSessionManager } from "../sidecar/src/coding/sessionManager";
import { MediaJobEventLog } from "../sidecar/src/diffusion/jobEventLog";
import {
  InMemoryDiffusionRuntime,
  type DiffusionEvent,
  type DiffusionRuntimeClient,
} from "../sidecar/src/diffusion/runtimeClient";
import { createStudioRuntime } from "../sidecar/src/generations/studioRuntime";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import { DiffusionJobStreamResponse, MediaJobEventFrame } from "../sidecar/src/protocol";

/** A runtime whose notifications and completion the test releases by hand. */
class ControlledRuntime implements DiffusionRuntimeClient {
  readonly started: Promise<void>;
  private start!: () => void;
  private finish!: (value: unknown) => void;
  private readonly response: Promise<unknown>;
  private readonly buffered = new Map<string, DiffusionEvent[]>();

  constructor() {
    this.started = new Promise<void>((resolve) => (this.start = resolve));
    this.response = new Promise<unknown>((resolve) => (this.finish = resolve));
  }

  call<T = unknown>(method: string): Promise<T> {
    if (method === "job.cancel") return Promise.resolve({ ok: true } as T);
    this.start();
    return this.response as Promise<T>;
  }

  emit(event: DiffusionEvent): void {
    const queue = this.buffered.get(event.jobId) ?? [];
    queue.push(event);
    this.buffered.set(event.jobId, queue);
  }

  complete(value: unknown): void {
    this.finish(value);
  }

  drainEvents(jobId: string): readonly DiffusionEvent[] {
    const queue = this.buffered.get(jobId) ?? [];
    this.buffered.delete(jobId);
    return queue;
  }

  async shutdown(): Promise<void> {}
}

const REQUEST = {
  modelId: "sana-1.6b-1024",
  prompt: "fox",
  width: 512,
  height: 512,
  steps: 4,
  cfgScale: 1.5,
  sampler: "euler_a",
  seed: 1,
};

function contextWith(runtime: DiffusionRuntimeClient) {
  const ctx = createHandlerContext({ pid: 1, platform: process.platform }, new CodingSessionManager(), runtime);
  ctx.studio = createStudioRuntime({ dbPath: ":memory:" });
  const frames: { method: string; params: { jobId: string; seq: number; event: DiffusionEvent } }[] = [];
  ctx.notify = (method, params) => {
    frames.push({ method, params: MediaJobEventFrame.parse(params) as never });
  };
  return { ctx, frames };
}

async function stream(ctx: ReturnType<typeof contextWith>["ctx"], jobId: string, afterSeq = 0, subscriptionId = "sub-1") {
  return DiffusionJobStreamResponse.parse(
    await dispatch("diffusion.job.stream", { jobId, afterSeq, subscriptionId }, ctx),
  );
}

describe("MediaJobEventLog", () => {
  it("numbers events, closes on a terminal event and drops anything after it", () => {
    const log = new MediaJobEventLog();
    log.append("j", [
      { kind: "progress", jobId: "j", step: 1 },
      { kind: "cancelled", jobId: "j" },
      { kind: "progress", jobId: "j", step: 2 },
      { kind: "complete", jobId: "j", png: "late" },
    ]);
    expect(log.after("j", 0).map((f) => [f.seq, f.event.kind])).toEqual([
      [1, "progress"],
      [2, "cancelled"],
    ]);
    expect(log.isTerminal("j")).toBe(true);
    expect(log.dropped("j").afterTerminal).toBe(2);
    expect(log.cancel("j")).toBe(false);
  });

  it("gives the legacy drain its own cursor, independent of stream reads", () => {
    const log = new MediaJobEventLog();
    log.append("j", [{ kind: "progress", jobId: "j", step: 1 }]);
    expect(log.after("j", 0)).toHaveLength(1);
    expect(log.takeLegacy("j")).toHaveLength(1);
    log.append("j", [{ kind: "progress", jobId: "j", step: 2 }]);
    expect(log.takeLegacy("j").map((e) => (e.kind === "progress" ? e.step : null))).toEqual([2]);
    expect(log.after("j", 1).map((f) => f.seq)).toEqual([2]);
  });

  it("records an unchanged queued stage once", () => {
    const log = new MediaJobEventLog();
    const queued: DiffusionEvent = { kind: "progress", jobId: "j", stage: "queued", blockedBy: "chat" };
    log.noteQueued("j", queued);
    log.noteQueued("j", { ...queued });
    log.noteQueued("j", { ...queued, blockedBy: "coding" });
    expect(log.after("j", 0)).toHaveLength(2);
  });

  it("wakes a waiting reader when a frame arrives", async () => {
    const log = new MediaJobEventLog();
    const waited = log.wait("j", 10_000);
    log.append("j", [{ kind: "progress", jobId: "j", step: 1 }]);
    await expect(waited).resolves.toBeUndefined();
  });
});

describe("diffusion.job.stream", () => {
  it("delivers ordered frames over the channel and resumes after a sequence without repeats", async () => {
    const runtime = new ControlledRuntime();
    const { ctx, frames } = contextWith(runtime);
    const { jobId } = (await dispatch("diffusion.txt2img", REQUEST, ctx)) as { jobId: string };
    await runtime.started;
    runtime.emit({ kind: "progress", jobId, stage: "loading" });
    runtime.emit({ kind: "progress", jobId, step: 1, totalSteps: 4 });
    runtime.emit({ kind: "progress", jobId, step: 2, totalSteps: 4 });
    runtime.complete({ pngBase64: createUsablePng().toString("base64") });

    const first = await stream(ctx, jobId);
    expect(first).toMatchObject({ terminal: true, reason: "terminal" });
    expect(frames.every((f) => f.method === "media.job.event" && f.params.jobId === jobId)).toBe(true);
    const seqs = frames.map((f) => f.params.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(frames.map((f) => f.params.event.kind)).toEqual(["progress", "progress", "progress", "complete"]);
    expect(first.lastSeq).toBe(seqs[seqs.length - 1]);

    // A restart resumes after the last applied frame: only the rest arrives.
    frames.length = 0;
    const resumed = await stream(ctx, jobId, 2, "sub-2");
    expect(frames.map((f) => f.params.seq)).toEqual(seqs.slice(2));
    expect(resumed.terminal).toBe(true);

    // The legacy drain still sees every event: the stream took none from it.
    const drained = (await dispatch("diffusion.job.drainEvents", { jobId }, ctx)) as { events: DiffusionEvent[] };
    expect(drained.events.map((e) => e.kind)).toEqual(["progress", "progress", "progress", "complete"]);
  });

  it("ends with a cancelled frame on cancel, and nothing the runtime says later reaches a reader", async () => {
    const runtime = new ControlledRuntime();
    const { ctx, frames } = contextWith(runtime);
    const { jobId } = (await dispatch("diffusion.txt2img", REQUEST, ctx)) as { jobId: string };
    await runtime.started;
    runtime.emit({ kind: "progress", jobId, step: 1, totalSteps: 4 });
    const following = stream(ctx, jobId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await dispatch("generation.queue.cancel", { id: jobId }, ctx);
    const ended = await following;
    expect(ended).toMatchObject({ terminal: true, reason: "terminal" });
    expect(frames.map((f) => f.params.event.kind)).toEqual(["progress", "cancelled"]);

    // The runtime finishes anyway: late progress and output are dropped.
    runtime.emit({ kind: "progress", jobId, step: 4, totalSteps: 4 });
    runtime.complete({ pngBase64: createUsablePng().toString("base64") });
    await new Promise((resolve) => setTimeout(resolve, 50));
    frames.length = 0;
    const after = await stream(ctx, jobId, ended.lastSeq, "sub-late");
    expect(after.terminal).toBe(true);
    expect(frames).toEqual([]);
    expect(ctx.studio!.events.dropped(jobId).afterTerminal).toBeGreaterThan(0);
  });

  it("ends a stream when the renderer unsubscribes", async () => {
    const runtime = new ControlledRuntime();
    const { ctx } = contextWith(runtime);
    const { jobId } = (await dispatch("diffusion.txt2img", REQUEST, ctx)) as { jobId: string };
    await runtime.started;
    const following = stream(ctx, jobId, 0, "sub-unmount");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await dispatch("diffusion.job.unsubscribe", { subscriptionId: "sub-unmount" }, ctx)).toEqual({
      ok: true,
      active: true,
    });
    expect(await following).toMatchObject({ terminal: false, reason: "unsubscribed" });
    expect(await dispatch("diffusion.job.unsubscribe", { subscriptionId: "sub-unmount" }, ctx)).toEqual({
      ok: true,
      active: false,
    });
    runtime.complete({ pngBase64: createUsablePng().toString("base64") });
  });

  it("refuses a job it has never seen", async () => {
    const { ctx } = contextWith(new InMemoryDiffusionRuntime());
    await expect(stream(ctx, "job-nope")).rejects.toThrow(/unknown-media-job/);
  });
});

describe("typed error kinds across the sidecar (DF-92)", () => {
  async function failWith(envelope: Record<string, unknown>) {
    const runtime = new InMemoryDiffusionRuntime();
    runtime.setResponse("sana.txt2img", envelope);
    const { ctx, frames } = contextWith(runtime);
    const { jobId } = (await dispatch("diffusion.txt2img", REQUEST, ctx)) as { jobId: string };
    await stream(ctx, jobId);
    return frames.map((f) => f.params.event).find((e) => e.kind === "error");
  }

  it("carries the Python kind beside the unchanged readable message", async () => {
    const message =
      "image runtime is not ready: controlnet-missing: ControlNet sdxl-controlnet-canny is not installed";
    const error = await failWith({ ok: false, error: "runtime-not-ready", kind: "controlnet-missing", message });
    expect(error).toEqual({ kind: "error", jobId: expect.any(String), message, errorKind: "controlnet-missing" });
  });

  it("drops a kind that is not a safe slug and keeps the message", async () => {
    const error = await failWith({ ok: false, kind: "Bad Kind; rm -rf", message: "image runtime is not ready: odd" });
    expect(error).toMatchObject({ kind: "error", message: "image runtime is not ready: odd" });
    expect(error).not.toHaveProperty("errorKind");
  });

  it("leaves errors without a kind untyped (legacy runtimes)", async () => {
    const error = await failWith({ ok: false, message: "image runtime is not ready: GPU not available" });
    expect(error).not.toHaveProperty("errorKind");
  });
});
