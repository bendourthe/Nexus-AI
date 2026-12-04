import { afterAll, afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryStore } from "../../../modules/coding/storage/MemoryStore.js";
import { EpisodicMemory } from "../../../modules/coding/storage/EpisodicMemory.js";
import { GraphMemory } from "../../../modules/coding/storage/GraphMemory.js";
import { InMemoryMemoryHub } from "../../../core/memory/MemoryHub.js";
import type { EmbeddingClient } from "../../../modules/coding/storage/EmbeddingClient.js";
import { mockOf } from "../../helpers/factories.js";
import { MemorySubsystem } from "../../../modules/coding/storage/MemorySubsystem.js";
import { WorkingMemory } from "../../../modules/coding/storage/WorkingMemory.js";
import { WorkingMemoryStore } from "../../../modules/coding/storage/WorkingMemoryStore.js";
import { MemoryScopeState } from "../../../modules/coding/storage/MemoryScopeState.js";
import { Bm25Index } from "../../../core/memory/Bm25Index.js";
import { DenseIndex } from "../../../core/memory/DenseIndex.js";
import { HybridRetriever } from "../../../core/memory/HybridRetriever.js";
import type { MemoryHit } from "../../../core/memory/MemoryHub.js";
import type { Message } from "../../../modules/coding/chat/types.js";

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-memory-scopes-"));
const databases: Database.Database[] = [];
let next = 0;
const provenance = { sessionId: "session-a", hookKind: "lifecycle.tool.post", toolName: "read_file" };
const source = { source: "tool_verified" as const, sourceSessionId: "session-a", sourceMessageId: "message-a", timestamp: 1, confidence: 0.8 };
function open(file = path.join(scratch, `${next++}.db`)) {
  const db = new Database(file); databases.push(db); return db;
}
function event(scopeId: string | null, content = "tenant overlap") {
  return { sessionId: "session-a", action: "read_file", context: content, outcome: null, timestamp: 1, provenance: source, tags: [], scopeId, lifecycleProvenance: provenance };
}

function legacyGraph(db: Database.Database, orphan = false) {
  db.pragma("foreign_keys = OFF");
  db.exec(`
    CREATE TABLE graph_entities (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, properties TEXT DEFAULT '{}', first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, mention_count INTEGER DEFAULT 1, UNIQUE(name,type));
    CREATE TABLE graph_relations (id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES graph_entities(id), target_id TEXT NOT NULL REFERENCES graph_entities(id), type TEXT NOT NULL, weight REAL DEFAULT 0.5, source TEXT NOT NULL, confidence REAL DEFAULT 0.5, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, UNIQUE(source_id,target_id,type));
    INSERT INTO graph_entities VALUES ('legacy-a','legacy-file','file','{}',1,1,1),('legacy-b','legacy-symbol','function','{}',1,1,1);
  `);
  db.prepare("INSERT INTO graph_relations VALUES ('legacy-edge','legacy-a',?,'calls',0.5,'tool_verified',0.8,1,1)").run(orphan ? "missing-target" : "legacy-b");
  db.pragma("foreign_keys = ON");
}

afterEach(() => { for (const db of databases.splice(0)) if (db.open) db.close(); });
afterAll(() => {
  if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-memory-scopes-")) throw new Error("Unexpected memory test directory");
  rmSync(scratch, { recursive: true, force: true });
});

describe("persistent memory scope boundaries", () => {
  it("does not resurrect a forgotten compaction batch or duplicate a concurrent committed observation", async () => {
    const db = open(); let finish!: (vectors: number[][]) => void;
    let waiting = new Promise<number[][]>(resolve => { finish = resolve; });
    const embedder = mockOf<EmbeddingClient>({ embedBatch: () => waiting });
    const batch = new MemoryStore(db, embedder, { scopeId: "project-a" });
    const owner = new MemoryStore(db, null, { scopeId: "project-a" });
    const messages = [{ role: "user", content: "I prefer consistently formatted tenant code" }] as Message[];
    const forgotten = batch.extractAndSave(messages, "chat-a");
    owner.clear(); finish([[1, 0]]);
    await expect(forgotten).rejects.toThrow(/scope changed/i);
    waiting = new Promise<number[][]>(resolve => { finish = resolve; });
    const duplicate = batch.extractAndSave(messages, "chat-a");
    await owner.save("I prefer consistently formatted tenant code", "preference"); finish([[1, 0]]);
    expect(await duplicate).toBe(0); expect(owner.count()).toBe(1);
  });
  it("applies hybrid eligibility before each ranker limit without losing the only project match", async () => {
    const bm25 = new Bm25Index(), dense = new DenseIndex({ dim: 2 });
    const rows = new Map<string, MemoryHit>();
    for (let i = 0; i < 30; i++) {
      const id = `a-other-${i}`;
      rows.set(id, { id, layer: "semantic", content: "tenant", score: 1, scopeId: "project-b" });
      bm25.add(id, "tenant"); dense.add(id, new Float32Array([1, 0]));
    }
    rows.set("z-wanted", { id: "z-wanted", layer: "semantic", content: "tenant", score: 1, scopeId: "project-a" });
    bm25.add("z-wanted", "tenant"); dense.add("z-wanted", new Float32Array([1, 0]));
    const retriever = new HybridRetriever({ bm25, dense, entryProvider: id => rows.get(id), embedder: { embed: async () => new Float32Array([1, 0]), embedBatch: async texts => texts.map(() => new Float32Array([1, 0])) } });
    expect((await retriever.retrieve("tenant", { scopeId: "project-a", limit: 1, stageLimit: 1 })).map(hit => hit.id)).toEqual(["z-wanted"]);
    expect(await retriever.retrieve("tenant", { limit: 1, stageLimit: 1 })).toEqual([]);
  });

  it("does not let an omitted Core scope clear or overwrite another project's entries", async () => {
    const hub = new InMemoryMemoryHub();
    hub.workingMemory.add({ id: "project", content: "tenant", scopeId: "project-a" });
    hub.workingMemory.add({ id: "root", content: "tenant" });
    hub.workingMemory.clear();
    expect(hub.workingMemory.list({ scopeId: "project-a" }).map(hit => hit.id)).toEqual(["project"]);
    await hub.semantic.upsert({ id: "same", content: "committed", scopeId: "project-a", provenance });
    await expect(hub.semantic.upsert({ id: "same", content: "overwrite", scopeId: "project-b" })).rejects.toThrow(/different scope/i);
    await expect(hub.semantic.upsert({ id: "invalid", content: "bad", scopeId: "" })).rejects.toThrow(/scope/i);
    expect((await hub.semantic.search("committed", 5, { scopeId: "project-a" }))[0]?.provenance).toEqual(provenance);
  });
  it("reopens all four production layers with two projects and no cross-project prompt context", async () => {
    const filename = path.join(scratch, `${next++}.db`);
    for (const scopeId of ["project-a", "project-b"]) {
      const stack = new MemorySubsystem({ dbPath: filename, embeddingModel: null, scopeId });
      try {
        expect(stack.failureReason).toBeNull(); expect(stack.isReady).toBe(true);
        stack.workingMemory!.setCurrentTask(`tenant ${scopeId} working`);
        await stack.memoryStore!.save(`tenant ${scopeId} semantic`, "fact");
        await stack.episodicMemory!.record(event(scopeId, `tenant ${scopeId} episodic`));
        stack.graphMemory!.upsertRelation(`tenant-${scopeId}`, "concept", `target-${scopeId}`, "concept", "related_to", source, { provenance });
      } finally { stack.close(); }
    }
    const a = new MemorySubsystem({ dbPath: filename, embeddingModel: null, scopeId: "project-a" });
    try {
      expect(a.workingMemory!.getState().currentTask).toContain("project-a");
      for (const layer of ["working", "semantic", "episodic", "graph"] as const) {
        const context = await a.unifiedRetriever!.retrieve({ query: "tenant", layers: [layer], tokenBudget: 2000, maxResults: 20, includeStale: false });
        expect(context, layer).toContain("project-a"); expect(context, layer).not.toContain("project-b");
        const root = await a.unifiedRetriever!.retrieve({ query: "tenant", layers: [layer], tokenBudget: 2000, maxResults: 20, includeStale: false, scopeId: null });
        expect(root, layer).toBe("");
      }
      expect(a.episodicMemory!.searchKeyword("tenant")[0]?.lifecycleProvenance).toEqual(provenance);
      expect(a.graphMemory!.getEntityRelations(a.graphMemory!.searchEntities("tenant")[0]!.id)[0]?.lifecycleProvenance).toEqual(provenance);
    } finally { a.close(); }
  });

  it("commits working state atomically, refreshes another handle and preserves metadata on restart", () => {
    const filename = path.join(scratch, `${next++}.db`), db = open(filename);
    const store = new WorkingMemoryStore(db, { scopeId: "project-a" }, provenance);
    const first = new WorkingMemory(store), second = new WorkingMemory(new WorkingMemoryStore(db, { scopeId: "project-a" }, provenance));
    first.setCurrentTask("tenant project-a"); second.addOpenFile("project-a.ts");
    expect(first.getState().openFiles).toEqual(["project-a.ts"]);
    expect(() => first.setScratchpad("invalid", BigInt(1))).toThrow();
    expect(first.getState().currentTask).toBe("tenant project-a");
    db.close();
    const reopened = new WorkingMemoryStore(open(filename), { scopeId: "project-a" });
    expect(reopened.read().openFiles).toEqual(["project-a.ts"]);
    expect(reopened.getMetadata()).toEqual({ scopeId: "project-a", provenance });
    const invalid = new WorkingMemoryStore(open(), { scopeId: "project-a" });
    expect(() => invalid.update(state => { state.currentTask = 42 as unknown as string; })).toThrow(/state/i);
    expect(invalid.read().currentTask).toBeNull();
  });

  it("includes working ancestors before the result limit and excludes siblings", () => {
    const db = open();
    for (const scopeId of [null, "parent", "sibling", "child"]) new WorkingMemory(new WorkingMemoryStore(db, { scopeId })).setCurrentTask(`working ${scopeId ?? "root"}`);
    const backing = new WorkingMemoryStore(db, { scopeId: "child", visibleScopes: ["parent"] });
    expect(backing.listVisible(undefined, 1)[0]?.currentTask).toBe("working child");
    const rendered = new WorkingMemory(backing).serialize(2000);
    expect(rendered).toContain("working child"); expect(rendered).toContain("working parent"); expect(rendered).toContain("working root"); expect(rendered).not.toContain("working sibling");
    expect(new WorkingMemory(backing).serialize(2000, { scopeId: null })).toContain("working root");
    expect(new WorkingMemory(backing).serialize(2000, { scopeId: null })).not.toContain("working child");
  });

  it("rejects invalid revisions before a database mutation and surfaces missing configuration", () => {
    const db = open(), revisions = new MemoryScopeState(db);
    let mutated = false;
    expect(() => revisions.commit({ scopeId: null, layer: "working", generation: 0, revision: NaN }, () => { mutated = true; })).toThrow(/revision/i);
    expect(mutated).toBe(false);
    const unavailable = new MemorySubsystem({ dbPath: path.join(scratch, `${next++}.db`), embeddingModel: "configured-model" });
    expect(unavailable.isReady).toBe(false); expect(unavailable.failureReason).toContain("requires an LLM client");
  });

  it("does not resurrect episodic data after a scope clear while embedding is pending", async () => {
    const db = open(); let finish!: (embedding: number[]) => void;
    const pendingEmbedding = new Promise<number[]>(resolve => { finish = resolve; });
    const episodic = new EpisodicMemory(db, mockOf<EmbeddingClient>({ embed: () => pendingEmbedding }));
    const pending = episodic.record(event("project-a"));
    episodic.clear({ scopeId: "project-a" }); finish([1, 0]);
    await expect(pending).rejects.toThrow(/scope changed/i);
    expect(episodic.searchKeyword("tenant", 10, { scopeId: "project-a" })).toEqual([]);
  });

  it("rejects a semantic promotion whose source events were forgotten while embedding", async () => {
    const db = open(), episodic = new EpisodicMemory(db);
    await episodic.record(event("project-a"));
    const sourceVersion = episodic.captureVersion("project-a");
    let finish!: (embedding: number[]) => void;
    const pendingEmbedding = new Promise<number[]>(resolve => { finish = resolve; });
    const semantic = new MemoryStore(db, mockOf<EmbeddingClient>({ embed: () => pendingEmbedding }));
    const pending = semantic.save("derived tenant memory", "fact", undefined, { scopeId: "project-a", sourceVersion });
    episodic.clear({ scopeId: "project-a" }); finish([1, 0]);
    await expect(pending).rejects.toThrow(/scope changed/i);
    expect(semantic.listAll(20, { scopeId: "project-a" })).toEqual([]);
  });
  it("filters semantic FTS rows before LIMIT and does not widen an omitted scope", async () => {
    const store = new MemoryStore(open());
    for (let i = 0; i < 30; i++) await store.save("tenant overlap", "fact", undefined, { scopeId: "project-b" });
    const wanted = await store.save("tenant overlap", "fact", undefined, { scopeId: "project-a", provenance });
    expect(store.searchKeyword("tenant overlap", 1, { scopeId: "project-a" }).map(hit => hit.entry.id)).toEqual([wanted.id]);
    expect(store.searchKeyword("tenant overlap", 50)).toEqual([]);
  });

  it("preserves root visibility and explicit ancestry without sibling access", async () => {
    const store = new MemoryStore(open());
    const root = await store.save("shared knowledge", "fact");
    const parent = await store.save("shared knowledge", "fact", undefined, { scopeId: "parent" });
    await store.save("shared knowledge", "fact", undefined, { scopeId: "sibling" });
    expect(new Set(store.searchKeyword("shared", 20, { scopeId: "child", visibleScopes: ["parent", null] }).map(hit => hit.entry.id))).toEqual(new Set([root.id, parent.id]));
    expect(store.searchKeyword("shared", 20).map(hit => hit.entry.id)).toEqual([root.id]);
  });

  it("persists episodic scope and lifecycle provenance through close and reopen", async () => {
    const filename = path.join(scratch, `${next++}.db`);
    const initial = new EpisodicMemory(filename);
    await initial.record(event("project-a")); initial.close();
    const restarted = new EpisodicMemory(filename);
    try {
      const rows = restarted.searchKeyword("tenant", 5, { scopeId: "project-a" });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.scopeId).toBe("project-a");
      expect(rows[0]?.lifecycleProvenance).toEqual(provenance);
      expect(rows[0]?.provenance.source).toBe("tool_verified");
      expect(restarted.searchKeyword("tenant")).toEqual([]);
    } finally { restarted.close(); }
  });

  it("filters episodic candidates in SQL before applying their limit", async () => {
    const store = new EpisodicMemory(open());
    for (let i = 0; i < 30; i++) await store.record(event("project-b"));
    const wanted = await store.record(event("project-a"));
    expect(store.searchKeyword("tenant", 1, { scopeId: "project-a" }).map(hit => hit.id)).toEqual([wanted.id]);
  });

  it("keeps same-named graph edges independent across project scopes", () => {
    const db = open(), graph = new GraphMemory(db);
    graph.upsertRelation("shared-file", "file", "shared-symbol", "function", "calls", source, { scopeId: "project-a", provenance });
    graph.upsertRelation("shared-file", "file", "shared-symbol", "function", "calls", source, { scopeId: "project-b", provenance });
    expect(db.prepare("SELECT COUNT(*) AS count FROM graph_relations").get()).toEqual({ count: 2 });
    const entities = db.prepare("SELECT id FROM graph_entities").all() as { id: string }[];
    const rows = graph.getRelationsForEntities(entities.map(e => e.id), "both", { scopeId: "project-a" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.scopeId).toBe("project-a");
    expect(rows[0]?.lifecycleProvenance).toEqual(provenance);
    expect(graph.getRelationsForEntities(entities.map(e => e.id))).toEqual([]);
  });

  it("preserves legacy graph rows as root and migrates uniqueness idempotently", () => {
    const db = open(); legacyGraph(db);
    const graph = new GraphMemory(db);
    expect(graph.getEntityRelations("legacy-a")).toHaveLength(1);
    expect(graph.getEntityRelations("legacy-a")[0]?.scopeId).toBeNull();
    graph.upsertRelation("legacy-file", "file", "legacy-symbol", "function", "calls", source, { scopeId: "project-a", provenance });
    expect(db.prepare("SELECT COUNT(*) AS count FROM graph_relations").get()).toEqual({ count: 2 });
    expect(() => new GraphMemory(db)).not.toThrow();
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("rolls back a failed graph migration and restores foreign-key checking", () => {
    const db = open(); legacyGraph(db, true);
    expect(() => new GraphMemory(db)).toThrow(/foreign.key|constraint/i);
    expect(db.prepare("SELECT id,target_id FROM graph_relations").all()).toEqual([{ id: "legacy-edge", target_id: "missing-target" }]);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'graph_%_scope_migration'").all()).toEqual([]);
  });

  it("keeps the latest graph source assertion across restart without elevation", () => {
    const filename = path.join(scratch, `${next++}.db`);
    const db = open(filename), graph = new GraphMemory(db);
    graph.upsertRelation("source-file", "file", "source-symbol", "function", "calls", source);
    const latest = { ...source, source: "llm_extracted" as const, confidence: 0.2 };
    graph.upsertRelation("source-file", "file", "source-symbol", "function", "calls", latest);
    db.close();
    const restarted = new GraphMemory(open(filename));
    const entity = restarted.getEntity("source-file"); expect(entity).not.toBeNull();
    expect(restarted.getEntityRelations(entity!.id)[0]?.provenance).toEqual(latest);
  });

  it("persists semantic source and lifecycle assertions with the scope through restart", async () => {
    const filename = path.join(scratch, `${next++}.db`);
    const store = new MemoryStore(filename);
    await store.saveWithProvenance("source provenance", "fact", source, undefined, undefined, undefined, { scopeId: "project-a", provenance });
    store.close();
    const restarted = new MemoryStore(filename);
    try {
      const rows = restarted.listAll(5, { scopeId: "project-a" });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.provenance).toEqual(source);
      expect(rows[0]?.lifecycleProvenance).toEqual(provenance);
      expect(rows[0]?.scopeId).toBe("project-a");
    } finally { restarted.close(); }
  });

  it("rejects invalid scope and provenance before semantic mutation", async () => {
    const db = open(), store = new MemoryStore(db);
    await expect(store.save("new fact", "fact", undefined, { scopeId: "" })).rejects.toThrow(/scope/i);
    await expect(store.save("new fact", "fact", undefined, { provenance: { sessionId: "", hookKind: "" } })).rejects.toThrow(/provenance/i);
    expect(db.prepare("SELECT COUNT(*) AS count FROM memories").get()).toEqual({ count: 0 });
  });

  it("surfaces a real closed-database failure instead of returning empty success", () => {
    const db = open(), store = new MemoryStore(db); db.close();
    expect(() => store.searchKeyword("tenant")).toThrow(/database|connection/i);
  });

  it("does not resurrect forgotten scope data when an older embedding finishes", async () => {
    const db = open();
    const other = new MemoryStore(db);
    await other.save("other project intact", "fact", undefined, { scopeId: "project-b" });
    let finish!: (embedding: number[]) => void;
    const pendingEmbedding = new Promise<number[]>(resolve => { finish = resolve; });
    const controlledEmbedder = mockOf<EmbeddingClient>({ embed: () => pendingEmbedding });
    const store = new MemoryStore(db, controlledEmbedder);
    const pending = store.save("forgotten scope fact", "fact", undefined, { scopeId: "project-a" });
    store.clear({ scopeId: "project-a" });
    finish([1, 0]);
    await expect(pending).rejects.toThrow(/scope changed/i);
    expect(other.searchKeyword("forgotten", 10, { scopeId: "project-a" })).toEqual([]);
    expect(other.searchKeyword("intact", 10, { scopeId: "project-b" })).toHaveLength(1);
  });

  it("limits default forget to root and explicit deletion to the owning scope", async () => {
    const store = new MemoryStore(open());
    const root = await store.save("root knowledge", "fact");
    const project = await store.save("project knowledge", "fact", undefined, { scopeId: "project-a" });
    expect(store.deleteById(project.id)).toBe(false);
    store.clear();
    expect(store.searchKeyword("knowledge", 10, { scopeId: "project-a" }).map(hit => hit.entry.id)).toEqual([project.id]);
    expect(store.deleteById(root.id)).toBe(false);
    expect(store.deleteById(project.id, { scopeId: "project-a" })).toBe(true);
  });
});

describe("default four-layer facade visibility", () => {
  it.each(["working", "episodic", "semantic", "graph"] as const)("does not widen omitted scope for %s", async layer => {
    const hub = new InMemoryMemoryHub();
    if (layer === "working") hub.workingMemory.add({ id: "private", content: "tenant overlap", scopeId: "project-b" });
    if (layer === "episodic") await hub.episodic.record({ id: "private", content: "tenant overlap", scopeId: "project-b" });
    if (layer === "semantic") await hub.semantic.upsert({ id: "private", content: "tenant overlap", scopeId: "project-b" });
    if (layer === "graph") await hub.graph.link("tenant", "overlap", "calls", "project-b");
    expect(await hub.retrieve("tenant", { layers: [layer] })).toEqual([]);
    expect(await hub.retrieve("tenant", { layers: [layer], scopeId: "project-b" })).toHaveLength(1);
  });
});
