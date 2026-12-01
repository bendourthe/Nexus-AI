// @vitest-environment node
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySubsystem } from "../../modules/coding/storage/MemorySubsystem";
import { InProcessHookBus } from "../../core/lifecycle/HookBus";
import { DAY_MS } from "../../core/memory/DecaySweep";
import { IdleScheduler } from "../sidecar/src/runtime/idleScheduler";
import { registerMemoryMaintenance } from "../sidecar/src/runtime/memoryMaintenance";

const roots: string[] = [], cleanup: Array<() => void> = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-maintenance-boundary-")); roots.push(root);
  const file = path.join(root, "memory.db"), batches: number[] = [], progress: string[] = [];
  let onBatch: (() => Promise<void>) | undefined;
  const memory = new MemorySubsystem({ dbPath: file, embeddingModel: null, scopeId: "project-a", hybridMinCorpus: 100,
    localEmbedder: { dim: 2, backend: "configured", embed: async () => Float32Array.from([1, 0]), embedBatch: async texts => { batches.push(texts.length); await onBatch?.(); return texts.map(() => Float32Array.from([1, 0])); } } });
  const store = memory.memoryStore!; if (!store) throw new Error(memory.failureReason ?? "Real store unavailable");
  const db = new Database(file); let clock = Date.now();
  const scheduler = new IdleScheduler({ now: () => clock }), hookBus = new InProcessHookBus();
  hookBus.on("lifecycle.notification", event => progress.push(event.message));
  const runtime = registerMemoryMaintenance({ scheduler, hookBus, memory: () => memory, settings: { get: () => false }, now: () => clock });
  cleanup.push(() => { runtime.dispose(); scheduler.stop(); db.close(); memory.close(); });
  return { root, file, db, memory, store, scheduler, runtime, batches, progress, now: () => clock, advance: (ms: number) => { clock += ms; }, batch: (callback?: () => Promise<void>) => { onBatch = callback; } };
}
afterEach(() => { for (const close of cleanup.splice(0)) close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const scalar = (db: Database.Database, sql: string): number => (db.prepare(sql).get() as { n: number }).n;

describe("durable idle maintenance boundaries", () => {
  it("rebuilds in batches of32 and detects a content update without a row-count change", async () => {
    const f = fixture(); for (let i = 0; i < 65; i++) await f.store.save("Scoped rebuild record " + i, "fact");
    f.advance(5_000); await f.scheduler.tick(); expect(f.batches).toEqual([32, 32, 1]);
    expect(f.progress.some(message => message.includes("100%"))).toBe(true);
    const before = await f.memory.semanticSearch!.warmRebuild({ scopeId: "project-a" }); expect(before.skipped).toBe(true);
    const row = f.store.listAll()[0]!; await f.store.updateById(row.id, "Updated existing record, same corpus count");
    const after = await f.memory.semanticSearch!.warmRebuild({ scopeId: "project-a" });
    expect(after.skipped).toBe(false); expect(after.fingerprint).not.toBe(before.fingerprint); expect(f.batches).toEqual([32, 32, 1, 32, 32, 1]);
  });
  it("cancels an in-flight rebuild on activity without publishing stale data and retries", async () => {
    const f = fixture(); await f.store.save("Current durable cancellation record", "fact");
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    f.batch(async () => { entered(); await gate; }); f.advance(5_000); const running = f.scheduler.tick(); await ready;
    f.scheduler.notifyActivity(); release(); await running;
    expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.warm-rebuild")?.state).toBe("cancelled"); expect(f.store.count()).toBe(1);
    f.batch(); f.advance(5_000); await f.scheduler.tick(); expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.warm-rebuild")?.state).toBe("ready");
  });
  it("rejects a rebuild if a concurrent canonical update changes its input revision", async () => {
    const f = fixture(), row = await f.store.save("Old durable source text", "fact");
    let changed = false; f.batch(async () => { if (!changed) { changed = true; await f.store.updateById(row.id, "New durable source text"); } });
    f.advance(5_000); await f.scheduler.tick();
    expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.warm-rebuild")).toMatchObject({ state: "failed", message: expect.stringContaining("Memory changed during rebuild") });
    expect(f.store.listAll()[0]?.content).toBe("New durable source text");
    f.batch(); f.advance(30_000); await f.scheduler.tick(); expect(f.runtime.snapshot().workers.find(worker => worker.id === "memory.warm-rebuild")?.state).toBe("ready");
  });
  it("retains decay tombstones for30days across restart and audits exact expiry", async () => {
    const f = fixture(), row = await f.store.save("Old semantic retention record", "fact");
    f.db.prepare("UPDATE memories SET accessed_at=?,access_count=0 WHERE id=?").run(f.now() - 200 * DAY_MS, row.id);
    const provider = f.store.maintenance.decayProvider(f.now()); provider.list(); expect(provider.evict(row.id)).toBe(true);
    expect(f.store.count()).toBe(0); expect(f.db.prepare("SELECT expires_at FROM memory_tombstones WHERE id=?").get(row.id)).toEqual({ expires_at: f.now() + 30 * DAY_MS });
    const reopened = new MemorySubsystem({ dbPath: f.file, embeddingModel: null, scopeId: "project-a" });
    try { expect(reopened.memoryStore!.maintenance.purgeExpired(f.now() + 30 * DAY_MS - 1)).toBe(0); expect(reopened.memoryStore!.maintenance.purgeExpired(f.now() + 30 * DAY_MS)).toBe(1);
      expect(reopened.memoryStore!.queryAudit({ op: "delete" }).map(entry => entry.hookKind)).toEqual(["memory.decay-sweep", "memory.decay-expire"]); } finally { reopened.close(); }
    expect(scalar(f.db, "SELECT COUNT(*) AS n FROM memory_tombstones")).toBe(0);
  });
  it("preserves a concurrently updated decay candidate without a tombstone", async () => {
    const f = fixture(), row = await f.store.save("Old semantic candidate", "fact");
    const provider = f.store.maintenance.decayProvider(f.now()); provider.list(); await f.store.updateById(row.id, "Current canonical candidate");
    expect(provider.evict(row.id)).toBe(false); expect(f.store.listAll()[0]?.content).toBe("Current canonical candidate"); expect(scalar(f.db, "SELECT COUNT(*) AS n FROM memory_tombstones")).toBe(0);
  });
  it("rolls back eviction, tombstone, revision and audit together when durable audit fails", async () => {
    const f = fixture(), row = await f.store.save("Transactional maintenance candidate", "fact");
    const provider = f.store.maintenance.decayProvider(f.now()); provider.list(); const revision = f.store.readSearchRevision();
    f.db.exec("CREATE TRIGGER refuse_decay_audit BEFORE INSERT ON memory_audit_log WHEN NEW.hook_kind='memory.decay-sweep' BEGIN SELECT RAISE(ABORT,'Controlled durable audit failure'); END");
    expect(() => provider.evict(row.id)).toThrow(/Controlled durable audit failure/); expect(f.store.count()).toBe(1); expect(f.store.readSearchRevision()).toBe(revision);
    expect(scalar(f.db, "SELECT COUNT(*) AS n FROM memory_tombstones")).toBe(0); expect(f.store.queryAudit({ op: "delete" })).toEqual([]);
    f.db.exec("DROP TRIGGER refuse_decay_audit"); expect(provider.evict(row.id)).toBe(true);
  });
  it("refuses stale and cross-scope contradiction writes without changing either row", async () => {
    const f = fixture(), loser = await f.store.save("Legacy semantic candidate", "fact"), winner = await f.store.save("Current semantic candidate", "fact");
    const provider = f.store.maintenance.semanticProvider("project-a", () => true); await provider.list(); await f.store.save("Concurrent session mutation", "fact");
    const log = { at: f.now(), winnerId: winner.id, loserId: loser.id, model: "fixture:model", justification: "Controlled verdict", denseSimilarity: 1, bm25Overlap: 0 };
    await expect(provider.markSuperseded(loser.id, winner.id, log)).rejects.toThrow(/changed|revision/i);
    const peer = await f.store.save("Other project semantic candidate", "fact", undefined, { scopeId: "project-b" });
    const current = f.store.maintenance.semanticProvider("project-a", () => true); await current.list();
    await expect(current.markSuperseded(loser.id, peer.id, { ...log, winnerId: peer.id })).rejects.toThrow(/both live rows/);
    expect(f.db.prepare("SELECT superseded_by,memory_resolution_log FROM memories WHERE id=?").get(loser.id)).toEqual({ superseded_by: null, memory_resolution_log: "[]" }); expect(f.store.count({ scopeId: "project-b" })).toBe(1);
  });
  it("rejects malformed stored candidates before any decay mutation", async () => {
    const f = fixture(), row = await f.store.save("Malformed candidate control", "fact"); f.db.prepare("UPDATE memories SET access_count=-1 WHERE id=?").run(row.id);
    const provider = f.store.maintenance.decayProvider(f.now()); expect(() => provider.list()).toThrow(/row is invalid/); expect(f.store.count()).toBe(1); expect(scalar(f.db, "SELECT COUNT(*) AS n FROM memory_tombstones")).toBe(0);
  });
});
