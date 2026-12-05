/**
 * v2.17.0 T114 (DF-321): a job the app's shutdown cancels is resumed on the
 * next start, not recorded as its own failure. The installed soak lost the
 * batch job that was running at quit ("GPU job ... cancelled before completion").
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GenerationQueue, INTERRUPTED_BY_RESTART } from "../../../../core/generations/GenerationQueue";
import { pumpOnce, type QueuePumpErrorEvent } from "../../../../core/generations/queuePump";

describe("queue pump during shutdown (DF-321)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function cancelAtShutdown(priority: "batch" | "interactive", shuttingDown: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "nexus-pump-shutdown-"));
    dirs.push(dir);
    const dbPath = join(dir, "studio.db");
    const first = new GenerationQueue({ dbPath });
    first.enqueue({ id: "job-1", pillar: "image", jobType: "txt2img", parameters: {}, priority });
    const errors: QueuePumpErrorEvent[] = [];
    await pumpOnce(first, {
      run: async () => {
        throw new Error("GPU job job-1 cancelled before completion.");
      },
      onError: (event) => errors.push(event),
      isShuttingDown: () => shuttingDown,
    });
    const atQuit = first.get("job-1");
    first.close();
    const next = new GenerationQueue({ dbPath });
    const afterRestart = next.get("job-1");
    next.close();
    return { atQuit, afterRestart, errors };
  }

  it("leaves a batch job running at quit and re-queues it on the next start", async () => {
    const { atQuit, afterRestart, errors } = await cancelAtShutdown("batch", true);
    expect(atQuit?.state).toBe("running");
    expect(errors).toEqual([]);
    expect(afterRestart?.state).toBe("queued");
  });

  it("still gives an interactive job its restart reason", async () => {
    const { afterRestart } = await cancelAtShutdown("interactive", true);
    expect(afterRestart?.state).toBe("failed");
    expect(afterRestart?.error).toBe(INTERRUPTED_BY_RESTART);
  });

  it("records a real failure when the app is not shutting down", async () => {
    const { atQuit, errors } = await cancelAtShutdown("batch", false);
    expect(atQuit?.state).toBe("failed");
    expect(errors).toHaveLength(1);
  });
});
