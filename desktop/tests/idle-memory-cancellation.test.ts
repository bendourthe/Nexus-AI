import { describe, expect, it } from "vitest";
import { IdleScheduler } from "../sidecar/src/runtime/idleScheduler";

describe("maintenance scheduler activity and cancellation", () => {
  it("does not start workers during an active session", async () => {
    let busy = true, runs = 0;
    const scheduler = new IdleScheduler({ now: () => 10_000, canRun: () => !busy });
    scheduler.register({ id: "maintenance", idleThresholdMs: 0, cadenceMs: 1000, run: async () => { runs++; } });
    await scheduler.tick(); expect(runs).toBe(0);
    busy = false; await scheduler.tick(); expect(runs).toBe(1);
  });

  it("aborts on fresh activity, rechecks idle between tasks and leaves cancellation due", async () => {
    let now = 1000, first = 0, second = 0;
    const scheduler = new IdleScheduler({ now: () => now });
    scheduler.register({ id: "first", idleThresholdMs: 5000, cadenceMs: 86_400_000, run: async signal => {
      first++;
      if (first === 1) { scheduler.notifyActivity(); expect(signal?.aborted).toBe(true); }
    } });
    scheduler.register({ id: "second", idleThresholdMs: 5000, cadenceMs: 86_400_000, run: async () => { second++; } });
    now += 5000; await scheduler.tick(); expect(first).toBe(1); expect(second).toBe(0);
    now += 5000; await scheduler.tick(); expect(first).toBe(2); expect(second).toBe(1);
  });

  it("aborts the active worker and starts no further work after stop", async () => {
    let signal: AbortSignal | undefined, finish: (() => void) | undefined, runs = 0;
    const scheduler = new IdleScheduler({ now: () => 1000 });
    scheduler.register({ id: "active", idleThresholdMs: 0, cadenceMs: 1, run: async activeSignal => {
      signal = activeSignal; runs++; await new Promise<void>(resolve => { finish = resolve; });
    } });
    const tick = scheduler.tick(); scheduler.stop(); expect(signal?.aborted).toBe(true); finish?.(); await tick;
    await scheduler.tick(); expect(runs).toBe(1);
  });
});
