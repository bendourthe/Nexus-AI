/**
 * v2.17.0 T040 -- the weekly Nexus-Hub auto-sync worker is wired to the
 * persisted setting (DF-196#2): unset means ON (v2.2.4 owner decision),
 * explicit false clears it, the legacy key migrates once, and a toggle through
 * the real `skills.autoSync.set` handler re-applies the registration. A real
 * IdleScheduler runs the task once idle, and a failing run does not stop it.
 */

import { describe, expect, it } from "vitest";
import { InMemorySettingsStore } from "../../core/storage/SettingsStore";
import {
  createNexusHubSyncTask,
  NEXUS_HUB_AUTO_SYNC_SETTING_KEY,
  NEXUS_HUB_SYNC_CADENCE_MS,
  NEXUS_HUB_SYNC_TASK_ID,
} from "../../core/skills/NexusHubAutoSync";
import { applyHubAutoSync } from "../sidecar/src/runtime/codingBootstrap";
import { IdleScheduler } from "../sidecar/src/runtime/idleScheduler";
import { handlers } from "../sidecar/src/handlers";

function recordingScheduler() {
  const registered = new Map<string, { cadenceMs: number }>();
  return {
    registered,
    register: (task: { id: string; cadenceMs: number }) => void registered.set(task.id, task),
    unregister: (id: string) => void registered.delete(id),
  };
}

describe("applyHubAutoSync", () => {
  it("registers the weekly task when the setting is unset (declared default ON)", async () => {
    const s = recordingScheduler();
    expect(await applyHubAutoSync(new InMemorySettingsStore(), s as never)).toBe(true);
    expect(s.registered.get(NEXUS_HUB_SYNC_TASK_ID)?.cadenceMs).toBe(NEXUS_HUB_SYNC_CADENCE_MS);
  });

  it("clears the task when the setting is explicitly false", async () => {
    const s = recordingScheduler();
    const settings = new InMemorySettingsStore();
    await applyHubAutoSync(settings, s as never);
    await settings.set(NEXUS_HUB_AUTO_SYNC_SETTING_KEY, false);
    expect(await applyHubAutoSync(settings, s as never)).toBe(false);
    expect(s.registered.has(NEXUS_HUB_SYNC_TASK_ID)).toBe(false);
  });

  it("migrates the legacy devai-hub opt-out forward once", async () => {
    const s = recordingScheduler();
    const settings = new InMemorySettingsStore();
    await settings.set("nexus.skills.autoSync.devai-hub", false);
    expect(await applyHubAutoSync(settings, s as never)).toBe(false);
    expect(await settings.get(NEXUS_HUB_AUTO_SYNC_SETTING_KEY)).toBe(false);
  });

  it("re-applies on a toggle through the real skills.autoSync.set handler", async () => {
    const s = recordingScheduler();
    const settings = new InMemorySettingsStore();
    const ctx = { settings, applyHubAutoSync: () => applyHubAutoSync(settings, s as never) } as never;
    await (handlers as Record<string, (p: unknown, c: unknown) => Promise<unknown>>)["skills.autoSync.set"]!({ enabled: false }, ctx);
    expect(s.registered.has(NEXUS_HUB_SYNC_TASK_ID)).toBe(false);
    await (handlers as Record<string, (p: unknown, c: unknown) => Promise<unknown>>)["skills.autoSync.set"]!({ enabled: true }, ctx);
    expect(s.registered.has(NEXUS_HUB_SYNC_TASK_ID)).toBe(true);
  });
});

describe("weekly task on a real IdleScheduler", () => {
  it("runs once idle, backs off after a failure instead of retrying every tick, then keeps the weekly cadence", async () => {
    let now = 0;
    const intervals: (() => void)[] = [];
    const scheduler = new IdleScheduler({
      tickIntervalMs: 10,
      now: () => now,
      setInterval: (cb: () => void) => (intervals.push(cb), intervals.length),
      clearInterval: () => undefined,
      canRun: () => true,
    } as never);
    let attempts = 0;
    const s = recordingScheduler();
    await applyHubAutoSync(new InMemorySettingsStore(), s as never);
    const task = createNexusHubSyncTask({
      runner: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("offline");
      },
      cadenceMs: 10_000,
      idleThresholdMs: 100,
      failureBackoffMs: 1_000,
      now: () => now,
    });
    scheduler.register(task);
    scheduler.start();
    const tick = async () => {
      intervals[0]?.();
      await new Promise((r) => setTimeout(r, 0));
    };
    now = 150;
    await tick();
    expect(attempts).toBe(1);
    // Within the backoff: many idle ticks, no new network attempt.
    for (const t of [200, 400, 800, 1_100]) {
      now = t;
      await tick();
    }
    expect(attempts).toBe(1);
    // After the backoff the sync is attempted again and succeeds.
    now = 1_200;
    await tick();
    expect(attempts).toBe(2);
    // Success starts the weekly-style cadence: no run until it elapses.
    now = 5_000;
    await tick();
    expect(attempts).toBe(2);
    now = 11_300;
    await tick();
    expect(attempts).toBe(3);
    scheduler.stop();
  });
});
