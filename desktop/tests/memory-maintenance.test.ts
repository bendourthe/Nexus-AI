// @vitest-environment node
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemorySubsystem } from "../../modules/coding/storage/MemorySubsystem";
import { InProcessHookBus } from "../../core/lifecycle/HookBus";
import { MEMORY_CONSOLIDATION_KEY } from "../../core/memory/maintenance";
import { DAY_MS } from "../../core/memory/DecaySweep";
import { IdleScheduler } from "../sidecar/src/runtime/idleScheduler";
import { registerMemoryMaintenance, type MemoryMaintenanceRuntime } from "../sidecar/src/runtime/memoryMaintenance";
import { createSettingsRuntime } from "../sidecar/src/runtime/settingsRuntime";

const fixtures: Array<{ root: string; memory: MemorySubsystem; scheduler: IdleScheduler; runtime: MemoryMaintenanceRuntime }> = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-idle-memory-")), file = path.join(root, "memory.db");
  let clock = Date.now(), memoryRequests = 0, modelFactories = 0, modelCalls = 0, failModel = false;
  const memory = new MemorySubsystem({ dbPath: file, embeddingModel: null, scopeId: "project-a", hybridMinCorpus: 100,
    localEmbedder: { dim: 2, backend: "configured", embed: async () => Float32Array.from([1, 0]), embedBatch: async texts => texts.map(() => Float32Array.from([1, 0])) } });
  const settings = createSettingsRuntime({ home: path.join(root, "settings") }).port;
  const scheduler = new IdleScheduler({ now: () => clock }), hookBus = new InProcessHookBus(), notifications: string[] = [];
  hookBus.on("lifecycle.notification", event => { notifications.push(event.message); });
  const options = { scheduler, settings, hookBus, now: () => clock, memory: () => { memoryRequests++; return memory; }, adjudicator: async () => {
    modelFactories++;
    return { model: "gemma4:e4b", chat: async () => { modelCalls++; if (failModel) throw new Error("Controlled local transport failure"); return JSON.stringify({ winner: "B", justification: "Explicit scripted adjudication control" }); } };
  } };
  const runtime = registerMemoryMaintenance(options); fixtures.push({ root, memory, scheduler, runtime });
  if (!memory.memoryStore) throw new Error(memory.failureReason ?? "Actual memory store unavailable");
  return { file, memory, store: memory.memoryStore, scheduler, settings, runtime, options, hookBus, notifications,
    advance: (ms: number) => { clock += ms; }, now: () => clock,
    counts: () => ({ memoryRequests, modelFactories, modelCalls }), failModel: (value: boolean) => { failModel = value; } };
}
afterEach(() => { for (const f of fixtures) { f.runtime.dispose(); f.scheduler.stop(); f.memory.close(); } for (const f of fixtures.splice(0)) rmSync(f.root, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe("production memory worker registration controls", () => {
  it("registers once, warms at five seconds and keeps the disabled contradiction leg at zero work", async () => {
    const f = fixture(); await f.store.save("orchard idle source", "fact");
    const semantic = vi.spyOn(f.store.maintenance, "semanticProvider");
    expect(registerMemoryMaintenance(f.options)).toBe(f.runtime); expect(f.scheduler.size()).toBe(3);
    f.advance(4999); await f.scheduler.tick(); expect(f.counts().memoryRequests).toBe(0);
    f.advance(1); await f.scheduler.tick();
    expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.warm-rebuild")?.state).toBe("ready");
    expect(f.notifications.some(message => message.includes("100%"))).toBe(true);
    f.advance(5 * 60_000); await f.scheduler.tick();
    expect(f.runtime.snapshot()).toMatchObject({ consolidationEnabled: false });
    expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.contradiction-sweep")?.state).toBe("disabled");
    expect(semantic).not.toHaveBeenCalled(); expect(f.counts()).toMatchObject({ modelFactories: 0, modelCalls: 0 });
    const before = f.counts().memoryRequests; f.advance(1000); await f.scheduler.tick(); expect(f.counts().memoryRequests).toBe(before);
    f.runtime.dispose(); expect(f.scheduler.size()).toBe(0);
  });

  it("rereads the persisted opt-in and preserves its scoped actual resolution after restart", async () => {
    const f = fixture();
    const a = await f.store.save("Legacy destination follows the obsolete deployment transport", "fact");
    const b = await f.store.save("Current packaging ships through maintained installer channels", "fact");
    const db = new Database(f.file); try { db.prepare("UPDATE memories SET created_at=1 WHERE id=?").run(a.id); db.prepare("UPDATE memories SET created_at=2 WHERE id=?").run(b.id); } finally { db.close(); }
    f.advance(5 * 60_000); await f.scheduler.tick(); expect(f.counts().modelCalls).toBe(0);
    f.settings.set(MEMORY_CONSOLIDATION_KEY, true);
    expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.contradiction-sweep")?.state).toBe("queued");
    f.advance(60 * 60_000); await f.scheduler.tick();
    expect(f.counts()).toMatchObject({ modelFactories: 1, modelCalls: 1 });
    expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.contradiction-sweep")?.state).toBe("ready");
    expect(f.store.listAll().map(row => row.id)).toEqual([b.id]);
    const peer = new Database(f.file, { readonly: true });
    try { expect(peer.prepare("SELECT superseded_by FROM memories WHERE id=?").get(a.id)).toEqual({ superseded_by: b.id }); } finally { peer.close(); }
    const reopened = new MemorySubsystem({ dbPath: f.file, embeddingModel: null, scopeId: "project-a" });
    try { expect(reopened.memoryStore?.listAll().map(row => row.id)).toEqual([b.id]); } finally { reopened.close(); }
    f.settings.set(MEMORY_CONSOLIDATION_KEY, false); f.advance(60 * 60_000); await f.scheduler.tick();
    expect(f.counts().modelCalls).toBe(1);
  });

  it("runs semantic decay at its due idle window and keeps the daily cadence", async () => {
    const f = fixture(), row = await f.store.save("Aged decay control", "fact");
    const db = new Database(f.file); try { db.prepare("UPDATE memories SET accessed_at=?,access_count=0 WHERE id=?").run(f.now() - 200 * DAY_MS, row.id); } finally { db.close(); }
    f.advance(5 * 60_000 - 1); await f.scheduler.tick(); expect(f.store.count()).toBe(1);
    f.advance(1); await f.scheduler.tick(); expect(f.store.count()).toBe(0);
    const before = f.counts().memoryRequests;
    f.advance(DAY_MS - 1); await f.scheduler.tick();
    // Warm rebuild has its own earlier five-second entry and may become due here.
    const decay = f.runtime.snapshot().workers.find(worker => worker.id === "memory.decay-sweep");
    expect(decay?.lastFinishedAt).toBe(f.now() - (DAY_MS - 1));
    expect(f.counts().memoryRequests).toBeGreaterThanOrEqual(before);
    f.advance(1); await f.scheduler.tick();
    expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.decay-sweep")?.lastFinishedAt).toBe(f.now());
  });

  // The scheduler clock is injected, but these DB operations use real disk.
  it("reports actual model failure, retains live rows and bounds retries", { timeout: 10_000 }, async () => {
    const f = fixture(); await f.store.save("A distinct first semantic candidate with substantial source text", "fact"); await f.store.save("Completely separate second instruction about installation behavior", "fact");
    f.settings.set(MEMORY_CONSOLIDATION_KEY, true); f.failModel(true);
    f.advance(5 * 60_000); await f.scheduler.tick();
    expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.contradiction-sweep")).toMatchObject({ state: "failed", message: "Controlled local transport failure" });
    expect(f.store.count()).toBe(2); expect(f.counts().modelCalls).toBe(1);
    f.advance(29_999); await f.scheduler.tick(); expect(f.counts().modelCalls).toBe(1);
    f.failModel(false); f.advance(1); await f.scheduler.tick(); expect(f.counts().modelCalls).toBe(2);
    expect(f.store.count()).toBe(1);
  });
});
