import { expect, it } from "vitest";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import { CodingSessionManager } from "../sidecar/src/coding/sessionManager";
import { createStudioRuntime, closeStudioRuntime } from "../sidecar/src/generations/studioRuntime";
import type { DiffusionRuntimeClient } from "../sidecar/src/diffusion/runtimeClient";

it("forwards queue cancellation to a running video worker and publishes no completion", async () => {
  const calls: string[] = [];
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  let finish!: (value: unknown) => void;
  const response = new Promise<unknown>(resolve => { finish = resolve; });
  const runtime: DiffusionRuntimeClient = {
    call<T>(method: string): Promise<T> {
      calls.push(method);
      if (method === "job.cancel") {
        finish({ ok: false, error: "cancelled", message: "cancelled" });
        return Promise.resolve({ ok: true } as T);
      }
      started();
      return response as Promise<T>;
    },
    drainEvents: () => [], shutdown: async () => {},
  };
  const ctx = createHandlerContext({ pid: 1, platform: process.platform }, new CodingSessionManager(), runtime);
  ctx.studio = createStudioRuntime({ dbPath: ":memory:" });
  try {
    const accepted = await dispatch("diffusion.video.text2video", {
      modelId: "wan2.1-t2v-1.3b", prompt: "a moving boat", width: 854, height: 480,
      durationSeconds: 4, fps: 16, steps: 10, cfgScale: 3.5, sampler: "euler_a", seed: 42,
    }, ctx) as { jobId: string };
    await running;
    await dispatch("generation.queue.cancel", { id: accepted.jobId }, ctx);
    expect(calls).toContain("job.cancel");
    for (let i = 0; i < 30 && ctx.studio.activeHandles.has(accepted.jobId); i++) await new Promise(resolve => setTimeout(resolve, 0));
    const drained = await dispatch("diffusion.job.drainEvents", { jobId: accepted.jobId }, ctx) as { events: { kind: string }[] };
    expect(drained.events.some(event => event.kind === "complete")).toBe(false);
    expect(ctx.studio.queue.get(accepted.jobId)?.state).toBe("failed");
  } finally {
    finish({ ok: false, error: "cancelled" });
    closeStudioRuntime(ctx.studio);
  }
});
