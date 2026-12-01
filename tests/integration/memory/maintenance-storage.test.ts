import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../../../modules/coding/storage/MemoryStore.js";
import { DecaySweep, DAY_MS } from "../../../core/memory/DecaySweep.js";
import { DECAY_TOMBSTONE_RETENTION_MS } from "../../../modules/coding/storage/MemoryMaintenanceStore.js";

const roots: string[] = [], owners = new Set<MemoryStore>();
const now = 2_000_000_000_000; // Explicit clock control, not an observation timestamp.
function open(file: string) { const store = new MemoryStore(file, null, { scopeId: "project-a" }); owners.add(store); return store; }
function fixture() { const root = mkdtempSync(path.join(tmpdir(), "nexus-maintenance-")); roots.push(root); const file = path.join(root, "memory.db"); return { file, store: open(file) }; }
function sql<T>(file: string, operation: (db: Database.Database) => T): T { const db = new Database(file); try { return operation(db); } finally { db.close(); } }
function close(store: MemoryStore) { store.close(); owners.delete(store); }
afterEach(() => { for (const store of owners) store.close(); owners.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("actual semantic maintenance storage", () => {
  it("archives exact decay data, persists across restart, and expires only after 30 days", async () => {
    const { file, store } = fixture();
    const row = await store.save("Old orchard memory with retained bytes", "fact", "legacy-session");
    const pinned = await store.save("Pinned sibling-project memory", "fact", undefined, { scopeId: "project-b" });
    const bytes = Buffer.from(new Float64Array([0.25, 0.75]).buffer);
    sql(file, db => {
      db.prepare("UPDATE memories SET accessed_at=?,access_count=0,embedding=? WHERE id=?").run(now - 200 * DAY_MS, bytes, row.id);
      db.prepare("UPDATE memories SET accessed_at=?,access_count=10 WHERE id=?").run(now - 200 * DAY_MS, pinned.id);
    });
    const revision = store.readSearchRevision(), result = new DecaySweep(store.maintenance.decayProvider(now), { now: () => now }).sweep();
    expect(result.evicted.map(entry => entry.id)).toEqual([row.id]);
    expect(store.readSearchRevision()).not.toBe(revision); expect(store.searchKeyword("orchard")).toEqual([]);
    const archived = sql(file, db => db.prepare("SELECT * FROM memory_tombstones WHERE id=?").get(row.id));
    expect(archived).toMatchObject({ id: row.id, scope_id: "project-a", evicted_at: now, expires_at: now + DECAY_TOMBSTONE_RETENTION_MS });
    if (!archived || typeof archived !== "object" || !("payload" in archived) || typeof archived.payload !== "string") throw new Error("Missing actual tombstone payload");
    expect(JSON.parse(archived.payload)).toMatchObject({ id: row.id, content: row.content, session_id: "legacy-session", embedding: bytes.toString("base64") });
    close(store); const restarted = open(file);
    expect(restarted.count()).toBe(0); expect(restarted.count({ scopeId: "project-b" })).toBe(1);
    expect(sql(file, db => db.prepare("SELECT * FROM memory_tombstones WHERE id=?").get(row.id))).toEqual(archived);
    expect(restarted.maintenance.purgeExpired(now + 29 * DAY_MS)).toBe(0);
    expect(restarted.maintenance.purgeExpired(now + 30 * DAY_MS)).toBe(1);
    expect(restarted.queryAudit({ op: "delete", scopeId: "project-a" }).map(entry => entry.hookKind)).toEqual(["memory.decay-sweep", "memory.decay-expire"]);
    expect(restarted.count({ scopeId: "project-b" })).toBe(1);
  });

  it("keeps a concurrently accessed row and rolls back an actual decay audit failure", async () => {
    const { file, store } = fixture(), row = await store.save("Old orchard candidate", "fact");
    sql(file, db => db.prepare("UPDATE memories SET accessed_at=?,access_count=0 WHERE id=?").run(now - 200 * DAY_MS, row.id));
    const provider = store.maintenance.decayProvider(now); expect([...provider.list()]).toHaveLength(1);
    store.searchKeyword("orchard"); expect(provider.evict(row.id)).toBe(false);
    sql(file, db => db.prepare("UPDATE memories SET accessed_at=?,access_count=0 WHERE id=?").run(now - 200 * DAY_MS, row.id));
    const failing = store.maintenance.decayProvider(now); [...failing.list()]; const revision = store.readSearchRevision();
    sql(file, db => db.exec("CREATE TRIGGER refuse_decay_audit BEFORE INSERT ON memory_audit_log WHEN NEW.hook_kind='memory.decay-sweep' BEGIN SELECT RAISE(ABORT,'actual decay audit failure'); END"));
    expect(() => failing.evict(row.id)).toThrow(/actual decay audit failure/);
    expect(store.readSearchRevision()).toBe(revision); expect(store.count()).toBe(1);
    expect(sql(file, db => db.prepare("SELECT count(*) AS count FROM memory_tombstones").get())).toEqual({ count: 0 });
  });

  it("persists scoped supersession/logs, excludes the loser from all live reads and retains it across restart", async () => {
    const { file, store } = fixture(), loser = await store.save("Legacy orchard instruction uses an obsolete transport", "fact"), winner = await store.save("Current orchard instruction uses the maintained transport", "fact");
    const provider = store.maintenance.semanticProvider("project-a", () => true);
    expect([...await provider.list()]).toHaveLength(2);
    const log = { at: now, winnerId: winner.id, loserId: loser.id, model: "gemma4:e4b", justification: "Controlled adjudication output", denseSimilarity: 0.95, bm25Overlap: 0.2 };
    await provider.markSuperseded(loser.id, winner.id, log);
    expect(store.searchKeyword("obsolete")).toEqual([]);
    expect(store.findMatchingEntry(loser.content)).toBeNull();
    expect(store.listAll().map(row => row.id)).toEqual([winner.id]);
    expect(store.exportMemoryTransfer("project-a").rows.map(row => row.id)).toEqual([winner.id]);
    expect(store.queryAudit({ scopeId: "project-a" }).filter(row => row.hookKind === "memory.contradiction-sweep")).toHaveLength(1);
    close(store); const restarted = open(file);
    expect(restarted.count()).toBe(1);
    expect(sql(file, db => db.prepare("SELECT superseded_by,memory_resolution_log FROM memories WHERE id=?").get(loser.id))).toEqual({ superseded_by: winner.id, memory_resolution_log: JSON.stringify([log]) });
    expect([...await restarted.maintenance.semanticProvider("project-a", () => true).list()].find(row => row.id === loser.id)?.supersededBy).toBe(winner.id);
  });

  it("rejects changed revisions, disabled policy and foreign winners without mutation", async () => {
    const { file, store } = fixture(), loser = await store.save("Original candidate with a scoped decision", "fact"), winner = await store.save("Other candidate with a scoped decision", "fact"), foreign = await store.save("Foreign candidate is not a permitted winner", "fact", undefined, { scopeId: "project-b" });
    const log = { at: now, winnerId: winner.id, loserId: loser.id, model: "gemma4:e4b", justification: "Controlled decision", denseSimilarity: 0.95, bm25Overlap: 0.2 };
    const stale = store.maintenance.semanticProvider("project-a", () => true); await stale.list();
    await store.save("New concurrent session memory", "fact");
    await expect(stale.markSuperseded(loser.id, winner.id, log)).rejects.toThrow(/changed while/);
    let enabled = true; const disabled = store.maintenance.semanticProvider("project-a", () => enabled); await disabled.list(); enabled = false;
    await expect(disabled.markSuperseded(loser.id, winner.id, log)).rejects.toThrow(/disabled/);
    const crossScope = store.maintenance.semanticProvider("project-a", () => true);
    await expect(crossScope.markSuperseded(loser.id, foreign.id, { ...log, winnerId: foreign.id })).rejects.toThrow(/both live rows/);
    expect(sql(file, db => db.prepare("SELECT superseded_by,memory_resolution_log FROM memories WHERE id=?").get(loser.id))).toEqual({ superseded_by: null, memory_resolution_log: "[]" });
    expect(store.queryAudit({ scopeId: "project-a" }).filter(row => row.hookKind === "memory.contradiction-sweep")).toEqual([]);
  });

  it("rolls back supersession and its generation when its actual audit insert fails", async () => {
    const { file, store } = fixture(), loser = await store.save("Old scoped resolution candidate", "fact"), winner = await store.save("New scoped resolution candidate", "fact");
    const provider = store.maintenance.semanticProvider("project-a", () => true); await provider.list(); const revision = store.readSearchRevision();
    sql(file, db => db.exec("CREATE TRIGGER refuse_resolution_audit BEFORE INSERT ON memory_audit_log WHEN NEW.hook_kind='memory.contradiction-sweep' BEGIN SELECT RAISE(ABORT,'actual resolution audit failure'); END"));
    await expect(provider.markSuperseded(loser.id, winner.id, { at: now, winnerId: winner.id, loserId: loser.id, model: "gemma4:e4b", justification: "Controlled decision", denseSimilarity: 0.95, bm25Overlap: 0.2 })).rejects.toThrow(/actual resolution audit failure/);
    expect(store.readSearchRevision()).toBe(revision);
    expect(sql(file, db => db.prepare("SELECT superseded_by,memory_resolution_log FROM memories WHERE id=?").get(loser.id))).toEqual({ superseded_by: null, memory_resolution_log: "[]" });
  });

  it("refuses a future maintenance schema without rewriting its records or version", async () => {
    const { file, store } = fixture(), row = await store.save("Preserve future-schema memory", "fact"); close(store);
    sql(file, db => db.exec("UPDATE memory_maintenance_schema SET version=99 WHERE id=1"));
    expect(() => open(file)).toThrow(/unsupported/);
    expect(sql(file, db => db.prepare("SELECT content FROM memories WHERE id=?").get(row.id))).toEqual({ content: row.content });
    expect(sql(file, db => db.prepare("SELECT version FROM memory_maintenance_schema WHERE id=1").get())).toEqual({ version: 99 });
  });
});
