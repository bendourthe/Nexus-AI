import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../../../modules/coding/storage/MemoryStore.js";
import { MemoryStoreHybridAdapter } from "../../../modules/coding/storage/MemoryStoreHybridAdapter.js";
import type { Embedder } from "../../../core/memory/LocalEmbedder.js";
import { InProcessHookBus } from "../../../core/lifecycle/HookBus.js";

const roots: string[] = [], stores = new Set<MemoryStore>();
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-warm-store-")); roots.push(root);
  const file = path.join(root, "memory.db"), store = new MemoryStore(file, null, { scopeId: "project-a" }); stores.add(store);
  return { file, store };
}
function numeric(embedding: (texts: readonly string[]) => Promise<Float32Array[]>): Embedder {
  return { dim: 2, backend: "configured", embed: async () => Float32Array.from([1, 0]), embedBatch: embedding };
}
afterEach(() => { for (const store of stores) store.close(); stores.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("live scoped warm index maintenance", () => {
  it("uses batch32 and count plus update revision, emits progress and skips an unchanged corpus", async () => {
    const { store } = fixture(), batches: number[] = [], notifications: string[] = [];
    const rows = [];
    for (let index = 0; index < 65; index++) rows.push(await store.save(`orchard memory ${index}`, "fact"));
    const adapter = new MemoryStoreHybridAdapter(store, { minCorpus: 100, embedder: numeric(async texts => { batches.push(texts.length); return texts.map(() => Float32Array.from([1, 0])); }) });
    await adapter.initialized; expect(batches).toEqual([]);
    const hookBus = new InProcessHookBus(); hookBus.on("lifecycle.notification", event => { notifications.push(event.message); });
    const first = await adapter.warmRebuild({ scopeId: "project-a" }, { hookBus });
    expect(first).toMatchObject({ indexed: 65, skipped: false }); expect(batches).toEqual([32, 32, 1]);
    expect(notifications.some(message => message.includes("100%"))).toBe(true);
    expect(await adapter.warmRebuild({ scopeId: "project-a" })).toMatchObject({ indexed: 0, skipped: true, fingerprint: first.fingerprint });
    const row = rows[0]; if (!row) throw new Error("Missing actual row");
    await store.updateById(row.id, "same-count content update", { scopeId: "project-a" });
    const updated = await adapter.warmRebuild({ scopeId: "project-a" });
    expect(store.count()).toBe(65); expect(updated.fingerprint).not.toBe(first.fingerprint);
    expect(batches).toEqual([32, 32, 1, 32, 32, 1]);
    expect((await adapter.search("same-count", 10, { scopeId: "project-a" }))[0]?.entry.id).toBe(row.id);
  });

  it("reuses warm scoped views and keeps a failure in one project out of another project's reads", async () => {
    const { store } = fixture(); let fail = false, batches = 0;
    await store.save("OrchardA memory", "fact");
    await store.save("OrchardB memory", "fact", undefined, { scopeId: "project-b" });
    const adapter = new MemoryStoreHybridAdapter(store, { minCorpus: 1, embedder: numeric(async texts => {
      batches++; if (fail && texts.some(text => text.includes("OrchardA"))) throw new Error("Controlled local embedding failure");
      return texts.map(() => Float32Array.from([1, 0]));
    }) });
    await adapter.initialized; await adapter.warmRebuild({ scopeId: "project-b" });
    const ready = batches;
    expect(await adapter.warmRebuild({ scopeId: "project-a" })).toMatchObject({ skipped: true });
    expect(await adapter.warmRebuild({ scopeId: "project-b" })).toMatchObject({ skipped: true }); expect(batches).toBe(ready);
    await store.save("OrchardA concurrent new row", "fact"); fail = true;
    const snapshot = store.readSearchSnapshot();
    await expect(adapter.warmRebuild({ scopeId: "project-a" })).rejects.toThrow(/embedding failure/);
    expect(store.readSearchSnapshot()).toEqual(snapshot);
    expect((await adapter.search("OrchardB", 10, { scopeId: "project-b" })).every(hit => hit.entry.scopeId === "project-b")).toBe(true);
    fail = false; expect(await adapter.warmRebuild({ scopeId: "project-a" })).toMatchObject({ indexed: 2, skipped: false });
  });

  it("does not publish an aborted background batch or make a foreground query inherit that cancellation", async () => {
    const { store } = fixture(); await store.save("Initial orchard memory", "fact");
    let hold = false, release: (() => void) | undefined, entered: (() => void) | undefined;
    const waiting = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const adapter = new MemoryStoreHybridAdapter(store, { minCorpus: 1, embedder: numeric(async texts => {
      if (hold) { hold = false; entered?.(); await waiting; }
      return texts.map(() => Float32Array.from([1, 0]));
    }) });
    await adapter.initialized; await store.save("Newest orchard memory", "fact");
    const controller = new AbortController(); hold = true;
    const work = adapter.warmRebuild({ scopeId: "project-a" }, { signal: controller.signal });
    await started; controller.abort();
    expect(await adapter.search("Newest", 10, { scopeId: "project-a" })).toHaveLength(2);
    release?.(); await expect(work).rejects.toThrow(/cancelled/);
    expect(await adapter.warmRebuild({ scopeId: "project-a" })).toMatchObject({ skipped: true });
    expect(store.count()).toBe(2);
  });
});
