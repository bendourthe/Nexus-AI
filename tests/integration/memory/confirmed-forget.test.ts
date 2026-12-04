import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySubsystem } from "../../../modules/coding/storage/MemorySubsystem.js";
import { MemoryRecordRef, type MemoryRecordRefT } from "../../../core/memory/records.js";
import type { Embedder } from "../../../core/memory/LocalEmbedder.js";

const roots: string[] = [], owners = new Set<MemorySubsystem>();
function temporary() { const root = mkdtempSync(path.join(tmpdir(), "nexus-forget-")); roots.push(root); return root; }
function open(root: string, scopeId = "project-a") {
  const control: Embedder = { dim: 2, backend: "configured", embed: async () => Float32Array.from([1, 0]), embedBatch: async texts => texts.map(() => Float32Array.from([1, 0])) };
  const storage = new MemorySubsystem({ dbPath: path.join(root, "memory.db"), scopeId, embeddingModel: null, localEmbedder: control, hybridMinCorpus: 0 });
  owners.add(storage);
  if (!storage.isReady || !storage.memoryStore || !storage.workingMemory || !storage.episodicMemory || !storage.graphMemory || !storage.semanticSearch) throw new Error(storage.failureReason ?? "Missing actual memory owner");
  return { storage, semantic: storage.memoryStore, working: storage.workingMemory, episodic: storage.episodicMemory, graph: storage.graphMemory, search: storage.semanticSearch };
}
function close(storage: MemorySubsystem) { storage.close(); owners.delete(storage); }
afterEach(() => { for (const storage of owners) storage.close(); owners.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function seed(owner: ReturnType<typeof open>, marker: string) {
  owner.working.setCurrentTask(`${marker} working-state`);
  await owner.semantic.save(`${marker} semantic-row`, "fact", `${marker}-legacy-session`);
  await owner.episodic.record({ sessionId: `${marker}-session`, action: "event", context: `${marker} episodic-row`, outcome: null, timestamp: Date.now(),
    provenance: { source: "llm_extracted", sourceSessionId: `${marker}-session`, sourceMessageId: null, timestamp: Date.now(), confidence: 0.5 }, tags: [] });
  owner.graph.upsertRelation(`${marker} source`, "concept", `${marker} target`, "concept", "depends_on", { source: "llm_extracted", sourceSessionId: null, sourceMessageId: null, timestamp: Date.now(), confidence: 0.5 });
  await owner.search.initialized;
}
function reference(storage: MemorySubsystem, layer: MemoryRecordRefT["layer"], kind?: "entity" | "relation"): MemoryRecordRefT {
  const record = storage.snapshotRecords("project-a").records.find(record => record.ref.layer === layer && (kind === undefined || record.ref.graphKind === kind));
  if (!record) throw new Error(`Missing actual ${layer} record`);
  return record.ref;
}
function rawState(root: string) {
  const db = new Database(path.join(root, "memory.db"), { readonly: true });
  try { return { memories: db.prepare("SELECT id,scope_id FROM memories ORDER BY id").all(), working: db.prepare("SELECT scope_key,state FROM working_memory ORDER BY scope_key").all(),
    episodic: db.prepare("SELECT id,scope_id FROM episodic_events ORDER BY id").all(), entities: db.prepare("SELECT id,scope_id FROM graph_entities ORDER BY id").all(),
    relations: db.prepare("SELECT id,scope_id FROM graph_relations ORDER BY id").all(), revisions: db.prepare("SELECT * FROM memory_scope_state ORDER BY scope_key,layer").all(),
    auditCount: db.prepare("SELECT count(*) AS count FROM memory_audit_log").get() }; } finally { db.close(); }
}

describe("confirmed four-layer persistent Forget", () => {
  it("deletes individual records in every layer, invalidates retrieval, persists after restart and preserves other projects", async () => {
    const root = temporary(), a = open(root), b = open(root, "project-b");
    await seed(a, "OrchardA"); await seed(b, "OrchardB");
    const other = b.storage.snapshotRecords("project-b");
    expect((await a.search.search("OrchardA", 10, { scopeId: "project-a" })).length).toBeGreaterThan(0);
    for (const layer of ["working", "episodic", "semantic", "graph"] as const) {
      const ref = reference(a.storage, layer, layer === "graph" ? "entity" : undefined);
      const revision = a.storage.readSearchRevision({ scopeId: "project-a" });
      const preview = a.storage.previewForget(ref);
      expect(preview.existed).toBe(true);
      expect(preview.affectedRecords).toBe(layer === "graph" ? 2 : 1);
      expect(a.storage.forgetRecord(ref, true)).toBe(true);
      expect(a.storage.readSearchRevision({ scopeId: "project-a" })).not.toBe(revision);
      expect(a.storage.snapshotRecords("project-a").records.some(record => record.ref.id === ref.id && record.ref.graphKind === ref.graphKind)).toBe(false);
      await expect(a.semantic.save("stale producer must not recreate forgotten data", "fact", undefined, { sourceVersion: { scopeId: ref.scopeId, layer: ref.layer, generation: ref.generation, revision: ref.revision } })).rejects.toThrow(/changed while/);
    }
    expect(await a.search.search("semantic-row", 10, { scopeId: "project-a" })).toEqual([]);
    expect(a.semantic.searchKeyword("semantic-row")).toEqual([]);
    expect(a.episodic.searchKeyword("episodic-row")).toEqual([]);
    expect(a.working.getState().currentTask).toBeNull();
    expect(b.storage.snapshotRecords("project-b")).toEqual(other);
    const deletes = a.semantic.queryAudit({ op: "delete", scopeId: "project-a" });
    expect(deletes).toHaveLength(5);
    expect(deletes.find(row => row.tier === "semantic")?.sessionId).toBe("OrchardA-legacy-session");
    close(a.storage); close(b.storage);
    const reopened = open(root);
    const snapshot = reopened.storage.snapshotRecords("project-a");
    expect(snapshot.totals).toEqual({ working: 0, episodic: 0, semantic: 0, graph: 1 });
    expect(reopened.semantic.searchKeyword("OrchardA")).toEqual([]);
    expect(reopened.storage.snapshotRecords("project-b")).toEqual(other);
  });

  it("returns false for absent records without changing revisions or audit rows", () => {
    const root = temporary(), { storage } = open(root);
    const ref = { id: "absent-record", layer: "semantic", scopeId: "project-a", generation: 0, revision: 0 };
    const before = rawState(root);
    expect(storage.previewForget(ref)).toMatchObject({ existed: false, affectedRecords: 0 });
    expect(storage.forgetRecord(ref, true)).toBe(false);
    expect(rawState(root)).toEqual(before);
  });

  it("rejects missing authorization, stale revision and invalid reference metadata before mutation", async () => {
    const root = temporary(), a = open(root); await seed(a, "ScopeA");
    const ref = reference(a.storage, "semantic");
    const before = rawState(root);
    expect(() => a.storage.forgetRecord(ref, false)).toThrow(/confirmation/);
    for (const invalid of [{ ...ref, id: " " }, { ...ref, scopeId: "" }, { ...ref, revision: -1 }, { ...ref, graphKind: "entity" }, { ...ref, trusted: true }]) {
      expect(() => a.storage.forgetRecord(invalid, true)).toThrow();
    }
    expect(rawState(root)).toEqual(before);
    await a.semantic.save("concurrent committed row", "fact");
    const concurrent = rawState(root);
    expect(() => a.storage.forgetRecord(ref, true)).toThrow(/changed while/);
    expect(rawState(root)).toEqual(concurrent);
  });

  it("rolls back an actual graph deletion and every cascade/audit/revision on SQLite audit failure", async () => {
    const root = temporary(), a = open(root); await seed(a, "Rollback");
    const ref = reference(a.storage, "graph", "entity"), before = rawState(root);
    const db = new Database(path.join(root, "memory.db"));
    try { db.exec("CREATE TRIGGER refuse_forget_audit BEFORE INSERT ON memory_audit_log WHEN NEW.op = 'delete' BEGIN SELECT RAISE(ABORT,'actual Forget audit refusal'); END"); } finally { db.close(); }
    expect(() => a.storage.forgetRecord(ref, true)).toThrow(/actual Forget audit refusal/);
    expect(rawState(root)).toEqual(before);
  });

  it("deletes a graph relation individually and refuses a cross-scope entity cascade", async () => {
    const root = temporary(), a = open(root); await seed(a, "GraphScope");
    const relation = reference(a.storage, "graph", "relation");
    expect(a.storage.previewForget(relation).affectedRecords).toBe(1);
    expect(a.storage.forgetRecord(relation, true)).toBe(true);
    expect(a.storage.snapshotRecords("project-a").totals.graph).toBe(2);
    a.graph.upsertRelation("GraphScope source", "concept", "GraphScope target", "concept", "depends_on", { source: "llm_extracted", sourceSessionId: null, sourceMessageId: null, timestamp: Date.now(), confidence: 0.5 });
    const entity = reference(a.storage, "graph", "entity");
    const db = new Database(path.join(root, "memory.db"));
    try { db.prepare("UPDATE graph_relations SET scope_id = 'project-b'").run(); } finally { db.close(); }
    const corrupt = rawState(root);
    expect(() => a.storage.previewForget(entity)).toThrow(/cross-scope/);
    expect(() => a.storage.forgetRecord(entity, true)).toThrow(/cross-scope/);
    expect(rawState(root)).toEqual(corrupt);
  });

  it("redacts before the display cap and keeps all four revision families visible", async () => {
    const root = temporary(), a = open(root);
    const border = String.fromCharCode(45).repeat(5), nl = String.fromCharCode(10);
    const secret = `${border}BEGIN PRIVATE KEY${border}${nl}private-key-control-${"not-secret!".repeat(900)}${nl}${border}END PRIVATE KEY${border}`;
    await a.semantic.save(secret, "fact");
    const snapshot = a.storage.snapshotRecords("project-a");
    expect(snapshot.records[0]!.content).not.toContain("private-key-control");
    expect(snapshot.records[0]!.content.length).toBeLessThanOrEqual(4096);
    const token = a.storage.readSearchRevision({ scopeId: "project-a" });
    a.working.setCurrentTask("working changes affect retrieval epoch");
    expect(a.storage.readSearchRevision({ scopeId: "project-a" })).not.toBe(token);
    expect(() => MemoryRecordRef.parse({ ...snapshot.records[0]!.ref, graphKind: "entity" })).toThrow();
  });
});
