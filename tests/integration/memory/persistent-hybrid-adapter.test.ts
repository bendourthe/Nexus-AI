import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { MemoryStore } from "../../../modules/coding/storage/MemoryStore.js";
import { MemoryStoreHybridAdapter } from "../../../modules/coding/storage/MemoryStoreHybridAdapter.js";
import { MemorySubsystem } from "../../../modules/coding/storage/MemorySubsystem.js";
import { LocalEmbedder, type Embedder } from "../../../core/memory/LocalEmbedder.js";
import type { LLMClient } from "../../../modules/coding/llm/types.js";

const owners = new Set<{ close(): void }>();
const directories = new Set<string>();
function owned<T extends { close(): void }>(owner: T): T { owners.add(owner); return owner; }
function close(owner: { close(): void }): void { owners.delete(owner); owner.close(); }
function fixture(): { dir: string; file: string; store: MemoryStore } {
  const dir = mkdtempSync(path.join(tmpdir(), "nexus-v217-hybrid-"));
  directories.add(dir);
  const file = path.join(dir, "memory.db");
  return { dir, file, store: owned(new MemoryStore(file, null)) };
}

/** Controlled embedding port for numeric index controls, never model evidence. */
function vectors(): Embedder & { embed: ReturnType<typeof vi.fn<(text: string) => Promise<Float32Array>>> } {
  const embed = vi.fn(async (text: string): Promise<Float32Array> =>
    Float32Array.from(/car|automobile|vehicle/i.test(text) ? [1, 0, 0] : /plane|aircraft/i.test(text) ? [0, 1, 0] : [0, 0, 1]));
  return { dim: 3, backend: "transformers", embed, embedBatch: texts => Promise.all(texts.map(text => embed(text))) };
}

afterEach(() => {
  for (const owner of owners) owner.close();
  owners.clear();
  for (const dir of directories) {
    const resolved = path.resolve(dir);
    if (!resolved.startsWith(path.resolve(tmpdir(), "nexus-v217-hybrid-"))) throw new Error("Refusing cleanup outside the owned test directory");
    rmSync(resolved, { recursive: true, force: true });
  }
  directories.clear();
  vi.restoreAllMocks();
});

describe("canonical persistent hybrid adapter", () => {
  it("seeds persisted BM25+dense rows at startup after restart", async () => {
    const { file, store } = fixture();
    const car = await store.save("car maintenance", "fact");
    for (let index = 0; index < 99; index++) await store.save(`neutral record ${index}`, "fact");
    close(store);
    const reopened = owned(new MemoryStore(file, null));
    const embedder = vectors();
    const adapter = new MemoryStoreHybridAdapter(reopened, { embedder });
    await adapter.initialized;
    expect(embedder.embed).toHaveBeenCalledTimes(100);
    const hits = await adapter.search("automobile", 3);
    expect(hits[0]?.entry.id).toBe(car.id);
    expect(hits[0]?.matchSource).toBe("hybrid");
  });

  it("keeps the below-100 fallback scoped and cuts over on the 100th visible row", async () => {
    const { store } = fixture();
    const car = await store.save("car maintenance", "fact");
    for (let index = 0; index < 98; index++) await store.save(`neutral record ${index}`, "fact");
    for (let index = 0; index < 100; index++) await store.save(`hidden car ${index}`, "fact", undefined, { scopeId: "foreign" });
    const embedder = vectors();
    const adapter = new MemoryStoreHybridAdapter(store, { embedder });
    await adapter.initialized;
    expect(await adapter.search("automobile")).toEqual([]);
    expect(embedder.embed).not.toHaveBeenCalled();
    await store.save("hundredth visible row", "fact");
    const hits = await adapter.search("automobile", 2);
    expect(hits[0]?.entry.id).toBe(car.id);
    expect(hits.every(hit => hit.entry.scopeId === null)).toBe(true);
    expect(embedder.embed.mock.calls.length).toBeGreaterThanOrEqual(101);
  });

  it("honors configured cutover and a store's default scope", async () => {
    const { file, store } = fixture();
    await store.save("foreign car", "fact", undefined, { scopeId: "foreign" });
    const scoped = owned(new MemoryStore(file, null, { scopeId: "owned" }));
    const car = await scoped.save("owned car", "fact");
    const embedder = vectors();
    const adapter = new MemoryStoreHybridAdapter(scoped, { embedder, minCorpus: 1 });
    await adapter.initialized;
    expect((await adapter.search("automobile"))[0]?.entry.id).toBe(car.id);
    expect((await adapter.search("automobile")).every(hit => hit.entry.scopeId === "owned")).toBe(true);
    expect(() => new MemoryStoreHybridAdapter(store, { minCorpus: -1 })).toThrow(/hybridMinCorpus/);
  });

  it("observes canonical peer updates and deletion without reopening", async () => {
    const { file, store } = fixture();
    const car = await store.save("car maintenance", "fact");
    const adapter = new MemoryStoreHybridAdapter(store, { embedder: vectors(), minCorpus: 1 });
    await adapter.initialized;
    const peer = owned(new MemoryStore(file, null));
    expect(await peer.updateById(car.id, "aircraft maintenance")).toBe(true);
    const updated = await adapter.search("aircraft");
    expect(updated[0]?.entry.id).toBe(car.id);
    expect(updated[0]?.entry.content).toBe("aircraft maintenance");
    expect(store.searchKeyword("aircraft")[0]?.entry.id).toBe(car.id);
    expect(peer.deleteById(car.id)).toBe(true);
    expect(await adapter.search("car")).toEqual([]);
  });

  it("discards an in-flight query after a canonical forget", async () => {
    const { store } = fixture();
    const car = await store.save("car maintenance", "fact");
    const embedder = vectors();
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const original = embedder.embed;
    const held: Embedder = { ...embedder, embed: async text => {
      if (text === "automobile") { entered(); await waiting; }
      return original(text);
    } };
    const adapter = new MemoryStoreHybridAdapter(store, { embedder: held, minCorpus: 1 });
    await adapter.initialized;
    const result = adapter.search("automobile");
    await started;
    store.deleteById(car.id);
    release();
    expect(await result).toEqual([]);
    expect(await adapter.search("automobile")).toEqual([]);
  });

  it("propagates real database failures and rolls back a failed canonical update", async () => {
    const { file, store } = fixture();
    const car = await store.save("car maintenance", "fact");
    const revision = store.readSearchRevision();
    const peer = owned(new Database(file));
    peer.exec("CREATE TRIGGER reject_memory_update BEFORE UPDATE ON memories BEGIN SELECT RAISE(ABORT,'test update refused'); END");
    await expect(store.updateById(car.id, "aircraft maintenance")).rejects.toThrow("test update refused");
    expect(store.readSearchRevision()).toBe(revision);
    expect(store.listAll()[0]?.content).toBe("car maintenance");
    peer.exec("DROP TRIGGER reject_memory_update");
    const adapter = new MemoryStoreHybridAdapter(store, { embedder: vectors(), minCorpus: 1 });
    await adapter.initialized;
    close(store);
    await expect(adapter.search("automobile")).rejects.toThrow();
  });

  it("rejects invalid row updates without changing durable bytes or revisions", async () => {
    const { store } = fixture();
    const car = await store.save("car maintenance", "fact", undefined, { scopeId: "owned" });
    const before = store.readSearchSnapshot({ scopeId: "owned" });
    await expect(store.updateById(car.id, "", { scopeId: "owned" })).rejects.toThrow(/Invalid/);
    expect(await store.updateById(car.id, "changed", { scopeId: "foreign" })).toBe(false);
    expect(store.readSearchSnapshot({ scopeId: "owned" })).toEqual(before);
  });

  it("rejects corrupt persisted revisions and refuses overflow before mutation", async () => {
    const { file, store } = fixture();
    const row = await store.save("car maintenance", "fact");
    const peer = owned(new Database(file));
    peer.prepare("UPDATE memory_scope_state SET revision = ? WHERE scope_key = '' AND layer = 'semantic'").run(Number.MAX_SAFE_INTEGER + 1);
    const adapter = new MemoryStoreHybridAdapter(store, { embedder: vectors(), minCorpus: 1 });
    await expect(adapter.initialized).rejects.toThrow(/Invalid persisted memory scope revision/);
    await expect(adapter.search("car")).rejects.toThrow(/Invalid persisted memory scope revision/);
    peer.prepare("UPDATE memory_scope_state SET revision = ? WHERE scope_key = '' AND layer = 'semantic'").run(Number.MAX_SAFE_INTEGER);
    await expect(store.updateById(row.id, "must not be committed")).rejects.toThrow(/revision limit reached/);
    expect(store.listAll()[0]?.content).toBe("car maintenance");
    expect(store.listAll()).toHaveLength(1);
  });

  it("uses the adapter for UnifiedMemoryRetriever's semantic budget and preserves assertions", async () => {
    const { file, store } = fixture();
    close(store);
    const subsystem = owned(new MemorySubsystem({ dbPath: file, embeddingModel: null, localEmbedder: vectors(), hybridMinCorpus: 1 }));
    expect(subsystem.isReady).toBe(true);
    await subsystem.memoryStore!.save("car maintenance", "fact", undefined, {
      sourceProvenance: { source: "llm_extracted", sourceSessionId: "source-session", sourceMessageId: "source-message", timestamp: Date.now(), confidence: 0.25 },
    });
    const context = await subsystem.unifiedRetriever!.retrieve({ query: "automobile", tokenBudget: 1000, layers: ["semantic"] });
    expect(context).toContain("car maintenance");
    expect(context).toContain("source: llm_extracted; confidence: 0.25");
  });

  it("refuses a hash backend instead of reporting lexical-only hybrid success", async () => {
    const { store } = fixture();
    await store.save("car maintenance", "fact");
    const sketch = { ...vectors(), backend: "hash-fallback" as const };
    const adapter = new MemoryStoreHybridAdapter(store, { embedder: sketch, minCorpus: 1 });
    await expect(adapter.initialized).rejects.toThrow(/no hash fallback/);
    await expect(adapter.search("car")).rejects.toThrow(/no hash fallback/);
  });

  it("exposes missing actual local weights without a network request or sketch", async () => {
    const { dir } = fixture();
    const fetch = vi.spyOn(globalThis, "fetch");
    const embedder = new LocalEmbedder({ localOnly: true, weightsPath: path.join(dir, "missing-weights") });
    await expect(embedder.embed("car")).rejects.toThrow(/Repair the installed embedding runtime/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retains the configured model and infers its checked vector width", async () => {
    const { file, store } = fixture();
    await store.save("car maintenance", "fact"); close(store);
    const models: string[] = [];
    const llm: LLMClient = {
      checkHealth: async () => true, listModels: async () => [], async *streamChat() {},
      embed: async (_text, model) => { models.push(model); return { available: true, embedding: [1, 0] }; },
    };
    const subsystem = owned(new MemorySubsystem({ dbPath: file, embeddingModel: "existing-configured-model", llmClient: llm, hybridMinCorpus: 1 }));
    await subsystem.semanticSearch!.initialized;
    expect((await subsystem.unifiedRetriever!.searchSemanticMemory("automobile"))[0]?.entry.content).toBe("car maintenance");
    expect(models.length).toBeGreaterThan(1);
    expect(new Set(models)).toEqual(new Set(["existing-configured-model"]));
  });

  it("refuses a malformed query vector even when lexical hits exist", async () => {
    const { store } = fixture(); await store.save("car maintenance", "fact");
    const base = vectors();
    const embedder: Embedder = { ...base, embed: async text => text === "car" ? Float32Array.from([Number.NaN, 0, 0]) : base.embed(text) };
    const adapter = new MemoryStoreHybridAdapter(store, { embedder, minCorpus: 1 });
    await adapter.initialized;
    await expect(adapter.search("car")).rejects.toThrow(/query embedding is invalid/);
  });
});
