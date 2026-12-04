// v2.17.0 T112 (DF-301): below the hybrid threshold, semantic recall must match a natural
// question by its meaningful words, inside its scope only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../../../modules/coding/storage/MemoryStore.js";
import { MemoryStoreHybridAdapter } from "../../../modules/coding/storage/MemoryStoreHybridAdapter.js";
import type { Embedder } from "../../../core/memory/LocalEmbedder.js";

const roots: string[] = [], stores = new Set<MemoryStore>();
const embedder: Embedder = { dim: 2, backend: "configured", embed: async () => Float32Array.from([1, 0]), embedBatch: async (texts) => texts.map(() => Float32Array.from([1, 0])) };
afterEach(() => { for (const store of stores) store.close(); stores.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(): MemoryStore {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-small-recall-")); roots.push(root);
  const store = new MemoryStore(path.join(root, "memory.db"), null, { scopeId: "folder-alpha" }); stores.add(store);
  return store;
}

describe("small-corpus semantic recall", () => {
  it("finds a fact from a natural question that shares only some of its words, and not from another scope", async () => {
    const store = fixture();
    await store.save("The database for this project is PostgreSQL 16 on host db-alpha-3.", "fact");
    await store.save("The team prefers tabs over spaces.", "preference");
    await store.save("Unrelated note about the beta project.", "fact", undefined, { scopeId: "folder-beta" });
    const search = new MemoryStoreHybridAdapter(store, { embedder, minCorpus: 100 });

    const hits = await search.search("What database does this project use, and on which host?", 3, { scopeId: "folder-alpha" });
    expect(hits[0]?.entry.content).toContain("PostgreSQL 16");
    expect(hits.some((hit) => hit.entry.content.includes("beta project"))).toBe(false);

    const beta = await search.search("What database does this project use, and on which host?", 3, { scopeId: "folder-beta" });
    expect(beta.some((hit) => hit.entry.content.includes("PostgreSQL"))).toBe(false);
  });
});
