/**
 * v2.17.0 T076 (DF-92): a runner error that carries a typed kind keeps it on
 * the pump's error event, beside the unchanged readable message.
 */

import { afterEach, describe, expect, it } from "vitest";
import { GenerationQueue } from "../../../../core/generations/GenerationQueue";
import { pumpOnce, type QueuePumpErrorEvent } from "../../../../core/generations/queuePump";

class KindedError extends Error {
  constructor(message: string, readonly kind: unknown) {
    super(message);
  }
}

describe("queue pump typed error kinds", () => {
  const queues: GenerationQueue[] = [];
  afterEach(() => {
    for (const queue of queues.splice(0)) queue.close();
  });

  async function runFailing(error: Error): Promise<QueuePumpErrorEvent> {
    const queue = new GenerationQueue({ dbPath: ":memory:" });
    queues.push(queue);
    queue.enqueue({ id: "img-1", pillar: "image", jobType: "txt2img", parameters: {} });
    const events: QueuePumpErrorEvent[] = [];
    await pumpOnce(queue, {
      run: async () => {
        throw error;
      },
      onError: (event) => events.push(event),
    });
    expect(queue.get("img-1")?.state).toBe("failed");
    expect(events).toHaveLength(1);
    return events[0]!;
  }

  it("keeps a safe kind beside the message", async () => {
    const message = "image runtime is not ready: weights for model x not found at y";
    expect(await runFailing(new KindedError(message, "weights-missing"))).toEqual({
      kind: "error",
      jobId: "img-1",
      message,
      errorKind: "weights-missing",
    });
  });

  it("drops an unsafe or non-string kind and keeps the message", async () => {
    for (const kind of ["Weights Missing", "x".repeat(80), 42, null]) {
      const event = await runFailing(new KindedError("boom", kind));
      expect(event).toEqual({ kind: "error", jobId: "img-1", message: "boom" });
    }
  });

  it("leaves a plain error untyped", async () => {
    expect(await runFailing(new Error("plain"))).toEqual({ kind: "error", jobId: "img-1", message: "plain" });
  });
});
