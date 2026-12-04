/**
 * v2.17.0 T043 (DF-188) -- one GPU slot per inference, not per agent turn.
 *
 * The coding pillar used to run a whole agent turn -- every model call and
 * every tool call between them -- inside one scheduler job, so file reads,
 * terminal commands and test runs held the GPU slot and blocked Chat, Image
 * and Video. This wrapper makes each `streamChat` call a scheduler job of its
 * own: it waits for the slot (FIFO, foreground first, VRAM-checked), streams
 * while holding it, and releases it when the stream ends, fails or is
 * cancelled. Tool calls run between inferences, outside the scheduler.
 *
 * Cancelling the caller's signal cancels the queued or running job; the
 * scheduler's own cancel (`generation.scheduler.cancelActive`) aborts the
 * stream. Without a scheduler the client streams directly.
 */

import type { GpuModuleId, GpuScheduler } from "../../../../core/scheduler/GpuScheduler.js";
import type { LLMChatRequest, LLMClient, LLMStreamChunk } from "../../../../modules/coding/llm/types.js";

export interface SchedulerBoundOptions {
  readonly moduleId: GpuModuleId;
  /** Working-set estimate for the scheduler's VRAM gate. Default 4 GB. */
  readonly estimatedVramGB?: number;
}

export function schedulerBoundLlm(
  llm: LLMClient,
  scheduler: () => GpuScheduler | undefined,
  opts: SchedulerBoundOptions,
): LLMClient {
  // Prototype delegation keeps every other method (and its `this`) intact.
  const bound = Object.create(llm) as LLMClient;
  bound.streamChat = (request: LLMChatRequest, signal?: AbortSignal) => stream(request, signal);
  return bound;

  async function* stream(request: LLMChatRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamChunk> {
    const s = scheduler();
    if (!s) {
      yield* llm.streamChat(request, signal);
      return;
    }
    signal?.throwIfAborted();
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let admit!: (jobSignal: AbortSignal) => void;
    const admitted = new Promise<AbortSignal>((resolve) => (admit = resolve));
    const handle = await s.enqueue({
      moduleId: opts.moduleId,
      jobType: "tokens",
      estimatedVramGB: opts.estimatedVramGB ?? 4,
      priority: "foreground",
      modelId: request.model,
      run: async (jobSignal) => {
        admit(jobSignal);
        await released;
      },
    });
    const onAbort = (): void => handle.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const jobSignal = await Promise.race([
        admitted,
        handle.completion.then(
          () => {
            throw new Error("the GPU job ended before it was admitted");
          },
          (err: unknown) => {
            throw err instanceof Error ? err : new Error(String(err));
          },
        ),
      ]);
      const combined = signal ? AbortSignal.any([signal, jobSignal]) : jobSignal;
      yield* llm.streamChat(request, combined);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release();
      await handle.completion.catch(() => undefined);
    }
  }
}
